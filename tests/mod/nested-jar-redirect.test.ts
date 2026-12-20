import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { CallScope, runInCallScope } from "../../src/call-scope.ts";
import { __getZipOpenCount, __resetZipOpenCount } from "../../src/source-jar-reader.ts";
import { SourceService } from "../../src/source-service.ts";
import { mapErrorToProblem } from "../../src/tool-guidance.ts";
import { buildClassFile } from "../helpers/classfile.ts";
import { buildInnerJarBytes, createShellJar } from "../helpers/nested-jar.ts";
import { buildTestConfig } from "../helpers/test-config.ts";

const API_SOURCE = [
  "package com.example.inner;",
  "public class Api {",
  "  public static final String MARKER = \"nested-jar-marker\";",
  "}"
].join("\n");

async function buildMixedInnerJar(): Promise<Buffer> {
  return buildInnerJarBytes({
    "com/example/inner/Api.class": buildClassFile({
      internalName: "com/example/inner/Api",
      // 0x0019 = public static final
      fields: [{ name: "MARKER", descriptor: "Ljava/lang/String;", accessFlags: 0x0019 }]
    }),
    "com/example/inner/Api.java": API_SOURCE
  });
}

test("getClassSource redirects into the nested jar that contains the class", async () => {
  const root = await mkdtemp(join(tmpdir(), "nested-redirect-source-"));
  const inner = await buildMixedInnerJar();
  const shellPath = join(root, "shell.jar");
  await createShellJar(shellPath, { "META-INF/jars/api.jar": inner });

  const service = new SourceService(buildTestConfig(root));
  const result = await service.getClassSource({
    className: "com.example.inner.Api",
    target: { kind: "jar", value: shellPath },
    mapping: "obfuscated",
    mode: "full"
  });

  assert.match(result.sourceText, /nested-jar-marker/);
  assert.equal(result.provenance?.nestedJar?.entryName, "META-INF/jars/api.jar");
  assert.ok(result.provenance?.nestedJar?.shellArtifactId);
  assert.notEqual(result.artifactId, result.provenance?.nestedJar?.shellArtifactId);
  assert.ok(result.warnings.some((warning) => warning.includes("META-INF/jars/api.jar")));
  assert.ok(
    result.warnings.some((warning) =>
      warning.includes("redirected there automatically")
      && warning.includes("identifies only that nested jar, not the shell")
      && warning.includes("find-class")
    )
  );

  // The redirected artifact identity is deterministic across repeated calls.
  const again = await service.getClassSource({
    className: "com.example.inner.Api",
    target: { kind: "jar", value: shellPath },
    mapping: "obfuscated",
    mode: "full"
  });
  assert.equal(again.artifactId, result.artifactId);
});

test("getClassMembers answers from the nested jar with redirect provenance", async () => {
  const root = await mkdtemp(join(tmpdir(), "nested-redirect-members-"));
  const inner = await buildMixedInnerJar();
  const shellPath = join(root, "shell.jar");
  await createShellJar(shellPath, { "META-INF/jars/api.jar": inner });

  const service = new SourceService(buildTestConfig(root));
  const result = await service.getClassMembers({
    className: "com.example.inner.Api",
    target: { kind: "jar", value: shellPath },
    mapping: "obfuscated"
  });

  assert.ok(result.members.fields.some((field) => field.name === "MARKER"));
  assert.equal(result.provenance?.nestedJar?.entryName, "META-INF/jars/api.jar");
  assert.equal(result.artifactId, result.provenance?.nestedJar?.shellArtifactId);
});

