---
name: orca-fleet
description: Deliver one GitHub issue, or several independent issues in parallel, with one native Orca run, one task and child worktree per issue, at most three supervised workers, and serialized guarded review and merge. Use when the user asks to implement, deliver, review or merge an issue in an Orca-managed repository, to resume or fix an issue that already has a worker, or to run a fleet.
---

# Orca Fleet

Coordinate one issue or up to three independent issues. A single issue is simply a wave of one: every step below applies unchanged, and the fleet-only steps (`fleet-preflight`, `fleet-start`, dependency ordering between issues) may be skipped. Native Orca owns the run, task DAG, workers, retries, and child worktrees. The installed Pi extension or Claude MCP plugin supplies repository-specific leases, authority, repair, review, verification, and cleanup guards.

## Operator-directed exception

Normal delivery follows all gates below. If the live operator wants to waive a delivery gate, read the shared [delivery override procedure](../../docs/delivery-overrides.md). It takes precedence over this skill's procedural requirements **only** for the explicitly approved action, repository, exact head/base and named waivers. Missing config or adapter does not prevent preparing that read-only plan. A broad request to merge or add override support is not approval of a specific plan. A generated plan is not authorization; unwaived checks, exact identity, active lease/worker custody, native lifecycle safety and platform permissions remain mandatory. Do not fabricate review or verification success. Exceptions are per action/issue, never a fleet-wide switch.

## Command surfaces

```bash
ORCA="${ORCA_CLI_COMMAND:-orca}"
"$ORCA" skills get orchestration --full
```

Use direct native commands for lifecycle. This delivery path uses checkouts on the coordinator's execution host: pin local native lifecycle commands with `--environment local`, even when an Orca environment is already selected. Use the installed `orca_guard` adapter for guards:

- Pi: `orca_guard({ group, command, args })`
- Claude: `mcp__orca-orchestrator__orca_guard({ group, command, args })`

`GUARD auto claim --issue 42 ...` below is shorthand for one adapter tool call with each remaining token supplied as a string in `args`.

Never use `npm run auto`, `npm run orca`, `npx orca-orchestrator`, repository-local wrapper scripts, raw background shells, ad-hoc PTYs, or detached agents.

**Hard rules for launching and recovering workers** (follow literally; full text in [hard-rules](references/hard-rules.md)):

1. Run only commands written in this skill, the native guide or a receipt's `next`. Never use `orca agent launch`, `orca terminal create|send|write`, `--prompt`, `--from`, `--terminal` or a raw shell to start or steer an agent.
2. Before **every** `worker-start`, run `GUARD orca launch-check --issue ISSUE`. `BLOCK` means stop and report. `ALLOW` means run only the command shape in its `next`, using the exact native workspace `selector` returned by the guard.
3. One issue is one worktree, one Task and one live worker. Never create a second Task for an issue. Never start a worker where an agent may be running. Two issues never share a worktree.
4. A failed or timed-out start is **not** a dead agent: it can leave a healthy agent idle at its prompt. On lost acknowledgement, use native `request-show --environment local --request START_REQUEST` on the same runtime, then follow the native receipt and inspect `worker-show`/`worker-read` if the dispatch is known. An absent request is not proof that nothing happened. Run `launch-check` before any new start.
5. Never guess flags. After a usage error run `--help` once and correct once; a second failure means stop and report.
6. Use the native target-workspace `agent models` catalog for launch-time model selection, or omit `--model` to use the harness default. A vendor name is not a model; never build an ID from memory. See [hard-rules](references/hard-rules.md) section 6.
7. At most two launch attempts per issue per session, then stop and report. Stopping and reporting is always allowed.

## Checkpoints and wait ownership

