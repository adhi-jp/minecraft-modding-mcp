import assert from "node:assert/strict";
import test from "node:test";

import { createRepos, seedArtifact } from "../helpers/repos.ts";

test("class lookup prefers exact paths in path order, then symbols and filenames within the package", async (t) => {
  const { db, artifacts, files, symbols } = await createRepos();
  t.after(() => db.close());
  const id = "class-lookup";
  seedArtifact(artifacts, id);
  const paths = ["p/Outer.java", "p/Outer$Inner.java", "p/Container.java", "p/sub/Inner.java", "other/Inner.java"];
  files.replaceFilesForArtifact(id, paths.map((filePath) => ({
    filePath, content: "", contentBytes: 0, contentHash: filePath
  })));
  symbols.replaceSymbolsForArtifact(id, [
    { filePath: "p/Container.java", line: 1, symbolKind: "class", symbolName: "Inner", qualifiedName: "p.Inner" },
    { filePath: "other/Inner.java", line: 1, symbolKind: "class", symbolName: "Inner", qualifiedName: "other.Inner" }
  ]);
  const lookup = (paths: string[], prefix = "p/") =>
    files.findBestClassLookupPath(id, paths, "p.Inner", "Inner", prefix);
  assert.equal(lookup(["p/Outer.java", "p/Outer$Inner.java"]), "p/Outer$Inner.java");
  assert.equal(lookup(["p/Outer.java"]), "p/Outer.java");
  assert.equal(lookup(["p/Inner.java"]), "p/Container.java");
  assert.equal(lookup(["p/Inner.java"], "p/sub/"), "p/sub/Inner.java");
  assert.equal(lookup(["missing/Inner.java"], "missing/"), undefined);
  assert.equal(files.findBestClassLookupPath("elsewhere", paths, "p.Inner", "Inner", "p/"), undefined);
});

test("class lookup seeks a literal slash-terminated path prefix including subpackages", async (t) => {
  const { db, artifacts, files, symbols } = await createRepos();
  t.after(() => db.close());
  const id = "class-lookup-prefix";
  seedArtifact(artifacts, id);
  const directories = ["pé_%/nested/", "Pé_%/", "prefix/pé_%/", "péA/"];
  const paths = directories.flatMap((directory) => [directory + "Container.java", directory + "Fallback.java"]);
  files.replaceFilesForArtifact(id, paths.map((filePath) => ({
    filePath, content: "", contentBytes: 0, contentHash: filePath
  })));
  symbols.replaceSymbolsForArtifact(id, directories.map((directory) => ({
    filePath: directory + "Container.java", line: 1, symbolKind: "class", symbolName: "Inner", qualifiedName: "pkg.Inner"
  })));

  const prepare = db.prepare.bind(db);
  const recorded = t.mock.method(db, "prepare");
  const lookup = (name: string, prefix: string) =>
    files.findBestClassLookupPath(id, ["missing.java"], "pkg." + name, name, prefix);
  assert.equal(lookup("Inner", "pé_%/"), "pé_%/nested/Container.java");
  const sql = recorded.mock.calls.at(-1)?.arguments[0];
  assert.ok(sql);
  const placeholders = Array.from(sql.matchAll(/\?/g), () => null);
  const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...placeholders);
  assert.equal(plan.filter(({ detail }) => {
    const search = String(detail);
    return search.includes("file_path>?") && search.includes("file_path<?");
  }).length, 2, JSON.stringify(plan));

  assert.equal(lookup("Fallback", "pé_%/"), "pé_%/nested/Fallback.java");
  assert.equal(lookup("Inner", ""), "Pé_%/Container.java");
  assert.equal(lookup("Fallback", ""), "Pé_%/Fallback.java");
  assert.equal(lookup("Inner", "prefix/pé_%"), "prefix/pé_%/Container.java");
  assert.equal(lookup("Inner", "pé_%/nested/"), "pé_%/nested/Container.java");
});
