import { loadConfig } from "./config.js";
import { ERROR_CODES, createError } from "./errors.js";
import { validateAndNormalizeJarPath } from "./path-resolver.js";
import {
  MinecraftExplorerService,
  type ResponseContext as ExplorerResponseContext,
  type SignatureMember
} from "./minecraft-explorer-service.js";
import {
  type MixinValidationResult,
  type MixinValidationProvenance,
  type MappingHealthReport,
  type AccessWidenerValidationResult,
  type AccessTransformerValidationResult,
  type MixinStageBudgets
} from "./mixin-validator.js";
import {
  MappingService,
  type ClassApiMatrixInput as MappingClassApiMatrixInput,
  type ClassApiMatrixOutput as MappingClassApiMatrixOutput,
  type ClassApiMatrixRow,
  type FindMappingInput as MappingFindMappingInput,
  type FindMappingOutput as MappingFindMappingOutput,
  type ResolveMethodMappingExactInput as MappingResolveMethodMappingExactInput,
  type ResolveMethodMappingExactOutput as MappingResolveMethodMappingExactOutput,
  type SymbolResolutionOutput as MappingSymbolResolutionOutput,
  type SymbolExistenceInput as MappingSymbolExistenceInput,
  type SymbolExistenceOutput as MappingSymbolExistenceOutput
} from "./mapping-service.js";
import { openDatabase } from "./storage/db.js";
import { ArtifactsRepo } from "./storage/artifacts-repo.js";
import { FilesRepo } from "./storage/files-repo.js";
import { IndexMetaRepo } from "./storage/index-meta-repo.js";
import { SymbolsRepo } from "./storage/symbols-repo.js";
import { RuntimeMetrics, type RuntimeMetricSnapshot } from "./observability.js";
import { SourceServiceState } from "./source/state.js";
import * as cacheMetrics from "./source/cache-metrics.js";
import * as indexer from "./source/indexer.js";
import * as search from "./source/search.js";
import * as lifecycle from "./source/lifecycle.js";
import * as workspaceTarget from "./source/workspace-target.js";
import * as accessValidate from "./source/access-validate.js";
import * as validateMixinModule from "./source/validate-mixin.js";
import * as artifactResolver from "./source/artifact-resolver.js";
import * as classSource from "./source/class-source.js";
import type { MemberProjection, ProjectedMembersBlock } from "./source/class-source/members-builder.js";
import * as symbolResolver from "./source/symbol-resolver.js";
import * as fileAccess from "./source/file-access.js";
import { type StageEmitter } from "./stage-emitter.js";
import {
  WorkspaceMappingService,
  type WorkspaceCompileMappingOutput
} from "./workspace-mapping-service.js";
import {
  getProcessWorkspaceContextCache,
  type WorkspaceContextCache
} from "./workspace-context-cache.js";
import { OptionalLookup } from "./optional-lookup.js";
import type {
  AccessTransformerNamespace,
  ArtifactProvenance,
  ArtifactRow,
  ArtifactScope,
  Config,
  MappingSourcePriority,
  ResolveArtifactTargetInput,
  ResolvedSourceArtifact,
  RuntimeValidationProvenance,
  SourceMapping
} from "./types.js";
import {
  VersionService,
  isUnobfuscatedVersion,
  type ListVersionsInput,
  type ListVersionsOutput
} from "./version-service.js";
import {
  RegistryService,
  type GetRegistryDataInput,
  type GetRegistryDataOutput
} from "./registry-service.js";
import {
  VersionDiffService,
  type CompareVersionsInput,
  type CompareVersionsOutput
} from "./version-diff-service.js";
import {
  ModDecompileService,
  type DecompileModJarInput,
  type DecompileModJarOutput,
  type GetModClassSourceInput,
  type GetModClassSourceOutput
} from "./mod-decompile-service.js";
import {
  ModSearchService,
  type SearchModSourceInput,
  type SearchModSourceOutput
} from "./mod-search-service.js";

export type ResolveArtifactInput = {
  target: ResolveArtifactTargetInput;
  mapping?: SourceMapping;
  sourcePriority?: MappingSourcePriority;
  allowDecompile?: boolean;
  projectPath?: string;
  gradleUserHome?: string;
  scope?: ArtifactScope;
  preferProjectVersion?: boolean;
  strictVersion?: boolean;
  /** When true, compute the optional `sampleEntries` listing (detail=full / include=samples). */
  includeSampleEntries?: boolean;
};

export type ResolveArtifactOutput = {
  artifactId: string;
  artifactAlias: string;
  origin: "local-jar" | "local-m2" | "remote-repo" | "decompiled";
  isDecompiled: boolean;
  resolvedSourceJarPath?: string;
  adjacentSourceCandidates?: string[];
  binaryJarPath?: string;
  coordinate?: string;
  version?: string;
  requestedMapping: SourceMapping;
  mappingApplied: SourceMapping;
  provenance: ArtifactProvenance;
  qualityFlags: string[];
  repoUrl?: string;
  artifactContents: ArtifactContentsSummary;
  warnings: string[];
  sampleEntries?: string[];
};

