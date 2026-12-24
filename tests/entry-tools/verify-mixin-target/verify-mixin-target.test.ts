import assert from "node:assert/strict";
import test from "node:test";

import {
  issueOriginForErrorCode,
  retryClassForErrorCode
} from "../../../src/error-mapping.ts";
import { createError, ERROR_CODES, isAppError } from "../../../src/errors.ts";
import { mapErrorToProblem } from "../../../src/tool-guidance.ts";
import {
  VerifyMixinTargetService,
  type VerifyMixinTargetDeps,
  type VerifyMixinTargetInput
} from "../../../src/entry-tools/verify-mixin-target-service.ts";

type Member = {
  ownerFqn: string;
  name: string;
  javaSignature: string;
  jvmDescriptor: string;
  accessFlags: number;
  isSynthetic: boolean;
};

function buildDeps(members: {
  constructors?: Member[];
  fields?: Member[];
  methods?: Member[];
  resolveError?: Error;
  signatureError?: Error;
  workspaceProvenance?: { projectPath: string; cacheHit?: boolean };
}): VerifyMixinTargetDeps {
  return {
    resolveArtifact: async () => {
      if (members.resolveError) throw members.resolveError;
      return {
        artifactId: "minecraft-1.21.10",
        mappingApplied: "obfuscated",
        binaryJarPath: "/tmp/fake.jar",
        provenance: members.workspaceProvenance
          ? ({
              target: { kind: "version", value: "1.21.10" },
              resolvedAt: new Date().toISOString(),
              resolvedFrom: { origin: "local-jar" },
              transformChain: [],
              workspaceResolution: {
                projectPath: members.workspaceProvenance.projectPath,
                detected: { minecraftVersion: "1.21.10" },
                source: "test",
                cacheHit: members.workspaceProvenance.cacheHit ?? false,
                warnings: []
              }
            } as unknown as never)
          : undefined,
        warnings: []
      };
    },
    // Like the real bytecode reader, drop synthetic members unless asked for them.
    getSignature: async (request) => {
      if (members.signatureError) throw members.signatureError;
      const visible = (list: Member[] | undefined) =>
        (list ?? []).filter((m) => request.includeSynthetic || !m.isSynthetic);
      return {
        constructors: visible(members.constructors),
        methods: visible(members.methods),
        fields: visible(members.fields),
        warnings: []
      };
    }
  };
}

const baseInput: Omit<VerifyMixinTargetInput, "member"> = {
  owner: "net.minecraft.world.entity.LivingEntity",
  target: { kind: "version", value: "1.21.10" }
};

test("C1: existing method with explicit descriptor returns exists=true and matches=1", async () => {
  const service = new VerifyMixinTargetService(
    buildDeps({
      methods: [
        {
          ownerFqn: "Owner",
          name: "tick",
          javaSignature: "public void tick()",
          jvmDescriptor: "()V",
          accessFlags: 0x0001,
          isSynthetic: false
        }
      ]
    })
  );
  const result = await service.execute({
    ...baseInput,
    member: { kind: "method", name: "tick", descriptor: "()V" }
  });
  assert.equal(result.exists, true);
  assert.equal(result.matches.length, 1);
  assert.ok(result.accessorAdvice);
  assert.equal(result.accessorAdvice?.suggestedAnnotation, "@Inject-only");
});

test("C2: existing method with descriptor omitted returns all overloads as matches", async () => {
  const service = new VerifyMixinTargetService(
    buildDeps({
      methods: [
        {
          ownerFqn: "Owner",
          name: "tick",
          javaSignature: "public void tick()",
          jvmDescriptor: "()V",
          accessFlags: 0x0001,
          isSynthetic: false
        },
        {
          ownerFqn: "Owner",
          name: "tick",
          javaSignature: "public void tick(int)",
          jvmDescriptor: "(I)V",
          accessFlags: 0x0001,
          isSynthetic: false
        }
      ]
    })
  );
  const result = await service.execute({
    ...baseInput,
    member: { kind: "method", name: "tick" }
  });
  assert.equal(result.exists, true);
  assert.equal(result.matches.length, 2);
  assert.equal(result.candidates.length, 0);
  assert.equal(
    result.accessorAdvice,
    undefined,
    "accessorAdvice must NOT be emitted for ambiguous overloads (matches.length > 1)"
  );
});

test("C3: name match with descriptor mismatch returns exists=false plus descriptor candidates", async () => {
  const service = new VerifyMixinTargetService(
    buildDeps({
      methods: [
        {
          ownerFqn: "Owner",
          name: "tick",
          javaSignature: "public void tick(int)",
          jvmDescriptor: "(I)V",
          accessFlags: 0x0001,
          isSynthetic: false
        }
      ]
    })
  );
  const result = await service.execute({
    ...baseInput,
    member: { kind: "method", name: "tick", descriptor: "()V" }
  });
  assert.equal(result.exists, false);
  assert.equal(result.matches.length, 0);
  assert.equal(result.candidates.length, 1);
  assert.match(result.candidates[0]!.reason, /descriptor.*differs/);
  assert.equal(
    result.accessorAdvice,
    undefined,
    "accessorAdvice must NOT be emitted when exists=false"
  );
});

test("C4: method not found by name returns nearest neighbors via suggestSimilar", async () => {
  const service = new VerifyMixinTargetService(
    buildDeps({
      methods: [
        {
          ownerFqn: "Owner",
          name: "tickServer",
          javaSignature: "public void tickServer()",
          jvmDescriptor: "()V",
          accessFlags: 0x0001,
          isSynthetic: false
        },
        {
          ownerFqn: "Owner",
          name: "tickEnd",
          javaSignature: "public void tickEnd()",
          jvmDescriptor: "()V",
          accessFlags: 0x0001,
          isSynthetic: false
        }
      ]
    })
  );
  const result = await service.execute({
    ...baseInput,
    member: { kind: "method", name: "tickServr" }
  });
  assert.equal(result.exists, false);
  assert.ok(result.candidates.length >= 1);
  assert.equal(
    result.candidates.some((c) => c.name === "tickServer"),
    true
  );
  assert.equal(
    result.accessorAdvice,
    undefined,
    "accessorAdvice must NOT be emitted when exists=false"
  );
});

test("C5: private field without mixinMemberName returns @Shadow", async () => {
  const service = new VerifyMixinTargetService(
    buildDeps({
      fields: [
        {
          ownerFqn: "Owner",
          name: "airSupply",
          javaSignature: "private int airSupply",
          jvmDescriptor: "I",
          accessFlags: 0x0002,
          isSynthetic: false
        }
      ]
    })
  );
  const result = await service.execute({
    ...baseInput,
    member: { kind: "field", name: "airSupply" }
  });
  assert.equal(result.accessorAdvice?.suggestedAnnotation, "@Shadow");
  assert.match(result.accessorAdvice?.exampleSnippet ?? "", /@Shadow\nprivate /);
});

