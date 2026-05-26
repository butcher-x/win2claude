export const WIND_MODEL_UIDS = Object.freeze({
  'claude-4.5-haiku': {
    externalModel: 'claude-4.5-haiku',
    modelUid: 'MODEL_PRIVATE_11',
    provider: 'anthropic',
  },
  'claude-sonnet-4.6': {
    externalModel: 'claude-sonnet-4.6',
    modelUid: 'claude-sonnet-4-6',
    thinkingModelUid: 'claude-sonnet-4-6-thinking',
    provider: 'anthropic',
  },
  'claude-sonnet-4.6-thinking': {
    externalModel: 'claude-sonnet-4.6-thinking',
    modelUid: 'claude-sonnet-4-6-thinking',
    thinkingModelUid: 'claude-sonnet-4-6-thinking',
    provider: 'anthropic',
  },
  'claude-sonnet-4.6-1m': {
    externalModel: 'claude-sonnet-4.6-1m',
    modelUid: 'claude-sonnet-4-6-1m',
    thinkingModelUid: 'claude-sonnet-4-6-thinking-1m',
    provider: 'anthropic',
  },
  'claude-sonnet-4.6-thinking-1m': {
    externalModel: 'claude-sonnet-4.6-thinking-1m',
    modelUid: 'claude-sonnet-4-6-thinking-1m',
    thinkingModelUid: 'claude-sonnet-4-6-thinking-1m',
    provider: 'anthropic',
  },
  'claude-opus-4.6': {
    externalModel: 'claude-opus-4.6',
    modelUid: 'claude-opus-4-6',
    thinkingModelUid: 'claude-opus-4-6-thinking',
    provider: 'anthropic',
  },
  'claude-opus-4.6-thinking': {
    externalModel: 'claude-opus-4.6-thinking',
    modelUid: 'claude-opus-4-6-thinking',
    thinkingModelUid: 'claude-opus-4-6-thinking',
    provider: 'anthropic',
  },
  'claude-opus-4.7': {
    externalModel: 'claude-opus-4.7',
    modelUid: 'claude-opus-4-7-medium',
    thinkingModelUid: 'claude-opus-4-7-medium-thinking',
    provider: 'anthropic',
    effortModelUids: {
      low: 'claude-opus-4-7-low',
      medium: 'claude-opus-4-7-medium',
      high: 'claude-opus-4-7-high',
      xhigh: 'claude-opus-4-7-xhigh',
      max: 'claude-opus-4-7-max',
    },
    thinkingEffortModelUids: {
      medium: 'claude-opus-4-7-medium-thinking',
      high: 'claude-opus-4-7-high-thinking',
      xhigh: 'claude-opus-4-7-xhigh-thinking',
    },
  },
});

/**
 * @typedef {Object} WindModelResolution
 * @property {boolean} ok
 * @property {string} requested
 * @property {string} externalModel
 * @property {string|null} modelUid
 * @property {string} [provider]
 * @property {boolean} [thinking]
 * @property {string|null} [effort]
 * @property {boolean} [effort_applied]
 * @property {string|null} [effort_reason]
 * @property {string} [source]
 * @property {boolean} [passthrough]
 * @property {string} [reason]
 */

const STATIC_MODEL_SOURCE = 'static_catalog';

const UID_ALIASES = Object.freeze({
  'claude-haiku-4-5': 'claude-4.5-haiku',
  'claude-haiku-4-5-20251001': 'claude-4.5-haiku',
  'claude-haiku-4-5-latest': 'claude-4.5-haiku',
  'claude-haiku-4.5': 'claude-4.5-haiku',
  'claude-haiku-4.5-latest': 'claude-4.5-haiku',
  'claude-sonnet-4-6': 'claude-sonnet-4.6',
  'claude-sonnet-4-6-thinking': 'claude-sonnet-4.6-thinking',
  'claude-sonnet-4-6-1m': 'claude-sonnet-4.6-1m',
  'claude-sonnet-4-6-thinking-1m': 'claude-sonnet-4.6-thinking-1m',
  'claude-opus-4-6': 'claude-opus-4.6',
  'claude-opus-4-6-thinking': 'claude-opus-4.6-thinking',
  'claude-opus-4-7': 'claude-opus-4.7',
  'claude-opus-4-7[1m]': 'claude-opus-4.7',
  'claude-opus-4.7[1m]': 'claude-opus-4.7',
});

const KNOWN_WIND_MODEL_UIDS = new Set(
  Object.values(WIND_MODEL_UIDS).flatMap(entry => [
    entry.modelUid,
    entry.thinkingModelUid,
    ...Object.values(entry.effortModelUids || {}),
    ...Object.values(entry.thinkingEffortModelUids || {}),
  ].filter(Boolean)),
);

export function listSupportedWindModels() {
  return Object.keys(WIND_MODEL_UIDS).map(id => supportedModelMetadata(id));
}

