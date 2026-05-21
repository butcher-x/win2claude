import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createProxyServer } from '../src/server.js';
import { writeMessageAsSse } from '../src/protocol/anthropic/sse-renderer.js';
import { parseAnthropicSse, reconstructAnthropicStream, validateAnthropicStream } from '../src/protocol/anthropic/stream.js';

const execFileAsync = promisify(execFile);

const usage = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };

function makeMessage(content, extra = {}) {
  return {
    id: extra.id || `msg_e2e_${Math.random().toString(16).slice(2)}`,
    type: 'message',
    role: 'assistant',
    content,
    model: 'claude-opus-4.6',
    stop_reason: extra.stop_reason || (content.some(block => block.type === 'tool_use') ? 'tool_use' : 'end_turn'),
    stop_sequence: null,
    usage: extra.usage || usage,
  };
}

function toolUse(id, name, input) {
  return { type: 'tool_use', id, name, input };
}

function createScriptedClaudeCodeBackend() {
  return {
    name: 'scripted-claude-code-e2e',
    health: () => ({ backend: 'scripted-claude-code-e2e' }),
    async listModels() {
      return { kind: 'json', status: 200, body: { object: 'list', data: [{ id: 'claude-opus-4.6', object: 'model' }] } };
    },
    async messages({ body, ir }) {
      const lastText = latestUserText(body);
      const toolResults = latestToolResults(body);

      if (/upstream-error/i.test(lastText)) {
        return {
          kind: 'json',
          status: 429,
          body: { error: { type: 'rate_limit_exceeded', message: 'scripted rate limit' } },
          headers: { 'content-type': 'application/json' },
        };
      }

      if (body.stream) {
        return {
          kind: 'stream-handler',
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
          handler: async (res) => {
            await writeMessageAsSse(res, makeMessage([{ type: 'text', text: Array.from({ length: 40 }, (_, i) => String(i + 1)).join('\n') }]));
          },
        };
      }

      if (/bad-none-policy/i.test(lastText)) {
        return { kind: 'json', status: 200, body: makeMessage([toolUse('toolu_bad', 'Read', { file_path: 'target.txt' })]) };
      }

      if (/tool-loop/i.test(lastText) || toolResults.length) {
        return { kind: 'json', status: 200, body: nextToolLoopMessage(toolResults) };
      }

      assert.equal('tool_choice' in body, false);

      if (ir.tool_choice?.type === 'any') {
        return { kind: 'json', status: 200, body: makeMessage([toolUse('toolu_any', 'Read', { file_path: 'target.txt' })]) };
      }

      if (body.thinking?.type === 'enabled') {
        return { kind: 'json', status: 200, body: makeMessage([{ type: 'thinking', thinking: 'plan briefly' }, { type: 'text', text: 'thinking-ok' }]) };
      }

      if (/stop-test/i.test(lastText)) {
        return { kind: 'json', status: 200, body: makeMessage([{ type: 'text', text: 'alpha STOP beta' }]) };
      }

      if (systemText(body).includes('UPPERCASE')) {
        return { kind: 'json', status: 200, body: makeMessage([{ type: 'text', text: 'PONG' }]) };
      }

      if ((body.messages || []).length > 1) {
        return { kind: 'json', status: 200, body: makeMessage([{ type: 'text', text: 'alpha' }]) };
      }

      return { kind: 'json', status: 200, body: makeMessage([{ type: 'text', text: 'hello-ok' }]) };
    },
  };
}

function nextToolLoopMessage(toolResults) {
  if (toolResults.length === 0) {
    return makeMessage([toolUse('toolu_read', 'Read', { file_path: 'target.txt' })]);
  }
  if (toolResults.length === 1) {
    assert.match(String(toolResults[0].content), /original/);
    return makeMessage([toolUse('toolu_edit', 'Edit', {
      file_path: 'target.txt',
      old_string: 'original',
      new_string: 'updated',
    })]);
  }
  if (toolResults.length === 2) {
    assert.match(String(toolResults[1].content), /edited/);
    return makeMessage([toolUse('toolu_bash', 'Bash', { command: 'cat target.txt' })]);
  }
  assert.match(String(toolResults.at(-1).content), /updated/);
  return makeMessage([{ type: 'text', text: 'tool loop complete: updated' }]);
}

async function withServer(fn) {
  const server = createProxyServer({ backend: createScriptedClaudeCodeBackend() });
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
    max_tokens: 256,
    messages: [{ role: 'user', content: 'hello' }],
    ...overrides,
  };
}

function latestUserText(body) {
  return (body.messages || [])
    .filter(message => message.role === 'user')
    .flatMap(message => Array.isArray(message.content) ? message.content : [{ type: 'text', text: message.content || '' }])
    .filter(block => block.type === 'text')
    .map(block => block.text || '')
    .join('\n');
}

function latestToolResults(body) {
  return (body.messages || [])
    .flatMap(message => Array.isArray(message.content) ? message.content : [])
    .filter(block => block?.type === 'tool_result');
}

function systemText(body) {
  const system = body.system || '';
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) return system.map(block => block?.text || '').join('\n');
  return '';
}

