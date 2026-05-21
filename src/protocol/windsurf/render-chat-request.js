import { randomUUID } from 'node:crypto';
import { AnthropicRequestError } from '../anthropic/errors.js';
import { deriveToolPolicy } from '../anthropic/parse-request.js';
import { compactStableJson } from '../tools/declarations.js';
import {
  writeBoolField,
  writeFixed64Field,
  writeMessageField,
  writeStringField,
  writeVarintField,
} from './protobuf-wire.js';
import {
  translateClaudeToolUseToWindsurf,
  translateToolDeclarationsForWindsurf,
} from './tool-translation.js';
import {
  WIND_BOOLEAN_CONFIG_FIELDS,
  WIND_DISPLAY_CONFIG_FIELDS,
  WIND_GENERATION_OPTION_FIELDS,
  WIND_GET_CHAT_REQUEST_FIELDS,
  WIND_HISTORY_ITEM_FIELDS,
  WIND_HISTORY_ROLE,
  WIND_IMAGE_FIELDS,
  WIND_MODE_SELECTION_FIELDS,
  WIND_SHARED_METADATA_FIELDS,
  WIND_TIMESTAMP_FIELDS,
  WIND_TOOL_CALL_FIELDS,
  WIND_TOOL_DECLARATION_FIELDS,
  WIND_TRAJECTORY_FIELDS,
} from './schema.js';

const DEFAULT_CASCADE_PROMPT = 'You are Cascade, a powerful agentic AI coding assistant. Answer the user directly and use tools only when needed.';
const DEFAULT_MAX_TOKENS = 64000;
const DEFAULT_STOP_SEQUENCES = Object.freeze(['<|user|>', '<|bot|>', '<|context_request|>', '<|endoftext|>', '<|end_of_turn|>']);
const DEFAULT_EXPERIMENT_BYTES = Buffer.from([0x00, 0x01, 0x03, 0x04]);
const DEFAULT_CHAT_MODE = 5;
const DEFAULT_TEMPERATURE = 0.4;
const DEFAULT_TOP_P = 0.4;
const DEFAULT_TOP_K = 50;
const SYSTEM_FILTER_PATTERNS = Object.freeze([
  /x-anthropic-billing-header/i,
  /anthropic'?s official cli/i,
  /anthropic'?s claude agent sdk/i,
  /\byou are claude code\b/i,
  /\byou are a claude agent\b/i,
  /\byou are an interactive agent that helps users with software engineering tasks\b/i,
]);

