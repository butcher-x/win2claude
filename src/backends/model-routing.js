export function parseModelRewrite(value = process.env.WIN2CLAUDE_MODEL_REWRITE || '') {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return { ...value };
  const text = String(value).trim();
  if (!text) return {};

  if (text.startsWith('{')) {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('WIN2CLAUDE_MODEL_REWRITE JSON must be an object');
    }
    return { ...parsed };
  }

  const out = {};
  for (const part of text.split(',')) {
    const item = part.trim();
    if (!item) continue;
    const sep = item.includes('=') ? '=' : ':';
    const idx = item.indexOf(sep);
    if (idx <= 0 || idx === item.length - 1) {
      throw new Error(`Invalid model rewrite entry: ${item}`);
    }
    out[item.slice(0, idx).trim()] = item.slice(idx + 1).trim();
  }
  return out;
}

export function rewriteModelBody(body, rewrite = {}) {
  if (!body || typeof body !== 'object') {
    return { body, changed: false, originalModel: null, routedModel: null };
  }
  const originalModel = body.model || null;
  const routedModel = findRewrite(originalModel, rewrite);
  if (!routedModel || routedModel === originalModel) {
    return { body, changed: false, originalModel, routedModel: originalModel };
  }
  return {
    body: { ...body, model: routedModel },
    changed: true,
    originalModel,
    routedModel,
  };
}

function findRewrite(model, rewrite) {
  if (!model) return null;
  if (rewrite[model]) return rewrite[model];
  const lower = String(model).toLowerCase();
  for (const [from, to] of Object.entries(rewrite)) {
    if (String(from).toLowerCase() === lower) return to;
  }
  return null;
}
