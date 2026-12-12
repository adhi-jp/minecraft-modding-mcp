import { z } from "zod";

import {
  hasPartialVanillaCoverage,
  hitTargetsVanillaNamespace,
  looksLikeClassQuery
} from "../../entry-tools/inspect-minecraft/internal.js";
import {
  compileSearchRegex,
  FABRIC_API_GROUP,
  FABRIC_MODULE_SEARCH_WARNING_OPENING,
  FABRIC_UMBRELLA_WARNING_OPENING,
  MAX_REGEX_QUERY_LENGTH,
  TOKEN_INDEX_DISABLED,
  TOKEN_INDEX_FAILED,
  type SearchClassSourceRequest,
  type SearchHitWithMatches
} from "../../source/search.js";
import type { SearchClassSourceOutput, SearchScope } from "../../source-service.js";
import { resolveCatalogTarget, withMappingApplied, type CatalogTarget } from "../artifact-target.js";
import { defined } from "../items.js";
import { detailSchema, mappingSchema, nonEmptyString, numericInput, targetSchema } from "../schemas.js";
import { serviceSentenceId } from "../translation.js";
import type {
  CatalogNextAction,
  CatalogStatus,
  CatalogToolSpec,
  CatalogTruncation,
  CatalogWarning
} from "../types.js";

/**
 * Search family: `source-search` searches the indexed source of one artifact
 * for declarations by name, for text inside files, or for file paths. The
 * search itself is the source service's; this module maps the request, the
 * statuses and the paging onto the catalog conventions.
 */

const ALL_TARGET_KINDS = ["artifact", "version", "jar", "coordinate", "workspace", "dependency"] as const;

/** The most hits one page returns, and the lower cap of a regular-expression search (the search service's limits). */
const MAX_HITS = 200;
const MAX_REGEX_HITS = 100;

/** The matching lines a text hit lists by default, and at most. */
const DEFAULT_MATCHES_PER_FILE = 5;
const MAX_MATCHES_PER_FILE = 50;

const sourceSearchInput = z
  .strictObject({
    target: targetSchema(ALL_TARGET_KINDS),
    query: nonEmptyString.describe(
      `Regex: max ${MAX_REGEX_QUERY_LENGTH} chars. Search member names: decompiled declarations add final and annotations.`
    ),
    // The tool description says what each intent searches.
    intent: z.enum(["symbol", "text", "path"]).default("symbol"),
    match: z
      .enum(["exact", "prefix", "contains", "regex"])
      .default("prefix")
      .describe("exact is case-sensitive; text intent treats prefix as contains."),
    queryMode: z
      .enum(["auto", "token", "literal"])
      .default("auto")
      .describe("Text intent: auto and token search the index; literal scans every file."),
    packagePrefix: nonEmptyString.optional().describe('e.g. "net.minecraft.world.item".'),
    fileGlob: nonEmptyString.optional().describe('e.g. "net/minecraft/world/**/*.java".'),
    symbolKind: z
      .enum(["class", "interface", "enum", "record", "method", "field"])
      .optional()
      .describe('Only with intent "symbol".'),
    mapping: mappingSchema
      .optional()
      .describe("Namespace of the query; hits keep the artifact's namespace."),
    limit: numericInput(z.number().int().min(1).max(MAX_HITS))
      .default(20)
      .describe(`Hits per page; default 20, at most ${MAX_REGEX_HITS} with match "regex".`),
    matchesPerFile: numericInput(z.number().int().min(1).max(MAX_MATCHES_PER_FILE))
      .optional()
      .describe(`Text intent: matching lines listed per file; default ${DEFAULT_MATCHES_PER_FILE}.`),
    cursor: nonEmptyString.optional().describe("meta.pagination.nextCursor of the same search."),
    detail: detailSchema("standard").describe("summary drops context; full adds score, reasonCodes, artifactContents.")
  })
  .superRefine((value, ctx) => {
    if (value.symbolKind !== undefined && value.intent !== "symbol") {
      ctx.addIssue({
        code: "custom",
        path: ["symbolKind"],
        message: '"symbolKind" is accepted only with intent "symbol".'
      });
    }
    if (value.matchesPerFile !== undefined && value.intent !== "text") {
      ctx.addIssue({
        code: "custom",
        path: ["matchesPerFile"],
        message: '"matchesPerFile" is accepted only with intent "text".'
      });
    }
    if (value.intent === "text" && value.queryMode === "token" && value.match === "regex") {
      // A token search only reads index candidates by whole words, so it would
      // run no search at all and report the query as not found.
      ctx.addIssue({
        code: "custom",
        path: ["queryMode"],
        message: 'queryMode "token" does not run a regular expression; use queryMode "auto" or "literal" with match "regex".'
      });
    }
    if (value.match === "regex" && value.limit > MAX_REGEX_HITS) {
      ctx.addIssue({
        code: "custom",
        path: ["limit"],
        message: `With match "regex", limit is at most ${MAX_REGEX_HITS}.`
      });
    }
  });

