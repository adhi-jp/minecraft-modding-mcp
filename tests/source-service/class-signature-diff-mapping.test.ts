import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ERROR_CODES } from "../../src/errors.ts";
import { exactClassMapping, stubVersionService } from "../helpers/source-service-fixtures.ts";
import { buildTestConfig } from "../helpers/test-config.ts";

test("SourceService diffClassSignatures with non-obfuscated mapping remaps member deltas", async () => {
  const { SourceService } = await import("../../src/source-service.ts");
  const root = await mkdtemp(join(tmpdir(), "service-diff-remap-"));
  const service = new SourceService(buildTestConfig(root));

  const versions = ["1.0.1", "1.0.0"];

  stubVersionService(service, root, versions);

  (service as unknown as { explorerService: unknown }).explorerService = {
    async getSignature(input: { fqn: string; jarPath: string }) {
      // Should receive obfuscated name
      assert.equal(input.fqn, "net.minecraft.server.Main");
      const version = input.jarPath.includes("1.0.0") ? "1.0.0" : "1.0.1";
      if (version === "1.0.0") {
        return {
          constructors: [],
          fields: [
            {
              ownerFqn: "net.minecraft.server.Main",
              name: "f_old",
              javaSignature: "public int f_old",
              jvmDescriptor: "I",
              accessFlags: 0x0001,
              isSynthetic: false
            }
          ],
          methods: [],
          warnings: []
        };
      }
      return {
        constructors: [],
        fields: [
          {
            ownerFqn: "net.minecraft.server.Main",
            name: "f_new",
            javaSignature: "public int f_new",
            jvmDescriptor: "I",
            accessFlags: 0x0001,
            isSynthetic: false
          }
        ],
        methods: [],
        warnings: []
      };
    }
  };

  (service as unknown as { mappingService: unknown }).mappingService = {
    async findMapping(input: { kind: string; name: string; sourceMapping: string; targetMapping: string }) {
      if (input.kind === "class" && input.name === "net.minecraft.server.IntermediaryMain" && input.targetMapping === "obfuscated") {
        return {
          resolved: true,
          status: "resolved" as const,
          resolvedSymbol: { kind: "class", name: "net.minecraft.server.Main", symbol: "net.minecraft.server.Main" },
          candidates: [{ kind: "class", name: "net.minecraft.server.Main", symbol: "net.minecraft.server.Main", matchKind: "exact" as const, confidence: 1 }],
          candidateCount: 1,
          warnings: []
        };
      }
      if (input.kind === "class" && input.name === "net.minecraft.server.Main" && input.targetMapping === "intermediary") {
        return {
          resolved: true,
          status: "resolved" as const,
          resolvedSymbol: { kind: "class", name: "net.minecraft.server.IntermediaryMain", symbol: "net.minecraft.server.IntermediaryMain" },
          candidates: [{ kind: "class", name: "net.minecraft.server.IntermediaryMain", symbol: "net.minecraft.server.IntermediaryMain", matchKind: "exact" as const, confidence: 1 }],
          candidateCount: 1,
          warnings: []
        };
      }
      if (input.kind === "field" && input.name === "f_old" && input.targetMapping === "intermediary") {
        return { resolved: true, resolvedSymbol: { name: "field_1234", owner: "net.minecraft.server.IntermediaryMain" }, warnings: [] };
      }
      if (input.kind === "field" && input.name === "f_new" && input.targetMapping === "intermediary") {
        return { resolved: true, resolvedSymbol: { name: "field_5678", owner: "net.minecraft.server.IntermediaryMain" }, warnings: [] };
      }
      return { resolved: false, candidates: [], warnings: [] };
    }
  };

  const result = await (service as unknown as {
    diffClassSignatures: (input: {
      className: string;
      fromVersion: string;
      toVersion: string;
      mapping: "intermediary";
    }) => Promise<{
      query: { className: string; mapping: string };
      fields: {
        added: Array<{ name: string; ownerFqn: string }>;
        removed: Array<{ name: string; ownerFqn: string }>;
      };
    }>;
  }).diffClassSignatures({
    className: "net.minecraft.server.IntermediaryMain",
    fromVersion: "1.0.0",
    toVersion: "1.0.1",
    mapping: "intermediary"
  });

  // Query should echo user's input
  assert.equal(result.query.className, "net.minecraft.server.IntermediaryMain");
  assert.equal(result.query.mapping, "intermediary");
  // Added members should be remapped
  assert.equal(result.fields.added.length, 1);
  assert.equal(result.fields.added[0].name, "field_5678");
  assert.equal(result.fields.added[0].ownerFqn, "net.minecraft.server.IntermediaryMain");
  // Removed members should be remapped
  assert.equal(result.fields.removed.length, 1);
  assert.equal(result.fields.removed[0].name, "field_1234");
  assert.equal(result.fields.removed[0].ownerFqn, "net.minecraft.server.IntermediaryMain");
});

