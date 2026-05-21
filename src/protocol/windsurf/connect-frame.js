import { promisify } from 'node:util';
import { gzip as gzipCallback, gunzip as gunzipCallback } from 'node:zlib';

export const CONNECT_FRAME_HEADER_BYTES = 5;
export const CONNECT_FLAG_COMPRESSED = 0x01;
export const CONNECT_FLAG_TRAILER = 0x02;
export const DEFAULT_MAX_CONNECT_FRAME_BYTES = 64 * 1024 * 1024;

const gzipAsync = promisify(gzipCallback);
const gunzipAsync = promisify(gunzipCallback);

export class ConnectFrameError extends Error {
  constructor(message, code, options = {}) {
    super(message);
    this.name = 'ConnectFrameError';
    this.code = code;
    if (options.cause) this.cause = options.cause;
  }
}

export function encodeConnectFrame(payload = Buffer.alloc(0), options = {}) {
  const body = Buffer.from(payload || []);
  if (body.length > 0xffffffff) {
    throw connectFrameError(`Connect frame payload too large: ${body.length}`, 'connect_frame_invalid_length');
  }

  const frame = Buffer.alloc(CONNECT_FRAME_HEADER_BYTES + body.length);
  frame[0] = encodeFlags(options);
  frame.writeUInt32BE(body.length, 1);
  body.copy(frame, CONNECT_FRAME_HEADER_BYTES);
  return frame;
}

export function decodeConnectFrames(input = Buffer.alloc(0), options = {}) {
  const buffer = Buffer.from(input || []);
  const frames = [];
  const maxFrameBytes = positiveInteger(options.maxFrameBytes, DEFAULT_MAX_CONNECT_FRAME_BYTES);
  let offset = 0;

  while (offset < buffer.length) {
    const remaining = buffer.length - offset;
    if (remaining < CONNECT_FRAME_HEADER_BYTES) {
      if (options.final) {
        throw connectFrameError(
          `Truncated Connect frame header: ${remaining} byte(s) available`,
          'connect_frame_truncated',
        );
      }
      break;
    }

    const flags = buffer[offset];
    const length = buffer.readUInt32BE(offset + 1);
    if (length > maxFrameBytes) {
      throw connectFrameError(
        `Connect frame length ${length} exceeds max ${maxFrameBytes}`,
        'connect_frame_invalid_length',
      );
    }

    const payloadStart = offset + CONNECT_FRAME_HEADER_BYTES;
    const payloadEnd = payloadStart + length;
    if (payloadEnd > buffer.length) {
      if (options.final) {
        throw connectFrameError(
          `Truncated Connect frame payload: expected ${length} byte(s), got ${buffer.length - payloadStart}`,
          'connect_frame_truncated',
        );
      }
      break;
    }

    frames.push(connectFrame(flags, length, buffer.subarray(payloadStart, payloadEnd)));
    offset = payloadEnd;
  }

  return { frames, rest: buffer.subarray(offset) };
}

export async function* decodeConnectFrameStream(readable, options = {}) {
  let pending = Buffer.alloc(0);
  for await (const chunk of asyncChunks(readable)) {
    pending = Buffer.concat([pending, Buffer.from(chunk)]);
    const { frames, rest } = decodeConnectFrames(pending, { ...options, final: false });
    pending = Buffer.from(rest);
    for (const frame of frames) yield await maybeGunzipFrame(frame, options);
  }

  const { frames, rest } = decodeConnectFrames(pending, { ...options, final: true });
  if (rest.length) {
    throw connectFrameError(`Trailing Connect frame bytes: ${rest.length}`, 'connect_frame_truncated');
  }
  for (const frame of frames) yield await maybeGunzipFrame(frame, options);
}

export async function gzipPayload(payload) {
  return gzipAsync(Buffer.from(payload || []));
}

export async function gunzipPayload(payload) {
  try {
    return await gunzipAsync(Buffer.from(payload || []));
  } catch (cause) {
    throw connectFrameError('Failed to gunzip Connect frame payload', 'connect_frame_gzip_failed', { cause });
  }
}

function connectFrame(flags, length, payload) {
  return {
    flags,
    length,
    compressed: (flags & CONNECT_FLAG_COMPRESSED) !== 0,
    trailer: (flags & CONNECT_FLAG_TRAILER) !== 0,
    payload,
  };
}

async function maybeGunzipFrame(frame, options) {
  if (!options.decompress || !frame.compressed || frame.trailer) return frame;
  const payload = await gunzipPayload(frame.payload);
  return { ...frame, rawPayload: frame.payload, payload };
}

function encodeFlags(options = {}) {
  if (Number.isInteger(options.flags)) return options.flags & 0xff;
  let flags = 0;
  if (options.compressed) flags |= CONNECT_FLAG_COMPRESSED;
  if (options.trailer) flags |= CONNECT_FLAG_TRAILER;
  return flags;
}

async function* asyncChunks(readable) {
  if (!readable) return;
  if (typeof readable[Symbol.asyncIterator] === 'function') {
    yield* readable;
    return;
  }
  if (typeof readable.getReader === 'function') {
    const reader = readable.getReader();
    let completed = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          completed = true;
          return;
        }
        yield value;
      }
    } finally {
      if (!completed) {
        try {
          await reader.cancel?.();
        } catch {
          // The stream may already be closed or errored by the upstream/client.
        }
      }
      reader.releaseLock?.();
    }
  }
}

function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function connectFrameError(message, code, options = {}) {
  return new ConnectFrameError(message, code, options);
}
