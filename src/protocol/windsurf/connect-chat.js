import { decodeConnectFrames, decodeConnectFrameStream, gunzipPayload } from './connect-frame.js';
import {
  WIRE_TYPE_LENGTH_DELIMITED,
  WIRE_TYPE_VARINT,
  getAllFields,
  getField,
  parseFields,
  readStringField,
} from './protobuf-wire.js';
import {
  WIND_GET_CHAT_RESPONSE_FIELDS,
  WIND_PROVIDER_HEADER_FIELDS,
  WIND_PROVIDER_METADATA_FIELDS,
  WIND_TOOL_CALL_FIELDS,
} from './schema.js';
import { normalizeWindUsage } from './usage.js';

export const WIND_CHAT_EVENT_TYPES = Object.freeze({
  MESSAGE_START: 'message_start',
  TEXT_DELTA: 'text_delta',
  THINKING_DELTA: 'thinking_delta',
  THINKING_SIGNATURE: 'thinking_signature',
  TOOL_CALL_DELTA: 'tool_call_delta',
  PROVIDER_METADATA: 'provider_metadata',
  USAGE: 'usage',
  FINISH: 'finish',
  UNKNOWN: 'unknown',
});

const CONNECT_ERROR_CODE_TO_STATUS = Object.freeze({
  canceled: 499,
  unknown: 502,
  invalid_argument: 400,
  deadline_exceeded: 504,
  not_found: 404,
  already_exists: 409,
  permission_denied: 403,
  resource_exhausted: 429,
  failed_precondition: 400,
  aborted: 409,
  out_of_range: 400,
  unimplemented: 501,
  internal: 502,
  unavailable: 503,
  data_loss: 502,
  unauthenticated: 401,
});

export const WIND_CHAT_FINISH_STATUS = Object.freeze({
  2: 'end_turn',
  4: 'end_turn',
  10: 'tool_use',
});

export function createWindsurfChatParser() {
  return {
    botId: null,
    frameIndex: 0,
  };
}

export async function parseWindsurfChatConnectBuffer(buffer, options = {}) {
  const { frames, rest } = decodeConnectFrames(buffer, { final: true, maxFrameBytes: options.maxFrameBytes });
  const state = options.state || createWindsurfChatParser();
  const events = [];
  for (const frame of frames) {
    events.push(...await parseWindsurfChatConnectFrame(frame, { ...options, state }));
  }
  return { events, frames, rest, state };
}

export async function parseWindsurfChatConnectFrame(frame, options = {}) {
  const state = options.state || createWindsurfChatParser();
  state.frameIndex += 1;

  if (frame?.trailer) {
    let payload = Buffer.from(frame.payload || []);
    if (frame.compressed && isGzipBody(payload)) payload = await gunzipPayload(payload);
    const text = payload.toString('utf8');
    return [unknownEvent('connect_trailer', {
      frame_index: state.frameIndex,
      flags: frame.flags,
      compressed: frame.compressed,
      trailer: true,
      text,
      error: parseConnectTrailerError(text),
    })];
  }

  let payload = Buffer.from(frame?.payload || []);
  if (frame?.compressed) payload = await gunzipPayload(payload);
  return parseWindsurfChatPayload(payload, { ...options, state, frame });
}

export async function* parseWindsurfChatConnectFrameStream(framesAsyncIterable, options = {}) {
  const state = options.state || createWindsurfChatParser();
  for await (const frame of framesAsyncIterable || []) {
    const events = await parseWindsurfChatConnectFrame(frame, { ...options, state });
    for (const event of events) yield event;
  }
}

export async function* parseWindsurfChatConnectReadable(readable, options = {}) {
  const frames = decodeConnectFrameStream(readable, {
    maxFrameBytes: options.maxFrameBytes,
    decompress: false,
  });
  yield* parseWindsurfChatConnectFrameStream(frames, options);
}

