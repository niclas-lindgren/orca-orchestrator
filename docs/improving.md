# Improvement proposer (phase 3)

The canonical Pi skill `orca-improve` proposes **draft pull requests** to improve
`orca-orchestrator` based on repeated delivery findings. The agent can edit and
propose fixes but cannot authorize, approve or merge its own improvement.

This is **not** an unattended self-modifying daemon: an operator must launch the
skill in Pi (for example `/skill:orca-improve`) or explicitly configure a
separate scheduling mechanism and limited credentials. The independent replay
job and mandatory human authorization live outside the proposer.

## Run from a source project

Campsty, hockey-flow and other repositories can record local observations
using the same shared `learn record` command. Once a recurring problem exists:

```sh
orca-orchestrator learn eligibility
# Only if eligible, after checking independent incidents and tooling scope:
orca-orchestrator learn packet --id review:some-repeated-failure --min-occurrences 3
```

The resulting JSON packet has a scoped repository identifier, a stable finding
ID, aggregate occurrence/affected-issue counts, highest severity and
SHA-256 of the underlying source observations. It contains **no raw run IDs,
commit hashes, issue numbers, logs or chat transcripts**. It is not an
authorization or proof that the proposed fix will help. The `sourceRepo`
and finding ID can themselves reveal project metadata, so review them before
sharing with a public upstream PR.

An insufficient **packet** returns a nonzero exit code and structured error.
`learn eligibility` instead exits zero for a completed assessment, including
abstention/escalation; this never means a successful proposer run or authorization.
Do not lower the recurrence threshold to trigger an improvement.

## Interactive eligibility contract

| Assessment | Meaning and next owner/action |
|---|---|
| `ELIGIBLE_RECURRING_OPPORTUNITY` | Proposer checks one packet and actual code for a reusable tooling gap; recurrence is a hypothesis, not a proven cause. |
| `INCOMPLETE_EVIDENCE` | Cannot assess absence of friction. Source coordinator/capture maintainer inspects existing receipts and routes gaps to #15/#16. No capture enablement, historical rewriting or extra inference is authorized. |
| `NO_OBSERVED_RECURRING_OPPORTUNITY` | Evidence is isolated. Operator abstains; no authorized additional collection action is available. |
| `ROUTED_OR_DEDUPLICATED` | Existing hypothesis owner inspects lifecycle (#18/#19), or product maintainer handles a product defect locally. No duplicate candidate. |
| `ESCALATION_REQUIRED` | `--request reproduction` is only a request. The separate operator-directed reproducible-defect candidate path is not implemented. |

The fixed interactive minimum is three distinct runs **and three distinct issues**,
a conservative incident proxy so retries of one issue do not become occurrences.
Legacy `propose`/`packet` aggregate APIs are unchanged and are not a substitute for
interactive eligibility. Validate independence manually even when counts qualify.
Existing lifecycle targets route known product defects; otherwise scope is unknown
until the proposer inspects code. Known shared hypotheses in any state deduplicate;
rejected/inconclusive or adopted work requires lifecycle-owner inspection, not a
new proposal. A `fixed` finding is historical evidence, not proof of an outstanding
bug; retracted/disputed findings are excluded, and unspecified reviewer claims
remain distinct from attributed dispositions. No protected safeguard is relaxed.

Output includes registered/terminal denominators (not a fleet-wide denominator),
unregistered and unknown-provenance terminal runs, per-metric measured samples,
usage coverage, distinct-run/issue counts for opportunities, isolated-key counts,
missing evidence and its next actor/action. Missing terminal observations may be
active; missing metrics are unknown, never zero. Empty findings cannot establish
absence of friction. Eligibility can coexist with coverage gaps, which remain
explicit. Counts are recorded ledger facts, reviewer claims are not verified
confirmation, and root cause/benefit remain hypotheses.

A bounded latest receipt is stored under the configured local state directory as
`eligibility-<repo-digest>.json`, with at most 50 opportunities and 50 routes plus
total counts. It contains no run IDs, transcripts or raw evidence. Stable finding
keys can still disclose private metadata: keep the file local without permission.
The fingerprint covers the assessment and existing lifecycle; unchanged checks may
abstain without a scheduler, capture change, paid inference or retry loop.
`PENDING` is persisted before database assessment; atomic replacement records
`ASSESSMENT_COMPLETE` or `FAILED`. Neither means candidate verification or proposer
success (`proposerRunSucceeded` is always false). A killed process can leave
`PENDING`; preserve that evidence and diagnose SIGTERM/exit-143 separately rather
than assuming skill prose caused it. A storage failure returns nonzero; never claim
a durable receipt if its write failed.

Reproduction escalation needs separate explicit bounded live authorization,
protected-area direction where applicable, a reproduced failing regression test,
normal independent evaluation/review and draft-only publication, with no self-merge.
The request alone authorizes none of those actions. No effectiveness claim is
supported without post-adoption measurements.

## Run the improvement agent

Start a new, separate Pi session with the canonical `orca-improve` skill.
It selects one evidence-backed hypothesis, checks whether it represents a
**shared orchestration problem** rather than a product bug, and creates a
narrow candidate branch in the canonical upstream package. It runs normal
quality checks and requests trusted baseline/candidate evaluation.

- One candidate per hypothesis and one draft PR per candidate.
- Never auto-modify authority policy, lease/ownership fences, evaluator
  baselines or fixtures, required workflows, review fresh-context rules,
  or quality thresholds. Escalate such changes to the user.
- Never copy private product issue text or user data into the public shared
  package. Do not publish aggregate source details without permission.
- The proposer may **not** approve, merge, label its own PR independently
  verified, grant production privileges, or make itself a required reviewer.
- Any change to the candidate SHA requires a new independent final-head
  review and fresh evaluation; previous receipts become stale.

## Independent PR gate

`Contract replay` CI uses the trusted evaluator/suite from the base
branch, and the precise base and head SHAs in three clean checkouts on an
unprivileged runner. A passing result is one input to review, **not** a
promotion decision. Protect the workflow and required check with GitHub
branch protection outside the proposer agent's write privileges. The Pi
agent must use credentials that lack bypass/merge permissions to enforce
this separation technically, not just through prompt instructions.

## What remains to reach unattended self-improvement

A separate scheduler and durable supervisor should start bounded improvement
runs, measure outcome and cost against end-to-end coding tasks, compare against
held-out cases, and manage safe retries and escalation. This phase provides the
**evidence-to-draft** path and independent contract replay infrastructure,
not hands-off acceptance or deployment.
