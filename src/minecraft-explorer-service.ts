import { realpathSync } from "node:fs";

import { decodeInstructions, type ReadInstructions, type MemberInstruction } from "./class-instructions.js";
import { withJarEntryReader } from "./call-scope.js";
import { createError, ERROR_CODES, isAppError } from "./errors.js";
import { loadConfig } from "./config.js";
import { LruList } from "./lru-list.js";
import { normalizeJarPath, readJarStatStamp } from "./path-resolver.js";
import { artifactIdNamesMinecraftRuntime, firstMinecraftVersionToken } from "./source/artifact-resolver.js";
import { matchesMemberPattern } from "./source/member-pattern.js";
import { normalizePathStyle } from "./source/shared-utils.js";
import type { Config, JarStatStamp } from "./types.js";
import { isUnobfuscatedVersion } from "./version-service.js";

type MappingNamespace = "obfuscated" | "mojang" | "intermediary" | "yarn";

type SignatureAccess = "public" | "all";

export interface ResponseContext {
  minecraftVersion: string;
  mappingType: string;
  mappingNamespace: MappingNamespace;
  /**
   * Cheap per-response staleness stamp derived from the jar's path, mtime and
   * size — NOT a hash of the jar's byte content. Named accordingly so callers
   * do not mistake it for a content identity key.
   */
  jarSignature: string;
  generatedAt: string;
}

interface ParsedClassMember {
  name: string;
  descriptor: string;
  accessFlags: number;
  isSynthetic: boolean;
  annotationDefault?: string;
  annotations?: string[];
}

interface ParsedClassFile {
  accessFlags: number;
  internalName: string;
  superInternalName: string | undefined;
  interfaceInternalNames: string[];
  fields: ParsedClassMember[];
  methods: ParsedClassMember[];
}

export interface SignatureMember {
  ownerFqn: string;
  name: string;
  javaSignature: string;
  jvmDescriptor: string;
  accessFlags: number;
  isSynthetic: boolean;
  /** Rendered default value of an annotation-type member (AnnotationDefault). */
  annotationDefault?: string;
  /** Rendered runtime-visible annotations on the member, e.g. "@java.lang.Deprecated". */
  annotations?: string[];
}

export interface GetSignatureInput {
  fqn: string;
  jarPath: string;
  /** Provenance path for version inference when jarPath is an immutable cache copy. */
  originalJarPath?: string;
  memberPattern?: string;
  access?: SignatureAccess;
  includeSynthetic?: boolean;
  includeInherited?: boolean;
  /** Exclude non-inherited interface statics and report unresolved supertypes to symbol lookup. */
  forSymbolLookup?: boolean;
  /**
   * True when the jar being read is a resolved dependency (Maven/Gradle)
   * artifact rather than a vanilla Minecraft version jar. Dependency jars live
   * under cache paths whose embedded numbers are not Minecraft versions, so the
   * path-derived version heuristic must be skipped for them.
   */
  dependencyOrigin?: boolean;
}

export interface GetSignatureOutput {
  classAccessFlags?: number;
  /** Used by symbol lookup to distinguish missing Minecraft ancestors from external libraries. */
  missingSupertypes?: string[];
  constructors: SignatureMember[];
  methods: SignatureMember[];
  fields: SignatureMember[];
  warnings: string[];
  context: ResponseContext;
}

type CachedSignatureOutput = Omit<GetSignatureOutput, "context">;

const CLASSFILE_MAGIC = 0xcafebabe;
const MAX_INHERITANCE_DEPTH = 64;

const ACC_PUBLIC = 0x0001;
const ACC_PRIVATE = 0x0002;
const ACC_PROTECTED = 0x0004;
const ACC_STATIC = 0x0008;
const ACC_INTERFACE = 0x0200;
const ACC_FINAL = 0x0010;
const ACC_SYNCHRONIZED = 0x0020;
const ACC_VOLATILE = 0x0040;
const ACC_BRIDGE = 0x0040;
const ACC_TRANSIENT = 0x0080;
const ACC_VARARGS = 0x0080;
const ACC_NATIVE = 0x0100;
const ACC_ABSTRACT = 0x0400;
const ACC_STRICT = 0x0800;
const ACC_SYNTHETIC = 0x1000;

function lower(value: string): string {
  return value.toLocaleLowerCase();
}

export function modifierPrefix(flags: number, category: "method" | "field"): string {
  const parts: string[] = [];
  if ((flags & ACC_PUBLIC) !== 0) {
    parts.push("public");
  } else if ((flags & ACC_PROTECTED) !== 0) {
    parts.push("protected");
  } else if ((flags & ACC_PRIVATE) !== 0) {
    parts.push("private");
  }
  if ((flags & ACC_STATIC) !== 0) {
    parts.push("static");
  }
  if ((flags & ACC_FINAL) !== 0) {
    parts.push("final");
  }
  if (category === "method") {
    if ((flags & ACC_ABSTRACT) !== 0) {
      parts.push("abstract");
    }
    if ((flags & ACC_SYNCHRONIZED) !== 0) {
      parts.push("synchronized");
    }
    if ((flags & ACC_NATIVE) !== 0) {
      parts.push("native");
    }
    if ((flags & ACC_STRICT) !== 0) {
      parts.push("strictfp");
    }
    if ((flags & ACC_BRIDGE) !== 0) {
      parts.push("bridge");
    }
    if ((flags & ACC_VARARGS) !== 0) {
      parts.push("varargs");
    }
  } else {
    if ((flags & ACC_VOLATILE) !== 0) {
      parts.push("volatile");
    }
    if ((flags & ACC_TRANSIENT) !== 0) {
      parts.push("transient");
    }
  }
  return parts.join(" ");
}

