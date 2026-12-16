# Native Orca alternatives considered

Per the native-first rule in `AGENTS.md`: before adding, changing or removing functionality here, check
whether Orca already provides it. This page records the last audit so it is not repeated from scratch.
Audited 2026-12-10 against Orca app 1.4.302 (CLI help, `orca skills get orchestration`, upstream docs and
source at `github.com/stablyai/orca`). Re-check on every Orca upgrade; delete a guard here when native
Orca covers the safeguard it provides.

## Features checked and kept

| Area | Native counterpart | Why we keep ours |
|---|---|---|
| `cleanup` live-session refusal (`LIVE_SESSION`) | `orca worktree rm` | **Verified:** without `--force`, native removal *stops* running Orca terminals in the worktree instead of refusing (a `sleep` terminal was killed). Our `/proc` cwd scan refuses first and also sees non-Orca processes. |
| `cleanup` dirty-tree refusal (`DIRTY_WORKTREE`) | `orca worktree rm` | **Verified:** native also refuses tracked and untracked changes (generic `runtime_error` carrying the `git status` lines). Redundant for safety; kept for a stable error code and so nothing is stopped before the refusal. Candidate to drop if its code is no longer needed. |
| `cleanup` merged-PR requirement (`NOT_MERGED`) | `orca worktree rm --delete-branch` | **Verified:** native happily removes an unmerged worktree and preserves the branch (`branchDeleteOutcome: preserved`); it did delete a squash-merged branch. So native protects the *branch*, not the policy "only clean up delivered work". |
| `resolveIssueWorktree` (git-based) | `orca worktree show --worktree branch:<b>` | **Verified:** `branch:` is ambiguous across registered repos (`selector_ambiguous`) and covers only Orca-registered worktrees. Ours is scoped to one repository. |
| `admission` (memory/load/PSI for workers, gates, installs) | terminal-daemon spawn admission (token buckets, host pressure `ok/elevated/critical`) | Native admission paces automatic restores, resumes and automation spawns only; interactive launches are never throttled, gates/installs are not PTY spawns, and pressure is not exposed by the CLI. Re-check if Orca exposes it. |
| `checkpoint-*` | `orchestration task-update --note` | Native is a passive note (500 characters, active dispatch). Ours is structured, bounded to 16 KB and fenced by lease, dispatch and head/dirty state. |
| `supervise`, `supervise-unit`, `tick` | `orca automations` (cron, `--precheck`) | Every automation run launches an agent; there is no deterministic no-LLM wake. The lease being renewed is ours. |
| `fleet-control` pause/resume | native automatic-work pause | Native pause covers automatic restores, not our new-dispatch gate. |
| `learn` usage/cost | status-bar usage tracking | Native tracks provider quota/rate limits, with no per-issue attributable token/cost record and no CLI. |
| `verify-head`, `merge`, PR/issue reads | [Orca hosted reviews](https://orca.dev/docs/review/github), `orca worktree set --pr` | Orca links PRs and surfaces issues, checks, review and merge/queue UI. The installed CLI provides workspace metadata, not a policy-bound verify or merge receipt. The guard uses `gh` for fresh revision/check evidence and a head-matched merge. |
| Review browser flow | `orca tab`, `eval`, `fill`, `click` | Built on native page/URL-pinned primitives; guard-specific chat identity, exact-head evidence, and dead-holder draft provenance are ours. |

## Liveness and supervision renewal audit (0.6.2, issue #25)

Rechecked Orca **1.4.302** on 2026-12-11: `orca --help`, `orca orchestration --help` and `worker-list --help`,
`orca agent-context`, `orca status --json` (appVersion 1.4.302), `orca skills installed`, the bundled
`orchestration` and `orca-cli` guides, and upstream `skill-guides/orchestration.md`,
`docs/site/content/docs/cli/orchestration.mdx` and `src/cli/orchestration/workers/` (upstream main
`23191203ed970684d62eafb8226d429e6b89ed0e`). Native `worker-list`/`worker-show` `liveness`
(`live|exited|unverifiable`) is the only process proof, and Orca's guide says unverifiable liveness or silence
never proves exit or authorizes recovery. We therefore treat a missing or unrecognized `liveness` the same
way and no longer infer it from Task state. Native Orca has no concept of our issue lease, so renewing it
(`supervise`) stays ours; it calls native liveness and adds no worker/task state. Missing safeguard: Orca offers
no conditional/atomic operation joining its worker state to our lease store, so the lease is renewed under the
store's write lock with a fresh clock and current binding/pause/terminal/ceiling checks. The remaining
cross-system window (worker exits between the native read and the renewal commit) is bounded by the TTL and
is not atomic. Re-check on upgrade; drop this if Orca exposes a native fenced renewal or heartbeat.

## Interactive improvement eligibility audit (0.6.1, issue #39)

Rechecked Orca **1.4.302** on 2026-12-11: `orca --help`, `orca agent-context`,
`orca status --json` host capabilities, `orca orchestration --help`,
`orca skills --help`, `orca skills installed`, bundled `orca-cli` and
`orchestration` full guides, and upstream `skill-guides/orchestration.md` plus
`docs/site/content/docs/` index (upstream HEAD
`0ad62adcefda2688a25a6f7b3a8057c4cb64cc88`). No native command/schema or bundled
procedure provides repository-learning recurrence eligibility, missing-evidence
routing or hypothesis-ledger deduplication. Native lifecycle, workers and run
custody remain native; no scheduler or capture system is added here.
`learn eligibility` reads the existing local learning/hypothesis contracts and
writes only a bounded latest assessment receipt. Re-check this seam on upgrades;
replace it if native Orca supplies the same eligibility/provenance boundary.
No authority, lease, freshness, exact-head or evaluator safeguard was removed.

## Native capabilities adopted (0.5.21)

1. **Capability detection.** `review-diagnostics` now reports `capabilities` from `orca status --json`
   (`runtime.capabilities`): app version, install mode, the `browser.*` set, whether exact-URL guards,
   the desktop browser bridge and the client host are present, and advice. A server that predates the bridge
   is diagnosed with the supported fix (update from the desktop) instead of a generic tab-list failure.
2. **Board status and linked PR.** After a successful `verify-head` the issue worktree is marked
   `in-review` with `--pr`; after a confirmed `merge` it is marked `completed`
   (`orca worktree set --workspace-status/--pr`). Best-effort evidence for humans: failures are reported as
   `workspaceMark` and never change a verdict, and `--comment` is never set because it replaces a person's
   note. The lease is re-checked after worktree discovery and immediately before the write, but Orca has no
   conditional workspace update, so the board is an advisory, eventually consistent projection, never a fenced
   record. A custom board without these ids reports `updated: false`.
3. **Native workspace summary.** `resume-report` adds `nativeWorkspace` from `orca worktree ps --json`:
   board status, linked PR, live/unverifiable terminal counts and open agents (type, state, session id).
   Prompts, tool input and messages are never copied. It is informational: it adds nothing to `errors`,
   never changes the recommendation, and does not prove a worker exited.
4. **Browser identity and profiles.** `review-diagnostics` reports `browserIdentity`. **Verified on Orca
   1.4.302:** over the desktop bridge both `browser identity` and `tab profile` return
   `desktop_browser_bridge_not_forwarded`; they are desktop settings and cannot be changed from the host, so
   the report says so. Optional `review.profileId` passes `--profile` to `tab create` on hosts that control
   their own browser and refuses (never silently falls back) when the desktop owns profiles. That
   refusal path is mocked in tests; creating a profiled tab on a real bridge was not exercised.

## Review prompt rendering identity audit (0.6.3, issue #44)

Rechecked Orca **1.4.302** on 2026-12-11: `orca --version`, `orca --help`, `orca agent-context --json`
(433 commands, schema v1), `orca status --json` (appVersion 1.4.302 and host capabilities), `orca browser
--help`, `orca tab --help`, `orca skills installed`, the version-matched `orchestration` and `orca-cli`
guides, `orca-cli --reference references/browser.md`, and upstream `skill-guides/orca-cli/references/browser.md`,
`docs/site/content/docs/cli/reference.mdx` and the ACP chat dialects (upstream main).

Native browser commands only pin a page (`--page`), enforce the exact URL (`--expect-url`), and expose
DOM-level `snapshot`/`eval`/`fill`/`click`. There is **no native ChatGPT conversation or prompt identity**, no
message-hash comparison, and no primitive that decides whether a rendered page prompt equals a request file.
Orca's structured-chat prompt ids (`_meta.promptId`) belong to Orca's own ACP agent chats, not to a ChatGPT
web page driven through the browser. We keep the rendered-prompt comparison and the durable send intent as
the missing safeguard. Version 2 only undoes observed markdown rendering: inline-code backticks are removed
and outer whitespace is trimmed before the existing whitespace/bracket rules; words, numbers and meaningful
separators are never merged, and the exact hash still distinguishes the request from its rendering.
Re-check on upgrade; if Orca exposes a page prompt identity or markdown-stable text extraction, delete this
normalizer.

## Delivery boundary recheck (0.6.5)

Checked Orca **1.4.302** with CLI help, `agent-context` (433 commands), `status --json`, installed and bundled skills, and [upstream orchestration](https://orca.dev/docs/cli/orchestration), [hosted review](https://orca.dev/docs/review/github) and [Bots](https://orca.dev/docs/bots) documentation.

- **Launch and recovery:** native `worker-list`/`worker-show` supply dispatch liveness; `worktree ps` supplies an additional workspace census (open agents and live/unverifiable terminal counts) and an exact host-qualified address. Dispatch absence alone does not prove occupancy. `launch-check` and the opt-in dispatcher use the read-only local census and fail closed if the target is missing, ambiguous, occupied or the page is truncated. The remaining gap is a single Orca operation that atomically joins workspace occupancy and native start to our repository lease. Keep the lease and provisional binding; the census is not a reservation. Use native `request-show` for lost startup acknowledgements and `agent models` for the launch catalog; neither is a custom retry or live-switch mechanism.
- **Wakes:** native worker mail wakes coordinators. A rendered lease-supervision timer only checks/renews the lease; it does not deliver worker mail, observe ChatGPT browser replies, or wake a coordinator turn. Orca Bots and automations can handle operator-configured event/schedule intake, but they do not supply the exact browser-review receipt or a deterministic lease-renewal wake. Do not add another mailbox poller.
- **Merge:** the optional typed merge rechecks the current base against the verification receipt before requesting GitHub's head-matched merge. The base check is not atomic with GitHub's merge; native hosted review/queue UI does not supply this package's independent ChatGPT provenance, authority or lease. The standard fleet flow still verifies review itself; typed `review-authorize` remains an attestation, not independently verified evidence.

## Launch evidence recheck (issue #29)

On Orca **1.4.309**, the concise `worker-list` output omits its cursor on the last page;
`worker-list --full` exposes explicit pagination (`page.hasMore`, `page.nextCursor`, `page.total`),
worker projection liveness and the Dispatch's Run id. `launch-check` uses these native fields,
blocks on incomplete evidence, and checks `task-list --run` before recommending retry, even for a
single failed Dispatch. Dispatch exit does not establish Task status. `worktree ps` still supplies
local occupancy evidence. No native start operation joins both inventories with the repository's issue
lease; the guard remains read-only and is not a reservation. Recheck on Orca upgrades.

## Verification receipt recheck (0.6.6, issue #24)

On Orca **1.4.309**, CLI help (`worktree set`, `orchestration gate-create`, `automations watch-pr`),
`agent-context --json` (437 commands), runtime capabilities, the bundled `orca-cli` and
`orchestration` guides, and [upstream hosted review and CLI docs](https://github.com/stablyai/orca/tree/65664f0d64343b62d5a10459852587c4e475f772/docs/site/content/docs)
show PR linking, check observation, hosted review and task decision gates, but no durable receipt for
our configured local gate on an exact GitHub repository, PR, head and base. Keep that receipt in the
thin guard over `gh`/Git observations; no native lifecycle state is duplicated. The gate fingerprint
identifies the command and argument vector, not independent review or merge authority. Recheck on
Orca upgrades. GitHub still matches only the head atomically when merging.

The merge custody recheck (0.6.7, issue #24) found no native command in Orca **1.4.309** that
fences a GitHub merge against this package's repository lease. The guard re-reads custody with a
fresh clock before recording intent and again before invoking `gh pr merge`. This narrows the
window locally; GitHub does not check the lease atomically with the merge. Recheck on Orca upgrades.

## Review browser custody recheck (0.6.8, issue #28)

On Orca **1.4.309**, CLI help (`tab`, `browser`, `fill`, `eval`, `click`, `mouse click`),
`agent-context --json` (437 commands), `status --json` host capabilities, the installed skill
inventory and bundled `orca-cli` browser reference and `orchestration` guide were checked against
[upstream browser docs and CLI source](https://github.com/stablyai/orca/tree/d7ecfc4e6d7c5ac4495ac0b08ace1de2dfaece0a).
Native Orca still owns browser transport, page targeting and exact-URL checks; none of these checks
joins a browser action to the package's fenced `review-browser` grant or live issue lease. With a
grant supplied or required, Send and Delete re-read the existing grant before each browser call,
including confirmation and cleanup. This is not atomic with the native action; a command already
submitted may still have taken effect. On loss, preserve the durable Send intent or return the
observed Delete evidence; do not attempt further browser calls or blind retries. Recheck on upgrade.

## Dead-holder review drafts (0.6.15, issues #62 and #56)

On Orca **1.4.309**, `clear --help` and the browser guide advertise native `--page` and `--expect-url` for
`clear`; the `agent-context` inventory and upstream browser docs/guide do not expose a composer-content
precondition. A separate read followed by native `clear` would allow an intervening edit at the same URL.
The guard uses native pinned `eval` to compare the text and clear it in one synchronous page operation. It
reuses the exact local holder proof from native `worker-show` and our live lease/token check; Orca has no
binding between its browser composer, an unsent guard request, and that grant. No additional worker, browser
profile, queue, or lifecycle state is managed. Recheck on upgrade.

## Gate and install custody recheck (0.6.9, issue #28)

On Orca **1.4.309**, CLI/worktree/terminal/orchestration help, `agent-context`, `status --json`,
the installed skill inventory and full bundled `orca-cli` and `orchestration` guides were checked
against [upstream CLI and worktree docs and skills](https://github.com/stablyai/orca/tree/6983f84fe27d659e6e95f02f9cb515cf9914dad1).
Native worktree setup policy and terminal/dispatch evidence remain native. A native decision gate
blocks a Task on a question; it is not a lease-bound concurrency slot for a shell command. Neither
native setup nor terminal admission exposes a grant joining a dependency install or verification
process to the repository issue lease. The skills therefore use the existing, non-blocking guard
slots across worktrees sharing a state store. These are cooperative pre/post checks, not atomic with
process execution, and they do not stop processes or coordinate separate state stores. No new guard
or scheduler is needed. Recheck on Orca upgrades.

## Learning outcome and recurrence recheck (issue #16)

On Orca **1.4.309**, CLI help (`orchestration`, `orchestration run-show`, `skills`),
`agent-context --json` (437 commands), host capabilities, installed skill inventory, and bundled
`orca-cli` and `orchestration` guides were checked against upstream
[orchestration and product telemetry docs](https://github.com/stablyai/orca/tree/56f399e5a0b90cea320dc13f13b7b6f86650233a/docs/site/content/docs)
and the [orchestration guide source](https://github.com/stablyai/orca/blob/56f399e5a0b90cea320dc13f13b7b6f86650233a/src/cli/skills/guides/orchestration.md).
Native Task/Dispatch settlement is not a verified GitHub delivery outcome or a repository-local
retrospective. Product telemetry is not an issue-scoped evidence ledger. Keep the append-only
retrospective and disposition-aware recurrence selection in the existing learning store; copy no native
lifecycle state. Recheck on Orca upgrades.

## Dead resource holder recheck (issue #56)

On Orca **1.4.309**, `worker-show --json --full` supplies the dispatch, native liveness,
terminal release and structured session identity. CLI help, `agent-context`, runtime capabilities,
the bundled `orchestration` teardown and `orca-cli` guides, and [upstream orchestration docs and
worker projection source](https://github.com/stablyai/orca/tree/21f57841cb74074fdafe2534d68cd8c824874513)
confirm that settlement is not exit and abandonment alone does not stop the process. Orca releases
its own terminals but knows nothing about our grants. The guard reads the exact local dispatch on
contention or explicit reclaim, checks that the released terminal belonged to the grant's Orca
session, and applies the evidence only to the unchanged fencing token. It does not copy native
lifecycle state or run a sweeper. Native terminal release does not prove a separate gate, install,
or helper process stopped; those grants remain held even when the guard can report a dead worker.
No automatic lease renewal was added: Orca does not observe a waiter on our guard slot, and a
parked worker without a wake cannot renew on demand. Existing opt-in `supervise` policy is unchanged.
Recheck on upgrade; the native read and SQLite write are not one cross-system transaction.

The #58 recheck on **1.4.309** inspected actual `worker-show --environment local --json --full` records:
`dispatch.hostScope` and `projection.host` identify the local runtime, `projection.liveness.verdict` and
`projection.resource.terminalState` report exit and release, and `terminalResource.endpointIncarnation`
retains the exact `structured:<uuid>` session after release. The guard matches that UUID against the
complete local grant owner label, including `orca-session-<uuid>`; it never follows a retry to prove
the previous dispatch died. Orca cannot supply a grant-specific mismatch reason or list repository
resource grants, so diagnosis and status filtering stay in the guard.

## Shared guard store recheck (issue #60)

On Orca **1.4.309**, CLI help, `agent-context --json`, host capabilities, bundled `orca-cli` and
`orchestration` guides, and the [upstream CLI reference](https://github.com/stablyai/orca/blob/180d8d3b97a1c78400d1c76b9ae4b5aabb4a496b/docs/site/content/docs/cli/reference.mdx)
show native managed-worktree addressing and lifecycle, not a repository-local lease or grant store.
Keep Git's common directory as the store's checkout identity (also for worktrees not managed by Orca),
and let the guard reject conflicting `stateDir` settings before SQLite or telemetry runs. This does
not mirror Orca's worktree or worker state. Recheck on Orca upgrades.

## Native capabilities still not used

1. **`orca reference add <PR url> --worktree …`.** Attaches review/issue links to the workspace natively.
2. **Decision gates** (`orchestration gate-create|gate-list|gate-resolve`). A native, blocking human
   decision on a Task. Could carry founder-approval questions to the UI, but the resolver is not bound to an
   exact identity here, so authority and exact-head binding must stay ours; evaluate as transport only.
3. **`worker-start --keep-open` / `worker-keep-open`, auto-release.** Relevant to repair loops that reuse a
   worker; not mentioned in the skills.
4. **`orca workspace cleanup preview|run|report`.** Operator-set age/idle rules in Orca settings. Complements
   (does not replace) per-issue `cleanup`; worth recommending to operators for stale worktrees.
5. **`orca search` (session full text), `orca diagnostics memory`.** Resume context and a measured memory
   snapshot to accompany an `admission` refusal.
6. **Plugins.** Already evaluated in `docs/native-plugin-architecture.md`.
