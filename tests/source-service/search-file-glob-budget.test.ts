/**
 * The time budget of a complex fileGlob. A glob with three or more
 * variable-width wildcards, or one read as brace alternation, tests paths in
 * batches under one budget per search call; when the budget runs out the call
 * fails with ERR_INVALID_INPUT naming fileGlob. A simpler glob tests paths
 * directly and starts no budget run.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { ERROR_CODES, isAppError } from "../../src/errors.ts";
import { RegexBudget, regexBudgetDefaults } from "../../src/regex-budget.ts";
import { SourceService, type SearchClassSourceInput } from "../../src/source-service.ts";
import { seedIndexedArtifact, type ArtifactSeed } from "../helpers/seed-artifact.ts";
import { buildTestConfig } from "../helpers/test-config.ts";
import { withTempDir } from "../helpers/temp-dir.ts";

const TEST_BUDGET_MS = 200;
/** Generous slack over the budget for a loaded test machine. */
const SLACK_MS = 2_000;

/**
 * Sixteen `**\/` before a file name. A path of ten directories that does not
 * end in that name makes the compiled glob backtrack for about a tenth of a
 * second; `Match.java` at the root matches at once.
 */
const BACKTRACKING_GLOB = `${"**/".repeat(16)}Match.java`;
/**
 * The same backtracking glob as one alternative of a brace group. Its literal
 * reading fails at the first character of every indexed path, so the probe
 * settles on alternation, which selects `Match.java` first.
 */
const BACKTRACKING_ALTERNATION_GLOB = `{Match,${"**/".repeat(16)}Match}.java`;
const MATCH_PATH = "Match.java";
const SLOW_PATH_COUNT = 12;
const SLOW_PATHS = Array.from(
  { length: SLOW_PATH_COUNT },
  (_, index) => `${"s/".repeat(10)}Slow${String(index).padStart(2, "0")}.java`
);

function sourceOf(className: string): string {
  return `class ${className} {\n  int globneedle;\n}\n`;
}

function classNameOf(filePath: string): string {
  return filePath.slice(filePath.lastIndexOf("/") + 1, -".java".length);
}

/**
 * `Match.java` sorts before every other path, so the scope probe finds a path
 * the glob selects at once; every later path makes the glob backtrack. Every
 * file holds the text token, a field symbol and `java` in its path, so each
 * search below has every file as a candidate.
 */
const BACKTRACKING_ARTIFACT: ArtifactSeed = {
  artifactId: "glob-budget-backtracking",
  origin: "local-jar",
  requestedMapping: "obfuscated",
  mappingApplied: "obfuscated",
  qualityFlags: [],
  files: [MATCH_PATH, ...SLOW_PATHS].map((filePath) => ({ filePath, content: sourceOf(classNameOf(filePath)) })),
  symbols: [MATCH_PATH, ...SLOW_PATHS].map((filePath) => ({
    filePath,
    symbolKind: "field",
    symbolName: "globneedle",
    line: 2
  }))
};

/** Paths for the reading of simple and complex globs. */
const PLAIN_PATHS = ["net/a/b/Plain.java", "net/a/x/Other.java", "lit/{p,q}.java"];
const PLAIN_ARTIFACT: ArtifactSeed = {
  artifactId: "glob-budget-plain",
  origin: "local-jar",
  requestedMapping: "obfuscated",
  mappingApplied: "obfuscated",
  qualityFlags: [],
  files: PLAIN_PATHS.map((filePath) => ({ filePath, content: sourceOf(classNameOf(filePath).replace(/\W/g, "_")) })),
  symbols: PLAIN_PATHS.map((filePath) => ({ filePath, symbolKind: "field", symbolName: "globneedle", line: 2 }))
};

type SearchCase = { name: string; input: Omit<SearchClassSourceInput, "artifactId" | "scope"> };

/** One search per glob consumer of each intent. */
const SEARCHES: SearchCase[] = [
  { name: "indexed text", input: { query: "globneedle", intent: "text" } },
  { name: "literal text scan", input: { query: "globneedle", intent: "text", queryMode: "literal" } },
  { name: "regex text scan", input: { query: "glob[n]eedle", intent: "text", match: "regex" } },
  { name: "indexed path", input: { query: ".java", intent: "path", match: "contains" } },
  { name: "regex path scan", input: { query: "\\.java$", intent: "path", match: "regex" } },
  { name: "indexed symbol", input: { query: "globneedle", intent: "symbol" } },
  { name: "regex symbol scan", input: { query: "^globneedle$", intent: "symbol", match: "regex" } }
];

