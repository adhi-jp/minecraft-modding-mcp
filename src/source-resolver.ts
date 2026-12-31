import { statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, dirname, join, resolve as resolvePath, sep } from "node:path";

import fastGlob from "fast-glob";

import { usesDefaultSourceRepos } from "./config.js";
import { recordCallWarnings } from "./call-scope.js";
import { createError, ERROR_CODES, isAppError } from "./errors.js";
import { resolveGradleUserHomePath } from "./gradle-paths.js";
import type {
  Config,
  MappingVariant,
  ResolvedSourceArtifact,
  SourceTargetInput
} from "./types.js";
import {
  buildRemoteBinaryUrls,
  buildRemoteSourceUrls,
  groupToPath,
  hasExistingJar,
  isMojangPublishedLibrary,
  isMutableMavenCoordinate,
  parseCoordinate,
  normalizedCoordinateValue,
  type MavenCoordinate
} from "./maven-resolver.js";
import { OptionalLookup, type LookupAttempt } from "./optional-lookup.js";
import {
  defaultDownloadPath,
  discardCachedDownload,
  recallImmutableDownload,
  resolveCachedDownload,
  type CachedDownloadResult,
  type CacheFreshness
} from "./repo-downloader.js";
import { buildJarCacheIdentity, normalizeJarPath } from "./path-resolver.js";
import {
  composeArtifactId,
  contentDigestSignature,
  contentSignature,
  jarArtifactIdentity,
  DECOMPILE_SIGNATURE_QUALIFIER,
  type ContentDigestSignature
} from "./artifact-identity.js";
import {
  hasAnyJarEntry,
  hasJavaSourceExtension,
  scanJarForJavaSources,
  type JavaSourceScan
} from "./source-jar-reader.js";

/**
 * Whether a jar contains java sources, with archive errors deliberately
 * propagating.
 *
 * This is the check for a jar that IS the subject of the request - the
 * `input.kind === "jar"` branch of `resolveSourceTarget` runs it on
 * `resolvedJarPath` as `scanSubjectJarForJavaSources`, the same walk that also
 * collects Minecraft runtime signals. What propagates is the reader's refusal
 * to OPEN the archive: a truncated file, a non-zip file, an unreadable central directory,
 * an I/O failure. On the subject jar that refusal is the verdict itself, and
 * swallowing it would downgrade "this archive could not be read" into "this
 * archive has no sources" - handing back a sibling `-sources.jar` as if the
 * request had been satisfied.
 *
 * Note what this is NOT: `hasAnyJarEntry` does not reject an archive over a
 * traversal-named entry, it `continue`s past that entry and keeps scanning. A
 * zip-slip name inside an otherwise readable jar is skipped, not fatal, so it
 * is not among the errors this propagates.
 *
 * A jar the cascade merely *considered* is the opposite case: see
 * `candidateHasJavaSources`.
 */
async function hasJavaSources(jarPath: string): Promise<boolean> {
  if (!hasExistingJar(jarPath)) {
    return false;
  }
  return await hasAnyJarEntry(jarPath, hasJavaSourceExtension);
}

/**
 * The same check for a CANDIDATE, where an unopenable archive answers "no"
 * instead of throwing.
 *
 * The distinction is who the jar is. A candidate is one guess among several,
 * and the cascade behind it - the Gradle cache, the remote repositories, the
 * local-binary decompile branch - is exactly the repair path for a bad guess.
 * Letting the throw escape means one truncated `-sources.jar` in `~/.m2`
 * aborts `resolveSourceTarget` outright, and the caller is told the artifact
 * could not be resolved while it sits one candidate away. Mirrors
 * `inspectBinaryJarArchive`, which already draws this line on the binary side.
 *
 * The catch is deliberately blanket, and it is worth naming what that covers
 * beyond invalid zip data: EACCES on a jar the process may not read, EMFILE
 * when descriptors run out, and a programming error in the reader itself - a
 * TypeError, a bad assertion - all become `false` here. That breadth is the
 * right call for this position, because every one of them means the same thing
 * to the cascade: this guess is unusable, take the next one. A candidate is a
 * guess, and narrowing the catch would turn a transient EMFILE into a failed
 * resolve for an artifact that is sitting in the Gradle cache.
 *
 * The accepted risk, stated plainly: a genuine bug in the jar reader would
 * surface as "no sources found" rather than as itself, and the cascade would
 * quietly fall through to a remote fetch or a decompile instead of reporting
 * it. That is bounded here in a way it is not elsewhere - the cost is one
 * skipped candidate per call, not repeated work or a poisoned cache entry -
 * which is why the download path's guard was narrowed and this one was not.
 * The subject-jar check above is the counterweight: a reader bug on the jar the
 * caller actually named still propagates.
 */
async function candidateHasJavaSources(jarPath: string): Promise<boolean> {
  try {
    return await hasJavaSources(jarPath);
  } catch {
    return false;
  }
}

/**
 * `hasJavaSources` for the subject jar of a `kind: "jar"` request, returning the
 * Minecraft runtime signals the same walk collected. Same contract on both counts
 * that matter: an absent file answers "no sources" without opening anything, and
 * an archive that cannot be opened propagates.
 */
async function scanSubjectJarForJavaSources(jarPath: string): Promise<JavaSourceScan> {
  if (!hasExistingJar(jarPath)) {
    return { hasJavaSources: false };
  }
  return await rememberedJarInspection(
    javaSourceScans,
    jarPath,
    scanJarForJavaSources,
    (scan) => scan.minecraftRuntimeSignals?.versionJsonReadFailed !== true
  );
}

/**
 * Jars a resolve inspects remembered per file: every call whose target is not
 * a reused artifact id resolves its jar again, and each inspection walks the
 * whole central directory (about 130 ms on a Minecraft-sized jar) to learn
 * something that cannot change while the file does not.
 *
 * An observation is served only while the file still has the size, mtime,
 * inode and ctime it had when the walk started (ctime is in the stamp because
 * a write moves it and `utimes` cannot put it back). The stamp is taken before
 * the walk, so bytes replaced during a walk are recorded against a stamp they
 * no longer have and are walked again on the next call. What this cannot see:
 * a replacement that keeps size, mtime and inode on a file system that does
 * not advance ctime on a write. Nothing is persisted and no file stays open.
 */
const MAX_REMEMBERED_JAR_INSPECTIONS = 32;

interface RememberedJarInspection<T> {
  stamp: string;
  observation: Promise<T>;
}

type JarInspectionMemo<T> = Map<string, RememberedJarInspection<T>>;

const javaSourceScans: JarInspectionMemo<JavaSourceScan> = new Map();
const jarArchiveObservations: JarInspectionMemo<JarArchiveObservation | undefined> = new Map();

function jarFileStamp(jarPath: string): string | undefined {
  try {
    return buildJarCacheIdentity(statSync(jarPath));
  } catch {
    return undefined;
  }
}

/**
 * The result of `inspect` on `jarPath`, from memory while the file is
 * unchanged. Concurrent requests for an unchanged file share one walk; a walk
 * that fails is forgotten, so its error reaches every caller that shared it
 * and the next call walks again. A walk that succeeds but whose result
 * `isComplete` rejects is forgotten the same way: the callers that shared it
 * get that result, and a one-time read failure inside the walk does not become
 * the file's answer for as long as it stays unchanged.
 */
function rememberedJarInspection<T>(
  memo: JarInspectionMemo<T>,
  jarPath: string,
  inspect: (jarPath: string) => Promise<T>,
  isComplete: (observation: T) => boolean = () => true
): Promise<T> {
  const key = resolvePath(jarPath);
  const stamp = jarFileStamp(key);
  if (stamp === undefined) {
    return inspect(jarPath);
  }
  const remembered = memo.get(key);
  if (remembered !== undefined) {
    memo.delete(key);
    if (remembered.stamp === stamp) {
      memo.set(key, remembered);
      return remembered.observation;
    }
  }
  const entry: RememberedJarInspection<T> = { stamp, observation: inspect(jarPath) };
  memo.set(key, entry);
  if (memo.size > MAX_REMEMBERED_JAR_INSPECTIONS) {
    const oldest = memo.keys().next().value as string;
    memo.delete(oldest);
  }
  entry.observation.then(
    (observation) => {
      if (!isComplete(observation) && memo.get(key) === entry) memo.delete(key);
    },
    () => {
      if (memo.get(key) === entry) memo.delete(key);
    }
  );
  return entry.observation;
}

