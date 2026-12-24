import { buildSuggestedCall } from "../build-suggested-call.js";
import { createError, ERROR_CODES, isAppError } from "../errors.js";
import type { GetSignatureOutput, SignatureMember } from "../minecraft-explorer-service.js";
import { suggestSimilar } from "../mixin-validator.js";
import { isInheritedMember } from "../mixin/helpers.js";
import type { SourceService } from "../source-service.js";
import { reportedResolveNamespace } from "../source/artifact-resolver.js";
import type {
  ArtifactProvenance,
  ArtifactScope,
  DependencyResolutionProvenance,
  MappingSourcePriority,
  ResolveArtifactTargetInput,
  SourceMapping,
  WorkspaceResolutionProvenance
} from "../types.js";

export type VerifyMixinTargetInput = {
  owner: string;
  member:
    | { kind: "method"; name: string; descriptor?: string }
    | { kind: "field"; name: string; descriptor?: string };
  mixinMemberName?: string;
  mapping?: SourceMapping;
  autoRemap?: boolean;
  sourcePriority?: MappingSourcePriority;
  projectPath?: string;
  gradleUserHome?: string;
  target?: ResolveArtifactTargetInput;
  scope?: ArtifactScope;
  preferProjectVersion?: boolean;
  strictVersion?: boolean;
};

type VerifyMixinTargetMatch = {
  name: string;
  descriptor: string;
  accessFlags: string[];
  javaSignature?: string;
};

type VerifyMixinTargetCandidate = {
  name: string;
  descriptor: string;
  reason: string;
};

type SuggestedAnnotation = "@Shadow" | "@Accessor" | "@Invoker" | "@Inject-only";

type AccessorAdvice = {
  suggestedAnnotation: SuggestedAnnotation | null;
  reasoning: string;
  exampleSnippet: string;
  candidates?: Array<{
    annotation: "@Shadow" | "@Accessor" | "@Invoker";
    reasoning: string;
    exampleSnippet: string;
  }>;
};

type VerifyMixinTargetOutput = {
  exists: boolean;
  resolvedOwner: { className: string; mapping: SourceMapping };
  matches: VerifyMixinTargetMatch[];
  candidates: VerifyMixinTargetCandidate[];
  accessorAdvice?: AccessorAdvice;
  warnings: string[];
  provenance: {
    artifactId: string;
    mappingNamespace: SourceMapping;
    workspaceResolution?: WorkspaceResolutionProvenance;
    dependencyResolution?: DependencyResolutionProvenance;
  };
};

export type VerifyMixinTargetDeps = {
  resolveArtifact: (input: {
    target: ResolveArtifactTargetInput;
    mapping?: SourceMapping;
    sourcePriority?: MappingSourcePriority;
    projectPath?: string;
    gradleUserHome?: string;
    scope?: ArtifactScope;
    preferProjectVersion?: boolean;
    strictVersion?: boolean;
  }) => Promise<{
    artifactId: string;
    mappingApplied: SourceMapping;
    binaryJarPath?: string;
    version?: string;
    provenance?: ArtifactProvenance;
    warnings?: string[];
  }>;
  getSignature: (input: {
    fqn: string;
    jarPath: string;
    access: "public" | "all";
    includeSynthetic: boolean;
    includeInherited: boolean;
  }) => Promise<Pick<GetSignatureOutput, "classAccessFlags" | "constructors" | "methods" | "fields" | "warnings">>;
  remapSignatureMembers?: SourceService["remapSignatureMembers"];
  /**
   * Optional mapping translator used by autoRemap to convert owner/member names
   * from the request namespace into the artifact namespace. When absent,
   * autoRemap is unavailable and a namespace mismatch surfaces as an error.
   */
  findMapping?: (input: {
    version: string;
    kind: "class" | "field" | "method";
    name: string;
    owner?: string;
    descriptor?: string;
    sourceMapping: SourceMapping;
    targetMapping: SourceMapping;
  }) => Promise<{
    resolved: boolean;
    resolvedSymbol?: { name: string; owner?: string; descriptor?: string };
  }>;
};

