import {
  getAccountCounts,
  handleAddAccount,
  handleListAccounts,
  handleRemoveAccount,
} from './dashboard.js';
import { writeJson } from '../http/response.js';

export async function routeAuth({ url, req, res, backend, maxBodyBytes }) {
  if (url.pathname === '/auth/status' && req.method === 'GET') {
    await handleAuthStatus({ req, res, backend });
    return true;
  }

  if (url.pathname === '/auth/accounts' && req.method === 'GET') {
    await handleListAccounts({ req, res, backend });
    return true;
  }

  if (url.pathname === '/auth/login' && req.method === 'POST') {
    await handleAddAccount({ req, res, backend, maxBodyBytes });
    return true;
  }

  const authAccountDelete = url.pathname.match(/^\/auth\/accounts\/([^/]+)$/);
  if (authAccountDelete && req.method === 'DELETE') {
    await handleRemoveAccount({ req, res, backend, id: decodeURIComponent(authAccountDelete[1]) });
    return true;
  }

  return false;
}

export async function handleAuthStatus({ req, res, backend }) {
  const counts = await getAccountCounts(backend, req.headers) || { total: 0, active: 0, error: 0 };
  writeJson(res, 200, { authenticated: counts.active > 0, ...counts });
}
