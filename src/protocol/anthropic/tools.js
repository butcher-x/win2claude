import { SERVER_TOOL_TYPES } from './spec.js';
import { handleCacheControl } from './body-policy.js';
import { MAPPING_STATUS, mapping } from '../ir/mapping.js';
import { validateToolName } from '../tools/declarations.js';

const SERVER_TOOL_TYPE_SET = new Set(SERVER_TOOL_TYPES);

export function normalizeTools(tools, validation, mappings, toolNames) {
  if (tools == null) return [];
  if (!Array.isArray(tools)) {
    validation.errors.push({ path: 'tools', code: 'invalid_tools', message: 'tools must be an array' });
    return [];
  }
  mappings.push(mapping('body.tools', MAPPING_STATUS.NATIVE, 'Windsurf GetChatMessage repeated tool declarations'));
  return tools.map((tool, index) => {
    const path = `tools[${index}]`;
    if (!tool || typeof tool !== 'object' || Array.isArray(tool)) {
      validation.errors.push({ path, code: 'invalid_tool', message: 'tool must be an object' });
      return { kind: 'invalid', raw: tool, source_path: `body.${path}` };
    }
    if (tool.type && tool.type !== 'custom') {
      if (SERVER_TOOL_TYPE_SET.has(tool.type) || tool.type) {
        validation.errors.push({
          path: `${path}.type`,
          code: 'unsupported_server_tool',
          message: `Unsupported Anthropic server tool at body.${path}.type: ${tool.type}`,
        });
        mappings.push(mapping(`body.${path}`, MAPPING_STATUS.UNSUPPORTED, 'none', 'server tool adapter not implemented'));
        return { kind: 'server', type: tool.type, name: tool.name || tool.type, raw: tool, source_path: `body.${path}` };
      }
    }
    if (!tool.name || typeof tool.name !== 'string') {
      validation.errors.push({ path: `${path}.name`, code: 'invalid_tool_name', message: 'client tool requires string name' });
    } else if (!validateToolName(tool.name)) {
      validation.errors.push({ path: `${path}.name`, code: 'invalid_tool_name', message: 'client tool name must match /^[A-Za-z0-9_-]{1,64}$/' });
    } else if (toolNames.has(tool.name)) {
      validation.errors.push({ path: `${path}.name`, code: 'duplicate_tool_name', message: `Duplicate tool name: ${tool.name}` });
    } else {
      toolNames.add(tool.name);
      mappings.push(mapping(`body.${path}`, MAPPING_STATUS.NATIVE, 'Windsurf GetChatMessage tool declaration'));
    }
    if (Object.hasOwn(tool, 'cache_control')) {
      handleCacheControl(`body.${path}.cache_control`, mappings);
    }
    if (!tool.input_schema || typeof tool.input_schema !== 'object' || Array.isArray(tool.input_schema)) {
      validation.errors.push({ path: `${path}.input_schema`, code: 'invalid_tool_schema', message: 'client tool requires input_schema object' });
    }
    return {
      kind: 'client',
      type: tool.type || 'custom',
      name: tool.name,
      description: tool.description || '',
      input_schema: tool.input_schema || null,
      strict: !!tool.strict,
      raw: stripLocalOnlyFields(tool),
      source_path: `body.${path}`,
    };
  });
}

export function normalizeToolChoice(toolChoice, validation, mappings, toolNames) {
  if (toolChoice == null) return null;
  mappings.push(mapping('body.tool_choice', MAPPING_STATUS.EMULATED, 'proxy-side policy plus Windsurf tool declarations'));
  if (!toolChoice || typeof toolChoice !== 'object' || Array.isArray(toolChoice)) {
    validation.errors.push({ path: 'tool_choice', code: 'invalid_tool_choice', message: 'tool_choice must be an object' });
    return null;
  }
  if (!['auto', 'any', 'tool', 'none'].includes(toolChoice.type)) {
    validation.errors.push({ path: 'tool_choice.type', code: 'invalid_tool_choice_type', message: `Invalid tool_choice type: ${toolChoice.type}` });
  }
  if (toolChoice.type === 'tool') {
    if (!toolChoice.name || typeof toolChoice.name !== 'string') {
      validation.errors.push({ path: 'tool_choice.name', code: 'invalid_tool_choice_name', message: 'tool_choice tool requires name' });
    } else if (!toolNames.has(toolChoice.name)) {
      validation.errors.push({ path: 'tool_choice.name', code: 'unknown_tool_choice_name', message: `tool_choice references unknown tool: ${toolChoice.name}` });
    }
  }
  return { ...toolChoice };
}

export function deriveToolPolicy(ir) {
  const choice = ir?.tool_choice;
  if (choice?.type === 'none') {
    return {
      exposeTools: false,
      allowToolUse: false,
      required: false,
      selectedTool: null,
      reason: 'tool_choice_none',
    };
  }
  if (choice?.type === 'any') {
    return {
      exposeTools: true,
      allowToolUse: true,
      required: true,
      selectedTool: null,
      disableParallel: !!choice.disable_parallel_tool_use,
      reason: 'tool_choice_any',
    };
  }
  if (choice?.type === 'tool') {
    return {
      exposeTools: true,
      allowToolUse: true,
      required: true,
      selectedTool: choice.name,
      disableParallel: !!choice.disable_parallel_tool_use,
      reason: 'tool_choice_specific',
    };
  }
  return {
    exposeTools: (ir?.tools || []).length > 0,
    allowToolUse: (ir?.tools || []).length > 0,
    required: false,
    selectedTool: null,
    disableParallel: !!choice?.disable_parallel_tool_use,
    reason: 'auto',
  };
}

function stripLocalOnlyFields(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const rest = { ...value };
  delete rest.cache_control;
  return rest;
}
