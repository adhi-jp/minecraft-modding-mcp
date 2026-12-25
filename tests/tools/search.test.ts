/**
 * Search family (source-search) through the in-process MCP session that
 * serves the catalog and the 8.x tools side by side. Every 8.x counterpart
 * (search-class-source, the inspect-minecraft search task) runs on the same
 * fixtures through the same session.
 *
 * Fixtures, all local (every URL but the stubbed manifest is a 404; nothing
 * reaches the network and no Java process runs):
 *  - indexed artifacts seeded into the session's cache database with
 *    seedIndexedArtifact: a Mojang-named artifact, an obfuscated one, one
 *    without a version, one for a version without client mappings, one of an
 *    unobfuscated Minecraft runtime (26.2, stored as obfuscated, reported as
 *    mojang), Jar-in-Jar shells with and without Fabric API coordinates and
 *    versioned modules, one with generic type names in its
 *    source, one whose source holds a literal "|", one whose literal scan
 *    exceeds the scan byte budget, and one
 *    whose index candidates overflow the indexed search's window;
 *  - a second source service with indexed search switched off, for the
 *    follow-up a server without the index offers;
 *  - a stubbed Mojang manifest whose 1.21.10 client mappings are those of the
 *    mapping-service tests (`com.mojang.NamedClass -> a.b.C`), so a Mojang
 *    class name translates into the obfuscated artifact through the real
 *    mapping service;
 *  - MCP_SEARCH_SCAN_MAX_BYTES at its lowest accepted value (1024), so the
 *    literal scan of the budget artifact stops early;
 *  - a mapping lookup replaced for one call where the fixtures cannot produce
 *    the outcome (an ambiguous name, an unexpected status, a thrown error);
 *    the replacement checks the request the search service sends;
 *  - injected services for a workspace whose sources omit net.minecraft.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";

import { SourceService } from "../../src/source-service.ts";
import { heavyToolExecutionGate } from "../../src/tool-execution-gate.ts";
import { CATALOG_TOOL_SPECS } from "../../src/tools/catalog.ts";
import { SEARCH_TOOL_SPECS } from "../../src/tools/families/search.ts";
import { regexBudgetDefaults } from "../../src/regex-budget.ts";
import { ALIAS_TOOL_INVENTORY } from "../../src/tools/inventory.ts";
import { finalizeNextActions, requestStringValues } from "../../src/tools/next-actions.ts";
import { runCatalogTool } from "../../src/tools/runner.ts";
import { DETAIL_LEVELS } from "../../src/tools/schemas.ts";
import { serviceSentenceId, translateToolNamesInText } from "../../src/tools/translation.ts";
import type { CatalogRuntime, CatalogServices } from "../../src/tools/types.ts";
import { TEST_MOJANG_CLIENT_MAPPINGS } from "../helpers/mapping-service-fixtures.ts";
import { extractSymbolsFromSource } from "../../src/symbols/symbol-extractor.ts";
import { seedIndexedArtifact, type ArtifactSeed } from "../helpers/seed-artifact.ts";
import { buildTestConfig } from "../helpers/test-config.ts";
import { startCatalogSession, type CatalogSession, type SessionFrame } from "./catalog-session.ts";

const root = mkdtempSync(join(tmpdir(), "catalog-search-"));
process.env.MCP_CACHE_DIR = join(root, "cache");
process.env.MCP_SQLITE_PATH = join(root, "cache", "source-cache.db");
process.env.MCP_LOCAL_M2 = join(root, "m2");
process.env.MCP_FETCH_RETRIES = "0";
process.env.MCP_FETCH_TIMEOUT_MS = "1000";
process.env.GRADLE_USER_HOME = join(root, "gradle-home");
process.env.MCP_SEARCH_SCAN_MAX_BYTES = "1024";
// This file calls 8.x tool names, which the server registers only with MCP_DEPRECATED_TOOLS=on.
process.env.MCP_DEPRECATED_TOOLS = "on";

const MANIFEST_URL = "https://manifest.test/version_manifest_v2.json";
process.env.MCP_VERSION_MANIFEST_URL = MANIFEST_URL;
const VERSION = "1.21.10";
const VERSION_WITHOUT_MAPPINGS = "1.21.9";

// The source service captures `fetch` when it is first built, which happens
// on the first tool call of this file; everything outside the stub is a 404.
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (url === MANIFEST_URL) {
    return new Response(
      JSON.stringify({
        latest: { release: VERSION, snapshot: VERSION },
        versions: [VERSION, VERSION_WITHOUT_MAPPINGS].map((id) => ({
          id,
          type: "release",
          url: `https://manifest.test/versions/${id}.json`
        }))
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }
  const versionDocument = /^https:\/\/manifest\.test\/versions\/(.+)\.json$/.exec(url);
  if (versionDocument !== null) {
    const id = versionDocument[1]!;
    return new Response(
      JSON.stringify({
        id,
        downloads: {
          client: { url: `https://manifest.test/jars/${id}.jar` },
          ...(id === VERSION ? { client_mappings: { url: `https://manifest.test/mappings/${id}.txt` } } : {})
        }
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }
  if (url === `https://manifest.test/mappings/${VERSION}.txt`) {
    return new Response(TEST_MOJANG_CLIENT_MAPPINGS, { status: 200 });
  }
  return new Response("not found", { status: 404 });
}) as typeof fetch;

const ITEM_SOURCE = [
  "package net.minecraft.world.item;",
  "",
  "public class Item {",
  '  public static final String TRANSLATION_KEY = "item.minecraft.stick";',
  "  public int getMaxStackSize(ItemStack itemStack) {",
  "    return itemStack.getCount();",
  "  }",
  "}",
  ""
].join("\n");
const ITEM_STACK_SOURCE = "package net.minecraft.world.item;\n\npublic final class ItemStack {\n  public int getCount() {\n    return 1;\n  }\n}\n";
const ITEMS_SOURCE = 'package net.minecraft.world.item;\n\npublic class Items {\n  public static final Item STICK = register("stick");\n}\n';
const BLOCKS_SOURCE = "package net.minecraft.world.level.block;\n\npublic class Blocks {\n  public static void registerBlocks() {}\n}\n";
const EXAMPLE_ITEM_SOURCE = "package com.example;\n\npublic class Item {}\n";

/** Mojang names, version 1.21.10. */
const MOJANG_ARTIFACT: ArtifactSeed = {
  artifactId: "search-mojang",
  origin: "local-jar",
  requestedMapping: "mojang",
  mappingApplied: "mojang",
  qualityFlags: [],
  version: VERSION,
  files: [
    { filePath: "net/minecraft/world/item/Item.java", content: ITEM_SOURCE },
    { filePath: "net/minecraft/world/item/ItemStack.java", content: ITEM_STACK_SOURCE },
    { filePath: "net/minecraft/world/item/Items.java", content: ITEMS_SOURCE },
    { filePath: "net/minecraft/world/level/block/Blocks.java", content: BLOCKS_SOURCE },
    { filePath: "com/example/Item.java", content: EXAMPLE_ITEM_SOURCE }
  ],
  symbols: [
    { filePath: "net/minecraft/world/item/Item.java", symbolKind: "class", symbolName: "Item", qualifiedName: "net.minecraft.world.item.Item", line: 3 },
    { filePath: "net/minecraft/world/item/Item.java", symbolKind: "field", symbolName: "TRANSLATION_KEY", line: 4 },
    { filePath: "net/minecraft/world/item/Item.java", symbolKind: "method", symbolName: "getMaxStackSize", line: 5 },
    { filePath: "net/minecraft/world/item/ItemStack.java", symbolKind: "class", symbolName: "ItemStack", qualifiedName: "net.minecraft.world.item.ItemStack", line: 3 },
    { filePath: "net/minecraft/world/item/ItemStack.java", symbolKind: "method", symbolName: "getCount", line: 4 },
    { filePath: "net/minecraft/world/item/Items.java", symbolKind: "class", symbolName: "Items", qualifiedName: "net.minecraft.world.item.Items", line: 3 },
    { filePath: "net/minecraft/world/item/Items.java", symbolKind: "field", symbolName: "STICK", line: 4 },
    { filePath: "net/minecraft/world/level/block/Blocks.java", symbolKind: "class", symbolName: "Blocks", qualifiedName: "net.minecraft.world.level.block.Blocks", line: 3 },
    { filePath: "net/minecraft/world/level/block/Blocks.java", symbolKind: "method", symbolName: "registerBlocks", line: 4 },
    { filePath: "com/example/Item.java", symbolKind: "class", symbolName: "Item", qualifiedName: "com.example.Item", line: 3 }
  ]
};

/** Obfuscated names, version 1.21.10: `a.b.C` is `com.mojang.NamedClass` in the client mappings. */
const OBFUSCATED_ARTIFACT: ArtifactSeed = {
  artifactId: "search-obfuscated",
  origin: "local-jar",
  requestedMapping: "obfuscated",
  mappingApplied: "obfuscated",
  qualityFlags: [],
  version: VERSION,
  files: [
    { filePath: "a/b/C.java", content: "package a.b;\n\npublic class C {}\n" },
    { filePath: "d/LevelData.java", content: "package d;\n\npublic class LevelData {}\n" }
  ],
  symbols: [
    { filePath: "a/b/C.java", symbolKind: "class", symbolName: "C", qualifiedName: "a.b.C", line: 3 },
    { filePath: "d/LevelData.java", symbolKind: "class", symbolName: "LevelData", qualifiedName: "d.LevelData", line: 3 }
  ]
};

const LEVEL_PATH = "net/minecraft/world/level/Level.java";
const LEVEL_SOURCE = "package net.minecraft.world.level;\n\npublic class Level {}\n";
const levelSymbol = { filePath: LEVEL_PATH, symbolKind: "class", symbolName: "Level", qualifiedName: "net.minecraft.world.level.Level", line: 3 };

/** Obfuscated names without a recorded version: no name can be translated into it. */
const VERSIONLESS_ARTIFACT: ArtifactSeed = {
  artifactId: "search-versionless",
  origin: "local-jar",
  requestedMapping: "obfuscated",
  mappingApplied: "obfuscated",
  qualityFlags: [],
  files: [{ filePath: LEVEL_PATH, content: LEVEL_SOURCE }],
  symbols: [levelSymbol]
};

/** Obfuscated names of a version whose manifest entry has no client mappings. */
const UNMAPPED_VERSION_ARTIFACT: ArtifactSeed = {
  ...VERSIONLESS_ARTIFACT,
  artifactId: "search-unmapped-version",
  version: VERSION_WITHOUT_MAPPINGS
};

/** Version 26.2 runs unobfuscated: stored as `obfuscated`, its names are Mojang's and reported as `mojang`. */
const UNOBFUSCATED_ARTIFACT: ArtifactSeed = {
  artifactId: "search-unobfuscated",
  origin: "local-jar",
  requestedMapping: "obfuscated",
  mappingApplied: "obfuscated",
  qualityFlags: [],
  version: "26.2",
  files: [{ filePath: LEVEL_PATH, content: LEVEL_SOURCE }],
  symbols: [levelSymbol]
};

/** Two files using `List<ItemStack>`, for a query with angle brackets that pages. */
const GENERIC_ARTIFACT: ArtifactSeed = {
  artifactId: "search-generic",
  origin: "local-jar",
  requestedMapping: "mojang",
  mappingApplied: "mojang",
  qualityFlags: [],
  files: ["Inventory", "Container"].map((name) => ({
    filePath: `net/minecraft/world/${name}.java`,
    content: `package net.minecraft.world;\n\npublic class ${name} {\n  List<ItemStack> items;\n}\n`
  })),
  symbols: []
};

/** One file whose text holds a literal "|", for a pipe query that has hits. */
const PIPE_ARTIFACT: ArtifactSeed = {
  artifactId: "search-pipe",
  origin: "local-jar",
  requestedMapping: "mojang",
  mappingApplied: "mojang",
  qualityFlags: [],
  files: [{
    filePath: "net/minecraft/world/Either.java",
    content: "package net.minecraft.world;\n\npublic class Either {\n  boolean either = left||right;\n}\n"
  }],
  symbols: []
};

const SHELL_ARTIFACT: ArtifactSeed = {
  artifactId: "search-shell",
  origin: "local-jar",
  requestedMapping: "obfuscated",
  mappingApplied: "obfuscated",
  qualityFlags: ["shell-jar"],
  provenance: { nestedJars: ["META-INF/jars/module-1.jar"] },
  files: [],
  symbols: []
};

/** A shell bundling five jars that also indexes one class of its own. */
const SHELL_WITH_OWN_CLASS: ArtifactSeed = {
  ...SHELL_ARTIFACT,
  artifactId: "search-shell-own-class",
  provenance: { nestedJars: [1, 2, 3, 4, 5].map((n) => `META-INF/jars/module-${n}.jar`) },
  files: [{ filePath: LEVEL_PATH, content: LEVEL_SOURCE }],
  symbols: [levelSymbol]
};

/** Nested jar entries as the Fabric API umbrella stores them: a module name, its version, and ".jar". */
const FABRIC_MODULE_JARS = [
  "META-INF/jars/fabric-api-base-2.0.6+fcdff87f5d.jar",
  "META-INF/jars/fabric-lifecycle-events-v1-4.1.9+ffef5f675d.jar",
  "META-INF/jars/fabric-loot-api-v3-4.0.8+4068fd645d.jar",
  "META-INF/jars/fabric-renderer-indigo-9.1.23-rc.2+b9d63e335d.jar",
  "META-INF/jars/fabric-name-only.jar",
  "META-INF/jars/foreign-support-1.2.3.jar"
];

/** The Fabric API umbrella, a shell told apart by the coordinate it was resolved through. */
const FABRIC_UMBRELLA_ARTIFACT: ArtifactSeed = {
  ...SHELL_ARTIFACT,
  artifactId: "search-fabric-api-umbrella",
  coordinate: "net.fabricmc.fabric-api:fabric-api:0.161.0+26.3",
  provenance: { nestedJars: FABRIC_MODULE_JARS }
};

/** The Fabric API coordinate with no nested filename that identifies a versioned module. */
const FABRIC_UMBRELLA_NO_VERSIONS: ArtifactSeed = {
  ...FABRIC_UMBRELLA_ARTIFACT,
  artifactId: "search-fabric-api-umbrella-no-versions",
  provenance: { nestedJars: FABRIC_MODULE_JARS.slice(-2) }
};

