import { accountCounts } from './windsurf-account-scheduler.js';
import { publicAccount } from './windsurf-account-store.js';
import { authProbeError } from './windsurf-error-mapper.js';
import { jsonResult } from './result.js';
import { listSupportedWindModels } from '../protocol/windsurf/model-catalog.js';

export function createWindsurfAccountAdmin(options = {}) {
  return new WindsurfAccountAdmin(options);
}

export class WindsurfAccountAdmin {
  constructor(options = {}) {
    if (!options.accountPool) throw new Error('WindsurfAccountAdmin requires accountPool');
    this.accountPool = options.accountPool;
    this.authClient = options.authClient || this.accountPool.authClient;
    this.loginClient = options.loginClient || null;
    this.clock = typeof options.clock === 'function' ? options.clock : () => new Date();
  }

  async listAccounts() {
    await this.accountPool.loadAccounts();
    const counts = accountCounts(this.accountPool.accounts);
    return jsonResult(200, {
        accounts: this.accountPool.accounts.map(publicAccount),
        total: counts.total,
        active: counts.active,
        error: counts.error,
      }, { 'content-type': 'application/json' });
  }

  async listModels() {
    await this.accountPool.loadAccounts();
    return jsonResult(200, {
        supported_models: listSupportedWindModels(),
        available_models: aggregateAvailableModels(this.accountPool.accounts),
        accounts: this.accountPool.accounts.map(account => {
          const publicView = publicAccount(account);
          const uids = accountModelUids(account);
          return {
            id: publicView.id,
            email: publicView.email,
            status: publicView.status,
            tier: publicView.tier,
            model_count: uids.length,
            model_uids: uids,
            has_capabilities: Boolean(account.capabilities),
            lastProbeAt: publicView.lastProbeAt,
          };
        }),
      }, { 'content-type': 'application/json' });
  }

