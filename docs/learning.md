# Orca learning: phase 1 (proposal-only)

The learning layer is **not a self-modifying agent**. It preserves bounded, structured evidence
from issue delivery, groups repeated findings, and emits investigation proposals. It never
launches workers, creates issues, changes permissions, edits code, bypasses gates or merges PRs.

## Register a run and measure observation coverage

**Registration is automatic.** A successful `auto claim` through the installed CLI registers the issue-run (guard run ID, issue, installed version; workflow/mode unknown) without any coordinator call or `captureCommands`; an adoption does not register a second run for the same issue-run. Use `learn start` only to classify `workflow` and `reviewMode` early. To do it explicitly, register the **guard run ID and issue**, not the native fleet Run ID shared by multiple issues. Each issue attempt needs its own ID. Use the same ID in the terminal observation:

```json
{"runId":"example-run-001","issue":123,"workflow":"fleet","reviewMode":"delegated"}
```

```sh
orca-orchestrator learn start --input /tmp/orca-run-start.json
```

`workflow` is `flow`, `fleet` or `unknown`; `reviewMode` is `default`, `delegated` or `unknown`. Delegation is valid only with `fleet`. The installed package supplies its version; callers cannot supply a version or another repository. The registration is idempotent. Unknown workflow/mode may be filled before terminal recording; conflicting identity/version changes or retroactively classifying an unregistered terminal observation are refused. If a package version changes mid-run, keep the original registration; command events identify the version executing each attempt. Do not invent a fresh run ID merely to bypass a conflict.

`learn report` includes `telemetry.coverage`: registered runs with and without terminal observations, plus unregistered terminal observations. **A missing observation is not a failed run**: it can be active, transferred to a successor run, interrupted or omitted. This is coverage of registered runs only, not proof that all delivery attempts were captured. Legacy observations have unknown version/workflow/mode rather than fabricated provenance.

## Usage, cost and token visibility

`learn usage --input FILE` stores one immutable, bounded usage fact in the same `learning.db` (no second telemetry store) for a **registered** run and issue: `role` (coordinator|worker|reviewer|other), `provider`, optional `model`, `source` (provider-receipt|orca-receipt|operator-entered), optional `inputTokens`/`outputTokens`, `costKind` (billed|estimated|subscription|unknown), `costUsd` and the sha256 `receiptDigest` of the receipt that supports it. Unattributable usage is refused. Unknown tokens and costs are `null`, never zero; `subscription` and `unknown` kinds cannot carry a dollar figure, so subscription (for example ChatGPT/Codex) usage is never priced and no quota or cost is inferred. Retries with the same receipt are idempotent, a conflicting record is refused, and a run holds at most 200 records. No prompts, transcripts or free text are accepted.

`learn report` shows `usage`: per role/provider/model sample counts, summed tokens (only over records that have them), billed and estimated dollars kept separate, subscription and unknown-cost counts, and coverage as registered runs with versus without usage. A run without usage is unknown, not free. Together with the existing measured durations, review waits, lease losses, adoptions and package-version cohorts this is visibility only: it authorizes no spend, model or provider change, and no baseline/candidate comparison is computed here.

## Automatic outcome finalization

`orca finalize-learning [--issue N]` finalizes every registered, unobserved issue-run from authoritative receipts, with no coordinator remembering a call: a single merged PR for `agent/issue-N` (re-verified by the shared capture against exact PR number, head, repository, base and merge commit) becomes a `merged` terminal observation, and a guard-`FAILED` run becomes a coordinator-attested `failed` one. It runs automatically on every dispatcher wake (disable with `learningFinalize: false`) and **before teardown inside `orca cleanup`**, which refuses cleanup only when capture left no durable retry record. PARKED, EXPIRED, NEEDS_DECISION and COMPLETE-without-a-verified-merge are never finalized (resumable or ambiguous); ambiguous or unreadable GitHub state, an older registration superseded by a newer one and an unrelated run id are reported as unknown, never guessed. It invents no findings, durations or costs, is idempotent across restarts, and never authorizes or blocks a merge, lease or gate. Its receipt carries a coverage summary (registered, observed, finalized now, pending, unknown). Semantic findings and dispositions still come from the coordinator's `auto retrospective` below.

**Denominator limits.** Coverage counts runs registered at claim on this repository's guard state. Runs claimed outside the installed CLI, killed before the claim receipt, or never claimed are not in the denominator; adoption successors are folded into the original run. This is not proof of a fleet-wide denominator, and no live pilot of at least 20 terminal runs has been measured.

## Automatic shared retrospective

Fleet (one issue or several) now uses one [shared retrospective contract](../skills/orca-fleet/references/learning-retrospective.md).
The active worker automatically calls `GUARD auto retrospective --input FILE` at implementation
handoff with a **pending** outcome. The coordinator calls the same operation after verifying each
terminal issue outcome, before evidence teardown. No operator learning command or separate
proposer session is needed. Fleet records are per issue, not per wave.

