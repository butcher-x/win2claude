import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createProxyServer } from '../src/server.js';
import { parseAnthropicSse, reconstructAnthropicStream } from '../src/protocol/anthropic/stream.js';
import { createModelBackend } from '../src/backends/registry.js';

function makeMessage(text = 'pong') {
  return {
    id: 'msg_backend',
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text }],
    model: 'claude-opus-4.6',
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  };
}

async function withBackend(backend, fn) {
  const server = createProxyServer({ backend });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

async function post(base, body) {
  const res = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer test',
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, json: tryJson(text) };
}

function tryJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function baseBody(overrides = {}) {
  return {
    model: 'claude-opus-4.6',
    max_tokens: 128,
    messages: [{ role: 'user', content: 'hi' }],
    ...overrides,
  };
}

describe('model backend architecture', () => {
  it('can serve messages and models without an HTTP upstream', async () => {
    const seen = {};
    const backend = {
      name: 'test-backend',
      health: () => ({ backend: 'test-backend', mode: 'in-process' }),
      async listModels() {
        return {
          kind: 'json',
          status: 200,
          body: { object: 'list', data: [{ id: 'claude-opus-4.6', object: 'model' }] },
        };
      },
      async messages({ body, ir }) {
        seen.body = body;
        seen.ir = ir;
        return { kind: 'json', status: 200, body: makeMessage('backend pong') };
      },
    };

    await withBackend(backend, async (base) => {
      const health = await fetch(`${base}/health`).then(r => r.json());
      assert.equal(health.backend, 'test-backend');

      const models = await fetch(`${base}/v1/models`).then(r => r.json());
      assert.equal(models.data[0].id, 'claude-opus-4.6');

      const res = await post(base, baseBody());
      assert.equal(res.status, 200);
      assert.equal(res.json.content[0].text, 'backend pong');
      assert.equal(seen.body.model, 'claude-opus-4.6');
    });
  });

  it('rejects unsupported fields before backend execution', async () => {
    let hit = false;
    const backend = {
      name: 'test-backend',
      health: () => ({ backend: 'test-backend', mode: 'in-process' }),
      async listModels() {
        return { kind: 'json', status: 200, body: { object: 'list', data: [] } };
      },
      async messages() {
        hit = true;
        return { kind: 'json', status: 200, body: makeMessage('should not run') };
      },
    };

    await withBackend(backend, async (base) => {
      const res = await post(base, baseBody({ user_profile_id: 'profile-1' }));
      assert.equal(res.status, 400);
      assert.equal(res.json.error.code, 'unsupported_field');
      assert.equal(res.json.error.param, 'user_profile_id');
      assert.equal(hit, false);
    });
  });

  it('can delegate streaming directly to an in-process backend', async () => {
    const backend = {
      name: 'stream-backend',
      health: () => ({ backend: 'stream-backend' }),
      async listModels() {
        return { kind: 'json', status: 200, body: { object: 'list', data: [] } };
      },
      async messages() {
        return {
          kind: 'stream-handler',
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
          async handler(res) {
            const msg = makeMessage('stream pong');
            res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { ...msg, content: [], stop_reason: null } })}\n\n`);
            res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
            res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'stream pong' } })}\n\n`);
            res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
            res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: msg.usage })}\n\n`);
            res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
            res.end();
          },
        };
      },
    };

    await withBackend(backend, async (base) => {
      const res = await post(base, baseBody({ stream: true }));
      assert.equal(res.status, 200);
      const msg = reconstructAnthropicStream(parseAnthropicSse(res.text));
      assert.equal(msg.content[0].text, 'stream pong');
    });
  });

  it('returns Anthropic api_error for unsupported backend result kinds', async () => {
    const cases = [
      { name: 'missing kind', result: undefined, code: 'unsupported_backend_result' },
      { name: 'unknown kind', result: { kind: 'blob', status: 200 }, code: 'unsupported_backend_result' },
      { name: 'stream handler without handler', result: { kind: 'stream-handler', status: 200 }, code: 'invalid_backend_result' },
      { name: 'http response without response', result: { kind: 'http-response' }, code: 'invalid_backend_result' },
    ];

    for (const item of cases) {
      const backend = {
        name: `invalid-${item.name}`,
        health: () => ({ backend: 'invalid' }),
        async listModels() {
          return { kind: 'json', status: 200, body: { object: 'list', data: [] } };
        },
        async messages() {
          return item.result;
        },
      };

      await withBackend(backend, async (base) => {
        const res = await post(base, baseBody());
        assert.equal(res.status, 502, item.name);
        assert.equal(res.json.type, 'error', item.name);
        assert.equal(res.json.error.type, 'api_error', item.name);
        assert.equal(res.json.error.code, item.code, item.name);
      });
    }
  });

  it('validates /v1/models backend result shapes', async () => {
    const backend = {
      name: 'invalid-models-backend',
      health: () => ({ backend: 'invalid-models-backend' }),
      async listModels() {
        return { kind: 'stream-handler', status: 200, async handler() {} };
      },
      async messages() {
        return { kind: 'json', status: 200, body: makeMessage('ok') };
      },
    };

    await withBackend(backend, async (base) => {
      const res = await fetch(`${base}/v1/models`);
      const json = await res.json();
      assert.equal(res.status, 502);
      assert.equal(json.type, 'error');
      assert.equal(json.error.code, 'unsupported_backend_result');
    });
  });

  it('defaults to the Windsurf Connect pool backend', async () => {
    const backend = createModelBackend();
    assert.equal(backend.name, 'windsurf-connect-pool');
    assert.equal(backend.health().mode, 'connect-pool');
  });

  it('exposes observability and capability surface for the dashboard', async () => {
    const backend = createModelBackend();
    assert.equal(typeof backend.getOverview, 'function');
    assert.equal(typeof backend.getStatsSnapshot, 'function');
    assert.equal(typeof backend.resetStats, 'function');
    assert.equal(typeof backend.listLogs, 'function');
    assert.equal(typeof backend.streamLogs, 'function');
    assert.equal(typeof backend.exportLogs, 'function');
    assert.equal(typeof backend.subscribeLogs, 'function');
    assert.equal(typeof backend.capabilities, 'function');

    const overview = await backend.getOverview();
    assert.equal(overview.kind, 'json');
    assert.equal(overview.body.backend, 'windsurf-connect-pool');
    assert.equal(overview.body.lsStatus, 'n/a');
    assert.equal(overview.body.anomalyCount, 0);
    assert.equal(overview.body.droughtMode, false);
    assert.equal(overview.body.capabilities.languageServer, false);
    assert.equal(overview.body.capabilities.cascadeReuse, false);

    const stats = await backend.getStatsSnapshot();
    assert.equal(stats.kind, 'json');
    assert.equal(stats.body.totalRequests, 0);

    const logs = await backend.listLogs({ limit: 10 });
    assert.equal(logs.kind, 'json');
    assert.equal(Array.isArray(logs.body.logs), true);
  });
});
