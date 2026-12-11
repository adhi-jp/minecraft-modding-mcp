import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { SignatureMember } from "../../src/minecraft-explorer-service.ts";
import { remapSignatureMembers } from "../../src/source/lifecycle.ts";
import {
  buildTestConfig,
  createVersionServiceStub,
  installGradleUserHomeIsolation,
  withCwd,
  writeLoomTinyCache
} from "../helpers/mapping-service-fixtures.ts";

installGradleUserHomeIsolation();

// When a member lookup is ambiguous, the mapping service can answer with simple-name
// candidates from any class. A member must only ever take a name from a candidate on its
// own (remapped) owner; a same-named member of an unrelated class is not a mapping of it.

const SOURCE_OWNER = "net.minecraft.class_1937";
const TARGET_OWNER = "net.minecraft.world.World";
const UNRELATED_OWNER = "net.minecraft.util.Unrelated";
const LAMBDA_DESCRIPTOR = "(Lnet/minecraft/class_2338;)Ljava/lang/String;";

const LAMBDA: SignatureMember = {
  ownerFqn: SOURCE_OWNER,
  name: "method_20783",
  javaSignature: "private static java.lang.String method_20783(net.minecraft.class_2338)",
  jvmDescriptor: LAMBDA_DESCRIPTOR,
  accessFlags: 0x100a,
  isSynthetic: true
};

type Candidate = {
  symbol: string;
  matchKind: "exact" | "simple-name";
  confidence: number;
  kind: "method";
  owner: string;
  name: string;
  descriptor: string;
};

function candidate(owner: string, name: string, confidence: number): Candidate {
  return {
    symbol: `${owner}.${name}(Lnet/minecraft/util/math/BlockPos;)Ljava/lang/String;`,
    matchKind: confidence >= 0.9 ? "exact" : "simple-name",
    confidence,
    kind: "method",
    owner,
    name,
    descriptor: "(Lnet/minecraft/util/math/BlockPos;)Ljava/lang/String;"
  };
}

/** Classes resolve to TARGET_OWNER; the member lookup is ambiguous with the given candidates. */
function ambiguousMemberMappingService(candidates: Candidate[]) {
  const unresolved = (input: { version: string; kind?: string; name: string }) => ({
    querySymbol: { kind: input.kind ?? "method", name: input.name, symbol: input.name },
    mappingContext: { version: input.version, sourceMapping: "intermediary", sourcePriorityApplied: "loom-first" },
    resolved: false,
    status: "not_found" as const,
    candidates: [],
    candidateCount: 0,
    warnings: []
  });
  return {
    async findMapping(input: { version: string; kind: string; name: string }) {
      if (input.kind === "class") {
        if (input.name !== SOURCE_OWNER) {
          return unresolved(input);
        }
        return {
          querySymbol: { kind: "class", name: input.name, symbol: input.name },
          mappingContext: { version: input.version, sourceMapping: "intermediary", sourcePriorityApplied: "loom-first" },
          resolved: true,
          status: "resolved" as const,
          resolvedSymbol: { kind: "class", name: TARGET_OWNER, symbol: TARGET_OWNER },
          candidates: [
            { kind: "class", name: TARGET_OWNER, symbol: TARGET_OWNER, matchKind: "exact" as const, confidence: 1 }
          ],
          candidateCount: 1,
          warnings: []
        };
      }
      return {
        querySymbol: { kind: "method", name: input.name, symbol: input.name },
        mappingContext: { version: input.version, sourceMapping: "intermediary", sourcePriorityApplied: "loom-first" },
        resolved: false,
        status: "ambiguous" as const,
        candidates,
        candidateCount: candidates.length,
        warnings: []
      };
    },
    async resolveMethodMappingExact(input: { version: string; name: string }) {
      return unresolved(input);
    }
  };
}

async function remapLambda(candidates: Candidate[]) {
  const warnings: string[] = [];
  const result = await remapSignatureMembers(
    { mappingService: ambiguousMemberMappingService(candidates) } as never,
    [LAMBDA],
    "method",
    "1.21.10",
    "intermediary",
    "yarn",
    undefined,
    warnings
  );
  return { result, warnings };
}

