import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createResponseIR, normalizeUsage, responseIRToAnthropic } from '../src/protocol/ir/response.js';

describe('Anthropic JSON response renderer', () => {
  it('renders text responses with local message envelope', () => {
    const message = responseIRToAnthropic(createResponseIR({
      model: 'claude-opus-4.6',
      content: [{ type: 'text', text: 'pong' }],
      usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
    }), { id: 'msg_fixed' });
    assert.equal(message.id, 'msg_fixed');
    assert.equal(message.type, 'message');
    assert.equal(message.role, 'assistant');
    assert.equal(message.model, 'claude-opus-4.6');
    assert.deepEqual(message.content, [{ type: 'text', text: 'pong' }]);
    assert.equal(message.stop_reason, 'end_turn');
    assert.equal(message.stop_sequence, null);
    assert.deepEqual(message.usage, {
      input_tokens: 10,
      output_tokens: 2,
      cache_creation_input_tokens: 4,
      cache_read_input_tokens: 3,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
    });
  });

  it('preserves thinking response content order', () => {
    const message = responseIRToAnthropic(createResponseIR({
      model: 'claude-opus-4.6',
      content: [
        { type: 'thinking', thinking: 'plan', signature: 'sig' },
        { type: 'text', text: 'answer' },
      ],
    }), { id: 'msg_thinking' });
    assert.deepEqual(message.content.map(block => block.type), ['thinking', 'text']);
    assert.deepEqual(message.content[0], { type: 'thinking', thinking: 'plan', signature: 'sig' });
  });

  it('renders tool_use response blocks', () => {
    const message = responseIRToAnthropic(createResponseIR({
      model: 'claude-opus-4.6',
      content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'a.txt' } }],
      stop_reason: 'tool_use',
    }), { id: 'msg_tool' });
    assert.deepEqual(message.content, [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'a.txt' } }]);
    assert.equal(message.stop_reason, 'tool_use');
    assert.equal(message.stop_sequence, null);
  });

  it('renders stop_sequence response fields exactly', () => {
    const message = responseIRToAnthropic(createResponseIR({
      model: 'claude-opus-4.6',
      content: [{ type: 'text', text: 'alpha ' }],
      stop_reason: 'stop_sequence',
      stop_sequence: 'END',
    }), { id: 'msg_stop' });
    assert.equal(message.stop_reason, 'stop_sequence');
    assert.equal(message.stop_sequence, 'END');
  });

  it('maps max_tokens from request limit and normalized usage', () => {
    const message = responseIRToAnthropic(createResponseIR({
      model: 'claude-opus-4-6',
      content: [{ type: 'text', text: 'long' }],
      usage: { input_tokens: 1, output_tokens: 4 },
    }), {
      id: 'msg_max',
      requestIR: { model: 'claude-opus-4.6', max_tokens: 4 },
    });
    assert.equal(message.model, 'claude-opus-4.6');
    assert.equal(message.stop_reason, 'max_tokens');
    assert.equal(message.stop_sequence, null);
  });

  it('normalizes missing usage to Claude-compatible zeros', () => {
    assert.deepEqual(normalizeUsage(null), {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
    });
  });
});
