// Issue branch naming and fail-closed discovery of the native Orca worktree.
// Creation is native Orca's job (`orca worktree create`); nothing here shells out to `git worktree add`.
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join, posix } from "node:path";

export const branchFor = (issue) => `agent/issue-${issue}`;
export const worktreePathFor = (repoRoot, issue) => join(repoRoot, ".worktrees", `issue-${issue}`);

// Orca names one worktree several ways: `id:<repo>::<path>`, `path:<path>`, `<repo>::<path>` or a bare
// path. Comparing them needs one canonical key, or two issues can silently share a checkout.
export function worktreeKey(selector) {
  if (typeof selector !== "string") return null;
  let value = selector.trim().replace(/^(?:id|path):/, "");
  const split = value.lastIndexOf("::");
  if (split >= 0) value = value.slice(split + 2);
  if (!value.startsWith("/")) return value || null;
  // Resolve the ORIGINAL pathname with the OS's own rules first. Collapsing `..` textually before
  // resolving symlinks is wrong: `/link/../x` means the parent of the link's TARGET, not of the link.
  try {
    return realpathSync.native(value);
  } catch {
    // Not on this host, or not created yet: fall back to the normalized spelling.
  }
  const key = posix.normalize(value);
  return key.length > 1 ? key.replace(/\/+$/, "") : key;
}

// Native Orca may place an issue worktree anywhere. Discovery is fail-closed:
// callers must distinguish an absent worktree from a failed Git query instead
// of silently guessing the legacy `.worktrees` path.
export function resolveIssueWorktree(repoRoot, issue, exec = (_command, args, cwd) => git(cwd, args)) {
  const result = exec("git", ["worktree", "list", "--porcelain"], repoRoot);
  if (result.status !== 0) {
    return { ok: false, code: "WORKTREE_DISCOVERY_FAILED", error: result.stderr?.trim() || "git worktree list failed" };
  }
  const wanted = `refs/heads/${branchFor(issue)}`;
  for (const block of (result.stdout ?? "").split(/\n\s*\n/)) {
    const path = /^worktree (.+)$/m.exec(block)?.[1];
    const branch = /^branch (.+)$/m.exec(block)?.[1];
    if (path && branch === wanted) return { ok: true, path, branch: branchFor(issue) };
  }
  return { ok: false, code: "WORKTREE_NOT_FOUND", branch: branchFor(issue) };
}

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { status: result.status, stdout: (result.stdout ?? "").trim(), stderr: (result.stderr ?? "").trim() };
}
