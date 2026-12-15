import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JSDOM } from "jsdom";
import { isPlaceholderConversation, reviewDiagnostics, reviewRead, reviewReconcile, reviewSend, reviewDelete, submittedPromptEntries, submittedUserMessages } from "../src/orca/review-browser.mjs";
import { acquireSendLock, messageHash as messageHashFor, sendStatePaths } from "../src/orca/review-send-state.mjs";
import { main, parseArgs } from "../src/orca/cli.mjs";
import { useFixtureConfig } from "./fixtures/config.mjs";
import { acquireResource, releaseResource } from "../src/auto/resources.mjs";
import { claimIssue, defaultStateDir, openState } from "../src/auto/state.mjs";

const PROJECT = "https://chatgpt.com/g/g-p-6a3f627992648191a41d0b2097584655/project";
const CHAT = PROJECT.replace(/project$/, "c/review-1");
let stateDir: string;
beforeEach(() => { stateDir = mkdtempSync(join(tmpdir(), "review-route-")); });
afterEach(() => rmSync(stateDir, { recursive: true, force: true }));

function browser() {
  const state = { url: PROJECT, messages: [] as string[], draft: "", clicks: 0,
    afterClickError: "", beforeClickUrl: "", lostHost: false, failFill: "", suppressSubmit: false, transientReads: 0,
    renderWindow: 0 as number, hydrateAfterReads: 0, sendDisabled: false, projectLoadFailed: false };
  const calls: string[][] = [];
  const commands: string[] = [];
  const ok = (result: unknown) => ({ status: 0, stderr: "", stdout: JSON.stringify({ ok: true, result }) });
  const fail = (code: string) => ({ status: 1, stderr: "", stdout: JSON.stringify({ ok: false, error: { code, message: code } }) });
  const exec = (command: string, args: string[]) => {
    if (command === "git") return { status: 0, stdout: "/repo/.git\n", stderr: "" };
    commands.push(command);
    calls.push(args);
    const flag = (name: string) => args[args.indexOf(name) + 1];
    if (args[0] === "status") return ok({ target: { kind: "local" }, runtime: { runtimeId: "ubuntu", appVersion: "1.4.261", reachable: true,
      degradations: [{ code: "browser_unavailable", capability: "browser.headless.v1", reason: "unconfigured" }] } });
    if (args[0] === "browser" && args[1] === "identity") return fail("desktop_browser_bridge_not_forwarded");
    if (args[0] === "tab" && args[1] === "list") {
      // After Send, ChatGPT sits on a transient URL for a few reads before settling in the project conversation.
      const shown = state.transientReads > 0 ? "https://chatgpt.com/c/local-chatgpt%3Aabc-123" : state.url;
      if (state.transientReads > 0) state.transientReads -= 1;
      return ok({ tabs: [{ browserPageId: "p", worktreeId: "worker", profileId: "default", active: false, url: shown }] });
    }
    if (state.lostHost) return fail("browser_host_unavailable");
    if (args[0] === "click" && state.beforeClickUrl) state.url = state.beforeClickUrl;
    if (args[0] === "snapshot" && args.includes("--expect-url")) return fail("invalid_argument");
    if (args.includes("--expect-url") && flag("--expect-url") !== state.url) return fail("browser_expected_url_mismatch");
    if (args[0] === "snapshot") return ok({ origin: state.url, refs: {
      e1: { role: "textbox", name: "Ask ChatGPT" }, e2: { role: "button", name: "Send" },
      e3: { role: "button", name: "More" }, e4: { role: "menuitem", name: "Delete" }, e5: { role: "button", name: "Delete chat" },
    } });
    if (args[0] === "fill") {
      if (state.failFill) return fail(state.failFill);
      state.draft = flag("--value"); return ok({});
    }
    if (args[0] === "click") {
      state.clicks++;
      if (!state.suppressSubmit) { state.messages.push(state.draft); state.draft = ""; state.url = state.sentUrl ?? CHAT; }
      return state.afterClickError ? fail(state.afterClickError) : ok({});
    }
    if (args[0] === "eval") {
      const js = flag("--expression");
      if (js.includes("submittedPromptEntries")) {
        if (state.hydrateAfterReads > 0) { state.hydrateAfterReads -= 1; return ok({ result: JSON.stringify(state.messages.slice(0, -1).map((text, i) => ({ id: `m${i}`, text }))) }); }
        // Virtualized turns: only the last N are rendered, so a rendered count is not the submitted count.
        const rendered = state.renderWindow ? state.messages.slice(-state.renderWindow) : state.messages;
        const start = state.messages.length - rendered.length;
        return ok({ result: JSON.stringify(rendered.map((text, i) => ({ id: `m${start + i}`, text }))) });
      }
      if (js.includes("submittedUserMessages")) {
        // A newer layout does not render the prompt until the turn has been hydrated.
        if (state.hydrateAfterReads > 0) { state.hydrateAfterReads -= 1; return ok({ result: JSON.stringify(state.messages.slice(0, -1)) }); }
        return ok({ result: JSON.stringify(state.messages) });
      }
      if (js.includes("sendDisabled")) return ok({ result: JSON.stringify({
        sendPresent: state.sendAbsent !== true,
        sendDisabled: state.sendDisabled ?? false,
        composerHasLink: /https?:\/\//.test(state.draft || ""),
        loadErrors: state.projectLoadFailed ? ["project-load-failed"] : [],
      }) });
      if (js.includes("navigator.userAgent")) return ok({ result: JSON.stringify({ userAgent: "Macintosh Electron/45 Chromium/156", platform: "MacIntel", url: state.url }) });
      if (js.includes("first") || js.includes("fallback")) return ok({ result: JSON.stringify({ text: "review", fallback: false }) });
      if (js.includes("ChatGPT said")) return ok({ result: JSON.stringify({ reply: "", blocked: false }) });
      return ok({ result: state.draft });
    }
    throw new Error("Unexpected browser mutation: " + args.join(" "));
  };
  return { state, calls, commands, exec };
}
const options = (f: ReturnType<typeof browser>) => ({ repoRoot: "/repo", pageId: "p", message: "review", stateDir, exec: f.exec, sleep: () => {} });

