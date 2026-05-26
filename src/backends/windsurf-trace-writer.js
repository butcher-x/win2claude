import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { decodeConnectFrames, gunzipPayload } from '../protocol/windsurf/connect-frame.js';

export function attemptTraceContext(baseDir, attempt) {
  return {
    dir: join(baseDir, 'windsurf', `attempt-${String(attempt).padStart(3, '0')}`),
    attempt,
  };
}

export function traceMeta(trace) {
  if (!trace?.dir) return null;
  return {
    attempt: trace.attempt,
    attempt_dir: trace.dir,
  };
}

export async function traceAttemptInfo(trace, info) {
  if (!trace?.dir) return;
  await writeTraceJson(join(trace.dir, 'attempt.json'), {
    ...info,
    started_at: new Date().toISOString(),
  });
}

export async function traceUpstreamRequest(trace, { url, method, headers, payload, compressedPayload, body, proxy = null, accountId = null }) {
  if (!trace?.dir) return;
  const requestDir = join(trace.dir, 'request');
  await mkdir(requestDir, { recursive: true, mode: 0o700 });
  await Promise.all([
    writeTraceJson(join(requestDir, 'metadata.json'), {
      url,
      method,
      headers,
      payload_bytes: Buffer.byteLength(payload || Buffer.alloc(0)),
      compressed_payload_bytes: Buffer.byteLength(compressedPayload || Buffer.alloc(0)),
      body_bytes: Buffer.byteLength(body || Buffer.alloc(0)),
      account_id: accountId,
      proxy,
    }),
    writeFile(join(requestDir, 'payload.pb'), Buffer.from(payload || []), { mode: 0o600 }),
    writeFile(join(requestDir, 'payload.gzip'), Buffer.from(compressedPayload || []), { mode: 0o600 }),
    writeFile(join(requestDir, 'body.connect'), Buffer.from(body || []), { mode: 0o600 }),
  ]);
}

export async function traceUpstreamResponseHead(trace, response) {
  if (!trace?.dir || !response) return;
  await writeTraceJson(join(trace.dir, 'response', 'metadata.json'), responseMetadata(response));
}

export async function traceUpstreamResponseClone(trace, response) {
  if (!trace?.dir || !response) return;
  try {
    const clone = response.clone();
    const raw = Buffer.from(await clone.arrayBuffer());
    await traceUpstreamResponseRaw(trace, response, raw);
  } catch (error) {
    await traceAttemptError(trace, 'response_clone', error);
  }
}

export async function traceUpstreamResponseRaw(trace, response, raw) {
  if (!trace?.dir) return;
  const responseDir = join(trace.dir, 'response');
  await mkdir(responseDir, { recursive: true, mode: 0o700 });
  const body = Buffer.from(raw || []);
  await Promise.all([
    writeTraceJson(join(responseDir, 'metadata.json'), {
      ...responseMetadata(response),
      body_bytes: body.length,
    }),
    writeFile(join(responseDir, 'body.connect'), body, { mode: 0o600 }),
  ]);
  await traceConnectFrames(responseDir, body);
}

export async function traceParsedWindsurfEvents(trace, parsed) {
  if (!trace?.dir) return;
  const responseDir = join(trace.dir, 'response');
  await Promise.all([
    writeTraceJson(join(responseDir, 'events.json'), parsed.events || []),
    writeTraceJson(join(responseDir, 'parser-state.json'), parsed.state || {}),
  ]);
}

export async function traceStreamingWindsurfResponse(trace, parsed) {
  if (!trace?.dir) return;
  const responseDir = join(trace.dir, 'response');
  const frames = parsed.frames || [];
  await Promise.all([
    writeTraceJson(join(responseDir, 'events.json'), parsed.events || []),
    writeTraceJson(join(responseDir, 'parser-state.json'), {
      ...(parsed.state || {}),
      stream_trace_mode: 'incremental_frames',
    }),
    writeTraceJson(join(responseDir, 'frames.json'), {
      stream_trace_mode: 'incremental_frames',
      frame_count: frames.length,
      frames: frames.map((frame, index) => ({
        index,
        flags: frame.flags,
        length: frame.length,
        compressed: frame.compressed,
        trailer: frame.trailer,
        payload_bytes: Buffer.byteLength(frame.payload || Buffer.alloc(0)),
      })),
    }),
    ...frames.map((frame, index) => traceConnectFramePayload(responseDir, frame, index)),
  ]);
}

export async function traceAnthropicMessage(trace, message) {
  if (!trace?.dir) return;
  await writeTraceJson(join(trace.dir, 'anthropic-message.json'), message);
}

export async function traceAttemptError(trace, stage, error) {
  if (!trace?.dir) return;
  await writeTraceJson(join(trace.dir, `error-${safeFilePart(stage)}.json`), {
    stage,
    at: new Date().toISOString(),
    error: serializeError(error),
  });
}

export function responseMetadata(response) {
  return {
    status: response.status,
    statusText: response.statusText || '',
    ok: response.ok,
    url: response.url || '',
    headers: headersToObject(response.headers),
  };
}

export function serializeError(error) {
  if (!error) return null;
  const out = {
    name: error.name || 'Error',
    message: error.message || String(error),
  };
  for (const key of ['type', 'status', 'code', 'param', 'details']) {
    if (error[key] != null) out[key] = error[key];
  }
  if (error.cause) out.cause = serializeError(error.cause);
  if (error.stack) out.stack = error.stack;
  return out;
}

async function traceConnectFrames(responseDir, raw) {
  try {
    const { frames, rest } = decodeConnectFrames(raw, { final: true });
    await writeTraceJson(join(responseDir, 'frames.json'), {
      frame_count: frames.length,
      rest_bytes: rest.length,
      frames: frames.map((frame, index) => ({
        index,
        flags: frame.flags,
        length: frame.length,
        compressed: frame.compressed,
        trailer: frame.trailer,
        payload_bytes: frame.payload.length,
      })),
    });
    await Promise.all(frames.map((frame, index) => traceConnectFramePayload(responseDir, frame, index)));
  } catch (error) {
    await writeTraceJson(join(responseDir, 'decode-error.json'), serializeError(error));
  }
}

async function traceConnectFramePayload(responseDir, frame, index) {
  const prefix = join(responseDir, `frame-${String(index + 1).padStart(3, '0')}`);
  const writes = [
    writeFile(`${prefix}.payload.bin`, Buffer.from(frame.payload || []), { mode: 0o600 }),
  ];
  if (frame.trailer) {
    writes.push(writeFile(`${prefix}.trailer.txt`, Buffer.from(frame.payload || []).toString('utf8'), { mode: 0o600 }));
  }
  if (frame.compressed && frame.payload?.length) {
    writes.push(gunzipPayload(frame.payload)
      .then(decoded => writeFile(`${prefix}.payload.decoded.bin`, decoded, { mode: 0o600 }))
      .catch(error => writeTraceJson(`${prefix}.payload.decode-error.json`, serializeError(error))));
  }
  await Promise.all(writes);
}

function headersToObject(headers) {
  if (!headers) return {};
  if (typeof headers.forEach === 'function') {
    const out = {};
    headers.forEach((value, key) => { out[key] = value; });
    return out;
  }
  return { ...headers };
}

async function writeTraceJson(file, value) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function safeFilePart(value) {
  return String(value || 'unknown').replace(/[^A-Za-z0-9_.-]/g, '_');
}
