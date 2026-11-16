import assert from "node:assert/strict";
import { expectAppErrorCode } from "../../helpers/expect-app-error.ts";
import test from "node:test";

import { createError, ERROR_CODES } from "../../../src/errors.ts";
import {
  BatchClassSourceService,
  type BatchClassSourceDeps,
  type BatchClassSourceInput
} from "../../../src/entry-tools/batch-class-source-service.ts";
import type {
  GetClassSourceInput,
  ResolveArtifactInput
} from "../../../src/source-service.ts";
import "../../helpers/deprecated-tools-on.ts";
import "../../../src/index.ts";
import { buildOkSource, buildResolved } from "../../helpers/batch-fixtures.ts";

type ResolveSpy = {
  callCount: number;
  lastInput?: ResolveArtifactInput;
};

function buildDeps(opts: {
  failClass?: string;
  resolveError?: Error;
}): { deps: BatchClassSourceDeps; spy: ResolveSpy } {
  const spy: ResolveSpy = { callCount: 0 };
  const deps: BatchClassSourceDeps = {
    resolveArtifact: async (input) => {
      spy.callCount += 1;
      spy.lastInput = input;
      if (opts.resolveError) throw opts.resolveError;
      return buildResolved();
    },
    getClassSource: async (input: GetClassSourceInput) => {
      if (opts.failClass && input.className === opts.failClass) {
        throw createError({
          code: ERROR_CODES.CLASS_NOT_FOUND,
          message: `class not found: ${input.className}`
        });
      }
      return buildOkSource(input.className);
    }
  };
  return { deps, spy };
}

const baseInput: Omit<BatchClassSourceInput, "entries"> = {
  target: { kind: "version", value: "1.21.10" }
};

test("E1: 3 valid entries return 3 ok results in input order", async () => {
  const { deps } = buildDeps({});
  const service = new BatchClassSourceService(deps);
  const out = await service.execute({
    ...baseInput,
    entries: [
      { className: "a.A" },
      { className: "b.B" },
      { className: "c.C" }
    ]
  });
  assert.equal(out.summary.total, 3);
  assert.equal(out.summary.ok, 3);
  assert.equal(out.summary.error, 0);
  for (let i = 0; i < 3; i++) {
    assert.equal(out.results[i]!.index, i);
    assert.equal(out.results[i]!.status, "ok");
  }
  assert.match(
    (out.results[0] as { result: { sourceText: string } }).result.sourceText,
    /a\.A/
  );
});

test("E2: failFast=false (default) returns mixed ok/error with code passthrough", async () => {
  const { deps } = buildDeps({ failClass: "b.B" });
  const service = new BatchClassSourceService(deps);
  const out = await service.execute({
    ...baseInput,
    entries: [
      { className: "a.A" },
      { className: "b.B" },
      { className: "c.C" }
    ]
  });
  assert.equal(out.summary.ok, 2);
  assert.equal(out.summary.error, 1);
  assert.equal(out.results[1]!.status, "error");
  assert.equal((out.results[1] as { error: { code: string } }).error.code, ERROR_CODES.CLASS_NOT_FOUND);
});

test("shared resolution warnings flow into summary.sharedArtifactWarnings (not lost)", async () => {
  // Per-entry calls dispatch by `artifactId` and never re-run resolution,
  // so the shared `resolveArtifact` warnings reach the caller only via
  // `summary.sharedArtifactWarnings`.
  const deps: BatchClassSourceDeps = {
    resolveArtifact: async () => ({
      ...buildResolved(),
      warnings: [
        "version approximated: 1.21 → 1.21.10",
        "loom-cache miss; fell back to maven coordinate"
      ]
    }),
    getClassSource: async (input) => buildOkSource(input.className)
  };
  const service = new BatchClassSourceService(deps);
  const out = await service.execute({
    ...baseInput,
    entries: [{ className: "a.A" }, { className: "b.B" }]
  });
  assert.deepEqual(out.summary.sharedArtifactWarnings, [
    "version approximated: 1.21 → 1.21.10",
    "loom-cache miss; fell back to maven coordinate"
  ]);
});

test("shared resolution with no warnings omits sharedArtifactWarnings (no empty array leak)", async () => {
  const { deps } = buildDeps({});
  const service = new BatchClassSourceService(deps);
  const out = await service.execute({
    ...baseInput,
    entries: [{ className: "a.A" }]
  });
  assert.equal(out.summary.sharedArtifactWarnings, undefined);
});

test("E4: shared artifact resolution runs exactly once and summary carries sharedArtifactId", async () => {
  const { deps, spy } = buildDeps({});
  const service = new BatchClassSourceService(deps);
  const out = await service.execute({
    ...baseInput,
    entries: [
      { className: "a.A" },
      { className: "b.B" },
      { className: "c.C" }
    ]
  });
  assert.equal(spy.callCount, 1);
  assert.equal(out.summary.sharedArtifactId, "art-shared");
});

