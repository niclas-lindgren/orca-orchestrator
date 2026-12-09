// Deliberately no filesystem, shell, network, storage, timers or lifecycle writes.
const METHODS = ["workspace.readContext", "workspace.list", "agents.list"];
const ERROR_CODES = new Set([
  "unknown_method", "capability_denied", "consent_required", "not_permitted",
  "rate_limited", "unavailable", "action_failed", "cancelled", "timeout",
  "invalid_request", "invalid_params", "conflict", "too_large",
]);

async function read(host, method, params, signal) {
  try {
    if (!host.has(method)) return { status: "unsupported" };
    return { status: "available", value: await host.call(method, params, { signal }) };
  } catch (error) {
    // Never return arbitrary runtime error text, paths, prompts or session identity.
    return { status: "unavailable", code: ERROR_CODES.has(error?.code) ? error.code : "action_failed" };
  }
}

export async function probe(host, signal) {
  const context = await read(host, METHODS[0], {}, signal);
  const workspaces = await read(host, METHODS[1], {}, signal);
  const workspaceId = context.value?.workspaceId;
  const hasContext = typeof workspaceId === "string" && workspaceId.length > 0;
  // Pin to the captured workspace, never a second implicit focused-workspace read.
  const agents = hasContext
    ? await read(host, METHODS[2], { workspaceId }, signal)
    : { status: "unknown_context" };
  const workspaceSummary = workspaces.status !== "available" ? workspaces
    : Array.isArray(workspaces.value?.workspaces) && typeof workspaces.value.truncated === "boolean"
      ? { status: "available", count: workspaces.value.workspaces.length, truncated: workspaces.value.truncated }
      : { status: "unavailable", code: "invalid_response" };
  const agentSummary = agents.status !== "available" ? agents
    : Array.isArray(agents.value?.agents)
      ? { status: "available", count: agents.value.agents.length }
      : { status: "unavailable", code: "invalid_response" };
  return {
    schemaVersion: 1,
    diagnosticOnly: true,
    deliveryAuthority: "unavailable",
    context: { status: context.status === "available"
      ? hasContext ? "available" : "unknown_context" : context.status },
    workspaces: workspaceSummary,
    agents: agentSummary,
    // A status row never proves custody, task/dispatch identity, exit or mergeability.
    limitations: ["no_guard_receipts", "no_native_task_dispatch_receipts", "no_exit_proof", "no_review_or_merge_authority"],
  };
}

export default function activate(orca) {
  orca.commands.register("fleet.probe", () => probe(orca.host));
  orca.panels.handle("fleet.probe", (_input, { signal }) => probe(orca.host, signal));
}