test("SourceService diffClassSignatures remaps non-obfuscated class per endpoint version", async () => {
  const { SourceService } = await import("../../src/source-service.ts");
  const root = await mkdtemp(join(tmpdir(), "service-diff-versioned-map-"));
  const service = new SourceService(buildTestConfig(root));

  const versions = ["1.0.1", "1.0.0"];
  const versionByJarPath = new Map(versions.map((version) => [join(root, `${version}.jar`), version]));
  stubVersionService(service, root, versions);

  (service as unknown as { explorerService: unknown }).explorerService = {
    async getSignature(input: { fqn: string; jarPath: string }) {
      const version = versionByJarPath.get(input.jarPath);
      if (!version) {
        throw new Error("unknown jar");
      }
      if (version === "1.0.0") {
        if (input.fqn !== "net.minecraft.server.OldMain") {
          throw Object.assign(new Error("class not found"), { code: ERROR_CODES.CLASS_NOT_FOUND });
        }
      } else if (input.fqn !== "net.minecraft.server.NewMain") {
        throw Object.assign(new Error("class not found"), { code: ERROR_CODES.CLASS_NOT_FOUND });
      }
      return {
        constructors: [],
        fields: [],
        methods: [],
        warnings: []
      };
    }
  };

  const mappingCalls: Array<{ version: string; sourceMapping: string; targetMapping: string; name: string }> = [];
  (service as unknown as { mappingService: unknown }).mappingService = {
    async findMapping(input: { version: string; sourceMapping: string; targetMapping: string; name: string }) {
      mappingCalls.push({
        version: input.version,
        sourceMapping: input.sourceMapping,
        targetMapping: input.targetMapping,
        name: input.name
      });
      if (
        input.sourceMapping === "intermediary" &&
        input.targetMapping === "obfuscated" &&
        input.name === "net.minecraft.server.InterMain" &&
        input.version === "1.0.0"
      ) {
        return { resolved: true, resolvedSymbol: { name: "net.minecraft.server.OldMain" }, warnings: [] };
      }
      if (
        input.sourceMapping === "intermediary" &&
        input.targetMapping === "obfuscated" &&
        input.name === "net.minecraft.server.InterMain" &&
        input.version === "1.0.1"
      ) {
        return { resolved: true, resolvedSymbol: { name: "net.minecraft.server.NewMain" }, warnings: [] };
      }
      return { resolved: false, candidates: [], warnings: [] };
    }
  };

  const result = await (service as unknown as {
    diffClassSignatures: (input: {
      className: string;
      fromVersion: string;
      toVersion: string;
      mapping: "intermediary";
    }) => Promise<{
      classChange: string;
      summary: { total: { added: number; removed: number; modified: number } };
    }>;
  }).diffClassSignatures({
    className: "net.minecraft.server.InterMain",
    fromVersion: "1.0.0",
    toVersion: "1.0.1",
    mapping: "intermediary"
  });

  assert.equal(result.classChange, "present_in_both");
  assert.deepEqual(result.summary.total, { added: 0, removed: 0, modified: 0 });
  assert.ok(
    mappingCalls.some(
      (call) =>
        call.version === "1.0.0" &&
        call.sourceMapping === "intermediary" &&
        call.targetMapping === "obfuscated" &&
        call.name === "net.minecraft.server.InterMain"
    )
  );
  assert.ok(
    mappingCalls.some(
      (call) =>
        call.version === "1.0.1" &&
        call.sourceMapping === "intermediary" &&
        call.targetMapping === "obfuscated" &&
        call.name === "net.minecraft.server.InterMain"
    )
  );
});

