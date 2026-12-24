import assert from "node:assert/strict";
import test from "node:test";

import { ERROR_CODES, isAppError } from "../../src/errors.ts";
import { applyJsonPatch } from "../../src/nbt/json-patch.ts";
import type { TypedNbtDocument } from "../../src/nbt/typed-json.ts";

import { expectAppErrorCode } from "../helpers/expect-app-error.ts";

function buildDocument(): TypedNbtDocument {
  return {
    rootName: "Level",
    root: {
      type: "compound",
      value: {
        count: { type: "int", value: 3 },
        list: {
          type: "list",
          elementType: "int",
          value: [
            { type: "int", value: 1 },
            { type: "int", value: 2 }
          ]
        }
      }
    }
  };
}

test("applyJsonPatch applies add/replace/test/remove and returns metadata", () => {
  const source = buildDocument();
  const patch = [
    {
      op: "add",
      path: "/root/value/name",
      value: { type: "string", value: "Alex" }
    },
    {
      op: "replace",
      path: "/root/value/count/value",
      value: 7
    },
    {
      op: "test",
      path: "/root/value/count/type",
      value: "int"
    },
    {
      op: "remove",
      path: "/root/value/list/value/1"
    }
  ];

  const result = applyJsonPatch(source, patch);

  assert.equal(result.meta.appliedOps, 4);
  assert.equal(result.meta.testOps, 1);
  assert.equal(result.meta.changed, true);
  assert.equal(result.typedJson.rootName, "Level");
  assert.deepEqual((result.typedJson.root as { value: Record<string, unknown> }).value.name, {
    type: "string",
    value: "Alex"
  });
  assert.equal(
    ((result.typedJson.root as { value: { count: { value: number } } }).value.count.value),
    7
  );
  assert.equal(
    ((result.typedJson.root as { value: { list: { value: Array<{ value: number }> } } }).value.list.value.length),
    1
  );
});

test("applyJsonPatch rejects unsupported RFC6902 operations", () => {
  const source = buildDocument();

  assert.throws(
    () =>
      applyJsonPatch(source, [
        {
          op: "move",
          from: "/root/value/count",
          path: "/root/value/movedCount"
        }
      ]),
    expectAppErrorCode(ERROR_CODES.NBT_UNSUPPORTED_FEATURE)
  );
});

test("applyJsonPatch rejects copy operations as unsupported", () => {
  const source = buildDocument();

  assert.throws(
    () =>
      applyJsonPatch(source, [
        {
          op: "copy",
          from: "/root/value/count",
          path: "/root/value/copiedCount"
        }
      ]),
    expectAppErrorCode(ERROR_CODES.NBT_UNSUPPORTED_FEATURE)
  );
});

test("applyJsonPatch enforces typed-json invariants after mutation", () => {
  const source = buildDocument();

  assert.throws(
    () =>
      applyJsonPatch(source, [
        {
          op: "replace",
          path: "/root/value/count/value",
          value: "broken"
        }
      ]),
    expectAppErrorCode(ERROR_CODES.JSON_PATCH_CONFLICT)
  );
});

