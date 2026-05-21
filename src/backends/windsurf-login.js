import { AnthropicRequestError } from '../protocol/anthropic/errors.js';

export const WINDSURF_LOGIN_URLS = Object.freeze({
  CHECK_LOGIN_METHOD: 'https://windsurf.com/_backend/exa.seat_management_pb.SeatManagementService/CheckUserLoginMethod',
  CONNECTIONS: 'https://windsurf.com/_devin-auth/connections',
  PASSWORD_LOGIN: 'https://windsurf.com/_devin-auth/password/login',
  POST_AUTH_NEW: 'https://windsurf.com/_backend/exa.seat_management_pb.SeatManagementService/WindsurfPostAuth',
  POST_AUTH_LEGACY: 'https://server.self-serve.windsurf.com/exa.seat_management_pb.SeatManagementService/WindsurfPostAuth',
});

const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_2_1) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const EMAIL_LOCK_THRESHOLD = 3;
const EMAIL_LOCK_DURATION_MS = 15 * 60 * 1000;
const emailFailures = new Map();

export function createWindsurfLoginClient(options = {}) {
  return new WindsurfLoginClient(options);
}

export class WindsurfLoginClient {
  constructor(options = {}) {
    this.fetchImpl = options.fetchImpl || globalThis.fetch?.bind(globalThis);
    this.clock = typeof options.clock === 'function' ? options.clock : () => new Date();
    this.urls = { ...WINDSURF_LOGIN_URLS, ...(options.urls || {}) };
    this.userAgent = options.userAgent || DEFAULT_USER_AGENT;
    this.retryDelaysMs = Array.isArray(options.retryDelaysMs) ? options.retryDelaysMs : [0, 2000, 5000];
  }

  async login(email, password) {
    const normalizedEmail = String(email || '').trim();
    if (!normalizedEmail || !password) {
      throw new AnthropicRequestError('Provide email and password', {
        status: 400,
        type: 'invalid_request_error',
        code: 'missing_credentials',
      });
    }
    const lockedMs = checkEmailLocked(normalizedEmail, this.clock());
    if (lockedMs != null) {
      throw new AnthropicRequestError(`Email is temporarily locked after repeated failed Windsurf logins. Retry in ${Math.ceil(lockedMs / 60000)} minute(s).`, {
        status: 429,
        type: 'rate_limit_error',
        code: 'windsurf_email_locked',
      });
    }

    const fingerprint = this.fingerprint();
    let connection = await this.fetchCheckUserLoginMethod(normalizedEmail, fingerprint);
    if (!connection || connection.method === null) {
      let rawConnections = null;
      try {
        rawConnections = await this.fetchAuthConnections(normalizedEmail, fingerprint);
      } catch {
        rawConnections = null;
      }
      connection = interpretConnections(rawConnections);
    }

    if (connection.method === 'auth1') {
      if (!connection.hasPassword) {
        recordEmailFailure(normalizedEmail, this.clock());
        throw new AnthropicRequestError('No password set. Please log in with Google or GitHub.', {
          status: 401,
          type: 'authentication_error',
          code: 'windsurf_no_password',
        });
      }
      try {
        const result = await this.loginViaAuth1(normalizedEmail, password, fingerprint);
        recordEmailSuccess(normalizedEmail);
        return result;
      } catch (error) {
        if (isAuthFailure(error)) recordEmailFailure(normalizedEmail, this.clock());
        throw normalizeLoginError(error);
      }
    }

    throw new AnthropicRequestError('Windsurf account does not support email/password login', {
      status: 401,
      type: 'authentication_error',
      code: 'windsurf_email_login_unavailable',
    });
  }

  async fetchCheckUserLoginMethod(email, fingerprint) {
    const response = await this.postJson(this.urls.CHECK_LOGIN_METHOD, { email }, fingerprint, {
      'connect-protocol-version': '1',
    }, { retry: false });
    if (response.status !== 200 || !response.data || typeof response.data !== 'object') return null;
    const hasUserField = Object.prototype.hasOwnProperty.call(response.data, 'userExists');
    const hasPasswordField = Object.prototype.hasOwnProperty.call(response.data, 'hasPassword');
    if (!hasUserField && !hasPasswordField) return null;
    if (response.data.userExists === false) return { method: null, hasPassword: false, raw: response.data };
    return { method: 'auth1', hasPassword: !!response.data.hasPassword, raw: response.data };
  }

