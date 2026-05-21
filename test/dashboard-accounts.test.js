import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createProxyServer } from '../src/server.js';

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
      assert.match(text, /探测全部/);
      assert.match(text, /刷新余额/);
      assert.match(text, /模型/);
    });
  });

  it('serves dashboard static CSS and module JavaScript with no-store caching', async () => {
    await withServer(makeBackend(), async (base) => {
      const css = await fetch(`${base}/dashboard/styles.css`);
      const main = await fetch(`${base}/dashboard/main.js`);
      const accounts = await fetch(`${base}/dashboard/accounts.js`);

      assert.equal(css.status, 200);
      assert.match(css.headers.get('content-type'), /text\/css/);
      assert.equal(css.headers.get('cache-control'), 'no-store');
      assert.match(await css.text(), /\.shell/);

      assert.equal(main.status, 200);
      assert.match(main.headers.get('content-type'), /javascript/);
      assert.match(await main.text(), /initAccountsDashboard/);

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
});
