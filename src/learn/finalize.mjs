// Deterministic automatic finalization of registered issue-runs from authoritative
// receipts, with no coordinator remembering a tool call. A run is registered when the
// guard accepts its claim (see telemetry.mjs). This module finalizes it from:
//   - GitHub: exactly one merged PR for the issue branch (re-verified exactly by
//     captureRetrospective: PR number, head, repo, base, merge commit);
//   - the guard lease store: a FAILED run (terminal). PARKED, EXPIRED, NEEDS_DECISION and
//     COMPLETE-without-a-verified-merge are never finalized (resumable or ambiguous).
// It records nothing it cannot verify, never invents findings, durations or costs, and
// re-running is idempotent (the immutable retry packet and terminal payload are
// deterministic). It is evidence, never authority: callers must not let a failure here
// change a merge, lease, review or cleanup decision except where stated by the caller.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { repoSlug } from "../config.mjs";
import { branchFor } from "../auto/worktrees.mjs";
import { getRun, transfersFor } from "../auto/state.mjs";
import { captureRetrospective } from "./retrospective.mjs";
import { openLearningDb } from "./storage.mjs";

const defaultExec = (command, args, cwd) => spawnSync(command, args, { cwd, encoding: "utf8", timeout: 30_000 });
const sha = (text) => createHash("sha256").update(text).digest("hex");

function mergedPr(exec, repoRoot, issue) {
  const r = exec("gh", ["pr", "list", "--head", branchFor(issue), "--state", "merged", "--json", "number,headRefOid"], repoRoot);
  if (r.status !== 0) return { state: "UNREADABLE" };
  let list;
  try { list = JSON.parse(r.stdout || "[]"); } catch { return { state: "UNREADABLE" }; }
  if (!Array.isArray(list)) return { state: "UNREADABLE" };
  if (list.length === 0) return { state: "NONE" };
  if (list.length > 1) return { state: "AMBIGUOUS", count: list.length };
  const [pr] = list;
  return Number.isSafeInteger(pr.number) && /^[0-9a-f]{40}$/.test(pr.headRefOid ?? "") ? { state: "MERGED", number: pr.number, headSha: pr.headRefOid } : { state: "UNREADABLE" };
}

/** Is `runId` part of the lineage of the issue's current guard run (the run itself or a predecessor it adopted)? */
function inLineage(stateDb, issue, runId) {
  const row = getRun(stateDb, issue);
  if (!row) return false;
  return row.run_id === runId || transfersFor(stateDb, issue).some((t) => t.from_run_id === runId || t.to_run_id === runId);
}

/**
 * @param {{ repoRoot: string, stateDb: import("node:sqlite").DatabaseSync, issue?: number, exec?: Function, capture?: typeof captureRetrospective, openLearning?: Function }} o
 * @returns per-run outcomes plus a coverage summary; never throws.
 */