/** A shell of another coordinate that bundles two Fabric API modules. */
const OTHER_COORDINATE_SHELL: ArtifactSeed = {
  ...SHELL_ARTIFACT,
  artifactId: "search-other-coordinate-shell",
  coordinate: "com.example:bundled-mod:1.0.0",
  provenance: { nestedJars: FABRIC_MODULE_JARS.slice(0, 2) }
};

/** Three files holding the token, each larger than half the 1024-byte scan budget. */
const BUDGET_ARTIFACT: ArtifactSeed = {
  artifactId: "search-budget",
  origin: "local-jar",
  requestedMapping: "obfuscated",
  mappingApplied: "obfuscated",
  qualityFlags: [],
  files: ["One", "Two", "Three"].map((name) => ({
    filePath: `net/minecraft/a/${name}.java`,
    content: `package net.minecraft.a;\n// budgettoken ${"x".repeat(600)}\n`
  })),
  symbols: []
};

/**
 * 600 early-ranking files filled the old 500-candidate window
 * without matching: their bodies hold both words but not the phrase, and
 * their paths contain `zzz` without starting with it. The one real match
 * ranks last and falls outside the window.
 */
function windowArtifact(): ArtifactSeed {
  const filler = Array.from({ length: 40 }, (_, index) => `  int filler${index} = ${index};`).join(" ");
  const files = Array.from({ length: 600 }, (_, index) => {
    const n = String(index).padStart(4, "0");
    return { filePath: `aaa/zzz/W${n}.java`, content: `class W${n} { String s = "windowtail windowhead"; }` };
  });
  files.push({ filePath: "zzz/WindowTarget.java", content: `class WindowTarget { String s = "windowhead windowtail"; ${filler} }` });
  return {
    artifactId: "search-window",
    origin: "local-jar",
    requestedMapping: "obfuscated",
    mappingApplied: "obfuscated",
    qualityFlags: [],
    files,
    symbols: []
  };
}

/**
 * 1001 methods whose names share a prefix: one more than the symbol search's
 * old 1000-candidate window (`MCP_MAX_SEARCH_HITS` 200 × 5), so the last one by
 * name falls outside it. The window's 1000 hits fill five pages of 200
 * exactly, so the last page of the window is a full one.
 */
const SYMBOL_WINDOW_ARTIFACT: ArtifactSeed = {
  artifactId: "search-symbol-window",
  origin: "local-jar",
  requestedMapping: "obfuscated",
  mappingApplied: "obfuscated",
  qualityFlags: [],
  files: [{ filePath: "win/Sym.java", content: "package win;\n\npublic class Sym {}\n" }],
  symbols: Array.from({ length: 1001 }, (_, index) => ({
    filePath: "win/Sym.java",
    symbolKind: "method",
    symbolName: `winSym${String(index).padStart(4, "0")}`,
    qualifiedName: `win.Sym.winSym${String(index).padStart(4, "0")}`,
    line: index + 3
  }))
};

/**
 * Files whose text holds `hurtAndBreak` on several lines. In Many.java line 5
 * holds it twice, line 10 in another case, and line 12 inside a longer name;
 * Sixty.java holds it on 60 lines. Sixty.java sorts last, so a literal scan
 * reads it within the 1024-byte scan budget.
 */
const MANY_PATH = "lines/Many.java";
const MANY_SOURCE = [
  "package lines;", //                                            1
  "", //                                                          2
  "public class Many {", //                                       3
  "  void first() {", //                                          4
  "    stack.hurtAndBreak(1); stack.hurtAndBreak(2);", //         5
  "  }", //                                                       6
  "  void second() {", //                                         7
  "    stack.hurtAndBreak(3);", //                                8
  "    other();", //                                              9
  "    stack.HurtAndBreak(4);", //                                10
  "  }", //                                                       11
  "  int hurtAndBreakCount = 0;", //                              12
  "}", //                                                         13
  ""
].join("\n");
const SIXTY_PATH = "lines/Sixty.java";
const SIXTY_SOURCE = [
  "package lines;",
  "",
  "public class Sixty {",
  "  void many() {",
  ...Array.from({ length: 60 }, (_, index) => `    s.hurtAndBreak(${index});`),
  "  }",
  "}",
  ""
].join("\n");
const LINES_ARTIFACT: ArtifactSeed = {
  artifactId: "search-lines",
  origin: "local-jar",
  requestedMapping: "mojang",
  mappingApplied: "mojang",
  qualityFlags: [],
  files: [
    { filePath: MANY_PATH, content: MANY_SOURCE },
    { filePath: "lines/One.java", content: "package lines;\n\nclass One {\n  void only() { s.hurtAndBreak(0); }\n}\n" },
    { filePath: SIXTY_PATH, content: SIXTY_SOURCE }
  ],
  symbols: []
};

/** The matching lines of Many.java, with the line before and after each and the declaration around it. */
const MANY_MATCHES = {
  5: {
    line: 5,
    context: "  void first() {\n    stack.hurtAndBreak(1); stack.hurtAndBreak(2);\n  }",
    enclosingSymbol: { symbolKind: "method", symbolName: "first", startLine: 4, endLine: 6 }
  },
  8: {
    line: 8,
    context: "  void second() {\n    stack.hurtAndBreak(3);\n    other();",
    enclosingSymbol: { symbolKind: "method", symbolName: "second", startLine: 7, endLine: 11 }
  },
  10: {
    line: 10,
    context: "    other();\n    stack.HurtAndBreak(4);\n  }",
    enclosingSymbol: { symbolKind: "method", symbolName: "second", startLine: 7, endLine: 11 }
  },
  12: {
    line: 12,
    context: "  }\n  int hurtAndBreakCount = 0;\n}",
    enclosingSymbol: { symbolKind: "field", symbolName: "hurtAndBreakCount", startLine: 12, endLine: 12 }
  }
} as const;

const MATCHES_CUT = { field: "hits[].matches", limitedBy: "matchesPerFile" };

/**
 * `(\w+\s*)+\(` backtracks exponentially over a run of word characters that
 * no `(` follows: over 26 of them it runs for seconds unaided. The budget
 * tests lower the regex budget to REGEX_TEST_BUDGET_MS.
 */
const CATASTROPHIC_REGEX = "(\\w+\\s*)+\\(";
const WORD_RUN = "a".repeat(26);
const REGEX_TEST_BUDGET_MS = 200;
/** Generous slack over the budget for a loaded test machine. */
const REGEX_BUDGET_SLACK_MS = 2_000;
const SLOW_PATH = `budget/${WORD_RUN}/Slow.java`;
/** The word run in a symbol name, a path segment and a line, with no `(` anywhere. */
const REGEX_BUDGET_ARTIFACT: ArtifactSeed = {
  artifactId: "search-regex-budget",
  origin: "local-jar",
  requestedMapping: "mojang",
  mappingApplied: "mojang",
  qualityFlags: [],
  files: [{ filePath: SLOW_PATH, content: `package budget;\n\nclass Slow {\n  // ${WORD_RUN}\n}\n` }],
  symbols: [
    { filePath: SLOW_PATH, symbolKind: "class", symbolName: "Slow", qualifiedName: "budget.Slow", line: 3 },
    { filePath: SLOW_PATH, symbolKind: "field", symbolName: WORD_RUN, line: 4 }
  ]
};
/** A file the pattern matches quickly on line 4 (`tick(`), with the word run on the line after. */
const REGEX_BUDGET_LINES_ARTIFACT: ArtifactSeed = {
  artifactId: "search-regex-budget-lines",
  origin: "local-jar",
  requestedMapping: "mojang",
  mappingApplied: "mojang",
  qualityFlags: [],
  files: [{
    filePath: "budget/Lines.java",
    content: `package budget;\n\nclass Lines {\n  void tick() {}\n  // ${WORD_RUN}\n}\n`
  }],
  symbols: []
};

/**
 * A source-search content hit for an 8.x hit of a file that matches on one
 * line: the 8.x line, context and enclosing declaration become its only match.
 */
function asSingleLineContentHit(hit: Hit): Hit {
  if (hit.matchedIn !== "content") return hit;
  const { line, context, enclosingSymbol, ...rest } = hit;
  return { ...rest, matchCount: 1, matches: [{ line, context, ...(enclosingSymbol !== undefined ? { enclosingSymbol } : {}) }] };
}

const ALIAS_NAME_PATTERN = new RegExp(
  `(?<![A-Za-z0-9_-])(${ALIAS_TOOL_INVENTORY.map((entry) => entry.name).join("|")})(?![A-Za-z0-9_-])`
);
const FALLBACK_SENTENCE = "suggested call payload failed schema validation; using fallback examples";

type Hit = Record<string, any> & { filePath: string; matchedIn: string };
type Envelope = {
  result?: Record<string, any> & { status?: string; hits?: Hit[] };
  error?: Record<string, any> & { fieldErrors?: Array<Record<string, any>> };
  meta: Record<string, any> & {
    warnings?: Array<{ code: string; severity: string; message: string }>;
    nextActions?: Array<{ tool: string; params: Record<string, any>; reason?: string; template?: true }>;
    pagination?: { hasMore: boolean; nextCursor?: string };
    truncation?: Array<{ field: string; limitedBy: string }>;
  };
};

let session: CatalogSession;
let mappingService: { findMapping: (input: Record<string, unknown>) => Promise<unknown> };
let searchService: CatalogServices["searchClassSource"];

before(async () => {
  session = await startCatalogSession(CATALOG_TOOL_SPECS);
  const { sourceService } = await import("../../src/index.ts");
  for (const seed of [
    MOJANG_ARTIFACT,
    OBFUSCATED_ARTIFACT,
    VERSIONLESS_ARTIFACT,
    UNMAPPED_VERSION_ARTIFACT,
    UNOBFUSCATED_ARTIFACT,
    GENERIC_ARTIFACT,
    PIPE_ARTIFACT,
    SHELL_ARTIFACT,
    SHELL_WITH_OWN_CLASS,
    FABRIC_UMBRELLA_ARTIFACT,
    { ...FABRIC_UMBRELLA_ARTIFACT, artifactId: "fabric-own-source", files: SHELL_WITH_OWN_CLASS.files, symbols: SHELL_WITH_OWN_CLASS.symbols },
    FABRIC_UMBRELLA_NO_VERSIONS,
    OTHER_COORDINATE_SHELL,
    BUDGET_ARTIFACT,
    SYMBOL_WINDOW_ARTIFACT,
    LINES_ARTIFACT,
    REGEX_BUDGET_ARTIFACT,
    REGEX_BUDGET_LINES_ARTIFACT,
    windowArtifact()
  ]) {
    seedIndexedArtifact(sourceService, seed);
  }
  mappingService = sourceService.mappingService as unknown as typeof mappingService;
  searchService = (input) => sourceService.searchClassSource(input);
});

after(async () => {
  await session.close();
  globalThis.fetch = originalFetch;
});

function envelopeOf(frame: SessionFrame): { envelope: Envelope; isError: boolean; text: string } {
  assert.equal(frame.error, undefined, "a tool reply is a result, not a JSON-RPC error");
  const result = frame.result as { content: Array<{ text: string }>; isError?: boolean };
  const text = result.content[0]!.text;
  return { envelope: JSON.parse(text) as Envelope, isError: result.isError === true, text };
}

const spec = SEARCH_TOOL_SPECS[0]!;

/**
 * Calls source-search. Every reply names the tool (positive control) and no
 * 8.x tool or 8.x input, carries no internal fallback sentence, reports a
 * declared status, and publishes next actions only for catalog tools, each
 * executable as given unless flagged as a template.
 */
async function search(args: Record<string, unknown>) {
  const reply = envelopeOf(await session.callTool("source-search", args));
  assert.equal(reply.envelope.meta.tool, "source-search");
  assert.ok(reply.text.includes('"source-search"'), "positive control: the catalog tool name is in the reply");
  assert.doesNotMatch(reply.text, ALIAS_NAME_PATTERN, `no 8.x tool name in the reply: ${reply.text}`);
  assert.equal(reply.text.includes(FALLBACK_SENTENCE), false);
  assert.equal(reply.text.includes("queryNamespace"), false, "the reply names no 8.x input");
  if (reply.envelope.result !== undefined) {
    assert.ok(spec.statuses.includes(reply.envelope.result.status as never), `status ${reply.envelope.result.status} is declared`);
    assert.ok(Array.isArray(reply.envelope.result.hits), "every reply keeps hits");
  }
  for (const action of reply.envelope.meta.nextActions ?? []) {
    assert.ok(CATALOG_TOOL_SPECS.some((entry) => entry.name === action.tool), `${action.tool} is a catalog tool`);
    if (action.template !== true) {
      assert.deepEqual(
        finalizeNextActions([action], requestStringValues(args)),
        [action],
        `next action ${JSON.stringify(action)} validates`
      );
    }
  }
  return reply;
}

async function eightX(name: string, args: Record<string, unknown>) {
  return envelopeOf(await session.callTool(name, args));
}

const artifactTarget = (artifactId: string) => ({ kind: "artifact", artifactId });

/** The 8.x request for a catalog request on an artifact target. */
function legacyRequest(args: Record<string, any>): Record<string, unknown> {
  const { target, mapping, detail: _detail, ...rest } = args;
  return { artifactId: target.artifactId, ...rest, ...(mapping !== undefined ? { queryNamespace: mapping } : {}) };
}

function withoutRanking(hits: Hit[]): Hit[] {
  return hits.map(({ score: _score, reasonCodes: _reasonCodes, ...hit }) => hit);
}

function messages(envelope: Envelope): string[] {
  return (envelope.meta.warnings ?? []).map((warning) => warning.message);
}

