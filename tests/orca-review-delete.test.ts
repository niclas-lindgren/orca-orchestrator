import assert from "node:assert/strict";
import { test } from "vitest";

import { parseArgs } from "../src/orca/cli.mjs";
import {
  conversationId,
  GONE_CHAT_TEXT,
  isReviewProjectUrl,
  refInside,
  reviewDelete,
} from "../src/orca/review-browser.mjs";

// The fixture config uses this project; OTHER_PROJECT_ID stands for a project outside the repository.
const PROJECT_ID = "g-p-6a3f627992648191a41d0b2097584655";
const OTHER_PROJECT_ID = "g-p-0000000000000000000000000000000a";
const PROJECT_CHAT = `https://chatgpt.com/g/${PROJECT_ID}-proj/c/project-chat`;
const OTHER_CHAT = `https://chatgpt.com/g/${OTHER_PROJECT_ID}-other/c/other-chat`;

test("project URL checks default to the configured project and accept an explicit cleanup project", () => {
  assert.equal(isReviewProjectUrl(PROJECT_CHAT, { conversation: true }), true);
  assert.equal(isReviewProjectUrl(OTHER_CHAT, { conversation: true }), false);
  assert.equal(
    isReviewProjectUrl(OTHER_CHAT, { conversation: true, projectId: OTHER_PROJECT_ID }),
    true,
  );
  assert.equal(isReviewProjectUrl("https://chatgpt.com/c/top-level", { conversation: true }), false);
});

test("conversationId extracts only a terminal conversation path", () => {
  assert.equal(conversationId(`${OTHER_CHAT}?model=auto`), "other-chat");
  assert.equal(conversationId(`https://chatgpt.com/g/${OTHER_PROJECT_ID}-other/project`), null);
  assert.equal(conversationId("not a URL"), null);
});

test("refInside selects the header action instead of a sidebar action", () => {
  const snapshot = `- complementary\n  - button "Chat actions" [expanded=false, ref=e120]\n- main\n  - sectionheader\n    - button "Chat actions" [expanded=false, ref=e4]\n  - region "Conversation" [ref=e25]`;
  assert.equal(refInside(snapshot, /^- sectionheader$/, "button", ["More", "Chat actions"]), "e4");
});

test("deleted-chat text recognises ChatGPT missing-conversation responses", () => {
  assert.match("Unable to load conversation 123", GONE_CHAT_TEXT);
  assert.match("Could not load this ChatGPT conversation", GONE_CHAT_TEXT);
  assert.match("This chat doesn't exist", GONE_CHAT_TEXT);
  assert.doesNotMatch("ChatGPT can make mistakes", GONE_CHAT_TEXT);
});

test("review-delete alone accepts a project-id override", () => {
  assert.deepEqual(
    parseArgs(["review-delete", "--page", "page-1", "--message-file", "/tmp/m", "--project-id", OTHER_PROJECT_ID]),
    { command: "review-delete", pageId: "page-1", messageFile: "/tmp/m", projectId: OTHER_PROJECT_ID },
  );
  assert.deepEqual(
    parseArgs(["review-read", "--page", "page-1", "--project-id", OTHER_PROJECT_ID]),
    { error: "--project-id is only supported by review-delete" },
  );
});

test("review-delete requires the first-message file", () => {
  assert.deepEqual(parseArgs(["review-delete", "--page", "page-1"]), {
    error: "review-delete requires --message-file",
  });
});

// A scripted Orca CLI: one open project chat whose first user message is `first`.
function fakeChat(first, { fallback = false } = {}) {
  const calls = [];
  const exec = (command, args) => {
    const sub = args.slice(0, 2).join(" ");
    calls.push(sub);
    const ok = (result = {}) => ({ status: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "" });
    if (command === "git") return { status: 0, stdout: "/r/.git\n", stderr: "" };
    if (sub === "tab switch") return ok();
    if (sub === "tab list") return ok({ tabs: [{ browserPageId: "p1", active: true, url: PROJECT_CHAT }] });
    if (command === "orca" && args[0] === "eval") return ok({ result: JSON.stringify({ text: first, fallback }) });
    return { status: 1, stdout: "", stderr: "unexpected " + sub };
  };
  return { exec, calls };
}

test("review-delete refuses a chat whose first message was not sent by the flow", () => {
  const chat = fakeChat("someone else's question");
  const receipt = reviewDelete({ repoRoot: "/r", exec: chat.exec, pageId: "p1", firstMessage: "ping" });
  assert.equal(receipt.code, "NOT_A_FLOW_CHAT");
  assert.ok(!chat.calls.some((c) => c.startsWith("click") || c.startsWith("snapshot")));
});

