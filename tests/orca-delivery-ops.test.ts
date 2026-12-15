import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { normalizeConfig, setActiveConfig } from "../src/config.mjs";
import { adoptRun, claimIssue, handoverRun, openState } from "../src/auto/state.mjs";
import { guardedMerge, preflightIssue, recordVerification, reviewAuthorize } from "../src/orca/delivery-ops.mjs";
import { main, parseArgs } from "../src/orca/cli.mjs";
import { gateFingerprint } from "../src/orca/verify-head.mjs";

const T0 = 1_000_000;
const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const BASE = "d".repeat(40);
const GATE = { command: "make", args: ["check"] };

describe("typed delivery operations", () => {
  let root: string; let state: string;
  const cfg = (merge: boolean, repo: string | null = "o/r", gate = GATE) => setActiveConfig(normalizeConfig({ ...(repo ? { repo } : {}), stateDir: ".s", gate, ...(merge ? { delivery: { mergeEnabled: true } } : {}) }, { repoRoot: root }));
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "orca-ops-")); state = join(root, ".s"); cfg(true); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const world = (o: { head?: string; state?: string; draft?: boolean; checks?: unknown; mergeOk?: boolean; ghDown?: boolean; base?: string; repo?: string; onBaseRead?: () => void } = {}) => {
    const calls: string[][] = [];
    let merged = o.state === "MERGED";
    const exec = ((c: string, a: string[]) => {
      calls.push([c, ...a]);
      const out = (v: unknown) => ({ status: 0, stdout: JSON.stringify(v), stderr: "" });
      if (c === "gh" && a[0] === "pr" && a[1] === "view") return o.ghDown ? { status: 1, stdout: "", stderr: "down" } : out({ number: 5, state: merged ? "MERGED" : (o.state ?? "OPEN"), isDraft: o.draft ?? false, baseRefName: "main", headRefName: "agent/issue-5", headRefOid: o.head ?? HEAD, url: `https://github.com/${o.repo ?? "o/r"}/pull/5`, mergeCommit: merged ? { oid: "c".repeat(40) } : null });
      if (c === "gh" && a[0] === "api" && a[1] === `repos/${(o.repo ?? "o/r").toLowerCase()}/git/ref/heads/main`) {
        o.onBaseRead?.();
        return { status: 0, stdout: o.base ?? BASE, stderr: "" };
      }
      if (c === "gh" && a[0] === "pr" && a[1] === "checks") return o.checks === undefined ? out([{ name: "ci", bucket: "pass" }]) : out(o.checks);
      if (c === "gh" && a[0] === "pr" && a[1] === "merge") { if (o.mergeOk !== false) merged = true; return o.mergeOk === false ? { status: 1, stdout: "", stderr: "not mergeable" } : { status: 0, stdout: "", stderr: "" }; }
      if (c === "gh" && a[0] === "pr" && a[1] === "list") return out([]);
      if (c === "gh" && a[0] === "issue") return out({ state: "OPEN" });
      if (c === "orca" && a[1] === "worker-list") return out({ result: { workers: [] } });
      if (c === "git") return { status: 0, stdout: "", stderr: "" };
      if (c === "orca") return { status: 1, stdout: "", stderr: "n/a" };
      return { status: 1, stdout: "", stderr: "" };
    }) as never;
    return { exec, calls };
  };
  const setup = () => { const db = openState(":memory:"); claimIssue(db, { issue: 5, owner: "o", runId: "r", now: T0 }); return db; };
  const verify = (db: ReturnType<typeof openState>, head = HEAD) => recordVerification(db, {
    issue: 5, pr: 5, head, repo: "o/r", base: BASE, gateHash: gateFingerprint(GATE), owner: "o", runId: "r", now: T0,
  });
  const prep = (db: ReturnType<typeof openState>, head = HEAD) => {
    verify(db, head);
    return reviewAuthorize({ db, issue: 5, owner: "o", runId: "r", pr: 5, head, verdict: "APPROVE", reviewerRef: "chat-1", now: T0 + 1 });
  };
  const merge = (db: ReturnType<typeof openState>, w: ReturnType<typeof world>, extra: Record<string, unknown> = {}) => guardedMerge({ repoRoot: root, stateDir: state, db, issue: 5, pr: 5, owner: "o", runId: "r", exec: w.exec, now: T0 + 2, ...extra });

  it("persists exact PR and gate evidence from the verify-head CLI and accepts it for the unchanged PR", () => {
    mkdirSync(state, { recursive: true });
    const db = openState(join(state, "state.db"));
    try {
      claimIssue(db, { issue: 5, owner: "o", runId: "r", now: T0 });
      const w = world({ repo: "O/R" });
      const exec = (command: string, args: string[], cwd: string) => {
        if (command === "git") {
          if (args[0] === "worktree") return { status: 0, stdout: `worktree /wt/issue-5\nHEAD ${HEAD}\nbranch refs/heads/agent/issue-5\n`, stderr: "" };
          if (args[0] === "branch") return { status: 0, stdout: "agent/issue-5", stderr: "" };
          if (args[0] === "rev-parse") return { status: 0, stdout: args[1] === "HEAD" ? HEAD : BASE, stderr: "" };
        }
        if (command === "make") return { status: 0, stdout: "local gate output", stderr: "" };
        return (w.exec as (c: string, a: string[], cwd: string) => { status: number; stdout: string; stderr: string })(command, args, cwd);
      };
      const args = ["verify-head", "--issue", "5", "--pr", "5", "--owner", "o", "--run", "r"];
      expect(main(args, { repoRoot: root, exec, now: () => T0 })).toMatchObject({ code: 0 });
      const row = db.prepare("SELECT * FROM delivery_receipts WHERE op = 'verify'").get()!;
      expect(row).toMatchObject({ issue: 5, pr: 5, head: HEAD, state: "verified", owner: "o", run_id: "r", at: T0 });
      expect(JSON.parse(String(row.payload))).toEqual({ repo: "o/r", base: BASE, gateHash: gateFingerprint(GATE), provenance: "verify-head/v1" });
      reviewAuthorize({ db, issue: 5, owner: "o", runId: "r", pr: 5, head: HEAD, verdict: "APPROVE", reviewerRef: "chat-1", now: T0 + 1 });
      const moved = world({ base: OTHER });
      expect(merge(db, moved)).toMatchObject({ ok: false, code: "BASE_CHANGED_OR_UNREADABLE", verifiedBase: BASE });
      expect(moved.calls.some((c) => c[2] === "merge")).toBe(false);
      expect(merge(db, w)).toMatchObject({ ok: true });
    } finally { db.close(); }
  });

  it("mirrors a confirmed merge into the Orca board as completed, and never on a refused merge", () => {
    mkdirSync(state, { recursive: true });
    const db = openState(join(state, "state.db")); claimIssue(db, { issue: 5, owner: "o", runId: "r", now: Date.now() }); prep(db, HEAD); db.close();
    const w = world();
    const sets: string[][] = [];
    const exec = ((c: string, a: string[], cwd: string) => {
      if (c !== "git" && a[0] === "worktree" && a[1] === "set") { sets.push(a); return { status: 0, stdout: JSON.stringify({ ok: true, result: {} }), stderr: "" }; }
      if (c === "git" && a[0] === "worktree") return { status: 0, stdout: "worktree /wt/issue-5\nHEAD x\nbranch refs/heads/agent/issue-5\n", stderr: "" };
      return (w.exec as never as (c: string, a: string[], cwd: string) => unknown)(c, a, cwd);
    }) as never;
    const args = ["merge", "--issue", "5", "--pr", "5", "--owner", "o", "--run", "r"];
    const out = main(args, { repoRoot: root, exec, now: () => Date.now() });
    expect(out).toMatchObject({ code: 0, result: { ok: true, workspaceMark: { updated: true, status: "completed" } } });
    expect(sets).toEqual([["worktree", "set", "--worktree", "path:/wt/issue-5", "--workspace-status", "completed", "--json"]]);
  });

  it("skips the board update when the lease lapsed after the merge, keeping the merge receipt", () => {
    mkdirSync(state, { recursive: true });
    const t = Date.now();
    const db = openState(join(state, "state.db")); claimIssue(db, { issue: 5, owner: "o", runId: "r", now: t }); prep(db, HEAD); db.close();
    const w = world();
    const sets: string[][] = [];
    const exec = ((c: string, a: string[], cwd: string) => {
      if (c !== "git" && a[0] === "worktree" && a[1] === "set") { sets.push(a); return { status: 0, stdout: JSON.stringify({ ok: true, result: {} }), stderr: "" }; }
      if (c === "git" && a[0] === "worktree") return { status: 0, stdout: "worktree /wt/issue-5\nHEAD x\nbranch refs/heads/agent/issue-5\n", stderr: "" };
      return (w.exec as never as (c: string, a: string[], cwd: string) => unknown)(c, a, cwd);
    }) as never;
    // A successor takes the lease while the merge call runs: the check before the board write fails.
    const stealing = ((c: string, a: string[], cwd: string) => {
      if (c === "gh" && a[0] === "pr" && a[1] === "merge") { const d = openState(join(state, "state.db")); d.prepare("UPDATE runs SET owner = 'successor' WHERE issue = 5").run(); d.close(); }
      return (exec as never as (c: string, a: string[], cwd: string) => unknown)(c, a, cwd);
    }) as never;
    const out = main(["merge", "--issue", "5", "--pr", "5", "--owner", "o", "--run", "r"], { repoRoot: root, exec: stealing, now: () => t + 1000 });
    expect(out).toMatchObject({ code: 0, result: { ok: true, workspaceMark: { updated: false, code: "LEASE_NOT_HELD" } } });
    expect(sets).toEqual([]);
  });

  it("merges only the exact verified, review-authorized head with passing required checks, once", () => {
    const db = setup(); const w = world();
    expect(prep(db)).toMatchObject({ ok: true, recordedNotVerified: true });
    const r = merge(db, w);
    expect(r).toMatchObject({ ok: true, already: false, head: HEAD, mergeCommit: "c".repeat(40) });
    expect(w.calls.find((c) => c[2] === "merge")).toEqual(["gh", "pr", "merge", "5", "--squash", "--match-head-commit", HEAD, "--repo", "github.com/o/r"]);
    const again = merge(db, w);
    expect(again).toMatchObject({ ok: true, already: true });
    expect(w.calls.filter((c) => c[2] === "merge")).toHaveLength(1);
  });

  it("is opt-in and refuses without a lease, pause, verification, review authorization or passing checks", () => {
    const db = setup(); const w = world();
    cfg(false);
    expect(merge(db, w)).toMatchObject({ code: "MERGE_NOT_ENABLED" });
    cfg(true);
    expect(merge(db, w, { owner: "x" })).toMatchObject({ code: "LEASE_LOST" });
    expect(merge(db, w)).toMatchObject({ code: "HEAD_NOT_VERIFIED" });
    verify(db);
    expect(merge(db, w)).toMatchObject({ code: "REVIEW_NOT_AUTHORIZED" });
    reviewAuthorize({ db, issue: 5, owner: "o", runId: "r", pr: 5, head: HEAD, verdict: "CHANGES_REQUESTED", reviewerRef: "c", now: T0 + 1 });
    expect(merge(db, w)).toMatchObject({ code: "REVIEW_NOT_AUTHORIZED" });
    for (const checks of [[], [{ name: "ci", bucket: "fail" }], "garbage"]) {
      const db2 = setup(); prep(db2);
      expect(merge(db2, world({ checks }))).toMatchObject({ code: "CHECKS_NOT_PASSING" });
    }
    const db3 = setup(); prep(db3);
    mkdirSync(state, { recursive: true }); writeFileSync(join(state, "PAUSED"), "");
    expect(merge(db3, world())).toMatchObject({ code: "PAUSED" });
  });

  it("a later commit invalidates verification and review: the new head needs both again", () => {
    const db = setup(); prep(db);
    const w = world({ head: OTHER });
    expect(merge(db, w)).toMatchObject({ code: "HEAD_NOT_VERIFIED", head: OTHER });
    verify(db, OTHER);
    expect(merge(db, w)).toMatchObject({ code: "REVIEW_NOT_AUTHORIZED", head: OTHER });
    expect(w.calls.some((c) => c[2] === "merge")).toBe(false);
  });

  it("refuses old base-less receipts, changed base, and unreadable base before issuing merge", () => {
    const db = setup(); prep(db);
    const legacy = world();
    db.prepare("UPDATE delivery_receipts SET payload = '{}' WHERE op = 'verify'").run();
    expect(merge(db, legacy)).toMatchObject({ code: "BASE_NOT_VERIFIED" });
    expect(legacy.calls.some((c) => c[2] === "merge")).toBe(false);
    prep(db);
    for (const base of [OTHER, ""]) {
      const moved = world({ base });
      expect(merge(db, moved)).toMatchObject({ code: "BASE_CHANGED_OR_UNREADABLE", verifiedBase: BASE });
      expect(moved.calls.some((c) => c[2] === "merge")).toBe(false);
    }
  });

  it("refuses without an intent or merge when the lease expires during external reads", () => {
    const db = setup(); prep(db);
    const expiry = db.prepare("SELECT lease_expires_at FROM runs WHERE issue = 5").get()!.lease_expires_at as number;
    let now = T0 + 2;
    const w = world({ onBaseRead: () => { now = expiry; } });
    expect(merge(db, w, { now: () => now })).toMatchObject({ ok: false, code: "LEASE_LOST" });
    expect(db.prepare("SELECT * FROM delivery_receipts WHERE op = 'merge'").get()).toBeUndefined();
    expect(w.calls.some((c) => c[2] === "merge")).toBe(false);
  });

  it("refuses without an intent or merge when a successor adopts during external reads", () => {
    const db = setup(); prep(db);
    const now = T0 + 2;
    const w = world({ onBaseRead: () => {
      expect(handoverRun(db, { issue: 5, owner: "o", runId: "r", now })).toMatchObject({ ok: true });
      expect(adoptRun(db, { issue: 5, owner: "successor", runId: "r2", fromRunId: "r", now })).toMatchObject({ ok: true });
    } });
    expect(merge(db, w, { now: () => now })).toMatchObject({ ok: false, code: "LEASE_LOST" });
    expect(db.prepare("SELECT * FROM delivery_receipts WHERE op = 'merge'").get()).toBeUndefined();
    expect(w.calls.some((c) => c[2] === "merge")).toBe(false);
  });

  it("keeps the intent but never calls merge when the lease expires after recording it", () => {
    const db = setup(); prep(db);
    const expiry = db.prepare("SELECT lease_expires_at FROM runs WHERE issue = 5").get()!.lease_expires_at as number;
    const intent = db.prepare("SELECT * FROM delivery_receipts WHERE op = 'merge'");
    const w = world();
    // Let the lease lapse only once the intent is persisted, independent of the number of clock reads.
    expect(merge(db, w, { now: () => intent.get() ? expiry : T0 + 2 })).toMatchObject({ ok: false, code: "LEASE_LOST" });
    expect(intent.get()).toMatchObject({ issue: 5, pr: 5, head: HEAD, state: "attempted", owner: "o", run_id: "r", at: T0 + 2 });
    expect(w.calls.some((c) => c[2] === "merge")).toBe(false);
  });

  it("rejects a verification receipt from another repository even with the same PR, head and base", () => {
    const db = setup(); prep(db);
    // No configured repo: the observed GitHub repository must still match the receipt.
    cfg(true, null);
    const other = world({ repo: "other/r" });
    expect(merge(db, other)).toMatchObject({ ok: false, code: "VERIFICATION_REPO_MISMATCH" });
    expect(other.calls.some((c) => c[2] === "merge")).toBe(false);
    expect(merge(db, world({ repo: "O/R" }))).toMatchObject({ ok: true });
  });

  it("does not infer missing repository or gate provenance from a legacy receipt", () => {
    const db = setup(); prep(db);
    db.prepare("UPDATE delivery_receipts SET payload = ? WHERE op = 'verify'").run(JSON.stringify({ base: BASE }));
    const w = world();
    expect(merge(db, w)).toMatchObject({ ok: false, code: "VERIFICATION_NOT_BOUND" });
    expect(w.calls.some((c) => c[2] === "merge")).toBe(false);
    verify(db);
    cfg(true, "o/r", { ...GATE, args: ["check", "different"] });
    expect(merge(db, w)).toMatchObject({ ok: false, code: "VERIFICATION_GATE_CHANGED" });
    expect(w.calls.some((c) => c[2] === "merge")).toBe(false);
  });

  it("refuses ineligible PRs and unreadable GitHub", () => {
    const db = setup(); prep(db);
    expect(merge(db, world({ draft: true }))).toMatchObject({ code: "PR_NOT_ELIGIBLE" });
    expect(merge(db, world({ state: "CLOSED" }))).toMatchObject({ code: "PR_NOT_ELIGIBLE" });
    expect(merge(db, world({ ghDown: true }))).toMatchObject({ code: "PR_UNREADABLE" });
  });

  it("reconciles an interrupted merge from GitHub instead of merging twice, and reports an ambiguous one", () => {
    const db = setup(); prep(db);
    // The first attempt wrote its intent, the process died, and GitHub did merge.
    db.prepare("INSERT INTO delivery_receipts(op,issue,pr,head,state,owner,run_id,payload,at) VALUES('merge',5,5,?,'attempted','o','r','{}',1)").run(HEAD);
    const w = world({ state: "MERGED" });
    expect(merge(db, w)).toMatchObject({ ok: true, already: true, reconciled: true });
    expect(w.calls.some((c) => c[2] === "merge")).toBe(false);
    const db2 = setup(); prep(db2);
    db2.prepare("INSERT INTO delivery_receipts(op,issue,pr,head,state,owner,run_id,payload,at) VALUES('merge',5,5,?,'attempted','o','r','{}',1)").run(HEAD);
    const dead = world({ ghDown: true });
    expect(merge(db2, dead)).toMatchObject({ code: "PR_UNREADABLE" });
  });

  it("reports a refused or unconfirmed merge without claiming success", () => {
    const db = setup(); prep(db);
    expect(merge(db, world({ mergeOk: false }))).toMatchObject({ ok: false, code: "MERGE_REFUSED" });
    expect(merge(db, world())).toMatchObject({ ok: true });
  });

  it("records review authorizations idempotently, bound to the exact head and live lease", () => {
    const db = setup();
    const a = () => reviewAuthorize({ db, issue: 5, owner: "o", runId: "r", pr: 5, head: HEAD, verdict: "APPROVE", reviewerRef: "chat-1", now: T0 + 1 });
    expect(a()).toMatchObject({ ok: true, already: false });
    expect(a()).toMatchObject({ ok: true, already: true });
    expect(reviewAuthorize({ db, issue: 5, owner: "o", runId: "r", pr: 5, head: HEAD, verdict: "CHANGES_REQUESTED", reviewerRef: "chat-1", now: T0 + 1 })).toMatchObject({ code: "RECEIPT_CONFLICT" });
    expect(reviewAuthorize({ db, issue: 5, owner: "x", runId: "r", pr: 5, head: HEAD, verdict: "APPROVE", reviewerRef: "c" })).toMatchObject({ code: "LEASE_LOST" });
    expect(reviewAuthorize({ db, issue: 5, owner: "o", runId: "r", pr: 5, head: "short", verdict: "APPROVE", reviewerRef: "c" })).toMatchObject({ code: "INVALID_ARGS" });
  });

  it("preflight reports typed checks and never authorizes", () => {
    const db = setup(); const w = world();
    const r = preflightIssue({ repoRoot: root, stateDir: state, issue: 5, db: openState(":memory:"), exec: w.exec, now: T0 });
    expect(r).toMatchObject({ ok: true, authorizes: false, ready: true });
    expect(r.checks.map((c: { name: string }) => c.name)).toEqual(["config", "gate-configured", "not-paused", "coordinator-checkout-clean", "issue-open", "fresh-start-or-resumable"]);
    cfg(true);
    const dirty = { ...w, exec: ((c: string, a: string[]) => (c === "git" && a[0] === "status" ? { status: 0, stdout: " M x\n", stderr: "" } : (w.exec as Function)(c, a))) as never };
    expect(preflightIssue({ repoRoot: root, stateDir: state, issue: 5, db, exec: dirty.exec, now: T0 })).toMatchObject({ ready: false });
  });

  it("parses the commands", () => {
    expect(parseArgs(["preflight", "--issue", "5"])).toEqual({ command: "preflight", issue: 5 });
    expect(parseArgs(["merge", "--issue", "5", "--pr", "5", "--owner", "o", "--run", "r"])).toMatchObject({ command: "merge", strategy: "squash" });
    expect(parseArgs(["merge", "--issue", "5"])).toHaveProperty("error");
    expect(parseArgs(["review-authorize", "--issue", "5", "--owner", "o", "--run", "r", "--pr", "5", "--head", HEAD, "--verdict", "APPROVE", "--reviewer-ref", "x"])).toMatchObject({ verdict: "APPROVE" });
  });
});
