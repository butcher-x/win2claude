import { readBody } from '../http/body.js';
import {
  copyObjectHeaders,
  copyProxyHeaders,
  copyResponseHeaders,
  writeJson,
} from '../http/response.js';
import { anthropicToIR } from '../protocol/anthropic/parse-request.js';
import {
  anthropicErrorBody,
  anthropicErrorFromStatus,
  AnthropicRequestError,
} from '../protocol/anthropic/errors.js';
import { applyAssistantPrefillContinuation, enforceStopSequences } from '../protocol/anthropic/render-response.js';
import { parseAnthropicSse, reconstructAnthropicStream, validateAnthropicStream } from '../protocol/anthropic/stream.js';
import { writeMessageAsSse } from '../protocol/anthropic/sse-renderer.js';
import { requestIRDebugTrace, requestIRToAnthropicBackendBody } from '../protocol/ir/request.js';
import { validateToolUseBlocks } from '../protocol/tools/validate-tool-use.js';
import {
  captureFullMessageTrace,
  captureInboundMessageRequest,
} from '../protocol/trace/request-capture.js';
import { validateBackendResult } from '../backends/result.js';

export async function handleMessages({ req, res, backend, maxBodyBytes, requestId, debug = false, requestCaptureDir = null, traceDir = null }) {
  const startedAt = Date.now();
  const raw = await readBody(req, maxBodyBytes);
  let body;
  try {
    body = JSON.parse(raw || '{}');
  } catch {
    throw new AnthropicRequestError('Request body must be valid JSON', { param: 'body', code: 'invalid_json' });
  }

  let ir;
  try {
    ({ ir } = anthropicToIR(body, {
      requestId,
      strict: true,
      headers: req.headers,
      requireAuth: true,
      requireVersion: true,
    }));
  } catch (error) {
    if (error instanceof AnthropicRequestError) {
      logDebug(debug, 'request_rejected', {
        requestId,
        status: error.status,
        code: error.code,
        param: error.param,
        duration_ms: Date.now() - startedAt,
      });
      writeJson(res, error.status, anthropicErrorBody(error));
      return;
    }
    throw error;
  }

  const capturedRequestPath = await captureInboundMessageRequest({
    dir: requestCaptureDir,
    requestId,
    raw,
    body,
    ir,
    headers: req.headers,
  });
  if (capturedRequestPath) logDebug(debug, 'request_captured', { requestId, path: capturedRequestPath });

  const tracePath = await captureFullMessageTrace({
    dir: traceDir,
    requestId,
    raw,
    body,
    ir,
    headers: req.headers,
    rawHeaders: req.rawHeaders || [],
  });
  if (tracePath) logDebug(debug, 'trace_started', { requestId, path: tracePath });

  logDebug(debug, 'request_start', {
    requestId,
    backend: backend.name,
    model: body.model,
    stream: !!body.stream,
    fields: Object.keys(body).sort(),
    ir: requestIRDebugTrace(ir),
  });
  const backendBody = requestIRToAnthropicBackendBody(ir);
  const result = validateBackendResult(await backend.messages({
    body: backendBody,
    ir,
    incomingHeaders: req.headers,
    requestId,
    trace: tracePath ? { dir: tracePath } : null,
  }), { operation: 'messages' });
  logDebug(debug, 'backend_response', {
    requestId,
    backend: backend.name,
    kind: result.kind,
    status: result.status ?? result.response?.status,
    meta: result.meta || {},
    error: backendResultError(result),
    trace: result.trace || (tracePath ? { path: tracePath } : null),
    duration_ms: Date.now() - startedAt,
  });
  await writeMessagesResult({ res, result, ir, requestedStream: !!body.stream, debug, requestId, startedAt });
}

export async function writeMessagesResult({ res, result, ir, requestedStream, debug = false, requestId = '', startedAt = Date.now() }) {
  result = validateBackendResult(result, { operation: 'messages' });
  if (result.kind === 'http-response') {
    await writeHttpMessagesResult({ res, upstreamResponse: result.response, ir, requestedStream, debug, requestId, startedAt });
    return;
  }

  if (result.kind === 'stream-handler') {
    copyObjectHeaders(res, result.headers, { 'content-type': 'text/event-stream' });
    res.writeHead(result.status || 200);
    await result.handler(res);
    logDebug(debug, 'stream_handler_sent', { requestId, status: result.status || 200, duration_ms: Date.now() - startedAt });
    return;
  }

  if (result.status < 200 || result.status >= 300) {
    const error = anthropicErrorFromStatus(result.status || 502, result.body, 'Backend error');
    writeJson(res, error.status, anthropicErrorBody(error), result.headers || {});
    return;
  }

  let message = result.body;
  if (!message || typeof message !== 'object') {
    writeJson(res, 502, anthropicErrorBody(new AnthropicRequestError('Upstream returned non-JSON message response', {
      status: 502,
      type: 'api_error',
      code: 'invalid_upstream_response',
    })));
    return;
  }
  const toolValidation = validateResponseToolUse(message, ir);
  if (!toolValidation.ok) {
    writeToolValidationError(res, toolValidation);
    return;
  }
  message = applyKnownResponseSemantics(message, ir);
  writeJson(res, result.status || 200, message, result.headers || {});
  logDebug(debug, 'response_sent', { requestId, status: result.status || 200, duration_ms: Date.now() - startedAt });
}

