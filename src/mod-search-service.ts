import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { mapWithConcurrencyLimit } from "./concurrency.js";
import { createError, ERROR_CODES } from "./errors.js";
import { log } from "./logger.js";
import { ModDecompileService } from "./mod-decompile-service.js";
import { validateAndNormalizeJarPath } from "./path-resolver.js";
import { analyzeModJar } from "./mod-analyzer.js";
import { RegexBudget } from "./regex-budget.js";
import { extractLineContext, sourcePathToFqcn } from "./source/shared-utils.js";
import { iterateJavaEntriesAsUtf8 } from "./source-jar-reader.js";

type SearchModSourceSearchType = "class" | "method" | "field" | "content" | "all";

export type SearchModSourceInput = {
  jarPath: string;
  query: string;
  searchType?: SearchModSourceSearchType;
  limit?: number;
};

type SearchModSourceHit = {
  type: "class" | "method" | "field" | "content";
  name: string;
  file: string;
  line?: number;
  context?: string;
};

export type SearchModSourceOutput = {
  query: string;
  searchType: SearchModSourceSearchType;
  hits: SearchModSourceHit[];
  totalHits: number;
  truncated: boolean;
  warnings: string[];
};

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_QUERY_LENGTH = 200;
const DECOMPILED_JAVA_READ_CONCURRENCY = 8;
/**
 * Files matched per regex budget run. Files are read outside the budget a
 * batch at a time, decompiled ones concurrently; one vm call costs about 0.2 ms.
 */
const REGEX_FILE_BATCH_SIZE = DECOMPILED_JAVA_READ_CONCURRENCY;
/** How the regex budget error tells a mod-search caller to search less text. */
const REGEX_BUDGET_NARROWING = 'Or search class names only with searchType "class".';

