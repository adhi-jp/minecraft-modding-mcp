import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { WorkspaceMappingService } from "../../src/workspace-mapping-service.ts";
import { withGradleUserHome } from "../helpers/env.ts";

async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "dependency-build-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, ".gradle");
  const service = new WorkspaceMappingService();
  return {
    root,
    modules: join(home, "caches/modules-2/files-2.1"),
    detect: (group: string, name: string) =>
      withGradleUserHome(home, () => service.detectDependencyVersion(root, group, name))
  };
}

test("an exact dependency declaration takes precedence over modules-2 after conventional properties", async (t) => {
  const { root, modules, detect } = await workspace(t);
  const group = "net.fabricmc.fabric-api";
  await mkdir(join(modules, group, "fabric-api", "0.120.0"), { recursive: true });
  const properties = join(root, "gradle.properties");
  await writeFile(properties, "fabric_version=0.138.3+1.21.10\n");
  await writeFile(join(root, "build.gradle"), [
    "dependencies {",
    '  // modImplementation "net.fabricmc.fabric-api:fabric-api:0.1"',
    '  modImplementation "other.group:fabric-api:0.2"',
    '  modImplementation "net.fabricmc.fabric-api:fabric-api-extra:0.3"',
    '  modImplementation "net.fabricmc.fabric-api:fabric-api:${project.fabric_version}"',
    "}"
  ].join("\n"));
  const fromScript = await detect(group, "fabric-api");
  assert.ok(fromScript.resolved);
  assert.equal(fromScript.version, "0.138.3+1.21.10");
  assert.match(fromScript.source, /build\.gradle/);
  await writeFile(properties, "fabric_version=0.138.3+1.21.10\nfabric_api_version=0.130.0\n");
  const fromKey = await detect(group, "fabric-api");
  assert.ok(fromKey.resolved);
  assert.equal(fromKey.version, "0.130.0");
});

test("Kotlin subproject dependencies use one reference to a root property or a literal", async (t) => {
  const { root, detect } = await workspace(t);
  await writeFile(join(root, "gradle.properties"), "release=1.2.3\ncustom.key=1.2.3\n");
  await mkdir(join(root, "client"));
  const build = join(root, "client", "build.gradle.kts");
  for (const argument of [
    '"org.demo:lib:1.2.3"',
    '"org.demo:lib:1.2.3:client@jar"',
    '"org.demo:lib:${release}@aar"',
    '"org.demo:lib:$release"',
    '"org.demo:lib:${rootProject.release}"',
    '"org.demo:lib:${property("custom.key")}"',
    '"org.demo:lib:${project.property("release")}"',
    '"org.demo:lib:${findProperty("release")}"',
    '"org.demo:lib:${project.findProperty("release")}"',
    '"org.demo:lib:${rootProject.property("custom.key")}"',
    '"org.demo:lib:${rootProject.findProperty("release")}"',
    '"org.demo:lib:${providers.gradleProperty("release").get()}"',
    '"org.demo:lib:" + project.release'
  ]) {
    await writeFile(build, `/* /* old */ implementation("org.demo:lib:9") */\nimplementation(${argument})`);
    const result = await detect("org.demo", "lib");
    assert.ok(result.resolved, argument);
    assert.equal(result.version, "1.2.3", argument);
  }
  await writeFile(join(root, "client", "gradle.properties"), "release=9.9\n");
  assert.equal((await detect("org.demo", "lib")).resolved, false);
});