describe("live grant at browser action boundaries", () => {
  const T = 10_000;
  const holder = { resource: "review-browser", issue: 28, owner: "coordinator", runId: "r1" };
  afterEach(() => { useFixtureConfig(); });

  function granted({ expireAfterIntent = false } = {}) {
    useFixtureConfig({ resources: { requireReviewGrant: true } }, stateDir);
    const messageFile = join(stateDir, "request.txt");
    writeFileSync(messageFile, "review");
    const paths = sendStatePaths(defaultStateDir(stateDir), "p");
    const withDb = <R,>(fn: (db: ReturnType<typeof openState>) => R) => {
      const db = openState(join(defaultStateDir(stateDir), "state.db"));
      try { return fn(db); } finally { db.close(); }
    };
    withDb((db) => claimIssue(db, { ...holder, now: T }));
    const acquire = () => withDb((db) => {
      const result = acquireResource(db, { ...holder, host: "h", operation: "review", now: T + 1 });
      if (!result.ok || !result.grant) throw new Error("Fixture did not acquire a grant");
      return result.grant.token;
    });
    let token = acquire();
    let time = T + 2;
    const f = browser();
    const invoke = (command: string, exec = f.exec) => main([
      command, "--page", "p", "--message-file", messageFile,
      "--grant-token", String(token), "--grant-issue", String(holder.issue), "--grant-owner", holder.owner, "--grant-run", holder.runId,
    ], { repoRoot: stateDir, exec: (c, a) => c === "git" ? { status: 0, stdout: `${stateDir}/.git\n`, stderr: "" } : exec(c, a),
      now: () => expireAfterIntent && existsSync(paths.record) ? T + 31 * 60_000 : time });
    return { f, paths, invoke, expire: () => { time = T + 31 * 60_000; }, replaceGrant: () => {
      withDb((db) => releaseResource(db, { ...holder, token }));
      token = acquire();
    } };
  }

  it("does not Send when the lease expires during the final baseline read", () => {
    const { f, paths, invoke, expire } = granted();
    const result = invoke("review-send", (c, a) => {
      const reply = f.exec(c, a);
      if (a[0] === "eval" && a.some((v) => v.includes("submittedPromptEntries")) && f.state.draft) expire();
      return reply;
    });
    expect(result).toMatchObject({ code: 1, result: { code: "REVIEW_GRANT_INVALID", grantCode: "LEASE_LOST", grantStillHeld: false } });
    expect(f.state.draft).toBe("review");
    expect(f.state.clicks).toBe(0);
    expect(existsSync(paths.record)).toBe(false);
  });

  it("rechecks after the intent write, not just before it", () => {
    const { f, paths, invoke } = granted({ expireAfterIntent: true });
    expect(invoke("review-send")).toMatchObject({ code: 1, result: { code: "REVIEW_GRANT_INVALID", grantCode: "LEASE_LOST", submission: "not-attempted" } });
    expect(f.state.clicks).toBe(0);
    const record = JSON.parse(readFileSync(paths.record, "utf8"));
    expect(record).toMatchObject({ state: "attempted", messageHash: messageHashFor("review") });
    expect(record).not.toHaveProperty("click");
  });

  it.each(["", "browser_host_unavailable"])("stops after Send loses its fence and retains the click outcome (%s)", (clickError) => {
    const { f, paths, invoke, replaceGrant } = granted();
    f.state.afterClickError = clickError;
    const result = invoke("review-send", (c, a) => {
      const reply = f.exec(c, a);
      if (a[0] === "click") replaceGrant();
      return reply;
    });
    expect(result).toMatchObject({ code: 1, result: { code: "REVIEW_GRANT_INVALID", grantCode: "STALE_GRANT", grantStillHeld: false, submission: "unconfirmed", pageId: "p",
      click: clickError ? "error" : "ok", ...(clickError ? { clickError } : {}) } });
    expect(f.calls.at(-1)?.[0]).toBe("click");
    expect(f.state.clicks).toBe(1);
    const record = JSON.parse(readFileSync(paths.record, "utf8"));
    expect(record).toMatchObject({ state: "attempted", pageId: "p", url: PROJECT, messageHash: messageHashFor("review"), click: clickError ? "error" : "ok" });
    if (clickError) expect(record.clickError).toBe(clickError);
    expect(invoke("review-reconcile").result).toMatchObject(clickError
      ? { ok: false, code: "SEND_UNATTRIBUTED" }
      : { ok: true, submission: "confirmed", url: CHAT });
    expect(f.state.clicks).toBe(1);
  });

  it.each(["before confirmation", "after confirmation", "after verification opens", "after verification reads"])("stops Delete when custody is lost %s", (loss) => {
    const { f, invoke, expire, replaceGrant } = granted();
    f.state.url = CHAT;
    const clicks: string[] = [];
    const calls: string[][] = [];
    const ok = (result = {}) => ({ status: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "" });
    const result = invoke("review-delete", (c, a) => {
      calls.push(a);
      if (a[0] === "click") {
        const ref = a[a.indexOf("--element") + 1];
        clicks.push(ref);
        if (ref === "e5" && loss === "after confirmation") replaceGrant();
        return ok();
      }
      if (a[0] === "tab" && a[1] === "create") {
        if (loss === "after verification opens") expire();
        return ok({ browserPageId: "v1" });
      }
      if (a[0] === "tab" && a[1] === "list" && clicks.length === 3) {
        expire();
        return ok({ tabs: [{ browserPageId: "v1", url: PROJECT }] });
      }
      if (a[0] === "tab" && a[1] === "close") return ok();
      const reply = f.exec(c, a);
      // The focus read immediately before the confirmation click is still allowed; the click is not.
      if (loss === "before confirmation" && a[0] === "tab" && a[1] === "list" && clicks.length === 2) expire();
      return reply;
    });
    expect(result).toMatchObject({ code: 1, result: { code: "REVIEW_GRANT_INVALID", grantStillHeld: false,
      grantCode: loss === "after confirmation" ? "STALE_GRANT" : "LEASE_LOST" } });
    expect(calls.some((a) => a[0] === "tab" && a[1] === "close")).toBe(false);
    if (loss === "before confirmation") {
      expect(clicks).toEqual(["e3", "e4"]);
      expect(calls.at(-1)?.slice(0, 2)).toEqual(["tab", "list"]);
      expect(result.result).not.toHaveProperty("deletion");
    } else {
      expect(clicks).toEqual(["e3", "e4", "e5"]);
      expect(result.result).toMatchObject({ deletion: { pageId: "p", conversationId: "review-1", url: CHAT, click: "ok", confirmed: loss === "after verification reads",
        ...(loss !== "after confirmation" ? { verificationPageId: "v1" } : {}) } });
      expect(calls.at(-1)?.slice(0, 2)).toEqual(loss === "after confirmation" ? ["click", "--page"]
        : loss === "after verification opens" ? ["tab", "create"] : ["tab", "list"]);
    }
  });
});

describe("durable review submission", () => {
  it("persists a hash-only intent before the click and proves message acceptance", () => {
    const f = browser();
    const baseExec = f.exec;
    const exec = (command: string, args: string[]) => {
      if (args[0] === "click") {
        const intent = JSON.parse(readFileSync(sendStatePaths(stateDir, "p").record, "utf8"));
        expect(intent).toMatchObject({ state: "attempted", beforeCount: 0, url: PROJECT });
        expect(intent.messageHash).toMatch(/^[a-f0-9]{64}$/);
        expect(intent).not.toHaveProperty("message");
      }
      return baseExec(command, args);
    };
    expect(reviewSend({ ...options(f), exec })).toMatchObject({ ok: true, submission: "confirmed", url: CHAT });
    expect(f.state.clicks).toBe(1);
    for (const call of f.calls.filter((a) => ["fill", "click", "eval", "snapshot"].includes(a[0]))) {
      expect(call[call.indexOf("--page") + 1]).toBe("p");
      // Orca's read-only snapshot rejects --expect-url; every acting/eval command must carry it.
      if (call[0] === "snapshot") expect(call).not.toContain("--expect-url");
      else expect(call).toContain("--expect-url");
    }
  });

  it("does not attribute a click-error result to a first request, then reconciles it and never clicks twice", () => {
    const f = browser(); f.state.afterClickError = "browser_host_unavailable";
    // The click reported an error, so a first request cannot be tied to the conversation it landed in: it stays
    // unconfirmed even though the page already shows the message.
    expect(reviewSend(options(f))).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED", causeCode: "browser_host_unavailable" });
    const record = readFileSync(sendStatePaths(stateDir, "p").record, "utf8");
    f.state.afterClickError = "";
    const before = f.calls.length;
    // The failed click is recorded, so no later reconciliation can attribute an existing conversation to it.
    expect(reviewReconcile(options(f))).toMatchObject({ ok: false, code: "SEND_UNATTRIBUTED" });
    expect(readFileSync(sendStatePaths(stateDir, "p").record, "utf8")).toBe(record);
    expect(f.calls.slice(before).every((a) => a[0] === "tab" || a[0] === "eval")).toBe(true);
    // Re-sending the same request only reconciles, and it stays unattributed; no second click.
    expect(reviewSend(options(f))).toMatchObject({ ok: false, code: "SEND_UNATTRIBUTED" });
    expect(f.state.clicks).toBe(1);
  });

  it("does not infer non-delivery or retry from an unchanged URL/draft", () => {
    const f = browser(); f.state.suppressSubmit = true;
    expect(reviewSend(options(f))).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED" });
    expect(reviewSend(options(f))).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED" });
    expect(reviewSend({ ...options(f), message: "different" })).toMatchObject({ ok: false, code: "SEND_PENDING" });
    expect(f.state.clicks).toBe(1);
  });

  it("does not accept an old identical user message as a new submission", () => {
    const f = browser(); f.state.url = CHAT; f.state.messages = ["review"]; f.state.suppressSubmit = true;
    // From inside an existing conversation a first request is refused before anything is typed.
    expect(reviewSend(options(f))).toMatchObject({ ok: false, code: "SEND_NOT_FROM_LANDING" });
    expect(reviewReconcile(options(f))).toMatchObject({ ok: false, code: "SEND_INTENT_MISMATCH" });
  });

  it("serializes page sends and leaves crash locks intact during read-only reconciliation", () => {
    const f = browser();
    const paths = sendStatePaths(stateDir, "p");
    const release = acquireSendLock(paths)!;
    expect(reviewSend(options(f))).toMatchObject({ ok: false, code: "SEND_LOCKED" });
    expect(reviewReconcile(options(f))).toMatchObject({ ok: false, code: "SEND_INTENT_MISMATCH" });
    expect(existsSync(paths.lock)).toBe(true);
    expect(f.calls).toHaveLength(0);
    release();
  });

  it("supports sequential disputes but refuses replaying an older submitted request", () => {
    const f = browser();
    expect(reviewSend(options(f))).toMatchObject({ ok: true });
    expect(reviewSend({ ...options(f), message: "dispute" })).toMatchObject({ ok: true });
    expect(reviewSend(options(f))).toMatchObject({ ok: false, code: "SEND_ALREADY_SUBMITTED" });
    expect(f.state.clicks).toBe(2);
  });

  it("preserves an unrelated draft", () => {
    const f = browser(); f.state.draft = "personal draft";
    expect(reviewSend(options(f))).toMatchObject({ ok: false, code: "DRAFT_NOT_EMPTY" });
    expect(f.state.draft).toBe("personal draft");
    expect(f.state.clicks).toBe(0);
  });

  it("fails closed on corrupt durable state before touching the browser", () => {
    const f = browser();
    const release = acquireSendLock(sendStatePaths(stateDir, "p"))!; release();
    writeFileSync(sendStatePaths(stateDir, "p").record, "{}");
    expect(reviewSend(options(f))).toMatchObject({ ok: false, code: "SEND_STATE_UNAVAILABLE" });
    expect(f.calls).toHaveLength(0);
  });

  it("rejects a changed page/conversation during reconciliation", () => {
    const f = browser(); expect(reviewSend(options(f))).toMatchObject({ ok: true });
    f.state.url = CHAT.replace("review-1", "unrelated");
    expect(reviewReconcile(options(f))).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED" });
    expect(reviewReconcile({ ...options(f), message: "wrong" })).toMatchObject({ ok: false, code: "SEND_INTENT_MISMATCH" });
    expect(f.state.clicks).toBe(1);
  });
});

