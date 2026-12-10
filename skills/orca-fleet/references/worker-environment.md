# Worker environment and coordinator discipline

Generic lessons for coordinators and workers. Repository-specific commands (install, generate, gate wrapper, quality caps) belong in that repository's own docs and in `orca.config.json` `workerInstructions`; point to them from the Task spec instead of restating them here.

## Coordinator

1. **Never replace a worker because tooling is broken.** If a delegate, reviewer or `worker-start` path fails, stop and report (see [hard rules](hard-rules.md)). Doing the implementation yourself bypasses the Task, binding, lease and review gates and makes the result unauditable. Do not edit a worker's implementation.
2. **Everything runs as a bound worker.** Interactive agent terminals that were started by hand have no dispatch: `worker-show` cannot see them and a native `send` cannot reach them. Adopt them into a Task, or retire them. If the user explicitly directs you to message such a session, state that this is outside the native flow and keep it to scoped instructions (rebase, verify, push) — never to approvals or merges.
3. **Cap concurrency to what the host can hold.** Ask `GUARD orca admission --kind worker|gate|install [--issue N]` (read-only, measured memory/load/swap/cgroup, plus held `gate:*`/`install:*` grants): `ADMIT` (exit 0), `QUEUE` (exit 3, with reasons and wait time; try later) or `REFUSE`. If `QUEUE` persists while nothing of yours is running, report the exact `reasons` and measured values to the operator, who may tune `admission` in `orca.config.json`; never bypass or reinterpret it yourself. It is an extra reason to wait, never authority, and never kills or throttles a worker; gates and installs still serialize through `resource-acquire`. Each worker may run a full gate; several gates plus installs exhaust a small host (observed: 7 GB RAM, ~16 minute gate, OOM kills and half-written `node_modules`). Start with two workers if memory is tight, and serialise gates behind a lock (below).
4. **Sequence merges by blast radius.** Merge the PR that reformats or restructures shared files first; every other worker rebases onto main and re-runs the gate before it is verified. Verify the exact head after the rebase, not before.
5. **Treat environment findings as blockers, not product results.** A stale test stack, missing browser or unreachable database means the evidence cannot be rechecked. Say so, and diagnose from code and canonical data rather than a stale fixture.
6. **Account for every handoff.** After a worker reports done, check the worktree is clean, the head is pushed and the gate ran on that head. An uncommitted diff beside a pushed commit means unfinished work, not done work.

## Worker brief (include in every Task spec)

- Prepare the worktree with the repository bootstrap before the first gate: pinned runtime on `PATH`, dependencies fully installed, generated clients present, lockfile drift reverted.
- Run the full gate once, on the final rebased head, through the repository's lock wrapper if one exists. Do not run several gates or installs in parallel.
- Rebase onto the default branch before the final gate and say whether the rebase had conflicts.
- Commit hooks and quality gates measure against the base commit: extend helpers rather than growing already-oversized functions.
- Report head SHA, gate result, and any environment blocker separately from product findings.

## Recommended repository hooks

A repository should provide: a worktree bootstrap script, a lock wrapper around the gate (`flock`), and a short worktree doc linked from its agent router and from `workerInstructions`. The Campsty equivalents are `scripts/bootstrap-worktree.sh`, `scripts/verify-locked.sh` and `docs/agents/worktrees.md`.
