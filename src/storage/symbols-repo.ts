import Database from "./sqlite.js";
import type { SymbolRow } from "../types.js";

type SqliteDatabase = InstanceType<typeof Database>;
const SQLITE_MAX_LIKE_PATTERN_LENGTH = 50_000;

interface IndexedSymbol {
  filePath: string;
  symbolKind: string;
  symbolName: string;
  qualifiedName: string | undefined;
  line: number;
}

interface StoredSymbol {
  file_path: string;
  symbol_kind: string;
  symbol_name: string;
  qualified_name: string | null;
  line: number;
}

type ScopedSymbolMatch = "exact" | "prefix" | "contains";

interface FindScopedSymbolsOptions {
  artifactId: string;
  query: string;
  match: ScopedSymbolMatch;
  symbolKind?: string;
  /**
   * Restrict results to these symbol kinds via a bound `symbol_kind IN (...)` clause.
   * Combined with the singular `symbolKind` it ANDs (both apply). An empty array is
   * ignored (degrades to no kind filter) to avoid emitting an invalid `IN ()`.
   */
  symbolKinds?: string[];
  packagePrefix?: string;
  filePathLike?: string;
  limit?: number;
}

function toSymbolRow(artifactId: string, row: StoredSymbol): SymbolRow {
  return {
    artifactId,
    filePath: row.file_path,
    symbolKind: row.symbol_kind,
    symbolName: row.symbol_name,
    qualifiedName: row.qualified_name ?? undefined,
    line: row.line
  };
}

