import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  deadProjects,
  isDeadProject,
  isScratchPath,
  projectPathState,
  runDeadProjectSweep,
  startDeadProjectSweep,
  type ManagedProject,
  type ProjectSweepDeps,
} from "./dead-projects.js";

const roots: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "sweep-root-"));
  roots.push(root);
  return root;
}

describe("isScratchPath", () => {
  it("accepts only paths strictly inside the scratch root", () => {
    const root = tempRoot();
    expect(isScratchPath(join(root, "dsh-test-abc"), root)).toBe(true);
    expect(isScratchPath(root, root)).toBe(false);
    expect(isScratchPath(join(root, "..", "somewhere-else"), root)).toBe(false);
    expect(isScratchPath("/Users/someone/project", root)).toBe(false);
    expect(isScratchPath("relative/dir", root)).toBe(false);
  });

  it("resolves a symlinked scratch root and a symlinked prefix before comparing", () => {
    const root = tempRoot();
    const alias = tempRoot();
    const link = join(alias, "root-link");
    symlinkSync(root, link);
    expect(isScratchPath(join(root, "dsh-test-abc"), link)).toBe(true);
    expect(isScratchPath(join(link, "dsh-test-abc"), root)).toBe(true);
  });

  it("does not protect a path whose existing prefix is a symlink outside the root", () => {
    const root = tempRoot();
    const outside = tempRoot();
    const link = join(root, "link");
    symlinkSync(outside, link);
    expect(isScratchPath(join(link, "project"), root)).toBe(false);
  });
});

describe("projectPathState", () => {
  it("reports present for a directory and for a dangling symlink, and missing only for ENOENT", () => {
    const root = tempRoot();
    const present = join(root, "present");
    mkdirSync(present);
    expect(projectPathState(present)).toBe("present");
    expect(projectPathState(join(root, "never-created"))).toBe("missing");
    const dangling = join(root, "dangling");
    symlinkSync(join(root, "does-not-exist"), dangling);
    expect(projectPathState(dangling)).toBe("present");
  });

  it("treats permission errors as unknown, never missing", () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) return;
    const root = tempRoot();
    const locked = join(root, "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    try {
      expect(projectPathState(join(locked, "child"))).toBe("unknown");
    } finally {
      chmodSync(locked, 0o700);
    }
  });
});

describe("deadProjects", () => {
  it("keeps live, outside-scratch, unknown and pathless projects and drops only missing scratch roots", () => {
    const root = tempRoot();
    const live = join(root, "dsh-test-live");
    const gone = join(root, "dsh-test-gone");
    const unknown = join(root, "dsh-test-unknown");
    const outside = "/Users/someone/repo";
    const states = new Map<string, "present" | "missing" | "unknown">([
      [live, "present"],
      [gone, "missing"],
      [unknown, "unknown"],
      [outside, "missing"],
    ]);
    const state = (path: string) => states.get(path) ?? "unknown";
    const projects: ManagedProject[] = [
      { projectId: "prj-live", path: live },
      { projectId: "prj-gone", path: gone },
      { projectId: "prj-unknown", path: unknown },
      { projectId: "prj-outside", path: outside },
      { projectId: "prj-nopath" },
      { projectId: "prj-empty", path: "" },
    ];
    expect(deadProjects(projects, state, root).map((project) => project.projectId)).toEqual([
      "prj-gone",
    ]);
    expect(isDeadProject({ projectId: "prj-gone", path: gone }, state, root)).toBe(true);
    expect(isDeadProject({ projectId: "prj-outside", path: outside }, state, root)).toBe(false);
    expect(isDeadProject({ projectId: "prj-unknown", path: unknown }, state, root)).toBe(false);
    expect(isDeadProject({ projectId: "prj-root", path: root }, state, root)).toBe(false);
  });
});