test("C5b: private method without mixinMemberName returns null + candidates", async () => {
  const service = new VerifyMixinTargetService(
    buildDeps({
      methods: [
        {
          ownerFqn: "Owner",
          name: "doInternal",
          javaSignature: "private void doInternal()",
          jvmDescriptor: "()V",
          accessFlags: 0x0002,
          isSynthetic: false
        }
      ]
    })
  );
  const result = await service.execute({
    ...baseInput,
    member: { kind: "method", name: "doInternal" }
  });
  assert.equal(result.accessorAdvice?.suggestedAnnotation, null);
  assert.equal(result.accessorAdvice?.candidates?.length, 2);
  const annotations = result.accessorAdvice?.candidates?.map((c) => c.annotation) ?? [];
  assert.ok(annotations.includes("@Shadow"));
  assert.ok(annotations.includes("@Invoker"));
});

test("C6: private field with getXxx mixinMemberName returns @Accessor", async () => {
  const service = new VerifyMixinTargetService(
    buildDeps({
      fields: [
        {
          ownerFqn: "Owner",
          name: "airSupply",
          javaSignature: "private int airSupply",
          jvmDescriptor: "I",
          accessFlags: 0x0002,
          isSynthetic: false
        }
      ]
    })
  );
  const result = await service.execute({
    ...baseInput,
    member: { kind: "field", name: "airSupply" },
    mixinMemberName: "getAirSupply"
  });
  assert.equal(result.accessorAdvice?.suggestedAnnotation, "@Accessor");
  assert.match(result.accessorAdvice?.exampleSnippet ?? "", /@Accessor\("airSupply"\)/);
});

test("C7: private method with invokeXxx mixinMemberName returns @Invoker", async () => {
  const service = new VerifyMixinTargetService(
    buildDeps({
      methods: [
        {
          ownerFqn: "Owner",
          name: "doInternal",
          javaSignature: "private void doInternal()",
          jvmDescriptor: "()V",
          accessFlags: 0x0002,
          isSynthetic: false
        }
      ]
    })
  );
  const result = await service.execute({
    ...baseInput,
    member: { kind: "method", name: "doInternal" },
    mixinMemberName: "invokeDoInternal"
  });
  assert.equal(result.accessorAdvice?.suggestedAnnotation, "@Invoker");
  assert.match(result.accessorAdvice?.exampleSnippet ?? "", /@Invoker\("doInternal"\)/);
});

test("C8: public method returns @Inject-only with reasoning", async () => {
  const service = new VerifyMixinTargetService(
    buildDeps({
      methods: [
        {
          ownerFqn: "Owner",
          name: "tick",
          javaSignature: "public void tick()",
          jvmDescriptor: "()V",
          accessFlags: 0x0001,
          isSynthetic: false
        }
      ]
    })
  );
  const result = await service.execute({
    ...baseInput,
    member: { kind: "method", name: "tick" }
  });
  assert.equal(result.accessorAdvice?.suggestedAnnotation, "@Inject-only");
  assert.match(result.accessorAdvice?.reasoning ?? "", /already visible/i);
});

test("C8b: public field returns @Shadow, not @Inject-only", async () => {
  const service = new VerifyMixinTargetService(
    buildDeps({
      fields: [
        {
          ownerFqn: "Owner",
          name: "health",
          javaSignature: "public float health",
          jvmDescriptor: "F",
          accessFlags: 0x0001,
          isSynthetic: false
        }
      ]
    })
  );
  const result = await service.execute({
    ...baseInput,
    member: { kind: "field", name: "health" }
  });
  assert.equal(result.accessorAdvice?.suggestedAnnotation, "@Shadow");
  assert.match(result.accessorAdvice?.reasoning ?? "", /no @Accessor is needed/i);
  assert.match(result.accessorAdvice?.exampleSnippet ?? "", /@Shadow\nprivate <type> health;/);
});

test("C8c: protected field returns @Shadow with reasoning mentioning access from outside", async () => {
  const service = new VerifyMixinTargetService(
    buildDeps({
      fields: [
        {
          ownerFqn: "Owner",
          name: "airSupply",
          javaSignature: "protected int airSupply",
          jvmDescriptor: "I",
          accessFlags: 0x0004,
          isSynthetic: false
        }
      ]
    })
  );
  const result = await service.execute({
    ...baseInput,
    member: { kind: "field", name: "airSupply" }
  });
  assert.equal(result.accessorAdvice?.suggestedAnnotation, "@Shadow");
  assert.match(result.accessorAdvice?.reasoning ?? "", /protected/);
});

test("C8d: public static field returns a @Shadow snippet that keeps the static modifier", async () => {
  const service = new VerifyMixinTargetService(
    buildDeps({
      fields: [
        {
          ownerFqn: "Owner",
          name: "INSTANCE",
          javaSignature: "public static Owner INSTANCE",
          jvmDescriptor: "LOwner;",
          accessFlags: 0x0009, // public | static
          isSynthetic: false
        }
      ]
    })
  );
  const result = await service.execute({
    ...baseInput,
    member: { kind: "field", name: "INSTANCE" }
  });
  assert.equal(result.accessorAdvice?.suggestedAnnotation, "@Shadow");
  assert.match(result.accessorAdvice?.exampleSnippet ?? "", /@Shadow\nprivate static <type> INSTANCE;/);
});

test("C8e: public static final field keeps both the static and @Final modifiers in the snippet", async () => {
  const service = new VerifyMixinTargetService(
    buildDeps({
      fields: [
        {
          ownerFqn: "Owner",
          name: "MAX_HEALTH",
          javaSignature: "public static final float MAX_HEALTH",
          jvmDescriptor: "F",
          accessFlags: 0x0019, // public | static | final
          isSynthetic: false
        }
      ]
    })
  );
  const result = await service.execute({
    ...baseInput,
    member: { kind: "field", name: "MAX_HEALTH" }
  });
  assert.equal(result.accessorAdvice?.suggestedAnnotation, "@Shadow");
  assert.match(result.accessorAdvice?.exampleSnippet ?? "", /@Shadow @Final\nprivate static <type> MAX_HEALTH;/);
});

test("C9: workspace target populates provenance.workspaceResolution", async () => {
  const service = new VerifyMixinTargetService(
    buildDeps({
      methods: [
        {
          ownerFqn: "Owner",
          name: "tick",
          javaSignature: "public void tick()",
          jvmDescriptor: "()V",
          accessFlags: 0x0001,
          isSynthetic: false
        }
      ],
      workspaceProvenance: { projectPath: "/workspace/demo-mod", cacheHit: false }
    })
  );
  const result = await service.execute({
    owner: "Owner",
    member: { kind: "method", name: "tick" },
    target: { kind: "workspace" },
    projectPath: "/workspace/demo-mod"
  });
  assert.ok(result.provenance.workspaceResolution);
  assert.equal(result.provenance.workspaceResolution!.projectPath, "/workspace/demo-mod");
});