type Signature = Awaited<ReturnType<VerifyMixinTargetDeps["getSignature"]>>;
type JarTranslation = {
  signature: Signature;
  declared: SignatureMember[];
  inherited?: SignatureMember;
};

function membersOf(signature: Signature, kind: "method" | "field"): SignatureMember[] {
  return kind === "method" ? [...signature.constructors, ...signature.methods] : signature.fields;
}

const ACCESSOR_NAME_RE = /^(get|set|is)([A-Z]\w*)$/;
const INVOKER_NAME_RE = /^(invoke|call)([A-Z]\w*)$/;
// One leading `<identifier>$`, such as a mod id that keeps the member's name unique.
const MEMBER_NAME_PREFIX_RE = /^[A-Za-z_]\w*\$/;

/** The part of a mixin member name the accessor and invoker conventions apply to. */
function conventionName(mixinMemberName: string): string {
  return mixinMemberName.replace(MEMBER_NAME_PREFIX_RE, "");
}

function decodeAccessFlags(flags: number | undefined, kind: "method" | "field"): string[] {
  const labels: string[] = [];
  if (flags == null) {
    return labels;
  }
  if ((flags & 0x0001) !== 0) labels.push("public");
  if ((flags & 0x0002) !== 0) labels.push("private");
  if ((flags & 0x0004) !== 0) labels.push("protected");
  if ((flags & 0x0008) !== 0) labels.push("static");
  if ((flags & 0x0010) !== 0) labels.push("final");
  if ((flags & 0x0020) !== 0) labels.push("synchronized");
  if ((flags & 0x0040) !== 0) labels.push(kind === "method" ? "bridge" : "volatile");
  if ((flags & 0x0080) !== 0) labels.push(kind === "method" ? "varargs" : "transient");
  if ((flags & 0x0100) !== 0) labels.push("native");
  if ((flags & 0x0400) !== 0) labels.push("abstract");
  if ((flags & 0x0800) !== 0) labels.push("strictfp");
  if (labels.length === 0) {
    labels.push("package-private");
  }
  return labels;
}

function buildExampleSnippet(
  annotation: SuggestedAnnotation,
  member: VerifyMixinTargetInput["member"],
  match: VerifyMixinTargetMatch | undefined,
  mixinMemberName: string | undefined,
  visibility?: "public" | "protected" | "private" | "package-private"
): string {
  const accessFlags = match?.accessFlags ?? [];
  const isFinal = accessFlags.includes("final");
  const isStatic = accessFlags.includes("static");
  const targetName = member.name;
  if (annotation === "@Inject-only") {
    return `// "${targetName}" is already visible to the mixin (target access: ${visibility}); no @Invoker needed — use @Inject to hook it, or @Shadow to call it from mixin code.`;
  }
  if (annotation === "@Shadow") {
    if (member.kind === "field") {
      const finalTag = isFinal ? "@Shadow @Final\n" : "@Shadow\n";
      const modifiers = isStatic ? "private static" : "private";
      return `${finalTag}${modifiers} <type> ${targetName};`;
    }
    const modifiers = isStatic ? "private static" : "private";
    return `@Shadow\n${modifiers} <returnType> ${targetName}(<params>) {\n    throw new AssertionError();\n}`;
  }
  if (annotation === "@Accessor") {
    const accessorName = mixinMemberName ?? `get${targetName.charAt(0).toUpperCase()}${targetName.slice(1)}`;
    const isSetter = mixinMemberName !== undefined && /^set[A-Z]/.test(conventionName(mixinMemberName));
    if (isSetter) {
      return isStatic
        ? `@Accessor("${targetName}")\nstatic void ${accessorName}(<type> value) {\n    throw new AssertionError();\n}`
        : `@Accessor("${targetName}")\nvoid ${accessorName}(<type> value);`;
    }
    return isStatic
      ? `@Accessor("${targetName}")\nstatic <returnType> ${accessorName}() {\n    throw new AssertionError();\n}`
      : `@Accessor("${targetName}")\n<returnType> ${accessorName}();`;
  }
  const invokerName = mixinMemberName ?? `invoke${targetName.charAt(0).toUpperCase()}${targetName.slice(1)}`;
  return isStatic
    ? `@Invoker("${targetName}")\nstatic <returnType> ${invokerName}(<params>) {\n    throw new AssertionError();\n}`
    : `@Invoker("${targetName}")\n<returnType> ${invokerName}(<params>);`;
}

