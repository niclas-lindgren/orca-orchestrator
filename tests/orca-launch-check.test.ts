import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { worktreeKey } from "../src/auto/worktrees.mjs";
import { launchCheck } from "../src/orca/launch-check.mjs";
import { bindNativeWorker, claimIssue, openState } from "../src/auto/state.mjs";

const WT = "/home/u/orca/workspaces/proj/agent-issue-960";
const T0 = 1_000_000;
type Row = Record<string, unknown>;
const row = (over: Row): Row => ({ dispatchId: "ctx_x", taskId: "task_1", state: "failed", liveness: "exited", workspace: `repo::${WT}`, ...over });
const inventory = (path = WT, over: Row = {}, page: Row = {}) => ({ status: 0, stdout: JSON.stringify({ ok: true, result: { hostScope: { hostIds: ["local"] }, truncated: false, worktrees: [{ path, branch: "refs/heads/agent/issue-960", hostId: "local", address: { environment: "local", worktree: "identity:wt2:local:verified" }, agents: [], liveTerminalCount: 0, unverifiableTerminalCount: 0, terminalVerdict: "none", ...over }], ...page } }), stderr: "" });

// Scripted Orca: full pages of worker rows, newest first, like the real worker-list.
const fullRow = ({ workspace, liveness, state, runId = "run_1", ...ids }: Row) => ({
  ...ids, runId, workerState: state, projection: { workspace: { id: workspace }, liveness: { verdict: liveness } },
});
const workerReply = (workers: unknown, page: unknown, scope = "all", over: Row = {}) => ({ status: 0, stdout: JSON.stringify({ ok: true, result: { workers, page, scope: { source: scope }, ...over } }), stderr: "" });
function world(pages: Row[][], { fail = false, scope = "all", tasks, census = inventory(), replies = [] }: { fail?: boolean; scope?: string; tasks?: Record<string, string>; census?: ReturnType<typeof inventory>; replies?: ReturnType<typeof workerReply>[] } = {}) {
  const calls: string[][] = [];
  const exec = ((command: string, args: string[]) => {
    calls.push([command, ...args]);
    if (command === "git") return { status: 0, stdout: `worktree ${WT}\nHEAD abc\nbranch refs/heads/agent/issue-960\n`, stderr: "" };
    if (fail) return { status: 1, stdout: "", stderr: "orca down" };
    if (args[0] === "worktree" && args[1] === "ps") return census;
    if (args.includes("task-list")) {
      if (!tasks) return { status: 1, stdout: "", stderr: "native Task evidence unavailable" };
      return { status: 0, stdout: JSON.stringify({ ok: true, result: { runId: "run_1", tasks: Object.entries(tasks).map(([id, status]) => ({ id, status })) } }), stderr: "" };
    }
    const at = args.includes("--cursor") ? Number(args[args.indexOf("--cursor") + 1]) : 0;
    const hasMore = at + 1 < pages.length;
    return replies[at] ?? workerReply((pages[at] ?? []).map(fullRow), { nextCursor: hasMore ? String(at + 1) : null, hasMore, total: pages.flat().length }, scope);
  }) as never;
  return { exec, calls };
}
const check = (w: ReturnType<typeof world>, db = openState(":memory:"), worktree?: string) => launchCheck({ repoRoot: "/repo", issue: 960, worktree, db, exec: w.exec });

