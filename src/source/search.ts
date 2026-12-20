import { dependencyTargetsDisabled } from "../config.js";
import { ERROR_CODES, createError } from "../errors.js";
import { log } from "../logger.js";
import { isSafeMavenSegment, isSafeMavenVersionToken } from "../maven-token.js";
import { RegexBudget, fileGlobBudgetExceededError, isFileGlobBudgetExceededError } from "../regex-budget.js";
import { isRawSqliteCorruptionError } from "../storage/sqlite.js";
import {
  createSearchHitAccumulator,
  decodeSearchCursor,
  encodeSearchCursor
} from "../search-hit-accumulator.js";
import type { SourceService } from "../source-service.js";
import type { ArtifactRow, SymbolRow } from "../types.js";
import type {
  QueryMode,
  SearchClassSourceInput,
  SearchClassSourceOutput,
  SearchScope,
  SearchSourceHit,
  SymbolKind
} from "../source-service.js";
import { clampLimit, normalizePathStyle, rememberCachedRegex } from "./shared-utils.js";
import { declarationClassNames, isProvenUnobfuscatedArtifact, type DeclarationClassName } from "./class-source.js";
import { enclosingSymbolFinder, findEnclosingSymbol, type EnclosingSymbol } from "./declaration-ranges.js";
import { TYPE_SYMBOL_KINDS } from "./did-you-mean.js";
import { getIndexedArtifact } from "./indexer.js";

type SearchIntent = "symbol" | "text" | "path";
type SearchMatch = "exact" | "prefix" | "contains" | "regex";

interface IndexedSymbolHit {
  symbol: {
    filePath: string;
    symbolKind: string;
    symbolName: string;
    qualifiedName: string | undefined;
    line: number;
  };
  score: number;
  matchIndex: number;
}

const SYMBOL_KINDS: SymbolKind[] = ["class", "interface", "enum", "record", "method", "field"];
export const MAX_REGEX_QUERY_LENGTH = 200;
const MAX_REGEX_RESULT_LIMIT = 100;
const GLOB_REGEX_CACHE = new Map<string, RegExp>();
const GLOB_ALTERNATION_REGEX_CACHE = new Map<string, RegExp>();
/** How the regex budget error tells a source-search caller to search less text. */
const REGEX_BUDGET_NARROWING = "Or narrow the search with packagePrefix or fileGlob so it reads less text.";
/** Symbol rows matched per regex budget run: one vm call costs about 0.2 ms. */
const SYMBOL_REGEX_BATCH_SIZE = 2_000;

/** A caller's regular expression and the time budget of the search call running it. */
type CallerRegex = { pattern: RegExp; budget: RegexBudget };

/**
 * Runs `batch`, an in-memory loop of exec/test calls, within the call's regex
 * budget; a search without a caller regex runs it directly.
 */
function runRegexBatch<T>(regex: CallerRegex | undefined, batch: () => T): T {
  return regex ? regex.budget.run(batch) : batch();
}

function isSymbolKind(value: string): value is SymbolKind {
  return SYMBOL_KINDS.includes(value as SymbolKind);
}

function normalizeIntent(intent: SearchIntent | undefined): SearchIntent {
  if (intent === "path" || intent === "text") {
    return intent;
  }
  return "symbol";
}

export function normalizeMatch(match: SearchMatch | undefined): SearchMatch {
  if (match === "exact" || match === "contains" || match === "regex") {
    return match;
  }
  return "prefix";
}

/**
 * Compiles complete glob tokens whose starting offsets precede stopBefore.
 * A directory wildcard can consume up to two characters past that offset.
 * All characters other than the glob wildcards, including braces, are literal.
 */
function scanGlob(pattern: string, stopBefore = pattern.length): { source: string; consumed: number } {
  const REGEX_META = /[-/\\^$+.()|[\]{}]/;
  let result = "";
  let i = 0;
  while (i < stopBefore) {
    const ch = pattern[i]!;
    if (ch === "*" && pattern[i + 1] === "*") {
      if (pattern[i + 2] === "/") {
        result += "(?:.*/)?";
        i += 3;
      } else {
        result += ".*";
        i += 2;
      }
    } else if (ch === "*") {
      result += "[^/]*";
      i += 1;
    } else if (ch === "?") {
      result += "[^/]";
      i += 1;
    } else {
      result += REGEX_META.test(ch) ? `\\${ch}` : ch;
      i += 1;
    }
  }
  return { source: result, consumed: i };
}

function globToRegexSource(pattern: string): string {
  return scanGlob(pattern).source;
}

interface BraceAlternation {
  before: string;
  alternatives: string;
  after: string;
}

/**
 * Splits a glob with one balanced brace group containing at least two
 * alternatives and no other braces. The alternatives are split at commas
 * only when the regex needs compiling.
 */
function parseBraceAlternation(glob: string): BraceAlternation | undefined {
  const open = glob.indexOf("{");
  const close = glob.indexOf("}");
  if (open < 0 || close < open || glob.includes("{", open + 1) || glob.includes("}", close + 1)) {
    return undefined;
  }
  const alternatives = glob.slice(open + 1, close);
  if (!alternatives.includes(",")) {
    return undefined;
  }
  const before = glob.slice(0, open);
  const after = glob.slice(close + 1);
  return { before, alternatives, after };
}

function regexAlternatives(sources: string[]): string {
  return sources.length === 1 ? sources[0]! : `(?:${sources.join("|")})`;
}

/**
 * Shares the fixed parts of a brace alternation without splitting a wildcard
 * token at a brace. The last two characters of the prefix can join a branch.
 * Each branch can consume zero, one or two characters of the suffix, so there
 * are at most three different suffixes to compile.
 */
function braceAlternationRegexSource({ before, alternatives, after }: BraceAlternation): string {
  const prefix = scanGlob(before, Math.max(0, before.length - 2));
  const prefixTail = before.slice(prefix.consumed);
  const suffixLookahead = after.slice(0, 2);
  const branchesBySuffix: string[][] = [[], [], []];
  for (const alternative of alternatives.split(",")) {
    const branch = prefixTail + alternative;
    const { source, consumed } = scanGlob(branch + suffixLookahead, branch.length);
    branchesBySuffix[consumed - branch.length]!.push(source);
  }

  const branches: string[] = [];
  for (const [consumed, sources] of branchesBySuffix.entries()) {
    if (sources.length > 0) {
      branches.push(regexAlternatives(sources) + globToRegexSource(after.slice(consumed)));
    }
  }
  return prefix.source + regexAlternatives(branches);
}

function cachedGlobRegex(cache: Map<string, RegExp>, pattern: string, build: () => string): RegExp {
  const cached = cache.get(pattern);
  if (cached) {
    cache.delete(pattern);
    cache.set(pattern, cached);
    return cached;
  }
  return rememberCachedRegex(cache, pattern, new RegExp(`^${build()}$`));
}

function buildGlobRegex(pattern: string): RegExp {
  return cachedGlobRegex(GLOB_REGEX_CACHE, pattern, () => globToRegexSource(pattern));
}

/**
 * The exact fileGlob check of one search call in one reading of the glob.
 * A simple reading has no `budget` and tests each path directly with `regex`;
 * a complex reading tests paths only in batches within the call's glob budget.
 */
type PathGlob = { regex: RegExp; budget?: RegexBudget };

/**
 * A glob reading with this many variable-width wildcards or more is complex.
 * With at most two, the compiled glob backtracks at most quadratically in the
 * path length, which stays in microseconds on indexed paths; with more, one
 * path that does not match can take seconds.
 */
const COMPLEX_GLOB_WILDCARDS = 3;

/**
 * The variable-width wildcards of a glob, `**` + `/`, `**` and `*`, counted as
 * globToRegexSource reads them. `?` matches one character and does not count.
 */
function variableWidthWildcardCount(glob: string): number {
  let count = 0;
  let i = 0;
  while (i < glob.length) {
    if (glob[i] !== "*") {
      i += 1;
    } else {
      count += 1;
      i += glob[i + 1] !== "*" ? 1 : glob[i + 2] === "/" ? 3 : 2;
    }
  }
  return count;
}

/** For each path, whether a complex reading selects it, tested in one batch within its budget. */
function selectInBudget(glob: Required<PathGlob>, paths: readonly string[]): boolean[] {
  return paths.length === 0 ? [] : glob.budget.run(() => paths.map((path) => glob.regex.test(path)));
}

/**
 * The index of the first path a complex reading selects, or -1, tested in one
 * batch within its budget; no path after that one is tested.
 */
function findFirstInBudget(glob: Required<PathGlob>, paths: readonly string[]): number {
  return paths.length === 0 ? -1 : glob.budget.run(() => paths.findIndex((path) => glob.regex.test(path)));
}

function isBudgeted(glob: PathGlob | undefined): glob is Required<PathGlob> {
  return glob?.budget !== undefined;
}

/**
 * The literal reading of a normalized glob, in which every brace is a literal
 * character. A complex reading is compiled and tests paths within the call's
 * glob budget; a simple one tests them directly.
 */
function literalGlobReading(glob: string, globBudget: RegexBudget): PathGlob {
  if (variableWidthWildcardCount(glob) < COMPLEX_GLOB_WILDCARDS) {
    return { regex: buildGlobRegex(glob) };
  }
  return { regex: globBudget.run(() => buildGlobRegex(glob)), budget: globBudget };
}