test("source-search matches search-class-source for each intent and query mode", async () => {
  const cases: Array<Record<string, unknown>> = [
    { query: "Item" },
    { query: "get", match: "contains", symbolKind: "method" },
    { query: "Item", match: "exact", packagePrefix: "com.example" },
    { query: "getCount", intent: "text" },
    { query: "getCount", intent: "text", queryMode: "token" },
    { query: "getCount", intent: "text", queryMode: "literal" },
    { query: "register\\w+\\(", intent: "text", match: "regex" },
    { query: "net/minecraft/world/item/Item", intent: "path" },
    { query: "Items", intent: "path", match: "contains", fileGlob: "net/minecraft/**/*.java" }
  ];
  for (const request of cases) {
    const args = { target: artifactTarget(MOJANG_ARTIFACT.artifactId), ...request };
    const legacy = (await eightX("search-class-source", legacyRequest(args))).envelope.result!;
    assert.ok(legacy.hits.length > 0, `positive control: ${JSON.stringify(request)} finds hits`);

    const full = await search({ ...args, detail: "full" });
    const label = JSON.stringify(request);
    assert.equal(full.isError, false, label);
    assert.equal(full.envelope.result!.status, "ok", label);
    // Each file of this fixture matches a text query on one line.
    const expected = legacy.hits.map(asSingleLineContentHit);
    assert.deepEqual(full.envelope.result!.hits, expected, `${label}: hits equal at detail full`);
    assert.deepEqual(full.envelope.result!.artifactContents, legacy.artifactContents, label);
    assert.deepEqual(full.envelope.result!.artifact, {
      artifactId: MOJANG_ARTIFACT.artifactId,
      version: VERSION,
      mappingApplied: legacy.mappingApplied
    });
    assert.deepEqual(full.envelope.meta.pagination, { hasMore: false });
    assert.equal(full.envelope.meta.nextActions, undefined, `${label}: no follow-up`);

    const standard = await search(args);
    assert.deepEqual(standard.envelope.result!.hits, withoutRanking(expected), `${label}: hits equal at the default detail`);
  }
});

test("a symbol search reads indexed declarations of every kind with their lines", async () => {
  const { envelope } = await search({ target: artifactTarget(MOJANG_ARTIFACT.artifactId), query: "STICK" });
  assert.deepEqual(envelope.result!.hits, [
    {
      filePath: "net/minecraft/world/item/Items.java",
      matchedIn: "symbol",
      symbol: { symbolKind: "field", symbolName: "STICK", line: 4 }
    }
  ]);
});

test("a symbol hit names the class that declares it by its binary name", async () => {
  const filePath = "com/example/Holder.java";
  const content = [
    "package com.example;",
    "",
    "public class Holder {",
    "  public int outerCount() { return 0; }",
    "  public static class Properties {",
    "    public Properties stacksTo(int n) { return this; }",
    "    public static class Deep {",
    "      int depth;",
    "    }",
    "  }",
    "  Runnable task = new Runnable() {",
    "    public void run() {}",
    "  };",
    "}",
    ""
  ].join("\n");
  const { sourceService } = await import("../../src/index.ts");
  seedIndexedArtifact(sourceService, {
    artifactId: "search-nested",
    origin: "local-jar",
    requestedMapping: "obfuscated",
    mappingApplied: "obfuscated",
    qualityFlags: [],
    files: [{ filePath, content }],
    // The rows the indexer stores: every row carries the file's top-level class.
    symbols: extractSymbolsFromSource(filePath, content).map((symbol) => ({ filePath, ...symbol }))
  });
  const target = artifactTarget("search-nested");
  const declaringClass = async (query: string) => {
    const { envelope } = await search({ target, query, match: "exact" });
    assert.equal(envelope.result!.hits!.length, 1, query);
    return envelope.result!.hits![0]!.symbol.qualifiedName as string | undefined;
  };
  assert.equal(await declaringClass("Properties"), "com.example.Holder$Properties");
  assert.equal(await declaringClass("stacksTo"), "com.example.Holder$Properties");
  assert.equal(await declaringClass("Deep"), "com.example.Holder$Properties$Deep");
  assert.equal(await declaringClass("depth"), "com.example.Holder$Properties$Deep");
  assert.equal(await declaringClass("outerCount"), "com.example.Holder");
  assert.equal(await declaringClass("Holder"), "com.example.Holder");
  assert.equal(await declaringClass("run"), undefined, "an anonymous class has no name the source states");

  const legacy = (await eightX("search-class-source", { artifactId: "search-nested", query: "Properties", match: "exact" }))
    .envelope.result!;
  assert.equal(legacy.hits[0].symbol.qualifiedName, "com.example.Holder", "the 8.x search keeps the file's class");
});

test("source-search pages with cursor through meta.pagination and a next-page call", async () => {
  const first = { target: artifactTarget(MOJANG_ARTIFACT.artifactId), query: "Item", limit: 2 };
  const legacyFirst = (await eightX("search-class-source", legacyRequest(first))).envelope.result!;
  assert.ok(legacyFirst.nextCursor, "positive control: the 8.x search has a second page");

  const page1 = await search(first);
  assert.deepEqual(page1.envelope.result!.hits, withoutRanking(legacyFirst.hits));
  assert.deepEqual(page1.envelope.meta.pagination, { hasMore: true, nextCursor: legacyFirst.nextCursor });
  assert.equal("nextCursor" in page1.envelope.result!, false, "the cursor lives in meta.pagination only");
  assert.deepEqual(page1.envelope.meta.nextActions, [
    {
      tool: "source-search",
      params: {
        target: artifactTarget(MOJANG_ARTIFACT.artifactId),
        query: "Item",
        intent: "symbol",
        match: "prefix",
        queryMode: "auto",
        limit: 2,
        detail: "standard",
        cursor: legacyFirst.nextCursor
      },
      reason: "Read the next page of hits."
    }
  ]);

  const page2 = await search(page1.envelope.meta.nextActions![0]!.params);
  const legacySecond = (await eightX("search-class-source", { ...legacyRequest(first), cursor: legacyFirst.nextCursor }))
    .envelope.result!;
  assert.deepEqual(page2.envelope.result!.hits, withoutRanking(legacySecond.hits));
  assert.equal(page2.envelope.meta.warnings, undefined, "the cursor belongs to this search");
  const seen = new Set(page1.envelope.result!.hits!.map((hit) => `${hit.filePath}#${hit.symbol?.symbolName}`));
  for (const hit of page2.envelope.result!.hits!) {
    assert.equal(seen.has(`${hit.filePath}#${hit.symbol?.symbolName}`), false, "the second page continues after the first");
  }
  assert.deepEqual(page2.envelope.meta.pagination, { hasMore: false }, "four hits end on the second page");
  assert.equal(page2.envelope.meta.nextActions, undefined);
});

test("a cursor of another search is ignored with a cursor-ignored warning", async () => {
  const paged = await search({ target: artifactTarget(MOJANG_ARTIFACT.artifactId), query: "Item", limit: 2 });
  const cursor = paged.envelope.meta.pagination!.nextCursor!;
  const other = { target: artifactTarget(MOJANG_ARTIFACT.artifactId), query: "Blocks", cursor };
  const legacy = (await eightX("search-class-source", legacyRequest(other))).envelope.result!;
  assert.equal(legacy.cursorIgnored, true, "positive control: the 8.x search ignores the cursor");

  const { envelope } = await search(other);
  assert.deepEqual(envelope.result!.hits, withoutRanking(legacy.hits), "the hits start from the first page");
  assert.equal(envelope.result!.status, "ok");
  assert.deepEqual(envelope.meta.warnings, [
    {
      code: "cursor-ignored",
      severity: "warning",
      message: "The cursor does not belong to this search; the hits start from the first page."
    }
  ]);
  assert.equal("cursorIgnored" in envelope.result!, false);
});

test("every detail level keeps hits and status; match context from standard, ranking and contents only at full", async () => {
  const text = { target: artifactTarget(MOJANG_ARTIFACT.artifactId), query: "getCount", intent: "text" };
  const translated = { target: artifactTarget(OBFUSCATED_ARTIFACT.artifactId), query: "com.mojang.NamedClass", mapping: "mojang" };
  for (const detail of DETAIL_LEVELS) {
    const { envelope } = await search({ ...text, detail });
    assert.equal(envelope.result!.status, "ok", detail);
    assert.ok(envelope.result!.hits!.length > 0, detail);
    for (const hit of envelope.result!.hits!) {
      assert.equal(typeof hit.filePath, "string", `${detail}: filePath`);
      assert.equal(hit.matchedIn, "content", `${detail}: matchedIn`);
      assert.equal(hit.matchCount, 1, `${detail}: matchCount`);
      for (const key of ["line", "context", "enclosingSymbol"]) {
        assert.equal(key in hit, false, `${detail}: ${key} is reported per match`);
      }
      const [match] = hit.matches as Array<Record<string, unknown>>;
      assert.equal(typeof match!.line, "number", `${detail}: line`);
      assert.ok("enclosingSymbol" in match!, `${detail}: enclosingSymbol`);
      assert.equal("context" in match!, detail !== "summary", `${detail}: context`);
      assert.equal("score" in hit, detail === "full", `${detail}: score`);
      assert.equal("reasonCodes" in hit, detail === "full", `${detail}: reasonCodes`);
    }
    assert.equal("artifactContents" in envelope.result!, detail === "full", `${detail}: artifactContents`);
    assert.equal(envelope.result!.artifact.artifactId, MOJANG_ARTIFACT.artifactId);

    const symbol = await search({ ...translated, detail });
    assert.equal(symbol.envelope.result!.status, "ok", detail);
    assert.deepEqual(
      symbol.envelope.result!.translatedQuery,
      { original: "com.mojang.NamedClass", translated: "a.b.C", fromNamespace: "mojang", toNamespace: "obfuscated" },
      `${detail}: translatedQuery`
    );
    assert.equal("score" in symbol.envelope.result!.hits![0]!, detail === "full", `${detail}: symbol hit score`);
  }
});

test("mapping names the query's namespace: a Mojang class name finds the obfuscated class", async () => {
  const translated = {
    target: artifactTarget(OBFUSCATED_ARTIFACT.artifactId),
    query: "com.mojang.NamedClass",
    mapping: "mojang",
    detail: "full"
  };
  const legacy = (await eightX("search-class-source", legacyRequest(translated))).envelope;
  assert.deepEqual(legacy.result!.translatedQuery?.translated, "a.b.C", "positive control: the 8.x search translates");

  const { envelope } = await search(translated);
  assert.equal(envelope.result!.status, "ok");
  assert.deepEqual(envelope.result!.hits, legacy.result!.hits);
  assert.deepEqual(envelope.result!.hits!.map((hit) => hit.filePath), ["a/b/C.java"]);
  assert.deepEqual(envelope.result!.translatedQuery, legacy.result!.translatedQuery);
  assert.equal(envelope.result!.artifact.mappingApplied, "obfuscated", "hits keep the artifact's namespace");

  const regex = { ...translated, match: "regex" };
  const legacyRegex = (await eightX("search-class-source", legacyRequest(regex))).envelope.result!;
  const { envelope: regexEnvelope } = await search(regex);
  assert.equal(regexEnvelope.result!.status, "ok");
  assert.equal(regexEnvelope.result!.translatedQuery?.translated, "a.b.C");
  assert.deepEqual(regexEnvelope.result!.hits, legacyRegex.hits);

  const untranslated = await search({ ...translated, mapping: undefined });
  assert.equal(untranslated.envelope.result!.status, "not_found", "without mapping the name is searched as given");

  // The artifact's own namespace: a qualified name is searched by its simple
  // name inside its package, as search-class-source does with queryNamespace.
  const identity = {
    target: artifactTarget(MOJANG_ARTIFACT.artifactId),
    query: "net.minecraft.world.item.Item",
    match: "exact",
    mapping: "mojang",
    detail: "full"
  };
  const legacyIdentity = (await eightX("search-class-source", legacyRequest(identity))).envelope.result!;
  const sameNamespace = await search(identity);
  assert.deepEqual(sameNamespace.envelope.result!.hits, legacyIdentity.hits);
  assert.deepEqual(sameNamespace.envelope.result!.hits!.map((hit) => hit.filePath), ["net/minecraft/world/item/Item.java"]);
  assert.equal(sameNamespace.envelope.result!.translatedQuery, undefined);
  assert.equal(sameNamespace.envelope.meta.warnings, undefined);
});

/** The catalog wording of each untranslated-query sentence, for the requests below. */
const UNTRANSLATED_CASES: ReadonlyArray<{
  name: string;
  id: string;
  request: Record<string, unknown>;
  message: string;
}> = [
  {
    name: "an artifact without a version",
    id: "search-query-no-version",
    request: { target: artifactTarget(VERSIONLESS_ARTIFACT.artifactId), query: "net.minecraft.world.level.Level", mapping: "mojang" },
    message:
      'mapping "mojang" was not applied to the query: the artifact has no version recorded, and translating a name needs one. ' +
      "The query was searched as given in obfuscated names."
  },
  {
    name: "a name the mappings do not hold",
    id: "search-query-not-found",
    request: { target: artifactTarget(OBFUSCATED_ARTIFACT.artifactId), query: "com.mojang.MissingClass", mapping: "mojang" },
    message:
      'mapping "mojang" was not applied to the query: no obfuscated mapping was found for "com.mojang.MissingClass". The query was searched as given.'
  },
  {
    name: "a version without mapping data",
    id: "search-query-mapping-unavailable",
    request: {
      target: artifactTarget(UNMAPPED_VERSION_ARTIFACT.artifactId),
      query: "net.minecraft.world.level.Level",
      mapping: "mojang"
    },
    message: `mapping "mojang" was not applied to the query: mapping data is unavailable for version ${VERSION_WITHOUT_MAPPINGS}. The query was searched as given.`
  },
  {
    name: "a simple name",
    id: "search-query-not-qualified",
    request: { target: artifactTarget(OBFUSCATED_ARTIFACT.artifactId), query: "Entity", mapping: "mojang" },
    message:
      'mapping "mojang" was not applied to the query: only a fully qualified class name is translated. ' +
      'The query was searched as given in obfuscated names. Find the fully qualified name of "Entity" with class-find or symbol-map first.'
  }
];