function inferAnnotation(
  member: VerifyMixinTargetInput["member"],
  match: VerifyMixinTargetMatch | undefined,
  mixinMemberName: string | undefined
): AccessorAdvice {
  const visibility = match ? deriveVisibility(match.accessFlags) : "private";
  if (visibility === "public" || visibility === "protected") {
    if (member.kind === "field") {
      // A visible field needs no @Accessor to be read/written from outside the
      // mixin, but mixin code still needs @Shadow to reference the field.
      return {
        suggestedAnnotation: "@Shadow",
        reasoning: `Target field "${member.name}" is ${visibility}; no @Accessor is needed to access it from outside, but the mixin still needs @Shadow to reference it.`,
        exampleSnippet: buildExampleSnippet("@Shadow", member, match, mixinMemberName)
      };
    }
    return {
      suggestedAnnotation: "@Inject-only",
      reasoning: `Target method "${member.name}" is ${visibility}; it is already visible to the mixin, so no @Invoker is needed. Use @Inject to hook it, or @Shadow to call it from mixin code.`,
      exampleSnippet: buildExampleSnippet("@Inject-only", member, match, mixinMemberName, visibility)
    };
  }
  if (mixinMemberName) {
    if (member.kind === "field" && ACCESSOR_NAME_RE.test(conventionName(mixinMemberName))) {
      return {
        suggestedAnnotation: "@Accessor",
        reasoning: `mixin member "${mixinMemberName}" follows the get/set/is convention. @Accessor explicitly names the field "${member.name}".`,
        exampleSnippet: buildExampleSnippet("@Accessor", member, match, mixinMemberName)
      };
    }
    if (member.kind === "method" && INVOKER_NAME_RE.test(conventionName(mixinMemberName))) {
      return {
        suggestedAnnotation: "@Invoker",
        reasoning: `mixin member "${mixinMemberName}" follows the invoke/call convention. @Invoker explicitly names the method "${member.name}".`,
        exampleSnippet: buildExampleSnippet("@Invoker", member, match, mixinMemberName)
      };
    }
    return {
      suggestedAnnotation: "@Shadow",
      reasoning: `Target "${member.name}" is ${visibility}. mixin member "${mixinMemberName}" does not match accessor/invoker prefix conventions; @Shadow is appropriate.`,
      exampleSnippet: buildExampleSnippet("@Shadow", member, match, mixinMemberName)
    };
  }
  if (member.kind === "field") {
    return {
      suggestedAnnotation: "@Shadow",
      reasoning: `Target "${member.name}" is ${visibility}; use @Shadow to access it from the mixin.`,
      exampleSnippet: buildExampleSnippet("@Shadow", member, match, mixinMemberName)
    };
  }
  return {
    suggestedAnnotation: null,
    reasoning: `Target method "${member.name}" is ${visibility} and no mixinMemberName was supplied; cannot decide between @Shadow and @Invoker. Use @Shadow to call the existing method from mixin code, or @Invoker to expose a callable bridge.`,
    exampleSnippet: "// Provide mixinMemberName to receive a concrete @Shadow or @Invoker template.",
    candidates: [
      {
        annotation: "@Shadow",
        reasoning: `Use @Shadow to call the existing ${visibility} method from mixin code.`,
        exampleSnippet: buildExampleSnippet("@Shadow", member, match, mixinMemberName)
      },
      {
        annotation: "@Invoker",
        reasoning: `Use @Invoker when the mixin only needs to invoke the ${visibility} method without redeclaring the body.`,
        exampleSnippet: buildExampleSnippet("@Invoker", member, match, mixinMemberName)
      }
    ]
  };
}