export function parseWindsurfChatPayload(payload, options = {}) {
  const state = options.state || createWindsurfChatParser();
  const buffer = Buffer.from(payload || []);
  let fields;
  try {
    fields = parseFields(buffer);
  } catch (error) {
    return [unknownEvent('malformed_chat_payload', {
      error: error.message,
      raw_hex: shortHex(buffer),
    })];
  }

  const events = [];
  const botId = readStringField(fields, WIND_GET_CHAT_RESPONSE_FIELDS.BOT_ID);
  if (botId && botId !== state.botId) {
    state.botId = botId;
    events.push({
      type: WIND_CHAT_EVENT_TYPES.MESSAGE_START,
      bot_id: botId,
      raw: { field: WIND_GET_CHAT_RESPONSE_FIELDS.BOT_ID },
    });
  }

  for (const item of fields) {
    if (item.field === WIND_GET_CHAT_RESPONSE_FIELDS.BOT_ID) continue;
    if (item.field === WIND_GET_CHAT_RESPONSE_FIELDS.TEXT_DELTA && item.wireType === WIRE_TYPE_LENGTH_DELIMITED) {
      events.push({
        type: WIND_CHAT_EVENT_TYPES.TEXT_DELTA,
        text: item.value.toString('utf8'),
        bot_id: state.botId,
        raw: { field: WIND_GET_CHAT_RESPONSE_FIELDS.TEXT_DELTA },
      });
      continue;
    }
    if (item.field === WIND_GET_CHAT_RESPONSE_FIELDS.FINISH_STATUS && item.wireType === WIRE_TYPE_VARINT) {
      const rawStatus = numberOrNull(item.value);
      events.push({
        type: WIND_CHAT_EVENT_TYPES.FINISH,
        raw_status: rawStatus,
        stop_reason: WIND_CHAT_FINISH_STATUS[rawStatus] || null,
        raw: { field: WIND_GET_CHAT_RESPONSE_FIELDS.FINISH_STATUS },
      });
      continue;
    }
    if (item.field === WIND_GET_CHAT_RESPONSE_FIELDS.TOOL_CALL_DELTA && item.wireType === WIRE_TYPE_LENGTH_DELIMITED) {
      events.push(...parseToolCallDelta(item.value));
      continue;
    }
    if (item.field === WIND_GET_CHAT_RESPONSE_FIELDS.PROVIDER_METADATA && item.wireType === WIRE_TYPE_LENGTH_DELIMITED) {
      events.push(...parseProviderMetadata(item.value));
      continue;
    }
    if (item.field === WIND_GET_CHAT_RESPONSE_FIELDS.THINKING_DELTA && item.wireType === WIRE_TYPE_LENGTH_DELIMITED) {
      events.push({
        type: WIND_CHAT_EVENT_TYPES.THINKING_DELTA,
        thinking: item.value.toString('utf8'),
        raw: { field: WIND_GET_CHAT_RESPONSE_FIELDS.THINKING_DELTA },
      });
      continue;
    }
    if (item.field === WIND_GET_CHAT_RESPONSE_FIELDS.THINKING_SIGNATURE && item.wireType === WIRE_TYPE_LENGTH_DELIMITED) {
      events.push({
        type: WIND_CHAT_EVENT_TYPES.THINKING_SIGNATURE,
        signature: item.value.toString('utf8'),
        raw: { field: WIND_GET_CHAT_RESPONSE_FIELDS.THINKING_SIGNATURE },
      });
      continue;
    }
    if (item.field === WIND_GET_CHAT_RESPONSE_FIELDS.PROVIDER && item.wireType === WIRE_TYPE_LENGTH_DELIMITED) {
      events.push({
        type: WIND_CHAT_EVENT_TYPES.PROVIDER_METADATA,
        provider: item.value.toString('utf8'),
        raw: { field: WIND_GET_CHAT_RESPONSE_FIELDS.PROVIDER },
      });
      continue;
    }
    if (item.field === WIND_GET_CHAT_RESPONSE_FIELDS.STATS_PANEL) {
      events.push(unknownEvent('stats_panel', {
        field: item.field,
        wire_type: item.wireType,
        raw_hex: shortHex(item.value),
      }));
      continue;
    }
  }

  return events;
}