describe("URL affinity and remote-host handling", () => {
  it("refuses a navigation between validation and Send without an unguarded fallback", () => {
    const f = browser(); f.state.beforeClickUrl = CHAT.replace("review-1", "unrelated");
    expect(reviewSend(options(f))).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED", causeCode: "browser_expected_url_mismatch" });
    expect(f.state.clicks).toBe(0);
  });

  it("fails closed when a runtime cannot honor URL guards", () => {
    const f = browser(); f.state.failFill = "browser_expect_url_unsupported";
    expect(reviewSend(options(f))).toMatchObject({ ok: false, code: "FILL_FAILED", causeCode: "browser_expect_url_unsupported" });
    expect(f.state.clicks).toBe(0);
  });

  it("reports a disconnected browser host without opening another page", () => {
    const f = browser(); f.state.lostHost = true; f.state.url = CHAT;
    // A read is bound to a recorded send, so establish one first, then lose the host.
    expect(reviewRead(options(f))).toMatchObject({ ok: false, code: "READ_NOT_BOUND" });
    expect(reviewSend(options(f))).toMatchObject({ ok: false, code: "BROWSER_HOST_UNAVAILABLE" });
    expect(f.state.clicks).toBe(0);
    expect(f.calls.some((a) => a[0] === "tab" && a[1] !== "list")).toBe(false);
  });

  it("guards every delete click against the originally verified URL", () => {
    const f = browser(); f.state.url = CHAT; f.state.beforeClickUrl = CHAT.replace("review-1", "unrelated");
    expect(reviewDelete({ ...options(f), firstMessage: "review" })).toMatchObject({ ok: false, code: "CLICK_FAILED", causeCode: "browser_expected_url_mismatch" });
    expect(f.state.clicks).toBe(0);
    const click = f.calls.find((a) => a[0] === "click")!;
    expect(click[click.indexOf("--expect-url") + 1]).toBe(CHAT);
  });
});

describe("read-only browser route diagnostics", () => {
  it("separates Ubuntu runtime degradation from reachable Mac browser metadata", () => {
    const f = browser();
    expect(reviewDiagnostics(options(f))).toMatchObject({ ok: true, target: { kind: "local" },
      runtime: { runtimeId: "ubuntu", degradations: [{ code: "browser_unavailable" }] },
      tabs: [{ worktreeId: "worker", profileId: "default" }],
      page: { reachable: true, browser: { platform: "MacIntel" } },
      capabilities: { known: false }, browserIdentity: { controlledBy: "desktop" } });
    expect(f.calls.every((a) => ["status", "tab", "eval", "browser"].includes(a[0]))).toBe(true);
    expect(f.calls.some((a) => a.includes("--focus"))).toBe(false);
    expect(existsSync(sendStatePaths(stateDir, "p").record)).toBe(false);
    expect(f.commands.every((command) => command === (process.env.ORCA_CLI_COMMAND || "orca"))).toBe(true);
  });

  it("returns the actual pinned-page failure, not inferred headless unavailability", () => {
    const f = browser(); f.state.lostHost = true;
    expect(reviewDiagnostics(options(f))).toMatchObject({ ok: false, page: { reachable: false, failure: { code: "BROWSER_HOST_UNAVAILABLE" } } });
  });

  it("exposes narrowly parsed diagnostic/reconcile commands through the CLI", () => {
    expect(parseArgs(["review-diagnostics"])).toEqual({ command: "review-diagnostics" });
    expect(parseArgs(["review-diagnostics", "--page", "p"])).toEqual({ command: "review-diagnostics", pageId: "p" });
    expect(parseArgs(["review-diagnostics", "--message-file", "x"])).toHaveProperty("error");
    expect(parseArgs(["review-reconcile", "--page", "p"])).toHaveProperty("error");
    expect(parseArgs(["review-reconcile", "--page", "p", "--message-file", "m"])).toMatchObject({ command: "review-reconcile", pageId: "p", messageFile: "m" });
    const f = browser();
    expect(main(["review-diagnostics", "--page", "p"], { repoRoot: "/repo", exec: f.exec })).toMatchObject({ code: 0, result: { page: { reachable: true } } });
  });
});

describe("installed guard and skill delivery", () => {
  it("allowlists diagnostics and reconciliation in both installed adapters", () => {
    for (const path of ["extensions/orca.ts", "bin/orca-orchestrator-mcp.mjs"]) {
      const source = readFileSync(join(__dirname, "..", path), "utf8");
      expect(source).toContain('"review-diagnostics"');
      expect(source).toContain('"review-reconcile"');
    }
  });

  it("routes both coordinators through browser recovery without weakening acceptance", () => {
    for (const path of ["skills/orca-fleet/SKILL.md", "skills/orca-fleet/references/delegated-review.md"]) {
      const source = readFileSync(join(__dirname, "..", path), "utf8");
      expect(source).toMatch(/browser-review\.md/);
      expect(source).toContain("review-reconcile");
    }
    const protocol = readFileSync(join(__dirname, "..", "skills/orca-fleet/references/browser-review.md"), "utf8");
    for (const rule of ["Locks do not expire on timeout", "virtualized/truncated history", "not generation completion", "does not release a shared browser slot", "live lease", "exact-head gates"]) {
      expect(protocol).toContain(rule);
    }
  });
});

describe("post-click confirmation (ChatGPT navigates and hydrates after Send)", () => {
  it("waits through the transient post-send URL and confirms once the prompt is rendered, clicking once", () => {
    const f = browser();
    const baseExec = f.exec;
    const exec = ((command: string, args: string[]) => {
      const r = baseExec(command, args);
      if (args[0] === "click") { f.state.transientReads = 2; f.state.hydrateAfterReads = 2; }
      return r;
    }) as never;
    expect(reviewSend({ ...options(f), exec })).toMatchObject({ ok: true, submission: "confirmed", url: CHAT });
    expect(f.state.clicks).toBe(1);
  });

  it("reports an unresolved send, never a delivery claim or a second click, when the page never settles", () => {
    const f = browser();
    const baseExec = f.exec;
    const exec = ((command: string, args: string[]) => {
      const r = baseExec(command, args);
      if (args[0] === "click") f.state.transientReads = 1000;
      return r;
    }) as never;
    const r = reviewSend({ ...options(f), exec, confirmAttempts: 3 });
    expect(r).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED", causeCode: "WRONG_PROJECT" });
    expect(JSON.stringify(r)).toContain("do not resend");
    expect(f.state.clicks).toBe(1);
    // The durable intent stays attempted so a later same-message send can only reconcile.
    expect(JSON.parse(readFileSync(sendStatePaths(stateDir, "p").record, "utf8"))).toMatchObject({ state: "attempted" });
    f.state.transientReads = 0;
    expect(reviewSend({ ...options(f), exec: baseExec })).toMatchObject({ ok: true, submission: "confirmed", reconciled: true });
    expect(f.state.clicks).toBe(1);
  });
});