test("unsupported expressions prevent a literal of the same module from supplying a version", async (t) => {
  const { root, detect } = await workspace(t);
  await writeFile(join(root, "gradle.properties"), "release=2.0\nunsafe=../bad\ndynamic=1.+\n");
  const build = join(root, "build.gradle");
  const unsupported = [
    'def note = "org.demo:lib:8"',
    'def example = """implementation "org.demo:lib:7" """',
    'implementation(libs.demo.lib)',
    'implementation("org.demo:lib:1" + suffix)',
    'implementation("org.demo:lib:" + project.release.trim())',
    'implementation("org.demo:lib:${project.release.toString()}")',
    'implementation("org.demo:lib:${release}-beta")',
    'implementation("org.demo:lib:$unsafe")',
    'implementation("org.demo:lib:$dynamic")',
    'implementation("org.demo:lib:[1,2)")',
    'implementation("org.demo:lib:+")',
    'implementation("org.demo:lib:1:client:extra")',
    'implementation("org.demo:lib:1@zip")',
    'implementation("org.demo:lib:latest.release")'
  ].join("\n");
  await writeFile(build, unsupported);
  assert.equal((await detect("org.demo", "lib")).resolved, false);
  await writeFile(build, unsupported + "\nimplementation 'org.demo:lib:2.1@jar'");
  const conflict = await detect("org.demo", "lib");
  assert.equal(conflict.resolved, false);
  for (const text of ["8", "${release}-beta", "$unsafe", "$dynamic", "[1,2)", "+", "1:client:extra", "1@zip", "latest.release", "2.1"]) {
    assert.ok(conflict.attempts.includes(`build-script:${build}:org.demo:lib:${text}`), text);
  }
  await writeFile(build, "implementation 'org.demo:lib:2.1@jar'");
  const literal = await detect("org.demo", "lib");
  assert.ok(literal.resolved);
  assert.equal(literal.version, "2.1");
});

test("conflicting declarations within or across scripts record both versions and fall back to modules-2", async (t) => {
  const { root, modules, detect } = await workspace(t);
  const groovy = join(root, "build.gradle");
  const kotlin = join(root, "build.gradle.kts");
  const first = 'implementation "org.demo:lib:1.1"';
  const second = 'api("org.demo:lib:2.2")';
  await writeFile(groovy, [first, second].join("\n"));
  const conflict = await detect("org.demo", "lib");
  assert.equal(conflict.resolved, false);
  assert.match(conflict.attempts.join("\n"), /1\.1/);
  assert.match(conflict.attempts.join("\n"), /2\.2/);
  await writeFile(groovy, first);
  await writeFile(kotlin, second);
  await mkdir(join(modules, "org.demo/lib/3.3"), { recursive: true });
  const fallback = await detect("org.demo", "lib");
  assert.ok(fallback.resolved);
  assert.equal(fallback.version, "3.3");
  assert.match(fallback.attempts.join("\n"), /1\.1/);
  assert.match(fallback.attempts.join("\n"), /2\.2/);
  await writeFile(kotlin, 'api("org.demo:lib:1.1")');
  const agreed = await detect("org.demo", "lib");
  assert.ok(agreed.resolved);
  assert.equal(agreed.version, "1.1");
});

test("a script's umbrella dependency locates a POM that can select only a cached submodule version", async (t) => {
  const { root, modules, detect } = await workspace(t);
  await writeFile(join(root, "gradle.properties"), "release=4.0\n");
  await writeFile(join(root, "build.gradle"), 'modImplementation "org.bundle:bundle:${project.release}"');
  for (const version of ["1.1", "2.2"]) {
    await mkdir(join(modules, "org.bundle/part", version), { recursive: true });
  }
  const dir = join(modules, "org.bundle/bundle/4.0/hash");
  await mkdir(dir, { recursive: true });
  const writePom = (version: string) => writeFile(join(dir, "bundle-4.0.pom"),
    `<dependency><groupId>org.bundle</groupId><artifactId>part</artifactId><version>${version}</version></dependency>`);
  await writePom("3.3");
  assert.equal((await detect("org.bundle", "part")).resolved, false);
  await writePom("1.1");
  const result = await detect("org.bundle", "part");
  assert.ok(result.resolved);
  assert.equal(result.version, "1.1");
  assert.equal(result.submoduleVersionSource, "umbrella-pom");
});

