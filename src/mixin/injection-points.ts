import type { MemberInstruction } from "../class-instructions.js";
import type { SignatureMember } from "../minecraft-explorer-service.js";
import type { ParsedPoint } from "../mixin-parser.js";
import { consumeFieldType, isValidMethodDescriptor } from "../mapping/lookup.js";
import type { InjectorSelection } from "./annotation-validators.js";
import type { InjectorCheck } from "./types.js";

type Target = Partial<MemberInstruction> & Pick<MemberInstruction, "kind"> & { assign?: boolean };
export type InstructionLookup = {
  runtimeName(method: SignatureMember): string;
  read(method: SignatureMember): Promise<MemberInstruction[] | undefined>;
  translate(ref: MemberInstruction, wanted?: Target): Promise<Partial<MemberInstruction>>;
  outOfTime?(): boolean;
};

export function needsPointCheck(point: ParsedPoint): boolean {
  if (point.hasArgs) return true;
  if (point.value === "HEAD" || point.value === "CTOR_HEAD") return false;
  if (point.restricted) return true;
  return point.value !== "RETURN" && point.value !== "TAIL" && !(point.value === "INVOKE" && point.target === undefined);
}

function parseTarget(point: ParsedPoint): Target | undefined {
  if (!point.target) return;
  const field = point.value === "FIELD";
  if (!field && point.value !== "INVOKE" && point.value !== "INVOKE_ASSIGN") return;
  const target = point.target.replace(/\s+/g, "");
  const split = target.indexOf(field ? ":" : "(");
  const head = split < 0 ? target : target.slice(0, split);
  const descriptor = split < 0 ? undefined : target.slice(split + (field ? 1 : 0));
  if (descriptor !== undefined) {
    if (/[^\w$;[()/]/.test(descriptor)) return;
    if (field ? consumeFieldType(descriptor, 0, false) !== descriptor.length : !isValidMethodDescriptor(descriptor)) return;
  }
  const match = /^(?:L([\w$/]+);|([\w$.\/]+)\.)?([\w$]+|<init>)?$/.exec(head);
  if (!match) return;
  const owner = match[1] ?? match[2]?.replaceAll(".", "/");
  const name = match[3];
  if (!owner && !name && !descriptor) return;
  return {
    kind: field ? "field" : "method", owner, name, descriptor,
    opcode: point.opcode ?? undefined, assign: point.value === "INVOKE_ASSIGN"
  };
}

const LOADER_CLASS = /^net\/(?:neoforged|minecraftforge|fabricmc)\//;

export function targetsLoaderClass(point: ParsedPoint): boolean {
  const target = parseTarget(point);
  if (target?.owner && LOADER_CLASS.test(target.owner)) return true;
  for (const match of target?.descriptor?.matchAll(/L([^;]+);/g) ?? []) {
    if (LOADER_CLASS.test(match[1])) return true;
  }
  return false;
}

function shape(descriptor: string): string {
  return descriptor.replace(/L[^;]+;/g, "L;");
}

function sameOperation(ref: MemberInstruction, wanted: Target): boolean {
  return ref.kind === wanted.kind && (wanted.opcode === undefined || wanted.opcode === ref.opcode);
}

async function fits(lookup: InstructionLookup, ref: MemberInstruction, wanted: Target) {
  if (!sameOperation(ref, wanted) || (wanted.descriptor && shape(ref.descriptor) !== shape(wanted.descriptor))) return false;
  const mapped = await lookup.translate(ref, wanted);
  let known = true;
  for (const key of ["owner", "descriptor", "name"] as const) {
    if (wanted[key] === undefined) continue;
    if (mapped[key] === undefined) known = false;
    else if (mapped[key] !== wanted[key]) return false;
  }
  if (!known || (wanted.assign && ref.descriptor.endsWith(")V"))) return;
  return true;
}

async function suggest(
  lookup: InstructionLookup, refs: MemberInstruction[], wanted: Target[]
) {
  const preferred = new Set<string>();
  const fallback = new Set<string>();
  let localOverload = false;
  for (const ref of refs) {
    if (lookup.outOfTime?.()) break;
    const candidates = wanted.filter(target => target.name && sameOperation(ref, target) &&
      !(target.assign && ref.descriptor.endsWith(")V")));
    if (!candidates.length) continue;
    const { name } = await lookup.translate(ref, { kind: ref.kind, name: candidates[0].name });
    if (!name || !candidates.some(target => target.name === name)) continue;
    const { owner, descriptor } = await lookup.translate(ref);
    if (owner && descriptor) {
      localOverload ||= ref.kind === "method" && candidates.some(target =>
        target.name === name && target.owner === owner && target.descriptor && target.descriptor !== descriptor);
      const sameOwner = candidates.some(target => target.name === name && (!target.owner || target.owner === owner));
      const suggestions = sameOwner ? preferred : fallback;
      if (suggestions.size < 5) suggestions.add(`L${owner};${name}${ref.kind === "field" ? ":" : ""}${descriptor}`);
      if (preferred.size === 5) break;
    }
  }
  return { suggestions: [...(preferred.size ? preferred : fallback)], localOverload };
}

async function containingMethods(
  selection: InjectorSelection, lookup: InstructionLookup, wanted: Target[], localOverload: boolean
): Promise<string | undefined> {
  const matches: string[] = [];
  const overloads: string[] = [];
  let overloadCount = 0;
  let count = 0;
  let single: string | undefined;
  scan:
  for (const target of selection.targets) {
    methods:
    for (const other of [...target.methods, ...target.constructors]) {
      if (lookup.outOfTime?.()) break scan;
      if (selection.methods?.includes(other)) continue;
      const runtimeName = lookup.runtimeName(other);
      const lambda = other.isSynthetic && (runtimeName.startsWith("lambda$") || other.name.startsWith("lambda$"));
      const unmapped = target.uncertainNames?.has(other);
      if (!lambda && (unmapped || target.uncertainDescriptors?.has(other))) continue;
      const body = await lookup.read(other);
      if (!body) continue;
      let overload: string | undefined;
      for (const ref of body) {
        for (const point of wanted) {
          if (lookup.outOfTime?.()) break scan;
          if (!(await fits(lookup, ref, point))) {
            if (count || overload || localOverload || point.kind !== "method" ||
              !point.owner || !point.name || !point.descriptor) continue;
            if (!(await fits(lookup, ref, { ...point, descriptor: undefined }))) continue;
            const { owner, descriptor } = await lookup.translate(ref);
            if (owner && descriptor && descriptor !== point.descriptor) {
              const caller = unmapped ? runtimeName : other.name;
              overload = `${other.ownerFqn}.${caller}${other.jvmDescriptor} calls L${owner};${point.name}${descriptor}`;
            }
            continue;
          }
          if (++count > 3) continue methods;
          const instruction = ref.kind === "method" ? "call" : "field access";
          if (lambda) {
            const name = unmapped ? runtimeName : other.name;
            const note = unmapped || name === runtimeName ? " No mapped name is available for this lambda." : "";
            matches.push(`lambda body ${other.ownerFqn}.${name}${note ? " (no mapped name)" : ""}`);
            single = `The ${instruction} has moved into the lambda body ${other.ownerFqn}.${name}.${note} ` +
              `Select it with method = "${name}".`;
          } else {
            matches.push(`${other.ownerFqn}.${other.name}${other.jvmDescriptor}`);
            single = `Method ${other.ownerFqn}.${other.name} contains this ${instruction}. ` +
              `Select it with method = "${other.name}${other.jvmDescriptor}".`;
          }
          continue methods;
        }
      }
      if (overload && ++overloadCount <= 3) overloads.push(overload);
    }
  }
  if (!count && overloadCount) {
    const more = overloadCount > 3 ? ` and ${overloadCount - 3} more` : "";
    return `Other calls use a different descriptor. ${overloads.join(", ")}${more}.`;
  }
  if (count <= 1) return single;
  const more = count > matches.length ? ` and ${count - matches.length} more` : "";
  return `A matching instruction occurs in ${matches.join(", ")}${more}. Check which method to select.`;
}

type PointCheck = InjectorCheck | { message: string; handlerMismatch: true; suggestions?: never };

export async function checkPoints(
  selection: InjectorSelection,
  lookup: InstructionLookup,
  handlers?: ReadonlyMap<SignatureMember, InjectorCheck>
): Promise<PointCheck> {
  const { injector, methods } = selection;
  const points = injector.points.filter(needsPointCheck);
  if (!methods || injector.optionalPoint) return "unchecked";
  const wanted: Target[] = [];
  for (const point of points) {
    if (point.hasArgs || point.remapDisabled || point.opcode === null) return "unchecked";
    const target = parseTarget(point);
    if (!target) return "unchecked";
    wanted.push(target);
  }
  const bodies: { refs: MemberInstruction[]; handler: InjectorCheck }[] = [];
  let matched = points.length < injector.points.length;
  let jointMatch = matched;
  let jointUncertain = false;
  for (const method of methods) {
    if (lookup.outOfTime?.()) return "unchecked";
    const body = await lookup.read(method);
    if (!body) return "unchecked";
    bodies.push({ refs: body, handler: handlers?.get(method) ?? "ok" });
  }
  for (const [i, target] of wanted.entries()) {
    let found = false;
    let uncertain = false;
    bodiesForPoint:
    for (const { refs, handler } of bodies) {
      for (const ref of refs) {
        if (lookup.outOfTime?.()) return "unchecked";
        const match = await fits(lookup, ref, target);
        if (match) {
          found = true;
          jointMatch ||= handler === "ok";
          jointUncertain ||= handler === "unchecked";
          if (jointMatch || points[i].restricted) break bodiesForPoint;
          break;
        }
        if (match === undefined) {
          uncertain = true;
          jointUncertain ||= typeof handler === "string";
        }
      }
    }
    if (found) {
      matched = true;
      if (points[i].restricted) return "unchecked";
    } else if (uncertain) {
      return "unchecked";
    }
  }
  if (matched) {
    if (jointMatch) return "ok";
    if (jointUncertain || !injector.requiresInjection) return "unchecked";
    return {
      handlerMismatch: true,
      message: "No selected method that accepts this @Inject handler contains the requested injection point."
    };
  }

  const { suggestions, localOverload } = lookup.outOfTime?.()
    ? { suggestions: [], localOverload: false }
    : await suggest(lookup, bodies.flatMap(body => body.refs), wanted);
  const elsewhere = lookup.outOfTime?.()
    ? undefined
    : await containingMethods(selection, lookup, wanted, localOverload);
  const requested = points.map(point => `${point.value} "${point.target}"` +
    (point.opcode === undefined ? "" : ` with opcode ${point.opcode}`)).join(" or ");
  const selected = methods.map(m => m.ownerFqn + "." + m.name + m.jvmDescriptor).join(", ");
  const hint = elsewhere ?? (suggestions.length
    ? `Check ${suggestions.slice(0, 3).join(", ")}.`
    : "Check the current method body and update the selector or @At target.");
  return {
    message: `@${injector.annotation} requests ${requested}. No matching instruction in ${selected}. ${hint}`,
    ...(suggestions.length ? { suggestions } : {})
  };
}
