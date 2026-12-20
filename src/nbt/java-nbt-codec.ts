import { createError, ERROR_CODES, isAppError } from "../errors.js";

import { assertValidTypedNbtDocument, escapePointerToken, type TypedNbtDocument } from "./typed-json.js";
import type { NbtListElementType, NbtNode, NbtTagName } from "./types.js";

const TAG_ID_BY_NAME: Record<NbtTagName, number> = {
  end: 0,
  byte: 1,
  short: 2,
  int: 3,
  long: 4,
  float: 5,
  double: 6,
  byteArray: 7,
  string: 8,
  list: 9,
  compound: 10,
  intArray: 11,
  longArray: 12
};

const TAG_NAME_BY_ID: Record<number, NbtTagName> = Object.fromEntries(
  Object.entries(TAG_ID_BY_NAME).map(([name, id]) => [id, name as NbtTagName])
) as Record<number, NbtTagName>;

// Default repair guidance, mirroring the per-stage `nextAction` the size-limit path
// already sets. `toHints()` reads only `details.nextAction`, so without one these
// rejections reach the client with nothing actionable at all. A caller-supplied
// `nextAction` still wins: the spread comes last.
const PARSE_NEXT_ACTION =
  "The payload is not a well-formed Java NBT stream. Check that " +
  "nbtBase64 holds the whole file and that compression matches how it was written " +
  '(use compression "auto" to detect gzip).';
const ENCODE_NEXT_ACTION =
  "The typed document could not be written as Java NBT. Check the node named in error.fieldErrors and retry. " +
  "Decoding a real payload with nbt-to-json gives you a document this encoder accepts.";

function parseError(message: string, details?: Record<string, unknown>) {
  const path = typeof details?.jsonPointer === "string" ? details.jsonPointer : "nbtBase64";
  const issue = typeof details?.offset === "number"
    ? `${message} Check byte offset ${details.offset} in the uncompressed NBT stream.`
    : message;
  return createError({
    code: ERROR_CODES.NBT_PARSE_FAILED,
    message,
    details: { nextAction: PARSE_NEXT_ACTION, ...details, fieldErrors: [{ path, message: issue }] }
  });
}

function encodeError(message: string, details?: Record<string, unknown>) {
  const path = typeof details?.jsonPointer === "string" ? details.jsonPointer : "typedJson";
  return createError({
    code: ERROR_CODES.NBT_ENCODE_FAILED,
    message,
    details: { nextAction: ENCODE_NEXT_ACTION, ...details, fieldErrors: [{ path, message }] }
  });
}

function resolveTagName(tagId: number, pointer: string): NbtTagName {
  const tagName = TAG_NAME_BY_ID[tagId];
  if (!tagName) {
    throw parseError("Unknown NBT tag id.", { tagId, jsonPointer: pointer });
  }
  return tagName;
}

// Java NBT TAG_String uses MUTF-8 (Mojang's on-disk format matches the JVM
// `DataInput/OutputStream.{read,write}UTF` contract), which differs from UTF-8
// for two ranges: `U+0000` encodes as `C0 80`, and supplementary code points
// (`U+10000`+) encode as two 3-byte sequences for the UTF-16 surrogate pair
// (6 bytes total). All other characters share the UTF-8 byte sequence.
function mutf8ByteLength(value: string): number {
  let length = 0;
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (c === 0x0000) {
      length += 2;
    } else if (c <= 0x007f) {
      length += 1;
    } else if (c <= 0x07ff) {
      length += 2;
    } else {
      length += 3;
    }
  }
  return length;
}

function encodeMutf8(value: string, jsonPointer: string): Buffer {
  const byteLength = mutf8ByteLength(value);
  if (byteLength > 0xffff) {
    throw encodeError("NBT string length exceeds uint16.", { byteLength, jsonPointer });
  }
  const buffer = Buffer.allocUnsafe(byteLength);
  let offset = 0;
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (c === 0x0000) {
      buffer[offset++] = 0xc0;
      buffer[offset++] = 0x80;
    } else if (c <= 0x007f) {
      buffer[offset++] = c;
    } else if (c <= 0x07ff) {
      buffer[offset++] = 0xc0 | (c >> 6);
      buffer[offset++] = 0x80 | (c & 0x3f);
    } else {
      buffer[offset++] = 0xe0 | (c >> 12);
      buffer[offset++] = 0x80 | ((c >> 6) & 0x3f);
      buffer[offset++] = 0x80 | (c & 0x3f);
    }
  }
  return buffer;
}

