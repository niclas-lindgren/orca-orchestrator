// Coordination entry points for the in-session delivery skills (#962, #991):
// claim, renew, release, recover, pause, resume, auth-check, founder-resume,
// repair-record, repair-status, handover, adopt, review-record, review-forget, status.
// `orca-fleet` (run from Claude Code via /goal or Pi via /skill:orca-fleet) owns
// the implementation, review and merge; this CLI only holds the shared issue
// lease, native-worker binding, product-authority gate and repair ledger. Every
// command prints one JSON document and starts no worker.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { adoptRun, bindNativeWorker, defaultStateDir, forgetReviewChat, handoverRun, recordReviewChat, claimIssue, getRun, isPaused, openState, recoverExpired, releaseLease, renewLease, renewWaiterLease, resumeFounderPark, unbindNativeWorker } from "./state.mjs";
import { fetchIssue as fetchOneIssue } from "./selector.mjs";
import { authCheck } from "./authcheck.mjs";
import { fetchPr as fetchOnePr, repairRecord, repairStatus } from "./ledger.mjs";
import { acquireResource, adoptResources, checkResource, listResources, reclaimResource, releaseResource } from "./resources.mjs";
import { readCheckpoint, writeCheckpoint } from "./checkpoint.mjs";
import { runRetrospective } from "../learn/retrospective.mjs";
import { observeResourceHolder } from "../orca/resource-holder.mjs";
import { recoverReviewDrafts } from "../orca/review-browser.mjs";

export function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) return { error: `unexpected argument ${arg}` };
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) return { error: `${arg} needs a value` };
    if (arg.slice(2) in flags) return { error: `${arg} given more than once` };
    flags[arg.slice(2)] = value;
    i += 1;
  }
  return { flags };
}

export function lease(flags) {
  const issue = Number(flags.issue);
  if (!Number.isInteger(issue) || issue <= 0) return { error: "--issue must be a positive integer" };
  if (!flags.owner || !flags.run) return { error: "--owner and --run are required" };
  return { issue, owner: flags.owner, runId: flags.run };
}

// A dispatch record (tools/campsty-orca) in one of these states means an Orca worker may be writing in
// the issue worktree. `not-started` is a dispatch that never reached the worker.
// Only `not-started` (a dispatch that never reached the worker) is inactive; an unknown or malformed
// record is treated as a live worker, because the guard must fail closed.
const INACTIVE_DISPATCH_STATES = new Set(["not-started"]);

/**
 * The live-worker record that stops another session from taking an issue. The lease alone
 * is not enough: it expires after its TTL while a worker keeps running, and a session that then
 * claims the issue receives the very worktree the worker is writing in. The run that dispatched
 * the worker may reclaim its own lease. Everyone else waits for the operator to confirm the worker
 * is gone and remove the record, as the Orca coordinator runbook describes.
 */
function activeDispatchRecord(stateDir, { issue, owner, runId }) {
  const file = join(stateDir, "orca-dispatch", `issue-${issue}.json`);
  if (!existsSync(file)) return null;
  let record;
  try {
    record = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    // An unreadable record is not evidence that no worker exists: treat it as active.
    return { file, record: { state: "unreadable" } };
  }
  if (record === null || typeof record !== "object" || Array.isArray(record)) return { file, record: { state: "malformed" } };
  if (INACTIVE_DISPATCH_STATES.has(record.state)) return null;
  if (record.owner === owner && record.runId === runId) return null;
  return { file, record };
}

// Claim only the repository-scoped issue lease. Native Orca owns worktree and
// worker lifecycle; bind-native records its durable dispatch receipt before
// implementation begins. Legacy dispatch records remain a fail-closed guard
// during migration from older coordinators.
function claimLease(db, { who, ttlMs, now, stateDir, afterLeaseAcquired = () => {} }) {
  const refusal = (active) => {
    const { owner, runId, state } = active.record;
    return { code: 1, result: { ok: false, code: "DISPATCH_ACTIVE", recordFile: active.file, record: { owner, runId, state } } };
  };
  const first = activeDispatchRecord(stateDir, who);
  if (first) return refusal(first);
  const before = getRun(db, who.issue);
  const claimed = claimIssue(db, { ...who, ttlMs, now });
  if (!claimed.ok) return { code: 1, result: claimed };
  const acquired = !(before && before.owner === who.owner && before.run_id === who.runId && before.lease_expires_at > now);
  const rollback = () => {
    if (acquired) releaseLease(db, { ...who, now });
  };
  // Look again now that the lease is ours. A dispatch writes its record before it re-reads the lease
  // and starts the worker, so either the record is visible here, or the dispatching run's lease was
  // still ours until after it re-checked and it never starts the worker (LEASE_LOST_BEFORE_START).
  // Together that closes the window between the first look and the claim.
  afterLeaseAcquired();
  const second = activeDispatchRecord(stateDir, who);
  if (second) {
    rollback();
    return refusal(second);
  }
  if (isPaused(stateDir)) {
    rollback();
    return { code: 1, result: { ok: false, code: "PAUSED" } };
  }
  return { code: 0, result: { ok: true, lease: claimed.run } };
}

