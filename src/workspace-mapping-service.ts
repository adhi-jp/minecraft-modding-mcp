import { constants } from "node:fs";
import { access, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, relative, resolve } from "node:path";

import fastGlob from "fast-glob";

import { mapWithConcurrencyLimit } from "./concurrency.js";
import { createError, ERROR_CODES } from "./errors.js";
import {
  dependencyVersion, gradleDependencyVersions, type GradleString, retainReadOnlyProperties
} from "./gradle-dependency-version.js";
import { resolveGradleUserHomePath } from "./gradle-paths.js";
import { isSafeMavenSegment, isSafeMavenVersionToken } from "./maven-token.js";
import { detectPathRuntime } from "./path-converter.js";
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
      umbrella?: { name: string; version: string; requiresExplicitVersion?: true };
      candidatesSeen: string[];
      attempts: string[];
    };

type DependencyVersionOptions = {
  includeSnapshots?: boolean;
  /** Record the inputs actually consulted before each asynchronous read. */
  onProbe?: (path: string) => void;
  onRestrictedRoot?: (root: string) => void;
};

export function isDependencyDriveRoot(path: string, isWsl: boolean): boolean {
  return dirname(path) === path || (isWsl && /^\/mnt\/[A-Za-z]$/.test(path));
}

async function restrictDependencyScan(root: string, opts?: DependencyVersionOptions): Promise<boolean> {
  const home = homedir();
  const canonical = (path: string) => realpath(path).catch(() => path);
  const [actual, actualHome] = await Promise.all([canonical(root), canonical(home)]);
  const { isWsl } = detectPathRuntime();
  if (isDependencyDriveRoot(root, isWsl) || isDependencyDriveRoot(actual, isWsl)) return true;
  if (relative(home, root) && relative(actualHome, actual)) return false;

  // A user may deliberately keep a Gradle multi-project build in their home.
  for (const file of ["settings.gradle", "settings.gradle.kts"]) {
    const path = resolve(root, file);
    opts?.onProbe?.(path);
    if (await stat(path).then((info) => info.isFile(), () => false)) return false;
  }
  return true;
}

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
 * The dialect comes from the file name: Kotlin block comments NEST
 * (Groovy's do not), a Kotlin raw string `"""..."""` has NO escape sequences (so
 * honoring `\` there would let a literal ending in a backslash hide its own
 * terminator), and slashy and dollar-slashy literals are Groovy-only.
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
  const strings: GradleString[] = [];
  const expressions: string[] = [];
  let output = "";
  let index = 0;
  function escaped(closer: string): boolean {
    if (closer === "/$") return content[index] === "$" && (content[index + 1] === "$" || content[index + 1] === "/");
    if (closer === "/") return content[index] === "\\" && content[index + 1] === "/";
    return content[index] === "\\" && !(closer.length === 3 && scriptKind === "kotlin");
  }
  function startsGroovyExpression(): boolean {
    let previous = output.length - 1;
    while (/\s/.test(output[previous] ?? "")) previous -= 1;
    return previous < 0 || "=(,[{:~".includes(output[previous]!);
  }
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
    // A slash can start a literal where an operand is expected. Leave division
    // and ambiguous uses, such as a slash after a bare identifier, as code.
    const slashy = scriptKind === "groovy" && char === "/" && startsGroovyExpression();
    const dollarSlashy = scriptKind === "groovy" && char === "$" && content[index + 1] === "/";
    if (slashy || dollarSlashy || char === '"' || char === "'") {
      if (content.startsWith(char + "mappings" + char, index)) possibleCalls.push(output.length);
      const start = output.length;
      const delimiter = dollarSlashy ? "$/" : content.startsWith(char.repeat(3), index) ? char.repeat(3) : char;
      const quote = dollarSlashy ? "/$" : delimiter;
      const closers = [quote];
      const from = index;
      let expressionStart = 0;
      index += delimiter.length;
      // Quotes inside an interpolation belong to the outer string. Only
      // property-use checks need to inspect the enclosed code separately.
      while (index < content.length && closers.length) {
        const closer = closers.at(-1)!;
        const current = content[index]!;
        // An unmatched quote in a Groovy slashy pattern must not consume the next line's comment.
        if (!slashy && closers.length === 1 && quote.length === 1 && (current === "\n" || current === "\r")) break;
        if (content.startsWith(closer, index)) {
          if (closer === "}" && closers.length === 2) expressions.push(content.slice(expressionStart, index));
          closers.pop();
          index += closer.length;
        } else if (closer === "}") {
          if (current === "{") closers.push("}");
          if (current === '"' || current === "'") closers.push(current);
          index += 1;
        } else if (escaped(closer)) {
          index += 2;
        } else if (!closer.startsWith("'") && content.startsWith("${", index)) {
          if (closers.length === 1) expressionStart = index + 2;
          closers.push("}");
          index += 2;
        } else {
          index += 1;
        }
      }
      // An ambiguous interpolation (e.g. a quote in a slashy regex) must
      // not swallow later comments. Retry with plain string delimiters.
      if (closers.length && expressionStart) {
        index = from + delimiter.length;
        while (index < content.length && !content.startsWith(quote, index)) {
          index += escaped(quote) ? 2 : 1;
        }
        if (index < content.length) {
          if (expressionStart < index && closers.length > 1) expressions.push(content.slice(expressionStart, index));
          index += quote.length;
          closers.length = 0;
        }
      }
      const literal = content.slice(from, index);
      if (slashy && !closers.length) {
        // Ignore declarations inside a regex. Keep the delimiters so a
        // following division operator still has a left operand.
        output += `/${literal.slice(1, -1).replace(/[^\r\n]/g, " ")}/`;
      } else {
        output += literal;
        if (!closers.length) strings.push({ start, end: output.length, delimiter });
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
  return { content: output, hasMappingsCall, strings, expressions, scriptKind };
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

// The last group segment can name an umbrella (fabric_api_version) or
// the library itself (jei_version). Its value can locate a POM but cannot
// establish membership or supply the requested module's version.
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

function readPomDependency(
  pomContent: string,
  group: string,
  name: string
): { version?: string } | undefined {
  let listed = false;
  const blocks = pomContent.match(/<dependency>[\s\S]*?<\/dependency>/g) ?? [];
  for (const block of blocks) {
    const groupId = block.match(/<groupId>\s*([^<]+?)\s*<\/groupId>/)?.[1];
    const artifactId = block.match(/<artifactId>\s*([^<]+?)\s*<\/artifactId>/)?.[1];
    if (groupId !== group || artifactId !== name) {
      continue;
    }
    listed = true;
    // A matching block without a literal <version> (e.g. a managed entry
    // relying on inheritance) must not end the scan — a later block for the
    // same artifact may carry the concrete version.
    const version = block.match(/<version>\s*([^<]+?)\s*<\/version>/)?.[1];
    if (version) return { version };
  }
  return listed ? {} : undefined;
}

async function findUmbrellaDependency(
  group: string,
  name: string,
  umbrellaVersion: string,
  attempts: string[],
  onProbe?: (path: string) => void
): Promise<{ path: string; version?: string } | undefined> {
  const groupSegment = lastGroupSegment(group);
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
  let hashDirs: string[];
  try {
    onProbe?.(umbrellaDir);
    hashDirs = await readdir(umbrellaDir);
  } catch {
    return undefined;
  }
  const pomFileName = `${groupSegment}-${umbrellaVersion}.pom`;
  let listed: { path: string } | undefined;
  for (const hashDir of hashDirs) {
    const path = resolve(umbrellaDir, hashDir, pomFileName);
    let content: string;
    try {
      onProbe?.(path);
      content = await readFile(path, "utf8");
    } catch {
      continue;
    }
    const dependency = readPomDependency(content, group, name);
    if (!dependency) continue;
    if (dependency.version && isSafeMavenVersionToken(dependency.version)) {
      return { path, version: dependency.version };
    }
    listed = { path };
  }
  return listed;
}

async function resolveFromUmbrella(args: {
  group: string;
  name: string;
  propsContent: string | undefined;
  scriptDeclaration: (name: string, attempts: string[]) => { version: string; filePath: string } | null | undefined;
  candidatesSeen: string[];
  attempts: string[];
  onProbe?: (path: string) => void;
}): Promise<DependencyVersionResolution> {
  const { group, name, propsContent, candidatesSeen, attempts, onProbe } = args;
  const unresolved = { resolved: false, candidatesSeen, attempts } as const;
  const groupSegment = lastGroupSegment(group);
  const umbrellaKeys = buildUmbrellaPropertyKeys(group, name);
  if (umbrellaKeys.length === 0) return unresolved;

  // Only ambiguous modules used the POM for resolution. Keep advice-only
  // probes out of the diagnostics if they yield no recommendation.
  const probes = candidatesSeen.length ? attempts : [...attempts];
  let propertyVersion: string | undefined;
  if (propsContent !== undefined) {
    for (const key of umbrellaKeys) {
      probes.push(`umbrella-property:${key}`);
      const value = readPropertyValue(propsContent, key);
      if (value && isSafeMavenVersionToken(value)) {
        propertyVersion = value;
        break;
      }
    }
  }
  const adviceOnly: string[] = [];
  const declaration = args.scriptDeclaration(groupSegment, propertyVersion ? adviceOnly : probes);
  const pomVersion = propertyVersion ?? declaration?.version;
  if (!pomVersion) return unresolved;

  // Adoption still uses the property first, even if a script contradicts it.
  const dependency = candidatesSeen.length
    ? await findUmbrellaDependency(group, name, pomVersion, probes, onProbe)
    : undefined;
  if (dependency?.version) {
    if (candidatesSeen.includes(dependency.version)) {
      return {
        resolved: true,
        version: dependency.version,
        source: `umbrella-pom:${dependency.path}`,
        candidatesSeen,
        attempts,
        submoduleVersionSource: "umbrella-pom"
      };
    }
    probes.push(`umbrella-pom:${dependency.path}:names-uncached-version:${dependency.version}`);
  }

  if (declaration === null) return unresolved;
  const version = declaration?.version ?? pomVersion;
  const overridesProperty = version !== pomVersion;
  if (group !== "net.fabricmc.fabric-api") {
    const evidence = candidatesSeen.length && !overridesProperty
      ? dependency
      : await findUmbrellaDependency(group, name, version, adviceOnly, onProbe);
    if (!evidence) return unresolved;
  }
  return {
    ...unresolved,
    attempts: probes.concat(adviceOnly),
    umbrella: {
      name: groupSegment,
      version,
      ...(overridesProperty ? { requiresExplicitVersion: true } : {})
    }
  };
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

function scriptProperties(content: string): Map<string, string> {
  const properties = new Map<string, string>();
  for (const line of content.split(/\r?\n/)) {
    const match = line.match(/^[ \t\f]*([^#!\s=:][^\s=:]*)[ \t\f]*(?:[=:][ \t\f]*)?(.*)$/);
    if (match) properties.set(match[1]!, match[2]!.trim());
  }
  return properties;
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

/** The build.gradle(.kts) files scanned under `root` for workspace detection, sorted. */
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

    const names = [name, lastGroupSegment(group)];
    const properties = scriptProperties(propsContent ?? "");
    const rootScripts = ["build.gradle", "build.gradle.kts"];
    for (const file of rootScripts) opts?.onProbe?.(resolve(root, file));
    const restricted = await restrictDependencyScan(root, opts);
    if (restricted) opts?.onRestrictedRoot?.(root);
    const patterns = restricted ? rootScripts : ["**/build.gradle", "**/build.gradle.kts", "**/gradle.properties"];
    const files = (await fastGlob.glob(patterns, {
      ...PROJECT_TREE_GLOB_OPTIONS,
      cwd: root,
      ignore: [...GRADLE_PROJECT_GLOB_IGNORE, "**/buildSrc/**", "**/src/**"]
    })).filter((file) => file !== "gradle.properties").sort((a, b) => a.localeCompare(b));
    const probed = new Set([...rootScripts, ...files]);
    const declarations = (await mapWithConcurrencyLimit(
      files,
      WORKSPACE_FILE_READ_CONCURRENCY,
      async (file) => {
        const filePath = resolve(root, file);
        if (!rootScripts.includes(file)) opts?.onProbe?.(filePath);
        let content: string;
        try {
          content = await readFile(filePath, "utf8");
        } catch {
          return [];
        }
        if (file.endsWith("/gradle.properties")) {
          for (const [key, value] of scriptProperties(content)) {
            if (properties.get(key) !== value) properties.delete(key);
          }
          return [];
        }
        const script = scanGradleScript(content, gradleScriptKind(filePath));
        const entries = gradleDependencyVersions(script, group, names);
        if (properties.size) {
          const parts = [script];
          for (const part of parts) {
            retainReadOnlyProperties(part, properties, part !== script);
            for (const code of part.expressions) parts.push(scanGradleScript(code, script.scriptKind));
          }
        }
        // Also fingerprint missing properties files along a referencing script's relative path.
        if (opts?.onProbe && entries.some((entry) => entry.key)) {
          for (const slash of file.matchAll(/\//g)) {
            const path = file.slice(0, slash.index + 1) + "gradle.properties";
            if (!probed.has(path)) opts.onProbe(resolve(root, path));
            probed.add(path);
          }
        }
        return entries.map((entry) => ({ entry, filePath }));
      }
    )).flat();
    const scriptDeclaration = (artifact: string, probes: string[]) => {
      let first: { filePath: string; version: string } | undefined;
      let unreadableOrConflicting = false;
      for (const { entry, filePath } of declarations) {
        if (entry.name !== artifact) continue;
        const version = dependencyVersion(entry, properties);
        probes.push(`build-script:${filePath}:${group}:${artifact}:${version ?? entry.text}`);
        if (!version || (first && version !== first.version)) unreadableOrConflicting = true;
        else first ??= { filePath, version };
      }
      // Only an absent declaration allows a property to decide the advice.
      return unreadableOrConflicting ? null : first;
    };
    const declaration = scriptDeclaration(name, attempts);
    if (declaration) {
      return {
        resolved: true,
        version: declaration.version,
        source: `build-script:${declaration.filePath}`,
        candidatesSeen,
        attempts
      };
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

    const entries = await readdir(modulesDir).catch(() => []);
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

    candidatesSeen.push(...filtered.sort(compareSemverDescending));
    if (candidatesSeen.length !== 1) {
      return resolveFromUmbrella({
        group,
        name,
        propsContent,
        scriptDeclaration,
        candidatesSeen,
        attempts,
        onProbe: opts?.onProbe
      });
    }

    return {
      resolved: true,
      version: candidatesSeen[0],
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
