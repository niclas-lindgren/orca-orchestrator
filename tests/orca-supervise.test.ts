import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { adoptRun, bindNativeWorker, claimIssue, getRun, handoverRun, openState, unbindNativeWorker } from "../src/auto/state.mjs";
import { supervise } from "../src/orca/supervise.mjs";
import { parseArgs } from "../src/orca/cli.mjs";

const T0 = 1_000_000;
const TTL = 30 * 60_000;

describe("deterministic supervision wake", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "orca-sup-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
  const wt = () => { const p = join(dir, "wt"); mkdirSync(p, { recursive: true }); return p; };
  const setup = (bind: string | null = "ctx_1") => {
    const db = openState(":memory:");
    claimIssue(db, { issue: 7, owner: "a", runId: "r1", now: T0 });
    if (bind) bindNativeWorker(db, { issue: 7, owner: "a", runId: "r1", nativeRunId: "run_1", taskId: "t1", dispatchId: bind, worktree: `path:${wt()}`, now: T0 });
    return db;
  };
  const exec = (worker: Record<string, unknown> | null, status = 0) => ((cmd: string, args: string[]) => {
    if (cmd !== "orca") throw new Error(`unexpected ${cmd}`);
    if (status) return { status, stdout: "", stderr: "down" };
    return { status: 0, stdout: JSON.stringify({ result: { workers: worker ? [worker] : [] } }), stderr: "" };
  }) as never;
  const live = () => ({ dispatchId: "ctx_1", liveness: "live", workspace: `repo::${join(dir, "wt")}` });
  const go = (db: ReturnType<typeof openState>, e: never, extra: Record<string, unknown> = {}) =>
    supervise({ repoRoot: dir, issue: 7, owner: "a", runId: "r1", db, stateDir: join(dir, "state"), exec: e, now: T0 + 60_000, ...extra });

  it("renews exactly once for a verified live worker on this host", () => {
    const db = setup();
    const r = go(db, exec(live()));
    expect(r).toMatchObject({ ok: true, renewed: true, code: "RENEWED", leaseExpiresAt: T0 + 60_000 + TTL });
    expect(getRun(db, 7)).toMatchObject({ lease_expires_at: T0 + 60_000 + TTL, heartbeat_at: T0 + 60_000 });
  });

  it.each([
    ["unverifiable", { ...{ dispatchId: "ctx_1", workspace: "" }, liveness: "unverifiable" }, "WORKER_UNVERIFIABLE"],
    ["exited", { dispatchId: "ctx_1", liveness: "exited", state: "succeeded" }, "WORKER_EXITED"],
    ["unlisted", null, "WORKER_NOT_LISTED"],
  ])("does not renew for a %s worker", (_n, worker, code) => {
    const db = setup();
    const before = getRun(db, 7).lease_expires_at;
    expect(go(db, exec(worker as never))).toMatchObject({ renewed: false, code });
    expect(getRun(db, 7).lease_expires_at).toBe(before);
  });

  it("does not renew when Orca is unreadable, on a foreign host, or without evidence", () => {
    expect(go(setup(), exec(null, 1))).toMatchObject({ renewed: false, code: "ORCA_UNREADABLE" });
    expect(go(setup(), exec({ ...live(), workspace: "repo::/nonexistent/elsewhere" }))).toMatchObject({ renewed: false, code: "WRONG_HOST" });
    expect(go(setup(null), exec(live()))).toMatchObject({ renewed: false, code: "NO_CUSTODY_EVIDENCE" });
    expect(go(setup("pending:req1"), exec(live()))).toMatchObject({ renewed: false, code: "BINDING_PROVISIONAL" });
  });

  it("stops at the custody ceiling instead of extending abandoned custody forever", () => {
    const db = setup();
    expect(go(db, exec(live()), { maxCustodyMs: 30_000 })).toMatchObject({ renewed: false, code: "CUSTODY_CEILING" });
  });

  it("never revives a lapsed lease and is fenced after adoption or handover", () => {
    const db = setup();
    expect(go(db, exec(live()), { now: T0 + TTL + 1 })).toMatchObject({ renewed: false, code: "LEASE_LAPSED" });
    adoptRun(db, { issue: 7, owner: "b", runId: "r2", fromRunId: "r1", now: T0 + TTL + 2 });
    expect(go(db, exec(live()), { now: T0 + TTL + 3 })).toMatchObject({ renewed: false, code: "LEASE_NOT_HELD" });
    const db2 = setup();
    handoverRun(db2, { issue: 7, owner: "a", runId: "r1", now: T0 + 1 });
    expect(go(db2, exec(live()))).toMatchObject({ renewed: false, code: "LEASE_LAPSED" });
  });

  it("honours pause and terminal runs, and duplicate supervisors are idempotent", () => {
    const db = setup();
    mkdirSync(join(dir, "state"), { recursive: true });
    writeFileSync(join(dir, "state", "PAUSED"), "");
    const paused = go(db, exec(live()));
    expect(paused).toMatchObject({ renewed: false, code: "PAUSED" });
    rmSync(join(dir, "state", "PAUSED"), { force: true });
    const a = go(db, exec(live()));
    const b = go(db, exec(live()));
    expect(a.renewed && b.renewed).toBe(true);
    expect(getRun(db, 7).lease_expires_at).toBe(T0 + 60_000 + TTL);
    db.prepare("UPDATE runs SET state = 'PARKED' WHERE issue = 7").run();
    expect(go(db, exec(live()))).toMatchObject({ renewed: false, code: "RUN_TERMINAL" });
  });

  describe("fail-closed liveness and fresh-clock fencing", () => {
    const clocked = (start: number) => { const c = { t: start }; return { c, now: () => c.t }; };
    const advancing = (c: { t: number }, to: number, worker: Record<string, unknown> | null, during: () => void = () => {}) => ((cmd: string) => {
      if (cmd !== "orca") throw new Error(`unexpected ${cmd}`);
      c.t = to; during();
      return { status: 0, stdout: JSON.stringify({ result: { workers: worker ? [worker] : [] } }), stderr: "" };
    }) as never;

    it.each([["no liveness field", {}], ["ready task state", { state: "ready" }], ["failed task state", { state: "failed" }], ["unrecognized liveness", { liveness: "weird" }]])("does not renew on %s", (_n, extra) => {
      const db = setup();
      const before = getRun(db, 7).lease_expires_at;
      expect(go(db, exec({ dispatchId: "ctx_1", workspace: `repo::${join(dir, "wt")}`, ...extra }))).toMatchObject({ renewed: false, code: "WORKER_UNVERIFIABLE" });
      expect(getRun(db, 7).lease_expires_at).toBe(before);
    });

    it("explicit native liveness wins over contradictory Task status", () => {
      expect(go(setup(), exec({ ...live(), state: "failed" }))).toMatchObject({ renewed: true, code: "RENEWED" });
      const db = setup();
      expect(go(db, exec({ ...live(), state: "ready", liveness: "exited" }))).toMatchObject({ renewed: false, code: "WORKER_EXITED" });
    });

    it("does not renew with a stale timestamp when the lease expires during the executor call", () => {
      const db = setup();
      const { c, now } = clocked(T0 + 60_000);
      const r = supervise({ repoRoot: dir, issue: 7, owner: "a", runId: "r1", db, stateDir: join(dir, "state"), now, exec: advancing(c, T0 + TTL + 20, live()) });
      expect(r).toMatchObject({ ok: true, renewed: false, code: "LEASE_LAPSED" });
      expect(getRun(db, 7).lease_expires_at).toBe(T0 + TTL);
    });

    it("renews from the fresh clock taken after external work", () => {
      const db = setup();
      const { c, now } = clocked(T0 + 60_000);
      const r = supervise({ repoRoot: dir, issue: 7, owner: "a", runId: "r1", db, stateDir: join(dir, "state"), now, exec: advancing(c, T0 + 120_000, live()) });
      expect(r).toMatchObject({ renewed: true, leaseExpiresAt: T0 + 120_000 + TTL });
      expect(getRun(db, 7)).toMatchObject({ lease_expires_at: T0 + 120_000 + TTL, heartbeat_at: T0 + 120_000 });
    });

    const during = (mutate: (db: ReturnType<typeof openState>) => void) => {
      const db = setup();
      const { c, now } = clocked(T0 + 60_000);
      const r = supervise({ repoRoot: dir, issue: 7, owner: "a", runId: "r1", db, stateDir: join(dir, "state"), now, exec: advancing(c, T0 + 61_000, live(), () => mutate(db)) });
      return { db, r };
    };

    it("does not renew a binding rebound by the same owner during external work", () => {
      const { db, r } = during((d) => {
        unbindNativeWorker(d, { issue: 7, owner: "a", runId: "r1", dispatchId: "ctx_1", now: T0 + 60_500 });
        bindNativeWorker(d, { issue: 7, owner: "a", runId: "r1", nativeRunId: "run_1", taskId: "t1", dispatchId: "ctx_2", worktree: `path:${join(dir, "wt")}`, now: T0 + 60_500 });
      });
      expect(r).toMatchObject({ renewed: false, code: "BINDING_CHANGED" });
      expect(getRun(db, 7)).toMatchObject({ native_dispatch_id: "ctx_2", lease_expires_at: T0 + TTL });
    });

    it("does not renew a run adopted by another owner during external work", () => {
      const { db, r } = during((d) => { d.prepare("UPDATE runs SET owner = 'b', run_id = 'r2' WHERE issue = 7").run(); });
      expect(r).toMatchObject({ renewed: false, code: "LEASE_LAPSED" });
      expect(getRun(db, 7)).toMatchObject({ owner: "b", lease_expires_at: T0 + TTL });
    });

    it("does not renew when pause is set during external work", () => {
      const { db, r } = during(() => { mkdirSync(join(dir, "state"), { recursive: true }); writeFileSync(join(dir, "state", "PAUSED"), ""); });
      expect(r).toMatchObject({ renewed: false, code: "PAUSED" });
      expect(getRun(db, 7).lease_expires_at).toBe(T0 + TTL);
    });

    it("does not renew when the run turns terminal during external work", () => {
      const { db, r } = during((d) => { d.prepare("UPDATE runs SET state = 'PARKED' WHERE issue = 7").run(); });
      expect(r).toMatchObject({ renewed: false, code: "RUN_TERMINAL" });
      expect(getRun(db, 7).lease_expires_at).toBe(T0 + TTL);
    });

    it("does not renew when the custody ceiling is crossed during external work", () => {
      const db = setup();
      const { c, now } = clocked(T0 + 10_000);
      const r = supervise({ repoRoot: dir, issue: 7, owner: "a", runId: "r1", db, stateDir: join(dir, "state"), now, maxCustodyMs: 30_000, exec: advancing(c, T0 + 40_000, live()) });
      expect(r).toMatchObject({ renewed: false, code: "CUSTODY_CEILING" });
      expect(getRun(db, 7).lease_expires_at).toBe(T0 + TTL);
    });
  });

  it("rejects bad ttl and parses the command", () => {
    expect(go(setup(), exec(live()), { ttlMs: 24 * 60 * 60_000 })).toMatchObject({ ok: false, code: "INVALID_ARGS" });
    expect(parseArgs(["supervise", "--issue", "7", "--owner", "a", "--run", "r1", "--ttl-min", "10"])).toMatchObject({ command: "supervise", ttlMs: 600_000 });
    expect(parseArgs(["supervise", "--issue", "7", "--owner", "a"])).toHaveProperty("error");
  });

  it("reports pending check recommendation on successful renewal", () => {
    const db = setup();
    const r = go(db, exec(live()));
    expect(r).toMatchObject({ ok: true, renewed: true, code: "RENEWED", pendingCheck: "orca next-action --issue 7; orca resume-report --issue 7" });
  });

  it("includes stall diagnosis when diagnose is enabled", () => {
    const db = setup();
    const r = go(db, exec(live()), { diagnose: true });
    expect(r).toHaveProperty("stallDiagnosis");
    expect(typeof r.stallDiagnosis).toBe("object");
    expect(r.stallDiagnosis).toEqual({ totalStalled: 0, byReason: {}, details: [] });
    expect(r.pendingCheck).toBe("orca next-action --issue 7; orca resume-report --issue 7");
  });

  it("counts observed blockers and measures age from native binding, not lease expiry", () => {
    const db = setup();
    for (const [issue, dispatchId] of [[8, "ctx_old"], [9, "pending:old"]] as const) {
      claimIssue(db, { issue, owner: "other", runId: `r${issue}`, now: T0 });
      bindNativeWorker(db, { issue, owner: "other", runId: `r${issue}`, nativeRunId: "run_other", taskId: `t${issue}`, dispatchId, worktree: `path:${wt()}-${issue}`, now: T0 });
      db.prepare("UPDATE runs SET native_bound_at = ? WHERE issue = ?").run(T0 - 9 * 3_600_000, issue);
    }
    const r = go(db, exec(live()));
    expect(r.stallDiagnosis).toMatchObject({ totalStalled: 1, byReason: { custody_ceiling_exceeded: 1 }, details: [{ issue: 8, ageHours: 9 }] });
  });

  it("omits stall diagnosis when diagnose is false", () => {
    const db = setup();
    const r = go(db, exec(live()), { diagnose: false });
    expect(r.stallDiagnosis).toBeNull();
  });
});