for (const { name, id, request, message } of UNTRANSLATED_CASES) {
  test(`a symbol search without hits is unavailable when the query could not be translated: ${name}`, async () => {
    const legacy = (await eightX("search-class-source", legacyRequest(request))).envelope;
    assert.deepEqual(legacy.result!.hits, []);
    assert.ok(
      (legacy.meta.warnings as string[]).some((warning) => serviceSentenceId(warning) === id),
      `positive control: the search service reports ${id}: ${JSON.stringify(legacy.meta.warnings)}`
    );

    const { envelope } = await search(request);
    assert.equal(envelope.result!.status, "unavailable");
    assert.deepEqual(envelope.result!.hits, []);
    assert.ok(messages(envelope).includes(message), `rewritten sentence: ${JSON.stringify(envelope.meta.warnings)}`);
    assert.equal(envelope.meta.nextActions, undefined);
  });
}

test("an untranslated query that still finds hits is ok, and only a symbol search without hits is unavailable", async () => {
  const withHit = await search({ target: artifactTarget(OBFUSCATED_ARTIFACT.artifactId), query: "Level", mapping: "mojang" });
  assert.equal(withHit.envelope.result!.status, "ok");
  assert.deepEqual(withHit.envelope.result!.hits!.map((hit) => hit.filePath), ["d/LevelData.java"]);
  assert.ok(messages(withHit.envelope).some((entry) => entry.startsWith('mapping "mojang" was not applied to the query')));

  // The same versionless artifact with a text search: the service reports the
  // same sentence, but a text search matches the query as given anyway.
  const text = await search({
    target: artifactTarget(VERSIONLESS_ARTIFACT.artifactId),
    query: "net.minecraft.world.level.Level",
    intent: "text",
    mapping: "mojang"
  });
  assert.equal(text.envelope.result!.status, "not_found");
  assert.ok(messages(text.envelope).some((entry) => entry.includes("the artifact has no version recorded")), "positive control");

  const plain = await search({ target: artifactTarget(OBFUSCATED_ARTIFACT.artifactId), query: "Entity" });
  assert.equal(plain.envelope.result!.status, "not_found", "no mapping, nothing to translate");
  assert.equal(plain.envelope.meta.warnings, undefined);

  const pathIntent = await search({ target: artifactTarget(OBFUSCATED_ARTIFACT.artifactId), query: "zzz/", intent: "path", mapping: "mojang" });
  assert.equal(pathIntent.envelope.result!.status, "not_found");
  assert.ok(
    messages(pathIntent.envelope).includes(
      'mapping "mojang" does not apply with intent "path": path search matches the query as given against the artifact\'s obfuscated index. ' +
        'Use intent "symbol" with a fully qualified class name to translate it.'
    ),
    JSON.stringify(pathIntent.envelope.meta.warnings)
  );
});

/** Replaces the mapping lookup for one call; the replacement checks the request the search service sends. */
async function withMappingLookup<T>(outcome: () => Promise<unknown>, run: () => Promise<T>): Promise<T> {
  const original = mappingService.findMapping;
  const requests: Array<Record<string, unknown>> = [];
  mappingService.findMapping = async (input) => {
    requests.push(input);
    assert.equal(input.version, VERSION);
    assert.equal(input.kind, "class");
    assert.equal(input.sourceMapping, "mojang");
    assert.equal(input.targetMapping, "obfuscated");
    assert.equal(typeof input.name, "string");
    assert.ok((input.name as string).includes("."), "only a qualified name is looked up");
    return outcome();
  };
  try {
    const result = await run();
    assert.equal(requests.length, 2, "the 8.x search and source-search each looked the name up once");
    return result;
  } finally {
    mappingService.findMapping = original;
  }
}

const unresolved = (status: string, extra: Record<string, unknown> = {}) => async () => ({
  resolved: false,
  status,
  candidates: [],
  candidateCount: 0,
  warnings: [],
  querySymbol: { kind: "class", name: "com.mojang.Shared", symbol: "com.mojang.Shared" },
  mappingContext: { version: VERSION, sourceMapping: "mojang", targetMapping: "obfuscated", sourcePriorityApplied: "loom-first" },
  ...extra
});

for (const { name, id, outcome, message } of [
  {
    name: "an ambiguous name",
    id: "search-query-ambiguous",
    outcome: unresolved("ambiguous", { candidateCount: 2 }),
    message:
      'mapping "mojang" was not applied to the query: "com.mojang.Shared" maps to 2 classes. The query was searched as given. ' +
      "Use a more specific fully qualified class name, or list the candidates with symbol-map."
  },
  {
    name: "another lookup status",
    id: "search-query-untranslated",
    outcome: unresolved("unsupported"),
    message:
      'mapping "mojang" was not applied to the query: "com.mojang.Shared" could not be translated to obfuscated. The query was searched as given.'
  },
  {
    name: "a failed lookup",
    id: "search-query-translation-failed",
    outcome: async () => {
      throw new Error("mapping graph unreadable");
    },
    message: 'mapping "mojang" was not applied to the query: translation failed (mapping graph unreadable). The query was searched as given.'
  }
]) {
  test(`a symbol search without hits is unavailable when the mapping lookup gives ${name}`, async () => {
    const request = { target: artifactTarget(OBFUSCATED_ARTIFACT.artifactId), query: "com.mojang.Shared", mapping: "mojang" };
    await withMappingLookup(outcome, async () => {
      const legacy = (await eightX("search-class-source", legacyRequest(request))).envelope;
      assert.ok(
        (legacy.meta.warnings as string[]).some((warning) => serviceSentenceId(warning) === id),
        `positive control: the search service reports ${id}: ${JSON.stringify(legacy.meta.warnings)}`
      );
      const { envelope } = await search(request);
      assert.equal(envelope.result!.status, "unavailable");
      assert.ok(messages(envelope).includes(message), JSON.stringify(envelope.meta.warnings));
    });
  });
}

test("broad indexed searches return the late verified hit without a truncation notice", async () => {
  for (const request of [
    { target: artifactTarget("search-window"), query: "windowhead windowtail", intent: "text" },
    { target: artifactTarget("search-window"), query: "zzz", intent: "path" }
  ]) {
    const legacy = (await eightX("search-class-source", legacyRequest(request))).envelope;
    const { envelope } = await search(request);
    assert.equal(envelope.result!.status, "ok");
    assert.deepEqual(envelope.result!.hits, withoutRanking(legacy.result!.hits.map(asSingleLineContentHit)));
    assert.deepEqual(envelope.result!.hits!.map((hit) => hit.filePath), ["zzz/WindowTarget.java"]);
    assert.equal(envelope.meta.truncation, undefined);
  }
});

test("a scan cut at the byte budget is partial and names its limit in meta.truncation", async () => {
  const request = { target: artifactTarget(BUDGET_ARTIFACT.artifactId), query: "budgettoken", intent: "text", queryMode: "literal" };
  const legacy = (await eightX("search-class-source", legacyRequest(request))).envelope;
  const warning = (legacy.meta.warnings as string[]).find((entry) => /scan budget of 1024 bytes/.test(entry));
  assert.ok(warning);
  const { envelope } = await search(request);
  assert.equal(envelope.result!.status, "partial");
  assert.ok(envelope.result!.hits!.length > 0);
  assert.deepEqual(envelope.result!.hits, withoutRanking(legacy.result!.hits.map(asSingleLineContentHit)));
  assert.deepEqual(envelope.meta.truncation, [{ field: "hits", limitedBy: "scanBudget" }]);
  assert.ok(messages(envelope).includes(warning));

  const complete = await search({ target: artifactTarget("search-window"), query: "windowhead", intent: "text", packagePrefix: "zzz" });
  assert.equal(complete.envelope.result!.status, "ok", "a scope inside the window is complete");
  assert.equal(complete.envelope.meta.truncation, undefined);
});

test("symbol search pages through every match past the former candidate window", async () => {
  let request: Record<string, unknown> = { target: artifactTarget(SYMBOL_WINDOW_ARTIFACT.artifactId), query: "winSym", limit: 200 };
  const names: string[] = [];
  for (let page = 1; ; page += 1) {
    const { envelope } = await search(request);
    names.push(...envelope.result!.hits!.map((hit) => hit.symbol.symbolName as string));
    const next = envelope.meta.nextActions?.find((action) => action.params.cursor !== undefined);
    if (next === undefined) {
      assert.equal(page, 6);
      assert.equal(envelope.result!.hits!.length, 1);
      assert.equal(envelope.result!.status, "ok");
      assert.equal(envelope.meta.truncation, undefined);
      break;
    }
    assert.equal(envelope.result!.status, "ok", `page ${page} has a next page`);
    assert.equal(envelope.meta.truncation, undefined);
    request = next.params;
  }
  assert.deepEqual(names, SYMBOL_WINDOW_ARTIFACT.symbols.map((entry) => entry.symbolName));
  const complete = await search({ target: artifactTarget(SYMBOL_WINDOW_ARTIFACT.artifactId), query: "winSym099", limit: 200 });
  assert.equal(complete.envelope.result!.status, "ok", "a query whose matches fit the window is complete");
  assert.equal(complete.envelope.result!.hits!.length, 10);
  assert.equal(complete.envelope.meta.truncation, undefined);

  const legacy = (await eightX("search-class-source", legacyRequest({ target: artifactTarget(SYMBOL_WINDOW_ARTIFACT.artifactId), query: "winSym", limit: 200 }))).envelope;
  assert.ok(legacy.result!.nextCursor, "the first page of the cut search has a next page");
});

test("source-search rejects a token text search with a regular expression, which would run no search", async () => {
  const { envelope } = await search({ target: artifactTarget(MOJANG_ARTIFACT.artifactId), query: "get.*", intent: "text", queryMode: "token", match: "regex" });
  assert.equal(envelope.error?.code, "ERR_INVALID_INPUT");
  assert.deepEqual(envelope.error?.fieldErrors?.map((entry) => entry.path), ["queryMode"]);
  const symbolRegex = await search({ target: artifactTarget(MOJANG_ARTIFACT.artifactId), query: "Item.*", queryMode: "token", match: "regex" });
  assert.notEqual(symbolRegex.envelope.error?.code, "ERR_INVALID_INPUT", "queryMode does not shape a symbol search");
});

test("a text search without hits for a query with a separator offers the same search as a literal scan", async () => {
  const request = { target: artifactTarget(MOJANG_ARTIFACT.artifactId), query: "Stack.getCount", intent: "text" };
  const { envelope } = await search(request);
  assert.equal(envelope.result!.status, "not_found");
  const retry = {
    target: artifactTarget(MOJANG_ARTIFACT.artifactId),
    query: "Stack.getCount",
    intent: "text",
    match: "prefix",
    queryMode: "literal",
    limit: 20,
    detail: "standard"
  };
  assert.deepEqual(envelope.meta.nextActions, [
    {
      tool: "source-search",
      params: retry,
      reason: 'The index splits a query at ".", "_" and "$"; a literal scan matches the query as written.'
    }
  ]);

  const entry = (await eightX("inspect-minecraft", {
    task: "search",
    subject: {
      kind: "search",
      query: "Stack.getCount",
      intent: "text",
      artifact: { type: "resolved-id", artifactId: MOJANG_ARTIFACT.artifactId }
    }
  })).envelope.result!;
  assert.equal(entry.summary.status, "not_found");
  assert.ok(
    entry.summary.nextActions.some((action: { params: { subject?: { queryMode?: string } } }) => action.params.subject?.queryMode === "literal"),
    "positive control: the entry tool offers the literal retry"
  );

  const literal = await search(retry);
  const legacyLiteral = (await eightX("search-class-source", legacyRequest(retry))).envelope.result!;
  assert.equal(literal.envelope.result!.status, "ok");
  assert.deepEqual(literal.envelope.result!.hits, withoutRanking(legacyLiteral.hits.map(asSingleLineContentHit)));
  assert.deepEqual(literal.envelope.result!.hits!.map((hit) => hit.filePath), ["net/minecraft/world/item/Item.java"]);
  assert.equal(literal.envelope.meta.nextActions, undefined, "the literal scan is not offered again");

  for (const [label, other] of [
    ["a query without a separator", { ...request, query: "nosuchtoken" }],
    ["a token search", { ...request, queryMode: "token" }],
    ["a symbol search", { ...request, intent: "symbol" }],
    ["a path search", { ...request, intent: "path" }],
    // A regular expression already scans every file in auto mode.
    ["a regular expression", { ...request, query: "no\\.such_thing", match: "regex" }],
    // A literal scan skips the same files as the indexed one.
    ["a scope that matches no indexed path", { ...request, fileGlob: "data/**/*.json" }]
  ] as const) {
    const reply = await search(other);
    assert.equal(reply.envelope.result!.status, "not_found", label);
    assert.equal(reply.envelope.meta.nextActions, undefined, `${label}: no literal retry`);
  }
});

test("with indexing off, auto scans and only a token-only search needs a literal retry", async () => {
  const missing = { target: artifactTarget(MOJANG_ARTIFACT.artifactId), query: "No.such_thing", intent: "text" };
  const indexed = await search(missing);
  assert.equal(indexed.envelope.result!.status, "not_found");
  assert.equal(indexed.envelope.meta.nextActions?.[0]?.params.queryMode, "literal", "positive control: the indexed server offers it");

  const config = buildTestConfig(mkdtempSync(join(tmpdir(), "catalog-search-index-off-")), { indexedSearchEnabled: false });
  const service = new SourceService(config);
  seedIndexedArtifact(service, MOJANG_ARTIFACT);
  const runtime: CatalogRuntime = {
    heavyGate: heavyToolExecutionGate,
    isHeavy: () => false,
    recordToolCall: () => {},
    sqlitePath: config.sqlitePath,
    services: service,
    config
  };
  const run = async (args: Record<string, unknown>) =>
    JSON.parse(((await runCatalogTool(spec, args, runtime)).content[0] as { text: string }).text) as Envelope;

  const scanned = await run(missing);
  assert.equal(scanned.result!.status, "not_found");
  assert.equal(scanned.meta.nextActions, undefined);
  const unavailable = await run({ ...missing, query: "getCount", queryMode: "token" });
  assert.equal(unavailable.result!.status, "unavailable");
  assert.match(JSON.stringify(unavailable.meta.warnings), /index.*disabled/i);
  const retry = unavailable.meta.nextActions![0]!.params;
  assert.equal(retry.queryMode, "literal");
  assert.equal((await run(retry)).result!.status, "ok");
  const alternatives = await run({ ...missing, query: "getCount|getMaxStackSize", queryMode: "token" });
  const regex = alternatives.meta.nextActions![0]!.params;
  assert.equal(regex.match, "regex");
  assert.equal((await run(regex)).result!.status, "ok");
  const found = await run({ ...missing, query: "Stack.getCount" });
  assert.deepEqual(
    found.result!.hits!.map((hit) => hit.filePath),
    ["net/minecraft/world/item/Item.java"],
    "without the index, auto mode scans every file and finds what the literal scan finds"
  );
});

