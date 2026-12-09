// Operator controls for a fleet wave, in the shared core so the Pi/Claude adapters and
// a future native panel call the same code. Nothing here is a scheduler or a worker
// lifecycle: it never starts, stops, deletes, merges or retries anything.
//   preflight  read-only dependency/eligibility check of an explicit issue set, with a
//              plan id so a client can detect a stale view before it acts. It is NOT
//              authorization: claim, auth-check, review and merge gates still apply.
//   control    pause/resume NEW dispatch with an optimistic revision (stale clients are
//              refused). Pausing stops no running worker; it only makes claim and
//              dispatch refuse, exactly like `auto pause`.
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getRun } from "../auto/state.mjs";
import { blockersOf } from "./dispatcher.mjs";
import { nextAction } from "./next-action.mjs";

export const MAX_WAVE = 3;
const controlFile = (stateDir) => join(stateDir, "fleet-control.json");
const logFile = (stateDir) => join(stateDir, "fleet-control.log");

function json(exec, command, args, cwd) {
  const r = exec(command, args, cwd);
  if (r.status !== 0) return { ok: false, error: (r.stderr || r.stdout || "").trim().slice(0, 200) };
  try { return { ok: true, value: JSON.parse(r.stdout) }; } catch { return { ok: false, error: "non-JSON output" }; }
}

/** @param {{ repoRoot: string, stateDir: string, issues: number[], db: import("node:sqlite").DatabaseSync, exec: Function, now?: number, expectPlanId?: string }} o */
export function preflight({ repoRoot, stateDir, issues, db, exec, now = Date.now(), expectPlanId }) {
  const unique = [...new Set(issues)];
  if (!unique.length || unique.some((n) => !Number.isInteger(n) || n <= 0)) return { ok: false, code: "INVALID_ARGS", error: "--issues must be positive integers" };
  if (unique.length !== issues.length) return { ok: false, code: "INVALID_ARGS", error: "--issues contains duplicates" };
  const wave = [];
  for (const issue of unique) {
    const problems = [];
    const view = json(exec, "gh", ["issue", "view", String(issue), "--json", "number,title,state,labels,body"], repoRoot);
    if (!view.ok) {
      wave.push({ issue, eligible: false, problems: [`issue unreadable: ${view.error}`], operation: "STOP" });
      continue;
    }
    const labels = (view.value.labels ?? []).map((l) => (typeof l === "string" ? l : l.name)).sort();
    if (view.value.state !== "OPEN") problems.push(`issue is ${view.value.state}`);
    const blockers = blockersOf(view.value.body).sort((a, b) => a - b);
    const openBlockers = blockers.filter((dep) => {
      const b = json(exec, "gh", ["issue", "view", String(dep), "--json", "state"], repoRoot);
      return !b.ok || b.value.state !== "CLOSED";
    });
    if (openBlockers.length) problems.push(`open or unreadable dependencies: ${openBlockers.map((n) => `#${n}`).join(", ")}`);
    if (unique.some((other) => other !== issue && openBlockers.includes(other))) problems.push("depends on another issue in this wave; deliver it first, not concurrently");
    const next = nextAction({ repoRoot, issue, db, stateDir, exec, now });
    if (next.operation !== "CLAIM_AND_LAUNCH") problems.push(`not a fresh start: ${next.operation} (${next.basis})`);
    const run = getRun(db, issue);
    wave.push({
      issue, title: view.value.title, labels, blockers, openBlockers, operation: next.operation, basis: next.basis,
      lease: run ? { state: run.state, runId: run.run_id, owner: run.owner } : null,
      // Authority is checked per issue at claim time by `auto auth-check`; this only says it still must be.
      authorityCheckRequired: true,
      eligible: problems.length === 0, problems,
    });
  }
  const waveProblems = [];
  if (unique.length > MAX_WAVE) waveProblems.push(`wave of ${unique.length} exceeds the fleet maximum of ${MAX_WAVE}`);
  const control = readControl(stateDir);
  if (control.paused) waveProblems.push("new dispatch is paused");
  const basis = JSON.stringify({ wave: wave.map(({ issue, eligible, operation, openBlockers, lease }) => ({ issue, eligible, operation, openBlockers, lease: lease && lease.runId })), waveProblems });
  const planId = createHash("sha256").update(basis).digest("hex").slice(0, 16);
  return {
    ok: true, authorizes: false, planId,
    stale: expectPlanId === undefined ? null : expectPlanId !== planId,
    ready: waveProblems.length === 0 && wave.every((w) => w.eligible),
    waveProblems, wave, control,
    note: "Preflight is advisory. Claim, auth-check, fresh review, exact-head verification and merge gates are still required per issue.",
  };
}

export function readControl(stateDir) {
  let stored = { revision: 0, paused: false };
  try { stored = JSON.parse(readFileSync(controlFile(stateDir), "utf8")); } catch { /* absent or unreadable: derive from the pause file */ }
  let flag = false;
  try { readFileSync(join(stateDir, "PAUSED")); flag = true; } catch { /* not paused */ }
  // The pause file is authoritative for enforcement (claim/dispatch read it); a mismatch is reported, never hidden.
  return { revision: Number.isInteger(stored.revision) ? stored.revision : 0, paused: flag, by: stored.by ?? null, reason: stored.reason ?? null, at: stored.at ?? null, inconsistent: flag !== Boolean(stored.paused) };
}

function withLock(stateDir, fn) {
  mkdirSync(stateDir, { recursive: true });
  const lock = join(stateDir, "fleet-control.lock");
  let fd;
  try { fd = openSync(lock, "wx"); } catch { return { ok: false, code: "CONTROL_BUSY", error: "another coordinator is changing the control state; re-read and retry" }; }
  try { return fn(); } finally { closeSync(fd); rmSync(lock, { force: true }); }
}

/** Pause or resume NEW dispatch with an optimistic revision. Receipts append to fleet-control.log. */
export function control({ stateDir, action, expectRevision, by, reason = null, now = Date.now() }) {
  if (!["pause", "resume", "status"].includes(action)) return { ok: false, code: "INVALID_ARGS", error: "--action must be pause, resume or status" };
  if (action === "status") return { ok: true, control: readControl(stateDir) };
  if (!Number.isInteger(expectRevision) || expectRevision < 0) return { ok: false, code: "INVALID_ARGS", error: "--expect-revision must be a non-negative integer read from status" };
  if (!by) return { ok: false, code: "INVALID_ARGS", error: "--by must name the operator or coordinator" };
  return withLock(stateDir, () => {
    const current = readControl(stateDir);
    if (current.revision !== expectRevision) return { ok: false, code: "STALE_CLIENT", current };
    const wantPaused = action === "pause";
    if (current.paused === wantPaused && !current.inconsistent) return { ok: true, already: true, control: current, effect: effectOf(action) };
    const next = { revision: current.revision + 1, paused: wantPaused, by, reason, at: new Date(now).toISOString() };
    // Enforcement first (the file claim/dispatch read), then the record; a crash between them is reported as inconsistent.
    if (wantPaused) writeFileSync(join(stateDir, "PAUSED"), `${next.at}\n`);
    else rmSync(join(stateDir, "PAUSED"), { force: true });
    const tmp = `${controlFile(stateDir)}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next)}\n`);
    renameSync(tmp, controlFile(stateDir));
    appendFileSync(logFile(stateDir), `${JSON.stringify({ ...next, action, from: current.revision })}\n`);
    return { ok: true, already: false, control: { ...next, inconsistent: false }, effect: effectOf(action) };
  });
}

