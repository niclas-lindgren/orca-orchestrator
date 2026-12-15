// Read-only pre-launch check. A coordinator calls it before EVERY worker-start and obeys the verdict
// instead of reasoning about launch safety itself. It starts, stops and changes nothing.
//
// It exists because a failed start is not a dead agent: an `agent_readiness` timeout can leave a
// healthy agent idle at its prompt, and a coordinator that retries blindly (new Task, guessed flags,
// raw `agent launch`) piles several agents into one worktree where they overwrite each other.
import { spawnSync } from "node:child_process";
import { branchFor, resolveIssueWorktree, worktreeKey } from "../auto/worktrees.mjs";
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

const token = (value) => typeof value === "string" && /^[^\s\u0000]+$/.test(value);

function nativeRead(exec, repoRoot, args) {
  const r = exec("env", [...UNBIND.flatMap((name) => ["-u", name]), orcaBin(), ...args, "--environment", "local", "--json"], repoRoot);
  try {
    const parsed = r.status === 0 ? JSON.parse(r.stdout) : null;
    if (parsed?.ok === true) return { result: parsed.result };
  } catch { /* Unreadable native evidence is not proof of absence. */ }
  return { error: (r.stderr || r.stdout || "native read failed").trim().slice(0, 300) };
}

function workerPath(worker) {
  const id = worker?.projection?.workspace?.id ?? worker?.resource?.worktreeId;
  // Reject ambiguous or pathless identities before worktreeKey can normalize them.
  if (typeof id !== "string" || id.includes("\0")) return null;
  const match = /^(?:(?:id:)?[^:/\s]+::|path:)?(\/.*)$/s.exec(id);
  return match && !match[1].includes("::") && match[1] === match[1].trimEnd() ? worktreeKey(match[1]) : null;
}

function listAllWorkers(exec, repoRoot) {
  const workers = [];
  const seenCursors = new Set();
  const seenDispatches = new Set();
  let cursor = null;
  let expectedTotal;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    // Orca 1.4.309's concise view omits the cursor on the last page, so use
    // --full for explicit pagination evidence and the dispatch's Run identity.
    const read = nativeRead(exec, repoRoot, ["orchestration", "worker-list", "--include-remote", "--limit", "100", "--full", ...(cursor === null ? [] : ["--cursor", cursor])]);
    if (read.error !== undefined) return { ok: false, error: read.error };
    const result = read.result;
    if (result?.scope?.source !== "all") return { ok: false, error: "worker-list did not report all-Run scope" };
    if (!Array.isArray(result.workers)) return { ok: false, error: "worker-list did not return a workers array" };
    if (result.partialHostErrors !== undefined && (!Array.isArray(result.partialHostErrors) || result.partialHostErrors.length)) {
      return { ok: false, error: "worker-list reported incomplete host evidence" };
    }
    const { hasMore, nextCursor, total } = result.page ?? {};
    expectedTotal ??= total;
    const observed = workers.length + result.workers.length;
    if (!Number.isSafeInteger(total) || total < 0 || total !== expectedTotal || typeof hasMore !== "boolean" ||
        (hasMore ? !token(nextCursor) || seenCursors.has(nextCursor) || !result.workers.length || observed >= total
          : nextCursor !== null || observed !== total)) {
      return { ok: false, error: "worker-list returned incomplete or inconsistent pagination evidence" };
    }
    for (const worker of result.workers) {
      const path = workerPath(worker);
      if (!path) return { ok: false, error: "worker-list returned a worker without a resolvable workspace identity" };
      const liveness = worker.projection?.liveness?.verdict;
      if (!["live", "exited", "unverifiable"].includes(liveness)) return { ok: false, error: "worker-list returned a worker without recognized liveness" };
      if (!token(worker.dispatchId) || !token(worker.taskId) || !token(worker.runId) || seenDispatches.has(worker.dispatchId)) {
        return { ok: false, error: "worker-list returned a missing or repeated worker identity" };
      }
      seenDispatches.add(worker.dispatchId);
      workers.push({ worker, path, liveness });
    }
    if (!hasMore) return { ok: true, workers };
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  return { ok: false, error: `worker-list has more than ${MAX_PAGES} pages; cannot prove the worktree is free` };
}

// Task status and dispatch liveness are separate native facts. Before advising
// a retry, look up the Task in its own Run, even for a single dead dispatch.
function observedTaskStatuses(exec, repoRoot, workers) {
  const tasksByRun = new Map();
  for (const { runId } of workers) {
    if (tasksByRun.has(runId)) continue;
    const { result } = nativeRead(exec, repoRoot, ["orchestration", "task-list", "--run", runId]);
    tasksByRun.set(runId, result?.runId === runId && Array.isArray(result.tasks) ? result.tasks : []);
  }
  return new Map(workers.map(({ runId, taskId }) => {
    const matches = tasksByRun.get(runId).filter((task) => task?.id === taskId);
    return [taskId, matches.length === 1 ? matches[0].status : null];
  }));
}

function nativeNext(worker) {
  const argv = worker.projection?.nextAction?.argv;
  if (!Array.isArray(argv) || !argv.length || !argv.every((arg) => typeof arg === "string")) return null;
  const args = argv[0] === "orca" ? argv.slice(1) : argv;
  return [orcaBin(), ...args].map((arg) => /^[\w./:@=-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`).join(" ");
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
  const matching = listed.workers.filter((entry) => entry.path === path);
  const here = matching.map(({ worker, liveness }) => ({
    dispatchId: worker.dispatchId, taskId: worker.taskId, state: worker.workerState ?? null,
    liveness, class: liveness === "exited" ? "dead" : "possibly-running",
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
  const statuses = observedTaskStatuses(exec, repoRoot, matching.map(({ worker }) => worker).filter((worker) => unfinished.includes(worker.taskId)));
  const open = unfinished.filter((id) => statuses.get(id) !== "completed");
  if (open.length > 1) {
    return block("DUPLICATE_TASKS", `this worktree has ${open.length} unfinished Tasks (${open.join(", ")}); an issue has exactly one open Task. Never create another.`, { worktree: path, tasks: open, workers: here });
  }
  if (taskIds.length > 0 && open.length === 0) {
    return block("TASK_COMPLETED", "every Task here is finished; do not retry one as a failed start. Review its handoff, or use a native follow-up (`send`) for justified repairs.", { worktree: path, tasks: taskIds, workers: here });
  }
  if (open.length === 1 && !["pending", "ready", "dispatched", "failed", "blocked"].includes(statuses.get(open[0]))) {
    return block("UNRELIABLE", "Orca did not establish the native Task status; do not retry based on dispatch status alone", { worktree: path, tasks: open, workers: here });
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