describe("whitespace-insensitive confirmation for the current ChatGPT rendering", () => {
  const msg = "Review PR #1 (https://example.com/pull/1)\n\nSecond paragraph.";
  const showing = (f: ReturnType<typeof browser>, displayed: string) => ((command: string, args: string[]) => {
    const r = f.exec(command, args);
    // After Send the page shows the delivered prompt with its own whitespace.
    if (args[0] === "click") f.state.messages = [displayed];
    return r;
  }) as never;

  it("confirms a delivered request whose displayed text lost blank lines or gained link line breaks", () => {
    const f = browser();
    const r = reviewSend({ ...options(f), message: msg, exec: showing(f, "Review PR #1 (\nhttps://example.com/pull/1\n)\nSecond paragraph.") });
    expect(r).toMatchObject({ ok: true, submission: "confirmed" });
    expect(JSON.parse(readFileSync(sendStatePaths(stateDir, "p").record, "utf8"))).toMatchObject({ state: "sent", looseHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
  });

  it("does not confirm a different request, even with matching shape", () => {
    const f = browser();
    expect(reviewSend({ ...options(f), message: msg, exec: showing(f, "Review PR #2 (\nhttps://example.com/pull/2\n)\nSecond paragraph.") })).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED" });
  });
});

describe("structured submitted-user evidence", () => {
  it("reads the prompt in ChatGPT's virtualized-turn layout and ignores the assistant response", () => {
    const dom = new JSDOM('<main><div data-virtualized-turn=""><div data-turn-key="t1"><div data-talvt-turn-state="complete"><h4 data-conversation-role="user">You said:</h4><div data-accepted-prompt-id="t1"><div class="whitespace-pre-wrap">review\nhead</div></div><div data-chatgpt-assistant-response="">ChatGPT said: fine</div></div></div></div></main>');
    expect(submittedUserMessages(dom.window.document)).toEqual(["review\nhead"]);
    dom.window.close();
    const turn = new JSDOM('<main><div data-virtualized-turn="" style="contain: size"></div></main>');
    expect(submittedUserMessages(turn.window.document)).toEqual([]);
    turn.window.close();
    const header = new JSDOM('<header><div class="truncate">request title</div></header><main></main>');
    expect(submittedUserMessages(header.window.document)).toEqual([]);
    header.window.close();
  });

  it("does not count nested bubble selectors or assistant text as additional user messages", () => {
    const dom = new JSDOM('<main><div data-message-author-role="user"><div data-user-message-bubble="true"><div class="whitespace-pre-wrap">review\nhead</div></div></div><div data-message-author-role="assistant">not user</div></main>');
    expect(submittedUserMessages(dom.window.document)).toEqual(["review\nhead"]);
    dom.window.close();
  });

  it("supports the user-bubble layout and does not use unstructured page text as evidence", () => {
    const dom = new JSDOM('<main>You said: old text<div data-user-message-bubble="true">request</div></main>');
    expect(submittedUserMessages(dom.window.document)).toEqual(["request"]);
    dom.window.document.querySelector("main")!.innerHTML = "You said: request";
    expect(submittedUserMessages(dom.window.document)).toEqual([]);
    dom.window.close();
  });
});

describe("send evidence when the page is not ready or the click fails", () => {
  it("refuses a disabled Send before clicking and says why nothing was sent", () => {
    const f = browser();
    (f.state as unknown as { sendDisabled: boolean }).sendDisabled = true;
    const r = reviewSend(options(f));
    expect(r).toMatchObject({ ok: false, code: "SEND_DISABLED" });
    expect(JSON.stringify(r)).toContain("nothing was clicked, so nothing was sent");
    expect(f.state.clicks).toBe(0);
    // The draft is filled first, because filling is what normally enables Send.
    expect(f.calls.some((a) => a[0] === "fill")).toBe(true);
  });

  it("reports a failed click as unconfirmed, with the draft evidence, and never clicks twice", () => {
    // A first request is never attributed to a conversation after a click error.
    const first = browser(); first.state.afterClickError = "browser_error"; first.state.suppressSubmit = true;
    expect(reviewSend(options(first))).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED", causeCode: "browser_error" });
    expect(first.state.clicks).toBe(1);
    // Once a request is confirmed, a later click error keeps the draft evidence for the operator.
    const f = browser();
    const dir = join(stateDir, "second");
    expect(reviewSend({ ...options(f), stateDir: dir, message: "first" })).toMatchObject({ ok: true, submission: "confirmed" });
    f.state.afterClickError = "browser_error"; f.state.suppressSubmit = true;
    const r = reviewSend({ ...options(f), stateDir: dir, message: "second" });
    expect(r).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED", causeCode: "browser_error", evidence: { clickError: "browser_error", draftMatchesRequest: true } });
    expect(r.detail).toContain("suggests it was not submitted");
    expect(f.state.clicks).toBe(2);
  });

  it("accepts the exact earlier request file to prove a legacy baseline, and still refuses a wrong one", () => {
    const f = browser();
    expect(reviewSend({ ...options(f), message: "first request" })).toMatchObject({ ok: true });
    // Simulate an intent written by an older build: no loose hash, and ChatGPT re-rendered the whitespace.
    const path = sendStatePaths(stateDir, "p").record;
    const record = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...record, looseHash: undefined, looseHashV2: undefined, messageHash: messageHashFor("first request") }));
    f.state.messages = ["first\nrequest"];
    expect(reviewSend({ ...options(f), message: "second request" })).toMatchObject({ ok: false, code: "SEND_PRIOR_INTENT_LEGACY" });
    expect(reviewSend({ ...options(f), message: "second request", priorMessage: "not the first request" })).toMatchObject({ ok: false, code: "SEND_PRIOR_INTENT_LEGACY" });
    expect(reviewSend({ ...options(f), message: "second request", priorMessage: "first request" })).toMatchObject({ ok: true });
  });
});

describe("submission identity is not weakened (PR #38 review 3)", () => {
  it("never treats a whitespace-only difference between different words or numbers as the same request", () => {
    const pairs: Array<[string, string]> = [["Review issue 12 34", "Review issue 1234"], ["Review a b", "Review ab"], ["x = 1 2", "x = 12"], ["- Do not merge", "- Donotmerge"], ["Check access token", "Check accesstoken"]];
    for (const [i, [sent, shown]] of pairs.entries()) {
      const f = browser();
      const exec = ((command: string, args: string[]) => {
        const r = f.exec(command, args);
        if (args[0] === "click") f.state.messages = [shown];
        return r;
      }) as never;
      expect(reviewSend({ ...options(f), stateDir: join(stateDir, `case-${i}`), message: sent, exec })).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED" });
    }
  });

  it("still confirms renderer-only formatting changes around links and paragraph breaks", () => {
    const f = browser();
    const exec = ((command: string, args: string[]) => {
      const r = f.exec(command, args);
      if (args[0] === "click") f.state.messages = ["Review PR #1 (\nhttps://example.com/pull/1\n)\nSecond paragraph."];
      return r;
    }) as never;
    expect(reviewSend({ ...options(f), message: "Review PR #1 (https://example.com/pull/1)\n\nSecond paragraph.", exec })).toMatchObject({ ok: true, submission: "confirmed" });
  });

  it("refuses to attribute a first request whose recorded intent did not start on the project landing page", () => {
    const f = browser();
    const dir = join(stateDir, "landing");
    expect(reviewSend({ ...options(f), stateDir: dir, message: "review" })).toMatchObject({ ok: true });
    // Rewrite the intent as if it had been recorded from a conversation page instead of the landing page.
    const path = sendStatePaths(dir, "p").record;
    const record = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...record, state: "attempted", url: CHAT, sentUrl: undefined }));
    const r = reviewReconcile({ ...options(f), stateDir: dir, message: "review" });
    expect(r).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED" });
    expect(JSON.stringify(r)).toContain("landing page");
  });

  it("fails closed when a click error lands on an existing conversation with the same request (first send)", () => {
    const f = browser();
    const base = f.exec;
    const exec = ((command: string, args: string[]) => {
      // The click fails and the page navigates to an older conversation that already holds this exact text.
      if (args[0] === "click") { f.state.clicks += 1; f.state.messages = ["review"]; f.state.url = CHAT; return { status: 1, stdout: "", stderr: "click failed" }; }
      return base(command, args);
    }) as never;
    const r = reviewSend({ ...options(f), exec });
    expect(r).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED" });
    // The click errored, so no conversation is attributed: the page url is reported, not claimed as the chat.
    expect(r.code).toBe("SEND_UNCONFIRMED");
    expect(f.state.clicks).toBe(1);
    expect(JSON.parse(readFileSync(sendStatePaths(stateDir, "p").record, "utf8"))).toMatchObject({ state: "attempted" });
  });
});

describe("prompt entries carry a stable id", () => {
  it("finds the id on the prompt container or an enclosing turn, for both layouts", () => {
    // Current layout: the prompt container carries the id; an enclosing turn id is used if it does not.
    const turn = new JSDOM('<main><div data-accepted-prompt-id="msg-2"><div class="whitespace-pre-wrap">two</div></div><div data-turn-key="t1" data-message-id="msg-1"><div data-accepted-prompt-id=""><div class="whitespace-pre-wrap">one</div></div></div></main>');
    expect(submittedPromptEntries(turn.window.document)).toEqual([{ id: "msg-2", text: "two" }, { id: "msg-1", text: "one" }]);
    turn.window.close();
    const older = new JSDOM('<main><div data-message-id="m1"><div data-message-author-role="user"><div class="whitespace-pre-wrap">one</div></div></div></main>');
    expect(submittedPromptEntries(older.window.document)).toEqual([{ id: "m1", text: "one" }]);
    older.window.close();
    const bare = new JSDOM('<main><div data-message-author-role="user"><div class="whitespace-pre-wrap">x</div></div></main>');
    expect(submittedPromptEntries(bare.window.document)).toEqual([{ id: null, text: "x" }]);
    bare.window.close();
  });
});

