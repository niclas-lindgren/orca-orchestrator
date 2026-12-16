import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { claimIssue, openState, renewWaiterLease } from "../src/auto/state.mjs";

const T0 = 1_000_000;
const TTL = 30 * 60_000;
const liveProof = { status: "live" };
const deadProof = { status: "dead", state: "failed", stage: "settled", liveness: "exited", terminalState: "released" };
const unknownProof = { status: "unproven", reason: "worker-show-failed" };

describe("renew-waiter-lease", () => {
  it("renews a waiter's lease when native proof shows live", () => {
    const dir = mkdtempSync(join(tmpdir(), "orca-renew-waiter-"));
    try {
      const dbPath = join(dir, "state.db");
      const db = openState(dbPath);

      // Claim an issue
      claimIssue(db, { issue: 1, owner: "worker-1", runId: "run-1", ttlMs: TTL, now: T0 });

      // Renew with live proof
      const renewed = renewWaiterLease(db, { issue: 1, owner: "worker-1", runId: "run-1", ttlMs: TTL, now: T0 + 60_000, proof: liveProof });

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

  it("refuses to renew when native proof shows dead", () => {
    const dir = mkdtempSync(join(tmpdir(), "orca-renew-waiter-"));
    try {
      const dbPath = join(dir, "state.db");
      const db = openState(dbPath);

      // Claim an issue
      claimIssue(db, { issue: 1, owner: "worker-1", runId: "run-1", ttlMs: TTL, now: T0 });

      // Try to renew with dead proof
      const result = renewWaiterLease(db, { issue: 1, owner: "worker-1", runId: "run-1", ttlMs: TTL, now: T0 + 60_000, proof: deadProof });

      expect(result).toMatchObject({ ok: false, code: "WORKER_NOT_LIVE" });
      expect(result.holderProof).toMatchObject(deadProof);

      // Verify lease unchanged
      const run = db.prepare("SELECT * FROM runs WHERE issue = 1").get();
      expect(run.lease_expires_at).toBe(T0 + TTL);

      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses to renew when native proof is unknown", () => {
    const dir = mkdtempSync(join(tmpdir(), "orca-renew-waiter-"));
    try {
      const dbPath = join(dir, "state.db");
      const db = openState(dbPath);

      // Claim an issue
      claimIssue(db, { issue: 1, owner: "worker-1", runId: "run-1", ttlMs: TTL, now: T0 });

      // Try to renew with unknown proof
      const result = renewWaiterLease(db, { issue: 1, owner: "worker-1", runId: "run-1", ttlMs: TTL, now: T0 + 60_000, proof: unknownProof });

      expect(result).toMatchObject({ ok: false, code: "WORKER_NOT_LIVE" });
      expect(result.holderProof).toMatchObject(unknownProof);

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
      const result = renewWaiterLease(db, { issue: 1, owner: "worker-2", runId: "run-1", ttlMs: TTL, now: T0 + 60_000, proof: liveProof });

      expect(result).toMatchObject({ ok: false, code: "NOT_OWNER" });

      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("requires native proof", () => {
    const dir = mkdtempSync(join(tmpdir(), "orca-renew-waiter-"));
    try {
      const dbPath = join(dir, "state.db");
      const db = openState(dbPath);

      // Claim an issue
      claimIssue(db, { issue: 1, owner: "worker-1", runId: "run-1", ttlMs: TTL, now: T0 });

      // Try to renew without proof
      const result = renewWaiterLease(db, { issue: 1, owner: "worker-1", runId: "run-1", ttlMs: TTL, now: T0 + 60_000, proof: null });

      expect(result).toMatchObject({ ok: false, code: "INVALID_ARGS" });

      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
