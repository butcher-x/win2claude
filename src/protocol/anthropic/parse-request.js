import { randomUUID } from 'node:crypto';
import { AnthropicRequestError } from './errors.js';
import { classifyBodyFields } from './body-policy.js';
import { normalizeMessages, normalizeSystem } from './content-blocks.js';
import { normalizeToolChoice, normalizeTools } from './tools.js';
import { MAPPING_STATUS, mapping } from '../ir/mapping.js';
import { validateRequestIR } from '../ir/request.js';
import { validateAnthropicHeaders } from './validate-request.js';

export { deriveToolPolicy } from './tools.js';

export function anthropicToIR(body, options = {}) {
  const strict = options.strict !== false;
  const validation = validateBodyShape(body);
  const headerValidation = validateAnthropicHeaders(options.headers || {}, {
    requireAuth: options.requireAuth ?? false,
    requireVersion: options.requireVersion ?? false,
  });
  const mappings = [];

  for (const error of headerValidation.errors) validation.errors.push(error);
  mappings.push(mapping('headers.anthropic-version', MAPPING_STATUS.NATIVE, 'Anthropic protocol version gate'));
  if (headerValidation.headers.anthropic_beta) {
    mappings.push(mapping('headers.anthropic-beta', MAPPING_STATUS.LOCAL_ONLY, 'local feature gate', 'not forwarded to Windsurf unless a feature explicitly uses it'));
  }
  mappings.push(mapping('headers.auth', MAPPING_STATUS.LOCAL_ONLY, 'backend caller/account isolation'));

  const { unsupported, outputConfig, sampling } = classifyBodyFields(body, validation, mappings);

  const declaredToolNames = new Set(
    (Array.isArray(body?.tools) ? body.tools : [])
      .map(tool => (tool && typeof tool.name === 'string' ? tool.name : null))
      .filter(Boolean),
  );
  const toolUseIds = new Set();
  const toolNames = new Set();
  const system = normalizeSystem(body?.system, validation, mappings);
  const tools = normalizeTools(body?.tools, validation, mappings, toolNames);
  const toolChoice = normalizeToolChoice(body?.tool_choice, validation, mappings, declaredToolNames);
  const messages = normalizeMessages(body?.messages, validation, mappings, toolUseIds, declaredToolNames);

  if (body?.model) {
    mappings.push(mapping('body.model', MAPPING_STATUS.NATIVE, 'Windsurf GetChatMessage model uid'));
  }
  if (body?.max_tokens != null) {
    mappings.push(mapping('body.max_tokens', MAPPING_STATUS.NATIVE, 'Windsurf GetChatMessage generation options'));
  }
  if (body?.stream != null) {
    mappings.push(mapping('body.stream', MAPPING_STATUS.NATIVE, 'Connect stream translated to Anthropic SSE'));
  }
  if (body?.thinking != null) {
    mappings.push(mapping('body.thinking', MAPPING_STATUS.NATIVE, 'Windsurf GetChatMessage thinking stream'));
  }
  if (body?.stop_sequences != null) {
    mappings.push(mapping('body.stop_sequences', MAPPING_STATUS.NATIVE, 'Windsurf GetChatMessage stop tokens'));
  }

  const ir = {
    ir_version: 'win2claude.ir.v1',
    request_id: options.requestId || randomUUID(),
    source: 'anthropic.messages',
    present_fields: body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body).sort() : [],
    model: body?.model || null,
    max_tokens: body?.max_tokens ?? null,
    stream: !!body?.stream,
    system,
    messages,
    tools,
    tool_choice: toolChoice,
    thinking: body?.thinking ?? null,
    effort: outputConfig?.effort ?? null,
    stop_sequences: Array.isArray(body?.stop_sequences) ? [...body.stop_sequences] : [],
    headers: headerValidation.headers,
    metadata: normalizeMetadata(body?.metadata),
    controls: { sampling },
    unsupported,
    mappings,
    validation,
  };

  validation.ok = validation.errors.length === 0;
  const irValidation = validateRequestIR(ir);
  for (const error of irValidation.errors) validation.errors.push(error);
  validation.ok = validation.errors.length === 0;

  if (strict && validation.errors.length) {
    throw new AnthropicRequestError(validation.errors[0].message, {
      param: validation.errors[0].path,
      code: validation.errors[0].code,
      details: validation.errors,
    });
  }

  return { ir, validation };
}

function normalizeMetadata(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return { ...value };
}

export function anthropicToRequestIR(body, headers = {}, options = {}) {
  return anthropicToIR(body, { ...options, headers }).ir;
}

function validateBodyShape(body) {
  const errors = [];
  const warnings = [];
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    errors.push({ path: 'body', code: 'invalid_body', message: 'Request body must be an object' });
    return { ok: false, errors, warnings };
  }
  if (!body.model || typeof body.model !== 'string') {
    errors.push({ path: 'model', code: 'missing_model', message: 'Missing required field: model' });
  }
  if (!Number.isInteger(body.max_tokens) || body.max_tokens <= 0) {
    errors.push({ path: 'max_tokens', code: 'invalid_max_tokens', message: 'max_tokens must be a positive integer' });
  }
  if (!Array.isArray(body.messages)) {
    errors.push({ path: 'messages', code: 'invalid_messages', message: 'messages must be an array' });
  } else if (body.messages.length === 0) {
    errors.push({ path: 'messages', code: 'empty_messages', message: 'messages must contain at least one message' });
  }
  if (body.stream != null && typeof body.stream !== 'boolean') {
    errors.push({ path: 'stream', code: 'invalid_stream', message: 'stream must be a boolean' });
  }
  if (body.stop_sequences != null) {
    if (!Array.isArray(body.stop_sequences)) {
      errors.push({ path: 'stop_sequences', code: 'invalid_stop_sequences', message: 'stop_sequences must be an array' });
    } else {
      body.stop_sequences.forEach((item, index) => {
        if (typeof item !== 'string') {
          errors.push({ path: `stop_sequences[${index}]`, code: 'invalid_stop_sequence', message: 'stop_sequences entries must be strings' });
        }
      });
    }
  }
  if (body.thinking != null && (typeof body.thinking !== 'object' || Array.isArray(body.thinking))) {
    errors.push({ path: 'thinking', code: 'invalid_thinking', message: 'thinking must be an object' });
  }
  return { ok: errors.length === 0, errors, warnings };
}