export function parseFieldType(
  descriptor: string,
  position = 0,
  options: { allowVoid?: boolean; invalidVoidMessage?: string } = {}
): { type: string; next: number } {
  if (position >= descriptor.length) {
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: "Unexpected end of descriptor.",
      details: { descriptor, position }
    });
  }

  const token = descriptor[position]!;
  switch (token) {
    case "B":
      return { type: "byte", next: position + 1 };
    case "C":
      return { type: "char", next: position + 1 };
    case "D":
      return { type: "double", next: position + 1 };
    case "F":
      return { type: "float", next: position + 1 };
    case "I":
      return { type: "int", next: position + 1 };
    case "J":
      return { type: "long", next: position + 1 };
    case "S":
      return { type: "short", next: position + 1 };
    case "Z":
      return { type: "boolean", next: position + 1 };
    case "V":
      if (!options.allowVoid) {
        throw createError({
          code: ERROR_CODES.INVALID_INPUT,
          message: options.invalidVoidMessage ?? `Invalid field descriptor "${descriptor}".`,
          details: { descriptor, position }
        });
      }
      return { type: "void", next: position + 1 };
    case "L": {
      const end = descriptor.indexOf(";", position);
      if (end < 0) {
        throw createError({
          code: ERROR_CODES.INVALID_INPUT,
          message: `Invalid descriptor: ${descriptor}`,
          details: { descriptor, position }
        });
      }
      const type = descriptor.slice(position + 1, end).replace(/\//g, ".");
      return { type, next: end + 1 };
    }
    case "[": {
      const inner = parseFieldType(descriptor, position + 1, options);
      return { type: `${inner.type}[]`, next: inner.next };
    }
    default:
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: `Unsupported descriptor token "${token}" in "${descriptor}".`,
        details: { descriptor, token, position }
      });
  }
}

export function parseMethodDescriptor(descriptor: string): { args: string[]; returnType: string } {
  if (!descriptor.startsWith("(")) {
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: `Invalid method descriptor "${descriptor}".`,
      details: { descriptor }
    });
  }

  const args: string[] = [];
  let cursor = 1;
  while (cursor < descriptor.length && descriptor[cursor] !== ")") {
    const parsed = parseFieldType(descriptor, cursor, {
      allowVoid: false,
      invalidVoidMessage: `Invalid method descriptor "${descriptor}": void is not allowed in this position.`
    });
    args.push(parsed.type);
    cursor = parsed.next;
  }
  if (descriptor[cursor] !== ")") {
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: `Invalid method descriptor "${descriptor}".`,
      details: { descriptor, cursor }
    });
  }

  const parsedReturn = parseFieldType(descriptor, cursor + 1, { allowVoid: true });
  if (parsedReturn.next !== descriptor.length) {
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: `Invalid method descriptor "${descriptor}".`,
      details: { descriptor, cursor: parsedReturn.next }
    });
  }
  const returnType = parsedReturn.type;
  return { args, returnType };
}

export function hasPublicVisibility({ accessFlags: flags }: { accessFlags: number }): boolean {
  return (flags & ACC_PUBLIC) !== 0 || (flags & ACC_PROTECTED) !== 0;
}

function toInternalName(fqn: string): string {
  return fqn.trim().replace(/\./g, "/");
}

/**
 * Store layouts that serve THIRD-PARTY dependency jars: Gradle's dependency cache
 * (`<gradle home>/caches/modules-2/files-2.1/<group>/<name>/<version>/<hash>/<jar>`)
 * and a local Maven repository (`~/.m2/repository/<group as dirs>/...`). Matching
 * the store directory rather than the full layout keeps this working when Gradle
 * bumps its `files-2.x` suffix or the local repository sits somewhere other than
 * `repository/`.
 */
const DEPENDENCY_STORE_PATH_RE = /(?:^|\/)(?:modules-2|\.m2)\//;

/**
 * The configured local Maven repository as a store PREFIX, or undefined when it
 * cannot serve as one.
 *
 * The two literal segments above only recognise a repository that still lives at
 * `~/.m2`. `MCP_LOCAL_M2` moves it anywhere — `/data/maven-repo` is a store this
 * server itself reads from, and unrecognised as one, a plain dependency under it
 * reported its own release number (`26.0.2`) as a Minecraft version.
 *
 * Resolved through realpath because the jar path it is compared against already
 * is (`normalizeJarPath`), so a symlinked root would otherwise never prefix-match.
 * A root that does not exist yet stays usable as a literal path; `/` is refused,
 * since a store root that matches every path is not a store.
 */
function dependencyStoreRootPrefix(localM2Path: string | undefined): string | undefined {
  if (!localM2Path?.trim()) {
    return undefined;
  }
  let resolved = localM2Path.trim();
  try {
    resolved = realpathSync(resolved);
  } catch {
    // Not created yet; the configured path is still what a jar under it carries.
  }
  const normalized = normalizePathStyle(resolved).toLowerCase().replace(/\/+$/, "");
  if (!normalized || normalized === "." || /^[a-z]?:?$/.test(normalized)) {
    return undefined;
  }
  return `${normalized}/`;
}

/**
 * Minecraft's group directory in a dependency store, plus the artifactId directory
 * that always follows it — ANCHORED to the start of the STORE-RELATIVE remainder,
 * with one optional repository-root segment allowed in front of it. That segment is
 * matched by shape rather than by the name `repository`, because a local Maven
 * repository's root is configurable: pinned to the literal default, a repository at
 * `~/.m2/repo` stopped matching and a genuine Minecraft jar under it reported
 * "unknown". One segment is the whole allowance — a group needs at least two
 * (`com/acme/...`) to reach a nested `net/minecraft`, so widening this far cannot
 * re-admit the longer-group misread described below. Both store layouts are covered
 * by the one character class: Gradle's cache writes the group as a single dotted
 * directory (`net.minecraft/<artifactId>/<version>/...`) while a local Maven
 * repository nests it (`net/minecraft/<artifactId>/...`).
 *
 * The anchor is what makes this a GROUP read rather than a substring one. A store
 * puts the group where its layout says, so `net/minecraft` sitting anywhere else
 * is part of a longer group and not Minecraft's: matched loose,
 * `.m2/repository/com/acme/net/minecraft/client/9.9/acme-9.9.jar` — the
 * third-party `com.acme.net.minecraft:client` — was read as the runtime and served
 * its own `9.9` as a Minecraft version.
 *
 * The artifactId is captured because the group is necessary but NOT sufficient to
 * mean Minecraft: Mojang publishes ordinary libraries here too, and
 * `net.minecraft:launchwrapper:1.12` read as the runtime served the library's own
 * release number as a Minecraft version. See `pathNamesMinecraftRuntime`.
 */