function resolveExactJarSourceCandidate(inputJarPath: string): string {
  const directory = dirname(inputJarPath);
  const jarName = basename(inputJarPath);
  const base = jarName.endsWith(".jar") ? jarName.slice(0, -4) : jarName;
  return join(directory, `${base}-sources.jar`);
}

function resolveSiblingBinaryJarCandidate(inputJarPath: string): string | undefined {
  const directory = dirname(inputJarPath);
  const jarName = basename(inputJarPath);
  if (!jarName.endsWith("-sources.jar")) {
    return undefined;
  }
  const binaryName = `${jarName.slice(0, -"-sources.jar".length)}.jar`;
  const candidate = join(directory, binaryName);
  return hasExistingJar(candidate) ? candidate : undefined;
}

async function listAdjacentJarSourceCandidates(inputJarPath: string): Promise<string[]> {
  const directory = dirname(inputJarPath);
  const exact = resolveExactJarSourceCandidate(inputJarPath);
  const candidates = new Set<string>();
  try {
    for (const file of await readdir(directory)) {
      if (file.toLowerCase().endsWith("-sources.jar")) {
        const candidate = join(directory, file);
        if (candidate !== inputJarPath && candidate !== exact) {
          candidates.add(candidate);
        }
      }
    }
  } catch {
    // ignore
  }
  return [...candidates];
}

/**
 * Refuses a path that is not strictly under `root`, and returns it otherwise.
 *
 * `resolvePath` is happy to walk out of the directory it was given - an
 * absolute-looking component discards the root, and `..` climbs out of it - so
 * "the root plus a caller-derived component" is a containment claim only once
 * something checks it. This is that check, and it fails closed: the caller gets
 * an error rather than a path outside the repository it named.
 *
 * The prefix comparison uses `${root}${sep}` rather than `root`, so a sibling
 * directory whose name merely starts with the root's (`/m2-evil` against
 * `/m2`) is not mistaken for a child.
 */
function assertUnderRoot(root: string, candidate: string, component: string): string {
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  if (!candidate.startsWith(prefix)) {
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: `Refusing a local repository path outside "${root}".`,
      details: { root, candidate, component }
    });
  }
  return candidate;
}

/**
 * Every `~/.m2` path a coordinate could name, before any of them is checked
 * against the filesystem.
 *
 * One builder for both the sources and the binary leg, and it takes an
 * already-parsed coordinate rather than the string: the two legs must never
 * disagree about where a coordinate lives, and `groupToPath` - not a naive
 * `replace(/\./g, "/")` - is what keeps the directory under `localM2Path` for a
 * groupId like `.`, `..` or `.a`, whose naive conversion is an absolute path
 * that `resolvePath` would honour.
 *
 * `MavenCoordinate` is a structural type with no runtime brand, so being an
 * exported deep-import surface, this function cannot assume its argument came
 * from `parseCoordinate`: a hand-built `artifactId`, `version` or `classifier`
 * carrying `../`, or a slash-bearing groupId, would otherwise escape through
 * `resolvePath` exactly as a validated one would not. Every path it returns is
 * therefore checked against `localM2Path` before it leaves - safe by
 * construction, not by the discipline of its callers. Production callers all
 * parse first and never trip this; the check is what makes that a belt rather
 * than the only strap.
 */
export function localM2CoordinateCandidatePaths(
  localM2Path: string,
  parsed: MavenCoordinate
): {
  sourceJarPaths: string[];
  exactBinaryJarPath: string;
  fallbackBinaryJarPaths: string[];
} {
  const root = resolvePath(localM2Path);
  const baseDir = assertUnderRoot(
    root,
    resolvePath(root, groupToPath(parsed.groupId), parsed.artifactId, parsed.version),
    "baseDir"
  );
  const base = `${parsed.artifactId}-${parsed.version}`;
  const classifierSuffix = parsed.classifier ? `-${parsed.classifier}` : "";
  const under = (fileName: string, component: string): string =>
    assertUnderRoot(root, resolvePath(baseDir, fileName), component);

  return {
    sourceJarPaths: [
      under(`${base}${classifierSuffix}-sources.jar`, "sourceJar"),
      under(`${base}-sources.jar`, "sourceJarFallback")
    ],
    exactBinaryJarPath: under(`${base}${classifierSuffix}.jar`, "binaryJar"),
    fallbackBinaryJarPaths: classifierSuffix ? [under(`${base}.jar`, "binaryJarFallback")] : []
  };
}

function resolveLocalCoordinateCandidates(localM2Path: string, coordinate: string): string[] {
  const { sourceJarPaths } = localM2CoordinateCandidatePaths(
    localM2Path,
    parseCoordinate(coordinate)
  );

  const existing = new Set<string>();
  for (const candidate of sourceJarPaths) {
    if (hasExistingJar(candidate)) {
      existing.add(candidate);
    }
  }

  return [...existing];
}

interface LocalBinaryJarCandidates {
  /**
   * The jar whose file name spells out the coordinate in full, classifier
   * included. Only this one is the coordinate's own artifact, so only this one
   * may ever be returned as the resolved artifact.
   */
  exact?: string;
  /**
   * Every jar on disk that can ride along as a companion `binaryJarPath` next
   * to a sources jar, in preference order - the classifier-less jar included,
   * because a classified coordinate's sources are routinely published against
   * the common binary.
   *
   * A LIST rather than a pick, for the reason the rest of this cascade already
   * keeps lists: existence is not readability, and choosing the most-preferred
   * candidate before proving it lets one interrupted copy veto every good jar
   * behind it.
   */
  companions: string[];
}

function resolveLocalCoordinateBinaryCandidates(
  localM2Path: string,
  coordinate: string
): LocalBinaryJarCandidates {
  const { exactBinaryJarPath, fallbackBinaryJarPaths } = localM2CoordinateCandidatePaths(
    localM2Path,
    parseCoordinate(coordinate)
  );

  const exact = hasExistingJar(exactBinaryJarPath) ? exactBinaryJarPath : undefined;
  const companions = [exactBinaryJarPath, ...fallbackBinaryJarPaths].filter((candidate) =>
    hasExistingJar(candidate)
  );

  return { exact, companions };
}

/**
 * Quality flag for a binary jar that opened cleanly and held no `.class` entry
 * at all.
 *
 * It OBSERVES; it never refuses. A caller whose decompile comes back empty
 * otherwise has no way to tell "the decompiler failed" from "there was nothing
 * to decompile", and the archive was already opened to prove it is a jar, so
 * the answer is free.
 *
 * Deliberately not a rejection predicate. Class-free jars are a legitimate,
 * shipped shape: `net.fabricmc:yarn:<v>:v2` and `net.fabricmc:intermediary:<v>:v2`
 * carry `mappings/mappings.tiny` plus `META-INF/` and nothing else, and
 * resource/data-only Fabric mods carry `fabric.mod.json` plus `assets/`.
 * Refusing either would break resolution for artifacts that are exactly what
 * their publisher intended - a worse outcome than the empty decompile this flag
 * explains. The same reasoning covers the emptiest shape of all, a jar of
 * nothing but directory entries: `jar --create --no-manifest <empty-directory>`
 * emits exactly that, and so does a jar carrying only `META-INF/`. Both are
 * observed here, never refused.
 */
const BINARY_JAR_NO_CLASSES_FLAG = "binary-jar-no-classes";

/**
 * Case-SENSITIVE, matching every other `.class` test in this repository
 * (`src/mod-analyzer.ts`, `src/version-diff-service.ts`, `src/source/nested-jars.ts`,
 * `detectFabricLikeInputNamespace`) rather than the case-INSENSITIVE
 * `hasJavaSourceExtension` beside it. Two reasons: the JVM and every decompiler
 * we hand a jar to look up `Foo.class` exactly, so a `Foo.CLASS` entry produces
 * no decompiled output either way and the flag would be lying if it counted it;
 * and this feeds an observation, never a refusal, so the strictest reading can
 * only ever add a flag - it can never cost a caller an artifact.
 *
 * The other call sites are deliberately left alone; unifying them is a separate
 * change with its own risk.
 *
 * The name is the whole input, and that settles the two directory questions
 * this module used to answer separately. A directory record stored WITH its
 * conventional trailing slash (`com/example/Foo.class/`) fails the test on the
 * slash and is not counted; one stored WITHOUT it is counted as a file, which
 * is the fail-open direction - the worst it can do is withhold a flag and leave
 * behaviour exactly as it was before the flag existed. Size is never consulted:
 * a zero-byte entry is a file, because marker files are real and a zero-byte
 * `Foo.class` is still what the decompiler will be handed.
 */
