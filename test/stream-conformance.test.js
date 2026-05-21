import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseAnthropicSse, reconstructAnthropicStream, validateAnthropicStream } from '../src/protocol/anthropic/stream.js';

describe('Anthropic stream conformance', () => {
  it('validates and reconstructs captured Opus stream', () => {
    const raw = fs.readFileSync('test/fixtures/anthropic-stream-text.raw', 'utf8');
    const events = parseAnthropicSse(raw);
    const validation = validateAnthropicStream(events);
    assert.deepEqual(validation.errors, []);
    const message = reconstructAnthropicStream(events);
    assert.equal(message.content[0].text, '1\n2\n3');
    assert.equal(message.stop_reason, 'end_turn');
  });

  it('rejects deltas without matching block type', () => {
    const events = [
      { event: 'message_start', data: { message: { id: 'm', model: 'x' } } },
      { event: 'content_block_start', data: { index: 0, content_block: { type: 'text', text: '' } } },
      { event: 'content_block_delta', data: { index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } } },
      { event: 'content_block_stop', data: { index: 0 } },
      { event: 'message_delta', data: { delta: { stop_reason: 'end_turn' } } },
      { event: 'message_stop', data: {} },
    ];
    assert.equal(validateAnthropicStream(events).ok, false);
  });
});