test("an empty module cache yields umbrella advice only for an unambiguous declaration", async (t) => {
  const { root, modules, detect } = await workspace(t);
  const dir = join(modules, "org.bundle/part");
  await mkdir(dir, { recursive: true });
  const pom = join(modules, "org.bundle/bundle/4.0/hash");
  await mkdir(pom, { recursive: true });
  await writeFile(join(pom, "bundle-4.0.pom"),
    "<dependency><groupId>org.bundle</groupId><artifactId>part</artifactId><version>1.1</version></dependency>");
  const build = join(root, "build.gradle");
  const declaration = 'implementation "org.bundle:bundle:4.0"';
  await writeFile(build, declaration);
  const known = await detect("org.bundle", "part");
  assert.equal(known.resolved, false);
  assert.deepEqual(known.umbrella, { name: "bundle", version: "4.0" });
  assert.deepEqual(known.candidatesSeen, []);

  await writeFile(build, declaration + '\nimplementation "org.bundle:bundle:5.0"');
  const conflict = await detect("org.bundle", "part");
  assert.equal(conflict.resolved, false);
  assert.equal(conflict.umbrella, undefined);
  assert.equal(conflict.attempts.at(-1), `modules-2:${dir}`);
});

test("an uncached module needs a matching POM dependency before a group property identifies a bundle", async (t) => {
  const { root, modules, detect } = await workspace(t);
  const group = "org.bundle";
  const dir = join(modules, group, "bundle/4.0/hash");
  await mkdir(dir, { recursive: true });
  await writeFile(join(root, "gradle.properties"), "bundle_version=4.0\n");
  const writePom = (groupId: string, artifactId: string) => writeFile(join(dir, "bundle-4.0.pom"),
    `<dependency><groupId>${groupId}</groupId><artifactId>${artifactId}</artifactId></dependency>`);
  for (const [groupId, artifactId] of [["org.other", "part"], [group, "other"]]) {
    await writePom(groupId, artifactId);
    const result = await detect(group, "part");
    assert.equal(result.resolved, false);
    assert.equal(result.umbrella, undefined);
    assert.equal(result.attempts.at(-1), `modules-2:${join(modules, group, "part")}`);
  }
  await writePom(group, "part");
  const result = await detect(group, "part");
  assert.equal(result.resolved, false);
  assert.deepEqual(result.umbrella, { name: "bundle", version: "4.0" });
});

test("only the declared bundle's POM can support advice when the property names a different version", async (t) => {
  const { root, modules, detect } = await workspace(t);
  const group = "org.bundle";
  await writeFile(join(root, "gradle.properties"), "bundle_version=4.0\n");
  await writeFile(join(root, "build.gradle"), 'implementation "org.bundle:bundle:4.0+game"');
  for (const version of ["1.0", "2.0"]) {
    await mkdir(join(modules, group, "part", version), { recursive: true });
  }
  const writePom = async (version: string, part: string) => {
    const dir = join(modules, group, "bundle", version, "hash");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `bundle-${version}.pom`),
      `<dependency><groupId>${group}</groupId><artifactId>part</artifactId><version>${part}</version></dependency>`);
  };
  await writePom("4.0", "3.0");
  const missing = await detect(group, "part");
  assert.equal(missing.resolved, false);
  assert.equal(missing.umbrella, undefined);
  assert.match(missing.attempts.at(-1)!, /:names-uncached-version:3\.0$/);
  await writePom("4.0+game", "1.0");
  const listed = await detect(group, "part");
  assert.equal(listed.resolved, false);
  assert.equal(listed.umbrella?.version, "4.0+game");
});

test("unreadable or conflicting Fabric API declarations suppress property advice but preserve POM adoption", async (t) => {
  const { root, modules, detect } = await workspace(t);
  const group = "net.fabricmc.fabric-api";
  const name = "fabric-screen-api-v1";
  await writeFile(join(root, "gradle.properties"), "fabric_api_version=0.116.0\nminecraft_version=1.21.1\n");
  const build = join(root, "build.gradle");
  for (const script of [
    'modImplementation "net.fabricmc.fabric-api:fabric-api:${fabric_api_version}+${minecraft_version}"',
    'modImplementation "net.fabricmc.fabric-api:fabric-api:0.116.0"\napi "net.fabricmc.fabric-api:fabric-api:0.117.0"'
  ]) {
    await writeFile(build, script);
    const result = await detect(group, name);
    assert.equal(result.resolved, false);
    assert.equal(result.umbrella, undefined, script);
    assert.equal(result.attempts.at(-1), `modules-2:${join(modules, group, name)}`);
  }
  for (const version of ["1.0", "2.0"]) {
    await mkdir(join(modules, group, name, version), { recursive: true });
  }
  const dir = join(modules, group, "fabric-api/0.116.0/hash");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "fabric-api-0.116.0.pom"),
    `<dependency><groupId>${group}</groupId><artifactId>${name}</artifactId><version>1.0</version></dependency>`);
  const result = await detect(group, name);
  assert.ok(result.resolved);
  assert.equal(result.version, "1.0");
  assert.equal(result.submoduleVersionSource, "umbrella-pom");
});

