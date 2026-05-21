import { AnthropicRequestError } from '../anthropic/errors.js';
import { applyAssistantPrefillContinuation, enforceStopSequences } from '../anthropic/render-response.js';
import { renderSseEvent, writeMessageAsSse } from '../anthropic/sse-renderer.js';
import { createResponseIR, normalizeUsage, responseIRToAnthropic } from '../ir/response.js';
import { validateToolUseBlocks } from '../tools/validate-tool-use.js';
import {
  accumulateWindsurfChatEvents,
  hasWindsurfSemanticEvents,
  windsurfEventsError,
  WIND_CHAT_EVENT_TYPES,
} from './connect-chat.js';
import { translateWindsurfToolCallToClaude } from './tool-translation.js';
import { normalizeWindUsage } from './usage.js';

export function createAnthropicSseDeltaRenderer(options = {}) {
  return new AnthropicSseDeltaRenderer(options);
}

class AnthropicSseDeltaRenderer {
  constructor(options = {}) {
    this.requestIR = options.requestIR || null;
    this.id = options.id || null;
    this.model = options.model || this.requestIR?.model || 'unknown';
    this.usage = normalizeWindUsage(null, { source: 'streaming_delta_start', estimated: true });
    this.started = false;
    this.stopped = false;
    this.openBlock = null;
    this.nextBlockIndex = 0;
    this.sawToolUse = false;
    this.requiresBuffer = requiresBufferedStreamSemantics(this.requestIR);
  }

  render(event) {
    return this.renderEvents(event).map(renderSseEvent).join('');
  }

  renderEvents(event) {
    if (this.stopped) return [];
    const out = [];
    const upstreamError = windsurfEventsError([event]);
    if (upstreamError) throw windsurfUpstreamError(upstreamError);

    if (event?.type === WIND_CHAT_EVENT_TYPES.MESSAGE_START) {
      this.start(out, event.bot_id || this.id);
      return out;
    }
    if (event?.type === WIND_CHAT_EVENT_TYPES.USAGE) {
      this.usage = normalizeWindUsage(event.usage, { source: 'windsurf_streaming_delta', estimated: false });
      return out;
    }
    if (event?.type === WIND_CHAT_EVENT_TYPES.PROVIDER_METADATA) {
      if (!this.id && event.provider_message_id) this.id = event.provider_message_id;
      if (event.model_uid && this.model === 'unknown') this.model = event.model_uid;
      return out;
    }
    if (event?.type === WIND_CHAT_EVENT_TYPES.TEXT_DELTA) {
      this.start(out);
      this.ensureBlock(out, 'text');
      pushEvent(out, 'content_block_delta', {
        type: 'content_block_delta',
        index: this.openBlock.index,
        delta: { type: 'text_delta', text: event.text || '' },
      });
      return out;
    }
    if (event?.type === WIND_CHAT_EVENT_TYPES.THINKING_DELTA) {
      if (!shouldIncludeThinking(this.requestIR)) return out;
      this.start(out);
      this.ensureBlock(out, 'thinking');
      pushEvent(out, 'content_block_delta', {
        type: 'content_block_delta',
        index: this.openBlock.index,
        delta: { type: 'thinking_delta', thinking: event.thinking || '' },
      });
      return out;
    }
    if (event?.type === WIND_CHAT_EVENT_TYPES.TOOL_CALL_DELTA) {
      this.start(out);
      this.ensureToolBlock(out, event);
      if (event.input_json_delta) {
        pushEvent(out, 'content_block_delta', {
          type: 'content_block_delta',
          index: this.openBlock.index,
          delta: { type: 'input_json_delta', partial_json: event.input_json_delta },
        });
      }
      return out;
    }
    if (event?.type === WIND_CHAT_EVENT_TYPES.FINISH) {
      this.finish(out, event.stop_reason || (this.sawToolUse ? 'tool_use' : 'end_turn'));
      return out;
    }
    return out;
  }

  finalize() {
    if (this.stopped) return '';
    const out = [];
    this.finish(out, this.sawToolUse ? 'tool_use' : 'end_turn');
    return out.map(renderSseEvent).join('');
  }

  start(out, id = null) {
    if (this.started) return;
    if (id && !this.id) this.id = id;
    pushEvent(out, 'message_start', {
      type: 'message_start',
      message: {
        id: this.id,
        type: 'message',
        role: 'assistant',
        content: [],
        model: this.model,
        stop_reason: null,
        stop_sequence: null,
        usage: startUsage(this.usage),
      },
    });
    this.started = true;
  }

  ensureBlock(out, type) {
    if (this.openBlock?.type === type) return;
    this.closeOpenBlock(out);
    const index = this.nextBlockIndex++;
    const contentBlock = type === 'thinking'
      ? { type: 'thinking', thinking: '' }
      : { type: 'text', text: '' };
    pushEvent(out, 'content_block_start', {
      type: 'content_block_start',
      index,
      content_block: contentBlock,
    });
    this.openBlock = { type, index };
  }

