import { EventEmitter } from 'node:events';
import { mkdirSync, createWriteStream } from 'node:fs';
import { join } from 'node:path';

export const LOG_LEVELS = Object.freeze(['debug', 'info', 'warn', 'error']);
const LEVEL_RANK = Object.freeze({ debug: 10, info: 20, warn: 30, error: 40 });

export function createLogger(options = {}) {
  return new RingLogger(options);
}

export class RingLogger {
  constructor(options = {}) {
    this.maxBuffer = positiveInteger(options.maxBuffer, 1000);
    this.minLevel = LEVEL_RANK[options.minLevel] ?? LEVEL_RANK.debug;
    this.persistDir = options.persistDir || null;
    this.console = options.console ?? null;
    this._buffer = [];
    this._emitter = new EventEmitter();
    this._emitter.setMaxListeners(0);
    this._streamDate = '';
    this._appStream = null;
    this._errStream = null;

    if (this.persistDir) {
      try { mkdirSync(this.persistDir, { recursive: true, mode: 0o700 }); } catch {}
    }

    for (const level of LOG_LEVELS) {
      this[level] = (...args) => this._log(level, args);
    }
  }

  withCtx(baseCtx = {}) {
    const fixed = baseCtx && typeof baseCtx === 'object' ? { ...baseCtx } : {};
    const make = (level) => (...args) => {
      let extra = null;
      if (args.length > 1 && isCtx(args[args.length - 1])) {
        extra = args[args.length - 1];
        args = args.slice(0, -1);
      }
      this._log(level, args, { ...fixed, ...(extra || {}) });
    };
    return {
      debug: make('debug'),
      info: make('info'),
      warn: make('warn'),
      error: make('error'),
      withCtx: (more) => this.withCtx({ ...fixed, ...(more || {}) }),
    };
  }

  subscribe(handler) {
    if (typeof handler !== 'function') return () => {};
    this._emitter.on('entry', handler);
    return () => this._emitter.off('entry', handler);
  }

  unsubscribe(handler) {
    this._emitter.off('entry', handler);
  }

  getEntries(options = {}) {
    const since = Number.isFinite(Number(options.since)) ? Number(options.since) : 0;
    const level = typeof options.level === 'string' ? options.level : null;
    const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : null;
    let entries = this._buffer;
    if (since > 0) entries = entries.filter(entry => entry.ts > since);
    if (level) entries = entries.filter(entry => entry.level === level);
    if (limit && entries.length > limit) entries = entries.slice(-limit);
    return entries.map(cloneEntry);
  }

  size() {
    return this._buffer.length;
  }

  clear() {
    this._buffer.length = 0;
  }

  _log(level, args, ctxOverride = null) {
    if ((LEVEL_RANK[level] ?? LEVEL_RANK.info) < this.minLevel) return;
    let ctx = ctxOverride;
    let messageArgs = args;
    if (ctx == null && args.length > 1 && isCtx(args[args.length - 1])) {
      ctx = args[args.length - 1];
      messageArgs = args.slice(0, -1);
    }
    const msg = messageArgs.map(formatArg).join(' ');
    const entry = { ts: Date.now(), level, msg };
    if (ctx) entry.ctx = sanitizeCtx(ctx);

    this._buffer.push(entry);
    if (this._buffer.length > this.maxBuffer) this._buffer.shift();

    try { this._emitter.emit('entry', cloneEntry(entry)); } catch {}

    if (this.persistDir) this._persistEntry(entry);
    if (this.console) this._mirrorConsole(level, messageArgs, ctx);
  }

  _persistEntry(entry) {
    try {
      const date = todayUtc();
      if (date !== this._streamDate) {
        try { this._appStream?.end(); } catch {}
        try { this._errStream?.end(); } catch {}
        this._appStream = createWriteStream(join(this.persistDir, `app-${date}.jsonl`), { flags: 'a' });
        this._errStream = createWriteStream(join(this.persistDir, `error-${date}.jsonl`), { flags: 'a' });
        this._streamDate = date;
      }
      const line = `${JSON.stringify(entry)}\n`;
      this._appStream?.write(line);
      if (entry.level === 'error' || entry.level === 'warn') this._errStream?.write(line);
    } catch {
      // Persistence failures must not break the request path.
    }
  }

  _mirrorConsole(level, args, ctx) {
    const sink = this.console[level] || this.console.log;
    if (typeof sink !== 'function') return;
    if (ctx) {
      const ctxStr = Object.entries(ctx)
        .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
        .join(' ');
      sink.call(this.console, ...args, ctxStr ? `{${ctxStr}}` : '');
    } else {
      sink.call(this.console, ...args);
    }
  }
}

let _defaultLogger = null;
export function getDefaultLogger() {
  if (!_defaultLogger) {
    _defaultLogger = createLogger({
      maxBuffer: Number(process.env.WIN2CLAUDE_LOG_BUFFER) || 1000,
      minLevel: process.env.WIN2CLAUDE_LOG_LEVEL || 'debug',
      persistDir: process.env.WIN2CLAUDE_LOG_DIR || null,
    });
  }
  return _defaultLogger;
}

export function setDefaultLogger(logger) {
  _defaultLogger = logger;
}

function isCtx(value) {
  return Boolean(value)
    && typeof value === 'object'
    && !Array.isArray(value)
    && !(value instanceof Error)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function formatArg(value) {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.stack || value.message;
  try { return JSON.stringify(value); } catch { return String(value); }
}

function sanitizeCtx(ctx) {
  const out = {};
  for (const [key, value] of Object.entries(ctx)) {
    if (value == null) continue;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value;
    } else {
      try { out[key] = JSON.parse(JSON.stringify(value)); } catch { out[key] = String(value); }
    }
  }
  return out;
}

function cloneEntry(entry) {
  return entry.ctx ? { ...entry, ctx: { ...entry.ctx } } : { ...entry };
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

function todayUtc() {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}
