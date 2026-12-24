import { createError, ERROR_CODES } from "../errors.js";

import type {
  NbtListElementType,
  NbtNode,
  NbtNodeType,
  TypedNbtDocument,
  TypedNbtValidationIssue
} from "./types.js";

export const NODE_TYPES: readonly NbtNodeType[] = [
  "byte",
  "short",
  "int",
  "long",
  "float",
  "double",
  "byteArray",
  "string",
  "list",
  "compound",
  "intArray",
  "longArray"
];

const LIST_ELEMENT_TYPES: NbtListElementType[] = ["end", ...NODE_TYPES];

const NODE_TYPE_SET = new Set<string>(NODE_TYPES);
const LIST_ELEMENT_TYPE_SET = new Set<string>(LIST_ELEMENT_TYPES);

const NON_FINITE_FLOAT_SENTINELS = new Set<string>(["NaN", "Infinity", "-Infinity"]);

const INT64_MIN = -9223372036854775808n;
const INT64_MAX = 9223372036854775807n;

type ValidationResult =
  | { ok: true }
  | { ok: false; issue: TypedNbtValidationIssue };

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !ArrayBuffer.isView(value)
  );
}

function describeType(value: unknown): string {
  if (Array.isArray(value)) {
    return "array";
  }
  if (value === null) {
    return "null";
  }
  return typeof value;
}

function fail(
  jsonPointer: string,
  expectedType: string,
  actualValue: unknown
): ValidationResult {
  return {
    ok: false,
    issue: {
      jsonPointer,
      expectedType,
      actualType: describeType(actualValue)
    }
  };
}

export function escapePointerToken(token: string): string {
  return token.replace(/~/g, "~0").replace(/\//g, "~1");
}

export function isNbtNodeType(value: unknown): value is NbtNodeType {
  return typeof value === "string" && NODE_TYPE_SET.has(value);
}

function validateIntegerInRange(
  value: unknown,
  min: number,
  max: number,
  pointer: string,
  expectedType: string
): ValidationResult {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    return fail(pointer, expectedType, value);
  }
  return { ok: true };
}

function validateLongString(value: unknown, pointer: string): ValidationResult {
  if (typeof value !== "string") {
    return fail(pointer, "int64-decimal-string", value);
  }
  if (!/^-?(0|[1-9][0-9]*)$/.test(value)) {
    return fail(pointer, "int64-decimal-string", value);
  }

  let parsed: bigint;
  try {
    parsed = BigInt(value);
  } catch {
    return fail(pointer, "int64-decimal-string", value);
  }

  if (parsed < INT64_MIN || parsed > INT64_MAX) {
    return fail(pointer, "int64-decimal-string", value);
  }

  return { ok: true };
}

type ArrayType = "byteArray" | "intArray" | "longArray";

function validateArrayEntry(type: ArrayType, value: unknown, pointer: string): ValidationResult {
  if (type === "longArray") return validateLongString(value, pointer);
  return type === "byteArray"
    ? validateIntegerInRange(value, -128, 127, pointer, "int8")
    : validateIntegerInRange(value, -2147483648, 2147483647, pointer, "int32");
}

function validateArray(type: ArrayType, value: unknown, pointer: string): ValidationResult {
  if (!Array.isArray(value)) {
    const expected = type === "longArray" ? "int64-decimal-string-array" : type === "byteArray" ? "int8-array" : "int32-array";
    return fail(pointer, expected, value);
  }
  for (let i = 0; i < value.length; i += 1) {
    const result = validateArrayEntry(type, value[i], `${pointer}/${i}`);
    if (!result.ok) return result;
  }
  return { ok: true };
}

/** Only an inserted or replaced entry can invalidate a previously valid payload. */
export function validateTypedNbtEntry(node: NbtNode, payloadPointer: string, key: string): ValidationResult {
  if (node.type === "compound") {
    return validateNode(node.value[key], `${payloadPointer}/${escapePointerToken(key)}`);
  }
  if (node.type === "list" && node.elementType === "end") {
    return fail(payloadPointer, "empty-array-for-end-list", node.value);
  }
  if (node.type === "list" || node.type === "byteArray" || node.type === "intArray" || node.type === "longArray") {
    const index = key === "-" ? node.value.length - 1 : Number(key);
    const pointer = `${payloadPointer}/${index}`;
    return node.type === "list"
      ? validateTypedNbtNode(node.value[index], pointer, node.elementType)
      : validateArrayEntry(node.type, node.value[index], pointer);
  }
  return fail(payloadPointer, "container", node.value);
}