/**
 * The reading of a normalized glob as brace alternation, or undefined when it
 * has none. Such a reading is always complex: parsing, compilation and
 * every path test run within the call's glob budget.
 */
function alternationGlobReading(
  glob: string,
  globBudget: RegexBudget
): PathGlob | undefined {
  if (!glob.includes("{")) {
    return undefined;
  }
  const regex = globBudget.run(() => {
    const alternation = parseBraceAlternation(glob);
    return alternation && cachedGlobRegex(
      GLOB_ALTERNATION_REGEX_CACHE, glob, () => braceAlternationRegexSource(alternation)
    );
  });
  return regex && { regex, budget: globBudget };
}

/**
 * The search scope with the reading of its fileGlob settled once, by the scope
 * probe: `fileGlobAlternation` is true when the brace group reads as alternation.
 * `fileGlobTest` is the exact check of that reading, set whenever `fileGlob` is.
 */
interface FileGlobReading {
  fileGlobAlternation?: boolean;
  fileGlobTest?: PathGlob;
}

type ResolvedScope = SearchScope & FileGlobReading;

/** The exact fileGlob check of a scope in the reading the search settled on. */
function scopePathGlob(scope: ResolvedScope | undefined): PathGlob | undefined {
  if (!scope?.fileGlob) {
    return undefined;
  }
  if (!scope.fileGlobTest) {
    throw new Error("A search scope with a fileGlob reached a path filter without its settled reading.");
  }
  return scope.fileGlobTest;
}

/**
 * Tests the package prefix and then the glob, path by path. A caller with a
 * complex reading runs this test inside the glob budget.
 */
function directScopeTest(packagePrefix: string | undefined, glob: PathGlob | undefined): (filePath: string) => boolean {
  return (filePath) => checkPackagePrefix(filePath, packagePrefix) && (!glob || glob.regex.test(filePath));
}

/**
 * The scope test of `paths` under a complex reading: the reading tests, in one
 * batch, the paths packagePrefix passes, and the returned test answers for
 * those paths from that batch.
 */
function budgetedScopeTest(
  paths: readonly string[],
  packagePrefix: string | undefined,
  glob: Required<PathGlob>
): (filePath: string) => boolean {
  const prefixed = paths.filter((filePath) => checkPackagePrefix(filePath, packagePrefix));
  const selected = selectInBudget(glob, prefixed);
  const inScope = new Set(prefixed.filter((_, index) => selected[index]));
  return (filePath) => inScope.has(filePath);
}

/**
 * The text of a normalized glob before its first wildcard, which every path the
 * glob selects starts with. Under alternation it also ends at the `{`.
 */
function globLiteralPrefix(glob: string, alternation: boolean): string {
  const wildcardIndex = glob.search(alternation ? /[*?{]/ : /[*?]/);
  return wildcardIndex < 0 ? glob : glob.slice(0, wildcardIndex);
}

function globToSqlLike(pattern: string): string {
  let result = "";
  for (const char of pattern) {
    if (char === "*") {
      result += "%";
      continue;
    }
    if (char === "?") {
      result += "_";
      continue;
    }
    if (char === "%" || char === "_" || char === "\\") {
      result += `\\${char}`;
      continue;
    }
    result += char;
  }
  return result;
}

/**
 * The LIKE filter of a symbol candidate query for a glob without `**`.
 * For alternation and for a budgeted literal glob, use only the literal
 * prefix, a superset of the selected paths that SQLite can test without
 * backtracking over the glob's wildcards.
 */
function symbolFilePathLike(glob: string, alternation: boolean, prefixOnly: boolean): string | undefined {
  if (!alternation && !prefixOnly) {
    return globToSqlLike(glob);
  }
  const prefix = globLiteralPrefix(glob, alternation);
  return prefix ? `${globToSqlLike(prefix)}%` : undefined;
}

function packagePrefixPath(packagePrefix: string): string {
  return `${packagePrefix.replace(/\.+/g, "/").replace(/\/+$/, "")}/`;
}

function checkPackagePrefix(filePath: string, packagePrefix?: string): boolean {
  if (!packagePrefix) {
    return true;
  }

  return normalizePathStyle(filePath).startsWith(packagePrefixPath(packagePrefix));
}

/**
 * A literal file_path prefix every path accepted by the scope starts with, or
 * undefined when the scope implies none. The indexed candidate query matches it
 * with an ASCII case-insensitive LIKE, a superset of checkPackagePrefix and the
 * glob regex (indexed paths are stored with `/` separators), so both exact
 * checks still run on every candidate.
 */
function indexedScopePathPrefix(scope: ResolvedPathScope | undefined): string | undefined {
  const packagePath = scope?.packagePrefix ? packagePrefixPath(scope.packagePrefix) : undefined;
  let globPath: string | undefined;
  if (scope?.fileGlob) {
    globPath = globLiteralPrefix(normalizePathStyle(scope.fileGlob), scope.fileGlobAlternation === true) || undefined;
  }
  if (packagePath && globPath) {
    // Keep the longer when one extends the other; otherwise either is a superset.
    return globPath.startsWith(packagePath) ? globPath : packagePath;
  }
  return packagePath ?? globPath;
}

type PathScope = Pick<SearchScope, "packagePrefix" | "fileGlob">;
type ResolvedPathScope = PathScope & Pick<FileGlobReading, "fileGlobAlternation">;

const SCOPE_PROBE_PAGE_SIZE = 1000;

/**
 * The caller's path filters, or undefined when it sets neither. An empty or
 * whitespace-only value counts as absent, as the indexed symbol query treats a
 * packagePrefix.
 */
function callerPathScope(scope: SearchScope | undefined): PathScope | undefined {
  const packagePrefix = scope?.packagePrefix?.trim() ? scope.packagePrefix : undefined;
  const fileGlob = scope?.fileGlob?.trim() ? scope.fileGlob : undefined;
  if (!packagePrefix && !fileGlob) {
    return undefined;
  }
  return {
    ...(packagePrefix ? { packagePrefix } : {}),
    ...(fileGlob ? { fileGlob } : {})
  };
}

/** Lower-cases A-Z only, the case folding of SQLite LIKE. */
function asciiLowerCase(value: string): string {
  return value.replace(/[A-Z]+/g, (run) => run.toLowerCase());
}

/**
 * True when at least one indexed file path of the artifact passes `scope`. Every
 * intent applies packagePrefix and fileGlob to file paths, so when no path passes
 * no search can return a hit. packagePrefix is compared ignoring ASCII case: the
 * indexed symbol query applies it only through SQLite LIKE, so a case-sensitive
 * test would rule out paths that symbol search still returns. The LIKE prefix
 * from indexedScopePathPrefix narrows the walk to a superset of both filters,
 * and the walk stops at the first passing path. `glob` is the check of the
 * fileGlob reading being probed.
 */
function anyIndexedPathInScope(
  svc: SourceService,
  artifactId: string,
  scope: ResolvedPathScope,
  glob: PathGlob | undefined
): boolean {
  const packagePath = scope.packagePrefix ? asciiLowerCase(packagePrefixPath(scope.packagePrefix)) : undefined;
  const likePrefix = indexedScopePathPrefix(scope);
  let cursor: string | undefined;
  do {
    const page = svc.filesRepo.listFiles(artifactId, {
      limit: SCOPE_PROBE_PAGE_SIZE,
      cursor,
      ...(likePrefix ? { prefix: likePrefix } : {})
    });
    svc.metrics.recordSearchDbRoundtrip();
    if (isBudgeted(glob)) {
      const prefixed = packagePath
        ? page.items.filter((filePath) => asciiLowerCase(filePath).startsWith(packagePath))
        : page.items;
      if (findFirstInBudget(glob, prefixed) >= 0) {
        return true;
      }
    } else {
      for (const filePath of page.items) {
        if ((!packagePath || asciiLowerCase(filePath).startsWith(packagePath)) && (!glob || glob.regex.test(filePath))) {
          return true;
        }
      }
    }
    cursor = page.nextCursor;
  } while (cursor);
  return false;
}

/**
 * Runs the scope probe and settles how this search reads the caller's fileGlob.
 * The literal reading wins whenever it matches an indexed path, so a glob that
 * matched before searches exactly as before; only a glob with one brace group
 * whose literal reading matches nothing is probed again as alternation.
 * Undefined when neither reading matches an indexed path. `fileGlobTest` is
 * the check of the settled reading, built within `globBudget` when complex.
 */
function probeScopeReading(
  svc: SourceService,
  artifactId: string,
  scope: PathScope,
  globBudget: RegexBudget
): FileGlobReading | undefined {
  const glob = scope.fileGlob ? normalizePathStyle(scope.fileGlob) : undefined;
  const literal = glob === undefined ? undefined : literalGlobReading(glob, globBudget);
  if (anyIndexedPathInScope(svc, artifactId, scope, literal)) {
    return literal ? { fileGlobTest: literal } : {};
  }
  const alternation = glob === undefined ? undefined : alternationGlobReading(glob, globBudget);
  if (
    alternation &&
    anyIndexedPathInScope(svc, artifactId, { ...scope, fileGlobAlternation: true }, alternation)
  ) {
    return { fileGlobAlternation: true, fileGlobTest: alternation };
  }
  return undefined;
}

function buildSearchCursorContext(input: {
  artifactId: string;
  query: string;
  intent: SearchIntent;
  match: SearchMatch;
  queryMode: QueryMode;
  scope: SearchScope | undefined;
}): string {
  return JSON.stringify({
    artifactId: input.artifactId,
    query: input.query,
    intent: input.intent,
    match: input.match,
    queryMode: input.queryMode,
    packagePrefix: input.scope?.packagePrefix ?? "",
    fileGlob: input.scope?.fileGlob ?? "",
    symbolKind: input.scope?.symbolKind ?? ""
  });
}

function toLower(value: string): string {
  return value.toLocaleLowerCase();
}

/**
 * An unscoped flag group such as `(?i)`. Support for scoped modifiers depends
 * on the JavaScript engine. A search already ignores case.
 */
const UNSCOPED_FLAG_GROUP = /\(\?-?[A-Za-z]+(?:-[A-Za-z]+)?\)/;

export function compileSearchRegex(query: string, intent: SearchIntent): RegExp {
  if (query.length > MAX_REGEX_QUERY_LENGTH) {
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: `Regex query exceeds max length of ${MAX_REGEX_QUERY_LENGTH} characters.`,
      details: {
        queryLength: query.length,
        maxLength: MAX_REGEX_QUERY_LENGTH,
        nextAction:
          `Shorten the regular expression to at most ${MAX_REGEX_QUERY_LENGTH} characters. ` +
          "If it contains alternatives, split them across several search-class-source calls. " +
          "Regular expressions ignore case and have no implicit anchors." +
          (intent === "text" ? " Include a declaration modifier such as `public` only when filtering by it." : "")
      }
    });
  }
  const flags = "i";
  try {
    return new RegExp(query, flags);
  } catch (caught) {
    // The engine writes `Invalid regular expression: /<pattern>/<flags>: <reason>`;
    // the reason is cut after the known prefix, since the pattern may hold ": ".
    const enginePrefix = `Invalid regular expression: /${query}/${flags}: `;
    const engineMessage = caught instanceof Error ? caught.message : "";
    const reason = engineMessage.startsWith(enginePrefix) ? engineMessage.slice(enginePrefix.length).trim() : "";
    throw createError({
      code: ERROR_CODES.INVALID_INPUT,
      message: reason ? `Invalid regex query: ${reason.replace(/\.$/, "")}.` : "Invalid regex query.",
      details: {
        query,
        nextAction:
          "Put a backslash before each character with a regex meaning that should match literally, " +
          "such as `(`, `)`, `[`, `{`, `.`, `*`, `+`, `?` and `|`, " +
          'or search the query as written with match: "contains" in place of "regex". ' +
          "Regular expressions ignore case and have no implicit anchors." +
          (reason === "Invalid group" && UNSCOPED_FLAG_GROUP.test(query)
            ? " Standalone inline flags such as `(?i)` are not supported; matching already ignores case."
            : "")
      }
    });
  }
}