test("E7: per-entry error.suggestedCall proposes get-class-source with shared artifactId", async () => {
  const { deps } = buildDeps({ failClass: "boom" });
  const service = new BatchClassSourceService(deps);
  const out = await service.execute({
    ...baseInput,
    entries: [{ className: "boom" }]
  });
  assert.equal(out.results[0]!.status, "error");
  const error = (out.results[0] as { error: { suggestedCall?: { tool: string; params: Record<string, unknown> } } }).error;
  assert.ok(error.suggestedCall, "expected suggestedCall on per-entry error");
  assert.equal(error.suggestedCall!.tool, "get-class-source");
  const target = error.suggestedCall!.params.target as { kind: string; artifactId: string };
  assert.equal(target.kind, "artifact");
  assert.equal(target.artifactId, "art-shared");
  assert.equal(error.suggestedCall!.params.className, "boom");
});

test("E8: detail=summary strips provenance/artifactContents/qualityFlags from per-entry result", async () => {
  const { deps } = buildDeps({});
  const service = new BatchClassSourceService(deps);
  const out = await service.execute({
    ...baseInput,
    detail: "summary",
    entries: [{ className: "a.A" }]
  });
  const result = (out.results[0] as { result: Record<string, unknown> }).result;
  assert.ok(!("provenance" in result), "provenance should be stripped at detail=summary");
  assert.ok(!("artifactContents" in result), "artifactContents should be stripped at detail=summary");
  assert.ok(!("qualityFlags" in result), "qualityFlags should be stripped at detail=summary");
});

test("E8: detail=full preserves all single-tool fields", async () => {
  const { deps } = buildDeps({});
  const service = new BatchClassSourceService(deps);
  const out = await service.execute({
    ...baseInput,
    detail: "full",
    entries: [{ className: "a.A" }]
  });
  const result = (out.results[0] as { result: Record<string, unknown> }).result;
  assert.ok("provenance" in result);
  assert.ok("artifactContents" in result);
  assert.ok("qualityFlags" in result);
});

test("E1/E8: warnings flow into per-entry envelope (not inline in result)", async () => {
  const { deps } = buildDeps({});
  const service = new BatchClassSourceService(deps);
  const out = await service.execute({
    ...baseInput,
    entries: [{ className: "a.A" }]
  });
  const entry = out.results[0] as { warnings: string[]; result: Record<string, unknown> };
  assert.deepEqual(entry.warnings, ["fixture-warning"]);
  assert.ok(!("warnings" in entry.result), "warnings must be lifted out of result.");
});

test("duplicate className entries each produce a result (no de-duplication)", async () => {
  const { deps } = buildDeps({});
  const service = new BatchClassSourceService(deps);
  const out = await service.execute({
    ...baseInput,
    entries: [{ className: "x.X" }, { className: "x.X" }]
  });
  assert.equal(out.summary.total, 2);
  assert.equal(out.summary.ok, 2);
});

test("per-entry mode / startLine / endLine / maxLines / maxChars forward to getClassSource", async () => {
  const seen: GetClassSourceInput[] = [];
  const deps: BatchClassSourceDeps = {
    resolveArtifact: async () => buildResolved(),
    getClassSource: async (input) => {
      seen.push(input);
      return buildOkSource(input.className);
    }
  };
  const service = new BatchClassSourceService(deps);
  await service.execute({
    ...baseInput,
    entries: [
      { className: "a.A", mode: "metadata" },
      { className: "b.B", mode: "snippet", startLine: 10, endLine: 25, maxLines: 30 },
      { className: "c.C", mode: "full", maxChars: 4096 }
    ]
  });
  assert.equal(seen[0]!.mode, "metadata");
  assert.equal(seen[1]!.mode, "snippet");
  assert.equal(seen[1]!.startLine, 10);
  assert.equal(seen[1]!.endLine, 25);
  assert.equal(seen[1]!.maxLines, 30);
  assert.equal(seen[2]!.mode, "full");
  assert.equal(seen[2]!.maxChars, 4096);
});

test("schema gate: per-entry suggestedCall validates against get-class-source schema", async () => {
  const { validateToolParams } = await import("../../../src/tool-schema-registry.ts");
  const { deps } = buildDeps({ failClass: "fail.X" });
  const service = new BatchClassSourceService(deps);
  const out = await service.execute({
    ...baseInput,
    entries: [{ className: "fail.X" }]
  });
  const suggested = (out.results[0] as { error: { suggestedCall?: { tool: string; params: Record<string, unknown> } } }).error.suggestedCall;
  assert.ok(suggested);
  const result = validateToolParams(suggested!.tool, suggested!.params);
  assert.equal(result.valid, true, "per-entry suggestedCall must validate against the registered schema");
});

