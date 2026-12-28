import Database, { type Statement } from "./sqlite.js";
import { createHash } from "node:crypto";
import type { FileRow, PagedResult } from "../types.js";
import { createError, ERROR_CODES } from "../errors.js";
import { log } from "../logger.js";

type SqliteDatabase = InstanceType<typeof Database>;

type CursorPayload = {
  sortKey: string;
};

type SearchCursorPayload = {
  score: number;
  filePath: string;
};

interface IndexedFile {
  filePath: string;
  content: string;
  contentBytes: number;
  contentHash: string;
}

interface ListFilesOptions {
  limit: number;
  cursor?: string;
  prefix?: string;
}

interface SearchFilesOptions {
  limit: number;
  query: string;
  match?: "exact" | "prefix" | "contains" | "regex";
  cursor?: string;
  mode?: "mixed" | "text" | "path";
  fetchLimitOverride?: number;
  /**
   * Literal file_path prefix (e.g. `net/minecraft/`) that narrows the candidate
   * queries through an escaped, ASCII case-insensitive `LIKE prefix%`. That match
   * set is a superset of a case-sensitive startsWith, so callers keep their own
   * exact scope check on the returned candidates.
   */
  pathPrefix?: string;
}

interface SearchFileCandidateResult {
  filePath: string;
  score: number;
  matchedIn: "path" | "content" | "both";
}

interface FileSizeRow {
  file_path: string;
  content_bytes: number;
}

function fileSize(row: FileSizeRow) {
  return { filePath: row.file_path, contentBytes: row.content_bytes };
}

function invalidCursorError() {
  return createError({
    code: ERROR_CODES.INVALID_INPUT,
    message: "Invalid pagination cursor.",
    details: {
      nextAction: "Omit the cursor parameter to start from the first page, or use a cursor value from a previous response."
    }
  });
}

/** Decode a base64 JSON cursor; anything undecodable or rejected by `guard` is an invalid cursor. */
function parseJsonCursor<T>(cursor: string | undefined, guard: (parsed: unknown) => parsed is T): T | undefined {
  if (!cursor) {
    return undefined;
  }

  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64").toString("utf8"));
    if (guard(parsed)) {
      return parsed;
    }
  } catch {
    // Falls through to the invalid-cursor error below.
  }
  throw invalidCursorError();
}

function buildCursor(sortKey: string): string {
  return Buffer.from(JSON.stringify({ sortKey } as CursorPayload), "utf8").toString("base64");
}

function parseCursor(cursor: string | undefined): CursorPayload | undefined {
  return parseJsonCursor(cursor, (parsed): parsed is CursorPayload => typeof (parsed as CursorPayload).sortKey === "string");
}

function buildSearchCursor(score: number, filePath: string): string {
  return Buffer.from(JSON.stringify({ score, filePath } as SearchCursorPayload), "utf8").toString("base64");
}

function parseSearchCursor(cursor: string | undefined): SearchCursorPayload | undefined {
  return parseJsonCursor(
    cursor,
    (parsed): parsed is SearchCursorPayload =>
      typeof (parsed as SearchCursorPayload).score === "number" &&
      typeof (parsed as SearchCursorPayload).filePath === "string"
  );
}

