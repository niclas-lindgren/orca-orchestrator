// ChatGPT review through the Orca browser: one command per step so agents never rebuild the
// focus/URL/draft/Send-ref dance by hand. Advisory plumbing; it never decides a verdict.
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";

import { peekConfig, requireSetting } from "../config.mjs";
import { browserCapabilityReport } from "./capabilities.mjs";
import { defaultStateDir } from "../auto/state.mjs";
import { acquireSendLock, messageHash, readSendIntent, sendStatePaths, writeSendIntent } from "./review-send-state.mjs";
import { draftAudit, forgetDraftRequest, forgetPageDraftRequests, isDraftHash, listDraftRequests, recordDraftRequest } from "./review-draft-state.mjs";
import { observeResourceHolder } from "./resource-holder.mjs";

// Every review/consult chat must live in the repository's configured ChatGPT project
// (`review.projectId` / `review.projectName` in orca.config.json). The slug after the id is optional
// in ChatGPT URLs, so the project is matched by its id.
export const reviewProjectId = () => requireSetting("review.projectId");
// Opt-in escape hatch, only for a project view that will not load. An outside chat is recorded as such in every
// receipt, and a page may never mix the two modes.
export const outsideProjectAllowed = () => peekConfig()?.review?.allowOutsideProject === true;
export const OUTSIDE_LANDING_URL = "https://chatgpt.com/";
/** A plain chatgpt.com chat (no project path). Project URLs of another project are never outside chats. */
// ChatGPT shows a placeholder conversation id ("c/local-chatgpt:<uuid>") until the server assigns the real one, so a
// recorded sentUrl can be a placeholder for the same conversation now shown with a real id. The prompt evidence is
// still required before anything is confirmed.
export const isPlaceholderConversation = (url) => /\/c\/local-chatgpt(%3A|:)/i.test(String(url ?? ""));
// A recorded placeholder is the only wildcard, and it is resolved to the real conversation id as soon as one is seen.
const sameConversation = (recorded, current, outside) =>
  recorded === current ||
  (isPlaceholderConversation(recorded) && (outside ? isOutsideChatUrl(current, { conversation: true }) : isReviewProjectUrl(current, { conversation: true })));

export function isOutsideChatUrl(url, { conversation = false } = {}) {
  try {
    const u = new URL(url);
    if (u.origin !== "https://chatgpt.com") return false;
    if (u.pathname.startsWith("/g/")) return false;
    if (u.pathname === "/" || u.pathname === "") return !conversation;
    return /^\/c\/[\w.%:-]+$/.test(u.pathname);
  } catch {
    return false;
  }
}
export const reviewProjectUrl = () => `https://chatgpt.com/g/${reviewProjectId()}/project`;
const composerNames = () => ["Ask ChatGPT", `New chat in ${requireSetting("review.projectName")}`, "Reply to ChatGPT"];
const DISCLAIMER = "ChatGPT can make mistakes";

/** @typedef {{status: number | null, stdout: string, stderr: string}} ExecResult */
/** @typedef {(command: string, args: string[], cwd: string) => ExecResult} Exec */
/** @type {Exec} */
// Browser transport calls are bounded so a hung desktop bridge cannot stall a guarded receipt; a timed-out read is
// ambiguous and never authorizes a click.
export const BROWSER_CALL_TIMEOUT_MS = 20_000;
const defaultExec = (command, args, cwd, options) =>
  spawnSync(command, args, { cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: options?.timeoutMs ?? BROWSER_CALL_TIMEOUT_MS });
/** @type {(ms: number) => void} */
const defaultSleep = (ms) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

// Keep review-tab creation anchored to the main checkout. Existing worker-owned tabs are discovered
// across worktrees and every page action is pinned to the supplied browserPageId.
function mainCheckout(exec, cwd) {
  const r = exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd);
  const common = r.status === 0 ? r.stdout.trim() : "";
  return common.endsWith("/.git") ? common.slice(0, -"/.git".length) : cwd;
}

/**
 * Orca resolves "current" (and a bridged host's tab scope) from the working directory of the CLI call, not from the
 * guard's own checkout. Guard state stays with the main checkout; the browser calls run in `workspace` when one is
 * named, which must be a worktree of the same repository. Without it they run in the main checkout.
 */
function browserScope(exec, repoRoot, workspace) {
  const main = mainCheckout(exec, repoRoot);
  if (!workspace) return { main, cwd: main };
  const canonical = (p) => { try { return realpathSync(p); } catch { return null; } };
  if (!isAbsolute(workspace)) return { error: refuse("WORKSPACE_INVALID", "--workspace must be an absolute path") };
  const real = canonical(workspace);
  if (!real) return { error: refuse("WORKSPACE_INVALID", "--workspace does not exist") };
  // It must be a worktree ROOT (not a nested directory), so Orca resolves exactly this workspace.
  const top = exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], real);
  const topdir = top.status === 0 ? canonical(top.stdout.trim()) : null;
  if (topdir !== real) return { error: refuse("WORKSPACE_INVALID", "--workspace must be the root of a Git worktree") };
  const r = exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], real);
  const common = r.status === 0 ? r.stdout.trim() : "";
  const root = common.endsWith("/.git") ? common.slice(0, -"/.git".length) : null;
  if (root === null || (canonical(root) ?? root) !== (canonical(main) ?? main)) return { error: refuse("WORKSPACE_NOT_OF_REPO", `--workspace must be a worktree of ${main}`) };
  return { main, cwd: real };
}

// ProseMirror innerText inflates blank paragraph separators; preserve single line breaks and indentation.
const normDraft = (t) => t.replace(/\r\n?/g, "\n").replace(/\n(?:[\t ]*\n)+/g, "\n\n").trim();

const refuse = (code, detail) => ({ ok: false, code, ...(detail ? { detail } : {}) });

class ReviewGrantLost extends Error {
  constructor(grantCode) {
    super("Review-browser grant lost");
    this.grantCode = grantCode;
  }
}

function assertReviewGrant(checkReviewGrant) {
  if (!checkReviewGrant) return;
  const verdict = checkReviewGrant();
  if (verdict?.ok !== true) throw new ReviewGrantLost(verdict?.code ?? "GRANT_STATE_UNAVAILABLE");
  return verdict.grant;
}

// Orca 1.4.309 pins the page/URL, not our grant. Check locally immediately before each native call
// in Send/Delete/Clear, including reads, so fallbacks and verification cannot continue after custody loss.
function fencedBrowserExec(exec, checkReviewGrant) {
  if (!checkReviewGrant) return exec;
  return (...args) => {
    assertReviewGrant(checkReviewGrant);
    return exec(...args);
  };
}

const grantRefusal = (error, detail) => ({
  ...refuse("REVIEW_GRANT_INVALID", detail), grantCode: error.grantCode, grantStillHeld: false,
});

function orca(exec, cwd, args) {
  const result = exec(process.env.ORCA_CLI_COMMAND || "orca", [...args, "--json"], cwd, { timeoutMs: BROWSER_CALL_TIMEOUT_MS });
  try {
    const body = JSON.parse(result.stdout);
    if (body.ok === false) return { error: body.error?.message ?? "orca error", code: body.error?.code };
    if (result.status === 0) return { value: body.result ?? {} };
  } catch { /* Fall through to bounded transport/parse failure. */ }
  return { error: (result.stderr || "orca returned invalid JSON or failed").trim().slice(0, 300) };
}

function browserFailure(stage, result) {
  if (result.code === "browser_host_unavailable") {
    return { ...refuse("BROWSER_HOST_UNAVAILABLE", "The desktop hosting this page is unavailable. Restore its connection and reconcile the same page; do not create a replacement chat."), stage, causeCode: result.code };
  }
  return { ...refuse(stage, result.error), ...(result.code ? { causeCode: result.code } : {}) };
}

export function isReviewProjectUrl(
  url,
  { conversation = false, projectId = reviewProjectId() } = {},
) {
  try {
    const u = new URL(url);
    const inProject = u.pathname
      .split("/")
      .some((part) => part === projectId || part.startsWith(`${projectId}-`));
    if (u.origin !== "https://chatgpt.com" || !inProject) return false;
    return conversation ? /\/c\/[\w.%:-]+$/.test(u.pathname) : true;
  } catch {
    return false;
  }
}

export function conversationId(url) {
  try {
    return /\/c\/([\w.%:-]+)$/.exec(new URL(url).pathname)?.[1] ?? null;
  } catch {
    return null;
  }
}

// A runtime whose browser is hosted by a connected desktop (the bridge) refuses `--worktree all` with
// this code: tabs are scoped to one host workspace. Only that refusal triggers the narrower listing;
// any other failure stays a failure.
const BRIDGE_SCOPE_CODE = "desktop_browser_bridge_out_of_scope";

/** List tabs across worktrees, or only the caller's workspace when the runtime's browser bridge refuses `all`. */
function listTabs(exec, cwd) {
  const all = orca(exec, cwd, ["tab", "list", "--worktree", "all"]);
  if (all.code !== BRIDGE_SCOPE_CODE) return all;
  const current = orca(exec, cwd, ["tab", "list", "--worktree", "current"]);
  return current.error ? current : { ...current, scope: "current" };
}

function activeTab(exec, cwd, pageId) {
  const tabs = listTabs(exec, cwd);
  if (tabs.error) return browserFailure("TAB_LIST_FAILED", tabs);
  const tab = (tabs.value.tabs ?? []).find((t) => t.browserPageId === pageId);
  if (!tab) {
    return refuse("PAGE_NOT_FOUND", tabs.scope === "current"
      ? `${pageId} (this runtime lists only the current workspace's tabs; pass --workspace PATH, a worktree of this repository that owns the page)`
      : pageId);
  }
  return { ok: true, tab };
}

/** Resolve an exact page without switching the user's visible tab or requiring it to be active. */
function focus(exec, cwd, pageId, projectId = reviewProjectId()) {
  const found = activeTab(exec, cwd, pageId);
  if (!found.ok) return found;
  if (isReviewProjectUrl(found.tab.url, { projectId })) return { ok: true, url: found.tab.url, outsideProject: false, tab: found.tab };
  if (outsideProjectAllowed() && isOutsideChatUrl(found.tab.url)) return { ok: true, url: found.tab.url, outsideProject: true, tab: found.tab };
  return refuse("WRONG_PROJECT", found.tab.url);
}

