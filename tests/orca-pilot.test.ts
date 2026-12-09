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
      recordVerification(db, { issue: 1, pr: 1, head: "a".repeat(40), owner: "b", runId: "r2" });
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
