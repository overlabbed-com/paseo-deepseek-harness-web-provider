import { describe, expect, it } from "vitest";
import {
  deadProjects,
  isDeadProject,
  runDeadProjectSweep,
  type ManagedProject,
  type ProjectSweepDeps,
} from "./dead-projects.js";

describe("deadProjects", () => {
  const exists = (path: string) => path !== "/gone";

  it("keeps projects whose root path exists and drops the ones that do not", () => {
    const projects: ManagedProject[] = [
      { projectId: "prj-live", path: "/real/repo" },
      { projectId: "prj-tmp", path: "/gone" },
      { projectId: "prj-live2", path: "/also/real" },
    ];
    expect(deadProjects(projects, exists).map((project) => project.projectId)).toEqual([
      "prj-tmp",
    ]);
  });

  it("never deletes a row whose path is empty or absent", () => {
    // A path we cannot test must never be treated as dead — deleting it would be
    // a guess, and the sweep only removes what it can prove is gone.
    const projects: ManagedProject[] = [
      { projectId: "prj-nopath" },
      { projectId: "prj-empty", path: "" },
    ];
    expect(deadProjects(projects, () => false)).toEqual([]);
  });

  it("isDeadProject honours the injected existence check", () => {
    expect(isDeadProject({ projectId: "x", path: "/gone" }, (p) => p === "/real")).toBe(true);
    expect(isDeadProject({ projectId: "x", path: "/real" }, (p) => p === "/real")).toBe(false);
    expect(isDeadProject({ projectId: "x" }, (p) => p === "/real")).toBe(false);
  });
});

describe("runDeadProjectSweep", () => {
  it("deletes exactly the dead projects, logs one line per removal, and reports the count", async () => {
    const removed: string[] = [];
    const logged: string[] = [];
    const deps: ProjectSweepDeps = {
      list: async () => [
        { projectId: "prj-live", path: "/real" },
        { projectId: "prj-dead", path: "/gone" },
      ],
      remove: async (id) => {
        removed.push(id);
        if (id === "prj-live") throw new Error("a live project must never be removed");
      },
      exists: (path) => path === "/real",
      log: (message) => logged.push(message),
    };

    const count = await runDeadProjectSweep(deps);

    expect(count).toBe(1);
    expect(removed).toEqual(["prj-dead"]);
    const reapLogs = logged.filter((line) => line.includes("reap dead project"));
    expect(reapLogs).toHaveLength(1);
  });

  it("logs but does not throw when listing the projects fails", async () => {
    const logged: string[] = [];
    const deps: ProjectSweepDeps = {
      list: async () => {
        throw new Error("no paseo on PATH");
      },
      remove: async () => undefined,
      exists: () => false,
      log: (message) => logged.push(message),
    };

    const count = await runDeadProjectSweep(deps);

    expect(count).toBe(0);
    expect(logged.some((line) => line.includes("listing failed"))).toBe(true);
  });

  it("does not fail the whole sweep when one delete is rejected", async () => {
    const removed: string[] = [];
    const deps: ProjectSweepDeps = {
      list: async () => [
        { projectId: "prj-dead-1", path: "/gone-1" },
        { projectId: "prj-dead-2", path: "/gone-2" },
      ],
      remove: async (id) => {
        if (id === "prj-dead-2") throw new Error("daemon rejected it");
        removed.push(id);
      },
      exists: () => false,
      log: () => undefined,
    };

    const count = await runDeadProjectSweep(deps);

    expect(count).toBe(1);
    expect(removed).toEqual(["prj-dead-1"]);
  });
});