test("C10: owner not found rethrows ERR_CLASS_NOT_FOUND with find-class suggestedCall", async () => {
  const service = new VerifyMixinTargetService(
    buildDeps({
      signatureError: createError({
        code: ERROR_CODES.CLASS_NOT_FOUND,
        message: "Class \"Owner\" was not found."
      })
    })
  );
  await assert.rejects(
    () =>
      service.execute({
        owner: "Owner",
        member: { kind: "method", name: "tick" },
        target: { kind: "version", value: "1.21.10" }
      }),
    (err: unknown) => {
      assert.ok(isAppError(err));
      assert.equal((err as { code: string }).code, ERROR_CODES.CLASS_NOT_FOUND);
      const details = (err as { details?: { suggestedCall?: { tool?: string } } }).details ?? {};
      assert.equal(details.suggestedCall?.tool, "find-class");
      return true;
    }
  );
});

test("C19: @Accessor setter template emits void with parameter (not zero-arg)", async () => {
  const service = new VerifyMixinTargetService(
    buildDeps({
      fields: [
        {
          ownerFqn: "Owner",
          name: "health",
          javaSignature: "private float health",
          jvmDescriptor: "F",
          accessFlags: 0x0002,
          isSynthetic: false
        }
      ]
    })
  );
  const result = await service.execute({
    ...baseInput,
    member: { kind: "field", name: "health" },
    mixinMemberName: "setHealth"
  });
  assert.equal(result.accessorAdvice?.suggestedAnnotation, "@Accessor");
  const snippet = result.accessorAdvice?.exampleSnippet ?? "";
  assert.match(snippet, /void setHealth\(<type> value\);/, `setter must emit void with parameter; got: ${snippet}`);
  assert.doesNotMatch(snippet, /<returnType> setHealth\(\);/);
});

test("C19b: @Accessor getter template stays zero-arg with return type", async () => {
  const service = new VerifyMixinTargetService(
    buildDeps({
      fields: [
        {
          ownerFqn: "Owner",
          name: "airSupply",
          javaSignature: "private int airSupply",
          jvmDescriptor: "I",
          accessFlags: 0x0002,
          isSynthetic: false
        }
      ]
    })
  );
  const result = await service.execute({
    ...baseInput,
    member: { kind: "field", name: "airSupply" },
    mixinMemberName: "getAirSupply"
  });
  assert.equal(result.accessorAdvice?.suggestedAnnotation, "@Accessor");
  assert.match(result.accessorAdvice?.exampleSnippet ?? "", /<returnType> getAirSupply\(\);/);
});

test("C13: explicit input.mapping that differs from resolved.mappingApplied throws ERR_NAMESPACE_MISMATCH", async () => {
  const service = new VerifyMixinTargetService({
    resolveArtifact: async () => ({
      artifactId: "minecraft-1.16.5",
      mappingApplied: "obfuscated",
      binaryJarPath: "/tmp/fake.jar",
      provenance: undefined,
      warnings: []
    }),
    getSignature: async () => {
      throw new Error("getSignature must NOT be reached when namespace mismatch is detected");
    }
  });
  await assert.rejects(
    () =>
      service.execute({
        owner: "net.minecraft.world.entity.LivingEntity",
        member: { kind: "method", name: "tick" },
        target: { kind: "version", value: "1.16.5" },
        mapping: "mojang"
      }),
    (err: unknown) => {
      assert.ok(isAppError(err));
      assert.equal((err as { code: string }).code, ERROR_CODES.NAMESPACE_MISMATCH);
      const details = (err as { details?: { mappingApplied?: string; requestedMapping?: string } }).details ?? {};
      assert.equal(details.requestedMapping, "mojang");
      assert.equal(details.mappingApplied, "obfuscated");
      return true;
    }
  );
});

test("C14: autoRemap translates owner+member across namespaces instead of throwing", async () => {
  const findMappingCalls: Array<{ kind: string; name: string }> = [];
  const reads: boolean[] = [];
  const service = new VerifyMixinTargetService({
    resolveArtifact: async () => ({
      artifactId: "minecraft-1.21.10",
      mappingApplied: "obfuscated",
      binaryJarPath: "/tmp/fake.jar",
      version: "1.21.10",
      provenance: undefined,
      warnings: []
    }),
    findMapping: async (input) => {
      findMappingCalls.push({ kind: input.kind, name: input.name });
      if (input.kind === "class") {
        return { resolved: true, resolvedSymbol: { kind: "class", name: "a_obf", symbol: "a_obf" } };
      }
      return { resolved: true, resolvedSymbol: { kind: "method", name: "m_obf", owner: "a_obf", descriptor: "()V", symbol: "a_obf.m_obf" } };
    },
    remapSignatureMembers: async () => assert.fail("a resolved mapping needs no reverse lookup"),
    getSignature: async (input) => {
      reads.push(input.includeInherited);
      assert.equal(input.fqn, "a_obf", "getSignature must receive the translated (obfuscated) owner");
      return {
        constructors: [],
        methods: [
          { ownerFqn: "a_obf", name: "m_obf", javaSignature: "public void m_obf()", jvmDescriptor: "()V", accessFlags: 0x0001, isSynthetic: false }
        ],
        fields: [],
        warnings: []
      };
    }
  });

  const result = await service.execute({
    owner: "net.minecraft.world.entity.LivingEntity",
    member: { kind: "method", name: "tickServer", descriptor: "()V" },
    target: { kind: "version", value: "1.21.10" },
    mapping: "yarn",
    autoRemap: true
  });

  assert.equal(result.exists, true);
  assert.equal(result.resolvedOwner.className, "a_obf");
  assert.equal(result.matches.length, 1);
  assert.ok(
    result.warnings.some((w) => /autoRemap/.test(w) && /yarn/.test(w) && /obfuscated/.test(w)),
    "expected an autoRemap translation warning"
  );
  assert.deepEqual(findMappingCalls.map((c) => c.kind).sort(), ["class", "method"]);
  assert.deepEqual(reads, [false]);
});

const tickRequest = {
  owner: "mob.Zombie",
  target: { kind: "version", value: "1.21.10" },
  member: { kind: "method", name: "tick" },
  mapping: "yarn",
  autoRemap: true
} as const;

function overrideDeps(): VerifyMixinTargetDeps {
  const method = (name: string, jvmDescriptor: string, isSynthetic = false) => ({
    ownerFqn: "z", name, jvmDescriptor, javaSignature: name, accessFlags: 1, isSynthetic
  });
  return {
    ...buildDeps({ methods: [method("a", "()V"), method("a", "(I)V"), method("b", "(Lz;)V"), method("c", "()Z", true)] }),
    findMapping: async ({ kind }) => kind === "class"
      ? { resolved: true, resolvedSymbol: { name: "z" } }
      : { resolved: false },
    remapSignatureMembers: async (members, kind, version, from, to, _priority, _warnings, _project, _home, jar) => {
      assert.deepEqual([kind, version, from, to, jar], ["method", "1.21.10", "obfuscated", "yarn", "/tmp/fake.jar"]);
      return {
        members: members.map(m => ({
          ...m, name: m.jvmDescriptor === "(I)V" ? "other" : "tick",
          jvmDescriptor: m.jvmDescriptor.replace("Lz;", "Lmob/Zombie;")
        })),
        failedNames: new Set()
      };
    }
  };
}

