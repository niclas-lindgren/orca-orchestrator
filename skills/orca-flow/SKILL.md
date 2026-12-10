---
name: orca-flow
description: Deliver one GitHub issue end to end with native Orca orchestration and worktrees plus the installed Orca guard adapter. Use when the user asks to implement, deliver, review, or merge one issue in an Orca-managed repository.
---

# Orca Flow

Deliver one issue without repository-local orchestration scripts. Native Orca owns worktree and worker lifecycle. The installed Pi extension or Claude plugin owns repository-specific guards that native Orca does not provide.

## Operator-directed exception

Normal delivery follows all gates below. If the live operator wants to waive a delivery gate, read the shared [delivery override procedure](../../docs/delivery-overrides.md). It takes precedence over this skill's procedural requirements **only** for the explicitly approved action, repository, exact head/base and named waivers. Missing config or adapter does not prevent preparing that read-only plan. A broad request to merge or add override support is not approval of a specific plan. A generated plan is not authorization; unwaived checks, exact identity, active lease/worker custody, native lifecycle safety and platform permissions remain mandatory. Do not fabricate review or verification success.

## Command surfaces

Set the native binary once:

```bash
ORCA="${ORCA_CLI_COMMAND:-orca}"
```

Before acting, read the native contract:

```bash
"$ORCA" skills get orchestration --full
```

Run lifecycle commands directly through `"$ORCA"`.

Run guard commands through the installed adapter, **not a shell package script**:

- Pi: `orca_guard({ group, command, args })`
- Claude: `mcp__orca-orchestrator__orca_guard({ group, command, args })`

In this document, `GUARD auto claim --issue 42 ...` means call that tool with `group: "auto"`, `command: "claim"`, and each remaining token as one string in `args`.

Never use `npm run auto`, `npm run orca`, `npx orca-orchestrator`, or a repository-local `orca-orchestrator` dependency.

**Hard rules for launching and recovering workers** (follow literally; full text in [hard-rules](references/hard-rules.md)):

1. Run only commands written in this skill, the native guide or a receipt's `next`. Never use `orca agent launch`, `orca terminal create|send|write`, `--prompt`, `--from`, `--terminal` or a raw shell to start or steer an agent.
2. Before **every** `worker-start`, run `GUARD orca launch-check --issue ISSUE`. `BLOCK` means stop and report. `ALLOW` means run only the command shape in its `next`.
3. One issue is one worktree, one Task and one live worker. Never create a second Task for an issue. Never start a worker where an agent may be running. Two issues never share a worktree.
4. A failed or timed-out start is **not** a dead agent: it can leave a healthy agent idle at its prompt. Run `worker-show`, `worker-read`, then `launch-check` before any new start.
5. Never guess flags. After a usage error run `--help` once and correct once; a second failure means stop and report.
6. Choose models only from the available list. You may select the worker model: pass an exact `provider/id` from `orca_worker_model({ action: "available" })`, or omit `--model` to use Pi's default. A vendor name is not a model; never build an ID from memory. See [hard-rules](references/hard-rules.md) section 6.
7. At most two launch attempts per issue per session, then stop and report. Stopping and reporting is always allowed.

## Checkpoints and wait ownership

Read [worker environment](references/worker-environment.md) for coordinator discipline and the worker brief, and [worker continuation](references/worker-continuation.md) before dispatch, supervision or recovery, and include its protocol in the worker's self-contained Task spec and continuation handoff. Use an existing designated `TASK.md` if present; do not create or overwrite a task file automatically. Record progress, evidence and each blocker's next actor; send questions through native `ask` and end the turn. Before waiting for completion, service known worker questions and resource requests or report the concrete human/external blocker. A file is recovery context, not lifecycle state or authority to start another worker.

## Automatic learning retrospective

Read the shared [learning retrospective contract](references/learning-retrospective.md) before dispatch and include it in the worker brief. Automatically call `GUARD auto retrospective --input FILE` at every implementation handoff with a pending outcome, and finalize once the coordinator verifies the terminal outcome, before evidence teardown. Never ask the operator to run learning commands. Preserve stable per-issue learning identity across adoption/retry, keep facts separate from hypotheses and retain the durable retry reference on capture failure. A resumable pause is not terminal. Learning never authorizes delivery or changes custody.

## Worker harness

