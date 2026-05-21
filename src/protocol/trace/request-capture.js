import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { requestIRDebugTrace } from '../ir/request.js';
import { redact } from './redact.js';

export async function captureInboundMessageRequest({ dir, requestId, raw, body, ir, headers }) {
  if (!dir) return null;
  const safeRequestId = String(requestId || `req_${randomUUID()}`).replace(/[^A-Za-z0-9_.-]/g, '_');
  const baseDir = join(String(dir), safeRequestId);
  await mkdir(baseDir, { recursive: true, mode: 0o700 });
  const summary = summarizeCapturedRequest(body, ir, headers);
  const redactedBody = redact(body);
  const redactedHeaders = redact(headers);
  await Promise.all([
    writeFile(join(baseDir, 'raw-body.json'), raw, { mode: 0o600 }),
    writeFile(join(baseDir, 'body.redacted.json'), `${JSON.stringify(redactedBody, null, 2)}\n`, { mode: 0o600 }),
    writeFile(join(baseDir, 'headers.redacted.json'), `${JSON.stringify(redactedHeaders, null, 2)}\n`, { mode: 0o600 }),
    writeFile(join(baseDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 }),
  ]);
  return baseDir;
}

export async function captureFullMessageTrace({ dir, requestId, raw, body, ir, headers, rawHeaders }) {
  if (!dir) return null;
  const safeRequestId = String(requestId || `req_${randomUUID()}`).replace(/[^A-Za-z0-9_.-]/g, '_');
  const baseDir = join(String(dir), safeRequestId);
  const inboundDir = join(baseDir, 'inbound');
  await mkdir(inboundDir, { recursive: true, mode: 0o700 });
  await Promise.all([
    writeFile(join(inboundDir, 'raw-body.json'), raw, { mode: 0o600 }),
    writeFile(join(inboundDir, 'body.parsed.json'), `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 }),
    writeFile(join(inboundDir, 'headers.json'), `${JSON.stringify({ headers, rawHeaders }, null, 2)}\n`, { mode: 0o600 }),
    writeFile(join(inboundDir, 'ir-debug.json'), `${JSON.stringify(requestIRDebugTrace(ir), null, 2)}\n`, { mode: 0o600 }),
    writeFile(join(baseDir, 'manifest.json'), `${JSON.stringify({
      request_id: requestId,
      created_at: new Date().toISOString(),
      contains_raw_secrets: true,
      layout: {
        inbound: 'Claude Code -> win2claude raw Anthropic request',
        windsurf: 'win2claude -> Windsurf upstream attempts',
      },
    }, null, 2)}\n`, { mode: 0o600 }),
  ]);
  return baseDir;
}

export function summarizeCapturedRequest(body = {}, ir = {}, headers = {}) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const tools = Array.isArray(body.tools) ? body.tools : [];
  return redact({
    model: body.model || null,
    stream: !!body.stream,
    max_tokens: body.max_tokens ?? null,
    thinking: summarizeThinking(body.thinking),
    top_level_fields: body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body).sort() : [],
    anthropic_beta: headers['anthropic-beta'] || null,
    system_chars: typeof body.system === 'string'
      ? body.system.length
      : (Array.isArray(body.system) ? JSON.stringify(body.system).length : 0),
    message_count: messages.length,
    message_shapes: messages.map((message, index) => ({
      index,
      role: message?.role || null,
      content: summarizeContent(message?.content),
    })),
    tool_count: tools.length,
    tool_names: tools.map(tool => tool?.name || tool?.type || null),
    tool_schema_chars: tools.map(tool => ({
      name: tool?.name || tool?.type || null,
      description_chars: typeof tool?.description === 'string' ? tool.description.length : 0,
      input_schema_chars: tool?.input_schema ? JSON.stringify(tool.input_schema).length : 0,
    })),
    ir_validation: ir.validation || null,
  });
}

function summarizeThinking(thinking) {
  if (!thinking || typeof thinking !== 'object') return null;
  return {
    type: thinking.type || null,
    budget_tokens: thinking.budget_tokens ?? null,
  };
}

function summarizeContent(content) {
  if (typeof content === 'string') {
    return { shape: 'string', chars: content.length };
  }
  if (!Array.isArray(content)) {
    return { shape: content == null ? 'empty' : typeof content };
  }
  return {
    shape: 'array',
    block_count: content.length,
    blocks: content.map((block, index) => ({
      index,
      type: block?.type || null,
      chars: contentBlockChars(block),
      has_cache_control: !!block?.cache_control,
      tool_use_id: block?.tool_use_id || undefined,
      tool_name: block?.name || undefined,
    })),
  };
}

function contentBlockChars(block) {
  if (!block || typeof block !== 'object') return 0;
  if (typeof block.text === 'string') return block.text.length;
  if (typeof block.content === 'string') return block.content.length;
  if (Array.isArray(block.content)) return JSON.stringify(block.content).length;
  if (typeof block.thinking === 'string') return block.thinking.length;
  if (block.input) return JSON.stringify(block.input).length;
  return 0;
}