test("an ambiguous member lookup with candidates only from other classes keeps the source name and fails", async () => {
  const { result, warnings } = await remapLambda([candidate(UNRELATED_OWNER, "toSource", 1)]);

  assert.equal(result.members.length, 1);
  assert.equal(result.members[0]!.name, "method_20783", "must not take a name from an unrelated class");
  assert.equal(result.members[0]!.ownerFqn, TARGET_OWNER);
  assert.ok(result.failedNames.has("method_20783"), "the member must be reported as not remapped");
  assert.ok(
    warnings.some((warning) => warning.startsWith("Could not remap 1 method from intermediary to yarn")),
    `expected an aggregated remap warning, got ${JSON.stringify(warnings)}`
  );
});

test("an ambiguous member lookup uses the candidate on the member's own owner", async () => {
  const { result } = await remapLambda([
    candidate(UNRELATED_OWNER, "toSource", 1),
    candidate(TARGET_OWNER, "lambda$describe$0", 1)
  ]);

  assert.equal(result.members[0]!.name, "lambda$describe$0");
  assert.equal(result.members[0]!.ownerFqn, TARGET_OWNER);
  assert.equal(result.failedNames.size, 0);
});

// Real mapping data where the owner class has a same-simple-name twin in another package
// (player Input and dialog Input), and the member's name also exists on a third class
// (InputPredicate.backward). The class lookup for the owner is therefore ambiguous, but
// only one of its candidates is the owner itself; that one must be used, so the member's
// candidates are compared against the owner's name in the target namespace.
const INPUT_MAPPINGS_URL = "https://example.test/mappings/input-client.txt";
const PLAYER_INPUT = "net.minecraft.world.entity.player.Input";
const INPUT_PREDICATE = "net.minecraft.advancements.critereon.InputPredicate";

const INPUT_CLIENT_MAPPINGS = [
  `${PLAYER_INPUT} -> a:`,
  "    boolean backward -> b",
  "net.minecraft.server.dialog.Input -> c:",
  `${INPUT_PREDICATE} -> d:`,
  "    java.util.Optional backward -> e",
  `    ${PLAYER_INPUT} last -> g`
].join("\n");

const INPUT_OFFICIAL_INTERMEDIARY_TINY = [
  "tiny\t2\t0\tofficial\tintermediary",
  "c\ta\tnet/minecraft/class_10185",
  "\tf\tZ\tb\tcomp_3160",
  "c\tc\tnet/minecraft/class_11001",
  "c\td\tnet/minecraft/class_10186",
  "\tf\tLjava/util/Optional;\te\tcomp_3161",
  "\tf\tLa;\tg\tcomp_3162"
].join("\n");

function field(ownerFqn: string, name: string, jvmDescriptor: string, javaType: string): SignatureMember {
  return {
    ownerFqn,
    name,
    javaSignature: `public ${javaType} ${name}`,
    jvmDescriptor,
    accessFlags: 0x0001,
    isSynthetic: false
  };
}

async function remapFieldsMojangToIntermediary(members: SignatureMember[]) {
  const { MappingService } = await import("../../src/mapping-service.ts");
  const root = await mkdtemp(join(tmpdir(), "member-remap-owner-twin-"));
  try {
    await writeLoomTinyCache(root, INPUT_OFFICIAL_INTERMEDIARY_TINY);
    const fetchStub = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      return url === INPUT_MAPPINGS_URL
        ? new Response(INPUT_CLIENT_MAPPINGS, { status: 200 })
        : new Response("not found", { status: 404 });
    }) as typeof fetch;
    const mappingService = new MappingService(
      buildTestConfig(root, { sourceRepos: [] }),
      createVersionServiceStub(INPUT_MAPPINGS_URL),
      fetchStub
    );
    const warnings: string[] = [];
    const result = await withCwd(root, () =>
      remapSignatureMembers(
        { mappingService } as never,
        members,
        "field",
        "1.21.10",
        "mojang",
        "intermediary",
        undefined,
        warnings,
        root
      )
    );
    return { result, warnings };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a field absent from its declaring class keeps its name when only another class maps it", async () => {
  const { result } = await remapFieldsMojangToIntermediary([
    field(PLAYER_INPUT, "last", "Ljava/lang/Object;", "Object")
  ]);
  assert.equal(result.members[0]!.name, "last");
  assert.ok(result.failedNames.has("last"));
});

