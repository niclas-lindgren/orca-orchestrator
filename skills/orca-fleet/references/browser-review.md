# Browser review routing and interrupted sends

Use the installed guard adapters for review commands. Native Orca owns browser routing and page hosting; this package does not install Chromium, change profiles/logins or move pages between machines.

## Diagnose the actual route

```text
GUARD orca review-diagnostics
GUARD orca review-diagnostics --page PAGE_ID
```

These are read-only: report the runtime's advertised `capabilities` (a missing desktop browser bridge is diagnosed with the Update Orca advice) and the `browserIdentity` (a desktop-bridged host cannot change identity or profiles), list tabs across worktrees and, for a supplied exact page, evaluate browser metadata under an exact URL guard. They do not open a probe tab, switch/focus tabs, fill, send, or delete. The result separates the CLI/execution platform, target runtime/version/local backend warnings, tab worktree/profile metadata, and the pinned page's reachability/self-reported browser platform and user agent. Missing/unsupported metadata stays unknown; do not turn a user agent into a physical device identity. An unsupported browser-identity command is not itself a review blocker.

An Ubuntu agent can call Ubuntu's Orca runtime while the page is hosted by a connected Mac desktop. The tab's worker worktree is ownership/routing context, not the browser engine's physical machine. An unconfigured local headless backend or blocked desktop-window status is not proof that a desktop-bridged page is unavailable. Conversely, listing a saved tab is not proof it is reachable or logged in. Use the exact-page diagnostic for reachability and `review-check` for project/login/composer readiness; neither is review approval. Do not run a new readiness probe while another worker holds the exclusive review slot.

