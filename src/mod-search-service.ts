import { readFile as readFileCallback } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

import { mapWithConcurrencyLimit } from "./concurrency.js";
import { createError, ERROR_CODES } from "./errors.js";
import { log } from "./logger.js";
import { ModDecompileService } from "./mod-decompile-service.js";
import { validateAndNormalizeJarPath } from "./path-resolver.js";
import { detectModJarKind } from "./mod-analyzer.js";
import { RegexBudget } from "./regex-budget.js";
import { extractLineContext, sourcePathToFqcn } from "./source/shared-utils.js";
import { iterateJavaEntriesAsUtf8 } from "./source-jar-reader.js";
import { memberDeclarationText } from "./symbols/symbol-extractor.js";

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
// The callback API has lower per-file overhead for the many small files
// in a decompiled mod. Keep each batch asynchronous and bounded.
const readFile = promisify(readFileCallback);
const DECOMPILED_JAVA_READ_CONCURRENCY = 8;
/**
 * Files matched per regex budget run. Files are read outside the budget a
 * batch at a time, decompiled ones concurrently; one vm call costs about 0.2 ms.
 */
const REGEX_FILE_BATCH_SIZE = DECOMPILED_JAVA_READ_CONCURRENCY;
// A decompiled class-name search already has every name in memory.
const REGEX_CLASS_NAME_BATCH_SIZE = 256;
/** How the regex budget error tells a mod-search caller to search less text. */
const REGEX_BUDGET_NARROWING = 'Or search class names only with searchType "class".';

const ACCESS_MODIFIER = /^\s*(?:public|private|protected)\s+/;
// A field declaration: a line that starts with an access modifier, then any
// number of the other modifiers, a qualified type with an optional generic
// argument list (spaces and commas allowed, no `(`, `)`, `;` or `=`), nested
// type and array pairs, then the name and `;` or `=`. Each repeat uses a keyword
// or a single character class followed by a distinct delimiter, so no input
// backtracks catastrophically.
const FIELD_PATTERN =
  /^(?:public|protected|private)\s+(?:(?:static|final|volatile|transient)\s+)*[\w.$]+(?:<[^();=]*>(?:\.[\w$]+)*)?(?:\s*\[\])*\s+([\w$]+)\s*[;=]/;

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

/** One file of a match batch: its class names and, when its lines are searched, its lines. */
type BatchFile = { className: string; simpleClassName: string; filePath: string; lines: string[] | undefined };

function batchFile(className: string, filePath: string, lines: string[] | undefined): BatchFile {
  return { className, simpleClassName: className.split(".").pop() ?? className, filePath, lines };
}

/**
 * A hit position in a batch: the class name of file `file` (line -1), or its
 * line `line` (0-based) with the line's type.
 */
type BatchMatch = { file: number; line: number; lineType?: "method" | "field" | "content"; memberName?: string };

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
      const text = lines[line]!;
      const declaration = ACCESS_MODIFIER.test(text) ? memberDeclarationText(text) : undefined;
      const fieldName = declaration ? FIELD_PATTERN.exec(declaration)?.[1] : undefined;
      const methodName = !fieldName && declaration?.includes("(") ? extractMethodName(declaration) : undefined;
      const lineType = fieldName ? "field" : methodName ? "method" : "content";
      if (searchType !== "all" && searchType !== lineType) {
        continue;
      }
      matches.push({ file, line, lineType, memberName: fieldName ?? methodName });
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
    name: match.memberName ?? file.className,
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
    const startedAt = performance.now();

    if (await detectModJarKind(jarPath) === "source") {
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
        durationMs: Math.round(performance.now() - startedAt)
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

    const readLines = searchesLines(searchType);
    const batchSize = readLines ? REGEX_FILE_BATCH_SIZE : REGEX_CLASS_NAME_BATCH_SIZE;
    for (let batchStartIndex = 0; batchStartIndex < classNames.length; batchStartIndex += batchSize) {
      const batchClassNames = classNames.slice(batchStartIndex, batchStartIndex + batchSize);
      // The batch's files are read and split into lines outside the regex budget.
      const contents = readLines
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
      durationMs: Math.round(performance.now() - startedAt)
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

    let batch: Array<{ filePath: string; content: string }> = [];
    const flushBatch = (): void => {
      const files = batch.map((entry) =>
        batchFile(sourcePathToFqcn(entry.filePath), entry.filePath, searchesLines(input.searchType) ? entry.content.split("\n") : undefined)
      );
      batch = [];
      const { hits: batchHits, filledAt } = collectBatchHits(files, input.searchType, input.regex, input.limit - hits.length, input.runBatch);
      hits.push(...batchHits);
      if (filledAt !== undefined) {
        const lines = files[filledAt.file]!.lines;
        reachedLimit = filledAt.file < files.length - 1 || (lines !== undefined && filledAt.line + 1 < lines.length);
      }
    };

    // Read-ahead amortizes the regex watchdog. An error while reading a later
    // entry must not discard a page that already contains the requested hits.
    const maxEntryBytes = this.modDecompileService.config.maxContentBytes;
    try {
      for await (const entry of iterateJavaEntriesAsUtf8(input.jarPath, maxEntryBytes)) {
        if (hits.length >= input.limit) {
          reachedLimit = true;
          break;
        }
        batch.push(entry);
        if (batch.length === REGEX_FILE_BATCH_SIZE) {
          flushBatch();
          if (reachedLimit) break;
        }
      }
    } catch (error) {
      if (batch.length > 0) flushBatch();
      if (hits.length < input.limit) throw error;
      reachedLimit = true;
    }
    if (batch.length > 0) flushBatch();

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

function extractMethodName(line: string): string {
  const trimmed = line.trim();
  const match = trimmed.match(/(?<![\w$])([\w$]+)\s*\(/);
  return match?.[1] ?? trimmed.slice(0, 60);
}
