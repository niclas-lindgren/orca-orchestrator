// Read-only native view of one worktree from `orca worktree ps --json`: Orca's own summary of the
// workspace (board status, linked PR, live/unverifiable terminal counts and open agents). It is extra
// evidence beside the guard's own reads; it proves nothing about exit and replaces none of them. Prompts,
// tool input and message text are deliberately not copied.
const MAX_AGENTS = 10;

/** True only for the documented `worktree ps` shape; a valid but empty list is not "malformed". */
export const isWorktreeRows = (rows) => Array.isArray(rows);

export function nativeWorkspaceView(rows, worktreePath) {
  const row = (Array.isArray(rows) ? rows : []).find((w) => w?.path === worktreePath);
  if (!row) return null;
  return {
    workspaceStatus: row.workspaceStatus ?? null,
    activity: row.status ?? null,
    linkedPr: row.linkedPR ?? row.linkedItems?.find?.((i) => i?.type === "pr")?.number ?? null,
    liveTerminalCount: row.liveTerminalCount ?? null,
    unverifiableTerminalCount: row.unverifiableTerminalCount ?? null,
    agents: (Array.isArray(row.agents) ? row.agents : []).slice(0, MAX_AGENTS).map((a) => ({
      agentType: a.agentType ?? null, state: a.state ?? null, orcaSessionId: a.orcaSessionId ?? null, hasLivePty: a.hasLivePty ?? null, updatedAt: a.updatedAt ?? null,
    })),
  };
}
