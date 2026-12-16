import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { normalizeConfig, setActiveConfig } from "../src/config.mjs";
import { runCommand } from "../src/auto/cli.mjs";
import { openLearningDb, runLearn, recordObservation } from "../src/learn/cli.mjs";
import { captureRetrospective, persistRetry, runRetrospective, validateRetrospective } from "../src/learn/retrospective.mjs";

let root: string;
const sha = "a".repeat(40);
const evidence = "b".repeat(64);
const mergeSha = "c".repeat(40);
function packet(changes: Record<string, unknown> = {}) {
  return { schemaVersion: 1, runId: "learning:15:task-1", issue: 15, headSha: sha,
    phase: "handoff", outcome: "pending", pr: 42,
    evidence: [{ kind: "gate", digest: evidence }], findings: [], notes: [],
    nextAction: { kind: "none", component: null }, ...changes };
}
const terminal = (outcome = "blocked", changes: Record<string, unknown> = {}) => packet({ phase: "terminal", outcome, ...changes });
const capture = (input: unknown, options = {}) => captureRetrospective(input, { repoRoot: root, ...options });
const report = () => runLearn(["report"], { repoRoot: root }).result;
function github(changes = {}) {
  return { status: 0, stderr: "", stdout: JSON.stringify({ number: 42, state: "closed", merged: true,
    head: { sha }, base: { repo: { full_name: "example/project" }, ref: "main" }, merge_commit_sha: mergeSha, ...changes }) };
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "orca-retrospective-"));
  setActiveConfig(normalizeConfig({ repo: "example/project", stateDir: ".local/auto" }, { repoRoot: root }));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("shared bounded learning retrospective", () => {
  it("stages an implementation handoff durably without recording a terminal outcome", () => {
    const result = capture(packet());
    expect(result).toMatchObject({ ok: true, code: "RETROSPECTIVE_PENDING", terminal: false,
      captureComplete: true, analysis: { status: "PENDING_OUTCOME" }, knowledgeStatus: "CANDIDATE_ONLY" });
    expect(result.retryFile).toContain(join(root, ".local/auto/retrospective-retry"));
    expect(statSync(result.retryFile).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(result.retryFile, "utf8"))).toMatchObject({ repo: "example/project", packet: { outcome: "pending" } });
    expect(report().summary.runs).toBe(0);
  });

  it("warns, without refusing, when a terminal id differs from an unresolved handoff id for the same issue", () => {
    expect(capture(packet())).not.toHaveProperty("identityWarning");
    const mismatched = capture(terminal("blocked", { runId: "fleet-15-merge" }));
    expect(mismatched).toMatchObject({ ok: true, terminal: true,
      identityWarning: { code: "UNRESOLVED_HANDOFF_OTHER_RUN_ID", unresolvedHandoffs: ["learning:15:task-1"] } });
    // The same id resolves cleanly, and other issues are never mentioned.
    expect(capture(terminal("blocked"))).not.toHaveProperty("identityWarning");
    expect(capture(packet({ runId: "learning:16:task-2", issue: 16 }))).not.toHaveProperty("identityWarning");
  });

  it.each(["blocked", "failed", "abandoned"])("records a coordinator-attested %s outcome without claiming independent proof", (outcome) => {
    const result = capture(terminal(outcome));
    expect(result).toMatchObject({ ok: true, terminal: true, verification: { source: "coordinator-attested", independentlyVerified: false },
      analysis: { status: "INSUFFICIENT_EVIDENCE", autoApplied: false }, nextAction: { kind: "none", targetRepo: "example/project" } });
    expect(report().summary).toMatchObject({ runs: 1, [outcome]: 1, averageDurationMs: null, averageCostUsd: null });
    expect(runRetrospective(["--input", result.retryFile], { repoRoot: root }).code).toBe(0);
    expect(report().summary.runs).toBe(1);
  });

  it("independently verifies exact GitHub PR head and target before recording merged", () => {
    let calls = 0;
    const result = capture(terminal("merged"), { exec: (command: string, args: string[], cwd: string) => {
      calls++;
      expect([command, args, cwd]).toEqual(["gh", ["api", "repos/example/project/pulls/42"], root]);
      return github();
    } });
    expect(calls).toBe(1);
    expect(result).toMatchObject({ verification: { source: "github", pr: 42, headSha: sha, mergeSha }, report: { summary: { merged: 1 } } });
  });

  it.each([
    { merged: false }, { number: 43 }, { state: "open" }, { head: { sha: mergeSha } },
    { base: { repo: { full_name: "other/project" }, ref: "main" } },
    { base: { repo: { full_name: "example/project" }, ref: "other" } }, { merge_commit_sha: null },
  ])("retains durable evidence without inventing merge on stale/unverified PR state (%#)", (changes) => {
    const result = capture(terminal("merged"), { exec: () => github(changes) });
    expect(result).toMatchObject({ ok: false, code: "OUTCOME_UNVERIFIED", retainEvidence: true });
    expect(statSync(result.retryFile).isFile()).toBe(true);
    expect(report().summary.runs).toBe(0);
  });

  it("handles unavailable and malformed GitHub responses without exporting raw failures", () => {
    for (const exec of [() => ({ status: 1, stdout: "private log", stderr: "secret" }), () => { throw new Error("secret"); }]) {
      const result = capture(terminal("merged"), { exec });
      expect(result.code).toBe("OUTCOME_UNVERIFIED");
      expect(JSON.stringify(result)).not.toContain("secret");
    }
  });

  it("updates pending capture, then refuses terminal changes or conversion back to pending", () => {
    expect(capture(packet()).ok).toBe(true);
    expect(capture(packet({ headSha: mergeSha })).ok).toBe(true);
    expect(capture(terminal()).ok).toBe(true);
    expect(capture(terminal()).ok).toBe(true);
    expect(capture(terminal("failed"))).toMatchObject({ code: "RETROSPECTIVE_CONFLICT" });
    expect(capture(packet())).toMatchObject({ code: "RETROSPECTIVE_CONFLICT" });
    expect(report().summary).toMatchObject({ runs: 1, blocked: 1, failed: 0 });
  });

  it("preserves stable run identity across adoption/retry and isolates each fleet issue", () => {
    const flow = capture(packet());
    expect(runRetrospective(["--input", flow.retryFile], { repoRoot: root }).code).toBe(0);
    expect(capture(terminal("blocked")).ok).toBe(true);
    expect(capture(terminal("failed", { runId: "learning:16:task-2", issue: 16 })).ok).toBe(true);
    expect(capture(terminal("abandoned", { runId: "learning:17:task-3", issue: 17 })).ok).toBe(true);
    expect(report().summary).toMatchObject({ runs: 3, blocked: 1, failed: 1, abandoned: 1 });
    expect(capture(packet({ issue: 99 })).code).toBe("RETROSPECTIVE_CONFLICT");
  });

  it("keeps disputed/retracted review claims out of recurrence and retains disposition evidence", () => {
    const findings = ["confirmed", "fixed", "open", "disputed", "retracted"].map((disposition) => ({
      category: "review", key: disposition, severity: "P2", disposition, evidenceDigest: evidence,
    }));
    const result = capture(terminal("blocked", { findings, notes: [
      { subject: "lesson", key: "potential-workflow-gap", kind: "hypothesis", evidenceDigest: null },
      { subject: "blocker", key: "gate-failure", kind: "fact", evidenceDigest: evidence },
    ] }));
    expect(result.retrospective.findings).toHaveLength(5);
    expect(report().recurringFindings.map((f: any) => f.key).sort()).toEqual(["confirmed", "fixed", "open"]);
    expect(result.retrospective.notes.find((n: any) => n.kind === "hypothesis").evidenceDigest).toBeNull();
  });

  it("automatically runs bounded recurrence/proposal analysis, counting distinct runs not retries", () => {
    const findings = [{ category: "workflow", key: "recovery-gap", severity: "P2", disposition: "confirmed", evidenceDigest: evidence }];
    for (let i = 1; i <= 3; i++) {
      const input = terminal("failed", { runId: `learning:${i}:task-${i}`, issue: i, findings,
        nextAction: { kind: "investigate", component: "worker-recovery" } });
      const result = capture(input);
      expect(capture(input).ok).toBe(true);
      if (i === 3) expect(result).toMatchObject({ analysis: { status: "PROPOSALS_ONLY", proposals: [{ id: "workflow:recovery-gap" }], autoApplied: false } });
    }
    expect(report().summary.runs).toBe(3);
    expect(report().recurringFindings[0].occurrences).toBe(3);
  });

  it("does not touch SQLite if durable retry persistence fails", () => {
    let opens = 0;
    const result = capture(terminal(), { persist: () => { throw new Error("private path"); }, openDb: () => { opens++; } });
    expect(result).toEqual({ ok: false, code: "RETROSPECTIVE_NOT_DURABLE", captureComplete: false, retainEvidence: true });
    expect(opens).toBe(0);
  });

  it("retains a replayable packet on database failure and recovers after restart", () => {
    const result = capture(terminal(), { openDb: () => { throw new Error("private contents"); } });
    expect(result).toMatchObject({ code: "RETROSPECTIVE_UNAVAILABLE", retainEvidence: true });
    expect(JSON.stringify(result)).not.toContain("private contents");
    expect(runRetrospective(["--input", result.retryFile], { repoRoot: root }).result.ok).toBe(true);
    expect(report().summary.runs).toBe(1);
  });

  it("reconciles a crash after observation commit without double counting", () => {
    const input = terminal();
    const checked = validateRetrospective(input);
    const retryFile = persistRetry(root, "example/project", checked.packet, "0.4.16");
    const db = openLearningDb(root);
    try { expect(recordObservation(db, "example/project", checked.observation).ok).toBe(true); }
    finally { db.close(); }
    const resumed = runRetrospective(["--input", retryFile], { repoRoot: root });
    expect(resumed.result).toMatchObject({ ok: true, packageVersion: "0.4.16" });
    expect(report().summary.runs).toBe(1);
  });

  it("rolls back observation and retrospective together if metadata insertion fails", () => {
    const db = openLearningDb(root);
    try {
      db.exec("CREATE TABLE learning_retrospectives (repo TEXT, run_id TEXT, phase TEXT, payload TEXT, PRIMARY KEY(repo,run_id,phase))");
      db.exec("CREATE TRIGGER simulate_crash BEFORE INSERT ON learning_retrospectives BEGIN SELECT RAISE(ABORT, 'simulated storage failure'); END");
    } finally { db.close(); }
    const failed = capture(terminal());
    expect(failed.code).toBe("RETROSPECTIVE_UNAVAILABLE");
    expect(report().summary.runs).toBe(0);
    const recovered = openLearningDb(root);
    try { recovered.exec("DROP TRIGGER simulate_crash"); } finally { recovered.close(); }
    expect(runRetrospective(["--input", failed.retryFile], { repoRoot: root }).result.ok).toBe(true);
    expect(report().summary.runs).toBe(1);
  });

  it("distinguishes measured zero from unknown metrics and rejects partial/corrupted retry files", () => {
    const result = capture(terminal("failed", { durationMs: 0, costUsd: 0 }));
    expect(result.report.summary).toMatchObject({ averageDurationMs: 0, averageCostUsd: 0 });
    writeFileSync(result.retryFile, "{partial");
    expect(capture(terminal("failed", { durationMs: 0, costUsd: 0 })).code).toBe("RETROSPECTIVE_NOT_DURABLE");
    expect(runRetrospective(["--input", result.retryFile], { repoRoot: root }).code).toBe(2);
    expect(report().summary.runs).toBe(1);
  });

  it("refuses cross-repository retries even with a shared SQLite store", () => {
    const saved = capture(terminal());
    setActiveConfig(normalizeConfig({ repo: "example/other", stateDir: ".local/auto" }, { repoRoot: root }));
    expect(runRetrospective(["--input", saved.retryFile], { repoRoot: root }).code).toBe(2);
    expect(report().summary.runs).toBe(0);
  });

  it.each([
    { transcript: "private" }, { schemaVersion: 2 }, { phase: "terminal", outcome: "pending" },
    { phase: "handoff", outcome: "merged" }, { outcome: "paused" }, { runId: "../escape" },
    { phase: "terminal", outcome: "blocked", evidence: [] }, { findings: undefined },
    { notes: [{ subject: "lesson", key: "invented", kind: "fact", evidenceDigest: null }] },
    { notes: [{ subject: "lesson", key: "bad", kind: "fact", evidenceDigest: "c".repeat(64) }] },
    { evidence: [{ kind: "log", digest: evidence }] }, { evidence: [null] },
    { nextAction: { kind: "merge", component: "tool" } }, { nextAction: { kind: "investigate", component: null } },
    { findings: [{ category: "review", key: "x", severity: "P2", disposition: "confirmed", evidenceDigest: "missing" }] },
    { durationMs: -1 }, { costUsd: Infinity }, { pr: "42" },
  ])("rejects malformed, unsupported or evidence-free facts (%#)", (changes) => {
    expect(validateRetrospective(packet(changes)).ok).toBe(false);
  });

  it("exposes capture through the existing auto surface without opening/acquiring a lease", () => {
    const file = join(root, "input.json");
    writeFileSync(file, JSON.stringify(packet()));
    expect(runCommand(["retrospective", "--input", file], { repoRoot: root }).result.code).toBe("RETROSPECTIVE_PENDING");
    expect(() => statSync(join(root, ".local/auto/state.db"))).toThrow();
    expect(runRetrospective(["--input", file, "--force", "yes"], { repoRoot: root }).code).toBe(2);
    writeFileSync(file, "x".repeat(65_537));
    expect(runRetrospective(["--input", file], { repoRoot: root }).code).toBe(2);
  });

  it("keeps maximum-size receipts within adapter output bounds while preserving full durable evidence", () => {
    const findings = Array.from({ length: 100 }, (_, i) => ({ category: "review", key: `finding-${i}-` + "x".repeat(80), severity: "P2", disposition: "confirmed", evidenceDigest: evidence }));
    const notes = Array.from({ length: 32 }, (_, i) => ({ subject: "lesson", key: `lesson-${i}-` + "x".repeat(80), kind: "fact", evidenceDigest: evidence }));
    const result = capture(terminal("failed", { findings, notes }));
    expect(result.ok).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(16_000);
    expect(result.retrospective.omitted).toMatchObject({ findings: 92, notes: 24 });
    const full = JSON.parse(readFileSync(result.retryFile, "utf8"));
    expect(full.packet.findings).toHaveLength(100);
    expect(full.packet.notes).toHaveLength(32);
  });

  it("routes real CLI and Claude MCP calls to the same capture without changing lease state", () => {
    execFileSync("git", ["init", "-q", root]);
    writeFileSync(join(root, "orca.config.json"), JSON.stringify({ repo: "example/project" }));
    const input = join(root, "input.json");
    writeFileSync(input, JSON.stringify(terminal()));
    const cli = fileURLToPath(new URL("../bin/orca-orchestrator.mjs", import.meta.url));
    const output = execFileSync(process.execPath, [cli, "auto", "retrospective", "--input", input], { cwd: root, encoding: "utf8" });
    expect(JSON.parse(output).code).toBe("RETROSPECTIVE_RECORDED");
    const mcp = fileURLToPath(new URL("../bin/orca-orchestrator-mcp.mjs", import.meta.url));
    const response = execFileSync(process.execPath, [mcp], { cwd: root, encoding: "utf8",
      env: { ...process.env, ORCA_REPO_ROOT: root }, input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "orca_guard", arguments: { group: "auto", command: "retrospective", args: ["--input", input] } } }) + "\n" });
    const rpc = JSON.parse(response);
    expect(rpc.result.isError).toBe(false);
    expect(rpc.result.content[0].text).toContain('"code":"RETROSPECTIVE_RECORDED"');
    expect(report().summary.runs).toBe(1);
    expect(() => statSync(join(root, ".local/auto/state.db"))).toThrow();
  });

  it("requires both skills to use one automatic contract before teardown with per-issue reporting", () => {
    for (const skill of ["orca-fleet"]) {
      const text = readFileSync(new URL(`../skills/${skill}/SKILL.md`, import.meta.url), "utf8");
      expect(text).toContain("references/learning-retrospective.md");
      expect(text).toContain("GUARD auto retrospective --input FILE");
      expect(text).toContain("Never ask the operator to run learning commands");
      expect(text).toContain("A resumable pause is not terminal");
      expect(text).toContain("before cleanup or review-chat deletion");
      expect(text).toContain("durable retry reference");
    }
    for (const adapter of ["../extensions/orca.ts", "../bin/orca-orchestrator-mcp.mjs"]) {
      expect(readFileSync(new URL(adapter, import.meta.url), "utf8")).toContain('"retrospective"');
    }
    const contract = readFileSync(new URL("../skills/orca-fleet/references/learning-retrospective.md", import.meta.url), "utf8");
    for (const term of ["coordinator-attested", "CANDIDATE_ONLY", "INSUFFICIENT_EVIDENCE", "resumable pause", "does **not**", "#16", "no actionable lesson"])
      expect(contract).toContain(term);
  });
});
