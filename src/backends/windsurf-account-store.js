import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { accountRuntimeSummary } from './windsurf-account-scheduler.js';

export const DEFAULT_ACCOUNT_STORE_PATH = '.win2claude/accounts.json';

/**
 * @typedef {Object} WindsurfAccount
 * @property {string} id
 * @property {string|null} [email]
 * @property {string|null} [label]
 * @property {string} method
 * @property {string} status
 * @property {Object} credentials
 * @property {string} tier
 * @property {Object|null} credits
 * @property {Object|null} capabilities
 * @property {string|null} addedAt
 * @property {string|null} updatedAt
 * @property {number} revision
 * @property {Object|null} lastError
 */

export class WindsurfAccountStoreError extends Error {
  constructor(message, code, options = {}) {
    super(message);
    this.name = 'WindsurfAccountStoreError';
    this.code = code;
    if (options.cause) this.cause = options.cause;
  }
}

export function createWindsurfAccountStore(options = {}) {
  return new WindsurfAccountStore(options);
}

export class WindsurfAccountStore {
  constructor(options = {}) {
    this.path = resolve(options.path || process.env.WIN2CLAUDE_ACCOUNT_STORE || DEFAULT_ACCOUNT_STORE_PATH);
    this.clock = typeof options.clock === 'function' ? options.clock : () => new Date();
    this._loaded = false;
    this._loadPromise = null;
    this._writeQueue = Promise.resolve();
    this._accounts = [];
  }

  async load() {
    if (this._loadPromise) return this._loadPromise;
    this._loadPromise = this._loadNow().finally(() => {
      this._loadPromise = null;
    });
    return this._loadPromise;
  }

  async _loadNow() {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    try {
      const raw = await readFile(this.path, 'utf8');
      const parsed = JSON.parse(raw || '{}');
      this._accounts = Array.isArray(parsed?.accounts) ? parsed.accounts.map(normalizeAccount) : [];
      this._loaded = true;
      return this._accounts;
    } catch (error) {
      if (error?.code === 'ENOENT') {
        this._accounts = [];
        this._loaded = true;
        await this._saveNow(this._accounts);
        return this._accounts;
      }
      if (error instanceof SyntaxError) {
        throw new WindsurfAccountStoreError(`Invalid Windsurf account store JSON at ${this.path}`, 'account_store_invalid_json', { cause: error });
      }
      throw error;
    }
  }

  async save(accounts = this._accounts) {
    return this._enqueueWrite(() => this._saveNow(accounts));
  }

