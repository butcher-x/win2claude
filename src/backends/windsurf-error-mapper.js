import { jsonResult } from './result.js';
import { AnthropicRequestError, anthropicErrorBody } from '../protocol/anthropic/errors.js';
import { responseMetadata, serializeError } from './windsurf-trace-writer.js';

export function failureSummary(failure = {}) {
  return {
    kind: failure.kind || null,
    error: failure.error ? serializeError(failure.error) : null,
    response: failure.response ? responseMetadata(failure.response) : null,
    trace: failure.meta?.trace || null,
  };
}

export function accountFailureResult(failure = null, context = {}) {
  if (failure?.kind === 'auth') return authProbeError(failure.error);
  if (failure?.kind === 'http' && failure.response) return upstreamHttpError(failure.response, failure.meta);
  if (failure?.kind === 'connect_error' && failure.error) {
    if (failure.error instanceof AnthropicRequestError) return jsonError(failure.error, failure.meta);
    return invalidUpstreamResponse(failure.error.message || 'Failed to parse Windsurf Connect response', failure.meta);
  }
  if (failure?.error instanceof AnthropicRequestError) return jsonError(failure.error, failure.meta);
  if (failure?.error) {
    return jsonResult(503, {
      error: {
        type: 'api_error',
        code: failure.error.code || 'upstream_unavailable',
        message: failure.error.message || 'Windsurf upstream unavailable',
      },
    }, { 'content-type': 'application/json' }, failure.meta);
  }
  return accountUnavailable(context);
}

export function accountUnavailable(context = {}) {
  const root = unavailableRootCause(context.accounts || []);
  const body = {
    error: {
      type: root.type,
      code: root.code,
      message: root.message,
      ...(root.details.length ? { details: root.details } : {}),
    },
  };
  return jsonResult(root.status, body, { 'content-type': 'application/json' }, context.previousFailures?.length
    ? { previous_failures: context.previousFailures }
    : null);
}

export function isRetryableAccountFailureStatus(status) {
  return status === 401 || status === 403 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

export function isRetryableWindsurfError(error) {
  if (!(error instanceof AnthropicRequestError)) return true;
  if (error.status === 401 || error.status === 403 || error.status === 429) return true;
  if (error.status >= 500) return true;
  return error.code === 'permission_denied' || error.code === 'internal' || error.code === 'windsurf_upstream_error';
}

export function isRateLimitError(error) {
  if (!(error instanceof AnthropicRequestError)) return false;
  return error.status === 429 || error.type === 'rate_limit_error' || /rate limit|quota/i.test(error.message || '');
}

export function jsonError(error, meta = null) {
  return jsonResult(error.status || 500, anthropicErrorBody(error), { 'content-type': 'application/json' }, meta);
}

export function invalidUpstreamResponse(message, meta = null) {
  return jsonResult(502, {
    error: {
      type: 'api_error',
      code: 'invalid_upstream_response',
      message,
    },
  }, { 'content-type': 'application/json' }, meta);
}

export function upstreamHttpError(response, meta = null) {
  const type = response.status === 429
    ? 'rate_limit_error'
    : (response.status === 401 ? 'authentication_error' : (response.status === 403 ? 'permission_error' : 'api_error'));
  const code = response.status === 429
    ? 'rate_limit_exceeded'
    : (response.status === 401 || response.status === 403 ? 'windsurf_auth_error' : 'windsurf_upstream_error');
  return jsonResult(response.status, {
    error: {
      type,
      code,
      message: response.statusText || `Windsurf upstream returned HTTP ${response.status}`,
    },
  }, { 'content-type': 'application/json' }, meta);
}

export function authProbeError(error) {
  const normalized = error instanceof AnthropicRequestError
    ? error
    : new AnthropicRequestError(error?.message || 'Windsurf account probe failed', {
      status: 401,
      type: 'authentication_error',
      code: 'windsurf_auth_error',
    });
  return jsonResult(normalized.status || 401, {
    error: {
      type: normalized.type || 'authentication_error',
      code: normalized.code || 'windsurf_auth_error',
      message: normalized.message,
    },
  }, { 'content-type': 'application/json' });
}

function unavailableRootCause(accounts = []) {
  const details = (accounts || []).map(accountUnavailableDetail).filter(Boolean);
  if (!details.length) {
    return {
      status: 503,
      type: 'api_error',
      code: 'windsurf_account_unavailable',
      message: 'No active Windsurf account is available. No Windsurf accounts are configured.',
      details: [],
    };
  }

  const last = latestAccountError(details);
  const allRateLimited = details.every(detail => detail.error_type === 'rate_limited' || detail.status === 'cooldown' || detail.status === 'rate_limited');
  if (allRateLimited) {
    return {
      status: 429,
      type: 'rate_limit_error',
      code: last?.upstream_code || 'windsurf_accounts_rate_limited',
      message: last?.message || 'Windsurf accounts are rate limited',
      details,
    };
  }

  const allAuthFailed = details.every(detail => detail.error_type === 'auth_error' || detail.status === 'auth_error');
  if (allAuthFailed) {
    return {
      status: 401,
      type: 'authentication_error',
      code: last?.upstream_code || 'windsurf_accounts_auth_error',
      message: last?.message || 'Windsurf account authentication failed',
      details,
    };
  }

  return {
    status: 503,
    type: 'api_error',
    code: 'windsurf_account_unavailable',
    message: last?.message || 'No active Windsurf account is available',
    details,
  };
}

function accountUnavailableDetail(account = {}) {
  if (!account) return null;
  const lastError = account.lastError && typeof account.lastError === 'object' ? account.lastError : {};
  return {
    account_id: account.id || null,
    status: account.status || null,
    cooldown_until: account.cooldownUntil || null,
    error_type: lastError.type || null,
    message: lastError.message || null,
    at: lastError.at || null,
    ...(Number.isInteger(lastError.status) ? { upstream_status: lastError.status } : {}),
    ...(lastError.code ? { upstream_code: lastError.code } : {}),
  };
}

function latestAccountError(details = []) {
  const withTime = details.filter(detail => detail.at && Number.isFinite(Date.parse(detail.at)));
  if (withTime.length) {
    return withTime.sort((left, right) => Date.parse(right.at) - Date.parse(left.at))[0];
  }
  return details.find(detail => detail.message) || details[0] || null;
}