function findMatchIndex(target: string, query: string, match: SearchMatch, pattern?: RegExp): number {
  if (!query) {
    return -1;
  }

  if (match === "regex") {
    if (!pattern) {
      return -1;
    }
    pattern.lastIndex = 0;
    const result = pattern.exec(target);
    return result?.index ?? -1;
  }

  if (match === "exact") {
    return target === query ? 0 : -1;
  }

  const normalizedTarget = toLower(target);
  const normalizedQuery = toLower(query);

  if (match === "prefix") {
    return normalizedTarget.startsWith(normalizedQuery) ? 0 : -1;
  }

  return normalizedTarget.indexOf(normalizedQuery);
}

// Case folding may expand or contract a line. Keep the folded index for ranking,
// but locate the displayed line in the original source. Both preserve LF.
function originalLineOffset(content: string, searched: string) {
  let start = 0;
  let end = searched.indexOf("\n");
  return (index: number): number => {
    while (end !== -1 && end < index) {
      start = content.indexOf("\n", start) + 1;
      end = searched.indexOf("\n", end + 1);
    }
    return start;
  };
}

function searchText(content: string, match: SearchMatch): string {
  return match === "exact" || match === "regex" ? content : toLower(content);
}

function firstContentMatch(content: string, query: string, match: SearchMatch, pattern?: RegExp) {
  const searched = searchText(content, match);
  const index = contentMatchScanner(searched, query, match, pattern)(0);
  const offset = index < 0 || searched.length === content.length ? index : originalLineOffset(content, searched)(index);
  return { index, offset };
}

export function findContentMatchIndex(content: string, query: string, match: SearchMatch, pattern?: RegExp): number {
  return firstContentMatch(content, query, match, pattern).index;
}

function scoreSymbolMatch(match: SearchMatch, index: number, symbolKind: SymbolKind): number {
  const matchBase =
    match === "exact" ? 350 : match === "prefix" ? 310 : match === "contains" ? 270 : 250;
  const kindBonus =
    symbolKind === "class" || symbolKind === "interface" || symbolKind === "record"
      ? 25
      : symbolKind === "enum"
        ? 20
        : symbolKind === "method"
          ? 15
          : 8;

  return matchBase + kindBonus + Math.max(0, 80 - Math.min(80, index));
}

function scoreTextMatch(match: SearchMatch, index: number): number {
  const matchBase = match === "exact" ? 280 : match === "prefix" ? 250 : match === "contains" ? 220 : 200;
  return matchBase + Math.max(0, 90 - Math.min(90, Math.floor(index / 2)));
}

function scorePathMatch(match: SearchMatch, index: number): number {
  const matchBase = match === "exact" ? 260 : match === "prefix" ? 230 : match === "contains" ? 210 : 190;
  return matchBase + Math.max(0, 100 - Math.min(100, index));
}

const SHELL_WARNING_NAMED_JARS = 3;

/** The Maven group and name of the Fabric API umbrella, a shell whose modules also resolve one by one. */
export const FABRIC_API_GROUP = "net.fabricmc.fabric-api";
const FABRIC_API_UMBRELLA = "fabric-api";

/**
 * Whether the artifact is the Fabric API umbrella, told by the Maven
 * coordinate it was resolved through (a `dependency` or `coordinate` target
 * records it; a `jar` target does not). The warning offers module targets
 * only when dependency targets are enabled.
 */
function isFabricApiUmbrella(artifact: ArtifactRow): boolean {
  if (dependencyTargetsDisabled()) return false;
  const coordinate = artifact.coordinate ?? artifact.provenance?.resolvedFrom?.coordinate;
  const [group, name] = (coordinate ?? "").split(":").map((part) => part.trim());
  return group === FABRIC_API_GROUP && name === FABRIC_API_UMBRELLA;
}

/** The name and exact Maven version encoded in a standard Fabric API module filename. */
function fabricModuleSpec(fileName: string): string | undefined {
  const match = /^(fabric-[a-z0-9]+(?:-[a-z0-9]+)*?)-(\d+\.\d+\.\d+[A-Za-z0-9._+-]*)\.jar$/.exec(fileName);
  if (!match) return undefined;
  const [, name, version] = match;
  return isSafeMavenSegment(name, "artifactId") && isSafeMavenVersionToken(version) ? `${name}:${version}` : undefined;
}

const SHELL_WARNING_OPENING =
  "This artifact is a Jar-in-Jar shell: its own index holds none of the bundled classes, so this search cannot find them.";

export const FABRIC_UMBRELLA_WARNING_OPENING = `${SHELL_WARNING_OPENING} It is the Fabric API umbrella.`;
export const FABRIC_MODULE_SEARCH_WARNING_OPENING =
  `${FABRIC_UMBRELLA_WARNING_OPENING} Search one bundled module through a dependency target with group "${FABRIC_API_GROUP}", ` +
  "using name and an explicit version from one of these name:version pairs:";

/**
 * The warning for a search of a Jar-in-Jar shell. The Fabric API umbrella
 * lists its versioned modules and the filenames of the other jars.
 */
function shellJarWarning(artifact: ArtifactRow): string {
  const bundled = artifact.provenance?.nestedJars ?? [];
  if (bundled.length > 0 && isFabricApiUmbrella(artifact)) {
    const modules: string[] = [];
    const otherJars: string[] = [];
    for (const entry of bundled) {
      const fileName = entry.slice(entry.lastIndexOf("/") + 1);
      const module = fabricModuleSpec(fileName);
      if (module !== undefined) modules.push(module);
      else otherJars.push(JSON.stringify(fileName));
    }
    const opening = modules.length > 0
      ? `${FABRIC_MODULE_SEARCH_WARNING_OPENING} ${modules.join(", ")}.`
      : FABRIC_UMBRELLA_WARNING_OPENING;
    const otherNote = otherJars.length > 0 ? ` Other bundled jars: ${otherJars.join(", ")}.` : "";
    return `${opening}${otherNote} Use find-class on this artifact to find a class by name; ` +
      "get-class-source and get-class-members read a found class from its nested jar, and the artifactId " +
      "that get-class-source then returns covers that one nested jar only.";
  }
  const named = bundled.slice(0, SHELL_WARNING_NAMED_JARS).map((entry) => `"${entry}"`).join(", ");
  const bundledNote = bundled.length === 0
    ? ""
    : bundled.length > SHELL_WARNING_NAMED_JARS
      ? ` It bundles ${bundled.length} jars, including ${named}.`
      : ` It bundles ${named}.`;
  return `${SHELL_WARNING_OPENING}${bundledNote} Use find-class on this artifact to search the bundled class inventories; get-class-source and get-class-members read a found class from its nested jar, and the artifactId that get-class-source then returns covers that one nested jar only.`;
}

