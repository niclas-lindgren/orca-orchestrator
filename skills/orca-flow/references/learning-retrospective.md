# Shared flow/fleet learning retrospective

This is the single completion contract for flow and **each issue** in a fleet,
including merged, blocked, failed and explicitly abandoned attempts. The active
agent invokes it automatically in its authorized session; **never ask the operator
to run learning commands**. It is proposal-only, not permission to deliver, stop a
worker, delete evidence, take a lease or change trusted instructions.

## When and who

1. Before an implementation handoff, collect the bounded retrospective while gate,
   review and recovery evidence is accessible. The worker calls
   `GUARD auto retrospective --input FILE` with `phase: handoff` and
   `outcome: pending`. This does not create a terminal observation. Include its
   receipt and durable retry reference in the handoff.
2. The coordinator validates the handoff against authoritative receipts, then calls
   the **same** command with `phase: terminal` and the verified terminal outcome.
   Do this before worktree cleanup, review-chat deletion or release where possible.
   For a blocked/failed/abandoned attempt, preserve its retrospective before native
   teardown too; do not infer worker exit or abandon it just to record an outcome.
3. A resumable pause, provider wait, unanswered question, unverified worker claim,
   review in progress or ambiguous GitHub response remains `pending`, not terminal
   `blocked`/`failed`. Stage again at handover and reconcile after recovery. Do not
   count one pending fleet issue as a failure or omit it from the per-issue report.
4. On adoption, retrieve the existing packet from the durable reference and retain
   its learning `runId`, independent of the lease's new fencing run ID. Never use a
   new learning ID just because the coordinator changed or a worker retried.

Use `GUARD` through the installed Pi/Claude adapter, not shell guard substitutes.
The installed command is also available as `orca-orchestrator auto retrospective`
for package development, not as a substitute for an unavailable delivery adapter.
No new worker, scheduler, timer, paid inference or proposer session is needed.

## Stable identity and bounded evidence

Use `learning:ISSUE:NATIVE_TASK_ID` (ASCII, at most 128 characters), or another
already recorded stable per-issue attempt ID. Fleet-wide Run ID alone is **not** a
unique per-issue learning ID. A truly new terminal delivery attempt gets a new ID;
adoption and same-Task recovery do not. The terminal packet **must reuse the handoff packet's `runId`** (read it from the durable reference); a different id leaves the handoff's lessons permanently unlinked from the outcome, and the receipt then carries `identityWarning` (`UNRESOLVED_HANDOFF_OTHER_RUN_ID`) naming the orphaned id. Treat that warning as a defect to report, not noise. Never rewrite a terminal observation to
make a later retry appear to have been the original outcome.

Write the request outside tracked product files. The CLI first persists an
immutable, fsynced, repository-scoped retry packet under the main checkout's
`stateDir/retrospective-retry/`, with restrictive permissions, **before** opening
the learning database. A worker worktree is not the durable storage root. Keep the
returned `retryFile`, not just the original temporary input path. Do not include
that local path in public issue comments or exports without sanitizing it.

Example handoff request (replace every example identity/digest with observed data):

```json
{
  "schemaVersion": 1,
  "runId": "learning:123:task-001",
  "issue": 123,
  "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "phase": "handoff",
  "outcome": "pending",
  "pr": 42,
  "evidence": [
    { "kind": "gate", "digest": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }
  ],
  "findings": [],
  "notes": [
    { "subject": "went-well", "key": "focused-regression", "kind": "fact", "evidenceDigest": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }
  ],
  "nextAction": { "kind": "none", "component": null }
}
```

- `headSha` is the known exact implementation head, or `null` if not established;
  do not invent a SHA. Merged capture requires the actual PR head and PR number,
  then independently queries GitHub for merged state, target repo/default branch
  and merge SHA. Record the merge SHA separately from the reviewed PR head.
- Other terminal outcomes require the coordinator to inspect real guard/native
  receipts and attest the terminal decision. The response labels these
  `coordinator-attested`, **not independently verified**. A supplied digest is a
  reference to evidence, not proof the content is true or a signed receipt. Keep
  the supporting sanitized artifact accessible through completion/recovery.
- `evidence` is at most 32 `{kind,digest}` references. Kinds are `github`, `guard`,
  `native`, `gate`, `review`; digest is lowercase SHA-256 of the sanitized evidence.
  Terminal capture requires at least one reference. Never send raw transcripts,
  secrets, URLs with tokens, personal data or command output in these packets.