test("a workspace whose sources omit net.minecraft warns, for a class-like query without a Minecraft hit, that class-find confirms it", async () => {
  const resolveRequests: Array<Record<string, any>> = [];
  const artifactOf: Record<string, string> = {
    "/workspace/mod-only": OBFUSCATED_ARTIFACT.artifactId,
    "/workspace/with-vanilla": MOJANG_ARTIFACT.artifactId
  };
  const services = {
    resolveArtifact: async (input: Record<string, any>) => {
      resolveRequests.push(input);
      assert.ok(["workspace", "version"].includes(input.target.kind), "a workspace or version target is resolved");
      return {
        artifactId: artifactOf[input.projectPath] ?? OBFUSCATED_ARTIFACT.artifactId,
        origin: "local-jar",
        isDecompiled: false,
        requestedMapping: "obfuscated",
        mappingApplied: "obfuscated",
        version: VERSION,
        provenance: { target: input.target, resolvedAt: "", resolvedFrom: { origin: "local-jar" }, transformChain: [] },
        qualityFlags: ["partial-source-no-net-minecraft"],
        artifactContents: { sourceKind: "source-jar", indexedContentKinds: [], resourcesIncluded: false, sourceCoverage: "partial" },
        warnings: []
      };
    },
    searchClassSource: (input: Parameters<CatalogServices["searchClassSource"]>[0]) => searchService(input)
  } as unknown as CatalogServices;
  const runtime: CatalogRuntime = {
    heavyGate: heavyToolExecutionGate,
    isHeavy: () => false,
    recordToolCall: () => {},
    sqlitePath: process.env.MCP_SQLITE_PATH!,
    services,
    config: {} as CatalogRuntime["config"]
  };
  const run = async (args: Record<string, unknown>) =>
    JSON.parse(((await runCatalogTool(spec, args, runtime)).content[0] as { text: string }).text) as Envelope;
  const modOnly = { kind: "workspace", projectPath: "/workspace/mod-only" };
  const coverageWarning = {
    code: "source-coverage-partial",
    severity: "warning",
    message:
      "The workspace sources omit net.minecraft, so this search cannot find Minecraft classes; class-find confirms a Minecraft class in the binary jar."
  };

  const missing = await run({ target: modOnly, query: "Item" });
  assert.deepEqual(resolveRequests[0]!.target, { kind: "workspace" });
  assert.equal(resolveRequests[0]!.projectPath, "/workspace/mod-only");
  assert.equal(missing.result!.status, "not_found");
  const advice = {
    code: "workspace-target",
    severity: "info",
    message: `A workspace target serves the project's Minecraft artifact. Read mod files from the project folder on disk or the built jar with target: { kind: "jar" }.`
  };
  assert.deepEqual(missing.meta.warnings, [coverageWarning, advice]);

  const modHitOnly = await run({ target: modOnly, query: "LevelData" });
  assert.equal(modHitOnly.result!.status, "ok");
  assert.deepEqual(modHitOnly.result!.hits!.map((hit) => hit.filePath), ["d/LevelData.java"]);
  assert.deepEqual(modHitOnly.meta.warnings, [coverageWarning], "hits in mod classes only still get the warning");

  const modText = await run({ target: modOnly, query: "registerModItems", intent: "text" });
  assert.equal(modText.result!.status, "not_found");
  assert.equal(modText.meta.warnings?.length, 2);
  assert.deepEqual(modText.meta.warnings?.[1], advice);
  const [emptyTextWarning] = modText.meta.warnings!;
  assert.equal(emptyTextWarning!.code, "general");
  assert.equal(emptyTextWarning!.severity, "info");
  assert.match(
    emptyTextWarning!.message,
    /queryMode: "literal"/,
    "a text search for mod content: the empty indexed text search names the literal scan, not the coverage"
  );

  for (const [label, args] of [
    ["a path search", { target: modOnly, query: "com/example/", intent: "path" }],
    ["a hit in the Minecraft namespace", { target: { kind: "workspace", projectPath: "/workspace/with-vanilla" }, query: "Item" }],
    ["a version target", { target: { kind: "version", version: VERSION }, query: "Item" }]
  ] as const) {
    const reply = await run(args);
    assert.deepEqual(reply.meta.warnings, label === "a path search" ? [advice] : undefined, `${label}: no coverage warning`);
  }
});

test("the Jar-in-Jar shell warning names the catalog tools", async () => {
  const legacy = (await eightX("search-class-source", { artifactId: SHELL_ARTIFACT.artifactId, query: "Level", intent: "text" }))
    .envelope;
  const serviceWarning = (legacy.meta.warnings as string[]).find((warning) => warning.includes("Jar-in-Jar shell"));
  assert.ok(serviceWarning?.includes("find-class"), "positive control: the service names the 8.x tools");

  const { envelope } = await search({ target: artifactTarget(SHELL_ARTIFACT.artifactId), query: "Level", intent: "text" });
  assert.equal(envelope.result!.status, "unavailable", "a shell cannot show that a bundled class is absent");
  assert.deepEqual(messages(envelope), [translateToolNamesInText(serviceWarning, "source-search")]);
  assert.ok(messages(envelope)[0]!.includes("Use class-find on this artifact"));
  assert.ok(messages(envelope)[0]!.includes("source-read and member-list read a found class from its nested jar"));

  const ownClass = { target: artifactTarget(SHELL_WITH_OWN_CLASS.artifactId) };
  const found = await search({ ...ownClass, query: "Level" });
  assert.equal(found.envelope.result!.status, "ok", "a shell's own class is found");
  assert.ok(messages(found.envelope)[0]!.includes("It bundles 5 jars"), "positive control: the shell warning stays");
  const missing = await search({ ...ownClass, query: "Missing" });
  assert.equal(missing.envelope.result!.status, "not_found");
  assert.match(messages(missing.envelope)[0]!, /class-find.*bundled/);
  assert.match(messages(missing.envelope)[0]!, /own indexed source/);
  const scoped = await search({ ...ownClass, query: "Level", packagePrefix: "absent" });
  assert.equal(scoped.envelope.result!.status, "not_found");
  assert.ok(scoped.envelope.meta.warnings?.some((warning) => warning.code === "filter_matched_nothing"));
  const text = await search({ ...ownClass, query: "Missing.token", intent: "text" });
  assert.equal(text.envelope.result!.status, "not_found");
  assert.ok(messages(text.envelope).some((message) => message.includes("index tokens matching")));
  assert.equal(text.envelope.meta.nextActions?.[0]?.params.queryMode, "literal");
  const plain = await search({ target: artifactTarget(OBFUSCATED_ARTIFACT.artifactId), query: "Missing" });
  assert.equal(plain.envelope.result!.status, "not_found", "an artifact that is no shell stays not_found");
});

test("a search of the Fabric API umbrella lists the bundled module names and exact versions", async () => {
  const request = { target: artifactTarget(FABRIC_UMBRELLA_ARTIFACT.artifactId), query: "START_CLIENT_TICK", intent: "text" };
  const legacy = (await eightX("search-class-source", legacyRequest(request))).envelope;
  const serviceWarning = (legacy.meta.warnings as string[]).find((warning) => warning.includes("Jar-in-Jar shell"));
  assert.ok(serviceWarning?.includes("find-class"), "positive control: the service names the 8.x tools");
  assert.ok(
    serviceWarning!.endsWith(
      "Use find-class on this artifact to find a class by name; get-class-source and get-class-members read a found class " +
        "from its nested jar, and the artifactId that get-class-source then returns covers that one nested jar only."
    ),
    serviceWarning
  );
  for (const catalogOnly of ["source-read", "items[]"]) {
    assert.equal(serviceWarning!.includes(catalogOnly), false, `the 8.x text names no ${catalogOnly}: ${serviceWarning}`);
  }

  const { envelope } = await search(request);
  assert.equal(envelope.result!.status, "unavailable", "the umbrella's own index holds none of its modules' classes");
  assert.deepEqual(messages(envelope), [translateToolNamesInText(serviceWarning, "source-search")]);
  const [warning] = messages(envelope);
  assert.ok(warning!.startsWith("This artifact is a Jar-in-Jar shell: its own index holds none of the bundled classes"), warning);
  assert.match(warning!, /dependency target with group "net\.fabricmc\.fabric-api"/);
  assert.match(warning!, /dependencyVersion/);
  assert.doesNotMatch(warning!, /same projectPath/, "an artifact target gives no projectPath");
  for (const bundled of [
    "fabric-api-base:2.0.6+fcdff87f5d",
    "fabric-lifecycle-events-v1:4.1.9+ffef5f675d",
    "fabric-loot-api-v3:4.0.8+4068fd645d",
    "fabric-renderer-indigo:9.1.23-rc.2+b9d63e335d",
    "fabric-name-only.jar",
    "foreign-support-1.2.3.jar"
  ]) assert.ok(warning!.includes(bundled), warning);
  assert.doesNotMatch(warning!, /foreign-support:1\.2\.3/, "a foreign JAR is not a Fabric API module");
  assert.ok(
    warning!.endsWith(
      "Use class-find on this artifact to find a class by name; source-read and member-list read a found class " +
        "from its nested jar, and the artifactId that source-read then returns covers that one nested jar only."
    ),
    warning
  );
  assert.equal(envelope.meta.nextActions, undefined, "the module search template is for an umbrella requested by projectPath");
});

test("the Fabric API module retry requires the exact version from the umbrella", async () => {
  const request = {
    query: "START_CLIENT_TICK",
    intent: "text",
    fileGlob: "**/ClientTickEvents.java",
    matchesPerFile: 2
  };
  let resolvedArtifactId = FABRIC_UMBRELLA_ARTIFACT.artifactId;
  const services = {
    resolveArtifact: async (input: Record<string, any>) => {
      return {
        artifactId: resolvedArtifactId,
        origin: "local-jar",
        isDecompiled: false,
        requestedMapping: "obfuscated",
        mappingApplied: "obfuscated",
        provenance: { target: input.target, resolvedAt: "", resolvedFrom: { origin: "local-jar" }, transformChain: [] },
        qualityFlags: ["shell-jar"],
        artifactContents: { sourceKind: "source-jar", indexedContentKinds: [], resourcesIncluded: false, sourceCoverage: "full" },
        warnings: []
      };
    },
    searchClassSource: (input: Parameters<CatalogServices["searchClassSource"]>[0]) => searchService(input)
  } as unknown as CatalogServices;
  const runtime: CatalogRuntime = {
    heavyGate: heavyToolExecutionGate,
    isHeavy: () => false,
    recordToolCall: () => {},
    sqlitePath: process.env.MCP_SQLITE_PATH!,
    services,
    config: {} as CatalogRuntime["config"]
  };
  const run = async (target: Record<string, unknown>) =>
    JSON.parse(((await runCatalogTool(spec, { ...request, target }, runtime)).content[0] as { text: string }).text) as Envelope;

  const umbrella = { kind: "dependency", group: "net.fabricmc.fabric-api", name: "fabric-api", projectPath: "/workspace/fabric-mod" };
  const viaProject = await run(umbrella);
  assert.equal(viaProject.result!.status, "unavailable");
  assert.equal(viaProject.meta.nextActions?.length, 1);
  const [retry] = viaProject.meta.nextActions!;
  assert.equal(retry!.tool, "source-search");
  assert.equal(retry!.template, true);
  assert.deepEqual(retry!.params, {
    ...request,
    target: { ...umbrella, name: "<fabric-module>", dependencyVersion: "<module-version>" },
    match: "prefix",
    queryMode: "auto",
    limit: 20,
    detail: "standard"
  });

  // Other target forms get directions for an exact version, without a project-based template.
  for (const target of [
    { kind: "dependency", group: "net.fabricmc.fabric-api", name: "fabric-api", dependencyVersion: "0.161.0+26.3" },
    { ...umbrella, dependencyVersion: "0.161.0+26.3" },
    { kind: "coordinate", coordinate: "net.fabricmc.fabric-api:fabric-api:0.161.0+26.3" }
  ]) {
    const reply = await run(target);
    assert.equal(reply.result!.status, "unavailable", JSON.stringify(target));
    assert.match(messages(reply)[0]!, /fabric-lifecycle-events-v1:4\.1\.9\+ffef5f675d/);
    assert.equal(reply.meta.nextActions, undefined, JSON.stringify(target));
  }

  resolvedArtifactId = "fabric-own-source";
  const own = await run(umbrella);
  assert.equal(own.result!.status, "not_found");
  assert.deepEqual(own.meta.nextActions, viaProject.meta.nextActions);

  resolvedArtifactId = FABRIC_UMBRELLA_NO_VERSIONS.artifactId;
  const noVersions = await run(umbrella);
  assert.equal(noVersions.result!.status, "unavailable");
  assert.match(messages(noVersions)[0]!, /foreign-support-1\.2\.3\.jar/);
  assert.equal(noVersions.meta.nextActions, undefined, "no listed entry can fill both placeholders");
});

