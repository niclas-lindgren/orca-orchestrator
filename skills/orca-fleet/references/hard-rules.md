# Hard rules for launching and recovering workers

Follow these literally. They exist because a coordinator that improvises around a failed start can put several agents into one worktree, where they overwrite each other, and can launch models the account cannot use. **Stopping and reporting is always allowed and is never wrong.** When unsure, stop.

## 1. Only run written commands

Run only commands written in your skill, in the native orchestration guide, or in a guard receipt's `next`. If a command is not written down, do not run it. Never use any of these to start or steer an agent: `orca agent launch`, `orca terminal create|send|write`, `worker-start --prompt`, `worker-start --from`, `worker-start --terminal`, a raw shell, `tmux`, or a background process. `worker-start --spec` is for a Task's very first start only.

## 2. Ask the guard before every launch

Before every `worker-start`:

```text
GUARD orca launch-check --issue ISSUE
```

- `verdict: BLOCK` — do not start anything. Report `code` and `reason` to the user. Do not look for another way to launch.
- `verdict: ALLOW` — run only the command shape in its `next`. Nothing else.

`launch-check` is read-only. It reads every Orca worker page, the worktree and the lease store, so you do not have to judge safety yourself.

## 3. One issue, one worktree, one Task, one live worker

- Never create a second Task for an issue that already has one. A retry reuses the same Task with `--task TASK --retry-of DISPATCH`.
- Never start a worker in a worktree where an agent may be running. Two agents in one checkout overwrite each other's edits, stage each other's files and break each other's tests.
- Two issues never share a worktree. `bind-native` refuses with `WORKTREE_IN_USE`; remove that issue from the wave instead of working around it.

## 4. A failed start is not a dead agent

`agent_readiness`, `agent-interactive-prompt`, a timeout or `state: failed` can leave a **healthy agent idle at its prompt**. After any failed or timed-out start, in this order:

1. `ORCA orchestration worker-show --dispatch ID --json`
2. `ORCA orchestration worker-read --dispatch ID`
3. `GUARD orca launch-check --issue ISSUE`

If the agent is live and idle, brief it with `ORCA orchestration send --to dispatch:ID ...`; do not start another. Only `liveness: exited` proves exit. `unverifiable` is not exited.

## 5. Never guess flags

If a command fails with a usage or unknown-flag error, run that command's `--help` **once**, correct it **once**, and run it again. A second failure means stop and report. Do not try variations.

## 6. Choose models only from the available list

The coordinator selects the worker model. Selection is allowed; guessing is not.

- Get the list with `orca_worker_model({ action: "available" })` (optionally `provider`). Pass `--model provider/id` using an **exact ID from that list**, or omit `--model` to use Pi's configured model.
- Pick for the task, not by habit: for implementation and repair use a strong coding model (prefer the coordinator's own model family, or a recent flagship such as `claude-bridge/claude-sonnet-5-5` or `openai/gpt-5.5` when listed); for read-only review/research a cheaper model is fine. Avoid models the list or Pi marks as compat-limited, preview, `nano`/`mini`/`flash`, or unfamiliar vendors for code that changes behavior, unless the user asked for them.
- Check the model Pi would use by default before launching (`worker-show`/`worker-read` after start, or the Pi footer). If it is a weak or unfamiliar default, relaunch is unnecessary: switch with `orca_worker_model` (settled worker, exact ID) or pass `--model` on the next start.
- A user-named model or order overrides your choice. A user who names only a vendor ("openai") gets a choice from that vendor's available IDs, with the pick stated in your report.
- A vendor name is not a model. Never build an ID from memory: IDs you remember may not exist or may be rejected for this account (for example `model_not_in_accessible_catalog`).
- Record the chosen model and why in the run notes and the final report.
- A model that a provider rejects is not a rate limit. Do not cycle through guesses; pick one different exact ID from the list at most once, then stop and report the provider's error.
- Fallback on quota/rate-limit still follows [model control](model-control.md): the user-approved order if there is one, otherwise the next best exact ID from the list chosen by the same rule, one step at a time, never repeating a model that just failed.

## 7. Bounded attempts

At most **two** launch attempts per issue per session. After the second failure, stop and report the dispatch ids, `failedStage` and what `worker-read` showed. Do not stop, release or abandon a worker you have not proven dead, and do not delete evidence to make a slot look free.

## 8. Report, do not improvise

When blocked, tell the user: the issue, the dispatch ids, the guard `code`, and the one command you would run next if they approve. Do not edit the worker's code yourself as a substitute for a worker.

## 6. Broken tooling is a stop, not a licence to improvise

If a delegate, reviewer, browser or launch path fails, stop and report. Do not do the worker's implementation or review yourself to keep moving. See [worker environment](worker-environment.md) for coordinator discipline and the worker brief.
