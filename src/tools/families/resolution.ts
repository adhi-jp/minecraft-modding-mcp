import { z } from "zod";

import { buildSuggestedCall } from "../../build-suggested-call.js";
import { createError, ERROR_CODES, isAppError } from "../../errors.js";
import {
  hasPartialVanillaCoverage,
  resolveBinaryBackedClass,
  type InspectMinecraftDeps
} from "../../entry-tools/inspect-minecraft/internal.js";
import { findJarClassNames } from "../../source/nested-jars.js";
import { READ_THROUGH_MAX_BYTES } from "../../source/file-access.js";
import { isQualifiedNonVanillaClassName, type FindClassRequest } from "../../source/class-source.js";
import {
  defaultNamespaceFailure,
  describeResolvedArtifact,
  resolveCatalogTarget,
  toResolveArtifactRequest,
  withCatalogFieldPaths,
  withMappingApplied,
  withVersionTargetDefaults,
  WORKSPACE_TARGET_ADVICE,
  type CatalogTarget,
  type DefaultNamespaceRecovery,
  type ResolvedCatalogTarget
} from "../artifact-target.js";
import type { SourceMapping } from "../../types.js";
import { defined } from "../items.js";
import { detailSchema, mappingSchema, nonEmptyString, numericInput, targetSchema } from "../schemas.js";
import { dependencyTargetsDisabled } from "../../config.js";
import { FABRIC_API_DEPENDENCY, libraryClassRoute } from "./source.js";
import type {
  CatalogNextAction,
  CatalogServices,
  CatalogStatus,
  CatalogToolSpec,
  CatalogTruncation,
  CatalogWarning,
  ServiceSuggestedCall
} from "../types.js";

/**
 * Resolution family: listing versions, resolving and indexing artifacts,
 * listing and reading the files inside an artifact, and finding classes by
 * name. Except for namesOnly, each target-taking tool returns `result.artifact` so the caller can
 * reuse `{ kind: "artifact", artifactId }`.
 */

const ALL_TARGET_KINDS = ["artifact", "version", "jar", "coordinate", "workspace", "dependency"] as const;
const RESOLVABLE_TARGET_KINDS = ["version", "jar", "coordinate", "workspace", "dependency"] as const;

// ---------------------------------------------------------------------------
// version-list
// ---------------------------------------------------------------------------

const versionListInput = z.strictObject({
  includeSnapshots: z.boolean().default(false),
  limit: numericInput(z.number().int().min(1).max(200)).default(20).describe("Default 20, per release type.")
});

export const versionListSpec: CatalogToolSpec<z.output<typeof versionListInput>> = {
  name: "version-list",
  description:
    "List Minecraft versions from Mojang's version manifest: releases, then snapshots, each newest first, " +
    "with the latest release and snapshot and the versions already cached locally.",
  annotations: { readOnlyHint: true },
  inputSchema: versionListInput,
  examples: [{}, { includeSnapshots: true, limit: 5 }],
  statuses: ["ok"],
  primaryKey: "versions",
  handler: async (input, call) => {
    const output = await call.services.listVersions({
      includeSnapshots: input.includeSnapshots,
      limit: input.limit
    });
    const cached = new Set(output.cached);
    const entry = (type: "release" | "snapshot") => (version: { id: string; unobfuscated: boolean }) => ({
      version: version.id,
      type,
      unobfuscated: version.unobfuscated,
      cached: cached.has(version.id)
    });
    return {
      result: {
        versions: [...output.releases.map(entry("release")), ...(output.snapshots ?? []).map(entry("snapshot"))],
        latest: output.latest,
        cached: output.cached,
        totalAvailable: output.totalAvailable
      },
      warnings: output.warnings ?? []
    };
  }
};

// ---------------------------------------------------------------------------
// artifact-resolve
// ---------------------------------------------------------------------------

