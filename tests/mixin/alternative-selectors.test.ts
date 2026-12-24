import assert from "node:assert/strict";
import test from "node:test";

import { parseMixinSource } from "../../src/mixin-parser.ts";
import { validateParsedMixin } from "../../src/mixin-validator.ts";
import { makeTargetMembers } from "../helpers/mixin-validator-fixtures.ts";

function validate(body: string, targets = "View.class") {
  const parsed = parseMixinSource(`@Mixin(${targets}) class M {
    ${body}
  }`);
  return validateParsedMixin(parsed, new Map([
    ["View", makeTargetMembers("View", { methods: ["refresh"] })],
    ["Dialog", makeTargetMembers("Dialog", { methods: ["close"] })]
  ]), [], undefined, "definite");
}

test("a matching selector covers absent names and overloads in either order", () => {
  for (const methods of ['"old", "refresh(I)V", "refresh()V"', '"refresh()V", "old", "refresh(I)V"']) {
    const result = validate(`@Inject(method = {${methods}}, at = @At("HEAD")) void h(CallbackInfo ci) {}`);
    assert.deepEqual(result.issues.map(i => [i.kind, i.severity]), [
      ["method-not-found", "warning"], ["descriptor-mismatch", "warning"]
    ]);
    for (const issue of result.issues) assert.match(issue.message, /injector applies through another selector/i);
    assert.equal(result.valid, true);
    assert.equal(result.validationStatus, "partial");
    assert.equal(result.summary.membersValidated, 1);
    assert.equal(result.summary.membersMissing, 2);
    assert.equal(result.unchecked, undefined);
  }
});

test("alternatives belong to one annotation and one target even on a shared line", () => {
  const result = validate(
    '@Inject(method={"refresh", "old"}, at=@At("HEAD")) void h(CallbackInfo ci) {} ' +
    '@Inject(method={"refresh(I)V", "other"}, at=@At("HEAD")) void g(CallbackInfo ci) {}',
    "{View.class, Dialog.class}"
  );
  assert.deepEqual(result.issues.filter(i => i.severity === "warning").map(i => i.target), ["View#old"]);
  assert.deepEqual(result.issues.filter(i => i.severity === "error").map(i => i.target), [
    "Dialog#refresh", "Dialog#old", "View#refresh(I)V", "Dialog#refresh(I)V", "View#other", "Dialog#other"
  ]);
  assert.equal(result.validationStatus, "invalid");
});

test("a colon before a descriptor remains part of an invalid method name", () => {
  const result = validate('@Inject(method={"refresh:()V", "refresh:I"}, at=@At("HEAD")) void h(CallbackInfo ci) {}');
  assert.deepEqual(result.issues.map(i => [i.target, i.kind, i.severity]), [
    ["View#refresh:()V", "method-not-found", "error"], ["View#refresh:I", "method-not-found", "error"]
  ]);
  assert.deepEqual(result.unchecked, { handlerParameters: 1 });
});

test("an optional group member can still leave the group short of matches", () => {
  for (const groupFirst of [true, false]) {
    const group = '@Group(name="draw")';
    const inject = '@Inject(method={"old", "refresh(I)V"}, require=0, at=@At("HEAD"))';
    const result = validate(`${groupFirst ? group + " " + inject : inject + " " + group} void h(CallbackInfo ci) {}`);
    assert.equal(result.issues.length, 2);
    for (const issue of result.issues) {
      assert.equal(issue.severity, "warning");
      assert.doesNotMatch(issue.message, /mixin does not fail/i);
      assert.match(issue.message, /require\s*=\s*0.*group.*match/i);
    }
  }
});
