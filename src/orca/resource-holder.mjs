import { spawnSync } from "node:child_process";
import { hostname } from "node:os";

// Orca 1.4.309 proves dispatch/terminal exit, but has no knowledge of our grant.
// A bare --dispatch label isn't proof of ownership: it may be stale after grant
// adoption or name a coordinator's child rather than the actual grant holder.
export function observeResourceHolder({ dispatchId, owner, host }, { repoRoot, exec = spawnSync, localHost = hostname() }) {
  if (!/^ctx_[a-zA-Z0-9_-]+$/.test(dispatchId ?? "") || (host !== "local" && host !== localHost)) return null;
  try {
    const call = exec("orca", ["orchestration", "worker-show", "--environment", "local", "--dispatch", dispatchId, "--json", "--full"],
      { cwd: repoRoot, encoding: "utf8", timeout: 3_000 });
    if (call.status !== 0 || call.error) return null;
    const receipt = JSON.parse(call.stdout);
    if (receipt.ok !== true) return null;
    const { dispatch, worker, projection, terminalResource } = receipt.result;
    if (dispatch?.id !== dispatchId || worker?.dispatchId !== dispatchId || projection?.dispatchId !== dispatchId
      || dispatch.hostScope?.kind !== "local" || dispatch.hostScope?.hostId !== "local"
      || projection.host?.kind !== "local" || projection.host?.id !== "local"
      || terminalResource?.ownerDispatchId !== dispatchId || projection.resource?.ownerDispatchId !== dispatchId
      || !terminalResource.id || projection.resource.id !== terminalResource.id) return null;
    // No guessed identity for CLI workers or legacy owner labels. Structured
    // endpoints carry the actual Orca session ID even after terminal release.
    const session = /^structured:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(terminalResource.endpointIncarnation)?.[1];
    if (!session || (owner !== `orca_session_id:${session}` && owner !== session)) return null;
    if (projection.liveness?.verdict === "live") return { status: "live" };
    const settled = (worker.state === "failed" && worker.stage === "settled")
      || (worker.state === "stopped" && worker.stage === "process_stopped")
      || (worker.state === "abandoned" && worker.stage === "abandoned");
    if (!settled || dispatch.status !== "failed" || projection.outcome !== worker.state
      || projection.liveness?.verdict !== "exited" || projection.resource.terminalState !== "released"
      || projection.resource.state !== "released" || projection.resource.releaseState !== "released"
      || terminalResource.ownershipState !== "released" || terminalResource.releaseState !== "released") return null;
    return { status: "dead", dispatchId, state: worker.state, stage: worker.stage, liveness: "exited", terminalState: "released" };
  } catch {
    return null;
  }
}
