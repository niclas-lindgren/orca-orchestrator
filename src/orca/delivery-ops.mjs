// Typed, deterministic delivery operations with durable idempotent receipts:
//   preflight        read-only readiness of one issue (never authorizes)
//   reviewAuthorize  records that an independent fresh review APPROVED an exact head (recorded, not
//                    verified: trusted authorization is #6)
//   guardedMerge     the only merge operation. Opt-in (`delivery.mergeEnabled`), fails closed on any
//                    unknown, merges only the exact verified head and writes an intent receipt first so
//                    an interrupted merge is reconciled from GitHub, never repeated blindly.
// A verification receipt alone is never merge authority: a merge needs all of lease, exact-head
// verification, a review authorization for that head, required checks and the explicit opt-in.
import { spawnSync } from "node:child_process";
import { activeConfig } from "../config.mjs";
import { getRun, isPaused } from "../auto/state.mjs";
import { nextAction } from "./next-action.mjs";
import { branchFor } from "../auto/worktrees.mjs";
import { canonicalRepo, gateFingerprint, prRepository, readPrBase } from "./verify-head.mjs";

const defaultExec = (command, args, cwd) => spawnSync(command, args, { cwd, encoding: "utf8" });
const SHA = /^[0-9a-f]{40}$/;
const GATE_HASH = /^[0-9a-f]{64}$/;
const VERIFY_PROVENANCE = "verify-head/v1";
const STRATEGIES = { squash: "--squash", merge: "--merge", rebase: "--rebase" };

