import { parse as parseToml } from "smol-toml";
import { z } from "zod";

import { AppError, ERROR_CODES } from "./errors.js";
import { isSecureJarEntryPath, normalizeJarPath } from "./path-resolver.js";
import {
  decodeUtf8OrThrow,
  EntryTooLargeError,
  listJarEntries,
  readJarEntryAsBuffer
} from "./source-jar-reader.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ModLoader = "fabric" | "quilt" | "forge" | "neoforge" | "unknown";
type ModJarKind = "binary" | "source" | "mixed";

interface ModDependency {
  modId: string;
  versionRange?: string;
  kind: "required" | "optional" | "recommends" | "conflicts";
}

export interface ModAnalysisResult {
  loader: ModLoader;
  jarKind: ModJarKind;
  modId?: string;
  modName?: string;
  modVersion?: string;
  description?: string;
  entrypoints?: Record<string, string[]>;
  mixinConfigs?: string[];
  accessWidener?: string;
  accessTransformers?: string[];
  dependencies?: ModDependency[];
  classCount: number;
  classes?: string[];
  /**
   * In-archive paths of bundled Jar-in-Jar nested jars (META-INF/jars scan
   * plus present-and-safe fabric.mod.json "jars" declarations). Absent when
   * the mod bundles none.
   */
  nestedJars?: string[];
  /** Metadata entries the analysis refused to read, one sentence each. Absent when every entry was read. */
  warnings?: string[];
}

export interface AnalyzeModOptions {
  includeClasses?: boolean;
}

function toErrorMessage(value: unknown): string {
  if (value instanceof Error) {
    return value.message;
  }
  return String(value);
}

/**
 * Ceiling on one mod metadata entry (fabric.mod.json, quilt.mod.json,
 * mods.toml, neoforge.mods.toml, mcmod.info). The entry is inflated whole
 * before it is parsed, so a hostile jar could otherwise make one analysis
 * allocate whatever its compressed metadata expands to. Real metadata files
 * are a few kilobytes; 1 MiB leaves ample room.
 */
export const MOD_METADATA_MAX_BYTES = 1024 * 1024;

/**
 * Reads one metadata entry as UTF-8, refusing it without inflating past
 * {@link MOD_METADATA_MAX_BYTES}. Other read failures propagate unchanged.
 */
export async function readModMetadataEntry(jarPath: string, entryPath: string): Promise<string> {
  const buffer = await readJarEntryAsBuffer(jarPath, entryPath, MOD_METADATA_MAX_BYTES);
  return decodeUtf8OrThrow(buffer, jarPath, entryPath);
}

function oversizedMetadataWarning(error: EntryTooLargeError): string {
  const size = error.size
    ? error.size.source === "declared"
      ? ` (it declares ${error.size.bytes} bytes)`
      : ` (it produced more than ${error.maxBytes} bytes)`
    : "";
  return (
    `Mod metadata entry "${error.entryPath}" exceeds the ${error.maxBytes}-byte limit${size} and was not read; ` +
    "the id, version, dependencies and other fields it declares are missing from this result."
  );
}

// ---------------------------------------------------------------------------
// Zod schemas — .passthrough() for lenient parsing
// ---------------------------------------------------------------------------

const stringOrEntrypoint = z.union([
  z.string(),
  z.object({ value: z.string() }).passthrough()
]);

const stringOrMixinRef = z.union([
  z.string(),
  z.object({ config: z.string() }).passthrough()
]);

const fabricModJsonSchema = z
  .object({
    id: z.string().optional(),
    name: z.string().optional(),
    version: z.string().optional(),
    description: z.string().optional(),
    entrypoints: z.record(z.string(), z.array(stringOrEntrypoint)).optional(),
    mixins: z.array(stringOrMixinRef).optional(),
    accessWidener: z.string().optional(),
    depends: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
    recommends: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
    conflicts: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
    suggests: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
    jars: z.array(z.object({ file: z.string() }).passthrough()).optional()
  })
  .passthrough();

const quiltModJsonSchema = z
  .object({
    schema_version: z.number().optional(),
    quilt_loader: z
      .object({
        id: z.string().optional(),
        version: z.string().optional(),
        metadata: z
          .object({
            name: z.string().optional(),
            description: z.string().optional()
          })
          .passthrough()
          .optional(),
        entrypoints: z.record(z.string(), z.array(stringOrEntrypoint)).optional(),
        depends: z.array(z.unknown()).optional()
      })
      .passthrough()
      .optional(),
    mixin: z.union([z.string(), z.array(z.string())]).optional(),
    access_widener: z.string().optional()
  })
  .passthrough();

