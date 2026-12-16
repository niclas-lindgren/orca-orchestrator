# Configuration

Everything that differs between repositories lives in `orca.config.json` at the repository root. The
tools and skills hold no repository-specific constants. Create a starter with `orca-orchestrator init`.
For exceptional operator-directed delivery without config or adapter, see the
[scoped override procedure](delivery-overrides.md). It does not weaken the normal
configured guard path or turn mutable config into an authorization grant.

| Key | Required by | Meaning |
|---|---|---|
| `repo` | optional | `owner/name` for GitHub calls. Defaults to the `origin` remote. |
| `defaultBranch` | optional (`main`) | The branch PRs target and `verify-head` fetches and compares against. |
| `stateDir` | optional (`.local/auto`) | Where the lease database and dispatch records live, relative to the checkout containing Git's common `.git` directory. **Ignore it in git.** |
| `gate` | `verify-head`, worker task | `{ "command": "make", "args": ["check"] }`: the one local gate. The worker task and the independent final-head verification both read it, so they cannot name different commands. |
| `review.projectId` / `review.projectName` | all `review-*` commands | The ChatGPT project every review and consult chat must live in. The id is the `g-p-...` segment of the project URL. |
| `review.profileId` | optional | A browser profile id passed as `--profile` when `review-open` creates the review tab. Needs a host that controls its own browser; a desktop-bridged host cannot choose profiles, so `review-open` refuses with `PROFILE_NOT_CONTROLLABLE` instead of silently using the default profile. Pick the profile on the desktop in that case. |
| `review.allowOutsideProject` | optional (`false`) | Fallback for a project view that will not load. When `true`, `review-open` opens a plain `chatgpt.com` chat instead of failing with `COMPOSER_MISSING`, and `review-send`/`review-read` accept that plain chat. Every receipt and the durable send intent record `outsideProject: true`, so a verdict is never presented as coming from the project. A chat in a *different* project is still refused, an outside intent never confirms a project conversation (or the reverse), and `review-delete` stays project-only. |
| `learning.captureCommands` | optional (`false`) | Literal `true` enables bounded, local command metadata in `learning.db`; no raw output and no change to guard authority or exit codes. See [learning.md](learning.md) for correlation, retention and capture gaps. |
| `resources.requireReviewGrant` | optional (`false`) | `true` makes every `orca review-*` command require a held `review-browser` resource grant (`--grant-token/--grant-issue/--grant-owner/--grant-run`) and refuse otherwise. A supplied grant is always verified. See [delegated review](../skills/orca-fleet/references/delegated-review.md). |
| `delivery.mergeEnabled` | optional (`false`) | Enables the typed `orca merge` operation; otherwise it refuses with `MERGE_NOT_ENABLED`. Requires a held lease, a `verify-head` receipt for the PR's current head and base, an APPROVE `review-authorize` receipt for that head, passing required checks and no pause. If the base advanced or an older receipt lacks a base, rerun `verify-head`. `--match-head-commit` pins the head atomically; the base check is a pre-merge observation. `review-authorize` records an attestation, not independent review evidence (trusted authorization is #6); the normal fleet procedure still verifies the review itself. |
| `admission` | optional | Operator limits for `orca admission`, `fleet-start` and the dispatcher: `workerMinAvailableMb` (1536), `installMinAvailableMb` (2048), `gateMinAvailableMb` (3072), `maxLoadPerCpu` (1.5), `maxMemoryPressure` (10, the percent of time tasks stall on memory, from `/proc/pressure/memory`) and an opt-in `maxSwapUsedFraction` (off by default; when set it queues only if available RAM is also below twice the need). A full swap device alone never queues work. Invalid values are ignored. |
| `workerInstructions` | optional | Lines added to the worker task, for example "Follow AGENTS.md and the docs it routes to." |
| `protectedDomains` | `auth-check` | Kinds of change that need a human decision (see below). With none configured nothing is ever flagged: configure them. |
| `autonomy.profile` | metadata (default: `controlled-execution`) | `product-manager` for proactive Campsty product discovery and proposal preparation, or `controlled-execution` for Hockey/operator-directed work. **Not a grant of write, dispatch, or merge authority.** |

All linked worktrees of a checkout share one store. Other config settings may come from the worktree's
`orca.config.json`, but its `stateDir` must resolve to the same directory as the main checkout's
setting (default `.local/auto`). The guard refuses mismatches, paths outside the main checkout, and
symlink redirects of the directory or `state.db` before opening state. To diagnose an empty result,
check `repoRoot` and `stateDir` in the `auto` or `orca` guard receipt. A separate clone has a different
Git common directory and its own store, even with the same remote; use the intended checkout or one
of its linked worktrees to inspect its grants. A `STATE_DIR_MISMATCH` also reports `expectedStateDir`;
align the worktree setting with the main checkout rather than reclaiming from an alternate store.

