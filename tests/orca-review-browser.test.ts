import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JSDOM } from "jsdom";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, parseArgs } from "../src/orca/cli.mjs";
import { normalizeConfig } from "../src/config.mjs";
import { useFixtureConfig } from "./fixtures/config.mjs";
import { messageHash, sendStatePaths, writeSendIntent } from "../src/orca/review-send-state.mjs";
import {
  composerDraftText,
  PAGE_STATE_JS,
  reviewProjectUrl,
  isReviewProjectUrl,
  reviewDelete,
  reviewCheck,
  reviewOpen,
  reviewRead,
  reviewReconcile,
  reviewSend as sendReview,
  reviewWait,
} from "../src/orca/review-browser.mjs";


// A read is bound to a recorded send: seed one for the conversation the fake reports.
const readDirs: string[] = [];
afterEach(() => { while (readDirs.length) rmSync(readDirs.pop()!, { recursive: true, force: true }); });
const boundRead = (f: ReturnType<typeof fakeOrca>, over: Record<string, unknown> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "read-state-"));
  readDirs.push(dir);
  const url = String(over.expectUrl ?? f.state.url);
  // The read requires the recorded request to be the last submitted prompt in that conversation.
  const submitted = f.state.messages?.at(-1) ?? "review request";
  if (!f.state.messages?.length) f.state.messages = [submitted];
  const digest = messageHash(submitted.replace(/\r\n?/g, "\n").replace(/\n(?:[\t ]*\n)+/g, "\n\n").trim());
  writeSendIntent(sendStatePaths(dir, (over.pageId as string) ?? PAGE), {
    version: 1, pageId: (over.pageId as string) ?? PAGE, url, sentUrl: url,
    outsideProject: !url.includes("/g/"), beforeCount: 0, messageHash: digest,
    sentLastId: f.state.messageIds?.[0] ?? `id-0-${submitted.length}`,
    history: [], state: "sent", createdAt: new Date().toISOString(),
  });
  return reviewRead({ repoRoot: ".", exec: f.exec, pageId: PAGE, ...over, stateDir: dir } as never);
};

let stateRoot: string;
let worlds: Map<unknown, string>;
beforeEach(() => { stateRoot = mkdtempSync(join(tmpdir(), "review-browser-")); worlds = new Map(); });
afterEach(() => rmSync(stateRoot, { recursive: true, force: true }));
const reviewSend = (options: Parameters<typeof sendReview>[0]) => {
  if (!worlds.has(options.exec)) worlds.set(options.exec, join(stateRoot, String(worlds.size)));
  return sendReview({ stateDir: worlds.get(options.exec), sleep: () => {}, ...options });
};

const PAGE = "page-1";
const PROJECT = "https://chatgpt.com/g/g-p-6a3f627992648191a41d0b2097584655/project";
const CHAT = PROJECT.replace(/project$/, "c/abc-123");
const CHAT_PATH = CHAT.replace(/^https?:\/\/[^/]+/, "");

type State = {
  url: string;
  active: boolean;
  draft: string;
  replies: string[];
  composer: string;
  sentUrl: string;
  blocked: boolean;
  inflateBlankLines?: boolean;
  workerScoped?: boolean;
  bridgeScoped?: boolean;
  projectLoadFailed?: boolean;
  composerHasLink?: boolean;
  unknownSendState?: boolean;
  composerOffscreen?: boolean;
  typedViaPage?: boolean;
  scopedReply?: string;
  scrolled?: boolean;
  fillNotRegistered?: boolean;
  sendDisabled?: boolean;
  disabledUntilDraft?: boolean;
  messages?: string[];
  messageIds?: string[];
  renderSubmitted?: (text: string) => string;
};