function escapeLikeLiteral(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

export class SymbolsRepo {
  private readonly deleteStmt;
  private readonly deleteByFileStmt;
  private readonly insertStmt;
  private readonly listByFileStmt;
  private readonly listByArtifactStmt;
  private readonly listByArtifactKindStmt;
  // Dynamic WHERE-clause builders produce a small bounded set of SQL strings;
  // cache their prepared statements (LRU by SQL text) instead of re-preparing per call.
  private readonly dynamicStmtCache = new Map<string, ReturnType<SqliteDatabase["prepare"]>>();
  private static readonly DYNAMIC_STMT_CACHE_MAX = 64;

  constructor(private readonly db: SqliteDatabase) {
    this.deleteStmt = this.db.prepare(`
      DELETE FROM symbols WHERE artifact_id = ?
    `);

    this.deleteByFileStmt = this.db.prepare(`
      DELETE FROM symbols WHERE artifact_id = ? AND file_path = ?
    `);

    this.listByFileStmt = this.db.prepare<StoredSymbol>(`
      SELECT file_path, symbol_kind, symbol_name, qualified_name, line
      FROM symbols
      WHERE artifact_id = ? AND file_path = ?
    `);

    this.insertStmt = this.db.prepare(`
      INSERT INTO symbols (artifact_id, file_path, symbol_kind, symbol_name, qualified_name, line)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    this.listByArtifactStmt = this.db.prepare(`
      SELECT file_path, symbol_kind, symbol_name, qualified_name, line
      FROM symbols
      WHERE artifact_id = ?
      ORDER BY symbol_name ASC, file_path ASC, line ASC
    `);

    this.listByArtifactKindStmt = this.db.prepare(`
      SELECT file_path, symbol_kind, symbol_name, qualified_name, line
      FROM symbols
      WHERE artifact_id = ? AND symbol_kind = ?
      ORDER BY symbol_name ASC, file_path ASC, line ASC
    `);
  }

  private prepareCached(sql: string): ReturnType<SqliteDatabase["prepare"]> {
    const cached = this.dynamicStmtCache.get(sql);
    if (cached) {
      // Refresh recency so hot statements survive eviction.
      this.dynamicStmtCache.delete(sql);
      this.dynamicStmtCache.set(sql, cached);
      return cached;
    }
    const stmt = this.db.prepare(sql);
    this.dynamicStmtCache.set(sql, stmt);
    if (this.dynamicStmtCache.size > SymbolsRepo.DYNAMIC_STMT_CACHE_MAX) {
      const oldest = this.dynamicStmtCache.keys().next().value;
      if (oldest !== undefined) this.dynamicStmtCache.delete(oldest);
    }
    return stmt;
  }

  clearSymbolsForArtifact(artifactId: string): void {
    this.deleteStmt.run([artifactId]);
  }

  clearSymbolsForFile(artifactId: string, filePath: string): void {
    this.deleteByFileStmt.run(artifactId, filePath);
  }

  listSymbolsForFile(artifactId: string, filePath: string): SymbolRow[] {
    return this.listByFileStmt.all(artifactId, filePath).map((row) => toSymbolRow(artifactId, row));
  }

  insertSymbolsForArtifact(artifactId: string, symbols: IndexedSymbol[]): void {
    for (const item of symbols) {
      this.insertStmt.run([
        artifactId,
        item.filePath,
        item.symbolKind,
        item.symbolName,
        item.qualifiedName ?? null,
        item.line
      ]);
    }
  }

  replaceSymbolsForArtifact(artifactId: string, symbols: IndexedSymbol[]): void {
    const transaction = this.db.transaction(() => {
      this.clearSymbolsForArtifact(artifactId);
      this.insertSymbolsForArtifact(artifactId, symbols);
    });

    transaction();
  }

  /**
   * Streams an artifact's symbols: rows are mapped lazily so callers
   * that filter (e.g. regex symbol search) never materialize the full symbol set.
   * Do not run other statements on this connection while consuming the iterator.
   */
  *iterateSymbolsForArtifact(artifactId: string, symbolKind?: string): IterableIterator<SymbolRow> {
    const rows = (symbolKind
      ? this.listByArtifactKindStmt.iterate(artifactId, symbolKind)
      : this.listByArtifactStmt.iterate(artifactId)) as Iterable<StoredSymbol>;

    for (const row of rows) {
      yield toSymbolRow(artifactId, row);
    }
  }

  findScopedSymbols(options: FindScopedSymbolsOptions): { items: SymbolRow[] } {
    const selection = this.prepareScopedSymbols(options, true);
    if (!selection) {
      return { items: [] };
    }
    const rows = selection.statement.all(...selection.params) as StoredSymbol[];
    return { items: rows.map((row) => toSymbolRow(options.artifactId, row)) };
  }

  /**
   * Streams in findScopedSymbols order by default. A caller that ranks the
   * results itself can skip the sort so SQLite can use a path filter
   * without first collecting every matching symbol name. Consume
   * synchronously without executing other statements on this connection.
   */
  *iterateScopedSymbols(
    options: Omit<FindScopedSymbolsOptions, "limit"> & { orderByName?: boolean }
  ): IterableIterator<SymbolRow> {
    const selection = this.prepareScopedSymbols(options, false, options.orderByName);
    if (!selection) {
      return;
    }
    const rows = selection.statement.iterate(...selection.params) as Iterable<StoredSymbol>;
    for (const row of rows) {
      yield toSymbolRow(options.artifactId, row);
    }
  }

  private prepareScopedSymbols(options: FindScopedSymbolsOptions, useLimit: boolean, orderByName = true) {
    const normalizedQuery = options.query.trim();
    if (!normalizedQuery) {
      return undefined;
    }
    const normalizedLowerQuery = normalizedQuery.toLowerCase();
    const escapedLowerQuery = escapeLikeLiteral(normalizedLowerQuery);

    const params: unknown[] = [options.artifactId];
    const where: string[] = [];
    if (options.symbolKind) {
      where.push("symbol_kind = ?");
      params.push(options.symbolKind);
    }

    const symbolKinds = options.symbolKinds;
    if (symbolKinds && symbolKinds.length > 0) {
      const placeholders = symbolKinds.map(() => "?").join(", ");
      where.push(`symbol_kind IN (${placeholders})`);
      params.push(...symbolKinds);
    }

    let packagePathLike: string | undefined;
    if (options.packagePrefix?.trim()) {
      const normalizedPrefix = options.packagePrefix.replace(/\.+/g, "/").replace(/\/+$/, "");
      packagePathLike = `${escapeLikeLiteral(normalizedPrefix)}/%`;
    }

    const filePathLike = options.filePathLike?.trim() ? options.filePathLike : undefined;
    // SQLite can reject names from the expression index before fetching each
    // symbol's path. Keep path-first LIKE errors for overlong escaped patterns.
    const nameFirst = !useLimit && options.match === "contains" && !options.symbolKind && !symbolKinds?.length
      && packagePathLike !== undefined && filePathLike === undefined
      && Buffer.byteLength(packagePathLike) <= SQLITE_MAX_LIKE_PATTERN_LENGTH
      && Buffer.byteLength(escapedLowerQuery) + 2 <= SQLITE_MAX_LIKE_PATTERN_LENGTH;
    if (packagePathLike !== undefined && !nameFirst) {
      where.push("file_path LIKE ? ESCAPE '\\'");
      params.push(packagePathLike);
    }

    if (filePathLike !== undefined) {
      where.push("file_path LIKE ? ESCAPE '\\'");
      params.push(filePathLike);
    }

    if (options.match === "exact") {
      // The lower() predicate is implied by the case-sensitive equality and never
      // changes the result; it lets the planner use the lower(symbol_name) indexes
      // instead of scanning every symbol of the artifact. Both sides fold through
      // SQLite's lower() (ASCII-only), so non-ASCII capitals still match.
      where.push("lower(symbol_name) = lower(?)");
      params.push(normalizedQuery);
      where.push("symbol_name = ?");
      params.push(normalizedQuery);
    } else if (options.match === "prefix") {
      const likePattern = `${escapedLowerQuery}%`;
      // Printable ASCII has a one-byte successor under SQLite's BINARY collation.
      // With a singular kind filter, the raw name range covers every case variant
      // and the symbol_name index can stop at LIMIT in order. For a kind list,
      // seek on the lower(symbol_name) index. Leave overlong patterns to
      // SQLite so an empty name range cannot skip its LIKE error.
      const canUseNameRange = /^[\x20-\x7E]+$/.test(normalizedQuery)
        && [likePattern, packagePathLike, filePathLike].every((pattern) =>
          pattern === undefined || Buffer.byteLength(pattern) <= SQLITE_MAX_LIKE_PATTERN_LENGTH
        );
      if (canUseNameRange) {
        const last = normalizedLowerQuery.length - 1;
        const upper = normalizedLowerQuery.slice(0, last) + String.fromCharCode(normalizedLowerQuery.charCodeAt(last) + 1);
        const useRawName = options.symbolKind && !symbolKinds?.length;
        const nameKey = useRawName ? "symbol_name" : "lower(symbol_name)";
        where.push(`${nameKey} >= ?`, `${nameKey} < ?`);
        params.push(useRawName ? normalizedLowerQuery.toUpperCase() : normalizedLowerQuery, upper);
      }
      where.push("lower(symbol_name) LIKE ? ESCAPE '\\'");
      params.push(likePattern);
    } else {
      where.push("lower(symbol_name) LIKE ? ESCAPE '\\'");
      params.push(`%${escapedLowerQuery}%`);
    }

    if (nameFirst) {
      where.push("file_path LIKE ? ESCAPE '\\'");
      params.push(packagePathLike);
    }
    if (useLimit) {
      params.push(Math.max(1, options.limit ?? 5000));
    }
    const sql = `
      SELECT file_path, symbol_kind, symbol_name, qualified_name, line
      FROM symbols
      WHERE artifact_id = ?
      ${where.length > 0 ? `AND ${where.join("\n      AND ")}` : ""}
      ${orderByName ? "ORDER BY symbol_name ASC, file_path ASC, line ASC" : ""}
      ${useLimit ? "LIMIT ?" : ""}
    `;
    return { statement: this.prepareCached(sql), params };
  }
}
