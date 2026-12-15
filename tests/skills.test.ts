// The skills are the operating procedure; these tests pin the safety rules that review found easy to
// lose when the text is edited.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "..");
const read = (name: string) => readFileSync(join(root, "skills", name, "SKILL.md"), "utf8");
const fleet = read("orca-fleet");
const harnessMigration = () => readFileSync(join(root, "skills", "orca-fleet", "references", "harness-migration.md"), "utf8");

describe("skill front matter", () => {
  it.each(["orca-fleet"])("%s has a portable name matching its directory", (name) => {
    expect(read(name)).toMatch(new RegExp(`^---\\nname: ${name}\\ndescription: .+\\n---`));
  });

  it.each([
    ["orca-fleet", fleet],
  ])("%s names no specific repository, project or product", (_name, text) => {
    expect(text).not.toMatch(/hockey|campsty|camping|region-viken|niclas-lindgren\/(?!orca)|RVV|season/i);
  });
});

describe("native Orca boundary", () => {
  it.each([
    ["orca-fleet", fleet],
  ])("%s loads the native contract and bans repository wrappers", (_name, text) => {
    expect(text).toContain("skills get orchestration --full");
    expect(text).toContain("orca_guard");
    expect(text).toMatch(/Never use `npm run auto`, `npm run orca`/);
    expect(text).not.toMatch(/npm run auto --|npm run orca --|npx orca-orchestrator\s+(auto|orca)/);
  });

  it("requires the Pi worker harness independently of the model choice", () => {
    expect(fleet).toContain("## Worker harness");
    expect(fleet).toMatch(/Use Pi by default: pass `--agent pi` explicitly/);
    expect(fleet).toMatch(/Pi is unavailable.*stop and report/);
    expect(fleet).toMatch(/Quota or provider failures.*do not authorize a harness switch/);
    expect(fleet).toMatch(/--model.*exact native catalog ID/);
    expect(fleet).toContain("(#worker-harness)");
    for (const text of [fleet]) {
      expect(text).toContain("--agent pi");
      expect(text).not.toMatch(/--agent (?:"?\$AGENT"?|AGENT|<agent>|claude|codex)/);
    }
  });

  it("routes in-flight harness changes to one shared migration procedure", () => {
    expect(fleet).toContain("references/harness-migration.md");
    const migration = harnessMigration();
    expect(migration).toContain("references/recovery-and-cleanup.md");
    expect(migration).toMatch(/does not transfer.*conversation history/i);
    expect(migration).toMatch(/stop_unknown.*stop and report/);
    expect(migration).toMatch(/abandon.*does not prove.*exit/i);
    expect(migration).toMatch(/uncommitted changes/);
    expect(migration).toMatch(/completed successfully/);
    expect(migration).toMatch(/follow-up Task/);
    expect(migration).toMatch(/circuit breaker/);
  });

  it("fences the old worker and binds provisionally before launching Pi", () => {
    const migration = harnessMigration();
    const stop = migration.indexOf("orchestration worker-stop");
    const unbind = migration.indexOf("GUARD auto unbind-native");
    const pending = migration.indexOf("--dispatch pending:START_REQUEST");
    const start = migration.indexOf("orchestration worker-start");
    const final = migration.indexOf("--dispatch NEW_DISPATCH");
    expect(stop).toBeGreaterThan(-1);
    expect(unbind).toBeGreaterThan(stop);
    expect(pending).toBeGreaterThan(unbind);
    expect(start).toBeGreaterThan(pending);
    expect(final).toBeGreaterThan(start);
    expect(migration).toContain('--retry-of "$OLD_DISPATCH"');
    expect(migration).toContain('--worktree "$LAUNCH_SELECTOR"');
    expect(migration).toContain("--environment local");
    expect(migration).toContain("--agent pi");
    expect(migration).toMatch(/same.*--retry-request/);
    expect(migration).toMatch(/Confirm.*Pi.*receipt/);
  });

  it("uses native worktree lifecycle in the single flow", () => {
    expect(fleet).toMatch(/worktree create/);
    expect(fleet).toMatch(/--branch "agent\/issue-\$ISSUE"/);
    expect(fleet).toMatch(/worktree rm --delete-branch/);
    expect(fleet).toMatch(/Never use raw `git worktree remove`, `git branch -D`/);
  });

  it("uses native run, task, worker and retry lifecycle in the fleet", () => {
    for (const command of ["run-create", "task-create", "worker-start", "worker-show", "worker-stop", "worker-abandon", "worker-release"]) {
      expect(fleet).toContain(command);
    }
    expect(fleet).toContain("--retry-of");
    expect(fleet).toContain("--retry-request");
    expect(fleet).toMatch(/same Task/i);
    expect(fleet).toMatch(/three failed starts/i);
  });
});