test("SourceService diffClassSignatures reports remap failures on modified members as one warning per version side", async () => {
  const { SourceService } = await import("../../src/source-service.ts");
  const root = await mkdtemp(join(tmpdir(), "service-diff-modified-remap-warnings-"));
  const service = new SourceService(buildTestConfig(root));

  const versions = ["1.0.1", "1.0.0"];
  stubVersionService(service, root, versions);

  const fieldNames = ["f_a", "f_b", "f_c"];
  (service as unknown as { explorerService: unknown }).explorerService = {
    async getSignature(input: { fqn: string; jarPath: string }) {
      const isOld = input.jarPath.includes("1.0.0");
      return {
        constructors: [],
        // Same names in both versions with a changed type, so every field lands in `modified`.
        fields: fieldNames.map((name) => ({
          ownerFqn: "net.minecraft.server.Main",
          name,
          javaSignature: isOld ? `public int ${name}` : `public long ${name}`,
          jvmDescriptor: isOld ? "I" : "J",
          accessFlags: 0x0001,
          isSynthetic: false
        })),
        methods: [],
        warnings: []
      };
    }
  };

  (service as unknown as { mappingService: unknown }).mappingService = {
    async findMapping(input: { kind: string; name: string; targetMapping: string }) {
      if (input.kind === "class" && input.name === "net.minecraft.server.IntermediaryMain" && input.targetMapping === "obfuscated") {
        return { resolved: true, resolvedSymbol: { name: "net.minecraft.server.Main" }, warnings: [] };
      }
      if (input.kind === "class" && input.name === "net.minecraft.server.Main" && input.targetMapping === "intermediary") {
        return { resolved: true, resolvedSymbol: { name: "net.minecraft.server.IntermediaryMain" }, warnings: [] };
      }
      return { resolved: false, candidates: [], warnings: [] };
    }
  };

  const result = await (service as unknown as {
    diffClassSignatures: (input: {
      className: string;
      fromVersion: string;
      toVersion: string;
      mapping: "intermediary";
    }) => Promise<{
      fields: { modified: Array<{ key: string }> };
      warnings: string[];
    }>;
  }).diffClassSignatures({
    className: "net.minecraft.server.IntermediaryMain",
    fromVersion: "1.0.0",
    toVersion: "1.0.1",
    mapping: "intermediary"
  });

  assert.equal(result.fields.modified.length, 3);
  const fieldRemapWarnings = result.warnings.filter((warning) => /^Could not remap \d+ fields? /.test(warning));
  assert.equal(
    fieldRemapWarnings.length,
    2,
    `expected one aggregated field remap warning per version side, got ${JSON.stringify(result.warnings)}`
  );
  for (const warning of fieldRemapWarnings) {
    assert.match(warning, /^Could not remap 3 fields from obfuscated to intermediary \(f_a, f_b, f_c\)\.$/);
  }
});