export function finalizeRuns({ repoRoot, stateDb, issue, exec = defaultExec, capture = (input, options) => captureRetrospective(input, { ...options, exec }), openLearning = openLearningDb }) {
  let repo;
  let learning;
  try {
    repo = repoSlug();
    learning = openLearning(repoRoot);
  } catch {
    return { ok: false, code: "LEARNING_UNAVAILABLE", captureComplete: false, retainEvidence: true, runs: [] };
  }
  const runs = [];
  try {
    const rows = learning.prepare(`SELECT r.run_id AS runId, r.issue, (o.run_id IS NOT NULL) AS observed
      FROM learning_runs r LEFT JOIN observations o ON o.repo = r.repo AND o.run_id = r.run_id AND o.issue = r.issue
      WHERE r.repo = ? ${issue === undefined ? "" : "AND r.issue = ?"} ORDER BY r.issue, r.rowid`).all(...(issue === undefined ? [repo] : [repo, issue]));
    // Only the newest registration per issue can be finalized from issue-level receipts; older
    // unobserved ones stay unknown rather than being credited with another attempt's outcome.
    const newest = new Map(rows.map((r) => [r.issue, r.runId]));
    const gh = new Map();
    for (const row of rows) {
      const base = { runId: row.runId, issue: row.issue };
      if (row.observed) { runs.push({ ...base, status: "ALREADY_OBSERVED" }); continue; }
      if (newest.get(row.issue) !== row.runId) { runs.push({ ...base, status: "SUPERSEDED_UNOBSERVED", detail: "a later registration exists for this issue; the outcome of this attempt is unknown" }); continue; }
      if (!inLineage(stateDb, row.issue, row.runId)) { runs.push({ ...base, status: "UNCORRELATED", detail: "the registered run is not in the issue's guard run lineage" }); continue; }
      if (!gh.has(row.issue)) gh.set(row.issue, mergedPr(exec, repoRoot, row.issue));
      const merged = gh.get(row.issue);
      const guard = getRun(stateDb, row.issue);
      let input;
      if (merged.state === "MERGED") {
        input = { schemaVersion: 1, runId: row.runId, issue: row.issue, headSha: merged.headSha, phase: "terminal", outcome: "merged", pr: merged.number,
          evidence: [{ kind: "github", digest: sha(`${repo}#${merged.number}@${merged.headSha}`) }], findings: [], notes: [], nextAction: { kind: "none", component: null } };
      } else if (merged.state === "AMBIGUOUS" || merged.state === "UNREADABLE") {
        runs.push({ ...base, status: merged.state === "AMBIGUOUS" ? "AMBIGUOUS" : "SOURCE_UNREADABLE", detail: merged.state === "AMBIGUOUS" ? `${merged.count} merged PRs for the issue branch` : "GitHub could not be read; nothing recorded" });
        continue;
      } else if (guard?.state === "FAILED") {
        input = { schemaVersion: 1, runId: row.runId, issue: row.issue, headSha: null, phase: "terminal", outcome: "failed", pr: null,
          evidence: [{ kind: "guard", digest: sha(`guard:${repo}:${row.issue}:${row.runId}:FAILED`) }], findings: [], notes: [], nextAction: { kind: "none", component: null } };
      } else {
        runs.push({ ...base, status: "PENDING", detail: `no merged PR and guard state ${guard?.state ?? "absent"} is not a verified terminal outcome` });
        continue;
      }
      const receipt = capture(input, { repoRoot });
      runs.push({ ...base, status: receipt.ok ? (receipt.code === "RETROSPECTIVE_RECORDED" ? "FINALIZED" : "PENDING") : "CAPTURE_INCOMPLETE", outcome: input.outcome, code: receipt.code ?? null, captureComplete: receipt.captureComplete === true, retryFile: receipt.retryFile ?? null, verification: receipt.verification?.source ?? null });
    }
  } catch (error) {
    return { ok: false, code: "FINALIZE_FAILED", reason: String(error?.message ?? error).replace(/\s+/g, " ").slice(0, 200), captureComplete: false, retainEvidence: true, runs };
  } finally {
    try { learning.close(); } catch { /* best-effort */ }
  }
  const count = (s) => runs.filter((r) => r.status === s).length;
  const incomplete = runs.some((r) => ["CAPTURE_INCOMPLETE", "SOURCE_UNREADABLE"].includes(r.status));
  return {
    ok: !incomplete, authorizes: false, repo, runs,
    coverage: { registered: runs.length, observed: count("ALREADY_OBSERVED") + count("FINALIZED"), finalizedNow: count("FINALIZED"), pending: count("PENDING"), unknown: count("SUPERSEDED_UNOBSERVED") + count("UNCORRELATED") + count("AMBIGUOUS") + count("SOURCE_UNREADABLE") + count("CAPTURE_INCOMPLETE") },
    note: "Automatic capture records verified outcome only; it invents no findings, durations or costs. Retry with the same command: it is idempotent.",
    captureComplete: !incomplete, retainEvidence: incomplete,
  };
}

/**
 * Register guard runs that were claimed before automatic registration existed (or through another path).
 * The guard's own run table is the authority for identity; the package version those runs executed under
 * is unknowable, so it is recorded as "unknown" rather than guessed. Idempotent and evidence-only.
 */
export function registerExistingRuns({ repoRoot, stateDb, openLearning = openLearningDb }) {
  let learning;
  try { learning = openLearning(repoRoot); } catch { return { ok: false, code: "LEARNING_UNAVAILABLE" }; }
  try {
    const repo = repoSlug();
    const registered = new Set(learning.prepare("SELECT run_id FROM learning_runs WHERE repo = ?").all(repo).map((r) => r.run_id));
    const runs = stateDb.prepare("SELECT issue, run_id FROM runs WHERE run_id IS NOT NULL ORDER BY issue").all();
    const added = [];
    const skipped = [];
    const insert = learning.prepare("INSERT INTO learning_runs(repo,run_id,issue,package_version,workflow,review_mode) VALUES(?,?,?,?,?,?)");
    // A run id shared by several issues (older fleets reused the fleet-wide id) cannot identify one issue-run:
    // registering any of them would be a guess, so every holder of a shared id is skipped.
    const holders = new Map();
    for (const r of runs) holders.set(r.run_id, (holders.get(r.run_id) ?? 0) + 1);
    learning.exec("BEGIN IMMEDIATE");
    for (const r of runs) {
      if (registered.has(r.run_id)) continue;
      if (holders.get(r.run_id) > 1) { skipped.push({ issue: r.issue, reason: "run id is shared by several issues, so it cannot identify one issue-run" }); continue; }
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(r.run_id)) { skipped.push({ issue: r.issue, reason: "run id is not a valid stable id" }); continue; }
      insert.run(repo, r.run_id, r.issue, "unknown", "unknown", "unknown");
      added.push({ issue: r.issue, runId: r.run_id });
    }
    learning.exec("COMMIT");
    return { ok: true, authorizes: false, added, skipped, alreadyRegistered: registered.size,
      note: "Backfilled from the guard run table with package version unknown. Only each issue's current run is known; earlier runs and receipts that were never recorded cannot be recovered. Run finalize-learning next to capture verified outcomes." };
  } catch (error) {
    try { learning.exec("ROLLBACK"); } catch { /* no open transaction */ }
    // Name the failure (sanitized, bounded) so an operator is not left with an opaque code.
    return { ok: false, code: "REGISTER_FAILED", reason: String(error?.message ?? error).replace(/\s+/g, " ").slice(0, 200) };
  } finally { try { learning.close(); } catch { /* best effort */ } }
}
