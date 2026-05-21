import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createWindsurfAccountAdmin } from '../src/backends/windsurf-account-admin.js';
import { createWindsurfAccountPool } from '../src/backends/windsurf-account-pool.js';

function createAdminHarness() {
  const pool = createWindsurfAccountPool({
    accounts: [],
    accountStore: false,
    clock: () => new Date('2026-05-20T00:00:00Z'),
  });
  const admin = createWindsurfAccountAdmin({
    accountPool: pool,
    clock: () => new Date('2026-05-20T00:00:00Z'),
    loginClient: {
      async login(email) {
        return {
          email,
          sessionToken: 'session.secret',
          apiKey: 'session.secret',
          source: 'test',
        };
      },
    },
    authClient: {
      async probeAccount(account) {
        return {
          account: {
            ...account,
            status: 'active',
            tier: 'Pro',
            credits: { planName: 'Pro', weeklyPercent: 90 },
            capabilities: { models: ['claude-sonnet-4-6'] },
          },
        };
      },
      async refreshCredits() {
        return { credits: { planName: 'Pro', weeklyPercent: 88 } };
      },
    },
  });
  return { admin, pool };
}

describe('Windsurf account admin', () => {
  it('adds and lists public account records through the shared pool', async () => {
    const { admin, pool } = createAdminHarness();

    const add = await admin.addAccount({ email: 'user@example.com', password: 'pw' });
    const list = await admin.listAccounts();

    assert.equal(add.status, 200);
    assert.equal(add.body.account.email, 'user@example.com');
    assert.equal(add.body.account.keyPrefix, 'sess...cret');
    assert.equal(list.body.total, 1);
    assert.equal(list.body.accounts[0].tier, 'Pro');
    assert.equal(pool.accounts[0].credentials.sessionToken, 'session.secret');
  });

  it('probes and refreshes credits without creating a second account cache', async () => {
    const { admin, pool } = createAdminHarness();
    await admin.addAccount({ email: 'user@example.com', password: 'pw' });
    const id = pool.accounts[0].id;

    const probe = await admin.probeAccount(id);
    const credits = await admin.refreshCredits(id);

    assert.equal(probe.status, 200);
    assert.equal(probe.body.account.id, id);
    assert.equal(credits.status, 200);
    assert.equal(pool.accounts.length, 1);
    assert.equal(pool.accounts[0].credits.weeklyPercent, 88);
  });
});