export type ProbeMinecraftArtifactInput = {
  target: { kind: "version"; value: string };
  mapping?: SourceMapping;
  sourcePriority?: MappingSourcePriority;
  projectPath?: string;
  gradleUserHome?: string;
  scope?: ArtifactScope;
  preferProjectVersion?: boolean;
};

export type ProbeMinecraftArtifactOutput = {
  artifactId: string;
  mappingApplied: SourceMapping;
  warnings?: string[];
};

export type ArtifactContentsSummary = {
  sourceKind: "source-jar" | "decompiled-binary";
  indexedContentKinds: string[];
  resourcesIncluded: boolean;
  sourceCoverage: "full" | "partial";
};

export type SymbolKind = "class" | "interface" | "enum" | "record" | "method" | "field";
type SearchIntent = "symbol" | "text" | "path";
type SearchMatch = "exact" | "prefix" | "contains" | "regex";

export type SearchScope = {
  packagePrefix?: string;
  fileGlob?: string;
  symbolKind?: SymbolKind;
};

export type SearchResultSymbol = {
  symbolKind: SymbolKind;
  symbolName: string;
  qualifiedName?: string;
  line: number;
};

export type SearchSourceHit = {
  filePath: string;
  score: number;
  matchedIn: "symbol" | "path" | "content";
  reasonCodes: string[];
  symbol?: SearchResultSymbol;
  /** Content hits only: 1-based line of the first match in the file. */
  line?: number;
  /** Content hits only: the matching line with one line before and after it. */
  context?: string;
  /**
   * Content hits only: the innermost declaration whose line range contains `line`, from its
   * own symbol line through the line of its closing brace or terminating semicolon. Absent
   * when no declaration contains the line.
   */
  enclosingSymbol?: {
    symbolKind: SymbolKind;
    symbolName: string;
    startLine: number;
    endLine: number;
  };
};

export type QueryMode = "auto" | "token" | "literal";

export type SearchClassSourceInput = {
  artifactId: string;
  query: string;
  intent?: SearchIntent;
  match?: SearchMatch;
  scope?: SearchScope;
  queryMode?: QueryMode;
  limit?: number;
  cursor?: string;
  queryNamespace?: SourceMapping;
  sourcePriority?: MappingSourcePriority;
  gradleUserHome?: string;
};

export type SearchClassSourceOutput = {
  hits: SearchSourceHit[];
  nextCursor?: string;
  /** True when a provided cursor was malformed or belonged to a different query and was ignored (results restart from page one). */
  cursorIgnored?: boolean;
  mappingApplied: SourceMapping;
  returnedNamespace: SourceMapping;
  artifactContents: ArtifactContentsSummary;
  translatedQuery?: {
    original: string;
    translated: string;
    fromNamespace: SourceMapping;
    toNamespace: SourceMapping;
  };
  warnings?: string[];
};

export type GetArtifactFileInput = {
  artifactId: string;
  filePath: string;
  maxBytes?: number;
};

export type GetArtifactFileOutput = {
  filePath: string;
  content: string;
  contentBytes: number;
  truncated: boolean;
  mappingApplied: SourceMapping;
  returnedNamespace: SourceMapping;
  artifactContents: ArtifactContentsSummary;
  /**
   * Present when the file was served directly from the backing jar instead of
   * the source index (non-indexed assets/ and data/ text files).
   */
  deliveryMode?: "jar-read-through";
  /** Set when content was withheld (e.g. a binary entry); explains why. */
  contentOmittedReason?: string;
};

type GetModClassMembersInput = {
  jarPath: string;
  className: string;
};

export type GetModClassMembersOutput = {
  className: string;
  jarPath: string;
  members: {
    constructors: SignatureMember[];
    fields: SignatureMember[];
    methods: SignatureMember[];
  };
  counts: {
    constructors: number;
    fields: number;
    methods: number;
    total: number;
  };
  /** Members are read from bytecode; no decompiler runs on this path. */
  extractionMethod: "bytecode-only";
  warnings: string[];
};

export type ListArtifactFilesInput = {
  entries?: "source" | "jar";
  artifactId: string;
  prefix?: string;
  limit?: number;
  cursor?: string;
};

export type ListArtifactFilesOutput = {
  jarPrefixMatch?: true;
  items: string[];
  nextCursor?: string;
  mappingApplied: SourceMapping;
  artifactContents: ArtifactContentsSummary;
  warnings: string[];
};

export type FindMappingInput = MappingFindMappingInput;
export type FindMappingOutput = MappingFindMappingOutput;
export type ResolveMethodMappingExactInput = MappingResolveMethodMappingExactInput;
export type ResolveMethodMappingExactOutput = MappingResolveMethodMappingExactOutput;
type GetClassApiMatrixInput = MappingClassApiMatrixInput;
export type GetClassApiMatrixOutput = MappingClassApiMatrixOutput;
export type CheckSymbolExistsInput = MappingSymbolExistenceInput;
export type CheckSymbolExistsOutput = MappingSymbolExistenceOutput;

export type WorkspaceSymbolKind = "class" | "field" | "method";

