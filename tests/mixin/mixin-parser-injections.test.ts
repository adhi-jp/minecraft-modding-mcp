import assert from "node:assert/strict";
import test from "node:test";

import { parseMixinSource } from "../../src/mixin-parser.ts";
import { INJECTION_CASES } from "./mixin-parser-fixtures.ts";

test("an injector on the same line preserves the preceding accessor or invoker", () => {
  const parsed = parseMixinSource(`@Mixin(Target.class)
interface M {
  @Accessor int getCount(); @Inject(method="a", at=@At("HEAD")) void first(CallbackInfo ci);
  @Invoker("run") void invokeRun(); @Redirect(method="b", at=@At("NEW")) Object second();
  @Accessor
  boolean isReady(); @Inject(method="c", at=@At("HEAD")) void third(CallbackInfo ci);
}`);
  assert.deepEqual(parsed.accessors.map(a => [a.annotation, a.targetName, a.line]), [
    ["Accessor", "count", 3], ["Invoker", "run", 4], ["Accessor", "ready", 5]
  ]);
  assert.deepEqual(parsed.injections.map(i => [i.method, i.line]), [["a", 3], ["b", 4], ["c", 6]]);
  assert.deepEqual(parsed.parseWarnings, []);
});

test("an unfinished annotation leaves later injectors visible with their original lines", () => {
  const lines = ["@Mixin(Target.class)", "class M {", "@Inject(", ...Array(1000).fill("  int field;"),
    '@Inject(method = "tick", at = @At("HEAD"))', "void run() {}", "}"];
  const parsed = parseMixinSource(lines.join("\n"));
  assert.deepEqual(parsed.injections, [{ annotation: "Inject", method: "tick", line: 1004, mixinIndex: 0 }]);
  assert.match(parsed.parseWarnings.join("\n"), /Line 3: @Inject missing method/);
});

test("parseMixinSource parses injection annotations and method arrays", () => {
  for (const testCase of INJECTION_CASES) {
    const result = parseMixinSource(testCase.source);

    assert.equal(result.injections.length, testCase.methods.length, `${testCase.name}: injection count`);
    assert.deepEqual(
      result.injections.map((entry) => entry.annotation),
      testCase.methods.map(() => testCase.annotation),
      `${testCase.name}: annotations`
    );
    assert.deepEqual(
      result.injections.map((entry) => entry.method),
      testCase.methods,
      `${testCase.name}: methods`
    );
    if (testCase.lines !== undefined) {
      assert.deepEqual(
        result.injections.map((entry) => entry.line),
        testCase.lines,
        `${testCase.name}: lines`
      );
    }
    if (testCase.warningCount !== undefined) {
      assert.equal(result.parseWarnings.length, testCase.warningCount, `${testCase.name}: warnings`);
    }
  }
});

test("parseMixinSource reads method arrays whose selectors contain braces", () => {
  const source = `
@Mixin(PlayerEntity.class)
public abstract class PlayerMixin {
  @Inject(method = {"tick{2}", "jump"}, at = @At("HEAD"))
  private void onTick(CallbackInfo ci) {}

  @Inject(
      method = {"a}b", "render{1,3}"},
      at = @At("TAIL")
  )
  private void onRender(CallbackInfo ci) {}
}
`;
  const result = parseMixinSource(source);

  assert.deepEqual(result.parseWarnings, []);
  assert.deepEqual(
    result.injections.map((entry) => ({ method: entry.method, line: entry.line })),
    [
      { method: "tick{2}", line: 4 },
      { method: "jump", line: 4 },
      { method: "a}b", line: 7 },
      { method: "render{1,3}", line: 7 }
    ]
  );
});

test("parseMixinSource reads only plain string literals as method selectors", () => {
  const source = `
@Mixin(PlayerEntity.class)
public abstract class PlayerMixin {
  @Inject(method = SomeClass.NAME + "Tail", at = @At("HEAD"))
  private void onA(CallbackInfo ci) {}

  @Inject(method = "a" + "b", at = @At("HEAD"))
  private void onB(CallbackInfo ci) {}

  @Inject(method = {CONST, "b"}, at = @At("HEAD"))
  private void onC(CallbackInfo ci) {}

  @Inject(method = { "c", /* note */ "d", }, at = @At("HEAD"))
  private void onD(CallbackInfo ci) {}
}
`;
  const result = parseMixinSource(source);

  assert.deepEqual(
    result.injections.map((entry) => ({ method: entry.method, line: entry.line })),
    [
      { method: "b", line: 10 },
      { method: "c", line: 13 },
      { method: "d", line: 13 }
    ]
  );
  assert.equal(result.parseWarnings.length, 3, JSON.stringify(result.parseWarnings));
  assert.match(result.parseWarnings[0], /^Line 4: .*could not parse method attribute/);
  assert.match(result.parseWarnings[1], /^Line 7: .*could not parse method attribute/);
  assert.match(result.parseWarnings[2], /^Line 10: .*could not parse method array element/);
});