/**
 * A `searchClassSource` request. `classNameForm: "binary"` reports in a symbol
 * hit's `qualifiedName` the binary name (`a.b.Outer$Inner`) of the class the
 * declaration belongs to: a type's own name, or the type that directly
 * declares a field or method. The name is left out when the source does not
 * establish it (a declaration in a local or anonymous-body class). The default
 * keeps the indexed row's name, the file's top-level class.
 *
 * `matchesPerFile` makes each content hit of a text search also carry
 * `matchCount`, the number of distinct lines of its file on which the query
 * matches, and `matches`, the first `matchesPerFile` of those lines in line
 * order. Without it a content hit reports its first matching line only.
 */
export type SearchClassSourceRequest = SearchClassSourceInput & {
  classNameForm?: "binary";
  matchesPerFile?: number;
  /** The catalog validates the original query before resolving its target. */
  originalRegex?: RegExp;
};

/** One line of a file on which a text query matches, as a content hit reports its first one. */
export type ContentLineMatch = {
  line: number;
  context: string;
  enclosingSymbol?: EnclosingSymbol;
};

/** A hit of a request with `matchesPerFile`; see `SearchClassSourceRequest`. */
export type SearchHitWithMatches = SearchSourceHit & {
  matchCount?: number;
  matches?: ContentLineMatch[];
};

/** Rewrites the page's symbol hits to the binary names of their declaring classes; see `SearchClassSourceRequest`. */
function nameDeclaringClasses(svc: SourceService, artifactId: string, page: SearchSourceHit[]): void {
  const namesByFile = new Map<string, DeclarationClassName[] | undefined>();
  for (const hit of page) {
    const symbol = hit.symbol;
    const topLevelClassName = symbol?.qualifiedName;
    if (symbol === undefined || topLevelClassName === undefined) {
      continue;
    }
    // The row of the file's own top-level type already carries its name.
    if (TYPE_SYMBOL_KINDS.includes(symbol.symbolKind) && topLevelClassName.split(".").at(-1) === symbol.symbolName) {
      continue;
    }
    if (!namesByFile.has(hit.filePath)) {
      const row = svc.filesRepo.getFileContent(artifactId, hit.filePath);
      const packagePrefix = topLevelClassName.slice(0, topLevelClassName.lastIndexOf(".") + 1);
      namesByFile.set(hit.filePath, row ? declarationClassNames(hit.filePath, row.content, packagePrefix) : undefined);
    }
    const declared = namesByFile.get(hit.filePath)?.find((entry) =>
      entry.line === symbol.line && entry.symbolName === symbol.symbolName && entry.symbolKind === symbol.symbolKind
    );
    const { qualifiedName: _topLevel, ...unnamed } = symbol;
    hit.symbol = declared?.className !== undefined ? { ...unnamed, qualifiedName: declared.className } : unnamed;
  }
}

