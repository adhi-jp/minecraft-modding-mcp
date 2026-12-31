import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { before } from "node:test";

import { z } from "zod";

import {
  ALIAS_TOOL_INVENTORY,
  ALIAS_BATCH_TOOL_NAMES,
  ALIAS_ENTRY_TOOL_NAMES,
  ALIAS_HEAVY_TOOL_NAMES,
  CATALOG_HEAVY_TOOL_NAMES,
  CATALOG_TOOL_INVENTORY,
  CATALOG_TOOL_NAMES,
  isLongRunningToolCall
} from "../../src/tools/inventory.ts";
import { createError, ERROR_CODES } from "../../src/errors.ts";
import { heavyToolExecutionGate } from "../../src/tool-execution-gate.ts";
import { CATALOG_TOOL_SPECS } from "../../src/tools/catalog.ts";
import { runCatalogTool } from "../../src/tools/runner.ts";
import {
  detailSchema,
  mappingSchema,
  numericInput,
  symbolSchema,
  targetSchema
} from "../../src/tools/schemas.ts";
import type { CatalogServices, CatalogToolSpec } from "../../src/tools/types.ts";
import {
  CATALOG_SIZE_BUDGET,
  lintAnnotations,
  lintCatalogTool,
  lintExamplesAndStatuses,
  lintListedAnnotations,
  lintName,
  lintNumbers,
  lintSchemaShape,
  lintSize,
  lintVocabulary,
  listingSize,
  type ListedTool,
  type WriterOracle
} from "./catalog-lint.ts";
import { startCatalogSession } from "./catalog-session.ts";

const root = mkdtempSync(join(tmpdir(), "catalog-contract-"));
process.env.MCP_CACHE_DIR = join(root, "cache");
process.env.MCP_SQLITE_PATH = join(root, "cache", "source-cache.db");

/**
 * Independent oracle: the catalog tools that write files or mutate the cache,
 * with the effect hints the catalog table assigns them. Every other catalog
 * tool is read-only.
 */
const CATALOG_WRITERS: WriterOracle = new Map([
  ["artifact-index", { destructiveHint: false, idempotentHint: true }],
  ["source-export", { destructiveHint: true, idempotentHint: true }],
  ["mod-remap", { destructiveHint: true }],
  ["cache-manage", { destructiveHint: true }]
]);

const handler = async () => ({ result: { items: [] } });

/** A spec that satisfies every rule; the lint must report nothing for it. */
const conformingSpec: CatalogToolSpec = {
  name: "class-probe",
  title: "Class probe",
  description: "Test-only conforming spec.",
  annotations: { readOnlyHint: true },
  inputSchema: z.strictObject({
    target: targetSchema(["version", "artifact"]),
    symbols: z.array(symbolSchema).min(1).max(50),
    mapping: mappingSchema.optional(),
    limit: numericInput(z.number().int().min(1).max(50)).optional(),
    maxVersions: numericInput(z.number().int()).optional(),
    detail: detailSchema("summary"),
    typedJson: z.record(z.string(), z.unknown()).optional()
  }),
  examples: [
    {
      target: { kind: "version", version: "1.21.10" },
      symbols: [{ kind: "class", className: "net.minecraft.world.entity.Entity" }]
    }
  ],
  statuses: ["ok", "not_found"],
  handler
};

const conformingWriter: CatalogToolSpec = {
  name: "source-probe-export",
  description: "Test-only conforming writer.",
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  inputSchema: z.strictObject({ classes: z.array(z.string().min(1)).min(1).max(50) }),
  examples: [{ classes: ["a.B"] }],
  statuses: ["ok"],
  handler
};

const FIXTURE_WRITERS: WriterOracle = new Map([
  ["source-probe-export", { destructiveHint: true, idempotentHint: true }],
  ["class-probe-wrong-writer", { destructiveHint: true }]
]);

