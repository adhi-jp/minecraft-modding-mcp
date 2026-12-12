import assert from "node:assert/strict";
import test from "node:test";

import { enclosingSymbolFinder, findEnclosingSymbol } from "../../src/source/declaration-ranges.ts";
import { searchClassSource, type SearchClassSourceRequest } from "../../src/source/search.ts";
import { createResolvedSearchFixture, type SearchFixture } from "../helpers/source-service-search-fixtures.ts";

const MULTI_PATH = "pkg/Multi.java";
const MULTI_SOURCE = [
  "package pkg;", //                                   1
  "class Multi {", //                                  2
  "  int needleToken = 1; int needleToken2 = 2;", //   3
  "  void run() {", //                                 4
  "    use(NEEDLETOKEN);", //                          5
  "  }", //                                            6
  "  // needleToken", //                               7
  "}", //                                              8
  "// needleToken on the last line" //                 9 (no newline after it)
].join("\n");
const CRLF_PATH = "pkg/Crlf.java";
const FOLDED_PATH = "pkg/Folded.java";
const CRLF_SOURCE = ["package pkg;", "class Crlf {", "  int needleToken;", "  int needleToken2;", "}"].join("\r\n");

let fixturePromise: Promise<SearchFixture> | undefined;
function fixture(): Promise<SearchFixture> {
  fixturePromise ??= createResolvedSearchFixture({
    rootPrefix: "search-matching-lines-",
    jarBaseName: "matching-lines",
    sourceEntries: { [MULTI_PATH]: MULTI_SOURCE, [CRLF_PATH]: CRLF_SOURCE, [FOLDED_PATH]: "İİİİİİİİİ token\ntoken\ntoken" }
  });
  return fixturePromise;
}

async function search(request: Omit<SearchClassSourceRequest, "artifactId">) {
  const { service, resolved } = await fixture();
  return searchClassSource(service, { artifactId: resolved.artifactId, limit: 10, intent: "text", ...request });
}

async function hitOf(request: Omit<SearchClassSourceRequest, "artifactId">, filePath = MULTI_PATH) {
  const result = await search(request);
  const hit = result.hits.find((candidate) => candidate.filePath === filePath);
  assert.ok(hit, `${JSON.stringify(request)} hits ${filePath}`);
  return hit as typeof hit & { matchCount?: number; matches?: Array<{ line: number; context: string; enclosingSymbol?: unknown }> };
}

test("case folding that expands text keeps first and subsequent hits on their source lines", async () => {
  for (const queryMode of ["literal", "auto"] as const) {
    const hit = await hitOf({ query: "token", match: "prefix", queryMode, matchesPerFile: 3 }, FOLDED_PATH);
    assert.equal(hit.line, 1);
    assert.equal(hit.matchCount, 3);
    assert.deepEqual(hit.matches?.map((m) => m.line), [1, 2, 3]);
  }
  const multiline = await hitOf({ query: "token\ntoken", match: "contains", queryMode: "literal", matchesPerFile: 3 }, FOLDED_PATH);
  assert.deepEqual(multiline.matches?.map((m) => m.line), [1, 2]);
});

test("repeated text lookups on the same path use the current file and cover later matches", async () => {
  const path = "pkg/Mutable.java";
  const source = ["class Mutable {", "  int first;", "  int second;", "}"].join("\n");
  const { service, resolved } = await createResolvedSearchFixture({
    rootPrefix: "search-declarations-", jarBaseName: "mutable", sourceEntries: { [path]: source }
  });
  const lookup = async (query: string) => {
    const { hits } = await service.searchClassSource({ artifactId: resolved.artifactId, intent: "text", query });
    return hits[0]?.enclosingSymbol?.symbolName;
  };
  assert.equal(await lookup("first"), "first");
  assert.equal(await lookup("second"), "second");
  const edited = source.replace("int second;", "int renamed; // second");
  service.filesRepo.replaceFilesForArtifact(resolved.artifactId, [{
    filePath: path, content: edited, contentBytes: Buffer.byteLength(edited), contentHash: ""
  }]);
  assert.equal(await lookup("second"), "renamed");
});

test("without matchesPerFile a content hit keeps its first-match shape and carries no matches", async () => {
  for (const queryMode of ["auto", "literal"] as const) {
    const hit = await hitOf({ query: "needleToken", queryMode });
    assert.equal(hit.line, 3);
    assert.equal("matchCount" in hit, false, queryMode);
    assert.equal("matches" in hit, false, queryMode);
  }
});

