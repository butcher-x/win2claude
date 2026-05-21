import { getAllFields, getField, parseFields } from './protobuf-wire.js';
import {
  WIND_GENERATOR_METADATA_CHAT_MODEL_FIELDS,
  WIND_GENERATOR_METADATA_ENTRY_FIELDS,
  WIND_GENERATOR_METADATA_FIELDS,
  WIND_PROVIDER_METADATA_FIELDS,
} from './schema.js';

export function parseGeneratorMetadataUsage(payload) {
  if (!payload || payload.length === 0) return null;
  let fields;
  try {
    fields = parseFields(payload);
  } catch {
    return null;
  }
  const entries = getAllFields(fields, WIND_GENERATOR_METADATA_FIELDS.ENTRY).filter(field => field.wireType === 2);
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheCreationInputTokens = 0;
  let cacheReadInputTokens = 0;
  let usageEntryCount = 0;

  for (const entry of entries) {
    const usageFields = extractUsageFields(entry.value);
    if (!usageFields) continue;
    const input = uintField(usageFields, WIND_PROVIDER_METADATA_FIELDS.INPUT_TOKENS);
    const output = uintField(usageFields, WIND_PROVIDER_METADATA_FIELDS.OUTPUT_TOKENS);
    const cacheCreation = uintField(usageFields, WIND_PROVIDER_METADATA_FIELDS.CACHE_CREATION_INPUT_TOKENS);
    const cacheRead = uintField(usageFields, WIND_PROVIDER_METADATA_FIELDS.CACHE_READ_INPUT_TOKENS);
    if (input || output || cacheCreation || cacheRead) {
      inputTokens += input;
      outputTokens += output;
      cacheCreationInputTokens += cacheCreation;
      cacheReadInputTokens += cacheRead;
      usageEntryCount += 1;
    }
  }

  if (usageEntryCount === 0) return null;
  return normalizeWindUsage({
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_creation_input_tokens: cacheCreationInputTokens,
    cache_read_input_tokens: cacheReadInputTokens,
    source: 'generator_metadata',
    entry_count: entries.length,
    usage_entry_count: usageEntryCount,
  }, { source: 'generator_metadata', estimated: false });
}

export function normalizeWindUsage(usage = null, options = {}) {
  if (!usage || typeof usage !== 'object') return fallbackWindUsage(options);
  const cacheCreationInputTokens = tokenCount(usage.cache_creation_input_tokens ?? usage.cacheCreationInputTokens ?? usage.cacheWriteTokens);
  const providedEphemeral5m = tokenCount(usage.cache_creation?.ephemeral_5m_input_tokens);
  const providedEphemeral1h = tokenCount(usage.cache_creation?.ephemeral_1h_input_tokens);
  return {
    input_tokens: tokenCount(usage.input_tokens ?? usage.inputTokens),
    output_tokens: tokenCount(usage.output_tokens ?? usage.outputTokens),
    cache_creation_input_tokens: cacheCreationInputTokens,
    cache_read_input_tokens: tokenCount(usage.cache_read_input_tokens ?? usage.cacheReadInputTokens ?? usage.cacheReadTokens),
    cache_creation: {
      ephemeral_5m_input_tokens: providedEphemeral5m,
      ephemeral_1h_input_tokens: providedEphemeral1h,
    },
    source: usage.source || options.source || 'provided_usage',
    estimated: options.estimated ?? usage.estimated ?? false,
    ...(Number.isInteger(usage.entry_count ?? usage.entryCount) ? { entry_count: usage.entry_count ?? usage.entryCount } : {}),
    ...(Number.isInteger(usage.usage_entry_count ?? usage.usageEntryCount) ? { usage_entry_count: usage.usage_entry_count ?? usage.usageEntryCount } : {}),
  };
}

export function fallbackWindUsage(options = {}) {
  return {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation: {
      ephemeral_5m_input_tokens: 0,
      ephemeral_1h_input_tokens: 0,
    },
    source: options.source || 'fallback_zero',
    estimated: true,
  };
}

function extractUsageFields(entryPayload) {
  let entryFields;
  try {
    entryFields = parseFields(entryPayload);
  } catch {
    return null;
  }
  const chatModelField = getField(entryFields, WIND_GENERATOR_METADATA_ENTRY_FIELDS.CHAT_MODEL, 2);
  if (!chatModelField) return null;
  let chatModelFields;
  try {
    chatModelFields = parseFields(chatModelField.value);
  } catch {
    return null;
  }
  const usageField = getField(chatModelFields, WIND_GENERATOR_METADATA_CHAT_MODEL_FIELDS.USAGE, 2);
  if (!usageField) return null;
  try {
    return parseFields(usageField.value);
  } catch {
    return null;
  }
}

function uintField(fields, field) {
  const item = getField(fields, field, 0);
  return tokenCount(item?.value);
}

function tokenCount(value) {
  if (typeof value === 'bigint') {
    if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return 0;
    return Number(value);
  }
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
}