const artifactResolveInput = z.strictObject({
  target: targetSchema(RESOLVABLE_TARGET_KINDS),
  mapping: mappingSchema.optional(),
  sourcePriority: z.enum(["loom-first", "maven-first"]).optional(),
  allowDecompile: z.boolean().default(true),
  gradleUserHome: nonEmptyString.optional(),
  preferProjectVersion: z
    .boolean()
    .optional()
    .describe("Use the Minecraft version of target.projectPath instead of target.version."),
  strictVersion: z.boolean().optional().describe("Fail instead of serving another version's source."),
  detail: detailSchema("summary")
});

type ArtifactResolveInput = z.output<typeof artifactResolveInput>;

/**
 * The resolver's strict-version failure with its recovery call rebuilt from
 * the request: the resolver suggests only the version with
 * `strictVersion: false`, which drops the `mapping` (an approximated version
 * comes only from the Mojang-named Loom discovery, so without it the retry
 * resolves another artifact), `target.projectPath`, `target.scope` and the
 * other tuning. Any other error is returned as it is.
 */
function withStrictVersionRetry(caught: unknown, input: ArtifactResolveInput): unknown {
  if (
    input.strictVersion !== true ||
    !isAppError(caught) ||
    caught.code !== ERROR_CODES.VERSION_NOT_FOUND ||
    caught.details?.requestedVersion === undefined ||
    caught.details?.selectedSourceJar === undefined
  ) {
    return caught;
  }
  const { suggestedCall: _lossyRetry, ...details } = caught.details;
  return createError({
    code: caught.code,
    message: caught.message,
    details: {
      ...details,
      ...buildSuggestedCall({
        tool: "artifact-resolve",
        params: { ...requestParams(input), strictVersion: false }
      })
    }
  });
}

/** The request as the caller sent it: the input without the values its schema defaulted. */
function requestParams(input: ArtifactResolveInput): Record<string, unknown> {
  return {
    target: input.target,
    ...defined({
      mapping: input.mapping,
      sourcePriority: input.sourcePriority,
      allowDecompile: input.allowDecompile === false ? false : undefined,
      gradleUserHome: input.gradleUserHome,
      preferProjectVersion: input.preferProjectVersion,
      strictVersion: input.strictVersion,
      detail: input.detail === "summary" ? undefined : input.detail
    })
  };
}

/**
 * For a tool without a `mapping` input whose request names no class: the
 * artifact-resolve call that serves the same target in obfuscated names.
 */
function obfuscatedArtifactRetry(target: unknown): DefaultNamespaceRecovery {
  return { retry: { tool: "artifact-resolve", params: { target, mapping: "obfuscated" } } };
}

export const artifactResolveSpec: CatalogToolSpec<ArtifactResolveInput> = {
  name: "artifact-resolve",
  description:
    "Resolve a version, jar, coordinate, workspace or dependency target to a source artifact. Reuse " +
    'result.artifact.artifactId in other tools as target {"kind":"artifact","artifactId":"..."}. ' +
    "The resolution options live only on this tool. " +
    'Example: {"target":{"kind":"version","version":"1.21.10"},"mapping":"mojang"}',
  annotations: { readOnlyHint: true },
  inputSchema: artifactResolveInput,
  examples: [
    { target: { kind: "version", version: "1.21.10" } },
    { target: { kind: "workspace", projectPath: "/path/to/mod" }, detail: "standard" }
  ],
  statuses: ["ok"],
  primaryKey: "artifact",
  detailProjection: {
    default: "summary",
    minimumLevel: {
      artifactContents: "standard",
      adjacentSourceCandidates: "standard",
      binaryJarPath: "standard",
      coordinate: "standard",
      repoUrl: "standard",
      resolvedSourceJarPath: "standard",
      provenance: "full",
      sampleEntries: "full"
    }
  },
  handler: async (input, call) => {
    const { target, mapping, defaulted } = withVersionTargetDefaults(input.target as CatalogTarget, input.mapping);
    const resolved = await withCatalogFieldPaths(target, () => call.services.resolveArtifact({
      ...toResolveArtifactRequest(target),
      ...defined({
        mapping,
        sourcePriority: input.sourcePriority,
        allowDecompile: input.allowDecompile,
        gradleUserHome: input.gradleUserHome,
        preferProjectVersion: input.preferProjectVersion,
        strictVersion: input.strictVersion
      }),
      includeSampleEntries: input.detail === "full"
    })).catch((caught: unknown) => {
      const params = requestParams(input);
      const recovered = defaultNamespaceFailure(caught, target.version!, defaulted, mapping, {
        retry: { tool: "artifact-resolve", params: { ...params, mapping: "obfuscated" } },
        sameCall: { tool: "artifact-resolve", params }
      });
      throw recovered !== caught ? recovered : withStrictVersionRetry(caught, input);
    });
    const described = describeResolvedArtifact(resolved);
    return {
      result: {
        artifact: {
          ...described.artifact,
          ...defined({
            artifactAlias: resolved.artifactAlias,
            requestedMapping: resolved.requestedMapping,
            origin: resolved.origin,
            isDecompiled: resolved.isDecompiled,
            qualityFlags: resolved.qualityFlags,
            artifactContents: resolved.artifactContents,
            adjacentSourceCandidates: resolved.adjacentSourceCandidates,
            binaryJarPath: resolved.binaryJarPath,
            coordinate: resolved.coordinate,
            repoUrl: resolved.repoUrl,
            resolvedSourceJarPath: resolved.resolvedSourceJarPath,
            provenance: resolved.provenance,
            sampleEntries: resolved.sampleEntries
          })
        }
      },
      warnings: described.warnings
    };
  }
};

