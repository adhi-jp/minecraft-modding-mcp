import { parseMethodDescriptor } from "../minecraft-explorer-service.js";
import type { ParsedMixin } from "../mixin-parser.js";
import type { InjectorCheck } from "./types.js";
import type { InjectorSelection } from "./annotation-validators.js";
import { qualifiedMixinTarget, qualifiedTargetName } from "./imports.js";

function simple(type: string): string {
  return type.split(/[.$]/).at(-1)!;
}

function matches(written: string, actual: string, imports: ReadonlyMap<string, string>): boolean | undefined {
  const base = written.replace(/\[\]/g, "");
  const [first, ...nested] = base.split(/[.$]/);
  const imported = qualifiedTargetName(base, imports);
  const binary = actual.replaceAll("$", ".");
  if (!imported && !nested.length) return simple(actual) === written;
  const qualified = (imported ?? base).replaceAll("$", ".") + written.slice(base.length);
  if (binary === qualified || (!imported && /^[A-Z]/.test(first) && binary.endsWith("." + qualified))) return true;
  // Java permits a subclass to qualify a member type declared by its superclass.
  if (nested.length && actual.includes("$") && simple(actual) === simple(written)) return;
  return false;
}

function compareArguments(given: string[], expected: string[], imports: ReadonlyMap<string, string>): InjectorCheck {
  if (!given.length) return "ok";
  let start = 0;
  let uncertain = false;
  while (start < given.length && start < expected.length) {
    const match = matches(given[start], expected[start], imports);
    if (match === false) break;
    if (match === undefined) uncertain = true;
    start++;
  }
  if (start === given.length && start === expected.length) return uncertain ? "unchecked" : "ok";
  let a = given.length;
  let b = expected.length;
  while (a > start && b > start && matches(given[a - 1], expected[b - 1], imports) !== false) { a--; b--; }
  const details: string[] = [];
  for (let i = start; i < Math.min(a, b); i++) {
    if (matches(given[i], expected[i], imports) === false) {
      details.push(`a different type at parameter ${i + 1} (got ${given[i]}, expected ${expected[i]})`);
    }
  }
  if (a > b) details.push(`extra parameters (${given.slice(b, a).join(", ")})`);
  if (b > a) details.push(`missing parameters (${expected.slice(a, b).map(simple).join(", ")})`);
  return { message: details.join(", ") };
}

/** Captured locals after the callback never enter the argument comparison. */
export function checkHandler(
  { injector, methods, targets }: InjectorSelection,
  parsed: ParsedMixin
): InjectorCheck {
  const { imports, ambiguousImports } = parsed;
  const { parameters: given, callback } = injector;
  if (!given || !callback || !methods) return "unchecked";
  if (given.some(type => ambiguousImports?.has(type.replace(/\[\]/g, "")))) return "unchecked";
  if (methods.some(member => targets.some(t => t.uncertainDescriptors?.has(member)))) return "unchecked";
  if (methods.some(member => member.name === "<init>") && targets.some(t => {
    const name = qualifiedMixinTarget(parsed, t.className) ?? t.className;
    return !!((t.classAccessFlags ?? 0) & 0x4000) || name.includes("$") ||
      /(?:^|\.)[A-Z][\w$]*\./.test(name) || t.constructors.some(m => m.ownerFqn.includes("$"));
  })) return "unchecked";
  const differences = new Set<string>();
  let uncertain = false;
  let argumentMismatch = false;
  for (const member of methods) {
    let signature;
    try {
      signature = parseMethodDescriptor(member.jvmDescriptor);
    } catch {
      return "unchecked";
    }
    const { args, returnType } = signature;
    if (injector.locals && !given.length && args.length) {
      uncertain = true;
      continue;
    }
    const required = returnType === "void" ? "CallbackInfo" : "CallbackInfoReturnable";
    const method = `${member.ownerFqn}.${member.name}`;
    const comparison = compareArguments(given, args, imports);
    if (typeof comparison === "object") {
      argumentMismatch = true;
      differences.add(`${method} takes (${args.map(simple).join(", ")}). The handler has ${comparison.message}`);
    }
    if (callback !== required) {
      differences.add(`${method} returns ${returnType} and requires ${required}. The @Inject handler uses ${callback}`);
      continue;
    }
    if (comparison === "ok") return "ok";
    if (comparison === "unchecked") uncertain = true;
  }
  if (uncertain) return "unchecked";
  const message = [...differences].join(". ") + ".";
  if (!argumentMismatch) return { message };
  return {
    message: `@Inject requests (${given.join(", ")}) before the callback. ${message} ` +
      "Use the target's full parameter list or start with the callback."
  };
}
