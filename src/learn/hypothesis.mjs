// Improvement-hypothesis lifecycle with durable, append-only history. It records and
// guards transitions; it never merges, installs, edits the evaluator or approves
// anything. Human decisions are RECORDED here with a reference, not verified: identity
// and authority are enforced independently (#6). A proposer cannot advance its own
// hypothesis to approved/adopted: those transitions need a different named decider.
import { createHash } from "node:crypto";
import { analyzeExperiment } from "./experiment.mjs";

const KEY = /^[a-z0-9][a-z0-9._:/-]{0,63}$/;
const HASH = /^[0-9a-f]{64}$/;
const SHA = /^[0-9a-f]{40}$/;
const VERSION = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/;
export const STATES = ["proposed", "evaluating", "rejected", "inconclusive", "approved", "adopted", "validated", "rollback-needed"];
const OWNERS = ["orca-guards-skills", "consumer-product", "native-orca-upstream", "pi-or-tool", "local-knowledge"];
const ARTIFACTS = ["issue", "draft-pr", "skill", "doc", "test", "tool", "config", "experiment", "none"];
const REJECT_VERDICTS = ["NEGATIVE", "SAFETY_FAILURE", "NON_REGRESSION_FAILED"];
const OPEN_VERDICTS = ["INCONCLUSIVE", "INSUFFICIENT_SAMPLE"];
const text = (v, n) => typeof v === "string" && v.length > 0 && v.length <= n;
const exact = (v, allowed) => v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).every((k) => allowed.includes(k));

export function validateProposal(v) {
  if (!exact(v, ["category", "key", "evidenceDigest", "occurrences", "denominator", "rootCauseHypothesis", "confidence", "target", "expectedBenefit", "risk", "successCriteria", "proposedBy", "baselineVersion"])) return { error: "unknown or missing proposal fields" };
  if (!KEY.test(v.category ?? "") || !KEY.test(v.key ?? "")) return { error: "category and key must reference the verified finding" };
  if (!HASH.test(v.evidenceDigest ?? "")) return { error: "evidenceDigest must be the learning packet digest" };
  if (!Number.isSafeInteger(v.occurrences) || v.occurrences < 1 || !Number.isSafeInteger(v.denominator) || v.denominator < v.occurrences) return { error: "occurrences and denominator (distinct runs) must be consistent integers" };
  if (!text(v.rootCauseHypothesis, 500) || !text(v.expectedBenefit, 300) || !text(v.risk, 300) || !text(v.successCriteria, 300)) return { error: "rootCauseHypothesis, expectedBenefit, risk and successCriteria are required, bounded text; the root cause is a hypothesis, not a fact" };
  if (!["low", "medium", "high"].includes(v.confidence)) return { error: "confidence must be low, medium or high" };
  if (!exact(v.target, ["owner", "artifact"]) || !OWNERS.includes(v.target.owner) || !ARTIFACTS.includes(v.target.artifact)) return { error: `target needs owner ${OWNERS.join("|")} and artifact ${ARTIFACTS.join("|")}` };
  if (!KEY.test(v.proposedBy ?? "")) return { error: "proposedBy must name the proposing identity" };
  if (!VERSION.test(v.baselineVersion ?? "")) return { error: "baselineVersion must be the installed package version the baseline cohort ran" };
  return { proposal: v };
}

export const hypothesisId = (p) => `h-${createHash("sha256").update(`${p.category}:${p.key}:${p.target.owner}:${p.target.artifact}`).digest("hex").slice(0, 12)}`;

function log(db, repo, id, from, to, actor, ref, note, at) {
  db.prepare("INSERT INTO hypothesis_events(repo,id,from_state,to_state,actor,reference,note,at) VALUES(?,?,?,?,?,?,?,?)").run(repo, id, from, to, actor, ref, note, at);
}
const load = (db, repo, id) => { const r = db.prepare("SELECT * FROM hypotheses WHERE repo = ? AND id = ?").get(repo, id); return r ? { ...r, data: JSON.parse(r.payload) } : null; };

export function propose(db, repo, proposal, now = Date.now()) {
  const id = hypothesisId(proposal);
  db.exec("BEGIN IMMEDIATE");
  try {
    const prior = load(db, repo, id);
    if (prior) { db.exec("ROLLBACK"); return { ok: true, deduplicated: true, id, state: prior.state }; }
    db.prepare("INSERT INTO hypotheses(repo,id,state,payload) VALUES(?,?,?,?)").run(repo, id, "proposed", JSON.stringify({ ...proposal, evidenceKind: "hypothesis", experimentId: null, candidateSha: null, installedVersion: null }));
    log(db, repo, id, null, "proposed", proposal.proposedBy, null, null, now);
    db.exec("COMMIT");
    return { ok: true, deduplicated: false, id, state: "proposed" };
  } catch (e) { try { db.exec("ROLLBACK"); } catch { /* closed */ } throw e; }
}

