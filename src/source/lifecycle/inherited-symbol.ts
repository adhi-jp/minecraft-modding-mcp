import type { GetSignatureOutput, SignatureMember } from "../../minecraft-explorer-service.js";
import { isInheritedMember } from "../../mixin/helpers.js";
import type { SourceService } from "../../source-service.js";

// Share pending and failed reads across all members of the same class and jar.
export type SymbolHierarchyCache = Map<string, Promise<GetSignatureOutput>>;

export function readSymbolHierarchy(
  svc: SourceService,
  cache: SymbolHierarchyCache,
  version: string,
  fqn: string,
  jarPath?: string
): Promise<GetSignatureOutput> {
  const key = jarPath ? `${jarPath}\0${fqn}` : fqn;
  const cached = cache.get(key);
  if (cached) return cached;

  const read = async () => {
    // Remapping and mixin hints use the supplied jar and include synthetic declarations.
    const signature = await svc.explorerService.getSignature({
      fqn, jarPath: jarPath ?? (await svc.versionService.resolveVersionJar(version)).jarPath,
      access: "all", includeInherited: true, includeSynthetic: jarPath !== undefined
    });
    // The explorer returns the owner, its superclass chain, then interfaces.
    // Private declarations on the owner itself still count.
    const visible = (member: SignatureMember) => member.ownerFqn === fqn || isInheritedMember(member, fqn);
    return {
      ...signature,
      methods: signature.methods.filter(visible),
      fields: signature.fields.filter(visible)
    };
  };
  const pending = read();
  cache.set(key, pending);
  return pending;
}
