import { createHash, randomBytes } from "node:crypto";
import { access, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { jarArtifactIdentity } from "../artifact-identity.js";
import { buildSuggestedCall } from "../build-suggested-call.js";
import { readJarEntryWithinCall, shareWithinCall } from "../call-scope.js";
import { ERROR_CODES, createError } from "../errors.js";
import { LruList } from "../lru-list.js";
import { log } from "../logger.js";
import { collectNestedJars, readModMetadataEntry } from "../mod-analyzer.js";
import { isSecureJarEntryPath, normalizeJarPath } from "../path-resolver.js";
import type { ArtifactRow } from "../types.js";
import { EntryTooLargeError, listJarEntries } from "../source-jar-reader.js";

/**
 * A jar with at most this many own `.class` entries can qualify as a
 * Jar-in-Jar shell. Real Fabric API umbrella jars carry zero to a handful of
 * marker classes while every API class lives in META-INF/jars.
 */
const SHELL_JAR_MAX_OUTER_CLASSES = 8;

export const NESTED_JAR_CACHE_DIRNAME = "nested-jars";

/** Environment variable that overrides {@link loadMaxNestedJarEntryBytes}. */
const MAX_NESTED_JAR_ENTRY_BYTES_ENV = "MCP_MAX_NESTED_JAR_ENTRY_BYTES";

/**
 * Ceiling on ONE nested jar entry's uncompressed size, because extraction
 * materializes the whole entry in the server process before writing it out.
 *
 * 64 MiB is far above anything real: across a full Gradle cache the largest
 * `META-INF/jars/*.jar` entry measured 727,805 bytes (~0.7 MB), and the largest
 * library a mod plausibly shades whole (fastutil, ~22.86 MB) still fits with
 * room to spare. The cap therefore only ever refuses an entry that no genuine
 * Jar-in-Jar shell produces.
 */
const DEFAULT_MAX_NESTED_JAR_ENTRY_BYTES = 64 * 1024 * 1024;
/** Floor for the override: below 1 MiB the cap would start refusing real nested jars. */
const MIN_MAX_NESTED_JAR_ENTRY_BYTES = 1024 * 1024;

/**
 * Resolves the per-entry extraction ceiling from the environment, mirroring
 * `loadMaxFrameBytes`: strict ASCII decimal only, safe integers only, anything
 * else falls back to the default, and the floor is applied last so an override
 * can raise the cap but never lower it into a range that breaks real shells.
 */
export function loadMaxNestedJarEntryBytes(
  value = process.env[MAX_NESTED_JAR_ENTRY_BYTES_ENV]
): number {
  if (!/^[0-9]+$/.test(value ?? "")) {
    return DEFAULT_MAX_NESTED_JAR_ENTRY_BYTES;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    return DEFAULT_MAX_NESTED_JAR_ENTRY_BYTES;
  }
  return Math.max(parsed, MIN_MAX_NESTED_JAR_ENTRY_BYTES);
}

interface NestedJarMatch {
  entryName: string;
  extractedPath: string;
}

interface NestedClassMatch {
  qualifiedName: string;
  filePath: string;
  line: number;
  symbolKind: "class";
  /** Set when the match is a type declared INSIDE another type. */
  nested?: boolean;
  /** The enclosing top-level type, present only on a nested match. */
  enclosingClass?: string;
}

// In-process cache of class listings per extracted nested jar, so repeated
// class lookups against the same shell never re-open its nested jars. The
// shell's own inventory is persisted with the artifact record; this cache is
// only the per-nested-jar class membership.
// A Fabric API umbrella has over 40 modules. If a single scan exceeds
// the cache, the next scan evicts each module before it can reuse it.
// Bound the total class count too, so large libraries cannot fill every slot.
const classSetCache = new LruList<Set<string>>();
const CLASS_SET_CACHE_MAX = 128;
const MAX_CACHED_CLASSES = 65_536;
let cachedClasses = 0;

function rememberClassSet(key: string, value: Set<string>): void {
  if (value.size > MAX_CACHED_CLASSES) return;
  const previous = classSetCache.upsert(key, value);
  cachedClasses += value.size - (previous?.size ?? 0);
  while (classSetCache.size > CLASS_SET_CACHE_MAX || cachedClasses > MAX_CACHED_CLASSES) {
    const oldest = classSetCache.peekOldest()!;
    classSetCache.remove(oldest.key);
    cachedClasses -= oldest.value.size;
  }
}

type NestedJarLookup = {
  cacheDir: string;
  outerJarPath: string;
  outerSignature: string;
  entryName: string;
};
type NestedJarClasses = { extractedPath: string; classSet: Set<string> };
const pendingClassSets = new Map<string, Promise<NestedJarClasses | undefined>>();

// A batch can ask for several classes before even the first module is
// extracted. Share that work only while pending, leaving retention to the LRU.
async function loadNestedJarClassSet(args: NestedJarLookup): Promise<NestedJarClasses | undefined> {
  const key = JSON.stringify([args.cacheDir, args.outerJarPath, args.outerSignature, args.entryName]);
  const pending = pendingClassSets.get(key);
  if (pending) return pending;
  const load = readNestedJarClassSet(args);
  pendingClassSets.set(key, load);
  try {
    return await load;
  } finally {
    pendingClassSets.delete(key);
  }
}

async function readNestedJarClassSet(args: NestedJarLookup): Promise<NestedJarClasses | undefined> {
  let extractedPath: string;
  try {
    extractedPath = await extractNestedJar(
      args.cacheDir,
      args.outerJarPath,
      args.outerSignature,
      args.entryName
    );
  } catch {
    // One unusable nested jar (unreadable, or refused by the per-entry size
    // cap) must not fail the whole shell: the caller keeps scanning the rest
    // of the inventory and still resolves classes from the other nested jars.
    return undefined;
  }

  let classSet = classSetCache.touch(extractedPath);
  if (!classSet) {
    try {
      const entries = await listJarEntries(extractedPath);
      classSet = new Set(
        entries.filter((entry) => entry.endsWith(".class") && isSecureJarEntryPath(entry))
          .sort((left, right) => left.localeCompare(right))
      );
    } catch {
      return undefined;
    }
    rememberClassSet(extractedPath, classSet);
  }
  return { extractedPath, classSet };
}

function nestedClassMatch(entry: string): NestedClassMatch | undefined {
  const internalName = entry.slice(0, -".class".length);
  if (internalName.startsWith("META-INF/versions/")) {
    return undefined;
  }
  const binarySimpleName = internalName.split("/").at(-1) ?? internalName;
  if (binarySimpleName === "module-info" || binarySimpleName === "package-info") {
    return undefined;
  }
  const innerSegments = binarySimpleName.split("$").slice(1);
  if (innerSegments.some((segment) => segment.length === 0 || /^\d/.test(segment))) {
    return undefined;
  }

  // Mirror the indexed find-class branch's shape (class-source.ts): a `$`
  // inner-class match reports `nested`/`enclosingClass` against its top-level
  // enclosing type, exactly like an indexed lookup would.
  const outerBinaryName = internalName.split("$")[0]!;
  const isNested = innerSegments.length > 0;

  return {
    qualifiedName: internalName.replaceAll("/", ".").replaceAll("$", "."),
    filePath: `${outerBinaryName}.java`,
    line: 1,
    symbolKind: "class",
    ...(isNested ? { nested: true, enclosingClass: outerBinaryName.replaceAll("/", ".") } : {})
  };
}

export function binaryClassEntries(jarPath: string): Promise<Set<string> | undefined> {
  return shareWithinCall(`binary-class-entries\u0000${jarPath}`, async () => {
    try {
      const entries = await listJarEntries(jarPath);
      return new Set(entries.filter((entry) => entry.endsWith(".class") && isSecureJarEntryPath(entry)));
    } catch {
      return undefined;
    }
  });
}

/** Search only the requested archive. A sibling sources jar can describe different classes. */
export async function findJarClassNames(
  cacheDir: string, jarPath: string, className: string, limit: number
): Promise<string[]> {
  const outerJarPath = normalizeJarPath(jarPath);
  const unreadable = (): never => {
    throw createError({
      code: ERROR_CODES.JAR_NOT_FOUND,
      message: `The jar "${outerJarPath}" is missing or cannot be read.`,
      details: { jarPath }
    });
  };
  const entries = await listJarEntries(outerJarPath).catch(unreadable);
  const query = className.replaceAll("/", ".");
  const matches = new Set<string>();
  const collect = (paths: Iterable<string>) => {
    for (const path of paths) {
      if (!path.endsWith(".class") || !isSecureJarEntryPath(path)) continue;
      if (/^(META|BOOT|WEB)-INF\//.test(path)) continue;
      const name = path.slice(0, -".class".length);
      const start = name.lastIndexOf("/") + 1;
      const simple = name.slice(start);
      if (!simple || simple === "module-info" || simple === "package-info") continue;
      // A dollar in the package or at the start of an identifier is literal.
      // The binary name remains the key even when two names share a dotted spelling.
      const nested = simple.indexOf("$") > 0;
      if (nested && /\$\d/.test(simple)) continue;
      const binary = name.replaceAll("/", ".");
      if (query === simple || query === binary || (nested && (
        query === simple.slice(simple.lastIndexOf("$") + 1) ||
        query === binary.slice(0, start) + simple.replaceAll("$", ".")
      ))) {
        matches.add(binary);
        if (matches.size >= limit) return true;
      }
    }
    return false;
  };

  if (collect(entries)) return [...matches];
  const inventory = await detectShellJarInventory(outerJarPath, entries);
  if (inventory) {
    const { artifactId: outerSignature } = await jarArtifactIdentity(outerJarPath).catch(unreadable);
    for (const entryName of inventory) {
      const loaded = await loadNestedJarClassSet({ cacheDir, outerJarPath, outerSignature, entryName });
      if (loaded && collect(loaded.classSet)) break;
    }
  }
  return [...matches];
}

/** Only classes that can be named in a shell lookup need source. */
export async function shellClassEntries({ binaryJarPath: jarPath, qualityFlags }: ArtifactRow): Promise<Set<string>> {
  if (!jarPath || qualityFlags.includes("binary-jar-no-classes")) return new Set();
  const entries = await binaryClassEntries(jarPath);
  if (!entries) {
    throw createError({
      code: ERROR_CODES.JAR_NOT_FOUND,
      message: `The jar "${jarPath}" is missing or cannot be read.`,
      details: { jarPath }
    });
  }
  return new Set([...entries].filter(nestedClassMatch).sort((a, b) => a.localeCompare(b)));
}

/**
 * Finds exact class-name matches across the shell and its bundled jars.
 * Results use the same binary-backed class representation as entry-tool search:
 * an inferred outer Java path, line 1, and the broad class symbol kind.
 */
export async function findNestedJarClasses(args: {
  cacheDir: string;
  artifact: ArtifactRow;
  className: string;
  limit: number;
}): Promise<NestedClassMatch[]> {
  const normalizedQuery = args.className.trim().replaceAll("/", ".").replaceAll("$", ".");
  const isQualified = normalizedQuery.includes(".");
  const suffix = normalizedQuery.slice(normalizedQuery.lastIndexOf(".") + 1) + ".class";
  const matches = new Map<string, NestedClassMatch>();

  const collect = (entries: Set<string>): boolean => {
    for (const classEntry of entries) {
      if (!classEntry.endsWith(suffix)) continue;
      const match = nestedClassMatch(classEntry);
      if (!match) {
        continue;
      }
      const simpleName = match.qualifiedName.split(".").at(-1) ?? match.qualifiedName;
      if (
        (isQualified && match.qualifiedName !== normalizedQuery) ||
        (!isQualified && simpleName !== normalizedQuery)
      ) {
        continue;
      }
      matches.set(match.qualifiedName, match);
      if (isQualified || matches.size >= args.limit) {
        return true;
      }
    }
    return false;
  };

  // Bundled jars that were extracted before stay readable when the outer jar is gone.
  let unreadable: unknown;
  const own = await shellClassEntries(args.artifact).catch((error) => {
    unreadable = error;
    return new Set<string>();
  });
  if (collect(own)) return [...matches.values()];
  const outerJarPath = args.artifact.binaryJarPath;
  if (outerJarPath) {
    for (const entryName of args.artifact.provenance?.nestedJars ?? []) {
      const loaded = await loadNestedJarClassSet({
        cacheDir: args.cacheDir, outerJarPath, outerSignature: args.artifact.artifactId, entryName
      });
      if (loaded && collect(loaded.classSet)) break;
    }
  }
  if (unreadable && matches.size === 0) throw unreadable;
  return [...matches.values()];
}

/**
 * Shell detection with both required signals: near-zero own classes AND
 * bundled nested jars (META-INF/jars scan or fabric.mod.json "jars"
 * declarations that really exist in the archive). Returns the inventory for
 * shells and undefined for every regular jar.
 */
export async function detectShellJarInventory(jarPath: string, entries?: string[]): Promise<string[] | undefined> {
  if (!entries) {
    try {
      entries = await listJarEntries(jarPath);
    } catch {
      return undefined;
    }
  }

  let ownClassCount = 0;
  for (const entry of entries) {
    if (entry.endsWith(".class")) {
      ownClassCount += 1;
      if (ownClassCount > SHELL_JAR_MAX_OUTER_CLASSES) {
        return undefined;
      }
    }
  }

  let declared: string[] | undefined;
  if (entries.includes("fabric.mod.json")) {
    try {
      const parsed: unknown = JSON.parse(await readModMetadataEntry(jarPath, "fabric.mod.json"));
      const jars = (parsed as { jars?: Array<{ file?: unknown }> } | null)?.jars;
      if (Array.isArray(jars)) {
        declared = jars
          .map((entry) => entry?.file)
          .filter((file): file is string => typeof file === "string");
      }
    } catch (error) {
      // Unreadable or oversized metadata leaves only the META-INF/jars scan signal.
      if (error instanceof EntryTooLargeError) {
        log("warn", "nested_jars.metadata_too_large", {
          jarPath,
          entryPath: error.entryPath,
          maxBytes: error.maxBytes
        });
      }
    }
  }

  const inventory = collectNestedJars(entries, declared);
  return inventory.length > 0 ? inventory : undefined;
}

/**
 * Content-addressed on-disk location of an extracted nested jar. The digest
 * covers the outer jar path, its signature, and the entry name, so the same
 * shell always maps to the same extracted file and re-resolution reuses it.
 */
function nestedJarCachePath(
  cacheDir: string,
  outerJarPath: string,
  outerSignature: string,
  entryName: string
): string {
  const digest = createHash("sha256")
    .update(`${outerJarPath}|${outerSignature}|${entryName}`)
    .digest("hex");
  return join(cacheDir, NESTED_JAR_CACHE_DIRNAME, `${digest}.jar`);
}

/** Tests can simulate a partial write or failed rename without filling a disk. */
interface ExtractNestedJarDeps {
  writeFile?: typeof writeFile;
  rename?: typeof rename;
}

/**
 * Extracts one nested jar to the content-addressed cache (no-op when already
 * present). Entry-name safety is enforced by the jar reader, and the
 * on-disk name is the digest — never derived from the entry name — so a
 * hostile entry name cannot escape the cache directory.
 *
 * The entry is materialized in the server process, so its size is capped (see
 * {@link loadMaxNestedJarEntryBytes}); `maxEntryBytes` overrides that ceiling
 * for callers that already know a tighter budget. An oversized entry fails this
 * one extraction with ERR_LIMIT_EXCEEDED — `loadNestedJarClassSet` swallows it
 * and keeps resolving the shell's other nested jars.
 */
export async function extractNestedJar(
  cacheDir: string,
  outerJarPath: string,
  outerSignature: string,
  entryName: string,
  maxEntryBytes?: number,
  deps: ExtractNestedJarDeps = {}
): Promise<string> {
  const renameFn = deps.rename ?? rename;
  const finalPath = nestedJarCachePath(cacheDir, outerJarPath, outerSignature, entryName);
  try {
    await access(finalPath);
    return finalPath;
  } catch {
    // fall through to extraction
  }
  const limit = maxEntryBytes ?? loadMaxNestedJarEntryBytes();
  let bytes: Buffer;
  try {
    bytes = await readJarEntryWithinCall(outerJarPath, outerSignature, entryName, limit);
  } catch (error) {
    if (error instanceof EntryTooLargeError) {
      throw createError({
        code: ERROR_CODES.LIMIT_EXCEEDED,
        message:
          error.size?.source === "observed"
            ? `Nested jar entry "${entryName}" ran past the ${limit}-byte extraction limit after ${error.size.bytes} bytes; refusing to extract it.`
            : `Nested jar entry "${entryName}" declares ${error.size?.bytes ?? "an unknown number of"} uncompressed bytes, above the ${limit}-byte extraction limit; refusing to extract it.`,
        details: {
          entryName,
          jarPath: outerJarPath,
          actual: error.size?.bytes,
          sizeSource: error.size?.source,
          limit,
          nextAction: `Raise ${MAX_NESTED_JAR_ENTRY_BYTES_ENV} above this entry's size to extract it, or resolve that nested jar as its own artifact instead.`
        }
      });
    }
    throw error;
  }
  await mkdir(dirname(finalPath), { recursive: true });
  const tempPath = `${finalPath}.tmp.${process.pid}.${Date.now()}.${randomBytes(6).toString("hex")}`;
  try {
    await (deps.writeFile ?? writeFile)(tempPath, bytes);
    await renameFn(tempPath, finalPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    // A concurrent extraction of the same entry may have won the rename.
    try {
      await access(finalPath);
    } catch {
      throw error;
    }
  }
  return finalPath;
}

/**
 * Finds every nested jar of a shell that contains the class. Zero matches
 * means the class genuinely is not bundled; more than one means the caller
 * must return candidates instead of picking silently.
 *
 * The lookup is deliberately single-level: it inspects each nested jar's own
 * class list only. A nested jar that is itself a shell surfaces its content
 * when resolved directly as its own artifact.
 */
async function findNestedJarsContainingClass(args: {
  cacheDir: string;
  outerJarPath: string;
  outerSignature: string;
  inventory: string[];
  internalName: string;
}): Promise<NestedJarMatch[]> {
  const classEntry = `${args.internalName}.class`;
  const qualifiedName = args.internalName.replaceAll("/", ".").replaceAll("$", ".");
  const suffix = qualifiedName.slice(qualifiedName.lastIndexOf(".") + 1) + ".class";
  const exact: NestedJarMatch[] = [];
  const dotted: NestedJarMatch[] = [];
  for (const entryName of args.inventory) {
    const loaded = await loadNestedJarClassSet({
      cacheDir: args.cacheDir,
      outerJarPath: args.outerJarPath,
      outerSignature: args.outerSignature,
      entryName
    });
    if (!loaded) continue;
    if (loaded.classSet.has(classEntry)) {
      exact.push({ entryName, extractedPath: loaded.extractedPath });
      continue;
    }
    // A dotted inner name is a fallback only. A different jar may contain
    // a top-level class with that exact spelling in a subpackage.
    if (exact.length) continue;
    for (const entry of loaded.classSet) {
      if (entry.endsWith(suffix) &&
          entry.slice(0, -".class".length).replaceAll("/", ".").replaceAll("$", ".") === qualifiedName) {
        dotted.push({ entryName, extractedPath: loaded.extractedPath });
        break;
      }
    }
  }
  return exact.length ? exact : dotted;
}

/**
 * Resolves the single nested jar containing a class. Zero matches returns
 * undefined (the caller keeps its not-found contract); several matches throw
 * candidates instead of picking one silently.
 */
export async function resolveUniqueNestedJarForClass(args: {
  cacheDir: string;
  outerJarPath: string;
  outerArtifactId: string;
  /** Extraction follows the binary even when the public handle identifies its sources. */
  outerSignature?: string;
  inventory: string[];
  className: string;
}): Promise<NestedJarMatch | undefined> {
  const internalName = args.className.replace(/\./g, "/");
  const matches = await findNestedJarsContainingClass({
    cacheDir: args.cacheDir,
    outerJarPath: args.outerJarPath,
    outerSignature: args.outerSignature ?? args.outerArtifactId,
    inventory: args.inventory,
    internalName
  });
  if (matches.length === 0) {
    return undefined;
  }
  const single = matches.length === 1 ? matches[0] : undefined;
  if (single) {
    return single;
  }
  throw createError({
    code: ERROR_CODES.NESTED_JAR_AMBIGUOUS,
    message: `Class "${args.className}" exists in ${matches.length} nested jars bundled by this shell jar; refusing to pick one automatically.`,
    details: {
      className: args.className,
      shellArtifactId: args.outerArtifactId,
      nestedJarCandidates: matches.map((match) => match.entryName),
      nextAction:
        "Resolve the intended nested jar as its own artifact, then query the class against that artifactId.",
      ...buildSuggestedCall({
        tool: "resolve-artifact",
        params: undefined,
        examples: matches.map((match) => ({
          params: { target: { kind: "jar", value: match.extractedPath } },
          reason: `Query classes inside "${match.entryName}" directly.`
        }))
      })
    }
  });
}
