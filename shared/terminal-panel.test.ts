import { describe, expect, it } from "vitest";
import { terminalSendPayload } from "./terminal-panel.js";

describe("terminalSendPayload", () => {
  it("appends the newline that makes the shell execute the draft", () => {
    expect(terminalSendPayload("ls")).toBe("ls\n");
    expect(terminalSendPayload("echo one")).toBe("echo one\n");
  });
});
