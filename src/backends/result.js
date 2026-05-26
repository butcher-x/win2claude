import { AnthropicRequestError } from '../protocol/anthropic/errors.js';

/**
 * @typedef {Object} BackendResult
 * @property {'json'|'http-response'|'stream-handler'} kind
 * @property {number} [status]
 * @property {Object} [headers]
 * @property {unknown} [body]
 * @property {Response} [response]
 * @property {(writable: import('node:http').ServerResponse) => Promise<unknown>|unknown} [handler]
 * @property {Object|null} [meta]
 */

const RESULT_KINDS = new Set(['json', 'http-response', 'stream-handler']);

/** @returns {BackendResult} */
export function jsonResult(status = 200, body = {}, headers = {}, meta = null) {
  return compactResult({
    kind: 'json',
    status: normalizeStatus(status, 200),
    body: body ?? {},
    headers: headers && typeof headers === 'object' ? headers : {},
    meta,
  });
}

/** @returns {BackendResult} */
export function httpResponseResult(response, meta = null) {
  return compactResult({
    kind: 'http-response',
    response,
    meta,
  });
}

/** @returns {BackendResult} */
export function streamHandlerResult(status = 200, headers = {}, handler, meta = null) {
  return compactResult({
    kind: 'stream-handler',
    status: normalizeStatus(status, 200),
    headers: headers && typeof headers === 'object' ? headers : {},
    handler,
    meta,
  });
}

/**
 * SSE-flavoured stream handler. Sets text/event-stream headers + no-cache +
 * X-Accel-Buffering: no by default so reverse proxies (nginx) don't buffer.
 *
 * @returns {BackendResult}
 */
export function sseResult(handler, headers = {}, meta = null) {
  const sseHeaders = {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    'x-accel-buffering': 'no',
    connection: 'keep-alive',
    ...(headers && typeof headers === 'object' ? headers : {}),
  };
  return streamHandlerResult(200, sseHeaders, handler, meta);
}

export function validateBackendResult(result, options = {}) {
  const allowedKinds = new Set(options.allowedKinds || RESULT_KINDS);
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw unsupportedBackendResultError(result, options);
  }

  if (!RESULT_KINDS.has(result.kind) || !allowedKinds.has(result.kind)) {
    throw unsupportedBackendResultError(result, options);
  }

  if (result.kind === 'json') {
    return {
      ...result,
      status: normalizeStatus(result.status, 200),
      body: result.body ?? {},
      headers: result.headers && typeof result.headers === 'object' ? result.headers : {},
    };
  }

  if (result.kind === 'http-response') {
    if (!isResponseLike(result.response)) {
      throw invalidBackendResultError('Backend http-response result requires a Response-like response object', options);
    }
    return result;
  }

  if (result.kind === 'stream-handler') {
    if (typeof result.handler !== 'function') {
      throw invalidBackendResultError('Backend stream-handler result requires a handler function', options);
    }
    return {
      ...result,
      status: normalizeStatus(result.status, 200),
      headers: result.headers && typeof result.headers === 'object' ? result.headers : {},
    };
  }

  throw unsupportedBackendResultError(result, options);
}

export function unsupportedBackendResultError(result, options = {}) {
  const kind = result && typeof result === 'object' ? result.kind : null;
  const operation = options.operation ? ` for ${options.operation}` : '';
  return new AnthropicRequestError(`Backend returned unsupported result kind${operation}: ${kind || 'none'}`, {
    status: 502,
    type: 'api_error',
    code: 'unsupported_backend_result',
    details: [{
      path: 'backend.result.kind',
      code: 'unsupported_backend_result',
      message: `Unsupported backend result kind: ${kind || 'none'}`,
    }],
  });
}

function invalidBackendResultError(message, options = {}) {
  const operation = options.operation ? ` for ${options.operation}` : '';
  return new AnthropicRequestError(`${message}${operation}`, {
    status: 502,
    type: 'api_error',
    code: 'invalid_backend_result',
    details: [{
      path: 'backend.result',
      code: 'invalid_backend_result',
      message,
    }],
  });
}

function normalizeStatus(status, fallback) {
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : fallback;
}

function isResponseLike(value) {
  return !!value
    && typeof value === 'object'
    && typeof value.text === 'function'
    && typeof value.headers === 'object'
    && Number.isInteger(value.status);
}

function compactResult(value) {
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (item != null) out[key] = item;
  }
  return out;
}