const nonConformingSpecs: CatalogToolSpec[] = [
  {
    name: "class-probe-shape",
    description: "Test-only spec with a combinator, an open object and deep nesting.",
    annotations: { readOnlyHint: true },
    inputSchema: z.strictObject({
      query: z.union([z.string(), z.array(z.string())]),
      selector: z.object({ status: z.string().optional() }).optional(),
      symbols: z.array(z.strictObject({ kind: z.strictObject({ name: z.string() }) })).optional()
    }),
    examples: [{ query: "a" }],
    statuses: ["ok"],
    handler
  },
  {
    name: "class-probe-vocabulary",
    description: "Test-only spec with drifted names.",
    annotations: { readOnlyHint: true },
    inputSchema: z.strictObject({
      sourceMapping: z.string().optional(),
      artifactId: z.string().optional(),
      jarPath: z.string().optional(),
      fancyKnob: z.boolean().optional(),
      target: z.strictObject({ kind: z.enum(["version"]), version: z.string() }).optional(),
      detail: z.enum(["summary", "standard", "full"]).optional()
    }),
    examples: [{}],
    statuses: ["ok"],
    handler
  },
  {
    name: "class-probe-number",
    description: "Test-only spec with a plain number.",
    annotations: { readOnlyHint: true },
    inputSchema: z.strictObject({ limit: z.number().int().optional() }),
    examples: [{}],
    statuses: ["ok"],
    handler
  },
  {
    name: "class-probe-size",
    description: "x".repeat(401),
    annotations: { readOnlyHint: true },
    inputSchema: z.strictObject({ query: z.string().describe("y".repeat(3_000)).optional() }),
    examples: [{}],
    statuses: ["ok"],
    handler
  },
  {
    name: "class-probe-wrong-writer",
    description: "Test-only writer that claims to be read-only.",
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: z.strictObject({}),
    examples: [{}],
    statuses: ["ok"],
    handler
  },
  {
    name: "class-probe-examples",
    description: "Test-only spec with an invalid example and an unknown status.",
    annotations: { readOnlyHint: true },
    inputSchema: z.strictObject({ query: z.string() }),
    examples: [{ query: "a", extra: 1 }],
    statuses: ["ok", "weird" as "ok"],
    handler
  }
];

const FIXTURE_SPECS = [conformingSpec, conformingWriter, ...nonConformingSpecs];

async function listWith(specs: readonly CatalogToolSpec[]): Promise<ListedTool[]> {
  const session = await startCatalogSession(specs);
  try {
    return (await session.listTools()) as ListedTool[];
  } finally {
    await session.close();
  }
}

let productionList: ListedTool[];
let fixtureList: Map<string, ListedTool>;

before(async () => {
  productionList = await listWith(CATALOG_TOOL_SPECS);
  fixtureList = new Map((await listWith(FIXTURE_SPECS)).map((tool) => [tool.name, tool]));
});

function listedFixture(name: string): ListedTool {
  const listed = fixtureList.get(name);
  assert.ok(listed, `fixture ${name} must be listed`);
  return listed;
}

test("the catalog spec names equal the inventory's catalog names", () => {
  assert.deepEqual(
    CATALOG_TOOL_SPECS.map((spec) => spec.name),
    CATALOG_TOOL_INVENTORY.map((entry) => entry.name)
  );
  assert.equal(new Set(CATALOG_TOOL_SPECS.map((spec) => spec.name)).size, CATALOG_TOOL_SPECS.length);
});

test("catalog and replacement names follow the <domain>-<verb> naming rule", () => {
  const planned = new Set([...CATALOG_TOOL_NAMES, ...ALIAS_TOOL_INVENTORY.flatMap((entry) => entry.replacedBy)]);
  assert.ok(planned.size > 0, "the naming rule must see at least one name");
  assert.deepEqual([...planned].flatMap(lintName), []);
});

