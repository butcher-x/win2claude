import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  WINDSURF_LOGIN_URLS,
  WindsurfLoginClient,
  interpretConnections,
  parsePostAuthResponse,
} from '../src/backends/windsurf-login.js';

describe('Windsurf email/password login client', () => {
  it('logs in through CheckUserLoginMethod, password/login, and PostAuth', async () => {
    const calls = [];
    const client = new WindsurfLoginClient({
      retryDelaysMs: [0],
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        if (url === WINDSURF_LOGIN_URLS.CHECK_LOGIN_METHOD) {
          return jsonResponse({ userExists: true, hasPassword: true });
        }
        if (url === WINDSURF_LOGIN_URLS.PASSWORD_LOGIN) {
          return jsonResponse({ token: 'auth1.token.value' });
        }
        if (url === WINDSURF_LOGIN_URLS.POST_AUTH_NEW) {
          return bytesResponse(Buffer.from('\x00devin-session-token$abc.def.ghi\x00account-abc123\x00org-456def'));
        }
        throw new Error(`unexpected URL ${url}`);
      },
    });

    const result = await client.login('user@example.com', 'pw');

    assert.equal(result.email, 'user@example.com');
    assert.equal(result.sessionToken, 'devin-session-token$abc.def.ghi');
    assert.equal(result.apiKey, 'devin-session-token$abc.def.ghi');
    assert.equal(result.accountId, 'account-abc123');
    assert.equal(result.primaryOrgId, 'org-456def');
    assert.equal(calls.map(call => call.url).includes(WINDSURF_LOGIN_URLS.CONNECTIONS), false);
    assert.equal(calls.find(call => call.url === WINDSURF_LOGIN_URLS.POST_AUTH_NEW).init.headers['x-devin-auth1-token'], 'auth1.token.value');
  });

  it('falls back to connections when CheckUserLoginMethod returns an empty body', async () => {
    const calls = [];
    const client = new WindsurfLoginClient({
      retryDelaysMs: [0],
      fetchImpl: async (url) => {
        calls.push(url);
        if (url === WINDSURF_LOGIN_URLS.CHECK_LOGIN_METHOD) return jsonResponse({});
        if (url === WINDSURF_LOGIN_URLS.CONNECTIONS) return jsonResponse({ connections: [{ type: 'email', enabled: true }] });
        if (url === WINDSURF_LOGIN_URLS.PASSWORD_LOGIN) return jsonResponse({ token: 'auth1.token.value' });
        if (url === WINDSURF_LOGIN_URLS.POST_AUTH_NEW) return bytesResponse(Buffer.from(JSON.stringify({ sessionToken: 'devin-session-token$session', accountId: 'account-a' })));
        throw new Error(`unexpected URL ${url}`);
      },
    });

    const result = await client.login('user@example.com', 'pw');

    assert.equal(result.sessionToken, 'devin-session-token$session');
    assert.equal(calls.includes(WINDSURF_LOGIN_URLS.CONNECTIONS), true);
  });

  it('normalizes no-password accounts as authentication errors', async () => {
    const client = new WindsurfLoginClient({
      fetchImpl: async (url) => {
        if (url === WINDSURF_LOGIN_URLS.CHECK_LOGIN_METHOD) return jsonResponse({ userExists: true, hasPassword: false });
        throw new Error(`unexpected URL ${url}`);
      },
    });

    await assert.rejects(
      () => client.login('oauth@example.com', 'pw'),
      error => error.status === 401 && error.code === 'windsurf_no_password',
    );
  });

  it('parses both connection response shapes', () => {
    assert.deepEqual(interpretConnections({ connections: [{ type: 'email', enabled: true }] }).hasPassword, true);
    assert.deepEqual(interpretConnections({ auth_method: { method: 'auth1', has_password: false } }).hasPassword, false);
  });

  it('extracts session token from binary-ish PostAuth responses', () => {
    const parsed = parsePostAuthResponse(Buffer.from('\x00devin-session-token$aaa.bbb.ccc\x00account-deadbeef\x00org-cafe'));
    assert.equal(parsed.sessionToken, 'devin-session-token$aaa.bbb.ccc');
    assert.equal(parsed.accountId, 'account-deadbeef');
    assert.equal(parsed.primaryOrgId, 'org-cafe');
  });
});

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function bytesResponse(body, status = 200) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'application/proto' },
  });
}
