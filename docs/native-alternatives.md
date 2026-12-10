# Native Orca alternatives considered

Per the native-first rule in `AGENTS.md`: before adding, changing or removing functionality here, check
whether Orca already provides it. This page records the last audit so it is not repeated from scratch.
Audited 2026-12-10 against Orca app 1.4.302 (CLI help, `orca skills get orchestration`, upstream docs and
source at `github.com/stablyai/orca`). Re-check on every Orca upgrade; delete a guard here when native
Orca covers the safeguard it provides.

## Features checked and kept

| Area | Native counterpart | Why we keep ours |
|---|---|---|
| `cleanup` live-session refusal (`LIVE_SESSION`) | `orca worktree rm` | **Verified:** without `--force`, native removal *stops* running Orca terminals in the worktree instead of refusing (a `sleep` terminal was killed). Our `/proc` cwd scan refuses first and also sees non-Orca processes. |
| `cleanup` dirty-tree refusal (`DIRTY_WORKTREE`) | `orca worktree rm` | **Verified:** native also refuses tracked and untracked changes (generic `runtime_error` carrying the `git status` lines). Redundant for safety; kept for a stable error code and so nothing is stopped before the refusal. Candidate to drop if its code is no longer needed. |
| `cleanup` merged-PR requirement (`NOT_MERGED`) | `orca worktree rm --delete-branch` | **Verified:** native happily removes an unmerged worktree and preserves the branch (`branchDeleteOutcome: preserved`); it did delete a squash-merged branch. So native protects the *branch*, not the policy "only clean up delivered work". |
| `resolveIssueWorktree` (git-based) | `orca worktree show --worktree branch:<b>` | **Verified:** `branch:` is ambiguous across registered repos (`selector_ambiguous`) and covers only Orca-registered worktrees. Ours is scoped to one repository. |
| `admission` (memory/load/PSI for workers, gates, installs) | terminal-daemon spawn admission (token buckets, host pressure `ok/elevated/critical`) | Native admission paces automatic restores, resumes and automation spawns only; interactive launches are never throttled, gates/installs are not PTY spawns, and pressure is not exposed by the CLI. Re-check if Orca exposes it. |
| `checkpoint-*` | `orchestration task-update --note` | Native is a passive note (500 characters, active dispatch). Ours is structured, bounded to 16 KB and fenced by lease, dispatch and head/dirty state. |
| `supervise`, `supervise-unit`, `tick` | `orca automations` (cron, `--precheck`) | Every automation run launches an agent; there is no deterministic no-LLM wake. The lease being renewed is ours. |
| `fleet-control` pause/resume | native automatic-work pause | Native pause covers automatic restores, not our new-dispatch gate. |
| `learn` usage/cost | status-bar usage tracking | Native tracks provider quota/rate limits, with no per-issue attributable token/cost record and no CLI. |
| `verify-head`, `merge`, PR/issue reads | `orca worktree set --pr`, `linkedPR` | Native only links a PR. Head SHA, review and merge are `gh`. |
| Review browser flow | `orca tab`, `eval`, `fill`, `click` | Already built on the native primitives; only chat identity/exact-head logic is ours. |

## Native capabilities not (or barely) used

Ranked by expected benefit. None is adopted yet; each needs its own change.

1. **Feature detection from `orca status --json` capabilities.** Nothing here reads them. They would have
   turned the stale-server outage (missing `browser.desktopBridge.v1`) into a one-line diagnosis.
   `review-diagnostics` could report missing browser capabilities and point at `docs/troubleshooting.md`.
2. **`orca worktree set --workspace-status` / `--pr` / `--comment`.** Orca's board statuses
   (`todo`, `in-progress`, `in-review`, `completed`) and PR link would show flow stage in the UI with no new
   state. We pass `--issue` at creation but never `--pr` or a status. `--pr` also gives `linkedPR` natively.
3. **`orca worktree ps --json [--agent-wait]`.** One-call fleet snapshot (project, PR/issue, open agents with
   last ask/answer) that coordinators and `resume-report` could read instead of several list calls.
4. **Browser identity and tab profiles** (`orca browser identity set --mode clean|native`,
   `orca tab profile create --scope isolated`). A dedicated review profile could isolate the ChatGPT session;
   identity matters for bot challenges, and a paired desktop's identity applies to pages it renders.
5. **`orca reference add <PR url> --worktree …`.** Attaches review/issue links to the workspace natively.
6. **Decision gates** (`orchestration gate-create|gate-list|gate-resolve`). A native, blocking human
   decision on a Task. Could carry founder-approval questions to the UI, but the resolver is not bound to an
   exact identity here, so authority and exact-head binding must stay ours; evaluate as transport only.
7. **`worker-start --keep-open` / `worker-keep-open`, auto-release.** Relevant to repair loops that reuse a
   worker; not mentioned in the skills.
8. **`orca workspace cleanup preview|run|report`.** Operator-set age/idle rules in Orca settings. Complements
   (does not replace) per-issue `cleanup`; worth recommending to operators for stale worktrees.
9. **`orca search` (session full text), `orca diagnostics memory`.** Resume context and a measured memory
   snapshot to accompany an `admission` refusal.
10. **Plugins.** Already evaluated in `docs/native-plugin-architecture.md`.
