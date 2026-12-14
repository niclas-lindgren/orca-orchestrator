// Read-only resume/handover report for one issue. It joins what the lease store,
// Git, GitHub and native Orca each know, and says which of the resume scenarios
// applies. It starts nothing and changes nothing: the coordinating session acts on
// the recommendation with the commands in `next`.
import { spawnSync } from "node:child_process";
import { peekConfig } from "../config.mjs";
import { getRun, isPaused, ledgerFor, reviewChatsFor, transfersFor } from "../auto/state.mjs";
import { branchFor, resolveIssueWorktree } from "../auto/worktrees.mjs";
import { reconcileCheckpoint } from "./checkpoint-reconcile.mjs";
import { classifyWorker, nativeNext, workerIsIn } from "./workers.mjs";
import { isWorktreeRows, nativeWorkspaceView } from "./native-fleet.mjs";
import { boundedExec, NATIVE_CALL_TIMEOUT_MS, timedOut } from "./workspace-mark.mjs";

/** @type {(command: string, args: string[], cwd: string, options?: { timeoutMs?: number }) => { status: number | null, stdout: string, stderr: string }} */
const defaultExec = (command, args, cwd, options) => boundedExec(command === "orca" ? process.env.ORCA_CLI_COMMAND || "orca" : command, args, cwd, options);

const MAX_LIST = 10;

/**
 * Lines a resumed worker's spec carries so it continues the existing work rather
 * than restarting it. `context` is `report.resumeContext`.
 */
export function resumePreface(context) {
  const lines = ["Resume: this worktree already holds work from an earlier worker or session. Continue from it; do not restart, reset or discard it. Run `git log --oneline` and `git status --short` first."];
  if (context.commitsAheadOfBase?.length) lines.push(`Already committed on the branch (newest first): ${context.commitsAheadOfBase.join("; ")}.`);
  if (context.dirtyPaths?.length) lines.push(`Uncommitted changes present at hand-over: ${context.dirtyPaths.join(", ")}. Review them, then finish or commit them deliberately.`);
  if (context.pr) lines.push(`Pull request #${context.pr.number} (${context.pr.state}) already exists for this branch; pushes update it, do not open another.`);
  if (context.openFindings?.length) lines.push(`Review findings already attempted by an earlier worker (key: attempts): ${context.openFindings.join(", ")}. Do not repeat a fix that did not hold.`);
  return lines;
}

function json(exec, command, args, cwd) {
  const r = exec(command, args, cwd);
  if (r.status !== 0) return { ok: false, error: (r.stderr || r.stdout || "").trim().slice(0, 300) };
  try {
    return { ok: true, value: JSON.parse(r.stdout) };
  } catch {
    return { ok: false, error: "non-JSON output" };
  }
}