test("matchesPerFile lists every distinct matching line under each matching rule and query mode", async () => {
  const cases: Array<{ request: Omit<SearchClassSourceRequest, "artifactId">; lines: number[] }> = [
    { request: { query: "needleToken" }, lines: [3, 5, 7, 9] },
    { request: { query: "needleToken", queryMode: "literal" }, lines: [3, 5, 7, 9] },
    { request: { query: "needleToken", match: "contains" }, lines: [3, 5, 7, 9] },
    { request: { query: "needleToken", match: "exact" }, lines: [3, 7, 9] },
    { request: { query: "needleToken", match: "exact", queryMode: "literal" }, lines: [3, 7, 9] },
    { request: { query: "needleToken\\d", match: "regex" }, lines: [3] },
    // Overlapping multiline matches count each starting line, including adjacent ones.
    { request: { query: "[^\\n]+\\n[^\\n]+", match: "regex" }, lines: [1, 2, 3, 4, 5, 6, 7, 8] },
    // A zero-width match still counts its line once and moves on.
    { request: { query: "(?=needleToken)", match: "regex" }, lines: [3, 5, 7, 9] },
    // A match that runs over a line break counts the line it starts on.
    { request: { query: "needleToken[\\s\\S]*?use", match: "regex" }, lines: [3] }
  ];
  for (const { request, lines } of cases) {
    const hit = await hitOf({ ...request, matchesPerFile: 50 });
    const label = JSON.stringify(request);
    assert.equal(hit.matchCount, lines.length, label);
    assert.deepEqual(hit.matches!.map((match) => match.line), lines, label);
    assert.equal(hit.matches![0]!.line, hit.line, `${label}: the first match is the hit's own line`);
    assert.equal(hit.matches![0]!.context, hit.context, label);
    assert.deepEqual(hit.matches![0]!.enclosingSymbol, hit.enclosingSymbol, label);
  }
});

test("each listed match carries its own context and enclosing declaration, capped at matchesPerFile", async () => {
  const hit = await hitOf({ query: "needleToken", matchesPerFile: 3 });
  assert.equal(hit.matchCount, 4);
  assert.deepEqual(hit.matches, [
    {
      line: 3,
      context: "class Multi {\n  int needleToken = 1; int needleToken2 = 2;\n  void run() {",
      enclosingSymbol: { symbolKind: "field", symbolName: "needleToken", startLine: 3, endLine: 3 }
    },
    {
      line: 5,
      context: "  void run() {\n    use(NEEDLETOKEN);\n  }",
      enclosingSymbol: { symbolKind: "method", symbolName: "run", startLine: 4, endLine: 6 }
    },
    {
      line: 7,
      context: "  }\n  // needleToken\n}",
      enclosingSymbol: { symbolKind: "class", symbolName: "Multi", startLine: 2, endLine: 8 }
    }
  ]);

  const last = await hitOf({ query: "needleToken on the last", match: "contains", matchesPerFile: 5 });
  assert.deepEqual(last.matches, [{ line: 9, context: "}\n// needleToken on the last line" }], "outside every declaration");

  const crlf = await hitOf({ query: "needleToken", matchesPerFile: 5 }, CRLF_PATH);
  assert.equal(crlf.matchCount, 2);
  assert.deepEqual(crlf.matches!.map((match) => [match.line, match.context]), [
    [3, "class Crlf {\r\n  int needleToken;\r\n  int needleToken2;\r"],
    [4, "  int needleToken;\r\n  int needleToken2;\r\n}"]
  ]);
});

test("an enclosingSymbolFinder reused over every line of a file answers each line as a fresh lookup does", () => {
  const sources: Record<string, string> = {
    [MULTI_PATH]: MULTI_SOURCE,
    [CRLF_PATH]: CRLF_SOURCE,
    "shapes/Record.java": [
      "package shapes;",
      "public record Record(",
      "    int x,",
      "    String y",
      ") {",
      "  static int z = 1;",
      "  record Inner(int a) {}",
      "}"
    ].join("\n"),
    "shapes/Nested.java": [
      "package shapes;",
      "enum Nested {",
      "  A(1) {",
      "    void m() {",
      "      work();",
      "    }",
      "  },",
      "  B(2);",
      "  Nested(int v) {",
      "  }",
      "  static class Inner {",
      "    abstract void first();",
      "    int c;",
      "  }",
      "}"
    ].join("\n")
  };
  for (const [filePath, content] of Object.entries(sources)) {
    const find = enclosingSymbolFinder(filePath, content);
    const lineCount = content.split("\n").length;
    for (let line = 1; line <= lineCount + 1; line += 1) {
      assert.deepEqual(find(line), findEnclosingSymbol(filePath, content, line), `${filePath}:${line}`);
    }
  }
});
