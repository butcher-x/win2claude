import { normalizeUsage } from '../ir/response.js';

export const DEFAULT_SSE_TEXT_CHUNK_CHARS = 4096;
export const DEFAULT_SSE_TOOL_JSON_CHUNK_CHARS = 4096;
export const DEFAULT_SSE_KEEPALIVE_MS = 15_000;

export function messageToSseEvents(message, options = {}) {
  const usage = normalizeUsage(message?.usage);
  const events = [];
  pushEvent(events, 'message_start', {
    type: 'message_start',
    message: {
      id: message?.id || null,
      type: 'message',
      role: 'assistant',
      content: [],
      model: message?.model || null,
      stop_reason: null,
      stop_sequence: null,
      usage: startUsage(usage),
    },
  });
  if (options.includePing) pushEvent(events, 'ping', { type: 'ping' });

  for (const [index, block] of (Array.isArray(message?.content) ? message.content : []).entries()) {
    for (const event of contentBlockToSseEvents(block, index, options)) events.push(event);
  }

  pushEvent(events, 'message_delta', {
    type: 'message_delta',
    delta: {
      stop_reason: message?.stop_reason || 'end_turn',
      stop_sequence: message?.stop_sequence ?? null,
    },
    usage,
  });
  pushEvent(events, 'message_stop', { type: 'message_stop' });
  return events;
}

export function renderMessageAsSse(message, options = {}) {
  return messageToSseEvents(message, options).map(renderSseEvent).join('');
}

export function renderSseEvent({ event, data }) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function renderSsePing() {
  return renderSseEvent({ event: 'ping', data: { type: 'ping' } });
}

export async function writeMessageAsSse(writable, message, options = {}) {
  const events = messageToSseEvents(message, options);
  let written = 0;
  for (const event of events) {
    if (isSseClientAborted(writable)) return { ok: false, aborted: true, written };
    writable.write(renderSseEvent(event));
    written += 1;
  }
  if (options.end !== false && !isSseClientAborted(writable)) writable.end();
  return { ok: true, aborted: false, written };
}

export function createSseKeepAlive(writable, options = {}) {
  const intervalMs = positiveInteger(options.intervalMs, DEFAULT_SSE_KEEPALIVE_MS);
  const timer = setInterval(() => {
    if (isSseClientAborted(writable)) {
      clearInterval(timer);
      return;
    }
    writable.write(renderSsePing());
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

export function isSseClientAborted(writable) {
  return !!(writable?.destroyed || writable?.writableEnded || writable?.closed || writable?.aborted);
}

function contentBlockToSseEvents(block, index, options) {
  if (block?.type === 'text') return textBlockToEvents(block, index, options);
  if (block?.type === 'thinking') return thinkingBlockToEvents(block, index, options);
  if (block?.type === 'tool_use') return toolUseBlockToEvents(block, index, options);
  if (block?.type === 'redacted_thinking') return redactedThinkingBlockToEvents(block, index);
  return textBlockToEvents({ type: 'text', text: block?.text != null ? String(block.text) : '' }, index, options);
}

function textBlockToEvents(block, index, options) {
  const events = [];
  pushEvent(events, 'content_block_start', {
    type: 'content_block_start',
    index,
    content_block: { type: 'text', text: '' },
  });
  for (const text of splitByChars(String(block.text || ''), positiveInteger(options.textChunkSize, DEFAULT_SSE_TEXT_CHUNK_CHARS))) {
    pushEvent(events, 'content_block_delta', {
      type: 'content_block_delta',
      index,
      delta: { type: 'text_delta', text },
    });
  }
  pushEvent(events, 'content_block_stop', { type: 'content_block_stop', index });
  return events;
}

function thinkingBlockToEvents(block, index, options) {
  const events = [];
  pushEvent(events, 'content_block_start', {
    type: 'content_block_start',
    index,
    content_block: {
      type: 'thinking',
      thinking: '',
      ...(block.signature ? { signature: block.signature } : {}),
    },
  });
  const chunkSize = positiveInteger(options.thinkingChunkSize, positiveInteger(options.textChunkSize, DEFAULT_SSE_TEXT_CHUNK_CHARS));
  for (const thinking of splitByChars(String(block.thinking || ''), chunkSize)) {
    pushEvent(events, 'content_block_delta', {
      type: 'content_block_delta',
      index,
      delta: { type: 'thinking_delta', thinking },
    });
  }
  pushEvent(events, 'content_block_stop', { type: 'content_block_stop', index });
  return events;
}

function toolUseBlockToEvents(block, index, options) {
  const events = [];
  pushEvent(events, 'content_block_start', {
    type: 'content_block_start',
    index,
    content_block: {
      type: 'tool_use',
      id: block.id,
      name: block.name,
      input: {},
    },
  });
  const chunkSize = positiveInteger(options.toolJsonChunkSize, DEFAULT_SSE_TOOL_JSON_CHUNK_CHARS);
  for (const partial_json of splitByChars(JSON.stringify(objectOrEmpty(block.input)), chunkSize)) {
    pushEvent(events, 'content_block_delta', {
      type: 'content_block_delta',
      index,
      delta: { type: 'input_json_delta', partial_json },
    });
  }
  pushEvent(events, 'content_block_stop', { type: 'content_block_stop', index });
  return events;
}

function redactedThinkingBlockToEvents(block, index) {
  const events = [];
  pushEvent(events, 'content_block_start', {
    type: 'content_block_start',
    index,
    content_block: { type: 'redacted_thinking', data: String(block.data || '') },
  });
  pushEvent(events, 'content_block_stop', { type: 'content_block_stop', index });
  return events;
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

function splitByChars(value, chunkSize) {
  if (!value) return [];
  const chunks = [];
  for (let i = 0; i < value.length; i += chunkSize) chunks.push(value.slice(i, i + chunkSize));
  return chunks;
}

function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function objectOrEmpty(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}
