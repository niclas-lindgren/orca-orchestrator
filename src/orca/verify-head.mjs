// Coordinator-side final-head verification; separate from the implementation worker.
// This is a cooperative Orca procedure, not GitHub branch protection.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { activeConfig, requireSetting } from "../config.mjs";
import { resolveIssueWorktree, branchFor } from "../auto/worktrees.mjs";

/**
 * @typedef {{status: number | null, stdout: string, stderr: string}} ExecResult
 * @typedef {(command: string, args: string[], cwd: string) => ExecResult} Exec
 */
/** @type {Exec} */
const defaultExec = (command, args, cwd) => spawnSync(command, args, {
  cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
});

function refuse(code, detail) {
  return { ok: false, code, ...(detail ? { detail } : {}) };
}
function git(exec, cwd, args) {
  const result = exec("git", args, cwd);
  return result.status === 0 ? (result.stdout ?? "").trim() : null;
}
// GitHub slugs are case-insensitive; the canonical PR URL already supplies the host.
export const canonicalRepo = (repo) => typeof repo === "string" && /^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(repo) ? repo.toLowerCase() : null;
export function prRepository(remote, pr) {
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/.exec(remote?.url ?? "");
  return remote?.number === pr && match && Number(match[2]) === pr ? canonicalRepo(match[1]) : null;
}

export const gateFingerprint = (gate) => gate && createHash("sha256").update(JSON.stringify([gate.command, gate.args])).digest("hex");

export function readPrBase(exec, root, remote, repo) {
  // Older gh clients don't expose baseRefOid. Resolve the real base branch in
  // the validated PR's repository, not the configurable Git remote.
  const ref = exec("gh", ["api", `repos/${repo}/git/ref/heads/${remote.baseRefName}`, "--hostname", "github.com", "--jq", ".object.sha"], root);
  const base = ref.status === 0 ? (ref.stdout ?? "").trim() : "";
  return /^[0-9a-f]{40}$/.test(base) ? base : null;
}

function snapshot(exec, root, worktree, issue, pr) {
  const result = exec("gh", ["pr", "view", String(pr), "--json",
    "number,state,isDraft,baseRefName,headRefName,headRefOid,url"], root);
  if (result.status !== 0) return refuse("PR_UNREADABLE", result.stderr?.trim());
  let remote;
  try { remote = JSON.parse(result.stdout); }
  catch { return refuse("PR_UNREADABLE", "Invalid GitHub JSON response"); }
  if (remote?.number !== pr || remote.state !== "OPEN" || remote.isDraft !== false
      || remote.baseRefName !== activeConfig().defaultBranch || remote.headRefName !== branchFor(issue)
      || !/^[0-9a-f]{40}$/.test(remote.headRefOid ?? "")) {
    return refuse("PR_NOT_ELIGIBLE", "Expected open, non-draft PR for this issue targeting " + activeConfig().defaultBranch + "");
  }
  const repo = prRepository(remote, pr);
  if (!repo) return refuse("PR_UNREADABLE", "Could not establish the exact PR's GitHub repository");
  const configuredRepo = activeConfig().repo;
  if (configuredRepo !== undefined && canonicalRepo(configuredRepo) !== repo)
    return refuse("PR_REPO_MISMATCH", "PR repository does not match repository configuration");
  const branch = git(exec, worktree, ["branch", "--show-current"]);
  const head = git(exec, worktree, ["rev-parse", "HEAD"]);
  const status = git(exec, worktree, ["status", "--porcelain", "--untracked-files=all"]);
  const base = readPrBase(exec, root, remote, repo);
  if (!base) return refuse("PR_UNREADABLE", "Could not read the exact PR's base branch commit from GitHub");
  if (branch === null || head === null || status === null) return refuse("WORKTREE_UNREADABLE");
  if (branch !== branchFor(issue) || head !== remote.headRefOid)
    return refuse("STALE_HEAD", "Local branch/head does not match the GitHub PR head");
  if (status !== "") return refuse("DIRTY_WORKTREE", "The issue worktree must be clean");
  return { ok: true, repo, head, base };
}

/** @param {{repoRoot: string, issue: number, pr: number, exec?: Exec, ownsLease?: () => boolean}} options */
export function verifyHead({ repoRoot, issue, pr, exec = defaultExec, ownsLease = () => true }) {
  if (!ownsLease()) return refuse("LEASE_LOST", "Issue lease is not held by this run");
  const resolved = resolveIssueWorktree(repoRoot, issue, exec);
  if (!resolved.ok) return refuse(resolved.code, resolved.error ?? `No worktree registered for ${resolved.branch}`);
  const worktree = resolved.path;
  const before = snapshot(exec, repoRoot, worktree, issue, pr);
  if (!before.ok) return before;
  const fetched = exec("git", ["fetch", "origin", activeConfig().defaultBranch], worktree);
  if (fetched.status !== 0) return refuse("BASE_FETCH_FAILED", fetched.stderr?.trim());
  if (git(exec, worktree, ["rev-parse", `refs/remotes/origin/${activeConfig().defaultBranch}`]) !== before.base)
    return refuse("STALE_BASE", "The local main tracking ref does not match the current PR base");
  const gate = requireSetting("gate");
  const result = exec(gate.command, [...gate.args], worktree);
  if (result.status !== 0) {
    const output = (result.stdout ?? "") + "\n" + (result.stderr ?? "");
    return refuse("VERIFICATION_FAILED",
      gate.label + " failed (" + (result.status ?? "unknown exit") + "): " + output.slice(-3000));
  }
  const after = snapshot(exec, repoRoot, worktree, issue, pr);
  if (!after.ok) return after;
  if (!ownsLease()) return refuse("LEASE_LOST", "Issue lease expired during verification");
  if (before.repo !== after.repo || before.head !== after.head || before.base !== after.base)
    return refuse("PR_CHANGED_DURING_VERIFICATION", "Repository, head or base changed; rerun the gate");
  return { ok: true, issue, pr, ...after, gateHash: gateFingerprint(gate), verified: gate.label };
}