test("findClassIncludingNested resolves simple and qualified names from a shell jar", async () => {
  const root = await mkdtemp(join(tmpdir(), "nested-find-class-names-"));
  const inner = await buildMixedInnerJar();
  const shellPath = join(root, "shell.jar");
  await createShellJar(shellPath, { "META-INF/jars/api.jar": inner });

  const service = new SourceService(buildTestConfig(root));
  const resolved = await service.resolveArtifact({
    target: { kind: "jar", value: shellPath },
    mapping: "obfuscated"
  });

  const simple = await service.findClassIncludingNested({
    className: "Api",
    artifactId: resolved.artifactId
  });
  const qualified = await service.findClassIncludingNested({
    className: "com.example.inner.Api",
    artifactId: resolved.artifactId
  });

  const expected = {
    qualifiedName: "com.example.inner.Api",
    filePath: "com/example/inner/Api.java",
    line: 1,
    symbolKind: "class"
  };
  assert.deepEqual(simple.matches, [expected]);
  assert.deepEqual(qualified.matches, [expected]);
});

test("findClassIncludingNested normalizes inner classes to their outer source path", async () => {
  const root = await mkdtemp(join(tmpdir(), "nested-find-class-inner-"));
  const inner = await buildInnerJarBytes({
    "com/example/Outer.class": buildClassFile({ internalName: "com/example/Outer" }),
    "com/example/Outer$Inner.class": buildClassFile({ internalName: "com/example/Outer$Inner" }),
    "com/example/Outer$1.class": buildClassFile({ internalName: "com/example/Outer$1" }),
    "module-info.class": buildClassFile({ internalName: "module-info" }),
    "com/example/package-info.class": buildClassFile({ internalName: "com/example/package-info" })
  });
  const shellPath = join(root, "shell.jar");
  await createShellJar(shellPath, { "META-INF/jars/api.jar": inner });

  const service = new SourceService(buildTestConfig(root));
  const resolved = await service.resolveArtifact({
    target: { kind: "jar", value: shellPath },
    mapping: "obfuscated"
  });

  const simple = await service.findClassIncludingNested({
    className: "Inner",
    artifactId: resolved.artifactId
  });
  const qualified = await service.findClassIncludingNested({
    className: "com.example.Outer.Inner",
    artifactId: resolved.artifactId
  });

  // A `$` inner-class match through the shell-jar route now reports
  // nested/enclosingClass, mirroring the indexed find-class branch's shape for
  // the same case (class-source.ts's isInnerMatch/nested handling).
  assert.deepEqual(simple.matches, [{
    qualifiedName: "com.example.Outer.Inner",
    filePath: "com/example/Outer.java",
    line: 1,
    symbolKind: "class",
    nested: true,
    enclosingClass: "com.example.Outer"
  }]);
  assert.deepEqual(qualified.matches, simple.matches);
});

test("a dotted inner-class match remains readable through the shell source redirect", async () => {
  const root = await mkdtemp(join(tmpdir(), "nested-inner-source-redirect-"));
  const inner = await buildInnerJarBytes({
    "com/example/Outer.class": buildClassFile({ internalName: "com/example/Outer" }),
    "com/example/Outer$Inner.class": buildClassFile({ internalName: "com/example/Outer$Inner" }),
    "com/example/Outer.java": [
      "package com.example;",
      "public class Outer {",
      "  public static class Inner {}",
      "}"
    ].join("\n")
  });
  const shellPath = join(root, "shell.jar");
  await createShellJar(shellPath, { "META-INF/jars/api.jar": inner });

  const service = new SourceService(buildTestConfig(root));
  const result = await service.getClassSource({
    className: "com.example.Outer.Inner",
    target: { kind: "jar", value: shellPath },
    mapping: "obfuscated",
    mode: "full"
  });

  assert.match(result.sourceText, /static class Inner/);
  assert.equal(result.provenance?.nestedJar?.entryName, "META-INF/jars/api.jar");
});

