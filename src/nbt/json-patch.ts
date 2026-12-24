import { isDeepStrictEqual } from "node:util";

import { createError, ERROR_CODES } from "../errors.js";

import {
  assertValidTypedNbtDocument,
  escapePointerToken,
  isNbtNodeType,
  NODE_TYPES,
  validateTypedNbtDocument,
  validateTypedNbtEntry,
  validateTypedNbtNode,
  type TypedNbtDocument
} from "./typed-json.js";
import type {
  ApplyJsonPatchResult,
  JsonPatchOperation,
  NbtListElementType,
  NbtNode,
  TypedNbtValidationIssue
} from "./types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !ArrayBuffer.isView(value)
  );
}

// Default repair guidance, mirroring the per-stage `nextAction` the NBT size-limit path
// already sets. `toHints()` reads only `details.nextAction`, so without one these
// rejections reach the client with nothing actionable. A caller-supplied `nextAction`
// still wins: the spread comes last.
const INVALID_PATCH_NEXT_ACTION =
  'The patch must be an RFC6902 array of {"op": "add"|"remove"|"replace"|"test", "path": ' +
  '"/json/pointer", "value": <typed-nbt-node>} objects. Paths address the typed document ' +
  '(for example "/root/value/<key>"), and an added or replaced value is a typed node, not a bare scalar.';
const UNSUPPORTED_FEATURE_NEXT_ACTION =
  "This operation is not expressible in Java NBT. Rewrite it in terms the format supports " +
  "(homogeneous lists, typed compound entries, decimal-string longs) and retry.";
const PATCH_CONFLICT_NEXT_ACTION =
  "The document did not hold what the patch expected at that path. Re-read the current " +
  "document with nbt-to-json and rebuild the patch against it.";

function invalidPatch(message: string, details?: Record<string, unknown>): never {
  throw createError({
    code: ERROR_CODES.JSON_PATCH_INVALID,
    message,
    details: {
      nextAction: INVALID_PATCH_NEXT_ACTION,
      ...details,
      fieldErrors: [{ path: typeof details?.opIndex === "number" ? `patch.${details.opIndex}` : "patch", message }]
    }
  });
}

function unsupportedFeature(message: string, details?: Record<string, unknown>): never {
  throw createError({
    code: ERROR_CODES.NBT_UNSUPPORTED_FEATURE,
    message,
    details: { nextAction: UNSUPPORTED_FEATURE_NEXT_ACTION, ...details }
  });
}

function patchConflict(
  message: string,
  details: { opIndex: number; jsonPointer: string; [key: string]: unknown },
  fieldMessage = message
): never {
  throw createError({
    code: ERROR_CODES.JSON_PATCH_CONFLICT,
    message,
    details: {
      nextAction: PATCH_CONFLICT_NEXT_ACTION,
      ...details,
      fieldErrors: [{ path: details.jsonPointer || "typedJson", message: `patch[${details.opIndex}] failed. ${fieldMessage}` }]
    }
  });
}

function parsePatchOperations(patch: unknown): JsonPatchOperation[] {
  if (!Array.isArray(patch)) {
    invalidPatch("JSON Patch must be an array.");
  }

  const normalized: JsonPatchOperation[] = [];

  for (let i = 0; i < patch.length; i += 1) {
    const rawOperation = patch[i];
    if (!isRecord(rawOperation)) {
      invalidPatch("JSON Patch operation must be an object.", { opIndex: i });
    }
    if (typeof rawOperation.op !== "string") {
      invalidPatch('JSON Patch operation requires string field "op".', { opIndex: i });
    }
    if (typeof rawOperation.path !== "string") {
      invalidPatch('JSON Patch operation requires string field "path".', { opIndex: i });
    }

    if (rawOperation.op === "move" || rawOperation.op === "copy") {
      unsupportedFeature(`JSON Patch operation "${rawOperation.op}" is not supported in v1.`, {
        opIndex: i,
        op: rawOperation.op
      });
    }

    if (
      rawOperation.op !== "add" &&
      rawOperation.op !== "remove" &&
      rawOperation.op !== "replace" &&
      rawOperation.op !== "test"
    ) {
      invalidPatch(`Unsupported JSON Patch operation "${rawOperation.op}".`, {
        opIndex: i,
        op: rawOperation.op
      });
    }

    if (
      (rawOperation.op === "add" ||
        rawOperation.op === "replace" ||
        rawOperation.op === "test") &&
      !("value" in rawOperation)
    ) {
      invalidPatch(`JSON Patch operation "${rawOperation.op}" requires "value".`, {
        opIndex: i
      });
    }

    normalized.push({
      op: rawOperation.op,
      path: rawOperation.path,
      from: typeof rawOperation.from === "string" ? rawOperation.from : undefined,
      value: rawOperation.value
    });
  }

  return normalized;
}

