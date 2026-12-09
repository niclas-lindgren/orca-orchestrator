// Operator-directed escape hatch planning, deliberately independent of delivery config/adapters.
// A plan is untrusted evidence, NEVER an authorization token. No write or merge is performed here.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";

export const WAIVABLE_GATES = Object.freeze([
  "delivery-config", "guard-adapter", "native-workflow", "fresh-review", "local-gate", "required-ci",
]);
const MAX_INPUT_BYTES = 16 * 1024;
const SHA = /^[0-9a-f]{40}$/;
const fail = (code, detail) => ({ ok: false, code, detail });
const plain = (value) => value && typeof value === "object" && !Array.isArray(value);
const exactKeys = (value, keys) => plain(value) && Object.keys(value).length === keys.length
  && keys.every((key) => Object.hasOwn(value, key));

export function validateOverrideRequest(input) {
  const keys = ["schemaVersion", "action", "repo", "pr", "baseBranch", "head", "base", "waive", "reason"];
  if (!exactKeys(input, keys) || input.schemaVersion !== 1)
    return fail("INVALID_OVERRIDE", "Expected the exact version-1 override request schema");
  if (!["merge-pr", "fast-forward"].includes(input.action)
      || typeof input.repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(input.repo)
      || input.repo.split("/").some((part) => [".", ".."].includes(part))
      || typeof input.baseBranch !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(input.baseBranch)
      || typeof input.head !== "string" || typeof input.base !== "string"
      || !SHA.test(input.head) || !SHA.test(input.base) || input.head === input.base)
    return fail("INVALID_OVERRIDE", "Expected a supported action, GitHub repo, branch and distinct exact head/base SHAs");
  if (input.action === "merge-pr" ? !Number.isSafeInteger(input.pr) || input.pr < 1 : input.pr !== null)
    return fail("INVALID_OVERRIDE", "merge-pr requires a positive PR number; fast-forward requires pr: null");
  if (!Array.isArray(input.waive) || !input.waive.length || input.waive.length > WAIVABLE_GATES.length
      || input.waive.some((gate) => !WAIVABLE_GATES.includes(gate)) || new Set(input.waive).size !== input.waive.length)
    return fail("INVALID_OVERRIDE", "Name each waived delivery gate once; identity, custody and repository protections cannot be waived");
  if (typeof input.reason !== "string" || !input.reason.trim() || input.reason.length > 2000
      || /[\u0000-\u001f\u007f]/.test(input.reason))
    return fail("INVALID_OVERRIDE", "Provide a bounded single-line reason without control characters or secrets");
  return { ok: true };
}

const defaultExec = (command, args, cwd) => spawnSync(command, args, {
  cwd, encoding: "utf8", timeout: 30_000, maxBuffer: 1024 * 1024,
});

/** Read-only evidence collection. Injected exec is for tests, not a user-controlled command. */
export function prepareOverride(input, { cwd = process.cwd(), exec = defaultExec, now = Date.now() } = {}) {
  const valid = validateOverrideRequest(input);
  if (!valid.ok) return valid;
  const run = (command, args) => {
    const result = exec(command, args, cwd);
    return result.status === 0 && typeof result.stdout === "string" ? result.stdout.trim() : null;
  };
  const json = (args) => {
    try { return JSON.parse(run("gh", args)); } catch { return null; }
  };
  if (run("git", ["check-ref-format", "--branch", input.baseBranch]) === null)
    return fail("INVALID_OVERRIDE", "Invalid base branch");
  if (run("git", ["rev-parse", "HEAD"]) !== input.head)
    return fail("STALE_HEAD", "The checkout must contain the exact proposed head");
  const dirty = run("git", ["status", "--porcelain", "--untracked-files=all"]);
  if (dirty === null || dirty !== "") return fail("WORKTREE_NOT_CLEAN", "Preserve edits; a clean readable checkout is required");
  const origin = run("git", ["remote", "get-url", "origin"]);
  const originRepo = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(origin ?? "")?.[1];
  if (originRepo?.toLowerCase() !== input.repo.toLowerCase())
    return fail("REPO_MISMATCH", "origin must identify the requested GitHub repository");
  const repository = json(["api", `repos/${input.repo}`]);
  if (typeof repository?.full_name !== "string" || repository.full_name.toLowerCase() !== input.repo.toLowerCase()
      || repository.default_branch !== input.baseBranch)
    return fail("REPO_UNVERIFIED", "Could not verify the repository and its default branch");
  const base = json(["api", `repos/${input.repo}/git/ref/heads/${encodeURIComponent(input.baseBranch)}`]);
  if (base?.object?.type !== "commit" || base.object.sha !== input.base)
    return fail("STALE_BASE", "The remote default branch must still match the proposed base");
  if (input.action === "merge-pr") {
    const pr = json(["api", `repos/${input.repo}/pulls/${input.pr}`]);
    if (pr?.number !== input.pr || pr.state !== "open" || pr.draft !== false
        || typeof pr.base?.repo?.full_name !== "string" || pr.base.repo.full_name.toLowerCase() !== input.repo.toLowerCase()
        || pr.base?.ref !== input.baseBranch || pr.head?.sha !== input.head)
      return fail("PR_NOT_ELIGIBLE", "Expected the exact open non-draft PR targeting the default branch");
  } else {
    if (!input.waive.includes("native-workflow"))
      return fail("WORKFLOW_WAIVER_REQUIRED", "Direct fast-forward delivery must explicitly waive native-workflow");
    if (run("git", ["rev-parse", `refs/heads/${input.baseBranch}`]) !== input.base
        || run("git", ["merge-base", "--is-ancestor", input.base, input.head]) === null)
      return fail("NOT_FAST_FORWARD", "Local default branch must match the remote base and be an ancestor of head");
  }
  const scope = { ...input, waive: [...input.waive].sort(), reason: input.reason.trim() };
  const preparedAt = new Date(now).toISOString();
  const expiresAt = new Date(now + 15 * 60_000).toISOString();
  return {
    ok: true, status: "AWAITING_OPERATOR_APPROVAL", schemaVersion: 1,
    planId: createHash("sha256").update(JSON.stringify({ scope, preparedAt, expiresAt })).digest("hex"),
    scope, preparedAt, expiresAt,
    approval: { verified: false, required: "Explicit live operator approval of this plan and its waived gates" },
    gates: WAIVABLE_GATES.map((gate) => ({ gate, status: input.waive.includes(gate) ? "waiver-requested" : "not-verified" })),
    next: "Obtain operator approval; reconcile custody; satisfy unwaived gates; revalidate head/base immediately before acting. A plan never authorizes an action.",
  };
}

export function runOverride(args, options = {}) {
  if (args.length !== 3 || args[0] !== "override-plan" || args[1] !== "--input" || !args[2] || args[2].startsWith("--"))
    return { code: 2, result: fail("INVALID_ARGS", "usage: delivery override-plan --input FILE") };
  let input;
  try {
    const path = args[2];
    if (statSync(path).size > MAX_INPUT_BYTES) throw new Error();
    const text = readFileSync(path, "utf8");
    if (Buffer.byteLength(text) > MAX_INPUT_BYTES) throw new Error();
    input = JSON.parse(text);
  } catch {
    return { code: 2, result: fail("INVALID_OVERRIDE", "Expected a readable JSON request no larger than 16 KiB") };
  }
  try {
    const result = prepareOverride(input, options);
    return { code: result.ok ? 0 : 1, result };
  } catch {
    return { code: 1, result: fail("OVERRIDE_UNAVAILABLE", "Could not prepare override evidence; no action was performed") };
  }
}
