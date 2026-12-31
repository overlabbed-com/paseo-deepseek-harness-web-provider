import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ensureStableLauncher,
  installStableLauncher,
  isManagedCheckout,
  launcherCommand,
  launcherCommandFor,
  stableLauncherPath,
} from "./launcher.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "launcher-"));
  roots.push(root);
  return root;
}

function pluginRoot(withScript: boolean): string {
  const root = scratch();
  if (withScript) {
    mkdirSync(join(root, "scripts"), { recursive: true });
    writeFileSync(join(root, "scripts", "dsh-web-host.sh"), "#!/bin/sh\n", "utf8");
  }
  return root;
}

/** A managed checkout: <base>/plugins/dsh-web-provider/<uuid>/checkout. */
function managedCheckout(base: string, uuid: string, withScript = true): string {
  const root = join(base, "plugins", "dsh-web-provider", uuid, "checkout");
  mkdirSync(root, { recursive: true });
  if (withScript) {
    mkdirSync(join(root, "scripts"), { recursive: true });
    writeFileSync(join(root, "scripts", "dsh-web-host.sh"), "#!/bin/sh\n", "utf8");
  }
  return root;
}

function writeConfig(base: string, path: string): void {
  writeFileSync(
    join(base, "config.json"),
    JSON.stringify({ plugins: { "dsh-web-provider": { source: "directory", path } } }),
    "utf8",
  );
}

describe("isManagedCheckout", () => {
  it("recognizes a checkout under plugins/<id>/", () => {
    expect(
      isManagedCheckout(
        "/home/u/.paseo/plugins/dsh-web-provider/abc-uuid/checkout",
        "/home/u/.paseo",
      ),
    ).toBe(true);
  });

  it("does not treat a plain directory install as managed", () => {
    expect(isManagedCheckout("/home/u/repos/paseo-dsh-web-provider", "/home/u/.paseo")).toBe(false);
  });

  it("does not match a sibling plugin whose id starts the same", () => {
    expect(
      isManagedCheckout(
        "/home/u/.paseo/plugins/dsh-web-provider-other/abc/checkout",
        "/home/u/.paseo",
      ),
    ).toBe(false);
  });
});