type SourceSearchInput = z.output<typeof sourceSearchInput>;

/**
 * The ids (see `SERVICE_SENTENCE_REWRITES`) of the service sentences that
 * report a query the search could not translate from `mapping` into the
 * artifact's namespace, so it searched the query as given. A symbol search
 * that then finds nothing has not shown that the name is absent.
 */
const UNTRANSLATED_QUERY_SENTENCES: ReadonlySet<string> = new Set([
  "search-query-no-version",
  "search-query-ambiguous",
  "search-query-not-found",
  "search-query-mapping-unavailable",
  "search-query-untranslated",
  "search-query-translation-failed",
  "search-query-not-qualified"
]);

/**
 * Untranslated-query sentences that are noise when `mapping` already names
 * the artifact's reported namespace: on an unobfuscated Minecraft runtime
 * the stored label is `obfuscated` while the names are Mojang's, so the
 * service treats `mapping: "mojang"` as a namespace to translate from,
 * although nothing needs translating.
 */
const SAME_NAMESPACE_NOISE: ReadonlySet<string> = new Set(["search-query-not-qualified", "search-query-intent"]);

/**
 * The service's warning that the artifact is a Jar-in-Jar shell, whose own
 * index holds none of the classes it bundles: a search of it without hits has
 * not shown that a class is absent. The Fabric API umbrella gets its own form.
 */
const GENERIC_SHELL_SENTENCE =
  /^This artifact is a Jar-in-Jar shell: its own index holds none of the bundled classes, so this search cannot find them\.(?: It bundles [\s\S]*?\.)? Use find-class on this artifact to search the bundled class inventories; get-class-source and get-class-members read a found class from its nested jar, and the artifactId that get-class-source then returns covers that one nested jar only\.$/;

/** Whether `warning` is the service's Jar-in-Jar shell warning, in either form. */
function isShellJarWarning(warning: string): boolean {
  return warning.startsWith(FABRIC_UMBRELLA_WARNING_OPENING) || GENERIC_SHELL_SENTENCE.test(warning);
}

/**
 * The service sentences that report an incomplete search, with the limit
 * that cut it: the indexed search read only its window of index candidates,
 * or the full scan stopped at its byte budget (`MCP_SEARCH_SCAN_MAX_BYTES`).
 */
const INCOMPLETE_SEARCH_SENTENCES: ReadonlyArray<{ readonly limitedBy: string; readonly pattern: RegExp }> = [
  {
    limitedBy: "candidateWindow",
    pattern:
      /^indexed (?:text|path) search examined only its candidate window \(the first \d+ index candidates\) and more matched the index, so results may be incomplete\. Use (?:queryMode="literal" for a full substring scan|match="regex" for a full path scan), or narrow the scope with packagePrefix or a fileGlob that starts with a literal directory\.$/
  },
  {
    limitedBy: "candidateWindow",
    pattern:
      /^indexed symbol search examined only its candidate window \(the first \d+ matching symbols by name\) and more matched the index, so results may be incomplete\. Use a longer query, narrow the scope with packagePrefix, symbolKind or fileGlob, or use match="regex" for a full symbol scan\.$/
  },
  {
    limitedBy: "scanBudget",
    pattern:
      /^search scan budget of \d+ bytes reached; results may be incomplete\. Narrow the query or scope \(packagePrefix \/ fileGlob\) to scan fewer files\.$/
  }
];

