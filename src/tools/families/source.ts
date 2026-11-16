import { randomBytes } from "node:crypto";
import { mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";

import { z } from "zod";

import { mapWithConcurrencyLimit } from "../../concurrency.js";
import { problemClassification } from "../../error-mapping.js";
import { createError, ERROR_CODES, isAppError } from "../../errors.js";
import { normalizePathForHost } from "../../path-converter.js";
import type { FindClassRequest } from "../../source/class-source.js";
import type { FindClassOutput, GetClassMembersOutput, GetClassSourceOutput, SourceMode } from "../../source-service.js";
import type { SourceMapping } from "../../types.js";
import { resolveCatalogTarget, withMappingApplied, type CatalogTarget, type ResolvedCatalogTarget } from "../artifact-target.js";
import { defined, failedItem as failedWorkItem, FollowUps, itemCounts, type FailedItem as FailedWorkItem } from "../items.js";
import { detailSchema, mappingSchema, nonEmptyString, numericInput, targetSchema } from "../schemas.js";
import type {
  CatalogCall,
  CatalogStatus,
  CatalogToolSpec,
  CatalogTruncation,
  CatalogWarning
} from "../types.js";

/**
 * Source family: reading class source, writing it to files, and listing the
 * bytecode members of classes. Each call resolves its target once and reads
 * 1 to 50 classes from that artifact; every class gets its own item with a
 * status, and a class that fails carries its error inside its item. Only
 * invalid input or a target that cannot be resolved fails the whole call.
 */

const ALL_TARGET_KINDS = ["artifact", "version", "jar", "coordinate", "workspace", "dependency"] as const;

/** Classes read at the same time within one call. */
const ITEM_CONCURRENCY = 4;

/** The line window the source service reads in snippet mode when no range or `maxLines` is given. */
const DEFAULT_SNIPPET_LINES = 200;

/**
 * The characters of one class's member outline when no `maxChars` is given.
 * An outline has no other bound (one of a large registry class runs past
 * 100,000 characters), and MCP clients cut or refuse a reply far smaller.
 */
const DEFAULT_OUTLINE_CHARS = 40_000;

const classesSchema = z
  .array(nonEmptyString)
  .min(1)
  .max(50)
  .describe('1-50 fully qualified class names, e.g. ["net.minecraft.world.item.Item"].');

const sourceModeSchema = z.enum(["metadata", "snippet", "full"]);

/**
 * Fields that address a position inside one class (a line range or a page
 * cursor) and so are accepted only when `classes` holds exactly one class.
 */
function singleClassFields<T extends { classes: string[] }>(fields: ReadonlyArray<keyof T & string>) {
  return (value: T, ctx: z.RefinementCtx) => {
    if (value.classes.length === 1) return;
    for (const field of fields) {
      if (value[field] !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: `"${field}" is accepted only with exactly one class in "classes".`
        });
      }
    }
  };
}

// ---------------------------------------------------------------------------
// Items, statuses and errors
// ---------------------------------------------------------------------------

type FailedItem = FailedWorkItem<{ className: string }>;

/** The status of a class whose read failed with `code`. */
function failureStatus(code: string): CatalogStatus {
  switch (code) {
    case ERROR_CODES.CLASS_NOT_FOUND:
      return "not_found";
    case ERROR_CODES.NESTED_JAR_AMBIGUOUS:
      return "ambiguous";
    case ERROR_CODES.MAPPING_NOT_APPLIED:
    case ERROR_CODES.MAPPING_UNAVAILABLE:
    case ERROR_CODES.DECOMPILE_DISABLED:
      return "unavailable";
    default:
      return "error";
  }
}

/** The item for a class whose read failed; see `failedItem` in `items.ts`. */
function failedItem(className: string, caught: unknown, call: CatalogCall, followUps: FollowUps): FailedItem {
  return failedWorkItem({ className }, caught, call, followUps, failureStatus);
}

function writeFailure(className: string, outputDir: string, path: string, errno: string | undefined): FailedItem {
  return {
    className,
    status: "error",
    error: {
      code: ERROR_CODES.INVALID_INPUT,
      detail: `outputDir "${outputDir}": "${path}" could not be written (${errno ?? "unknown error"}).`,
      ...problemClassification(ERROR_CODES.INVALID_INPUT, undefined)
    }
  };
}

