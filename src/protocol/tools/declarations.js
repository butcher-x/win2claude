export const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function validateToolName(name) {
  return typeof name === 'string' && TOOL_NAME_RE.test(name);
}

export function stableJson(value) {
  return JSON.stringify(sortJson(value), null, 2);
}

export function compactStableJson(value) {
  return JSON.stringify(sortJson(value));
}

function sortJson(value) {
  if (Array.isArray(value)) return value.map(sortJson);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortJson(value[key]);
    return out;
  }
  return value;
}