function inspectBranch(exec, path, branch, base) {
  const git = (args) => {
    const r = exec("git", args, path);
    return r.status === 0 ? r.stdout.trim() : null;
  };
  const head = git(["rev-parse", "HEAD"]);
  const status = git(["status", "--porcelain", "--untracked-files=all"]);
  const log = git(["log", "--format=%h %s", `${base}..HEAD`]);
  const upstream = git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`]);
  const unpushed = upstream === null ? null : git(["rev-list", "--count", `origin/${branch}..HEAD`]);
  return {
    head,
    readable: head !== null && status !== null,
    dirtyPaths: status ? status.split("\n").map((l) => l.slice(3)).slice(0, MAX_LIST) : [],
    commitsAheadOfBase: log ? log.split("\n").slice(0, MAX_LIST) : [],
    pushed: upstream !== null,
    unpushedCommits: unpushed === null ? null : Number(unpushed),
  };
}

/**
 * @param {{ repoRoot: string, issue: number, db: import("node:sqlite").DatabaseSync, stateDir: string, exec?: typeof defaultExec, now?: number }} options
 */
export function resumeReport({ repoRoot, issue, db, stateDir, exec = defaultExec, now = Date.now() }) {
  const branch = branchFor(issue);
  const errors = [];
  const base = peekConfig()?.defaultBranch ?? "main";
  const run = getRun(db, issue);
  const leaseLive = Boolean(run && run.owner !== null && run.lease_expires_at !== null && run.lease_expires_at > now);
  const binding = run?.native_dispatch_id
    ? { runId: run.native_run_id, taskId: run.native_task_id, dispatchId: run.native_dispatch_id, worktree: run.native_worktree, provisional: run.native_dispatch_id.startsWith("pending:") }
    : null;

  const found = resolveIssueWorktree(repoRoot, issue, exec);
  if (!found.ok && found.code === "WORKTREE_DISCOVERY_FAILED") errors.push(`worktree discovery: ${found.error}`);
  const worktree = found.ok ? { path: found.path, id: null, ...inspectBranch(exec, found.path, branch, base) } : null;
  if (worktree && !worktree.readable) errors.push(`worktree ${worktree.path} is not readable by git`);
  if (worktree) {
    const shown = json(exec, "orca", ["worktree", "show", "--worktree", `path:${worktree.path}`, "--json"], repoRoot);
    const id = shown.ok ? shown.value?.result?.worktree?.id : null;
    worktree.id = typeof id === "string" ? id : null;
  }
  const branchExists = exec("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], repoRoot).status === 0;

  const prList = json(exec, "gh", ["pr", "list", "--head", branch, "--state", "all", "--json", "number,state,headRefOid,isDraft"], repoRoot);
  if (!prList.ok) errors.push(`gh pr list: ${prList.error}`);
  const prs = prList.ok ? prList.value : [];

  const listed = json(exec, "orca", ["orchestration", "worker-list", "--environment", "local", "--include-remote", "--json"], repoRoot);
  if (!listed.ok) errors.push(`orca worker-list: ${listed.error}`);
  const all = listed.ok ? (listed.value.result?.workers ?? listed.value.workers ?? []) : [];
  const workers = all
    .filter((w) => (worktree && workerIsIn(w, worktree.path)) || (binding && w.dispatchId === binding.dispatchId))
    .map((w) => ({ dispatchId: w.dispatchId, taskId: w.taskId ?? null, state: w.state ?? null, liveness: w.liveness ?? null, class: classifyWorker(w), terminalState: w.terminalState ?? null, agent: w.agent ?? null, next: nativeNext(w) }));
  const bound = binding ? workers.find((w) => w.dispatchId === binding.dispatchId) ?? null : null;

  // Orca's own one-call summary of this workspace (read-only evidence; absence is "unknown", not "idle").
  // Informational only: an unreadable summary never adds to `errors` or changes the recommendation.
  let nativeWorkspace = null;
  let nativeWorkspaceError = null;
  if (worktree) {
    const raw = exec("orca", ["worktree", "ps", "--environment", "local", "--json", "--limit", "100"], repoRoot, { timeoutMs: NATIVE_CALL_TIMEOUT_MS });
    if (timedOut(raw)) nativeWorkspaceError = `orca worktree ps did not answer within ${NATIVE_CALL_TIMEOUT_MS} ms`;
    else if (raw.status !== 0) nativeWorkspaceError = String(raw.stderr || raw.stdout || "orca worktree ps failed").trim().slice(0, 200);
    else {
      let rows;
      try { rows = JSON.parse(raw.stdout)?.result?.worktrees; } catch { rows = undefined; }
      if (!isWorktreeRows(rows)) nativeWorkspaceError = "orca worktree ps returned an unexpected shape (no worktrees array); this Orca version may differ";
      else { try { nativeWorkspace = nativeWorkspaceView(rows, worktree.path); } catch { nativeWorkspaceError = "orca worktree ps rows could not be read"; } }
    }
  }

  const ledger = ledgerFor(db, { issue });
  const attempts = {};
  for (const r of ledger) attempts[r.key] = (attempts[r.key] ?? 0) + 1;
  const openFindings = Object.entries(attempts).map(([k, n]) => `${k}: ${n}`).slice(0, MAX_LIST);
  const activePr = prs.find((p) => String(p.state).toUpperCase() === "OPEN") ?? prs[0] ?? null;
  const resumeContext = {
    commitsAheadOfBase: worktree?.commitsAheadOfBase ?? [],
    dirtyPaths: worktree?.dirtyPaths ?? [],
    pr: activePr ? { number: activePr.number, state: String(activePr.state).toLowerCase() } : null,
    openFindings,
  };

  const recommendation = recommend({ run, leaseLive, binding, bound, worktree, branch, branchExists, prs, workers, errors, paused: isPaused(stateDir) });
  return {
    ok: true,
    issue,
    branch,
    recommendation: recommendation.code,
    reason: recommendation.reason,
    next: recommendation.next(worktree, binding),
    lease: run ? { state: run.state, owner: run.owner, runId: run.run_id, live: leaseLive, expiresAt: run.lease_expires_at, expiredFromState: run.expired_from_state, stopReason: run.stop_reason, attempts: run.attempts } : null,
    binding,
    worktree,
    nativeWorkspace,
    ...(nativeWorkspaceError ? { nativeWorkspaceError } : {}),
    branchExists,
    prs,
    workers,
    transfers: run ? transfersFor(db, issue).map(({ kind, from_owner, from_run_id, to_owner, to_run_id, from_state, to_state, recorded_at }) => ({ kind, from_owner, from_run_id, to_owner, to_run_id, from_state, to_state, recorded_at })) : [],
    // Chats opened by earlier runs. Delete each only with the guarded review-delete and its first message; then `auto review-forget`.
    reviewChats: reviewChatsFor(db, issue),
    // Read-only: whether a stored continuation checkpoint can be trusted against Git, Task and dispatch.
    checkpoint: (() => { try { const c = reconcileCheckpoint({ db, stateDir, repoRoot, issue, exec }); return { verdict: c.verdict, reasons: c.reasons, ...(c.checkpoint ? { state: c.checkpoint.state, seq: c.checkpoint.seq } : {}) }; } catch { return { verdict: "DO_NOT_REUSE", reasons: ["checkpoint could not be read"] }; } })(),
    resumeContext,
    specPreface: resumePreface(resumeContext),
    errors,
  };
}

const NATIVE = "ORCA orchestration";
// Orca's own recommendation for this worker, printed unchanged rather than restated.
const native = (worker) => (worker?.next ? [`# Orca next for ${worker.dispatchId}: ${worker.next}`] : []);

// The first matching rule wins; every uncertainty stops before any worker starts.
function recommend({ run, leaseLive, binding, bound, worktree, branch, branchExists, prs, workers, errors, paused }) {
  const none = () => [];
  const merged = prs.some((p) => String(p.state).toUpperCase() === "MERGED");
  if (errors.length) return { code: "UNRELIABLE", reason: "a source could not be read; resolve it and run the report again before acting", next: none };
  if (paused) return { code: "PAUSED", reason: "operator pause is set; claim and adopt refuse", next: none };
  if (run && ["COMPLETE", "PARKED", "NEEDS_DECISION"].includes(run.state)) return { code: "RUN_TERMINAL", reason: `run is ${run.state}${run.stop_reason ? ` (${run.stop_reason})` : ""}; a person must decide`, next: none };
  if (merged) return { code: "CLEANUP", reason: "a pull request for this branch is merged", next: () => ["GUARD orca cleanup --issue <n>"] };
  if (leaseLive) return { code: "LEASE_LIVE", reason: `lease is held by ${run.owner} until expiry; wait, or ask the holder to run \`auto handover\``, next: none };
  // Two separate identities: the issue lease is ours (`adopt`), the native
  // coordinator binding is Orca's (`run-use`). Neither replaces the other.
  const adopt = run
    ? [
        `GUARD auto adopt --issue <n> --owner NEW_OWNER --run NEW_RUN --from-run ${run.run_id} --ttl-min 30`,
        ...(binding?.runId ? [`${NATIVE} run-use --id ${binding.runId} --json  # Orca: bind this coordinator to the existing Run`] : []),
      ]
    : ["GUARD auto claim --issue <n> --owner OWNER --run RUN_ID --ttl-min 30"];
  const live = workers.filter((w) => w.class === "live");
  const unverifiable = workers.filter((w) => w.class === "unverifiable");
  if (unverifiable.length || live.length > 1) {
    return { code: "WORKER_UNVERIFIABLE", reason: "Native worker liveness or custody is ambiguous; inspect and report without sending, retrying or taking over the worktree", next: () => [...unverifiable, ...live].flatMap((w) => [`${NATIVE} worker-show --environment local --dispatch ${w.dispatchId} --json`, `${NATIVE} worker-read --environment local --dispatch ${w.dispatchId}  # context only, not liveness proof`]) };
  }
  if (live.length) {
    return { code: "ATTACH_LIVE_WORKER", reason: "a worker is still running in this worktree; do not start another", next: () => [...adopt, `${NATIVE} worker-show --environment local --dispatch ${live[0].dispatchId} --json`, `${NATIVE} send --environment local --to dispatch:${live[0].dispatchId} --subject resume --body "<new coordinator, current state>"  # only with freshly verified live and idle custody`, ...native(live[0])] };
  }
  if (worktree) {
    const sel = worktree.id ? `id:${worktree.id}` : `path:${worktree.path}`;
    if (binding && bound?.class === "dead" && bound.state === "succeeded") {
      return {
        code: "WORKER_COMPLETED",
        reason: "the bound worker completed successfully; verify its handoff and continue review/merge, or use a native follow-up for justified repairs, never retry a successful Task as a failed start",
        next: () => [...adopt, `${NATIVE} worker-show --dispatch ${binding.dispatchId} --json`, "# Follow skills/orca-fleet/references/resuming-workers.md for review or a justified repair follow-up; do not implement from the coordinator.", ...native(bound)],
      };
    }
    if (binding && bound?.class === "dead") {
      return {
        code: "RESTART_WORKER_ON_SAME_TASK",
        reason: "the bound worker provably exited; retry on the same Task in the existing worktree",
        next: () => [...adopt, `GUARD auto unbind-native --issue <n> --owner NEW_OWNER --run NEW_RUN --dispatch ${binding.dispatchId}`, `GUARD auto bind-native ... --task ${binding.taskId} --dispatch pending:<REQ> --worktree ${sel}`, `GUARD orca launch-check --issue <n> --worktree ${sel}`, `${NATIVE} worker-start --environment local --task ${binding.taskId} --retry-of ${binding.dispatchId} --worktree <LAUNCH_CHECK_SELECTOR> --agent <agent> --retry-request <REQ>  # Task spec is retained; send specPreface as a continuation handoff to the confirmed dispatch`, ...native(bound)],
      };
    }
    if (binding) {
      return { code: "BINDING_UNRESOLVED", reason: "a native binding exists but Orca lists no worker for it; inspect before unbinding", next: () => [`${NATIVE} worker-show --dispatch ${binding.dispatchId} --json`] };
    }
    return {
      code: "LAUNCH_WORKER_IN_EXISTING_WORKTREE",
      reason: "the worktree exists without a known dispatch; reconcile native Tasks and occupancy before any guarded launch",
      next: () => [...adopt, `# Reconcile the existing Run and Task for ${sel}. Follow the fleet provisional binding and launch-check procedure on the exact workspace; use specPreface for continuation.`],
    };
  }
  if (branchExists) {
    return {
      code: "RECREATE_WORKTREE_FOR_BRANCH",
      reason: "the branch exists but no worktree is registered for it; `--branch` alone makes a NEW branch from the default base and leaves this branch's commits behind (verified on Orca 1.4), so pass --base-branch with the same name and check the receipt's branch and head",
      next: () => [
        ...adopt,
        `ORCA worktree create --environment local --name issue-<n> --branch ${branch} --base-branch ${branch} --issue <n> --parent-worktree current --setup inherit --json`,
        `# then confirm result.worktree.branch is refs/heads/${branch} and its head is the branch's last commit; stop if the name is suffixed such as ${branch}-2`,
        "# Worktree creation and dependency setup do not resume an agent. Continue with skills/orca-fleet/references/resuming-workers.md: inspect native Run/Task/dispatch liveness, attach or launch in this exact worktree, and confirm readiness plus the final guard binding. Do not implement from the coordinator; report a blocker if launch cannot be confirmed.",
      ],
    };
  }
  return { code: "START_FRESH", reason: "no worktree, branch, worker or PR for this issue", next: () => adopt };
}