for (const [root, path, value, expected, actual, advice] of [
  [{ type: "float", value: 1 }, "/root/value", "20", "number-or-non-finite-sentinel", "string", /number.*20 at \/root\/value/],
  [{ type: "string", value: "a" }, "/root/value", 20, "string", "number", /"20" at \/root\/value/],
  [{ type: "long", value: "1" }, "/root/value", 20, "int64-decimal-string", "number", /decimal string.*"20" at \/root\/value/],
  [{ type: "byte", value: 1 }, "/root/value", 128, "int8", "number", /-128.*127/],
  [{ type: "short", value: 1 }, "/root/value", 32768, "int16", "number", /-32768.*32767/],
  [{ type: "int", value: 1 }, "/root/value", 0.5, "int32", "number", /-2147483648.*2147483647/],
  [{ type: "double", value: 1 }, "/root/value", "20", "number-or-non-finite-sentinel", "string", /finite number/],
  [{ type: "byteArray", value: [] }, "/root/value", 7, "int8-array", "number", /array of integers from -128 to 127/],
  [{ type: "intArray", value: [] }, "/root/value", 7, "int32-array", "number", /array of integers from -2147483648 to 2147483647/],
  [{ type: "longArray", value: [] }, "/root/value", 7, "int64-decimal-string-array", "number", /array of signed 64-bit integers as decimal strings/],
  [{ type: "compound", value: {} }, "/root/value", 7, "object", "number", /expected object/],
  [{ type: "list", elementType: "int", value: [] }, "/root/value", 7, "nbt-node-array", "number", /array of typed NBT nodes/],
  [{ type: "int", value: 1 }, "/root", 20, "nbt-node", "number", /typed node.*type.*value/],
  [{ type: "list", elementType: "int", value: [] }, "/root/value/-", { type: "short", value: 20 },
    "int", "short", /list element.*int.*short/i]
] as const) {
  test(`applyJsonPatch explains an invalid ${root.type} edit at ${path} without asking for a fresh document`, () => {
    const source = { rootName: "", root } as TypedNbtDocument;
    const append = path.endsWith("/-");
    const pointer = append ? "/root/value/0/type" : path;
    const patch = [
      { op: "replace", path: "/rootName", value: "Changed" },
      { op: append ? "add" : "replace", path, value }
    ];
    assert.throws(() => applyJsonPatch(source, patch), (error) => {
      assert.ok(isAppError(error));
      assert.equal(error.code, ERROR_CODES.JSON_PATCH_CONFLICT);
      const hint = String(error.details?.nextAction);
      assert.doesNotMatch(hint, /did not hold|Re-read the current document|nbt-to-json/);
      assert.match(hint, /patch\[1\]\.value/);
      assert.ok(hint.includes(pointer), hint);
      assert.match(hint, advice);
      assert.match(hint, /document was not changed.*no need to read it again/i);
      const fields = error.details?.fieldErrors;
      assert.ok(Array.isArray(fields));
      assert.equal(fields[0].path, pointer);
      assert.match(hint, new RegExp(`expected .*received ${actual}`, "i"));
      assert.match(fields[0].message, new RegExp(`expected ${expected}, received ${actual}`, "i"));
      if (path === "/root/value") {
        const examples = [...hint.matchAll(/(?:for example|node with) (\S+) at (\/[^, .]+)/g)];
        assert.deepEqual(examples.map((match) => match[2]), [path, "/root"]);
        for (const [, json, target] of examples) {
          const retry = { op: "replace", path: target, value: JSON.parse(json) };
          assert.doesNotThrow(() => applyJsonPatch(source, [patch[0], retry]));
        }
      }
      return true;
    });
    assert.equal(source.rootName, "");
  });
}

test("applyJsonPatch rejects the first operation that changes a nested list element's type", () => {
  const source: TypedNbtDocument = {
    rootName: "Level",
    root: {
      type: "compound",
      value: {
        "group/~": {
          type: "list",
          elementType: "list",
          value: [{ type: "list", elementType: "int", value: [{ type: "int", value: 7 }] }]
        }
      }
    }
  };
  const path = "/root/value/group~1~0/value/0/value/0/type";
  const prior = { op: "replace", path: "/rootName", value: "Changed" };
  for (const op of ["add", "replace"]) {
    const invalid = { op, path, value: "short" };
    const repair = { op: "replace", path, value: "int" };
    for (const patch of [[prior, invalid], [prior, invalid, repair]]) {
      assert.throws(
        () => applyJsonPatch(source, patch),
        expectAppErrorCode(ERROR_CODES.JSON_PATCH_CONFLICT, { opIndex: 1, jsonPointer: path, expectedType: "int" })
      );
    }
  }
});

