import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { anthropicErrorFromException } from '../protocol/anthropic/errors.js';
import { validateBackendResult } from '../backends/result.js';
import { dashboardAuthStatus } from '../auth/dashboard-auth.js';
import { readJsonBody } from '../http/body.js';
import { writeJson } from '../http/response.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(__dirname, '..', '..', 'public');
const DASHBOARD_ASSETS = Object.freeze({
  '/dashboard/styles.css': { path: 'styles.css', contentType: 'text/css; charset=utf-8' },
  '/dashboard/api.js': { path: 'api.js', contentType: 'text/javascript; charset=utf-8' },
  '/dashboard/i18n.js': { path: 'i18n.js', contentType: 'text/javascript; charset=utf-8' },
  '/dashboard/shell.js': { path: 'shell.js', contentType: 'text/javascript; charset=utf-8' },
  '/dashboard/render.js': { path: 'render.js', contentType: 'text/javascript; charset=utf-8' },
  '/dashboard/accounts.js': { path: 'accounts.js', contentType: 'text/javascript; charset=utf-8' },
  '/dashboard/main.js': { path: 'main.js', contentType: 'text/javascript; charset=utf-8' },
  '/dashboard/views/_shared.js': { path: 'views/_shared.js', contentType: 'text/javascript; charset=utf-8' },
  '/dashboard/views/accounts.js': { path: 'views/accounts.js', contentType: 'text/javascript; charset=utf-8' },
  '/dashboard/views/anomaly.js': { path: 'views/anomaly.js', contentType: 'text/javascript; charset=utf-8' },
  '/dashboard/views/credits.js': { path: 'views/credits.js', contentType: 'text/javascript; charset=utf-8' },
  '/dashboard/views/experimental.js': { path: 'views/experimental.js', contentType: 'text/javascript; charset=utf-8' },
  '/dashboard/views/login.js': { path: 'views/login.js', contentType: 'text/javascript; charset=utf-8' },
  '/dashboard/views/logs.js': { path: 'views/logs.js', contentType: 'text/javascript; charset=utf-8' },
  '/dashboard/views/model-access.js': { path: 'views/model-access.js', contentType: 'text/javascript; charset=utf-8' },
  '/dashboard/views/overview.js': { path: 'views/overview.js', contentType: 'text/javascript; charset=utf-8' },
  '/dashboard/views/proxy.js': { path: 'views/proxy.js', contentType: 'text/javascript; charset=utf-8' },
  '/dashboard/views/stats.js': { path: 'views/stats.js', contentType: 'text/javascript; charset=utf-8' },
  '/dashboard/i18n/en.json': { path: 'i18n/en.json', contentType: 'application/json; charset=utf-8' },
  '/dashboard/i18n/zh-CN.json': { path: 'i18n/zh-CN.json', contentType: 'application/json; charset=utf-8' },
  '/dashboard/data/contributors.json': { path: 'data/contributors.json', contentType: 'application/json; charset=utf-8' },
});