/**
 * Guarded transition. `input`: { id, to, actor, experimentId?, humanDecisionRef?, installedVersion?, note? }.
 * Experiment receipts must match the sealed registration and the exact candidate head.
 */
export function advance(db, repo, input, now = Date.now()) {
  if (!exact(input, ["id", "to", "actor", "experimentId", "humanDecisionRef", "installedVersion", "note"]) || !KEY.test(input.actor ?? "") || !STATES.includes(input.to)) return { ok: false, code: "INVALID_ARGS", error: "advance needs id, to (a known state), actor and only allowed fields" };
  if (input.humanDecisionRef !== undefined && !text(input.humanDecisionRef, 200)) return { ok: false, code: "INVALID_ARGS", error: "humanDecisionRef must be a short reference" };
  if (input.note !== undefined && !text(input.note, 300)) return { ok: false, code: "INVALID_ARGS", error: "note must be at most 300 characters" };
  db.exec("BEGIN IMMEDIATE");
  const fail = (code, error, extra = {}) => { db.exec("ROLLBACK"); return { ok: false, code, error, ...extra }; };
  try {
    const h = load(db, repo, input.id);
    if (!h) return fail("NO_HYPOTHESIS", "unknown hypothesis");
    const from = h.state;
    const data = h.data;
    const decided = (to) => ["approved", "adopted"].includes(to);
    if (decided(input.to) && !input.humanDecisionRef) return fail("HUMAN_DECISION_REQUIRED", `${input.to} needs a recorded human decision reference (recorded, not verified; authority is enforced independently)`);
    if (decided(input.to) && input.actor === data.proposedBy) return fail("SELF_APPROVAL", "the proposer cannot approve or adopt its own hypothesis");
    let experiment = null;
    const needExperiment = () => {
      const id = input.experimentId ?? data.experimentId;
      if (!id) return { error: "an experiment id is required" };
      const analysis = analyzeExperiment(db, repo, id);
      if (!analysis.ok) return { error: "unknown experiment" };
      return { analysis };
    };
    if (input.to === "evaluating") {
      if (!["proposed", "evaluating", "approved"].includes(from)) return fail("INVALID_TRANSITION", `${from} cannot move to evaluating`);
      const got = needExperiment();
      if (got.error) return fail("NO_EXPERIMENT", got.error);
      experiment = got.analysis;
      const candidateChanged = data.candidateSha !== null && data.candidateSha !== experiment.pinned.candidateSha;
      data.experimentId = experiment.experimentId; data.experimentDigest = experiment.registrationDigest; data.candidateSha = experiment.pinned.candidateSha;
      data.evaluatedBaselineSha = experiment.pinned.baselineSha;
      if (from === "approved" || candidateChanged) input.note = `${input.note ?? ""} INVALIDATED: candidate head changed or approval withdrawn; prior receipts no longer apply`.trim().slice(0, 300);
    } else if (["rejected", "inconclusive"].includes(input.to)) {
      if (from === "rollback-needed" && input.to === "rejected") { if (!input.humanDecisionRef) return fail("HUMAN_DECISION_REQUIRED", "rollback completion needs a recorded human decision"); }
      else {
        if (from !== "evaluating") return fail("INVALID_TRANSITION", `${from} cannot move to ${input.to}`);
        const got = needExperiment();
        if (got.error) return fail("NO_EXPERIMENT", got.error);
        const v = got.analysis.verdict;
        experiment = got.analysis;
        if (input.to === "rejected" && !REJECT_VERDICTS.includes(v)) return fail("VERDICT_MISMATCH", `experiment verdict ${v} does not support rejection`, { verdict: v });
        if (input.to === "inconclusive" && !OPEN_VERDICTS.includes(v)) return fail("VERDICT_MISMATCH", `experiment verdict ${v} is not inconclusive`, { verdict: v });
      }
    } else if (input.to === "approved") {
      if (from !== "evaluating") return fail("INVALID_TRANSITION", `${from} cannot move to approved`);
      const got = needExperiment();
      if (got.error) return fail("NO_EXPERIMENT", got.error);
      if (got.analysis.verdict !== "POSITIVE") return fail("VERDICT_MISMATCH", `approval needs a POSITIVE pre-registered result, not ${got.analysis.verdict}`, { verdict: got.analysis.verdict });
      if (got.analysis.registrationDigest !== data.experimentDigest || got.analysis.pinned.candidateSha !== data.candidateSha) return fail("STALE_RECEIPT", "the experiment or candidate head differs from the one evaluated; re-evaluate");
    } else if (input.to === "adopted") {
      if (from !== "approved") return fail("INVALID_TRANSITION", `${from} cannot move to adopted`);
      if (!VERSION.test(input.installedVersion ?? "")) return fail("INVALID_ARGS", "adoption needs the installed package version");
      if (input.installedVersion === data.baselineVersion) return fail("INVALID_ARGS", "the adopted version must differ from the baseline version");
      data.installedVersion = input.installedVersion;
    } else if (["validated", "rollback-needed"].includes(input.to)) {
      return fail("USE_MEASURE", "validated and rollback-needed are reached only by measuring the adopted cohort");
    } else {
      return fail("INVALID_TRANSITION", `${from} cannot move to ${input.to}`);
    }
    db.prepare("UPDATE hypotheses SET state = ?, payload = ? WHERE repo = ? AND id = ?").run(input.to, JSON.stringify(data), repo, input.id);
    log(db, repo, input.id, from, input.to, input.actor, input.humanDecisionRef ?? null, input.note ?? null, now);
    db.exec("COMMIT");
    return { ok: true, id: input.id, from, to: input.to, ...(experiment ? { experimentVerdict: experiment.verdict } : {}), decisionRecordedNotVerified: Boolean(input.humanDecisionRef) };
  } catch (e) { try { db.exec("ROLLBACK"); } catch { /* closed */ } throw e; }
}

