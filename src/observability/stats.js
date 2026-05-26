export function createStatsRecorder(options = {}) {
  return new StatsRecorder(options);
}

export class StatsRecorder {
  constructor(options = {}) {
    this.maxHourlyBuckets = positiveInteger(options.maxHourlyBuckets, 720);
    this.maxRecentMs = positiveInteger(options.maxRecentMs, 200);
    this.clock = typeof options.clock === 'function' ? options.clock : () => new Date();
    this.store = options.store || null;
    this.saveDebounceMs = positiveInteger(options.saveDebounceMs, 5000);
    this._saveTimer = null;
    this._state = freshState(this.clock());

    if (this.store) {
      this._loaded = false;
      this._loadPromise = this._loadFromStore();
    } else {
      this._loaded = true;
      this._loadPromise = Promise.resolve();
    }
  }

  async ready() {
    return this._loadPromise;
  }

  async _loadFromStore() {
    try {
      const value = await this.store.get();
      if (value && typeof value === 'object') {
        this._state = mergeState(freshState(this.clock()), value);
      }
    } catch {
      // store may be empty / new file; keep fresh state.
    }
    this._loaded = true;
  }

  record({ model, accountId, ok, durationMs, usage } = {}) {
    if (!this._loaded) return;
    const state = this._state;
    state.totalRequests += 1;
    if (ok) state.successCount += 1;
    else state.errorCount += 1;

    if (model) {
      const bucket = state.modelCounts[model] || (state.modelCounts[model] = freshModelBucket());
      bucket.requests += 1;
      if (ok) bucket.success += 1;
      else bucket.errors += 1;
      const ms = Number(durationMs);
      if (Number.isFinite(ms) && ms > 0) {
        bucket.totalMs += ms;
        bucket.recentMs.push(ms);
        if (bucket.recentMs.length > this.maxRecentMs) bucket.recentMs.shift();
      }
    }

    if (accountId) {
      const id = typeof accountId === 'string' ? accountId.slice(0, 16) : String(accountId);
      const bucket = state.accountCounts[id] || (state.accountCounts[id] = { requests: 0, success: 0, errors: 0 });
      bucket.requests += 1;
      if (ok) bucket.success += 1;
      else bucket.errors += 1;
    }

    const hourKey = currentHourKey(this.clock());
    let hourBucket = state.hourlyBuckets.find(b => b.hour === hourKey);
    if (!hourBucket) {
      hourBucket = { hour: hourKey, requests: 0, errors: 0 };
      state.hourlyBuckets.push(hourBucket);
      if (state.hourlyBuckets.length > this.maxHourlyBuckets) state.hourlyBuckets.shift();
    }
    hourBucket.requests += 1;
    if (!ok) hourBucket.errors += 1;

    if (usage) this._recordUsage(usage);

    this._scheduleSave();
  }

  recordPolicyBlocked() {
    if (!this._loaded) return;
    this._state.policyBlockedCount = (this._state.policyBlockedCount || 0) + 1;
    this._scheduleSave();
  }

  recordRateLimited() {
    if (!this._loaded) return;
    this._state.rateLimitedCount = (this._state.rateLimitedCount || 0) + 1;
    this._scheduleSave();
  }

  _recordUsage(usage) {
    const breakdown = usage && typeof usage === 'object' ? usage.cascade_breakdown : null;
    const fresh = pickNumber(
      breakdown?.fresh_input_tokens,
      Math.max(0, (Number(usage?.prompt_tokens) || 0) - (Number(usage?.prompt_tokens_details?.cached_tokens) || Number(usage?.cache_read_input_tokens) || 0)),
    );
    const cacheR = pickNumber(
      breakdown?.cache_read_tokens,
      Number(usage?.prompt_tokens_details?.cached_tokens) || Number(usage?.cache_read_input_tokens) || 0,
    );
    const cacheW = pickNumber(breakdown?.cache_write_tokens, Number(usage?.cache_creation_input_tokens) || 0);
    const output = pickNumber(breakdown?.output_tokens, Number(usage?.completion_tokens) || Number(usage?.output_tokens) || 0);
    if (!fresh && !cacheR && !cacheW && !output) return;
    const totals = this._state.tokenTotals;
    totals.fresh_input += fresh;
    totals.cache_read += cacheR;
    totals.cache_write += cacheW;
    totals.output += output;
    totals.total += fresh + cacheR + cacheW + output;
    totals.requests_with_usage += 1;
  }