function leavesOutputDir(className: string, outputDir: string, path: string): FailedItem {
  return {
    className,
    status: "error",
    error: {
      code: ERROR_CODES.INVALID_INPUT,
      detail:
        `outputDir "${outputDir}": the destination "${path}" leaves outputDir through a symbolic link, ` +
        "so nothing was written for this class.",
      ...problemClassification(ERROR_CODES.INVALID_INPUT, undefined)
    }
  };
}

/** True when `path` is `root` or lies below it. */
function isWithin(root: string, path: string): boolean {
  const inside = relative(root, path);
  return inside === "" || (inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside));
}

/** Creates `outputDir` when missing and returns it with its symbolic links resolved. */
async function prepareOutputDir(outputDir: string): Promise<string> {
  await mkdir(outputDir, { recursive: true });
  return realpath(outputDir);
}

/** The nearest existing directory at or above `dir`, with its symbolic links resolved. */
async function realExistingAncestor(dir: string): Promise<string> {
  for (let current = dir; ; current = dirname(current)) {
    try {
      return await realpath(current);
    } catch (caught) {
      if ((caught as NodeJS.ErrnoException).code !== "ENOENT" || dirname(current) === current) throw caught;
    }
  }
}

/**
 * Writes `text` to a new file beside `path` and renames it over `path`: a
 * symbolic link at `path` is replaced instead of followed, and a failed write
 * leaves no partial file behind.
 */
async function writeReplacing(path: string, text: string): Promise<void> {
  const temporary = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    // "wx" creates the file and refuses any existing entry, a link included.
    await writeFile(temporary, text, { encoding: "utf8", flag: "wx" });
    await rename(temporary, path);
  } catch (caught) {
    await rm(temporary, { force: true });
    throw caught;
  }
}

/** Fields of an item read from another artifact or namespace than the call's artifact. */
function itemContext(
  shared: ResolvedCatalogTarget,
  artifactMapping: SourceMapping | undefined,
  output: { artifactId: string },
  namespace: SourceMapping
): Record<string, unknown> {
  return {
    ...(output.artifactId !== shared.artifactId ? { artifactId: output.artifactId } : {}),
    ...(artifactMapping !== undefined && namespace !== artifactMapping ? { mappingApplied: namespace } : {})
  };
}

/** The request options the class services take from the target beside the artifact. */
function targetContext(target: CatalogTarget) {
  return defined({ projectPath: target.projectPath, scope: target.scope });
}

/** Recovery must not turn a source call that declined decompilation into one that permits it. */
function sourceRecoveryError(caught: unknown, allowDecompile: boolean | undefined): unknown {
  if (allowDecompile !== false || !isAppError(caught) || caught.details === undefined) return caught;
  const preserve = (suggestion: unknown) => {
    if (typeof suggestion !== "object" || suggestion === null) return suggestion;
    const action = suggestion as { tool?: unknown; params?: unknown };
    if (!["resolve-artifact", "get-class-source", "artifact-resolve", "source-read", "source-export"].includes(String(action.tool))) {
      return suggestion;
    }
    if (typeof action.params !== "object" || action.params === null || Array.isArray(action.params)) return suggestion;
    return { ...suggestion, params: { ...action.params, allowDecompile: false } };
  };
  return createError({
    code: caught.code,
    message: caught.message,
    details: {
      ...caught.details,
      ...(caught.details.suggestedCall !== undefined ? { suggestedCall: preserve(caught.details.suggestedCall) } : {}),
      ...(Array.isArray(caught.details.exampleCalls) ? { exampleCalls: caught.details.exampleCalls.map(preserve) } : {})
    }
  });
}

/**
 * The item for a class whose source needs the decompilation this call
 * declined. Its recovery is exactly what the call declined, so instead of the
 * service's suggestions, which `sourceRecoveryError` would turn back into the
 * declined call, it offers the same call with decompilation allowed and the
 * bytecode member listing, which needs none.
 */
function declinedDecompileItem(
  className: string,
  caught: unknown,
  call: CatalogCall,
  followUps: FollowUps,
  retry: Record<string, unknown>,
  input: { target: unknown; mapping?: SourceMapping }
): FailedItem | undefined {
  if (!isAppError(caught) || caught.code !== ERROR_CODES.DECOMPILE_DISABLED) return undefined;
  followUps.add({
    tool: call.tool,
    params: retry,
    reason: `Read ${className} with decompilation allowed.`
  });
  followUps.add({
    tool: "member-list",
    params: { target: input.target, classes: [className], ...defined({ mapping: input.mapping }) },
    reason: `List the members of ${className} from its bytecode, which needs no decompilation.`
  });
  const { suggestedCall: _retry, exampleCalls: _examples, ...details } = caught.details ?? {};
  return failedItem(className, createError({ code: caught.code, message: caught.message, details }), call, followUps);
}