test("every nonempty coordinate counts regardless of the surrounding call", async (t) => {
  const { root, modules, detect } = await workspace(t);
  const build = join(root, "build.gradle");
  await mkdir(join(modules, "org.demo/lib/3.0"), { recursive: true });
  for (const [statement, text] of [
    ['implementation "org.demo:lib:${Versions.LIB}"', "${Versions.LIB}"],
    ['implementation "org.demo:lib:[1,2)"', "[1,2)"],
    ['implementation "org.demo:lib:2.0!!"', "2.0!!"],
    ['shadow "org.demo:lib:2.0"', "2.0"],
    ['resolutionStrategy { force "org.demo:lib:2.0" }', "2.0"],
    ['def note = "org.demo:lib:2.0"', "2.0"],
    ['implementation "org.demo:lib:2.0" + suffix', "2.0"]
  ]) {
    await writeFile(build, `${statement}\ntestImplementation "org.demo:lib:0.5"`);
    const result = await detect("org.demo", "lib");
    assert.ok(result.resolved);
    assert.equal(result.version, "3.0", statement);
    assert.deepEqual(result.attempts.filter((attempt) => attempt.startsWith("build-script:")), [
      `build-script:${build}:org.demo:lib:${text}`,
      `build-script:${build}:org.demo:lib:0.5`
    ]);
  }
});

test("quoted Kotlin configurations count while comments, embedded examples and empty versions do not", async (t) => {
  const { root, detect } = await workspace(t);
  await writeFile(join(root, "build.gradle.kts"), [
    '/* /* nested */ api("org.demo:lib:5") */',
    'val example = """implementation("org.demo:lib:6")"""',
    'val note = "example: ${listOf("org.demo:lib:7")}"',
    'dependency("org.demo:lib:")',
    '"implementation"("org.demo:lib:2.0")'
  ].join("\n"));
  const result = await detect("org.demo", "lib");
  assert.ok(result.resolved);
  assert.equal(result.version, "2.0");
  assert.equal(result.attempts.filter((attempt) => attempt.startsWith("build-script:")).length, 1);
});

test("an assignment in any scanned script blocks a root property reference", async (t) => {
  const { root, detect } = await workspace(t);
  await writeFile(join(root, "gradle.properties"), "release=1.0\n");
  await mkdir(join(root, "client"));
  const build = join(root, "client", "build.gradle");
  await writeFile(build, 'implementation "org.demo:lib:$release"');
  const script = join(root, "build.gradle");
  for (const assignment of [
    'def release = "2.0"', 'String release = "2.0"', 'ext { release = "2.0" }',
    'ext.release = "2.0"', 'release = "2.0"', 'val release = "2.0"',
    'var release: String = "2.0"', 'val release by extra("2.0")'
  ]) {
    await writeFile(script, assignment);
    const result = await detect("org.demo", "lib");
    assert.equal(result.resolved, false, assignment);
    assert.ok(result.attempts.includes(`build-script:${build}:org.demo:lib:$release`));
  }
  for (const read of ['val release: String by project', 'val release = property("release")']) {
    await writeFile(script, `// release = "2.0"\nval note = "release = 3"\n${read}`);
    const result = await detect("org.demo", "lib");
    assert.ok(result.resolved, read);
    assert.equal(result.version, "1.0");
  }
});

