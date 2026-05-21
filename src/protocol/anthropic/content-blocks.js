import {
  CONTENT_BLOCK_TYPES,
  UNSUPPORTED_CONTENT_BLOCK_TYPES,
} from './spec.js';
import { handleCacheControl } from './body-policy.js';
import { MAPPING_STATUS, mapping } from '../ir/mapping.js';

const CONTENT_BLOCK_TYPE_SET = new Set(CONTENT_BLOCK_TYPES);
const UNSUPPORTED_CONTENT_BLOCK_TYPE_SET = new Set(UNSUPPORTED_CONTENT_BLOCK_TYPES);

export function normalizeSystem(system, validation, mappings) {
  if (system == null) return [];
  mappings.push(mapping('body.system', MAPPING_STATUS.NATIVE, 'Windsurf GetChatMessage system prompt field'));
  if (typeof system === 'string') {
    return [{ type: 'text', text: system, source_path: 'body.system' }];
  }
  if (!Array.isArray(system)) {
    validation.errors.push({ path: 'system', code: 'invalid_system', message: 'system must be a string or array of text blocks' });
    return [];
  }
  return system.map((block, index) => {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') {
      validation.errors.push({
        path: `system[${index}]`,
        code: 'invalid_system_block',
        message: 'system array entries must be text blocks',
      });
      return { type: 'invalid', raw: block, source_path: `body.system[${index}]` };
    }
    handleBlockCacheControl(block, `system[${index}]`, mappings);
    return stripLocalOnlyFields({ ...block, source_path: `body.system[${index}]` });
  });
}

export function normalizeMessages(messages, validation, mappings, toolUseIds, toolNames) {
  if (!Array.isArray(messages)) return [];
  mappings.push(mapping('body.messages', MAPPING_STATUS.NATIVE, 'Windsurf GetChatMessage repeated history items'));
  return messages.map((message, messageIndex) => {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      validation.errors.push({ path: `messages[${messageIndex}]`, code: 'invalid_message', message: 'message must be an object' });
      return { role: 'invalid', content: [], source_path: `body.messages[${messageIndex}]` };
    }
    if (message.role !== 'user' && message.role !== 'assistant') {
      validation.errors.push({
        path: `messages[${messageIndex}].role`,
        code: 'invalid_role',
        message: 'message role must be "user" or "assistant"',
      });
    }
    const content = normalizeContent(message.content, `messages[${messageIndex}].content`, message.role, validation, mappings, toolUseIds, toolNames);
    return {
      role: message.role,
      content,
      source_path: `body.messages[${messageIndex}]`,
      is_assistant_prefill: messageIndex === messages.length - 1 && message.role === 'assistant',
    };
  });
}

function normalizeContent(content, path, role, validation, mappings, toolUseIds, toolNames) {
  if (typeof content === 'string') {
    return [{ type: 'text', text: content, source_path: path }];
  }
  if (!Array.isArray(content)) {
    validation.errors.push({ path, code: 'invalid_content', message: 'message content must be a string or array' });
    return [];
  }
  return content.map((block, index) => normalizeContentBlock(block, `${path}[${index}]`, role, validation, mappings, toolUseIds, toolNames));
}

function normalizeContentBlock(block, path, role, validation, mappings, toolUseIds, toolNames) {
  if (!block || typeof block !== 'object' || Array.isArray(block)) {
    validation.errors.push({ path, code: 'invalid_content_block', message: 'content block must be an object' });
    return { type: 'invalid', raw: block, source_path: path };
  }
  if (!CONTENT_BLOCK_TYPE_SET.has(block.type)) {
    validation.errors.push({ path: `${path}.type`, code: 'unknown_content_block', message: `Unknown content block type: ${block.type}` });
    return { ...block, source_path: path };
  }
  if (UNSUPPORTED_CONTENT_BLOCK_TYPE_SET.has(block.type)) {
    validation.errors.push({ path, code: 'unsupported_content_block', message: `Unsupported content block at body.${path}: ${block.type}` });
    mappings.push(mapping(`body.${path}`, MAPPING_STATUS.UNSUPPORTED, 'none', 'content block adapter not implemented'));
  }
  if (block.type === 'text' && typeof block.text !== 'string') {
    validation.errors.push({ path: `${path}.text`, code: 'invalid_text_block', message: 'text block requires string text' });
  }
  if (block.type === 'image') {
    normalizeImageBlock(block, path, validation, mappings);
  }
  if (block.type === 'tool_use') {
    normalizeToolUseBlock(block, path, role, validation, mappings, toolUseIds, toolNames);
  }
  if (block.type === 'tool_result') {
    normalizeToolResultBlock(block, path, role, validation, mappings, toolUseIds);
  }
  handleBlockCacheControl(block, path, mappings);
  return stripLocalOnlyFields({ ...block, source_path: `body.${path}` });
}

