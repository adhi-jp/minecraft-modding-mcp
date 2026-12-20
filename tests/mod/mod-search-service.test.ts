import assert from "node:assert/strict";
import { expectAppErrorCode } from "../helpers/expect-app-error.ts";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ERROR_CODES } from "../../src/errors.ts";
import type { DecompileModJarOutput } from "../../src/mod-decompile-service.ts";
import { ModSearchService } from "../../src/mod-search-service.ts";
import { regexBudgetDefaults } from "../../src/regex-budget.ts";
import { __getZipOpenCount } from "../../src/source-jar-reader.ts";
import { createJar } from "../helpers/zip.ts";

test("searchModSource sets truncated at limit and preserves first decompile warnings", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-search-"));
  const outputDir = join(root, "decompiled");
  const jarPath = join(root, "demo-mod.jar");
  await mkdir(join(outputDir, "com/example"), { recursive: true });
  await createJar(jarPath, {
    "com/example/Foo.class": Buffer.alloc(4)
  });
  await writeFile(
    join(outputDir, "com/example/Foo.java"),
    [
      "package com.example;",
      "public class Foo {",
      "  void a() {",
      '    String value = "needle";',
      "  }",
      "  void b() {",
      '    String value = "needle";',
      "  }",
      "}"
    ].join("\n"),
    "utf8"
  );

  let decompileCalls = 0;
  const decompileStub = {
    async decompileModJar(): Promise<DecompileModJarOutput> {
      decompileCalls += 1;
      return {
        modId: "demo",
        loader: "fabric",
        outputDir,
        fileCount: 1,
        files: ["com.example.Foo"],
        warnings: decompileCalls === 1 ? ["metadata unavailable"] : []
      };
    }
  };

  const service = new ModSearchService(decompileStub as any);
  const result = await service.searchModSource({
    jarPath,
    query: "needle",
    searchType: "content",
    limit: 1
  });

  assert.equal(result.hits.length, 1);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.warnings, ["metadata unavailable"]);
  assert.equal(decompileCalls, 1);
});

test("searchModSource stops scheduling later decompiled files once an earlier batch satisfies the limit", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-search-early-stop-"));
  const jarPath = join(root, "demo-mod.jar");
  await createJar(jarPath, {
    "com/example/Foo.class": Buffer.alloc(4)
  });

  const classNames = Array.from({ length: 20 }, (_, index) => `com.example.F${index}`);
  const decompileStub = {
    async decompileModJar(): Promise<DecompileModJarOutput> {
      return {
        modId: "demo",
        loader: "fabric",
        outputDir: root,
        fileCount: classNames.length,
        files: classNames,
        warnings: []
      };
    }
  };

  const service = new ModSearchService(decompileStub as any);
  const processedClassNames: string[] = [];
  (service as unknown as {
    readDecompiledClassFile: (outputDir: string, className: string) => Promise<string | undefined>;
  }).readDecompiledClassFile = async (_outputDir, className) => {
    processedClassNames.push(className);
    return className === classNames[0] ? '  String value = "needle";' : "";
  };

  const result = await service.searchModSource({
    jarPath,
    query: "needle",
    searchType: "content",
    limit: 1
  });

  assert.equal(result.hits.length, 1);
  assert.equal(result.truncated, true);
  assert.ok(processedClassNames.length < classNames.length, "expected early termination before scanning every file");
  assert.ok(!processedClassNames.includes(classNames.at(-1) ?? ""), "expected later files to remain unread");
});

test("searchModSource normalizes jarPath before decompile delegation", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-search-normalize-"));
  const jarPath = join(root, "demo.jar");
  const symlinkPath = join(root, "demo-link.jar");
  await createJar(jarPath, {
    "com/example/Demo.class": Buffer.alloc(4)
  });
  await symlink(jarPath, symlinkPath);

  const delegatedJarPaths: string[] = [];
  const decompileStub = {
    async decompileModJar(input: { jarPath: string }): Promise<DecompileModJarOutput> {
      delegatedJarPaths.push(input.jarPath);
      return {
        modId: "demo",
        loader: "fabric",
        outputDir: root,
        fileCount: 0,
        files: [],
        warnings: []
      };
    }
  };

  const service = new ModSearchService(decompileStub as any);
  const result = await service.searchModSource({
    jarPath: symlinkPath,
    query: "Demo"
  });

  assert.equal(result.totalHits, 0);
  assert.deepEqual(delegatedJarPaths, [realpathSync(jarPath)]);
});

