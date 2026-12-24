/**
 * NBT family (nbt-decode, nbt-encode, nbt-patch) through the in-process MCP
 * session that serves the catalog and the 8.x tools side by side. Every 8.x
 * counterpart runs on the same payloads through the same session.
 *
 * Fixtures are built in memory the way tests/nbt builds them: a known Java
 * NBT payload (compound "R" holding the int `answer` = 42), its gzip form,
 * and typed documents covering every node type. The NBT input limit is set
 * low (MCP_MAX_NBT_INPUT_BYTES) so the configured limit, not the built-in
 * default, is shown to apply.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { gzipSync } from "node:zlib";

import { applyNbtJsonPatch } from "../../src/nbt/pipeline.ts";
import { ALIAS_TOOL_INVENTORY } from "../../src/tools/inventory.ts";
import { CATALOG_TOOL_SPECS } from "../../src/tools/catalog.ts";
import { NBT_TOOL_SPECS } from "../../src/tools/families/nbt.ts";
import { finalizeNextActions } from "../../src/tools/next-actions.ts";
import { startCatalogSession, type CatalogSession, type SessionFrame } from "./catalog-session.ts";

const root = mkdtempSync(join(tmpdir(), "catalog-nbt-"));
process.env.MCP_CACHE_DIR = join(root, "cache");
process.env.MCP_SQLITE_PATH = join(root, "cache", "source-cache.db");
// This file calls 8.x tool names, which the server registers only with MCP_DEPRECATED_TOOLS=on.
process.env.MCP_DEPRECATED_TOOLS = "on";
const INPUT_LIMIT = 4096;
process.env.MCP_MAX_NBT_INPUT_BYTES = String(INPUT_LIMIT);

const ALIAS_NAME_PATTERN = new RegExp(
  `(?<![A-Za-z0-9_-])(${ALIAS_TOOL_INVENTORY.map((entry) => entry.name).join("|")})(?![A-Za-z0-9_-])`
);
const FALLBACK_SENTENCE = "suggested call payload failed schema validation; using fallback examples";

/** Compound "R" holding the int `answer` = 42 (the payload tests/nbt decodes). */
const PAYLOAD = Buffer.from("0a000152030006616e737765720000002a00", "hex");
const PAYLOAD_BASE64 = PAYLOAD.toString("base64");
const GZIP_BASE64 = gzipSync(PAYLOAD).toString("base64");

const SMALL_DOCUMENT = {
  rootName: "R",
  root: { type: "compound", value: { answer: { type: "int", value: 42 } } }
};

/** Every node type, as the codec round-trip tests build it. */
const LEVEL_DOCUMENT = {
  rootName: "Level",
  root: {
    type: "compound",
    value: {
      b: { type: "byte", value: -12 },
      s: { type: "short", value: 1234 },
      i: { type: "int", value: -123456 },
      l: { type: "long", value: "-9223372036854775808" },
      f: { type: "float", value: 1.5 },
      d: { type: "double", value: "NaN" },
      text: { type: "string", value: "hello" },
      bytes: { type: "byteArray", value: [1, -2, 3] },
      ints: { type: "intArray", value: [10, 20, -30] },
      longs: { type: "longArray", value: ["1", "-2", "3"] },
      empty: { type: "list", elementType: "end", value: [] },
      list: {
        type: "list",
        elementType: "compound",
        value: [{ type: "compound", value: { name: { type: "string", value: "first" } } }]
      }
    }
  }
};

type Envelope = {
  result?: Record<string, any>;
  error?: Record<string, any> & { fieldErrors?: Array<Record<string, any>> };
  meta: Record<string, any> & {
    warnings?: Array<{ code: string; severity: string; message: string }>;
    nextActions?: Array<{ tool: string; params: Record<string, any>; reason?: string; template?: true }>;
  };
};

let session: CatalogSession;

before(async () => {
  session = await startCatalogSession(CATALOG_TOOL_SPECS);
});

after(async () => {
  await session.close();
});

function envelopeOf(frame: SessionFrame): { envelope: Envelope; isError: boolean; text: string } {
  assert.equal(frame.error, undefined, "a tool reply is a result, not a JSON-RPC error");
  const result = frame.result as { content: Array<{ text: string }>; structuredContent: Envelope; isError?: boolean };
  return { envelope: result.structuredContent, isError: result.isError === true, text: result.content[0]!.text };
}