/** Why a class missing from a version target can be found with `scope: "vanilla"`. */
const VANILLA_SCOPE_REASON =
  'Client-only classes can be missing from merged split-source indexes; scope "vanilla" decompiles the client jar, which contains them.';

/**
 * Offers the same call on the `vanilla` scope of a version target when a
 * class is missing from that target's artifact: a merged or loader index can
 * leave out client-only classes, which the vanilla client jar holds.
 */
function offerVanillaScope(
  caught: unknown,
  target: CatalogTarget,
  followUps: FollowUps,
  tool: string,
  params: Record<string, unknown>
): void {
  if (!isAppError(caught) || caught.code !== ERROR_CODES.CLASS_NOT_FOUND) return;
  if (target.kind !== "version" || target.scope === "vanilla") return;
  followUps.add({
    tool,
    params: { target: { kind: "version", version: target.version, scope: "vanilla" }, ...params },
    reason: VANILLA_SCOPE_REASON
  });
}

async function resolveSourceTarget(
  call: CatalogCall,
  target: CatalogTarget,
  input: { mapping?: SourceMapping; allowDecompile?: boolean } & Record<string, unknown>
): Promise<ResolvedCatalogTarget> {
  try {
    return await resolveCatalogTarget(
      call.services,
      target,
      defined({ mapping: input.mapping, allowDecompile: input.allowDecompile }),
      { sameCall: { tool: call.tool, params: input } }
    );
  } catch (caught) {
    throw sourceRecoveryError(caught, input.allowDecompile);
  }
}

type ReadOutcome<T> = { className: string; output: T };

function firstOutput<T>(outcomes: ReadonlyArray<ReadOutcome<T> | FailedItem>): T | undefined {
  return outcomes.find((outcome): outcome is ReadOutcome<T> => "output" in outcome)?.output;
}

// ---------------------------------------------------------------------------
// source-read
// ---------------------------------------------------------------------------

const sourceReadInput = z
  .strictObject({
    target: targetSchema(ALL_TARGET_KINDS),
    classes: classesSchema,
    mapping: mappingSchema.optional().describe("Namespace of the class names; default the artifact's."),
    allowDecompile: z.boolean().optional().describe("Allow source decompilation on this call; default true."),
    mode: sourceModeSchema
      .optional()
      .describe(
        "metadata: member outline; snippet: source, 200 lines unless a range or maxLines is set; full: whole source. " +
          "Default: snippet when startLine, endLine or maxLines is set, else metadata."
      ),
    startLine: numericInput(z.number().int().min(1)).optional().describe("One class only."),
    endLine: numericInput(z.number().int().min(1)).optional().describe("One class only."),
    maxLines: numericInput(z.number().int().min(1)).optional(),
    maxChars: numericInput(z.number().int().min(1)).optional().describe("Per class; mode metadata default 40000."),
    withProvenance: z.boolean().default(false).describe("Add provenance, qualityFlags and artifactContents per class.")
  })
  .superRefine(singleClassFields(["startLine", "endLine"]))
  .superRefine((value, ctx) => {
    if (value.startLine !== undefined && value.endLine !== undefined && value.startLine > value.endLine) {
      ctx.addIssue({ code: "custom", path: ["startLine"], message: "startLine must be less than or equal to endLine." });
    }
  })
  .superRefine((value, ctx) => {
    // The member outline is not a line window, so a window would be ignored.
    if (value.mode !== "metadata") return;
    for (const field of LINE_WINDOW_FIELDS) {
      if (value[field] !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: `"${field}" selects source lines, which mode "metadata" does not return; use mode "snippet" or "full", or leave mode out.`
        });
      }
    }
  });

/** The source-read fields that select a line window of the source text. */
const LINE_WINDOW_FIELDS = ["startLine", "endLine", "maxLines"] as const;

type SourceReadInput = z.output<typeof sourceReadInput>;

/** The mode a read uses: the requested one, or else a line window when one was given and the member outline when not. */
function sourceReadMode(input: SourceReadInput): SourceMode {
  if (input.mode !== undefined) return input.mode;
  return LINE_WINDOW_FIELDS.some((field) => input[field] !== undefined) ? "snippet" : "metadata";
}

