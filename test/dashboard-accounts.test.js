import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createProxyServer } from '../src/server.js';
import { createWindsurfConnectPoolBackend } from '../src/backends/windsurf-connect-pool.js';

async function withServer(backend, fn) {
  const server = createProxyServer({ backend });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

function makeBackend() {
  const accounts = [];
  return {
    name: 'accounts-test',
    health: () => ({ backend: 'accounts-test', mode: 'test' }),
    async listModels() {
      return { kind: 'json', status: 200, body: { object: 'list', data: [] } };
    },
    async listDashboardModels() {
      const raw = accounts.flatMap(account => account.capabilities?.raw_model_uids || account.capabilities?.models || []);
      const available = [...new Set(raw)].map(uid => ({
        windsurf_uid: uid,
        account_count: accounts.filter(account => (account.capabilities?.raw_model_uids || account.capabilities?.models || []).includes(uid)).length,
        accounts: accounts
          .filter(account => (account.capabilities?.raw_model_uids || account.capabilities?.models || []).includes(uid))
          .map(account => ({ id: account.id, email: account.email, status: account.status })),
      }));
      return {
        kind: 'json',
        status: 200,
        body: {
          supported_models: [{ id: 'claude-opus-4.6', windsurf_uid: 'claude-opus-4-6', provider: 'anthropic', source: 'static_catalog' }],
          available_models: available,
          accounts: accounts.map(account => ({
            id: account.id,
            email: account.email,
            model_count: (account.capabilities?.raw_model_uids || account.capabilities?.models || []).length,
          })),
        },
      };
    },
    async messages() {
      return { kind: 'json', status: 200, body: {} };
    },
    async listAccounts() {
      return {
        kind: 'json',
        status: 200,
        body: {
          accounts,
          total: accounts.length,
          active: accounts.filter(a => a.status === 'active').length,
          error: accounts.filter(a => a.status === 'error').length,
        },
      };
    },
    async addAccount(input) {
      if (!input.email || !input.password) {
        return { kind: 'json', status: 400, body: { error: 'Provide email and password' } };
      }
      const account = {
        id: `acct_${accounts.length + 1}`,
        email: input.email,
        method: 'email',
        status: 'active',
        tier: 'unknown',
        credits: null,
        capabilities: null,
        apiKey_masked: 'abcd...wxyz',
        addedAt: new Date(0).toISOString(),
      };
      accounts.push(account);
      return { kind: 'json', status: 200, body: { success: true, account, total: accounts.length, active: accounts.length, error: 0 } };
    },
    async removeAccount(id) {
      const idx = accounts.findIndex(a => a.id === id);
      if (idx === -1) return { kind: 'json', status: 404, body: { success: false } };
      accounts.splice(idx, 1);
      return { kind: 'json', status: 200, body: { success: true } };
    },
    async updateAccount(id, patch) {
      const account = accounts.find(a => a.id === id);
      if (!account) return { kind: 'json', status: 404, body: { error: 'Account not found' } };
      if (patch.status) account.status = patch.status;
      if (patch.blockedModels) account.blockedModels = patch.blockedModels;
      if (patch.resetErrors) {
        account.status = 'active';
        account.lastError = null;
      }
      if (patch.clearCooldowns) {
        account.cooldownUntil = null;
        account.modelCooldowns = {};
      }
      return { kind: 'json', status: 200, body: { success: true, account } };
    },
    async probeAccount(id) {
      const account = accounts.find(a => a.id === id);
      if (!account) return { kind: 'json', status: 404, body: { error: 'Account not found' } };
      account.tier = 'pro';
      account.capabilities = { models: ['claude-opus-4-6'], raw_model_uids: ['claude-opus-4-6'] };
      account.lastProbed = 1;
      return { kind: 'json', status: 200, body: { success: true, tier: account.tier, capabilities: account.capabilities } };
    },
    async probeAllAccounts() {
      for (const account of accounts) {
        account.tier = 'pro';
        account.capabilities = { models: ['claude-opus-4-6'], raw_model_uids: ['claude-opus-4-6'] };
        account.lastProbed = 1;
      }
      return { kind: 'json', status: 200, body: { success: true, results: accounts.map(a => ({ id: a.id, email: a.email, tier: a.tier })) } };
    },
    async refreshCredits(id) {
      const account = accounts.find(a => a.id === id);
      if (!account) return { kind: 'json', status: 400, body: { ok: false, error: 'Account not found' } };
      account.credits = { planName: 'Trial', dailyPercent: 100, weeklyPercent: 93, fetchedAt: 1 };
      return { kind: 'json', status: 200, body: { ok: true, credits: account.credits } };
    },
    async refreshAllCredits() {
      for (const account of accounts) {
        account.credits = { planName: 'Trial', dailyPercent: 100, weeklyPercent: 93, fetchedAt: 1 };
      }
      return { kind: 'json', status: 200, body: { success: true, results: accounts.map(a => ({ id: a.id, email: a.email, ok: true })) } };
    },
  };
}

async function jsonFetch(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) : null };
}