test("findClassIncludingNested deduplicates names deterministically and honors limit", async () => {
  const root = await mkdtemp(join(tmpdir(), "nested-find-class-limit-"));
  const alpha = await buildInnerJarBytes({
    "alpha/Shared.class": buildClassFile({ internalName: "alpha/Shared" })
  });
  const beta = await buildInnerJarBytes({
    "alpha/Shared.class": buildClassFile({ internalName: "alpha/Shared" }),
    "beta/Shared.class": buildClassFile({ internalName: "beta/Shared" })
  });
  const shellPath = join(root, "shell.jar");
  await createShellJar(shellPath, {
    "META-INF/jars/z-beta.jar": beta,
    "META-INF/jars/a-alpha.jar": alpha
  });

  const service = new SourceService(buildTestConfig(root));
  const resolved = await service.resolveArtifact({
    target: { kind: "jar", value: shellPath },
    mapping: "obfuscated"
  });

  const all = await service.findClassIncludingNested({
    className: "Shared",
    artifactId: resolved.artifactId,
    limit: 20
  });
  const limited = await service.findClassIncludingNested({
    className: "Shared",
    artifactId: resolved.artifactId,
    limit: 1
  });

  assert.deepEqual(all.matches.map((match) => match.qualifiedName), ["alpha.Shared", "beta.Shared"]);
  assert.equal(all.total, 2);
  assert.deepEqual(limited.matches.map((match) => match.qualifiedName), ["alpha.Shared"]);
  assert.equal(limited.total, 1);
});

test("findClassIncludingNested omits vanilla obfuscation advice for a shell miss", async () => {
  const root = await mkdtemp(join(tmpdir(), "nested-find-class-miss-"));
  const inner = await buildMixedInnerJar();
  const shellPath = join(root, "shell.jar");
  await createShellJar(shellPath, { "META-INF/jars/api.jar": inner });

  const service = new SourceService(buildTestConfig(root));
  const resolved = await service.resolveArtifact({
    target: { kind: "jar", value: shellPath },
    mapping: "obfuscated"
  });
  const result = await service.findClassIncludingNested({
    className: "MissingApi",
    artifactId: resolved.artifactId
  });

  assert.equal(result.total, 0);
  assert.ok(result.warnings.every((warning) => !warning.includes("obfuscated runtime names")));
});

test("a class present in two nested jars returns candidates instead of a silent pick", async () => {
  const root = await mkdtemp(join(tmpdir(), "nested-redirect-collision-"));
  const inner = await buildMixedInnerJar();
  const shellPath = join(root, "shell.jar");
  await createShellJar(shellPath, {
    "META-INF/jars/api-a.jar": inner,
    "META-INF/jars/api-b.jar": inner
  });

  const service = new SourceService(buildTestConfig(root));
  await assert.rejects(
    () =>
      service.getClassSource({
        className: "com.example.inner.Api",
        target: { kind: "jar", value: shellPath },
        mapping: "obfuscated",
        mode: "full"
      }),
    (error: Error & { code?: string; details?: { nestedJarCandidates?: string[] } }) => {
      assert.equal(error.code, "ERR_NESTED_JAR_AMBIGUOUS");
      assert.deepEqual(error.details?.nestedJarCandidates, [
        "META-INF/jars/api-a.jar",
        "META-INF/jars/api-b.jar"
      ]);
      return true;
    }
  );
});

test("getClassMembers raises nested-jar candidates for a class present in two nested jars", async () => {
  const root = await mkdtemp(join(tmpdir(), "nested-members-collision-"));
  const inner = await buildMixedInnerJar();
  const shellPath = join(root, "shell.jar");
  await createShellJar(shellPath, {
    "META-INF/jars/api-a.jar": inner,
    "META-INF/jars/api-b.jar": inner
  });

  const service = new SourceService(buildTestConfig(root));
  await assert.rejects(
    () =>
      service.getClassMembers({
        className: "com.example.inner.Api",
        target: { kind: "jar", value: shellPath },
        mapping: "obfuscated"
      }),
    (error: Error & { code?: string; details?: { nestedJarCandidates?: string[] } }) => {
      assert.equal(error.code, "ERR_NESTED_JAR_AMBIGUOUS");
      assert.deepEqual(error.details?.nestedJarCandidates, [
        "META-INF/jars/api-a.jar",
        "META-INF/jars/api-b.jar"
      ]);
      return true;
    }
  );
});