function sourceTruncation(output: GetClassSourceOutput): string | undefined {
  if (output.charsTruncated === true) return "maxChars";
  if (output.nextStartLine !== undefined) return "maxLines";
  return undefined;
}

/**
 * The line window the service applied: the requested `maxLines`, or the
 * default snippet window when snippet mode came without a range or limit.
 * A continuation carries it, since its `startLine` turns the default off.
 */
function appliedMaxLines(input: SourceReadInput, mode: SourceMode): number | undefined {
  if (input.maxLines !== undefined) return input.maxLines;
  const unbounded = input.startLine === undefined && input.endLine === undefined;
  return mode === "snippet" && unbounded ? DEFAULT_SNIPPET_LINES : undefined;
}

export const sourceReadSpec: CatalogToolSpec<SourceReadInput> = {
  name: "source-read",
  description:
    "Read the Java source of 1-50 classes from one artifact (Minecraft, dependency or mod jar): a member outline " +
    "(mode metadata), a line window (snippet) or the whole file (full). Read-only; source-export writes files. " +
    'Example: {"target":{"kind":"version","version":"1.21.10"},"classes":["net.minecraft.world.item.Item"],"mode":"snippet"}',
  annotations: { readOnlyHint: true },
  inputSchema: sourceReadInput,
  examples: [
    { target: { kind: "version", version: "1.21.10" }, classes: ["net.minecraft.world.item.Item"], mode: "snippet" },
    { target: { kind: "jar", jarPath: "/path/to/mod.jar" }, classes: ["com.example.mod.ExampleMod"], mode: "full" }
  ],
  statuses: ["ok", "not_found", "ambiguous", "unavailable", "error"],
  primaryKey: "items",
  handler: async (input, call) => {
    const target = input.target as CatalogTarget;
    const mode = sourceReadMode(input);
    const maxChars = input.maxChars ?? (mode === "metadata" ? DEFAULT_OUTLINE_CHARS : undefined);
    const shared = await resolveSourceTarget(call, target, input);
    const resolvedTarget = shared.target;
    const mapping = input.mapping ?? shared.artifact.mappingApplied;
    const warnings: Array<string | CatalogWarning> = [...shared.warnings];
    const followUps = new FollowUps(call.tool);
    const truncation: CatalogTruncation[] = [];

    const outcomes = await mapWithConcurrencyLimit(
      input.classes,
      ITEM_CONCURRENCY,
      async (className): Promise<ReadOutcome<GetClassSourceOutput> | FailedItem> => {
        try {
          return {
            className,
            output: await call.services.getClassSource({
              artifactId: shared.artifactId,
              className,
              mode,
              ...defined({
                mapping,
                allowDecompile: input.allowDecompile,
                startLine: input.startLine,
                endLine: input.endLine,
                maxLines: input.maxLines,
                maxChars
              }),
              ...targetContext(resolvedTarget)
            })
          };
        } catch (caught) {
          const retry = {
            target: input.target,
            classes: [className],
            ...defined({
              mapping: input.mapping,
              mode: input.mode,
              startLine: input.startLine,
              endLine: input.endLine,
              maxLines: input.maxLines,
              maxChars: input.maxChars
            }),
            ...(input.withProvenance ? { withProvenance: true } : {})
          };
          const declined = declinedDecompileItem(className, caught, call, followUps, retry, input);
          if (declined !== undefined) return declined;
          const failed = failedItem(className, sourceRecoveryError(caught, input.allowDecompile), call, followUps);
          // The vanilla scope decompiles the client jar, which a call that declined decompilation cannot do.
          if (input.allowDecompile !== false) {
            const { target: _target, ...sameRead } = retry;
            offerVanillaScope(caught, resolvedTarget, followUps, call.tool, sameRead);
          }
          return failed;
        }
      }
    );

    const artifact = withMappingApplied(shared.artifact, firstOutput(outcomes)?.mappingApplied);
    const items = outcomes.map((outcome, index) => {
      if (!("output" in outcome)) return outcome;
      const output = outcome.output;
      warnings.push(...output.warnings);
      const limitedBy = sourceTruncation(output);
      if (limitedBy !== undefined) truncation.push({ field: `items[${index}].sourceText`, limitedBy });
      if (limitedBy === "maxChars" && mode === "metadata") {
        followUps.add({
          tool: "member-list",
          params: {
            target: { kind: "artifact", artifactId: output.artifactId },
            classes: [outcome.className],
            ...defined({ mapping: input.mapping })
          },
          reason: `List the members of ${outcome.className} page by page.`
        });
      }
      if (output.nextStartLine !== undefined) {
        followUps.add({
          tool: "source-read",
          params: {
            target: { kind: "artifact", artifactId: output.artifactId },
            classes: [outcome.className],
            mode: output.mode,
            startLine: output.nextStartLine,
            ...defined({
              mapping,
              allowDecompile: input.allowDecompile,
              endLine: input.endLine,
              maxLines: appliedMaxLines(input, mode),
              maxChars: input.maxChars
            })
          },
          reason: `Read the next lines of ${outcome.className}.`
        });
      }
      return {
        className: outcome.className,
        status: "ok" as const,
        sourceText: output.sourceText,
        totalLines: output.totalLines,
        ...(output.returnedRange !== undefined ? { returnedRange: output.returnedRange } : {}),
        ...(output.outOfRange === true ? { outOfRange: true } : {}),
        ...itemContext(shared, artifact.mappingApplied, output, output.mappingApplied),
        ...(input.withProvenance
          ? {
              provenance: output.provenance,
              qualityFlags: output.qualityFlags,
              artifactContents: output.artifactContents
            }
          : {})
      };
    });

    return {
      result: { items, counts: itemCounts(items, sourceReadSpec.statuses), artifact },
      warnings,
      nextActions: followUps.list(),
      truncation
    };
  }
};

