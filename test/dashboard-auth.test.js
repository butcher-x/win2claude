import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createProxyServer } from '../src/server.js';
import { RuntimeConfigStore } from '../src/config/runtime-config.js';
import {
  hashPassword,
  resetDashboardAuthState,
  safeEqualString,
  verifyPassword,
} from '../src/auth/dashboard-auth.js';

beforeEach(() => resetDashboardAuthState());

async function withServer({ backend = makeBackend(), host = '127.0.0.1' } = {}, fn) {
  const server = createProxyServer({ backend });
  await new Promise(resolve => server.listen(0, host, resolve));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

async function tempStore() {
  const dir = await mkdtemp(join(tmpdir(), 'win2claude-dashboard-auth-'));
  return {
    store: new RuntimeConfigStore({ path: join(dir, 'runtime-config.json') }),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

function makeBackend(runtimeConfigStore = null) {
  return {
    name: 'dashboard-auth-test',
    runtimeConfigStore,
    health: () => ({ backend: 'dashboard-auth-test', mode: 'test' }),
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

describe('dashboard auth', () => {
  it('allows unconfigured dashboard auth on localhost bind', async () => {
    await withServer({}, async (base) => {
      const auth = await jsonFetch(`${base}/dashboard/api/auth`);
      assert.equal(auth.status, 200);
      assert.equal(auth.json.required, false);
      assert.equal(auth.json.valid, true);

      const overview = await jsonFetch(`${base}/dashboard/api/overview`);
      assert.equal(overview.status, 200);
    });
  });

  it('fails closed when password is unconfigured on a public bind', async () => {
    await withServer({ host: '0.0.0.0' }, async (base) => {
      const auth = await jsonFetch(`${base}/dashboard/api/auth`);
      assert.equal(auth.status, 200);
      assert.equal(auth.json.required, true);
      assert.equal(auth.json.valid, false);

      const overview = await jsonFetch(`${base}/dashboard/api/overview`);
      assert.equal(overview.status, 401);
      assert.equal(overview.json.code, 'dashboard_auth_required');
    });
  });

  it('locks an IP after five failed dashboard password attempts', async () => {
    const tmp = await tempStore();
    try {
      await tmp.store.setDashboardPassword('correct-password');
      await withServer({ backend: makeBackend(tmp.store) }, async (base) => {
        for (let i = 0; i < 5; i += 1) {
          const failed = await jsonFetch(`${base}/dashboard/api/overview`, {
            headers: { 'x-dashboard-password': 'wrong-password' },
          });
          assert.equal(failed.status, 401);
        }
        const locked = await jsonFetch(`${base}/dashboard/api/overview`, {
          headers: { 'x-dashboard-password': 'correct-password' },
        });
        assert.equal(locked.status, 429);
        assert.equal(locked.json.code, 'dashboard_auth_locked');
      });
    } finally {
      await tmp.cleanup();
    }
  });

  it('accepts the configured dashboard password', async () => {
    const tmp = await tempStore();
    try {
      await tmp.store.setDashboardPassword('correct-password');
      await withServer({ backend: makeBackend(tmp.store) }, async (base) => {
        const missing = await jsonFetch(`${base}/dashboard/api/overview`);
        assert.equal(missing.status, 401);

        const ok = await jsonFetch(`${base}/dashboard/api/overview`, {
          headers: { 'x-dashboard-password': 'correct-password' },
        });
        assert.equal(ok.status, 200);

        const auth = await jsonFetch(`${base}/dashboard/api/auth`, {
          headers: { 'x-dashboard-password': 'correct-password' },
        });
        assert.equal(auth.json.required, true);
        assert.equal(auth.json.valid, true);
      });
    } finally {
      await tmp.cleanup();
    }
  });

  it('verifies password hashes and constant-time string equality helpers', () => {
    const hashed = hashPassword('helper-password');
    assert.equal(verifyPassword('helper-password', hashed.hash, hashed.salt), true);
    assert.equal(verifyPassword('bad-password', hashed.hash, hashed.salt), false);
    assert.equal(safeEqualString('same', 'same'), true);
    assert.equal(safeEqualString('same', 'diff'), false);
    assert.equal(safeEqualString('short', 'longer'), false);
  });
});