- Findings use `{category,key,severity,disposition,evidenceDigest}`. Categories and
  P1/P2/P3 severities match `learn record`; each stable lowercase key occurs once.
  Dispositions: `confirmed`, `fixed`, `open`, `disputed`, `retracted`. The last two
  remain visible claims in the retrospective but are **excluded from recurrence**.
  A review claim is not automatically a confirmed bug. A retry/mention is not a
  distinct affected run. Preserve the reviewed head and disposition evidence.
- `notes` contains at most 32 compact entries, not prose/transcripts. Subjects are
  `went-well`, `went-wrong`, `avoidable-call`, `incorrect-assumption`, `blocker`,
  `lesson`; `kind` is `fact` or `hypothesis`. Facts require a known evidence digest;
  hypotheses may use `evidenceDigest: null`. Omission means unknown/not collected,
  not zero. Empty findings/notes and `nextAction.kind: none` are valid: explicitly
  report **no actionable lesson** rather than manufacturing recommendations.
- Optional `durationMs` and `costUsd` must be actually measured and attributable;
  unknown is omitted/null. Do not estimate tool counts, wasted time or causality
  from transcript length. An avoidable-call note is not a numeric measurement.
- `nextAction` has `kind: none|investigate|experiment|upstream-report` and a stable
  component identifier (or null for none). The receipt adds the source repository
  as `targetRepo`; proposing a different owner/repository needs explicit validated
  routing, not a guessed target or automatic upstream mutation.

## Finalize, retry, report

For terminal capture set `phase: terminal`, choose `outcome:
merged|blocked|failed|abandoned` and include the verified evidence/dispositions.
Use **one call per issue**, not one fleet summary. This command records via the
existing immutable `learn record` implementation, immediately runs the same local
recurrence/proposal analysis used by `learn report`/`learn propose`, and returns:

- `RETROSPECTIVE_PENDING` or `RETROSPECTIVE_RECORDED`, stable run/issue identity,
  exact package version, evidence digest, durable retry reference and completeness;
- compact structured retrospective and proposed next action/component/repository;
  visible evidence/findings/notes are capped at eight each with explicit omitted
  counts; the complete packet is retained at `retryFile` (never infer an omitted
  finding is absent). The report returns at most ten recurrence entries and five
  proposals so adapter output limits do not silently sever the receipt;
- for terminal outcomes, the updated report and `PROPOSALS_ONLY` or explicit
  `INSUFFICIENT_EVIDENCE` status. No paid inference, automatic policy change or
  automatic proposal adoption occurs. A separate improvement agent is not required.

On an ambiguous response or storage failure, retry the exact durable packet:
`GUARD auto retrospective --input RETRY_FILE`. The envelope checks the configured
repository and preserves the captured package version. Exact terminal retries are
idempotent; changed evidence for an existing terminal ID is refused, not overwritten.
Resolve conflicts by inspecting the original record, never by inventing a new ID.

Include the learning status, analysis status, facts vs hypotheses, no-new-lesson
result or proposed next action and durable reference in the normal completion
report. On `retainEvidence: true`, report **incomplete capture** and retain affected
worktree/review evidence unless a separate safe durable copy is confirmed. Never
reverse an already completed merge, weaken any delivery gate or hold a lease
indefinitely because learning failed; release custody safely and report the
retained evidence and next actor. If no durable packet could be written, retain
the original evidence and identify that failure explicitly.

## Limits and future reuse

The shared skill procedure invokes capture automatically; this release does **not**
install a lifecycle listener, capture a killed agent, or prove all completion paths
invoke it. Deterministic guard/native finalization hooks and authoritative
non-merge outcome ingestion are work in #16; do not claim they exist. A terminal
packet is evidence, never an authorization receipt or global coverage denominator.

Future agents may retrieve the local durable packet lazily by its recorded
issue-run reference and inspect relevant component/lesson keys. All reusable
knowledge here is `CANDIDATE_ONLY`, not validated trusted instructions. Confirm
current applicability and receipts; proposed, disputed or stale lessons never
silently alter policy. Versioned validated knowledge indexing/expiry belongs to
#16/#18. Synthetic tests are not the required real flow/fleet pilot evidence.

## Automatic outcome backstop

The guard registers each issue-run at claim and `GUARD orca finalize-learning` (run on every dispatcher wake and before `orca cleanup` teardown) records a verified merged or guard-failed outcome from GitHub/guard receipts if no terminal observation exists. It adds no findings or measurements, so still submit the semantic retrospective above; the backstop only keeps verified outcomes from being lost when a coordinator forgets or dies. Never wait on it, and never treat it as authority.
