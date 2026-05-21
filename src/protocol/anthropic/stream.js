export function parseAnthropicSse(raw) {
  if (typeof raw !== 'string') return [];
  const events = [];
  for (const block of raw.split(/\n\n+/)) {
    if (!block.trim() || block.startsWith(':')) continue;
    const event = { event: 'message', data: null, raw: block };
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event.event = line.slice(6).trim();
      if (line.startsWith('data:')) {
        const payload = line.slice(5).trimStart();
        try { event.data = JSON.parse(payload); }
        catch { event.data = payload; }
      }
    }
    events.push(event);
  }
  return events;
}

export function reconstructAnthropicStream(events) {
  const messageStart = events.find(e => e.event === 'message_start')?.data?.message || {};
  const blocks = [];
  let stopReason = null;
  let stopSequence = null;
  let usage = null;
  for (const { event, data } of events) {
    if (event === 'content_block_start') {
      blocks[data.index] = { ...data.content_block };
    } else if (event === 'content_block_delta') {
      const block = blocks[data.index] || {};
      const delta = data.delta || {};
      if (delta.type === 'text_delta') block.text = (block.text || '') + (delta.text || '');
      if (delta.type === 'thinking_delta') block.thinking = (block.thinking || '') + (delta.thinking || '');
      if (delta.type === 'input_json_delta') block._partial_json = (block._partial_json || '') + (delta.partial_json || '');
      blocks[data.index] = block;
    } else if (event === 'message_delta') {
      stopReason = data.delta?.stop_reason ?? stopReason;
      stopSequence = data.delta?.stop_sequence ?? stopSequence;
      usage = data.usage ?? usage;
    }
  }
  for (const block of blocks) {
    if (block?._partial_json != null) {
      try { block.input = JSON.parse(block._partial_json || '{}'); }
      catch { block.input_parse_error = block._partial_json; }
      delete block._partial_json;
    }
  }
  return {
    id: messageStart.id || null,
    type: 'message',
    role: 'assistant',
    content: blocks.filter(Boolean),
    model: messageStart.model || null,
    stop_reason: stopReason,
    stop_sequence: stopSequence,
    usage,
  };
}

export function validateAnthropicStream(events) {
  const errors = [];
  if (!events.length) return { ok: false, errors: [{ code: 'empty_stream', message: 'stream has no events' }] };
  if (events[0].event !== 'message_start') errors.push({ code: 'missing_message_start', message: 'first event must be message_start' });
  if (events.at(-1)?.event !== 'message_stop' && events.at(-1)?.event !== 'error') {
    errors.push({ code: 'missing_terminal_event', message: 'last event must be message_stop or error' });
  }
  const open = new Map();
  let lastBlockIndex = -1;
  let messageDeltaSeen = false;
  let errorSeen = false;
  for (const [i, event] of events.entries()) {
    if (errorSeen) {
      errors.push({ code: 'event_after_error', message: `event after error at index ${i}` });
      continue;
    }
    if (event.event === 'error') errorSeen = true;
    if (event.event === 'content_block_start') {
      const index = event.data?.index;
      if (index <= lastBlockIndex) errors.push({ code: 'block_index_order', message: 'block indexes must increase' });
      lastBlockIndex = index;
      open.set(index, event.data?.content_block?.type);
    }
    if (event.event === 'content_block_delta') {
      const index = event.data?.index;
      const blockType = open.get(index);
      const deltaType = event.data?.delta?.type;
      if (!blockType) errors.push({ code: 'delta_without_block', message: `delta without open block ${index}` });
      if (deltaType === 'text_delta' && blockType !== 'text') errors.push({ code: 'wrong_delta_type', message: 'text_delta outside text block' });
      if (deltaType === 'thinking_delta' && blockType !== 'thinking') errors.push({ code: 'wrong_delta_type', message: 'thinking_delta outside thinking block' });
      if (deltaType === 'input_json_delta' && blockType !== 'tool_use') errors.push({ code: 'wrong_delta_type', message: 'input_json_delta outside tool_use block' });
    }
    if (event.event === 'content_block_stop') {
      const index = event.data?.index;
      if (!open.has(index)) errors.push({ code: 'stop_without_block', message: `stop without open block ${index}` });
      open.delete(index);
    }
    if (event.event === 'message_delta') {
      messageDeltaSeen = true;
      if (open.size) errors.push({ code: 'message_delta_before_block_stop', message: 'message_delta before all content blocks stopped' });
    }
    if (event.event === 'content_block_start' && messageDeltaSeen) {
      errors.push({ code: 'block_after_message_delta', message: 'content block after message_delta' });
    }
  }
  for (const index of open.keys()) errors.push({ code: 'unclosed_block', message: `unclosed content block ${index}` });
  return { ok: errors.length === 0, errors };
}