export function renderChatRequest({ ir, windModel, accountMetadata = {}, session = {} } = {}) {
  if (!ir || typeof ir !== 'object') {
    throw new AnthropicRequestError('Windsurf request renderer requires request IR', {
      status: 500,
      type: 'api_error',
      code: 'missing_request_ir',
    });
  }
  assertRenderableImages(ir);

  const sessionId = session.sessionId || session.conversationId || ir.request_id || randomUUID();
  const requestId = session.requestId || randomUUID();
  const modelUid = typeof windModel === 'string'
    ? windModel
    : windModel?.modelUid;
  if (!modelUid) {
    throw new AnthropicRequestError('Windsurf model uid is required', {
      status: 500,
      type: 'api_error',
      code: 'missing_windsurf_model_uid',
    });
  }

  const systemPrompt = renderSystemPrompt(ir, { filter: session.systemFilter !== false });
  const history = renderHistory(ir);
  const toolTranslation = renderToolDeclarations(ir);
  const tools = toolTranslation.declarations;
  const payload = Buffer.concat([
    writeMessageField(WIND_GET_CHAT_REQUEST_FIELDS.SHARED_METADATA, renderSharedMetadata(accountMetadata, session)),
    writeStringField(WIND_GET_CHAT_REQUEST_FIELDS.SYSTEM_PROMPT, systemPrompt),
    ...history.map(item => writeMessageField(WIND_GET_CHAT_REQUEST_FIELDS.HISTORY_ITEM, item)),
    writeVarintField(WIND_GET_CHAT_REQUEST_FIELDS.CHAT_MODE, session.chatMode || DEFAULT_CHAT_MODE),
    writeMessageField(WIND_GET_CHAT_REQUEST_FIELDS.GENERATION_OPTIONS, renderGenerationOptions(ir)),
    writeMessageField(WIND_GET_CHAT_REQUEST_FIELDS.EXPERIMENT_CONFIG, renderExperimentConfig(session)),
    writeMessageField(WIND_GET_CHAT_REQUEST_FIELDS.MODE_SELECTION, writeStringField(WIND_MODE_SELECTION_FIELDS.MODE, session.mode || 'auto')),
    writeMessageField(WIND_GET_CHAT_REQUEST_FIELDS.BOOLEAN_CONFIG, writeBoolField(WIND_BOOLEAN_CONFIG_FIELDS.ENABLED, true)),
    writeMessageField(WIND_GET_CHAT_REQUEST_FIELDS.TRAJECTORY_METADATA, renderTrajectoryMetadata(session)),
    writeStringField(WIND_GET_CHAT_REQUEST_FIELDS.REQUEST_ID, requestId),
    ...tools.map(tool => writeMessageField(WIND_GET_CHAT_REQUEST_FIELDS.TOOL_DECLARATION, tool)),
    writeBoolField(WIND_GET_CHAT_REQUEST_FIELDS.ENABLED_FLAG, true),
    writeStringField(WIND_GET_CHAT_REQUEST_FIELDS.MODEL_UID, modelUid),
    writeStringField(WIND_GET_CHAT_REQUEST_FIELDS.SESSION_ID, sessionId),
  ]);

  return {
    payload,
    debug: {
      fields: [
        WIND_GET_CHAT_REQUEST_FIELDS.SHARED_METADATA,
        WIND_GET_CHAT_REQUEST_FIELDS.SYSTEM_PROMPT,
        WIND_GET_CHAT_REQUEST_FIELDS.HISTORY_ITEM,
        WIND_GET_CHAT_REQUEST_FIELDS.CHAT_MODE,
        WIND_GET_CHAT_REQUEST_FIELDS.GENERATION_OPTIONS,
        WIND_GET_CHAT_REQUEST_FIELDS.EXPERIMENT_CONFIG,
        WIND_GET_CHAT_REQUEST_FIELDS.MODE_SELECTION,
        WIND_GET_CHAT_REQUEST_FIELDS.BOOLEAN_CONFIG,
        WIND_GET_CHAT_REQUEST_FIELDS.TRAJECTORY_METADATA,
        WIND_GET_CHAT_REQUEST_FIELDS.REQUEST_ID,
        ...(tools.length ? [WIND_GET_CHAT_REQUEST_FIELDS.TOOL_DECLARATION] : []),
        WIND_GET_CHAT_REQUEST_FIELDS.ENABLED_FLAG,
        WIND_GET_CHAT_REQUEST_FIELDS.MODEL_UID,
        WIND_GET_CHAT_REQUEST_FIELDS.SESSION_ID,
      ],
      history_count: history.length,
      image_count: countImages(ir),
      tool_count: tools.length,
      claude_tool_count: (ir.tools || []).filter(tool => tool?.kind === 'client').length,
      tool_translation: {
        mapped: toolTranslation.mapped,
        omitted: toolTranslation.omitted,
      },
      model_uid: modelUid,
      session_id: sessionId,
      request_id: requestId,
      has_account_jwt: !!accountMetadata.jwt,
      prompt_chars: systemPrompt.length,
    },
  };
}

