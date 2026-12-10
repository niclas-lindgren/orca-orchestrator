import { describe, expect, it } from "vitest";
import { browserCapabilityReport } from "../src/orca/capabilities.mjs";
import { boundedExec, markWorkspace, STATUS } from "../src/orca/workspace-mark.mjs";
import { nativeWorkspaceView } from "../src/orca/native-fleet.mjs";

const OLD = ["browser.expect-url.v1", "browser.headless.v1", "orchestration.contract.v1"];
const NEW = [...OLD, "browser.desktopBridge.v1", "browser.clientHost.v1", "browser.clientHost.automation.v1"];

describe("browser capability report", () => {
  it("diagnoses a server that predates the desktop bridge and points at the supported update", () => {
    const r = browserCapabilityReport({ runtime: { appVersion: "1.4.261", capabilities: OLD, degradations: [{ code: "browser_unavailable" }], remoteUpdateSupport: { installMode: "unsupported-headless-serve" } } });
    expect(r).toMatchObject({ known: true, appVersion: "1.4.261", expectUrl: true, desktopBridge: false, clientHost: false, installMode: "unsupported-headless-serve" });
    expect(r.advice.join(" ")).toContain("Update Orca");
    expect(r.browserCapabilities).toEqual(["browser.expect-url.v1", "browser.headless.v1"]);
  });

  it("is quiet for a bridge-capable server and never invents advice", () => {
    const r = browserCapabilityReport({ runtime: { appVersion: "1.4.302", capabilities: NEW } });
    expect(r).toMatchObject({ known: true, desktopBridge: true, clientHost: true, advice: [] });
  });

  it("flags a missing exact-URL capability and treats unreadable or capability-less status as unknown", () => {
    expect(browserCapabilityReport({ runtime: { capabilities: ["browser.desktopBridge.v1"] } }).advice.join(" ")).toContain("expect-url");
    expect(browserCapabilityReport(null)).toMatchObject({ known: false });
    expect(browserCapabilityReport({ runtime: { appVersion: "1.0.0" } })).toMatchObject({ known: false, appVersion: "1.0.0" });
    expect(browserCapabilityReport({ runtime: { capabilities: "nope" } })).toMatchObject({ known: false });
  });
});

describe("workspace mark (best-effort Orca board mirror)", () => {
  const porcelain = "worktree /repo/.worktrees/issue-5\nHEAD abc\nbranch refs/heads/agent/issue-5\n";
  const make = (setReply: { status: number; stdout: string; stderr?: string }) => {
    const calls: string[][] = [];
    const exec = (command: string, args: string[]) => {
      if (command === "git") return { status: 0, stdout: porcelain, stderr: "" };
      calls.push(args);
      return { stderr: "", ...setReply };
    };
    return { calls, exec: exec as never };
  };

  it("sets only status and PR on the exact issue worktree and never a comment", () => {
    const f = make({ status: 0, stdout: JSON.stringify({ ok: true, result: {} }) });
    expect(markWorkspace({ repoRoot: "/repo", issue: 5, status: STATUS.completed, exec: f.exec, stillHolds: () => true })).toEqual({ updated: true, status: "completed" });
    expect(f.calls).toEqual([["worktree", "set", "--worktree", "path:/repo/.worktrees/issue-5", "--workspace-status", "completed", "--json"]]);
  });

  it("reports failures, unparseable output and missing worktrees without throwing", () => {
    expect(markWorkspace({ repoRoot: "/repo", issue: 5, status: "in-review", exec: make({ status: 1, stdout: JSON.stringify({ ok: false, error: { code: "x", message: "m" } }) }).exec, stillHolds: () => true })).toMatchObject({ updated: false, code: "x" });
    expect(markWorkspace({ repoRoot: "/repo", issue: 5, status: "in-review", exec: make({ status: 0, stdout: "not json" }).exec, stillHolds: () => true })).toMatchObject({ updated: false });
    expect(markWorkspace({ repoRoot: "/repo", issue: 9, status: "in-review", exec: make({ status: 0, stdout: "{}" }).exec, stillHolds: () => true })).toMatchObject({ updated: false, code: "WORKTREE_NOT_FOUND" });
    expect(markWorkspace({ repoRoot: "/repo", issue: 5, exec: make({ status: 0, stdout: "{}" }).exec, stillHolds: () => true })).toMatchObject({ updated: false, code: "NOTHING_TO_SET" });
    const boom = () => { throw new Error("spawn failed"); };
    expect(markWorkspace({ repoRoot: "/repo", issue: 5, status: "in-review", exec: boom as never, stillHolds: () => true })).toMatchObject({ updated: false, code: "WORKSPACE_MARK_ERROR" });
  });
});