The version-1 bounded packet includes stable issue-run identity, known implementation SHA,
sanitized evidence digests, review dispositions, facts versus hypotheses, compact lesson/blocker
keys and a proposed next action/component. Unknown measurements stay null. Disputed/retracted
claims remain visible but are excluded from recurrence. Merged outcomes are checked against the
exact GitHub PR head, target repository/default branch and merge SHA; non-merge outcomes are
explicitly **coordinator-attested**, not independently verified by the helper.

Before SQLite writes, capture persists an immutable, fsynced retry packet outside issue worktrees
under the main checkout's `stateDir/retrospective-retry/`. Terminal observation and retrospective
metadata commit atomically; exact retries are idempotent and conflicts refuse overwrite. Terminal
capture automatically returns the current report and bounded proposal-only recurrence analysis,
or `INSUFFICIENT_EVIDENCE`. The receipt includes package version, completeness, durable reference
and `CANDIDATE_ONLY` knowledge status. Retry that exact file through the same operation after
storage/restart failures. Retain affected evidence on incomplete capture; never weaken gates,
reverse a completed merge or hold a lease indefinitely for learning.

This is automatic **skill-procedure** integration, not an always-on lifecycle listener. Missing or
killed invocations, authoritative non-merge ingestion and a registered-run coverage denominator
remain #16 work, coordinated with draft PR #13. A pending capture is not a terminal observation;
zero stored observations does not establish zero failures or complete coverage. Live controlled
flow/fleet evidence and independent exact-head review are still required for #15 completion.

## Low-level terminal recording (diagnostics and compatibility)

`learn record` remains available for controlled tooling and historical integrations, but is not the
normal flow/fleet completion path. It does not verify a supplied terminal claim. Run from the
repository that owns the issue. Record only verified facts after a merged PR or a terminal blocker,
not a resumable pause. Write a temporary JSON file outside the checkout:

```json
{
  "runId": "example-run-001",
  "issue": 123,
  "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "outcome": "merged",
  "durationMs": 180000,
  "costUsd": 1.25,
  "findings": [
    { "category": "review", "key": "tenant-boundary", "severity": "P1", "disposition": "fixed" },
    { "category": "qa", "key": "integration-coverage", "severity": "P2" }
  ]
}
```

For a run stopped before a commit, omit `headSha`. `costUsd` may be omitted if unknown.
Only record `durationMs` if measured; otherwise omit it and leave the average unknown.
Optional `metrics` contains measured non-negative integers only: `reviewRounds`, `reviewWaitMs`, `coordinatorInterventions`, `leaseLosses`, `adoptions`. Omit unknowns rather than inserting zero or estimates. For example, `"metrics":{"reviewRounds":2,"coordinatorInterventions":0}` is valid only if both counts were actually tracked. Count review rounds as distinct exact-head review conversations, interventions as explicit coordinator decisions/guidance requests (not routine status), lease losses as observed loss episodes (not repeated refused polls), and adoptions as successful lease transfers. Reports retain each metric's `measuredRuns` denominator and total by package version/workflow/review mode. These are caller-reported observations, not independently verified facts.
Use **one terminal observation per unique run ID**. An exact retry is idempotent; a changed
observation with an existing run ID is refused (`RUN_CONFLICT`).
A new terminal attempt needs a new run ID. Adoption and same-Task recovery retain the original
learning identity; do not substitute a new lease fencing run ID. `abandoned` is also a supported
terminal outcome, distinct from failed and from a resumable pause.

```sh
orca-orchestrator learn record --input /tmp/orca-run.json
orca-orchestrator learn report
orca-orchestrator learn propose --min-occurrences 3
orca-orchestrator learn packet --id review:tenant-boundary --min-occurrences 3
```

The CLI prints one JSON response per command. `report` includes run outcome totals, averages
where measured, and recurring findings. `propose` ranks repeat findings
by frequency and highest severity (excluding explicitly retracted findings), with investigation hypotheses labeled
`PROPOSAL_ONLY`. Nothing is automatically enacted.

## Opt-in operational metadata (not transcript logging)

Enable capture in the consumer repository's `orca.config.json`:

```json
{"learning":{"captureCommands":true}}
```

Merge this field into the existing configuration; do not replace the gate, review project or protected-domain policy. Capture is off by default. Only literal `true` enables it.

The bundled CLI (also used by Pi and Claude guard adapters) records completed attempts for an allowlist of lease, authority, repair, review and verification/cleanup commands. Each event contains only command name, a fixed result-code enum, elapsed milliseconds, installed package version, and validated issue/run identifiers if available. Unknown failure codes become `OTHER_ERROR`; raw arguments, errors, output, owner names, page URLs, prompts and first messages are **not stored**. Successful `claim`/`adopt` receipts also register the run with unknown workflow/mode; `learn start` supplies those labels before work proceeds.