test("autoRemap counts only the runtime overloads named tick, even across different runtime names", async () => {
  const service = new VerifyMixinTargetService(overrideDeps());
  const result = await service.execute(tickRequest);
  assert.deepEqual(result.matches.map(m => [m.name, m.descriptor]), [["a", "()V"], ["b", "(Lz;)V"]]);
  assert.equal(result.accessorAdvice, undefined);
  const other = await service.execute({ ...tickRequest, member: { kind: "method", name: "other" } });
  assert.deepEqual(other.matches.map(m => [m.name, m.descriptor]), [["a", "(I)V"]]);
  for (const [descriptor, name, runtime] of [["(Lmob/Zombie;)V", "b", "(Lz;)V"], ["()Z", "c", "()Z"]]) {
    const exact = await service.execute({ ...tickRequest, member: { ...tickRequest.member, descriptor } });
    assert.deepEqual(exact.matches.map(m => [m.name, m.descriptor]), [[name, runtime]]);
    assert.ok(exact.accessorAdvice?.reasoning.includes(`"${name}"`));
  }
});

test("autoRemap finds a method whose name the mappings keep and do not list", async () => {
  const result = await new VerifyMixinTargetService({
    ...overrideDeps(),
    remapSignatureMembers: async (members) => ({ members, failedNames: new Set(["a", "b"]) })
  }).execute({ ...tickRequest, member: { kind: "method", name: "b" } });
  assert.deepEqual(result.matches.map(m => [m.name, m.descriptor]), [["b", "(Lz;)V"]]);
});

test("autoRemap keeps the member translation error on a miss or a failed signature read or remap", async () => {
  for (const failure of ["miss", "read", "remap"]) {
    const deps = overrideDeps();
    const reads: boolean[] = [];
    const service = new VerifyMixinTargetService({
      ...deps,
      getSignature: async input => {
        reads.push(input.includeInherited);
        if (failure === "read") throw new Error("unreadable");
        return deps.getSignature(input);
      },
      remapSignatureMembers: async (...args) => {
        if (failure === "remap") throw new Error("unavailable");
        return deps.remapSignatureMembers!(...args);
      }
    });
    await assert.rejects(service.execute({ ...tickRequest, member: { ...tickRequest.member, descriptor: "()J" } }), {
      code: ERROR_CODES.NAMESPACE_MISMATCH,
      message: 'autoRemap could not translate method "tick" of "mob.Zombie" from yarn to obfuscated.'
    });
    assert.deepEqual(reads, failure === "miss" ? [false, true] : [false]);
  }
});

test("autoRemap checks a member mapped on another class against the target's own members", async () => {
  const deps = overrideDeps();
  const execute = (name: string, overrides: Partial<VerifyMixinTargetDeps> = {}) => new VerifyMixinTargetService({
    ...deps,
    findMapping: async ({ kind }) => kind === "class"
      ? { resolved: true, resolvedSymbol: { name: "z" } }
      : { resolved: true, resolvedSymbol: { name: "a", owner: "unrelated" } },
    ...overrides
  }).execute({ ...tickRequest, member: { kind: "method", name } });
  // The unrelated class shares the runtime name "a" with two methods of the target.
  await assert.rejects(execute("foreign"), { code: ERROR_CODES.NAMESPACE_MISMATCH });
  assert.deepEqual((await execute("other")).matches.map(m => m.descriptor), ["(I)V"]);
  const unnamed = await execute("tick", { remapSignatureMembers: async () => { throw new Error("unavailable"); } });
  assert.deepEqual(unnamed.matches.map(m => m.descriptor), ["()V", "(I)V"]);
});

test("C15: autoRemap surfaces a NAMESPACE_MISMATCH when the owner cannot be translated", async () => {
  const service = new VerifyMixinTargetService({
    resolveArtifact: async () => ({
      artifactId: "minecraft-1.21.10",
      mappingApplied: "obfuscated",
      binaryJarPath: "/tmp/fake.jar",
      version: "1.21.10",
      provenance: undefined,
      warnings: []
    }),
    findMapping: async () => ({ resolved: false }),
    getSignature: async () => {
      throw new Error("getSignature must not be reached when translation fails");
    }
  });

  await assert.rejects(
    () =>
      service.execute({
        owner: "net.minecraft.world.entity.LivingEntity",
        member: { kind: "method", name: "tickServer" },
        target: { kind: "version", value: "1.21.10" },
        mapping: "yarn",
        autoRemap: true
      }),
    (err: unknown) => {
      assert.ok(isAppError(err));
      assert.equal((err as { code: string }).code, ERROR_CODES.NAMESPACE_MISMATCH);
      return true;
    }
  );
});

test("C16: autoRemap drops an untranslatable descriptor and matches by name", async () => {
  const service = new VerifyMixinTargetService({
    resolveArtifact: async () => ({
      artifactId: "minecraft-1.21.10",
      mappingApplied: "obfuscated",
      binaryJarPath: "/tmp/fake.jar",
      version: "1.21.10",
      provenance: undefined,
      warnings: []
    }),
    findMapping: async (input) => {
      if (input.kind === "class") {
        return { resolved: true, resolvedSymbol: { kind: "class", name: "a_obf", symbol: "a_obf" } };
      }
      // Descriptorless mapping entry: no descriptor is returned for the member.
      return { resolved: true, resolvedSymbol: { kind: "method", name: "m_obf", owner: "a_obf" } };
    },
    getSignature: async () => ({
      constructors: [],
      methods: [
        { ownerFqn: "a_obf", name: "m_obf", javaSignature: "public void m_obf(cps)", jvmDescriptor: "(Lcps;)V", accessFlags: 0x0001, isSynthetic: false }
      ],
      fields: [],
      warnings: []
    })
  });

  const result = await service.execute({
    owner: "net.minecraft.world.entity.LivingEntity",
    // Source-namespace descriptor carries a class reference that cannot survive
    // a descriptorless translation; it must not leak into the obfuscated match.
    member: { kind: "method", name: "tick", descriptor: "(Lnet/minecraft/block/Block;)V" },
    target: { kind: "version", value: "1.21.10" },
    mapping: "yarn",
    autoRemap: true
  });

  assert.equal(result.exists, true, "member should match by name when the descriptor cannot be translated");
  assert.equal(result.matches.length, 1);
  assert.ok(
    result.warnings.some((w) => /descriptor/i.test(w) && /name only/i.test(w)),
    "expected a descriptor-not-translated, name-only warning"
  );
});

