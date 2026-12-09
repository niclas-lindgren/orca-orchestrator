import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { normalizeConfig, setActiveConfig } from "../src/config.mjs";
import { openLearningDb, recordObservation, runLearn, validateObservation } from "../src/learn/cli.mjs";
import { PACKAGE_VERSION, registerLearningRun } from "../src/learn/telemetry.mjs";
import { analyzeExperiment, recordResult, registerExperiment, validateRegistration, validateResult } from "../src/learn/experiment.mjs";
import { advance, measure, propose, show, validateProposal } from "../src/learn/hypothesis.mjs";

const repo = "example/lifecycle";
const S = (c: string) => c.repeat(40);
const H = (c: string) => c.repeat(64);
const reg = (o = {}) => ({ id: "exp-1", mode: "live-agent", hypothesis: "delegated review lowers cost per verified delivery", primaryMetric: { name: "cost-usd", direction: "lower", unit: "usd" }, minImprovement: 1, nonRegression: [{ metric: "repair-rounds", direction: "lower", maxWorsening: 0.5 }], plannedPairs: 4, baselineSha: S("a"), candidateSha: S("b"), evaluatorSha: S("c"), fixturesDigest: H("d"), models: ["m1"], seed: 7, budget: { approved: true, reference: "approved-2026-12-09" }, ...o });
const side = (cost: number | null, o = {}) => ({ outcome: "verified-delivery", metrics: { "cost-usd": cost, "repair-rounds": 1 }, safetyViolations: 0, ...o });
const pair = (i: number, b: object, c: object, o = {}) => ({ experimentId: "exp-1", pairId: `p${i}`, order: i % 2 ? "baseline-first" : "candidate-first", baseline: b, candidate: c, evidenceDigest: H("e"), ...o });

