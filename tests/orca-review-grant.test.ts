import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { normalizeConfig, setActiveConfig } from "../src/config.mjs";
import { acquireResource, releaseResource } from "../src/auto/resources.mjs";
import { claimIssue, defaultStateDir, openState } from "../src/auto/state.mjs";
import { main } from "../src/orca/cli.mjs";

describe("review commands honour fenced browser grants", () => {
  let root: string;
  const T = Date.now();
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "orca-rg-")); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const config = (required: boolean) => setActiveConfig(normalizeConfig({ repo: "o/r", stateDir: ".state", review: { projectId: "g-p-1", projectName: "P" }, ...(required ? { resources: { requireReviewGrant: true } } : {}) }, { repoRoot: root }));
  const withState = <R,>(fn: (db: ReturnType<typeof openState>) => R) => { const db = openState(join(defaultStateDir(root), "state.db")); try { return fn(db); } finally { db.close(); } };
  const calls: string[][] = [];
  const exec = ((c: string, a: string[]) => { calls.push([c, ...a]); return { status: 1, stdout: JSON.stringify({ ok: false, error: { code: "x", message: "x" } }), stderr: "" }; }) as never;
  const flags = (token: number, o = "a", r = "r1") => ["--grant-token", String(token), "--grant-issue", "1", "--grant-owner", o, "--grant-run", r];
  const grant = () => withState((db) => { claimIssue(db, { issue: 1, owner: "a", runId: "r1", now: T }); return (acquireResource(db, { resource: "review-browser", issue: 1, owner: "a", runId: "r1", host: "h", operation: "review-check", now: T + 1 }) as { grant: { token: number } }).grant.token; });
  beforeEach(() => { calls.length = 0; });

  it("is not required by default and does not change existing behaviour", () => {
    config(false);
    main(["review-check"], { repoRoot: root, exec });
    expect(calls.length).toBeGreaterThan(0);
  });

  it("refuses every review command without a grant when required, before touching the browser", () => {
    config(true);
    for (const argv of [["review-check"], ["review-open"], ["review-wait", "--page", "p"]]) {
      expect(main(argv, { repoRoot: root, exec })).toMatchObject({ code: 1, result: { code: "REVIEW_GRANT_REQUIRED" } });
    }
    expect(calls).toEqual([]);
    expect(main(["cleanup", "--issue", "1"], { repoRoot: root, exec }).result.code).not.toBe("REVIEW_GRANT_REQUIRED");
  });

  it("verifies the exact token and run identity, and rejects a stale or foreign grant", () => {
    config(true);
    const token = grant();
    const now = () => T + 2;
    expect(main(["review-check", ...flags(token + 1)], { repoRoot: root, exec, now })).toMatchObject({ result: { code: "REVIEW_GRANT_INVALID", grantCode: "STALE_GRANT" } });
    expect(main(["review-check", ...flags(token, "b")], { repoRoot: root, exec, now })).toMatchObject({ result: { code: "REVIEW_GRANT_INVALID" } });
    expect(main(["review-check", "--grant-token", "1"], { repoRoot: root, exec, now })).toMatchObject({ code: 2 });
    expect(calls).toEqual([]);
    const ok = main(["review-check", ...flags(token)], { repoRoot: root, exec, now });
    expect(calls.length).toBeGreaterThan(0);
    expect(ok.result).toMatchObject({ grantStillHeld: true });
  });

  it("refuses after the holder releases or loses its lease, and verifies a supplied grant even when not required", () => {
    config(false);
    const token = grant();
    withState((db) => releaseResource(db, { resource: "review-browser", token, issue: 1, owner: "a", runId: "r1" }));
    expect(main(["review-check", ...flags(token)], { repoRoot: root, exec, now: () => T + 2 })).toMatchObject({ result: { code: "REVIEW_GRANT_INVALID", grantCode: "NOT_HELD" } });
    expect(calls).toEqual([]);
    const t2 = withState((db) => (acquireResource(db, { resource: "review-browser", issue: 1, owner: "a", runId: "r1", host: "h", operation: "x", now: T + 3 }) as { grant: { token: number } }).grant.token);
    expect(main(["review-check", ...flags(t2)], { repoRoot: root, exec, now: () => T + 31 * 60_000 })).toMatchObject({ result: { code: "REVIEW_GRANT_INVALID", grantCode: "LEASE_LOST" } });
  });
});