export function renderHistory(ir) {
  const items = [];
  let index = 0;
  for (const message of ir.messages || []) {
    if (message.role === 'user') {
      const regularText = [];
      const images = [];
      for (const block of message.content || []) {
        if (block?.type === 'tool_result') {
          items.push(renderToolResultHistoryItem(block, index++));
          continue;
        }
        if (block?.type === 'text') regularText.push(block.text || '');
        if (block?.type === 'image') images.push(block);
      }
      const text = regularText.join('\n\n');
      if (text || images.length) items.push(renderUserHistoryItem({ text, images, index: index++ }));
      continue;
    }

    if (message.role === 'assistant') {
      const text = (message.content || [])
        .filter(block => block?.type === 'text')
        .map(block => block.text || '')
        .join('\n\n');
      const toolUses = (message.content || []).filter(block => block?.type === 'tool_use');
      const thinking = (message.content || [])
        .filter(block => block?.type === 'thinking')
        .map(block => block.thinking || '')
        .join('');
      const thinkingSignature = (message.content || [])
        .filter(block => block?.type === 'thinking' && block.signature)
        .map(block => block.signature)
        .at(-1);
      if (text || toolUses.length || thinking) {
        items.push(renderAssistantHistoryItem({ text, toolUses, thinking, thinkingSignature, index: index++ }));
      }
    }
  }
  return items;
}

export function renderToolDeclarations(ir) {
  const policy = deriveToolPolicy(ir);
  if (!policy.exposeTools) return { declarations: [], mapped: [], omitted: [] };
  const translation = translateToolDeclarationsForWindsurf(policyTools(ir, policy));
  return {
    ...translation,
    declarations: translation.declarations.map(tool => Buffer.concat([
      writeStringField(WIND_TOOL_DECLARATION_FIELDS.NAME, tool.name),
      writeStringField(WIND_TOOL_DECLARATION_FIELDS.DESCRIPTION, tool.description || ''),
      writeStringField(WIND_TOOL_DECLARATION_FIELDS.INPUT_SCHEMA_JSON, compactStableJson(tool.input_schema || { type: 'object' })),
      ...(tool.stream_argument_field ? [writeStringField(WIND_TOOL_DECLARATION_FIELDS.STREAM_ARGUMENT_FIELD, tool.stream_argument_field)] : []),
    ])),
  };
}

function renderSharedMetadata(accountMetadata = {}, session = {}) {
  const now = session.now instanceof Date
    ? session.now
    : (Number.isFinite(session.now) ? new Date(session.now) : new Date());
  return Buffer.concat([
    writeStringField(WIND_SHARED_METADATA_FIELDS.CLIENT_NAME, accountMetadata.client || 'windsurf'),
    writeStringField(WIND_SHARED_METADATA_FIELDS.APP_VERSION, accountMetadata.appVersion || accountMetadata.version || '1.48.2'),
    ...(accountMetadata.apiKey ? [writeStringField(WIND_SHARED_METADATA_FIELDS.API_KEY, accountMetadata.apiKey)] : []),
    writeStringField(WIND_SHARED_METADATA_FIELDS.LOCALE, accountMetadata.locale || 'en'),
    ...(accountMetadata.os ? [writeStringField(WIND_SHARED_METADATA_FIELDS.OS_JSON, accountMetadata.os)] : []),
    writeStringField(WIND_SHARED_METADATA_FIELDS.IDE_VERSION, accountMetadata.ideVersion || '2.3.9'),
    ...(accountMetadata.hardware ? [writeStringField(WIND_SHARED_METADATA_FIELDS.HARDWARE_JSON, accountMetadata.hardware)] : []),
    writeStringField(WIND_SHARED_METADATA_FIELDS.PRODUCT, accountMetadata.product || 'windsurf'),
    writeMessageField(WIND_SHARED_METADATA_FIELDS.TIMESTAMP, renderTimestamp(now)),
    ...(accountMetadata.userId ? [writeStringField(WIND_SHARED_METADATA_FIELDS.USER_ID, accountMetadata.userId)] : []),
    ...(accountMetadata.jwt ? [writeStringField(WIND_SHARED_METADATA_FIELDS.JWT, accountMetadata.jwt)] : []),
    ...(session.requestHash ? [writeStringField(WIND_SHARED_METADATA_FIELDS.REQUEST_HASH, session.requestHash)] : []),
    writeMessageField(WIND_SHARED_METADATA_FIELDS.CAPABILITIES, accountMetadata.capabilities || DEFAULT_EXPERIMENT_BYTES),
    ...(session.signature ? [writeStringField(WIND_SHARED_METADATA_FIELDS.SIGNATURE, session.signature)] : []),
    ...(accountMetadata.apiKey ? [writeStringField(WIND_SHARED_METADATA_FIELDS.API_KEY_DUPLICATE, accountMetadata.apiKey)] : []),
  ]);
}

