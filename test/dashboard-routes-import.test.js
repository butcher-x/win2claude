import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createProxyServer } from '../src/server.js';
import { createWindsurfConnectPoolBackend } from '../src/backends/windsurf-connect-pool.js';
import { ProxyStore } from '../src/config/proxy-store.js';
import { ModelAccessStore } from '../src/config/model-access.js';
import { RuntimeConfigStore } from '../src/config/runtime-config.js';

async function startServer(backend) {
  const server = createProxyServer({ backend });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { base: `http://127.0.0.1:${port}`, close: () => new Promise(r => server.close(r)) };
}

async function withBackend(fn, overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'win2claude-import-'));
  try {
    const backend = createWindsurfConnectPoolBackend({
      accountStore: false,
      useDefaultStore: false,
      proxyStore: new ProxyStore({ path: join(dir, 'proxy.json'), allowPrivateHosts: true }),
      modelAccessStore: new ModelAccessStore({ path: join(dir, 'model-access.json') }),
      runtimeConfigStore: new RuntimeConfigStore({ path: join(dir, 'runtime-config.json') }),
      loginClient: {
        async login(email) {
          return { email, sessionToken: 'session.test', apiKey: 'session.test', source: 'new' };
        },
      },
      authClient: {
        async probeAccount(account) {
          return {
            account: {
              ...account,
              status: 'active',
              tier: 'Pro',
              capabilities: { models: ['claude-sonnet-4-6'] },
            },
          };
        },
      },
      oauthClient: {
        async registerWithFirebaseToken() {
          return { apiKey: 'sk-ws-01-OAUTH', name: 'Alice', apiServerUrl: '', source: 'new' };
        },
      },
      ...overrides,
    });
    return await fn(backend);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function jsonFetch(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

describe('dashboard import routes', () => {
  it('POST /windsurf-login adds an email/password account', async () => {
    await withBackend(async (backend) => {
      const server = await startServer(backend);
      try {
        const res = await jsonFetch(`${server.base}/dashboard/api/windsurf-login`, {
          method: 'POST',
          body: JSON.stringify({ email: 'alice@example.com', password: 'pw1' }),
        });
        assert.equal(res.status, 200);
        assert.equal(res.json.account.method, 'email_password');
      } finally {
        await server.close();
      }
    });
  });

  it('POST /batch-import handles plain text and aggregates results', async () => {
    await withBackend(async (backend) => {
      const server = await startServer(backend);
      try {
        const res = await jsonFetch(`${server.base}/dashboard/api/batch-import`, {
          method: 'POST',
          body: JSON.stringify({ text: 'alice@example.com pw1\nbob@example.com pw2' }),
        });
        assert.equal(res.status, 200);
        assert.equal(res.json.total, 2);
        assert.equal(res.json.successCount, 2);
      } finally {
        await server.close();
      }
    });
  });

  it('POST /batch-import/stream emits per-account progress before completion', async () => {
    let releaseSecond;
    const secondGate = new Promise(resolve => { releaseSecond = resolve; });
    await withBackend(async (backend) => {
      const server = await startServer(backend);
      try {
        const res = await fetch(`${server.base}/dashboard/api/batch-import/stream`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'alice@example.com pw1\nbob@example.com pw2' }),
        });
        assert.equal(res.status, 200);
        assert.match(res.headers.get('content-type'), /text\/event-stream/);

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        await readUntil(reader, decoder, () => {
          if (buffer.includes('event: batch_start')) return buffer;
          return null;
        }, chunk => { buffer += chunk; });
        const firstItem = await readUntil(reader, decoder, () => {
          if (buffer.includes('alice@example.com')) return buffer;
          return null;
        }, chunk => { buffer += chunk; });
        assert.match(firstItem, /event: batch_item/);
        assert.doesNotMatch(firstItem, /event: batch_done/);

        releaseSecond();
        const fullText = await readAll(reader, decoder, buffer);
        assert.match(fullText, /bob@example\.com/);
        assert.match(fullText, /event: batch_done/);
        assert.match(fullText, /"successCount":2/);
      } finally {
        releaseSecond();
        await server.close();
      }
    }, {
      loginClient: {
        async login(email) {
          if (email === 'bob@example.com') await secondGate;
          return { email, sessionToken: 'session.test', apiKey: 'session.test', source: 'new' };
        },
      },
    });
  });

  it('POST /oauth-login requires idToken', async () => {
    await withBackend(async (backend) => {
      const server = await startServer(backend);
      try {
        const missing = await jsonFetch(`${server.base}/dashboard/api/oauth-login`, {
          method: 'POST',
          body: JSON.stringify({ provider: 'google' }),
        });
        assert.equal(missing.status, 400);
        assert.equal(missing.json.error, 'ERR_IDTOKEN_REQUIRED');

        const ok = await jsonFetch(`${server.base}/dashboard/api/oauth-login`, {
          method: 'POST',
          body: JSON.stringify({ idToken: 'firebase-id', provider: 'google' }),
        });
        assert.equal(ok.status, 200);
        assert.equal(ok.json.account.method, 'oauth');
      } finally {
        await server.close();
      }
    });
  });

  it('GET /accounts/import-local-availability reports loopback only', async () => {
    await withBackend(async (backend) => {
      const server = await startServer(backend);
      try {
        const res = await jsonFetch(`${server.base}/dashboard/api/accounts/import-local-availability`);
        assert.equal(res.status, 200);
        // Connection from 127.0.0.1 should be loopback.
        assert.equal(res.json.available, true);
      } finally {
        await server.close();
      }
    });
  });

  it('GET /accounts/import-local returns 501 when backend has no implementation', async () => {
    await withBackend(async (backend) => {
      const server = await startServer(backend);
      try {
        const res = await jsonFetch(`${server.base}/dashboard/api/accounts/import-local`);
        assert.equal(res.status, 501);
      } finally {
        await server.close();
      }
    });
  });
});

async function readUntil(reader, decoder, predicate, append) {
  for (;;) {
    const current = predicate();
    if (current) return current;
    const { value, done } = await readWithTimeout(reader, 'stream progress');
    assert.equal(done, false, 'stream ended before expected progress event');
    append(decoder.decode(value, { stream: true }));
  }
}

async function readAll(reader, decoder, initial = '') {
  let text = initial;
  for (;;) {
    const { value, done } = await readWithTimeout(reader, 'stream completion');
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text;
}

async function readWithTimeout(reader, label) {
  let timeout;
  try {
    return await Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), 2000);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}
