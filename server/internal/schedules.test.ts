import { describe, expect, it } from "vitest";
import { scheduleWirePayload } from "./schedules.js";

describe("schedule payload forwarding (DSH 0.4.0-alpha.1 target semantics)", () => {
  it("forwards target.create.workspaceId unchanged", () => {
    const request = {
      title: "Workspace task",
      prompt: "hello",
      timing: { kind: "after", after_seconds: 60 },
      target: { kind: "new_once", create: { workspaceId: "ws-123" } },
    };
    const payload = scheduleWirePayload("schedule/create", { request });
    expect(payload).toEqual({ request });
    expect(
      (payload.request as { target: { create: { workspaceId: string } } }).target.create.workspaceId,
    ).toBe("ws-123");
  });

  it("forwards target.create.cwd opaquely without inventing workspace membership", () => {
    const request = {
      title: "Cwd task",
      prompt: "hello",
      timing: { kind: "after", after_seconds: 60 },
      target: { kind: "new_once", create: { cwd: "/tmp/un-grouped" } },
    };
    const payload = scheduleWirePayload("schedule/create", { request });
    expect(payload).toEqual({ request });
    expect(payload.request).toBe(request);
    expect(payload.request).not.toHaveProperty("target.create.workspaceId");
  });

  it("keeps bare schedule methods payload-less", () => {
    expect(scheduleWirePayload("schedule/catalog", { request: { ignored: true } })).toEqual({});
    expect(scheduleWirePayload("schedule/list", { request: { limit: 5 } })).toEqual({
      request: { limit: 5 },
    });
  });
});