describe('dashboard account management', () => {
  it('serves the dashboard shell', async () => {
    await withServer(makeBackend(), async (base) => {
      const res = await fetch(`${base}/dashboard`);
      const text = await res.text();
      assert.equal(res.status, 200);
      assert.match(text, /win2claude Console/);
      assert.match(text, /dashboard\/styles\.css/);
      assert.match(text, /dashboard\/main\.js/);
      assert.match(text, /id="app"/);
    });
  });

  it('serves dashboard static CSS and module JavaScript with no-store caching', async () => {
    await withServer(makeBackend(), async (base) => {
      const css = await fetch(`${base}/dashboard/styles.css`);
      const main = await fetch(`${base}/dashboard/main.js`);
      const shell = await fetch(`${base}/dashboard/shell.js`);
      const accounts = await fetch(`${base}/dashboard/views/accounts.js`);

      assert.equal(css.status, 200);
      assert.match(css.headers.get('content-type'), /text\/css/);
      assert.equal(css.headers.get('cache-control'), 'no-store');
      assert.match(await css.text(), /\.shell/);

      assert.equal(main.status, 200);
      assert.match(main.headers.get('content-type'), /javascript/);
      assert.match(await main.text(), /mountShell/);

      assert.equal(shell.status, 200);
      assert.match(shell.headers.get('content-type'), /javascript/);
      assert.match(await shell.text(), /model-access/);

      assert.equal(accounts.status, 200);
      assert.match(accounts.headers.get('content-type'), /javascript/);
      assert.match(await accounts.text(), /dashboard\/api\/accounts/);
    });
  });

  it('imports, lists, and deletes accounts through dashboard API', async () => {
    await withServer(makeBackend(), async (base) => {
      const add = await jsonFetch(`${base}/dashboard/api/accounts`, {
        method: 'POST',
        body: JSON.stringify({ email: 'user@example.com', password: 'windsurf-password' }),
      });
      assert.equal(add.status, 200);
      assert.equal(add.json.account.email, 'user@example.com');

      const list = await jsonFetch(`${base}/dashboard/api/accounts`);
      assert.equal(list.status, 200);
      assert.equal(list.json.total, 1);
      assert.equal(list.json.accounts[0].method, 'email');

      const status = await jsonFetch(`${base}/dashboard/api/status`);
      assert.equal(status.status, 200);
      assert.equal(status.json.ok, true);
      assert.equal(status.json.accounts.total, 1);
      assert.equal(status.json.accounts.active, 1);

      const del = await jsonFetch(`${base}/dashboard/api/accounts/${list.json.accounts[0].id}`, { method: 'DELETE' });
      assert.equal(del.status, 200);
      assert.equal(del.json.success, true);

      const after = await jsonFetch(`${base}/dashboard/api/accounts`);
      assert.equal(after.json.total, 0);
    });
  });

  it('probes accounts and refreshes credits through dashboard API', async () => {
    await withServer(makeBackend(), async (base) => {
      const add = await jsonFetch(`${base}/dashboard/api/accounts`, {
        method: 'POST',
        body: JSON.stringify({ email: 'probe@example.com', password: 'windsurf-password' }),
      });
      assert.equal(add.status, 200);
      const id = add.json.account.id;

      const probe = await jsonFetch(`${base}/dashboard/api/accounts/${id}/probe`, { method: 'POST' });
      assert.equal(probe.status, 200);
      assert.equal(probe.json.tier, 'pro');
      assert.deepEqual(probe.json.capabilities.raw_model_uids, ['claude-opus-4-6']);

      const credits = await jsonFetch(`${base}/dashboard/api/accounts/${id}/refresh-credits`, { method: 'POST' });
      assert.equal(credits.status, 200);
      assert.equal(credits.json.credits.planName, 'Trial');

      const list = await jsonFetch(`${base}/dashboard/api/accounts`);
      assert.equal(list.json.accounts[0].tier, 'pro');
      assert.equal(list.json.accounts[0].credits.weeklyPercent, 93);

      const models = await jsonFetch(`${base}/dashboard/api/models`);
      assert.equal(models.status, 200);
      assert.equal(models.json.supported_models[0].source, 'static_catalog');
      assert.deepEqual(models.json.available_models.map(item => item.windsurf_uid), ['claude-opus-4-6']);
      assert.equal(models.json.accounts[0].model_count, 1);
    });
  });

  it('patches account scheduling controls through dashboard API', async () => {
    await withServer(makeBackend(), async (base) => {
      const add = await jsonFetch(`${base}/dashboard/api/accounts`, {
        method: 'POST',
        body: JSON.stringify({ email: 'patch@example.com', password: 'windsurf-password' }),
      });
      const id = add.json.account.id;

      const patch = await jsonFetch(`${base}/dashboard/api/accounts/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: 'disabled',
          blockedModels: ['claude-opus-4-6'],
          clearCooldowns: true,
        }),
      });

      assert.equal(patch.status, 200);
      assert.equal(patch.json.account.status, 'disabled');
      assert.deepEqual(patch.json.account.blockedModels, ['claude-opus-4-6']);
    });
  });

  it('supports bulk probe and credit refresh through dashboard API', async () => {
    await withServer(makeBackend(), async (base) => {
      await jsonFetch(`${base}/dashboard/api/accounts`, {
        method: 'POST',
        body: JSON.stringify({ email: 'bulk@example.com', password: 'windsurf-password' }),
      });

      const probe = await jsonFetch(`${base}/dashboard/api/accounts/probe-all`, { method: 'POST' });
      assert.equal(probe.status, 200);
      assert.equal(probe.json.results[0].tier, 'pro');

      const credits = await jsonFetch(`${base}/dashboard/api/accounts/refresh-credits`, { method: 'POST' });
      assert.equal(credits.status, 200);
      assert.equal(credits.json.results[0].ok, true);
    });
  });

  it('exposes anomalies, cooldown clearing, error resets, and maintenance runs', async () => {
    const now = new Date('2026-05-25T00:00:00Z');
    const staleInflightAt = now.getTime() - 10 * 60_000;
    const backend = createWindsurfConnectPoolBackend({
      accountStore: false,
      useDefaultStore: false,
      useDefaultLogger: false,
      clock: () => now,
      accounts: [
        {
          id: 'acc_cool',
          email: 'cool@example.com',
          method: 'token',
          status: 'cooldown',
          tier: 'Pro',
          credentials: { token: 'cool-secret-token' },
          capabilities: { raw_model_uids: ['claude-sonnet-4-6'] },
          blockedModels: ['claude-opus-4-6'],
          cooldownUntil: '2026-05-25T00:05:00.000Z',
          modelCooldowns: { 'claude-sonnet-4': '2026-05-25T00:06:00.000Z' },
          lastError: { type: 'rate_limited', message: 'rate limited' },
        },
        {
          id: 'acc_model_cool',
          email: 'model-cool@example.com',
          method: 'token',
          status: 'active',
          tier: 'Pro',
          credentials: { token: 'model-cool-secret-token' },
          capabilities: { raw_model_uids: ['claude-opus-4-7-max'] },
          modelCooldowns: { 'claude-opus-4-7-max': '2026-05-25T00:07:00.000Z' },
          lastError: { type: 'rate_limited', message: 'model limited' },
        },
        {
          id: 'acc_auth',
          email: 'auth@example.com',
          method: 'token',
          status: 'auth_error',
          tier: 'Pro',
          credentials: { token: 'auth-secret-token' },
          errorCount: 2,
          lastError: { type: 'auth_error', message: 'expired token' },
        },
        {
          id: 'acc_disabled',
          email: 'disabled@example.com',
          method: 'token',
          status: 'disabled',
          tier: 'Pro',
          credentials: { token: 'disabled-secret-token' },
        },
        {
          id: 'acc_stale',
          email: 'stale@example.com',
          method: 'token',
          status: 'active',
          tier: 'Pro',
          credentials: { token: 'stale-secret-token' },
          _inflight: 1,
          _inflightAt: staleInflightAt,
        },
      ],
    });

    try {
      await withServer(backend, async (base) => {
        const overview = await jsonFetch(`${base}/dashboard/api/overview`);
        assert.equal(overview.status, 200);
        assert.equal(overview.json.lsStatus, 'n/a');
        assert.equal(overview.json.anomalyCount, 4);
        assert.equal(overview.json.droughtMode, false);

        const anomalies = await jsonFetch(`${base}/dashboard/api/anomalies`);
        assert.equal(anomalies.status, 200);
        assert.equal(anomalies.json.counts.total, 5);
        assert.equal(anomalies.json.counts.anomalous, 1);
        assert.equal(anomalies.json.counts.disabled, 1);
        assert.equal(anomalies.json.counts.rateLimited, 2);
        assert.equal(anomalies.json.counts.accountCooldown, 1);
        assert.equal(anomalies.json.counts.modelCooldown, 2);
        assert.deepEqual(anomalies.json.anomalous.map(a => a.id), ['acc_auth']);
        assert.deepEqual(anomalies.json.rateLimited.map(a => a.id), ['acc_cool', 'acc_model_cool']);
        assert.deepEqual(anomalies.json.accountCooldown.map(a => a.id), ['acc_cool']);
        assert.deepEqual(anomalies.json.modelRateLimited.map(a => a.id), ['acc_cool', 'acc_model_cool']);
        const coolHealth = anomalies.json.health.find(account => account.id === 'acc_cool');
        assert.equal(coolHealth.accountCooldownUntil, '2026-05-25T00:05:00.000Z');
        assert.deepEqual(coolHealth.modelCooldowns, { 'claude-sonnet-4': '2026-05-25T00:06:00.000Z' });
        assert.equal(coolHealth.modelCooldownCount, 1);
        const modelCoolHealth = anomalies.json.health.find(account => account.id === 'acc_model_cool');
        assert.equal(modelCoolHealth.accountCooldownUntil, null);
        assert.deepEqual(modelCoolHealth.modelCooldowns, { 'claude-opus-4-7-max': '2026-05-25T00:07:00.000Z' });
        assert.equal(modelCoolHealth.modelCooldownCount, 1);
        assert.equal(JSON.stringify(anomalies.json).includes('secret-token'), false);

        const models = await jsonFetch(`${base}/dashboard/api/models`);
        const coolModelView = models.json.accounts.find(account => account.id === 'acc_cool');
        assert.ok(coolModelView.model_matrix.available.includes('claude-sonnet-4-6'));
        assert.ok(coolModelView.model_matrix.blocked.includes('claude-opus-4-6'));
        assert.ok(coolModelView.model_matrix.cooldown.includes('claude-sonnet-4'));

        const clear = await jsonFetch(`${base}/dashboard/api/accounts/acc_cool/clear-cooldowns`, { method: 'POST' });
        assert.equal(clear.status, 200);
        assert.equal(clear.json.account.cooldownUntil, null);
        assert.deepEqual(clear.json.account.modelCooldowns, {});
        assert.equal(clear.json.account.lastError, null);

        const reset = await jsonFetch(`${base}/dashboard/api/accounts/acc_auth/reset-errors`, { method: 'POST' });
        assert.equal(reset.status, 200);
        assert.equal(reset.json.account.errorCount, 0);
        assert.equal(reset.json.account.lastError, null);
        assert.equal(reset.json.account.lastAuthErrorAt, null);

        const maintenance = await jsonFetch(`${base}/dashboard/api/maintenance/run`, {
          method: 'POST',
          body: JSON.stringify({ task: 'staleInflight' }),
        });
        assert.equal(maintenance.status, 200);
        assert.equal(maintenance.json.task, 'staleInflight');
        assert.equal(maintenance.json.result.cleaned, 1);

        const accounts = await jsonFetch(`${base}/dashboard/api/accounts`);
        const stale = accounts.json.accounts.find(account => account.id === 'acc_stale');
        assert.equal(stale.runtime.inflight, 0);

        const invalidMaintenance = await jsonFetch(`${base}/dashboard/api/maintenance/run?task=not-a-task`, { method: 'POST' });
        assert.equal(invalidMaintenance.status, 400);
        assert.equal(invalidMaintenance.json.code, 'maintenance_task_invalid');
      });
    } finally {
      backend.close();
    }
  });

  it('rejects API key and token imports on the dashboard endpoint', async () => {
    await withServer(makeBackend(), async (base) => {
      const apiKey = await jsonFetch(`${base}/dashboard/api/accounts`, {
        method: 'POST',
        body: JSON.stringify({ api_key: 'secret-key' }),
      });
      assert.equal(apiKey.status, 400);
      assert.match(apiKey.json.error, /email and password/);

      const token = await jsonFetch(`${base}/dashboard/api/accounts`, {
        method: 'POST',
        body: JSON.stringify({ token: 'windsurf-token' }),
      });
      assert.equal(token.status, 400);
      assert.match(token.json.error, /email and password/);
    });
  });

  it('keeps auth route compatibility', async () => {
    await withServer(makeBackend(), async (base) => {
      const add = await jsonFetch(`${base}/auth/login`, {
        method: 'POST',
        body: JSON.stringify({ email: 'auth@example.com', password: 'windsurf-password' }),
      });
      assert.equal(add.status, 200);
      assert.equal(add.json.account.method, 'email');

      const list = await jsonFetch(`${base}/auth/accounts`);
      assert.equal(list.status, 200);
      assert.equal(list.json.accounts.length, 1);

      const status = await jsonFetch(`${base}/auth/status`);
      assert.equal(status.status, 200);
      assert.equal(status.json.total, 1);
      assert.equal(status.json.authenticated, true);
    });
  });

  it('keeps auth status authenticated when an active account is temporarily RPM full', async () => {
    const now = new Date('2026-05-20T00:00:00Z');
    const account = {
      id: 'acc_rpm_full',
      status: 'active',
      tier: 'unknown',
      jwt: 'jwt.test',
      _rpmHistory: Array.from({ length: 20 }, (_, index) => ({ id: String(index), at: now.getTime() })),
    };
    const backend = createWindsurfConnectPoolBackend({
      accounts: [account],
      clock: () => now,
      async fetchImpl() {
        throw new Error('not used');
      },
    });

    await withServer(backend, async (base) => {
      const status = await jsonFetch(`${base}/auth/status`);

      assert.equal(status.status, 200);
      assert.equal(status.json.authenticated, true);
      assert.equal(status.json.active, 1);
      assert.equal(status.json.eligible, 0);
    });
  });
});