function renderTimestamp(date) {
  const millis = Number.isFinite(date?.getTime?.()) ? date.getTime() : Date.now();
  return Buffer.concat([
    writeVarintField(WIND_TIMESTAMP_FIELDS.SECONDS, Math.floor(millis / 1000)),
    writeVarintField(WIND_TIMESTAMP_FIELDS.NANOS, (millis % 1000) * 1_000_000),
  ]);
}

function renderSystemPrompt(ir, options = {}) {
  const shouldFilter = options.filter !== false;
  const systemText = (ir.system || [])
    .filter(block => block?.type === 'text')
    .map(block => block.text || '')
    .filter(text => !shouldFilter || shouldForwardSystemTextToWindsurf(text))
    .join('\n\n')
    .trim();
  return [
    DEFAULT_CASCADE_PROMPT,
    systemText,
    renderToolChoicePrompt(ir),
  ].filter(Boolean).join('\n\n');
}

function renderToolChoicePrompt(ir) {
  const policy = deriveToolPolicy(ir);
  const tools = promptTools(ir, policy);
  if (!tools.length) return '';

  const lines = [
    'Tool use protocol:',
    'When calling a Claude tool through text, output exactly this tag with valid JSON and no markdown fence:',
    '<tool_call>{"name":"TOOL_NAME","arguments":{...}}</tool_call>',
    toolPolicyInstruction(policy),
    'Available Claude tools:',
  ];
  for (const tool of tools) {
    lines.push(`- ${tool.name}: ${tool.description || 'No description provided.'}`);
    lines.push(`  input_schema: ${compactStableJson(tool.input_schema || { type: 'object' })}`);
  }
  return lines.filter(Boolean).join('\n');
}

function toolPolicyInstruction(policy) {
  if (policy.reason === 'tool_choice_any') {
    return policy.disableParallel
      ? 'You must call exactly one available tool in this response.'
      : 'You must call at least one available tool in this response.';
  }
  if (policy.reason === 'tool_choice_specific') {
    return policy.disableParallel
      ? `You must call exactly one tool, and it must be ${policy.selectedTool}.`
      : `You must call ${policy.selectedTool}; do not call any other tool.`;
  }
  return 'You may call one of these tools when needed.';
}

function promptTools(ir, policy) {
  if (!policy.exposeTools) return [];
  const scopedTools = policyTools(ir, policy).filter(tool => tool?.kind === 'client');
  if (policy.required) return scopedTools;
  const native = translateToolDeclarationsForWindsurf(scopedTools);
  const omitted = new Set(native.omitted);
  return scopedTools.filter(tool => omitted.has(tool.name));
}

function policyTools(ir, policy) {
  const tools = (ir.tools || []).filter(tool => tool?.kind === 'client');
  if (policy.selectedTool) return tools.filter(tool => tool.name === policy.selectedTool);
  return tools;
}

function shouldForwardSystemTextToWindsurf(text) {
  const value = String(text || '').trim();
  if (!value) return false;
  return !SYSTEM_FILTER_PATTERNS.some(pattern => pattern.test(value));
}

