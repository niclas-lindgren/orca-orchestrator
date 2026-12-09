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
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { getRun, isPaused, renewLease } from "../auto/state.mjs";
import { classifyWorker, nativeNext, workerIsIn, workspaceOf } from "./workers.mjs";

export const MAX_CUSTODY_MS = 8 * 60 * 60_000;
export const MAX_TTL_MS = 60 * 60_000;
const TERMINAL = ["COMPLETE", "PARKED", "FAILED", "NEEDS_DECISION"];

/** @type {(command: string, args: string[], cwd: string) => { status: number | null, stdout: string, stderr: string }} */
const defaultExec = (command, args, cwd) => spawnSync(command, args, { cwd, encoding: "utf8" });

/**
 * @param {{ repoRoot: string, issue: number, owner: string, runId: string, db: import("node:sqlite").DatabaseSync, stateDir: string,
 *   exec?: typeof defaultExec, now?: number, ttlMs?: number, maxCustodyMs?: number, pathExists?: (p: string) => boolean }} o
 */
export function supervise({ repoRoot, issue, owner, runId, db, stateDir, exec = defaultExec, now = Date.now(), ttlMs = 30 * 60_000, maxCustodyMs = MAX_CUSTODY_MS, pathExists = existsSync }) {
  const stop = (code, detail, extra = {}) => ({ ok: true, renewed: false, issue, code, detail, ...extra });
  if (!(ttlMs > 0) || ttlMs > MAX_TTL_MS) return { ok: false, renewed: false, issue, code: "INVALID_ARGS", detail: `ttl must be within (0, ${MAX_TTL_MS / 60_000}] minutes` };
  const run = getRun(db, issue);
  if (!run || run.owner !== owner || run.run_id !== runId) return stop("LEASE_NOT_HELD", "the lease is not held by this owner/run; a supervisor never takes custody");
  if (run.lease_expires_at === null || run.lease_expires_at <= now) return stop("LEASE_LAPSED", "the lease already lapsed; adopt it deliberately, do not revive it");
  if (TERMINAL.includes(run.state)) return stop("RUN_TERMINAL", `run is ${run.state}; nothing to keep alive`);
  if (isPaused(stateDir)) return stop("PAUSED", "operator pause is set; custody is not extended");
  if (!run.native_dispatch_id) return stop("NO_CUSTODY_EVIDENCE", "no native worker is bound; the coordinator renews its own lease");
  if (run.native_dispatch_id.startsWith("pending:")) return stop("BINDING_PROVISIONAL", "the native launch is not confirmed; custody is not extended on a guess");
  if (run.native_bound_at !== null && now - run.native_bound_at > maxCustodyMs) {
    return stop("CUSTODY_CEILING", `bound for more than ${Math.round(maxCustodyMs / 60_000)} minutes; a person must re-authorize continued custody`);
  }
  const listed = exec("orca", ["orchestration", "worker-list", "--include-remote", "--json"], repoRoot);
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
  const renewed = renewLease(db, { issue, owner, runId, ttlMs, now });
  if (!renewed.ok) return stop(renewed.code ?? "LEASE_LOST", "renewal was refused by the lease store");
  return { ok: true, renewed: true, issue, code: "RENEWED", dispatchId: run.native_dispatch_id, leaseExpiresAt: renewed.run.lease_expires_at, custodySinceMs: run.native_bound_at === null ? null : now - run.native_bound_at };
}
