// Read-only pre-launch check. A coordinator calls it before EVERY worker-start and obeys the verdict
// instead of reasoning about launch safety itself. It starts, stops and changes nothing.
//
// It exists because a failed start is not a dead agent: an `agent_readiness` timeout can leave a
// healthy agent idle at its prompt, and a coordinator that retries blindly (new Task, guessed flags,
// raw `agent launch`) piles several agents into one worktree where they overwrite each other.
import { spawnSync } from "node:child_process";
import { branchFor, resolveIssueWorktree, worktreeKey } from "../auto/worktrees.mjs";
import { nativeNext, workspaceOf } from "./workers.mjs";
import { workspaceOccupancy } from "./workspace-occupancy.mjs";
import { NATIVE_CALL_TIMEOUT_MS } from "./workspace-mark.mjs";

/** @type {(command: string, args: string[], cwd: string) => { status: number | null, stdout: string, stderr: string }} */
const defaultExec = (command, args, cwd) => spawnSync(command, args, { cwd, encoding: "utf8", timeout: NATIVE_CALL_TIMEOUT_MS });

const MAX_PAGES = 10;
const NATIVE = "ORCA orchestration";
const LOCAL = "--environment local";

// worker-list scopes itself to the Run bound to the calling terminal, so a predecessor in another Run
// would be invisible. Dropping the terminal binding makes Orca report every Run; the receipt says which
// scope it used, and anything but "all" is treated as unproven.
const UNBIND = ["ORCA_TERMINAL_HANDLE", "ORCA_PANE_KEY", "ORCA_TAB_ID", "ORCA_WORKTREE_ID", "ORCA_WORKSPACE_ID", "ORCA_AGENT_PANE", "ORCA_AGENT_LAUNCH", "ORCA_AGENT_LAUNCH_TOKEN"];
const orcaBin = () => process.env.ORCA_CLI_COMMAND || "orca";

function listAllWorkers(exec, repoRoot) {
  const workers = [];
  let cursor = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const args = ["orchestration", "worker-list", "--environment", "local", "--include-remote", "--limit", "100", ...(cursor ? ["--cursor", cursor] : []), "--json"];
    const r = exec("env", [...UNBIND.flatMap((name) => ["-u", name]), orcaBin(), ...args], repoRoot);
    let parsed;
    try {
      parsed = r.status === 0 ? JSON.parse(r.stdout) : null;
    } catch {
      parsed = null;
    }
    if (!parsed?.ok) return { ok: false, error: (r.stderr || r.stdout || "worker-list failed").trim().slice(0, 300) };
    if (parsed.result?.scope?.source !== "all") return { ok: false, error: `worker-list reported scope "${parsed.result?.scope?.source ?? "unknown"}", not every Run; a worker in another Run could be hidden` };
    workers.push(...(parsed.result?.workers ?? []));
    cursor = parsed.result?.nextCursor ?? null;
    if (!cursor) return { ok: true, workers };
  }
  // An unread page could hold the live worker: never treat a partial list as proof of absence.
  return { ok: false, error: `worker-list has more than ${MAX_PAGES} pages; cannot prove the worktree is free` };
}

// Native Task status is the authority on whether a Task is finished: a Task the coordinator closed
// as `completed` (for example a superseded duplicate whose worker failed) must not count as open just
// because its last dispatch did not end in `succeeded`. Unreadable evidence returns an empty set, so
// the check stays conservative and keeps counting the Task as unfinished.
function completedTaskIds(exec, repoRoot) {
  const run = (args) => {
    const r = exec("env", [...UNBIND.flatMap((name) => ["-u", name]), orcaBin(), ...args, "--environment", "local"], repoRoot);
    try {
      const parsed = r.status === 0 ? JSON.parse(r.stdout) : null;
      return parsed?.ok ? parsed.result : null;
    } catch {
      return null;
    }
  };
  const done = new Set();
  const runs = run(["orchestration", "run-list", "--json"])?.runs;
  if (!Array.isArray(runs)) return done;
  for (const entry of runs) {
    const tasks = run(["orchestration", "task-list", "--run", entry.id, "--json"])?.tasks;
    if (!Array.isArray(tasks)) continue;
    for (const task of tasks) if (task?.id && task.status === "completed") done.add(task.id);
  }
  return done;
}

/**
 * @param {{ repoRoot: string, issue: number, worktree?: string, db: import("node:sqlite").DatabaseSync, exec?: typeof defaultExec }} options
 */