// ---------------------------------------------------------------------------
// source-export
// ---------------------------------------------------------------------------

const sourceExportInput = z.strictObject({
  target: targetSchema(ALL_TARGET_KINDS),
  classes: classesSchema,
  outputDir: nonEmptyString.describe(
    "Directory to write into; relative paths resolve against the server's working directory."
  ),
  mapping: mappingSchema.optional().describe("Namespace of the class names; default the artifact's."),
  allowDecompile: z.boolean().optional().describe("Allow source decompilation on this call; default true."),
  mode: sourceModeSchema.default("full").describe("What to write: full source (default), snippet or metadata outline.")
});

type SourceExportInput = z.output<typeof sourceExportInput>;

/**
 * The file a class is written to under `outputDir`. With the path of the
 * source file read for the class (`a/b/Outer.java`), the file keeps that
 * path. Without it, the path follows the class name: the package becomes
 * directories, and the last name segment is cut at its first `$` after the
 * first character, so `a.b.Outer$Inner` writes `a/b/Outer.java`. A source
 * path that would leave `outputDir` is not used.
 */
export function exportPathFor(outputDir: string, className: string, sourceFilePath?: string): string {
  if (sourceFilePath !== undefined) {
    const fromSource = join(outputDir, ...sourceFilePath.split("/"));
    const inside = relative(outputDir, fromSource);
    if (inside !== "" && !inside.startsWith("..") && !isAbsolute(inside)) return fromSource;
  }
  const segments = className.split(".");
  const last = segments.pop() ?? className;
  const cut = last.indexOf("$", 1);
  return join(outputDir, ...segments, `${cut > 0 ? last.slice(0, cut) : last}.java`);
}

