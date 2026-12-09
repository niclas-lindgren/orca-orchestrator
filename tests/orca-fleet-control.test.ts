import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claimIssue, isPaused, openState } from "../src/auto/state.mjs";
import { runCommand } from "../src/auto/cli.mjs";
import { control, preflight, readControl } from "../src/orca/fleet-control.mjs";
import { parseArgs } from "../src/orca/cli.mjs";

const T0 = 1_000_000;

describe("fleet control", () => {
  let root: string;
  let state: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "orca-fleet-"));
    state = join(root, ".local/auto");
    const git = (...a: string[]) => spawnSync("git", a, { cwd: root, encoding: "utf8" });
    git("init", "-q", "-b", "main"); git("config", "user.email", "t@e.x"); git("config", "user.name", "t");
    writeFileSync(join(root, "a"), "a"); git("add", "a"); git("commit", "-qm", "i");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const issues: Record<number, { state?: string; body?: string; labels?: string[] }> = {
    1: {}, 2: {}, 3: { body: "Blocked by #9" }, 4: { state: "CLOSED" }, 5: { body: "depends on #1" }, 9: { state: "OPEN" }, 8: { state: "CLOSED" },
  };
  const exec = ((command: string, args: string[], cwd: string) => {
    const out = (v: unknown) => ({ status: 0, stdout: JSON.stringify(v), stderr: "" });
    if (command === "gh" && args[0] === "issue") {
      const n = Number(args[2]); const i = issues[n];
      if (!i) return { status: 1, stdout: "", stderr: "not found" };
      return out({ number: n, title: `t${n}`, state: i.state ?? "OPEN", labels: (i.labels ?? []).map((name) => ({ name })), body: i.body ?? "" });
    }
    if (command === "gh") return out([]);
    if (command === "orca" && args[1] === "worker-list") return out({ result: { workers: [] } });
    if (command === "orca") return { status: 1, stdout: "", stderr: "n/a" };
    return spawnSync(command, args, { cwd, encoding: "utf8" });
  }) as never;
  const pf = (list: number[], extra: Record<string, unknown> = {}) => preflight({ repoRoot: root, stateDir: state, issues: list, db: openState(":memory:"), exec, now: T0, ...extra });

  it("marks independent open issues ready, never authorizes, and gives a stable plan id", () => {
    const a = pf([1, 2]);
    expect(a).toMatchObject({ ok: true, authorizes: false, ready: true, wave: [{ issue: 1, eligible: true, authorityCheckRequired: true }, { issue: 2, eligible: true }] });
    expect(pf([1, 2]).planId).toBe(a.planId);
    expect(pf([1, 2], { expectPlanId: a.planId }).stale).toBe(false);
    expect(pf([1, 2], { expectPlanId: "deadbeef" }).stale).toBe(true);
  });

  it("flags blockers, closed or unreadable issues, in-wave dependencies and oversize waves", () => {
    const r = pf([3, 4, 5, 1, 77]);
    expect(r.ready).toBe(false);
    const by = Object.fromEntries(r.wave.map((w: { issue: number }) => [w.issue, w]));
    expect(by[3].problems.join()).toMatch(/#9/);
    expect(by[4].problems.join()).toMatch(/CLOSED/);
    expect(by[5].problems.join()).toMatch(/another issue in this wave/);
    expect(by[77]).toMatchObject({ eligible: false, operation: "STOP" });
    expect(r.waveProblems.join()).toMatch(/exceeds the fleet maximum/);
    expect(pf([1, 1])).toMatchObject({ ok: false, code: "INVALID_ARGS" });
    expect(pf([])).toMatchObject({ ok: false });
  });

  it("does not treat an already-claimed issue as a fresh start, and the plan id changes", () => {
    const db = openState(":memory:");
    const before = preflight({ repoRoot: root, stateDir: state, issues: [1], db, exec, now: T0 });
    claimIssue(db, { issue: 1, owner: "a", runId: "r1", now: T0 });
    const after = preflight({ repoRoot: root, stateDir: state, issues: [1], db, exec, now: T0 + 1 });
    expect(after.wave[0]).toMatchObject({ eligible: false, operation: "WAIT" });
    expect(after.planId).not.toBe(before.planId);
  });

  it("pauses and resumes new dispatch with a revision, refusing stale clients", () => {
    expect(control({ stateDir: state, action: "status" })).toMatchObject({ control: { revision: 0, paused: false } });
    expect(control({ stateDir: state, action: "pause", expectRevision: 0, by: "op", reason: "ci red", now: T0 })).toMatchObject({ ok: true, already: false, control: { revision: 1, paused: true } });
    expect(isPaused(state)).toBe(true);
    expect(control({ stateDir: state, action: "resume", expectRevision: 0, by: "other" })).toMatchObject({ ok: false, code: "STALE_CLIENT", current: { revision: 1 } });
    expect(control({ stateDir: state, action: "pause", expectRevision: 1, by: "op" })).toMatchObject({ ok: true, already: true });
    expect(control({ stateDir: state, action: "resume", expectRevision: 1, by: "op" })).toMatchObject({ ok: true, control: { revision: 2, paused: false } });
    expect(isPaused(state)).toBe(false);
    const log = readFileSync(join(state, "fleet-control.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(log.map((l) => [l.action, l.from, l.revision])).toEqual([["pause", 0, 1], ["resume", 1, 2]]);
    expect(control({ stateDir: state, action: "pause", by: "op" })).toMatchObject({ code: "INVALID_ARGS" });
    expect(control({ stateDir: state, action: "pause", expectRevision: 2 })).toMatchObject({ code: "INVALID_ARGS" });
  });

  it("states that pausing stops no worker and blocks claims through the existing pause file", () => {
    const r = control({ stateDir: state, action: "pause", expectRevision: 0, by: "op" });
    expect(r.effect).toMatch(/No running worker was stopped/);
    expect(runCommand(["claim", "--issue", "1", "--owner", "a", "--run", "r"], { repoRoot: root, stateDir: state, now: T0 })).toMatchObject({ code: 1, result: { code: "PAUSED" } });
    expect(pf([1]).ready).toBe(false);
  });

  it("reports an out-of-band pause or resume as inconsistent instead of hiding it, and a busy lock refuses", () => {
    control({ stateDir: state, action: "pause", expectRevision: 0, by: "op" });
    runCommand(["unpause"], { repoRoot: root, stateDir: state });
    expect(readControl(state)).toMatchObject({ revision: 1, paused: false, inconsistent: true });
    writeFileSync(join(state, "fleet-control.lock"), "");
    expect(control({ stateDir: state, action: "pause", expectRevision: 1, by: "op" })).toMatchObject({ code: "CONTROL_BUSY" });
    rmSync(join(state, "fleet-control.lock"));
    expect(control({ stateDir: state, action: "resume", expectRevision: 1, by: "op" })).toMatchObject({ ok: true, already: false });
    expect(existsSync(join(state, "fleet-control.lock"))).toBe(false);
  });

  it("parses the commands", () => {
    expect(parseArgs(["fleet-preflight", "--issues", "1,2"])).toMatchObject({ command: "fleet-preflight", issues: [1, 2] });
    expect(parseArgs(["fleet-preflight"])).toHaveProperty("error");
    expect(parseArgs(["fleet-control", "--action", "pause", "--expect-revision", "3", "--by", "op"])).toMatchObject({ action: "pause", expectRevision: 3 });
  });
});