async function withService<T>(body: (service: SourceService) => Promise<T>): Promise<T> {
  return withTempDir("search-glob-budget-", async (root) => {
    const service = new SourceService(buildTestConfig(root));
    seedIndexedArtifact(service, BACKTRACKING_ARTIFACT);
    seedIndexedArtifact(service, PLAIN_ARTIFACT);
    return body(service);
  });
}

/** Runs `body` with the budgets of each new search call lowered to TEST_BUDGET_MS. */
async function withTestBudget<T>(body: () => Promise<T>): Promise<T> {
  const saved = regexBudgetDefaults.totalMs;
  regexBudgetDefaults.totalMs = TEST_BUDGET_MS;
  try {
    return await body();
  } finally {
    regexBudgetDefaults.totalMs = saved;
  }
}

/** Calls `run` and returns what it threw, or fails when it returned. */
async function rejection(run: () => Promise<unknown>, label: string): Promise<unknown> {
  try {
    const returned = await run();
    assert.fail(`${label}: the search returned ${JSON.stringify(returned)}`);
  } catch (caught) {
    if (caught instanceof assert.AssertionError) throw caught;
    return caught;
  }
}

function assertGlobBudgetError(caught: unknown, elapsedMs: number, label: string): void {
  assert.ok(isAppError(caught), `${label}: an AppError, got ${String(caught)}`);
  assert.equal(caught.code, ERROR_CODES.INVALID_INPUT, label);
  const details = caught.details as Record<string, unknown>;
  assert.equal(details.reason, "file-glob-budget-exceeded", label);
  assert.equal(details.budgetMs, TEST_BUDGET_MS, label);
  assert.deepEqual((details.fieldErrors as Array<{ path: string }>).map((entry) => entry.path), ["fileGlob"], label);
  assert.match(String(details.nextAction), /fewer wildcards/, label);
  assert.match(String(details.nextAction), /brace alternatives/, label);
  assert.match(caught.message, /fileGlob/, label);
  assert.ok(elapsedMs < TEST_BUDGET_MS + SLACK_MS, `${label}: stopped after ${elapsedMs.toFixed(0)} ms`);
}

/** Counts the budget runs of `run`, query and glob budgets together. */
async function countBudgetRuns(run: () => Promise<unknown>): Promise<number> {
  const original = RegexBudget.prototype.run;
  let runs = 0;
  RegexBudget.prototype.run = function <T>(this: RegexBudget, batch: () => T): T {
    runs += 1;
    return original.call(this, batch) as T;
  };
  try {
    await run();
  } finally {
    RegexBudget.prototype.run = original;
  }
  return runs;
}

function fallbackCount(service: SourceService): number {
  return service.getRuntimeMetrics().search_fallback_count;
}

test("a backtracking fileGlob that matches the first indexed path runs out of its budget in every search", async (t) => {
  await withService(async (service) => {
    // Positive control: with the default budget the probe passes and the glob selects Match.java.
    const control = await service.searchClassSource({
      artifactId: BACKTRACKING_ARTIFACT.artifactId,
      query: "globneedle",
      intent: "text",
      scope: { fileGlob: `**/**/${MATCH_PATH}` }
    });
    assert.deepEqual(control.hits.map((hit) => hit.filePath), [MATCH_PATH]);

    const alternationControl = await service.searchClassSource({
      artifactId: BACKTRACKING_ARTIFACT.artifactId,
      query: "globneedle",
      intent: "text",
      scope: { fileGlob: `{Match,**/**/Match}.java` }
    });
    assert.deepEqual(alternationControl.hits.map((hit) => hit.filePath), [MATCH_PATH]);

    await withTestBudget(async () => {
      for (const fileGlob of [BACKTRACKING_GLOB, BACKTRACKING_ALTERNATION_GLOB]) {
        for (const search of SEARCHES) {
          const label = `${search.name}, ${fileGlob === BACKTRACKING_GLOB ? "literal" : "alternation"} reading`;
          await t.test(label, async () => {
            const startedAt = performance.now();
            const caught = await rejection(() => service.searchClassSource({
              artifactId: BACKTRACKING_ARTIFACT.artifactId,
              ...search.input,
              scope: { fileGlob },
              limit: 20
            }), label);
            assertGlobBudgetError(caught, performance.now() - startedAt, label);
          });
        }
      }
    });
  });
});

