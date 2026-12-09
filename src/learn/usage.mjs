// Attributable cost/token usage in the SAME learning database (no second telemetry store).
// A usage record is an immutable, bounded, sanitized fact about one registered issue-run:
// role + provider (+ model), token counts, and cost with an explicit kind. Nothing is
// inferred: absent values stay null (unknown, never zero); subscription usage is never
// converted into API dollars; estimated and billed dollars are summed separately.
// Reports are visibility only and authorize no spend, model or provider change.
const KEY = /^[a-z0-9][a-z0-9._:/-]{0,63}$/;
const HASH = /^[a-f0-9]{64}$/;
export const ROLES = ["coordinator", "worker", "reviewer", "other"];
export const SOURCES = ["provider-receipt", "orca-receipt", "operator-entered"];
export const COST_KINDS = ["billed", "estimated", "subscription", "unknown"];
export const MAX_RECORDS_PER_RUN = 200;
const ALLOWED = ["runId", "issue", "role", "provider", "model", "source", "inputTokens", "outputTokens", "costUsd", "costKind", "receiptDigest"];

const count = (v) => v === undefined || v === null || (Number.isSafeInteger(v) && v >= 0);

export function validateUsage(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "usage must be a JSON object" };
  const unknown = Object.keys(value).filter((k) => !ALLOWED.includes(k));
  if (unknown.length) return { error: `unknown field ${unknown[0]}; usage carries no prompts, transcripts or free text` };
  if (typeof value.runId !== "string" || !KEY.test(value.runId)) return { error: "runId must be a stable lowercase id" };
  if (!Number.isSafeInteger(value.issue) || value.issue < 1) return { error: "issue must be a positive integer" };
  if (!ROLES.includes(value.role)) return { error: `role must be one of ${ROLES.join(", ")}` };
  if (typeof value.provider !== "string" || !KEY.test(value.provider)) return { error: "provider must be a lowercase key such as anthropic or openai-codex" };
  if (value.model !== undefined && value.model !== null && (typeof value.model !== "string" || !KEY.test(value.model))) return { error: "model must be a lowercase key or omitted" };
  if (!SOURCES.includes(value.source)) return { error: `source must be one of ${SOURCES.join(", ")}` };
  if (!count(value.inputTokens) || !count(value.outputTokens)) return { error: "token counts must be non-negative integers or null; unknown is not zero" };
  if (!COST_KINDS.includes(value.costKind)) return { error: `costKind must be one of ${COST_KINDS.join(", ")}` };
  const cost = value.costUsd ?? null;
  if (cost !== null && (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0)) return { error: "costUsd must be a non-negative finite number or null" };
  if (["subscription", "unknown"].includes(value.costKind) && cost !== null) return { error: `costKind ${value.costKind} must not carry a dollar figure; subscription usage is not API spend and unavailable cost is never inferred` };
  if (["billed", "estimated"].includes(value.costKind) && cost === null) return { error: `costKind ${value.costKind} requires costUsd` };
  if (typeof value.receiptDigest !== "string" || !HASH.test(value.receiptDigest)) return { error: "receiptDigest must be the sha256 hex of the provider or Orca receipt that supports this record" };
  return { usage: { runId: value.runId, issue: value.issue, role: value.role, provider: value.provider, model: value.model ?? null, source: value.source,
    inputTokens: value.inputTokens ?? null, outputTokens: value.outputTokens ?? null, costUsd: cost, costKind: value.costKind, receiptDigest: value.receiptDigest } };
}