export function supportedModelMetadata(id) {
  const entry = WIND_MODEL_UIDS[id];
  if (!entry) return null;
  const effortModelUids = entry.effortModelUids || {};
  const thinkingEffortModelUids = entry.thinkingEffortModelUids || {};
  return {
    id,
    windsurf_uid: entry.modelUid,
    provider: entry.provider,
    source: STATIC_MODEL_SOURCE,
    external_model: entry.externalModel,
    thinking: {
      supported: Boolean(entry.thinkingModelUid || Object.keys(thinkingEffortModelUids).length),
      windsurf_uid: entry.thinkingModelUid || null,
    },
    effort: {
      supported: Object.keys(effortModelUids),
      windsurf_uids: { ...effortModelUids },
      thinking_supported: Object.keys(thinkingEffortModelUids),
      thinking_windsurf_uids: { ...thinkingEffortModelUids },
    },
  };
}

/** @returns {WindModelResolution} */
export function resolveWindModel(modelName, options = {}) {
  const requested = String(modelName || '').trim();
  const effort = normalizeEffort(options.effort);
  const canonicalName = WIND_MODEL_UIDS[requested]
    ? requested
    : UID_ALIASES[requested] || requested;
  const entry = WIND_MODEL_UIDS[canonicalName] || null;
  if (!entry) {
    if (KNOWN_WIND_MODEL_UIDS.has(requested) || isPlausibleWindModelUid(requested)) {
      return {
        ok: true,
        requested,
        externalModel: requested,
        modelUid: requested,
        provider: inferProviderFromWindUid(requested),
        thinking: isThinkingWindUid(requested, options),
        effort,
        effort_applied: inferEffortFromWindUid(requested) === effort,
        effort_reason: effort ? 'direct_windsurf_uid_passthrough' : null,
        source: 'windsurf_uid_passthrough',
        passthrough: true,
      };
    }
    return {
      ok: false,
      requested,
      externalModel: requested,
      modelUid: null,
      reason: 'unknown_model',
    };
  }
  const wantsThinking = options.thinking?.type === 'enabled' || /-thinking$/i.test(canonicalName);
  const effortModelUid = selectEffortModelUid(entry, { effort, wantsThinking });
  const modelUid = effortModelUid || (wantsThinking && entry.thinkingModelUid ? entry.thinkingModelUid : entry.modelUid);
  return {
    ok: true,
    requested,
    externalModel: entry.externalModel,
    modelUid,
    provider: entry.provider,
    thinking: wantsThinking && modelUid === entry.thinkingModelUid,
    effort,
    effort_applied: !!effortModelUid,
    effort_reason: effort && !effortModelUid ? 'no_windsurf_effort_uid' : null,
    source: STATIC_MODEL_SOURCE,
  };
}

export function fallbackModelHint(windModel = {}) {
  const uid = String(windModel.modelUid || windModel.windsurf_uid || '');
  const effort = inferEffortFromWindUid(uid) || windModel.effort || null;
  const order = ['low', 'medium', 'high', 'xhigh', 'max'];
  const index = order.indexOf(effort);
  if (index <= 0) return null;
  const fallbackEffort = order[index - 1];
  const fallbackUid = uid.replace(new RegExp(`(^|-)${effort}(-thinking)?($|-)`, 'i'), `$1${fallbackEffort}$2$3`);
  if (!fallbackUid || fallbackUid === uid) return null;
  return {
    model: fallbackUid,
    windsurf_uid: fallbackUid,
    effort: fallbackEffort,
    reason: 'account_pool_rate_limited',
  };
}

function normalizeEffort(value) {
  if (typeof value !== 'string') return null;
  const effort = value.toLowerCase();
  return ['low', 'medium', 'high', 'xhigh', 'max'].includes(effort) ? effort : null;
}

function selectEffortModelUid(entry, { effort, wantsThinking }) {
  if (!effort) return null;
  if (wantsThinking && entry.thinkingEffortModelUids?.[effort]) {
    return entry.thinkingEffortModelUids[effort];
  }
  return entry.effortModelUids?.[effort] || null;
}

function isPlausibleWindModelUid(value) {
  return /^(gpt|gemini|llama|swe|adaptive)-[a-z0-9][a-z0-9._-]*$/i.test(value)
    || /^MODEL_[A-Z0-9_]+$/.test(value);
}

function inferProviderFromWindUid(value) {
  if (/^(claude|opus)-/i.test(value) || /^MODEL_CLAUDE_/i.test(value)) return 'anthropic';
  if (/^gemini-/i.test(value) || /^MODEL_GOOGLE_GEMINI_/i.test(value)) return 'google';
  if (/^gpt-/i.test(value) || /^MODEL_(CHAT_GPT|GPT|PRIVATE)_/i.test(value)) return 'openai';
  return 'windsurf';
}

function isThinkingWindUid(value, options = {}) {
  return options.thinking?.type === 'enabled'
    || /(?:^|[-_])(thinking|low|medium|high|xhigh|max)(?:[-_]|$)/i.test(value);
}

function inferEffortFromWindUid(value) {
  const match = String(value || '').match(/(?:^|[-_])(low|medium|high|xhigh|max)(?:[-_]|$)/i);
  return match ? match[1].toLowerCase() : null;
}