test("a shell other than the Fabric API umbrella keeps the generic warning and offers no module search", async () => {
  const other = await search({ target: artifactTarget(OTHER_COORDINATE_SHELL.artifactId), query: "Level", intent: "text" });
  assert.equal(other.envelope.result!.status, "unavailable");
  assert.deepEqual(messages(other.envelope), [
    "This artifact is a Jar-in-Jar shell: its own index holds none of the bundled classes, so this search cannot find them. " +
      'It bundles "META-INF/jars/fabric-api-base-2.0.6+fcdff87f5d.jar", "META-INF/jars/fabric-lifecycle-events-v1-4.1.9+ffef5f675d.jar". ' +
      "Use class-find on this artifact to search the bundled class inventories; source-read and member-list read a found class " +
      "from its nested jar, and the artifactId that source-read then returns covers that one nested jar only."
  ], "Fabric API modules bundled under another coordinate do not make the shell the umbrella");
  assert.equal(other.envelope.meta.nextActions, undefined);

  // Where dependency targets are disabled, the umbrella's modules have no target to search them through.
  const previous = process.env.DEPENDENCY_TARGET_OFF;
  process.env.DEPENDENCY_TARGET_OFF = "1";
  try {
    const disabled = await search({ target: artifactTarget(FABRIC_UMBRELLA_ARTIFACT.artifactId), query: "Level", intent: "text" });
    assert.equal(disabled.envelope.result!.status, "unavailable");
    assert.match(messages(disabled.envelope)[0]!, / It bundles 6 jars, including "META-INF\/jars\/fabric-api-base-2\.0\.6\+fcdff87f5d\.jar"/);
    assert.equal(messages(disabled.envelope)[0]!.includes("Fabric API umbrella"), false);
    assert.equal(disabled.envelope.meta.nextActions, undefined);
  } finally {
    if (previous === undefined) delete process.env.DEPENDENCY_TARGET_OFF;
    else process.env.DEPENDENCY_TARGET_OFF = previous;
  }
});

test("source-search fails like search-class-source on an unknown artifact and an invalid regular expression", async () => {
  for (const [label, request] of [
    ["unknown artifact", { target: artifactTarget("no-such-artifact"), query: "Item" }],
    ["invalid regex", { target: artifactTarget(MOJANG_ARTIFACT.artifactId), query: "Item(", match: "regex" }],
    ["regex too long", { target: artifactTarget(MOJANG_ARTIFACT.artifactId), query: "a".repeat(201), match: "regex" }]
  ] as const) {
    const legacy = (await eightX("search-class-source", legacyRequest(request))).envelope.error!;
    const { envelope, isError } = await search(request);
    assert.equal(isError, true, label);
    for (const key of ["code", "retryClass", "issueOrigin"]) {
      assert.equal(envelope.error?.[key], legacy[key], `${label} ${key}`);
    }
  }
});

test("source-search validates its examples and rejects unknown, misspelled and misplaced keys", async () => {
  for (const example of spec.examples) {
    assert.equal(spec.inputSchema.safeParse(example).success, true, JSON.stringify(example));
    const reply = await search(example);
    assert.notEqual(reply.envelope.error?.detail, "Request validation failed.", `${JSON.stringify(example)} passes validation`);
  }
  const example = spec.examples[0]!;

  const unknownTop = await search({ ...example, bogusKey: 1 });
  assert.equal(unknownTop.envelope.error?.code, "ERR_INVALID_INPUT");
  assert.ok(unknownTop.envelope.error?.fieldErrors?.some((entry) => entry.path === "bogusKey"));

  const unknownTarget = await search({ ...example, target: { ...(example.target as Record<string, unknown>), bogusKey: 1 } });
  assert.equal(unknownTarget.envelope.error?.code, "ERR_INVALID_INPUT");
  assert.ok(unknownTarget.envelope.error?.fieldErrors?.some((entry) => entry.path === "target.bogusKey"));

  for (const [misspelled, declared] of [
    ["qeury", "query"],
    ["mapings", "mapping"],
    ["symbolKnd", "symbolKind"]
  ] as const) {
    const { query, ...rest } = example as Record<string, unknown>;
    const args = misspelled === "qeury" ? { ...rest, qeury: query } : { ...example, [misspelled]: "x" };
    const reply = await search(args);
    assert.equal(reply.envelope.error?.code, "ERR_INVALID_INPUT", misspelled);
    const entry = reply.envelope.error?.fieldErrors?.find((fieldError) => fieldError.path === misspelled);
    assert.ok(entry?.suggestions?.includes(declared), `"${misspelled}" suggests "${declared}": ${JSON.stringify(entry)}`);
  }

  // The 8.x inputs are unknown keys, not aliases.
  for (const retired of ["queryNamespace", "artifactId", "include", "sourcePriority"]) {
    const reply = envelopeOf(await session.callTool("source-search", { ...example, [retired]: "mojang" }));
    assert.equal(reply.envelope.error?.code, "ERR_INVALID_INPUT", retired);
    assert.ok(reply.envelope.error?.fieldErrors?.some((entry) => entry.path === retired), retired);
  }

  const mojang = artifactTarget(MOJANG_ARTIFACT.artifactId);
  const misplacedKind = await search({ ...example, intent: "text", symbolKind: "method" });
  assert.equal(misplacedKind.envelope.error?.code, "ERR_INVALID_INPUT");
  assert.deepEqual(misplacedKind.envelope.error?.fieldErrors?.map((entry) => entry.path), ["symbolKind"]);
  const defaultIntent = await search({ target: mojang, query: "Item", symbolKind: "class" });
  assert.equal(defaultIntent.envelope.error, undefined, "symbolKind is accepted with the default symbol intent");
  assert.equal(defaultIntent.envelope.result!.status, "ok");

  const regexLimit = await search({ ...example, match: "regex", limit: 101 });
  assert.equal(regexLimit.envelope.error?.code, "ERR_INVALID_INPUT");
  assert.deepEqual(regexLimit.envelope.error?.fieldErrors?.map((entry) => entry.path), ["limit"]);
  for (const accepted of [
    { match: "regex", limit: 100 },
    { limit: 200 },
    { limit: "50" }
  ]) {
    const reply = await search({ ...example, target: mojang, ...accepted });
    assert.equal(reply.envelope.error, undefined, JSON.stringify(accepted));
  }
  const overLimit = await search({ ...example, limit: 201 });
  assert.deepEqual(overLimit.envelope.error?.fieldErrors?.map((entry) => entry.path), ["limit"]);
  const blank = await search({ ...example, query: "   " });
  assert.deepEqual(blank.envelope.error?.fieldErrors?.map((entry) => entry.path), ["query"]);
});

test("mapping equal to the artifact's reported namespace translates nothing: misses are not_found without translation warnings", async () => {
  const target = artifactTarget(UNOBFUSCATED_ARTIFACT.artifactId);
  const miss = await search({ target, query: "NoSuchName", mapping: "mojang" });
  assert.equal(miss.envelope.result!.artifact.mappingApplied, "mojang", "the stored obfuscated label is reported as mojang");
  assert.equal(miss.envelope.result!.status, "not_found");
  assert.equal(miss.envelope.meta.warnings, undefined, "no not-qualified sentence");
  const legacyMiss = (await eightX("search-class-source", legacyRequest({ target, query: "NoSuchName", mapping: "mojang" }))).envelope;
  assert.ok(
    (legacyMiss.meta.warnings as string[]).some((warning) => serviceSentenceId(warning) === "search-query-not-qualified"),
    "positive control: the search service reports the query as untranslated"
  );

  const text = await search({ target, query: "Level", intent: "text", mapping: "mojang" });
  assert.equal(text.envelope.result!.status, "ok");
  assert.equal(text.envelope.meta.warnings, undefined, "no intent sentence");

  const dotted = await search({ target, query: "net.minecraft.world.level.Level", match: "exact", mapping: "mojang" });
  assert.equal(dotted.envelope.result!.status, "ok");
  assert.deepEqual(dotted.envelope.result!.hits!.map((hit) => hit.filePath), [LEVEL_PATH], "a dotted name is still split");

  const other = await search({ target, query: "NoSuchName", mapping: "intermediary" });
  assert.equal(other.envelope.result!.status, "unavailable", "another namespace stays unavailable");
  assert.ok(messages(other.envelope).some((entry) => entry.startsWith('mapping "intermediary" was not applied')));
});

test("a search for a query with angle brackets pages through its next-page call", async () => {
  const first = await search({ target: artifactTarget(GENERIC_ARTIFACT.artifactId), query: "List<ItemStack>", intent: "text", limit: 1 });
  assert.equal(first.envelope.result!.hits!.length, 1);
  assert.equal(first.envelope.meta.pagination?.hasMore, true);
  const next = first.envelope.meta.nextActions?.[0];
  assert.equal(next?.params.query, "List<ItemStack>", "the caller's query is repeated, not taken for a placeholder");
  const second = await search(next!.params);
  assert.equal(second.envelope.result!.hits!.length, 1);
  assert.notEqual(second.envelope.result!.hits![0]!.filePath, first.envelope.result!.hits![0]!.filePath);
  assert.equal(second.envelope.meta.warnings, undefined);

  // Positive control: a placeholder the producer introduced is still caught.
  const own = { ...next!, params: { ...next!.params, fileGlob: "<descriptor>" } };
  const strings = requestStringValues({ query: "List<ItemStack>" });
  assert.deepEqual(finalizeNextActions([next!], strings), [next], "the caller's string passes");
  assert.deepEqual(finalizeNextActions([own], strings), [], "a producer placeholder is dropped");
  assert.deepEqual(finalizeNextActions([next!]), [], "without the request strings the query reads as a placeholder");
});

test("an identity search with mapping pages through its next-page calls without losing the cursor", async () => {
  let args: Record<string, any> | undefined = {
    target: artifactTarget(MOJANG_ARTIFACT.artifactId),
    query: "net.minecraft.world.item.Item",
    mapping: "mojang",
    limit: 1
  };
  const seen: string[] = [];
  while (args !== undefined) {
    const { envelope } = await search(args);
    assert.equal(envelope.meta.warnings, undefined, "no cursor-ignored warning");
    seen.push(...envelope.result!.hits!.map((hit) => `${hit.filePath}#${hit.symbol?.symbolName}`));
    args = envelope.meta.nextActions?.[0]?.params;
    assert.ok(seen.length <= 10, "the pages end");
  }
  assert.deepEqual(seen.sort(), [
    "net/minecraft/world/item/Item.java#Item",
    "net/minecraft/world/item/ItemStack.java#ItemStack",
    "net/minecraft/world/item/Items.java#Items"
  ]);
});

test("an untranslated-query sentence is rewritten only as the whole text", () => {
  const sentence =
    'queryNamespace=mojang: no obfuscated mapping found for "com.mojang.Missing"; running literal search instead.';
  assert.equal(serviceSentenceId(sentence), "search-query-not-found");
  assert.equal(
    translateToolNamesInText(sentence, "source-search"),
    'mapping "mojang" was not applied to the query: no obfuscated mapping was found for "com.mojang.Missing". The query was searched as given.'
  );
  const embedded = `Earlier note. ${sentence}`;
  assert.equal(serviceSentenceId(embedded), undefined);
  assert.equal(translateToolNamesInText(embedded, "source-search"), embedded, "a sentence inside other text keeps its words");
});

const linesTarget = artifactTarget(LINES_ARTIFACT.artifactId);

/** The hit of `filePath` in a source-search reply. */
function hitOf(envelope: Envelope, filePath: string): Hit {
  const hit = envelope.result!.hits!.find((candidate) => candidate.filePath === filePath);
  assert.ok(hit, `a hit for ${filePath}: ${JSON.stringify(envelope.result)}`);
  return hit;
}

test("a text hit counts the lines of its file that match and lists them in line order, each with its declaration", async () => {
  const cases: Array<{ label: string; request: Record<string, unknown>; lines: Array<keyof typeof MANY_MATCHES> }> = [
    // The default match ignores case and finds the query inside a longer name.
    { label: "default match", request: { query: "hurtAndBreak" }, lines: [5, 8, 10, 12] },
    { label: "literal scan", request: { query: "hurtAndBreak", queryMode: "literal" }, lines: [5, 8, 10, 12] },
    { label: "exact match", request: { query: "hurtAndBreak", match: "exact" }, lines: [5, 8, 12] },
    { label: "regular expression", request: { query: "hurtAndBreak\\(\\d\\)", match: "regex" }, lines: [5, 8, 10] }
  ];
  for (const { label, request, lines } of cases) {
    const args = { target: linesTarget, intent: "text", fileGlob: MANY_PATH, ...request };
    const { envelope } = await search(args);
    assert.equal(envelope.result!.status, "ok", label);
    assert.deepEqual(
      envelope.result!.hits,
      [{ filePath: MANY_PATH, matchedIn: "content", matchCount: lines.length, matches: lines.map((line) => MANY_MATCHES[line]) }],
      `${label}: line 5 holds the query twice and counts once`
    );
    assert.equal(envelope.meta.truncation, undefined, `${label}: every matching line is listed`);

    // The first match is the one the 8.x search reports for the file.
    const legacy = (await eightX("search-class-source", legacyRequest(args))).envelope.result!;
    const { line, context, enclosingSymbol } = legacy.hits[0];
    assert.deepEqual(envelope.result!.hits![0]!.matches[0], { line, context, enclosingSymbol }, `${label}: first match`);
  }
});

test("matchesPerFile caps the listed lines, and a cut is named in meta.truncation without making the search partial", async () => {
  const many = await search({ target: linesTarget, query: "hurtAndBreak", intent: "text", fileGlob: MANY_PATH, matchesPerFile: 2 });
  assert.equal(many.envelope.result!.status, "ok");
  assert.deepEqual(many.envelope.result!.hits, [
    { filePath: MANY_PATH, matchedIn: "content", matchCount: 4, matches: [MANY_MATCHES[5], MANY_MATCHES[8]] }
  ]);
  assert.deepEqual(many.envelope.meta.truncation, [MATCHES_CUT]);

  const all = await search({ target: linesTarget, query: "hurtAndBreak", intent: "text" });
  assert.equal(all.envelope.result!.status, "ok");
  assert.deepEqual(all.envelope.meta.truncation, [MATCHES_CUT], "one entry for the page");
  const sixty = hitOf(all.envelope, SIXTY_PATH);
  assert.equal(sixty.matchCount, 60);
  assert.deepEqual(sixty.matches.map((match: { line: number }) => match.line), [5, 6, 7, 8, 9], "five lines by default");
  assert.equal(hitOf(all.envelope, MANY_PATH).matches.length, 4);
  assert.deepEqual(hitOf(all.envelope, "lines/One.java").matchCount, 1);

  const fifty = await search({ target: linesTarget, query: "hurtAndBreak", intent: "text", fileGlob: SIXTY_PATH, matchesPerFile: 50 });
  assert.equal(hitOf(fifty.envelope, SIXTY_PATH).matches.length, 50);
  assert.deepEqual(fifty.envelope.meta.truncation, [MATCHES_CUT]);
  const sixtyAll = hitOf(fifty.envelope, SIXTY_PATH).matches as Array<{ line: number; enclosingSymbol: unknown }>;
  assert.deepEqual(sixtyAll.map((match) => match.line), Array.from({ length: 50 }, (_, index) => index + 5));
  for (const match of sixtyAll) {
    assert.deepEqual(match.enclosingSymbol, { symbolKind: "method", symbolName: "many", startLine: 4, endLine: 65 });
  }
});