/** Characters the index splits a text query at; such a query can miss indexed hits that a literal scan finds. */
const SEPARATOR_CHARACTERS = /[._$]/;

function searchScope(input: SourceSearchInput): SearchScope | undefined {
  const scope = defined({ packagePrefix: input.packagePrefix, fileGlob: input.fileGlob, symbolKind: input.symbolKind });
  return Object.keys(scope).length > 0 ? scope : undefined;
}

function searchTruncation(warnings: readonly string[]): CatalogTruncation[] {
  const truncation: CatalogTruncation[] = [];
  for (const { limitedBy, pattern } of INCOMPLETE_SEARCH_SENTENCES) {
    if (warnings.some((warning) => pattern.test(warning))) truncation.push({ field: "hits", limitedBy });
  }
  return truncation;
}

function isTokenIndexUnavailable(warning: string): boolean {
  return warning === TOKEN_INDEX_DISABLED || warning === TOKEN_INDEX_FAILED;
}

/**
 * `partial` when the service reports an incomplete search; otherwise `ok`
 * with hits. A search without hits is `unavailable` when it could not have
 * found a hit. The token index may be unavailable, the artifact may be a
 * Jar-in-Jar shell, or a symbol query in
 * another namespace than the artifact's could not be translated from
 * `mapping`. Any other search without hits is `not_found`.
 */
function searchStatus(
  input: SourceSearchInput,
  output: SearchClassSourceOutput,
  truncation: readonly CatalogTruncation[],
  sameNamespace: boolean
): CatalogStatus {
  if (truncation.length > 0) return "partial";
  if (output.hits.length > 0) return "ok";
  const warnings = output.warnings ?? [];
  if (warnings.some(isTokenIndexUnavailable) || warnings.some((warning) => isShellJarWarning(warning))) return "unavailable";
  const untranslated =
    input.intent === "symbol" &&
    !sameNamespace &&
    warnings.some((warning) => UNTRANSLATED_QUERY_SENTENCES.has(serviceSentenceId(warning) ?? ""));
  return untranslated ? "unavailable" : "not_found";
}

/** The search runs with `matchesPerFile`, so a content hit carries its matching lines. */
type ServiceHit = SearchHitWithMatches;

/**
 * What `source-search` does with each field of a service hit. The map is
 * checked against the service's hit type, so a field the search service adds
 * fails the type check until it is kept or left out here on purpose, instead
 * of disappearing from the reply unnoticed. A content hit reports its first
 * line, context and enclosing declaration as the first entry of `matches`.
 */
const HIT_FIELDS = {
  filePath: "keep",
  matchedIn: "keep",
  symbol: "keep",
  line: "drop",
  context: "drop",
  score: "keep",
  reasonCodes: "keep",
  enclosingSymbol: "drop",
  matchCount: "keep",
  matches: "keep"
} as const satisfies Record<keyof ServiceHit, "keep" | "drop">;

/** The detail projection reaches the fields of a hit only, so `summary` drops each match's context here. */
function catalogHit(hit: ServiceHit, detail: SourceSearchInput["detail"]): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  for (const [field, disposition] of Object.entries(HIT_FIELDS)) {
    const value = hit[field as keyof ServiceHit];
    if (disposition === "keep" && value !== undefined) kept[field] = value;
  }
  if (detail === "summary" && hit.matches !== undefined) {
    kept.matches = hit.matches.map(({ context: _context, ...match }) => match);
  }
  return kept;
}

/** True when a hit of the page matches on more lines than it lists. */
function matchesCut(hits: readonly ServiceHit[]): boolean {
  return hits.some((hit) => hit.matchCount !== undefined && hit.matches !== undefined && hit.matchCount > hit.matches.length);
}

