export const ACCOUNT_STATUS = Object.freeze({
  PENDING: 'pending',
  ACTIVE: 'active',
  RATE_LIMITED: 'rate_limited',
  COOLDOWN: 'cooldown',
  AUTH_ERROR: 'auth_error',
  DISABLED: 'disabled',
  ERROR: 'error',
});

export function createWindsurfAccountScheduler(options = {}) {
  return new WindsurfAccountScheduler(options);
}

export class WindsurfAccountScheduler {
  constructor(options = {}) {
    this.lastSelectedId = null;
    this.defaultCooldownMs = positiveInteger(options.defaultCooldownMs, 60_000);
    this.clock = typeof options.clock === 'function' ? options.clock : () => new Date();
  }

  selectAccount(accounts = [], now = this.clock()) {
    const candidates = (accounts || []).filter(account => isSelectableAccount(account, now));
    if (!candidates.length) return null;

    const afterLast = this.lastSelectedId
      ? candidates.findIndex(account => account?.id === this.lastSelectedId)
      : -1;
    const ordered = afterLast >= 0
      ? [...candidates.slice(afterLast + 1), ...candidates.slice(0, afterLast + 1)]
      : candidates;
    const selected = [...ordered].sort(compareLastUsed)[0];
    this.lastSelectedId = selected?.id || null;
    return selected || null;
  }

  recordSuccess(account, now = this.clock()) {
    return {
      ...account,
      status: ACCOUNT_STATUS.ACTIVE,
      lastUsedAt: now.toISOString(),
      lastError: null,
      cooldownUntil: null,
    };
  }

  recordRateLimit(account, retryAfter = null, now = this.clock(), error = null) {
    const cooldownMs = retryAfterToMs(retryAfter, now, this.defaultCooldownMs);
    return {
      ...account,
      status: ACCOUNT_STATUS.COOLDOWN,
      cooldownUntil: new Date(now.getTime() + cooldownMs).toISOString(),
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
      lastError: {
        type: 'transient',
        message: error?.message || 'Windsurf upstream transient failure',
        at: now.toISOString(),
      },
    };
  }
}

export function isSelectableAccount(account, now = new Date()) {
  if (!account) return false;
  if ([ACCOUNT_STATUS.AUTH_ERROR, ACCOUNT_STATUS.DISABLED, ACCOUNT_STATUS.ERROR].includes(account.status)) return false;
  if (account.status === ACCOUNT_STATUS.COOLDOWN || account.status === ACCOUNT_STATUS.RATE_LIMITED) {
    return account.cooldownUntil ? Date.parse(account.cooldownUntil) <= now.getTime() : false;
  }
  return account.status === ACCOUNT_STATUS.ACTIVE || account.status == null;
}

export function accountCounts(accounts = [], now = new Date()) {
  return {
    total: accounts.length,
    active: accounts.filter(account => isSelectableAccount(account, now)).length,
    error: accounts.filter(account => [ACCOUNT_STATUS.AUTH_ERROR, ACCOUNT_STATUS.DISABLED, ACCOUNT_STATUS.ERROR].includes(account?.status)).length,
  };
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

function timestamp(value) {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}