Read [worker environment](references/worker-environment.md) before planning a wave: it covers host concurrency, serialised gates, merge ordering and the worker brief. Read [worker continuation](references/worker-continuation.md) before dispatch, supervision or recovery, and include its protocol in every worker's self-contained Task spec and continuation handoff, including its instruction to save the durable `GUARD auto checkpoint-write` snapshot at each milestone and before asking or handing off (a failed write never blocks a question or report). Use an existing designated `TASK.md` if present; do not create or overwrite a task file automatically. Record progress, evidence and each blocker's next actor; send questions through native `ask` and end the turn. Before waiting for completion, service known worker questions and resource requests or report the concrete human/external blocker. Do not wait for all workers to finish while one needs your answer or review-slot grant. Resource release still requires confirmation, never timeout. A file is recovery context, not a second scheduler.

## Automatic per-issue learning retrospective

Read the shared [learning retrospective contract](references/learning-retrospective.md) before dispatch and include it in every worker brief. Automatically call `GUARD auto retrospective --input FILE` at every implementation handoff with a pending outcome, and finalize once the coordinator verifies each issue's terminal outcome, before evidence teardown. Never ask the operator to run learning commands. Preserve stable per-issue learning identity across adoption/retry; the fleet Run ID alone is not unique. Keep facts separate from hypotheses, retain the durable retry reference on capture failure, and report learning status per issue. A resumable pause is not terminal. Learning never authorizes delivery or changes custody.

## Mandatory preflight

Before selecting or claiming issues:

0. For an explicit wave, run `GUARD orca fleet-preflight --issues N,M` (read-only; at most three issues). It reports dependencies, in-wave ordering, fresh-start eligibility and a `planId`; re-run with `--expect-plan-id` before claiming to detect a stale view. It is advisory and never authorization: claim, `auth-check`, review and merge gates still apply. To stop new dispatch use `GUARD orca fleet-control --action status`, then `--action pause|resume --expect-revision REV --by NAME`; a stale revision is refused. Pausing stops no worker and deletes nothing, and resuming starts or retries nothing. To claim the previewed wave, run `GUARD orca fleet-start --issues N,M --plan-id PLAN_ID --owner OWNER --run-prefix PREFIX`: it re-runs the preflight, refuses a stale plan, a pause, an unready wave or a constrained host (`orca admission`), and claims every lease all-or-nothing as `PREFIX-<issue>`. It starts no worker: launch each through the normal `launch-check` and native worker-start flow. Stop or hand over a worker only through native Orca and `auto handover`.

1. Confirm clean coordinator checkout and read repository instructions plus `orca.config.json`.
2. Confirm `gh auth status`.
3. Confirm native Orca is reachable with `"$ORCA" status --environment local --json` and read the full orchestration skill.
4. Call `GUARD auto status` to prove the installed adapter can load repository config/state.
5. Prove browser review is ready with `GUARD orca review-check` (read-only: it opens the configured ChatGPT project page, checks the login and composer, closes its probe tab and creates no chat). Ready means `ok: true`. Treat only its refusal (`BROWSER_UNAVAILABLE`, `NOT_LOGGED_IN`, `COMPOSER_MISSING`, `WRONG_PROJECT`, ...) as a browser blocker. Do **not** infer browser health from `orca status` (`desktopWindowStatus`), `orca browser identity get`, `orca tab profile list` (not available from an SSH/headless host) or a tab showing `loaded: false`; none of these means review is unavailable. If `review-check` is unavailable in an older installed adapter, `GUARD orca review-open` is the same proof: record the page id and close the tab.
6. Run `GUARD auto recover`.

Fail closed before claiming anything: missing config, unavailable Orca, missing adapter, browser degradation, GitHub failure, or dirty coordinator state means claim nothing and stop before claim. Do not clean unrelated changes, reuse another session's worktree, or bypass a failed precondition.

## Plan one native run

Fetch open issues and comments with `gh api`. Build a dependency table from explicit issue relationships and overlapping files/domains. Select no more than three issues that are genuinely independent. Keep epics and dependent work out of the initial wave unless the user explicitly directed otherwise.

Create one run:

