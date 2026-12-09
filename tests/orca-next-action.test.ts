import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claimIssue, openState } from "../src/auto/state.mjs";
import { OPERATIONS, nextAction, nextActionFrom } from "../src/orca/next-action.mjs";
import { parseArgs } from "../src/orca/cli.mjs";

const T0 = 1_000_000;
const later = T0 + 30 * 60_000 + 1;

describe("typed next-action", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "orca-next-"));
    const git = (...a: string[]) => spawnSync("git", a, { cwd: root, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    writeFileSync(join(root, "a.txt"), "a");
    git("add", "a.txt");
    git("commit", "-qm", "init");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const world = (opts: { prs?: unknown[]; ghDown?: boolean } = {}) => ((command: string, args: string[], cwd: string) => {
    const out = (v: unknown) => ({ status: 0, stdout: JSON.stringify(v), stderr: "" });
    if (command === "orca" && args[1] === "worker-list") return out({ result: { workers: [] } });
    if (command === "orca") return { status: 1, stdout: "", stderr: "none" };
    if (command === "gh") return opts.ghDown ? { status: 1, stdout: "", stderr: "offline" } : out(opts.prs ?? []);
    return spawnSync(command, args, { cwd, encoding: "utf8" });
  }) as never;
  const run = (db: ReturnType<typeof openState>, exec: never, now = later) =>
    nextAction({ repoRoot: root, issue: 7, db, stateDir: join(root, ".local/auto"), exec, now });

  it("starts fresh only when nothing exists, and is read-only", () => {
    const db = openState(":memory:");
    const verdict = run(db, world());
    expect(verdict).toMatchObject({ operation: "CLAIM_AND_LAUNCH", mutates: true, basis: "START_FRESH" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM runs").get()).toMatchObject({ n: 0 });
  });

  it("waits on a live lease and reports observed identity", () => {
    const db = openState(":memory:");
    claimIssue(db, { issue: 7, owner: "a", runId: "r1", now: T0 });
    expect(run(db, world(), T0 + 1)).toMatchObject({ operation: "WAIT", mutates: false, observed: { leaseRunId: "r1", leaseLive: true } });
  });

  it("requires adoption of the inspected run once the lease expired", () => {
    const db = openState(":memory:");
    claimIssue(db, { issue: 7, owner: "a", runId: "r1", now: T0 });
    const verdict = run(db, world());
    expect(verdict).toMatchObject({ operation: "ADOPT_AND_RELAUNCH", mutates: true, observed: { leaseRunId: "r1", leaseLive: false } });
  });

  it("fails closed when a source is unreadable", () => {
    const db = openState(":memory:");
    expect(run(db, world({ ghDown: true }))).toMatchObject({ operation: "STOP", mutates: false, basis: "UNRELIABLE" });
  });

  it("stops on a merged PR cleanup mapping only via CLEANUP, never a merge operation", () => {
    const db = openState(":memory:");
    claimIssue(db, { issue: 7, owner: "a", runId: "r1", now: T0 });
    const verdict = run(db, world({ prs: [{ number: 3, state: "MERGED", headRefOid: "a".repeat(40) }] }));
    expect(verdict.operation).toBe("CLEANUP");
    expect(Object.keys(OPERATIONS).some((k) => /MERGE/.test(k))).toBe(false);
  });

  it("maps unknown or malformed input to STOP", () => {
    expect(nextActionFrom({ ok: true, recommendation: "SOMETHING_NEW" } as never)).toMatchObject({ operation: "STOP", mutates: false });
    expect(nextActionFrom({ ok: false } as never)).toMatchObject({ operation: "STOP" });
    expect(nextActionFrom(undefined as never)).toMatchObject({ operation: "STOP" });
  });

  it("parses the command like resume-report", () => {
    expect(parseArgs(["next-action", "--issue", "7"])).toEqual({ command: "next-action", issue: 7 });
    expect(parseArgs(["next-action", "--issue", "x"])).toHaveProperty("error");
  });
});
