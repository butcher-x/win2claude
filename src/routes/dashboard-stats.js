import { validateBackendResult } from '../backends/result.js';
import { readJsonBody } from '../http/body.js';
import { copyObjectHeaders, writeJson } from '../http/response.js';
import { anthropicErrorFromException } from '../protocol/anthropic/errors.js';
import { writeBackendJson } from './dashboard.js';

export async function routeDashboardStats({ url, req, res, backend, maxBodyBytes }) {
  if (url.pathname === '/dashboard/api/stats' && req.method === 'GET') {
    await handleGetStats({ res, backend });
    return true;
  }

  if (url.pathname === '/dashboard/api/stats' && req.method === 'DELETE') {
    await handleResetStats({ res, backend });
    return true;
  }

  if (url.pathname === '/dashboard/api/logs' && req.method === 'GET') {
    await handleListLogs({ url, res, backend });
    return true;
  }

  if (url.pathname === '/dashboard/api/logs/stream' && req.method === 'GET') {
    await handleStreamLogs({ url, res, backend });
    return true;
  }

  if (url.pathname === '/dashboard/api/logs/export' && req.method === 'GET') {
    await handleExportLogs({ url, req, res, backend, maxBodyBytes });
    return true;
  }

  return false;
}

async function handleGetStats({ res, backend }) {
  if (typeof backend.getStatsSnapshot !== 'function') {
    writeJson(res, 501, { error: 'Stats are not supported by this backend' });
    return;
  }
  writeBackendJson(res, await backend.getStatsSnapshot());
}

async function handleResetStats({ res, backend }) {
  if (typeof backend.resetStats !== 'function') {
    writeJson(res, 501, { error: 'Stats reset is not supported by this backend' });
    return;
  }
  writeBackendJson(res, await backend.resetStats());
}

async function handleListLogs({ url, res, backend }) {
  if (typeof backend.listLogs !== 'function') {
    writeJson(res, 501, { error: 'Logs are not supported by this backend' });
    return;
  }
  writeBackendJson(res, await backend.listLogs(logQuery(url)));
}

async function handleStreamLogs({ url, res, backend }) {
  if (typeof backend.streamLogs !== 'function') {
    writeJson(res, 501, { error: 'Log streaming is not supported by this backend' });
    return;
  }
  await writeStreamResult(res, await backend.streamLogs(logQuery(url)));
}

async function handleExportLogs({ url, req, res, backend, maxBodyBytes }) {
  if (typeof backend.exportLogs !== 'function') {
    writeJson(res, 501, { error: 'Log export is not supported by this backend' });
    return;
  }
  let body = {};
  if (req.method !== 'GET') {
    try { body = await readJsonBody(req, maxBodyBytes); } catch { body = {}; }
  }
  await writeStreamResult(res, await backend.exportLogs({ ...logQuery(url), ...body }));
}

async function writeStreamResult(res, result) {
  let checked;
  try {
    checked = validateBackendResult(result, { allowedKinds: ['stream-handler'], operation: 'dashboard stream API' });
  } catch (error) {
    const normalized = anthropicErrorFromException(error);
    writeJson(res, normalized.status, { error: normalized.message, code: normalized.code });
    return;
  }
  copyObjectHeaders(res, checked.headers || {});
  res.writeHead(checked.status || 200);
  await checked.handler(res);
}

function logQuery(url) {
  return {
    since: numberParam(url, 'since', 0),
    limit: integerParam(url, 'limit', null),
    replayLast: integerParam(url, 'replayLast', 50),
    level: stringParam(url, 'level') || null,
    type: stringParam(url, 'type') || 'all',
    format: stringParam(url, 'format') || 'jsonl',
  };
}

function stringParam(url, key) {
  const value = url.searchParams.get(key);
  return value ? String(value).slice(0, 80) : null;
}

function numberParam(url, key, fallback) {
  const value = Number(url.searchParams.get(key));
  return Number.isFinite(value) ? value : fallback;
}

function integerParam(url, key, fallback) {
  const value = Number(url.searchParams.get(key));
  return Number.isInteger(value) && value > 0 ? value : fallback;
}