/**
 * Calls a catalog tool. Every reply names the catalog tool (positive control)
 * and no 8.x tool, carries no internal fallback sentence and publishes only
 * executable next actions for catalog tools or flagged templates.
 */
async function catalog(name: string, args: unknown) {
  const reply = envelopeOf(await session.callTool(name, args));
  assert.equal(reply.envelope.meta.tool, name);
  assert.ok(reply.text.includes(`"${name}"`), "positive control: the catalog tool name is in the reply");
  assert.doesNotMatch(reply.text, ALIAS_NAME_PATTERN, `no 8.x tool name in the ${name} reply: ${reply.text}`);
  assert.equal(reply.text.includes(FALLBACK_SENTENCE), false);
  for (const action of reply.envelope.meta.nextActions ?? []) {
    assert.ok(CATALOG_TOOL_SPECS.some((spec) => spec.name === action.tool), `${action.tool} is a catalog tool`);
    if (action.template !== true) {
      assert.deepEqual(finalizeNextActions([action]), [action], `next action ${JSON.stringify(action)} validates`);
    }
  }
  return reply;
}

async function eightX(name: string, args: unknown) {
  return envelopeOf(await session.callTool(name, args));
}

function assertSameFailure(actual: Envelope["error"], expected: Envelope["error"], label: string): void {
  assert.ok(expected, `${label}: the 8.x tool fails`);
  for (const key of ["code", "retryClass", "issueOrigin", "detail"]) {
    assert.deepEqual(actual?.[key], expected?.[key], `${label}: ${key}`);
  }
}

// ---------------------------------------------------------------------------
// nbt-decode
// ---------------------------------------------------------------------------

test("nbt-decode matches nbt-to-json on uncompressed and gzip payloads for every compression mode", async () => {
  const cases: Array<[string, string, "none" | "gzip" | "auto" | undefined, "none" | "gzip"]> = [
    ["uncompressed, default auto", PAYLOAD_BASE64, undefined, "none"],
    ["uncompressed, none", PAYLOAD_BASE64, "none", "none"],
    ["gzip, default auto", GZIP_BASE64, undefined, "gzip"],
    ["gzip, gzip", GZIP_BASE64, "gzip", "gzip"]
  ];
  for (const [label, nbtBase64, compression, detected] of cases) {
    const request = { nbtBase64, ...(compression !== undefined ? { compression } : {}) };
    const legacy = (await eightX("nbt-to-json", request)).envelope;
    assert.equal(legacy.error, undefined, `${label}: the 8.x tool decodes the payload`);
    const { envelope, isError } = await catalog("nbt-decode", request);
    assert.equal(isError, false, JSON.stringify(envelope.error));
    assert.deepEqual(
      envelope.result,
      {
        typedJson: legacy.result!.typedJson,
        compressionDetected: legacy.meta.compressionDetected,
        inputBytes: legacy.meta.inputBytes
      },
      `${label}: the same document and counters`
    );
    assert.deepEqual(envelope.result!.typedJson, SMALL_DOCUMENT, `${label}: positive control: the known document`);
    assert.equal(envelope.result!.compressionDetected, detected);
    assert.equal(envelope.meta.warnings, undefined);
  }
});

test("NBT failures identify the failing byte, string or patch operation through MCP", async () => {
  const truncated = await catalog("nbt-decode", { nbtBase64: PAYLOAD.subarray(0, 8).toString("base64") });
  assert.equal(truncated.envelope.error?.fieldErrors?.[0]?.path, "nbtBase64");
  assert.match(truncated.envelope.error?.fieldErrors?.[0]?.message, /byte offset 7\b/);

  const encoded = await catalog("nbt-encode", {
    typedJson: { rootName: "", root: { type: "compound", value: { "a/b~c": { type: "string", value: "界".repeat(22000) } } } }
  });
  assert.equal(encoded.envelope.error?.code, "ERR_NBT_ENCODE_FAILED");
  assert.equal(encoded.envelope.error?.fieldErrors?.[0]?.path, "/root/value/a~1b~0c/value");
  assert.match(encoded.envelope.error?.hints?.join(" ") ?? "", /could not be written as Java NBT.*error\.fieldErrors.*nbt-decode/);
  const conflict = await catalog("nbt-patch", {
    typedJson: SMALL_DOCUMENT,
    patch: [
      { op: "test", path: "/rootName", value: SMALL_DOCUMENT.rootName },
      { op: "test", path: "/root/value/a~1b~0c/value", value: 5 }
    ]
  });
  assert.equal(conflict.envelope.error?.code, "ERR_JSON_PATCH_CONFLICT");
  assert.equal(conflict.envelope.error?.fieldErrors?.[0]?.path, "/root/value/a~1b~0c");
  assert.match(conflict.envelope.error?.fieldErrors?.[0]?.message, /patch\[1\]/);

  const invalid = await catalog("nbt-patch", {
    typedJson: SMALL_DOCUMENT,
    patch: [{ op: "test", path: "/rootName", value: SMALL_DOCUMENT.rootName }, { op: "remove", path: "root" }]
  });
  assert.equal(invalid.envelope.error?.code, "ERR_JSON_PATCH_INVALID");
  assert.equal(invalid.envelope.error?.fieldErrors?.[0]?.path, "patch.1");
});