The shared browser commands have no issue/run flags. For CLI-driven review calls, set `ORCA_LEARN_RUN_ID` and `ORCA_LEARN_ISSUE` **for that invocation only** to correlate them. Do not set one fleet-wide identity for multiple issues. Calls without matching registered identity remain explicitly uncorrelated; the collector never guesses from the active browser or latest lease. Adapter-driven browser calls currently remain uncorrelated unless their invoking process has correctly scoped these variables.

Reports group command attempts/duration/result codes by executing package version and registered workflow/mode where known. For example, inspect `review-wait` durations and `REPLY_TIMEOUT`, `LEASE_LOST`, `REPAIR_LIMIT` and successful `adopt` counts. **Attempts are not unique rounds, loss episodes or defects**: retries/polls can inflate counts. Use terminal measured metrics for those distinct concepts. There is no coordinator token/context measurement.

Command events retain only the newest **10,000 per repository**; retention does not remove run registrations or terminal observations. Reports explicitly describe this retained window. Telemetry failures emit a fixed diagnostic on stderr but leave the guard's stdout receipt and exit code unchanged. Capture is best-effort: process termination, configuration/startup failures, disabled collection and unavailable storage can leave gaps. It adds bounded local storage/lock overhead and is not an audit-completeness guarantee. It never runs agents, changes authority, retries a guard or infers a merge outcome.

Terminal observations still require explicit submission after verified merge/blocker evidence: the collector cannot infer a GitHub merge from a review or lease-release receipt. Check observation coverage instead of assuming all terminal outcomes were recorded.

### Review finding dispositions

A finding may carry `disposition`: `fixed`, `retracted`, `downgraded`, `open` or `unspecified` (legacy/default). Record the reviewer's explicit retraction/downgrade, not the worker's disagreement alone. For a downgrade, `severity` is the final reviewer-assigned severity. Retractions appear in disposition totals but do not generate recurrence proposals/packets. Downgrades remain findings at their final severity; `unspecified` preserves legacy behavior, not proof of reviewer confirmation. Immutable observations cannot later be edited to erase an allegation—record the terminal disposition accurately the first time.

### Evaluating delegation

Compare cohorts by package version, `fleet` workflow and `default` versus `delegated` mode: terminal outcomes, measured review rounds/wait, interventions, lease losses and adoptions. Include coverage and measured sample counts, and report unknown/unmatched calls. These are observational comparisons with task-selection and reporting bias, **not causal evidence**. Do not claim lower coordinator context use without an actual context/token measurement, or promote a workflow based on a handful of passing runs.

## Data and boundaries

- Repository identity is derived from `orca.config.json` or the `origin` remote. A caller
  cannot supply a different repo flag to read another project's evidence.
- Observations are saved locally in `stateDir/learning.db` (ignored by Git).
  The store is append-only by run ID and repository-scoped. This is **not** a central learning
  database; each repository has its own local history unless the operator intentionally shares
  its state directory.
- Allowed categories: `review`, `qa`, `workflow`, `tool`, `security`.
  Findings have one stable non-secret lowercase identifier and P1/P2/P3 severity.
  One occurrence means one issue-run, not one mention of a problem in logs.
- Input is capped at 64 KiB, findings at 100 per run, and unexpected fields are rejected.
  Do not submit raw output, secrets, freeform chat text, PII, or transcripts.
- Repeated findings are useful signals, **not** proof of a successful fix. An independent
  evaluation harness, held-out tasks, and a fresh security review are required to promote
  any proposed change.
- If local learning persistence fails, it must not affect worktree/lease ownership,
  authority decisions, review requirements, verification or merge eligibility.

## Improvement agent handoff

`learn packet` generates a deterministic, aggregate-only, read-only proposal packet with a
fingerprint of its source observations. It omits run IDs, issue numbers and commit SHAs.
The source repository name and finding identifier can nevertheless be sensitive: do not
paste a private project packet into a public PR without user permission. A separate
`orca-improve` Pi agent may turn a validated proposal into a **draft PR only**, using
[improving.md](improving.md). It does not run continuously or merge itself.

## Contract evaluation

Use `orca-orchestrator learn evaluate` in the **trusted evaluator checkout** against distinct,
clean, pinned baseline and candidate directories. See [evaluation.md](evaluation.md).
This verifies deterministic safety/quality contracts, not agent task-delivery quality.

## Next phases

1. Expand the pinned, deterministic contract replay into true end-to-end agent task evaluation with isolated environments, measured cost/time, and held-out safety tests.
2. Let a separately privileged improvement agent consume proposals and open draft PRs.
3. Keep branch protection, required checks, protected-domain authorization and evaluator
   definitions outside that agent's write access.
4. Only after measured safety and quality wins, consider narrow automatic promotion of
   noncritical strategy adjustments. Never automatically weaken safety rules.
