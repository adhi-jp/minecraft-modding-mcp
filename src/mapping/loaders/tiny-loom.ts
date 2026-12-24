import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import fastGlob from "fast-glob";

import { buildVersionSourceSearchRoots } from "../../gradle-paths.js";
import type { DirectionIndex, PairKey } from "../internal-types.js";
import { effectiveLoomSearchProjectPath } from "../lookup.js";
import { parseTinyMappingsInto, type TinyRowSet } from "../parsers/tiny.js";
import { resolveTinyIndexEntryBudget, selectTinyFiles } from "./tiny-loom-selection.js";
import type { MappingLoaderResult } from "./types.js";

export async function loadTinyPairsFromLoom(
  version: string,
  projectPath?: string,
  gradleUserHome?: string,
  official?: DirectionIndex
): Promise<MappingLoaderResult> {
  const searchRoots = buildVersionSourceSearchRoots({
    projectPath: effectiveLoomSearchProjectPath(projectPath),
    gradleUserHome
  });
  const discoveredPaths = new Set<string>();
  let discoveryFailed = false;

  for (const root of searchRoots) {
    const versionRoot = join(root, version);
    if (!existsSync(versionRoot)) {
      continue;
    }
    try {
      const discovered = await fastGlob.glob(["**/*.tiny", "**/*.tinyv2"], {
        cwd: versionRoot,
        absolute: true,
        onlyFiles: true
      });
      for (const path of discovered) {
        discoveredPaths.add(path);
      }
    } catch {
      discoveryFailed = true;
    }
  }

  const orderedPaths = [...discoveredPaths].sort((left, right) => left.localeCompare(right));
  if (orderedPaths.length === 0) {
    return {
      pairs: new Map(),
      warnings: [`No Loom tiny mapping files matched version "${version}".`],
      mappingArtifact: "loom-cache:none"
    };
  }

  const selection = await selectTinyFiles(orderedPaths, official);
  const warnings: string[] = [];
  const merged = new Map<PairKey, DirectionIndex>();
  const maxIndexEntries = resolveTinyIndexEntryBudget();
  const seenRows: TinyRowSet[] | undefined = selection.selected.length > 1 ? [] : undefined;
  const mergedPaths: string[] = [];
  let truncatedAt: string | undefined;

  for (const candidate of selection.selected) {
    if (truncatedAt) {
      break;
    }
    try {
      const content = await readFile(candidate.path, "utf8");
      const result = parseTinyMappingsInto(merged, content, {
        maxIndexEntries, seenRows, omitNamed: candidate.mojangNamed
      });
      if (result.parsed) {
        mergedPaths.push(candidate.path);
      }
      if (result.truncated) {
        truncatedAt = candidate.path;
      }
    } catch {
      // best effort: skip unreadable or invalid files
    }
  }

  if (truncatedAt) {
    const skipped = selection.selected.length - mergedPaths.length;
    warnings.push(
      `Loom tiny mappings for "${version}" hit the ${maxIndexEntries}-entry index budget while reading "${truncatedAt}"; ` +
        `${skipped} of ${selection.selected.length} selected file(s) were left unread and some symbols may be missing. ` +
        `Raise MCP_LOOM_TINY_MAX_INDEX_ENTRIES or start the server with a larger --max-old-space-size.`
    );
  }
  if (truncatedAt || discoveryFailed || selection.unsupported.length || mergedPaths.length !== selection.selected.length) {
    for (const index of merged.values()) index.incomplete = true;
  }

  return {
    pairs: merged,
    warnings,
    mojangNamed: selection.mojangNamed,
    // The richest merged file, not merely the alphabetically first discovered one.
    mappingArtifact: mergedPaths[0] ?? orderedPaths[0]!
  };
}
