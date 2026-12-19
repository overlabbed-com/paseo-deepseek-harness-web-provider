import { describe, expect, it } from "vitest";
import { stripInjectedSystemPrompt } from "./session.js";

describe("stripInjectedSystemPrompt", () => {
  const prefix = "Standing instructions\n\nUse the inline UI reference.";

  it("removes the injected system prompt before the user's text", () => {
    expect(stripInjectedSystemPrompt(`${prefix}\n\nsummarize the diff`, prefix)).toBe(
      "summarize the diff",
    );
  });

  it("drops a message that contained only the synthetic prefix", () => {
    expect(stripInjectedSystemPrompt(prefix, prefix)).toBeNull();
    expect(stripInjectedSystemPrompt(`${prefix}\n\n`, prefix)).toBeNull();
  });

  it("leaves ordinary user text and near-prefix matches untouched", () => {
    expect(stripInjectedSystemPrompt("summarize the diff", prefix)).toBe("summarize the diff");
    expect(stripInjectedSystemPrompt(`${prefix} more`, prefix)).toBe(`${prefix} more`);
    expect(stripInjectedSystemPrompt(`${prefix}suffix\n\nhello`, prefix)).toBe(
      `${prefix}suffix\n\nhello`,
    );
    expect(stripInjectedSystemPrompt("hello", undefined)).toBe("hello");
  });
});
