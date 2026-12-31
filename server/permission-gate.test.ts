import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  ProviderEventSchema,
  type ProviderEvent,
  type ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import { DshHost } from "./internal/host.js";
import { Session } from "./internal/session.js";

const fake = fileURLToPath(new URL("../test/fake-host.mjs", import.meta.url));
const temporary: string[] = [];
const hosts: DshHost[] = [];
const sessions: Session[] = [];

type TestEvent = Record<string, any>;

afterEach(async () => {
  for (const session of sessions.splice(0)) await session.close().catch(() => {});
  await Promise.all(hosts.splice(0).map((host) => host.close()));
  await Promise.all(
    temporary.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function recordedRequests(home: string): Promise<Record<string, unknown>[]> {
  const text = await readFile(path.join(home, "fake-requests.jsonl"), "utf8");
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function waitForEvent(
  events: readonly TestEvent[],
  predicate: (event: TestEvent) => boolean,
  timeoutMs = 5_000,
): Promise<TestEvent> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = (): void => {
      const found = events.find(predicate);
      if (found !== undefined) {
        resolve(found);
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error("timed out waiting for provider event"));
        return;
      }
      setTimeout(tick, 10);
    };
    tick();
  });
}

async function openGateSession(
  configPatch: Partial<ProviderSessionConfig> = {},
): Promise<{ session: Session; events: TestEvent[]; cwd: string }> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "dsh-permission-gate-"));
  temporary.push(cwd);
  const host = await DshHost.start({
    command: [process.execPath, fake],
    env: { DSH_HOME: cwd },
  });
  hosts.push(host);
  const events: TestEvent[] = [];
  const session = new Session({
    id: "gate",
    config: {
      cwd,
      env: {},
      settings: {},
      mcpServers: {},
      persist: true,
      ...configPatch,
    },
    wire: host.wire,
    capabilities: [],
    catalog: () => null,
    emit: (event: ProviderEvent) => {
      ProviderEventSchema.parse(event);
      events.push(event as unknown as TestEvent);
    },
    onClosed: () => {},
    answerWaterfall: async () => ({ ok: true, value: null }),
  });
  sessions.push(session);
  await session.open("open-gate", undefined, "skip");
  return { session, events, cwd };
}

async function captureRejection(promise: Promise<void>): Promise<unknown> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error;
  }
}

