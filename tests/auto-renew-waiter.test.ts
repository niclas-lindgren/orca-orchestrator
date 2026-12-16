import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCommand } from "../src/auto/cli.mjs";
import { claimIssue, openState, renewWaiterLease } from "../src/auto/state.mjs";

const T0 = 1_000_000;
const TTL = 30 * 60_000;

describe("renew-waiter-lease", () => {
  it("renews a waiter's lease when the worker is alive", () => {
    const dir = mkdtempSync(join(tmpdir(), "orca-renew-waiter-"));
    try {
      const dbPath = join(dir, "state.db");
      const db = openState(dbPath);

      // Claim an issue
      claimIssue(db, { issue: 1, owner: "worker-1", runId: "run-1", ttlMs: TTL, now: T0 });

      // Renew the waiter's lease with proof of life
      const renewed = renewWaiterLease(db, { issue: 1, owner: "worker-1", runId: "run-1", ttlMs: TTL, now: T0 + 60_000, workerLive: true });

      expect(renewed).toMatchObject({ ok: true });
      expect(renewed.run).toMatchObject({
        issue: 1,
        owner: "worker-1",
        run_id: "run-1",
        lease_expires_at: T0 + 60_000 + TTL,
        heartbeat_at: T0 + 60_000,
      });

      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses to renew a waiter's lease when the worker is dead", () => {
    const dir = mkdtempSync(join(tmpdir(), "orca-renew-waiter-"));
    try {
      const dbPath = join(dir, "state.db");
      const db = openState(dbPath);

      // Claim an issue
      claimIssue(db, { issue: 1, owner: "worker-1", runId: "run-1", ttlMs: TTL, now: T0 });

      // Try to renew with dead worker
      const result = renewWaiterLease(db, { issue: 1, owner: "worker-1", runId: "run-1", ttlMs: TTL, now: T0 + 60_000, workerLive: false });

      expect(result).toMatchObject({ ok: false, code: "WORKER_DEAD" });

      // Verify lease unchanged
      const run = db.prepare("SELECT * FROM runs WHERE issue = 1").get();
      expect(run.lease_expires_at).toBe(T0 + TTL);

      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses to renew if not the lease holder", () => {
    const dir = mkdtempSync(join(tmpdir(), "orca-renew-waiter-"));
    try {
      const dbPath = join(dir, "state.db");
      const db = openState(dbPath);

      // Claim an issue
      claimIssue(db, { issue: 1, owner: "worker-1", runId: "run-1", ttlMs: TTL, now: T0 });

      // Try to renew as different owner
      const result = renewWaiterLease(db, { issue: 1, owner: "worker-2", runId: "run-1", ttlMs: TTL, now: T0 + 60_000, workerLive: true });

      expect(result).toMatchObject({ ok: false, code: "NOT_OWNER" });

      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("requires worker liveness proof", () => {
    const dir = mkdtempSync(join(tmpdir(), "orca-renew-waiter-"));
    try {
      const dbPath = join(dir, "state.db");
      const db = openState(dbPath);

      // Claim an issue
      claimIssue(db, { issue: 1, owner: "worker-1", runId: "run-1", ttlMs: TTL, now: T0 });

      // Try to renew without proof
      const result = renewWaiterLease(db, { issue: 1, owner: "worker-1", runId: "run-1", ttlMs: TTL, now: T0 + 60_000, workerLive: null });

      expect(result).toMatchObject({ ok: false, code: "INVALID_ARGS" });

      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("CLI command renews a waiter's lease when worker is live", () => {
    const dir = mkdtempSync(join(tmpdir(), "orca-renew-waiter-"));
    try {
      // Claim an issue
      let result = runCommand(["claim", "--issue", "1", "--owner", "w1", "--run", "r1"], { repoRoot: dir, stateDir: dir, now: T0 });
      expect(result.code).toBe(0);

      // Renew as a waiter with live proof at a later time
      const laterTime = T0 + 60_000;
      result = runCommand(["renew-waiter", "--issue", "1", "--owner", "w1", "--run", "r1", "--worker-live", "true"], { repoRoot: dir, stateDir: dir, now: laterTime });
      expect(result.code).toBe(0);
      expect(result.result).toMatchObject({ ok: true, run: { lease_expires_at: laterTime + TTL } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("CLI command refuses renewal when worker is dead", () => {
    const dir = mkdtempSync(join(tmpdir(), "orca-renew-waiter-"));
    try {
      // Claim an issue
      let result = runCommand(["claim", "--issue", "1", "--owner", "w1", "--run", "r1"], { repoRoot: dir, stateDir: dir, now: T0 });
      expect(result.code).toBe(0);

      // Try to renew with dead worker
      const laterTime = T0 + 60_000;
      result = runCommand(["renew-waiter", "--issue", "1", "--owner", "w1", "--run", "r1", "--worker-live", "false"], { repoRoot: dir, stateDir: dir, now: laterTime });
      expect(result.code).toBe(1);
      expect(result.result).toMatchObject({ ok: false, code: "WORKER_DEAD" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("CLI command requires worker-live flag", () => {
    const dir = mkdtempSync(join(tmpdir(), "orca-renew-waiter-"));
    try {
      // Claim an issue
      let result = runCommand(["claim", "--issue", "1", "--owner", "w1", "--run", "r1"], { repoRoot: dir, stateDir: dir, now: T0 });
      expect(result.code).toBe(0);

      // Try to renew without worker-live flag
      result = runCommand(["renew-waiter", "--issue", "1", "--owner", "w1", "--run", "r1"], { repoRoot: dir, stateDir: dir, now: T0 });
      expect(result.code).toBe(2);
      expect(result.result).toMatchObject({ ok: false, code: "INVALID_ARGS" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
