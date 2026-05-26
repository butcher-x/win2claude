import { accountCounts, isDroughtMode } from './windsurf-account-scheduler.js';
import { publicAccount } from './windsurf-account-store.js';
import { authProbeError } from './windsurf-error-mapper.js';
import { jsonResult, sseResult } from './result.js';
import { listSupportedWindModels } from '../protocol/windsurf/model-catalog.js';
import { parseBatchImportInput } from './windsurf-import-parser.js';
import { parseProxyUrl } from '../config/proxy-store.js';

export function createWindsurfAccountAdmin(options = {}) {
  return new WindsurfAccountAdmin(options);
}

export class WindsurfAccountAdmin {
  constructor(options = {}) {
    if (!options.accountPool) throw new Error('WindsurfAccountAdmin requires accountPool');
    this.accountPool = options.accountPool;
    this.authClient = options.authClient || this.accountPool.authClient;
    this.loginClient = options.loginClient || null;
    this.oauthClient = options.oauthClient || null;
    this.clock = typeof options.clock === 'function' ? options.clock : () => new Date();
  }

  async listAccounts() {
    await this.accountPool.loadAccounts();
    const now = this.clock();
    const counts = accountCounts(this.accountPool.accounts, now, { ...this.schedulerOptions(), detailed: true });
    return jsonResult(200, {
        accounts: this.accountPool.accounts.map(account => this.publicView(account, now)),
        total: counts.total,
        active: counts.active,
        eligible: counts.eligible,
        model_limited: counts.model_limited,
        error: counts.error,
      }, { 'content-type': 'application/json' });
  }

  async listModels() {
    await this.accountPool.loadAccounts();
    const supportedModels = listSupportedWindModels();
    const supportedUids = supportedModelUids(supportedModels);
    return jsonResult(200, {
        supported_models: supportedModels,
        available_models: aggregateAvailableModels(this.accountPool.accounts),
        accounts: this.accountPool.accounts.map(account => {
          const publicView = this.publicView(account);
          const uids = accountModelUids(account);
          return {
            id: publicView.id,
            email: publicView.email,
            status: publicView.status,
            tier: publicView.tier,
            model_count: uids.length,
            model_uids: uids,
            model_matrix: this.accountModelMatrix(account, supportedUids),
            has_capabilities: Boolean(account.capabilities),
            lastProbeAt: publicView.lastProbeAt,
          };
        }),
      }, { 'content-type': 'application/json' });
  }

  async addAccount(input = {}) {
    const method = String(input.method || inferAddMethod(input)).toLowerCase();
    if (method === 'email_password' || method === 'email-password') return this._addByEmailPassword(input);
    if (method === 'token') return this._addByToken(input);
    if (method === 'api_key' || method === 'apikey') return this._addByApiKey(input);
    if (method === 'oauth') return this._addByOAuth(input);
    if (method === 'batch') return this._addBatch(input);
    return jsonResult(400, { error: `Unsupported add method: ${method}`, code: 'add_account_method_unsupported' });
  }

  async _addByEmailPassword(input = {}) {
    if (!input.email || !input.password) {
      return jsonResult(400, { error: 'Provide email and password' });
    }
    if (!this.loginClient) return jsonResult(501, { error: 'Email/password login client is not configured' });
    let login;
    try {
      login = await this.loginClient.login(input.email, input.password);
    } catch (error) {
      return authProbeError(error);
    }
    return this._probeAndPersist({
      id: this._newAccountId(),
      email: login.email || input.email,
      method: 'email_password',
      label: input.label || null,
      status: 'pending',
      credentials: {
        email: input.email,
        sessionToken: login.sessionToken,
        apiKey: login.apiKey || login.sessionToken,
        ...(login.accountId ? { accountId: login.accountId } : {}),
        ...(login.primaryOrgId ? { primaryOrgId: login.primaryOrgId } : {}),
      },
      metadata: { authSource: login.source || 'windsurf_login' },
      addedAt: new Date().toISOString(),
    });
  }

  async _addByToken(input = {}) {
    const token = String(input.token || '').trim();
    if (!token) return jsonResult(400, { error: 'Provide a Windsurf auth token' });
    return this._probeAndPersist({
      id: this._newAccountId(),
      email: input.email || input.label || null,
      method: 'token',
      label: input.label || null,
      status: 'pending',
      credentials: {
        token,
        sessionToken: token,
        apiKey: token,
      },
      metadata: { authSource: 'token_paste' },
      addedAt: new Date().toISOString(),
    });
  }