test("C17: autoRemap translates a field target", async () => {
  const service = new VerifyMixinTargetService({
    resolveArtifact: async () => ({
      artifactId: "minecraft-1.21.10",
      mappingApplied: "obfuscated",
      binaryJarPath: "/tmp/fake.jar",
      version: "1.21.10",
      provenance: undefined,
      warnings: []
    }),
    findMapping: async (input) => {
      if (input.kind === "class") {
        return { resolved: true, resolvedSymbol: { kind: "class", name: "a_obf", symbol: "a_obf" } };
      }
      assert.equal(input.kind, "field");
      return { resolved: true, resolvedSymbol: { kind: "field", name: "f_obf", owner: "a_obf" } };
    },
    getSignature: async () => ({
      constructors: [],
      methods: [],
      fields: [
        { ownerFqn: "a_obf", name: "f_obf", javaSignature: "private int f_obf", jvmDescriptor: "I", accessFlags: 0x0002, isSynthetic: false }
      ],
      warnings: []
    })
  });

  const result = await service.execute({
    owner: "net.minecraft.world.entity.LivingEntity",
    member: { kind: "field", name: "airSupply" },
    target: { kind: "version", value: "1.21.10" },
    mapping: "yarn",
    autoRemap: true
  });

  assert.equal(result.exists, true);
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0]?.name, "f_obf");
});

test("C18: autoRemap throws NAMESPACE_MISMATCH when the member (not the owner) cannot be translated", async () => {
  const service = new VerifyMixinTargetService({
    resolveArtifact: async () => ({
      artifactId: "minecraft-1.21.10",
      mappingApplied: "obfuscated",
      binaryJarPath: "/tmp/fake.jar",
      version: "1.21.10",
      provenance: undefined,
      warnings: []
    }),
    findMapping: async (input) => {
      if (input.kind === "class") {
        return { resolved: true, resolvedSymbol: { kind: "class", name: "a_obf", symbol: "a_obf" } };
      }
      // owner translates, but the member does not.
      return { resolved: false };
    },
    getSignature: async () => {
      throw new Error("getSignature must not be reached when member translation fails");
    }
  });

  await assert.rejects(
    () =>
      service.execute({
        owner: "net.minecraft.world.entity.LivingEntity",
        member: { kind: "method", name: "noSuchMethod" },
        target: { kind: "version", value: "1.21.10" },
        mapping: "yarn",
        autoRemap: true
      }),
    (err: unknown) => {
      assert.ok(isAppError(err));
      assert.equal((err as { code: string }).code, ERROR_CODES.NAMESPACE_MISMATCH);
      assert.match((err as { message: string }).message, /could not translate (method|field) "noSuchMethod"/);
      return true;
    }
  );
});

test("C12: exampleSnippet is deterministic for given (annotation, kind, accessFlags)", async () => {
  const service = new VerifyMixinTargetService(
    buildDeps({
      fields: [
        {
          ownerFqn: "Owner",
          name: "airSupply",
          javaSignature: "private int airSupply",
          jvmDescriptor: "I",
          accessFlags: 0x0002,
          isSynthetic: false
        }
      ]
    })
  );
  const a = await service.execute({
    ...baseInput,
    member: { kind: "field", name: "airSupply" }
  });
  const b = await service.execute({
    ...baseInput,
    member: { kind: "field", name: "airSupply" }
  });
  assert.equal(a.accessorAdvice?.exampleSnippet, b.accessorAdvice?.exampleSnippet);
});

test("C20: missing target throws ERR_INVALID_INPUT pointing at the target field", async () => {
  const service = new VerifyMixinTargetService(buildDeps({}));
  await assert.rejects(
    () =>
      service.execute({
        owner: "net.minecraft.world.entity.LivingEntity",
        member: { kind: "method", name: "tick" }
      } as VerifyMixinTargetInput),
    (err: unknown) => {
      assert.ok(isAppError(err));
      assert.equal((err as { code: string }).code, ERROR_CODES.INVALID_INPUT);
      const details = (err as { details?: { fieldErrors?: Array<{ path?: string }> } }).details ?? {};
      assert.equal(details.fieldErrors?.[0]?.path, "target");
      return true;
    }
  );
});

test("C21: empty owner throws ERR_INVALID_INPUT", async () => {
  const service = new VerifyMixinTargetService(buildDeps({}));
  await assert.rejects(
    () =>
      service.execute({
        ...baseInput,
        owner: "   ",
        member: { kind: "method", name: "tick" }
      }),
    (err: unknown) => {
      assert.ok(isAppError(err));
      assert.equal((err as { code: string }).code, ERROR_CODES.INVALID_INPUT);
      assert.match((err as { message: string }).message, /owner must be non-empty/);
      return true;
    }
  );
});

test("C22: empty member.name throws ERR_INVALID_INPUT", async () => {
  const service = new VerifyMixinTargetService(buildDeps({}));
  await assert.rejects(
    () =>
      service.execute({
        ...baseInput,
        member: { kind: "method", name: "  " }
      }),
    (err: unknown) => {
      assert.ok(isAppError(err));
      assert.equal((err as { code: string }).code, ERROR_CODES.INVALID_INPUT);
      assert.match((err as { message: string }).message, /member\.name must be non-empty/);
      return true;
    }
  );
});

test("C23: resolved artifact without a binary jar throws ERR_CONTEXT_UNRESOLVED", async () => {
  const service = new VerifyMixinTargetService({
    resolveArtifact: async () => ({
      artifactId: "minecraft-1.21.10",
      mappingApplied: "obfuscated",
      binaryJarPath: undefined,
      provenance: undefined,
      warnings: []
    }),
    getSignature: async () => {
      throw new Error("getSignature must not be reached when the binary jar is missing");
    }
  });
  await assert.rejects(
    () =>
      service.execute({
        ...baseInput,
        member: { kind: "method", name: "tick" }
      }),
    (err: unknown) => {
      assert.ok(isAppError(err));
      assert.equal((err as { code: string }).code, ERROR_CODES.CONTEXT_UNRESOLVED);
      const details = (err as { details?: { artifactId?: string } }).details ?? {};
      assert.equal(details.artifactId, "minecraft-1.21.10");
      return true;
    }
  );
});

test("C24: autoRemap without a findMapping translator throws ERR_NAMESPACE_MISMATCH", async () => {
  // buildDeps supplies no findMapping translator, so autoRemap cannot run.
  const service = new VerifyMixinTargetService(buildDeps({}));
  await assert.rejects(
    () =>
      service.execute({
        owner: "net.minecraft.world.entity.LivingEntity",
        member: { kind: "method", name: "tick" },
        target: { kind: "version", value: "1.21.10" },
        mapping: "yarn",
        autoRemap: true
      }),
    (err: unknown) => {
      assert.ok(isAppError(err));
      assert.equal((err as { code: string }).code, ERROR_CODES.NAMESPACE_MISMATCH);
      assert.match((err as { message: string }).message, /no mapping translator configured/);
      return true;
    }
  );
});

