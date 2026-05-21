import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { applyAssistantPrefillContinuation, enforceStopSequences } from '../src/protocol/anthropic/render-response.js';

function message(text) {
  return {
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text }],
    model: 'claude-opus-4.6',
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}

describe('Anthropic response renderer helpers', () => {
  it('enforces exact stop sequence matches', () => {
    const out = enforceStopSequences(message('alpha END beta'), ['END']);
    assert.equal(out.content[0].text, 'alpha ');
    assert.equal(out.stop_reason, 'stop_sequence');
    assert.equal(out.stop_sequence, 'END');
  });

  it('uses earliest stop sequence', () => {
    const out = enforceStopSequences(message('a XYZ b END c'), ['END', 'XYZ']);
    assert.equal(out.content[0].text, 'a ');
    assert.equal(out.stop_sequence, 'XYZ');
  });

  it('supports unicode stop sequences', () => {
    const out = enforceStopSequences(message('你好停止后面'), ['停止']);
    assert.equal(out.content[0].text, '你好');
    assert.equal(out.stop_sequence, '停止');
  });

  it('does not inspect native tool_use input when enforcing text stop sequences', () => {
    const out = enforceStopSequences({
      ...message('ignored'),
      content: [
        { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'echo END' } },
      ],
      stop_reason: 'tool_use',
    }, ['END']);
    assert.deepEqual(out.content[0].input, { command: 'echo END' });
    assert.equal(out.stop_reason, 'tool_use');
  });

  it('can stop text before a following native tool_use block', () => {
    const out = enforceStopSequences({
      ...message('ignored'),
      content: [
        { type: 'text', text: 'alpha END beta' },
        { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'pwd' } },
      ],
      stop_reason: 'tool_use',
    }, ['END']);
    assert.equal(out.content[0].text, 'alpha ');
    assert.equal(out.stop_sequence, 'END');
    assert.equal(out.content[1].type, 'tool_use');
  });

  it('returns only assistant prefill continuation when prefix matches', () => {
    const out = applyAssistantPrefillContinuation(message('The answer is 42.'), 'The answer is');
    assert.equal(out.content[0].text, ' 42.');
  });

  it('does not mutate the original message', () => {
    const original = message('alpha END beta');
    enforceStopSequences(original, ['END']);
    assert.equal(original.content[0].text, 'alpha END beta');
  });
});