test("only Groovy reads unbraced dotted property references", async (t) => {
  const { root, detect } = await workspace(t);
  await writeFile(join(root, "gradle.properties"), "release=1.0\nproject=9\nrootProject=9\n");
  const groovy = join(root, "build.gradle");
  for (const receiver of ["project", "rootProject"]) {
    const line = `implementation("org.demo:lib:$${receiver}.release")`;
    await writeFile(groovy, line);
    const result = await detect("org.demo", "lib");
    assert.ok(result.resolved);
    assert.equal(result.version, "1.0");
    await writeFile(groovy, "");
    const kotlin = join(root, "build.gradle.kts");
    await writeFile(kotlin, line);
    assert.equal((await detect("org.demo", "lib")).resolved, false);
    await writeFile(kotlin, "");
  }
});

test("helper builds and source trees contribute neither dependencies nor assignments", async (t) => {
  const { root, detect } = await workspace(t);
  await writeFile(join(root, "gradle.properties"), "release=1.0\n");
  await writeFile(join(root, "build.gradle"), 'implementation "org.demo:lib:$release"');
  for (const dir of ["buildSrc", "client/src/test/resources"]) {
    await mkdir(join(root, dir), { recursive: true });
    await writeFile(join(root, dir, "build.gradle.kts"), 'val release = "2"\napi("org.demo:lib:9")');
  }
  const result = await detect("org.demo", "lib");
  assert.ok(result.resolved);
  assert.equal(result.version, "1.0");
});

test("a large script records all matching declarations in order", async (t) => {
  const { root, detect } = await workspace(t);
  const build = join(root, "build.gradle");
  const lines = Array.from({ length: 4000 }, (_, i) => `shadow "org.demo:lib:${i}"`);
  await writeFile(build, lines.join("\n"));
  const result = await detect("org.demo", "lib");
  assert.equal(result.resolved, false);
  const attempts = result.attempts.filter((entry) => entry.startsWith("build-script:"));
  assert.equal(attempts.length, lines.length);
  assert.equal(attempts.at(-1), `build-script:${build}:org.demo:lib:3999`);
});

test("an expression extending an empty coordinate prevents a second declaration from deciding", async (t) => {
  const { root, detect } = await workspace(t);
  await writeFile(join(root, "gradle.properties"), "release=2.0\n");
  const build = join(root, "build.gradle");
  const missed: string[] = [];
  for (const expression of [
    '"org.demo:lib:" + libVersion',
    '"org.demo:lib:" + rootProject.release',
    '"org.demo:lib:" + property("release")',
    '"org.demo:lib" + ":2.0"',
    '"org.demo:lib:".concat("2.0")',
    '"org.demo:lib"\n  .plus(":2.0")'
  ]) {
    await writeFile(build, `implementation(${expression})\ntestImplementation "org.demo:lib:0.5"`);
    const result = await detect("org.demo", "lib");
    const attempts = result.attempts.filter((entry) => entry.startsWith("build-script:"));
    const suffix = expression.slice(expression.indexOf('"', 1) + 1).trim();
    if (result.resolved || attempts.length !== 2 || !attempts[0]?.endsWith(`org.demo:lib:${suffix}`)) missed.push(expression);
  }
  assert.deepEqual(missed, []);
});

async function checkPropertyUses(t: TestContext, expected: string, scripts: Record<string, string[]>) {
  const { root, modules, detect } = await workspace(t);
  await mkdir(join(modules, "org.demo/lib/3.0"), { recursive: true });
  await writeFile(join(root, "gradle.properties"), "release=1.0\n");
  await mkdir(join(root, "client"));
  await writeFile(join(root, "client/build.gradle"), 'implementation "org.demo:lib:${project.release}"');
  const failures: string[] = [];
  for (const [file, lines] of Object.entries(scripts)) {
    for (const line of lines) {
      await writeFile(join(root, file), line);
      const result = await detect("org.demo", "lib");
      if (!result.resolved || result.version !== expected) failures.push(line);
    }
    await rm(join(root, file));
  }
  assert.deepEqual(failures, []);
}