const MINECRAFT_GROUP_ARTIFACT_DIR_RE = /^(?:[^/]+\/)?net[./]minecraft\/([^/]+)\//;

/**
 * A jar FILE NAME that NAMES the Minecraft runtime: it starts with `minecraft-`
 * (`minecraft-merged-1.21.10.jar`, `minecraft-1.21.10-sources.jar`), or is the
 * bare word `minecraft`. This is the rule `artifactIdNamesMinecraftRuntime`
 * applies to an artifactId, held against a file name instead — which is the same
 * question, because both store layouts build the file name from the artifactId
 * (`<artifactId>-<version>[-classifier].jar`).
 *
 * Anchored to the START of the name, because a substring read let a third-party
 * artifact borrow it: `com.acme:my-minecraft-client-helper` contains
 * `minecraft-client`, so its store path was read as the runtime and the helper's
 * own `9.9` came back as a Minecraft version. An artifact whose own name STARTS
 * with `minecraft-` is still read as the runtime — that misread remains, because
 * such a name is indistinguishable from `minecraft-merged` by name alone.
 */
const MINECRAFT_RUNTIME_FILE_NAME_RE = /^minecraft(?:-|$)/i;

/**
 * Does a jar path inside a dependency store name the Minecraft runtime?
 *
 * Takes the STORE-RELATIVE remainder, never the whole path. Directories above the
 * store root are the user's own layout — a checkout named `minecraft-client`, a
 * home directory named after a Minecraft server — and say nothing about the jar
 * the store serves; judged whole, such an ancestor vouched for
 * `net.minecraft:launchwrapper` and its `1.12` came back as a Minecraft version.
 *
 * When the group directory sits where the layout puts it, the artifactId that
 * follows decides, through the same `artifactIdNamesMinecraftRuntime` the
 * coordinate route uses, and that decision is final. Otherwise the jar is under
 * some other group, where only a NAME can still make it Minecraft's — and the one
 * name allowed to answer is the FILE's, the single position both store layouts
 * build out of the artifactId. Asked of every segment instead, a GROUP directory
 * could answer for the artifact it merely contains: `com.minecraft-tools:annotations`
 * was read as the runtime and served its own `26.0.2` as a Minecraft version.
 *
 * The narrowing lives here rather than inside `looksLikeMinecraftArtifactPath`
 * because that predicate also weights candidate ranking in version-source
 * discovery; changing it would move rankings that have nothing to do with this.
 */
function pathNamesMinecraftRuntime(storeRelativePath: string): boolean {
  const groupMatch = MINECRAFT_GROUP_ARTIFACT_DIR_RE.exec(storeRelativePath);
  if (groupMatch) {
    return artifactIdNamesMinecraftRuntime(groupMatch[1] ?? "");
  }
  const fileName = storeRelativePath.slice(storeRelativePath.lastIndexOf("/") + 1);
  return MINECRAFT_RUNTIME_FILE_NAME_RE.test(fileName);
}

/**
 * Gradle's per-module directory, which sits between the cache root and the group
 * directory. Its own version number is the cache layout's, never Minecraft's.
 */
const GRADLE_FILES_SEGMENT_RE = /^files-\d+\.\d+\//;

/**
 * Minecraft version a jar path carries, or undefined when the path names none.
 *
 * This is a crude "first version-shaped token" read (release, pre-release/rc, or
 * YYwNNa snapshot id), and it only means anything for a jar
 * stored under a version-numbered directory — which is the vanilla case. A jar
 * served out of a DEPENDENCY store yields either that store's layout constant
 * (Gradle's `.../files-2.1/...` reads as "2.1") or the library's own release
 * number, so no answer from such a path may be believed and the caller is told
 * "unknown" instead of a plausible wrong version.
 *
 * The Minecraft-naming override is load-bearing, not belt-and-braces: Loom stages
 * Minecraft into maven-shaped local stores, and Gradle caches what it resolves from
 * them, so `.../modules-2/files-2.1/net.minecraft/minecraft-merged/...` and
 * `~/.m2/repository/net/minecraft/client/<mc version>/...` are both real vanilla
 * paths sitting inside a dependency store. Excluding those would blank out a
 * genuine Minecraft version, so `pathNamesMinecraftRuntime` wins over the store
 * check — but it reads the artifactId, never Minecraft's group alone, so a library
 * Mojang publishes under that group stays refused.
 *
 * Every judgement about a store path is made on the STORE-RELATIVE remainder, both
 * the naming one and the version read. What lies above the store root is the
 * user's directory layout, and letting it speak made a jar's reported version turn
 * on where the store happened to be checked out.
 *
 * `localM2Path` is the local Maven repository this server is configured to read.
 * It is a dependency store wherever it has been moved to, so it counts alongside
 * the two literal store segments.
 */
function extractVersionFromPath(inputPath: string, localM2Path?: string): string | undefined {
  const normalizedPath = normalizePathStyle(inputPath).toLowerCase();
  const storeRelativePath = dependencyStoreRelativePath(normalizedPath, localM2Path);
  if (storeRelativePath !== undefined) {
    if (!pathNamesMinecraftRuntime(storeRelativePath)) {
      return undefined;
    }
    return firstMinecraftVersionToken(storeRelativePath);
  }
  return firstMinecraftVersionToken(normalizedPath);
}

/**
 * The part of a jar path that lies below a dependency store's root, or undefined
 * when the jar is not inside one.
 *
 * The store's own numbers sit to the LEFT of the artifact's, and a first-match
 * read returns those instead: Gradle writes `.../modules-2/files-2.1/<group>/`, so
 * a Loom-staged merged jar reported the layout constant "2.1" as a Minecraft
 * version. Read past the store root, and past Gradle's `files-N.N` segment when it
 * follows.
 */
