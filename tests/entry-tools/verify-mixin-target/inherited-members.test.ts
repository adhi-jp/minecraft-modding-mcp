import assert from "node:assert/strict";
import test from "node:test";

import { VerifyMixinTargetService } from "../../../src/entry-tools/verify-mixin-target-service.ts";

const owner = "net.minecraft.server.level.ServerPlayer";
const parent = "net.minecraft.world.entity.Entity";
const target = { kind: "version", value: "26.1" } as const;

function fixture(fail = false) {
  const reads: boolean[] = [];
  const member = (name: string, jvmDescriptor: string, accessFlags = 1, ownerFqn = parent) => ({
    name, jvmDescriptor, accessFlags, ownerFqn, javaSignature: "", isSynthetic: false
  });
  const service = new VerifyMixinTargetService({
    resolveArtifact: async () => ({ artifactId: "client", mappingApplied: "mojang", binaryJarPath: "client.jar" }),
    findMapping: async ({ kind }) => kind === "class"
      ? { resolved: true, resolvedSymbol: { name: owner } }
      : { resolved: false },
    remapSignatureMembers: async members => ({
      members: members.map(m => ({ ...m, name: m.name === "getX" ? "x" : m.name })),
      failedNames: new Set()
    }),
    getSignature: async ({ includeInherited }) => {
      reads.push(includeInherited);
      if (includeInherited && fail) throw new Error("unavailable");
      return {
        constructors: includeInherited ? [member("<init>", "()V")] : [],
        methods: [
          member("getX", "(I)D", 1, owner),
          ...(includeInherited ? [member("getX", "(F)D"), member("getX", "()D"), member("hidden", "()V", 2)] : [])
        ],
        fields: [
          member("ages", "I", 1, owner),
          ...(includeInherited ? [member("age", "I", 4), member("secret", "I", 2)] : [])
        ],
        warnings: includeInherited ? ["extra"] : []
      };
    }
  });
  return { reads, service };
}

test("autoRemap suggests the declaring class for an inherited overload and ignores private fields", async () => {
  const { service, reads } = fixture();
  const request = { owner: "Player", mapping: "yarn", autoRemap: true, target } as const;
  const result = await service.execute({ ...request, member: { kind: "method", name: "x", descriptor: "()D" } });
  assert.equal(result.exists, false);
  assert.deepEqual(result.matches, []);
  assert.equal(result.candidates[0].name, "getX");
  assert.equal(result.candidates[0].descriptor, "()D");
  assert.ok(result.candidates[0].reason.startsWith(`Inherited from "${parent}"`));
  assert.deepEqual(reads, [false, true]);
  await assert.rejects(service.execute({ ...request, member: { kind: "field", name: "secret" } }), {
    code: "ERR_NAMESPACE_MISMATCH"
  });
});

test("the inherited overload comes before declared alternatives and never counts as a hit", async () => {
  const { service, reads } = fixture();
  const lookup = (descriptor: string) => service.execute({
    owner, target, member: { kind: "method", name: "getX", descriptor }
  });
  assert.equal((await lookup("(I)D")).exists, true);
  assert.deepEqual(reads, [false]);
  const result = await lookup("()D");
  assert.equal(result.exists, false);
  assert.deepEqual(result.matches, []);
  assert.equal(result.accessorAdvice, undefined);
  assert.deepEqual(result.candidates.map(c => c.descriptor), ["()D", "(I)D"]);
  assert.match(result.candidates[0].reason, /inherited.*net\.minecraft\.world\.entity\.Entity.*target/i);
  assert.deepEqual(reads, [false, false, true]);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual((await lookup("()J")).candidates.map(c => c.descriptor), ["(I)D"]);
  assert.deepEqual((await fixture(true).service.execute({
    owner, target, member: { kind: "method", name: "getX", descriptor: "()D" }
  })).candidates, result.candidates.slice(1));
});

test("a protected field outranks spelling suggestions while private members and constructors stay out", async () => {
  const { service } = fixture();
  const lookup = (kind: "method" | "field", name: string, descriptor?: string) =>
    service.execute({ owner, target, member: { kind, name, descriptor } });
  for (const result of [
    await lookup("method", "hidden"), await lookup("field", "secret"),
    await lookup("method", "<init>"), await lookup("field", "age", "J")
  ]) {
    assert.ok(result.candidates.every(c => !c.reason.includes(parent)));
  }
  const result = await lookup("field", "age");
  assert.deepEqual(result.candidates.map(c => c.name), ["age", "ages"]);
  assert.ok(result.candidates[0].reason.includes(parent));
});