function decodePointerToken(path: string, token: string, opIndex: number): string {
  if (/~(?:[^01]|$)/.test(token)) {
    invalidPatch("Invalid JSON Pointer escape sequence.", {
      opIndex,
      path
    });
  }
  return token.replace(/~1/g, "/").replace(/~0/g, "~");
}

function parsePointer(path: string, opIndex: number): string[] {
  if (path === "") {
    return [];
  }
  if (!path.startsWith("/")) {
    invalidPatch('JSON Pointer path must be empty or start with "/".', {
      opIndex,
      path
    });
  }

  return path
    .split("/")
    .slice(1)
    .map((token) => decodePointerToken(path, token, opIndex));
}

function hasOwn(target: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

function parseArrayIndex(
  token: string,
  length: number,
  options: { allowAppend: boolean; opIndex: number; path: string }
): number {
  if (token === "-") {
    if (options.allowAppend) {
      return length;
    }
    patchConflict('"-" is only allowed for add on arrays.', {
      opIndex: options.opIndex,
      jsonPointer: options.path
    });
  }

  if (!/^(0|[1-9][0-9]*)$/.test(token)) {
    patchConflict("Invalid array index in JSON Pointer.", {
      opIndex: options.opIndex,
      jsonPointer: options.path
    });
  }

  const index = Number.parseInt(token, 10);
  if (options.allowAppend) {
    if (index > length) {
      patchConflict("Array add index is out of bounds.", {
        opIndex: options.opIndex,
        jsonPointer: options.path
      });
    }
  } else if (index >= length) {
    patchConflict("Array index is out of bounds.", {
      opIndex: options.opIndex,
      jsonPointer: options.path
    });
  }

  return index;
}

type NodeContext = { node: NbtNode; pointer: string; elementType?: NbtListElementType };
type TypedSubtree = NodeContext | { root: unknown } | { payloadOf: NbtNode; pointer: string; key: string };

function resolveParent(
  root: unknown,
  tokens: string[],
  opIndex: number,
  path: string
): { parent: unknown; key: string; subtree: TypedSubtree } {
  if (tokens.length === 0) {
    patchConflict("Operation path does not reference a child location.", {
      opIndex,
      jsonPointer: path
    });
  }

  let cursor: unknown = root;
  let enclosingNode: NodeContext | undefined;
  let payloadOf: NbtNode | undefined;
  let pointer = "";
  for (let i = 0; i < tokens.length - 1; i += 1) {
    const token = tokens[i];
    pointer += `/${escapePointerToken(token)}`;

    let next: unknown;
    if (Array.isArray(cursor)) {
      const index = parseArrayIndex(token, cursor.length, {
        allowAppend: false,
        opIndex,
        path: pointer
      });
      next = cursor[index];
    } else {
      if (!isRecord(cursor)) {
        patchConflict("JSON Pointer traversed into a non-container value.", {
          opIndex,
          jsonPointer: pointer
        });
      }
      if (!hasOwn(cursor, token)) {
        patchConflict("JSON Pointer path does not exist.", {
          opIndex,
          jsonPointer: pointer
        });
      }
      next = cursor[token];
    }

    // The input to each operation is valid. Its root and the entries of list
    // and compound payloads are nodes, even when a compound entry is named
    // "type". Extra metadata fields can contain arbitrary JSON.
    if ((i === 0 && token === "root") || payloadOf?.type === "compound" || payloadOf?.type === "list") {
      enclosingNode = {
        node: next as NbtNode,
        pointer,
        elementType: payloadOf?.type === "list" ? payloadOf.elementType : undefined
      };
    }
    const node = enclosingNode?.node;
    payloadOf = token === "value" && node === cursor ? node : undefined;
    cursor = next;
  }

  const key = tokens[tokens.length - 1];
  const subtree = payloadOf ? { payloadOf, pointer, key } : enclosingNode ?? { root };
  return { parent: cursor, key, subtree };
}

function readValueAtPath(root: unknown, tokens: string[], opIndex: number): unknown {
  if (tokens.length === 0) {
    return root;
  }

  let cursor: unknown = root;
  let pointer = "";
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    pointer += `/${escapePointerToken(token)}`;

    if (Array.isArray(cursor)) {
      const index = parseArrayIndex(token, cursor.length, {
        allowAppend: false,
        opIndex,
        path: pointer
      });
      cursor = cursor[index];
      continue;
    }

    if (!isRecord(cursor)) {
      patchConflict("JSON Pointer traversed into a non-container value.", {
        opIndex,
        jsonPointer: pointer
      });
    }

    if (!hasOwn(cursor, token)) {
      patchConflict("JSON Pointer path does not exist.", {
        opIndex,
        jsonPointer: pointer
      });
    }

    cursor = cursor[token];
  }

  return cursor;
}