describe("hard rules for weaker coordinator models", () => {
  const rules = readFileSync(join(root, "skills", "orca-fleet", "references", "hard-rules.md"), "utf8");

  it("puts the same short non-negotiable rules at the top of both skills", () => {
    for (const text of [fleet]) {
      const head = text.indexOf("**Hard rules for launching and recovering workers**");
      expect(head).toBeGreaterThan(-1);
      // Before any procedure section, so a model reads them first.
      expect(head).toBeLessThan(text.search(/## (Worker harness|Mandatory preflight)/));
      for (const rule of [
        "Never use `orca agent launch`", "run `GUARD orca launch-check --issue ISSUE`", "`BLOCK` means stop and report",
        "One issue is one worktree, one Task and one live worker", "Two issues never share a worktree",
        "A failed or timed-out start is **not** a dead agent", "Never guess flags", "Use the native target-workspace `agent models` catalog",
        "A vendor name is not a model", "At most two launch attempts",
      ]) expect(text).toContain(rule);
    }
  });

  it("covers every observed weak-model failure with an explicit rule", () => {
    for (const rule of [
      "`orca agent launch`", "worker-start --prompt", "worker-start --from", "worker-start --terminal",
      "Never create a second Task", "healthy agent idle at its prompt", "`agent-interactive-prompt`",
      "report without sending or retrying", "run that command's `--help` **once**", "`model_not_in_accessible_catalog`",
      "A model that a provider rejects is not a rate limit", "At most **two** launch attempts", "Stopping and reporting is always allowed",
    ]) expect(rules).toContain(rule);
    expect(rules).not.toMatch(/hockey|campsty|camping|region-viken|RVV/i);
  });

  it("requires launch-check in fleet launch and recovery, and a distinct worktree per issue", () => {
    const launch = fleet.slice(fleet.indexOf("## Start one worker per issue"));
    expect(launch.indexOf("launch-check")).toBeGreaterThan(launch.indexOf("pending:START_REQUEST"));
    expect(launch.indexOf("launch-check")).toBeLessThan(launch.indexOf("orchestration worker-start"));
    expect(fleet).toContain("Each issue in the wave must have a **different** worktree");
    expect(fleet).toContain("WORKTREE_IN_USE");
    expect(readFileSync(join(root, "skills", "orca-fleet", "references", "resuming-workers.md"), "utf8")).toContain("launch-check");
  });
});

describe("worker-only resumption", () => {
  const resume = readFileSync(join(root, "skills", "orca-fleet", "references", "resuming-workers.md"), "utf8");

  it("routes both skills through a confirmed launch rather than setup or coordinator implementation", () => {
    for (const text of [fleet]) {
      expect(text).toContain("references/resuming-workers.md");
      expect(text).toContain("Never report work resumed until worker readiness, the final guard binding and the continuation handoff are confirmed");
      expect(text).toContain("If launch is blocked, stop and report; do not take over implementation");
    }
    expect(fleet).toContain("Then continue the shared resuming-workers procedure");
    expect(fleet).not.toContain("a single-flow worktree has no dispatch binding");
    expect(fleet).not.toContain("Apply or dispatch repairs");
    expect(resume).toContain("intermediate step, never a completed resume");
    expect(resume).toContain("Never resume implementation in the coordinator");
  });

  it("preserves lineage, exit proof, guarded binding and readiness on retries", () => {
    for (const required of ["liveness: unverifiable", "same owning Run and unfinished Task", "pending:START_REQUEST", "--retry-of OLD_DISPATCH", "--retry-request START_REQUEST", "confirmed `ready`", "finalize the guard binding", "agent_readiness", "worker-read", "same request id", "successfully completed Task", "original spec", "acknowledge the handoff"]) {
      expect(resume.toLowerCase()).toContain(required.toLowerCase());
    }
    expect(resume).toContain("Founder approval is not inherited");
    expect(resume).toContain("exact-head verification");
  });
});

describe("approved model fallback before escalation", () => {
  const control = readFileSync(join(root, "skills", "orca-fleet", "references", "model-control.md"), "utf8");

  it("requires both coordinators to try existing approval before asking again", () => {
    for (const text of [fleet]) {
      expect(text).toContain("Before saying a worker is awaiting a fallback choice, attempt the next already-approved model from the coordinator when supported");
      expect(text).toContain("do not ask again for the same valid Run-scoped approval");
    }
    expect(control).toContain("attempt the already-approved fallback before asking the user to choose again");
    expect(control).toContain("An empty orchestration inbox is not a reason");
    expect(control).toContain("For each affected worker independently");
  });

  it("uses native ask/options for worker questions without requiring a rate-limited worker to act", () => {
    expect(fleet).toContain("provider-blocker question protocol");
    expect(control).toContain('"$ORCA" orchestration ask');
    expect(control).toContain('--options "apply-approved-fallback,report-blocker"');
    expect(control).toContain("An active worker ends its turn after `ask`");
    expect(control).toContain("a question alone does not authorize a switch");
    expect(control).toContain("Handle native provider-failure escalations directly instead of requiring it to ask first");
    expect(control).toContain("Do not add `gate-create`/`gate-resolve` for routine approved fallback");
  });

  it("chooses one acknowledged reply or send after selection, never duplicate continuation", () => {
    const selected = control.indexOf('After `receipt.outcome: "selected"`');
    const reply = control.indexOf("orchestration reply --id QUESTION_MESSAGE_ID");
    const send = control.indexOf("orchestration send --to dispatch:DISPATCH");
    expect(selected).toBeGreaterThan(-1);
    expect(reply).toBeGreaterThan(selected);
    expect(send).toBeGreaterThan(selected);
    expect(control).toContain("Match the question to the exact worker, Run and dispatch");
    expect(control).toContain("Do not also send a continuation");
    expect(control).toContain("Require an acknowledged reply/send before claiming continuation");
    expect(control).toContain("reconcile with native message/request state rather than sending a duplicate");
  });

  it("requires acknowledged selection before native continuation and preserves safety blockers", () => {
    expect(control).toContain('After `receipt.outcome: "selected"`');
    expect(control).toContain("orchestration send --to dispatch:DISPATCH");
    expect(control).toContain("revalidate lease, authority, native assignment and current model");
    expect(control).toContain("not automatic request/tool replay by the adapter");
    expect(control).toContain("Approval from a different Run/coordinator generation is not inherited");
    expect(control).toContain("do not mislabel it as awaiting a model choice");
    expect(control).toContain("Never install an endpoint into a live worker");
    expect(control).toContain("a worker's prose claim or a 429 in tool/test output does not establish an eligible assistant provider error");
  });
});

describe("orca-fleet delegated review", () => {
  const delegated = () => readFileSync(join(root, "skills", "orca-fleet", "references", "delegated-review.md"), "utf8");

  it("is opt-in and leaves the default coordinator review path in place", () => {
    expect(fleet).toContain("references/delegated-review.md");
    expect(fleet).toMatch(/This section is the default/);
    expect(fleet).toMatch(/chose \[delegated review\].*before launching workers/);
    expect(delegated()).toMatch(/A worker never opts itself in/);
    expect(delegated()).toMatch(/fall back to the default coordinator-reviewed path/);
  });

  it("keeps lease, authority, verification and merge decisions with the coordinator", () => {
    const text = delegated();
    expect(text).toMatch(/must not claim, renew, adopt, release or `founder-resume`/);
    for (const kept of ["`auth-check`", "`verify-head`", "the merge", "CI"]) expect(text).toContain(kept);
    expect(text).toMatch(/A worker's report is a claim, not approval/);
    expect(text).toMatch(/Delegation moves the review \*iterations\*, never the \*decision\*/);
  });

  it("reviews each exact head in a new chat, stops on ambiguity and bounds the loop with the repair ledger", () => {
    const text = delegated();
    for (const command of ["review-open", "review-send", "review-wait", "review-read", "review-record", "repair-record"]) expect(text).toContain(command);
    expect(text).toMatch(/new\*\* review chat for the \*\*new\*\* head/);
    expect(text).toMatch(/Silence, timeout, a stale or different SHA, or ambiguous output is \*\*not approval\*\*/);
    expect(text).toMatch(/On \*\*every other result\*\*.*\*\*stop immediately\*\*/);
    expect(text).toMatch(/never use more than three rounds/);
    expect(text).toMatch(/One review round at a time across the whole fleet/);
  });

  it("requires an explicit exclusive slot for probes and all worker/coordinator browser operations", () => {
    const text = delegated();
    expect(text).toMatch(/Before round 1.*explicit review-slot grant.*review-open/);
    expect(text).toContain("resources.requireReviewGrant");
    expect(text).toContain("resource-acquire --resource review-browser");
    expect(text).toContain("**every browser operation**");
    for (const operation of ["round-0 probe", "review rounds and disputes", "coordinator acceptance reads", "chat cleanup"]) expect(text).toContain(operation);
    expect(text).toContain("waits for an explicit grant naming its dispatch");
    expect(text).toContain("Asking alone is not a grant");
    expect(text).toContain("Hold the slot through the entire probe or review/dispute exchange");
    expect(text).toContain("coordinator must also reserve the slot");
    expect(text).toContain("silence or timeout is not release");
  });

  it("allows repairs only after a successful exact-head ledger receipt and stops on every refusal", () => {
    const text = delegated();
    expect(text).toContain("Repair only after `repair-record` succeeds (`ok: true`, action `RECORDED` or `ALREADY_RECORDED`)");
    expect(text).toContain("for the exact issue, PR and reviewed head");
    expect(text).toMatch(/On \*\*every other result\*\*, error, timeout or unreadable receipt, \*\*stop immediately\*\*/);
    expect(text).toContain("do not edit, commit or push a repair");
    for (const refusal of ["LEASE_LOST", "PAUSED", "ISSUE_BLOCKED", "PR_HEAD_MISMATCH", "DIRTY_WORKTREE", "GITHUB_UNAVAILABLE"]) expect(text).toContain(refusal);
  });

  it("requires coordinator eligibility and authority checks before authorizing each exact-head review", () => {
    const text = delegated();
    expect(fleet).toContain("Before the round-0 probe or each review round");
    expect(fleet).toContain("completes the handoff checks and steps 1 and 2");
    expect(text).toContain("ensure the PR is open, non-draft and current, renew the lease and repeat plan authority");
    expect(text).toContain("exact issue, PR, dispatch and current head");
    expect(text).toContain("**not review authorization**");
    expect(text).toContain("A new head requires renewed coordinator authorization");
    expect(text).toContain("A previous round's grant cannot be reused");
  });

  it("stops on unsuccessful review recording and independently checks durable final chat provenance", () => {
    const text = delegated();
    expect(text).toContain("--url CHAT_URL --page PAGE_ID --head HEAD");
    expect(text).toContain("Require a successful `ok: true` receipt before continuing to wait, read, dispute or repair");
    expect(text).toMatch(/On any refusal.*error, timeout or ambiguous recording result, stop immediately/);
    expect(text).toContain("chat URL, page id, exact first message and receipt");
    expect(text).toContain("Independently inspect `GUARD orca resume-report --issue ISSUE`");
    expect(text).toContain("`reviewChats` must contain the final chat");
    expect(text).toContain("matching `url`, `page_id`, `head_sha`, `owner` and `run_id`");
    expect(text).toContain("A missing or mismatched durable record is **not approved**");
  });

  it("provides complete review and repair commands and requires full dispute history", () => {
    const text = delegated();
    expect(text).toContain("GUARD orca review-send --page PAGE_ID --message-file MESSAGE_FILE");
    expect(text).toContain("GUARD orca review-wait --page PAGE_ID");
    expect(text).toContain("GUARD auto repair-record --issue ISSUE --owner OWNER --run RUN_ID --pr PR --head REVIEWED_HEAD --findings-file FILE");
    expect(text).toContain("check the successful receipt's `pr` and `headSha`");
    expect(text).toContain("`review-read` returns only the latest assistant reply");
    expect(text).toContain("**insufficient to verify dispute history**");
    expect(text).toContain("inspect the complete exchange");
    expect(text).toContain("If the full history is unavailable or cannot be matched to the recorded chat, treat the review as **not approved**");
  });

  it("retains per-chat deletion identity and uses native recovery after a rejected terminal handoff", () => {
    const text = delegated();
    expect(text).toContain("`worker_done` is terminal evidence submission, never coordinator acceptance");
    expect(text).toContain("Every created review chat (including earlier rounds)");
    expect(text).toContain("exact first-message text and coordinator-accessible message-file path");
    expect(text).toContain("coordinator-owned recovery storage outside the worker worktree");
    expect(text).toContain("terminal `worker_done` dispatch cannot be treated as a live worker");
    expect(text).toContain("../SKILL.md#supervision-and-recovery");
    expect(text).toContain("same-Task `--retry-of` / `--retry-request`");
    expect(text).toContain("Revalidate the live lease and dispatch binding");
    expect(text).toContain("**before worker-worktree cleanup**");
    expect(text).toContain("GUARD orca review-delete --page PAGE_ID --message-file MESSAGE_FILE");
    expect(text).toContain("Only after verified deletion use `GUARD auto review-forget");
  });

  it("surfaces reviewer disputes and does not let the worker steer the verdict", () => {
    const text = delegated();
    expect(text).toMatch(/Every disagreement is reported to the coordinator verbatim/);
    expect(text).toMatch(/did not explicitly retract or downgrade stays open/);
    expect(text).toMatch(/must not steer the verdict/);
  });

  it("accepts a verdict only from the recorded chat on the exact head", () => {
    const text = delegated();
    expect(text).toMatch(/reviewed SHA == final head == PR head/);
    expect(text).toMatch(/from the recorded chat itself/);
    expect(text).toMatch(/Any later commit invalidates the review/);
    expect(text).toMatch(/treat it as \*\*not approved\*\*/);
    const accept = text.indexOf("## What the coordinator does with it");
    expect(accept).toBeGreaterThan(-1);
    expect(text.indexOf("auth-check --phase merge", accept)).toBeLessThan(text.indexOf("verify-head", accept));
    expect(text).toContain("--match-head-commit");
  });

  it("names no specific repository or product", () => {
    expect(delegated()).not.toMatch(/hockey|campsty|camping|region-viken|niclas-lindgren\/(?!orca)|RVV|season/i);
  });
});

describe("orca-fleet expensive resource grants", () => {
  const ref = (name: string) => readFileSync(join(root, "skills", "orca-fleet", "references", `${name}.md`), "utf8");

  it("routes bootstrap, worker repairs, resume and both coordinator verification paths through one grant procedure", () => {
    const section = "worker-environment.md#fenced-gate-and-install-grants";
    expect(fleet).toMatch(/fenced grant procedure.*before `worktree create`/);
    expect(fleet).toMatch(/every Task spec and continuation for dependency bootstrap and the full gate, including repair runs/);
    expect(fleet).toMatch(/GUARD orca verify-head[^\n]+under `gate:full`[^\n]+confirm release after exit/);
    expect(ref("delegated-review")).toMatch(/Release the browser grant before repairing[^\n]+dependency install and the full configured gate/);
    expect(ref("delegated-review")).toMatch(/`verify-head` under `gate:full`[^\n]+post-check and confirmed release/);
    expect(ref("resuming-workers")).toMatch(/before creation[^\n]+operation is proven stopped/);
    for (const name of ["delegated-review", "resuming-workers", "worker-continuation"]) expect(ref(name)).toContain(section);
  });

  it("requires exact fenced calls, rejects stale evidence and never frees ambiguous work on timeout", () => {
    const protocol = ref("worker-environment");
    expect(protocol).toContain("same keys across all issues, worktrees and coordinators sharing this repository's guard state");
    expect(protocol).toContain("`gate:full` for full verification and `install:deps` for dependency installation");
    const identity = "--resource RESOURCE --issue ISSUE --owner OWNER --run RUN_ID";
    expect(protocol).toContain(`resource-acquire ${identity} --host HOST --operation OPERATION [--dispatch DISPATCH_ID]`);
    for (const command of ["resource-check", "resource-release"]) expect(protocol).toContain(`${command} ${identity} --token TOKEN`);
    expect(protocol).toMatch(/immediately before starting the command, and again after it exits/);
    expect(protocol).toMatch(/do not use a result or persisted receipt after failed post-check or unresolved release/);
    expect(protocol).toMatch(/RESOURCE_HELD[^\n]+do not start or retry in a loop/);
    expect(protocol).toMatch(/Silence, timeout, disconnection[^\n]+does not prove the expensive process stopped/);
    expect(protocol).toMatch(/resource-adopt[^\n]+new tokens[^\n]+not proof the old operations stopped/);
    expect(protocol).toMatch(/resource-reclaim[^\n]+proof the holder is gone \*\*and\*\* its operation and helpers stopped/);
  });
});

describe("orca-fleet single-issue safety", () => {
  it("fails preflight before claim when native Orca, adapter, browser or GitHub is unavailable", () => {
    expect(fleet).toMatch(/Fail closed before claiming anything/);
    expect(fleet).toMatch(/missing adapter.*GitHub failure.*claim nothing and stop before claim/i);
  });

  it("discovers worker review tabs globally without broadening ownership or cleanup", () => {
    const delegated = readFileSync(join(root, "skills", "orca-fleet", "references", "delegated-review.md"), "utf8");
    for (const text of [fleet, delegated]) {
      expect(text).toContain("orca tab list --worktree all --json");
      expect(text).toContain("unrelated chats");
      expect(text).toContain("exact");
    }
    expect(delegated).toContain("Pin every page action with `--page PAGE_ID`");
    expect(delegated).toContain("Do not bulk-close discovered tabs");
  });

  it("proves browser review with review-check and does not infer it from Orca status flags", () => {
    for (const text of [fleet]) {
      expect(text).toContain("GUARD orca review-check");
      expect(text).toMatch(/desktopWindowStatus/);
      expect(text).toMatch(/not available from an SSH|unavailable from an SSH/i);
    }
  });

  it("creates worktrees with --name and never with --retry-launch", () => {
    for (const text of [fleet]) {
      expect(text).toMatch(/worktree create[\s\S]{0,120}--name "agent-issue-\$ISSUE"/);
      expect(text).not.toMatch(/--retry-launch "\$WORKTREE_REQUEST"/);
    }
  });

  it("keeps leases alive and stops mutation on lease loss", () => {
    expect(fleet).toContain("GUARD auto claim");
    expect(fleet).toContain("GUARD auto renew");
    expect(fleet).toMatch(/every 10 minutes/);
    expect(fleet).toMatch(/Lease loss stops all mutation immediately/);
  });

  it("requires authority before implementation and merge", () => {
    expect(fleet).toContain("GUARD auto auth-check");
    expect(fleet).toContain("--phase plan");
    expect(fleet).toContain("--phase merge --pr PR");
    expect(fleet).toContain("founder-resume");
    expect(fleet).toMatch(/silence as approval/);
  });

  it("requires fresh review of each exact head and records repairs", () => {
    for (const command of ["review-open", "review-send", "review-wait", "review-read", "repair-record"]) expect(fleet).toContain(command);
    expect(fleet).toMatch(/new review chat.*new head/i);
    expect(fleet).toMatch(/Silence, timeout, stale SHA, or ambiguous output is not approval/);
  });

  it("places exact-head verification after review and CI", () => {
    const review = fleet.indexOf("## Serialized review, repair, and merge");
    const verify = fleet.indexOf("GUARD orca verify-head");
    expect(review).toBeGreaterThan(-1);
    expect(verify).toBeGreaterThan(review);
    expect(fleet).toContain("--match-head-commit");
    expect(fleet).toMatch(/head changes after verification, verify again/i);
  });

  it("deletes only chats created by the run", () => {
    expect(fleet).toMatch(/review-delete --page PAGE --message-file FILE/);
    expect(fleet).toMatch(/mismatch must refuse deletion/i);
  });
});

describe("orca-fleet safety", () => {
  it("limits concurrency and keeps one durable task and worker per issue", () => {
    expect(fleet).toMatch(/up to three independent issues/i);
    expect(fleet).toMatch(/For each issue create one durable Task/);
    expect(fleet).toMatch(/Start at most three workers/);
    expect(fleet).toMatch(/one worker per issue/i);
  });

  it("claims and authorizes every issue before launch", () => {
    const claim = fleet.indexOf("GUARD auto claim");
    const start = fleet.indexOf("orchestration worker-start");
    expect(claim).toBeGreaterThan(-1);
    expect(claim).toBeLessThan(start);
    expect(fleet).toContain("GUARD auto auth-check");
    expect(fleet).toMatch(/claim nothing/i);
  });

  it("binds native receipts durably and fails closed on ambiguity", () => {
    expect(fleet).toContain("GUARD auto bind-native");
    expect(fleet).toMatch(/--native-run NATIVE_RUN --task TASK_ID --dispatch DISPATCH_ID/);
    expect(fleet).toContain("--dispatch pending:START_REQUEST");
    const launch = fleet.slice(fleet.indexOf("## Start one worker per issue"));
    expect(launch.indexOf("--dispatch pending:START_REQUEST")).toBeLessThan(launch.indexOf("orchestration worker-start"));
    expect(fleet).toContain("--phase plan");
    expect(fleet).toContain("--phase merge --pr PR");
    expect(fleet).toMatch(/provisional binding blocks takeover/i);
    expect(fleet).toMatch(/Ambiguity means leave the applicable old or provisional binding intact and stop/);
  });

  it("does not infer worker failure from silence or use raw detached workers", () => {
    expect(fleet).toMatch(/Do not infer failure from silence/);
    expect(fleet).toMatch(/unverifiable worker is still potentially active/i);
    expect(fleet).toMatch(/Never use .*raw background shells, ad-hoc PTYs, or detached agents/i);
  });

  it("serializes fresh review, exact-head verification and merge", () => {
    expect(fleet).toMatch(/Parallelism ends at review/);
    expect(fleet).toMatch(/one issue at a time/);
    expect(fleet).toContain("GUARD orca verify-head");
    expect(fleet).toContain("--match-head-commit");
  });

  it("unbinds the exact dispatch before guarded native cleanup", () => {
    const unbind = fleet.indexOf("GUARD auto unbind-native");
    const cleanup = fleet.indexOf("GUARD orca cleanup");
    const release = fleet.indexOf("GUARD auto release");
    expect(unbind).toBeGreaterThan(-1);
    expect(cleanup).toBeGreaterThan(unbind);
    expect(release).toBeGreaterThan(cleanup);
    expect(fleet).toMatch(/worktree rm --delete-branch/);
  });
});

describe("agent package distribution", () => {
  const readJson = (relativePath: string) => JSON.parse(readFileSync(join(root, relativePath), "utf8"));

  it("exposes the same canonical skills without a second copy", () => {
    const marketplace = readJson(".claude-plugin/marketplace.json");
    const plugin = readJson(".claude-plugin/plugin.json");
    const pkg = readJson("package.json");
    expect(marketplace.plugins).toEqual(expect.arrayContaining([expect.objectContaining({ name: pkg.name, source: "./" })]));
    expect(plugin.name).toBe(pkg.name);
    expect(plugin).not.toHaveProperty("version");
    expect(pkg.pi.skills).toContain("./skills");
  });

  it("ships installed-package Pi and Claude guard adapters", () => {
    const pkg = readJson("package.json");
    const mcp = readJson(".mcp.json");
    const extension = readFileSync(join(root, "extensions", "orca.ts"), "utf8");
    const server = readFileSync(join(root, "bin", "orca-orchestrator-mcp.mjs"), "utf8");
    expect(pkg.files).toEqual(expect.arrayContaining([".claude-plugin", ".mcp.json", "bin", "extensions", "skills"]));
    expect(extension).toContain('name: "orca_guard"');
    expect(server).toContain('name: "orca_guard"');
    expect(mcp.mcpServers["orca-orchestrator"].args[0]).toContain("${CLAUDE_PLUGIN_ROOT}");
    expect(mcp.mcpServers["orca-orchestrator"].env.ORCA_REPO_ROOT).toBe("${CLAUDE_PROJECT_DIR}");
  });

  it("uses only native commands and flags that exist", () => {
    const fleet = read("orca-fleet");
        for (const text of [fleet]) {
      // `orca runtime status` was never a command; readiness is `orca status --json`.
      expect(text).not.toContain('"$ORCA" runtime status');
    }
    // run-show takes --id, not --run.
    expect(fleet).toContain('orchestration run-show --environment local --id "$NATIVE_RUN"');
    expect(fleet).not.toContain("run-show --run");
    // Creation flags are rejected for an existing worktree, so the fleet start passes none.
    const start = fleet.slice(fleet.indexOf("--task \"$TASK_ID\""));
    const block = start.slice(0, start.indexOf("--json"));
    for (const flag of ["--name", "--setup", "--repo", "--base-branch", "--display-name", "--comment"]) {
      expect(block).not.toContain(flag);
    }
  });
});

describe("operator fix requests route to the worker", () => {
  const flow = fleet;
  it("routes repairs to proven live workers and stops on unverifiable liveness", () => {
    expect(fleet).toContain("## When the operator asks you to fix an issue or PR that already has a worker");
    expect(fleet).toMatch(/route the fix to the worker/);
    expect(fleet).toMatch(/\*\*every\*\* dispatch on that Task and worktree/);
    expect(fleet).toMatch(/native `worker-show` proves is `liveness: live` and idle/);
    expect(fleet).toContain("on `unverifiable`, inspect and report without sending or relaunching");
    expect(fleet).toContain("cannot wake the coordinator or detect a browser reply");
    expect(fleet).toMatch(/Do not edit, start a duplicate or bypass `launch-check`/);
  });
});
