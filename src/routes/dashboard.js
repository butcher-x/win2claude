import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { anthropicErrorFromException } from '../protocol/anthropic/errors.js';
import { validateBackendResult } from '../backends/result.js';
import { readJsonBody } from '../http/body.js';
import { writeJson } from '../http/response.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(__dirname, '..', '..', 'public');
const DASHBOARD_ASSETS = Object.freeze({
  '/dashboard/styles.css': { path: 'styles.css', contentType: 'text/css; charset=utf-8' },
  '/dashboard/api.js': { path: 'api.js', contentType: 'text/javascript; charset=utf-8' },
  '/dashboard/render.js': { path: 'render.js', contentType: 'text/javascript; charset=utf-8' },
  '/dashboard/accounts.js': { path: 'accounts.js', contentType: 'text/javascript; charset=utf-8' },
  '/dashboard/main.js': { path: 'main.js', contentType: 'text/javascript; charset=utf-8' },
});

export async function routeDashboard({ url, req, res, backend, maxBodyBytes }) {
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/dashboard' || url.pathname === '/dashboard/')) {
    await serveDashboard(res);
    return true;
  }

  if (req.method === 'GET' && DASHBOARD_ASSETS[url.pathname]) {
    await serveDashboardAsset(res, url.pathname);
    return true;
  }

  if (url.pathname === '/dashboard/api/status' && req.method === 'GET') {
    await handleDashboardStatus({ req, res, backend });
    return true;
  }

  if (url.pathname === '/dashboard/api/accounts' && req.method === 'GET') {
    await handleListAccounts({ req, res, backend });
    return true;
  }

  if (url.pathname === '/dashboard/api/models' && req.method === 'GET') {
    await handleDashboardModels({ req, res, backend });
    return true;
  }

  if (url.pathname === '/dashboard/api/accounts' && req.method === 'POST') {
    await handleAddAccount({ req, res, backend, maxBodyBytes, mode: 'email_password' });
    return true;
  }

  if (url.pathname === '/dashboard/api/accounts/probe-all' && req.method === 'POST') {
    await handleProbeAllAccounts({ req, res, backend });
    return true;
  }

  if (url.pathname === '/dashboard/api/accounts/refresh-credits' && req.method === 'POST') {
    await handleRefreshAllCredits({ req, res, backend });
    return true;
  }

  const dashboardAccountProbe = url.pathname.match(/^\/dashboard\/api\/accounts\/([^/]+)\/probe$/);
  if (dashboardAccountProbe && req.method === 'POST') {
    await handleProbeAccount({ req, res, backend, id: decodeURIComponent(dashboardAccountProbe[1]) });
    return true;
  }

  const dashboardAccountCredits = url.pathname.match(/^\/dashboard\/api\/accounts\/([^/]+)\/refresh-credits$/);
  if (dashboardAccountCredits && req.method === 'POST') {
    await handleRefreshCredits({ req, res, backend, id: decodeURIComponent(dashboardAccountCredits[1]) });
    return true;
  }

  const dashboardAccountDelete = url.pathname.match(/^\/dashboard\/api\/accounts\/([^/]+)$/);
  if (dashboardAccountDelete && req.method === 'DELETE') {
    await handleRemoveAccount({ req, res, backend, id: decodeURIComponent(dashboardAccountDelete[1]) });
    return true;
  }

  return false;
}

export async function serveDashboard(res) {
  const html = await readFile(join(PUBLIC_DIR, 'dashboard', 'index.html'), 'utf8');
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.writeHead(200);
  res.end(html);
}

export async function serveDashboardAsset(res, pathname) {
  const asset = DASHBOARD_ASSETS[pathname];
  if (!asset) {
    writeJson(res, 404, { error: 'Dashboard asset not found' });
    return;
  }
  const body = await readFile(join(PUBLIC_DIR, 'dashboard', asset.path), 'utf8');
  res.setHeader('content-type', asset.contentType);
  res.setHeader('cache-control', 'no-store');
  res.writeHead(200);
  res.end(body);
}

export async function handleDashboardStatus({ req, res, backend }) {
  const accounts = await getAccountCounts(backend, req.headers);
  writeJson(res, 200, { ok: true, service: 'win2claude', ...backend.health?.(), accounts });
}