export const sourceExportSpec: CatalogToolSpec<SourceExportInput> = {
  name: "source-export",
  description:
    "Write the Java source of 1-50 classes from one artifact to <outputDir>/<package path>/<Class>.java, creating " +
    "directories and overwriting existing files; a nested class writes its top-level class's file. " +
    'Example: {"target":{"kind":"version","version":"1.21.10"},"classes":["net.minecraft.world.item.Item"],"outputDir":"/tmp/src"}',
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  inputSchema: sourceExportInput,
  examples: [
    {
      target: { kind: "version", version: "1.21.10" },
      classes: ["net.minecraft.world.item.Item"],
      outputDir: "/tmp/exported-sources"
    }
  ],
  statuses: ["ok", "not_found", "ambiguous", "unavailable", "error"],
  primaryKey: "items",
  handler: async (input, call) => {
    const target = input.target as CatalogTarget;
    // A Windows drive or \\wsl$ / \\wsl.localhost spelling becomes this host's path first.
    const outputDir = resolvePath(normalizePathForHost(input.outputDir, undefined, "outputDir"));
    const shared = await resolveSourceTarget(call, target, input);
    const mapping = input.mapping ?? shared.artifact.mappingApplied;
    const warnings: Array<string | CatalogWarning> = [...shared.warnings];
    const followUps = new FollowUps(call.tool);
    const truncation: CatalogTruncation[] = [];

    // Created and resolved once, when the first class is written.
    let outputDirReady: Promise<string> | undefined;
    // One class at a time: two classes can share a file (a class and its nested class).
    const outcomes = await mapWithConcurrencyLimit(
      input.classes,
      1,
      async (className): Promise<(ReadOutcome<GetClassSourceOutput> & { path: string }) | FailedItem> => {
        let output: GetClassSourceOutput;
        let path: string;
        try {
          output = await call.services.getClassSource(
            {
              artifactId: shared.artifactId,
              className,
              mode: input.mode,
              ...defined({ mapping, allowDecompile: input.allowDecompile }),
              ...targetContext(shared.target)
            },
            { includeSourceFilePath: true }
          );
          path = exportPathFor(outputDir, className, output.sourceFilePath);
        } catch (caught) {
          const retry = {
            target: input.target,
            classes: [className],
            outputDir: input.outputDir,
            ...defined({ mapping: input.mapping }),
            mode: input.mode
          };
          return (
            declinedDecompileItem(className, caught, call, followUps, retry, input) ??
            failedItem(className, sourceRecoveryError(caught, input.allowDecompile), call, followUps)
          );
        }
        warnings.push(...output.warnings);
        try {
          const realOutputDir = await (outputDirReady ??= prepareOutputDir(outputDir));
          // Checked before any directory is created, and again once they exist.
          if (!isWithin(realOutputDir, await realExistingAncestor(dirname(path)))) {
            return leavesOutputDir(className, outputDir, path);
          }
          await mkdir(dirname(path), { recursive: true });
          if (!isWithin(realOutputDir, await realpath(dirname(path)))) {
            return leavesOutputDir(className, outputDir, path);
          }
          await writeReplacing(path, output.sourceText);
        } catch (caught) {
          const errno = (caught as NodeJS.ErrnoException).code;
          return writeFailure(className, outputDir, path, typeof errno === "string" ? errno : undefined);
        }
        return { className, output, path };
      }
    );

    const artifact = withMappingApplied(shared.artifact, firstOutput(outcomes)?.mappingApplied);
    const items = outcomes.map((outcome, index) => {
      if (!("output" in outcome)) return outcome;
      // The snippet window cuts the text written to the file, as it cuts source-read's sourceText.
      const limitedBy = sourceTruncation(outcome.output);
      if (limitedBy !== undefined) truncation.push({ field: `items[${index}].path`, limitedBy });
      return {
        className: outcome.className,
        status: "ok" as const,
        path: outcome.path,
        totalLines: outcome.output.totalLines,
        ...itemContext(shared, artifact.mappingApplied, outcome.output, outcome.output.mappingApplied)
      };
    });

    return {
      result: { items, counts: itemCounts(items, sourceExportSpec.statuses), outputDir, artifact },
      warnings,
      nextActions: followUps.list(),
      truncation
    };
  }
};

// ---------------------------------------------------------------------------
// member-list
// ---------------------------------------------------------------------------

const memberListInput = z
  .strictObject({
    target: targetSchema(ALL_TARGET_KINDS),
    classes: classesSchema,
    mapping: mappingSchema.optional().describe("Namespace of the class and member names; default the artifact's."),
    access: z.enum(["public", "all"]).default("public"),
    includeSynthetic: z.boolean().default(false),
    includeInherited: z.boolean().default(false),
    memberPattern: nonEmptyString
      .optional()
      .describe('Case-insensitive substring of member names; "|" separates alternatives.'),
    withDescriptors: z.boolean().default(false).describe("Add JVM descriptors of fields, at every detail level."),
    withAnnotations: z.boolean().default(false).describe("Add runtime-visible member annotations, at every detail level."),
    limit: numericInput(z.number().int().min(1).max(5000)).default(150).describe("Members per class; default 150."),
    cursor: nonEmptyString.optional().describe("meta.pagination.nextCursor; one class only."),
    detail: detailSchema("standard").describe(
      "summary: name and Java signature per member; standard: adds descriptors; full: adds context and provenance."
    )
  })
  .superRefine(singleClassFields(["cursor"]));

type MemberListInput = z.output<typeof memberListInput>;

function memberStatus(output: GetClassMembersOutput): CatalogStatus {
  switch (output.status) {
    case "partial":
      return "partial";
    case "members_unavailable":
      return "unavailable";
    default:
      return "ok";
  }
}

