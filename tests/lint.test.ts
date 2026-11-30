import { describe, expect, it } from "vitest";
import { countHashtags, lintCopy, xWeightedLength } from "../src/lint.js";

const EM = "—";
const EN = "–";

describe("outbound copy linter", () => {
  it("warns about em dashes and en dashes without blocking", () => {
    const r = lintCopy(`Shipped today ${EM} finally. Range 1${EN}2.`, "linkedin");
    expect(r.ok).toBe(true);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]?.code).toBe("dash");
    expect(r.warnings[0]?.message).toContain("1 em dash");
    expect(r.warnings[0]?.message).toContain("1 en dash");
  });

  it("turns dash warnings into errors in strict mode and hides them when off", () => {
    expect(lintCopy(`a ${EM} b`, "x", { mode: "strict" }).ok).toBe(false);
    const off = lintCopy(`a ${EM} b`, "x", { mode: "off" });
    expect(off.ok).toBe(true);
    expect(off.warnings).toHaveLength(0);
  });

  it("enforces the 280 character X limit as a hard error even when lint is off", () => {
    const r = lintCopy("a".repeat(281), "x", { mode: "off" });
    expect(r.ok).toBe(false);
    expect(r.errors[0]?.code).toBe("too_long");
    expect(lintCopy("a".repeat(280), "x").ok).toBe(true);
  });

  it("counts URLs as 23 and emoji as 2 on X", () => {
    expect(xWeightedLength("https://example.com/a/very/long/path/that/goes/on")).toBe(23);
    expect(xWeightedLength("hi \u{1F680}")).toBe(3 + 2);
    expect(lintCopy(`${"a".repeat(256)} https://example.com/x`, "x").ok).toBe(true);
    expect(lintCopy(`${"a".repeat(257)} https://example.com/x`, "x").ok).toBe(false);
  });

  it("applies each platform's own limit", () => {
    expect(lintCopy("a".repeat(3000), "linkedin").ok).toBe(true);
    expect(lintCopy("a".repeat(3001), "linkedin").ok).toBe(false);
    expect(lintCopy("a".repeat(2201), "instagram").ok).toBe(false);
    expect(lintCopy("a".repeat(101), "youtube_title").ok).toBe(false);
    expect(lintCopy("é".repeat(2501), "youtube_description").ok).toBe(false); // 5002 bytes
  });

  it("caps hashtags: soft warning, hard error on Instagram and YouTube", () => {
    const tags = (n: number) => Array.from({ length: n }, (_, i) => `#tag${i}`).join(" ");
    expect(lintCopy(`hi ${tags(3)}`, "x").warnings.map((w) => w.code)).toContain("hashtag_cap");
    expect(lintCopy(`hi ${tags(2)}`, "x").warnings).toHaveLength(0);
    expect(lintCopy(`hi ${tags(31)}`, "instagram").ok).toBe(false);
    expect(lintCopy(`hi ${tags(30)}`, "instagram").ok).toBe(true);
    expect(lintCopy(tags(16), "youtube_description").ok).toBe(false);
  });

  it("does not count #1, anchors or html entities as hashtags", () => {
    expect(countHashtags("ranked #1 on page.html#section and &#39; and #real")).toBe(1);
  });

  it("rejects empty copy unless allowed", () => {
    expect(lintCopy("   ", "x").errors[0]?.code).toBe("empty");
    expect(lintCopy("", "instagram", { allowEmpty: true }).ok).toBe(true);
  });
});