test("matchesPerFile is an integer from 1 to 50, accepted only with intent text", async () => {
  const text = { target: linesTarget, query: "hurtAndBreak", intent: "text" };
  for (const accepted of [1, 50, "3"]) {
    const reply = await search({ ...text, matchesPerFile: accepted });
    assert.equal(reply.envelope.error, undefined, JSON.stringify(accepted));
    assert.equal(hitOf(reply.envelope, SIXTY_PATH).matches.length, Number(accepted));
  }
  for (const rejected of [0, 51, 2.5, "many"]) {
    const reply = await search({ ...text, matchesPerFile: rejected });
    assert.equal(reply.envelope.error?.code, "ERR_INVALID_INPUT", JSON.stringify(rejected));
    assert.deepEqual(reply.envelope.error?.fieldErrors?.map((entry) => entry.path), ["matchesPerFile"], JSON.stringify(rejected));
  }
  for (const intent of ["symbol", "path"]) {
    const reply = await search({ target: linesTarget, query: "Many", intent, matchesPerFile: 3 });
    assert.equal(reply.envelope.error?.code, "ERR_INVALID_INPUT", intent);
    assert.deepEqual(reply.envelope.error?.fieldErrors?.map((entry) => entry.path), ["matchesPerFile"], intent);
  }
});

test("a text search pages by file, and the next-page call repeats matchesPerFile when the caller set it", async () => {
  const first = { target: linesTarget, query: "hurtAndBreak", intent: "text", limit: 2, matchesPerFile: 3 };
  const page1 = await search(first);
  assert.equal(page1.envelope.result!.hits!.length, 2, "limit counts files");
  assert.equal(page1.envelope.meta.pagination?.hasMore, true);
  const next = page1.envelope.meta.nextActions?.[0];
  assert.equal(next?.params.matchesPerFile, 3);
  assert.ok(next?.params.cursor);

  const page2 = await search(next!.params);
  assert.equal(page2.envelope.result!.hits!.length, 1);
  assert.deepEqual(page2.envelope.meta.pagination, { hasMore: false });
  const files = [...page1.envelope.result!.hits!, ...page2.envelope.result!.hits!].map((hit) => hit.filePath).sort();
  assert.deepEqual(files, [MANY_PATH, "lines/One.java", SIXTY_PATH], "every file once across the pages");
  for (const hit of [...page1.envelope.result!.hits!, ...page2.envelope.result!.hits!]) {
    assert.ok(hit.matches.length <= 3, hit.filePath);
  }

  const { matchesPerFile: _unset, ...withoutCap } = first;
  const unset = await search(withoutCap);
  assert.equal("matchesPerFile" in unset.envelope.meta.nextActions![0]!.params, false, "an unset cap is not added");
});

test("a text hit lists its matches without context at detail summary and adds ranking at detail full", async () => {
  const request = { target: linesTarget, query: "hurtAndBreak", intent: "text", fileGlob: MANY_PATH };
  const summary = await search({ ...request, detail: "summary" });
  assert.deepEqual(summary.envelope.result!.hits, [
    {
      filePath: MANY_PATH,
      matchedIn: "content",
      matchCount: 4,
      matches: [5, 8, 10, 12].map((line) => {
        const { context: _context, ...match } = MANY_MATCHES[line as keyof typeof MANY_MATCHES];
        return match;
      })
    }
  ]);
  const full = await search({ ...request, detail: "full" });
  const [hit] = full.envelope.result!.hits!;
  assert.equal(typeof hit!.score, "number");
  assert.ok(Array.isArray(hit!.reasonCodes));
  assert.deepEqual(hit!.matches, Object.values(MANY_MATCHES));
});

test("a search without hits for a query with | outside regex mode says | is literal and offers the regex call", async () => {
  const base = { target: artifactTarget(MOJANG_ARTIFACT.artifactId), query: "getCount|nosuchtoken(", intent: "text", match: "contains" };
  const { envelope } = await search(base);
  assert.equal(envelope.result!.status, "not_found");
  const warning = envelope.meta.warnings?.find((entry) => entry.code === "query-pipe-literal");
  assert.ok(warning, `a pipe warning: ${JSON.stringify(envelope.meta.warnings)}`);
  assert.match(warning.message, /matched as a literal character unless match is "regex"/);
  assert.deepEqual(envelope.meta.nextActions, [
    {
      tool: "source-search",
      params: {
        target: { kind: "artifact", artifactId: MOJANG_ARTIFACT.artifactId },
        query: "getCount|nosuchtoken\\(",
        intent: "text",
        match: "regex",
        queryMode: "auto",
        limit: 20,
        detail: "standard"
      },
      reason: 'Only match "regex" reads "|" as alternatives; this call searches each part as written and matches any of them.'
    }
  ]);

  // The offered call finds the part that exists, which the literal search could not.
  const retry = await search(envelope.meta.nextActions![0]!.params);
  assert.equal(retry.envelope.result!.status, "ok");
  assert.deepEqual(retry.envelope.result!.hits!.map((hit) => hit.filePath).sort(), ["net/minecraft/world/item/Item.java", "net/minecraft/world/item/ItemStack.java"]);
  assert.equal(retry.envelope.meta.warnings, undefined, "a regex search carries no pipe warning");

  const literal = await search({ ...base, queryMode: "literal" });
  assert.ok(literal.envelope.meta.warnings?.some((entry) => entry.code === "query-pipe-literal"), "queryMode literal also reads | literally");
  assert.equal(literal.envelope.meta.nextActions?.[0]?.params.queryMode, "literal");

  const tooLong = await search({ ...base, query: `${"a".repeat(120)}|${"b".repeat(120)}` });
  assert.ok(tooLong.envelope.meta.warnings?.some((entry) => entry.code === "query-pipe-literal"));
  assert.equal(tooLong.envelope.meta.nextActions, undefined, "no regex call is offered past the 200 character limit");
});

test("a query with | that has hits, or no |, carries no pipe warning", async () => {
  const withHits = await search({ target: artifactTarget(PIPE_ARTIFACT.artifactId), query: "left||right", intent: "text", match: "contains" });
  assert.equal(withHits.envelope.result!.status, "ok", JSON.stringify(withHits.envelope));
  assert.deepEqual(withHits.envelope.result!.hits!.map((hit) => hit.filePath), ["net/minecraft/world/Either.java"]);
  assert.equal(withHits.envelope.meta.warnings, undefined);
  assert.equal(withHits.envelope.meta.nextActions, undefined);
  const target = artifactTarget(MOJANG_ARTIFACT.artifactId);
  const noPipe = await search({ target, query: "nosuchtoken", intent: "text", match: "contains" });
  assert.equal(noPipe.envelope.result!.status, "not_found");
  assert.equal(noPipe.envelope.meta.warnings?.some((entry) => entry.code === "query-pipe-literal") ?? false, false);
  const regex = await search({ target, query: "nosuch|alsonot", intent: "text", match: "regex" });
  assert.equal(regex.envelope.result!.status, "not_found");
  assert.equal(regex.envelope.meta.warnings?.some((entry) => entry.code === "query-pipe-literal") ?? false, false);
});

test("a qualified symbol alternative calls for separate searches to preserve its package", async () => {
  const base = { target: artifactTarget(MOJANG_ARTIFACT.artifactId), match: "exact", mapping: "mojang" };
  const qualified = "net.minecraft.world.item.Item";
  for (const other of ["net.minecraft.world.item.ItemStack", "ItemStack"]) {
    const { envelope } = await search({ ...base, query: `${qualified}|${other}` });
    assert.equal(envelope.result!.status, "not_found");
    assert.equal(envelope.meta.nextActions, undefined, "a combined regex cannot search a qualified symbol by package");
    const warning = envelope.meta.warnings?.find((entry) => entry.code === "query-pipe-literal");
    assert.match(warning?.message ?? "", /Search each alternative in its own call/);
    assert.doesNotMatch(warning?.message ?? "", /Use match "regex"/);
  }

  const item = await search({ ...base, query: qualified });
  assert.deepEqual(item.envelope.result!.hits!.map((hit) => hit.filePath), ["net/minecraft/world/item/Item.java"]);
});

test("the regex call offered for a pipe query encodes angle brackets, so it is not taken for a placeholder", async () => {
  const target = artifactTarget(GENERIC_ARTIFACT.artifactId);
  const { envelope } = await search({ target, query: "List<ItemStack>|getCount()", intent: "text", match: "contains" });
  assert.equal(envelope.result!.status, "not_found");
  const [action] = envelope.meta.nextActions ?? [];
  assert.ok(action, `a regex call is offered: ${JSON.stringify(envelope.meta)}`);
  assert.equal(action.params.match, "regex");
  assert.equal(action.params.query, "List\\x3cItemStack\\x3e|getCount\\(\\)");

  const retry = await search(action.params);
  assert.equal(retry.envelope.result!.status, "ok", JSON.stringify(retry.envelope));
  assert.deepEqual(
    retry.envelope.result!.hits!.map((hit) => hit.filePath).sort(),
    ["net/minecraft/world/Container.java", "net/minecraft/world/Inventory.java"],
    "the encoded part still matches the literal List<ItemStack>"
  );
});

test("a pipe query on a Jar-in-Jar shell keeps the pipe warning but offers no regex call", async () => {
  const { envelope } = await search({ target: artifactTarget(SHELL_ARTIFACT.artifactId), query: "Level|Missing", intent: "text", match: "contains" });
  assert.equal(envelope.result!.status, "unavailable");
  assert.ok(envelope.meta.warnings?.some((entry) => entry.code === "query-pipe-literal"), JSON.stringify(envelope.meta.warnings));
  assert.equal(
    (envelope.meta.nextActions ?? []).some((action) => action.params.match === "regex"), false,
    `a shell's own index holds no bundled class in any mode: ${JSON.stringify(envelope.meta.nextActions)}`
  );

  // Positive control: the same query on an artifact that is no shell gets the regex call.
  const plain = await search({ target: artifactTarget(OBFUSCATED_ARTIFACT.artifactId), query: "Level|Missing", intent: "text", match: "contains" });
  assert.equal(plain.envelope.meta.nextActions?.[0]?.params.match, "regex");
});

test("a search without hits on a Jar-in-Jar shell offers no literal-scan retry either", async () => {
  for (const query of ["net.minecraft.Level|Missing", "net.minecraft.Missing"]) {
    const { envelope } = await search({ target: artifactTarget(SHELL_ARTIFACT.artifactId), query, intent: "text", match: "contains" });
    assert.equal(envelope.result!.status, "unavailable", query);
    assert.equal(envelope.meta.nextActions, undefined, `${query}: ${JSON.stringify(envelope.meta.nextActions)}`);
  }
  // Positive control: the same dotted query on an artifact that is no shell gets the literal scan.
  const plain = await search({ target: artifactTarget(OBFUSCATED_ARTIFACT.artifactId), query: "net.minecraft.Missing", intent: "text", match: "contains" });
  assert.equal(plain.envelope.meta.nextActions?.[0]?.params.queryMode, "literal", JSON.stringify(plain.envelope.meta));
});

test("a regex query over the length limit gives advice that also works for one pattern", async () => {
  const target = artifactTarget(MOJANG_ARTIFACT.artifactId);
  const { envelope, isError } = await search({ target, query: "a".repeat(201), match: "regex" });
  assert.equal(isError, true);
  assert.equal(envelope.error?.code, "ERR_INVALID_INPUT");
  assert.equal(envelope.error?.hints?.length, 1);
  assert.match(envelope.error!.hints![0]!, /Shorten the regular expression to at most 200 characters/);
  assert.match(envelope.error!.hints![0]!, /If it contains alternatives, split them across several source-search calls/);

  const atLimit = await search({ target, query: "a".repeat(200), match: "regex" });
  assert.equal(atLimit.envelope.error, undefined);
});

test("source-search rejects invalid regex syntax before resolving the target", async () => {
  const target = artifactTarget("no-such-artifact");
  const { envelope, isError } = await search({ target, query: "[", intent: "text", match: "regex" });
  assert.equal(isError, true);
  assert.equal(envelope.error?.code, "ERR_INVALID_INPUT");
});

test("source-search rejects an overlong regex before resolving the target and keeps text advice", async () => {
  const target = artifactTarget("no-such-artifact");
  const { envelope, isError } = await search({ target, query: "a".repeat(201), intent: "text", match: "regex" });
  assert.equal(isError, true);
  assert.equal(envelope.error?.code, "ERR_INVALID_INPUT");
  assert.match(envelope.error!.hints![0]!, /Shorten the regular expression to at most 200 characters/);
  assert.match(envelope.error!.hints![0]!, /Include a declaration modifier such as `public` only when filtering by it/);
});

test("an invalid regex names the engine's reason and says how to match its characters literally", async () => {
  const target = artifactTarget("no-such-artifact");
  for (const query of [
    "registerForBlockSoundSet(|> CHAIN = ",
    "[(?i)](",
    "BlockSoundSets.STONE|ResourceKey<BlockSoundSet> soundType|Properties sound(|getSounds("
  ]) {
    const { envelope, isError } = await search({ target, query, intent: "text", match: "regex" });
    assert.equal(isError, true, query);
    assert.equal(envelope.error?.code, "ERR_INVALID_INPUT", query);
    assert.equal(envelope.error?.detail, "Invalid regex query: Unterminated group.", query);
    assert.equal(envelope.error?.context?.reason, undefined, "the engine's reason stays out of context");
    assert.equal(envelope.error?.hints?.length, 1, query);
    const [hint] = envelope.error!.hints!;
    assert.match(hint!, /backslash/, query);
    assert.ok(hint!.includes("`(`, `)`, `[`, `{`, `.`, `*`, `+`, `?` and `|`"), hint);
    assert.ok(hint!.includes('match: "contains"'), `the hint offers a search of the query as written: ${hint}`);
    assert.match(hint!, /Regular expressions ignore case and have no implicit anchors\./, query);
    assert.doesNotMatch(hint!, /[Ii]nline flags/, `${query}: no inline flag in the query`);
  }
});