test("a class in no nested jar keeps the class-not-found contract and names the inventory", async () => {
  const root = await mkdtemp(join(tmpdir(), "nested-redirect-miss-"));
  const inner = await buildMixedInnerJar();
  const shellPath = join(root, "shell.jar");
  await createShellJar(shellPath, { "META-INF/jars/api.jar": inner });

  const service = new SourceService(buildTestConfig(root));
  await assert.rejects(
    () =>
      service.getClassSource({
        className: "com.example.absent.Missing",
        target: { kind: "jar", value: shellPath },
        mapping: "obfuscated",
        mode: "full"
      }),
    (error: Error & { code?: string; details?: { nestedJars?: string[] } }) => {
      assert.equal(error.code, "ERR_CLASS_NOT_FOUND");
      assert.deepEqual(error.details?.nestedJars, ["META-INF/jars/api.jar"]);
      return true;
    }
  );
});

// The test above proves the inventory reaches `error.details`, which is an
// in-process object no caller ever sees. Everything a caller reads is the
// ProblemDetails envelope, and that envelope used to drop the inventory whole:
// there was no `nestedJars` field on it, and `context` is a primitive-only
// allowlist that an array cannot pass. So the one recovery step that works on a
// shell jar -- target one of the inner jars -- was documented in
// docs/tool-reference.md and unreachable in practice.
test("a shell jar's class-not-found envelope carries the nested-jar inventory to the caller", async () => {
  const root = await mkdtemp(join(tmpdir(), "nested-redirect-wire-"));
  const inner = await buildMixedInnerJar();
  const shellPath = join(root, "shell.jar");
  await createShellJar(shellPath, { "META-INF/jars/api.jar": inner });

  const service = new SourceService(buildTestConfig(root));
  const caught = await service
    .getClassSource({
      className: "com.example.absent.Missing",
      target: { kind: "jar", value: shellPath },
      mapping: "obfuscated",
      mode: "full"
    })
    .then(
      () => undefined,
      (error: unknown) => error
    );
  assert.ok(caught, "the lookup must fail for a class in no nested jar");

  const problem = mapErrorToProblem(caught, "nested-wire-req") as {
    code: string;
    nestedJars?: string[];
    context?: Record<string, unknown>;
  };
  assert.equal(problem.code, "ERR_CLASS_NOT_FOUND");
  assert.deepEqual(
    problem.nestedJars,
    ["META-INF/jars/api.jar"],
    "the published envelope must name the inner jars the caller can target next"
  );
  // The primitive-only context allowlist must not absorb the structured array.
  assert.equal(problem.context?.nestedJars, undefined);
});

// A shell jar holds no classes of its own, so "this artifact is indexed in
// obfuscated runtime names, use mapping=\"mojang\"" is simply false about it --
// no mapping choice can make a jar with an empty class index answer. find-class
// already excluded shell jars from that advice; get-class-source did not, and
// answered a shell miss by telling the caller to remap a jar that was never
// obfuscated, instead of pointing at the nested jars that hold the content.
test("a shell jar's class-not-found hint does not blame an obfuscated namespace", async () => {
  const root = await mkdtemp(join(tmpdir(), "nested-redirect-hint-"));
  const inner = await buildMixedInnerJar();
  const shellPath = join(root, "shell.jar");
  await createShellJar(shellPath, { "META-INF/jars/api.jar": inner });

  const service = new SourceService(buildTestConfig(root));
  const caught = await service
    .getClassSource({
      className: "com.example.absent.Missing",
      target: { kind: "jar", value: shellPath },
      mapping: "obfuscated",
      mode: "full"
    })
    .then(
      () => undefined,
      (error: unknown) => error
    );
  assert.ok(caught, "the lookup must fail for a class in no nested jar");

  const nextAction = (caught as { details?: { nextAction?: string } }).details?.nextAction ?? "";
  assert.ok(nextAction.length > 0, "the error must still carry recovery guidance");
  assert.ok(
    !nextAction.includes("indexed in obfuscated runtime names"),
    `a shell-jar miss must not advise remapping; got: ${nextAction}`
  );

  const problem = mapErrorToProblem(caught, "nested-hint-req") as { hints?: string[] };
  assert.ok(
    (problem.hints ?? []).every((hint) => !hint.includes("indexed in obfuscated runtime names")),
    `the published hints must not advise remapping a shell jar; got: ${JSON.stringify(problem.hints)}`
  );
});

