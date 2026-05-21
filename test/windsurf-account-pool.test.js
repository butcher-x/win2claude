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
});
