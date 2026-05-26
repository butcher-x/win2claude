import { BODY_FIELDS } from '../anthropic/spec.js';
import { MAPPING_STATUS } from './mapping.js';
import { redact } from '../trace/redact.js';

/**
 * @typedef {Object} RequestIR
 * @property {string} request_id
 * @property {string} ir_version
 * @property {'anthropic.messages'} source
 * @property {string} model
 * @property {number} max_tokens
 * @property {boolean} stream
 * @property {Array<Object>} system
 * @property {Array<Object>} messages
 * @property {Array<Object>} tools
 * @property {Object|null} tool_choice
 * @property {Object|null} thinking
 * @property {string|null} effort
 * @property {string[]} stop_sequences
 * @property {string[]} present_fields
 * @property {Array<Object>} mappings
 * @property {Object} headers
 * @property {{sampling?: {temperature?: number, top_p?: number, top_k?: number}}} controls
 * @property {Object|null} metadata
 */

export const REQUEST_IR_VERSION = 'win2claude.ir.v1';

const REQUEST_MAPPING_STATUSES = new Set([
  MAPPING_STATUS.NATIVE,
  MAPPING_STATUS.EMULATED,
  MAPPING_STATUS.LOCAL_ONLY,
  MAPPING_STATUS.UNSUPPORTED,
  MAPPING_STATUS.UNKNOWN_NEEDS_CAPTURE,
]);

const FIELD_SET = new Set(BODY_FIELDS);

/** @param {RequestIR} ir */
export function validateRequestIR(ir) {
  const errors = [];
  if (!ir || typeof ir !== 'object' || Array.isArray(ir)) {
    return { ok: false, errors: [{ path: 'ir', code: 'invalid_ir', message: 'request IR must be an object' }] };
  }
  if (ir.ir_version !== REQUEST_IR_VERSION) {
    errors.push({ path: 'ir.ir_version', code: 'invalid_ir_version', message: `invalid request IR version: ${ir.ir_version}` });
  }
  if (!ir.request_id) {
    errors.push({ path: 'ir.request_id', code: 'missing_request_id', message: 'request IR requires request_id' });
  }
  if (!Array.isArray(ir.mappings)) {
    errors.push({ path: 'ir.mappings', code: 'invalid_mappings', message: 'request IR mappings must be an array' });
  } else {
    for (const [index, item] of ir.mappings.entries()) {
      if (!REQUEST_MAPPING_STATUSES.has(item?.status)) {
        errors.push({
          path: `ir.mappings[${index}].status`,
          code: 'invalid_mapping_status',
          message: `invalid request mapping status: ${item?.status}`,
        });
      }
    }
  }

  const present = Array.isArray(ir.present_fields) ? ir.present_fields : [];
  const mappedPaths = new Set((ir.mappings || []).map(item => item.path));
  for (const field of present) {
    if (!FIELD_SET.has(field)) {
      errors.push({ path: `ir.present_fields.${field}`, code: 'unknown_present_field', message: `unknown present field: ${field}` });
      continue;
    }
    const path = `body.${field}`;
    const covered = mappedPaths.has(path) || [...mappedPaths].some(item => item.startsWith(`${path}.`));
    if (!covered) {
      errors.push({ path, code: 'unmapped_field', message: `present request field has no mapping: ${path}` });
    }
  }

  return { ok: errors.length === 0, errors };
}

/** @param {RequestIR} ir */
export function requestIRToAnthropicBackendBody(ir) {
  const out = {
    model: ir.model,
    max_tokens: ir.max_tokens,
    messages: (ir.messages || []).map(renderMessage),
  };
  if ((ir.system || []).length) out.system = stripSourceFields(ir.system);
  if (ir.stream) out.stream = true;
  if ((ir.stop_sequences || []).length) out.stop_sequences = [...ir.stop_sequences];
  if ((ir.tools || []).length && ir.tool_choice?.type !== 'none') out.tools = (ir.tools || []).map(tool => stripSourceFields(tool.raw || {
    type: tool.type === 'custom' ? undefined : tool.type,
    name: tool.name,
    description: tool.description || undefined,
    input_schema: tool.input_schema,
  }));
  if (ir.thinking) out.thinking = stripSourceFields(ir.thinking);
  return removeUndefined(out);
}

export function requestIRDebugTrace(ir) {
  return redact({
    request_id: ir.request_id,
    ir_version: ir.ir_version,
    source: ir.source,
    model: ir.model,
    effort: ir.effort,
    stream: ir.stream,
    present_fields: ir.present_fields,
    headers: ir.headers,
    metadata: ir.metadata || null,
    controls: ir.controls || {},
    mapping_count: ir.mappings?.length || 0,
    mappings: ir.mappings || [],
    validation: ir.validation,
  });
}

function renderMessage(message) {
  return {
    role: message.role,
    content: renderContent(message.content || []),
  };
}

function renderContent(content) {
  if (content.length === 1 && content[0]?.type === 'text' && !content[0].cache_control) {
    return content[0].text || '';
  }
  return stripSourceFields(content);
}

function stripSourceFields(value) {
  if (Array.isArray(value)) return value.map(stripSourceFields);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      if (key === 'source_path' || key === 'raw' || key === 'kind') continue;
      out[key] = stripSourceFields(child);
    }
    return removeUndefined(out);
  }
  return value;
}

function removeUndefined(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  for (const key of Object.keys(value)) {
    if (value[key] === undefined) delete value[key];
  }
  return value;
}
