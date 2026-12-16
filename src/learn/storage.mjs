import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { resolve, join } from "node:path";
import { activeConfig } from "../config.mjs";

// This is the recurrence input for both aggregate proposals and single-key packets.
// A finding is unique per repository/run/category/key; unspecified is a reviewer claim.
export const eligibleFindingSource = `FROM findings f JOIN observations o
  ON o.repo = f.repo AND o.run_id = f.run_id
  WHERE f.repo = ? AND f.disposition IN ('confirmed','fixed','open','downgraded','unspecified')`;

export function insertObservationFindings(db, repo, observation) {
  const insert = db.prepare("INSERT INTO findings(repo,run_id,category,key,severity,disposition) VALUES(?,?,?,?,?,?)");
  for (const finding of observation.findings)
    insert.run(repo, observation.runId, finding.category, finding.key, finding.severity, finding.disposition ?? "unspecified");
}

// Explicit learning commands wait for a busy store; best-effort command telemetry gives up quickly
// (`busyMs`) so a locked database can never delay a delivery command.
export function openLearningDb(repoRoot, { busyMs = 5000 } = {}) {
  const dir = resolve(repoRoot, activeConfig().stateDir);
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, "learning.db"));
  try {
    db.exec(`PRAGMA foreign_keys = ON; PRAGMA busy_timeout = ${busyMs}; BEGIN IMMEDIATE;`);
    db.exec(`CREATE TABLE IF NOT EXISTS observations (
      repo TEXT NOT NULL, run_id TEXT NOT NULL, issue INTEGER NOT NULL, head_sha TEXT,
      outcome TEXT NOT NULL, duration_ms INTEGER, cost_usd REAL, payload TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (repo, run_id));
      CREATE TABLE IF NOT EXISTS findings (
      repo TEXT NOT NULL, run_id TEXT NOT NULL, category TEXT NOT NULL,
      key TEXT NOT NULL, severity TEXT NOT NULL,
      PRIMARY KEY (repo, run_id, category, key),
      FOREIGN KEY (repo, run_id) REFERENCES observations(repo, run_id));
      CREATE INDEX IF NOT EXISTS findings_repo_key ON findings(repo, category, key);
      CREATE TABLE IF NOT EXISTS learning_runs (
      repo TEXT NOT NULL, run_id TEXT NOT NULL, issue INTEGER NOT NULL,
      package_version TEXT NOT NULL, workflow TEXT NOT NULL, review_mode TEXT NOT NULL,
      started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (repo, run_id));
      CREATE TABLE IF NOT EXISTS command_events (
      id INTEGER PRIMARY KEY, repo TEXT NOT NULL, run_id TEXT, issue INTEGER,
      package_version TEXT NOT NULL, command TEXT NOT NULL, result_code TEXT NOT NULL,
      duration_ms INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
      CREATE INDEX IF NOT EXISTS command_events_repo ON command_events(repo, id);
      CREATE TABLE IF NOT EXISTS usage_records (
      repo TEXT NOT NULL, run_id TEXT NOT NULL, issue INTEGER NOT NULL, role TEXT NOT NULL, provider TEXT NOT NULL, model TEXT,
      source TEXT NOT NULL, input_tokens INTEGER, output_tokens INTEGER, cost_usd REAL, cost_kind TEXT NOT NULL,
      receipt_digest TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (repo, run_id, receipt_digest));
      CREATE TABLE IF NOT EXISTS experiments (repo TEXT NOT NULL, id TEXT NOT NULL, digest TEXT NOT NULL, payload TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (repo, id));
      CREATE TABLE IF NOT EXISTS experiment_results (repo TEXT NOT NULL, experiment_id TEXT NOT NULL, pair_id TEXT NOT NULL, payload TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (repo, experiment_id, pair_id));
      CREATE TABLE IF NOT EXISTS hypotheses (repo TEXT NOT NULL, id TEXT NOT NULL, state TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (repo, id));
      CREATE TABLE IF NOT EXISTS hypothesis_events (seq INTEGER PRIMARY KEY, repo TEXT NOT NULL, id TEXT NOT NULL, from_state TEXT, to_state TEXT NOT NULL,
      actor TEXT NOT NULL, reference TEXT, note TEXT, at INTEGER NOT NULL);`);
    const columns = db.prepare("PRAGMA table_info(findings)").all();
    if (!columns.some((c) => c.name === "disposition"))
      db.exec("ALTER TABLE findings ADD COLUMN disposition TEXT NOT NULL DEFAULT 'unspecified'");
    db.exec("COMMIT");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