test("class-only mod search keeps name order over multiple batches without reading Java bodies", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-search-names-"));
  const jarPath = join(root, "demo.jar");
  await createJar(jarPath, {
    "com/example/Foo.java": "class Foo {}",
    "com/example/Foo.class": Buffer.alloc(4),
    "fabric.mod.json": JSON.stringify({ id: "demo", version: "1.0" })
  });
  const names = Array.from({ length: 600 }, (_, i) => `com.example.File${i}`);
  const service = new ModSearchService(buildDecompiledStub(root, names) as any);
  (service as any).readDecompiledClassFile = () => assert.fail("class search must use names alone");
  const opens = __getZipOpenCount();
  const result = await service.searchModSource({ jarPath, searchType: "class", query: "^File(1|303|588|599)$", limit: 3 });
  assert.equal(__getZipOpenCount() - opens, 1, "routing a mixed jar needs only the directory, not mod metadata");
  assert.deepEqual(result.hits.map((hit) => hit.name), [names[1], names[303], names[588]]);
  assert.equal(result.truncated, true);
});

test("searchModSource rejects overly long queries", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-search-query-limit-"));
  const jarPath = join(root, "demo.jar");
  await createJar(jarPath, {
    "com/example/Demo.class": Buffer.alloc(4)
  });

  const decompileStub = {
    async decompileModJar(): Promise<DecompileModJarOutput> {
      return {
        modId: "demo",
        loader: "fabric",
        outputDir: root,
        fileCount: 0,
        files: [],
        warnings: []
      };
    }
  };

  const service = new ModSearchService(decompileStub as any);
  await assert.rejects(
    () =>
      service.searchModSource({
        jarPath,
        query: "a".repeat(201)
      }),
    /max length/
  );
});

test("searchModSource clamps limit to strict upper bound", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-search-limit-clamp-"));
  const outputDir = join(root, "decompiled");
  const jarPath = join(root, "demo-mod.jar");
  await mkdir(join(outputDir, "com/example"), { recursive: true });
  await createJar(jarPath, {
    "com/example/Foo.class": Buffer.alloc(4)
  });

  const repeatedLines = Array.from({ length: 260 }, (_, index) => `  void m${index}() { String value = "needle"; }`);
  await writeFile(
    join(outputDir, "com/example/Foo.java"),
    ["package com.example;", "public class Foo {", ...repeatedLines, "}"].join("\n"),
    "utf8"
  );

  const decompileStub = {
    async decompileModJar(): Promise<DecompileModJarOutput> {
      return {
        modId: "demo",
        loader: "fabric",
        outputDir,
        fileCount: 1,
        files: ["com.example.Foo"],
        warnings: []
      };
    }
  };

  const service = new ModSearchService(decompileStub as any);
  const result = await service.searchModSource({
    jarPath,
    query: "needle",
    searchType: "content",
    limit: 999
  });

  assert.equal(result.hits.length, 200);
  assert.equal(result.truncated, true);
  assert.ok(result.warnings.some((warning) => warning.includes("clamped to 200")));
});

test("searchModSource searches source jars directly without decompile", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-search-source-jar-"));
  const jarPath = join(root, "demo-sources.jar");
  await createJar(jarPath, {
    "com/example/Foo.java": [
      "package com.example;",
      "public class Foo {",
      "  void run() {",
      '    String value = "needle";',
      "  }",
      "}"
    ].join("\n")
  });

  let decompileCalls = 0;
  const decompileStub = {
    config: { maxContentBytes: 1_000_000 },
    async decompileModJar(): Promise<DecompileModJarOutput> {
      decompileCalls += 1;
      return {
        modId: "demo",
        loader: "unknown",
        outputDir: root,
        fileCount: 0,
        files: [],
        warnings: []
      };
    }
  };

  const service = new ModSearchService(decompileStub as any);
  const result = await service.searchModSource({
    jarPath,
    query: "needle",
    searchType: "content",
    limit: 10
  });

  assert.equal(decompileCalls, 0);
  assert.equal(result.totalHits, 1);
  assert.equal(result.hits[0]?.file, "com/example/Foo.java");
  assert.ok(result.warnings.some((warning) => warning.includes("source jar")));
});

