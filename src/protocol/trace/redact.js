const SENSITIVE_KEY_RE = /authorization|cookie|api[-_]?key|access[-_]?token|refresh[-_]?token|session|jwt|password/i;
const RAW_JWT_RE = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const DEVIN_TOKEN_RE = /devin-session-token\$[A-Za-z0-9._-]+/g;

export function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      out[key] = SENSITIVE_KEY_RE.test(key) ? '[REDACTED]' : redact(child);
    }
    return out;
  }
  if (typeof value === 'string') {
    return value
      .replace(DEVIN_TOKEN_RE, 'devin-session-token$<jwt>')
      .replace(RAW_JWT_RE, '<jwt>');
  }
  return value;
}

export function containsUnredactedSecret(text) {
  return /Authorization:\s*Bearer\s+\S+/i.test(text)
    || /Bearer\s+eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.test(text)
    || /devin-session-token\$(?!<jwt>)[A-Za-z0-9._-]+/.test(text)
    || /\b(refresh_token|access_token|api_key)\b\s*[:=]\s*["']?[^"'\s]+/i.test(text);
}
