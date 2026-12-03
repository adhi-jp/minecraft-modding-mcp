import assert from "node:assert/strict";
import test from "node:test";

import { createRepos, seedArtifact } from "../helpers/repos.ts";

const CORPUS: Array<{ filePath: string; content: string }> = [
  { filePath: "a/Percent.java", content: "progress is 100% complete" },
  { filePath: "a/Underscore.java", content: "identifier a_b_c lives here" },
  { filePath: "a/Upper.java", content: "TICK loudly" },
  { filePath: "a/Lower.java", content: "tick quietly" },
  { filePath: "a/None.java", content: "nothing relevant at all" }
];

function jsContainsMatches(needle: string): Set<string> {
  const lowered = needle.toLocaleLowerCase();
  return new Set(
    CORPUS.filter((file) => file.content.toLocaleLowerCase().includes(lowered)).map((f) => f.filePath)
  );
}

test("filesRepo.searchContentLikeCandidatePaths returns an ASCII case-insensitive superset of JS contains", async () => {
  const { artifacts, files } = await createRepos();
  const artifactId = "artifact-like-prefilter";
  seedArtifact(artifacts, artifactId);
  files.replaceFilesForArtifact(
    artifactId,
    CORPUS.map((file, index) => ({
      filePath: file.filePath,
      content: file.content,
      contentBytes: Buffer.byteLength(file.content, "utf8"),
      contentHash: `h${index}`
    }))
  );

  const repo = files as unknown as {
    searchContentLikeCandidatePaths: (
      artifactId: string,
      needle: string,
      limit: number
    ) => { filePaths: string[]; scannedRows: number };
  };

  for (const needle of ["tick", "TICK", "100%", "a_b"]) {
    const result = repo.searchContentLikeCandidatePaths(artifactId, needle, 500);

    // Shape: only filePaths + scannedRows, never content.
    assert.ok(Array.isArray(result.filePaths), `filePaths array for "${needle}"`);
    assert.equal(typeof result.scannedRows, "number");
    assert.equal((result as Record<string, unknown>).content, undefined);

    // The candidate set must be a SUPERSET of the JS case-insensitive contains set
    // (the JS post-verify in search.ts then removes any over-included extras).
    const candidates = new Set(result.filePaths);
    for (const expected of jsContainsMatches(needle)) {
      assert.ok(candidates.has(expected), `"${needle}" candidates must include ${expected}`);
    }
  }
});

test("filesRepo.searchContentLikeCandidatePaths matches both cases of an ASCII needle", async () => {
  const { artifacts, files } = await createRepos();
  const artifactId = "artifact-like-prefilter-case";
  seedArtifact(artifacts, artifactId);
  files.replaceFilesForArtifact(
    artifactId,
    CORPUS.map((file, index) => ({
      filePath: file.filePath,
      content: file.content,
      contentBytes: Buffer.byteLength(file.content, "utf8"),
      contentHash: `h${index}`
    }))
  );

  const repo = files as unknown as {
    searchContentLikeCandidatePaths: (
      artifactId: string,
      needle: string,
      limit: number
    ) => { filePaths: string[]; scannedRows: number };
  };

  // SQLite default LIKE is ASCII-case-insensitive, so "tick" must surface BOTH
  // the "TICK" and "tick" files — this is why the slow JS scan can be skipped.
  const result = repo.searchContentLikeCandidatePaths(artifactId, "tick", 500);
  const candidates = new Set(result.filePaths);
  assert.ok(candidates.has("a/Upper.java"));
  assert.ok(candidates.has("a/Lower.java"));
});

test("filesRepo.searchContentLikeCandidatePaths reads only rows under the path prefix", async () => {
  const { artifacts, files } = await createRepos();
  const artifactId = "artifact-like-prefilter-prefix";
  seedArtifact(artifacts, artifactId);
  const scoped = [
    { filePath: "net/a_b/In.java", content: "tick inside" },
    // LIKE folds ASCII case, so the prefix also admits this path; the caller's
    // exact scope check removes it.
    { filePath: "net/A_B/Case.java", content: "tick case" }
  ];
  const outside = [
    // An unescaped `_` in the prefix would admit this path.
    { filePath: "net/aXb/Out.java", content: "tick outside" },
    { filePath: "a/Out.java", content: "tick outside" },
    { filePath: "z/Out.java", content: "tick outside" }
  ];
  files.replaceFilesForArtifact(
    artifactId,
    [...scoped, ...outside].map((file, index) => ({
      filePath: file.filePath,
      content: file.content,
      contentBytes: Buffer.byteLength(file.content, "utf8"),
      contentHash: `p${index}`
    }))
  );

  const scopedResult = files.searchContentLikeCandidatePaths(artifactId, "tick", 500, "net/a_b/");
  assert.deepEqual(scopedResult.filePaths, ["net/A_B/Case.java", "net/a_b/In.java"]);
  assert.equal(scopedResult.scannedRows, 2);

  // The limit counts only in-scope rows, so out-of-scope matches cannot fill it.
  const limited = files.searchContentLikeCandidatePaths(artifactId, "tick", 1, "net/a_b/");
  assert.deepEqual(limited.filePaths, ["net/A_B/Case.java"]);

  const unscoped = files.searchContentLikeCandidatePaths(artifactId, "tick", 500);
  assert.equal(unscoped.scannedRows, scoped.length + outside.length);
});