test("searchModSource reports truncated with totalHits equal to returned hits when a source jar hits the limit mid-file", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-search-source-limit-"));
  const jarPath = join(root, "demo-sources.jar");
  await createJar(jarPath, {
    "com/example/Foo.java": [
      "package com.example;",
      "public class Foo {",
      '  String a = "needle";',
      '  String b = "needle";',
      '  String c = "needle";',
      "}"
    ].join("\n")
  });

  const service = new ModSearchService({ config: { maxContentBytes: 1_000_000 } } as any);
  const result = await service.searchModSource({
    jarPath,
    query: "needle",
    searchType: "content",
    limit: 2
  });

  assert.equal(result.hits.length, 2);
  assert.equal(result.totalHits, result.hits.length);
  assert.equal(result.truncated, true);
});

test("searchModSource leaves truncated false when the only source jar hit is on the last line of the last entry", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-search-source-last-line-"));
  const jarPath = join(root, "demo-sources.jar");
  await createJar(jarPath, {
    "com/example/Foo.java": ["package com.example;", "public class Foo {}"].join("\n"),
    "com/example/Bar.java": ["package com.example;", "public class Bar {}", "// needle"].join("\n")
  });

  const service = new ModSearchService({ config: { maxContentBytes: 1_000_000 } } as any);
  const result = await service.searchModSource({
    jarPath,
    query: "needle",
    searchType: "content",
    limit: 1
  });

  assert.equal(result.hits.length, 1);
  assert.equal(result.hits[0]?.line, 3);
  assert.equal(result.totalHits, 1);
  assert.equal(result.truncated, false);
});

test("a source search preserves a filled page when a later entry is unreadable", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-search-page-"));
  const jarPath = join(root, "demo-sources.jar");
  await createJar(jarPath, {
    "First.java": "// First",
    "Second.java": "// Second",
    "Broken.java": Buffer.from([0xff])
  });
  const service = new ModSearchService({ config: { maxContentBytes: 1024 } } as any);
  for (const searchType of ["class", "content"] as const) {
    const reply = await service.searchModSource({ jarPath, query: "First", searchType, limit: 1 });
    assert.deepEqual(reply.hits.map((hit) => hit.file), ["First.java"]);
    assert.equal(reply.truncated, true);
    await assert.rejects(service.searchModSource({ jarPath, query: "First", searchType, limit: 2 }), /not valid UTF-8/);
    const last = await service.searchModSource({ jarPath, query: "Second", searchType, limit: 1 });
    assert.deepEqual(last.hits.map((hit) => hit.file), ["Second.java"]);
    assert.equal(last.truncated, true);
  }
});

test("a source page filled at the batch boundary survives a failed next read", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-search-last-in-batch-"));
  const jarPath = join(root, "demo-sources.jar");
  const entries = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`File${i}.java`, "// valid"]));
  await createJar(jarPath, { ...entries, "Broken.java": Buffer.from([0xff]) });
  const service = new ModSearchService({ config: { maxContentBytes: 1024 } } as any);
  const reply = await service.searchModSource({ jarPath, query: "File7", searchType: "class", limit: 1 });
  assert.deepEqual(reply.hits.map((hit) => hit.file), ["File7.java"]);
  assert.equal(reply.truncated, true);
});

test("searchModSource skips a source jar entry larger than the configured content limit", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-search-source-oversized-"));
  const jarPath = join(root, "demo-sources.jar");
  const small = ["package a;", "class S {} // needle"].join("\n");
  await createJar(jarPath, {
    "a/Big.java": ["package a;", "class B {} // needle", "// " + "x".repeat(200)].join("\n"),
    "a/S.java": small
  });

  const service = new ModSearchService({ config: { maxContentBytes: small.length } } as any);
  const result = await service.searchModSource({ jarPath, query: "needle", searchType: "content", limit: 10 });

  assert.deepEqual(
    result.hits.map((hit) => hit.file),
    ["a/S.java"],
    "the entry over the limit is not read; the one at the limit is"
  );
});

// ---------------------------------------------------------------------------
// Line classification, symbol-name extraction, query validation, and the
// invalid-regex literal fallback, all driven through searchModSource over a
// pre-decompiled (stubbed) output directory.
// ---------------------------------------------------------------------------

