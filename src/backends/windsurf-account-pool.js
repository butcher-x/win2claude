import {
  createWindsurfAccountScheduler,
  isSelectableAccount,
} from './windsurf-account-scheduler.js';
import { createWindsurfAccountStore } from './windsurf-account-store.js';
import { createWindsurfStickySession } from './windsurf-sticky-session.js';
import { AnthropicRequestError } from '../protocol/anthropic/errors.js';
import { classifyWindsurfHttpResponse } from './windsurf-error-mapper.js';

export function createWindsurfAccountPool(options = {}) {
  return new WindsurfAccountPool(options);
}

export class WindsurfAccountPool {
  constructor(options = {}) {
    this.accounts = Array.isArray(options.accounts) ? [...options.accounts] : [];
    this.clock = typeof options.clock === 'function' ? options.clock : () => new Date();
    const shouldUseDefaultStore = options.useDefaultStore
      ?? (!Array.isArray(options.accounts) && options.accountStore !== false);
    this.accountStore = options.accountStore === false
      ? null
      : (options.accountStore || (shouldUseDefaultStore ? createWindsurfAccountStore(options.accountStoreOptions) : null));
    this.scheduler = options.scheduler || createWindsurfAccountScheduler({
      clock: this.clock,
      defaultCooldownMs: Number(process.env.WIN2CLAUDE_ACCOUNT_COOLDOWN_MS || 60_000),
    });
    this.stickySessions = options.stickySessions || createWindsurfStickySession({
      enabled: options.stickySession,
      ttlMs: options.stickySessionTtlMs,
      max: options.stickySessionMax,
      clock: this.clock,
    });
    this.authClient = options.authClient || null;
  }

  async loadAccounts() {
    if (!this.accountStore) return this.accounts;
    const currentById = new Map(this.accounts.map(account => [account?.id, account]).filter(([id]) => id));
    const loaded = await this.accountStore.list();
    this.accounts = loaded.map(account => preserveRuntimeState(currentById.get(account?.id), account));
    return this.accounts;
  }

  selectAccount() {
    return this.scheduler.selectAccount(this.accounts, this.clock());
  }

  selectUnattemptedAccount(attempted = new Set(), options = {}) {
    return this.scheduler.selectAccount(this.accounts, this.clock(), { ...options, attempted });
  }

  acquireAccount(options = {}) {
    this.scheduler.cleanupStaleInflight?.(this.accounts, this.clock());
    const now = this.clock();
    const attempted = options.attempted || new Set();
    const stickyAccount = this.stickyAccount(options.callerKey, options.modelUid, attempted, now);
    const account = stickyAccount || this.selectUnattemptedAccount(attempted, {
      modelUid: options.modelUid || null,
    });
    if (!account) return null;
    const stickyHit = Boolean(stickyAccount);
    const reservationId = this.scheduler.reserveAccount(account, now, { ...options, stickyHit });
    return {
      account,
      accountId: account.id || null,
      modelUid: options.modelUid || null,
      reservationId,
      acquiredAt: now.toISOString(),
      proxy: account.proxy || account.metadata?.proxy || null,
      callerKey: options.callerKey || null,
      sticky: stickyHit,
      stickyHit,
    };
  }

  stickyAccount(callerKey, modelUid, attempted, now) {
    const binding = this.stickySessions.get(callerKey, modelUid);
    if (!binding?.accountId) return null;
    const account = this.accounts.find(item => item?.id === binding.accountId) || null;
    if (!account) {
      this.stickySessions.clear(callerKey, modelUid);
      return null;
    }
    const attemptedSet = attempted instanceof Set ? attempted : new Set();
    if (!isSelectableAccount(account, now, {
      attempted: attemptedSet,
      modelUid,
      rpmWindowMs: this.scheduler.rpmWindowMs,
      tierRpm: this.scheduler.tierRpm,
    })) {
      this.stickySessions.clear(callerKey, modelUid);
      return null;
    }
    return account;
  }

