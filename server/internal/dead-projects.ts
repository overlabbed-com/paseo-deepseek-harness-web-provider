import { execCommand } from "@getpaseo/plugin/server";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Self-heal for the scratch-project registry.
 *
 * Paseo auto-registers a Project for any Workspace whose cwd is not already a
 * registered project. A DSH-web e2e test opens every feature session on a fresh
 * `mkdtemp` scratch directory under the OS temp dir, so each test leaves one
 * Project row behind whose root path the OS deletes minutes later. This sweep
 * removes ONLY those scratch Projects — roots under the OS temp dir whose own
 * directory entry is gone (lstat ENOENT) — at startup and on a modest interval.
 *
 * Safety rails from the 2026-12-19 audit:
 * - Anything outside the canonical OS temp dir is never touched. A project on
 *   an unplugged drive, an unmounted network share or a temporarily unreadable
 *   folder is not evidence of absence; deleting it (and its workspaces) would
 *   be irreversible data loss caused by a transient filesystem state.
 * - Only lstat ENOENT counts as missing. EACCES, EIO and every other error is
 *   "unknown" and skipped. lstat (not stat) keeps a dangling symlink alive.
 * - The state is re-checked immediately before each delete, so a directory
 *   that came back between listing and removal is kept.
 * - One sweep runs at a time, and the returned stop function is called from the
 *   plugin cleanup so a reload cannot stack timers.
 */

export type ProjectPathState = "present" | "missing" | "unknown";

/** What the filesystem says about a path. Only "missing" (lstat ENOENT) is absence. */
export function projectPathState(path: string): ProjectPathState {
  try {
    lstatSync(path);
    return "present";
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === "ENOENT" ? "missing" : "unknown";
  }
}

export interface ManagedProject {
  projectId: string;
  name?: string | null;
  /** The workspace root path, i.e. what the daemon registered the Project on. */
  path?: string | null;
}

export interface ProjectSweepDeps {
  /** List projects through the daemon (the daemon owns them, not the store file). */
  list: () => Promise<ManagedProject[]>;
  /** Delete a project (and its workspaces) through the daemon. */
  remove: (projectId: string) => Promise<void>;
  /** Classifies a root path. Injected so tests need no temp dirs or mounts. */
  state: (path: string) => ProjectPathState;
  /** The scratch root a project must sit under; defaults to the OS temp dir. */
  scratchRoot?: string;
  /** One log line per removal (or per failure). */
  log: (message: string) => void;
}

/** Resolve symlinks for the existing part of a path, keeping the missing tail. */
function canonicalForComparison(target: string): string {
  const absolute = resolve(target);
  const tail: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = realpathSync(current);
      return tail.length === 0 ? real : join(real, ...tail.reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return absolute;
      const parent = dirname(current);
      if (parent === current) return absolute;
      tail.push(basename(current));
      current = parent;
    }
  }
}

/**
 * True only when `path` is strictly inside the canonical scratch root (never
 * the root itself), after symlinks in the existing prefix are resolved. A
 * symlink inside the temp dir that points at a real project therefore escapes
 * this check instead of lending its target the scratch-dir protection.
 */
