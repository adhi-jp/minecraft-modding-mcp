import assert from "node:assert/strict";
import test from "node:test";

import { isInheritedMember } from "../../src/mixin/helpers.ts";

test("a package-private member is inherited only within its own package", () => {
  const packagePrivate = (ownerFqn: string) => ({
    ownerFqn, name: "tick", jvmDescriptor: "()V", javaSignature: "", accessFlags: 0, isSynthetic: false
  });
  assert.equal(isInheritedMember(packagePrivate("example.Base"), "example.Child"), true);
  assert.equal(isInheritedMember(packagePrivate("example.other.Base"), "example.Child"), false);
  assert.equal(isInheritedMember({ ...packagePrivate("example.other.Base"), accessFlags: 4 }, "example.Child"), true);
});
