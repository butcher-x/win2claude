import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createProxyServer } from '../src/server.js';
import {
  WINDSURF_AUTH_RPC,
  WindsurfAuthClient,
  isJwtExpired,
  jwtExp,
  parseJsonUserStatus,
  parseRateLimit,
} from '../src/backends/windsurf-auth-client.js';
import { createWindsurfConnectPoolBackend } from '../src/backends/windsurf-connect-pool.js';
import { encodeConnectFrame, gzipPayload } from '../src/protocol/windsurf/connect-frame.js';
import {
  writeStringField,
  writeVarintField,
} from '../src/protocol/windsurf/protobuf-wire.js';

const NOW = new Date('2026-05-20T00:00:00Z');

describe('Windsurf auth/probe client', () => {
  it('extracts JWT from mocked GetUserJwt application/proto response', async () => {
    const fetchImpl = mockAuthFetch({
      [WINDSURF_AUTH_RPC.GET_USER_JWT]: writeStringField(1, 'jwt.fresh.value'),
    });
    const client = new WindsurfAuthClient({ fetchImpl, upstreamBaseUrl: 'https://mock.windsurf' });

    assert.equal(await client.getUserJwt({ userId: 'user_1' }), 'jwt.fresh.value');
  });

  it('accepts already-decoded gzip application/proto bodies from fetch', async () => {
    const fetchImpl = mockAuthFetch({
      [WINDSURF_AUTH_RPC.GET_USER_JWT]: writeStringField(1, 'jwt.decoded.value'),
    }, [], { decodedGzipResponse: true });
    const client = new WindsurfAuthClient({ fetchImpl, upstreamBaseUrl: 'https://mock.windsurf' });

    assert.equal(await client.getUserJwt({ credentials: { sessionToken: 'devin-session-token$test' } }), 'jwt.decoded.value');
  });

  it('keeps compatibility with Connect-framed auth responses in tests', async () => {
    const fetchImpl = mockAuthFetch({
      [WINDSURF_AUTH_RPC.GET_USER_JWT]: writeStringField(1, 'jwt.connect.value'),
    }, [], { connect: true });
    const client = new WindsurfAuthClient({ fetchImpl, upstreamBaseUrl: 'https://mock.windsurf' });

    assert.equal(await client.getUserJwt({ credentials: { sessionToken: 'devin-session-token$test' } }), 'jwt.connect.value');
  });

  it('parses CheckUserMessageRateLimit remaining fields', () => {
    const rate = parseRateLimit(Buffer.concat([
      writeVarintField(1, 1),
      writeVarintField(3, 42),
      writeVarintField(4, 99),
    ]));

    assert.equal(rate.allowed, true);
    assert.equal(rate.remaining.daily, 42);
    assert.equal(rate.remaining.weekly, 99);
  });

  it('parses JSON GetUserStatus plan status and model config data', () => {
    const status = parseJsonUserStatus({
      userStatus: {
        name: 'json-user',
        email: 'json@example.com',
        planStatus: {
          planInfo: {
            planName: 'Trial',
            monthlyPromptCredits: 10000,
          },
          availablePromptCredits: 7500,
          weeklyQuotaRemainingPercent: 46,
          dailyQuotaResetAtUnix: '1779350400',
          weeklyQuotaResetAtUnix: '1779609600',
        },
        cascadeModelConfigData: {
          clientModelConfigs: [
            { modelUid: 'claude-opus-4-7-medium' },
            { modelUid: 'claude-sonnet-4-6' },
          ],
        },
      },
    }, { fetchedAt: 123 });

    assert.equal(status.tier, 'Trial');
    assert.equal(status.credits.planName, 'Trial');
    assert.equal(status.credits.weeklyPercent, 46);
    assert.equal(status.credits.dailyPercent, null);
    assert.equal(status.credits.prompt.limit, 100);
    assert.equal(status.credits.prompt.remaining, 75);
    assert.equal(status.credits.percent, 46);
    assert.deepEqual(status.models, ['claude-opus-4-7-medium', 'claude-sonnet-4-6']);
  });

  it('uses JSON GetUserStatus as the only tier and quota source', async () => {
    const fetchImpl = async (url, init = {}) => {
      assert.equal(new URL(url).pathname, WINDSURF_AUTH_RPC.GET_USER_STATUS);
      assert.equal(init.headers['content-type'], 'application/json');
      return new Response(JSON.stringify({
        userStatus: {
          name: 'json-user',
          email: 'json@example.com',
          planStatus: {
            planInfo: { planName: 'Trial', monthlyPromptCredits: 10000 },
            availablePromptCredits: 10000,
            weeklyQuotaRemainingPercent: 45,
          },
          cascadeModelConfigData: {
            clientModelConfigs: [{ modelUid: 'claude-opus-4-7-xhigh' }],
          },
        },
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const client = new WindsurfAuthClient({
      fetchImpl,
      upstreamBaseUrl: 'https://mock.windsurf',
      statusBaseUrls: ['https://mock.windsurf'],
      clock: () => NOW,
    });

    const status = await client.getUserStatus({ credentials: { sessionToken: 'devin-session-token$test' } });

    assert.equal(status.tier, 'Trial');
    assert.equal(status.credits.weeklyPercent, 45);
    assert.deepEqual(status.models, ['claude-opus-4-7-xhigh']);
  });

  it('refreshes expired JWT before probe and updates account metadata', async () => {
    const expired = jwtWithExp(Math.floor(NOW.getTime() / 1000) - 10);
    const fresh = jwtWithExp(Math.floor(NOW.getTime() / 1000) + 3600);
    const calls = [];
    const protoFetch = mockAuthFetch({
      [WINDSURF_AUTH_RPC.GET_USER_JWT]: writeStringField(1, fresh),
      [WINDSURF_AUTH_RPC.GET_MODEL_STATUSES]: writeStringField(1, 'claude-opus-4-6'),
      [WINDSURF_AUTH_RPC.CHECK_USER_MESSAGE_RATE_LIMIT]: Buffer.concat([
        writeVarintField(1, 1),
        writeVarintField(3, 7),
        writeVarintField(4, 8),
      ]),
    }, calls);
    const fetchImpl = async (url, init = {}) => {
      const path = new URL(url).pathname;
      if (path === WINDSURF_AUTH_RPC.GET_USER_STATUS) {
        calls.push(url);
        assert.equal(init.headers['content-type'], 'application/json');
        return new Response(JSON.stringify({
          userStatus: {
            name: 'mock-user',
            email: 'mock@example.com',
            planStatus: {
              planInfo: { planName: 'Pro', monthlyPromptCredits: 10000 },
              availablePromptCredits: 9000,
              weeklyQuotaRemainingPercent: 90,
            },
            cascadeModelConfigData: {
              clientModelConfigs: [{ modelUid: 'claude-opus-4-6' }],
            },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return protoFetch(url, init);
    };
    const client = new WindsurfAuthClient({
      fetchImpl,
      upstreamBaseUrl: 'https://mock.windsurf',
      statusBaseUrls: ['https://mock.windsurf'],
      clock: () => NOW,
    });
    const probe = await client.probeAccount({
      id: 'acc_1',
      status: 'pending',
      credentials: { jwt: expired, sessionToken: 'devin-session-token$expired' },
    });

    assert.equal(probe.account.status, 'active');
    assert.equal(probe.account.credentials.jwt, fresh);
    assert.equal(probe.account.tier, 'Pro');
    assert.deepEqual(probe.account.capabilities.models, ['claude-opus-4-6']);
    assert.deepEqual(probe.account.capabilities.raw_model_uids, ['claude-opus-4-6']);
    assert.deepEqual(probe.account.capabilities.get_user_status_model_uids, ['claude-opus-4-6']);
    assert.deepEqual(probe.account.capabilities.get_model_statuses_model_uids, ['claude-opus-4-6']);
    assert.equal(calls.some(url => url.endsWith(WINDSURF_AUTH_RPC.GET_USER_JWT)), true);
  });

  it('imports email/password accounts by logging in and probing session token', async () => {
    const backend = createWindsurfConnectPoolBackend({
      accounts: [],
      accountStore: false,
      loginClient: {
        async login(email, password) {
          assert.equal(email, 'login@example.com');
          assert.equal(password, 'correct-password');
          return {
            email,
            sessionToken: 'devin-session-token$abc.def.ghi',
            apiKey: 'devin-session-token$abc.def.ghi',
            accountId: 'account-123',
            source: 'new',
          };
        },
      },
      authClient: {
        async probeAccount(account) {
          assert.equal(account.credentials.sessionToken, 'devin-session-token$abc.def.ghi');
          return {
            account: {
              ...account,
              status: 'active',
              tier: 'Trial',
              credentials: {
                ...account.credentials,
                jwt: 'jwt.fresh.value',
              },
              credits: { planName: 'Trial' },
              capabilities: { models: ['claude-opus-4-6'] },
              lastProbeAt: NOW.toISOString(),
            },
          };
        },
      },
      fetchImpl: async () => { throw new Error('not used'); },
      clock: () => NOW,
    });
    const server = createProxyServer({ backend });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/dashboard/api/accounts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'login@example.com', password: 'correct-password' }),
      });
      const body = await res.json();
      const encoded = JSON.stringify(body);
      assert.equal(res.status, 200);
      assert.equal(body.account.status, 'active');
      assert.equal(body.account.tier, 'Trial');
      assert.equal(body.account.token_masked, 'devi....ghi');
      assert.equal(encoded.includes('correct-password'), false);
      assert.equal(encoded.includes('devin-session-token$abc.def.ghi'), false);
      assert.equal(encoded.includes('jwt.fresh.value'), false);
      assert.equal(backend.accounts[0].credentials.sessionToken, 'devin-session-token$abc.def.ghi');
      assert.equal(backend.accounts[0].credentials.jwt, 'jwt.fresh.value');
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('marks backend accounts auth_error on invalid auth probe', async () => {
    const account = { id: 'acc_bad', email: 'bad@example.com', status: 'active', credentials: { jwt: 'bad' } };
    const backend = createWindsurfConnectPoolBackend({
      accounts: [account],
      authClient: {
        async probeAccount() {
          const error = new Error('expired token');
          error.status = 401;
          throw error;
        },
      },
      fetchImpl: async () => { throw new Error('not used'); },
      clock: () => NOW,
    });

    const result = await backend.probeAccount('acc_bad');
    assert.equal(result.status, 401);
    assert.equal(account.status, 'auth_error');
    assert.equal(account.lastError.type, 'auth_error');
  });

  it('keeps public account JSON free of JWT and password after dashboard probe', async () => {
    const account = {
      id: 'acc_probe',
      email: 'probe@example.com',
      status: 'active',
      credentials: { password: 'secret-password', jwt: 'jwt.secret.value' },
    };
    const backend = createWindsurfConnectPoolBackend({
      accounts: [account],
      authClient: {
        async probeAccount(source) {
          return {
            account: {
              ...source,
              status: 'active',
              tier: 'Trial',
              credits: { planName: 'Trial' },
              capabilities: { models: ['claude-opus-4-6'] },
              lastProbeAt: NOW.toISOString(),
            },
          };
        },
      },
      fetchImpl: async () => { throw new Error('not used'); },
      clock: () => NOW,
    });
    const server = createProxyServer({ backend });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/dashboard/api/accounts/acc_probe/probe`, { method: 'POST' });
      const body = await res.json();
      const encoded = JSON.stringify(body);
      assert.equal(res.status, 200);
      assert.equal(encoded.includes('secret-password'), false);
      assert.equal(encoded.includes('jwt.secret.value'), false);
      assert.equal(body.account.tier, 'Trial');
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('parses JWT exp without logging or persisting it', () => {
    const token = jwtWithExp(12345);
    assert.equal(jwtExp(token), 12345);
    assert.equal(isJwtExpired(token, new Date(12_345_000 + 61_000)), true);
  });
});

function mockAuthFetch(responses, calls = [], options = {}) {
  return async (url, init = {}) => {
    calls.push(url);
    const path = new URL(url).pathname;
    const payload = responses[path] || Buffer.alloc(0);
    if (options.connect) {
      return new Response(await connectBody(payload), {
        status: 200,
        headers: { 'content-type': 'application/connect+proto' },
      });
    }
    assert.equal(init.headers['content-type'], 'application/proto');
    assert.equal(init.headers['content-encoding'], 'gzip');
    if (options.decodedGzipResponse) {
      return new Response(payload, {
        status: 200,
        headers: { 'content-type': 'application/proto', 'content-encoding': 'gzip' },
      });
    }
    return new Response(await gzipPayload(payload), {
      status: 200,
      headers: { 'content-type': 'application/proto', 'content-encoding': 'gzip' },
    });
  };
}

async function connectBody(payload) {
  return Buffer.concat([
    encodeConnectFrame(await gzipPayload(payload), { compressed: true }),
    encodeConnectFrame(Buffer.from('{}'), { flags: 0x03 }),
  ]);
}

function jwtWithExp(exp) {
  const header = base64Url(JSON.stringify({ alg: 'none', typ: 'JWT' }));
  const payload = base64Url(JSON.stringify({ exp }));
  return `${header}.${payload}.sig`;
}

function base64Url(value) {
  return Buffer.from(value).toString('base64url');
}