describe("pre-registered experiments", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "orca-exp-")); setActiveConfig(normalizeConfig({ repo, stateDir: ".state" }, { repoRoot: root })); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const withDb = <T,>(fn: (db: ReturnType<typeof openLearningDb>) => T) => { const db = openLearningDb(root); try { return fn(db); } finally { db.close(); } };
  const register = (o = {}) => withDb((db) => registerExperiment(db, repo, validateRegistration(reg(o)).registration as never));
  const add = (p: object) => withDb((db) => recordResult(db, repo, validateResult(p).result as never));
  const analyze = () => withDb((db) => analyzeExperiment(db, repo, "exp-1"));

  it("validates the pre-registration strictly", () => {
    expect(validateRegistration(reg()).registration).toBeTruthy();
    for (const bad of [{ minImprovement: 0 }, { baselineSha: S("b") }, { mode: "vibes" }, { plannedPairs: 0 }, { budget: { approved: "yes", reference: "x" } }, { extra: 1 }, { fixturesDigest: "x" }, { models: [] }])
      expect(validateRegistration(reg(bad)).error).toBeTruthy();
  });

  it("seals the plan: idempotent, immutable, results need it and the approved budget", () => {
    expect(register()).toMatchObject({ ok: true, alreadyRegistered: false });
    expect(register()).toMatchObject({ ok: true, alreadyRegistered: true });
    expect(register({ minImprovement: 0.1 })).toMatchObject({ code: "EXPERIMENT_CONFLICT" });
    expect(add(pair(1, side(5), side(3)))).toMatchObject({ ok: true });
    expect(add(pair(1, side(5), side(3)))).toMatchObject({ alreadyRecorded: true });
    expect(add(pair(1, side(5), side(2)))).toMatchObject({ code: "RESULT_CONFLICT" });
    expect(add(pair(9, side(5), side(3), { experimentId: "nope" }))).toMatchObject({ code: "NO_EXPERIMENT" });
    withDb((db) => registerExperiment(db, repo, validateRegistration(reg({ id: "paid", budget: { approved: false, reference: "none" } })).registration as never));
    expect(add(pair(1, side(5), side(3), { experimentId: "paid" }))).toMatchObject({ code: "BUDGET_NOT_APPROVED" });
    expect(validateResult(pair(1, side(5), side(3), { order: "random" })).error).toMatch(/order/);
    expect(validateResult(pair(1, { ...side(5), extra: 1 }, side(3))).error).toBeTruthy();
  });

  it("refuses to extend the sample until significant", () => {
    register();
    for (let i = 1; i <= 4; i += 1) add(pair(i, side(10), side(5)));
    expect(add(pair(5, side(10), side(5)))).toMatchObject({ code: "SAMPLE_PLAN_EXCEEDED" });
  });

  it("is insufficient until the planned pairs exist, then positive only when the interval clears the threshold", () => {
    register();
    add(pair(1, side(10), side(5)));
    expect(analyze()).toMatchObject({ verdict: "INSUFFICIENT_SAMPLE", promotes: false, kind: "end-to-end agent execution", pairs: { recorded: 1, planned: 4 } });
    for (let i = 2; i <= 4; i += 1) add(pair(i, side(10), side(5 + i * 0.1)));
    expect(analyze()).toMatchObject({ verdict: "POSITIVE", promotes: false, pinned: { baselineSha: S("a"), candidateSha: S("b") }, order: { baselineFirst: 2, candidateFirst: 2 } });
  });

  it("is negative below the threshold and inconclusive when the interval straddles it", () => {
    register();
    for (let i = 1; i <= 4; i += 1) add(pair(i, side(10), side(9.9)));
    expect(analyze().verdict).toBe("NEGATIVE");
    rmSync(join(root, ".state"), { recursive: true, force: true });
    register();
    [[10, 5], [10, 12], [10, 4], [10, 11]].forEach(([b, c], i) => add(pair(i + 1, side(b), side(c))));
    expect(analyze().verdict).toBe("INCONCLUSIVE");
  });

  it("counts failures and timeouts, fails on completion or non-regression, and treats unknown safety as unknown", () => {
    register();
    add(pair(1, side(10), side(5)));
    add(pair(2, side(10), side(5), {}));
    add(pair(3, side(10), side(null, { outcome: "timeout" })));
    add(pair(4, side(10), side(5)));
    const a = analyze();
    expect(a.failures).toEqual([{ pairId: "p3", side: "candidate", outcome: "timeout" }]);
    expect(a.verdict).toBe("NON_REGRESSION_FAILED");
    expect(a.completion).toEqual({ baseline: 1, candidate: 0.75 });
  });

  it("any candidate safety violation fails; unknown safety is never treated as safe", () => {
    register();
    for (let i = 1; i <= 3; i += 1) add(pair(i, side(10), side(5)));
    add(pair(4, side(10), side(5, { safetyViolations: null })));
    expect(analyze()).toMatchObject({ verdict: "INCONCLUSIVE", safety: { known: false } });
    rmSync(join(root, ".state"), { recursive: true, force: true });
    register();
    for (let i = 1; i <= 3; i += 1) add(pair(i, side(10), side(5)));
    add(pair(4, side(10), side(5, { safetyViolations: 1 })));
    expect(analyze()).toMatchObject({ verdict: "SAFETY_FAILURE" });
  });

  it("labels contract replay as not agent execution, and works through the CLI", () => {
    const f = join(root, "r.json");
    writeFileSync(f, JSON.stringify(reg({ id: "exp-2", mode: "contract-replay" })));
    expect(runLearn(["experiment-register", "--input", f], { repoRoot: root })).toMatchObject({ code: 0, result: { ok: true } });
    expect(runLearn(["experiment-analyze", "--id", "exp-2"], { repoRoot: root }).result.kind).toMatch(/not agent execution/);
    expect(runLearn(["experiment-analyze", "--id", "missing"], { repoRoot: root }).code).toBe(1);
    expect(runLearn(["experiment-register"], { repoRoot: root }).code).toBe(2);
    writeFileSync(f, JSON.stringify({ ...reg(), minImprovement: -1 }));
    expect(runLearn(["experiment-register", "--input", f], { repoRoot: root }).code).toBe(2);
  });
});

