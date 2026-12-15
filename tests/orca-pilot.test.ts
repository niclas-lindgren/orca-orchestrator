import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { normalizeConfig, setActiveConfig } from "../src/config.mjs";
import { acquireResource } from "../src/auto/resources.mjs";
import { adoptRun, claimIssue, openState } from "../src/auto/state.mjs";
import { openLearningDb, recordObservation, validateObservation } from "../src/learn/cli.mjs";
import { PACKAGE_VERSION, registerLearningRun } from "../src/learn/telemetry.mjs";
import { admit } from "../src/orca/admission.mjs";
import { recordVerification, reviewAuthorize } from "../src/orca/delivery-ops.mjs";
import { gateFingerprint } from "../src/orca/verify-head.mjs";
import { control } from "../src/orca/fleet-control.mjs";
import { pilotReport } from "../src/orca/pilot-report.mjs";
import { main, parseArgs } from "../src/orca/cli.mjs";

const repo = "example/pilot";
describe("pilot report", () => {
  let root: string; let state: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "orca-pilot-")); state = join(root, ".state"); setActiveConfig(normalizeConfig({ repo, stateDir: ".state" }, { repoRoot: root })); mkdirSync(state, { recursive: true }); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const report = () => { const db = openState(join(state, "state.db")); try { return pilotReport({ repoRoot: root, stateDir: state, stateDb: db, now: 1 }); } finally { db.close(); } };
  const status = (r: { items: { id: string; status: string }[] }, id: string) => r.items.find((i) => i.id === id)?.status;

  it("reports everything missing on a fresh install without creating a learning database", () => {
    const r = report();
    expect(r).toMatchObject({ ok: true, authorizes: false, pilotSuccessClaimable: false, summary: { done: 0, total: 10 } });
    expect(r.items.every((i: { status: string }) => i.status === "missing")).toBe(true);
    expect(r.nextSteps).toHaveLength(10);
    expect(() => readFileSync(join(state, "learning.db"))).toThrow();
  });

  it("marks evidence done only when it really exists, and never claims the pilot below 20 runs / 95%", () => {
    const l = openLearningDb(root);
    try {
      for (let i = 1; i <= 19; i += 1) {
        registerLearningRun(l, repo, { runId: `r${i}`, issue: i, packageVersion: PACKAGE_VERSION, workflow: "flow", reviewMode: "default" });
        recordObservation(l, repo, validateObservation({ runId: `r${i}`, issue: i, outcome: "merged" }).observation);
      }
      registerLearningRun(l, repo, { runId: "r20", issue: 20, packageVersion: PACKAGE_VERSION, workflow: "flow", reviewMode: "default" });
    } finally { l.close(); }
    let r = report();
    expect(status(r, "run-registration")).toBe("done");
    expect(r).toMatchObject({ pilotSuccessClaimable: false });
    expect(r.items.find((i: { id: string }) => i.id === "terminal-coverage")).toMatchObject({ status: "partial", detail: expect.stringContaining("19 observed of 20") });
    const l2 = openLearningDb(root);
    try { recordObservation(l2, repo, validateObservation({ runId: "r20", issue: 20, outcome: "blocked" }).observation); } finally { l2.close(); }
    r = report();
    expect(status(r, "terminal-coverage")).toBe("done");
    expect(r.pilotSuccessClaimable).toBe(true);
  });

  it("20 observed of 25 registered is below the coverage bar", () => {
    const l = openLearningDb(root);
    try {
      for (let i = 1; i <= 25; i += 1) registerLearningRun(l, repo, { runId: `r${i}`, issue: i, packageVersion: PACKAGE_VERSION, workflow: "flow", reviewMode: "default" });
      for (let i = 1; i <= 20; i += 1) recordObservation(l, repo, validateObservation({ runId: `r${i}`, issue: i, outcome: "merged" }).observation);
    } finally { l.close(); }
    expect(status(report(), "terminal-coverage")).toBe("partial");
  });

  it("picks up admission, recovery, grants, receipts and fleet-control evidence from durable state", () => {
    const db = openState(join(state, "state.db"));
    try {
      const host = { ok: true, totalMb: 7168, availableMb: 4000, cpus: 4, load1: 0.2, loadPerCpu: 0.05, swapUsedFraction: 0 };
      admit({ stateDir: state, db, kind: "gate", host, now: 5 });
      admit({ stateDir: state, db, kind: "worker", host: { ok: false, error: "x" }, now: 6 }); // unmeasurable is not evidence
      claimIssue(db, { issue: 1, owner: "a", runId: "r1", now: 10 });
      adoptRun(db, { issue: 1, owner: "b", runId: "r2", fromRunId: "r1", now: 10 + 31 * 60_000 });
      acquireResource(db, { resource: "review-browser", issue: 1, owner: "b", runId: "r2", host: "h", operation: "x", now: 10 + 31 * 60_000 + 1 });
      recordVerification(db, { issue: 1, pr: 1, repo, head: "a".repeat(40), base: "b".repeat(40), gateHash: gateFingerprint({ command: "make", args: ["check"] }), owner: "b", runId: "r2" });
    } finally { db.close(); }
    control({ stateDir: state, action: "pause", expectRevision: 0, by: "op" });
    let r = report();
    expect(r.items.find((i: { id: string }) => i.id === "admission")).toMatchObject({ status: "done", detail: expect.stringContaining("1 measurement") });
    expect(status(r, "recovery")).toBe("partial");
    expect(status(r, "resource-custody")).toBe("done");
    expect(status(r, "delivery-receipts")).toBe("partial");
    expect(status(r, "fleet-control")).toBe("done");
    mkdirSync(join(state, "checkpoints"), { recursive: true }); writeFileSync(join(state, "checkpoints", "issue-1.json"), "{}");
    const db2 = openState(join(state, "state.db"));
    try { reviewAuthorize({ db: db2, issue: 1, owner: "b", runId: "r2", pr: 1, head: "a".repeat(40), verdict: "APPROVE", reviewerRef: "c", now: 10 + 31 * 60_000 + 2 }); } finally { db2.close(); }
    r = report();
    expect(status(r, "recovery")).toBe("done");
    expect(status(r, "delivery-receipts")).toBe("done");
  });

  it("is reachable through the CLI and names a how for every gap", () => {
    expect(parseArgs(["pilot-report"])).toEqual({ command: "pilot-report" });
    expect(parseArgs(["pilot-report", "--x", "1"])).toHaveProperty("error");
    const out = main(["pilot-report"], { repoRoot: root });
    expect(out.code).toBe(0);
    expect(out.result.nextSteps.every((s: { how: string }) => s.how.length > 10)).toBe(true);
    expect(out.result.items.find((i: { id: string }) => i.id === "experiment").how).toMatch(/approved budget/);
  });
});