/** Immutable and idempotent per (run, receipt digest). Refuses unregistered runs: usage must be attributable. */
export function recordUsage(db, repo, usage) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const run = db.prepare("SELECT issue FROM learning_runs WHERE repo = ? AND run_id = ?").get(repo, usage.runId);
    if (!run || run.issue !== usage.issue) { db.exec("ROLLBACK"); return { ok: false, code: "UNREGISTERED_RUN", error: "usage must name a registered run for the same issue; unattributable usage is not stored" }; }
    const payload = JSON.stringify(usage);
    const prior = db.prepare("SELECT payload FROM usage_records WHERE repo = ? AND run_id = ? AND receipt_digest = ?").get(repo, usage.runId, usage.receiptDigest);
    if (prior) { db.exec("ROLLBACK"); return prior.payload === payload ? { ok: true, alreadyRecorded: true } : { ok: false, code: "USAGE_CONFLICT", error: "this receipt already backs a different usage record" }; }
    const n = db.prepare("SELECT COUNT(*) AS n FROM usage_records WHERE repo = ? AND run_id = ?").get(repo, usage.runId).n;
    if (n >= MAX_RECORDS_PER_RUN) { db.exec("ROLLBACK"); return { ok: false, code: "USAGE_LIMIT", error: `at most ${MAX_RECORDS_PER_RUN} usage records per run` }; }
    db.prepare("INSERT INTO usage_records(repo,run_id,issue,role,provider,model,source,input_tokens,output_tokens,cost_usd,cost_kind,receipt_digest,payload) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(repo, usage.runId, usage.issue, usage.role, usage.provider, usage.model, usage.source, usage.inputTokens, usage.outputTokens, usage.costUsd, usage.costKind, usage.receiptDigest, payload);
    db.exec("COMMIT");
    return { ok: true, alreadyRecorded: false };
  } catch (error) { try { db.exec("ROLLBACK"); } catch { /* already closed */ } throw error; }
}

/** Per role/provider usage with sample counts. Unknown stays unknown; kinds of cost are never merged. */
export function usageReport(db, repo) {
  const groups = db.prepare(`SELECT role, provider, COALESCE(model, 'unknown') AS model, COUNT(*) AS records,
      COUNT(DISTINCT run_id) AS runs,
      SUM(CASE WHEN input_tokens IS NOT NULL THEN 1 ELSE 0 END) AS inputTokenSamples, SUM(input_tokens) AS inputTokens,
      SUM(CASE WHEN output_tokens IS NOT NULL THEN 1 ELSE 0 END) AS outputTokenSamples, SUM(output_tokens) AS outputTokens,
      SUM(CASE WHEN cost_kind = 'billed' THEN 1 ELSE 0 END) AS billedRecords, SUM(CASE WHEN cost_kind = 'billed' THEN cost_usd END) AS billedUsd,
      SUM(CASE WHEN cost_kind = 'estimated' THEN 1 ELSE 0 END) AS estimatedRecords, SUM(CASE WHEN cost_kind = 'estimated' THEN cost_usd END) AS estimatedUsd,
      SUM(CASE WHEN cost_kind = 'subscription' THEN 1 ELSE 0 END) AS subscriptionRecords,
      SUM(CASE WHEN cost_kind = 'unknown' THEN 1 ELSE 0 END) AS unknownCostRecords
    FROM usage_records WHERE repo = ? GROUP BY role, provider, model ORDER BY role, provider, model`).all(repo);
  const registered = db.prepare("SELECT COUNT(*) AS n FROM learning_runs WHERE repo = ?").get(repo).n;
  const withUsage = db.prepare("SELECT COUNT(DISTINCT run_id) AS n FROM usage_records WHERE repo = ?").get(repo).n;
  const nullIfNone = (n, v) => (n > 0 ? v : null);
  return {
    authorizes: false,
    coverage: { registeredRuns: registered, runsWithUsage: withUsage, runsWithoutUsage: Math.max(0, registered - withUsage),
      scope: "registered runs only; a run without usage is unknown, not free" },
    groups: groups.map((g) => ({
      role: g.role, provider: g.provider, model: g.model, records: g.records, runs: g.runs,
      tokens: { inputSamples: g.inputTokenSamples, input: nullIfNone(g.inputTokenSamples, g.inputTokens), outputSamples: g.outputTokenSamples, output: nullIfNone(g.outputTokenSamples, g.outputTokens) },
      apiSpend: { billedRecords: g.billedRecords, billedUsd: nullIfNone(g.billedRecords, g.billedUsd), estimatedRecords: g.estimatedRecords, estimatedUsd: nullIfNone(g.estimatedRecords, g.estimatedUsd) },
      subscription: { records: g.subscriptionRecords, note: "subscription usage is not billable API spend; no quota or dollar value is inferred" },
      unknownCostRecords: g.unknownCostRecords,
    })),
    limitations: "Visibility only: records exist only where a receipt supplied them. Estimated and billed dollars are never merged, subscription usage is never priced, and averages across groups with different sample counts are not computed.",
  };
}
