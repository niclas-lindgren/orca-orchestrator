// `learn` subcommands for pre-registered experiments and hypothesis lifecycle. Each prints one JSON receipt.
import { readFileSync, statSync } from "node:fs";
import { repoSlug } from "../config.mjs";
import { openLearningDb } from "./storage.mjs";
import { analyzeExperiment, recordResult, registerExperiment, validateRegistration, validateResult } from "./experiment.mjs";
import { advance, measure, propose, queryKnowledge, show, validateProposal } from "./hypothesis.mjs";

export const LIFECYCLE_COMMANDS = ["experiment-register", "experiment-result", "experiment-analyze", "hypothesis-propose", "hypothesis-advance", "hypothesis-measure", "hypothesis-show", "knowledge-query"];
const bad = (error) => ({ code: 2, result: { ok: false, code: "INVALID_ARGS", error } });

export function runLifecycle(argv, { repoRoot, now = Date.now() }) {
  const [command, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 2) {
    if (!rest[i]?.startsWith("--") || rest[i + 1] === undefined || rest[i + 1].startsWith("--") || rest[i].slice(2) in flags) return bad("expected unique --flag value pairs");
    flags[rest[i].slice(2)] = rest[i + 1];
  }
  if (command === "knowledge-query") {
    if (Object.keys(flags).some((k) => !["owner", "category", "include-stale"].includes(k))) return bad("only --owner, --category and --include-stale true are accepted");
    let db;
    try {
      db = openLearningDb(repoRoot);
      const result = queryKnowledge(db, repoSlug(), { owner: flags.owner, category: flags.category, includeStale: flags["include-stale"] === "true", now });
      return { code: result.ok ? 0 : 2, result };
    } catch (error) { return { code: 1, result: { ok: false, code: "LEARN_UNAVAILABLE", error: String(error?.message ?? error) } }; } finally { db?.close(); }
  }
  const wantsInput = !["experiment-analyze", "hypothesis-show"].includes(command);
  if (Object.keys(flags).some((k) => k !== (wantsInput ? "input" : "id"))) return bad(wantsInput ? "only --input FILE is accepted" : "only --id is accepted");
  let input;
  if (wantsInput) {
    if (!flags.input) return bad("--input FILE is required");
    try {
      if (statSync(flags.input).size > 65_536) return bad("input exceeds 64 KiB");
      input = JSON.parse(readFileSync(flags.input, "utf8"));
    } catch { return bad("input must be a readable JSON file"); }
  } else if (!flags.id) return bad("--id is required");
  let db;
  try {
    const repo = repoSlug();
    let checked;
    if (command === "experiment-register") checked = validateRegistration(input);
    else if (command === "experiment-result") checked = validateResult(input);
    else if (command === "hypothesis-propose") checked = validateProposal(input);
    if (checked?.error) return bad(checked.error);
    db = openLearningDb(repoRoot);
    let result;
    if (command === "experiment-register") result = registerExperiment(db, repo, checked.registration);
    else if (command === "experiment-result") result = recordResult(db, repo, checked.result);
    else if (command === "experiment-analyze") result = analyzeExperiment(db, repo, flags.id);
    else if (command === "hypothesis-propose") result = propose(db, repo, checked.proposal, now);
    else if (command === "hypothesis-advance") result = advance(db, repo, input, now);
    else if (command === "hypothesis-measure") result = measure(db, repo, { ...input, now });
    else result = show(db, repo, flags.id);
    return { code: result.ok === false ? (result.code === "INVALID_ARGS" ? 2 : 1) : 0, result: { ...result, repo } };
  } catch (error) {
    return { code: 1, result: { ok: false, code: "LEARN_UNAVAILABLE", error: String(error?.message ?? error) } };
  } finally { db?.close(); }
}
