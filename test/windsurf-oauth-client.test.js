import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createWindsurfOAuthClient } from '../src/backends/windsurf-oauth-client.js';

function fakeFetch(handler) {
  return async (url, options) => {
    const result = await handler(url, options);
    return {
      ok: (result.status || 200) >= 200 && (result.status || 200) < 300,
      status: result.status || 200,
      async text() { return result.body || ''; },
    };
  };
}

describe('Windsurf OAuth client', () => {
  it('refreshes Firebase tokens and returns idToken/refreshToken', async () => {
    const seen = {};
    const fetchImpl = fakeFetch(async (url, options) => {
      seen.url = url;
      seen.body = options.body;
      return { status: 200, body: JSON.stringify({ id_token: 'new-id', refresh_token: 'new-refresh', expires_in: '3600' }) };
    });
    const client = createWindsurfOAuthClient({ fetchImpl });
    const result = await client.refreshFirebaseToken('current-refresh');
    assert.equal(result.idToken, 'new-id');
    assert.equal(result.refreshToken, 'new-refresh');
    assert.equal(result.expiresIn, 3600);
    assert.match(seen.url, /securetoken\.googleapis\.com/);
    assert.match(seen.body, /grant_type=refresh_token/);
  });

  it('throws on Firebase refresh error response', async () => {
    const fetchImpl = fakeFetch(async () => ({ status: 400, body: JSON.stringify({ error: { message: 'TOKEN_EXPIRED' } }) }));
    const client = createWindsurfOAuthClient({ fetchImpl });
    await assert.rejects(() => client.refreshFirebaseToken('expired'), /TOKEN_EXPIRED/);
  });

  it('registers an idToken with the new Windsurf endpoint and returns apiKey', async () => {
    const calls = [];
    const fetchImpl = fakeFetch(async (url) => {
      calls.push(url);
      if (url.includes('register.windsurf.com')) {
        return { status: 200, body: JSON.stringify({ api_key: 'sk-ws-01-NEW', name: 'Alice', api_server_url: 'https://server.codeium.com' }) };
      }
      return { status: 502, body: '' };
    });
    const client = createWindsurfOAuthClient({ fetchImpl });
    const result = await client.registerWithFirebaseToken('id-token-123');
    assert.equal(result.apiKey, 'sk-ws-01-NEW');
    assert.equal(result.source, 'new');
    assert.equal(calls[0].includes('register.windsurf.com'), true);
  });

  it('falls back to legacy api.codeium.com when new endpoint fails', async () => {
    const fetchImpl = fakeFetch(async (url) => {
      if (url.includes('register.windsurf.com')) return { status: 502, body: '' };
      return { status: 200, body: JSON.stringify({ apiKey: 'sk-ws-01-LEGACY', name: 'Bob' }) };
    });
    const client = createWindsurfOAuthClient({ fetchImpl });
    const result = await client.registerWithFirebaseToken('id-token-123');
    assert.equal(result.apiKey, 'sk-ws-01-LEGACY');
    assert.equal(result.source, 'legacy');
  });

  it('throws an Anthropic-shaped error when both endpoints fail', async () => {
    const fetchImpl = fakeFetch(async () => ({ status: 500, body: 'oops' }));
    const client = createWindsurfOAuthClient({ fetchImpl });
    await assert.rejects(() => client.registerWithFirebaseToken('id'), /RegisterUser failed/);
  });

  it('signInWithPassword returns idToken/refreshToken on success', async () => {
    const fetchImpl = fakeFetch(async () => ({
      status: 200,
      body: JSON.stringify({ idToken: 'id-1', refreshToken: 'r-1', email: 'a@x.com', localId: 'uid-1' }),
    }));
    const client = createWindsurfOAuthClient({ fetchImpl });
    const result = await client.signInWithPassword('a@x.com', 'pw');
    assert.equal(result.idToken, 'id-1');
    assert.equal(result.email, 'a@x.com');
  });

  it('signInWithPassword maps Firebase errors to authentication_error', async () => {
    const fetchImpl = fakeFetch(async () => ({ status: 400, body: JSON.stringify({ error: { message: 'INVALID_PASSWORD' } }) }));
    const client = createWindsurfOAuthClient({ fetchImpl });
    await assert.rejects(() => client.signInWithPassword('a@x.com', 'bad'), error => /INVALID_PASSWORD/.test(error.message) && error.type === 'authentication_error');
  });
});