function hasClassFileExtension(entryPath: string): boolean {
  return entryPath.endsWith(".class");
}

/**
 * What one candidate jar turned out to be, or `undefined` when it is not usable
 * as a jar at all.
 */
interface BinaryJarArchive {
  jarPath: string;
  /** Whether the archive holds at least one `.class` entry. */
  hasClassEntries: boolean;
}

/**
 * Opens a jar once and reports both things the binary cascade needs to know
 * about it: that it is a usable archive, and whether there is anything in it to
 * decompile. Archive errors PROPAGATE; the candidate wrapper below is where
 * they become "not usable".
 *
 * `hasExistingJar` only proves that a file is present: an interrupted Gradle or
 * Maven copy leaves a 0-byte or truncated jar behind that passes that check and
 * then throws inside the decompiler on every call. Every sources branch of the
 * cascade already proves its candidate by opening the zip; a binary branch that
 * suppresses a remote download owes the caller the same proof.
 *
 * USABLE means openable with at least one entry the reader will admit - exactly
 * the bar the openability check has always set, and deliberately no higher. The
 * two shapes it refuses are a zip with no entries at all and a zip whose every
 * entry is traversal-named; both run the walk to its end without a match. A jar
 * of nothing but directory entries is NOT one of them: `jar --create
 * --no-manifest <empty-directory>` publishes exactly that shape, so refusing it
 * would skip a real local artifact and discard a real downloaded one, and
 * refusing a legitimate artifact is worse than the empty decompile that would
 * follow. It needs no rejection either, because it reaches the caller already
 * described: a jar of nothing but directories holds no `.class` entry, so it
 * carries {@link BINARY_JAR_NO_CLASSES_FLAG} like every other class-free
 * archive, and that observation says everything a refusal would have said.
 *
 * COST: one zip open, and one lazy walk of the central directory - the same
 * walk the openability check always did, now with a predicate that keeps
 * scanning until it meets a `.class` entry. That first `.class` entry settles
 * both questions at once and stops the scan, so a jar that stores its classes
 * early reads a handful of entries. Two shapes are walked to the end instead: a
 * jar that genuinely has no classes, and a jar whose only `.class` entry
 * happens to be stored last. The bound is therefore O(entries) worst case, on
 * metadata alone - no entry is opened, read or inflated at any point.
 */
async function inspectJarArchive(jarPath: string): Promise<BinaryJarArchive | undefined> {
  const observation = await rememberedJarInspection(jarArchiveObservations, jarPath, walkJarArchive);
  return observation ? { jarPath, hasClassEntries: observation.hasClassEntries } : undefined;
}

/** What {@link inspectJarArchive} learns from the walk; `undefined` when no entry is admitted. */
interface JarArchiveObservation {
  hasClassEntries: boolean;
}

async function walkJarArchive(jarPath: string): Promise<JarArchiveObservation | undefined> {
  let sawEntry = false;
  let sawClassEntry = false;
  await hasAnyJarEntry(jarPath, (entryPath) => {
    sawEntry = true;
    if (!hasClassFileExtension(entryPath)) {
      return false;
    }
    sawClassEntry = true;
    // Both observations are settled and nothing later can unsettle them, so
    // returning true here is a short-circuit, not a verdict: the boolean
    // `hasAnyJarEntry` answers with is discarded.
    return true;
  });

  return sawEntry ? { hasClassEntries: sawClassEntry } : undefined;
}

/**
 * The same inspection for a CANDIDATE, where an unopenable archive answers "not
 * usable" instead of throwing - the binary-side twin of
 * `candidateHasJavaSources`, and for the same reason: a candidate is one guess
 * among several and the legs behind it are the repair path, so one truncated
 * jar in `~/.m2` must not abort the whole resolve.
 */
async function inspectBinaryJarArchive(jarPath: string): Promise<BinaryJarArchive | undefined> {
  try {
    return await inspectJarArchive(jarPath);
  } catch {
    return undefined;
  }
}

/**
 * The same inspection for the jar the caller NAMED, mirroring `hasJavaSources`
 * on both counts that matter.
 *
 * An absent file answers `undefined` without opening anything, so the branch
 * behaves exactly as it did before this observation existed. An archive that is
 * present but cannot be READ propagates, and that is the point: this runs on
 * the subject jar, one line after `hasJavaSources` deliberately propagated the
 * same failure, and swallowing it here would let an unreadable jar be reported
 * as one with no classes in it - a claim about content, made about an archive
 * whose content was never seen.
 */
async function inspectSubjectJarArchive(jarPath: string): Promise<BinaryJarArchive | undefined> {
  if (!hasExistingJar(jarPath)) {
    return undefined;
  }
  return await inspectJarArchive(jarPath);
}

/**
 * The first candidate that can actually be opened as an archive, in preference
 * order.
 *
 * Preference order is not the same as a pick: choosing the most-preferred
 * candidate and only then proving it lets one corrupt file veto every good one
 * behind it. Each candidate is proved before the next is considered, and the
 * archives are opened lazily, so the usual case still opens exactly one zip.
 */
async function firstReadableJarArchive(
  candidates: string[]
): Promise<BinaryJarArchive | undefined> {
  for (const candidate of candidates) {
    const archive = await inspectBinaryJarArchive(candidate);
    if (archive) {
      return archive;
    }
  }
  return undefined;
}

async function resolveGradleCacheCoordinateCandidate(
  coordinate: string
): Promise<
  { sourceJarPath?: string; binaryJarPath?: string; exactBinaryJarPath?: string } | undefined
> {
  const parsed = parseCoordinate(coordinate);
  const baseDir = resolvePath(
    resolveGradleUserHomePath(),
    "caches",
    "modules-2",
    "files-2.1",
    parsed.groupId,
    parsed.artifactId,
    parsed.version
  );
  const base = `${parsed.artifactId}-${parsed.version}`;
  const classifierSuffix = parsed.classifier ? `-${parsed.classifier}` : "";
  const preferredSourceNames = [
    `${base}${classifierSuffix}-sources.jar`,
    ...(classifierSuffix ? [`${base}-sources.jar`] : [])
  ];
  const exactBinaryName = `${base}${classifierSuffix}.jar`;
  const preferredBinaryNames = [exactBinaryName, ...(classifierSuffix ? [`${base}.jar`] : [])];

  let discoveredFiles: string[] = [];
  try {
    discoveredFiles = await fastGlob.glob("*/*", {
      cwd: baseDir,
      absolute: true,
      onlyFiles: true
    });
  } catch {
    return undefined;
  }

  discoveredFiles = discoveredFiles.filter((entry) => hasExistingJar(entry)).sort((left, right) => left.localeCompare(right));
  const pickFirst = (candidates: string[]): string | undefined => {
    for (const fileName of candidates) {
      const match = discoveredFiles.find((entry) => basename(entry) === fileName);
      if (match) {
        return match;
      }
    }
    return undefined;
  };

  const sourceJarPath = pickFirst(preferredSourceNames);
  const binaryJarPath = pickFirst(preferredBinaryNames);
  if (!sourceJarPath && !binaryJarPath) {
    return undefined;
  }

  return { sourceJarPath, binaryJarPath, exactBinaryJarPath: pickFirst([exactBinaryName]) };
}

function resolveRemoteBinaryCandidate(coordinate: string, repos: string[]): string[] {
  return buildRemoteBinaryUrls(repos, coordinate);
}

export type { MappingVariant } from "./types.js";

function resolvedAtNow(): string {
  return new Date().toISOString();
}

interface CoordinateArtifactSpec {
  coordinate: string;
  /**
   * The id space this resolution belongs to. Independent of `origin`: it only
   * keeps artifacts discovered along different paths from colliding in the
   * artifact id hash.
   */
  idSource: string;
  /**
   * A sha256 of the bytes this cascade resolved. Typed as a digest rather than
   * a bare string so no leg of the cascade can quietly identify a coordinate by
   * anything but the bytes it proved.
   */
  signature: ContentDigestSignature;
  origin: ResolvedSourceArtifact["origin"];
  isDecompiled: boolean;
  sourceJarPath?: string;
  binaryJarPath?: string;
  repoUrl?: string;
  mappingVariant?: MappingVariant;
  /**
   * Observations the cascade made while proving this artifact. Omitted from the
   * result entirely when empty, so an artifact nobody had anything to say about
   * keeps the shape it always had.
   */
  qualityFlags?: string[];
}

