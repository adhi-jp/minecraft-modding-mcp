import assert from "node:assert/strict";
import test from "node:test";

import { lookupCandidates } from "../../src/mapping/lookup.ts";
import { buildTargetRecordIndex } from "../../src/mapping/parsers/normalize.ts";
import { parseClientMappings } from "../../src/mapping/parsers/proguard.ts";
import {
  addLookupEntries,
  createClassSymbolRecord,
  createDirectionIndex,
  createFieldSymbolRecord,
  createMethodSymbolRecord,
  getSimpleLookup,
  mergeDirectionIndexes
} from "../../src/mapping/parsers/symbol-records.ts";
import { countIndexEntries, parseTinyMappings, parseTinyMappingsInto } from "../../src/mapping/parsers/tiny.ts";

test("qualified lookup matches mixed separators and overloads without building other tables", () => {
  const index = parseClientMappings([
    "game.Block -> a:",
    "    game.Block tick(java.lang.String[]) -> x",
    "    void tick(int) -> y"
  ].join("\n")).get("mojang->obfuscated")!;
  const descriptor = "([Ljava/lang/String;)Lgame/Block;";
  const query = createMethodSymbolRecord("game.Block", "tick", descriptor);
  const matches = (symbol: string) => lookupCandidates(index, { ...query, symbol }, true)
    .map(row => [row.name, row.matchKind, row.confidence]);
  assert.deepEqual(matches(query.symbol), [["x", "exact", 1], ["y", "normalized", 0.85]]);
  for (const symbol of [
    query.symbol.replaceAll(".", "/"),
    query.symbol.replaceAll("/", "."),
    "game/Block.tick([Ljava.lang/String;)Lgame.Block;"
  ]) {
    assert.deepEqual(matches(symbol), [["x", "normalized", 0.9], ["y", "normalized", 0.85]]);
  }
  const other = createMethodSymbolRecord("game.Block", "tick", "()V");
  assert.deepEqual(
    lookupCandidates(index, { ...other, owner: "game/Block", symbol: "game/Block.tick()V" }, true)
      .map(row => [row.name, row.matchKind, row.confidence]),
    [["x", "normalized", 0.85], ["y", "normalized", 0.85]]
  );
  assert.equal("normalized" in index, false);
  assert.equal(index.simple, undefined);
});

test("Tiny uses JVM separators in method descriptors in both directions", () => {
  const pairs = parseTinyMappings("tiny\t2\t0\tofficial\tnamed\nc\tp/A\tgame/Block\n\tm\t(Lp.A;)Lp.A;\tx\ttick");
  for (const [pair, key] of [["obfuscated->yarn", "p.A.x"], ["yarn->obfuscated", "game.Block.tick"]] as const) {
    const index = pairs.get(pair)!;
    const targets = index.exact.get(key + "(Lp/A;)Lp/A;");
    assert.ok(targets);
    assert.deepEqual([...targets].map(target => index.records.get(target)?.descriptor), ["(Lp/A;)Lp/A;"]);
  }
});

test("bare names are collected on first use and follow later rows and merged files", () => {
  const index = createDirectionIndex();
  const source = createDirectionIndex();
  const descriptor = "(Lp/A;)V";
  const add = (to: typeof index, owner: string, name: string, desc = descriptor) =>
    addLookupEntries(to, createMethodSymbolRecord(owner, "run", desc), createMethodSymbolRecord("b", name, desc));
  add(index, "p.A", "z");
  add(index, "p.B", "a");
  add(index, "p.A", "c");
  add(source, "p.B", "b");
  add(source, "p.C", "d");
  assert.equal(index.simple, undefined);
  const query = createMethodSymbolRecord("p.Unknown", "run", descriptor);
  const matches = () => lookupCandidates(index, query).map(row => [row.name, row.matchKind, row.confidence]);
  const simple = (...names: string[]) => names.map(name => [name, "simple-name", 0.75]);
  assert.deepEqual(matches(), simple("a", "c", "z"));
  const table = index.simple;
  matches();
  assert.equal(index.simple, table);
  add(index, "p.A", "f", "()I");
  assert.deepEqual(matches(), simple("a", "c", "f", "z"));
  mergeDirectionIndexes(index, source);
  assert.equal(source.simple, undefined);
  add(source, "p.B", "g");
  assert.deepEqual(matches(), simple("a", "b", "c", "d", "f", "z"));
});

