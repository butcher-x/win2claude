import {
  BODY_FIELDS,
  UNSUPPORTED_BODY_FIELDS,
} from './spec.js';
import { MAPPING_STATUS, mapping } from '../ir/mapping.js';

const BODY_FIELD_SET = new Set(BODY_FIELDS);
const UNSUPPORTED_BODY_FIELD_SET = new Set(UNSUPPORTED_BODY_FIELDS);
const EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

export function classifyBodyFields(body, validation, mappings) {
  const unsupported = [];
  let outputConfig = null;

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { unsupported, outputConfig };
  }

  for (const key of Object.keys(body)) {
    if (!BODY_FIELD_SET.has(key)) {
      validation.errors.push({
        path: key,
        code: 'unknown_field',
        message: `Unknown Anthropic field: ${key}`,
      });
      mappings.push(mapping(`body.${key}`, MAPPING_STATUS.UNSUPPORTED, 'none', 'unknown field'));
      continue;
    }
    if (key === 'metadata') {
      mappings.push(mapping('body.metadata', MAPPING_STATUS.LOCAL_ONLY, 'caller metadata ignored by proxy', 'not forwarded to Windsurf'));
      continue;
    }
    if (key === 'context_management') {
      handleContextManagement(mappings);
      continue;
    }
    if (key === 'cache_control') {
      handleCacheControl('body.cache_control', mappings);
      continue;
    }
    if (key === 'output_config') {
      outputConfig = handleOutputConfig(body[key], validation, mappings);
      continue;
    }
    if (key === 'output_format') {
      handleOutputFormatHint(key, mappings);
      continue;
    }
    if (UNSUPPORTED_BODY_FIELD_SET.has(key)) {
      unsupported.push(key);
      validation.errors.push({
        path: key,
        code: 'unsupported_field',
        message: `Unsupported Anthropic field at body.${key}: ${key}`,
      });
      mappings.push(mapping(`body.${key}`, MAPPING_STATUS.UNSUPPORTED, 'none', 'not implemented'));
    }
  }

  return { unsupported, outputConfig };
}

function handleContextManagement(mappings) {
  mappings.push(mapping('body.context_management', MAPPING_STATUS.LOCAL_ONLY, 'Anthropic context management ignored by proxy', 'not forwarded to Windsurf'));
}

function handleOutputConfig(value, validation, mappings) {
  mappings.push(mapping('body.output_config', MAPPING_STATUS.LOCAL_ONLY, 'Anthropic output_config wrapper stripped by proxy', 'not forwarded to Windsurf; supported child fields are consumed locally'));
  if (value == null) return { effort: null };
  if (typeof value !== 'object' || Array.isArray(value)) {
    validation.errors.push({ path: 'output_config', code: 'invalid_output_config', message: 'output_config must be an object' });
    return { effort: null };
  }
  if (!Object.hasOwn(value, 'effort')) return { effort: null };

  const effort = normalizeEffort(value.effort);
  if (!effort) {
    validation.errors.push({
      path: 'output_config.effort',
      code: 'invalid_output_effort',
      message: 'output_config.effort must be one of low, medium, high, xhigh, max',
    });
    mappings.push(mapping('body.output_config.effort', MAPPING_STATUS.UNSUPPORTED, 'none', 'invalid effort value'));
    return { effort: null };
  }

  mappings.push(mapping('body.output_config.effort', MAPPING_STATUS.NATIVE, 'Windsurf model uid effort suffix'));
  return { effort };
}

function handleOutputFormatHint(key, mappings) {
  mappings.push(mapping(`body.${key}`, MAPPING_STATUS.LOCAL_ONLY, 'Anthropic structured output hint ignored by proxy', 'not forwarded to Windsurf'));
}

export function handleCacheControl(path, mappings) {
  mappings.push(mapping(path, MAPPING_STATUS.LOCAL_ONLY, 'Anthropic prompt cache hint ignored by proxy', 'not forwarded to Windsurf'));
}

function normalizeEffort(value) {
  if (typeof value !== 'string') return null;
  const effort = value.toLowerCase();
  return EFFORT_LEVELS.has(effort) ? effort : null;
}
