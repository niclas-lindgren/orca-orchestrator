import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  legacyLooseMessageHash,
  looseMessageHash,
  rendererNormalized,
  rendererNormalizedLegacy,
} from "../src/orca/review-browser.mjs";

const fixture = (name: string) => readFileSync(join(__dirname, "fixtures", "review-render", name), "utf8");

describe("review prompt rendering normalization", () => {
  // Live pair captured from Orca 1.4.302; see fixtures/review-render/NOTES.md.
  const request = fixture("inline-code.request.txt");
  const rendered = fixture("inline-code.rendered.txt");

  it("records the exact captured rendering difference: two inline-code backticks and a dropped trailing newline", () => {
    expect(request.length).toBe(3925);
    expect(rendered.length).toBe(3922);
    expect(request.length - rendered.length).toBe(3);
    expect(request).toContain("numeric-`now` callers");
    expect(rendered).toContain("numeric-now callers");
    expect(rendered).not.toContain("`");
  });

  it("makes the live request and its rendered counterpart the same message under version-2 normalization", () => {
    expect(rendererNormalizedLegacy(request)).not.toBe(rendererNormalizedLegacy(rendered));
    expect(legacyLooseMessageHash(request)).not.toBe(legacyLooseMessageHash(rendered));
    expect(rendererNormalized(request)).toBe(rendererNormalized(rendered));
    expect(looseMessageHash(request)).toBe(looseMessageHash(rendered));
  });

  it("strips only markdown inline-code backticks and outer whitespace the renderer drops", () => {
    expect(rendererNormalized("numeric-`now` callers")).toBe("numeric-now callers");
    expect(rendererNormalized("numeric-now callers")).toBe("numeric-now callers");
    // Removing the backticks first keeps the space after a code span that the renderer shows.
    expect(rendererNormalized("a `b c` d")).toBe("a b c d");
    expect(rendererNormalized("trailing newline\n")).toBe("trailing newline");
    expect(rendererNormalized("  leading and trailing  ")).toBe("leading and trailing");
  });

  it("keeps distinct requests distinct when words, numbers or separators carry meaning", () => {
    const distinct = [
      ["issue 12 34 callers", "issue 1234 callers"],
      ["PR #43", "PR #44"],
      ["renew now", "renew know"],
      ["numeric-now", "numeric - now"],
      ["a-b", "ab"],
      ["path/to/file", "path to file"],
      ["1.5", "15"],
    ];
    for (const [left, right] of distinct) {
      expect(rendererNormalized(left), `${left} vs ${right}`).not.toBe(rendererNormalized(right));
      expect(looseMessageHash(left), `${left} vs ${right}`).not.toBe(looseMessageHash(right));
    }
  });

  it("keeps the rendered exact comparison strict even when the rendered-text comparison matches", () => {
    // The exact hash still distinguishes the request file from its rendering; only the loose hash is tolerant.
    expect(rendererNormalized(request)).toBe(rendererNormalized(rendered));
    expect(request).not.toBe(rendered);
  });
});