function buildDecompiledStub(outputDir: string, classNames: string[]): { decompileModJar(): Promise<DecompileModJarOutput> } {
  return {
    async decompileModJar(): Promise<DecompileModJarOutput> {
      return {
        modId: "demo",
        loader: "fabric",
        outputDir,
        fileCount: classNames.length,
        files: classNames,
        warnings: []
      };
    }
  };
}

test("searchModSource classifies and names method hits", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-search-method-"));
  const outputDir = join(root, "decompiled");
  const jarPath = join(root, "demo.jar");
  await mkdir(join(outputDir, "com/example"), { recursive: true });
  await createJar(jarPath, { "com/example/Foo.class": Buffer.alloc(4) });
  await writeFile(
    join(outputDir, "com/example/Foo.java"),
    [
      "package com.example;",
      "public class Foo {",
      "  public void runMethod() {",
      "    int x = 0;",
      "  }",
      "}"
    ].join("\n"),
    "utf8"
  );

  const service = new ModSearchService(buildDecompiledStub(outputDir, ["com.example.Foo"]) as any);
  const result = await service.searchModSource({
    jarPath,
    query: "runMethod",
    searchType: "method",
    limit: 10
  });

  assert.equal(result.hits.length, 1);
  assert.equal(result.hits[0]?.type, "method");
  assert.equal(result.hits[0]?.name, "runMethod");
});

test("searchModSource classifies and names field hits", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-search-field-"));
  const outputDir = join(root, "decompiled");
  const jarPath = join(root, "demo.jar");
  await mkdir(join(outputDir, "com/example"), { recursive: true });
  await createJar(jarPath, { "com/example/Foo.class": Buffer.alloc(4) });
  await writeFile(
    join(outputDir, "com/example/Foo.java"),
    [
      "package com.example;",
      "public class Foo {",
      "  private int fieldValue = compute();",
      "}"
    ].join("\n"),
    "utf8"
  );

  const service = new ModSearchService(buildDecompiledStub(outputDir, ["com.example.Foo"]) as any);
  const result = await service.searchModSource({
    jarPath,
    query: "fieldValue",
    searchType: "field",
    limit: 10
  });

  assert.equal(result.hits.length, 1);
  assert.equal(result.hits[0]?.type, "field");
  assert.equal(result.hits[0]?.name, "fieldValue");
});

async function searchDeclarationLine(
  declaration: string,
  query: string,
  searchType: "method" | "field" | "content" | "all"
) {
  const root = await mkdtemp(join(tmpdir(), "mod-search-decl-"));
  const outputDir = join(root, "decompiled");
  const jarPath = join(root, "demo.jar");
  await mkdir(join(outputDir, "com/example"), { recursive: true });
  await createJar(jarPath, { "com/example/Foo.class": Buffer.alloc(4) });
  await writeFile(
    join(outputDir, "com/example/Foo.java"),
    ["package com.example;", "public class Foo {", declaration, "}"].join("\n"),
    "utf8"
  );
  const service = new ModSearchService(buildDecompiledStub(outputDir, ["com.example.Foo"]) as any);
  return service.searchModSource({ jarPath, query, searchType, limit: 10 });
}

const FIELD_DECLARATIONS: Array<{ label: string; line: string; name: string }> = [
  {
    label: "a type-use annotation in decompiled code",
    line: "  private static final @Nullable MethodHandle UNTRACK = Util.make();",
    name: "UNTRACK"
  },
  {
    label: "a qualified annotation with arguments",
    line: '  protected @example.Tag("()") int count;',
    name: "count"
  },
  {
    label: "an annotation on the array dimension",
    line: "  private final String @Nullable [] args;",
    name: "args"
  },
  {
    label: "an inner type of a generic outer type",
    line: "  private final CachedParseState<S>.Silent silent = new CachedParseState.Silent();",
    name: "silent"
  },
  {
    label: "a multi-argument generic type with an initializer",
    line: "  private final Map<String, Integer> cache = new HashMap<>();",
    name: "cache"
  },
  {
    label: "a multi-argument generic type without an initializer",
    line: "  private final Map<String, Integer> cache;",
    name: "cache"
  },
  {
    label: "a nested generic type with a lambda initializer",
    line: "  public static final Supplier<Map<ResourceLocation, Block>> BLOCKS = () -> null;",
    name: "BLOCKS"
  },
  {
    label: "a qualified generic type with array pairs",
    line: "  protected java.util.Map<String, int[]>[] tables;",
    name: "tables"
  },
  {
    label: "a volatile modifier",
    line: "  private volatile int counter;",
    name: "counter"
  },
  {
    label: "a transient modifier",
    line: "  private transient String label = null;",
    name: "label"
  },
  {
    label: "an anonymous class initializer",
    line: "  private final Runnable task = new Runnable() {",
    name: "task"
  }
];