export type ResolveWorkspaceSymbolInput = {
  projectPath: string;
  version: string;
  kind: WorkspaceSymbolKind;
  name: string;
  owner?: string;
  nameMode?: "fqcn" | "auto";
  descriptor?: string;
  sourceMapping: SourceMapping;
  sourcePriority?: MappingSourcePriority;
  gradleUserHome?: string;
  maxCandidates?: number;
};

export type ResolveWorkspaceSymbolOutput = MappingSymbolResolutionOutput & {
  workspaceDetection: WorkspaceCompileMappingOutput;
};

export type SourceMode = "metadata" | "snippet" | "full";

export type GetClassSourceInput = {
  artifactId?: string;
  target?: ResolveArtifactTargetInput;
  className: string;
  mode?: SourceMode;
  mapping?: SourceMapping;
  sourcePriority?: MappingSourcePriority;
  allowDecompile?: boolean;
  projectPath?: string;
  gradleUserHome?: string;
  scope?: ArtifactScope;
  preferProjectVersion?: boolean;
  strictVersion?: boolean;
  startLine?: number;
  endLine?: number;
  maxLines?: number;
  maxChars?: number;
  outputFile?: string;
};

/** Internal context for source reads and exports; never a public MCP input. */
export type GetClassSourceOptions = {
  includeSourceFilePath?: boolean;
  resolvedDependencySource?: Pick<ResolveArtifactOutput, "artifactId" | "mappingApplied" | "provenance">;
};

export type GetClassSourceOutput = {
  className: string;
  mode: SourceMode;
  sourceText: string;
  /** Final indexed source path, present only when includeSourceFilePath was requested internally. */
  sourceFilePath?: string;
  /** The source lookup used the freshly resolved namespace instead of the stored one. */
  usedResolvedDependencySource?: true;
  totalLines: number;
  /** Source lines returned for snippet/full; absent in metadata mode, whose outline is not a line slice. */
  returnedRange?: {
    start: number;
    end: number;
  };
  truncated: boolean;
  charsTruncated?: boolean;
  /** True when startLine begins past EOF; the returned range is empty (not clamped). */
  outOfRange?: boolean;
  /** First not-yet-returned line when truncated; pass back as startLine to continue. */
  nextStartLine?: number;
  origin: ResolvedSourceArtifact["origin"];
  artifactId: string;
  requestedMapping: SourceMapping;
  mappingApplied: SourceMapping;
  returnedNamespace: SourceMapping;
  provenance: ArtifactProvenance;
  qualityFlags: string[];
  artifactContents: ArtifactContentsSummary;
  /** Replayable get-class-source call that reads from nextStartLine (truncated, non-file output only). */
  suggestedCall?: { tool: string; params: Record<string, unknown> };
  outputFile?: string;
  warnings: string[];
};

export type FindClassInput = {
  className: string;
  artifactId: string;
  limit?: number;
};

export type FindClassMatch = {
  qualifiedName: string;
  filePath: string;
  line: number;
  symbolKind: string;
  /** Set when the match is a type declared INSIDE another type. */
  nested?: boolean;
  /** The enclosing top-level type, present only on a nested match. */
  enclosingClass?: string;
};

export type FindClassOutput = {
  matches: FindClassMatch[];
  total: number;
  warnings: string[];
  /** Recovery route when the index legitimately cannot answer (partial coverage). */
  suggestedCall?: { tool: string; params: Record<string, unknown> };
};

type MemberAccess = "public" | "all";

export type GetClassMembersInput = {
  artifactId?: string;
  target?: ResolveArtifactTargetInput;
  className: string;
  mapping?: SourceMapping;
  sourcePriority?: MappingSourcePriority;
  allowDecompile?: boolean;
  access?: MemberAccess;
  /** Only the catalog member-list reports how many matches access filtered out. */
  countHiddenByAccess?: boolean;
  includeSynthetic?: boolean;
  includeInherited?: boolean;
  includeAnnotations?: boolean;
  memberPattern?: string;
  maxMembers?: number;
  cursor?: string;
  projectPath?: string;
  gradleUserHome?: string;
  scope?: ArtifactScope;
  preferProjectVersion?: boolean;
  strictVersion?: boolean;
  /** When true, keep jvmDescriptor on FIELD members (always kept on methods/constructors). */
  includeDescriptors?: boolean;
  /** Narrow the per-member fields returned: "names" | "signatures" | "full" (default "full"). */
  projection?: MemberProjection;
  /**
   * Who chose the artifact this call runs against — INTERNAL plumbing, absent
   * from the `get-class-members` wire schema. Set it when the caller resolved an
   * artifact on the user's behalf and is now dispatching by the resulting
   * `artifactId`, so a failure is attributed to whoever could actually act on
   * it. Left unset, the artifact's origin is inferred from the call shape
   * instead (see `getClassMembers` in src/source/class-source.ts).
   */
  artifactSelectedBy?: "caller" | "tool";
};

export type DecompiledMember = {
  name: string;
  /** Source line of the declaration. Omitted under a non-"full" projection. */
  line?: number;
  /** Member kind. Omitted under a non-"full" projection (the array conveys it). */
  kind?: "constructor" | "field" | "method";
};