test("nbt-decode fails like nbt-to-json on invalid base64, a malformed stream and a payload over the configured limit", async () => {
  const oversized = Buffer.alloc(INPUT_LIMIT + 4, 0).toString("base64");
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ["invalid base64", { nbtBase64: "not base64!" }, "ERR_INVALID_INPUT"],
    ["truncated stream", { nbtBase64: PAYLOAD.subarray(0, 8).toString("base64") }, "ERR_NBT_PARSE_FAILED"],
    ["gzip forced on plain bytes", { nbtBase64: PAYLOAD_BASE64, compression: "gzip" }, "ERR_NBT_PARSE_FAILED"],
    ["over MCP_MAX_NBT_INPUT_BYTES", { nbtBase64: oversized }, "ERR_LIMIT_EXCEEDED"]
  ];
  for (const [label, request, code] of cases) {
    const legacy = (await eightX("nbt-to-json", request)).envelope.error;
    const { envelope, isError } = await catalog("nbt-decode", request);
    assert.equal(isError, true, label);
    assertSameFailure(envelope.error, legacy, label);
    assert.equal(envelope.error?.code, code, `${label}: positive control`);
    assert.deepEqual(envelope.error?.hints, legacy?.hints, `${label}: the same hints`);
  }
});

// ---------------------------------------------------------------------------
// nbt-encode
// ---------------------------------------------------------------------------

test("nbt-encode matches json-to-nbt with and without gzip, and nbt-decode reads its output back", async () => {
  for (const compression of [undefined, "none", "gzip"] as const) {
    for (const typedJson of [SMALL_DOCUMENT, LEVEL_DOCUMENT]) {
      const request = { typedJson, ...(compression !== undefined ? { compression } : {}) };
      const legacy = (await eightX("json-to-nbt", request)).envelope;
      assert.equal(legacy.error, undefined, JSON.stringify(legacy.error));
      const { envelope, isError } = await catalog("nbt-encode", request);
      assert.equal(isError, false, JSON.stringify(envelope.error));
      assert.deepEqual(envelope.result, {
        nbtBase64: legacy.result!.nbtBase64,
        outputBytes: legacy.meta.outputBytes,
        compressionApplied: legacy.meta.compressionApplied
      });
      assert.equal(envelope.result!.compressionApplied, compression ?? "none", "the default is none");
      const decoded = await catalog("nbt-decode", { nbtBase64: envelope.result!.nbtBase64 });
      assert.deepEqual(decoded.envelope.result!.typedJson, typedJson, "the document round-trips");
      assert.equal(decoded.envelope.result!.compressionDetected, compression ?? "none");
    }
  }
  const plain = await catalog("nbt-encode", { typedJson: SMALL_DOCUMENT });
  assert.equal(plain.envelope.result!.nbtBase64, PAYLOAD_BASE64, "positive control: the known payload's bytes");
});