  async addAccount(input = {}) {
    if (!input.email || !input.password) {
      return jsonResult(400, { error: 'Provide email and password' });
    }
    let login;
    try {
      login = await this.loginClient.login(input.email, input.password);
    } catch (error) {
      return authProbeError(error);
    }
    const accountInput = {
      id: `acc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      email: login.email || input.email,
      method: 'email_password',
      status: 'pending',
      credentials: {
        email: input.email,
        sessionToken: login.sessionToken,
        apiKey: login.apiKey || login.sessionToken,
        ...(login.accountId ? { accountId: login.accountId } : {}),
        ...(login.primaryOrgId ? { primaryOrgId: login.primaryOrgId } : {}),
      },
      metadata: {
        authSource: login.source || 'windsurf_login',
      },
      addedAt: new Date().toISOString(),
    };
    let probedAccount;
    try {
      probedAccount = (await this.authClient.probeAccount(accountInput)).account;
    } catch (error) {
      const failed = this.accountPool.scheduler.recordAuthFailure(accountInput, error, this.clock());
      const account = this.accountPool.accountStore
        ? await this.accountPool.accountStore.add(failed)
        : failed;
      this.accountPool.accounts.push(account);
      return authProbeError(error);
    }
    const account = this.accountPool.accountStore
      ? await this.accountPool.accountStore.add(probedAccount)
      : probedAccount;
    this.accountPool.accounts.push(account);
    const counts = accountCounts(this.accountPool.accounts);
    return jsonResult(200, {
        success: true,
        account: publicAccount(account),
        total: counts.total,
        active: counts.active,
        error: counts.error,
        ...(this.accountPool.accountStore ? {} : { warning: 'Account storage is in-memory until WIN2CLAUDE_ACCOUNT_STORE/default store is enabled.' }),
      }, { 'content-type': 'application/json' });
  }

  async removeAccount(id) {
    await this.accountPool.loadAccounts();
    const index = this.accountPool.accounts.findIndex(account => account?.id === id);
    if (index === -1) return jsonResult(404, { success: false });
    this.accountPool.accounts.splice(index, 1);
    if (this.accountPool.accountStore) await this.accountPool.accountStore.remove(id);
    return jsonResult(200, { success: true });
  }

  async probeAccount(id) {
    await this.accountPool.loadAccounts();
    const account = this.accountPool.accounts.find(item => item?.id === id);
    if (!account) return jsonResult(404, { error: 'Account not found' });
    try {
      const result = await this.authClient.probeAccount(account);
      await this.accountPool.replaceAccount(account, result.account);
      return jsonResult(200, {
          success: true,
          account: publicAccount(account),
          tier: account.tier,
          credits: account.credits,
          capabilities: account.capabilities || {},
        }, { 'content-type': 'application/json' });
    } catch (error) {
      await this.accountPool.replaceAccount(account, this.accountPool.scheduler.recordAuthFailure(account, error, this.clock()));
      return authProbeError(error);
    }
  }

  async probeAllAccounts() {
    await this.accountPool.loadAccounts();
    const results = [];
    for (const account of [...this.accountPool.accounts]) {
      const result = await this.probeAccount(account.id);
      const updated = result.body?.account || publicAccount(this.accountPool.accounts.find(item => item?.id === account.id) || account);
      results.push({
        id: account.id,
        email: updated.email || account.email,
        ok: result.status >= 200 && result.status < 300,
        tier: updated.tier || result.body?.tier || account.tier,
        error: result.body?.error || null,
      });
    }
    return jsonResult(200, { success: true, results }, { 'content-type': 'application/json' });
  }

  async refreshCredits(id) {
    await this.accountPool.loadAccounts();
    const account = this.accountPool.accounts.find(item => item?.id === id);
    if (!account) return jsonResult(404, { ok: false, error: 'Account not found' });
    try {
      const result = await this.authClient.refreshCredits(account);
      await this.accountPool.patchAccount(account, {
        credits: result.credits,
        lastProbeAt: this.clock().toISOString(),
        lastError: null,
      });
      return jsonResult(200, { ok: true, credits: account.credits }, { 'content-type': 'application/json' });
    } catch (error) {
      await this.accountPool.replaceAccount(account, this.accountPool.scheduler.recordAuthFailure(account, error, this.clock()));
      return authProbeError(error);
    }
  }

  async refreshAllCredits() {
    await this.accountPool.loadAccounts();
    const results = [];
    for (const account of [...this.accountPool.accounts]) {
      const result = await this.refreshCredits(account.id);
      const updated = this.accountPool.accounts.find(item => item?.id === account.id) || account;
      results.push({
        id: account.id,
        email: updated.email || account.email,
        ok: result.status >= 200 && result.status < 300,
        credits: result.body?.credits || updated.credits || null,
        error: result.body?.error || null,
      });
    }
    return jsonResult(200, { success: true, results }, { 'content-type': 'application/json' });
  }
}

function aggregateAvailableModels(accounts = []) {
  const byUid = new Map();
  for (const account of accounts || []) {
    for (const uid of accountModelUids(account)) {
      if (!byUid.has(uid)) {
        byUid.set(uid, {
          windsurf_uid: uid,
          account_count: 0,
          accounts: [],
        });
      }
      const item = byUid.get(uid);
      item.account_count += 1;
      item.accounts.push({
        id: account.id || null,
        email: account.email || account.credentials?.email || null,
        status: account.status || null,
      });
    }
  }
  return [...byUid.values()].sort((a, b) => a.windsurf_uid.localeCompare(b.windsurf_uid));
}

function accountModelUids(account = {}) {
  const capabilities = account.capabilities || {};
  return unique([
    ...(Array.isArray(capabilities.raw_model_uids) ? capabilities.raw_model_uids : []),
    ...(Array.isArray(capabilities.get_user_status_model_uids) ? capabilities.get_user_status_model_uids : []),
    ...(Array.isArray(capabilities.get_model_statuses_model_uids) ? capabilities.get_model_statuses_model_uids : []),
    ...(Array.isArray(capabilities.models) ? capabilities.models : []),
  ].filter(value => typeof value === 'string' && value.length > 0));
}

function unique(values = []) {
  return [...new Set(values)];
}