test("C25: autoRemap with no resolvable version throws ERR_INVALID_INPUT", async () => {
  // Translator present, but neither resolved.version nor a version-kind target
  // can supply a Minecraft version for find-mapping.
  const service = new VerifyMixinTargetService({
    resolveArtifact: async () => ({
      artifactId: "minecraft-workspace",
      mappingApplied: "obfuscated",
      binaryJarPath: "/tmp/fake.jar",
      version: undefined,
      provenance: undefined,
      warnings: []
    }),
    findMapping: async () => ({ resolved: false }),
    getSignature: async () => {
      throw new Error("getSignature must not be reached when the version cannot be resolved");
    }
  });
  await assert.rejects(
    () =>
      service.execute({
        owner: "net.minecraft.world.entity.LivingEntity",
        member: { kind: "method", name: "tick" },
        target: { kind: "workspace" },
        projectPath: "/workspace/demo-mod",
        mapping: "yarn",
        autoRemap: true
      }),
    (err: unknown) => {
      assert.ok(isAppError(err));
      assert.equal((err as { code: string }).code, ERROR_CODES.INVALID_INPUT);
      assert.match((err as { message: string }).message, /needs a Minecraft version/);
      return true;
    }
  );
});

test("C26: decodeAccessFlags labels static, final, abstract, and package-private members", async () => {
  const service = new VerifyMixinTargetService(
    buildDeps({
      methods: [
        { ownerFqn: "Owner", name: "pkg", javaSignature: "void pkg()", jvmDescriptor: "()V", accessFlags: 0x0000, isSynthetic: false },
        { ownerFqn: "Owner", name: "stat", javaSignature: "static void stat()", jvmDescriptor: "()V", accessFlags: 0x0008, isSynthetic: false },
        { ownerFqn: "Owner", name: "fin", javaSignature: "final void fin()", jvmDescriptor: "()V", accessFlags: 0x0010, isSynthetic: false },
        { ownerFqn: "Owner", name: "abs", javaSignature: "abstract void abs()", jvmDescriptor: "()V", accessFlags: 0x0400, isSynthetic: false }
      ]
    })
  );
  const expectations: Array<{ name: string; flags: string[] }> = [
    { name: "pkg", flags: ["package-private"] },
    { name: "stat", flags: ["static"] },
    { name: "fin", flags: ["final"] },
    { name: "abs", flags: ["abstract"] }
  ];
  for (const { name, flags } of expectations) {
    const result = await service.execute({
      ...baseInput,
      member: { kind: "method", name, descriptor: "()V" }
    });
    assert.equal(result.exists, true, name);
    assert.deepEqual(result.matches[0]?.accessFlags, flags, name);
  }
});

test("C27: @Shadow @Final snippet emitted for a private final field", async () => {
  const service = new VerifyMixinTargetService(
    buildDeps({
      fields: [
        {
          ownerFqn: "Owner",
          name: "MAX_HEALTH",
          javaSignature: "private final int MAX_HEALTH",
          jvmDescriptor: "I",
          accessFlags: 0x0002 | 0x0010,
          isSynthetic: false
        }
      ]
    })
  );
  const result = await service.execute({
    ...baseInput,
    member: { kind: "field", name: "MAX_HEALTH" }
  });
  assert.deepEqual(result.matches[0]?.accessFlags, ["private", "final"]);
  assert.equal(result.accessorAdvice?.suggestedAnnotation, "@Shadow");
  assert.match(result.accessorAdvice?.exampleSnippet ?? "", /@Shadow @Final\nprivate <type> MAX_HEALTH;/);
});

test("C28: getSignature errors other than CLASS_NOT_FOUND propagate unchanged", async () => {
  const boom = new Error("explorer backend exploded");
  const service = new VerifyMixinTargetService(buildDeps({ signatureError: boom }));
  await assert.rejects(
    () =>
      service.execute({
        ...baseInput,
        member: { kind: "method", name: "tick" }
      }),
    (err: unknown) => {
      // Non CLASS_NOT_FOUND failures are rethrown as-is (no find-class wrapping).
      assert.equal(err, boom);
      assert.equal(isAppError(err), false);
      return true;
    }
  );
});

test("C29: the missing-binary-jar failure classifies as tool_issue and carries a repair-oriented nextAction", async () => {
  // The artifact was picked by the TOOL, not named by the caller: whether it
  // carries a binary jar is not something the request can express. Published
  // under the code-keyed `code_issue` default it invites an endless retry of an
  // input that was never at fault.
  const service = new VerifyMixinTargetService({
    resolveArtifact: async () => ({
      artifactId: "minecraft-1.21.10",
      mappingApplied: "obfuscated",
      binaryJarPath: undefined,
      provenance: undefined,
      warnings: []
    }),
    getSignature: async () => {
      throw new Error("getSignature must not be reached when the binary jar is missing");
    }
  });
  await assert.rejects(
    () =>
      service.execute({
        ...baseInput,
        member: { kind: "method", name: "tick" }
      }),
    (err: unknown) => {
      assert.ok(isAppError(err));
      const details = (err as { details?: { issueOrigin?: string; nextAction?: string } }).details ?? {};
      assert.equal(typeof details.nextAction, "string");
      assert.ok((details.nextAction ?? "").trim().length > 0, "nextAction must be non-empty");

      // What this test's title claims is a property of the PUBLISHED envelope,
      // not of a field the throw site happened to set on `details`. The two
      // only coincide when the emission path honours the per-site override, so
      // assert on the envelope: map the caught error through the same builder
      // the tool path uses, with the same `{ tool, normalizedInput }` context
      // src/index.ts passes.
      const problem = mapErrorToProblem(err, "req-c29-missing-binary-jar", {
        tool: "verify-mixin-target",
        normalizedInput: { ...baseInput, member: { kind: "method", name: "tick" } }
      });

      // Guards the assertion below against passing for the wrong reason:
      // ERR_CONTEXT_UNRESOLVED's code-keyed default is `code_issue`, so
      // `tool_issue` on the wire can ONLY come from the override being applied
      // during emission. If mapErrorToProblem ever stopped honouring it, the
      // details field would still read `tool_issue` and the envelope would not.
      assert.equal(issueOriginForErrorCode(problem.code), "code_issue");
      assert.equal(
        problem.issueOrigin,
        "tool_issue",
        "a tool-resolved artifact with no binary jar is a tool-side gap, not a caller mistake"
      );

      // retryClass has no per-throw-site override seam and must stay purely
      // code-derived here, pinning that deliberately-deferred decision at this
      // site: `details.issueOrigin` moves one half of the pair and not the other.
      assert.equal(problem.retryClass, retryClassForErrorCode(problem.code));
      assert.equal(problem.retryClass, "input");

      // The repair guidance must reach the wire, not just sit on `details`.
      assert.deepEqual(problem.hints, [(details.nextAction ?? "").trim()]);
      return true;
    }
  );
});

