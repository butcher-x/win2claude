import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validateToolUseBlocks } from '../src/protocol/tools/validate-tool-use.js';

const tools = [{
  name: 'Read',
  input_schema: {
    type: 'object',
    properties: { file_path: { type: 'string' } },
    required: ['file_path'],
    additionalProperties: false,
  },
}];

describe('native Claude tool_use validation', () => {
  it('accepts native tool_use blocks that match the declared schema', () => {
    const result = validateToolUseBlocks([
      { type: 'tool_use', id: 'toolu_read', name: 'Read', input: { file_path: 'README.md' } },
    ], tools);

    assert.equal(result.ok, true);
    assert.equal(result.valid.length, 1);
    assert.equal(result.valid[0].name, 'Read');
  });

  it('rejects unknown native tool names', () => {
    const result = validateToolUseBlocks([
      { type: 'tool_use', id: 'toolu_bash', name: 'Bash', input: { command: 'pwd' } },
    ], tools);

    assert.equal(result.ok, false);
    assert.equal(result.errors[0].code, 'unknown_tool');
  });

  it('validates required arguments and additionalProperties', () => {
    const missing = validateToolUseBlocks([
      { type: 'tool_use', id: 'toolu_missing', name: 'Read', input: {} },
    ], tools);
    assert.equal(missing.errors[0].code, 'required');

    const extra = validateToolUseBlocks([
      { type: 'tool_use', id: 'toolu_extra', name: 'Read', input: { file_path: 'a.txt', extra: true } },
    ], tools);
    assert.equal(extra.errors[0].code, 'additional_property');
  });

  it('enforces tool_choice none and specific tool against native blocks', () => {
    const blocks = [
      { type: 'tool_use', id: 'toolu_read', name: 'Read', input: { file_path: 'README.md' } },
    ];

    assert.equal(validateToolUseBlocks(blocks, tools, { type: 'none' }).errors[0].code, 'tool_choice_none');
    assert.equal(validateToolUseBlocks(blocks, tools, { type: 'tool', name: 'Write' }).errors[0].code, 'tool_choice_mismatch');
  });

  it('requires native tool_use for tool_choice any and specific tool', () => {
    assert.equal(validateToolUseBlocks([], tools, { type: 'any' }).errors[0].code, 'required_tool_missing');
    assert.equal(validateToolUseBlocks([], tools, { type: 'tool', name: 'Read' }).errors[0].code, 'required_tool_missing');
  });

  it('enforces disable_parallel_tool_use', () => {
    const result = validateToolUseBlocks([
      { type: 'tool_use', id: 'toolu_a', name: 'Read', input: { file_path: 'a.txt' } },
      { type: 'tool_use', id: 'toolu_b', name: 'Read', input: { file_path: 'b.txt' } },
    ], tools, { type: 'any', disable_parallel_tool_use: true });

    assert.equal(result.errors.at(-1).code, 'parallel_tools_disabled');
  });
});