describe("launch-check: the verdict a coordinator must obey before every worker-start", () => {
  it("allows the first worker only when nothing ever ran in the worktree", () => {
    const w = world([[row({ workspace: "repo::/elsewhere" })]]);
    const v = check(w);
    expect(v).toMatchObject({ ok: true, verdict: "ALLOW", code: "LAUNCH_FIRST_WORKER", worktree: WT, selector: "identity:wt2:local:verified" });
    expect(v.next[0]).toContain("worker-start --environment local");
    expect(w.calls.every((c) => c[0] === "git" || (c.includes("--environment") && c.includes("local")))).toBe(true);
  });

  it.each([{ agents: [{ state: "idle", prompt: "private" }] }, { liveTerminalCount: 1 }, { unverifiableTerminalCount: 1 }, { terminalVerdict: "unverifiable" }])("blocks non-dispatch workspace occupancy: %j", (occupants) => {
    const v = check(world([[row({})]], { tasks: { task_1: "failed" }, census: inventory(WT, occupants) }));
    expect(v).toMatchObject({ verdict: "BLOCK", code: "WORKSPACE_OCCUPIED" });
    expect(JSON.stringify(v)).not.toContain("private");
  });

  it("refuses a suffixed or unrelated native branch", () => {
    expect(check(world([[]], { census: inventory(WT, { branch: "refs/heads/agent/issue-960-2" }) }))).toMatchObject({ verdict: "BLOCK", code: "WORKSPACE_BRANCH_MISMATCH" });
  });

  it.each([inventory(WT, {}, { truncated: true }), inventory(WT, { hostId: "ssh:other" }), inventory("/other"), inventory(WT, { agents: null })])("fails closed on an incomplete or wrong-host workspace census", (census) => {
    expect(check(world([[]], { census }))).toMatchObject({ verdict: "BLOCK", code: "WORKSPACE_OCCUPANCY_UNPROVEN" });
  });

  it.each([
    ["a live worker", { state: "ready", liveness: "live" }],
    ["a failed start that still owns a live agent", { state: "failed", liveness: "live" }],
    ["an unverifiable worker", { state: "failed", liveness: "unverifiable" }],
  ])("blocks on %s: a failed start is not a dead agent", (_name, over) => {
    const v = check(world([[row(over)]]));
    expect(v).toMatchObject({ ok: false, verdict: "BLOCK", code: "EXISTING_WORKER" });
    expect(v.next.join("\n")).toContain("worker-read");
    expect(v.next.join("\n")).not.toMatch(/worker-start|send --to/);
  });

  it("blocks a second Task for the same worktree (the duplicate-agent bug)", () => {
    const v = check(world([[row({ dispatchId: "ctx_b", taskId: "task_2" }), row({ dispatchId: "ctx_a", taskId: "task_1" })]]));
    expect(v).toMatchObject({ ok: false, code: "DUPLICATE_TASKS", tasks: ["task_2", "task_1"] });
  });

  it("does not count a Task the coordinator closed as completed (a superseded duplicate)", () => {
    const rows = [[row({ dispatchId: "ctx_b", taskId: "task_2" }), row({ dispatchId: "ctx_a", taskId: "task_1" })]];
    const v = check(world(rows, { tasks: { task_1: "completed", task_2: "blocked" } }));
    expect(v).toMatchObject({ ok: true, verdict: "ALLOW", code: "RETRY_SAME_TASK", taskId: "task_2" });
  });

  it("still blocks two Tasks when neither is completed natively", () => {
    const rows = [[row({ dispatchId: "ctx_b", taskId: "task_2" }), row({ dispatchId: "ctx_a", taskId: "task_1" })]];
    expect(check(world(rows, { tasks: { task_1: "failed", task_2: "blocked" } }))).toMatchObject({ ok: false, code: "DUPLICATE_TASKS" });
  });

  it("stays blocked when native Task status cannot be read", () => {
    const rows = [[row({ dispatchId: "ctx_b", taskId: "task_2" }), row({ dispatchId: "ctx_a", taskId: "task_1" })]];
    expect(check(world(rows))).toMatchObject({ ok: false, code: "DUPLICATE_TASKS" });
  });

  it("allows only a same-Task retry of the newest dead dispatch, never --spec", () => {
    const v = check(world([[row({ dispatchId: "ctx_new" }), row({ dispatchId: "ctx_old" })]], { tasks: { task_1: "failed" } }));
    expect(v).toMatchObject({ ok: true, verdict: "ALLOW", code: "RETRY_SAME_TASK", taskId: "task_1", retryOf: "ctx_new" });
    expect(v.next[0]).toContain("--task task_1 --retry-of ctx_new");
    expect(v.next[0]).not.toContain("--spec");
    expect(v.rule).toMatch(/Do not use --spec.*agent launch/);
  });

  it("does not retry a Task that already succeeded", () => {
    expect(check(world([[row({ state: "succeeded" })]]))).toMatchObject({ ok: false, code: "TASK_COMPLETED" });
  });

  it("does not retry a single failed dispatch when its native Task is completed", () => {
    const w = world([[row({})]], { tasks: { task_1: "completed" } });
    const v = check(w);
    expect(v).toMatchObject({ verdict: "BLOCK", code: "TASK_COMPLETED", tasks: ["task_1"] });
    expect(v.next).toBeUndefined();
    expect(w.calls.find((c) => c.includes("task-list"))?.join(" ")).toContain("task-list --run run_1");
  });

  it("does not use Task evidence returned for the wrong Run", () => {
    expect(check(world([[row({ runId: "run_other" })]], { tasks: { task_1: "failed" } }))).toMatchObject({ verdict: "BLOCK", code: "UNRELIABLE" });
  });

  it.each([undefined, {}, { task_1: "unknown" }])("does not retry a single dispatch without known native Task status (%j)", (tasks) => {
    const v = check(world([[row({})]], { tasks }));
    expect(v).toMatchObject({ verdict: "BLOCK", code: "UNRELIABLE" });
    expect(v.next).toBeUndefined();
  });

  it("reads every page: a live worker on page two still blocks", () => {
    const w = world([[row({ workspace: "repo::/other", dispatchId: "ctx_other" })], [row({ state: "ready", liveness: "live" })]]);
    expect(check(w)).toMatchObject({ code: "EXISTING_WORKER" });
    expect(w.calls.filter((c) => c.includes("worker-list"))).toHaveLength(2);
  });

  it("treats an unreadable or endless list as unproven, not as an empty worktree", () => {
    expect(check(world([], { fail: true }))).toMatchObject({ ok: false, code: "UNRELIABLE" });
    const endless = world(Array.from({ length: 30 }, (_, i) => [row({ workspace: "repo::/other", dispatchId: `ctx_${i}` })]));
    expect(check(endless)).toMatchObject({ ok: false, code: "UNRELIABLE" });
    expect(endless.calls.filter((c) => c.includes("worker-list"))).toHaveLength(10);
  });

  it.each([undefined, null, {}, "not an array"])("blocks when the workers array is missing or malformed (%j)", (workers) => {
    const v = check(world([], { replies: [workerReply(workers, { hasMore: false, nextCursor: null, total: 0 })] }));
    expect(v).toMatchObject({ verdict: "BLOCK", code: "UNRELIABLE", reason: expect.stringContaining("workers array") });
  });

  it.each([undefined, null, {}, "branch:agent/issue-960", "repo::relative", `::${WT}`, `repo::bad::${WT}`])("blocks on an unresolvable worker workspace (%j)", (workspace) => {
    const v = check(world([[row({ workspace })]]));
    expect(v).toMatchObject({ verdict: "BLOCK", code: "UNRELIABLE", reason: expect.stringContaining("workspace identity") });
  });

  it.each([
    undefined, { hasMore: true, total: 2 }, { hasMore: true, total: 2, nextCursor: "" },
    { hasMore: true, total: 2, nextCursor: 1 }, { hasMore: false, total: 1, nextCursor: "1" },
    { hasMore: false, total: 2, nextCursor: null },
  ])("blocks on incomplete pagination metadata (%j)", (page) => {
    const v = check(world([], { replies: [workerReply([fullRow(row({ workspace: "repo::/other" }))], page)] }));
    expect(v).toMatchObject({ verdict: "BLOCK", code: "UNRELIABLE", reason: expect.stringContaining("pagination") });
  });

  it("blocks on a missing later page or a repeated cursor", () => {
    const first = workerReply([fullRow(row({ workspace: "repo::/other" }))], { hasMore: true, total: 3, nextCursor: "1" });
    const second = workerReply([fullRow(row({ workspace: "repo::/other", dispatchId: "ctx_y" }))], { hasMore: true, total: 3, nextCursor: "1" });
    expect(check(world([], { replies: [first] }))).toMatchObject({ verdict: "BLOCK", code: "UNRELIABLE" });
    expect(check(world([], { replies: [first, second] }))).toMatchObject({ verdict: "BLOCK", code: "UNRELIABLE" });
  });

  it("allows a first launch after a complete two-page inventory of other workspaces", () => {
    const w = world([[row({ workspace: "repo::/other", dispatchId: "ctx_new" })], [row({ workspace: "repo::/other", dispatchId: "ctx_old" })]]);
    expect(check(w)).toMatchObject({ verdict: "ALLOW", code: "LAUNCH_FIRST_WORKER" });
  });

  it("blocks on a nominally successful page with partial host errors", () => {
    expect(check(world([], { replies: [workerReply([], { hasMore: false, nextCursor: null, total: 0 }, "all", { partialHostErrors: [{ code: "unreachable" }] })] }))).toMatchObject({ verdict: "BLOCK", code: "UNRELIABLE" });
  });

  it("blocks a worktree already bound to another issue, in any selector spelling", () => {
    const db = openState(":memory:");
    claimIssue(db, { issue: 961, owner: "a", runId: "r", now: T0 });
    bindNativeWorker(db, { issue: 961, owner: "a", runId: "r", nativeRunId: "n", taskId: "t", dispatchId: "pending:1", worktree: `id:repo::${WT}`, now: T0 });
    expect(check(world([[]]), db, `path:${WT}`)).toMatchObject({ ok: false, code: "WORKTREE_IN_USE", otherIssue: 961 });
  });

  it("is read-only: it only lists", () => {
    const w = world([[row({})]], { tasks: { task_1: "failed" } });
    check(w);
    const orca = w.calls.filter((c) => c[0] !== "git");
    expect(orca).toHaveLength(3);
    expect(orca.every((c) => c.includes("worker-list") || c.includes("task-list") || c.includes("ps"))).toBe(true);
  });

  // Reviewer P1: worker-list is scoped to the caller's bound Run unless the binding is dropped.
  it("reads every Run, and refuses to rely on a Run-scoped list that could hide a predecessor", () => {
    const w = world([[]]);
    check(w);
    const call = w.calls.find((c) => c[0] === "env")!;
    for (const name of ["ORCA_TERMINAL_HANDLE", "ORCA_PANE_KEY"]) expect(call.slice(0, call.indexOf(call.find((a) => a.endsWith("orca") || a === "orca")!))).toContain(name);
    expect(check(world([[]], { scope: "bound" }))).toMatchObject({ ok: false, code: "UNRELIABLE" });
    expect(check(world([[]], { scope: "flag" }))).toMatchObject({ ok: false, code: "UNRELIABLE" });
  });

  // Reviewer P1: only an explicit `liveness: exited` proves exit.
  it.each([[undefined], ["unknown"], [null], [""]])("blocks on unproven liveness (%s) anywhere in the inventory", (liveness) => {
    for (const workspace of [`repo::${WT}`, "repo::/elsewhere"]) {
      const v = check(world([[row({ liveness, workspace })]]));
      expect(v).toMatchObject({ verdict: "BLOCK", code: "UNRELIABLE", reason: expect.stringContaining("liveness") });
    }
  });

  // Reviewer P2: dot segments, trailing slashes and alias spellings are one checkout.
  it.each([`path:/home/u/orca/workspaces/./proj/agent-issue-960`, `id:r::/home/u/orca/workspaces/proj/x/../agent-issue-960/`, `/home/u/orca/workspaces/proj//agent-issue-960`])("finds a live worker through the alias %s", (alias) => {
    expect(check(world([[row({ state: "ready", liveness: "live" })]]), openState(":memory:"), alias)).toMatchObject({ ok: false, code: "EXISTING_WORKER" });
  });

  it("catches an aliased worktree already bound to another issue", () => {
    const db = openState(":memory:");
    claimIssue(db, { issue: 961, owner: "a", runId: "r", now: T0 });
    bindNativeWorker(db, { issue: 961, owner: "a", runId: "r", nativeRunId: "n", taskId: "t", dispatchId: "pending:1", worktree: `id:repo::${WT}`, now: T0 });
    expect(check(world([[]]), db, `path:/home/u/orca/workspaces/./proj/agent-issue-960/`)).toMatchObject({ ok: false, code: "WORKTREE_IN_USE" });
  });

  // Reviewer P2: a native follow-up after a succeeded Task is legitimate, not a duplicate.
  it("allows a same-Task retry of a failed follow-up that came after a succeeded Task", () => {
    const v = check(world([[row({ dispatchId: "ctx_f", taskId: "task_2" }), row({ dispatchId: "ctx_a", taskId: "task_1", state: "succeeded" })]], { tasks: { task_2: "blocked" } }));
    expect(v).toMatchObject({ ok: true, code: "RETRY_SAME_TASK", taskId: "task_2", retryOf: "ctx_f" });
  });

  it("still blocks several UNFINISHED Tasks, even beside a succeeded one", () => {
    const v = check(world([[row({ dispatchId: "c", taskId: "task_3" }), row({ dispatchId: "b", taskId: "task_2" }), row({ dispatchId: "a", taskId: "task_1", state: "succeeded" })]]));
    expect(v).toMatchObject({ ok: false, code: "DUPLICATE_TASKS", tasks: ["task_3", "task_2"] });
  });

  it("treats a Task whose retry succeeded as finished, not as a failed predecessor", () => {
    const v = check(world([[row({ dispatchId: "ctx_2", state: "succeeded" }), row({ dispatchId: "ctx_1", state: "failed" })]]));
    expect(v).toMatchObject({ ok: false, code: "TASK_COMPLETED" });
  });
});

