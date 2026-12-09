import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCommand } from "../src/auto/cli.mjs";
import { checkpointFile, readCheckpoint, validateInput, writeCheckpoint } from "../src/auto/checkpoint.mjs";
import { adoptRun, bindNativeWorker, claimIssue, openState } from "../src/auto/state.mjs";
import { reconcileCheckpoint } from "../src/orca/checkpoint-reconcile.mjs";
import { parseArgs } from "../src/orca/cli.mjs";

const T0 = 1_000_000;
const TTL = 30 * 60_000;

describe("worker continuation checkpoints", () => {
  let root: string; let wt: string; let state: string;
  const git = (cwd: string, ...a: string[]) => { const r = spawnSync("git", a, { cwd, encoding: "utf8" }); if (r.status !== 0) throw new Error(r.stderr); return r.stdout.trim(); };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "orca-cp-"));
    state = join(root, ".local/auto");
    git(root, "init", "-q", "-b", "main"); git(root, "config", "user.email", "t@e.x"); git(root, "config", "user.name", "t");
    writeFileSync(join(root, "a.txt"), "a"); git(root, "add", "a.txt"); git(root, "commit", "-qm", "init");
    wt = join(root, "wt7");
    git(root, "worktree", "add", "-q", "-b", "agent/issue-7", wt);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const setup = (bind = true) => {
    const db = openState(":memory:");
    claimIssue(db, { issue: 7, owner: "a", runId: "r1", now: T0 });
    if (bind) bindNativeWorker(db, { issue: 7, owner: "a", runId: "r1", nativeRunId: "run1", taskId: "task1", dispatchId: "ctx1", worktree: `path:${wt}`, now: T0 });
    return db;
  };
  const input = (extra: Record<string, unknown> = {}) => ({ taskId: "task1", dispatchId: "ctx1", state: "working", completed: ["added parser"], remaining: ["tests"], ...extra });
  const write = (db: ReturnType<typeof openState>, i: unknown = input(), extra: Record<string, unknown> = {}) =>
    writeCheckpoint({ db, stateDir: state, repoRoot: root, issue: 7, owner: "a", runId: "r1", input: i, now: T0 + 1, ...extra });

  it("stores a guard-measured snapshot outside the worktree and keeps it intact", () => {
    writeFileSync(join(wt, "dirty.txt"), "x");
    const r = write(setup());
    expect(r).toMatchObject({ ok: true, seq: 1, dirtyPaths: ["dirty.txt"], worktreeResolved: true });
    expect(r.file.startsWith(root + "/.local/auto/checkpoints/")).toBe(true);
    expect(existsSync(join(wt, "TASK.md"))).toBe(false);
    const read = readCheckpoint(state, 7);
    expect(read).toMatchObject({ ok: true, checkpoint: { head: git(wt, "rev-parse", "HEAD"), branch: "agent/issue-7", taskId: "task1", writer: { dispatchId: "ctx1" } } });
  });

  it("refuses a stale writer, wrong dispatch/task, lost lease and provisional binding", () => {
    const db = setup();
    expect(write(db)).toMatchObject({ seq: 1 });
    expect(write(db, input(), { expectSeq: 0 })).toMatchObject({ code: "STALE_WRITER" });
    expect(write(db, input(), { expectSeq: 1 })).toMatchObject({ ok: true, seq: 2 });
    expect(write(db, input({ dispatchId: "ctx_old" }))).toMatchObject({ code: "DISPATCH_MISMATCH" });
    expect(write(db, input({ taskId: "other" }))).toMatchObject({ code: "TASK_MISMATCH" });
    expect(write(db, input(), { now: T0 + TTL + 1 })).toMatchObject({ code: "LEASE_LOST" });
    expect(write(db, input(), { owner: "b" })).toMatchObject({ code: "LEASE_LOST" });
    const prov = openState(":memory:");
    claimIssue(prov, { issue: 7, owner: "a", runId: "r1", now: T0 });
    bindNativeWorker(prov, { issue: 7, owner: "a", runId: "r1", nativeRunId: "run1", taskId: "task1", dispatchId: "pending:req", worktree: `path:${wt}`, now: T0 });
    expect(write(prov)).toMatchObject({ code: "BINDING_PROVISIONAL" });
  });

  it("rejects unknown fields, secrets, oversize and transcripts", () => {
    expect(validateInput(input({ head: "x".repeat(40) }))).toMatchObject({ code: "INVALID_CHECKPOINT" });
    expect(validateInput(input({ reason: "token = abcdef123456" }))).toMatchObject({ code: "SECRET_DETECTED" });
    expect(validateInput(input({ completed: ["ghp_" + "a".repeat(30)] }))).toMatchObject({ code: "SECRET_DETECTED" });
    expect(validateInput(input({ completed: Array.from({ length: 21 }, () => "x") }))).toMatchObject({ code: "INVALID_CHECKPOINT" });
    expect(validateInput(input({ state: "done" }))).toMatchObject({ code: "INVALID_CHECKPOINT" });
    expect(validateInput(input({ validation: Array.from({ length: 20 }, () => ({ command: "c".repeat(500), result: "r".repeat(500) })), completed: Array.from({ length: 20 }, () => "y".repeat(500)) }))).toMatchObject({ code: "CHECKPOINT_TOO_LARGE" });
    expect(validateInput("text")).toMatchObject({ ok: false });
  });

  it("detects a corrupt or tampered checkpoint and refuses to overwrite it silently", () => {
    const db = setup();
    write(db);
    const file = checkpointFile(state, 7);
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    parsed.body.remaining = ["tampered"];
    writeFileSync(file, JSON.stringify(parsed));
    expect(readCheckpoint(state, 7)).toMatchObject({ ok: false, code: "CORRUPT" });
    expect(write(db)).toMatchObject({ code: "CHECKPOINT_CORRUPT" });
    expect(reconcileCheckpoint({ db, stateDir: state, repoRoot: root, issue: 7 })).toMatchObject({ verdict: "DO_NOT_REUSE" });
    writeFileSync(file, "{not json");
    expect(readCheckpoint(state, 7)).toMatchObject({ code: "CORRUPT" });
  });

  const recon = (db: ReturnType<typeof openState>) => reconcileCheckpoint({ db, stateDir: state, repoRoot: root, issue: 7 });

  it("reconciles a fresh session: same head is safe, later commits and dirty edits are preserved, not redone", () => {
    const db = setup();
    expect(recon(db)).toMatchObject({ verdict: "NO_CHECKPOINT" });
    write(db);
    expect(recon(db)).toMatchObject({ verdict: "SAFE_TO_CONTINUE", facts: { headRelation: "same" }, checkpoint: { remaining: ["tests"], completed: ["added parser"] } });
    // The predecessor died after committing and leaving an uncommitted edit.
    writeFileSync(join(wt, "b.txt"), "b"); git(wt, "add", "b.txt"); git(wt, "commit", "-qm", "more");
    writeFileSync(join(wt, "wip.txt"), "w");
    const after = recon(db);
    expect(after).toMatchObject({ verdict: "RECONCILE_FIRST", facts: { headRelation: "advanced" }, preserve: { dirtyPaths: ["wip.txt"] } });
    expect(after.reasons.join()).toMatch(/committed after the checkpoint/);
    expect(after.reasons.join()).toMatch(/uncommitted changes/);
  });

  it("does not reuse a checkpoint after history was rewritten or for another Task", () => {
    const db = setup();
    writeFileSync(join(wt, "c.txt"), "c"); git(wt, "add", "c.txt"); git(wt, "commit", "-qm", "c");
    write(db);
    git(wt, "reset", "-q", "--hard", "HEAD~1");
    expect(recon(db)).toMatchObject({ verdict: "DO_NOT_REUSE", facts: { headRelation: "diverged" } });
    const other = setup();
    write(other, input());
    db.close();
    other.prepare("UPDATE runs SET native_task_id = 'task2' WHERE issue = 7").run();
    expect(recon(other)).toMatchObject({ verdict: "DO_NOT_REUSE" });
  });

  it("treats completed state, pending question and held resources as reconcile-first, never as proof", () => {
    const db = setup();
    write(db, input({ state: "completed" }));
    expect(recon(db).reasons.join()).toMatch(/do not reopen finished work/);
    write(db, input({ state: "blocked_on_coordinator", questionId: "q1", nextActor: "coordinator", resources: ["review-browser"] }));
    const r = recon(db);
    expect(r.verdict).toBe("RECONCILE_FIRST");
    expect(r.reasons.join()).toMatch(/pending question q1[\s\S]*do not duplicate/);
    expect(r.reasons.join()).toMatch(/resources recorded as held/);
  });

  it("flags a superseded dispatch after adoption and a validation tested on another head", () => {
    const db = setup();
    write(db, input({ validation: [{ command: "npm test", result: "pass", testedHead: "a".repeat(40) }] }));
    expect(recon(db).reasons.join()).toMatch(/different head/);
    adoptRun(db, { issue: 7, owner: "b", runId: "r2", fromRunId: "r1", now: T0 + TTL + 1 });
    db.prepare("UPDATE runs SET native_dispatch_id = 'ctx2' WHERE issue = 7").run();
    expect(recon(db).reasons.join()).toMatch(/written by dispatch ctx1; current dispatch is ctx2/);
  });

  it("works through the CLI and parses the reconcile command", () => {
    const run = (args: string[], now = T0 + 1) => runCommand(args, { repoRoot: root, stateDir: state, now });
    run(["claim", "--issue", "7", "--owner", "a", "--run", "r1"], T0);
    const f = join(root, "cp.json");
    writeFileSync(f, JSON.stringify({ state: "working", remaining: ["x"] }));
    expect(run(["checkpoint-write", "--issue", "7", "--owner", "a", "--run", "r1", "--input", f, "--expect-seq", "0"])).toMatchObject({ code: 0, result: { seq: 1 } });
    expect(run(["checkpoint-read", "--issue", "7"])).toMatchObject({ code: 0, result: { checkpoint: { seq: 1 } } });
    expect(run(["checkpoint-write", "--issue", "7", "--owner", "a", "--run", "r1", "--input", join(root, "nope.json")]).code).toBe(1);
    expect(run(["checkpoint-write", "--issue", "7", "--owner", "a", "--run", "r1", "--input", f, "--expect-seq", "x"]).code).toBe(2);
    expect(parseArgs(["checkpoint-reconcile", "--issue", "7"])).toEqual({ command: "checkpoint-reconcile", issue: 7 });
  });
});