export function isScratchPath(path: string, scratchRoot: string = tmpdir()): boolean {
  if (path === "" || !isAbsolute(path)) return false;
  let root: string;
  try {
    root = realpathSync(resolve(scratchRoot));
  } catch {
    return false;
  }
  const rel = relative(root, canonicalForComparison(path));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** A project is dead only when it is scratch AND its own entry is ENOENT. */
export function isDeadProject(
  project: ManagedProject,
  state: (path: string) => ProjectPathState,
  scratchRoot: string = tmpdir(),
): boolean {
  const path = typeof project.path === "string" ? project.path : "";
  if (path === "") return false;
  if (!isScratchPath(path, scratchRoot)) return false;
  return state(path) === "missing";
}

/** Filter a project list down to scratch projects whose root entry has vanished. */
export function deadProjects(
  projects: readonly ManagedProject[],
  state: (path: string) => ProjectPathState,
  scratchRoot: string = tmpdir(),
): ManagedProject[] {
  return projects.filter((project) => isDeadProject(project, state, scratchRoot));
}

const CLI_TIMEOUT_MS = 15_000;

/**
 * The paseo binary must be resolved per call: Paseo's plugin bundle-evaluator
 * does not preserve module-level const bindings into the evaluated plugin scope
 * (a module-level const here threw "PASEO_BIN is not defined" at runtime), and
 * the daemon process PATH does not include ~/.local/bin, so a bare "paseo"
 * never resolves from a spawned plugin. Resolution order: the explicit override,
 * the CLI path Paseo itself injects into plugin processes, the Desktop app's
 * bundled CLI (macOS layout, existence-checked), then the daemon's PATH.
 */
function paseoBin(): string {
  const candidates = [
    process.env.PASEO_CLI_BIN,
    process.env.PASEO_CLI,
    "/Applications/Paseo.app/Contents/Resources/bin/paseo",
    "paseo",
  ].filter((entry): entry is string => typeof entry === "string" && entry !== "");
  const existing = candidates.find((entry, index) =>
    entry.includes("/") ? (index === 0 || existsSync(entry)) : true,
  );
  return existing ?? "paseo";
}

/** List projects through the Paseo daemon (JSON output). */
async function paseoProjectList(): Promise<ManagedProject[]> {
  const { stdout } = await execCommand(paseoBin(), ["project", "ls", "--json"], {
    timeout: CLI_TIMEOUT_MS,
  });
  const parsed = JSON.parse(stdout) as unknown;
  return Array.isArray(parsed) ? (parsed as ManagedProject[]) : [];
}

/** Delete one project through the Paseo daemon. */
async function paseoProjectDelete(projectId: string): Promise<void> {
  await execCommand(paseoBin(), ["project", "delete", projectId], { timeout: CLI_TIMEOUT_MS });
}

function errMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The real sweep deps, wired to the Paseo CLI (all calls go through the daemon). */
export function paseoSweepDeps(): ProjectSweepDeps {
  return {
    list: paseoProjectList,
    remove: paseoProjectDelete,
    state: projectPathState,
    scratchRoot: tmpdir(),
    log: (message) => console.log(message),
  };
}

/**
 * Reap dead scratch projects. Returns the count removed. A listing failure or
 * a per-project delete failure is logged and skipped, never thrown, so a flaky
 * CLI can never break the provider connection.
 */
export async function runDeadProjectSweep(deps: ProjectSweepDeps): Promise<number> {
  let projects: ManagedProject[];
  try {
    projects = await deps.list();
  } catch (error) {
    deps.log(`[dsh-web] dead-project sweep: listing failed, skipping (${errMessage(error)})`);
    return 0;
  }
  const root = deps.scratchRoot ?? tmpdir();
  let removed = 0;
  for (const project of deadProjects(projects, deps.state, root)) {
    const path = project.path as string;
    try {
      // Re-check immediately before the destructive call: a mount or a
      // recreated directory may have come back since the listing.
      if (deps.state(path) !== "missing") continue;
      await deps.remove(project.projectId);
      removed += 1;
      deps.log(`[dsh-web] reap dead project ${project.projectId}`);
    } catch (error) {
      deps.log(`[dsh-web] failed to reap ${project.projectId}: ${errMessage(error)}`);
    }
  }
  return removed;
}

/**
 * Run one sweep immediately, then chain the next pass only after the previous
 * finished, so a slow CLI can never overlap itself. The returned stop function
 * cancels the pending timer; `contribute` calls it on unload so a plugin reload
 * cannot stack sweeps.
 */
export function startDeadProjectSweep(
  intervalMs = 60_000,
  deps: ProjectSweepDeps = paseoSweepDeps(),
): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const run = async (): Promise<void> => {
    try {
      await runDeadProjectSweep(deps);
    } catch (error) {
      deps.log(`[dsh-web] dead-project sweep failed: ${errMessage(error)}`);
    }
    if (stopped || intervalMs <= 0) return;
    timer = setTimeout(() => {
      timer = undefined;
      void run();
    }, intervalMs);
    timer.unref?.();
  };
  void run();
  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
}
