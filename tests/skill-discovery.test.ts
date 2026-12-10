import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));

describe("single-source skill discovery", () => {
  it("does not vendor generated discovery copies alongside canonical skills", () => {
    // Inspect tracked files, not the developer's generated/ignored native stubs.
    const files = execFileSync("git", ["ls-files", "-z", "--", ".agents/skills", ".claude/skills", ".pi/skills"], {
      cwd: root, encoding: "utf8",
    }).split("\0").filter(Boolean);
    expect(files.filter((path) => path.endsWith("/SKILL.md"))).toEqual([]);
  });

  it("ignores Orca-generated stubs without ignoring canonical shipped skills", () => {
    const ignored = execFileSync("git", ["check-ignore", "--no-index", "--stdin"], {
      cwd: root, encoding: "utf8",
      input: ".agents/skills/orca-cli/SKILL.md\nskills/orca-fleet/SKILL.md\n",
    }).trim().split("\n");
    expect(ignored).toEqual([".agents/skills/orca-cli/SKILL.md"]);
  });
});
