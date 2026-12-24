import type { ParsedMixin } from "../mixin-parser.js";
import { isQualifiedNonVanillaClassName } from "../source/class-source.js";

function binaryName(name: string): string {
  if (!name.startsWith("net.minecraft.") && !name.startsWith("com.mojang.")) return name;
  return nestedBinaryName(name);
}

export function nestedBinaryName(name: string): string {
  const outer = name.search(/(?:^|\.)[A-Z]/);
  if (outer < 0) return name;
  const start = name[outer] === "." ? outer + 1 : outer;
  return name.slice(0, start) + name.slice(start).replaceAll(".", "$");
}

export function qualifiedTargetName(written: string, imports: ReadonlyMap<string, string> | undefined): string | undefined {
  const imported = imports?.get(written);
  if (imported) return binaryName(imported);
  const [first, ...rest] = written.split(/[.$]/);
  if (!rest.length) return;
  const outer = imports?.get(first);
  if (outer) return isOutsideMinecraftNamespace(outer) ? outer + written.slice(first.length)
    : `${binaryName(outer)}$${rest.join("$")}`;
  return written.includes(".") && !/^[A-Z]/.test(first) ? binaryName(written) : undefined;
}

function isStringTarget(parsed: ParsedMixin, written: string): boolean {
  return !!parsed.stringTargets?.size && parsed.targets.some(t => t.className === written && parsed.stringTargets!.has(t));
}

export function qualifiedMixinTarget(parsed: ParsedMixin, written: string): string | undefined {
  if (isStringTarget(parsed, written)) {
    return /[./]/.test(written) ? written.replaceAll("/", ".") : undefined;
  }
  return qualifiedTargetName(written, parsed.imports);
}

export function isOutsideMinecraftNamespace(qualified: string | undefined): boolean {
  return qualified !== undefined && isQualifiedNonVanillaClassName(qualified);
}

export function mayBeExternalImport(parsed: ParsedMixin, written: string): boolean {
  return !isStringTarget(parsed, written) && qualifiedTargetName(written, parsed.imports) === undefined &&
    !!parsed.onDemandImports?.some(prefix =>
      !/^(?:java|javax|org\.spongepowered\.asm|com\.llamalad7\.mixinextras)(?:\.|$)/.test(prefix) &&
      isOutsideMinecraftNamespace(`${prefix}.${written}`));
}

/** Resolve only types the mixin actually uses, after selecting the config's nested mixin. */
export async function resolveImport(
  parsed: ParsedMixin, written: string, exists: (name: string) => Promise<boolean>
): Promise<void> {
  if (qualifiedTargetName(written, parsed.imports) || parsed.ambiguousImports?.has(written)) return;
  const suffix = written.replaceAll(".", "$");
  if (parsed.packageName) {
    const local = `${parsed.packageName}.${suffix}`;
    if (await exists(local)) {
      parsed.imports.set(written, local);
      return;
    }
  }
  const candidates = new Set<string>();
  for (const prefix of parsed.onDemandImports ?? []) {
    // A type-import-on-demand can name either a package or an enclosing class.
    candidates.add(`${prefix}.${suffix}`);
    candidates.add(`${binaryName(prefix)}$${suffix}`);
  }
  const matches: string[] = [];
  for (const candidate of candidates) {
    if (await exists(candidate)) matches.push(candidate);
  }
  if (matches.length === 1) parsed.imports.set(written, matches[0]);
  if (matches.length > 1) (parsed.ambiguousImports ??= new Map()).set(written, matches);
}