export async function writeHttpMessagesResult({ res, upstreamResponse, ir, requestedStream, debug = false, requestId = '', startedAt = Date.now() }) {
  if (requestedStream) {
    await handleStreamResponse({ res, upstreamResponse, ir, debug, requestId, startedAt });
    return;
  }

  const text = await upstreamResponse.text();
  const parsed = parseJsonOrNull(text);
  if (!upstreamResponse.ok) {
    const error = anthropicErrorFromStatus(upstreamResponse.status, parsed || text, text || upstreamResponse.statusText);
    writeJson(res, error.status, anthropicErrorBody(error), copyResponseHeaders(upstreamResponse.headers));
    return;
  }
  let message = parsed;
  if (!message || typeof message !== 'object') {
    writeJson(res, 502, anthropicErrorBody(new AnthropicRequestError('Upstream returned non-JSON message response', {
      status: 502,
      type: 'api_error',
      code: 'invalid_upstream_response',
    })));
    return;
  }
  const toolValidation = validateResponseToolUse(message, ir);
  if (!toolValidation.ok) {
    writeToolValidationError(res, toolValidation);
    return;
  }
  message = applyKnownResponseSemantics(message, ir);
  writeJson(res, upstreamResponse.status, message, copyResponseHeaders(upstreamResponse.headers));
  logDebug(debug, 'response_sent', { requestId, status: upstreamResponse.status, duration_ms: Date.now() - startedAt });
}

export async function handleStreamResponse({ res, upstreamResponse, ir, debug = false, requestId = '', startedAt = Date.now() }) {
  const contentType = upstreamResponse.headers.get('content-type') || '';
  if (!upstreamResponse.ok || !contentType.includes('text/event-stream')) {
    const text = await upstreamResponse.text();
    logDebug(debug, 'stream_upstream_error', {
      requestId,
      status: upstreamResponse.status,
      content_type: contentType,
      body_preview: text.slice(0, 300),
      duration_ms: Date.now() - startedAt,
    });
    const error = anthropicErrorFromStatus(upstreamResponse.status, parseJsonOrNull(text) || text, text || upstreamResponse.statusText);
    writeJson(res, error.status, anthropicErrorBody(error), copyResponseHeaders(upstreamResponse.headers));
    return;
  }

  const needsTransform = ir.stop_sequences.length > 0 || assistantPrefillText(ir) || needsToolPolicyValidation(ir);
  if (!needsTransform) {
    copyProxyHeaders(res, upstreamResponse.headers, { 'content-type': 'text/event-stream' });
    res.writeHead(upstreamResponse.status);
    for await (const chunk of upstreamResponse.body) res.write(chunk);
    res.end();
    logDebug(debug, 'stream_passthrough_sent', { requestId, status: upstreamResponse.status, duration_ms: Date.now() - startedAt });
    return;
  }

  const raw = await upstreamResponse.text();
  const events = parseAnthropicSse(raw);
  const validation = validateAnthropicStream(events);
  if (!validation.ok) {
    writeJson(res, 502, anthropicErrorBody(new AnthropicRequestError('Invalid upstream Anthropic SSE stream', {
      type: 'api_error',
      status: 502,
      code: 'invalid_upstream_stream',
      details: validation.errors,
    })));
    return;
  }
  let message = reconstructAnthropicStream(events);
  const toolValidation = validateResponseToolUse(message, ir);
  if (!toolValidation.ok) {
    writeToolValidationError(res, toolValidation);
    return;
  }
  message = applyKnownResponseSemantics(message, ir);
  copyProxyHeaders(res, upstreamResponse.headers, { 'content-type': 'text/event-stream' });
  res.writeHead(200);
  const sseWrite = await writeMessageAsSse(res, message);
  logDebug(debug, 'stream_transformed_sent', {
    requestId,
    status: 200,
    aborted: sseWrite.aborted,
    duration_ms: Date.now() - startedAt,
  });
}

function applyKnownResponseSemantics(message, ir) {
  let out = message;
  if (out && typeof out === 'object' && ir.model) {
    out = { ...out, model: ir.model };
  }
  const prefill = assistantPrefillText(ir);
  if (prefill) out = applyAssistantPrefillContinuation(out, prefill);
  if (ir.stop_sequences.length) out = enforceStopSequences(out, ir.stop_sequences);
  if (Number.isInteger(ir.max_tokens) && out?.usage?.output_tokens >= ir.max_tokens && out.stop_reason === 'end_turn') {
    out = { ...out, stop_reason: 'max_tokens', stop_sequence: null };
  }
  return out;
}

function validateResponseToolUse(message, ir) {
  const toolUses = (message.content || []).filter(block => block?.type === 'tool_use');
  if (!toolUses.length && !needsToolPolicyValidation(ir)) return { ok: true, errors: [] };
  return validateToolUseBlocks(toolUses, ir.tools, ir.tool_choice);
}

function needsToolPolicyValidation(ir) {
  return !!ir?.tool_choice || (ir?.tools || []).length > 0;
}

function writeToolValidationError(res, toolValidation) {
  writeJson(res, 502, anthropicErrorBody(new AnthropicRequestError(toolValidation.errors[0].message, {
    type: 'model_error',
    status: 502,
    code: toolValidation.errors[0].code,
    details: toolValidation.errors,
  })));
}

function assistantPrefillText(ir) {
  const last = ir.messages.at(-1);
  if (!last?.is_assistant_prefill) return '';
  return last.content.filter(block => block.type === 'text').map(block => block.text || '').join('');
}

function parseJsonOrNull(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function backendResultError(result = {}) {
  const status = result.status ?? result.response?.status;
  if (status == null || (status >= 200 && status < 300 && result.kind !== 'error')) return null;
  if (result.body) return result.body;
  return {
    status,
    kind: result.kind || null,
    statusText: result.response?.statusText || null,
  };
}

function logDebug(enabled, event, fields = {}) {
  if (!enabled) return;
  console.log(`[win2claude] ${event} ${JSON.stringify(fields)}`);
}
