# Troubleshooting: headless Linux host with a desktop-hosted browser

Setup this covers: Orca server on a headless Linux box (no desktop app, no display), your desktop Orca
connected to it as a **Remote Orca Server**, and the ChatGPT review browser tab hosted by the desktop.
Browser tabs are not hosted on the Linux box; the desktop provides them through its browser bridge.

## Browser review stopped working after an Orca upgrade

**Symptom.** `orca status` on the host reports `degraded: Browser automation has no backend on this
host. Install the Orca desktop app, or set ORCA_BROWSER_EXECUTABLE ...`, `tab list` shows no tabs or
the saved review tab is gone, and review commands fail with `TAB_LIST_FAILED`/`BROWSER_HOST_UNAVAILABLE`.

**Cause.** The desktop app auto-updates, but the server on the host does not. The desktop stages newer
server builds under `~/.orca-remote/orcad-*` on the host, yet the host keeps running the old build.
The old server lacks the `browser.desktopBridge.v1` / `browser.clientHost.*` capabilities the newer
desktop needs, so reconnecting never helps.

**Fix: update the server from the desktop.** In the desktop app:

1. Open **Settings → Remote Orca Servers**.
2. Find the server (for example *mini-pc*) and click its **“…”** menu.
3. Choose **Update Orca**.
4. If it says it cannot tell whether chats are active, that is a conservative refusal, not a
   fault. Use **Update anyway**; it updates the server without closing terminals. (Check
   `orca terminal list` first if unsure what is running.)
5. Reconnect the host, then open a browser tab (the ChatGPT review project) in the workspace.

**Verify on the host** (from a terminal in a workspace on that server):

```bash
orca status --json | grep -E 'appVersion|browser\.(desktopBridge|clientHost)'   # newer appVersion, bridge capabilities
orca tab list --worktree current --json                                           # the ChatGPT tab, loaded, no loadError
orca-orchestrator orca review-diagnostics --page PAGE_ID                         # needs orca.config.json
```

**Do not** start a server by hand (`orcad.js`, `orca serve`) or install a local Chromium/`agent-browser`
driver as a workaround. A hand-started server has no updater (`installMode: unsupported-headless-serve`),
does not come back after a reboot, and was not enough to restore the desktop-hosted browser. The
supported path is the desktop's **Update Orca** action above.

## "Could not load project chats" / Send is disabled

ChatGPT's project view can load while its chat list fails (`Could not load project chats`, a `Retry` button) and
leave Send disabled. Nothing can be sent then. The guard reports `SEND_DISABLED` (nothing was filled or clicked) or
`COMPOSER_MISSING` with `pageState.loadErrors`. Wait for ChatGPT (or click Retry on the page), then retry. Do not
create a second review chat to work around it, and do not edit `review-sends/` state.

## "Could not send this ChatGPT message" / "Couldn't check project permissions"

Observed on a desktop-bridged host with Orca 1.4.302: the review conversation renders, Send is enabled, but clicking
Send shows **Could not send this ChatGPT message** with **Couldn't check project permissions. Retry to attach files**.
Nothing is delivered, and ChatGPT's own Retry did not clear it; new tabs from the project URL also landed on
`chatgpt.com/`.

`review-send` correctly returns `SEND_UNCONFIRMED` (a clicked Send can always be ambiguous) and does not resend. This
is a ChatGPT/project-side failure, not the adapter.

A link in the request can also block sending: this ChatGPT build checks project permissions for a composer link and,
when that check fails, keeps Send disabled with "Couldn't check project permissions. Retry to attach files". Verified
live by toggling only the URL. Name the repository and pull request number in words instead; the reviewer reads the PR
itself. `review-send` reports this as `SEND_DISABLED_LINK` and clicks nothing.

