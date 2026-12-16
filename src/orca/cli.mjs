// Orca coordinator commands (see bin/orca-orchestrator.mjs for the entry point).
//   npm run orca -- plan     --issue <n> --owner <name> --run <uuid> [--agent claude]
//   npm run orca -- dispatch --issue <n> --owner <name> --run <uuid> [--agent claude]
//   npm run orca -- verify-head --issue <n> --pr <pr> --owner <name> --run <uuid>
// `plan` prints the Orca calls and starts nothing. `dispatch` requires the issue
// lease to be held by --owner/--run (`npm run auto -- claim` first), then starts
// one supervised worker in the issue worktree. It prints one JSON document.
//   orca resume-report --issue <n>   read-only: which resume/handover scenario applies and the commands for it
//   orca finalize-learning [--issue n]   deterministic, idempotent outcome capture from GitHub/guard receipts (also runs before cleanup)
//   orca checkpoint-reconcile --issue <n>   read-only verdict on a stored checkpoint vs Git, Task and dispatch; restarts nothing
//   orca admission --kind worker|gate|install [--issue n --min-mem-mb m]   read-only measured host admission: ADMIT (exit 0), QUEUE (3), REFUSE (1)
//   orca fleet-preflight --issues 1,2 [--expect-plan-id id]   read-only wave eligibility; advisory, never authorization
//   orca preflight --issue n   typed read-only readiness checks for one issue
//   orca review-authorize --issue n --owner o --run r --pr p --head sha --verdict APPROVE --reviewer-ref ref   record an exact-head review outcome (recorded, not verified)
//   orca merge --issue n --pr p --owner o --run r [--strategy squash]   opt-in guarded merge of the exact verified head; idempotent and reconciling
//   orca fleet-start --issues 1,2 --plan-id id --owner o --run-prefix p   plan-bound, all-or-nothing lease claim for a wave; starts no worker
//   orca fleet-control --action pause|resume|status [--expect-revision n --by name --reason text]   pause NEW dispatch only; stops no worker
//   orca supervise --issue <n> --owner <o> --run <id> [--ttl-min m]   single-shot host-side renewal for verified live custody only
//   orca next-action --issue <n>   read-only: typed next permissible operation (STOP on any uncertainty)
//   orca launch-check --issue <n> [--worktree <selector>]   read-only ALLOW/BLOCK verdict required before every worker-start
//   npm run orca -- tick     one single-shot dispatcher wake (disabled until .local/auto/dispatcher.json enables it)
//   npm run orca -- status   last dispatcher report, enabled and paused state
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultStateDir, getRun, openState } from "../auto/state.mjs";
import { buildDispatchPlan, dispatch } from "./adapter.mjs";
import { readStatus, tick } from "./dispatcher.mjs";
import { verifyHead } from "./verify-head.mjs";
import { cleanupIssue } from "./cleanup.mjs";
import { resumeReport } from "./resume.mjs";
import { nextAction } from "./next-action.mjs";
import { reconcileCheckpoint } from "./checkpoint-reconcile.mjs";
import { finalizeRuns, registerExistingRuns } from "../learn/finalize.mjs";
import { checkResource } from "../auto/resources.mjs";
import { activeConfig } from "../config.mjs";
import { boundedExec, markWorkspace, STATUS } from "./workspace-mark.mjs";
import { guardedMerge, preflightIssue, recordVerification, reviewAuthorize } from "./delivery-ops.mjs";
import { pilotReport } from "./pilot-report.mjs";
import { renderSuperviseUnit } from "./supervise-unit.mjs";
import { supervise } from "./supervise.mjs";
import { admit, limitsFromConfig } from "./admission.mjs";
import { control, preflight, startWave } from "./fleet-control.mjs";
import { runCommand as runAuto } from "../auto/cli.mjs";
import { captureCommand } from "../learn/telemetry.mjs";
import { launchCheck } from "./launch-check.mjs";
import { reviewCheck, reviewClearDraft, reviewDelete, reviewDiagnostics, reviewOpen, reviewRead, reviewReconcile, reviewSend, reviewWait } from "./review-browser.mjs";
import { isDraftHash } from "./review-draft-state.mjs";
import { observeResourceHolder } from "./resource-holder.mjs";

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (["review-open", "review-check"].includes(command) && rest.length) {
    if (rest.length !== 2 || rest[0] !== "--workspace" || !rest[1]) return { error: `${command} takes no flags except --workspace PATH` };
    return { command, workspace: rest[1] };
  }
  if (["tick", "status", "review-open", "review-check", "pilot-report", "register-existing-runs"].includes(command)) return rest.length ? { error: `${command} takes no flags` } : { command };
  const flags = {};
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i];
    const value = rest[i + 1];
    if (!key?.startsWith("--") || value === undefined || value.startsWith("--")) {
      return { error: `expected --flag value pairs, got ${key ?? "nothing"}` };
    }
    flags[key.slice(2)] = value;
  }
  if (command === "review-diagnostics") {
    if (Object.keys(flags).some((key) => key !== "page" && key !== "workspace")) return { error: "review-diagnostics accepts only --page and --workspace" };
    return { command, ...(flags.page ? { pageId: flags.page } : {}), ...(flags.workspace ? { workspace: flags.workspace } : {}) };
  }
  if (command === "launch-check") {
    const n = Number(flags.issue);
    if (!Number.isInteger(n) || n <= 0) return { error: "--issue must be a positive integer" };
    return { command, issue: n, ...(flags.worktree ? { worktree: flags.worktree } : {}) };
  }
  if (command === "finalize-learning") {
    const n = flags.issue === undefined ? undefined : Number(flags.issue);
    return n === undefined || (Number.isInteger(n) && n > 0) ? { command, ...(n === undefined ? {} : { issue: n }) } : { error: "--issue must be a positive integer" };
  }
  if (command === "cleanup" || command === "resume-report" || command === "next-action" || command === "checkpoint-reconcile" || command === "finalize-learning") {
    const n = Number(flags.issue);
    return Number.isInteger(n) && n > 0 ? { command, issue: n } : { error: "--issue must be a positive integer" };
  }
  if (command === "review-clear-draft") {
    const allowed = ["page", "expect-url", "draft-hash", "workspace"];
    if (Object.keys(flags).some((key) => !allowed.includes(key)) || !flags.page || !flags["expect-url"] || !isDraftHash(flags["draft-hash"])) {
      return { error: "review-clear-draft requires --page, --expect-url and an exact SHA-256 --draft-hash; optionally --workspace" };
    }
    return { command, pageId: flags.page, expectedUrl: flags["expect-url"], draftHash: flags["draft-hash"], workspace: flags.workspace };
  }
  if (["review-send", "review-reconcile", "review-read", "review-wait", "review-delete"].includes(command)) {
    if (!flags.page) return { error: `${command} requires --page` };
    if (["review-send", "review-reconcile", "review-delete"].includes(command) && !flags["message-file"]) return { error: `${command} requires --message-file` };
    if (flags["prior-message-file"] && command !== "review-send") return { error: "--prior-message-file is only supported by review-send" };
    if (flags["project-id"] && command !== "review-delete") {
      return { error: "--project-id is only supported by review-delete" };
    }
    return {
      command,
      pageId: flags.page,
      messageFile: flags["message-file"],
      ...(flags.workspace ? { workspace: flags.workspace } : {}),
      ...(command === "review-send" && flags["prior-message-file"] ? { priorMessageFile: flags["prior-message-file"] } : {}),
      ...(command === "review-delete" && flags["project-id"] ? { projectId: flags["project-id"] } : {}),
    };
  }
  if (command === "admission") {
    if (!["worker", "gate", "install"].includes(flags.kind)) return { error: "--kind must be worker, gate or install" };
    const mem = flags["min-mem-mb"] === undefined ? undefined : Number(flags["min-mem-mb"]);
    const load = flags["max-load-per-cpu"] === undefined ? undefined : Number(flags["max-load-per-cpu"]);
    if (mem !== undefined && !(mem > 0)) return { error: "--min-mem-mb must be positive" };
    if (load !== undefined && !(load > 0)) return { error: "--max-load-per-cpu must be positive" };
    const n = flags.issue === undefined ? null : Number(flags.issue);
    if (n !== null && (!Number.isInteger(n) || n <= 0)) return { error: "--issue must be a positive integer" };
    return { command, kind: flags.kind, issue: n, minMemMb: mem, maxLoadPerCpu: load };
  }
  if (command === "fleet-preflight") {
    const issues = String(flags.issues ?? "").split(",").filter(Boolean).map(Number);
    if (!issues.length) return { error: "--issues must list comma-separated issue numbers" };
    return { command, issues, ...(flags["expect-plan-id"] ? { expectPlanId: flags["expect-plan-id"] } : {}) };
  }
  if (command === "preflight") {
    const n = Number(flags.issue);
    return Number.isInteger(n) && n > 0 ? { command, issue: n } : { error: "--issue must be a positive integer" };
  }
  if (command === "review-authorize") {
    const n = Number(flags.issue);
    if (!Number.isInteger(n) || n <= 0 || !flags.owner || !flags.run) return { error: "--issue, --owner and --run are required" };
    return { command, issue: n, owner: flags.owner, runId: flags.run, pr: Number(flags.pr), head: flags.head, verdict: flags.verdict, reviewerRef: flags["reviewer-ref"] };
  }
  if (command === "merge") {
    const n = Number(flags.issue);
    if (!Number.isInteger(n) || n <= 0 || !flags.owner || !flags.run || !Number.isInteger(Number(flags.pr)) || Number(flags.pr) <= 0) return { error: "--issue, --pr, --owner and --run are required" };
    return { command, issue: n, owner: flags.owner, runId: flags.run, pr: Number(flags.pr), strategy: flags.strategy ?? "squash" };
  }
  if (command === "fleet-start") {
    const issues = String(flags.issues ?? "").split(",").filter(Boolean).map(Number);
    if (!issues.length) return { error: "--issues must list comma-separated issue numbers" };
    return { command, issues, expectPlanId: flags["plan-id"], owner: flags.owner, runPrefix: flags["run-prefix"] };
  }
  if (command === "fleet-control") {
    if (!flags.action) return { error: "--action is required" };
    return { command, action: flags.action, by: flags.by, reason: flags.reason, expectRevision: flags["expect-revision"] === undefined ? undefined : Number(flags["expect-revision"]) };
  }
  if (command === "supervise-unit") {
    const n = Number(flags.issue);
    return { command, issue: n, owner: flags.owner, runId: flags.run, everyMin: flags["every-min"] === undefined ? undefined : Number(flags["every-min"]), ttlMin: flags["ttl-min"] === undefined ? undefined : Number(flags["ttl-min"]) };
  }
  if (command === "supervise") {
    const n = Number(flags.issue);
    const ttl = flags["ttl-min"] === undefined ? undefined : Number(flags["ttl-min"]);
    if (!Number.isInteger(n) || n <= 0) return { error: "--issue must be a positive integer" };
    if (!flags.owner || !flags.run) return { error: "--owner and --run are required" };
    if (ttl !== undefined && !(ttl > 0)) return { error: "--ttl-min must be positive" };
    return { command, issue: n, owner: flags.owner, runId: flags.run, ...(ttl === undefined ? {} : { ttlMs: ttl * 60_000 }) };
  }
  const issue = Number(flags.issue);
  if (!["plan", "dispatch", "verify-head"].includes(command)) return { error: `unknown command ${command ?? ""}`.trim() };
  if (!Number.isInteger(issue) || issue <= 0) return { error: "--issue must be a positive integer" };
  if (!flags.owner || !flags.run) return { error: "--owner and --run are required" };
  if (command === "verify-head" && (!Number.isInteger(Number(flags.pr)) || Number(flags.pr) <= 0)) return { error: "--pr must be a positive integer" };
  return { command, issue, owner: flags.owner, runId: flags.run, agent: flags.agent ?? "claude", ...(command === "verify-head" ? { pr: Number(flags.pr) } : {}) };
}