function renderUserHistoryItem({ text, images = [], index }) {
  return Buffer.concat([
    writeVarintField(WIND_HISTORY_ITEM_FIELDS.ROLE, WIND_HISTORY_ROLE.USER),
    ...(text ? [writeStringField(WIND_HISTORY_ITEM_FIELDS.TEXT, text)] : []),
    writeVarintField(WIND_HISTORY_ITEM_FIELDS.INDEX, index + 1),
    writeVarintField(WIND_HISTORY_ITEM_FIELDS.OBSERVED_TURN_KIND, 1),
    writeMessageField(WIND_HISTORY_ITEM_FIELDS.DISPLAY_CONFIG, writeBoolField(WIND_DISPLAY_CONFIG_FIELDS.ENABLED, true)),
    ...images.map(image => writeMessageField(WIND_HISTORY_ITEM_FIELDS.IMAGE, renderImageBlock(image))),
  ]);
}

function renderImageBlock(block) {
  return Buffer.concat([
    writeStringField(WIND_IMAGE_FIELDS.BASE64_DATA, block.source.data),
    writeStringField(WIND_IMAGE_FIELDS.MEDIA_TYPE, block.source.media_type),
  ]);
}

function renderAssistantHistoryItem({ text, toolUses, thinking, thinkingSignature, index }) {
  return Buffer.concat([
    writeVarintField(WIND_HISTORY_ITEM_FIELDS.ROLE, WIND_HISTORY_ROLE.ASSISTANT),
    ...(text ? [writeStringField(WIND_HISTORY_ITEM_FIELDS.TEXT, text)] : []),
    writeVarintField(WIND_HISTORY_ITEM_FIELDS.INDEX, index + 1),
    writeVarintField(WIND_HISTORY_ITEM_FIELDS.OBSERVED_TURN_KIND, 1),
    ...toolUses.map(tool => writeMessageField(WIND_HISTORY_ITEM_FIELDS.TOOL_USE, renderAssistantToolUse(tool))),
    writeMessageField(WIND_HISTORY_ITEM_FIELDS.DISPLAY_CONFIG, writeBoolField(WIND_DISPLAY_CONFIG_FIELDS.ENABLED, true)),
    ...(thinking ? [writeStringField(WIND_HISTORY_ITEM_FIELDS.THINKING, thinking)] : []),
    ...(thinkingSignature ? [writeStringField(WIND_HISTORY_ITEM_FIELDS.THINKING_SIGNATURE, thinkingSignature)] : []),
    writeStringField(WIND_HISTORY_ITEM_FIELDS.PROVIDER, 'anthropic'),
  ]);
}

function renderAssistantToolUse(block) {
  const tool = translateClaudeToolUseToWindsurf(block);
  return Buffer.concat([
    writeStringField(WIND_TOOL_CALL_FIELDS.ID, tool.id),
    writeStringField(WIND_TOOL_CALL_FIELDS.NAME, tool.name),
    writeStringField(WIND_TOOL_CALL_FIELDS.INPUT_JSON_DELTA, JSON.stringify(tool.input || {})),
  ]);
}

function renderToolResultHistoryItem(block, index) {
  return Buffer.concat([
    writeVarintField(WIND_HISTORY_ITEM_FIELDS.ROLE, WIND_HISTORY_ROLE.TOOL_RESULT),
    writeStringField(WIND_HISTORY_ITEM_FIELDS.TEXT, normalizeToolResultContent(block.content)),
    writeVarintField(WIND_HISTORY_ITEM_FIELDS.INDEX, index + 1),
    writeVarintField(WIND_HISTORY_ITEM_FIELDS.OBSERVED_TURN_KIND, 1),
    writeStringField(WIND_HISTORY_ITEM_FIELDS.TOOL_USE_ID, block.tool_use_id),
    writeMessageField(WIND_HISTORY_ITEM_FIELDS.DISPLAY_CONFIG, writeBoolField(WIND_DISPLAY_CONFIG_FIELDS.ENABLED, true)),
    ...(block.is_error ? [writeBoolField(WIND_HISTORY_ITEM_FIELDS.TOOL_RESULT_IS_ERROR, true)] : []),
  ]);
}

