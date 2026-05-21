import { randomUUID } from 'node:crypto';

/**
 * @typedef {Object} ResponseIR
 * @property {'win2claude.response-ir.v1'} ir_version
 * @property {string} model
 * @property {Array<Object>} content
 * @property {string} stop_reason
 * @property {string|null} stop_sequence
 * @property {Object} usage
 * @property {Object|null} error
 * @property {Array<Object>} mappings
 */

/** @returns {ResponseIR} */
export function createResponseIR({
  model,
  content = [],
  stop_reason = 'end_turn',
  stop_sequence = null,
  usage = null,
  error = null,
  mappings = [],
}) {
  return {
    ir_version: 'win2claude.response-ir.v1',
    model,
    content,
    stop_reason,
    stop_sequence,
    usage: usage || {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation: {
        ephemeral_5m_input_tokens: 0,
        ephemeral_1h_input_tokens: 0,
      },
      estimated: true,
    },
    error,
    mappings,
  };
}

export function responseIRToAnthropic(ir, { id = null, requestIR = null } = {}) {
  if (ir.error) {
    return {
      type: 'error',
      error: normalizeError(ir.error),
    };
  }
  const usage = normalizeUsage(ir.usage);
  let stopReason = ir.stop_reason || 'end_turn';
  if (
    requestIR &&
    Number.isInteger(requestIR.max_tokens) &&
    usage.output_tokens >= requestIR.max_tokens &&
    stopReason === 'end_turn'
  ) {
    stopReason = 'max_tokens';
  }
  return {
    id: id || `msg_${randomUUID().replaceAll('-', '')}`,
    type: 'message',
    role: 'assistant',
    content: normalizeContent(ir.content),
    model: requestIR?.model || ir.model,
    stop_reason: stopReason,
    stop_sequence: stopReason === 'stop_sequence' ? (ir.stop_sequence ?? null) : null,
    usage,
  };
}

export function normalizeUsage(usage = null) {
  const inputTokens = numberOrZero(usage?.input_tokens ?? usage?.inputTokens);
  const outputTokens = numberOrZero(usage?.output_tokens ?? usage?.outputTokens);
  const cacheCreation = numberOrZero(usage?.cache_creation_input_tokens ?? usage?.cacheWriteTokens);
  const cacheRead = numberOrZero(usage?.cache_read_input_tokens ?? usage?.cacheReadTokens);
  const providedEphemeral5m = numberOrZero(usage?.cache_creation?.ephemeral_5m_input_tokens);
  const ephemeral1h = numberOrZero(usage?.cache_creation?.ephemeral_1h_input_tokens);
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_creation_input_tokens: cacheCreation,
    cache_read_input_tokens: cacheRead,
    cache_creation: {
      ephemeral_5m_input_tokens: providedEphemeral5m,
      ephemeral_1h_input_tokens: ephemeral1h,
    },
  };
}

function normalizeContent(content = []) {
  return (Array.isArray(content) ? content : []).map((block) => {
    if (block?.type === 'text') return { type: 'text', text: String(block.text || '') };
    if (block?.type === 'thinking') {
      return {
        type: 'thinking',
        thinking: String(block.thinking || ''),
        ...(block.signature ? { signature: block.signature } : {}),
      };
    }
    if (block?.type === 'tool_use') {
      return {
        type: 'tool_use',
        id: block.id,
        name: block.name,
        input: block.input && typeof block.input === 'object' && !Array.isArray(block.input) ? block.input : {},
      };
    }
    if (block?.type === 'redacted_thinking') {
      return { type: 'redacted_thinking', data: String(block.data || '') };
    }
    return { type: 'text', text: block?.text != null ? String(block.text) : '' };
  });
}

function normalizeError(error = {}) {
  return {
    type: error.type || 'api_error',
    message: error.message || 'Response rendering failed',
    ...(error.code ? { code: error.code } : {}),
  };
}

function numberOrZero(value) {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}
