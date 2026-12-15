# Resume workers, not just worktrees

Use this procedure for a lost coordinator, a dead worker, or an existing issue branch/PR. Native Orca owns lifecycle; the guard owns leases and bindings. Worktree creation, a shell terminal, dependency installation and lease adoption are **not worker readiness**. Never resume implementation in the coordinator, even when setup or launch fails. Preserve branches, commits and uncommitted changes; do not reset, clean or reinstall dependencies just to resume an agent.

Read [worker continuation](worker-continuation.md) for conditional TASK.md checkpoints and wait ownership. Include its protocol in the native continuation handoff even when the retained Task spec predates it. If a designated checkpoint exists, reconcile it with Git and current native questions/completion evidence; missing or stale files do not block recovery. A session-boundary error does not authorize transplanting transcript ids or bypassing native exit/readiness checks.

## Inspect and take custody

1. Load the execution binary's orchestration guide and `references/recovery-and-cleanup.md`. Read `GUARD orca resume-report --issue ISSUE`, the issue, and repository policy. Preserve the report's `specPreface` and original Run/Task/dispatch identities.
2. Stop for unreadable state, another live lease, unresolved bindings, unproven liveness, pause or a terminal guard decision. `liveness: unverifiable`, silence and a timeout are not exit evidence. Never create a new Task or Run to evade a breaker or unresolved attempt.
3. Adopt the exact old guard run (or claim only if no row exists), renew the lease and pass plan authority. Founder approval is not inherited. Bind the coordinator to the existing native Run with `run-use`; do not create a replacement Run when one already owns the Task.
4. If only the branch remains, recreate its worktree with `--branch BRANCH --base-branch BRANCH`, using native Orca. Confirm the returned branch and head match the preserved branch; stop on a suffix or mismatch. Record its exact selector and path. If native setup includes an expensive install or gate, use the [fenced grant procedure](worker-environment.md#fenced-gate-and-install-grants) before creation and until the operation is proven stopped. This is an intermediate step, never a completed resume.

## Attach or launch in the exact worktree

Follow the [hard rules](hard-rules.md). Run `GUARD orca launch-check --issue ISSUE` before **every** start or retry and obey its verdict. Use the returned native workspace `selector` and `--environment local` for an allowed start; keep the binding to the exact worktree path/ID.

Inspect native `worker-list --run NATIVE_RUN --include-remote` (including later pages when present), `worker-show` and the owning Task. Confirm the worker belongs to the intended Task and worktree. If there was no native Run/Task, create them only once, as part of guarded launch, with a self-contained continuation spec carrying `specPreface`. Use the fleet skill's provisional/final binding sequence for every new dispatch.

- **Live worker:** attach to its existing Run and brief the exact dispatch through `send`. Do not start another agent. For a harness change, use [harness migration](harness-migration.md), not an in-place switch.
- **Stopped/failed worker with proven exit:** keep the same owning Run and unfinished Task. Unbind only the exact old dispatch, bind `pending:START_REQUEST` under the live lease, then `worker-start --environment local --task TASK --run NATIVE_RUN --retry-of OLD_DISPATCH --worktree LAUNCH_SELECTOR --agent "$WORKER_AGENT" --retry-request START_REQUEST --json`. Placement is not inherited. Respect the native breaker and resource-recovery receipts.
- **Successfully completed Task:** leave it completed. If only review/merge remains, do that without launching implementation. If repairs or reconciliation are needed, use the native follow-up mechanism in the same Run; never retry a successful dispatch as a failed start. Follow harness migration for a non-Pi predecessor.
- **No previous worker/Task:** create a continuation Task in the appropriate Run, bind `pending:START_REQUEST`, and launch it in the exact restored worktree. Include the branch, existing head/edits/PR, remaining acceptance criteria, configured gate and worker-only edit ownership in its spec. Do not use `new-child` or silently create a second checkout.
- **Unknown or ambiguous predecessor:** stop and report; do not unbind it or start fresh.

For an existing worktree, `worker-start` launches the agent separately; it does not rerun setup. Do not pass creation flags such as `--setup`, `--name` or `--base-branch`. Use Pi by default, or the user's explicit harness choice, as in the parent skill.

## Confirm the resume before reporting success

Require a confirmed `ready` launch receipt, or reconcile an ambiguous receipt with native `worker-show`. Verify Run, Task, dispatch, harness and exact worktree, then finalize the guard binding with that dispatch. Deliver the continuation handoff through native `send`: existing commits, dirty paths, PR, remaining work, prior check evidence and review findings. Include the current issue lease identity, confirmed dispatch and [fenced grant procedure](worker-environment.md#fenced-gate-and-install-grants) for dependency installs and full gates. Reconcile outstanding grants before resuming expensive work. A same-Task retry retains its original spec; `--spec` is not how to add context to a retry.

Require the worker to inspect `git log` and `git status`, preserve inherited work, and acknowledge the handoff before treating it as resumed work. If it completes before acknowledgment, reconcile its completion evidence instead of reopening it accidentally. End the coordinator turn and await native notifications rather than polling or running the implementation yourself.

For an existing live Pi worker paused by a finalized quota/rate-limit/provider-unavailable failure, first follow [live model selection](model-control.md): attempt the next already-approved model when supported, confirm selection and send native continuation. Do not ask for the same valid approval again. This is not permission to treat a startup timeout as an eligible provider failure.

On `agent_readiness`, setup failure, timeout or any ambiguous start, preserve the provisional binding and inspect `failedStage`, `worker-show` and `worker-read`. Follow native recovery; any permitted replay uses the same request id. Do not infer exit, blindly retry, switch harnesses or take over edits. Report the exact blocker and dispatch identity to the user.

Coordinator responsibilities remain leases, authority, supervision, independent review decisions, CI acceptance, exact-head verification, merge and guarded cleanup. Implementation, merge-conflict resolution, code/test repairs, gates, commits and pushes belong to the worker in its worktree. A worker handoff is evidence, not approval.