  async _addByApiKey(input = {}) {
    const apiKey = String(input.api_key || input.apiKey || '').trim();
    if (!apiKey) return jsonResult(400, { error: 'Provide a Windsurf api_key' });
    return this._probeAndPersist({
      id: this._newAccountId(),
      email: input.email || input.label || null,
      method: 'api_key',
      label: input.label || null,
      status: 'pending',
      credentials: {
        apiKey,
        api_key: apiKey,
      },
      metadata: {
        authSource: 'api_key_paste',
        ...(input.apiServerUrl ? { apiServerUrl: input.apiServerUrl } : {}),
      },
      addedAt: new Date().toISOString(),
    });
  }

  async _addByOAuth(input = {}) {
    if (!this.oauthClient) return jsonResult(501, { error: 'OAuth client is not configured' });
    const idToken = String(input.idToken || input.id_token || '').trim();
    if (!idToken) return jsonResult(400, { error: 'Provide a Firebase idToken' });
    let registration;
    try {
      registration = await this.oauthClient.registerWithFirebaseToken(idToken);
    } catch (error) {
      return authProbeError(error);
    }
    return this._probeAndPersist({
      id: this._newAccountId(),
      email: input.email || registration.name || null,
      method: 'oauth',
      label: input.label || input.provider || 'OAuth',
      status: 'pending',
      credentials: {
        apiKey: registration.apiKey,
        ...(input.refreshToken ? { refreshToken: input.refreshToken } : {}),
        ...(input.refresh_token ? { refresh_token: input.refresh_token } : {}),
        ...(idToken ? { idToken } : {}),
      },
      metadata: {
        authSource: `oauth_${input.provider || 'firebase'}`,
        ...(registration.apiServerUrl ? { apiServerUrl: registration.apiServerUrl } : {}),
      },
      addedAt: new Date().toISOString(),
    });
  }

  async _addBatch(input = {}) {
    const text = String(input.text || '').trim();
    if (!text) return jsonResult(400, { error: 'Provide batch text or JSON' });
    let parsed;
    try {
      parsed = parseBatchImportInput(text, parseProxyUrl);
    } catch (error) {
      return jsonResult(400, { error: error.message, code: error.code || 'batch_import_invalid' });
    }
    const results = [];
    for (const [index, item] of parsed.items.entries()) {
      results.push(await this._importBatchItem(item, index + 1));
    }
    return jsonResult(200, batchSummary(parsed, results));
  }

  async streamBatchImport(input = {}) {
    const text = String(input.text || '').trim();
    if (!text) return jsonResult(400, { error: 'Provide batch text or JSON' });
    let parsed;
    try {
      parsed = parseBatchImportInput(text, parseProxyUrl);
    } catch (error) {
      return jsonResult(400, { error: error.message, code: error.code || 'batch_import_invalid' });
    }

    return sseResult(async (res) => {
      const results = [];
      writeBatchEvent(res, 'batch_start', { mode: parsed.mode, total: parsed.items.length });
      for (const [index, item] of parsed.items.entries()) {
        const result = await this._importBatchItem(item, index + 1);
        results.push(result);
        writeBatchEvent(res, 'batch_item', { ...result, total: parsed.items.length });
      }
      writeBatchEvent(res, 'batch_done', batchSummary(parsed, results));
      res.end();
    });
  }

  async _importBatchItem(item, index) {
    if (item.kind === 'issue') {
      return {
        success: false,
        skipped: true,
        index,
        lineNumber: item.lineNumber,
        label: item.label,
        kind: item.kind,
        error: item.error,
      };
    }

    const single = await this.addAccount(item);
    return {
      success: single.status >= 200 && single.status < 300,
      skipped: false,
      index,
      lineNumber: item.lineNumber,
      label: item.label,
      kind: item.kind,
      status: single.status,
      account: single.body?.account || null,
      code: resultCode(single.body),
      error: resultError(single.body),
    };
  }

  async _probeAndPersist(accountInput) {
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
    const now = this.clock();
    const counts = accountCounts(this.accountPool.accounts, now, { ...this.schedulerOptions(), detailed: true });
    return jsonResult(200, {
        success: true,
        account: this.publicView(account, now),
        total: counts.total,
        active: counts.active,
        eligible: counts.eligible,
        model_limited: counts.model_limited,
        error: counts.error,
        ...(this.accountPool.accountStore ? {} : { warning: 'Account storage is in-memory until WIN2CLAUDE_ACCOUNT_STORE/default store is enabled.' }),
      }, { 'content-type': 'application/json' });
  }