for (const { label, line, name } of FIELD_DECLARATIONS) {
  test(`searchModSource classifies a field declaration with ${label}`, async () => {
    const asField = await searchDeclarationLine(line, name, "field");
    assert.equal(asField.hits.length, 1);
    assert.equal(asField.hits[0]?.type, "field");
    assert.equal(asField.hits[0]?.name, name);

    const asMethod = await searchDeclarationLine(line, name, "method");
    assert.equal(asMethod.hits.length, 0);
  });
}

const METHOD_DECLARATIONS: Array<{ label: string; line: string; name: string }> = [
  {
    label: "an annotation with arguments before the return type",
    line: '  public @Tag("test") String title() {',
    name: "title"
  },
  {
    label: "a generic return type",
    line: "  public Map<A, B> get() {",
    name: "get"
  },
  {
    label: "a generic method with type parameters",
    line: "  public static <T> List<T> of(T a) {",
    name: "of"
  }
];

for (const { label, line, name } of METHOD_DECLARATIONS) {
  test(`searchModSource keeps a method declaration with ${label} as a method`, async () => {
    const asMethod = await searchDeclarationLine(line, name, "method");
    assert.equal(asMethod.hits.length, 1);
    assert.equal(asMethod.hits[0]?.type, "method");
    assert.equal(asMethod.hits[0]?.name, name);

    const asField = await searchDeclarationLine(line, name, "field");
    assert.equal(asField.hits.length, 0);
  });
}

test("searchModSource leaves a declaration that does not start with an access modifier as content", async () => {
  const line = "  static private final List<String> names;";
  const asField = await searchDeclarationLine(line, "names", "field");
  assert.equal(asField.hits.length, 0);
  const asContent = await searchDeclarationLine(line, "names", "content");
  assert.equal(asContent.hits.length, 1);
  assert.equal(asContent.hits[0]?.type, "content");
});

test("record headers and type declarations with calls on the same line stay searchable as content", async () => {
  for (const line of [
    "  public static record Entry(@Nullable String title, int count) {}",
    "  public class Entry { public void initialize() {} }"
  ]) {
    const method = await searchDeclarationLine(line, "Entry", "method");
    assert.equal(method.hits.length, 0);
    const content = await searchDeclarationLine(line, "Entry", "content");
    assert.equal(content.hits[0]?.type, "content");
    assert.ok(content.hits[0]?.context?.includes(line));
  }
});

test("searchModSource preserves dollar signs in mixin field and method names", async () => {
  const field = await searchDeclarationLine("  private volatile int mod$value = init();", "value", "field");
  assert.deepEqual(field.hits.map((hit) => hit.name), ["mod$value"]);
  const method = await searchDeclarationLine("  public void mod$tick() {", "tick", "method");
  assert.deepEqual(method.hits.map((hit) => hit.name), ["mod$tick"]);
});

test("searchModSource leaves a local variable declaration without an access modifier as content", async () => {
  const line = "    Map<String, Integer> local = new HashMap<>();";
  const asContent = await searchDeclarationLine(line, "local", "content");
  assert.equal(asContent.hits.length, 1);
  assert.equal(asContent.hits[0]?.type, "content");
  const asField = await searchDeclarationLine(line, "local", "field");
  assert.equal(asField.hits.length, 0);
});

test("searchModSource classifies a very long line without catastrophic backtracking", async () => {
  const words = Array.from({ length: 7000 }, (_, index) => `w${index % 10}`).join(" ");
  const longLine = `  public ${words} needle`;
  assert.ok(longLine.length >= 20000);

  // Warm up the jar and stub path so the timing below measures matching only.
  await searchDeclarationLine("  int warm;", "warm", "all");

  for (const declaration of [longLine, `${longLine}(`]) {
    const startedAt = performance.now();
    const result = await searchDeclarationLine(declaration, "needle", "all");
    const elapsedMs = performance.now() - startedAt;
    assert.equal(result.hits.length, 1);
    assert.ok(elapsedMs < 100, `classifying a long line took ${elapsedMs.toFixed(1)} ms`);
  }
});