  releaseLease(lease) {
    const account = this.accountForLease(lease);
    this.scheduler.releaseAccount?.(account);
  }

  refundLeaseReservation(lease) {
    const account = this.accountForLease(lease);
    return this.scheduler.refundReservation?.(account, lease?.reservationId, this.clock()) || false;
  }

  accountForLease(lease) {
    if (!lease?.accountId) return leaseAccount(lease);
    return this.accounts.find(account => account?.id === lease.accountId) || leaseAccount(lease);
  }

  async accountWithFreshJwt(account) {
    if (typeof this.authClient?.ensureJwt !== 'function') return account;
    const jwt = await this.authClient.ensureJwt(account);
    if (!jwt || jwt === account.jwt || jwt === account.credentials?.jwt) return account;
    const credentials = { ...(account.credentials || {}), jwt };
    await this.patchAccount(account, {
      credentials,
      lastProbeAt: this.clock().toISOString(),
      lastError: null,
    });
    return { ...account, credentials };
  }

  async recordSuccess(accountOrLease) {
    const account = leaseAccount(accountOrLease);
    await this.patchAccount(account, current => this.scheduler.recordSuccess(current, this.clock()));
    if (accountOrLease?.callerKey && accountOrLease?.modelUid && account?.id) {
      this.stickySessions.set(accountOrLease.callerKey, accountOrLease.modelUid, account.id);
    }
  }

  async recordTransientFailure(accountOrLease, error) {
    const account = leaseAccount(accountOrLease);
    await this.patchAccount(account, current => this.scheduler.recordTransientFailure(current, error, this.clock()));
  }

  async recordBanSignal(accountOrLease, error) {
    const account = leaseAccount(accountOrLease);
    await this.patchAccount(account, current => this.scheduler.recordBanSignal(current, error, this.clock()));
    this.stickySessions.clearAccount(account?.id);
  }

  async recordInternalError(accountOrLease, error) {
    const account = leaseAccount(accountOrLease);
    await this.patchAccount(account, current => this.scheduler.recordInternalError(current, error, this.clock()));
  }

  async recordRateLimitFailure(accountOrLease, retryAfter = null, error = null, options = {}) {
    const account = leaseAccount(accountOrLease);
    const modelUid = options.modelUid || accountOrLease?.modelUid || null;
    await this.patchAccount(account, current => this.scheduler.recordRateLimit(current, retryAfter, this.clock(), error, { modelUid }));
    if (accountOrLease?.callerKey && modelUid) this.stickySessions.clear(accountOrLease.callerKey, modelUid);
  }

  async recordHttpFailure(accountOrLease, response, options = {}) {
    const account = leaseAccount(accountOrLease);
    const failureClass = options.failureClass || await classifyWindsurfHttpResponse(response);
    if (failureClass.class === 'policy_blocked') {
      await this.patchAccount(account, {
        lastError: {
          type: 'policy_blocked',
          status: response.status,
          code: 'policy_blocked',
          message: response.statusText || 'Windsurf request blocked by policy',
          at: this.clock().toISOString(),
        },
      });
      return;
    }
    if (failureClass.class === 'auth_error') {
      await this.patchAccount(account, current => this.scheduler.recordAuthFailure(
        current,
        new Error(response.statusText || 'Authentication failed'),
        this.clock(),
      ));
      this.stickySessions.clearAccount(account?.id);
      return;
    }
    if (failureClass.class === 'ban_signal') {
      await this.recordBanSignal(account, new Error(response.statusText || 'Windsurf upstream returned a ban-shaped error'));
      return;
    }
    if (failureClass.class === 'rate_limit') {
      await this.patchAccount(account, current => this.scheduler.recordRateLimit(
        current,
        response.headers.get('retry-after'),
        this.clock(),
        new AnthropicRequestError(response.statusText || 'Windsurf account is rate limited', {
          status: 429,
          type: 'rate_limit_error',
          code: 'rate_limit_exceeded',
        }),
        { modelUid: options.modelUid || accountOrLease?.modelUid || null },
      ));
      if (accountOrLease?.callerKey) this.stickySessions.clear(accountOrLease.callerKey, options.modelUid || accountOrLease?.modelUid || null);
      return;
    }
    if (failureClass.class === 'upstream_transient' && response.status >= 500) {
      await this.recordInternalError(account, new Error(response.statusText || 'Windsurf upstream internal error'));
      return;
    }
    await this.patchAccount(account, {
      lastError: { type: 'http_error', status: response.status, message: response.statusText || 'Upstream error', at: this.clock().toISOString() },
    });
  }

