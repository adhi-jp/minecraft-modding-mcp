import assert from "node:assert/strict";
import test from "node:test";

import { createRepos, seedArtifact } from "../helpers/repos.ts";
import { seedFiles } from "../helpers/seed-files.ts";

import type { TestRepos } from "../helpers/repos.ts";

function seedDupSymbols(repos: TestRepos, artifactId: string): void {
  seedFiles(repos, artifactId, ["a/A.java", "a/B.java", "a/C.java"]);
  repos.symbols.replaceSymbolsForArtifact(artifactId, [
    { filePath: "a/A.java", symbolKind: "method", symbolName: "Dup", qualifiedName: "a.A.Dup", line: 10 },
    { filePath: "a/B.java", symbolKind: "method", symbolName: "Dup", qualifiedName: "a.B.Dup", line: 11 },
    { filePath: "a/C.java", symbolKind: "method", symbolName: "Dup", qualifiedName: "a.C.Dup", line: 12 }
  ]);
}

test("findScopedSymbols returns an empty page for a whitespace-only query", async () => {
  const repos = await createRepos();
  const artifactId = "artifact-scoped-blank";
  seedArtifact(repos.artifacts, artifactId);
  seedFiles(repos, artifactId, ["a/A.java"]);
  repos.symbols.replaceSymbolsForArtifact(artifactId, [
    { filePath: "a/A.java", symbolKind: "method", symbolName: "tick", qualifiedName: "a.A.tick", line: 2 }
  ]);

  const result = repos.symbols.findScopedSymbols({ artifactId, query: "   ", match: "contains", limit: 10 });
  assert.deepEqual(result, { items: [] });
});

test("findScopedSymbols treats an empty symbolKinds array as no kind filter", async () => {
  const repos = await createRepos();
  const artifactId = "artifact-scoped-kinds";
  seedArtifact(repos.artifacts, artifactId);
  seedFiles(repos, artifactId, ["a/Main.java", "b/Other.java"]);
  repos.symbols.replaceSymbolsForArtifact(artifactId, [
    { filePath: "a/Main.java", symbolKind: "class", symbolName: "Main", qualifiedName: "a.Main", line: 1 },
    { filePath: "b/Other.java", symbolKind: "method", symbolName: "Main", qualifiedName: "b.Other.Main", line: 1 }
  ]);

  const unfiltered = repos.symbols.findScopedSymbols({
    artifactId,
    query: "Main",
    match: "exact",
    symbolKinds: [],
    limit: 10
  });
  assert.deepEqual(
    unfiltered.items.map((row) => `${row.symbolKind}@${row.filePath}`),
    ["class@a/Main.java", "method@b/Other.java"]
  );

  const methodsOnly = repos.symbols.findScopedSymbols({
    artifactId,
    query: "Main",
    match: "exact",
    symbolKinds: ["method"],
    limit: 10
  });
  assert.deepEqual(
    methodsOnly.items.map((row) => `${row.symbolKind}@${row.filePath}`),
    ["method@b/Other.java"]
  );
});

test("findScopedSymbols filters file paths with a caller-supplied LIKE pattern", async () => {
  const repos = await createRepos();
  const artifactId = "artifact-scoped-pathlike";
  seedArtifact(repos.artifacts, artifactId);
  seedFiles(repos, artifactId, ["net/mc/A.java", "com/other/B.java"]);
  repos.symbols.replaceSymbolsForArtifact(artifactId, [
    { filePath: "net/mc/A.java", symbolKind: "method", symbolName: "tick", qualifiedName: "net.mc.A.tick", line: 2 },
    { filePath: "com/other/B.java", symbolKind: "method", symbolName: "tick", qualifiedName: "com.other.B.tick", line: 3 }
  ]);

  const result = repos.symbols.findScopedSymbols({
    artifactId,
    query: "tick",
    match: "exact",
    filePathLike: "net/%",
    limit: 10
  });

  assert.deepEqual(
    result.items.map((row) => row.filePath),
    ["net/mc/A.java"]
  );
});