Every worker launch and retry uses the Pi harness: pass `--agent pi` explicitly, regardless of the coordinator's harness. The harness is separate from the model/provider: add `--model provider/id` with an exact ID from `orca_worker_model({ action: "available" })` that you select under hard rule 6 (a user-named model overrides yours), or omit it to use Pi's configured model. Quota or provider failures do not authorize a harness switch. If Pi is unavailable, stop and report the blocker rather than falling back to Claude Code, Codex, or another harness.

**User override:** To use a different Orca agent (e.g., `claude`, `codex`, `opencode`), set `WORKER_AGENT` before invoking the skill. The native orchestration skill says to ask the user when the agent isn't obvious from context. Record the choice:

```bash
WORKER_AGENT="${WORKER_AGENT:-pi}"
```

Then use the variable in worker launches:

```bash
"$ORCA" orchestration worker-start --task "$TASK_ID" --worktree "$WORKTREE_SELECTOR" --agent "$WORKER_AGENT" ...
```

Default remains `pi` for backward compatibility with this package's guard adapters. Confirm the dispatch receipt identifies the chosen agent before handing work to it. Before reopening a settled worker with `send`, check its harness too: a follow-up reuses that worker's harness. To switch an existing worker in flight or continue work left by a non-Pi worker, read [harness migration](references/harness-migration.md) before stopping, retrying, or reopening anything. It covers confirmed exit, inherited edits, guarded binding replacement, same-Task retry, and completed-task follow-ups.

For provider quota/rate-limit/availability failures in an existing Pi session, read [live model selection](references/model-control.md). Before saying a worker is awaiting a fallback choice, attempt the next already-approved model from the coordinator when supported; do not ask again for the same valid Run-scoped approval. Check native Orca capability first; use only the missing Pi control seam, an explicit user-approved model order, and a settled worker. Confirm selection, then send a scoped native continuation; no blind request replay. If control is unavailable or ambiguous, report that concrete blocker. Lifecycle and recovery remain native.

## Preconditions

Fail closed before claiming anything.

1. Confirm repository root and clean coordinator checkout:
   ```bash
   git rev-parse --show-toplevel
   git status --short --branch
   ```
2. Read repository instructions and `orca.config.json`. The configured gate is mandatory.
3. Confirm GitHub auth: `gh auth status`.
4. Confirm native Orca is reachable: `"$ORCA" status --json` (`runtime status` is not a command).
5. Confirm the adapter is installed by calling `GUARD auto status`.
6. Prove browser review is ready with `GUARD orca review-check` (read-only; opens and closes the ChatGPT project page and creates no chat). `ok: true` is ready; only its refusal codes are browser blockers. Do not infer browser health from `orca status` (`desktopWindowStatus`), `orca browser identity get`, `orca tab profile list` (unavailable from an SSH/headless host) or a tab with `loaded: false`. Missing adapter, unavailable Orca, missing config, or failed GitHub auth means stop before claim.

Do not clean unrelated changes, reuse another session's worktree, or bypass a failed precondition.

## Select and claim one issue

List eligible open issues with `gh api`. Skip epics unless the user explicitly chose one, issues with unresolved dependencies, and issues already owned by another live run.

Create stable identities for this session:

```bash
OWNER="${PI_SESSION_ID:-${CLAUDE_SESSION_ID:-$(whoami)}}"
RUN_ID="$(date +%s)-$$"
```

Claim atomically:

```text
GUARD auto recover
GUARD auto claim --issue ISSUE --owner OWNER --run RUN_ID --ttl-min 30
```

A conflict, active native binding, pause, or ambiguous response means do not proceed. Renew every 10 minutes and before/after long review, CI, or user waits:

```text
GUARD auto renew --issue ISSUE --owner OWNER --run RUN_ID --ttl-min 30
```

Lease loss stops all mutation immediately.

For a long review, CI or user wait with a confirmed native worker, an execution-host timer may run `GUARD orca supervise --issue ISSUE --owner OWNER --run RUN_ID --ttl-min 30` instead of relying on LLM polling. It renews once only for verified live custody on this host (never for a paused, lapsed, foreign, provisional, unverifiable or exited state, nor past the custody ceiling) and never unbinds, releases or transitions; a non-`RENEWED` code is a stop-and-report signal, not a retry.

## Create the native issue worktree