function dependencyStoreRelativePath(
  normalizedPath: string,
  localM2Path: string | undefined
): string | undefined {
  const store = DEPENDENCY_STORE_PATH_RE.exec(normalizedPath);
  if (store) {
    return normalizedPath.slice(store.index + store[0].length).replace(GRADLE_FILES_SEGMENT_RE, "");
  }
  const configuredRoot = dependencyStoreRootPrefix(localM2Path);
  if (configuredRoot && normalizedPath.startsWith(configuredRoot)) {
    return normalizedPath.slice(configuredRoot.length).replace(GRADLE_FILES_SEGMENT_RE, "");
  }
  return undefined;
}

// Super classes/interfaces from these packages are never inside a Minecraft
// jar, so failing to resolve them during inherited-member expansion is
// expected, not a signal. Suppression is allowlist-only and per-prefix
// verified: JDK packages by definition, com.mojang.serialization because the
// DataFixerUpper serialization library ships as its own dependency jar
// (checked against 26.x client-only/common and 1.21.10 client jars). A broad
// com.mojang.* entry would be wrong — com.mojang.blaze3d.* IS client-jar
// content and its resolution failures must stay visible.
const KNOWN_ABSENT_PLATFORM_PREFIXES = [
  "java/",
  "javax/",
  "jdk/",
  "sun/",
  "com/mojang/serialization/"
];

class ByteReader {
  private offset = 0;
  private readonly buffer: Buffer;

  constructor(buffer: Buffer) {
    this.buffer = buffer;
  }

  // Mirrors NbtReader's ensure() (src/nbt/java-nbt-codec.ts). Without this,
  // Buffer.subarray silently clips a length past EOF instead of throwing, so
  // a truncated attribute body (declared length intact, trailing bytes
  // missing) reads as a shorter-than-declared Buffer and the offset still
  // advances past the true end - readBytes "succeeds" on corrupted data.
  private ensure(length: number): void {
    if (this.offset + length > this.buffer.length) {
      throw createError({
        code: ERROR_CODES.INTERNAL,
        message: "Unexpected end of class file data. Class file may be corrupted.",
        details: {
          offset: this.offset,
          requiredBytes: length,
          remainingBytes: this.buffer.length - this.offset
        }
      });
    }
  }

  public readU1(): number {
    this.ensure(1);
    const value = this.buffer.readUInt8(this.offset);
    this.offset += 1;
    return value;
  }

  public readU2(): number {
    this.ensure(2);
    const value = this.buffer.readUInt16BE(this.offset);
    this.offset += 2;
    return value;
  }

  public readU4(): number {
    this.ensure(4);
    const value = this.buffer.readUInt32BE(this.offset);
    this.offset += 4;
    return value;
  }