test("nbt-encode reports a malformed document like json-to-nbt and offers an nbt-decode template", async () => {
  const malformed = {
    rootName: "R",
    root: { type: "compound", value: { answer: { type: "int", value: "forty-two" } } }
  };
  const legacy = (await eightX("json-to-nbt", { typedJson: malformed })).envelope;
  assert.ok(legacy.error?.exampleCalls?.length, "positive control: the 8.x reply suggests a decode in exampleCalls");
  const { envelope, isError, text } = await catalog("nbt-encode", { typedJson: malformed });
  assert.equal(isError, true);
  assertSameFailure(envelope.error, legacy.error, "malformed document");
  assert.equal(envelope.error?.code, "ERR_NBT_INVALID_TYPED_JSON");
  assert.deepEqual(envelope.error?.fieldErrors, legacy.error?.fieldErrors, "the node is named the same way");
  assert.deepEqual(envelope.error?.fieldErrors?.map((entry) => entry.path), ["/root/value/answer/value"]);
  assert.equal("exampleCalls" in envelope.error!, false, "recovery calls are next actions");
  assert.deepEqual(envelope.meta.nextActions, [
    {
      tool: "nbt-decode",
      params: { nbtBase64: "<base64-encoded-nbt-payload>" },
      reason:
        "Decode a real NBT payload with nbt-decode to obtain a well-formed typedJson document, edit that, then retry nbt-encode with it.",
      template: true
    }
  ]);
  assert.ok(text.includes("nbt-decode"));
});

test("nbt-encode requires typedJson and rejects a compression it cannot write", async () => {
  const missing = await catalog("nbt-encode", { compression: "gzip" });
  assert.equal(missing.envelope.error?.code, "ERR_INVALID_INPUT");
  assert.deepEqual(missing.envelope.error?.fieldErrors?.map((entry) => entry.path), ["typedJson"]);
  const auto = await catalog("nbt-encode", { typedJson: SMALL_DOCUMENT, compression: "auto" });
  assert.deepEqual(auto.envelope.error?.fieldErrors?.map((entry) => entry.path), ["compression"]);
  const notAnObject = await catalog("nbt-encode", { typedJson: "R" });
  assert.equal(notAnObject.envelope.error?.code, "ERR_NBT_INVALID_TYPED_JSON", "the document format rejects it, not the schema");
});

// ---------------------------------------------------------------------------
// nbt-patch
// ---------------------------------------------------------------------------

test("nbt-patch matches nbt-apply-json-patch for add, replace, remove and test operations", async () => {
  const patch = [
    { op: "test", path: "/root/value/answer", value: { type: "int", value: 42 } },
    { op: "add", path: "/root/value/name", value: { type: "string", value: "Alex" } },
    { op: "replace", path: "/root/value/answer/value", value: 7 },
    { op: "add", path: "/root/value/tags", value: { type: "list", elementType: "string", value: [] } },
    { op: "add", path: "/root/value/tags/value/-", value: { type: "string", value: "a" } },
    { op: "remove", path: "/root/value/name" },
    { op: "test", path: "/rootName", value: "R" }
  ];
  const request = { typedJson: SMALL_DOCUMENT, patch };
  const legacy = (await eightX("nbt-apply-json-patch", request)).envelope;
  assert.equal(legacy.error, undefined, JSON.stringify(legacy.error));
  const { envelope, isError } = await catalog("nbt-patch", request);
  assert.equal(isError, false, JSON.stringify(envelope.error));
  assert.deepEqual(envelope.result, {
    typedJson: legacy.result!.typedJson,
    appliedOps: legacy.meta.appliedOps,
    testOps: legacy.meta.testOps,
    changed: legacy.meta.changed
  });
  assert.deepEqual(envelope.result!.typedJson.root.value, {
    answer: { type: "int", value: 7 },
    tags: { type: "list", elementType: "string", value: [{ type: "string", value: "a" }] }
  });
  assert.deepEqual([envelope.result!.appliedOps, envelope.result!.testOps, envelope.result!.changed], [7, 2, true]);

  const onlyTests = await catalog("nbt-patch", { typedJson: SMALL_DOCUMENT, patch: [patch[0]] });
  assert.deepEqual(
    [onlyTests.envelope.result!.appliedOps, onlyTests.envelope.result!.testOps, onlyTests.envelope.result!.changed],
    [1, 1, false]
  );
  assert.deepEqual(onlyTests.envelope.result!.typedJson, SMALL_DOCUMENT);
});

test("nbt-patch replaces the whole document at the root pointer, which nbt-apply-json-patch rejects", async () => {
  const patch = [{ op: "replace", path: "", value: LEVEL_DOCUMENT }];
  const { envelope, isError } = await catalog("nbt-patch", { typedJson: SMALL_DOCUMENT, patch });
  assert.equal(isError, false, JSON.stringify(envelope.error));
  const service = applyNbtJsonPatch({ typedJson: SMALL_DOCUMENT, patch });
  assert.deepEqual(envelope.result, { typedJson: service.typedJson, ...service.meta }, "the service's own answer");
  assert.deepEqual(envelope.result!.typedJson, LEVEL_DOCUMENT);

  const legacy = (await eightX("nbt-apply-json-patch", { typedJson: SMALL_DOCUMENT, patch })).envelope.error;
  assert.equal(legacy?.code, "ERR_INVALID_INPUT", "the 8.x schema requires a non-empty path");

  const invalidRoot = await catalog("nbt-patch", { typedJson: SMALL_DOCUMENT, patch: [{ op: "replace", path: "", value: { rootName: 1 } }] });
  assert.equal(invalidRoot.envelope.error?.code, "ERR_JSON_PATCH_CONFLICT", "a root replace must still leave valid typed NBT");
});

