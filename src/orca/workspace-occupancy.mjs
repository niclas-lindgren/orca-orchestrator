// Orca 1.4.302 worker-list covers dispatches, not standalone agents. Use the
// native workspace census as additional evidence, not as an atomic reservation.
import { worktreeKey } from "../auto/worktrees.mjs";
import { boundedExec, NATIVE_CALL_TIMEOUT_MS } from "./workspace-mark.mjs";

export function workspaceOccupancy({ path, branch, repoRoot, exec = boundedExec, orca = process.env.ORCA_CLI_COMMAND || "orca" }) {
  const unreadable = { ok: false, code: "WORKSPACE_OCCUPANCY_UNPROVEN", reason: "Orca could not prove occupancy for this exact local worktree" };
  const raw = exec(orca, ["worktree", "ps", "--environment", "local", "--limit", "100", "--json"], repoRoot, { timeoutMs: NATIVE_CALL_TIMEOUT_MS });
  let result;
  try {
    const body = JSON.parse(raw.stdout);
    if (raw.status !== 0 || body.ok !== true) return unreadable;
    result = body.result;
  } catch { return unreadable; }
  if (result?.truncated !== false || !Array.isArray(result.worktrees) || !Array.isArray(result.hostScope?.hostIds) || !result.hostScope.hostIds.includes("local")) return unreadable;
  const matches = result.worktrees.filter((row) => row?.hostId === "local" && worktreeKey(row.path) === path);
  if (matches.length !== 1) return unreadable;
  const worktree = matches[0];
  if (worktree.branch !== `refs/heads/${branch}`) return { ok: false, code: "WORKSPACE_BRANCH_MISMATCH", reason: "The native worktree is not on the exact issue branch" };
  const { agents, liveTerminalCount, unverifiableTerminalCount, address } = worktree;
  const count = (value) => Number.isSafeInteger(value) && value >= 0;
  if (!Array.isArray(agents) || !count(liveTerminalCount) || !count(unverifiableTerminalCount) || address?.environment !== "local" || typeof address.worktree !== "string" || !address.worktree.startsWith("identity:")) return unreadable;
  if (agents.length || liveTerminalCount || unverifiableTerminalCount || worktree.terminalVerdict !== "none") {
    return { ok: false, code: "WORKSPACE_OCCUPIED", reason: "Native workspace inventory reports an open agent, live terminal or unverified terminal state", counts: { agents: agents.length, liveTerminalCount, unverifiableTerminalCount } };
  }
  return { ok: true, selector: address.worktree };
}