function fakeOrca(over: Partial<State> = {}) {
  const state: State = {
    url: PROJECT,
    active: true,
    draft: "",
    replies: [""],
    composer: "Ask ChatGPT",
    sentUrl: CHAT,
    blocked: false,
    ...over,
  };
  const calls: string[] = [];
  const orcaCwds = new Set<string>();
  const ok = (result: unknown) => ({
    status: 0,
    stderr: "",
    stdout: JSON.stringify({ ok: true, result }),
  });
  const exec = (c: string, args: string[], cwd = "") => {
    if (c === "git") return { status: 0, stderr: "", stdout: "/repo/.git\n" };
    orcaCwds.add(cwd);
    const a = args.filter((x) => x !== "--json");
    calls.push(a.join(" "));
    const [cmd, sub] = a;
    if (cmd === "tab" && sub === "create") return ok({ browserPageId: PAGE });
    if (cmd === "eval" && a[a.indexOf("--expression") + 1]?.includes("sendDisabled")) {
      const base = state.sendDisabled ?? (state.disabledUntilDraft ? !state.draft : false);
      const present = !((state.composerOffscreen === true && state.scrolled !== true) || (state.fillNotRegistered === true && state.typedViaPage !== true));
      if (state.unknownSendState === true) return ok({ result: JSON.stringify({ loadErrors: [] }) });
      return ok({ result: JSON.stringify({ sendPresent: present, sendDisabled: Boolean(base), composerHasLink: state.composerHasLink === true, loadErrors: state.projectLoadFailed ? ["project-load-failed"] : [] }) });
    }
    if (cmd === "tab" && sub === "switch") return ok({ switched: 1 });
    if (cmd === "tab" && sub === "close") return ok({ closed: 1 });
    if (["fill", "click", "snapshot", "eval"].includes(cmd)) {
      expect(a[a.indexOf("--page") + 1]).toBe(PAGE);
      expect(a).toContain("--page");
    }
    if (cmd === "tab" && sub === "list" && state.bridgeScoped && a[a.indexOf("--worktree") + 1] === "all")
      return {
        status: 1,
        stderr: "",
        stdout: JSON.stringify({ ok: false, error: { code: "desktop_browser_bridge_out_of_scope", message: "Run this command inside a workspace on this host" } }),
      };
    if (cmd === "tab" && sub === "list")
      return ok({
        tabs: [
          // A coordinator-owned tab is not a substitute for the pinned worker page.
          { browserPageId: "coordinator-page", url: CHAT, active: true },
          ...(!state.workerScoped || a[a.indexOf("--worktree") + 1] === "all"
            ? [{ browserPageId: PAGE, url: state.url, active: state.active }]
            : []),
        ],
      });
    if (cmd === "snapshot") {
      const offscreen = state.composerOffscreen === true && state.scrolled !== true;
      const noSendYet = state.fillNotRegistered === true && state.typedViaPage !== true;
      if (offscreen) return ok({ origin: state.url, refs: { e9: { role: "button", name: "Scroll to bottom" } } });
      return ok({
        origin: state.url,
        refs: { e1: { role: "textbox", name: state.composer }, ...(noSendYet ? {} : { e2: { role: "button", name: "Send" } }) },
      });
    }
    if (cmd === "fill") {
      state.draft = a[a.indexOf("--value") + 1];
      return ok({ filled: "e1" });
    }
    if (cmd === "click") {
      state.messages = [...(state.messages ?? []), state.draft];
      state.draft = "";
      state.url = state.sentUrl;
      return ok({ clicked: "e2" });
    }
    if (cmd === "eval") {
      const expr = a[a.indexOf("--expression") + 1];
      if (expr.includes("scrollTo")) { state.scrolled = true; return ok({ result: "ok" }); }
      if (expr.includes("insertText")) {
        const m = /execCommand\('insertText', false, (".*")\)/.exec(expr);
        state.draft = m ? JSON.parse(m[1]) : state.draft;
        state.typedViaPage = true;
        return ok({ result: JSON.stringify({ ok: true, len: state.draft.length }) });
      }
      if (expr.includes("submittedPromptEntries")) {
        const messages = state.messages ?? [];
        const ids = state.messageIds;
        const render = (text: string) => (state.renderSubmitted ? state.renderSubmitted(text) : text);
        return ok({ result: JSON.stringify(messages.map((text, i) => ({ id: ids ? ids[i] : `id-${i}-${text.length}`, text: render(text) }))) });
      }
      if (expr.includes("submittedUserMessages")) return ok({ result: JSON.stringify((state.messages ?? []).map((text) => (state.renderSubmitted ? state.renderSubmitted(text) : text))) });
      // A scoped reply expression asks for one turn by prompt id; the fake has no DOM, so it reports it missing
      // unless the test supplies the reply for that exact id.
      if (expr.includes("data-accepted-prompt-id=")) {
        if (state.scopedReply === "missing") return ok({ result: JSON.stringify({ missing: true }) });
        const reply = state.scopedReply ?? (state.replies.length > 1 ? state.replies.shift() : state.replies[0]);
        return ok({ result: JSON.stringify({ reply, blocked: state.blocked }) });
      }
      return ok({
        result: expr.includes("ChatGPT said")
          ? JSON.stringify({
              reply:
                state.replies.length > 1
                  ? state.replies.shift()
                  : state.replies[0],
              blocked: state.blocked,
            })
          : state.inflateBlankLines
            ? state.draft.replace(/\n\n/g, "\n\n\n\n\n")
            : state.draft,
      });
    }
    return { status: 1, stdout: "", stderr: "unexpected " + a.join(" ") };
  };
  return { exec, calls, state, orcaCwds };
}

