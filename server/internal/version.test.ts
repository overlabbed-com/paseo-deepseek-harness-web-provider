import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { pluginDirectory, providerCode, logProviderCode, writeServedCommitFile } from "./version.js";

const run = (stdout: string) => () => stdout;
const fail = () => {
  throw new Error("fatal: not a git repository");
};

const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const temporary: string[] = [];
let previousPaseoHome: string | undefined;

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  if (previousPaseoHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousPaseoHome;
  previousPaseoHome = undefined;
});

async function tempHome(config?: unknown): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "dsh-version-"));
  temporary.push(home);
  if (config !== undefined) {
    await mkdir(dirname(join(home, "config.json")), { recursive: true });
    await writeFile(join(home, "config.json"), JSON.stringify(config));
  }
  previousPaseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  return home;
}

describe("pluginDirectory", () => {
  it("reads the configured path from the daemon config", async () => {
    const home = await tempHome({
      plugins: { "dsh-web-provider": { source: "directory", path: "/srv/plugin" } },
    });
    expect(pluginDirectory(home)).toBe("/srv/plugin");
  });

  it("returns undefined without a config or an entry", async () => {
    expect(await (async () => pluginDirectory(await tempHome()))()).toBeUndefined();
    expect(pluginDirectory("/nonexistent-home")).toBeUndefined();
  });

  it("falls back to the convention path when the config has no entry", async () => {
    const home = await tempHome();
    const convention = join(home, "plugin-installs", "dsh-web-provider");
    await mkdir(convention, { recursive: true });
    expect(pluginDirectory(home)).toBe(convention);
  });
});

describe("providerCode", () => {
  it("returns the short sha git describe prints", () => {
    expect(providerCode("/install", run("a33976f\n"))).toBe("a33976f");
  });

  it("keeps the dirty marker", () => {
    expect(providerCode("/install", run("a33976f-dirty\n"))).toBe("a33976f-dirty");
  });

  it("degrades to unknown when the directory has no git metadata", () => {
    expect(providerCode("/install", fail)).toBe("unknown");
  });

  it("degrades to unknown on empty output", () => {
    expect(providerCode("/install", run(""))).toBe("unknown");
  });

  it("reads the deploy stamp when the directory has no git metadata", async () => {
    const install = await mkdtemp(join(tmpdir(), "dsh-stamp-"));
    temporary.push(install);
    await writeFile(join(install, ".deployed-commit"), "67db6f2\n");
    expect(providerCode(install, fail)).toBe("67db6f2");
  });

  it("degrades to unknown when the stamp is empty or absent", async () => {
    const install = await mkdtemp(join(tmpdir(), "dsh-stamp-"));
    temporary.push(install);
    await writeFile(join(install, ".deployed-commit"), "\n");
    expect(providerCode(install, fail)).toBe("unknown");
    await rm(join(install, ".deployed-commit"));
    expect(providerCode(install, fail)).toBe("unknown");
  });
});

describe("logProviderCode + writeServedCommitFile", () => {
  it("prints and writes the configured directory's identity", async () => {
    const home = await tempHome({
      plugins: { "dsh-web-provider": { source: "directory", path: repoRoot } },
    });
    const lines: string[] = [];
    const original = console.log;
    console.log = (message: string) => lines.push(message);
    try {
      logProviderCode();
    } finally {
      console.log = original;
    }
    // The real git path runs against this repo's checkout: a sha-shaped code.
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      new RegExp(`^\\[dsh-web\\] provider code: [0-9a-f]{7,}(-dirty)? at ${repoRoot}$`),
    );
    await writeServedCommitFile(lines[0], home);
    const written = await readFile(
      join(home, "plugin-data", "dsh-web-provider", "served-commit.txt"),
      "utf8",
    );
    expect(written).toBe(`${lines[0]}\n`);
  });

  it("logs unknown when no config entry exists", async () => {
    await tempHome();
    const lines: string[] = [];
    const original = console.log;
    console.log = (message: string) => lines.push(message);
    try {
      logProviderCode();
    } finally {
      console.log = original;
    }
    expect(lines).toEqual(["[dsh-web] provider code: unknown"]);
  });

  it("writes the identity file into an explicit Paseo plugin data directory", async () => {
    const home = await tempHome();
    const dataDir = join(home, "explicit", "dsh-web-provider");
    await writeServedCommitFile("provider line", home, dataDir);
    expect(await readFile(join(dataDir, "served-commit.txt"), "utf8")).toBe("provider line\n");
  });
});
