import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ProviderInstanceContext,
  ProviderInstanceHooks,
  ResolvedProviderInstance,
} from "@getpaseo/plugin/server/provider";
import {
  DEFAULT_PROFILE_FIELD,
  DSH_HOME_FIELD,
  DSH_INSTANCE_FIELDS,
  DshInstanceSettingsSchema,
  ISOLATION_FIELD,
  PASEO_DSH_ISOLATE,
  PASEO_DSH_PROFILE,
  createDshInstanceHooks,
  dshInstanceHooks,
  instanceDefaultsFromEnv,
  type DshInstanceSettings,
  type DshIsolation,
} from "./instances.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "dsh-instances-"));
  roots.push(root);
  return root;
}

function settings(overrides: Partial<DshInstanceSettings> = {}): DshInstanceSettings {
  return { defaultProfile: "web", isolation: "auto", ...overrides };
}

function context(
  instanceSettings: DshInstanceSettings,
  env: Readonly<Record<string, string>> = {},
): ProviderInstanceContext<DshInstanceSettings> {
  return {
    id: "dsh-custom",
    baseProvider: "dsh-web",
    directories: {},
    settings: instanceSettings,
    secrets: {},
    env,
  };
}

async function resolve(
  hooks: ProviderInstanceHooks<DshInstanceSettings>,
  ctx: ProviderInstanceContext<DshInstanceSettings>,
): Promise<ResolvedProviderInstance> {
  if (hooks.resolveInstance === undefined) throw new Error("hooks must implement resolveInstance");
  return await hooks.resolveInstance(ctx);
}