test("applyJsonPatch recognizes a compound entry named type and ignores extra node fields", () => {
  const source = {
    rootName: "Level",
    root: {
      type: "compound" as const,
      value: { type: { type: "int" as const, value: 7 } },
      metadata: { type: "note", value: "before" }
    }
  };
  const { typedJson } = applyJsonPatch(source, [
    { op: "replace", path: "/root/value/type/type", value: "short" },
    { op: "replace", path: "/root/metadata/value", value: "after" }
  ]);
  assert.deepEqual(typedJson, {
    rootName: "Level",
    root: {
      type: "compound",
      value: { type: { type: "short", value: 7 } },
      metadata: { type: "note", value: "after" }
    }
  });
});

test("applyJsonPatch is atomic and does not mutate input on failure", () => {
  const source = buildDocument();
  const baseline = structuredClone(source);

  assert.throws(
    () =>
      applyJsonPatch(source, [
        {
          op: "replace",
          path: "/root/value/count/value",
          value: 9
        },
        {
          op: "replace",
          path: "/root/value/count/value",
          value: "broken"
        }
      ])
  );

  assert.deepEqual(source, baseline);
});

test("applyJsonPatch rejects a patch that is not an array", () => {
  const source = buildDocument();

  assert.throws(
    () => applyJsonPatch(source, { op: "add", path: "/root/value/x", value: 1 }),
    expectAppErrorCode(ERROR_CODES.JSON_PATCH_INVALID)
  );
});

test("applyJsonPatch rejects an operation that is not an object", () => {
  const source = buildDocument();

  assert.throws(
    () => applyJsonPatch(source, ["not-an-object"]),
    expectAppErrorCode(ERROR_CODES.JSON_PATCH_INVALID)
  );
});

test("applyJsonPatch rejects operations with a non-string op or path", () => {
  const source = buildDocument();

  assert.throws(
    () => applyJsonPatch(source, [{ op: 5, path: "/root/value/count" }]),
    expectAppErrorCode(ERROR_CODES.JSON_PATCH_INVALID)
  );

  assert.throws(
    () => applyJsonPatch(source, [{ op: "add", path: 5, value: 1 }]),
    expectAppErrorCode(ERROR_CODES.JSON_PATCH_INVALID)
  );
});

test("applyJsonPatch rejects an unsupported operation name", () => {
  const source = buildDocument();

  assert.throws(
    () => applyJsonPatch(source, [{ op: "foo", path: "/root/value/count", value: 1 }]),
    expectAppErrorCode(ERROR_CODES.JSON_PATCH_INVALID)
  );
});

test("applyJsonPatch rejects add/replace/test operations missing value", () => {
  const source = buildDocument();

  for (const op of ["add", "replace", "test"] as const) {
    assert.throws(
      () => applyJsonPatch(source, [{ op, path: "/root/value/count/value" }]),
      expectAppErrorCode(ERROR_CODES.JSON_PATCH_INVALID),
      `expected JSON_PATCH_INVALID for ${op} missing value`
    );
  }
});

test("applyJsonPatch rejects a non-rooted JSON Pointer", () => {
  const source = buildDocument();

  assert.throws(
    () => applyJsonPatch(source, [{ op: "test", path: "root/value", value: 1 }]),
    expectAppErrorCode(ERROR_CODES.JSON_PATCH_INVALID)
  );
});

test("applyJsonPatch rejects an invalid JSON Pointer escape sequence", () => {
  const source = buildDocument();

  assert.throws(
    () => applyJsonPatch(source, [{ op: "test", path: "/~2", value: 1 }]),
    expectAppErrorCode(ERROR_CODES.JSON_PATCH_INVALID)
  );
});

test("applyJsonPatch appends to an array via the \"-\" token", () => {
  const source = buildDocument();

  const result = applyJsonPatch(source, [
    { op: "add", path: "/root/value/list/value/-", value: { type: "int", value: 9 } }
  ]);

  const list = (result.typedJson.root as { value: { list: { value: Array<{ value: number }> } } })
    .value.list.value;
  assert.equal(list.length, 3);
  assert.equal(list[2].value, 9);
  assert.equal(result.meta.changed, true);
});

