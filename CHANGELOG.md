# Changelog

## Unreleased

## 0.5.21 - 2026-12-10

- Fix browser review on a headless Linux host whose browser is hosted by a connected desktop (Orca 1.4.302 bridge). That runtime refuses `orca tab list --worktree all` with `desktop_browser_bridge_out_of_scope`, so every send/read/wait/delete and `review-diagnostics` failed with `TAB_LIST_FAILED` although the browser worked. The adapter still tries `all` first and, only on that refusal, lists `--worktree current`; any other failure stays fail-closed. A page owned by another worktree then reports `PAGE_NOT_FOUND` with a hint to run from its workspace (a coordinator cannot discover a worker's tab through the bridge). `review-diagnostics` reports `tabListScope`.
- Add `docs/troubleshooting.md`: after an Orca upgrade the desktop does not update a headless server by itself; update it from the desktop (Settings → Remote Orca Servers → the server's “…” → Update Orca, using Update anyway if it cannot tell whether chats are active). Documents the symptoms, verification commands and why not to hand-start a server. Skill and README text note the bridge scope.
- Adopt native Orca capabilities (see `docs/native-alternatives.md`): `review-diagnostics` reports runtime `capabilities` and `browserIdentity` with update advice; `verify-head` and `merge` mirror `in-review`/`completed` and the linked PR into the Orca board as best-effort `workspaceMark` evidence (never a comment, never a verdict change); `resume-report` adds `nativeWorkspace` from `orca worktree ps` (no prompts or messages, informational only); optional `review.profileId` selects a browser profile for `review-open` and refuses when a desktop owns profiles.
- Address independent review of PR #38 (ChatGPT, REQUEST_CHANGES on 07d42bc): best-effort native calls (`worktree set`, `worktree ps`) now have an 8 s timeout and report `ORCA_SET_TIMEOUT`/`nativeWorkspaceError` without changing the guarded result; the board update re-checks the issue lease immediately before writing and skips with `LEASE_NOT_HELD` (the remaining race around the external call is documented, not closed); a successful `worktree ps` with an unexpected shape is reported as informational `nativeWorkspaceError`, distinct from a valid empty list; and every `review-*` command accepts `--workspace PATH` (a worktree of the same repository) so browser calls run in the workspace Orca scopes the bridge to, while guard state stays with the main checkout. The earlier "run from the owning workspace" advice was wrong because the adapter always ran in the main checkout.
- Follow-up to the second independent review of PR #38: the board update now re-checks the issue lease *after* worktree discovery and immediately before the write (a lost lease returns `LEASE_NOT_HELD` and Orca is not called), and `stillHolds` is mandatory (`LEASE_CHECK_REQUIRED`). Because Orca offers no conditional workspace update, the board is documented as an advisory, eventually consistent projection rather than a fenced record. `--workspace` is now canonicalized with `realpath` and must be the root of a worktree of this repository (`WORKSPACE_INVALID` for missing, relative or nested paths; `WORKSPACE_NOT_OF_REPO` otherwise), and the canonical root is what Orca receives. Native `worktree ps` rows are normalized field by field, so a wrongly typed field becomes null instead of data or an exception. The bounded executor is exported and tested against a real timed-out subprocess.
- Harden submission identity after a third independent review of PR #38. The renderer-normalized evidence no longer deletes arbitrary whitespace (which merged different requests such as "issue 12 34" and "issue 1234"); it now only undoes observed rendering (paragraph breaks, line breaks around links, spacing next to brackets and punctuation), so word and number boundaries are preserved. A first request is only accepted when its recorded intent started on the project landing page, and a click that reports a browser error never confirms a first request (a conversation that merely contains the same text could predate the attempt); it returns `SEND_UNCONFIRMED` with the observed URL and leaves the intent `attempted`. The disabled-Send check now runs with the draft filled (an empty composer's disabled Send is normal and filling is what enables it), with an early refusal only for a positively identified page load error. The click-error evidence field is now `draftMatchesRequest` (the exact request, not merely non-empty text), browser transport calls are bounded (20 s) with an overall confirmation deadline so a hung bridge cannot stall a guarded receipt; and "new since" is proved by the prompt's stable per-message id (`data-accepted-prompt-id`), not a rendered count — ChatGPT virtualizes long conversations, so only rendered turns are in the DOM and a count can change without any new submission (observed live: an intent recorded `beforeCount: 2` while the page rendered two prompts). The rendered count remains the fallback only when no id is available.
- More send evidence, from a live attempt where ChatGPT's project page loaded without its chat list: a disabled Send is now refused before filling or clicking (`SEND_DISABLED`, with the page's load-error marker), a missing composer reports `pageState.loadErrors` (`COMPOSER_MISSING`), and a click that reports a browser error is first reconciled by bounded read-only re-reads (a delivered message is confirmed in the same call) and otherwise returns `SEND_UNCONFIRMED` with `evidence` (`clickError`, `draftIntact`, `sendDisabled`, `loadErrors`). A send intent written by an older build (no whitespace-insensitive hash) no longer blocks sequencing forever: `review-send --prior-message-file FILE` proves the baseline from the exact earlier request, and without it the refusal is the explicit `SEND_PRIOR_INTENT_LEGACY`.
- Add the opt-in `review.allowOutsideProject` fallback for a ChatGPT project view that will not load (observed live: "Could not load project chats", Send disabled, so no project review chat could be created). When enabled, `review-open` opens a plain `chatgpt.com` chat, and `review-send`/`review-read` accept it; every receipt and the durable send intent record `outsideProject: true`, so a verdict is never presented as coming from the project. A different project's chat is still refused, an outside intent never confirms a project conversation (or the reverse), and `review-delete` stays project-only.
- Document two page states seen live with the desktop bridge: a new chat can inherit an unsent draft (the adapter refuses with `DRAFT_NOT_EMPTY` rather than overwriting it), and Send can stay disabled with the request in the composer when the ChatGPT client is not accepting input (`SEND_DISABLED`, nothing clicked).
- Stop refusing to send from a project page merely because its chat list failed to load. Verified live on Orca 1.4.302: a project landing page showing "Could not load project chats" still created a new conversation and answered. The page state is still reported (`pageState.loadErrors`) and `COMPOSER_MISSING` still names it, but the hard gate is now the enabled Send with the draft filled, which is what actually failed during the outage.
- Review instructions: the request must not contain the diff or source. The reviewing ChatGPT reads the pushed GitHub PR itself (it confirmed head SHA, CI and file contents from the PR URL in the PR #38 review). `orca-flow`, the delegated-review template and `browser-review.md` now say so and give the follow-up rule; the delivery-evidence anomalies seen in that review are fixed or documented (next entry).
- Fix `review-send` delivery evidence against the current ChatGPT layout (found while reviewing PR #38; the request had been delivered but both `review-send` and `review-reconcile` refused): the new virtualized-turn layout has no `data-message-author-role`, so the prompt is now also read from `data-accepted-prompt-id`; `review-send` re-reads read-only for a bounded time after Send instead of judging the transient `chatgpt.com/c/local-chatgpt:…` URL once, and a page that never settles is reported as `SEND_UNCONFIRMED` (cause `WRONG_PROJECT`, 'may have been delivered, do not resend') rather than `WRONG_PROJECT`. A request longer than ~10 KB cannot be hash-confirmed because ChatGPT clamps the displayed message.
- Add `docs/native-alternatives.md`, the audit of this package against native Orca (verified `orca worktree rm` behavior, features kept and why, and native capabilities not yet used), and a `AGENTS.md` native-first rule requiring that check before any add, change or removal.

## 0.5.20 - 2026-12-09

- Make a learning identity mismatch visible. A real repository staged a handoff under `learning:1343:task_…` but recorded the terminal outcome as `fleet-1343-merge`, so the handoff's blocker and lesson were never linked to the merged outcome and stayed `pending` forever. `orca retrospective` now adds an `identityWarning` (`UNRESOLVED_HANDOFF_OTHER_RUN_ID`, listing the orphaned ids, capped at 8) to the receipt when the same issue has a handoff under a different run id with no terminal record. It is informational and never refuses a capture, because a truly new attempt legitimately gets a new id. The retrospective reference now states that a terminal packet must reuse the handoff's `runId`.

## 0.5.19 - 2026-12-09

- Fix every browser review command (`review-open`, `review-send`, `review-delete`) failing on Orca 1.4.261 with `Unknown flag --expect-url for command: snapshot`. `snapshot` is read-only and does not accept `--expect-url`, so the adapter no longer passes it there; `eval`, `fill` and `click` keep the exact-URL guard, so a navigation after a snapshot still fails closed before any action.

## 0.5.18 - 2026-12-09

- Fix host admission being too narrow (reported on a real 7 GB host: 4.2 GB RAM available, low CPU, nothing running, yet every launch queued because swap was 63% used). Swap fullness is no longer a default queue reason: cold pages parked in swap cost nothing while RAM is free. The thrashing signal is now memory pressure (Linux PSI `/proc/pressure/memory` `some avg10`, default limit 10%); when PSI is unavailable it is unmeasured, not assumed. Swap fullness queues only when the operator opts in via `admission.maxSwapUsedFraction` and available RAM is also under twice the need. Add an `admission` block to `orca.config.json` to tune the memory, load, pressure and swap limits; it is honored by `orca admission`, `fleet-start` and the dispatcher. Measured pressure and swap are reported on every verdict.

## 0.5.17 - 2026-12-09

- Fix a coordinator misrouting seen in a real repository: asked to "fix" a failing PR, the coordinator tried to make the change itself, then reported it was "awaiting coordinator edit access" and blocked on a `failed`/`unverifiable` dispatch. `orca-flow` now has an explicit section: an operator fix request is routed to the existing worker as a repair brief (never a coordinator edit), considering every dispatch on the Task and worktree, briefing a live-idle or unverifiable-but-reachable worker with native `send` after `worker-read`, retrying the same Task only for a proven-exited worker, and otherwise reporting the blocker with operator options (native release/abandon where Orca authorizes it, their own edit, or the scoped override). `orca resume-report` now lists `worker-read` and the `send` route for an unverifiable worker.

## 0.5.16 - 2026-12-09

- Fix `orca register-existing-runs` failing with an opaque `REGISTER_FAILED` on a real repository. A run id shared by several issues (older fleets reused the fleet-wide id) violated the learning store's primary key and aborted the whole backfill. Shared ids are now skipped with a stated reason and reported by the pilot report as unregisterable, unique runs still register, the backfill is one transaction (nothing is left half-registered), and any real failure now carries a sanitized `reason`. `finalize-learning` failures also carry a reason.

## 0.5.15 - 2026-12-09

- Fix the pilot report's blind spot reported from a real repository: guard runs claimed before automatic registration existed (or through another path) were invisible, so `run-registration` read 0 while the lease store held real runs. The report now shows how many guard runs exist and how many are unregistered, and shows the installed package version. Add `orca register-existing-runs` to backfill those runs from the lease store with package version `unknown` (nothing else is invented), after which `orca finalize-learning` can capture their verified merged or failed outcomes. Clarify that verify receipts are written only by a successful `orca verify-head` on 0.5.12 or later; a failed, timed-out or out-of-memory gate records nothing and earlier runs cannot be backfilled.

## 0.5.14 - 2026-12-09

- Add read-only `orca pilot-report` (Pi and Claude adapters) and the `orca-pilot` skill so an operator no longer has to remember the evidence-gathering checklist. The report reads durable state only and lists ten evidence items (run registration, terminal coverage against at least 20 runs at 95%, usage, experiment, hypothesis cycle, admission, recovery, resource custody, delivery receipts, fleet control) as done, partial or missing, each with its exact next step; `pilotSuccessClaimable` is true only when the terminal-coverage bar is met. It never creates a learning database, starts anything or authorizes anything. The skill performs only safe read-only steps itself, guides real delivery work without fabricating runs, and stops for the operator on budgets, human decisions and usage receipts.
- `orca admission` now appends a bounded record of each successful real measurement (`admission-log.jsonl`), used only as pilot evidence and never to decide anything; unmeasurable hosts are not recorded.

## 0.5.13 - 2026-12-09

- Add `orca supervise-unit --issue N --owner O --run R [--every-min M --ttl-min T]` (#25): renders, never installs, a reviewable systemd user service and timer for one `orca supervise` wake. Inputs are validated against directive injection and unsafe paths; the interval must stay inside the lease TTL. The native event subscription, blocker notifications, an explicit host/session registry and live crash/restart/long-wait proof for #25 still need a real Orca host.
- Wire durable checkpoints into recovery (#31): `orca resume-report` now includes a read-only `checkpoint` verdict, and the flow and fleet skills tell workers to save `auto checkpoint-write` snapshots at milestones and before asking or handing off. The live fresh-session recovery demonstration for #31 still needs a real run.
- Add `learn knowledge-query [--owner O --category C --include-stale true]` (#16/#18): a lazy lookup of references to `validated` hypotheses only (approved/adopted entries are labeled not-guidance, everything else is never returned, entries older than 180 days are hidden by default), with no instruction text copied so no competing copy of guidance exists.

## 0.5.12 - 2026-12-09

- Complete the typed delivery operations of #24: read-only `orca preflight --issue N` (config, gate, pause, clean checkout, open issue, next operation), `orca review-authorize` (an exact-head review outcome bound to the live lease, idempotent, recorded not verified), durable `verify` receipts written by a successful `orca verify-head`, and opt-in `orca merge` (`delivery.mergeEnabled`, default off). The merge requires a live lease, no pause, an eligible open non-draft PR, a verify receipt and an APPROVE authorization for the PR's exact current head, and passing required checks; it writes an intent receipt, merges with `--match-head-commit`, confirms on GitHub, is idempotent, and reconciles an interrupted attempt from GitHub instead of re-merging. A later commit invalidates both receipts. Simulated GitHub only; the trusted authorization boundary (#6), live concurrent-coordinator proof and independent exact-head review remain open.

## 0.5.11 - 2026-12-09

- Add `orca fleet-start --issues N,M --plan-id ID --owner O --run-prefix P` (#29): an explicit, plan-bound wave start that re-runs the fleet preflight, refuses a stale plan, a dispatch pause, an unready wave or a constrained host, then claims every issue lease all-or-nothing as `P-<issue>` (releasing only its own earlier claims on a refusal) and registers learning runs like an installed-CLI claim. It starts no worker and waives no gate. Remaining for #29 needs a live host or the native panel: permission, disconnect/reconnect, concurrent-coordinator behavior against Orca, and scope-bound founder approval (#6).

## 0.5.10 - 2026-12-09

- Enforce the fenced `review-browser` grant in every `orca review-*` command (#28): a supplied `--grant-token/--grant-issue/--grant-owner/--grant-run` is verified against the exact holder, token and live lease before the browser is touched (`REVIEW_GRANT_INVALID` otherwise) and re-checked afterwards (`grantStillHeld`); `resources.requireReviewGrant: true` makes it mandatory (`REVIEW_GRANT_REQUIRED`). Default behavior is unchanged. Remaining for #28 needs a real environment: native resource primitive check, real multi-process contention and independent review.

## 0.5.9 - 2026-12-09

- Add pre-registered experiment tooling (#17): `learn experiment-register|experiment-result|experiment-analyze` seal hypothesis, primary metric, minimum improvement, non-regression criteria, planned pairs, pinned SHAs/fixtures/models/seed and budget approval before results; record immutable per-pair outcomes (order, failures, timeouts, null-as-unknown metrics, safety counts); and report completion including failures, a seeded bootstrap interval and a verdict. Verdicts never promote; unknown safety is never safe; unapproved live-agent budgets and extending past the plan are refused. Contract replay is labeled as not agent execution.
- Add the improvement-hypothesis lifecycle (#18): `learn hypothesis-propose|advance|measure|show` with stable deduplicated ids, append-only history, verdict-gated transitions, exact-head invalidation on re-evaluation, a recorded (not verified) human decision from a non-proposer for approval/adoption, and post-adoption cohort measurement against the declared baseline version with sample sizes and confounders, flagging `validated` or `rollback-needed` without rolling anything back. Both are tooling only: no experiment was run and no hypothesis went through a real cycle, so #17 and #18 stay open for the paired live run and a real evidence-originated cycle.

## 0.5.8 - 2026-12-09

- Add `learn usage --input FILE` and a `usage` section in `learn report`: immutable, bounded, receipt-backed usage facts (role, provider, model, tokens, cost kind) for registered runs in the existing learning database. Unknown stays `null`; billed and estimated dollars are separate; subscription and unknown-cost records cannot carry dollars, so subscription usage is never priced; unregistered runs, free text, conflicts and more than 200 records per run are refused; coverage shows runs without usage as unknown. Visibility only: it authorizes no spend or model change. First slice of #32: simulated records only. Nothing collects usage from Orca or providers automatically yet, so no live fleet demonstration, no gate/review/queue duration breakdown, no baseline/candidate comparison, no native panel and no installed-version correlation beyond existing cohorts were done, and #32 stays open.

## 0.5.7 - 2026-12-09

- Adopt draft PR #13 (local telemetry, run registration, provenance and observation coverage) by merging its head `ab2041b` into current main (reviewed for drift and safety by conflict resolution and the full suite, not by an independent reviewer) and resolving drift: unified storage with the shared retrospective, one `openLearningDb` (5 s busy wait for explicit learning commands, 250 ms for best-effort telemetry), a `withinTransaction`-safe run-conflict check, and one disposition vocabulary (confirmed, fixed, open, disputed, retracted, downgraded, unspecified) with disputed and retracted findings excluded from recurrence. Its original entries follow.
  - Add explicit `learn start` run registration with installed package version, workflow and review mode; report registered-run observation coverage, unknown provenance, outcome cohorts and sample counts for measured delegation metrics.
  - Add opt-in, repository-local guard-command telemetry (`learning.captureCommands`), capped at 10,000 retained events per repository. Capture only allowlisted command/result metadata and measured durations; preserve guard receipts and exit codes even when telemetry persistence fails. Successful claim/adopt receipts register unknown-mode runs automatically.
  - Add optional review finding dispositions. Retractions remain visible in disposition totals but are excluded from recurrence proposals and packets; downgraded findings use their reported final severity. Migrate legacy rows as `unspecified` without rewriting immutable evidence.
  - Document privacy boundaries, incomplete capture, explicit browser correlation and measured rather than inferred delegation outcomes. No raw transcripts, command output, central telemetry or automatic policy changes.
- Register issue-runs automatically on every successful `auto claim` (id, issue and installed version only; independent of `captureCommands`; adoption does not register a second run).
- Add `orca finalize-learning [--issue N]`: deterministic, idempotent outcome capture for registered unobserved runs from a single merged PR (re-verified by the shared capture) or a guard-FAILED run; PARKED/EXPIRED/COMPLETE-without-merge, ambiguous, unreadable, superseded and uncorrelated runs stay unknown. Run it on every dispatcher wake (`learningFinalize: false` disables) and before teardown inside `orca cleanup`, which refuses only when no durable retry record exists. Evidence only: it never changes authority, leases, reviews or merges. Part of #16: no live pilot of at least 20 terminal runs, no coverage figure, no token/cost attribution, no versioned knowledge-record schema and no independent exact-head review yet, so #16 stays open.

## 0.5.6 - 2026-12-09

- Add durable worker continuation checkpoints outside tracked product files: `auto checkpoint-write|checkpoint-read` and read-only `orca checkpoint-reconcile --issue N` (Pi and Claude adapters). Writes need the live lease holder, the exact confirmed active dispatch and bound Task (a provisional binding or superseded dispatch is refused) and an optional `--expect-seq` against stale writers; the guard measures head, branch and dirty paths itself, allowlists and bounds fields (16 KB), rejects credential-looking content, and stores atomically with a sha256 integrity check. Reconciliation compares Git ancestry/dirty state, Task, dispatch, pending question, external operation, held resources and validated head, returning `SAFE_TO_CONTINUE`, `RECONCILE_FIRST` or `DO_NOT_REUSE` plus what to preserve; it restarts and sends nothing and never treats a file as completion or predecessor exit. Extends the conditional TASK.md protocol in `worker-continuation.md`. First slice of #31: simulated tests with real Git worktrees only; no live abrupt-exit recovery with a fresh agent session, no native pending-question/task state cross-check, and no skill-level automatic write wiring were done, so #31 stays open.

## 0.5.5 - 2026-12-09

- Add read-only, Linux-only `orca admission --kind worker|gate|install [--issue N --min-mem-mb M --max-load-per-cpu L]` (Pi and Claude adapters): measured `/proc` memory, load and swap, a tighter cgroup v2 limit, and held `gate:*`/`install:*` resource grants yield `ADMIT`, `QUEUE` (reasons, holders, wait time from the first queued moment) or `REFUSE` (can never fit, unsupported platform, or unmeasurable host: fail closed). Add opt-in dispatcher `minAvailableMemMb` (default off) that reports `HOST_CONSTRAINED` instead of starting workers. It never stops, kills or throttles running work, never replaces the concurrency caps, grants, review or CI gates, and is not authority. First slice of #30: thresholds are conservative defaults, not benchmarks; no safe-concurrency/OOM/partial-install measurement on a disposable host, no consumer gate-wrapper verification and no native scheduling capability check were done, so #30 stays open.

## 0.5.4 - 2026-12-09

- Add read-only `orca fleet-preflight --issues N,M [--expect-plan-id ID]` and revision-checked `orca fleet-control --action status|pause|resume --expect-revision N --by NAME` (Pi and Claude adapters). Preflight reports per-issue dependencies, in-wave ordering, fresh-start eligibility, a three-issue wave cap and a stable plan id so a stale client view is detected; it never authorizes. Control pauses or resumes only new dispatch through the existing `PAUSED` file, refuses stale revisions and a concurrent writer, appends a receipt log, reports out-of-band changes as inconsistent, and states that no worker is stopped, deleted, merged, started or retried. First slice of #29: no native panel, no explicit start operation (claim/dispatch stay as they are), founder approval remains the existing `auth-check`/`founder-resume` flow (#6 untouched), and only simulated tests cover it.

## 0.5.3 - 2026-12-09

- Add fenced, non-blocking resource grants in guard state (`auto resource-acquire|check|release|adopt|reclaim|status`, Pi and Claude adapters) for the shared review-browser slot and expensive gate/install operations. A grant binds exact issue/owner/run/dispatch/host/operation to a monotonic fence token and requires a live lease to acquire; double grants and stale or mismatched releases are refused; adoption moves grants to the adopting run under a new token; a timeout or lapsed lease never releases, and reclaim without the holder happens only when the holder run provably no longer exists (otherwise `OWNERSHIP_UNCERTAIN`). Acquire never waits, so grants cannot deadlock. First slice of #28: no native Orca resource primitive was verified (guard state used), `orca review-*` and gate commands do not yet enforce the grant, cross-process contention relies on SQLite `BEGIN IMMEDIATE` and is covered only by simulated/same-process tests, and live multi-coordinator proof plus independent exact-head review remain open.

## 0.5.2 - 2026-12-09

- Add single-shot `orca supervise --issue N --owner O --run R [--ttl-min M]` (Pi and Claude adapters) so renewal can run on the execution host from a timer instead of LLM polling. It renews at most once, only for a confirmed native binding whose worker Orca proves live in a worktree on this host, with a fenced owner/run identity, TTL capped at 60 minutes and an 8-hour custody ceiling from the binding. It refuses on pause, lapsed/foreign/terminal lease, missing or provisional binding, unreadable/unlisted/unverifiable/exited worker, wrong host and ceiling; it never revives, adopts, unbinds, releases or transitions. Idempotent under duplicate supervisors; adoption or handover fences a stale one. First slice of #25: simulated tests only. Native event subscription, blocker notifications, installing the timer, and live crash/restart/long-wait proof remain open.

## 0.5.1 - 2026-12-09

- Add read-only `orca next-action --issue N` (Pi and Claude adapters): reduces the resume report to a closed typed operation (`CLAIM_AND_LAUNCH`, `ADOPT_AND_*`, `RECREATE_WORKTREE`, `CLEANUP`, `WAIT`, `INSPECT`, `STOP`) with required authority and observed lease/dispatch/head identity. Unknown or unreadable state maps to `STOP`; an expired run is adopted, never claimed over; no merge operation exists and the verdict is not authority. First slice of #24 (typed operations); preflight, handoff validation, guarded merge and idempotent receipts remain open, and only simulated tests cover it, not a live Orca run.

## 0.5.0 - 2026-12-09

- Restore one shared, automatically invoked skill-level learning retrospective contract for flow and each fleet issue: pending implementation handoffs, verified terminal completion before evidence teardown, stable identity across adoption/retry, measured-only metrics, sanitized findings/dispositions, facts versus hypotheses, and honest failure/recovery reporting. Do not ask operators to run learning manually.
- Add proposal-only `auto retrospective --input FILE` through both installed guard adapters. Persist immutable, fsynced repository-scoped retry packets before SQLite access; atomically record terminal observations and compact retrospective metadata, support idempotent restart, reject conflicts, and automatically return bounded recurrence/proposal analysis or insufficient evidence. Keep full evidence in the durable packet and bound visible receipts for adapter limits.
- Verify merged captures against GitHub's exact PR head, repository/default-branch target and merge SHA. Label other terminal outcomes coordinator-attested, not independently verified. Add abandoned outcomes and retain disputed/retracted claims outside recurrence. Never change delivery authority, worker lifecycle, lease custody or cleanup eligibility through learning.
- Ignore machine-local Claude settings explicitly so clean replay evaluation does not depend on the user's global Git ignore; retain the private settings file untouched.
- Add synthetic persistence, crash/rollback, isolation, retry, disputed-review, unknown/zero metric and no-new-lesson regressions, plus real subprocess CLI/MCP routing tests. This does not prove a live controlled flow/fleet pilot, complete coverage or deterministic lifecycle hooks; #15 remains open for completion evidence, and #16/draft #13 still require reconciliation and authoritative automatic ingestion.

## 0.4.16 - 2026-12-09

- Add an explicit operator-directed exception procedure for named delivery gates, scoped to one action, repository and exact head/base. Keep normal guard behavior unchanged; preserve custody, revision identity, platform permissions and the improvement proposer's draft-only boundary. Report waived checks honestly rather than manufacturing passing review or verification receipts.
- Add config-independent, read-only `delivery override-plan --input FILE` preparation for PR merges and direct fast-forwards. Validate bounded strict requests, clean checkout, repository/default-branch identity and current remote revisions; emit a short-lived approval request, never an authorization token or automatic merge.
- Route flow/fleet skills and repository policy to the shared exception procedure, with focused regressions for malformed requests, stale evidence, non-waivable safeguards, sanitization and config-independent CLI behavior.

## 0.4.15 - 2026-12-09

- Remove the eleven vendored native Orca discovery stubs that duplicated Orca's global skills. Keep package-owned delivery skills in `skills/`, ignore generated repository-local stubs, and document single-source discovery and safe collision recovery without editing consumer installations.
- Add a regression check against tracking local discovery copies that reintroduce native or package skill collisions.
- Begin #22 with an installed-runtime architecture ADR and an opt-in read-only native worker probe. Feature-detect workspace/agent reads, pin captured context and return sanitized diagnostic counts with explicit unknown states and no delivery authority. Include focused simulated-host regressions; live worker approval/invocation and independent review remain outstanding, so #22 is not complete.

## 0.4.14 - 2026-12-08

- Let the coordinator select the worker model: replace "never invent a model / omit `--model`" with hard rule 6, "choose models only from the available list". Selection must use an exact `provider/id` from `orca_worker_model({ action: "available" })` (or omit `--model`); user-named models still override; vendor names are never expanded from memory; the pick and reason are recorded; a rejected model is retried at most once with a different listed ID. Guidance covers picking strong coding models for implementation and avoiding weak/compat-limited defaults. Update flow, fleet, model-control and the skill tests.

## 0.4.13 - 2026-12-08

- Add `worker-environment` guidance for coordinators and workers (stop on broken tooling instead of substituting, no hand-started unbound workers, cap concurrency to host memory, serialise gates, merge-order by blast radius, environment blockers are not product results) plus a worker-brief checklist. Add hard rule 6. Link from flow and fleet skills. Repositories keep their own bootstrap and lock scripts.

## 0.4.12 - 2026-12-08

- Discover review tabs with `orca tab list --worktree all` instead of the caller-worktree default. Coordinators can now find an exact worker-owned page during review send/read/wait and guarded deletion; page-id, configured-project and first-message checks remain unchanged. Review-tab creation stays anchored to the main checkout.
- Pin composer fills, send clicks and destructive chat-deletion clicks to `--page` explicitly, so discovering a page in another worktree cannot redirect an action to the caller's active tab. Document global discovery versus ownership in flow/fleet review guidance; global visibility never permits unrelated-chat reuse or bulk cleanup.
- Add read-only `review-diagnostics [--page PAGE_ID]` and `review-reconcile --page PAGE_ID --message-file FILE` to both installed guard adapters. Diagnostics separates runtime/local-backend warnings from actual page reachability and self-reported browser metadata; it does not assume the worker's host owns the browser. Honor `ORCA_CLI_COMMAND`, avoid desktop tab switching/focus and pin sensitive reads/fill/send/delete with exact-URL guards, failing closed when unavailable.
- Persist hash-only send intent and a structured user-message baseline before Send, serialize per-page sends, and reconcile visible submission after transport loss instead of clicking twice. Preserve unrelated drafts and uncertain state; crash locks never expire automatically. Confirmed submission is not review approval, and native lease, review-slot, chat-record and exact-head acceptance rules remain unchanged. Document cross-host routing and operator-led recovery without installing a browser or changing login/profile settings.
- Add regressions for worker-only tabs, decoy/missing pages, wrong-project refusal, URL navigation races, unsupported guards, pinned send/delete actions, ambiguous send recovery, duplicate/concurrent requests, structured message evidence and read-only cross-host diagnostics.

## 0.4.11 - 2026-12-08

- Add a shared worker continuation protocol to flow, fleet, recovery, harness migration and model-control guidance, and embed the canonical protocol in generated self-contained Task specs. An existing designated `TASK.md`, when present and safe to use, preserves assignment, progress, exact-head/dirty-state test evidence, pending questions, resources held and explicit next-action ownership. Missing, unrelated or unwritable files fall back to native handoffs; no task file is created automatically.
- Prevent procedural coordinator/worker circular waits: workers ask through native messaging and yield; coordinators service known questions and review-slot requests before waiting for completion, identify human/external blockers, and reconcile uncertain delivery instead of duplicating continuation. Checkpoint requests do not require full completion, and proven-exited workers do not have to acknowledge a handoff. Resource release still requires explicit confirmation or proven stop, never silence or timeout.
- Require fresh sessions to reconcile checkpoints with Git, native questions and completion evidence without transplanting transcript boundaries, discarding inherited edits, reopening completed work accidentally or bypassing lifecycle, lease, authority, breaker and fresh-review gates. This is a skill/brief protocol, not runtime deadlock detection or a fix to Pi transcript restoration. Add delivery and safety-contract regressions.

## 0.4.10 - 2026-12-03

- `launch-check` no longer reports `DUPLICATE_TASKS` for a Task the coordinator closed as `completed` natively (for example a superseded duplicate whose only worker had failed). Native Task status now overrides the dispatch-state heuristic when more than one Task looks unfinished; if Task status cannot be read the check stays blocked. An `unverifiable` worker still blocks as `EXISTING_WORKER`: only an explicit `liveness: exited` proves exit.

## 0.4.9 - 2026-12-03

- Add the read-only `orca review-check` guard (Pi and Claude adapters). It proves ChatGPT review is ready (configured project page, logged in, composer present), closes its probe tab and creates no chat, returning `ok: true, ready: true` or a refusal code. Fleet and flow preflight now require it instead of the vague "confirm browser automation is available". A coordinator had refused to start a fleet after reading unrelated Orca status signals (`desktopWindowStatus: blocked`, `browser identity` unsupported, `tab profile list` unavailable from an SSH/headless host, a tab with `loaded: false`) although review worked. The skills now say that only `review-check` refusals are browser blockers and that those signals are not evidence either way.
- Fix the worktree-creation command in both skills: `worktree create` requires `--name`, and `--retry-launch` only works with `--agent`, which would launch an agent outside `worker-start`, so it is no longer part of the command. Ambiguous creation is resolved by inspecting `worktree list` and reusing the exact worktree.
- Add regressions for `review-check` (ready, closes its probe tab, no fill/click, fails closed) and for the skill wording.

## 0.4.8 - 2026-12-03

- Document the Claude Code install explicitly. A project can list the plugin under `enabledPlugins` while it is not installed (`claude plugin list` shows no entry, `installed_plugins.json` is empty), in which case the `orca-fleet`/`orca-flow` skills and `orca_guard` silently do not exist and the coordinator cannot even read the instruction to confirm the guard. `docs/installing.md` now gives the install command, the verification steps (`claude plugin list`, `claude plugin details`, `orca_guard` visible after restart) and states that enabled is not installed.
- Declare `author` in `.claude-plugin/plugin.json` (removes the validator warning). `version` stays intentionally undeclared so Claude updates track the git commit.

## 0.4.7 - 2026-12-01

- Fix `worktreeKey` (used by `launch-check` and `WORKTREE_IN_USE`): resolve the original pathname with the OS's symlink semantics (`realpath.native`) before falling back to textual normalization. Collapsing `..` first treated `/link/../x` as the parent of the link instead of the parent of its target, so one live worker could be missed and two different checkouts could compare equal. Added a real-symlink regression.

## 0.4.6 - 2026-12-01

- Harden launch and recovery for weaker coordinator models. A coordinator on a small model answered a failed `agent_readiness` start by creating five Tasks for one issue, guessing flags, bypassing orchestration with `orca agent launch` and inventing model IDs, which put several agents into one worktree. Both skills now open with seven short non-negotiable rules, with the full text in `skills/orca-flow/references/hard-rules.md`: run only written commands, ask the guard before every launch, one issue is one worktree/Task/live worker, a failed start is not a dead agent, never guess flags, never invent a model, and at most two attempts before reporting.
- Add the read-only `orca launch-check --issue N [--worktree SELECTOR]` guard (Pi and Claude adapters). It reads every `worker-list` page and returns `ALLOW` or `BLOCK`: a live, ready or unverifiable agent (including a "failed" start that still owns a live agent), a second Task for the same worktree, an already-succeeded Task, a worktree bound to another issue, or an unreadable/endless list all block. The only permitted relaunch is a same-Task `--retry-of` of the newest dead dispatch. It reads every Run (the caller's terminal binding is dropped and the receipt's `scope.source` must be `all`), accepts only an explicit `liveness: exited` as proof of exit, compares worktrees by canonical path (dot segments, trailing slashes, `id:`/`path:`/`<repo>::` spellings, symlinks), and counts only unfinished Tasks as duplicates so a legitimate native follow-up after a succeeded Task can still be retried.
- `auto bind-native` now refuses `WORKTREE_IN_USE` when another issue is bound to the same worktree, matching `id:`, `path:`, `<repo>::<path>` and bare-path spellings, so two issues cannot share a checkout.
- Model fallback: the policy now accepts only models that are *available* to this Pi's authenticated providers, not every catalogue entry, so a model the account cannot use (for example one rejected as `model_not_in_accessible_catalog`) can no longer enter an approved order. `orca_worker_model` gains a read-only `available` action (optionally per provider) to list exact IDs. A vendor name is never a model, and a provider rejecting a model is not a rate limit.

## 0.4.5 - 2026-12-01

- Require flow/fleet coordinators to attempt the next already-approved fallback model on eligible settled provider failures when native or installed Pi control supports it, rather than repeatedly asking for the same valid Run-scoped approval or leaving known workers paused because the inbox is empty.
- Use native worker `ask --options` for provider-blocker questions when tools are available; handle native escalations directly when a rate-limited worker cannot ask. After acknowledged selection, answer a pending question with `reply` or continue an escalation with `send`, never both; reconcile uncertain messaging before repeating. Routine approved fallback does not create a Task decision gate.
- Require acknowledged selection and refreshed custody/lease/authority before explicit native continuation. Report missing/exhausted approval and unsupported, busy or ambiguous control separately per worker; preserve next-only exact-model policy, no blind replay, and native lifecycle safeguards.
- Add regression coverage showing saved approval permits a rate-limit switch without another UI prompt, while a different Run, generation or coordinator still needs approval. The adapter remains model-only; no background fallback/retry engine or new provider defaults are added.

## 0.4.4 - 2026-11-30

- Complete the old-branch/worktree resume procedure: restoration and dependency setup must lead to an attached or confirmed-ready worker, a finalized guard binding and a continuation handoff, or an explicit launch blocker. Coordinators no longer implement, resolve merge conflicts or commit worker repairs themselves.
- Share resume guidance across flow and fleet, preserving existing branches/edits, native Run/Task lineage, liveness proof, same-Task retries, successful-task follow-ups, authority and exact-head review safeguards. Clarify that retries retain their Task spec and receive continuation context through native messaging.
- Fix automatic resume to use the discovered native worktree path and refuse missing/unreadable placement before adoption. Retry dispatches no longer create an unrelated native Run.
- Add regression coverage for resume guidance, non-legacy worktree placement, failed discovery and retry lineage.


## 0.4.3 - 2026-11-25

- Require user-facing package changes to include a version bump and versioned changelog before final review; document this for repository agents and the `orca-improve` proposer.
- Update Pi installation and update commands, explain pinned versus branch-tracking sources, and document when a release or restart is needed.
- Add an opt-in delegated review loop for `orca-fleet` (`skills/orca-fleet/references/delegated-review.md`): a worker runs fresh-review and repair rounds on its own exact head through the existing guard commands and hands the coordinator a short summary. The default coordinator-reviewed path is unchanged. The coordinator keeps the lease, authority checks, CI, `verify-head`, merge and cleanup, and accepts a verdict only from the recorded review chat on the exact head, with every reviewer dispute surfaced. No guard code, authority, lease or review-freshness rule changes.
- Add Pi-only `orca_worker_model` status/switch/result control for settled local supervised workers, using native Orca assignment/coordinator/custody evidence and Pi's public `setModel` API. No worker lifecycle, generic RPC, inference, request replay or retry engine is added.
- Ask for a user-approved exact model order when unset; `/orca-model-policy` replaces it in existing Pi session history, scoped to the native Run/coordinator generation. Pi's global defaults remain unchanged.
- Persist switch intent/receipts and compare session/old model before selection; reject stale/remote/non-Pi/busy targets and code/test/review failures. Ambiguous setter/transport outcomes require reconciliation, not blind replay.

## 0.4.2 - 2026-11-18

- Fix dispatcher auto-resume reading the stored `worker-start` receipt: it is the CLI envelope, so `dispatchId`/`taskId` live under `result`. A resumed record now carries the new receipt instead of the dead one, and an unconfirmed start is no longer rewritten as `started`.
- Fix `orca-fleet`: `worker-start` on an existing worktree must not pass `--name`/`--setup` (Orca rejects creation flags there), and `run-show` takes `--id`, not `--run`.
- Fix the readiness probe in both skills and `docs/installing.md`: `orca status --json`, not `orca runtime status` (not a command).
- Add a skills test that pins these native command and flag contracts.

## 0.4.1 - 2026-11-18

- De-duplicate against native Orca: `resume-report` prints Orca's own `next` for each worker instead of restating a recovery sequence, and names `run-use` as the native coordinator binding alongside `auto adopt` (the lease transfer).
- Dispatcher auto-resume counts attempts, not successes, and stops permanently when a start is refused, so it never retries past Orca's circuit breaker.
- Document the ownership boundary (Orca vs guard layer) in the README.
- Pin `jsdom` to `^29` and declare `engines.node >=22.13.0`: jsdom 30/31 demand Node `^22.22.2`, so consumer installs on 22.22.1 printed `EBADENGINE` warnings for a test-only dependency.

## 0.4.0 - 2026-11-18

- Add `orca resume-report --issue N`: a read-only join of lease store, Git, GitHub and native Orca that names the resume scenario and the commands for it.
- Add `auto handover` and `auto adopt`: fenced, audited transfer of an issue's run (including a native worker binding) to a new coordinator; keeps position, attempts and repair counters, does not inherit founder approvals.
- `resume-report`: recreating a worktree for an existing branch now always names `--base-branch`, because `--branch` alone makes a new branch from the default base and leaves the existing commits behind (verified on Orca 1.4).
- Add `auto unpause` (deprecated alias: `auto resume`) so the pause switch has a non-confusing name.
- Record the pre-expiry state of an expired run so adoption continues from it.
- Worker task specs can carry a resume preface (existing commits, uncommitted paths, PR, attempted findings).
- Dispatcher: opt-in `autoResume` retries a dead worker on the same native Task after adopting the run; the dispatch record carries the retry count.
- Add `auto review-record` / `review-forget` and list a lost coordinator's review chats in `resume-report`.
- Remove the unused `ensureWorktree` (raw `git worktree add`); worktree creation stays native.
- Fix dispatcher worker matching to Orca's real `worker-list` shape (`workspace`, `state`, `liveness`); `unverifiable` liveness is no longer read as finished, and the issue worktree is resolved through Git instead of assuming `.worktrees/`.

## 0.3.0 - 2026-11-15

- Move worktree, Task, worker supervision, retry, and cleanup lifecycle to native Orca CLI contracts.
- Add Pi and Claude MCP `orca_guard` adapters for repository leases, authority, repair, review, exact-head, and cleanup safeguards without a repository-local npm dependency.
- Add durable provisional/final native dispatch bindings and fail-closed native worktree discovery.
- Migrate the canonical flow/fleet skills and consumer installation guidance away from `npm run auto` / `npm run orca` wrappers.

## 0.2.1 - 2026-11-09

- Fix orca-flow skill: remove hardcoded Hockey ChatGPT project URL (now reads from config)
- Fix orca-flow skill: remove hardcoded "P1 first" priority order (now delegates to repository instructions)
- Fix orca-flow skill: correct repair status token from `ALREADY_RECORD` to `ALREADY_RECORDED`

## 0.2.0 - 2026-11-09

- Make `orca-orchestrator` installable as a Pi package with the canonical `orca-flow` and `orca-fleet` skills.
- Add the read-only `orca_status` tool and `/orca-status [issue]` command for Pi-native lease and run inspection.
- Keep repository CLI installation separate so CI and non-Pi harnesses can continue to use the same implementation.
