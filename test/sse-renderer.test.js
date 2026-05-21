import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  messageToSseEvents,
  renderMessageAsSse,
  renderSsePing,
  writeMessageAsSse,
} from '../src/protocol/anthropic/sse-renderer.js';
import { parseAnthropicSse, reconstructAnthropicStream, validateAnthropicStream } from '../src/protocol/anthropic/stream.js';

function makeMessage(content, extra = {}) {
  return {
    id: 'msg_sse',
    type: 'message',
    role: 'assistant',
    content,
    model: 'claude-opus-4.6',
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: 11,
      output_tokens: 7,
      cache_creation_input_tokens: 2,
      cache_read_input_tokens: 3,
      cache_creation: { ephemeral_5m_input_tokens: 2, ephemeral_1h_input_tokens: 0 },
    },
    ...extra,
  };
}

describe('Anthropic SSE renderer', () => {
  it('reconstructs a rendered stream into the same non-stream message shape', () => {
    const message = makeMessage([
      { type: 'text', text: 'hello' },
      { type: 'thinking', thinking: 'plan', signature: 'sig' },
      { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'a.txt' } },
    ], { stop_reason: 'tool_use' });
    const events = parseAnthropicSse(renderMessageAsSse(message));

    assert.deepEqual(validateAnthropicStream(events).errors, []);
    assert.deepEqual(reconstructAnthropicStream(events), message);
  });

  it('preserves event order for a single text block', () => {
    const events = messageToSseEvents(makeMessage([{ type: 'text', text: 'abcdef' }]), { textChunkSize: 3 });

    assert.deepEqual(events.map(event => event.event), [
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ]);
  });

  it('splits text deltas without changing reconstructed output', () => {
    const message = makeMessage([{ type: 'text', text: 'abcdef' }]);
    const events = parseAnthropicSse(renderMessageAsSse(message, { textChunkSize: 2 }));

    assert.equal(events.filter(event => event.event === 'content_block_delta').length, 3);
    assert.equal(reconstructAnthropicStream(events).content[0].text, 'abcdef');
  });

  it('streams thinking blocks as thinking_delta chunks', () => {
    const message = makeMessage([{ type: 'thinking', thinking: 'think-hard', signature: 'sig' }]);
    const events = parseAnthropicSse(renderMessageAsSse(message, { thinkingChunkSize: 5 }));
    const deltas = events.filter(event => event.event === 'content_block_delta');

    assert.deepEqual(deltas.map(event => event.data.delta.type), ['thinking_delta', 'thinking_delta']);
    assert.deepEqual(reconstructAnthropicStream(events).content[0], { type: 'thinking', thinking: 'think-hard', signature: 'sig' });
  });

  it('streams tool_use input as input_json_delta chunks', () => {
    const message = makeMessage([
      { type: 'tool_use', id: 'toolu_1', name: 'Write', input: { path: 'a.txt', body: 'hello' } },
    ], { stop_reason: 'tool_use' });
    const events = parseAnthropicSse(renderMessageAsSse(message, { toolJsonChunkSize: 6 }));
    const deltas = events.filter(event => event.event === 'content_block_delta');

    assert.ok(deltas.length > 1);
    assert.ok(deltas.every(event => event.data.delta.type === 'input_json_delta'));
    assert.deepEqual(reconstructAnthropicStream(events).content[0], message.content[0]);
  });

  it('can include ping keepalive events without changing reconstruction', () => {
    const message = makeMessage([{ type: 'text', text: 'pong' }]);
    const events = parseAnthropicSse(renderMessageAsSse(message, { includePing: true }));

    assert.equal(events[0].event, 'message_start');
    assert.equal(events[1].event, 'ping');
    assert.deepEqual(validateAnthropicStream(events).errors, []);
    assert.equal(reconstructAnthropicStream(events).content[0].text, 'pong');
    assert.equal(renderSsePing(), 'event: ping\ndata: {"type":"ping"}\n\n');
  });

  it('stops writing when the client aborts', async () => {
    const writes = [];
    const writable = {
      destroyed: false,
      write(chunk) {
        writes.push(chunk);
        this.destroyed = true;
      },
      end() {
        writes.push('END');
      },
    };

    const result = await writeMessageAsSse(writable, makeMessage([{ type: 'text', text: 'late' }]));

    assert.deepEqual(result, { ok: false, aborted: true, written: 1 });
    assert.equal(writes.length, 1);
    assert.match(writes[0], /event: message_start/);
  });
});
