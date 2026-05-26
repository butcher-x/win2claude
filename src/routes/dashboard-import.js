import { readJsonBody } from '../http/body.js';
import { copyObjectHeaders, writeJson } from '../http/response.js';
import { anthropicErrorFromException } from '../protocol/anthropic/errors.js';
import { validateBackendResult } from '../backends/result.js';
import { writeBackendJson } from './dashboard.js';

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export async function routeDashboardImport({ url, req, res, backend, maxBodyBytes }) {
  if (url.pathname === '/dashboard/api/windsurf-login' && req.method === 'POST') {
    return delegate(res, await readBody(req, maxBodyBytes), body => backend.addAccount({
      method: 'email_password',
      email: body.email,
      password: body.password,
      label: body.label,
    }));
  }

  if (url.pathname === '/dashboard/api/windsurf-login/batch' && req.method === 'POST') {
    return delegate(res, await readBody(req, maxBodyBytes), body => {
      const text = textForBatch(body);
      if (!text) return Promise.resolve({ kind: 'json', status: 400, body: { error: 'ERR_TEXT_REQUIRED' } });
      return backend.addAccount({ method: 'batch', text });
    });
  }

  if (url.pathname === '/dashboard/api/oauth-login' && req.method === 'POST') {
    return delegate(res, await readBody(req, maxBodyBytes), body => {
      const idToken = body.idToken || body.id_token;
      if (!idToken) return Promise.resolve({ kind: 'json', status: 400, body: { error: 'ERR_IDTOKEN_REQUIRED' } });
      return backend.addAccount({
        method: 'oauth',
        idToken,
        refreshToken: body.refreshToken || body.refresh_token,
        provider: body.provider || 'firebase',
        email: body.email || null,
        label: body.label,
      });
    });
  }

  if (url.pathname === '/dashboard/api/batch-import' && req.method === 'POST') {
    return delegate(res, await readBody(req, maxBodyBytes), body => {
      const text = String(body.text || '').trim();
      if (!text) return Promise.resolve({ kind: 'json', status: 400, body: { error: 'ERR_TEXT_REQUIRED' } });
      return backend.addAccount({ method: 'batch', text });
    });
  }

  if (url.pathname === '/dashboard/api/batch-import/stream' && req.method === 'POST') {
    const body = await readBody(req, maxBodyBytes);
    const text = String(body.text || '').trim();
    if (!text) {
      writeJson(res, 400, { error: 'ERR_TEXT_REQUIRED' });
      return true;
    }
    if (typeof backend.streamBatchImport !== 'function') {
      writeJson(res, 501, { error: 'Batch import streaming is not supported by this backend' });
      return true;
    }
    await writeStreamResult(res, await backend.streamBatchImport({ text }));
    return true;
  }

  if (url.pathname === '/dashboard/api/accounts/import-local-availability' && req.method === 'GET') {
    const remote = req.socket?.remoteAddress || '';
    const loopback = isLoopbackAddress(remote);
    writeJson(res, 200, {
      available: loopback,
      reason: loopback ? '' : 'non_loopback_caller',
      remoteAddress: remote,
      hint: loopback
        ? 'Local Windsurf import is allowed from 127.0.0.1 only.'
        : `Refused: caller ${remote || 'unknown'} is not loopback. Use the win2claude instance running on the same host as Windsurf desktop to import credentials.`,
    });
    return true;
  }

  if (url.pathname === '/dashboard/api/accounts/import-local' && req.method === 'GET') {
    const remote = req.socket?.remoteAddress || '';
    if (!isLoopbackAddress(remote)) {
      writeJson(res, 403, { error: 'ERR_LOCAL_IMPORT_LOOPBACK_ONLY', remoteAddress: remote });
      return true;
    }
    if (typeof backend.importLocalWindsurf !== 'function') {
      writeJson(res, 501, { error: 'Local Windsurf import is not implemented for this backend' });
      return true;
    }
    const result = await backend.importLocalWindsurf({ remoteAddress: remote });
    writeBackendJson(res, result);
    return true;
  }

  return false;
}

async function readBody(req, maxBodyBytes) {
  try { return await readJsonBody(req, maxBodyBytes); } catch { return {}; }
}

async function delegate(res, body, fn) {
  const result = await fn(body || {});
  writeBackendJson(res, result);
  return true;
}

async function writeStreamResult(res, result) {
  let checked;
  try {
    checked = validateBackendResult(result, { allowedKinds: ['stream-handler'], operation: 'dashboard import stream API' });
  } catch (error) {
    const normalized = anthropicErrorFromException(error);
    writeJson(res, normalized.status, { error: normalized.message, code: normalized.code });
    return;
  }
  copyObjectHeaders(res, checked.headers || {});
  res.writeHead(checked.status || 200);
  await checked.handler(res);
}

function textForBatch(body = {}) {
  if (typeof body.text === 'string' && body.text.trim()) return body.text.trim();
  if (Array.isArray(body.accounts)) return JSON.stringify(body.accounts);
  return '';
}

export function isLoopbackAddress(address) {
  if (!address || typeof address !== 'string') return false;
  return LOOPBACK_ADDRESSES.has(address.toLowerCase());
}