export async function routeDashboard({ url, req, res, backend, maxBodyBytes, dashboardAuth }) {
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/dashboard' || url.pathname === '/dashboard/')) {
    await serveDashboard(res);
    return true;
  }

  if (req.method === 'GET' && DASHBOARD_ASSETS[url.pathname]) {
    await serveDashboardAsset(res, url.pathname);
    return true;
  }

  if (url.pathname === '/dashboard/api/auth' && req.method === 'GET') {
    await handleDashboardAuthStatus({ req, res, backend, dashboardAuth });
    return true;
  }

  if (url.pathname === '/dashboard/api/settings/credentials' && req.method === 'GET') {
    await handleGetDashboardCredentials({ res, backend });
    return true;
  }

  if (url.pathname === '/dashboard/api/settings/credentials' && req.method === 'PUT') {
    await handleUpdateDashboardCredentials({ req, res, backend, maxBodyBytes });
    return true;
  }

  if (url.pathname === '/dashboard/api/status' && req.method === 'GET') {
    await handleDashboardStatus({ req, res, backend });
    return true;
  }

  if (url.pathname === '/dashboard/api/overview' && req.method === 'GET') {
    await handleDashboardOverview({ req, res, backend });
    return true;
  }

  if (url.pathname === '/dashboard/api/anomalies' && req.method === 'GET') {
    await handleDashboardAnomalies({ req, res, backend });
    return true;
  }

  const clearCooldowns = url.pathname.match(/^\/dashboard\/api\/accounts\/([^/]+)\/clear-cooldowns$/);
  if (clearCooldowns && req.method === 'POST') {
    await handleClearCooldowns({ req, res, backend, id: decodeURIComponent(clearCooldowns[1]) });
    return true;
  }

  const resetErrors = url.pathname.match(/^\/dashboard\/api\/accounts\/([^/]+)\/reset-errors$/);
  if (resetErrors && req.method === 'POST') {
    await handleResetErrors({ req, res, backend, id: decodeURIComponent(resetErrors[1]) });
    return true;
  }

  const revealKey = url.pathname.match(/^\/dashboard\/api\/accounts\/([^/]+)\/reveal-key$/);
  if (revealKey && (req.method === 'GET' || req.method === 'POST')) {
    await handleRevealAccountKey({ req, res, backend, id: decodeURIComponent(revealKey[1]) });
    return true;
  }

  if (url.pathname === '/dashboard/api/maintenance/run' && req.method === 'POST') {
    await handleRunMaintenance({ req, res, backend, maxBodyBytes });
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
    await handleAddAccount({ req, res, backend, maxBodyBytes, mode: 'compat' });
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
  if (dashboardAccountDelete && req.method === 'PATCH') {
    await handleUpdateAccount({ req, res, backend, maxBodyBytes, id: decodeURIComponent(dashboardAccountDelete[1]) });
    return true;
  }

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

export async function handleDashboardAuthStatus({ req, res, backend, dashboardAuth = {} }) {
  writeJson(res, 200, await dashboardAuthStatus(req, { backend, ...dashboardAuth }));
}

export async function handleGetDashboardCredentials({ res, backend }) {
  if (typeof backend.runtimeConfigStore?.getCredentialsState !== 'function') {
    writeJson(res, 501, { error: 'Runtime credentials are not supported by this backend' });
    return;
  }
  writeJson(res, 200, {
    ...(await backend.runtimeConfigStore.getCredentialsState()),
    apiKeySet: Boolean(process.env.WIN2CLAUDE_API_KEY || process.env.API_KEY),
    apiKey_masked: maskSecret(process.env.WIN2CLAUDE_API_KEY || process.env.API_KEY),
    apiKeyRotatedAt: process.env.WIN2CLAUDE_API_KEY_ROTATED_AT || null,
  });
}

export async function handleUpdateDashboardCredentials({ req, res, backend, maxBodyBytes }) {
  if (typeof backend.runtimeConfigStore?.setDashboardPassword !== 'function') {
    writeJson(res, 501, { error: 'Runtime credentials are not supported by this backend' });
    return;
  }
  let body = {};
  try {
    body = await readJsonBody(req, maxBodyBytes);
  } catch (error) {
    writeJson(res, 400, { error: error.message, code: 'invalid_json' });
    return;
  }
  try {
    if (Object.prototype.hasOwnProperty.call(body, 'dashboardPassword')) {
      await backend.runtimeConfigStore.setDashboardPassword(body.dashboardPassword || '');
    }
    if (Object.prototype.hasOwnProperty.call(body, 'apiKey')) {
      if (body.apiKey) {
        process.env.WIN2CLAUDE_API_KEY = String(body.apiKey);
        process.env.WIN2CLAUDE_API_KEY_ROTATED_AT = new Date().toISOString();
      } else {
        delete process.env.WIN2CLAUDE_API_KEY;
        delete process.env.WIN2CLAUDE_API_KEY_ROTATED_AT;
      }
    }
    await handleGetDashboardCredentials({ res, backend });
  } catch (error) {
    writeJson(res, 400, { error: error.message, code: error.code || 'dashboard_credentials_invalid' });
  }
}

export async function handleDashboardStatus({ req, res, backend }) {
  const accounts = await getAccountCounts(backend, req.headers);
  writeJson(res, 200, { ok: true, service: 'win2claude', ...backend.health?.(), accounts });
}

export async function handleDashboardOverview({ req, res, backend }) {
  if (typeof backend.getOverview !== 'function') {
    writeJson(res, 501, { error: 'Overview is not supported by this backend' });
    return;
  }
  const result = await backend.getOverview({ incomingHeaders: req.headers });
  writeBackendJson(res, result);
}

export async function handleDashboardAnomalies({ req, res, backend }) {
  if (typeof backend.getAnomalies !== 'function') {
    writeJson(res, 501, { error: 'Anomalies are not supported by this backend' });
    return;
  }
  const result = await backend.getAnomalies({ incomingHeaders: req.headers });
  writeBackendJson(res, result);
}

export async function handleClearCooldowns({ req, res, backend, id }) {
  if (typeof backend.clearAccountCooldowns !== 'function') {
    writeJson(res, 501, { error: 'Clearing cooldowns is not supported by this backend' });
    return;
  }
  const result = await backend.clearAccountCooldowns(id, { incomingHeaders: req.headers });
  writeBackendJson(res, result);
}

export async function handleResetErrors({ req, res, backend, id }) {
  if (typeof backend.resetAccountErrors !== 'function') {
    writeJson(res, 501, { error: 'Resetting errors is not supported by this backend' });
    return;
  }
  const result = await backend.resetAccountErrors(id, { incomingHeaders: req.headers });
  writeBackendJson(res, result);
}

export async function handleRevealAccountKey({ req, res, backend, id }) {
  if (typeof backend.revealAccountKey !== 'function') {
    writeJson(res, 501, { error: 'Account key reveal is not supported by this backend' });
    return;
  }
  const result = await backend.revealAccountKey(id, { incomingHeaders: req.headers });
  writeBackendJson(res, result);
}

export async function handleRunMaintenance({ req, res, backend, maxBodyBytes }) {
  if (typeof backend.runMaintenance !== 'function') {
    writeJson(res, 501, { error: 'Maintenance is not supported by this backend' });
    return;
  }
  let body = {};
  try { body = await readJsonBody(req, maxBodyBytes); } catch { body = {}; }
  const url = new URL(req.url, 'http://localhost');
  const task = body?.task || url.searchParams.get('task') || null;
  const result = await backend.runMaintenance(task, { incomingHeaders: req.headers });
  writeBackendJson(res, result);
}

export async function getAccountCounts(backend, incomingHeaders = {}) {
  if (typeof backend.listAccounts !== 'function') return null;
  const result = await backend.listAccounts({ incomingHeaders });
  if (result.kind !== 'json' || result.status < 200 || result.status >= 300) return null;
  const counts = {
    total: result.body?.total ?? result.body?.accounts?.length ?? 0,
    active: result.body?.active ?? result.body?.accounts?.filter?.(a => a.status === 'active').length ?? 0,
    error: result.body?.error ?? result.body?.accounts?.filter?.(a => a.status === 'error').length ?? 0,
  };
  if (Number.isFinite(result.body?.eligible)) counts.eligible = result.body.eligible;
  if (Number.isFinite(result.body?.model_limited)) counts.model_limited = result.body.model_limited;
  return counts;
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
  let input = body;
  if (mode === 'email_password') {
    input = { method: 'email_password', email: body.email, password: body.password };
    if (!input.email || !input.password) {
      writeJson(res, 400, { error: 'Dashboard import requires email and password' });
      return;
    }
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

export async function handleUpdateAccount({ req, res, backend, maxBodyBytes, id }) {
  if (typeof backend.updateAccount !== 'function') {
    writeJson(res, 501, { error: 'Account updates are not supported by this backend' });
    return;
  }
  const body = await readJsonBody(req, maxBodyBytes);
  const result = await backend.updateAccount(id, body, { incomingHeaders: req.headers });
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

function maskSecret(value) {
  if (!value) return null;
  const text = String(value);
  return `***${text.slice(-4)}`;
}