/**
 * True for a search that treated "|" as a character: any `match` but `regex`
 * compares the query as one string, so an agent that wrote alternatives
 * ("a|b") searched for text that holds a literal "|".
 */
function pipeSearchedLiterally(input: SourceSearchInput): boolean {
  return input.match !== "regex" && input.query.includes("|");
}

/** A combined regex searches simple symbol names and cannot preserve package scope or mapping for a qualified alternative. */
function hasQualifiedSymbolAlternative(input: SourceSearchInput): boolean {
  return input.intent === "symbol" && /[\w$]\.[\w$]/.test(input.query);
}

/**
 * The same alternatives as a regular expression: each "|"-separated part is
 * matched as written (its regex characters escaped) and the parts are joined
 * as alternatives. "<" and ">" are written as `\x3c` and `\x3e`, which match
 * the same characters: a part such as `List<ItemStack>` would otherwise read
 * as a `<placeholder>`, and the follow-up holding it would be dropped.
 * Undefined when the result is not a usable expression: an empty part would
 * match everything, and the service rejects a longer query.
 */
function pipeQueryAsRegex(query: string): string | undefined {
  if (query.length > MAX_REGEX_QUERY_LENGTH) return undefined;
  const parts = query.split("|");
  if (parts.some((part) => part.length === 0)) return undefined;
  const expression = parts
    .map((part) =>
      part
        .replace(/[.*+?^${}()[\]\\]/g, "\\$&")
        .replace(/</g, "\\x3c")
        .replace(/>/g, "\\x3e")
    )
    .join("|");
  return expression.length <= MAX_REGEX_QUERY_LENGTH ? expression : undefined;
}

/**
 * True when a "|" of the query sits inside a parenthesis group, counted
 * outside character classes and escapes: `(a|b)` holds one, `[(]|b` and
 * `\(a|b\)` do not.
 */
function pipeInsideGroup(query: string): boolean {
  let depth = 0;
  let inClass = false;
  for (let index = 0; index < query.length; index += 1) {
    const character = query[index];
    if (character === "\\") {
      index += 1;
    } else if (inClass) {
      if (character === "]") inClass = false;
    } else if (character === "[") {
      inClass = true;
    } else if (character === "(") {
      depth += 1;
    } else if (character === ")") {
      depth = Math.max(0, depth - 1);
    } else if (character === "|" && depth > 0) {
      return true;
    }
  }
  return false;
}

/**
 * The query as written, when a "|" of it sits inside a group and it compiles
 * as a search's regular expression: the caller wrote a regular expression, and
 * escaping its groups would search for their parentheses.
 */
function groupedPipeQueryAsRegex(query: string, intent: SourceSearchInput["intent"]): string | undefined {
  if (!pipeInsideGroup(query)) return undefined;
  try {
    compileSearchRegex(query, intent);
    return query;
  } catch {
    return undefined;
  }
}

/** The search service's warning for a scope that matches no indexed path: no file was searched. */
const UNMATCHED_SCOPE_SENTENCE = / matches no indexed file path, so no file was searched\./;

/**
 * The one follow-up call of a reply: the next page while one exists;
 * otherwise, on a miss, the same search on one module of a Fabric API
 * umbrella named by projectPath (a template), or try usable pipe
 * alternatives as a regular expression, or retry an indexed text query with
 * separators as a literal scan.
 */