describe("virtualized conversations", () => {
  it("uses the stable per-message id, not a rendered count, to prove a new submission", () => {
    const f = browser();
    const dir = join(stateDir, "virt");
    f.state.renderWindow = 1;  // a long conversation that renders only its newest prompt
    expect(reviewSend({ ...options(f), stateDir: dir, message: "the first review request" })).toMatchObject({ ok: true, submission: "confirmed" });
    // The rendered window keeps only the newest prompt, so the count never grows; the id does.
    expect(reviewSend({ ...options(f), stateDir: dir, message: "a follow-up review request" })).toMatchObject({ ok: true, submission: "confirmed" });
    expect(JSON.parse(readFileSync(sendStatePaths(dir, "p").record, "utf8"))).toMatchObject({ state: "sent" });
  });

  it("still refuses when the rendered newest prompt is not the recorded one", () => {
    const f = browser();
    const dir = join(stateDir, "virt2");
    f.state.renderWindow = 1;
    expect(reviewSend({ ...options(f), stateDir: dir, message: "the first review request" })).toMatchObject({ ok: true });
    f.state.messages = ["a different request"];
    expect(reviewRead({ repoRoot: "/repo", pageId: "p", exec: f.exec, stateDir: dir })).toMatchObject({ ok: false, code: "READ_NOT_THE_RECORDED_REQUEST" });
  });
});

describe("whitespace-insensitive confirmation for the current ChatGPT rendering", () => {
  const msg = "Review PR #1 (https://example.com/pull/1)\n\nSecond paragraph.";
  const showing = (f: ReturnType<typeof browser>, displayed: string) => ((command: string, args: string[]) => {
    const r = f.exec(command, args);
    // After Send the page shows the delivered prompt with its own whitespace.
    if (args[0] === "click") f.state.messages = [displayed];
    return r;
  }) as never;

  it("confirms a delivered request whose displayed text lost blank lines or gained link line breaks", () => {
    const f = browser();
    const r = reviewSend({ ...options(f), message: msg, exec: showing(f, "Review PR #1 (\nhttps://example.com/pull/1\n)\nSecond paragraph.") });
    expect(r).toMatchObject({ ok: true, submission: "confirmed" });
    expect(JSON.parse(readFileSync(sendStatePaths(stateDir, "p").record, "utf8"))).toMatchObject({ state: "sent", looseHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
  });

  it("does not confirm a different request, even with matching shape", () => {
    const f = browser();
    expect(reviewSend({ ...options(f), message: msg, exec: showing(f, "Review PR #2 (\nhttps://example.com/pull/2\n)\nSecond paragraph.") })).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED" });
  });
});

describe("structured submitted-user evidence", () => {
  it("reads the prompt in ChatGPT's virtualized-turn layout and ignores the assistant response", () => {
    const dom = new JSDOM('<main><div data-virtualized-turn=""><div data-turn-key="t1"><div data-talvt-turn-state="complete"><h4 data-conversation-role="user">You said:</h4><div data-accepted-prompt-id="t1"><div class="whitespace-pre-wrap">review\nhead</div></div><div data-chatgpt-assistant-response="">ChatGPT said: fine</div></div></div></div></main>');
    expect(submittedUserMessages(dom.window.document)).toEqual(["review\nhead"]);
    dom.window.close();
    const turn = new JSDOM('<main><div data-virtualized-turn="" style="contain: size"></div></main>');
    expect(submittedUserMessages(turn.window.document)).toEqual([]);
    turn.window.close();
    const header = new JSDOM('<header><div class="truncate">request title</div></header><main></main>');
    expect(submittedUserMessages(header.window.document)).toEqual([]);
    header.window.close();
  });

  it("does not count nested bubble selectors or assistant text as additional user messages", () => {
    const dom = new JSDOM('<main><div data-message-author-role="user"><div data-user-message-bubble="true"><div class="whitespace-pre-wrap">review\nhead</div></div></div><div data-message-author-role="assistant">not user</div></main>');
    expect(submittedUserMessages(dom.window.document)).toEqual(["review\nhead"]);
    dom.window.close();
  });

  it("supports the user-bubble layout and does not use unstructured page text as evidence", () => {
    const dom = new JSDOM('<main>You said: old text<div data-user-message-bubble="true">request</div></main>');
    expect(submittedUserMessages(dom.window.document)).toEqual(["request"]);
    dom.window.document.querySelector("main")!.innerHTML = "You said: request";
    expect(submittedUserMessages(dom.window.document)).toEqual([]);
    dom.window.close();
  });
});

describe("send evidence when the page is not ready or the click fails", () => {
  it("refuses a disabled Send before clicking and says why nothing was sent", () => {
    const f = browser();
    (f.state as unknown as { sendDisabled: boolean }).sendDisabled = true;
    const r = reviewSend(options(f));
    expect(r).toMatchObject({ ok: false, code: "SEND_DISABLED" });
    expect(JSON.stringify(r)).toContain("nothing was clicked, so nothing was sent");
    expect(f.state.clicks).toBe(0);
    // The draft is filled first, because filling is what normally enables Send.
    expect(f.calls.some((a) => a[0] === "fill")).toBe(true);
  });

  it("reports a failed click as unconfirmed, with the draft evidence, and never clicks twice", () => {
    // A first request is never attributed to a conversation after a click error.
    const first = browser(); first.state.afterClickError = "browser_error"; first.state.suppressSubmit = true;
    expect(reviewSend(options(first))).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED", causeCode: "browser_error" });
    expect(first.state.clicks).toBe(1);
    // Once a request is confirmed, a later click error keeps the draft evidence for the operator.
    const f = browser();
    const dir = join(stateDir, "second");
    expect(reviewSend({ ...options(f), stateDir: dir, message: "first" })).toMatchObject({ ok: true, submission: "confirmed" });
    f.state.afterClickError = "browser_error"; f.state.suppressSubmit = true;
    const r = reviewSend({ ...options(f), stateDir: dir, message: "second" });
    expect(r).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED", causeCode: "browser_error", evidence: { clickError: "browser_error", draftMatchesRequest: true } });
    expect(r.detail).toContain("suggests it was not submitted");
    expect(f.state.clicks).toBe(2);
  });

  it("accepts the exact earlier request file to prove a legacy baseline, and still refuses a wrong one", () => {
    const f = browser();
    expect(reviewSend({ ...options(f), message: "first request" })).toMatchObject({ ok: true });
    // Simulate an intent written by an older build: no loose hash, and ChatGPT re-rendered the whitespace.
    const path = sendStatePaths(stateDir, "p").record;
    const record = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...record, looseHash: undefined, looseHashV2: undefined, messageHash: messageHashFor("first request") }));
    f.state.messages = ["first\nrequest"];
    expect(reviewSend({ ...options(f), message: "second request" })).toMatchObject({ ok: false, code: "SEND_PRIOR_INTENT_LEGACY" });
    expect(reviewSend({ ...options(f), message: "second request", priorMessage: "not the first request" })).toMatchObject({ ok: false, code: "SEND_PRIOR_INTENT_LEGACY" });
    expect(reviewSend({ ...options(f), message: "second request", priorMessage: "first request" })).toMatchObject({ ok: true });
  });
});

describe("submission identity is not weakened (PR #38 review 3)", () => {
  it("never treats a whitespace-only difference between different words or numbers as the same request", () => {
    const pairs: Array<[string, string]> = [["Review issue 12 34", "Review issue 1234"], ["Review a b", "Review ab"], ["x = 1 2", "x = 12"], ["- Do not merge", "- Donotmerge"], ["Check access token", "Check accesstoken"]];
    for (const [i, [sent, shown]] of pairs.entries()) {
      const f = browser();
      const exec = ((command: string, args: string[]) => {
        const r = f.exec(command, args);
        if (args[0] === "click") f.state.messages = [shown];
        return r;
      }) as never;
      expect(reviewSend({ ...options(f), stateDir: join(stateDir, `case-${i}`), message: sent, exec })).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED" });
    }
  });

  it("still confirms renderer-only formatting changes around links and paragraph breaks", () => {
    const f = browser();
    const exec = ((command: string, args: string[]) => {
      const r = f.exec(command, args);
      if (args[0] === "click") f.state.messages = ["Review PR #1 (\nhttps://example.com/pull/1\n)\nSecond paragraph."];
      return r;
    }) as never;
    expect(reviewSend({ ...options(f), message: "Review PR #1 (https://example.com/pull/1)\n\nSecond paragraph.", exec })).toMatchObject({ ok: true, submission: "confirmed" });
  });

  it("refuses to attribute a first request whose recorded intent did not start on the project landing page", () => {
    const f = browser();
    const dir = join(stateDir, "landing");
    expect(reviewSend({ ...options(f), stateDir: dir, message: "review" })).toMatchObject({ ok: true });
    // Rewrite the intent as if it had been recorded from a conversation page instead of the landing page.
    const path = sendStatePaths(dir, "p").record;
    const record = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...record, state: "attempted", url: CHAT, sentUrl: undefined }));
    const r = reviewReconcile({ ...options(f), stateDir: dir, message: "review" });
    expect(r).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED" });
    expect(JSON.stringify(r)).toContain("landing page");
  });

  it("fails closed when a click error lands on an existing conversation with the same request (first send)", () => {
    const f = browser();
    const base = f.exec;
    const exec = ((command: string, args: string[]) => {
      // The click fails and the page navigates to an older conversation that already holds this exact text.
      if (args[0] === "click") { f.state.clicks += 1; f.state.messages = ["review"]; f.state.url = CHAT; return { status: 1, stdout: "", stderr: "click failed" }; }
      return base(command, args);
    }) as never;
    const r = reviewSend({ ...options(f), exec });
    expect(r).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED" });
    // The click errored, so no conversation is attributed: the page url is reported, not claimed as the chat.
    expect(r.code).toBe("SEND_UNCONFIRMED");
    expect(f.state.clicks).toBe(1);
    expect(JSON.parse(readFileSync(sendStatePaths(stateDir, "p").record, "utf8"))).toMatchObject({ state: "attempted" });
  });
});