function decodeMutf8(buffer: Buffer, start: number, end: number, validateOnly: boolean): string {
  const codeUnits: number[] | undefined = validateOnly ? undefined : [];
  let i = start;
  while (i < end) {
    const b0 = buffer[i++]!;
    if ((b0 & 0x80) === 0) {
      codeUnits?.push(b0);
    } else if ((b0 & 0xe0) === 0xc0) {
      if (i >= end) {
        throw parseError("Truncated MUTF-8 2-byte sequence.", { offset: i - 1 });
      }
      const b1 = buffer[i++]!;
      if ((b1 & 0xc0) !== 0x80) {
        throw parseError("Invalid MUTF-8 continuation byte.", { byte: b1, offset: i - 1 });
      }
      codeUnits?.push(((b0 & 0x1f) << 6) | (b1 & 0x3f));
    } else if ((b0 & 0xf0) === 0xe0) {
      if (i + 1 >= end) {
        throw parseError("Truncated MUTF-8 3-byte sequence.", { offset: i - 1 });
      }
      const b1 = buffer[i++]!;
      const b2 = buffer[i++]!;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) {
        throw parseError("Invalid MUTF-8 continuation byte.", { offset: (b1 & 0xc0) !== 0x80 ? i - 2 : i - 1 });
      }
      codeUnits?.push(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
    } else {
      throw parseError("Invalid MUTF-8 lead byte.", { byte: b0, offset: i - 1 });
    }
  }
  // NBT TAG_String is bounded by uint16 length so codeUnits.length <= 65535,
  // safely within String.fromCharCode's argument cap.
  return codeUnits ? String.fromCharCode(...codeUnits) : "";
}

type DecodeBudget = { maxBytes: number; exceeded: () => never };

const FIXED_WIDTH: Partial<Record<NbtTagName, number>> = {
  byte: 1, short: 2, int: 4, long: 8, float: 4, double: 8
};

// The shortest typed node is {"type":"int","value":0}. Container headers
// alone also cost at least this much, excluding all their children.
const MIN_NODE_BYTES = 24;

class NbtReader {
  offset = 0;
  private discarded?: Uint8Array;

  constructor(private readonly buffer: Buffer) {}

  // A bit per input byte, allocated only on a duplicate key. Even millions
  // of replacements need at most one eighth of the input size in storage.
  markDiscarded(start: number): void {
    this.discarded ??= new Uint8Array(Math.ceil(this.buffer.length / 8));
    this.discarded[Math.floor(start / 8)] |= 1 << (start & 7);
  }

  isDiscarded(start: number): boolean {
    return !!this.discarded && (this.discarded[Math.floor(start / 8)] & (1 << (start & 7))) !== 0;
  }

  // Fixed-width numeric payloads have no invalid bit patterns. Check their
  // extent and continue parsing so malformed streams still fail as such.
  skipNumeric(bytes: number, minimum: number): number {
    this.ensure(bytes);
    this.offset += bytes;
    return minimum;
  }

  private ensure(length: number): void {
    if (this.offset + length > this.buffer.length) {
      throw parseError("Unexpected end of NBT payload.", {
        offset: this.offset,
        requiredBytes: length,
        remainingBytes: this.buffer.length - this.offset
      });
    }
  }

  readUInt8(): number {
    this.ensure(1);
    const value = this.buffer.readUInt8(this.offset);
    this.offset += 1;
    return value;
  }

  readInt8(): number {
    this.ensure(1);
    const value = this.buffer.readInt8(this.offset);
    this.offset += 1;
    return value;
  }

  readUInt16(): number {
    this.ensure(2);
    const value = this.buffer.readUInt16BE(this.offset);
    this.offset += 2;
    return value;
  }

  readInt16(): number {
    this.ensure(2);
    const value = this.buffer.readInt16BE(this.offset);
    this.offset += 2;
    return value;
  }

  readInt32(): number {
    this.ensure(4);
    const value = this.buffer.readInt32BE(this.offset);
    this.offset += 4;
    return value;
  }

  readFloat32(): number {
    this.ensure(4);
    const value = this.buffer.readFloatBE(this.offset);
    this.offset += 4;
    return value;
  }

