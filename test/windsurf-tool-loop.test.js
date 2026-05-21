import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createWindsurfConnectPoolBackend } from '../src/backends/windsurf-connect-pool.js';
import { createProxyServer } from '../src/server.js';
import { decodeConnectFrames, encodeConnectFrame, gzipPayload, gunzipPayload } from '../src/protocol/windsurf/connect-frame.js';
import {
  WIRE_TYPE_VARINT,
  getAllFields,
  getField,
  parseFields,
  readStringField,
  writeMessageField,
  writeStringField,
  writeVarintField,
} from '../src/protocol/windsurf/protobuf-wire.js';

function account() {
  return { id: 'acc_tool', status: 'active', credentials: { jwt: 'jwt.test' } };
}

function tool() {
  return {
    name: 'Bash',
    description: 'Run a shell command',
    input_schema: {
      type: 'object',
      properties: { command: { type: 'string' } },
      required: ['command'],
      additionalProperties: false,
    },
  };
}

function body(overrides = {}) {
  return {
    model: 'claude-opus-4.6',
    max_tokens: 128,
    messages: [{ role: 'user', content: 'read package' }],
    tools: [tool()],
    ...overrides,
  };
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

async function post(base, payload) {
  const res = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer test',
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  return { status: res.status, text, json: tryJson(text), headers: res.headers };
}

function tryJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

describe('Windsurf tool loop integration', () => {
  it('returns an upstream Windsurf native tool call as a Claude Code tool_use', async () => {
    const backend = createWindsurfConnectPoolBackend({
      accounts: [account()],
      async fetchImpl() {
        return connectResponse([
          toolDeltaPayload('toolu_run', 'run_command', '{"CommandLine":"pwd"}'),
          finishPayload(10),
        ]);
      },
    });

    await withServer(backend, async (base) => {
      const res = await post(base, body());
      assert.equal(res.status, 200);
      assert.deepEqual(res.json.content, [{
        type: 'tool_use',
        id: 'toolu_run',
        name: 'Bash',
        input: { command: 'pwd' },
      }]);
      assert.equal(res.json.stop_reason, 'tool_use');
    });
  });

  it('encodes the next-round user tool_result into Windsurf role 4 history with the original id', async () => {
    let secondRequestPayload = null;
    let callCount = 0;
    const backend = createWindsurfConnectPoolBackend({
      accounts: [account()],
      async fetchImpl(url, init) {
        callCount += 1;
        if (callCount === 2) {
          secondRequestPayload = await extractRequestPayload(init.body);
          return connectResponse([textPayload('done')]);
        }
        return connectResponse([toolDeltaPayload('toolu_run', 'run_command', '{"CommandLine":"pwd"}'), finishPayload(10)]);
      },
    });

    await withServer(backend, async (base) => {
      const first = await post(base, body());
      assert.equal(first.status, 200);

      const second = await post(base, body({
        messages: [
          { role: 'user', content: 'read package' },
          { role: 'assistant', content: first.json.content },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_run', content: '/Users/butcher/Projects/win2claude' }] },
        ],
      }));
      assert.equal(second.status, 200);
      assert.equal(second.json.content[0].text, 'done');
    });

    const historyItems = getAllFields(parseFields(secondRequestPayload), 3).map(item => parseFields(item.value));
    const toolResult = historyItems.find(fields => Number(getField(fields, 2, WIRE_TYPE_VARINT)?.value) === 4);
    assert.ok(toolResult, 'expected role 4 tool_result history item');
    assert.equal(readStringField(toolResult, 7), 'toolu_run');
    assert.equal(readStringField(toolResult, 3), '/Users/butcher/Projects/win2claude');
  });

  it('joins split tool argument frames into valid JSON', async () => {
    const backend = createWindsurfConnectPoolBackend({
      accounts: [account()],
      async fetchImpl() {
        return connectResponse([
          toolDeltaPayload('toolu_split', 'run_command', '{"CommandLine":'),
          toolDeltaPayload(null, null, '"pwd"}'),
          finishPayload(10),
        ]);
      },
    });

    await withServer(backend, async (base) => {
      const res = await post(base, body());
      assert.equal(res.status, 200);
      assert.deepEqual(res.json.content[0].input, { command: 'pwd' });
    });
  });

  it('blocks wrong tool_choice names on JSON responses', async () => {
    const backend = createWindsurfConnectPoolBackend({
      accounts: [account()],
      async fetchImpl() {
        return connectResponse([toolDeltaPayload('toolu_wrong', 'run_command', '{"CommandLine":"pwd"}'), finishPayload(10)]);
      },
    });

    await withServer(backend, async (base) => {
      const res = await post(base, body({
        tools: [
          tool(),
          { name: 'Read', input_schema: { type: 'object', properties: { file_path: { type: 'string' } } } },
        ],
        tool_choice: { type: 'tool', name: 'Read' },
      }));
      assert.equal(res.status, 502);
      assert.equal(res.json.error.code, 'tool_choice_mismatch');
    });
  });

  it('blocks wrong tool_choice names on stream-handler responses', async () => {
    const backend = createWindsurfConnectPoolBackend({
      accounts: [account()],
      async fetchImpl() {
        return connectResponse([toolDeltaPayload('toolu_wrong', 'run_command', '{"CommandLine":"pwd"}'), finishPayload(10)]);
      },
    });

    await withServer(backend, async (base) => {
      const res = await post(base, body({
        stream: true,
        tools: [
          tool(),
          { name: 'Read', input_schema: { type: 'object', properties: { file_path: { type: 'string' } } } },
        ],
        tool_choice: { type: 'tool', name: 'Read' },
      }));
      assert.equal(res.status, 502);
      assert.equal(res.json.error.code, 'tool_choice_mismatch');
    });
  });

  it('blocks parallel tool_use when disabled on JSON and stream-handler paths', async () => {
    const upstream = async () => connectResponse([
      toolDeltaPayload('toolu_a', 'run_command', '{"CommandLine":"pwd"}'),
      toolDeltaPayload('toolu_b', 'run_command', '{"CommandLine":"ls"}'),
      finishPayload(10),
    ]);
    const backend = createWindsurfConnectPoolBackend({ accounts: [account()], fetchImpl: upstream });

    await withServer(backend, async (base) => {
      const json = await post(base, body({ tool_choice: { type: 'any', disable_parallel_tool_use: true } }));
      assert.equal(json.status, 502);
      assert.equal(json.json.error.code, 'parallel_tools_disabled');

      const stream = await post(base, body({ stream: true, tool_choice: { type: 'any', disable_parallel_tool_use: true } }));
      assert.equal(stream.status, 502);
      assert.equal(stream.json.error.code, 'parallel_tools_disabled');
    });
  });
});

async function extractRequestPayload(bodyBuffer) {
  const { frames } = decodeConnectFrames(bodyBuffer, { final: true });
  assert.equal(frames.length, 1);
  return gunzipPayload(frames[0].payload);
}

function toolDeltaPayload(id, name, args) {
  return writeMessageField(6, Buffer.concat([
    ...(id ? [writeStringField(1, id)] : []),
    ...(name ? [writeStringField(2, name)] : []),
    writeStringField(3, args),
  ]));
}

function textPayload(text) {
  return Buffer.concat([
    writeStringField(1, 'bot_text'),
    writeStringField(3, text),
    finishPayload(2),
  ]);
}

function finishPayload(status) {
  return writeVarintField(5, status);
}

async function connectResponse(payloads) {
  const frames = [];
  for (const payload of payloads) {
    frames.push(encodeConnectFrame(await gzipPayload(payload), { compressed: true }));
  }
  frames.push(encodeConnectFrame(Buffer.from('{}'), { flags: 0x03 }));
  return new Response(Buffer.concat(frames), {
    status: 200,
    headers: { 'content-type': 'application/connect+proto' },
  });
}