const forgeModsTomlSchema = z
  .object({
    modLoader: z.string().optional(),
    mods: z
      .array(
        z
          .object({
            modId: z.string().optional(),
            displayName: z.string().optional(),
            version: z.string().optional(),
            description: z.string().optional()
          })
          .passthrough()
      )
      .optional(),
    dependencies: z.record(z.string(), z.array(z.unknown())).optional(),
    mixins: z.array(z.object({ config: z.string() }).passthrough()).optional(),
    accessTransformers: z.array(z.object({ file: z.string().optional() }).passthrough()).optional()
  })
  .passthrough();

const legacyForgeSchema = z.array(
  z
    .object({
      modid: z.string().optional(),
      name: z.string().optional(),
      version: z.string().optional(),
      description: z.string().optional()
    })
    .passthrough()
);

// ---------------------------------------------------------------------------
// Parser: Fabric
// ---------------------------------------------------------------------------

function normalizeFabricEntrypoint(v: string | { value: string }): string {
  return typeof v === "string" ? v : v.value;
}

function normalizeMixinRef(v: string | { config: string }): string {
  return typeof v === "string" ? v : v.config;
}

function collectFabricDeps(
  record: Record<string, string | string[]> | undefined,
  kind: ModDependency["kind"]
): ModDependency[] {
  if (!record) return [];
  return Object.entries(record).map(([modId, versionRange]) => ({
    modId,
    versionRange: Array.isArray(versionRange) ? versionRange.join(" || ") : versionRange,
    kind
  }));
}

function parseFabricMod(
  content: string
): Partial<ModAnalysisResult> & { declaredNestedJars?: string[] } {
  const parsed = fabricModJsonSchema.safeParse(JSON.parse(content));
  if (!parsed.success) return {};
  const mod = parsed.data;

  const entrypoints: Record<string, string[]> | undefined = mod.entrypoints
    ? Object.fromEntries(
        Object.entries(mod.entrypoints).map(([key, values]) => [
          key,
          values.map(normalizeFabricEntrypoint)
        ])
      )
    : undefined;

  const mixinConfigs = mod.mixins?.map(normalizeMixinRef);

  const dependencies = [
    ...collectFabricDeps(mod.depends, "required"),
    ...collectFabricDeps(mod.recommends, "recommends"),
    ...collectFabricDeps(mod.conflicts, "conflicts"),
    ...collectFabricDeps(mod.suggests, "optional")
  ];

  const declaredNestedJars = mod.jars?.map((entry) => entry.file);

  return {
    modId: mod.id,
    modName: mod.name,
    modVersion: mod.version,
    description: mod.description,
    entrypoints,
    mixinConfigs,
    accessWidener: mod.accessWidener,
    dependencies: dependencies.length > 0 ? dependencies : undefined,
    ...(declaredNestedJars && declaredNestedJars.length > 0 ? { declaredNestedJars } : {})
  };
}

// Nested-jar inventory: every real `.jar` entry directly under META-INF/jars/
// plus declared fabric.mod.json "jars" files that actually exist in the
// archive under a safe (non-escaping) path. Declared-but-absent or escaping
// paths are dropped — the inventory never names content the archive cannot
// safely serve.
export function collectNestedJars(entries: string[], declared: string[] | undefined): string[] {
  const present = new Set(entries);
  const collected = new Set(
    entries.filter((entry) => /^META-INF\/jars\/[^/]+\.jar$/.test(entry))
  );
  for (const file of declared ?? []) {
    if (isSecureJarEntryPath(file) && present.has(file) && file.endsWith(".jar")) {
      collected.add(file);
    }
  }
  return [...collected].sort((left, right) => left.localeCompare(right));
}

// ---------------------------------------------------------------------------
// Parser: Quilt
// ---------------------------------------------------------------------------

