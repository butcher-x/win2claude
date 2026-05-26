import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createWindsurfConnectPoolBackend, GET_CHAT_MESSAGE_PATH } from '../src/backends/windsurf-connect-pool.js';
import { createProxyServer } from '../src/server.js';
import { parseAnthropicSse, reconstructAnthropicStream } from '../src/protocol/anthropic/stream.js';
import { decodeConnectFrames, encodeConnectFrame, gzipPayload, gunzipPayload } from '../src/protocol/windsurf/connect-frame.js';
import {
  WIRE_TYPE_LENGTH_DELIMITED,
  getField,
  parseFields,
  readStringField,
  writeMessageField,
  writeStringField,
  writeVarintField,
} from '../src/protocol/windsurf/protobuf-wire.js';

function activeAccount(overrides = {}) {
  return {
    id: 'acc_active',
    email: 'wind@example.com',
    status: 'active',
    userId: 'user_123',
    jwt: 'jwt.test',
    ...overrides,
  };
}

function baseBody(overrides = {}) {
  return {
    model: 'claude-opus-4.6',
    max_tokens: 128,
    messages: [{ role: 'user', content: 'hi' }],
    ...overrides,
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

function tryJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function writableCollector(options = {}) {
  const chunks = [];
  return {
    destroyed: false,
    writableEnded: false,
    closed: false,
    aborted: false,
    write(chunk) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
      options.onWrite?.(String(chunk), this);
      return true;
    },
    end() {
      this.writableEnded = true;
    },
    text() {
      return chunks.join('');
    },
  };
}

function jwtWithExp(exp) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ exp })).toString('base64url');
  return `${header}.${payload}.sig`;
}

async function extractRequestPayload(bodyBuffer) {
  const { frames } = decodeConnectFrames(bodyBuffer, { final: true });
  assert.equal(frames.length, 1);
  return gunzipPayload(frames[0].payload);
}

function chatPayload(fields = []) {
  return Buffer.concat(fields);
}

function usagePayload(input = 4, output = 2, cacheWrite = 0, cacheRead = 0) {
  const fields = [
    writeVarintField(2, input),
    writeVarintField(3, output),
    writeStringField(7, 'provider-msg'),
    writeStringField(9, 'claude-opus-4-6'),
  ];
  if (cacheWrite) fields.splice(2, 0, writeVarintField(4, cacheWrite));
  if (cacheRead) fields.splice(3, 0, writeVarintField(5, cacheRead));
  return Buffer.concat(fields);
}

async function connectTrailerErrorResponse(code = 'permission_denied', message = 'an internal error occurred') {
  return new Response(Buffer.concat([
    encodeConnectFrame(Buffer.from(JSON.stringify({ error: { code, message } })), { flags: 0x03 }),
  ]), {
    status: 200,
    headers: { 'content-type': 'application/connect+proto' },
  });
}

async function connectBody(payloads, options = {}) {
  const frames = [];
  for (const payload of payloads) {
    const body = options.compressed === false ? payload : await gzipPayload(payload);
    frames.push(encodeConnectFrame(body, { compressed: options.compressed !== false }));
  }
  frames.push(encodeConnectFrame(Buffer.from('{}'), { flags: 0x03 }));
  return Buffer.concat(frames);
}

async function connectResponse(payloads, options = {}) {
  return new Response(await connectBody(payloads, options), {
    status: options.status || 200,
    headers: { 'content-type': options.contentType || 'application/connect+proto' },
  });
}

async function textResponse(text = 'pong') {
  return connectResponse([
    chatPayload([
      writeStringField(1, 'bot_test'),
      writeStringField(3, text),
      writeMessageField(7, usagePayload()),
      writeVarintField(5, 2),
    ]),
  ]);
}

