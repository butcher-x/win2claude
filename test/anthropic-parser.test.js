import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { anthropicToIR, deriveToolPolicy } from '../src/protocol/anthropic/parse-request.js';
import { AnthropicRequestError } from '../src/protocol/anthropic/errors.js';
import { validateAnthropicHeaders } from '../src/protocol/anthropic/validate-request.js';
import { SERVER_TOOL_TYPES, UNSUPPORTED_BODY_FIELDS, UNSUPPORTED_CONTENT_BLOCK_TYPES } from '../src/protocol/anthropic/spec.js';

function base(overrides = {}) {
  return {
    model: 'claude-opus-4.6',
    max_tokens: 128,
    messages: [{ role: 'user', content: 'hi' }],
    ...overrides,
  };
}

describe('Anthropic request parser', () => {
  it('preserves system separately from user messages', () => {
    const { ir } = anthropicToIR(base({ system: 'Answer in uppercase.' }), { requestId: 'test' });
    assert.deepEqual(ir.system, [{ type: 'text', text: 'Answer in uppercase.', source_path: 'body.system' }]);
    assert.equal(ir.messages[0].content[0].text, 'hi');
    assert.equal(ir.mappings.some(m => m.path === 'body.system' && m.status === 'native'), true);
  });

  it('normalizes string content into text blocks', () => {
    const { ir } = anthropicToIR(base(), { requestId: 'test' });
    assert.deepEqual(ir.messages[0].content, [{ type: 'text', text: 'hi', source_path: 'messages[0].content' }]);
  });

  it('marks final assistant message as prefill', () => {
    const { ir } = anthropicToIR(base({
      messages: [
        { role: 'user', content: 'Complete this:' },
        { role: 'assistant', content: 'The answer is' },
      ],
    }), { requestId: 'test' });
    assert.equal(ir.messages[1].is_assistant_prefill, true);
  });

  it('rejects unknown top-level fields', () => {
    assert.throws(
      () => anthropicToIR(base({ unknown_knob: true })),
      error => error instanceof AnthropicRequestError && error.code === 'unknown_field',
    );
  });

  it('rejects unsupported body fields', () => {
    for (const field of UNSUPPORTED_BODY_FIELDS) {
      assert.throws(
        () => anthropicToIR(base({ [field]: unsupportedBodyValue(field) })),
        error => (
          error instanceof AnthropicRequestError &&
          error.code === 'unsupported_field' &&
          error.param === field &&
          error.message.includes(`body.${field}`)
        ),
        field,
      );
    }
  });

  it('rejects every unsupported server tool type with a path in the message', () => {
    for (const type of SERVER_TOOL_TYPES) {
      assert.throws(
        () => anthropicToIR(base({
          tools: [{ type, name: 'server_tool' }],
        })),
        error => (
          error instanceof AnthropicRequestError &&
          error.code === 'unsupported_server_tool' &&
          error.param === 'tools[0].type' &&
          error.message.includes('body.tools[0].type')
        ),
        type,
      );
    }
  });

  it('rejects every unsupported content block type with a path in the message', () => {
    for (const type of UNSUPPORTED_CONTENT_BLOCK_TYPES) {
      assert.throws(
        () => anthropicToIR(base({
          messages: [{ role: 'user', content: [{ type, text: 'x' }] }],
        })),
        error => (
          error instanceof AnthropicRequestError &&
          error.code === 'unsupported_content_block' &&
          error.param === 'messages[0].content[0]' &&
          error.message.includes('body.messages[0].content[0]')
        ),
        type,
      );
    }
  });

  it('preserves base64 image content blocks with a native mapping', () => {
    const { ir } = anthropicToIR(base({
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'what is this?' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
        ],
      }],
    }), { requestId: 'test' });

    assert.deepEqual(ir.messages[0].content[1], {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' },
      source_path: 'body.messages[0].content[1]',
    });
    assert.equal(
      ir.mappings.some(m => m.path === 'body.messages[0].content[1]' && m.status === 'native'),
      true,
    );
  });

  it('rejects image sources that do not have capture-backed Windsurf mappings', () => {
    assert.throws(
      () => anthropicToIR(base({
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'what is this?' },
            { type: 'image', source: { type: 'url', url: 'https://example.com/image.png' } },
          ],
        }],
      }), { requestId: 'test' }),
      error => (
        error instanceof AnthropicRequestError &&
        error.code === 'unsupported_image_source' &&
        error.param === 'messages[0].content[1].source.type' &&
        error.message.includes('body.messages[0].content[1].source.type')
      ),
    );
  });

  it('keeps all context_management shapes local instead of forwarding them to Windsurf', () => {
    for (const context_management of [
      {
        edits: [{ type: 'clear_thinking_20251015', keep: 'all' }],
      },
      {
        edits: [{ type: 'clear_thinking_20251015', keep: { type: 'thinking_turns', value: 1 } }],
      },
      {
        edits: [{ type: 'clear_thinking_20251015' }],
      },
      {
        edits: [{ type: 'clear_tool_uses_20250919' }],
      },
      {
        edits: [{ type: 'compact_20260112', instructions: 'shorten history' }],
      },
      null,
    ]) {
      const { ir } = anthropicToIR(base({ context_management }), { requestId: 'test' });
      assert.equal(ir.unsupported.includes('context_management'), false);
      assert.equal(ir.mappings.some(m => (
        m.path === 'body.context_management'
        && m.status === 'local-only'
        && m.target === 'Anthropic context management ignored by proxy'
      )), true);
    }
  });

  it('validates Anthropic headers for HTTP entrypoint use', () => {
    const validation = validateAnthropicHeaders({
      authorization: 'Bearer test',
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'fine-grained-tool-streaming-2025-05-14',
    });
    assert.equal(validation.ok, true);
    assert.equal(validation.headers.auth_source, 'authorization');
    assert.equal(validation.headers.anthropic_version, '2023-06-01');
  });

  it('rejects missing Anthropic auth headers when required', () => {
    const validation = validateAnthropicHeaders({ 'anthropic-version': '2023-06-01' });
    assert.equal(validation.ok, false);
    assert.equal(validation.errors[0].code, 'missing_auth');
  });

  it('keeps caller metadata local instead of forwarding it to Windsurf', () => {
    const { ir } = anthropicToIR(base({ metadata: { request: 'abc' } }), { requestId: 'test' });
    assert.equal(ir.unsupported.includes('metadata'), false);
    assert.equal(ir.mappings.some(m => (
      m.path === 'body.metadata'
      && m.status === 'local-only'
      && m.target === 'caller metadata ignored by proxy'
    )), true);
  });

  it('keeps structured output hints local instead of forwarding them to Windsurf', () => {
    const { ir } = anthropicToIR(base({
      output_config: { format: { type: 'json_schema', schema: { type: 'object' } } },
      output_format: { type: 'json_schema', schema: { type: 'object' } },
    }), { requestId: 'test' });
    assert.equal(ir.unsupported.includes('output_config'), false);
    assert.equal(ir.unsupported.includes('output_format'), false);
    assert.equal(ir.mappings.some(m => (
      m.path === 'body.output_config'
      && m.status === 'local-only'
      && m.target === 'Anthropic output_config wrapper stripped by proxy'
    )), true);
    assert.equal(ir.mappings.some(m => (
      m.path === 'body.output_format'
      && m.status === 'local-only'
      && m.target === 'Anthropic structured output hint ignored by proxy'
    )), true);
  });

  it('extracts Claude Code effort from output_config for model routing', () => {
    const { ir } = anthropicToIR(base({
      model: 'claude-opus-4-7',
      output_config: {
        effort: 'xhigh',
        format: { type: 'json_schema', schema: { type: 'object' } },
      },
    }), { requestId: 'test' });
    assert.equal(ir.effort, 'xhigh');
    assert.equal(ir.unsupported.includes('output_config'), false);
    assert.equal(ir.mappings.some(m => (
      m.path === 'body.output_config.effort'
      && m.status === 'native'
      && m.target === 'Windsurf model uid effort suffix'
    )), true);
  });

  it('rejects invalid output_config effort values instead of ignoring them', () => {
    assert.throws(
      () => anthropicToIR(base({
        output_config: { effort: 'ultra' },
      })),
      error => (
        error instanceof AnthropicRequestError &&
        error.code === 'invalid_output_effort' &&
        error.param === 'output_config.effort'
      ),
    );
  });

  it('keeps supported sampling controls local until Windsurf mapping is proven', () => {
    const { ir } = anthropicToIR(base({
      temperature: 0,
      top_p: 0.8,
      top_k: 40,
    }), { requestId: 'test' });
    assert.deepEqual(ir.controls.sampling, {
      temperature: 0,
      top_p: 0.8,
      top_k: 40,
    });
    for (const field of ['temperature', 'top_p', 'top_k']) {
      assert.equal(ir.unsupported.includes(field), false);
      assert.equal(ir.mappings.some(m => (
        m.path === `body.${field}`
        && m.status === 'local-only'
        && m.target === 'Anthropic sampling control ignored by proxy'
      )), true);
    }
  });

  it('rejects unsupported sampling and caller profile controls', () => {
    for (const [field, value] of Object.entries({
      user_profile_id: 'profile-1',
      sampling: { temperature: 0 },
    })) {
      assert.throws(
        () => anthropicToIR(base({ [field]: value }), { requestId: 'test' }),
        error => (
          error instanceof AnthropicRequestError &&
          error.code === 'unsupported_field' &&
          error.param === field &&
          error.message.includes(`body.${field}`)
        ),
        field,
      );
    }
  });

  it('rejects invalid sampling values', () => {
    for (const [field, value] of Object.entries({
      temperature: 1.1,
      top_p: -0.1,
      top_k: 1.5,
    })) {
      assert.throws(
        () => anthropicToIR(base({ [field]: value }), { requestId: 'test' }),
        error => (
          error instanceof AnthropicRequestError &&
          error.code === `invalid_${field}` &&
          error.param === field
        ),
        field,
      );
    }
  });

  it('keeps null caller metadata local', () => {
    const { ir } = anthropicToIR(base({ metadata: null }), { requestId: 'test' });
    assert.equal(ir.mappings.some(m => m.path === 'body.metadata' && m.status === 'local-only'), true);
  });

  it('rejects server tools instead of downgrading them to client tools', () => {
    assert.throws(
      () => anthropicToIR(base({
        tools: [{ type: 'web_search_20260209', name: 'web_search' }],
      })),
      error => error instanceof AnthropicRequestError && error.code === 'unsupported_server_tool',
    );
  });

  it('keeps tool_choice none as a hard tool policy', () => {
    const { ir } = anthropicToIR(base({
      tools: [{ name: 'Read', input_schema: { type: 'object', properties: {}, additionalProperties: false } }],
      tool_choice: { type: 'none' },
    }));
    assert.equal(deriveToolPolicy(ir).exposeTools, false);
    assert.equal(deriveToolPolicy(ir).allowToolUse, false);
  });

  it('rejects a tool_choice name that was not declared', () => {
    assert.throws(
      () => anthropicToIR(base({
        tools: [{ name: 'Read', input_schema: { type: 'object' } }],
        tool_choice: { type: 'tool', name: 'Write' },
      })),
      error => error instanceof AnthropicRequestError && error.code === 'unknown_tool_choice_name',
    );
  });

  it('rejects invalid client tool names', () => {
    assert.throws(
      () => anthropicToIR(base({
        tools: [{ name: 'bad tool name', input_schema: { type: 'object' } }],
      })),
      error => error instanceof AnthropicRequestError && error.code === 'invalid_tool_name',
    );
  });

  it('rejects orphan tool_result ids', () => {
    assert.throws(
      () => anthropicToIR(base({
        messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_missing', content: 'x' }] }],
      })),
      error => error instanceof AnthropicRequestError && error.code === 'orphan_tool_result',
    );
  });

  it('rejects invalid tool_result content shape', () => {
    assert.throws(
      () => anthropicToIR(base({
        tools: [{ name: 'Read', input_schema: { type: 'object', properties: {} } }],
        messages: [
          { role: 'user', content: 'read' },
          { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'a' } }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: { text: 'body' } }] },
        ],
      })),
      error => error instanceof AnthropicRequestError && error.code === 'invalid_tool_result_content',
    );
  });

  it('rejects invalid tool_result error flag', () => {
    assert.throws(
      () => anthropicToIR(base({
        tools: [{ name: 'Read', input_schema: { type: 'object', properties: {} } }],
        messages: [
          { role: 'user', content: 'read' },
          { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'a' } }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'body', is_error: 'true' }] },
        ],
      })),
      error => error instanceof AnthropicRequestError && error.code === 'invalid_tool_result_error_flag',
    );
  });

  it('preserves tool_use and matching tool_result ids', () => {
    const { ir } = anthropicToIR(base({
      tools: [{ name: 'Read', input_schema: { type: 'object', properties: {} } }],
      messages: [
        { role: 'user', content: 'read' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'a' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'body' }] },
      ],
    }));
    assert.equal(ir.messages[1].content[0].id, 'toolu_1');
    assert.equal(ir.messages[2].content[0].tool_use_id, 'toolu_1');
  });

  it('keeps message block cache_control local instead of forwarding it', () => {
    const { ir } = anthropicToIR(base({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'cache me', cache_control: { type: 'ephemeral', ttl: '1h' } }] }],
    }));
    assert.deepEqual(ir.messages[0].content[0], {
      type: 'text',
      text: 'cache me',
      source_path: 'body.messages[0].content[0]',
    });
    assert.equal(ir.mappings.some(m => (
      m.path === 'body.messages[0].content[0].cache_control'
      && m.status === 'local-only'
      && m.target === 'Anthropic prompt cache hint ignored by proxy'
    )), true);
  });

  it('keeps system block cache_control local instead of forwarding it', () => {
    const { ir } = anthropicToIR(base({
      system: [{ type: 'text', text: 'cache system', cache_control: { type: 'ephemeral' } }],
    }));
    assert.deepEqual(ir.system[0], {
      type: 'text',
      text: 'cache system',
      source_path: 'body.system[0]',
    });
    assert.equal(ir.mappings.some(m => m.path === 'body.system[0].cache_control' && m.status === 'local-only'), true);
  });
});

function unsupportedBodyValue(field) {
  if (field === 'mcp_servers') return [];
  if (field === 'speed') return 'standard';
  if (field === 'service_tier') return 'auto';
  if (field === 'inference_geo') return 'auto';
  if (field === 'sampling') return { temperature: 0 };
  return {};
}