test("schema rejects duplicate entries[].outputFile (concurrent-write race guard)", async () => {
  const { getToolSchema } = await import("../../../src/tool-schema-registry.ts");
  const schema = getToolSchema("batch-class-source")!;
  const parsed = schema.safeParse({
    target: { kind: "version", value: "1.21.10" },
    entries: [
      { className: "a.A", outputFile: "/tmp/out.java" },
      { className: "b.B", outputFile: "/tmp/out.java" }
    ]
  });
  assert.equal(parsed.success, false);
  if (!parsed.success) {
    const issue = parsed.error.issues.find((i) =>
      i.path.length === 3 &&
      i.path[0] === "entries" &&
      i.path[1] === 1 &&
      i.path[2] === "outputFile"
    );
    assert.ok(issue, `expected an entries.1.outputFile duplicate issue; got ${JSON.stringify(parsed.error.issues)}`);
    assert.match((issue as { message: string }).message, /Duplicate outputFile/);
  }
});

test("schema accepts unique outputFile per entry", async () => {
  const { getToolSchema } = await import("../../../src/tool-schema-registry.ts");
  const schema = getToolSchema("batch-class-source")!;
  const parsed = schema.safeParse({
    target: { kind: "version", value: "1.21.10" },
    entries: [
      { className: "a.A", outputFile: "/tmp/a.java" },
      { className: "b.B", outputFile: "/tmp/b.java" },
      { className: "c.C" }
    ]
  });
  assert.equal(parsed.success, true);
});