export type DecompiledFallback = {
  constructors: DecompiledMember[];
  fields: DecompiledMember[];
  methods: DecompiledMember[];
  origin: "source-extracted";
};

export type GetClassMembersStatus = "ok" | "members_unavailable" | "partial";

export type GetClassMembersOutput = {
  className: string;
  members: ProjectedMembersBlock;
  counts: {
    hiddenByAccess?: number;
    constructors: number;
    fields: number;
    methods: number;
    total: number;
  };
  truncated: boolean;
  /** Continuation cursor when more members remain; pass back as cursor to fetch the next page. */
  nextCursor?: string;
  /** True when a provided cursor was malformed or belonged to a different query and was ignored. */
  cursorIgnored?: boolean;
  context: ExplorerResponseContext;
  origin: ResolvedSourceArtifact["origin"];
  artifactId: string;
  requestedMapping: SourceMapping;
  mappingApplied: SourceMapping;
  returnedNamespace: SourceMapping;
  provenance: ArtifactProvenance;
  qualityFlags: string[];
  artifactContents: ArtifactContentsSummary;
  decompiledFallback?: DecompiledFallback;
  decompiledMemberCounts?: {
    constructors: number;
    fields: number;
    methods: number;
    total: number;
  };
  status?: GetClassMembersStatus;
  unavailableReason?: string;
  suggestedCall?: { tool: string; params: Record<string, unknown> };
  warnings: string[];
};

export type TraceSymbolLifecycleInput = {
  symbol: string;
  descriptor?: string;
  fromVersion?: string;
  toVersion?: string;
  mapping?: SourceMapping;
  sourcePriority?: MappingSourcePriority;
  gradleUserHome?: string;
  includeSnapshots?: boolean;
  maxVersions?: number;
  includeTimeline?: boolean;
};

export type TraceSymbolLifecycleTimelineEntry = {
  version: string;
  exists: boolean;
  reason?: "class-not-found" | "descriptor-mismatch" | "unresolved";
};

export type TraceSymbolLifecycleOutput = {
  query: {
    className: string;
    methodName: string;
    descriptor?: string;
    mapping: SourceMapping;
  };
  range: {
    fromVersion: string;
    toVersion: string;
    scannedCount: number;
  };
  presence: {
    firstSeen?: string;
    lastSeen?: string;
    missingBetween: string[];
    existsNow: boolean;
  };
  timeline?: TraceSymbolLifecycleTimelineEntry[];
  warnings: string[];
};

export type DiffClassChange = "added" | "removed" | "present_in_both" | "absent_in_both";

type DiffMemberChangedField = "accessFlags" | "isSynthetic" | "javaSignature" | "jvmDescriptor";

export type DiffMember = SignatureMember;

export type DiffMemberChange = {
  key: string;
  changed: DiffMemberChangedField[];
  from?: DiffMember;
  to?: DiffMember;
};

export type DiffClassMemberDelta = {
  added: DiffMember[];
  removed: DiffMember[];
  modified: DiffMemberChange[];
};

export type DiffClassSignaturesInput = {
  className: string;
  fromVersion: string;
  toVersion: string;
  mapping?: SourceMapping;
  sourcePriority?: MappingSourcePriority;
  gradleUserHome?: string;
  includeFullDiff?: boolean;
};

export type DiffClassSignaturesOutput = {
  query: {
    className: string;
    fromVersion: string;
    toVersion: string;
    mapping: SourceMapping;
  };
  range: {
    fromVersion: string;
    toVersion: string;
  };
  classChange: DiffClassChange;
  constructors: DiffClassMemberDelta;
  methods: DiffClassMemberDelta;
  fields: DiffClassMemberDelta;
  summary: {
    constructors: {
      added: number;
      removed: number;
      modified: number;
    };
    methods: {
      added: number;
      removed: number;
      modified: number;
    };
    fields: {
      added: number;
      removed: number;
      modified: number;
    };
    total: {
      added: number;
      removed: number;
      modified: number;
    };
  };
  warnings: string[];
};

export type ValidateMixinInput = {
  input:
    | {
        mode: "inline";
        source: string;
      }
    | {
        mode: "path";
        path: string;
      }
    | {
        mode: "paths";
        paths: string[];
      }
    | {
        mode: "config";
        configPaths: string[];
      }
    | {
        mode: "project";
        path: string;
      };
  sourceRoots?: string[];
  /**
   * Optional when input.mode='project', or preferProjectVersion=true with a
   * projectPath set: the dispatcher detects the Minecraft version from
   * gradle.properties before any version-dependent stage runs.
   */
  version?: string;
  mapping?: SourceMapping;
  sourcePriority?: MappingSourcePriority;
  scope?: ArtifactScope;
  projectPath?: string;
  gradleUserHome?: string;
  preferProjectVersion?: boolean;
  minSeverity?: "error" | "warning" | "all";
  hideUncertain?: boolean;
  explain?: boolean;
  warningMode?: "full" | "aggregated";
  preferProjectMapping?: boolean;
  reportMode?: "compact" | "full" | "summary-first";
  warningCategoryFilter?: ("mapping" | "configuration" | "validation" | "resolution" | "parse")[];
  treatInfoAsWarning?: boolean;
  includeIssues?: boolean;
};

