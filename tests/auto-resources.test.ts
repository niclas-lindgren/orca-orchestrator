import { mkdtempSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCommand } from "../src/auto/cli.mjs";
import { adoptRun, claimIssue, openState } from "../src/auto/state.mjs";
import { acquireResource, adoptResources, checkResource, listResources, reclaimResource, releaseResource, listQueueWaiters } from "../src/auto/resources.mjs";

const T0 = 1_000_000;
const TTL = 30 * 60_000;
const R = "review-browser";
const dispatchId = "ctx_6583b1f39e10";
const session = "58a9f2ea-2f62-458f-8937-19ccd4cc8247";
const workerOwner = `orca_session_id:${session}`;
const issue58Owner = "orca-session-58a9f2ea-2f62-458f-8937-19ccd4cc8247";
const retrySession = "b7ac959d-d1aa-4f68-a2b4-a4a68bea1307";

// Relevant fields from the actual Orca 1.4.309 worker-show --json --full for #58.
function nativeReceipt(state = "failed", stage = "settled", id = dispatchId, endpointSession = session) {
  return { id: "worker-show-request", ok: true, result: {
    dispatch: { id, status: "failed", hostScope: { kind: "local", hostId: "local" }, processIncarnation: `structured:${endpointSession}`, retryOfDispatchId: id === dispatchId ? null : dispatchId },
    worker: { dispatchId: id, state, stage },
    projection: { id, dispatchId: id, host: { kind: "local", id: "local" }, outcome: state, liveness: { verdict: "exited", source: "resource_release" },
      resource: { id: "wtr_e00fc104376e", ownerDispatchId: id, terminalState: "released", state: "released", releaseState: "released" } },
    terminalResource: { id: "wtr_e00fc104376e", originDispatchId: id, ownerDispatchId: id, ownershipState: "released", releaseState: "released", endpointIncarnation: `structured:${endpointSession}` },
    handedOnTo: null, terminal: null, observation: { status: "exited", exactWorker: true, addressable: false },
  } };
}

const response = (receipt = nativeReceipt()) => ({ status: 0, stdout: JSON.stringify(receipt) });