function renderGenerationOptions(ir) {
  const stopSequences = [
    ...DEFAULT_STOP_SEQUENCES,
    ...((Array.isArray(ir.stop_sequences) ? ir.stop_sequences : []).filter(item => typeof item === 'string')),
  ];
  return Buffer.concat([
    writeBoolField(WIND_GENERATION_OPTION_FIELDS.STREAM_ENABLED, true),
    writeVarintField(WIND_GENERATION_OPTION_FIELDS.MAX_OUTPUT_TOKENS, Number.isInteger(ir.max_tokens) ? ir.max_tokens : DEFAULT_MAX_TOKENS),
    writeVarintField(WIND_GENERATION_OPTION_FIELDS.OBSERVED_NUMERIC_SETTING, 200),
    writeFixed64Field(WIND_GENERATION_OPTION_FIELDS.OBSERVED_TEMPERATURE_LIKE_DOUBLE, doubleField(DEFAULT_TEMPERATURE)),
    writeFixed64Field(WIND_GENERATION_OPTION_FIELDS.OBSERVED_TOP_P_LIKE_DOUBLE, doubleField(DEFAULT_TOP_P)),
    writeVarintField(WIND_GENERATION_OPTION_FIELDS.OBSERVED_TOP_K_LIKE, DEFAULT_TOP_K),
    writeFixed64Field(WIND_GENERATION_OPTION_FIELDS.OBSERVED_DOUBLE_ONE_A, doubleField(1)),
    ...stopSequences.map(stop => writeStringField(WIND_GENERATION_OPTION_FIELDS.STOP_SEQUENCE, stop)),
    writeFixed64Field(WIND_GENERATION_OPTION_FIELDS.OBSERVED_DOUBLE_ONE_B, doubleField(1)),
  ]);
}

function renderExperimentConfig() {
  return Buffer.alloc(0);
}

function renderTrajectoryMetadata(session = {}) {
  return Buffer.concat([
    writeStringField(WIND_TRAJECTORY_FIELDS.TRAJECTORY_ID, session.trajectoryId || session.sessionId || session.conversationId || session.requestId || randomUUID()),
    writeVarintField(WIND_TRAJECTORY_FIELDS.STEP_KIND, Number.isInteger(session.stepKind) ? session.stepKind : 2),
    writeVarintField(WIND_TRAJECTORY_FIELDS.TRAJECTORY_KIND, Number.isInteger(session.trajectoryKind) ? session.trajectoryKind : 4),
    writeVarintField(WIND_TRAJECTORY_FIELDS.STEP_INDEX, Number.isInteger(session.stepIndex) ? session.stepIndex : 1),
  ]);
}

function doubleField(value) {
  const body = Buffer.alloc(8);
  body.writeDoubleLE(value, 0);
  return body;
}

function normalizeToolResultContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : String(content);
  return content.map(block => {
    if (typeof block === 'string') return block;
    if (block?.type === 'text') return block.text || '';
    return JSON.stringify(block);
  }).join('\n');
}

function assertRenderableImages(ir) {
  for (const [messageIndex, message] of (ir.messages || []).entries()) {
    for (const [blockIndex, block] of (message.content || []).entries()) {
      if (block?.type === 'image' && !isRenderableImage(block)) {
        throw new AnthropicRequestError('Windsurf image input requires a base64 image source', {
          status: 400,
          type: 'invalid_request_error',
          param: `messages[${messageIndex}].content[${blockIndex}]`,
          code: 'unsupported_windsurf_image_source',
        });
      }
    }
  }
}

function isRenderableImage(block) {
  return block?.source?.type === 'base64'
    && typeof block.source.data === 'string'
    && typeof block.source.media_type === 'string';
}

function countImages(ir) {
  let count = 0;
  for (const message of ir.messages || []) {
    for (const block of message.content || []) {
      if (block?.type === 'image') count += 1;
    }
  }
  return count;
}
