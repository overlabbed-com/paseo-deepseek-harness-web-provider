import { execCommand } from "@getpaseo/plugin/server";
import { existsSync } from "node:fs";

/**
 * Self-heal for the project registry.
 *
 * Paseo auto-registers a Project for any Workspace whose cwd is not already a
 * registered project. A DSH-web e2e test opens every feature session on a fresh
 * `mkdtemp` scratch directory under the OS temp dir, so each test leaves one
 * Project row behind whose root path the OS deletes minutes later. This sweep
 * removes every Project whose root path no longer exists on disk — at startup
 * and on a modest interval — so the registry accumulates no orphans no matter
 * where the leak comes from. It reaps, it does not prevent creation: the daemon
 * picks up the tmpdir cwd from `session.ts` `session/create` (cwd is daemon-side,
 * not settable by the provider), so the lever the provider controls is reaping.
 */

interface ManagedProject {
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
  /** Whether a root path still exists on disk. Injected so tests need no temp dirs. */
  exists: (path: string) => boolean;
  /** One log line per removal (or per failure). */
  log: (message: string) => void;
}

/**
 * A project is dead only when its root path is a non-empty string that no longer
 * exists. A missing or empty path is left alone: a path we cannot test is not one
 * we should delete.
 */
export function isDeadProject(
  project: ManagedProject,
  exists: (path: string) => boolean,
): boolean {
  const path = typeof project.path === "string" ? project.path : "";
  if (path === "") return false;
  return !exists(path);
}

/** Filter a project list down to the rows whose root path has vanished. */
export function deadProjects(
  projects: readonly ManagedProject[],
  exists: (path: string) => boolean,
): ManagedProject[] {
  return projects.filter((project) => isDeadProject(project, exists));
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
    exists: (path) => existsSync(path),
    log: (message) => console.log(message),
  };
}

/**
 * Reap dead projects. Returns the count removed. A listing failure or a
 * per-project delete failure is logged and skipped, never thrown, so a flaky CLI
 * can never break the provider connection.
 */
export async function runDeadProjectSweep(deps: ProjectSweepDeps): Promise<number> {
  let projects: ManagedProject[];
  try {
    projects = await deps.list();
  } catch (error) {
    deps.log(`[dsh-web] dead-project sweep: listing failed, skipping (${errMessage(error)})`);
    return 0;
  }
  let removed = 0;
  for (const project of deadProjects(projects, deps.exists)) {
    try {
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
 * Run the sweep immediately (reaping what already leaked) then on a modest
 * interval so the registry keeps pace with leaky test runs. The interval is
 * unref'd, so it never blocks the daemon from exiting, and each sweep is
 * idempotent — a second sweep finds nothing new to remove.
 */
export function startDeadProjectSweep(intervalMs = 60_000): () => void {
  let stop = () => {};
  void runDeadProjectSweep(paseoSweepDeps()).catch((error) =>
    console.log(`[dsh-web] dead-project sweep failed: ${errMessage(error)}`),
  );
  if (intervalMs > 0) {
    const timer = setInterval(() => {
      void runDeadProjectSweep(paseoSweepDeps()).catch(() => {});
    }, intervalMs);
    timer.unref?.();
    stop = () => clearTimeout(timer);
  }
  return stop;
}