function followUp(
  input: SourceSearchInput,
  artifactId: string,
  output: SearchClassSourceOutput,
  indexedSearchEnabled: boolean
): CatalogNextAction | undefined {
  const sameSearch = {
    target: { kind: "artifact", artifactId },
    query: input.query,
    intent: input.intent,
    match: input.match,
    queryMode: input.queryMode,
    ...defined({
      packagePrefix: input.packagePrefix,
      fileGlob: input.fileGlob,
      symbolKind: input.symbolKind,
      mapping: input.mapping,
      matchesPerFile: input.matchesPerFile
    }),
    limit: input.limit,
    detail: input.detail
  };
  if (output.nextCursor !== undefined) {
    return {
      tool: "source-search",
      params: { ...sameSearch, cursor: output.nextCursor },
      reason: "Read the next page of hits."
    };
  }
  // Keep the project's context, but pin the retry to a version listed by
  // the umbrella. Resolution by projectPath alone can pick a different cached version.
  const target = input.target as CatalogTarget;
  if (
    output.hits.length === 0 &&
    target.kind === "dependency" &&
    target.projectPath !== undefined &&
    target.dependencyVersion === undefined &&
    (output.warnings ?? []).some((warning) => warning.startsWith(FABRIC_MODULE_SEARCH_WARNING_OPENING))
  ) {
    return {
      tool: "source-search",
      params: {
        ...sameSearch,
        target: {
          kind: "dependency",
          group: FABRIC_API_GROUP,
          name: "<fabric-module>",
          dependencyVersion: "<module-version>",
          projectPath: target.projectPath
        }
      },
      template: true,
      reason: "Replace <fabric-module> and <module-version> with a name and version listed together in the warning."
    };
  }
  // A scope that matches no indexed path searches no file in any mode, and a
  // shell's own index holds none of its bundled classes, so neither retry below
  // can find a hit.
  if (output.hits.length > 0 || (output.warnings ?? []).some(
    (warning) => UNMATCHED_SCOPE_SENTENCE.test(warning) || isShellJarWarning(warning)
  )) return undefined;
  const pipeRetry = pipeSearchedLiterally(input) && !hasQualifiedSymbolAlternative(input);
  const groupedQuery = pipeRetry ? groupedPipeQueryAsRegex(input.query, input.intent) : undefined;
  const regexQuery = groupedQuery ?? (pipeRetry ? pipeQueryAsRegex(input.query) : undefined);
  if (regexQuery !== undefined) {
    return {
      tool: "source-search",
      params: {
        ...sameSearch,
        query: regexQuery,
        match: "regex",
        // A token search runs no regular expression, and a regex page is smaller.
        queryMode: input.queryMode === "token" ? "auto" : input.queryMode,
        limit: Math.min(input.limit, MAX_REGEX_HITS)
      },
      reason: groupedQuery !== undefined
        ? 'Only match "regex" reads "|" as alternatives; this call searches the query as written as a regular expression.'
        : 'Only match "regex" reads "|" as alternatives; this call searches each part as written and matches any of them.'
    };
  }
  if (output.warnings?.some(isTokenIndexUnavailable)) {
    return {
      tool: "source-search",
      params: { ...sameSearch, queryMode: "literal" },
      reason: "Scan for the text without the token index."
    };
  }
  if (
    input.intent === "text" &&
    input.queryMode === "auto" &&
    input.match !== "regex" &&
    indexedSearchEnabled &&
    SEPARATOR_CHARACTERS.test(input.query)
  ) {
    return {
      tool: "source-search",
      params: { ...sameSearch, queryMode: "literal" },
      reason: 'The index splits a query at ".", "_" and "$"; a literal scan matches the query as written.'
    };
  }
  return undefined;
}

