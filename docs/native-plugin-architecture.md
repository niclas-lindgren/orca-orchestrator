# ADR: native Fleet Control boundary

Status: proposed; #22 foundation, **not completion**. Inspected 2026-12-09 against
installed Orca app 1.4.261. Package candidate: 0.4.15. This is not permission to
install a plugin, publish it or start agents.

## Runtime evidence

Ground truth was obtained from the session-selected `ORCA_CLI_COMMAND` executable,
not web documentation or a guessed SDK:

```text
skills get orca-plugin-authoring --json
skills get orca-plugin-authoring --reference references/manifest.md --json
skills get orca-plugin-authoring --reference references/host-api.md --json
skills get orca-plugin-authoring --reference references/cli.md --json
skills get orca-plugin-authoring --reference references/workflow.md --json
skills get orca-plugin-authoring --reference references/recipes.md --json
plugin validate examples/native-fleet-probe --json
plugin inspect examples/native-fleet-probe --json
plugin check examples/native-fleet-probe --json
```

The installed guide reports manifest format 2, plugin API major 1, host API 1.10.
The three plugin commands passed with no validation errors. Inspection requires
explicit consent for `trusted-worker`, `workspace:read` and `agent:read`.
**`plugin check` returned empty panels/editors; it does not execute or prove this
worker against live host services.** Unit tests use a simulated host. No plugin
was installed, loaded or approved; no paid agent run was started.

### Observed contract and limits

- Components/HTML panels exist; sidebar cards, task sources, connections, MCP
  servers and skills remain reserved contribution points. Use a panel later,
  not an invented Fleet Control sidebar-card API.
- A worker can call `workspace.list`, `workspace.readContext` and `agents.list`.
  A panel cannot call the worker-only workspace enumeration API. Workspace rows
  include host identity and truncation; never interpret a truncated response as
  complete fleet coverage.
- `agents.list` returns status/session/task-title data, **not** exact Task and
  dispatch custody, native liveness/exit evidence or issue-lease authority.
- The documented host API exposes no orchestration run/task/dispatch, guard
  lease/authority, review transport or guarded merge methods. Their absence from
  this guide is a compatibility limitation, not proof they can never exist.
- Workspace/agent events are UI/runtime notifications, not durable delivery
  receipts. They cannot independently finalize learning or prove completion.
- A trusted worker runs as the user's account on the Orca host. Read-only manifest
  capabilities are not an OS sandbox. Remote workspace rows do not imply worker
  code executes on that remote repository host. Panel focus is not repository
  identity. A paired server has no desktop; desktop actions, review browser and
  rendering need separate capability/routing proof.
- Tool hooks are not a universal enforcement boundary: the guide says only Claude
  Code waits on tool-before decisions; SSH/WSL agents are not hooked yet. Hook
  failures pass by default unless a supported hook declares `onError: deny`.
  Do not move authority enforcement into these hooks.

## Decision

Keep three layers, with no parallel lifecycle engine:

| Layer | Responsibility | Forbidden inference |
| --- | --- | --- |
| Native Orca | Runs, Tasks, dispatch/custody, workers, exit proof, worktrees | UI status cannot substitute for native receipts. |
| Portable shared core | Repository policy, leases/fencing, approvals, review/repair/exact-head guards, bounded learning | Verification alone is not merge authority. |
| Native plugin adapter | Read-only projections first; later explicit typed requests to the same core | No second scheduler, lease store, task graph or retry loop. |

Pi and Claude remain supported guard adapters. The native plugin is additive and
must not become necessary for headless delivery. Existing authority, lease,
fresh independent review, required CI, repair caps and guarded cleanup remain
unchanged. Missing/ambiguous identity or evidence never enables a mutation.

For #23, the plugin needs a versioned bounded projection containing authoritative
repo/run/task/dispatch identities, timestamps, completeness and source receipts,
not raw transcripts. For #24/#29, mutations must invoke the same deterministic
core operations as Pi/Claude with explicit repository/execution-host identity,
lease fencing, durable idempotency receipts and existing gates. A trusted worker
could eventually invoke the installed CLI on **its own** host, but that bridge
is not implemented or authorized by this ADR. Do not construct remote commands
from workspace titles/paths or use `terminal.sendText` as an RPC transport.

A future panel should communicate with its own worker through `plugin.request`.
No generic shell/network method or caller-supplied command will be exposed. An
unsupported native method or unreachable core returns an explicit unavailable
state, not a success-shaped empty dashboard or a fallback launch.

## Smallest executable slice

`examples/native-fleet-probe/` is a build-less, opt-in trusted worker with a single
`fleet.probe` command and request handler. It makes at most three native read
calls, pins agent reads to the captured workspace, feature-detects methods and
returns sanitized counts/completeness or explicit unknown/unavailable status.
No paths, titles, prompts, session IDs, shell calls, writes, timers or recovery
loops are emitted. Every result explicitly lacks delivery authority.

The probe is an example, not an automatically installed native plugin. Pi's
extension and Claude's MCP plugin do not load it. Its manifest version tracks the
package candidate. Runtime error text is not exported. Counts are diagnostic,
not token/cost telemetry, exit proof, coverage denominators or merge evidence.

## Remaining evidence and approval gate

#22 stays open. Before calling it complete:

1. Independently review the exact committed head and obtain human approval for
   loading this precise trusted worker with the two read capabilities above.
   Even read access can expose repository names/paths to the worker process.
2. Use the installed CLI's plugin guide to load the development plugin. Show the
   actual returned approval fingerprint/grants; do not guess or auto-approve.
3. Invoke `plugin dev request <absolute-plugin-dir> fleet.probe --data '{}' --json`
   against the approved worker. Preserve a sanitized response plus exact package
   head, app/runtime version and execution host. Prove actual read behavior,
   unsupported/denied methods and headless versus desktop routing separately.
4. Unload that exact development plugin after the test. Do not change the user's
   plugin-system setting or install it into production to make a probe pass.
5. Inspect relevant existing community plugin examples from the matching runtime
   source and validate cross-host/custody integration. Record upstream gaps with
   links before relying on absent APIs; no upstream report has been filed here.

The missing live worker invocation, community-source inspection and independent
exact-head review are explicit shortfalls, not simulated completion evidence.
Downstream dashboard/control work must respect these limitations.