/** Shared shape for every artifact the coordinate cascade can return. */
function coordinateArtifact(spec: CoordinateArtifactSpec): ResolvedSourceArtifact {
  return {
    artifactId: composeArtifactId({
      space: "coordinate",
      coordinate: spec.coordinate,
      idSource: spec.idSource,
      signature: spec.signature,
      mappingVariant: spec.mappingVariant
    }),
    artifactSignature: spec.signature.value,
    origin: spec.origin,
    sourceJarPath: spec.sourceJarPath,
    binaryJarPath: spec.binaryJarPath,
    coordinate: spec.coordinate,
    repoUrl: spec.repoUrl,
    isDecompiled: spec.isDecompiled,
    ...(spec.qualityFlags?.length ? { qualityFlags: spec.qualityFlags } : {}),
    resolvedAt: resolvedAtNow()
  };
}

/**
 * The flags a jar about to be decompiled earns from its own shape.
 *
 * Kept as a helper so the three branches that hand a binary to the decompiler -
 * local-binary, remote-binary, and the jar the caller named - cannot drift
 * apart on what an empty decompile is allowed to look like.
 */
function binaryJarQualityFlags(archive: BinaryJarArchive): string[] {
  return archive.hasClassEntries ? [] : [BINARY_JAR_NO_CLASSES_FLAG];
}

export interface ResolveSourceTargetOptions {
  allowDecompile: boolean;
  preferBinaryOnly?: boolean;
  /** The already decompiled artifact being searched by a binary fallback. */
  knownDecompiledArtifactId?: string;
  preferredRepos?: string[];
  /**
   * When set to "mojang-remapped", the artifactId hash gets a dedicated
   * suffix so the mojang-remapped variant of an otherwise binary-only artifact
   * occupies its own cache slot. Defaults to "pass" which preserves the
   * legacy hash for obfuscated and source-backed artifacts.
   */
  mappingVariant?: MappingVariant;
  /**
   * Receives the result of walking the jar a `kind: "jar"` request names, once,
   * when that walk ran. The resolver uses it to recognise a Minecraft runtime jar
   * from its contents without walking the archive a second time.
   */
  onSubjectJarScanned?: (scan: JavaSourceScan) => void;
  /** Replaces {@link minecraftLibraryLookup}, for tests that must not share its state. */
  minecraftLibraryLookup?: OptionalLookup;
  onRepoFailover?: (event: {
    stage: "source" | "binary";
    repoUrl: string;
    statusCode?: number;
    reason: string;
    attempt: number;
    totalAttempts: number;
  }) => void;
}

/**
 * Why one remote repository attempt was abandoned, kept so the terminal error
 * can say something more useful than "unstable".
 *
 * The failover CALLBACK fires only when another repository is left to try, so
 * on the last one the reason was discarded outright - and the terminal
 * ERR_REPO_FETCH_FAILED then blamed "unstable repository responses" for
 * failures that were nothing of the sort. A download refused by the size
 * ceiling is the case that made this untenable: every repository trips it
 * identically, the user is told their repositories are unstable, and
 * `MCP_MAX_DOWNLOAD_BYTES` - the one thing that would fix it - is never
 * mentioned anywhere in the response.
 */
interface RepoAttemptFailure {
  stage: "source" | "binary";
  repoUrl: string;
  statusCode?: number;
  reason: string;
  /**
   * The failing error's own code, when it carried one (e.g. ERR_LIMIT_EXCEEDED).
   * Republished on the terminal error as the top-level `repoFailureCode`, which
   * is what actually reaches a caller - see `terminalDetails`.
   */
  code?: string;
  /**
   * The failing error's own recovery hint, lifted to the terminal error's
   * top-level `details.nextAction` where `toHints` will actually surface it.
   */
  nextAction?: string;
}

/**
 * Errno codes that say a download cache entry is THERE and cannot be read.
 *
 * Exactly the family `describeFileIfPresent` refuses to launder into a cache
 * miss: the entry exists, so re-transferring over it every time would hide the
 * one problem the user can actually fix. The not-found family (ENOENT,
 * ENOTDIR) is a miss and never arrives here as a throw.
 */
const UNREADABLE_CACHE_ENTRY_ERRNOS = new Set(["EACCES", "EISDIR", "EPERM", "EIO"]);

/**
 * Read an error thrown out of the download layer into a failover record.
 * `AppError` details are the only structured source available here; anything
 * else contributes its message alone - except the one unstructured throw that
 * has a repair, below.
 *
 * `cacheEntryPath` is the url-keyed slot this attempt was reading, which is the
 * file a caller would have to remove. The error rarely carries it: a directory
 * read failure surfaces from the stream with `code` and `syscall` set and no
 * `path` at all, so the slot has to be supplied by the caller.
 */
function describeThrownRepoFailure(
  stage: "source" | "binary",
  repoUrl: string,
  caughtError: unknown,
  cacheEntryPath: string
): RepoAttemptFailure {
  const failure: RepoAttemptFailure = {
    stage,
    repoUrl,
    reason: caughtError instanceof Error ? caughtError.message : "download-error"
  };
  if (isAppError(caughtError)) {
    failure.code = caughtError.code;
    const nextAction = caughtError.details?.nextAction;
    if (typeof nextAction === "string" && nextAction.trim()) {
      failure.nextAction = nextAction.trim();
    }
    return failure;
  }

  // An unreadable cache entry is not instability, and the terminal
  // ERR_REPO_FETCH_FAILED says "unstable repository responses" - a dead end for
  // a user whose repositories are fine and whose cache directory holds one
  // unreadable file. `nextAction` is the only channel from here to a caller's
  // hints, so the path and the errno travel on it.
  const errno = (caughtError as NodeJS.ErrnoException | undefined)?.code;
  if (typeof errno === "string" && UNREADABLE_CACHE_ENTRY_ERRNOS.has(errno)) {
    const unreadablePath = (caughtError as NodeJS.ErrnoException).path ?? cacheEntryPath;
    failure.nextAction =
      `The download cache entry "${unreadablePath}" is present but could not be read (${errno}). `
      + "Remove or repair that path - deleting it makes the next call re-download the artifact - "
      + "and check that the cache directory is readable and writable by this process.";
  }
  return failure;
}

/**
 * Whether Mojang's repository answers, as far as this process knows. A call
 * that can go on without it waits at most five seconds, and one that cannot
 * starts no retry after that time.
 */
export const minecraftLibraryLookup = new OptionalLookup(5_000);

/** What Mojang's repository, or the download cache in its place, told about one jar of a library. */
type LibraryJarOutcome =
  | { kind: "found"; url: string; jarPath: string; contentSha256: string; archive?: BinaryJarArchive }
  | { kind: "absent" }
  /** The repository gave no usable answer; `problem` says so, with the repository as its subject. */
  | { kind: "unavailable"; failure: RepoAttemptFailure; problem: string }
  /** The failure lies on this side, such as a size limit or a cache file that cannot be read. */
  | { kind: "failed"; failure: RepoAttemptFailure };

/**
 * The first of `urls` that holds a usable jar: a readable archive, and for
 * sources one with Java sources in it. Undefined when `download` returns
 * nothing for a url that decides the outcome.
 */
async function findLibraryJar(
  stage: "source" | "binary",
  urls: string[],
  cacheDir: string,
  download: (url: string, destinationPath: string) => Promise<CachedDownloadResult | undefined>
): Promise<LibraryJarOutcome | undefined> {
  for (const url of urls) {
    const destinationPath = defaultDownloadPath(cacheDir, url);
    let result: CachedDownloadResult | undefined;
    try {
      result = await download(url, destinationPath);
    } catch (caughtError) {
      const failure = describeThrownRepoFailure(stage, url, caughtError, destinationPath);
      if (failure.code !== ERROR_CODES.REPO_FETCH_FAILED) return { kind: "failed", failure };
      // Of the transfer failures, only a timeout names a setting to raise.
      const problem = failure.nextAction ? "did not deliver the file in time" : "could not be reached";
      return { kind: "unavailable", failure, problem };
    }
    if (result === undefined) return undefined;

    const { statusCode } = result;
    if (result.ok) {
      const { path: jarPath, contentSha256 } = result;
      if (stage === "binary") {
        const archive = await inspectBinaryJarArchive(jarPath);
        if (archive) return { kind: "found", url, jarPath, contentSha256, archive };
      } else {
        const hasSources = await hasJavaSources(jarPath).catch(() => undefined);
        if (hasSources) return { kind: "found", url, jarPath, contentSha256 };
        if (hasSources === false) continue;
      }
      // Kept in the cache, these bytes would answer every later call for this immutable url.
      discardCachedDownload(jarPath, { url, contentSha256 });
    } else if (statusCode === 404 || statusCode === 410) {
      continue;
    }
    const isStatusFailure = !result.ok && statusCode !== 200;
    return {
      kind: "unavailable",
      failure: {
        stage,
        repoUrl: url,
        statusCode,
        reason: isStatusFailure ? "download-failed" : "downloaded-not-an-archive"
      },
      problem: isStatusFailure ? `answered with HTTP status ${statusCode}` : "sent a file that is not a readable JAR"
    };
  }
  return { kind: "absent" };
}

