import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

export class JsonStoreError extends Error {
  constructor(message, code, options = {}) {
    super(message);
    this.name = 'JsonStoreError';
    this.code = code;
    if (options.cause) this.cause = options.cause;
  }
}

export function createJsonStore(options = {}) {
  return new JsonStore(options);
}

export class JsonStore {
  constructor(options = {}) {
    if (!options.path) throw new Error('JsonStore requires a path');
    this.path = resolve(options.path);
    this.defaultValue = options.defaultValue ?? {};
    this.validate = typeof options.validate === 'function' ? options.validate : null;
    this.fileMode = Number.isInteger(options.fileMode) ? options.fileMode : 0o600;
    this.dirMode = Number.isInteger(options.dirMode) ? options.dirMode : 0o700;
    this._loaded = false;
    this._loadPromise = null;
    this._writeQueue = Promise.resolve();
    this._value = cloneValue(this.defaultValue);
  }

  async load() {
    if (this._loadPromise) return this._loadPromise;
    this._loadPromise = this._loadNow().finally(() => {
      this._loadPromise = null;
    });
    return this._loadPromise;
  }

  async _loadNow() {
    await mkdir(dirname(this.path), { recursive: true, mode: this.dirMode });
    try {
      const raw = await readFile(this.path, 'utf8');
      const text = raw.trim();
      const parsed = text ? JSON.parse(text) : cloneValue(this.defaultValue);
      this._value = this.validate ? this.validate(parsed) : parsed;
      this._loaded = true;
      return this._value;
    } catch (error) {
      if (error?.code === 'ENOENT') {
        this._value = cloneValue(this.defaultValue);
        this._loaded = true;
        await this._saveNow(this._value);
        return this._value;
      }
      if (error instanceof SyntaxError) {
        throw new JsonStoreError(`Invalid JSON in ${this.path}`, 'json_store_invalid_json', { cause: error });
      }
      if (error instanceof JsonStoreError) throw error;
      throw error;
    }
  }

  async ensureLoaded() {
    if (!this._loaded) await this.load();
  }

  async get() {
    await this.ensureLoaded();
    await this._writeQueue;
    return cloneValue(this._value);
  }

  async set(next) {
    await this.ensureLoaded();
    return this._enqueueWrite(async () => {
      const value = this.validate ? this.validate(next) : next;
      this._value = cloneValue(value);
      await this._saveNow(this._value);
      return cloneValue(this._value);
    });
  }

  async patch(updater) {
    await this.ensureLoaded();
    return this._enqueueWrite(async () => {
      const draft = cloneValue(this._value);
      const next = typeof updater === 'function' ? await updater(draft) : updater;
      const value = this.validate ? this.validate(next ?? draft) : (next ?? draft);
      this._value = cloneValue(value);
      await this._saveNow(this._value);
      return cloneValue(this._value);
    });
  }

  async save() {
    await this.ensureLoaded();
    return this._enqueueWrite(() => this._saveNow(this._value));
  }

  async _saveNow(value = this._value) {
    await mkdir(dirname(this.path), { recursive: true, mode: this.dirMode });
    const tmp = `${this.path}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
    const body = `${JSON.stringify(value, null, 2)}\n`;
    await writeFile(tmp, body, { mode: this.fileMode });
    await rename(tmp, this.path);
    this._loaded = true;
    return cloneValue(value);
  }

  async fileStat() {
    return stat(this.path);
  }

  _enqueueWrite(operation) {
    const run = this._writeQueue.then(operation, operation);
    this._writeQueue = run.catch(() => {});
    return run;
  }
}

function cloneValue(value) {
  if (value == null) return value;
  if (typeof value !== 'object') return value;
  return JSON.parse(JSON.stringify(value));
}
