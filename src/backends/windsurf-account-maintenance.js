/**
 * Background maintenance loops for the Windsurf account pool.
 *
 * Runs four independent timers that all start with `.unref()` so they never
 * keep the process alive on their own:
 *   - probe: re-probe active accounts to refresh tier/capabilities
 *   - credits: refresh per-account credit summary
 *   - jwt: refresh Firebase OAuth tokens for accounts that store one
 *   - staleInflight: clear leaked _inflight counters older than the threshold
 *
 * Default cadences come from env vars; tests inject `intervals` directly to
 * keep the timers fast and deterministic.
 */

const DEFAULT_INTERVALS = Object.freeze({
  probeMs: 6 * 60 * 60_000,         // 6h
  creditsMs: 15 * 60_000,           // 15min
  jwtMs: 50 * 60_000,               // 50min
  staleInflightMs: 5 * 60_000,      // 5min
});

export const MAINTENANCE_TASKS = Object.freeze(['probe', 'credits', 'jwt', 'staleInflight']);

export function createWindsurfAccountMaintenance(options = {}) {
  return new WindsurfAccountMaintenance(options);
}

export class WindsurfAccountMaintenance {
  constructor(options = {}) {
    if (!options.pool) throw new Error('WindsurfAccountMaintenance requires pool');
    this.pool = options.pool;
    this.admin = options.admin || null;
    this.authClient = options.authClient || options.pool.authClient;
    this.oauthClient = options.oauthClient || null;
    this.logger = options.logger || nullLogger();
    this.intervals = { ...DEFAULT_INTERVALS, ...(options.intervals || {}) };
    this.clock = typeof options.clock === 'function' ? options.clock : () => new Date();
    this._timers = [];
    this._running = false;
    this._inFlight = new Set();
  }

  start() {
    if (this._running) return;
    this._running = true;
    for (const task of MAINTENANCE_TASKS) {
      const ms = this.intervals[`${task}Ms`];
      if (!Number.isFinite(ms) || ms <= 0) continue;
      const timer = setInterval(() => this.runOnce(task).catch(error => {
        this.logger.warn?.(`maintenance ${task} failed`, { error: error.message });
      }), ms);
      if (typeof timer.unref === 'function') timer.unref();
      this._timers.push(timer);
    }
  }

  stop() {
    for (const timer of this._timers) {
      try { clearInterval(timer); } catch {}
    }
    this._timers.length = 0;
    this._running = false;
  }

  async runOnce(task) {
    if (!MAINTENANCE_TASKS.includes(task)) {
      throw new Error(`Unknown maintenance task: ${task}`);
    }
    if (this._inFlight.has(task)) return { skipped: true, reason: 'in_flight' };
    this._inFlight.add(task);
    try {
      switch (task) {
        case 'probe': return await this._runProbe();
        case 'credits': return await this._runCredits();
        case 'jwt': return await this._runJwt();
        case 'staleInflight': return this._runStaleInflight();
        default: return { skipped: true };
      }
    } finally {
      this._inFlight.delete(task);
    }
  }

  async _runProbe() {
    if (!this.admin || typeof this.admin.probeAccount !== 'function') return { skipped: true, reason: 'no_admin' };
    await this.pool.loadAccounts();
    const ids = activeAccountIds(this.pool.accounts);
    let ok = 0;
    let failed = 0;
    for (const id of ids) {
      try {
        const result = await this.admin.probeAccount(id);
        if (result.status >= 200 && result.status < 300) ok += 1;
        else failed += 1;
      } catch {
        failed += 1;
      }
    }
    this.logger.info?.(`maintenance probe completed`, { ok, failed, total: ids.length });
    return { ok, failed, total: ids.length };
  }

  async _runCredits() {
    if (!this.admin || typeof this.admin.refreshCredits !== 'function') return { skipped: true, reason: 'no_admin' };
    await this.pool.loadAccounts();
    const ids = activeAccountIds(this.pool.accounts);
    let ok = 0;
    let failed = 0;
    for (const id of ids) {
      try {
        const result = await this.admin.refreshCredits(id);
        if (result.status >= 200 && result.status < 300) ok += 1;
        else failed += 1;
      } catch {
        failed += 1;
      }
    }
    this.logger.info?.(`maintenance credits completed`, { ok, failed, total: ids.length });
    return { ok, failed, total: ids.length };
  }

  async _runJwt() {
    if (!this.oauthClient || typeof this.oauthClient.refreshFirebaseToken !== 'function') {
      return { skipped: true, reason: 'no_oauth_client' };
    }
    await this.pool.loadAccounts();
    let ok = 0;
    let failed = 0;
    let skipped = 0;
    for (const account of this.pool.accounts) {
      const refreshToken = account?.credentials?.refreshToken || account?.credentials?.refresh_token;
      if (!refreshToken) { skipped += 1; continue; }
      try {
        const result = await this.oauthClient.refreshFirebaseToken(refreshToken);
        await this.pool.patchAccount(account, {
          credentials: {
            ...(account.credentials || {}),
            idToken: result.idToken,
            refreshToken: result.refreshToken,
          },
          lastProbeAt: this.clock().toISOString(),
        });
        ok += 1;
      } catch (error) {
        failed += 1;
        this.logger.warn?.(`jwt refresh failed for account`, { id: account.id, error: error.message });
      }
    }
    this.logger.info?.(`maintenance jwt completed`, { ok, failed, skipped });
    return { ok, failed, skipped };
  }

  _runStaleInflight() {
    const cleaned = this.pool.scheduler?.cleanupStaleInflight?.(this.pool.accounts, this.clock()) || 0;
    if (cleaned > 0) this.logger.info?.(`maintenance staleInflight cleaned`, { cleaned });
    return { cleaned };
  }
}

function activeAccountIds(accounts = []) {
  const ids = [];
  for (const account of accounts) {
    if (!account || !account.id) continue;
    if (account.status === 'disabled' || account.status === 'banned') continue;
    ids.push(account.id);
  }
  return ids;
}

function nullLogger() {
  return { debug() {}, info() {}, warn() {}, error() {} };
}