// Orca's `snapshot` command does not accept `--expect-url` (it is read-only); the URL guard is applied to
// every acting command (`fill`, `click`) and to `eval`. The page URL is re-checked by callers via focus().
function snapshot(exec, cwd, pageId) {
  const snap = orca(exec, cwd, ["snapshot", "--page", pageId]);
  if (snap.error) return browserFailure("SNAPSHOT_FAILED", snap);
  const refs = Object.entries(snap.value.refs ?? {}).map(([ref, v]) => ({ ref, ...v }));
  return {
    ok: true,
    refs,
    origin: snap.value.origin ?? "",
    text: String(snap.value.snapshot ?? ""),
  };
}

const findRef = (refs, role, names) =>
  refs.find((r) => r.role === role && names.some((n) => r.name === n))?.ref;

function evaluate(exec, cwd, pageId, expression, expectedUrl) {
  const r = orca(exec, cwd, ["eval", "--page", pageId, "--expression", expression, ...(expectedUrl ? ["--expect-url", expectedUrl] : [])]);
  return r.error ? browserFailure("EVAL_FAILED", r) : { ok: true, text: String(r.value.result ?? "") };
}

export function composerDraftText(element) {
  if (!element) return "";
  if (typeof element.value === "string") return element.value;
  const text = (node) => {
    if (node.nodeType === 3) return node.nodeValue || "";
    if (node.nodeName === "BR") return "\n";
    return Array.from(node.childNodes ?? []).map(text).join("");
  };
  return Array.from(element.children ?? [])
    .map((node) => (node.matches?.("[data-empty-paragraph=true]") ? "" : text(node)))
    .join("\n");
}

// Read-only page health: a disabled Send means nothing can be sent, and ChatGPT's project page can load without
// its chat list ("Could not load project chats"), which explains a missing composer.
export const PAGE_STATE_JS = `(() => {
  const main = document.querySelector('main')?.innerText || document.querySelector('main')?.textContent || '';
  const send = [...document.querySelectorAll('button')].find((b) => /^send/i.test(b.getAttribute('aria-label') || ''));
  const composer = document.querySelector('#prompt-textarea, [contenteditable=true]');
  return JSON.stringify({
    sendPresent: Boolean(send),
    sendDisabled: send ? Boolean(send.disabled) : null,
    // A link in the composer makes some ChatGPT builds check project permissions before sending; when that check
    // fails, Send stays disabled and the page shows "Couldn't check project permissions. Retry to attach files".
    // No regular expression here: this string is a template literal, so an escaped character such as \S would reach
    // the browser as a literal S and make the whole expression a syntax error.
    composerHasLink: Boolean(composer && (composer.querySelector('a[href]') || (composer.innerText || composer.textContent || "").includes("http"))),
    loadErrors: [/could(?:n't| not) load (?:project )?chats/i, /can.t load projects/i].some((re) => re.test(main)) ? ['project-load-failed'] : [],
  });
})()`;

function pageState(exec, cwd, pageId, url) {
  const r = evaluate(exec, cwd, pageId, PAGE_STATE_JS, url);
  // An unreadable page state is not permission to send: callers must treat it as unknown and stop.
  if (!r.ok) return { unreadable: true };
  try {
    const parsed = JSON.parse(r.text);
    return {
      sendPresent: parsed?.sendPresent === true,
      sendDisabled: typeof parsed?.sendDisabled === "boolean" ? parsed.sendDisabled : null,
      composerHasLink: parsed?.composerHasLink === true,
      loadErrors: Array.isArray(parsed?.loadErrors) ? parsed.loadErrors : [],
    };
  } catch { return { unreadable: true }; }
}

const DRAFT_JS = `(() => { const e = document.querySelector('#prompt-textarea, textarea, [contenteditable=true]'); return (${composerDraftText.toString()})(e); })()`;

// Clear deliberately recognizes only the exact text composer, not the broad Send selector.
// Fail closed on unfamiliar markup, embedded objects or text the Send reader would omit.
export function exactDraftText(element, readText) {
  if (!element || !element.isConnected) return null;
  if (element.tagName === "TEXTAREA" && !element.disabled && !element.readOnly) return element.value;
  if (element.getAttribute("contenteditable") !== "true") return null;
  const plain = (node) => node.nodeType === 3 || (node.nodeName === "BR" && !node.childNodes.length);
  if (!Array.from(element.childNodes).every((node) => node.nodeName === "P" && Array.from(node.childNodes).every(plain) &&
      (node.getAttribute("data-empty-paragraph") !== "true" || node.textContent === ""))) return null;
  if (element.childNodes.length === 1 && element.firstChild.textContent === "" && element.firstChild.childNodes.length <= 1) return "";
  return readText(element);
}

const EXACT_DRAFT_JS = `(() => { const fields = document.querySelectorAll('#prompt-textarea'); return JSON.stringify(fields.length === 1 ? (${exactDraftText.toString()})(fields[0], ${composerDraftText.toString()}) : null); })()`;

