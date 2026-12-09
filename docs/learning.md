# Orca learning: phase 1 (proposal-only)

The learning layer is **not a self-modifying agent**. It preserves bounded, structured evidence
from issue delivery, groups repeated findings, and emits investigation proposals. It never
launches workers, creates issues, changes permissions, edits code, bypasses gates or merges PRs.

## Automatic shared retrospective

Flow and fleet now use one [shared retrospective contract](../skills/orca-flow/references/learning-retrospective.md).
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
    { "category": "review", "key": "tenant-boundary", "severity": "P1" },
    { "category": "qa", "key": "integration-coverage", "severity": "P2" }
  ]
}
```

For a run stopped before a commit, omit `headSha`. `costUsd` may be omitted if unknown.
Only record `durationMs` if measured; otherwise omit it and leave the average unknown.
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
by frequency and highest severity, with investigation hypotheses labeled
`PROPOSAL_ONLY`. Nothing is automatically enacted.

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
