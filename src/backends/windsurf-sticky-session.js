export function createWindsurfStickySession(options = {}) {
  return new WindsurfStickySession(options);
}

export class WindsurfStickySession {
  constructor(options = {}) {
    this.enabled = options.enabled ?? process.env.WIN2CLAUDE_STICKY_SESSION === '1';
    this.ttlMs = positiveInteger(options.ttlMs || Number(process.env.WIN2CLAUDE_STICKY_SESSION_TTL_MS), 30 * 60 * 1000);
    this.max = positiveInteger(options.max || Number(process.env.WIN2CLAUDE_STICKY_SESSION_MAX), 10_000);
    this.clock = typeof options.clock === 'function' ? options.clock : () => new Date();
    this.bindings = new Map();
    this.stats = { hits: 0, misses: 0, creates: 0, expires: 0, evictions: 0, clears: 0 };
  }

  get(callerKey, modelUid = '') {
    if (!this.enabled || !callerKey) return null;
    const key = bindingKey(callerKey, modelUid);
    const binding = this.bindings.get(key);
    if (!binding) {
      this.stats.misses += 1;
      return null;
    }
    const now = this.clock().getTime();
    if (now - binding.lastAccess > this.ttlMs) {
      this.bindings.delete(key);
      this.stats.expires += 1;
      return null;
    }
    binding.lastAccess = now;
    this.stats.hits += 1;
    return { accountId: binding.accountId };
  }

  set(callerKey, modelUid = '', accountId = null) {
    if (!this.enabled || !callerKey || !accountId) return false;
    const key = bindingKey(callerKey, modelUid);
    if (!this.bindings.has(key) && this.bindings.size >= this.max) this.evictOldest();
    const now = this.clock().getTime();
    const existing = this.bindings.get(key);
    this.bindings.set(key, {
      accountId,
      createdAt: existing?.createdAt || now,
      lastAccess: now,
    });
    if (!existing) this.stats.creates += 1;
    return true;
  }

  clear(callerKey, modelUid = '') {
    if (!callerKey) return false;
    const removed = this.bindings.delete(bindingKey(callerKey, modelUid));
    if (removed) this.stats.clears += 1;
    return removed;
  }

  clearAccount(accountId) {
    if (!accountId) return 0;
    let removed = 0;
    for (const [key, binding] of this.bindings) {
      if (binding.accountId === accountId) {
        this.bindings.delete(key);
        removed += 1;
      }
    }
    this.stats.clears += removed;
    return removed;
  }

  reset() {
    this.bindings.clear();
  }

  summary() {
    return { ...this.stats, size: this.bindings.size, enabled: this.enabled };
  }

  evictOldest() {
    let oldestKey = null;
    let oldest = Infinity;
    for (const [key, binding] of this.bindings) {
      if (binding.lastAccess < oldest) {
        oldest = binding.lastAccess;
        oldestKey = key;
      }
    }
    if (oldestKey) {
      this.bindings.delete(oldestKey);
      this.stats.evictions += 1;
    }
  }
}

function bindingKey(callerKey, modelUid = '') {
  return `${callerKey}\0${modelUid || '*'}`;
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}
