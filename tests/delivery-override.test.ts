import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { prepareOverride, runOverride, validateOverrideRequest, WAIVABLE_GATES } from "../src/delivery/override.mjs";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const NOW = Date.parse("2026-12-09T08:00:00Z");
const request = () => ({ schemaVersion: 1, action: "merge-pr", repo: "acme/project", pr: 42,
  baseBranch: "main", head: HEAD, base: BASE,
  waive: ["delivery-config", "guard-adapter", "fresh-review"], reason: "Operator-requested exceptional delivery" });

function fixture(changes: Record<string, unknown> = {}) {
  const replies: Record<string, unknown> = {
    "git check-ref-format --branch main": "main",
    "git rev-parse HEAD": HEAD,
    "git status --porcelain --untracked-files=all": "",
    "git remote get-url origin": "git@github.com:acme/project.git",
    "gh api repos/acme/project": { full_name: "acme/project", default_branch: "main" },
    "gh api repos/acme/project/git/ref/heads/main": { object: { type: "commit", sha: BASE } },
    "gh api repos/acme/project/pulls/42": { number: 42, state: "open", draft: false,
      base: { repo: { full_name: "acme/project" }, ref: "main" }, head: { sha: HEAD } },
    "git rev-parse refs/heads/main": BASE,
    [`git merge-base --is-ancestor ${BASE} ${HEAD}`]: "",
    ...changes,
  };
  const calls: string[] = [];
  const exec = (command: string, args: string[]) => {
    const key = [command, ...args].join(" ");
    calls.push(key);
    if (!Object.hasOwn(replies, key)) throw new Error(`Unexpected command: ${key}`);
    const value = replies[key];
    return { status: value === null ? 1 : 0,
      stdout: typeof value === "string" ? value : JSON.stringify(value), stderr: "" };
  };
  return { calls, exec, run: (input = request()) => prepareOverride(input, { cwd: "/repo", exec, now: NOW }) };
}