export async function searchClassSource(svc: SourceService, input: SearchClassSourceRequest): Promise<SearchClassSourceOutput> {
  const startedAt = performance.now();
  try {
    const artifact = await getIndexedArtifact(svc, input.artifactId);
    const originalQuery = input.query.trim();
    if (!originalQuery) {
      const reportedMapping = svc.reportedArtifactNamespace(artifact);
      return {
        hits: [],
        mappingApplied: reportedMapping,
        returnedNamespace: reportedMapping,
        artifactContents: svc.buildArtifactContentsSummary({
          origin: artifact.origin,
          sourceJarPath: artifact.sourceJarPath,
          isDecompiled: artifact.isDecompiled,
          qualityFlags: artifact.qualityFlags
        })
      };
    }

    const intent = normalizeIntent(input.intent);
    const match = normalizeMatch(input.match);

    const artifactMapping = artifact.mappingApplied ?? "obfuscated";
    const reportedNamespace = svc.reportedArtifactNamespace(artifact);
    const searchWarnings: string[] = [];
    const isShellJar = artifact.qualityFlags.includes("shell-jar");
    if (isShellJar) {
      searchWarnings.push(shellJarWarning(artifact));
    }
    let translatedInfo: SearchClassSourceOutput["translatedQuery"];
    let query = originalQuery;
    let translationPackagePrefix: string | undefined;
    const prepareSymbolQuery = (name: string): void => {
      const lastDot = name.lastIndexOf(".");
      query = name.slice(lastDot + 1);
      if (lastDot >= 0 && !input.scope?.packagePrefix) {
        translationPackagePrefix = name.slice(0, lastDot);
      }
    };
    // Even in regex mode a qualified name is translated. Empty segments
    // (as in "." or "get..Value") can only be part of the expression.
    const qualifiedQuery = intent === "symbol" && /^[\w$]+(?:\.[\w$]+)+$/.test(originalQuery);
    const identityQuery = qualifiedQuery && input.queryNamespace !== undefined && (
      input.queryNamespace === artifactMapping || (
        isProvenUnobfuscatedArtifact(svc, artifact) &&
        ((input.queryNamespace === "mojang" && artifactMapping === "obfuscated")
          || (input.queryNamespace === "obfuscated" && artifactMapping === "mojang"))
      )
    );
    if (identityQuery) {
      prepareSymbolQuery(originalQuery);
    }

    if (
      input.queryNamespace
      && input.queryNamespace !== artifactMapping
      && !artifact.version
      && !identityQuery
    ) {
      searchWarnings.push(
        `queryNamespace=${input.queryNamespace} could not be applied because the artifact has no version recorded; namespace translation requires a version. Running literal search in ${reportedNamespace} instead.`
      );
    }

    if (
      input.queryNamespace
      && input.queryNamespace !== artifactMapping
      && artifact.version
      && !identityQuery
    ) {
      if (qualifiedQuery) {
        try {
          const translated = await svc.mappingService.findMapping({
            version: artifact.version,
            kind: "class",
            name: originalQuery,
            sourceMapping: input.queryNamespace,
            targetMapping: artifactMapping,
            sourcePriority: input.sourcePriority,
            gradleUserHome: input.gradleUserHome,
            signatureMode: "name-only",
            maxCandidates: 5
          });
          if (translated.resolved === true && translated.resolvedSymbol) {
            const resolvedName = translated.resolvedSymbol.symbol
              ?? translated.resolvedSymbol.name;
            if (resolvedName) {
              if (resolvedName !== originalQuery) {
                translatedInfo = {
                  original: originalQuery,
                  translated: resolvedName,
                  fromNamespace: input.queryNamespace,
                  toNamespace: artifactMapping
                };
              }
              prepareSymbolQuery(resolvedName);
            }
          } else if (translated.status === "ambiguous") {
            const candidateCount = translated.candidateCount ?? translated.candidates?.length ?? 0;
            searchWarnings.push(
              `queryNamespace=${input.queryNamespace}: translation for "${originalQuery}" was ambiguous (${candidateCount} candidates); running literal search instead. Narrow the query with a more specific FQCN or call find-mapping directly.`
            );
          } else if (translated.status === "not_found") {
            searchWarnings.push(
              `queryNamespace=${input.queryNamespace}: no ${reportedNamespace} mapping found for "${originalQuery}"; running literal search instead.`
            );
          } else if (translated.status === "mapping_unavailable") {
            searchWarnings.push(
              `queryNamespace=${input.queryNamespace}: mapping data unavailable for version ${artifact.version}; running literal search instead.`
            );
          } else {
            searchWarnings.push(
              `queryNamespace=${input.queryNamespace}: could not translate "${originalQuery}" to ${reportedNamespace}; running literal search instead.`
            );
          }
        } catch (caughtError) {
          searchWarnings.push(
            `queryNamespace=${input.queryNamespace}: translation failed (${caughtError instanceof Error ? caughtError.message : String(caughtError)}); running literal search instead.`
          );
        }
      } else if (intent === "symbol") {
        searchWarnings.push(
          `queryNamespace=${input.queryNamespace} requires a fully-qualified class name for translation; running literal search in ${reportedNamespace} instead. Resolve "${originalQuery}" to an FQCN with find-class or find-mapping first.`
        );
      } else if (intent === "text" || intent === "path") {
        searchWarnings.push(
          `queryNamespace=${input.queryNamespace} has no effect when intent="${intent}" — ${intent} search is a literal match against the artifact's ${reportedNamespace} index. Use intent="symbol" for namespace translation.`
        );
      }
    }
    const searchLimitCap =
      match === "regex"
        ? Math.max(1, Math.min(svc.config.maxSearchHits, MAX_REGEX_RESULT_LIMIT))
        : svc.config.maxSearchHits;
    const scope: SearchScope | undefined = translationPackagePrefix
      ? { ...(input.scope ?? {}), packagePrefix: translationPackagePrefix }
      : input.scope;
    if (scope?.symbolKind && intent !== "symbol") {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: 'symbolKind filter is only supported when intent="symbol".'
      });
    }
    const limit = clampLimit(input.limit, 20, searchLimitCap);
    const regexPattern = match === "regex"
      ? (query === originalQuery ? input.originalRegex : undefined) ?? compileSearchRegex(query, intent)
      : undefined;
    // One budget for every regex batch of this call, a later page included.
    const regex: CallerRegex | undefined = regexPattern
      ? { pattern: regexPattern, budget: new RegexBudget(REGEX_BUDGET_NARROWING) }
      : undefined;
    const queryMode = input.queryMode ?? "auto";
    svc.metrics.recordSearchQueryMode(queryMode);
    const cursorContext = buildSearchCursorContext({
      artifactId: artifact.artifactId,
      query,
      intent,
      match,
      queryMode,
      scope
    });
    const decodedCursor = decodeSearchCursor(input.cursor);
    const cursor = decodedCursor?.contextKey === cursorContext ? decodedCursor : undefined;
    // A provided cursor that did not decode, or whose context key does not match
    // this query, is silently dropped and the scan restarts from page one. Flag
    // it so callers do not assume they are continuing a previous page.
    const cursorIgnored = input.cursor != null && cursor == null;
    // Checked against the caller's scope, not one the namespace translation derived.
    // When no indexed path passes it, no intent can return a hit, so no search runs.
    const pathScope = callerPathScope(input.scope);
    // One budget for every path test of a complex fileGlob in this call, the
    // probe included, separate from the budget of the query's regex.
    const globBudget = new RegexBudget(fileGlobBudgetExceededError);
    const scopeReading = pathScope ? probeScopeReading(svc, artifact.artifactId, pathScope, globBudget) : {};
    const scopeMatchesNoPath = scopeReading === undefined;
    // Every glob consumer below reads the fileGlob the way the probe settled.
    const searchScope: ResolvedScope | undefined = scope?.fileGlob && scopeReading
      ? {
          ...scope,
          ...scopeReading,
          // A blank fileGlob is no caller scope, so the probe left it unread.
          fileGlobTest: scopeReading.fileGlobTest ?? literalGlobReading(normalizePathStyle(scope.fileGlob), globBudget)
        }
      : scope;
    if (pathScope && scopeMatchesNoPath && !isShellJar) {
      // A shell's index is empty, and its own warning already says why.
      searchWarnings.push(unmatchedScopeWarning(pathScope, Boolean(artifact.binaryJarPath)));
    }
    let accumulator = createSearchHitAccumulator(limit, cursor);
    const indexedSearchEnabled = svc.config.indexedSearchEnabled !== false;
    if (match === "regex" && !scopeMatchesNoPath) {
      svc.metrics.recordSearchRegexFallback();
    }
    const intentStartedAt = performance.now();

    // The content that verified each content hit, held only while the accumulator holds
    // the hit, so the returned page's enclosing declarations need no second read.
    const hitContents = new WeakMap<SearchSourceHit, string>();
    const recordHit = (hit: SearchSourceHit, content?: string): void => {
      accumulator.add(hit);
      if (content !== undefined) {
        hitContents.set(hit, content);
      }
    };
    const recordWarning = (warning: string): void => {
      searchWarnings.push(warning);
    };
    const tokenOnlyTextIntent = intent === "text" && queryMode === "token";
    let indexedWindowFull = false;
    const runFullScan = (): void => {
      if (intent === "path") {
        searchPathIntent(svc, artifact.artifactId, query, match, searchScope, regex, recordHit);
      } else {
        searchTextIntent(svc, artifact.artifactId, query, match, searchScope, regex, recordHit, recordWarning);
      }
    };
    if (scopeMatchesNoPath) {
      // Skipped: the page stays empty and records no search-path metrics.
    } else if (intent === "symbol") {
      indexedWindowFull = searchSymbolIntent(svc, artifact.artifactId, query, match, searchScope, regex, recordHit);
    } else if (queryMode === "literal" && intent === "text") {
      svc.metrics.recordSearchFallback();
      searchTextIntent(svc, artifact.artifactId, query, match, searchScope, regex, recordHit, recordWarning);
    } else if (!indexedSearchEnabled) {
      svc.metrics.recordIndexedDisabled();
      if (tokenOnlyTextIntent && !isShellJar) searchWarnings.push(TOKEN_INDEX_DISABLED);
      if (!tokenOnlyTextIntent) {
        svc.metrics.recordSearchFallback();
        runFullScan();
      }
    } else if (match !== "regex") {
      // packagePrefix and a fileGlob's literal directory prefix narrow the indexed
      // candidate query (see indexedScopePathPrefix); both scope filters are also
      // checked exactly on every candidate.
      try {
        if (intent === "path") {
          const outcome = searchPathIntentIndexed(svc, artifact.artifactId, query, match, searchScope, recordHit);
          indexedWindowFull = outcome.windowFull;
          if (outcome.containedButNoneStarted) {
            searchWarnings.push(pathPrefixMissWarning(query));
          }
        } else {
          const outcome = searchTextIntentIndexed(svc, artifact.artifactId, query, match, searchScope, recordHit);
          indexedWindowFull = outcome.windowFull;
          // A shell's index is empty, and its own warning already says why.
          if (!outcome.windowFull && outcome.noCandidateInScope && queryMode === "auto" && !isShellJar) {
            searchWarnings.push(noTokenMatchWarning(query));
          }
        }
        svc.metrics.recordSearchIndexedHit();
      } catch (caughtError) {
        // An exhausted fileGlob budget fails the call: a fallback scan would test
        // the same glob, and a token-only search would return an empty page.
        if (isFileGlobBudgetExceededError(caughtError)) {
          throw caughtError;
        }
        // A token-only search has no full-scan fallback, so swallowing a damaged
        // index here would return an empty page indistinguishable from "no
        // matches". Surface it so the call fails and the cache is rechecked.
        if (tokenOnlyTextIntent && isRawSqliteCorruptionError(caughtError)) {
          throw caughtError;
        }
        // A later read can fail after earlier batches have already produced hits.
        accumulator = createSearchHitAccumulator(limit, cursor);
        if (tokenOnlyTextIntent) {
          if (!isShellJar) searchWarnings.push(TOKEN_INDEX_FAILED);
        } else {
          svc.metrics.recordSearchFallback();
        }
        log("warn", "search.indexed_fallback", {
          artifactId: artifact.artifactId,
          intent,
          match,
          reason: caughtError instanceof Error ? caughtError.message : String(caughtError)
        });
        if (!tokenOnlyTextIntent) {
          runFullScan();
        }
      }
    } else {
      if (!tokenOnlyTextIntent) {
        svc.metrics.recordSearchFallback();
        runFullScan();
      }
    }
    if (!scopeMatchesNoPath) {
      svc.metrics.recordSearchIntentDuration(intent, Math.round(performance.now() - intentStartedAt));
    }

    const finalizedHits = accumulator.finalize();
    const page: SearchSourceHit[] = finalizedHits.page;
    // Lines are listed for the returned page only, from the content its hits already hold.
    const matchesPerFile = intent === "text" ? input.matchesPerFile : undefined;
    const linePattern = matchesPerFile !== undefined && regexPattern
      ? new RegExp(regexPattern.source, `${regexPattern.flags}g`)
      : undefined;
    // Match the page in one regex batch. Build line numbers and contexts
    // outside the batch from the positions kept for display.
    const lineScans = matchesPerFile === undefined || page.length === 0 ? undefined : runRegexBatch(regex, () =>
      page.map((hit) => {
        const content = hitContents.get(hit);
        return content === undefined ? undefined : scanMatchingLines(content, query, match, linePattern, matchesPerFile);
      })
    );
    for (const [index, hit] of page.entries()) {
      const content = hitContents.get(hit);
      if (content === undefined) {
        continue;
      }
      if (lineScans !== undefined) {
        applyMatchingLines(hit, content, lineScans[index]!, svc.state.declarationLookups);
        continue;
      }
      const enclosingSymbol = findEnclosingSymbol(hit.filePath, content, hit.line!, svc.state.declarationLookups);
      if (enclosingSymbol) {
        hit.enclosingSymbol = enclosingSymbol;
      }
    }
    if (input.classNameForm === "binary") {
      nameDeclaringClasses(svc, artifact.artifactId, page);
    }
    // The cut is reported on the window's last page: the one without a next
    // cursor, whether or not the window's hits filled it.
    if (indexedWindowFull && !finalizedHits.nextCursorHit) {
      searchWarnings.push(
        intent === "symbol"
          ? indexedSymbolWindowWarning(indexedCandidateLimit(svc))
          : indexedCandidateWindowWarning(intent, indexedCandidateLimitForMatch(svc, match))
      );
    }
    svc.metrics.recordSearchRowsReturned(page.length);
    const nextCursor = finalizedHits.nextCursorHit
      ? encodeSearchCursor(finalizedHits.nextCursorHit, cursorContext)
      : undefined;

    svc.metrics.recordSearchTokenBytesReturned(
      Buffer.byteLength(JSON.stringify({ hits: page }), "utf8")
    );

    const reportedMapping = svc.reportedArtifactNamespace(artifact);
    return {
      hits: page,
      nextCursor,
      ...(cursorIgnored ? { cursorIgnored: true } : {}),
      mappingApplied: reportedMapping,
      returnedNamespace: reportedMapping,
      artifactContents: svc.buildArtifactContentsSummary({
        origin: artifact.origin,
        sourceJarPath: artifact.sourceJarPath,
        isDecompiled: artifact.isDecompiled,
        qualityFlags: artifact.qualityFlags
      }),
      ...(translatedInfo ? { translatedQuery: translatedInfo } : {}),
      ...(searchWarnings.length > 0 ? { warnings: searchWarnings } : {})
    };
  } finally {
    svc.metrics.recordDuration("search_duration_ms", Math.round(performance.now() - startedAt));
  }
}

/**
 * Runs a symbol search. Returns true when the indexed lookup read only its
 * candidate window while more symbols matched in the index, so the hits may
 * be incomplete.
 */