// ---------------------------------------------------------------------------
// artifact-index
// ---------------------------------------------------------------------------

const artifactIndexInput = z.strictObject({
  target: targetSchema(ALL_TARGET_KINDS),
  force: z.boolean().default(false).describe("Rebuild even when the index is current.")
});

export const artifactIndexSpec: CatalogToolSpec<z.output<typeof artifactIndexInput>> = {
  name: "artifact-index",
  description:
    "Rebuild the cached file and symbol index of an artifact. A target that is not cached yet is resolved and " +
    "indexed first; force: true rebuilds an index that is already current.",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  inputSchema: artifactIndexInput,
  examples: [{ target: { kind: "version", version: "1.21.10" }, force: true }],
  statuses: ["ok"],
  primaryKey: "artifact",
  handler: async (input, call) => {
    const target = await resolveCatalogTarget(call.services, input.target as CatalogTarget, {}, obfuscatedArtifactRetry(input.target));
    const output = await call.services.indexArtifact({ artifactId: target.artifactId, force: input.force });
    return {
      result: {
        artifact: {
          ...withMappingApplied(target.artifact, output.mappingApplied),
          reindexed: output.reindexed,
          reason: output.reason,
          counts: output.counts,
          indexedAt: output.indexedAt
        }
      },
      warnings: target.warnings
    };
  }
};

// ---------------------------------------------------------------------------
// file-list
// ---------------------------------------------------------------------------

const fileListInput = z.strictObject({
  target: targetSchema(ALL_TARGET_KINDS),
  entries: z.enum(["source", "jar"]).default("source"),
  prefix: nonEmptyString.optional().describe('Path prefix, e.g. "net/minecraft/world/item/".'),
  limit: numericInput(z.number().int().min(1).max(2000)).default(200).describe("Default 200."),
  cursor: nonEmptyString.optional().describe("meta.pagination.nextCursor of the previous page.")
});

