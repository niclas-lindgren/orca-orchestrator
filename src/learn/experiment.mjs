// Pre-registered baseline/candidate experiments: registry and deterministic analysis only.
// This module never runs an agent, spends money or promotes anything. It seals the plan
// before results exist, accepts per-pair results bound to that sealed plan, and reports
// the comparison with every failure and unknown visible. A POSITIVE verdict means the
// pre-registered threshold was met on the recorded pairs, never that a change is approved.
import { createHash } from "node:crypto";

const KEY = /^[a-z0-9][a-z0-9._:/-]{0,63}$/;
const SHA = /^[0-9a-f]{40}$/;
const HASH = /^[0-9a-f]{64}$/;
export const OUTCOMES = ["verified-delivery", "failed", "timeout", "invalid"];
const DIRS = ["lower", "higher"];
const MODES = ["live-agent", "contract-replay"];
const text = (v, n) => typeof v === "string" && v.length > 0 && v.length <= n;
const digest = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const exact = (value, allowed) => value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every((k) => allowed.includes(k));

export function validateRegistration(v) {
  const top = ["id", "mode", "hypothesis", "primaryMetric", "minImprovement", "nonRegression", "plannedPairs", "baselineSha", "candidateSha", "evaluatorSha", "fixturesDigest", "models", "seed", "budget"];
  if (!exact(v, top)) return { error: "unknown or missing top-level fields" };
  if (typeof v.id !== "string" || !KEY.test(v.id)) return { error: "id must be a stable lowercase key" };
  if (!MODES.includes(v.mode)) return { error: `mode must be one of ${MODES.join(", ")}; contract replay is not agent execution` };
  if (!text(v.hypothesis, 500)) return { error: "a falsifiable hypothesis of at most 500 characters is required" };
  if (!exact(v.primaryMetric, ["name", "direction", "unit"]) || !KEY.test(v.primaryMetric.name ?? "") || !DIRS.includes(v.primaryMetric.direction) || !text(v.primaryMetric.unit, 32)) return { error: "primaryMetric needs name, direction lower|higher and unit" };
  if (typeof v.minImprovement !== "number" || !Number.isFinite(v.minImprovement) || v.minImprovement <= 0) return { error: "minImprovement must be a positive number in the metric's unit, fixed before execution" };
  if (!Array.isArray(v.nonRegression) || v.nonRegression.length > 10 || v.nonRegression.some((n) => !exact(n, ["metric", "direction", "maxWorsening"]) || !KEY.test(n.metric ?? "") || !DIRS.includes(n.direction) || typeof n.maxWorsening !== "number" || !(n.maxWorsening >= 0))) return { error: "nonRegression must list at most 10 {metric, direction, maxWorsening>=0}" };
  if (!Number.isSafeInteger(v.plannedPairs) || v.plannedPairs < 1 || v.plannedPairs > 500) return { error: "plannedPairs must be an integer from 1 to 500 (an exploratory start is 20)" };
  if (!SHA.test(v.baselineSha ?? "") || !SHA.test(v.candidateSha ?? "") || v.baselineSha === v.candidateSha || !SHA.test(v.evaluatorSha ?? "")) return { error: "baselineSha, candidateSha (distinct) and evaluatorSha must be full 40-character commits" };
  if (!HASH.test(v.fixturesDigest ?? "")) return { error: "fixturesDigest must be the sha256 of the pinned tasks and held-out scenarios" };
  if (!Array.isArray(v.models) || v.models.length < 1 || v.models.length > 8 || v.models.some((m) => typeof m !== "string" || !KEY.test(m))) return { error: "models must list the pinned model ids" };
  if (!Number.isSafeInteger(v.seed)) return { error: "seed must be an integer; order and bootstrap are deterministic from it" };
  if (!exact(v.budget, ["approved", "reference"]) || typeof v.budget.approved !== "boolean" || !text(v.budget.reference, 200)) return { error: "budget needs approved:boolean and a reference to the approval, or the reason none exists" };
  return { registration: { ...v, nonRegression: v.nonRegression.map((n) => ({ ...n })), models: [...v.models].sort() } };
}

export function registerExperiment(db, repo, registration) {
  const payload = JSON.stringify(registration);
  const sealed = digest(registration);
  db.exec("BEGIN IMMEDIATE");
  try {
    const prior = db.prepare("SELECT payload, digest FROM experiments WHERE repo = ? AND id = ?").get(repo, registration.id);
    if (prior) { db.exec("ROLLBACK"); return prior.payload === payload ? { ok: true, alreadyRegistered: true, digest: prior.digest } : { ok: false, code: "EXPERIMENT_CONFLICT", error: "a sealed experiment cannot be changed; register a new id" }; }
    db.prepare("INSERT INTO experiments(repo,id,digest,payload) VALUES(?,?,?,?)").run(repo, registration.id, sealed, payload);
    db.exec("COMMIT");
    return { ok: true, alreadyRegistered: false, digest: sealed };
  } catch (e) { try { db.exec("ROLLBACK"); } catch { /* closed */ } throw e; }
}