  public readBytes(length: number): Buffer {
    this.ensure(length);
    const slice = this.buffer.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  public skip(length: number): void {
    this.offset += length;
  }
}

type ConstantPoolEntry =
  | { tag: 1; value: string }
  | { tag: 7 | 8 | 16 | 19 | 20; index: number }
  | { tag: 9 | 10 | 11 | 12 | 17 | 18; index1: number; index2: number }
  | { tag: 15; refKind: number; refIndex: number }
  | { tag: 3 | 4 | 5 | 6; numericValue?: number | string };

function readUtf8(cp: Array<ConstantPoolEntry | undefined>, index: number): string {
  const entry = cp[index];
  if (!entry || entry.tag !== 1) {
    throw createError({
      code: ERROR_CODES.CLASS_NOT_FOUND,
      message: `Invalid UTF8 constant pool index ${index}. Class file may be corrupted.`,
      details: { index }
    });
  }
  return entry.value;
}

function readClassName(cp: Array<ConstantPoolEntry | undefined>, index: number): string {
  const entry = cp[index];
  if (!entry || entry.tag !== 7) {
    throw createError({
      code: ERROR_CODES.CLASS_NOT_FOUND,
      message: `Invalid class constant pool index ${index}. Class file may be corrupted.`,
      details: { index }
    });
  }
  return readUtf8(cp, entry.index);
}

function readOptionalClassName(
  cp: Array<ConstantPoolEntry | undefined>,
  index: number
): string | undefined {
  if (index === 0) {
    return undefined;
  }
  return readClassName(cp, index);
}

type ReadAttributesResult = {
  code?: Buffer;
  names: string[];
  annotationDefault?: string;
  annotations?: string[];
};

function descriptorToClassName(descriptor: string): string {
  if (descriptor.startsWith("L") && descriptor.endsWith(";")) {
    return descriptor.slice(1, -1).replace(/\//g, ".");
  }
  return descriptor;
}

function readNumericConstant(cp: Array<ConstantPoolEntry | undefined>, index: number): string {
  const entry = cp[index];
  if (entry && (entry.tag === 3 || entry.tag === 4 || entry.tag === 5 || entry.tag === 6)) {
    return String(entry.numericValue);
  }
  return "<unknown-constant>";
}

// JVMS 4.7.16.1 element_value, rendered as compact Java-ish text. Every
// branch reads exactly its encoded bytes so nested/array values stay aligned.
function readElementValue(
  reader: ByteReader,
  cp: Array<ConstantPoolEntry | undefined>
): string {
  const tag = String.fromCharCode(reader.readU1());
  switch (tag) {
    case "B":
    case "I":
    case "S":
    case "D":
    case "F":
    case "J":
      return readNumericConstant(cp, reader.readU2());
    case "C": {
      const raw = readNumericConstant(cp, reader.readU2());
      const code = Number(raw);
      return Number.isFinite(code) ? `'${String.fromCharCode(code)}'` : raw;
    }
    case "Z": {
      const raw = readNumericConstant(cp, reader.readU2());
      return raw === "1" ? "true" : raw === "0" ? "false" : raw;
    }
    case "s":
      return JSON.stringify(readUtf8(cp, reader.readU2()));
    case "e": {
      const typeDescriptor = readUtf8(cp, reader.readU2());
      const constantName = readUtf8(cp, reader.readU2());
      return `${descriptorToClassName(typeDescriptor)}.${constantName}`;
    }
    case "c":
      return `${descriptorToClassName(readUtf8(cp, reader.readU2()))}.class`;
    case "@":
      return readAnnotationText(reader, cp);
    case "[": {
      const count = reader.readU2();
      const parts: string[] = [];
      for (let index = 0; index < count; index += 1) {
        parts.push(readElementValue(reader, cp));
      }
      return `{${parts.join(", ")}}`;
    }
    default:
      return "<unsupported-element-value>";
  }
}

function readAnnotationText(
  reader: ByteReader,
  cp: Array<ConstantPoolEntry | undefined>
): string {
  const typeDescriptor = readUtf8(cp, reader.readU2());
  const pairCount = reader.readU2();
  const pairs: string[] = [];
  for (let index = 0; index < pairCount; index += 1) {
    const name = readUtf8(cp, reader.readU2());
    pairs.push(`${name} = ${readElementValue(reader, cp)}`);
  }
  return `@${descriptorToClassName(typeDescriptor)}${pairs.length > 0 ? `(${pairs.join(", ")})` : ""}`;
}

function readAttributes(
  reader: ByteReader,
  cp: Array<ConstantPoolEntry | undefined>,
  count: number
): ReadAttributesResult {
  const names: string[] = [];
  let code: Buffer | undefined;
  let annotationDefault: string | undefined;
  let annotations: string[] | undefined;
  for (let index = 0; index < count; index += 1) {
    const nameIndex = reader.readU2();
    const length = reader.readU4();
    const attributeName = readUtf8(cp, nameIndex);
    names.push(attributeName);
    const body = reader.readBytes(length);
    // Malformed attribute bodies must never fail the whole class parse; the
    // rendered value is best-effort metadata, not a structural field.
    if (attributeName === "Code") {
      code = body;
    } else if (attributeName === "AnnotationDefault") {
      try {
        annotationDefault = readElementValue(new ByteReader(body), cp);
      } catch {
        annotationDefault = undefined;
      }
    } else if (attributeName === "RuntimeVisibleAnnotations") {
      try {
        const bodyReader = new ByteReader(body);
        const annotationCount = bodyReader.readU2();
        const rendered: string[] = [];
        for (let a = 0; a < annotationCount; a += 1) {
          rendered.push(readAnnotationText(bodyReader, cp));
        }
        if (rendered.length > 0) {
          annotations = rendered;
        }
      } catch {
        annotations = undefined;
      }
    }
  }
  return { names, annotationDefault, annotations, code };
}

function parseClassFile(
  buffer: Buffer,
  collect?: (name: string, descriptor: string, body: Buffer, cp: Array<ConstantPoolEntry | undefined>) => void
): ParsedClassFile {
  const reader = new ByteReader(buffer);
  if (reader.readU4() !== CLASSFILE_MAGIC) {
    throw createError({
      code: ERROR_CODES.INTERNAL,
      message: "Invalid class file magic. File is not a valid Java class."
    });
  }

  reader.readU2();
  reader.readU2();
  const cpCount = reader.readU2();
  const cp: Array<ConstantPoolEntry | undefined> = new Array(cpCount).fill(undefined);

  for (let index = 1; index < cpCount; index += 1) {
    const tag = reader.readU1();
    switch (tag) {
      case 1: {
        const length = reader.readU2();
        cp[index] = { tag: 1, value: reader.readBytes(length).toString("utf8") };
        break;
      }
      case 3: {
        const bytes = reader.readBytes(4);
        cp[index] = { tag, numericValue: bytes.readInt32BE(0) };
        break;
      }
      case 4: {
        const bytes = reader.readBytes(4);
        cp[index] = { tag, numericValue: bytes.readFloatBE(0) };
        break;
      }
      case 5: {
        const bytes = reader.readBytes(8);
        cp[index] = { tag, numericValue: bytes.readBigInt64BE(0).toString() };
        index += 1;
        break;
      }
      case 6: {
        const bytes = reader.readBytes(8);
        cp[index] = { tag, numericValue: bytes.readDoubleBE(0) };
        index += 1;
        break;
      }
      case 7:
      case 8:
      case 16:
      case 19:
      case 20:
        cp[index] = { tag, index: reader.readU2() };
        break;
      case 9:
      case 10:
      case 11:
      case 12:
      case 17:
      case 18:
        cp[index] = { tag, index1: reader.readU2(), index2: reader.readU2() };
        break;
      case 15:
        cp[index] = { tag, refKind: reader.readU1(), refIndex: reader.readU2() };
        break;
      default:
        throw createError({
          code: ERROR_CODES.INTERNAL,
          message: `Unsupported constant pool tag ${tag}. Class file may be corrupted.`,
          details: { tag, index }
        });
    }
  }

  const accessFlags = reader.readU2();
  const thisClassIndex = reader.readU2();
  const superClassIndex = reader.readU2();

  const interfacesCount = reader.readU2();
  const interfaceInternalNames: string[] = [];
  for (let index = 0; index < interfacesCount; index += 1) {
    interfaceInternalNames.push(readClassName(cp, reader.readU2()));
  }

  const readMembers = (methods: boolean): ParsedClassMember[] => {
    const count = reader.readU2();
    const members: ParsedClassMember[] = [];
    for (let index = 0; index < count; index += 1) {
      const accessFlags = reader.readU2();
      const nameIndex = reader.readU2();
      const descriptorIndex = reader.readU2();
      const attributesCount = reader.readU2();
      const attributeResult = readAttributes(reader, cp, attributesCount);
      const name = readUtf8(cp, nameIndex);
      const descriptor = readUtf8(cp, descriptorIndex);
      if (methods && attributeResult.code) collect?.(name, descriptor, attributeResult.code, cp);
      members.push({
        name,
        descriptor,
        accessFlags,
        isSynthetic:
          (accessFlags & ACC_SYNTHETIC) !== 0 ||
          attributeResult.names.some((attributeName) => attributeName === "Synthetic"),
        ...(attributeResult.annotationDefault !== undefined
          ? { annotationDefault: attributeResult.annotationDefault }
          : {}),
        ...(attributeResult.annotations ? { annotations: attributeResult.annotations } : {})
      });
    }
    return members;
  };

  const fields = readMembers(false);
  const methods = readMembers(true);

  const attributesCount = reader.readU2();
  readAttributes(reader, cp, attributesCount);

  return {
    accessFlags,
    internalName: readClassName(cp, thisClassIndex),
    superInternalName: readOptionalClassName(cp, superClassIndex),
    interfaceInternalNames,
    fields,
    methods
  };
}

export function readClassInstructions(bytes: Buffer): ReadInstructions {
  const bodies = new Map<string, Buffer>();
  let pool: Array<ConstantPoolEntry | undefined>;
  parseClassFile(bytes, (name, descriptor, body, cp) => {
    bodies.set(name + descriptor, body);
    pool = cp;
  });
  const decoded = new Map<string, MemberInstruction[] | undefined>();
  return (name, descriptor) => {
    const key = name + descriptor;
    const body = bodies.get(key);
    if (!body) return;
    if (!decoded.has(key)) {
      decoded.set(key, decodeInstructions(body, (index, opcode) => {
        const ref = pool[index];
        if (!ref || (ref.tag !== 9 && ref.tag !== 10 && ref.tag !== 11)) return;
        if ((opcode <= 0xb5) !== (ref.tag === 9) || (opcode === 0xb9 && ref.tag !== 11) ||
            (opcode === 0xb6 && ref.tag !== 10)) return;
        const pair = pool[ref.index2];
        if (pair?.tag !== 12) return;
        return {
          kind: ref.tag === 9 ? "field" : "method",
          ...(ref.tag === 9 ? { opcode } : {}),
          owner: readClassName(pool, ref.index1),
          name: readUtf8(pool, pair.index1),
          descriptor: readUtf8(pool, pair.index2)
        };
      }));
    }
    return decoded.get(key);
  };
}

export class MinecraftExplorerService {
  private readonly config: Config;
  private readonly signatureCache = new LruList<CachedSignatureOutput>();
  private readonly maxSignatureCacheEntries: number;

  constructor(explicitConfig?: Config) {
    this.config = explicitConfig ?? loadConfig();
    this.maxSignatureCacheEntries = Math.max(1, this.config.maxSignatureCache ?? 2_000);
  }

  public async getInstructionReader(jarPath: string, fqn: string): Promise<ReadInstructions> {
    const path = this.normalizeJarPathOrThrow(jarPath);
    return withJarEntryReader(path, readJarStatStamp(path).cacheIdentity, async reader =>
      readClassInstructions(await reader.getEntryBuffer(`${toInternalName(fqn)}.class`)));
  }

  public async getSignature(input: GetSignatureInput): Promise<GetSignatureOutput> {
    const jarPath = this.normalizeJarPathOrThrow(input.jarPath);
    const fqn = input.fqn.trim();
    if (!fqn) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: "fqn must be a non-empty string."
      });
    }

