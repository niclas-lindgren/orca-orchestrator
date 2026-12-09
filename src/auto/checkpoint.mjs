// Durable, bounded worker continuation checkpoints, stored under the guard state dir
// (never in tracked product files) and tied to the exact native Task, active dispatch,
// repository worktree and the head/dirty state the GUARD itself measured. This is the
// durable companion to the conditional TASK.md protocol, not a lifecycle: it starts,
// restarts and transplants nothing. Only current authorized custody writes:
//   - live lease held by owner + run id;
//   - when a confirmed native binding exists, the writer must name that exact dispatch
//     (a successor with a new dispatch fences the old writer out; a provisional
//     `pending:` binding accepts no checkpoint because the launch is unconfirmed);
//   - optimistic `expectSeq` rejects a writer that missed a newer checkpoint.
// Content is allowlisted, size-bounded and rejected if it looks like a secret.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getRun } from "./state.mjs";
import { resolveIssueWorktree } from "./worktrees.mjs";

export const STATES = ["working", "blocked_on_coordinator", "blocked_on_external", "ready_for_handoff", "completed"];
const ACTORS = ["worker", "coordinator", "external", "operator", "none"];
const MAX_BYTES = 16 * 1024;
const MAX_STR = 500;
const MAX_ITEMS = 20;
const SECRET = /(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:password|passwd|secret|token|api[_-]?key)\s*[=:]\s*\S{6,}|bearer\s+[A-Za-z0-9._~+/-]{20,})/i;

export const checkpointFile = (stateDir, issue) => join(stateDir, "checkpoints", `issue-${issue}.json`);

const fail = (code, error) => ({ ok: false, code, error });
const str = (v, name, { required = false } = {}) => {
  if (v === undefined || v === null || v === "") return required ? `${name} is required` : null;
  if (typeof v !== "string" || v.length > MAX_STR) return `${name} must be a string of at most ${MAX_STR} characters`;
  return null;
};
const list = (v, name) => (v === undefined ? null : !Array.isArray(v) || v.length > MAX_ITEMS || v.some((x) => typeof x !== "string" || x.length > MAX_STR) ? `${name} must be at most ${MAX_ITEMS} strings of at most ${MAX_STR} characters` : null);

/** Allowlist and bound the worker-supplied part. Unknown keys are refused, never stored. */
export function validateInput(input) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return fail("INVALID_CHECKPOINT", "checkpoint must be a JSON object");
  const allowed = ["taskId", "dispatchId", "state", "reason", "nextActor", "requiredAction", "questionId", "externalOperation", "resources", "completed", "remaining", "validation", "safeWork"];
  const unknown = Object.keys(input).filter((k) => !allowed.includes(k));
  if (unknown.length) return fail("INVALID_CHECKPOINT", `unknown field ${unknown[0]}; head, dirty state and identity are measured by the guard`);
  const problems = [
    str(input.taskId, "taskId"), str(input.dispatchId, "dispatchId"), str(input.reason, "reason"), str(input.requiredAction, "requiredAction"),
    str(input.questionId, "questionId"), str(input.externalOperation, "externalOperation"), str(input.safeWork, "safeWork"),
    list(input.resources, "resources"), list(input.completed, "completed"), list(input.remaining, "remaining"),
    !STATES.includes(input.state) ? `state must be one of ${STATES.join(", ")}` : null,
    input.nextActor !== undefined && !ACTORS.includes(input.nextActor) ? `nextActor must be one of ${ACTORS.join(", ")}` : null,
    input.validation === undefined ? null : !Array.isArray(input.validation) || input.validation.length > MAX_ITEMS || input.validation.some((v) => !v || typeof v !== "object" || typeof v.command !== "string" || typeof v.result !== "string" || v.command.length > MAX_STR || v.result.length > MAX_STR || (v.testedHead !== undefined && !/^[0-9a-f]{40}$/.test(v.testedHead)) || (v.dirtyQualified !== undefined && typeof v.dirtyQualified !== "boolean"))
      ? "validation must be at most 20 {command, result, testedHead?, dirtyQualified?} entries" : null,
  ].filter(Boolean);
  if (problems.length) return fail("INVALID_CHECKPOINT", problems[0]);
  const body = JSON.stringify(input);
  if (Buffer.byteLength(body) > MAX_BYTES) return fail("CHECKPOINT_TOO_LARGE", `at most ${MAX_BYTES} bytes; a checkpoint is a snapshot, not a transcript`);
  if (SECRET.test(body)) return fail("SECRET_DETECTED", "the checkpoint looks like it contains a credential; remove it and reference it by name");
  return { ok: true };
}