describe("orca-pilot skill", () => {
  const skill = readFileSync(join(__dirname, "..", "skills", "orca-pilot", "SKILL.md"), "utf8");
  it("is discoverable and keeps the observe-only boundary", () => {
    expect(skill).toMatch(/^---\nname: orca-pilot\ndescription: .+\n---/);
    expect(skill).toContain("GUARD orca pilot-report");
    expect(skill).toMatch(/never delivers issues itself, merges, spends money/);
    expect(skill).toMatch(/Never create synthetic runs/);
    expect(skill).toMatch(/Never register an experiment with `budget\.approved: true` on your own/);
    expect(skill).toMatch(/pilotSuccessClaimable/);
  });
});

import { finalizeRuns, registerExistingRuns } from "../src/learn/finalize.mjs";
import { captureRetrospective } from "../src/learn/retrospective.mjs";

describe("backfilling runs claimed before automatic registration", () => {
  let root: string; let state: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "orca-backfill-")); state = join(root, ".state"); setActiveConfig(normalizeConfig({ repo, stateDir: ".state" }, { repoRoot: root })); mkdirSync(state, { recursive: true }); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const HEAD = "a".repeat(40);

  it("explains the gap, backfills with an unknown version, is idempotent, and lets verified merges finalize", () => {
    const db = openState(join(state, "state.db"));
    try {
      claimIssue(db, { issue: 1328, owner: "o", runId: "run-1328", now: 1 });
      claimIssue(db, { issue: 7, owner: "o", runId: "run 7 bad id", now: 1 });
      const before = pilotReport({ repoRoot: root, stateDir: state, stateDb: db });
      expect(before.items.find((i: { id: string }) => i.id === "run-registration")).toMatchObject({ status: "missing", detail: expect.stringContaining("2 guard run(s) in the lease store, 2 not registered") });
      expect(before.nextSteps.find((s: { id: string }) => s.id === "run-registration").how).toMatch(/register-existing-runs/);
      const added = registerExistingRuns({ repoRoot: root, stateDb: db });
      expect(added).toMatchObject({ ok: true, authorizes: false, added: [{ issue: 1328, runId: "run-1328" }], skipped: [{ issue: 7 }] });
      expect(registerExistingRuns({ repoRoot: root, stateDb: db })).toMatchObject({ ok: true, added: [], alreadyRegistered: 1 });
      const l = openLearningDb(root);
      try { expect(l.prepare("SELECT package_version, workflow FROM learning_runs").all()).toEqual([{ package_version: "unknown", workflow: "unknown" }]); } finally { l.close(); }
      expect(pilotReport({ repoRoot: root, stateDir: state, stateDb: db }).items.find((i: { id: string }) => i.id === "run-registration")).toMatchObject({ status: "partial" });
      const exec = ((c: string, a: string[]) => {
        if (a[0] === "pr") return { status: 0, stdout: JSON.stringify([{ number: 5, headRefOid: HEAD }]), stderr: "" };
        return { status: 0, stdout: JSON.stringify({ number: 5, merged: true, state: "closed", head: { sha: HEAD }, base: { ref: "main", repo: { full_name: repo } }, merge_commit_sha: "b".repeat(40) }), stderr: "" };
      }) as never;
      const out = finalizeRuns({ repoRoot: root, stateDb: db, exec, capture: (i: unknown, o: object) => captureRetrospective(i, { ...o, exec }) });
      expect(out.runs).toMatchObject([{ runId: "run-1328", status: "FINALIZED", outcome: "merged" }]);
    } finally { db.close(); }
  });
});