  async _saveNow(accounts = this._accounts) {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    this._accounts = Array.isArray(accounts) ? accounts.map(normalizeAccount) : [];
    const tmp = `${this.path}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
    const body = `${JSON.stringify({ version: 1, accounts: this._accounts }, null, 2)}\n`;
    await writeFile(tmp, body, { mode: 0o600 });
    await rename(tmp, this.path);
    this._loaded = true;
    return this._accounts;
  }

  async list() {
    await this.ensureLoaded();
    await this._writeQueue;
    return [...this._accounts];
  }

  async add(input = {}) {
    await this.ensureLoaded();
    return this._enqueueWrite(async () => {
      const now = this.clock().toISOString();
      const id = input.id || `acc_${randomUUID()}`;
      const existing = this._accounts.find(item => item.id === id) || null;
      const account = normalizeAccount({
        id,
        email: input.email || input.credentials?.email || null,
        label: input.label || null,
        method: input.method || inferMethod(input),
        status: input.status || 'pending',
        credentials: normalizeCredentials(input),
        tier: input.tier || 'unknown',
        credits: input.credits || null,
        capabilities: input.capabilities || null,
        addedAt: input.addedAt || existing?.addedAt || now,
        updatedAt: input.updatedAt || now,
        revision: Number.isInteger(input.revision)
          ? input.revision
          : nextRevision(existing),
        lastUsedAt: input.lastUsedAt || null,
        lastError: input.lastError || null,
        lastProbeAt: input.lastProbeAt || null,
        cooldownUntil: input.cooldownUntil || null,
        modelCooldowns: normalizeObject(input.modelCooldowns),
        blockedModels: normalizeStringList(input.blockedModels),
        tierManual: Boolean(input.tierManual),
        errorCount: Number.isInteger(input.errorCount) ? input.errorCount : 0,
        lastRateLimitAt: input.lastRateLimitAt || null,
        lastAuthErrorAt: input.lastAuthErrorAt || null,
        lastTransientErrorAt: input.lastTransientErrorAt || null,
        metadata: input.metadata || null,
      });
      const index = this._accounts.findIndex(item => item.id === account.id);
      if (index === -1) this._accounts.push(account);
      else this._accounts[index] = account;
      await this._saveNow();
      return account;
    });
  }

  async remove(id) {
    await this.ensureLoaded();
    return this._enqueueWrite(async () => {
      const index = this._accounts.findIndex(account => account?.id === id);
      if (index === -1) return false;
      this._accounts.splice(index, 1);
      await this._saveNow();
      return true;
    });
  }

  async update(id, updater = {}) {
    await this.ensureLoaded();
    return this._enqueueWrite(async () => {
      const index = this._accounts.findIndex(account => account?.id === id);
      if (index === -1) return null;
      const current = this._accounts[index];
      const patch = typeof updater === 'function'
        ? (updater(cloneAccount(current)) || {})
        : (updater || {});
      this._accounts[index] = mergeAccountUpdate(current, patch, this.clock().toISOString());
      await this._saveNow();
      return this._accounts[index];
    });
  }

  async publicList(options = {}) {
    const accounts = await this.list();
    return accounts.map(account => publicAccount(account, options));
  }

  async ensureLoaded() {
    if (!this._loaded) await this.load();
  }

  async fileMode() {
    const info = await stat(this.path);
    return info.mode & 0o777;
  }

  _enqueueWrite(operation) {
    const run = this._writeQueue.then(operation, operation);
    this._writeQueue = run.catch(() => {});
    return run;
  }
}

export function publicAccount(account = {}, options = {}) {
  const credentials = account.credentials || {};
  const tokenValue = account.jwt
    || credentials.jwt
    || account.token
    || credentials.token
    || account.sessionToken
    || credentials.sessionToken
    || account.apiKey
    || credentials.apiKey
    || credentials.api_key
    || credentials.auth1Token
    || credentials.access_token
    || credentials.refresh_token;
  const runtime = accountRuntimeSummary(account, options);
  return {
    id: account.id,
    email: account.email || credentials.email || null,
    label: account.label || null,
    method: account.method,
    status: account.status,
    tier: account.tier || 'unknown',
    addedAt: account.addedAt || null,
    updatedAt: account.updatedAt || null,
    credits: account.credits || null,
    capabilities: account.capabilities || null,
    lastUsedAt: account.lastUsedAt || null,
    lastError: account.lastError || null,
    lastProbeAt: account.lastProbeAt || null,
    cooldownUntil: account.cooldownUntil || null,
    modelCooldowns: publicModelCooldowns(account.modelCooldowns),
    blockedModels: Array.isArray(account.blockedModels) ? [...account.blockedModels] : [],
    tierManual: Boolean(account.tierManual),
    errorCount: Number.isInteger(account.errorCount) ? account.errorCount : 0,
    lastRateLimitAt: account.lastRateLimitAt || null,
    lastAuthErrorAt: account.lastAuthErrorAt || null,
    lastTransientErrorAt: account.lastTransientErrorAt || null,
    runtime: {
      inflight: runtime.inflight,
      rpmUsed: runtime.rpmUsed,
      rpmLimit: runtime.rpmLimit,
      rpmWindowMs: runtime.rpmWindowMs,
      stickyHit: runtime.stickyHit,
    },
    proxy: publicProxy(account.proxy || account.metadata?.proxy || null),
    keyPrefix: maskSecret(tokenValue),
    apiKey_masked: maskSecret(credentials.api_key || credentials.apiKey || account.apiKey),
    token_masked: maskSecret(credentials.token || credentials.sessionToken || account.sessionToken || credentials.jwt || account.jwt),
  };
}

export function maskSecret(value) {
  if (!value || typeof value !== 'string') return null;
  if (value.length <= 8) return `${value.slice(0, 2)}...`;
  return `${value.slice(0, 4)}...${value.slice(-4)}`;
}

function normalizeAccount(input = {}) {
  return {
    id: input.id,
    email: input.email || input.credentials?.email || null,
    label: input.label || null,
    method: input.method || inferMethod(input),
    status: input.status || 'pending',
    credentials: input.credentials && typeof input.credentials === 'object' ? { ...input.credentials } : {},
    tier: input.tier || 'unknown',
    credits: input.credits || null,
    capabilities: input.capabilities || null,
    addedAt: input.addedAt || null,
    updatedAt: input.updatedAt || input.addedAt || null,
    revision: Number.isInteger(input.revision) ? input.revision : 0,
    lastUsedAt: input.lastUsedAt || null,
    lastError: input.lastError || null,
    lastProbeAt: input.lastProbeAt || null,
    cooldownUntil: input.cooldownUntil || null,
    modelCooldowns: normalizeObject(input.modelCooldowns),
    blockedModels: normalizeStringList(input.blockedModels),
    tierManual: Boolean(input.tierManual),
    errorCount: Number.isInteger(input.errorCount) ? input.errorCount : 0,
    lastRateLimitAt: input.lastRateLimitAt || null,
    lastAuthErrorAt: input.lastAuthErrorAt || null,
    lastTransientErrorAt: input.lastTransientErrorAt || null,
    metadata: input.metadata || null,
    ...(input.userId ? { userId: input.userId } : {}),
    ...(input.jwt ? { jwt: input.jwt } : {}),
    ...(input.token ? { token: input.token } : {}),
    ...(input.appVersion ? { appVersion: input.appVersion } : {}),
    ...(input.locale ? { locale: input.locale } : {}),
  };
}

function mergeAccountUpdate(current = {}, patch = {}, updatedAt) {
  const out = normalizeAccount({
    ...current,
    ...patch,
    id: current.id,
    credentials: patch.credentials
      ? { ...(current.credentials || {}), ...patch.credentials }
      : current.credentials,
    metadata: patch.metadata
      ? { ...(current.metadata || {}), ...patch.metadata }
      : current.metadata,
    modelCooldowns: patch.replaceModelCooldowns
      ? normalizeObject(patch.modelCooldowns)
      : (patch.modelCooldowns
      ? { ...(current.modelCooldowns || {}), ...patch.modelCooldowns }
      : current.modelCooldowns),
    updatedAt: patch.updatedAt || updatedAt,
    revision: nextRevision(current, patch),
  });
  return out;
}

function normalizeObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
}

function normalizeStringList(value) {
  return Array.isArray(value) ? [...new Set(value.filter(item => typeof item === 'string' && item.length > 0))] : [];
}

function publicModelCooldowns(value = {}) {
  const out = {};
  for (const [modelUid, until] of Object.entries(value || {})) {
    if (typeof modelUid === 'string' && modelUid && typeof until === 'string') out[modelUid] = until;
  }
  return out;
}

function publicProxy(value = null) {
  if (!value || typeof value !== 'object') return null;
  return {
    type: value.type || null,
    host: value.host || null,
    port: value.port || null,
    username: value.username ? maskSecret(String(value.username)) : null,
  };
}

function nextRevision(current = null, patch = {}) {
  const currentRevision = Number.isInteger(current?.revision) ? current.revision : 0;
  const patchRevision = Number.isInteger(patch?.revision) ? patch.revision : currentRevision;
  return Math.max(currentRevision + 1, patchRevision);
}

function cloneAccount(account) {
  return normalizeAccount(JSON.parse(JSON.stringify(account || {})));
}

function normalizeCredentials(input = {}) {
  return {
    ...(input.credentials && typeof input.credentials === 'object' ? input.credentials : {}),
    ...(input.email ? { email: input.email } : {}),
    ...(input.password ? { password: input.password } : {}),
    ...(input.jwt ? { jwt: input.jwt } : {}),
    ...(input.token ? { token: input.token } : {}),
    ...(input.sessionToken ? { sessionToken: input.sessionToken } : {}),
    ...(input.apiKey ? { apiKey: input.apiKey } : {}),
    ...(input.auth1Token ? { auth1Token: input.auth1Token } : {}),
    ...(input.refresh_token ? { refresh_token: input.refresh_token } : {}),
    ...(input.access_token ? { access_token: input.access_token } : {}),
    ...(input.api_key ? { api_key: input.api_key } : {}),
    ...(input.userId ? { userId: input.userId } : {}),
  };
}

function inferMethod(input = {}) {
  if (input.method) return input.method;
  const credentials = input.credentials || input;
  if (credentials.jwt || credentials.token || credentials.sessionToken || credentials.apiKey || credentials.access_token) return 'token';
  if (credentials.api_key) return 'api_key';
  if (credentials.email || input.email) return 'email_password';
  return 'unknown';
}
