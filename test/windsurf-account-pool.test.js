import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createWindsurfAccountPool } from '../src/backends/windsurf-account-pool.js';

function activeAccount(overrides = {}) {
  return {
    id: 'acc_active',
    email: 'wind@example.com',
    status: 'active',
    credentials: {
      sessionToken: 'session.old',
      jwt: 'jwt.old',
    },
    ...overrides,
  };
}

describe('Windsurf account pool', () => {
  it('refreshes JWTs through the shared account state', async () => {
    const account = activeAccount();
    const pool = createWindsurfAccountPool({
      accounts: [account],
      authClient: {
        async ensureJwt(source) {
          assert.equal(source.credentials.sessionToken, 'session.old');
          return 'jwt.fresh';
        },
      },
      clock: () => new Date('2026-05-20T00:00:00Z'),
    });

    const fresh = await pool.accountWithFreshJwt(account);

    assert.equal(fresh.credentials.jwt, 'jwt.fresh');
    assert.equal(account.credentials.sessionToken, 'session.old');
    assert.equal(account.credentials.jwt, 'jwt.fresh');
    assert.equal(pool.accounts[0].lastProbeAt, '2026-05-20T00:00:00.000Z');
  });

  it('records HTTP rate limits without losing existing account fields', async () => {
    const account = activeAccount({ tier: 'Pro' });
    const pool = createWindsurfAccountPool({
      accounts: [account],
      clock: () => new Date('2026-05-20T00:00:00Z'),
    });

    await pool.recordHttpFailure(account, new Response('', {
      status: 429,
      statusText: 'Too Many Requests',
      headers: { 'retry-after': '5' },
    }));

    assert.equal(account.status, 'cooldown');
    assert.equal(account.cooldownUntil, '2026-05-20T00:00:05.000Z');
    assert.equal(account.tier, 'Pro');
    assert.equal(account.credentials.sessionToken, 'session.old');
    assert.equal(account.lastError.type, 'rate_limited');
  });

  it('acquires and releases leases with runtime reservation state', () => {
    const account = activeAccount({ tier: 'free' });
    const pool = createWindsurfAccountPool({
      accounts: [account],
      clock: () => new Date('2026-05-20T00:00:00Z'),
    });

    const lease = pool.acquireAccount({ modelUid: 'claude-opus-4-6' });

    assert.equal(lease.account, account);
    assert.equal(account._inflight, 1);
    assert.equal(account._rpmHistory.length, 1);
    pool.releaseLease(lease);
    assert.equal(account._inflight, 0);
  });

  it('refunds lease RPM reservations independently from inflight release', () => {
    const account = activeAccount({ tier: 'free' });
    const pool = createWindsurfAccountPool({
      accounts: [account],
      clock: () => new Date('2026-05-20T00:00:00Z'),
    });
    const lease = pool.acquireAccount({ modelUid: 'claude-opus-4-6' });

    assert.equal(pool.refundLeaseReservation(lease), true);
    assert.equal(account._rpmHistory.length, 0);
    assert.equal(account._inflight, 1);
    pool.releaseLease(lease);
  });

  it('reuses a sticky account for the same caller and model after success', async () => {
    const first = activeAccount({ id: 'acc_1', lastUsedAt: '2026-05-19T00:00:00Z' });
    const second = activeAccount({ id: 'acc_2', lastUsedAt: null });
    const pool = createWindsurfAccountPool({
      accounts: [first, second],
      stickySession: true,
      clock: () => new Date('2026-05-20T00:00:00Z'),
    });
    const lease = pool.acquireAccount({ callerKey: 'caller-a', modelUid: 'claude-opus-4-6' });
    await pool.recordSuccess(lease);
    pool.releaseLease(lease);

    const sticky = pool.acquireAccount({ callerKey: 'caller-a', modelUid: 'claude-opus-4-6' });

    assert.equal(sticky.account.id, lease.account.id);
    assert.equal(sticky.stickyHit, true);
    pool.releaseLease(sticky);
  });

  it('preserves runtime reservations when store-backed accounts reload', async () => {
    const stored = [activeAccount({ id: 'acc_store_runtime', tier: 'free' })];
    const pool = createWindsurfAccountPool({
      accountStore: {
        async list() {
          return stored.map(account => JSON.parse(JSON.stringify(account)));
        },
      },
      clock: () => new Date('2026-05-20T00:00:00Z'),
    });
    await pool.loadAccounts();
    const lease = pool.acquireAccount({ modelUid: 'claude-opus-4-6' });

    await pool.loadAccounts();

    assert.equal(pool.accounts[0]._inflight, 1);
    assert.equal(pool.accounts[0]._rpmHistory.length, 1);
    pool.releaseLease(lease);
    assert.equal(pool.accounts[0]._inflight, 0);
  });
});