function ensure(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS delivery_receipts (
    op TEXT NOT NULL, issue INTEGER NOT NULL, pr INTEGER NOT NULL, head TEXT NOT NULL, state TEXT NOT NULL,
    owner TEXT NOT NULL, run_id TEXT NOT NULL, payload TEXT NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY (op, issue, pr, head))`);
}
const receipt = (db, op, issue, pr, head) => { ensure(db); return db.prepare("SELECT * FROM delivery_receipts WHERE op = ? AND issue = ? AND pr = ? AND head = ?").get(op, issue, pr, head) ?? null; };
function put(db, op, { issue, pr, head, state, owner, runId, payload, at }) {
  ensure(db);
  // Reverification replaces the evidence, including who ran the replacement gate.
  const custody = op === "verify" ? ", owner = excluded.owner, run_id = excluded.run_id" : "";
  db.prepare(`INSERT INTO delivery_receipts(op,issue,pr,head,state,owner,run_id,payload,at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(op,issue,pr,head) DO UPDATE SET state = excluded.state, payload = excluded.payload, at = excluded.at${custody}`)
    .run(op, issue, pr, head, state, owner, runId, JSON.stringify(payload ?? {}), at);
}
const holds = (db, issue, owner, runId, now) => { const r = getRun(db, issue); return Boolean(r && r.owner === owner && r.run_id === runId && r.lease_expires_at !== null && r.lease_expires_at > now); };
const refuse = (code, detail, extra = {}) => ({ ok: false, code, ...(detail ? { detail } : {}), ...extra });

export function preflightIssue({ repoRoot, stateDir, issue, db, exec = defaultExec, now = Date.now() }) {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, ...(detail ? { detail } : {}) });
  let cfg = null;
  try { cfg = activeConfig(); } catch { /* reported below */ }
  add("config", Boolean(cfg), cfg ? undefined : "orca.config.json is not loaded");
  add("gate-configured", Boolean(cfg?.gate), cfg?.gate ? cfg.gate.label : "no gate configured; verify-head will refuse");
  add("not-paused", !isPaused(stateDir), isPaused(stateDir) ? "new dispatch is paused" : undefined);
  const status = exec("git", ["status", "--porcelain", "--untracked-files=all"], repoRoot);
  add("coordinator-checkout-clean", status.status === 0 && !(status.stdout ?? "").trim(), status.status === 0 ? undefined : "git unreadable");
  const view = exec("gh", ["issue", "view", String(issue), "--json", "state"], repoRoot);
  let open = false;
  try { open = JSON.parse(view.stdout).state === "OPEN"; } catch { /* unreadable */ }
  add("issue-open", view.status === 0 && open, view.status === 0 ? (open ? undefined : "issue is not open") : "GitHub unreadable");
  const next = nextAction({ repoRoot, issue, db, stateDir, exec, now });
  add("fresh-start-or-resumable", next.operation !== "STOP", `${next.operation} (${next.basis})`);
  return { ok: true, authorizes: false, issue, ready: checks.every((c) => c.ok), nextOperation: next.operation, checks };
}

/** Persist only complete evidence from a successful verify-head, never merge authority. */
export function recordVerification(db, { issue, pr, repo, head, base, gateHash, owner, runId, now = Date.now() }) {
  const slug = canonicalRepo(repo);
  if (!slug || !Number.isSafeInteger(pr) || pr < 1 || !SHA.test(head ?? "") || !SHA.test(base ?? "") || !GATE_HASH.test(gateHash ?? "")) {
    throw new Error("A verification receipt requires a GitHub repository, PR number, exact head and base, and gate fingerprint");
  }
  put(db, "verify", { issue, pr, head, state: "verified", owner, runId, payload: { repo: slug, base, gateHash, provenance: VERIFY_PROVENANCE }, at: now });
}

export function reviewAuthorize({ db, issue, owner, runId, pr, head, verdict, reviewerRef, now = Date.now() }) {
  if (!SHA.test(head ?? "") || !Number.isSafeInteger(pr) || pr < 1) return refuse("INVALID_ARGS", "--pr and a full 40-character --head are required");
  if (!["APPROVE", "CHANGES_REQUESTED"].includes(verdict)) return refuse("INVALID_ARGS", "--verdict must be APPROVE or CHANGES_REQUESTED");
  if (typeof reviewerRef !== "string" || !reviewerRef || reviewerRef.length > 200) return refuse("INVALID_ARGS", "--reviewer-ref must reference the independent review (url or id), at most 200 characters");
  if (!holds(db, issue, owner, runId, now)) return refuse("LEASE_LOST");
  const prior = receipt(db, "review-authorize", issue, pr, head);
  if (prior) {
    const same = JSON.parse(prior.payload);
    return same.verdict === verdict && same.reviewerRef === reviewerRef ? { ok: true, already: true, issue, pr, head, verdict } : refuse("RECEIPT_CONFLICT", "a different review outcome is already recorded for this exact head");
  }
  put(db, "review-authorize", { issue, pr, head, state: verdict, owner, runId, payload: { verdict, reviewerRef, recordedNotVerified: true }, at: now });
  return { ok: true, already: false, issue, pr, head, verdict, recordedNotVerified: true };
}

function checksPass(exec, repoRoot, pr, target) {
  const r = exec("gh", ["pr", "checks", String(pr), "--required", "--json", "name,bucket", "--repo", target], repoRoot);
  if (r.status !== 0 && !(r.stdout ?? "").trim()) return { ok: false, detail: "required checks unreadable" };
  let rows;
  try { rows = JSON.parse(r.stdout); } catch { return { ok: false, detail: "required checks unreadable" }; }
  if (!Array.isArray(rows) || rows.length === 0) return { ok: false, detail: "no required checks reported; unknown is not passing" };
  const bad = rows.filter((c) => c.bucket !== "pass");
  return bad.length ? { ok: false, detail: `not passing: ${bad.map((c) => `${c.name}=${c.bucket}`).join(", ")}` } : { ok: true };
}

export function guardedMerge({ repoRoot, stateDir, db, issue, pr, owner, runId, strategy = "squash", exec = defaultExec, now = Date.now }) {
  const clock = typeof now === "function" ? now : () => now;
  if (!STRATEGIES[strategy]) return refuse("INVALID_ARGS", "--strategy must be squash, merge or rebase");
  let enabled = false;
  try { enabled = activeConfig().delivery?.mergeEnabled === true; } catch { /* closed */ }
  if (!enabled) return refuse("MERGE_NOT_ENABLED", "set delivery.mergeEnabled: true in orca.config.json to allow the guarded merge operation; merging stays a manual step otherwise");
  if (!holds(db, issue, owner, runId, clock())) return refuse("LEASE_LOST");
  if (isPaused(stateDir)) return refuse("PAUSED");
  const view = exec("gh", ["pr", "view", String(pr), "--json", "number,state,isDraft,baseRefName,headRefName,headRefOid,url"], repoRoot);
  let remote = null;
  try { remote = view.status === 0 ? JSON.parse(view.stdout) : null; } catch { /* unreadable */ }
  if (!remote) return refuse("PR_UNREADABLE");
  const repo = prRepository(remote, pr);
  if (!repo) return refuse("PR_UNREADABLE", "could not establish the exact PR's GitHub repository");
  const config = activeConfig();
  if (config.repo !== undefined && canonicalRepo(config.repo) !== repo) return refuse("PR_REPO_MISMATCH", "PR repository does not match repository configuration");
  const target = `github.com/${repo}`;
  const head = remote.headRefOid;
  const prior = SHA.test(head ?? "") ? receipt(db, "merge", issue, pr, head) : null;
  // A PR already merged by an earlier attempt is reconciled below even though it is no longer open.
  if (!prior && (remote.state !== "OPEN" || remote.isDraft !== false || remote.baseRefName !== config.defaultBranch || remote.headRefName !== branchFor(issue) || !SHA.test(head ?? ""))) return refuse("PR_NOT_ELIGIBLE", "expected the issue's open, non-draft PR targeting the default branch");
  const verified = receipt(db, "verify", issue, pr, head);
  if (!prior && !verified) return refuse("HEAD_NOT_VERIFIED", "no verify-head receipt for the PR's current head; run `orca verify-head` on it", { head });
  let proof;
  try { proof = JSON.parse(verified?.payload ?? "null"); } catch { /* fail closed before any new merge */ }
  if (proof?.repo && proof.repo !== repo) return refuse("VERIFICATION_REPO_MISMATCH", "verification belongs to a different GitHub repository; run verify-head on this PR", { head });
  const priorPayload = prior ? JSON.parse(prior.payload) : null;
  if (priorPayload?.repo && priorPayload.repo !== repo) return refuse("MERGE_REPO_MISMATCH", "prior merge receipt belongs to a different GitHub repository", { head });
  const readPr = () => { const r = exec("gh", ["pr", "view", String(pr), "--json", "state,headRefOid,mergeCommit", "--repo", target], repoRoot); try { return r.status === 0 ? JSON.parse(r.stdout) : null; } catch { return null; } };
  if (prior?.state === "merged") return { ok: true, already: true, issue, pr, head, mergeCommit: priorPayload.mergeCommit };
  if (prior?.state === "attempted") {
    // An earlier attempt may have completed. Reconcile from GitHub instead of merging again blindly.
    const seen = readPr();
    if (seen?.state === "MERGED" && seen.headRefOid === head) {
      put(db, "merge", { issue, pr, head, state: "merged", owner, runId, payload: { repo, mergeCommit: seen.mergeCommit?.oid ?? null, reconciled: true }, at: clock() });
      return { ok: true, already: true, reconciled: true, issue, pr, head, mergeCommit: seen.mergeCommit?.oid ?? null };
    }
    if (!seen) return refuse("MERGE_AMBIGUOUS", "an earlier merge attempt is unresolved and GitHub is unreadable; inspect the PR before retrying");
  }
  const review = receipt(db, "review-authorize", issue, pr, head);
  if (!review || review.state !== "APPROVE") return refuse("REVIEW_NOT_AUTHORIZED", "no APPROVE review authorization is recorded for this exact head; any later commit needs a new review", { head });
  const verifiedBase = proof?.base;
  if (!SHA.test(verifiedBase ?? "")) return refuse("BASE_NOT_VERIFIED", "no exact base in this verification receipt; run verify-head again", { head });
  if (verified?.state !== "verified" || proof?.repo !== repo || proof?.provenance !== VERIFY_PROVENANCE || !GATE_HASH.test(proof?.gateHash ?? "")) {
    return refuse("VERIFICATION_NOT_BOUND", "verification lacks repository or gate provenance; run verify-head again", { head });
  }
  if (proof.gateHash !== gateFingerprint(config.gate)) return refuse("VERIFICATION_GATE_CHANGED", "configured gate no longer matches the receipt; run verify-head again", { head });
  const checks = checksPass(exec, repoRoot, pr, target);
  if (!checks.ok) return refuse("CHECKS_NOT_PASSING", checks.detail);
  const base = readPrBase(exec, repoRoot, remote, repo);
  if (!base || base !== verifiedBase) return refuse("BASE_CHANGED_OR_UNREADABLE", "PR base changed or could not be confirmed; run verify-head again", { head, verifiedBase });
  const paused = isPaused(stateDir);
  const at = clock();
  if (!holds(db, issue, owner, runId, at)) return refuse("LEASE_LOST");
  if (paused) return refuse("PAUSED");
  put(db, "merge", { issue, pr, head, state: "attempted", owner, runId, payload: { repo, strategy, base }, at });
  // Keep the durable intent on custody loss; GitHub atomically matches only the head, not the base or lease.
  if (!holds(db, issue, owner, runId, clock())) return refuse("LEASE_LOST");
  const merged = exec("gh", ["pr", "merge", String(pr), STRATEGIES[strategy], "--match-head-commit", head, "--repo", target], repoRoot);
  const seen = readPr();
  if (seen?.state === "MERGED" && seen.headRefOid === head) {
    put(db, "merge", { issue, pr, head, state: "merged", owner, runId, payload: { repo, strategy, base, mergeCommit: seen.mergeCommit?.oid ?? null }, at: clock() });
    return { ok: true, already: false, issue, pr, head, strategy, mergeCommit: seen.mergeCommit?.oid ?? null };
  }
  return refuse(merged.status === 0 ? "MERGE_UNCONFIRMED" : "MERGE_REFUSED", (merged.stderr ?? "").trim().slice(0, 300) || "GitHub did not confirm the merge; reconcile before retrying", { head });
}