test("an invalid regex with an inline flag group says that inline flags are unsupported and case is already ignored", async () => {
  const { envelope } = await search({
    target: artifactTarget("no-such-artifact"),
    query: "(?i)freez|frozen",
    intent: "text",
    match: "regex"
  });
  assert.equal(envelope.error?.code, "ERR_INVALID_INPUT");
  assert.match(envelope.error?.detail ?? "", /^Invalid regex query: .+\.$/);
  const hint = envelope.error?.hints?.join(" ") ?? "";
  assert.match(hint, /backslash/);
  assert.match(hint, /Standalone inline flags such as `\(\?i\)` are not supported; matching already ignores case\./);
});

const LITERAL_MISSING_CLASS_PATH = "net/minecraft/client/renderer/LevelExtractor.java";

/** The reply's `filter_matched_nothing` warning, which must be its only warning of that code. */
function unmatchedScopeMessage(envelope: Envelope): string {
  const matching = (envelope.meta.warnings ?? []).filter((warning) => warning.code === "filter_matched_nothing");
  assert.equal(matching.length, 1, JSON.stringify(envelope.meta.warnings));
  return matching[0]!.message;
}

test("a literal .java fileGlob that matches nothing suggests finding the class by its simple name", async () => {
  const { envelope } = await search({
    target: artifactTarget(MOJANG_ARTIFACT.artifactId),
    query: "extract",
    intent: "text",
    fileGlob: LITERAL_MISSING_CLASS_PATH
  });
  assert.equal(envelope.result!.status, "not_found");
  const message = unmatchedScopeMessage(envelope);
  assert.equal(
    message,
    `fileGlob "${LITERAL_MISSING_CLASS_PATH}" matches no indexed file path, so no file was searched. ` +
      "The index holds this artifact's Java source paths only. " +
      'To find the class in another package, search for its simple name with class-find (className: "LevelExtractor"). ' +
      'A class of another library or loader API is searched through that library\'s own artifact, for example with target { kind: "dependency", group, name }.'
  );
  assert.equal(envelope.meta.nextActions, undefined, "the advice adds no structured next action");
});

test("a fileGlob with a wildcard or a packagePrefix alone keeps the unmatched-scope warning without the class lookup", async () => {
  const target = artifactTarget(MOJANG_ARTIFACT.artifactId);
  const otherLibrary =
    'A class of another library or loader API is searched through that library\'s own artifact, for example with target { kind: "dependency", group, name }.';
  const cases: Array<[Record<string, string>, string]> = [
    [
      { fileGlob: "**/LevelExtractor.java" },
      `fileGlob "**/LevelExtractor.java" matches no indexed file path, so no file was searched. ` +
        `The index holds this artifact's Java source paths only. ${otherLibrary} In fileGlob, * and ? do not match /; ** does.`
    ],
    [
      { fileGlob: "net/minecraft/client/renderer/{LevelExtractor,Other}.java" },
      `fileGlob "net/minecraft/client/renderer/{LevelExtractor,Other}.java" matches no indexed file path, so no file was searched. ` +
        `The index holds this artifact's Java source paths only. ${otherLibrary}`
    ],
    [
      { packagePrefix: "net.minecraft.client.renderer" },
      `packagePrefix "net.minecraft.client.renderer" matches no indexed file path, so no file was searched. ` +
        `The index holds this artifact's Java source paths only. ${otherLibrary}`
    ]
  ];
  for (const [scope, expected] of cases) {
    const { envelope } = await search({ target, query: "extract", intent: "text", ...scope });
    assert.equal(unmatchedScopeMessage(envelope), expected, JSON.stringify(scope));
  }
});

/** Runs `body` with the regex budget of each new search call lowered to REGEX_TEST_BUDGET_MS. */
async function withTestRegexBudget<T>(body: () => Promise<T>): Promise<T> {
  const saved = regexBudgetDefaults.totalMs;
  regexBudgetDefaults.totalMs = REGEX_TEST_BUDGET_MS;
  try {
    return await body();
  } finally {
    regexBudgetDefaults.totalMs = saved;
  }
}

function assertRegexBudgetError(reply: { envelope: Envelope; isError: boolean }, elapsedMs: number, label: string): void {
  const { envelope, isError } = reply;
  assert.equal(isError, true, `${label}: ${JSON.stringify(envelope)}`);
  assert.equal(envelope.error?.code, "ERR_INVALID_INPUT", label);
  assert.equal(envelope.error?.context?.reason, "regex-budget-exceeded", label);
  assert.equal(envelope.error?.context?.budgetMs, REGEX_TEST_BUDGET_MS, label);
  assert.deepEqual(envelope.error?.fieldErrors?.map((entry) => entry.path), ["query"], label);
  assert.match(envelope.error?.detail ?? "", /regular expression/i, label);
  const hint = envelope.error?.hints?.join(" ") ?? "";
  assert.match(hint, /\(\\w\+\\s\*\)\+/, `${label}: the hint names a nested quantifier`);
  assert.match(hint, /packagePrefix/, `${label}: the hint offers packagePrefix`);
  assert.match(hint, /fileGlob/, `${label}: the hint offers fileGlob`);
  assert.ok(elapsedMs < REGEX_TEST_BUDGET_MS + REGEX_BUDGET_SLACK_MS, `${label}: stopped after ${elapsedMs.toFixed(0)} ms`);
}

for (const { label, artifact, intent } of [
  { label: "symbol names", artifact: REGEX_BUDGET_ARTIFACT, intent: "symbol" },
  { label: "file paths", artifact: REGEX_BUDGET_ARTIFACT, intent: "path" },
  { label: "file text", artifact: REGEX_BUDGET_ARTIFACT, intent: "text" },
  { label: "the matching lines of a returned text hit", artifact: REGEX_BUDGET_LINES_ARTIFACT, intent: "text" }
]) {
  test(`source-search fails a regex that exceeds its time budget on ${label} with ERR_INVALID_INPUT`, async () => {
    await withTestRegexBudget(async () => {
      const startedAt = performance.now();
      const reply = await search({ target: artifactTarget(artifact.artifactId), query: CATASTROPHIC_REGEX, intent, match: "regex" });
      assertRegexBudgetError(reply, performance.now() - startedAt, label);
    });
  });
}

test("a search after one that exhausted its regex budget starts with a fresh budget", async () => {
  await withTestRegexBudget(async () => {
    const target = artifactTarget(REGEX_BUDGET_ARTIFACT.artifactId);
    const failed = await search({ target, query: CATASTROPHIC_REGEX, intent: "text", match: "regex" });
    assert.equal(failed.envelope.error?.context?.reason, "regex-budget-exceeded");
    const ordinary = await search({ target, query: "^Slo\\w$", match: "regex" });
    assert.equal(ordinary.envelope.error, undefined, JSON.stringify(ordinary.envelope));
    assert.deepEqual(ordinary.envelope.result!.hits!.map((hit) => hit.symbol?.symbolName), ["Slow"]);
  });
});

/**
 * Sixteen `**\/` before a file name: `Match.java` at the root matches at once,
 * and every path of ten directories that does not end in that name makes the
 * compiled glob backtrack for about a tenth of a second. The root file sorts
 * first, so the scope probe passes and the search's own path tests run out of
 * the budget.
 */
const BACKTRACKING_GLOB = `${"**/".repeat(16)}Match.java`;
const GLOB_BUDGET_ARTIFACT: ArtifactSeed = {
  artifactId: "search-glob-budget",
  origin: "local-jar",
  requestedMapping: "mojang",
  mappingApplied: "mojang",
  qualityFlags: [],
  files: ["Match.java", ...Array.from({ length: 12 }, (_, index) => `${"s/".repeat(10)}Slow${index}.java`)].map((filePath) => ({
    filePath,
    content: `class ${filePath.slice(filePath.lastIndexOf("/") + 1, -".java".length)} {\n  int globneedle;\n}\n`
  })),
  symbols: []
};

test("source-search fails a fileGlob that exceeds its time budget with ERR_INVALID_INPUT naming fileGlob", async () => {
  const { sourceService } = await import("../../src/index.ts");
  seedIndexedArtifact(sourceService, GLOB_BUDGET_ARTIFACT);
  const target = artifactTarget(GLOB_BUDGET_ARTIFACT.artifactId);
  // Positive control: a two-wildcard glob selects the root file.
  const control = await search({ target, query: "globneedle", intent: "text", fileGlob: "**/**/Match.java" });
  assert.deepEqual(control.envelope.result!.hits!.map((hit) => hit.filePath), ["Match.java"]);

  await withTestRegexBudget(async () => {
    const startedAt = performance.now();
    const { envelope, isError } = await search({ target, query: "globneedle", intent: "text", fileGlob: BACKTRACKING_GLOB });
    const elapsedMs = performance.now() - startedAt;
    assert.equal(isError, true, JSON.stringify(envelope));
    assert.equal(envelope.error?.code, "ERR_INVALID_INPUT");
    assert.equal(envelope.error?.context?.reason, "file-glob-budget-exceeded");
    assert.equal(envelope.error?.context?.budgetMs, REGEX_TEST_BUDGET_MS);
    assert.deepEqual(envelope.error?.fieldErrors?.map((entry) => entry.path), ["fileGlob"]);
    const hint = envelope.error?.hints?.join(" ") ?? "";
    assert.match(hint, /fewer wildcards/);
    assert.match(hint, /brace alternatives/);
    assert.ok(elapsedMs < REGEX_TEST_BUDGET_MS + REGEX_BUDGET_SLACK_MS, `stopped after ${elapsedMs.toFixed(0)} ms`);
  });
});

test("the regex call offered for a pipe query inside a group repeats the query as written", async () => {
  const target = artifactTarget(MOJANG_ARTIFACT.artifactId);
  const query = "get(Count|MaxStackSize)\\(";
  const { envelope } = await search({ target, query, intent: "text", match: "contains" });
  assert.equal(envelope.result!.status, "not_found");
  assert.ok(envelope.meta.warnings?.some((entry) => entry.code === "query-pipe-literal"), JSON.stringify(envelope.meta.warnings));
  assert.deepEqual(envelope.meta.nextActions, [
    {
      tool: "source-search",
      params: {
        target: { kind: "artifact", artifactId: MOJANG_ARTIFACT.artifactId },
        query,
        intent: "text",
        match: "regex",
        queryMode: "auto",
        limit: 20,
        detail: "standard"
      },
      reason: 'Only match "regex" reads "|" as alternatives; this call searches the query as written as a regular expression.'
    }
  ]);

  // The offered call reads the group as alternatives, which the literal search could not.
  const retry = await search(envelope.meta.nextActions![0]!.params);
  assert.equal(retry.envelope.result!.status, "ok");
  assert.deepEqual(
    retry.envelope.result!.hits!.map((hit) => hit.filePath).sort(),
    ["net/minecraft/world/item/Item.java", "net/minecraft/world/item/ItemStack.java"]
  );
});

test("a pipe query whose | is outside a group, or that is no regular expression, keeps the escaped regex call", async () => {
  const target = artifactTarget(MOJANG_ARTIFACT.artifactId);
  const cases: Array<[string, string]> = [
    // No group at all.
    ["nosuch.part|other.part", "nosuch\\.part|other\\.part"],
    // A parenthesis inside a character class opens no group.
    ["[(]|nosuchtoken", "\\[\\(\\]|nosuchtoken"],
    // An escaped parenthesis opens no group.
    ["\\(nosuch|other\\)", "\\\\\\(nosuch|other\\\\\\)"],
    // The | sits inside a group, but the query does not compile as a regular expression.
    ["(nosuch|other", "\\(nosuch|other"],
    // A group that closes before the |.
    ["(nosuch)|other", "\\(nosuch\\)|other"]
  ];
  for (const [query, expected] of cases) {
    const { envelope } = await search({ target, query, intent: "text", match: "contains" });
    assert.equal(envelope.result!.status, "not_found", query);
    const [action] = envelope.meta.nextActions ?? [];
    assert.equal(action?.params.match, "regex", `${query}: ${JSON.stringify(envelope.meta.nextActions)}`);
    assert.equal(action?.params.query, expected, query);
    assert.match(action?.reason ?? "", /searches each part as written/, query);
  }
});

test("a grouped pipe query keeps the existing exclusions from the regex call", async () => {
  const target = artifactTarget(MOJANG_ARTIFACT.artifactId);
  // A qualified symbol alternative cannot keep its package in a combined expression.
  const qualified = await search({ target, query: "(net.minecraft.world.item.Missing|Other)", match: "exact", mapping: "mojang" });
  assert.equal(qualified.envelope.result!.status, "not_found");
  assert.equal(qualified.envelope.meta.nextActions, undefined, JSON.stringify(qualified.envelope.meta.nextActions));
  // A shell's own index holds none of its bundled classes.
  const shell = await search({ target: artifactTarget(SHELL_ARTIFACT.artifactId), query: "(Level|Missing)", intent: "text", match: "contains" });
  assert.equal(shell.envelope.result!.status, "unavailable");
  assert.equal(shell.envelope.meta.nextActions, undefined, JSON.stringify(shell.envelope.meta.nextActions));
  // A scope that matches no indexed path searches no file.
  const unmatched = await search({ target, query: "(getCount|nosuchtoken)", intent: "text", match: "contains", fileGlob: "nosuch/**" });
  assert.equal(unmatched.envelope.meta.nextActions, undefined, JSON.stringify(unmatched.envelope.meta.nextActions));
  // A grouped query past the length limit gets no regex call.
  const tooLong = await search({ target, query: `(${"a".repeat(100)}|${"b".repeat(100)})`, intent: "text", match: "contains" });
  assert.equal(tooLong.envelope.meta.nextActions, undefined, JSON.stringify(tooLong.envelope.meta.nextActions));
  // Positive control: the same grouped query without the exclusions gets the regex call as written.
  const plain = await search({ target, query: "(Level|Missing)", intent: "text", match: "contains" });
  assert.equal(plain.envelope.meta.nextActions?.[0]?.params.query, "(Level|Missing)");
});