function validateNode(value: unknown, pointer: string): ValidationResult {
  if (!isRecord(value)) {
    return fail(pointer, "nbt-node", value);
  }

  if (!("type" in value)) {
    return fail(`${pointer}/type`, "nbt-node-type", undefined);
  }

  const nodeType = value.type;
  if (!isNbtNodeType(nodeType)) {
    return fail(`${pointer}/type`, "nbt-node-type", nodeType);
  }

  const node = value as Record<string, unknown>;

  switch (nodeType) {
    case "byte":
      return validateIntegerInRange(node.value, -128, 127, `${pointer}/value`, "int8");
    case "short":
      return validateIntegerInRange(node.value, -32768, 32767, `${pointer}/value`, "int16");
    case "int":
      return validateIntegerInRange(
        node.value,
        -2147483648,
        2147483647,
        `${pointer}/value`,
        "int32"
      );
    case "long":
      return validateLongString(node.value, `${pointer}/value`);
    case "float":
    case "double":
      if (typeof node.value === "string") {
        if (!NON_FINITE_FLOAT_SENTINELS.has(node.value)) {
          return fail(`${pointer}/value`, "number-or-non-finite-sentinel", node.value);
        }
        return { ok: true };
      }
      if (typeof node.value !== "number" || !Number.isFinite(node.value)) {
        // A raw non-finite number (NaN/Infinity) must use the sentinel-string form —
        // it cannot survive JSON serialization (JSON.stringify turns it into null),
        // so accepting it here would let a silently-corrupted document through.
        return fail(`${pointer}/value`, "number-or-non-finite-sentinel", node.value);
      }
      return { ok: true };
    case "string":
      if (typeof node.value !== "string") {
        return fail(`${pointer}/value`, "string", node.value);
      }
      return { ok: true };
    case "byteArray":
    case "intArray":
    case "longArray":
      return validateArray(nodeType, node.value, `${pointer}/value`);
    case "list": {
      const elementType = node.elementType;
      if (typeof elementType !== "string" || !LIST_ELEMENT_TYPE_SET.has(elementType)) {
        return fail(`${pointer}/elementType`, "nbt-list-element-type", elementType);
      }

      const listValue = node.value;
      if (!Array.isArray(listValue)) {
        return fail(`${pointer}/value`, "nbt-node-array", listValue);
      }

      if (elementType === "end" && listValue.length > 0) {
        return fail(`${pointer}/value`, "empty-array-for-end-list", listValue);
      }

      for (let i = 0; i < listValue.length; i += 1) {
        const childPointer = `${pointer}/value/${i}`;
        const childValidation = validateTypedNbtNode(listValue[i], childPointer, elementType as NbtListElementType);
        if (!childValidation.ok) {
          return childValidation;
        }
      }
      return { ok: true };
    }
    case "compound": {
      const compoundValue = node.value;
      if (!isRecord(compoundValue)) {
        return fail(`${pointer}/value`, "object", compoundValue);
      }

      for (const [key, childValue] of Object.entries(compoundValue)) {
        const childPointer = `${pointer}/value/${escapePointerToken(key)}`;
        const childValidation = validateNode(childValue, childPointer);
        if (!childValidation.ok) {
          return childValidation;
        }
      }
      return { ok: true };
    }
    default:
      return fail(`${pointer}/type`, "nbt-node-type", nodeType);
  }
}

export function validateTypedNbtNode(value: unknown, pointer: string, elementType?: NbtListElementType): ValidationResult {
  // A list fixes the type of its elements, so a wrong type matters before the payload does.
  if (elementType !== undefined && isRecord(value) && isNbtNodeType(value.type) && value.type !== elementType) {
    return {
      ok: false,
      issue: { jsonPointer: `${pointer}/type`, expectedType: elementType, actualType: value.type }
    };
  }
  return validateNode(value, pointer);
}

export function validateTypedNbtDocument(value: unknown): ValidationResult {
  if (!isRecord(value)) {
    return fail("", "typed-nbt-document", value);
  }

  if (typeof value.rootName !== "string") {
    return fail("/rootName", "string", value.rootName);
  }

  if (!("root" in value)) {
    return fail("/root", "nbt-node", undefined);
  }

  return validateNode(value.root, "/root");
}

/**
 * Prose form of the document contract. The `typedJson` argument is advertised on the
 * wire as an empty JSON Schema (`{}`) and those bytes are frozen for legacy parity, so
 * the rejection is the only place a caller can be told what the document must look
 * like. Kept in sync with `docs/tool-reference.md` -> "Typed NBT document shape".
 */
const TYPED_NBT_DOCUMENT_SHAPE =
  'A typed NBT document is {"rootName": <string>, "root": <node>}, where every node is ' +
  '{"type": "byte|short|int|long|float|double|byteArray|string|list|compound|intArray|longArray", "value": ...}; ' +
  'a "list" node also carries "elementType", and "long"/"longArray" values are decimal strings.';

export function assertValidTypedNbtDocument(value: unknown): asserts value is TypedNbtDocument {
  const validation = validateTypedNbtDocument(value);
  if (!validation.ok) {
    const { jsonPointer, expectedType, actualType } = validation.issue;
    // A root-level failure has an empty JSON pointer, which is useless as a field path;
    // fall back to the argument name so the caller has something to act on.
    const fieldPath = jsonPointer || "typedJson";
    throw createError({
      code: ERROR_CODES.NBT_INVALID_TYPED_JSON,
      message: "Invalid typed NBT JSON document.",
      details: {
        // The raw issue triple stays in place: existing readers index it directly.
        ...validation.issue,
        fieldErrors: [
          {
            path: fieldPath,
            message: `expected ${expectedType}, received ${actualType}`,
            code: "nbt_invalid_node"
          }
        ],
        nextAction:
          `Correct ${fieldPath}: expected ${expectedType}, received ${actualType}. ` +
          TYPED_NBT_DOCUMENT_SHAPE
      }
    });
  }
}

export type { TypedNbtDocument } from "./types.js";