export const sourceSearchSpec: CatalogToolSpec<SourceSearchInput> = {
  name: "source-search",
  description:
    "Search one artifact's indexed source: declarations by name (intent symbol, default), file text (text) or " +
    "file paths (path). status: ok, not_found, partial (incomplete) or unavailable (untranslated query, " +
    "unavailable token index or Jar-in-Jar shell). Pages with cursor.",
  annotations: { readOnlyHint: true },
  inputSchema: sourceSearchInput,
  examples: [
    { target: { kind: "version", version: "1.21.10" }, query: "BlockPos" },
    {
      target: { kind: "version", version: "1.21.10" },
      query: "registerBlocks",
      intent: "text",
      packagePrefix: "net.minecraft.world.level.block"
    }
  ],
  statuses: ["ok", "partial", "not_found", "unavailable"],
  primaryKey: "hits",
  detailProjection: {
    default: "standard",
    minimumLevel: {
      context: "standard",
      score: "full",
      reasonCodes: "full"
    }
  },
  handler: async (input, call) => {
    const originalRegex = input.match === "regex" ? compileSearchRegex(input.query, input.intent) : undefined;
    const target = input.target as CatalogTarget;
    const shared = await resolveCatalogTarget(call.services, target, defined({ mapping: input.mapping }), {
      sameCall: { tool: call.tool, params: input }
    });
    // A symbol hit names its declaring class by the binary name every class tool accepts.
    const request: SearchClassSourceRequest = {
      artifactId: shared.artifactId,
      query: input.query,
      intent: input.intent,
      match: input.match,
      queryMode: input.queryMode,
      limit: input.limit,
      classNameForm: "binary",
      ...(originalRegex && { originalRegex }),
      ...(input.intent === "text" ? { matchesPerFile: input.matchesPerFile ?? DEFAULT_MATCHES_PER_FILE } : {}),
      ...defined({ scope: searchScope(input), cursor: input.cursor, queryNamespace: input.mapping })
    };
    const output = await call.services.searchClassSource(request);
    const hits: readonly ServiceHit[] = output.hits;
    const artifact = withMappingApplied(shared.artifact, output.mappingApplied);
    const sameNamespace = input.mapping !== undefined && input.mapping === artifact.mappingApplied;
    const serviceWarnings = (output.warnings ?? []).filter(
      (warning) => !(sameNamespace && SAME_NAMESPACE_NOISE.has(serviceSentenceId(warning) ?? ""))
    );
    const truncation = searchTruncation(serviceWarnings);
    const warnings: Array<string | CatalogWarning> = [...shared.warnings, ...serviceWarnings];
    if (output.cursorIgnored === true) {
      warnings.push({
        code: "cursor-ignored",
        severity: "warning",
        message: "The cursor does not belong to this search; the hits start from the first page."
      });
    }
    // A class-like query without a hit in the Minecraft namespace, in a
    // workspace whose sources omit that namespace, cannot have found its class.
    if (
      target.kind === "workspace" &&
      hasPartialVanillaCoverage(shared.resolved) &&
      looksLikeClassQuery(input.query) &&
      !output.hits.some(hitTargetsVanillaNamespace)
    ) {
      warnings.push({
        code: "source-coverage-partial",
        severity: "warning",
        message:
          "The workspace sources omit net.minecraft, so this search cannot find Minecraft classes; " +
          "class-find confirms a Minecraft class in the binary jar."
      });
    }
    if (output.hits.length === 0 && pipeSearchedLiterally(input)) {
      const advice = hasQualifiedSymbolAlternative(input)
        ? 'Search each alternative in its own call, with "mapping" set to the namespace of each qualified name.'
        : 'Use match "regex" to search for any of them, or search each alternative in its own call.';
      warnings.push({
        code: "query-pipe-literal",
        severity: "warning",
        message:
          'The query contains "|", which is matched as a literal character unless match is "regex"; ' +
          `it is not an OR between alternatives. ${advice}`
      });
    }
    const nextAction = followUp(input, shared.artifactId, output, call.config.indexedSearchEnabled !== false);
    // A cut list of lines leaves the search complete, so it does not make the status partial.
    const linesCut: CatalogTruncation[] = matchesCut(hits) ? [{ field: "hits[].matches", limitedBy: "matchesPerFile" }] : [];
    return {
      result: {
        status: searchStatus(input, output, truncation, sameNamespace),
        hits: hits.map((hit) => catalogHit(hit, input.detail)),
        ...(output.translatedQuery !== undefined ? { translatedQuery: output.translatedQuery } : {}),
        artifact,
        ...(input.detail === "full" ? { artifactContents: output.artifactContents } : {})
      },
      warnings,
      nextActions: nextAction !== undefined ? [nextAction] : [],
      pagination: {
        hasMore: output.nextCursor !== undefined,
        ...(output.nextCursor !== undefined ? { nextCursor: output.nextCursor } : {})
      },
      truncation: [...truncation, ...linesCut]
    };
  }
};

export const SEARCH_TOOL_SPECS: readonly CatalogToolSpec[] = [sourceSearchSpec];