test("findScopedSymbols without an explicit limit returns all matches", async () => {
  const repos = await createRepos();
  const artifactId = "artifact-scoped-nolimit";
  seedArtifact(repos.artifacts, artifactId);
  seedDupSymbols(repos, artifactId);

  const result = repos.symbols.findScopedSymbols({ artifactId, query: "Dup", match: "exact" });
  assert.equal(result.items.length, 3);
});

test("findScopedSymbols normalizes package prefixes written with dots or trailing separators", async () => {
  const repos = await createRepos();
  const artifactId = "artifact-scoped-package";
  seedArtifact(repos.artifacts, artifactId);
  seedFiles(repos, artifactId, ["net/minecraft/server/Main.java", "net/minecraft/client/MainClient.java"]);
  repos.symbols.replaceSymbolsForArtifact(artifactId, [
    {
      filePath: "net/minecraft/server/Main.java",
      symbolKind: "method",
      symbolName: "tickServer",
      qualifiedName: "net.minecraft.server.Main.tickServer",
      line: 5
    },
    {
      filePath: "net/minecraft/client/MainClient.java",
      symbolKind: "method",
      symbolName: "tickClient",
      qualifiedName: "net.minecraft.client.MainClient.tickClient",
      line: 6
    }
  ]);

  for (const packagePrefix of ["net.minecraft.server.", "net/minecraft/server"]) {
    const result = repos.symbols.findScopedSymbols({
      artifactId,
      query: "tick",
      match: "contains",
      packagePrefix,
      limit: 10
    });
    assert.deepEqual(
      result.items.map((row) => row.symbolName),
      ["tickServer"],
      `packagePrefix ${packagePrefix}`
    );
  }
});

test("findScopedSymbols prefix and contains match case-insensitively while exact match is case-sensitive", async () => {
  const repos = await createRepos();
  const artifactId = "artifact-scoped-case";
  seedArtifact(repos.artifacts, artifactId);
  seedFiles(repos, artifactId, ["a/A.java"]);
  repos.symbols.replaceSymbolsForArtifact(artifactId, [
    { filePath: "a/A.java", symbolKind: "method", symbolName: "tickServer", qualifiedName: "a.A.tickServer", line: 2 }
  ]);

  const prefix = repos.symbols.findScopedSymbols({ artifactId, query: "TICKSER", match: "prefix", limit: 10 });
  assert.deepEqual(
    prefix.items.map((row) => row.symbolName),
    ["tickServer"]
  );

  const contains = repos.symbols.findScopedSymbols({ artifactId, query: "CKSERV", match: "contains", limit: 10 });
  assert.deepEqual(
    contains.items.map((row) => row.symbolName),
    ["tickServer"]
  );

  const exactWrongCase = repos.symbols.findScopedSymbols({
    artifactId,
    query: "tickserver",
    match: "exact",
    limit: 10
  });
  assert.deepEqual(exactWrongCase.items, []);

  const exactStoredCase = repos.symbols.findScopedSymbols({
    artifactId,
    query: "tickServer",
    match: "exact",
    limit: 10
  });
  assert.deepEqual(
    exactStoredCase.items.map((row) => row.symbolName),
    ["tickServer"]
  );
});

test("findScopedSymbols exact match finds a stored name that starts with a non-ASCII capital", async () => {
  const repos = await createRepos();
  const artifactId = "artifact-scoped-non-ascii";
  seedArtifact(repos.artifacts, artifactId);
  seedFiles(repos, artifactId, ["a/Äpfel.java"]);
  repos.symbols.replaceSymbolsForArtifact(artifactId, [
    { filePath: "a/Äpfel.java", symbolKind: "class", symbolName: "Äpfel", qualifiedName: "a.Äpfel", line: 1 }
  ]);

  const result = repos.symbols.findScopedSymbols({ artifactId, query: "Äpfel", match: "exact" });

  assert.deepEqual(
    result.items.map((row) => row.symbolName),
    ["Äpfel"]
  );
});