    const access = input.access ?? "public";
    const includeSynthetic = input.includeSynthetic ?? false;
    const includeInherited = input.includeInherited ?? false;
    const memberPattern = input.memberPattern ? lower(input.memberPattern) : undefined;
    const jarStat = readJarStatStamp(jarPath);
    const cacheKey = [
      jarPath,
      jarStat.cacheIdentity,
      fqn,
      access,
      includeSynthetic ? "1" : "0",
      includeInherited ? "1" : "0",
      input.forSymbolLookup ? "1" : "0",
      memberPattern ?? ""
    ].join("|");
    const cached = this.signatureCache.touch(cacheKey);
    if (cached) {
      return {
        ...cached,
        context: this.contextForJar(input.originalJarPath ?? jarPath, jarStat, input.dependencyOrigin)
      };
    }

    const classEntryPath = `${toInternalName(fqn)}.class`;
    // Every hierarchy class is read through one reader. Inside a catalog call
    // the reader is shared with the call's other reads of this jar and the
    // call closes it; otherwise it is opened for this read and closed after.
    const { parsed, hierarchyClasses, warnings, missingSupertypes } = await withJarEntryReader(
      jarPath,
      jarStat.cacheIdentity,
      async (reader) => {
        let parsed: ParsedClassFile;
        let classBuffer: Buffer;
        // `classEntry` tells a caller whether the jar lacks the class
        // ("absent") or lists it and its bytes could not be read or parsed
        // ("unreadable"): only the first proves the class does not exist.
        try {
          classBuffer = await reader.getEntryBuffer(classEntryPath);
        } catch (error) {
          const absent = isAppError(error) && error.code === ERROR_CODES.SOURCE_NOT_FOUND;
          throw createError({
            code: ERROR_CODES.CLASS_NOT_FOUND,
            message: `Class "${fqn}" was not found in "${jarPath}".`,
            details: { fqn, jarPath, classEntryPath, classEntry: absent ? "absent" : "unreadable" }
          });
        }
        try {
          parsed = parseClassFile(classBuffer);
        } catch (error) {
          // A primary-class parse failure of ANY origin - a raw Buffer bounds
          // error (ByteReader has no bounds checks), or one of parseClassFile's
          // own deliberate throws (bad magic, unsupported constant-pool tag) -
          // is third-party jar content, never blamed on the caller as
          // ERR_INTERNAL. An AppError that already carries ERR_CLASS_NOT_FOUND
          // (readUtf8/readClassName) keeps its message.
          if (isAppError(error) && error.code === ERROR_CODES.CLASS_NOT_FOUND) {
            throw createError({
              code: ERROR_CODES.CLASS_NOT_FOUND,
              message: error.message,
              details: { ...error.details, classEntry: "unreadable" }
            });
          }
          throw createError({
            code: ERROR_CODES.CLASS_NOT_FOUND,
            message: `Class "${fqn}" in "${jarPath}" is malformed or truncated. Class file may be corrupted.`,
            details: { fqn, jarPath, classEntryPath, classEntry: "unreadable" }
          });
        }
        const parsedClassCache = new Map<string, ParsedClassFile>([[parsed.internalName, parsed]]);
        const warnings: string[] = [];
        const missingSupertypes: string[] = [];
        const warnMissingInheritedClass = (internalName: string, relation: "super" | "interface"): void => {
          if (KNOWN_ABSENT_PLATFORM_PREFIXES.some((prefix) => internalName.startsWith(prefix))) {
            return;
          }
          const name = internalName.replaceAll("/", ".");
          missingSupertypes.push(name);
          warnings.push(
            `Could not resolve ${relation} class "${name}" while expanding inherited members.`
          );
        };
        const readParsedClassByInternalName = async (
          internalName: string,
          relation: "super" | "interface"
        ): Promise<ParsedClassFile | undefined> => {
          const cachedParsed = parsedClassCache.get(internalName);
          if (cachedParsed) {
            return cachedParsed;
          }

          const classPath = `${internalName}.class`;
          try {
            const classBytes = await reader.getEntryBuffer(classPath);
            const parsedClass = parseClassFile(classBytes);
            parsedClassCache.set(parsedClass.internalName, parsedClass);
            return parsedClass;
          } catch {
            warnMissingInheritedClass(internalName, relation);
            return undefined;
          }
        };

        const hierarchyClasses: ParsedClassFile[] = [parsed];
        if (includeInherited) {
          const visited = new Set<string>([parsed.internalName]);
          let currentSuper = parsed.superInternalName;
          let depth = 0;
          while (currentSuper) {
            if (depth >= MAX_INHERITANCE_DEPTH) {
              warnings.push(
                `Stopped inherited member expansion at depth ${MAX_INHERITANCE_DEPTH} while resolving "${fqn}".`
              );
              break;
            }
            if (visited.has(currentSuper)) {
              warnings.push(`Detected class hierarchy cycle at "${currentSuper.replace(/\//g, ".")}".`);
              break;
            }
            const parsedSuper = await readParsedClassByInternalName(currentSuper, "super");
            if (!parsedSuper) {
              break;
            }
            visited.add(parsedSuper.internalName);
            hierarchyClasses.push(parsedSuper);
            currentSuper = parsedSuper.superInternalName;
            depth += 1;
          }

          const queue: string[] = [];
          const queued = new Set<string>();
          const interfaceClasses: ParsedClassFile[] = [];
          const enqueueInterfaces = (classFile: ParsedClassFile): void => {
            for (const interfaceInternalName of classFile.interfaceInternalNames) {
              if (visited.has(interfaceInternalName) || queued.has(interfaceInternalName)) {
                continue;
              }
              queue.push(interfaceInternalName);
              queued.add(interfaceInternalName);
            }
          };

          for (const classFile of hierarchyClasses) {
            enqueueInterfaces(classFile);
          }

          while (queue.length > 0) {
            const interfaceInternalName = queue.shift() as string;
            queued.delete(interfaceInternalName);
            if (visited.has(interfaceInternalName)) {
              continue;
            }

            const parsedInterface = await readParsedClassByInternalName(interfaceInternalName, "interface");
            if (!parsedInterface) {
              continue;
            }
            visited.add(parsedInterface.internalName);
            interfaceClasses.push(parsedInterface);
            enqueueInterfaces(parsedInterface);
          }

          hierarchyClasses.push(...interfaceClasses);
        }
        return { parsed, hierarchyClasses, warnings, missingSupertypes };
      }
    );

