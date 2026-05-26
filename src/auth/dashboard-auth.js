import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export const DASHBOARD_PASSWORD_HEADER = 'x-dashboard-password';
export const DASHBOARD_LOCKOUT_THRESHOLD = 5;
export const DASHBOARD_LOCKOUT_MS = 5 * 60_000;

const attempts = new Map();

export function hashPassword(input) {
  if (typeof input !== 'string' || input.length < 8) {
    throw new Error('dashboard password must be at least 8 characters');
  }
  const salt = randomBytes(16).toString('hex');
  return {
    hash: scryptSync(input, salt, 64).toString('hex'),
    salt,
  };
}

export function verifyPassword(input, hash, salt) {
  if (typeof input !== 'string' || !input || typeof hash !== 'string' || typeof salt !== 'string') return false;
  try {
    const expected = Buffer.from(hash, 'hex');
    const actual = scryptSync(input, salt, expected.length);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

export function safeEqualString(a, b) {
  const left = Buffer.from(String(a ?? ''));
  const right = Buffer.from(String(b ?? ''));
  const length = Math.max(left.length, right.length, 1);
  const leftPadded = Buffer.alloc(length);
  const rightPadded = Buffer.alloc(length);
  left.copy(leftPadded);
  right.copy(rightPadded);
  return timingSafeEqual(leftPadded, rightPadded) && left.length === right.length;
}

export function dashboardClientIp(req) {
  const forwarded = req?.headers?.['x-forwarded-for'];
  const first = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  const ip = String(first || req?.socket?.remoteAddress || 'unknown').split(',')[0].trim();
  return ip || 'unknown';
}

export function checkLockout(ip, now = Date.now()) {
  const entry = attempts.get(ip);
  if (!entry?.lockedUntil) return { locked: false, failedCount: entry?.failedCount || 0 };
  if (entry.lockedUntil <= now) {
    attempts.delete(ip);
    return { locked: false, failedCount: 0 };
  }
  return { locked: true, failedCount: entry.failedCount || 0, lockedUntil: entry.lockedUntil };
}

export function failedAuthAttempt(ip, now = Date.now()) {
  const current = attempts.get(ip) || { failedCount: 0, lockedUntil: 0 };
  const failedCount = current.failedCount + 1;
  const next = {
    failedCount,
    lockedUntil: failedCount >= DASHBOARD_LOCKOUT_THRESHOLD ? now + DASHBOARD_LOCKOUT_MS : current.lockedUntil || 0,
  };
  attempts.set(ip, next);
  return { ...next, locked: Boolean(next.lockedUntil && next.lockedUntil > now) };
}

export function successfulAuthAttempt(ip) {
  attempts.delete(ip);
}

export function resetDashboardAuthState() {
  attempts.clear();
}

export async function dashboardAuthStatus(req, { backend, bindAddress } = {}) {
  const ip = dashboardClientIp(req);
  const lockout = checkLockout(ip);
  const required = await dashboardAuthRequired({ backend, bindAddress });
  if (lockout.locked) {
    return { required, valid: false, locked: true, lockedUntil: new Date(lockout.lockedUntil).toISOString() };
  }
  if (!required) return { required: false, valid: true, locked: false };
  const valid = await verifyDashboardRequestPassword(req, backend);
  return { required: true, valid, locked: false };
}

export async function checkAuth(req, { backend, bindAddress } = {}) {
  const ip = dashboardClientIp(req);
  const lockout = checkLockout(ip);
  if (lockout.locked) {
    return {
      ok: false,
      status: 429,
      body: {
        error: 'Dashboard authentication is temporarily locked',
        code: 'dashboard_auth_locked',
        lockedUntil: new Date(lockout.lockedUntil).toISOString(),
      },
    };
  }

  const required = await dashboardAuthRequired({ backend, bindAddress });
  if (!required) return { ok: true, required: false };

  if (await verifyDashboardRequestPassword(req, backend)) {
    successfulAuthAttempt(ip);
    return { ok: true, required: true };
  }

  failedAuthAttempt(ip);
  return {
    ok: false,
    status: 401,
    body: {
      error: 'Dashboard password required',
      code: 'dashboard_auth_required',
      required: true,
    },
  };
}

export async function dashboardAuthRequired({ backend, bindAddress } = {}) {
  if (await hasConfiguredDashboardPassword(backend)) return true;
  return isPublicBindAddress(bindAddress);
}

export async function verifyDashboardRequestPassword(req, backend) {
  const password = requestDashboardPassword(req);
  if (!password) return false;
  if (typeof backend?.runtimeConfigStore?.verifyDashboardPassword === 'function') {
    return backend.runtimeConfigStore.verifyDashboardPassword(password);
  }
  return false;
}

export async function hasConfiguredDashboardPassword(backend) {
  if (typeof backend?.runtimeConfigStore?.hasDashboardPassword === 'function') {
    return backend.runtimeConfigStore.hasDashboardPassword();
  }
  return false;
}

export function requestDashboardPassword(req) {
  const value = req?.headers?.[DASHBOARD_PASSWORD_HEADER];
  if (Array.isArray(value)) return value[0] || '';
  return typeof value === 'string' ? value : '';
}

export function isPublicBindAddress(address) {
  const value = String(address || '').toLowerCase();
  if (!value) return false;
  if (value === '0.0.0.0' || value === '::' || value === '::0') return true;
  if (value.startsWith('::ffff:')) return isPublicBindAddress(value.slice('::ffff:'.length));
  return !(value === '127.0.0.1' || value === '::1' || value === 'localhost');
}