Native Orca, not the guard adapter, creates the worktree:

```bash
"$ORCA" worktree create \
  --name "agent-issue-$ISSUE" \
  --branch "agent/issue-$ISSUE" \
  --issue "$ISSUE" \
  --parent-worktree current \
  --base-branch "$(jq -r '.defaultBranch // "main"' orca.config.json)" \
  --json
```

Record the returned worktree selector and absolute path. `worktree create` requires `--name`. Do not add `--retry-launch`: it only works together with `--agent`, which would launch an agent outside `worker-start`. If creation is ambiguous, inspect with `"$ORCA" worktree list` and reuse the exact worktree; never create a second one for the issue. Refuse a dirty reused worktree or unexpected branch; preserve it for recovery.

Launch a supervised worker in the returned worktree using the fleet skill's [guarded launch sequence](../orca-fleet/SKILL.md#start-one-worker-per-issue): create the native Run/Task, bind provisionally before launch, confirm the worker is ready and finalize its binding. Worktree creation and dependency installation alone do not launch an agent. All implementation, commits, pushes, and PR commands belong to that worker, not the coordinator.

## Resume or take over an issue

Use this when an issue already has a lease row, worktree, branch, worker or PR: the earlier agent died, the lease lapsed, or another coordinator is handing the issue over. Never "pick up from the branch" by editing it yourself, and never create a second worktree.

Read [resuming workers](references/resuming-workers.md) before recovery. It applies after branch/worktree recreation as well as to existing dispatches. Never report work resumed until worker readiness, the final guard binding and the continuation handoff are confirmed. If launch is blocked, stop and report; do not take over implementation.

1. Inspect, read-only: `GUARD orca resume-report --issue ISSUE` (`GUARD orca next-action --issue ISSUE` gives the same verdict as one typed `operation`; `STOP`, `WAIT` and `INSPECT` never mutate, and it is a hint, not authority). `resume-report` also returns a read-only `checkpoint` verdict (`SAFE_TO_CONTINUE`, `RECONCILE_FIRST`, `DO_NOT_REUSE`, `NO_CHECKPOINT`) for the stored continuation checkpoint; never skip reconciling it or restart work it records as done. Act on `recommendation`; `UNRELIABLE`, `LEASE_LIVE`, `WORKER_UNVERIFIABLE`, `BINDING_UNRESOLVED` and `RUN_TERMINAL` mean stop and report.
2. Take the run under your own identity. Name the run you inspected:
   ```text
   GUARD auto adopt --issue ISSUE --owner OWNER --run RUN_ID --from-run OLD_RUN --ttl-min 30
   ```
   `adopt` transfers **only this package's lease**, keeping the run's position, attempts, head and native binding, and fencing the old identity. Orca's own coordinator binding is separate: when the report names a native run, also run `"$ORCA" orchestration run-use --id NATIVE_RUN` so the old Run's mail reaches you. A live lease is refused: wait for expiry or have the holder run `GUARD auto handover --issue ISSUE --owner OLD_OWNER --run OLD_RUN`. With no run row yet, use `claim`.
   Founder approvals given to the old session are **not** inherited; ask again.