test("nbt-patch uses a path as given, where nbt-apply-json-patch trimmed surrounding spaces", async () => {
  const patch = [{ op: "replace", path: " /root/value/answer/value ", value: 7 }];
  const legacy = (await eightX("nbt-apply-json-patch", { typedJson: SMALL_DOCUMENT, patch })).envelope;
  assert.equal(legacy.result?.typedJson.root.value.answer.value, 7, "positive control: the 8.x schema trimmed the path");
  const { envelope } = await catalog("nbt-patch", { typedJson: SMALL_DOCUMENT, patch });
  assert.equal(envelope.error?.code, "ERR_JSON_PATCH_INVALID");
  const trimmed = await catalog("nbt-patch", { typedJson: SMALL_DOCUMENT, patch: [{ ...patch[0]!, path: "/root/value/answer/value" }] });
  assert.equal(trimmed.envelope.result?.typedJson.root.value.answer.value, 7);
});

test("nbt-patch reports the operation that breaks list homogeneity even if a later operation repairs it", async () => {
  const typedJson = {
    rootName: "R",
    root: { type: "list", elementType: "int", value: [{ type: "int", value: 7 }] }
  };
  const path = "/root/value/0/type";
  const { envelope, isError } = await catalog("nbt-patch", {
    typedJson,
    patch: [{ op: "replace", path, value: "short" }, { op: "replace", path, value: "int" }]
  });
  assert.equal(isError, true);
  assert.equal(envelope.error?.code, "ERR_JSON_PATCH_CONFLICT");
  assert.equal(envelope.result, undefined);
});

test("nbt-patch shows how to correct a float payload at the failing pointer", async () => {
  const typedJson = { rootName: "", root: { type: "compound", value: { Health: { type: "float", value: 1 } } } };
  const path = "/root/value/Health/value";
  const { envelope, isError } = await catalog("nbt-patch", {
    typedJson,
    patch: [{ op: "replace", path, value: "20" }]
  });
  assert.equal(isError, true);
  assert.equal(envelope.result, undefined);
  assert.equal(envelope.error?.code, "ERR_JSON_PATCH_CONFLICT");
  assert.equal(envelope.error?.status, 409);
  assert.equal(envelope.error?.detail, "JSON Patch operation produced invalid typed NBT JSON.");
  const field = envelope.error?.fieldErrors?.[0];
  assert.equal(field?.path, path);
  assert.match(field?.message, /patch\[0\].*expected .*number.*received string/i);
  const hint = envelope.error?.hints?.join(" ") ?? "";
  assert.doesNotMatch(hint, /did not hold|nbt-decode/);
  assert.match(hint, /patch\[0\]\.value.*number.*received string/i);
  assert.match(hint, /20 at \/root\/value\/Health\/value/);
  assert.match(hint, /\{"type":"float","value":20\} at \/root\/value\/Health\b/);
  assert.match(hint, /document was not changed.*no need to read it again/i);
});

const nodeTypes = "byte, short, int, long, float, double, byteArray, string, list, compound, intArray, longArray";
const byteRange = "an integer from -128 to 127";
const intRange = "an integer from -2147483648 to 2147483647";
const entries = [{ type: "int", value: 7 }];
const setElementType = "Set elementType to the type of the entries";