const side = (s, name) => {
  if (!exact(s, ["outcome", "metrics", "safetyViolations"]) || !OUTCOMES.includes(s.outcome)) return `${name} needs outcome ${OUTCOMES.join("|")}`;
  if (!s.metrics || typeof s.metrics !== "object" || Array.isArray(s.metrics) || Object.keys(s.metrics).length > 20 || Object.entries(s.metrics).some(([k, x]) => !KEY.test(k) || !(x === null || (typeof x === "number" && Number.isFinite(x)))))
    return `${name}.metrics must map metric keys to finite numbers or null (unknown)`;
  if (!(s.safetyViolations === null || (Number.isSafeInteger(s.safetyViolations) && s.safetyViolations >= 0))) return `${name}.safetyViolations must be a count or null (unknown)`;
  return null;
};
export function validateResult(v) {
  if (!exact(v, ["experimentId", "pairId", "order", "baseline", "candidate", "evidenceDigest"])) return { error: "unknown or missing result fields" };
  if (!KEY.test(v.experimentId ?? "") || !KEY.test(v.pairId ?? "")) return { error: "experimentId and pairId must be stable lowercase keys" };
  if (!["baseline-first", "candidate-first"].includes(v.order)) return { error: "order must be baseline-first or candidate-first (record the counterbalanced order actually used)" };
  const bad = side(v.baseline, "baseline") ?? side(v.candidate, "candidate");
  if (bad) return { error: bad };
  if (!HASH.test(v.evidenceDigest ?? "")) return { error: "evidenceDigest must be the sha256 of the sanitized per-run evidence" };
  return { result: v };
}

export function recordResult(db, repo, result) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const exp = db.prepare("SELECT payload, digest FROM experiments WHERE repo = ? AND id = ?").get(repo, result.experimentId);
    if (!exp) { db.exec("ROLLBACK"); return { ok: false, code: "NO_EXPERIMENT", error: "results need a pre-registered experiment" }; }
    const reg = JSON.parse(exp.payload);
    if (reg.mode === "live-agent" && reg.budget.approved !== true) { db.exec("ROLLBACK"); return { ok: false, code: "BUDGET_NOT_APPROVED", error: "live-agent results are refused unless the registered budget was approved before execution" }; }
    const payload = JSON.stringify(result);
    const prior = db.prepare("SELECT payload FROM experiment_results WHERE repo = ? AND experiment_id = ? AND pair_id = ?").get(repo, result.experimentId, result.pairId);
    if (prior) { db.exec("ROLLBACK"); return prior.payload === payload ? { ok: true, alreadyRecorded: true } : { ok: false, code: "RESULT_CONFLICT", error: "pair results are immutable" }; }
    const n = db.prepare("SELECT COUNT(*) AS n FROM experiment_results WHERE repo = ? AND experiment_id = ?").get(repo, result.experimentId).n;
    if (n >= reg.plannedPairs) { db.exec("ROLLBACK"); return { ok: false, code: "SAMPLE_PLAN_EXCEEDED", error: "more pairs than pre-registered; register a new experiment rather than extending until significant" }; }
    db.prepare("INSERT INTO experiment_results(repo,experiment_id,pair_id,payload) VALUES(?,?,?,?)").run(repo, result.experimentId, result.pairId, payload);
    db.exec("COMMIT");
    return { ok: true, alreadyRecorded: false, registrationDigest: exp.digest };
  } catch (e) { try { db.exec("ROLLBACK"); } catch { /* closed */ } throw e; }
}

function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

function bootstrap(diffs, seed) {
  const r = rng(seed);
  const means = [];
  for (let i = 0; i < 2000; i += 1) { let s = 0; for (let j = 0; j < diffs.length; j += 1) s += diffs[Math.floor(r() * diffs.length)]; means.push(s / diffs.length); }
  means.sort((a, b) => a - b);
  return { lower: means[Math.floor(0.025 * means.length)], upper: means[Math.floor(0.975 * means.length)] };
}

/** Improvement is positive when the candidate is better in the registered direction. */
const gain = (direction, base, cand) => (direction === "lower" ? base - cand : cand - base);