  ensureToolBlock(out, event) {
    if (this.openBlock?.type === 'tool_use') return;
    this.closeOpenBlock(out);
    const index = this.nextBlockIndex++;
    const translated = translateWindsurfToolCallToClaude({
      id: event.tool_use_id,
      name: event.name,
      input: {},
    }, this.requestIR);
    pushEvent(out, 'content_block_start', {
      type: 'content_block_start',
      index,
      content_block: {
        type: 'tool_use',
        id: translated.id || event.tool_use_id || `toolu_windsurf_${index}`,
        name: translated.name || event.name || 'unknown_tool',
        input: {},
      },
    });
    this.sawToolUse = true;
    this.openBlock = { type: 'tool_use', index };
  }

  closeOpenBlock(out) {
    if (!this.openBlock) return;
    pushEvent(out, 'content_block_stop', {
      type: 'content_block_stop',
      index: this.openBlock.index,
    });
    this.openBlock = null;
  }

  finish(out, stopReason) {
    this.start(out);
    this.closeOpenBlock(out);
    pushEvent(out, 'message_delta', {
      type: 'message_delta',
      delta: {
        stop_reason: stopReason || 'end_turn',
        stop_sequence: null,
      },
      usage: normalizeUsage(this.usage),
    });
    pushEvent(out, 'message_stop', { type: 'message_stop' });
    this.stopped = true;
  }
}

export function windsurfEventsToAnthropicMessage(events = [], options = {}) {
  const upstreamError = windsurfEventsError(events);
  if (upstreamError) {
    throw windsurfUpstreamError(upstreamError);
  }
  if (!hasWindsurfSemanticEvents(events)) {
    throw new AnthropicRequestError('Windsurf upstream returned no chat events', {
      type: 'api_error',
      status: 502,
      code: 'empty_windsurf_response',
    });
  }
  const accumulated = accumulateWindsurfChatEvents(events);
  const content = [];

  if (shouldIncludeThinking(options.requestIR) && accumulated.thinking) {
    content.push({
      type: 'thinking',
      thinking: accumulated.thinking,
      ...(accumulated.thinking_signature ? { signature: accumulated.thinking_signature } : {}),
    });
  }

  if (accumulated.text) content.push({ type: 'text', text: accumulated.text });

  const textToolExtraction = extractTextToolCalls(content, options.requestIR);
  removeEmptyTextBlocks(content);
  const toolBlocks = [
    ...textToolExtraction.toolBlocks,
    ...renderToolUseBlocks(accumulated.tools, options.requestIR),
  ];
  content.push(...toolBlocks);

  const stopReason = toolBlocks.length
    ? 'tool_use'
    : (accumulated.finish?.stop_reason || 'end_turn');
  const model = options.model
    || options.requestIR?.model
    || accumulated.provider_metadata?.model_uid
    || 'unknown';
  const message = responseIRToAnthropic(createResponseIR({
    model,
    content,
    stop_reason: stopReason,
    usage: normalizeWindUsage(accumulated.usage, { source: 'windsurf_events', estimated: !accumulated.usage }),
  }), {
    id: options.id || accumulated.provider_metadata?.provider_message_id || accumulated.bot_id || null,
    requestIR: options.requestIR || null,
  });

  return applyRendererSemantics(message, options.requestIR, options);
}

function requiresBufferedStreamSemantics(requestIR = null) {
  return !!(
    requestIR?.stop_sequences?.length
    || assistantPrefillText(requestIR)
    || ['any', 'tool'].includes(requestIR?.tool_choice?.type)
    || ((requestIR?.tools || []).length && requestIR?.tool_choice)
  );
}

function startUsage(usage) {
  return {
    input_tokens: usage.input_tokens,
    output_tokens: 0,
    cache_creation_input_tokens: usage.cache_creation_input_tokens,
    cache_read_input_tokens: usage.cache_read_input_tokens,
    cache_creation: usage.cache_creation,
  };
}

function pushEvent(events, event, data) {
  events.push({ event, data });
}

function windsurfUpstreamError(upstreamError) {
  return new AnthropicRequestError(`Windsurf upstream error: ${upstreamError.message}`, {
    type: upstreamError.status === 429
      ? 'rate_limit_error'
      : (upstreamError.status === 401 ? 'authentication_error' : 'api_error'),
    status: upstreamError.status === 403 ? 502 : upstreamError.status,
    code: upstreamError.status === 429
      ? (upstreamError.code || 'rate_limit_exceeded')
      : 'windsurf_upstream_error',
  });
}

function extractTextToolCalls(content = [], requestIR = null) {
  if (!requestIR?.tool_choice && !(requestIR?.tools || []).length) {
    return { toolBlocks: [] };
  }
  const toolBlocks = [];
  for (const block of content) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue;
    const parsed = parseToolCallsFromText(block.text);
    if (!parsed.length) continue;
    block.text = removeTextToolCalls(block.text).trim();
    for (const call of parsed) {
      toolBlocks.push({
        type: 'tool_use',
        id: call.id || `toolu_windsurf_text_${toolBlocks.length}`,
        name: call.name,
        input: call.arguments,
      });
    }
  }
  return { toolBlocks };
}