test("findScopedSymbols treats LIKE wildcards in the query as literal characters", async () => {
  const repos = await createRepos();
  const artifactId = "artifact-scoped-escape";
  seedArtifact(repos.artifacts, artifactId);
  seedFiles(repos, artifactId, ["a/A.java", "a/B.java"]);
  repos.symbols.replaceSymbolsForArtifact(artifactId, [
    { filePath: "a/A.java", symbolKind: "method", symbolName: "tick_server", qualifiedName: "a.A.tick_server", line: 3 },
    { filePath: "a/B.java", symbolKind: "method", symbolName: "tickXserver", qualifiedName: "a.B.tickXserver", line: 4 }
  ]);

  // An unescaped "_" would match any single character and return both rows.
  const result = repos.symbols.findScopedSymbols({ artifactId, query: "k_s", match: "contains", limit: 10 });
  assert.deepEqual(
    result.items.map((row) => row.symbolName),
    ["tick_server"]
  );
});

test("streamed package substring searches test indexed names before reading file paths", async (t) => {
  const repos = await createRepos();
  const artifactId = "scoped-substring";
  seedArtifact(repos.artifacts, artifactId);
  seedDupSymbols(repos, artifactId);
  const recorded = t.mock.method(repos.db, "prepare");
  const search = (query: string, packagePrefix: string) =>
    [...repos.symbols.iterateScopedSymbols({ artifactId, query, packagePrefix, match: "contains" })];

  assert.deepEqual(search("uP", "A").map((row) => row.filePath), ["a/A.java", "a/B.java", "a/C.java"]);
  const sql = recorded.mock.calls.at(-1)?.arguments[0];
  assert.match(sql, /lower\(symbol_name\) LIKE .*file_path LIKE/s);
  assert.deepEqual(search("up", "other"), []);
  // An oversized path pattern must still fail even if the name matches nothing.
  assert.throws(() => search("missing", "_".repeat(25_000)), /LIKE or GLOB pattern too complex/);
  assert.throws(() => search("_".repeat(25_000), "a"), /LIKE or GLOB pattern too complex/);
});

test("findScopedSymbols seeks within the name index for an ASCII prefix", async (t) => {
  const repos = await createRepos();
  const artifactId = "artifact-scoped-prefix-seek";
  seedArtifact(repos.artifacts, artifactId);
  seedFiles(repos, artifactId, ["a/A.java"]);
  repos.symbols.replaceSymbolsForArtifact(artifactId, [
    { filePath: "a/A.java", symbolKind: "method", symbolName: "TiCK_Server", line: 1 },
    { filePath: "a/A.java", symbolKind: "method", symbolName: "TICK_Server", line: 2 },
    { filePath: "a/A.java", symbolKind: "method", symbolName: "tick_Server", line: 3 },
    { filePath: "a/A.java", symbolKind: "method", symbolName: "TiCKXServer", line: 4 }
  ]);

  const prepare = repos.db.prepare.bind(repos.db);
  const recorded = t.mock.method(repos.db, "prepare");
  for (const options of [{}, { symbolKind: "method" }, { symbolKinds: ["class", "method"] }]) {
    const result = repos.symbols.findScopedSymbols({ artifactId, query: "TICK_", match: "prefix", ...options });
    assert.deepEqual(result.items.map((row) => row.symbolName), ["TICK_Server", "TiCK_Server", "tick_Server"]);

    const sql = recorded.mock.calls.at(-1)?.arguments[0];
    assert.ok(sql);
    const placeholders = Array.from(sql.matchAll(/\?/g), () => null);
    const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...placeholders);
    const nameKey = options.symbolKind ? "symbol_name" : "<expr>";
    assert.ok(plan.some(({ detail }) => {
      const search = String(detail);
      return search.includes(`${nameKey}>?`) && search.includes(`${nameKey}<?`);
    }), JSON.stringify(plan));
  }
});

