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

async function jsonFetch(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

async function withConfigStores(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'win2claude-config-'));
  const stores = {
    proxyStore: new ProxyStore({ path: join(dir, 'proxy.json'), allowPrivateHosts: true }),
    modelAccessStore: new ModelAccessStore({ path: join(dir, 'model-access.json') }),
    runtimeConfigStore: new RuntimeConfigStore({ path: join(dir, 'runtime-config.json') }),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
  try {
    return await fn(stores);
  } finally {
    await stores.cleanup();
  }
}

describe('dashboard config routes', () => {
  it('persists global proxy via PUT and returns masked GET', async () => {
    await withConfigStores(async ({ proxyStore, modelAccessStore, runtimeConfigStore }) => {
      const backend = createWindsurfConnectPoolBackend({
        accountStore: false, useDefaultStore: false, proxyStore, modelAccessStore, runtimeConfigStore,
        loginClient: { async login() { throw new Error('not used'); } },
        authClient: { async probeAccount() { throw new Error('not used'); } },
      });
      const server = await startServer(backend);
      try {
        const put = await jsonFetch(`${server.base}/dashboard/api/proxy/global`, {
          method: 'PUT',
          body: JSON.stringify({ type: 'http', host: 'proxy.example.com', port: 8080, password: 'secret' }),
        });
        assert.equal(put.status, 200);
        assert.equal(put.json.config.global.host, 'proxy.example.com');
        assert.equal(put.json.config.global.hasPassword, true);
        assert.equal(JSON.stringify(put.json).includes('secret'), false);

        const get = await jsonFetch(`${server.base}/dashboard/api/proxy`);
        assert.equal(get.json.global.host, 'proxy.example.com');
      } finally {
        await server.close();
      }
    });
  });

  it('rejects invalid proxy hosts with a 400', async () => {
    await withConfigStores(async ({ modelAccessStore, runtimeConfigStore }) => {
      const proxyStore = new ProxyStore({
        path: join(tmpdir(), `win2claude-proxy-${Date.now()}.json`),
        allowPrivateHosts: false,
      });
      const backend = createWindsurfConnectPoolBackend({
        accountStore: false, useDefaultStore: false, proxyStore, modelAccessStore, runtimeConfigStore,
        loginClient: { async login() { throw new Error('not used'); } },
        authClient: { async probeAccount() { throw new Error('not used'); } },
      });
      const server = await startServer(backend);
      try {
        const res = await jsonFetch(`${server.base}/dashboard/api/proxy/global`, {
          method: 'PUT',
          body: JSON.stringify({ type: 'http', host: '127.0.0.1', port: 8080 }),
        });
        assert.equal(res.status, 400);
        assert.equal(res.json.code, 'proxy_private_host');
      } finally {
        await server.close();
      }
    });
  });

  it('blocks /v1/messages when the model is on the blocklist', async () => {
    await withConfigStores(async ({ proxyStore, modelAccessStore, runtimeConfigStore }) => {
      await modelAccessStore.setConfig({ mode: 'blocklist', list: ['claude-opus-4-6'] });
      const backend = createWindsurfConnectPoolBackend({
        accountStore: false, useDefaultStore: false, proxyStore, modelAccessStore, runtimeConfigStore,
        loginClient: { async login() { throw new Error('not used'); } },
        authClient: { async probeAccount() { throw new Error('not used'); } },
      });
      const server = await startServer(backend);
      try {
        const res = await fetch(`${server.base}/v1/messages`, {
          method: 'POST',
          headers: {
            authorization: 'Bearer test',
            'anthropic-version': '2023-06-01',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: 'claude-opus-4-6',
            max_tokens: 16,
            messages: [{ role: 'user', content: 'hi' }],
          }),
        });
        const json = await res.json();
        assert.equal(res.status, 403);
        assert.equal(json.error.code, 'model_on_blocklist');
      } finally {
        await server.close();
      }
    });
  });

  it('round-trips experimental flags via PUT/GET', async () => {
    await withConfigStores(async ({ proxyStore, modelAccessStore, runtimeConfigStore }) => {
      const backend = createWindsurfConnectPoolBackend({
        accountStore: false, useDefaultStore: false, proxyStore, modelAccessStore, runtimeConfigStore,
        loginClient: { async login() { throw new Error('not used'); } },
        authClient: { async probeAccount() { throw new Error('not used'); } },
      });
      const server = await startServer(backend);
      try {
        const put = await jsonFetch(`${server.base}/dashboard/api/experimental`, {
          method: 'PUT',
          body: JSON.stringify({ cascadeReuse: true }),
        });
        assert.equal(put.status, 200);
        assert.equal(put.json.flags.cascadeReuse, true);

        const get = await jsonFetch(`${server.base}/dashboard/api/experimental`);
        assert.equal(get.json.cascadeReuse, true);
      } finally {
        await server.close();
      }
    });
  });
});
