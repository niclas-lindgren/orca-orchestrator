// Best-effort mirror of delivery progress into native Orca workspace metadata (board status and linked PR),
// so the sidebar shows where an issue is without a second state store. It is evidence for humans only: it
// never gates, never changes a guard verdict, and a failure is reported, not retried or escalated.
// `--comment` is deliberately never set: it replaces a person's own note.
import { spawnSync } from "node:child_process";
import { resolveIssueWorktree } from "../auto/worktrees.mjs";

/** @type {(command: string, args: string[], cwd: string) => { status: number | null, stdout: string, stderr: string }} */
const defaultExec = (command, args, cwd) => spawnSync(command, args, { cwd, encoding: "utf8" });

// Orca's default board status ids. A custom board may lack one; the failure is reported and ignored.
export const STATUS = Object.freeze({ inProgress: "in-progress", inReview: "in-review", completed: "completed" });

export function markWorkspace({ repoRoot, issue, status, pr, exec = defaultExec }) {
  try {
    if (!status && !pr) return { updated: false, code: "NOTHING_TO_SET" };
    const found = resolveIssueWorktree(repoRoot, issue, exec);
    if (!found.ok) return { updated: false, code: found.code, detail: found.error };
    const args = ["worktree", "set", "--worktree", `path:${found.path}`, ...(status ? ["--workspace-status", status] : []), ...(pr ? ["--pr", String(pr)] : []), "--json"];
    const r = exec(process.env.ORCA_CLI_COMMAND || "orca", args, repoRoot);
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
