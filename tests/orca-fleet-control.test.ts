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

import { main as orcaMain } from "../src/orca/cli.mjs";
import { normalizeConfig as nc, setActiveConfig as sac } from "../src/config.mjs";
import { getRun as gr, openState as os } from "../src/auto/state.mjs";

describe("plan-bound wave start", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "orca-wave-"));
    sac(nc({ repo: "o/r", stateDir: ".state" }, { repoRoot: root }));
    const git = (...a: string[]) => spawnSync("git", a, { cwd: root, encoding: "utf8" });
    git("init", "-q", "-b", "main"); git("config", "user.email", "t@e.x"); git("config", "user.name", "t");
    writeFileSync(join(root, "a"), "a"); git("add", "a"); git("commit", "-qm", "i");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const exec = ((command: string, args: string[], cwd: string) => {
    const out = (v: unknown) => ({ status: 0, stdout: JSON.stringify(v), stderr: "" });
    if (command === "gh" && args[0] === "issue") { const n = Number(args[2]); return n === 9 ? out({ number: n, title: "t", state: "OPEN", labels: [], body: "Blocked by #77" }) : n === 77 ? out({ state: "OPEN" }) : out({ number: n, title: `t${n}`, state: "OPEN", labels: [], body: "" }); }
    if (command === "gh") return out([]);
    if (command === "orca" && args[1] === "worker-list") return out({ result: { workers: [] } });
    if (command === "orca") return { status: 1, stdout: "", stderr: "n/a" };
    return spawnSync(command, args, { cwd, encoding: "utf8" });
  }) as never;
  const state = () => join(root, ".state");
  const roomy = () => ({ ok: true, totalMb: 7168, availableMb: 5000, cpus: 4, load1: 0.1, loadPerCpu: 0.03, swapUsedFraction: 0 });
  const pf = (list: string) => orcaMain(["fleet-preflight", "--issues", list], { repoRoot: root, exec }).result.planId;
  const start = (list: string, planId: string, extra: string[] = []) => orcaMain(["fleet-start", "--issues", list, "--plan-id", planId, "--owner", "op", "--run-prefix", "wave1", ...extra], { repoRoot: root, exec, readHostFn: roomy });

  it("claims every issue under a plan-bound identity, starts no worker, and registers learning runs", () => {
    const id = pf("1,2");
    const r = start("1,2", id);
    expect(r.result).toMatchObject({ ok: true, authorizes: false, claimed: [{ issue: 1, runId: "wave1-1" }, { issue: 2, runId: "wave1-2" }] });
    const db = os(join(state(), "state.db"));
    try { expect(gr(db, 1)).toMatchObject({ owner: "op", run_id: "wave1-1" }); } finally { db.close(); }
    expect(existsSync(join(state(), "learning.db"))).toBe(true);
  });

  it("refuses a stale plan, a missing plan id, a pause, an unready wave and bad identity without claiming anything", () => {
    const id = pf("1,2");
    expect(start("1,2", "0000000000000000").result).toMatchObject({ code: "STALE_PLAN" });
    expect(start("1,2", "").code).toBe(2);
    expect(orcaMain(["fleet-start", "--issues", "1,2", "--plan-id", id, "--owner", "op", "--run-prefix", "Bad Prefix"], { repoRoot: root, exec, readHostFn: roomy }).code).toBe(2);
    const unready = pf("9");
    expect(start("9", unready).result).toMatchObject({ code: "NOT_READY" });
    control({ stateDir: state(), action: "pause", expectRevision: 0, by: "op" });
    expect(start("1,2", id).result).toMatchObject({ code: "PAUSED" });
    const db = os(join(state(), "state.db"));
    try { expect(db.prepare("SELECT COUNT(*) AS n FROM runs").get()).toEqual({ n: 0 }); } finally { db.close(); }
  });

  it("is all-or-nothing: a refused claim releases only this call's earlier claims", () => {
    const id = pf("1,2");
    const db0 = os(join(state(), "state.db"));
    claimIssue(db0, { issue: 2, owner: "other", runId: "x", now: Date.now() });
    db0.close();
    const stalePlan = pf("1,2");
    // issue 2 now has a live lease, so the wave is no longer a fresh start
    expect(start("1,2", id).result).toMatchObject({ code: expect.stringMatching(/STALE_PLAN|NOT_READY/) });
    expect(stalePlan).not.toBe(id);
    const db = os(join(state(), "state.db"));
    try { expect(gr(db, 1)).toBeNull(); expect(gr(db, 2)).toMatchObject({ owner: "other" }); } finally { db.close(); }
  });
});

describe("startWave all-or-nothing", () => {
  it("releases only this call's earlier claims when a later claim is refused", async () => {
    const { startWave } = await import("../src/orca/fleet-control.mjs");
    const root2 = mkdtempSync(join(tmpdir(), "orca-wave2-"));
    try {
      const git = (...a: string[]) => spawnSync("git", a, { cwd: root2, encoding: "utf8" });
      git("init", "-q", "-b", "main"); git("config", "user.email", "t@e.x"); git("config", "user.name", "t");
      writeFileSync(join(root2, "a"), "a"); git("add", "a"); git("commit", "-qm", "i");
      const db = openState(":memory:");
      const exec = ((c: string, a: string[], cwd: string) => {
        const out = (v: unknown) => ({ status: 0, stdout: JSON.stringify(v), stderr: "" });
        if (c === "gh" && a[0] === "issue") return out({ number: Number(a[2]), title: "t", state: "OPEN", labels: [], body: "" });
        if (c === "gh") return out([]);
        if (c === "orca" && a[1] === "worker-list") return out({ result: { workers: [] } });
        if (c === "orca") return { status: 1, stdout: "", stderr: "" };
        return spawnSync(c, a, { cwd, encoding: "utf8" });
      }) as never;
      const state = join(root2, ".s");
      const plan = preflight({ repoRoot: root2, stateDir: state, issues: [1, 2, 3], db, exec });
      const released: number[] = [];
      const r = startWave({ repoRoot: root2, stateDir: state, issues: [1, 2, 3], expectPlanId: plan.planId, owner: "op", runPrefix: "w", db, exec,
        admitFn: () => ({ decision: "ADMIT" }), claim: ({ issue }: { issue: number }) => (issue === 3 ? { ok: false, code: "LEASE_CONFLICT" } : { ok: true }), release: ({ issue }: { issue: number }) => { released.push(issue); } });
      expect(r).toMatchObject({ ok: false, code: "CLAIM_REFUSED", issue: 3, refusal: "LEASE_CONFLICT", releasedEarlierClaims: [1, 2] });
      expect(released).toEqual([1, 2]);
      expect(startWave({ repoRoot: root2, stateDir: state, issues: [1, 2, 3], expectPlanId: plan.planId, owner: "op", runPrefix: "w", db, exec, admitFn: () => ({ decision: "QUEUE", reasons: ["load"] }), claim: () => ({ ok: true }), release: () => {} })).toMatchObject({ code: "HOST_CONSTRAINED" });
    } finally { rmSync(root2, { recursive: true, force: true }); }
  });
});
