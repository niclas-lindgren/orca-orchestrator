// One deterministic supervision wake for one issue, run on the execution host by a
// timer or native event, not by an LLM polling loop. It decides whether the lease
// may be renewed and renews at most once. Renewal is bounded to authorized, live,
// verified custody; anything else stops without mutating:
//   - paused, lost, expired or foreign lease: never revived or taken over
//   - no confirmed native binding: no evidence of custody, nothing to keep alive
//   - worker unverifiable or exited: silence is not exit and exit is not custody
//   - worker not in a worktree on this host: another host owns supervision
//   - custody older than the ceiling: a person must re-authorize it
// It never unbinds, releases, transitions, merges or starts anything; the owner and
// run id fence it, so an adopted or handed-over run cannot be renewed by a stale supervisor.
//
// Wake/yield continuation: after renewing a lease, the coordinator should inspect
// native state (next-action, resume-report) and check for pending actions. This module
// reports what pending observations should be checked, not what actions to take.
// The coordinator must reconcile the next action decision independently before
// proceeding to delivery steps. This diagnosis prevents stalls where the coordinator
// needs prompting to resume authorized work after a review completes or a worker
// finishes.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { getRun, isPaused, renewLease } from "../auto/state.mjs";
import { classifyWorker, nativeNext, workerIsIn, workspaceOf } from "./workers.mjs";

export const MAX_CUSTODY_MS = 8 * 60 * 60_000;
export const MAX_TTL_MS = 60 * 60_000;
const TERMINAL = ["COMPLETE", "PARKED", "FAILED", "NEEDS_DECISION"];

/** @type {(command: string, args: string[], cwd: string) => { status: number | null, stdout: string, stderr: string }} */
const defaultExec = (command, args, cwd) => spawnSync(process.env.ORCA_CLI_COMMAND || command, args, { cwd, encoding: "utf8", timeout: 8_000 });

/**
 * Traces representative stalled runs from local evidence for diagnosis.
 * Returns sample counts of what causes coordinators to need prompting.
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {number} now
 */
function diagnoseStalls(db, now, maxCustodyMs) {
  const report = {
    totalStalled: 0,
    byReason: {},
    details: [],
  };
  // Local evidence only: an active binding or an old lease alone does not prove
  // a stalled coordinator. Count recorded blockers and exceeded custody ceilings.
  const rows = db.prepare(`SELECT issue, owner, state, native_dispatch_id, native_bound_at, stop_reason
                           FROM runs WHERE lease_expires_at > ? AND state IN ('CLAIMED', 'STARTED') AND native_dispatch_id IS NOT NULL`).all(now);
  for (const r of rows) {
    const ageMs = Number.isSafeInteger(r.native_bound_at) && now >= r.native_bound_at ? now - r.native_bound_at : null;
    const exceeded = ageMs !== null && ageMs > maxCustodyMs && !r.native_dispatch_id.startsWith("pending:");
    const reason = r.stop_reason ? r.stop_reason.toLowerCase().replace(/\s+/g, "_") : exceeded ? "custody_ceiling_exceeded" : null;
    if (!reason) continue;
    report.byReason[reason] = (report.byReason[reason] ?? 0) + 1;
    report.details.push({ issue: r.issue, owner: r.owner, state: r.state, dispatchId: r.native_dispatch_id, ageHours: ageMs === null ? null : Math.round(ageMs / 3_600_000), stopReason: r.stop_reason });
  }
  report.totalStalled = report.details.length;
  return report;
}

/**
 * @param {{ repoRoot: string, issue: number, owner: string, runId: string, db: import("node:sqlite").DatabaseSync, stateDir: string,
 *   exec?: typeof defaultExec, now?: number | (() => number), ttlMs?: number, maxCustodyMs?: number, pathExists?: (p: string) => boolean,
 *   diagnose?: boolean }} o
 */
