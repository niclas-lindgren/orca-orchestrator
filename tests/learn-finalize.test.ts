import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { normalizeConfig, setActiveConfig } from "../src/config.mjs";
import { claimIssue, adoptRun, openState } from "../src/auto/state.mjs";
import { learningReport, openLearningDb } from "../src/learn/cli.mjs";
import { finalizeRuns } from "../src/learn/finalize.mjs";
import { captureRetrospective, runRetrospective } from "../src/learn/retrospective.mjs";
import { captureCommand } from "../src/learn/telemetry.mjs";
import { telemetryReport } from "../src/learn/telemetry.mjs";
import { main, parseArgs } from "../src/orca/cli.mjs";
import { tick } from "../src/orca/dispatcher.mjs";

const repo = "example/finalize";
const HEAD = "a".repeat(40);
const MERGE = "b".repeat(40);
const T0 = 1_000_000;

describe("automatic outcome capture", () => {
  let root: string; let state: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "orca-fin-"));
    state = join(root, ".state");
    setActiveConfig(normalizeConfig({ repo, stateDir: ".state" }, { repoRoot: root }));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const register = (runId: string, issue: number) => captureCommand({ repoRoot: root, group: "auto", args: ["claim", "--issue", String(issue), "--owner", "o", "--run", runId], code: 0, result: { ok: true }, durationMs: 1 });
  const gh = (opts: { merged?: unknown; ghDown?: boolean } = {}) => ((c: string, a: string[]) => {
    if (c !== "gh") return { status: 1, stdout: "", stderr: "n/a" };
    if (opts.ghDown) return { status: 1, stdout: "", stderr: "offline" };
    if (a[0] === "pr") return { status: 0, stdout: JSON.stringify(opts.merged ?? []), stderr: "" };
    if (a[0] === "api") return { status: 0, stdout: JSON.stringify({ number: 5, merged: true, state: "closed", head: { sha: HEAD }, base: { ref: "main", repo: { full_name: repo } }, merge_commit_sha: MERGE }), stderr: "" };
    return { status: 1, stdout: "", stderr: "" };
  }) as never;
  const stateDb = () => { const db = openState(join(state, "state.db")); return db; };
  const run = (db: ReturnType<typeof openState>, exec: never, issue?: number) =>
    finalizeRuns({ repoRoot: root, stateDb: db, issue, exec, capture: (input: unknown, o: object) => captureRetrospective(input, { ...o, exec }) });
  const observations = () => { const l = openLearningDb(root); try { return l.prepare("SELECT run_id, outcome, head_sha FROM observations ORDER BY run_id").all(); } finally { l.close(); } };

  it("registers a claim automatically, without captureCommands, and never registers unidentified or adopted runs", () => {
    expect(register("r1", 1)).toMatchObject({ enabled: true, recorded: true });
    expect(captureCommand({ repoRoot: root, group: "auto", args: ["claim"], code: 0, result: { ok: true }, durationMs: 1 })).toEqual({ enabled: false });
    expect(captureCommand({ repoRoot: root, group: "auto", args: ["adopt", "--issue", "1", "--run", "r2"], code: 0, result: { ok: true }, durationMs: 1 })).toEqual({ enabled: false });
    expect(captureCommand({ repoRoot: root, group: "auto", args: ["claim", "--issue", "2", "--run", "r9"], code: 1, result: { ok: false }, durationMs: 1 })).toEqual({ enabled: false });
    const l = openLearningDb(root);
    try {
      expect(l.prepare("SELECT run_id FROM learning_runs").all()).toEqual([{ run_id: "r1" }]);
      expect(l.prepare("SELECT COUNT(*) AS n FROM command_events").get()).toEqual({ n: 0 });
    } finally { l.close(); }
  });

  it("finalizes a verified merge exactly once and is idempotent across restarts", () => {
    const db = stateDb();
    claimIssue(db, { issue: 5, owner: "o", runId: "r1", now: T0 }); register("r1", 5);
    const exec = gh({ merged: [{ number: 5, headRefOid: HEAD }] });
    const first = run(db, exec);
    expect(first).toMatchObject({ ok: true, authorizes: false, coverage: { registered: 1, observed: 1, finalizedNow: 1 }, runs: [{ status: "FINALIZED", outcome: "merged", verification: "github" }] });
    expect(observations()).toEqual([{ run_id: "r1", outcome: "merged", head_sha: HEAD }]);
    expect(run(db, exec)).toMatchObject({ coverage: { observed: 1, finalizedNow: 0 }, runs: [{ status: "ALREADY_OBSERVED" }] });
    expect(observations()).toHaveLength(1);
  });

  it.each(["merged", "failed"])("appends recovered retrospective evidence after automatic %s finalization", (outcome) => {
    const db = stateDb();
    claimIssue(db, { issue: 5, owner: "o", runId: "r1", now: T0 }); register("r1", 5);
    if (outcome === "failed") db.prepare("UPDATE runs SET state='FAILED' WHERE issue=5").run();
    const exec = gh({ merged: outcome === "merged" ? [{ number: 5, headRefOid: HEAD }] : [] });
    const evidenceDigest = "d".repeat(64);
    const finding = { category: "review", key: "recovered", severity: "P2", disposition: "confirmed", evidenceDigest };
    const handoff = { schemaVersion: 1, runId: "r1", issue: 5, headSha: HEAD, phase: "handoff", outcome: "pending", pr: 5,
      evidence: [{ kind: "review", digest: evidenceDigest }], findings: [finding, { ...finding, key: "handoff-only" }],
      notes: [], nextAction: { kind: "none", component: null } };
    expect(captureRetrospective(handoff, { repoRoot: root }).ok).toBe(true);
    const automatic = run(db, exec).runs[0];
    expect(automatic).toMatchObject({ status: "FINALIZED", outcome });
    const learning = openLearningDb(root);
    try {
      const snapshot = () => learning.prepare("SELECT * FROM observations").all();
      const original = snapshot();
      const outcomePacket = readFileSync(automatic.retryFile, "utf8");
      expect(learningReport(learning, repo).recurringFindings).toEqual([]);
      const terminal = { ...handoff, phase: "terminal", outcome, findings: [finding], costUsd: 0 };
      const interrupted = captureRetrospective(terminal, { repoRoot: root, exec, openDb: () => { throw new Error("interrupted"); } });
      expect(interrupted.code).toBe("RETROSPECTIVE_UNAVAILABLE");
      const retry = (file: string) => runRetrospective(["--input", file], { repoRoot: root, exec }).result;
      learning.exec(`CREATE TRIGGER simulate_supplement_failure BEFORE INSERT ON learning_retrospectives
        WHEN NEW.phase = 'terminal-evidence' BEGIN SELECT RAISE(ABORT, 'simulated storage failure'); END`);
      expect(retry(interrupted.retryFile)).toMatchObject({ ok: false, code: "RETROSPECTIVE_UNAVAILABLE", retainEvidence: true });
      expect(snapshot()).toEqual(original);
      expect(learningReport(learning, repo).recurringFindings).toEqual([]);
      learning.exec("DROP TRIGGER simulate_supplement_failure");
      expect(retry(interrupted.retryFile)).toMatchObject({ ok: true, retrospective: { findings: [finding], costUsd: 0 } });
      expect(retry(interrupted.retryFile).ok).toBe(true);
      expect(retry(automatic.retryFile).ok).toBe(true);
      expect(readFileSync(automatic.retryFile, "utf8")).toBe(outcomePacket);
      expect(snapshot()).toEqual(original);
      expect(run(db, exec)).toMatchObject({ coverage: { registered: 1, observed: 1, finalizedNow: 0 } });
      expect(learningReport(learning, repo)).toMatchObject({ summary: { runs: 1, [outcome]: 1 },
        recurringFindings: [{ key: "recovered", occurrences: 1, affectedIssues: 1, highestSeverity: "P2" }] });
      expect(learning.prepare("SELECT disposition FROM findings").all()).toEqual([{ disposition: "confirmed" }]);
      const metadata = learning.prepare("SELECT phase,payload FROM learning_retrospectives WHERE phase <> 'handoff' ORDER BY phase").all();
      expect(metadata).toEqual([
        { phase: "terminal", payload: JSON.stringify(JSON.parse(outcomePacket).packet) },
        { phase: "terminal-evidence", payload: JSON.stringify(JSON.parse(readFileSync(interrupted.retryFile, "utf8")).packet) },
      ]);
      for (const change of [{ issue: 6 }, { outcome: "blocked" }, { findings: [{ ...finding, severity: "P1" }] }]) {
        expect(captureRetrospective({ ...terminal, ...change }, { repoRoot: root, exec }).code).toBe("RETROSPECTIVE_CONFLICT");
      }
      if (outcome === "merged") {
        const wrongPrExec = (() => ({ status: 0, stdout: JSON.stringify({ number: 6, merged: true, state: "closed",
          head: { sha: HEAD }, base: { ref: "main", repo: { full_name: repo } }, merge_commit_sha: MERGE }) })) as never;
        expect(captureRetrospective({ ...terminal, pr: 6 }, { repoRoot: root, exec: wrongPrExec }).code).toBe("RETROSPECTIVE_CONFLICT");
      }
    } finally { learning.close(); db.close(); }
  });

  it("keeps the registered identity across adoption (no double count) and finalizes it", () => {
    const db = stateDb();
    claimIssue(db, { issue: 5, owner: "o", runId: "r1", now: T0 }); register("r1", 5);
    adoptRun(db, { issue: 5, owner: "p", runId: "r2", fromRunId: "r1", now: T0 + 40 * 60_000 });
    const out = run(db, gh({ merged: [{ number: 5, headRefOid: HEAD }] }));
    expect(out.coverage.registered).toBe(1);
    expect(out.runs[0]).toMatchObject({ runId: "r1", status: "FINALIZED" });
  });

  it("records a guard-FAILED run as failed, and never a resumable or unfinished one", () => {
    const db = stateDb();
    claimIssue(db, { issue: 6, owner: "o", runId: "r6", now: T0 }); register("r6", 6);
    expect(run(db, gh())).toMatchObject({ runs: [{ status: "PENDING" }], coverage: { pending: 1, observed: 0 } });
    for (const s of ["PARKED", "EXPIRED", "NEEDS_DECISION", "COMPLETE"]) {
      db.prepare("UPDATE runs SET state = ? WHERE issue = 6").run(s);
      expect(run(db, gh()).runs[0].status).toBe("PENDING");
    }
    db.prepare("UPDATE runs SET state = 'FAILED' WHERE issue = 6").run();
    expect(run(db, gh())).toMatchObject({ runs: [{ status: "FINALIZED", outcome: "failed", verification: "coordinator-attested" }] });
    expect(observations()).toEqual([{ run_id: "r6", outcome: "failed", head_sha: null }]);
  });

  it("does not fabricate on unreadable or ambiguous sources, uncorrelated or superseded runs", () => {
    const db = stateDb();
    claimIssue(db, { issue: 5, owner: "o", runId: "r1", now: T0 }); register("r1", 5);
    expect(run(db, gh({ ghDown: true }))).toMatchObject({ ok: false, captureComplete: false, retainEvidence: true, runs: [{ status: "SOURCE_UNREADABLE" }] });
    expect(run(db, gh({ merged: [{ number: 5, headRefOid: HEAD }, { number: 6, headRefOid: HEAD }] })).runs[0].status).toBe("AMBIGUOUS");
    register("r-new", 5);
    const out = run(db, gh({ merged: [{ number: 5, headRefOid: HEAD }] }));
    expect(out.runs.map((r: { runId: string; status: string }) => [r.runId, r.status])).toEqual([["r1", "SUPERSEDED_UNOBSERVED"], ["r-new", "UNCORRELATED"]]);
    expect(observations()).toEqual([]);
  });

  it("reports incomplete capture honestly when GitHub disagrees, without recording", () => {
    const db = stateDb();
    claimIssue(db, { issue: 5, owner: "o", runId: "r1", now: T0 }); register("r1", 5);
    const exec = ((c: string, a: string[]) => a[0] === "api" ? { status: 0, stdout: JSON.stringify({ number: 5, merged: false }), stderr: "" } : (gh({ merged: [{ number: 5, headRefOid: HEAD }] }) as never as Function)(c, a)) as never;
    expect(run(db, exec)).toMatchObject({ ok: false, runs: [{ status: "CAPTURE_INCOMPLETE", code: "OUTCOME_UNVERIFIED" }] });
    expect(observations()).toEqual([]);
  });

  it("reports unavailable learning storage as incomplete instead of throwing", () => {
    const out = finalizeRuns({ repoRoot: root, stateDb: stateDb(), exec: gh(), openLearning: () => { throw new Error("disk"); } });
    expect(out).toMatchObject({ ok: false, code: "LEARNING_UNAVAILABLE", retainEvidence: true });
  });

  it("coverage report counts the finalized run against its registration", () => {
    const db = stateDb();
    claimIssue(db, { issue: 5, owner: "o", runId: "r1", now: T0 }); register("r1", 5);
    claimIssue(db, { issue: 6, owner: "o", runId: "r6", now: T0 }); register("r6", 6);
    run(db, gh({ merged: [{ number: 5, headRefOid: HEAD }] }), 5);
    const l = openLearningDb(root);
    try { expect(telemetryReport(l, repo).coverage).toMatchObject({ registeredRuns: 2, withTerminalObservation: 1, withoutTerminalObservation: 1 }); } finally { l.close(); }
  });

  it("captures before teardown via the cleanup command and parses finalize-learning", () => {
    expect(parseArgs(["finalize-learning"])).toEqual({ command: "finalize-learning" });
    expect(parseArgs(["finalize-learning", "--issue", "5"])).toEqual({ command: "finalize-learning", issue: 5 });
    expect(parseArgs(["finalize-learning", "--issue", "x"])).toHaveProperty("error");
    const db = stateDb();
    claimIssue(db, { issue: 5, owner: "o", runId: "r1", now: T0 }); register("r1", 5);
    db.close();
    const order: string[] = [];
    const exec = ((c: string, a: string[], cwd: string) => {
      if (c === "gh" && a[0] === "pr") { order.push("gh-pr-list"); return { status: 0, stdout: JSON.stringify([{ number: 5, headRefOid: HEAD }]), stderr: "" }; }
      if (c === "gh" && a[0] === "api") { order.push("capture-verify"); return gh({ merged: [] })(c, a, cwd); }
      if (c === "git" && a[0] === "worktree") { order.push("cleanup-discover"); return { status: 0, stdout: "", stderr: "" }; }
      return { status: 1, stdout: "", stderr: "" };
    }) as never;
    const receipt = main(["cleanup", "--issue", "5"], { repoRoot: root, exec });
    expect(receipt.result).toMatchObject({ ok: true, learning: { ok: true, coverage: { finalizedNow: 1 } } });
    expect(order.indexOf("capture-verify")).toBeLessThan(order.indexOf("cleanup-discover"));
    expect(observations()).toHaveLength(1);
  });

  it("finalizes from the dispatcher wake without any coordinator call, and a failure never blocks the tick", () => {
    const db = stateDb();
    claimIssue(db, { issue: 5, owner: "o", runId: "r1", now: T0 }); register("r1", 5);
    db.close();
    writeFileSync(join(state, "dispatcher.json"), JSON.stringify({ enabled: true, window: { startHour: 0, endHour: 24 } }));
    const calls: string[] = [];
    const exec = ((c: string, a: string[]) => {
      if (c === "orca") return { status: 0, stdout: JSON.stringify({ result: { workers: [] } }), stderr: "" };
      if (c === "gh") return { status: 0, stdout: "[]", stderr: "" };
      return { status: 0, stdout: JSON.stringify({ ok: true, runs: [] }), stderr: "" };
    }) as never;
    const ok = tick({ repoRoot: root, stateDir: state, exec, now: () => T0, finalize: (o: object) => { calls.push("finalize"); return { ok: true, ...o }; } } as never);
    expect(calls).toEqual(["finalize"]);
    expect(ok.outcome).not.toBe("CONFIG_INVALID");
    const bad = tick({ repoRoot: root, stateDir: state, exec, now: () => T0, finalize: () => { throw new Error("boom"); } } as never);
    expect(bad.errors).toContain("learning finalize unavailable");
    expect(bad.outcome).not.toBe("RECONCILE_UNRELIABLE");
  });
});
