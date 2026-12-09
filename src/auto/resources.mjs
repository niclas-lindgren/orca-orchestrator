// Fenced grants for scarce shared resources (the single review browser slot,
// expensive gate or install operations). Guard state only: no native Orca resource
// primitive was verified for this, so this table is the missing piece, not a second
// scheduler. Non-blocking by design (acquire never waits, so grants cannot deadlock).
//
// Rules: a grant is held by one live-lease run identity (issue, owner, run, optional
// dispatch, host) and carries a monotonic fence token. A timeout or silence never
// releases it. Release needs the exact token and identity. Adoption moves a grant to
// the adopting run under a NEW token (the old holder is fenced). A grant is reclaimed
// without its holder only when the holder run provably no longer exists (no run row,
// or a terminal run with no live lease); every other uncertainty refuses.
const NAME = /^[a-z][a-z0-9:_.-]{0,63}$/;
const TERMINAL = ["COMPLETE", "PARKED", "FAILED"];

function ensure(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS resource_grants (
    resource TEXT PRIMARY KEY, token INTEGER NOT NULL, issue INTEGER NOT NULL, owner TEXT NOT NULL, run_id TEXT NOT NULL,
    dispatch_id TEXT, host TEXT NOT NULL, operation TEXT NOT NULL, granted_at INTEGER NOT NULL
  )`);
  db.exec("CREATE TABLE IF NOT EXISTS resource_tokens (resource TEXT PRIMARY KEY, last INTEGER NOT NULL)");
}

function immediate(db, fn) {
  ensure(db);
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

const runRow = (db, issue) => db.prepare("SELECT * FROM runs WHERE issue = ?").get(issue) ?? null;
const liveHolder = (r, owner, runId, now) => Boolean(r && r.owner === owner && r.run_id === runId && r.lease_expires_at !== null && r.lease_expires_at > now);
const view = (g) => ({ resource: g.resource, token: g.token, issue: g.issue, owner: g.owner, runId: g.run_id, dispatchId: g.dispatch_id, host: g.host, operation: g.operation, grantedAt: g.granted_at });

/** How certain the guard is about a grant's holder. Never "released": only the holder or a proof releases. */
export function holderStatus(db, grant, now) {
  const r = runRow(db, grant.issue);
  if (!r) return "gone";
  if (r.run_id === grant.run_id && r.owner === grant.owner && r.lease_expires_at !== null && r.lease_expires_at > now) return "live";
  if (TERMINAL.includes(r.state) && !(r.lease_expires_at !== null && r.lease_expires_at > now)) return "gone";
  return "uncertain";
}

const bad = (error) => ({ ok: false, code: "INVALID_ARGS", error });
function checkName(resource) { return NAME.test(String(resource ?? "")) ? null : bad("--resource must match [a-z][a-z0-9:_.-]{0,63}"); }

export function acquireResource(db, { resource, issue, owner, runId, dispatchId = null, host, operation, now = Date.now() }) {
  const invalid = checkName(resource) ?? (!host ? bad("--host is required") : !operation ? bad("--operation is required") : null);
  if (invalid) return invalid;
  return immediate(db, () => {
    if (!liveHolder(runRow(db, issue), owner, runId, now)) return { ok: false, code: "LEASE_LOST" };
    const held = db.prepare("SELECT * FROM resource_grants WHERE resource = ?").get(resource);
    if (held) {
      const same = held.issue === issue && held.owner === owner && held.run_id === runId && held.host === host && held.operation === operation && (held.dispatch_id ?? null) === (dispatchId ?? null);
      if (same) return { ok: true, already: true, grant: view(held) };
      return { ok: false, code: "RESOURCE_HELD", holder: view(held), holderStatus: holderStatus(db, held, now) };
    }
    const last = db.prepare("SELECT last FROM resource_tokens WHERE resource = ?").get(resource)?.last ?? 0;
    const token = last + 1;
    db.prepare("INSERT INTO resource_tokens (resource, last) VALUES (?, ?) ON CONFLICT(resource) DO UPDATE SET last = excluded.last").run(resource, token);
    db.prepare("INSERT INTO resource_grants (resource, token, issue, owner, run_id, dispatch_id, host, operation, granted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(resource, token, issue, owner, runId, dispatchId, host, operation, now);
    return { ok: true, already: false, grant: view(db.prepare("SELECT * FROM resource_grants WHERE resource = ?").get(resource)) };
  });
}

/** Read-only proof the caller still holds the grant; operations call it before and after the expensive step. */
export function checkResource(db, { resource, token, issue, owner, runId, now = Date.now() }) {
  const invalid = checkName(resource);
  if (invalid) return invalid;
  ensure(db);
  const held = db.prepare("SELECT * FROM resource_grants WHERE resource = ?").get(resource);
  if (!held) return { ok: false, code: "NOT_HELD" };
  if (held.token !== token || held.issue !== issue || held.owner !== owner || held.run_id !== runId) return { ok: false, code: "STALE_GRANT", currentToken: held.token };
  if (!liveHolder(runRow(db, issue), owner, runId, now)) return { ok: false, code: "LEASE_LOST" };
  return { ok: true, grant: view(held) };
}

/** Only the exact holder identity and token release; the lease need not be live, since releasing only frees capacity. */
export function releaseResource(db, { resource, token, issue, owner, runId }) {
  const invalid = checkName(resource);
  if (invalid) return invalid;
  return immediate(db, () => {
    const held = db.prepare("SELECT * FROM resource_grants WHERE resource = ?").get(resource);
    if (!held) return { ok: true, already: true };
    if (held.token !== token || held.issue !== issue || held.owner !== owner || held.run_id !== runId) return { ok: false, code: "STALE_RELEASE", currentToken: held.token };
    db.prepare("DELETE FROM resource_grants WHERE resource = ?").run(resource);
    return { ok: true, already: false };
  });
}

/** A run that adopted the issue takes over its grants under a new token; the previous holder is fenced out. */
export function adoptResources(db, { issue, owner, runId, fromRunId, now = Date.now() }) {
  return immediate(db, () => {
    if (!liveHolder(runRow(db, issue), owner, runId, now)) return { ok: false, code: "LEASE_LOST" };
    if (owner === undefined || fromRunId === runId) return bad("--from-run must name the previous run");
    const grants = db.prepare("SELECT * FROM resource_grants WHERE issue = ? AND run_id = ?").all(issue, fromRunId);
    const moved = [];
    for (const g of grants) {
      const token = (db.prepare("SELECT last FROM resource_tokens WHERE resource = ?").get(g.resource)?.last ?? g.token) + 1;
      db.prepare("UPDATE resource_tokens SET last = ? WHERE resource = ?").run(token, g.resource);
      db.prepare("UPDATE resource_grants SET token = ?, owner = ?, run_id = ? WHERE resource = ?").run(token, owner, runId, g.resource);
      moved.push(view({ ...g, token, owner, run_id: runId }));
    }
    return { ok: true, moved };
  });
}

/** Reclaim a grant only when its holder provably no longer exists; anything uncertain refuses. */
export function reclaimResource(db, { resource, now = Date.now() }) {
  const invalid = checkName(resource);
  if (invalid) return invalid;
  return immediate(db, () => {
    const held = db.prepare("SELECT * FROM resource_grants WHERE resource = ?").get(resource);
    if (!held) return { ok: true, already: true };
    const status = holderStatus(db, held, now);
    if (status !== "gone") return { ok: false, code: status === "live" ? "HOLDER_LIVE" : "OWNERSHIP_UNCERTAIN", holder: view(held), holderStatus: status };
    db.prepare("DELETE FROM resource_grants WHERE resource = ?").run(resource);
    return { ok: true, already: false, reclaimed: view(held) };
  });
}

export function listResources(db, { now = Date.now() } = {}) {
  ensure(db);
  return db.prepare("SELECT * FROM resource_grants ORDER BY resource").all().map((g) => ({ ...view(g), holderStatus: holderStatus(db, g, now) }));
}
