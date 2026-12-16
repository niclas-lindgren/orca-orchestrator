// Per-repository configuration. Everything that differs between repositories lives in
// `orca.config.json` at the repository root; the tools themselves hold no repo-specific
// constants. A CLI process loads the config once (`loadConfig` + `setActiveConfig`) and the
// modules read it through `activeConfig()`; tests can pass their own object to `setActiveConfig`.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

export const CONFIG_FILE = "orca.config.json";

export class ConfigError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "ConfigError";
    this.code = code;
    this.details = details;
  }
}

const DEFAULTS = Object.freeze({
  defaultBranch: "main",
  stateDir: ".local/auto",
  workerInstructions: [],
  protectedDomains: [],
  autonomy: Object.freeze({ profile: "controlled-execution" }),
});

/** Repository root for `cwd`. A linked worktree resolves to the main checkout. */
export function resolveRepoRoot(cwd = process.cwd(), { requireCommonRoot = false } = {}) {
  const r = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, encoding: "utf8" });
  const common = r.status === 0 ? r.stdout.trimEnd() : "";
  if (isAbsolute(common) && basename(common) === ".git") return dirname(common);
  if (requireCommonRoot) {
    throw new ConfigError("GIT_COMMON_ROOT_UNRESOLVED", `Cannot locate the main checkout's .git common directory from ${cwd}${common ? ` (Git reported ${common})` : ""}. Run the guard from the intended repository checkout or linked worktree.`);
  }
  return resolve(cwd);
}

/**
 * Where to read the config from. The config is versioned with the branch, so a linked worktree's own
 * copy wins (a config change can be exercised in its own PR); otherwise the main checkout's is used.
 * Leases, worktrees and dispatch records always stay in the main checkout (`resolveRepoRoot`).
 */
export function resolveConfigRoot(cwd = process.cwd(), repoRoot = resolveRepoRoot(cwd)) {
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" });
  const here = top.status === 0 ? top.stdout.trim() : null;
  return here && existsSync(join(here, CONFIG_FILE)) ? here : repoRoot;
}