test("SourceService diffClassSignatures matches members by their mapped names when obfuscated names differ between versions", async () => {
  const { SourceService } = await import("../../src/source-service.ts");
  const root = await mkdtemp(join(tmpdir(), "service-diff-mapped-match-"));
  const service = new SourceService(buildTestConfig(root));

  const versions = ["1.0.1", "1.0.0"];
  stubVersionService(service, root, versions);

  // The same named API ships under different obfuscated names in each version,
  // and the type of `count` changes from int to long.
  const obfuscated: Record<string, { className: string; fields: Array<[string, string]>; methods: Array<[string, string]> }> = {
    "1.0.0": { className: "a.b.D", fields: [["h", "I"], ["i", "I"]], methods: [["g", "(I)V"]] },
    "1.0.1": { className: "a.b.C", fields: [["d", "I"], ["j", "J"]], methods: [["e", "(I)V"]] }
  };
  const named: Record<string, Record<string, string>> = {
    "1.0.0": { h: "namedField", i: "count", g: "namedMethod" },
    "1.0.1": { d: "namedField", j: "count", e: "namedMethod" }
  };

  (service as unknown as { explorerService: unknown }).explorerService = {
    async getSignature(input: { fqn: string; jarPath: string }) {
      const version = input.jarPath.includes("1.0.0") ? "1.0.0" : "1.0.1";
      const shape = obfuscated[version]!;
      assert.equal(input.fqn, shape.className);
      return {
        constructors: [],
        fields: shape.fields.map(([name, descriptor]) => ({
          ownerFqn: shape.className,
          name,
          javaSignature: `public ${descriptor === "J" ? "long" : "int"} ${name}`,
          jvmDescriptor: descriptor,
          accessFlags: 0x0001,
          isSynthetic: false
        })),
        methods: shape.methods.map(([name, descriptor]) => ({
          ownerFqn: shape.className,
          name,
          javaSignature: `public void ${name}(int)`,
          jvmDescriptor: descriptor,
          accessFlags: 0x0001,
          isSynthetic: false
        })),
        warnings: []
      };
    }
  };

  (service as unknown as { mappingService: unknown }).mappingService = {
    async findMapping(input: {
      version: string;
      kind: string;
      name: string;
      descriptor?: string;
      sourceMapping: string;
      targetMapping: string;
    }) {
      const shape = obfuscated[input.version]!;
      if (input.kind === "class") {
        if (input.name === "com.example.Named" && input.targetMapping === "obfuscated") {
          return exactClassMapping(shape.className);
        }
        if (input.name === shape.className && input.targetMapping === "mojang") {
          return exactClassMapping("com.example.Named");
        }
      } else if (input.sourceMapping === "obfuscated" && input.targetMapping === "mojang") {
        const mappedName = named[input.version]![input.name];
        if (mappedName) {
          return {
            resolved: true,
            resolvedSymbol: { name: mappedName, owner: "com.example.Named", ...(input.descriptor ? { descriptor: input.descriptor } : {}) },
            warnings: []
          };
        }
      }
      return { resolved: false, candidates: [], warnings: [] };
    }
  };

  type Delta = {
    added: Array<{ name: string }>;
    removed: Array<{ name: string }>;
    modified: Array<{ key: string; changed: string[]; from?: { name: string }; to?: { name: string } }>;
  };
  const result = await (service as unknown as {
    diffClassSignatures: (input: {
      className: string;
      fromVersion: string;
      toVersion: string;
      mapping: "mojang";
    }) => Promise<{ classChange: string; fields: Delta; methods: Delta }>;
  }).diffClassSignatures({
    className: "com.example.Named",
    fromVersion: "1.0.0",
    toVersion: "1.0.1",
    mapping: "mojang"
  });

  assert.equal(result.classChange, "present_in_both");
  assert.deepEqual(result.methods.added, []);
  assert.deepEqual(result.methods.removed, []);
  assert.deepEqual(result.methods.modified, []);
  assert.deepEqual(result.fields.added, []);
  assert.deepEqual(result.fields.removed, []);
  assert.equal(result.fields.modified.length, 1);
  assert.equal(result.fields.modified[0]!.key, "count");
  assert.ok(result.fields.modified[0]!.changed.includes("jvmDescriptor"));
  assert.equal(result.fields.modified[0]!.from?.name, "count");
  assert.equal(result.fields.modified[0]!.to?.name, "count");
});
