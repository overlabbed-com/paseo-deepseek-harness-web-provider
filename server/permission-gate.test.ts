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

async function permissionSets(home: string): Promise<Record<string, unknown>[]> {
  return (await recordedRequests(home)).filter((row) => row["method"] === "permissionPresets/set");
}

function lastConfig(events: readonly TestEvent[]): TestEvent | undefined {
  return events.findLast((event) => event.type === "session.config");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function waitForPreset(events: readonly TestEvent[], preset: string): Promise<TestEvent> {
  return waitForEvent(
    events,
    (event) =>
      event.type === "session.config" &&
      event.config.providerOptions.permission_preset === preset,
  );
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
  it("settles configure, raises an idle mode-shaped card, and applies only after Allow", async () => {
    const { session, events, cwd } = await openGateSession();
    const before = (await permissionSets(cwd)).length;

    // The configure request returns while the card is still open, so Paseo's
    // agent lifecycle lock is free for a send or close behind it.
    await session.configure({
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

    // Nothing reached DSH while the prompt was open, and the config reports
    // the effective preset rather than the requested one.
    expect((await permissionSets(cwd)).length).toBe(before);
    expect(lastConfig(events)?.config.providerOptions.permission_preset).toBe("workspace-write");

    await session.answerPermission(request.request.id, { behavior: "allow" });
    const config = await waitForPreset(events, "danger-full-access");

    expect(config.config.providerOptions.permission_preset).toBe("danger-full-access");
    expect(await permissionSets(cwd)).toMatchObject([{ preset: "danger-full-access" }]);
    expect(
      events.some(
        (event) =>
          event.type === "session.permission_resolved" &&
          event.permissionId === request.request.id,
      ),
    ).toBe(true);
  });

  it("leaves the current preset in place when the acknowledgement is declined", async () => {
    const { session, events, cwd } = await openGateSession();
    await session.configure({ providerOptions: { permission_preset: "danger-full-access" } });
    const request = await waitForEvent(events, (event) => event.type === "session.permission");
    await session.answerPermission(request.request.id, {
      behavior: "deny",
      message: "not now",
    });
    await waitForEvent(
      events,
      (event) =>
        event.type === "session.permission_resolved" &&
        event.permissionId === request.request.id,
    );
    await delay(80);
    expect(await permissionSets(cwd)).toEqual([]);
    expect(lastConfig(events)?.config.providerOptions.permission_preset).toBe("workspace-write");
    expect(
      events.some(
        (event) =>
          event.type === "session.config" &&
          event.config.providerOptions.permission_preset === "danger-full-access",
      ),
    ).toBe(false);
  });

  it("cancels a pending acknowledgement without applying on clear", async () => {
    const { session, events, cwd } = await openGateSession();
    await session.configure({ providerOptions: { permission_preset: "danger-full-access" } });
    const request = await waitForEvent(events, (event) => event.type === "session.permission");
    session.cancelPendingAcknowledgements();
    await waitForEvent(
      events,
      (event) =>
        event.type === "session.permission_resolved" &&
        event.permissionId === request.request.id,
    );
    // A late Allow for the cancelled prompt must be a no-op, never a write.
    await session.answerPermission(request.request.id, { behavior: "allow" });
    await delay(80);
    expect(await permissionSets(cwd)).toEqual([]);
    expect(
      events.some(
        (event) =>
          event.type === "session.config" &&
          event.config.providerOptions.permission_preset === "danger-full-access",
      ),
    ).toBe(false);
  });

  it("cancels a pending acknowledgement on session close and refuses a late Allow", async () => {
    const { session, events, cwd } = await openGateSession();
    await session.configure({ providerOptions: { permission_preset: "auto" } });
    const request = await waitForEvent(events, (event) => event.type === "session.permission");
    await session.close();
    expect(
      events.some(
        (event) =>
          event.type === "session.permission_resolved" &&
          event.permissionId === request.request.id,
      ),
    ).toBe(true);
    await session.answerPermission(request.request.id, { behavior: "allow" });
    await delay(80);
    expect(await permissionSets(cwd)).toEqual([]);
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
    await session.configure({ providerOptions: { permission_preset: "auto" } });
    const request = await waitForEvent(events, (event) => event.type === "session.permission");
    expect(request.request.title).toBe("Enable Auto permission (experimental)?");
    expect(request.request.description).toContain("separate model reviews them");
    await session.answerPermission(request.request.id, { behavior: "allow" });
    await waitForPreset(events, "auto");
    expect(await permissionSets(cwd)).toMatchObject([{ preset: "auto" }]);
  });

  it("refuses a second gated selection while another acknowledgement is pending", async () => {
    const { session, events, cwd } = await openGateSession();
    await session.configure({ providerOptions: { permission_preset: "danger-full-access" } });
    const request = await waitForEvent(events, (event) => event.type === "session.permission");
    const second = await captureRejection(
      session.configure({ providerOptions: { permission_preset: "auto" } }),
    );
    expect(second).toMatchObject({ code: "PERMISSION_ACKNOWLEDGEMENT_PENDING" });
    expect(events.filter((event) => event.type === "session.permission")).toHaveLength(1);
    // The first prompt still resolves and applies its own preset once.
    await session.answerPermission(request.request.id, { behavior: "allow" });
    await waitForPreset(events, "danger-full-access");
    expect(await permissionSets(cwd)).toMatchObject([{ preset: "danger-full-access" }]);
  });

  it("applies nothing when the preset is withdrawn while its card is open", async () => {
    const { session, events, cwd } = await openGateSession();
    await session.configure({ providerOptions: { permission_preset: "danger-full-access" } });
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
    const notice = await waitForEvent(
      events,
      (event) =>
        event.type === "session.notice" && event.notice.title === "Permission preset not applied",
    );
    expect(notice.notice.description).toContain("no longer offers");
    await delay(50);
    expect(await permissionSets(cwd)).toEqual([]);
    expect(
      events.some(
        (event) =>
          event.type === "session.config" &&
          event.config.providerOptions.permission_preset === "danger-full-access",
      ),
    ).toBe(false);
  });

  it("cancels a pending acknowledgement when Paseo interrupts the session", async () => {
    const { session, events, cwd } = await openGateSession();
    await session.configure({ providerOptions: { permission_preset: "danger-full-access" } });
    const request = await waitForEvent(events, (event) => event.type === "session.permission");
    await session.interrupt();
    expect(
      events.some(
        (event) =>
          event.type === "session.permission_resolved" &&
          event.permissionId === request.request.id,
      ),
    ).toBe(true);
    await session.answerPermission(request.request.id, { behavior: "allow" });
    await delay(80);
    expect(await permissionSets(cwd)).toEqual([]);
  });

  it("does not prompt or write when the gated preset is already effective", async () => {
    const { session, events, cwd } = await openGateSession();
    await session.configure({ providerOptions: { permission_preset: "danger-full-access" } });
    const request = await waitForEvent(events, (event) => event.type === "session.permission");
    await session.answerPermission(request.request.id, { behavior: "allow" });
    await waitForPreset(events, "danger-full-access");
    const promptsBefore = events.filter((event) => event.type === "session.permission").length;
    const setsBefore = (await permissionSets(cwd)).length;
    await session.configure({ providerOptions: { permission_preset: "danger-full-access" } });
    await delay(80);
    expect(events.filter((event) => event.type === "session.permission")).toHaveLength(
      promptsBefore,
    );
    expect((await permissionSets(cwd)).length).toBe(setsBefore);
  });
});
