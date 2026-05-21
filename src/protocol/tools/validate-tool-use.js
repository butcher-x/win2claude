import { validateJsonSchemaLite } from './schema.js';

export function validateToolUseBlocks(toolUses = [], tools = [], toolChoice = null) {
  const toolMap = new Map((tools || []).map(tool => [tool.name, tool]));
  const errors = [];
  const valid = [];

  for (const [index, block] of (toolUses || []).entries()) {
    const name = block?.name;
    const input = block?.input || {};
    const tool = toolMap.get(name);
    if (!tool) {
      errors.push({ path: `tool_use[${index}].name`, code: 'unknown_tool', message: `Unknown tool: ${name}` });
      continue;
    }
    if (toolChoice?.type === 'none') {
      errors.push({ path: `tool_use[${index}]`, code: 'tool_choice_none', message: 'tool_choice none forbids tool calls' });
      continue;
    }
    if (toolChoice?.type === 'tool' && toolChoice.name !== name) {
      errors.push({ path: `tool_use[${index}].name`, code: 'tool_choice_mismatch', message: `Expected tool ${toolChoice.name}, got ${name}` });
      continue;
    }
    const schemaResult = validateJsonSchemaLite(tool.input_schema, input);
    if (!schemaResult.ok) {
      errors.push(...schemaResult.errors.map(error => ({
        ...error,
        path: `tool_use[${index}].${error.path}`,
      })));
      continue;
    }
    valid.push({ ...block, tool });
  }

  if ((toolChoice?.type === 'any' || toolChoice?.type === 'tool') && valid.length === 0) {
    errors.push({ path: 'tool_choice', code: 'required_tool_missing', message: 'tool_choice requires a valid tool call' });
  }
  if (toolChoice?.disable_parallel_tool_use && valid.length > 1) {
    errors.push({ path: 'tool_choice.disable_parallel_tool_use', code: 'parallel_tools_disabled', message: 'parallel tool use is disabled' });
  }
  return { ok: errors.length === 0, valid, errors };
}