  readFloat64(): number {
    this.ensure(8);
    const value = this.buffer.readDoubleBE(this.offset);
    this.offset += 8;
    return value;
  }

  readInt64(): bigint {
    this.ensure(8);
    const value = this.buffer.readBigInt64BE(this.offset);
    this.offset += 8;
    return value;
  }

  readString(validateOnly = false): string {
    const byteLength = this.readUInt16();
    this.ensure(byteLength);
    const value = decodeMutf8(this.buffer, this.offset, this.offset + byteLength, validateOnly);
    this.offset += byteLength;
    return value;
  }

  remainingBytes(): number {
    return this.buffer.length - this.offset;
  }
}

class NbtWriter {
  private readonly chunks: Buffer[] = [];

  writeUInt8(value: number): void {
    const chunk = Buffer.allocUnsafe(1);
    chunk.writeUInt8(value, 0);
    this.chunks.push(chunk);
  }

  writeInt8(value: number): void {
    const chunk = Buffer.allocUnsafe(1);
    chunk.writeInt8(value, 0);
    this.chunks.push(chunk);
  }

  writeUInt16(value: number): void {
    const chunk = Buffer.allocUnsafe(2);
    chunk.writeUInt16BE(value, 0);
    this.chunks.push(chunk);
  }

  writeInt16(value: number): void {
    const chunk = Buffer.allocUnsafe(2);
    chunk.writeInt16BE(value, 0);
    this.chunks.push(chunk);
  }

  writeInt32(value: number): void {
    const chunk = Buffer.allocUnsafe(4);
    chunk.writeInt32BE(value, 0);
    this.chunks.push(chunk);
  }

  writeFloat32(value: number | "NaN" | "Infinity" | "-Infinity"): void {
    const chunk = Buffer.allocUnsafe(4);
    chunk.writeFloatBE(Number(value), 0);
    this.chunks.push(chunk);
  }

  writeFloat64(value: number | "NaN" | "Infinity" | "-Infinity"): void {
    const chunk = Buffer.allocUnsafe(8);
    chunk.writeDoubleBE(Number(value), 0);
    this.chunks.push(chunk);
  }

  writeInt64(value: bigint): void {
    const chunk = Buffer.allocUnsafe(8);
    chunk.writeBigInt64BE(value, 0);
    this.chunks.push(chunk);
  }

  writeInt8Array(values: readonly number[]): void {
    const chunk = Buffer.allocUnsafe(values.length);
    for (let i = 0; i < values.length; i += 1) {
      chunk.writeInt8(values[i], i);
    }
    this.chunks.push(chunk);
  }

  writeInt32Array(values: readonly number[]): void {
    const chunk = Buffer.allocUnsafe(values.length * 4);
    for (let i = 0; i < values.length; i += 1) {
      chunk.writeInt32BE(values[i], i * 4);
    }
    this.chunks.push(chunk);
  }

  writeInt64Array(values: readonly bigint[]): void {
    const chunk = Buffer.allocUnsafe(values.length * 8);
    for (let i = 0; i < values.length; i += 1) {
      chunk.writeBigInt64BE(values[i], i * 8);
    }
    this.chunks.push(chunk);
  }

