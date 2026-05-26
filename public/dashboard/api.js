const PASSWORD_KEY = 'dashboard_password';

export async function api(path, options = {}) {
  const { authRetry, ...fetchOptions } = options;
  const headers = dashboardHeaders({ 'content-type': 'application/json', ...(fetchOptions.headers || {}) });
  const res = await fetch(path, { ...fetchOptions, headers });
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text };
  }
  if (res.status === 401 && !authRetry && await promptForDashboardPassword()) {
    return api(path, { ...options, authRetry: true });
  }
  if (!res.ok) throw new Error(normalizeError(data, `${res.status} ${res.statusText}`));
  return data;
}

export async function textApi(path, options = {}) {
  const { authRetry, ...fetchOptions } = options;
  const headers = dashboardHeaders(fetchOptions.headers || {});
  const res = await fetch(path, { ...fetchOptions, headers });
  const text = await res.text();
  if (res.status === 401 && !authRetry && await promptForDashboardPassword()) {
    return textApi(path, { ...options, authRetry: true });
  }
  if (!res.ok) throw new Error(text || `${res.status} ${res.statusText}`);
  return text;
}

export async function ensureDashboardAuth() {
  const status = await authStatus();
  if (status.locked) throw new Error(`Dashboard authentication locked until ${status.lockedUntil}`);
  if (!status.required || status.valid) return status;
  if (!await promptForDashboardPassword()) throw new Error('Dashboard password required');
  const retry = await authStatus();
  if (!retry.valid) {
    sessionStorage.removeItem(PASSWORD_KEY);
    throw new Error('Dashboard password rejected');
  }
  return retry;
}

export function dashboardHeaders(extra = {}) {
  const headers = { ...extra };
  const dashboardPassword = sessionStorage.getItem(PASSWORD_KEY) || '';
  if (dashboardPassword) headers['x-dashboard-password'] = dashboardPassword;
  return headers;
}

async function authStatus() {
  const res = await fetch('/dashboard/api/auth', { headers: dashboardHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(normalizeError(data, `${res.status} ${res.statusText}`));
  return data;
}

async function promptForDashboardPassword() {
  const password = window.prompt('Dashboard password');
  if (!password) return false;
  sessionStorage.setItem(PASSWORD_KEY, password);
  return true;
}

function normalizeError(data, fallback) {
  if (!data) return fallback;
  if (typeof data.error === 'string') return data.error;
  if (data.error?.message) return data.error.message;
  return data.message || fallback;
}
