export const WIRE_TYPE_VARINT = 0;
export const WIRE_TYPE_FIXED64 = 1;
export const WIRE_TYPE_LENGTH_DELIMITED = 2;
export const WIRE_TYPE_FIXED32 = 5;

export function parseFields(buf) {
  const buffer = Buffer.from(buf || []);
  const fields = [];
  let pos = 0;
  while (pos < buffer.length) {
    const tag = decodeVarint(buffer, pos);
    pos += tag.length;
    const field = Number(tag.value) >>> 3;
    const wireType = Number(tag.value) & 0x07;
    if (field <= 0) throw new Error(`invalid protobuf field ${field}`);

    let value;
    if (wireType === WIRE_TYPE_VARINT) {
      const decoded = decodeVarint(buffer, pos);
      pos += decoded.length;
      value = decoded.value;
    } else if (wireType === WIRE_TYPE_FIXED64) {
      if (pos + 8 > buffer.length) throw new Error(`truncated fixed64 field ${field}`);
      value = buffer.subarray(pos, pos + 8);
      pos += 8;
    } else if (wireType === WIRE_TYPE_LENGTH_DELIMITED) {
      const decoded = decodeVarint(buffer, pos);
      pos += decoded.length;
      const size = Number(decoded.value);
      if (!Number.isSafeInteger(size) || size < 0 || pos + size > buffer.length) {
        throw new Error(`truncated length-delimited field ${field}`);
      }
      value = buffer.subarray(pos, pos + size);
      pos += size;
    } else if (wireType === WIRE_TYPE_FIXED32) {
      if (pos + 4 > buffer.length) throw new Error(`truncated fixed32 field ${field}`);
      value = buffer.subarray(pos, pos + 4);
      pos += 4;
    } else {
      throw new Error(`unsupported protobuf wire type ${wireType}`);
    }
    fields.push({ field, wireType, value });
  }
  return fields;
}

export function getField(fields, field, wireType = undefined) {
  return fields.find(item => item.field === field && (wireType === undefined || item.wireType === wireType)) || null;
}

export function getAllFields(fields, field) {
  return fields.filter(item => item.field === field);
}

export function readStringField(fields, field, fallback = null) {
  const item = getField(fields, field, WIRE_TYPE_LENGTH_DELIMITED);
  return item ? item.value.toString('utf8') : fallback;
}

export function readMessageField(fields, field, fallback = null) {
  const item = getField(fields, field, WIRE_TYPE_LENGTH_DELIMITED);
  return item ? parseFields(item.value) : fallback;
}

export function encodeVarint(value) {
  let n = typeof value === 'bigint' ? value : BigInt(value);
  if (n < 0n) n &= 0xffffffffffffffffn;
  const bytes = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n) byte |= 0x80;
    bytes.push(byte);
  } while (n);
  return Buffer.from(bytes);
}

export function writeVarintField(field, value) {
  return Buffer.concat([encodeFieldTag(field, WIRE_TYPE_VARINT), encodeVarint(value)]);
}

export function writeMessageField(field, payload) {
  const body = Buffer.from(payload || []);
  return Buffer.concat([encodeFieldTag(field, WIRE_TYPE_LENGTH_DELIMITED), encodeVarint(body.length), body]);
}

export function writeStringField(field, value) {
  return writeMessageField(field, Buffer.from(String(value), 'utf8'));
}

export function writeBoolField(field, value) {
  return writeVarintField(field, value ? 1 : 0);
}

export function writeFixed32Field(field, value) {
  return Buffer.concat([encodeFieldTag(field, WIRE_TYPE_FIXED32), fixed32Payload(value)]);
}

export function writeFixed64Field(field, value) {
  return Buffer.concat([encodeFieldTag(field, WIRE_TYPE_FIXED64), fixed64Payload(value)]);
}

export function writeRepeatedField(field, values, writeField) {
  if (!Array.isArray(values) || values.length === 0) return Buffer.alloc(0);
  if (typeof writeField !== 'function') throw new Error('writeRepeatedField requires a field writer');
  return Buffer.concat(values.map(value => writeField(field, value)));
}

export function decodeVarint(buffer, offset = 0) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buffer.length && pos - offset < 10) {
    const byte = BigInt(buffer[pos++]);
    result |= (byte & 0x7fn) << shift;
    if ((byte & 0x80n) === 0n) {
      const asNumber = Number(result);
      return { value: Number.isSafeInteger(asNumber) ? asNumber : result, length: pos - offset };
    }
    shift += 7n;
  }
  throw new Error(`invalid protobuf varint at offset ${offset}`);
}

function encodeFieldTag(field, wireType) {
  if (!Number.isInteger(field) || field <= 0) throw new Error(`invalid protobuf field ${field}`);
  return encodeVarint((BigInt(field) << 3n) | BigInt(wireType));
}

function fixed32Payload(value) {
  const existing = fixedPayloadBuffer(value, 4);
  if (existing) return existing;
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new Error(`invalid fixed32 value ${value}`);
  }
  const body = Buffer.alloc(4);
  body.writeUInt32LE(value >>> 0, 0);
  return body;
}

function fixed64Payload(value) {
  const existing = fixedPayloadBuffer(value, 8);
  if (existing) return existing;
  const n = typeof value === 'bigint' ? value : BigInt(value);
  const body = Buffer.alloc(8);
  body.writeBigUInt64LE(BigInt.asUintN(64, n), 0);
  return body;
}

function fixedPayloadBuffer(value, expectedBytes) {
  if (!Buffer.isBuffer(value) && !ArrayBuffer.isView(value)) return null;
  const body = Buffer.from(value);
  if (body.length !== expectedBytes) {
    throw new Error(`invalid fixed payload length ${body.length}; expected ${expectedBytes}`);
  }
  return body;
}
