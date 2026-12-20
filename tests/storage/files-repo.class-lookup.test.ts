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
