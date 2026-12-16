import { spawnSync } from "node:child_process";
import { hostname } from "node:os";

const unproven = (reason) => ({ status: "unproven", reason });

// Orca 1.4.309 proves dispatch/terminal exit, but has no knowledge of our grant.
// A bare --dispatch label isn't proof of ownership: it may be stale after grant
// adoption or name a coordinator's child rather than the actual grant holder.
export function observeResourceHolder({ dispatchId, owner, host }, { repoRoot, exec = spawnSync, localHost = hostname() }) {
  if (!/^ctx_[a-zA-Z0-9_-]+$/.test(dispatchId ?? "")) return unproven("invalid-dispatch-id");
  if (host !== "local" && host !== localHost) return unproven("grant-host-not-local");
  let call;
  try {
    call = exec("orca", ["orchestration", "worker-show", "--environment", "local", "--dispatch", dispatchId, "--json", "--full"],
      { cwd: repoRoot, encoding: "utf8", timeout: 3_000 });
  } catch {
    return unproven("worker-show-failed");
  }
  if (call?.status !== 0 || call.error) return unproven("worker-show-failed");
  let receipt;
  try { receipt = JSON.parse(call.stdout); } catch { return unproven("worker-show-unreadable"); }
  if (receipt?.ok !== true || !receipt.result) return unproven("worker-show-no-result");
  const { dispatch, worker, projection, terminalResource } = receipt.result;
  if (dispatch?.id !== dispatchId || worker?.dispatchId !== dispatchId || projection?.dispatchId !== dispatchId) return unproven("dispatch-mismatch");
  if (dispatch.hostScope?.kind !== "local" || dispatch.hostScope?.hostId !== "local"
    || projection.host?.kind !== "local" || projection.host?.id !== "local") return unproven("native-host-mismatch");
  if (terminalResource?.ownerDispatchId !== dispatchId || projection.resource?.ownerDispatchId !== dispatchId
    || !terminalResource.id || projection.resource.id !== terminalResource.id) return unproven("terminal-resource-mismatch");
  // Match the complete owner label to the structured endpoint's exact session,
  // not a guessed identity for CLI workers or an arbitrary owner prefix.
  const endpoint = terminalResource.endpointIncarnation;
  const session = typeof endpoint === "string" && /^structured:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(endpoint)?.[1];
  if (!session) return unproven("missing-structured-session");
  if (dispatch.processIncarnation != null && dispatch.processIncarnation !== endpoint) return unproven("dispatch-session-mismatch");
  if (owner !== `orca_session_id:${session}` && owner !== session && owner !== `orca-session-${session}`) return unproven("owner-session-mismatch");
  if (projection.liveness?.verdict === "live") return { status: "live" };
  const settled = (worker.state === "failed" && worker.stage === "settled")
    || (worker.state === "stopped" && worker.stage === "process_stopped")
    || (worker.state === "abandoned" && worker.stage === "abandoned");
  if (!settled || dispatch.status !== "failed" || projection.outcome !== worker.state) return unproven("worker-not-settled");
  if (projection.liveness?.verdict !== "exited") return unproven("worker-exit-unproven");
  if (projection.resource.terminalState !== "released" || projection.resource.state !== "released" || projection.resource.releaseState !== "released"
    || terminalResource.ownershipState !== "released" || terminalResource.releaseState !== "released") return unproven("terminal-not-released");
  return { status: "dead", dispatchId, state: worker.state, stage: worker.stage, liveness: "exited", terminalState: "released" };
}