export type ValidateMixinOptions = {
  stageEmitter?: StageEmitter;
  /** Test-only override for stage budgets. Production code uses defaults. */
  __stageBudgets?: Partial<MixinStageBudgets>;
  /** Test-only hooks injected at stage boundaries to simulate slow work. */
  __testHooks?: {
    afterResolve?: () => Promise<void>;
    afterMappingHealth?: () => Promise<void>;
    afterParse?: () => Promise<void>;
    beforeTargetLoop?: () => Promise<void>;
    beforeTargetIter?: (targetIndex: number) => Promise<void>;
  };
};

export type ValidateMixinResultSource = {
  kind: "inline" | "path" | "config";
  label: string;
  path?: string;
  configPath?: string;
};

export type ValidateMixinBatchResult = {
  source: ValidateMixinResultSource;
  result?: MixinValidationResult;
  error?: string;
  /** Stable error code from AppError when the entry failed with a typed error (e.g. ERR_STAGE_BUDGET_PRE_PARSE). */
  errorCode?: string;
  /** AppError details (failedStage, stageBudgetExhausted, budgetMs, elapsedMs, …) preserved across batch aggregation. */
  errorDetails?: Record<string, unknown>;
};

type ValidateMixinBatchIssueSummaryItem = {
  kind: string;
  confidence: string;
  category: string;
  count: number;
  sampleTargets: string[];
};

export type ValidateMixinOutput = {
  mode: ValidateMixinInput["input"]["mode"];
  results: ValidateMixinBatchResult[];
  summary: {
    total: number;
    valid: number;
    partial: number;
    invalid: number;
    processingErrors: number;
    totalValidationErrors: number;
    totalValidationWarnings: number;
  };
  issueSummary?: ValidateMixinBatchIssueSummaryItem[];
  provenance?: MixinValidationProvenance;
  incompleteReasons?: string[];
  toolHealth?: MappingHealthReport;
  confidenceScore?: number;
  warnings: string[];
};


export type ValidateAccessWidenerInput = {
  content: string;
  version: string;
  mapping?: SourceMapping;
  sourcePriority?: MappingSourcePriority;
  projectPath?: string;
  gradleUserHome?: string;
  scope?: ArtifactScope;
  preferProjectVersion?: boolean;
};

export type ValidateAccessWidenerOutput = AccessWidenerValidationResult;

export type ValidateAccessTransformerInput = {
  content: string;
  version: string;
  atNamespace?: AccessTransformerNamespace;
  sourcePriority?: MappingSourcePriority;
  projectPath?: string;
  gradleUserHome?: string;
  scope?: ArtifactScope;
  preferProjectVersion?: boolean;
};

export type ValidateAccessTransformerOutput = AccessTransformerValidationResult;

export class SourceService {
  readonly config: Config;
  readonly db;
  readonly artifactsRepo: ArtifactsRepo;
  readonly filesRepo: FilesRepo;
  readonly indexMetaRepo: IndexMetaRepo;
  readonly symbolsRepo: SymbolsRepo;
  readonly metrics: RuntimeMetrics;
  readonly versionService: VersionService;
  readonly mappingService: MappingService;
  readonly workspaceMappingService: WorkspaceMappingService;
  readonly workspaceContextCache: WorkspaceContextCache;
  /** Asks Mojang which library versions a Minecraft version ships, to add advice to a reply. */
  readonly shippedLibraryLookup: OptionalLookup;
  readonly explorerService: MinecraftExplorerService;
  readonly registryService: RegistryService;
  readonly versionDiffService: VersionDiffService;
  readonly modDecompileService: ModDecompileService;
  readonly modSearchService: ModSearchService;
  readonly state = new SourceServiceState();

  constructor(
    explicitConfig?: Config,
    metrics = new RuntimeMetrics(),
    deps: { workspaceContextCache?: WorkspaceContextCache; shippedLibraryLookup?: OptionalLookup } = {}
  ) {
    this.config = explicitConfig ?? loadConfig();
    this.metrics = metrics;
    this.versionService = new VersionService(this.config);
    this.mappingService = new MappingService(this.config, this.versionService);
    this.workspaceMappingService = new WorkspaceMappingService();
    this.workspaceContextCache = deps.workspaceContextCache ?? getProcessWorkspaceContextCache();
    this.shippedLibraryLookup = deps.shippedLibraryLookup ?? new OptionalLookup(2_000);
    this.explorerService = new MinecraftExplorerService(this.config);
    this.registryService = new RegistryService(this.config, this.versionService);
    this.versionDiffService = new VersionDiffService(this.config, this.versionService, this.registryService);
    this.modDecompileService = new ModDecompileService(this.config);
    this.modSearchService = new ModSearchService(this.modDecompileService);
    const initialized = openDatabase(this.config);
    this.db = initialized.db;
    this.artifactsRepo = new ArtifactsRepo(this.db);
    this.filesRepo = new FilesRepo(this.db);
    this.indexMetaRepo = new IndexMetaRepo(this.db);
    this.symbolsRepo = new SymbolsRepo(this.db);
    this.refreshCacheMetrics();
  }