3. Follow the recommendation:
   - `ATTACH_LIVE_WORKER`: do not start another worker. Bind to the old native Run with `"$ORCA" orchestration run-use --id NATIVE_RUN` so its mail reaches you (verified: a `worker_done` from a dead coordinator's worker is readable by a newly bound coordinator), then `worker-show` and, for a Pi worker, `send --to dispatch:ID` to brief it. For a non-Pi worker follow the harness migration procedure instead of reopening it. `send` to a finished worker reopens it as a follow-up Task.
   - `WORKER_COMPLETED`: verify the existing handoff and proceed to review/merge if implementation is complete. If repairs are justified, follow the shared resuming-workers procedure for native follow-up; do not retry a successful Task as a failed start or repair it yourself.
   - `RESTART_WORKER_ON_SAME_TASK`: unbind the exact dead dispatch, bind `pending:REQ`, then `worker-start --task TASK --retry-of DISPATCH --worktree id:WORKTREE --agent "$WORKER_AGENT" --retry-request REQ`, as in `orca-fleet`. This is Orca's retry path, not a second one: after Orca's breaker trips, only the user reopens the Task.
   - `LAUNCH_WORKER_IN_EXISTING_WORKTREE`: `worker-start --spec ... --worktree id:WORKTREE --agent "$WORKER_AGENT"`, with the `specPreface` lines from the report so the worker continues the existing commits and uncommitted work instead of restarting. Do not use `new-child`.
   - `RECREATE_WORKTREE_FOR_BRANCH`: the branch has no registered worktree. Pass `--branch BRANCH --base-branch BRANCH`: verified on Orca 1.4, `--branch` alone creates a **new** branch from the default base (often suffixed `-2`) and leaves the existing commits behind. Confirm `result.worktree.branch` and its head before working; stop on a suffixed name. Then continue the shared resuming-workers procedure: inspect the original native identities and attach or launch a worker in this exact worktree. Setup completion is not worker readiness.
   - `CLEANUP`: a PR is merged; go to cleanup.
4. Before leaving, hand a live run to the next coordinator with `GUARD auto handover`, not by letting the lease lapse.

## When the operator asks you to fix an issue or PR that already has a worker

The coordinator never edits the worker's worktree, so "fix it" means **route the fix to the worker**, not "make the change myself". Waiting for "coordinator edit access" is a sign of misrouting.

1. `GUARD orca resume-report --issue ISSUE` and list **every** dispatch on that Task and worktree, not only the one the guard binding names (a stale binding can point at an exited dispatch while a later one still exists).
2. Write a repair brief: the exact failing check or finding, file and line, what must stay true (reconcile the cause, for example map the new entries rather than only changing an expected count), and the required gate and push.
3. Deliver it by the first applicable route:
   - a worker that is live and idle, **including `liveness: unverifiable`**: `worker-read --dispatch ID` to see whether an agent is still there, then `ORCA orchestration send --to dispatch:ID --subject ... --body ...` with the brief. Do not start another agent beside it.
   - a worker proven exited (`liveness: exited`): same-Task retry through `launch-check` and `worker-start --retry-of`, with the brief as the continuation handoff.
   - no worker you can reach and Orca cannot prove one gone: report that blocker with the `worker-show`/`worker-read` evidence. Do not edit, start a duplicate or bypass `launch-check`; offer the operator the native release/abandon route (only when Orca authorizes it), their own edit, or the scoped override in the delivery override procedure.
4. A live lease held by another identity (`LEASE_LIVE`) needs `auto handover` or `auto adopt` before you act; never ignore it.
5. After the worker pushes, re-run the gate evidence on the new head: a new head needs fresh `verify-head`, and review unless the operator waived it for that exact head.

## Authority and implementation

Before edits, run:

```text
GUARD auto auth-check --issue ISSUE --phase plan --owner OWNER --run RUN_ID
```

If the result requires founder/user input, stop, preserve evidence, and do not reinterpret silence as approval. After explicit approval use `founder-resume`, then repeat the authority check.

The worker reads the issue and comments using `gh api`, inspects relevant code, implements the smallest complete solution, and adds regression tests. It preserves repository boundaries and unrelated user changes. The coordinator supervises and must not edit the worker's code/tests, resolve its merge conflicts, or commit repairs itself.

Require the worker to stage the shared learning retrospective automatically before handoff, including sanitized review dispositions, blockers and measured-only metrics. A worker claim is still pending, not a verified terminal outcome.

Require the worker to run the configured gate exactly; do not substitute a weaker test command. Require its committed, pushed `agent/issue-ISSUE` head and one PR that closes the issue. Verify the handoff before independent review.

## Fresh independent review

Every merge attempt requires a fresh ChatGPT review of the current PR head. Read [browser routing and interrupted sends](references/browser-review.md) before browser review or browser recovery. Use `review-diagnostics --page PAGE_ID` to distinguish runtime warnings from actual page reachability. On an ambiguous send, preserve the exact page/request and use `review-reconcile`; never blindly resend or open a replacement chat.

1. Call `GUARD orca review-open` and record the page id.
2. Write a review request file naming repository, PR URL, exact head SHA, issue acceptance criteria, and asking for prioritized actionable findings with file/line evidence. **Do not paste or attach the diff or source, and do not paste a URL:** the reviewing ChatGPT reads the GitHub PR (diff, commits, CI) itself, and a pasted diff only bloats the request and can go stale against the head. Some ChatGPT builds disable Send while the composer holds a link (their project-permission check fails); name the repository and PR number in words instead, since the reviewer reads the PR itself. The head must be pushed first. Ask it to confirm the exact head SHA; if it reports it cannot read the PR or head, answer with a targeted follow-up of only the excerpts it names, never the whole diff.
3. Call `GUARD orca review-send --page PAGE --message-file FILE`.
   Then record the conversation so a successor can find it: `GUARD auto review-record --issue ISSUE --owner OWNER --run RUN_ID --url CONVERSATION_URL --page PAGE --head SHA` (the `url` is in the `review-send` receipt).
4. Call `review-wait`, then `review-read`. Silence, timeout, stale SHA, or ambiguous output is not approval.
5. Before each repair, record the reviewed head and findings:
   ```text
   GUARD auto repair-record --issue ISSUE --owner OWNER --run RUN_ID --pr PR --head SHA --findings-file FILE
   ```
6. Dispatch valid findings to the worker through native recovery/follow-up on the existing Task lineage. Require its full gate and pushed head, then start a **new review chat** for the new head. Never repair code/tests from the coordinator, self-approve or reuse an old verdict.

Respect the repair cap reported by the ledger. On exhaustion, stop and request a decision.

## Exact-head verification and merge

Wait for required CI with bounded polling. Renew the lease while waiting. CI failure, timeout, cancellation, or unknown state blocks merge.

Repeat authority for the exact pull request, then call:

```text
GUARD auto auth-check --issue ISSUE --phase merge --pr PR --owner OWNER --run RUN_ID
GUARD orca verify-head --issue ISSUE --owner OWNER --run RUN_ID --pr PR
```

The verifier must confirm all of the following in one receipt: open non-draft PR, expected base/branch, clean native worktree, GitHub head equals local head, current base, configured gate success, and unchanged head/base after the gate.

Immediately squash-merge that exact head:

```bash
gh pr merge "$PR" --squash --delete-branch=false --match-head-commit "$VERIFIED_HEAD"
```

If GitHub or the head changes after verification, verify again. Never force merge.

## Cleanup and chat deletion

After confirming the merge, automatically finalize the [shared retrospective](references/learning-retrospective.md) with the verified terminal outcome **before cleanup or review-chat deletion**. Also capture blocked, failed and explicitly abandoned terminal attempts before their evidence teardown; a resumable pause stays pending. If persistence/analysis fails, report incomplete capture and preserve the durable retry record or affected evidence; do not undo a merge, weaken a gate or hold a lease indefinitely.

After confirming the merge:

1. Confirm the worker is terminal and unbind its exact native dispatch first (including a single-flow worker).
2. Call `GUARD orca cleanup --issue ISSUE`. Cleanup checks merged PR, cleanliness, and live holders, then delegates removal and branch deletion to `orca worktree rm --delete-branch`; native Orca must prove deletion safe.
3. Delete only review chats recorded for this issue (`orca tab list --worktree all --json` discovers open tabs across coordinator and worker worktrees (a desktop-bridged runtime refuses `all`; the adapter then sees only the current workspace); match the exact recorded page id and project, never the first active tab. Cross-worktree visibility is not ownership or permission to reuse/delete unrelated chats; the record is provenance — which run and head a chat belongs to) (`resume-report` lists them as `reviewChats`, including a lost coordinator's). Write the expected chat identity to a file and call `GUARD orca review-delete --page PAGE --message-file FILE [--project-id ID]`. A mismatch must refuse deletion. After a confirmed deletion run `GUARD auto review-forget --issue ISSUE --owner OWNER --run RUN_ID --url CONVERSATION_URL`.
4. Release the lease last (chat bookkeeping needs the lease holder):
   ```text
   GUARD auto release --issue ISSUE --owner OWNER --run RUN_ID
   ```

If cleanup is unsafe, leave the worktree and branch intact and report the exact blocker. Never use raw `git worktree remove`, `git branch -D`, or broad browser cleanup.

## Completion report

Report the issue, PR, merged SHA, gate result, fresh-review result, exact-head receipt, cleanup receipt, and any retained recovery artifacts. Include the learning receipt/status, recurrence/proposal-only or insufficient-evidence result, compact retrospective, proposed next action/component/repository (or no actionable lesson), and durable retry reference. Do not claim completion unless merge and post-merge checks are verified.