describe("backfill with a run id shared by several issues", () => {
  let root: string; let state: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "orca-shared-")); state = join(root, ".state"); setActiveConfig(normalizeConfig({ repo, stateDir: ".state" }, { repoRoot: root })); mkdirSync(state, { recursive: true }); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("skips shared ids instead of failing the whole backfill, still registers unique ones, and names real failures", () => {
    const db = openState(join(state, "state.db"));
    try {
      claimIssue(db, { issue: 1, owner: "o", runId: "fleet-run", now: 1 });
      claimIssue(db, { issue: 2, owner: "o", runId: "fleet-run", now: 1 });
      claimIssue(db, { issue: 3, owner: "o", runId: "unique-3", now: 1 });
      const r = registerExistingRuns({ repoRoot: root, stateDb: db });
      expect(r).toMatchObject({ ok: true, added: [{ issue: 3, runId: "unique-3" }] });
      expect(r.skipped.map((s: { issue: number }) => s.issue)).toEqual([1, 2]);
      expect(r.skipped[0].reason).toMatch(/shared by several issues/);
      expect(pilotReport({ repoRoot: root, stateDir: state, stateDb: db }).items.find((i: { id: string }) => i.id === "run-registration")).toMatchObject({ status: "done", detail: expect.stringContaining("2 with a run id shared by several issues") });
      const failing = registerExistingRuns({ repoRoot: root, stateDb: { prepare: () => { throw new Error("no such table: runs"); } } as never });
      expect(failing).toMatchObject({ ok: false, code: "REGISTER_FAILED", reason: "no such table: runs" });
    } finally { db.close(); }
  });

  it("leaves nothing half-registered when a later insert fails", () => {
    const db = openState(join(state, "state.db"));
    try {
      claimIssue(db, { issue: 1, owner: "o", runId: "ok-1", now: 1 });
      claimIssue(db, { issue: 2, owner: "o", runId: "ok-2", now: 1 });
      const real = openLearningDb(root);
      let n = 0;
      const flaky = () => ({ prepare: (sql: string) => { const st = real.prepare(sql); return sql.startsWith("INSERT") ? { run: (...a: unknown[]) => { if (++n === 2) throw new Error("disk full"); return st.run(...a); } } : st; }, exec: (s: string) => real.exec(s), close: () => real.close() });
      expect(registerExistingRuns({ repoRoot: root, stateDb: db, openLearning: flaky as never })).toMatchObject({ ok: false, reason: "disk full" });
      const check = openLearningDb(root);
      try { expect(check.prepare("SELECT COUNT(*) AS n FROM learning_runs").get()).toEqual({ n: 0 }); } finally { check.close(); }
    } finally { db.close(); }
  });
});