  async resolveArtifact(input: ResolveArtifactInput, purpose?: "members" | "resource" | "jar-entries"): Promise<ResolveArtifactOutput> {
    return artifactResolver.resolveArtifact(this, input, purpose);
  }

  async probeMinecraftArtifact(input: ProbeMinecraftArtifactInput): Promise<ProbeMinecraftArtifactOutput> {
    return artifactResolver.probeMinecraftArtifact(this, input);
  }

  async synthesizeWorkspaceTarget(
    input: ResolveArtifactInput,
    workspace: import("./types.js").WorkspaceTargetInput
  ): ReturnType<typeof workspaceTarget.synthesizeWorkspaceTarget> {
    return workspaceTarget.synthesizeWorkspaceTarget(this, input, workspace);
  }

  async synthesizeDependencyTarget(
    input: ResolveArtifactInput,
    dep: import("./types.js").DependencyTargetInput
  ): ReturnType<typeof workspaceTarget.synthesizeDependencyTarget> {
    return workspaceTarget.synthesizeDependencyTarget(this, input, dep);
  }

  async loadOrDetectWorkspaceContext(projectPath: string): ReturnType<typeof workspaceTarget.loadOrDetectWorkspaceContext> {
    return workspaceTarget.loadOrDetectWorkspaceContext(this, projectPath);
  }

  async resolveAccessWidenerRuntimeArtifact(input: {
    version: string;
    awNamespace: SourceMapping;
    projectPath?: string;
    gradleUserHome?: string;
    scope?: ArtifactScope;
    preferProjectVersion?: boolean;
  }): Promise<RuntimeValidationProvenance<SourceMapping>> {
    return artifactResolver.resolveAccessWidenerRuntimeArtifact(this, input);
  }

  async resolveAccessTransformerNamespace(input: {
    atNamespace?: AccessTransformerNamespace;
    projectPath?: string;
    onLoaderDetected?: (output: Awaited<ReturnType<SourceService["workspaceMappingService"]["detectProjectLoader"]>>) => void;
  }): Promise<AccessTransformerNamespace> {
    return artifactResolver.resolveAccessTransformerNamespace(this, input);
  }

  async resolveAccessTransformerRuntimeArtifact(input: {
    version: string;
    atNamespace: AccessTransformerNamespace;
    projectPath?: string;
    gradleUserHome?: string;
    scope?: ArtifactScope;
    preferProjectVersion?: boolean;
    loaderDetection?: Awaited<ReturnType<SourceService["workspaceMappingService"]["detectProjectLoader"]>>;
  }): Promise<RuntimeValidationProvenance<AccessTransformerNamespace>> {
    return artifactResolver.resolveAccessTransformerRuntimeArtifact(this, input);
  }

  buildArtifactContentsSummary(input: {
    origin: ResolvedSourceArtifact["origin"];
    sourceJarPath?: string;
    isDecompiled: boolean;
    qualityFlags: string[];
  }): ArtifactContentsSummary {
    return artifactResolver.buildArtifactContentsSummary(this, input);
  }

  /** The `mappingApplied`/`returnedNamespace` a tool response reports for a stored artifact row. */
  reportedArtifactNamespace(artifact: ArtifactRow): SourceMapping {
    return classSource.reportedArtifactNamespace(this, artifact);
  }

  async discoverVersionSourceJar(input: {
    version: string;
    projectPath?: string;
    gradleUserHome?: string;
  }): ReturnType<typeof artifactResolver.discoverVersionSourceJar> {
    return artifactResolver.discoverVersionSourceJar(this, input);
  }

  async discoverAccessWidenerRuntimeCandidates(input: {
    version: string;
    projectPath?: string;
    gradleUserHome?: string;
    requestedScope: ArtifactScope;
  }): ReturnType<typeof artifactResolver.discoverAccessWidenerRuntimeCandidates> {
    return artifactResolver.discoverAccessWidenerRuntimeCandidates(this, input);
  }

  async discoverAccessTransformerRuntimeCandidates(input: {
    version: string;
    projectPath?: string;
    gradleUserHome?: string;
    requestedScope: ArtifactScope;
    atNamespace: AccessTransformerNamespace;
    loader: import("./workspace-mapping-service.js").WorkspaceProjectLoader | "unknown";
    projectMinecraftVersion?: string;
  }): ReturnType<typeof artifactResolver.discoverAccessTransformerRuntimeCandidates> {
    return artifactResolver.discoverAccessTransformerRuntimeCandidates(this, input);
  }

  async buildMappingFallbackSuggestedCall(args: {
    input: ResolveArtifactInput;
    kind: import("./types.js").ArtifactTargetKind;
    value: string;
    scope: ArtifactScope | undefined;
    effectiveMapping: SourceMapping;
  }): ReturnType<typeof artifactResolver.buildMappingFallbackSuggestedCall> {
    return artifactResolver.buildMappingFallbackSuggestedCall(this, args);
  }

  async searchClassSource(input: SearchClassSourceInput): Promise<SearchClassSourceOutput> {
    return search.searchClassSource(this, input);
  }

