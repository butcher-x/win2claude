import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createProxyServer } from '../src/server.js';
import { createWindsurfConnectPoolBackend } from '../src/backends/windsurf-connect-pool.js';

async function startServer(backend) {
  const server = createProxyServer({ backend });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

async function jsonFetch(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, json: text ? JSON.parse(text) : null };
}

function makeBackend() {
  return createWindsurfConnectPoolBackend({
    accounts: [],
    accountStore: false,
    useDefaultStore: false,
    useDefaultLogger: false,
  });
}

describe('dashboard log routes', () => {
  it('returns recent in-memory log entries', async () => {
    const backend = makeBackend();
    backend.logger.info('seed api log', { type: 'api', requestId: 'req_seed' });
    const server = await startServer(backend);
    try {
      const res = await jsonFetch(`${server.base}/dashboard/api/logs?level=info&limit=10`);
      assert.equal(res.status, 200);
      assert.equal(res.json.logs.length, 1);
      assert.equal(res.json.logs[0].msg, 'seed api log');
      assert.equal(res.json.logs[0].ctx.requestId, 'req_seed');
    } finally {
      await server.close();
      backend.close();
    }
  });

  it('logs completed request error context, not just the upstream code', async () => {
    const backend = makeBackend();
    backend.recordMessageResult({
      kind: 'json',
      status: 429,
      body: {
        error: {
          type: 'rate_limit_error',
          code: 'permission_denied',
          message: 'all API providers are over their global rate limit for trial users',
          account_pool_reason: 'model_rate_limited',
          fallback_model: 'claude-sonnet-4.6',
          retry_after_ms: 60000,
          details: [{
            account_id: 'acc_1',
            status: 'active',
            error_type: 'rate_limited',
            message: 'all API providers are over their global rate limit for trial users',
            upstream_status: 429,
            upstream_code: 'permission_denied',
            model_cooldown_until: '2026-05-25T14:00:00.000Z',
          }],
        },
      },
      meta: {
        windModel: {
          externalModel: 'claude-opus-4.7',
          modelUid: 'claude-opus-4-7-max',
          effort: 'max',
          effort_applied: true,
        },
        previous_failures: [{
          kind: 'connect_error',
          class: 'rate_limit',
          error: {
            status: 429,
            type: 'rate_limit_error',
            code: 'permission_denied',
            message: 'trial providers globally limited',
          },
        }],
      },
    }, {
      ir: { model: 'claude-opus-4-7[1m]', effort: 'max' },
      startedAt: Date.now(),
      requestId: 'req_error_context',
    });
    const logs = await backend.listLogs({ limit: 1 });
    const entry = logs.body.logs[0];
    assert.equal(entry.level, 'warn');
    const ctx = entry.ctx;
    assert.equal(ctx.model, 'claude-opus-4-7-max');
    assert.equal(ctx.requested_model, 'claude-opus-4-7[1m]');
    assert.equal(ctx.effort, 'max');
    assert.equal(ctx.windsurf_uid, 'claude-opus-4-7-max');
    assert.equal(ctx.effort_applied, true);
    assert.equal(ctx.code, 'permission_denied');
    assert.equal(ctx.error_type, 'rate_limit_error');
    assert.match(ctx.error_message, /global rate limit/);
    assert.equal(ctx.account_pool_reason, 'model_rate_limited');
    assert.equal(ctx.fallback_model, 'claude-sonnet-4.6');
    assert.equal(ctx.retry_after_ms, 60000);
    assert.equal(ctx.error_details_count, 1);
    assert.equal(ctx.error_details[0].upstream_code, 'permission_denied');
    assert.equal(ctx.error_details[0].model_cooldown_until, '2026-05-25T14:00:00.000Z');
    assert.equal(ctx.previous_failures_count, 1);
    assert.equal(ctx.previous_failures[0].class, 'rate_limit');
    assert.match(ctx.previous_failures[0].message, /trial providers/);
    backend.close();
  });

  it('logs server-received effort on request start', async () => {
    const backend = makeBackend();
    const server = await startServer(backend);
    try {
      const res = await fetch(`${server.base}/v1/messages`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer test',
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'claude-opus-4-7[1m]',
          max_tokens: 16,
          output_config: { effort: 'max' },
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      assert.equal(res.ok, false);

      const logs = await backend.listLogs({ limit: 5 });
      const started = logs.body.logs.find(entry => entry.msg === 'message request started');
      assert.ok(started);
      assert.equal(started.ctx.model, 'claude-opus-4-7[1m]');
      assert.equal(started.ctx.effort, 'max');
      assert.equal(started.ctx.raw_effort, 'max');
      assert.equal(started.ctx.thinking_enabled, false);
    } finally {
      await server.close();
      backend.close();
    }
  });

  it('logs policy blocks as warnings and upstream failures as errors', async () => {
    const backend = makeBackend();
    backend.recordMessageResult({
      kind: 'json',
      status: 403,
      body: {
        error: {
          type: 'permission_error',
          code: 'policy_blocked',
          message: 'Request blocked by local model access policy',
        },
      },
    }, { ir: { model: 'claude-opus-4-7' }, requestId: 'req_policy' });
    backend.recordMessageResult({
      kind: 'json',
      status: 503,
      body: {
        error: {
          type: 'api_error',
          code: 'upstream_unavailable',
          message: 'Windsurf upstream transport failed',
        },
      },
    }, { ir: { model: 'claude-sonnet-4.6' }, requestId: 'req_upstream' });

    const logs = await backend.listLogs({ limit: 2 });
    assert.equal(logs.body.logs[0].level, 'warn');
    assert.equal(logs.body.logs[0].ctx.code, 'policy_blocked');
    assert.match(logs.body.logs[0].ctx.error_message, /local model access/);
    assert.equal(logs.body.logs[1].level, 'error');
    assert.equal(logs.body.logs[1].ctx.code, 'upstream_unavailable');
    assert.match(logs.body.logs[1].ctx.error_message, /transport failed/);
    const stats = await backend.getStatsSnapshot();
    assert.equal(stats.body.policyBlockedCount, 1);
    backend.close();
  });

  it('does not attach stale error context to successful request logs', async () => {
    const backend = makeBackend();
    backend.recordMessageResult({
      kind: 'json',
      status: 200,
      body: {
        type: 'message',
        usage: { input_tokens: 2, output_tokens: 3 },
      },
    }, { ir: { model: 'claude-sonnet-4.6' }, requestId: 'req_success' });

    const logs = await backend.listLogs({ limit: 1 });
    const entry = logs.body.logs[0];
    assert.equal(entry.level, 'info');
    assert.equal(entry.ctx.ok, true);
    assert.equal(entry.ctx.status, 200);
    assert.equal(Object.hasOwn(entry.ctx, 'error_message'), false);
    assert.equal(Object.hasOwn(entry.ctx, 'error_details'), false);
    backend.close();
  });

  it('logs request rejections that happen before backend execution', async () => {
    const backend = makeBackend();
    const server = await startServer(backend);
    try {
      const invalidJson = await fetch(`${server.base}/v1/messages`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer test',
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        body: '{"model":',
      });
      assert.equal(invalidJson.status, 400);

      const unsupported = await fetch(`${server.base}/v1/messages`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer test',
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'claude-opus-4-7',
          max_tokens: 16,
          messages: [{ role: 'user', content: 'hi' }],
          unknown_field: true,
        }),
      });
      assert.equal(unsupported.status, 400);

      const logs = await backend.listLogs({ limit: 2 });
      assert.equal(logs.body.logs.length, 2);
      assert.equal(logs.body.logs[0].level, 'warn');
      assert.equal(logs.body.logs[0].msg, 'message request rejected');
      assert.equal(logs.body.logs[0].ctx.code, 'invalid_json');
      assert.match(logs.body.logs[0].ctx.error_message, /valid JSON/);
      assert.equal(logs.body.logs[1].level, 'warn');
      assert.equal(logs.body.logs[1].msg, 'message request rejected');
      assert.equal(logs.body.logs[1].ctx.status, 400);
      assert.match(logs.body.logs[1].ctx.error_message, /Unknown Anthropic field/);
    } finally {
      await server.close();
      backend.close();
    }
  });

  it('streams logs as SSE with retry frame and replay', async () => {
    const backend = makeBackend();
    backend.logger.info('stream replay', { type: 'api', requestId: 'req_stream' });
    const server = await startServer(backend);
    const controller = new AbortController();
    try {
      const res = await fetch(`${server.base}/dashboard/api/logs/stream?replayLast=1`, { signal: controller.signal });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type'), /text\/event-stream/);
      const reader = res.body.getReader();
      const { value } = await reader.read();
      const chunk = Buffer.from(value).toString('utf8');
      assert.match(chunk, /^retry: 3000\n\n/);
      assert.match(chunk, /event: log\n/);
      assert.match(chunk, /stream replay/);
      controller.abort();
      await reader.cancel().catch(() => {});
    } finally {
      controller.abort();
      await server.close();
      backend.close();
    }
  });

  it('exports logs as jsonl attachments', async () => {
    const backend = makeBackend();
    backend.logger.warn('exported warning', { type: 'system', subsystem: 'test' });
    const server = await startServer(backend);
    try {
      const res = await fetch(`${server.base}/dashboard/api/logs/export?type=all&format=jsonl`);
      const text = await res.text();
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type'), /application\/x-ndjson/);
      assert.match(res.headers.get('content-disposition'), /attachment; filename="win2claude-logs-/);
      const line = JSON.parse(text.trim());
      assert.equal(line.level, 'warn');
      assert.equal(line.msg, 'exported warning');
      assert.equal(line.ctx.subsystem, 'test');
    } finally {
      await server.close();
      backend.close();
    }
  });
});
