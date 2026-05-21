import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import {
  CONNECT_FLAG_COMPRESSED,
  CONNECT_FLAG_TRAILER,
  decodeConnectFrames,
  decodeConnectFrameStream,
  encodeConnectFrame,
  gunzipPayload,
  gzipPayload,
} from '../src/protocol/windsurf/connect-frame.js';

async function collect(iterable) {
  const out = [];
  for await (const item of iterable) out.push(item);
  return out;
}

describe('Windsurf Connect frame codec', () => {
  it('round-trips a single frame with raw flags and payload preserved', () => {
    const payload = Buffer.from('hello connect');
    const encoded = encodeConnectFrame(payload, { compressed: true });

    assert.equal(encoded[0], CONNECT_FLAG_COMPRESSED);
    assert.equal(encoded.readUInt32BE(1), payload.length);

    const { frames, rest } = decodeConnectFrames(encoded, { final: true });
    assert.equal(rest.length, 0);
    assert.equal(frames.length, 1);
    assert.equal(frames[0].flags, CONNECT_FLAG_COMPRESSED);
    assert.equal(frames[0].compressed, true);
    assert.equal(frames[0].trailer, false);
    assert.deepEqual(frames[0].payload, payload);
  });

  it('decodes multiple frames from one buffer', () => {
    const first = encodeConnectFrame(Buffer.from('one'));
    const second = encodeConnectFrame(Buffer.from('two'), { trailer: true });

    const { frames, rest } = decodeConnectFrames(Buffer.concat([first, second]), { final: true });

    assert.equal(rest.length, 0);
    assert.deepEqual(frames.map(frame => frame.payload.toString('utf8')), ['one', 'two']);
    assert.equal(frames[1].trailer, true);
  });

  it('keeps partial frames as rest across stream chunks', async () => {
    const encoded = encodeConnectFrame(Buffer.from('split frame'));
    const chunks = [encoded.subarray(0, 2), encoded.subarray(2, 8), encoded.subarray(8)];

    const frames = await collect(decodeConnectFrameStream(Readable.from(chunks)));

    assert.equal(frames.length, 1);
    assert.equal(frames[0].payload.toString('utf8'), 'split frame');
  });

  it('round-trips gzip payloads and can stream-decompress message frames', async () => {
    const payload = Buffer.from('compressed message payload');
    const gzipped = await gzipPayload(payload);
    assert.deepEqual(await gunzipPayload(gzipped), payload);

    const frames = await collect(decodeConnectFrameStream(
      Readable.from([encodeConnectFrame(gzipped, { compressed: true })]),
      { decompress: true },
    ));

    assert.equal(frames.length, 1);
    assert.equal(frames[0].compressed, true);
    assert.deepEqual(frames[0].rawPayload, gzipped);
    assert.deepEqual(frames[0].payload, payload);
  });

  it('recognizes the observed trailer flag 0x03 with raw JSON payload', async () => {
    const encoded = encodeConnectFrame(Buffer.from('{}'), {
      compressed: true,
      trailer: true,
    });

    const { frames } = decodeConnectFrames(encoded, { final: true });
    assert.equal(frames[0].flags, CONNECT_FLAG_COMPRESSED | CONNECT_FLAG_TRAILER);
    assert.equal(frames[0].compressed, true);
    assert.equal(frames[0].trailer, true);
    assert.equal(frames[0].payload.toString('utf8'), '{}');

    const streamed = await collect(decodeConnectFrameStream(Readable.from([encoded]), { decompress: true }));
    assert.equal(streamed[0].payload.toString('utf8'), '{}');
    assert.equal('rawPayload' in streamed[0], false);
  });

  it('throws a coded error for a truncated final header', () => {
    assert.throws(
      () => decodeConnectFrames(Buffer.from([0x00, 0x00]), { final: true }),
      error => error.code === 'connect_frame_truncated',
    );
  });

  it('keeps an incomplete payload as rest until final decode', () => {
    const header = Buffer.alloc(5);
    header.writeUInt32BE(10, 1);
    const partial = Buffer.concat([header, Buffer.from('abc')]);

    const { frames, rest } = decodeConnectFrames(partial);
    assert.equal(frames.length, 0);
    assert.deepEqual(rest, partial);
    assert.throws(
      () => decodeConnectFrames(partial, { final: true }),
      error => error.code === 'connect_frame_truncated',
    );
  });

  it('throws a coded error for invalid lengths and damaged gzip payloads', async () => {
    const tooLarge = Buffer.alloc(5);
    tooLarge.writeUInt32BE(128, 1);
    assert.throws(
      () => decodeConnectFrames(tooLarge, { maxFrameBytes: 127 }),
      error => error.code === 'connect_frame_invalid_length',
    );

    await assert.rejects(
      () => gunzipPayload(Buffer.from('not gzip')),
      error => error.code === 'connect_frame_gzip_failed',
    );
  });
});