    const toSignatureMember = (
      ownerFqn: string,
      ownerSimpleClassName: string,
      member: ParsedClassMember,
      category: "method" | "field"
    ): SignatureMember => {
      if (category === "field") {
        // parseFieldType/parseMethodDescriptor throw ERR_INVALID_INPUT, which
        // blames the caller; a member descriptor comes from third-party
        // bytecode, not tool input, so a malformed one is treated like the
        // corrupted-class failure above (src/source/descriptor-utils.ts
        // degrades the same parsers rather than throwing at all).
        let parsedField: { type: string; next: number };
        try {
          parsedField = parseFieldType(member.descriptor, 0, { allowVoid: false });
          if (parsedField.next !== member.descriptor.length) {
            throw new Error("Trailing bytes after field descriptor.");
          }
        } catch {
          throw createError({
            code: ERROR_CODES.CLASS_NOT_FOUND,
            message: `Field "${member.name}" in "${ownerFqn}" has a malformed descriptor in "${jarPath}". Class file may be corrupted.`,
            details: { ownerFqn, jarPath, member: member.name, descriptor: member.descriptor, classEntry: "unreadable" }
          });
        }
        const fieldType = parsedField.type;
        const modifiers = modifierPrefix(member.accessFlags, "field");
        return {
          ownerFqn,
          name: member.name,
          javaSignature: `${modifiers ? `${modifiers} ` : ""}${fieldType} ${member.name}`.trim(),
          jvmDescriptor: member.descriptor,
          accessFlags: member.accessFlags,
          isSynthetic: member.isSynthetic,
          ...(member.annotationDefault !== undefined ? { annotationDefault: member.annotationDefault } : {}),
          ...(member.annotations ? { annotations: member.annotations } : {})
        };
      }

      let parsedMethod: { args: string[]; returnType: string };
      try {
        parsedMethod = parseMethodDescriptor(member.descriptor);
      } catch {
        throw createError({
          code: ERROR_CODES.CLASS_NOT_FOUND,
          message: `Method "${member.name}" in "${ownerFqn}" has a malformed descriptor in "${jarPath}". Class file may be corrupted.`,
          details: { ownerFqn, jarPath, member: member.name, descriptor: member.descriptor, classEntry: "unreadable" }
        });
      }
      const modifiers = modifierPrefix(member.accessFlags, "method");
      const args = parsedMethod.args.join(", ");
      if (member.name === "<init>") {
        return {
          ownerFqn,
          name: member.name,
          javaSignature: `${modifiers ? `${modifiers} ` : ""}${ownerSimpleClassName}(${args})`.trim(),
          jvmDescriptor: member.descriptor,
          accessFlags: member.accessFlags,
          isSynthetic: member.isSynthetic,
          ...(member.annotationDefault !== undefined ? { annotationDefault: member.annotationDefault } : {}),
          ...(member.annotations ? { annotations: member.annotations } : {})
        };
      }

      return {
        ownerFqn,
        name: member.name,
        javaSignature: `${modifiers ? `${modifiers} ` : ""}${parsedMethod.returnType} ${member.name}(${args})`.trim(),
        jvmDescriptor: member.descriptor,
        accessFlags: member.accessFlags,
        isSynthetic: member.isSynthetic,
        ...(member.annotationDefault !== undefined ? { annotationDefault: member.annotationDefault } : {}),
        ...(member.annotations ? { annotations: member.annotations } : {})
      };
    };