const METHOD_PATTERN = /^\s*(public|private|protected)\s+.*\(/;
// A field declaration: a line that starts with an access modifier, then any
// number of the other modifiers, a qualified type with an optional generic
// argument list (spaces and commas allowed, no `(`, `)`, `;` or `=`) and `[]`
// pairs, then the name and `;` or `=`. Every quantified group is a fixed keyword
// or a single character class followed by a distinct delimiter, so no input
// backtracks catastrophically.
const FIELD_PATTERN =
  /^\s*(?:public|protected|private)\s+(?:(?:static|final|volatile|transient)\s+)*[\w.$]+(?:<[^();=]*>)?(?:\[\])*\s+\w+\s*[;=]/;

/** The query as a regex; `literal` when it was not a valid one and is matched as escaped text. */
function buildRegex(query: string): { regex: RegExp; literal: boolean } {
  try {
    return { regex: new RegExp(query, "gi"), literal: false };
  } catch {
    // If the query is not valid regex, escape it and use as literal
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return { regex: new RegExp(escaped, "gi"), literal: true };
  }
}

/** Runs a batch of regex matching, within the call's budget when the query is a regex. */
type RegexBatchRunner = <T>(batch: () => T) => T;

function classifyLine(line: string): "method" | "field" | "content" {
  if (FIELD_PATTERN.test(line)) return "field";
  if (METHOD_PATTERN.test(line)) return "method";
  return "content";
}

/** One file of a match batch: its class names and, when its lines are searched, its lines. */
type BatchFile = { className: string; simpleClassName: string; filePath: string; lines: string[] | undefined };

function batchFile(className: string, filePath: string, lines: string[] | undefined): BatchFile {
  return { className, simpleClassName: className.split(".").pop() ?? className, filePath, lines };
}

/**
 * A hit position in a batch: the class name of file `file` (line -1), or its
 * line `line` (0-based) with the line's type.
 */
type BatchMatch = { file: number; line: number; lineType?: "method" | "field" | "content" };

/**
 * Runs the caller's regex over the batch in order: each file's simple class
 * name when `testClassNames`, then each of its lines, classifying a matched
 * line with the server's fixed declaration patterns. Keeps the matches of the
 * requested type and stops when `maxHits` are kept, so no file is searched
 * past the point where the hits reach the limit. Data is read and split
 * beforehand, and hits are built afterwards, outside the regex budget.
 */
function findBatchMatches(
  files: readonly BatchFile[],
  searchType: SearchModSourceSearchType,
  regex: RegExp,
  maxHits: number
): BatchMatch[] {
  const matches: BatchMatch[] = [];
  const testClassNames = searchType === "class" || searchType === "all";
  for (let file = 0; file < files.length; file++) {
    const { simpleClassName, lines } = files[file]!;
    if (testClassNames) {
      regex.lastIndex = 0;
      if (regex.test(simpleClassName)) {
        matches.push({ file, line: -1 });
        if (matches.length >= maxHits) {
          return matches;
        }
      }
    }
    if (lines === undefined) {
      continue;
    }
    for (let line = 0; line < lines.length; line++) {
      regex.lastIndex = 0;
      if (!regex.test(lines[line]!)) {
        continue;
      }
      const lineType = classifyLine(lines[line]!);
      if (searchType !== "all" && searchType !== lineType) {
        continue;
      }
      matches.push({ file, line, lineType });
      if (matches.length >= maxHits) {
        return matches;
      }
    }
  }
  return matches;
}

/** The hit of a match, built outside the regex budget. */
function batchMatchHit(file: BatchFile, match: BatchMatch): SearchModSourceHit {
  if (match.lineType === undefined) {
    return { type: "class", name: file.className, file: file.filePath };
  }
  const lines = file.lines!;
  return {
    type: match.lineType,
    name: match.lineType === "content" ? file.className : extractSymbolName(lines[match.line]!, match.lineType),
    file: file.filePath,
    line: match.line + 1,
    context: extractLineContext(lines, match.line)
  };
}

/**
 * The first `maxHits` hits of the batch's files in order (each file's class
 * name, then its lines), matched in one budgeted run. `filledAt` is the match
 * whose hit reached `maxHits`.
 */
function collectBatchHits(
  files: readonly BatchFile[],
  searchType: SearchModSourceSearchType,
  regex: RegExp,
  maxHits: number,
  runBatch: RegexBatchRunner
): { hits: SearchModSourceHit[]; filledAt?: BatchMatch } {
  const matches = runBatch(() => findBatchMatches(files, searchType, regex, maxHits));
  const hits = matches.map((match) => batchMatchHit(files[match.file]!, match));
  return matches.length >= maxHits ? { hits, filledAt: matches.at(-1) } : { hits };
}

function decompiledFilePath(className: string): string {
  return className.replaceAll(".", "/") + ".java";
}

/** Whether a search type matches lines of a file, not only its class name. */
function searchesLines(searchType: SearchModSourceSearchType): boolean {
  return searchType === "method" || searchType === "field" || searchType === "content" || searchType === "all";
}

export class ModSearchService {
  private readonly modDecompileService: ModDecompileService;

  constructor(modDecompileService: ModDecompileService) {
    this.modDecompileService = modDecompileService;
  }

  async searchModSource(input: SearchModSourceInput): Promise<SearchModSourceOutput> {
    const jarPath = validateAndNormalizeJarPath(input.jarPath);
    const query = input.query.trim();
    const searchType = input.searchType ?? "all";
    const requestedLimit = Math.max(1, Math.trunc(input.limit ?? DEFAULT_LIMIT));
    const limit = Math.min(requestedLimit, MAX_LIMIT);

    if (!query) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: "query must be non-empty."
      });
    }
    if (query.length > MAX_QUERY_LENGTH) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: `query exceeds max length of ${MAX_QUERY_LENGTH} characters.`,
        details: { queryLength: query.length, maxLength: MAX_QUERY_LENGTH }
      });
    }

    const { regex, literal } = buildRegex(query);
    // One budget per call; a query matched as escaped literal text needs none.
    const budget = literal ? undefined : new RegexBudget(searchType === "class" ? "" : REGEX_BUDGET_NARROWING);
    const runBatch: RegexBatchRunner = budget ? (batch) => budget.run(batch) : (batch) => batch();

    const warnings: string[] = [];
    if (requestedLimit > MAX_LIMIT) {
      warnings.push(`limit was clamped to ${MAX_LIMIT} from ${requestedLimit}.`);
    }
    const startedAt = Date.now();

    const jarAnalysis = await analyzeModJar(jarPath);
    if (jarAnalysis.jarKind === "source") {
      warnings.push("Detected source jar; searching Java entries directly without decompilation.");
      const directResult = await this.searchSourceJarEntriesDirect({
        jarPath,
        query,
        searchType,
        limit,
        regex,
        runBatch
      });
      log("info", "mod-search.done", {
        jarPath,
        query,
        searchType,
        hitCount: directResult.hits.length,
        durationMs: Date.now() - startedAt
      });
      return {
        query,
        searchType,
        hits: directResult.hits,
        totalHits: directResult.totalHits,
        truncated: directResult.truncated,
        warnings
      };
    }

    const decompileResult = await this.modDecompileService.decompileModJar({ jarPath });
    const outputDir = decompileResult.outputDir;
    warnings.push(...decompileResult.warnings);
    const classNames = decompileResult.files ?? [];

    const hits: SearchModSourceHit[] = [];
    let totalHits = 0;
    let reachedLimit = false;

    for (
      let batchStartIndex = 0;
      batchStartIndex < classNames.length;
      batchStartIndex += DECOMPILED_JAVA_READ_CONCURRENCY
    ) {
      if (hits.length >= limit) {
        reachedLimit = true;
        break;
      }

      const batchClassNames = classNames.slice(
        batchStartIndex,
        batchStartIndex + DECOMPILED_JAVA_READ_CONCURRENCY
      );
      // The batch's files are read and split into lines outside the regex budget.
      const contents = searchesLines(searchType)
        ? await mapWithConcurrencyLimit(
          batchClassNames,
          DECOMPILED_JAVA_READ_CONCURRENCY,
          async (className) => this.readDecompiledClassFile(outputDir, className)
        )
        : undefined;
      const files = batchClassNames.map((className, index) =>
        batchFile(className, decompiledFilePath(className), contents?.[index]?.split("\n"))
      );
      const batchHits = collectBatchHits(files, searchType, regex, limit - hits.length, runBatch).hits;
      hits.push(...batchHits);
      totalHits += batchHits.length;

      if (hits.length >= limit) {
        reachedLimit = true;
        break;
      }
    }

    log("info", "mod-search.done", {
      jarPath,
      query,
      searchType,
      hitCount: hits.length,
      durationMs: Date.now() - startedAt
    });

    return {
      query,
      searchType,
      hits,
      totalHits,
      truncated: reachedLimit,
      warnings
    };
  }

  private async searchSourceJarEntriesDirect(input: {
    jarPath: string;
    query: string;
    searchType: SearchModSourceSearchType;
    limit: number;
    regex: RegExp;
    runBatch: RegexBatchRunner;
  }): Promise<{ hits: SearchModSourceHit[]; totalHits: number; truncated: boolean }> {
    const hits: SearchModSourceHit[] = [];
    let reachedLimit = false;

    // Entries are read and split into lines outside the regex budget, then
    // matched a batch at a time; the loop below checks the limit before adding an entry.
    const matchEntries = (entries: Array<{ filePath: string; content: string }>): void => {
      const files = entries.map((entry) =>
        batchFile(sourcePathToFqcn(entry.filePath), entry.filePath, searchesLines(input.searchType) ? entry.content.split("\n") : undefined)
      );
      const { hits: batchHits, filledAt } = collectBatchHits(files, input.searchType, input.regex, input.limit - hits.length, input.runBatch);
      hits.push(...batchHits);
      if (filledAt !== undefined) {
        // Cut short when the entry has lines left to search, or another entry follows
        // in this batch; an entry after the batch is checked by the loop below.
        const lines = files[filledAt.file]!.lines;
        const linesLeft = lines !== undefined && filledAt.line + 1 < lines.length;
        if (linesLeft || filledAt.file < files.length - 1) {
          reachedLimit = true;
        }
      }
    };

    // An entry over the server's content limit is skipped, not inflated whole.
    const maxEntryBytes = this.modDecompileService.config.maxContentBytes;
    let batch: Array<{ filePath: string; content: string }> = [];
    for await (const entry of iterateJavaEntriesAsUtf8(input.jarPath, maxEntryBytes)) {
      if (hits.length >= input.limit) {
        reachedLimit = true;
        break;
      }
      batch.push(entry);
      if (batch.length >= REGEX_FILE_BATCH_SIZE) {
        matchEntries(batch);
        batch = [];
      }
    }
    if (batch.length > 0) {
      matchEntries(batch);
    }

    return {
      hits,
      totalHits: hits.length,
      truncated: reachedLimit
    };
  }

  /** The text of a decompiled class, or undefined when it cannot be read. */
  private async readDecompiledClassFile(outputDir: string, className: string): Promise<string | undefined> {
    try {
      return await readFile(join(outputDir, decompiledFilePath(className)), "utf8");
    } catch {
      return undefined;
    }
  }
}

function extractSymbolName(line: string, type: "method" | "field"): string {
  const trimmed = line.trim();
  if (type === "method") {
    // Extract method name: last identifier before '('
    const match = trimmed.match(/(\w+)\s*\(/);
    return match?.[1] ?? trimmed.slice(0, 60);
  }
  // Extract field name: last identifier before '=' or ';'
  const match = trimmed.match(/(\w+)\s*[;=]/);
  return match?.[1] ?? trimmed.slice(0, 60);
}