test("review-delete refuses an empty or missing first message before touching the browser", () => {
  const chat = fakeChat("ping");
  assert.equal(reviewDelete({ repoRoot: "/r", exec: chat.exec, pageId: "p1" }).code, "FIRST_MESSAGE_REQUIRED");
  assert.equal(reviewDelete({ repoRoot: "/r", exec: chat.exec, pageId: "p1", firstMessage: "  \n" }).code, "FIRST_MESSAGE_REQUIRED");
  assert.deepEqual(chat.calls, []);
});

test("review-delete proceeds past the guard when the first message matches", () => {
  const chat = fakeChat("ping\n  pong");
  const receipt = reviewDelete({ repoRoot: "/r", exec: chat.exec, pageId: "p1", firstMessage: "ping pong\n" });
  // The scripted CLI has no snapshot, so it stops at the first delete step, after the guard passed.
  assert.equal(receipt.code, "SNAPSHOT_FAILED");
  assert.ok(!chat.calls.some((c) => c.startsWith("click")));
});

test("review-delete does not forgive extra text in the fallback reading", () => {
  const fallback = fakeChat("ping\nWorked for 1m 2s", { fallback: true });
  assert.equal(reviewDelete({ repoRoot: "/r", exec: fallback.exec, pageId: "p1", firstMessage: "ping" }).code, "NOT_A_FLOW_CHAT");
  assert.ok(!fallback.calls.some((c) => c.startsWith("click")));
});

const SNAPSHOT = [
  "- main",
  "  - sectionheader",
  '    - button "More" [expanded=false, ref=e1]',
  '- dialog "Delete chat?"',
  '  - button "Delete chat" [ref=e3]',
].join("\n");

// A scripted Orca CLI that supports the whole delete sequence. `onClick(n, state)` can navigate the tab.
function fakeDeleteFlow({ first = "ping", onClick = () => {} } = {}) {
  const state = { url: PROJECT_CHAT, clicks: [], opened: [], closed: [] };
  const exec = (command, args) => {
    const ok = (result = {}) => ({ status: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "" });
    if (command === "git") return { status: 0, stdout: "/r/.git\n", stderr: "" };
    const [a, b] = args;
    if (a === "tab" && b === "switch") return ok();
    if (a === "tab" && b === "list") {
      // The retained chat lives in a worker worktree, not the caller's checkout.
      assert.equal(args[args.indexOf("--worktree") + 1], "all");
      return ok({
        tabs: [
          { browserPageId: "p1", active: true, url: state.url },
          { browserPageId: "v1", active: true, url: `https://chatgpt.com/g/${PROJECT_ID}-proj/project` },
        ],
      });
    }
    if (a === "eval") return ok({ result: JSON.stringify({ text: first, fallback: false }) });
    if (a === "snapshot") {
      return ok({
        snapshot: SNAPSHOT,
        refs: { e1: { role: "button", name: "More" }, e2: { role: "menuitem", name: "Delete" }, e3: { role: "button", name: "Delete chat" } },
      });
    }
    if (a === "click") {
      assert.equal(args[args.indexOf("--page") + 1], "p1");
      state.clicks.push(args[args.indexOf("--element") + 1]);
      onClick(state.clicks.length, state);
      return ok();
    }
    if (a === "tab" && b === "create") {
      state.opened.push(args[3]);
      return ok({ browserPageId: "v1" });
    }
    if (a === "tab" && b === "close") {
      state.closed.push(args[3]);
      return ok();
    }
    return { status: 1, stdout: "", stderr: "unexpected " + args.join(" ") };
  };
  return { exec, state };
}

test("review-delete runs the whole delete sequence for a matching chat and confirms it is gone", () => {
  const flow = fakeDeleteFlow();
  const receipt = reviewDelete({ repoRoot: "/r", exec: flow.exec, pageId: "p1", firstMessage: "ping" });
  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  assert.equal(receipt.deletedConversationId, "project-chat");
  assert.deepEqual(flow.state.clicks, ["e1", "e2", "e3"]);
  assert.deepEqual(flow.state.opened, [PROJECT_CHAT]);
  assert.deepEqual(flow.state.closed.sort(), ["p1", "v1"]);
});

test("review-delete aborts before any further click when the tab moves to another conversation", () => {
  const other = `https://chatgpt.com/g/${PROJECT_ID}-hockey/c/someone-elses-chat`;
  const flow = fakeDeleteFlow({ onClick: (n, state) => { if (n === 1) state.url = other; } });
  const receipt = reviewDelete({ repoRoot: "/r", exec: flow.exec, pageId: "p1", firstMessage: "ping" });
  assert.equal(receipt.code, "CONVERSATION_CHANGED");
  assert.deepEqual(flow.state.clicks, ["e1"]);
  assert.deepEqual(flow.state.opened, []);
});
