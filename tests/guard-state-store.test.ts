import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const cli = fileURLToPath(new URL("../bin/orca-orchestrator.mjs", import.meta.url));
const configName = "orca.config.json";
const stateName = ".local/shared";
const resource = ["--resource", "review-browser"];
const custody = ["--issue", "60", "--owner", "fixture", "--run", "fixture-60"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const call = (cwd: string, ...args: string[]) => {
  const r = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
  expect(r.stdout, r.stderr).not.toBe("");
  return { status: r.status, result: JSON.parse(r.stdout) };
};

let fixture: string;
let main: string;
let linked: string;
let shared: string;
const configure = (cwd: string, stateDir: string) => writeFileSync(join(cwd, configName), JSON.stringify({ stateDir, repo: "fixture/state" }));

beforeEach(() => {
  fixture = realpathSync(mkdtempSync(join(tmpdir(), "guard-store-")));
  main = join(fixture, "main");
  linked = join(main, ".worktrees", "issue-60");
  shared = join(main, stateName);
  git(fixture, "init", "-qb", "main", main);
  configure(main, stateName);
  git(main, "add", configName);
  git(main, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
  git(main, "worktree", "add", "-qb", "agent/issue-60", linked);
  expect(call(main, "auto", "claim", ...custody).status).toBe(0);
  expect(call(main, "auto", "resource-acquire", ...resource, ...custody, "--host", "fixture", "--operation", "review").status).toBe(0);
});

afterEach(() => rmSync(fixture, { recursive: true, force: true }));

describe("guard state store identity", () => {
  it("uses the common store from a normal linked worktree, including from a subdirectory", () => {
    configure(linked, "./.local/shared/");
    const subdir = join(linked, "subdir");
    mkdirSync(subdir);
    const status = call(subdir, "auto", "resource-status", ...resource);
    expect(status).toMatchObject({ status: 0, result: { ok: true, repoRoot: main, stateDir: shared, grants: [{ resource: "review-browser", token: 1 }] } });
    rmSync(join(linked, configName));
    expect(call(subdir, "auto", "resource-status", ...resource)).toEqual(status);
    expect(existsSync(join(linked, stateName))).toBe(false);
  });

  it("rejects a divergent worktree config before status or reclaim can create the wrong store", () => {
    const alternate = join(main, ".local/empty");
    writeFileSync(join(linked, configName), JSON.stringify({ stateDir: ".local/empty", repo: "fixture/state", learning: { captureCommands: true } }));
    for (const command of ["resource-status", "resource-reclaim"]) {
      const refusal = call(linked, "auto", command, ...resource);
      expect(refusal).toMatchObject({ status: 2, result: { ok: false, code: "STATE_DIR_MISMATCH", repoRoot: main, stateDir: alternate, expectedStateDir: shared } });
      expect(refusal.result.error).toContain(join(linked, configName));
      expect(refusal.result.error).toContain(join(main, configName));
      expect(refusal.result).not.toHaveProperty("grants");
      expect(refusal.result).not.toHaveProperty("already");
      expect(existsSync(alternate)).toBe(false);
    }
    expect(call(linked, "orca", "status")).toMatchObject({ status: 2, result: { code: "STATE_DIR_MISMATCH" } });
    expect(call(main, "auto", "resource-status", ...resource).result.grants).toMatchObject([{ token: 1 }]);
  });

  it("reports a separate clone's distinct Git root and refuses paths that escape it", () => {
    const clone = join(fixture, "clone");
    git(fixture, "clone", "-q", main, clone);
    expect(git(clone, "rev-parse", "--path-format=absolute", "--git-common-dir")).toBe(join(clone, ".git"));
    expect(call(clone, "auto", "resource-status", ...resource)).toMatchObject({ status: 0, result: { ok: true, repoRoot: clone, stateDir: join(clone, stateName), grants: [] } });
    configure(clone, "../main/.local/shared");
    expect(call(clone, "auto", "resource-reclaim", ...resource)).toMatchObject({ status: 2, result: { ok: false, code: "STATE_DIR_OUTSIDE_REPO", repoRoot: clone, stateDir: shared } });
    expect(call(main, "auto", "resource-status", ...resource).result.grants).toMatchObject([{ token: 1 }]);
  });

  it("does not treat a config outside a Git checkout as a shared store", () => {
    configure(fixture, stateName);
    expect(call(fixture, "auto", "resource-status", ...resource)).toMatchObject({ status: 2, result: { ok: false, code: "GIT_COMMON_ROOT_UNRESOLVED" } });
    expect(existsSync(join(fixture, stateName))).toBe(false);
  });

  it("rejects a store redirected through a symlink", () => {
    const outside = join(fixture, "outside");
    mkdirSync(outside);
    configure(main, ".local/redirected");
    symlinkSync(outside, join(main, ".local/redirected"), "dir");
    expect(call(main, "auto", "resource-status", ...resource)).toMatchObject({ status: 2, result: { ok: false, code: "STATE_DIR_UNSAFE", repoRoot: main, stateDir: join(main, ".local/redirected") } });
    expect(existsSync(join(outside, "state.db"))).toBe(false);
  });
});
