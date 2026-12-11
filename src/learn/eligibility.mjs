// Interactive assessment only: no capture, inference, lifecycle transitions or delivery.
import { createHash } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { activeConfig } from "../config.mjs";

export function assessEligibility(db, repo, report, { reproductionRequested = false } = {}) {
  const terminalRuns = report.summary.runs;
  const coverage = report.telemetry.coverage;
  const unknownProvenanceRuns = report.telemetry.cohorts.filter(c =>
    [c.packageVersion, c.workflow, c.reviewMode].includes("unknown"))
    .reduce((n, c) => n + c.terminalRuns, 0);
  const metricSamples = Object.fromEntries(["reviewRounds", "reviewWaitMs", "coordinatorInterventions", "leaseLosses", "adoptions"]
    .map(name => [name, report.telemetry.measuredRunMetrics.reduce((n, g) => n + (g.metrics[name]?.measuredRuns ?? 0), 0)]));
  const findings = db.prepare(`SELECT category, key, COUNT(DISTINCT run_id) AS distinctRuns,
    COUNT(DISTINCT o.issue) AS distinctIssues,
    SUM(CASE WHEN disposition IN ('confirmed','open','fixed','downgraded') THEN 1 ELSE 0 END) AS attributedFindings,
    SUM(CASE WHEN disposition = 'unspecified' THEN 1 ELSE 0 END) AS reviewerClaims
    FROM findings f JOIN observations o USING(repo,run_id)
    WHERE repo=? AND disposition NOT IN ('retracted','disputed')
    GROUP BY category,key ORDER BY category,key`).all(repo);
  const lifecycle = db.prepare("SELECT id,state,payload FROM hypotheses WHERE repo=? ORDER BY id").all(repo)
    .map(h => ({ ...h, data: JSON.parse(h.payload) }));
  const opportunities = [];
  const routed = [];
  for (const f of findings) {
    const id = `${f.category}:${f.key}`;
    const histories = lifecycle.filter(h => h.data.category === f.category && h.data.key === f.key);
    const shared = histories.filter(h => h.data.target.owner === "orca-guards-skills");
    const product = histories.some(h => h.data.target.owner === "consumer-product");
    const evidence = { id, distinctRuns: f.distinctRuns, distinctIssues: f.distinctIssues,
      attributedFindings: f.attributedFindings, reviewerClaims: f.reviewerClaims };
    if (shared.length || product) {
      routed.push({ ...evidence, reason: shared.length ? "EXISTING_HYPOTHESIS" : "PRODUCT_DEFECT",
        lifecycle: shared.map(h => ({ id: h.id, state: h.state })),
        nextActor: shared.length ? "hypothesis-owner" : "product-maintainer",
        nextAction: shared.length ? "Inspect the existing lifecycle; do not create another candidate or infer that adopted work is effective." :
          "Route to the source product repository locally; do not change the shared package." });
    } else if (f.distinctRuns >= 3 && f.distinctIssues >= 3) {
      opportunities.push(evidence);
    }
  }
  const gaps = [];
  const gap = (kind, nextActor, nextAction) => gaps.push({ kind, nextActor, nextAction });
  if (!terminalRuns) gap("NO_OBSERVATIONS", "source-coordinator",
    "Inspect existing run status and retrospective/finalization receipts. Route missing capture to #15/#16; do not rerun the proposer or fabricate terminal outcomes.");
  if (coverage.withoutTerminalObservation) gap("MISSING_TERMINAL_OBSERVATIONS", "source-coordinator",
    "Reconcile existing runs against native custody and finalization evidence (#15/#16). Missing observations may still be active; do not mark them failed.");
  if (unknownProvenanceRuns) gap("UNKNOWN_PROVENANCE", "capture-maintainer",
    "Inspect existing registration/capture receipts and route to #15/#16. Immutable historical observations must not be rewritten or assigned invented provenance.");
  if (terminalRuns && !findings.length) gap("NO_USABLE_FINDINGS", "source-coordinator",
    "Inspect existing retrospective attribution locally (#15/#16). Empty findings do not establish absence of friction; collect only verified findings through the existing capture contract.");
  if (terminalRuns && (metricSamples.reviewRounds < terminalRuns || metricSamples.reviewWaitMs < terminalRuns))
    gap("MISSING_REVIEW_METRICS", "capture-maintainer",
      "Inspect existing measured review attribution and capture coverage (#15/#16); never infer rounds or wait from command retries. No capture enablement is authorized here.");
  const assessment = reproductionRequested ? "ESCALATION_REQUIRED" : opportunities.length ? "ELIGIBLE_RECURRING_OPPORTUNITY" :
    gaps.length ? "INCOMPLETE_EVIDENCE" : routed.length === findings.length && routed.length ? "ROUTED_OR_DEDUPLICATED" : "NO_OBSERVED_RECURRING_OPPORTUNITY";
  const next = reproductionRequested ? { nextActor: "live-operator", nextAction:
    "Reproducible-defect candidate path is not implemented. Request separate bounded authorization and protected-area direction; require a reproduced failing test, normal independent evaluation/review, draft-only publication and no self-merge. This request grants no authority." } :
    opportunities.length ? { nextActor: "improvement-proposer", nextAction:
      "Validate one aggregate packet and tooling root cause against code; three independent incidents are required. A product defect routes locally. Existing protected-area approvals, independent evaluation and draft-only publication remain mandatory." } :
      gaps[0] ?? routed[0] ?? { nextActor: "operator", nextAction:
        "Abstain: evidence is isolated, not recurring. No authorized additional collection action is available; wait for genuinely independent observations, not retries or paid inference." };
  const facts = {
    assessment, requiredDistinctOccurrences: 3,
    denominators: { terminalRuns, ...coverage, unknownProvenanceRuns, metricSamples,
      findingKeys: findings.length, usage: report.usage.coverage },
    opportunities: opportunities.slice(0, 50), opportunityCount: opportunities.length,
    routed: routed.slice(0, 50), routedCount: routed.length,
    isolatedFindingKeys: findings.filter(f => f.distinctRuns < 3 || f.distinctIssues < 3).length,
    isolatedEvidence: findings.filter(f => f.distinctRuns < 3 || f.distinctIssues < 3).slice(0, 50)
      .map(f => ({ id: `${f.category}:${f.key}`, distinctRuns: f.distinctRuns, distinctIssues: f.distinctIssues,
        attributedFindings: f.attributedFindings, reviewerClaims: f.reviewerClaims })),
    findingDispositions: report.telemetry.findingDispositions,
    missingEvidence: gaps, next,
    evidenceKinds: { recorded: "Local ledger counts, not independently verified effectiveness.",
      reviewerClaims: "Unspecified dispositions are not confirmation; retracted/disputed findings are excluded.",
      hypothesis: "A recurring finding may indicate a tooling gap; root cause and benefit remain unproven." },
    limitations: "Issue is a conservative incident proxy: retries of one issue never qualify separately. Unknown capture is not evidence of no friction. Fixed findings are historical occurrences, not proof of an unfixed defect. Local only; no transcripts, run IDs or raw evidence exported.",
  };
  return { ok: true, schemaVersion: 1, kind: "ORCA_IMPROVEMENT_ELIGIBILITY", ...facts,
    fingerprintSha256: createHash("sha256").update(JSON.stringify({ repo, facts, lifecycle: lifecycle.map(h => ({ id: h.id, state: h.state })) })).digest("hex"),
    autoApplied: false, proposerRunSucceeded: false };
}

// One bounded latest receipt per repository; pending survives interruption. Atomic replacement
// never promotes a partial assessment to complete. This is not a scheduler or telemetry store.
export function eligibilityReceiptPath(repoRoot, repo) {
  return join(resolve(repoRoot, activeConfig().stateDir), `eligibility-${createHash("sha256").update(repo).digest("hex").slice(0, 16)}.json`);
}
export function writeEligibilityReceipt(path, receipt) {
  mkdirSync(resolve(path, ".."), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(receipt)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}
