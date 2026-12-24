import assert from "node:assert/strict";
import test from "node:test";

import { parseMixinSource } from "../../src/mixin-parser.ts";
import { validateParsedMixin } from "../../src/mixin-validator.ts";

function check(parameters: string, descriptors = ["(ZLblock/BlockState;Lpos/BlockPos;)V"], method = "checkFallDamage",
  extra = "", target = "Player", classAccessFlags = 0, options = "", imports = "") {
  const parsed = parseMixinSource(`import block.BlockState;
import pos.BlockPos;
import pkg.Outer;
import other.Types.Inner;
${imports}
@Mixin(${target}.class)
class M<Value> {
  @Inject(method = "${method}", at = @At("HEAD")${options})
  private ${extra} void onFall(
      ${parameters}) {}
}`);
  const members = descriptors.map(jvmDescriptor => ({
    name: method === "<init>" ? method : "checkFallDamage", jvmDescriptor,
    ownerFqn: target, accessFlags: 1, javaSignature: "", isSynthetic: false
  }));
  return validateParsedMixin(parsed, new Map([[target, {
    className: target, classAccessFlags, methods: method === "<init>" ? [] : members,
    constructors: method === "<init>" ? members : [], fields: []
  }]]), [], undefined, "definite");
}

test("lowercase imported outer types qualify nested handler parameters", () => {
  const result = check("class_21.class_34[] values, CallbackInfo ci", ["([Lnet/minecraft/class_21$class_34;)V"],
    undefined, "", "Player", 0, "", "import net.minecraft.class_21;");
  assert.deepEqual(result.issues, []);
  assert.equal(result.unchecked, undefined);
});

for (const [importName, written, actual] of [
  ["block.Block", "Block.Properties", "Lblock/BlockBehaviour$Properties;"],
  ["block.*", "Block.Settings[]", "[Lblock/AbstractBlock$Settings;"],
  ["entity.LivingEntity", "LivingEntity.RemovalReason", "Lentity/Entity$RemovalReason;"],
  ["", "entity.LivingEntity.RemovalReason[][]", "[[Lentity/Entity$RemovalReason;"]
]) {
  test(`a possibly inherited ${written} leaves the handler unchecked`, () => {
    const result = check(`${written} value, CallbackInfo ci`, [`(${actual})V`], undefined,
      "", "Player", 0, "", importName ? `import ${importName};` : "");
    assert.deepEqual(result.issues, []);
    assert.deepEqual(result.unchecked, { handlerParameters: 1 });
    for (const wrong of ["[" + actual, actual.replace(/\$\w+;/, "$Other;")]) {
      assert.equal(check(`${written} value, CallbackInfo ci`, [`(${wrong})V`]).issues[0]?.kind,
        "handler-parameters-mismatch");
    }
  });
}

for (const [descriptor, supplied, required] of [
  ["(I)V", "CallbackInfoReturnable", "CallbackInfo"],
  ["(I)Z", "CallbackInfo", "CallbackInfoReturnable"],
  ["()[Ljava/lang/String;", "CallbackInfo", "CallbackInfoReturnable"]
]) {
  test(`the callback for ${descriptor} must be ${required}`, () => {
    const prefix = descriptor.startsWith("(I)") ? "int i, " : "";
    for (const args of new Set(["", prefix])) {
      const result = check(`${args}${supplied} ci`, [descriptor]);
      assert.equal(result.issues[0]?.kind, "handler-parameters-mismatch");
      assert.match(result.issues[0].message, new RegExp(`\\b${required}\\b`));
      assert.match(result.issues[0].message, new RegExp(`\\b${supplied}\\b`));
      assert.equal(result.unchecked, undefined);
      assert.deepEqual(check(`${args}${required} ci`, [descriptor]).issues, []);
    }
    assert.deepEqual(check("CallbackInfo ci", ["(I)Z", "(I)V"]).issues, []);
  });
}