describe("prompt entries carry a stable id", () => {
  it("finds the id on the prompt container or an enclosing turn, for both layouts", () => {
    // Current layout: the prompt container carries the id; an enclosing turn id is used if it does not.
    const turn = new JSDOM('<main><div data-accepted-prompt-id="msg-2"><div class="whitespace-pre-wrap">two</div></div><div data-turn-key="t1" data-message-id="msg-1"><div data-accepted-prompt-id=""><div class="whitespace-pre-wrap">one</div></div></div></main>');
    expect(submittedPromptEntries(turn.window.document)).toEqual([{ id: "msg-2", text: "two" }, { id: "msg-1", text: "one" }]);
    turn.window.close();
    const older = new JSDOM('<main><div data-message-id="m1"><div data-message-author-role="user"><div class="whitespace-pre-wrap">one</div></div></div></main>');
    expect(submittedPromptEntries(older.window.document)).toEqual([{ id: "m1", text: "one" }]);
    older.window.close();
    const bare = new JSDOM('<main><div data-message-author-role="user"><div class="whitespace-pre-wrap">x</div></div></main>');
    expect(submittedPromptEntries(bare.window.document)).toEqual([{ id: null, text: "x" }]);
    bare.window.close();
  });
});

describe("whitespace-insensitive confirmation for the current ChatGPT rendering", () => {
  const msg = "Review PR #1 (https://example.com/pull/1)\n\nSecond paragraph.";
  const showing = (f: ReturnType<typeof browser>, displayed: string) => ((command: string, args: string[]) => {
    const r = f.exec(command, args);
    // After Send the page shows the delivered prompt with its own whitespace.
    if (args[0] === "click") f.state.messages = [displayed];
    return r;
  }) as never;

  it("confirms a delivered request whose displayed text lost blank lines or gained link line breaks", () => {
    const f = browser();
    const r = reviewSend({ ...options(f), message: msg, exec: showing(f, "Review PR #1 (\nhttps://example.com/pull/1\n)\nSecond paragraph.") });
    expect(r).toMatchObject({ ok: true, submission: "confirmed" });
    expect(JSON.parse(readFileSync(sendStatePaths(stateDir, "p").record, "utf8"))).toMatchObject({ state: "sent", looseHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
  });

  it("does not confirm a different request, even with matching shape", () => {
    const f = browser();
    expect(reviewSend({ ...options(f), message: msg, exec: showing(f, "Review PR #2 (\nhttps://example.com/pull/2\n)\nSecond paragraph.") })).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED" });
  });
});

describe("structured submitted-user evidence", () => {
  it("reads the prompt in ChatGPT's virtualized-turn layout and ignores the assistant response", () => {
    const dom = new JSDOM('<main><div data-virtualized-turn=""><div data-turn-key="t1"><div data-talvt-turn-state="complete"><h4 data-conversation-role="user">You said:</h4><div data-accepted-prompt-id="t1"><div class="whitespace-pre-wrap">review\nhead</div></div><div data-chatgpt-assistant-response="">ChatGPT said: fine</div></div></div></div></main>');
    expect(submittedUserMessages(dom.window.document)).toEqual(["review\nhead"]);
    dom.window.close();
    const turn = new JSDOM('<main><div data-virtualized-turn="" style="contain: size"></div></main>');
    expect(submittedUserMessages(turn.window.document)).toEqual([]);
    turn.window.close();
    const header = new JSDOM('<header><div class="truncate">request title</div></header><main></main>');
    expect(submittedUserMessages(header.window.document)).toEqual([]);
    header.window.close();
  });

  it("does not count nested bubble selectors or assistant text as additional user messages", () => {
    const dom = new JSDOM('<main><div data-message-author-role="user"><div data-user-message-bubble="true"><div class="whitespace-pre-wrap">review\nhead</div></div></div><div data-message-author-role="assistant">not user</div></main>');
    expect(submittedUserMessages(dom.window.document)).toEqual(["review\nhead"]);
    dom.window.close();
  });

  it("supports the user-bubble layout and does not use unstructured page text as evidence", () => {
    const dom = new JSDOM('<main>You said: old text<div data-user-message-bubble="true">request</div></main>');
    expect(submittedUserMessages(dom.window.document)).toEqual(["request"]);
    dom.window.document.querySelector("main")!.innerHTML = "You said: request";
    expect(submittedUserMessages(dom.window.document)).toEqual([]);
    dom.window.close();
  });
});

describe("send evidence when the page is not ready or the click fails", () => {
  it("refuses a disabled Send before clicking and says why nothing was sent", () => {
    const f = browser();
    (f.state as unknown as { sendDisabled: boolean }).sendDisabled = true;
    const r = reviewSend(options(f));
    expect(r).toMatchObject({ ok: false, code: "SEND_DISABLED" });
    expect(JSON.stringify(r)).toContain("nothing was clicked, so nothing was sent");
    expect(f.state.clicks).toBe(0);
    // The draft is filled first, because filling is what normally enables Send.
    expect(f.calls.some((a) => a[0] === "fill")).toBe(true);
  });

  it("reports a failed click as unconfirmed, with the draft evidence, and never clicks twice", () => {
    // A first request is never attributed to a conversation after a click error.
    const first = browser(); first.state.afterClickError = "browser_error"; first.state.suppressSubmit = true;
    expect(reviewSend(options(first))).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED", causeCode: "browser_error" });
    expect(first.state.clicks).toBe(1);
    // Once a request is confirmed, a later click error keeps the draft evidence for the operator.
    const f = browser();
    const dir = join(stateDir, "second");
    expect(reviewSend({ ...options(f), stateDir: dir, message: "first" })).toMatchObject({ ok: true, submission: "confirmed" });
    f.state.afterClickError = "browser_error"; f.state.suppressSubmit = true;
    const r = reviewSend({ ...options(f), stateDir: dir, message: "second" });
    expect(r).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED", causeCode: "browser_error", evidence: { clickError: "browser_error", draftMatchesRequest: true } });
    expect(r.detail).toContain("suggests it was not submitted");
    expect(f.state.clicks).toBe(2);
  });

  it("accepts the exact earlier request file to prove a legacy baseline, and still refuses a wrong one", () => {
    const f = browser();
    expect(reviewSend({ ...options(f), message: "first request" })).toMatchObject({ ok: true });
    // Simulate an intent written by an older build: no loose hash, and ChatGPT re-rendered the whitespace.
    const path = sendStatePaths(stateDir, "p").record;
    const record = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...record, looseHash: undefined, looseHashV2: undefined, messageHash: messageHashFor("first request") }));
    f.state.messages = ["first\nrequest"];
    expect(reviewSend({ ...options(f), message: "second request" })).toMatchObject({ ok: false, code: "SEND_PRIOR_INTENT_LEGACY" });
    expect(reviewSend({ ...options(f), message: "second request", priorMessage: "not the first request" })).toMatchObject({ ok: false, code: "SEND_PRIOR_INTENT_LEGACY" });
    expect(reviewSend({ ...options(f), message: "second request", priorMessage: "first request" })).toMatchObject({ ok: true });
  });
});