test("shared simple matches keep the right kind and fill the limit after qualified matches", t => {
  const index = createDirectionIndex();
  const method = (owner: string) => createMethodSymbolRecord(owner, "paint", "()V");
  const field = (owner: string) => createFieldSymbolRecord(owner, "paint");
  const owner = (i: number) => "p.C" + String(i).padStart(3, "0");
  for (let i = 210; i >= 0; i--) {
    addLookupEntries(index, method(owner(i)), method(owner(i)));
    addLookupEntries(index, field(owner(i)), field(owner(i)));
  }
  const simple = t.mock.method(getSimpleLookup(index), "get");
  const cache = new Map();
  const rows = (query: ReturnType<typeof method>) => lookupCandidates(index, query, false, cache)
    .map(row => [row.symbol, row.matchKind, row.confidence]);
  const expected = (start: number, count: number) => Array.from({ length: count }, (_, i) =>
    [owner(start + i) + ".paint()V", "simple-name", 0.75]);
  assert.deepEqual(rows(method(owner(0))), [[owner(0) + ".paint()V", "exact", 1], ...expected(1, 199)]);
  assert.deepEqual(rows(method(owner(210))), [[owner(210) + ".paint()V", "exact", 1], ...expected(0, 199)]);
  assert.deepEqual(rows(method("p.Absent")), expected(0, 200));
  assert.deepEqual(rows(createMethodSymbolRecord("p.Absent", "paint", undefined)), expected(0, 200));
  assert.deepEqual(rows(field("p.Absent")), Array.from({ length: 200 }, (_, i) =>
    [owner(i) + ".paint", "simple-name", 0.75]));
  assert.equal(simple.mock.calls.filter(call => call.arguments[0] === "paint").length, 2);
});

test("building the target index reuses the registered keys and retains the last record per key", () => {
  const first = createDirectionIndex();
  const last = createDirectionIndex();
  const record = createClassSymbolRecord("game.Block");
  const replacement = { ...record };
  addLookupEntries(first, createClassSymbolRecord("a"), record);
  addLookupEntries(last, createClassSymbolRecord("b"), replacement);
  Object.defineProperty(record, "name", { get() { assert.fail("the key is already registered"); } });
  const records = buildTargetRecordIndex(new Map([
    ["obfuscated->yarn", { index: first, source: "loom-cache", mappingArtifact: "one" }],
    ["intermediary->yarn", { index: last, source: "loom-cache", mappingArtifact: "two" }]
  ])).get("yarn")!;
  assert.equal(records.length, 1);
  assert.equal(records[0], replacement);
});

test("the Tiny budget covers the bare names before they are collected", () => {
  const header = "tiny\t2\t0\tofficial\tnamed";
  const pairs = parseTinyMappings([
    header,
    "c\tp/A\tgame/Block",
    "\tf\tI\tf\tcount",
    "\tm\t(Lp/A;)V\tm\ttick"
  ].join("\n"));
  const reserved = countIndexEntries(pairs);
  assert.equal(reserved, 2 * (3 + 3 + 5));
  for (const index of pairs.values()) {
    assert.equal(index.simple, undefined);
    lookupCandidates(index, createClassSymbolRecord("Block"));
  }
  const held = [...pairs.values()].reduce((sum, index) =>
    sum + index.records.size + index.exact.size + index.simple!.size, 0);
  assert.ok(held <= reserved);
  const next = parseTinyMappingsInto(pairs, header + "\nc\tp/B\tgame/Item", { maxIndexEntries: reserved + 1 });
  assert.equal(next.truncated, false);
  assert.equal(next.indexEntries, reserved + 6);
});
