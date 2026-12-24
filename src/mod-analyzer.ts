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
  declaredType?: string;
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
   * In-archive paths of bundled Jar-in-Jar nested jars (META-INF/jars and META-INF/jarjar scans
   * plus present-and-safe fabric.mod.json "jars" declarations). Absent when
   * the mod bundles none.
   */
  nestedJars?: string[];
  /** Metadata omitted from the result and why. */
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
 * mods.toml, neoforge.mods.toml, mcmod.info, MANIFEST.MF). The entry is inflated whole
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
  const omitted = error.entryPath === "META-INF/MANIFEST.MF"
    ? "the version placeholder is unchanged."
    : "the id, version, dependencies and other fields it declares are missing from this result.";
  return `Mod metadata entry "${error.entryPath}" exceeds the ${error.maxBytes}-byte limit${size} and was not read; ${omitted}`;
}

// ---------------------------------------------------------------------------
// Zod schemas — .passthrough() for lenient parsing
// ---------------------------------------------------------------------------

// A bad required field discards its entry in one removal, even when present.
const requiredString = z.custom<string>((value) => typeof value === "string", {
  message: "expected string", params: { required: true }
});
const dependencyId = z.custom<string>((value) => typeof value === "string" && /\S/.test(value), {
  message: "expected a nonblank mod id", params: { required: true }
});

const stringOrEntrypoint = z.union([
  z.string(),
  z.object({ value: requiredString }).passthrough()
]);

const stringOrMixinRef = z.union([
  z.string(),
  z.object({ config: requiredString }).passthrough()
]);

const stringOrList = z.union([z.string(), z.array(z.string())]);
const dependencyRange = stringOrList.transform((value) => Array.isArray(value) ? value.join(" || ") : value);
const fabricDependencies = z.record(dependencyId, dependencyRange).optional();

const fabricModJsonSchema = z
  .object({
    id: z.string().optional(),
    name: z.string().optional(),
    version: z.string().optional(),
    description: z.string().optional(),
    entrypoints: z.record(z.string(), z.array(stringOrEntrypoint)).optional(),
    mixins: z.array(stringOrMixinRef).optional(),
    accessWidener: z.string().optional(),
    depends: fabricDependencies,
    recommends: fabricDependencies,
    breaks: fabricDependencies,
    conflicts: fabricDependencies,
    suggests: fabricDependencies,
    jars: z.array(z.object({ file: requiredString }).passthrough()).optional()
  })
  .passthrough();

const quiltEntrypoints = z.union([...stringOrEntrypoint.options, z.array(stringOrEntrypoint)])
  .transform((value) => Array.isArray(value) ? value : [value]);

const quiltRange = z.union([
  ...stringOrList.options,
  z.object({ any: z.array(z.string()).optional(), all: z.array(z.string()).optional() })
    .refine(({ any, all }) => any !== undefined || all !== undefined, "expected any or all")
    .transform(({ any, all }) => any ?? all!.join(" "))
]).transform((value) => Array.isArray(value) ? value.join(" || ") : value);

const quiltDependencies = z.array(z.union([
  dependencyId,
  z.object({ id: dependencyId, versions: quiltRange.optional(), optional: z.boolean().optional() })
])).optional();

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
        entrypoints: z.record(z.string(), quiltEntrypoints).optional(),
        depends: quiltDependencies,
        breaks: quiltDependencies
      })
      .passthrough()
      .optional(),
    mixin: stringOrList.optional(),
    access_widener: stringOrList.transform((value) => Array.isArray(value) ? value[0] : value).optional()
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
            version: z.union([z.string(), z.number()]).transform(String).optional(),
            description: z.string().optional()
          })
          .passthrough()
      )
      .optional(),
    dependencies: z.record(z.string(), z.array(z.object({
      modId: dependencyId,
      mandatory: z.boolean().optional(),
      type: z.string().optional(),
      versionRange: z.string().optional()
    }))).optional(),
    mixins: z.array(z.object({ config: requiredString }).passthrough()).optional(),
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
).min(1);

// Union branches report paths relative to the union. Follow the branch that
// reached a field or array element so its valid siblings survive.
function ignoredValue(issue: z.core.$ZodIssue) {
  const path = [...issue.path];
  while (issue.code === "invalid_union") {
    const child = issue.errors.find((branch) => branch[0]?.path.length)?.at(-1);
    if (!child) break;
    path.push(...child.path);
    issue = child;
  }
  const field = path.at(-1);
  if (issue.code === "custom" && issue.params?.required && typeof field === "string") {
    return { path: path.slice(0, -1), reason: `${field}: ${issue.message}` };
  }
  if (issue.code === "invalid_union") {
    const alternatives = issue.errors.map(([first]) => first.code === "invalid_type" ? first.expected : first.message.replace(/^expected /, ""));
    return { path, reason: `expected ${alternatives.join(" or ")}` };
  }
  if (issue.code === "invalid_key") return { path, reason: issue.issues[0].message };
  return { path, reason: issue.code === "invalid_type" ? `expected ${issue.expected}` : issue.message };
}

