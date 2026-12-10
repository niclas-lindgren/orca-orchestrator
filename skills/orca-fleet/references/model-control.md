# Live Pi model selection

Use this branch for a finalized provider quota, rate-limit or availability failure in an **existing Pi worker**. For a harness change or a stopped/released worker, use [harness migration](harness-migration.md) and native Orca recovery instead.

Follow [worker continuation](worker-continuation.md) for checkpoints and wait ownership. If an existing designated TASK.md can be updated, checkpoint progress before planned continuation, but do not require tools from a provider-blocked worker. A missing session boundary is a restore failure to report and reconcile through native recovery, not permission for this model-only seam to start a fresh worker or reuse another session's boundary ids.

## Ownership

Load the current native Orca guide and inspect its command discovery first. If native Orca provides dispatch-addressed live Pi model control, use it. The installed `orca_worker_model` adapter fills only the missing Pi TUI selection seam; it is not a second orchestrator. Native Orca remains authoritative for Run/coordinator generation, Task, dispatch, terminal incarnation, worktree, custody and liveness. Follow its existing skills for lifecycle, messaging, escalation, retries and circuit breakers.

The adapter is local Unix-only, for terminal coordinators and supervised terminal Pi workers with provable live native assignment and the updated package already loaded in that Pi process. It never starts/stops/retries workers, changes harness, aborts requests, injects prompts or calls an inference provider. Remote, stale, released, non-Pi or unverifiable targets fail closed. Do not steer worker terminals to install/reload it. An older running worker without the endpoint is unsupported until its owner safely updates/reloads it at a settled boundary.

## Policy

The coordinator owns selection. Model-order approval does not override repository privacy/provider agreements, protected-domain approval or delivery leases. The user approves an ordered list of **exact provider/model IDs**, including the worker's current model. There is no default provider order; without a user-approved order the coordinator chooses the next exact ID from the available list under [hard rule 6](hard-rules.md). A vendor name ("openai") is **not** a model: never expand it into an ID from memory, because a remembered ID may not exist or may be rejected for this account (`model_not_in_accessible_catalog`). List the exact IDs this Pi can use with `orca_worker_model({ action: "available", provider: "PROVIDER" })` and ask the user to choose; the policy tool rejects any ID that is not in that list. A provider rejecting a model is not a rate limit and never triggers another guessed model. On the first switch the tool prompts for the list and confirmation; absent UI, cancellation or refusal means stop and ask the user. Authentication/catalogue presence does not prove provider availability.

Approval is stored in Pi's existing session history for the native Run/coordinator generation, not in a new policy database or Pi global defaults. To change it, the user runs:

```text
/orca-model-policy ctx_DISPATCH provider/model,other-provider/model
```

A switch advances exactly one position. It never skips, wraps or automatically replays a failed turn. A failed test, tool result, code defect, review rejection, authentication error or context overflow is not a fallback trigger. Exhausted order means ask the user; use native Orca messaging/escalation, not a new retry engine.

## Worker questions and coordinator notifications

Include this obligation in worker task specs: when able to execute tools, report a provider blocker to the coordinator, not directly to the user. Use native `ask` with optional choices; `--options` is a flag on `ask`, not a separate command:

```bash
"$ORCA" orchestration ask \
  --question "Provider is rate-limited. Apply the approved fallback policy if eligible, or report the blocker." \
  --options "apply-approved-fallback,report-blocker" \
  --json
```

An active worker ends its turn after `ask`; Orca delivers the question and later wakes it with the answer. Do not use `--wait`, repeated questions or a polling loop for this workflow. The options are suggestions, not model approval or permission to override policy. The coordinator validates the actual provider failure and native assignment independently; a question alone does not authorize a switch.

A fully rate-limited worker may be unable to execute `ask`. Handle native provider-failure escalations directly instead of requiring it to ask first. Do not add `gate-create`/`gate-resolve` for routine approved fallback: these block a Task and are not model-control operations. `ask`/`reply` communicates the decision; it does not itself select a model.

## Coordinator response to a rate-limit escalation

On a worker fallback question, native worker escalation or provider-failure notification, **attempt the already-approved fallback before asking the user to choose again**. An empty orchestration inbox is not a reason to leave known rate-limited workers paused. Do not poll: handle each known blocked dispatch as part of the current notification, then end the turn.