test("the same class resolves via the submodule coordinate and the shell redirect with distinct deterministic identities", async () => {
  const root = await mkdtemp(join(tmpdir(), "nested-crossing-"));
  const { mkdir } = await import("node:fs/promises");
  const { createJar } = await import("../helpers/zip.ts");

  // Path A: the submodule's own coordinate, backed by a local m2 layout —
  // the authoritative route when a dependency target names the submodule.
  const m2Dir = join(
    root,
    "m2",
    "net/fabricmc/fabric-api/fabric-screen-handler-api-v1/2.0.5"
  );
  await mkdir(m2Dir, { recursive: true });
  await createJar(join(m2Dir, "fabric-screen-handler-api-v1-2.0.5-sources.jar"), {
    "com/example/inner/Api.java": API_SOURCE
  });
  await createJar(join(m2Dir, "fabric-screen-handler-api-v1-2.0.5.jar"), {
    "com/example/inner/Api.class": buildClassFile({ internalName: "com/example/inner/Api" })
  });

  // Path B: the umbrella shell jar bundling the same class in a nested jar.
  const inner = await buildMixedInnerJar();
  const shellPath = join(root, "shell.jar");
  await createShellJar(shellPath, { "META-INF/jars/api.jar": inner });

  const service = new SourceService(buildTestConfig(root));

  const viaCoordinate = await service.resolveArtifact({
    target: { kind: "coordinate", value: "net.fabricmc.fabric-api:fabric-screen-handler-api-v1:2.0.5" },
    mapping: "obfuscated"
  });
  const viaCoordinateAgain = await service.resolveArtifact({
    target: { kind: "coordinate", value: "net.fabricmc.fabric-api:fabric-screen-handler-api-v1:2.0.5" },
    mapping: "obfuscated"
  });
  const viaRedirect = await service.getClassSource({
    className: "com.example.inner.Api",
    target: { kind: "jar", value: shellPath },
    mapping: "obfuscated",
    mode: "full"
  });
  const viaRedirectAgain = await service.getClassSource({
    className: "com.example.inner.Api",
    target: { kind: "jar", value: shellPath },
    mapping: "obfuscated",
    mode: "full"
  });

  // Deterministic identities per path, distinct identities across paths.
  assert.equal(viaCoordinateAgain.artifactId, viaCoordinate.artifactId);
  assert.equal(viaRedirectAgain.artifactId, viaRedirect.artifactId);
  assert.notEqual(viaRedirect.artifactId, viaCoordinate.artifactId);

  // Provenance distinguishes the two routes.
  assert.equal(viaCoordinate.provenance.nestedJar, undefined);
  assert.equal(viaRedirect.provenance?.nestedJar?.entryName, "META-INF/jars/api.jar");

  // Both routes serve the class content.
  const coordinateSource = await service.getClassSource({
    className: "com.example.inner.Api",
    artifactId: viaCoordinate.artifactId,
    mapping: "obfuscated",
    mode: "full"
  });
  assert.match(coordinateSource.sourceText, /nested-jar-marker/);
  assert.match(viaRedirect.sourceText, /nested-jar-marker/);
});

