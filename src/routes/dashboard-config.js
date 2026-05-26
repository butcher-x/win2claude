import { readJsonBody } from '../http/body.js';
import { writeJson } from '../http/response.js';
import { writeBackendJson } from './dashboard.js';

export async function routeDashboardConfig({ url, req, res, backend, maxBodyBytes }) {
  // Proxy
  if (url.pathname === '/dashboard/api/proxy' && req.method === 'GET') {
    return delegate(res, () => backend.getProxyConfig());
  }
  if (url.pathname === '/dashboard/api/proxy/global') {
    if (req.method === 'PUT') return delegateBody(req, res, maxBodyBytes, body => backend.setGlobalProxy(body || null));
    if (req.method === 'DELETE') return delegate(res, () => backend.removeProxy('global'));
  }
  const accountProxy = url.pathname.match(/^\/dashboard\/api\/proxy\/accounts\/([^/]+)$/);
  if (accountProxy) {
    const accountId = decodeURIComponent(accountProxy[1]);
    if (req.method === 'PUT') return delegateBody(req, res, maxBodyBytes, body => backend.setAccountProxy(accountId, body || null));
    if (req.method === 'DELETE') return delegate(res, () => backend.removeProxy('account', accountId));
  }
  if (url.pathname === '/dashboard/api/test-proxy' && req.method === 'POST') {
    return delegateBody(req, res, maxBodyBytes, body => backend.testProxy(body || {}));
  }

  // Model access
  if (url.pathname === '/dashboard/api/model-access') {
    if (req.method === 'GET') return delegate(res, () => backend.getModelAccess());
    if (req.method === 'PUT') return delegateBody(req, res, maxBodyBytes, body => backend.setModelAccess(body || {}));
  }
  if (url.pathname === '/dashboard/api/model-access/add' && req.method === 'POST') {
    return delegateBody(req, res, maxBodyBytes, body => backend.addModelAccess(body?.model));
  }
  if (url.pathname === '/dashboard/api/model-access/remove' && req.method === 'POST') {
    return delegateBody(req, res, maxBodyBytes, body => backend.removeModelAccess(body?.model));
  }

  // Experimental flags
  if (url.pathname === '/dashboard/api/experimental') {
    if (req.method === 'GET') return delegate(res, () => backend.getExperimental());
    if (req.method === 'PUT') return delegateBody(req, res, maxBodyBytes, body => backend.setExperimental(body || {}));
  }

  return false;
}

async function delegate(res, fn) {
  const result = await fn();
  if (!result) {
    writeJson(res, 501, { error: 'Endpoint not implemented' });
    return true;
  }
  writeBackendJson(res, result);
  return true;
}

async function delegateBody(req, res, maxBodyBytes, fn) {
  let body = {};
  try { body = await readJsonBody(req, maxBodyBytes); } catch { body = {}; }
  return delegate(res, () => fn(body));
}