const invalidEdits: Array<[op: string, path: string, value: unknown, pointer: string, ...advice: string[]]> = [
  ["replace", "/root/value/bytes/value/0", 200, "/root/value/bytes/value/0", byteRange],
  ["add", "/root/value/bytes/value/-", 200, "/root/value/bytes/value/3", byteRange],
  ["replace", "/root/value/bytes/value", [1, 200], "/root/value/bytes/value/1", byteRange],
  ["replace", "/root/value/ints/value/0", 2147483648, "/root/value/ints/value/0", intRange],
  ["add", "/root/value/ints/value/-", 0.5, "/root/value/ints/value/3", intRange],
  ["replace", "/root/value/ints/value", [1, 0.5], "/root/value/ints/value/1", intRange],
  ["replace", "/root/value/i/type", "string", "/root/value/i/value",
    "Changing /root/value/i/type alone leaves the old payload", "Replace the whole node at /root/value/i in one operation"],
  ["replace", "/root/value/list/elementType", "string", "/root/value/list/value/0/type",
    "Changing /root/value/list/elementType alone leaves the old payload", "Replace the whole node at /root/value/list in one operation"],
  ["replace", "/root/value/list/elementType", "end", "/root/value/list/value",
    "leaves the old payload", setElementType, "Replace the whole node at /root/value/list in one operation"],
  ["add", "/root/value/x", { type: "boolean", value: true }, "/root/value/x/type", nodeTypes, "received an unknown type name"],
  ["replace", "/root/value/i/type", "integer", "/root/value/i/type", nodeTypes, "received an unknown type name"],
  ["add", "/root/value/x", { value: 1 }, "/root/value/x/type", nodeTypes],
  ["add", "/root/value/x", { type: "list", value: [] }, "/root/value/x/elementType", nodeTypes, "end"],
  ["replace", "/root/value/list/elementType", "integer", "/root/value/list/elementType", nodeTypes, "end", "received an unknown type name"],
  ["replace", "/root/value/list/value/0/type", "string", "/root/value/list/value/0/type",
    "For the list element type at /root/value/list/value/0/type, expected compound, received string"],
  ["replace", "", 7, "typedJson", "rootName", "root", "typed NBT node"],
  ["replace", "/root/value/empty/value", entries, "/root/value/empty/value",
    setElementType, "Replace the whole node at /root/value/empty in one operation"],
  ["add", "/root/value/fresh", { type: "list", elementType: "end", value: entries }, "/root/value/fresh/value", setElementType],
  ["remove", "/root", undefined, "/root", "required", "replace"],
  ["remove", "/root/value/i/type", undefined, "/root/value/i/type", "required", "replace"],
  ["remove", "/root/value/list/elementType", undefined, "/root/value/list/elementType", "required", "replace"]
];

for (const [op, path, value, pointer, ...advice] of invalidEdits) {
  test(`nbt-patch explains ${op} ${JSON.stringify(path)}${op === "remove" ? "" : " with " + JSON.stringify(value)}`, async () => {
    const operation = op === "remove" ? { op, path } : { op, path, value };
    const patch = [{ op: "replace", path: "/rootName", value: "Changed" }, operation];
    const { envelope: { error } } = await catalog("nbt-patch", { typedJson: LEVEL_DOCUMENT, patch });
    assert.ok(error);
    assert.equal(error.code, "ERR_JSON_PATCH_CONFLICT");
    assert.equal(error.status, 409);
    assert.equal(error.detail, "JSON Patch operation produced invalid typed NBT JSON.");
    assert.equal(error.fieldErrors?.[0]?.path, pointer);
    const hint = error.hints?.[0] ?? "";
    for (const word of ["patch[1]", pointer, ...advice]) assert.ok(hint.includes(word), hint);
    assert.doesNotMatch(hint, /nbt-node-type|nbt-list-element-type|typed-nbt-document|empty-array-for-end-list|int(8|32)-array/);
    if (op === "remove" || (path !== pointer && /\/(type|elementType)$/.test(path))) {
      assert.doesNotMatch(hint, /patch\[1\]\.value|Supply a typed node/);
    }
    if (advice.includes(nodeTypes)) {
      assert.doesNotMatch(hint, /old payload/);
      if (pointer.endsWith("/type")) assert.doesNotMatch(hint, /\bend\b/);
    }
    if (advice.includes(setElementType)) assert.doesNotMatch(hint, /\[\]|empty array|patch\[1\]\.value/);
  });
}