describe("gated permission presets", () => {
  it("raises an idle, mode-shaped acknowledgement and applies only after Allow", async () => {
    const { session, events, cwd } = await openGateSession();
    const before = (await recordedRequests(cwd)).filter(
      (row) => row["method"] === "permissionPresets/set",
    ).length;

    const configuring = session.configure({
      providerOptions: { permission_preset: "danger-full-access" },
    });
    const request = await waitForEvent(events, (event) => event.type === "session.permission");
    expect(request.request.kind).toBe("mode");
    expect(request.request.name).toBe("permission-preset");
    expect(request.request.actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "allow", behavior: "allow" }),
        expect.objectContaining({ id: "cancel", behavior: "deny" }),
      ]),
    );

    // Nothing reached DSH while the prompt was open.
    expect(
      (await recordedRequests(cwd)).filter((row) => row["method"] === "permissionPresets/set")
        .length,
    ).toBe(before);

    await session.answerPermission(request.request.id, { behavior: "allow" });
    await configuring;

    const rows = await recordedRequests(cwd);
    expect(
      rows.filter((row) => row["method"] === "permissionPresets/set").length,
    ).toBe(before + 1);
    expect(
      rows.filter((row) => row["method"] === "permissionPresets/set"),
    ).toMatchObject([{ preset: "danger-full-access" }]);
    expect(
      events.some(
        (event) =>
          event.type === "session.permission_resolved" &&
          event.permissionId === request.request.id,
      ),
    ).toBe(true);
    const config = events.findLast((event) => event.type === "session.config");
    expect(config?.config.providerOptions.permission_preset).toBe("danger-full-access");
  });

  it("leaves the current preset in place when the acknowledgement is declined", async () => {
    const { session, events, cwd } = await openGateSession();
    const configuring = captureRejection(
      session.configure({ providerOptions: { permission_preset: "danger-full-access" } }),
    );
    const request = await waitForEvent(events, (event) => event.type === "session.permission");
    await session.answerPermission(request.request.id, {
      behavior: "deny",
      message: "not now",
    });
    const failure = await configuring;
    expect(failure).toMatchObject({ code: "PERMISSION_ACKNOWLEDGEMENT_DECLINED" });
    expect(
      (await recordedRequests(cwd)).some((row) => row["method"] === "permissionPresets/set"),
    ).toBe(false);
    const config = events.findLast((event) => event.type === "session.config");
    expect(config?.config.providerOptions.permission_preset).toBe("workspace-write");
  });

  it("cancels a pending acknowledgement without applying on session close or clear", async () => {
    const { session, events, cwd } = await openGateSession();
    const configuring = captureRejection(
      session.configure({ providerOptions: { permission_preset: "danger-full-access" } }),
    );
    const request = await waitForEvent(events, (event) => event.type === "session.permission");
    session.cancelPendingAcknowledgements();
    const failure = await configuring;
    expect(failure).toMatchObject({ code: "PERMISSION_ACKNOWLEDGEMENT_DECLINED" });
    // A late Allow for the cancelled prompt must be a no-op, never a write.
    await session.answerPermission(request.request.id, { behavior: "allow" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(
      (await recordedRequests(cwd)).some((row) => row["method"] === "permissionPresets/set"),
    ).toBe(false);
    expect(events.some((event) => event.type === "session.permission_resolved")).toBe(true);
  });

  it("skips a stored gated preset on open with a notice and no prompt", async () => {
    const { events } = await openGateSession({
      providerOptions: { permission_preset: "danger-full-access" },
    });
    expect(events.some((event) => event.type === "session.permission")).toBe(false);
    expect(
      events.some(
        (event) =>
          event.type === "session.notice" &&
          event.notice.title === "Stored permission preset not applied",
      ),
    ).toBe(true);
    const config = events.findLast((event) => event.type === "session.config");
    expect(config?.config.providerOptions.permission_preset).toBe("workspace-write");
  });

  it("applies an ordinary preset directly, with no acknowledgement", async () => {
    const { session, events, cwd } = await openGateSession();
    await session.configure({ providerOptions: { permission_preset: "read-only" } });
    expect(events.some((event) => event.type === "session.permission")).toBe(false);
    expect(
      (await recordedRequests(cwd)).some(
        (row) => row["method"] === "permissionPresets/set" && row["preset"] === "read-only",
      ),
    ).toBe(true);
    const config = events.findLast((event) => event.type === "session.config");
    expect(config?.config.providerOptions.permission_preset).toBe("read-only");
  });

  it("gates the host-flagged auto preset with DSH's warning title", async () => {
    const { session, events, cwd } = await openGateSession();
    const configuring = session.configure({
      providerOptions: { permission_preset: "auto" },
    });
    const request = await waitForEvent(events, (event) => event.type === "session.permission");
    expect(request.request.title).toBe("Enable Auto permission (experimental)?");
    expect(request.request.description).toContain("separate model reviews them");
    await session.answerPermission(request.request.id, { behavior: "allow" });
    await configuring;
    expect(
      (await recordedRequests(cwd)).some(
        (row) => row["method"] === "permissionPresets/set" && row["preset"] === "auto",
      ),
    ).toBe(true);
    const config = events.findLast((event) => event.type === "session.config");
    expect(config?.config.providerOptions.permission_preset).toBe("auto");
  });

  it("refuses a second gated selection while another acknowledgement is pending", async () => {
    const { session, events, cwd } = await openGateSession();
    const first = session.configure({ providerOptions: { permission_preset: "danger-full-access" } });
    await waitForEvent(events, (event) => event.type === "session.permission");
    const second = await captureRejection(
      session.configure({ providerOptions: { permission_preset: "auto" } }),
    );
    expect(second).toMatchObject({ code: "PERMISSION_ACKNOWLEDGEMENT_PENDING" });
    // The first prompt still resolves and applies its own preset once.
    const request = events.find((event) => event.type === "session.permission");
    if (request === undefined) throw new Error("permission request missing");
    await session.answerPermission(request.request.id, { behavior: "allow" });
    await first;
    const sets = (await recordedRequests(cwd)).filter(
      (row) => row["method"] === "permissionPresets/set",
    );
    expect(sets).toMatchObject([{ preset: "danger-full-access" }]);
  });

  it("refuses a preset withdrawn while its acknowledgement prompt was open", async () => {
    const { session, events, cwd } = await openGateSession();
    const configuring = captureRejection(
      session.configure({ providerOptions: { permission_preset: "danger-full-access" } }),
    );
    const request = await waitForEvent(events, (event) => event.type === "session.permission");
    // The host's catalog changes under the open prompt.
    await writeFile(
      path.join(cwd, "fake-permission-catalog.json"),
      JSON.stringify({
        options: [
          { value: "read-only", name: "Read Only" },
          { value: "workspace-write", name: "Workspace Write" },
        ],
        defaultOptions: [],
        defaultPreset: "workspace-write",
      }),
      "utf8",
    );
    await session.answerPermission(request.request.id, { behavior: "allow" });
    const failure = await configuring;
    expect(failure).toMatchObject({ code: "PERMISSION_PRESET_UNAVAILABLE" });
    expect(
      (await recordedRequests(cwd)).some((row) => row["method"] === "permissionPresets/set"),
    ).toBe(false);
  });

  it("cancels a pending acknowledgement when Paseo interrupts the session", async () => {
    const { session, events, cwd } = await openGateSession();
    const configuring = captureRejection(
      session.configure({ providerOptions: { permission_preset: "danger-full-access" } }),
    );
    await waitForEvent(events, (event) => event.type === "session.permission");
    await session.interrupt();
    const failure = await configuring;
    expect(failure).toMatchObject({ code: "PERMISSION_ACKNOWLEDGEMENT_DECLINED" });
    expect(
      (await recordedRequests(cwd)).some((row) => row["method"] === "permissionPresets/set"),
    ).toBe(false);
    expect(events.some((event) => event.type === "session.permission_resolved")).toBe(true);
  });

  it("does not prompt or write when the gated preset is already effective", async () => {
    const { session, events, cwd } = await openGateSession();
    const first = session.configure({
      providerOptions: { permission_preset: "danger-full-access" },
    });
    const request = await waitForEvent(events, (event) => event.type === "session.permission");
    await session.answerPermission(request.request.id, { behavior: "allow" });
    await first;
    const promptsBefore = events.filter((event) => event.type === "session.permission").length;
    const setsBefore = (await recordedRequests(cwd)).filter(
      (row) => row["method"] === "permissionPresets/set",
    ).length;
    await session.configure({
      providerOptions: { permission_preset: "danger-full-access" },
    });
    expect(
      events.filter((event) => event.type === "session.permission").length,
    ).toBe(promptsBefore);
    expect(
      (await recordedRequests(cwd)).filter((row) => row["method"] === "permissionPresets/set")
        .length,
    ).toBe(setsBefore);
  });
});