function parseQuiltMod(content: string): Partial<ModAnalysisResult> {
  const parsed = quiltModJsonSchema.safeParse(JSON.parse(content));
  if (!parsed.success) return {};
  const mod = parsed.data;
  const loader = mod.quilt_loader;

  const entrypoints: Record<string, string[]> | undefined = loader?.entrypoints
    ? Object.fromEntries(
        Object.entries(loader.entrypoints).map(([key, values]) => [
          key,
          values.map(normalizeFabricEntrypoint)
        ])
      )
    : undefined;

  const rawMixin = mod.mixin;
  const mixinConfigs = rawMixin
    ? Array.isArray(rawMixin)
      ? rawMixin
      : [rawMixin]
    : undefined;

  const dependencies: ModDependency[] = [];
  if (loader?.depends && Array.isArray(loader.depends)) {
    for (const dep of loader.depends) {
      if (typeof dep === "string") {
        dependencies.push({ modId: dep, kind: "required" });
      } else if (dep && typeof dep === "object" && "id" in dep) {
        const d = dep as { id: string; versions?: string; optional?: boolean };
        dependencies.push({
          modId: d.id,
          versionRange: d.versions,
          kind: d.optional ? "optional" : "required"
        });
      }
    }
  }

  return {
    modId: loader?.id,
    modName: loader?.metadata?.name,
    modVersion: loader?.version,
    description: loader?.metadata?.description,
    entrypoints,
    mixinConfigs,
    accessWidener: mod.access_widener,
    dependencies: dependencies.length > 0 ? dependencies : undefined
  };
}

// ---------------------------------------------------------------------------
// Parser: Forge / NeoForge (TOML)
// ---------------------------------------------------------------------------

function parseForgeMod(
  content: string,
  entries: string[]
): Partial<ModAnalysisResult> & { detectedLoader?: ModLoader } {
  const raw = parseToml(content);
  const parsed = forgeModsTomlSchema.safeParse(raw);
  if (!parsed.success) return {};
  const toml = parsed.data;

  const firstMod = toml.mods?.[0];

  // lowcodefml is shared by Forge and NeoForge, so it cannot distinguish them.
  const modLoaderValue = toml.modLoader?.toLowerCase() ?? "";
  const isNeoForge = modLoaderValue.includes("neoforge");

  // Also check for neoforge.mods.toml presence
  const hasNeoforgeToml = entries.includes("META-INF/neoforge.mods.toml");

  const detectedLoader: ModLoader = isNeoForge || hasNeoforgeToml ? "neoforge" : "forge";

  // Dependencies
  const dependencies: ModDependency[] = [];
  if (toml.dependencies) {
    for (const depArray of Object.values(toml.dependencies)) {
      for (const dep of depArray) {
        if (dep && typeof dep === "object") {
          const d = dep as { modId?: string; mandatory?: boolean; versionRange?: string };
          if (d.modId) {
            dependencies.push({
              modId: d.modId,
              versionRange: d.versionRange,
              kind: d.mandatory === false ? "optional" : "required"
            });
          }
        }
      }
    }
  }

  // Mixin configs
  const mixinConfigs = toml.mixins?.map((m) => m.config);
  const accessTransformers = toml.accessTransformers
    ?.map((entry) => entry.file)
    .filter((file): file is string => typeof file === "string" && file.trim().length > 0);

  return {
    detectedLoader,
    modId: firstMod?.modId,
    modName: firstMod?.displayName,
    modVersion: firstMod?.version,
    description: firstMod?.description,
    mixinConfigs: mixinConfigs && mixinConfigs.length > 0 ? mixinConfigs : undefined,
    accessTransformers: accessTransformers && accessTransformers.length > 0 ? accessTransformers : undefined,
    dependencies: dependencies.length > 0 ? dependencies : undefined
  };
}

// ---------------------------------------------------------------------------
// Parser: Legacy Forge (mcmod.info)
// ---------------------------------------------------------------------------

function parseLegacyForgeMod(content: string): Partial<ModAnalysisResult> {
  // mcmod.info may be wrapped in an extra array or be a direct array
  let rawArray: unknown = JSON.parse(content);
  if (Array.isArray(rawArray) && rawArray.length === 1 && Array.isArray(rawArray[0])) {
    rawArray = rawArray[0];
  }

  const parsed = legacyForgeSchema.safeParse(rawArray);
  if (!parsed.success) return {};

  const first = parsed.data[0];
  if (!first) return {};

  return {
    modId: first.modid,
    modName: first.name,
    modVersion: first.version,
    description: first.description
  };
}

// ---------------------------------------------------------------------------
// Main export
// ---------------------------------------------------------------------------