import { renderSuperviseUnit } from "../src/orca/supervise-unit.mjs";

describe("supervise unit rendering", () => {
  const base = { issue: 7, owner: "a", runId: "r1", repoRoot: "/srv/repo", cli: "/srv/pkg/bin/orca-orchestrator.mjs" };
  it("renders a reviewable service and timer without installing anything", () => {
    const r = renderSuperviseUnit(base);
    expect(r).toMatchObject({ ok: true, name: "orca-supervise-7" });
    expect(r.files["orca-supervise-7.service"]).toContain("orca supervise --issue 7 --owner a --run r1 --ttl-min 30");
    expect(r.files["orca-supervise-7.service"]).toContain("Type=oneshot");
    expect(r.files["orca-supervise-7.timer"]).toContain("OnUnitActiveSec=10min");
    expect(r.install.join("\n")).toContain("review");
  });
  it("rejects injection, unsafe paths and intervals that would outlive the lease", () => {
    expect(renderSuperviseUnit({ ...base, owner: "a\nExecStartPre=rm -rf /" })).toMatchObject({ ok: false, code: "INVALID_ARGS" });
    expect(renderSuperviseUnit({ ...base, runId: "r 1" })).toMatchObject({ ok: false });
    expect(renderSuperviseUnit({ ...base, repoRoot: "/srv/my repo" })).toMatchObject({ ok: false });
    expect(renderSuperviseUnit({ ...base, everyMin: 45 })).toMatchObject({ ok: false });
    expect(renderSuperviseUnit({ ...base, everyMin: 20, ttlMin: 10 })).toMatchObject({ ok: false });
    expect(renderSuperviseUnit({ ...base, issue: 0 })).toMatchObject({ ok: false });
  });
});