function parseMetadata<T>(schema: z.ZodType<T>, raw: unknown, file: string, warnings: MetadataWarning[]): T {
  const ignored: string[] = [];
  for (;;) {
    const result = schema.safeParse(raw);
    if (result.success) {
      if (ignored.length) {
        const more = ignored.length > 5 ? `, and ${ignored.length - 5} more` : "";
        warnings.push({
          code: "metadata-invalid",
          message: `Ignored in "${file}": ${ignored.slice(0, 5).join(", ")}${more}.`
        });
      }
      return result.data;
    }
    if (ignored.length >= 20) throw result.error;

    // Remove from the end so array positions still refer to the original file.
    const { path, reason } = ignoredValue(result.error.issues.at(-1)!);
    let parent = raw;
    for (const key of path.slice(0, -1)) {
      if (!parent || typeof parent !== "object" || !Object.hasOwn(parent, key)) throw result.error;
      parent = Reflect.get(parent, key);
    }
    const key = path.at(-1);
    if (key === undefined || !parent || typeof parent !== "object" || !Object.hasOwn(parent, key)) throw result.error;
    if (Array.isArray(parent) && typeof key === "number") parent.splice(key, 1);
    else if (!Reflect.deleteProperty(parent, key)) throw result.error;
    ignored.unshift(`${path.join(".")} (${reason})`);
  }
}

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
  record: Record<string, string> | undefined,
  kind: ModDependency["kind"]
): ModDependency[] {
  if (!record) return [];
  return Object.entries(record).map(([modId, versionRange]) => ({ modId, versionRange, kind }));
}