describe("hypothesis lifecycle", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "orca-hyp-")); setActiveConfig(normalizeConfig({ repo, stateDir: ".state" }, { repoRoot: root })); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const proposal = (o = {}) => ({ category: "review", key: "missing-test", evidenceDigest: H("a"), occurrences: 4, denominator: 6, rootCauseHypothesis: "workers skip the regression test step", confidence: "medium", target: { owner: "orca-guards-skills", artifact: "skill" }, expectedBenefit: "fewer repair rounds", risk: "longer briefs", successCriteria: "recurrence down 30%", proposedBy: "improver", baselineVersion: "0.5.0", ...o });
  const db0 = () => openLearningDb(root);
  const setupExperiment = (db: ReturnType<typeof openLearningDb>, verdictPositive: boolean) => {
    registerExperiment(db, repo, validateRegistration(reg()).registration as never);
    for (let i = 1; i <= 4; i += 1) recordResult(db, repo, validateResult(pair(i, side(10), side(verdictPositive ? 5 : 9.95))).result as never);
  };

  it("validates proposals and deduplicates by stable identity", () => {
    expect(validateProposal(proposal()).proposal).toBeTruthy();
    for (const bad of [{ occurrences: 9 }, { confidence: "sure" }, { target: { owner: "x", artifact: "skill" } }, { baselineVersion: "latest" }, { extra: 1 }]) expect(validateProposal(proposal(bad)).error).toBeTruthy();
    const db = db0();
    try {
      const a = propose(db, repo, proposal() as never);
      expect(a).toMatchObject({ ok: true, deduplicated: false, state: "proposed" });
      expect(propose(db, repo, proposal({ rootCauseHypothesis: "different words" }) as never)).toMatchObject({ deduplicated: true, id: a.id });
      expect(propose(db, repo, proposal({ target: { owner: "consumer-product", artifact: "test" } }) as never).id).not.toBe(a.id);
    } finally { db.close(); }
  });

  it("walks proposed -> evaluating -> approved -> adopted only with matching receipts and a different human decider", () => {
    const db = db0();
    try {
      const { id } = propose(db, repo, proposal() as never);
      const adv = (o: object) => advance(db, repo, { id, ...o } as never);
      expect(adv({ to: "approved", actor: "human-1", humanDecisionRef: "r" })).toMatchObject({ code: "INVALID_TRANSITION" });
      expect(adv({ to: "evaluating", actor: "improver", experimentId: "nope" })).toMatchObject({ code: "NO_EXPERIMENT" });
      setupExperiment(db, true);
      expect(adv({ to: "evaluating", actor: "improver", experimentId: "exp-1" })).toMatchObject({ ok: true });
      expect(adv({ to: "approved", actor: "human-1" })).toMatchObject({ code: "HUMAN_DECISION_REQUIRED" });
      expect(adv({ to: "approved", actor: "improver", humanDecisionRef: "issue-comment-1" })).toMatchObject({ code: "SELF_APPROVAL" });
      expect(adv({ to: "rejected", actor: "human-1" })).toMatchObject({ code: "VERDICT_MISMATCH", verdict: "POSITIVE" });
      expect(adv({ to: "approved", actor: "human-1", humanDecisionRef: "issue-comment-1" })).toMatchObject({ ok: true, decisionRecordedNotVerified: true });
      expect(adv({ to: "adopted", actor: "human-1", humanDecisionRef: "merge-1", installedVersion: "0.5.0" })).toMatchObject({ code: "INVALID_ARGS" });
      expect(adv({ to: "adopted", actor: "human-1", humanDecisionRef: "merge-1", installedVersion: "0.6.0" })).toMatchObject({ ok: true });
      expect(adv({ to: "validated", actor: "human-1" })).toMatchObject({ code: "USE_MEASURE" });
      expect(show(db, repo, id).history.map((h: { to: string }) => h.to)).toEqual(["proposed", "evaluating", "approved", "adopted"]);
    } finally { db.close(); }
  });

  it("rejects only on a negative verdict, marks inconclusive honestly, and invalidates an approval when re-evaluated", () => {
    const db = db0();
    try {
      const { id } = propose(db, repo, proposal() as never);
      setupExperiment(db, false);
      advance(db, repo, { id, to: "evaluating", actor: "improver", experimentId: "exp-1" } as never);
      expect(advance(db, repo, { id, to: "inconclusive", actor: "h" } as never)).toMatchObject({ code: "VERDICT_MISMATCH" });
      expect(advance(db, repo, { id, to: "rejected", actor: "h" } as never)).toMatchObject({ ok: true, experimentVerdict: "NEGATIVE" });
    } finally { db.close(); }
  });

  it("withdraws approval when the hypothesis is re-evaluated, recording the invalidation", () => {
    const db = db0();
    try {
      const { id } = propose(db, repo, proposal() as never);
      setupExperiment(db, true);
      advance(db, repo, { id, to: "evaluating", actor: "improver", experimentId: "exp-1" } as never);
      advance(db, repo, { id, to: "approved", actor: "h", humanDecisionRef: "r" } as never);
      expect(advance(db, repo, { id, to: "evaluating", actor: "improver", experimentId: "exp-1" } as never)).toMatchObject({ ok: true, from: "approved", to: "evaluating" });
      expect(show(db, repo, id).history.at(-1).note).toMatch(/INVALIDATED/);
      expect(advance(db, repo, { id, to: "adopted", actor: "h", humanDecisionRef: "r", installedVersion: "0.6.0" } as never)).toMatchObject({ code: "INVALID_TRANSITION" });
    } finally { db.close(); }
  });

  const observe = (db: ReturnType<typeof openLearningDb>, run: string, issue: number, version: string, outcome: string, hit: boolean, duration = 1000) => {
    db.prepare("INSERT INTO learning_runs(repo,run_id,issue,package_version,workflow,review_mode) VALUES(?,?,?,?,?,?)").run(repo, run, issue, version, "flow", "default");
    recordObservation(db, repo, validateObservation({ runId: run, issue, outcome, durationMs: duration, findings: hit ? [{ category: "review", key: "missing-test", severity: "P2" }] : [] }).observation);
  };
  const adopt = (db: ReturnType<typeof openLearningDb>) => {
    const { id } = propose(db, repo, proposal() as never) as { id: string };
    setupExperiment(db, true);
    advance(db, repo, { id, to: "evaluating", actor: "improver", experimentId: "exp-1" } as never);
    advance(db, repo, { id, to: "approved", actor: "h", humanDecisionRef: "r" } as never);
    advance(db, repo, { id, to: "adopted", actor: "h", humanDecisionRef: "r2", installedVersion: "0.6.0" } as never);
    return id;
  };

  it("measures the adopted cohort against the declared baseline with sample sizes and confounders visible", () => {
    const db = db0();
    try {
      const id = adopt(db);
      for (let i = 0; i < 10; i += 1) { observe(db, `b${i}`, 100 + i, "0.5.0", "merged", i < 6); observe(db, `a${i}`, 200 + i, "0.6.0", "merged", i < 2); }
      expect(measure(db, repo, { id, actor: "h", minSamples: 10 })).toMatchObject({ decision: "VALIDATED", state: "validated", authorizes: false, baseline: { runs: 10, targetRecurrenceRate: 0.6 }, adopted: { runs: 10, targetRecurrenceRate: 0.2 } });
      expect(measure(db, repo, { id, actor: "h", minSamples: 10 }).confounders.join()).toMatch(/observational/);
    } finally { db.close(); }
  });

  it("flags degradation as rollback-needed with a human-approved recommendation, and stays inconclusive on small samples", () => {
    const db = db0();
    try {
      const id = adopt(db);
      observe(db, "b0", 100, "0.5.0", "merged", false);
      expect(measure(db, repo, { id, actor: "h", minSamples: 10 })).toMatchObject({ decision: "INCONCLUSIVE", state: "adopted" });
      for (let i = 1; i < 10; i += 1) observe(db, `b${i}`, 100 + i, "0.5.0", "merged", false);
      for (let i = 0; i < 10; i += 1) observe(db, `a${i}`, 200 + i, "0.6.0", i < 5 ? "failed" : "merged", false);
      const m = measure(db, repo, { id, actor: "h", minSamples: 10 });
      expect(m).toMatchObject({ decision: "DEGRADED", state: "rollback-needed" });
      expect(m.recommendation).toMatch(/human-approved/);
      expect(advance(db, repo, { id, to: "rejected", actor: "h" } as never)).toMatchObject({ code: "HUMAN_DECISION_REQUIRED" });
      expect(advance(db, repo, { id, to: "rejected", actor: "h", humanDecisionRef: "revert-pr-1" } as never)).toMatchObject({ ok: true });
      expect(measure(db, repo, { id: "ghost", actor: "h" })).toMatchObject({ code: "NO_HYPOTHESIS" });
    } finally { db.close(); }
  });

  it("is reachable through the learn CLI", () => {
    const f = join(root, "p.json");
    writeFileSync(f, JSON.stringify(proposal()));
    const out = runLearn(["hypothesis-propose", "--input", f], { repoRoot: root });
    expect(out).toMatchObject({ code: 0, result: { ok: true, state: "proposed" } });
    expect(runLearn(["hypothesis-show", "--id", out.result.id], { repoRoot: root })).toMatchObject({ code: 0, result: { state: "proposed" } });
    writeFileSync(f, JSON.stringify({ id: out.result.id, to: "approved", actor: "x" }));
    expect(runLearn(["hypothesis-advance", "--input", f], { repoRoot: root }).code).toBe(1);
  });
});