describe("launcherCommand", () => {
  it("uses the tracked launcher directly for a plain directory install", () => {
    const root = pluginRoot(true);
    expect(launcherCommandFor(root, scratch())).toBe(join(root, "scripts", "dsh-web-host.sh"));
  });

  it("falls back to dsh on PATH for a plain directory install without the script", () => {
    const root = pluginRoot(false);
    expect(launcherCommandFor(root, scratch())).toBe("dsh");
  });

  it("falls back to dsh on PATH when the plugin directory is unknown", () => {
    // An empty PASEO_HOME is what an unknown plugin directory looks like; the
    // real ~/.paseo on a developer machine would otherwise leak into the test.
    const emptyHome = scratch();
    const previous = process.env.PASEO_HOME;
    process.env.PASEO_HOME = emptyHome;
    try {
      expect(launcherCommand()).toBe("dsh");
    } finally {
      if (previous === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = previous;
    }
  });

  it("uses the stable stub once installed for a managed checkout, not the checkout's path", () => {
    const base = scratch();
    const root = managedCheckout(base, "uuid-1");
    ensureStableLauncher(base);
    const command = launcherCommandFor(root, base);
    expect(command).toBe(stableLauncherPath(base));
    expect(command.startsWith(root)).toBe(false);
    expect(readFileSync(stableLauncherPath(base), "utf8")).toContain("plugins.dsh-web-provider.path");
  });

  it("does not write the stub: the lookup is read-only", () => {
    const base = scratch();
    const root = managedCheckout(base, "uuid-1");
    expect(launcherCommandFor(root, base)).toBe(join(root, "scripts", "dsh-web-host.sh"));
    expect(existsSync(stableLauncherPath(base))).toBe(false);
  });

  it("falls back to dsh when no plugin directory can be resolved", () => {
    const base = scratch();
    expect(launcherCommandFor(undefined, base)).toBe("dsh");
  });

  it("registers the stable stub during an update, when config still names the old checkout", () => {
    // The exact 2026-12-19 failure: the new build loads while config.json still
    // points at the previous managed checkout.
    const base = scratch();
    const old = managedCheckout(base, "uuid-old");
    writeConfig(base, old);
    expect(installStableLauncher(base)).toBe(stableLauncherPath(base));
    const command = launcherCommandFor(old, base);
    expect(command).toBe(stableLauncherPath(base));
    expect(command.startsWith(old)).toBe(false);
  });

  it("places the stable stub in Paseo's explicit plugin data directory", () => {
    const base = scratch();
    const dataDir = join(base, "explicit-data", "dsh-web-provider");
    const root = managedCheckout(base, "uuid-explicit");
    writeConfig(base, root);
    expect(installStableLauncher(base, dataDir)).toBe(stableLauncherPath(base, dataDir));
    expect(launcherCommandFor(root, base, dataDir)).toBe(stableLauncherPath(base, dataDir));
    expect(existsSync(stableLauncherPath(base))).toBe(false);
  });

  it("resolves the default and explicit plugin data paths to the same stub", () => {
    const base = scratch();
    expect(stableLauncherPath(base, join(base, "plugin-data", "dsh-web-provider"))).toBe(
      stableLauncherPath(base),
    );
  });

  it("keeps the checkout's own script when the stub cannot be written, and dsh without it", () => {
    const base = scratch();
    // A regular file where the plugin-data directory would be makes mkdir fail.
    writeFileSync(join(base, "plugin-data"), "not a directory", "utf8");
    const withScript = managedCheckout(base, "uuid-1");
    expect(installStableLauncher(base)).toBeUndefined();
    expect(launcherCommandFor(withScript, base)).toBe(join(withScript, "scripts", "dsh-web-host.sh"));
    const withoutScript = managedCheckout(base, "uuid-2", false);
    expect(launcherCommandFor(withoutScript, base)).toBe("dsh");
  });
});

describe("installStableLauncher", () => {
  it("writes the stub for a managed checkout named in config.json", () => {
    const base = scratch();
    const root = managedCheckout(base, "uuid-1");
    writeConfig(base, root);
    const previous = process.env.PASEO_HOME;
    process.env.PASEO_HOME = base;
    try {
      expect(installStableLauncher()).toBe(stableLauncherPath(base));
    } finally {
      if (previous === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = previous;
    }
  });

  it("does nothing for a plain directory install or an unknown directory", () => {
    const base = scratch();
    expect(installStableLauncher(base)).toBeUndefined();
    const plain = pluginRoot(true);
    writeConfig(base, plain);
    const previous = process.env.PASEO_HOME;
    process.env.PASEO_HOME = base;
    try {
      expect(installStableLauncher()).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = previous;
    }
    expect(existsSync(stableLauncherPath(base))).toBe(false);
  });
});

describe("ensureStableLauncher", () => {
  it("writes an executable stub and rewrites it when content drifts", () => {
    const base = scratch();
    const file = ensureStableLauncher(base) as string;
    expect(file).toBe(stableLauncherPath(base));
    const first = readFileSync(file, "utf8");
    writeFileSync(file, "drifted", "utf8");
    expect(ensureStableLauncher(base)).toBe(file);
    expect(readFileSync(file, "utf8")).toBe(first);
  });

  it("executes the configured checkout's launcher, resolving it from config at run time", () => {
    const base = scratch();
    const checkout = join(base, "plugins", "dsh-web-provider", "uuid-1", "checkout");
    mkdirSync(join(checkout, "scripts"), { recursive: true });
    writeFileSync(
      join(checkout, "scripts", "dsh-web-host.sh"),
      `#!/bin/sh\necho "resolved:$*"\n`,
      { mode: 0o755 },
    );
    writeConfig(base, checkout);
    const stub = ensureStableLauncher(base) as string;
    // A minimal environment like Paseo's --version probe: no HOME, only PASEO_HOME.
    const out = execFileSync("/bin/sh", [stub, "--version"], {
      env: { PASEO_HOME: base, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
      encoding: "utf8",
    });
    expect(out.trim()).toBe("resolved:--version");
  });

  it("exports PASEO_HOME so the tracked launcher resolves the same runtime store", () => {
    const base = scratch();
    const checkout = join(base, "plugins", "dsh-web-provider", "uuid-1", "checkout");
    mkdirSync(join(checkout, "scripts"), { recursive: true });
    writeFileSync(
      join(checkout, "scripts", "dsh-web-host.sh"),
      '#!/bin/sh\nprintf "paseo=%s\\n" "$PASEO_HOME"\n',
      { mode: 0o755 },
    );
    writeConfig(base, checkout);
    const stub = ensureStableLauncher(base) as string;
    const out = execFileSync("/bin/sh", [stub], {
      env: { PASEO_HOME: base, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
      encoding: "utf8",
    });
    expect(out.trim()).toBe(`paseo=${base}`);
  });

  it("follows config.json to a new checkout after an update replaces the directory", () => {
    const base = scratch();
    const first = join(base, "plugins", "dsh-web-provider", "uuid-1", "checkout");
    const second = join(base, "plugins", "dsh-web-provider", "uuid-2", "checkout");
    for (const [dir, label] of [[first, "one"], [second, "two"]] as const) {
      mkdirSync(join(dir, "scripts"), { recursive: true });
      writeFileSync(join(dir, "scripts", "dsh-web-host.sh"), `#!/bin/sh\necho ${label}\n`, {
        mode: 0o755,
      });
    }
    const stub = ensureStableLauncher(base) as string;
    writeConfig(base, first);
    const env = { PASEO_HOME: base, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
    expect(execFileSync("/bin/sh", [stub], { env, encoding: "utf8" }).trim()).toBe("one");
    writeConfig(base, second);
    expect(execFileSync("/bin/sh", [stub], { env, encoding: "utf8" }).trim()).toBe("two");
  });

  it("falls back to dsh on PATH when no checkout resolves", () => {
    const base = scratch();
    const bin = scratch();
    writeFileSync(join(bin, "dsh"), "#!/bin/sh\necho fallback:$*\n", { mode: 0o755 });
    const stub = ensureStableLauncher(base) as string;
    const out = execFileSync("/bin/sh", [stub, "--version"], {
      env: { PASEO_HOME: base, PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin` },
      encoding: "utf8",
    });
    expect(out.trim()).toBe("fallback:--version");
  });
});
