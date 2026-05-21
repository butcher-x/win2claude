import {
  createWindsurfAccountScheduler,
} from './windsurf-account-scheduler.js';
import { createWindsurfAccountStore } from './windsurf-account-store.js';
import { AnthropicRequestError } from '../protocol/anthropic/errors.js';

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
    this.authClient = options.authClient || null;
  }

  async loadAccounts() {
    if (!this.accountStore) return this.accounts;
    this.accounts = await this.accountStore.list();
    return this.accounts;
  }

  selectAccount() {
    return this.scheduler.selectAccount(this.accounts, this.clock());
  }

  selectUnattemptedAccount(attempted = new Set()) {
    for (let index = 0; index < Math.max(1, this.accounts.length); index += 1) {
      const account = this.selectAccount();
      if (!account) return null;
      const key = account.id || String(index);
      if (!attempted.has(key)) return account;
    }
    return null;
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

  async recordSuccess(account) {
    await this.patchAccount(account, current => this.scheduler.recordSuccess(current, this.clock()));
  }

  async recordTransientFailure(account, error) {
    await this.patchAccount(account, current => this.scheduler.recordTransientFailure(current, error, this.clock()));
  }

  async recordRateLimitFailure(account, retryAfter = null, error = null) {
    await this.patchAccount(account, current => this.scheduler.recordRateLimit(current, retryAfter, this.clock(), error));
  }

  async recordHttpFailure(account, response) {
    if (response.status === 401 || response.status === 403) {
      await this.patchAccount(account, current => this.scheduler.recordAuthFailure(
        current,
        new Error(response.statusText || 'Authentication failed'),
        this.clock(),
      ));
      return;
    }
    if (response.status === 429) {
      await this.patchAccount(account, current => this.scheduler.recordRateLimit(
        current,
        response.headers.get('retry-after'),
        this.clock(),
        new AnthropicRequestError(response.statusText || 'Windsurf account is rate limited', {
          status: 429,
          type: 'rate_limit_error',
          code: 'rate_limit_exceeded',
        }),
      ));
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
  accounts[index] = mergeAccountPatch(accounts[index], patch);
  Object.assign(selected, accounts[index]);
}

function replaceAccountInMemory(accounts, selected, updated) {
  const index = accounts.findIndex(account => account === selected || (selected?.id && account?.id === selected.id));
  if (index === -1) return;
  accounts[index] = { ...updated };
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
  };
}

function cloneAccount(account = {}) {
  return JSON.parse(JSON.stringify(account || {}));
}
