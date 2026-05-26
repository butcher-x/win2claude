import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { anthropicToRequestIR } from '../src/protocol/anthropic/parse-request.js';
import { resolveWindModel } from '../src/protocol/windsurf/model-catalog.js';
import { renderChatRequest } from '../src/protocol/windsurf/render-chat-request.js';
import {
  WIRE_TYPE_FIXED64,
  WIRE_TYPE_LENGTH_DELIMITED,
  WIRE_TYPE_VARINT,
  getAllFields,
  getField,
  parseFields,
  readMessageField,
  readStringField,
} from '../src/protocol/windsurf/protobuf-wire.js';

function irFrom(body) {
  return anthropicToRequestIR(body, {
    authorization: 'Bearer caller-secret',
    'anthropic-version': '2023-06-01',
  }, { requestId: 'req_test' });
}

function render(body, options = {}) {
  const ir = irFrom(body);
  const windModel = resolveWindModel(ir.model, { thinking: ir.thinking });
  assert.equal(windModel.ok, true);
  return {
    ir,
    windModel,
    ...renderChatRequest({
      ir,
      windModel,
      accountMetadata: {
        userId: 'user_123',
        jwt: 'jwt.secret.value',
        apiKey: 'devin-session-token$secret',
        appVersion: '1.48.2',
      },
      session: {
        sessionId: 'session-uuid',
        requestId: 'request-uuid',
        now: new Date('2026-05-20T00:00:00Z'),
      },
      ...options,
    }),
  };
}

function fieldNumbers(fields) {
  return fields.map(field => field.field);
}

function readDoubleField(fields, field) {
  const item = getField(fields, field, WIRE_TYPE_FIXED64);
  return item ? item.value.readDoubleLE(0) : null;
}

