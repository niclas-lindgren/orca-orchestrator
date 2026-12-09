// Read-only evidence status for a real-repository pilot: what the installed package has actually
// collected, what is still missing and the exact next step for each gap. It reads durable state only,
// starts nothing and claims nothing: a "done" item means evidence exists, never that a change is good.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { repoSlug } from "../config.mjs";
import { analyzeExperiment } from "../learn/experiment.mjs";
import { openLearningDb } from "../learn/storage.mjs";
import { admissionLogFile } from "./admission.mjs";

const PKG_VERSION = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
export const PILOT_TERMINAL_RUNS = 20;
export const PILOT_COVERAGE = 0.95;

const safe = (fn, fallback) => { try { return fn(); } catch { return fallback; } };
const item = (id, title, status, detail, how) => ({ id, title, status, detail, ...(status === "done" ? {} : { how }) });

export function pilotReport({ repoRoot, stateDir, stateDb, now = Date.now() }) {
  const items = [];
  let learning = null;
  let repo = null;
  if (existsSync(join(stateDir, "learning.db"))) {
    learning = safe(() => openLearningDb(repoRoot), null);
    repo = safe(() => repoSlug(), null);
  }
  const q = (sql, ...args) => safe(() => (learning && repo ? learning.prepare(sql).get(repo, ...args) : null), null);
  try {
    const registered = q("SELECT COUNT(*) AS n FROM learning_runs WHERE repo = ?")?.n ?? 0;
    const observed = q("SELECT COUNT(*) AS n FROM learning_runs r JOIN observations o ON o.repo = r.repo AND o.run_id = r.run_id AND o.issue = r.issue WHERE r.repo = ?")?.n ?? 0;
    const coverage = registered ? observed / registered : null;
    const guardRunRows = safe(() => stateDb.prepare("SELECT run_id FROM runs WHERE run_id IS NOT NULL").all().map((r) => r.run_id), []);
    const known = new Set(safe(() => learning.prepare("SELECT run_id FROM learning_runs WHERE repo = ?").all(repo).map((r) => r.run_id), []));
    const holders = new Map();
    for (const id of guardRunRows) holders.set(id, (holders.get(id) ?? 0) + 1);
    // A run id shared by several issues cannot identify one issue-run; it is reported, never registered by guess.
    const ambiguous = guardRunRows.filter((id) => holders.get(id) > 1 && !known.has(id)).length;
    const unregistered = guardRunRows.filter((id) => !known.has(id) && holders.get(id) === 1).length;
    items.push(item("run-registration", "Issue-runs are registered at claim", registered > 0 && unregistered === 0 ? "done" : registered > 0 ? "partial" : "missing",
      `${registered} registered; ${guardRunRows.length} guard run(s) in the lease store, ${unregistered} not registered (claimed before this package version registered runs, or through another path)${ambiguous ? `, ${ambiguous} with a run id shared by several issues that cannot be registered` : ""}`,
      unregistered ? "Run `GUARD orca register-existing-runs` to backfill them with an unknown package version, then `GUARD orca finalize-learning`. New claims register automatically." : "Claim an issue through the installed CLI or adapter (`auto claim`, or `orca fleet-start`); nothing else is needed."));
    const coverageMet = observed >= PILOT_TERMINAL_RUNS && coverage >= PILOT_COVERAGE;
    items.push(item("terminal-coverage", `At least ${PILOT_TERMINAL_RUNS} terminal runs with >=${PILOT_COVERAGE * 100}% observation coverage`,
      coverageMet ? "done" : observed > 0 ? "partial" : "missing",
      `${observed} observed of ${registered} registered${coverage === null ? "" : ` (${(coverage * 100).toFixed(0)}%)`}; the denominator is registered runs only`,
      `Deliver more issues to a terminal outcome, then run \`GUARD orca finalize-learning\` (it also runs before cleanup and on each dispatcher wake). Need ${Math.max(0, PILOT_TERMINAL_RUNS - observed)} more terminal run(s).`));
    const usage = q("SELECT COUNT(*) AS n, COUNT(DISTINCT run_id) AS runs FROM usage_records WHERE repo = ?");
    items.push(item("usage", "Token/cost usage records exist", usage?.n > 0 ? (registered && usage.runs < registered ? "partial" : "done") : "missing",
      `${usage?.n ?? 0} record(s) across ${usage?.runs ?? 0} of ${registered} registered run(s); runs without usage are unknown, not free`,
      "Record usage only from provider or Orca receipts with `orca-orchestrator learn usage --input FILE`; never estimate subscription usage."));
    const experiments = q("SELECT COUNT(*) AS n FROM experiments WHERE repo = ?")?.n ?? 0;
    const experimentSummaries = learning && repo ? safe(() => learning.prepare("SELECT id FROM experiments WHERE repo = ? ORDER BY id").all(repo).map((e) => {
      const a = analyzeExperiment(learning, repo, e.id);
      return { id: e.id, verdict: a.verdict, pairs: a.pairs, kind: a.kind };
    }), []) : [];
    const decided = experimentSummaries.some((e) => e.pairs.recorded >= e.pairs.planned);
    items.push(item("experiment", "A pre-registered experiment has run to its planned pairs", decided ? "done" : experiments ? "partial" : "missing",
      experiments ? experimentSummaries.map((e) => `${e.id}: ${e.pairs.recorded}/${e.pairs.planned} pairs, ${e.verdict}`).join("; ") : "no experiment registered",
      "STOP for the operator: a live experiment needs an approved budget. Register it with `learn experiment-register`, run the paired tasks, record each with `learn experiment-result`, then `learn experiment-analyze`."));
    const hyp = learning && repo ? safe(() => learning.prepare("SELECT state, COUNT(*) AS n FROM hypotheses WHERE repo = ? GROUP BY state").all(repo), []) : [];
    const states = Object.fromEntries(hyp.map((h) => [h.state, h.n]));
    items.push(item("hypothesis-cycle", "A hypothesis reached a measured post-adoption decision", (states.validated ?? 0) + (states["rollback-needed"] ?? 0) > 0 ? "done" : hyp.length ? "partial" : "missing",
      hyp.length ? Object.entries(states).map(([k, v]) => `${k}: ${v}`).join(", ") : "no hypotheses",
      "Needs real evidence: `learn propose` output -> `hypothesis-propose` -> experiment -> human-approved adoption -> enough later runs -> `hypothesis-measure`."));
  } finally { try { learning?.close(); } catch { /* best effort */ } }

  const logLines = safe(() => readFileSync(admissionLogFile(stateDir), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)), []);
  const decisions = [...new Set(logLines.map((l) => l.decision))];
  items.push(item("admission", "Host admission was measured on the real host", logLines.length ? "done" : "missing",
    logLines.length ? `${logLines.length} measurement(s); decisions seen: ${decisions.join(", ")}; last available ${logLines.at(-1).availableMb} of ${logLines.at(-1).totalMb} MB` : "no measurement recorded",
    "Run `GUARD orca admission --kind gate` (and `worker`) on the constrained host, ideally while a gate or install runs."));

  const count = (sql) => safe(() => stateDb.prepare(sql).get().n, 0);
  const transfers = count("SELECT COUNT(*) AS n FROM run_transfers");
  const checkpoints = safe(() => readdirSync(join(stateDir, "checkpoints")).filter((f) => f.endsWith(".json")).length, 0);
  items.push(item("recovery", "A checkpoint and an adoption/handover were exercised", transfers && checkpoints ? "done" : transfers || checkpoints ? "partial" : "missing",
    `${checkpoints} checkpoint(s), ${transfers} adoption/handover transfer(s)`,
    "Have a worker run `auto checkpoint-write`, interrupt it, then `orca resume-report` and `orca checkpoint-reconcile`, and `auto adopt` as the successor."));
  const grants = count("SELECT COUNT(*) AS n FROM resource_tokens");
  items.push(item("resource-custody", "A fenced resource grant was used", grants ? "done" : "missing", `${grants} grant(s) ever issued`,
    "Take the review-browser slot with `auto resource-acquire` around a real review and release it."));
  const receipts = safe(() => stateDb.prepare("SELECT op, COUNT(*) AS n FROM delivery_receipts GROUP BY op").all(), []);
  const ops = Object.fromEntries(receipts.map((r) => [r.op, r.n]));
  items.push(item("delivery-receipts", "Exact-head verification and review authorization were recorded", ops.verify && ops["review-authorize"] ? "done" : ops.verify || ops["review-authorize"] ? "partial" : "missing",
    `verify ${ops.verify ?? 0}, review-authorize ${ops["review-authorize"] ?? 0}, merge ${ops.merge ?? 0}`,
    "A verify receipt is written only when `orca verify-head` SUCCEEDS on version 0.5.12 or later (a failed, timed-out or out-of-memory gate records nothing, and earlier runs cannot be backfilled). Re-run it on the PR head when the host is idle, then record the review with `orca review-authorize`. `orca merge` stays off unless `delivery.mergeEnabled` is set."));
  const fleetLog = existsSync(join(stateDir, "fleet-control.log"));
  items.push(item("fleet-control", "Dispatch pause/resume was exercised", fleetLog ? "done" : "missing", fleetLog ? "control receipts exist" : "no control receipt",
    "Run `GUARD orca fleet-control --action status`, then pause and resume once with the printed revision."));

  const done = items.filter((i) => i.status === "done").length;
  return {
    ok: true, authorizes: false, at: now, repo, summary: { done, partial: items.filter((i) => i.status === "partial").length, missing: items.filter((i) => i.status === "missing").length, total: items.length },
    pilotSuccessClaimable: items.find((i) => i.id === "terminal-coverage")?.status === "done",
    items,
    nextSteps: items.filter((i) => i.status !== "done").map((i) => ({ id: i.id, how: i.how })),
    installedVersion: PKG_VERSION,
    note: "Evidence status only. A done item means evidence exists, not that a change is an improvement; this report starts nothing and authorizes nothing. The pilot-success claim needs the terminal-coverage item, and an experiment needs an operator-approved budget.",
  };
}
