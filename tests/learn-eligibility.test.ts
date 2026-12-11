import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { normalizeConfig, setActiveConfig } from "../src/config.mjs";
import { openLearningDb, recordObservation, runLearn, validateObservation } from "../src/learn/cli.mjs";
import { registerLearningRun } from "../src/learn/telemetry.mjs";
import { propose } from "../src/learn/hypothesis.mjs";
import { eligibilityReceiptPath } from "../src/learn/eligibility.mjs";
let root: string;
const repo = "example/private";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "orca-eligibility-"));
  setActiveConfig(normalizeConfig({ repo, stateDir: ".local/auto" }, { repoRoot: root }));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const check = (args: string[] = []) => runLearn(["eligibility", ...args], { repoRoot: root });
function insert(n: number, { issue = n, complete = true, finding = true, disposition = "confirmed", key = "guard" } = {}) {
  const db = openLearningDb(root);
  try {
    if (complete) registerLearningRun(db, repo, { runId: `run-${n}`, issue, packageVersion: "0.6.0", workflow: "fleet", reviewMode: "default" });
    recordObservation(db, repo, validateObservation({ runId: `run-${n}`, issue, outcome: "failed",
      ...(complete ? { metrics: { reviewRounds: 1, reviewWaitMs: 100 } } : {}),
      findings: finding ? [{ category: "tool", key, severity: "P2", disposition }] : [] }).observation);
  } finally { db.close(); }
}
it("returns actionable no-data receipt and deduplicates unchanged checks", () => {
  const a = check().result;
  expect(a).toMatchObject({ assessment: "INCOMPLETE_EVIDENCE", proposerRunSucceeded: false,
    denominators: { terminalRuns: 0 }, next: { nextActor: "source-coordinator" } });
  expect(a.next.nextAction).toContain("#15/#16");
  expect(check().result).toMatchObject({ unchanged: true, fingerprintSha256: a.fingerprintSha256 });
  expect(JSON.parse(readFileSync(a.receiptPath, "utf8"))).toMatchObject({ status: "ASSESSMENT_COMPLETE" });
});
it("counts unregistered provenance and measured samples against all terminal observations", () => {
  insert(1, { complete: false });
  const r = check().result;
  expect(r.assessment).toBe("INCOMPLETE_EVIDENCE");
  expect(r.denominators).toMatchObject({ terminalRuns: 1, unknownProvenanceRuns: 1,
    unregisteredTerminalObservations: 1, metricSamples: { reviewRounds: 0 } });
  expect(r.missingEvidence.map(g => g.kind)).toContain("UNKNOWN_PROVENANCE");
  expect(r.missingEvidence.map(g => g.kind)).toContain("MISSING_REVIEW_METRICS");
});
it("distinguishes isolated evidence from incomplete capture and never calls empty findings no friction", () => {
  insert(1);
  expect(check().result).toMatchObject({ assessment: "NO_OBSERVED_RECURRING_OPPORTUNITY", isolatedFindingKeys: 1 });
  insert(2, { finding: false });
  expect(check().result.denominators.metricSamples.reviewRounds).toBe(2);
});
it("reports empty findings as unassessable rather than absence of friction", () => {
  insert(1, { finding: false });
  expect(check().result.missingEvidence.map(g => g.kind)).toContain("NO_USABLE_FINDINGS");
});
it("requires three independent incidents and retains reviewer claim distinctions", () => {
  for (let n = 1; n <= 3; n++) insert(n, { disposition: "unspecified" });
  expect(check().result).toMatchObject({ assessment: "ELIGIBLE_RECURRING_OPPORTUNITY",
    opportunities: [{ distinctRuns: 3, distinctIssues: 3, attributedFindings: 0, reviewerClaims: 3 }] });
  const serialized = JSON.stringify(check().result);
  expect(serialized).not.toContain("run-1");
  expect(serialized).not.toContain(repo);
});
it("does not treat retries of one incident as distinct occurrences", () => {
  for (let n = 1; n <= 3; n++) insert(n, { issue: 1 });
  expect(check().result).toMatchObject({ assessment: "NO_OBSERVED_RECURRING_OPPORTUNITY", opportunityCount: 0 });
});
it("routes existing lifecycle and product work without proposing duplicates", () => {
  for (let n = 1; n <= 3; n++) insert(n);
  const db = openLearningDb(root);
  try {
    propose(db, repo, { category: "tool", key: "guard", target: { owner: "orca-guards-skills", artifact: "tool" }, proposedBy: "test" });
    // Existing adopted state is only a routing fact, never proof of effectiveness.
    db.prepare("UPDATE hypotheses SET state='adopted' WHERE repo=?").run(repo);
  } finally { db.close(); }
  expect(check().result).toMatchObject({ assessment: "ROUTED_OR_DEDUPLICATED", opportunityCount: 0,
    routed: [{ reason: "EXISTING_HYPOTHESIS", lifecycle: [{ state: "adopted" }] }] });
  insert(4, { key: "product" });
  const other = openLearningDb(root);
  try { propose(other, repo, { category: "tool", key: "product", target: { owner: "consumer-product", artifact: "issue" }, proposedBy: "test" }); }
  finally { other.close(); }
  expect(check().result.routed.map(r => r.reason)).toContain("PRODUCT_DEFECT");
});
it("excludes retracted and disputed findings", () => {
  for (let n = 1; n <= 3; n++) insert(n, { disposition: n === 1 ? "retracted" : "disputed" });
  expect(check().result.opportunityCount).toBe(0);
});
it("reproduction requests escalate without granting authority, even with eligible recurrence", () => {
  for (let n = 1; n <= 3; n++) insert(n);
  expect(check(["--request", "reproduction"]).result).toMatchObject({ assessment: "ESCALATION_REQUIRED",
    autoApplied: false, proposerRunSucceeded: false, next: { nextActor: "live-operator" } });
  expect(check(["--request", "authorized"]).code).toBe(2);
});
it("keeps a pending bounded receipt when a real delegate is interrupted", async () => {
  const path = eligibilityReceiptPath(root, repo);
  const db = openLearningDb(root);
  db.exec("BEGIN IMMEDIATE"); // block the delegate after its pending receipt is persisted
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import {normalizeConfig,setActiveConfig} from ${JSON.stringify(new URL("../src/config.mjs", import.meta.url).href)};
    import {runLearn} from ${JSON.stringify(new URL("../src/learn/cli.mjs", import.meta.url).href)};
    setActiveConfig(normalizeConfig({repo:${JSON.stringify(repo)},stateDir:'.local/auto'},{repoRoot:${JSON.stringify(root)}}));
    runLearn(['eligibility'],{repoRoot:${JSON.stringify(root)}});
  `], { stdio: "ignore" });
  const exit = once(child, "exit");
  try {
    let pending;
    for (let n = 0; n < 100; n++) {
      try { pending = JSON.parse(readFileSync(path, "utf8")); } catch { /* not yet written */ }
      if (pending) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(pending).toEqual({ status: "PENDING", proposerRunSucceeded: false });
    child.kill("SIGTERM");
    expect((await exit)[1]).toBe("SIGTERM");
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(pending);
  } finally {
    child.kill("SIGKILL");
    db.exec("ROLLBACK"); db.close();
    await exit;
  }
  expect(check().result.unchanged).toBe(false);
});
it("fails without labeling an unavailable assessment complete", () => {
  const db = openLearningDb(root); db.close();
  writeFileSync(join(root, ".local/auto/learning.db"), "not a database");
  expect(check().code).toBe(1);
  expect(JSON.parse(readFileSync(eligibilityReceiptPath(root, repo), "utf8"))).toMatchObject({ status: "FAILED", proposerRunSucceeded: false });
});