describe("runDeadProjectSweep", () => {
  it("deletes exactly the missing scratch projects and reports the count", async () => {
    const root = tempRoot();
    const live = join(root, "live");
    const dead = join(root, "dead");
    const outside = "/Users/someone/gone";
    const removed: string[] = [];
    const logged: string[] = [];
    const states = new Map([
      [live, "present" as const],
      [dead, "missing" as const],
      [outside, "missing" as const],
    ]);
    const deps: ProjectSweepDeps = {
      list: async () => [
        { projectId: "prj-live", path: live },
        { projectId: "prj-dead", path: dead },
        { projectId: "prj-outside", path: outside },
      ],
      remove: async (id) => {
        removed.push(id);
        if (id === "prj-live") throw new Error("a live project must never be removed");
      },
      state: (path) => states.get(path) ?? "unknown",
      scratchRoot: root,
      log: (message) => logged.push(message),
    };

    const count = await runDeadProjectSweep(deps);

    expect(count).toBe(1);
    expect(removed).toEqual(["prj-dead"]);
    const reapLogs = logged.filter((line) => line.includes("reap dead project"));
    expect(reapLogs).toHaveLength(1);
  });

  it("re-checks a candidate immediately before deleting it", async () => {
    const root = tempRoot();
    const dead = join(root, "dead");
    let checks = 0;
    const removed: string[] = [];
    const deps: ProjectSweepDeps = {
      list: async () => [{ projectId: "prj-dead", path: dead }],
      remove: async (id) => {
        removed.push(id);
      },
      state: () => {
        checks += 1;
        return checks === 1 ? "missing" : "present";
      },
      scratchRoot: root,
      log: () => undefined,
    };
    expect(await runDeadProjectSweep(deps)).toBe(0);
    expect(checks).toBe(2);
    expect(removed).toEqual([]);
  });

  it("logs but does not throw when listing the projects fails", async () => {
    const logged: string[] = [];
    const deps: ProjectSweepDeps = {
      list: async () => {
        throw new Error("no paseo on PATH");
      },
      remove: async () => undefined,
      state: () => "missing",
      log: (message) => logged.push(message),
    };

    const count = await runDeadProjectSweep(deps);

    expect(count).toBe(0);
    expect(logged.some((line) => line.includes("listing failed"))).toBe(true);
  });

  it("does not fail the whole sweep when one delete is rejected", async () => {
    const root = tempRoot();
    const dead1 = join(root, "dead-1");
    const dead2 = join(root, "dead-2");
    const removed: string[] = [];
    const deps: ProjectSweepDeps = {
      list: async () => [
        { projectId: "prj-dead-1", path: dead1 },
        { projectId: "prj-dead-2", path: dead2 },
      ],
      remove: async (id) => {
        if (id === "prj-dead-2") throw new Error("daemon rejected it");
        removed.push(id);
      },
      state: () => "missing",
      scratchRoot: root,
      log: () => undefined,
    };

    const count = await runDeadProjectSweep(deps);

    expect(count).toBe(1);
    expect(removed).toEqual(["prj-dead-1"]);
  });
});

describe("startDeadProjectSweep", () => {
  it("runs one sweep at a time and stops when its stop function is called", async () => {
    vi.useFakeTimers();
    const root = tempRoot();
    const gone = join(root, "gone");
    let lists = 0;
    let release: (() => void) | undefined;
    const removed: string[] = [];
    const deps: ProjectSweepDeps = {
      list: async () => {
        lists += 1;
        if (lists === 1) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return [{ projectId: "prj-gone", path: gone }];
      },
      remove: async (id) => {
        removed.push(id);
      },
      state: () => "missing",
      scratchRoot: root,
      log: () => undefined,
    };

    const stop = startDeadProjectSweep(30_000, deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(lists).toBe(1);
    // A slow sweep must not be joined by another while it is still running.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(lists).toBe(1);
    release?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(removed).toEqual(["prj-gone"]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(lists).toBe(2);
    stop();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(lists).toBe(2);
  });
});