const run = (command, args, cwd, options) => boundedExec(command === "orca" ? process.env.ORCA_CLI_COMMAND || command : command, args, cwd, options);

/**
 * @param {string[]} argv
 * @param {{ repoRoot: string, exec?: (command: string, args: string[], cwd: string) => { status: number | null, stdout: string, stderr: string }, now?: () => number, ownsLease?: () => boolean }} options
 */
export function main(argv, options) {
  // Browser review commands may carry a fenced resource grant (see auto/resources.mjs). When
  // `resources.requireReviewGrant` is true it is mandatory; when supplied it is always verified.
  const { stripped, grant, error } = extractGrant(argv);
  if (error) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error } };
  const isReview = stripped[0]?.startsWith("review-");
  const clearDraft = stripped[0] === "review-clear-draft";
  let configured = false;
  try { configured = isReview && activeConfig().resources?.requireReviewGrant === true; } catch { /* Clear is mandatory even without config. */ }
  if (isReview && (grant || clearDraft || configured)) {
    if (!grant) return { code: 1, result: { ok: false, code: "REVIEW_GRANT_REQUIRED", error: "Pass --grant-token, --grant-issue, --grant-owner and --grant-run for the live review-browser grant" } };
    const now = options.now ?? Date.now;
    const checkReviewGrant = () => {
      try {
        return withGrantDb(options.repoRoot, (db) => checkResource(db, { resource: "review-browser", ...grant, now: now() }));
      } catch {
        return { ok: false, code: "GRANT_STATE_UNAVAILABLE" };
      }
    };
    const verdict = checkReviewGrant();
    if (!verdict.ok) return { code: 1, result: { ok: false, code: "REVIEW_GRANT_INVALID", grantCode: verdict.code, error: "the review-browser grant is not held by this exact run and token; nothing was sent to the browser" } };
    const fencedMutation = clearDraft || ["review-send", "review-delete"].includes(stripped[0]);
    const out = mainUnguarded(stripped, { ...options, checkReviewGrant: fencedMutation ? checkReviewGrant : null });
    if (out.result.grantStillHeld === false) return out;
    const after = checkReviewGrant();
    // Preserve final evidence even if the last browser step completed before custody could be rechecked.
    if (fencedMutation && out.result.ok && !after.ok) {
      return { code: 1, result: { ...out.result, ok: false, code: "REVIEW_GRANT_INVALID", grantCode: after.code, grantStillHeld: false,
        detail: "The review-browser grant was lost by the end of the operation. Retain the observed evidence and reconcile before any retry." } };
    }
    return { ...out, result: { ...out.result, grantStillHeld: after.ok === true } };
  }
  return mainUnguarded(stripped, options);
}

