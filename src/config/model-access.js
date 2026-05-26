import { createJsonStore } from '../persistence/json-store.js';

const DEFAULT_STORE_PATH = '.win2claude/model-access.json';
const VALID_MODES = new Set(['all', 'allowlist', 'blocklist']);
const DEFAULT_STATE = Object.freeze({ mode: 'all', list: [] });

export class ModelAccessError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'ModelAccessError';
    this.code = code;
  }
}

export function createModelAccessStore(options = {}) {
  return new ModelAccessStore(options);
}

export class ModelAccessStore {
  constructor(options = {}) {
    this.store = options.store || createJsonStore({
      path: options.path || process.env.WIN2CLAUDE_MODEL_ACCESS_STORE || DEFAULT_STORE_PATH,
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

  async getConfig() {
    await this.ensureLoaded();
    return cloneState(this._cache);
  }

  async setConfig({ mode, list } = {}) {
    return this.store.patch(state => {
      const next = cloneState(state);
      if (mode != null) {
        if (!VALID_MODES.has(mode)) {
          throw new ModelAccessError(`mode must be one of ${[...VALID_MODES].join(', ')}`, 'model_access_mode_invalid');
        }
        next.mode = mode;
      }
      if (Array.isArray(list)) {
        next.list = uniqueStrings(list);
      }
      this._cache = next;
      return next;
    });
  }

  async addModel(modelId) {
    if (typeof modelId !== 'string' || !modelId) {
      throw new ModelAccessError('modelId must be a non-empty string', 'model_access_id_invalid');
    }
    return this.store.patch(state => {
      const next = cloneState(state);
      if (!next.list.includes(modelId)) next.list.push(modelId);
      this._cache = next;
      return next;
    });
  }

  async removeModel(modelId) {
    return this.store.patch(state => {
      const next = cloneState(state);
      next.list = next.list.filter(item => item !== modelId);
      this._cache = next;
      return next;
    });
  }

  async isModelAllowed(modelId) {
    await this.ensureLoaded();
    return decideAllowed(this._cache, modelId);
  }

  /** Synchronous decision once the store is loaded — for hot paths. */
  isModelAllowedSync(modelId) {
    return decideAllowed(this._cache, modelId);
  }
}

export function decideAllowed(state, modelId) {
  if (!state || state.mode === 'all') return { allowed: true };
  const list = Array.isArray(state.list) ? state.list : [];
  if (state.mode === 'allowlist') {
    if (list.includes(modelId)) return { allowed: true };
    for (const sib of thinkingSiblings(modelId)) {
      if (list.includes(sib)) return { allowed: true };
    }
    return { allowed: false, reason: `Model ${modelId} is not on the allowlist`, code: 'model_not_in_allowlist' };
  }
  if (state.mode === 'blocklist') {
    if (list.includes(modelId)) {
      return { allowed: false, reason: `Model ${modelId} is on the blocklist`, code: 'model_on_blocklist' };
    }
    for (const sib of thinkingSiblings(modelId)) {
      if (list.includes(sib)) {
        return { allowed: false, reason: `Model ${modelId} inherits the blocklist entry for ${sib}`, code: 'model_on_blocklist' };
      }
    }
    return { allowed: true };
  }
  return { allowed: true };
}

function thinkingSiblings(modelId) {
  if (typeof modelId !== 'string' || !modelId) return [];
  if (modelId.endsWith('-thinking')) return [modelId.slice(0, -'-thinking'.length)];
  return [`${modelId}-thinking`];
}

function uniqueStrings(values) {
  return [...new Set(values.filter(item => typeof item === 'string' && item.length > 0))];
}

function validateState(state) {
  if (!state || typeof state !== 'object') return cloneState(DEFAULT_STATE);
  const mode = VALID_MODES.has(state.mode) ? state.mode : 'all';
  const list = Array.isArray(state.list) ? uniqueStrings(state.list) : [];
  return { mode, list };
}

function cloneState(state) {
  return { mode: state.mode, list: Array.isArray(state.list) ? [...state.list] : [] };
}