The `learn` commands reuse the configured `stateDir` and repository slug (the repo from
`repo` or `origin`). They store observations in `stateDir/learning.db`. Observations are
segregated by repository even if a state directory is shared; no learning settings grant
permission to bypass protected-domain checks. See [learning.md](learning.md).

## Dispatcher (`stateDir/dispatcher.json`)

The single-shot dispatcher is disabled unless its own file enables it. Every key is optional.

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Nothing is dispatched while false. A present but unreadable file also stays disabled. |
| `maxWorkers` | `1` | Capacity in the current run of the tick. Ambiguous records and unexpired orphan claims occupy a slot. |
| `dailyStartBudget` | `3` | Attempts, not successes, counted per day in the configured window. |
| `window` | `08–20 Europe/Oslo` | When dispatch may happen. |
| `readyLabel` / `excludeLabels` | `status:ready` / `["status:blocked"]` | Which issues are eligible. |
| `owner` | `dispatcher` | The fenced identity the dispatcher claims and adopts runs under. |
| `agent` | `claude` | Native Orca agent id for the worker. |
| `leaseTtlMin` | `60` | Lease renewed for every live worker on each tick. |
| `autoResume` | `false` | **Starts an agent without a person present.** When true, a dead worker whose issue has no pull request is resumed: the run is adopted under the dispatcher identity and native Orca retries the same Task in the existing worktree. |
| `minAvailableMemMb` | `null` | Off by default. A number requires that much measured available memory (host or cgroup, Linux only) before any new worker starts; otherwise the tick reports `HOST_CONSTRAINED` with reasons and starts nothing. It never stops a running worker. An unmeasurable host also holds dispatch. |
| `autoResumeMaxRetries` | `2` | Resume attempts recorded on the dispatch record. A restart does not reset them. |

`autoResume` only acts when Orca proves the worker exited (`liveness: exited`). An `unverifiable` worker, an ambiguous record, an unreadable source or an adoption refusal is reported in `dispatcher/status.json` and never started.

## Protected domains

```json
{
  "id": "payments",
  "labels": ["payments"],
  "words": ["payments?", "invoice"],
  "paths": ["^src/billing/", "^prisma/migrations/"]
}
```

`labels` and `paths` or a `words` match in the **issue title** (or a path in the PR diff) is a strong
signal: `auth-check` returns `REQUIRES_FOUNDER`, parks the issue and releases the lease. A `words`
match only in the body or comments is weak: reported, but the result stays `CLEAR`. `words` are regex
stems matched at a word boundary, case-insensitively. Approval is never inferred from a comment or a
label; the coordinating session records the user's in-chat approval with `founder-resume`. Path
patterns are also matched case-insensitively so authorization behavior does not depend on checkout
path casing.

## Example

`examples/camping-booking.orca.config.json` is a complete, real configuration.

## Product autonomy profiles (initial, non-authorizing baseline)

Specify one **named** profile. There are no individual booleans an agent can enable:

```json
{ "autonomy": { "profile": "controlled-execution" } }
```

The missing-profile default is `controlled-execution`. `product-manager` is intended for Campsty only, where the product coordinator may proactively research, run safe persona evaluations, prepare evidence-backed issue proposals and suggest priorities. `controlled-execution` is for Hockey, where any product discovery, issue creation, re-prioritization or implementation must remain inside an operator-requested scope.

**This first change only validates and exposes repository intent; it does not enforce GitHub authorization.** The file is editable by agents in checkout worktrees; it is not a trusted authorization grant. Existing direct `gh`, shell, Pi, Claude and Orca commands are not blocked by this setting. Until a separate trusted decision boundary exists (tracked in the [authorization issue](https://github.com/niclas-lindgren/orca-orchestrator/issues/6)), **neither profile grants permission for autonomous GitHub writes, issue reprioritization, dispatch, merge, publication, or modification of safety rules**. A product agent must not infer authorization from this profile alone. The application must supply separately verified identity, actual scope, approvals and protected-domain checks before those actions.

For rollout: set `product-manager` only in Campsty's `orca.config.json` and `controlled-execution` explicitly in Hockey's. Full product autonomy and native CLI migration are tracked in the [epic](https://github.com/niclas-lindgren/orca-orchestrator/issues/5), [native-Orca issue](https://github.com/niclas-lindgren/orca-orchestrator/issues/7), and [Campsty PM issue](https://github.com/niclas-lindgren/orca-orchestrator/issues/8).