test("a backtracking fileGlob that matches no indexed path runs out of its budget in the scope probe", async (t) => {
  // No indexed path ends in Nowhere.java, so the probe tests every path, in the
  // literal reading and, for the brace glob, again in the alternation reading.
  const cases = [
    { name: "literal reading", fileGlob: `${"**/".repeat(16)}Nowhere.java` },
    { name: "alternation reading", fileGlob: `{Nowhere,${"**/".repeat(16)}Nowhere}.java` }
  ];
  await withService(async (service) => {
    await withTestBudget(async () => {
      for (const { name, fileGlob } of cases) {
        await t.test(name, async () => {
          const startedAt = performance.now();
          const caught = await rejection(() => service.searchClassSource({
            artifactId: BACKTRACKING_ARTIFACT.artifactId,
            query: "globneedle",
            intent: "text",
            scope: { fileGlob },
            limit: 20
          }), name);
          assertGlobBudgetError(caught, performance.now() - startedAt, name);
        });
      }
    });
  });
});

test("an exhausted fileGlob budget is never turned into an empty page or a fallback scan", async (t) => {
  await withService(async (service) => {
    await withTestBudget(async () => {
      for (const queryMode of ["token", "auto"] as const) {
        await t.test(`indexed text search, queryMode ${queryMode}`, async () => {
          const fallbacksBefore = fallbackCount(service);
          const startedAt = performance.now();
          const caught = await rejection(() => service.searchClassSource({
            artifactId: BACKTRACKING_ARTIFACT.artifactId,
            query: "globneedle",
            intent: "text",
            queryMode,
            scope: { fileGlob: BACKTRACKING_GLOB },
            limit: 20
          }), queryMode);
          assertGlobBudgetError(caught, performance.now() - startedAt, queryMode);
          assert.equal(fallbackCount(service), fallbacksBefore, `${queryMode}: no fallback scan started`);
        });
      }
      await t.test("indexed path search", async () => {
        const fallbacksBefore = fallbackCount(service);
        const caught = await rejection(() => service.searchClassSource({
          artifactId: BACKTRACKING_ARTIFACT.artifactId,
          query: ".java",
          intent: "path",
          match: "contains",
          scope: { fileGlob: BACKTRACKING_GLOB },
          limit: 20
        }), "path");
        assert.equal((caught as { details?: { reason?: unknown } }).details?.reason, "file-glob-budget-exceeded");
        assert.equal(fallbackCount(service), fallbacksBefore, "path: no fallback scan started");
      });
    });
  });
});

test("a search after one that exhausted its fileGlob budget starts with a fresh budget", async () => {
  await withService(async (service) => {
    await withTestBudget(async () => {
      const caught = await rejection(() => service.searchClassSource({
        artifactId: BACKTRACKING_ARTIFACT.artifactId,
        query: "globneedle",
        intent: "text",
        scope: { fileGlob: BACKTRACKING_GLOB }
      }), "exhausted");
      assert.equal((caught as { details?: { reason?: unknown } }).details?.reason, "file-glob-budget-exceeded");
      const next = await service.searchClassSource({
        artifactId: PLAIN_ARTIFACT.artifactId,
        query: "globneedle",
        intent: "text",
        scope: { fileGlob: "*/*/*/Plain.java" }
      });
      assert.deepEqual(next.hits.map((hit) => hit.filePath), ["net/a/b/Plain.java"]);
    });
  });
});

