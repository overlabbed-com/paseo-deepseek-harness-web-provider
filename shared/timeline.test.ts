import { describe, expect, it } from "vitest";
import {
  ACTION_CARD_ITEM_DATA,
  ACT_CARD_RPC,
  ATTACHMENT_RPC,
  FORGE_RECORD_ITEM_DATA,
  TOOL_IMAGE_ITEM_DATA,
} from "./timeline.js";

describe("shared timeline contracts", () => {
  it("accepts a legacy item without routing keys and keeps the stable DSH session id", () => {
    const legacy = TOOL_IMAGE_ITEM_DATA.parse({
      callId: "call-1",
      tool: "read_image",
      images: [{ attachmentId: "sha256:abc" }],
    });
    expect(legacy.dshSessionId).toBeUndefined();
    expect(legacy.paseoSessionId).toBeUndefined();
    // The interim renderer build wrote paseoSessionId; old persisted items still parse.
    const interim = TOOL_IMAGE_ITEM_DATA.parse({
      paseoSessionId: "07ce80fe-8dfa-4075-b538-c8c22aa078e4",
      callId: "call-1",
      tool: "read_image",
      images: [],
    });
    expect(interim.paseoSessionId).toBe("07ce80fe-8dfa-4075-b538-c8c22aa078e4");
    const fresh = TOOL_IMAGE_ITEM_DATA.parse({
      dshSessionId: "session-f7077994-8991-42ae-9844-35e6ba140ed6",
      callId: "call-1",
      tool: "read_image",
      images: [{ attachmentId: "sha256:abc", mediaType: "image/webp" }],
    });
    expect(fresh.dshSessionId).toBe("session-f7077994-8991-42ae-9844-35e6ba140ed6");
    const card = ACTION_CARD_ITEM_DATA.parse({
      cardId: "assistant-1",
      action: "create_personalized_page",
      title: "Make a page",
      brief: "Adds a page",
      turn: 1,
      details: { slot: "page" },
    });
    expect(card.dshSessionId).toBeUndefined();
  });

  it("keeps the RPC method names the provider handlers register", () => {
    expect(ACT_CARD_RPC.name).toBe("dsh-web-provider.act-card");
    expect(ATTACHMENT_RPC.name).toBe("dsh-web-provider.attachment");
    expect(
      ACT_CARD_RPC.output.safeParse({ status: "refused", reason: "unknown verb" }).success,
    ).toBe(true);
    expect(ATTACHMENT_RPC.output.safeParse({ data: "aGVsbG8=", extra: true }).success).toBe(true);
    expect(ATTACHMENT_RPC.output.safeParse({ attachment: {} }).success).toBe(false);
  });

  it("keeps the forge record schema loose so future records still render", () => {
    expect(
      FORGE_RECORD_ITEM_DATA.parse({
        recordType: "plugin:forge-session/binding",
        url: "https://example.test/pr/1",
        future: true,
      }).recordType,
    ).toBe("plugin:forge-session/binding");
  });
});
