import { AnthropicRequestError } from '../protocol/anthropic/errors.js';

const FIREBASE_API_KEY = 'AIzaSyDsOl-1XpT5err0Tcnx8FFod1H8gVGIycY';
const FIREBASE_AUTH_URL = `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${FIREBASE_API_KEY}`;
const FIREBASE_REFRESH_URL = `https://securetoken.googleapis.com/v1/token?key=${FIREBASE_API_KEY}`;
const REGISTER_NEW_URL = 'https://register.windsurf.com/exa.seat_management_pb.SeatManagementService/RegisterUser';
const REGISTER_LEGACY_URL = 'https://api.codeium.com/register_user/';

const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_2_1) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

export function createWindsurfOAuthClient(options = {}) {
  return new WindsurfOAuthClient(options);
}

export class WindsurfOAuthClient {
  constructor(options = {}) {
    this.fetchImpl = options.fetchImpl || globalThis.fetch?.bind(globalThis);
    this.userAgent = options.userAgent || DEFAULT_USER_AGENT;
    this.urls = {
      firebaseAuth: options.firebaseAuthUrl || FIREBASE_AUTH_URL,
      firebaseRefresh: options.firebaseRefreshUrl || FIREBASE_REFRESH_URL,
      registerNew: options.registerNewUrl || REGISTER_NEW_URL,
      registerLegacy: options.registerLegacyUrl || REGISTER_LEGACY_URL,
    };
  }

  /**
   * Refresh a Firebase ID token using the stored refresh token.
   *
   * @returns {Promise<{ idToken: string, refreshToken: string, expiresIn: number }>}
   */
  async refreshFirebaseToken(refreshToken) {
    if (!refreshToken || typeof refreshToken !== 'string') {
      throw oauthError('refresh token required', 401, 'firebase_refresh_missing');
    }
    const body = `grant_type=refresh_token&refresh_token=${encodeURIComponent(refreshToken)}`;
    const response = await this._fetch(this.urls.firebaseRefresh, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': this.userAgent,
        accept: 'application/json',
        origin: 'https://windsurf.com',
        referer: 'https://windsurf.com/',
      },
      body,
    });
    const data = await safeJson(response);
    if (data?.error) {
      throw oauthError(`Firebase refresh failed: ${data.error.message || data.error.code || 'unknown'}`, 401, 'firebase_refresh_failed');
    }
    const idToken = data?.id_token || data?.idToken;
    if (!idToken) throw oauthError('Firebase refresh missing idToken', 502, 'firebase_refresh_invalid');
    return {
      idToken,
      refreshToken: data?.refresh_token || data?.refreshToken || refreshToken,
      expiresIn: Number(data?.expires_in || data?.expiresIn || 3600),
    };
  }

  /**
   * Exchange a Firebase idToken for a Windsurf API key via RegisterUser.
   *
   * @returns {Promise<{ apiKey: string, name: string, apiServerUrl: string, source: 'new'|'legacy' }>}
   */
  async registerWithFirebaseToken(idToken) {
    if (!idToken || typeof idToken !== 'string') {
      throw oauthError('Firebase idToken required', 400, 'firebase_token_missing');
    }
    const body = JSON.stringify({ firebase_id_token: idToken });
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json',
      'connect-protocol-version': '1',
      'user-agent': this.userAgent,
    };
    const errors = [];
    for (const [url, source] of [[this.urls.registerNew, 'new'], [this.urls.registerLegacy, 'legacy']]) {
      try {
        const response = await this._fetch(url, { method: 'POST', headers, body });
        const data = await safeJson(response);
        if (response.ok) {
          const apiKey = data?.api_key || data?.apiKey;
          const name = data?.name || '';
          const apiServerUrl = data?.api_server_url || data?.apiServerUrl || '';
          if (apiKey) return { apiKey, name, apiServerUrl, source };
        }
        errors.push(`${source}=HTTP ${response.status}`);
      } catch (error) {
        errors.push(`${source}=${error.message}`);
      }
    }
    throw oauthError(`RegisterUser failed: ${errors.join(' | ')}`, 502, 'register_user_failed');
  }

  /**
   * Sign in with Firebase via email/password — used as a fallback for
   * accounts that have a Firebase password set but no Auth1 password.
   * Returns { idToken, refreshToken, email, localId }.
   */
  async signInWithPassword(email, password) {
    if (!email || !password) {
      throw oauthError('email and password required', 400, 'firebase_signin_missing');
    }
    const response = await this._fetch(this.urls.firebaseAuth, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': this.userAgent,
        origin: 'https://windsurf.com',
        referer: 'https://windsurf.com/',
      },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    });
    const data = await safeJson(response);
    if (!response.ok || data?.error) {
      const message = data?.error?.message || `HTTP ${response.status}`;
      throw oauthError(`Firebase signIn failed: ${message}`, 401, 'firebase_signin_failed');
    }
    return {
      idToken: data.idToken,
      refreshToken: data.refreshToken,
      email: data.email || email,
      localId: data.localId || null,
    };
  }

  async _fetch(url, options) {
    if (typeof this.fetchImpl !== 'function') {
      throw oauthError('fetch is not available for OAuth client', 500, 'oauth_no_fetch');
    }
    return this.fetchImpl(url, options);
  }
}

async function safeJson(response) {
  try {
    const text = await response.text();
    if (!text) return null;
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function oauthError(message, status, code) {
  return new AnthropicRequestError(message, {
    type: status === 401 ? 'authentication_error' : 'api_error',
    status,
    code,
  });
}
