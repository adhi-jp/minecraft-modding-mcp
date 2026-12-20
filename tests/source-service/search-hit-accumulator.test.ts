import assert from "node:assert/strict";
import test from "node:test";

import {
  createSearchHitAccumulator,
  type SearchCursorPayload,
  type SearchSourceHit
} from "../../src/search-hit-accumulator.ts";

function makeHit(
  filePath: string,
  score: number,
  symbolName?: string,
  line = 1
): SearchSourceHit {
  return {
    filePath,
    score,
    matchedIn: "content",
    reasonCodes: [],
    symbol: symbolName
      ? {
          symbolKind: "method",
          symbolName,
          line
        }
      : undefined
  };
}

test("SearchHitAccumulator keeps only top limit+1 hits while counting total matches", () => {
  const acc = createSearchHitAccumulator(2, undefined);

  acc.add(makeHit("z/Z.java", 1));
  acc.add(makeHit("a/A.java", 100));
  acc.add(makeHit("b/B.java", 90));
  acc.add(makeHit("c/C.java", 80));

  const finalized = acc.finalize();
  assert.equal(finalized.page.length, 2);
  assert.deepEqual(
    finalized.page.map((hit) => [hit.filePath, hit.score]),
    [
      ["a/A.java", 100],
      ["b/B.java", 90]
    ]
  );
  assert.equal(finalized.nextCursorHit?.filePath, "b/B.java");
});

test("SearchHitAccumulator keeps top hits even when better matches arrive after heap is full", () => {
  const acc = createSearchHitAccumulator(2, undefined);

  acc.add(makeHit("0.java", 2));
  acc.add(makeHit("1.java", 4));
  assert.equal(acc.add(makeHit("2.java", 0)), true);
  assert.equal(acc.add(makeHit("3.java", 0)), false);
  assert.equal(acc.add(makeHit("4.java", 5)), true);
  acc.add(makeHit("5.java", 3));

  const finalized = acc.finalize();
  assert.deepEqual(
    finalized.page.map((hit) => [hit.filePath, hit.score]),
    [
      ["4.java", 5],
      ["1.java", 4]
    ]
  );
});

test("SearchHitAccumulator applies cursor filtering before pagination", () => {
  const cursor: SearchCursorPayload = {
    score: 90,
    filePath: "b/B.java",
    symbolName: "",
    line: 1
  };
  const acc = createSearchHitAccumulator(2, cursor);

  assert.equal(acc.add(makeHit("a/A.java", 100)), false);
  assert.equal(acc.add(makeHit("b/B.java", 90)), false);
  assert.equal(acc.add(makeHit("c/C.java", 90)), true);
  acc.add(makeHit("d/D.java", 80));

  const finalized = acc.finalize();
  assert.deepEqual(
    finalized.page.map((hit) => hit.filePath),
    ["c/C.java", "d/D.java"]
  );
  assert.equal(finalized.nextCursorHit, undefined);
});

test("SearchHitAccumulator finalize does not rely on Array.prototype.sort", () => {
  const acc = createSearchHitAccumulator(3, undefined);

  acc.add(makeHit("c/C.java", 70));
  acc.add(makeHit("a/A.java", 100));
  acc.add(makeHit("b/B.java", 80));
  acc.add(makeHit("d/D.java", 60));

  const originalSort = Array.prototype.sort;
  let sortCalls = 0;
  Array.prototype.sort = function patchedSort(...args: unknown[]) {
    sortCalls += 1;
    return originalSort.apply(this, args as [((a: unknown, b: unknown) => number)?]);
  };

  try {
    const finalized = acc.finalize();
    assert.deepEqual(
      finalized.page.map((hit) => [hit.filePath, hit.score]),
      [
        ["a/A.java", 100],
        ["b/B.java", 80],
        ["c/C.java", 70]
      ]
    );
  } finally {
    Array.prototype.sort = originalSort;
  }

  assert.equal(sortCalls, 0);
});