  async fetchAuthConnections(email, fingerprint) {
    const response = await this.postJson(this.urls.CONNECTIONS, { product: 'windsurf', email }, fingerprint, {}, { retry: true });
    if (response.status >= 400) {
      throw new AnthropicRequestError(response.data?.detail || `Windsurf connections returned HTTP ${response.status}`, {
        status: response.status,
        type: response.status === 401 || response.status === 403 ? 'authentication_error' : 'api_error',
        code: 'windsurf_connections_failed',
      });
    }
    return response.data || {};
  }

  async loginViaAuth1(email, password, fingerprint) {
    const login = await this.postJson(this.urls.PASSWORD_LOGIN, { email, password }, fingerprint, {}, { retry: true });
    const detail = authDetail(login.data);
    if (login.status >= 400 || detail) {
      throw friendlyAuthError(detail || `Windsurf password login returned HTTP ${login.status}`, login.status);
    }
    const auth1Token = login.data?.token;
    if (!auth1Token) {
      throw new AnthropicRequestError('Windsurf password login returned no Auth1 token', {
        status: 502,
        type: 'api_error',
        code: 'windsurf_auth1_token_missing',
      });
    }

    const postAuth = await this.postAuthDualPath(auth1Token, fingerprint);
    const sessionToken = postAuth.data?.sessionToken;
    if (postAuth.status >= 400 || !sessionToken) {
      throw new AnthropicRequestError(`Windsurf PostAuth failed: ${JSON.stringify(postAuth.data || {}).slice(0, 200)}`, {
        status: postAuth.status >= 400 ? postAuth.status : 502,
        type: postAuth.status === 401 || postAuth.status === 403 ? 'authentication_error' : 'api_error',
        code: 'windsurf_postauth_failed',
      });
    }

    return {
      email,
      name: email,
      apiKey: sessionToken,
      sessionToken,
      auth1Token,
      accountId: postAuth.data.accountId || null,
      primaryOrgId: postAuth.data.primaryOrgId || null,
      source: postAuth.source,
    };
  }

