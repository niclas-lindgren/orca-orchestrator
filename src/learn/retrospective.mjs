// Shared bounded handoff/terminal capture. This is evidence, never delivery authority.
// Immutable retry packets are written outside issue worktrees BEFORE SQLite is touched.
import { createHash } from "node:crypto";
import { readFileSync, mkdirSync, openSync, closeSync, writeFileSync, fsyncSync, fstatSync, readSync } from "node:fs";
import { resolve, join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { activeConfig, repoSlug } from "../config.mjs";
import { validateObservation, openLearningDb, recordObservation, learningReport, learningProposals } from "./cli.mjs";
import { insertObservationFindings } from "./storage.mjs";

const digest = (text) => createHash("sha256").update(text).digest("hex");
const object = (v) => v && typeof v === "object" && !Array.isArray(v);
const keys = (v, allowed) => object(v) && Object.keys(v).every((k) => allowed.includes(k));
const KEY = /^[a-z0-9][a-z0-9._:/-]{0,95}$/;
const HASH = /^[a-f0-9]{64}$/;
const SHA = /^[a-f0-9]{40}$/;
const SUBJECTS = ["went-well", "went-wrong", "avoidable-call", "incorrect-assumption", "blocker", "lesson"];
const DISPOSITIONS = ["confirmed", "fixed", "open", "disputed", "retracted"];
const VERSION = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
const fail = (code) => ({ ok: false, code, captureComplete: false, retainEvidence: true });

// Keep the canonical v1 finalizer shape: existing outcome-only rows and durable retries
// already use these receipts. An empty coordinator retrospective alone is not a match.
export function outcomeOnlyRetrospective(repo, { runId, issue, outcome, pr = null, headSha = null }) {
  const evidence = outcome === "merged"
    ? { kind: "github", digest: digest(`${repo}#${pr}@${headSha}`) }
    : { kind: "guard", digest: digest(`guard:${repo}:${issue}:${runId}:FAILED`) };
  return { schemaVersion: 1, runId, issue, headSha, phase: "terminal", outcome, pr,
    evidence: [evidence], findings: [], notes: [], nextAction: { kind: "none", component: null } };
}

function readOutcomeOnly(repo, payload) {
  const prior = JSON.parse(payload);
  if (prior.outcome !== "merged" && (prior.outcome !== "failed" || prior.pr !== null || prior.headSha !== null)) return null;
  const checked = validateRetrospective(outcomeOnlyRetrospective(repo, prior));
  return checked.ok && JSON.stringify(checked.packet) === payload ? checked : null;
}

export function validateRetrospective(value) {
  if (!keys(value, ["schemaVersion", "runId", "issue", "headSha", "phase", "outcome", "pr", "durationMs", "costUsd", "evidence", "findings", "notes", "nextAction"]) ||
      value.schemaVersion !== 1 || !["handoff", "terminal"].includes(value.phase) ||
      (value.phase === "handoff" ? value.outcome !== "pending" : !["merged", "blocked", "failed", "abandoned"].includes(value.outcome)) ||
      (value.pr !== undefined && value.pr !== null && (!Number.isSafeInteger(value.pr) || value.pr < 1))) return fail("INVALID_RETROSPECTIVE");
  if (!Array.isArray(value.evidence) || value.evidence.length > 32 ||
      value.evidence.some((e) => !keys(e, ["kind", "digest"]) || !["github", "guard", "native", "gate", "review"].includes(e.kind) || typeof e.digest !== "string" || !HASH.test(e.digest))) return fail("INVALID_RETROSPECTIVE");
  const evidence = [...new Map(value.evidence.map((e) => [e.kind + ":" + e.digest, { kind: e.kind, digest: e.digest }])).values()]
    .sort((a, b) => (a.kind + a.digest).localeCompare(b.kind + b.digest));
  const evidenceIds = new Set(evidence.map((e) => e.digest));
  if (value.phase === "terminal" && !evidence.length) return fail("EVIDENCE_REQUIRED");
  if (value.outcome === "merged" && (!value.pr || typeof value.headSha !== "string" || !SHA.test(value.headSha))) return fail("EVIDENCE_REQUIRED");
  if (!Array.isArray(value.findings) || value.findings.length > 100) return fail("INVALID_RETROSPECTIVE");
  const findings = [];
  for (const finding of value.findings) {
    if (!keys(finding, ["category", "key", "severity", "disposition", "evidenceDigest"]) ||
        !DISPOSITIONS.includes(finding.disposition) || !evidenceIds.has(finding.evidenceDigest)) return fail("INVALID_RETROSPECTIVE");
    const checked = validateObservation({ runId: value.runId, issue: value.issue, outcome: "blocked", findings: [{ category: finding.category, key: finding.key, severity: finding.severity }] });
    if (checked.error) return fail("INVALID_RETROSPECTIVE");
    const normalized = { ...checked.observation.findings[0], disposition: finding.disposition, evidenceDigest: finding.evidenceDigest };
    if (findings.some((f) => f.category === normalized.category && f.key === normalized.key)) return fail("INVALID_RETROSPECTIVE");
    findings.push(normalized);
  }
  findings.sort((a, b) => (a.category + a.key).localeCompare(b.category + b.key));
  if (!Array.isArray(value.notes) || value.notes.length > 32) return fail("INVALID_RETROSPECTIVE");
  const notes = [];
  for (const note of value.notes) {
    if (!keys(note, ["subject", "key", "kind", "evidenceDigest"]) || !SUBJECTS.includes(note.subject) ||
        typeof note.key !== "string" || !KEY.test(note.key) || !["fact", "hypothesis"].includes(note.kind) ||
        (note.evidenceDigest !== null && !evidenceIds.has(note.evidenceDigest)) ||
        (note.kind === "fact" && !note.evidenceDigest)) return fail("INVALID_RETROSPECTIVE");
    notes.push({ subject: note.subject, key: note.key, kind: note.kind, evidenceDigest: note.evidenceDigest });
  }
  notes.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const action = value.nextAction;
  if (!keys(action, ["kind", "component"]) || !["none", "investigate", "experiment", "upstream-report"].includes(action.kind) ||
      (action.component !== null && (typeof action.component !== "string" || !KEY.test(action.component))) ||
      (action.kind !== "none" && !action.component)) return fail("INVALID_RETROSPECTIVE");
  const checked = validateObservation({ runId: value.runId, issue: value.issue, headSha: value.headSha,
    outcome: value.outcome === "pending" || value.outcome === "abandoned" ? "blocked" : value.outcome,
    durationMs: value.durationMs, costUsd: value.costUsd,
    findings: findings.map(({ evidenceDigest, ...finding }) => finding) });
  if (checked.error) return fail("INVALID_RETROSPECTIVE");
  return { ok: true, packet: { schemaVersion: 1, runId: checked.observation.runId, issue: value.issue,
    headSha: checked.observation.headSha, phase: value.phase, outcome: value.outcome, pr: value.pr ?? null,
    durationMs: checked.observation.durationMs, costUsd: checked.observation.costUsd,
    evidence, findings, notes, nextAction: { kind: action.kind, component: action.component } },
    observation: { ...checked.observation, outcome: value.outcome } };
}

// Exclusive, fsynced content-addressed packet: a partial/crashed write is never accepted as durable.
export function persistRetry(repoRoot, repo, packet, packageVersion = VERSION) {
  const contents = JSON.stringify({ kind: "ORCA_RETROSPECTIVE_RETRY", schemaVersion: 1, repo, packageVersion, packet });
  const dir = resolve(repoRoot, activeConfig().stateDir, "retrospective-retry", digest(repo + ":" + packet.runId));
  const firstCreated = mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, digest(contents) + ".json");
  let fd;
  try {
    fd = openSync(file, "wx", 0o600);
    writeFileSync(fd, contents + "\n");
    fsyncSync(fd);
  } catch (error) {
    if (error.code !== "EEXIST" || readFileSync(file, "utf8") !== contents + "\n") throw error;
  } finally { if (fd !== undefined) closeSync(fd); }
  // Persist every newly created ancestor entry too, not only the leaf directory.
  // No deletion of an artifact is authorized by this receipt.
  const last = firstCreated ? dirname(firstCreated) : dir;
  for (let current = dir; ; current = dirname(current)) {
    const directory = openSync(current, "r");
    try { fsyncSync(directory); } finally { closeSync(directory); }
    if (current === last) break;
  }
  return file;
}

