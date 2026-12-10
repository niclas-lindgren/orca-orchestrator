// Best-effort mirror of delivery progress into native Orca workspace metadata (board status and linked PR),
// so the sidebar shows where an issue is without a second state store. It is evidence for humans only: it
// never gates, never changes a guard verdict, and a failure is reported, not retried or escalated.
// `--comment` is deliberately never set: it replaces a person's own note.
import { spawnSync } from "node:child_process";
import { resolveIssueWorktree } from "../auto/worktrees.mjs";

/** @typedef {{ timeoutMs?: number }} ExecOptions */
/** @type {(command: string, args: string[], cwd: string, options?: ExecOptions) => { status: number | null, stdout: string, stderr: string, error?: { code?: string }, signal?: string | null }} */
export const boundedExec = (command, args, cwd, options) =>
  spawnSync(command, args, { cwd, encoding: "utf8", maxBuffer: 1024 * 1024, ...(options?.timeoutMs ? { timeout: options.timeoutMs } : {}) });
const defaultExec = boundedExec;

// A best-effort native call must not hold a guarded receipt hostage: it is bounded, and a timeout is just
// "native evidence unavailable".
export const NATIVE_CALL_TIMEOUT_MS = 8_000;
export const timedOut = (r) => r?.error?.code === "ETIMEDOUT" || (r?.status === null && Boolean(r?.signal));

// Orca's default board status ids. A custom board may lack one; the failure is reported and ignored.
export const STATUS = Object.freeze({ inProgress: "in-progress", inReview: "in-review", completed: "completed" });

/**
 * `stillHolds` is required and is re-evaluated at the last possible point, after worktree discovery and
 * immediately before the write: a coordinator that lost its lease after the guarded operation must not publish
 * stale state over its successor's. It narrows the race but cannot make the external call atomic with the
 * check: Orca offers no conditional workspace update, so the board is an advisory, eventually consistent
 * projection, not a fenced record.
 */
export function markWorkspace({ repoRoot, issue, status, pr, exec = defaultExec, stillHolds }) {
  try {
    if (!status && !pr) return { updated: false, code: "NOTHING_TO_SET" };
    if (typeof stillHolds !== "function") return { updated: false, code: "LEASE_CHECK_REQUIRED", detail: "the board is only updated under a lease check" };
    const leaseLost = { updated: false, code: "LEASE_NOT_HELD", detail: "the issue lease changed after the guarded operation; the board was not touched" };
    if (!stillHolds()) return leaseLost;
    const found = resolveIssueWorktree(repoRoot, issue, exec);
    if (!found.ok) return { updated: false, code: found.code, detail: found.error };
    // Re-check after the Git lookup: the check must sit immediately before the native write.
    if (!stillHolds()) return leaseLost;
    const args = ["worktree", "set", "--worktree", `path:${found.path}`, ...(status ? ["--workspace-status", status] : []), ...(pr ? ["--pr", String(pr)] : []), "--json"];
    const r = exec(process.env.ORCA_CLI_COMMAND || "orca", args, repoRoot, { timeoutMs: NATIVE_CALL_TIMEOUT_MS });
    if (timedOut(r)) return { updated: false, code: "ORCA_SET_TIMEOUT", detail: `orca worktree set did not answer within ${NATIVE_CALL_TIMEOUT_MS} ms; the guarded result is unchanged` };
    let body = null;
    try { body = JSON.parse(r.stdout || "{}"); } catch { /* reported below */ }
    if (r.status !== 0 || body?.ok !== true) {
      return { updated: false, code: body?.error?.code ?? "ORCA_SET_FAILED", detail: String(body?.error?.message ?? r.stderr ?? "").trim().slice(0, 200) };
    }
    return { updated: true, ...(status ? { status } : {}), ...(pr ? { pr } : {}) };
  } catch (error) {
    return { updated: false, code: "WORKSPACE_MARK_ERROR", detail: String(error?.message ?? error).slice(0, 200) };
  }
}
