export function setCommonHeaders(res, requestId) {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('access-control-allow-headers', 'Content-Type, Authorization, x-api-key, x-dashboard-password, anthropic-version, anthropic-beta, x-request-id');
  res.setHeader('request-id', requestId);
}

export function writeJson(res, status, body, extraHeaders = {}) {
  if (res.headersSent) return;
  for (const [key, value] of Object.entries(extraHeaders)) {
    if (value != null) res.setHeader(key, value);
  }
  res.setHeader('content-type', 'application/json');
  res.setHeader('cache-control', 'no-store');
  res.writeHead(status);
  res.end(JSON.stringify(body));
}

export function copyResponseHeaders(headers) {
  const out = {};
  for (const key of ['anthropic-model', 'cache-control']) {
    const value = headers.get(key);
    if (value) out[key] = value;
  }
  return out;
}

export function copyProxyHeaders(res, headers, overrides = {}) {
  const allowed = ['content-type', 'cache-control', 'anthropic-model'];
  for (const key of allowed) {
    const value = headers.get(key);
    if (value) res.setHeader(key, value);
  }
  for (const [key, value] of Object.entries(overrides)) res.setHeader(key, value);
}

export function copyObjectHeaders(res, headers = {}, overrides = {}) {
  for (const [key, value] of Object.entries(headers || {})) {
    if (value != null) res.setHeader(key.toLowerCase(), value);
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value != null) res.setHeader(key.toLowerCase(), value);
  }
}