test("searchModSource falls back to literal matching for invalid regex queries", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-search-bad-regex-"));
  const outputDir = join(root, "decompiled");
  const jarPath = join(root, "demo.jar");
  await mkdir(join(outputDir, "com/example"), { recursive: true });
  await createJar(jarPath, { "com/example/Foo.class": Buffer.alloc(4) });
  await writeFile(
    join(outputDir, "com/example/Foo.java"),
    [
      "package com.example;",
      "public class Foo {",
      "  String s = foo(bar);",
      "}"
    ].join("\n"),
    "utf8"
  );

  // "foo(" is not a valid standalone regex (unterminated group); buildRegex must
  // escape it and match the literal text rather than throwing or returning none.
  const service = new ModSearchService(buildDecompiledStub(outputDir, ["com.example.Foo"]) as any);
  const result = await service.searchModSource({
    jarPath,
    query: "foo(",
    searchType: "content",
    limit: 10
  });

  assert.equal(result.hits.length, 1);
  assert.equal(result.hits[0]?.type, "content");
  assert.equal(result.hits[0]?.name, "com.example.Foo");
});

test("searchModSource rejects empty queries with INVALID_INPUT", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-search-empty-query-"));
  const jarPath = join(root, "demo.jar");
  await createJar(jarPath, { "com/example/Foo.class": Buffer.alloc(4) });

  const service = new ModSearchService(buildDecompiledStub(root, []) as any);
  await assert.rejects(
    () => service.searchModSource({ jarPath, query: "   " }),
    expectAppErrorCode(ERROR_CODES.INVALID_INPUT)
  );
});

/**
 * `(\w+\s*)+\(` backtracks exponentially over a run of word characters that
 * no `(` follows: over 26 of them it runs for seconds unaided.
 */
const CATASTROPHIC_REGEX = "(\\w+\\s*)+\\(";
const WORD_RUN = "a".repeat(26);
const REGEX_TEST_BUDGET_MS = 200;
const REGEX_BUDGET_SLACK_MS = 2_000;

for (const searchType of ["class", "content"] as const) {
  test(`searchModSource fails a regex that exceeds its time budget on a decompiled jar (searchType ${searchType})`, async () => {
    const root = await mkdtemp(join(tmpdir(), "mod-search-regex-budget-"));
    const outputDir = join(root, "decompiled");
    const jarPath = join(root, "demo.jar");
    await mkdir(join(outputDir, "budget"), { recursive: true });
    await createJar(jarPath, { [`budget/${WORD_RUN}.class`]: Buffer.alloc(4) });
    await writeFile(join(outputDir, `budget/${WORD_RUN}.java`), `package budget;\n\nclass ${WORD_RUN} {\n}\n`, "utf8");

    const saved = regexBudgetDefaults.totalMs;
    regexBudgetDefaults.totalMs = REGEX_TEST_BUDGET_MS;
    try {
      const service = new ModSearchService(buildDecompiledStub(outputDir, [`budget.${WORD_RUN}`]) as any);
      const startedAt = performance.now();
      await assert.rejects(
        () => service.searchModSource({ jarPath, query: CATASTROPHIC_REGEX, searchType }),
        expectAppErrorCode(ERROR_CODES.INVALID_INPUT, { reason: "regex-budget-exceeded", budgetMs: REGEX_TEST_BUDGET_MS })
      );
      const elapsedMs = performance.now() - startedAt;
      assert.ok(elapsedMs < REGEX_TEST_BUDGET_MS + REGEX_BUDGET_SLACK_MS, `stopped after ${elapsedMs.toFixed(0)} ms`);
    } finally {
      regexBudgetDefaults.totalMs = saved;
    }
  });
}

/** A class whose fourth line, `void tick() {}`, the catastrophic pattern matches at once. */
const QUICK_MATCH_SOURCE = "package budget;\n\nclass First {\n  void tick() {}\n}\n";
const SLOW_SOURCE = `package budget;\n\nclass ${WORD_RUN} {\n}\n`;