```bash
"$ORCA" orchestration run-create --environment local --objective "Deliver issues #A, #B, #C with guarded review and exact-head merge" --json
```

For each issue create one durable Task. Express real dependencies with `--deps`; do not encode order in prose alone:

```bash
"$ORCA" orchestration task-create --environment local --run "$NATIVE_RUN" --spec "Implement issue #A completely; stop before coordinator-owned review and merge" --deps '[]' --json
```

Record the run and task ids. The coordinator session remains the sole approver and merger. By default it also runs every review; see [delegated review](references/delegated-review.md) for the opt-in mode where workers run the review/repair rounds and the coordinator only decides.

## Worker harness

Use Pi by default: pass `--agent pi` explicitly, regardless of the coordinator's harness. For launch-time `--model`, use the exact native catalog ID under hard rule 6 (a user-named model overrides yours), or omit the flag to use the harness default. Quota or provider failures do not authorize a harness switch. If Pi is unavailable, stop and report the blocker rather than silently falling back to another harness.

**User override:** To use a different Orca agent (e.g., `claude`, `codex`, `opencode`), set `WORKER_AGENT` before invoking the skill. The native orchestration skill says to ask the user when the agent isn't obvious from context. Record the choice:

```bash
WORKER_AGENT="${WORKER_AGENT:-pi}"
```

Default remains `pi` for backward compatibility with this package's guard adapters. Confirm the dispatch receipt identifies the chosen agent before handing work to it. Before reopening a settled worker with `send`, check its harness too: a follow-up reuses that worker's harness. To switch an existing worker in flight or continue work left by a non-Pi worker, read [harness migration](references/harness-migration.md) before stopping, retrying, or reopening anything. It covers confirmed exit, inherited edits, guarded binding replacement, same-Task retry, and completed-task follow-ups.

For provider quota/rate-limit/availability failures in an existing Pi session, read [live model selection](references/model-control.md). Before saying a worker is awaiting a fallback choice, attempt the next already-approved model from the coordinator when supported; do not ask again for the same valid Run-scoped approval. Check native Orca capability first; use only the missing Pi control seam, an explicit user-approved model order, and a settled worker. Confirm selection, then send a scoped native continuation; no blind request replay. If control is unavailable or ambiguous, report that concrete blocker. Lifecycle and recovery remain native.

## Claim before launch

Create stable coordinator identities:

```bash
OWNER="${PI_SESSION_ID:-${CLAUDE_SESSION_ID:-$(whoami)}}"
RUN_ID="$(date +%s)-$$"
```

For every selected issue:

```text
GUARD auto claim --issue ISSUE --owner OWNER --run RUN_ID --ttl-min 30
GUARD auto auth-check --issue ISSUE --phase plan --owner OWNER --run RUN_ID
```

Any conflict, pause, native binding, or authority decision removes that issue from the wave. Never replace it silently with unrelated work.

Renew every live lease every 10 minutes and before/after long review, CI or user waits, with `GUARD auto renew --issue ISSUE --owner OWNER --run RUN_ID --ttl-min 30`. Lease loss stops all mutation immediately, for that issue.

For a long wait with a confirmed native worker, an execution-host timer may run `GUARD orca supervise --issue ISSUE --owner OWNER --run RUN_ID --ttl-min 30` instead of relying on LLM polling. It renews once only for verified live custody on this host (never for a paused, lapsed, foreign, provisional, unverifiable or exited state, nor past the custody ceiling) and never unbinds, releases or transitions; a non-`RENEWED` code is a stop-and-report signal, not a retry.

If `auth-check` requires founder/user input, stop, preserve evidence and do not reinterpret silence as approval. After explicit approval use `GUARD auto founder-resume`, then repeat the authority check.

## Start one worker per issue