test("C29b: the missing-binary-jar failure stays code_issue when the caller named the jar directly", async () => {
  // Sibling of C29: here the caller named the exact jar via
  // target: { kind: "jar", ... }, so having no binary companion is the
  // caller's own input to fix. The override must not fire.
  const service = new VerifyMixinTargetService({
    resolveArtifact: async () => ({
      artifactId: "caller-named-sources-only",
      mappingApplied: "obfuscated",
      binaryJarPath: undefined,
      provenance: undefined,
      warnings: []
    }),
    getSignature: async () => {
      throw new Error("getSignature must not be reached when the binary jar is missing");
    }
  });
  await assert.rejects(
    () =>
      service.execute({
        owner: baseInput.owner,
        target: { kind: "jar", value: "/tmp/caller-picked-sources.jar" },
        member: { kind: "method", name: "tick" }
      }),
    (err: unknown) => {
      assert.ok(isAppError(err));
      const details = (err as { details?: { issueOrigin?: string } }).details ?? {};
      const problem = mapErrorToProblem(err, "req-c29b-caller-named-jar", {
        tool: "verify-mixin-target",
        normalizedInput: {
          owner: baseInput.owner,
          target: { kind: "jar", value: "/tmp/caller-picked-sources.jar" },
          member: { kind: "method", name: "tick" }
        }
      }) as { issueOrigin: string };
      assert.equal(details.issueOrigin, undefined);
      assert.equal(
        problem.issueOrigin,
        "code_issue",
        "the caller named this jar directly, so a missing binary companion is their input to fix"
      );
      return true;
    }
  );
});

const ACC_PUBLIC = 0x0001;
const ACC_PRIVATE = 0x0002;
const ACC_STATIC = 0x0008;
const ACC_FINAL = 0x0010;
const ACC_BRIDGE_SYNTHETIC = 0x1040;
const ACC_SYNTHETIC = 0x1000;

function member(name: string, jvmDescriptor: string, accessFlags: number, isSynthetic: boolean): Member {
  return {
    ownerFqn: "Owner",
    name,
    javaSignature: `${name}${jvmDescriptor}`,
    jvmDescriptor,
    accessFlags,
    isSynthetic
  };
}

test("a lambda body that only exists as a synthetic method is found by name", async () => {
  const service = new VerifyMixinTargetService(
    buildDeps({
      methods: [
        member("tick", "()V", ACC_PUBLIC, false),
        member("lambda$tick$0", "(I)V", ACC_PRIVATE | ACC_SYNTHETIC, true)
      ]
    })
  );
  const result = await service.execute({
    ...baseInput,
    member: { kind: "method", name: "lambda$tick$0" }
  });
  assert.equal(result.exists, true);
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0]!.name, "lambda$tick$0");
  assert.equal(result.matches[0]!.descriptor, "(I)V");
});

test("a synthetic field such as $VALUES is found by name", async () => {
  const service = new VerifyMixinTargetService(
    buildDeps({
      fields: [
        member("NORTH", "LOwner;", ACC_PUBLIC | ACC_STATIC | ACC_FINAL, false),
        member("$VALUES", "[LOwner;", ACC_PRIVATE | ACC_STATIC | ACC_FINAL | ACC_SYNTHETIC, true)
      ]
    })
  );
  const result = await service.execute({
    ...baseInput,
    member: { kind: "field", name: "$VALUES" }
  });
  assert.equal(result.exists, true);
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0]!.name, "$VALUES");
  assert.equal(result.matches[0]!.descriptor, "[LOwner;");
});

const bridgePair = () => [
  member("apply", "(Ljava/lang/String;)Ljava/lang/String;", ACC_PUBLIC, false),
  member("apply", "(Ljava/lang/Object;)Ljava/lang/Object;", ACC_PUBLIC | ACC_BRIDGE_SYNTHETIC, true)
];

test("a real method and a bridge sharing a name, no descriptor, answers with the real method only", async () => {
  const service = new VerifyMixinTargetService(buildDeps({ methods: bridgePair() }));
  const result = await service.execute({
    ...baseInput,
    member: { kind: "method", name: "apply" }
  });
  assert.equal(result.exists, true);
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0]!.descriptor, "(Ljava/lang/String;)Ljava/lang/String;");
  assert.ok(result.accessorAdvice, "a single match keeps its accessorAdvice");
});

test("the bridge's descriptor finds the bridge", async () => {
  const service = new VerifyMixinTargetService(buildDeps({ methods: bridgePair() }));
  const result = await service.execute({
    ...baseInput,
    member: { kind: "method", name: "apply", descriptor: "(Ljava/lang/Object;)Ljava/lang/Object;" }
  });
  assert.equal(result.exists, true);
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0]!.descriptor, "(Ljava/lang/Object;)Ljava/lang/Object;");
  assert.ok(result.matches[0]!.accessFlags.includes("bridge"));
});

test("the real method's descriptor finds the real method", async () => {
  const service = new VerifyMixinTargetService(buildDeps({ methods: bridgePair() }));
  const result = await service.execute({
    ...baseInput,
    member: { kind: "method", name: "apply", descriptor: "(Ljava/lang/String;)Ljava/lang/String;" }
  });
  assert.equal(result.exists, true);
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0]!.descriptor, "(Ljava/lang/String;)Ljava/lang/String;");
  assert.equal(result.matches[0]!.accessFlags.includes("bridge"), false);
});

test("a miss suggests only non-synthetic names", async () => {
  const service = new VerifyMixinTargetService(
    buildDeps({
      methods: [
        member("tickServer", "()V", ACC_PUBLIC, false),
        member("lambda$tickServer$0", "()V", ACC_PRIVATE | ACC_SYNTHETIC, true)
      ]
    })
  );
  const result = await service.execute({
    ...baseInput,
    member: { kind: "method", name: "tickServr" }
  });
  assert.equal(result.exists, false);
  assert.equal(result.candidates.some((c) => c.name === "tickServer"), true);
  assert.equal(
    result.candidates.some((c) => c.name.startsWith("lambda$")),
    false,
    "synthetic names must not appear as suggestions"
  );
});

test("a descriptor mismatch on a name shared by a real method and a bridge lists only the real method as a candidate", async () => {
  const service = new VerifyMixinTargetService(buildDeps({ methods: bridgePair() }));
  const result = await service.execute({
    ...baseInput,
    member: { kind: "method", name: "apply", descriptor: "()V" }
  });
  assert.equal(result.exists, false);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0]!.descriptor, "(Ljava/lang/String;)Ljava/lang/String;");
});

const ACC_PRIVATE_STATIC_SYNTHETIC = ACC_PRIVATE | ACC_STATIC | ACC_SYNTHETIC;

test("an @Invoker template for a static lambda body is declared static", async () => {
  const service = new VerifyMixinTargetService(
    buildDeps({ methods: [member("lambda$tick$0", "(I)V", ACC_PRIVATE_STATIC_SYNTHETIC, true)] })
  );
  const result = await service.execute({
    ...baseInput,
    member: { kind: "method", name: "lambda$tick$0" },
    mixinMemberName: "invokeTick"
  });
  assert.equal(result.accessorAdvice?.suggestedAnnotation, "@Invoker");
  assert.equal(
    result.accessorAdvice?.exampleSnippet,
    '@Invoker("lambda$tick$0")\nstatic <returnType> invokeTick(<params>) {\n    throw new AssertionError();\n}'
  );
});