export async function getAccountCounts(backend, incomingHeaders = {}) {
  if (typeof backend.listAccounts !== 'function') return null;
  const result = await backend.listAccounts({ incomingHeaders });
  if (result.kind !== 'json' || result.status < 200 || result.status >= 300) return null;
  return {
    total: result.body?.total ?? result.body?.accounts?.length ?? 0,
    active: result.body?.active ?? result.body?.accounts?.filter?.(a => a.status === 'active').length ?? 0,
    error: result.body?.error ?? result.body?.accounts?.filter?.(a => a.status === 'error').length ?? 0,
  };
}

export async function handleListAccounts({ req, res, backend }) {
  if (typeof backend.listAccounts !== 'function') {
    writeJson(res, 501, { error: 'Account management is not supported by this backend' });
    return;
  }
  const result = await backend.listAccounts({ incomingHeaders: req.headers });
  writeBackendJson(res, result);
}

export async function handleDashboardModels({ req, res, backend }) {
  if (typeof backend.listDashboardModels !== 'function') {
    writeJson(res, 501, { error: 'Dashboard model availability is not supported by this backend' });
    return;
  }
  const result = await backend.listDashboardModels({ incomingHeaders: req.headers });
  writeBackendJson(res, result);
}

export async function handleAddAccount({ req, res, backend, maxBodyBytes, mode = 'compat' }) {
  if (typeof backend.addAccount !== 'function') {
    writeJson(res, 501, { error: 'Account management is not supported by this backend' });
    return;
  }
  const body = await readJsonBody(req, maxBodyBytes);
  const input = mode === 'email_password'
    ? { email: body.email, password: body.password }
    : body;
  if (mode === 'email_password' && (!input.email || !input.password)) {
    writeJson(res, 400, { error: 'Dashboard import requires email and password' });
    return;
  }
  const result = await backend.addAccount(input, { incomingHeaders: req.headers });
  writeBackendJson(res, result);
}

export async function handleRemoveAccount({ req, res, backend, id }) {
  if (typeof backend.removeAccount !== 'function') {
    writeJson(res, 501, { error: 'Account management is not supported by this backend' });
    return;
  }
  const result = await backend.removeAccount(id, { incomingHeaders: req.headers });
  writeBackendJson(res, result);
}

export async function handleProbeAccount({ req, res, backend, id }) {
  if (typeof backend.probeAccount !== 'function') {
    writeJson(res, 501, { error: 'Account probing is not supported by this backend' });
    return;
  }
  const result = await backend.probeAccount(id, { incomingHeaders: req.headers });
  writeBackendJson(res, result);
}

export async function handleProbeAllAccounts({ req, res, backend }) {
  if (typeof backend.probeAllAccounts !== 'function') {
    writeJson(res, 501, { error: 'Account probing is not supported by this backend' });
    return;
  }
  const result = await backend.probeAllAccounts({ incomingHeaders: req.headers });
  writeBackendJson(res, result);
}

export async function handleRefreshCredits({ req, res, backend, id }) {
  if (typeof backend.refreshCredits !== 'function') {
    writeJson(res, 501, { error: 'Credit refresh is not supported by this backend' });
    return;
  }
  const result = await backend.refreshCredits(id, { incomingHeaders: req.headers });
  writeBackendJson(res, result);
}

export async function handleRefreshAllCredits({ req, res, backend }) {
  if (typeof backend.refreshAllCredits !== 'function') {
    writeJson(res, 501, { error: 'Credit refresh is not supported by this backend' });
    return;
  }
  const result = await backend.refreshAllCredits({ incomingHeaders: req.headers });
  writeBackendJson(res, result);
}

export function writeBackendJson(res, result) {
  let checked;
  try {
    checked = validateBackendResult(result, { allowedKinds: ['json'], operation: 'dashboard API' });
  } catch (error) {
    const normalized = anthropicErrorFromException(error);
    writeJson(res, normalized.status, { error: normalized.message, code: normalized.code });
    return;
  }
  writeJson(res, checked.status || 200, checked.body || {}, checked.headers || {});
}