function cohort(db, repo, version, finding) {
  const rows = db.prepare(`SELECT o.run_id AS runId, o.outcome, o.duration_ms AS durationMs, r.workflow, r.review_mode AS reviewMode,
      (SELECT COUNT(*) FROM findings f WHERE f.repo = o.repo AND f.run_id = o.run_id AND f.category = ? AND f.key = ? AND f.disposition NOT IN ('retracted','disputed')) AS hit
    FROM observations o JOIN learning_runs r ON r.repo = o.repo AND r.run_id = o.run_id AND r.issue = o.issue
    WHERE o.repo = ? AND r.package_version = ? AND o.outcome IN ('merged','blocked','failed')`).all(finding.category, finding.key, repo, version);
  const durations = rows.filter((x) => x.durationMs !== null).map((x) => x.durationMs);
  const mix = {};
  for (const x of rows) { const k = `${x.workflow}/${x.reviewMode}`; mix[k] = (mix[k] ?? 0) + 1; }
  return { version, runs: rows.length, mergedRate: rows.length ? rows.filter((x) => x.outcome === "merged").length / rows.length : null,
    targetRecurrenceRate: rows.length ? rows.filter((x) => x.hit > 0).length / rows.length : null, durationSamples: durations.length,
    averageDurationMs: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null, mix };
}

