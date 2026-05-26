export const ACCOUNT_STATUS = Object.freeze({
  PENDING: 'pending',
  ACTIVE: 'active',
  RATE_LIMITED: 'rate_limited',
  COOLDOWN: 'cooldown',
  AUTH_ERROR: 'auth_error',
  DISABLED: 'disabled',
  BANNED: 'banned',
  ERROR: 'error',
});

export const BAN_SIGNAL_WINDOW_MS = 60_000;
export const BAN_SIGNAL_THRESHOLD = 2;
export const INTERNAL_QUARANTINE_MS = 5 * 60_000;
export const INTERNAL_ERROR_THRESHOLD = 2;

export function createWindsurfAccountScheduler(options = {}) {
  return new WindsurfAccountScheduler(options);
}

export const DEFAULT_TIER_RPM = Object.freeze({
  pro: 60,
  trial: 60,
  teams: 60,
  enterprise: 60,
  free: 10,
  unknown: 20,
  expired: 0,
});

export function rpmWindowMsFromEnv() {
  return positiveInteger(Number(process.env.WIN2CLAUDE_RPM_WINDOW_MS), 60_000);
}

export function tierRpmFromEnv(overrides = {}) {
  return {
    ...DEFAULT_TIER_RPM,
    free: positiveInteger(Number(process.env.WIN2CLAUDE_RPM_FREE), DEFAULT_TIER_RPM.free),
    pro: positiveInteger(Number(process.env.WIN2CLAUDE_RPM_PRO), DEFAULT_TIER_RPM.pro),
    trial: positiveInteger(Number(process.env.WIN2CLAUDE_RPM_PRO), DEFAULT_TIER_RPM.trial),
    unknown: positiveInteger(Number(process.env.WIN2CLAUDE_RPM_UNKNOWN), DEFAULT_TIER_RPM.unknown),
    ...(overrides || {}),
  };
}

export class WindsurfAccountScheduler {
  constructor(options = {}) {
    this.lastSelectedId = null;
    this.defaultCooldownMs = positiveInteger(options.defaultCooldownMs, 60_000);
    this.rpmWindowMs = positiveInteger(options.rpmWindowMs || Number(process.env.WIN2CLAUDE_RPM_WINDOW_MS), 60_000);
    this.staleInflightMs = positiveInteger(options.staleInflightMs || Number(process.env.WIN2CLAUDE_STALE_INFLIGHT_MS), 120_000);
    this.tierRpm = tierRpmFromEnv(options.tierRpm || {});
    this.clock = typeof options.clock === 'function' ? options.clock : () => new Date();
  }

  selectAccount(accounts = [], now = this.clock(), options = {}) {
    const candidates = (accounts || [])
      .filter(account => isSelectableAccount(account, now, {
        ...options,
        rpmWindowMs: this.rpmWindowMs,
        tierRpm: this.tierRpm,
      }))
      .map(account => ({
        account,
        used: pruneRpmHistory(account, now, this.rpmWindowMs),
        limit: rpmLimitFor(account, this.tierRpm),
      }));
    if (!candidates.length) return null;

    const afterLast = this.lastSelectedId
      ? candidates.findIndex(candidate => candidate.account?.id === this.lastSelectedId)
      : -1;
    const ordered = afterLast >= 0
      ? [...candidates.slice(afterLast + 1), ...candidates.slice(0, afterLast + 1)]
      : candidates;
    const selected = [...ordered].sort(compareCandidates)[0]?.account || null;
    this.lastSelectedId = selected?.id || null;
    return selected || null;
  }

  reserveAccount(account, now = this.clock(), options = {}) {
    if (!account) return null;
    const at = dateMs(now);
    ensureRuntimeState(account);
    account._reservationSeq = (account._reservationSeq + 1) % 1000;
    const reservationId = options.reservationId || `${at}:${account._reservationSeq}`;
    account._rpmHistory.push({ id: reservationId, at });
    account._inflight = (account._inflight || 0) + 1;
    account._inflightAt = at;
    account._stickyHit = Boolean(options.stickyHit || options.sticky);
    account.lastUsedAt = new Date(at).toISOString();
    return reservationId;
  }

  releaseAccount(account) {
    if (!account) return;
    ensureRuntimeState(account);
    account._inflight = Math.max(0, (account._inflight || 0) - 1);
    if (account._inflight === 0) account._inflightAt = 0;
  }

  refundReservation(account, reservationId, now = this.clock()) {
    if (!account || !reservationId) return false;
    ensureRuntimeState(account);
    pruneRpmHistory(account, now, this.rpmWindowMs);
    const index = account._rpmHistory.findIndex(item => item?.id === reservationId);
    if (index === -1) return false;
    account._rpmHistory.splice(index, 1);
    return true;
  }