function searchSymbolIntent(
  svc: SourceService,
  artifactId: string,
  query: string,
  match: SearchMatch,
  scope: ResolvedScope | undefined,
  regex: CallerRegex | undefined,
  onHit: (hit: SearchSourceHit) => void
): boolean {
  const { hits: matchedSymbols, windowFull } = findSymbolHits(svc, artifactId, query, match, scope, regex);

  for (const item of matchedSymbols) {
    onHit({
      filePath: item.symbol.filePath,
      score: item.score,
      matchedIn: "symbol",
      reasonCodes: [`symbol_${match}`],
      symbol: {
        symbolKind: item.symbol.symbolKind as SymbolKind,
        symbolName: item.symbol.symbolName,
        qualifiedName: item.symbol.qualifiedName,
        line: item.symbol.line
      }
    });
  }
  return windowFull;
}

/** Finish processing each batch before allocating the next one, preserving candidate order. */
function forEachContentBatch(
  svc: SourceService,
  artifactId: string,
  paths: string[],
  visit: (rows: ReadonlyArray<{ filePath: string; content: string }>) => void
): void {
  const batchSize = 100;
  const readBatch = (batch: string[]): void => {
    const rows = svc.filesRepo.getFileContentsByPaths(artifactId, batch);
    svc.metrics.recordSearchDbRoundtrip();
    svc.metrics.recordSearchRowsScanned(rows.length);
    visit(rows);
  };
  for (let i = 0; i < paths.length; i += batchSize) {
    readBatch(paths.slice(i, i + batchSize));
  }
}

function searchTextIntentIndexed(
  svc: SourceService,
  artifactId: string,
  query: string,
  match: SearchMatch,
  scope: ResolvedScope | undefined,
  onHit: (hit: SearchSourceHit, content: string) => void
): { windowFull: boolean; noCandidateInScope: boolean } {
  const candidateLimit = indexedCandidateLimitForMatch(svc, match);
  const pathPrefix = indexedScopePathPrefix(scope);
  const indexed = svc.filesRepo.searchFileCandidates(artifactId, {
    query,
    match,
    limit: candidateLimit,
    mode: "text",
    ...(pathPrefix ? { pathPrefix } : {})
  });
  svc.metrics.recordSearchDbRoundtrip(indexed.dbRoundtrips);
  svc.metrics.recordSearchRowsScanned(indexed.scannedRows);

  if (indexed.items.length === 0) {
    svc.metrics.recordSearchIndexedZeroShortcircuit();
    return { windowFull: false, noCandidateInScope: true };
  }

  const globFilter = scopePathGlob(scope);
  const prefixedPaths = indexed.items
    .filter((candidate) => candidate.matchedIn !== "path")
    .map((candidate) => candidate.filePath)
    .filter((filePath) => checkPackagePrefix(filePath, scope?.packagePrefix));
  const candidatePaths = prefixedPaths.filter(isBudgeted(globFilter)
    ? budgetedScopeTest(prefixedPaths, undefined, globFilter)
    : (filePath) => !globFilter || globFilter.regex.test(filePath));

  forEachContentBatch(svc, artifactId, candidatePaths, (rows) => {
    for (const candidate of rows) {
      const { index, offset } = firstContentMatch(candidate.content, query, match);
      if (index < 0) continue;
      onHit({
        filePath: candidate.filePath,
        score: scoreTextMatch(match, index),
        matchedIn: "content",
        reasonCodes: ["content_match", `text_${match}`, "indexed"],
        ...contentMatchLocation(candidate.content, offset)
      }, candidate.content);
    }
  });
  // The candidates do not depend on the caller's cursor, so neither does this answer.
  return { windowFull: isCandidateWindowFull(indexed), noCandidateInScope: candidatePaths.length === 0 };
}

function searchPathIntentIndexed(
  svc: SourceService,
  artifactId: string,
  query: string,
  match: SearchMatch,
  scope: ResolvedScope | undefined,
  onHit: (hit: SearchSourceHit) => void
): { windowFull: boolean; containedButNoneStarted: boolean } {
  const candidateLimit = indexedCandidateLimitForMatch(svc, match);
  const pathPrefix = indexedScopePathPrefix(scope);
  const indexed = svc.filesRepo.searchFileCandidates(artifactId, {
    query,
    limit: candidateLimit,
    mode: "path",
    ...(pathPrefix ? { pathPrefix } : {})
  });
  svc.metrics.recordSearchDbRoundtrip(indexed.dbRoundtrips);
  svc.metrics.recordSearchRowsScanned(indexed.scannedRows);

  if (indexed.items.length === 0) {
    svc.metrics.recordSearchIndexedZeroShortcircuit();
    return { windowFull: false, containedButNoneStarted: false };
  }

  const globFilter = scopePathGlob(scope);
  const candidateRows: Array<{ filePath: string; pathIndex: number }> = [];
  const inScope = isBudgeted(globFilter)
    ? budgetedScopeTest(
        indexed.items.filter((candidate) => candidate.matchedIn !== "content").map((candidate) => candidate.filePath),
        scope?.packagePrefix,
        globFilter
      )
    : directScopeTest(scope?.packagePrefix, globFilter);

  for (const candidate of indexed.items) {
    if (candidate.matchedIn === "content") {
      continue;
    }

    if (!inScope(candidate.filePath)) {
      continue;
    }

    const pathIndex = findMatchIndex(candidate.filePath, query, match);
    if (pathIndex < 0) {
      continue;
    }

    candidateRows.push({
      filePath: candidate.filePath,
      pathIndex
    });
  }
  for (const candidate of candidateRows) {
    onHit({
      filePath: candidate.filePath,
      score: scorePathMatch(match, candidate.pathIndex),
      matchedIn: "path",
      reasonCodes: ["path_match", `path_${match}`, "indexed"]
    });
  }
  // Only an empty prefix search reads the examined candidates again.
  const containedButNoneStarted = match === "prefix" && candidateRows.length === 0
    && indexed.items.some((candidate) => candidate.matchedIn !== "content"
      && inScope(candidate.filePath)
      && findMatchIndex(candidate.filePath, query, "contains") >= 0);
  return { windowFull: isCandidateWindowFull(indexed), containedButNoneStarted };
}

/** Line number and surrounding lines of the match at `contentIndex`, as search-mod-source reports them. */
export function contentMatchLocation(content: string, contentIndex: number): { line: number; context: string } {
  return lineLocator(content)(contentIndex);
}

/** Locate increasing match offsets in one forward pass through the line breaks. */
function lineLocator(content: string) {
  let line = 1;
  let lineStart = 0;
  let previousLineStart = 0;
  let lineEnd = content.indexOf("\n");
  return (index: number): { line: number; context: string } => {
    while (lineEnd !== -1 && lineEnd < index) {
      line++;
      previousLineStart = lineStart;
      lineStart = lineEnd + 1;
      lineEnd = content.indexOf("\n", lineStart);
    }
    const nextLineEnd = lineEnd === -1 ? -1 : content.indexOf("\n", lineEnd + 1);
    return { line, context: content.slice(previousLineStart, nextLineEnd === -1 ? content.length : nextLineEnd) };
  };
}

/**
 * The next match at or after `from` under the rule of findContentMatchIndex, or -1.
 * The content is already case-folded for contains and prefix. Both match
 * substrings anywhere in a file. Scanning past the first hit needs the g flag.
 */
function contentMatchScanner(
  content: string,
  query: string,
  match: SearchMatch,
  globalPattern: RegExp | undefined
): (from: number) => number {
  if (!query) {
    return () => -1;
  }
  if (match === "regex") {
    if (!globalPattern) {
      return () => -1;
    }
    return (from) => {
      globalPattern.lastIndex = from;
      return globalPattern.exec(content)?.index ?? -1;
    };
  }
  if (match === "exact") {
    return (from) => content.indexOf(query, from);
  }
  const normalizedQuery = toLower(query);
  return (from) => content.indexOf(normalizedQuery, from);
}

/** Count matching lines; only the first `keep` positions are needed to build the reply. */
function scanMatchingLines(
  content: string,
  query: string,
  match: SearchMatch,
  globalPattern: RegExp | undefined,
  keep: number
): { count: number; starts: number[] } {
  const searched = searchText(content, match);
  const project = searched.length === content.length ? undefined : originalLineOffset(content, searched);
  const nextMatch = contentMatchScanner(searched, query, match, globalPattern);
  const starts: number[] = [];
  let count = 0;
  for (let index = nextMatch(0); index >= 0; ) {
    count++;
    if (starts.length < keep) starts.push(project ? project(index) : index);
    const lineEnd = searched.indexOf("\n", index);
    if (lineEnd === -1) break;
    index = nextMatch(lineEnd + 1);
  }
  return { count, starts };
}

/**
 * Sets `matchCount` and `matches` on a content hit from its scan; the
 * declarations of the file are analysed once for all listed lines.
 */
function applyMatchingLines(
  hit: SearchHitWithMatches,
  content: string,
  { count, starts }: ReturnType<typeof scanMatchingLines>,
  declarationLookups: SourceService["state"]["declarationLookups"]
): void {
  const listed = starts.map(lineLocator(content));
  const enclosingSymbolAt = enclosingSymbolFinder(hit.filePath, content, listed.at(-1)?.line, declarationLookups);
  hit.matchCount = count;
  hit.matches = listed.map(({ line, context }) => {
    const enclosingSymbol = enclosingSymbolAt(line);
    return enclosingSymbol ? { line, context, enclosingSymbol } : { line, context };
  });
  const firstEnclosing = hit.matches[0]?.enclosingSymbol;
  if (firstEnclosing) {
    hit.enclosingSymbol = firstEnclosing;
  }
}

