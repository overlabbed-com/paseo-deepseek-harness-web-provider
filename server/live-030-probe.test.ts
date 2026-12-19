import { mkdtemp, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execCommand } from "@getpaseo/plugin/server";
import { DshHost } from "./internal/host.js";
import { catalogFromHost } from "./internal/catalog.js";

/**
 * Live wire probe for DSH 0.3.0-rc.1: the raw answer each renamed method gives
 * on the installed build.
 *
 *   DSH_WEB_LIVE=1 npx vitest run server/live-030-probe.test.ts
 *   DSH_WEB_LIVE=1 DSH_WEB_LIVE_HOME=~/.dsh npx vitest run server/live-030-probe.test.ts
 *
 * A scratch DSH_HOME proves method presence and argument names. Pointing it at a
 * real home (DSH_WEB_LIVE_HOME) proves the catalog payload the model picker
 * reads, and that a real routed model can be selected.
 */

const live = process.env.DSH_WEB_LIVE === "1" ? describe : describe.skip;
const TIMEOUT = 240_000;
const execFileAsync = promisify(execFile);

async function dshBinary(): Promise<string> {
  const { stdout } = await execCommand("/usr/bin/which", ["dsh"]);
  return stdout.trim();
}

live("dsh 0.3.0-rc.1 wire probe", () => {
  let host: DshHost;
  let home: string;
  let cwd: string;
  let scratchHome: boolean;

  beforeAll(async () => {
    const real = process.env.DSH_WEB_LIVE_HOME;
    scratchHome = real === undefined;
    home = real ?? (await mkdtemp(path.join(os.tmpdir(), "dsh-030-home-")));
    cwd = await mkdtemp(path.join(os.tmpdir(), "dsh-030-cwd-"));
    host = await DshHost.start({
      command: [await dshBinary()],
      env: { ...process.env, DSH_HOME: home } as NodeJS.ProcessEnv,
      cwd,
    });
  }, TIMEOUT);

  afterAll(async () => {
    await host?.close();
    if (scratchHome) await rm(home, { recursive: true, force: true }).catch(() => undefined);
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }, TIMEOUT);

  const show = (label: string, value: unknown): void => {
    console.log(`PROBE ${label}: ${JSON.stringify(value)}`);
  };

  it("models/catalog answers the model picker's payload", async () => {
    const result = await host.wire.call("models/catalog", {});
    show("models/catalog", result);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const value = result.value as { groups?: unknown; default?: unknown };
    expect(Array.isArray(value.groups)).toBe(true);
    // The provider's own mapping accepts it: this is the function the picker passes through.
    const mapped = catalogFromHost(result.value);
    show("catalogFromHost", mapped === null ? null : mapped.catalog.models.map((m) => m.id));
    if (scratchHome) return;
    expect(mapped).not.toBeNull();
    // Every advertised id is provider/model.
    const ids = mapped?.catalog.models.map((model) => model.id) ?? [];
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.every((id) => id.includes("/"))).toBe(true);
  }, TIMEOUT);

  it("session/modelCatalog — the 0.2.2-rc.5 name — is gone", async () => {
    const result = await host.wire.call("session/modelCatalog", {});
    show("session/modelCatalog", result);
    expect(result.ok).toBe(false);
  }, TIMEOUT);

  it("session/resume does not exist on this surface", async () => {
    const created = await host.wire.call("session/create", { request: { cwd } });
    show("session/create", created);
    if (!created.ok) throw new Error("session/create failed");
    const sessionId = (created.value as { sessionId: string }).sessionId;
    const resumed = await host.wire.call("session/resume", { request: { sessionId } });
    show("session/resume", resumed);
    expect(resumed.ok).toBe(false);
  }, TIMEOUT);

  it("actionCards/act takes cardId and refuses an unknown card", async () => {
    const created = await host.wire.call("session/create", { request: { cwd } });
    if (!created.ok) throw new Error("session/create failed");
    const agentId = (created.value as { sessionId: string }).sessionId;
    // cardId: the 0.3.0-rc.1 parameter. An unknown card is a refusal verdict, not
    // a validation error — which is what proves the argument was accepted.
    const byCardId = await host.wire.call("actionCards/act", {
      agentId,
      cardId: "no-such-card",
      verb: "dismiss",
    });
    show("actionCards/act (cardId)", byCardId);
    // callId: the 0.2.2-rc.5 parameter. Without cardId the request cannot be
    // decoded, so this must fail where the cardId call did not.
    const byCallId = await host.wire.call("actionCards/act", {
      agentId,
      callId: "no-such-card",
      verb: "dismiss",
    });
    show("actionCards/act (callId)", byCallId);
    expect(byCardId.ok).toBe(true);
    expect(byCallId.ok).toBe(false);
  }, TIMEOUT);

  it("session/selectModel installs a routed model without a resume call", async () => {
    const catalog = await host.wire.call("models/catalog", {});
    if (!catalog.ok) throw new Error("models/catalog failed");
    const mapped = catalogFromHost(catalog.value);
    // Prove the round trip on the first routed model the home advertises.
    const target = mapped?.catalog.models[0];
    if (target === undefined) {
      show("selectModel", "skipped: this home advertises no model");
      return;
    }
    const [provider, model] = [target.id.slice(0, target.id.indexOf("/")), target.id.slice(target.id.indexOf("/") + 1)];
    const created = await host.wire.call("session/create", { request: { cwd } });
    if (!created.ok) throw new Error("session/create failed");
    const sessionId = (created.value as { sessionId: string }).sessionId;
    const selected = await host.wire.call("session/selectModel", {
      request: { sessionId, provider, model },
    });
    show("session/selectModel", selected);
    expect(selected.ok).toBe(true);
    if (!selected.ok) return;
    expect((selected.value as { selected?: { model?: string } }).selected?.model).toBe(model);
    // Read the selection back from the Session, not from the call's own echo:
    // the modelSelection projection is what a reopened agent adopts.
    const projections = await host.wire.call("session/projections", { request: { sessionId } });

    const modelSelection = (
      projections.ok
        ? (projections.value as {
            values?: {
              modelSelection?: {
                next?: { provider?: string; model?: string };
                lastUsed?: { provider?: string; model?: string } | null;
              };
            };
          })
        : {}
    )?.values?.modelSelection;
    show("session/projections.modelSelection", modelSelection);
    expect(modelSelection?.next ?? modelSelection?.lastUsed).toMatchObject({ provider, model });
  }, TIMEOUT);
});