test("parseMixinSource collects a wrapped injection annotation past a parenthesis inside a string", () => {
  const source = `
@Mixin(PlayerEntity.class)
public abstract class PlayerMixin {
  @Inject(at = @At(value = "CONSTANT", args = "stringValue=)"),
      method = "tick")
  private void onTick(CallbackInfo ci) {}

  @Inject(method = "jump", at = @At("HEAD"))
  private void onJump(CallbackInfo ci) {}
}
`;
  const result = parseMixinSource(source);

  assert.deepEqual(result.parseWarnings, []);
  assert.deepEqual(
    result.injections.map((entry) => ({ method: entry.method, line: entry.line })),
    [
      { method: "tick", line: 4 },
      { method: "jump", line: 8 }
    ]
  );
});

test("parseMixinSource recognises @WrapMethod, @ModifyArgs and @ModifyReceiver as injectors", () => {
  const source = `
@Mixin(PlayerEntity.class)
public abstract class PlayerMixin {
  @WrapMethod(method = "tick")
  private void wrapTick(Operation<Void> original) {}

  @ModifyArgs(method = "jump", at = @At(value = "INVOKE", target = "x"))
  private void modifyJump(Args args) {}

  @ModifyReceiver(method = "attack", at = @At(value = "INVOKE", target = "y"))
  private Object modifyAttack(Object receiver) { return receiver; }
}
`;
  const result = parseMixinSource(source);

  assert.deepEqual(result.parseWarnings, []);
  assert.deepEqual(
    result.injections.map((entry) => ({ annotation: entry.annotation, method: entry.method, line: entry.line })),
    [
      { annotation: "WrapMethod", method: "tick", line: 4 },
      { annotation: "ModifyArgs", method: "jump", line: 7 },
      { annotation: "ModifyReceiver", method: "attack", line: 10 }
    ]
  );
});

test("parseMixinSource resolves a method selector named by a static final String constant of the same file", () => {
  const source = `
@Mixin(PlayerEntity.class)
public abstract class PlayerMixin {
  private static final String TICK = "tick";
  static final String JUMP = "jump(I)V";
  public final static String RENDER = "render";

  @Inject(method = TICK, at = @At("HEAD"))
  private void onTick(CallbackInfo ci) {}

  @Inject(method = {JUMP, "attack", RENDER}, at = @At("HEAD"))
  private void onJump(CallbackInfo ci) {}
}
`;
  const result = parseMixinSource(source);

  assert.deepEqual(result.parseWarnings, []);
  assert.deepEqual(
    result.injections.map((entry) => ({ method: entry.method, line: entry.line })),
    [
      { method: "tick", line: 8 },
      { method: "jump(I)V", line: 11 },
      { method: "attack", line: 11 },
      { method: "render", line: 11 }
    ]
  );
});

test("parseMixinSource reads annotated and wrapped literal selector constants", () => {
  const source = `
@Mixin(PlayerEntity.class)
public abstract class PlayerMixin {
  @Unique private static final String TICK = "tick";
  @Unique @SuppressWarnings(")") private static final String JUMP =
      "jump(I)V";
  private static
      final String RENDER
      = "render"
      ;

  @Inject(method = {TICK, JUMP, RENDER}, at = @At("HEAD"))
  private void onMethods(CallbackInfo ci) {}
}
`;
  const result = parseMixinSource(source);

  assert.deepEqual(result.injections.map((entry) => entry.method), ["tick", "jump(I)V", "render"]);
  assert.deepEqual(result.parseWarnings, []);
});

test("parseMixinSource leaves escaped and text-block selector constants unread", () => {
  const source = String.raw`
@Mixin(PlayerEntity.class)
public abstract class PlayerMixin {
  private static final String ESCAPED = "ti\143k";
  private static final String TEXT_BLOCK = """
      tick
      """;

  @Inject(method = {ESCAPED, TEXT_BLOCK, "jump"}, at = @At("HEAD"))
  private void onMethods(CallbackInfo ci) {}
}
`;
  const result = parseMixinSource(source);

  assert.deepEqual(result.injections.map((entry) => entry.method), ["jump"]);
  assert.deepEqual(result.parseWarnings, [
    "Line 9: @Inject could not parse method array element (not a string literal).",
    "Line 9: @Inject could not parse method array element (not a string literal)."
  ]);
});

test("parseMixinSource leaves a method selector unread unless a same-file constant names one string literal", () => {
  const source = `
@Mixin(PlayerEntity.class)
public abstract class PlayerMixin {
  private static final String PREFIX = "ti";
  private static final String JOINED = PREFIX + "ck";
  private static final String COMPUTED = name();
  private final String INSTANCE = "jump";
  private static String MUTABLE = "jump";

  @Inject(method = Other.NAME, at = @At("HEAD"))
  private void onA(CallbackInfo ci) {}

  @Inject(method = PREFIX + "ck", at = @At("HEAD"))
  private void onB(CallbackInfo ci) {}

  @Inject(method = JOINED, at = @At("HEAD"))
  private void onC(CallbackInfo ci) {}

  @Inject(method = {COMPUTED, INSTANCE, MUTABLE, FROM_ELSEWHERE}, at = @At("HEAD"))
  private void onD(CallbackInfo ci) {}
}
`;
  const result = parseMixinSource(source);

  assert.deepEqual(result.injections, []);
  assert.deepEqual(result.parseWarnings, [
    "Line 10: @Inject could not parse method attribute (not a string literal).",
    "Line 13: @Inject could not parse method attribute (not a string literal).",
    "Line 16: @Inject could not parse method attribute (not a string literal).",
    "Line 19: @Inject could not parse method array element (not a string literal).",
    "Line 19: @Inject could not parse method array element (not a string literal).",
    "Line 19: @Inject could not parse method array element (not a string literal).",
    "Line 19: @Inject could not parse method array element (not a string literal)."
  ]);
});