test("an @Accessor getter template for a static $VALUES field is declared static", async () => {
  const service = new VerifyMixinTargetService(
    buildDeps({ fields: [member("$VALUES", "[LOwner;", ACC_PRIVATE_STATIC_SYNTHETIC | ACC_FINAL, true)] })
  );
  const result = await service.execute({
    ...baseInput,
    member: { kind: "field", name: "$VALUES" },
    mixinMemberName: "getValues"
  });
  assert.equal(result.accessorAdvice?.suggestedAnnotation, "@Accessor");
  assert.equal(
    result.accessorAdvice?.exampleSnippet,
    '@Accessor("$VALUES")\nstatic <returnType> getValues() {\n    throw new AssertionError();\n}'
  );
});

test("an @Accessor setter template for a static field is declared static", async () => {
  const service = new VerifyMixinTargetService(
    buildDeps({ fields: [member("counter", "I", ACC_PRIVATE | ACC_STATIC, false)] })
  );
  const result = await service.execute({
    ...baseInput,
    member: { kind: "field", name: "counter" },
    mixinMemberName: "setCounter"
  });
  assert.equal(result.accessorAdvice?.suggestedAnnotation, "@Accessor");
  assert.equal(
    result.accessorAdvice?.exampleSnippet,
    '@Accessor("counter")\nstatic void setCounter(<type> value) {\n    throw new AssertionError();\n}'
  );
});

test("a @Shadow method template for a static private method is declared static", async () => {
  const service = new VerifyMixinTargetService(
    buildDeps({ methods: [member("helper", "()V", ACC_PRIVATE | ACC_STATIC, false)] })
  );
  const result = await service.execute({
    ...baseInput,
    member: { kind: "method", name: "helper" },
    mixinMemberName: "helperShadow"
  });
  assert.equal(result.accessorAdvice?.suggestedAnnotation, "@Shadow");
  assert.equal(
    result.accessorAdvice?.exampleSnippet,
    "@Shadow\nprivate static <returnType> helper(<params>) {\n    throw new AssertionError();\n}"
  );
});

test("the candidate templates for a static private method without mixinMemberName are declared static", async () => {
  const service = new VerifyMixinTargetService(
    buildDeps({ methods: [member("helper", "()V", ACC_PRIVATE | ACC_STATIC, false)] })
  );
  const result = await service.execute({
    ...baseInput,
    member: { kind: "method", name: "helper" }
  });
  const snippets = result.accessorAdvice?.candidates?.map((c) => c.exampleSnippet);
  assert.deepEqual(snippets, [
    "@Shadow\nprivate static <returnType> helper(<params>) {\n    throw new AssertionError();\n}",
    '@Invoker("helper")\nstatic <returnType> invokeHelper(<params>) {\n    throw new AssertionError();\n}'
  ]);
});

test("the templates for non-static private members keep the instance form", async () => {
  const methodService = new VerifyMixinTargetService(
    buildDeps({ methods: [member("helper", "()V", ACC_PRIVATE, false)] })
  );
  const invoker = await methodService.execute({
    ...baseInput,
    member: { kind: "method", name: "helper" },
    mixinMemberName: "invokeHelper"
  });
  assert.equal(
    invoker.accessorAdvice?.exampleSnippet,
    '@Invoker("helper")\n<returnType> invokeHelper(<params>);'
  );
  const shadow = await methodService.execute({
    ...baseInput,
    member: { kind: "method", name: "helper" },
    mixinMemberName: "helperShadow"
  });
  assert.equal(shadow.accessorAdvice?.exampleSnippet, "@Shadow\nprivate <returnType> helper(<params>) {\n    throw new AssertionError();\n}");
  const fieldService = new VerifyMixinTargetService(
    buildDeps({ fields: [member("counter", "I", ACC_PRIVATE, false)] })
  );
  const getter = await fieldService.execute({
    ...baseInput,
    member: { kind: "field", name: "counter" },
    mixinMemberName: "getCounter"
  });
  assert.equal(getter.accessorAdvice?.exampleSnippet, '@Accessor("counter")\n<returnType> getCounter();');
  const setter = await fieldService.execute({
    ...baseInput,
    member: { kind: "field", name: "counter" },
    mixinMemberName: "setCounter"
  });
  assert.equal(setter.accessorAdvice?.exampleSnippet, '@Accessor("counter")\nvoid setCounter(<type> value);');
});

test("a mixin member name prefixed with a mod id and $ follows the accessor and invoker conventions of the rest", async () => {
  const fieldService = new VerifyMixinTargetService(buildDeps({ fields: [member("active", "Z", ACC_PRIVATE, false)] }));
  const methodService = new VerifyMixinTargetService(buildDeps({ methods: [member("tick", "()V", ACC_PRIVATE, false)] }));
  const advice = async (service: VerifyMixinTargetService, kind: "field" | "method", name: string, mixinMemberName: string) => {
    const result = await service.execute({ ...baseInput, member: { kind, name }, mixinMemberName });
    return [result.accessorAdvice?.suggestedAnnotation, result.accessorAdvice?.exampleSnippet];
  };

  // The snippet keeps the declared name and takes its getter, setter or invoker form from the rest.
  assert.deepEqual(await advice(fieldService, "field", "active", "examplemod$isActive"), [
    "@Accessor",
    '@Accessor("active")\n<returnType> examplemod$isActive();'
  ]);
  assert.deepEqual(await advice(fieldService, "field", "active", "examplemod$setActive"), [
    "@Accessor",
    '@Accessor("active")\nvoid examplemod$setActive(<type> value);'
  ]);
  assert.deepEqual(await advice(methodService, "method", "tick", "examplemod$invokeTick"), [
    "@Invoker",
    '@Invoker("tick")\n<returnType> examplemod$invokeTick(<params>);'
  ]);
  const alias = await fieldService.execute({
    ...baseInput, member: { kind: "field", name: "active" }, mixinMemberName: "examplemod$getEnabled"
  });
  assert.match(alias.accessorAdvice?.reasoning ?? "", /explicitly names the field "active"/);
  // A name that follows no convention after its prefix stays a @Shadow.
  assert.deepEqual(await advice(fieldService, "field", "active", "examplemod$active"), [
    "@Shadow",
    "@Shadow\nprivate <type> active;"
  ]);
  // A visible target still needs no accessor or invoker, whatever the name.
  const visible = new VerifyMixinTargetService(buildDeps({ methods: [member("tick", "()V", ACC_PUBLIC, false)] }));
  assert.equal((await advice(visible, "method", "tick", "examplemod$invokeTick"))[0], "@Inject-only");
});
