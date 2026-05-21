import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createProxyServer } from '../src/server.js';
import {
  anthropicErrorBody,
  anthropicErrorFromStatus,
  normalizeAnthropicErrorType,
} from '../src/protocol/anthropic/errors.js';

async function withServer(resultFactory, fn) {
  const backend = {
    name: 'error-test-backend',
    health: () => ({ backend: 'error-test-backend' }),
    async listModels() {
      return { kind: 'json', status: 200, body: { object: 'list', data: [] } };
    },
    async messages(args) {
      return resultFactory(args);
    },
  };
  const server = createProxyServer({ backend });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

async function post(base, body, headers = {}) {
  const res = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer test',
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

function baseBody(extra = {}) {
  return {
    model: 'claude-opus-4.6',
    max_tokens: 64,
    messages: [{ role: 'user', content: 'ping' }],
    ...extra,
  };
}

describe('Anthropic error model', () => {
  it('normalizes all supported Anthropic error categories', () => {
    assert.equal(normalizeAnthropicErrorType('invalid_request_error', 400), 'invalid_request_error');
    assert.equal(normalizeAnthropicErrorType('auth_error', 401), 'authentication_error');
    assert.equal(normalizeAnthropicErrorType('forbidden', 403), 'permission_error');
    assert.equal(normalizeAnthropicErrorType('missing', 404), 'not_found_error');
    assert.equal(normalizeAnthropicErrorType('rate_limit_exceeded', 429), 'rate_limit_error');
    assert.equal(normalizeAnthropicErrorType('upstream', 500), 'api_error');
    assert.equal(normalizeAnthropicErrorType('overloaded', 529), 'overloaded_error');
    assert.equal(normalizeAnthropicErrorType('model_error', 502), 'model_error');
  });

  it('wraps backend error bodies in Anthropic envelope shape', () => {
    const error = anthropicErrorFromStatus(429, {
      error: { type: 'rate_limit_exceeded', message: 'quota exhausted' },
    });

    assert.deepEqual(anthropicErrorBody(error), {
      type: 'error',
      error: {
        type: 'rate_limit_error',
        message: 'quota exhausted',
        code: 'rate_limit_exceeded',
      },
    });
  });

  it('returns parser 400 errors in Anthropic shape', async () => {
    await withServer(async () => {
      throw new Error('should not hit backend');
    }, async (base) => {
      const res = await post(base, '{"model":', {});
      assert.equal(res.status, 400);
      assert.equal(res.json.type, 'error');
      assert.equal(res.json.error.type, 'invalid_request_error');
      assert.equal(res.json.error.code, 'invalid_json');
    });
  });

  it('returns unsupported request errors in Anthropic shape', async () => {
    await withServer(async () => {
      throw new Error('should not hit backend');
    }, async (base) => {
      const res = await post(base, baseBody({ container: { type: 'auto' } }));
      assert.equal(res.status, 400);
      assert.equal(res.json.error.type, 'invalid_request_error');
      assert.equal(res.json.error.code, 'unsupported_field');
    });
  });

  it('maps backend rate limits to rate_limit_error', async () => {
    await withServer(async () => ({
      kind: 'json',
      status: 429,
      body: { error: { type: 'rate_limit_exceeded', message: 'quota exhausted' } },
    }), async (base) => {
      const res = await post(base, baseBody());
      assert.equal(res.status, 429);
      assert.equal(res.json.error.type, 'rate_limit_error');
      assert.equal(res.json.error.message, 'quota exhausted');
    });
  });

  it('maps backend auth failures to authentication_error', async () => {
    await withServer(async () => ({
      kind: 'json',
      status: 401,
      body: { error: { type: 'auth_error', message: 'expired token' } },
    }), async (base) => {
      const res = await post(base, baseBody());
      assert.equal(res.status, 401);
      assert.equal(res.json.error.type, 'authentication_error');
      assert.equal(res.json.error.message, 'expired token');
    });
  });

  it('maps backend unavailable exceptions to api_error', async () => {
    await withServer(async () => {
      const error = new Error('connect ECONNREFUSED 127.0.0.1:3003');
      error.code = 'ECONNREFUSED';
      throw error;
    }, async (base) => {
      const res = await post(base, baseBody());
      assert.equal(res.status, 503);
      assert.equal(res.json.error.type, 'api_error');
      assert.equal(res.json.error.code, 'upstream_unavailable');
    });
  });

  it('maps backend timeouts to api_error with timeout code', async () => {
    await withServer(async () => {
      const error = new Error('request timed out');
      error.name = 'AbortError';
      throw error;
    }, async (base) => {
      const res = await post(base, baseBody());
      assert.equal(res.status, 504);
      assert.equal(res.json.error.type, 'api_error');
      assert.equal(res.json.error.code, 'upstream_timeout');
    });
  });
});
