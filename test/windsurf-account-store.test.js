import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createProxyServer } from '../src/server.js';
import {
  WindsurfAccountStore,
  WindsurfAccountStoreError,
  maskSecret,
  publicAccount,
} from '../src/backends/windsurf-account-store.js';
import { createWindsurfConnectPoolBackend } from '../src/backends/windsurf-connect-pool.js';

async function tempPath() {
  const dir = await mkdtemp(join(tmpdir(), 'win2claude-store-'));
  return {
    dir,
    path: join(dir, 'accounts.json'),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

describe('Windsurf account store', () => {
  it('initializes an empty store file with private permissions', async () => {
    const tmp = await tempPath();
    try {
      const store = new WindsurfAccountStore({ path: tmp.path });
      const accounts = await store.load();
      assert.deepEqual(accounts, []);

      const file = await stat(tmp.path);
      const dir = await stat(tmp.dir);
      assert.equal(file.mode & 0o777, 0o600);
      assert.equal(dir.mode & 0o777, 0o700);
    } finally {
      await tmp.cleanup();
    }
  });

  it('persists add/list/remove across store instances', async () => {
    const tmp = await tempPath();
    try {
      const store = new WindsurfAccountStore({
        path: tmp.path,
        clock: () => new Date('2026-05-20T00:00:00Z'),
      });
      const account = await store.add({
        id: 'acc_1',
        email: 'user@example.com',
        password: 'pw',
        jwt: 'eyJ.secret.payload',
        status: 'active',
      });
      assert.equal(account.id, 'acc_1');
      assert.equal(account.revision, 1);
      assert.equal(account.updatedAt, '2026-05-20T00:00:00.000Z');

      const second = new WindsurfAccountStore({ path: tmp.path });
      assert.equal((await second.list()).length, 1);
      assert.equal((await second.remove('acc_1')), true);
      assert.deepEqual(await second.list(), []);
    } finally {
      await tmp.cleanup();
    }
  });

  it('loads legacy account files with default revision metadata', async () => {
    const tmp = await tempPath();
    try {
      await writeFile(tmp.path, `${JSON.stringify({
        version: 1,
        accounts: [{
          id: 'acc_legacy',
          email: 'legacy@example.com',
          status: 'active',
          credentials: { jwt: 'jwt.legacy' },
          addedAt: '2026-05-19T00:00:00.000Z',
        }],
      })}\n`, { mode: 0o600 });

      const store = new WindsurfAccountStore({ path: tmp.path });
      const accounts = await store.load();
      assert.equal(accounts[0].id, 'acc_legacy');
      assert.equal(accounts[0].revision, 0);
      assert.equal(accounts[0].updatedAt, '2026-05-19T00:00:00.000Z');
    } finally {
      await tmp.cleanup();
    }
  });

  it('serializes concurrent updates without dropping fields', async () => {
    const tmp = await tempPath();
    let tick = 0;
    try {
      const store = new WindsurfAccountStore({
        path: tmp.path,
        clock: () => new Date(Date.parse('2026-05-20T00:00:00.000Z') + (tick++ * 1000)),
      });
      await store.add({ id: 'acc_1', email: 'merge@example.com', jwt: 'jwt.merge', status: 'active' });

      await Promise.all([
        store.update('acc_1', { lastUsedAt: '2026-05-20T00:00:10.000Z' }),
        store.update('acc_1', { credits: { planName: 'Trial', weeklyPercent: 93 } }),
      ]);

      const [account] = await store.list();
      assert.equal(account.lastUsedAt, '2026-05-20T00:00:10.000Z');
      assert.equal(account.credits.weeklyPercent, 93);
      assert.equal(account.revision, 3);
      assert.equal(account.updatedAt, '2026-05-20T00:00:02.000Z');
    } finally {
      await tmp.cleanup();
    }
  });

  it('applies function updaters against the latest serialized account', async () => {
    const tmp = await tempPath();
    try {
      const store = new WindsurfAccountStore({
        path: tmp.path,
        clock: () => new Date('2026-05-20T00:00:00.000Z'),
      });
      await store.add({ id: 'acc_1', email: 'race@example.com', jwt: 'jwt.race', status: 'active' });

      await Promise.all([
        store.update('acc_1', current => ({
          status: 'cooldown',
          cooldownUntil: '2026-05-20T00:01:00.000Z',
          lastError: {
            type: 'rate_limited',
            message: `rate limit after ${current.status}`,
            at: '2026-05-20T00:00:00.000Z',
          },
        })),
        store.update('acc_1', current => ({
          status: 'active',
          tier: 'Pro',
          lastProbeAt: '2026-05-20T00:00:05.000Z',
          lastError: null,
          cooldownUntil: null,
          metadata: { previousStatus: current.status },
        })),
      ]);

      const [account] = await store.list();
      assert.equal(account.status, 'active');
      assert.equal(account.tier, 'Pro');
      assert.equal(account.lastProbeAt, '2026-05-20T00:00:05.000Z');
      assert.equal(account.lastError, null);
      assert.equal(account.cooldownUntil, null);
      assert.equal(account.metadata.previousStatus, 'cooldown');
      assert.equal(account.revision, 3);
    } finally {
      await tmp.cleanup();
    }
  });

  it('serializes concurrent saves without damaging account JSON', async () => {
    const tmp = await tempPath();
    try {
      const store = new WindsurfAccountStore({ path: tmp.path });
      await Promise.all(Array.from({ length: 20 }, (_, index) => store.save([{
        id: `acc_${index}`,
        email: `save-${index}@example.com`,
        status: 'active',
        credentials: { jwt: `jwt.${index}` },
      }])));

      const parsed = JSON.parse(await readFile(tmp.path, 'utf8'));
      assert.equal(parsed.version, 1);
      assert.equal(parsed.accounts.length, 1);
      assert.match(parsed.accounts[0].id, /^acc_\d+$/);
      assert.equal(Number.isInteger(parsed.accounts[0].revision), true);
    } finally {
      await tmp.cleanup();
    }
  });

  it('redacts public account views', () => {
    const view = publicAccount({
      id: 'acc_secret',
      email: 'secret@example.com',
      method: 'token',
      status: 'active',
      updatedAt: '2026-05-20T00:00:00.000Z',
      revision: 10,
      credentials: {
        password: 'super-password',
        jwt: 'jwt-secret-value',
        refresh_token: 'refresh-secret-value',
        api_key: 'api-secret-value',
      },
    });

    const encoded = JSON.stringify(view);
    assert.equal(encoded.includes('super-password'), false);
    assert.equal(encoded.includes('jwt-secret-value'), false);
    assert.equal(encoded.includes('refresh-secret-value'), false);
    assert.equal(encoded.includes('api-secret-value'), false);
    assert.equal(view.apiKey_masked, 'api-...alue');
    assert.equal(view.token_masked, 'jwt-...alue');
    assert.equal(view.updatedAt, '2026-05-20T00:00:00.000Z');
    assert.equal('revision' in view, false);
    assert.equal(maskSecret('abcdefghi'), 'abcd...fghi');
  });

  it('persists new scheduling fields while dropping runtime-only fields', async () => {
    const tmp = await tempPath();
    try {
      const store = new WindsurfAccountStore({ path: tmp.path });
      await store.add({
        id: 'acc_sched',
        status: 'active',
        credentials: { jwt: 'jwt.persisted' },
        blockedModels: ['claude-opus-4-6'],
        modelCooldowns: { 'claude-sonnet-4-6': '2026-05-20T00:01:00.000Z' },
        tierManual: true,
        errorCount: 2,
        lastRateLimitAt: '2026-05-20T00:00:00.000Z',
        _inflight: 99,
        _rpmHistory: [{ at: 1 }],
      });

      const reloaded = new WindsurfAccountStore({ path: tmp.path });
      const [account] = await reloaded.load();
      assert.deepEqual(account.blockedModels, ['claude-opus-4-6']);
      assert.equal(account.modelCooldowns['claude-sonnet-4-6'], '2026-05-20T00:01:00.000Z');
      assert.equal(account.tierManual, true);
      assert.equal(account.errorCount, 2);
      assert.equal('_inflight' in account, false);
      assert.equal('_rpmHistory' in account, false);
    } finally {
      await tmp.cleanup();
    }
  });

  it('redacts proxy credentials from public account views', () => {
    const view = publicAccount({
      id: 'acc_proxy',
      status: 'active',
      credentials: { jwt: 'jwt.proxy.value' },
      metadata: {
        proxy: {
          type: 'http',
          host: '127.0.0.1',
          port: 8080,
          username: 'proxy-user',
          password: 'proxy-secret',
        },
      },
    });

    assert.equal(view.proxy.host, '127.0.0.1');
    assert.equal(JSON.stringify(view).includes('proxy-secret'), false);
    assert.equal(JSON.stringify(view).includes('proxy-user'), false);
  });

  it('reports public RPM runtime from the configured window and tier limits', () => {
    const now = new Date('2026-05-20T00:00:00Z');
    const view = publicAccount({
      id: 'acc_rpm',
      status: 'active',
      tier: 'free',
      credentials: { jwt: 'jwt.rpm.value' },
      _rpmHistory: [
        { id: 'old', at: now.getTime() - 120_000 },
        { id: 'fresh', at: now.getTime() - 1_000 },
      ],
    }, {
      now,
      rpmWindowMs: 60_000,
      tierRpm: { free: 3 },
    });

    assert.equal(view.runtime.rpmUsed, 1);
    assert.equal(view.runtime.rpmLimit, 3);
    assert.equal(view.runtime.rpmWindowMs, 60_000);
  });

  it('throws a coded error for damaged JSON instead of clearing accounts', async () => {
    const tmp = await tempPath();
    try {
      await writeFile(tmp.path, '{not-json', { mode: 0o600 });
      const store = new WindsurfAccountStore({ path: tmp.path });
      await assert.rejects(
        () => store.load(),
        error => error instanceof WindsurfAccountStoreError && error.code === 'account_store_invalid_json',
      );
      assert.equal(await readFile(tmp.path, 'utf8'), '{not-json');
    } finally {
      await tmp.cleanup();
    }
  });

  it('lets dashboard API import, list, and delete through a real store path', async () => {
    const tmp = await tempPath();
    const backend = createWindsurfConnectPoolBackend({
      accountStore: new WindsurfAccountStore({ path: tmp.path }),
      loginClient: {
        async login(email, password) {
          assert.equal(email, 'dash@example.com');
          assert.equal(password, 'store-password');
          return {
            email,
            sessionToken: 'devin-session-token$store',
            apiKey: 'devin-session-token$store',
            source: 'new',
          };
        },
      },
      authClient: {
        async probeAccount(account) {
          return {
            account: {
              ...account,
              status: 'active',
              credentials: {
                ...account.credentials,
                jwt: 'jwt.store.value',
              },
              tier: 'Trial',
              credits: { planName: 'Trial' },
              capabilities: { models: ['claude-opus-4-6'] },
            },
          };
        },
      },
      fetchImpl: async () => {
        throw new Error('not used');
      },
    });
    const server = createProxyServer({ backend });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;
    try {
      const add = await jsonFetch(`${base}/dashboard/api/accounts`, {
        method: 'POST',
        body: JSON.stringify({ email: 'dash@example.com', password: 'store-password' }),
      });
      assert.equal(add.status, 200);
      assert.equal(add.json.account.email, 'dash@example.com');
      assert.equal(JSON.stringify(add.json).includes('store-password'), false);
      assert.equal(JSON.stringify(add.json).includes('devin-session-token$store'), false);
      assert.equal(JSON.stringify(add.json).includes('jwt.store.value'), false);

      const list = await jsonFetch(`${base}/dashboard/api/accounts`);
      assert.equal(list.status, 200);
      assert.equal(list.json.total, 1);
      assert.equal(JSON.stringify(list.json).includes('store-password'), false);

      const raw = JSON.parse(await readFile(tmp.path, 'utf8'));
      assert.equal(raw.accounts[0].credentials.password, undefined);
      assert.equal(raw.accounts[0].credentials.sessionToken, 'devin-session-token$store');
      assert.equal(raw.accounts[0].credentials.jwt, 'jwt.store.value');

      const del = await jsonFetch(`${base}/dashboard/api/accounts/${list.json.accounts[0].id}`, { method: 'DELETE' });
      assert.equal(del.status, 200);
      assert.equal(del.json.success, true);
      const after = await jsonFetch(`${base}/dashboard/api/accounts`);
      assert.equal(after.json.total, 0);
    } finally {
      await new Promise(resolve => server.close(resolve));
      await tmp.cleanup();
    }
  });
});

async function jsonFetch(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) : null };
}