describe("orca review browser", () => {
  it("accepts only chatgpt.com campsty project URLs", () => {
    expect(isReviewProjectUrl(PROJECT)).toBe(true);
    expect(isReviewProjectUrl("https://chatgpt.com/c/abc")).toBe(false);
    expect(isReviewProjectUrl("https://evil.example/g/g-p-6a3f627992648191a41d0b2097584655/c/abc")).toBe(false);
    expect(isReviewProjectUrl(PROJECT, { conversation: true })).toBe(false);
    expect(isReviewProjectUrl(CHAT, { conversation: true })).toBe(true);
  });

  it("review-open returns the page when project, login and composer are ready", () => {
    const f = fakeOrca();
    expect(reviewOpen({ repoRoot: ".", exec: f.exec })).toMatchObject({
      ok: true,
      pageId: PAGE,
    });
    expect(f.calls[0]).toContain(PROJECT);
  });

  it.each([
    ["wrong project", { url: "https://chatgpt.com/c/abc" }, "WRONG_PROJECT"],
    ["missing composer", { composer: "Something else" }, "COMPOSER_MISSING"],
  ])("review-open fails closed: %s", (_n, over, code) => {
    expect(
      reviewOpen({
        repoRoot: ".",
        exec: fakeOrca(over).exec,
        sleep: () => {},
        attempts: 2,
      }),
    ).toMatchObject({ ok: false, code });
  });

  it("opens review tabs in the configured browser profile and refuses (never silently falls back) when the desktop owns profiles", () => {
    useFixtureConfig({ review: { projectId: "g-p-6a3f627992648191a41d0b2097584655", projectName: "Campsty", profileId: "prof-1" } });
    const f = fakeOrca();
    expect(reviewOpen({ repoRoot: ".", exec: f.exec })).toMatchObject({ ok: true, pageId: PAGE });
    expect(f.calls.find((c) => c.startsWith("tab create"))).toBe(`tab create --url ${PROJECT} --profile prof-1`);
    const calls: string[] = [];
    const bridged = ((c: string, args: string[]) => {
      if (c === "git") return { status: 0, stdout: "/repo/.git\n", stderr: "" };
      calls.push(args.filter((x) => x !== "--json").join(" "));
      return { status: 1, stderr: "", stdout: JSON.stringify({ ok: false, error: { code: "desktop_browser_bridge_not_forwarded", message: "profiles belong to the desktop" } }) };
    }) as never;
    expect(reviewOpen({ repoRoot: ".", exec: bridged })).toMatchObject({ ok: false, code: "PROFILE_NOT_CONTROLLABLE", causeCode: "desktop_browser_bridge_not_forwarded" });
    expect(calls).toHaveLength(1);
    // Without a configured profile nothing changes.
    useFixtureConfig();
    const g = fakeOrca();
    reviewOpen({ repoRoot: ".", exec: g.exec });
    expect(g.calls.find((c) => c.startsWith("tab create"))).toBe(`tab create --url ${PROJECT}`);
  });

  it("rejects an empty review.profileId in config", () => {
    expect(() => normalizeConfig({ repo: "o/r", stateDir: ".s", review: { projectId: "g-p-1", projectName: "P", profileId: "" } }, { repoRoot: "." })).toThrow(/review.profileId/);
  });

  it("review-check proves readiness read-only: opens the project page, closes its probe tab, creates no chat", () => {
    const f = fakeOrca();
    expect(reviewCheck({ repoRoot: ".", exec: f.exec })).toMatchObject({ ok: true, ready: true, probeTabClosed: true });
    expect(f.calls.some((c) => c.startsWith("tab close --page"))).toBe(true);
    expect(f.calls.some((c) => c.startsWith("fill") || c.startsWith("click"))).toBe(false);
  });

  it.each([
    ["wrong project", { url: "https://chatgpt.com/c/abc" }, "WRONG_PROJECT"],
    ["missing composer", { composer: "Something else" }, "COMPOSER_MISSING"],
  ])("review-check fails closed with the refusal code: %s", (_n, over, code) => {
    expect(
      reviewCheck({ repoRoot: ".", exec: fakeOrca(over).exec, sleep: () => {}, attempts: 2 }),
    ).toMatchObject({ ok: false, code });
  });

  it("runs orca from the main checkout, not the issue worktree", () => {
    const f = fakeOrca();
    reviewOpen({ repoRoot: "/repo/.worktrees/issue-1", exec: f.exec });
    expect([...f.orcaCwds]).toEqual(["/repo"]);
  });

  it("works on an inactive pinned page without switching or focusing the desktop", () => {
    const f = fakeOrca({ active: false });
    expect(reviewSend({ repoRoot: ".", exec: f.exec, pageId: PAGE, message: "review" })).toMatchObject({ ok: true });
    expect(f.calls.some((c) => c.startsWith("tab switch") || c.includes("--focus"))).toBe(false);
  });

  it("review-send fills, verifies the draft, clicks Send and requires a project chat URL", () => {
    const f = fakeOrca();
    const r = reviewSend({
      repoRoot: ".",
      exec: f.exec,
      pageId: PAGE,
      message: "review PR #1",
    });
    expect(r).toMatchObject({ ok: true, url: CHAT });
    expect(f.calls.some((c) => c.startsWith("click"))).toBe(true);
  });

  it("discovers a worker-owned page across worktrees and pins fill/send to that exact page", () => {
    const f = fakeOrca({ workerScoped: true });
    expect(reviewSend({ repoRoot: "/repo", exec: f.exec, pageId: PAGE, message: "review" })).toMatchObject({ ok: true, pageId: PAGE, url: CHAT });
    const lists = f.calls.filter((c) => c.startsWith("tab list"));
    expect(lists.length).toBeGreaterThan(0);
    expect(lists.every((c) => c === "tab list --worktree all")).toBe(true);
    expect(f.calls.some((c) => c.startsWith(`fill --page ${PAGE} `))).toBe(true);
    expect(f.calls.some((c) => c.startsWith(`click --page ${PAGE} `))).toBe(true);
  });

  it("falls back to the current workspace when the desktop browser bridge refuses --worktree all", () => {
    const f = fakeOrca({ bridgeScoped: true });
    expect(reviewSend({ repoRoot: "/repo", exec: f.exec, pageId: PAGE, message: "review" })).toMatchObject({ ok: true, pageId: PAGE, url: CHAT });
    const lists = f.calls.filter((c) => c.startsWith("tab list"));
    expect(lists[0]).toBe("tab list --worktree all");
    expect(lists).toContain("tab list --worktree current");
    expect(f.calls.some((c) => c.startsWith(`click --page ${PAGE} `))).toBe(true);
  });

  it("reports a page outside the bridge's workspace as not found, never as another page", () => {
    const f = fakeOrca({ bridgeScoped: true, workerScoped: true });
    const r = boundRead(f);
    expect(r).toMatchObject({ ok: false, code: "PAGE_NOT_FOUND" });
    expect(JSON.stringify(r)).toContain("current workspace");
    expect(f.calls.some((c) => c.startsWith("eval") || c.startsWith("click"))).toBe(false);
  });

  it("does not fall back to the current workspace for other tab-list failures", () => {
    const calls: string[] = [];
    const exec = (c: string, args: string[]) => {
      if (c === "git") return { status: 0, stderr: "", stdout: "/repo/.git\n" };
      calls.push(args.filter((x) => x !== "--json").join(" "));
      return { status: 1, stderr: "", stdout: JSON.stringify({ ok: false, error: { code: "runtime_unavailable", message: "down" } }) };
    };
    expect(reviewRead({ repoRoot: "/repo", exec, pageId: PAGE })).toMatchObject({ ok: false, code: "TAB_LIST_FAILED" });
    expect(calls).toEqual(["tab list --worktree all"]);
  });

  // Real Git for the scope checks (canonical path + worktree root + common dir); scripted Orca for browser calls.
  const realWorld = () => {
    const root = mkdtempSync(join(tmpdir(), "review-workspace-"));
    const repo = join(root, "repo"); const wt = join(root, "wt-issue-1"); const other = join(root, "other");
    const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" });
    for (const dir of [repo, other]) { git(root, "init", "-q", dir); git(dir, "config", "user.email", "t@t"); git(dir, "config", "user.name", "t"); }
    for (const dir of [repo, other]) { symlinkSync(dir, join(dir, "keep")); spawnSync("git", ["commit", "-q", "--allow-empty", "-m", "init"], { cwd: dir, encoding: "utf8" }); }
    git(repo, "worktree", "add", "-q", "-b", "agent/issue-1", wt);
    return { root, repo, wt, other, git };
  };
  const scopedExec = (fake: ReturnType<typeof fakeOrca>, gitOf: (cwd: string) => string) => ((c: string, args: string[], cwd: string) => {
    if (c === "git") return spawnSync("git", args, { cwd, encoding: "utf8" }) as never;
    void gitOf;
    return fake.exec(c, args, cwd);
  }) as never;

  it("runs browser calls in a canonical worktree of the same repository while guard state stays with the main checkout", () => {
    const w = realWorld();
    try {
      const f = fakeOrca({ bridgeScoped: true, url: CHAT, replies: ["Review text"] });
      const exec = scopedExec(f, () => w.repo);
      expect(boundRead(f, { repoRoot: w.repo, exec, workspace: w.wt })).toMatchObject({ ok: true, text: "Review text" });
      expect([...f.orcaCwds]).toEqual([w.wt]);
      const g = fakeOrca({ bridgeScoped: true, url: CHAT, replies: ["x"] });
      boundRead(g, { repoRoot: w.repo, exec: scopedExec(g, () => w.repo) });
      expect([...g.orcaCwds]).toEqual([w.repo]);
      // Send state is keyed to the main checkout, not to the browser workspace.
      const h = fakeOrca({ bridgeScoped: true });
      expect(reviewSend({ repoRoot: w.repo, exec: scopedExec(h, () => w.repo), pageId: PAGE, message: "m", workspace: w.wt })).toMatchObject({ ok: true });
      expect([...h.orcaCwds]).toEqual([w.wt]);
    } finally { rmSync(w.root, { recursive: true, force: true }); }
  });

  it("refuses a --workspace that is nested, missing, relative or in another repository, before calling Orca", () => {
    const w = realWorld();
    try {
      const nested = join(w.wt, "sub"); mkdirSync(nested);
      const cases: Array<[string, string]> = [
        [nested, "WORKSPACE_INVALID"],                   // a directory inside the worktree is not its root
        [join(w.root, "missing"), "WORKSPACE_INVALID"],   // does not exist
        ["relative/wt", "WORKSPACE_INVALID"],             // not absolute
        [w.other, "WORKSPACE_NOT_OF_REPO"],               // a worktree root of a different repository
      ];
      for (const [workspace, code] of cases) {
        const calls: string[] = [];
        const exec = ((c: string, args: string[], cwd: string) => {
          if (c === "git") return spawnSync("git", args, { cwd, encoding: "utf8" }) as never;
          calls.push(args.join(" ")); return { status: 1, stdout: "{}", stderr: "" };
        }) as never;
        expect(reviewRead({ repoRoot: w.repo, exec, pageId: PAGE, workspace })).toMatchObject({ ok: false, code });
        expect(calls).toEqual([]);
      }
    } finally { rmSync(w.root, { recursive: true, force: true }); }
  });

  it("accepts a symlink to a real worktree and passes the canonical root to Orca", () => {
    const w = realWorld();
    try {
      const link = join(w.root, "wt-link"); symlinkSync(w.wt, link);
      const f = fakeOrca({ bridgeScoped: true, url: CHAT, replies: ["Review text"] });
      expect(boundRead(f, { repoRoot: w.repo, exec: scopedExec(f, () => w.repo), workspace: link })).toMatchObject({ ok: true });
      expect([...f.orcaCwds]).toEqual([w.wt]);
    } finally { rmSync(w.root, { recursive: true, force: true }); }
  });

  it("accepts --workspace on every review command and rejects other flags on review-open/check", () => {
    expect(parseArgs(["review-open", "--workspace", "/ws"])).toEqual({ command: "review-open", workspace: "/ws" });
    expect(parseArgs(["review-check", "--workspace", "/ws"])).toEqual({ command: "review-check", workspace: "/ws" });
    expect(parseArgs(["review-open", "--workspace"])).toHaveProperty("error");
    expect(parseArgs(["review-wait", "--page", "p", "--workspace", "/ws"])).toMatchObject({ command: "review-wait", pageId: "p", workspace: "/ws" });
    expect(parseArgs(["review-diagnostics", "--workspace", "/ws"])).toEqual({ command: "review-diagnostics", workspace: "/ws" });
  });

  it("reads a worker-owned review page without selecting a coordinator tab", () => {
    const f = fakeOrca({ workerScoped: true, url: CHAT, replies: ["Review text"] });
    expect(boundRead(f)).toMatchObject({ ok: true, pageId: PAGE, text: "Review text" });
    expect(f.calls[0]).toBe("tab list --worktree all");
    expect(f.calls.some((c) => c.startsWith("tab switch"))).toBe(false);
  });

  it("still refuses a worker page outside the configured project", () => {
    const f = fakeOrca({ workerScoped: true, url: "https://chatgpt.com/c/unrelated" });
    expect(reviewSend({ repoRoot: "/repo", exec: f.exec, pageId: PAGE, message: "review" })).toMatchObject({ ok: false, code: "WRONG_PROJECT" });
    expect(f.calls.some((c) => /^(fill|click) /.test(c))).toBe(false);
  });

  it("refuses a missing pinned page even when another review tab is available", () => {
    const f = fakeOrca({ workerScoped: true, url: CHAT });
    expect(reviewRead({ repoRoot: "/repo", exec: f.exec, pageId: "missing" })).toMatchObject({ ok: false, code: "PAGE_NOT_FOUND" });
    expect(f.calls.some((c) => c.startsWith("eval"))).toBe(false);
  });

  it("review-send accepts multi-paragraph messages that the composer renders with extra blank lines", () => {
    const f = fakeOrca({ inflateBlankLines: true });
    const r = reviewSend({
      repoRoot: ".",
      exec: f.exec,
      pageId: PAGE,
      message: "first paragraph\n\nsecond paragraph",
    });
    expect(r).toMatchObject({ ok: true, url: CHAT });
    const g = fakeOrca({ inflateBlankLines: true });
    expect(
      reviewSend({
        repoRoot: ".",
        exec: g.exec,
        pageId: PAGE,
        message: "a\n\nb",
      }),
    ).toMatchObject({ ok: true });
  });

  it("confirms a delivered request whose markdown inline code the page renders without backticks", () => {
    const f = fakeOrca({ renderSubmitted: (text) => text.replace(/`/g, "").replace(/\n$/, "") });
    const message = "Check whether renewLease still works for its numeric-`now` callers.\n";
    expect(reviewSend({ repoRoot: ".", exec: f.exec, pageId: PAGE, message })).toMatchObject({ ok: true, submission: "confirmed" });
    expect(f.state.messages).toEqual([message]);
  });

  it("still refuses a rendered prompt that differs by a word or number", () => {
    const f = fakeOrca({ renderSubmitted: (text) => text.replace("callers", "callerz") });
    expect(reviewSend({ repoRoot: ".", exec: f.exec, pageId: PAGE, message: "Check numeric-`now` callers." })).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED" });
  });

  it("reconciles a legacy ambiguous inline-code intent without a click and then binds its review read", () => {
    const dir = join(stateRoot, "legacy-inline");
    const message = "Check whether renewLease still works for its numeric-`now` callers.\n";
    const renderedMessage = message.replace(/`/g, "").replace(/\n$/, "");
    const f = fakeOrca({ url: CHAT, messages: [renderedMessage], replies: ["No blocking defect. ChatGPT can make mistakes"] });
    const digest = messageHash(message.replace(/\r\n?/g, "\n").replace(/\n(?:[\t ]*\n)+/g, "\n\n").trim());
    writeSendIntent(sendStatePaths(dir, PAGE), {
      version: 1, pageId: PAGE, url: PROJECT, outsideProject: false, beforeCount: 0,
      messageHash: digest, looseHash: "0".repeat(64), history: [], state: "attempted", click: "ok",
      createdAt: new Date().toISOString(),
    });
    const reconciled = reviewSend({ repoRoot: ".", exec: f.exec, pageId: PAGE, message, stateDir: dir });
    expect(reconciled).toMatchObject({ ok: true, submission: "confirmed", reconciled: true });
    expect(f.calls.some((call) => call.startsWith("click"))).toBe(false);
    const record = JSON.parse(readFileSync(sendStatePaths(dir, PAGE).record, "utf8"));
    // The legacy loose hash is preserved; the new evidence is recorded beside it.
    expect(record).toMatchObject({ state: "sent", sentUrl: CHAT, looseHash: "0".repeat(64), looseHashV2: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(reviewRead({ repoRoot: ".", exec: f.exec, pageId: PAGE, stateDir: dir })).toMatchObject({ ok: true, pageId: PAGE });
  });

  it("extracts meaningful text from ProseMirror structure without layout artifacts", () => {
    type DraftNode = {
      nodeType: number;
      nodeName: string;
      nodeValue?: string;
      childNodes: DraftNode[];
      children?: DraftNode[];
      matches?: (selector: string) => boolean;
    };
    const text = (value: string): DraftNode => ({
      nodeType: 3,
      nodeName: "#text",
      nodeValue: value,
      childNodes: [],
    });
    const element = (
      nodeName: string,
      childNodes: DraftNode[],
      empty = false,
    ): DraftNode => ({
      nodeType: 1,
      nodeName,
      childNodes,
      children: childNodes.filter((node) => node.nodeType === 1),
      matches: (selector) =>
        empty && selector === "[data-empty-paragraph=true]",
    });
    const url = "https://github.com/niclas-lindgren/camping-booking/pull/1147";
    const root = {
      children: [
        element("P", [
          text("Review "),
          element("SPAN", [text(url)]),
          text(" now"),
        ]),
        element("P", [element("BR", [])], true),
        element("P", [text("Line one"), element("BR", []), text("Line two")]),
      ],
    };
    expect(composerDraftText(root)).toBe(
      `Review ${url} now\n\nLine one\nLine two`,
    );
  });

  it("review-send still rejects a draft whose words differ", () => {
    const f = fakeOrca();
    const exec = (c: string, args: string[], cwd = "") =>
      args.includes("fill")
        ? f.exec(
            c,
            args.map((x) => (x === "a b" ? "a c" : x)),
            cwd,
          )
        : f.exec(c, args, cwd);
    expect(
      reviewSend({ repoRoot: ".", exec, pageId: PAGE, message: "a b" }),
    ).toMatchObject({ ok: false, code: "DRAFT_MISMATCH" });
  });

  it("review-send rejects a draft that loses a meaningful line break", () => {
    const f = fakeOrca();
    const message = "- Approve\n- Do not merge";
    const exec = (c: string, args: string[], cwd = "") =>
      args.includes("fill")
        ? f.exec(
            c,
            args.map((x) => (x === message ? "- Approve - Do not merge" : x)),
            cwd,
          )
        : f.exec(c, args, cwd);
    expect(
      reviewSend({ repoRoot: ".", exec, pageId: PAGE, message }),
    ).toMatchObject({ ok: false, code: "DRAFT_MISMATCH" });
  });

  it("review-send never clicks when the chat leaves the project", () => {
    const f = fakeOrca({ sentUrl: "https://chatgpt.com/c/abc" });
    // The click happened on a verified project page; a page that then never settles in the project is an
    // unresolved send (possibly delivered), not a proof that nothing was sent.
    expect(
      reviewSend({ repoRoot: ".", exec: f.exec, pageId: PAGE, message: "m" }),
    ).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED", causeCode: "WRONG_PROJECT" });
    const g = fakeOrca({ url: "https://chatgpt.com/c/abc" });
    expect(
      reviewSend({ repoRoot: ".", exec: g.exec, pageId: PAGE, message: "m" }),
    ).toMatchObject({ ok: false, code: "WRONG_PROJECT" });
    expect(
      g.calls.some((c) => c.startsWith("fill") || c.startsWith("click")),
    ).toBe(false);
  });

  it("review-read reports completeness from the disclaimer", () => {
    const done = fakeOrca({
      url: CHAT,
      replies: ["ChatGPT said:\nLGTM\nChatGPT can make mistakes"],
    });
    expect(
      boundRead(done),
    ).toMatchObject({ ok: true, complete: true });
    const partial = fakeOrca({
      url: CHAT,
      replies: ["ChatGPT said:\nWorking for 3s"],
    });
    expect(
      boundRead(partial),
    ).toMatchObject({ ok: true, complete: false });
  });

  it("review-read treats trailing page UI text after the disclaimer as a complete reply", () => {
    const f = fakeOrca({
      url: CHAT,
      replies: [
        "ChatGPT said:\nNo blocking findings.\nChatGPT can make mistakes. Check important info.\nLatest response\n\nThinking effort\nMedium",
      ],
    });
    const r = boundRead(f) as {
      text: string;
    };
    expect(r).toMatchObject({ ok: true, complete: true });
    expect(r.text.endsWith("ChatGPT can make mistakes")).toBe(true);
    expect(r.text).not.toContain("Thinking effort");
  });

  it("review-read fails fast on a Cloudflare challenge and accepts temporary chat ids", () => {
    const f = fakeOrca({ url: CHAT, blocked: true });
    expect(
      boundRead(f),
    ).toMatchObject({ ok: false, code: "BROWSER_CHALLENGE" });
    expect(
      isReviewProjectUrl(PROJECT.replace(/project$/, "c/local-chatgpt%3A24c7-f"), {
        conversation: true,
      }),
    ).toBe(true);
  });

  it("review-wait needs two identical complete reads and times out otherwise", () => {
    const full = "ChatGPT said:\nLGTM\nChatGPT can make mistakes";
    const f = fakeOrca({
      url: CHAT,
      replies: ["", "ChatGPT said:\nWorking", full],
    });
    let t = 0;
    const opts = {
      repoRoot: ".",
      pageId: PAGE,
      intervalMs: 1,
      timeoutMs: 100,
      sleep: () => {
        t += 1;
      },
      now: () => t,
    };
    const waiting = boundRead(f);  // seeds the recorded send this read must be bound to
    void waiting;
    const waitDir = mkdtempSync(join(tmpdir(), "wait-state-"));
    readDirs.push(waitDir);
    writeSendIntent(sendStatePaths(waitDir, PAGE), {
      version: 1, pageId: PAGE, url: CHAT, sentUrl: CHAT, outsideProject: false, beforeCount: 0,
      messageHash: messageHash(f.state.messages.at(-1) ?? ""), sentLastId: `id-0-${(f.state.messages.at(-1) ?? "").length}`,
      history: [], state: "sent", createdAt: new Date().toISOString(),
    });
    expect(reviewWait({ ...opts, exec: f.exec, stateDir: waitDir })).toMatchObject({
      ok: true,
      complete: true,
      text: full,
    });
    const never = fakeOrca({ url: CHAT, replies: [""], messages: [f.state.messages.at(-1) ?? ""] });
    t = 0;
    expect(reviewWait({ ...opts, exec: never.exec, stateDir: waitDir })).toMatchObject({
      ok: false,
      code: "REPLY_TIMEOUT",
    });
  });

  it("parses and routes the CLI commands", () => {
    expect(parseArgs(["review-open"])).toEqual({ command: "review-open" });
    expect(parseArgs(["review-check"])).toEqual({ command: "review-check" });
    expect(parseArgs(["review-check", "--x", "y"])).toMatchObject({ error: expect.stringContaining("no flags") });
    expect(parseArgs(["review-send", "--page", "p"])).toMatchObject({
      error: expect.stringContaining("--message-file"),
    });
    expect(parseArgs(["review-wait", "--page", "p"])).toMatchObject({
      command: "review-wait",
      pageId: "p",
    });
    const f = fakeOrca();
    expect(
      main(["review-open"], { repoRoot: ".", exec: f.exec }),
    ).toMatchObject({ code: 0, result: { ok: true } });
  });
});

describe("page-state evidence before sending", () => {
  it("names the page's load error when no composer appears", () => {
    const f = fakeOrca({ projectLoadFailed: true, composer: "Composer unavailable" });
    const r = reviewOpen({ repoRoot: ".", exec: f.exec, sleep: () => {}, attempts: 1 });
    expect(r).toMatchObject({ ok: false, code: "COMPOSER_MISSING", pageState: { loadErrors: ["project-load-failed"] } });
    expect(JSON.stringify(r)).toContain("Nothing was sent");
    expect(f.calls.some((c) => c.startsWith("tab close"))).toBe(true);
  });

  it("sends from a project page that only failed to load its chat list", () => {
    // Verified live: "Could not load project chats" does not stop a new chat from submitting.
    const f = fakeOrca({ projectLoadFailed: true });
    expect(reviewSend({ repoRoot: ".", exec: f.exec, pageId: PAGE, message: "m", sleep: () => {} })).toMatchObject({ ok: true, submission: "confirmed" });
  });

  it("names a link in the composer as the cause when Send stays disabled", () => {
    const f = fakeOrca({ sendDisabled: true, composerHasLink: true });
    void 0;
    const r = reviewSend({ repoRoot: ".", exec: f.exec, pageId: PAGE, message: "see https://example.com/x", sleep: () => {} });
    expect(r).toMatchObject({ ok: false, code: "SEND_DISABLED_LINK" });
    expect(r.detail).toContain("repository and number");
    expect(f.calls.some((c) => c.startsWith("click"))).toBe(false);
  });

  it("never clicks when the Send state is present but unknown", () => {
    const f = fakeOrca({ unknownSendState: true });
    const r = reviewSend({ repoRoot: ".", exec: f.exec, pageId: PAGE, message: "m", sleep: () => {} });
    expect(r).toMatchObject({ ok: false, code: "SEND_DISABLED" });
    expect(f.calls.some((c) => c.startsWith("click"))).toBe(false);
  });

  it("checks a still-disabled Send with the draft filled, after filling but before any click", () => {
    const f = fakeOrca({ sendDisabled: true });
    const r = reviewSend({ repoRoot: ".", exec: f.exec, pageId: PAGE, message: "m", sleep: () => {} });
    expect(r).toMatchObject({ ok: false, code: "SEND_DISABLED" });
    expect(f.calls.some((c) => c.startsWith("fill"))).toBe(true);
    expect(f.calls.some((c) => c.startsWith("click"))).toBe(false);
    // Nothing was recorded as an attempted send, because nothing was clicked.
    expect(f.calls.some((c) => c.startsWith("eval") && c.includes("sendDisabled"))).toBe(true);
  });

  it("allows an ordinary empty composer whose Send is disabled until the draft is filled", () => {
    const f = fakeOrca({ disabledUntilDraft: true });
    const r = reviewSend({ repoRoot: ".", exec: f.exec, pageId: PAGE, message: "m", sleep: () => {} });
    expect(r).toMatchObject({ ok: true, submission: "confirmed" });
    expect(f.calls.filter((c) => c.startsWith("click")).length).toBe(1);
  });
});

describe("opt-in review chat outside the project (review.allowOutsideProject)", () => {
  const outside = (f: ReturnType<typeof fakeOrca>) => {
    // The project view never renders a composer; the plain chat does.
    const base = f.exec;
    return ((c: string, args: string[], cwd: string) => {
      if (c !== "git" && args[0] === "tab" && args[1] === "create" && String(args[args.indexOf("--url") + 1]).includes("/project"))
        return { status: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: { browserPageId: PAGE } }) };
      return base(c, args, cwd);
    }) as never;
  };

  it("is off by default: a plain chat is refused as the wrong project", () => {
    const f = fakeOrca({ url: "https://chatgpt.com/" });
    expect(reviewRead({ repoRoot: ".", exec: f.exec, pageId: PAGE })).toMatchObject({ ok: false, code: "WRONG_PROJECT" });
  });

  it("accepts a plain chat for read/send when enabled, and marks the receipt", () => {
    useFixtureConfig({ review: { projectId: "g-p-6a3f627992648191a41d0b2097584655", projectName: "Campsty", allowOutsideProject: true } });
    const f = fakeOrca({ url: "https://chatgpt.com/c/abc-123", sentUrl: "https://chatgpt.com/c/abc-123", replies: ["Review text"] });
    expect(boundRead(f, { expectUrl: "https://chatgpt.com/c/abc-123" })).toMatchObject({ ok: true, text: "Review text", outsideProject: true });
    const g = fakeOrca({ url: "https://chatgpt.com/", sentUrl: "https://chatgpt.com/c/def-456" });
    expect(reviewSend({ repoRoot: ".", exec: g.exec, pageId: PAGE, message: "m", sleep: () => {} })).toMatchObject({ ok: true, submission: "confirmed" });
  });

  it("still refuses another project's chat and never mixes modes", () => {
    useFixtureConfig({ review: { projectId: "g-p-6a3f627992648191a41d0b2097584655", projectName: "Campsty", allowOutsideProject: true } });
    const other = fakeOrca({ url: "https://chatgpt.com/g/g-p-other1234567890abcde/project" });
    expect(reviewRead({ repoRoot: ".", exec: other.exec, pageId: PAGE })).toMatchObject({ ok: false, code: "WRONG_PROJECT" });
    // An intent recorded in an outside chat does not confirm a project conversation, or the reverse.
    const f = fakeOrca({ url: "https://chatgpt.com/", sentUrl: "https://chatgpt.com/c/xyz-1" });
    const dir = join(stateRoot, "outside");
    expect(reviewSend({ repoRoot: ".", exec: f.exec, pageId: PAGE, message: "m", sleep: () => {}, stateDir: dir })).toMatchObject({ ok: true, submission: "confirmed" });
    expect(JSON.parse(readFileSync(sendStatePaths(dir, PAGE).record, "utf8"))).toMatchObject({ outsideProject: true, state: "sent" });
    // The same intent must not confirm a project conversation that happens to follow it.
    const back = fakeOrca({ url: "https://chatgpt.com/c/xyz-1", sentUrl: "https://chatgpt.com/c/xyz-1" });
    back.state.url = PROJECT;
    expect(reviewReconcile({ repoRoot: ".", exec: back.exec, pageId: PAGE, message: "m", stateDir: dir })).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED" });
  });

  it("rejects a non-boolean config value", () => {
    expect(() => normalizeConfig({ repo: "o/r", stateDir: ".s", review: { projectId: "g-p-1", projectName: "P", allowOutsideProject: "yes" } }, { repoRoot: "." })).toThrow(/allowOutsideProject/);
  });
});

describe("page-state expression", () => {
  const pageState = (dom: JSDOM) => {
    const run = new Function("document", `return (${PAGE_STATE_JS});`);
    return JSON.parse(run(dom.window.document));
  };

  it("is valid JavaScript and reports a disabled Send and a link in the composer", () => {
    const dom = new JSDOM('<main><button aria-label="Send" disabled>s</button><div id="prompt-textarea" contenteditable="true">see http://example.com now</div></main>');
    expect(pageState(dom)).toMatchObject({ sendDisabled: true, composerHasLink: true, loadErrors: [] });
    dom.window.close();
  });

  it("does not report a link for plain text, and reports a chat-list load error", () => {
    const dom = new JSDOM('<main><button aria-label="Send">s</button><div id="prompt-textarea" contenteditable="true">plain</div><div>Could not load project chats</div></main>');
    expect(pageState(dom)).toMatchObject({ sendDisabled: false, composerHasLink: false, loadErrors: ["project-load-failed"] });
    dom.window.close();
  });
});

describe("an unreadable Send state never becomes permission to click", () => {
  it("refuses instead of clicking when the page state cannot be read", () => {
    const f = fakeOrca();
    const base = f.exec;
    const exec = ((c: string, args: string[], cwd: string) => {
      const expr = args[args.indexOf("--expression") + 1] ?? "";
      if (args[0] === "eval" && expr.includes("sendDisabled")) return { status: 0, stderr: "", stdout: JSON.stringify({ ok: true, result: "not json" }) };
      return base(c, args, cwd);
    }) as never;
    const r = reviewSend({ repoRoot: ".", exec, pageId: PAGE, message: "m", sleep: () => {} });
    expect(r).toMatchObject({ ok: false, code: "SEND_STATE_UNREADABLE" });
    expect(f.calls.some((c) => c.startsWith("click"))).toBe(false);
  });
});

describe("long conversations", () => {
  it("scrolls the pinned page to reach a composer and Send that are out of view", () => {
    const f = fakeOrca({ composerOffscreen: true });
    expect(reviewSend({ repoRoot: ".", exec: f.exec, pageId: PAGE, message: "m", sleep: () => {} })).toMatchObject({ ok: true, submission: "confirmed" });
    expect(f.calls.filter((c) => c.startsWith("click")).length).toBe(1);
    expect(f.state.scrolled).toBe(true);
  });
});

describe("typed fill through the page expression", () => {
  it("types into the composer (same page and URL) when a fill leaves no usable Send", () => {
    const f = fakeOrca({ fillNotRegistered: true });
    expect(reviewSend({ repoRoot: ".", exec: f.exec, pageId: PAGE, message: "line one\nline two", sleep: () => {} })).toMatchObject({ ok: true, submission: "confirmed" });
    expect(f.calls.filter((c) => c.startsWith("click")).length).toBe(1);
    const typed = f.calls.find((c) => c.includes("insertText"));
    expect(typed).toBeTruthy();
    // The typing expression carries the exact-URL guard like every other page action.
    expect(typed).toContain("--expect-url");
  });
});

describe("reply attribution", () => {
  it("reads the reply from the turn carrying the recorded prompt id, and refuses when that turn is absent", () => {
    const f = fakeOrca({ url: CHAT, replies: ["Review text"], messageIds: ["p-1"], scopedReply: "missing" });
    f.state.messages = ["the request"];
    const dir = mkdtempSync(join(tmpdir(), "reply-attr-"));
    readDirs.push(dir);
    writeSendIntent(sendStatePaths(dir, PAGE), {
      version: 1, pageId: PAGE, url: CHAT, sentUrl: CHAT, beforeCount: 0,
      messageHash: messageHash("the request"), sentLastId: "p-0", history: [], state: "sent", createdAt: new Date().toISOString(),
    });
    // The fake has no DOM, so a scoped expression reports the prompt as missing.
    expect(reviewRead({ repoRoot: ".", exec: f.exec, pageId: PAGE, stateDir: dir })).toMatchObject({ ok: false, code: "READ_NOT_THE_RECORDED_REQUEST" });
  });
});