const effectOf = (action) => action === "pause"
  ? "New claims and dispatch refuse. No running worker was stopped, nothing was deleted or merged; existing leases and workers continue."
  : "New claims and dispatch may proceed. Nothing was started, retried or resumed automatically.";

/**
 * Explicit, plan-bound start of a wave: re-runs preflight, refuses a stale plan, a pause, an unready wave or a
 * constrained host, then claims each issue lease under `owner` with run id `<prefix>-<issue>`. All-or-nothing:
 * a refused claim releases only the claims this call made. It launches NO worker; native Orca does that,
 * through the normal claim-bound launch checks. Claiming is not authority to merge or to skip any gate.
 */
export function startWave({ repoRoot, stateDir, issues, expectPlanId, owner, runPrefix, db, exec, now = Date.now(), admitFn, claim, release }) {
  if (!expectPlanId) return { ok: false, code: "INVALID_ARGS", error: "--plan-id from a fleet-preflight is required" };
  if (!owner || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(runPrefix ?? "")) return { ok: false, code: "INVALID_ARGS", error: "--owner and a lowercase --run-prefix are required" };
  if (readControl(stateDir).paused) return { ok: false, code: "PAUSED", error: "new dispatch is paused" };
  const plan = preflight({ repoRoot, stateDir, issues, db, exec, now, expectPlanId });
  if (!plan.ok) return plan;
  if (plan.stale) return { ok: false, code: "STALE_PLAN", error: "the wave changed since the preflight the operator saw; re-run fleet-preflight and review it", planId: plan.planId };
  if (!plan.ready) return { ok: false, code: "NOT_READY", waveProblems: plan.waveProblems, wave: plan.wave.filter((w) => !w.eligible).map(({ issue, problems }) => ({ issue, problems })) };
  const admission = admitFn({ kind: "worker" });
  if (admission.decision !== "ADMIT") return { ok: false, code: "HOST_CONSTRAINED", admission: { decision: admission.decision, reasons: admission.reasons } };
  const claimed = [];
  for (const issue of plan.wave.map((w) => w.issue)) {
    const runId = `${runPrefix}-${issue}`;
    const r = claim({ issue, owner, runId });
    if (!r.ok) {
      for (const c of claimed) release(c);
      return { ok: false, code: "CLAIM_REFUSED", issue, refusal: r.code ?? "UNKNOWN", releasedEarlierClaims: claimed.map((c) => c.issue) };
    }
    claimed.push({ issue, owner, runId });
  }
  return {
    ok: true, authorizes: false, planId: plan.planId, claimed,
    next: "Launch one native Orca worker per claimed issue through the normal launch-check and worker-start flow, then bind each dispatch. No worker was started and no gate was waived.",
  };
}
