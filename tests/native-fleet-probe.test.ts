import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import activate, { probe } from "../examples/native-fleet-probe/worker.mjs";

function host(results: Record<string, unknown> = {}) {
  return {
    has: vi.fn((method: string) => Object.hasOwn(results, method)),
    call: vi.fn(async (method: string) => {
      const value = results[method];
      if (value instanceof Error) throw value;
      return value;
    }),
  };
}

describe("read-only native fleet capability probe (#22 foundation)", () => {
  it("requests only approved read capabilities and no lifecycle hooks", () => {
    const manifest = JSON.parse(readFileSync(new URL("../examples/native-fleet-probe/orca-plugin.json", import.meta.url), "utf8"));
    expect(manifest.capabilities).toEqual([{ kind: "workspace:read" }, { kind: "agent:read" }]);
    expect(Object.keys(manifest.contributes)).toEqual(["commands"]);
  });

  it("pins reads to captured context and emits only counts, not runtime private data", async () => {
    const h = host({
      "workspace.readContext": { workspaceId: "workspace-secret", branch: "private-branch" },
      "workspace.list": { workspaces: [{ path: "/private/path" }], truncated: true },
      "agents.list": { agents: [{ title: "private prompt", sessionId: "private-session", state: "done" }] },
    });
    const signal = new AbortController().signal;
    const result = await probe(h, signal);
    expect(h.call.mock.calls).toEqual([
      ["workspace.readContext", {}, { signal }],
      ["workspace.list", {}, { signal }],
      ["agents.list", { workspaceId: "workspace-secret" }, { signal }],
    ]);
    expect(result).toMatchObject({ diagnosticOnly: true, deliveryAuthority: "unavailable",
      workspaces: { status: "available", count: 1, truncated: true }, agents: { status: "available", count: 1 } });
    expect(JSON.stringify(result)).not.toMatch(/private|workspace-secret|done/);
  });

  it("does not turn unknown or missing sources into zero counts", async () => {
    const h = host({ "workspace.readContext": null, "workspace.list": {} });
    const result = await probe(h);
    expect(result.context.status).toBe("unknown_context");
    expect(result.workspaces).toEqual({ status: "unavailable", code: "invalid_response" });
    expect(result.agents).toEqual({ status: "unknown_context" });
    expect(h.call).toHaveBeenCalledTimes(2);
    expect((await probe(host())).workspaces).toEqual({ status: "unsupported" });
  });

  it("sanitizes errors and never retries or gains authority on failure", async () => {
    const error = Object.assign(new Error("secret raw runtime data"), { code: "consent_required" });
    const h = host({ "workspace.readContext": error, "workspace.list": error });
    const result = await probe(h);
    expect(result.workspaces).toEqual({ status: "unavailable", code: "consent_required" });
    expect(result.deliveryAuthority).toBe("unavailable");
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(h.call).toHaveBeenCalledTimes(2);
  });

  it("registers only the same bounded command/request without running on activation", async () => {
    const orca = { host: host(), commands: { register: vi.fn() }, panels: { handle: vi.fn() } };
    activate(orca);
    expect(orca.host.call).not.toHaveBeenCalled();
    expect(orca.commands.register.mock.calls[0][0]).toBe("fleet.probe");
    expect(orca.panels.handle.mock.calls[0][0]).toBe("fleet.probe");
    expect(await orca.commands.register.mock.calls[0][1]()).toEqual(
      await orca.panels.handle.mock.calls[0][1]({}, { signal: undefined }));
  });
});