    const shouldIncludeMember = (member: ParsedClassMember): boolean => {
      if (!includeSynthetic && member.isSynthetic) {
        return false;
      }
      if (access === "public" && !hasPublicVisibility(member)) {
        return false;
      }
      if (memberPattern && !matchesMemberPattern(member.name, memberPattern)) {
        return false;
      }
      return true;
    };

    const toMembers = (
      classFile: ParsedClassFile,
      category: "method" | "field",
      predicate: (member: ParsedClassMember) => boolean
    ): SignatureMember[] => {
      const ownerFqn = classFile.internalName.replace(/\//g, ".");
      const ownerSimpleClassName = ownerFqn.split(".").at(-1) ?? ownerFqn;
      const sourceMembers = category === "field" ? classFile.fields : classFile.methods;
      return sourceMembers
        .filter(predicate)
        .map((member) => toSignatureMember(ownerFqn, ownerSimpleClassName, member, category));
    };

    const dedupeMembers = (members: SignatureMember[]): SignatureMember[] => {
      const seen = new Set<string>();
      const result: SignatureMember[] = [];
      for (const member of members) {
        const key = `${member.ownerFqn}|${member.name}|${member.jvmDescriptor}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        result.push(member);
      }
      return result;
    };

    const targetClass = hierarchyClasses[0] as ParsedClassFile;
    const constructors = toMembers(
      targetClass,
      "method",
      (member) => member.name === "<init>" && shouldIncludeMember(member)
    );
    const fields = dedupeMembers(
      hierarchyClasses.flatMap((classFile) =>
        toMembers(classFile, "field", (member) => shouldIncludeMember(member))
      )
    );
    const methods = dedupeMembers(
      hierarchyClasses.flatMap((classFile) =>
        toMembers(
          classFile,
          "method",
          (member) => member.name !== "<init>" && shouldIncludeMember(member) &&
            !(input.forSymbolLookup && classFile !== targetClass &&
              (classFile.accessFlags & ACC_INTERFACE) && (member.accessFlags & ACC_STATIC))
        )
      )
    );

    const output: CachedSignatureOutput = {
      classAccessFlags: parsed.accessFlags,
      ...(input.forSymbolLookup && missingSupertypes.length > 0 && { missingSupertypes }),
      constructors,
      methods,
      fields,
      warnings
    };
    this.signatureCache.upsert(cacheKey, output);
    while (this.signatureCache.size > this.maxSignatureCacheEntries) {
      const oldest = this.signatureCache.peekOldest();
      if (!oldest) {
        break;
      }
      this.signatureCache.remove(oldest.key);
    }
    return {
      ...output,
      context: this.contextForJar(input.originalJarPath ?? jarPath, jarStat, input.dependencyOrigin)
    };
  }

  private contextForJar(jarPath: string, jarStat: JarStatStamp, dependencyOrigin = false): ResponseContext {
    // extractVersionFromPath takes the first version-shaped token (release,
    // pre-release/rc, or YYwNNa snapshot id) anywhere in the path, which only
    // means anything for vanilla jars stored under version-numbered
    // directories. A dependency jar's path yields either a
    // cache-layout constant (Gradle's ".../files-2.1/...") or the dependency's
    // OWN coordinate version — both plausible-looking and both wrong. Report the
    // established "we don't know" sentinel rather than a confident wrong value.
    //
    // Two layers, because neither covers the other. The path read now refuses on
    // its own for a jar served out of a dependency store, which is what a caller
    // naming such a jar directly gets — no coordinate reaches this method to judge
    // by. This flag covers the rest: a dependency the CALLER identified, whose jar
    // may sit anywhere, including a plain directory named after its version.
    const minecraftVersion = dependencyOrigin
      ? undefined
      : extractVersionFromPath(jarPath, this.config.localM2Path);
    return {
      minecraftVersion: minecraftVersion ?? "unknown",
      mappingType: "unknown",
      // Unobfuscated releases ship mojang names in their bytecode; claiming
      // "obfuscated" for them misled namespace reconciliation downstream.
      // With no derivable version the conservative "obfuscated" stands — which
      // is also the right default for a dependency jar's own bytecode namespace.
      mappingNamespace:
        minecraftVersion && isUnobfuscatedVersion(minecraftVersion) ? "mojang" : "obfuscated",
      jarSignature: jarStat.sourceArtifactId,
      generatedAt: new Date().toISOString()
    };
  }

  private normalizeJarPathOrThrow(jarPath: string): string {
    try {
      return normalizeJarPath(jarPath);
    } catch (error) {
      throw createError({
        code: ERROR_CODES.JAR_NOT_FOUND,
        message: error instanceof Error ? error.message : `Could not resolve jar "${jarPath}".`,
        details: { jarPath }
      });
    }
  }
}