const stemPattern = (stems) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${stems.join("|")})`, "iu");

function compileDomain(def, index) {
  const where = `protectedDomains[${index}]`;
  if (!def || typeof def.id !== "string" || !def.id) throw new ConfigError("CONFIG_INVALID", `${where}.id must be a non-empty string`);
  const list = (key) => {
    const value = def[key] ?? [];
    if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
      throw new ConfigError("CONFIG_INVALID", `${where}.${key} must be an array of strings`);
    }
    return value;
  };
  const words = list("words");
  const paths = list("paths");
  try {
    return {
      id: def.id,
      labels: list("labels").map((l) => l.toLowerCase()),
      words: words.length ? stemPattern(words) : /(?!)/u,
      paths: paths.map((p) => new RegExp(p, "i")),
    };
  } catch (error) {
    throw new ConfigError("CONFIG_INVALID", `${where} has an invalid pattern: ${error.message}`);
  }
}

/** Validate a parsed config object and apply defaults. */
export function normalizeConfig(raw, { repoRoot = ".", origin = null } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ConfigError("CONFIG_INVALID", "config must be a JSON object");
  const config = { ...DEFAULTS, ...raw };
  const str = (key, value) => {
    if (typeof value !== "string" || !value.trim()) throw new ConfigError("CONFIG_INVALID", `${key} must be a non-empty string`);
    return value;
  };
  config.defaultBranch = str("defaultBranch", config.defaultBranch);
  config.stateDir = str("stateDir", config.stateDir);
  if (config.repo !== undefined) config.repo = str("repo", config.repo);
  if (config.gate !== undefined) {
    const gate = config.gate;
    if (!gate || typeof gate.command !== "string" || !Array.isArray(gate.args) || gate.args.some((a) => typeof a !== "string")) {
      throw new ConfigError("CONFIG_INVALID", "gate must be { command: string, args: string[] }");
    }
    config.gate = Object.freeze({ command: gate.command, args: Object.freeze([...gate.args]), label: [gate.command, ...gate.args].join(" ") });
  }
  if (config.review !== undefined) {
    str("review.projectId", config.review?.projectId);
    str("review.projectName", config.review?.projectName);
    if (config.review?.profileId !== undefined) str("review.profileId", config.review.profileId);
    if (config.review?.allowOutsideProject !== undefined && typeof config.review.allowOutsideProject !== "boolean") {
      throw new ConfigError("CONFIG_INVALID", "review.allowOutsideProject must be true or false");
    }
    config.review = Object.freeze({ ...config.review });
  }
  if (!Array.isArray(config.workerInstructions) || config.workerInstructions.some((l) => typeof l !== "string")) {
    throw new ConfigError("CONFIG_INVALID", "workerInstructions must be an array of strings");
  }
  if (!Array.isArray(config.protectedDomains)) throw new ConfigError("CONFIG_INVALID", "protectedDomains must be an array");
  config.protectedDomains = config.protectedDomains.map(compileDomain);
  // This profile is metadata for the upcoming trusted product-management adapter.
  // Never treat a mutable checkout's config as proof of founder consent.
  const autonomy = config.autonomy;
  if (!autonomy || typeof autonomy !== "object" || Array.isArray(autonomy) ||
      Object.keys(autonomy).some((key) => key !== "profile") ||
      !["controlled-execution", "product-manager"].includes(autonomy.profile)) {
    throw new ConfigError("CONFIG_INVALID", 'autonomy must be { "profile": "controlled-execution" | "product-manager" }');
  }
  config.autonomy = Object.freeze({ profile: autonomy.profile });
  config.repoRoot = repoRoot;
  config.origin = origin;
  return Object.freeze(config);
}

function readConfig(file, { optional = false } = {}) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      if (optional) return {};
      throw new ConfigError("CONFIG_MISSING", `${file} not found. Create it (see docs/configuration.md in orca-orchestrator).`);
    }
    throw new ConfigError("CONFIG_INVALID", `${file} cannot be loaded: ${error.message}`);
  }
}

export function loadConfig(configRoot, { repoRoot = configRoot } = {}) {
  const file = join(configRoot, CONFIG_FILE);
  return normalizeConfig(readConfig(file), { repoRoot, origin: file });
}

/** Validate the store before any configured CLI command or telemetry can open it. */
export function validateStateStore(config) {
  const { repoRoot, origin } = config;
  const rootConfig = join(repoRoot, CONFIG_FILE);
  const location = (setting, source) => {
    if (typeof setting !== "string" || !setting.trim()) {
      throw new ConfigError("CONFIG_INVALID", `${source}: stateDir must be a non-empty string`);
    }
    const stateDir = resolve(repoRoot, setting);
    const subpath = relative(repoRoot, stateDir);
    if (parse(setting).root || !subpath || isAbsolute(subpath) || subpath === ".." || subpath.startsWith(`..${sep}`)) {
      throw new ConfigError("STATE_DIR_OUTSIDE_REPO", `${source}: stateDir must be a relative path inside the Git common-dir checkout ${repoRoot}; got ${stateDir}.`, { stateDir });
    }
    return stateDir;
  };
  const stateDir = location(config.stateDir, origin);
  if (origin !== rootConfig) {
    // Only storage identity comes from the common checkout. All other settings
    // still come from the worktree's config, including proposed policy changes.
    const root = readConfig(rootConfig, { optional: true });
    if (!root || typeof root !== "object" || Array.isArray(root)) {
      throw new ConfigError("CONFIG_INVALID", `${rootConfig}: config must be a JSON object`, { stateDir });
    }
    const expectedStateDir = location(Object.hasOwn(root, "stateDir") ? root.stateDir : DEFAULTS.stateDir, rootConfig);
    if (stateDir !== expectedStateDir) {
      throw new ConfigError("STATE_DIR_MISMATCH", `${origin} selects ${stateDir}, but the shared store defined by ${rootConfig} (or its default) is ${expectedStateDir}. Align stateDir or run the guard from the main checkout; no state was opened.`, { stateDir, expectedStateDir });
    }
  }
  // Reject a redirected directory or database. A missing component is allowed
  // for first use, but an existing symlink (even a dangling one) is not.
  let path = repoRoot;
  for (const name of [...relative(repoRoot, stateDir).split(sep), "state.db"]) {
    path = join(path, name);
    try {
      if (!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
    } catch (error) {
      throw new ConfigError("STATE_DIR_UNSAFE", `Cannot verify the shared state store at ${path}: ${error.message}`, { stateDir });
    }
    throw new ConfigError("STATE_DIR_UNSAFE", `The shared state store cannot use the symlink ${path}. Run the guard with a store inside the main checkout.`, { stateDir });
  }
  return stateDir;
}

let active = null;
export function setActiveConfig(config) {
  active = config;
}

/** Load and activate the config visible from a repository checkout or linked worktree. */
export function activateRepositoryConfig(cwd = process.cwd()) {
  const repoRoot = resolveRepoRoot(cwd);
  const config = loadConfig(resolveConfigRoot(cwd, repoRoot), { repoRoot });
  setActiveConfig(config);
  return config;
}

export function activeConfig() {
  if (!active) throw new ConfigError("CONFIG_NOT_LOADED", "no orca config is active; load one with loadConfig() first");
  return active;
}

/** A setting that some commands need and others do not; fail with a precise code when absent. */
export function requireSetting(key) {
  const config = activeConfig();
  const value = key.split(".").reduce((o, k) => o?.[k], config);
  if (value === undefined) throw new ConfigError("CONFIG_INCOMPLETE", `${CONFIG_FILE} must define "${key}" for this command`);
  return value;
}

/** `owner/name` for GitHub calls: the config value, else the origin remote. */
export function repoSlug(config = activeConfig(), cwd = config.repoRoot) {
  if (config.repo) return config.repo;
  const r = spawnSync("git", ["remote", "get-url", "origin"], { cwd, encoding: "utf8" });
  const match = r.status === 0 ? /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\s*$/.exec(r.stdout.trim()) : null;
  if (!match) throw new ConfigError("CONFIG_INCOMPLETE", `cannot determine the GitHub repository; set "repo" in ${CONFIG_FILE}`);
  return match[1];
}

/** The active config if one is loaded, else null. */
export function peekConfig() {
  return active;
}
