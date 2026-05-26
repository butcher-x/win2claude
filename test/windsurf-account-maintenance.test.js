import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createWindsurfAccountMaintenance } from '../src/backends/windsurf-account-maintenance.js';

function makePool(accounts = []) {
  return {
    accounts,
    async loadAccounts() { return accounts; },
    async patchAccount(account, patch) {
      Object.assign(account, patch);
      if (patch.credentials) account.credentials = { ...(account.credentials || {}), ...patch.credentials };
      return account;
    },
    scheduler: {
      cleanupStaleInflight(list) {
        let cleaned = 0;
        for (const acc of list) {
          if (acc._inflight > 0 && acc._stale) { acc._inflight = 0; cleaned += 1; }
        }
        return cleaned;
      },
    },
  };
}

describe('Windsurf account maintenance', () => {
  it('runs probe across active accounts', async () => {
    const accounts = [
      { id: 'a1', status: 'active' },
      { id: 'a2', status: 'disabled' },
      { id: 'a3', status: 'active' },
    ];
    const pool = makePool(accounts);
    const probed = [];
    const admin = {
      async probeAccount(id) {
        probed.push(id);
        return { kind: 'json', status: 200, body: { ok: true } };
      },
      async refreshCredits(id) {
        return { kind: 'json', status: 200, body: { id } };
      },
    };
    const maintenance = createWindsurfAccountMaintenance({ pool, admin });
    const result = await maintenance.runOnce('probe');
    assert.deepEqual(probed.sort(), ['a1', 'a3']);
    assert.equal(result.ok, 2);
    assert.equal(result.failed, 0);
  });

  it('counts probe failures separately', async () => {
    const accounts = [{ id: 'a1', status: 'active' }, { id: 'a2', status: 'active' }];
    const pool = makePool(accounts);
    const admin = {
      async probeAccount(id) {
        if (id === 'a1') return { kind: 'json', status: 401, body: { error: 'auth' } };
        return { kind: 'json', status: 200, body: { ok: true } };
      },
    };
    const maintenance = createWindsurfAccountMaintenance({ pool, admin });
    const result = await maintenance.runOnce('probe');
    assert.equal(result.ok, 1);
    assert.equal(result.failed, 1);
  });

  it('refreshes JWTs only for accounts with refresh tokens', async () => {
    const accounts = [
      { id: 'a1', status: 'active', credentials: { refreshToken: 'rt-1' } },
      { id: 'a2', status: 'active', credentials: {} },
    ];
    const pool = makePool(accounts);
    let refreshCalls = 0;
    const oauthClient = {
      async refreshFirebaseToken(token) {
        refreshCalls += 1;
        return { idToken: `id-${token}`, refreshToken: 'rt-1-new', expiresIn: 3600 };
      },
    };
    const maintenance = createWindsurfAccountMaintenance({ pool, oauthClient });
    const result = await maintenance.runOnce('jwt');
    assert.equal(refreshCalls, 1);
    assert.equal(result.ok, 1);
    assert.equal(result.skipped, 1);
    assert.equal(accounts[0].credentials.idToken, 'id-rt-1');
  });

  it('runStaleInflight delegates to the scheduler', async () => {
    const accounts = [
      { id: 'a1', _inflight: 1, _stale: true },
      { id: 'a2', _inflight: 1, _stale: false },
    ];
    const pool = makePool(accounts);
    const maintenance = createWindsurfAccountMaintenance({ pool });
    const result = await maintenance.runOnce('staleInflight');
    assert.equal(result.cleaned, 1);
    assert.equal(accounts[0]._inflight, 0);
    assert.equal(accounts[1]._inflight, 1);
  });

  it('start() schedules unrefed timers and stop() clears them', () => {
    const pool = makePool();
    const maintenance = createWindsurfAccountMaintenance({
      pool,
      intervals: { probeMs: 60_000, creditsMs: 60_000, jwtMs: 60_000, staleInflightMs: 60_000 },
    });
    maintenance.start();
    assert.equal(maintenance._timers.length, 4);
    maintenance.stop();
    assert.equal(maintenance._timers.length, 0);
  });

  it('rejects unknown task names', async () => {
    const maintenance = createWindsurfAccountMaintenance({ pool: makePool() });
    await assert.rejects(() => maintenance.runOnce('not-a-task'), /Unknown maintenance task/);
  });

  it('skips concurrent runs of the same task', async () => {
    const accounts = [{ id: 'a1', status: 'active' }];
    const pool = makePool(accounts);
    const admin = {
      async probeAccount() {
        await new Promise(resolve => setTimeout(resolve, 5));
        return { kind: 'json', status: 200, body: {} };
      },
    };
    const maintenance = createWindsurfAccountMaintenance({ pool, admin });
    const [first, second] = await Promise.all([
      maintenance.runOnce('probe'),
      maintenance.runOnce('probe'),
    ]);
    assert.equal(first.ok, 1);
    assert.equal(second.skipped, true);
  });
});