export const fileListSpec: CatalogToolSpec<z.output<typeof fileListInput>> = {
  name: "file-list",
  description:
    'List indexed Java paths (default) or all files in the backing jar (entries: "jar", including assets/ and data/). ' +
    "Filter by prefix and page with limit. Pass meta.pagination.nextCursor as cursor for the next page.",
  annotations: { readOnlyHint: true },
  inputSchema: fileListInput,
  examples: [{ target: { kind: "version", version: "1.21.10" }, prefix: "net/minecraft/world/item/" }],
  statuses: ["ok"],
  primaryKey: "files",
  handler: async (input, call) => {
    // A prefix names a package, which is spelled differently in obfuscated names.
    const recovery = input.prefix === undefined ? obfuscatedArtifactRetry(input.target) : {};
    const target = await resolveCatalogTarget(
      call.services, input.target as CatalogTarget, {}, recovery, input.entries === "jar" ? "jar-entries" : undefined
    );
    const output = await call.services.listArtifactFiles({
      artifactId: target.artifactId,
      entries: input.entries,
      ...defined({ prefix: input.prefix, cursor: input.cursor }),
      limit: input.limit
    });
    const nextActions: CatalogNextAction[] = [];
    if (output.nextCursor !== undefined || output.jarPrefixMatch) {
      nextActions.push({
        tool: "file-list",
        params: {
          target: { kind: "artifact", artifactId: target.artifactId },
          ...(input.entries === "jar" || output.jarPrefixMatch ? { entries: "jar" } : {}),
          ...defined({ prefix: input.prefix, cursor: output.nextCursor }),
          limit: input.limit
        },
        reason: output.jarPrefixMatch ? "List matching files in the backing jar." : "Read the next page."
      });
    }
    const warnings = [...target.warnings, ...output.warnings];
    if (target.target.kind === "workspace" && output.items.length === 0) warnings.push(WORKSPACE_TARGET_ADVICE);
    return {
      result: {
        files: output.items,
        artifact: withMappingApplied(target.artifact, output.mappingApplied)
      },
      warnings,
      pagination: {
        hasMore: output.nextCursor !== undefined,
        ...(output.nextCursor !== undefined ? { nextCursor: output.nextCursor } : {})
      },
      nextActions
    };
  }
};

// ---------------------------------------------------------------------------
// file-read
// ---------------------------------------------------------------------------

const fileReadInput = z.strictObject({
  target: targetSchema(ALL_TARGET_KINDS),
  filePath: nonEmptyString.describe('Path inside the artifact, e.g. "net/minecraft/world/item/Item.java".'),
  maxBytes: numericInput(z.number().int().min(1)).optional()
});

/** A path of a Java source or class file. */
const CLASS_FILE_PATH = /\.(?:java|class)$/;

export const fileReadSpec: CatalogToolSpec<z.output<typeof fileReadInput>> = {
  name: "file-read",
  description:
    "Read one file inside an artifact by its path: a source file, or a resource or data file of the backing jar. " +
    "Omit mapping. maxBytes caps the returned content. A cut is reported in meta.truncation. " +
    'Example: {"target":{"kind":"version","version":"1.21.10"},"filePath":"net/minecraft/world/item/Item.java"}',
  annotations: { readOnlyHint: true },
  inputSchema: fileReadInput,
  examples: [
    {
      target: { kind: "version", version: "1.21.10" },
      filePath: "net/minecraft/world/item/Item.java",
      maxBytes: 65536
    }
  ],
  statuses: ["ok"],
  primaryKey: "content",
  handler: async (input, call) => {
    // A class file's path names its class; a resource path is the same in every namespace.
    const recovery = CLASS_FILE_PATH.test(input.filePath) ? {} : obfuscatedArtifactRetry(input.target);
    const target = await resolveCatalogTarget(
      call.services, input.target as CatalogTarget, {}, recovery,
      input.filePath.toLowerCase().endsWith(".java") ? undefined : "resource"
    );
    const output = await call.services.getArtifactFile({
      artifactId: target.artifactId,
      filePath: input.filePath,
      ...defined({ maxBytes: input.maxBytes })
    }).catch((error: unknown) => {
      if (target.target.kind !== "workspace" || !isAppError(error) || error.code !== ERROR_CODES.FILE_NOT_FOUND) {
        throw error;
      }
      const existing = error.details?.nextAction;
      const nextAction = [existing, WORKSPACE_TARGET_ADVICE.message].filter(Boolean).join(" ");
      throw createError({ code: error.code, message: error.message, details: { ...error.details, nextAction } });
    });
    const warnings = [...target.warnings];
    if (
      output.truncated && output.deliveryMode === "jar-read-through" &&
      (input.maxBytes ?? call.config.maxContentBytes) >= READ_THROUGH_MAX_BYTES
    ) {
      warnings.push("The server capped this jar entry at 512 KiB. A larger maxBytes returns no more content.");
    }
    const truncation: CatalogTruncation[] = output.truncated ? [{ field: "content", limitedBy: "maxBytes" }] : [];
    return {
      result: {
        content: output.content,
        filePath: output.filePath,
        contentBytes: output.contentBytes,
        ...defined({ deliveryMode: output.deliveryMode, contentOmittedReason: output.contentOmittedReason }),
        artifact: withMappingApplied(target.artifact, output.mappingApplied)
      },
      warnings,
      truncation
    };
  }
};