type ListedMember = Record<string, unknown>;
type MembersBlock = { ownerFqn?: string; constructors: ListedMember[]; fields: ListedMember[]; methods: ListedMember[] };

/**
 * The summary form of a member listing: name, Java signature, owner and the
 * synthetic flag per member, plus the descriptor and annotations a `with…`
 * flag asked for. Decompiled-source fallback members keep their name only.
 */
function summaryMembers(block: MembersBlock, input: MemberListInput): MembersBlock {
  const kept = new Set(["name", "javaSignature", "ownerFqn", "isSynthetic"]);
  if (input.withDescriptors) kept.add("jvmDescriptor");
  if (input.withAnnotations) kept.add("annotations");
  const reduce = (member: ListedMember): ListedMember =>
    Object.fromEntries(Object.entries(member).filter(([key]) => kept.has(key)));
  return {
    ...(block.ownerFqn !== undefined ? { ownerFqn: block.ownerFqn } : {}),
    constructors: block.constructors.map(reduce),
    fields: block.fields.map(reduce),
    methods: block.methods.map(reduce)
  };
}

function summaryFallback(fallback: NonNullable<GetClassMembersOutput["decompiledFallback"]>) {
  const reduce = (member: { name: string }) => ({ name: member.name });
  return {
    constructors: fallback.constructors.map(reduce),
    fields: fallback.fields.map(reduce),
    methods: fallback.methods.map(reduce),
    origin: fallback.origin
  };
}

/**
 * The binary name (`a.b.Outer$Inner`) of the nested class a dotted name
 * (`a.b.Outer.Inner`) denotes, as the artifact's index establishes it from the
 * declarations in the source; undefined when the index establishes no nested
 * class for the name. Bytecode is looked up by binary name only.
 */
async function indexedNestedBinaryName(call: CatalogCall, artifactId: string, className: string): Promise<string | undefined> {
  if (!className.includes(".")) return undefined;
  const request: FindClassRequest = { className, artifactId, limit: 2, classNameForm: "binary" };
  let matches: FindClassOutput["matches"];
  try {
    ({ matches } = await call.services.findClassIncludingNested(request));
  } catch {
    return undefined;
  }
  const [match] = matches;
  if (matches.length !== 1 || match!.nested !== true || match!.qualifiedName === className) return undefined;
  return match!.qualifiedName;
}

/** True when the decompiled-source fallback returned fewer members than it found. */
function fallbackCapped(output: GetClassMembersOutput): boolean {
  const fallback = output.decompiledFallback;
  const found = output.decompiledMemberCounts?.total;
  if (fallback === undefined || found === undefined) return false;
  return fallback.constructors.length + fallback.fields.length + fallback.methods.length < found;
}

