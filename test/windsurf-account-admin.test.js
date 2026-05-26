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

  it('updates blocklists and clears errors through public account views', async () => {
    const { admin, pool } = createAdminHarness();
    await admin.addAccount({ email: 'user@example.com', password: 'pw' });
    const account = pool.accounts[0];
    Object.assign(account, {
      status: 'cooldown',
      cooldownUntil: '2026-05-20T00:01:00.000Z',
      modelCooldowns: { 'claude-opus-4-6': '2026-05-20T00:02:00.000Z' },
      lastError: { type: 'rate_limited', message: 'limit' },
      errorCount: 3,
    });

    const block = await admin.updateAccount(account.id, {
      blockedModels: ['claude-opus-4-6'],
      label: 'primary',
    });
    const reset = await admin.updateAccount(account.id, {
      status: 'active',
      resetErrors: true,
      clearCooldowns: true,
    });

    assert.equal(block.status, 200);
    assert.deepEqual(pool.accounts[0].blockedModels, ['claude-opus-4-6']);
    assert.equal(pool.accounts[0].label, 'primary');
    assert.equal(reset.body.account.status, 'active');
    assert.deepEqual(pool.accounts[0].modelCooldowns, {});
    assert.equal(pool.accounts[0].lastError, null);
    assert.equal(JSON.stringify(reset.body.account).includes('session.secret'), false);
  });

  it('clears cooldown fields without reviving disabled or auth_error accounts', async () => {
    const { admin, pool } = createAdminHarness();
    await admin.addAccount({ email: 'disabled@example.com', password: 'pw' });
    await admin.addAccount({ email: 'auth@example.com', password: 'pw' });
    Object.assign(pool.accounts[0], {
      status: 'disabled',
      cooldownUntil: '2026-05-20T00:01:00.000Z',
      modelCooldowns: { 'claude-opus-4-6': '2026-05-20T00:02:00.000Z' },
      lastError: { type: 'rate_limited', message: 'limit' },
    });
    Object.assign(pool.accounts[1], {
      status: 'auth_error',
      cooldownUntil: '2026-05-20T00:01:00.000Z',
      modelCooldowns: { 'claude-opus-4-6': '2026-05-20T00:02:00.000Z' },
      lastError: { type: 'auth_error', message: 'expired' },
    });

    const disabled = await admin.updateAccount(pool.accounts[0].id, { clearCooldowns: true });
    const authError = await admin.updateAccount(pool.accounts[1].id, { clearCooldowns: true });

    assert.equal(disabled.body.account.status, 'disabled');
    assert.equal(authError.body.account.status, 'auth_error');
    assert.equal(pool.accounts[0].cooldownUntil, null);
    assert.deepEqual(pool.accounts[0].modelCooldowns, {});
    assert.equal(pool.accounts[1].cooldownUntil, null);
    assert.deepEqual(pool.accounts[1].modelCooldowns, {});
  });

  it('reports anomaly buckets and per-account model matrices', async () => {
    const { admin, pool } = createAdminHarness();
    await admin.addAccount({ email: 'cooldown@example.com', password: 'pw' });
    await admin.addAccount({ email: 'auth@example.com', password: 'pw' });
    await admin.addAccount({ email: 'disabled@example.com', password: 'pw' });
    Object.assign(pool.accounts[0], {
      status: 'cooldown',
      capabilities: { raw_model_uids: ['claude-sonnet-4-6'] },
      blockedModels: ['claude-opus-4-6'],
      cooldownUntil: '2026-05-20T00:01:00.000Z',
      modelCooldowns: { 'claude-sonnet-4-6-thinking': '2026-05-20T00:02:00.000Z' },
      lastError: { type: 'rate_limited', message: 'limited' },
    });
    Object.assign(pool.accounts[1], {
      status: 'auth_error',
      errorCount: 2,
      lastError: { type: 'auth_error', message: 'expired' },
    });
    Object.assign(pool.accounts[2], { status: 'disabled' });

    const anomalies = await admin.getAnomalies();
    assert.equal(anomalies.status, 200);
    assert.equal(anomalies.body.counts.total, 3);
    assert.equal(anomalies.body.counts.anomalous, 1);
    assert.equal(anomalies.body.counts.disabled, 1);
    assert.equal(anomalies.body.counts.rateLimited, 1);
    assert.deepEqual(anomalies.body.anomalous.map(account => account.id), [pool.accounts[1].id]);
    assert.deepEqual(anomalies.body.disabled.map(account => account.id), [pool.accounts[2].id]);
    assert.deepEqual(anomalies.body.rateLimited.map(account => account.id), [pool.accounts[0].id]);

    const models = await admin.listModels();
    const account = models.body.accounts.find(item => item.id === pool.accounts[0].id);
    assert.ok(account.model_matrix.available.includes('claude-sonnet-4-6'));
    assert.ok(account.model_matrix.blocked.includes('claude-opus-4-6'));
    assert.ok(account.model_matrix.cooldown.includes('claude-sonnet-4-6-thinking'));
    assert.equal(account.model_matrix.unknown.includes('claude-opus-4-6'), false);
  });

  it('adds an account by token (skipping email/password login)', async () => {
    const { admin, pool } = createAdminHarness();
    const result = await admin.addAccount({
      method: 'token',
      token: 'devin-session-token$abc.123',
      label: 'token-account',
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.account.method, 'token');
    assert.equal(pool.accounts[0].method, 'token');
    assert.equal(pool.accounts[0].credentials.token, 'devin-session-token$abc.123');
  });

  it('adds an account by api_key', async () => {
    const { admin, pool } = createAdminHarness();
    const result = await admin.addAccount({ method: 'api_key', api_key: 'sk-ws-01-key', label: 'team-1' });
    assert.equal(result.status, 200);
    assert.equal(pool.accounts[0].method, 'api_key');
    assert.equal(pool.accounts[0].credentials.apiKey, 'sk-ws-01-key');
  });

  it('adds an account via OAuth using the configured OAuth client', async () => {
    const pool = createWindsurfAccountPool({ accounts: [], accountStore: false, clock: () => new Date('2026-05-20T00:00:00Z') });
    const admin = createWindsurfAccountAdmin({
      accountPool: pool,
      clock: () => new Date('2026-05-20T00:00:00Z'),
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
        async registerWithFirebaseToken(idToken) {
          assert.equal(idToken, 'firebase-id-token');
          return { apiKey: 'sk-ws-01-OAUTH', name: 'Alice', apiServerUrl: '', source: 'new' };
        },
      },
    });
    const result = await admin.addAccount({ method: 'oauth', idToken: 'firebase-id-token', provider: 'google' });
    assert.equal(result.status, 200);
    assert.equal(pool.accounts[0].method, 'oauth');
    assert.equal(pool.accounts[0].credentials.apiKey, 'sk-ws-01-OAUTH');
    assert.equal(pool.accounts[0].metadata.authSource, 'oauth_google');
  });

  it('runs batch import via parser and aggregates results', async () => {
    const { admin } = createAdminHarness();
    const result = await admin.addAccount({
      method: 'batch',
      text: 'alice@example.com pw1\nbob@example.com pw2',
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.total, 2);
    assert.equal(result.body.successCount, 2);
    assert.equal(result.body.failCount, 0);
  });

  it('rejects unsupported add methods with 400', async () => {
    const { admin } = createAdminHarness();
    const result = await admin.addAccount({ method: 'unknown_thing' });
    assert.equal(result.status, 400);
    assert.equal(result.body.code, 'add_account_method_unsupported');
  });
});