test("every catalog tool passes the contract lint and the catalog fits its size budget", () => {
  const specByName = new Map(CATALOG_TOOL_SPECS.map((spec) => [spec.name, spec]));
  const listed = productionList.filter((tool) => CATALOG_TOOL_NAMES.has(tool.name));
  assert.deepEqual(
    listed.map((tool) => tool.name).sort(),
    [...CATALOG_TOOL_NAMES].sort(),
    "every catalog tool is listed"
  );
  const findings = listed.flatMap((tool) => lintCatalogTool(specByName.get(tool.name)!, tool, CATALOG_WRITERS));
  assert.deepEqual(findings, []);
  const total = listed.reduce((sum, tool) => sum + listingSize(tool), 0);
  assert.ok(total <= CATALOG_SIZE_BUDGET, `catalog advertisement is ${total} characters (budget ${CATALOG_SIZE_BUDGET})`);
});

test("member-list advertises that the default access includes protected members", () => {
  const listed = productionList.find((tool) => tool.name === "member-list")!;
  const { access } = listed.inputSchema!.properties as Record<string, Record<string, unknown>>;
  assert.equal(access.default, "public");
  assert.match(String(access.description), /public.*includes protected members/i);
});

test("version-compare advertises the scope of the generated registry report", () => {
  const listed = productionList.find((tool) => tool.name === "version-compare")!;
  const { category } = listed.inputSchema!.properties as Record<string, Record<string, unknown>>;
  assert.equal(category.default, "all");
  assert.match(String(category.description),
    /^What to compare; default all\. The registry comparison covers built-in registries.*excludes data pack registries/);
});

test("every catalog tool names its primary result key, and a detail input comes with its projection", () => {
  for (const spec of CATALOG_TOOL_SPECS) {
    assert.equal(typeof spec.primaryKey, "string", `${spec.name} names its primary result key`);
    const listed = productionList.find((tool) => tool.name === spec.name);
    const properties = (listed?.inputSchema?.properties ?? {}) as Record<string, Record<string, unknown>>;
    const detail = properties.detail;
    if (detail === undefined) {
      assert.equal(spec.detailProjection, undefined, `${spec.name} has no detail input, so no projection`);
      continue;
    }
    assert.ok(spec.detailProjection, `${spec.name} declares what each detail level keeps`);
    assert.equal(detail.default, spec.detailProjection.default, `${spec.name} advertises its projection default`);
    for (const reserved of [spec.primaryKey!, "status"]) {
      assert.equal(
        reserved in spec.detailProjection.minimumLevel,
        false,
        `${spec.name}: ${reserved} is kept at every detail level`
      );
    }
  }
});

test("the lint reports nothing for conforming test-only specs, including an open data document", () => {
  assert.deepEqual(lintCatalogTool(conformingSpec, listedFixture(conformingSpec.name), FIXTURE_WRITERS), []);
  assert.deepEqual(lintCatalogTool(conformingWriter, listedFixture(conformingWriter.name), FIXTURE_WRITERS), []);
  const listed = listedFixture(conformingSpec.name);
  const properties = listed.inputSchema?.properties as Record<string, Record<string, unknown>>;
  assert.notEqual(properties.typedJson?.additionalProperties, false, "the data document stays open");
  assert.equal(properties.target?.additionalProperties, false, "the target stays closed");
  assert.equal(properties.detail?.default, "summary", "detail advertises its default");
  assert.deepEqual(properties.maxVersions, { type: "integer" }, "an unbounded integer advertises no bound");
  assert.equal(
    JSON.stringify(listed.inputSchema).includes("9007199254740991"),
    false,
    "neither safe-integer bound (minimum -9007199254740991, maximum 9007199254740991) is advertised"
  );
});

function assertFindings(findings: string[], expected: RegExp[]): void {
  for (const pattern of expected) {
    assert.ok(
      findings.some((finding) => pattern.test(finding)),
      `expected a finding matching ${pattern}; got:\n${findings.join("\n")}`
    );
  }
}