  async getArtifactFile(input: GetArtifactFileInput): Promise<GetArtifactFileOutput> {
    return fileAccess.getArtifactFile(this, input);
  }

  async listArtifactFiles(input: ListArtifactFilesInput): Promise<ListArtifactFilesOutput> {
    return fileAccess.listArtifactFiles(this, input);
  }

  async listVersions(input: ListVersionsInput = {}): Promise<ListVersionsOutput> {
    return this.versionService.listVersions(input);
  }

  async getRegistryData(input: GetRegistryDataInput): Promise<GetRegistryDataOutput> {
    return this.registryService.getRegistryData(input);
  }

  async compareVersions(input: CompareVersionsInput): Promise<CompareVersionsOutput> {
    return this.versionDiffService.compareVersions(input);
  }

  /**
   * Thin passthrough so entry tools (migration-overview) can diff a version
   * pair's `libraries` without reaching into VersionService directly.
   */
  async getVersionLibraries(version: string): Promise<string[]> {
    return this.versionService.getVersionLibraries(version);
  }

  async decompileModJar(input: DecompileModJarInput): Promise<DecompileModJarOutput> {
    return this.modDecompileService.decompileModJar(input);
  }

  /**
   * Member-level view of a third-party mod jar class, read from bytecode
   * only — no decompiler is involved on this path, so it answers in
   * milliseconds where a decompile-backed lookup costs a full Vineflower run.
   */
  async getModClassMembers(input: GetModClassMembersInput): Promise<GetModClassMembersOutput> {
    const jarPath = validateAndNormalizeJarPath(input.jarPath);
    const className = input.className.trim();
    if (!className) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: "className must be non-empty."
      });
    }
    const signature = await this.explorerService.getSignature({
      fqn: className,
      jarPath,
      access: "all"
    });
    const counts = {
      constructors: signature.constructors.length,
      fields: signature.fields.length,
      methods: signature.methods.length,
      total: signature.constructors.length + signature.fields.length + signature.methods.length
    };
    // No context block: contextForJar derives minecraftVersion/namespace from
    // the jar path, which for an arbitrary mod jar greps the MOD's own
    // version (e.g. geckolib-fabric-26.2.jar -> "26.2") — misleading here.
    return {
      className,
      jarPath,
      members: {
        constructors: signature.constructors,
        fields: signature.fields,
        methods: signature.methods
      },
      counts,
      extractionMethod: "bytecode-only",
      warnings: signature.warnings
    };
  }

  async getModClassSource(input: GetModClassSourceInput): Promise<GetModClassSourceOutput> {
    return this.modDecompileService.getModClassSource(input);
  }

  async searchModSource(input: SearchModSourceInput): Promise<SearchModSourceOutput> {
    return this.modSearchService.searchModSource(input);
  }

  private symbolHierarchyReader(version: string, hierarchy?: lifecycle.SymbolHierarchyCache, includeSynthetic = false) {
    return hierarchy && !isUnobfuscatedVersion(version)
      ? (fqn: string) => lifecycle.readSymbolHierarchy(this, hierarchy, version.trim(), fqn, undefined, includeSynthetic)
      : undefined;
  }

  async findMapping(input: FindMappingInput, hierarchy?: lifecycle.SymbolHierarchyCache): Promise<FindMappingOutput> {
    return this.mappingService.findMapping(input, this.symbolHierarchyReader(input.version, hierarchy, true));
  }

  async resolveMethodMappingExact(
    input: ResolveMethodMappingExactInput,
    hierarchy?: lifecycle.SymbolHierarchyCache
  ): Promise<ResolveMethodMappingExactOutput> {
    return this.mappingService.resolveMethodMappingExact(input, this.symbolHierarchyReader(input.version, hierarchy, true));
  }

  async getClassApiMatrix(
    input: GetClassApiMatrixInput,
    sourceDescriptors?: Map<ClassApiMatrixRow, string>
  ): Promise<GetClassApiMatrixOutput> {
    return this.mappingService.getClassApiMatrix(input, sourceDescriptors);
  }

  async checkSymbolExists(
    input: CheckSymbolExistsInput,
    hierarchy?: lifecycle.SymbolHierarchyCache
  ): Promise<CheckSymbolExistsOutput> {
    const unobfuscated = isUnobfuscatedVersion(input.version);
    const result = await this.mappingService.checkSymbolExists(
      input,
      this.symbolHierarchyReader(input.version, hierarchy)
    );
    // On unobfuscated versions the mapping graph is empty, so the mapping service can
    // only ever report symbols as missing. We then validate against runtime bytecode.
    // A non-empty graph that simply lacks the queried record returns `not_found` for
    // ANY kind — methods, fields, and classes alike — and skipping the runtime check
    // produced false negatives (e.g. a real EntityType.ITEM field reported missing).
    // Every `not_found` is therefore fallback-eligible alongside `mapping_unavailable`;
    // the runtime check itself keeps genuinely-missing symbols `not_found`.
    const fallbackEligible =
      result.status === "mapping_unavailable" || result.status === "not_found";
    if (
      !fallbackEligible ||
      !unobfuscated ||
      (input.sourceMapping !== "mojang" && input.sourceMapping !== "obfuscated")
    ) {
      return result;
    }

    const runtimeFallback = await lifecycle.checkSymbolExistsInUnobfuscatedRuntime(this, input, result, hierarchy);
    return runtimeFallback ?? result;
  }

  async resolveWorkspaceSymbol(
    input: ResolveWorkspaceSymbolInput,
    context?: symbolResolver.WorkspaceSymbolContext
  ): Promise<ResolveWorkspaceSymbolOutput> {
    return symbolResolver.resolveWorkspaceSymbol(this, input, context);
  }

  async traceSymbolLifecycle(input: TraceSymbolLifecycleInput): Promise<TraceSymbolLifecycleOutput> {
    return lifecycle.traceSymbolLifecycle(this, input);
  }

  async diffClassSignatures(input: DiffClassSignaturesInput): Promise<DiffClassSignaturesOutput> {
    return lifecycle.diffClassSignatures(this, input);
  }

  findClass(input: FindClassInput): FindClassOutput {
    return classSource.findClass(this, input);
  }

  async findClassIncludingNested(input: FindClassInput): Promise<FindClassOutput> {
    return classSource.findClassIncludingNested(this, input);
  }

  async getClassSource(input: GetClassSourceInput, options: GetClassSourceOptions = {}): Promise<GetClassSourceOutput> {
    return classSource.getClassSource(this, input, options);
  }

  async getClassMembers(input: GetClassMembersInput): Promise<GetClassMembersOutput> {
    return classSource.getClassMembers(this, input);
  }

  async validateMixin(
    input: ValidateMixinInput,
    options: ValidateMixinOptions = {}
  ): Promise<ValidateMixinOutput> {
    return validateMixinModule.validateMixin(this, input, options);
  }

  async validateMixinSingle(input: validateMixinModule.ValidateMixinSingleInput): Promise<MixinValidationResult> {
    return validateMixinModule.validateMixinSingle(this, input);
  }

  async remapSignatureMembers(
    members: SignatureMember[],
    kind: "field" | "method",
    version: string,
    sourceMapping: SourceMapping,
    targetMapping: SourceMapping,
    sourcePriority: MappingSourcePriority | undefined,
    warnings: string[],
    projectPath?: string,
    gradleUserHome?: string,
    jarPath?: string,
    hierarchy?: lifecycle.SymbolHierarchyCache
  ): ReturnType<typeof lifecycle.remapSignatureMembers> {
    return lifecycle.remapSignatureMembers(
      this, members, kind, version, sourceMapping, targetMapping, sourcePriority, warnings,
      projectPath, gradleUserHome, { minecraftVersion: version, jarPath, hierarchy }
    );
  }

  async validateAccessWidener(input: ValidateAccessWidenerInput): Promise<ValidateAccessWidenerOutput> {
    return accessValidate.validateAccessWidener(this, input);
  }

  async validateAccessTransformer(input: ValidateAccessTransformerInput): Promise<ValidateAccessTransformerOutput> {
    return accessValidate.validateAccessTransformer(this, input);
  }

  recordToolCall(tool: string, durationMs: number): void {
    this.metrics.recordToolCall(tool, durationMs);
  }

  getRuntimeMetrics(): RuntimeMetricSnapshot {
    this.snapshotLruAccounting();
    this.metrics.setMappingResolutionCacheStats(this.mappingService.resolutionCacheStats);
    return this.metrics.snapshot();
  }

  async indexArtifact(input: indexer.IndexArtifactInput): Promise<indexer.IndexArtifactOutput> {
    return indexer.indexArtifact(this, input);
  }

  async resolveClassNameForLookup(input: {
    className: string;
    version?: string;
    sourceMapping: SourceMapping;
    targetMapping: SourceMapping;
    sourcePriority: MappingSourcePriority | undefined;
    gradleUserHome?: string;
    warnings: string[];
    context: string;
  }): Promise<string> {
    return classSource.resolveClassNameForLookup(this, input);
  }

  async resolveBinaryFallbackArtifact(input: {
    binaryJarPath?: string;
    knownDecompiledArtifactId?: string;
    version?: string;
    coordinate?: string;
    requestedMapping: SourceMapping;
    mappingApplied: SourceMapping;
    provenance?: ArtifactProvenance;
    qualityFlags: string[];
    allowDecompile?: boolean;
  }): Promise<ResolvedSourceArtifact | undefined> {
    return artifactResolver.resolveBinaryFallbackArtifact(this, input);
  }

  getArtifact(artifactId: string): ArtifactRow {
    return indexer.getArtifact(this, artifactId);
  }

  async ingestIfNeeded(resolved: ResolvedSourceArtifact, decompileDeclined?: () => Error, deferSourceIndex = false): Promise<void> {
    return indexer.ingestIfNeeded(this, resolved, decompileDeclined, deferSourceIndex);
  }

  private refreshCacheMetrics(): void {
    cacheMetrics.refreshCacheMetrics(this);
  }

  private snapshotLruAccounting(): void {
    cacheMetrics.snapshotLruAccounting(this);
  }
}

/* descriptor utils extracted to src/source/descriptor-utils.ts */