// ---------------------------------------------------------------------------
// class-find
// ---------------------------------------------------------------------------

const classFindInput = z
  .strictObject({
    target: targetSchema(ALL_TARGET_KINDS),
    className: nonEmptyString.describe('Simple ("Blocks") or fully qualified class name. Nested classes return binary names (a.b.Outer$Inner).'),
    namesOnly: z.boolean().optional().describe("Use only with a binary jar target. Omit mapping. Reads class entries without Java and returns no artifact or source locations."),
    mapping: mappingSchema
      .optional()
      .describe("Namespace the target is resolved in, of className and the classes returned; not with an artifact target."),
    limit: numericInput(z.number().int().min(1).max(200)).default(20).describe("Default 20.")
  })
  .superRefine((value, ctx) => {
    if (value.namesOnly && value.target.kind !== "jar") {
      ctx.addIssue({ code: "custom", path: ["namesOnly"], message: 'namesOnly requires a "jar" target.' });
    }
    if (value.namesOnly && value.mapping !== undefined && value.target.kind !== "artifact") {
      ctx.addIssue({ code: "custom", path: ["mapping"], message: "Omit mapping to search the jar's own names." });
    }
    // A stored artifact keeps its namespace, and the class lookup translates no name.
    if (value.mapping !== undefined && value.target.kind === "artifact") {
      ctx.addIssue({
        code: "custom",
        path: ["mapping"],
        message:
          '"mapping" is not accepted with target kind "artifact": the artifact keeps the namespace it was resolved in. ' +
          "Resolve the target in another namespace, or translate the name with symbol-map."
      });
    }
  });

/** The binary-backed lookup a workspace with partial vanilla source coverage falls back to. */
function binaryLookupDeps(services: CatalogServices): InspectMinecraftDeps {
  return {
    checkSymbolExists: (input: Parameters<NonNullable<InspectMinecraftDeps["checkSymbolExists"]>>[0]) =>
      services.checkSymbolExists(input)
  } as Pick<InspectMinecraftDeps, "checkSymbolExists"> as InspectMinecraftDeps;
}

/**
 * The version and namespace of the target's artifact when its sources leave
 * out net.minecraft: the resolver's output for a resolved target, the stored
 * artifact for an `artifact` target. Undefined for full coverage.
 */
function partialCoverageArtifact(
  target: ResolvedCatalogTarget
): { version?: string; mappingApplied?: SourceMapping } | undefined {
  if (target.resolved !== undefined) {
    return hasPartialVanillaCoverage(target.resolved)
      ? defined({ version: target.resolved.version, mappingApplied: target.resolved.mappingApplied })
      : undefined;
  }
  const stored = target.stored;
  return stored?.qualityFlags.includes(PARTIAL_VANILLA_COVERAGE_FLAG)
    ? defined({ version: stored.version, mappingApplied: stored.mappingApplied })
    : undefined;
}

/** The quality flag of an artifact whose sources leave out net.minecraft. */
const PARTIAL_VANILLA_COVERAGE_FLAG = "partial-source-no-net-minecraft";

/** The most matches one class lookup returns. */
const FIND_CLASS_SERVICE_CAP = 200;

/** True when a service suggestion reads the artifact `artifactId`, by an artifact target or an `artifactId` input. */
function readsArtifact(suggestion: ServiceSuggestedCall, artifactId: string): boolean {
  const params = suggestion.params as { artifactId?: unknown; target?: { kind?: unknown; artifactId?: unknown } };
  return params.artifactId === artifactId || (params.target?.kind === "artifact" && params.target.artifactId === artifactId);
}

/**
 * True when the service searched the nested class inventories of the
 * artifact: a Jar-in-Jar shell with a binary jar and a non-empty inventory,
 * the conditions under which `findClassIncludingNested` reads them.
 */