function compareFilePaths(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareSearchOrdering(
  left: { score: number; filePath: string },
  right: { score: number; filePath: string }
): number {
  if (right.score !== left.score) {
    return right.score - left.score;
  }
  return compareFilePaths(left.filePath, right.filePath);
}

function isAfterSearchCursor(
  hit: { score: number; filePath: string },
  cursor: SearchCursorPayload
): boolean {
  if (hit.score < cursor.score) {
    return true;
  }
  if (hit.score > cursor.score) {
    return false;
  }
  return compareFilePaths(hit.filePath, cursor.filePath) > 0;
}

function tokenizeIndexedQuery(query: string): string[] {
  return query.match(/[\p{L}\p{N}]+/gu) ?? [];
}

/**
 * Quote a token so FTS5 reads it as a string literal instead of grammar. Real
 * Minecraft identifiers tokenize into operator keywords (`BooleanOp.AND` ->
 * `BooleanOp AND`), which unquoted is either a syntax error or - mid-query, as
 * in `a NOT b` - a silent change of meaning.
 */
function quoteIndexedToken(token: string): string {
  return `"${token.replace(/"/g, '""')}"`;
}

function buildIndexedMatchQuery(
  query: string,
  match: SearchFilesOptions["match"]
): string {
  const tokens = tokenizeIndexedQuery(query.trim());
  if (tokens.length === 0) {
    return query.trim();
  }

  // Separator-heavy queries become an order-agnostic FTS5 MATCH expression.
  // Whitespace is implicit AND, which keeps "dispatcher.register" on the indexed
  // path while SourceService re-checks hydrated path/content matches before
  // returning hits. Callers can still use literal mode for exact substring scans.
  return tokens.map((token, index) => {
    const quoted = quoteIndexedToken(token);
    if (match === "prefix" && index === tokens.length - 1) {
      return `${quoted}*`;
    }
    return quoted;
  }).join(" ");
}

/** Escape LIKE wildcards so the needle is matched literally under ESCAPE '\'. */
function escapeLikeNeedle(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

/** Escape SQLite GLOB metacharacters inside a literal path prefix. */
function escapeGlobLiteral(value: string): string {
  return value.replace(/\*|\?|\[/g, (character) => `[${character}]`);
}

function handleFtsSyntaxError(error: unknown, artifactId: string, query: string): void {
  const message = error instanceof Error ? error.message : String(error);
  if (!/fts5:\s*syntax error/i.test(message)) throw error;
  log("warn", "storage.files.fts_syntax_error", { artifactId, query, message });
}

export class FilesRepo {
  private readonly deleteStmt;
  private readonly insertFilesStmt;
  private readonly getContentStmt;
  private readonly listStmt;
  private readonly listRowsStmt;
  private readonly scanContentStmt;
  private readonly searchPathStmt;
  private readonly searchContentLikePathsStmt;
  private readonly searchScopedContentLikePathsStmt;
  private readonly searchFtsStmt;
  private readonly matchingTextPathsStmt;
  private readonly matchingTextContentsStmt;
  private readonly getByPathsStmtCache = new Map<number, ReturnType<SqliteDatabase["prepare"]>>();
  private readonly classLookupStmtCache = new Map<string, ReturnType<SqliteDatabase["prepare"]>>();

  constructor(private readonly db: SqliteDatabase) {
    this.deleteStmt = this.db.prepare(`
      DELETE FROM files WHERE artifact_id = ?
    `);

    this.insertFilesStmt = this.db.prepare(`
      INSERT INTO files (artifact_id, file_path, content, content_bytes, content_hash)
      VALUES (?, ?, ?, ?, ?)
    `);

    this.getContentStmt = this.db.prepare(`
      SELECT artifact_id, file_path, content, content_bytes, content_hash
      FROM files
      WHERE artifact_id = ? AND file_path = ?
      LIMIT 1
    `);

    this.listStmt = this.db.prepare(`
      SELECT artifact_id, file_path
      FROM files
      WHERE artifact_id = ? AND file_path > ? AND (? IS NULL OR file_path LIKE ? ESCAPE '\\')
      ORDER BY file_path ASC
      LIMIT ?
    `);

    this.listRowsStmt = this.db.prepare<FileSizeRow>(`
      SELECT file_path, content_bytes
      FROM files
      WHERE artifact_id = ? AND file_path > ? AND (? IS NULL OR file_path LIKE ? ESCAPE '\\')
      ORDER BY file_path ASC
      LIMIT ?
    `);

    this.scanContentStmt = this.db.prepare<Pick<FileRow, "filePath" | "content" | "contentBytes">>(`
      SELECT file_path AS filePath, content, content_bytes AS contentBytes
      FROM files
      WHERE artifact_id = ? AND file_path > ?
      ORDER BY file_path ASC LIMIT ?
    `);

    this.searchPathStmt = this.db.prepare<{ file_path: string }>(`
      SELECT file_path
      FROM files
      WHERE artifact_id = ? AND file_path LIKE ? ESCAPE '\\'
        AND (? IS NULL OR file_path LIKE ? ESCAPE '\\')
      ORDER BY file_path ASC
      LIMIT ?
    `);

    this.searchContentLikePathsStmt = this.db.prepare<FileSizeRow>(`
      SELECT file_path, content_bytes
      FROM files
      WHERE artifact_id = ? AND content LIKE ? ESCAPE '\\'
      ORDER BY file_path ASC
      LIMIT ?
    `);

    this.searchScopedContentLikePathsStmt = this.db.prepare<FileSizeRow>(`
      SELECT file_path, content_bytes
      FROM files
      WHERE artifact_id = ? AND file_path GLOB ?
        AND (content LIKE ? ESCAPE '\\' OR length(content) <> content_bytes)
      ORDER BY file_path ASC
      LIMIT ?
    `);

    // files_fts is one external-content table shared by every cached artifact,
    // and its artifact_id column is UNINDEXED, so MATCH alone ranks and reads the
    // matching rows of all artifacts. The rowid bounds - the least and greatest
    // rowid of this artifact's in-scope files rows, read from the files indexes -
    // let FTS5 rank only that range (a scoped bound reads the covering path
    // index, which INDEXED BY pins). The bounds are coalesced to the empty range
    // [1, 0] because FTS5 reads a NULL bound as unbounded, which would rank every
    // artifact's matches for an unknown artifact or an empty scope. The range is
    // only a superset: rows of other artifacts can sit inside it, so the
    // artifact_id and scope filters on f, not the range, decide which rows are
    // returned. CROSS JOIN keeps files_fts as the outer loop, so FTS5 receives
    // the bounds. Rows of equal rank are ordered by rowid, the order the
    // rank-only statement produced, so which rows a LIMIT keeps does not depend
    // on the engine's sorter.
    const ftsCandidates = `
      FROM files_fts CROSS JOIN files AS f ON f.rowid = files_fts.rowid
      WHERE files_fts MATCH :match
        AND files_fts.rowid >= coalesce(CASE WHEN :scope IS NULL
            THEN (SELECT min(a.rowid) FROM files AS a WHERE a.artifact_id = :aid)
            ELSE (SELECT min(w.rowid) FROM files AS w INDEXED BY idx_files_path WHERE w.artifact_id = :aid AND w.file_path LIKE :scope ESCAPE '\\')
          END, 1)
        AND files_fts.rowid <= coalesce(CASE WHEN :scope IS NULL
            THEN (SELECT max(a.rowid) FROM files AS a WHERE a.artifact_id = :aid)
            ELSE (SELECT max(w.rowid) FROM files AS w INDEXED BY idx_files_path WHERE w.artifact_id = :aid AND w.file_path LIKE :scope ESCAPE '\\')
          END, 0)
        AND f.artifact_id = :aid
        AND (:scope IS NULL OR f.file_path LIKE :scope ESCAPE '\\')
    `;
    this.searchFtsStmt = this.db.prepare(`
      SELECT f.file_path, files_fts.rank ${ftsCandidates}
      ORDER BY files_fts.rank, files_fts.rowid
      LIMIT :limit
    `);
    // Source search scores verified hits itself. Asking FTS5 for their
    // rank too would sort a potentially large set only to discard the order.
    this.matchingTextPathsStmt = this.db.prepare<{ file_path: string }>(`
      SELECT f.file_path ${ftsCandidates}
    `);
    this.matchingTextContentsStmt = this.db.prepare<Pick<FileRow, "filePath" | "content">>(`
      SELECT f.file_path AS filePath, f.content ${ftsCandidates}
    `);
  }

  clearFilesForArtifact(artifactId: string): void {
    this.deleteStmt.run([artifactId]);
  }

  insertFilesForArtifact(artifactId: string, files: IndexedFile[]): void {
    for (const file of files) {
      const contentHash = file.contentHash || createHash("sha256").update(file.content).digest("hex");
      this.insertFilesStmt.run([
        artifactId,
        file.filePath,
        file.content,
        file.contentBytes,
        contentHash
      ]);
    }
  }

  replaceFilesForArtifact(artifactId: string, files: IndexedFile[]): void {
    const transaction = this.db.transaction(() => {
      this.clearFilesForArtifact(artifactId);
      this.insertFilesForArtifact(artifactId, files);
    });
    transaction();
  }

  getFileContent(artifactId: string, filePath: string): FileRow | undefined {
    const row = this.getContentStmt.get([artifactId, filePath]) as {
      artifact_id: string;
      file_path: string;
      content: string;
      content_bytes: number;
      content_hash: string;
    } | undefined;

    if (!row) {
      return undefined;
    }

    return {
      artifactId: row.artifact_id,
      filePath: row.file_path,
      content: row.content,
      contentBytes: row.content_bytes,
      contentHash: row.content_hash
    };
  }

  listFiles(artifactId: string, options: ListFilesOptions): PagedResult<string> {
    const cursor = parseCursor(options.cursor);
    const limit = Math.max(1, options.limit);
    const rows = this.listStmt.all(
      artifactId,
      cursor?.sortKey ?? "",
      options.prefix ?? null,
      options.prefix != null ? `${escapeLikeNeedle(options.prefix)}%` : "",
      limit + 1
    ) as { file_path: string }[];

    const hasMore = rows.length > limit;
    if (hasMore) rows.pop();
    return {
      items: rows.map((row) => row.file_path),
      nextCursor: hasMore ? buildCursor(rows[limit - 1]!.file_path) : undefined
    };
  }

  iterateFileContents(artifactId: string) {
    return this.scanContentStmt.iterate(artifactId, "", -1);
  }

  // An unfiltered scan needs every body until the crossing file. Stop the
  // SQLite iterator there, even in the middle of a page.
  scanContentPage(artifactId: string, after: string, limit: number, remainingBytes: number) {
    const items = [];
    for (const row of this.scanContentStmt.iterate(artifactId, after, limit)) {
      items.push(row);
      remainingBytes -= row.contentBytes;
      if (remainingBytes <= 0) break;
    }
    const last = items.at(-1);
    const more = remainingBytes <= 0 && last ? this.listStmt.get(artifactId, last.filePath, null, "", 1) : undefined;
    return { items, remainingBytes, truncated: more !== undefined };
  }

  listFileSizes(artifactId: string, options: ListFilesOptions) {
    const cursor = parseCursor(options.cursor);
    const limit = Math.max(1, options.limit);
    const rows = this.listRowsStmt.all(
      artifactId,
      cursor?.sortKey ?? "",
      options.prefix ?? null,
      options.prefix != null ? `${escapeLikeNeedle(options.prefix)}%` : "",
      limit + 1
    );
    const hasMore = rows.length > limit;
    if (hasMore) rows.pop();
    return {
      items: rows.map(fileSize),
      nextCursor: hasMore ? buildCursor(rows[limit - 1]!.file_path) : undefined
    };
  }

  /**
   * Read candidate file paths for an ASCII needle. SQLite LIKE folds ASCII case.
   * The caller verifies the match and the full scope in JavaScript.
   * A literal path prefix uses a case-sensitive GLOB. That query also retains rows
   * whose character count differs from their UTF-8 byte count, covering Unicode
   * case folds and text after an embedded NUL.
   */
  searchContentLikeCandidatePaths(
    artifactId: string,
    needle: string,
    limit: number,
    pathPrefix?: string
  ) {
    const pattern = `%${escapeLikeNeedle(needle)}%`;
    const candidateLimit = Math.max(1, limit);
    const rows = pathPrefix
      ? this.searchScopedContentLikePathsStmt.all(
          artifactId,
          `${escapeGlobLiteral(pathPrefix)}*`,
          pattern,
          candidateLimit
        )
      : this.searchContentLikePathsStmt.all(artifactId, pattern, candidateLimit);
    return rows.map(fileSize);
  }

  getFileContentsByPaths(artifactId: string, filePaths: string[]): FileRow[] {
    if (filePaths.length === 0) {
      return [];
    }
    const uniquePaths = [...new Set(filePaths)];
    const stmt = this.getFileContentsByPathsStmt(uniquePaths.length);
    const rows = stmt.all(artifactId, ...uniquePaths) as {
      artifact_id: string;
      file_path: string;
      content: string;
      content_bytes: number;
      content_hash: string;
    }[];

    const byPath = new Map(
      rows.map((row) => [
        row.file_path,
        {
          artifactId: row.artifact_id,
          filePath: row.file_path,
          content: row.content,
          contentBytes: row.content_bytes,
          contentHash: row.content_hash
        } as FileRow
      ])
    );

    return uniquePaths.map((path) => byPath.get(path)).filter((row): row is FileRow => row != null);
  }

  /** Stream one intent's candidates without cutting off later verified hits. */
  *iterateFileCandidatePaths(
    artifactId: string,
    options: Pick<SearchFilesOptions, "query" | "match" | "pathPrefix"> & { mode: "path" | "text" }
  ): IterableIterator<string> {
    const query = options.query.trim();
    if (!query) return;
    const scope = options.pathPrefix ? `${escapeLikeNeedle(options.pathPrefix)}%` : null;
    if (options.mode === "path") {
      const like = `%${escapeLikeNeedle(query)}%`;
      for (const row of this.searchPathStmt.iterate(artifactId, like, scope, scope, -1)) {
        yield row.file_path;
      }
      return;
    }

    for (const row of this.matchingText(this.matchingTextPathsStmt, artifactId, query, options.match, scope)) {
      yield row.file_path;
    }
  }

  /** With no scope to verify, read each body while FTS already has its file row. */
  iterateTextCandidateContents(artifactId: string, query: string, match: SearchFilesOptions["match"]) {
    return this.matchingText(this.matchingTextContentsStmt, artifactId, query, match, null);
  }

  private *matchingText<T>(
    statement: Statement<T>,
    artifactId: string,
    query: string,
    mode: SearchFilesOptions["match"],
    scope: string | null
  ): IterableIterator<T> {
    const match = buildIndexedMatchQuery(query, mode);
    try {
      yield* statement.iterate({ aid: artifactId, match, scope });
    } catch (error) {
      handleFtsSyntaxError(error, artifactId, match);
    }
  }

  searchFileCandidates(
    artifactId: string,
    options: SearchFilesOptions
  ): PagedResult<SearchFileCandidateResult> & { scannedRows: number; dbRoundtrips: number } {
    const normalized = options.query.trim();
    if (!normalized) {
      return { items: [], nextCursor: undefined, scannedRows: 0, dbRoundtrips: 0 };
    }

    const cursor = parseSearchCursor(options.cursor);
    const likeQuery = `%${escapeLikeNeedle(normalized)}%`;
    const ftsQuery = buildIndexedMatchQuery(normalized, options.match);
    const scopePattern = options.pathPrefix ? `${escapeLikeNeedle(options.pathPrefix)}%` : null;
    const mode = options.mode ?? "mixed";

    // Cursor-adaptive fetch limit: when no cursor, use a generous limit;
    // with cursor + SQL pushdown, we need far fewer rows.
    const baseFetchLimit = options.fetchLimitOverride
      ?? (cursor ? Math.max(options.limit * 3, 50) : Math.max(options.limit * 5, 200));
    const fetchLimit = baseFetchLimit;

    // When cursor score is below all possible bands, skip both queries
    const cursorExhausted = cursor != null && cursor.score < 100;
    const includePath = mode !== "text" && !cursorExhausted;
    const includeContent = mode !== "path" && !cursorExhausted;

    const pathRows: { file_path: string }[] = includePath
      ? this.searchPathStmt.all(artifactId, likeQuery, scopePattern, scopePattern, fetchLimit)
      : [];

    const merged: SearchFileCandidateResult[] = pathRows.map((row) => ({
      filePath: row.file_path,
      score: 120,
      matchedIn: "path" as const
    }));
    const mergedByPath = new Map<string, SearchFileCandidateResult>(merged.map((hit) => [hit.filePath, hit]));

    let contentRows: { file_path: string; rank: number }[] = [];
    if (includeContent && ftsQuery) {
      try {
        contentRows = this.searchFtsStmt.all({
          aid: artifactId,
          match: ftsQuery,
          scope: scopePattern,
          limit: fetchLimit
        }) as {
          file_path: string;
          rank: number;
        }[];
      } catch (error) {
        handleFtsSyntaxError(error, artifactId, ftsQuery);
      }
    }

    for (const row of contentRows) {
      // BM25 rank is negative (lower = better). Clamp -rank to [0, 19] for sub-tier scoring.
      const rankBonus = Math.min(19, Math.max(0, Math.round(-row.rank)));
      const existing = mergedByPath.get(row.file_path);
      if (existing) {
        existing.matchedIn = "both";
        existing.score = 140 + rankBonus;
        continue;
      }

      merged.push({
        filePath: row.file_path,
        score: 100 + rankBonus,
        matchedIn: "content"
      });
      mergedByPath.set(row.file_path, merged[merged.length - 1]);
    }

    const ordered = merged.sort(compareSearchOrdering);
    // Safety-net: still apply cursor filter for any rows that slipped through
    const filtered = cursor ? ordered.filter((hit) => isAfterSearchCursor(hit, cursor)) : ordered;
    const page = filtered.slice(0, options.limit);
    const hasMore = filtered.length > page.length;
    const nextCursor =
      hasMore && page.length > 0
        ? buildSearchCursor(page[page.length - 1].score, page[page.length - 1].filePath)
        : undefined;

    return {
      items: page,
      nextCursor,
      scannedRows: pathRows.length + contentRows.length,
      dbRoundtrips: (includePath ? 1 : 0) + (includeContent ? 1 : 0)
    };
  }

  private getClassLookupStmt(exactPathCount: number, usePrefixRange: boolean): ReturnType<SqliteDatabase["prepare"]> {
    const key = `${exactPathCount}:${usePrefixRange}`;
    const cached = this.classLookupStmtCache.get(key);
    if (cached) {
      return cached;
    }

    const exactPlaceholders = Array.from({ length: exactPathCount }, () => "?").join(", ");
    const packagePredicate = usePrefixRange
      ? "file_path >= ? AND file_path < ?"
      : "(? = '' OR instr(file_path, ?) = 1)";
    // COALESCE evaluates the ranked fallbacks only on an exact miss. Ranking
    // all three sources together scanned the artifact even for a known path.
    const statement = this.db.prepare(`
      WITH exact_file AS (
        SELECT file_path
        FROM files
        WHERE artifact_id = ?
          AND file_path IN (${exactPlaceholders})
        ORDER BY file_path ASC LIMIT 1
      ), ranked_candidates AS (
        SELECT file_path,
          CASE
            WHEN qualified_name = ? THEN 1
            WHEN symbol_name = ? THEN 2
            ELSE 3
          END AS rank
        FROM symbols
        WHERE artifact_id = ?
          AND symbol_kind = 'class'
          AND (
            qualified_name = ?
            OR symbol_name = ?
            OR qualified_name LIKE ?
          )
          AND ${packagePredicate}

        UNION ALL

        SELECT file_path, 4 AS rank
        FROM files
        WHERE artifact_id = ?
          AND (file_path = ? OR file_path LIKE ? ESCAPE '\\')
          AND ${packagePredicate}
      )
      SELECT coalesce(
        (SELECT file_path FROM exact_file),
        (SELECT file_path FROM ranked_candidates ORDER BY rank ASC, file_path ASC LIMIT 1)
      ) AS file_path
    `);

    this.classLookupStmtCache.set(key, statement);
    return statement;
  }

  findBestClassLookupPath(
    artifactId: string,
    exactFilePaths: string[],
    qualifiedClassName: string,
    simpleName: string,
    expectedPrefix: string
  ): string | undefined {
    const normalizedExactFilePaths = [...new Set(exactFilePaths.map((entry) => entry.trim()).filter(Boolean))];
    const normalizedClassName = qualifiedClassName.trim();
    const normalizedSimpleName = simpleName.trim();
    if (normalizedExactFilePaths.length === 0 || !normalizedClassName || !normalizedSimpleName) {
      return undefined;
    }

    // A slash-terminated path prefix has the exact exclusive upper bound
    // obtained by replacing its final slash with the next byte, "0".
    const usePrefixRange = expectedPrefix.endsWith("/");
    const prefixParams = [expectedPrefix, usePrefixRange ? expectedPrefix.slice(0, -1) + "0" : expectedPrefix];
    const stmt = this.getClassLookupStmt(normalizedExactFilePaths.length, usePrefixRange);
    const fileName = `${normalizedSimpleName}.java`;
    const row = stmt.get(
      artifactId,
      ...normalizedExactFilePaths,
      normalizedClassName,
      normalizedSimpleName,
      artifactId,
      normalizedClassName,
      normalizedSimpleName,
      `%.${normalizedSimpleName}`,
      ...prefixParams,
      artifactId,
      fileName,
      `%/${fileName}`,
      ...prefixParams
    ) as { file_path: string | null };

    return row.file_path ?? undefined;
  }

  private getFileContentsByPathsStmt(pathCount: number) {
    const normalizedCount = Math.max(1, Math.trunc(pathCount));
    const cached = this.getByPathsStmtCache.get(normalizedCount);
    if (cached) {
      this.getByPathsStmtCache.delete(normalizedCount);
      this.getByPathsStmtCache.set(normalizedCount, cached);
      return cached;
    }

    if (this.getByPathsStmtCache.size >= 64) {
      const oldestKey = this.getByPathsStmtCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.getByPathsStmtCache.delete(oldestKey);
      }
    }

    const placeholders = Array.from({ length: normalizedCount }, () => "?").join(", ");
    const stmt = this.db.prepare(`
      SELECT artifact_id, file_path, content, content_bytes, content_hash
      FROM files
      WHERE artifact_id = ? AND file_path IN (${placeholders})
    `);
    this.getByPathsStmtCache.set(normalizedCount, stmt);
    return stmt;
  }
}