describe("submission identity is not weakened (PR #38 review 3)", () => {
  it("never treats a whitespace-only difference between different words or numbers as the same request", () => {
    const pairs: Array<[string, string]> = [["Review issue 12 34", "Review issue 1234"], ["Review a b", "Review ab"], ["x = 1 2", "x = 12"], ["- Do not merge", "- Donotmerge"], ["Check access token", "Check accesstoken"]];
    for (const [i, [sent, shown]] of pairs.entries()) {
      const f = browser();
      const exec = ((command: string, args: string[]) => {
        const r = f.exec(command, args);
        if (args[0] === "click") f.state.messages = [shown];
        return r;
      }) as never;
      expect(reviewSend({ ...options(f), stateDir: join(stateDir, `case-${i}`), message: sent, exec })).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED" });
    }
  });

  it("still confirms renderer-only formatting changes around links and paragraph breaks", () => {
    const f = browser();
    const exec = ((command: string, args: string[]) => {
      const r = f.exec(command, args);
      if (args[0] === "click") f.state.messages = ["Review PR #1 (\nhttps://example.com/pull/1\n)\nSecond paragraph."];
      return r;
    }) as never;
    expect(reviewSend({ ...options(f), message: "Review PR #1 (https://example.com/pull/1)\n\nSecond paragraph.", exec })).toMatchObject({ ok: true, submission: "confirmed" });
  });

  it("refuses to attribute a first request whose recorded intent did not start on the project landing page", () => {
    const f = browser();
    const dir = join(stateDir, "landing");
    expect(reviewSend({ ...options(f), stateDir: dir, message: "review" })).toMatchObject({ ok: true });
    // Rewrite the intent as if it had been recorded from a conversation page instead of the landing page.
    const path = sendStatePaths(dir, "p").record;
    const record = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...record, state: "attempted", url: CHAT, sentUrl: undefined }));
    const r = reviewReconcile({ ...options(f), stateDir: dir, message: "review" });
    expect(r).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED" });
    expect(JSON.stringify(r)).toContain("landing page");
  });

  it("fails closed when a click error lands on an existing conversation with the same request (first send)", () => {
    const f = browser();
    const base = f.exec;
    const exec = ((command: string, args: string[]) => {
      // The click fails and the page navigates to an older conversation that already holds this exact text.
      if (args[0] === "click") { f.state.clicks += 1; f.state.messages = ["review"]; f.state.url = CHAT; return { status: 1, stdout: "", stderr: "click failed" }; }
      return base(command, args);
    }) as never;
    const r = reviewSend({ ...options(f), exec });
    expect(r).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED" });
    // The click errored, so no conversation is attributed: the page url is reported, not claimed as the chat.
    expect(r.code).toBe("SEND_UNCONFIRMED");
    expect(f.state.clicks).toBe(1);
    expect(JSON.parse(readFileSync(sendStatePaths(stateDir, "p").record, "utf8"))).toMatchObject({ state: "attempted" });
  });
});

describe("prompt entries carry a stable id", () => {
  it("finds the id on the prompt container or an enclosing turn, for both layouts", () => {
    // Current layout: the prompt container carries the id; an enclosing turn id is used if it does not.
    const turn = new JSDOM('<main><div data-accepted-prompt-id="msg-2"><div class="whitespace-pre-wrap">two</div></div><div data-turn-key="t1" data-message-id="msg-1"><div data-accepted-prompt-id=""><div class="whitespace-pre-wrap">one</div></div></div></main>');
    expect(submittedPromptEntries(turn.window.document)).toEqual([{ id: "msg-2", text: "two" }, { id: "msg-1", text: "one" }]);
    turn.window.close();
    const older = new JSDOM('<main><div data-message-id="m1"><div data-message-author-role="user"><div class="whitespace-pre-wrap">one</div></div></div></main>');
    expect(submittedPromptEntries(older.window.document)).toEqual([{ id: "m1", text: "one" }]);
    older.window.close();
    const bare = new JSDOM('<main><div data-message-author-role="user"><div class="whitespace-pre-wrap">x</div></div></main>');
    expect(submittedPromptEntries(bare.window.document)).toEqual([{ id: null, text: "x" }]);
    bare.window.close();
  });
});

describe("whitespace-insensitive confirmation for the current ChatGPT rendering", () => {
  const msg = "Review PR #1 (https://example.com/pull/1)\n\nSecond paragraph.";
  const showing = (f: ReturnType<typeof browser>, displayed: string) => ((command: string, args: string[]) => {
    const r = f.exec(command, args);
    // After Send the page shows the delivered prompt with its own whitespace.
    if (args[0] === "click") f.state.messages = [displayed];
    return r;
  }) as never;

  it("confirms a delivered request whose displayed text lost blank lines or gained link line breaks", () => {
    const f = browser();
    const r = reviewSend({ ...options(f), message: msg, exec: showing(f, "Review PR #1 (\nhttps://example.com/pull/1\n)\nSecond paragraph.") });
    expect(r).toMatchObject({ ok: true, submission: "confirmed" });
    expect(JSON.parse(readFileSync(sendStatePaths(stateDir, "p").record, "utf8"))).toMatchObject({ state: "sent", looseHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
  });

  it("does not confirm a different request, even with matching shape", () => {
    const f = browser();
    expect(reviewSend({ ...options(f), message: msg, exec: showing(f, "Review PR #2 (\nhttps://example.com/pull/2\n)\nSecond paragraph.") })).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED" });
  });
});

describe("structured submitted-user evidence", () => {
  it("reads the prompt in ChatGPT's virtualized-turn layout and ignores the assistant response", () => {
    const dom = new JSDOM('<main><div data-virtualized-turn=""><div data-turn-key="t1"><div data-talvt-turn-state="complete"><h4 data-conversation-role="user">You said:</h4><div data-accepted-prompt-id="t1"><div class="whitespace-pre-wrap">review\nhead</div></div><div data-chatgpt-assistant-response="">ChatGPT said: fine</div></div></div></div></main>');
    expect(submittedUserMessages(dom.window.document)).toEqual(["review\nhead"]);
    dom.window.close();
    const turn = new JSDOM('<main><div data-virtualized-turn="" style="contain: size"></div></main>');
    expect(submittedUserMessages(turn.window.document)).toEqual([]);
    turn.window.close();
    const header = new JSDOM('<header><div class="truncate">request title</div></header><main></main>');
    expect(submittedUserMessages(header.window.document)).toEqual([]);
    header.window.close();
  });

  it("does not count nested bubble selectors or assistant text as additional user messages", () => {
    const dom = new JSDOM('<main><div data-message-author-role="user"><div data-user-message-bubble="true"><div class="whitespace-pre-wrap">review\nhead</div></div></div><div data-message-author-role="assistant">not user</div></main>');
    expect(submittedUserMessages(dom.window.document)).toEqual(["review\nhead"]);
    dom.window.close();
  });

  it("supports the user-bubble layout and does not use unstructured page text as evidence", () => {
    const dom = new JSDOM('<main>You said: old text<div data-user-message-bubble="true">request</div></main>');
    expect(submittedUserMessages(dom.window.document)).toEqual(["request"]);
    dom.window.document.querySelector("main")!.innerHTML = "You said: request";
    expect(submittedUserMessages(dom.window.document)).toEqual([]);
    dom.window.close();
  });
});

describe("send evidence when the page is not ready or the click fails", () => {
  it("refuses a disabled Send before clicking and says why nothing was sent", () => {
    const f = browser();
    (f.state as unknown as { sendDisabled: boolean }).sendDisabled = true;
    const r = reviewSend(options(f));
    expect(r).toMatchObject({ ok: false, code: "SEND_DISABLED" });
    expect(JSON.stringify(r)).toContain("nothing was clicked, so nothing was sent");
    expect(f.state.clicks).toBe(0);
    // The draft is filled first, because filling is what normally enables Send.
    expect(f.calls.some((a) => a[0] === "fill")).toBe(true);
  });

  it("reports a failed click as unconfirmed, with the draft evidence, and never clicks twice", () => {
    // A first request is never attributed to a conversation after a click error.
    const first = browser(); first.state.afterClickError = "browser_error"; first.state.suppressSubmit = true;
    expect(reviewSend(options(first))).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED", causeCode: "browser_error" });
    expect(first.state.clicks).toBe(1);
    // Once a request is confirmed, a later click error keeps the draft evidence for the operator.
    const f = browser();
    const dir = join(stateDir, "second");
    expect(reviewSend({ ...options(f), stateDir: dir, message: "first" })).toMatchObject({ ok: true, submission: "confirmed" });
    f.state.afterClickError = "browser_error"; f.state.suppressSubmit = true;
    const r = reviewSend({ ...options(f), stateDir: dir, message: "second" });
    expect(r).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED", causeCode: "browser_error", evidence: { clickError: "browser_error", draftMatchesRequest: true } });
    expect(r.detail).toContain("suggests it was not submitted");
    expect(f.state.clicks).toBe(2);
  });

  it("accepts the exact earlier request file to prove a legacy baseline, and still refuses a wrong one", () => {
    const f = browser();
    expect(reviewSend({ ...options(f), message: "first request" })).toMatchObject({ ok: true });
    // Simulate an intent written by an older build: no loose hash, and ChatGPT re-rendered the whitespace.
    const path = sendStatePaths(stateDir, "p").record;
    const record = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...record, looseHash: undefined, looseHashV2: undefined, messageHash: messageHashFor("first request") }));
    f.state.messages = ["first\nrequest"];
    expect(reviewSend({ ...options(f), message: "second request" })).toMatchObject({ ok: false, code: "SEND_PRIOR_INTENT_LEGACY" });
    expect(reviewSend({ ...options(f), message: "second request", priorMessage: "not the first request" })).toMatchObject({ ok: false, code: "SEND_PRIOR_INTENT_LEGACY" });
    expect(reviewSend({ ...options(f), message: "second request", priorMessage: "first request" })).toMatchObject({ ok: true });
  });
});

