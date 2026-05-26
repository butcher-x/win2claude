import {
  BODY_FIELDS,
  UNSUPPORTED_BODY_FIELDS,
} from './spec.js';
import { MAPPING_STATUS, mapping } from '../ir/mapping.js';

const BODY_FIELD_SET = new Set(BODY_FIELDS);
const UNSUPPORTED_BODY_FIELD_SET = new Set(UNSUPPORTED_BODY_FIELDS);
const EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const SAMPLING_BODY_FIELDS = new Set(['temperature', 'top_p', 'top_k']);

export function classifyBodyFields(body, validation, mappings) {
  const unsupported = [];
  let outputConfig = null;
  const sampling = {};

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { unsupported, outputConfig, sampling };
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
    if (SAMPLING_BODY_FIELDS.has(key)) {
      const value = normalizeSamplingControl(key, body[key], validation, mappings);
      if (value !== undefined) sampling[key] = value;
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

  return { unsupported, outputConfig, sampling };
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

function normalizeSamplingControl(key, value, validation, mappings) {
  const path = `body.${key}`;
  const invalid = (code, message) => {
    validation.errors.push({ path: key, code, message });
    mappings.push(mapping(path, MAPPING_STATUS.UNSUPPORTED, 'none', 'invalid sampling control'));
    return undefined;
  };

  if (key === 'top_k') {
    if (!Number.isInteger(value) || value < 0) {
      return invalid('invalid_top_k', 'top_k must be a non-negative integer');
    }
    mappings.push(mapping(path, MAPPING_STATUS.LOCAL_ONLY, 'Anthropic sampling control ignored by proxy', 'Windsurf sampling fields are unverified; generation options stay at captured defaults'));
    return value;
  }

  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    return invalid(`invalid_${key}`, `${key} must be a number between 0 and 1`);
  }
  mappings.push(mapping(path, MAPPING_STATUS.LOCAL_ONLY, 'Anthropic sampling control ignored by proxy', 'Windsurf sampling fields are unverified; generation options stay at captured defaults'));
  return value;
}

export function handleCacheControl(path, mappings) {
  mappings.push(mapping(path, MAPPING_STATUS.LOCAL_ONLY, 'Anthropic prompt cache hint ignored by proxy', 'not forwarded to Windsurf'));
}

function normalizeEffort(value) {
  if (typeof value !== 'string') return null;
  const effort = value.toLowerCase();
  return EFFORT_LEVELS.has(effort) ? effort : null;
}