function payloadExample(subtree: TypedSubtree, operation: JsonPatchOperation, jsonPointer: string): string {
  const direct = "node" in subtree && operation.path === `${subtree.pointer}/value`;
  const pointer = direct ? subtree.pointer : operation.path;
  const node = direct ? subtree.node : operation.value;
  if (jsonPointer !== `${pointer}/value` || !isRecord(node) || !isNbtNodeType(node.type)) return "";
  const { type } = node;
  let value: unknown = 20;
  if (type === "string" || type === "long") value = "20";
  if (type === "compound") value = {};
  if (type === "list" || type === "byteArray" || type === "intArray" || type === "longArray") value = [];
  const example = type === "list" ? { type, elementType: node.elementType, value } : { type, value };
  const wholeNode = `${JSON.stringify(example)} at ${pointer}.`;
  return direct
    ? ` Use the bare payload, for example ${JSON.stringify(value)} at ${jsonPointer}, or replace the whole typed node with ${wholeNode}`
    : ` Supply a whole typed node, for example ${wholeNode}`;
}

const PAYLOAD_TYPES: Record<string, string> = {
  int8: "an integer from -128 to 127",
  int16: "an integer from -32768 to 32767",
  int32: "an integer from -2147483648 to 2147483647",
  "int64-decimal-string": "a signed 64-bit integer as a decimal string",
  "number-or-non-finite-sentinel": 'a finite number or one of "NaN", "Infinity", "-Infinity"',
  "int8-array": "an array of integers from -128 to 127",
  "int32-array": "an array of integers from -2147483648 to 2147483647",
  "int64-decimal-string-array": "an array of signed 64-bit integers as decimal strings",
  "nbt-node": "a typed NBT node",
  "nbt-node-type": `one of ${NODE_TYPES.join(", ")}`,
  "nbt-list-element-type": `one of ${NODE_TYPES.join(", ")}, or end (empty lists only)`,
  "nbt-node-array": "an array of typed NBT nodes",
  "typed-nbt-document": "a document with a string rootName and a typed NBT node as root",
  "empty-array-for-end-list": 'no entries for elementType "end"'
};

function patchHint(
  subtree: TypedSubtree,
  opIndex: number,
  operation: JsonPatchOperation,
  { jsonPointer, expectedType, actualType }: TypedNbtValidationIssue
): string {
  const endList = expectedType === "empty-array-for-end-list";
  if (endList && operation.op === "add" && "payloadOf" in subtree && subtree.pointer === jsonPointer) {
    const type = isRecord(operation.value) ? operation.value.type : undefined;
    const replace = {
      op: "replace",
      path: subtree.pointer.replace(/\/value$/, "/elementType"),
      value: isNbtNodeType(type) ? type : "<type of the added node>"
    };
    return `This empty list has elementType "end". In one patch, first apply ${JSON.stringify(replace)}, ` +
      "then repeat the same add.";
  }

  const patch = `patch[${opIndex}]`;
  const unchanged = " The document was not changed. There is no need to read it again.";
  if (operation.op === "remove") {
    return `At ${patch}, ${operation.path} is required. Use replace instead of remove.` + unchanged;
  }

  const typeChange = "node" in subtree && operation.path !== jsonPointer &&
    (operation.path === `${subtree.pointer}/type` || operation.path === `${subtree.pointer}/elementType`);
  const location = jsonPointer.endsWith("/type") && isNbtNodeType(expectedType)
    ? `For the list element type at ${jsonPointer}`
    : `At ${jsonPointer || "typedJson"}`;
  let hint = `Correct ${patch}${typeChange || endList ? "" : ".value"}. `;
  if (typeChange) hint += `Changing ${operation.path} alone leaves the old payload in place. `;
  // "string" would read as the NBT type of that name, which the list of types contains.
  const unknownName = actualType === "string" && (expectedType === "nbt-node-type" || expectedType === "nbt-list-element-type");
  hint += `${location}, expected ${PAYLOAD_TYPES[expectedType] ?? expectedType}, received ${unknownName ? "an unknown type name" : actualType}.`;
  if (endList) hint += " Set elementType to the type of the entries.";
  const fillingList = endList && "node" in subtree && operation.path === jsonPointer;
  if (typeChange || fillingList) {
    hint += ` Replace the whole node at ${subtree.pointer} in one operation.`;
  } else if (expectedType === "nbt-node") {
    hint += ' Supply a typed node with "type" and "value" at this path.';
  } else if (!endList) {
    hint += payloadExample(subtree, operation, jsonPointer);
  }
  return hint + unchanged;
}