describe("submission identity is not weakened (PR #38 review 3)", () => {
  it("never treats a whitespace-only difference between different words or numbers as the same request", () => {
    const pairs: Array<[string, string]> = [["Review issue 12 34", "Review issue 1234"], ["Review a b", "Review ab"], ["x = 1 2", "x = 12"], ["- Do not merge", "- Donotmerge"], ["Check access token", "Check accesstoken"]];
    for (const [i, [sent, shown]] of pairs.entries()) {
      const f = browser();
      const exec = ((command: string, args: string[]) => {
        const r = f.exec(command, args);
        if (args[0] === "click") f.state.messages = [shown];
        return r;
      }) as never;
      expect(reviewSend({ ...options(f), stateDir: join(stateDir, `case-${i}`), message: sent, exec })).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED" });
    }
  });

  it("still confirms renderer-only formatting changes around links and paragraph breaks", () => {
    const f = browser();
    const exec = ((command: string, args: string[]) => {
      const r = f.exec(command, args);
      if (args[0] === "click") f.state.messages = ["Review PR #1 (\nhttps://example.com/pull/1\n)\nSecond paragraph."];
      return r;
    }) as never;
    expect(reviewSend({ ...options(f), message: "Review PR #1 (https://example.com/pull/1)\n\nSecond paragraph.", exec })).toMatchObject({ ok: true, submission: "confirmed" });
  });

  it("refuses to attribute a first request whose recorded intent did not start on the project landing page", () => {
    const f = browser();
    const dir = join(stateDir, "landing");
    expect(reviewSend({ ...options(f), stateDir: dir, message: "review" })).toMatchObject({ ok: true });
    // Rewrite the intent as if it had been recorded from a conversation page instead of the landing page.
    const path = sendStatePaths(dir, "p").record;
    const record = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...record, state: "attempted", url: CHAT, sentUrl: undefined }));
    const r = reviewReconcile({ ...options(f), stateDir: dir, message: "review" });
    expect(r).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED" });
    expect(JSON.stringify(r)).toContain("landing page");
  });

  it("fails closed when a click error lands on an existing conversation with the same request (first send)", () => {
    const f = browser();
    const base = f.exec;
    const exec = ((command: string, args: string[]) => {
      // The click fails and the page navigates to an older conversation that already holds this exact text.
      if (args[0] === "click") { f.state.clicks += 1; f.state.messages = ["review"]; f.state.url = CHAT; return { status: 1, stdout: "", stderr: "click failed" }; }
      return base(command, args);
    }) as never;
    const r = reviewSend({ ...options(f), exec });
    expect(r).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED" });
    // The click errored, so no conversation is attributed: the page url is reported, not claimed as the chat.
    expect(r.code).toBe("SEND_UNCONFIRMED");
    expect(f.state.clicks).toBe(1);
    expect(JSON.parse(readFileSync(sendStatePaths(stateDir, "p").record, "utf8"))).toMatchObject({ state: "attempted" });
  });
});

describe("prompt entries carry a stable id", () => {
  it("finds the id on the prompt container or an enclosing turn, for both layouts", () => {
    // Current layout: the prompt container carries the id; an enclosing turn id is used if it does not.
    const turn = new JSDOM('<main><div data-accepted-prompt-id="msg-2"><div class="whitespace-pre-wrap">two</div></div><div data-turn-key="t1" data-message-id="msg-1"><div data-accepted-prompt-id=""><div class="whitespace-pre-wrap">one</div></div></div></main>');
    expect(submittedPromptEntries(turn.window.document)).toEqual([{ id: "msg-2", text: "two" }, { id: "msg-1", text: "one" }]);
    turn.window.close();
    const older = new JSDOM('<main><div data-message-id="m1"><div data-message-author-role="user"><div class="whitespace-pre-wrap">one</div></div></div></main>');
    expect(submittedPromptEntries(older.window.document)).toEqual([{ id: "m1", text: "one" }]);
    older.window.close();
    const bare = new JSDOM('<main><div data-message-author-role="user"><div class="whitespace-pre-wrap">x</div></div></main>');
    expect(submittedPromptEntries(bare.window.document)).toEqual([{ id: null, text: "x" }]);
    bare.window.close();
  });
});

describe("placeholder conversation ids", () => {
  it("confirms after the placeholder is replaced by the real conversation id, but only with matching prompt evidence", () => {
    useFixtureConfig({ review: { projectId: "g-p-6a3f627992648191a41d0b2097584655", projectName: "Campsty", allowOutsideProject: true } });
    const f = browser();
    // An outside chat: the click lands on the placeholder URL, then the page settles on a real conversation id.
    f.state.url = "https://chatgpt.com/";
    f.state.sentUrl = "https://chatgpt.com/c/local-chatgpt%3Aabc-1";
    const dir = join(stateDir, "placeholder");
    expect(reviewSend({ ...options(f), stateDir: dir })).toMatchObject({ ok: true, submission: "confirmed" });
    const record = JSON.parse(readFileSync(sendStatePaths(dir, "p").record, "utf8"));
    expect(isPlaceholderConversation(record.sentUrl)).toBe(true);
    const settled = "https://chatgpt.com/c/real-1234";
    f.state.url = settled;
    expect(reviewReconcile({ ...options(f), stateDir: dir })).toMatchObject({ ok: true, url: settled });
    // The placeholder is not accepted without the request still being the last submitted prompt.
    f.state.messages = ["something else"];
    expect(reviewReconcile({ ...options(f), stateDir: dir })).toMatchObject({ ok: false, code: "SEND_UNCONFIRMED" });
  });
});

describe("read binding and readiness (review of 457bb6c)", () => {
  it("refuses a reply from a different permitted conversation than the recorded send", () => {
    const f = browser();
    const dir = join(stateDir, "bind");
    expect(reviewSend({ ...options(f), stateDir: dir })).toMatchObject({ ok: true, submission: "confirmed" });
    // The page is navigated to another conversation of the same project: the reply there is not this review.
    f.state.url = "https://chatgpt.com/g/g-p-6a3f627992648191a41d0b2097584655-campsty/c/other-chat-9999";
    expect(reviewRead({ repoRoot: "/repo", pageId: "p", exec: f.exec, stateDir: dir })).toMatchObject({ ok: false, code: "READ_WRONG_CONVERSATION" });
  });

  it("refuses to read when no confirmed send is recorded", () => {
    const f = browser();
    expect(reviewRead({ repoRoot: "/repo", pageId: "p", exec: f.exec, stateDir: join(stateDir, "none") })).toMatchObject({ ok: false, code: "READ_NOT_BOUND" });
  });

});

describe("click persistence and read attribution (review of 9fc26ed)", () => {
  it("records the click outcome before reconciling, and refuses a stale verdict", () => {
    const f = browser();
    const dir = join(stateDir, "click");
    expect(reviewSend({ ...options(f), stateDir: dir })).toMatchObject({ ok: true, submission: "confirmed" });
    expect(JSON.parse(readFileSync(sendStatePaths(dir, "p").record, "utf8"))).toMatchObject({ state: "sent" });
    // A reply from the same conversation but for a different last prompt is not this review.
    f.state.messages = ["some other request"];
    expect(reviewRead({ repoRoot: "/repo", pageId: "p", exec: f.exec, stateDir: dir })).toMatchObject({ ok: false, code: "READ_NOT_THE_RECORDED_REQUEST" });
  });

  it("stops when the click outcome cannot be recorded, even though the click happened", () => {
    const f = browser();
    const dir = join(stateDir, "late-failure");
    const record = sendStatePaths(dir, "p").record;
    const base = f.exec;
    const exec = ((command: string, args: string[], cwd: string) => {
      const r = base(command, args, cwd);
      // Let the pre-click intent write succeed, then make the post-click write fail: the record path becomes a
      // directory, so the rename inside the second write cannot succeed.
      if (args[0] === "click") { rmSync(record, { force: true }); mkdirSync(record, { recursive: true }); }
      return r;
    }) as never;
    const r = reviewSend({ ...options(f), stateDir: dir, exec });
    expect(r).toMatchObject({ ok: false, code: "SEND_STATE_UNAVAILABLE" });
    expect(f.state.clicks).toBe(1);
  });
});