function normalizeToolUseBlock(block, path, role, validation, mappings, toolUseIds, toolNames) {
  if (role !== 'assistant') {
    validation.errors.push({ path, code: 'invalid_tool_use_role', message: 'tool_use blocks must appear in assistant messages' });
  }
  if (!block.id || typeof block.id !== 'string') {
    validation.errors.push({ path: `${path}.id`, code: 'invalid_tool_use_id', message: 'tool_use requires string id' });
  } else if (toolUseIds.has(block.id)) {
    validation.errors.push({ path: `${path}.id`, code: 'duplicate_tool_use_id', message: `Duplicate tool_use id: ${block.id}` });
  } else {
    toolUseIds.add(block.id);
  }
  if (!block.name || typeof block.name !== 'string') {
    validation.errors.push({ path: `${path}.name`, code: 'invalid_tool_use_name', message: 'tool_use requires string name' });
  } else if (!toolNames.has(block.name)) {
    validation.errors.push({ path: `${path}.name`, code: 'unknown_tool_use_name', message: `tool_use references unknown tool: ${block.name}` });
  }
  mappings.push(mapping(`body.${path}`, MAPPING_STATUS.NATIVE, 'Windsurf GetChatMessage assistant tool_use history'));
}

function normalizeToolResultBlock(block, path, role, validation, mappings, toolUseIds) {
  if (role !== 'user') {
    validation.errors.push({ path, code: 'invalid_tool_result_role', message: 'tool_result blocks must appear in user messages' });
  }
  if (!block.tool_use_id || typeof block.tool_use_id !== 'string') {
    validation.errors.push({ path: `${path}.tool_use_id`, code: 'invalid_tool_result_id', message: 'tool_result requires tool_use_id' });
  } else if (!toolUseIds.has(block.tool_use_id)) {
    validation.errors.push({
      path: `${path}.tool_use_id`,
      code: 'orphan_tool_result',
      message: `tool_result references unknown tool_use_id: ${block.tool_use_id}`,
    });
  }
  if (block.content != null && typeof block.content !== 'string' && !Array.isArray(block.content)) {
    validation.errors.push({ path: `${path}.content`, code: 'invalid_tool_result_content', message: 'tool_result content must be a string or array when present' });
  }
  if (block.is_error != null && typeof block.is_error !== 'boolean') {
    validation.errors.push({ path: `${path}.is_error`, code: 'invalid_tool_result_error_flag', message: 'tool_result is_error must be a boolean when present' });
  }
  mappings.push(mapping(`body.${path}`, MAPPING_STATUS.NATIVE, 'Windsurf GetChatMessage tool_result history item'));
}

function normalizeImageBlock(block, path, validation, mappings) {
  const source = block.source;
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    validation.errors.push({ path: `${path}.source`, code: 'invalid_image_source', message: 'image block requires source object' });
    return;
  }
  if (source.type !== 'base64') {
    validation.errors.push({
      path: `${path}.source.type`,
      code: 'unsupported_image_source',
      message: `Unsupported image source at body.${path}.source.type: ${source.type}`,
    });
    mappings.push(mapping(`body.${path}.source.type`, MAPPING_STATUS.UNSUPPORTED, 'none', 'only base64 image sources are capture-backed'));
    return;
  }
  if (!['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(source.media_type)) {
    validation.errors.push({
      path: `${path}.source.media_type`,
      code: 'invalid_image_media_type',
      message: 'image source media_type must be image/jpeg, image/png, image/gif, or image/webp',
    });
  }
  if (!source.data || typeof source.data !== 'string') {
    validation.errors.push({ path: `${path}.source.data`, code: 'invalid_image_data', message: 'base64 image source requires string data' });
  }
  mappings.push(mapping(`body.${path}`, MAPPING_STATUS.NATIVE, 'Windsurf GetChatMessage user image field 3.10'));
}

function handleBlockCacheControl(block, path, mappings) {
  if (!Object.hasOwn(block, 'cache_control')) return;
  handleCacheControl(`body.${path}.cache_control`, mappings);
}

function stripLocalOnlyFields(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const rest = { ...value };
  delete rest.cache_control;
  return rest;
}
