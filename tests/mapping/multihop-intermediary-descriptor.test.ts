/**
 * A Mojang -> Yarn exact-descriptor lookup across THREE separate mapping files:
 * the Mojang ProGuard client mappings (mojang <-> obfuscated), a tiny headed
 * `official intermediary`, and a tiny headed `intermediary named`. Tiny v2 stores
 * one descriptor per method row in the file's FIRST namespace, so the last hop's
 * record carries an intermediary-coordinate descriptor. `findMapping`'s strict
 * accepted-descriptor set only held the mojang, target and obfuscated forms, so the
 * one correct candidate was filtered out and the lookup answered not_found.
 *
 * The existing "accepts obfuscated-canonical descriptors on multi-hop paths" test
 * uses a single three-column tiny, which gives a DIRECT obfuscated->yarn edge and
 * never reaches this shape.
 */

import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  installGradleUserHomeIsolation,
  createLoomService,
  writeFabricLoomTinyCache,
  buildTestConfig,
  withCwd,
  createVersionServiceStub
} from "../helpers/mapping-service-fixtures.ts";

installGradleUserHomeIsolation();

const MAPPINGS_URL = "https://example.test/mappings/client.txt";

// mojang <-> obfuscated
const SPLIT_MOJANG_CLIENT_MAPPINGS = [
  "net.minecraft.core.BlockPos -> a:",
  "net.minecraft.core.Direction -> d:",
  "net.minecraft.world.level.pathfinder.Path -> g:",
  "net.minecraft.world.level.Level -> b:",
  "    4:4:boolean setBlock(net.minecraft.core.BlockPos) -> c",
  "    5:5:boolean rename(java.lang.String,net.minecraft.core.BlockPos) -> f",
  "    6:6:boolean faces(net.minecraft.core.Direction) -> e",
  "    7:7:java.nio.file.Path getFile(java.lang.String) -> h",
  "    9:9:boolean unlisted(int) -> c",
  "net.minecraft.Other -> i:",
  "    8:8:boolean other(net.minecraft.core.BlockPos) -> c"
].join("\n");

// obfuscated <-> intermediary, descriptors in official (obfuscated) coordinates.
const SPLIT_OFFICIAL_INTERMEDIARY_TINY = [
  "tiny\t2\t0\tofficial\tintermediary",
  "c\ta\tnet/minecraft/class_2338",
  "c\td\tnet/minecraft/class_2350",
  "c\tg\tnet/minecraft/class_11",
  "c\tb\tnet/minecraft/class_1937",
  "\tm\t(La;)Z\tc\tmethod_1725",
  "\tm\t(Ljava/lang/String;La;)Z\tf\tmethod_1726",
  "\tm\t(Ld;)Z\te\tmethod_1727",
  "\tm\t(Ljava/lang/String;)Ljava/nio/file/Path;\th\tmethod_1728"
].join("\n");

// intermediary <-> yarn, descriptors in INTERMEDIARY coordinates. class_2350 has no row
// here, so it cannot be projected into yarn.
const SPLIT_INTERMEDIARY_NAMED_TINY = [
  "tiny\t2\t0\tintermediary\tnamed",
  "c\tnet/minecraft/class_2338\tnet/minecraft/util/math/BlockPos",
  "c\tnet/minecraft/class_11\tnet/minecraft/entity/ai/pathing/Path",
  "c\tnet/minecraft/class_1937\tnet/minecraft/world/World",
  "\tm\t(Lnet/minecraft/class_2338;)Z\tmethod_1725\tsetBlockState",
  "\tm\t(Ljava/lang/String;Lnet/minecraft/class_2338;)Z\tmethod_1726\trenameAt",
  "\tm\t(Lnet/minecraft/class_2350;)Z\tmethod_1727\tfaces",
  "\tm\t(Ljava/lang/String;)Ljava/nio/file/Path;\tmethod_1728\tgetFile"
].join("\n");