  writeString(value: string, jsonPointer: string): void {
    const encoded = encodeMutf8(value, jsonPointer);
    this.writeUInt16(encoded.length);
    this.chunks.push(encoded);
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

// In the size pass each subtree returns a conservative JSON byte count.
function readPayload(reader: NbtReader, tagId: number, pointer: string, measureOnly: boolean): NbtNode | number {
  const tagName = resolveTagName(tagId, pointer);

  if (measureOnly) {
    const width = FIXED_WIDTH[tagName];
    if (width) return reader.skipNumeric(width, MIN_NODE_BYTES);
  }

  switch (tagName) {
    case "byte":
      return { type: "byte", value: reader.readInt8() };
    case "short":
      return { type: "short", value: reader.readInt16() };
    case "int":
      return { type: "int", value: reader.readInt32() };
    case "long":
      return { type: "long", value: reader.readInt64().toString() };
    case "float": {
      const value = reader.readFloat32();
      return { type: "float", value: Number.isFinite(value) ? value : Number.isNaN(value) ? "NaN" : value > 0 ? "Infinity" : "-Infinity" };
    }
    case "double": {
      const value = reader.readFloat64();
      return { type: "double", value: Number.isFinite(value) ? value : Number.isNaN(value) ? "NaN" : value > 0 ? "Infinity" : "-Infinity" };
    }
    case "byteArray": {
      const length = reader.readInt32();
      if (length < 0) {
        throw parseError("NBT byte array length cannot be negative.", {
          length,
          jsonPointer: pointer
        });
      }
      // A digit and separator per element, plus quotes around longs.
      if (measureOnly) return reader.skipNumeric(length, MIN_NODE_BYTES + length * 2);
      const value: number[] = [];
      for (let i = 0; i < length; i += 1) {
        value.push(reader.readInt8());
      }
      return { type: "byteArray", value };
    }
    case "string": {
      const value = reader.readString(measureOnly);
      return measureOnly ? MIN_NODE_BYTES : { type: "string", value };
    }
    case "list": {
      const elementTagId = reader.readUInt8();
      const elementType = resolveTagName(elementTagId, `${pointer}/elementType`) as NbtListElementType;
      const length = reader.readInt32();
      if (length < 0) {
        throw parseError("NBT list length cannot be negative.", {
          length,
          jsonPointer: pointer
        });
      }
      if (elementType === "end" && length > 0) {
        throw parseError("NBT list with elementType end must be empty.", {
          length,
          jsonPointer: pointer
        });
      }
      const width = FIXED_WIDTH[elementType];
      if (measureOnly && width) {
        return reader.skipNumeric(length * width, MIN_NODE_BYTES * (1 + length));
      }
      let minimum = MIN_NODE_BYTES;
      const value: NbtNode[] = [];
      for (let i = 0; i < length; i += 1) {
        const child = readPayload(reader, elementTagId, `${pointer}/value/${i}`, measureOnly);
        if (typeof child === "number") minimum += child;
        else value.push(child);
      }
      if (measureOnly) return minimum;
      return {
        type: "list",
        elementType,
        value
      };
    }
    case "compound": {
      const value: Record<string, NbtNode> = {};
      // Compound keys can repeat. Only the last subtree contributes to JSON.
      let sizes: Map<string, { start: number; bytes: number }> | undefined;
      let minimum = MIN_NODE_BYTES;
      while (true) {
        const childType = reader.readUInt8();
        if (childType === TAG_ID_BY_NAME.end) {
          break;
        }
        const childName = reader.readString();
        const start = reader.offset;
        const child = readPayload(reader, childType, `${pointer}/value/${escapePointerToken(childName)}`, measureOnly || reader.isDiscarded(start));
        if (measureOnly && typeof child === "number") {
          sizes ??= new Map();
          const previous = sizes.get(childName);
          if (previous) reader.markDiscarded(previous.start);
          minimum += child - (previous?.bytes ?? 0);
          sizes.set(childName, { start, bytes: child });
          continue;
        }
        // Reserve the original key position even when a later value replaces it.
        Object.defineProperty(value, childName, {
          value: typeof child === "number" ? undefined : child,
          enumerable: true,
          writable: true,
          configurable: true
        });
      }
      return measureOnly ? minimum : { type: "compound", value };
    }
    case "intArray": {
      const length = reader.readInt32();
      if (length < 0) {
        throw parseError("NBT int array length cannot be negative.", {
          length,
          jsonPointer: pointer
        });
      }
      if (measureOnly) return reader.skipNumeric(length * 4, MIN_NODE_BYTES + length * 2);
      const value: number[] = [];
      for (let i = 0; i < length; i += 1) {
        value.push(reader.readInt32());
      }
      return { type: "intArray", value };
    }
    case "longArray": {
      const length = reader.readInt32();
      if (length < 0) {
        throw parseError("NBT long array length cannot be negative.", {
          length,
          jsonPointer: pointer
        });
      }
      if (measureOnly) return reader.skipNumeric(length * 8, MIN_NODE_BYTES + length * 4);
      const value: string[] = [];
      for (let i = 0; i < length; i += 1) {
        value.push(reader.readInt64().toString());
      }
      return { type: "longArray", value };
    }
    case "end":
      throw parseError("TAG_End is only valid as a compound terminator.", {
        jsonPointer: pointer
      });
    default:
      throw parseError("Unsupported NBT tag encountered.", {
        jsonPointer: pointer,
        tagName
      });
  }
}

function writePayload(writer: NbtWriter, node: NbtNode, pointer: string): void {
  switch (node.type) {
    case "byte":
      writer.writeInt8(node.value);
      return;
    case "short":
      writer.writeInt16(node.value);
      return;
    case "int":
      writer.writeInt32(node.value);
      return;
    case "long":
      writer.writeInt64(BigInt(node.value));
      return;
    case "float":
      writer.writeFloat32(node.value);
      return;
    case "double":
      writer.writeFloat64(node.value);
      return;
    case "byteArray":
      writer.writeInt32(node.value.length);
      writer.writeInt8Array(node.value);
      return;
    case "string":
      writer.writeString(node.value, `${pointer}/value`);
      return;
    case "list":
      writer.writeUInt8(TAG_ID_BY_NAME[node.elementType]);
      writer.writeInt32(node.value.length);
      for (let i = 0; i < node.value.length; i += 1) {
        writePayload(writer, node.value[i], `${pointer}/value/${i}`);
      }
      return;
    case "compound":
      for (const [name, child] of Object.entries(node.value)) {
        writer.writeUInt8(TAG_ID_BY_NAME[child.type]);
        // Report the container for an oversized key, without echoing that key.
        writer.writeString(name, `${pointer}/value`);
        writePayload(writer, child, `${pointer}/value/${escapePointerToken(name)}`);
      }
      writer.writeUInt8(TAG_ID_BY_NAME.end);
      return;
    case "intArray":
      writer.writeInt32(node.value.length);
      writer.writeInt32Array(node.value);
      return;
    case "longArray":
      writer.writeInt32(node.value.length);
      writer.writeInt64Array(node.value.map((value) => BigInt(value)));
      return;
    default:
      throw encodeError("Unsupported typed NBT node for encoding.", {
        jsonPointer: pointer,
        nodeType: (node as { type?: unknown }).type
      });
  }
}

export function decodeJavaNbt(buffer: Buffer, budget?: DecodeBudget): TypedNbtDocument {
  try {
    const reader = new NbtReader(buffer);
    const rootTagId = reader.readUInt8();
    if (rootTagId === TAG_ID_BY_NAME.end) {
      throw parseError("Root NBT tag cannot be TAG_End.", { offset: 0 });
    }

    const rootName = reader.readString();
    const start = reader.offset;
    const parse = (measure: boolean) => {
      reader.offset = start;
      const value = readPayload(reader, rootTagId, "/root", measure);
      if (reader.remainingBytes() > 0) {
        throw parseError("Trailing bytes remain after decoding NBT payload.", {
          trailingBytes: reader.remainingBytes(), offset: reader.offset
        });
      }
      return value;
    };

    // Even a list of empty compounds consumes at least a byte per node.
    // Avoid a second pass when the lower bound cannot exceed the budget.
    if (budget && buffer.length * MIN_NODE_BYTES > budget.maxBytes) {
      const minimum = parse(true);
      if (typeof minimum === "number" && minimum > budget.maxBytes) budget.exceeded();
    }
    const document = { rootName, root: parse(false) };
    assertValidTypedNbtDocument(document);
    return document;
  } catch (error) {
    if (isAppError(error)) {
      if (
        error.code === ERROR_CODES.LIMIT_EXCEEDED ||
        error.code === ERROR_CODES.NBT_PARSE_FAILED ||
        error.code === ERROR_CODES.NBT_INVALID_TYPED_JSON
      ) {
        throw error;
      }
    }
    throw parseError("Failed to decode Java NBT payload.");
  }
}

export function encodeJavaNbt(document: TypedNbtDocument): Buffer {
  assertValidTypedNbtDocument(document);
  try {
    const writer = new NbtWriter();
    writer.writeUInt8(TAG_ID_BY_NAME[document.root.type]);
    writer.writeString(document.rootName, "/rootName");
    writePayload(writer, document.root, "/root");
    return writer.toBuffer();
  } catch (error) {
    if (isAppError(error)) {
      if (error.code === ERROR_CODES.NBT_INVALID_TYPED_JSON || error.code === ERROR_CODES.NBT_ENCODE_FAILED) {
        throw error;
      }
    }
    throw encodeError("Failed to encode Java NBT payload.");
  }
}