function searchedBundledInventories(target: ResolvedCatalogTarget): boolean {
  const facts = target.resolved ?? target.stored;
  return facts !== undefined &&
    facts.qualityFlags.includes("shell-jar") &&
    Boolean(facts.binaryJarPath) &&
    (facts.provenance?.nestedJars?.length ?? 0) > 0;
}

/** Whether the artifact is the Fabric API umbrella, by its Maven coordinate. */
function isFabricApiUmbrellaArtifact(target: ResolvedCatalogTarget): boolean {
  const facts = target.resolved ?? target.stored;
  const coordinate = facts?.coordinate ?? facts?.provenance?.resolvedFrom?.coordinate;
  const [group, name] = (coordinate ?? "").split(":").map((part) => part.trim());
  return group === FABRIC_API_DEPENDENCY.group && name === FABRIC_API_DEPENDENCY.name;
}

/**
 * The template for a miss in the Fabric API umbrella: the same search on the
 * owning module's own target, a `dependency` target or, where dependency
 * targets are disabled, a Maven `coordinate`.
 */
function fabricModuleRoute(): { target: Record<string, string>; reason: string } {
  const { group } = FABRIC_API_DEPENDENCY;
  return {
    target: dependencyTargetsDisabled()
      ? { kind: "coordinate", coordinate: `${group}:<fabric-module>:<module-version>` }
      : { kind: "dependency", group, name: "<fabric-module>", dependencyVersion: "<module-version>" },
    reason: "Replace <fabric-module> and <module-version> with the module that supplies the class and its version."
  };
}

/** `count` counts every candidate seen, including those beyond `limit`. */
function classStatus(count: number): CatalogStatus {
  if (count === 0) return "not_found";
  return count === 1 ? "ok" : "ambiguous";
}