export function supervise({ repoRoot, issue, owner, runId, db, stateDir, exec = defaultExec, now = Date.now, ttlMs = 30 * 60_000, maxCustodyMs = MAX_CUSTODY_MS, pathExists = existsSync, diagnose = true }) {
  // `now` is a clock function in production (re-read after every external call) or a fixed
  // number injected by tests; a number is never a production snapshot (cli.mjs passes a clock).
  const clock = () => (typeof now === "function" ? now() : now);
  const stop = (code, detail, extra = {}) => ({ ok: true, renewed: false, issue, code, detail, ...extra });
  if (!(ttlMs > 0) || ttlMs > MAX_TTL_MS) return { ok: false, renewed: false, issue, code: "INVALID_ARGS", detail: `ttl must be within (0, ${MAX_TTL_MS / 60_000}] minutes` };
  const at = clock();
  const run = getRun(db, issue);
  if (!run || run.owner !== owner || run.run_id !== runId) return stop("LEASE_NOT_HELD", "the lease is not held by this owner/run; a supervisor never takes custody");
  if (run.lease_expires_at === null || run.lease_expires_at <= at) return stop("LEASE_LAPSED", "the lease already lapsed; adopt it deliberately, do not revive it");
  if (TERMINAL.includes(run.state)) return stop("RUN_TERMINAL", `run is ${run.state}; nothing to keep alive`);
  if (isPaused(stateDir)) return stop("PAUSED", "operator pause is set; custody is not extended");
  if (!run.native_dispatch_id) return stop("NO_CUSTODY_EVIDENCE", "no native worker is bound; the coordinator renews its own lease");
  if (run.native_dispatch_id.startsWith("pending:")) return stop("BINDING_PROVISIONAL", "the native launch is not confirmed; custody is not extended on a guess");
  if (run.native_bound_at !== null && at - run.native_bound_at > maxCustodyMs) {
    return stop("CUSTODY_CEILING", `bound for more than ${Math.round(maxCustodyMs / 60_000)} minutes; a person must re-authorize continued custody`);
  }
  const listed = exec("orca", ["orchestration", "worker-list", "--environment", "local", "--run", run.native_run_id, "--include-remote", "--json"], repoRoot);
  if (listed.status !== 0) return stop("ORCA_UNREADABLE", (listed.stderr || listed.stdout || "").trim().slice(0, 300));
  let rows;
  try {
    const value = JSON.parse(listed.stdout);
    rows = value.result?.workers ?? value.workers;
    if (!Array.isArray(rows)) throw new Error("no worker list");
  } catch {
    return stop("ORCA_UNREADABLE", "worker-list did not return a worker list");
  }
  const worker = rows.find((w) => w.dispatchId === run.native_dispatch_id);
  if (!worker) return stop("WORKER_NOT_LISTED", "Orca lists no worker for the bound dispatch; absence is not proof of exit", { dispatchId: run.native_dispatch_id });
  const klass = classifyWorker(worker);
  if (klass === "unverifiable") return stop("WORKER_UNVERIFIABLE", "Orca cannot prove the worker live or exited; silence is not exit", { dispatchId: run.native_dispatch_id, next: nativeNext(worker) });
  if (klass === "dead") return stop("WORKER_EXITED", "Orca proves the worker exited; custody is not extended for a dead worker", { dispatchId: run.native_dispatch_id, next: nativeNext(worker) });
  // The worker's own workspace, not the stored selector, says where it runs; it must be a path on this host.
  const workspace = String(workspaceOf(worker) ?? "");
  const workerPath = workspace.includes("::") ? workspace.slice(workspace.indexOf("::") + 2) : workspace;
  const selector = String(run.native_worktree ?? "");
  const pinned = selector.startsWith("path:") ? selector.slice(5) : null;
  if (!workerPath.startsWith("/") || !pathExists(workerPath) || (pinned && !workerIsIn(worker, pinned))) {
    return stop("WRONG_HOST", "the worker's worktree is not a path on this execution host or differs from the bound one; another host supervises it");
  }
  // External reads above may have taken arbitrarily long. The store re-reads the lease under its
  // write lock with a fresh clock and re-checks lease liveness, owner/run fencing, the exact binding
  // the worker evidence was gathered for, terminal state, pause and the custody ceiling, so stale
  // evidence cannot renew a lapsed, adopted, rebound, paused or over-ceiling run.
  // Residual: Orca (a separate system) can change the worker between the read and this commit; that
  // race cannot be made atomic here. It is bounded by the TTL and the next wake re-reads liveness.
  const binding = Object.fromEntries(["native_run_id", "native_task_id", "native_dispatch_id", "native_worktree", "native_bound_at"].map((k) => [k, run[k]]));
  const renewed = renewLease(db, { issue, owner, runId, ttlMs, now: clock, supervision: { binding, stateDir, maxCustodyMs } });
  if (!renewed.ok) {
    const reasons = {
      LEASE_LOST: ["LEASE_LAPSED", "the lease lapsed or changed hands during external checks; adopt it deliberately, do not revive it"],
      BINDING_CHANGED: ["BINDING_CHANGED", "the native binding changed during external checks; worker evidence no longer applies"],
      RUN_TERMINAL: ["RUN_TERMINAL", "run became terminal during external checks; nothing to keep alive"],
      PAUSED: ["PAUSED", "operator pause was set during external checks; custody is not extended"],
      CUSTODY_CEILING: ["CUSTODY_CEILING", "the custody ceiling was reached during external checks; a person must re-authorize"],
    };
    const [code, detail] = reasons[renewed.code] ?? ["LEASE_LOST", "renewal was refused by the lease store"];
    return stop(code, detail);
  }
  const renewedAt = renewed.run.heartbeat_at;
  const stallDiagnosis = diagnose ? diagnoseStalls(db, renewedAt, maxCustodyMs) : null;
  return { ok: true, renewed: true, issue, code: "RENEWED", dispatchId: run.native_dispatch_id, leaseExpiresAt: renewed.run.lease_expires_at, custodySinceMs: run.native_bound_at === null ? null : renewedAt - run.native_bound_at, pendingCheck: `orca next-action --issue ${issue}; orca resume-report --issue ${issue}`, stallDiagnosis };
}