describe("native workspace view", () => {
  it("returns null for an unknown path or malformed rows and caps agents", () => {
    expect(nativeWorkspaceView(undefined, "/x")).toBeNull();
    expect(nativeWorkspaceView([{ path: "/y" }], "/x")).toBeNull();
    const agents = Array.from({ length: 15 }, (_, i) => ({ agentType: "pi", state: "idle", orcaSessionId: `s${i}` }));
    expect(nativeWorkspaceView([{ path: "/x", agents }], "/x")?.agents).toHaveLength(10);
  });
  it("falls back to linkedItems for the PR number", () => {
    expect(nativeWorkspaceView([{ path: "/x", linkedItems: [{ provider: "github", type: "pr", number: 35 }] }], "/x")?.linkedPr).toBe(35);
  });
});

describe("native calls are bounded, lease-fenced and shape-checked (review findings on #38)", () => {
  const porcelain = "worktree /repo/.worktrees/issue-5\nHEAD abc\nbranch refs/heads/agent/issue-5\n";
  const ok = JSON.stringify({ ok: true, result: {} });

  it("bounds the board update and reports a timeout without changing anything else", () => {
    let seenOptions: unknown;
    const exec = ((c: string, a: string[], _cwd: string, options?: unknown) => {
      if (c === "git") return { status: 0, stdout: porcelain, stderr: "" };
      seenOptions = options;
      return { status: null, stdout: "", stderr: "", error: { code: "ETIMEDOUT" }, signal: "SIGTERM" };
    }) as never;
    expect(markWorkspace({ repoRoot: "/repo", issue: 5, status: "in-review", exec, stillHolds: () => true })).toMatchObject({ updated: false, code: "ORCA_SET_TIMEOUT" });
    expect(seenOptions).toMatchObject({ timeoutMs: expect.any(Number) });
  });

  it("skips the board update when the lease is no longer held, without touching Orca", () => {
    const calls: string[] = [];
    const exec = ((c: string, a: string[]) => { calls.push(c + " " + a.join(" ")); return { status: 0, stdout: porcelain, stderr: "" }; }) as never;
    expect(markWorkspace({ repoRoot: "/repo", issue: 5, status: "completed", exec, stillHolds: () => false })).toMatchObject({ updated: false, code: "LEASE_NOT_HELD" });
    expect(calls).toEqual([]);
    const live = ((c: string) => (c === "git" ? { status: 0, stdout: porcelain, stderr: "" } : { status: 0, stdout: ok, stderr: "" })) as never;
    expect(markWorkspace({ repoRoot: "/repo", issue: 5, status: "completed", exec: live, stillHolds: () => true })).toMatchObject({ updated: true });
  });
});

describe("review follow-ups on PR #38: fencing, canonical paths, bounded and defensive native data", () => {
  const porcelain = "worktree /repo/.worktrees/issue-5\nHEAD abc\nbranch refs/heads/agent/issue-5\n";
  const okSet = JSON.stringify({ ok: true, result: {} });

  it("re-checks the lease after worktree discovery, immediately before the native write", () => {
    let holds = 0;
    // Still held at the first check, lost by the second: discovery ran, the write did not.
    const seen: string[] = [];
    const exec = ((c: string, a: string[]) => {
      seen.push(c + " " + a.join(" "));
      return c === "git" ? { status: 0, stdout: porcelain, stderr: "" } : { status: 0, stdout: okSet, stderr: "" };
    }) as never;
    const r = markWorkspace({ repoRoot: "/repo", issue: 5, status: "in-review", exec, stillHolds: () => { holds += 1; return holds < 2; } });
    expect(r).toMatchObject({ updated: false, code: "LEASE_NOT_HELD" });
    expect(holds).toBe(2);
    expect(seen.every((call) => call.startsWith("git "))).toBe(true);
  });

  it("requires a lease check for this mutation instead of permitting an unfenced write", () => {
    const calls: string[] = [];
    const exec = ((c: string, a: string[]) => { calls.push(c); return { status: 0, stdout: porcelain, stderr: "" }; }) as never;
    expect(markWorkspace({ repoRoot: "/repo", issue: 5, status: "completed", exec })).toMatchObject({ updated: false, code: "LEASE_CHECK_REQUIRED" });
    expect(calls).toEqual([]);
  });

  it("bounds a real subprocess and reports a timeout instead of hanging", () => {
    const started = Date.now();
    const r = boundedExec(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], process.cwd(), { timeoutMs: 300 });
    expect(Date.now() - started).toBeLessThan(15000);
    expect(r.status).toBeNull();
    expect(r.error?.code ?? r.signal).toBeTruthy();
  });

  it("treats wrongly typed native workspace fields as unknown, never as data or an exception", () => {
    const view = nativeWorkspaceView([{ path: "/x", workspaceStatus: 7, linkedPR: "12", linkedItems: "nope",
      liveTerminalCount: "3", agents: [{ agentType: 1, state: null, hasLivePty: "yes" }, "junk", null] }], "/x");
    expect(view).toEqual({ workspaceStatus: null, activity: null, linkedPr: null, liveTerminalCount: null,
      unverifiableTerminalCount: null, agents: [{ agentType: null, state: null, orcaSessionId: null, hasLivePty: null, updatedAt: null }] });
  });
});