test("applyJsonPatch inserts into an array at an existing index", () => {
  const source = buildDocument();

  const result = applyJsonPatch(source, [
    { op: "add", path: "/root/value/list/value/0", value: { type: "int", value: 99 } }
  ]);

  const list = (result.typedJson.root as { value: { list: { value: Array<{ value: number }> } } })
    .value.list.value;
  assert.equal(list.length, 3);
  assert.equal(list[0].value, 99);
  assert.equal(list[1].value, 1);
});

test("applyJsonPatch rejects the \"-\" array token for non-add operations", () => {
  const source = buildDocument();

  assert.throws(
    () => applyJsonPatch(source, [{ op: "remove", path: "/root/value/list/value/-" }]),
    expectAppErrorCode(ERROR_CODES.JSON_PATCH_CONFLICT)
  );
});

test("applyJsonPatch rejects a non-numeric array index", () => {
  const source = buildDocument();

  assert.throws(
    () =>
      applyJsonPatch(source, [
        { op: "replace", path: "/root/value/list/value/x", value: { type: "int", value: 1 } }
      ]),
    expectAppErrorCode(ERROR_CODES.JSON_PATCH_CONFLICT)
  );
});

test("applyJsonPatch rejects an out-of-bounds array add index", () => {
  const source = buildDocument();

  assert.throws(
    () =>
      applyJsonPatch(source, [
        { op: "add", path: "/root/value/list/value/5", value: { type: "int", value: 1 } }
      ]),
    expectAppErrorCode(ERROR_CODES.JSON_PATCH_CONFLICT)
  );
});

test("applyJsonPatch rejects out-of-bounds replace/remove/test array indices", () => {
  const source = buildDocument();

  assert.throws(
    () =>
      applyJsonPatch(source, [
        { op: "replace", path: "/root/value/list/value/5", value: { type: "int", value: 1 } }
      ]),
    expectAppErrorCode(ERROR_CODES.JSON_PATCH_CONFLICT)
  );

  assert.throws(
    () => applyJsonPatch(source, [{ op: "remove", path: "/root/value/list/value/5" }]),
    expectAppErrorCode(ERROR_CODES.JSON_PATCH_CONFLICT)
  );

  assert.throws(
    () => applyJsonPatch(source, [{ op: "test", path: "/root/value/list/value/5", value: 1 }]),
    expectAppErrorCode(ERROR_CODES.JSON_PATCH_CONFLICT)
  );
});

test("applyJsonPatch supports add and replace targeting the document root", () => {
  const added = applyJsonPatch(buildDocument(), [
    { op: "add", path: "", value: { rootName: "Added", root: { type: "byte", value: 1 } } }
  ]);
  assert.equal(added.typedJson.rootName, "Added");
  assert.deepEqual(added.typedJson.root, { type: "byte", value: 1 });
  assert.equal(added.meta.changed, true);

  const replaced = applyJsonPatch(buildDocument(), [
    { op: "replace", path: "", value: { rootName: "Replaced", root: { type: "short", value: 7 } } }
  ]);
  assert.equal(replaced.typedJson.rootName, "Replaced");
  assert.deepEqual(replaced.typedJson.root, { type: "short", value: 7 });
});

test("applyJsonPatch rejects removing the document root", () => {
  const source = buildDocument();

  assert.throws(
    () => applyJsonPatch(source, [{ op: "remove", path: "" }]),
    expectAppErrorCode(ERROR_CODES.JSON_PATCH_CONFLICT)
  );
});

test("applyJsonPatch rejects replace/remove on a non-existent key", () => {
  const source = buildDocument();

  assert.throws(
    () =>
      applyJsonPatch(source, [
        { op: "replace", path: "/root/value/missing", value: { type: "int", value: 1 } }
      ]),
    expectAppErrorCode(ERROR_CODES.JSON_PATCH_CONFLICT)
  );

  assert.throws(
    () => applyJsonPatch(source, [{ op: "remove", path: "/root/value/missing" }]),
    expectAppErrorCode(ERROR_CODES.JSON_PATCH_CONFLICT)
  );
});

