import { jsonResult } from './result.js';
import { AnthropicRequestError, anthropicErrorBody } from '../protocol/anthropic/errors.js';
import { responseMetadata, serializeError } from './windsurf-trace-writer.js';

export function failureSummary(failure = {}) {
  return {
    kind: failure.kind || null,
    class: failure.class || failure.failureClass || null,
    error: failure.error ? serializeError(failure.error) : null,
    response: failure.response ? responseMetadata(failure.response) : null,
    trace: failure.meta?.trace || null,
  };
}

export function accountFailureResult(failure = null, context = {}) {
  if (failure?.kind === 'auth') return authProbeError(failure.error);
  if (failure?.class === 'rate_limit' && context.accounts?.length) return accountUnavailable(context);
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
  const root = unavailableRootCause(context.accounts || [], context);
  const body = {
    error: {
      type: root.type,
      code: root.code,
      message: root.message,
      ...(root.retry_after_ms != null ? { retry_after_ms: root.retry_after_ms } : {}),
      ...(context.fallbackModel ? { fallback_model: context.fallbackModel } : {}),
      ...(root.account_pool_reason ? { account_pool_reason: root.account_pool_reason } : {}),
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
  const haystack = `${error.type || ''} ${error.code || ''} ${error.message || ''}`.toLowerCase();
  if (isPolicyBlockSignal(haystack)) return false;
  if (error.status === 401 || error.status === 403 || error.status === 429) return true;
  if (error.status >= 500) return true;
  return error.code === 'permission_denied' || error.code === 'internal' || error.code === 'windsurf_upstream_error';
}

export function isRateLimitError(error) {
  if (!(error instanceof AnthropicRequestError)) return false;
  return error.status === 429 || error.type === 'rate_limit_error' || /rate limit|quota/i.test(error.message || '');
}

export function classifyWindsurfFailure(errorOrResponse) {
  if (!errorOrResponse) return { class: 'unknown', retryable: false, switchAccount: false };
  if (typeof errorOrResponse.status === 'number' && typeof errorOrResponse.ok === 'boolean') {
    return classifyStatus(errorOrResponse.status, errorOrResponse.statusText);
  }
  const error = errorOrResponse;
  const message = String(error.message || error.statusText || '');
  const haystack = `${error.type || ''} ${error.code || ''} ${message}`.toLowerCase();
  if (error.status === 429 || error.type === 'rate_limit_error' || /rate limit|quota|resource exhausted|too many/.test(haystack)) {
    return { class: 'rate_limit', retryable: true, switchAccount: true };
  }
  if (isPolicyBlockSignal(haystack)) {
    return { class: 'policy_blocked', retryable: false, switchAccount: false };
  }
  if (error.status === 401 || error.type === 'authentication_error' || /token expired|unauthorized|authentication/.test(haystack)) {
    return { class: 'auth_error', retryable: true, switchAccount: true };
  }
  if (/model.*(not available|unavailable|disabled|no access)|unsupported_model|model_not_available/.test(haystack)) {
    return { class: 'model_not_available', retryable: true, switchAccount: true };
  }
  if (/ban|banned|suspended/.test(haystack)) {
    return { class: 'ban_signal', retryable: true, switchAccount: true };
  }
  if (error.status >= 500 || /internal|timeout|temporar|upstream|transport|fetch|network|econnreset|socket/.test(haystack)) {
    return { class: 'upstream_transient', retryable: true, switchAccount: true };
  }
  return { class: 'unknown', retryable: isRetryableWindsurfError(error), switchAccount: isRetryableWindsurfError(error) };
}

export async function classifyWindsurfHttpResponse(response) {
  if (!response) return { class: 'unknown', retryable: false, switchAccount: false };
  const body = await responseText(response);
  return classifyStatus(response.status, `${response.statusText || ''} ${body || ''}`);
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
  const policyBlocked = meta?.failure_class === 'policy_blocked';
  const type = policyBlocked
    ? 'permission_error'
    : (response.status === 429
    ? 'rate_limit_error'
    : (response.status === 401 ? 'authentication_error' : (response.status === 403 ? 'permission_error' : 'api_error')));
  const code = policyBlocked
    ? 'policy_blocked'
    : (response.status === 429
    ? 'rate_limit_exceeded'
    : (response.status === 401 || response.status === 403 ? 'windsurf_auth_error' : 'windsurf_upstream_error'));
  return jsonResult(response.status, {
    error: {
      type,
      code,
      message: response.statusText || `Windsurf upstream returned HTTP ${response.status}`,
      ...(meta?.retry_after_ms != null ? { retry_after_ms: meta.retry_after_ms } : {}),
      ...(meta?.fallback_model ? { fallback_model: meta.fallback_model } : {}),
      ...(meta?.account_pool_reason ? { account_pool_reason: meta.account_pool_reason } : {}),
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

function unavailableRootCause(accounts = [], context = {}) {
  const details = (accounts || []).map(account => accountUnavailableDetail(account, context)).filter(Boolean);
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
  const allRateLimited = details.every(detail => detail.error_type === 'rate_limited' || detail.status === 'cooldown' || detail.status === 'rate_limited' || detail.model_cooldown_until);
  if (allRateLimited) {
    return {
      status: 429,
      type: 'rate_limit_error',
      code: last?.upstream_code || 'windsurf_accounts_rate_limited',
      message: last?.message || 'Windsurf accounts are rate limited',
      retry_after_ms: retryAfterFromDetails(details),
      account_pool_reason: context.modelUid ? 'model_rate_limited' : 'account_rate_limited',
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

function accountUnavailableDetail(account = {}, context = {}) {
  if (!account) return null;
  const lastError = account.lastError && typeof account.lastError === 'object' ? account.lastError : {};
  const modelCooldownUntil = context.modelUid && account.modelCooldowns
    ? account.modelCooldowns[context.modelUid] || null
    : null;
  return {
    account_id: account.id || null,
    status: account.status || null,
    cooldown_until: account.cooldownUntil || null,
    model_cooldown_until: modelCooldownUntil,
    error_type: lastError.type || (modelCooldownUntil ? 'rate_limited' : null),
    message: lastError.message || null,
    at: lastError.at || null,
    ...(Number.isInteger(lastError.status) ? { upstream_status: lastError.status } : {}),
    ...(lastError.code ? { upstream_code: lastError.code } : {}),
  };
}

function classifyStatus(status, message = '') {
  if (status === 429) return { class: 'rate_limit', retryable: true, switchAccount: true };
  const haystack = String(message || '').toLowerCase();
  if (isPolicyBlockSignal(haystack)) return { class: 'policy_blocked', retryable: false, switchAccount: false };
  if (/ban|banned|suspended/.test(haystack)) return { class: 'ban_signal', retryable: true, switchAccount: true };
  if (status === 401 || status === 403) return { class: 'auth_error', retryable: true, switchAccount: true };
  if (status >= 500) return { class: 'upstream_transient', retryable: true, switchAccount: true };
  return { class: 'unknown', retryable: false, switchAccount: false };
}

async function responseText(response) {
  if (!response || typeof response.clone !== 'function') return '';
  try {
    return (await response.clone().text()).slice(0, 8192);
  } catch {
    return '';
  }
}

function isPolicyBlockSignal(haystack = '') {
  return /policy|safety|moderation|blocked by|content filter|content policy/.test(String(haystack || '').toLowerCase());
}

function retryAfterFromDetails(details = []) {
  const future = details
    .map(detail => detail.model_cooldown_until || detail.cooldown_until)
    .filter(Boolean)
    .map(value => Date.parse(value))
    .filter(Number.isFinite)
    .sort((a, b) => a - b)[0];
  if (!future) return null;
  return Math.max(0, future - Date.now());
}

function latestAccountError(details = []) {
  const withTime = details.filter(detail => detail.at && Number.isFinite(Date.parse(detail.at)));
  if (withTime.length) {
    return withTime.sort((left, right) => Date.parse(right.at) - Date.parse(left.at))[0];
  }
  return details.find(detail => detail.message) || details[0] || null;
}
