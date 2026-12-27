import assert from "node:assert/strict";
import test from "node:test";

import { declarationClassNames } from "../../src/source/class-source.ts";

function namesOf(content: string): Array<[string, string | undefined]> {
  return declarationClassNames("a/b/Outer.java", content, "a.b.").map((entry) => [entry.symbolName, entry.className]);
}

test("member types take their enclosing type's binary name and members their declaring type's", () => {
  const content = [
    "package a.b;",
    "public class Outer {",
    "  int top;",
    "  public static class Mid {",
    "    static class Inner {",
    "      void deep() {}",
    "    }",
    "  }",
    "  interface Api {",
    "    void call();",
    "  }",
    "  void after() {}",
    "}",
    "class Second {",
    "  enum Mode {",
    "    ON,",
    "    OFF;",
    "    int code() { return 0; }",
    "  }",
    "}",
    ""
  ].join("\n");
  assert.deepEqual(namesOf(content), [
    ["Outer", "a.b.Outer"],
    ["top", "a.b.Outer"],
    ["Mid", "a.b.Outer$Mid"],
    ["Inner", "a.b.Outer$Mid$Inner"],
    ["deep", "a.b.Outer$Mid$Inner"],
    ["Api", "a.b.Outer$Api"],
    ["call", "a.b.Outer$Api"],
    ["after", "a.b.Outer"],
    ["Second", "a.b.Second"],
    ["Mode", "a.b.Second$Mode"],
    ["code", "a.b.Second$Mode"]
  ]);
  const second = declarationClassNames("a/b/Outer.java", content, "a.b.").find((entry) => entry.symbolName === "Mode");
  assert.equal(second?.topLevelClassName, "a.b.Second");
});

test("record components belong to their record", () => {
  const content = "package a.b;\npublic class Outer {\n  record Pair(int left, int right) {\n    int sum() { return left + right; }\n  }\n}\n";
  const names = Object.fromEntries(namesOf(content));
  assert.equal(names.Pair, "a.b.Outer$Pair");
  assert.equal(names.left, "a.b.Outer$Pair");
  assert.equal(names.right, "a.b.Outer$Pair");
  assert.equal(names.sum, "a.b.Outer$Pair");
});

test("a record component with its record's name leaves every declaration named", () => {
  const content = "package a.b;\npublic class Outer {\n  record a(String a, long b) {}\n  class c {}\n}\n";
  assert.deepEqual(namesOf(content), [
    ["Outer", "a.b.Outer"],
    ["a", "a.b.Outer$a"],
    ["a", "a.b.Outer$a"],
    ["b", "a.b.Outer$a"],
    ["c", "a.b.Outer$c"]
  ]);
});

test("types and members inside method bodies, anonymous classes and enum constant bodies stay unnamed", () => {
  const content = [
    "package a.b;",
    "public class Outer {",
    "  void work() {",
    "    class Local {",
    "      int field;",
    "    }",
    "  }",
    "  Runnable task = new Runnable() {",
    "    public void run() {}",
    "    class InAnonymous {}",
    "  };",
    "  enum Shape {",
    "    ROUND {",
    "      int corners() { return 0; }",
    "    };",
    "    int sides() { return 1; }",
    "  }",
    "  static {",
    "    class InInit {}",
    "  }",
    "  int kept;",
    "}",
    ""
  ].join("\n");
  const names = Object.fromEntries(namesOf(content));
  assert.equal(names.Local, undefined);
  assert.equal(names.field, undefined);
  assert.equal(names.run, undefined);
  assert.equal(names.InAnonymous, undefined);
  assert.equal(names.corners, undefined);
  assert.equal(names.InInit, undefined);
  assert.equal(names.sides, "a.b.Outer$Shape");
  assert.equal(names.kept, "a.b.Outer", "a named body is followed again after the unnamed blocks close");
});

test("braces in comments, strings and annotation arguments do not move the nesting", () => {
  const content = [
    "package a.b;",
    "@Marker({\"x\"})",
    "public class Outer {",
    "  // a stray } in a comment",
    "  String brace = \"{\";",
    "  @Marker({1, 2}) static class Inner {",
    "    char open = '{';",
    "  }",
    "  int last;",
    "}",
    ""
  ].join("\n");
  const names = Object.fromEntries(namesOf(content));
  assert.equal(names.Inner, "a.b.Outer$Inner");
  assert.equal(names.open, "a.b.Outer$Inner");
  assert.equal(names.last, "a.b.Outer");
});

test("a type named in an annotation argument before its own declaration keeps the outer members with the outer type", () => {
  const content = [
    "package a.b;",
    "public class Outer {",
    "  @Mark(Inner.class) static class Inner {",
    "    int innerField;",
    "  }",
    "  int outerField;",
    "  @interface Tag {}",
    "  @Mark(value = Rec.class) record Rec(int part) {}",
    "  int lastField;",
    "}",
    ""
  ].join("\n");
  const names = Object.fromEntries(namesOf(content));
  assert.equal(names.Inner, "a.b.Outer$Inner");
  assert.equal(names.innerField, "a.b.Outer$Inner");
  assert.equal(names.outerField, "a.b.Outer");
  assert.equal(names.Tag, "a.b.Outer$Tag");
  assert.equal(names.Rec, "a.b.Outer$Rec");
  assert.equal(names.part, "a.b.Outer$Rec");
  assert.equal(names.lastField, "a.b.Outer");
});

test("a type whose body never opens before the next declaration leaves the whole file unnamed", () => {
  // The stray ")" leaves the "{" after it outside the parentheses the name was
  // read in, so the walker never sees Broken's body open and cannot tell
  // whose member `after` is.
  const content = [
    "package a.b;",
    "public class Outer {",
    "  static class Broken extends Base) {",
    "    int inner;",
    "  }",
    "  int after;",
    "}",
    ""
  ].join("\n");
  assert.deepEqual(namesOf(content).filter(([, className]) => className !== undefined), []);
});
