import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import yauzl from "yauzl";

import { ERROR_CODES } from "../../src/errors.ts";
import { __getZipOpenCount } from "../../src/source-jar-reader.ts";
import { resolveSourceTarget } from "../../src/source-resolver.ts";
import { buildTestConfig } from "../helpers/test-config.ts";
import { createJar } from "../helpers/zip.ts";

const CLASS_FILE_MAGIC = Buffer.from([0xca, 0xfe, 0xba, 0xbe]);

/**
 * Counts the jar walks that start from here on (each walk opens the archive
 * once), and can make the next attempts to open `jarPath` fail the way a
 * transient descriptor shortage does.
 */
function countJarOpens(jarPath: string): { count: () => number; failNext: (times: number) => void; restore: () => void } {
  const original = fs.open;
  const baseline = __getZipOpenCount();
  let failures = 0;
  (fs as unknown as { open: unknown }).open = function patchedOpen(path: unknown, ...rest: unknown[]) {
    if (String(path) === jarPath && failures > 0) {
      failures -= 1;
      const callback = rest.at(-1) as (error: NodeJS.ErrnoException) => void;
      const error = Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" });
      process.nextTick(() => callback(error));
      return;
    }
    return (original as (...args: unknown[]) => unknown).call(fs, path, ...rest);
  };
  return {
    count: () => __getZipOpenCount() - baseline,
    failNext: (times) => {
      failures = times;
    },
    restore: () => {
      (fs as unknown as { open: unknown }).open = original;
    }
  };
}

async function binaryJarFixture(prefix: string): Promise<{ root: string; jarPath: string }> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const jarPath = join(root, "runtime.jar");
  await createJar(jarPath, {
    "com/example/A.class": CLASS_FILE_MAGIC,
    "assets/example/a.json": "{}"
  });
  return { root, jarPath: fs.realpathSync(jarPath) };
}

test("a second resolve of an unchanged jar does not walk the jar again", async () => {
  const { root, jarPath } = await binaryJarFixture("jar-inspection-memo-unchanged-");
  const config = buildTestConfig(root);
  const first = await resolveSourceTarget({ kind: "jar", value: jarPath }, { allowDecompile: true }, config);

  const opens = countJarOpens(jarPath);
  try {
    const second = await resolveSourceTarget({ kind: "jar", value: jarPath }, { allowDecompile: true }, config);
    assert.equal(opens.count(), 0);
    assert.equal(second.artifactId, first.artifactId);
    assert.equal(second.origin, "decompiled");
    assert.equal(second.qualityFlags, undefined);
  } finally {
    opens.restore();
  }
});

test("the jar's runtime signals are reported again on a remembered inspection", async () => {
  const root = await mkdtemp(join(tmpdir(), "jar-inspection-memo-signals-"));
  const jarPath = join(root, "client.jar");
  await createJar(jarPath, {
    "net/minecraft/SharedConstants.class": CLASS_FILE_MAGIC,
    "version.json": '{"id": "26.1"}'
  });
  const config = buildTestConfig(root);
  const scans: unknown[] = [];
  for (let call = 0; call < 2; call += 1) {
    await resolveSourceTarget(
      { kind: "jar", value: jarPath },
      { allowDecompile: true, onSubjectJarScanned: (scan) => scans.push(scan) },
      config
    );
  }
  const expected = {
    hasJavaSources: false,
    minecraftRuntimeSignals: { hasSharedConstantsClass: true, versionJsonText: '{"id": "26.1"}' }
  };
  assert.deepEqual(scans, [expected, expected]);
});

test("a jar rewritten with a different size is inspected again and its new content is seen", async () => {
  const { root, jarPath } = await binaryJarFixture("jar-inspection-memo-size-");
  const config = buildTestConfig(root);
  await resolveSourceTarget({ kind: "jar", value: jarPath }, { allowDecompile: true }, config);

  // The same name now carries sources, so the jar is its own source artifact.
  await createJar(jarPath, {
    "com/example/A.java": "package com.example;\npublic class A {}\n"
  });
  const opens = countJarOpens(jarPath);
  try {
    const second = await resolveSourceTarget({ kind: "jar", value: jarPath }, { allowDecompile: true }, config);
    assert.ok(opens.count() >= 1, "the rewritten jar must be walked again");
    assert.equal(second.origin, "local-jar");
    assert.equal(second.sourceJarPath, jarPath);
  } finally {
    opens.restore();
  }
});

test("a jar whose modification time changed is inspected again", async () => {
  const { root, jarPath } = await binaryJarFixture("jar-inspection-memo-mtime-");
  const config = buildTestConfig(root);
  await resolveSourceTarget({ kind: "jar", value: jarPath }, { allowDecompile: true }, config);

  const before = await stat(jarPath);
  const later = new Date(before.mtimeMs + 60_000);
  await utimes(jarPath, later, later);
  const opens = countJarOpens(jarPath);
  try {
    await resolveSourceTarget({ kind: "jar", value: jarPath }, { allowDecompile: true }, config);
    assert.equal(opens.count(), 2, "both inspections walk the touched jar once each");
  } finally {
    opens.restore();
  }
});