  _scheduleSave() {
    if (!this.store) return;
    if (this._saveTimer) clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.store.set(snapshotForStore(this._state)).catch(() => {});
    }, this.saveDebounceMs);
    if (typeof this._saveTimer.unref === 'function') this._saveTimer.unref();
  }

  async flush() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    if (this.store) await this.store.set(snapshotForStore(this._state));
  }

  getSnapshot() {
    const state = this._state;
    const modelCounts = {};
    for (const [model, bucket] of Object.entries(state.modelCounts)) {
      const sorted = bucket.recentMs.slice().sort((a, b) => a - b);
      modelCounts[model] = {
        requests: bucket.requests,
        success: bucket.success,
        errors: bucket.errors,
        totalMs: bucket.totalMs,
        avgMs: bucket.requests > 0 ? Math.round(bucket.totalMs / bucket.requests) : 0,
        p50Ms: Math.round(percentile(sorted, 0.5)),
        p95Ms: Math.round(percentile(sorted, 0.95)),
      };
    }
    const successRate = state.totalRequests > 0
      ? Number(((state.successCount / state.totalRequests) * 100).toFixed(2))
      : 0;
    return {
      startedAt: state.startedAt,
      uptimeMs: Math.max(0, this.clock().getTime() - state.startedAt),
      totalRequests: state.totalRequests,
      successCount: state.successCount,
      errorCount: state.errorCount,
      successRate,
      policyBlockedCount: state.policyBlockedCount || 0,
      rateLimitedCount: state.rateLimitedCount || 0,
      modelCounts,
      accountCounts: { ...state.accountCounts },
      hourlyBuckets: state.hourlyBuckets.slice(),
      tokenTotals: { ...state.tokenTotals },
    };
  }

  reset() {
    this._state = freshState(this.clock());
    this._scheduleSave();
  }
}

function freshState(now = new Date()) {
  return {
    startedAt: now.getTime(),
    totalRequests: 0,
    successCount: 0,
    errorCount: 0,
    policyBlockedCount: 0,
    rateLimitedCount: 0,
    modelCounts: {},
    accountCounts: {},
    hourlyBuckets: [],
    tokenTotals: {
      fresh_input: 0,
      cache_read: 0,
      cache_write: 0,
      output: 0,
      total: 0,
      requests_with_usage: 0,
    },
  };
}

function freshModelBucket() {
  return { requests: 0, success: 0, errors: 0, totalMs: 0, recentMs: [] };
}

function mergeState(base, value) {
  const out = { ...base, ...value };
  out.modelCounts = {};
  for (const [model, bucket] of Object.entries(value.modelCounts || {})) {
    out.modelCounts[model] = {
      ...freshModelBucket(),
      ...bucket,
      recentMs: Array.isArray(bucket?.recentMs) ? bucket.recentMs.slice() : [],
    };
  }
  out.accountCounts = { ...(value.accountCounts || {}) };
  out.hourlyBuckets = Array.isArray(value.hourlyBuckets) ? value.hourlyBuckets.slice() : [];
  out.tokenTotals = { ...base.tokenTotals, ...(value.tokenTotals || {}) };
  return out;
}

function snapshotForStore(state) {
  // Exclude the recent-ms ring from disk to keep file size bounded.
  const modelCounts = {};
  for (const [model, bucket] of Object.entries(state.modelCounts)) {
    modelCounts[model] = {
      requests: bucket.requests,
      success: bucket.success,
      errors: bucket.errors,
      totalMs: bucket.totalMs,
    };
  }
  return {
    startedAt: state.startedAt,
    totalRequests: state.totalRequests,
    successCount: state.successCount,
    errorCount: state.errorCount,
    policyBlockedCount: state.policyBlockedCount || 0,
    rateLimitedCount: state.rateLimitedCount || 0,
    modelCounts,
    accountCounts: { ...state.accountCounts },
    hourlyBuckets: state.hourlyBuckets.slice(),
    tokenTotals: { ...state.tokenTotals },
  };
}

function percentile(sortedArr, p) {
  if (!sortedArr.length) return 0;
  const idx = Math.min(sortedArr.length - 1, Math.floor(sortedArr.length * p));
  return sortedArr[idx];
}

function currentHourKey(now) {
  const d = new Date(now.getTime());
  d.setUTCMinutes(0, 0, 0);
  return d.toISOString();
}

function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function pickNumber(...candidates) {
  for (const value of candidates) {
    const number = Number(value);
    if (Number.isFinite(number) && number >= 0) return number;
  }
  return 0;
}