test("nbt-patch fails like nbt-apply-json-patch on a failing test operation and on an invalid result", async () => {
  const cases: Array<[string, unknown[], string]> = [
    ["failing test", [{ op: "test", path: "/root/value/answer/value", value: 41 }], "ERR_JSON_PATCH_CONFLICT"],
    ["missing path", [{ op: "remove", path: "/root/value/missing" }], "ERR_JSON_PATCH_CONFLICT"],
    ["untyped value", [{ op: "replace", path: "/root/value/answer", value: 7 }], "ERR_JSON_PATCH_CONFLICT"],
    ["bad pointer", [{ op: "remove", path: "root" }], "ERR_JSON_PATCH_INVALID"],
    ["add without value", [{ op: "add", path: "/root/value/x" }], "ERR_JSON_PATCH_INVALID"]
  ];
  for (const [label, patch, code] of cases) {
    const request = { typedJson: SMALL_DOCUMENT, patch };
    const legacy = (await eightX("nbt-apply-json-patch", request)).envelope;
    const { envelope, isError } = await catalog("nbt-patch", request);
    assert.equal(isError, true, label);
    assertSameFailure(envelope.error, legacy.error, label);
    assert.equal(envelope.error?.code, code, `${label}: positive control`);
    if (label === "missing path" || label === "failing test") {
      assert.deepEqual(envelope.error?.hints, [
        "The document did not hold what the patch expected at that path. Re-read the current document with nbt-decode and rebuild the patch against it."
      ]);
    }
  }
});

test("nbt-patch gives a reusable elementType repair only for adds to an end list", async () => {
  const list = { type: "list", elementType: "end", value: [] };
  const typedJson = { rootName: "R", root: { type: "compound", value: { "a/~b": list } } };
  const add = { op: "add", path: "/root/value/a~1~0b/value/-", value: { type: "string", value: "first" } };
  const { envelope } = await catalog("nbt-patch", { typedJson, patch: [add] });
  assert.equal(envelope.error?.code, "ERR_JSON_PATCH_CONFLICT");
  const hint = envelope.error?.hints?.[0] ?? "";
  assert.match(hint, /one patch.*then.*same add/i);
  const replace = JSON.parse(hint.match(/\{.*\}/)[0]);
  assert.deepEqual(replace, { op: "replace", path: "/root/value/a~1~0b/elementType", value: "string" });
  const retry = await catalog("nbt-patch", { typedJson, patch: [replace, add] });
  assert.equal(retry.isError, false);
  assert.equal(retry.envelope.result!.appliedOps, 2);
  assert.deepEqual(retry.envelope.result!.typedJson.root.value["a/~b"], {
    type: "list", elementType: "string", value: [add.value]
  });

  list.elementType = "int";
  const mismatch = await catalog("nbt-patch", { typedJson, patch: [add] });
  assert.equal(mismatch.envelope.error?.code, "ERR_JSON_PATCH_CONFLICT");
  assert.deepEqual(mismatch.envelope.error?.hints, [
    "Correct patch[0].value. For the list element type at /root/value/a~1~0b/value/0/type, expected int, received string. " +
    "The document was not changed. There is no need to read it again."
  ]);
});

test("nbt-patch reports a malformed input document with an nbt-decode template naming nbt-patch", async () => {
  const { envelope } = await catalog("nbt-patch", {
    typedJson: { rootName: "R", root: { type: "int", value: 1.5 } },
    patch: [{ op: "test", path: "/rootName", value: "R" }]
  });
  assert.equal(envelope.error?.code, "ERR_NBT_INVALID_TYPED_JSON");
  assert.equal(envelope.meta.nextActions?.length, 1);
  assert.equal(envelope.meta.nextActions![0]!.tool, "nbt-decode");
  assert.equal(envelope.meta.nextActions![0]!.template, true);
  assert.match(envelope.meta.nextActions![0]!.reason!, /then retry nbt-patch with it\.$/);
});

// ---------------------------------------------------------------------------
// Data documents and strict input
// ---------------------------------------------------------------------------

test("members inside typedJson and inside patch operations are data, not control keys", async () => {
  const annotated = {
    ...SMALL_DOCUMENT,
    comment: "kept out of the bytes",
    root: { ...SMALL_DOCUMENT.root, note: "ignored by the format" }
  };
  const encoded = await catalog("nbt-encode", { typedJson: annotated });
  assert.equal(encoded.isError, false, "an extra document member is not a schema error");
  assert.equal(encoded.envelope.result!.nbtBase64, PAYLOAD_BASE64, "the format ignores members it does not define");

  const patched = await catalog("nbt-patch", {
    typedJson: SMALL_DOCUMENT,
    patch: [{ op: "replace", path: "/root/value/answer/value", value: 1, from: "/ignored", comment: "RFC 6902 ignores it" }]
  });
  assert.equal(patched.isError, false, "an extra operation member is not a schema error");
  assert.equal(patched.envelope.result!.typedJson.root.value.answer.value, 1);

  for (const [name, request] of [
    ["nbt-encode", { typedJson: SMALL_DOCUMENT, bogusKey: 1 }],
    ["nbt-patch", { typedJson: SMALL_DOCUMENT, patch: [{ op: "test", path: "", value: SMALL_DOCUMENT }], bogusKey: 1 }]
  ] as const) {
    const reply = await catalog(name, request);
    assert.equal(reply.envelope.error?.code, "ERR_INVALID_INPUT", `${name}: an unknown top-level key is a control key`);
    assert.deepEqual(reply.envelope.error?.fieldErrors?.map((entry) => entry.path), ["bogusKey"]);
  }
});