  _newAccountId() {
    return `acc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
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
          account: this.publicView(account),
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
      const updated = result.body?.account || this.publicView(this.accountPool.accounts.find(item => item?.id === account.id) || account);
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

  async updateAccount(id, input = {}) {
    await this.accountPool.loadAccounts();
    const account = this.accountPool.accounts.find(item => item?.id === id);
    if (!account) return jsonResult(404, { error: 'Account not found' });
    const patch = {};
    if (Object.hasOwn(input, 'status')) {
      const status = String(input.status || '');
      if (!['active', 'pending', 'cooldown', 'rate_limited', 'auth_error', 'disabled', 'error'].includes(status)) {
        return jsonResult(400, { error: 'Invalid account status' });
      }
      patch.status = status;
    }
    if (Object.hasOwn(input, 'label')) patch.label = input.label ? String(input.label).slice(0, 120) : null;
    if (Object.hasOwn(input, 'tier')) patch.tier = input.tier ? String(input.tier).slice(0, 80) : 'unknown';
    if (Object.hasOwn(input, 'tierManual')) patch.tierManual = Boolean(input.tierManual);
    if (Object.hasOwn(input, 'blockedModels')) {
      if (!Array.isArray(input.blockedModels)) return jsonResult(400, { error: 'blockedModels must be an array' });
      patch.blockedModels = [...new Set(input.blockedModels.filter(item => typeof item === 'string' && item.length > 0))];
    }
    if (Object.hasOwn(input, 'proxy')) {
      const proxy = normalizeProxy(input.proxy);
      if (proxy.error) return jsonResult(400, { error: proxy.error });
      patch.metadata = { ...(patch.metadata || {}), proxy: proxy.value };
    }
    if (input.resetErrors) {
      patch.errorCount = 0;
      patch.lastError = null;
      patch.lastAuthErrorAt = null;
      patch.lastTransientErrorAt = null;
      patch.lastRateLimitAt = null;
    }
    if (input.clearCooldowns) {
      patch.cooldownUntil = null;
      patch.modelCooldowns = {};
      patch.replaceModelCooldowns = true;
      patch.lastRateLimitAt = null;
      patch.lastError = null;
    }
    const updated = await this.accountPool.patchAccount(account, patch);
    return jsonResult(200, { success: true, account: this.publicView(updated || account) }, { 'content-type': 'application/json' });
  }

  schedulerOptions() {
    return {
      rpmWindowMs: this.accountPool.scheduler?.rpmWindowMs,
      tierRpm: this.accountPool.scheduler?.tierRpm,
    };
  }

  publicView(account, now = this.clock()) {
    return publicAccount(account, { ...this.schedulerOptions(), now });
  }

  async getAnomalies() {
    await this.accountPool.loadAccounts();
    const now = this.clock();
    const accounts = this.accountPool.accounts;
    const anomalous = [];
    const disabled = [];
    const banned = [];
    const accountCooldown = [];
    const modelRateLimited = [];
    const rateLimitedById = new Map();
    const rateLimited = [];
    const health = [];
    const nowMs = now.getTime();
    for (const account of accounts) {
      const view = this.publicView(account, now);
      const accountCooldownUntil = activeUntil(view.cooldownUntil, nowMs);
      const modelCooldowns = activeModelCooldowns(view.modelCooldowns, nowMs);
      const modelCooldownCount = Object.keys(modelCooldowns).length;
      const summary = {
        id: view.id,
        email: view.email,
        label: view.label,
        status: view.status,
        errorCount: view.errorCount,
        lastError: view.lastError,
        lastUsedAt: view.lastUsedAt,
        cooldownUntil: view.cooldownUntil,
        accountCooldownUntil,
        modelCooldowns,
        modelCooldownCount,
      };
      if (view.status === 'auth_error' || view.status === 'error') anomalous.push(summary);
      if (view.status === 'disabled') disabled.push(summary);
      if (view.status === 'banned') banned.push(summary);
      if (accountCooldownUntil) {
        accountCooldown.push(summary);
        rateLimitedById.set(summary.id, summary);
      }
      if (modelCooldownCount) {
        modelRateLimited.push(summary);
        rateLimitedById.set(summary.id, summary);
      }
      health.push(summary);
    }
    rateLimited.push(...rateLimitedById.values());
    const droughtThreshold = Number(process.env.WIN2CLAUDE_DROUGHT_THRESHOLD) || 5;
    const drought = isDroughtMode(accounts, { ...this.schedulerOptions(), now, threshold: droughtThreshold });
    return jsonResult(200, {
      anomalous,
      disabled,
      banned,
      accountCooldown,
      modelRateLimited,
      rateLimited,
      health,
      droughtMode: drought,
      droughtThresholdPercent: droughtThreshold,
      counts: {
        total: accounts.length,
        anomalous: anomalous.length,
        disabled: disabled.length,
        banned: banned.length,
        accountCooldown: accountCooldown.length,
        modelCooldown: modelRateLimited.length,
        rateLimited: rateLimited.length,
      },
    });
  }

  async revealAccountKey(id) {
    if (process.env.WIN2CLAUDE_ALLOW_REVEAL_KEY !== '1') {
      return jsonResult(403, { error: 'Account key reveal is disabled', code: 'reveal_key_disabled' });
    }
    await this.accountPool.loadAccounts();
    const account = this.accountPool.accounts.find(item => item.id === id);
    if (!account) return jsonResult(404, { error: 'Account not found', code: 'account_not_found' });
    const secret = accountSecret(account);
    return jsonResult(200, {
      id: account.id,
      apiKey_masked: maskLast4(secret),
      apiKey_last4: secret ? String(secret).slice(-4) : null,
      rotatedAt: account.keyRotatedAt || account.updatedAt || account.addedAt || null,
    });
  }

  accountModelMatrix(account = {}, supportedUids = []) {
    const cap = account.capabilities || {};
    const allowed = new Set([
      ...(Array.isArray(cap.raw_model_uids) ? cap.raw_model_uids : []),
      ...(Array.isArray(cap.models) ? cap.models : []),
      ...(Array.isArray(cap.get_user_status_model_uids) ? cap.get_user_status_model_uids : []),
      ...(Array.isArray(cap.get_model_statuses_model_uids) ? cap.get_model_statuses_model_uids : []),
    ]);
    const blocked = new Set(account.blockedModels || []);
    const cooldownUntil = account.modelCooldowns || {};
    const now = this.clock().getTime();
    const cooldown = new Set();
    for (const [uid, until] of Object.entries(cooldownUntil)) {
      if (uid === '__all__') continue;
      const parsed = Date.parse(until);
      if (Number.isFinite(parsed) && parsed > now) cooldown.add(uid);
    }
    const supported = new Set(supportedUids || []);
    const unknown = [];
    for (const uid of supported) {
      if (!allowed.has(uid) && !blocked.has(uid) && !cooldown.has(uid)) unknown.push(uid);
    }
    return {
      available: [...allowed].filter(uid => !blocked.has(uid) && !cooldown.has(uid)),
      blocked: [...blocked],
      cooldown: [...cooldown],
      unknown,
    };
  }
}

function activeUntil(value, nowMs) {
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) && parsed > nowMs ? value : null;
}

function activeModelCooldowns(modelCooldowns = {}, nowMs) {
  const out = {};
  for (const [uid, until] of Object.entries(modelCooldowns || {})) {
    if (uid === '__all__') continue;
    const parsed = Date.parse(until || '');
    if (Number.isFinite(parsed) && parsed > nowMs) out[uid] = until;
  }
  return out;
}

function batchSummary(parsed, results) {
  const successCount = results.filter(result => result.success).length;
  const failCount = results.filter(result => !result.success && !result.skipped).length;
  const skippedCount = results.filter(result => result.skipped).length;
  return {
    success: true,
    mode: parsed.mode,
    total: results.length,
    successCount,
    failCount,
    skippedCount,
    results,
  };
}

function writeBatchEvent(res, event, data) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function resultError(body = {}) {
  if (!body) return null;
  if (typeof body.error === 'string') return body.error;
  if (body.error?.message) return body.error.message;
  if (body.message) return body.message;
  return null;
}

function resultCode(body = {}) {
  if (!body) return null;
  if (body.code) return body.code;
  if (body.error?.code) return body.error.code;
  return null;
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

function supportedModelUids(models = []) {
  return unique((models || []).flatMap(model => [
    model?.windsurf_uid,
    model?.thinking?.windsurf_uid,
    ...Object.values(model?.effort?.windsurf_uids || {}),
    ...Object.values(model?.effort?.thinking_windsurf_uids || {}),
  ].filter(value => typeof value === 'string' && value.length > 0)));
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

function normalizeProxy(value) {
  if (value == null || value === false || value === '') return { value: null };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: 'proxy must be an object' };
  const type = String(value.type || '').toLowerCase();
  if (!['http', 'socks5'].includes(type)) return { error: 'proxy.type must be http or socks5' };
  const host = String(value.host || '').trim();
  const port = Number(value.port);
  if (!host) return { error: 'proxy.host is required' };
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return { error: 'proxy.port must be a valid port' };
  return {
    value: {
      type,
      host,
      port,
      ...(value.username ? { username: String(value.username) } : {}),
      ...(value.password ? { password: String(value.password) } : {}),
    },
  };
}

function inferAddMethod(input = {}) {
  if (input.method) return input.method;
  if (typeof input.text === 'string' && input.text.trim()) return 'batch';
  if (input.idToken || input.id_token) return 'oauth';
  if (input.token) return 'token';
  if (input.api_key || input.apiKey) return 'api_key';
  if (input.email && input.password) return 'email_password';
  return 'unknown';
}

function accountSecret(account = {}) {
  const credentials = account.credentials || {};
  return account.apiKey
    || credentials.apiKey
    || credentials.api_key
    || credentials.token
    || credentials.sessionToken
    || credentials.jwt
    || credentials.access_token
    || null;
}

function maskLast4(value) {
  if (!value) return null;
  return `***${String(value).slice(-4)}`;
}