describe('Windsurf GetChatMessage request renderer', () => {
  it('renders a text-only IR into the expected top-level fields', () => {
    const { payload, debug } = render({
      model: 'claude-opus-4.6',
      max_tokens: 128,
      system: 'Be terse.',
      messages: [{ role: 'user', content: 'hello' }],
    });

    const fields = parseFields(payload);
    for (const expected of [1, 2, 3, 7, 8, 9, 12, 13, 15, 16, 20, 21, 22]) {
      assert.ok(fieldNumbers(fields).includes(expected), `expected top-level field ${expected}`);
    }
    assert.equal(readStringField(fields, 21), 'claude-opus-4-6');
    assert.equal(readStringField(fields, 22), 'session-uuid');
    assert.equal(Number(getField(fields, 7, WIRE_TYPE_VARINT).value), 5);
    assert.equal(Number(getField(fields, 20, WIRE_TYPE_VARINT).value), 1);
    assert.match(readStringField(fields, 2), /Cascade/);
    assert.match(readStringField(fields, 2), /Be terse/);

    const metadata = readMessageField(fields, 1);
    assert.equal(readStringField(metadata, 3), 'devin-session-token$secret');
    assert.equal(readStringField(metadata, 20), 'user_123');
    assert.equal(readStringField(metadata, 21), 'jwt.secret.value');
    assert.equal(readStringField(metadata, 32), 'devin-session-token$secret');
    assert.ok(getField(metadata, 30, WIRE_TYPE_LENGTH_DELIMITED));

    const options = readMessageField(fields, 8);
    assert.equal(Number(getField(options, 3, WIRE_TYPE_VARINT).value), 200);
    assert.equal(Number(getField(options, 7, WIRE_TYPE_VARINT).value), 50);
    assert.deepEqual(getAllFields(options, 9).map(field => field.value.toString('utf8')), [
      '<|user|>',
      '<|bot|>',
      '<|context_request|>',
      '<|endoftext|>',
      '<|end_of_turn|>',
    ]);

    const history = parseFields(getField(fields, 3, WIRE_TYPE_LENGTH_DELIMITED).value);
    assert.equal(Number(getField(history, 2, WIRE_TYPE_VARINT).value), 1);
    assert.equal(readStringField(history, 3), 'hello');
    assert.equal(debug.history_count, 1);
    assert.equal(debug.tool_count, 0);
  });

  it('keeps captured Windsurf sampling defaults when caller sampling controls are present', () => {
    const { payload, ir } = render({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 128,
      temperature: 0,
      top_p: 0.8,
      top_k: 40,
      messages: [{ role: 'user', content: 'hello' }],
    });

    const options = readMessageField(parseFields(payload), 8);
    assert.deepEqual(ir.controls.sampling, { temperature: 0, top_p: 0.8, top_k: 40 });
    assert.equal(readDoubleField(options, 5), 0.4);
    assert.equal(readDoubleField(options, 6), 0.4);
    assert.equal(Number(getField(options, 7, WIRE_TYPE_VARINT).value), 50);
  });

  it('filters Claude Code identity system prompts before forwarding to Windsurf', () => {
    const { payload, debug } = render({
      model: 'claude-opus-4.6',
      max_tokens: 128,
      system: [
        { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.143' },
        { type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude." },
        { type: 'text', text: 'Always answer in UPPERCASE.' },
      ],
      messages: [{ role: 'user', content: 'hello' }],
    });

    const system = readStringField(parseFields(payload), 2);
    assert.match(system, /Cascade/);
    assert.match(system, /UPPERCASE/);
    assert.doesNotMatch(system, /Claude Code/);
    assert.doesNotMatch(system, /x-anthropic-billing-header/);
    assert.equal(debug.prompt_chars, system.length);
  });

  it('renders Claude Code tool declarations as Windsurf native field 10 tools', () => {
    const { payload, debug } = render({
      model: 'claude-opus-4.6',
      max_tokens: 128,
      messages: [{ role: 'user', content: 'run pwd' }],
      tools: [{
        name: 'Bash',
        description: 'Run a shell command',
        input_schema: {
          type: 'object',
          properties: { command: { type: 'string' } },
          required: ['command'],
        },
      }],
    });

    const fields = parseFields(payload);
    const toolFields = getAllFields(fields, 10);
    assert.equal(toolFields.length, 1);
    const tool = parseFields(toolFields[0].value);
    assert.equal(readStringField(tool, 1), 'run_command');
    assert.match(readStringField(tool, 2), /shell command/);
    assert.match(readStringField(tool, 3), /CommandLine/);
    assert.deepEqual(debug.tool_translation.mapped, [{ source: 'Bash', target: 'run_command' }]);
  });

  it('does not expose unmapped Claude Code tools as fake Windsurf native tools', () => {
    const { payload, debug } = render({
      model: 'claude-opus-4.6',
      max_tokens: 128,
      messages: [{ role: 'user', content: 'schedule work' }],
      tools: [{
        name: 'CronCreate',
        description: 'Create a cron',
        input_schema: { type: 'object', properties: {}, additionalProperties: false },
      }],
    });

    assert.equal(getAllFields(parseFields(payload), 10).length, 0);
    assert.deepEqual(debug.tool_translation.omitted, ['CronCreate']);
  });

  it('preserves tool_result history tool ids in repeated field 3', () => {
    const { payload } = render({
      model: 'claude-opus-4.6',
      max_tokens: 128,
      messages: [
        { role: 'user', content: 'list docs' },
        {
          role: 'assistant',
          content: [{
            type: 'tool_use',
            id: 'toolu_list',
            name: 'list_dir',
            input: { path: 'docs' },
          }],
        },
        {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'toolu_list',
            content: 'docs/a.md\ndocs/b.md',
          }],
        },
      ],
      tools: [{
        name: 'list_dir',
        input_schema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      }],
    });

    const historyItems = getAllFields(parseFields(payload), 3).map(item => parseFields(item.value));
    const toolResult = historyItems.find(fields => Number(getField(fields, 2, WIRE_TYPE_VARINT)?.value) === 4);
    assert.ok(toolResult, 'expected a tool_result history item');
    assert.equal(readStringField(toolResult, 7), 'toolu_list');
    assert.equal(readStringField(toolResult, 3), 'docs/a.md\ndocs/b.md');
  });

  it('renders assistant Claude tool_use history as Windsurf native tool_use history', () => {
    const { payload } = render({
      model: 'claude-opus-4.6',
      max_tokens: 128,
      messages: [
        { role: 'user', content: 'run pwd' },
        {
          role: 'assistant',
          content: [{
            type: 'tool_use',
            id: 'toolu_bash',
            name: 'Bash',
            input: { command: 'pwd' },
          }],
        },
      ],
      tools: [{
        name: 'Bash',
        input_schema: {
          type: 'object',
          properties: { command: { type: 'string' } },
          required: ['command'],
        },
      }],
    });

    const historyItems = getAllFields(parseFields(payload), 3).map(item => parseFields(item.value));
    const assistant = historyItems.find(fields => Number(getField(fields, 2, WIRE_TYPE_VARINT)?.value) === 2);
    const toolUse = parseFields(getField(assistant, 6, WIRE_TYPE_LENGTH_DELIMITED).value);
    assert.equal(readStringField(toolUse, 1), 'toolu_bash');
    assert.equal(readStringField(toolUse, 2), 'run_command');
    assert.equal(readStringField(toolUse, 3), '{"CommandLine":"pwd"}');
  });

  it('selects the thinking model uid for thinking requests', () => {
    const { payload } = render({
      model: 'claude-opus-4.6',
      max_tokens: 128,
      thinking: { type: 'enabled', budget_tokens: 64 },
      messages: [{ role: 'user', content: 'think first' }],
    });

    assert.equal(readStringField(parseFields(payload), 21), 'claude-opus-4-6-thinking');
  });

  it('does not expose tools when tool_choice is none', () => {
    const { payload, debug } = render({
      model: 'claude-opus-4.6',
      max_tokens: 128,
      messages: [{ role: 'user', content: 'do not use tools' }],
      tool_choice: { type: 'none' },
      tools: [{
        name: 'read_file',
        input_schema: { type: 'object', properties: {} },
      }],
    });

    assert.equal(getAllFields(parseFields(payload), 10).length, 0);
    assert.equal(debug.tool_count, 0);
  });

  it('exposes only the selected tool for tool_choice tool and writes prompt constraints', () => {
    const { payload, debug } = render({
      model: 'claude-opus-4.6',
      max_tokens: 128,
      messages: [{ role: 'user', content: 'read package' }],
      tool_choice: { type: 'tool', name: 'Read' },
      tools: [
        {
          name: 'Bash',
          description: 'Run a shell command',
          input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
        },
        {
          name: 'Read',
          description: 'Read a file',
          input_schema: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] },
        },
      ],
    });

    const fields = parseFields(payload);
    const toolFields = getAllFields(fields, 10);
    assert.equal(toolFields.length, 1);
    assert.equal(readStringField(parseFields(toolFields[0].value), 1), 'read_file');
    assert.deepEqual(debug.tool_translation.mapped, [{ source: 'Read', target: 'read_file' }]);
    const system = readStringField(fields, 2);
    assert.match(system, /You must call Read/);
    assert.match(system, /<tool_call>/);
    assert.doesNotMatch(system, /Bash: Run a shell command/);
  });

  it('writes text tool protocol for unmapped required tools', () => {
    const { payload, debug } = render({
      model: 'claude-opus-4.6',
      max_tokens: 128,
      messages: [{ role: 'user', content: 'classify' }],
      tool_choice: { type: 'tool', name: 'classify_result' },
      tools: [{
        name: 'classify_result',
        description: 'Return classification',
        input_schema: {
          type: 'object',
          properties: { decision: { type: 'string' } },
          required: ['decision'],
        },
      }],
    });

    assert.equal(getAllFields(parseFields(payload), 10).length, 0);
    assert.deepEqual(debug.tool_translation.omitted, ['classify_result']);
    const system = readStringField(parseFields(payload), 2);
    assert.match(system, /You must call classify_result/);
    assert.match(system, /"name":"TOOL_NAME"/);
    assert.match(system, /"decision"/);
  });

  it('renders base64 image blocks as Windsurf user history images', () => {
    const { payload, debug } = render({
      model: 'claude-opus-4.6',
      max_tokens: 128,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'what is this?' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
        ],
      }],
    });

    const history = readMessageField(parseFields(payload), 3);
    assert.equal(Number(getField(history, 2, WIRE_TYPE_VARINT).value), 1);
    assert.equal(readStringField(history, 3), 'what is this?');
    const image = readMessageField(history, 10);
    assert.equal(readStringField(image, 1), 'aGVsbG8=');
    assert.equal(readStringField(image, 2), 'image/png');
    assert.equal(debug.image_count, 1);
  });

  it('rejects non-base64 image sources at the Anthropic parser boundary', () => {
    assert.throws(
      () => irFrom({
        model: 'claude-opus-4.6',
        max_tokens: 128,
        messages: [{
          role: 'user',
          content: [{
            type: 'image',
            source: { type: 'url', url: 'https://example.com/image.png' },
          }],
        }],
      }),
      error => error.type === 'invalid_request_error' && error.code === 'unsupported_image_source',
    );
  });

  it('keeps debug output redacted from account and caller secrets', () => {
    const { debug } = render({
      model: 'claude-opus-4.6',
      max_tokens: 128,
      messages: [{ role: 'user', content: 'hello' }],
    });

    const encoded = JSON.stringify(debug);
    assert.equal(encoded.includes('jwt.secret.value'), false);
    assert.equal(encoded.includes('devin-session-token$secret'), false);
    assert.equal(encoded.includes('caller-secret'), false);
    assert.equal(encoded.includes('password'), false);
    assert.equal(debug.has_account_jwt, true);
  });
});