function isGzipBody(body) {
  return body.length >= 2 && body[0] === 0x1f && body[1] === 0x8b;
}

export function windsurfEventsError(events = []) {
  for (const event of events || []) {
    if (event?.type !== WIND_CHAT_EVENT_TYPES.UNKNOWN || event.reason !== 'connect_trailer') continue;
    const parsed = event.error || parseConnectTrailerError(event.text);
    if (!parsed) continue;
    return parsed;
  }
  return null;
}

export function hasWindsurfSemanticEvents(events = []) {
  return (events || []).some(event => [
    WIND_CHAT_EVENT_TYPES.MESSAGE_START,
    WIND_CHAT_EVENT_TYPES.TEXT_DELTA,
    WIND_CHAT_EVENT_TYPES.THINKING_DELTA,
    WIND_CHAT_EVENT_TYPES.THINKING_SIGNATURE,
    WIND_CHAT_EVENT_TYPES.TOOL_CALL_DELTA,
    WIND_CHAT_EVENT_TYPES.PROVIDER_METADATA,
    WIND_CHAT_EVENT_TYPES.USAGE,
    WIND_CHAT_EVENT_TYPES.FINISH,
  ].includes(event?.type));
}

function parseConnectTrailerError(text) {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    const error = parsed?.error || parsed;
    if (!error?.code && !error?.message) return null;
    const code = String(error.code || 'unknown');
    const message = String(error.message || 'Windsurf Connect trailer error');
    const inferredStatus = inferConnectErrorStatus(code, message);
    return {
      code,
      message,
      status: inferredStatus,
    };
  } catch {
    return null;
  }
}

function inferConnectErrorStatus(code, message) {
  const haystack = `${code || ''} ${message || ''}`.toLowerCase();
  if (/rate limit|quota|resource exhausted|resource_exhausted|too many/.test(haystack)) return 429;
  if (/internal error|internal_error|trace id/.test(haystack)) return 502;
  return CONNECT_ERROR_CODE_TO_STATUS[String(code || 'unknown')] || 502;
}

export function accumulateWindsurfChatEvents(events = []) {
  const out = {
    bot_id: null,
    text: '',
    thinking: '',
    thinking_signature: null,
    tools: [],
    provider_metadata: {},
    usage: null,
    finish: null,
    unknown: [],
  };
  let currentTool = null;

  for (const event of events || []) {
    if (event?.type === WIND_CHAT_EVENT_TYPES.MESSAGE_START) {
      out.bot_id = event.bot_id;
      continue;
    }
    if (event?.type === WIND_CHAT_EVENT_TYPES.TEXT_DELTA) {
      out.text += event.text || '';
      continue;
    }
    if (event?.type === WIND_CHAT_EVENT_TYPES.THINKING_DELTA) {
      out.thinking += event.thinking || '';
      continue;
    }
    if (event?.type === WIND_CHAT_EVENT_TYPES.THINKING_SIGNATURE) {
      out.thinking_signature = event.signature || '';
      continue;
    }
    if (event?.type === WIND_CHAT_EVENT_TYPES.TOOL_CALL_DELTA) {
      if (event.tool_use_id || event.name || !currentTool) {
        currentTool = {
          id: event.tool_use_id || currentTool?.id || null,
          name: event.name || currentTool?.name || null,
          input_json: '',
        };
        out.tools.push(currentTool);
      }
      if (event.input_json_delta) currentTool.input_json += event.input_json_delta;
      continue;
    }
    if (event?.type === WIND_CHAT_EVENT_TYPES.PROVIDER_METADATA) {
      out.provider_metadata = { ...out.provider_metadata, ...stripEventType(event) };
      continue;
    }
    if (event?.type === WIND_CHAT_EVENT_TYPES.USAGE) {
      out.usage = event.usage;
      continue;
    }
    if (event?.type === WIND_CHAT_EVENT_TYPES.FINISH) {
      out.finish = {
        raw_status: event.raw_status,
        stop_reason: event.stop_reason,
      };
      continue;
    }
    if (event?.type === WIND_CHAT_EVENT_TYPES.UNKNOWN) out.unknown.push(event);
  }

  return out;
}