test("findScopedSymbols prefix keeps its ordering when a limit cuts through ties", async () => {
  const repos = await createRepos();
  const artifactId = "artifact-scoped-prefix-ties";
  seedArtifact(repos.artifacts, artifactId);
  seedFiles(repos, artifactId, ["a/A.java"]);
  repos.symbols.replaceSymbolsForArtifact(artifactId, ["field", "method", "class"].map((symbolKind) => ({
    filePath: "a/A.java",
    symbolKind,
    symbolName: "Tick_Name",
    line: 1
  })));

  for (const symbolKinds of [undefined, ["field", "method", "class"]]) {
    const expected = repos.db.prepare<{ symbol_kind: string }>(`
      SELECT file_path, symbol_kind, symbol_name, qualified_name, line
      FROM symbols
      WHERE artifact_id = ? ${symbolKinds ? "AND symbol_kind IN (?, ?, ?)" : ""}
        AND lower(symbol_name) LIKE ? ESCAPE '\\'
      ORDER BY symbol_name ASC, file_path ASC, line ASC
      LIMIT ?
    `).all(artifactId, ...(symbolKinds ?? []), "tick\\_%", 2);
    const result = repos.symbols.findScopedSymbols({ artifactId, query: "TICK_", match: "prefix", symbolKinds, limit: 2 });
    assert.deepEqual(result.items.map((row) => row.symbolKind), expected.map((row) => row.symbol_kind));
  }
});

test("findScopedSymbols prefix preserves literal LIKE behavior at the ASCII boundary", async () => {
  const repos = await createRepos();
  const artifactId = "artifact-scoped-prefix-fallback";
  seedArtifact(repos.artifacts, artifactId);
  seedFiles(repos, artifactId, ["a/A.java"]);
  const names = ["TiCk\0Trailing", "Tick\x7fNext", "Tick~Next", "Tick\\%_Server", "Tick\\XAOther", "Äpfel", "äpfel"];
  repos.symbols.replaceSymbolsForArtifact(artifactId, names.map((symbolName, line) => ({
    filePath: "a/A.java",
    symbolKind: "method",
    symbolName,
    line
  })));

  const withNul = repos.symbols.findScopedSymbols({ artifactId, query: "Tick\0more", match: "prefix" });
  assert.deepEqual(withNul.items.map((row) => row.line), [0]);
  for (const [query, expected] of [
    ["Tick\x7f", "Tick\x7fNext"],
    ["Tick~", "Tick~Next"],
    ["Tick\\%_", "Tick\\%_Server"],
    ["Äpf", "äpfel"]
  ]) {
    const result = repos.symbols.findScopedSymbols({ artifactId, query, match: "prefix" });
    assert.deepEqual(result.items.map((row) => row.symbolName), [expected]);
  }
});

test("findScopedSymbols prefix preserves SQLite's size limit for escaped LIKE patterns", async () => {
  const repos = await createRepos();
  const artifactId = "artifact-scoped-prefix-like-limit";
  seedArtifact(repos.artifacts, artifactId);
  seedDupSymbols(repos, artifactId);

  assert.deepEqual(repos.symbols.findScopedSymbols({ artifactId, query: "z".repeat(49_999), match: "prefix" }).items, []);
  for (const query of ["z".repeat(50_000), "_".repeat(25_000)]) {
    assert.throws(
      () => repos.symbols.findScopedSymbols({ artifactId, query, match: "prefix" }),
      /LIKE or GLOB pattern too complex/
    );
  }
});

test("findScopedSymbols prefix preserves SQLite's size limit for path filters", async () => {
  const repos = await createRepos();
  const artifactId = "artifact-scoped-path-like-limit";
  seedArtifact(repos.artifacts, artifactId);
  seedDupSymbols(repos, artifactId);

  for (const scope of [{ filePathLike: "é".repeat(25_001) }, { packagePrefix: "_".repeat(25_000) }]) {
    assert.throws(
      () => repos.symbols.findScopedSymbols({ artifactId, query: "z", match: "prefix", ...scope }),
      /LIKE or GLOB pattern too complex/
    );
  }
});

test("findScopedSymbols maps a missing qualified name to undefined in returned rows", async () => {
  const repos = await createRepos();
  const artifactId = "artifact-null-qualified";
  seedArtifact(repos.artifacts, artifactId);
  seedFiles(repos, artifactId, ["a/A.java"]);
  repos.symbols.replaceSymbolsForArtifact(artifactId, [
    { filePath: "a/A.java", symbolKind: "class", symbolName: "Anon", qualifiedName: undefined, line: 1 }
  ]);

  const result = repos.symbols.findScopedSymbols({ artifactId, query: "Anon", match: "exact" });

  assert.equal(result.items.length, 1);
  assert.equal(result.items[0]?.qualifiedName, undefined);
});