test("two Tiny files describing the same target method yield one projected candidate", async () => {
  const { root, service } = await createLoomService("overlapping-tiny-method-", SPLIT_INTERMEDIARY_NAMED_TINY);
  const gradleUserHome = join(root, "user-home");
  try {
    await writeFabricLoomTinyCache(gradleUserHome, [
      "tiny\t2\t0\tofficial\tintermediary\tnamed",
      "c\ta\tnet/minecraft/class_2338\tnet/minecraft/util/math/BlockPos",
      "c\tb\tnet/minecraft/class_1937\tnet/minecraft/world/World",
      "\tm\t(La;)Z\tc\tmethod_1725\tsetBlockState"
    ].join("\n"));
    const query = {
      version: "1.21.10", sourceMapping: "intermediary", targetMapping: "yarn",
      owner: "net.minecraft.class_1937", name: "method_1725", descriptor: "(Lnet/minecraft/class_2338;)Z",
      projectPath: root, gradleUserHome
    } as const;
    for (const mapped of [
      await service.findMapping({ ...query, kind: "method", signatureMode: "exact" }),
      await service.resolveMethodMappingExact(query)
    ]) {
      assert.equal(mapped.status, "resolved", JSON.stringify(mapped.candidates));
      assert.equal(mapped.candidateCount, 1);
      assert.equal(mapped.resolvedSymbol?.descriptor, "(Lnet/minecraft/util/math/BlockPos;)Z");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an exact lookup cannot leave the requested owner and rejoin it on a later hop", async () => {
  const { service, root } = await createSplitMappingService("split-mapping-owner-");
  try {
    const mapped = await service.resolveMethodMappingExact({
      version: "1.21.10", sourceMapping: "mojang", targetMapping: "intermediary", projectPath: root,
      owner: "net.minecraft.world.level.Level", name: "other", descriptor: "(Lnet/minecraft/core/BlockPos;)Z"
    });
    assert.equal(mapped.status, "not_found", JSON.stringify(mapped.resolvedSymbol));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an exact obfuscated method with mixed JDK and Minecraft types returns its proven Mojang descriptor", async () => {
  const { service, root } = await createSplitMappingService("mixed-mojang-descriptor-");
  try {
    const mapped = await service.resolveMethodMappingExact({
      version: "1.21.10", sourceMapping: "obfuscated", targetMapping: "mojang", projectPath: root,
      owner: "b", name: "f", descriptor: "(Ljava/lang/String;La;)Z"
    });
    assert.equal(mapped.status, "resolved", JSON.stringify(mapped.candidates));
    assert.equal(mapped.resolvedSymbol?.descriptor, "(Ljava/lang/String;Lnet/minecraft/core/BlockPos;)Z");
    const reverse = {
      version: "1.21.10", sourceMapping: "mojang", targetMapping: "obfuscated", projectPath: root,
      owner: "net.minecraft.world.level.Level", name: "rename"
    } as const;
    const back = await service.resolveMethodMappingExact({ ...reverse, descriptor: "(Ljava/lang/String;Lnet/minecraft/core/BlockPos;)Z" });
    assert.equal(back.status, "resolved");
    assert.equal(back.resolvedSymbol?.symbol, "b.f(Ljava/lang/String;La;)Z");
    const wrong = await service.resolveMethodMappingExact({ ...reverse, descriptor: "(Ljava/lang/String;I)Z" });
    assert.equal(wrong.resolved, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an exact lookup into Mojang names keeps JDK types that no mapping lists", async () => {
  const { service, root } = await createSplitMappingService("jdk-descriptor-");
  try {
    for (const [sourceMapping, owner, name, pos] of [
      ["intermediary", "net.minecraft.class_1937", "method_1726", "net/minecraft/class_2338"],
      ["yarn", "net.minecraft.world.World", "renameAt", "net/minecraft/util/math/BlockPos"]
    ] as const) {
      const query = { version: "1.21.10", sourceMapping, targetMapping: "mojang", projectPath: root, owner, name } as const;
      const mapped = await service.resolveMethodMappingExact({ ...query, descriptor: `(Ljava/lang/String;L${pos};)Z` });
      assert.equal(mapped.status, "resolved", JSON.stringify(mapped.warnings));
      assert.equal(mapped.resolvedSymbol?.name, "rename");
      assert.equal(mapped.resolvedSymbol?.descriptor, "(Ljava/lang/String;Lnet/minecraft/core/BlockPos;)Z");
      const strict = await service.lookupMethodStrict({ ...query, descriptor: `(Ljava/lang/String;L${pos};)Z` });
      assert.equal(strict.candidate?.name, "rename");
      const wrong = await service.resolveMethodMappingExact({ ...query, descriptor: `(Ljava/lang/Object;L${pos};)Z` });
      assert.equal(wrong.status, "mapping_unavailable");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a symbol check counts a method listed by two Tiny files once, whichever loads first", async () => {
  for (const reversed of [false, true]) {
    const { service, root } = await createSplitMappingService("two-file-symbol-");
    try {
      if (reversed) {
        const loomDir = join(root, ".gradle", "loom-cache", "1.21.10");
        await writeFile(join(loomDir, "mappings.tiny"), SPLIT_INTERMEDIARY_NAMED_TINY);
        await writeFile(join(loomDir, "yarn-mappings.tiny"), SPLIT_OFFICIAL_INTERMEDIARY_TINY);
      }
      const query = {
        version: "1.21.10", sourceMapping: "intermediary", projectPath: root,
        kind: "method", owner: "net.minecraft.class_1937", name: "method_1725"
      } as const;
      for (const signature of [
        { signatureMode: "name-only" },
        { signatureMode: "exact", descriptor: "(Lnet/minecraft/class_2338;)Z" }
      ] as const) {
        const checked = await service.checkSymbolExists({ ...query, ...signature });
        assert.equal(checked.status, "resolved", JSON.stringify(checked.candidates));
        assert.equal(checked.candidateCount, 1);
        assert.equal(checked.resolvedSymbol?.descriptor, "(Lnet/minecraft/class_2338;)Z");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("class member tables list each method once and never borrow the name of an overload", async () => {
  const names = {
    obfuscated: "b", mojang: "net.minecraft.world.level.Level",
    intermediary: "net.minecraft.class_1937", yarn: "net.minecraft.world.World"
  } as const;
  const listed = [
    ["e", "faces", "method_1727", "faces"],
    ["h", "getFile", "method_1728", "getFile"],
    ["f", "rename", "method_1726", "renameAt"],
    ["c", "setBlock", "method_1725", "setBlockState"]
  ];
  const { service, root } = await createSplitMappingService("member-table-");
  const gradleUserHome = join(root, "user-home");
  try {
    await writeFabricLoomTinyCache(gradleUserHome, SPLIT_OFFICIAL_INTERMEDIARY_TINY);
    await writeFabricLoomTinyCache(gradleUserHome, SPLIT_INTERMEDIARY_NAMED_TINY, "1.21.10", "yarn-mappings.tiny");
    for (const classNameMapping of ["obfuscated", "mojang", "intermediary", "yarn"] as const) {
      const table = await service.getClassApiMatrix({
        version: "1.21.10", className: names[classNameMapping], classNameMapping, includeKinds: ["method"], gradleUserHome
      });
      const inTiny = classNameMapping === "intermediary" || classNameMapping === "yarn";
      assert.deepEqual(
        table.rows.map((row) => [row.obfuscated?.name, row.mojang?.name, row.intermediary?.name, row.yarn?.name])
          .sort((left, right) => String(left[1]).localeCompare(String(right[1]))),
        inTiny ? listed : [...listed, ["c", "unlisted", undefined, undefined]],
        classNameMapping
      );
      assert.equal(table.ambiguousRowCount, undefined);
    }
    const short = await service.getClassApiMatrix({
      version: "1.21.10", className: "Level", classNameMapping: "mojang", gradleUserHome
    });
    const full = await service.getClassApiMatrix({
      version: "1.21.10", className: names.mojang, classNameMapping: "mojang", gradleUserHome
    });
    assert.equal(short.className, names.mojang);
    assert.deepEqual(short.classIdentity, names);
    assert.equal(short.rowCount, 6);
    assert.deepEqual(short.rows, full.rows);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a Yarn descriptor names a class that the file lists without an intermediary name", async () => {
  const { service, root } = await createSplitMappingService("yarn-only-class-");
  const gradleUserHome = join(root, "user-home");
  try {
    await writeFabricLoomTinyCache(gradleUserHome, [
      "tiny\t2\t0\tofficial\tintermediary\tnamed",
      "c\ta\tnet/minecraft/class_1\tnet/minecraft/util/Holder",
      "\tm\t()Lb;\tg\tmethod_1\tget",
      "c\tb\t\tnet/minecraft/util/Result"
    ].join("\n"), "1.21.4");
    for (const descriptor of [undefined, "()Lnet/minecraft/util/Result;"]) {
      const result = await service.checkSymbolExists({
        version: "1.21.4", kind: "method", owner: "net.minecraft.util.Holder", name: "get", descriptor,
        signatureMode: descriptor ? "exact" : "name-only", sourceMapping: "yarn", gradleUserHome
      });
      assert.equal(result.resolvedSymbol?.descriptor, "()Lnet/minecraft/util/Result;");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const MOJANG_DESCRIPTOR = "(Lnet/minecraft/core/BlockPos;)Z";

async function createSplitMappingService(prefix: string, clientMappings = SPLIT_MOJANG_CLIENT_MAPPINGS) {
  const { MappingService } = await import("../../src/mapping-service.ts");
  const root = await mkdtemp(join(tmpdir(), prefix));
  const config = buildTestConfig(root, { sourceRepos: [] });
  const loomDir = join(root, ".gradle", "loom-cache", "1.21.10");
  await mkdir(loomDir, { recursive: true });
  await writeFile(join(loomDir, "mappings.tiny"), `${SPLIT_OFFICIAL_INTERMEDIARY_TINY}\n`, "utf8");
  await writeFile(join(loomDir, "yarn-mappings.tiny"), `${SPLIT_INTERMEDIARY_NAMED_TINY}\n`, "utf8");

  const fetchStub = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === MAPPINGS_URL) {
      return new Response(clientMappings, { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  return {
    root,
    service: new MappingService(config, createVersionServiceStub(MAPPINGS_URL), fetchStub)
  };
}

test("MappingService findMapping signatureMode=exact resolves mojang->yarn across separate mapping files", async () => {
  const { root, service } = await createSplitMappingService("split-mapping-files-");
  try {
    const mapped = await withCwd(root, () =>
      service.findMapping({
        version: "1.21.10",
        kind: "method",
        owner: "net.minecraft.world.level.Level",
        name: "setBlock",
        descriptor: MOJANG_DESCRIPTOR,
        sourceMapping: "mojang",
        targetMapping: "yarn",
        signatureMode: "exact"
      })
    );

    assert.equal(
      mapped.status,
      "resolved",
      `expected a resolved mojang->yarn lookup, got ${JSON.stringify(mapped)}`
    );
    assert.equal(mapped.resolvedSymbol?.name, "setBlockState");
    assert.equal(mapped.resolvedSymbol?.owner, "net.minecraft.world.World");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("MappingService resolveMethodMappingExact resolves mojang->yarn across separate mapping files", async () => {
  const { root, service } = await createSplitMappingService("split-mapping-files-exact-");
  try {
    const mapped = await withCwd(root, () =>
      service.resolveMethodMappingExact({
        version: "1.21.10",
        owner: "net.minecraft.world.level.Level",
        name: "setBlock",
        descriptor: MOJANG_DESCRIPTOR,
        sourceMapping: "mojang",
        targetMapping: "yarn"
      })
    );

    assert.equal(
      mapped.status,
      "resolved",
      `expected a resolved mojang->yarn lookup, got ${JSON.stringify(mapped)}`
    );
    assert.equal(mapped.resolvedSymbol?.name, "setBlockState");
    assert.equal(mapped.resolvedSymbol?.owner, "net.minecraft.world.World");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The method's descriptor names a Minecraft class that is renamed in every namespace, so
// each namespace has its own descriptor form. The answer must state the descriptor in the
// TARGET namespace, matching its target owner and name, never a form from a hop on the way.
const TARGET_METHODS = [
  {
    targetMapping: "intermediary",
    owner: "net.minecraft.class_1937",
    name: "method_1725",
    descriptor: "(Lnet/minecraft/class_2338;)Z"
  },
  {
    targetMapping: "yarn",
    owner: "net.minecraft.world.World",
    name: "setBlockState",
    descriptor: "(Lnet/minecraft/util/math/BlockPos;)Z"
  }
] as const;

for (const expected of TARGET_METHODS) {
  for (const api of ["findMapping", "resolveMethodMappingExact"] as const) {
    test(`MappingService ${api} answers a mojang->${expected.targetMapping} method with the ${expected.targetMapping} descriptor`, async () => {
      const { root, service } = await createSplitMappingService(`split-mapping-descriptor-${api}-`);
      try {
        const query = {
          version: "1.21.10",
          owner: "net.minecraft.world.level.Level",
          name: "setBlock",
          descriptor: MOJANG_DESCRIPTOR,
          sourceMapping: "mojang",
          targetMapping: expected.targetMapping
        } as const;
        const mapped = await withCwd(root, () =>
          api === "findMapping"
            ? service.findMapping({ ...query, kind: "method", signatureMode: "exact" })
            : service.resolveMethodMappingExact(query)
        );

        assert.equal(mapped.status, "resolved", `expected a resolved lookup, got ${JSON.stringify(mapped)}`);
        assert.equal(mapped.resolvedSymbol?.owner, expected.owner);
        assert.equal(mapped.resolvedSymbol?.name, expected.name);
        assert.equal(mapped.resolvedSymbol?.descriptor, expected.descriptor);
        assert.equal(mapped.resolvedSymbol?.symbol, `${expected.owner}.${expected.name}${expected.descriptor}`);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
}

async function lookupMojangToYarn(
  api: "findMapping" | "resolveMethodMappingExact",
  name: string,
  descriptor: string
) {
  const { root, service } = await createSplitMappingService(`split-mapping-descriptor-${api}-${name}-`);
  try {
    const query = {
      version: "1.21.10",
      owner: "net.minecraft.world.level.Level",
      name,
      descriptor,
      sourceMapping: "mojang",
      targetMapping: "yarn"
    } as const;
    return await withCwd(root, () =>
      api === "findMapping"
        ? service.findMapping({ ...query, kind: "method", signatureMode: "exact" })
        : service.resolveMethodMappingExact(query)
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

for (const api of ["findMapping", "resolveMethodMappingExact"] as const) {
  test(`MappingService ${api} restates a descriptor that also names a JDK class in the target namespace`, async () => {
    const mapped = await lookupMojangToYarn(
      api,
      "rename",
      "(Ljava/lang/String;Lnet/minecraft/core/BlockPos;)Z"
    );

    assert.equal(mapped.status, "resolved", `expected a resolved lookup, got ${JSON.stringify(mapped)}`);
    assert.equal(mapped.resolvedSymbol?.name, "renameAt");
    assert.equal(mapped.resolvedSymbol?.descriptor, "(Ljava/lang/String;Lnet/minecraft/util/math/BlockPos;)Z");
    assert.equal(
      mapped.resolvedSymbol?.symbol,
      "net.minecraft.world.World.renameAt(Ljava/lang/String;Lnet/minecraft/util/math/BlockPos;)Z"
    );
  });

  test(`MappingService ${api} keeps the stored descriptor when a renamed class in it cannot be projected`, async () => {
    // Direction is renamed on the way (d, class_2350) but has no yarn name, so restating
    // the descriptor would put the Mojang name inside a yarn answer.
    const mapped = await lookupMojangToYarn(api, "faces", "(Lnet/minecraft/core/Direction;)Z");

    assert.equal(mapped.status, "resolved", `expected a resolved lookup, got ${JSON.stringify(mapped)}`);
    assert.equal(mapped.resolvedSymbol?.name, "faces");
    assert.equal(mapped.resolvedSymbol?.descriptor, "(Lnet/minecraft/class_2350;)Z");
  });
}

// java.nio.file.Path shares its simple name with Minecraft's pathfinding Path. A class
// in a descriptor is only translated through a qualified match, so the JDK type must stay
// as written in every namespace instead of turning into the Minecraft class.
const JDK_PATH_DESCRIPTOR = "(Ljava/lang/String;)Ljava/nio/file/Path;";
const GET_FILE_TARGETS = [
  { targetMapping: "obfuscated", owner: "b", name: "h" },
  { targetMapping: "intermediary", owner: "net.minecraft.class_1937", name: "method_1728" },
  { targetMapping: "yarn", owner: "net.minecraft.world.World", name: "getFile" }
] as const;

for (const expected of GET_FILE_TARGETS) {
  for (const api of ["findMapping", "resolveMethodMappingExact"] as const) {
    test(`MappingService ${api} leaves a JDK class that shares a Minecraft class's simple name unchanged (mojang->${expected.targetMapping})`, async () => {
      const { root, service } = await createSplitMappingService(`split-mapping-jdk-path-${api}-`);
      try {
        const query = {
          version: "1.21.10",
          owner: "net.minecraft.world.level.Level",
          name: "getFile",
          descriptor: JDK_PATH_DESCRIPTOR,
          sourceMapping: "mojang",
          targetMapping: expected.targetMapping
        } as const;
        const mapped = await withCwd(root, () =>
          api === "findMapping"
            ? service.findMapping({ ...query, kind: "method", signatureMode: "exact" })
            : service.resolveMethodMappingExact(query)
        );

        assert.equal(mapped.status, "resolved", `expected a resolved lookup, got ${JSON.stringify(mapped)}`);
        assert.equal(mapped.resolvedSymbol?.owner, expected.owner);
        assert.equal(mapped.resolvedSymbol?.name, expected.name);
        assert.equal(mapped.resolvedSymbol?.descriptor, JDK_PATH_DESCRIPTOR);
        assert.equal(mapped.resolvedSymbol?.symbol, `${expected.owner}.${expected.name}${JDK_PATH_DESCRIPTOR}`);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
}

test("a method keeps its overload on every hop", async () => {
  const { service, root } = await createSplitMappingService("overload-hops-", [
    "net.minecraft.Gui -> b:",
    "    1:1:void draw(int) -> k",
    "    2:2:void draw(long) -> l",
    "    3:3:void center(int) -> l",
    "    4:4:void start(int) -> m",
    "    5:5:void start(long) -> n",
    "    6:6:void stop(int) -> n",
    "    7:7:void use(net.minecraft.Tool) -> x",
    "net.minecraft.Tool -> t:"
  ].join("\n"));
  const gradleUserHome = join(root, "user-home");
  try {
    // start(int) has no row, but shares its descriptor with a row that its overload's name leads to.
    // Two classes share the name class_2, so its descriptor has no obfuscated form.
    await writeFabricLoomTinyCache(gradleUserHome, [
      "tiny\t2\t0\tofficial\tintermediary",
      "c\tb\tnet/minecraft/class_1",
      "\tm\t(I)V\tk\tmethod_1",
      "\tm\t(I)V\tl\tmethod_2",
      "\tm\t(I)V\tn\tmethod_3",
      "\tm\t(Lt;)V\tx\tmethod_4",
      "c\tt\tnet/minecraft/class_2",
      "c\tu\tnet/minecraft/class_2"
    ].join("\n"));
    const query = {
      version: "1.21.10", sourceMapping: "mojang", targetMapping: "intermediary",
      owner: "net.minecraft.Gui", descriptor: "(I)V", gradleUserHome
    } as const;
    for (const [name, expected] of [["draw", "method_1"], ["center", "method_2"], ["stop", "method_3"], ["start", undefined]] as const) {
      assert.equal((await service.resolveMethodMappingExact({ ...query, name })).resolvedSymbol?.name, expected, name);
    }
    const shared = await service.resolveMethodMappingExact({
      ...query, sourceMapping: "intermediary", targetMapping: "mojang",
      owner: "net.minecraft.class_1", name: "method_4", descriptor: "(Lnet/minecraft/class_2;)V"
    });
    assert.equal(shared.resolvedSymbol?.name, "use");
    const table = await service.getClassApiMatrix({
      version: "1.21.10", className: "net.minecraft.Gui", classNameMapping: "mojang", includeKinds: ["method"], gradleUserHome
    });
    assert.deepEqual(
      table.rows.map((row) => [row.mojang?.name, row.mojang?.descriptor, row.intermediary?.name])
        .filter(([, descriptor]) => descriptor === "(I)V").sort(),
      [["center", "(I)V", "method_2"], ["draw", "(I)V", "method_1"], ["start", "(I)V", undefined], ["stop", "(I)V", "method_3"]]
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("without a hierarchy a listed bridge rules out an overload but a plain override can still match", async () => {
  const { service, root } = await createSplitMappingService("bridge-hops-", [
    "net.minecraft.Task -> b:",
    "    1:1:void handle(net.minecraft.Child) -> h",
    "    2:2:void handle(net.minecraft.Parent) -> h",
    "    3:3:void start(net.minecraft.Child) -> p",
    "    4:4:void stop(net.minecraft.Parent) -> p",
    "    5:5:void start(net.minecraft.Parent) -> q",
    "    6:6:void register(net.minecraft.Child) -> s",
    "    7:7:void addPlayer(net.minecraft.Parent) -> s",
    "net.minecraft.Child -> c:",
    "net.minecraft.Parent -> d:"
  ].join("\n"));
  const gradleUserHome = join(root, "user-home");
  try {
    // The bridge of run(Child) is q. No bridge of register(Child) competes with addPlayer(Parent).
    await writeFabricLoomTinyCache(gradleUserHome, [
      "tiny\t2\t0\tofficial\tintermediary\tnamed",
      "c\tb\tnet/minecraft/class_1\tyarn/Task",
      "\tm\t(Lc;)V\th\tmethod_1\tapply",
      "\tm\t(Lc;)V\tp\tmethod_2\trun",
      "\tm\t(Lc;)V\ts\tmethod_3\taddPlayer",
      "c\tc\tnet/minecraft/class_2\tyarn/Child",
      "c\td\tnet/minecraft/class_3\tyarn/Parent"
    ].join("\n"));
    const unreadable = async () => { throw new Error("offline"); };
    for (const [name, expected] of [["apply", "handle"], ["addPlayer", "addPlayer"], ["run", undefined]] as const) {
      const query = {
        version: "1.21.10", sourceMapping: "yarn", targetMapping: "mojang",
        owner: "yarn.Task", name, descriptor: "(Lyarn/Parent;)V", gradleUserHome
      } as const;
      for (const reader of [undefined, unreadable]) {
        const strict = await service.resolveMethodMappingExact(query, reader);
        const ordinary = await service.findMapping({ ...query, kind: "method", signatureMode: "exact" }, reader);
        assert.equal(strict.resolvedSymbol?.name, expected, `strict ${name}`);
        assert.equal(ordinary.resolvedSymbol?.name, expected, `default ${name}`);
        if (reader && name === "addPlayer") {
          assert.ok(strict.warnings.some(w => w.includes("offline")));
          assert.ok(ordinary.warnings.some(w => w.includes("offline")));
        }
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