  async patchAccount(account, patch) {
    if (this.accountStore && account?.id) {
      const updated = await this.accountStore.update(account.id, patch);
      if (updated) replaceAccountInMemory(this.accounts, account, updated);
      return updated;
    }
    const resolvedPatch = typeof patch === 'function' ? patch(cloneAccount(account)) : patch;
    mutateAccount(this.accounts, account, resolvedPatch);
    return account;
  }

  async replaceAccount(account, updated) {
    const patch = { ...(updated || {}) };
    delete patch.id;
    return this.patchAccount(account, patch);
  }
}

export function accountToMetadata(account = {}) {
  return {
    userId: account.userId || account.credentials?.userId || account.metadata?.userId || null,
    apiKey: account.apiKey
      || account.credentials?.apiKey
      || account.credentials?.api_key
      || account.sessionToken
      || account.credentials?.sessionToken
      || account.token
      || account.credentials?.token
      || null,
    jwt: account.jwt
      || account.credentials?.jwt
      || account.token
      || account.credentials?.token
      || account.sessionToken
      || account.credentials?.sessionToken
      || account.apiKey
      || account.credentials?.apiKey
      || account.credentials?.api_key
      || null,
    appVersion: account.appVersion || account.metadata?.appVersion || undefined,
    locale: account.locale || account.metadata?.locale || undefined,
  };
}

function mutateAccount(accounts, selected, patch) {
  const index = accounts.findIndex(account => account === selected || (selected?.id && account?.id === selected.id));
  if (index === -1) return;
  Object.assign(accounts[index], mergeAccountPatch(accounts[index], patch));
  Object.assign(selected, accounts[index]);
}

function replaceAccountInMemory(accounts, selected, updated) {
  const index = accounts.findIndex(account => account === selected || (selected?.id && account?.id === selected.id));
  if (index === -1) return;
  Object.assign(accounts[index], preserveRuntimeState(accounts[index], updated));
  Object.assign(selected, accounts[index]);
}

function mergeAccountPatch(account = {}, patch = {}) {
  return {
    ...account,
    ...patch,
    credentials: patch?.credentials
      ? { ...(account.credentials || {}), ...patch.credentials }
      : account.credentials,
    metadata: patch?.metadata
      ? { ...(account.metadata || {}), ...patch.metadata }
      : account.metadata,
    modelCooldowns: patch?.replaceModelCooldowns
      ? { ...(patch.modelCooldowns || {}) }
      : (patch?.modelCooldowns
      ? { ...(account.modelCooldowns || {}), ...patch.modelCooldowns }
      : account.modelCooldowns),
  };
}

function cloneAccount(account = {}) {
  return JSON.parse(JSON.stringify(account || {}));
}

function leaseAccount(value = {}) {
  return value?.account || value;
}

function preserveRuntimeState(current = {}, updated = {}) {
  return {
    ...updated,
    ...(Array.isArray(current._rpmHistory) ? { _rpmHistory: current._rpmHistory } : {}),
    ...(Number.isInteger(current._inflight) ? { _inflight: current._inflight } : {}),
    ...(Number.isFinite(current._inflightAt) ? { _inflightAt: current._inflightAt } : {}),
    ...(Number.isInteger(current._reservationSeq) ? { _reservationSeq: current._reservationSeq } : {}),
    ...(typeof current._stickyHit === 'boolean' ? { _stickyHit: current._stickyHit } : {}),
  };
}