export const classFindSpec: CatalogToolSpec<z.output<typeof classFindInput>> = {
  name: "class-find",
  description:
    "Find classes by name, including nested jars. Returns binary names. Status is ok, ambiguous or not_found. " +
    "For a local binary jar, use namesOnly:true to check for a class or get its full name without decompiling. " +
    "Omit it for source locations. List the jar's own classes with mod-inspect withClasses:true. " +
    'Example: {"target":{"kind":"jar","jarPath":"/mods/a.jar"},"className":"Widget","namesOnly":true}',
  annotations: { readOnlyHint: true },
  inputSchema: classFindInput,
  examples: [
    { target: { kind: "version", version: "1.21.10" }, className: "Blocks" },
    { target: { kind: "jar", jarPath: "/mods/a.jar" }, className: "Widget", namesOnly: true }
  ],
  statuses: ["ok", "ambiguous", "not_found"],
  primaryKey: "classes",
  handler: async (input, call) => {
    if (input.namesOnly) {
      const jar = input.target as CatalogTarget;
      const names = await findJarClassNames(call.config.cacheDir, jar.jarPath!, input.className, input.limit + 1);
      return {
        result: {
          status: classStatus(names.length),
          classes: names.slice(0, input.limit).map((className) => ({ className, binaryOnly: true }))
        },
        truncation: names.length > input.limit ? [{ field: "classes", limitedBy: "limit" }] : []
      };
    }
    const target = await resolveCatalogTarget(
      call.services,
      input.target as CatalogTarget,
      defined({ mapping: input.mapping }),
      { sameCall: { tool: call.tool, params: input } }
    );
    // One match beyond `limit` tells a cut list and an ambiguous name apart.
    // At the service's cap a full page may already be cut.
    const lookahead = Math.min(input.limit + 1, FIND_CLASS_SERVICE_CAP);
    // Binary names (`a.b.Outer$Inner`) are the names every class tool accepts.
    const request: FindClassRequest = {
      className: input.className,
      artifactId: target.artifactId,
      limit: lookahead,
      classNameForm: "binary"
    };
    const output = await call.services.findClassIncludingNested(request);
    const cut =
      output.matches.length > input.limit ||
      output.total > output.matches.length ||
      (input.limit >= FIND_CLASS_SERVICE_CAP && output.matches.length >= FIND_CLASS_SERVICE_CAP);
    const candidateCount = output.matches.length;
    let classes: Array<Record<string, unknown>> = output.matches.slice(0, input.limit).map((match) => ({
      className: match.qualifiedName,
      filePath: match.filePath,
      line: match.line,
      symbolKind: match.symbolKind,
      ...defined({ nested: match.nested, enclosingClass: match.enclosingClass })
    }));
    const warnings: Array<string | CatalogWarning> = [...target.warnings, ...output.warnings];
    let serviceSuggestedCalls: ServiceSuggestedCall[] = output.suggestedCall !== undefined ? [output.suggestedCall] : [];

    // An artifact whose sources omit net.minecraft cannot answer a vanilla
    // class from its index, whichever target named it; the class is then
    // confirmed in the binary jar.
    const coverage = output.total === 0 && !isQualifiedNonVanillaClassName(input.className)
      ? partialCoverageArtifact(target)
      : undefined;
    if (coverage !== undefined) {
      const fallback = await resolveBinaryBackedClass(binaryLookupDeps(call.services), input.className, {
        ...defined({ version: coverage.version, mapping: coverage.mappingApplied })
      });
      if (fallback !== undefined) {
        classes = [{ className: fallback.className, binaryOnly: true }];
        warnings.push(...fallback.warnings, {
          code: "binary-fallback",
          severity: "info",
          message:
            "The artifact's sources omit net.minecraft, so the class was confirmed in the binary jar; it has no source file in this artifact."
        });
        serviceSuggestedCalls = [];
      }
    }
    // Source tools read a class by its fully qualified name only.
    serviceSuggestedCalls = serviceSuggestedCalls.filter((suggestion) =>
      suggestion.tool !== "get-class-source" || String(suggestion.params.className ?? "").includes(".")
    );

    // A qualified loader or library class is not in a Minecraft artifact; its own dependency is searched instead.
    const nextActions: CatalogNextAction[] = [];
    const library = classes.length === 0 && candidateCount === 0
      ? libraryClassRoute(target, input.className)
      : undefined;
    if (library !== undefined) {
      warnings.push({ code: "library-class", severity: "info", message: library.hint });
      // A library is read in its own names, so `mapping` does not carry over.
      nextActions.push({
        tool: "class-find",
        params: { target: library.target, className: input.className, limit: input.limit },
        reason: library.reason,
        ...(library.template ? { template: true as const } : {})
      });
      // The class is not in this artifact, so the service's advice to read it there is a dead end.
      serviceSuggestedCalls = serviceSuggestedCalls.filter((suggestion) => !readsArtifact(suggestion, target.artifactId));
    }

    if (library === undefined && classes.length === 0 && candidateCount === 0 && searchedBundledInventories(target)) {
      warnings.push({
        code: "bundled-modules-only",
        severity: "info",
        message:
          "This artifact is a Jar-in-Jar shell: the search covered its own classes and the class inventories of the bundled jars it could read " +
          `and found no class named "${input.className}". ` +
          "A class of a module that ships outside this artifact has to be searched through that module's own target."
      });
      // Only the Fabric API umbrella names its modules' target; no other shell does.
      if (isFabricApiUmbrellaArtifact(target)) {
        const route = fabricModuleRoute();
        nextActions.push({
          tool: "class-find",
          params: { target: route.target, className: input.className, limit: input.limit },
          reason: route.reason,
          template: true
        });
      }
    }

    const truncation: CatalogTruncation[] = cut ? [{ field: "classes", limitedBy: "limit" }] : [];
    return {
      result: {
        status: classStatus(Math.max(classes.length, candidateCount)),
        classes,
        artifact: target.artifact
      },
      warnings,
      nextActions,
      serviceSuggestedCalls,
      truncation
    };
  }
};

export const RESOLUTION_TOOL_SPECS: readonly CatalogToolSpec[] = [
  versionListSpec,
  artifactResolveSpec,
  artifactIndexSpec,
  fileListSpec,
  fileReadSpec,
  classFindSpec
];