async function runLocalTool(workdir, block) {
  if (block.name === 'Read') {
    return await fs.readFile(path.join(workdir, block.input.file_path), 'utf8');
  }
  if (block.name === 'Edit') {
    const file = path.join(workdir, block.input.file_path);
    const before = await fs.readFile(file, 'utf8');
    assert.match(before, new RegExp(block.input.old_string));
    await fs.writeFile(file, before.replace(block.input.old_string, block.input.new_string));
    return 'edited';
  }
  if (block.name === 'Bash') {
    const { stdout, stderr } = await execFileAsync('/bin/sh', ['-lc', block.input.command], { cwd: workdir });
    return `${stdout}${stderr}`;
  }
  throw new Error(`unknown local tool: ${block.name}`);
}

const tools = [
  {
    name: 'Read',
    description: 'Read a file from the local workspace.',
    input_schema: {
      type: 'object',
      properties: { file_path: { type: 'string' } },
      required: ['file_path'],
      additionalProperties: false,
    },
  },
  {
    name: 'Edit',
    description: 'Replace exact text in a file.',
    input_schema: {
      type: 'object',
      properties: {
        file_path: { type: 'string' },
        old_string: { type: 'string' },
        new_string: { type: 'string' },
      },
      required: ['file_path', 'old_string', 'new_string'],
      additionalProperties: false,
    },
  },
  {
    name: 'Bash',
    description: 'Run a local shell command.',
    input_schema: {
      type: 'object',
      properties: { command: { type: 'string' } },
      required: ['command'],
      additionalProperties: false,
    },
  },
];

describe('Claude Code end-to-end protocol acceptance', () => {
  it('covers hello, system, multi-turn, thinking, stop, stream, tool_choice, and upstream error', async () => {
    await withServer(async (base) => {
      assert.equal((await post(base, baseBody())).json.content[0].text, 'hello-ok');

      const system = await post(base, baseBody({
        system: 'Always answer in UPPERCASE.',
        messages: [{ role: 'user', content: 'pong' }],
      }));
      assert.equal(system.json.content[0].text, 'PONG');

      const multi = await post(base, baseBody({
        messages: [
          { role: 'user', content: 'Remember alpha.' },
          { role: 'assistant', content: 'Stored.' },
          { role: 'user', content: 'What did I ask you to remember?' },
        ],
      }));
      assert.equal(multi.json.content[0].text, 'alpha');

      const thinking = await post(base, baseBody({ thinking: { type: 'enabled', budget_tokens: 64 } }));
      assert.equal(thinking.json.content[0].type, 'thinking');
      assert.equal(thinking.json.content[1].text, 'thinking-ok');

      const stopped = await post(base, baseBody({
        stop_sequences: ['STOP'],
        messages: [{ role: 'user', content: 'stop-test' }],
      }));
      assert.equal(stopped.json.content[0].text, 'alpha ');
      assert.equal(stopped.json.stop_reason, 'stop_sequence');
      assert.equal(stopped.json.stop_sequence, 'STOP');

      const stream = await post(base, baseBody({ stream: true }));
      const events = parseAnthropicSse(stream.text);
      assert.equal(validateAnthropicStream(events).ok, true);
      assert.match(reconstructAnthropicStream(events).content[0].text, /40/);

      const none = await post(base, baseBody({
        tools,
        tool_choice: { type: 'none' },
        messages: [{ role: 'user', content: 'bad-none-policy' }],
      }));
      assert.equal(none.status, 502);
      assert.equal(none.json.error.type, 'model_error');
      assert.equal(none.json.error.code, 'tool_choice_none');

      const any = await post(base, baseBody({
        tools,
        tool_choice: { type: 'any' },
        messages: [{ role: 'user', content: 'please use a tool' }],
      }));
      assert.equal(any.status, 200);
      assert.equal(any.json.content[0].type, 'tool_use');

      const error = await post(base, baseBody({ messages: [{ role: 'user', content: 'upstream-error' }] }));
      assert.equal(error.status, 429);
      assert.equal(error.json.error.type, 'rate_limit_error');
    });
  });

  it('completes a Claude Code style local tool loop: read, edit, command, tool_result follow-up', async () => {
    const workdir = await fs.mkdtemp(path.join(os.tmpdir(), 'win2claude-e2e-'));
    try {
      await fs.writeFile(path.join(workdir, 'target.txt'), 'original\n');
      await withServer(async (base) => {
        const messages = [{ role: 'user', content: 'tool-loop: read target.txt, edit original to updated, then cat it.' }];
        let final = null;

        for (let turn = 0; turn < 8; turn += 1) {
          const res = await post(base, baseBody({ tools, messages }));
          assert.equal(res.status, 200, res.text);
          const assistant = res.json;
          messages.push({ role: 'assistant', content: assistant.content });

          const toolBlocks = assistant.content.filter(block => block.type === 'tool_use');
          if (!toolBlocks.length) {
            final = assistant;
            break;
          }

          messages.push({
            role: 'user',
            content: await Promise.all(toolBlocks.map(async block => ({
              type: 'tool_result',
              tool_use_id: block.id,
              content: await runLocalTool(workdir, block),
            }))),
          });
        }

        assert.ok(final, 'tool loop did not finish');
        assert.equal(final.content[0].text, 'tool loop complete: updated');
        assert.equal(await fs.readFile(path.join(workdir, 'target.txt'), 'utf8'), 'updated\n');
      });
    } finally {
      await fs.rm(workdir, { recursive: true, force: true });
    }
  });
});