test("nbt-patch rejects an empty patch and operations the format does not have", async () => {
  const empty = await catalog("nbt-patch", { typedJson: SMALL_DOCUMENT, patch: [] });
  assert.deepEqual(empty.envelope.error?.fieldErrors?.map((entry) => entry.path), ["patch"]);
  for (const op of ["move", "copy"]) {
    const reply = await catalog("nbt-patch", { typedJson: SMALL_DOCUMENT, patch: [{ op, from: "/a", path: "/b" }] });
    assert.equal(reply.envelope.error?.code, "ERR_INVALID_INPUT", op);
    assert.deepEqual(reply.envelope.error?.fieldErrors?.map((entry) => entry.path), ["patch.0.op"]);
  }
});

test("every NBT tool validates its examples and rejects unknown and misspelled keys", async () => {
  const nearMisses: Record<string, [string, string]> = {
    "nbt-decode": ["compresion", "compression"],
    "nbt-encode": ["typedJsn", "typedJson"],
    "nbt-patch": ["patches", "patch"]
  };
  for (const spec of NBT_TOOL_SPECS) {
    for (const example of spec.examples) {
      assert.equal(spec.inputSchema.safeParse(example).success, true, `${spec.name} example ${JSON.stringify(example)}`);
      const reply = await catalog(spec.name, example);
      assert.equal(reply.isError, false, `${spec.name} example runs: ${JSON.stringify(reply.envelope.error)}`);
    }
    const example = spec.examples[0]! as Record<string, unknown>;

    const unknownTop = await catalog(spec.name, { ...example, bogusKey: 1 });
    assert.equal(unknownTop.envelope.error?.code, "ERR_INVALID_INPUT");
    assert.deepEqual(unknownTop.envelope.error?.fieldErrors?.map((entry) => entry.path), ["bogusKey"], spec.name);

    const [misspelled, declared] = nearMisses[spec.name]!;
    const { [declared]: value, ...rest } = example;
    const nearMiss = await catalog(spec.name, { ...rest, [misspelled]: value ?? "gzip" });
    assert.equal(nearMiss.envelope.error?.code, "ERR_INVALID_INPUT");
    const entry = nearMiss.envelope.error?.fieldErrors?.find((fieldError) => fieldError.path === misspelled);
    assert.ok(entry?.suggestions?.includes(declared), `${spec.name}: "${misspelled}" suggests "${declared}"`);
  }
});

test("the NBT tools are listed as read-only, closed-world tools", async () => {
  const names = new Set(NBT_TOOL_SPECS.map((spec) => spec.name));
  const listed = (await session.listTools()).filter((tool) => names.has(tool.name));
  assert.deepEqual(listed.map((tool) => tool.name).sort(), ["nbt-decode", "nbt-encode", "nbt-patch"]);
  for (const tool of listed) {
    assert.deepEqual(tool.annotations, { readOnlyHint: true, openWorldHint: false }, tool.name);
    const schema = tool.inputSchema as { additionalProperties?: unknown; properties: Record<string, any> };
    assert.equal(schema.additionalProperties, false, `${tool.name}: the top level is a closed control object`);
    if (schema.properties.typedJson !== undefined) {
      assert.equal(schema.properties.typedJson.additionalProperties, undefined, `${tool.name}: typedJson stays open`);
    }
  }
  const patchItems = (listed.find((tool) => tool.name === "nbt-patch")!.inputSchema as any).properties.patch.items;
  assert.notEqual(patchItems.additionalProperties, false, "a patch operation stays open, as RFC 6902 asks");
  assert.deepEqual(patchItems.required, ["op", "path"]);
  assert.deepEqual(patchItems.properties.value, { type: ["object", "array", "string", "number", "boolean", "null"] });
});