// Orca 1.4.309 has pinned `clear`, but no compare-and-clear. Compare again in the same
// synchronous, pinned eval as the mutation so a changed draft/URL is never blindly cleared.
export function compareAndClearDraft(document, url, expected, readText) {
  if (document.location.href !== url) return "url-changed";
  const fields = document.querySelectorAll("#prompt-textarea");
  if (fields.length !== 1 || readText(fields[0]) !== expected) return "draft-changed";
  const e = fields[0];
  const view = document.defaultView;
  if (e.tagName === "TEXTAREA") {
    Object.getOwnPropertyDescriptor(view.HTMLTextAreaElement.prototype, "value").set.call(e, "");
  } else {
    const paragraph = document.createElement("p");
    // This is the editor's empty-paragraph placeholder, not an additional line of text.
    paragraph.setAttribute("data-empty-paragraph", "true");
    paragraph.append(document.createElement("br"));
    e.replaceChildren(paragraph);
  }
  e.dispatchEvent(new view.InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
  return "cleared";
}
const CLEAR_DRAFT_JS = (url, text) => `(${compareAndClearDraft.toString()})(document, ${JSON.stringify(url)}, ${JSON.stringify(text)}, (e) => (${exactDraftText.toString()})(e, ${composerDraftText.toString()}))`;

function browserLocation(pageId, focused, workspace) {
  return { pageId, url: focused.url, workspace, browserHost: focused.tab.browserHost ?? null,
    profileId: focused.tab.profileId ?? null, profileLabel: focused.tab.profileLabel ?? null };
}

function sameDraftScope(a, b) {
  if (a.url !== b.url) return false;
  const sameHost = JSON.stringify(a.browserHost) === JSON.stringify(b.browserHost);
  if (a.pageId === b.pageId) return sameHost && a.profileId === b.profileId;
  // A project landing composer can be shared across pages; do not infer a shared
  // profile or renderer from the agent's/worktree's host or from a missing field.
  return a.url === reviewProjectUrl() && sameHost && a.browserHost !== null && !!a.profileId && a.profileId === b.profileId;
}

function draftOwner(stateDir, location, hash, observeHolder, currentGrant) {
  const matches = listDraftRequests(stateDir).filter((r) => r.draftHash === hash && sameDraftScope(r, location));
  if (!matches.length) return { status: "unknown" };
  if (matches.length !== 1) return { status: "unproven", reason: "multiple-recorded-holders" };
  const { holder, pageId: sourcePageId } = matches[0];
  const proof = currentGrant?.token === holder.token ? { status: "live", reason: "current-grant" } : observeHolder(holder);
  return { status: proof.status, holder, sourcePageId, proof };
}

function draftIdentity(text) {
  return { draftHash: messageHash(text), draftLength: text.length, draftFirstLine: text.split(/\r?\n|\r/, 1)[0].slice(0, 160) };
}
export const FIRST_MESSAGE_JS =
  "(() => { const user = document.querySelector('main [data-message-author-role=\"user\"], main [data-user-message-bubble=\"true\"]'); const message = user?.querySelector('.whitespace-pre-wrap') || user; if (message) return JSON.stringify({ text: message.innerText || '', fallback: false }); const m = document.querySelector('main')?.innerText || ''; const i = m.indexOf('You said:'); if (i < 0) return JSON.stringify({ text: '', fallback: true }); const j = m.indexOf('ChatGPT said:', i); return JSON.stringify({ text: m.slice(i + 9, j < 0 ? undefined : j), fallback: true }); })()";

const normMessage = (t) => String(t ?? "").replace(/\s+/g, " ").trim();
function firstMessageResult(value) {
  try {
    const parsed = JSON.parse(value);
    return typeof parsed?.text === "string" && typeof parsed?.fallback === "boolean" ? parsed : null;
  } catch {
    return null;
  }
}

// The assistant text is read from the turn that carries the recorded prompt id, so a reply to an earlier request in
// the same conversation cannot be mistaken for this one.
const REPLY_JS_FOR = (promptId) => `(() => {
  const p = document.querySelector('main [data-accepted-prompt-id="${promptId}"]');
  if (!p) return JSON.stringify({ missing: true });
  const turn = p.closest('[data-virtualized-turn], article, [data-testid^="conversation-turn"]') || p.parentElement;
  const m = turn ? (turn.innerText || '') : '';
  const i = m.lastIndexOf('ChatGPT said:');
  return JSON.stringify({ reply: i < 0 ? '' : m.slice(i), blocked: /cloudflare_challenge|verify you are human/i.test(m || '') });
})()`;

const REPLY_JS =
  "(() => { const m = document.querySelector('main')?.innerText || ''; const i = m.lastIndexOf('ChatGPT said:'); return JSON.stringify({ reply: i < 0 ? '' : m.slice(i), blocked: /cloudflare_challenge|verify you are human/i.test(m) }); })()";

/** Open the configured ChatGPT project page and prove it is ready: right project, logged in, composer present. */
export function reviewOpen({ repoRoot, exec = defaultExec, sleep = defaultSleep, attempts = 8, intervalMs = 4000, workspace }) {
  const scope = browserScope(exec, repoRoot, workspace);
  if (scope.error) return scope.error;
  repoRoot = scope.cwd;
  // Optional dedicated browser profile for review chats. A desktop-bridged host cannot choose profiles
  // (the desktop owns them), so that is a refusal, never a silent retry in the default profile.
  const profileId = peekConfig()?.review?.profileId;
  const created = orca(exec, repoRoot, ["tab", "create", "--url", reviewProjectUrl(), ...(profileId ? ["--profile", profileId] : [])]);
  if (created.error && profileId && created.code === "desktop_browser_bridge_not_forwarded") {
    return { ...refuse("PROFILE_NOT_CONTROLLABLE", "review.profileId is set but this host's browser is hosted by a desktop, which owns profiles. Select the profile on the desktop (open the review tab there) or remove review.profileId."), causeCode: created.code };
  }
  if (created.error) return browserFailure("BROWSER_UNAVAILABLE", created);
  let pageId = created.value.browserPageId;
  let focused = focus(exec, repoRoot, pageId);
  if (!focused.ok) return focused;
  // The page is still loading right after create; poll for the composer before giving up.
  let snap;
  for (let i = 0; i < attempts; i += 1) {
    snap = snapshot(exec, repoRoot, pageId);
    if (!snap.ok) return snap;
    if (snap.refs.some((r) => r.role === "button" && /^(log in|sign up|sign in)/i.test(r.name ?? ""))) {
      return refuse("NOT_LOGGED_IN", "Log in to chatgpt.com in the Orca browser, then rerun");
    }
    if (findRef(snap.refs, "textbox", composerNames())) {
      if (focused.outsideProject !== false || focused.url !== reviewProjectUrl()) {
        return refuse("OPEN_WRONG_LANDING", `review-open must land on the project page ${reviewProjectUrl()}, not ${focused.url}; nothing was sent.`);
      }
      // Revalidate immediately before reporting readiness: the page can navigate while the snapshot is polled.
      const still = focus(exec, repoRoot, pageId);
      if (!still.ok || still.url !== reviewProjectUrl() || still.outsideProject !== false) {
        return refuse("OPEN_WRONG_LANDING", `the page moved away from ${reviewProjectUrl()} while it was loading; nothing was sent.`);
      }
      return { ok: true, pageId, url: focused.url, outsideProject: focused.outsideProject === true };
    }
    if (i < attempts - 1) sleep(intervalMs);
  }
  const state = pageState(exec, repoRoot, pageId, focused.url);
  orca(exec, repoRoot, ["tab", "close", "--page", pageId]);
  // Opt-in only: the project view itself will not load, so open a plain chat instead and say so in the receipt.
  if (outsideProjectAllowed()) {
    const fallback = reviewOpenOutsideProject({ repoRoot, exec, sleep, attempts, intervalMs, profileId, reason: state?.loadErrors?.length ? "project-load-failed" : "composer-missing" });
    return fallback;
  }
  const loaded = state?.loadErrors?.length ? ` the page reports ${state.loadErrors.join(", ")} (ChatGPT's project view did not finish loading)` : "";
  return { ...refuse("COMPOSER_MISSING", `${snap?.origin ?? focused.url}: no composer appeared before the timeout.${loaded} Nothing was sent.`), ...(state ? { pageState: state } : {}) };
}

/**
 * Read-only readiness proof for preflight: the same checks as review-open (right project, logged in,
 * composer present), then the probe tab is closed. It never creates a chat. Only this receipt decides
 * whether browser review is available; Orca status flags (desktopWindowStatus, identity/profile
 * support, a tab with loaded:false) are not evidence either way.
 */
/** The opt-in fallback: a plain chatgpt.com chat, never presented as a project chat. */
function reviewOpenOutsideProject({ repoRoot, exec, sleep, attempts, intervalMs, profileId, reason }) {
  const created = orca(exec, repoRoot, ["tab", "create", "--url", OUTSIDE_LANDING_URL, ...(profileId ? ["--profile", profileId] : [])]);
  if (created.error) return browserFailure("BROWSER_UNAVAILABLE", created);
  const pageId = created.value.browserPageId;
  const focused = focus(exec, repoRoot, pageId);
  if (!focused.ok) return focused;
  for (let i = 0; i < attempts; i += 1) {
    const snap = snapshot(exec, repoRoot, pageId);
    if (!snap.ok) return snap;
    if (snap.refs.some((r) => r.role === "button" && /^(log in|sign up|sign in)/i.test(r.name ?? ""))) {
      return refuse("NOT_LOGGED_IN", "Log in to chatgpt.com in the Orca browser, then rerun");
    }
    if (findRef(snap.refs, "textbox", composerNames())) {
      if (focused.url !== OUTSIDE_LANDING_URL || focused.outsideProject !== true) {
        return refuse("OPEN_WRONG_LANDING", `the fallback must land on ${OUTSIDE_LANDING_URL}, not ${focused.url}; nothing was sent.`);
      }
      const still = focus(exec, repoRoot, pageId);
      if (!still.ok || still.url !== OUTSIDE_LANDING_URL || still.outsideProject !== true) {
        return refuse("OPEN_WRONG_LANDING", `the fallback page moved away from ${OUTSIDE_LANDING_URL} while it was loading; nothing was sent.`);
      }
      return { ok: true, pageId, url: focused.url, outsideProject: true, outsideProjectReason: reason,
        note: "review.allowOutsideProject is enabled and the configured project view would not load; this chat is NOT in the review project, and every receipt records that." };
    }
    if (i < attempts - 1) sleep(intervalMs);
  }
  orca(exec, repoRoot, ["tab", "close", "--page", pageId]);
  return refuse("COMPOSER_MISSING", `${OUTSIDE_LANDING_URL}: no composer appeared in the fallback plain chat either. Nothing was sent.`);
}

export function reviewCheck(options) {
  const opened = reviewOpen(options);
  if (!opened.ok) return opened;
  const scope = browserScope(options.exec ?? defaultExec, options.repoRoot, options.workspace);
  if (scope.error) return scope.error;
  const repoRoot = scope.cwd;
  const closed = closeTab(options.exec ?? defaultExec, repoRoot, opened.pageId);
  return { ok: true, ready: true, url: opened.url, probeTabClosed: closed };
}

// Read structured user messages only; page-wide text is not submission proof.
export function submittedUserMessages(document) {
  const roles = [...document.querySelectorAll('main [data-message-author-role="user"]')];
  const bubbles = roles.length ? roles : [...document.querySelectorAll('main [data-user-message-bubble="true"]')];
  // ChatGPT's turn layout (virtualized turns; no author-role attribute) marks the user's prompt container with
  // data-accepted-prompt-id, next to an `h4[data-conversation-role=user]` heading. It is only present once the
  // turn has been rendered; while a reply is still being generated the prompt may be absent from the page.
  const users = bubbles.length ? bubbles : [...document.querySelectorAll('main [data-accepted-prompt-id]')];
  return users.map((user) => {
    const message = user.querySelector('.whitespace-pre-wrap') || user;
    return message.innerText ?? message.textContent ?? "";
  });
}
const SUBMITTED_MESSAGES_JS = `JSON.stringify((${submittedUserMessages.toString()})(document))`;

// ChatGPT virtualizes long conversations: only rendered turns are in the DOM, so a rendered count is not the
// submitted count. Each resolved prompt does carry a stable per-message id, which is what proves "new since".
export function submittedPromptEntries(document) {
  // The current layout marks each submitted prompt with data-accepted-prompt-id (and it is the element that carries
  // the stable id). Older layouts expose author roles or a user bubble instead; use those only when absent.
  const prompts = [...document.querySelectorAll("main [data-accepted-prompt-id]")];
  const roles = [...document.querySelectorAll('main [data-message-author-role="user"]')];
  const bubbles = [...document.querySelectorAll('main [data-user-message-bubble="true"]')];
  const users = prompts.length ? prompts : roles.length ? roles : bubbles;
  return users.map((user) => {
    const message = user.querySelector(".whitespace-pre-wrap") || user;
    // The id may sit on the prompt container or on an enclosing turn, depending on the layout that rendered it.
    const id = user.getAttribute("data-accepted-prompt-id")
      || user.closest?.("[data-accepted-prompt-id]")?.getAttribute("data-accepted-prompt-id")
      || user.getAttribute("data-message-id")
      || user.closest?.("[data-message-id]")?.getAttribute("data-message-id")
      || null;
    return { id, text: message.innerText ?? message.textContent ?? "" };
  });
}
const SUBMITTED_ENTRIES_JS = `JSON.stringify((${submittedPromptEntries.toString()})(document))`;

function messageEntries(exec, cwd, pageId, url) {
  const result = evaluate(exec, cwd, pageId, SUBMITTED_ENTRIES_JS, url);
  if (!result.ok) return result;
  try {
    const raw = JSON.parse(result.text);
    if (!Array.isArray(raw)) throw new Error();
    const entries = raw.map((e) => (typeof e === "string" ? { id: null, text: e } : { id: typeof e?.id === "string" ? e.id : null, text: typeof e?.text === "string" ? e.text : null }));
    if (entries.some((e) => e.text === null)) throw new Error();
    return { ok: true, entries };
  } catch { return refuse("SUBMISSION_UNREADABLE", "Structured user messages could not be read; do not resend."); }
}

/** The last rendered prompt is this intent's request AND it is newer than the intent's recorded baseline. */
function isNewSubmission(entries, exactHash, looseHashes, beforeLastId, beforeCount) {
  const last = entries.at(-1);
  if (!last || !sameMessage(last.text, exactHash, looseHashes)) return false;
  // Ids survive virtualization; a rendered count does not. Fall back to the count only when no id was recorded.
  if (beforeLastId && last.id) return last.id !== beforeLastId;
  return entries.length === beforeCount + 1;
}

function submittedMessages(exec, cwd, pageId, url) {
  const result = evaluate(exec, cwd, pageId, SUBMITTED_MESSAGES_JS, url);
  if (!result.ok) return result;
  try {
    const messages = JSON.parse(result.text);
    if (!Array.isArray(messages) || messages.some((m) => typeof m !== "string")) throw new Error();
    return { ok: true, messages };
  } catch { return refuse("SUBMISSION_UNREADABLE", "Structured user messages could not be read; do not resend."); }
}

// ChatGPT re-renders the submitted prompt with its own formatting: CRLF differences, paragraph breaks collapsed,
// line breaks inserted around links and punctuation, and markdown formatting consumed (inline-code backticks are
// not displayed at all). The exact normalized hash therefore differs for a message delivered verbatim. The
// renderer-normalized hashes below undo only those observed rendering effects: whitespace runs collapse to one
// space, spacing around brackets/quotes/closing punctuation is removed, and outer whitespace dropped by the page
// is trimmed. Version 2 additionally removes backtick characters. Words, numbers and punctuation separators are
// never merged, so "issue 12 34" and "issue 1234", a hyphen and a space, or "#43" and "#44" stay different
// messages. The version-2 hash is stored beside the old one so intents recorded before this fix still reconcile.
const legacyRendererNormalized = (text) =>
  String(text)
    .replace(/\r\n?/g, "\n")
    .replace(/\s+/g, " ")              // rendering collapses paragraph breaks and wraps lines
    .replace(/\s+(?=[([{<"\'`])/g, "")  // no space before an opening bracket or quote
    .replace(/([([{<"\'`])\s+/g, "$1")  // no space after one
    .replace(/\s+(?=[)\]}>.,;:!?\'"`])/g, ""); // no space before closing punctuation
/** The pre-0.6.3 normalization, exported so a stored legacy loose hash remains testable. */
export const rendererNormalizedLegacy = legacyRendererNormalized;
// A backtick is markdown control syntax, not rendered text: ChatGPT displays `numeric-`now` callers` as
// `numeric-now callers`. Remove them before applying the whitespace rules so both the request and the rendered
// prompt take the same path. Trim because the rendered prompt does not carry the request file's trailing newline.
export const rendererNormalized = (text) =>
  legacyRendererNormalized(String(text).replace(/`/g, "")).trim();
export const looseMessageHash = (text) => messageHash(rendererNormalized(text));
export const legacyLooseMessageHash = (text) => messageHash(legacyRendererNormalized(text));
/** A legacy intent has no loose hash; an operator-supplied exact prior request proves it without weakening the check. */
const priorLooseHashes = (intent, priorMessage) => {
  const hashes = [intent?.looseHash, intent?.looseHashV2].filter((h) => typeof h === "string");
  if (priorMessage && messageHash(normDraft(priorMessage)) === intent?.messageHash) {
    hashes.push(legacyLooseMessageHash(priorMessage), looseMessageHash(priorMessage));
  }
  return [...new Set(hashes)];
};
const sameMessage = (displayed, exactHash, looseHashes = []) => {
  const text = displayed ?? "";
  if (messageHash(normDraft(text)) === exactHash) return true;
  if (!looseHashes.length) return false;
  return looseHashes.includes(looseMessageHash(text)) || looseHashes.includes(legacyLooseMessageHash(text));
};
// Reconciliation has the request file, so a stored legacy intent can be matched with the version-2 hash of the
// exact request it already proves by messageHash; nothing recorded is rewritten.
const intentLooseHashes = (intent, message) =>
  message && intent?.messageHash === messageHash(normDraft(message))
    ? [...new Set([...priorLooseHashes(intent), looseMessageHash(message)])]
    : priorLooseHashes(intent);

function reconcileIntent(exec, cwd, pageId, message, intent) {
  if (!intent || intent.pageId !== pageId || intent.messageHash !== messageHash(normDraft(message))) {
    return refuse("SEND_INTENT_MISMATCH", "No matching durable send intent. Preserve the page and inspect it; do not resend.");
  }
  // An ambiguous first send whose click errored stays unattributed: an existing conversation that happens to hold the
  // same request is not evidence that this attempt created it.
  if (intent.state === "sent" && typeof intent.sentLastId !== "string") {
    return refuse("SEND_UNATTRIBUTED", "This page recorded a confirmed send before prompt identities were stored, so no conversation can be attributed to it with evidence; record the chat that was actually sent.");
  }
  if (intent.beforeCount === 0 && intent.click !== "ok") {
    return refuse("SEND_UNATTRIBUTED", `A first request is only attributed when its Send click is known to have succeeded (recorded: ${intent.click ?? "none"}); inspect the page and record a new chat if you sent it yourself. Do not resend.`);
  }
  const found = focus(exec, cwd, pageId);
  if (!found.ok) return found;
  // The page must still be the same kind of conversation this intent was recorded in: a project chat stays a
  // project chat, and an opt-in outside chat stays outside.
  const rightKind = intent.outsideProject
    ? isOutsideChatUrl(found.url, { conversation: true }) && found.outsideProject === true
    : isReviewProjectUrl(found.url, { conversation: true }) && found.outsideProject === false;
  if (!rightKind ||
      (conversationId(intent.url) && !sameConversation(intent.url, found.url, intent.outsideProject === true)) ||
      (intent.sentUrl && !sameConversation(intent.sentUrl, found.url, intent.outsideProject === true))) {
    return refuse("SEND_UNCONFIRMED", "The pinned page is not the intended conversation; do not resend.");
  }
  // A first request must prove it started from the project landing page: from anywhere else, a conversation that
  // merely contains the same text cannot be told apart from one that predates this attempt.
  if (intent.beforeCount === 0 && intent.url !== (intent.outsideProject ? OUTSIDE_LANDING_URL : reviewProjectUrl())) {
    return refuse("SEND_UNCONFIRMED", "This intent records a first request that did not start from the project landing page, so the resulting conversation cannot be attributed to it; do not resend.");
  }
  const submitted = messageEntries(exec, cwd, pageId, found.url);
  if (!submitted.ok) return submitted;
  const lastEntry = submitted.entries.at(-1);
  // Nothing rendered yet is retryable (the prompt may hydrate); a rendered prompt without a stable id is not.
  if (!lastEntry) {
    return refuse("SEND_UNCONFIRMED", "No submitted prompt is rendered yet. This is not proof of non-delivery; do not resend.");
  }
  if (!lastEntry.id) return refuse("SUBMISSION_UNIDENTIFIED", "The submitted prompt carries no stable identity, so delivery cannot be proven; do not resend.");
  if (intent.sentLastId !== undefined && lastEntry.id !== intent.sentLastId) {
    return refuse("SEND_UNCONFIRMED", "The conversation's newest prompt is not the one this page recorded as submitted; do not resend.");
  }
  if (!isNewSubmission(submitted.entries, intent.messageHash, intentLooseHashes(intent, message), intent.beforeLastId, intent.beforeCount)) {
    return refuse("SEND_UNCONFIRMED", "The expected new user message is not uniquely visible after the recorded baseline. This is not proof of non-delivery; do not resend.");
  }
  const last = submitted.entries.at(-1);
  return { ok: true, pageId, url: found.url, submission: "confirmed", reconciled: true, messageHash: intent.messageHash, outsideProject: intent.outsideProject === true, ...(last?.id ? { lastId: last.id } : {}) };
}

/** Read-only reconciliation: never fills, clicks, creates a chat, clears a lock or retries a send. */
export function reviewReconcile({ repoRoot, exec = defaultExec, pageId, message, stateDir, workspace }) {
  const scope = browserScope(exec, repoRoot, workspace);
  if (scope.error) return scope.error;
  repoRoot = scope.cwd;
  try {
    const paths = sendStatePaths(stateDir ?? defaultStateDir(scope.main), pageId);
    return reconcileIntent(exec, repoRoot, pageId, message, readSendIntent(paths));
  } catch (error) { return refuse("SEND_STATE_UNREADABLE", String(error.message).slice(0, 300)); }
}

// A long conversation can leave the composer and its Send button out of the rendered viewport, so the snapshot has no
// ref for them. Scrolling is a pinned, read-only-adjacent action (exact page and URL), and it changes no content.
const SCROLL_JS = "(() => { window.scrollTo(0, document.body.scrollHeight); return 'ok'; })()";
function scrollToBottom(exec, cwd, pageId, url) {
  const r = evaluate(exec, cwd, pageId, SCROLL_JS, url);
  return r.ok;
}

/**
 * Some ChatGPT builds do not register a programmatic fill: the text appears, but no Send button is offered, or Send
 * stays disabled. Typing through the browser's own editing pipeline does register it. This runs entirely inside the
 * page expression, so it carries the same exact page and URL guard as `fill`; it never uses an unguarded command.
 */
const typeIntoComposer = (message) => `(() => {
  const e = document.querySelector('#prompt-textarea, [contenteditable=true]');
  if (!e) return JSON.stringify({ ok: false, reason: 'no-composer' });
  e.focus();
  const selection = window.getSelection();
  const range = document.createRange();
  range.selectNodeContents(e);
  selection.removeAllRanges();
  selection.addRange(range);
  document.execCommand('delete');
  const inserted = document.execCommand('insertText', false, ${JSON.stringify(message)});
  return JSON.stringify({ ok: inserted === true, len: (e.innerText || '').length });
})()`;

function typedFill(exec, cwd, pageId, url, message) {
  const r = evaluate(exec, cwd, pageId, typeIntoComposer(message), url);
  if (!r.ok) return false;
  const draft = evaluate(exec, cwd, pageId, DRAFT_JS, url);
  return draft.ok && normDraft(draft.text) === normDraft(message);
}

/** Clear only an exact unsent request from an independently proven dead holder. Never sends or changes Send intent. */
export function reviewClearDraft({ repoRoot, exec = defaultExec, pageId, expectedUrl, draftHash, stateDir, workspace,
  checkReviewGrant, observeHolder = (holder) => observeResourceHolder(holder, { repoRoot }), recoveryLocation = null }) {
  if (!checkReviewGrant) return refuse("REVIEW_GRANT_REQUIRED", "Clearing a draft always requires the live review-browser grant.");
  if (!pageId || !expectedUrl || !isDraftHash(draftHash)) return refuse("INVALID_ARGS", "An exact page, URL and SHA-256 draft hash are required.");
  const scope = browserScope(exec, repoRoot, workspace);
  if (scope.error) return scope.error;
  stateDir ??= defaultStateDir(scope.main);
  const fenced = fencedBrowserExec(exec, checkReviewGrant);
  let location = recoveryLocation;
  const refuseClear = (code, detail) => ({ ...refuse(code, detail), ...(location ? { draftLocation: location } : {}) });
  let audit;
  let started = false;
  const finish = (outcome, result) => {
    audit.finish(outcome);
    return { ...result, auditFile: audit.file, clearOutcome: outcome };
  };
  try {
    let found = focus(fenced, scope.cwd, pageId);
    if (recoveryLocation && found.code === "PAGE_NOT_FOUND") {
      const tabs = listTabs(fenced, scope.cwd);
      if (tabs.error) return { ...browserFailure("TAB_LIST_FAILED", tabs), draftLocation: location };
      const candidates = (tabs.value.tabs ?? []).filter((tab) => tab.browserPageId && typeof tab.url === "string" &&
        sameDraftScope(recoveryLocation, browserLocation(tab.browserPageId, { url: tab.url, tab }, scope.cwd)));
      if (candidates.length === 1) {
        pageId = candidates[0].browserPageId;
        found = focus(fenced, scope.cwd, pageId);
      }
    }
    if (!found.ok) return { ...found, ...(location ? { draftLocation: location } : {}) };
    location = browserLocation(pageId, found, scope.cwd);
    if (location.url !== expectedUrl || (recoveryLocation && !sameDraftScope(recoveryLocation, location))) {
      return refuseClear("DRAFT_LOCATION_CHANGED", "The page no longer matches the recorded browser location. Nothing was cleared.");
    }
    const read = evaluate(fenced, scope.cwd, pageId, EXACT_DRAFT_JS, expectedUrl);
    if (!read.ok) return { ...read, draftLocation: location };
    const text = JSON.parse(read.text);
    if (typeof text !== "string") return refuseClear("DRAFT_UNREADABLE", "Could not identify a supported text-only composer. Nothing was cleared.");
    if (text === "" && recoveryLocation) {
      // Nothing to mutate; do not report an empty composer under a lost grant.
      assertReviewGrant(checkReviewGrant);
      forgetDraftRequest(stateDir, recoveryLocation.pageId, recoveryLocation.holderToken);
      return { ok: true, clearOutcome: "already-empty", draftLocation: location };
    }
    const identity = draftIdentity(text);
    if (text === "" || identity.draftHash !== draftHash) {
      return { ...refuseClear("DRAFT_HASH_MISMATCH", "The composer does not contain the exact requested draft. Nothing was cleared."), ...identity };
    }
    const currentGrant = assertReviewGrant(checkReviewGrant);
    if (!currentGrant || currentGrant.resource !== "review-browser") throw new ReviewGrantLost("GRANT_STATE_UNAVAILABLE");
    const ownership = draftOwner(stateDir, location, draftHash, observeHolder, currentGrant);
    if (ownership.status !== "dead" || ownership.holder.token >= currentGrant.token) {
      return { ...refuseClear("DRAFT_HOLDER_NOT_PROVEN_DEAD", "Only an exact recorded request of a natively proven dead holder can be cleared."), ...identity, draftOwnership: ownership };
    }
    // Persist proof before the only mutating call. A crash or lost transport keeps
    // an attempted receipt, never permission to blindly retry. Never record draft text.
    audit = draftAudit(stateDir, { draftHash, draftLength: identity.draftLength, draftLocation: location,
      sourcePageId: ownership.sourcePageId, holder: ownership.holder, holderProof: ownership.proof, clearingGrant: currentGrant });
    assertReviewGrant(checkReviewGrant);
    // Claim this exact dead token's proof once. A concurrent clear or a lost
    // browser reply must not let the same record authorize another mutation.
    if (!forgetDraftRequest(stateDir, ownership.sourcePageId, ownership.holder.token)) {
      return finish("not-cleared", refuseClear("DRAFT_PROOF_CHANGED", "The recorded proof is no longer available. Nothing was cleared."));
    }
    assertReviewGrant(checkReviewGrant);
    started = true;
    const cleared = evaluate(exec, scope.cwd, pageId, CLEAR_DRAFT_JS(expectedUrl, text), expectedUrl);
    assertReviewGrant(checkReviewGrant);
    if (cleared.ok && ["draft-changed", "url-changed"].includes(cleared.text)) {
      return finish("not-cleared", refuseClear("DRAFT_CHANGED", "The page or draft changed before the clear. Nothing was cleared."));
    }
    if (!cleared.ok || cleared.text !== "cleared") {
      return finish("unconfirmed", { ...refuseClear("DRAFT_CLEAR_UNCONFIRMED", "The clear outcome is unknown. Inspect the exact page; do not blindly retry."),
        ...(cleared.causeCode ? { causeCode: cleared.causeCode } : {}) });
    }
    const verified = evaluate(fenced, scope.cwd, pageId, EXACT_DRAFT_JS, expectedUrl);
    assertReviewGrant(checkReviewGrant);
    if (!verified.ok || verified.text !== JSON.stringify("")) {
      return finish("unconfirmed", refuseClear("DRAFT_CLEAR_UNCONFIRMED", "Could not verify an empty composer. Inspect the exact page; do not blindly retry."));
    }
    return finish("cleared", { ok: true, draftHash, draftLength: identity.draftLength, draftLocation: location,
      draftOwnership: ownership });
  } catch (error) {
    const result = error instanceof ReviewGrantLost
      ? grantRefusal(error, started ? "Grant lost after the clear call started. Inspect the exact page before any retry." : "Grant lost before the draft clear. Nothing was cleared.")
      : refuseClear("DRAFT_STATE_UNAVAILABLE", started ? "The clear outcome could not be safely recorded. Inspect the exact page." : "Draft proof or audit state could not be read or written. Nothing was cleared.");
    const outcome = started ? "unconfirmed" : "not-cleared";
    try { return audit ? finish(outcome, { ...result, draftLocation: location }) : { ...result, draftLocation: location }; }
    catch { return { ...result, draftLocation: location, auditFile: audit.file, clearOutcome: outcome }; }
  }
}

/** Normal acquire and reclaim-with-successor use the same guarded clear as the explicit command. */
export function recoverReviewDrafts({ stateDir, repoRoot, exec, grant, checkReviewGrant, observeHolder }) {
  let records;
  try { records = listDraftRequests(stateDir).filter((record) => record.holder.token < grant.token); }
  catch { return { ok: false, code: "DRAFT_STATE_UNAVAILABLE" }; }
  const receipts = [];
  for (const record of records) {
    const { pageId, url, draftHash, workspace, browserHost, profileId, profileLabel } = record;
    const recoveryLocation = { pageId, url, workspace, browserHost, profileId, profileLabel, holderToken: record.holder.token };
    const receipt = reviewClearDraft({ stateDir, repoRoot, exec, pageId, expectedUrl: url, draftHash, workspace,
      checkReviewGrant, observeHolder, recoveryLocation });
    receipts.push(receipt);
    if (!receipt.ok) return { ok: false, code: receipt.code, receipts };
  }
  return { ok: true, receipts };
}

/** Fill once, persist intent before Send, then prove the submitted message rather than just its URL. */
export function reviewSend({ repoRoot, exec = defaultExec, pageId, message, stateDir, workspace, sleep = defaultSleep, confirmAttempts = 6, confirmIntervalMs = 3000, priorMessage, checkReviewGrant = null, observeHolder = (holder) => observeResourceHolder(holder, { repoRoot }) }) {
  if (!normDraft(message ?? "")) return refuse("MESSAGE_REQUIRED", "A nonempty review message is required.");
  const scope = browserScope(exec, repoRoot, workspace);
  if (scope.error) return scope.error;
  repoRoot = scope.cwd;
  exec = fencedBrowserExec(exec, checkReviewGrant);
  stateDir ??= defaultStateDir(scope.main);
  const paths = sendStatePaths(stateDir, pageId);
  let release;
  let recordedIntent;
  let clickOutcome;
  try {
    release = acquireSendLock(paths);
    if (!release) return { ...refuse("SEND_LOCKED", "Another send or a crashed sender owns this page. Use read-only review-reconcile; locks never expire automatically."), lockFile: paths.lock };
    const previous = readSendIntent(paths);
    if (previous?.history?.includes(messageHash(normDraft(message)))) return refuse("SEND_ALREADY_SUBMITTED", "This message hash was already submitted on this page; no resend is authorized.");
    if (previous?.messageHash === messageHash(normDraft(message))) {
      const reconciled = reconcileIntent(exec, repoRoot, pageId, message, previous);
      // Resolve the placeholder to the conversation id ChatGPT assigned, so the wildcard is not reused later.
      // The confirmation records the version-2 rendered-text hash too; the recorded request hash is not changed.
      if (reconciled.ok) writeSendIntent(paths, { ...previous, state: "sent", sentUrl: reconciled.url, looseHashV2: looseMessageHash(message), ...(reconciled.lastId ? { sentLastId: reconciled.lastId } : {}) });
      return reconciled;
    }
    if (previous && previous.state !== "sent") return refuse("SEND_PENDING", "Reconcile the prior ambiguous request before sending a different message. No replay is authorized.");
    const focused = focus(exec, repoRoot, pageId);
    if (!focused.ok) return focused;
    let baselineRead = messageEntries(exec, repoRoot, pageId, focused.url);
    if (!baselineRead.ok) return baselineRead;
    // A conversation scrolled up renders none of its turns; scrolling changes no content and lets the baseline be read.
    if (baselineRead.entries.length === 0 && scrollToBottom(exec, repoRoot, pageId, focused.url)) {
      baselineRead = messageEntries(exec, repoRoot, pageId, focused.url);
      if (!baselineRead.ok) return baselineRead;
    }
    if (baselineRead.entries.length === 0 && conversationId(focused.url)) {
      return refuse("SEND_BASELINE_UNRENDERED", "The conversation's earlier turns are not rendered, so the new submission could not be distinguished from them; nothing was sent. Scroll the review tab to the newest turn in the hosting browser and retry.");
    }
    const baseline = { ok: true, messages: baselineRead.entries.map((e) => e.text) };
    const baselineLastId = baselineRead.entries.at(-1)?.id ?? null;
    // A sequential dispute must start from the last confirmed request, not an unrelated navigation.
    if (previous && typeof previous.sentLastId !== "string") {
      return refuse("SEND_UNATTRIBUTED", "The previous confirmed send on this page recorded no prompt identity, so a follow-up here cannot be attributed; start a new review chat.");
    }
    if (previous && baselineRead.entries.at(-1)?.id !== previous.sentLastId) {
      return refuse("SEND_BASELINE_CHANGED", "The conversation's newest prompt is not the one this page recorded; inspect it before continuing.");
    }
    if (previous && (previous.pageId !== pageId || !sameConversation(previous.sentUrl, focused.url, previous.outsideProject === true) ||
        !isNewSubmission(baselineRead.entries, previous.messageHash, priorLooseHashes(previous, priorMessage), previous.beforeLastId, previous.beforeCount))) {
      const lastText = baselineRead.entries.at(-1)?.text ?? "";
      if (previous && previous.looseHash === undefined && previous.looseHashV2 === undefined && previous.pageId === pageId && focused.url === previous.sentUrl &&
          messageHash(normDraft(lastText)) !== previous.messageHash && priorLooseHashes(previous, priorMessage).length === 0) {
        return refuse("SEND_PRIOR_INTENT_LEGACY", "The previous request's stored intent predates whitespace-insensitive evidence, so its delivered message cannot be matched exactly (ChatGPT re-renders whitespace). Pass --prior-message-file with the exact earlier request file to prove the baseline, or start a fresh chat. Nothing was sent.");
      }
      return refuse("SEND_BASELINE_CHANGED", "The conversation changed since the last confirmed send; inspect it before continuing.");
    }
    let before = snapshot(exec, repoRoot, pageId);
    if (!before.ok) return before;
    let composer = findRef(before.refs, "textbox", composerNames());
    if (!composer && scrollToBottom(exec, repoRoot, pageId, focused.url)) {
      before = snapshot(exec, repoRoot, pageId);
      if (!before.ok) return before;
      composer = findRef(before.refs, "textbox", composerNames());
    }
    if (!composer) return refuse("COMPOSER_MISSING", before.origin);
    // A first request is only attributable when it starts a new chat: from inside an existing conversation it could be
    // indistinguishable from a follow-up to something else.
    if (!previous) {
      const landing = focused.outsideProject ? OUTSIDE_LANDING_URL : reviewProjectUrl();
      if (focused.url !== landing) {
        return refuse("SEND_NOT_FROM_LANDING", `The first request for this page must start from ${landing}; nothing was typed or sent.`);
      }
      if (baselineRead.entries.length !== 0) {
        return refuse("SEND_BASELINE_NOT_EMPTY", "The new chat already shows submitted prompts, so a first request cannot be attributed to it; nothing was typed or sent.");
      }
    }
    // A chat-list load error ("Could not load project chats") does not prevent submitting from a new chat: verified
    // live, a project landing page with that error created a new conversation normally. It is reported, not fatal;
    // the hard gate is whether Send is enabled once the draft is in place.
    const page = pageState(exec, repoRoot, pageId, focused.url);
    const existingDraft = evaluate(exec, repoRoot, pageId, DRAFT_JS, focused.url);
    if (!existingDraft.ok) return existingDraft;
    const draftLocation = browserLocation(pageId, focused, repoRoot);
    if (normDraft(existingDraft.text) && normDraft(existingDraft.text) !== normDraft(message)) {
      const identity = draftIdentity(existingDraft.text);
      const grant = checkReviewGrant?.();
      let ownership;
      try { ownership = draftOwner(stateDir, draftLocation, identity.draftHash, observeHolder, grant?.grant); }
      catch { ownership = { status: "unproven", reason: "draft-state-unavailable" }; }
      return { ...refuse("DRAFT_NOT_EMPTY", "An unrelated draft is present; preserve it instead of overwriting it."),
        ...identity, draftLocation, draftOwnership: ownership };
    }
    const grant = checkReviewGrant?.();
    // Do not attribute pre-existing text (even an identical draft) to this holder.
    // Read the strict composer too: ProseMirror may represent empty text with a BR.
    const beforeFill = grant?.ok && grant.grant?.dispatchId && !normDraft(existingDraft.text)
      ? evaluate(exec, repoRoot, pageId, EXACT_DRAFT_JS, focused.url) : null;
    const canRecordDraft = beforeFill?.ok && beforeFill.text === JSON.stringify("");
    forgetPageDraftRequests(stateDir, pageId);
    const filled = orca(exec, repoRoot, ["fill", "--page", pageId, "--expect-url", focused.url, "--element", composer, "--value", message]);
    if (filled.error) return browserFailure("FILL_FAILED", filled);
    const draft = evaluate(exec, repoRoot, pageId, DRAFT_JS, focused.url);
    if (!draft.ok) return draft;
    if (normDraft(draft.text) !== normDraft(message)) return refuse("DRAFT_MISMATCH", "Composer text differs from the message");
    // A request that was filled into an empty composer under an exact grant is eligible
    // for native dead-holder proof later; renderer-normalized matches never qualify.
    const recordFencedDraft = () => {
      if (!canRecordDraft) return;
      const exact = evaluate(exec, repoRoot, pageId, EXACT_DRAFT_JS, focused.url);
      if (exact.ok && exact.text === JSON.stringify(message)) {
        const holder = assertReviewGrant(checkReviewGrant);
        recordDraftRequest(stateDir, { ...draftLocation, draftHash: messageHash(message), holder });
      }
    };
    recordFencedDraft();
    // No Send button (or a disabled one) after a fill that left the text in place means the app did not register it.
    const typedState = pageState(exec, repoRoot, pageId, focused.url);
    if (!typedState?.unreadable && !typedState?.composerHasLink && (typedState?.sendPresent !== true || typedState?.sendDisabled !== false)) {
      // A typed fill clears the composer first, so a failed one leaves neither the request nor a usable Send.
      if (!typedFill(exec, repoRoot, pageId, focused.url, message)) {
        return refuse("TYPED_FILL_FAILED", "The request could not be typed into the composer and the previous contents were cleared; nothing was sent. Reconcile or retry with the same page and message file.");
      }
      recordFencedDraft();
    }
    // The exact draft is revalidated after every fallback, immediately before the click.
    const finalDraft = evaluate(exec, repoRoot, pageId, DRAFT_JS, focused.url);
    if (!finalDraft.ok) return finalDraft;
    if (normDraft(finalDraft.text) !== normDraft(message)) return refuse("DRAFT_MISMATCH", "Composer text differs from the message immediately before Send; nothing was sent.");
    let after = snapshot(exec, repoRoot, pageId);
    if (!after.ok) return after;
    let send = findRef(after.refs, "button", ["Send", "Send prompt"]);
    if (!send && scrollToBottom(exec, repoRoot, pageId, focused.url)) {
      after = snapshot(exec, repoRoot, pageId);
      if (!after.ok) return after;
      send = findRef(after.refs, "button", ["Send", "Send prompt"]);
    }
    if (!send) return refuse("SEND_MISSING", after.origin);
    // The draft is filled, so Send should now be enabled. It is only trusted with the draft in place, before the
    // intent is persisted or anything is clicked. Nothing is clicked on an unreadable or disabled Send: typing the
    // request by hand in the hosting browser is the operator's own action, not something this adapter can pin.
    const ready = pageState(exec, repoRoot, pageId, focused.url);
    if (ready?.unreadable) {
      return { ...refuse("SEND_STATE_UNREADABLE", "The page's Send state could not be read, so nothing was clicked; the request is in the composer. Retry, or reconcile with the same page and message file; do not resend."), pageState: ready };
    }
    if (ready.sendDisabled === true && ready.composerHasLink) {
      return { ...refuse("SEND_DISABLED_LINK", "Send is disabled while the request contains a link. This ChatGPT build checks project permissions for a link before sending, and that check fails (the page shows \"Couldn't check project permissions\"), so nothing was clicked. Name the pull request by repository and number instead of pasting its URL, or retry once ChatGPT can check permissions."), pageState: ready };
    }
    // Readiness is proven, never assumed: a Send that is missing, disabled or unreadable is not permission to click.
    if (ready.sendPresent !== true || ready.sendDisabled !== false) {
      return { ...refuse("SEND_DISABLED", `Send is not usable (present: ${ready.sendPresent === true}, disabled: ${ready.sendDisabled === true}) with the request in place${ready.loadErrors?.length ? `, also reporting ${ready.loadErrors.join(", ")}` : ""}; nothing was clicked, so nothing was sent. Check ChatGPT's own banner and the account, then retry.`), pageState: ready };
    }
    if (ready?.sendDisabled === true && ready.composerHasLink) {
      return { ...refuse("SEND_DISABLED_LINK", "Send is disabled while the request contains a link. This ChatGPT build checks project permissions for a link before sending, and that check fails (the page shows \"Couldn't check project permissions\"), so nothing was clicked. Name the pull request by repository and number instead of pasting its URL, or retry once ChatGPT can check permissions."), pageState: ready };
    }
    if (ready?.sendDisabled === true) {
      return { ...refuse("SEND_DISABLED", `Send is still disabled with the request in place${ready.loadErrors?.length ? ` (also reporting ${ready.loadErrors.join(", ")})` : ""}; nothing was clicked, so nothing was sent. Check ChatGPT's own banner and the account, then retry.`), pageState: ready };
    }
    const currentEntries = messageEntries(exec, repoRoot, pageId, focused.url);
    if (!currentEntries.ok) return currentEntries;
    if (JSON.stringify(currentEntries.entries) !== JSON.stringify(baselineRead.entries)) return refuse("SEND_BASELINE_CHANGED", "User messages changed while preparing the draft; nothing was sent.");
    const intent = { version: 1, pageId, url: focused.url, outsideProject: focused.outsideProject === true, beforeCount: baseline.messages.length, ...(baselineLastId ? { beforeLastId: baselineLastId } : {}),
      messageHash: messageHash(normDraft(message)), looseHash: legacyLooseMessageHash(message), looseHashV2: looseMessageHash(message), history: previous ? [...(previous.history ?? []), previous.messageHash] : [],
      state: "attempted", createdAt: new Date().toISOString() };
    // Do not create a pending intent for an already-lost grant. The fenced executor checks again
    // after the write, immediately before the click. Never erase a pending intent on refusal.
    assertReviewGrant(checkReviewGrant);
    // Once Send is about to be attempted, recovery belongs only to reconciliation.
    forgetPageDraftRequests(stateDir, pageId);
    writeSendIntent(paths, intent);
    recordedIntent = intent;
    const clicked = orca(exec, repoRoot, ["click", "--page", pageId, "--expect-url", focused.url, "--element", send]);
    // The outcome is recorded immediately after the click and before any reconciliation: a crash between the click and
    // the record must not leave an intent that later reconciliation could attribute. A failed write stops here.
    const attempted = { ...intent, click: clicked.error ? "error" : "ok", ...(clicked.error ? { clickError: clicked.code ?? "CLICK_FAILED" } : {}) };
    try {
      writeSendIntent(paths, attempted);
      clickOutcome = attempted;
    } catch (error) {
      return refuse("SEND_STATE_UNAVAILABLE", `The Send click outcome could not be recorded (${String(error.message ?? error).slice(0, 120)}); the request may have been sent. Reconcile with the same page and message file; do not resend.`);
    }
    if (clicked.error) return unresolvedClick(exec, repoRoot, pageId, message, attempted, focused.url, clicked, sleep, confirmAttempts, confirmIntervalMs, paths);
    // The page navigates to the new conversation after Send (through a transient URL), and a newer ChatGPT layout
    // renders the prompt only later. Re-reading is read-only and never clicks again; unresolved stays unresolved.
    let sent = reconcileIntent(exec, repoRoot, pageId, message, attempted);
    const settleBy = Date.now() + confirmAttempts * confirmIntervalMs;
    for (let i = 1; i < confirmAttempts && !sent.ok && ["SEND_UNCONFIRMED", "WRONG_PROJECT"].includes(sent.code) && Date.now() < settleBy; i += 1) {
      sleep(confirmIntervalMs);
      sent = reconcileIntent(exec, repoRoot, pageId, message, attempted);
    }
    if (!sent.ok && sent.code === "WRONG_PROJECT") {
      return { ...refuse("SEND_UNCONFIRMED", "Send was clicked but the page never settled in a project conversation; it may have been delivered. Inspect the exact page, then reconcile; do not resend."), causeCode: "WRONG_PROJECT", observedUrl: sent.detail };
    }
    if (!sent.ok) return sent;
    writeSendIntent(paths, { ...attempted, state: "sent", sentUrl: sent.url, ...(sent.lastId ? { sentLastId: sent.lastId } : {}) });
    return { ...sent, reconciled: false, outsideProject: attempted.outsideProject === true };
  } catch (error) {
    if (error instanceof ReviewGrantLost) {
      return {
        ...grantRefusal(error, recordedIntent
          ? "The review-browser grant was lost after recording Send intent. Preserve the page and reconcile with the same page and message file under live custody; do not resend."
          : "The review-browser grant was lost; no new Send click was attempted. Preserve the page and any prior evidence."),
        pageId,
        ...(recordedIntent ? { url: recordedIntent.url, messageHash: recordedIntent.messageHash, submission: clickOutcome ? "unconfirmed" : "not-attempted" } : {}),
        ...(clickOutcome ? { click: clickOutcome.click, ...(clickOutcome.clickError ? { clickError: clickOutcome.clickError } : {}) } : {}),
      };
    }
    return refuse("SEND_STATE_UNAVAILABLE", `Send state could not be safely read or written; preserve the page and reconcile before any retry. ${String(error.message).slice(0, 200)}`);
  } finally {
    if (release) {
      try { release(); } catch { return refuse("SEND_LOCK_RELEASE_FAILED", "Send lock could not be released. Preserve state and reconcile; do not remove it on timeout alone."); }
    }
  }
}

/**
 * A click that reported an error may still have delivered the message. Re-read (never click again) for a bounded
 * time; only an unconfirmed result is returned, with the evidence that made it ambiguous.
 */
function unresolvedClick(exec, cwd, pageId, message, intent, url, clicked, sleep, confirmAttempts, confirmIntervalMs, paths) {
  let sent = reconcileIntent(exec, cwd, pageId, message, intent);
  for (let i = 1; i < confirmAttempts && !sent.ok && ["SEND_UNCONFIRMED", "WRONG_PROJECT"].includes(sent.code); i += 1) {
    sleep(confirmIntervalMs);
    sent = reconcileIntent(exec, cwd, pageId, message, intent);
  }
  // A failed click gives no proof that this attempt created the conversation. For a first request, a navigated
  // page showing the same text may be an older conversation in the project, so it is never confirmed here.
  if (intent.beforeCount === 0 && sent.ok) {
    // Record the failed click so a later, unrelated reconciliation cannot attribute an older conversation to it.
    try { writeSendIntent(paths, { ...intent, click: "error", clickError: clicked.code ?? "CLICK_FAILED" }); } catch { /* reported below */ }
    return { ...refuse("SEND_UNCONFIRMED", "Send was clicked but the browser reported an error, and a first request cannot be attributed to a conversation without a successful click. Inspect the page: if the request appears in a new conversation, record it manually; do not resend."), causeCode: clicked.code ?? "CLICK_FAILED", pageId, observedUrl: sent.url };
  }
  if (sent.ok) {
    // The click outcome stays what it was: a confirmed delivery after an errored click is still an errored click.
    writeSendIntent(paths, { ...intent, state: "sent", sentUrl: sent.url, ...(sent.lastId ? { sentLastId: sent.lastId } : {}), ...(isPlaceholderConversation(sent.url) ? { placeholderSentUrl: true } : {}) });
    return { ...sent, reconciled: true, clickError: clicked.code ?? "CLICK_FAILED" };
  }
  // Persist the click outcome whatever happened next: if the page never reconciled, this still records that the send
  // was ambiguous, so no later reconciliation can attribute an existing conversation to it. It is written before the
  // evidence below, because a disconnected host or an unrendered prompt must not lose the record.
  try { writeSendIntent(paths, { ...intent, click: "error", clickError: clicked.code ?? "CLICK_FAILED" }); } catch { /* the state error is reported below */ }
  const draft = evaluate(exec, cwd, pageId, DRAFT_JS, url);
  const state = pageState(exec, cwd, pageId, url);
  const evidence = {
    clickError: clicked.code ?? "CLICK_FAILED",
    draftMatchesRequest: draft.ok ? normDraft(draft.text) === normDraft(message) : null,
    ...(state ? { sendDisabled: state.sendDisabled, loadErrors: state.loadErrors } : {}),
  };
  return {
    ...refuse("SEND_UNCONFIRMED", `Send was clicked but the browser reported ${evidence.clickError}, and the submission could not be confirmed.${evidence.draftMatchesRequest ? " The composer still holds this exact request, which suggests it was not submitted, but that is not proof." : ""} Restore the browser if needed and run review-reconcile with the same page/message file; do not resend.`),
    causeCode: clicked.code ?? "CLICK_FAILED",
    pageId,
    evidence,
  };
}

/** Read-only browser identity. On a desktop-bridged host identity and profiles are the desktop's settings. */
function browserIdentity(exec, cwd) {
  const r = orca(exec, cwd, ["browser", "identity", "get"]);
  if (r.error) {
    return r.code === "desktop_browser_bridge_not_forwarded"
      ? { controlledBy: "desktop", hint: "Browser identity and profiles are desktop settings (Settings › Browser on the desktop); they cannot be changed from this host." }
      : { unavailable: true, detail: String(r.error).slice(0, 200) };
  }
  return { controlledBy: "host", identity: r.value };
}

/** Read-only route diagnostics. A local headless warning is not a verdict on a bridged page. */
export function reviewDiagnostics({ repoRoot, exec = defaultExec, pageId, workspace }) {
  const scope = browserScope(exec, repoRoot, workspace);
  if (scope.error) return scope.error;
  repoRoot = scope.cwd;
  const status = orca(exec, repoRoot, ["status"]);
  const tabs = listTabs(exec, repoRoot);
  const runtime = status.value?.runtime;
  const report = {
    ok: true, cli: process.env.ORCA_CLI_COMMAND || "orca", executionPlatform: process.platform,
    target: status.value?.target ?? null,
    runtime: runtime ? { runtimeId: runtime.runtimeId, appVersion: runtime.appVersion, reachable: runtime.reachable, degradations: runtime.degradations ?? [] } : null,
    statusError: status.error ?? null, tabListError: tabs.error ?? null, tabListScope: tabs.scope ?? "all",
    tabs: (tabs.value?.tabs ?? []).map((t) => ({ pageId: t.browserPageId, worktreeId: t.worktreeId, url: t.url, profileId: t.profileId, profileLabel: t.profileLabel, loaded: t.loaded, browserHost: t.browserHost ?? null })),
    capabilities: browserCapabilityReport(status.value),
    browserIdentity: browserIdentity(exec, repoRoot),
    note: "Tab ownership is not physical browser placement. Browser metadata is self-reported, not device identity. Local backend warnings do not prove a pinned page is unavailable; this is not login/composer readiness or review approval.",
  };
  if (pageId) {
    const found = activeTab(exec, repoRoot, pageId);
    if (!found.ok) return { ...report, ok: false, page: found };
    const probe = evaluate(exec, repoRoot, pageId, "JSON.stringify({userAgent:navigator.userAgent,platform:navigator.platform,url:location.href})", found.tab.url);
    let browser = null;
    if (probe.ok) {
      try { const p = JSON.parse(probe.text); browser = { userAgent: p.userAgent, platform: p.platform, url: p.url }; } catch { /* Unknown metadata, never infer physical host. */ }
    }
    return { ...report, ok: probe.ok, page: { pageId, reachable: probe.ok, browser, ...(probe.ok ? {} : { failure: probe }) } };
  }
  return { ...report, ok: !tabs.error };
}

/** One read of the latest reply. `complete` is true only when the disclaimer ends the text. */
export function reviewRead({ repoRoot, exec = defaultExec, pageId, workspace, stateDir }) {
  const scope = browserScope(exec, repoRoot, workspace);
  if (scope.error) return scope.error;
  repoRoot = scope.cwd;
  const found = activeTab(exec, repoRoot, pageId);
  if (!found.ok) return found;
  const inProject = isReviewProjectUrl(found.tab.url);
  if (!inProject && !(outsideProjectAllowed() && isOutsideChatUrl(found.tab.url))) return refuse("WRONG_PROJECT", found.tab.url);
  // The reply must come from the conversation this page recorded a confirmed send in: another permitted conversation
  // would answer with a different verdict. Without that record there is nothing to bind the reply to.
  let intent = null;
  try { intent = readSendIntent(sendStatePaths(stateDir ?? defaultStateDir(scope.main), pageId)); } catch { return refuse("SEND_STATE_UNREADABLE", "The recorded send state could not be read, so this reply cannot be attributed; do not act on it."); }
  if (!intent || intent.state !== "sent" || typeof intent.sentUrl !== "string") {
    return refuse("READ_NOT_BOUND", "No confirmed send is recorded for this page, so the conversation cannot be identified; record the chat with the review-record guard before reading a verdict.");
  }
  if (!isReviewProjectUrl(intent.sentUrl, { conversation: true }) && !isOutsideChatUrl(intent.sentUrl, { conversation: true })) {
    return refuse("READ_NOT_BOUND", "The recorded conversation is not a review conversation; refusing to read a verdict from this page.");
  }
  if (!sameConversation(intent.sentUrl, found.tab.url, intent.outsideProject === true)) {
    return refuse("READ_WRONG_CONVERSATION", `This page is at ${found.tab.url}, not the recorded review conversation; a reply here is not that review.`);
  }
  // The conversation must still carry the exact request this page recorded as submitted; otherwise the reply belongs to
  // something else and its verdict cannot be attributed.
  const entries = messageEntries(exec, repoRoot, pageId, found.tab.url);
  if (!entries.ok) return entries;
  const last = entries.entries.at(-1);
  if (!last || !sameMessage(last.text, intent.messageHash, [intent.looseHash, intent.looseHashV2].filter((h) => typeof h === "string"))) {
    return refuse("READ_NOT_THE_RECORDED_REQUEST", "The last submitted prompt in this conversation is not the request this page recorded, so its reply cannot be attributed to that request; record the chat that was actually sent.");
  }
  if (intent.beforeLastId && last.id && last.id === intent.beforeLastId) {
    return refuse("READ_NOT_THE_RECORDED_REQUEST", "The conversation does not show a prompt submitted after the recorded baseline; its reply cannot be attributed to this request.");
  }
  if (typeof intent.sentLastId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(intent.sentLastId)) {
    return refuse("READ_NOT_BOUND", "This page has no confirmed prompt identity recorded, so a reply cannot be attributed to its request.");
  }
  {
    const newest = messageEntries(exec, repoRoot, pageId, found.tab.url);
    if (!newest.ok) return newest;
    if (newest.entries.at(-1)?.id !== intent.sentLastId) {
      return refuse("READ_NOT_THE_RECORDED_REQUEST", "The conversation's newest prompt is not the one this page recorded, so its reply cannot be attributed to that request.");
    }
  }
  const reply = evaluate(exec, repoRoot, pageId, REPLY_JS_FOR(intent.sentLastId), found.tab.url);
  if (!reply.ok) return reply;
  let parsed;
  try { parsed = JSON.parse(reply.text); } catch { return refuse("EVAL_FAILED", "Unreadable page text"); }
  if (parsed.missing) {
    return refuse("READ_NOT_THE_RECORDED_REQUEST", "The conversation does not render the prompt this page recorded, so its reply cannot be attributed to that request.");
  }
  if (parsed.blocked) {
    return refuse("BROWSER_CHALLENGE", "ChatGPT shows a Cloudflare/human check; complete it in the hosting browser, then reconcile the existing request. Do not resend blindly.");
  }
  // ChatGPT appends UI text ("Latest response", "Thinking effort") after the disclaimer, so the
  // reply is complete once the disclaimer appears, and the text stops at it.
  const body = parsed.reply.trim();
  const end = body.indexOf(DISCLAIMER);
  const complete = end >= 0;
  return { ok: true, pageId, ...(inProject ? {} : { outsideProject: true }), complete, text: complete ? body.slice(0, end + DISCLAIMER.length) : body };
}

/** Poll until two consecutive complete reads match, or the timeout passes. */
export function reviewWait({ repoRoot, exec = defaultExec, pageId, timeoutMs = 600_000, intervalMs = 10_000, sleep = defaultSleep, now = Date.now, workspace, stateDir }) {
  const deadline = now() + timeoutMs;
  let previous = null;
  for (;;) {
    const read = reviewRead({ repoRoot, exec, pageId, workspace, ...(stateDir ? { stateDir } : {}) });
    if (!read.ok) return read;
    if (read.complete && read.text === previous) return read;
    previous = read.complete ? read.text : null;
    if (now() + intervalMs > deadline) return refuse("REPLY_TIMEOUT", "No complete reply before the timeout");
    sleep(intervalMs);
  }
}

const refByName = (refs, role, name) => refs.find((r) => r.role === role && r.name === name)?.ref;

export function refInside(snapshotText, container, role, names) {
  const lines = snapshotText.split("\n");
  const start = lines.findIndex((line) => container.test(line.trim()));
  if (start < 0) return undefined;
  const containerIndent = lines[start].search(/\S/);
  const choices = Array.isArray(names) ? names : [names];
  for (const line of lines.slice(start + 1)) {
    const indent = line.search(/\S/);
    if (indent >= 0 && indent <= containerIndent) break;
    const match = /^\s*- ([\w]+) "([^"]+)".*\[[^\]]*\bref=(e\d+)[^\]]*\]/.exec(line);
    if (match?.[1] === role && choices.includes(match[2])) return match[3];
  }
  return undefined;
}

export const GONE_CHAT_TEXT = /unable to load conversation|could not load this chatgpt conversation|conversation not found|chat (?:does not|doesn't) exist/i;

function closeTab(exec, cwd, pageId) {
  return !orca(exec, cwd, ["tab", "close", "--page", pageId]).error;
}

function verifyConversationGone(exec, cwd, url, deletedConversationId, deletion) {
  const created = orca(exec, cwd, ["tab", "create", "--url", url]);
  if (created.error) return refuse("DELETE_VERIFY_OPEN_FAILED", created.error);
  const verifyPageId = created.value.browserPageId;
  deletion.verificationPageId = verifyPageId;
  let confirmed = false;
  let detail = url;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const found = activeTab(exec, cwd, verifyPageId);
    if (!found.ok) {
      detail = found.code;
      break;
    }
    detail = found.tab.url;
    if (conversationId(found.tab.url) !== deletedConversationId) {
      confirmed = true;
      break;
    }
    const pageText = evaluate(exec, cwd, verifyPageId, "document.querySelector('main')?.innerText || document.body?.innerText || ''");
    if (pageText.ok && GONE_CHAT_TEXT.test(pageText.text)) {
      confirmed = true;
      break;
    }
    if (attempt < 9) defaultSleep(1_000);
  }
  deletion.confirmed = confirmed;
  const verificationTabClosed = closeTab(exec, cwd, verifyPageId);
  deletion.verificationTabClosed = verificationTabClosed;
  return confirmed
    ? { ok: true, verificationTabClosed }
    : refuse("DELETE_NOT_CONFIRMED", `Re-opening ${url} still showed conversation ${deletedConversationId} (${detail})`);
}

/**
 * Delete the chat open in `pageId`. It must be a conversation inside the expected project, and its
 * first user message must equal `firstMessage` (the text this flow sent) before anything is
 * clicked; otherwise it refuses with NOT_A_FLOW_CHAT. `projectId` is an explicit cleanup
 * override; ordinary review commands remain limited to the configured project.
 */
export function reviewDelete({
  repoRoot,
  exec = defaultExec,
  pageId,
  firstMessage,
  projectId = reviewProjectId(),
  workspace,
  checkReviewGrant = null,
}) {
  if (!normMessage(firstMessage)) {
    return refuse("FIRST_MESSAGE_REQUIRED", "Pass the exact first message this flow sent to the chat");
  }
  const scope = browserScope(exec, repoRoot, workspace);
  if (scope.error) return scope.error;
  const deletion = {};
  try {
    return reviewDeleteInScope(fencedBrowserExec(exec, checkReviewGrant), scope.cwd, pageId, projectId, firstMessage, deletion, checkReviewGrant);
  } catch (error) {
    if (!(error instanceof ReviewGrantLost)) throw error;
    return {
      ...grantRefusal(error, deletion.click
        ? "The review-browser grant was lost after the Delete confirmation click. Inspect the recorded conversation under live custody before any retry or tab cleanup."
        : "The review-browser grant was lost before the Delete confirmation click. No deletion was attempted."),
      ...(deletion.click ? { deletion } : {}),
    };
  }
}

function reviewDeleteInScope(exec, repoRoot, pageId, projectId, firstMessage, deletion, checkReviewGrant) {
  const focused = focus(exec, repoRoot, pageId, projectId);
  if (!focused.ok) return focused;
  if (!focused.outsideProject && !isReviewProjectUrl(focused.url, { conversation: true, projectId })) {
    return refuse("NOT_A_PROJECT_CHAT", focused.url);
  }
  if (focused.outsideProject) {
    return refuse("NOT_A_PROJECT_CHAT", "review-delete only deletes chats in the configured project; delete an outside chat by hand if you must.");
  }
  const deletedConversationId = conversationId(focused.url);
  if (!deletedConversationId) return refuse("NOT_A_PROJECT_CHAT", focused.url);

  const first = evaluate(exec, repoRoot, pageId, FIRST_MESSAGE_JS, focused.url);
  if (!first.ok) return first;
  const parsed = firstMessageResult(first.text);
  // The page-text fallback cannot tell UI-added lines (such as a reasoning-duration footer) from user
  // text, so it must match exactly; a chat it cannot match is left in place, never deleted.
  const actual = normMessage(parsed?.text);
  if (!actual || actual !== normMessage(firstMessage)) {
    return refuse("NOT_A_FLOW_CHAT", "First message differs from the one this flow sent; refusing to delete");
  }

  const step = (needRole, needNames, resolve, confirmation) => {
    const page = snapshot(exec, repoRoot, pageId);
    if (!page.ok) return page;
    const names = Array.isArray(needNames) ? needNames : [needNames];
    const ref = resolve?.(page) ?? names.map((name) => refByName(page.refs, needRole, name)).find(Boolean);
    if (!ref) return refuse("DELETE_STEP_MISSING", names.join(" / "));
    const f = focus(exec, repoRoot, pageId, projectId);
    if (!f.ok) return f;
    // Every destructive click stays bound to the conversation whose first message was verified.
    if (conversationId(f.url) !== deletedConversationId) return refuse("CONVERSATION_CHANGED", f.url);
    if (f.url !== focused.url) return refuse("CONVERSATION_CHANGED", f.url);
    const clicked = orca(exec, repoRoot, ["click", "--page", pageId, "--expect-url", focused.url, "--element", ref]);
    if (confirmation) {
      // Keep the target and click outcome before checking custody, even if the click returned an error.
      Object.assign(deletion, { pageId, url: focused.url, conversationId: deletedConversationId, confirmed: false,
        click: clicked.error ? "error" : "ok", ...(clicked.error ? { clickError: clicked.code ?? "CLICK_FAILED" } : {}) });
      assertReviewGrant(checkReviewGrant);
    }
    return clicked.error ? browserFailure("CLICK_FAILED", clicked) : { ok: true };
  };
  for (const [role, name, resolve, confirmation] of [
    [
      "button",
      ["More", "Chat actions"],
      (page) => refInside(page.text, /^- sectionheader$/, "button", ["More", "Chat actions"]),
    ],
    ["menuitem", "Delete"],
    [
      "button",
      "Delete chat",
      (page) => refInside(page.text, /^- dialog "Delete chat\?"$/, "button", "Delete chat"),
      true,
    ],
  ]) {
    const done = step(role, name, resolve, confirmation);
    if (!done.ok) return done;
  }

  const verified = verifyConversationGone(exec, repoRoot, focused.url, deletedConversationId, deletion);
  const tabClosed = closeTab(exec, repoRoot, pageId);
  if (!verified.ok) return { ...verified, tabClosed };
  return {
    ok: true,
    deletedConversationId,
    url: focused.url,
    tabClosed,
    verificationTabClosed: verified.verificationTabClosed,
  };
}