The review adapter honors `ORCA_CLI_COMMAND` when set. It discovers tabs with `tab list --worktree all` (a desktop-bridged runtime refuses that with `desktop_browser_bridge_out_of_scope`; the adapter then lists only the current workspace, so a page owned by another worktree reports `PAGE_NOT_FOUND` unless you pass `--workspace PATH` (the root of a worktree of this repository), so the browser calls run in the owning workspace; guard state stays with the main checkout) but never selects the first active tab. If browser automation reports no backend after an Orca upgrade, update the server from the desktop (Settings → Remote Orca Servers → the server’s “…” → Update Orca); see `docs/troubleshooting.md`. Actions are pinned with `--page` and `eval`, `fill` and `click` also require `--expect-url` (Orca's read-only `snapshot` does not accept it). A navigation mismatch or runtime unable to honor URL guards fails closed; do not retry without the guard. Normal page operations do not switch/focus the user's desktop or require the page to be active.

## Keep the request small

Pointers are enough. The reviewer reads the pushed repository, the PR diff, the files and CI on its own, so the request only needs the repository name, the PR **number** (never a URL), the exact head SHA, and the file paths worth examining. A 200-300 character request is normal, and it was the one that delivered reliably.

If a send starts failing while the page shows text, reload the page in the hosting browser: a reload restored a working composer every time it was tried. Moving the pointer or other activity does not help, because these are page-state problems (a disabled Send, an unregistered fill, a page stuck before navigation), not input detection.

ChatGPT sometimes truncates its own long replies (observed around 1,000 characters: the answer stops mid-sentence while the page still shows the disclaimer). Ask for the blocking findings first, then the rest in a follow-up.

Do not put the diff or source in the request. The reviewing ChatGPT reads the pushed GitHub PR itself: in the review of PR #38 it confirmed the exact head SHA, commits ahead/behind the merge base, the CI workflow results, and read the changed files and tests, from the PR URL alone. Send the repository, PR URL, exact head SHA, acceptance criteria and any evidence you want checked, and ask it to confirm the head. A pasted diff makes the request large (slower to deliver and to verify) and can disagree with the head. Push the head first. If the reply says it cannot read the PR or head, send a targeted follow-up with only the excerpts it names.

Why this matters for delivery evidence (observed in the PR #38 review on Orca 1.4.302 with the current ChatGPT web layout): ChatGPT clamps the displayed user message (a 21 KB request rendered as ~10 KB), so a long request can never be hash-matched; the page passes through a transient `chatgpt.com/c/local-chatgpt:…` URL after Send; and the new virtualized-turn layout does not render the prompt at all while the reply is being generated. `review-send` therefore re-reads (read-only, never clicks again) for a bounded time, reads the new layout's `data-accepted-prompt-id` prompt, and otherwise returns `SEND_UNCONFIRMED`. If that happens the request was probably delivered: do not resend; wait for the reply to finish, then re-run `review-send` with the same request file (reconcile only) or `review-reconcile`, then `review-wait`/`review-read`.

## When a conversation cannot accept messages

If ChatGPT refuses the send itself — the page shows **Could not send this ChatGPT message** or **Couldn't check project permissions** — no message exists in that conversation, so nothing is duplicated by starting a **new review chat in the same project** for the same head (a fresh page has no send intent, and starting from the project landing page satisfies the first-send rule). That is different from retrying the same page, which stays forbidden until it is reconciled. Record the new page and conversation, and say in the handoff that the earlier conversation never received the request.

A new chat outside the configured project is refused (`WRONG_PROJECT`) by default: review chats must live in the project so a verdict is tied to the repository's review context. Only the explicit `review.allowOutsideProject: true` opt-in allows it, and then every receipt and the send intent carry `outsideProject: true`; state the same in the handoff and say why the project was unavailable. Even then a *different* project's chat is refused, an outside chat never confirms a project conversation, and `review-delete` stays project-only.

## Submit once, reconcile uncertainty

Preserve the exact request file, page id, issue/PR/head and native review-slot owner before sending:

```text
GUARD orca review-send --page PAGE_ID --message-file MESSAGE_FILE
```

The adapter records a hash-only send intent and the structured user-message baseline before clicking Send, then verifies that exactly one matching new user message is visible on that pinned project conversation. A conversation URL alone is not submission proof. The receipt's `submission: confirmed` proves visible submission only, not generation completion, a verdict, exact-head acceptance or merge authority. Record the resulting review chat through the existing `review-record` guard before continuing.

State lives under the repository's configured state directory in `review-sends/`. It records page/URL identity, message hashes, message count, timestamps and attempt/confirmation state, not raw prompts, cookies or conversation contents. A per-page lock serializes sends. Preserve this state with the issue's recovery artifacts; deleting it removes duplicate-send protection. Do not edit it to force a resend or bypass a refusal. If state cannot be read/written, sending fails closed.

If Send, its reply or subsequent page access fails, **do not resubmit, open another chat, or assume the request was not delivered**. Restore the hosting desktop/connection if necessary, then run:

```text
GUARD orca review-reconcile --page PAGE_ID --message-file MESSAGE_FILE
```

Reconciliation is read-only: it compares the durable intent with the exact page, conversation and new user-message evidence. It never fills/clicks, retries, clears a lock or changes the durable record. A missing/changed message, changed conversation, missing intent, virtualized/truncated history or a still-unavailable browser is an unresolved blocker, not permission to resend. Preserve evidence and report it to the coordinator. For a confirmed request, reconcile the existing durable chat record under the live lease before waiting/reading; do not create another review chat.

Re-invoking `review-send` with the **same** request and intact intent performs reconciliation only, never another Send click; on confirmation it can finalize that send receipt. This can finalize an interrupted request before an authorized later dispute is sent. Different requests are blocked while the prior send is ambiguous; previously submitted message hashes cannot be replayed as new requests on that page. Sequential disputes still require the existing review-slot, authorization and complete-exchange rules. An unrelated composer draft is preserved rather than overwritten.

If `review-send` returns `SEND_DISABLED`, the page cannot submit (ChatGPT often shows this while its project view fails to load): nothing was filled or clicked, so wait for the page to load, then retry. `COMPOSER_MISSING` now carries `pageState.loadErrors` for the same reason.

Submission evidence is deliberately narrow. `review-send` confirms only when the visible prompt matches this exact request, allowing for ChatGPT's own re-rendering (paragraph breaks and line breaks around links). A first request must start from the project landing page, and a click that reports an error never confirms a first request, because a conversation that already contains the same text cannot be attributed to the attempt. A `SEND_UNCONFIRMED` here is not permission to resend.

A page whose stored intent was written by an older build can refuse sequencing with `SEND_PRIOR_INTENT_LEGACY` (ChatGPT re-renders whitespace, so the exact hash no longer matches). Pass the exact earlier request file with `--prior-message-file FILE` to prove the baseline; do not edit the intent record.

A crash may leave a `.lock` file. Locks do not expire on timeout, and even successful read-only reconciliation does not clear them. Report `SEND_LOCKED` and its exact path. Only an operator who has independently established the sender is stopped and reconciled its intent may arrange lock recovery; this protocol provides no automatic lock deletion or lifecycle stop/retry authority.

## Recover a proven-dead holder's unsent draft

On a paired remote workspace, Orca may render the review tab on the connected desktop (**This device**) or
on the server (**Server (streamed)**). Check the tab's hosting Orca browser, not the host of the agent shell.
`DRAFT_NOT_EMPTY` preserves the draft and reports `draftHash` (exact SHA-256), `draftLength`, a bounded
`draftFirstLine` preview, `draftOwnership`, and `draftLocation` with page, URL, workspace, and browser host and
profile metadata when available. Keep the preview private; use `review-diagnostics --page PAGE_ID --workspace PATH`
or ask the hosting operator when profile or host metadata is missing.

A `review-browser` acquisition tries to clear a known unsent request from a prior holder. Bare `auto resource-reclaim`
is release-only; `resource-reclaim` with the successor's acquire flags takes a live grant and runs the same recovery.
If `draftRecovery` refuses, stop before proceeding to review; the returned `grant` can still be held. Preserve the
receipt and use that exact token to release when relinquishing custody. The adapter does not start a browser or open a
replacement tab to recover an inaccessible page.

The live grant holder can explicitly invoke the same guarded primitive using the returned page, URL and hash:

```text
GUARD orca review-clear-draft --page PAGE_ID --expect-url EXACT_URL --draft-hash SHA256 --workspace PATH --grant-token TOKEN --grant-issue ISSUE --grant-owner OWNER --grant-run RUN
```

Only a guard-recorded, exact unsent request filled into an empty composer under a fenced dispatch qualifies.
Native `worker-show` must prove that exact holder settled, exited and released its terminal. The current grant is
mandatory even without `resources.requireReviewGrant`. Matching across pages is limited to the configured project
landing URL and the same explicitly known browser host and profile. Older unattributed drafts, edits, rich or
unreadable composers, pending sends, and live or unproven holders are not cleared. A timeout is not exit proof.
`auditFile` points to a hash-only receipt with the recorded holder, proof, and clear outcome; it is not a submission
or verdict. A lost reply or grant after dispatch can leave the outcome unconfirmed: inspect the exact page and do not
retry the clear blindly. No Send intent or crash lock is changed.

## Browser-host loss and review acceptance

`BROWSER_HOST_UNAVAILABLE` means the exact hosting browser cannot currently be reached. `SEND_UNCONFIRMED` after a click means the request may have been delivered; its `causeCode` can identify host loss or URL mismatch. Keep the existing page, request file, native question/request ids and review provenance. Report the next actor and action (for example, human restores Mac Orca connection, coordinator reconciles this page). Continue independent work only where authorized. Silence or a disconnected Mac does not release a shared browser slot or prove a worker exited.

After restoration, reconcile first, then use the existing bounded `review-wait`/`review-read` flow. No automatic new chat, host migration, login reset, worker restart or blind inference replay is authorized. The reply reader's completion signal remains advisory; the coordinator must still inspect the recorded exchange, requested exact PR head and verdict under the existing fresh-review/authority/CI/exact-head gates. A diagnostic or submission receipt never substitutes for that acceptance.