function parseFabricMod(
  mod: z.infer<typeof fabricModJsonSchema>
): Partial<ModAnalysisResult> & { declaredNestedJars?: string[] } {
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
    ...collectFabricDeps(mod.breaks, "conflicts").map((dep) => ({ ...dep, declaredType: "breaks" })),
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

function parseQuiltMod(mod: z.infer<typeof quiltModJsonSchema>): Partial<ModAnalysisResult> {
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
  for (const key of ["depends", "breaks"] as const) {
    for (const dep of loader?.[key] ?? []) {
      const { id, versions, optional } = typeof dep === "string" ? { id: dep } : dep;
      dependencies.push({
        modId: id,
        ...(versions !== undefined && { versionRange: versions }),
        ...(key === "breaks"
          ? { kind: "conflicts", declaredType: "breaks" }
          : { kind: optional ? "optional" : "required" })
      });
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
  toml: z.infer<typeof forgeModsTomlSchema>,
  entries: string[],
  warnings: MetadataWarning[]
): Partial<ModAnalysisResult> & { detectedLoader: ModLoader } {
  const [firstMod, ...others] = toml.mods ?? [];
  if (others.length) {
    const ids = others.map((mod) => mod.modId ?? "(missing modId)");
    warnings.push({
      code: "additional-mods",
      message: `Only the first mod is described. Other mods: ${ids.join(", ")}. Dependencies of all mods are pooled.`
    });
  }

  // lowcodefml is shared by Forge and NeoForge, so it cannot distinguish them.
  const modLoaderValue = toml.modLoader?.toLowerCase() ?? "";
  const isNeoForge = modLoaderValue.includes("neoforge");

  // Also check for neoforge.mods.toml presence
  const hasNeoforgeToml = entries.includes("META-INF/neoforge.mods.toml");

  const detectedLoader: ModLoader = isNeoForge || hasNeoforgeToml ? "neoforge" : "forge";

  const dependencies: ModDependency[] = [];
  for (const group of Object.values(toml.dependencies ?? {})) {
    for (const { modId, versionRange, type, mandatory } of group) {
      const declared = type?.toLowerCase() ?? (mandatory === false ? "optional" : "required");
      const kind = declared === "optional" ? "optional"
        : declared === "incompatible" || declared === "discouraged" ? "conflicts"
        : "required";
      dependencies.push({ modId, versionRange, kind, ...(declared !== kind && { declaredType: type }) });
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

function parseLegacyForgeMod(content: string, warnings: MetadataWarning[]): Partial<ModAnalysisResult> {
  // mcmod.info may be wrapped in an extra array or be a direct array
  let rawArray: unknown = JSON.parse(content);
  if (Array.isArray(rawArray) && rawArray.length === 1 && Array.isArray(rawArray[0])) {
    rawArray = rawArray[0];
  }

  const [first] = parseMetadata(legacyForgeSchema, rawArray, "mcmod.info", warnings);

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

export interface MetadataWarning {
  code: "metadata-too-large" | "metadata-invalid" | "additional-metadata" | "additional-mods";
  message: string;
}

const metadataLoaders = {
  "fabric.mod.json": "fabric",
  "quilt.mod.json": "quilt",
  "META-INF/neoforge.mods.toml": "neoforge",
  "META-INF/mods.toml": "forge",
  "mcmod.info": "forge"
} as const;

function implementationVersion(manifest: string): string | undefined {
  const main = manifest.replace(/\r\n?/g, "\n").split(/^$/m, 1)[0];
  return /^Implementation-Version: (.+)$/im.exec(main.replace(/\n /g, ""))?.[1].trim();
}

export async function analyzeModJar(
  jarPath: string,
  options?: AnalyzeModOptions
): Promise<ModAnalysisResult> {
  const { analysis, warnings } = await analyzeModJarWithWarnings(jarPath, options);
  return warnings.length ? { ...analysis, warnings: warnings.map(({ message }) => message) } : analysis;
}

export async function analyzeModJarWithWarnings(
  jarPath: string,
  options?: AnalyzeModOptions
): Promise<{ analysis: ModAnalysisResult; warnings: MetadataWarning[] }> {
  const { resolvedPath, entries, classCount, classes, jarKind } = await inspectModDirectory(jarPath, options?.includeClasses);

  // Detect loader and parse metadata
  let loader: ModLoader = "unknown";
  let metadata: Partial<ModAnalysisResult> & { declaredNestedJars?: string[] } = {};
  const packagedAccessTransformers = [...new Set(entries.filter((entry) =>
    /(^|\/)META-INF\/accesstransformer\.cfg$/i.test(entry) ||
    /(^|\/)[^/]+_at\.cfg$/i.test(entry) ||
    /(^|\/)accesstransformer[^/]*\.cfg$/i.test(entry)
  ))].sort((left, right) => left.localeCompare(right));

  const warnings: MetadataWarning[] = [];
  const files = Object.keys(metadataLoaders) as Array<keyof typeof metadataLoaders>;
  const [file, ...others] = files.filter((name) => entries.includes(name));
  if (others.length) {
    warnings.push({
      code: "additional-metadata",
      message: `Only "${file}" is described. Other metadata files: ${others.join(", ")}.`
    });
  }
  if (file) {
    loader = metadataLoaders[file];
    let reading: string = file;
    try {
      const content = await readModMetadataEntry(resolvedPath, file);
      if (file === "fabric.mod.json") {
        metadata = parseFabricMod(parseMetadata(fabricModJsonSchema, JSON.parse(content), file, warnings));
      } else if (file === "quilt.mod.json") {
        metadata = parseQuiltMod(parseMetadata(quiltModJsonSchema, JSON.parse(content), file, warnings));
      } else if (file === "mcmod.info") {
        metadata = parseLegacyForgeMod(content, warnings);
      } else {
        const toml = parseMetadata(forgeModsTomlSchema, parseToml(content), file, warnings);
        const { detectedLoader, ...fields } = parseForgeMod(toml, entries, warnings);
        loader = detectedLoader;
        metadata = fields;
        reading = "META-INF/MANIFEST.MF";
        if (metadata.modVersion === "${file.jarVersion}" && entries.includes(reading)) {
          const version = implementationVersion(await readModMetadataEntry(resolvedPath, reading));
          if (version) metadata.modVersion = version;
        }
      }
    } catch (error) {
      if (error instanceof EntryTooLargeError) {
        warnings.push({ code: "metadata-too-large", message: oversizedMetadataWarning(error) });
      } else {
        const issue = error instanceof z.ZodError ? error.issues[0] : undefined;
        const reason = issue ? [...issue.path, issue.message].join(": ") : toErrorMessage(error);
        warnings.push({
          code: "metadata-invalid",
          message: `Could not parse "${reading}": ${reason}. The fields it declares are missing from this result.`
        });
      }
    }
  }

  const { declaredNestedJars, ...metadataRest } = metadata;
  // JarJar is an inspection signal only. It does not imply Fabric shell semantics.
  const jarJar = entries.filter((entry) =>
    entry.startsWith("META-INF/jarjar/") && entry.endsWith(".jar") && !entry.split("/").includes(".")
  );
  const nestedJars = collectNestedJars(entries, [...(declaredNestedJars ?? []), ...jarJar]);

  const analysis: ModAnalysisResult = {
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
    ...(nestedJars.length > 0 ? { nestedJars } : {})
  };
  return { analysis, warnings };
}
