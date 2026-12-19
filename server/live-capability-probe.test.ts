import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DshHost } from "./internal/host.js";

/** The slice of the wire sink contract this probe needs. */
interface StreamSinkShape {
  item: (value: unknown) => void;
  end: () => void;
  error: (error: { code?: string; message?: string }) => void;
}

/**
 * Phase 0 of the 0.3.0 integration: ask the installed host what it can do.
 *
 * The integration spec (docs/specs/dsh-0.3.0-integration-spec.md) marks five
 * clusters as gated on a host capability. This probe measures those gates instead
 * of assuming them: it boots a real dsh web host and calls the one readiness
 * method the spec names for each cluster.
 *
 * A method that answers, or that complains about its arguments, exists. Only
 * gateway/method-unavailable means the host does not offer it. Streaming methods
 * (follow, watch, events) never return on their own, so they are raced against a
 * short timeout and a timeout is recorded as present with a stream opened.
 *
 *   DSH_WEB_LIVE=1 npx vitest run server/live-capability-probe.test.ts
 *
 * The run writes the evidence file the spec tracking table points at.
 */

const live = process.env.DSH_WEB_LIVE === "1" ? describe : describe.skip;
const TIMEOUT = 300_000;
const CALL_TIMEOUT_MS = 4_000;
const RESULTS = path.join("docs", "specs", "dsh-0.3.0-probe-results.json");

const execFileAsync = promisify(execFile);

/** One readiness method per cluster in the spec, with the cluster it gates. */
const PROBES: ReadonlyArray<{ cluster: string; method: string }> = [
  { cluster: "models", method: "models/catalog" },
  { cluster: "sessionStatus", method: "sessionStatus/follow" },
  { cluster: "agentPresets", method: "agentPresets/composed" },
  { cluster: "terminal", method: "terminal/handBack" },
  { cluster: "workspace", method: "workspace/archiveAllSessions" },
  { cluster: "fileReference", method: "fileReferences/list" },
  { cluster: "permissionPresets", method: "permissionPresets/set" },
  { cluster: "subagent", method: "subagents/selectModelByUser" },
  { cluster: "desktopFiles", method: "desktopFiles/canOpen" },
  { cluster: "execHostOption", method: "execHostOption/state" },
  { cluster: "remoteConnection", method: "remoteConnection/status" },
  { cluster: "deviceHub", method: "deviceHub/list" },
  { cluster: "sessionAutoResume", method: "sessionAutoResume/watch" },
  { cluster: "connectors", method: "connectors/scanImports" },
  { cluster: "connectorAccounts", method: "connectorAccounts/watch" },
  { cluster: "readAloud", method: "readAloud/plan" },
  { cluster: "forgePanel", method: "forgePanel/hostReadiness" },
  { cluster: "officePreview", method: "officePreview/availability" },
  { cluster: "frameForwarding", method: "frameForwarding/viewport" },
  { cluster: "cuaAccess", method: "cuaAccess/previewAvailable" },
  { cluster: "appCast", method: "appCast/events" },
  { cluster: "liveshareShares", method: "liveshareShares/setPrimarySession" },
  { cluster: "pluginEvents", method: "pluginEvents/follow" },
];

interface Answer {
  cluster: string;
  method: string;
  state:
    | "answered"
    | "present"
    | "missing"
    | "streamed"
    | "stream-empty"
    | "stream-error"
    | "streaming"
    | "error";
  detail: string;
  /** For an answered method: what the host actually said, truncated for the record. */
  value?: string;
}

/** How long a stream read waits for its first frame before calling it empty. */
const STREAM_WINDOW_MS = 6_000;

async function dshBinary(): Promise<string> {
  const { stdout } = await execFileAsync("/usr/bin/which", ["dsh"]);
  return stdout.trim();
}

/**
 * Read the first frame of a streaming method, which is the only thing that turns
 * "the method exists" into an answer about the capability behind it.
 *
 * A window with no frame is recorded as stream-empty rather than as a failure:
 * some streams only speak once something happens, and saying so is better than
 * inferring either way.
 */