describe('Windsurf Connect pool backend', () => {
  it('posts a gzipped Connect request to GetChatMessage with required headers', async () => {
    let seen = null;
    const backend = createWindsurfConnectPoolBackend({
      accounts: [activeAccount()],
      upstreamBaseUrl: 'https://mock.windsurf',
      async fetchImpl(url, init) {
        seen = { url, init };
        return textResponse('ok');
      },
    });

    const result = await backend.messages({ body: baseBody(), ir: irLike(baseBody()), requestId: 'req_1' });
    assert.equal(result.status, 200);
    assert.equal(result.body.content[0].text, 'ok');
    assert.equal(seen.url, `https://mock.windsurf${GET_CHAT_MESSAGE_PATH}`);
    assert.equal(seen.init.method, 'POST');
    assert.equal(seen.init.headers['content-type'], 'application/connect+proto');
    assert.equal(seen.init.headers['connect-protocol-version'], '1');
    assert.equal(seen.init.headers['connect-content-encoding'], 'gzip');
    assert.equal(seen.init.headers['connect-accept-encoding'], 'gzip');
    assert.equal(seen.init.headers['accept-encoding'], 'identity');

    const { frames } = decodeConnectFrames(seen.init.body, { final: true });
    assert.equal(frames.length, 1);
    assert.equal(frames[0].compressed, true);
    const requestPayload = await gunzipPayload(frames[0].payload);
    const fields = parseFields(requestPayload);
    assert.equal(readStringField(fields, 21), 'claude-opus-4-6');
    assert.ok(getField(fields, 1, WIRE_TYPE_LENGTH_DELIMITED));
  });

  it('refreshes an expired account JWT before rendering GetChatMessage metadata', async () => {
    let requestPayload = null;
    const account = activeAccount({
      jwt: null,
      credentials: {
        sessionToken: 'devin-session-token$old',
        jwt: jwtWithExp(Math.floor(Date.now() / 1000) - 60),
      },
    });
    const backend = createWindsurfConnectPoolBackend({
      accounts: [account],
      authClient: {
        async ensureJwt(source) {
          assert.equal(source.credentials.sessionToken, 'devin-session-token$old');
          return 'jwt.fresh';
        },
      },
      async fetchImpl(url, init) {
        requestPayload = await extractRequestPayload(init.body);
        return textResponse('fresh ok');
      },
    });

    const result = await backend.messages({ body: baseBody(), ir: irLike(baseBody()), requestId: 'req_fresh' });

    assert.equal(result.status, 200);
    assert.equal(account.credentials.jwt, 'jwt.fresh');
    const metadata = parseFields(getField(parseFields(requestPayload), 1, WIRE_TYPE_LENGTH_DELIMITED).value);
    assert.equal(readStringField(metadata, 21), 'jwt.fresh');
  });

  it('serves non-stream /v1/messages from a mocked Connect text response', async () => {
    const backend = createWindsurfConnectPoolBackend({
      accounts: [activeAccount()],
      async fetchImpl() {
        return textResponse('mocked text');
      },
    });

    await withServer(backend, async (base) => {
      const res = await post(base, baseBody());
      assert.equal(res.status, 200);
      assert.equal(res.json.content[0].text, 'mocked text');
      assert.equal(res.json.stop_reason, 'end_turn');
      assert.equal(res.json.usage.input_tokens, 4);
      assert.equal(backend.accounts[0].lastUsedAt != null, true);
    });
  });

  it('serves stream=true /v1/messages as Anthropic SSE from mocked Connect frames', async () => {
    const backend = createWindsurfConnectPoolBackend({
      accounts: [activeAccount()],
      async fetchImpl() {
        return connectResponse([
          chatPayload([writeStringField(1, 'bot_stream'), writeStringField(3, 'stream ')]),
          chatPayload([writeStringField(3, 'text'), writeMessageField(7, usagePayload(6, 3)), writeVarintField(5, 2)]),
        ]);
      },
    });

    await withServer(backend, async (base) => {
      const res = await post(base, baseBody({ stream: true }));
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type'), /text\/event-stream/);
      const message = reconstructAnthropicStream(parseAnthropicSse(res.text));
      assert.equal(message.content[0].text, 'stream text');
      assert.equal(message.usage.output_tokens, 3);
    });
  });

  it('starts writing stream=true SSE before the upstream Connect body finishes', async () => {
    const firstFrame = encodeConnectFrame(await gzipPayload(chatPayload([
      writeStringField(1, 'bot_true_stream'),
      writeStringField(3, 'hello '),
    ])), { compressed: true });
    const secondFrame = encodeConnectFrame(await gzipPayload(chatPayload([
      writeStringField(3, 'world'),
      writeMessageField(7, usagePayload(8, 2)),
      writeVarintField(5, 2),
    ])), { compressed: true });
    const trailerFrame = encodeConnectFrame(Buffer.from('{}'), { flags: 0x03 });
    let releaseTail;
    const tailReleased = new Promise(resolve => { releaseTail = resolve; });
    let sawFirstText;
    const firstTextSeen = new Promise(resolve => { sawFirstText = resolve; });
    const backend = createWindsurfConnectPoolBackend({
      accounts: [activeAccount()],
      async fetchImpl() {
        return new Response(new ReadableStream({
          async start(controller) {
            controller.enqueue(firstFrame);
            await tailReleased;
            controller.enqueue(secondFrame);
            controller.enqueue(trailerFrame);
            controller.close();
          },
        }), {
          status: 200,
          headers: { 'content-type': 'application/connect+proto' },
        });
      },
    });

    const request = baseBody({ stream: true });
    const result = await backend.messages({ body: request, ir: irLike(request), requestId: 'req_true_stream' });
    const writable = writableCollector({
      onWrite: () => {
        if (writable.text().includes('hello ')) sawFirstText();
      },
    });
    const done = result.handler(writable);

    await firstTextSeen;
    assert.equal(result.kind, 'stream-handler');
    assert.equal(result.meta.stream_mode, 'true_stream');
    assert.equal(writable.writableEnded, false);
    assert.match(writable.text(), /hello /);
    releaseTail();
    await done;

    const message = reconstructAnthropicStream(parseAnthropicSse(writable.text()));
    assert.equal(message.content[0].text, 'hello world');
    assert.equal(message.usage.output_tokens, 2);
  });

  it('does not continue reading the upstream stream after the SSE client aborts', async () => {
    const firstFrame = encodeConnectFrame(await gzipPayload(chatPayload([
      writeStringField(1, 'bot_abort'),
      writeStringField(3, 'first'),
    ])), { compressed: true });
    const secondFrame = encodeConnectFrame(await gzipPayload(chatPayload([
      writeStringField(3, 'second'),
      writeVarintField(5, 2),
    ])), { compressed: true });
    let releaseSecond;
    const secondGate = new Promise(resolve => { releaseSecond = resolve; });
    let firstEnqueued = false;
    let secondEnqueued = false;
    let canceled = false;
    const backend = createWindsurfConnectPoolBackend({
      accounts: [activeAccount()],
      async fetchImpl() {
        return new Response(new ReadableStream({
          async start(controller) {
            firstEnqueued = true;
            controller.enqueue(firstFrame);
            await secondGate;
            if (canceled) return;
            secondEnqueued = true;
            controller.enqueue(secondFrame);
            controller.close();
          },
          cancel() {
            canceled = true;
            releaseSecond();
          },
        }), {
          status: 200,
          headers: { 'content-type': 'application/connect+proto' },
        });
      },
    });

    const request = baseBody({ stream: true });
    const result = await backend.messages({ body: request, ir: irLike(request), requestId: 'req_abort' });
    const writable = writableCollector({
      onWrite: () => { writable.destroyed = true; },
    });

    const write = await result.handler(writable);

    assert.equal(write.aborted, true);
    assert.equal(firstEnqueued, true);
    assert.equal(secondEnqueued, false);
    assert.equal(canceled, true);
  });

  it('retries a true stream on another account before any SSE output is written', async () => {
    const first = activeAccount({ id: 'acc_stream_bad' });
    const second = activeAccount({ id: 'acc_stream_good', jwt: 'jwt.good' });
    let calls = 0;
    const backend = createWindsurfConnectPoolBackend({
      accounts: [first, second],
      async fetchImpl() {
        calls += 1;
        if (calls === 1) {
          return new Response(new ReadableStream({
            start(controller) {
              controller.error(new Error('stream opened then failed'));
            },
          }), {
            status: 200,
            headers: { 'content-type': 'application/connect+proto' },
          });
        }
        return connectResponse([
          chatPayload([writeStringField(1, 'bot_retry_stream'), writeStringField(3, 'retry ok'), writeMessageField(7, usagePayload()), writeVarintField(5, 2)]),
        ]);
      },
    });

    const request = baseBody({ stream: true });
    const result = await backend.messages({ body: request, ir: irLike(request), requestId: 'req_stream_retry' });
    const writable = writableCollector();
    await result.handler(writable);
    const message = reconstructAnthropicStream(parseAnthropicSse(writable.text()));

    assert.equal(calls, 2);
    assert.equal(message.content[0].text, 'retry ok');
    assert.equal(first.lastError.type, 'transient');
    assert.equal(second.lastError, null);
  });

  it('does not retry a true stream after text has been written', async () => {
    const firstFrame = encodeConnectFrame(await gzipPayload(chatPayload([
      writeStringField(1, 'bot_partial'),
      writeStringField(3, 'partial'),
    ])), { compressed: true });
    let calls = 0;
    const backend = createWindsurfConnectPoolBackend({
      accounts: [activeAccount({ id: 'acc_partial' }), activeAccount({ id: 'acc_unused', jwt: 'jwt.unused' })],
      async fetchImpl() {
        calls += 1;
        let sent = false;
        return new Response(new ReadableStream({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(firstFrame);
              return;
            }
            controller.error(new Error('after output'));
          },
        }), {
          status: 200,
          headers: { 'content-type': 'application/connect+proto' },
        });
      },
    });

    const request = baseBody({ stream: true });
    const result = await backend.messages({ body: request, ir: irLike(request), requestId: 'req_stream_no_retry' });
    const writable = writableCollector();
    await result.handler(writable);

    assert.equal(calls, 1);
    assert.match(writable.text(), /partial/);
    assert.match(writable.text(), /event: error/);
  });

  it('keeps stream=true requests buffered when local response semantics need the full message', async () => {
    const backend = createWindsurfConnectPoolBackend({
      accounts: [activeAccount()],
      async fetchImpl() {
        return textResponse('answer STOP trailing');
      },
    });

    const request = baseBody({ stream: true, stop_sequences: ['STOP'] });
    const result = await backend.messages({ body: request, ir: irLike(request), requestId: 'req_buffered_stream' });
    const writable = writableCollector();
    await result.handler(writable);
    const message = reconstructAnthropicStream(parseAnthropicSse(writable.text()));

    assert.equal(result.kind, 'stream-handler');
    assert.equal(result.meta.stream_mode, 'buffered_for_semantics');
    assert.equal(message.content[0].text, 'answer ');
    assert.equal(message.stop_reason, 'stop_sequence');
    assert.equal(message.stop_sequence, 'STOP');
  });

  it('keeps stream=true tool requests buffered and translates tool arguments', async () => {
    const backend = createWindsurfConnectPoolBackend({
      accounts: [activeAccount()],
      async fetchImpl() {
        return connectResponse([
          chatPayload([
            writeMessageField(6, Buffer.concat([
              writeStringField(1, 'toolu_run'),
              writeStringField(2, 'run_command'),
              writeStringField(3, '{"CommandLine":"pwd","Blocking":true,"SafeToAutoRun":true}'),
            ])),
            writeVarintField(5, 10),
          ]),
        ]);
      },
    });

    const request = baseBody({
      stream: true,
      tools: [{
        name: 'Bash',
        input_schema: {
          type: 'object',
          properties: { command: { type: 'string' } },
          required: ['command'],
          additionalProperties: false,
        },
      }],
    });
    const result = await backend.messages({ body: request, ir: irLike(request), requestId: 'req_tool_buffered' });
    const writable = writableCollector();
    await result.handler(writable);
    const message = reconstructAnthropicStream(parseAnthropicSse(writable.text()));

    assert.equal(result.kind, 'stream-handler');
    assert.equal(result.meta.stream_mode, 'buffered_for_semantics');
    assert.deepEqual(message.content, [{
      type: 'tool_use',
      id: 'toolu_run',
      name: 'Bash',
      input: { command: 'pwd' },
    }]);
  });

  it('retries another account when a Connect trailer returns a retryable upstream error', async () => {
    const first = activeAccount({ id: 'acc_bad' });
    const second = activeAccount({ id: 'acc_good', jwt: 'jwt.good' });
    const seenAccounts = [];
    const backend = createWindsurfConnectPoolBackend({
      accounts: [first, second],
      async fetchImpl(url, init) {
        const payload = await extractRequestPayload(init.body);
        const metadata = parseFields(getField(parseFields(payload), 1, WIRE_TYPE_LENGTH_DELIMITED).value);
        seenAccounts.push(readStringField(metadata, 21));
        if (seenAccounts.length === 1) return connectTrailerErrorResponse();
        return textResponse('retried ok');
      },
    });

    const result = await backend.messages({ body: baseBody(), ir: irLike(baseBody()), requestId: 'req_retry' });

    assert.equal(result.status, 200);
    assert.equal(result.body.content[0].text, 'retried ok');
    assert.deepEqual(seenAccounts, ['jwt.test', 'jwt.good']);
    assert.equal(result.meta.account, 'acc_good');
    assert.equal(first.lastError.type, 'internal_error');
    assert.equal(second.lastError, null);
  });

  it('writes full-fidelity upstream trace files across retry attempts', async () => {
    const traceRoot = await mkdtemp(path.join(os.tmpdir(), 'win2claude-upstream-trace-'));
    try {
      const first = activeAccount({ id: 'acc_bad' });
      const second = activeAccount({ id: 'acc_good', jwt: 'jwt.good' });
      const backend = createWindsurfConnectPoolBackend({
        accounts: [first, second],
        upstreamBaseUrl: 'https://mock.windsurf',
        async fetchImpl(url, init) {
          if (init.headers['content-type'] !== 'application/connect+proto') throw new Error('bad content type');
          const payload = await extractRequestPayload(init.body);
          const metadata = parseFields(getField(parseFields(payload), 1, WIRE_TYPE_LENGTH_DELIMITED).value);
          if (readStringField(metadata, 21) === 'jwt.test') {
            return connectTrailerErrorResponse('permission_denied', 'traceable internal error');
          }
          return textResponse('trace ok');
        },
      });

      const traceDir = path.join(traceRoot, 'req_trace');
      const result = await backend.messages({
        body: baseBody(),
        ir: irLike(baseBody()),
        requestId: 'req_trace',
        trace: { dir: traceDir },
      });

      assert.equal(result.status, 200);
      assert.equal(result.meta.previous_failures.length, 1);
      assert.equal(result.meta.previous_failures[0].kind, 'connect_error');
      assert.match(result.meta.previous_failures[0].error.message, /traceable internal error/);
      await stat(path.join(traceDir, 'windsurf', 'attempt-001', 'request', 'body.connect'));
      await stat(path.join(traceDir, 'windsurf', 'attempt-001', 'request', 'payload.pb'));
      await stat(path.join(traceDir, 'windsurf', 'attempt-001', 'response', 'body.connect'));
      await stat(path.join(traceDir, 'windsurf', 'attempt-001', 'response', 'frame-001.payload.bin'));
      await stat(path.join(traceDir, 'windsurf', 'attempt-002', 'response', 'events.json'));

      const firstEvents = JSON.parse(await readFile(path.join(traceDir, 'windsurf', 'attempt-001', 'response', 'events.json'), 'utf8'));
      assert.equal(firstEvents[0].reason, 'connect_trailer');
      assert.match(firstEvents[0].error.message, /traceable internal error/);
      const requestMeta = JSON.parse(await readFile(path.join(traceDir, 'windsurf', 'attempt-002', 'request', 'metadata.json'), 'utf8'));
      assert.equal(requestMeta.url, `https://mock.windsurf${GET_CHAT_MESSAGE_PATH}`);
      assert.equal(requestMeta.method, 'POST');
      assert.equal(requestMeta.body_bytes > 0, true);
    } finally {
      await rm(traceRoot, { recursive: true, force: true });
    }
  });

  it('does not surface permission_denied internal trailers as Claude auth failures', async () => {
    const account = activeAccount();
    const backend = createWindsurfConnectPoolBackend({
      accounts: [account],
      async fetchImpl() {
        return connectTrailerErrorResponse(
          'permission_denied',
          'an internal error occurred (trace ID: trace_123)',
        );
      },
    });

    const result = await backend.messages({ body: baseBody(), ir: irLike(baseBody()), requestId: 'req_internal' });

    assert.equal(result.status, 502);
    assert.equal(result.body.error.type, 'api_error');
    assert.equal(result.body.error.code, 'windsurf_upstream_error');
    assert.match(result.body.error.message, /internal error/);
  });

  it('records ban-shaped trailer errors as a terminal banned account state', async () => {
    let now = new Date('2026-05-25T00:00:00Z');
    const account = activeAccount();
    const backend = createWindsurfConnectPoolBackend({
      accounts: [account],
      clock: () => now,
      async fetchImpl() {
        return connectTrailerErrorResponse('permission_denied', 'account banned by upstream');
      },
    });

    await backend.messages({ body: baseBody(), ir: irLike(baseBody()), requestId: 'req_ban_1' });
    assert.equal(account.status, 'active');
    assert.equal(account.lastError.type, 'ban_signal');

    now = new Date(now.getTime() + 1000);
    await backend.messages({ body: baseBody(), ir: irLike(baseBody()), requestId: 'req_ban_2' });
    assert.equal(account.status, 'banned');
  });

  it('quarantines repeated internal trailer errors without marking auth_error', async () => {
    let now = new Date('2026-05-25T00:00:00Z');
    const account = activeAccount();
    const backend = createWindsurfConnectPoolBackend({
      accounts: [account],
      clock: () => now,
      async fetchImpl() {
        return connectTrailerErrorResponse(
          'permission_denied',
          'an internal error occurred (trace ID: trace_quarantine)',
        );
      },
    });

    await backend.messages({ body: baseBody(), ir: irLike(baseBody()), requestId: 'req_internal_1' });
    assert.equal(account.status, 'active');
    assert.equal(account.lastError.type, 'internal_error');

    now = new Date(now.getTime() + 1000);
    await backend.messages({ body: baseBody(), ir: irLike(baseBody()), requestId: 'req_internal_2' });
    assert.equal(account.status, 'cooldown');
    assert.equal(account.lastError.type, 'internal_error');
    assert.equal(account.lastAuthErrorAt || null, null);
    assert.ok(Date.parse(account.modelCooldowns.__all__) > now.getTime());
  });

  it('does not change model uid when thinking is rate limited', async () => {
    const account = activeAccount();
    const modelUids = [];
    const backend = createWindsurfConnectPoolBackend({
      accounts: [account],
      clock: () => new Date('2026-05-20T00:00:00Z'),
      async fetchImpl(url, init) {
        const payload = await extractRequestPayload(init.body);
        modelUids.push(readStringField(parseFields(payload), 21));
        if (modelUids.length === 1) {
          return connectTrailerErrorResponse(
            'permission_denied',
            'Reached message rate limit for this model. Please try again later.',
          );
        }
        return textResponse('fallback ok');
      },
    });

    const request = baseBody({ thinking: { type: 'enabled', budget_tokens: 64 } });
    const result = await backend.messages({ body: request, ir: irLike(request), requestId: 'req_model_fallback' });

    assert.equal(result.status, 429);
    assert.equal(result.body.error.type, 'rate_limit_error');
    assert.deepEqual(modelUids, ['claude-opus-4-6-thinking']);
    assert.equal(account.status, 'active');
    assert.equal(account.modelCooldowns['claude-opus-4-6-thinking'], '2026-05-20T00:01:00.000Z');
  });

  it('passes plausible Windsurf model UIDs directly to GetChatMessage field 21', async () => {
    let modelUid = null;
    const backend = createWindsurfConnectPoolBackend({
      accounts: [activeAccount()],
      async fetchImpl(url, init) {
        const payload = await extractRequestPayload(init.body);
        modelUid = readStringField(parseFields(payload), 21);
        return textResponse('model ok');
      },
    });

    const request = baseBody({ model: 'claude-opus-4-7-high' });
    const result = await backend.messages({ body: request, ir: irLike(request), requestId: 'req_model_passthrough' });

    assert.equal(result.status, 200);
    assert.equal(modelUid, 'claude-opus-4-7-high');
    assert.equal(result.meta.windModel.passthrough, true);
  });

  it('maps Claude Haiku 4.5 dated names to the captured Windsurf UID', async () => {
    let modelUid = null;
    const backend = createWindsurfConnectPoolBackend({
      accounts: [activeAccount()],
      async fetchImpl(url, init) {
        const payload = await extractRequestPayload(init.body);
        modelUid = readStringField(parseFields(payload), 21);
        return textResponse('model ok');
      },
    });

    const request = baseBody({
      model: 'claude-haiku-4-5-20251001',
      thinking: { type: 'enabled', budget_tokens: 31999 },
    });
    const result = await backend.messages({ body: request, ir: irLike(request), requestId: 'req_model_haiku' });

    assert.equal(result.status, 200);
    assert.equal(modelUid, 'MODEL_PRIVATE_11');
    assert.equal(result.meta.windModel.externalModel, 'claude-4.5-haiku');
    assert.equal(result.meta.windModel.passthrough, undefined);
  });

  it('routes Claude Opus 4.7 family names to a concrete Windsurf model UID', async () => {
    let modelUid = null;
    const backend = createWindsurfConnectPoolBackend({
      accounts: [activeAccount()],
      async fetchImpl(url, init) {
        const payload = await extractRequestPayload(init.body);
        modelUid = readStringField(parseFields(payload), 21);
        return textResponse('model ok');
      },
    });

    const request = baseBody({ model: 'claude-opus-4-7' });
    const result = await backend.messages({ body: request, ir: irLike(request), requestId: 'req_model_alias' });

    assert.equal(result.status, 200);
    assert.equal(modelUid, 'claude-opus-4-7-medium');
    assert.equal(result.meta.windModel.externalModel, 'claude-opus-4.7');
  });

  it('routes Claude Code output_config.effort to the matching Windsurf model UID', async () => {
    let modelUid = null;
    const backend = createWindsurfConnectPoolBackend({
      accounts: [activeAccount()],
      async fetchImpl(url, init) {
        const payload = await extractRequestPayload(init.body);
        modelUid = readStringField(parseFields(payload), 21);
        return textResponse('model ok');
      },
    });

    const request = baseBody({
      model: 'claude-opus-4-7',
      output_config: { effort: 'xhigh' },
    });
    const result = await backend.messages({ body: request, ir: irLike(request), requestId: 'req_model_effort' });

    assert.equal(result.status, 200);
    assert.equal(modelUid, 'claude-opus-4-7-xhigh');
    assert.equal(result.meta.windModel.effort, 'xhigh');
  });

  it('returns 404 for unknown models before hitting upstream', async () => {
    let hit = false;
    const backend = createWindsurfConnectPoolBackend({
      accounts: [activeAccount()],
      async fetchImpl() {
        hit = true;
        return textResponse();
      },
    });

    const result = await backend.messages({ body: baseBody({ model: 'unknown-model' }), ir: irLike(baseBody({ model: 'unknown-model' })) });
    assert.equal(result.status, 404);
    assert.equal(hit, false);
  });

  it('skips chat upstream when preflight rate limit denies an account', async () => {
    const account = activeAccount();
    let hit = false;
    const backend = createWindsurfConnectPoolBackend({
      accounts: [account],
      preflightRateLimit: true,
      clock: () => new Date('2026-05-20T00:00:00Z'),
      authClient: {
        async checkUserMessageRateLimit() {
          return { allowed: false };
        },
      },
      async fetchImpl() {
        hit = true;
        return textResponse();
      },
    });

    const result = await backend.messages({ body: baseBody(), ir: irLike(baseBody()), requestId: 'req_preflight' });

    assert.equal(hit, false);
    assert.equal(result.status, 429);
    assert.equal(account._rpmHistory.length, 0);
    assert.equal(account._inflight, 0);
    assert.equal(account.modelCooldowns['claude-opus-4-6'], '2026-05-20T00:01:00.000Z');
  });

  it('fail-opens when preflight rate limit checks throw', async () => {
    let hit = false;
    const backend = createWindsurfConnectPoolBackend({
      accounts: [activeAccount()],
      preflightRateLimit: true,
      authClient: {
        async checkUserMessageRateLimit() {
          throw new Error('preflight unavailable');
        },
      },
      async fetchImpl() {
        hit = true;
        return textResponse('preflight open');
      },
    });

    const result = await backend.messages({ body: baseBody(), ir: irLike(baseBody()), requestId: 'req_preflight_open' });

    assert.equal(hit, true);
    assert.equal(result.status, 200);
    assert.equal(result.body.content[0].text, 'preflight open');
  });

  it('uses sticky caller metadata to keep the same account for the same model', async () => {
    const accounts = [
      activeAccount({ id: 'acc_sticky_one', jwt: 'jwt.one', lastUsedAt: '2026-05-19T00:00:00Z' }),
      activeAccount({ id: 'acc_sticky_two', jwt: 'jwt.two', lastUsedAt: null }),
    ];
    const seen = [];
    const backend = createWindsurfConnectPoolBackend({
      accounts,
      accountPool: undefined,
      async fetchImpl(url, init) {
        const payload = await extractRequestPayload(init.body);
        const metadata = parseFields(getField(parseFields(payload), 1, WIRE_TYPE_LENGTH_DELIMITED).value);
        seen.push(readStringField(metadata, 21));
        return textResponse('sticky ok');
      },
    });
    backend.accountPool.stickySessions.enabled = true;
    const request = baseBody({ metadata: { conversation_id: 'conv-1' } });
    const ir = irLike(request);
    ir.metadata = request.metadata;

    await backend.messages({ body: request, ir, requestId: 'req_sticky_1' });
    await backend.messages({ body: request, ir, requestId: 'req_sticky_2' });

    assert.equal(seen.length, 2);
    assert.equal(seen[1], seen[0]);
  });

  it('passes per-account proxy metadata to custom transports without exposing proxy passwords', async () => {
    const account = activeAccount({
      metadata: {
        proxy: { type: 'http', host: 'proxy.local', port: 8080, username: 'u', password: 'p' },
      },
    });
    let seenProxy = null;
    const backend = createWindsurfConnectPoolBackend({
      accounts: [account],
      transport: {
        async postChatMessage(payload, options) {
          seenProxy = options.proxy;
          return textResponse('proxy ok');
        },
      },
    });

    const result = await backend.messages({ body: baseBody(), ir: irLike(baseBody()), requestId: 'req_proxy' });

    assert.equal(result.status, 200);
    assert.equal(seenProxy.host, 'proxy.local');
    assert.equal(seenProxy.password, 'p');
  });

  it('fails closed when a proxied account has no proxy transport', async () => {
    const account = activeAccount({
      metadata: {
        proxy: { type: 'http', host: 'proxy.local', port: 8080 },
      },
    });
    let directFetchHit = false;
    const backend = createWindsurfConnectPoolBackend({
      accounts: [account],
      async fetchImpl() {
        directFetchHit = true;
        return textResponse('should not bypass proxy');
      },
    });

    const result = await backend.messages({ body: baseBody(), ir: irLike(baseBody()), requestId: 'req_proxy_fail_closed' });

    assert.equal(directFetchHit, false);
    assert.equal(result.status, 503);
    assert.equal(account.status, 'active');
    assert.equal(account.lastError.type, 'transient');
    assert.match(account.lastError.message, /proxy transport/i);
  });

  it('maps HTTP 403 policy blocks without marking the account auth_error or switching accounts', async () => {
    const first = activeAccount({ id: 'acc_policy' });
    const second = activeAccount({ id: 'acc_unused', jwt: 'jwt.unused' });
    let calls = 0;
    const backend = createWindsurfConnectPoolBackend({
      accounts: [first, second],
      async fetchImpl() {
        calls += 1;
        return new Response('blocked by policy', {
          status: 403,
          statusText: 'Forbidden',
          headers: { 'content-type': 'text/plain' },
        });
      },
    });

    const result = await backend.messages({ body: baseBody(), ir: irLike(baseBody()), requestId: 'req_policy_403' });

    assert.equal(calls, 1);
    assert.equal(result.status, 403);
    assert.equal(result.body.error.code, 'policy_blocked');
    assert.equal(first.status, 'active');
    assert.equal(first.lastError.type, 'policy_blocked');
    assert.equal(second.lastError || null, null);
  });

  it('starts closeable account maintenance timers when enabled', () => {
    const backend = createWindsurfConnectPoolBackend({
      accounts: [activeAccount()],
      maintenanceEnabled: true,
      async fetchImpl() {
        throw new Error('not used');
      },
    });

    assert.equal(backend.maintenance._timers.length > 0, true);
    backend.close();
    assert.equal(backend.maintenance._timers.length, 0);
  });

  it('accepts dashboard maintenance task aliases', async () => {
    const backend = createWindsurfConnectPoolBackend({
      accounts: [],
      accountStore: false,
      useDefaultStore: false,
    });

    const result = await backend.runMaintenance('probeAll');

    assert.equal(result.status, 200);
    assert.equal(result.body.task, 'probe');
    assert.deepEqual(result.body.result, { ok: 0, failed: 0, total: 0 });
  });

  it('returns a local account-unavailable error when no active account exists', async () => {
    const backend = createWindsurfConnectPoolBackend({ accounts: [] });
    const result = await backend.messages({ body: baseBody(), ir: irLike(baseBody()) });

    assert.equal(result.status, 503);
    assert.equal(result.body.error.code, 'windsurf_account_unavailable');
  });

  it('returns updated tiers from bulk probe when accounts are store-backed', async () => {
    const stored = [
      activeAccount({ id: 'acc_one', tier: 'unknown' }),
      activeAccount({ id: 'acc_two', email: 'two@example.com', tier: 'unknown' }),
    ];
    const backend = createWindsurfConnectPoolBackend({
      accountStore: {
        async list() {
          return stored.map(account => JSON.parse(JSON.stringify(account)));
        },
        async update(id, patch) {
          const index = stored.findIndex(account => account.id === id);
          stored[index] = { ...stored[index], ...patch };
          return JSON.parse(JSON.stringify(stored[index]));
        },
      },
      authClient: {
        async probeAccount(account) {
          return {
            account: {
              ...account,
              status: 'active',
              tier: 'Trial',
              credits: { planName: 'Trial', weeklyPercent: 46 },
              capabilities: { models: ['claude-sonnet-4-6'] },
            },
          };
        },
      },
      async fetchImpl() {
        throw new Error('not used');
      },
    });

    const result = await backend.probeAllAccounts();

    assert.equal(result.status, 200);
    assert.deepEqual(result.body.results.map(item => item.tier), ['Trial', 'Trial']);
    assert.equal(stored[0].tier, 'Trial');
    assert.equal(stored[1].tier, 'Trial');
  });

  it('surfaces cooldown account root cause instead of hiding it behind generic unavailable', async () => {
    let hit = false;
    const backend = createWindsurfConnectPoolBackend({
      accounts: [
        {
          ...activeAccount({ id: 'acc_quota' }),
          status: 'cooldown',
          cooldownUntil: '2026-05-20T00:01:00Z',
          lastError: {
            type: 'rate_limited',
            message: 'Windsurf upstream error: Your daily usage quota has been exhausted.',
            status: 429,
            code: 'failed_precondition',
            at: '2026-05-20T00:00:00Z',
          },
        },
      ],
      clock: () => new Date('2026-05-20T00:00:30Z'),
      async fetchImpl() {
        hit = true;
        return textResponse();
      },
    });

    const result = await backend.messages({ body: baseBody(), ir: irLike(baseBody()) });

    assert.equal(hit, false);
    assert.equal(result.status, 429);
    assert.equal(result.body.error.type, 'rate_limit_error');
    assert.equal(result.body.error.code, 'failed_precondition');
    assert.equal(result.body.error.message, 'Windsurf upstream error: Your daily usage quota has been exhausted.');
    assert.equal(result.body.error.details[0].account_id, 'acc_quota');
    assert.equal(result.body.error.details[0].upstream_code, 'failed_precondition');
  });

  it('maps upstream 401 to auth error and marks the account auth_error', async () => {
    const account = activeAccount();
    const backend = createWindsurfConnectPoolBackend({
      accounts: [account],
      async fetchImpl() {
        return new Response('', { status: 401, statusText: 'Unauthorized', headers: { 'content-type': 'application/connect+proto' } });
      },
    });

    const result = await backend.messages({ body: baseBody(), ir: irLike(baseBody()) });
    assert.equal(result.status, 401);
    assert.equal(result.body.error.type, 'authentication_error');
    assert.equal(account.status, 'auth_error');
  });

  it('maps upstream 429 to model cooldown without cooling down the whole account', async () => {
    const account = activeAccount();
    const backend = createWindsurfConnectPoolBackend({
      accounts: [account],
      clock: () => new Date('2026-05-20T00:00:00Z'),
      async fetchImpl() {
        return new Response('', {
          status: 429,
          statusText: 'Too Many Requests',
          headers: { 'content-type': 'application/connect+proto', 'retry-after': '5' },
        });
      },
    });

    const result = await backend.messages({ body: baseBody(), ir: irLike(baseBody()) });
    assert.equal(result.status, 429);
    assert.equal(result.body.error.type, 'rate_limit_error');
    assert.equal(account.status, 'active');
    assert.equal(account.cooldownUntil || null, null);
    assert.equal(account.modelCooldowns['claude-opus-4-6'], '2026-05-20T00:00:05.000Z');
  });

  it('returns 502 api_error for malformed Connect response frames', async () => {
    const account = activeAccount();
    const backend = createWindsurfConnectPoolBackend({
      accounts: [account],
      async fetchImpl() {
        return new Response(Buffer.from([0, 0, 0]), {
          status: 200,
          headers: { 'content-type': 'application/connect+proto' },
        });
      },
    });

    const result = await backend.messages({ body: baseBody(), ir: irLike(baseBody()) });
    assert.equal(result.status, 502);
    assert.equal(result.body.error.code, 'invalid_upstream_response');
    assert.equal(account.lastError.type, 'transient');
  });
});

function irLike(body) {
  return {
    request_id: 'req_test',
    model: body.model,
    max_tokens: body.max_tokens,
    stream: !!body.stream,
    system: [],
    messages: body.messages.map(message => ({
      role: message.role,
      content: typeof message.content === 'string'
        ? [{ type: 'text', text: message.content }]
        : message.content,
    })),
    tools: body.tools || [],
    tool_choice: body.tool_choice || null,
    thinking: body.thinking || null,
    effort: body.output_config?.effort || null,
    stop_sequences: body.stop_sequences || [],
    controls: {},
    metadata: null,
  };
}
