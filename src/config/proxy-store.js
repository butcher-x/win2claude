import { createJsonStore } from '../persistence/json-store.js';

const DEFAULT_STORE_PATH = '.win2claude/proxy.json';
const DEFAULT_STATE = Object.freeze({ global: null, perAccount: {} });
const PROXY_TYPES = new Set(['http', 'https', 'socks5']);
const PRIVATE_HOST_PATTERNS = [
  /^localhost$/i,
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^::1$/,
  /^fe80:/i,
  /^fc[0-9a-f]{2}:/i,
];

export class ProxyConfigError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'ProxyConfigError';
    this.code = code;
  }
}

export function createProxyStore(options = {}) {
  return new ProxyStore(options);
}

export class ProxyStore {
  constructor(options = {}) {
    this.store = options.store || createJsonStore({
      path: options.path || process.env.WIN2CLAUDE_PROXY_STORE || DEFAULT_STORE_PATH,
      defaultValue: cloneState(DEFAULT_STATE),
      validate: validateState,
    });
    this.allowPrivateHosts = options.allowPrivateHosts
      ?? process.env.WIN2CLAUDE_ALLOW_PRIVATE_PROXY === '1';
    this._loaded = false;
    this._loadPromise = null;
  }

  async ensureLoaded() {
    if (this._loaded) return;
    if (!this._loadPromise) {
      this._loadPromise = this.store.load().then(() => { this._loaded = true; });
    }
    await this._loadPromise;
  }

  async getRaw() {
    await this.ensureLoaded();
    return this.store.get();
  }

  async getMasked() {
    const state = await this.getRaw();
    return {
      global: maskProxy(state.global),
      perAccount: Object.fromEntries(Object.entries(state.perAccount || {}).map(([id, p]) => [id, maskProxy(p)])),
    };
  }

  async getEffectiveProxy(accountId) {
    const state = await this.getRaw();
    if (accountId && state.perAccount?.[accountId]) return state.perAccount[accountId];
    return state.global || null;
  }

  async setGlobal(input) {
    return this.store.patch(state => {
      const next = cloneState(state);
      next.global = input ? this._normalizeAndValidate(input, state.global) : null;
      return next;
    });
  }

  async setAccount(accountId, input) {
    if (!accountId) throw new ProxyConfigError('accountId is required', 'proxy_account_id_required');
    return this.store.patch(state => {
      const next = cloneState(state);
      if (!input || !input.host) {
        delete next.perAccount[accountId];
      } else {
        next.perAccount[accountId] = this._normalizeAndValidate(input, state.perAccount?.[accountId]);
      }
      return next;
    });
  }

  async remove(scope, accountId) {
    return this.store.patch(state => {
      const next = cloneState(state);
      if (scope === 'global') next.global = null;
      else if (scope === 'account' && accountId) delete next.perAccount[accountId];
      return next;
    });
  }

  _normalizeAndValidate(input, previous) {
    const merged = mergePassword(input, previous);
    const normalized = normalizeProxy(merged);
    if (!this.allowPrivateHosts && isPrivateHost(normalized.host)) {
      throw new ProxyConfigError(`Proxy host ${normalized.host} is private; set WIN2CLAUDE_ALLOW_PRIVATE_PROXY=1 to allow`, 'proxy_private_host');
    }
    return normalized;
  }
}

export function parseProxyUrl(input) {
  const text = String(input || '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  // type://[user:pass@]host:port
  let match = text.match(/^(?:(\w+):\/\/)?(?:([^\s:]+):([^\s@]+)@)?([^\s:]+):(\d+)$/);
  if (match) {
    const [, type, user, pass, host, port] = match;
    return finalize({
      type: (type || 'http').toLowerCase(),
      host,
      port: Number(port),
      username: user || '',
      password: pass || '',
    });
  }
  match = text.match(/^(\w+)\s+([^\s:]+)\s+(\d+)$/);
  if (match) {
    return finalize({
      type: match[1].toLowerCase(),
      host: match[2],
      port: Number(match[3]),
      username: '',
      password: '',
    });
  }
  match = text.match(/^(\w+)\s+([^\s:]+):(\d+)$/);
  if (match) {
    return finalize({
      type: match[1].toLowerCase(),
      host: match[2],
      port: Number(match[3]),
      username: '',
      password: '',
    });
  }
  return null;
}

function finalize(value) {
  if (!PROXY_TYPES.has(value.type)) value.type = 'http';
  if (!Number.isInteger(value.port) || value.port <= 0 || value.port > 65535) return null;
  return value;
}

export function maskProxy(value) {
  if (!value || typeof value !== 'object') return null;
  return {
    type: value.type,
    host: value.host,
    port: value.port,
    username: value.username || '',
    hasPassword: Boolean(value.password),
  };
}

export function isPrivateHost(host) {
  if (!host || typeof host !== 'string') return false;
  return PRIVATE_HOST_PATTERNS.some(pattern => pattern.test(host));
}

function mergePassword(next, previous) {
  if (!next || typeof next !== 'object') return next;
  if (Object.prototype.hasOwnProperty.call(next, 'password')) return next;
  if (previous?.password) return { ...next, password: previous.password };
  return next;
}

function normalizeProxy(value) {
  const type = String(value.type || 'http').toLowerCase();
  if (!PROXY_TYPES.has(type)) {
    throw new ProxyConfigError(`proxy.type must be one of ${[...PROXY_TYPES].join(', ')}`, 'proxy_type_invalid');
  }
  const host = String(value.host || '').trim();
  const port = Number(value.port);
  if (!host) throw new ProxyConfigError('proxy.host is required', 'proxy_host_required');
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new ProxyConfigError('proxy.port must be a valid TCP port', 'proxy_port_invalid');
  }
  return {
    type,
    host,
    port,
    username: value.username ? String(value.username) : '',
    password: value.password ? String(value.password) : '',
  };
}

function validateState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    return cloneState(DEFAULT_STATE);
  }
  const out = cloneState(DEFAULT_STATE);
  if (state.global && typeof state.global === 'object') {
    try { out.global = normalizeProxy(state.global); } catch { out.global = null; }
  }
  if (state.perAccount && typeof state.perAccount === 'object') {
    for (const [id, value] of Object.entries(state.perAccount)) {
      try { out.perAccount[id] = normalizeProxy(value); } catch { /* skip invalid entry */ }
    }
  }
  return out;
}

function cloneState(state) {
  return JSON.parse(JSON.stringify(state || DEFAULT_STATE));
}
