import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { anthropicToRequestIR } from '../src/protocol/anthropic/parse-request.js';
import { AnthropicRequestError } from '../src/protocol/anthropic/errors.js';
import { requestIRDebugTrace, requestIRToAnthropicBackendBody, validateRequestIR } from '../src/protocol/ir/request.js';

function base(overrides = {}) {
  return {
    model: 'claude-opus-4.6',
    max_tokens: 128,
    system: 'Keep it short.',
    messages: [
      { role: 'user', content: 'read' },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'a.txt' } }],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'file body' }],
      },
    ],
    tools: [{
      name: 'Read',
      description: 'Read a local file',
      input_schema: {
        type: 'object',
        properties: { file_path: { type: 'string' } },
        required: ['file_path'],
        additionalProperties: false,
      },
    }],
    thinking: { type: 'enabled', budget_tokens: 64 },
    ...overrides,
  };
}

describe('Canonical request IR', () => {
  it('validates mapping coverage for all present top-level fields', () => {
    const ir = anthropicToRequestIR(base(), {
      authorization: 'Bearer test',
      'anthropic-version': '2023-06-01',
    }, { requestId: 'request-ir' });
    const validation = validateRequestIR(ir);
    assert.equal(validation.ok, true);
    for (const field of ir.present_fields) {
      assert.equal(
        ir.mappings.some(m => m.path === `body.${field}` || m.path.startsWith(`body.${field}.`)),
        true,
        `missing mapping for ${field}`,
      );
    }
  });

  it('renders a backend body only from canonical IR fields', () => {
    const ir = anthropicToRequestIR(base({
      stream: true,
      stop_sequences: ['END'],
      tool_choice: { type: 'tool', name: 'Read' },
    }), {
      'x-api-key': 'secret-key',
      'anthropic-version': '2023-06-01',
    }, { requestId: 'request-ir' });
    const body = requestIRToAnthropicBackendBody(ir);
    assert.equal(body.model, 'claude-opus-4.6');
    assert.equal(body.stream, true);
    assert.deepEqual(body.stop_sequences, ['END']);
    assert.deepEqual(ir.tool_choice, { type: 'tool', name: 'Read' });
    assert.equal('tool_choice' in body, false);
    assert.equal(body.messages[0].content, 'read');
    assert.equal(body.messages[1].content[0].type, 'tool_use');
    assert.equal(body.messages[2].content[0].type, 'tool_result');
  });

  it('preserves base64 image blocks when rendering a backend body', () => {
    const ir = anthropicToRequestIR(base({
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'describe this' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
        ],
      }],
    }), {
      'x-api-key': 'secret-key',
      'anthropic-version': '2023-06-01',
    }, { requestId: 'request-ir' });
    const body = requestIRToAnthropicBackendBody(ir);
    assert.deepEqual(body.messages[0].content, [
      { type: 'text', text: 'describe this' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
    ]);
  });

  it('rejects unsupported fields before creating a backend body', () => {
    for (const [field, value] of Object.entries({
      user_profile_id: 'profile-1',
    })) {
      assert.throws(
        () => anthropicToRequestIR(base({ [field]: value }), {
          'x-api-key': 'secret-key',
          'anthropic-version': '2023-06-01',
        }, { requestId: 'request-ir' }),
        error => (
          error instanceof AnthropicRequestError &&
          error.code === 'unsupported_field' &&
          error.param === field
        ),
        field,
      );
    }
  });

  it('drops context_management from backend bodies without rejecting the request', () => {
    const ir = anthropicToRequestIR(base({
      context_management: {
        edits: [{ type: 'clear_tool_uses_20250919' }],
      },
    }), {
      'x-api-key': 'secret-key',
      'anthropic-version': '2023-06-01',
    }, { requestId: 'request-ir' });
    const body = requestIRToAnthropicBackendBody(ir);
    assert.equal(Object.hasOwn(body, 'context_management'), false);
    assert.equal(ir.mappings.some(m => m.path === 'body.context_management' && m.status === 'local-only'), true);
  });

  it('drops caller metadata from backend bodies without rejecting the request', () => {
    const ir = anthropicToRequestIR(base({ metadata: { secret: 'local' } }), {
      'x-api-key': 'secret-key',
      'anthropic-version': '2023-06-01',
    }, { requestId: 'request-ir' });
    const body = requestIRToAnthropicBackendBody(ir);
    assert.equal(Object.hasOwn(body, 'metadata'), false);
    assert.equal(ir.mappings.some(m => m.path === 'body.metadata' && m.status === 'local-only'), true);
  });

  it('drops structured output hints from backend bodies without rejecting the request', () => {
    const ir = anthropicToRequestIR(base({
      model: 'claude-opus-4-7',
      output_config: { effort: 'high', format: { type: 'json_schema', schema: { type: 'object' } } },
      output_format: { type: 'json_schema', schema: { type: 'object' } },
    }), {
      'x-api-key': 'secret-key',
      'anthropic-version': '2023-06-01',
    }, { requestId: 'request-ir' });
    const body = requestIRToAnthropicBackendBody(ir);
    assert.equal(Object.hasOwn(body, 'output_config'), false);
    assert.equal(Object.hasOwn(body, 'output_format'), false);
    assert.equal(ir.effort, 'high');
    assert.equal(ir.mappings.some(m => m.path === 'body.output_config' && m.status === 'local-only'), true);
    assert.equal(ir.mappings.some(m => m.path === 'body.output_config.effort' && m.status === 'native'), true);
    assert.equal(ir.mappings.some(m => m.path === 'body.output_format' && m.status === 'local-only'), true);
  });

  it('keeps sampling controls local instead of rendering them into the backend body', () => {
    const ir = anthropicToRequestIR(base({
      temperature: 0,
      top_p: 0.8,
      top_k: 40,
    }), {
      'x-api-key': 'secret-key',
      'anthropic-version': '2023-06-01',
    }, { requestId: 'request-ir' });
    const body = requestIRToAnthropicBackendBody(ir);
    assert.deepEqual(ir.controls.sampling, { temperature: 0, top_p: 0.8, top_k: 40 });
    assert.equal(Object.hasOwn(body, 'temperature'), false);
    assert.equal(Object.hasOwn(body, 'top_p'), false);
    assert.equal(Object.hasOwn(body, 'top_k'), false);
  });

  it('drops cache_control from backend bodies without rejecting the request', () => {
    const ir = anthropicToRequestIR(base({
      cache_control: { type: 'ephemeral' },
      system: [{ type: 'text', text: 'Keep it short.', cache_control: { type: 'ephemeral', ttl: '1h' } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'read', cache_control: { type: 'ephemeral' } }] }],
      tools: [{
        name: 'Read',
        input_schema: { type: 'object', properties: {} },
        cache_control: { type: 'ephemeral' },
      }],
    }), {
      'x-api-key': 'secret-key',
      'anthropic-version': '2023-06-01',
    }, { requestId: 'request-ir' });
    const body = requestIRToAnthropicBackendBody(ir);
    assert.equal(Object.hasOwn(body, 'cache_control'), false);
    assert.equal(Object.hasOwn(body.system[0], 'cache_control'), false);
    assert.equal(Object.hasOwn(body.messages[0].content[0], 'cache_control'), false);
    assert.equal(Object.hasOwn(body.tools[0], 'cache_control'), false);
    assert.equal(ir.mappings.some(m => m.path === 'body.cache_control' && m.status === 'local-only'), true);
    assert.equal(ir.mappings.some(m => m.path === 'body.system[0].cache_control' && m.status === 'local-only'), true);
    assert.equal(ir.mappings.some(m => m.path === 'body.messages[0].content[0].cache_control' && m.status === 'local-only'), true);
    assert.equal(ir.mappings.some(m => m.path === 'body.tools[0].cache_control' && m.status === 'local-only'), true);
  });

  it('redacts debug traces while preserving mapping status', () => {
    const ir = anthropicToRequestIR(base(), {
      authorization: 'Bearer secret-token',
      'anthropic-version': '2023-06-01',
    }, { requestId: 'request-ir' });
    const trace = requestIRDebugTrace(ir);
    assert.equal(trace.headers.auth_source, 'authorization');
    assert.equal(JSON.stringify(trace).includes('secret-token'), false);
    assert.equal(trace.mappings.some(m => m.status === 'native'), true);
  });
});