test("searchModSource stops a decompiled batch at the limit before a later file can exhaust the regex budget", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-search-regex-budget-stop-"));
  const outputDir = join(root, "decompiled");
  const jarPath = join(root, "demo.jar");
  await mkdir(join(outputDir, "budget"), { recursive: true });
  await createJar(jarPath, { "budget/First.class": Buffer.alloc(4) });
  await writeFile(join(outputDir, "budget/First.java"), QUICK_MATCH_SOURCE, "utf8");
  await writeFile(join(outputDir, `budget/${WORD_RUN}.java`), SLOW_SOURCE, "utf8");

  const saved = regexBudgetDefaults.totalMs;
  regexBudgetDefaults.totalMs = REGEX_TEST_BUDGET_MS;
  try {
    // Both files fall in the same read batch; the slow one comes second.
    const service = new ModSearchService(buildDecompiledStub(outputDir, ["budget.First", `budget.${WORD_RUN}`]) as any);
    const result = await service.searchModSource({ jarPath, query: CATASTROPHIC_REGEX, searchType: "content", limit: 1 });
    assert.deepEqual(result.hits.map((hit) => [hit.file, hit.line]), [["budget/First.java", 4]]);
    assert.equal(result.truncated, true);
  } finally {
    regexBudgetDefaults.totalMs = saved;
  }
});

test("searchModSource stops a sources-jar batch at the limit before a later entry can exhaust the regex budget", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-search-regex-budget-stop-src-"));
  const jarPath = join(root, "demo-sources.jar");
  await createJar(jarPath, {
    "budget/First.java": QUICK_MATCH_SOURCE,
    [`budget/${WORD_RUN}.java`]: SLOW_SOURCE
  });

  const saved = regexBudgetDefaults.totalMs;
  regexBudgetDefaults.totalMs = REGEX_TEST_BUDGET_MS;
  try {
    const service = new ModSearchService({ config: { maxContentBytes: 1_000_000 } } as any);
    const result = await service.searchModSource({ jarPath, query: CATASTROPHIC_REGEX, searchType: "content", limit: 1 });
    assert.deepEqual(result.hits.map((hit) => [hit.file, hit.line]), [["budget/First.java", 4]]);
    assert.equal(result.truncated, true);
  } finally {
    regexBudgetDefaults.totalMs = saved;
  }
});

/** Lines the query `tick` matches, in this order: content, method, content (no access modifier), method, method. */
const MIXED_TICK_SOURCE = [
  "package mixed;",
  "class Mixed {",
  "  // tick counter",
  "  public void tick() {}",
  "  int tickCount = 0;",
  "  public void tickLater() {}",
  "  public void tickLast() {}",
  "}"
].join("\n");

test("searchModSource skips matches of another line type and still stops at the limit (decompiled and sources jar)", async () => {
  const root = await mkdtemp(join(tmpdir(), "mod-search-mixed-types-"));
  const outputDir = join(root, "decompiled");
  const jarPath = join(root, "demo.jar");
  const sourcesPath = join(root, "demo-sources.jar");
  await mkdir(join(outputDir, "mixed"), { recursive: true });
  await createJar(jarPath, { "mixed/Mixed.class": Buffer.alloc(4) });
  await writeFile(join(outputDir, "mixed/Mixed.java"), MIXED_TICK_SOURCE, "utf8");
  await createJar(sourcesPath, { "mixed/Mixed.java": MIXED_TICK_SOURCE });

  const decompiled = new ModSearchService(buildDecompiledStub(outputDir, ["mixed.Mixed"]) as any);
  const sources = new ModSearchService({ config: { maxContentBytes: 1_000_000 } } as any);
  for (const service of [decompiled, sources]) {
    const jar = service === decompiled ? jarPath : sourcesPath;
    const two = await service.searchModSource({ jarPath: jar, query: "tick", searchType: "method", limit: 2 });
    assert.deepEqual(two.hits.map((hit) => [hit.name, hit.line]), [["tick", 4], ["tickLater", 6]]);
    assert.equal(two.truncated, true);
    const all = await service.searchModSource({ jarPath: jar, query: "tick", searchType: "method", limit: 10 });
    assert.deepEqual(all.hits.map((hit) => [hit.name, hit.line]), [["tick", 4], ["tickLater", 6], ["tickLast", 7]]);
    assert.equal(all.truncated, false);
    const content = await service.searchModSource({ jarPath: jar, query: "tick", searchType: "content", limit: 10 });
    assert.deepEqual(content.hits.map((hit) => hit.line), [3, 5]);
  }
});