function parseToolCallDelta(payload) {
  const buffer = Buffer.from(payload || []);
  if (buffer.length === 0) {
    return [{
      type: WIND_CHAT_EVENT_TYPES.TOOL_CALL_DELTA,
      tool_use_id: null,
      name: null,
      input_json_delta: '',
      raw: { field: WIND_GET_CHAT_RESPONSE_FIELDS.TOOL_CALL_DELTA, empty: true },
    }];
  }

  let fields;
  try {
    fields = parseFields(buffer);
  } catch (error) {
    return [unknownEvent('malformed_tool_call_delta', {
      error: error.message,
      fallback: fallbackToolCallDelta(buffer),
      raw_hex: shortHex(buffer),
    })];
  }

  const toolUseId = readStringField(fields, WIND_TOOL_CALL_FIELDS.ID) || fallbackToolUseId(buffer);
  const name = readStringField(fields, WIND_TOOL_CALL_FIELDS.NAME) || fallbackToolName(buffer);
  const inputJsonDelta = readStringField(fields, WIND_TOOL_CALL_FIELDS.INPUT_JSON_DELTA) || '';
  if (!toolUseId && !name && !inputJsonDelta) {
    return [unknownEvent('unrecognized_tool_call_delta', {
      raw_hex: shortHex(buffer),
    })];
  }

  return [{
    type: WIND_CHAT_EVENT_TYPES.TOOL_CALL_DELTA,
    tool_use_id: toolUseId,
    name,
    input_json_delta: inputJsonDelta,
    raw: { field: WIND_GET_CHAT_RESPONSE_FIELDS.TOOL_CALL_DELTA },
  }];
}

function parseProviderMetadata(payload) {
  const buffer = Buffer.from(payload || []);
  let fields;
  try {
    fields = parseFields(buffer);
  } catch {
    return [{
      type: WIND_CHAT_EVENT_TYPES.PROVIDER_METADATA,
      ...parseProviderMetadataText(buffer),
      raw: { field: WIND_GET_CHAT_RESPONSE_FIELDS.PROVIDER_METADATA, decoded_as: 'text' },
    }];
  }

  const providerMetadata = {
    provider_message_id: readStringField(fields, WIND_PROVIDER_METADATA_FIELDS.PROVIDER_MESSAGE_ID),
    provider_headers: parseProviderHeaders(getAllFields(fields, WIND_PROVIDER_METADATA_FIELDS.PROVIDER_HEADER)),
    model_uid: readStringField(fields, WIND_PROVIDER_METADATA_FIELDS.MODEL_UID),
  };
  const inputTokens = numberOrNull(getField(fields, WIND_PROVIDER_METADATA_FIELDS.INPUT_TOKENS, WIRE_TYPE_VARINT)?.value);
  const outputTokens = numberOrNull(getField(fields, WIND_PROVIDER_METADATA_FIELDS.OUTPUT_TOKENS, WIRE_TYPE_VARINT)?.value);
  const cacheCreationInputTokens = numberOrNull(getField(fields, WIND_PROVIDER_METADATA_FIELDS.CACHE_CREATION_INPUT_TOKENS, WIRE_TYPE_VARINT)?.value);
  const cacheReadInputTokens = numberOrNull(getField(fields, WIND_PROVIDER_METADATA_FIELDS.CACHE_READ_INPUT_TOKENS, WIRE_TYPE_VARINT)?.value);
  const usage = normalizeWindUsage({
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_creation_input_tokens: cacheCreationInputTokens,
    cache_read_input_tokens: cacheReadInputTokens,
    source: 'get_chat_message_field_7',
  }, { source: 'get_chat_message_field_7', estimated: false });

  const hasMetadata = providerMetadata.provider_message_id
    || providerMetadata.model_uid
    || Object.keys(providerMetadata.provider_headers).length > 0;
  const hasUsage = usage.input_tokens > 0
    || usage.output_tokens > 0
    || usage.cache_creation_input_tokens > 0
    || usage.cache_read_input_tokens > 0;
  const events = [];
  if (hasMetadata) {
    events.push({
      type: WIND_CHAT_EVENT_TYPES.PROVIDER_METADATA,
      ...providerMetadata,
      raw: { field: WIND_GET_CHAT_RESPONSE_FIELDS.PROVIDER_METADATA },
    });
  }
  if (hasUsage) {
    events.push({
      type: WIND_CHAT_EVENT_TYPES.USAGE,
      usage,
      raw: {
        field: WIND_GET_CHAT_RESPONSE_FIELDS.PROVIDER_METADATA,
        cache_creation_input_tokens: cacheCreationInputTokens,
        cache_read_input_tokens: cacheReadInputTokens,
      },
    });
  }
  if (!events.length) {
    events.push({
      type: WIND_CHAT_EVENT_TYPES.PROVIDER_METADATA,
      ...parseProviderMetadataText(buffer),
      raw: { field: WIND_GET_CHAT_RESPONSE_FIELDS.PROVIDER_METADATA, decoded_as: 'fallback_text' },
    });
  }
  return events;
}