// A legacy dispatch record names the run that started the worker. When that run is
// adopted the record follows it, otherwise the dispatcher would renew the old
// identity and the new coordinator would be refused by its own guard.
function transferDispatchRecord(stateDir, { issue, owner, runId, fromRunId }) {
  const file = join(stateDir, "orca-dispatch", `issue-${issue}.json`);
  if (!existsSync(file)) return { ok: true };
  let record;
  try {
    record = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { ok: false, record: { state: "unreadable" } };
  }
  if (record === null || typeof record !== "object" || Array.isArray(record)) return { ok: false, record: { state: "malformed" } };
  if (record.runId !== fromRunId) return INACTIVE_DISPATCH_STATES.has(record.state) ? { ok: true } : { ok: false, record };
  return { ok: true, rewrite: () => writeFileSync(file, `${JSON.stringify({ ...record, owner, runId, adoptedFrom: { owner: record.owner, runId: fromRunId } })}\n`) };
}

export function runCommand(argv, { repoRoot, stateDir = defaultStateDir(repoRoot), now = Date.now(), fetchIssue = fetchOneIssue, fetchPr = fetchOnePr, clock = () => Date.now(), afterLeaseAcquired = () => {}, exec }) {
  const [command, ...rest] = argv;
  // Learning is proposal-only and must not acquire or retain a delivery lease.
  if (command === "retrospective") return runRetrospective(rest, { repoRoot });
  const parsed = parseFlags(rest);
  if (parsed.error) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: parsed.error } };
  const { flags } = parsed;
  const paused = isPaused(stateDir);
  if (command === "unpause" && !paused) return { code: 0, result: { ok: true, paused: false } };
  if (command === "pause" || command === "resume" || command === "unpause") {
    // Operator stop switch: while paused, claim and auth-check refuse to start work.
    mkdirSync(stateDir, { recursive: true });
    if (command === "pause") writeFileSync(join(stateDir, "PAUSED"), `${new Date(now).toISOString()}\n`);
    else rmSync(join(stateDir, "PAUSED"), { force: true });
    return { code: 0, result: { ok: true, paused: command === "pause" } };
  }
  const db = openState(join(stateDir, "state.db"));
  try {
    if (command === "status") {
      const runs = flags.issue
        ? [getRun(db, Number(flags.issue))].filter(Boolean)
        : db.prepare("SELECT * FROM runs ORDER BY issue").all();
      return { code: 0, result: { ok: true, paused, runs } };
    }
    if (command === "auth-check") {
      // Product-authority gate for the in-session skills; see authority.mjs.
      // With --owner and --run, a finding that needs the founder parks the issue
      // and releases that lease in one write.
      const unknown = Object.keys(flags).filter((k) => !["issue", "phase", "pr", "owner", "run"].includes(k));
      if (unknown.length) return { code: 2, result: { ok: false, result: "INVALID_ARGS", error: `unknown flag --${unknown[0]}` } };
      const issue = Number(flags.issue);
      if (!Number.isInteger(issue) || issue <= 0) return { code: 2, result: { ok: false, result: "INVALID_ARGS", error: "--issue must be a positive integer" } };
      if ((flags.owner === undefined) !== (flags.run === undefined)) return { code: 2, result: { ok: false, result: "INVALID_ARGS", error: "--owner and --run go together" } };
      const who = flags.owner === undefined ? null : { issue, owner: flags.owner, runId: flags.run };
      return authCheck(db, { repoRoot, stateDir, issue, phase: flags.phase, pr: flags.pr === undefined ? null : Number(flags.pr), who, fetchIssue, fetchPr, clock });
    }
    if (command === "recover") {
      // Expired leases are released so a stalled claim cannot block the issue.
      return { code: 0, result: { ok: true, recovered: recoverExpired(db, { now }) } };
    }
    if (command === "founder-resume") {
      // Called by orca-fleet only after the user explicitly approves the latest
      // founder decision request in this active session.
      const unknown = Object.keys(flags).filter((k) => !["issue", "owner", "run", "ttl-min"].includes(k));
      if (unknown.length) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: `unknown flag --${unknown[0]}` } };
      const who = lease(flags);
      if (who.error) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: who.error } };
      const ttlMs = flags["ttl-min"] ? Number(flags["ttl-min"]) * 60_000 : undefined;
      if (ttlMs !== undefined && !(ttlMs > 0)) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: "--ttl-min must be positive" } };
      if (paused) return { code: 1, result: { ok: false, code: "PAUSED" } };
      const result = resumeFounderPark(db, { ...who, ttlMs, now });
      return { code: result.ok ? 0 : 1, result };
    }
    if (command === "handover" || command === "adopt") {
      const unknown = Object.keys(flags).filter((k) => !(command === "adopt" ? ["issue", "owner", "run", "from-run", "ttl-min"] : ["issue", "owner", "run"]).includes(k));
      if (unknown.length) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: `unknown flag --${unknown[0]}` } };
      const who = lease(flags);
      if (who.error) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: who.error } };
      if (command === "handover") {
        const r = handoverRun(db, { ...who, now });
        return { code: r.ok ? 0 : 1, result: r };
      }
      if (!flags["from-run"]) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: "--from-run is required: name the run you inspected with `orca resume-report`" } };
      const ttlMs = flags["ttl-min"] ? Number(flags["ttl-min"]) * 60_000 : undefined;
      if (ttlMs !== undefined && !(ttlMs > 0)) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: "--ttl-min must be positive" } };
      if (paused) return { code: 1, result: { ok: false, code: "PAUSED" } };
      const record = transferDispatchRecord(stateDir, { ...who, fromRunId: flags["from-run"] });
      if (!record.ok) return { code: 1, result: { ok: false, code: "DISPATCH_ACTIVE", record: { owner: record.record.owner, runId: record.record.runId, state: record.record.state } } };
      const r = adoptRun(db, { ...who, fromRunId: flags["from-run"], ttlMs, now });
      if (r.ok) record.rewrite?.();
      return { code: r.ok ? 0 : 1, result: r };
    }
    if (command === "checkpoint-write" || command === "checkpoint-read") {
      // Durable bounded continuation record under the state dir; see checkpoint.mjs. Starts nothing.
      const allowed = command === "checkpoint-write" ? ["issue", "owner", "run", "input", "expect-seq"] : ["issue"];
      const unknown = Object.keys(flags).filter((k) => !allowed.includes(k));
      if (unknown.length) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: `unknown flag --${unknown[0]}` } };
      if (command === "checkpoint-read") {
        const issue = Number(flags.issue);
        if (!Number.isInteger(issue) || issue <= 0) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: "--issue must be a positive integer" } };
        const r = readCheckpoint(stateDir, issue);
        return { code: r.ok ? 0 : 1, result: r };
      }
      const who = lease(flags);
      if (who.error) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: who.error } };
      if (!flags.input) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: "--input FILE is required" } };
      const expectSeq = flags["expect-seq"] === undefined ? undefined : Number(flags["expect-seq"]);
      if (expectSeq !== undefined && !(Number.isInteger(expectSeq) && expectSeq >= 0)) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: "--expect-seq must be a non-negative integer" } };
      let input;
      try { input = JSON.parse(readFileSync(flags.input, "utf8")); } catch { return { code: 1, result: { ok: false, code: "INPUT_UNREADABLE", error: "--input must be a readable JSON file" } }; }
      const r = writeCheckpoint({ db, stateDir, repoRoot, ...who, input, expectSeq, now });
      return { code: r.ok ? 0 : 1, result: r };
    }
    if (command.startsWith("resource-")) {
      // Fenced grants for the review browser slot and expensive gates; see resources.mjs. Never waits.
      const allowed = {
        "resource-acquire": ["resource", "issue", "owner", "run", "dispatch", "host", "operation"],
        "resource-check": ["resource", "token", "issue", "owner", "run"],
        "resource-release": ["resource", "token", "issue", "owner", "run"],
        "resource-adopt": ["issue", "owner", "run", "from-run"],
        "resource-reclaim": ["resource", "issue", "owner", "run", "dispatch", "host", "operation"],
        "resource-status": ["resource"],
      }[command];
      if (!allowed) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: `unknown command ${command}` } };
      const unknown = Object.keys(flags).filter((k) => !allowed.includes(k));
      if (unknown.length) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: `unknown flag --${unknown[0]}` } };
      const bareReclaim = command === "resource-reclaim" && Object.keys(flags).every((key) => key === "resource");
      if (command === "resource-reclaim" && !bareReclaim && flags.resource !== "review-browser") {
        return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: "reclaim with a successor is only supported for review-browser" } };
      }
      let who = {};
      if (allowed.includes("issue") && !bareReclaim) {
        who = lease(flags);
        if (who.error) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: who.error } };
      }
      const token = flags.token === undefined ? undefined : Number(flags.token);
      if (allowed.includes("token") && !Number.isInteger(token)) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: "--token must be an integer" } };
      const observeHolder = (grant) => observeResourceHolder(grant, { repoRoot, exec });
      let r;
      if (command === "resource-status") r = { ok: true, grants: listResources(db, { now, resource: flags.resource }) };
      else if (bareReclaim) r = reclaimResource(db, { resource: flags.resource, now, observeHolder });
      else if (command === "resource-adopt") r = flags["from-run"] ? adoptResources(db, { ...who, fromRunId: flags["from-run"], now }) : { ok: false, code: "INVALID_ARGS", error: "--from-run is required" };
      else if (command === "resource-release") r = releaseResource(db, { ...who, resource: flags.resource, token });
      else if (command === "resource-check") r = checkResource(db, { ...who, resource: flags.resource, token, now });
      else if (paused) r = { ok: false, code: "PAUSED" };
      else {
        // Reclaim with a successor uses the same atomic token replacement as acquire.
        // Bare reclaim remains release-only: it cannot authorize a browser mutation.
        r = acquireResource(db, { ...who, resource: flags.resource, dispatchId: flags.dispatch ?? null, host: flags.host, operation: flags.operation, now, observeHolder, clock, paused: () => isPaused(stateDir) });
        if (r.ok && flags.resource === "review-browser") {
          const checkReviewGrant = () => {
            try { return checkResource(db, { ...who, resource: flags.resource, token: r.grant.token, now: clock() }); }
            catch { return { ok: false, code: "GRANT_STATE_UNAVAILABLE" }; }
          };
          const draftRecovery = recoverReviewDrafts({ stateDir, repoRoot, grant: r.grant, checkReviewGrant, observeHolder,
            ...(exec ? { exec: (c, a, cwd, o) => exec(c, a, { cwd, encoding: "utf8", timeout: o?.timeoutMs }) } : {}) });
          if (!draftRecovery.ok) {
            r = { ...r, ok: false, code: "REVIEW_DRAFT_RECOVERY_REFUSED", grantStillHeld: checkReviewGrant().ok, draftRecovery,
              detail: "Draft recovery refused. Do not proceed to review; preserve the evidence and use the returned token to release the grant if still held." };
          } else if (draftRecovery.receipts.length) r = { ...r, draftRecovery };
        }
      }
      return { code: r.ok ? 0 : r.code === "INVALID_ARGS" ? 2 : 1, result: r };
    }
    if (command === "review-record" || command === "review-forget") {
      // Durable pointer to a fresh-review chat the run opened (after review-send,
      // when the conversation url exists), so a successor can find and delete it.
      const allowed = command === "review-record" ? ["issue", "owner", "run", "url", "page", "head"] : ["issue", "owner", "run", "url"];
      const unknown = Object.keys(flags).filter((k) => !allowed.includes(k));
      if (unknown.length) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: `unknown flag --${unknown[0]}` } };
      const who = lease(flags);
      if (who.error) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: who.error } };
      if (!/^https:\/\/\S+$/.test(flags.url ?? "")) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: "--url must be the https conversation url" } };
      if (flags.head !== undefined && !/^[0-9a-f]{40}$/.test(flags.head)) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: "--head must be a full 40-character commit id" } };
      const r = command === "review-record"
        ? recordReviewChat(db, { ...who, url: flags.url, pageId: flags.page ?? null, headSha: flags.head ?? null, now })
        : forgetReviewChat(db, { ...who, url: flags.url });
      return { code: r.ok ? 0 : 1, result: r };
    }
    if (command === "repair-status") {
      const issue = Number(flags.issue);
      if (!Number.isInteger(issue) || issue <= 0) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: "--issue must be a positive integer" } };
      return { code: 0, result: { ok: true, issue, prs: repairStatus(db, { issue, pr: flags.pr === undefined ? null : Number(flags.pr) }) } };
    }
    if (command === "repair-record") {
      // The in-session skills' ledger: call it before each repair of review
      // findings, naming the reviewed head. See ledger.mjs.
      const unknown = Object.keys(flags).filter((k) => !["issue", "owner", "run", "pr", "head", "findings-file"].includes(k));
      if (unknown.length) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: `unknown flag --${unknown[0]}` } };
      const who = lease(flags);
      if (who.error) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: who.error } };
      return repairRecord(db, { repoRoot, stateDir, who, pr: Number(flags.pr), headSha: flags.head, findingsFile: flags["findings-file"], fetchIssue, fetchPr, now });
    }
    if (command === "bind-native" || command === "unbind-native") {
      const allowed = command === "bind-native"
        ? ["issue", "owner", "run", "native-run", "task", "dispatch", "worktree"]
        : ["issue", "owner", "run", "dispatch"];
      const unknown = Object.keys(flags).filter((key) => !allowed.includes(key));
      if (unknown.length) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: `unknown flag --${unknown[0]}` } };
      const who = lease(flags);
      if (who.error) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: who.error } };
      if (!flags.dispatch) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: "--dispatch is required" } };
      let result;
      if (command === "unbind-native") {
        result = unbindNativeWorker(db, { ...who, dispatchId: flags.dispatch, now });
      } else if (!flags["native-run"] || !flags.task || !flags.worktree) {
        result = { ok: false, code: "INVALID_ARGS", error: "--native-run, --task, --dispatch and --worktree are required" };
      } else {
        result = bindNativeWorker(db, { ...who, nativeRunId: flags["native-run"], taskId: flags.task, dispatchId: flags.dispatch, worktree: flags.worktree, now });
      }
      let code = 1;
      if (result.ok) code = 0;
      else if (result.code === "INVALID_ARGS") code = 2;
      return { code, result };
    }
    if (command === "renew-waiter") {
      const unknown = Object.keys(flags).filter((k) => !["issue", "owner", "run", "worker-live", "ttl-min"].includes(k));
      if (unknown.length) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: `unknown flag --${unknown[0]}` } };
      const who = lease(flags);
      if (who.error) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: who.error } };
      if (flags["worker-live"] === undefined) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: "--worker-live must be true or false" } };
      const workerLive = flags["worker-live"] === "true";
      const ttlMs = flags["ttl-min"] ? Number(flags["ttl-min"]) * 60_000 : undefined;
      if (ttlMs !== undefined && !(ttlMs > 0)) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: "--ttl-min must be positive" } };
      const r = renewWaiterLease(db, { ...who, ttlMs, now, workerLive });
      return { code: r.ok ? 0 : 1, result: r };
    }
    if (!["claim", "renew", "release"].includes(command)) {
      return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: `unknown command ${command ?? ""}`.trim() } };
    }
    const who = lease(flags);
    if (who.error) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: who.error } };
    const ttlMs = flags["ttl-min"] ? Number(flags["ttl-min"]) * 60_000 : undefined;
    if (ttlMs !== undefined && !(ttlMs > 0)) {
      return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: "--ttl-min must be positive" } };
    }
    if (command === "renew") {
      const r = renewLease(db, { ...who, ttlMs, now });
      return { code: r.ok ? 0 : 1, result: r };
    }
    if (command === "release") {
      const r = releaseLease(db, { ...who, now });
      return { code: r.ok ? 0 : 1, result: r };
    }
    // claim: a paused coordinator starts nothing.
    if (paused) return { code: 1, result: { ok: false, code: "PAUSED" } };
    return claimLease(db, { who, ttlMs, now, stateDir, afterLeaseAcquired });
  } finally {
    db.close();
  }
}