test("only virtual methods can take a unique inherited mapping", async () => {
  const c = candidate(UNRELATED_OWNER, "inheritedName", 0.75);
  const service = ambiguousMemberMappingService([c]);
  const mappingService = {
    ...service,
    async findMapping(input: { version: string; kind: string; name: string }) {
      const mapped = await service.findMapping(input);
      return input.kind === "method" ? { ...mapped, resolved: true, status: "resolved", resolvedSymbol: c } : mapped;
    }
  };
  for (const flags of [0x0002, 0x0008, 0x0001]) {
    const { members, failedNames } = await remapSignatureMembers(
      { mappingService } as never, [{ ...LAMBDA, accessFlags: flags }], "method",
      "1.21.10", "intermediary", "yarn", undefined, []
    );
    assert.equal(members[0]!.name, flags === 0x0001 ? "inheritedName" : LAMBDA.name);
    assert.equal(failedNames.has(LAMBDA.name), flags !== 0x0001);
  }
});

test("a member whose owner has a same-simple-name twin is remapped through the owner's own mapping", async () => {
  const { result, warnings } = await remapFieldsMojangToIntermediary([
    field(PLAYER_INPUT, "backward", "Z", "boolean")
  ]);

  assert.equal(result.members[0]!.name, "comp_3160", JSON.stringify(warnings));
  assert.equal(result.members[0]!.ownerFqn, "net.minecraft.class_10185", JSON.stringify(warnings));
  assert.equal(result.failedNames.size, 0, JSON.stringify(warnings));
});

test("a class in a member descriptor that has a same-simple-name twin is remapped through its own mapping", async () => {
  const { result, warnings } = await remapFieldsMojangToIntermediary([
    field(INPUT_PREDICATE, "last", `L${PLAYER_INPUT.replace(/\./g, "/")};`, PLAYER_INPUT)
  ]);

  assert.equal(result.members[0]!.ownerFqn, "net.minecraft.class_10186", JSON.stringify(warnings));
  assert.equal(result.members[0]!.name, "comp_3162", JSON.stringify(warnings));
  assert.equal(result.members[0]!.jvmDescriptor, "Lnet/minecraft/class_10185;");
});

// The constructor's own class has no row for `<init>`; the only `<init>` row in the file
// belongs to another class and maps to an ordinary method name. A constructor is never
// inherited, so that row is not a mapping of it.
const WIDGET_INTERMEDIARY = "net.minecraft.class_9001";
const WIDGET_NAMED = "net.minecraft.example.Widget";
const FOREIGN_CONSTRUCTOR_ROW_TINY = [
  "tiny\t2\t0\tintermediary\tnamed",
  "c\tnet/minecraft/class_9001\tnet/minecraft/example/Widget",
  "c\tnet/minecraft/class_9002\tnet/minecraft/example/WidgetFactory",
  "\tm\t(I)V\t<init>\tcreateWidget"
].join("\n");

test("a constructor keeps its name when only another class has a row for it", async () => {
  const { MappingService } = await import("../../src/mapping-service.ts");
  const root = await mkdtemp(join(tmpdir(), "member-remap-foreign-constructor-"));
  try {
    await writeLoomTinyCache(root, FOREIGN_CONSTRUCTOR_ROW_TINY);
    const fetchStub = (async () => new Response("not found", { status: 404 })) as typeof fetch;
    const mappingService = new MappingService(
      buildTestConfig(root, { sourceRepos: [] }),
      createVersionServiceStub(),
      fetchStub
    );
    const constructor: SignatureMember = {
      ownerFqn: WIDGET_INTERMEDIARY,
      name: "<init>",
      javaSignature: `public ${WIDGET_INTERMEDIARY}(int)`,
      jvmDescriptor: "(I)V",
      accessFlags: 0x0001,
      isSynthetic: false
    };
    const warnings: string[] = [];
    const result = await withCwd(root, () =>
      remapSignatureMembers(
        { mappingService } as never,
        [constructor],
        "method",
        "1.21.10",
        "intermediary",
        "yarn",
        undefined,
        warnings,
        root
      )
    );

    assert.equal(result.members[0]!.ownerFqn, WIDGET_NAMED, JSON.stringify(warnings));
    assert.equal(result.members[0]!.name, "<init>", "must not take the name of another class's row");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