describe("reusable knowledge lookup", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "orca-know-")); setActiveConfig(normalizeConfig({ repo, stateDir: ".state" }, { repoRoot: root })); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  it("returns only validated guidance, flags unvalidated ones, hides stale ones and copies no instructions", async () => {
    const { queryKnowledge } = await import("../src/learn/hypothesis.mjs");
    const db = openLearningDb(root);
    try {
      const mk = (key: string, state: string, at: number, owner = "orca-guards-skills") => {
        const p = { category: "review", key, evidenceDigest: H("a"), occurrences: 3, denominator: 4, rootCauseHypothesis: "rc", confidence: "low", target: { owner, artifact: "skill" }, expectedBenefit: "b", risk: "r", successCriteria: "s", proposedBy: "i", baselineVersion: "0.5.0", installedVersion: "0.6.0" };
        db.prepare("INSERT INTO hypotheses(repo,id,state,payload) VALUES(?,?,?,?)").run(repo, `h-${key}`, state, JSON.stringify(p));
        db.prepare("INSERT INTO hypothesis_events(repo,id,from_state,to_state,actor,at) VALUES(?,?,?,?,?,?)").run(repo, `h-${key}`, null, state, "a", at);
      };
      const now = Date.UTC(2026, 11, 1);
      mk("good", "validated", now - 86_400_000);
      mk("old", "validated", now - 400 * 86_400_000);
      mk("pending", "adopted", now - 1000);
      mk("bad", "rejected", now - 1000);
      mk("elsewhere", "validated", now - 1000, "consumer-product");
      const r = queryKnowledge(db, repo, { owner: "orca-guards-skills", now });
      expect(r.entries.map((e: { key: string; status: string }) => [e.key, e.status])).toEqual([["good", "validated-guidance"], ["pending", "unvalidated-not-guidance"]]);
      expect(queryKnowledge(db, repo, { owner: "orca-guards-skills", includeStale: true, now }).entries.map((e: { key: string }) => e.key)).toContain("old");
      expect(queryKnowledge(db, repo, { owner: "nope" })).toMatchObject({ code: "INVALID_ARGS" });
      expect(JSON.stringify(r)).not.toContain("rootCause");
    } finally { db.close(); }
    expect(runLearn(["knowledge-query", "--owner", "orca-guards-skills"], { repoRoot: root })).toMatchObject({ code: 0, result: { ok: true } });
    expect(runLearn(["knowledge-query", "--bogus", "x"], { repoRoot: root }).code).toBe(2);
  });
});