function withGrantTest(fn: (ctx: { run: (args: string[]) => ReturnType<typeof runCommand>; dir: string; setExec: (f: (...args: any[]) => any) => void; setClock: (at: number) => void }) => void, resource = R, owner = workerOwner, host = "local") {
  const dir = mkdtempSync(join(tmpdir(), "orca-res-native-"));
  try {
    let exec = (..._args: any[]): any => { throw new Error("unexpected native read"); };
    let at = T0 + 1;
    const run = (args: string[]) => runCommand(args, { repoRoot: dir, stateDir: dir, now: T0 + 1, clock: () => at, exec });
    expect(run(["claim", "--issue", "1", "--owner", owner, "--run", "r1"]).code).toBe(0);
    expect(run(["claim", "--issue", "2", "--owner", "b", "--run", "r2"]).code).toBe(0);
    expect(run(["resource-acquire", "--resource", resource, "--issue", "1", "--owner", owner, "--run", "r1", "--dispatch", dispatchId, "--host", host, "--operation", "test"]).code).toBe(0);
    fn({ run, dir, setExec: (f) => { exec = f; }, setClock: (time) => { at = time; } });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const acquireNext = (resource = R) => ["resource-acquire", "--resource", resource, "--issue", "2", "--owner", "b", "--run", "r2", "--host", "local", "--operation", "test"];
const reclaim = (resource = R) => ["resource-reclaim", "--resource", resource];

describe("native resource holder proof", () => {
  it.each(["resource-reclaim", "resource-acquire"])("accepts the exact #58 owner and native proof via %s", (command) => {
    withGrantTest(({ run, dir, setExec }) => {
      const db = openState(join(dir, "state.db"));
      db.prepare("UPDATE runs SET lease_expires_at = ? WHERE issue = 1").run(T0);
      db.close();
      setExec(() => response());
      expect(run(command === "resource-reclaim" ? reclaim() : acquireNext())).toMatchObject({ code: 0, result: {
        reclaimed: { owner: issue58Owner, dispatchId, token: 1 },
        holderProof: { status: "dead", state: "failed", stage: "settled", liveness: "exited", terminalState: "released" },
      } });
    }, R, issue58Owner, hostname());
  });

  it.each([
    ["retry dispatch returned for the original", "ctx_retry", "dispatch-mismatch"],
    ["different session behind the exact dispatch", dispatchId, "owner-session-mismatch"],
  ])("refuses a %s", (_name, id, reason) => {
    // A released replacement must not be used as proof for the old grant.
    // Use an adverse settlement so neither refusal relies on outcome filtering.
    withGrantTest(({ run, setExec }) => {
      setExec(() => response(nativeReceipt("failed", "settled", id, retrySession)));
      const holderProof = { status: "unproven", reason };
      expect(run(reclaim())).toMatchObject({ code: 1, result: { code: "HOLDER_LIVE", holderProof } });
      // #63: a different worker is parked in the review-browser queue instead of being refused,
      // and the unproven holder keeps the grant — queueing never displaces it.
      expect(run(acquireNext())).toMatchObject({ code: 0, result: { ok: true, queued: true, position: 1, totalWaiters: 1 } });
      expect(run(["resource-status", "--resource", R]).result.grants).toMatchObject([{ token: 1, owner: issue58Owner }]);
    }, R, issue58Owner);
  });

  it.each([["failed", "settled"], ["stopped", "process_stopped"], ["abandoned", "abandoned"]])("automatically replaces a %s and released worker's browser grant", (state, stage) => {
    withGrantTest(({ run, setExec }) => {
      const calls: unknown[] = [];
      setExec((command, args) => { calls.push([command, args]); return response(nativeReceipt(state, stage)); });
      expect(run(acquireNext())).toMatchObject({ code: 0, result: {
        grant: { token: 2, issue: 2 }, reclaimed: { token: 1, dispatchId }, holderProof: { status: "dead", state, stage },
      } });
      expect(calls).toEqual([["orca", ["orchestration", "worker-show", "--environment", "local", "--dispatch", dispatchId, "--json", "--full"]]]);
      expect(run(["resource-release", "--resource", R, "--issue", "1", "--owner", workerOwner, "--run", "r1", "--token", "1"])).toMatchObject({ result: { code: "STALE_RELEASE" } });
    });
  });

  it("explicitly reclaims an exact dead holder without expiring or transferring its lease", () => {
    withGrantTest(({ run, setExec }) => {
      setExec(() => response());
      expect(run(reclaim())).toMatchObject({ code: 0, result: { reclaimed: { token: 1 }, holderProof: { status: "dead", liveness: "exited", terminalState: "released" } } });
      expect(run(["status", "--issue", "1"]).result.runs[0]).toMatchObject({ owner: workerOwner, run_id: "r1", lease_expires_at: T0 + 1 + TTL });
      expect(run(acquireNext())).toMatchObject({ result: { grant: { token: 2 } } });
    });
  });

  it("never reclaims a live native holder, even if its run row was removed", () => {
    withGrantTest(({ run, dir, setExec }) => {
      const db = openState(join(dir, "state.db"));
      db.prepare("DELETE FROM runs WHERE issue = 1").run();
      db.close();
      const receipt = nativeReceipt();
      receipt.result.projection.liveness.verdict = "live";
      setExec(() => response(receipt));
      expect(run(reclaim())).toMatchObject({ result: { code: "HOLDER_LIVE" } });
      // The live native holder is never displaced; the contender only waits in the queue.
      expect(run(acquireNext())).toMatchObject({ code: 0, result: { ok: true, queued: true, position: 1, totalWaiters: 1 } });
      expect(run(["resource-status", "--resource", R]).result.grants).toMatchObject([{ token: 1, owner: workerOwner }]);
    });
  });

  it.each([
    ["missing dispatch", "worker-show-failed", () => ({ status: 1, stdout: "" })],
    ["unreadable response", "worker-show-unreadable", () => ({ status: 0, stdout: "{" })],
    ["unavailable CLI", "worker-show-failed", () => { throw new Error("ENOENT"); }],
    ["unknown liveness", "worker-exit-unproven", () => { const x = nativeReceipt(); x.result.projection.liveness.verdict = "unverifiable"; return response(x); }],
    ["unreleased terminal", "terminal-not-released", () => { const x = nativeReceipt("abandoned", "abandoned"); x.result.projection.resource.terminalState = "retained"; return response(x); }],
    ["wrong dispatch", "dispatch-mismatch", () => { const x = nativeReceipt(); x.result.dispatch.id = "ctx_another"; return response(x); }],
    ["handed-on terminal", "terminal-resource-mismatch", () => { const x = nativeReceipt(); x.result.terminalResource.ownerDispatchId = "ctx_another"; return response(x); }],
    ["wrong dispatch session", "dispatch-session-mismatch", () => { const x = nativeReceipt(); x.result.dispatch.processIncarnation = `structured:${retrySession}`; return response(x); }],
    ["foreign native host", "native-host-mismatch", () => { const x = nativeReceipt(); x.result.dispatch.hostScope.hostId = "foreign"; return response(x); }],
    ["not settled", "worker-not-settled", () => response(nativeReceipt("failed", "release_pending"))],
  ])("fails closed on %s after the lease row is gone", (_name, reason, exec) => {
    withGrantTest(({ run, setExec, dir }) => {
      const db = openState(join(dir, "state.db"));
      db.prepare("DELETE FROM runs WHERE issue = 1").run();
      db.close();
      setExec(exec);
      const holderProof = { status: "unproven", reason };
      expect(run(reclaim())).toMatchObject({ result: { code: "OWNERSHIP_UNCERTAIN", holderStatus: "uncertain", holderProof } });
      // Fail-closed: the unproven holder is never displaced, so the contender is only parked in the queue.
      expect(run(acquireNext())).toMatchObject({ code: 0, result: { ok: true, queued: true, position: 1, totalWaiters: 1 } });
      expect(run(["resource-status", "--resource", R]).result.grants).toMatchObject([{ token: 1, holderStatus: "uncertain" }]);
    });
  });

  it("refuses a grant on another host without consulting local Orca", () => {
    withGrantTest(({ run }) => {
      expect(run(reclaim())).toMatchObject({ code: 1, result: { holderProof: { status: "unproven", reason: "grant-host-not-local" } } });
    }, R, issue58Owner, "other-host");
  });

  it("lists all grants or only the exact resource named by --resource", () => {
    withGrantTest(({ run }) => {
      expect(run(acquireNext("gate:full")).code).toBe(0);
      const status = (...options: string[]) => run(["resource-status", ...options]);
      const all = status().result.grants;
      expect(all.map((grant: { resource: string }) => grant.resource)).toEqual(["gate:full", R]);
      expect(status("--resource", R)).toEqual({ code: 0, result: { ok: true, grants: [all[1]] } });
      expect(status("--resource", "review")).toEqual({ code: 0, result: { ok: true, grants: [] } });
    });
  });

  it("can diagnose death without releasing a grant for a potentially independent process", () => {
    withGrantTest(({ run, setExec }) => {
      setExec(() => response());
      expect(run(reclaim("gate:full"))).toMatchObject({ result: { code: "OWNERSHIP_UNCERTAIN", holderStatus: "dead" } });
      expect(run(acquireNext("gate:full"))).toMatchObject({ result: { code: "RESOURCE_HELD", holderStatus: "dead" } });
    }, "gate:full");
  });

  it.each(["resource-acquire", "resource-reclaim"])("discards the proof if the grant changes during %s", (command) => {
    withGrantTest(({ run, dir, setExec }) => {
      setExec(() => {
        const db = openState(join(dir, "state.db"));
        try {
          if (!releaseResource(db, { resource: R, token: 1, issue: 1, owner: workerOwner, runId: "r1" }).ok) return { status: 1 };
          acquireResource(db, { resource: R, issue: 1, owner: workerOwner, runId: "r1", host: "local", operation: "replacement", now: T0 + 1 });
          return response();
        } finally { db.close(); }
      });
      const result = run(command === "resource-acquire" ? acquireNext() : reclaim());
      if (command === "resource-acquire") {
        // The discarded proof cannot reclaim; the contender is parked behind the replacement grant.
        expect(result).toMatchObject({ code: 0, result: { ok: true, queued: true, position: 1, totalWaiters: 1 } });
      } else {
        expect(result).toMatchObject({ code: 1, result: { holder: { token: 2 } } });
      }
      expect(run(["resource-status"]).result.grants).toMatchObject([{ token: 2, operation: "replacement" }]);
    });
  });

  it("keeps the old grant if the fleet pauses while Orca is read", () => {
    withGrantTest(({ run, setExec }) => {
      setExec(() => { run(["pause"]); return response(); });
      expect(run(acquireNext())).toMatchObject({ result: { code: "PAUSED" } });
      expect(run(["resource-status"]).result.grants).toMatchObject([{ token: 1 }]);
    });
  });

  it("keeps the old grant if the contender's lease expires while Orca is read", () => {
    withGrantTest(({ run, setExec, setClock }) => {
      setExec(() => { setClock(T0 + 2 + TTL); return response(); });
      expect(run(acquireNext())).toMatchObject({ result: { code: "LEASE_LOST" } });
      expect(run(["resource-status"]).result.grants).toMatchObject([{ token: 1 }]);
    });
  });
});

describe("fenced resource grants", () => {
  const setup = () => {
    const db = openState(":memory:");
    claimIssue(db, { issue: 1, owner: "a", runId: "r1", now: T0 });
    claimIssue(db, { issue: 2, owner: "b", runId: "r2", now: T0 });
    return db;
  };
  const acq = (db: ReturnType<typeof openState>, issue = 1, owner = "a", runId = "r1", extra = {}) =>
    acquireResource(db, { resource: R, issue, owner, runId, host: "h1", operation: "review-send", now: T0 + 1, ...extra });

  it("grants once, is idempotent for the same holder, queues a different contender and refuses a same-holder re-acquire", () => {
    const db = setup();
    const first = acq(db);
    expect(first).toMatchObject({ ok: true, already: false, grant: { token: 1, issue: 1 } });
    expect(acq(db)).toMatchObject({ ok: true, already: true, grant: { token: 1 } });
    // #63: a different worker queues behind the live holder; the single grant itself never doubles.
    expect(acq(db, 2, "b", "r2")).toMatchObject({ ok: true, queued: true, position: 1, totalWaiters: 1 });
    expect(listResources(db, { now: T0 + 1 })).toMatchObject([{ resource: R, token: 1, issue: 1, holderStatus: "live" }]);
    expect(acq(db, 1, "a", "r1", { operation: "review-wait" })).toMatchObject({ code: "RESOURCE_HELD" });
  });

  it("requires a live lease to acquire", () => {
    const db = setup();
    expect(acq(db, 1, "a", "r1", { now: T0 + TTL + 1 })).toMatchObject({ code: "LEASE_LOST" });
    expect(acq(db, 1, "a", "wrong")).toMatchObject({ code: "LEASE_LOST" });
    expect(acquireResource(db, { resource: "Bad Name", issue: 1, owner: "a", runId: "r1", host: "h", operation: "x" })).toMatchObject({ code: "INVALID_ARGS" });
  });

  it("releases only with the exact token and identity; a stale release cannot free a newer grant", () => {
    const db = setup();
    acq(db);
    expect(releaseResource(db, { resource: R, token: 99, issue: 1, owner: "a", runId: "r1" })).toMatchObject({ code: "STALE_RELEASE" });
    expect(releaseResource(db, { resource: R, token: 1, issue: 2, owner: "b", runId: "r2" })).toMatchObject({ code: "STALE_RELEASE" });
    expect(releaseResource(db, { resource: R, token: 1, issue: 1, owner: "a", runId: "r1" })).toMatchObject({ ok: true, already: false });
    expect(releaseResource(db, { resource: R, token: 1, issue: 1, owner: "a", runId: "r1" })).toMatchObject({ ok: true, already: true });
    // The next grant gets a higher token, so the old holder's late release is stale.
    expect(acq(db, 2, "b", "r2")).toMatchObject({ grant: { token: 2 } });
    expect(releaseResource(db, { resource: R, token: 1, issue: 1, owner: "a", runId: "r1" })).toMatchObject({ code: "STALE_RELEASE", currentToken: 2 });
  });

  it("never releases on timeout: a lapsed holder stays uncertain and cannot be reclaimed", () => {
    const db = setup();
    acq(db);
    const late = T0 + TTL * 5;
    expect(listResources(db, { now: late })[0]).toMatchObject({ holderStatus: "uncertain" });
    expect(reclaimResource(db, { resource: R, now: late })).toMatchObject({ ok: false, code: "OWNERSHIP_UNCERTAIN" });
    expect(reclaimResource(db, { resource: R, now: T0 + 2 })).toMatchObject({ ok: false, code: "HOLDER_LIVE" });
    expect(acq(db, 2, "b", "r2", { now: late })).toMatchObject({ code: "LEASE_LOST" });
  });

  it("reclaims only when the holder run provably no longer exists", () => {
    const db = setup();
    acq(db);
    db.prepare("UPDATE runs SET state = 'FAILED', lease_expires_at = NULL, owner = NULL WHERE issue = 1").run();
    expect(reclaimResource(db, { resource: R, now: T0 + 5 })).toMatchObject({ ok: true, reclaimed: { issue: 1 } });
    acq(db, 2, "b", "r2");
    db.prepare("DELETE FROM runs WHERE issue = 2").run();
    expect(reclaimResource(db, { resource: R, now: T0 + 5 })).toMatchObject({ ok: true, already: false });
    expect(reclaimResource(db, { resource: R })).toMatchObject({ ok: true, already: true });
  });

  it("moves a grant to the adopting run under a new token and fences the old holder", () => {
    const db = setup();
    acq(db);
    const later = T0 + TTL + 5;
    adoptRun(db, { issue: 1, owner: "c", runId: "r3", fromRunId: "r1", now: later });
    expect(adoptResources(db, { issue: 1, owner: "c", runId: "r3", fromRunId: "r1", now: later })).toMatchObject({ ok: true, moved: [{ token: 2, runId: "r3" }] });
    expect(checkResource(db, { resource: R, token: 1, issue: 1, owner: "a", runId: "r1", now: later })).toMatchObject({ code: "STALE_GRANT" });
    expect(checkResource(db, { resource: R, token: 2, issue: 1, owner: "c", runId: "r3", now: later })).toMatchObject({ ok: true });
    expect(releaseResource(db, { resource: R, token: 1, issue: 1, owner: "a", runId: "r1" })).toMatchObject({ code: "STALE_RELEASE" });
    expect(adoptResources(db, { issue: 1, owner: "x", runId: "r9", fromRunId: "r3", now: later })).toMatchObject({ code: "LEASE_LOST" });
  });

  it("survives restart and keeps tokens monotonic", () => {
    const dir = mkdtempSync(join(tmpdir(), "orca-res-"));
    try {
      const path = join(dir, "state.db");
      let db = openState(path);
      claimIssue(db, { issue: 1, owner: "a", runId: "r1", now: T0 });
      acq(db);
      db.close();
      db = openState(path);
      expect(listResources(db, { now: T0 + 1 })).toMatchObject([{ resource: R, token: 1, holderStatus: "live" }]);
      releaseResource(db, { resource: R, token: 1, issue: 1, owner: "a", runId: "r1" });
      expect(acq(db)).toMatchObject({ grant: { token: 2 } });
      db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("is reachable through the auto CLI and refuses while paused", () => {
    const dir = mkdtempSync(join(tmpdir(), "orca-res-cli-"));
    try {
      const run = (args: string[], now = T0 + 1) => runCommand(args, { repoRoot: dir, stateDir: dir, now });
      expect(run(["claim", "--issue", "1", "--owner", "a", "--run", "r1"], T0).result.ok).toBe(true);
      const base = ["--resource", R, "--issue", "1", "--owner", "a", "--run", "r1"];
      const got = run(["resource-acquire", ...base, "--host", "h1", "--operation", "review-send"]);
      expect(got).toMatchObject({ code: 0, result: { grant: { token: 1 } } });
      expect(run(["resource-check", ...base, "--token", "1"]).code).toBe(0);
      expect(run(["resource-check", ...base, "--token", "x"]).code).toBe(2);
      expect(run(["resource-status"]).result.grants).toHaveLength(1);
      expect(run(["resource-release", ...base, "--token", "1"]).code).toBe(0);
      run(["pause"]);
      expect(run(["resource-acquire", ...base, "--host", "h1", "--operation", "x"])).toMatchObject({ code: 1, result: { code: "PAUSED" } });
      expect(run(["resource-bogus"]).code).toBe(2);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("review-slot queue for serialized access (#63)", () => {
  const setup = () => {
    const db = openState(":memory:");
    claimIssue(db, { issue: 1, owner: "holder", runId: "r1", now: T0 });
    claimIssue(db, { issue: 2, owner: "waiter1", runId: "r2", now: T0 });
    claimIssue(db, { issue: 3, owner: "waiter2", runId: "r3", now: T0 });
    return db;
  };

  it("queues waiters in FIFO order for review-browser", () => {
    const db = setup();
    acquireResource(db, { resource: "review-browser", issue: 1, owner: "holder", runId: "r1", host: "h1", operation: "send", now: T0 + 1 });
    const w1 = acquireResource(db, { resource: "review-browser", issue: 2, owner: "waiter1", runId: "r2", host: "h1", operation: "wait", now: T0 + 1 });
    const w2 = acquireResource(db, { resource: "review-browser", issue: 3, owner: "waiter2", runId: "r3", host: "h1", operation: "wait", now: T0 + 1 });
    expect(w1).toMatchObject({ ok: true, queued: true, position: 1 });
    expect(w2).toMatchObject({ ok: true, queued: true, position: 2 });
  });

  it("serves next live waiter when holder releases", () => {
    const db = setup();
    const holder = acquireResource(db, { resource: "review-browser", issue: 1, owner: "holder", runId: "r1", host: "h1", operation: "send", now: T0 + 1 });
    acquireResource(db, { resource: "review-browser", issue: 2, owner: "waiter1", runId: "r2", host: "h1", operation: "wait", now: T0 + 1 });
    const release = releaseResource(db, { resource: "review-browser", token: holder.grant.token, issue: 1, owner: "holder", runId: "r1", now: T0 + 1 });
    expect(release).toMatchObject({ ok: true, served: { issue: 2 } });
    expect(listResources(db, { now: T0 + 1 })[0]).toMatchObject({ issue: 2, token: 2 });
  });

  it("skips dead waiter and serves next live one", () => {
    const db = setup();
    const holder = acquireResource(db, { resource: "review-browser", issue: 1, owner: "holder", runId: "r1", host: "h1", operation: "send", now: T0 + 1 });
    acquireResource(db, { resource: "review-browser", issue: 2, owner: "waiter1", runId: "r2", host: "h1", operation: "wait", now: T0 + 1 });
    acquireResource(db, { resource: "review-browser", issue: 3, owner: "waiter2", runId: "r3", host: "h1", operation: "wait", now: T0 + 1 });
    db.prepare("UPDATE runs SET state = 'FAILED', lease_expires_at = NULL WHERE issue = 2").run();
    const release = releaseResource(db, { resource: "review-browser", token: holder.grant.token, issue: 1, owner: "holder", runId: "r1", now: T0 + 1 });
    expect(release).toMatchObject({ ok: true, served: { issue: 3 } });
  });

  it("does not serve when next waiter's lease has expired", () => {
    const db = setup();
    const holder = acquireResource(db, { resource: "review-browser", issue: 1, owner: "holder", runId: "r1", host: "h1", operation: "send", now: T0 + 1 });
    acquireResource(db, { resource: "review-browser", issue: 2, owner: "waiter1", runId: "r2", host: "h1", operation: "wait", now: T0 + 1 });
    const expiredTime = T0 + 1 + TTL + 100;
    db.prepare("UPDATE runs SET lease_expires_at = ? WHERE issue = 2").run(T0 + TTL);
    const release = releaseResource(db, { resource: "review-browser", token: holder.grant.token, issue: 1, owner: "holder", runId: "r1", now: expiredTime });
    expect(release).toMatchObject({ ok: true, already: false });
    expect(listResources(db, { now: expiredTime })).toHaveLength(0);
  });

  it("prevents duplicate waiter entries for same run", () => {
    const db = setup();
    acquireResource(db, { resource: "review-browser", issue: 1, owner: "holder", runId: "r1", host: "h1", operation: "send", now: T0 + 1 });
    const first = acquireResource(db, { resource: "review-browser", issue: 2, owner: "waiter1", runId: "r2", host: "h1", operation: "wait", now: T0 + 1 });
    const second = acquireResource(db, { resource: "review-browser", issue: 2, owner: "waiter1", runId: "r2", host: "h1", operation: "wait", now: T0 + 2 });
    expect(first).toMatchObject({ ok: true, queued: true, position: 1 });
    expect(second).toMatchObject({ ok: true, queued: true, position: 1 });
  });

  it("maintains queue order through multiple releases", () => {
    const db = setup();
    const holder = acquireResource(db, { resource: "review-browser", issue: 1, owner: "holder", runId: "r1", host: "h1", operation: "send", now: T0 + 1 });
    acquireResource(db, { resource: "review-browser", issue: 2, owner: "waiter1", runId: "r2", host: "h1", operation: "wait", now: T0 + 1 });
    acquireResource(db, { resource: "review-browser", issue: 3, owner: "waiter2", runId: "r3", host: "h1", operation: "wait", now: T0 + 1 });
    const r1 = releaseResource(db, { resource: "review-browser", token: holder.grant.token, issue: 1, owner: "holder", runId: "r1", now: T0 + 1 });
    expect(r1.served.issue).toBe(2);
    const r2 = releaseResource(db, { resource: "review-browser", token: r1.served.token, issue: 2, owner: "waiter1", runId: "r2", now: T0 + 1 });
    expect(r2.served.issue).toBe(3);
  });


  it("drops dead waiter with expired lease from queue", () => {
    const db = setup();
    const holder = acquireResource(db, { resource: "review-browser", issue: 1, owner: "holder", runId: "r1", host: "h1", operation: "send", now: T0 + 1 });
    acquireResource(db, { resource: "review-browser", issue: 2, owner: "waiter1", runId: "r2", host: "h1", operation: "wait", now: T0 + 1 });
    acquireResource(db, { resource: "review-browser", issue: 3, owner: "waiter2", runId: "r3", host: "h1", operation: "wait", now: T0 + 1 });
    const slightlyExpiredTime = T0 + 2;
    db.prepare("UPDATE runs SET state = 'FAILED', lease_expires_at = ? WHERE issue = 2").run(T0);
    const release = releaseResource(db, { resource: "review-browser", token: holder.grant.token, issue: 1, owner: "holder", runId: "r1", now: slightlyExpiredTime });
    expect(release).toMatchObject({ ok: true, served: { issue: 3 } });
    expect(listQueueWaiters(db, { resource: "review-browser" }).waiters).toHaveLength(0);
  });
});
