import assert from "node:assert/strict";
import test from "node:test";

import { parseMixinSource } from "../../src/mixin-parser.ts";
import { validateParsedMixin } from "../../src/mixin-validator.ts";
import { makeTargetMembers } from "../helpers/mixin-validator-fixtures.ts";
import { ACCESSOR_CASES, INVOKER_CASES } from "./mixin-parser-fixtures.ts";

test("constructor invokers keep the target-specific name when a class cannot be checked", () => {
  const parsed = parseMixinSource(`@Mixin({example.Dialog.class, View.class})
interface Factory {
  @Invoker static Dialog newDialog() { throw new AssertionError(); }
}`);
  const result = validateParsedMixin(parsed, new Map([["View", makeTargetMembers("View", { methods: ["dialog"] })]]), []);
  assert.deepEqual(result.resolvedMembers?.map(m => [m.name, m.status]), [["<init>", "skipped"], ["dialog", "resolved"]]);
});

test("new and create infer constructors per target and otherwise follow invoker naming rules", () => {
  const parsed = parseMixinSource(`@Mixin({net.minecraft.ui.View.class, Dialog.class})
interface Factory {
  @Invoker static View createView() { throw new AssertionError(); }
  @Invoker()
  static View newView_$md42() { throw new AssertionError(); }
  @Invoker void createMenu();
  @Invoker void newURL();
  @Invoker("createView") void createView(int n);
  @Accessor int createTab();
  @Accessor int newView();
}`);
  const result = validateParsedMixin(parsed, new Map([
    ["net.minecraft.ui.View", makeTargetMembers("net.minecraft.ui.View", {
      constructors: ["<init>"], methods: ["createMenu", "URL", "createView"], fields: ["createTab", "newView"]
    })],
    ["Dialog", makeTargetMembers("Dialog", {
      methods: ["view", "menu", "URL", "createView"], fields: ["createTab", "newView"]
    })]
  ]), []);
  assert.deepEqual(result.issues.map(i => i.target), ["net.minecraft.ui.View#menu"]);
  assert.deepEqual(result.resolvedMembers?.slice(0, 4).map(m => m.resolvedTo), [
    "net.minecraft.ui.View#<init>", "Dialog#view", "net.minecraft.ui.View#<init>", "Dialog#view"
  ]);
});

test("accessors and invokers strip the generated suffix before testing the whole inferred name for uppercase", () => {
  const parsed = parseMixinSource(`@Mixin(Example.class)
interface Access {
  @Accessor void setY_LIMIT_2(int value);
  @Accessor int getY();
  @Accessor String getNBTValue();
  @Accessor boolean isREADY_$md$123();
  @Invoker void invokeReset_$md();
  @Invoker void callIOStream_$md42();
  @Accessor("Y_$md") int getExplicit();
  @Accessor int getlowercase();
}`);
  assert.deepEqual(parsed.accessors.map(entry => entry.targetName),
    ["Y_LIMIT_2", "Y", "nBTValue", "READY", "reset", "iOStream", "Y_$md", "getlowercase"]);
});

test("parseMixinSource parses @Accessor declarations across target inference variants", () => {
  for (const testCase of ACCESSOR_CASES) {
    const result = parseMixinSource(testCase.source);

    assert.equal(result.accessors.length, 1, `${testCase.name}: accessor count`);
    assert.deepEqual(
      {
        annotation: result.accessors[0].annotation,
        name: result.accessors[0].name,
        targetName: result.accessors[0].targetName
      },
      testCase.entry,
      `${testCase.name}: accessor entry`
    );
    if (testCase.warningCount !== undefined) {
      assert.equal(result.parseWarnings.length, testCase.warningCount, `${testCase.name}: warnings`);
    }
  }
});

test("parseMixinSource parses @Invoker declarations across explicit and inferred targets", () => {
  for (const testCase of INVOKER_CASES) {
    const result = parseMixinSource(testCase.source);

    assert.equal(result.accessors.length, 1, `${testCase.name}: invoker count`);
    assert.deepEqual(
      {
        annotation: result.accessors[0].annotation,
        name: result.accessors[0].name,
        targetName: result.accessors[0].targetName
      },
      testCase.entry,
      `${testCase.name}: invoker entry`
    );
  }
});

test("parseMixinSource parses consecutive same-line accessor declarations and following members", () => {
  const accessorResult = parseMixinSource(`
@Mixin(Minecraft.class)
public interface MinecraftAccessor {
  @Accessor("pausePartialTick") float getPausePartialTick();
  @Accessor("fps") int getFps();
}
`);
  assert.deepEqual(
    accessorResult.accessors.map((a) => ({ name: a.name, targetName: a.targetName })),
    [
      { name: "getPausePartialTick", targetName: "pausePartialTick" },
      { name: "getFps", targetName: "fps" }
    ]
  );
  assert.equal(accessorResult.parseWarnings.length, 0);

  const invokerResult = parseMixinSource(`
@Mixin(Minecraft.class)
public abstract class MinecraftMixin {
  @Invoker("dropItem") void callDropItem(boolean all);
  @Shadow int fps;
}
`);
  assert.deepEqual(
    invokerResult.accessors.map((a) => ({ name: a.name, targetName: a.targetName })),
    [{ name: "callDropItem", targetName: "dropItem" }]
  );
  assert.deepEqual(
    invokerResult.shadows.map((s) => ({ kind: s.kind, name: s.name })),
    [{ kind: "field", name: "fps" }]
  );
  assert.equal(invokerResult.parseWarnings.length, 0);
});

test("parseMixinSource ends a wrapped @Accessor at its real closing parenthesis, not one inside a string", () => {
  const source = `
@Mixin(PlayerEntity.class)
public interface PlayerAccessor {
  @Accessor(
      value = "weird(name"
  )
  int getX();

  @Accessor("y") int getY();
}
`;
  const result = parseMixinSource(source);

  assert.deepEqual(result.parseWarnings, []);
  assert.deepEqual(
    result.accessors.map((entry) => ({ name: entry.name, targetName: entry.targetName })),
    [
      { name: "getX", targetName: "weird(name" },
      { name: "getY", targetName: "y" }
    ]
  );
});

test("parseMixinSource reads a declaration on the closing line of a wrapped @Accessor or @Invoker", () => {
  const source = `
@Mixin(Foo.class)
public interface FooAccessor {
  @Accessor(
      "present"
  ) int getPresent();
  @Accessor("missing") int getMissing();
  @Invoker(
      "run"
  ) void callRun();
  @Invoker("stop") void callStop();
  @Accessor(
      "after"
  )
  int getAfter();
  @Accessor("last") int getLast();
}
`;
  const result = parseMixinSource(source);

  assert.deepEqual(result.parseWarnings, []);
  assert.deepEqual(
    result.accessors.map((entry) => ({
      annotation: entry.annotation,
      name: entry.name,
      targetName: entry.targetName,
      line: entry.line
    })),
    [
      { annotation: "Accessor", name: "getPresent", targetName: "present", line: 4 },
      { annotation: "Accessor", name: "getMissing", targetName: "missing", line: 7 },
      { annotation: "Invoker", name: "callRun", targetName: "run", line: 8 },
      { annotation: "Invoker", name: "callStop", targetName: "stop", line: 11 },
      { annotation: "Accessor", name: "getAfter", targetName: "after", line: 12 },
      { annotation: "Accessor", name: "getLast", targetName: "last", line: 16 }
    ]
  );
});
