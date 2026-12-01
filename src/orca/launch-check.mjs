// Read-only pre-launch check. A coordinator calls it before EVERY worker-start and obeys the verdict
// instead of reasoning about launch safety itself. It starts, stops and changes nothing.
//
// It exists because a failed start is not a dead agent: an `agent_readiness` timeout can leave a
// healthy agent idle at its prompt, and a coordinator that retries blindly (new Task, guessed flags,
// raw `agent launch`) piles several agents into one worktree where they overwrite each other.
import { spawnSync } from "node:child_process";
import { resolveIssueWorktree, worktreeKey } from "../auto/worktrees.mjs";
import { classifyWorker, nativeNext, workerIsIn } from "./workers.mjs";

/** @type {(command: string, args: string[], cwd: string) => { status: number | null, stdout: string, stderr: string }} */
const defaultExec = (command, args, cwd) => spawnSync(command, args, { cwd, encoding: "utf8" });

const MAX_PAGES = 10;
const NATIVE = "ORCA orchestration";

function listAllWorkers(exec, repoRoot) {
  const workers = [];
  let cursor = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const args = ["orchestration", "worker-list", "--include-remote", "--limit", "100", ...(cursor ? ["--cursor", cursor] : []), "--json"];
    const r = exec("orca", args, repoRoot);
    let parsed;
    try {
      parsed = r.status === 0 ? JSON.parse(r.stdout) : null;
    } catch {
      parsed = null;
    }
    if (!parsed?.ok) return { ok: false, error: (r.stderr || r.stdout || "worker-list failed").trim().slice(0, 300) };
    workers.push(...(parsed.result?.workers ?? []));
    cursor = parsed.result?.nextCursor ?? null;
    if (!cursor) return { ok: true, workers };
  }
  // An unread page could hold the live worker: never treat a partial list as proof of absence.
  return { ok: false, error: `worker-list has more than ${MAX_PAGES} pages; cannot prove the worktree is free` };
}

/**
 * @param {{ repoRoot: string, issue: number, worktree?: string, db: import("node:sqlite").DatabaseSync, exec?: typeof defaultExec }} options
 */
export function launchCheck({ repoRoot, issue, worktree, db, exec = defaultExec }) {
  const block = (code, reason, extra = {}) => ({ ok: false, verdict: "BLOCK", code, issue, reason, rule: "Do not start a worker. Report this to the user. Do not try another launch route.", ...extra });

  let path = worktreeKey(worktree);
  if (!path) {
    const found = resolveIssueWorktree(repoRoot, issue, exec);
    if (!found.ok) return block(found.code, `no registered worktree for agent/issue-${issue}; create it with native \`orca worktree create\` first`);
    path = found.path;
  }

  // 1. One checkout, one issue.
  const rows = db.prepare("SELECT issue, native_worktree FROM runs WHERE issue != ? AND native_worktree IS NOT NULL").all(issue);
  const other = rows.find((row) => worktreeKey(row.native_worktree) === path);
  if (other) return block("WORKTREE_IN_USE", `worktree ${path} is already bound to issue #${other.issue}; two issues must never share a checkout`, { worktree: path, otherIssue: other.issue });

  // 2. Read every worker in this checkout. Unreadable evidence blocks: absence is never assumed.
  const listed = listAllWorkers(exec, repoRoot);
  if (!listed.ok) return block("UNRELIABLE", `Orca worker list could not be read completely: ${listed.error}`, { worktree: path });
  const here = listed.workers.filter((worker) => workerIsIn(worker, path)).map((worker) => ({
    dispatchId: worker.dispatchId, taskId: worker.taskId ?? null, state: worker.state ?? null,
    liveness: worker.liveness ?? null, class: classifyWorker(worker), terminalState: worker.terminalState ?? null, next: nativeNext(worker),
  }));

  // 3. Anything possibly running here owns the worktree, including a "failed" start.
  const running = here.filter((worker) => worker.class !== "dead");
  if (running.length) {
    return block("EXISTING_WORKER", "an agent may already be running in this worktree. A failed start can still own a live, healthy agent. Do not start another.", {
      worktree: path,
      workers: running,
      next: [
        `${NATIVE} worker-show --dispatch ${running[0].dispatchId} --json`,
        `${NATIVE} worker-read --dispatch ${running[0].dispatchId}`,
        `${NATIVE} send --to dispatch:${running[0].dispatchId} --subject "Continue issue #${issue}" --body "<the task and the current state>"  # only if it is live and idle`,
        ...(running[0].next ? [`# Orca's own next step: ${running[0].next}`] : []),
      ],
    });
  }

  // 4. One issue is one Task. A second Task for the same worktree is the duplicate-agent bug.
  const tasks = [...new Set(here.map((worker) => worker.taskId).filter(Boolean))];
  if (tasks.length > 1) {
    return block("DUPLICATE_TASKS", `this worktree already has ${tasks.length} Tasks (${tasks.join(", ")}); an issue has exactly one Task. Never create another.`, { worktree: path, tasks, workers: here });
  }
  if (here.some((worker) => worker.state === "succeeded")) {
    return block("TASK_COMPLETED", "the Task already succeeded; do not retry it as a failed start. Review its handoff, or use a native follow-up for justified repairs.", { worktree: path, tasks, workers: here });
  }

  // 5. Proven-dead predecessor: the only permitted launch is a retry of the same Task.
  if (tasks.length === 1) {
    const last = here[0];
    return {
      ok: true, verdict: "ALLOW", code: "RETRY_SAME_TASK", issue, worktree: path, taskId: tasks[0], retryOf: last.dispatchId,
      rule: "Use exactly this command shape. Do not use --spec, --prompt, --from, --terminal, --model or `orca agent launch`.",
      next: [`${NATIVE} worker-start --task ${tasks[0]} --retry-of ${last.dispatchId} --worktree id:<WORKTREE_ID> --agent pi --retry-request <NEW_UNIQUE_ID> --json`],
      workers: here,
    };
  }

  return {
    ok: true, verdict: "ALLOW", code: "LAUNCH_FIRST_WORKER", issue, worktree: path,
    rule: "No worker has ever run in this worktree. Start exactly one worker on the issue's one Task. Never create a second Task.",
    next: [
      `${NATIVE} worker-start --task <TASK_ID> --worktree id:<WORKTREE_ID> --agent pi --retry-request <START_REQUEST> --json  # fleet: the Task you created with task-create`,
      `${NATIVE} worker-start --spec "<self-contained spec>" --worktree id:<WORKTREE_ID> --agent pi --json  # single-issue flow only, when no Task exists yet`,
    ],
    workers: [],
  };
}