A chat-list load error alone is not a send blocker: a project landing page showing "Could not load project chats"
did create a new conversation and answer. The adapter reports that page state but still sends, and refuses only when
Send stays disabled with the draft in place. Because nothing was delivered, starting a **new review chat in the
same project** (project landing page, fresh page id) is the honest way to proceed; retrying the same page stays
forbidden until it is reconciled. A new chat outside the configured project is refused by default; with the explicit
`review.allowOutsideProject: true` opt-in, `review-open` falls back to a plain chat and every receipt records it.

## The page stops accepting a message

Reload the tab in the hosting browser. Observed repeatedly on Orca 1.4.302: after a reload the composer and Send work again, and a short URL-free request is delivered first time. Moving the pointer or other input activity made no difference; these are page-state failures, not input detection.

If a reply stops mid-sentence, the client truncated it. Ask for the blocking findings first and the rest in a follow-up.

## A new chat already contains a draft, or Send stays disabled with text in the composer

ChatGPT can carry an unsent draft into new chats. `DRAFT_NOT_EMPTY` preserves it and reports its exact SHA-256,
length, first-line preview, recorded-holder status and `draftLocation` (page, exact URL, workspace, and the browser
host/profile ID or label when Orca exposes them). Keep the preview private. On a desktop bridge the review browser is
on the connected desktop; the terminal running the guard and the tab's workspace are not the renderer. For a locally
rendered or server-streamed tab, use its Orca browser host indicator. If metadata is missing, use `review-diagnostics`
with the reported page and workspace or ask the operator of the hosting Orca browser; do not guess the profile.

`resource-acquire --resource review-browser` attempts recovery under the new live grant. Bare `resource-reclaim`
only releases the old grant: it has no live successor and cannot touch the browser. To reclaim and recover in one
step, pass the same successor flags as acquire (`--issue`, `--owner`, `--run`, `--host`, `--operation`, and the
successor's `--dispatch` when available). Both paths report `draftRecovery`. A failed recovery can still return a
held grant and token; stop and preserve the evidence, and release that exact token when relinquishing custody.

For a draft reported as belonging to a proven-dead holder, the live grant holder can also use
[`review-clear-draft`](../skills/orca-fleet/references/browser-review.md#recover-a-proven-dead-holders-unsent-draft)
with the exact page, URL and reported hash. Only a previously recorded, exact unsent request qualifies. Unknown,
legacy, edited, live-holder or unproven drafts stay untouched. Do not use a raw browser command, retry an ambiguous
clear, edit guard state, or infer death from a timeout. Escalate the preserved draft and location to the operator.

If Send stays disabled while the composer visibly holds the request (even after `reload` and after typing a
character), the ChatGPT client itself is not accepting input: it is usually an account or session problem (usage
limit, expired session, project permission check). The adapter refuses with `SEND_DISABLED` before clicking. Check
the page for its own banner, confirm the account in ChatGPT, then retry; do not clear the send state by hand.

## Tab discovery on the desktop bridge

The bridge scopes browser tabs to one host workspace. `orca tab list --worktree all` is refused with
`desktop_browser_bridge_out_of_scope`. The review adapter tries `all` first and, only on that refusal,
falls back to `--worktree current` (the workspace for the adapter's working directory). Consequences:

- A coordinator cannot discover a worker's review tab from another worktree. Pass the exact recorded
  `PAGE_ID` and name the owning workspace with `--workspace PATH` (any `review-*` command; a worktree of this
  repository, as its canonical worktree root; nested, missing, relative or other-repository paths are refused
  before any browser call). Orca resolves the bridge's tab scope from the working directory of the CLI call, so the adapter
  runs its browser calls there while guard state stays with the main checkout. Without it you get
  `PAGE_NOT_FOUND`. Cross-worktree discovery through a real bridge is covered by mocks only, not yet
  exercised live.
- Other failures from `tab list` are not retried narrower and still fail closed.
- `review-diagnostics` reports `tabListScope` (`all` or `current`), the runtime's `capabilities` (is the
  desktop browser bridge present? a pre-bridge server gets the Update Orca advice) and `browserIdentity`
  (identity and profiles are desktop settings over the bridge and cannot be changed from the host).
