import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProxyServer } from '../src/server.js';
import { parseAnthropicSse, reconstructAnthropicStream } from '../src/protocol/anthropic/stream.js';

function makeMessage(content, extra = {}) {
  return {
    id: 'msg_upstream',
    type: 'message',
    role: 'assistant',
    content,
    model: 'claude-opus-4.6',
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    ...extra,
  };
}

function sse(message) {
  return [
    `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: message.content[0].text } })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: message.stop_reason, stop_sequence: message.stop_sequence }, usage: message.usage })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
  ].join('');
}

function sseWithTextDeltas(message, deltas) {
  return [
    `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`,
    ...deltas.map(text => `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })}\n\n`),
    `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: message.stop_reason, stop_sequence: message.stop_sequence }, usage: message.usage })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
  ].join('');
}

async function withServer(resultFactory, fn) {
  const backend = makeBackend(resultFactory);
  const server = createProxyServer({ backend });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

function makeBackend(resultFactory) {
  return {
    name: 'test-backend',
    health: () => ({ backend: 'test-backend' }),
    async listModels() {
      return { kind: 'json', status: 200, body: { object: 'list', data: [] } };
    },
    async messages(args) {
      return resultFactory(args);
    },
  };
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

async function postRawHeaders(base, body, headers) {
  const res = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, json: tryJson(text) };
}

function baseBody(overrides = {}) {
  return {
    model: 'claude-opus-4.6',
    max_tokens: 128,
    messages: [{ role: 'user', content: 'hi' }],
    ...overrides,
  };
}

function tryJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

describe('MVP proxy server', () => {
  it('passes non-stream messages through the backend contract', async () => {
    let backendBody = null;
    await withServer(async ({ body }) => {
      backendBody = body;
      return { kind: 'json', status: 200, body: makeMessage([{ type: 'text', text: 'pong' }]) };
    }, async (base) => {
      const res = await post(base, baseBody());
      assert.equal(res.status, 200);
      assert.equal(res.json.content[0].text, 'pong');
      assert.equal(backendBody.model, 'claude-opus-4.6');
    });
  });

  it('captures inbound message requests only when a capture dir is configured', async () => {
    const captureDir = await mkdtemp(path.join(os.tmpdir(), 'win2claude-capture-'));
    try {
      const backend = makeBackend(() => ({ kind: 'json', status: 200, body: makeMessage([{ type: 'text', text: 'captured' }]) }));
      const server = createProxyServer({ backend, requestCaptureDir: captureDir });
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();
      try {
        const requestId = 'req_capture_test';
        const body = baseBody({
          stream: true,
          thinking: { type: 'enabled', budget_tokens: 64 },
          tools: [{ name: 'Read', description: 'read a file', input_schema: { type: 'object', properties: {} } }],
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        });
        const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
          method: 'POST',
          headers: {
            authorization: 'Bearer secret-token',
            'x-request-id': requestId,
            'anthropic-version': '2023-06-01',
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        });
        assert.equal(res.status, 200);

        const summary = JSON.parse(await readFile(path.join(captureDir, requestId, 'summary.json'), 'utf8'));
        assert.equal(summary.stream, true);
        assert.equal(summary.tool_count, 1);
        assert.equal(summary.message_shapes[0].content.blocks[0].has_cache_control, false);
        const headers = await readFile(path.join(captureDir, requestId, 'headers.redacted.json'), 'utf8');
        assert.match(headers, /"authorization": "\[REDACTED\]"/);
        assert.doesNotMatch(headers, /secret-token/);
      } finally {
        await new Promise(resolve => server.close(resolve));
      }
    } finally {
      await rm(captureDir, { recursive: true, force: true });
    }
  });

  it('writes unredacted full inbound trace and passes trace dir to the backend', async () => {
    const traceDir = await mkdtemp(path.join(os.tmpdir(), 'win2claude-trace-'));
    try {
      let backendTrace = null;
      const backend = makeBackend(({ trace }) => {
        backendTrace = trace;
        return { kind: 'json', status: 502, body: { error: { type: 'api_error', code: 'boom', message: 'backend exploded' } } };
      });
      const server = createProxyServer({ backend, traceDir });
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();
      try {
        const requestId = 'req_full_trace';
        const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
          method: 'POST',
          headers: {
            authorization: 'Bearer raw-secret-token',
            'x-request-id': requestId,
            'anthropic-version': '2023-06-01',
            'content-type': 'application/json',
          },
          body: JSON.stringify(baseBody({ messages: [{ role: 'user', content: 'trace me' }] })),
        });
        assert.equal(res.status, 502);
        assert.equal(backendTrace.dir, path.join(traceDir, requestId));
        const rawBody = await readFile(path.join(traceDir, requestId, 'inbound', 'raw-body.json'), 'utf8');
        assert.match(rawBody, /trace me/);
        const headers = await readFile(path.join(traceDir, requestId, 'inbound', 'headers.json'), 'utf8');
        assert.match(headers, /raw-secret-token/);
        const manifest = JSON.parse(await readFile(path.join(traceDir, requestId, 'manifest.json'), 'utf8'));
        assert.equal(manifest.contains_raw_secrets, true);
      } finally {
        await new Promise(resolve => server.close(resolve));
      }
    } finally {
      await rm(traceDir, { recursive: true, force: true });
    }
  });

  it('rejects messages without Anthropic protocol headers before hitting backend', async () => {
    let hit = false;
    await withServer(async () => {
      hit = true;
      return { kind: 'json', status: 200, body: {} };
    }, async (base) => {
      const res = await postRawHeaders(base, baseBody(), {});
      assert.equal(res.status, 400);
      assert.equal(res.json.error.code, 'missing_anthropic_version');
      assert.equal(hit, false);
    });
  });

  it('rejects server tools before hitting backend', async () => {
    let hit = false;
    await withServer(async () => {
      hit = true;
      return { kind: 'json', status: 200, body: {} };
    }, async (base) => {
      const res = await post(base, baseBody({ tools: [{ type: 'web_search_20260209', name: 'web_search' }] }));
      assert.equal(res.status, 400);
      assert.equal(res.json.error.code, 'unsupported_server_tool');
      assert.equal(hit, false);
    });
  });

  it('uses tool_choice none locally without forwarding it to the backend body', async () => {
    let backendBody = null;
    let backendIR = null;
    await withServer(async ({ body, ir }) => {
      backendBody = body;
      backendIR = ir;
      return { kind: 'json', status: 200, body: makeMessage([{ type: 'text', text: 'no tools' }]) };
    }, async (base) => {
      const res = await post(base, baseBody({
        tools: [{ name: 'Read', input_schema: { type: 'object' } }],
        tool_choice: { type: 'none' },
      }));
      assert.equal(res.status, 200);
      assert.equal('tools' in backendBody, false);
      assert.equal('tool_choice' in backendBody, false);
      assert.deepEqual(backendIR.tool_choice, { type: 'none' });
    });
  });

  it('rejects tool_use responses when tool_choice none was requested', async () => {
    let backendBody = null;
    await withServer(async ({ body }) => {
      backendBody = body;
      return {
        kind: 'json',
        status: 200,
        body: makeMessage(
          [{ type: 'tool_use', id: 'toolu_read', name: 'Read', input: {} }],
          { stop_reason: 'tool_use' },
        ),
      };
    }, async (base) => {
      const res = await post(base, baseBody({
        tools: [{ name: 'Read', input_schema: { type: 'object', properties: {} } }],
        tool_choice: { type: 'none' },
      }));
      assert.equal(res.status, 502);
      assert.equal(res.json.error.code, 'tool_choice_none');
      assert.equal('tools' in backendBody, false);
    });
  });

  it('rejects text responses when tool_choice any required a tool_use', async () => {
    await withServer(async () => ({
      kind: 'json',
      status: 200,
      body: makeMessage([{ type: 'text', text: 'no tool' }]),
    }), async (base) => {
      const res = await post(base, baseBody({
        tools: [{ name: 'Read', input_schema: { type: 'object', properties: {} } }],
        tool_choice: { type: 'any' },
      }));
      assert.equal(res.status, 502);
      assert.equal(res.json.error.code, 'required_tool_missing');
    });
  });

  it('rejects the wrong tool for specific tool_choice', async () => {
    await withServer(async () => ({
      kind: 'json',
      status: 200,
      body: makeMessage(
        [{ type: 'tool_use', id: 'toolu_write', name: 'Write', input: {} }],
        { stop_reason: 'tool_use' },
      ),
    }), async (base) => {
      const res = await post(base, baseBody({
        tools: [
          { name: 'Read', input_schema: { type: 'object', properties: {} } },
          { name: 'Write', input_schema: { type: 'object', properties: {} } },
        ],
        tool_choice: { type: 'tool', name: 'Read' },
      }));
      assert.equal(res.status, 502);
      assert.equal(res.json.error.code, 'tool_choice_mismatch');
    });
  });

  it('rejects parallel tool_use when disabled', async () => {
    await withServer(async () => ({
      kind: 'json',
      status: 200,
      body: makeMessage(
        [
          { type: 'tool_use', id: 'toolu_a', name: 'Read', input: {} },
          { type: 'tool_use', id: 'toolu_b', name: 'Read', input: {} },
        ],
        { stop_reason: 'tool_use' },
      ),
    }), async (base) => {
      const res = await post(base, baseBody({
        tools: [{ name: 'Read', input_schema: { type: 'object', properties: {} } }],
        tool_choice: { type: 'any', disable_parallel_tool_use: true },
      }));
      assert.equal(res.status, 502);
      assert.equal(res.json.error.code, 'parallel_tools_disabled');
    });
  });

  it('passes context_management without forwarding it', async () => {
    let backendBody = null;
    await withServer(async ({ body }) => {
      backendBody = body;
      return { kind: 'json', status: 200, body: makeMessage([{ type: 'text', text: 'ok' }]) };
    }, async (base) => {
      const res = await post(base, baseBody({
        context_management: {
          edits: [{ type: 'clear_tool_uses_20250919' }],
        },
      }));
      assert.equal(res.status, 200);
      assert.equal(backendBody.context_management, undefined);
    });
  });

  it('accepts sampling controls but does not forward them to the backend contract', async () => {
    let backendBody = null;
    await withServer(async ({ body }) => {
      backendBody = body;
        return { kind: 'json', status: 200, body: makeMessage([{ type: 'text', text: 'should not run' }]) };
    }, async (base) => {
      const res = await post(base, baseBody({ temperature: 0, top_p: 0.8, top_k: 40 }));
      assert.equal(res.status, 200);
      assert.equal(Object.hasOwn(backendBody, 'temperature'), false);
      assert.equal(Object.hasOwn(backendBody, 'top_p'), false);
      assert.equal(Object.hasOwn(backendBody, 'top_k'), false);
    });
  });

  it('maps output usage at the requested max_tokens limit to max_tokens stop_reason', async () => {
    await withServer(async () => ({
      kind: 'json',
      status: 200,
      body: makeMessage(
        [{ type: 'text', text: 'long enough' }],
        { usage: { input_tokens: 1, output_tokens: 4, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
      ),
    }), async (base) => {
      const res = await post(base, baseBody({ max_tokens: 4 }));
      assert.equal(res.status, 200);
      assert.equal(res.json.stop_reason, 'max_tokens');
    });
  });

  it('enforces stop sequences on non-stream response', async () => {
    await withServer(async () => ({
      kind: 'json',
      status: 200,
      body: makeMessage([{ type: 'text', text: 'alpha END beta' }]),
    }), async (base) => {
      const res = await post(base, baseBody({ stop_sequences: ['END'] }));
      assert.equal(res.json.content[0].text, 'alpha ');
      assert.equal(res.json.stop_reason, 'stop_sequence');
      assert.equal(res.json.stop_sequence, 'END');
    });
  });

  it('applies assistant prefill continuation on non-stream response', async () => {
    await withServer(async () => ({
      kind: 'json',
      status: 200,
      body: makeMessage([{ type: 'text', text: 'The answer is 42.' }]),
    }), async (base) => {
      const res = await post(base, baseBody({
        messages: [
          { role: 'user', content: 'complete' },
          { role: 'assistant', content: 'The answer is' },
        ],
      }));
      assert.equal(res.json.content[0].text, ' 42.');
    });
  });

  it('passes through normal streams', async () => {
    await withServer(async () => ({
      kind: 'http-response',
      response: new Response(sse(makeMessage([{ type: 'text', text: '1\n2\n3' }])), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    }), async (base) => {
      const res = await post(base, baseBody({ stream: true }));
      assert.equal(res.status, 200);
      const msg = reconstructAnthropicStream(parseAnthropicSse(res.text));
      assert.equal(msg.content[0].text, '1\n2\n3');
    });
  });

  it('can delegate streams through the backend stream-handler seam', async () => {
    await withServer(async () => ({
      kind: 'stream-handler',
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      async handler(res) {
        res.end(sse(makeMessage([{ type: 'text', text: 'handler stream' }])));
      },
    }), async (base) => {
      const res = await post(base, baseBody({ stream: true }));
      assert.equal(res.status, 200);
      const msg = reconstructAnthropicStream(parseAnthropicSse(res.text));
      assert.equal(msg.content[0].text, 'handler stream');
    });
  });

  it('validates tool_choice on streams before forwarding them', async () => {
    await withServer(async () => ({
      kind: 'http-response',
      response: new Response(sse(makeMessage([{ type: 'text', text: 'stream text' }])), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    }), async (base) => {
      const res = await post(base, baseBody({
        stream: true,
        tools: [{ name: 'Read', input_schema: { type: 'object', properties: {} } }],
        tool_choice: { type: 'any' },
      }));
      assert.equal(res.status, 502);
      assert.equal(res.json.error.code, 'required_tool_missing');
    });
  });

  it('transforms stream when stop sequences require response-side enforcement', async () => {
    await withServer(async () => ({
      kind: 'http-response',
      response: new Response(sse(makeMessage([{ type: 'text', text: 'alpha END beta' }])), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    }), async (base) => {
      const res = await post(base, baseBody({ stream: true, stop_sequences: ['END'] }));
      assert.equal(res.status, 200);
      const msg = reconstructAnthropicStream(parseAnthropicSse(res.text));
      assert.equal(msg.content[0].text, 'alpha ');
      assert.equal(msg.stop_reason, 'stop_sequence');
    });
  });

  it('enforces stream stop sequences split across deltas while preserving block boundaries', async () => {
    await withServer(async () => ({
      kind: 'http-response',
      response: new Response(sseWithTextDeltas(makeMessage([{ type: 'text', text: 'alpha END beta' }]), ['alpha EN', 'D beta']), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    }), async (base) => {
      const res = await post(base, baseBody({ stream: true, stop_sequences: ['END'] }));
      assert.equal(res.status, 200);
      const events = parseAnthropicSse(res.text);
      assert.deepEqual(events.map(event => event.event).filter(Boolean), [
        'message_start',
        'content_block_start',
        'content_block_delta',
        'content_block_stop',
        'message_delta',
        'message_stop',
      ]);
      const msg = reconstructAnthropicStream(events);
      assert.equal(msg.content[0].text, 'alpha ');
      assert.equal(msg.stop_sequence, 'END');
    });
  });
});