test("only a fileGlob with three or more variable-width wildcards, or read as alternation, runs under the budget", async (t) => {
  const cases: Array<{ fileGlob: string; budgeted: boolean; expected: string[] }> = [
    { fileGlob: "net/**/*.java", budgeted: false, expected: ["net/a/b/Plain.java", "net/a/x/Other.java"] },
    { fileGlob: "**/**/Plain.java", budgeted: false, expected: ["net/a/b/Plain.java"] },
    // `***` is `**` followed by `*`: two wildcards.
    { fileGlob: "net/***/Plain.java", budgeted: false, expected: ["net/a/b/Plain.java"] },
    // `?` matches one character and does not count.
    { fileGlob: "net/?/?/*.java", budgeted: false, expected: ["net/a/b/Plain.java", "net/a/x/Other.java"] },
    // A brace glob whose literal reading matches a path is not read as alternation.
    { fileGlob: "lit/{p,q}.java", budgeted: false, expected: ["lit/{p,q}.java"] },
    { fileGlob: "*/*/*/Plain.java", budgeted: true, expected: ["net/a/b/Plain.java"] },
    { fileGlob: "net/**/**/**/Plain.java", budgeted: true, expected: ["net/a/b/Plain.java"] },
    { fileGlob: "net/a/{b,y}/Plain.java", budgeted: true, expected: ["net/a/b/Plain.java"] }
  ];
  await withService(async (service) => {
    for (const { fileGlob, budgeted, expected } of cases) {
      for (const search of SEARCHES.filter((entry) => entry.input.match !== "regex")) {
        await t.test(`${fileGlob} through ${search.name}`, async () => {
          let hits: string[] = [];
          const runs = await countBudgetRuns(async () => {
            const result = await service.searchClassSource({
              artifactId: PLAIN_ARTIFACT.artifactId,
              ...search.input,
              scope: { fileGlob },
              limit: 20
            });
            hits = [...new Set(result.hits.map((hit) => hit.filePath))].sort();
          });
          assert.deepEqual(hits, expected);
          if (budgeted) {
            assert.ok(runs > 0, `${fileGlob}: the glob ran under the budget`);
          } else {
            assert.equal(runs, 0, `${fileGlob}: the glob tested paths directly`);
          }
        });
      }
    }
  });
});

test("indexed symbol search narrows a complex literal glob before applying the candidate limit", async (t) => {
  await withTempDir("search-glob-symbol-window-", async (root) => {
    const service = new SourceService(buildTestConfig(root, { maxSearchHits: 20 }));
    const artifactId = "glob-symbol-window";
    const directory = "net/pkg_like";
    const outsideGlob = `${directory}/a/b/Decoy.java`;
    const insideGlob = `${directory}/z/b/TargetWidget.java`;
    // More symbols fail the glob than would fit in the smallest window (500)
    // plus its lookahead. They all sort ahead of the one passing symbol.
    const decoys = Array.from({ length: 501 }, (_, index) => `class Decoy${index} { int globneedle; }`);
    seedIndexedArtifact(service, {
      ...PLAIN_ARTIFACT,
      artifactId,
      files: [
        { filePath: outsideGlob, content: decoys.join("\n") },
        { filePath: insideGlob, content: sourceOf("TargetWidget") }
      ],
      symbols: [
        ...decoys.map((_, index) => ({
          filePath: outsideGlob, symbolKind: "field", symbolName: "globneedle", line: index + 1
        })),
        { filePath: insideGlob, symbolKind: "field", symbolName: "globneedle", line: 2 }
      ]
    });
    const stream = t.mock.method(service.symbolsRepo, "iterateScopedSymbols");
    const boundedLookup = t.mock.method(service.symbolsRepo, "findScopedSymbols");
    const result = await service.searchClassSource({
      artifactId,
      query: "globneedle",
      intent: "symbol",
      match: "exact",
      scope: { fileGlob: `${directory}/*/*/*Widget.java`, packagePrefix: "net.pkg_like", symbolKind: "field" }
    });

    assert.deepEqual(result.hits.map((hit) => hit.filePath), [insideGlob]);
    assert.ok(!(result.warnings ?? []).some((warning) => warning.includes("candidate window")));
    assert.equal(boundedLookup.mock.callCount(), 0);
    assert.equal(stream.mock.callCount(), 1);
    assert.equal(stream.mock.calls[0]?.arguments[0].filePathLike, "net/pkg\\_like/%");
  });
});