function libraryJarUrls(stage: "source" | "binary", coordinate: string, repoUrl: string): string[] {
  return (stage === "source" ? buildRemoteSourceUrls : buildRemoteBinaryUrls)([repoUrl], coordinate);
}

/** What the download cache knows about one jar of a library. Sends no request; undefined when only the repository can tell. */
async function recallLibraryJar(
  stage: "source" | "binary",
  coordinate: string,
  repoUrl: string,
  cacheDir: string
): Promise<LibraryJarOutcome | undefined> {
  return await findLibraryJar(stage, libraryJarUrls(stage, coordinate, repoUrl), cacheDir, (url, destinationPath) =>
    recallImmutableDownload(url, destinationPath, stage === "source" ? "sources" : "binary")
  );
}

/**
 * Looks one jar of a library up in Mojang's repository. What the download
 * cache knows is used first; `need` is asked only when that is not enough.
 *
 * - `"optional"`: the call has another jar to read, so it waits a limited time
 *   and not at all while the repository is known to fail.
 * - `"essential"`: the call fails without the jar, so the repository is always asked.
 */
async function lookUpLibraryJar(
  stage: "source" | "binary",
  coordinate: string,
  repoUrl: string,
  config: Config,
  lookup: OptionalLookup,
  need: () => Promise<"optional" | "essential">
): Promise<LibraryJarOutcome> {
  const known = await recallLibraryJar(stage, coordinate, repoUrl, config.cacheDir);
  if (known !== undefined) return known;
  const needed = await need();

  const urls = libraryJarUrls(stage, coordinate, repoUrl);
  const startedAt = performance.now();
  const attempt = async (): Promise<LookupAttempt<LibraryJarOutcome>> => {
    // A download always has a result, and so has the search over downloads.
    const value = (await findLibraryJar(stage, urls, config.cacheDir, (url, destinationPath) =>
      resolveCachedDownload(url, destinationPath, {
        freshness: "immutable",
        artifactKind: stage === "source" ? "sources" : "binary",
        retries: config.fetchRetries,
        timeoutMs: config.fetchTimeoutMs,
        timeoutSetting: "MCP_FETCH_TIMEOUT_MS",
        ...(needed === "essential"
          ? { limitWholeAttempt: true, retryWindowMs: lookup.waitMs - (performance.now() - startedAt) }
          : {})
      })
    ))!;
    return { value, answered: value.kind === "failed" ? undefined : value.kind !== "unavailable" };
  };
  if (needed === "essential") {
    const { value, answered } = await attempt();
    lookup.record(answered);
    return value;
  }
  return (await lookup.ask(coordinate, config.fetchTimeoutMs, attempt)) ?? {
    kind: "unavailable",
    failure: { stage, repoUrl: urls[0]!, reason: "no-answer" },
    problem: "is currently unavailable"
  };
}