/**
 * True when the index held more candidates than the window it returned: the
 * repository reports that with a continuation cursor, which the single-window
 * indexed search never follows.
 */
function isCandidateWindowFull(indexed: { nextCursor?: string }): boolean {
  return indexed.nextCursor !== undefined;
}

function indexedCandidateWindowWarning(intent: SearchIntent, candidateLimit: number): string {
  const fullScan = intent === "text"
    ? 'queryMode="literal" for a full substring scan'
    : 'match="regex" for a full path scan';
  return `indexed ${intent} search examined only its candidate window (the first ${candidateLimit} index candidates) and more matched the index, so results may be incomplete. Use ${fullScan}, or narrow the scope with packagePrefix or a fileGlob that starts with a literal directory.`;
}

function noTokenMatchWarning(query: string): string {
  return `indexed text search: no file in the searched scope has index tokens matching "${query}". A possible cause: the index compares each query word with whole tokens, the last word with the start of a token when match is "prefix", and an identifier such as removeBarriers is one token, so a word that starts inside an identifier is not found this way. queryMode: "literal" scans file text for the query as a substring.`;
}

function pathPrefixMissWarning(query: string): string {
  return `the indexed paths this search examined in scope contain "${query}" but none starts with it; match "prefix", the default, compares a path query from the start of the full file path, such as com/example/Foo.java. Use match: "contains" to match anywhere in the path, or find-class to find a class by its simple name.`;
}

function unmatchedScopeWarning(scope: PathScope, hasBackingJar: boolean): string {
  const subject = scope.packagePrefix && scope.fileGlob
    ? `packagePrefix "${scope.packagePrefix}" with fileGlob "${scope.fileGlob}"`
    : scope.packagePrefix
      ? `packagePrefix "${scope.packagePrefix}"`
      : `fileGlob "${scope.fileGlob}"`;
  const backingJarNote = hasBackingJar
    ? " Text entries of the backing jar, such as files under assets/ or data/, are served by exact path with get-artifact-file (read-through delivery)."
    : "";
  const wildcardNote = scope.fileGlob && /[*?]/.test(scope.fileGlob)
    ? " In fileGlob, * and ? do not match /; ** does."
    : "";
  if (!scope.fileGlob || !isResourceShapedGlob(normalizePathStyle(scope.fileGlob))) {
    // A literal path to one class file usually misses because the class sits in
    // another package of this same artifact, which a lookup by simple name finds.
    const literalClassFile = scope.fileGlob !== undefined && !/[*?[\]{}]/.test(scope.fileGlob)
      ? /(?:^|\/)([^/]+)\.java$/i.exec(normalizePathStyle(scope.fileGlob))?.[1]
      : undefined;
    const classLookupNote = literalClassFile
      ? ` To find the class in another package, search for its simple name with find-class (className: "${literalClassFile}").`
      : "";
    return `${subject} matches no indexed file path, so no file was searched. The index holds this artifact's Java source paths only.${classLookupNote} A class of another library or loader API is searched through that library's own artifact, for example with target { kind: "dependency", group, name }.${wildcardNote}`;
  }
  return `${subject} matches no indexed file path, so no file was searched. Indexed artifacts currently include Java source only; non-Java resources are not indexed.${backingJarNote}${wildcardNote}`;
}

/**
 * True when a glob can only name non-Java files: its last segment ends in a
 * literal extension other than `java` (any case), or it starts at `assets/` or
 * `data/` and its last segment does not end in a literal `.java`.
 */
function isResourceShapedGlob(glob: string): boolean {
  const segments = glob.split("/");
  const lastSegment = segments[segments.length - 1]!;
  const extension = /\.([A-Za-z0-9]+)$/.exec(lastSegment)?.[1];
  if (extension !== undefined && extension.toLowerCase() !== "java") {
    return true;
  }
  return (segments[0] === "assets" || segments[0] === "data") && !/\.java$/i.test(lastSegment);
}

function indexedSymbolWindowWarning(candidateLimit: number): string {
  return `indexed symbol search examined only its candidate window (the first ${candidateLimit} matching symbols by name) and more matched the index, so results may be incomplete. Use a longer query, narrow the scope with packagePrefix, symbolKind or fileGlob, or use match="regex" for a full symbol scan.`;
}

export const TOKEN_INDEX_DISABLED = "Token search did not run because indexed search is disabled. Use queryMode=\"literal\" to scan for the text.";
export const TOKEN_INDEX_FAILED = "Token search could not finish because the index query failed. Use queryMode=\"literal\" to scan for the text.";

const ASCII_RE = /^[\x00-\x7F]*$/;

/** True when every code unit in the needle is ASCII. */
function isAsciiNeedle(query: string): boolean {
  return ASCII_RE.test(query);
}

function searchScanBudgetWarning(byteBudget: number): string {
  return `search scan budget of ${byteBudget} bytes reached; results may be incomplete. Narrow the query or scope (packagePrefix / fileGlob) to scan fewer files.`;
}

function searchTextIntent(
  svc: SourceService,
  artifactId: string,
  query: string,
  match: SearchMatch,
  scope: ResolvedScope | undefined,
  regex: CallerRegex | undefined,
  onHit: (hit: SearchSourceHit, content: string) => void,
  onWarning?: (warning: string) => void
): void {
  const glob = scopePathGlob(scope);
  const byteBudget = Math.max(1, svc.config.searchScanMaxBytes ?? Number.MAX_SAFE_INTEGER);
  let scannedBytes = 0;
  let truncated = false;

  const passesScope = directScopeTest(scope?.packagePrefix, glob);

  // Rows are matched a batch at a time, so a regex search runs one budgeted
  // batch per read. Record hits outside the regex budget.
  const emitMatches = (rows: ReadonlyArray<{ filePath: string; content: string }>): void => {
    if (rows.length === 0) {
      return;
    }
    const contentIndices = runRegexBatch(regex, () =>
      rows.map((row) => firstContentMatch(row.content, query, match, regex?.pattern))
    );
    rows.forEach(({ filePath, content }, rowIndex) => {
      const { index: contentIndex, offset } = contentIndices[rowIndex]!;
      if (contentIndex < 0) {
        return;
      }
      onHit({
        filePath,
        score: scoreTextMatch(match, contentIndex),
        matchedIn: "content",
        reasonCodes: ["content_match", `text_${match}`],
        ...contentMatchLocation(content, offset)
      }, content);
    });
  };

  const warnTruncated = (): void => {
    svc.metrics.recordSearchScanTruncated();
    onWarning?.(searchScanBudgetWarning(byteBudget));
  };

  // Apply both filters to metadata before fetching any bodies. Include the
  // entire crossing file. Only a further in-scope row proves truncation.
  const scanPage = (rows: ReadonlyArray<{ filePath: string; contentBytes: number }>): void => {
    const select = (): string[] => {
      const paths: string[] = [];
      for (const row of rows) {
        if (!passesScope(row.filePath)) continue;
        if (scannedBytes >= byteBudget) {
          truncated = true;
          break;
        }
        scannedBytes += row.contentBytes;
        paths.push(row.filePath);
      }
      return paths;
    };
    const paths = isBudgeted(glob) && rows.length > 0 ? glob.budget.run(select) : select();
    forEachContentBatch(svc, artifactId, paths, emitMatches);
    if (truncated) warnTruncated();
  };

  // A LIKE prefilter reduces content hydration for ASCII literals. When the
  // scope has a literal path prefix, the query also keeps rows that LIKE can
  // miss because of Unicode case folding or a NUL. JavaScript verifies both
  // the scope and the substring.
  if (match !== "regex" && isAsciiNeedle(query)) {
    const candidateLimit = indexedCandidateLimitForMatch(svc, match);
    const candidates = svc.filesRepo.searchContentLikeCandidatePaths(
      artifactId,
      query,
      candidateLimit,
      indexedScopePathPrefix(scope)
    );
    svc.metrics.recordSearchDbRoundtrip();
    svc.metrics.recordSearchRowsScanned(candidates.length);

    // The prefilter caps candidates in file_path order. At the cap, matches
    // beyond the cut can change the scored page and its cursor, so scan the
    // full scope through the paged query.
    if (candidates.length < candidateLimit) {
      svc.metrics.recordSearchLikePrefilter();
      scanPage(candidates);
      return;
    }
  }

  // Regex, non-ASCII needles and a full candidate window scan the scoped
  // content page by page.
  const pageSize = Math.max(1, svc.config.searchScanPageSize ?? 250);
  // With no path filter, stream bodies directly to avoid a second lookup
  // for every row of a dense scan.
  if (!glob && !scope?.packagePrefix) {
    let after = "";
    let remaining = byteBudget;
    while (true) {
      const page = svc.filesRepo.scanContentPage(artifactId, after, pageSize, remaining);
      svc.metrics.recordSearchDbRoundtrip();
      svc.metrics.recordSearchRowsScanned(page.items.length);
      emitMatches(page.items);
      if (page.remainingBytes <= 0) {
        svc.metrics.recordSearchDbRoundtrip();
        if (page.truncated) {
          svc.metrics.recordSearchRowsScanned(1);
          warnTruncated();
        }
        return;
      }
      if (page.items.length < pageSize) return;
      after = page.items.at(-1)!.filePath;
      remaining = page.remainingBytes;
    }
  }

  const pathPrefix = indexedScopePathPrefix(scope);
  let cursor: string | undefined = undefined;

  while (true) {
    const page = svc.filesRepo.listFileSizes(artifactId, { limit: pageSize, cursor, prefix: pathPrefix });
    svc.metrics.recordSearchDbRoundtrip();
    svc.metrics.recordSearchRowsScanned(page.items.length);

    scanPage(page.items);
    if (truncated || !page.nextCursor) break;
    cursor = page.nextCursor;
  }
}

