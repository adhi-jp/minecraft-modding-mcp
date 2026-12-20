import assert from "node:assert/strict";
import test from "node:test";

import {
  addLookupEntries,
  createClassSymbolRecord,
  createDirectionIndex,
  createFieldSymbolRecord,
  createMethodSymbolRecord,
  mergeDirectionIndexes,
  normalizedVariants,
  parseFieldName,
  simpleName,
  stripLineInfo
} from "../../src/mapping/parsers/symbol-records.ts";

test("extracts a field name from a type-prefixed declaration and rejects a bare token", () => {
  assert.equal(parseFieldName("int seaLevel"), "seaLevel");
  assert.equal(parseFieldName("seaLevel"), undefined);
});

test("drops a blank or absent descriptor from a directly constructed method record", () => {
  assert.deepEqual(createMethodSymbolRecord("net/minecraft/Block", " tick ", "  "), {
    kind: "method",
    symbol: "net.minecraft.Block.tick",
    owner: "net.minecraft.Block",
    name: "tick",
    descriptor: undefined
  });
  assert.deepEqual(createMethodSymbolRecord("pkg.Cls", "m", undefined), {
    kind: "method",
    symbol: "pkg.Cls.m",
    owner: "pkg.Cls",
    name: "m",
    descriptor: undefined
  });
});

test("strips a method descriptor before taking the trailing simple name", () => {
  assert.equal(simpleName("net.minecraft.Block.tick(IZ)V"), "tick");
});

test("returns the trailing segment of a slash-separated symbol", () => {
  assert.equal(simpleName("net/minecraft/Block"), "Block");
});

test("returns undefined for blank input or a symbol ending in a separator", () => {
  assert.equal(simpleName("   "), undefined);
  assert.equal(simpleName("net.minecraft."), undefined);
});

test("adds a slash-separated variant for a dotted class name", () => {
  assert.deepEqual(normalizedVariants("net.minecraft.Block"), [
    "net.minecraft.Block",
    "net/minecraft/Block"
  ]);
});

test("adds a dotted variant for a slash-separated internal name", () => {
  assert.deepEqual(normalizedVariants("net/minecraft/Block"), [
    "net/minecraft/Block",
    "net.minecraft.Block"
  ]);
});

test("produces both fully-dotted and fully-slashed variants for a mixed-separator symbol", () => {
  assert.deepEqual(normalizedVariants("net/minecraft.Block"), [
    "net/minecraft.Block",
    "net.minecraft.Block",
    "net/minecraft/Block"
  ]);
});

test("returns only the original symbol when it contains no separators", () => {
  assert.deepEqual(normalizedVariants("Block"), ["Block"]);
});

test("ignores blank and whitespace-only keys instead of creating map entries", () => {
  const index = createDirectionIndex();
  const target = createClassSymbolRecord("v");
  for (const key of ["", "   "]) {
    addLookupEntries(index, { kind: "class", name: key, symbol: key }, target);
  }
  assert.equal(index.exact.size, 0);
  assert.equal(index.simple.size, 0);
});

test("accumulates distinct values under the trimmed key", () => {
  const index = createDirectionIndex();
  for (const [key, name] of [[" key ", "a"], ["key", "b"], ["key", "b"]] as const) {
    addLookupEntries(index, { kind: "class", name: key, symbol: key }, createClassSymbolRecord(name));
  }
  assert.equal(index.exact.size, 1);
  assert.deepEqual([...index.exact.get("key")!], ["class||a|", "class||b|"]);
});

test("lookup aliases share a single target until only one of them becomes ambiguous", () => {
  const index = createDirectionIndex();
  const field = createFieldSymbolRecord("p.A", "count");
  const target = createFieldSymbolRecord("a", "x");
  addLookupEntries(index, field, target);
  addLookupEntries(index, field, target);
  const only = index.exact.get("p.A.count");
  assert.deepEqual(only, ["field|a|x|"]);
  assert.equal(index.normalized.get("p/A/count"), only);
  assert.equal(index.simple.get("count"), only);

  addLookupEntries(index, createFieldSymbolRecord("p.B", "count"), createFieldSymbolRecord("b", "y"));
  assert.deepEqual([...index.simple.get("count")!], ["field|a|x|", "field|b|y|"]);
  assert.deepEqual(index.exact.get("p.A.count"), ["field|a|x|"]);
  assert.equal(index.normalized.get("p/A/count"), only);
});

test("merging lookup targets preserves order and does not share mutable candidates with the source", () => {
  const source = createDirectionIndex();
  const target = createDirectionIndex();
  const from = createMethodSymbolRecord("p.A", "run", "()V");
  const add = (index: typeof source, name: string) =>
    addLookupEntries(index, from, createMethodSymbolRecord("a", name, "()V"));
  add(source, "b");
  add(source, "c");
  add(target, "a");
  mergeDirectionIndexes(target, source);
  mergeDirectionIndexes(target, source);
  const copy = createDirectionIndex();
  mergeDirectionIndexes(copy, source);
  add(copy, "d");
  add(source, "e");
  const names = (index: typeof source) =>
    [...index.exact.get("p.A.run")!].map((key) => index.records.get(key)?.name);
  assert.deepEqual(names(target), ["a", "b", "c"]);
  assert.deepEqual(names(copy), ["b", "c", "d"]);
  assert.deepEqual(names(source), ["b", "c", "e"]);
});

test("strips a single line-info prefix from a method signature", () => {
  assert.equal(stripLineInfo("7:42:void tick()"), "void tick()");
});

test("strips stacked line-info prefixes by looping", () => {
  assert.equal(stripLineInfo("1:2:3:4:void tick()"), "void tick()");
});

test("strips a trailing line-info suffix and trims the result", () => {
  assert.equal(stripLineInfo("void tick():10:20"), "void tick()");
  assert.equal(stripLineInfo("  int seaLevel "), "int seaLevel");
});