test("an archive containing a traversal-named entry is rejected outright", async () => {
  const root = await mkdtemp(join(tmpdir(), "nested-redirect-adversarial-"));
  const inner = await buildMixedInnerJar();
  const shellPath = join(root, "shell.jar");
  // tests/helpers/zip.ts writes entry names verbatim, so the archive really
  // contains an entry whose name tries to escape the extraction directory.
  // The zip reader rejects the whole archive fail-closed before any nested-jar
  // handling (or extraction) can run.
  await createShellJar(
    shellPath,
    { "META-INF/jars/api.jar": inner },
    { extraEntries: { "../escape.jar": inner } }
  );

  const service = new SourceService(buildTestConfig(root));
  await assert.rejects(
    () =>
      service.resolveArtifact({
        target: { kind: "jar", value: shellPath },
        mapping: "obfuscated"
      }),
    (error: Error & { code?: string; details?: { reason?: string } }) => {
      assert.equal(error.code, "ERR_ARTIFACT_RESOLUTION_FAILED");
      assert.match(String(error.details?.reason ?? ""), /invalid relative path/);
      return true;
    }
  );
});

test("declared-but-escaping nested jar paths are excluded from the shell inventory", async () => {
  const root = await mkdtemp(join(tmpdir(), "nested-redirect-declared-escape-"));
  const inner = await buildMixedInnerJar();
  const shellPath = join(root, "shell.jar");
  // The fabric.mod.json declares escaping and absent paths; the archive itself
  // only contains safe entry names, so it resolves — with the unsafe
  // declarations dropped from the inventory.
  const { createJar } = await import("../helpers/zip.ts");
  await createJar(shellPath, {
    "fabric.mod.json": JSON.stringify({
      schemaVersion: 1,
      id: "declared-escape",
      version: "1.0.0",
      jars: [
        { file: "../outside.jar" },
        { file: "/abs/evil.jar" },
        { file: "META-INF/jars/api.jar" }
      ]
    }),
    "META-INF/jars/api.jar": inner
  });

  const service = new SourceService(buildTestConfig(root));
  const resolved = await service.resolveArtifact({
    target: { kind: "jar", value: shellPath },
    mapping: "obfuscated"
  });

  assert.deepEqual(resolved.provenance.nestedJars, ["META-INF/jars/api.jar"]);
});