function searchPathIntent(
  svc: SourceService,
  artifactId: string,
  query: string,
  match: SearchMatch,
  scope: ResolvedScope | undefined,
  regex: CallerRegex | undefined,
  onHit: (hit: SearchSourceHit) => void
): void {
  const pageSize = Math.max(1, svc.config.searchScanPageSize ?? 250);
  const glob = scopePathGlob(scope);
  let cursor: string | undefined = undefined;

  while (true) {
    const page = svc.filesRepo.listFiles(artifactId, { limit: pageSize, cursor });
    svc.metrics.recordSearchDbRoundtrip();
    svc.metrics.recordSearchRowsScanned(page.items.length);

    const inScope = page.items.filter(isBudgeted(glob)
      ? budgetedScopeTest(page.items, scope?.packagePrefix, glob)
      : (filePath) => checkPackagePrefix(filePath, scope?.packagePrefix) && (!glob || glob.regex.test(filePath))
    );
    // One budgeted batch per page of paths for a regex search.
    const pathIndices = inScope.length === 0 ? [] : runRegexBatch(regex, () =>
      inScope.map((filePath) => findMatchIndex(filePath, query, match, regex?.pattern))
    );
    inScope.forEach((filePath, pathRow) => {
      const pathIndex = pathIndices[pathRow]!;
      if (pathIndex < 0) {
        return;
      }
      onHit({
        filePath,
        score: scorePathMatch(match, pathIndex),
        matchedIn: "path",
        reasonCodes: ["path_match", `path_${match}`]
      });
    });

    if (!page.nextCursor) {
      break;
    }
    cursor = page.nextCursor;
  }
}

/**
 * Keeps the first in-scope symbol candidates in index order. SQLite reads
 * names and paths between budget runs. Leaving the loop closes its iterator.
 */
function collectScopedSymbolCandidates(
  candidates: Iterable<SymbolRow>,
  glob: Required<PathGlob>,
  limit: number
): { items: SymbolRow[]; rowsScanned: number } {
  const items: SymbolRow[] = [];
  const batchSize = Math.min(SYMBOL_REGEX_BATCH_SIZE, limit);
  let rowsScanned = 0;
  let batch: SymbolRow[] = [];
  const filterBatch = (): void => {
    glob.budget.run(() => {
      for (const symbol of batch) {
        if (glob.regex.test(symbol.filePath)) {
          items.push(symbol);
          if (items.length === limit) {
            break;
          }
        }
      }
    });
    batch = [];
  };

  for (const symbol of candidates) {
    rowsScanned += 1;
    batch.push(symbol);
    if (batch.length === batchSize) {
      filterBatch();
      if (items.length === limit) {
        break;
      }
    }
  }
  if (batch.length > 0) {
    filterBatch();
  }
  return { items, rowsScanned };
}

function findSymbolHits(
  svc: SourceService,
  artifactId: string,
  query: string,
  match: SearchMatch,
  scope: ResolvedScope | undefined,
  regex: CallerRegex | undefined
): { hits: IndexedSymbolHit[]; windowFull: boolean } {
  if (match !== "regex") {
    const globFilter = scopePathGlob(scope);
    const sqlGlob = scope?.fileGlob && !scope.fileGlob.includes("**")
      ? normalizePathStyle(scope.fileGlob)
      : undefined;
    const alternation = scope?.fileGlobAlternation === true;
    // The literal pattern would have narrowed the SQL window. Once SQLite
    // uses only its prefix, count candidates after the exact glob test.
    const streamedGlob = sqlGlob !== undefined && !alternation && isBudgeted(globFilter) ? globFilter : undefined;
    const filePathLike = sqlGlob === undefined
      ? undefined
      : symbolFilePathLike(sqlGlob, alternation, streamedGlob !== undefined);
    const candidateLimit = indexedCandidateLimit(svc);
    const options = {
      artifactId,
      query,
      match,
      symbolKind: scope?.symbolKind,
      packagePrefix: scope?.packagePrefix,
      filePathLike
    };
    // One row past the window tells a full window from an exhausted index.
    const scoped: { items: SymbolRow[]; rowsScanned?: number } = streamedGlob
      ? collectScopedSymbolCandidates(svc.symbolsRepo.iterateScopedSymbols(options), streamedGlob, candidateLimit + 1)
      : svc.symbolsRepo.findScopedSymbols({ ...options, limit: candidateLimit + 1 });
    const windowFull = scoped.items.length > candidateLimit;
    const candidates = windowFull ? scoped.items.slice(0, candidateLimit) : scoped.items;
    svc.metrics.recordSearchDbRoundtrip();
    svc.metrics.recordSearchRowsScanned(scoped.rowsScanned ?? candidates.length);

    const uncheckedGlob = streamedGlob ? undefined : globFilter;
    const passesGlob = isBudgeted(uncheckedGlob)
      ? budgetedScopeTest(candidates.map((symbol) => symbol.filePath), undefined, uncheckedGlob)
      : (filePath: string) => !uncheckedGlob || uncheckedGlob.regex.test(filePath);
    const result: IndexedSymbolHit[] = [];
    for (const symbol of candidates) {
      if (uncheckedGlob && !passesGlob(symbol.filePath)) {
        continue;
      }
      if (!isSymbolKind(symbol.symbolKind)) {
        continue;
      }
      const index = findMatchIndex(symbol.symbolName, query, match);
      if (index < 0) {
        continue;
      }
      result.push({
        symbol,
        score: scoreSymbolMatch(match, index, symbol.symbolKind),
        matchIndex: index
      });
    }
    return { hits: result, windowFull };
  }

  // Stream rows instead of materializing every symbol: regex scans on large
  // artifacts only keep matching rows in memory this way.
  const candidates = svc.symbolsRepo.iterateSymbolsForArtifact(artifactId, scope?.symbolKind);
  svc.metrics.recordSearchDbRoundtrip();
  let rowsScanned = 0;
  const result: IndexedSymbolHit[] = [];
  const glob = scopePathGlob(scope);
  type KindedSymbol = IndexedSymbolHit["symbol"] & { symbolKind: SymbolKind };
  let batch: KindedSymbol[] = [];
  // Under a complex reading, rows whose file path the glob has yet to test,
  // buffered outside any budget and tested SYMBOL_REGEX_BATCH_SIZE at a time.
  let unfiltered: KindedSymbol[] = [];
  // The names are read from the database outside the regex budget and matched
  // SYMBOL_REGEX_BATCH_SIZE at a time within it.
  const matchBatch = (): void => {
    const indices = runRegexBatch(regex, () =>
      batch.map((symbol) => findMatchIndex(symbol.symbolName, query, match, regex?.pattern))
    );
    batch.forEach((symbol, row) => {
      const index = indices[row]!;
      if (index < 0) {
        return;
      }
      result.push({
        symbol,
        score: scoreSymbolMatch(match, index, symbol.symbolKind),
        matchIndex: index
      });
    });
    batch = [];
  };
  const addToBatch = (symbol: KindedSymbol): void => {
    batch.push(symbol);
    if (batch.length >= SYMBOL_REGEX_BATCH_SIZE) {
      matchBatch();
    }
  };
  const filterUnfiltered = (budgetedGlob: Required<PathGlob>): void => {
    const selected = selectInBudget(budgetedGlob, unfiltered.map((symbol) => symbol.filePath));
    const rows = unfiltered;
    unfiltered = [];
    rows.forEach((symbol, row) => {
      if (selected[row]) {
        addToBatch(symbol);
      }
    });
  };

  for (const symbol of candidates) {
    rowsScanned += 1;
    if (!checkPackagePrefix(symbol.filePath, scope?.packagePrefix)) {
      continue;
    }

    if (isBudgeted(glob)) {
      if (isSymbolKind(symbol.symbolKind)) {
        unfiltered.push(symbol as KindedSymbol);
        if (unfiltered.length >= SYMBOL_REGEX_BATCH_SIZE) {
          filterUnfiltered(glob);
        }
      }
      continue;
    }

    if (glob && !glob.regex.test(symbol.filePath)) {
      continue;
    }

    if (!isSymbolKind(symbol.symbolKind)) {
      continue;
    }

    addToBatch(symbol as KindedSymbol);
  }
  if (isBudgeted(glob) && unfiltered.length > 0) {
    filterUnfiltered(glob);
  }
  if (batch.length > 0) {
    matchBatch();
  }
  svc.metrics.recordSearchRowsScanned(rowsScanned);

  return { hits: result, windowFull: false };
}

function indexedCandidateLimit(svc: SourceService): number {
  return Math.min(Math.max(svc.config.maxSearchHits * 5, 500), 5000);
}

function indexedCandidateLimitForMatch(svc: SourceService, match: SearchMatch): number {
  const base = indexedCandidateLimit(svc);
  if (match === "exact" || match === "prefix") {
    // Exact/prefix matches are more selective — fewer candidates needed
    return Math.min(base, 500);
  }
  // Contains matches need more candidates
  return base;
}
