import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCommand as auto } from "../src/auto/cli.mjs";
import { defaultStateDir } from "../src/auto/state.mjs";
import { main as orca } from "../src/orca/cli.mjs";
import { compareAndClearDraft, composerDraftText, exactDraftText } from "../src/orca/review-browser.mjs";
import { listDraftRequests } from "../src/orca/review-draft-state.mjs";
import { messageHash, sendStatePaths } from "../src/orca/review-send-state.mjs";
import { useFixtureConfig } from "./fixtures/config.mjs";

const session = "12345678-1234-1234-1234-123456789abc";
const owner = `orca_session_id:${session}`;
const dispatch = "ctx_original";
const resource = ["--resource", "review-browser"];
const first = ["--issue", "1", "--owner", owner, "--run", "first"];
const second = ["--issue", "2", "--owner", "successor", "--run", "second"];
const take = (who: string[]) => [...resource, ...who, "--host", "local", "--operation", "review", ...(who === first ? ["--dispatch", dispatch] : [])];
const endpoint = `structured:${session}`;
const host = { kind: "desktop", id: "fake-desktop" };
const request = "Repository owner/repo, PR 62\nPlease inspect its exact head.";
const hash = messageHash(request);
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "review-clear-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); useFixtureConfig(); });

function fixture() {
  const config = useFixtureConfig({ resources: { requireReviewGrant: false } }, root);
  const url = `https://chatgpt.com/g/${config.review.projectId}/project`;
  const dom = new JSDOM('<textarea id="prompt-textarea"></textarea>', { url, runScripts: "outside-only" });
  const textarea = dom.window.document.querySelector("textarea")!;
  const state = { time: 100_000, dead: false, unproven: false, expireOnProof: false, nextPageId: "p", profile: "review-profile",
    beforeCompare: () => {}, afterCompare: () => {}, clears: 0, submits: 0 };
  const attempt = join(root, "request.txt");
  writeFileSync(attempt, request);
  const ok = (result: unknown) => ({ status: 0, stderr: "", stdout: JSON.stringify({ ok: true, result }) });
  const exec = (command: string, a: string[]) => {
    const flag = (f: string) => a[a.indexOf(f) + 1];
    if (command === "git") return { status: 0, stdout: a.includes("--show-toplevel") ? root + "\n" : `${root}/.git\n`, stderr: "" };
    if (a[0] === "orchestration" && a[1] === "worker-show") {
      expect(flag("--dispatch")).toBe(dispatch);
      expect(flag("--environment")).toBe("local");
      if (state.expireOnProof) state.time += 31 * 60_000;
      const resource = { id: "term", ownerDispatchId: dispatch, endpointIncarnation: endpoint, state: "released", terminalState: "released", releaseState: "released", ownershipState: "released" };
      return ok({ dispatch: { id: dispatch, status: "failed", hostScope: { kind: "local", hostId: "local" } },
        worker: { dispatchId: dispatch, state: "failed", stage: "settled" }, terminalResource: resource,
        projection: { dispatchId: dispatch, host: { kind: "local", id: "local" }, outcome: "failed", resource,
          liveness: { verdict: state.unproven ? "unverifiable" : state.dead ? "exited" : "live" } } });
    }
    if (a[0] === "tab" && a[1] === "list") return ok({ tabs: [{ browserPageId: state.nextPageId, url, browserHost: host, profileId: state.profile }] });
    if (a[0] === "snapshot") return ok({ refs: { e1: { role: "textbox", name: "Ask ChatGPT" }, e2: { role: "button", name: "Send" } } });
    if (a[0] === "fill") { textarea.value = flag("--value"); return ok({}); }
    if (a[0] === "click") { state.submits++; throw new Error("Send was not expected"); }
    if (a[0] === "eval") {
      expect(flag("--expect-url")).toBe(url);
      expect(flag("--page")).toBe(state.nextPageId);
      const script = flag("--expression");
      if (script.includes("submittedPromptEntries")) return ok({ result: "[]" });
      if (script.includes("sendDisabled")) return ok({ result: '{"composerHasLink":true,"sendPresent":true,"sendDisabled":true}' });
      if (script.includes("window.scrollTo")) return ok({ result: "ok" });
      const clear = script.includes("compareAndClearDraft");
      if (clear) state.beforeCompare();
      const result = dom.window.eval(script);
      if (clear) { state.clears++; state.afterCompare(); }
      return ok({ result });
    }
    throw new Error(`Unexpected command ${command} ${a.join(" ")}`);
  };
  const now = () => state.time;
  const run = (args: string[]) => auto(args, { repoRoot: root, now: now(), clock: now, exec });
  const invoke = (command: string, args: string[], token?: number, who = second) => orca([
    command, "--page", state.nextPageId, ...args, ...(token === undefined ? [] : ["--grant-token", String(token), "--grant-issue", who[1], "--grant-owner", who[3], "--grant-run", who[5]]),
  ], { repoRoot: root, exec, now });
  const seed = () => {
    expect(run(["resource-acquire", ...take(first)])).toMatchObject({ code: 0, result: { grant: { token: 1 } } });
    expect(invoke("review-send", ["--message-file", attempt], 1, first)).toMatchObject({ result: { code: "SEND_DISABLED_LINK" } });
    expect(listDraftRequests(defaultStateDir(root))).toMatchObject([{ draftHash: hash, holder: { token: 1, owner, dispatchId: dispatch } }]);
    expect(textarea.value).toBe(request);
  };
  const release = () => expect(run(["resource-release", ...resource, ...first, "--token", "1"]).code).toBe(0);
  const clear = (wanted = hash, token: number | undefined = 2) => invoke("review-clear-draft", ["--expect-url", url, "--draft-hash", wanted], token);
  expect(run(["claim", ...first]).code).toBe(0);
  expect(run(["claim", ...second]).code).toBe(0);
  return { state, textarea, dom, url, run, seed, release, clear, invoke };
}

