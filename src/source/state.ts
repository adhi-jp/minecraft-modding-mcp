/**
 * Mutable per-instance state shared across SourceService domain modules
 * (cache metrics, indexer, binary remap). Wrapped in a small class so
 * sibling modules can read and reassign fields without dropping `private`
 * on every individual member of `SourceService`.
 */

import { LruList } from "../lru-list.js";
import type { CachedDeclarationLookup } from "./declaration-ranges.js";

export class SourceServiceState {
  readonly declarationLookups = new LruList<CachedDeclarationLookup>();
  cacheTotalContentBytes = 0;
  readonly remappedJarBytes = new Map<string, number>();
  /**
   * In-flight binary-remap jobs keyed by remapped jar path so concurrent
   * resolveArtifact calls for the same artifactId share a single
   * tiny-remapper run.
   */
  readonly inflightRemaps = new Map<string, Promise<string>>();
  /**
   * Process-local artifact ingest jobs keyed by artifactId. This collapses
   * concurrent class source/member lookups inside one MCP server process.
   */
  readonly inflightArtifactIngests = new Map<string, Promise<void>>();
  readonly lru = new LruList<{ totalContentBytes: number; updatedAt: string }>();
}
