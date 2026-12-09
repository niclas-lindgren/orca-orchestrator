import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCommand } from "../src/auto/cli.mjs";
import { adoptRun, claimIssue, openState } from "../src/auto/state.mjs";
import { acquireResource, adoptResources, checkResource, listResources, reclaimResource, releaseResource } from "../src/auto/resources.mjs";

const T0 = 1_000_000;
const TTL = 30 * 60_000;
const R = "review-browser";

describe("fenced resource grants", () => {
  const setup = () => {
    const db = openState(":memory:");
    claimIssue(db, { issue: 1, owner: "a", runId: "r1", now: T0 });
    claimIssue(db, { issue: 2, owner: "b", runId: "r2", now: T0 });
    return db;
  };
  const acq = (db: ReturnType<typeof openState>, issue = 1, owner = "a", runId = "r1", extra = {}) =>
    acquireResource(db, { resource: R, issue, owner, runId, host: "h1", operation: "review-send", now: T0 + 1, ...extra });

  it("grants once, is idempotent for the same holder and refuses a double grant", () => {
    const db = setup();
    const first = acq(db);
    expect(first).toMatchObject({ ok: true, already: false, grant: { token: 1, issue: 1 } });
    expect(acq(db)).toMatchObject({ ok: true, already: true, grant: { token: 1 } });
    expect(acq(db, 2, "b", "r2")).toMatchObject({ ok: false, code: "RESOURCE_HELD", holder: { issue: 1 }, holderStatus: "live" });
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