function createTable(db) {
  db.exec("CREATE TABLE IF NOT EXISTS learning_retrospectives (repo TEXT NOT NULL, run_id TEXT NOT NULL, phase TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(repo, run_id, phase))");
}

export function captureRetrospective(input, { repoRoot, exec = (cmd, args, cwd) => spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: 30_000 }), persist = persistRetry, openDb = openLearningDb, packageVersion = VERSION } = {}) {
  const checked = validateRetrospective(input);
  if (!checked.ok) return checked;
  const { packet, observation } = checked;
  const repo = repoSlug();
  let retryFile;
  try { retryFile = persist(repoRoot, repo, packet, packageVersion); }
  catch { return fail("RETROSPECTIVE_NOT_DURABLE"); }
  const incomplete = (code) => ({ ...fail(code), runId: packet.runId, retryFile });
  let verifiedMerge = null;
  if (packet.outcome === "merged") {
    try {
      const response = exec("gh", ["api", `repos/${repo}/pulls/${packet.pr}`], repoRoot);
      const pr = JSON.parse(response.stdout);
      if (response.status !== 0 || pr.number !== packet.pr || pr.merged !== true || pr.state !== "closed" ||
          pr.head?.sha !== packet.headSha || pr.base?.repo?.full_name?.toLowerCase() !== repo.toLowerCase() ||
          pr.base?.ref !== activeConfig().defaultBranch || typeof pr.merge_commit_sha !== "string" || !SHA.test(pr.merge_commit_sha)) return incomplete("OUTCOME_UNVERIFIED");
      verifiedMerge = { pr: packet.pr, headSha: pr.head.sha, mergeSha: pr.merge_commit_sha };
    } catch { return incomplete("OUTCOME_UNVERIFIED"); }
  }
  let db;
  let transactionOpen = false;
  try {
    db = openDb(repoRoot);
    createTable(db);
    db.exec("BEGIN IMMEDIATE");
    transactionOpen = true;
    const payload = JSON.stringify(packet);
    const getPhase = db.prepare("SELECT payload FROM learning_retrospectives WHERE repo=? AND run_id=? AND phase=?");
    const priorTerminal = getPhase.get(repo, packet.runId, "terminal");
    if (priorTerminal && packet.phase !== "terminal") return incomplete("RETROSPECTIVE_CONFLICT");
    // A stable run must never cross issues, even before an immutable observation exists.
    const staged = getPhase.get(repo, packet.runId, "handoff");
    if (staged && JSON.parse(staged.payload).issue !== packet.issue) return incomplete("RETROSPECTIVE_CONFLICT");
    const insert = db.prepare("INSERT INTO learning_retrospectives(repo,run_id,phase,payload) VALUES(?,?,?,?)");
    if (packet.phase === "terminal") {
      if (!priorTerminal) {
        const result = recordObservation(db, repo, observation, { withinTransaction: true });
        if (!result.ok) return incomplete(result.code);
        insert.run(repo, packet.runId, "terminal", payload);
      } else if (priorTerminal.payload !== payload) {
        // Only the canonical outcome-only record admits one immutable retrospective supplement.
        // Do not copy staged handoff findings or change the original observation/cohort metrics.
        const initial = readOutcomeOnly(repo, priorTerminal.payload);
        if (!initial || initial.packet.issue !== packet.issue || initial.packet.outcome !== packet.outcome ||
            (initial.packet.headSha !== null && initial.packet.headSha !== packet.headSha) ||
            (initial.packet.pr !== null && initial.packet.pr !== packet.pr)) return incomplete("RETROSPECTIVE_CONFLICT");
        const priorEvidence = getPhase.get(repo, packet.runId, "terminal-evidence");
        if (priorEvidence && priorEvidence.payload !== payload) return incomplete("RETROSPECTIVE_CONFLICT");
        if (!priorEvidence) {
          const result = recordObservation(db, repo, initial.observation, { withinTransaction: true });
          if (!result.ok || !result.alreadyRecorded) return incomplete("RETROSPECTIVE_CONFLICT");
          insertObservationFindings(db, repo, observation);
          insert.run(repo, packet.runId, "terminal-evidence", payload);
        }
      }
    } else {
      db.prepare("INSERT INTO learning_retrospectives(repo,run_id,phase,payload) VALUES(?,?,?,?) ON CONFLICT(repo,run_id,phase) DO UPDATE SET payload=excluded.payload").run(repo, packet.runId, packet.phase, payload);
    }
    // Identity check: a handoff for this issue under a different learning id with no terminal record is
    // an orphan (the lesson it staged can never be tied to an outcome). Informational only: a truly new
    // attempt legitimately gets a new id, so this never refuses the capture.
    const unresolvedHandoffs = db.prepare(
      `SELECT h.run_id AS runId FROM learning_retrospectives h
       WHERE h.repo=? AND h.phase='handoff' AND h.run_id<>? AND json_extract(h.payload,'$.issue')=?
         AND NOT EXISTS (SELECT 1 FROM learning_retrospectives t WHERE t.repo=h.repo AND t.run_id=h.run_id AND t.phase='terminal')
       ORDER BY h.run_id LIMIT 8`).all(repo, packet.runId, packet.issue).map((r) => r.runId);
    db.exec("COMMIT");
    transactionOpen = false;
    const analysis = packet.phase === "terminal" ? learningProposals(db, repo, { limit: 5 }) : null;
    // Both installed adapters cap visible subprocess output. Keep receipts compact;
    // the full, immutable evidence remains retrievable through retryFile.
    const compact = { ...packet, evidence: packet.evidence.slice(0, 8), findings: packet.findings.slice(0, 8), notes: packet.notes.slice(0, 8),
      omitted: { evidence: Math.max(0, packet.evidence.length - 8), findings: Math.max(0, packet.findings.length - 8), notes: Math.max(0, packet.notes.length - 8) } };
    return { ok: true, schemaVersion: 1, code: packet.phase === "terminal" ? "RETROSPECTIVE_RECORDED" : "RETROSPECTIVE_PENDING",
      runId: packet.runId, issue: packet.issue, repo, packageVersion, captureComplete: true,
      terminal: packet.phase === "terminal", retryFile, evidenceDigest: digest(payload),
      verification: verifiedMerge ? { source: "github", ...verifiedMerge } : { source: "coordinator-attested", independentlyVerified: false },
      retrospective: compact, knowledgeStatus: "CANDIDATE_ONLY",
      ...(unresolvedHandoffs.length ? { identityWarning: { code: "UNRESOLVED_HANDOFF_OTHER_RUN_ID", unresolvedHandoffs,
        detail: "This issue has a staged handoff under a different learning runId with no terminal record. Reuse that runId for the same attempt (adoption and same-Task retry keep it); a new id is correct only for a truly new delivery attempt." } } : {}),
      nextAction: { ...packet.nextAction, targetRepo: repo },
      analysis: analysis ? { status: analysis.proposals.length ? "PROPOSALS_ONLY" : "INSUFFICIENT_EVIDENCE", ...analysis } : { status: "PENDING_OUTCOME" },
      report: packet.phase === "terminal" ? learningReport(db, repo, { limit: 10 }) : null };
  } catch { return incomplete("RETROSPECTIVE_UNAVAILABLE"); }
  finally {
    if (transactionOpen) { try { db.exec("ROLLBACK"); } catch { /* close still releases the failed transaction */ } }
    db?.close();
  }
}