const digest = (body) => createHash("sha256").update(JSON.stringify(body)).digest("hex");

/** Read and integrity-check a stored checkpoint. */
export function readCheckpoint(stateDir, issue) {
  let text;
  try { text = readFileSync(checkpointFile(stateDir, issue), "utf8"); } catch (e) { return e?.code === "ENOENT" ? { ok: false, code: "MISSING" } : { ok: false, code: "CORRUPT", error: "unreadable" }; }
  try {
    const { body, sha256 } = JSON.parse(text);
    if (!body || typeof body !== "object" || digest(body) !== sha256) return { ok: false, code: "CORRUPT", error: "integrity check failed" };
    return { ok: true, checkpoint: body };
  } catch { return { ok: false, code: "CORRUPT", error: "not valid JSON" }; }
}

/**
 * @param {{ db: import("node:sqlite").DatabaseSync, stateDir: string, repoRoot: string, issue: number, owner: string, runId: string,
 *   input: unknown, expectSeq?: number, exec?: Function, now?: number }} o
 */
export function writeCheckpoint({ db, stateDir, repoRoot, issue, owner, runId, input, expectSeq, exec, now = Date.now() }) {
  const valid = validateInput(input);
  if (!valid.ok) return valid;
  const run = getRun(db, issue);
  if (!run || run.owner !== owner || run.run_id !== runId || run.lease_expires_at === null || run.lease_expires_at <= now) return fail("LEASE_LOST", "only the live lease holder writes a checkpoint");
  const dispatch = run.native_dispatch_id;
  if (dispatch?.startsWith("pending:")) return fail("BINDING_PROVISIONAL", "the native launch is unconfirmed; no checkpoint is accepted on a guess");
  if (dispatch && input.dispatchId !== dispatch) return fail("DISPATCH_MISMATCH", `the active dispatch is ${dispatch}; a writer for another dispatch is fenced out`);
  if (run.native_task_id && input.taskId !== undefined && input.taskId !== run.native_task_id) return fail("TASK_MISMATCH", `the bound Task is ${run.native_task_id}`);
  const previous = readCheckpoint(stateDir, issue);
  if (previous.code === "CORRUPT") return fail("CHECKPOINT_CORRUPT", "the stored checkpoint is corrupt; inspect it before overwriting");
  const seq = previous.ok ? previous.checkpoint.seq + 1 : 1;
  if (expectSeq !== undefined && expectSeq !== (previous.ok ? previous.checkpoint.seq : 0)) return fail("STALE_WRITER", `current sequence is ${previous.ok ? previous.checkpoint.seq : 0}`);
  // Identity the guard measures itself: the worker's claim of its head or dirty state is never stored.
  const found = resolveIssueWorktree(repoRoot, issue, exec);
  const git = (cwd, args) => { const r = (exec ?? defaultGit)("git", args, cwd); return r.status === 0 ? (r.stdout ?? "").trim() : null; };
  let head = null;
  let dirtyPaths = null;
  if (found.ok) {
    head = git(found.path, ["rev-parse", "HEAD"]);
    const status = git(found.path, ["status", "--porcelain", "--untracked-files=all"]);
    dirtyPaths = status === null ? null : status.split("\n").filter(Boolean).map((l) => l.slice(3)).slice(0, 50);
  }
  const body = {
    version: 1, seq, issue, writtenAt: now,
    writer: { owner, runId, dispatchId: dispatch ?? input.dispatchId ?? null },
    taskId: run.native_task_id ?? input.taskId ?? null,
    worktree: found.ok ? found.path : null, branch: found.ok ? found.branch : null, head, dirtyPaths,
    state: input.state, reason: input.reason ?? null, nextActor: input.nextActor ?? "none", requiredAction: input.requiredAction ?? null,
    questionId: input.questionId ?? null, externalOperation: input.externalOperation ?? null, resources: input.resources ?? [],
    completed: input.completed ?? [], remaining: input.remaining ?? [], validation: input.validation ?? [], safeWork: input.safeWork ?? null,
  };
  const file = checkpointFile(stateDir, issue);
  mkdirSync(join(stateDir, "checkpoints"), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ body, sha256: digest(body) })}\n`);
  renameSync(tmp, file);
  return { ok: true, seq, head, dirtyPaths, worktreeResolved: found.ok, file };
}

function defaultGit(command, args, cwd) { return spawnSync(command, args, { cwd, encoding: "utf8" }); }
