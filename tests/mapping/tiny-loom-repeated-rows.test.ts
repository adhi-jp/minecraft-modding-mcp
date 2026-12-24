import assert from "node:assert/strict";
import test from "node:test";

import type { DirectionIndex, LookupTargets, PairKey } from "../../src/mapping/internal-types.ts";
import { getSimpleLookup } from "../../src/mapping/parsers/symbol-records.ts";
import { countIndexEntries, parseTinyMappingsInto, type TinyRowSet } from "../../src/mapping/parsers/tiny.ts";

const header = "tiny\t2\t0\tofficial\tmojang\tintermediary\tnamed";
const owner = "c\ta\tgame/Block\tclass_1\tgame/Cube";
const field = "\tf\tI\tb\tsize\tfield_1\twidth";
const method = "\tm\t()I\tb\tgetSize\tmethod_1\tgetWidth";
const full = [header, owner, field, method].join("\n");
const subset = [
  "tiny\t2\t0\tofficial\tyarn\tintermediary",
  "c\ta\tgame/Cube\tclass_1",
  "\tf\tI\tb\twidth\tfield_1",
  "\tm\t()I\tb\tgetWidth\tmethod_1"
].join("\n");

function snapshot(pairs: Map<PairKey, DirectionIndex>) {
  // Map and Set equality alone would miss a change in candidate order.
  const lookup = (entries: Map<string, LookupTargets>) =>
    [...entries].map(([key, targets]) => [key, [...targets]]);
  return [...pairs].map(([key, index]) => [
    key, lookup(index.exact), lookup(getSimpleLookup(index)), [...index.records]
  ]);
}

function compareLoad(bodies: string[], maxIndexEntries?: number) {
  const expected = new Map<PairKey, DirectionIndex>();
  const actual = new Map<PairKey, DirectionIndex>();
  const seenRows: TinyRowSet[] = [];
  for (const body of bodies) {
    const reference = parseTinyMappingsInto(expected, body, { maxIndexEntries });
    const result = parseTinyMappingsInto(actual, body, { maxIndexEntries, seenRows });
    assert.deepEqual(result, reference);
    assert.deepEqual(snapshot(actual), snapshot(expected));
    if (result.truncated) break;
  }
}

test("Loom preserves candidate order across repeated rows, changed names, owners and overloads", () => {
  compareLoad([
    full + "\n\n",
    full,
    full.replace("getWidth", "getLength"),
    full.replace("game/Block", "game/Stone"),
    full + "\n\tf\tI\tc\theight\tfield_2\ttall",
    full.replace("()I", "(I)I"),
    subset
  ]);
});

test("Loom registers missing namespace values and distinguishes fields from methods", () => {
  compareLoad([
    [header, owner, field, "\tf\tI\tx\tvalue\tfield_2"].join("\n"),
    [header, owner, "\tm\t\tb\tsize\tfield_1\twidth", "\tf\tI\tx\tvalue\tfield_2\tsecond"].join("\n"),
    [header, owner, "c\tc\tgame/Item\tclass_2", method].join("\n"),
    [header, "c\tc\tgame/Item\tclass_2\tgame/Tool", method].join("\n")
  ]);
});

test("repeated rows still count toward the index budget check interval", () => {
  const budget = parseTinyMappingsInto(new Map(), full).indexEntries + 1;
  const later = [header, owner, "\tf\tI\tz\textra\tfield_4\textra", ...Array(509).fill(field), "c\tz\tZ\tZ\tZ"];
  compareLoad([full, later.join("\n")], budget);
});

test("repeated classes, fields and methods bypass pair registration across namespace subsets", (t) => {
  const pairs = new Map<PairKey, DirectionIndex>();
  const seenRows: TinyRowSet[] = [];
  const options = { seenRows };
  parseTinyMappingsInto(pairs, full + "\n\n", options);
  assert.ok(countIndexEntries(pairs) > 0);
  const lookup = t.mock.method(pairs, "get");
  const sparse = [header, owner, field.replace("\tsize\t", "\t\t")].join("\n");
  const twoColumns = "tiny\t2\t0\tofficial\tintermediary\nc\ta\tclass_1\n\tm\t()I\tb\tmethod_1";
  for (const body of [full, subset, sparse, twoColumns]) {
    parseTinyMappingsInto(pairs, body, options);
    assert.equal(lookup.mock.callCount(), 0);
  }
  parseTinyMappingsInto(pairs, full.replace("getWidth", "getLength"), options);
  assert.ok(lookup.mock.callCount() > 0);
  lookup.mock.resetCalls();
  parseTinyMappingsInto(pairs, subset.replace("getWidth", "getLength"), options);
  assert.equal(lookup.mock.callCount(), 0);
});