test("a failed inspection is not remembered: the next resolve walks the jar again", async () => {
  const { root, jarPath } = await binaryJarFixture("jar-inspection-memo-failure-");
  const config = buildTestConfig(root);
  const opens = countJarOpens(jarPath);
  try {
    opens.failNext(1);
    await assert.rejects(
      () => resolveSourceTarget({ kind: "jar", value: jarPath }, { allowDecompile: true }, config),
      /Failed to read jar/
    );
    const attemptsAfterFailure = opens.count();
    const resolved = await resolveSourceTarget({ kind: "jar", value: jarPath }, { allowDecompile: true }, config);
    assert.equal(resolved.origin, "decompiled");
    assert.equal(opens.count() - attemptsAfterFailure, 2, "both inspections run after the failed one");
  } finally {
    opens.restore();
  }
});

test("concurrent resolves of the same jar share one walk per inspection", async () => {
  const { root, jarPath } = await binaryJarFixture("jar-inspection-memo-concurrent-");
  const config = buildTestConfig(root);
  const opens = countJarOpens(jarPath);
  try {
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        resolveSourceTarget({ kind: "jar", value: jarPath }, { allowDecompile: true }, config)
      )
    );
    assert.equal(opens.count(), 2);
    assert.equal(new Set(results.map((result) => result.artifactId)).size, 1);
  } finally {
    opens.restore();
  }
});

/**
 * Makes the next `times` reads of the entry named `entryName` fail the way a
 * transient I/O error does, leaving the archive walk itself intact.
 */
function failEntryReads(entryName: string, times: number): { restore: () => void } {
  const prototype = yauzl.ZipFile.prototype as unknown as { openReadStream: (...args: unknown[]) => unknown };
  const original = prototype.openReadStream;
  let failures = times;
  prototype.openReadStream = function patchedOpenReadStream(this: unknown, entry: unknown, ...rest: unknown[]) {
    if ((entry as { fileName?: string }).fileName === entryName && failures > 0) {
      failures -= 1;
      const callback = rest.at(-1) as (error: Error) => void;
      process.nextTick(() => callback(Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" })));
      return;
    }
    return original.call(this, entry, ...rest);
  };
  return {
    restore: () => {
      prototype.openReadStream = original;
    }
  };
}

async function resolveJarAsMojang(root: string, jarPath: string): Promise<{ mappingApplied: string }> {
  const { SourceService } = await import("../../src/source-service.ts");
  const service = new SourceService(buildTestConfig(root));
  // The mapping decision happens before ingest, so decompilation is skipped.
  (service as unknown as { ingestIfNeeded: (resolved: unknown) => Promise<void> }).ingestIfNeeded =
    async () => {};
  return (await service.resolveArtifact({
    target: { kind: "jar", value: jarPath },
    mapping: "mojang"
  })) as unknown as { mappingApplied: string };
}

test("a scan that could not read version.json is not remembered: the next resolve proves the runtime jar", async () => {
  const root = await mkdtemp(join(tmpdir(), "jar-inspection-memo-version-json-read-"));
  const jarPath = join(root, "runtime.jar");
  await createJar(jarPath, {
    "net/minecraft/SharedConstants.class": CLASS_FILE_MAGIC,
    "version.json": JSON.stringify({ id: "26.1" })
  });

  const failing = failEntryReads("version.json", 1);
  try {
    await assert.rejects(
      () => resolveJarAsMojang(root, jarPath),
      (error: unknown) => (error as { code?: string }).code === ERROR_CODES.MAPPING_NOT_APPLIED
    );
  } finally {
    failing.restore();
  }

  const resolved = await resolveJarAsMojang(root, jarPath);
  assert.equal(resolved.mappingApplied, "mojang");
});

test("a scan of a jar without version.json is remembered", async () => {
  const root = await mkdtemp(join(tmpdir(), "jar-inspection-memo-no-version-json-"));
  const jarPath = join(root, "client.jar");
  await createJar(jarPath, {
    "net/minecraft/SharedConstants.class": CLASS_FILE_MAGIC
  });
  const realJarPath = fs.realpathSync(jarPath);
  const config = buildTestConfig(root);
  await resolveSourceTarget({ kind: "jar", value: realJarPath }, { allowDecompile: true }, config);

  const opens = countJarOpens(realJarPath);
  try {
    const scans: unknown[] = [];
    await resolveSourceTarget(
      { kind: "jar", value: realJarPath },
      { allowDecompile: true, onSubjectJarScanned: (scan) => scans.push(scan) },
      config
    );
    assert.equal(opens.count(), 0);
    assert.deepEqual(scans, [
      { hasJavaSources: false, minecraftRuntimeSignals: { hasSharedConstantsClass: true } }
    ]);
  } finally {
    opens.restore();
  }
});