test("applyJsonPatch rejects traversal into a non-container value", () => {
  const source = buildDocument();

  assert.throws(
    () => applyJsonPatch(source, [{ op: "test", path: "/root/value/count/value/x", value: 1 }]),
    expectAppErrorCode(ERROR_CODES.JSON_PATCH_CONFLICT)
  );
});

test("entry edits validate the changed element immediately and report the actual append index", () => {
  for (const [root, value, pointer] of [
    [{ type: "byteArray", value: [1] }, 128, "/root/value/1"],
    [{ type: "intArray", value: [1] }, 1.5, "/root/value/1"],
    [{ type: "longArray", value: ["1"] }, "9223372036854775808", "/root/value/1"],
    [{ type: "list", elementType: "int", value: [] }, { type: "short", value: 2 }, "/root/value/0/type"],
    [{ type: "list", elementType: "end", value: [] }, { type: "int", value: 2 }, "/root/value"]
  ] as const) {
    const source = { rootName: "", root } as TypedNbtDocument;
    assert.throws(
      () => applyJsonPatch(source, [
        { op: "add", path: "/root/value/-", value },
        { op: "remove", path: "/root/value/0" }
      ]),
      expectAppErrorCode(ERROR_CODES.JSON_PATCH_CONFLICT, { opIndex: 0, jsonPointer: pointer })
    );
  }
});

test("compound entry conflicts preserve escaped JSON pointers for writes and reads", () => {
  const source = buildDocument();
  const path = "/root/value/a~1b~0";
  for (const operation of [
    { op: "add", path, value: { type: "int", value: "bad" } },
    { op: "test", path: path + "/value", value: 1 }
  ]) {
    assert.throws(
      () => applyJsonPatch(source, [operation]),
      expectAppErrorCode(ERROR_CODES.JSON_PATCH_CONFLICT, {
        opIndex: 0, jsonPointer: operation.op === "test" ? path : path + "/value"
      })
    );
  }
});

test("an invalid payload inside a new node gets an example at the escaped node path", () => {
  const source = buildDocument();
  const path = "/root/value/a~1b~0";
  const add = { op: "add", path, value: { type: "int", value: "20" } };
  assert.throws(() => applyJsonPatch(source, [add]), (error) => {
    assert.ok(isAppError(error));
    const hint = String(error.details?.nextAction);
    assert.ok(hint.includes(`{"type":"int","value":20} at ${path}.`), hint);
    const example = hint.match(/for example (\{.*\}) at (\S+)\./);
    assert.ok(example);
    assert.doesNotThrow(() => applyJsonPatch(source, [{ op: "add", path: example[2], value: JSON.parse(example[1]) }]));
    return true;
  });
});

test("an end list needs an explicit element type before the first add in the same patch", () => {
  const source: TypedNbtDocument = { rootName: "", root: { type: "list", elementType: "end", value: [] } };
  const original = structuredClone(source);
  const add = { op: "add", path: "/root/value/0", value: { type: "int", value: 42 } };
  const replace = { op: "replace", path: "/root/elementType", value: "int" };
  for (const value of [add.value, { type: "end" }, { type: "unknown" }, 42]) {
    assert.throws(() => applyJsonPatch(source, [{ ...add, value }]), (error) => {
      assert.ok(isAppError(error));
      assert.equal(error.code, ERROR_CODES.JSON_PATCH_CONFLICT);
      const hint = String(error.details?.nextAction);
      const first = JSON.stringify({
        ...replace, value: value === add.value ? "int" : "<type of the added node>"
      });
      assert.equal(hint, `This empty list has elementType "end". In one patch, first apply ${first}, then repeat the same add.`);
      return true;
    });
    assert.deepEqual(source, original);
  }
  const result = applyJsonPatch(source, [replace, add]);
  assert.equal(result.meta.appliedOps, 2);
  assert.deepEqual(result.typedJson.root, { type: "list", elementType: "int", value: [add.value] });
});
