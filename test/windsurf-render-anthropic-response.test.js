import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseAnthropicSse, reconstructAnthropicStream, validateAnthropicStream } from '../src/protocol/anthropic/stream.js';
import {
  createAnthropicSseDeltaRenderer,
  windsurfEventsToAnthropicMessage,
  writeWindsurfEventsAsAnthropicSse,
} from '../src/protocol/windsurf/render-anthropic-response.js';

function baseRequestIR(overrides = {}) {
  return {
    model: 'claude-opus-4.6',
    max_tokens: 128,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    tools: [],
    tool_choice: null,
    thinking: null,
    stop_sequences: [],
    ...overrides,
  };
}

function writableCollector() {
  return {
    chunks: [],
    destroyed: false,
    writableEnded: false,
    write(chunk) {
      this.chunks.push(String(chunk));
    },
    end() {
      this.writableEnded = true;
    },
    text() {
      return this.chunks.join('');
    },
  };
}

describe('Windsurf events to Anthropic response renderer', () => {
  it('renders text events into an Anthropic message', () => {
    const message = windsurfEventsToAnthropicMessage([
      { type: 'message_start', bot_id: 'bot_text' },
      { type: 'text_delta', text: 'hello ' },
      { type: 'text_delta', text: 'world' },
      { type: 'usage', usage: { input_tokens: 12, output_tokens: 3 } },
      { type: 'finish', raw_status: 2, stop_reason: 'end_turn' },
    ], { requestIR: baseRequestIR(), id: 'msg_text' });

    assert.equal(message.id, 'msg_text');
    assert.equal(message.type, 'message');
    assert.equal(message.role, 'assistant');
    assert.deepEqual(message.content, [{ type: 'text', text: 'hello world' }]);
    assert.equal(message.model, 'claude-opus-4.6');
    assert.equal(message.stop_reason, 'end_turn');
    assert.deepEqual(message.usage, {
      input_tokens: 12,
      output_tokens: 3,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
    });
  });

  it('preserves thinking before text only when thinking was requested', () => {
    const events = [
      { type: 'thinking_delta', thinking: 'plan ' },
      { type: 'thinking_delta', thinking: 'first' },
      { type: 'thinking_signature', signature: 'sig' },
      { type: 'text_delta', text: 'answer' },
      { type: 'finish', raw_status: 2, stop_reason: 'end_turn' },
    ];

    const withThinking = windsurfEventsToAnthropicMessage(events, {
      requestIR: baseRequestIR({ thinking: { type: 'enabled', budget_tokens: 64 } }),
    });
    assert.deepEqual(withThinking.content, [
      { type: 'thinking', thinking: 'plan first', signature: 'sig' },
      { type: 'text', text: 'answer' },
    ]);

    const withoutThinking = windsurfEventsToAnthropicMessage(events, { requestIR: baseRequestIR() });
    assert.deepEqual(withoutThinking.content, [{ type: 'text', text: 'answer' }]);
  });

  it('aggregates split tool call args into a native tool_use block', () => {
    const message = windsurfEventsToAnthropicMessage([
      { type: 'tool_call_delta', tool_use_id: 'toolu_read', name: 'Read', input_json_delta: '' },
      { type: 'tool_call_delta', input_json_delta: '{"file_path":' },
      { type: 'tool_call_delta', input_json_delta: '"README.md"}' },
      { type: 'finish', raw_status: 10, stop_reason: 'tool_use' },
    ], {
      requestIR: baseRequestIR({
        tools: [{
          name: 'Read',
          input_schema: {
            type: 'object',
            properties: { file_path: { type: 'string' } },
            required: ['file_path'],
            additionalProperties: false,
          },
        }],
      }),
    });

    assert.deepEqual(message.content, [{
      type: 'tool_use',
      id: 'toolu_read',
      name: 'Read',
      input: { file_path: 'README.md' },
    }]);
    assert.equal(message.stop_reason, 'tool_use');
  });

  it('translates Windsurf native tool calls back to Claude Code tool_use blocks', () => {
    const message = windsurfEventsToAnthropicMessage([
      { type: 'tool_call_delta', tool_use_id: 'toolu_run', name: 'run_command', input_json_delta: '{"CommandLine":"pwd"}' },
      { type: 'finish', raw_status: 10, stop_reason: 'tool_use' },
    ], {
      requestIR: baseRequestIR({
        tools: [{
          name: 'Bash',
          input_schema: {
            type: 'object',
            properties: { command: { type: 'string' } },
            required: ['command'],
            additionalProperties: false,
          },
        }],
      }),
    });

    assert.deepEqual(message.content, [{
      type: 'tool_use',
      id: 'toolu_run',
      name: 'Bash',
      input: { command: 'pwd' },
    }]);
    assert.equal(message.stop_reason, 'tool_use');
  });


  it('returns a model_error for invalid tool JSON instead of inventing empty input', () => {
    assert.throws(
      () => windsurfEventsToAnthropicMessage([
        { type: 'tool_call_delta', tool_use_id: 'toolu_read', name: 'Read', input_json_delta: '{"file_path":' },
      ], { requestIR: baseRequestIR() }),
      error => error.type === 'model_error' && error.code === 'invalid_windsurf_tool_json',
    );
  });

  it('parses text tool_call protocol into Claude tool_use blocks', () => {
    const message = windsurfEventsToAnthropicMessage([
      { type: 'text_delta', text: 'Working...\n<tool_call>{"name":"classify_result","arguments":{"decision":"allow"}}</tool_call>' },
      { type: 'finish', raw_status: 2, stop_reason: 'end_turn' },
    ], {
      requestIR: baseRequestIR({
        tools: [{
          name: 'classify_result',
          input_schema: {
            type: 'object',
            properties: { decision: { type: 'string' } },
            required: ['decision'],
            additionalProperties: false,
          },
        }],
        tool_choice: { type: 'tool', name: 'classify_result' },
      }),
    });

    assert.deepEqual(message.content, [
      { type: 'text', text: 'Working...' },
      {
        type: 'tool_use',
        id: 'toolu_windsurf_text_0',
        name: 'classify_result',
        input: { decision: 'allow' },
      },
    ]);
    assert.equal(message.stop_reason, 'tool_use');
  });

  it('does not leave an empty text block when text is only a tool_call tag', () => {
    const message = windsurfEventsToAnthropicMessage([
      { type: 'text_delta', text: '<tool_call>{"name":"classify_result","arguments":{"decision":"allow"}}</tool_call>' },
      { type: 'finish', raw_status: 2, stop_reason: 'end_turn' },
    ], {
      requestIR: baseRequestIR({
        tools: [{
          name: 'classify_result',
          input_schema: {
            type: 'object',
            properties: { decision: { type: 'string' } },
            required: ['decision'],
            additionalProperties: false,
          },
        }],
        tool_choice: { type: 'tool', name: 'classify_result' },
      }),
    });

    assert.deepEqual(message.content, [{
      type: 'tool_use',
      id: 'toolu_windsurf_text_0',
      name: 'classify_result',
      input: { decision: 'allow' },
    }]);
    assert.equal(message.stop_reason, 'tool_use');
  });

  it('rejects malformed text tool_call JSON', () => {
    assert.throws(
      () => windsurfEventsToAnthropicMessage([
        { type: 'text_delta', text: '<tool_call>{"name":"Read","arguments":</tool_call>' },
      ], {
        requestIR: baseRequestIR({
          tools: [{ name: 'Read', input_schema: { type: 'object', properties: {} } }],
          tool_choice: { type: 'any' },
        }),
      }),
      error => error.type === 'model_error' && error.code === 'invalid_text_tool_call_json',
    );
  });

  it('validates tool policy before returning a message', () => {
    assert.throws(
      () => windsurfEventsToAnthropicMessage([
        { type: 'tool_call_delta', tool_use_id: 'toolu_read', name: 'Read', input_json_delta: '{}' },
      ], {
        requestIR: baseRequestIR({
          tools: [{ name: 'Read', input_schema: { type: 'object', properties: {} } }],
          tool_choice: { type: 'none' },
        }),
      }),
      error => error.type === 'model_error' && error.code === 'tool_choice_none',
    );
  });

  it('renders SSE that reconstructs to the same Anthropic message shape', async () => {
    const writable = writableCollector();
    const events = [
      { type: 'message_start', bot_id: 'bot_sse' },
      { type: 'text_delta', text: 'stream body' },
      { type: 'usage', usage: { input_tokens: 5, output_tokens: 2 } },
      { type: 'finish', raw_status: 2, stop_reason: 'end_turn' },
    ];

    const result = await writeWindsurfEventsAsAnthropicSse(events, writable, {
      requestIR: baseRequestIR(),
      id: 'msg_sse',
    });
    const parsed = parseAnthropicSse(writable.text());

    assert.deepEqual(result, { ok: true, aborted: false, written: 6 });
    assert.equal(writable.writableEnded, true);
    assert.deepEqual(validateAnthropicStream(parsed).errors, []);
    assert.deepEqual(reconstructAnthropicStream(parsed), windsurfEventsToAnthropicMessage(events, {
      requestIR: baseRequestIR(),
      id: 'msg_sse',
    }));
  });

  it('renders text Windsurf events as incremental Anthropic SSE chunks', () => {
    const renderer = createAnthropicSseDeltaRenderer({
      requestIR: baseRequestIR(),
      id: 'msg_delta_text',
    });
    const raw = [
      renderer.render({ type: 'message_start', bot_id: 'bot_delta' }),
      renderer.render({ type: 'text_delta', text: 'hello ' }),
      renderer.render({ type: 'text_delta', text: 'world' }),
      renderer.render({ type: 'usage', usage: { input_tokens: 3, output_tokens: 2 } }),
      renderer.render({ type: 'finish', raw_status: 2, stop_reason: 'end_turn' }),
    ].join('');
    const events = parseAnthropicSse(raw);

    assert.equal(renderer.requiresBuffer, false);
    assert.deepEqual(validateAnthropicStream(events).errors, []);
    assert.deepEqual(reconstructAnthropicStream(events), {
      id: 'msg_delta_text',
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'hello world' }],
      model: 'claude-opus-4.6',
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: {
        input_tokens: 3,
        output_tokens: 2,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
      },
    });
  });

  it('renders thinking deltas only when the request asked for thinking', () => {
    const renderer = createAnthropicSseDeltaRenderer({
      requestIR: baseRequestIR({ thinking: { type: 'enabled', budget_tokens: 64 } }),
      id: 'msg_delta_thinking',
    });
    const raw = [
      renderer.render({ type: 'thinking_delta', thinking: 'plan ' }),
      renderer.render({ type: 'thinking_delta', thinking: 'first' }),
      renderer.render({ type: 'text_delta', text: 'answer' }),
      renderer.render({ type: 'finish', raw_status: 2, stop_reason: 'end_turn' }),
    ].join('');
    const message = reconstructAnthropicStream(parseAnthropicSse(raw));

    assert.deepEqual(validateAnthropicStream(parseAnthropicSse(raw)).errors, []);
    assert.deepEqual(message.content, [
      { type: 'thinking', thinking: 'plan first' },
      { type: 'text', text: 'answer' },
    ]);
  });

  it('renders split tool call deltas as a valid Anthropic tool_use stream', () => {
    const renderer = createAnthropicSseDeltaRenderer({
      requestIR: baseRequestIR({
        tools: [{ name: 'Read', input_schema: { type: 'object', properties: {} } }],
      }),
      id: 'msg_delta_tool',
    });
    const raw = [
      renderer.render({ type: 'tool_call_delta', tool_use_id: 'toolu_read', name: 'Read', input_json_delta: '' }),
      renderer.render({ type: 'tool_call_delta', input_json_delta: '{"file_path":' }),
      renderer.render({ type: 'tool_call_delta', input_json_delta: '"README.md"}' }),
      renderer.render({ type: 'finish', raw_status: 10, stop_reason: 'tool_use' }),
    ].join('');
    const events = parseAnthropicSse(raw);

    assert.deepEqual(validateAnthropicStream(events).errors, []);
    assert.deepEqual(reconstructAnthropicStream(events).content, [{
      type: 'tool_use',
      id: 'toolu_read',
      name: 'Read',
      input: { file_path: 'README.md' },
    }]);
  });

  it('marks tool requests as requiring the buffered renderer', () => {
    const renderer = createAnthropicSseDeltaRenderer({
      requestIR: baseRequestIR({
        tools: [{ name: 'Read', input_schema: { type: 'object', properties: {} } }],
      }),
    });

    assert.equal(renderer.requiresBuffer, true);
  });

  it('marks global stream semantics as requiring the buffered renderer', () => {
    const renderer = createAnthropicSseDeltaRenderer({
      requestIR: baseRequestIR({
        stop_sequences: ['STOP'],
        tool_choice: { type: 'any' },
      }),
    });

    assert.equal(renderer.requiresBuffer, true);
  });

  it('maps trailer errors from the delta renderer to Anthropic upstream errors', () => {
    const renderer = createAnthropicSseDeltaRenderer({ requestIR: baseRequestIR() });

    assert.throws(
      () => renderer.render({
        type: 'unknown',
        reason: 'connect_trailer',
        error: { code: 'permission_denied', message: 'rate limit', status: 429 },
      }),
      error => error.code === 'permission_denied' && error.type === 'rate_limit_error',
    );
  });

  it('applies stream-handler local semantics before writing SSE', async () => {
    const writable = writableCollector();
    await writeWindsurfEventsAsAnthropicSse([
      { type: 'text_delta', text: 'prefix answer STOP trailing' },
      { type: 'usage', usage: { input_tokens: 1, output_tokens: 4 } },
      { type: 'finish', raw_status: 2, stop_reason: 'end_turn' },
    ], writable, {
      requestIR: baseRequestIR({
        max_tokens: 4,
        stop_sequences: ['STOP'],
        messages: [{
          role: 'assistant',
          is_assistant_prefill: true,
          content: [{ type: 'text', text: 'prefix ' }],
        }],
      }),
      id: 'msg_semantics',
    });

    const reconstructed = reconstructAnthropicStream(parseAnthropicSse(writable.text()));
    assert.deepEqual(reconstructed.content, [{ type: 'text', text: 'answer ' }]);
    assert.equal(reconstructed.stop_reason, 'stop_sequence');
    assert.equal(reconstructed.stop_sequence, 'STOP');
  });
});
