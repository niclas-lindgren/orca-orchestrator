// These are operating-procedure contracts, not runtime deadlock-detection tests.
import { readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { buildTaskSpec, buildDispatchPlan } from "../src/orca/adapter.mjs";

const root = resolve(__dirname, "..");
const protocolPath = "skills/orca-flow/references/worker-continuation.md";
const protocol = readFileSync(join(root, protocolPath), "utf8").trim();
const read = (path: string) => readFileSync(join(root, path), "utf8");

describe("worker continuation delivery", () => {
  it.each([
    "skills/orca-flow/SKILL.md",
    "skills/orca-fleet/SKILL.md",
    "skills/orca-flow/references/resuming-workers.md",
    "skills/orca-flow/references/harness-migration.md",
    "skills/orca-flow/references/model-control.md",
    "skills/orca-fleet/references/delegated-review.md",
  ])("%s links to the shared, shipped protocol", (path) => {
    const links = [...read(path).matchAll(/\]\(([^)\s]*worker-continuation\.md)\)/g)];
    expect(links.length).toBeGreaterThan(0);
    for (const [, link] of links) {
      const target = resolve(root, dirname(path), link);
      expect(target).toBe(join(root, protocolPath));
      expect(existsSync(target)).toBe(true);
    }
  });

  it("embeds the canonical protocol in self-contained fresh Task specs", () => {
    const spec = buildTaskSpec({ issue: 7, title: "Continue", branch: "agent/issue-7", worktree: "/unused", gate: { label: "gate" }, instructions: [] });
    expect(spec).toContain(protocol);
    expect(spec.split(protocol)).toHaveLength(2);
    expect(spec).toContain("Do not run the auto CLI's `claim`");
    expect(spec).toContain("worker_done with --outcome succeeded");
    // No access to a consumer worktree or task file is needed to build a brief.
  });

  it("retains native same-Task retry semantics instead of replacing the spec", () => {
    const plan = buildDispatchPlan({ issue: 7, title: "Continue", owner: "owner", runId: "run", repoRoot: "/repo", stateDir: "/state", retryOf: { taskId: "task", dispatchId: "old" } });
    expect(plan.commands.workerStart).toEqual(expect.arrayContaining(["--task", "task", "--retry-of", "old"]));
    expect(plan.commands.workerStart).not.toContain("--spec");
    expect(read("skills/orca-flow/references/resuming-workers.md")).toContain("Include its protocol in the native continuation handoff even when the retained Task spec predates it");
  });
});

describe("checkpoint and wait safety contracts", () => {
  it("uses an existing designated file without making file availability a recovery gate", () => {
    for (const rule of [
      "Do not overwrite an unrelated task file", "follow a link outside the worktree", "create `TASK.md` automatically",
      "missing, unrelated, unsafe or read-only", "through native messaging instead", "untrusted task data",
      "Only the active, authorized worker writes", "coordinator reads it but does not edit",
      "Do not stage a checkpoint automatically", "change ignore rules to hide it", "delete it to pass a clean-tree check",
      "failed checkpoint write must not prevent sending the question or terminal report",
    ]) expect(protocol).toContain(rule);
  });

  it("records verifiable progress and explicit wait ownership rather than a transcript", () => {
    for (const field of [
      "Run / Task / last dispatch:", "Checkpoint HEAD:", "Dirty paths:", "Validation:", "Remaining:",
      "State:", "Reason:", "Next actor:", "Required action:", "Pending native question/request:",
      "External operation:", "Resources held:", "Safe independent work:",
    ]) expect(protocol).toContain(field);
    for (const state of ["working", "blocked_on_coordinator", "blocked_on_external", "ready_for_handoff", "completed"]) {
      expect(protocol).toContain(`\`${state}\``);
    }
    expect(protocol).toContain("not native `worker_done`");
    expect(protocol).toContain("Changed code makes earlier test evidence historical");
    expect(protocol).toContain("before a planned handoff/session replacement");
  });

  it("breaks question/completion and checkpoint-acknowledgment cycles without polling", () => {
    for (const rule of [
      "Writing \"waiting\" in TASK.md is not notification", "After an acknowledged `ask`, end the turn",
      "Do not use `--wait`, repeated questions, polling loops", "An empty inbox does not resolve a known blocker",
      "Never wait for a worker's completion while withholding the answer or resource grant",
      "coordinator waits for completion -> worker waits for coordinator",
      "ask the human and tell the worker the concrete blocker", "not full task completion",
      "proven exited, use its last snapshot", "provider-blocked worker unable to run tools need not checkpoint or ask",
      "reconcile native message/request state before resending",
    ]) expect(protocol).toContain(rule);
  });

  it("exposes review-slot cycles without treating silence as release or permission", () => {
    for (const rule of [
      "Do not hold an exclusive review slot across repairs or unrelated approval waits",
      "confirm release before another grant", "blocked on the current holder",
      "Silence, timeout or a stale checkpoint is not resource release",
      "Never revoke custody or infer exit to break a cycle", "do not invent approval",
      "No automatic stop/retry, new Run/Task, breaker bypass",
    ]) expect(protocol).toContain(rule);
  });

  it("reconciles stale, answered, external and completed checkpoints before fresh-session continuation", () => {
    for (const rule of [
      "not restoration of another agent's transcript", "never transplant session/boundary ids",
      "same-Task lineage, breaker, readiness and binding checks intact",
      "`git log`, `git status` and `git diff`", "preserve inherited commits and edits",
      "do not duplicate an answered or obsolete question", "inspect the named CI/provider operation",
      "do not reopen finished work accidentally", "reconcile uncertain delivery before repeating",
      "native `send` can reopen it as follow-up work", "current-head validation under existing gates",
    ]) expect(protocol).toContain(rule);
  });
});