/** Compare the adopted cohort with the declared baseline. Observational only; may flag degradation, never rolls back. */
export function measure(db, repo, { id, actor, minSamples = 10, now = Date.now() }) {
  if (!KEY.test(actor ?? "") || !Number.isSafeInteger(minSamples) || minSamples < 2) return { ok: false, code: "INVALID_ARGS", error: "actor and minSamples >= 2 are required" };
  db.exec("BEGIN IMMEDIATE");
  try {
    const h = load(db, repo, id);
    if (!h) { db.exec("ROLLBACK"); return { ok: false, code: "NO_HYPOTHESIS" }; }
    if (!["adopted", "validated", "rollback-needed"].includes(h.state)) { db.exec("ROLLBACK"); return { ok: false, code: "NOT_ADOPTED", error: `state is ${h.state}; only adopted changes have a post-adoption cohort` }; }
    const d = h.data;
    const baseline = cohort(db, repo, d.baselineVersion, d);
    const adopted = cohort(db, repo, d.installedVersion, d);
    const confounders = [];
    if (baseline.runs < minSamples || adopted.runs < minSamples) confounders.push(`sample sizes ${baseline.runs} baseline / ${adopted.runs} adopted are below the minimum of ${minSamples}`);
    if (JSON.stringify(Object.keys(baseline.mix).sort()) !== JSON.stringify(Object.keys(adopted.mix).sort())) confounders.push("cohorts differ in workflow/review-mode mix");
    confounders.push("observational cohorts: task difficulty, models, environment and concurrency are not controlled");
    let decision = "INCONCLUSIVE";
    let reason = "not enough samples to decide";
    if (baseline.runs >= minSamples && adopted.runs >= minSamples) {
      const mergedDrop = baseline.mergedRate - adopted.mergedRate;
      const durationWorse = baseline.averageDurationMs && adopted.averageDurationMs && baseline.durationSamples >= minSamples && adopted.durationSamples >= minSamples ? (adopted.averageDurationMs - baseline.averageDurationMs) / baseline.averageDurationMs : null;
      if (mergedDrop > 0.15 || (durationWorse !== null && durationWorse > 0.25) || adopted.targetRecurrenceRate > baseline.targetRecurrenceRate + 0.1) { decision = "DEGRADED"; reason = `merged rate drop ${mergedDrop.toFixed(2)}, duration change ${durationWorse === null ? "unknown" : durationWorse.toFixed(2)}, target recurrence ${baseline.targetRecurrenceRate.toFixed(2)} -> ${adopted.targetRecurrenceRate.toFixed(2)}`; }
      else if (adopted.targetRecurrenceRate < baseline.targetRecurrenceRate) { decision = "VALIDATED"; reason = `target recurrence ${baseline.targetRecurrenceRate.toFixed(2)} -> ${adopted.targetRecurrenceRate.toFixed(2)} without a merged-rate or duration regression`; }
      else { reason = "no measurable reduction of the targeted failure"; }
    }
    const to = decision === "DEGRADED" ? "rollback-needed" : decision === "VALIDATED" ? "validated" : h.state;
    if (to !== h.state) { db.prepare("UPDATE hypotheses SET state = ? WHERE repo = ? AND id = ?").run(to, repo, id); log(db, repo, id, h.state, to, actor, null, `measured: ${decision}`, now); }
    db.exec("COMMIT");
    return { ok: true, id, decision, reason, state: to, baseline, adopted, confounders, minSamples,
      recommendation: decision === "DEGRADED" ? "Recommend a human-approved revert or revision; nothing was rolled back automatically." : decision === "VALIDATED" ? "Retain; an observational cohort is not causal proof." : "Keep collecting; do not claim improvement.", authorizes: false };
  } catch (e) { try { db.exec("ROLLBACK"); } catch { /* closed */ } throw e; }
}

export function show(db, repo, id) {
  const h = load(db, repo, id);
  if (!h) return { ok: false, code: "NO_HYPOTHESIS" };
  return { ok: true, id, state: h.state, hypothesis: h.data, history: db.prepare("SELECT from_state AS \"from\", to_state AS \"to\", actor, reference, note, at FROM hypothesis_events WHERE repo = ? AND id = ? ORDER BY seq").all(repo, id) };
}

/**
 * Lazy lookup of reusable knowledge for a task domain. Only `validated` hypotheses are guidance;
 * approved/adopted are shown as unvalidated, everything else (proposed, evaluating, rejected,
 * inconclusive, rollback-needed) is never returned. Stale entries (older than maxAgeDays since their
 * last state change) are excluded unless asked for. It returns references, not instruction text:
 * the canonical owner/artifact is the source, so no competing copy of guidance is created.
 */
export function queryKnowledge(db, repo, { owner, category, includeStale = false, maxAgeDays = 180, now = Date.now() }) {
  if (owner !== undefined && !OWNERS.includes(owner)) return { ok: false, code: "INVALID_ARGS", error: `owner must be one of ${OWNERS.join(", ")}` };
  if (category !== undefined && !KEY.test(category)) return { ok: false, code: "INVALID_ARGS", error: "category must be a stable key" };
  const rows = db.prepare("SELECT id, state, payload FROM hypotheses WHERE repo = ? AND state IN ('validated','adopted','approved') ORDER BY id").all(repo);
  const entries = [];
  for (const r of rows) {
    const d = JSON.parse(r.payload);
    if ((owner && d.target.owner !== owner) || (category && d.category !== category)) continue;
    const last = db.prepare("SELECT at FROM hypothesis_events WHERE repo = ? AND id = ? ORDER BY seq DESC LIMIT 1").get(repo, r.id)?.at ?? 0;
    const ageDays = Math.floor((now - last) / 86_400_000);
    const stale = ageDays > maxAgeDays;
    if (stale && !includeStale) continue;
    entries.push({ id: r.id, status: r.state === "validated" ? "validated-guidance" : "unvalidated-not-guidance", category: d.category, key: d.key, target: d.target,
      baselineVersion: d.baselineVersion, installedVersion: d.installedVersion, evidenceDigest: d.evidenceDigest, successCriteria: d.successCriteria, stale, ageDays });
  }
  return { ok: true, authorizes: false, entries, note: "Only validated-guidance entries are guidance. Follow the target owner's canonical artifact; this lists references and never copies instructions." };
}