test("schema rejects relative-path aliases that resolve to the same canonical outputFile", async () => {
  // Writer-side normalization (`path.resolve`) and the schema guard must
  // share semantics so relative aliases collide instead of slipping past
  // trim()-only equality.
  const { getToolSchema } = await import("../../../src/tool-schema-registry.ts");
  const schema = getToolSchema("batch-class-source")!;
  const parsed = schema.safeParse({
    target: { kind: "version", value: "1.21.10" },
    entries: [
      { className: "a.A", outputFile: "out.java" },
      { className: "b.B", outputFile: "./out.java" },
      { className: "c.C", outputFile: "dir/../out.java" }
    ]
  });
  assert.equal(parsed.success, false);
  if (!parsed.success) {
    // Both alias entries (1, 2) collide with entry 0; expect at least one of
    // them to surface a duplicate-outputFile issue.
    const aliasIssues = parsed.error.issues.filter((i) =>
      i.path.length === 3 &&
      i.path[0] === "entries" &&
      typeof i.path[1] === "number" &&
      i.path[1] >= 1 &&
      i.path[2] === "outputFile"
    );
    assert.ok(
      aliasIssues.length >= 2,
      `expected ≥2 alias issues across entries 1 and 2; got ${JSON.stringify(parsed.error.issues)}`
    );
    for (const issue of aliasIssues) {
      assert.match(
        (issue as { message: string }).message,
        /Duplicate outputFile \(resolves to/,
        "alias rejection should cite the canonical resolved path so the user sees what collided"
      );
    }
  }
});

test("schema rejects absolute-path aliases that resolve to the same canonical outputFile", async () => {
  // Absolute paths must be normalized too: `/tmp/dir/../out.java` and
  // `/tmp//out.java` reach the same inode as `/tmp/out.java`.
  const { getToolSchema } = await import("../../../src/tool-schema-registry.ts");
  const schema = getToolSchema("batch-class-source")!;
  const parsed = schema.safeParse({
    target: { kind: "version", value: "1.21.10" },
    entries: [
      { className: "a.A", outputFile: "/tmp/out.java" },
      { className: "b.B", outputFile: "/tmp/dir/../out.java" },
      { className: "c.C", outputFile: "/tmp//out.java" }
    ]
  });
  assert.equal(parsed.success, false);
  if (!parsed.success) {
    const aliasIssues = parsed.error.issues.filter((i) =>
      i.path.length === 3 &&
      i.path[0] === "entries" &&
      typeof i.path[1] === "number" &&
      i.path[1] >= 1 &&
      i.path[2] === "outputFile"
    );
    assert.ok(
      aliasIssues.length >= 2,
      `expected ≥2 alias issues across entries 1 and 2; got ${JSON.stringify(parsed.error.issues)}`
    );
    for (const issue of aliasIssues) {
      assert.match(
        (issue as { message: string }).message,
        /Duplicate outputFile \(resolves to/,
        "alias rejection should cite the canonical resolved path so the user sees what collided"
      );
    }
  }
});

test("target.kind=artifact reuses the given artifactId without calling resolveArtifact", async () => {
  const seen: GetClassSourceInput[] = [];
  const deps: BatchClassSourceDeps = {
    resolveArtifact: async () => {
      throw new Error("resolveArtifact must not be called when target.kind is artifact");
    },
    getClassSource: async (input) => {
      seen.push(input);
      return buildOkSource(input.className);
    }
  };
  const service = new BatchClassSourceService(deps);
  const out = await service.execute({
    target: { kind: "artifact", artifactId: "reused-art" },
    entries: [{ className: "a.A" }, { className: "b.B" }]
  });
  assert.equal(out.summary.ok, 2);
  assert.equal(out.summary.sharedArtifactId, "reused-art");
  // No provenance is invented for a reused artifact: it was never resolved here.
  assert.equal(out.summary.sharedArtifactProvenance, undefined);
  assert.equal(seen[0]!.artifactId, "reused-art");
  assert.equal(seen[1]!.artifactId, "reused-art");
});

test("target.kind=artifact with an unknown artifactId fails per-entry with the same error class getClassSource raises", async () => {
  const deps: BatchClassSourceDeps = {
    resolveArtifact: async () => {
      throw new Error("resolveArtifact must not be called when target.kind is artifact");
    },
    getClassSource: async () => {
      throw createError({
        code: ERROR_CODES.SOURCE_NOT_FOUND,
        message: "Artifact not found. Resolve context first."
      });
    }
  };
  const service = new BatchClassSourceService(deps);
  const out = await service.execute({
    target: { kind: "artifact", artifactId: "does-not-exist" },
    entries: [{ className: "a.A" }]
  });
  assert.equal(out.summary.error, 1);
  assert.equal((out.results[0] as { error: { code: string } }).error.code, ERROR_CODES.SOURCE_NOT_FOUND);
});

test("schema: batch-class-source target accepts kind=artifact", async () => {
  const { getToolSchema } = await import("../../../src/tool-schema-registry.ts");
  const schema = getToolSchema("batch-class-source")!;
  const parsed = schema.safeParse({
    target: { kind: "artifact", artifactId: "art-123" },
    entries: [{ className: "a.A" }]
  });
  assert.equal(parsed.success, true);
});

test("schema: batch-class-source rejects an unknown target.kind and lists 'artifact' among valid options", async () => {
  const { getToolSchema } = await import("../../../src/tool-schema-registry.ts");
  const schema = getToolSchema("batch-class-source")!;
  const parsed = schema.safeParse({
    target: { kind: "bogus" },
    entries: [{ className: "a.A" }]
  });
  assert.equal(parsed.success, false);
  if (!parsed.success) {
    const issue = parsed.error.issues.find(
      (i) => i.path.length === 2 && i.path[0] === "target" && i.path[1] === "kind"
    );
    assert.ok(issue, `expected a target.kind discriminator issue; got ${JSON.stringify(parsed.error.issues)}`);
    assert.match((issue as { message: string }).message, /'artifact'/);
  }
});

test("an entry outputFile under directories that do not exist is written", async () => {
  const { mkdtemp, readFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { SourceService } = await import("../../../src/source-service.ts");
  const { buildTestConfig } = await import("../../helpers/test-config.ts");
  const { createJar } = await import("../../helpers/zip.ts");

  const root = await mkdtemp(join(tmpdir(), "batch-outputfile-"));
  const binaryJarPath = join(root, "demo.jar");
  await createJar(binaryJarPath, { "a/Out.class": Buffer.from([0xca, 0xfe, 0xba, 0xbe]) });
  await createJar(join(root, "demo-sources.jar"), {
    "a/Out.java": "package a;\npublic class Out { int x = 1; }\n"
  });
  const source = new SourceService(buildTestConfig(root));
  const service = new BatchClassSourceService({
    resolveArtifact: (input) => source.resolveArtifact(input),
    getClassSource: (input) => source.getClassSource(input)
  });

  const outputFile = join(root, "no", "such", "dir", "Out.java");
  const out = await service.execute({
    target: { kind: "jar", value: binaryJarPath },
    entries: [{ className: "a.Out", mode: "full", outputFile }]
  });

  assert.equal(out.summary.ok, 1, JSON.stringify(out.results));
  assert.match(await readFile(outputFile, "utf8"), /public class Out/);
});

test("top-level resolution failure surfaces as a thrown error (no results array)", async () => {
  const { deps } = buildDeps({
    resolveError: createError({
      code: ERROR_CODES.VERSION_NOT_FOUND,
      message: "no such version"
    })
  });
  const service = new BatchClassSourceService(deps);
  await assert.rejects(
    service.execute({
      target: { kind: "version", value: "9.99.99" },
      entries: [{ className: "a.A" }]
    }),
    expectAppErrorCode(ERROR_CODES.VERSION_NOT_FOUND)
  );
});