  cleanupStaleInflight(accounts = [], now = this.clock()) {
    const cutoff = dateMs(now) - this.staleInflightMs;
    let cleaned = 0;
    for (const account of accounts || []) {
      if (!account || !account._inflight || !account._inflightAt) continue;
      if (account._inflightAt < cutoff) {
        account._inflight = 0;
        account._inflightAt = 0;
        cleaned += 1;
      }
    }
    return cleaned;
  }

  recordSuccess(account, now = this.clock()) {
    return {
      ...account,
      status: ACCOUNT_STATUS.ACTIVE,
      lastUsedAt: now.toISOString(),
      lastError: null,
      cooldownUntil: null,
      errorCount: 0,
    };
  }

  recordRateLimit(account, retryAfter = null, now = this.clock(), error = null, options = {}) {
    const cooldownMs = retryAfterToMs(retryAfter, now, this.defaultCooldownMs);
    const until = new Date(now.getTime() + cooldownMs).toISOString();
    if (options.modelUid) {
      return {
        ...account,
        modelCooldowns: {
          ...(account.modelCooldowns || {}),
          [options.modelUid]: maxIso(account.modelCooldowns?.[options.modelUid], until),
        },
        lastRateLimitAt: now.toISOString(),
        lastError: {
          type: 'rate_limited',
          modelUid: options.modelUid,
          message: error?.message || 'Windsurf account is rate limited',
          at: now.toISOString(),
          ...(Number.isInteger(error?.status) ? { status: error.status } : {}),
          ...(error?.code ? { code: error.code } : {}),
        },
      };
    }
    return {
      ...account,
      status: ACCOUNT_STATUS.COOLDOWN,
      cooldownUntil: until,
      lastRateLimitAt: now.toISOString(),
      lastError: {
        type: 'rate_limited',
        message: error?.message || 'Windsurf account is rate limited',
        at: now.toISOString(),
        ...(Number.isInteger(error?.status) ? { status: error.status } : {}),
        ...(error?.code ? { code: error.code } : {}),
      },
    };
  }

  recordAuthFailure(account, error = null, now = this.clock()) {
    return {
      ...account,
      status: ACCOUNT_STATUS.AUTH_ERROR,
      errorCount: (account.errorCount || 0) + 1,
      lastAuthErrorAt: now.toISOString(),
      lastError: {
        type: 'auth_error',
        message: error?.message || 'Windsurf account authentication failed',
        at: now.toISOString(),
      },
    };
  }

  recordTransientFailure(account, error = null, now = this.clock()) {
    return {
      ...account,
      lastTransientErrorAt: now.toISOString(),
      lastError: {
        type: 'transient',
        message: error?.message || 'Windsurf upstream transient failure',
        at: now.toISOString(),
      },
    };
  }

  recordBanSignal(account, error = null, now = this.clock()) {
    const at = now.getTime();
    const lastAt = Number(account._banSignalAt) || 0;
    const within = at - lastAt < BAN_SIGNAL_WINDOW_MS;
    const count = within ? (Number(account._banSignalCount) || 0) + 1 : 1;
    const next = {
      ...account,
      _banSignalAt: at,
      _banSignalCount: count,
      lastError: {
        type: 'ban_signal',
        message: error?.message || 'Windsurf upstream returned a ban-shaped error',
        at: now.toISOString(),
        ...(error?.code ? { code: error.code } : {}),
      },
    };
    if (count >= BAN_SIGNAL_THRESHOLD) {
      next.status = ACCOUNT_STATUS.BANNED;
      next._banSignalCount = 0;
    }
    return next;
  }

  recordInternalError(account, error = null, now = this.clock()) {
    const count = (Number(account._internalErrorCount) || 0) + 1;
    const next = {
      ...account,
      _internalErrorCount: count,
      _internalErrorAt: now.getTime(),
      lastError: {
        type: 'internal_error',
        message: error?.message || 'Windsurf upstream internal error',
        at: now.toISOString(),
        ...(error?.code ? { code: error.code } : {}),
      },
    };
    if (count >= INTERNAL_ERROR_THRESHOLD) {
      const until = new Date(now.getTime() + INTERNAL_QUARANTINE_MS).toISOString();
      next.modelCooldowns = {
        ...(account.modelCooldowns || {}),
        __all__: maxIso(account.modelCooldowns?.__all__, until),
      };
      next.cooldownUntil = maxIso(account.cooldownUntil, until);
      next.status = ACCOUNT_STATUS.COOLDOWN;
      next._internalErrorCount = 0;
    }
    return next;
  }
}