export const memberListSpec: CatalogToolSpec<MemberListInput> = {
  name: "member-list",
  description:
    "List the constructors, fields and methods of 1-50 classes from an artifact's bytecode (Minecraft, dependency " +
    "or mod jar). status: ok, partial (names from decompiled source only) or unavailable. " +
    'Example: {"target":{"kind":"version","version":"1.21.10"},"classes":["net.minecraft.world.item.Item"]}',
  annotations: { readOnlyHint: true },
  inputSchema: memberListInput,
  examples: [
    { target: { kind: "version", version: "1.21.10" }, classes: ["net.minecraft.world.item.Item"] },
    {
      target: { kind: "jar", jarPath: "/path/to/mod.jar" },
      classes: ["com.example.mod.ExampleMod"],
      access: "all",
      detail: "summary"
    }
  ],
  statuses: ["ok", "partial", "unavailable", "not_found", "ambiguous", "error"],
  primaryKey: "items",
  detailProjection: {
    default: "standard",
    minimumLevel: {
      context: "full",
      provenance: "full",
      qualityFlags: "full",
      artifactContents: "full"
    }
  },
  handler: async (input, call) => {
    const target = input.target as CatalogTarget;
    const shared = await resolveCatalogTarget(call.services, target, defined({ mapping: input.mapping }), {
      sameCall: { tool: call.tool, params: input }
    });
    const mapping = input.mapping ?? shared.artifact.mappingApplied;
    const warnings: Array<string | CatalogWarning> = [...shared.warnings];
    const followUps = new FollowUps(call.tool);
    const truncation: CatalogTruncation[] = [];

    // The index names classes in the artifact's own namespace.
    const indexNamespace = input.mapping === undefined || input.mapping === shared.artifact.mappingApplied;
    const outcomes = await mapWithConcurrencyLimit(
      input.classes,
      ITEM_CONCURRENCY,
      async (className): Promise<ReadOutcome<GetClassMembersOutput> | FailedItem> => {
        const readMembers = (lookupName: string) => call.services.getClassMembers({
          artifactId: shared.artifactId,
          // A jar the caller named is their choice; any other target leaves
          // the choice of artifact to the server.
          artifactSelectedBy: target.kind === "jar" ? "caller" : "tool",
          className: lookupName,
          access: input.access,
          includeSynthetic: input.includeSynthetic,
          includeInherited: input.includeInherited,
          includeAnnotations: input.withAnnotations,
          includeDescriptors: input.withDescriptors,
          maxMembers: input.limit,
          projection: "full",
          ...defined({ mapping, memberPattern: input.memberPattern, cursor: input.cursor }),
          ...targetContext(shared.target)
        });
        try {
          return { className, output: await readMembers(className) };
        } catch (caught) {
          const binaryName = isAppError(caught) && caught.code === ERROR_CODES.CLASS_NOT_FOUND && indexNamespace
            ? await indexedNestedBinaryName(call, shared.artifactId, className)
            : undefined;
          let failure = caught;
          if (binaryName !== undefined) {
            try {
              return { className, output: await readMembers(binaryName) };
            } catch (retryCaught) {
              failure = retryCaught;
            }
          }
          const failed = failedItem(className, failure, call, followUps);
          offerVanillaScope(failure, shared.target, followUps, call.tool, { classes: [className], ...defined({ mapping: input.mapping }) });
          return failed;
        }
      }
    );

    const artifact = withMappingApplied(shared.artifact, firstOutput(outcomes)?.mappingApplied);
    const summary = input.detail === "summary";
    let pagination: { hasMore: boolean; nextCursor?: string } | undefined;
    const items = outcomes.map((outcome, index) => {
      if (!("output" in outcome)) return outcome;
      const output = outcome.output;
      warnings.push(...output.warnings);
      if (output.cursorIgnored === true) {
        warnings.push({
          code: "cursor-ignored",
          severity: "warning",
          message: `The cursor does not belong to this listing of ${outcome.className}; the list starts from the first member.`
        });
      }
      followUps.addServiceCall(output.suggestedCall);
      if (fallbackCapped(output)) {
        truncation.push({ field: `items[${index}].decompiledFallback`, limitedBy: "limit" });
      }
      if (output.nextCursor !== undefined) {
        truncation.push({ field: `items[${index}].members`, limitedBy: "limit" });
        followUps.add({
          tool: "member-list",
          params: {
            target: { kind: "artifact", artifactId: output.artifactId },
            classes: [outcome.className],
            ...defined({ mapping, memberPattern: input.memberPattern }),
            access: input.access,
            includeSynthetic: input.includeSynthetic,
            includeInherited: input.includeInherited,
            withDescriptors: input.withDescriptors,
            withAnnotations: input.withAnnotations,
            limit: input.limit,
            detail: input.detail,
            cursor: output.nextCursor
          },
          reason: `Read the next page of ${outcome.className} members.`
        });
      }
      if (input.classes.length === 1) {
        pagination = {
          hasMore: output.nextCursor !== undefined,
          ...(output.nextCursor !== undefined ? { nextCursor: output.nextCursor } : {})
        };
      }
      const members = output.members as MembersBlock;
      return {
        className: outcome.className,
        status: memberStatus(output),
        members: summary ? summaryMembers(members, input) : members,
        counts: output.counts,
        ...defined({
          decompiledFallback:
            summary && output.decompiledFallback !== undefined
              ? summaryFallback(output.decompiledFallback)
              : output.decompiledFallback,
          decompiledMemberCounts: output.decompiledMemberCounts,
          unavailableReason: output.unavailableReason
        }),
        context: output.context,
        ...itemContext(shared, artifact.mappingApplied, output, output.returnedNamespace),
        provenance: output.provenance,
        qualityFlags: output.qualityFlags,
        artifactContents: output.artifactContents
      };
    });

    return {
      result: { items, counts: itemCounts(items, memberListSpec.statuses), artifact },
      warnings,
      nextActions: followUps.list(),
      truncation,
      ...(pagination !== undefined ? { pagination } : {})
    };
  }
};

export const SOURCE_TOOL_SPECS: readonly CatalogToolSpec[] = [sourceReadSpec, sourceExportSpec, memberListSpec];
