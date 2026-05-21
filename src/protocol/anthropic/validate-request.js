import { AnthropicRequestError } from './errors.js';

export const SUPPORTED_ANTHROPIC_VERSIONS = Object.freeze([
  '2023-06-01',
]);

export function normalizeAnthropicHeaders(headers = {}) {
  const lower = {};
  for (const [key, value] of Object.entries(headers || {})) {
    lower[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  const authHeader = lower.authorization || '';
  const xApiKey = lower['x-api-key'] || '';
  const authSource = xApiKey ? 'x-api-key' : authHeader ? 'authorization' : 'none';
  return {
    anthropic_version: lower['anthropic-version'] || null,
    anthropic_beta: lower['anthropic-beta'] || null,
    auth_source: authSource,
    has_auth: authSource !== 'none',
  };
}

export function validateAnthropicHeaders(headers = {}, options = {}) {
  const normalized = normalizeAnthropicHeaders(headers);
  const errors = [];
  const requireAuth = options.requireAuth ?? true;
  const requireVersion = options.requireVersion ?? true;

  if (requireVersion && !normalized.anthropic_version) {
    errors.push({
      path: 'headers.anthropic-version',
      code: 'missing_anthropic_version',
      message: 'Missing required header: anthropic-version',
    });
  } else if (
    normalized.anthropic_version &&
    !SUPPORTED_ANTHROPIC_VERSIONS.includes(normalized.anthropic_version)
  ) {
    errors.push({
      path: 'headers.anthropic-version',
      code: 'unsupported_anthropic_version',
      message: `Unsupported anthropic-version: ${normalized.anthropic_version}`,
    });
  }

  if (requireAuth && !normalized.has_auth) {
    errors.push({
      path: 'headers.authorization',
      code: 'missing_auth',
      message: 'Missing Anthropic auth header: authorization or x-api-key',
    });
  }

  if (normalized.anthropic_beta && typeof normalized.anthropic_beta !== 'string') {
    errors.push({
      path: 'headers.anthropic-beta',
      code: 'invalid_anthropic_beta',
      message: 'anthropic-beta must be a string header',
    });
  }

  return {
    ok: errors.length === 0,
    errors,
    headers: normalized,
  };
}

export function assertValidAnthropicHeaders(headers = {}, options = {}) {
  const validation = validateAnthropicHeaders(headers, options);
  if (!validation.ok) {
    throw new AnthropicRequestError(validation.errors[0].message, {
      param: validation.errors[0].path,
      code: validation.errors[0].code,
      details: validation.errors,
    });
  }
  return validation;
}