  async postAuthDualPath(auth1Token, fingerprint) {
    let lastError = null;
    for (const [source, url] of [['new', this.urls.POST_AUTH_NEW], ['legacy', this.urls.POST_AUTH_LEGACY]]) {
      try {
        const response = await this.request(url, {
          method: 'POST',
          headers: {
            ...fingerprint,
            'content-type': 'application/proto',
            'content-length': '0',
            'connect-protocol-version': '1',
            'x-devin-auth1-token': auth1Token,
            referer: 'https://windsurf.com/account/login',
          },
          body: Buffer.alloc(0),
          raw: true,
        });
        const data = parsePostAuthResponse(response.raw);
        if (response.status >= 200 && response.status < 300 && data.sessionToken) {
          return { status: response.status, data, source };
        }
        if (response.status >= 400 && response.status < 500) {
          return { status: response.status, data, source };
        }
        lastError = new Error(`PostAuth ${source} HTTP ${response.status}`);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError || new Error('Windsurf PostAuth failed');
  }

  async postJson(url, body, fingerprint, extraHeaders = {}, options = {}) {
    const text = JSON.stringify(body);
    return this.request(url, {
      method: 'POST',
      headers: {
        ...fingerprint,
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(text)),
        ...extraHeaders,
      },
      body: text,
      raw: false,
      retry: !!options.retry,
    });
  }

  async request(url, options = {}) {
    if (typeof this.fetchImpl !== 'function') throw new Error('fetch is not available for Windsurf login');
    const delays = options.retry ? this.retryDelaysMs : [0];
    let lastError = null;
    for (let i = 0; i < delays.length; i++) {
      if (delays[i]) await delay(delays[i]);
      try {
        const response = await this.fetchImpl(url, {
          method: options.method || 'POST',
          headers: options.headers || {},
          body: options.body,
        });
        const raw = Buffer.from(await response.arrayBuffer());
        if (response.status >= 500 && options.retry && i < delays.length - 1) {
          lastError = new Error(`Windsurf upstream HTTP ${response.status}`);
          continue;
        }
        if (options.raw) return { status: response.status, raw, headers: response.headers };
        return { status: response.status, data: parseJson(raw), raw: raw.toString('utf8'), headers: response.headers };
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError || new Error('Windsurf request failed');
  }

  fingerprint() {
    return {
      'user-agent': this.userAgent,
      accept: 'application/json, text/plain, */*',
      'accept-language': 'en-US,en;q=0.9',
      'accept-encoding': 'identity',
      origin: 'https://windsurf.com',
      referer: 'https://windsurf.com/',
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'cross-site',
    };
  }
}

export function interpretConnections(data) {
  if (data && Array.isArray(data.connections)) {
    const email = data.connections.find(item => item && item.type === 'email');
    return { method: 'auth1', hasPassword: !!(email && email.enabled), raw: data };
  }
  if (data && data.auth_method) {
    return {
      method: data.auth_method.method || null,
      hasPassword: data.auth_method.has_password !== false,
      raw: data,
    };
  }
  return { method: null, hasPassword: false, raw: data || {} };
}

export function parsePostAuthResponse(payload) {
  const raw = Buffer.isBuffer(payload) ? payload.toString('utf8') : String(payload || '');
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {}
  const sessionToken = raw.match(/devin-session-token\$[A-Za-z0-9._-]+/)?.[0] || null;
  const accountId = raw.match(/account-[a-f0-9]+/)?.[0] || null;
  const primaryOrgId = raw.match(/org-[a-f0-9]+/)?.[0] || null;
  if (sessionToken) return { sessionToken, accountId, primaryOrgId };
  return { error: raw.slice(0, 200) || 'empty response' };
}

function authDetail(data) {
  const detail = data?.detail;
  if (Array.isArray(detail)) return detail.map(item => item?.msg || item?.type || JSON.stringify(item)).join('; ');
  return typeof detail === 'string' ? detail : '';
}

function friendlyAuthError(detail, status = 401) {
  const normalized = String(detail || '').trim();
  const codeMap = {
    EMAIL_NOT_FOUND: 'windsurf_email_not_found',
    INVALID_PASSWORD: 'windsurf_invalid_password',
    INVALID_LOGIN_CREDENTIALS: 'windsurf_invalid_credentials',
    'Invalid email or password': 'windsurf_invalid_credentials',
    'No password set. Please log in with Google or GitHub.': 'windsurf_no_password',
    'No password set': 'windsurf_no_password',
    USER_DISABLED: 'windsurf_user_disabled',
    TOO_MANY_ATTEMPTS_TRY_LATER: 'windsurf_too_many_attempts',
    INVALID_EMAIL: 'windsurf_invalid_email',
  };
  const error = new AnthropicRequestError(normalized || 'Windsurf login failed', {
    status: status >= 400 && status < 500 ? status : 401,
    type: 'authentication_error',
    code: codeMap[normalized] || 'windsurf_login_failed',
  });
  error.isAuthFail = true;
  return error;
}

function normalizeLoginError(error) {
  if (error instanceof AnthropicRequestError) return error;
  return new AnthropicRequestError(error?.message || 'Windsurf login failed', {
    status: 502,
    type: 'api_error',
    code: 'windsurf_login_failed',
  });
}

function isAuthFailure(error) {
  if (error instanceof AnthropicRequestError) return error.type === 'authentication_error' || error.status === 401 || error.status === 403;
  return /LOGIN|AUTH|EMAIL|PASSWORD|CREDENTIAL/i.test(error?.message || '');
}

function checkEmailLocked(email, now = new Date()) {
  const entry = emailFailures.get(email.toLowerCase());
  if (!entry) return null;
  const ms = entry.lockedUntil - now.getTime();
  if (ms > 0) return ms;
  emailFailures.delete(email.toLowerCase());
  return null;
}

function recordEmailFailure(email, now = new Date()) {
  const key = email.toLowerCase();
  const entry = emailFailures.get(key) || { count: 0, lockedUntil: 0 };
  entry.count += 1;
  if (entry.count >= EMAIL_LOCK_THRESHOLD) {
    entry.count = 0;
    entry.lockedUntil = now.getTime() + EMAIL_LOCK_DURATION_MS;
  }
  emailFailures.set(key, entry);
}

function recordEmailSuccess(email) {
  emailFailures.delete(email.toLowerCase());
}

function parseJson(raw) {
  const text = Buffer.from(raw || []).toString('utf8');
  if (!text) return {};
  try { return JSON.parse(text); } catch { return { error: text.slice(0, 200) }; }
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