export function runRetrospective(args, { repoRoot, ...options }) {
  if (args.length !== 2 || args[0] !== "--input" || !args[1] || args[1].startsWith("--")) return { code: 2, result: fail("INVALID_ARGS") };
  let input;
  try {
    const fd = openSync(args[1], "r");
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > 65_536) return { code: 2, result: fail("INVALID_RETROSPECTIVE") };
      // Bound the actual read too, even if another writer grows the file after fstat.
      const buffer = Buffer.alloc(65_537);
      let count = 0;
      while (count < buffer.length) {
        const read = readSync(fd, buffer, count, buffer.length - count, null);
        if (!read) break;
        count += read;
      }
      if (count > 65_536) return { code: 2, result: fail("INVALID_RETROSPECTIVE") };
      input = JSON.parse(buffer.subarray(0, count).toString("utf8"));
    } finally { closeSync(fd); }
  } catch { return { code: 2, result: fail("INVALID_RETROSPECTIVE") }; }
  try {
    let packageVersion = VERSION;
    if (input?.kind === "ORCA_RETROSPECTIVE_RETRY") {
      if (!keys(input, ["kind", "schemaVersion", "repo", "packageVersion", "packet"]) || input.schemaVersion !== 1 ||
          input.repo !== repoSlug() || typeof input.packageVersion !== "string" || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(input.packageVersion) || input.packageVersion.length > 64)
        return { code: 2, result: fail("INVALID_RETROSPECTIVE") };
      packageVersion = input.packageVersion;
      input = input.packet;
    }
    const result = captureRetrospective(input, { repoRoot, ...options, packageVersion });
    return { code: result.ok ? 0 : 1, result };
  } catch { return { code: 1, result: fail("RETROSPECTIVE_UNAVAILABLE") }; }
}
