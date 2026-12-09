// Typed, deterministic "next permissible action" for one issue. Read-only: it
// reduces `resumeReport` to a closed set of operations so a coordinator branches on
// an enum rather than prose. It never starts, stops, merges or mutates anything,
// and an unknown or unreadable state always yields STOP (fail closed).
import { resumeReport } from "./resume.mjs";

/**
 * Closed operation vocabulary. `mutates` says whether performing it changes state;
 * `authority` names what must hold before the coordinator performs it. A verdict is
 * never merge authority: MERGE is not an operation here by design.
 */
export const OPERATIONS = Object.freeze({
  STOP: { mutates: false, authority: "none" },
  WAIT: { mutates: false, authority: "none" },
  INSPECT: { mutates: false, authority: "none" },
  CLAIM_AND_LAUNCH: { mutates: true, authority: "claim a fresh lease, then pass launch-check" },
  ADOPT_AND_ATTACH: { mutates: true, authority: "adopt the inspected run with its exact --from-run id" },
  ADOPT_AND_REVIEW: { mutates: true, authority: "adopt the inspected run, then verify the exact head before review" },
  ADOPT_AND_RELAUNCH: { mutates: true, authority: "adopt the inspected run; unbind only a provably exited dispatch; pass launch-check" },
  RECREATE_WORKTREE: { mutates: true, authority: "adopt the inspected run; confirm branch and head after creation" },
  CLEANUP: { mutates: true, authority: "live lease and guarded cleanup receipt" },
});

// Recommendation code -> operation. Anything absent maps to STOP.
const MAP = Object.freeze({
  START_FRESH: "CLAIM_AND_LAUNCH",
  LAUNCH_WORKER_IN_EXISTING_WORKTREE: "ADOPT_AND_RELAUNCH",
  RESTART_WORKER_ON_SAME_TASK: "ADOPT_AND_RELAUNCH",
  RECREATE_WORKTREE_FOR_BRANCH: "RECREATE_WORKTREE",
  ATTACH_LIVE_WORKER: "ADOPT_AND_ATTACH",
  WORKER_COMPLETED: "ADOPT_AND_REVIEW",
  CLEANUP: "CLEANUP",
  LEASE_LIVE: "WAIT",
  WORKER_UNVERIFIABLE: "INSPECT",
  BINDING_UNRESOLVED: "INSPECT",
});

/** @param {ReturnType<typeof resumeReport>} report */
export function nextActionFrom(report) {
  const code = report?.recommendation;
  let operation = (report?.ok === true && typeof code === "string" && MAP[code]) || "STOP";
  // An expired run for the issue must be adopted by its exact run id, never claimed over.
  if (operation === "CLAIM_AND_LAUNCH" && report.lease) operation = "ADOPT_AND_RELAUNCH";
  const spec = OPERATIONS[operation];
  return {
    ok: true,
    issue: report?.issue ?? null,
    operation,
    mutates: spec.mutates,
    requiredAuthority: spec.authority,
    basis: typeof code === "string" ? code : "UNKNOWN",
    reason: operation === "STOP" && !MAP[code] ? (report?.reason ?? "state could not be classified; a person must decide") : (report?.reason ?? ""),
    // Identity the next mutating call must still verify itself; this verdict is a hint, not a receipt.
    observed: {
      leaseRunId: report?.lease?.runId ?? null,
      leaseLive: report?.lease?.live ?? null,
      dispatchId: report?.binding?.dispatchId ?? null,
      bindingProvisional: report?.binding?.provisional ?? null,
      worktreeHead: report?.worktree?.head ?? null,
      prs: (report?.prs ?? []).map((p) => ({ number: p.number, state: p.state, head: p.headRefOid ?? null })),
    },
    commands: report?.next ?? [],
    errors: report?.errors ?? [],
  };
}

/** @param {Parameters<typeof resumeReport>[0]} options */
export function nextAction(options) {
  return nextActionFrom(resumeReport(options));
}