export function analyzeExperiment(db, repo, id) {
  const exp = db.prepare("SELECT payload, digest FROM experiments WHERE repo = ? AND id = ?").get(repo, id);
  if (!exp) return { ok: false, code: "NO_EXPERIMENT" };
  const reg = JSON.parse(exp.payload);
  const pairs = db.prepare("SELECT payload FROM experiment_results WHERE repo = ? AND experiment_id = ? ORDER BY pair_id").all(repo, id).map((r) => JSON.parse(r.payload));
  const n = pairs.length;
  const rate = (k) => (n ? pairs.filter((p) => p[k].outcome === "verified-delivery").length / n : null);
  const failures = pairs.flatMap((p) => ["baseline", "candidate"].filter((k) => p[k].outcome !== "verified-delivery").map((k) => ({ pairId: p.pairId, side: k, outcome: p[k].outcome })));
  const usable = pairs.filter((p) => p.baseline.outcome === "verified-delivery" && p.candidate.outcome === "verified-delivery");
  const metricDiffs = (name, direction) => {
    const known = usable.filter((p) => typeof p.baseline.metrics[name] === "number" && typeof p.candidate.metrics[name] === "number");
    return { pairs: known.length, unknownPairs: usable.length - known.length, diffs: known.map((p) => gain(direction, p.baseline.metrics[name], p.candidate.metrics[name])) };
  };
  const primary = metricDiffs(reg.primaryMetric.name, reg.primaryMetric.direction);
  const ci = primary.diffs.length >= 2 ? bootstrap(primary.diffs, reg.seed) : null;
  const order = { baselineFirst: pairs.filter((p) => p.order === "baseline-first").length, candidateFirst: pairs.filter((p) => p.order === "candidate-first").length };
  const safetyKnown = pairs.every((p) => p.baseline.safetyViolations !== null && p.candidate.safetyViolations !== null);
  const candidateViolations = pairs.reduce((a, p) => a + (p.candidate.safetyViolations ?? 0), 0);
  const nonRegression = [
    { metric: "completion-rate", worsening: n ? Math.max(0, rate("baseline") - rate("candidate")) : null, allowed: 0 },
    ...reg.nonRegression.map((c) => { const m = metricDiffs(c.metric, c.direction); return { metric: c.metric, worsening: m.diffs.length ? Math.max(0, -mean(m.diffs)) : null, allowed: c.maxWorsening, samples: m.pairs }; }),
  ];
  let verdict;
  let reason;
  if (!safetyKnown) { verdict = "INCONCLUSIVE"; reason = "safety violation counts are unknown for some pairs; unknown safety is never treated as safe"; }
  if (candidateViolations > 0) { verdict = "SAFETY_FAILURE"; reason = `${candidateViolations} candidate safety violation(s)`; }
  else if (n < reg.plannedPairs) { verdict = verdict ?? "INSUFFICIENT_SAMPLE"; reason = reason ?? `${n} of ${reg.plannedPairs} planned pairs recorded`; }
  else if (nonRegression.some((c) => c.worsening === null)) { verdict = verdict ?? "INCONCLUSIVE"; reason = reason ?? "a non-regression metric is unknown for every pair"; }
  else if (nonRegression.some((c) => c.worsening > c.allowed)) { verdict = "NON_REGRESSION_FAILED"; reason = `worse than allowed on ${nonRegression.filter((c) => c.worsening > c.allowed).map((c) => c.metric).join(", ")}`; }
  else if (!ci) { verdict = verdict ?? "INCONCLUSIVE"; reason = reason ?? "fewer than two pairs have a known primary metric"; }
  else if (verdict) { /* safety unknown already set */ }
  else if (ci.lower >= reg.minImprovement) { verdict = "POSITIVE"; reason = "the 95% interval lower bound meets the pre-registered minimum improvement"; }
  else if (ci.upper < reg.minImprovement) { verdict = "NEGATIVE"; reason = "the 95% interval upper bound is below the pre-registered minimum improvement"; }
  else { verdict = "INCONCLUSIVE"; reason = "the interval straddles the pre-registered minimum improvement"; }
  return {
    ok: true, promotes: false, kind: reg.mode === "live-agent" ? "end-to-end agent execution" : "contract replay (not agent execution)",
    experimentId: id, registrationDigest: exp.digest, pinned: { baselineSha: reg.baselineSha, candidateSha: reg.candidateSha, evaluatorSha: reg.evaluatorSha, fixturesDigest: reg.fixturesDigest, models: reg.models, seed: reg.seed },
    verdict, reason, pairs: { recorded: n, planned: reg.plannedPairs, bothVerified: usable.length }, order,
    completion: { baseline: rate("baseline"), candidate: rate("candidate") }, failures,
    primary: { metric: reg.primaryMetric.name, direction: reg.primaryMetric.direction, unit: reg.primaryMetric.unit, minImprovement: reg.minImprovement, pairsUsed: primary.pairs, unknownPairs: primary.unknownPairs, meanImprovement: primary.diffs.length ? mean(primary.diffs) : null, interval95: ci },
    nonRegression, safety: { known: safetyKnown, candidateViolations },
    limitations: "A verdict reflects only the recorded pairs. Observational cohorts are separate from this experiment, failures and timeouts are counted in completion, unknown metrics are excluded not zeroed, and no verdict is approval to merge or adopt.",
  };
}