const GRANT_FLAGS = { "--grant-token": "token", "--grant-issue": "issue", "--grant-owner": "owner", "--grant-run": "runId" };
function extractGrant(argv) {
  const stripped = [];
  const found = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = GRANT_FLAGS[argv[i]];
    if (!key) { stripped.push(argv[i]); continue; }
    if (argv[i + 1] === undefined || argv[i + 1].startsWith("--") || key in found) return { error: `${argv[i]} needs one value` };
    found[key] = argv[i + 1];
    i += 1;
  }
  const keys = Object.keys(found);
  if (!keys.length) return { stripped };
  const token = Number(found.token);
  const issue = Number(found.issue);
  if (keys.length !== 4 || !Number.isInteger(token) || !Number.isInteger(issue) || issue <= 0) return { error: "grant needs --grant-token, --grant-issue, --grant-owner and --grant-run together" };
  return { stripped, grant: { token, issue, owner: found.owner, runId: found.runId } };
}
function withGrantDb(repoRoot, fn) {
  const db = openState(resolve(defaultStateDir(repoRoot), "state.db"));
  try { return fn(db); } finally { db.close(); }
}

function mainUnguarded(argv, { repoRoot, exec: suppliedExec, now = () => Date.now(), ownsLease: suppliedOwnsLease = null, readHostFn = null, checkReviewGrant = null }) {
  const exec = suppliedExec ?? run;
  const parsed = parseArgs(argv);
  if (parsed.error) return { code: 2, result: { ok: false, code: "INVALID_ARGS", error: parsed.error } };
  const { command, issue, owner, runId, agent } = parsed;
  if (command === "resume-report") {
    // Read-only: joins lease store, Git, GitHub and Orca and names the resume scenario.
    const db = openState(resolve(defaultStateDir(repoRoot), "state.db"));
    try {
      const report = resumeReport({ repoRoot, issue: parsed.issue, db, stateDir: defaultStateDir(repoRoot), exec, now: now() });
      return { code: 0, result: report };
    } finally {
      db.close();
    }
  }
  if (command === "admission") {
    const db = openState(resolve(defaultStateDir(repoRoot), "state.db"));
    try {
      const base = (() => { try { return limitsFromConfig(activeConfig()); } catch { return limitsFromConfig(null); } })();
      const limits = { ...base, ...(parsed.minMemMb ? { [parsed.kind]: { minAvailableMb: parsed.minMemMb } } : {}), ...(parsed.maxLoadPerCpu ? { maxLoadPerCpu: parsed.maxLoadPerCpu } : {}) };
      const verdict = admit({ stateDir: defaultStateDir(repoRoot), db, kind: parsed.kind, issue: parsed.issue, limits, now: now() });
      return { code: verdict.decision === "ADMIT" ? 0 : verdict.decision === "QUEUE" ? 3 : 1, result: verdict };
    } finally {
      db.close();
    }
  }
  if (command === "fleet-preflight") {
    const db = openState(resolve(defaultStateDir(repoRoot), "state.db"));
    try {
      const receipt = preflight({ repoRoot, stateDir: defaultStateDir(repoRoot), issues: parsed.issues, db, exec, now: now(), expectPlanId: parsed.expectPlanId });
      return { code: receipt.ok ? 0 : 2, result: receipt };
    } finally {
      db.close();
    }
  }
  if (["preflight", "review-authorize", "merge"].includes(command)) {
    const stateDir = defaultStateDir(repoRoot);
    const db = openState(resolve(stateDir, "state.db"));
    try {
      const receipt = command === "preflight" ? preflightIssue({ repoRoot, stateDir, issue: parsed.issue, db, exec, now: now() })
        : command === "review-authorize" ? reviewAuthorize({ db, ...parsed, now: now() })
        : guardedMerge({ repoRoot, stateDir, db, ...parsed, exec, now });
      // Evidence for humans only: mirror a confirmed merge into the Orca board; never affects the verdict.
      const stillHolds = () => { const r = getRun(db, parsed.issue); return Boolean(r && r.owner === parsed.owner && r.run_id === parsed.runId && r.lease_expires_at !== null && r.lease_expires_at > now()); };
      const workspaceMark = command === "merge" && receipt.ok ? markWorkspace({ repoRoot, issue: parsed.issue, status: STATUS.completed, exec, stillHolds }) : undefined;
      return { code: receipt.ok ? 0 : receipt.code === "INVALID_ARGS" ? 2 : 1, result: workspaceMark ? { ...receipt, workspaceMark } : receipt };
    } finally {
      db.close();
    }
  }
  if (command === "fleet-start") {
    const stateDir = defaultStateDir(repoRoot);
    const db = openState(resolve(stateDir, "state.db"));
    try {
      const claimWith = (args) => runAuto(["claim", "--issue", String(args.issue), "--owner", args.owner, "--run", args.runId], { repoRoot, stateDir, now: now() });
      const receipt = startWave({
        repoRoot, stateDir, issues: parsed.issues, expectPlanId: parsed.expectPlanId, owner: parsed.owner, runPrefix: parsed.runPrefix, db, exec, now: now(),
        admitFn: ({ kind }) => admit({ stateDir, db, kind, now: now(), limits: (() => { try { return limitsFromConfig(activeConfig()); } catch { return limitsFromConfig(null); } })(), ...(readHostFn ? { host: readHostFn() } : {}) }),
        claim: (a) => {
          const r = claimWith(a);
          // Same automatic run registration the installed CLI does for a claim.
          try { captureCommand({ repoRoot, group: "auto", args: ["claim", "--issue", String(a.issue), "--owner", a.owner, "--run", a.runId], code: r.code, result: r.result, durationMs: 0 }); } catch { /* evidence only */ }
          return r.result;
        },
        release: (a) => runAuto(["release", "--issue", String(a.issue), "--owner", a.owner, "--run", a.runId], { repoRoot, stateDir, now: now() }),
      });
      return { code: receipt.ok ? 0 : receipt.code === "INVALID_ARGS" ? 2 : 1, result: receipt };
    } finally {
      db.close();
    }
  }
  if (command === "fleet-control") {
    const receipt = control({ stateDir: defaultStateDir(repoRoot), action: parsed.action, expectRevision: parsed.expectRevision, by: parsed.by, reason: parsed.reason ?? null, now: now() });
    return { code: receipt.ok ? 0 : receipt.code === "INVALID_ARGS" ? 2 : 1, result: receipt };
  }
  if (command === "register-existing-runs") {
    const db = openState(resolve(defaultStateDir(repoRoot), "state.db"));
    try {
      const receipt = registerExistingRuns({ repoRoot, stateDb: db });
      return { code: receipt.ok ? 0 : 1, result: receipt };
    } finally {
      db.close();
    }
  }
  if (command === "pilot-report") {
    const stateDir = defaultStateDir(repoRoot);
    const db = openState(resolve(stateDir, "state.db"));
    try {
      return { code: 0, result: pilotReport({ repoRoot, stateDir, stateDb: db, now: now() }) };
    } finally {
      db.close();
    }
  }
  if (command === "supervise-unit") {
    const rendered = renderSuperviseUnit({ ...parsed, repoRoot, cli: process.argv[1] ?? "bin/orca-orchestrator.mjs" });
    return { code: rendered.ok ? 0 : 2, result: rendered };
  }
  if (command === "supervise") {
    // Single-shot: renews at most once and only for verified live custody. A timer on the execution host calls it.
    const db = openState(resolve(defaultStateDir(repoRoot), "state.db"));
    try {
      const receipt = supervise({ repoRoot, issue, owner, runId, db, stateDir: defaultStateDir(repoRoot), exec, now, ...(parsed.ttlMs ? { ttlMs: parsed.ttlMs } : {}) });
      return { code: receipt.ok ? 0 : 2, result: receipt };
    } finally {
      db.close();
    }
  }
  if (command === "checkpoint-reconcile") {
    const db = openState(resolve(defaultStateDir(repoRoot), "state.db"));
    try {
      return { code: 0, result: reconcileCheckpoint({ db, stateDir: defaultStateDir(repoRoot), repoRoot, issue: parsed.issue, exec }) };
    } finally {
      db.close();
    }
  }
  if (command === "next-action") {
    // Read-only typed operation: an enum the coordinator branches on, never merge authority.
    const db = openState(resolve(defaultStateDir(repoRoot), "state.db"));
    try {
      return { code: 0, result: nextAction({ repoRoot, issue: parsed.issue, db, stateDir: defaultStateDir(repoRoot), exec, now: now() }) };
    } finally {
      db.close();
    }
  }
  if (command === "launch-check") {
    // Read-only verdict the coordinator must obey before any worker-start.
    const db = openState(resolve(defaultStateDir(repoRoot), "state.db"));
    try {
      const verdict = launchCheck({ repoRoot, issue: parsed.issue, worktree: parsed.worktree, db, exec });
      return { code: verdict.ok ? 0 : 1, result: verdict };
    } finally {
      db.close();
    }
  }
  if (command === "finalize-learning") {
    // Deterministic outcome capture from GitHub/guard receipts; idempotent, never authority.
    const db = openState(resolve(defaultStateDir(repoRoot), "state.db"));
    try {
      const receipt = finalizeRuns({ repoRoot, stateDb: db, issue: parsed.issue, exec });
      return { code: receipt.ok ? 0 : 1, result: receipt };
    } finally {
      db.close();
    }
  }
  if (command === "cleanup") {
    // Capture the verified outcome BEFORE teardown. A failure to capture never blocks an authorized
    // cleanup unless nothing durable exists to retry from; then the evidence is retained.
    let learning;
    const db = openState(resolve(defaultStateDir(repoRoot), "state.db"));
    try { learning = finalizeRuns({ repoRoot, stateDb: db, issue: parsed.issue, exec }); } catch { learning = { ok: false, code: "FINALIZE_FAILED", captureComplete: false, retainEvidence: true, runs: [] }; } finally { db.close(); }
    const notDurable = learning.runs?.some((r) => r.status === "CAPTURE_INCOMPLETE" && !r.retryFile);
    if (notDurable) return { code: 1, result: { ok: false, code: "LEARNING_NOT_DURABLE", detail: "outcome capture left no durable retry record; evidence is retained, fix learning storage and retry", learning } };
    const receipt = cleanupIssue({ repoRoot, issue: parsed.issue, exec });
    return { code: receipt.ok ? 0 : 1, result: { ...receipt, learning: { ok: learning.ok, captureComplete: learning.captureComplete, coverage: learning.coverage ?? null, code: learning.code ?? null } } };
  }
  if (command.startsWith("review-")) {
    const observeHolder = (holder) => observeResourceHolder(holder, { repoRoot,
      ...(suppliedExec ? { exec: (c, a, o) => suppliedExec(c, a, o.cwd, { timeoutMs: o.timeout }) } : {}) });
    const base = { repoRoot, exec, ...(parsed.workspace ? { workspace: parsed.workspace } : {}) };
    // Only the commands that use the message file read it; a stray --message-file elsewhere is ignored.
    let messageText;
    let priorMessageText;
    if (command === "review-send" && parsed.priorMessageFile) {
      try {
        priorMessageText = readFileSync(parsed.priorMessageFile, "utf8");
      } catch (error) {
        return { code: 1, result: { ok: false, code: "PRIOR_MESSAGE_FILE_UNREADABLE", detail: String(error.message ?? error).slice(0, 300) } };
      }
    }
    if (["review-send", "review-reconcile", "review-delete"].includes(command)) {
      try {
        messageText = readFileSync(parsed.messageFile, "utf8");
      } catch (error) {
        return { code: 1, result: { ok: false, code: "MESSAGE_FILE_UNREADABLE", detail: String(error.message ?? error).slice(0, 300) } };
      }
    }
    const receipt = command === "review-open" ? reviewOpen(base)
      : command === "review-check" ? reviewCheck(base)
      : command === "review-diagnostics" ? reviewDiagnostics({ ...base, pageId: parsed.pageId })
      : command === "review-reconcile" ? reviewReconcile({ ...base, pageId: parsed.pageId, message: messageText.trim() })
      : command === "review-send" ? reviewSend({ ...base, checkReviewGrant, observeHolder, pageId: parsed.pageId, message: messageText.trim(), ...(priorMessageText !== undefined ? { priorMessage: priorMessageText.trim() } : {}) })
      : command === "review-clear-draft" ? reviewClearDraft({ ...base, checkReviewGrant, observeHolder, ...parsed })
      : command === "review-delete" ? reviewDelete({ ...base, checkReviewGrant, pageId: parsed.pageId, firstMessage: messageText, projectId: parsed.projectId })
      : command === "review-read" ? reviewRead({ ...base, pageId: parsed.pageId })
      : reviewWait({ ...base, pageId: parsed.pageId });
    return { code: receipt.ok ? 0 : 1, result: receipt };
  }
  if (command === "status") return { code: 0, result: readStatus(defaultStateDir(repoRoot)) };
  if (command === "tick") {
    const report = tick({ repoRoot, stateDir: defaultStateDir(repoRoot), exec, now });
    return { code: report.ok ? 0 : 1, result: report };
  }
  if (command === "verify-head") {
    if (suppliedOwnsLease) {
      const receipt = verifyHead({ repoRoot, issue, pr: parsed.pr, exec, ownsLease: suppliedOwnsLease });
      const workspaceMark = receipt.ok ? markWorkspace({ repoRoot, issue, status: STATUS.inReview, pr: parsed.pr, exec, stillHolds: suppliedOwnsLease }) : undefined;
      return { code: receipt.ok ? 0 : 1, result: workspaceMark ? { ...receipt, workspaceMark } : receipt };
    }
    const db = openState(resolve(defaultStateDir(repoRoot), "state.db"));
    try {
      const ownsLease = () => {
        const lease = getRun(db, issue);
        return Boolean(lease && lease.owner === owner && lease.run_id === runId && lease.lease_expires_at > now());
      };
      const receipt = verifyHead({ repoRoot, issue, pr: parsed.pr, exec, ownsLease });
      // Durable proof for the guarded merge; a storage failure never changes the verification result.
      if (receipt.ok) { try { recordVerification(db, { ...receipt, owner, runId, now: now() }); } catch { /* evidence only */ } }
      // Evidence for humans only: show review stage and the linked PR on the Orca board; never affects the verdict.
      const workspaceMark = receipt.ok ? markWorkspace({ repoRoot, issue, status: STATUS.inReview, pr: parsed.pr, exec, stillHolds: ownsLease }) : undefined;
      return { code: receipt.ok ? 0 : 1, result: workspaceMark ? { ...receipt, workspaceMark } : receipt };
    } finally {
      db.close();
    }
  }
  const titleResult = exec("gh", ["issue", "view", String(issue), "--json", "title", "--jq", ".title"], repoRoot);
  if (titleResult.status !== 0) {
    return { code: 1, result: { ok: false, code: "ISSUE_UNREADABLE", error: titleResult.stderr?.trim() } };
  }
  const stateDir = defaultStateDir(repoRoot);
  const plan = buildDispatchPlan({ issue, title: titleResult.stdout.trim(), owner, runId, repoRoot, stateDir, agent });
  if (command === "plan") return { code: 0, result: { ok: true, plan } };
  // Each lease read is fresh: the store, not a snapshot from earlier, decides.
  const readLeaseRuns = () => {
    const lease = exec(plan.commands.leaseStatus[0], plan.commands.leaseStatus.slice(1), repoRoot);
    if (lease.status !== 0) return [];
    try {
      return JSON.parse(lease.stdout).runs ?? [];
    } catch {
      return [];
    }
  };
  // Authority and Orca calls run from the issue worktree; the auto CLI resolves
  // the main checkout itself, so the cwd does not change which state it reads.
  const receipt = dispatch(plan, { exec, cwd: plan.worktree, readLeaseRuns, now });
  return { code: receipt.ok ? 0 : 1, result: receipt };
}
