import assert from "node:assert/strict";
import test from "node:test";

import { parseMixinSource, selectNestedMixin } from "../../src/mixin-parser.ts";
import { validateParsedMixin } from "../../src/mixin-validator.ts";
import { makeTargetMembers } from "../helpers/mixin-validator-fixtures.ts";
import { IMPORT_CASES, WARNING_CASES } from "./mixin-parser-fixtures.ts";

test("a nested mixin's string target ignores imports even when the enclosing mixin uses the same class literal", () => {
  const parsed = parseMixinSource(`import example.Outer.View;
@Mixin(View.class) class Parent {
  @Mixin(targets = "View") static class Child {
    @Inject(method="<init>", at=@At("RETURN")) void init(CallbackInfo ci) {}
  }
}`);
  const child = selectNestedMixin(parsed, ["Parent", "Child"])!;
  assert.equal(validateParsedMixin(child, new Map(), []).issues[0].kind, "target-not-found");
  const target = makeTargetMembers("View", { constructors: ["<init>"] });
  const result = validateParsedMixin(child, new Map([["View", target]]), []);
  assert.deepEqual(result.issues, []);
  assert.equal(result.unchecked, undefined);
});

test("parseMixinSource keeps wildcard imports out of the single-type import map", () => {
  for (const testCase of IMPORT_CASES) {
    const result = parseMixinSource(testCase.source);

    assert.equal(result.imports.size, Object.keys(testCase.entries).length, `${testCase.name}: import count`);
    assert.deepEqual(
      Object.fromEntries(result.imports.entries()),
      testCase.entries,
      `${testCase.name}: imports`
    );
  }
});

test("the parser keeps the source package and on-demand imports in order outside comments and literals", () => {
  const parsed = parseMixinSource(`package example.mixin;
import net.minecraft.first.*;
// import net.minecraft.ignored.*;
import net.minecraft.second.Container.*;
import static net.minecraft.third.Container.*;
import net.minecraft.fourth.Widget;
@Mixin(Widget.class)
class M { String text = "import net.minecraft.fake.*;"; }`);
  assert.equal(parsed.packageName, "example.mixin");
  assert.deepEqual(parsed.onDemandImports, [
    "net.minecraft.first", "net.minecraft.second.Container", "net.minecraft.third.Container"
  ]);
  assert.deepEqual([...parsed.imports], [["Widget", "net.minecraft.fourth.Widget"]]);
});

test("parseMixinSource reports parse warnings for missing required annotations", () => {
  for (const testCase of WARNING_CASES) {
    const result = parseMixinSource(testCase.source);

    assert.equal(result.targets.length, testCase.expectedTargets, `${testCase.name}: target count`);
    if (testCase.expectedInjections !== undefined) {
      assert.equal(result.injections.length, testCase.expectedInjections, `${testCase.name}: injection count`);
    }
    assert.ok(
      result.parseWarnings.some((warning) => warning.includes(testCase.warningFragment)),
      `${testCase.name}: warning`
    );
  }
});