test("parseMixinSource reads a selector constant only from the class that declares the injector", () => {
  const source = `
@Mixin(PlayerEntity.class)
public abstract class PlayerMixin {
  private static final String OUTER = "tick";

  @Inject(method = INNER, at = @At("HEAD"))
  private void onOuter(CallbackInfo ci) {}

  @Mixin(Other.class)
  abstract static class Nested {
    private static final String INNER = "jump";

    @Inject(method = OUTER, at = @At("HEAD"))
    private void onNested(CallbackInfo ci) {}

    @Inject(method = INNER, at = @At("HEAD"))
    private void onOwn(CallbackInfo ci) {}
  }

  static class Helper {
    static final String HELPER = "render";
  }

  @Inject(method = {HELPER, OUTER}, at = @At("HEAD"))
  private void onHelper(CallbackInfo ci) {}
}
`;
  const result = parseMixinSource(source);

  assert.deepEqual(
    result.injections.map((entry) => ({ method: entry.method, line: entry.line })),
    [
      { method: "jump", line: 16 },
      { method: "tick", line: 24 }
    ]
  );
  assert.deepEqual(result.parseWarnings, [
    "Line 6: @Inject could not parse method attribute (not a string literal).",
    "Line 13: @Inject could not parse method attribute (not a string literal).",
    "Line 24: @Inject could not parse method array element (not a string literal)."
  ]);
});

test("parseMixinSource takes no selector constant from text inside a string literal", () => {
  const source = `
@Mixin(PlayerEntity.class)
public abstract class PlayerMixin {
  private static final String NOTE = "static final String NAME = \\"tick\\";";
  String s = "static final String OTHER = " + ";";

  @Inject(method = {NAME, OTHER}, at = @At("HEAD"))
  private void onTick(CallbackInfo ci) {}
}
`;
  const result = parseMixinSource(source);

  assert.deepEqual(result.injections, []);
  assert.deepEqual(result.parseWarnings, [
    "Line 7: @Inject could not parse method array element (not a string literal).",
    "Line 7: @Inject could not parse method array element (not a string literal)."
  ]);
});

test("parseMixinSource leaves a selector constant declared twice with different values in one class unread", () => {
  const source = `
@Mixin(PlayerEntity.class)
public abstract class PlayerMixin {
  private static final String NAME = "tick";
  private static final String NAME = "jump";

  @Inject(method = NAME, at = @At("HEAD"))
  private void onTick(CallbackInfo ci) {}
}
`;
  const result = parseMixinSource(source);

  assert.deepEqual(result.injections, []);
  assert.deepEqual(result.parseWarnings, ["Line 7: @Inject could not parse method attribute (not a string literal)."]);
});

test("an injector retains its own points and multiline declaration once for a method array", () => {
  const result = parseMixinSource(`
@Mixin(Target.class)
class M {
  static final String CALL = "Lpkg/A;run(I)V";
  @Group(name="g")
  @Inject(method = {"one", "two"}, slice = @Slice(from = @At("NEW")),
          at = {@At(value = "INVOKE", target = CALL), @At("RETURN")})
  @SuppressWarnings(")")
  private void check(
      final @Nullable List<Map<String, X>> values, int n[],
      CallbackInfoReturnable<Boolean> ci, @Local int ignored) {}
}`);
  assert.equal(result.injectors?.length, 1);
  const [injector] = result.injectors!;
  assert.deepEqual(injector.selectors, ["one", "two"]);
  assert.deepEqual(injector.parameters, ["List", "int[]"]);
  assert.deepEqual(injector.points.map(p => [p.value, p.target]), [["INVOKE", "Lpkg/A;run(I)V"], ["RETURN", undefined]]);
  assert.equal(injector.optionalPoint, true);
  const grouped = parseMixinSource(`@Mixin(A.class) class B {
    @Inject(method="x", at=@At("HEAD")) @Group void handle(int x, CallbackInfo ci) {}
    @Surrogate void handle(CallbackInfo ci) {}
    @Inject(method="y", at=@At("HEAD")) void other(int x, CallbackInfo ci) {}
  }`);
  assert.equal(grouped.injectors?.[0].optionalPoint, true);
  assert.equal(grouped.injectors?.[0].parameters, undefined);
  assert.deepEqual(grouped.injectors?.[1].parameters, ["int"]);
});