test("the catalog shows how to inspect a binary jar and read a member result", () => {
  const description = (name: string) => productionList.find((tool) => tool.name === name)!.description!;
  const find = description("class-find");
  assert.match(find, /namesOnly.*decompil/i);
  assert.match(find, /omit .*source locations/i);
  assert.match(find, /mod-inspect.*withClasses/);
  const lookup = JSON.parse(/Example: (\{.*\})$/.exec(find)![1]);
  assert.equal(lookup.target.kind, "jar");
  assert.equal(lookup.namesOnly, true);
  assert.ok(CATALOG_TOOL_SPECS.find((spec) => spec.name === "class-find")!.inputSchema.safeParse(lookup).success);
  assert.match(description("member-list"), /members.*constructors.*fields.*methods/);
  assert.match(description("file-read"), /(?:no|omit|without|does not take) .?mapping/i);
  const example = JSON.parse(/Example: (\{.*\})$/.exec(description("artifact-resolve"))![1]);
  assert.ok(example.mapping);
  assert.ok(CATALOG_TOOL_SPECS.find((spec) => spec.name === "artifact-resolve")!.inputSchema.safeParse(example).success);
});

test("the shared target description lists each kind's fields and names the Fabric API artifact only with the dependency kind", () => {
  const withDependency = targetSchema(["version", "jar", "dependency"]).description ?? "";
  assert.match(withDependency, /^version:version,projectPath\?,scope\?; jar:jarPath; dependency:/, "kinds in order, ? marks an optional field");
  assert.match(
    withDependency,
    /dependency:group,name,dependencyVersion\|projectPath \(Fabric API: net\.fabricmc\.fabric-api,fabric-api; /,
    "the dependency kind names the Fabric API umbrella artifact"
  );
  assert.match(
    withDependency,
    /source-search needs one module as name, e\.g\. fabric-lifecycle-events-v1\)/,
    "the dependency kind says that source-search takes one Fabric API module, not the umbrella"
  );
  assert.match(withDependency, /\. No others\.$/, "the description says no other field is taken");
  const withoutDependency = targetSchema(["version", "workspace"], { version: [] }).description ?? "";
  assert.equal(withoutDependency, "version:version; workspace:projectPath,scope? (Minecraft only). No others.");
});

test("the shape lint reports combinators, open control objects and deep nesting", () => {
  const listed = listedFixture("class-probe-shape");
  assertFindings(lintSchemaShape("class-probe-shape", listed.inputSchema), [
    /\$\.query uses anyOf/,
    /\$\.selector is an open object/,
    /\$\.symbols\[\]\.kind nests 3 levels/
  ]);
  assertFindings(lintSchemaShape("raw", { $schema: "x", type: "object", additionalProperties: false, $defs: {} }), [
    /uses \$schema/,
    /uses \$defs/
  ]);
});

test("the vocabulary lint reports drifted names, misplaced locators, a private target and an unadvertised detail default", () => {
  const spec = nonConformingSpecs.find((entry) => entry.name === "class-probe-vocabulary")!;
  assertFindings(lintVocabulary(spec, listedFixture(spec.name).inputSchema), [
    /\$\.sourceMapping is a retired 8\.x spelling/,
    /top-level artifactId/,
    /top-level jarPath outside the mod tools/,
    /\$\.fancyKnob is not in the catalog vocabulary/,
    /target is not the shared target schema/,
    /detail does not advertise its default/
  ]);
});

test("the number lint reports a number input that rejects numeric strings", () => {
  const spec = nonConformingSpecs.find((entry) => entry.name === "class-probe-number")!;
  assertFindings(lintNumbers(spec), [/\$\.limit is a number that rejects numeric strings/]);
  assert.deepEqual(lintNumbers(conformingSpec), []);
});

test("the size lint reports an oversized advertisement and description", () => {
  assertFindings(lintSize(listedFixture("class-probe-size")), [
    /advertisement is \d+ characters \(limit 3000\)/,
    /description is 401 characters \(limit 400\)/
  ]);
});