describe("operator delivery exception planning", () => {
  it("prepares a read-only exact-scope plan without authenticating approval or asserting gates passed", () => {
    const f = fixture();
    const result = f.run();
    expect(result).toMatchObject({ ok: true, status: "AWAITING_OPERATOR_APPROVAL", schemaVersion: 1,
      preparedAt: "2026-12-09T08:00:00.000Z", expiresAt: "2026-12-09T08:15:00.000Z", approval: { verified: false } });
    expect(result.planId).toMatch(/^[a-f0-9]{64}$/);
    expect(result.scope).toEqual({ ...request(), waive: [...request().waive].sort() });
    expect(result.gates.filter((g: { status: string }) => g.status === "waiver-requested")).toHaveLength(3);
    expect(JSON.stringify(result.gates)).not.toContain('"passed"');
    expect(f.calls.every((call) => /^(git (check-ref-format|rev-parse|status|remote get-url)|gh api)/.test(call))).toBe(true);
    expect(result).not.toHaveProperty("mergeCommand");
  });

  it.each([
    null, [], {}, { ...request(), schemaVersion: 2 }, { ...request(), approved: true },
    { ...request(), repo: ["acme/project"] }, { ...request(), repo: "../project" },
    { ...request(), repo: "acme/project; touch /tmp/pwn" }, { ...request(), baseBranch: "--all" },
    { ...request(), head: "main" }, { ...request(), base: HEAD }, { ...request(), pr: 0 },
    { ...request(), pr: "42" }, { ...request(), action: "force-push" }, { ...request(), waive: [] },
    { ...request(), waive: ["fresh-review", "fresh-review"] }, { ...request(), waive: ["lease"] },
    { ...request(), waive: ["exact-head"] }, { ...request(), waive: ["branch-protection"] },
    { ...request(), waive: ["founder-approval"] }, { ...request(), reason: " " },
    { ...request(), reason: "x".repeat(2001) }, { ...request(), reason: "unsafe\nreason" },
  ])("refuses malformed requests and non-waivable safeguards before invoking commands (%#)", (input) => {
    expect(validateOverrideRequest(input)).toMatchObject({ ok: false, code: "INVALID_OVERRIDE" });
    let calls = 0;
    expect(prepareOverride(input, { exec: () => { calls++; throw new Error(); } }).ok).toBe(false);
    expect(calls).toBe(0);
  });

  it.each([
    [{ "git rev-parse HEAD": "c".repeat(40) }, "STALE_HEAD"],
    [{ "git status --porcelain --untracked-files=all": "?? evidence.json" }, "WORKTREE_NOT_CLEAN"],
    [{ "git status --porcelain --untracked-files=all": null }, "WORKTREE_NOT_CLEAN"],
    [{ "git remote get-url origin": "git@github.com:attacker/project.git" }, "REPO_MISMATCH"],
    [{ "git remote get-url origin": "https://token@github.com/acme/project.git" }, "REPO_MISMATCH"],
    [{ "gh api repos/acme/project": "bad JSON" }, "REPO_UNVERIFIED"],
    [{ "gh api repos/acme/project": { full_name: [], default_branch: "main" } }, "REPO_UNVERIFIED"],
    [{ "gh api repos/acme/project": { full_name: "acme/project", default_branch: "develop" } }, "REPO_UNVERIFIED"],
    [{ "gh api repos/acme/project/git/ref/heads/main": { object: { type: "commit", sha: "c".repeat(40) } } }, "STALE_BASE"],
    [{ "gh api repos/acme/project/pulls/42": { number: 42, state: "closed" } }, "PR_NOT_ELIGIBLE"],
    [{ "gh api repos/acme/project/pulls/42": { number: 42, state: "open", draft: true } }, "PR_NOT_ELIGIBLE"],
    [{ "gh api repos/acme/project/pulls/42": null }, "PR_NOT_ELIGIBLE"],
  ])("fails closed on stale or unavailable evidence (%#)", (changes, code) => {
    expect(fixture(changes as Record<string, unknown>).run()).toMatchObject({ ok: false, code });
  });

  it.each(["https://github.com/acme/project.git", "https://github.com/acme/project", "ssh://git@github.com/acme/project.git"])(
    "recognizes a matching GitHub origin: %s", (origin) => {
      expect(fixture({ "git remote get-url origin": origin }).run().ok).toBe(true);
    });

  it("requires the direct-workflow waiver and a provable local/remote fast-forward", () => {
    const input = { ...request(), action: "fast-forward", pr: null };
    expect(fixture().run(input)).toMatchObject({ code: "WORKFLOW_WAIVER_REQUIRED" });
    input.waive.push("native-workflow");
    const f = fixture();
    expect(f.run(input).ok).toBe(true);
    expect(f.calls.some((call) => call.includes("/pulls/"))).toBe(false);
    expect(fixture({ "git rev-parse refs/heads/main": HEAD }).run(input)).toMatchObject({ code: "NOT_FAST_FORWARD" });
    expect(fixture({ [`git merge-base --is-ancestor ${BASE} ${HEAD}`]: null }).run(input)).toMatchObject({ code: "NOT_FAST_FORWARD" });
  });

  it("binds the evidence digest to exact scope and preparation window, not to human approval", () => {
    const f = fixture();
    const original = f.run();
    expect(f.run().planId).toBe(original.planId);
    expect(f.run({ ...request(), reason: "A different operator reason" }).planId).not.toBe(original.planId);
    expect(prepareOverride(request(), { exec: f.exec, now: NOW + 1000 }).planId).not.toBe(original.planId);
    expect(f.run({ ...request(), waive: ["fresh-review"] }).planId).not.toBe(original.planId);
  });

  it("strictly parses the config-independent CLI and bounds input", () => {
    expect(runOverride(["override-plan", "--approved"]).result).toMatchObject({ code: "INVALID_ARGS" });
    const dir = mkdtempSync(join(tmpdir(), "orca-override-"));
    const file = join(dir, "request.json");
    try {
      const args = ["override-plan", "--input", file];
      expect(runOverride(args).result).toMatchObject({ code: "INVALID_OVERRIDE" });
      writeFileSync(file, "x".repeat(16 * 1024 + 1));
      expect(runOverride(args).result).toMatchObject({ code: "INVALID_OVERRIDE" });
      writeFileSync(file, JSON.stringify(request()));
      const f = fixture();
      expect(runOverride(args, { exec: f.exec, now: NOW }).result).toMatchObject({ status: "AWAITING_OPERATOR_APPROVAL" });
      expect(runOverride([...args, "--force"]).result).toMatchObject({ code: "INVALID_ARGS" });
      expect(runOverride(args, { exec: () => { throw new Error("private details"); } }).result).toEqual({
        ok: false, code: "OVERRIDE_UNAVAILABLE", detail: "Could not prepare override evidence; no action was performed" });
      const bin = fileURLToPath(new URL("../bin/orca-orchestrator.mjs", import.meta.url));
      writeFileSync(file, "{}");
      // Real CLI invocation outside any repository/config: the exception route does not load config.
      try { execFileSync(process.execPath, [bin, "delivery", ...args], { cwd: dir, encoding: "utf8" }); }
      catch (error: any) {
        expect(error.status).toBe(1);
        expect(JSON.parse(error.stdout)).toMatchObject({ code: "INVALID_OVERRIDE" });
        expect(error.stdout).not.toContain("CONFIG_MISSING");
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("makes the same narrow exception discoverable from both skills and repository policy", async () => {
    const { readFileSync } = await import("node:fs");
    for (const skill of ["orca-flow", "orca-fleet"]) {
      const text = readFileSync(new URL(`../skills/${skill}/SKILL.md`, import.meta.url), "utf8");
      expect(text).toContain("../../docs/delivery-overrides.md");
      expect(text).toContain("A generated plan is not authorization");
      expect(text).toContain("exact head/base and named waivers");
    }
    const policy = readFileSync(new URL("../AGENTS.md", import.meta.url), "utf8");
    expect(policy).toContain("docs/delivery-overrides.md");
    expect(WAIVABLE_GATES).not.toContain("lease");
    const doc = readFileSync(new URL("../docs/delivery-overrides.md", import.meta.url), "utf8");
    expect(doc).toContain("not a signature or an authorization token");
    expect(doc).toContain("orca-improve` remains draft-only");
    expect(doc).toContain("failed but waived");
  });
});