describe("worktreeKey follows the OS, not text", () => {
  it("resolves a symlink before `..`, distinguishing two real directories", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "wk-")));
    try {
      // base/a/real/deep, base/a/real/sibling, and base/link -> base/a/real/deep
      mkdirSync(join(base, "a", "real", "deep"), { recursive: true });
      mkdirSync(join(base, "a", "real", "sibling"));
      mkdirSync(join(base, "sibling"));
      symlinkSync(join(base, "a", "real", "deep"), join(base, "link"));
      // OS semantics: link/../sibling is the parent of the link's TARGET, i.e. a/real/sibling,
      // while textual collapsing would wrongly give base/sibling (a different checkout).
      const viaLink = worktreeKey(`${base}/link/../sibling`);
      expect(viaLink).toBe(join(base, "a", "real", "sibling"));
      expect(viaLink).not.toBe(worktreeKey(join(base, "sibling")));
      expect(worktreeKey(`path:${base}/link/`)).toBe(join(base, "a", "real", "deep"));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("still normalizes a path that does not exist on this host", () => {
    expect(worktreeKey("id:r::/no/such/./host//dir/")).toBe("/no/such/host/dir");
    expect(worktreeKey("path:/no/such/x/../dir")).toBe("/no/such/dir");
  });

  it("makes launch-check see a live worker through a symlink-plus-parent selector", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "wk-")));
    try {
      mkdirSync(join(base, "a", "real", "deep"), { recursive: true });
      mkdirSync(join(base, "a", "real", "wt"));
      mkdirSync(join(base, "wt"));
      symlinkSync(join(base, "a", "real", "deep"), join(base, "link"));
      const real = join(base, "a", "real", "wt");
      const rows = [{ dispatchId: "ctx_live", taskId: "task_1", state: "ready", liveness: "live", workspace: `r::${real}` }];
      const w = {
        calls: [] as string[][],
        exec: ((command: string, args: string[]) => command === "git"
          ? { status: 0, stdout: "", stderr: "" }
          : args[0] === "worktree" ? inventory(join(base, "wt"))
            : workerReply(rows.map(fullRow), { hasMore: false, nextCursor: null, total: 1 })) as never,
      };
      const db = openState(":memory:");
      expect(launchCheck({ repoRoot: "/repo", issue: 960, worktree: `path:${base}/link/../wt`, db, exec: w.exec })).toMatchObject({ ok: false, code: "EXISTING_WORKER" });
      // The textually-collapsed sibling is a different checkout with no worker.
      expect(launchCheck({ repoRoot: "/repo", issue: 960, worktree: `path:${base}/wt`, db, exec: w.exec })).toMatchObject({ ok: true, code: "LAUNCH_FIRST_WORKER" });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
