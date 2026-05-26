import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createProxyServer } from '../src/server.js';
import { RuntimeConfigStore } from '../src/config/runtime-config.js';
import { resetDashboardAuthState } from '../src/auth/dashboard-auth.js';

async function withRuntimeServer(fn) {
  resetDashboardAuthState();
  const dir = await mkdtemp(join(tmpdir(), 'win2claude-dashboard-credentials-'));
  const runtimeConfigStore = new RuntimeConfigStore({ path: join(dir, 'runtime-config.json') });
  const backend = makeBackend(runtimeConfigStore);
  const server = createProxyServer({ backend });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
    resetDashboardAuthState();
  }
}

function makeBackend(runtimeConfigStore) {
  return {
    name: 'dashboard-credentials-test',
    runtimeConfigStore,
    health: () => ({ backend: 'dashboard-credentials-test', mode: 'test' }),
    async listModels() {
      return { kind: 'json', status: 200, body: { object: 'list', data: [] } };
    },
    async getOverview() {
      return { kind: 'json', status: 200, body: { ok: true } };
    },
  };
}

async function jsonFetch(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

describe('dashboard credential routes', () => {
  it('rotates the dashboard password and requires it for later dashboard requests', async () => {
    await withRuntimeServer(async (base) => {
      const before = await jsonFetch(`${base}/dashboard/api/settings/credentials`);
      assert.equal(before.status, 200);
      assert.equal(before.json.dashboardPasswordSet, false);

      const update = await jsonFetch(`${base}/dashboard/api/settings/credentials`, {
        method: 'PUT',
        body: JSON.stringify({ dashboardPassword: 'new-dashboard-password' }),
      });
      assert.equal(update.status, 200);
      assert.equal(update.json.dashboardPasswordSet, true);
      assert.equal(JSON.stringify(update.json).includes('new-dashboard-password'), false);

      const blocked = await jsonFetch(`${base}/dashboard/api/overview`);
      assert.equal(blocked.status, 401);

      const ok = await jsonFetch(`${base}/dashboard/api/overview`, {
        headers: { 'x-dashboard-password': 'new-dashboard-password' },
      });
      assert.equal(ok.status, 200);

      const credentials = await jsonFetch(`${base}/dashboard/api/settings/credentials`, {
        headers: { 'x-dashboard-password': 'new-dashboard-password' },
      });
      assert.equal(credentials.status, 200);
      assert.equal(credentials.json.dashboardPasswordSet, true);
    });
  });
});