test("the annotation lint holds writers to the writer oracle", () => {
  const spec = nonConformingSpecs.find((entry) => entry.name === "class-probe-wrong-writer")!;
  assertFindings(lintAnnotations(spec, FIXTURE_WRITERS), [
    /writer must declare readOnlyHint: false/,
    /destructiveHint must be true/
  ]);
  assertFindings(lintAnnotations({ ...conformingSpec, annotations: {} }, FIXTURE_WRITERS), [
    /reading tool must declare readOnlyHint: true/
  ]);
});

test("the listing lint reports annotations that registration dropped or changed", () => {
  const listed = listedFixture(conformingWriter.name);
  assert.deepEqual(listed.annotations, conformingWriter.annotations, "registration advertises the spec's annotations");
  assert.deepEqual(lintListedAnnotations(conformingWriter, listed), []);
  assertFindings(lintListedAnnotations(conformingWriter, { ...listed, annotations: undefined }), [
    /listed annotations undefined differ/
  ]);
  assertFindings(
    lintListedAnnotations(conformingWriter, { ...listed, annotations: { ...listed.annotations, destructiveHint: false } }),
    [/listed annotations .* differ from the spec's/]
  );
});

test("the example and status lint reports an invalid example and an undeclared status", () => {
  const spec = nonConformingSpecs.find((entry) => entry.name === "class-probe-examples")!;
  assertFindings(lintExamplesAndStatuses(spec), [/example 0 does not validate/, /status "weird" is outside/]);
});

test("the naming lint reports names outside the rule", () => {
  assertFindings(lintName("Probe.Read"), [/not a lowercase kebab-case/]);
  assertFindings(lintName("find-class"), [/reuses an 8\.x tool name/, /not a lowercase kebab-case/]);
  assertFindings(lintName(`class-${"a".repeat(40)}`), [/longer than 32 characters/]);
});

test("the alias inventory covers each 8.x tool once with catalog replacements and the 8.x runner flags", () => {
  const names = ALIAS_TOOL_INVENTORY.map((entry) => entry.name);
  assert.equal(new Set(names).size, names.length, "no 8.x name appears twice");
  for (const entry of ALIAS_TOOL_INVENTORY) {
    assert.ok(entry.replacedBy.length > 0, `${entry.name} names a replacement`);
    assert.equal(new Set(entry.replacedBy).size, entry.replacedBy.length, `${entry.name} lists each replacement once`);
    for (const replacement of Object.values(entry.tasks ?? {})) {
      assert.ok(entry.replacedBy.includes(replacement), `${entry.name}: task tool ${replacement} is a replacement`);
    }
  }
  assert.deepEqual(
    ALIAS_TOOL_INVENTORY.filter((entry) => entry.tasks !== undefined).map((entry) => entry.name).sort(),
    ["analyze-mod", "analyze-symbol", "compare-minecraft", "inspect-minecraft", "validate-project"]
  );
  // Oracles: the heavy, entry and batch name sets the 8.x runner keys on, listed
  // independently of the inventory.
  assert.deepEqual([...ALIAS_HEAVY_TOOL_NAMES].sort(), [
    "compare-versions",
    "diff-class-signatures",
    "find-mapping",
    "get-class-api-matrix",
    "get-registry-data",
    "resolve-method-mapping-exact",
    "trace-symbol-lifecycle"
  ]);
  assert.deepEqual([...ALIAS_ENTRY_TOOL_NAMES].sort(), [
    "analyze-mod",
    "analyze-symbol",
    "compare-minecraft",
    "inspect-minecraft",
    "manage-cache",
    "validate-project"
  ]);
  assert.deepEqual([...ALIAS_BATCH_TOOL_NAMES].sort(), [
    "batch-class-members",
    "batch-class-source",
    "batch-mappings",
    "batch-symbol-exists"
  ]);
  assert.deepEqual(
    ALIAS_TOOL_INVENTORY.filter((entry) => isLongRunningToolCall(entry.name, {})).map((entry) => entry.name),
    ["validate-project"],
    "validate-project keeps its deadline, and no other 8.x tool has one"
  );
});

test("the catalog tools behind the shared heavy-tool gate match an independent oracle", () => {
  // Oracle: the catalog tools that run behind the shared heavy-tool gate,
  // listed independently of the inventory.
  assert.deepEqual([...CATALOG_HEAVY_TOOL_NAMES].sort(), [
    "class-diff",
    "registry-read",
    "symbol-trace",
    "version-compare"
  ]);
});

test("the long-running calls match an independent oracle", () => {
  // Oracle: the calls that get the supervisor's deadline and run alone, listed
  // independently of the inventory. They are the project-wide validations:
  // project-validate and validate-project in every form, mixin-validate only
  // with discover: true.
  const cases: Array<[name: string | undefined, args: unknown, longRunning: boolean]> = [
    ["project-validate", { projectPath: "/p" }, true],
    ["project-validate", undefined, true],
    ["validate-project", { task: "mixin" }, true],
    ["mixin-validate", { discover: true, projectPath: "/p" }, true],
    ["mixin-validate", { source: "class FooMixin {}" }, false],
    ["mixin-validate", { paths: ["/p/FooMixin.java"] }, false],
    ["mixin-validate", { configPaths: ["/p/example.mixins.json"] }, false],
    ["mixin-validate", { discover: false, projectPath: "/p" }, false],
    ["mixin-validate", { discover: "true", projectPath: "/p" }, false],
    ["mixin-validate", Object.create({ discover: true }) as unknown, false],
    ["mixin-validate", [true], false],
    ["mixin-validate", undefined, false],
    ["validate-mixin", { input: { mode: "project", path: "/p" } }, false],
    ["version-list", { discover: true }, false],
    [undefined, { discover: true }, false]
  ];
  for (const [name, args, longRunning] of cases) {
    assert.equal(isLongRunningToolCall(name, args), longRunning, `${String(name)} ${JSON.stringify(args)}`);
  }
  assert.deepEqual(
    CATALOG_TOOL_INVENTORY.filter((entry) => isLongRunningToolCall(entry.name, { discover: true })).map((entry) => entry.name).sort(),
    ["mixin-validate", "project-validate"],
    "no other catalog tool is long-running in any form"
  );
});

// ---------------------------------------------------------------------------
// Work-item counts
// ---------------------------------------------------------------------------

const stubArtifact = (input: { target: unknown }) => ({
  artifactId: "artifact-stub",
  origin: "local-jar",
  isDecompiled: false,
  requestedMapping: "obfuscated",
  mappingApplied: "obfuscated",
  version: "1.0.0",
  provenance: { target: input.target, resolvedAt: "", resolvedFrom: { origin: "local-jar" }, transformChain: [] },
  qualityFlags: [],
  artifactContents: { sourceKind: "source-jar", indexedContentKinds: [], resourcesIncluded: false, sourceCoverage: "full" },
  warnings: []
});

const classNotFound = (className: string) =>
  createError({ code: ERROR_CODES.CLASS_NOT_FOUND, message: `Class "${className}" was not found.` });

const classSource = async (input: { className: string }) => {
  if (input.className === "a.Missing") throw classNotFound(input.className);
  return {
    className: input.className,
    mode: "full",
    sourceText: "class Ok {}",
    totalLines: 1,
    returnedRange: { start: 1, end: 1 },
    truncated: false,
    origin: "local-jar",
    artifactId: "artifact-stub",
    requestedMapping: "obfuscated",
    mappingApplied: "obfuscated",
    returnedNamespace: "obfuscated",
    provenance: {},
    qualityFlags: [],
    artifactContents: {},
    warnings: []
  };
};

const symbolLookup = async (input: { name: string; owner?: string }) => ({
  querySymbol: { kind: "class", name: input.name, symbol: input.name },
  mappingContext: { version: "1.21.10", sourceMapping: "obfuscated", targetMapping: "mojang" },
  resolved: input.name === "a.Ok",
  status: input.name === "a.Ok" ? "resolved" : input.name === "a.Missing" ? "not_found" : "mapping_unavailable",
  ...(input.name === "a.Ok" ? { resolvedSymbol: { kind: "class", name: input.name, symbol: input.name } } : {}),
  candidates: [],
  candidateCount: input.name === "a.Ok" ? 1 : 0,
  warnings: []
});

const SYMBOLS = ["a.Ok", "a.Missing", "a.Unmapped"].map((className) => ({ kind: "class", className }));

/**
 * Oracle: the catalog tools that answer work items, each with a request
 * whose items end in more than one status where the stubs allow it
 * (including statuses that carry no error), and the services that produce them.
 */
function workItemCases(): Array<[string, Record<string, unknown>, Record<string, unknown>]> {
  const exportDir = mkdtempSync(join(root, "export-"));
  const project = mkdtempSync(join(root, "project-"));
  mkdirSync(join(project, "src", "main", "resources"), { recursive: true });
  writeFileSync(join(project, "src", "main", "resources", "probe.mixins.json"), "{}");
  const workspaceMappingService = {
    detectProjectMinecraftVersion: async () => undefined,
    detectCompileMapping: async () => ({ resolved: false, evidence: [], warnings: ["no build mapping"] })
  };
  const jar = { kind: "jar", jarPath: "/stub.jar" };
  return [
    ["source-read", { target: jar, classes: ["a.Ok", "a.Missing"], mode: "full" }, { resolveArtifact: stubArtifact, getClassSource: classSource }],
    ["source-export", { target: jar, classes: ["a.Ok", "a.Missing"], outputDir: exportDir }, { resolveArtifact: stubArtifact, getClassSource: classSource }],
    [
      "member-list",
      { target: jar, classes: ["a.Ok", "a.Bare", "a.Missing"] },
      {
        resolveArtifact: stubArtifact,
        findClassIncludingNested: async () => ({ matches: [], total: 0, warnings: [] }),
        getClassMembers: async (input: { className: string }) => {
          if (input.className === "a.Missing") throw classNotFound(input.className);
          return {
            className: input.className,
            artifactId: "artifact-stub",
            mappingApplied: "obfuscated",
            returnedNamespace: "obfuscated",
            status: input.className === "a.Ok" ? "ok" : "members_unavailable",
            members: { constructors: [], fields: [], methods: [] },
            counts: { constructors: 0, fields: 0, methods: 0, total: 0 },
            warnings: []
          };
        }
      }
    ],
    [
      "symbol-check",
      { target: { kind: "version", version: "1.21.10" }, mapping: "obfuscated", symbols: SYMBOLS },
      { checkSymbolExists: symbolLookup }
    ],
    [
      "symbol-map",
      { target: { kind: "version", version: "1.21.10" }, mapping: "obfuscated", toMapping: "mojang", symbols: SYMBOLS },
      { findMapping: symbolLookup }
    ],
    [
      "mixin-validate",
      { paths: ["/m/Uncertain.java", "/m/Broken.java"], version: "1.21.10", mapping: "mojang" },
      {
        workspaceMappingService,
        validateMixin: async () => ({
          mode: "paths",
          results: [
            {
              source: { kind: "path", label: "/m/Uncertain.java", path: "/m/Uncertain.java" },
              result: {
                className: "Uncertain",
                targets: ["a.b.C"],
                valid: true,
                validationStatus: "partial",
                issues: [],
                summary: { injections: 0, shadows: 0, accessors: 0, total: 0, membersValidated: 0, membersSkipped: 0, membersMissing: 0, errors: 0, warnings: 2 },
                warnings: []
              }
            },
            {
              source: { kind: "path", label: "/m/Broken.java", path: "/m/Broken.java" },
              error: "boom",
              errorCode: "ERR_INTERNAL"
            }
          ],
          summary: { total: 2, valid: 1, partial: 1, invalid: 0, processingErrors: 1, totalValidationErrors: 3, totalValidationWarnings: 2 },
          warnings: []
        })
      }
    ],
    ["project-validate", { projectPath: project, discover: ["mixins"] }, { workspaceMappingService }]
  ];
}

/** The block of a reply that holds `items` and `counts`: the result itself or one of its direct children. */
function itemBlock(result: Record<string, any>): { items: Array<{ status: string }>; counts: Record<string, number>; owner: Record<string, any> } | undefined {
  for (const candidate of [result, ...Object.values(result)]) {
    if (candidate !== null && typeof candidate === "object" && Array.isArray(candidate.items) && typeof candidate.counts === "object") {
      return { items: candidate.items, counts: candidate.counts, owner: candidate };
    }
  }
  return undefined;
}

test("every work-item tool counts its items by each status it declares, and the counts add up to total", async () => {
  const cases = workItemCases();
  assert.deepEqual(
    cases.map(([name]) => name).sort(),
    ["member-list", "mixin-validate", "project-validate", "source-export", "source-read", "symbol-check", "symbol-map"]
  );
  for (const [name, request, services] of cases) {
    const spec = CATALOG_TOOL_SPECS.find((entry) => entry.name === name)!;
    const reply = await runCatalogTool(spec, request, {
      heavyGate: heavyToolExecutionGate,
      isHeavy: () => false,
      recordToolCall: () => {},
      sqlitePath: process.env.MCP_SQLITE_PATH!,
      services: services as unknown as CatalogServices,
      config: {} as never
    });
    const envelope = reply.structuredContent as { result?: Record<string, any>; error?: unknown };
    assert.equal(envelope.error, undefined, `${name}: ${JSON.stringify(envelope.error)}`);
    const block = itemBlock(envelope.result!);
    assert.ok(block, `${name} replies with items and counts`);
    const statuses = new Set(block.items.map((item) => item.status));
    // A project without its version and mapping blocks every file it found.
    const expectedStatuses = name === "project-validate" ? 1 : 2;
    assert.ok(statuses.size >= expectedStatuses, `${name}: positive control: the items' statuses (${[...statuses]})`);
    assert.deepEqual(Object.keys(block.counts).sort(), ["total", ...spec.statuses].sort(), `${name}: counts keys`);
    assert.equal(block.counts.total, block.items.length, `${name}: total`);
    for (const status of spec.statuses) {
      assert.equal(block.counts[status], block.items.filter((item) => item.status === status).length, `${name}: ${status}`);
    }
    const sum = spec.statuses.reduce((total, status) => total + block.counts[status]!, 0);
    assert.equal(sum, block.counts.total, `${name}: the status counts add up to total`);
    if (name === "mixin-validate") {
      assert.deepEqual(block.owner.issueCounts, { errors: 3, warnings: 2 }, "the issue totals sit beside counts");
    }
  }
});

test("no example of a tool that takes a version target names a placeholder artifact", () => {
  const checked: string[] = [];
  for (const spec of CATALOG_TOOL_SPECS) {
    const listed = productionList.find((tool) => tool.name === spec.name);
    const target = (listed?.inputSchema?.properties as Record<string, Record<string, any>> | undefined)?.target;
    const kinds: unknown[] = target?.properties?.kind?.enum ?? [];
    if (!kinds.includes("version")) continue;
    checked.push(spec.name);
    const example = /Example: (\{.*\})$/.exec(spec.description)?.[1];
    if (example !== undefined) {
      assert.equal(JSON.parse(example).target?.kind === "artifact", false, `${spec.name}: description example ${example}`);
    }
    for (const entry of spec.examples) {
      assert.notEqual((entry.target as { kind?: string } | undefined)?.kind, "artifact", `${spec.name}: example ${JSON.stringify(entry)}`);
    }
  }
  assert.ok(checked.includes("source-read") && checked.includes("file-list"), `positive control: ${checked.join(", ")}`);
});