test("unrecognized uses anywhere in the build send a property reference to modules-2", async (t) => {
  await checkPropertyUses(t, "3.0", {
    "build.gradle": [
      "ext['release'] = '2.0'", "ext.set('release', '2.0')", "setProperty('release', '2.0')",
      "project.release += '-mc'", "rootProject.release **= 2", "properties['release'] <<= 1",
      "++project.release", "rootProject.release--", "++properties['release']", "project.release ?= '2.0'",
      "items.each { release -> work() }", "for (release in items) {}", "def f(release) {}",
      "change(release = '2.0')", "unknown('release')", "property('release', '2.0')",
      'println "${project.release += 1}"', 'println "${ext.set(\'release\', 2)}"',
      'println $/value: ${project.release += 2}/$', "def release = project.release + '-mc'"
    ],
    "build.gradle.kts": [
      'extra["release"] = "2.0"', 'extra.set("release", "2.0")', 'project.properties["release"] += "x"',
      'val release: String by rootProject.extra', 'val release = property("other") as String',
      'val release = property("release").toString().trim()', 'items.map { release: String -> work() }',
      'val s = "${run { val release = 2; release }}"', 'val s = "${log("${extra.set("release", 2)}")}"'
    ]
  });
});

test("property reads, matching declarations and labels preserve a root version", async (t) => {
  await checkPropertyUses(t, "1.0", {
    "build.gradle": [
      "def release = project.release", "def release = rootProject.findProperty('release').toString()",
      "if (release =~ /1/) {}", "if (project.release == '1.0') {}", "if (release == '1.0') {}",
      "if (project.release =~ /1/) {}", "def other = findProperty 'release'",
      "def m = [release: release, 'release': project.release]", "expand release: rootProject.release",
      "inputs.property 'release', project.release", 'println "$release ${release} $rootProject.release"',
      "if (hasProperty('release')) println properties['release']", "def releaseNotes = 'release is here'",
      'println "${project.release /* release = 9 */}"', "// ext.set('release', 1)\nprintln 'use release'"
    ],
    "build.gradle.kts": [
      'val release: String by project', 'val release by rootProject', 'val release: String by settings',
      'val release = property("release") as String', 'val release = property("release").toString()',
      'val release = providers.gradleProperty("release").get()', 'val release: String = project.properties["release"] as String',
      'inputs.property("release", project.release)', 'mapOf("release" to rootProject.release)',
      'expand(release = "metadata")', 'val s = "${findProperty("release")}"', 'val s = "${log("release is set")}"'
    ]
  });
});

test("a quote in a Groovy slashy pattern cannot expose a commented dependency", async t => {
  const { root, detect } = await workspace(t);
  const build = join(root, "build.gradle");
  const comment = '// don\'t use "org.demo:lib:0.9"\n';
  for (const pattern of ["def pattern = /'/\n", "def pattern = /'/; ", "def match = 'abc' =~ /'/; "]) {
    await writeFile(build, pattern + comment);
    assert.equal((await detect("org.demo", "lib")).resolved, false, pattern);
    await writeFile(build, pattern + comment + 'implementation "org.demo:lib:1.1"');
    assert.equal((await detect("org.demo", "lib")).version, "1.1", pattern);
  }
  await writeFile(build, 'def ratio = 8 / 2\nimplementation "org.demo:lib:1.1"\n' + comment);
  assert.equal((await detect("org.demo", "lib")).version, "1.1");
});

test("mapping detection resumes stripping comments after an unbalanced interpolation", async (t) => {
  const { root } = await workspace(t);
  const service = new WorkspaceMappingService();
  const failures: string[] = [];
  for (const [file, line] of [
    ["build.gradle", 'def a = "${x.replaceAll(/\'/, \'\')}"'],
    ["build.gradle", 'def a = "${x /* don\'t */}"'],
    ["build.gradle.kts", 'val a = $$"""{ "x": "${" }"""']
  ]) {
    const build = join(root, file);
    await writeFile(build, [line, "// mappings loom.officialMojangMappings()", 'mappings("net.fabricmc:yarn:1.21:v2")'].join("\n"));
    const result = await service.detectCompileMapping({ projectPath: root });
    if (result.mappingApplied !== "yarn") failures.push(line);
    await rm(build);
  }
  assert.deepEqual(failures, []);
});
