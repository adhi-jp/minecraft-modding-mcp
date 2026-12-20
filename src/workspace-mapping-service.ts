import { constants } from "node:fs";
import { access, readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";

import fastGlob from "fast-glob";

import { mapWithConcurrencyLimit } from "./concurrency.js";
import { createError, ERROR_CODES } from "./errors.js";
import { resolveGradleUserHomePath } from "./gradle-paths.js";
import { isSafeMavenSegment, isSafeMavenVersionToken } from "./maven-token.js";
import { PROJECT_TREE_GLOB_OPTIONS } from "./source/shared-utils.js";
import type { SourceMapping } from "./types.js";

const WORKSPACE_FILE_READ_CONCURRENCY = 4;

function minecraftVersionProperties(content: string): Array<{ key: string; value: string }> {
  const pattern = /^[ \t\f]*(minecraft_version|mc_version|minecraftVersion)(?:[ \t\f]*[=:][ \t\f]*|[ \t\f]+)(.*)$/gm;
  return Array.from(content.matchAll(pattern), (match) => ({ key: match[1]!, value: match[2]!.trim() }))
    .filter(({ value }) => value.length > 0);
}

type WorkspaceCompileMappingInput = {
  projectPath: string;
};

type WorkspaceMappingEvidence = {
  filePath: string;
  mapping: SourceMapping;
  reason: string;
};

export type WorkspaceCompileMappingOutput = {
  resolved: boolean;
  mappingApplied?: SourceMapping;
  evidence: WorkspaceMappingEvidence[];
  warnings: string[];
};

export type WorkspaceProjectLoader = "fabric" | "quilt" | "forge" | "neoforge" | "unknown";

type WorkspaceLoaderEvidence = {
  filePath: string;
  loader: WorkspaceProjectLoader;
  reason: string;
};

type WorkspaceProjectLoaderOutput = {
  resolved: boolean;
  loader?: WorkspaceProjectLoader;
  evidence: WorkspaceLoaderEvidence[];
  warnings: string[];
};

type DependencyVersionResolution =
  | {
      resolved: true;
      version: string;
      source: string;
      candidatesSeen: string[];
      attempts: string[];
      submoduleVersionSource?: "umbrella-pom";
    }
  | {
      resolved: false;
      candidatesSeen: string[];
      attempts: string[];
    };

type DependencyVersionOptions = {
  includeSnapshots?: boolean;
  /** Record the inputs actually consulted before each asynchronous read. */
  onProbe?: (path: string) => void;
};

type MappingDetection = {
  mapping: SourceMapping;
  reason: string;
};

type LoaderDetection = {
  loader: WorkspaceProjectLoader;
  reason: string;
};

/** Which Gradle dialect a build script is written in; decided by its file name. */
type GradleScriptKind = "groovy" | "kotlin";

function gradleScriptKind(filePath: string): GradleScriptKind {
  return filePath.endsWith(".kts") ? "kotlin" : "groovy";
}

/**
 * Blank out Gradle Groovy/Kotlin line and block comments so a commented-out
 * alternative (`// mappings loom.officialMojangMappings()`) cannot count as a
 * mapping declaration — a Yarn project that kept such a note used to look like it
 * declared two mappings and resolved to none.
 *
 * Literals are tracked rather than skipped over, because a `//` inside
 * `"https://..."` opens no comment and a `/*` inside a string must not swallow the
 * rest of the script. Newlines inside a removed block comment are preserved so the
 * remaining declarations keep their line structure.
 *
 * The two dialects differ in three places, which is why `scriptKind` is threaded in
 * from the file name rather than guessed from the text: Kotlin block comments NEST
 * (Groovy's do not), a Kotlin raw string `"""..."""` has NO escape sequences (so
 * honoring `\` there would let a literal ending in a backslash hide its own
 * terminator), and the dollar-slashy literal `$/ ... /$` is Groovy-only.
 *
 * When a construct is ambiguous the scanner keeps the text instead of dropping it: a
 * false mapping conflict is a smaller failure than a declaration that never reaches
 * the detectors.
 */
function scanGradleScript(content: string, scriptKind: GradleScriptKind) {
  // In code, a mappings dependency can use an opaque value such as libs.yarn.
  // The scanner skips comments and literal contents before looking for the call.
  const dependencyCall = /(?:["']mappings["']\s*\(|mappings(?:\s*\(|[ \t]+["'\w$])|add\s*\(\s*["']mappings["']\s*,)/y;
  const possibleCalls: number[] = [];
  let output = "";
  let index = 0;
  while (index < content.length) {
    const char = content[index]!;
    if (char === "/" && content[index + 1] === "/") {
      while (index < content.length && content[index] !== "\n") {
        index += 1;
      }
      continue;
    }
    if (char === "/" && content[index + 1] === "*") {
      output += " ";
      let depth = 1;
      index += 2;
      while (index < content.length && depth > 0) {
        if (scriptKind === "kotlin" && content[index] === "/" && content[index + 1] === "*") {
          depth += 1;
          index += 2;
          continue;
        }
        if (content[index] === "*" && content[index + 1] === "/") {
          depth -= 1;
          index += 2;
          continue;
        }
        if (content[index] === "\n") {
          output += "\n";
        }
        index += 1;
      }
      continue;
    }
    // Groovy dollar-slashy literal: `$/ ... /$`, whose only escapes are `$$` and `$/`.
    // The plain slashy form `/.../` is deliberately NOT recognized — `/` is also the
    // division operator, so `a / b / c` is indistinguishable from a literal without
    // parsing expressions, and mistaking code for a literal would hide real comments.
    if (scriptKind === "groovy" && char === "$" && content[index + 1] === "/") {
      output += "$/";
      index += 2;
      while (index < content.length) {
        if (content[index] === "$" && (content[index + 1] === "$" || content[index + 1] === "/")) {
          output += content.slice(index, index + 2);
          index += 2;
          continue;
        }
        if (content[index] === "/" && content[index + 1] === "$") {
          output += "/$";
          index += 2;
          break;
        }
        output += content[index];
        index += 1;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      // Triple-quoted Groovy/Kotlin blocks close only on the matching triple.
      if (content.startsWith(char + "mappings" + char, index)) possibleCalls.push(output.length);
      const tripled = content.startsWith(char.repeat(3), index);
      const quote = tripled ? char.repeat(3) : char;
      const honorsEscapes = !(tripled && scriptKind === "kotlin");
      output += quote;
      index += quote.length;
      while (index < content.length) {
        if (honorsEscapes && content[index] === "\\") {
          output += content.slice(index, index + 2);
          index += 2;
          continue;
        }
        if (content.startsWith(quote, index)) {
          output += quote;
          index += quote.length;
          break;
        }
        output += content[index];
        index += 1;
      }
      continue;
    }
    if ((content.startsWith("mappings", index) || content.startsWith("add", index)) &&
        !/[\w$]/.test(content[index - 1] ?? "")) {
      possibleCalls.push(output.length);
    }
    output += char;
    index += 1;
  }
  const hasMappingsCall = possibleCalls.some((offset) => {
    dependencyCall.lastIndex = offset;
    return dependencyCall.test(output);
  });
  return { content: output, hasMappingsCall };
}

function detectMappingsFromContent(content: string): MappingDetection[] {
  const detections: MappingDetection[] = [];
  if (/officialMojangMappings\s*\(/i.test(content)) {
    detections.push({
      mapping: "mojang",
      reason: "officialMojangMappings()"
    });
  }
  if (/\bmappings\s*(?:\(|)\s*["']net\.fabricmc:yarn:/i.test(content)) {
    detections.push({
      mapping: "yarn",
      reason: "mappings net.fabricmc:yarn"
    });
  }
  if (/\bmappings\s*(?:\(|)\s*["']net\.fabricmc:intermediary:/i.test(content)) {
    detections.push({
      mapping: "intermediary",
      reason: "mappings net.fabricmc:intermediary"
    });
  }
  if (/\bid\s*(?:\(\s*)?["']net\.neoforged\.moddev["']\s*\)?/i.test(content)) {
    detections.push({
      mapping: "mojang",
      reason: "net.neoforged.moddev plugin"
    });
  }
  if (/\bneoForge\s*\{[\s\S]*?\bparchment\s*\{/i.test(content)) {
    detections.push({
      mapping: "mojang",
      reason: "neoForge parchment block"
    });
  }
  return detections;
}

function camelCaseDependencyName(name: string): string {
  const parts = name.split(/[-_]/).filter((part) => part.length > 0);
  if (parts.length === 0) {
    return name;
  }
  const [first, ...rest] = parts;
  const head = first ?? "";
  return (
    head +
    rest
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join("")
  );
}

function lastGroupSegment(group: string): string {
  const segments = group.split(".").filter((segment) => segment.length > 0);
  return segments[segments.length - 1] ?? group;
}

function buildDependencyPropertyKeys(group: string, name: string): string[] {
  const camelName = camelCaseDependencyName(name);
  const groupSegment = lastGroupSegment(group);
  const camelGroupName = camelCaseDependencyName(`${groupSegment}_${name}`);
  const snakeName = name.replace(/-/g, "_");
  const snakeGroupSegment = groupSegment.replace(/-/g, "_");
  // Hyphenated artifact names (e.g. fabric-api) are declared in
  // gradle.properties as snake_case keys (fabric_api_version), so the base
  // enumeration must probe the snake_case transforms too — including for the
  // umbrella artifact itself, which never reaches the umbrella fallback below.
  const keys = [
    `${name}_version`,
    `${snakeName}_version`,
    `${camelName}Version`,
    `${groupSegment}_${name}_version`,
    `${snakeGroupSegment}_${snakeName}_version`,
    `${camelGroupName}Version`
  ];
  return dedupeKeys(keys);
}

// Umbrella properties (fabric_api_version / fabricApiVersion) declare the
// UMBRELLA package's version, not a submodule's. They are never adopted as a
// submodule version directly — the umbrella version differs from every
// submodule version (e.g. fabric-api 0.153.0+26.2 vs
// fabric-screen-handler-api-v1 2.0.5+...). They only locate the cached
// umbrella POM, which names the real per-submodule versions.
function buildUmbrellaPropertyKeys(group: string, name: string): string[] {
  const groupSegment = lastGroupSegment(group);
  if (groupSegment === name) {
    return [];
  }
  return dedupeKeys([
    `${groupSegment.replace(/-/g, "_")}_version`,
    `${camelCaseDependencyName(groupSegment)}Version`
  ]);
}

function dedupeKeys(keys: string[]): string[] {
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const key of keys) {
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(key);
    }
  }
  return deduped;
}

function readPomDependencyVersion(
  pomContent: string,
  group: string,
  name: string
): string | undefined {
  const blocks = pomContent.match(/<dependency>[\s\S]*?<\/dependency>/g) ?? [];
  for (const block of blocks) {
    const groupId = block.match(/<groupId>\s*([^<]+?)\s*<\/groupId>/)?.[1];
    const artifactId = block.match(/<artifactId>\s*([^<]+?)\s*<\/artifactId>/)?.[1];
    if (groupId !== group || artifactId !== name) {
      continue;
    }
    // A matching block without a literal <version> (e.g. a managed entry
    // relying on inheritance) must not end the scan — a later block for the
    // same artifact may carry the concrete version.
    const version = block.match(/<version>\s*([^<]+?)\s*<\/version>/)?.[1];
    if (version) {
      return version;
    }
  }
  return undefined;
}

// When modules-2 caches several versions of a submodule, the cached umbrella
// POM (modules-2/files-2.1/<group>/<umbrella>/<version>/<hash>/<umbrella>-<version>.pom)
// is the only local evidence of which one the declared umbrella version maps
// to. Adoption is fail-closed: no umbrella property, no readable POM, no
// matching <dependency> entry, or a POM version absent from the cached
// candidates all leave the resolution unresolved instead of guessing.
async function adoptSubmoduleVersionFromUmbrellaPom(args: {
  group: string;
  name: string;
  propsContent: string | undefined;
  candidates: string[];
  candidatesSeen: string[];
  attempts: string[];
  onProbe?: (path: string) => void;
}): Promise<DependencyVersionResolution | undefined> {
  const { group, name, propsContent, candidates, candidatesSeen, attempts } = args;
  const groupSegment = lastGroupSegment(group);
  const umbrellaKeys = buildUmbrellaPropertyKeys(group, name);
  if (umbrellaKeys.length === 0) {
    return undefined;
  }

  let umbrellaVersion: string | undefined;
  if (propsContent !== undefined) {
    for (const key of umbrellaKeys) {
      attempts.push(`umbrella-property:${key}`);
      const value = readPropertyValue(propsContent, key);
      if (value && isSafeMavenVersionToken(value)) {
        umbrellaVersion = value;
        break;
      }
    }
  }
  if (!umbrellaVersion) {
    return undefined;
  }

  const umbrellaDir = resolve(
    resolveGradleUserHomePath(),
    "caches",
    "modules-2",
    "files-2.1",
    group,
    groupSegment,
    umbrellaVersion
  );
  attempts.push(`umbrella-pom:${umbrellaDir}`);

  let hashDirs: string[] = [];
  try {
    args.onProbe?.(umbrellaDir);
    hashDirs = await readdir(umbrellaDir);
  } catch {
    return undefined;
  }

  const pomFileName = `${groupSegment}-${umbrellaVersion}.pom`;
  for (const hashDir of hashDirs) {
    const pomPath = resolve(umbrellaDir, hashDir, pomFileName);
    let pomContent: string;
    try {
      args.onProbe?.(pomPath);
      pomContent = await readFile(pomPath, "utf8");
    } catch {
      continue;
    }
    const version = readPomDependencyVersion(pomContent, group, name);
    if (!version || !isSafeMavenVersionToken(version)) {
      continue;
    }
    if (!candidates.includes(version)) {
      attempts.push(`umbrella-pom:${pomPath}:names-uncached-version:${version}`);
      return undefined;
    }
    return {
      resolved: true,
      version,
      source: `umbrella-pom:${pomPath}`,
      candidatesSeen,
      attempts,
      submoduleVersionSource: "umbrella-pom"
    };
  }
  return undefined;
}

function readPropertyValue(content: string, key: string): string | undefined {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`^\\s*${escaped}\\s*=\\s*(.+?)\\s*$`, "m");
  const match = content.match(pattern);
  if (!match) {
    return undefined;
  }
  const value = match[1]?.trim();
  return value && value.length > 0 ? value : undefined;
}

function compareSemverDescending(left: string, right: string): number {
  const leftParts = left.split(/[.+-]/);
  const rightParts = right.split(/[.+-]/);
  const length = Math.max(leftParts.length, rightParts.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = leftParts[index] ?? "0";
    const rightPart = rightParts[index] ?? "0";
    const leftNum = /^\d+$/.test(leftPart) ? Number.parseInt(leftPart, 10) : Number.NaN;
    const rightNum = /^\d+$/.test(rightPart) ? Number.parseInt(rightPart, 10) : Number.NaN;
    if (!Number.isNaN(leftNum) && !Number.isNaN(rightNum)) {
      if (leftNum !== rightNum) {
        return rightNum - leftNum;
      }
      continue;
    }
    if (leftPart !== rightPart) {
      return rightPart.localeCompare(leftPart);
    }
  }
  return 0;
}

function detectLoadersFromContent(rawContent: string, scriptKind: GradleScriptKind): LoaderDetection[] {
  const { content } = scanGradleScript(rawContent, scriptKind);
  const detections: LoaderDetection[] = [];
  if (/\bid\s*(?:\(\s*)?["']net\.neoforged\.moddev["']\s*\)?/i.test(content)) {
    detections.push({
      loader: "neoforge",
      reason: "net.neoforged.moddev plugin"
    });
  }
  if (/\bid\s*(?:\(\s*)?["']net\.minecraftforge\.gradle["']\s*\)?/i.test(content)) {
    detections.push({
      loader: "forge",
      reason: "net.minecraftforge.gradle plugin"
    });
  }
  if (/\bid\s*(?:\(\s*)?["']org\.quiltmc\.loom["']\s*\)?/i.test(content)) {
    detections.push({
      loader: "quilt",
      reason: "org.quiltmc.loom plugin"
    });
  }
  if (/\bid\s*(?:\(\s*)?["']fabric-loom["']\s*\)?/i.test(content) || /\bid\s*(?:\(\s*)?["']dev\.architectury\.loom["']\s*\)?/i.test(content)) {
    detections.push({
      loader: "fabric",
      reason: "fabric/dev.architectury loom plugin"
    });
  }
  if (/\bminecraft\s*\{[\s\S]*?\baccessTransformer\b/i.test(content)) {
    detections.push({
      loader: "forge",
      reason: "minecraft { accessTransformer ... } block"
    });
  }
  if (/\bneoForge\s*\{[\s\S]*?\baccessTransformers\b/i.test(content)) {
    detections.push({
      loader: "neoforge",
      reason: "neoForge { accessTransformers ... } block"
    });
  }
  return detections;
}

const GRADLE_PROJECT_GLOB_IGNORE = ["**/.git/**", "**/.gradle/**", "**/build/**", "**/out/**", "**/node_modules/**"];

/** The build.gradle(.kts) files scanned under `root` for compile-mapping and loader detection, sorted. */
async function listCompileMappingBuildScripts(root: string): Promise<string[]> {
  return (await fastGlob.glob(["build.gradle", "build.gradle.kts", "**/build.gradle", "**/build.gradle.kts"], {
    ...PROJECT_TREE_GLOB_OPTIONS,
    cwd: root,
    absolute: true,
    onlyFiles: true,
    ignore: GRADLE_PROJECT_GLOB_IGNORE
  })).sort((left, right) => left.localeCompare(right));
}

export class WorkspaceMappingService {
  async detectCompileMapping(
    input: WorkspaceCompileMappingInput
  ): Promise<WorkspaceCompileMappingOutput> {
    const { detection } = await this.inspectCompileMapping(input);
    return detection;
  }

  async inspectCompileMapping(input: WorkspaceCompileMappingInput): Promise<{
    detection: WorkspaceCompileMappingOutput;
    undeclared: boolean;
  }> {
    const projectPath = input.projectPath?.trim();
    if (!projectPath) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: "projectPath must be a non-empty string.",
        details: {
          projectPath: input.projectPath
        }
      });
    }

    const root = resolve(projectPath);
    const files = await listCompileMappingBuildScripts(root);

    let readableBuild = false;
    let hasMappingsCall = false;
    const evidence = (await mapWithConcurrencyLimit(
      files,
      WORKSPACE_FILE_READ_CONCURRENCY,
      async (filePath): Promise<WorkspaceMappingEvidence[]> => {
        let content: string;
        try {
          content = await readFile(filePath, "utf8");
        } catch {
          return [];
        }
        readableBuild = true;
        const script = scanGradleScript(content, gradleScriptKind(filePath));
        hasMappingsCall ||= script.hasMappingsCall;
        return detectMappingsFromContent(script.content).map((detection) => ({
          filePath,
          mapping: detection.mapping,
          reason: detection.reason
        }));
      }
    )).flat();

    const mappingSet = new Set(evidence.map((entry) => entry.mapping));
    const [mappingApplied] = mappingSet;
    if (mappingSet.size === 1) {
      return { detection: { resolved: true, mappingApplied, evidence, warnings: [] }, undeclared: false };
    }
    const warning = mappingSet.size > 1
      ? `Multiple compile mappings were detected across the workspace: ${[...mappingSet].join(", ")}.`
      : hasMappingsCall
        ? "A mappings dependency was declared in build.gradle(.kts), but its namespace could not be identified."
        : "No compile-time mapping declaration was detected in build.gradle(.kts) files.";
    return {
      detection: { resolved: false, evidence, warnings: [warning] },
      undeclared: readableBuild && !hasMappingsCall && evidence.length === 0
    };
  }

  /**
   * Whether `projectPath` holds at least one build.gradle(.kts) that
   * `detectCompileMapping` reads: the same files, found the same way, and readable.
   * `detectCompileMapping` answers "no evidence" both when a build declares no
   * mappings and when there was no build to read (a missing, mistyped or empty
   * directory); this tells the two apart without changing that output.
   */
  async hasReadableBuildScript(projectPath: string): Promise<boolean> {
    const trimmed = projectPath.trim();
    if (!trimmed) {
      return false;
    }
    for (const filePath of await listCompileMappingBuildScripts(resolve(trimmed))) {
      try {
        await access(filePath, constants.R_OK);
        return true;
      } catch {
        // detectCompileMapping skips an unreadable script too.
      }
    }
    return false;
  }

  async detectProjectMinecraftVersion(projectPath: string): Promise<string | undefined> {
    const root = resolve(projectPath);
    const propsPath = resolve(root, "gradle.properties");
    let content: string;
    try {
      content = await readFile(propsPath, "utf8");
    } catch {
      return undefined;
    }

    const versions = minecraftVersionProperties(content);
    for (const key of ["minecraft_version", "mc_version", "minecraftVersion"]) {
      const property = versions.find((entry) => entry.key === key);
      if (property) return property.value;
    }
    return undefined;
  }

  /**
   * Every Minecraft version that a gradle.properties under `projectPath` declares
   * (`minecraft_version`, `mc_version` or `minecraftVersion`, with `=`, `:` or whitespace,
   * each value of each file), in the modules the build-script scan reaches. The
   * root file is read as `detectProjectMinecraftVersion` reads it, through a
   * symbolic link too; module files are found without following links.
   * Unreadable files are skipped.
   */
  async listDeclaredMinecraftVersions(projectPath: string): Promise<string[]> {
    const root = resolve(projectPath);
    const rootFile = resolve(root, "gradle.properties");
    const moduleFiles = (await fastGlob.glob(["**/gradle.properties"], {
      ...PROJECT_TREE_GLOB_OPTIONS,
      cwd: root,
      absolute: true,
      onlyFiles: true,
      ignore: GRADLE_PROJECT_GLOB_IGNORE
    })).filter((filePath) => resolve(filePath) !== rootFile);
    const versions = await mapWithConcurrencyLimit([rootFile, ...moduleFiles], WORKSPACE_FILE_READ_CONCURRENCY, async (filePath) => {
      let content: string;
      try {
        content = await readFile(filePath, "utf8");
      } catch {
        return [];
      }
      return minecraftVersionProperties(content).map(({ value }) => value);
    });
    return versions.flat();
  }

  async detectDependencyVersion(
    projectPath: string,
    group: string,
    name: string,
    opts?: DependencyVersionOptions
  ): Promise<DependencyVersionResolution> {
    // This method IS the filesystem sink - it builds
    // `<gradle-home>/caches/modules-2/files-2.1/<group>/<name>` and lists it -
    // so it holds `group` and `name` to the same allowlist the coordinate route
    // holds a groupId and an artifactId to. The blocklist that used to stand
    // here (`/`, `\`, `..`, NUL) passed `group="D:"` and `name="."`, which
    // `path.resolve` treats as drive-relative on Windows and resolves outside
    // the cache root. `synthesizeDependencyTarget` checks the same rule before
    // it ever calls this; the check is repeated here because this method is
    // exported and reachable on its own.
    for (const [component, value] of [
      ["groupId", group],
      ["artifactId", name]
    ] as const) {
      if (!isSafeMavenSegment(value, component)) {
        throw createError({
          code: ERROR_CODES.INVALID_INPUT,
          message: "Dependency group and name must be safe Maven coordinate segments.",
          details: { group, name }
        });
      }
    }

    const includeSnapshots = opts?.includeSnapshots === true;
    const attempts: string[] = [];
    const candidatesSeen: string[] = [];

    const root = resolve(projectPath);
    const propsPath = resolve(root, "gradle.properties");
    let propsContent: string | undefined;
    opts?.onProbe?.(propsPath);
    try {
      propsContent = await readFile(propsPath, "utf8");
    } catch {
      propsContent = undefined;
    }

    const keys = buildDependencyPropertyKeys(group, name);
    if (propsContent !== undefined) {
      for (const key of keys) {
        attempts.push(`gradle.properties:${key}`);
        const value = readPropertyValue(propsContent, key);
        if (value) {
          if (!isSafeMavenVersionToken(value)) {
            attempts.push(`gradle.properties:${key}:rejected-unsafe-version`);
            continue;
          }
          return {
            resolved: true,
            version: value,
            source: `gradle.properties:${key}`,
            candidatesSeen,
            attempts
          };
        }
      }
    } else {
      for (const key of keys) {
        attempts.push(`gradle.properties:${key}`);
      }
    }

    const modulesDir = resolve(
      resolveGradleUserHomePath(),
      "caches",
      "modules-2",
      "files-2.1",
      group,
      name
    );
    attempts.push(`modules-2:${modulesDir}`);
    opts?.onProbe?.(modulesDir);

    let entries: string[] = [];
    try {
      entries = await readdir(modulesDir);
    } catch {
      return { resolved: false, candidatesSeen, attempts };
    }

    const filtered = entries.filter((entry) => {
      if (!isSafeMavenVersionToken(entry)) {
        return false;
      }
      if (includeSnapshots) {
        return true;
      }
      const lower = entry.toLowerCase();
      return !lower.endsWith("-snapshot") && !lower.endsWith("-dev");
    });

    const sorted = [...filtered].sort(compareSemverDescending);
    candidatesSeen.push(...sorted);

    if (sorted.length === 0) {
      return { resolved: false, candidatesSeen, attempts };
    }

    if (sorted.length > 1) {
      const pomAdoption = await adoptSubmoduleVersionFromUmbrellaPom({
        group,
        name,
        propsContent,
        candidates: sorted,
        candidatesSeen,
        attempts,
        onProbe: opts?.onProbe
      });
      if (pomAdoption) {
        return pomAdoption;
      }
      return { resolved: false, candidatesSeen, attempts };
    }

    const chosen = sorted[0];
    if (!chosen) {
      return { resolved: false, candidatesSeen, attempts };
    }
    return {
      resolved: true,
      version: chosen,
      source: `modules-2:${modulesDir}`,
      candidatesSeen,
      attempts
    };
  }

  async detectProjectLoader(projectPath: string): Promise<WorkspaceProjectLoaderOutput> {
    const root = resolve(projectPath);
    const buildFiles = await listCompileMappingBuildScripts(root);
    const descriptorFiles = (await fastGlob.glob([
      "fabric.mod.json",
      "quilt.mod.json",
      "META-INF/mods.toml",
      "META-INF/neoforge.mods.toml",
      "**/fabric.mod.json",
      "**/quilt.mod.json",
      "**/META-INF/mods.toml",
      "**/META-INF/neoforge.mods.toml"
    ], {
      ...PROJECT_TREE_GLOB_OPTIONS,
      cwd: root,
      absolute: true,
      onlyFiles: true,
      ignore: GRADLE_PROJECT_GLOB_IGNORE
    })).sort((left, right) => left.localeCompare(right));

    const evidence = (await mapWithConcurrencyLimit(
      buildFiles,
      WORKSPACE_FILE_READ_CONCURRENCY,
      async (filePath): Promise<WorkspaceLoaderEvidence[]> => {
        let content: string;
        try {
          content = await readFile(filePath, "utf8");
        } catch {
          return [];
        }
        return detectLoadersFromContent(content, gradleScriptKind(filePath)).map((detection) => ({
          filePath,
          loader: detection.loader,
          reason: detection.reason
        }));
      }
    )).flat();

    for (const descriptorPath of descriptorFiles) {
      const normalized = descriptorPath.replaceAll("\\", "/");
      if (normalized.endsWith("fabric.mod.json")) {
        evidence.push({
          filePath: descriptorPath,
          loader: "fabric",
          reason: "fabric.mod.json"
        });
      } else if (normalized.endsWith("quilt.mod.json")) {
        evidence.push({
          filePath: descriptorPath,
          loader: "quilt",
          reason: "quilt.mod.json"
        });
      } else if (normalized.endsWith("META-INF/neoforge.mods.toml")) {
        evidence.push({
          filePath: descriptorPath,
          loader: "neoforge",
          reason: "META-INF/neoforge.mods.toml"
        });
      } else if (normalized.endsWith("META-INF/mods.toml")) {
        evidence.push({
          filePath: descriptorPath,
          loader: "forge",
          reason: "META-INF/mods.toml"
        });
      }
    }

    if (evidence.length === 0) {
      return {
        resolved: false,
        evidence,
        warnings: ["No workspace loader declaration was detected from build.gradle(.kts) files or mod descriptors."]
      };
    }

    const loaderSet = new Set(
      evidence
        .map((entry) => entry.loader)
        .filter((loader): loader is Exclude<WorkspaceProjectLoader, "unknown"> => loader !== "unknown")
    );
    if (loaderSet.size !== 1) {
      return {
        resolved: false,
        evidence,
        warnings: [
          `Multiple or ambiguous workspace loaders were detected: ${[...loaderSet].join(", ") || "unknown"}.`
        ]
      };
    }

    return {
      resolved: true,
      loader: [...loaderSet][0],
      evidence,
      warnings: []
    };
  }
}