describe("guarded review draft recovery", () => {
  it.each(["resource-acquire", "resource-reclaim"])("clears under a new live token through %s", (cmd) => {
    const f = fixture(); f.seed(); f.state.dead = true;
    const result = f.run([cmd, ...take(second)]);
    expect(result).toMatchObject({ code: 0, result: { reclaimed: { token: 1 }, grant: { token: 2 }, draftRecovery: { receipts: [{ clearOutcome: "cleared", draftHash: hash }] } } });
    const receipt = JSON.parse(readFileSync(result.result.draftRecovery.receipts[0].auditFile, "utf8"));
    expect(receipt).toMatchObject({ outcome: "cleared", draftHash: hash, holderProof: { status: "dead", dispatchId: dispatch, liveness: "exited", terminalState: "released" }, clearingGrant: { token: 2 } });
    expect(JSON.stringify(receipt)).not.toContain(request.split("\n")[0]);
    expect(f.textarea.value).toBe("");
    expect(f.state.submits).toBe(0);
    expect(listDraftRequests(defaultStateDir(root))).toEqual([]);
  });

  it("bare reclaim stays browser-free; the next acquisition clears even on an inherited same-profile landing page", () => {
    const f = fixture(); f.seed(); f.state.dead = true;
    const paths = sendStatePaths(defaultStateDir(root), "p");
    writeFileSync(paths.lock, "crashed sender");
    expect(f.run(["resource-reclaim", ...resource])).toMatchObject({ code: 0, result: { reclaimed: { token: 1 } } });
    expect(f.textarea.value).toBe(request);
    f.state.nextPageId = "inherited";
    expect(f.run(["resource-acquire", ...take(second)])).toMatchObject({ code: 0, result: { draftRecovery: { receipts: [{ draftLocation: { pageId: "inherited" }, draftOwnership: { sourcePageId: "p" } }] } } });
    expect(f.textarea.value).toBe("");
    expect(readFileSync(paths.lock, "utf8")).toBe("crashed sender");
  });

  it.each(["live", "unproven"])("preserves a %s holder's request and reports the location", (status) => {
    const f = fixture(); f.seed(); f.release(); f.state.unproven = status === "unproven";
    expect(f.run(["resource-acquire", ...take(second)])).toMatchObject({ code: 1, result: { code: "REVIEW_DRAFT_RECOVERY_REFUSED", grant: { token: 2 }, grantStillHeld: true,
      draftRecovery: { receipts: [{ code: "DRAFT_HOLDER_NOT_PROVEN_DEAD", draftOwnership: { status }, draftLocation: { browserHost: host, profileId: "review-profile", pageId: "p", url: f.url } }] } } });
    expect(f.clear()).toMatchObject({ code: 1, result: { code: "DRAFT_HOLDER_NOT_PROVEN_DEAD" } });
    expect(f.state.clears).toBe(0);
    expect(f.textarea.value).toBe(request);
  });

  it("requires a grant even without the config gate, reports an unknown draft, and refuses explicit clear", () => {
    const f = fixture();
    expect(f.invoke("review-clear-draft", ["--expect-url", f.url, "--draft-hash", hash])).toMatchObject({ code: 1, result: { code: "REVIEW_GRANT_REQUIRED" } });
    f.textarea.value = "Personal draft\nnot the request";
    const other = join(root, "other.txt"); writeFileSync(other, "different");
    expect(f.run(["resource-acquire", ...take(second)])).toMatchObject({ code: 0, result: { grant: { token: 1 } } });
    expect(f.invoke("review-send", ["--message-file", other], 1)).toMatchObject({ code: 1, result: { code: "DRAFT_NOT_EMPTY", draftHash: messageHash(f.textarea.value), draftLength: 30,
      draftFirstLine: "Personal draft", draftOwnership: { status: "unknown" }, draftLocation: { browserHost: host, profileId: "review-profile", pageId: "p", url: f.url } } });
    expect(f.clear(messageHash(f.textarea.value), 1)).toMatchObject({ code: 1, result: { code: "DRAFT_HOLDER_NOT_PROVEN_DEAD", draftOwnership: { status: "unknown" } } });
    expect(f.textarea.value).toBe("Personal draft\nnot the request");
    expect(f.state.clears).toBe(0);
  });

  it("rejects even a whitespace hash mismatch, then clears explicitly when the exact draft is restored", () => {
    const f = fixture(); f.seed(); f.state.dead = true; f.textarea.value = request + " ";
    expect(f.run(["resource-acquire", ...take(second)])).toMatchObject({ code: 1, result: { draftRecovery: { receipts: [{ code: "DRAFT_HASH_MISMATCH" }] } } });
    expect(f.clear()).toMatchObject({ code: 1, result: { code: "DRAFT_HASH_MISMATCH" } });
    expect(f.textarea.value).toBe(request + " ");
    f.textarea.value = request;
    const other = join(root, "other.txt"); writeFileSync(other, "different");
    expect(f.invoke("review-send", ["--message-file", other], 2)).toMatchObject({ code: 1, result: { code: "DRAFT_NOT_EMPTY", draftHash: hash,
      draftOwnership: { status: "dead", proof: { dispatchId: dispatch } } } });
    expect(f.clear()).toMatchObject({ code: 0, result: { clearOutcome: "cleared", grantStillHeld: true } });
    expect(f.textarea.value).toBe("");
  });

  it("rechecks the live grant after native proof and does not act after it expires", () => {
    const f = fixture(); f.seed(); f.release(); f.state.dead = true; f.state.expireOnProof = true;
    expect(f.run(["resource-acquire", ...take(second)])).toMatchObject({ code: 1, result: { grantStillHeld: false,
      draftRecovery: { receipts: [{ code: "REVIEW_GRANT_INVALID", grantCode: "LEASE_LOST", clearOutcome: "not-cleared" }] } } });
    expect(f.state.clears).toBe(0);
    expect(f.textarea.value).toBe(request);
  });

  it("compares again in the pinned mutation and preserves a late browser edit", () => {
    const f = fixture(); f.seed(); f.state.dead = true;
    f.state.beforeCompare = () => { f.textarea.value = "Late human edit"; };
    expect(f.run(["resource-acquire", ...take(second)])).toMatchObject({ code: 1, result: { draftRecovery: { receipts: [{ code: "DRAFT_CHANGED", clearOutcome: "not-cleared" }] } } });
    expect(f.textarea.value).toBe("Late human edit");
  });

  it("does not attribute an inherited draft to a page in another profile", () => {
    const f = fixture(); f.seed(); f.state.dead = true; f.state.nextPageId = "other-tab"; f.state.profile = "different-profile";
    expect(f.run(["resource-acquire", ...take(second)])).toMatchObject({ code: 1, result: { draftRecovery: { receipts: [{ code: "PAGE_NOT_FOUND" }] } } });
    expect(f.clear()).toMatchObject({ code: 1, result: { code: "DRAFT_HOLDER_NOT_PROVEN_DEAD", draftOwnership: { status: "unknown" } } });
    expect(f.textarea.value).toBe(request);
  });

  it("compares the full URL and only mutates the exact text-only ChatGPT editor", () => {
    const url = "https://chatgpt.com/";
    const dom = new JSDOM('<div id="prompt-textarea" contenteditable="true"><p><br class="ProseMirror-trailingBreak"></p></div>', { url });
    const { document } = dom.window;
    const editor = document.querySelector("#prompt-textarea")!;
    const read = (e: Element) => exactDraftText(e, composerDraftText);
    expect(read(editor)).toBe("");
    editor.innerHTML = "<p>the exact request</p><p>second line</p>";
    const expected = "the exact request\nsecond line";
    expect(compareAndClearDraft(document, url + "#other", expected, read)).toBe("url-changed");
    editor.querySelector("p")!.append(document.createElement("img"));
    expect(compareAndClearDraft(document, url, expected, read)).toBe("draft-changed");
    expect(editor.querySelector("img")).not.toBeNull();
    editor.querySelector("img")!.remove();
    expect(compareAndClearDraft(document, url, expected, read)).toBe("cleared");
    expect(read(editor)).toBe("");
  });

  it("retains unconfirmed audit evidence if the grant is lost after the mutation starts", () => {
    const f = fixture(); f.seed(); f.state.dead = true;
    f.state.afterCompare = () => { f.state.time += 31 * 60_000; };
    const result = f.run(["resource-acquire", ...take(second)]);
    expect(result).toMatchObject({ code: 1, result: { grantStillHeld: false, draftRecovery: { receipts: [{ code: "REVIEW_GRANT_INVALID", clearOutcome: "unconfirmed" }] } } });
    expect(f.state.clears).toBe(1);
    expect(JSON.parse(readFileSync(result.result.draftRecovery.receipts[0].auditFile, "utf8"))).toMatchObject({ outcome: "unconfirmed", draftHash: hash });
    // The audit survives, but it cannot authorize another mutation after an ambiguous clear.
    expect(listDraftRequests(defaultStateDir(root))).toEqual([]);
  });
});