test("a failed lookup after a nested-jar redirect describes one artifact, not two", async () => {
  // The redirect swaps activeArtifactId, activeMappingApplied AND activeQualityFlags for
  // the inner jar's. The error's identity fields answer about the artifact the caller
  // NAMED, so reporting the inner jar's namespace and quality beside the shell's id
  // published a mixed description — and `mapping` reaches error.context through the
  // allowlist, so a client acting on it queried the wrong namespace.
  const { seedIndexedArtifact } = await import("../helpers/seed-artifact.ts");
  const root = await mkdtemp(join(tmpdir(), "nested-redirect-provenance-"));
  const inner = await buildInnerJarBytes({
    "com/example/inner/Api.class": buildClassFile({ internalName: "com/example/inner/Api" })
  });
  const shellPath = join(root, "shell.jar");
  await createShellJar(shellPath, { "META-INF/jars/api.jar": inner });

  const service = new SourceService(buildTestConfig(root));

  seedIndexedArtifact(service, {
    artifactId: "shell",
    origin: "local-jar",
    requestedMapping: "mojang",
    mappingApplied: "mojang",
    qualityFlags: ["source-backed", "shell-jar"],
    version: "1.21.10",
    binaryJarPath: shellPath,
    provenance: {
      target: { kind: "jar", value: shellPath },
      resolvedAt: new Date().toISOString(),
      resolvedFrom: { origin: "local-jar", binaryJarPath: shellPath },
      transformChain: ["mapping:mojang-source-backed"],
      nestedJars: ["META-INF/jars/api.jar"]
    },
    files: [
      { filePath: "com/example/shell/Entry.java", content: "package com.example.shell;\npublic class Entry {}" }
    ],
    symbols: [
      {
        filePath: "com/example/shell/Entry.java",
        symbolKind: "class",
        symbolName: "Entry",
        qualifiedName: "com.example.shell.Entry",
        line: 2
      }
    ]
  });

  // The redirect target is indexed in a DIFFERENT namespace with DIFFERENT quality, and
  // does not hold the class either — so the lookup fails after the swap.
  seedIndexedArtifact(service, {
    artifactId: "nested-inner",
    origin: "decompiled",
    requestedMapping: "obfuscated",
    mappingApplied: "obfuscated",
    qualityFlags: ["decompiled"],
    version: "1.21.10",
    isDecompiled: true,
    files: [
      { filePath: "com/example/other/Unrelated.java", content: "package com.example.other;\npublic class Unrelated {}" }
    ],
    symbols: [
      {
        filePath: "com/example/other/Unrelated.java",
        symbolKind: "class",
        symbolName: "Unrelated",
        qualifiedName: "com.example.other.Unrelated",
        line: 2
      }
    ]
  });

  // Reaching the shell by artifactId means the redirect is the ONLY resolveArtifact call
  // in this flow, so the stub cannot mask the path under test.
  (service as unknown as { resolveArtifact: unknown }).resolveArtifact = async () => ({
    artifactId: "nested-inner",
    artifactSignature: "nested-inner-sig",
    origin: "decompiled" as const,
    version: "1.21.10",
    requestedMapping: "obfuscated" as const,
    mappingApplied: "obfuscated" as const,
    qualityFlags: ["decompiled"],
    warnings: [],
    isDecompiled: true,
    resolvedAt: new Date().toISOString()
  });
  (service as unknown as { resolveBinaryFallbackArtifact: unknown }).resolveBinaryFallbackArtifact =
    async () => undefined;

  await assert.rejects(
    service.getClassSource({ className: "com.example.inner.Api", artifactId: "shell", mode: "full" }),
    (error: Error & { code?: string; details?: Record<string, unknown> }) => {
      assert.equal(error.code, "ERR_CLASS_NOT_FOUND");
      const details = error.details ?? {};
      assert.equal(details.artifactId, "shell", "the caller named the shell jar");
      assert.equal(details.fallbackArtifactId, "nested-inner", "the redirect target is still reported");
      assert.equal(details.mapping, "mojang", "mapping must describe the artifact `artifactId` names");
      assert.deepEqual(
        details.qualityFlags,
        ["source-backed", "shell-jar"],
        "qualityFlags must describe the artifact `artifactId` names"
      );
      const suggested = details.suggestedCall as { params?: { artifactId?: string } } | undefined;
      assert.equal(suggested?.params?.artifactId, "shell");
      return true;
    }
  );
});

test("parallel and repeated class lookups share the inventories of a Fabric API sized shell", async () => {
  const root = await mkdtemp(join(tmpdir(), "nested-many-modules-"));
  const shellPath = join(root, "shell.jar");
  const inner = await buildMixedInnerJar();
  const modules = Array.from({ length: 45 }, (_, i) => [`META-INF/jars/module-${i}.jar`, inner]);
  await createShellJar(shellPath, Object.fromEntries(modules));
  const service = new SourceService(buildTestConfig(root));
  const { artifactId } = await service.resolveArtifact({ target: { kind: "jar", value: shellPath } });
  __resetZipOpenCount();
  const results = await runInCallScope(new CallScope(), () => Promise.all(
    ["Missing", "Api", "Another", "com.example.inner.Api"].map((className) =>
      service.findClassIncludingNested({ artifactId, className }))
  ));
  assert.deepEqual(results.map((result) => result.total), [0, 1, 0, 1]);
  assert.equal(__getZipOpenCount(), 1 + modules.length, "one shell reader and one listing per module");
  __resetZipOpenCount();
  const found = await service.findClassIncludingNested({ artifactId, className: "Api" });
  assert.deepEqual(found.matches.map((match) => match.qualifiedName), ["com.example.inner.Api"]);
  assert.equal(__getZipOpenCount(), 0);
});
