import { createHash, randomBytes } from "node:crypto";
import {
  constants as fsConstants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync
} from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { tmpdir } from "node:os";

import { createError, ERROR_CODES, isAppError } from "./errors.js";
import { log } from "./logger.js";
import { resolveTinyMappingFile, type ResolvedTinyMapping } from "./mapping-service.js";
import { resolveMojangTinyFile } from "./mojang-tiny-mapping-service.js";
import { analyzeModJar, type ModLoader } from "./mod-analyzer.js";
import { normalizePathForHost } from "./path-converter.js";
import { buildJarCacheIdentity } from "./path-resolver.js";
import { detectFabricLikeInputNamespace, hasAnyJarEntry } from "./source-jar-reader.js";
import { remapJar } from "./tiny-remapper-service.js";
import { resolveTinyRemapperJar } from "./tiny-remapper-resolver.js";
import type { Config } from "./types.js";

export interface ModRemapInput {
  inputJar: string;
  outputJar?: string;
  mcVersion?: string;
  targetMapping: "yarn" | "mojang";
  /**
   * Skip the remap cache and force re-resolution of the newest yarn build
   * (bypasses both the output-jar cache hit and the yarn metadata TTL).
   */
  forceRemap?: boolean;
}

export interface ModRemapResult {
  outputJar: string;
  mcVersion: string;
  fromMapping: string;
  targetMapping: string;
  resolvedTargetNamespace: "yarn" | "mojang";
  durationMs: number;
  warnings: string[];
}

/**
 * Injectable external dependencies, used by tests to drive the remap pipeline
 * without spawning Java or downloading mapping jars. Production callers omit it.
 */
interface RemapModJarDeps {
  remapJar?: typeof remapJar;
  resolveTinyMappingFile?: typeof resolveTinyMappingFile;
  resolveMojangTinyFile?: typeof resolveMojangTinyFile;
  resolveTinyRemapperJar?: typeof resolveTinyRemapperJar;
}

// Bumped whenever the remap pipeline changes in a way that makes previously
// cached output jars wrong. The v1 pipeline mis-mapped intermediary jars to
// mojang using an obfuscated<->mojang tiny (no intermediary namespace), so any
// cached mojang output is invalid and must not be reused. v3 adds the resolved
// mapping identity (yarn build coordinate) to the cache key so a newer yarn
// build no longer serves the stale jar; the bump invalidates v2 outputs once.
const REMAP_PIPELINE_VERSION = "v3";

export function extractMinecraftVersion(
  dependencies: Array<{ modId: string; versionRange?: string; kind?: string }> | undefined
): string | undefined {
  if (!dependencies) {
    return undefined;
  }

  let fallback: string | undefined;
  let unsupportedRequiredRange = false;
  for (const dep of dependencies) {
    if (dep.modId !== "minecraft" || dep.kind === "conflicts") continue;
    const range = dep.versionRange?.trim();
    const version = range?.match(/\d+\.\d+(?:\.\d+)?/)?.[0];
    if (dep.kind === "required") {
      if (version) return version;
      if (range && range !== "*") unsupportedRequiredRange = true;
    }
    fallback ??= version;
  }
  return unsupportedRequiredRange ? undefined : fallback;
}

async function detectInputNamespaceForLoader(
  inputJar: string,
  loader: ModLoader
): Promise<{ fromNamespace: "intermediary" | "mojang"; warnings: string[] }> {
  if (loader === "fabric" || loader === "quilt") {
    return detectFabricLikeInputNamespace(inputJar);
  }
  throw createError({
    code: ERROR_CODES.REMAP_FAILED,
    message: `Unsupported mod loader for remapping: "${loader}". Only Fabric and Quilt mods are supported.`,
    details: { loader }
  });
}

/** A metadata value as one file name segment: path separators, drive colons and other characters invalid in Windows file names become `_`. */
function outputNamePart(value: string): string {
  return value.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_");
}

