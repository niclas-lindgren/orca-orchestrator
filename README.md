# orca-orchestrator

Issue-delivery tooling and agent skills for repositories worked on with [Orca](https://orca.build),
shared so that fixes are made once instead of in every repository's private copy.

**Native lifecycle** (`orca orchestration|worktree`): Orca owns runs, tasks, supervised workers,
retries, lineage, and child worktrees. The skills load the current native contract with
`orca skills get orchestration --full` instead of routing lifecycle through repository npm scripts.

**Installed guard adapters** (`orca_guard`): the Pi extension and Claude MCP plugin expose the
repository-specific safety layer that native Orca does not provide: atomic issue leases, protected-
domain authority, repair caps, fresh ChatGPT review, exact-head verification, and guarded cleanup.

## What is ours and what is Orca's

The guard layer must never become a second orchestrator. It holds only state native Orca has no
concept of, and it **calls** Orca instead of re-implementing it.

| Concern | Owner | Rule for this package |
|---|---|---|
| Runs, tasks, task DAGs, dependency order | Orca | Read ids; create a Run/Task only as part of one guarded dispatch. Never keep a parallel task graph. |
| Worktrees (create, remove, lineage) | Orca | Never run `git worktree add`. `cleanup` delegates to `orca worktree rm`; resume guidance tells the operator to run `orca worktree create`. |
| Worker lifecycle (start, stop, retry, abandon, release) | Orca | Call it. Retry only via `worker-start --task … --retry-of …`, and stop when Orca's breaker refuses. |
| Proof of worker exit, and what to do next | Orca | Read `worker-list` `liveness` and print its `next` verbatim; do not invent a recovery sequence. |
| Coordinator binding to an existing Run | Orca (`run-use`) | `auto adopt` transfers **our lease**, not Orca's binding; a successor runs both. |
| Issue lease, fencing identity, lease TTL | us | No Orca equivalent. A lease names one session, one issue, one run id. |
| Protected-domain authority and founder approval | us | Repository policy (`orca.config.json`) that Orca cannot know. |
| Repair caps and the repair ledger | us | Review findings and their attempts are review-pipeline state. |
| Fresh review chat identity and exact-head verification | us | Which ChatGPT chat belongs to which head. `orca tab list --worktree all` discovers review tabs across coordinator and worker worktrees (a desktop-bridged runtime refuses `all`, so the adapter falls back to the current workspace); actions stay pinned to an exact page id. |
| Scheduling and pause | us | The dispatcher is single-shot, operator-enabled and pausable; it holds no timer. |
Before adding or removing a guard, read [native alternatives considered](docs/native-alternatives.md): it records what Orca already provides, the evidence, and native capabilities not yet used.

The adapter launches the package's bundled guard CLI, so consumer repositories need neither an
`orca-orchestrator` npm dependency nor `auto`/`orca` package scripts.

**Learning (proposal-only)** (`orca-orchestrator learn start|record|report|propose|packet`): captures
structured run outcomes in a repository-scoped SQLite store, reports observation coverage and
version/workflow/review-mode cohorts, and suggests investigations of recurring findings. Optional
`learning.captureCommands` collects a bounded local command-metadata trail, never transcripts or
output. Retractions stay out of recurrence proposals; measured metrics retain their sample counts.
It never runs agents, changes gates, creates issues or PRs, or updates its own code. These are
observational signals, not proof of improvement. See [docs/learning.md](docs/learning.md).

**Pilot evidence** (`orca-pilot`, `orca pilot-report`): a skill and a read-only report tell an operator exactly which evidence a real-repository pilot has collected (registered and terminal-observed runs with coverage against the 20-run / 95% bar, usage, experiments, hypotheses, admission measurements, recovery, grants, receipts, fleet control) and the next step for each gap. It guides and observes only: it starts no delivery, spends nothing and approves nothing, and stops for the operator on budgets and human decisions.

**Improvement proposer** (`orca-improve`): a separate Pi skill turns a recurring, aggregate-only
learning packet into a narrowly scoped candidate and draft PR in the shared package. It never
self-approves, auto-merges, or weakens the independent evaluation gate. See
[docs/improving.md](docs/improving.md).

**Replay evaluation** (`orca-orchestrator learn evaluate`): compares pinned clean baseline and
candidate checkouts against a single trusted, bounded fixture suite. Includes regression and
safety-case accounting, strict provenance and fails closed on mutated checkouts. This is an
offline contract-evaluation harness, **not** an end-to-end agent productivity benchmark or
an automatic merge authority. See [docs/evaluation.md](docs/evaluation.md).

**Agent integrations**: `extensions/orca.ts` contributes Pi's allowlisted `orca_guard`, read-only
`orca_status`, `/orca-status [issue]`, and the narrow Pi-only `orca_worker_model` control seam with
`/orca-model-policy`. Live selection uses native Orca assignment/custody and Pi's public setter,
with user-approved Run-scoped order, settled-only switching and persisted reconciliation receipts;
it adds no lifecycle or retry engine. See [live model selection](skills/orca-fleet/references/model-control.md)
for setup, local-only/security limits and acknowledgment semantics. `.mcp.json` starts the dependency-free Claude adapter in
`bin/orca-orchestrator-mcp.mjs`. Both load commands from the installed package rather than the
consumer checkout. The same package also loads the canonical skills below.

| Skill | Use |
|---|---|
| `orca-fleet` | One coordinating session takes one issue, or launches up to three independent issues in parallel as child worktrees, through guarded fresh-context ChatGPT review and exact-head squash-merge, one issue at a time. Also resumes or repairs an issue that already has a worker. |

**Browser review reliability**: [routing and interrupted sends](skills/orca-fleet/references/browser-review.md); [headless host / server update troubleshooting](docs/troubleshooting.md)
explains Ubuntu-runtime versus desktop-hosted pages. `review-diagnostics [--page PAGE_ID]` reports
runtime/tab/browser evidence without changing tabs. Exact-URL guards pin sensitive operations;
hash-only send intents and `review-reconcile --page PAGE_ID --message-file FILE` prevent blind
resubmission after disconnection. Existing review, lease and exact-head gates remain mandatory.

**Worker continuation**: flow, fleet and generated worker briefs share a
[checkpoint-and-wait protocol](skills/orca-fleet/references/worker-continuation.md).
An existing designated `TASK.md`, when present, preserves progress, validation evidence and the
next actor for each blocker; native messaging remains the notification path. Coordinators service
questions and shared-resource requests before waiting for completion. Fresh sessions reconcile
checkpoints against Git and native state; this does not repair transcripts, create task files
automatically, detect deadlocks in the runtime, or authorize lifecycle/authority bypasses.

Repository-specific behaviour (the gate command, default branch, ChatGPT project, protected domains,
worker instructions) comes from `orca.config.json`; see [docs/configuration.md](docs/configuration.md).
To use it in a repository, see [docs/installing.md](docs/installing.md).

## Native Fleet Control work

The [native plugin architecture ADR](docs/native-plugin-architecture.md) records the
installed-runtime API boundary and remaining evidence for issue #22. The opt-in,
read-only `examples/native-fleet-probe/` is a capability probe, not a fleet controller;
it is not automatically installed or approved and cannot authorize delivery actions.
Pi/Claude guard adapters remain the supported delivery path.

## Operator-directed exceptions

Delivery safeguards are the default, not an unwaivable veto on the human operator.
The [delivery override procedure](docs/delivery-overrides.md) allows explicit,
action-specific waivers of procedural gates, including unavailable config/adapter,
review or local verification. `orca-orchestrator delivery override-plan --input FILE`
prepares a bounded read-only plan without loading repository configuration. It does
not approve or merge anything. Operator approval, exact revision identity, custody
and platform permissions remain required; waived checks are never reported as passed.

## Development

```bash
npm install
npm run check      # syntax check + the full test suite
```

The tests include the safety rules the skills must keep (`tests/skills.test.ts`), so editing a skill
can fail a test that names the rule it would weaken.

For shipped extension, guard, skill/reference or consumer-documentation changes, include a
version bump and matching dated changelog entry in the same PR **before final review**.
Keep package and lockfile versions synchronized; bump once per PR, not per repair commit.
See [AGENTS.md](AGENTS.md) for the required release checklist and publication boundaries.

## Learning pilot

Fleet (including a wave of one) automatically invokes the same [bounded retrospective](skills/orca-fleet/references/learning-retrospective.md)
at implementation handoff (pending), then once per verified terminal issue before evidence teardown.
`GUARD auto retrospective` stages durable retry evidence, records terminal observations idempotently
and returns local recurrence/proposal-only analysis without asking the operator to run learning.
This is skill-procedure integration, not proof of automatic lifecycle capture or fleet coverage;
non-merge evidence remains coordinator-attested. The engine deliberately does not infer success
from a worker claim or substitute for independent review. A separate improvement agent may
consume `learn propose`, but promotion requires independent evaluations and the existing review
and authority gates. The initial release does not automate those downstream steps.

## Status

v0.4: flow and fleet use native Orca for orchestration and worktree lifecycle. A lost coordinator or
dead worker is resumed by transferring the issue lease (`auto adopt`) and then using Orca's own
mechanisms: `run-use` to bind a coordinator, `worker-start --retry-of` to retry a Task in the
existing worktree. `orca resume-report` reads the lease store, Git, GitHub and `worker-list` and says
which case applies; `orca next-action --issue N` reduces that to one typed, read-only operation
(`STOP` on any uncertainty, never a merge operation) that each mutating call still re-verifies.
`auto resource-acquire/check/release/adopt/reclaim/status` hold fenced, non-blocking grants for the review browser slot and expensive gates (no timeout release; reclaim only on proof the holder is gone). `auto resource-status --resource NAME` shows only that grant; omit the flag to list all grants. When a native holder lookup cannot prove ownership or exit, `holderProof.reason` explains why.
`orca preflight`, `orca review-authorize` and `orca merge` are typed delivery operations with durable receipts. The opt-in merge (`delivery.mergeEnabled`) checks that the `verify-head` receipt matches the GitHub repository, PR, head, observed base and configured gate, requires an APPROVE attestation and passing required checks, and submits a head-matched merge after recording intent. Rerun `verify-head` if a legacy receipt lacks the new binding. The base is not atomically pinned by GitHub. An attestation is not independent review evidence; the standard fleet path still checks the review itself.
`orca fleet-preflight` (read-only, advisory wave eligibility with a plan id) and `orca fleet-control` (revision-checked pause/resume of new dispatch; stops no worker) give operators and a future panel the same controls.
`auto checkpoint-write|read` and `orca checkpoint-reconcile` keep a bounded, integrity-checked continuation checkpoint under the state dir (never tracked files) and give a successor a read-only verdict against Git, Task and dispatch; nothing restarts automatically.
`orca launch-check` checks native dispatches and the local workspace census, including agents without a dispatch, before returning the exact workspace identity for a local start. The observation is not a reservation. `orca supervise` is a single-shot, host-side renewal for a timer: it extends a lease only for verified live custody within a ceiling, and never revives, adopts, unbinds, infers exit from silence or wakes an agent for browser review. Pi and Claude expose
allowlisted installed-package guard adapters, issue leases bind durably to native run/task/dispatch
receipts, and consumer repositories no longer need orchestration npm scripts or a package dependency.
Proposal-only learning and independent promotion policy remain unchanged.