export function isSelectableAccount(account, now = new Date(), options = {}) {
  if (!account) return false;
  if ([ACCOUNT_STATUS.AUTH_ERROR, ACCOUNT_STATUS.DISABLED, ACCOUNT_STATUS.BANNED, ACCOUNT_STATUS.ERROR].includes(account.status)) return false;
  const attempted = options.attempted instanceof Set ? options.attempted : null;
  if (attempted?.has(account.id)) return false;
  if (account.status === ACCOUNT_STATUS.COOLDOWN || account.status === ACCOUNT_STATUS.RATE_LIMITED) {
    if (!account.cooldownUntil || Date.parse(account.cooldownUntil) > now.getTime()) return false;
  } else if (!(account.status === ACCOUNT_STATUS.ACTIVE || account.status == null)) {
    return false;
  }
  if (isAccountQuarantined(account, now)) return false;
  if (isModelCoolingDown(account, options.modelUid, now)) return false;
  if (options.modelUid && !isModelAllowedForAccount(account, options.modelUid)) return false;
  const limit = rpmLimitFor(account, options.tierRpm);
  if (limit <= 0) return false;
  const used = pruneRpmHistory(account, now, options.rpmWindowMs || 60_000);
  return used < limit;
}

export function isActiveAccount(account) {
  if (!account) return false;
  if ([ACCOUNT_STATUS.PENDING, ACCOUNT_STATUS.AUTH_ERROR, ACCOUNT_STATUS.DISABLED, ACCOUNT_STATUS.BANNED, ACCOUNT_STATUS.ERROR].includes(account.status)) return false;
  const status = account.status || ACCOUNT_STATUS.ACTIVE;
  return status === ACCOUNT_STATUS.ACTIVE || status === ACCOUNT_STATUS.COOLDOWN || status === ACCOUNT_STATUS.RATE_LIMITED;
}

export function accountCounts(accounts = [], now = new Date(), options = {}) {
  const activeAccounts = accounts.filter(account => isActiveAccount(account));
  const active = activeAccounts.length;
  const eligible = accounts.filter(account => isSelectableAccount(account, now, options)).length;
  const modelLimited = options.modelUid
    ? activeAccounts.filter(account => isModelLimitedAccount(account, options.modelUid, now)).length
    : 0;
  const out = {
    total: accounts.length,
    active,
    error: accounts.filter(account => [ACCOUNT_STATUS.AUTH_ERROR, ACCOUNT_STATUS.DISABLED, ACCOUNT_STATUS.BANNED, ACCOUNT_STATUS.ERROR].includes(account?.status)).length,
  };
  if (options.modelUid || options.detailed) {
    out.eligible = eligible;
    out.model_limited = modelLimited;
  }
  return out;
}

function isAccountQuarantined(account, now) {
  const until = account.modelCooldowns?.__all__;
  if (!until) return false;
  const parsed = Date.parse(until);
  return Number.isFinite(parsed) && parsed > now.getTime();
}

export function rpmLimitFor(account = {}, tierRpm = DEFAULT_TIER_RPM) {
  const tier = String(account.tier || 'unknown').toLowerCase();
  if (/trial|pro|paid|premium|team|enterprise/.test(tier)) return tierRpm.pro ?? DEFAULT_TIER_RPM.pro;
  if (/free/.test(tier)) return tierRpm.free ?? DEFAULT_TIER_RPM.free;
  if (/expired/.test(tier)) return tierRpm.expired ?? 0;
  return tierRpm.unknown ?? DEFAULT_TIER_RPM.unknown;
}

export function quotaScore(account = {}) {
  const credits = account.credits || {};
  const values = [credits.dailyPercent, credits.weeklyPercent, credits.percent]
    .filter(value => Number.isFinite(Number(value)))
    .map(Number);
  if (!values.length) return 100;
  return Math.max(0, Math.min(100, Math.min(...values)));
}

export function isModelAllowedForAccount(account = {}, modelUid = null) {
  if (!modelUid) return true;
  if ((account.blockedModels || []).includes(modelUid)) return false;
  const capabilities = account.capabilities || null;
  if (!capabilities) return true;
  const models = [
    ...(Array.isArray(capabilities.raw_model_uids) ? capabilities.raw_model_uids : []),
    ...(Array.isArray(capabilities.models) ? capabilities.models : []),
    ...(Array.isArray(capabilities.get_user_status_model_uids) ? capabilities.get_user_status_model_uids : []),
    ...(Array.isArray(capabilities.get_model_statuses_model_uids) ? capabilities.get_model_statuses_model_uids : []),
  ];
  if (!models.length) return !account.lastProbeAt;
  return models.includes(modelUid);
}