1. Check native capability and assignment, the live delivery lease/authority, and the approved policy for this Run/coordinator generation. If the user approved an exact ordered list in advance, record it through `/orca-model-policy` while the worker is available, before a failure. The adapter reuses that saved approval; do not request confirmation for every switch. Approval from a different Run/coordinator generation is not inherited. General permission to use fallbacks without exact IDs is not a model order: ask for the missing order rather than inventing providers.
2. For each affected worker independently, use native dispatch-addressed model control if supported, otherwise `orca_worker_model` below. Inspect status and wait for settled state; a worker's prose claim or a 429 in tool/test output does not establish an eligible assistant provider error. Native `liveness: live` and Pi `idle: true` can coexist after a finalized provider error; that is the intended live-switch case. A stopped/released or unverifiable assignment uses native recovery, not this seam.
3. If status confirms an eligible finalized failure and a next approved model exists, switch exactly one position using the saved policy, without asking the user to approve that same choice again. Reconcile an ambiguous acknowledgment using `result` and status; do not send continuation or attempt another target while selection is unknown.
4. After `receipt.outcome: "selected"`, revalidate lease, authority, native assignment and current model. Choose exactly one continuation route:
   - **Pending `ask`:** `orchestration reply --id QUESTION_MESSAGE_ID --body "Selected NEXT_PROVIDER/MODEL under the approved policy. Continue the existing task from your current worktree/history; preserve existing work and report any remaining provider failure." --json`. Match the question to the exact worker, Run and dispatch before replying. Do not also send a continuation.
   - **Escalation without a pending question:** `orchestration send --to dispatch:DISPATCH --subject "Continue after approved model fallback" --body "Selected NEXT_PROVIDER/MODEL under the approved policy. Continue the existing task from your current worktree/history; preserve existing work and report any remaining provider failure." --json`. Do not additionally reply to an unrelated or answered question.
   These are explicit coordinator messages after acknowledged selection, not automatic request/tool replay by the adapter. Require an acknowledged reply/send before claiming continuation; on an ambiguous messaging result, reconcile with native message/request state rather than sending a duplicate through the other route. Preserve the same Pi session, Task, dispatch, branch and worktree. End the turn and await native notifications; a selected model is not proof that inference succeeded.
5. Report the action for each worker (old model → selected model, dispatch and continuation sent), or its concrete blocker. Ask the user only for missing/revoked/out-of-scope approval, an exhausted order or a decision that cannot be safely made with existing authority. For unsupported/unavailable control, busy workers, failed authentication or unresolved receipts, report the specific capability/safety blocker; do not mislabel it as awaiting a model choice. Answer a pending question with that blocker and an instruction to remain paused, not a claim that selection or continuation succeeded. Never install an endpoint into a live worker, inject terminal slash commands, change harnesses, restart workers or bypass a native breaker to make fallback work.

For example, with valid prior approval and working control, replace “Both workers remain paused on rate limits, awaiting your choice of fallback provider/model” with “Switched dispatch A from provider/model-1 to provider/model-2 and dispatch B from provider/model-1 to provider/model-2 using the approved order; continuation sent to both.” Say this only after both selections and sends are acknowledged. If only one succeeds, report the other worker's actual blocker separately.

## Inspect, select, reconcile

1. Bind the intended Run through native `run-use` if necessary. The tool verifies the caller is its current coordinator; receiving Pi independently verifies native assignment and its own pane/worktree.
2. Inspect without inference:
   ```text
   orca_worker_model({ action: "status", dispatch: "ctx_DISPATCH" })
   ```
   Record returned `identity`, `sessionId`, `model`, `idle` and `lastFailure`. An unavailable endpoint is not permission to restart, inject a slash command or adopt another worker.
3. Wait for Pi to settle, including automatic retries/compaction and queued messages. Busy means stop and wait for native notification. This version has no abort-and-switch mode.
4. After an eligible finalized assistant provider error, select the next approved model with a unique request ID:
   ```text
   orca_worker_model({
     action: "switch", dispatch: "ctx_DISPATCH", sessionId: "PI_SESSION_FROM_STATUS",
     requestId: "UNIQUE_REQUEST_ID", expectedModel: "provider/current-model",
     target: "other-provider/next-model", reason: "rate-limit"
   })
   ```
   `reason` must match the current model's observed `quota`, `rate-limit` or `provider-unavailable` error. The receiver checks session, expected old model, policy order and native identity, persists intent, calls Pi's public `setModel`, then verifies readback/native custody before acknowledging.
5. Only `receipt.outcome: "selected"` acknowledges selection. It preserves the Pi session/history and native Task/dispatch/worktree; it does **not** prove successful inference. Check effective thinking level, context/capability compatibility and ordinary repository authority before continuing work through native orchestration messaging.
6. A disconnect, timeout, `pending` or `unknown` result is ambiguous. Query, don't repeat:
   ```text
   orca_worker_model({ action: "result", dispatch: "ctx_DISPATCH", sessionId: "PI_SESSION_FROM_STATUS", requestId: "SAME_REQUEST_ID" })
   ```
   Inspect current status as well. Persisted intent prevents blind setter replay, including after reload; an unknown/pending receipt requires reconciliation and a coordinator/user decision. Never manufacture a new Task/Run/request just to bypass that uncertainty or a native breaker.

## Security and limits

The model-only endpoint is a private owner-checked 0700 directory/0600 Unix socket; no TCP, generic commands or credential reads. Local OS-user custody is the same trust scope as access to the local Orca CLI: this does not sandbox mutually untrusted processes running as that user. Do not install the researched unrestricted RPC extension alongside it as a purported guarded control path.

Pi's setter and Orca's assignment store are not one distributed transaction. Receiver checks bracket the setter; revocation/session replacement or setter errors after attempted mutation are reported as unknown, not safely retryable failure. The adapter provides neither remote control nor automatic continuation. The coordinator performs the explicit post-selection native continuation described above. See [research and validation](../../../docs/research/live-model-control.md) for source findings and test scope.
