import { afterEach, describe, expect, it, vi } from "vitest";
import {
  actActionCard,
  fetchAttachment,
  registerSurface,
  unregisterSurface,
} from "./surface-registry.js";

const registered: string[] = [];
afterEach(() => {
  for (const key of registered.splice(0)) unregisterSurface(key);
});

describe("surface registry routing", () => {
  it("resolves a surface by its Paseo session id or by its stable DSH session id", async () => {
    const attachment = vi.fn(async () => ({ data: "aGVsbG8=" }));
    const act = vi.fn(async () => ({ status: "accepted" }));
    registerSurface("paseo-provider-session", {
      act,
      attachment,
      dshSessionId: () => "session-native-1",
    });
    registered.push("paseo-provider-session");

    // Direct key: the pre-existing route (used by tests and same-run callers).
    await expect(fetchAttachment("paseo-provider-session", { attachmentId: "a" })).resolves.toEqual({
      data: "aGVsbG8=",
    });
    // Stable DSH id: the route item data carries, valid after a provider reload
    // minted a fresh Paseo provider session id.
    await expect(fetchAttachment("session-native-1", { attachmentId: "a" })).resolves.toEqual({
      data: "aGVsbG8=",
    });
    await expect(
      actActionCard({ sessionId: "session-native-1", cardId: "card-1", verb: "dismiss" }),
    ).resolves.toEqual({ status: "accepted" });
    expect(act).toHaveBeenCalledWith({ cardId: "card-1", verb: "dismiss" });

    unregisterSurface("paseo-provider-session");
    registered.splice(0);
    await expect(fetchAttachment("session-native-1", {})).rejects.toThrow(/No open DSH session/);
  });

  it("does not resolve a surface whose DSH session id is not known yet", async () => {
    registerSurface("paseo-pending", {
      act: vi.fn(async () => ({ status: "accepted" })),
      attachment: vi.fn(async () => ({})),
      dshSessionId: () => undefined,
    });
    registered.push("paseo-pending");
    await expect(fetchAttachment("session-native-unknown", {})).rejects.toThrow(
      /No open DSH session/,
    );
  });
});