test("a paged text scan stops testing its complex glob once the byte budget cuts the scan", async (t) => {
  await withTempDir("search-glob-byte-cutoff-", async (root) => {
    const service = new SourceService(buildTestConfig(root, { searchScanMaxBytes: 1024 }));
    const artifactId = "glob-byte-cutoff";
    const first = "net/pkg/a/AWidget.java";
    const nonmatching = "net/pkg/a/AX.java";
    const skipped = "net/pkg/a/BWidget.java";
    const afterCutoff = "net/pkg/a/CWidget.java";
    seedIndexedArtifact(service, {
      ...PLAIN_ARTIFACT,
      artifactId,
      files: [
        { filePath: first, content: sourceOf("AWidget").padEnd(1024, " ") },
        { filePath: nonmatching, content: sourceOf("AX") },
        { filePath: skipped, content: sourceOf("BWidget") },
        { filePath: afterCutoff, content: sourceOf("CWidget") }
      ],
      symbols: []
    });
    const tests = t.mock.method(RegExp.prototype, "test");
    const result = await service.searchClassSource({
      artifactId,
      query: "globneedle",
      intent: "text",
      match: "regex",
      scope: { fileGlob: "net/*/*/*Widget.java" }
    });

    assert.deepEqual(result.hits.map((hit) => hit.filePath), [first]);
    assert.match(result.warnings?.join("\n") ?? "", /search scan budget of 1024 bytes reached/);
    const testedPaths = tests.mock.calls
      .filter((call) => call.this instanceof RegExp && call.this.source.endsWith("Widget\\.java$"))
      .map((call) => call.arguments[0]);
    assert.deepEqual(testedPaths, [first, first, nonmatching, skipped]);
  });
});

test("brace alternatives match their expanded globs when wildcard tokens cross the braces", async (t) => {
  const cases = [
    {
      pattern: "odd/pre*{*,word,}/Leaf.java",
      expansions: ["odd/pre**/Leaf.java", "odd/pre*word/Leaf.java", "odd/pre*/Leaf.java"],
      hits: ["odd/preLeaf.java", "odd/preOne/two/Leaf.java", "odd/preLine\nEnd/Leaf.java"],
      misses: ["odd/other/Leaf.java"]
    },
    {
      pattern: "even/pre**{*,word}/Leaf.java",
      expansions: ["even/pre***/Leaf.java", "even/pre**word/Leaf.java"],
      hits: ["even/pre/two/Leaf.java", "even/preword/Leaf.java"],
      misses: ["even/preLeaf.java"]
    },
    {
      pattern: "right/p{a*,b**,c***,d}*/Leaf.java",
      expansions: ["right/pa**/Leaf.java", "right/pb***/Leaf.java", "right/pc****/Leaf.java", "right/pd*/Leaf.java"],
      hits: ["right/paLeaf.java", "right/pbOne/Leaf.java", "right/pcLeaf.java", "right/pdLine\nOne/Leaf.java"],
      misses: ["right/pbLeaf.java", "right/paLine\nOne/Leaf.java"]
    },
    {
      pattern: "empty/*{,x}*/Leaf.java",
      expansions: ["empty/**/Leaf.java", "empty/*x*/Leaf.java"],
      hits: ["empty/Leaf.java", "empty/long/deep/Leaf.java", "empty/x\nY/Leaf.java"],
      misses: ["empty/Y\nY/Leaf.java"]
    }
  ];
  await withService(async (service) => {
    const artifactId = "glob-alternation-boundaries";
    const files = cases.flatMap(({ hits, misses }) => [...hits, ...misses]);
    seedIndexedArtifact(service, {
      ...PLAIN_ARTIFACT,
      artifactId,
      files: files.map((filePath) => ({ filePath, content: sourceOf("Leaf") })),
      symbols: []
    });
    const searchPaths = async (fileGlob: string): Promise<string[]> => {
      const result = await service.searchClassSource({
        artifactId,
        query: "Leaf.java",
        intent: "path",
        match: "contains",
        scope: { fileGlob }
      });
      return result.hits.map((hit) => hit.filePath).sort();
    };

    for (const { pattern, expansions, hits } of cases) {
      await t.test(pattern, async () => {
        const union = new Set<string>();
        for (const expansion of expansions) {
          for (const path of await searchPaths(expansion)) {
            union.add(path);
          }
        }
        assert.deepEqual([...union].sort(), [...hits].sort());
        assert.deepEqual(await searchPaths(pattern), [...union].sort());
      });
    }
  });
});