export function resolveOutputJarPath(
  input: ModRemapInput,
  normalizedInput: string,
  modId: string | undefined,
  modVersion: string | undefined
): string {
  // modId and modVersion come from the jar's own metadata: a separator or a
  // drive colon in them must not move the default output out of the input
  // jar's directory (`1/../../x` would otherwise join to a path elsewhere).
  const defaultOutputName = `${outputNamePart(modId ?? "mod")}-${outputNamePart(modVersion ?? "0")}-${input.targetMapping}.jar`;
  return input.outputJar
    ? normalizePathForHost(input.outputJar, undefined, "outputJar")
    : join(dirname(normalizedInput), defaultOutputName);
}

/**
 * Copies `sourceJar` to a fresh temporary file beside `destinationJar` and
 * renames it over the destination. The rename replaces whatever entry is at
 * the destination, so a symbolic link planted there is replaced rather than
 * followed to its target, and a copy that fails part way leaves the
 * destination as it was. The temporary file is removed on failure.
 */
function copyJarToDestination(sourceJar: string, destinationJar: string): void {
  if (sourceJar === destinationJar) {
    return;
  }
  const destinationDir = dirname(destinationJar);
  mkdirSync(destinationDir, { recursive: true });
  // Appended, not joined: `join` folds `dir/link/..` to `dir` as text, while
  // the rename goes where the file system resolves it, beyond the link, and a
  // rename across file systems fails.
  const separator = destinationDir.endsWith("/") || destinationDir.endsWith(sep) ? "" : sep;
  const temporaryJar =
    `${destinationDir}${separator}.${basename(destinationJar)}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    copyFileSync(sourceJar, temporaryJar, fsConstants.COPYFILE_EXCL);
    renameSync(temporaryJar, destinationJar);
  } catch (error) {
    rmSync(temporaryJar, { force: true });
    throw error;
  }
}

function buildCacheKey(
  inputJar: string,
  fromNamespace: string,
  targetNamespace: "yarn" | "mojang",
  mcVersion: string,
  mappingIdentity: string
): string {
  const stat = statSync(inputJar, { throwIfNoEntry: false });
  const signature = stat ? buildJarCacheIdentity(stat) : "unknown";
  return createHash("sha256")
    .update(
      `${REMAP_PIPELINE_VERSION}|${inputJar}|${signature}|${fromNamespace}|${targetNamespace}|${mcVersion}|${mappingIdentity}`
    )
    .digest("hex");
}

export async function remapModJar(
  input: ModRemapInput,
  config: Config,
  deps: RemapModJarDeps = {}
): Promise<ModRemapResult> {
  const remapJarFn = deps.remapJar ?? remapJar;
  const resolveTinyMappingFileFn = deps.resolveTinyMappingFile ?? resolveTinyMappingFile;
  const resolveMojangTinyFileFn = deps.resolveMojangTinyFile ?? resolveMojangTinyFile;
  const resolveTinyRemapperJarFn = deps.resolveTinyRemapperJar ?? resolveTinyRemapperJar;
  const startedAt = performance.now();
  const warnings: string[] = [];

  // 1. Normalize input JAR path
  const normalizedInput = normalizePathForHost(input.inputJar, undefined, "inputJar");

  if (!normalizedInput.toLowerCase().endsWith(".jar")) {
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: "inputJar must point to a .jar file.",
      details: { inputJar: normalizedInput }
    });
  }

  if (!existsSync(normalizedInput)) {
    throw createError({
      code: ERROR_CODES.JAR_NOT_FOUND,
      message: `Input JAR not found: ${normalizedInput}`,
      details: { inputJar: normalizedInput }
    });
  }
  const resolvedTargetNamespace = input.targetMapping;

  // 2. Analyze mod metadata
  const analysis = await analyzeModJar(normalizedInput);

  if (analysis.loader === "unknown") {
    throw createError({
      code: ERROR_CODES.REMAP_FAILED,
      message: "Could not detect mod loader. Only Fabric and Quilt mods are supported.",
      details: { inputJar: normalizedInput }
    });
  }

  const namespaceDetection = await detectInputNamespaceForLoader(normalizedInput, analysis.loader);
  warnings.push(...namespaceDetection.warnings);
  const fromNamespace = namespaceDetection.fromNamespace;

  // 3. Determine MC version
  const mcVersion = input.mcVersion ?? extractMinecraftVersion(analysis.dependencies);
  if (!mcVersion) {
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: "Could not determine Minecraft version from mod metadata. Please provide mcVersion explicitly.",
      details: {
        inputJar: normalizedInput,
        loader: analysis.loader,
        modId: analysis.modId
      }
    });
  }

  const outputJar = resolveOutputJarPath(
    input,
    normalizedInput,
    analysis.modId,
    analysis.modVersion
  );

  if (fromNamespace === "mojang" && resolvedTargetNamespace === "yarn") {
    throw createError({
      code: ERROR_CODES.REMAP_FAILED,
      message: "Mojang-mapped Fabric/Quilt input jars cannot be remapped to yarn with the available mapping files.",
      details: {
        inputJar: normalizedInput,
        mcVersion,
        fromMapping: fromNamespace,
        targetMapping: input.targetMapping,
        resolvedTargetNamespace,
        nextAction:
          'Use targetMapping="mojang" for Mojang-mapped inputs, or rebuild the mod against intermediary mappings before requesting yarn output.'
      }
    });
  }

  if (fromNamespace !== resolvedTargetNamespace && (
    analysis.mixinConfigs?.length ||
    await hasAnyJarEntry(normalizedInput, path => /(?:refmap|(?:^|[./_-])mixins)\.json$/i.test(path))
  )) {
    warnings.push(
      `Could not remap all names in the mod's mixins from ${fromNamespace} to ${resolvedTargetNamespace}. ` +
      "@Shadow members, string targets in annotations and the refmap keep the names of the input jar. " +
      "Translate them with find-mapping."
    );
  }

  // 4. Resolve the mapping identity BEFORE the cache key so the key reflects
  // which mappings produced the jar. Yarn builds are mutable (Fabric publishes
  // new builds per MC version), so the resolved yarn coordinate is the identity;
  // mojang is immutable per release so its version-keyed path string suffices.
  // The yarn resolution is TTL-fenced (see resolveTinyMappingFile), so on the
  // common warm path this is zero-network and stays off the cache-hit fast path.
  let mappingIdentity: string;
  let resolvedYarnTiny: ResolvedTinyMapping | undefined;
  if (fromNamespace === resolvedTargetNamespace) {
    // No remap will run (input already in target namespace); the output is a
    // copy of the input, so no mapping identity is involved.
    mappingIdentity = `copy:${resolvedTargetNamespace}`;
  } else if (resolvedTargetNamespace === "yarn") {
    resolvedYarnTiny = await resolveTinyMappingFileFn(mcVersion, "yarn", config.cacheDir, undefined, {
      forceRefresh: input.forceRemap
    });
    mappingIdentity = resolvedYarnTiny.coordinate ?? resolvedYarnTiny.path;
  } else {
    mappingIdentity = `${mcVersion}-mojang-merged.tiny`;
  }

  const cacheKey = buildCacheKey(
    normalizedInput,
    fromNamespace,
    resolvedTargetNamespace,
    mcVersion,
    mappingIdentity
  );
  const cacheDir = join(config.cacheDir, "remapped-mods");
  mkdirSync(cacheDir, { recursive: true });
  const cachedOutput = join(cacheDir, `${cacheKey}.jar`);

  if (!input.forceRemap && existsSync(cachedOutput)) {
    // Always copy to the same `outputJar` location a cold run would use (the
    // caller-supplied path, or resolveOutputJarPath's "next to input" default),
    // so a cache hit and a cold run return the same path convention.
    copyJarToDestination(cachedOutput, outputJar);

    log("info", "remap.cache-hit", { inputJar: normalizedInput, outputJar });
    return {
      outputJar,
      mcVersion,
      fromMapping: fromNamespace,
      targetMapping: input.targetMapping,
      resolvedTargetNamespace,
      durationMs: Math.round(performance.now() - startedAt),
      warnings: [...warnings, "Result served from cache."]
    };
  }

  if (fromNamespace === resolvedTargetNamespace) {
    copyJarToDestination(normalizedInput, outputJar);
    copyJarToDestination(normalizedInput, cachedOutput);
    warnings.push(`Input JAR already uses ${fromNamespace} names; output is a copy of the input JAR.`);
    return {
      outputJar,
      mcVersion,
      fromMapping: fromNamespace,
      targetMapping: input.targetMapping,
      resolvedTargetNamespace,
      durationMs: Math.round(performance.now() - startedAt),
      warnings
    };
  }

  // 5. Resolve tiny-remapper
  const tinyRemapperJar = await resolveTinyRemapperJarFn(config.cacheDir, config.tinyRemapperJarPath);

  // 6. Build the remap plan. Each pass uses a mapping file whose source column
  // actually contains the names present in that pass's input jar.
  type RemapPass = { mappingsFile: string; fromNamespace: string; toNamespace: string };
  const passes: RemapPass[] = [];
  if (resolvedTargetNamespace === "yarn") {
    // The Fabric yarn v2 tiny declares both intermediary and named, so a single
    // intermediary -> named pass is sufficient.
    // Reuse the coordinate resolved for the cache key (already TTL-fenced).
    const yarnTiny = resolvedYarnTiny ?? await resolveTinyMappingFileFn(mcVersion, "yarn", config.cacheDir, undefined, {
      forceRefresh: input.forceRemap
    });
    passes.push({ mappingsFile: yarnTiny.path, fromNamespace, toNamespace: "named" });
  } else {
    // Mojang target. The merged mojang tiny only bridges obfuscated <-> mojang,
    // but a Fabric/Quilt jar is intermediary-named, so a direct intermediary ->
    // mojang remap finds no matching keys and silently no-ops. Remap in two passes:
    //   pass 1: intermediary -> official (= obfuscated) via the Fabric intermediary v2 tiny
    //   pass 2: obfuscated    -> mojang                via the merged mojang tiny
    const mojangTiny = await resolveMojangTinyFileFn(mcVersion, config);
    warnings.push(...mojangTiny.warnings);
    const intermediaryTiny = await resolveTinyMappingFileFn(mcVersion, "intermediary", config.cacheDir);
    passes.push({ mappingsFile: intermediaryTiny.path, fromNamespace: "intermediary", toNamespace: "official" });
    passes.push({ mappingsFile: mojangTiny.path, fromNamespace: "obfuscated", toNamespace: "mojang" });
  }

  mkdirSync(dirname(outputJar), { recursive: true });

  // 7. Use a temporary directory for intermediate work
  const tempDir = mkdtempSync(join(tmpdir(), `mcp-remap-${cacheKey.slice(0, 12)}-`));

  try {
    let passInput = normalizedInput;
    let tempOutput = "";
    for (let passIndex = 0; passIndex < passes.length; passIndex += 1) {
      const pass = passes[passIndex]!;
      tempOutput = join(tempDir, `pass-${passIndex}.jar`);
      try {
        await remapJarFn(tinyRemapperJar, {
          inputJar: passInput,
          outputJar: tempOutput,
          mappingsFile: pass.mappingsFile,
          fromNamespace: pass.fromNamespace,
          toNamespace: pass.toNamespace,
          timeoutMs: config.remapTimeoutMs,
          maxMemoryMb: config.remapMaxMemoryMb
        });
      } catch (caughtError) {
        if (isAppError(caughtError)) {
          throw createError({
            code: caughtError.code,
            message: caughtError.message,
            details: {
              ...(caughtError.details ?? {}),
              fromMapping: fromNamespace,
              targetMapping: input.targetMapping,
              resolvedTargetNamespace,
              pass: `${pass.fromNamespace}->${pass.toNamespace}`
            }
          });
        }
        throw caughtError;
      }
      passInput = tempOutput;
    }

    // Copy to final destination and cache
    copyJarToDestination(tempOutput, outputJar);
    if (outputJar !== cachedOutput) {
      copyJarToDestination(tempOutput, cachedOutput);
    }

    const durationMs = Math.round(performance.now() - startedAt);

    log("info", "remap.pipeline.done", {
      inputJar: normalizedInput,
      outputJar,
      mcVersion,
      fromMapping: fromNamespace,
      targetMapping: input.targetMapping,
      durationMs
    });

    return {
      outputJar,
      mcVersion,
      fromMapping: fromNamespace,
      targetMapping: input.targetMapping,
      resolvedTargetNamespace,
      durationMs,
      warnings
    };
  } finally {
    // Cleanup temporary directory
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
}
