export const ANTHROPIC_ERROR_TYPES = Object.freeze([
  'invalid_request_error',
  'authentication_error',
  'permission_error',
  'not_found_error',
  'rate_limit_error',
  'api_error',
  'overloaded_error',
  'model_error',
]);

export class AnthropicRequestError extends Error {
  constructor(message, {
    type = 'invalid_request_error',
    status = 400,
    param = null,
    code = null,
    details = [],
  } = {}) {
    super(message);
    this.name = 'AnthropicRequestError';
    this.type = type;
    this.status = status;
    this.param = param;
    this.code = code;
    this.details = details;
  }
}

export function anthropicErrorBody(error) {
  const status = Number.isInteger(error?.status) ? error.status : undefined;
  const type = normalizeAnthropicErrorType(error?.type, status, error?.message, error?.code);
  return {
    type: 'error',
    error: {
      type,
      message: error?.message || 'Unknown error',
      ...(error?.param ? { param: error.param } : {}),
      ...(error?.code ? { code: error.code } : {}),
      ...(Array.isArray(error?.details) && error.details.length ? { details: error.details } : {}),
    },
  };
}

export function anthropicErrorFromStatus(status, body = null, fallbackMessage = '') {
  const extracted = extractErrorLike(body);
  const message = extracted.message || fallbackMessage || defaultMessageForStatus(status);
  return new AnthropicRequestError(message, {
    status,
    type: normalizeAnthropicErrorType(extracted.type, status, message, extracted.code),
    param: extracted.param || null,
    code: extracted.code || defaultCodeForStatus(status),
    details: extracted.details || [],
  });
}

export function anthropicErrorFromException(error) {
  if (error instanceof AnthropicRequestError) return error;
  const message = error?.message || 'Upstream request failed';
  if (isTimeoutError(error)) {
    return new AnthropicRequestError(message, {
      status: 504,
      type: 'api_error',
      code: 'upstream_timeout',
    });
  }
  if (isUnavailableError(error)) {
    return new AnthropicRequestError(message, {
      status: 503,
      type: 'api_error',
      code: 'upstream_unavailable',
    });
  }
  return new AnthropicRequestError(message, {
    status: 500,
    type: normalizeAnthropicErrorType(error?.type, error?.status, message, error?.code),
    code: error?.code || 'internal_error',
  });
}

export function normalizeAnthropicErrorType(type, status = undefined, message = '', code = '') {
  const raw = String(type || '').trim();
  if (ANTHROPIC_ERROR_TYPES.includes(raw)) return raw;
  const haystack = `${raw} ${code || ''} ${message || ''}`.toLowerCase();
  if (status === 400 || status === 413 || status === 422 || /invalid|bad_request|body_too_large|unsupported/.test(haystack)) {
    return 'invalid_request_error';
  }
  if (status === 401 || /auth|unauthori[sz]ed|api[_ -]?key|token/.test(haystack)) {
    return 'authentication_error';
  }
  if (status === 403 || /permission|forbidden/.test(haystack)) return 'permission_error';
  if (status === 404 || /not[_ -]?found/.test(haystack)) return 'not_found_error';
  if (status === 429 || /rate|quota|resource_exhausted|too_many/.test(haystack)) return 'rate_limit_error';
  if (status === 529 || /overload|capacity/.test(haystack)) return 'overloaded_error';
  if (/model_error/.test(haystack)) return 'model_error';
  return 'api_error';
}

function extractErrorLike(body) {
  if (!body || typeof body !== 'object') {
    return { message: typeof body === 'string' ? body : '' };
  }
  const source = body.error && typeof body.error === 'object' ? body.error : body;
  return {
    type: source.type || body.type || '',
    message: source.message || source.error || body.message || '',
    param: source.param || null,
    code: source.code || body.code || '',
    details: Array.isArray(source.details) ? source.details : [],
  };
}

function defaultMessageForStatus(status) {
  if (status === 400) return 'Invalid request';
  if (status === 401) return 'Authentication failed';
  if (status === 403) return 'Permission denied';
  if (status === 404) return 'Not found';
  if (status === 429) return 'Rate limit exceeded';
  if (status === 529) return 'Upstream overloaded';
  if (status === 503) return 'Upstream unavailable';
  if (status === 504) return 'Upstream timeout';
  return 'Upstream error';
}

function defaultCodeForStatus(status) {
  if (status === 429) return 'rate_limit_exceeded';
  if (status === 503) return 'upstream_unavailable';
  if (status === 504) return 'upstream_timeout';
  return null;
}

function isTimeoutError(error) {
  const haystack = `${error?.name || ''} ${error?.code || ''} ${error?.message || ''}`.toLowerCase();
  return /abort|timeout|timedout|etimedout/.test(haystack);
}

function isUnavailableError(error) {
  const haystack = `${error?.name || ''} ${error?.code || ''} ${error?.message || ''}`.toLowerCase();
  return /econnrefused|econnreset|enotfound|network|fetch failed|socket|unavailable/.test(haystack);
}
