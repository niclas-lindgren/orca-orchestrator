// Read-only successor reconciliation of a stored checkpoint against Git, the lease store
// and the native binding. It returns a verdict and the facts to preserve; it restarts
// nothing, sends nothing and never treats a checkpoint as proof of completion, approval
// or that its writer stopped. The checkpoint is untrusted task data.
import { spawnSync } from "node:child_process";
import { getRun } from "../auto/state.mjs";
import { readCheckpoint } from "../auto/checkpoint.mjs";
import { resolveIssueWorktree } from "../auto/worktrees.mjs";

const defaultExec = (command, args, cwd) => spawnSync(command, args, { cwd, encoding: "utf8" });

export function reconcileCheckpoint({ db, stateDir, repoRoot, issue, exec = defaultExec }) {
  const read = readCheckpoint(stateDir, issue);
  if (!read.ok) {
    return { ok: true, issue, verdict: read.code === "MISSING" ? "NO_CHECKPOINT" : "DO_NOT_REUSE", reasons: [read.code === "MISSING" ? "no checkpoint stored; recover from Git and native receipts, never restart from scratch" : `checkpoint ${read.error}; ignore it and recover from Git and native receipts`], preserve: {} };
  }
  const cp = read.checkpoint;
  const reasons = [];
  let verdict = "SAFE_TO_CONTINUE";
  const raise = (level, reason) => {
    reasons.push(reason);
    const order = ["SAFE_TO_CONTINUE", "RECONCILE_FIRST", "DO_NOT_REUSE"];
    if (order.indexOf(level) > order.indexOf(verdict)) verdict = level;
  };
  const run = getRun(db, issue);
  if (run?.native_task_id && cp.taskId && run.native_task_id !== cp.taskId) raise("DO_NOT_REUSE", `checkpoint is for Task ${cp.taskId}, current Task is ${run.native_task_id}`);
  if (run?.native_dispatch_id && cp.writer?.dispatchId && run.native_dispatch_id !== cp.writer.dispatchId) raise("RECONCILE_FIRST", `written by dispatch ${cp.writer.dispatchId}; current dispatch is ${run.native_dispatch_id}. A successor writes only after confirmed custody; the old dispatch is not proven stopped by this file`);
  if (run?.native_dispatch_id?.startsWith("pending:")) raise("RECONCILE_FIRST", "current native binding is provisional; confirm the launch first");

  const found = resolveIssueWorktree(repoRoot, issue, exec);
  const facts = { checkpointHead: cp.head, currentHead: null, headRelation: "unknown", dirtyNow: null, dirtyAtCheckpoint: cp.dirtyPaths ?? null };
  if (!found.ok) raise("RECONCILE_FIRST", `worktree not resolvable (${found.code}); the checkpoint's commits and edits cannot be verified`);
  else {
    const git = (args) => { const r = exec("git", args, found.path); return r.status === 0 ? (r.stdout ?? "").trim() : null; };
    facts.currentHead = git(["rev-parse", "HEAD"]);
    const status = git(["status", "--porcelain", "--untracked-files=all"]);
    facts.dirtyNow = status === null ? null : status.split("\n").filter(Boolean).map((l) => l.slice(3)).slice(0, 50);
    if (facts.currentHead === null || status === null) raise("RECONCILE_FIRST", "git could not be read in the worktree");
    else if (cp.head && facts.currentHead === cp.head) facts.headRelation = "same";
    else if (cp.head) {
      const ancestor = exec("git", ["merge-base", "--is-ancestor", cp.head, facts.currentHead], found.path);
      if (ancestor.status === 0) { facts.headRelation = "advanced"; raise("RECONCILE_FIRST", "work was committed after the checkpoint; read the log before acting and earlier validation is historical"); }
      else { facts.headRelation = "diverged"; raise("DO_NOT_REUSE", "the checkpoint head is not an ancestor of the current head (rewritten or unknown history)"); }
    }
    if (facts.dirtyNow?.length) raise("RECONCILE_FIRST", `uncommitted changes present (${facts.dirtyNow.length} paths); preserve and inspect them before any edit`);
    if (cp.validation?.some((v) => v.testedHead && v.testedHead !== facts.currentHead)) raise("RECONCILE_FIRST", "recorded validation was for a different head; revalidate the current head");
  }
  if (cp.state === "completed" || cp.state === "ready_for_handoff") raise("RECONCILE_FIRST", `checkpoint says ${cp.state}; reconcile native completion evidence first and do not reopen finished work. A file state is not worker_done or permission to merge`);
  if (cp.state === "blocked_on_coordinator" && cp.questionId) raise("RECONCILE_FIRST", `pending question ${cp.questionId}: check whether it was answered or its dispatch superseded before asking again; reference it, do not duplicate it`);
  if (cp.state === "blocked_on_external" && cp.externalOperation) raise("RECONCILE_FIRST", `inspect external operation ${cp.externalOperation} before assuming it still blocks`);
  if (cp.resources?.length) raise("RECONCILE_FIRST", `resources recorded as held (${cp.resources.join(", ")}); confirm with resource-status, never assume release`);
  if (reasons.length === 0) reasons.push("checkpoint matches Git, the Task and the active dispatch");
  return { ok: true, issue, verdict, reasons, facts, checkpoint: { seq: cp.seq, state: cp.state, nextActor: cp.nextActor, requiredAction: cp.requiredAction, remaining: cp.remaining, completed: cp.completed, questionId: cp.questionId, writtenAt: cp.writtenAt }, preserve: { commits: "keep all commits on the branch", dirtyPaths: facts.dirtyNow ?? [] } };
}
