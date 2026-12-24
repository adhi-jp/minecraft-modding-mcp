import assert from "node:assert/strict";
import test from "node:test";

import { isInheritedMember } from "../../src/mixin/helpers.ts";
import { explainInheritedMember } from "../../src/mixin/annotation-validators.ts";
import type { MissingMixinMember } from "../../src/mixin/types.ts";
import { makeTargetMembers } from "../helpers/mixin-validator-fixtures.ts";

test("an inherited selector points out possible replacements declared on the target", () => {
  const miss: MissingMixinMember = {
    issue: { severity: "error", kind: "method-not-found", annotation: "@Inject", target: "LivingEntity#hurt", message: "" },
    targetName: "LivingEntity", names: ["hurt"]
  };
  const target = (methods: string[]) => makeTargetMembers("LivingEntity", { fields: ["hurtTime"], methods });
  explainInheritedMember(miss, "hurt", "Entity", target(["heal"]));
  assert.equal(miss.issue.message, 'Target class "LivingEntity" inherits method "hurt" from "Entity". The mixin must target "Entity", which declares it.');
  explainInheritedMember(miss, "hurt", "Entity", target(["heal", "hurtServer", "hurtClient"]));
  assert.equal(miss.issue.message,
    'Target class "LivingEntity" inherits method "hurt" from "Entity". The mixin must target "Entity", which declares it. ' +
    'If you meant one of its own methods, check hurtServer, hurtClient; a method can be renamed or split between versions.');
});

test("an inherited shadow keeps both fixes before listing similar fields", () => {
  const miss: MissingMixinMember = {
    issue: { severity: "error", kind: "field-not-found", annotation: "@Shadow", target: "Child#fuel", message: "" },
    targetName: "Child", names: ["fuel"]
  };
  explainInheritedMember(miss, "fuel", "Base", makeTargetMembers("Child", {
    fields: ["fuelCapacity", "fuelUsed", "fuelLeft", "fuelTime", "fuelUsed"]
  }));
  assert.equal(miss.issue.message,
    'Target class "Child" does not declare field "fuel". "Base" declares it. ' +
    'Shadow it in a mixin targeting "Base" or use the inherited member through a superclass of the mixin. ' +
    'If you meant one of its own fields, check fuelUsed, fuelLeft, fuelTime.');
});

test("a package-private member is inherited only within its own package", () => {
  const packagePrivate = (ownerFqn: string) => ({
    ownerFqn, name: "tick", jvmDescriptor: "()V", javaSignature: "", accessFlags: 0, isSynthetic: false
  });
  assert.equal(isInheritedMember(packagePrivate("example.Base"), "example.Child"), true);
  assert.equal(isInheritedMember(packagePrivate("example.other.Base"), "example.Child"), false);
  assert.equal(isInheritedMember({ ...packagePrivate("example.other.Base"), accessFlags: 4 }, "example.Child"), true);
});
