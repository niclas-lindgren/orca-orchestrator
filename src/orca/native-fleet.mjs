// Read-only native view of one worktree from `orca worktree ps --json`: Orca's own summary of the
// workspace (board status, linked PR, live/unverifiable terminal counts and open agents). It is extra
// evidence beside the guard's own reads; it proves nothing about exit and replaces none of them. Prompts,
// tool input and message text are deliberately not copied.
const MAX_AGENTS = 10;

/** True only for the documented `worktree ps` shape; a valid but empty list is not "malformed". */
export const isWorktreeRows = (rows) => Array.isArray(rows);

export function nativeWorkspaceView(rows, worktreePath) {
  const row = (Array.isArray(rows) ? rows : []).find((w) => w && typeof w === "object" && w.path === worktreePath);
  if (!row) return null;
  // Informational data: a field of the wrong type becomes null, never an exception and never a decision input.
  const str = (v) => (typeof v === "string" ? v : null);
  const int = (v) => (Number.isSafeInteger(v) ? v : null);
  const linked = Array.isArray(row.linkedItems) ? row.linkedItems.find((i) => i?.type === "pr")?.number : undefined;
  return {
    workspaceStatus: str(row.workspaceStatus),
    activity: str(row.status),
    linkedPr: int(row.linkedPR) ?? int(linked),
    liveTerminalCount: int(row.liveTerminalCount),
    unverifiableTerminalCount: int(row.unverifiableTerminalCount),
    agents: (Array.isArray(row.agents) ? row.agents : []).filter((a) => a && typeof a === "object").slice(0, MAX_AGENTS).map((a) => ({
      agentType: str(a.agentType), state: str(a.state), orcaSessionId: str(a.orcaSessionId), hasLivePty: typeof a.hasLivePty === "boolean" ? a.hasLivePty : null, updatedAt: int(a.updatedAt),
    })),
  };
}