test("local capture without the target arguments leaves a parameterized handler unchecked", () => {
  const capture = (args: string, descriptor: string) => check(`${args}CallbackInfo ci, int local`, [descriptor],
    undefined, "", "Player", 0, ", locals = LocalCapture.CAPTURE_FAILHARD");
  assert.deepEqual(capture("", "(I)V").unchecked, { handlerParameters: 1 });
  for (const result of [capture("int i, ", "(I)V"), capture("", "()V")]) {
    assert.deepEqual(result.issues, []);
    assert.equal(result.unchecked, undefined);
  }
});

test("the handler identifies the stale leading argument and the current Java parameter list", () => {
  const result = check("double distance, boolean onGround, BlockState state, BlockPos pos, CallbackInfo ci");
  assert.equal(result.validationStatus, "invalid");
  const [issue] = result.issues;
  assert.equal(issue.kind, "handler-parameters-mismatch");
  assert.equal(issue.confidence, "definite");
  assert.match(issue.message, /\(boolean, BlockState, BlockPos\)/);
  assert.match(issue.message, /(?:extra|too many).*double/i);
  assert.equal(result.unchecked, undefined);
});

test("descriptors select overloads and compare primitive kinds, ranks, imports and nested classes", () => {
  const args = "long a, Outer.Nested b, Inner c, Thing d, java.util.List<String> e, int... f, CallbackInfo ci";
  const exact = "(JLpkg/Outer$Nested;Lother/Types$Inner;Lx/Thing;Ljava/util/List;[I)V";
  const inherited = exact.replace("pkg", "elsewhere");
  const uncertain = check(args, [exact, inherited], "checkFallDamage" + inherited);
  assert.deepEqual(uncertain.issues, []);
  assert.deepEqual(uncertain.unchecked, { handlerParameters: 1 });
  assert.deepEqual(check(args, [inherited, exact]).issues, []);
  assert.equal(check(args, [inherited, exact]).unchecked, undefined);
  for (const changed of [exact.replace("J", "I"), exact.replace("Nested", "Other"),
    exact.replace("other", "pkg"), exact.replace("[I", "[[I"), exact.replace("Thing", "Other")]) {
    const result = check(args, [exact, changed], "checkFallDamage" + changed);
    assert.equal(result.issues[0]?.kind, "handler-parameters-mismatch", changed);
    assert.match(result.issues[0].message, /different|expected/i);
    assert.deepEqual(check(args, [changed, exact]).issues, []);
  }
  assert.match(check("int a, CallbackInfo ci", ["(IJ)V"]).issues[0].message, /missing.*long/i);
  const returnable = "boolean b, @Nullable BlockState s, BlockPos p, CallbackInfoReturnable<Boolean> ci, @Local int i, @Share(\"x\") Ref r";
  assert.equal(check(returnable).issues[0]?.kind, "handler-parameters-mismatch");
  for (const result of [check("CallbackInfo ci"), check(returnable, ["(ZLblock/BlockState;Lpos/BlockPos;)Z"])]) {
    assert.deepEqual(result.issues, []);
    assert.equal(result.unchecked, undefined);
  }
});

test("uncertain Java types, callbacks, constructor prefixes and selectors do not rule a handler out", () => {
  for (const result of [
    check("Value value, CallbackInfo ci"), check("T arg, CallbackInfo ci", ["(I)V"], undefined, "<T>"),
    check("@Coerce int x, CallbackInfo ci"), check("@Local int x, CallbackInfo ci"),
    check("int x, CallbackInfo ci", undefined, undefined, "@Surrogate"),
    check("int x"), check("int x, CallbackInfo ci", undefined, "/check.*/"),
    check("int x, CallbackInfo ci", undefined, "@Desc(fall)"),
    check("int x, CallbackInfo ci", ["(Lplayer;)V"], "<init>", "", "Player$Nested"),
    check("int x, CallbackInfo ci", ["(Ljava/lang/String;I)V"], "<init>", "", "Kind", 0x4000)
  ]) {
    assert.deepEqual(result.issues, []);
    assert.deepEqual(result.unchecked, { handlerParameters: 1 });
  }
});