export async function resolveSourceTarget(
  input: SourceTargetInput,
  options: ResolveSourceTargetOptions,
  explicitConfig: Config
): Promise<ResolvedSourceArtifact> {
  const repos = options.preferredRepos?.length ? options.preferredRepos : explicitConfig.sourceRepos;
  let sawRemoteRepoFailure = false;
  let keptRepoFailure: RepoAttemptFailure | undefined;

  /**
   * Record one repository attempt's failure, keeping the one the caller can act
   * on.
   *
   * RULE: the FIRST failure carrying a `nextAction` wins and is never
   * overwritten; with none, the MOST RECENT failure is kept.
   *
   * A `nextAction` carries a repair the user can make: a setting to raise (the
   * download size ceiling, or a download timeout governed by
   * `MCP_FETCH_TIMEOUT_MS`) or an unreadable cache path to remove, which
   * `describeThrownRepoFailure` supplies. Every ordinary repository outcome (a
   * 404, a 503, a body that is not an archive) carries none, so keeping only
   * the most recent failure would let a later 404 on the binary leg replace the
   * one failure with a repair in it, and the terminal error would say only
   * "unstable". FIRST rather than last among the actionable ones because the
   * earliest is the failure on the artifact the caller asked for: the source
   * leg here runs before the binary one, and the later stages are consequences
   * of the first refusal. Actionable failures seldom compete - one
   * misconfigured ceiling trips every repository identically, and a timeout
   * names the same setting and limit wherever it fires - and when a timeout on
   * one repository and a size refusal on another do, the earlier one is quoted.
   */
  const recordRepoFailure = (failure: RepoAttemptFailure): void => {
    if (keptRepoFailure?.nextAction) {
      return;
    }
    keptRepoFailure = failure;
  };

  /**
   * Details for a terminal resolution error, carrying the kept repository
   * failure when there was one.
   *
   * Two fields are hoisted OUT of `lastRepoFailure` and onto the top level,
   * because that object is internal: `ProblemDetails` has no `details`
   * passthrough, and the public envelope serialises only selected fields, so
   * anything nested here never leaves the process.
   *  - `nextAction` is the one channel from a throw site to a caller's `hints`
   *    (`toHints` reads this key and nothing else).
   *  - `repoFailureCode` names the underlying cause as a primitive, so it can
   *    pass the primitive-only `context` allowlist and give a machine-readable
   *    counterpart to the human-readable hint.
   * `lastRepoFailure` itself stays for server-side logs and tests.
   */
  const terminalDetails = (coordinateValue: string): Record<string, unknown> => {
    if (!keptRepoFailure) {
      return { coordinate: coordinateValue };
    }
    const { nextAction, ...failure } = keptRepoFailure;
    return {
      coordinate: coordinateValue,
      lastRepoFailure: failure,
      ...(failure.code ? { repoFailureCode: failure.code } : {}),
      ...(nextAction ? { nextAction } : {})
    };
  };

  if (input.kind === "jar") {
    const resolvedJarPath = normalizeJarPath(input.value);
    const exactSourceJarPath = resolveExactJarSourceCandidate(resolvedJarPath);
    const adjacentSourceCandidates = await listAdjacentJarSourceCandidates(resolvedJarPath);
    const maybeAdjacentSourceCandidates =
      adjacentSourceCandidates.length > 0 ? adjacentSourceCandidates : undefined;
    const preferBinaryOnly = options.preferBinaryOnly ?? false;
    const decompileIdentityOptions = {
      signatureQualifier: DECOMPILE_SIGNATURE_QUALIFIER,
      mappingVariant: options.mappingVariant
    };
    // The decompile route already proved that the subject had no Java sources.
    // Verify that the same bytes are still at this path before skipping the scan.
    const knownDecompile =
      options.knownDecompiledArtifactId !== undefined &&
      preferBinaryOnly &&
      options.allowDecompile &&
      !options.onSubjectJarScanned &&
      (await jarArtifactIdentity(resolvedJarPath, decompileIdentityOptions)).artifactId === options.knownDecompiledArtifactId;

    const subjectScan = knownDecompile ? undefined : await scanSubjectJarForJavaSources(resolvedJarPath);
    if (subjectScan) options.onSubjectJarScanned?.(subjectScan);
    if (subjectScan?.hasJavaSources) {
      const siblingBinaryJarPath = resolveSiblingBinaryJarCandidate(resolvedJarPath);
      const binaryJarPath =
        siblingBinaryJarPath ??
        (basename(resolvedJarPath).endsWith("-sources.jar") ? undefined : resolvedJarPath);
      const identity = await jarArtifactIdentity(resolvedJarPath);
      return {
        artifactId: identity.artifactId,
        artifactSignature: identity.signature,
        origin: "local-jar",
        binaryJarPath,
        sourceJarPath: resolvedJarPath,
        adjacentSourceCandidates: maybeAdjacentSourceCandidates,
        isDecompiled: false,
        resolvedAt: resolvedAtNow()
      };
    }

    if (!preferBinaryOnly && await candidateHasJavaSources(exactSourceJarPath)) {
      const identity = await jarArtifactIdentity(exactSourceJarPath);
      return {
        artifactId: identity.artifactId,
        artifactSignature: identity.signature,
        origin: "local-jar",
        binaryJarPath: resolvedJarPath,
        sourceJarPath: exactSourceJarPath,
        adjacentSourceCandidates: maybeAdjacentSourceCandidates,
        isDecompiled: false,
        resolvedAt: resolvedAtNow()
      };
    }

    if (!options.allowDecompile) {
      throw createError({
        code: ERROR_CODES.SOURCE_NOT_FOUND,
        message: `No source jar was found for "${input.value}" and decompile is disabled.`,
        details: {
          jarPath: resolvedJarPath,
          adjacentSourceCandidates: maybeAdjacentSourceCandidates
        }
      });
    }

    // The same observation the coordinate cascade makes about the binary it
    // picked, made here about the binary the caller named. This branch is the
    // one `target.kind="version"` is rewritten into, so it covers version
    // targets too, and reaching it means no sources were found and this jar is
    // about to be handed to the decompiler - exactly when "there is nothing in
    // it to decompile" is worth saying. It is the first look INSIDE this
    // archive for class content: the branch above proved only that the jar has
    // no `.java` entries.
    const subjectArchive = await inspectSubjectJarArchive(resolvedJarPath);
    const subjectQualityFlags = subjectArchive ? binaryJarQualityFlags(subjectArchive) : [];
    const identity = await jarArtifactIdentity(resolvedJarPath, decompileIdentityOptions);
    if (knownDecompile && identity.artifactId !== options.knownDecompiledArtifactId) {
      // The jar changed during inspection. Recheck the new subject for Java sources.
      return resolveSourceTarget(input, { ...options, knownDecompiledArtifactId: undefined }, explicitConfig);
    }
    return {
      artifactId: identity.artifactId,
      artifactSignature: identity.signature,
      origin: "decompiled",
      binaryJarPath: resolvedJarPath,
      adjacentSourceCandidates: maybeAdjacentSourceCandidates,
      isDecompiled: true,
      ...(subjectQualityFlags.length ? { qualityFlags: subjectQualityFlags } : {}),
      resolvedAt: resolvedAtNow()
    };
  }

  if (input.kind !== "coordinate") {
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: `Unsupported input kind "${input.kind}".`,
      details: { input }
    });
  }

  const coordinate = normalizedCoordinateValue(input.value);
  // Maven republishes -SNAPSHOT coordinates under the same name, so their cached
  // downloads have to be confirmed with the repository; every other version is
  // immutable and is served straight from the download cache. Decided once so
  // the sources leg and the binary leg cannot disagree.
  const downloadFreshness: CacheFreshness = isMutableMavenCoordinate(coordinate)
    ? "revalidate"
    : "immutable";
  const isTransientFailure = (statusCode?: number): boolean =>
    statusCode === undefined || statusCode >= 500 || statusCode === 429;

  const localM2Binary = resolveLocalCoordinateBinaryCandidates(explicitConfig.localM2Path, coordinate);

  /**
   * The Gradle module cache's entry for this coordinate, globbed at most once.
   *
   * Memoized because the ~/.m2 sources leg below may now need the Gradle binary
   * companion before the Gradle sources leg runs, and neither may pay for the
   * other's glob a second time. Still lazy: a ~/.m2 sources jar with a readable
   * ~/.m2 companion beside it answers without the glob ever running.
   */
  let gradleCacheCandidateLookup:
    | Promise<{ sourceJarPath?: string; binaryJarPath?: string; exactBinaryJarPath?: string } | undefined>
    | undefined;
  const gradleCacheCoordinateCandidate = (): Promise<
    { sourceJarPath?: string; binaryJarPath?: string; exactBinaryJarPath?: string } | undefined
  > => {
    gradleCacheCandidateLookup ??= resolveGradleCacheCoordinateCandidate(coordinate);
    return gradleCacheCandidateLookup;
  };

  /**
   * The binary companion to hang beside a sources jar found on local disk.
   *
   * Both local sources legs used to take the first companion that EXISTED in
   * their own store, which is the failure `firstReadableJarArchive` was written
   * to prevent everywhere else in this cascade: an interrupted copy in one cache
   * shadows a perfectly good jar in the other, and the truncated path is what
   * gets persisted onto the artifact row. Proved candidates only, in preference
   * order, the sources jar's own store first - and the archive that wins is
   * returned rather than its path, so the caller can report what is inside it.
   */
  const readableLocalCompanion = async (
    preferred: string[],
    alternates: () => Promise<string[]>
  ): Promise<BinaryJarArchive | undefined> => {
    const fromPreferredStore = await firstReadableJarArchive(preferred);
    if (fromPreferredStore) {
      return fromPreferredStore;
    }
    return await firstReadableJarArchive(await alternates());
  };

  const gradleCacheBinaryCandidate = async (): Promise<string[]> => {
    const binaryJarPath = (await gradleCacheCoordinateCandidate())?.binaryJarPath;
    return binaryJarPath ? [binaryJarPath] : [];
  };

  for (const candidate of resolveLocalCoordinateCandidates(explicitConfig.localM2Path, coordinate)) {
    if (await candidateHasJavaSources(candidate)) {
      const signature = await contentSignature(candidate);
      const companion = await readableLocalCompanion(
        localM2Binary.companions,
        gradleCacheBinaryCandidate
      );
      return coordinateArtifact({
        coordinate,
        idSource: "local-m2",
        signature,
        origin: "local-m2",
        sourceJarPath: candidate,
        binaryJarPath: companion?.jarPath,
        isDecompiled: false,
        // The same observation every other leg that hands back a binary makes:
        // a companion with nothing in it to decompile says so up front instead
        // of surfacing as an unexplained empty result later.
        qualityFlags: companion ? binaryJarQualityFlags(companion) : []
      });
    }
  }

  const gradleCacheCandidate = await gradleCacheCoordinateCandidate();
  if (
    gradleCacheCandidate?.sourceJarPath &&
    (await candidateHasJavaSources(gradleCacheCandidate.sourceJarPath))
  ) {
    const signature = await contentSignature(gradleCacheCandidate.sourceJarPath);
    const companion = await readableLocalCompanion(
      gradleCacheCandidate.binaryJarPath ? [gradleCacheCandidate.binaryJarPath] : [],
      async () => localM2Binary.companions
    );
    return coordinateArtifact({
      coordinate,
      idSource: "local-m2",
      signature,
      origin: "local-m2",
      sourceJarPath: gradleCacheCandidate.sourceJarPath,
      binaryJarPath: companion?.jarPath,
      isDecompiled: false,
      qualityFlags: companion ? binaryJarQualityFlags(companion) : []
    });
  }

  // Both local branches above are gated on SOURCES: a module that ships a binary jar
  // locally but publishes no sources jar falls through them, and the binary jar they
  // already discovered would be dropped even though it is still perfectly usable. Keep
  // it here so the artifact that is ultimately returned still carries a binaryJarPath
  // for binary-only consumers (get-class-members and friends).
  //
  // Existence alone is not proof: an interrupted local copy would otherwise get
  // to veto a perfectly good companion in the other cache, exactly the failure
  // `firstReadableJarArchive` exists to prevent elsewhere in this cascade. Kept
  // as a candidate list rather than resolved here, so the readable one is only
  // picked - lazily, at the one site that attaches it - once a remote sources
  // jar has actually been found and this is known to be needed.
  const localBinaryJarCandidates = [
    ...new Set(
      [...localM2Binary.companions, gradleCacheCandidate?.binaryJarPath].filter(
        (candidate): candidate is string => candidate !== undefined
      )
    )
  ];

  // The companion above may be the classifier-less jar, which is a different
  // artifact than a classified coordinate asks for. That substitution is fine
  // for a jar that merely rides along beside a sources jar, and wrong for one
  // returned as the resolution itself, so the decompile branch below considers
  // only jars whose name spells the coordinate out in full.
  //
  // A list rather than a single pick: ~/.m2 is preferred over the Gradle cache,
  // but preferring it must not mean an interrupted copy sitting there gets to
  // veto a perfectly good jar behind it - forcing a needless download, or an
  // outright failure when offline.
  const localDecompilableBinaryCandidates = [
    ...new Set(
      [localM2Binary.exact, gradleCacheCandidate?.exactBinaryJarPath].filter(
        (candidate): candidate is string => candidate !== undefined
      )
    )
  ];

  let localDecompilableBinaryCheck: Promise<BinaryJarArchive | undefined> | undefined;
  const readableLocalBinary = (): Promise<BinaryJarArchive | undefined> =>
    (localDecompilableBinaryCheck ??= firstReadableJarArchive(localDecompilableBinaryCandidates));

  // Set only for a library that Mojang alone publishes. It is asked apart from
  // `repos`, because a call that works without it must not depend on it.
  const mojangRepo =
    !options.preferredRepos?.length && downloadFreshness === "immutable" && isMojangPublishedLibrary(coordinate)
      ? explicitConfig.minecraftLibraryRepo
      : undefined;
  let mojangUnavailable: Extract<LibraryJarOutcome, { kind: "unavailable" }> | undefined;

  // An earlier call may have downloaded the binary jar from there. It can stand
  // in for the original sources just as a local one can.
  let downloadedBinaryCheck: Promise<LibraryJarOutcome | undefined> | undefined;
  const downloadedMojangBinary = async (): Promise<Extract<LibraryJarOutcome, { kind: "found" }> | undefined> => {
    if (mojangRepo === undefined) return undefined;
    const known = await (downloadedBinaryCheck ??= recallLibraryJar("binary", coordinate, mojangRepo, explicitConfig.cacheDir));
    return known?.kind === "found" ? known : undefined;
  };
  const hasBinaryToRead = async (): Promise<boolean> =>
    ((await readableLocalBinary()) ?? (await downloadedMojangBinary())) !== undefined;

  const askMojang = async (
    stage: "source" | "binary",
    need: () => Promise<"optional" | "essential">
  ): Promise<LibraryJarOutcome | undefined> => {
    if (mojangRepo === undefined) return undefined;
    const lookup = options.minecraftLibraryLookup ?? minecraftLibraryLookup;
    const outcome = await lookUpLibraryJar(stage, coordinate, mojangRepo, explicitConfig, lookup, need);
    if (outcome.kind !== "unavailable" && outcome.kind !== "failed") return outcome;
    sawRemoteRepoFailure = true;
    if (outcome.kind === "unavailable") mojangUnavailable ??= outcome;
    else recordRepoFailure(outcome.failure);
    if (repos.length > 0) {
      const { repoUrl, statusCode, reason } = outcome.failure;
      options.onRepoFailover?.({ stage, repoUrl, statusCode, reason, attempt: 1, totalAttempts: repos.length + 1 });
    }
    return outcome;
  };

  /** Tells a caller who gets a decompiled jar only because Mojang's repository failed. */
  const warnWithoutOriginalSources = (): void => {
    if (mojangUnavailable === undefined) return;
    recordCallWarnings([{
      code: "original-sources-unavailable",
      severity: "info",
      message:
        `The original sources of ${coordinate} could not be fetched from Mojang's repository, so its local JAR is used instead. ` +
        "The same target can later return the original sources, under another artifactId and with other line numbers. " +
        "To keep reading the local JAR, target this reply's artifactId."
    }]);
  };

  /** The error of a call that fails while Mojang's repository is unavailable; undefined when it is not. */
  const mojangUnavailableError = async (): Promise<Error | undefined> => {
    if (mojangUnavailable === undefined) return undefined;
    const { failure: { nextAction: timeoutAdvice, ...failure }, problem } = mojangUnavailable;
    const recovery = (await hasBinaryToRead())
      ? "Repeat the call in about a minute to get the original sources, or allow decompilation to read the local JAR."
      : `Repeat the call later.${timeoutAdvice ? ` ${timeoutAdvice}` : ""}`;
    return createError({
      code: ERROR_CODES.REPO_FETCH_FAILED,
      message:
        `No ${options.allowDecompile ? "source or binary" : "source"} jar of "${coordinate}" could be read, ` +
        "because Mojang's repository was unavailable.",
      details: {
        coordinate,
        lastRepoFailure: failure,
        ...(failure.code ? { repoFailureCode: failure.code } : {}),
        nextAction: `Mojang's repository (${mojangRepo}) ${problem}. ${recovery}`
      }
    });
  };

  const mojangSources = await askMojang("source", async () =>
    (await hasBinaryToRead()) ? "optional" : "essential"
  );
  if (mojangSources?.kind === "found") {
    return coordinateArtifact({
      coordinate,
      idSource: "remote-repo",
      signature: contentDigestSignature(mojangSources.contentSha256),
      origin: "remote-repo",
      sourceJarPath: mojangSources.jarPath,
      binaryJarPath: (await firstReadableJarArchive(localBinaryJarCandidates))?.jarPath,
      repoUrl: mojangSources.url,
      isDecompiled: false
    });
  }

  const remoteSourceUrls = buildRemoteSourceUrls(repos, coordinate);
  for (let index = 0; index < remoteSourceUrls.length; index++) {
    const sourceUrl = remoteSourceUrls[index];
    const hasNextAttempt = index < remoteSourceUrls.length - 1;
    // Outside the try: a throw out of the transfer has to be able to name the
    // cache slot it was reading.
    const sourceDestinationPath = defaultDownloadPath(explicitConfig.cacheDir, sourceUrl);
    try {
      const download = await resolveCachedDownload(sourceUrl, sourceDestinationPath, {
        freshness: downloadFreshness,
        artifactKind: "sources",
        persistSourceAbsence: !options.preferredRepos?.length && usesDefaultSourceRepos(explicitConfig),
        retries: explicitConfig.fetchRetries,
        timeoutMs: explicitConfig.fetchTimeoutMs,
        timeoutSetting: "MCP_FETCH_TIMEOUT_MS"
      });

      let sourceJarHasJavaSources: boolean;
      try {
        sourceJarHasJavaSources = download.ok && (await hasJavaSources(download.path));
      } catch {
        // The download reports success, but the bytes are not a readable
        // archive - the same "200 but not really a jar" shape the binary leg
        // guards against below. Evict it now: this url is immutable for every
        // non-SNAPSHOT coordinate, so a future call would otherwise be served
        // the same poison with no request made at all.
        //
        // Named by digest, because the archive check above just opened this
        // file and read its central directory, and the download cache is
        // shared: a concurrent resolve that finished a real jar into the same
        // slot meanwhile owns those bytes, and this verdict does not apply to
        // them.
        if (download.ok) {
          discardCachedDownload(download.path, {
            url: sourceUrl,
            contentSha256: download.contentSha256
          });
        }
        sourceJarHasJavaSources = false;
      }

      if (!download.ok || !sourceJarHasJavaSources) {
        // Transience only decides the error CODE at the end of the cascade: an
        // unstable repository earns ERR_REPO_FETCH_FAILED, while "this
        // repository does not publish it" stays a plain not-found.
        const transient = !download.ok && isTransientFailure(download.statusCode);
        sawRemoteRepoFailure = sawRemoteRepoFailure || transient;
        recordRepoFailure({
          stage: "source",
          repoUrl: sourceUrl,
          statusCode: download.statusCode,
          reason: download.ok ? "downloaded-no-sources" : "download-failed"
        });
        // Moving off this repository is reportable however it happened. A
        // withdrawn artifact reaches here as an ordinary failure now that the
        // downloader refuses to launder a 404 into a stale success, and leaving
        // that silent would hide the one event that explains why the resolved
        // artifact came from somewhere else.
        if (hasNextAttempt) {
          options.onRepoFailover?.({
            stage: "source",
            repoUrl: sourceUrl,
            statusCode: download.statusCode,
            reason: download.ok ? "downloaded-no-sources" : "download-failed",
            attempt: index + 1,
            totalAttempts: remoteSourceUrls.length
          });
        }
        continue;
      }

      // Identity follows the bytes. The HTTP validators that used to form this
      // signature rotate whenever a CDN or repository migration happens, even
      // when the jar is byte-identical.
      const signature = contentDigestSignature(download.contentSha256);
      return coordinateArtifact({
        coordinate,
        idSource: "remote-repo",
        signature,
        origin: "remote-repo",
        sourceJarPath: download.path,
        // Only the path is taken. This jar rides along beside a sources jar
        // that already carries the caller's source, so an observation about its
        // class content would describe something nobody is decompiling.
        binaryJarPath: (await firstReadableJarArchive(localBinaryJarCandidates))?.jarPath,
        repoUrl: sourceUrl,
        isDecompiled: false
      });
    } catch (caughtError) {
      sawRemoteRepoFailure = true;
      const failure = describeThrownRepoFailure("source", sourceUrl, caughtError, sourceDestinationPath);
      recordRepoFailure(failure);
      if (hasNextAttempt) {
        options.onRepoFailover?.({
          stage: "source",
          repoUrl: sourceUrl,
          reason: failure.reason,
          attempt: index + 1,
          totalAttempts: remoteSourceUrls.length
        });
      }
    }
  }

  if (!options.allowDecompile) {
    const mojangError = await mojangUnavailableError();
    if (mojangError) throw mojangError;
    throw createError({
      code: sawRemoteRepoFailure ? ERROR_CODES.REPO_FETCH_FAILED : ERROR_CODES.SOURCE_NOT_FOUND,
      message: sawRemoteRepoFailure
        ? `No source jar was found for "${coordinate}" and repository fetches were unstable.`
        : `No source jar was found for "${coordinate}" and decompile is disabled.`,
      // Callers pass false to keep a session read-only, so the hint says what a
      // decompile would and would not touch. A repair from a repository failure
      // still outranks it.
      details: sawRemoteRepoFailure
        ? terminalDetails(coordinate)
        : {
            nextAction:
              "No sources jar for this artifact was found in the configured repositories, so it is readable only from its decompilation, " +
              "which allowDecompile: false does not start. Decompiling writes only this server's own cache, never the project.",
            ...terminalDetails(coordinate)
          }
    });
  }

  // A module that publishes no sources jar but whose binary jar is already on
  // local disk has nothing left to fetch: ingest decompiles the binary, and the
  // local copy is the same artifact the repository would hand back. Deliberately
  // placed after the allowDecompile guard - returning it earlier would perform
  // the decompile the caller just declined. The dedicated "local-binary" id space
  // keeps it apart from the remote "decompiled" one; no coordinate resolve has
  // ever returned a local binary jar, so nothing needs migrating.
  //
  // The jar has to be a readable archive before it may stand in for the download:
  // a truncated local copy would otherwise be handed to the decompiler on every
  // call with no way out. When none of the candidates is, the remote binary loop
  // below is exactly the repair path, so this falls through to it instead of
  // failing. The zips are not opened before control reaches this point, unless
  // the answer has already decided how long Mojang's repository may delay the call.
  const localDecompilableBinary = await readableLocalBinary();
  if (localDecompilableBinary) {
    warnWithoutOriginalSources();
    const signature = await contentSignature(localDecompilableBinary.jarPath);
    return coordinateArtifact({
      coordinate,
      idSource: "local-binary",
      signature,
      origin: "local-m2",
      binaryJarPath: localDecompilableBinary.jarPath,
      isDecompiled: true,
      mappingVariant: options.mappingVariant ?? "pass",
      qualityFlags: binaryJarQualityFlags(localDecompilableBinary)
    });
  }

  let mojangBinary: LibraryJarOutcome | undefined = await downloadedMojangBinary();
  if (mojangBinary) {
    warnWithoutOriginalSources();
  } else if (!(mojangSources?.kind === "unavailable" && mojangSources.failure.code !== undefined)) {
    // After no response at all to the sources request, this one would only wait again.
    mojangBinary = await askMojang("binary", async () => "essential");
  }
  if (mojangBinary?.kind === "found") {
    return coordinateArtifact({
      coordinate,
      idSource: "decompiled",
      signature: contentDigestSignature(mojangBinary.contentSha256),
      origin: "decompiled",
      binaryJarPath: mojangBinary.jarPath,
      repoUrl: mojangBinary.url,
      isDecompiled: true,
      mappingVariant: options.mappingVariant ?? "pass",
      qualityFlags: mojangBinary.archive ? binaryJarQualityFlags(mojangBinary.archive) : []
    });
  }

  const binaryCandidates = resolveRemoteBinaryCandidate(coordinate, repos);
  for (let index = 0; index < binaryCandidates.length; index++) {
    const binaryUrl = binaryCandidates[index];
    const hasNextAttempt = index < binaryCandidates.length - 1;
    const binaryDestinationPath = defaultDownloadPath(explicitConfig.cacheDir, binaryUrl);
    try {
      const downloaded = await resolveCachedDownload(binaryUrl, binaryDestinationPath, {
        freshness: downloadFreshness,
        artifactKind: "binary",
        retries: explicitConfig.fetchRetries,
        timeoutMs: explicitConfig.fetchTimeoutMs,
        timeoutSetting: "MCP_FETCH_TIMEOUT_MS"
      });

      if (!downloaded.ok) {
        const transient = isTransientFailure(downloaded.statusCode);
        sawRemoteRepoFailure = sawRemoteRepoFailure || transient;
        recordRepoFailure({
          stage: "binary",
          repoUrl: binaryUrl,
          statusCode: downloaded.statusCode,
          reason: "download-failed"
        });
        if (hasNextAttempt) {
          options.onRepoFailover?.({
            stage: "binary",
            repoUrl: binaryUrl,
            statusCode: downloaded.statusCode,
            reason: "download-failed",
            attempt: index + 1,
            totalAttempts: binaryCandidates.length
          });
        }
        continue;
      }

      // A 200 is not proof of a jar. A repository, a mirror, or a proxy in front
      // of one answers a jar request with an HTML error page often enough that
      // accepting any non-empty body writes it into the (immutable) download
      // cache, returns it as the artifact, and blocks failover to a repository
      // that has the real thing - with the failure surfacing much later, inside
      // the decompiler. The sources leg has always proved its download by opening
      // it; this one owes the caller the same proof.
      const downloadedArchive = await inspectBinaryJarArchive(downloaded.path);
      if (!downloadedArchive) {
        // And the body must not survive as a cache entry: this url is immutable
        // for every non-SNAPSHOT coordinate, so the next run would be served the
        // same poison with no request made at all. Named by digest: the check
        // above opens the zip and reads its central directory, and the download
        // cache is shared, so a concurrent resolve can have finished a real jar
        // into this same slot while it ran - bytes this verdict says nothing
        // about.
        discardCachedDownload(downloaded.path, {
          url: binaryUrl,
          contentSha256: downloaded.contentSha256
        });
        recordRepoFailure({
          stage: "binary",
          repoUrl: binaryUrl,
          statusCode: downloaded.statusCode,
          reason: "downloaded-not-an-archive"
        });
        if (hasNextAttempt) {
          options.onRepoFailover?.({
            stage: "binary",
            repoUrl: binaryUrl,
            statusCode: downloaded.statusCode,
            reason: "downloaded-not-an-archive",
            attempt: index + 1,
            totalAttempts: binaryCandidates.length
          });
        }
        continue;
      }

      // A file in the URL-keyed download cache is identified by its bytes, not
      // by a stat signature that a re-download would change for free.
      const signature = contentDigestSignature(downloaded.contentSha256);
      return coordinateArtifact({
        coordinate,
        idSource: "decompiled",
        signature,
        origin: "decompiled",
        binaryJarPath: downloaded.path,
        repoUrl: binaryUrl,
        isDecompiled: true,
        mappingVariant: options.mappingVariant ?? "pass",
        qualityFlags: binaryJarQualityFlags(downloadedArchive)
      });
    } catch (caughtError) {
      sawRemoteRepoFailure = true;
      const failure = describeThrownRepoFailure("binary", binaryUrl, caughtError, binaryDestinationPath);
      recordRepoFailure(failure);
      if (hasNextAttempt) {
        options.onRepoFailover?.({
          stage: "binary",
          repoUrl: binaryUrl,
          reason: failure.reason,
          attempt: index + 1,
          totalAttempts: binaryCandidates.length
        });
      }
    }
  }

  const mojangError = await mojangUnavailableError();
  if (mojangError) throw mojangError;
  throw createError({
    code: sawRemoteRepoFailure ? ERROR_CODES.REPO_FETCH_FAILED : ERROR_CODES.SOURCE_NOT_FOUND,
    message: sawRemoteRepoFailure
      ? `No source or binary artifact was found for "${coordinate}" due to unstable repository responses.`
      : `No source or binary artifact was found for "${coordinate}".`,
    details: { ...terminalDetails(coordinate), ...(!sawRemoteRepoFailure && { reason: "coordinate-artifact-not-found" }) }
  });
}