async function inspectModDirectory(jarPath: string, includeClasses = false) {
  let resolvedPath: string;
  try {
    resolvedPath = normalizeJarPath(jarPath);
  } catch (cause) {
    throw new AppError({
      code: ERROR_CODES.INVALID_INPUT,
      message: cause instanceof Error ? cause.message : `Invalid jar path: ${jarPath}`,
      details: { jarPath }
    });
  }

  let entries: string[];
  try {
    entries = await listJarEntries(resolvedPath);
  } catch (cause) {
    throw new AppError({
      code: ERROR_CODES.SOURCE_NOT_FOUND,
      message: `Failed to read jar "${resolvedPath}".`,
      details: {
        jarPath: resolvedPath,
        reason: toErrorMessage(cause)
      }
    });
  }

  let classCount = 0;
  let hasSources = false;
  const classes: string[] | undefined = includeClasses ? [] : undefined;
  for (const entry of entries) {
    if (entry.endsWith(".class")) {
      classCount++;
      classes?.push(entry);
    } else if (entry.endsWith(".java")) {
      hasSources = true;
    }
  }
  const jarKind: ModJarKind = hasSources ? (classCount > 0 ? "mixed" : "source") : "binary";
  return { resolvedPath, entries, classCount, classes, jarKind };
}

/** Search needs only the directory to choose between source and binary handling. */
export async function detectModJarKind(jarPath: string): Promise<ModJarKind> {
  return (await inspectModDirectory(jarPath)).jarKind;
}

export async function analyzeModJar(
  jarPath: string,
  options?: AnalyzeModOptions
): Promise<ModAnalysisResult> {
  const { resolvedPath, entries, classCount, classes, jarKind } = await inspectModDirectory(jarPath, options?.includeClasses);

  // Detect loader and parse metadata
  let loader: ModLoader = "unknown";
  let metadata: Partial<ModAnalysisResult> & { declaredNestedJars?: string[] } = {};
  const packagedAccessTransformers = [...new Set(entries.filter((entry) =>
    /(^|\/)META-INF\/accesstransformer\.cfg$/i.test(entry) ||
    /(^|\/)[^/]+_at\.cfg$/i.test(entry) ||
    /(^|\/)accesstransformer[^/]*\.cfg$/i.test(entry)
  ))].sort((left, right) => left.localeCompare(right));

  const warnings: string[] = [];
  // Parse failures fall back to the loader alone; an oversized entry also says so.
  const readMetadata = async (entryPath: string): Promise<string | undefined> => {
    try {
      return await readModMetadataEntry(resolvedPath, entryPath);
    } catch (error) {
      if (error instanceof EntryTooLargeError) {
        warnings.push(oversizedMetadataWarning(error));
      }
      return undefined;
    }
  };

  if (entries.includes("fabric.mod.json")) {
    loader = "fabric";
    const content = await readMetadata("fabric.mod.json");
    try {
      if (content !== undefined) metadata = parseFabricMod(content);
    } catch {
      // graceful fallback
    }
  } else if (entries.includes("quilt.mod.json")) {
    loader = "quilt";
    const content = await readMetadata("quilt.mod.json");
    try {
      if (content !== undefined) metadata = parseQuiltMod(content);
    } catch {
      // graceful fallback
    }
  } else if (entries.includes("META-INF/neoforge.mods.toml")) {
    loader = "neoforge";
    const content = await readMetadata("META-INF/neoforge.mods.toml");
    try {
      if (content !== undefined) {
        const result = parseForgeMod(content, entries);
        const { detectedLoader: _, ...rest } = result;
        metadata = rest;
      }
    } catch {
      // graceful fallback
    }
  } else if (entries.includes("META-INF/mods.toml")) {
    loader = "forge";
    const content = await readMetadata("META-INF/mods.toml");
    try {
      if (content !== undefined) {
        const result = parseForgeMod(content, entries);
        loader = result.detectedLoader ?? "forge";
        const { detectedLoader: _, ...rest } = result;
        metadata = rest;
      }
    } catch {
      loader = "forge";
    }
  } else if (entries.includes("mcmod.info")) {
    loader = "forge";
    const content = await readMetadata("mcmod.info");
    try {
      if (content !== undefined) metadata = parseLegacyForgeMod(content);
    } catch {
      // graceful fallback
    }
  }

  const { declaredNestedJars, ...metadataRest } = metadata;
  const nestedJars = collectNestedJars(entries, declaredNestedJars);

  return {
    loader,
    jarKind,
    ...metadataRest,
    ...(packagedAccessTransformers.length > 0 || metadataRest.accessTransformers
      ? {
          accessTransformers: [...new Set([
            ...(metadataRest.accessTransformers ?? []),
            ...packagedAccessTransformers
          ])]
        }
      : {}),
    classCount,
    ...(classes !== undefined ? { classes } : {}),
    ...(nestedJars.length > 0 ? { nestedJars } : {}),
    ...(warnings.length > 0 ? { warnings } : {})
  };
}
