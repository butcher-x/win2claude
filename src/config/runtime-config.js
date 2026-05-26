import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { createJsonStore } from '../persistence/json-store.js';

const DEFAULT_STORE_PATH = '.win2claude/runtime-config.json';

export const DEFAULT_EXPERIMENTAL_FLAGS = Object.freeze({
  cascadeReuse: false,
  modelIdentityInjection: false,
  systemPrompts: {},
});

export const DEFAULT_QUOTA_THRESHOLDS = Object.freeze({
  droughtPercent: 5,
});

const DEFAULT_STATE = Object.freeze({
  experimental: { ...DEFAULT_EXPERIMENTAL_FLAGS },
  quotaThresholds: { ...DEFAULT_QUOTA_THRESHOLDS },
  credentials: {
    dashboardPasswordHash: null,
    dashboardPasswordSalt: null,
  },
});

export class RuntimeConfigError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'RuntimeConfigError';
    this.code = code;
  }
}

export function createRuntimeConfigStore(options = {}) {
  return new RuntimeConfigStore(options);
}

export class RuntimeConfigStore {
  constructor(options = {}) {
    this.store = options.store || createJsonStore({
      path: options.path || process.env.WIN2CLAUDE_RUNTIME_CONFIG || DEFAULT_STORE_PATH,
      defaultValue: cloneState(DEFAULT_STATE),
      validate: validateState,
    });
    this._cache = cloneState(DEFAULT_STATE);
    this._loaded = false;
    this._loadPromise = null;
  }

  async ensureLoaded() {
    if (this._loaded) return;
    if (!this._loadPromise) {
      this._loadPromise = this.store.load().then(value => {
        this._cache = value;
        this._loaded = true;
      });
    }
    await this._loadPromise;
  }

  async getExperimental() {
    await this.ensureLoaded();
    return { ...this._cache.experimental, systemPrompts: { ...this._cache.experimental.systemPrompts } };
  }

  async setExperimental(patch = {}) {
    return this.store.patch(state => {
      const next = cloneState(state);
      next.experimental = mergeExperimental(state.experimental, patch);
      this._cache = next;
      return next;
    });
  }

  async setSystemPrompt(key, prompt) {
    return this.store.patch(state => {
      const next = cloneState(state);
      const prompts = { ...(next.experimental.systemPrompts || {}) };
      if (prompt == null || prompt === '') delete prompts[key];
      else prompts[key] = String(prompt);
      next.experimental = { ...next.experimental, systemPrompts: prompts };
      this._cache = next;
      return next;
    });
  }

  async getQuotaThresholds() {
    await this.ensureLoaded();
    return { ...this._cache.quotaThresholds };
  }

  async setDashboardPassword(plaintext) {
    return this.store.patch(state => {
      const next = cloneState(state);
      if (!plaintext) {
        next.credentials = { dashboardPasswordHash: null, dashboardPasswordSalt: null };
      } else {
        if (typeof plaintext !== 'string' || plaintext.length < 8) {
          throw new RuntimeConfigError('dashboardPassword must be at least 8 characters', 'dashboard_password_too_short');
        }
        const salt = randomBytes(16).toString('hex');
        const hash = scryptSync(plaintext, salt, 64).toString('hex');
        next.credentials = { dashboardPasswordHash: hash, dashboardPasswordSalt: salt };
      }
      this._cache = next;
      return next;
    });
  }

  async hasDashboardPassword() {
    await this.ensureLoaded();
    return Boolean(this._cache.credentials?.dashboardPasswordHash);
  }

  async verifyDashboardPassword(plaintext) {
    await this.ensureLoaded();
    const { dashboardPasswordHash, dashboardPasswordSalt } = this._cache.credentials || {};
    if (!dashboardPasswordHash || !dashboardPasswordSalt) return false;
    if (typeof plaintext !== 'string' || !plaintext) return false;
    try {
      const expected = Buffer.from(dashboardPasswordHash, 'hex');
      const actual = scryptSync(plaintext, dashboardPasswordSalt, expected.length);
      return expected.length === actual.length && timingSafeEqual(expected, actual);
    } catch {
      return false;
    }
  }

  async getCredentialsState() {
    await this.ensureLoaded();
    return {
      dashboardPasswordSet: Boolean(this._cache.credentials?.dashboardPasswordHash),
    };
  }
}

function mergeExperimental(current = DEFAULT_EXPERIMENTAL_FLAGS, patch = {}) {
  const out = { ...DEFAULT_EXPERIMENTAL_FLAGS, ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'systemPrompts') {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        out.systemPrompts = sanitizeSystemPrompts({ ...(out.systemPrompts || {}), ...value });
      }
    } else if (typeof value === 'boolean') {
      out[key] = value;
    } else if (typeof value === 'string' || typeof value === 'number') {
      out[key] = value;
    }
  }
  out.systemPrompts = sanitizeSystemPrompts(out.systemPrompts || {});
  return out;
}

function sanitizeSystemPrompts(value) {
  const out = {};
  for (const [key, prompt] of Object.entries(value || {})) {
    if (typeof key === 'string' && key && (typeof prompt === 'string' || prompt == null)) {
      if (prompt) out[key] = String(prompt);
    }
  }
  return out;
}

function validateState(state) {
  if (!state || typeof state !== 'object') return cloneState(DEFAULT_STATE);
  const out = cloneState(DEFAULT_STATE);
  if (state.experimental && typeof state.experimental === 'object') {
    out.experimental = mergeExperimental(DEFAULT_EXPERIMENTAL_FLAGS, state.experimental);
  }
  if (state.quotaThresholds && typeof state.quotaThresholds === 'object') {
    out.quotaThresholds = {
      droughtPercent: numberOr(state.quotaThresholds.droughtPercent, DEFAULT_QUOTA_THRESHOLDS.droughtPercent),
    };
  }
  if (state.credentials && typeof state.credentials === 'object') {
    out.credentials = {
      dashboardPasswordHash: typeof state.credentials.dashboardPasswordHash === 'string'
        ? state.credentials.dashboardPasswordHash : null,
      dashboardPasswordSalt: typeof state.credentials.dashboardPasswordSalt === 'string'
        ? state.credentials.dashboardPasswordSalt : null,
    };
  }
  return out;
}

function numberOr(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function cloneState(state) {
  return JSON.parse(JSON.stringify(state || DEFAULT_STATE));
}
