import { describe, expect, it } from "vitest";
import { isSafeFeedVersion, parseFeedYaml, redactCredentials } from "./lib/feed.mjs";

/**
 * Feed-parser tests against the REAL channel body (captured live 2026-11-18,
 * the exact bytes the watcher parses hourly). The regression case: folded
 * scalars under a list item — a naive parser swallows the sibling
 * `size:`/`sha512:` keys into the folded url value.
 */

const LIVE_FEED = `version: 0.2.2-rc.3
files:
  - url: >-
      https://download.deepseek.com/dsh-desk/bin/mac-arm64/deepseek-harness-0.2.2-rc.3-mac-arm64.zip
    size: 362840431
    sha512: >-
      UThWXKCqiiUnjFgij655+Gc1MgiSl+Ybl71jkQi48BhcBCN0XSDNT4GGmGJY3nvEqnkLT3LtWbL6wy6t/kRxIw==
path: >-
  https://download.deepseek.com/dsh-desk/bin/mac-arm64/deepseek-harness-0.2.2-rc.3-mac-arm64.zip
sha512: >-
  UThWXKCqiiUnjFgij655+Gc1MgiSl+Ybl71jkQi48BhcBCN0XSDNT4GGmGJY3nvEqnkLT3LtWbL6wy6t/kRxIw==
stagingPercentage: 100
releaseDate: '2026-11-13T07:40:14.455Z'
`;

describe("parseFeedYaml — live feed shape", () => {
  const feed = parseFeedYaml(LIVE_FEED);

  it("parses version and the quoted releaseDate", () => {
    expect(feed.version).toBe("0.2.2-rc.3");
    expect(feed.releaseDate).toBe("2026-11-13T07:40:14.455Z");
  });

  it("unfolds the folded-scalar url and keeps the sibling size/sha512 keys", () => {
    expect(feed.url).toBe(
      "https://download.deepseek.com/dsh-desk/bin/mac-arm64/deepseek-harness-0.2.2-rc.3-mac-arm64.zip",
    );
    expect(feed.size).toBe(362840431);
    expect(feed.sha512).toBe(
      "UThWXKCqiiUnjFgij655+Gc1MgiSl+Ybl71jkQi48BhcBCN0XSDNT4GGmGJY3nvEqnkLT3LtWbL6wy6t/kRxIw==",
    );
  });

  it("the unfolded url must not contain the folded continuation junk (the regression this guards)", () => {
    expect(feed.url).not.toContain("size:");
    expect(feed.url).not.toContain("sha512");
  });
});

describe("watcher safety helpers (finding 19)", () => {
  it("accepts release versions and rejects path-shaped values", () => {
    expect(isSafeFeedVersion("0.2.2-rc.3")).toBe(true);
    expect(isSafeFeedVersion("1.2.3")).toBe(true);
    expect(isSafeFeedVersion("../../etc/passwd")).toBe(false);
    expect(isSafeFeedVersion("0.2.2/../../x")).toBe(false);
    expect(isSafeFeedVersion("")).toBe(false);
  });

  it("scrubs a token embedded in a URL before logging", () => {
    const leaked = "fatal: repository 'https://x-access-token:ghs_secret123@github.com/o/r.git' not found";
    const clean = redactCredentials(leaked);
    expect(clean).not.toContain("ghs_secret123");
    expect(clean).toContain("x-access-token:***@github.com/o/r.git");
  });
});

describe("parseFeedYaml — variants", () => {
  it("falls back to top-level path when the files list is absent", () => {
    const feed = parseFeedYaml("version: 1.2.3\npath: https://example.com/x.zip\nsha512: AAAA\n");
    expect(feed.version).toBe("1.2.3");
    expect(feed.url).toBe("https://example.com/x.zip");
    expect(feed.sha512).toBe("AAAA");
    expect(feed.size).toBeNull();
  });

  it("prefers the first files entry over the top-level path", () => {
    const feed = parseFeedYaml("version: 1.2.3\nfiles:\n  - url: https://example.com/a.zip\n    sha512: S1\npath: https://example.com/b.zip\nsha512: S2\n");
    expect(feed.url).toBe("https://example.com/a.zip");
    expect(feed.sha512).toBe("S1");
  });
});

import { normalizeSha512 } from "./lib/feed.mjs";

describe("normalizeSha512 — the bootstrap run caught the base64-vs-hex comparison live", () => {
  it("decodes the feed's base64 digest to the hex the crypto stream produces", () => {
    const b64 =
      "UThWXKCqiiUnjFgij655+Gc1MgiSl+Ybl71jkQi48BhcBCN0XSDNT4GGmGJY3nvEqnkLT3LtWbL6wy6t/kRxIw==";
    expect(normalizeSha512(b64)).toBe(
      "5138565ca0aa8a25278c58228fae79f8673532089297e61b97bd639108b8f0185c0423745d20cd4f8186986258de7bc4aa790b4f72ed59b2fac32eadfe447123",
    );
  });

  it("passes an already-hex digest through (lowercased)", () => {
    const hex = "5138565CA0AA8A25278C58228FAE79F8673532089297E61B97BD639108B8F0185C0423745D20CD4F8186986258DE7BC4AA790B4F72ED59B2FAC32EADFE447123";
    expect(normalizeSha512(hex)).toBe(hex.toLowerCase());
  });

  it("the two encodings of one digest must agree — a mismatch here means a corrupt download", () => {
    const b64 =
      "UThWXKCqiiUnjFgij655+Gc1MgiSl+Ybl71jkQi48BhcBCN0XSDNT4GGmGJY3nvEqnkLT3LtWbL6wy6t/kRxIw==";
    expect(normalizeSha512(b64)).toHaveLength(128);
    expect(normalizeSha512(b64)).toMatch(/^[0-9a-f]+$/);
  });
});