function parseToolCallsFromText(text) {
  const calls = [];
  const pattern = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g;
  let match;
  while ((match = pattern.exec(String(text || ''))) !== null) {
    const raw = match[1].trim();
    try {
      const parsed = JSON.parse(raw);
      const name = parsed?.name;
      const args = parsed?.arguments ?? parsed?.input ?? {};
      if (!name || typeof name !== 'string') {
        throw new Error('tool_call JSON requires string name');
      }
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        throw new Error('tool_call arguments must be an object');
      }
      calls.push({ id: parsed.id, name, arguments: args });
    } catch (error) {
      throw new AnthropicRequestError(`Invalid text tool_call JSON: ${error.message}`, {
        type: 'model_error',
        status: 502,
        code: 'invalid_text_tool_call_json',
        details: [{ path: 'content.tool_call', code: 'invalid_json', message: error.message }],
      });
    }
  }
  return calls;
}

function removeTextToolCalls(text) {
  return String(text || '').replace(/<tool_call>\s*[\s\S]*?\s*<\/tool_call>/g, '');
}

function removeEmptyTextBlocks(content) {
  for (let index = content.length - 1; index >= 0; index -= 1) {
    const block = content[index];
    if (block?.type === 'text' && block.text === '') content.splice(index, 1);
  }
}

export async function writeWindsurfEventsAsAnthropicSse(eventsAsyncIterable, writable, options = {}) {
  const events = [];
  for await (const event of eventsAsyncIterable) events.push(event);
  const message = windsurfEventsToAnthropicMessage(events, { ...options, enforceServerSemantics: true });
  return writeMessageAsSse(writable, message, options.sse || {});
}

export function applyRendererSemantics(message, requestIR = null, options = {}) {
  let out = message;
  if (options.enforceToolPolicy !== false) {
    validateMessageToolPolicy(out, requestIR);
  }
  const shouldApplyLocalSemantics = options.enforceServerSemantics
    || options.applyStopSequences
    || options.applyAssistantPrefill
    || options.applyMaxTokens;
  if (!shouldApplyLocalSemantics) return out;

  const prefill = assistantPrefillText(requestIR);
  if (prefill) out = applyAssistantPrefillContinuation(out, prefill);
  if (requestIR?.stop_sequences?.length) out = enforceStopSequences(out, requestIR.stop_sequences);
  if (
    Number.isInteger(requestIR?.max_tokens)
    && out?.usage?.output_tokens >= requestIR.max_tokens
    && out.stop_reason === 'end_turn'
  ) {
    out = { ...out, stop_reason: 'max_tokens', stop_sequence: null };
  }
  return out;
}

function renderToolUseBlocks(tools = [], requestIR = null) {
  return (tools || [])
    .filter(tool => tool?.id || tool?.name || tool?.input_json)
    .map((tool, index) => {
      const input = parseToolInput(tool.input_json || '', index);
      const translated = translateWindsurfToolCallToClaude({
        id: tool.id,
        name: tool.name,
        input,
      }, requestIR);
      return {
        type: 'tool_use',
        id: translated.id || `toolu_windsurf_${index}`,
        name: translated.name || 'unknown_tool',
        input: translated.input,
      };
    });
}

function parseToolInput(inputJson, index) {
  const raw = String(inputJson || '').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    throw new Error('tool input JSON must decode to an object');
  } catch (error) {
    throw new AnthropicRequestError(`Invalid Windsurf tool input JSON at tool_use[${index}]: ${error.message}`, {
      type: 'model_error',
      status: 502,
      code: 'invalid_windsurf_tool_json',
      details: [{ path: `tool_use[${index}].input`, code: 'invalid_json', message: error.message }],
    });
  }
}

function validateMessageToolPolicy(message, requestIR = null) {
  const needsValidation = !!requestIR?.tool_choice || (requestIR?.tools || []).length > 0;
  const toolUses = (message.content || []).filter(block => block?.type === 'tool_use');
  if (!toolUses.length && !needsValidation) return;
  const result = validateToolUseBlocks(toolUses, requestIR?.tools || [], requestIR?.tool_choice || null);
  if (result.ok) return;
  throw new AnthropicRequestError(result.errors[0].message, {
    type: 'model_error',
    status: 502,
    code: result.errors[0].code,
    details: result.errors,
  });
}

function shouldIncludeThinking(requestIR = null) {
  return !!requestIR?.thinking;
}

function assistantPrefillText(ir = null) {
  const last = ir?.messages?.at?.(-1);
  if (!last?.is_assistant_prefill) return '';
  return (last.content || [])
    .filter(block => block.type === 'text')
    .map(block => block.text || '')
    .join('');
}
