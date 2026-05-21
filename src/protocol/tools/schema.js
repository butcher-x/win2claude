export function validateJsonSchemaLite(schema, value, path = 'input') {
  const errors = [];
  validate(schema || {}, value, path, errors);
  return { ok: errors.length === 0, errors };
}

function validate(schema, value, path, errors) {
  if (!schema || typeof schema !== 'object') return;
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push({ path, code: 'enum', message: `${path} must be one of ${schema.enum.join(', ')}` });
    return;
  }
  if (schema.type) validateType(schema, value, path, errors);
  if (schema.type === 'object' || schema.properties || schema.required) validateObject(schema, value, path, errors);
  if (schema.type === 'array' && Array.isArray(value) && schema.items) {
    value.forEach((item, index) => validate(schema.items, item, `${path}[${index}]`, errors));
  }
}

function validateType(schema, value, path, errors) {
  const type = schema.type;
  const ok = type === 'object' ? isPlainObject(value)
    : type === 'array' ? Array.isArray(value)
    : type === 'string' ? typeof value === 'string'
    : type === 'integer' ? Number.isInteger(value)
    : type === 'number' ? typeof value === 'number' && Number.isFinite(value)
    : type === 'boolean' ? typeof value === 'boolean'
    : type === 'null' ? value === null
    : true;
  if (!ok) errors.push({ path, code: 'type', message: `${path} must be ${type}` });
}

function validateObject(schema, value, path, errors) {
  if (!isPlainObject(value)) return;
  const props = schema.properties || {};
  for (const key of schema.required || []) {
    if (!(key in value)) {
      errors.push({ path: `${path}.${key}`, code: 'required', message: `${path}.${key} is required` });
    }
  }
  for (const [key, child] of Object.entries(props)) {
    if (key in value) validate(child, value[key], `${path}.${key}`, errors);
  }
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(value)) {
      if (!(key in props)) {
        errors.push({ path: `${path}.${key}`, code: 'additional_property', message: `${path}.${key} is not allowed` });
      }
    }
  }
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
