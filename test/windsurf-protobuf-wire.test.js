import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseGeneratorMetadataUsage } from '../src/protocol/windsurf/usage.js';
import {
  WIRE_TYPE_FIXED32,
  WIRE_TYPE_FIXED64,
  WIRE_TYPE_LENGTH_DELIMITED,
  WIRE_TYPE_VARINT,
  decodeVarint,
  encodeVarint,
  getAllFields,
  getField,
  parseFields,
  readMessageField,
  readStringField,
  writeBoolField,
  writeFixed32Field,
  writeFixed64Field,
  writeMessageField,
  writeRepeatedField,
  writeStringField,
  writeVarintField,
} from '../src/protocol/windsurf/protobuf-wire.js';

describe('Windsurf protobuf wire helpers', () => {
  it('round-trips varints without losing unsafe integers', () => {
    for (const value of [0, 1, 127, 128, 16_384, Number.MAX_SAFE_INTEGER]) {
      const decoded = decodeVarint(encodeVarint(value));
      assert.equal(decoded.value, value);
      assert.equal(decoded.length, encodeVarint(value).length);
    }

    const large = 1n << 63n;
    const decoded = decodeVarint(encodeVarint(large));
    assert.equal(decoded.value, large);
    assert.equal(typeof decoded.value, 'bigint');
  });

  it('encodes string, message, bool, fixed32, and fixed64 fields for parseFields', () => {
    const nested = Buffer.concat([
      writeStringField(1, 'inside'),
      writeVarintField(2, 42),
    ]);
    const fixed32 = 0x12345678;
    const fixed64 = 0x0102030405060708n;
    const payload = Buffer.concat([
      writeStringField(1, 'hello'),
      writeMessageField(2, nested),
      writeBoolField(3, true),
      writeFixed32Field(4, fixed32),
      writeFixed64Field(5, fixed64),
    ]);

    const fields = parseFields(payload);

    assert.equal(readStringField(fields, 1), 'hello');
    assert.equal(getField(fields, 1).wireType, WIRE_TYPE_LENGTH_DELIMITED);
    assert.equal(getField(fields, 3, WIRE_TYPE_VARINT).value, 1);
    assert.equal(getField(fields, 4, WIRE_TYPE_FIXED32).value.readUInt32LE(0), fixed32);
    assert.equal(getField(fields, 5, WIRE_TYPE_FIXED64).value.readBigUInt64LE(0), fixed64);

    const nestedFields = readMessageField(fields, 2);
    assert.equal(readStringField(nestedFields, 1), 'inside');
    assert.equal(getField(nestedFields, 2, WIRE_TYPE_VARINT).value, 42);
  });

  it('writes repeated fields without encoding schema knowledge', () => {
    const payload = writeRepeatedField(9, ['a', 'b', 'c'], writeStringField);
    const fields = parseFields(payload);

    assert.deepEqual(
      getAllFields(fields, 9).map(field => field.value.toString('utf8')),
      ['a', 'b', 'c'],
    );
  });

  it('still rejects unsupported wire types', () => {
    const unsupportedGroupStart = Buffer.from([(1 << 3) | 3]);
    assert.throws(
      () => parseFields(unsupportedGroupStart),
      /unsupported protobuf wire type 3/,
    );
  });

  it('keeps generator metadata usage parsing compatible', () => {
    const usage = Buffer.concat([
      writeVarintField(2, 100),
      writeVarintField(3, 20),
      writeVarintField(4, 5),
      writeVarintField(5, 7),
    ]);
    const chatModel = writeMessageField(4, usage);
    const entry = writeMessageField(1, chatModel);
    const metadata = writeMessageField(1, entry);

    assert.deepEqual(parseGeneratorMetadataUsage(metadata), {
      input_tokens: 100,
      output_tokens: 20,
      cache_creation_input_tokens: 5,
      cache_read_input_tokens: 7,
      cache_creation: {
        ephemeral_5m_input_tokens: 0,
        ephemeral_1h_input_tokens: 0,
      },
      source: 'generator_metadata',
      estimated: false,
      entry_count: 1,
      usage_entry_count: 1,
    });
  });
});