function deriveVisibility(
  accessFlags: string[]
): "public" | "protected" | "private" | "package-private" {
  if (accessFlags.includes("public")) return "public";
  if (accessFlags.includes("protected")) return "protected";
  if (accessFlags.includes("private")) return "private";
  return "package-private";
}

function buildMatch(member: SignatureMember, kind: "method" | "field"): VerifyMixinTargetMatch {
  return {
    name: member.name,
    descriptor: member.jvmDescriptor,
    accessFlags: decodeAccessFlags(member.accessFlags, kind),
    javaSignature: member.javaSignature
  };
}

export class VerifyMixinTargetService {
  constructor(private readonly deps: VerifyMixinTargetDeps) {}

  async execute(input: VerifyMixinTargetInput): Promise<VerifyMixinTargetOutput> {
    if (!input.target) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: "verify-mixin-target requires a target.",
        details: { fieldErrors: [{ path: "target", message: "target is required" }] }
      });
    }
    let owner = input.owner.trim();
    if (!owner) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: "owner must be non-empty."
      });
    }
    let member: VerifyMixinTargetInput["member"] = input.member;
    let memberName = member.name.trim();
    if (!memberName) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: "member.name must be non-empty."
      });
    }
    const resolved = await this.deps.resolveArtifact({
      target: input.target,
      mapping: input.mapping,
      sourcePriority: input.sourcePriority,
      projectPath: input.projectPath,
      gradleUserHome: input.gradleUserHome,
      scope: input.scope,
      preferProjectVersion: input.preferProjectVersion,
      strictVersion: input.strictVersion
    });
    const warnings: string[] = [...(resolved.warnings ?? [])];
    let translation: JarTranslation | undefined;
    if (input.mapping && input.mapping !== resolved.mappingApplied) {
      if (input.autoRemap) {
        const remapped = await this.applyAutoRemap(input, resolved, owner, member, warnings);
        owner = remapped.owner;
        member = remapped.member;
        memberName = member.name;
        translation = remapped.translation;
      } else {
        throw createError({
          code: ERROR_CODES.NAMESPACE_MISMATCH,
          message:
            `verify-mixin-target requires owner and member.name to be in the artifact's namespace `
            + `("${resolved.mappingApplied}"), but the request supplied mapping="${input.mapping}". `
            + `Set autoRemap=true to translate names automatically, supply owner+member in the artifact namespace, `
            + `or omit the mapping argument so the resolver picks the namespace automatically.`,
          details: {
            owner,
            requestedMapping: input.mapping,
            mappingApplied: resolved.mappingApplied,
            artifactId: resolved.artifactId,
            nextAction:
              `Retry with autoRemap=true, or with mapping="${resolved.mappingApplied}" and owner/member already in that namespace, `
              + `or use find-mapping to translate before calling verify-mixin-target.`
          }
        });
      }
    }
    if (!resolved.binaryJarPath) {
      throw createError({
        code: ERROR_CODES.CONTEXT_UNRESOLVED,
        message: `verify-mixin-target requires a binary jar but artifact "${resolved.artifactId}" has none.`,
        details: {
          artifactId: resolved.artifactId,
          owner,
          // `ERR_CONTEXT_UNRESOLVED` classifies as `code_issue` by code, which
          // is right for the sibling case (a caller naming a version no
          // artifact carries) and for a `target: { kind: "jar", ... }` request:
          // there the caller named the exact jar, and having none for its own
          // sources is exactly the input the caller can change. It is wrong
          // only when the artifact was picked by the TOOL from a non-jar target
          // (version/coordinate/workspace/dependency), where whether it ships a
          // binary jar is not something the request can express. Published as
          // caller-fixable in that case it invites an endless retry of an input
          // that was never at fault, so this site overrides the default only
          // then.
          issueOrigin: input.target?.kind === "jar" ? undefined : "tool_issue",
          nextAction:
            `verify-mixin-target reads the target's members from bytecode, so it needs an artifact with a binary jar. `
            + `Re-target with target: { kind: "jar", value: "<path to the jar>" }, or with a version whose artifact carries one `
            + `(resolve-artifact reports binaryJarPath for the target you pass).`
        }
      });
    }
    const lookup = {
      fqn: owner,
      jarPath: resolved.binaryJarPath,
      access: "all",
      includeSynthetic: true
    } as const;
    let signature: Signature;
    try {
      signature = translation?.signature ?? await this.deps.getSignature({ ...lookup, includeInherited: false });
    } catch (error) {
      if (isAppError(error) && error.code === ERROR_CODES.CLASS_NOT_FOUND) {
        throw createError({
          code: ERROR_CODES.CLASS_NOT_FOUND,
          message: error.message,
          details: {
            ...(error.details ?? {}),
            owner,
            artifactId: resolved.artifactId,
            nextAction: `Use find-class to locate the canonical FQCN for "${owner}" before retrying verify-mixin-target.`,
            ...buildSuggestedCall({
              tool: "find-class",
              params: {
                artifactId: resolved.artifactId,
                className: owner.includes(".") ? owner.slice(owner.lastIndexOf(".") + 1) : owner
              }
            })
          }
        });
      }
      throw error;
    }
    warnings.push(...(signature.warnings ?? []));

    const memberPool = membersOf(signature, member.kind);
    const nonSyntheticPool = memberPool.filter((m) => !m.isSynthetic);
    const allMemberNames = nonSyntheticPool.map((m) => m.name);
    const allNameHits = translation?.declared ?? memberPool.filter((m) => m.name === memberName);
    // Synthetic members (lambda bodies, bridges, $VALUES, this$0) answer a lookup
    // only when the name is not also carried by a regular member, so a bridge
    // sharing a name never turns an unambiguous lookup into an ambiguous one.
    const nonSyntheticNameHits = allNameHits.filter((m) => !m.isSynthetic);
    const exactNameHits = nonSyntheticNameHits.length > 0 ? nonSyntheticNameHits : allNameHits;
    let matches: VerifyMixinTargetMatch[];
    let candidates: VerifyMixinTargetCandidate[] = [];
    if (member.descriptor) {
      const descriptorHits = translation?.declared ?? allNameHits.filter((m) => m.jvmDescriptor === member.descriptor);
      if (descriptorHits.length > 0) {
        matches = descriptorHits.map((m) => buildMatch(m, member.kind));
      } else {
        matches = [];
        candidates = exactNameHits.map((m) => ({
          name: m.name,
          descriptor: m.jvmDescriptor,
          reason: `name match, descriptor ${m.jvmDescriptor} differs from requested ${member.descriptor}`
        }));
      }
    } else {
      matches = exactNameHits.map((m) => buildMatch(m, member.kind));
    }

    if (matches.length === 0 && candidates.length === 0) {
      const suggestions = suggestSimilar(memberName, allMemberNames);
      candidates = suggestions.flatMap((suggestion) =>
        nonSyntheticPool
          .filter((m) => m.name === suggestion)
          .map((m) => ({
            name: m.name,
            descriptor: m.jvmDescriptor,
            reason: `name "${m.name}" is similar to requested "${memberName}"`
          }))
      );
    }

    const exists = matches.length > 0;
    if (!exists && memberName !== "<init>" && memberName !== "<clinit>") {
      try {
        let inherited = translation?.inherited;
        if (!inherited) {
          const hierarchy = await this.deps.getSignature({ ...lookup, includeInherited: true });
          const pool = member.kind === "method" ? hierarchy.methods : hierarchy.fields;
          inherited = pool.find((m) =>
            m.name === memberName && (!member.descriptor || m.jvmDescriptor === member.descriptor) &&
            isInheritedMember(m, owner)
          );
        }
        if (inherited) {
          candidates.unshift({
            name: inherited.name,
            descriptor: inherited.jvmDescriptor,
            reason: `Inherited from "${inherited.ownerFqn}". Target "${inherited.ownerFqn}", which declares this ${member.kind}.`
          });
        }
      } catch {
        // The declared signature already establishes the verdict.
      }
    }
    let accessorAdvice: AccessorAdvice | undefined;
    if (matches.length === 1) {
      accessorAdvice = inferAnnotation(member, matches[0]!, input.mixinMemberName);
    }

    const reportedMapping = reportedResolveNamespace(resolved);
    return {
      exists,
      resolvedOwner: { className: owner, mapping: reportedMapping },
      matches,
      candidates,
      ...(accessorAdvice ? { accessorAdvice } : {}),
      warnings,
      provenance: {
        artifactId: resolved.artifactId,
        mappingNamespace: reportedMapping,
        ...(resolved.provenance?.workspaceResolution
          ? { workspaceResolution: resolved.provenance.workspaceResolution }
          : {}),
        ...(resolved.provenance?.dependencyResolution
          ? { dependencyResolution: resolved.provenance.dependencyResolution }
          : {})
      }
    };
  }

  private async translateFromJar(
    input: VerifyMixinTargetInput,
    owner: string,
    jarPath: string,
    version: string,
    mapping: SourceMapping
  ): Promise<JarTranslation | undefined> {
    const remapSignatureMembers = this.deps.remapSignatureMembers!;
    const { member } = input;
    const lookup = { fqn: owner, jarPath, access: "all", includeSynthetic: true } as const;
    const matching = async (pool: SignatureMember[]) => {
      const { members } = await remapSignatureMembers(
        pool, member.kind, version, mapping, input.mapping!, input.sourcePriority, [],
        input.projectPath, input.gradleUserHome, jarPath
      );
      // Remapping preserves order. Keep the runtime members, since distinct runtime
      // names can map to one name and unrelated methods can share a runtime name.
      return pool.filter((_, i) => {
        const named = members[i]!;
        return named.name === member.name && (!member.descriptor || named.jvmDescriptor === member.descriptor);
      });
    };
    const signature = await this.deps.getSignature({ ...lookup, includeInherited: false });
    const declared = await matching(membersOf(signature, member.kind));
    if (declared.length) return { signature, declared };

    const hierarchy = await this.deps.getSignature({ ...lookup, includeInherited: true });
    const pool = membersOf(hierarchy, member.kind).filter(m => isInheritedMember(m, owner));
    const [inherited] = await matching(pool);
    return inherited ? { signature, declared, inherited } : undefined;
  }

  /**
   * Translate owner + member from the request namespace into the artifact
   * namespace via find-mapping, so a caller looking at yarn/intermediary
   * sources can verify against an obfuscated artifact in one call. Throws a
   * namespace-mismatch (or invalid-input) error when translation is impossible.
   */
  private async applyAutoRemap(
    input: VerifyMixinTargetInput,
    resolved: { mappingApplied: SourceMapping; artifactId: string; version?: string; binaryJarPath?: string },
    owner: string,
    member: VerifyMixinTargetInput["member"],
    warnings: string[]
  ): Promise<{ owner: string; member: VerifyMixinTargetInput["member"]; translation?: JarTranslation }> {
    const sourceMapping = input.mapping!;
    const targetMapping = resolved.mappingApplied;
    const mismatchDetails = {
      owner,
      member: member.name,
      requestedMapping: sourceMapping,
      mappingApplied: targetMapping,
      artifactId: resolved.artifactId
    };
    if (!this.deps.findMapping) {
      throw createError({
        code: ERROR_CODES.NAMESPACE_MISMATCH,
        message: `autoRemap is unavailable (no mapping translator configured); supply owner/member in the artifact namespace ("${targetMapping}").`,
        details: mismatchDetails
      });
    }
    const version = resolved.version ?? (input.target?.kind === "version" ? input.target.value : undefined);
    if (!version) {
      throw createError({
        code: ERROR_CODES.INVALID_INPUT,
        message: `autoRemap needs a Minecraft version to translate names; use target.kind="version" or a workspace that resolves one.`,
        details: mismatchDetails
      });
    }

    const classResult = await this.deps.findMapping({
      version,
      kind: "class",
      name: owner,
      sourceMapping,
      targetMapping
    });
    if (!classResult.resolved || !classResult.resolvedSymbol) {
      throw createError({
        code: ERROR_CODES.NAMESPACE_MISMATCH,
        message: `autoRemap could not translate owner "${owner}" from ${sourceMapping} to ${targetMapping}.`,
        details: {
          ...mismatchDetails,
          nextAction: `Confirm "${owner}" exists in ${sourceMapping} for ${version}, or supply owner/member already in ${targetMapping}.`
        }
      });
    }
    const translatedOwner = classResult.resolvedSymbol.name;

    // Look the member up by its source-namespace owner so find-mapping can
    // locate it, then take the translated name/descriptor.
    const memberResult = await this.deps.findMapping({
      version,
      kind: member.kind,
      name: member.name,
      owner,
      descriptor: member.descriptor,
      sourceMapping,
      targetMapping
    });
    let symbol = memberResult.resolved ? memberResult.resolvedSymbol : undefined;
    let translation: JarTranslation | undefined;
    // The lookup can answer with a member of another class: the first declaration
    // of an override, or an unrelated method. Only the target's own jar tells them apart.
    const elsewhere = symbol?.owner !== undefined && symbol.owner !== translatedOwner;
    if ((!symbol || elsewhere) && resolved.binaryJarPath && this.deps.remapSignatureMembers) {
      try {
        translation = await this.translateFromJar(input, translatedOwner, resolved.binaryJarPath, version, targetMapping);
        const hit = translation &&
          (translation.declared.find(m => !m.isSynthetic) ?? translation.declared[0] ?? translation.inherited!);
        symbol = hit && { name: hit.name, descriptor: member.descriptor ? hit.jvmDescriptor : undefined };
      } catch {
        // Without readable members the answer of the mappings stands.
      }
    }
    if (!symbol) {
      throw createError({
        code: ERROR_CODES.NAMESPACE_MISMATCH,
        message: `autoRemap could not translate ${member.kind} "${member.name}" of "${owner}" from ${sourceMapping} to ${targetMapping}.`,
        details: mismatchDetails
      });
    }
    // Use the translated (target-namespace) descriptor only. Never fall back to
    // the request descriptor: it is still in the source namespace and would
    // never match the artifact's jvmDescriptor, turning a real member into a
    // false exists=false. When no descriptor could be translated, match by name.
    const translatedDescriptor = symbol.descriptor;
    if (member.descriptor && !translatedDescriptor) {
      warnings.push(
        `autoRemap could not translate the descriptor for ${member.kind} "${member.name}" into ${targetMapping}; matching by name only.`
      );
    }
    const translatedMember = {
      kind: member.kind, name: symbol.name, ...(translatedDescriptor ? { descriptor: translatedDescriptor } : {})
    };

    warnings.push(
      `autoRemap translated the target from ${sourceMapping} to ${targetMapping} (artifact namespace): `
      + `${owner}#${member.name} -> ${translatedOwner}#${translatedMember.name}.`
    );
    return { owner: translatedOwner, member: translatedMember, translation };
  }
}