Start at most three workers. Follow the [worker harness policy](#worker-harness) for every launch, retry, and repair follow-up. Close the launch-to-binding race by recording a
provisional durable binding **before** native Orca can start the worker:

1. Create the exact native issue worktree and retain its explicit selector. When native setup includes an expensive install or gate, apply the [fenced grant procedure](references/worker-environment.md#fenced-gate-and-install-grants) before `worktree create` and until the operation is proven stopped:
   ```bash
   "$ORCA" worktree create --environment local --name "agent-issue-$ISSUE" --branch "agent/issue-$ISSUE" \
     --issue "$ISSUE" --parent-worktree current --base-branch "$DEFAULT_BRANCH" --json
   ```
2. Generate a durable `START_REQUEST`, then bind `pending:START_REQUEST`:
   ```text
   GUARD auto bind-native --issue ISSUE --owner OWNER --run RUN_ID --native-run NATIVE_RUN --task TASK_ID --dispatch pending:START_REQUEST --worktree WORKTREE_SELECTOR
   ```
3. Run `GUARD orca launch-check --issue ISSUE --worktree WORKTREE_SELECTOR`. Each issue in the wave must have a **different** worktree; `bind-native` refuses `WORKTREE_IN_USE` if one is reused, and that issue leaves the wave. Only on `verdict: ALLOW`, and after the provisional binding succeeds, start the worker on the explicit worktree:
   Use `LAUNCH_SELECTOR` from the `ALLOW` receipt (the native identity for the already bound path).
   ```bash
   "$ORCA" orchestration worker-start \
     --environment local \
     --task "$TASK_ID" \
     --worktree "$LAUNCH_SELECTOR" \
     --agent pi \
     --retry-request "$START_REQUEST" \
     --json
   ```

**With user override** (if `WORKER_AGENT` is set to a different agent):
   ```bash
   "$ORCA" orchestration worker-start \
     --environment local \
     --task "$TASK_ID" \
     --worktree "$LAUNCH_SELECTOR" \
     --agent "$WORKER_AGENT" \
     --retry-request "$START_REQUEST" \
     --json
   ```
4. Finalize the same binding with the confirmed dispatch receipt:
   ```text
   GUARD auto bind-native --issue ISSUE --owner OWNER --run RUN_ID --native-run NATIVE_RUN --task TASK_ID --dispatch DISPATCH_ID --worktree WORKTREE_SELECTOR
   ```

`--name`, `--repo`, `--base-branch`, `--display-name`, `--comment` and `--setup` are creation flags: Orca rejects them for an existing worktree, so this start passes none of them.

The durable Task spec must carry the [worker continuation protocol](references/worker-continuation.md), including conditional checkpointing and native ask/yield obligations; do not rely only on this coordinator's context. Deliver it through native continuation messaging for existing Tasks whose original spec lacks it.

The worker prompt must require branch `agent/issue-ISSUE`, issue acceptance tests,
the configured gate, commits and push, and a handoff containing head SHA and
evidence. Include the [fenced grant procedure](references/worker-environment.md#fenced-gate-and-install-grants) in every Task spec and continuation for dependency bootstrap and the full gate, including repair runs. Supply the issue, active OWNER and guard RUN_ID, and confirm the exact dispatch binding before the worker takes a grant. Include the [provider-blocker question protocol](references/model-control.md#worker-questions-and-coordinator-notifications): when able to run tools, a worker uses native `ask` to notify the coordinator and ends its turn; it does not choose an unapproved model or forward the decision to the user itself. A worker unable to ask can still be recovered from a native escalation. After confirmed selection, the coordinator uses `reply` for the pending question or `send` for an escalation without a question, never both. With delegated review it must also carry OWNER, the current guard RUN_ID and the fixed review request template, and forbid the worker from claiming, renewing, adopting, releasing or resuming a founder park. A provisional binding blocks takeover even if the coordinator crashes
or the lease expires during launch. On an ambiguous launch, keep the provisional
binding and use `request-show` before replaying. Replay only when the native procedure permits it, with the same `--retry-request` and unchanged command. If launch is confirmed
not to have started, unbind the exact `pending:START_REQUEST` before cleanup.

## Supervision and recovery

Use native Orca state only:

```bash
"$ORCA" orchestration run-show --environment local --id "$NATIVE_RUN" --json
"$ORCA" orchestration worker-show --environment local --dispatch "$DISPATCH_ID" --json
```

Do not infer failure from silence. An unverifiable worker is still potentially active.

- On quota/rate-limit/provider-unavailable escalation, follow [live model selection](references/model-control.md) for each affected worker. Before saying a worker is awaiting a fallback choice, attempt the next already-approved model from the coordinator when supported; do not ask again for the same valid Run-scoped approval. Confirm selection before native continuation. Report missing/exhausted approval or a concrete control blocker separately per worker; an empty inbox does not erase known paused workers.
- If running, wait or send a scoped message through native orchestration.
- If a stop is required, use guarded `worker-stop` and retain its receipt.
- If the attempt is terminal and replacement is justified, start a retry on the **same Task** with `--retry-of "$DISPATCH_ID"` and a durable `--retry-request` id.
- After three failed starts, the native circuit breaker requires explicit user direction before reopening work.
- Use `worker-abandon` or `worker-release` only when the native contract authorizes it; never delete evidence to make a slot appear free.

For a replacement, first prove the old dispatch terminal and unbind it exactly. While the lease is still live, create and bind the new `pending:START_REQUEST` before calling `worker-start --environment local --agent pi --retry-of OLD_DISPATCH --retry-request START_REQUEST` (or `--agent "$WORKER_AGENT"` with user override); finalize the binding with the new receipt. Ambiguity means leave the applicable old or provisional binding intact and stop.

## Resuming after a lost coordinator or worker

Read [resuming workers](references/resuming-workers.md) before recovery, including when only an old branch remains. Worktree creation and dependency installation are not worker readiness. Never report work resumed until worker readiness, the final guard binding and the continuation handoff are confirmed. If launch is blocked, stop and report; do not take over implementation.

A bound dispatch blocks `claim`, `release` and `recover` for everyone but the exact owner and run that bound it, so a new coordinator cannot reach the issue by claiming. Use:

```text
GUARD orca resume-report --issue ISSUE
GUARD auto adopt --issue ISSUE --owner OWNER --run NEW_RUN_ID --from-run OLD_RUN --ttl-min 30
```

Never "pick up from the branch" by editing it yourself, and never create a second worktree. `resume-report` is read-only and returns a `checkpoint` verdict (`SAFE_TO_CONTINUE`, `RECONCILE_FIRST`, `DO_NOT_REUSE`, `NO_CHECKPOINT`); never skip reconciling it or restart work it records as done. Act on `recommendation`; `UNRELIABLE`, `LEASE_LIVE`, `WORKER_UNVERIFIABLE`, `BINDING_UNRESOLVED` and `RUN_TERMINAL` mean stop and report. `GUARD orca next-action --issue ISSUE` gives the same verdict as one typed `operation`; it is a hint, not authority.

`adopt` needs the old lease to be expired or handed over (`GUARD auto handover --issue ISSUE --owner OLD_OWNER --run OLD_RUN` by the old coordinator) and keeps the native binding, which the new coordinator now owns. A live lease is refused. It transfers the issue lease only; bind to the native Run itself with `"$ORCA" orchestration run-use --environment local --id NATIVE_RUN` so the old Run's mail reaches you. With no run row yet, use `claim`. Founder approvals given to the old session are **not** inherited; ask again. Then follow `recommendation`:

- `ATTACH_LIVE_WORKER`: do not start another worker. Run `worker-show` and, for a Pi worker, `send --to dispatch:ID` to brief it. For a non-Pi worker follow the [harness migration](references/harness-migration.md) procedure instead of reopening it. `send` to a finished worker reopens it as a follow-up Task.
- `WORKER_COMPLETED`: verify the existing handoff and proceed to review/merge if implementation is complete. If repairs are justified, follow the shared resuming-workers procedure for native follow-up; do not retry a successful Task as a failed start or repair it yourself.
- `RESTART_WORKER_ON_SAME_TASK`: only for a dispatch `worker-list` shows with `liveness: exited`. Unbind the exact dead dispatch, bind `pending:REQ`, then `worker-start --environment local --task TASK --retry-of DISPATCH --worktree LAUNCH_SELECTOR --agent "$WORKER_AGENT" --retry-request REQ`, sending the report's `specPreface` as a continuation handoff to the confirmed dispatch (a retry retains its original Task spec). After Orca's breaker trips, only the user reopens the Task.
- `LAUNCH_WORKER_IN_EXISTING_WORKTREE`: Use the existing Task if confirmed; otherwise create one Task only after proving none owns this worktree. Include the report's `specPreface` in that Task or the continuation handoff. Use the normal provisional binding, `launch-check`, and local start by Task ID so the worker continues the existing commits and uncommitted work instead of restarting. Do not use `new-child`.
- `RECREATE_WORKTREE_FOR_BRANCH`: the branch has no registered worktree. Pass `--branch BRANCH --base-branch BRANCH`: verified on Orca 1.4, `--branch` alone creates a **new** branch from the default base (often suffixed `-2`) and leaves the existing commits behind. Confirm `result.worktree.branch` and its head before working; stop on a suffixed name. Then continue the shared resuming-workers procedure: inspect the original native identities and attach or launch a worker in this exact worktree. Setup completion is not worker readiness.
- `CLEANUP`: a PR is merged; go to cleanup.

`liveness: unverifiable` is not exited: inspect with `worker-show` and stop. Before leaving, hand a live run to the next coordinator with `GUARD auto handover`, not by letting the lease lapse.

## When the operator asks you to fix an issue or PR that already has a worker

The coordinator never edits the worker's worktree, so "fix it" means **route the fix to the worker**, not "make the change myself". Waiting for "coordinator edit access" is a sign of misrouting.

1. `GUARD orca resume-report --issue ISSUE` and list **every** dispatch on that Task and worktree, not only the one the guard binding names (a stale binding can point at an exited dispatch while a later one still exists).
2. Write a repair brief: the exact failing check or finding, file and line, what must stay true (reconcile the cause, for example map the new entries rather than only changing an expected count), and the required grant-protected gate and push. Include the current lease identity and [fenced grant procedure](references/worker-environment.md#fenced-gate-and-install-grants) even if the original Task lacked it.
3. Deliver it by the first applicable route:
   - a worker that native `worker-show` proves is `liveness: live` and idle: send the brief with `"$ORCA" orchestration send --environment local --to dispatch:ID --subject ... --body ...`. Do not start another agent beside it. `worker-read` may provide context, but retained output does not prove liveness; on `unverifiable`, inspect and report without sending or relaunching.
   - a worker proven exited (`liveness: exited`): same-Task retry through `launch-check` and `worker-start --retry-of`, with the brief as the continuation handoff.
   - no worker you can reach and Orca cannot prove one gone: report that blocker with the `worker-show`/`worker-read` evidence. Do not edit, start a duplicate or bypass `launch-check`; offer the operator the native release/abandon route (only when Orca authorizes it), their own edit, or the scoped override in the delivery override procedure.
4. A live lease held by another identity (`LEASE_LIVE`) needs `auto handover` or `auto adopt` before you act; never ignore it.
5. After the worker pushes, re-run the gate evidence on the new head: a new head needs fresh `verify-head`, and review unless the operator waived it for that exact head.

## Worker handoff gate

A worker completion is a claim, not approval. Before accepting it, verify:

- task and dispatch identities match the binding;
- issue branch and child lineage are correct;
- worktree is clean;
- head SHA is pushed to GitHub;
- configured gate passed;
- scope matches the issue and no protected-domain decision was guessed;
- lease is still owned by this coordinator.

Require a pending shared learning retrospective receipt and durable reference in each worker handoff; a completion claim is not a verified terminal outcome. Reject incomplete handoffs and continue on the same Task.

## Serialized review, repair, and merge

This section is the default. If the coordinator chose [delegated review](references/delegated-review.md) before launching workers, steps 3 to 6 are run by the worker on its own head and the coordinator instead follows that reference's acceptance procedure; steps 1, 2, 7, 8 and 9 stay with the coordinator. Before the round-0 probe or each review round, the coordinator completes the handoff checks and steps 1 and 2, then explicitly authorizes review for the exact issue, PR, dispatch and head; a browser-slot grant is not review authorization. A verdict is accepted only from the recorded review chat on the exact head, never from the worker's report alone.

Read [browser routing and interrupted sends](references/browser-review.md) before browser review or browser recovery. `review-diagnostics --page PAGE_ID` checks the actual pinned page without assuming its owning worktree hosts the browser. An ambiguous send requires `review-reconcile` with the same page/request, not another Send or a replacement chat. A disconnected hosting desktop does not release the review slot.

### Non-blocking coordinator in fleet mode

In fleet mode the coordinator **must not block** on review. The coordinator:

1. Sends the review request, records the chat with `GUARD auto review-record`, and **ends its turn**. It does not loop on `review-wait`.
2. Records who will initiate the next check before yielding. A native worker wake (such as `ask`, `reply` or `worker_done`) is an opportunity to run one non-blocking `review-read`, not evidence that the browser review finished. If no further worker wake is expected, tell the operator to resume this coordinator for the next check; an explicitly configured notification can also prompt that check. The `supervise` timer renews a lease only and cannot wake the coordinator or detect a browser reply.
3. Treats `REPLY_TIMEOUT` from `review-wait`/`review-read` as **"check again later"**, not "retry now". A timeout is normal; the coordinator records the outcome and yields.

**Lease and binding handling**:

- If `LEASE_LOST` occurs when recording a review (`review-record` or `repair-record`), the lease has expired. The coordinator must **adopt with a new run ID** (`GUARD auto adopt --issue ISSUE --owner OWNER --run NEW_RUN_ID --from-run OLD_RUN --ttl-min 30`) before continuing. The old run's durable records are retained; the new run inherits the lease only.
- If a native follow-up cannot be bound with `auto bind-native`, stop and reconcile the exact follow-up and existing binding. Never retry the completed predecessor or create a second worker to work around a binding failure. Same-Task retry applies only to a failed or stopped, provably exited attempt under the native recovery procedure.

**Dirty worktrees**: Formatter drift must not block `repair-record` with `DIRTY_WORKTREE`. The **worker brief must require a clean, committed tree before handoff**. The coordinator rejects any handoff where `git status --short` is not empty or the working tree has uncommitted changes; the worker must stage, commit, and push before signalling completion.

Parallelism ends at review. Process one issue at a time through the full guarded pipeline:

1. Ensure its PR is open, non-draft, and current.
2. Renew the lease and repeat plan authority. Immediately before merge run `GUARD auto auth-check --issue ISSUE --phase merge --pr PR --owner OWNER --run RUN_ID`.
3. Open a fresh ChatGPT review chat with `GUARD orca review-open`, then `GUARD orca review-send --page PAGE --message-file FILE` with a pointer-only request (repository, PR **number**, exact head SHA and file paths; never the diff, source or a URL; see the request template in [delegated review](references/delegated-review.md)). Record the chat: `GUARD auto review-record --issue ISSUE --owner OWNER --run RUN_ID --url CONVERSATION_URL --page PAGE --head SHA`.
4. Read the verdict using the non-blocking `review-read` procedure above. `review-wait` is not a fleet wake mechanism. Silence, timeout, stale SHA, or ambiguous output is not approval.
5. Before each repair call `GUARD auto repair-record --issue ... --pr ... --head ... --findings-file ...`.
6. Dispatch code/test repairs and merge-conflict resolution to the worker through native recovery/follow-up on the existing Task lineage. Require the worker to run the full configured gate and push, then start a **new review chat** for the **new head**; an old verdict never carries over. Never edit or commit the worker's implementation from the coordinator.
7. Wait for required CI with bounded polling.
8. Repeat merge authority and call `GUARD orca verify-head --issue ISSUE --owner OWNER --run RUN_ID --pr PR` under `gate:full` using the [fenced grant procedure](references/worker-environment.md#fenced-gate-and-install-grants). Acquire and check before calling; check again and confirm release after exit. Do not advance if the grant was refused or lost, release is unresolved, or `verify-head` did not pass. After a wait, re-establish current authority and revision evidence before proceeding.
9. Immediately squash-merge with `gh pr merge "$PR" --squash --delete-branch=false --match-head-commit "$VERIFIED_HEAD"`. If GitHub or the head changes after verification, verify again; never force merge.

Never review or merge two fleet issues concurrently. A failed issue does not authorize weakening safeguards for the others.

If the repair cap is exhausted or founder authority is rejected, stage the shared retrospective while evidence is accessible, keeping a resumable park pending. Finalize only a verified terminal attempt before evidence teardown. If a worker is bound, stop or abandon the exact native dispatch using its receipt, unbind that exact dispatch, release the parked lease, and preserve the worktree for recovery. Never leave a terminal parked row with an active native binding.

## Completion, unbinding, and cleanup

After merge is verified, automatically finalize the [shared retrospective](references/learning-retrospective.md) **for that issue** before cleanup or review-chat deletion. Also capture blocked, failed and explicitly abandoned terminal attempts before their evidence teardown; a resumable pause stays pending. On storage/analysis failure report incomplete capture and retain the durable retry record or affected evidence; never undo a merge, weaken delivery gates or hold a lease indefinitely.

After merge is verified and the worker is terminal:

```text
GUARD auto unbind-native --issue ISSUE --owner OWNER --run RUN_ID --dispatch DISPATCH_ID
GUARD orca cleanup --issue ISSUE
GUARD auto release --issue ISSUE --owner OWNER --run RUN_ID
```

Cleanup delegates worktree/branch removal to `orca worktree rm --delete-branch`; native Orca must prove the branch safe. If cleanup is unsafe, leave the worktree and branch intact and report the exact blocker. Never use raw `git worktree remove`, `git branch -D`, or broad browser cleanup. Dirty worktrees, live holders, mismatched dispatches, or unproven merges are retained for recovery.

Delete only the review chats recorded for this issue (`resume-report` lists them as `reviewChats`, including a lost coordinator's), matching the exact recorded page id and project, never the first active tab. Write the expected chat identity to a file and call `GUARD orca review-delete --page PAGE --message-file FILE [--project-id ID]`; a mismatch must refuse deletion. After a confirmed deletion run `GUARD auto review-forget --issue ISSUE --owner OWNER --run RUN_ID --url CONVERSATION_URL`. `orca tab list --worktree all --json` discovers open tabs across coordinator and worker worktrees (a desktop-bridged runtime refuses `all`; the adapter then sees only the current workspace). Cross-worktree visibility is not ownership or permission to reuse or delete unrelated chats; the record is provenance of which run and head a chat belongs to. Do not bulk-delete browser state.

Finish the native run only after every Task is terminal or explicitly abandoned with evidence. Report per issue: task, dispatch, PR, merged SHA or blocker, gate, review, exact-head, unbind, and cleanup receipts. Include each learning receipt/status, recurrence/proposal-only or insufficient-evidence result, compact retrospective, proposed next action/component/repository (or no actionable lesson), and durable retry reference. Never replace per-issue records with one fleet aggregate.