function parseProviderHeaders(fields) {
  const headers = {};
  for (const field of fields) {
    try {
      const header = parseFields(field.value);
      const key = readStringField(header, WIND_PROVIDER_HEADER_FIELDS.KEY);
      const value = readStringField(header, WIND_PROVIDER_HEADER_FIELDS.VALUE);
      if (key && value) headers[key] = value;
    } catch {
      const parsed = parseProviderHeaderText(field.value);
      if (parsed.key && parsed.value) headers[parsed.key] = parsed.value;
    }
  }
  return headers;
}

function parseProviderMetadataText(buffer) {
  const text = buffer.toString('utf8');
  return {
    provider_headers: {
      ...(text.match(/Date\u0012\u001d([^\u0000-\u001f]+)/)?.[1] ? { Date: text.match(/Date\u0012\u001d([^\u0000-\u001f]+)/)[1] } : {}),
      ...(text.match(/Request-Id\u0012\u001c([^\u0000-\u001f]+)/)?.[1] ? { 'Request-Id': text.match(/Request-Id\u0012\u001c([^\u0000-\u001f]+)/)[1] } : {}),
    },
    model_uid: text.match(/(claude-[A-Za-z0-9._-]+|MODEL_[A-Z0-9_]+)/)?.[1] || null,
    raw_text: text,
  };
}

function parseProviderHeaderText(buffer) {
  const text = buffer.toString('utf8');
  const match = text.match(/\n([^\u0000-\u001f]+)\u0012.([^\u0000-\u001f]+)/);
  return match ? { key: match[1], value: match[2] } : {};
}

function fallbackToolCallDelta(buffer) {
  return {
    tool_use_id: fallbackToolUseId(buffer),
    name: fallbackToolName(buffer),
  };
}

function fallbackToolUseId(buffer) {
  return buffer.toString('utf8').match(/toolu_[A-Za-z0-9]+/)?.[0] || null;
}

function fallbackToolName(buffer) {
  return buffer.toString('utf8').match(/\u0012[\u0000-\u007f]([A-Za-z_][A-Za-z0-9_.-]*)/)?.[1] || null;
}

function unknownEvent(reason, detail = {}) {
  return {
    type: WIND_CHAT_EVENT_TYPES.UNKNOWN,
    reason,
    ...detail,
  };
}

function numberOrNull(value) {
  if (typeof value === 'bigint') {
    if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(value);
  }
  return Number.isFinite(value) ? value : null;
}

function shortHex(buffer) {
  return Buffer.from(buffer || []).subarray(0, 64).toString('hex');
}

function stripEventType(event) {
  const rest = { ...event };
  delete rest.type;
  delete rest.raw;
  return rest;
}