/** The resolveInstance error, or a test failure when it did not reject. */
async function resolveError(
  hooks: ProviderInstanceHooks<DshInstanceSettings>,
  ctx: ProviderInstanceContext<DshInstanceSettings>,
): Promise<Error> {
  try {
    await resolve(hooks, ctx);
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error("expected resolveInstance to reject");
}

describe("instance identity constants", () => {
  it("publishes the env var names and field keys the instance contract uses", () => {
    expect(PASEO_DSH_PROFILE).toBe("PASEO_DSH_PROFILE");
    expect(PASEO_DSH_ISOLATE).toBe("PASEO_DSH_ISOLATE");
    expect([DSH_HOME_FIELD, DEFAULT_PROFILE_FIELD, ISOLATION_FIELD]).toEqual([
      "dshHome",
      "defaultProfile",
      "isolation",
    ]);
  });
});

describe("DSH_INSTANCE_FIELDS", () => {
  it("declares the three plain field descriptors in order", () => {
    expect(DSH_INSTANCE_FIELDS.map((field) => field.key)).toEqual([
      "dshHome",
      "defaultProfile",
      "isolation",
    ]);
    for (const field of DSH_INSTANCE_FIELDS) {
      // Plain wire data: the round-trip loses nothing and drops nothing.
      expect(JSON.parse(JSON.stringify(field))).toStrictEqual(field);
    }
  });

  it("describes DSH home as an existing daemon-side home with an ambient fallback", () => {
    const field = DSH_INSTANCE_FIELDS.find((entry) => entry.key === DSH_HOME_FIELD);
    expect(field).toMatchObject({
      type: "text",
      key: "dshHome",
      label: "DSH home",
      required: false,
      placeholder: "~/.dsh",
    });
    expect(field?.description).toMatch(/existing DSH home/i);
    expect(field?.description).toMatch(/Paseo daemon machine/i);
    expect(field?.description).toMatch(/credentials/i);
    expect(field?.description).toMatch(/profiles/i);
    expect(field?.description).toMatch(/sessions/i);
    expect(field?.description).toMatch(/empty.*ambient DSH home/i);
  });

  it("describes the default profile and that a per-session option overrides it", () => {
    const field = DSH_INSTANCE_FIELDS.find((entry) => entry.key === DEFAULT_PROFILE_FIELD);
    expect(field).toMatchObject({
      type: "text",
      key: "defaultProfile",
      label: "Default profile",
      placeholder: "web",
    });
    expect(field?.description).toMatch(/per-session profile option overrides/i);
  });

  it("describes isolation as a select defaulting to auto with the three choices", () => {
    const field = DSH_INSTANCE_FIELDS.find((entry) => entry.key === ISOLATION_FIELD);
    expect(field).toMatchObject({
      type: "select",
      key: "isolation",
      label: "Outward-row isolation",
      default: "auto",
    });
    if (field?.type !== "select") throw new Error("expected the isolation field to be a select");
    expect(field.options).toEqual([
      { value: "auto", label: "Auto-detect" },
      { value: "on", label: "Isolate" },
      { value: "off", label: "Leave profile unchanged" },
    ]);
  });

  it("keeps the schema keys aligned with the field descriptors", () => {
    expect(Object.keys(DshInstanceSettingsSchema.shape)).toEqual(
      DSH_INSTANCE_FIELDS.map((field) => field.key),
    );
  });
});

describe("DshInstanceSettingsSchema", () => {
  it("applies the web profile and auto isolation defaults", () => {
    expect(DshInstanceSettingsSchema.parse({})).toStrictEqual({
      defaultProfile: "web",
      isolation: "auto",
    });
  });

  it("trims settings and treats a blank DSH home as unset", () => {
    expect(
      DshInstanceSettingsSchema.parse({
        dshHome: "  /tmp/dsh-home  ",
        defaultProfile: "  main  ",
        isolation: "on",
      }),
    ).toStrictEqual({
      dshHome: "/tmp/dsh-home",
      defaultProfile: "main",
      isolation: "on",
    });
    expect(DshInstanceSettingsSchema.parse({ dshHome: "   " }).dshHome).toBeUndefined();
  });

  it("treats an empty or whitespace-only default profile as the web default", () => {
    expect(DshInstanceSettingsSchema.parse({ defaultProfile: "" }).defaultProfile).toBe("web");
    expect(DshInstanceSettingsSchema.parse({ defaultProfile: "   " }).defaultProfile).toBe("web");
  });

  it("rejects profile names containing path separators or dot segments", () => {
    for (const defaultProfile of [".", "..", "../main", "main/sub", "main\\sub", "..\\main"]) {
      expect(DshInstanceSettingsSchema.safeParse({ defaultProfile }).success).toBe(false);
    }
    const unsafe = DshInstanceSettingsSchema.safeParse({ defaultProfile: "main/sub" });
    if (unsafe.success) throw new Error("expected an unsafe profile to be rejected");
    expect(unsafe.error.issues.some((issue) => issue.path.join(".") === "defaultProfile")).toBe(
      true,
    );
    expect(unsafe.error.issues.map((issue) => issue.message).join(" ")).toMatch(/path separators/i);
  });

  it("accepts plain profile names and rejects unknown isolation values", () => {
    for (const defaultProfile of ["web", "main", "custom-role", "team.profile", "2026-plan"]) {
      expect(DshInstanceSettingsSchema.parse({ defaultProfile }).defaultProfile).toBe(
        defaultProfile,
      );
    }
    for (const isolation of ["auto", "on", "off"] as const) {
      expect(DshInstanceSettingsSchema.parse({ isolation }).isolation).toBe(isolation);
    }
    expect(DshInstanceSettingsSchema.safeParse({ isolation: "maybe" }).success).toBe(false);
    expect(DshInstanceSettingsSchema.safeParse({ isolation: "true" }).success).toBe(false);
  });
});

describe("createDshInstanceHooks", () => {
  it("resolves a custom home with profile and isolation env, unsetting the ambient API key", async () => {
    const root = scratch();
    const home = join(root, "custom-dsh");
    mkdirSync(home);
    const hooks = createDshInstanceHooks({ homedir: () => join(root, "fake-home") });
    const resolved = await resolve(
      hooks,
      context(settings({ dshHome: home, defaultProfile: "main", isolation: "on" }), {
        // The user's explicit instance env is layered later by Paseo and must
        // not be merged or overwritten here.
        DEEPSEEK_API_KEY: "explicit-key",
        DSH_HOME: "/explicit/home",
        PASEO_DSH_PROFILE: "explicit-profile",
      }),
    );
    expect(resolved).toEqual({
      env: {
        DSH_HOME: home,
        PASEO_DSH_PROFILE: "main",
        PASEO_DSH_ISOLATE: "on",
      },
      unsetEnv: ["DEEPSEEK_API_KEY"],
    });
  });

  it("leaves the ambient home and its credential lookup untouched when no home is configured", async () => {
    const root = scratch();
    const hooks = createDshInstanceHooks({ homedir: () => join(root, "fake-home") });
    const resolved = await resolve(
      hooks,
      context(settings({ defaultProfile: "web", isolation: "off" })),
    );
    expect(resolved.env).toEqual({
      PASEO_DSH_PROFILE: "web",
      PASEO_DSH_ISOLATE: "off",
    });
    expect(resolved.unsetEnv).toBeUndefined();
    expect("unsetEnv" in resolved).toBe(false);
    expect("args" in resolved).toBe(false);
  });

  it("treats an empty or whitespace DSH home as the ambient home", async () => {
    const root = scratch();
    const hooks = createDshInstanceHooks({ homedir: () => join(root, "fake-home") });
    for (const dshHome of ["", "   "]) {
      const resolved = await resolve(hooks, context(settings({ dshHome })));
      expect(resolved.env).toEqual({
        PASEO_DSH_PROFILE: "web",
        PASEO_DSH_ISOLATE: "auto",
      });
      expect("unsetEnv" in resolved).toBe(false);
    }
  });

  it("expands ~ and ~/ against the injected home directory", async () => {
    const root = scratch();
    const fakeHome = join(root, "home");
    const nestedHome = join(fakeHome, "alt-dsh");
    mkdirSync(nestedHome, { recursive: true });
    const hooks = createDshInstanceHooks({ homedir: () => fakeHome });

    const bare = await resolve(hooks, context(settings({ dshHome: "~" })));
    expect(bare.env).toEqual({
      DSH_HOME: fakeHome,
      PASEO_DSH_PROFILE: "web",
      PASEO_DSH_ISOLATE: "auto",
    });

    const slash = await resolve(hooks, context(settings({ dshHome: "~/" })));
    expect(slash.env?.DSH_HOME).toBe(fakeHome);

    const nested = await resolve(hooks, context(settings({ dshHome: "  ~/alt-dsh  " })));
    expect(nested.env).toEqual({
      DSH_HOME: nestedHome,
      PASEO_DSH_PROFILE: "web",
      PASEO_DSH_ISOLATE: "auto",
    });
    expect(nested.unsetEnv).toEqual(["DEEPSEEK_API_KEY"]);
  });

  it("uses the injected stat check for a virtual home", async () => {
    const checked: string[] = [];
    const expected = join("/virtual-home", "custom-dsh");
    const hooks = createDshInstanceHooks({
      homedir: () => "/virtual-home",
      stat: (path) => {
        checked.push(path);
        return { isDirectory: () => true };
      },
    });
    const resolved = await resolve(hooks, context(settings({ dshHome: "~/custom-dsh" })));
    expect(checked).toEqual([expected]);
    expect(resolved.env).toEqual({
      DSH_HOME: expected,
      PASEO_DSH_PROFILE: "web",
      PASEO_DSH_ISOLATE: "auto",
    });
    expect(resolved.unsetEnv).toEqual(["DEEPSEEK_API_KEY"]);
  });

  it("rejects relative DSH home paths with a clear message", async () => {
    const root = scratch();
    const hooks = createDshInstanceHooks({ homedir: () => join(root, "home") });
    for (const dshHome of ["relative/dsh", "./dsh", "dsh", "~other/dsh"]) {
      const error = await resolveError(hooks, context(settings({ dshHome })));
      expect(error.message).toMatch(/DSH home must be an absolute path or start with "~\/"/);
      expect(error.message).toMatch(/relative paths/i);
      expect(error.message).toContain(JSON.stringify(dshHome));
    }
  });

  it("rejects a missing DSH home and names the path", async () => {
    const root = scratch();
    const missing = join(root, "missing-home");
    const hooks = createDshInstanceHooks({ homedir: () => join(root, "home") });
    const error = await resolveError(hooks, context(settings({ dshHome: missing })));
    expect(error.message).toContain(missing);
    expect(error.message).toMatch(/does not exist/i);
    expect(error.message).toMatch(/existing directory/i);
  });

  it("rejects a DSH home that is a file rather than a directory", async () => {
    const root = scratch();
    const file = join(root, "not-a-directory");
    writeFileSync(file, "not a home", "utf8");
    const hooks = createDshInstanceHooks({ homedir: () => join(root, "home") });
    const error = await resolveError(hooks, context(settings({ dshHome: file })));
    expect(error.message).toContain(file);
    expect(error.message).toMatch(/is not a directory/i);
    expect(error.message).toMatch(/existing directory/i);
  });

  it("rejects unsafe profiles and invalid isolation even if they bypass the schema", async () => {
    const root = scratch();
    const hooks = createDshInstanceHooks({ homedir: () => join(root, "home") });
    for (const defaultProfile of [".", "..", "main/sub", "main\\sub"]) {
      const error = await resolveError(hooks, context({ defaultProfile, isolation: "auto" }));
      expect(error.message).toMatch(/Default profile/);
    }
    const blank = await resolve(
      hooks,
      context({ defaultProfile: "", isolation: "auto" }),
    );
    expect(blank.env?.PASEO_DSH_PROFILE).toBe("web");
    const isolationError = await resolveError(
      hooks,
      context({ defaultProfile: "web", isolation: "maybe" as DshIsolation }),
    );
    expect(isolationError.message).toMatch(/Outward-row isolation/);
  });

  it("creates no files in the configured or ambient home", async () => {
    const root = scratch();
    const ambientHome = join(root, "ambient-home");
    const customHome = join(root, "custom-dsh");
    mkdirSync(ambientHome);
    mkdirSync(customHome);
    const hooks = createDshInstanceHooks({ homedir: () => ambientHome });
    const before = readdirSync(root).sort();

    const custom = await resolve(hooks, context(settings({ dshHome: customHome })));
    const ambient = await resolve(hooks, context(settings()));

    expect(custom.env?.DSH_HOME).toBe(customHome);
    expect(ambient.env?.DSH_HOME).toBeUndefined();
    expect(readdirSync(root).sort()).toEqual(before);
    expect(readdirSync(ambientHome)).toEqual([]);
    expect(readdirSync(customHome)).toEqual([]);
  });

  it("returns no secrets or launch args", async () => {
    const root = scratch();
    const home = join(root, "dsh-home");
    mkdirSync(home);
    const hooks = createDshInstanceHooks({ homedir: () => join(root, "home") });
    const ctx: ProviderInstanceContext<DshInstanceSettings> = {
      ...context(settings({ dshHome: home, defaultProfile: "main" })),
      secrets: { DEEPSEEK_API_KEY: "sk-super-secret" },
    };
    const resolved = await resolve(hooks, ctx);
    expect(resolved.env).toEqual({
      DSH_HOME: home,
      PASEO_DSH_PROFILE: "main",
      PASEO_DSH_ISOLATE: "auto",
    });
    expect(JSON.stringify(resolved)).not.toContain("sk-super-secret");
    expect("args" in resolved).toBe(false);
  });

  it("round-trips the resolved isolation env through instanceDefaultsFromEnv", async () => {
    const root = scratch();
    const home = join(root, "dsh-home");
    mkdirSync(home);
    const hooks = createDshInstanceHooks({ homedir: () => join(root, "home") });
    for (const [isolation, expected] of [
      ["auto", "auto"],
      ["on", true],
      ["off", false],
    ] as const) {
      const resolved = await resolve(
        hooks,
        context(settings({ dshHome: home, defaultProfile: "main", isolation })),
      );
      expect(instanceDefaultsFromEnv(resolved.env ?? {})).toEqual({
        profile: "main",
        isolate: expected,
      });
    }
  });
});

describe("dshInstanceHooks", () => {
  it("exposes only settings fields/schema and resolveInstance", () => {
    expect(dshInstanceHooks.instanceSettings?.fields).toBe(DSH_INSTANCE_FIELDS);
    expect(dshInstanceHooks.instanceSettings?.schema).toBe(DshInstanceSettingsSchema);
    expect(typeof dshInstanceHooks.resolveInstance).toBe("function");
    expect(dshInstanceHooks.prepareInstance).toBeUndefined();
    expect(dshInstanceHooks.cleanupInstance).toBeUndefined();
    expect(dshInstanceHooks.signInCommand).toBeUndefined();
    expect(Object.keys(dshInstanceHooks).sort()).toEqual(["instanceSettings", "resolveInstance"]);
  });

  it("resolves the built-in defaults without touching the filesystem", async () => {
    const resolved = await resolve(dshInstanceHooks, context(settings()));
    expect(resolved).toEqual({
      env: {
        PASEO_DSH_PROFILE: "web",
        PASEO_DSH_ISOLATE: "auto",
      },
    });
  });
});

describe("instanceDefaultsFromEnv", () => {
  it("returns no defaults for an empty environment", () => {
    expect(instanceDefaultsFromEnv({})).toEqual({});
    expect(
      instanceDefaultsFromEnv({
        [PASEO_DSH_PROFILE]: undefined,
        [PASEO_DSH_ISOLATE]: undefined,
      }),
    ).toEqual({});
  });

  it("maps a non-empty safe profile", () => {
    expect(instanceDefaultsFromEnv({ [PASEO_DSH_PROFILE]: "main" })).toEqual({
      profile: "main",
    });
    expect(instanceDefaultsFromEnv({ [PASEO_DSH_PROFILE]: "  main  " })).toEqual({
      profile: "main",
    });
  });

  it("ignores an empty or unsafe profile", () => {
    for (const profile of ["", "   ", ".", "..", "../main", "main/sub", "main\\sub"]) {
      expect(instanceDefaultsFromEnv({ [PASEO_DSH_PROFILE]: profile })).toEqual({});
    }
  });

  it("maps the isolation spellings on, true, off, false and auto", () => {
    expect(instanceDefaultsFromEnv({ [PASEO_DSH_ISOLATE]: "on" })).toEqual({ isolate: true });
    expect(instanceDefaultsFromEnv({ [PASEO_DSH_ISOLATE]: "true" })).toEqual({ isolate: true });
    expect(instanceDefaultsFromEnv({ [PASEO_DSH_ISOLATE]: "off" })).toEqual({ isolate: false });
    expect(instanceDefaultsFromEnv({ [PASEO_DSH_ISOLATE]: "false" })).toEqual({ isolate: false });
    expect(instanceDefaultsFromEnv({ [PASEO_DSH_ISOLATE]: "auto" })).toEqual({ isolate: "auto" });
    expect(instanceDefaultsFromEnv({ [PASEO_DSH_ISOLATE]: "  on  " })).toEqual({ isolate: true });
  });

  it("ignores unknown isolation values", () => {
    for (const value of ["", "  ", "yes", "1", "maybe", "enabled", "ON", "TRUE"]) {
      expect(instanceDefaultsFromEnv({ [PASEO_DSH_ISOLATE]: value })).toEqual({});
    }
  });

  it("keeps the valid default when the other env value is invalid", () => {
    expect(
      instanceDefaultsFromEnv({
        [PASEO_DSH_PROFILE]: "main",
        [PASEO_DSH_ISOLATE]: "off",
      }),
    ).toEqual({ profile: "main", isolate: false });
    expect(
      instanceDefaultsFromEnv({
        [PASEO_DSH_PROFILE]: "main/sub",
        [PASEO_DSH_ISOLATE]: "on",
      }),
    ).toEqual({ isolate: true });
    expect(
      instanceDefaultsFromEnv({
        [PASEO_DSH_PROFILE]: "main",
        [PASEO_DSH_ISOLATE]: "sometimes",
      }),
    ).toEqual({ profile: "main" });
  });
});