export function isModelCoolingDown(account = {}, modelUid = null, now = new Date()) {
  if (!modelUid || !account.modelCooldowns) return false;
  const until = account.modelCooldowns[modelUid];
  if (!until) return false;
  const parsed = Date.parse(until);
  return Number.isFinite(parsed) && parsed > dateMs(now);
}

function isModelLimitedAccount(account = {}, modelUid = null, now = new Date()) {
  if (!modelUid) return false;
  return !isModelAllowedForAccount(account, modelUid) || isModelCoolingDown(account, modelUid, now);
}

export function accountRuntimeSummary(account = {}, options = {}) {
  const scheduler = options.scheduler || null;
  const tierRpm = options.tierRpm || scheduler?.tierRpm || tierRpmFromEnv();
  const windowMs = positiveInteger(options.rpmWindowMs || scheduler?.rpmWindowMs || Number(process.env.WIN2CLAUDE_RPM_WINDOW_MS), 60_000);
  const now = options.now || new Date();
  const used = Array.isArray(account._rpmHistory)
    ? account._rpmHistory.filter(item => Number(item?.at) > dateMs(now) - windowMs).length
    : 0;
  const limit = rpmLimitFor(account, tierRpm);
  return {
    inflight: Number.isInteger(account._inflight) ? account._inflight : 0,
    rpmUsed: used,
    rpmLimit: limit,
    rpmWindowMs: windowMs,
    stickyHit: Boolean(account._stickyHit),
  };
}

export function isDroughtMode(accounts = [], options = {}) {
  const threshold = numberOr(options.threshold, 5);
  const now = options.now || new Date();
  const eligible = (accounts || []).filter(account => isSelectableAccount(account, now, options));
  if (!eligible.length) return false;
  let known = 0;
  let low = 0;
  for (const account of eligible) {
    const credits = account?.credits;
    const values = [credits?.dailyPercent, credits?.weeklyPercent, credits?.percent]
      .filter(value => Number.isFinite(Number(value)))
      .map(Number);
    if (!values.length) continue;
    known += 1;
    if (Math.min(...values) < threshold) low += 1;
  }
  return known > 0 && known === low;
}

export function retryAfterToMs(value, now = new Date(), fallback = 60_000) {
  if (!value) return fallback;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const parsed = Date.parse(value);
  if (Number.isFinite(parsed)) return Math.max(0, parsed - now.getTime());
  return fallback;
}

function compareLastUsed(left, right) {
  return timestamp(left?.lastUsedAt) - timestamp(right?.lastUsedAt);
}

function compareCandidates(left, right) {
  const inflightDelta = (left.account._inflight || 0) - (right.account._inflight || 0);
  if (inflightDelta !== 0) return inflightDelta;
  const leftQuota = Math.floor(quotaScore(left.account) / 5);
  const rightQuota = Math.floor(quotaScore(right.account) / 5);
  if (leftQuota !== rightQuota) return rightQuota - leftQuota;
  const leftHeadroom = left.limit > 0 ? (left.limit - left.used) / left.limit : 0;
  const rightHeadroom = right.limit > 0 ? (right.limit - right.used) / right.limit : 0;
  if (leftHeadroom !== rightHeadroom) return rightHeadroom - leftHeadroom;
  return compareLastUsed(left.account, right.account);
}

function pruneRpmHistory(account, now = new Date(), windowMs = 60_000) {
  ensureRuntimeState(account);
  const cutoff = dateMs(now) - windowMs;
  account._rpmHistory = account._rpmHistory.filter(item => Number(item?.at) > cutoff);
  return account._rpmHistory.length;
}

function ensureRuntimeState(account) {
  if (!Array.isArray(account._rpmHistory)) account._rpmHistory = [];
  if (!Number.isInteger(account._inflight)) account._inflight = 0;
  if (!Number.isFinite(account._inflightAt)) account._inflightAt = 0;
  if (!Number.isInteger(account._reservationSeq)) account._reservationSeq = 0;
  if (typeof account._stickyHit !== 'boolean') account._stickyHit = false;
}

function timestamp(value) {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function dateMs(value) {
  if (value instanceof Date) return value.getTime();
  if (Number.isFinite(value)) return Number(value);
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function maxIso(left, right) {
  if (!left) return right;
  return Date.parse(left) > Date.parse(right) ? left : right;
}

function numberOr(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}