function assertTypedNbtInvariant(subtree: TypedSubtree, opIndex: number, operation: JsonPatchOperation): void {
  // Removing a payload entry preserves homogeneity and every remaining
  // sibling. Removing a node property still needs full node validation.
  if ("payloadOf" in subtree && operation.op === "remove") return;
  const validation = "payloadOf" in subtree
    ? validateTypedNbtEntry(subtree.payloadOf, subtree.pointer, subtree.key)
    : "root" in subtree
      ? validateTypedNbtDocument(subtree.root)
      : validateTypedNbtNode(subtree.node, subtree.pointer, subtree.elementType);
  if (!validation.ok) {
    const { expectedType, actualType } = validation.issue;
    patchConflict("JSON Patch operation produced invalid typed NBT JSON.", {
      nextAction: patchHint(subtree, opIndex, operation, validation.issue),
      opIndex,
      ...validation.issue,
      path: operation.path
    }, `Expected ${expectedType}, received ${actualType}.`);
  }
}

export function applyJsonPatch(document: TypedNbtDocument, patch: unknown): ApplyJsonPatchResult {
  assertValidTypedNbtDocument(document);
  const operations = parsePatchOperations(patch);

  let working: unknown = structuredClone(document);
  let testOps = 0;
  let changed = false;

  for (let i = 0; i < operations.length; i += 1) {
    const operation = operations[i];
    const tokens = parsePointer(operation.path, i);

    if (operation.op === "test") {
      const actual = readValueAtPath(working, tokens, i);
      testOps += 1;
      if (!isDeepStrictEqual(actual, operation.value)) {
        patchConflict("JSON Patch test operation failed.", {
          opIndex: i,
          jsonPointer: operation.path,
          expectedType: typeof operation.value,
          actualType: typeof actual
        });
      }
      continue;
    }

    if (operation.op === "add") {
      const nextValue = structuredClone(operation.value);
      let subtree: TypedSubtree;
      if (tokens.length === 0) {
        working = nextValue;
        subtree = { root: working };
      } else {
        const { parent, key, subtree: affected } = resolveParent(
          working,
          tokens,
          i,
          operation.path
        );
        if (Array.isArray(parent)) {
          const index = parseArrayIndex(key, parent.length, {
            allowAppend: true,
            opIndex: i,
            path: operation.path
          });
          parent.splice(index, 0, nextValue);
        } else if (isRecord(parent)) {
          Object.defineProperty(parent, key, {
            value: nextValue,
            enumerable: true,
            writable: true,
            configurable: true
          });
        } else {
          patchConflict("Add target parent is not a container.", {
            opIndex: i,
            jsonPointer: operation.path
          });
        }
        subtree = affected;
      }

      changed = true;
      assertTypedNbtInvariant(subtree, i, operation);
      continue;
    }

    if (operation.op === "remove") {
      if (tokens.length === 0) {
        patchConflict("Cannot remove the typed NBT document root.", {
          opIndex: i,
          jsonPointer: operation.path
        });
      }

      const { parent, key, subtree } = resolveParent(
        working,
        tokens,
        i,
        operation.path
      );
      if (Array.isArray(parent)) {
        const index = parseArrayIndex(key, parent.length, {
          allowAppend: false,
          opIndex: i,
          path: operation.path
        });
        parent.splice(index, 1);
      } else if (isRecord(parent)) {
        if (!hasOwn(parent, key)) {
          patchConflict("Remove target path does not exist.", {
            opIndex: i,
            jsonPointer: operation.path
          });
        }
        delete parent[key];
      } else {
        patchConflict("Remove target parent is not a container.", {
          opIndex: i,
          jsonPointer: operation.path
        });
      }

      changed = true;
      assertTypedNbtInvariant(subtree, i, operation);
      continue;
    }

    if (operation.op === "replace") {
      const nextValue = structuredClone(operation.value);
      let subtree: TypedSubtree;
      if (tokens.length === 0) {
        working = nextValue;
        subtree = { root: working };
      } else {
        const { parent, key, subtree: affected } = resolveParent(
          working,
          tokens,
          i,
          operation.path
        );
        if (Array.isArray(parent)) {
          const index = parseArrayIndex(key, parent.length, {
            allowAppend: false,
            opIndex: i,
            path: operation.path
          });
          parent[index] = nextValue;
        } else if (isRecord(parent)) {
          if (!hasOwn(parent, key)) {
            patchConflict("Replace target path does not exist.", {
              opIndex: i,
              jsonPointer: operation.path
            });
          }
          Object.defineProperty(parent, key, {
            value: nextValue,
            enumerable: true,
            writable: true,
            configurable: true
          });
        } else {
          patchConflict("Replace target parent is not a container.", {
            opIndex: i,
            jsonPointer: operation.path
          });
        }
        subtree = affected;
      }

      changed = true;
      assertTypedNbtInvariant(subtree, i, operation);
      continue;
    }
  }

  assertValidTypedNbtDocument(working);
  return {
    typedJson: working,
    meta: {
      appliedOps: operations.length,
      testOps,
      changed
    }
  };
}