async function readStream(
  wire: { open: (endpoint: string, args: unknown, sink: StreamSinkShape) => { cancel: () => void } },
  endpoint: string,
  windowMs: number,
): Promise<{ state: "streamed" | "stream-empty" | "stream-error"; detail: string }> {
  let firstFrame: unknown;
  let failure: string | undefined;
  let handle: { cancel: () => void } | undefined;
  try {
    handle = wire.open(endpoint, {}, {
      item: (value: unknown) => {
        if (firstFrame === undefined) firstFrame = value;
      },
      end: () => undefined,
      error: (error: { code?: string; message?: string }) => {
        failure = error.code ?? error.message ?? "stream error";
      },
    });
  } catch (error) {
    return { state: "stream-error", detail: String(error) };
  }
  const startedAt = Date.now();
  while (Date.now() - startedAt < windowMs) {
    if (firstFrame !== undefined) break;
    if (failure !== undefined) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  handle.cancel();
  if (firstFrame !== undefined) {
    const shown = JSON.stringify(firstFrame) ?? "null";
    return {
      state: "streamed",
      detail: shown.length > 300 ? shown.slice(0, 300) + "..." : shown,
    };
  }
  if (failure !== undefined) {
    // The vendor source explains this code precisely: the gateway raises
    // invocation-unavailable when "no active Remote method exports this
    // endpoint" (dsh-api-gateway lib/index.js:1285). For the client-ui
    // packages the exporter is the remote client module
    // (lib/typert.remote-client.js), so the answer is about an attached
    // client peer, not about the host missing a capability.
    const explained =
      failure === "gateway/invocation-unavailable"
        ? "gateway/invocation-unavailable — no active Remote method exports this endpoint"
        : failure;
    return { state: "stream-error", detail: explained };
  }
  return {
    state: "stream-empty",
    detail: "opened, no frame in " + String(windowMs) + "ms",
  };
}

live("0.3.0 capability probe", () => {
  let host: DshHost;
  let home: string;
  let cwd: string;
  let dshVersion: string;

  beforeAll(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "dsh-cap-probe-home-"));
    cwd = await mkdtemp(path.join(os.tmpdir(), "dsh-cap-probe-cwd-"));
    const binary = await dshBinary();
    dshVersion = (await execFileAsync(binary, ["--version"])).stdout.trim();
    host = await DshHost.start({
      command: [binary],
      env: { ...process.env, DSH_HOME: home } as Record<string, string>,
      cwd,
    });
  }, TIMEOUT);

  afterAll(async () => {
    await host?.close();
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  it(
    "classifies every cluster readiness method and records the answers",
    async () => {
      const answers: Answer[] = [];
      for (const probe of PROBES) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), CALL_TIMEOUT_MS);
        });
        let settled: unknown;
        try {
          settled = await Promise.race([host.wire.call(probe.method, {}), timeout]);
        } catch (error) {
          settled = { ok: false, error: { code: "threw", message: String(error) } };
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
        if (settled === "timeout") {
          answers.push({
            ...probe,
            state: "streaming",
            detail: "no return within the probe window; a stream opened",
          });
          continue;
        }
        const result = settled as {
          ok?: boolean;
          value?: unknown;
          error?: { code?: string; message?: string };
        };
        if (result.ok === true) {
          // The gate answer is the value itself (canOpen true or false, how many
          // devices), so it belongs in the record rather than "returned a value".
          const shown = JSON.stringify(result.value ?? null) ?? "null";
          answers.push({
            ...probe,
            state: "answered",
            detail: "returned a value",
            value: shown.length > 300 ? shown.slice(0, 300) + "..." : shown,
          });
          continue;
        }
        const code = result.error?.code ?? "";
        if (code === "gateway/method-unavailable") {
          answers.push({ ...probe, state: "missing", detail: "host does not offer it" });
        } else if (code === "carrier") {
          // A carrier is not a capability: the method streams, and only a frame
          // says whether anything behind it has something to say. Read one.
          const streamed = await readStream(host.wire, probe.method, STREAM_WINDOW_MS);
          answers.push({ ...probe, state: streamed.state, detail: streamed.detail });
        } else if (code === "") {
          answers.push({
            ...probe,
            state: "error",
            detail: String(result.error?.message ?? "no code"),
          });
        } else {
          answers.push({ ...probe, state: "present", detail: code });
        }
      }

      const counts = answers.reduce<Record<string, number>>((acc, answer) => {
        acc[answer.state] = (acc[answer.state] ?? 0) + 1;
        return acc;
      }, {});
      for (const answer of answers) {
        console.log(
          "PROBE " + answer.cluster + " :: " + answer.method + " :: " + answer.state + " (" + answer.detail + ")",
        );
      }
      console.log("PROBE TALLY " + JSON.stringify(counts));

      await mkdir(path.dirname(RESULTS), { recursive: true });
      await writeFile(
        RESULTS,
        JSON.stringify(
          {
            host: `dsh ${dshVersion}`,
            probedAt: new Date().toISOString(),
            counts,
            answers,
          },
          null,
          2,
        ) + "\n",
      );

      // The probe may not pass vacuously: every cluster is classified, and at
      // least one method actually exists on an installed host.
      expect(answers).toHaveLength(PROBES.length);
      expect(answers.filter((answer) => answer.state === "missing").length).toBeLessThan(
        PROBES.length,
      );
    },
    TIMEOUT,
  );
});