export function launchCheck({ repoRoot, issue, worktree, db, exec = defaultExec }) {
  const block = (code, reason, extra = {}) => ({ ok: false, verdict: "BLOCK", code, issue, reason, rule: "Do not start a worker. Report this to the user. Do not try another launch route.", ...extra });

  let path = worktreeKey(worktree);
  if (worktree && !path?.startsWith("/")) return block("WORKTREE_SELECTOR_UNPROVEN", "use the exact local worktree id containing its absolute path, or path:<absolute path>");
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
  // Only an explicit `liveness: exited` proves exit. A missing or unknown value is never read as dead,
  // so a "failed" row without liveness cannot unlock a relaunch.
  const here = listed.workers.filter((worker) => worktreeKey(workspaceOf(worker)) === path).map((worker) => ({
    dispatchId: worker.dispatchId, taskId: worker.taskId ?? null, state: worker.state ?? null,
    liveness: worker.liveness ?? null, class: String(worker.liveness ?? "").toLowerCase() === "exited" ? "dead" : "possibly-running",
    terminalState: worker.terminalState ?? null, next: nativeNext(worker),
  }));

  // 3. Anything possibly running here owns the worktree, including a "failed" start.
  const running = here.filter((worker) => worker.class !== "dead");
  if (running.length) {
    return block("EXISTING_WORKER", "an agent may already be running in this worktree. A failed start can still own a live, healthy agent. Do not start another.", {
      worktree: path,
      workers: running,
      next: [
        `${NATIVE} worker-show ${LOCAL} --dispatch ${running[0].dispatchId} --json`,
        `${NATIVE} worker-read ${LOCAL} --dispatch ${running[0].dispatchId}`,
        ...(running[0].next ? [`# Orca's own next step: ${running[0].next}`] : []),
      ],
    });
  }

  // 4. One issue has one OPEN Task. A Task that has succeeded is finished history (a native `send` to a
  // finished worker legitimately opens a follow-up Task after it), so only unfinished Tasks count.
  const taskIds = [...new Set(here.map((worker) => worker.taskId).filter(Boolean))];
  const unfinished = taskIds.filter((id) => !here.some((worker) => worker.taskId === id && worker.state === "succeeded"));
  const completed = unfinished.length > 1 ? completedTaskIds(exec, repoRoot) : new Set();
  const open = unfinished.filter((id) => !completed.has(id));
  if (open.length > 1) {
    return block("DUPLICATE_TASKS", `this worktree has ${open.length} unfinished Tasks (${open.join(", ")}); an issue has exactly one open Task. Never create another.`, { worktree: path, tasks: open, workers: here });
  }
  if (taskIds.length > 0 && open.length === 0) {
    return block("TASK_COMPLETED", "every Task here already succeeded; do not retry one as a failed start. Review its handoff, or use a native follow-up (`send`) for justified repairs.", { worktree: path, tasks: taskIds, workers: here });
  }

  // 5. A settled dispatch does not prove the checkout is empty. Check for any
  // standalone agent or potentially live terminal before either start path.
  const occupancy = workspaceOccupancy({ path, branch: branchFor(issue), repoRoot, exec });
  if (!occupancy.ok) return block(occupancy.code, occupancy.reason, { worktree: path, counts: occupancy.counts });
  const selector = occupancy.selector;

  // 6. Proven-dead predecessor: the only permitted launch is a retry of the same Task.
  if (open.length === 1) {
    const last = here.find((worker) => worker.taskId === open[0]);
    return {
      ok: true, verdict: "ALLOW", code: "RETRY_SAME_TASK", issue, worktree: path, taskId: open[0], retryOf: last.dispatchId,
      selector,
      rule: "Use this command shape with the approved agent. Do not use --spec, --prompt, --from, --terminal or `orca agent launch`.",
      next: [`${NATIVE} worker-start ${LOCAL} --task ${open[0]} --retry-of ${last.dispatchId} --worktree ${selector} --agent <APPROVED_AGENT> --retry-request <NEW_UNIQUE_ID> --json`],
      workers: here,
    };
  }

  return {
    ok: true, verdict: "ALLOW", code: "LAUNCH_FIRST_WORKER", issue, worktree: path,
    selector,
    rule: "No supervised worker or workspace occupant was observed. Start exactly one worker on the issue's one Task. Never create a second Task.",
    next: [`${NATIVE} worker-start ${LOCAL} --task <TASK_ID> --worktree ${selector} --agent <APPROVED_AGENT> --retry-request <START_REQUEST> --json`],
    workers: [],
  };
}
