export function createSseBus(options = {}) {
  return new SseBus(options);
}

const HEARTBEAT_DEFAULT_MS = 15_000;

export class SseBus {
  constructor(options = {}) {
    this.heartbeatMs = positiveInteger(options.heartbeatMs, HEARTBEAT_DEFAULT_MS);
    this.retryMs = positiveInteger(options.retryMs, 3_000);
    this._subscribers = new Set();
  }

  size() {
    return this._subscribers.size;
  }

  /**
   * Subscribe an HTTP response to receive SSE events.
   * Returns an unsubscribe function. The caller is responsible for
   * `res.writeHead` having been called with `text/event-stream` headers
   * before invoking this; we only write event frames + heartbeats.
   */
  subscribe(res, options = {}) {
    if (!res || typeof res.write !== 'function') {
      throw new Error('SseBus.subscribe requires a writable response');
    }
    const entry = {
      res,
      heartbeat: null,
    };

    try {
      res.write(`retry: ${this.retryMs}\n\n`);
      if (Array.isArray(options.replay) && options.replay.length) {
        for (const item of options.replay) writeFrame(res, item.event, item.data);
      }
    } catch {
      // Connection already dead — never register, return a no-op.
      return () => {};
    }

    if (this.heartbeatMs > 0) {
      entry.heartbeat = setInterval(() => {
        if (!res.writableEnded) res.write(': heartbeat\n\n');
      }, this.heartbeatMs);
      if (typeof entry.heartbeat.unref === 'function') entry.heartbeat.unref();
    }

    this._subscribers.add(entry);

    const unsubscribe = () => {
      if (!this._subscribers.has(entry)) return;
      this._subscribers.delete(entry);
      if (entry.heartbeat) clearInterval(entry.heartbeat);
    };

    if (typeof res.on === 'function') {
      res.on('close', unsubscribe);
      res.on('finish', unsubscribe);
    }

    return unsubscribe;
  }

  /** Send `data` (object → JSON, string passthrough) to every subscriber. */
  broadcast(event, data) {
    for (const entry of [...this._subscribers]) {
      try {
        if (entry.res.writableEnded) {
          this._subscribers.delete(entry);
          if (entry.heartbeat) clearInterval(entry.heartbeat);
          continue;
        }
        writeFrame(entry.res, event, data);
      } catch {
        this._subscribers.delete(entry);
        if (entry.heartbeat) clearInterval(entry.heartbeat);
      }
    }
  }

  /** Close all subscribers — used during graceful shutdown. */
  closeAll(reason = 'closed') {
    for (const entry of [...this._subscribers]) {
      try { entry.res.write(`event: close\ndata: ${JSON.stringify({ reason })}\n\n`); } catch {}
      try { entry.res.end(); } catch {}
      if (entry.heartbeat) clearInterval(entry.heartbeat);
    }
    this._subscribers.clear();
  }
}

function writeFrame(res, event, data) {
  const payload = typeof data === 'string' ? data : JSON.stringify(data ?? {});
  if (event) res.write(`event: ${event}\n`);
  res.write(`data: ${payload}\n\n`);
}

function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}
