import { describe, expect, it } from "vitest";

import { toHostMcpServers } from "./paseo-mcp.js";

describe("toHostMcpServers", () => {
  it("returns nothing when the daemon sent no servers", () => {
    expect(toHostMcpServers(undefined)).toBeUndefined();
    expect(toHostMcpServers({})).toBeUndefined();
  });

  it("keeps the record key as the server name and spells headers as pairs", () => {
    const mounted = toHostMcpServers({
      paseo: {
        type: "http",
        url: "http://127.0.0.1:6767/mcp/agents?callerAgentId=a1",
        headers: { Authorization: "Bearer secret" },
      },
    });

    expect(mounted).toEqual([
      {
        name: "paseo",
        type: "http",
        url: "http://127.0.0.1:6767/mcp/agents?callerAgentId=a1",
        headers: [{ name: "Authorization", value: "Bearer secret" }],
      },
    ]);
  });

  it("spells a stdio server without a type, because ACP discriminates on its absence", () => {
    const mounted = toHostMcpServers({
      local: { type: "stdio", command: "/usr/local/bin/tool", args: ["--serve"], env: { A: "1" } },
    });

    expect(mounted).toEqual([
      {
        name: "local",
        command: "/usr/local/bin/tool",
        args: ["--serve"],
        env: [{ name: "A", value: "1" }],
      },
    ]);
    expect(mounted?.[0]).not.toHaveProperty("type");
  });

  it("drops a relative stdio command rather than failing the whole request", () => {
    const mounted = toHostMcpServers({ local: { type: "stdio", command: "tool" } });
    expect(mounted).toBeUndefined();
  });

  it("drops a server it cannot mount and keeps the ones it can", () => {
    const mounted = toHostMcpServers({
      sse: { type: "sse", url: "http://127.0.0.1:1/sse" },
      bad: { type: "http", url: "file:///etc/passwd" },
      good: { type: "http", url: "https://example.test/mcp" },
    });

    expect(mounted?.map((server) => server.name)).toEqual(["good"]);
  });

  it("copies the collections so a later mutation of the config cannot reach the wire", () => {
    const headers: Record<string, string> = { Authorization: "Bearer secret" };
    const mounted = toHostMcpServers({ paseo: { type: "http", url: "http://h/mcp", headers } });
    headers.Authorization = "changed";

    expect(mounted?.[0]).toMatchObject({ headers: [{ name: "Authorization", value: "Bearer secret" }] });
  });
});
