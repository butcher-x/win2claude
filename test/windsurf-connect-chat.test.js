import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  accumulateWindsurfChatEvents,
  parseWindsurfChatConnectBuffer,
  parseWindsurfChatPayload,
  parseWindsurfChatConnectFrameStream,
  windsurfEventsError,
} from '../src/protocol/windsurf/connect-chat.js';
import {
  encodeConnectFrame,
  gzipPayload,
} from '../src/protocol/windsurf/connect-frame.js';
import {
  writeMessageField,
  writeStringField,
  writeVarintField,
} from '../src/protocol/windsurf/protobuf-wire.js';

const CAPTURE_DIR = new URL('../docs/captures/windsurf-full-20260520-1243/decoded/', import.meta.url);

function eventTypes(events) {
  return events.map(event => event.type);
}

function concatPayload(fields) {
  return Buffer.concat(fields);
}

async function parseCapture(name) {
  const buffer = await readFile(new URL(name, CAPTURE_DIR));
  return parseWindsurfChatConnectBuffer(buffer);
}

describe('Windsurf GetChatMessage response parser', () => {
  it('parses a text delta from field 3', () => {
    const events = parseWindsurfChatPayload(concatPayload([
      writeStringField(1, 'bot-test'),
      writeStringField(3, 'hello'),
    ]));

    assert.deepEqual(eventTypes(events), ['message_start', 'text_delta']);
    assert.equal(events[0].bot_id, 'bot-test');
    assert.equal(events[1].text, 'hello');
  });

  it('parses a thinking delta from field 9', () => {
    const events = parseWindsurfChatPayload(concatPayload([
      writeStringField(9, 'thinking out loud'),
    ]));

    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'thinking_delta');
    assert.equal(events[0].thinking, 'thinking out loud');
  });

  it('parses split tool call deltas and aggregates id, name, and args', () => {
    const events = [
      ...parseWindsurfChatPayload(writeMessageField(6, concatPayload([
        writeStringField(1, 'toolu_abc123'),
        writeStringField(2, 'read_file'),
      ]))),
      ...parseWindsurfChatPayload(writeMessageField(6, writeStringField(3, '{"path":'))),
      ...parseWindsurfChatPayload(writeMessageField(6, writeStringField(3, '"README.md"}'))),
    ];

    assert.deepEqual(eventTypes(events), ['tool_call_delta', 'tool_call_delta', 'tool_call_delta']);
    const acc = accumulateWindsurfChatEvents(events);
    assert.equal(acc.tools.length, 1);
    assert.deepEqual(acc.tools[0], {
      id: 'toolu_abc123',
      name: 'read_file',
      input_json: '{"path":"README.md"}',
    });
  });

  it('turns an async Connect frame stream into ordered Windsurf events', async () => {
    const frames = [
      {
        compressed: true,
        trailer: false,
        flags: 1,
        payload: await gzipPayload(concatPayload([
          writeStringField(1, 'bot-stream'),
          writeStringField(3, 'hello '),
        ])),
      },
      {
        compressed: true,
        trailer: false,
        flags: 1,
        payload: await gzipPayload(concatPayload([
          writeStringField(3, 'world'),
          writeVarintField(5, 2),
        ])),
      },
    ];

    const events = [];
    for await (const event of parseWindsurfChatConnectFrameStream(frames)) events.push(event);

    assert.deepEqual(eventTypes(events), ['message_start', 'text_delta', 'text_delta', 'finish']);
    assert.equal(accumulateWindsurfChatEvents(events).text, 'hello world');
  });

  it('parses captured 0040 thinking, text, tool call, usage, finish, and trailer events', async () => {
    const { events, frames, rest } = await parseCapture('0040.GetChatMessage.response.bin');
    const acc = accumulateWindsurfChatEvents(events);

    assert.equal(rest.length, 0);
    assert.equal(frames.length, 17);
    assert.equal(events.some(event => event.type === 'thinking_delta'), true);
    assert.equal(events.some(event => event.type === 'thinking_signature'), true);
    assert.equal(events.some(event => event.type === 'text_delta'), true);
    assert.equal(events.some(event => event.type === 'tool_call_delta'), true);
    assert.equal(events.some(event => event.type === 'usage'), true);
    assert.equal(events.some(event => event.reason === 'connect_trailer'), true);

    assert.equal(acc.bot_id, 'bot-4dda8eb4-21e9-42ed-9c4c-a20632fe88ca');
    assert.match(acc.thinking, /user is asking me to read a project/);
    assert.match(acc.text, /当前没有激活的工作区/);
    assert.equal(acc.tools[0].id, 'toolu_012XzKttcz8KYCGxwzppzuGN');
    assert.equal(acc.tools[0].name, 'list_dir');
    assert.match(acc.tools[0].input_json, /CascadeProjects/);
    assert.equal(acc.usage.input_tokens, 6);
    assert.equal(acc.usage.output_tokens, 242);
    assert.equal(acc.usage.cache_creation_input_tokens, 5271);
    assert.equal(acc.usage.cache_read_input_tokens, 11483);
    assert.equal(acc.usage.cache_creation.ephemeral_5m_input_tokens, 0);
    assert.deepEqual(acc.finish, { raw_status: 10, stop_reason: 'tool_use' });
  });

  it('parses captured 0048 as a pure text response with end_turn finish', async () => {
    const { events, frames } = await parseCapture('0048.GetChatMessage.response.bin');
    const acc = accumulateWindsurfChatEvents(events);

    assert.equal(frames.length, 11);
    assert.equal(acc.tools.length, 0);
    assert.match(acc.text, /项目阅读请求/);
    assert.match(acc.text, /具体的项目路径/);
    assert.equal(acc.finish.raw_status, 2);
    assert.equal(acc.finish.stop_reason, 'end_turn');
    assert.equal(acc.usage.input_tokens, 1796);
    assert.equal(acc.usage.output_tokens, 63);
    assert.equal(acc.usage.cache_creation_input_tokens, 0);
    assert.equal(acc.usage.cache_read_input_tokens, 0);
  });

  it('parses captured 0163 as a tool-use response without visible text', async () => {
    const { events } = await parseCapture('0163.GetChatMessage.response.bin');
    const acc = accumulateWindsurfChatEvents(events);

    assert.equal(acc.text, '');
    assert.equal(acc.tools.length, 1);
    assert.equal(acc.tools[0].id, 'toolu_01DwEPPycgNwM6LLG9vHRNCD');
    assert.equal(acc.tools[0].name, 'list_dir');
    assert.match(acc.tools[0].input_json, /win2claude\/docs/);
    assert.equal(acc.finish.stop_reason, 'tool_use');
    assert.equal(acc.usage.input_tokens, 1);
    assert.equal(acc.usage.output_tokens, 88);
    assert.equal(acc.usage.cache_creation_input_tokens, 1139);
    assert.equal(acc.usage.cache_read_input_tokens, 30891);
    assert.equal(acc.usage.cache_creation.ephemeral_5m_input_tokens, 0);
  });

  it('returns unknown/debug events for malformed nested tool payloads', () => {
    const malformedTool = Buffer.concat([writeMessageField(6, Buffer.from([0xff, 0xff, 0xff]))]);
    const events = parseWindsurfChatPayload(malformedTool);

    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'unknown');
    assert.equal(events[0].reason, 'malformed_tool_call_delta');
    assert.equal(events[0].fallback.tool_use_id, null);
  });

  it('keeps unknown finish statuses as debug metadata without guessing', () => {
    const events = parseWindsurfChatPayload(writeVarintField(5, 99));

    assert.deepEqual(events[0], {
      type: 'finish',
      raw_status: 99,
      stop_reason: null,
      raw: { field: 5 },
    });
  });

  it('maps finish status 4 to end_turn from current upstream', () => {
    const events = parseWindsurfChatPayload(writeVarintField(5, 4));

    assert.equal(events[0].stop_reason, 'end_turn');
  });

  it('decodes gzipped Connect trailer errors', async () => {
    const trailer = JSON.stringify({
      error: { code: 'invalid_argument', message: 'an internal error occurred' },
    });
    const { events } = await parseWindsurfChatConnectBuffer(encodeConnectFrame(
      await gzipPayload(Buffer.from(trailer)),
      { flags: 0x03 },
    ));

    const error = windsurfEventsError(events);
    assert.equal(error.code, 'invalid_argument');
    assert.equal(error.status, 502);
    assert.match(error.message, /internal error/);
  });

  it('treats permission_denied rate-limit trailers as 429', async () => {
    const trailer = JSON.stringify({
      error: {
        code: 'permission_denied',
        message: 'Reached message rate limit for this model. Please try again later.',
      },
    });
    const { events } = await parseWindsurfChatConnectBuffer(encodeConnectFrame(
      await gzipPayload(Buffer.from(trailer)),
      { flags: 0x03 },
    ));

    const error = windsurfEventsError(events);
    assert.equal(error.code, 'permission_denied');
    assert.equal(error.status, 429);
    assert.match(error.message, /rate limit/);
  });

  it('treats permission_denied internal-error trailers as upstream api errors', async () => {
    const trailer = JSON.stringify({
      error: {
        code: 'permission_denied',
        message: 'an internal error occurred (trace ID: trace_123)',
      },
    });
    const { events } = await parseWindsurfChatConnectBuffer(encodeConnectFrame(
      await gzipPayload(Buffer.from(trailer)),
      { flags: 0x03 },
    ));

    const error = windsurfEventsError(events);
    assert.equal(error.code, 'permission_denied');
    assert.equal(error.status, 502);
    assert.match(error.message, /internal error/);
  });
});
