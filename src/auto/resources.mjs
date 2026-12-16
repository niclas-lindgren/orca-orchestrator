// Fenced grants for scarce shared resources (the single review browser slot,
// expensive gate or install operations). Guard state only: no native Orca resource
// primitive was verified for this, so this table is the missing piece, not a second
// scheduler. Non-blocking by design (acquire never waits, so grants cannot deadlock).
//
// Rules: a grant is held by one live-lease run identity (issue, owner, run, optional
// dispatch, host) and carries a monotonic fence token. A timeout or silence never
// releases it. Release needs the exact token and identity. Adoption moves a grant to
// the adopting run under a NEW token (the old holder is fenced). A grant is reclaimed
// without its holder only with proof. A dispatch-backed grant needs exact native
// exit evidence; the legacy path for grants without a dispatch is explicit only.
//
// For review-browser, a serialized queue allows multiple waiters to acquire the resource
// in FIFO order without manual retry; a parked waiter is served when the holder releases.
const NAME = /^[a-z][a-z0-9:_.-]{0,63}$/;
const TERMINAL = ["COMPLETE", "PARKED", "FAILED"];

function ensure(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS resource_grants (
    resource TEXT PRIMARY KEY, token INTEGER NOT NULL, issue INTEGER NOT NULL, owner TEXT NOT NULL, run_id TEXT NOT NULL,
    dispatch_id TEXT, host TEXT NOT NULL, operation TEXT NOT NULL, granted_at INTEGER NOT NULL
  )`);
  db.exec("CREATE TABLE IF NOT EXISTS resource_tokens (resource TEXT PRIMARY KEY, last INTEGER NOT NULL)");
  db.exec(`CREATE TABLE IF NOT EXISTS resource_queue (
    id INTEGER PRIMARY KEY, resource TEXT NOT NULL, position INTEGER NOT NULL, issue INTEGER NOT NULL, owner TEXT NOT NULL, run_id TEXT NOT NULL,
    dispatch_id TEXT, host TEXT NOT NULL, operation TEXT NOT NULL, enqueued_at INTEGER NOT NULL,
    UNIQUE(resource, position)
  )`);
  db.exec("CREATE TABLE IF NOT EXISTS resource_queue_positions (resource TEXT PRIMARY KEY, last INTEGER NOT NULL)");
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
const grantRow = (db, resource) => db.prepare("SELECT * FROM resource_grants WHERE resource = ?").get(resource);
const sameHolder = (g, { issue, owner, runId, host, operation, dispatchId }) => g.issue === issue && g.owner === owner
  && g.run_id === runId && g.host === host && g.operation === operation && g.dispatch_id === dispatchId;
const sameHolderByIdentity = (g, { issue, owner, runId }) => g.issue === issue && g.owner === owner && g.run_id === runId;
const liveHolder = (r, owner, runId, now) => Boolean(r && r.owner === owner && r.run_id === runId && r.lease_expires_at !== null && r.lease_expires_at > now);
const view = (g) => ({ resource: g.resource, token: g.token, issue: g.issue, owner: g.owner, runId: g.run_id, dispatchId: g.dispatch_id, host: g.host, operation: g.operation, grantedAt: g.granted_at });

/** How certain the guard is about a grant's holder. Never "released": only the holder or a proof releases. */
export function holderStatus(db, grant, now) {
  const r = runRow(db, grant.issue);
  if (liveHolder(r, grant.owner, grant.run_id, now)) return "live";
  if (grant.dispatch_id) return "uncertain"; // A terminal/missing lease row is not native exit proof.
  if (!r || (TERMINAL.includes(r.state) && !(r.lease_expires_at !== null && r.lease_expires_at > now))) return "gone";
  return "uncertain";
}

const bad = (error) => ({ ok: false, code: "INVALID_ARGS", error });
function checkName(resource) { return NAME.test(String(resource ?? "")) ? null : bad("--resource must match [a-z][a-z0-9:_.-]{0,63}"); }

// Observe outside the write lock; the observed token must still be current when
// acting. Any replacement or adoption gets a different token.
function observeGrant(db, resource, observeHolder, skip = () => false) {
  if (!observeHolder) return null;
  ensure(db);
  const grant = grantRow(db, resource);
  if (!grant?.dispatch_id || skip(grant)) return null;
  return { token: grant.token, proof: observeHolder(view(grant)) };
}

const currentProof = (observation, held) => observation?.token === held.token ? observation.proof : null;
const holderDetails = (db, held, now, proof) => ({
  holder: view(held),
  holderStatus: proof && proof.status !== "unproven" ? proof.status : holderStatus(db, held, now),
  ...(proof ? { holderProof: proof } : {}),
});
// A released worker can no longer drive the review browser. It does not prove
// that a separately launched install, gate, or other helper process stopped.
const canReclaimWithNativeProof = (resource, proof) => resource === "review-browser" && proof?.status === "dead";

function serveNextWaiterInner(db, resource, now, observeHolder) {
  const next = db.prepare("SELECT * FROM resource_queue WHERE resource = ? ORDER BY position LIMIT 1").get(resource);
  if (!next) return { ok: true, served: null };
  const r = runRow(db, next.issue);
  if (!r || (r.lease_expires_at !== null && r.lease_expires_at <= now)) {
    db.prepare("DELETE FROM resource_queue WHERE id = ?").run(next.id);
    return serveNextWaiterInner(db, resource, now, observeHolder);
  }
  if (!liveHolder(r, next.owner, next.run_id, now)) {
    db.prepare("DELETE FROM resource_queue WHERE id = ?").run(next.id);
    return serveNextWaiterInner(db, resource, now, observeHolder);
  }
  if (next.dispatch_id && observeHolder) {
    const proof = observeHolder({ resource, token: 0, issue: next.issue, owner: next.owner, runId: next.run_id, dispatchId: next.dispatch_id, host: next.host, operation: next.operation });
    if (!proof || proof.status !== "live") {
      db.prepare("DELETE FROM resource_queue WHERE id = ?").run(next.id);
      return serveNextWaiterInner(db, resource, now, observeHolder);
    }
  }
  db.prepare("DELETE FROM resource_queue WHERE id = ?").run(next.id);
  if (!liveHolder(runRow(db, next.issue), next.owner, next.run_id, now)) return { ok: false, code: "LEASE_LOST" };
  const last = db.prepare("SELECT last FROM resource_tokens WHERE resource = ?").get(resource)?.last ?? 0;
  const token = last + 1;
  db.prepare("INSERT INTO resource_tokens (resource, last) VALUES (?, ?) ON CONFLICT(resource) DO UPDATE SET last = excluded.last").run(resource, token);
  db.prepare("INSERT INTO resource_grants (resource, token, issue, owner, run_id, dispatch_id, host, operation, granted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    resource, token, next.issue, next.owner, next.run_id, next.dispatch_id, next.host, next.operation, now
  );
  const served = db.prepare("SELECT * FROM resource_grants WHERE resource = ?").get(resource);
  return { ok: true, served: view(served), remainingWaiters: db.prepare("SELECT COUNT(*) as count FROM resource_queue WHERE resource = ?").get(resource).count };
}

export function acquireResource(db, { resource, issue, owner, runId, dispatchId = null, host, operation, now = Date.now(), observeHolder, clock = () => now, paused = () => false }) {
  const invalid = checkName(resource) ?? (!host ? bad("--host is required") : !operation ? bad("--operation is required") : null);
  if (invalid) return invalid;
  const request = { issue, owner, runId, host, operation, dispatchId };
  if (!liveHolder(runRow(db, issue), owner, runId, now)) return { ok: false, code: "LEASE_LOST" };
  const observation = observeGrant(db, resource, observeHolder, (g) => sameHolder(g, request));
  return immediate(db, () => {
    if (paused()) return { ok: false, code: "PAUSED" };
    const at = observation ? clock() : now;
    if (!liveHolder(runRow(db, issue), owner, runId, at)) return { ok: false, code: "LEASE_LOST" };
    const held = grantRow(db, resource);
    let reclaimed;
    if (held) {
      if (sameHolder(held, request)) return { ok: true, already: true, grant: view(held) };
      const proof = currentProof(observation, held);
      if (!canReclaimWithNativeProof(resource, proof)) {
        if (resource === "review-browser" && !sameHolderByIdentity(held, request)) {
          const queuedWaiter = db.prepare("SELECT * FROM resource_queue WHERE resource = ? AND issue = ? AND owner = ? AND run_id = ?").get(resource, issue, owner, runId);
          if (!queuedWaiter) {
            const last = db.prepare("SELECT last FROM resource_queue_positions WHERE resource = ?").get(resource)?.last ?? 0;
            const position = last + 1;
            db.prepare("INSERT INTO resource_queue_positions (resource, last) VALUES (?, ?) ON CONFLICT(resource) DO UPDATE SET last = excluded.last").run(resource, position);
            db.prepare("INSERT INTO resource_queue (resource, position, issue, owner, run_id, dispatch_id, host, operation, enqueued_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
              resource, position, issue, owner, runId, dispatchId, host, operation, at
            );
            const totalWaiters = db.prepare("SELECT COUNT(*) as count FROM resource_queue WHERE resource = ?").get(resource).count;
            return { ok: true, queued: true, position, totalWaiters };
          } else {
            const totalWaiters = db.prepare("SELECT COUNT(*) as count FROM resource_queue WHERE resource = ?").get(resource).count;
            return { ok: true, queued: true, position: queuedWaiter.position, totalWaiters };
          }
        }
        return { ok: false, code: "RESOURCE_HELD", ...holderDetails(db, held, at, proof) };
      }
      db.prepare("DELETE FROM resource_grants WHERE resource = ?").run(resource);
      reclaimed = { reclaimed: view(held), holderProof: proof };
    }
    const last = db.prepare("SELECT last FROM resource_tokens WHERE resource = ?").get(resource)?.last ?? 0;
    const token = last + 1;
    db.prepare("INSERT INTO resource_tokens (resource, last) VALUES (?, ?) ON CONFLICT(resource) DO UPDATE SET last = excluded.last").run(resource, token);
    db.prepare("INSERT INTO resource_grants (resource, token, issue, owner, run_id, dispatch_id, host, operation, granted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(resource, token, issue, owner, runId, dispatchId, host, operation, at);
    return { ok: true, already: false, grant: view(grantRow(db, resource)), ...reclaimed };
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
export function releaseResource(db, { resource, token, issue, owner, runId, now = Date.now() }) {
  const invalid = checkName(resource);
  if (invalid) return invalid;
  return immediate(db, () => {
    const held = db.prepare("SELECT * FROM resource_grants WHERE resource = ?").get(resource);
    if (!held) return { ok: true, already: true };
    if (held.token !== token || held.issue !== issue || held.owner !== owner || held.run_id !== runId) return { ok: false, code: "STALE_RELEASE", currentToken: held.token };
    db.prepare("DELETE FROM resource_grants WHERE resource = ?").run(resource);
    if (resource === "review-browser") {
      const serveResult = serveNextWaiterInner(db, resource, now, null);
      if (serveResult.ok && serveResult.served) {
        return { ok: true, already: false, served: serveResult.served, remainingWaiters: serveResult.remainingWaiters };
      }
    }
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

/** Reclaim a grant only with proof. Never apply a proof to a replacement grant. */
export function reclaimResource(db, { resource, now = Date.now(), observeHolder }) {
  const invalid = checkName(resource);
  if (invalid) return invalid;
  const observation = observeGrant(db, resource, observeHolder);
  return immediate(db, () => {
    const held = grantRow(db, resource);
    if (!held) return { ok: true, already: true };
    const proof = currentProof(observation, held);
    const details = holderDetails(db, held, now, proof);
    if (!canReclaimWithNativeProof(resource, proof) && (details.holderStatus !== "gone" || (observation && observation.token !== held.token))) {
      return { ok: false, code: details.holderStatus === "live" ? "HOLDER_LIVE" : "OWNERSHIP_UNCERTAIN", ...details };
    }
    db.prepare("DELETE FROM resource_grants WHERE resource = ?").run(resource);
    if (resource === "review-browser") {
      const serveResult = serveNextWaiterInner(db, resource, now, observeHolder);
      if (serveResult.ok && serveResult.served) {
        return { ok: true, already: false, reclaimed: view(held), served: serveResult.served, remainingWaiters: serveResult.remainingWaiters, ...(proof ? { holderProof: proof } : {}) };
      }
    }
    return { ok: true, already: false, reclaimed: view(held), ...(proof ? { holderProof: proof } : {}) };
  });
}

export function listResources(db, { now = Date.now(), resource } = {}) {
  ensure(db);
  const grants = resource === undefined ? db.prepare("SELECT * FROM resource_grants ORDER BY resource").all() : [grantRow(db, resource)].filter(Boolean);
  return grants.map((g) => ({ ...view(g), holderStatus: holderStatus(db, g, now) }));
}

/** List all waiters for a resource in queue order. */
export function listQueueWaiters(db, { resource } = {}) {
  ensure(db);
  const invalid = checkName(resource);
  if (invalid) return invalid;
  const waiters = db.prepare("SELECT * FROM resource_queue WHERE resource = ? ORDER BY position").all(resource);
  return { ok: true, waiters: waiters.map((w) => ({ position: w.position, issue: w.issue, owner: w.owner, runId: w.run_id, dispatchId: w.dispatch_id, host: w.host, operation: w.operation, enqueuedAt: w.enqueued_at })) };
}

/** Remove a waiter from the queue by identity. */
export function removeWaiter(db, { resource, issue, owner, runId, dispatchId = null }) {
  const invalid = checkName(resource);
  if (invalid) return invalid;
  return immediate(db, () => {
    const removed = db.prepare("DELETE FROM resource_queue WHERE resource = ? AND issue = ? AND owner = ? AND run_id = ? AND dispatch_id IS ?").run(
      resource, issue, owner, runId, dispatchId
    );
    return { ok: true, removed: removed.changes > 0 };
  });
}

/** Serve the next waiter in queue by granting the resource to them. Used by external callers to manually trigger serving. */
export function serveNextWaiter(db, { resource, now = Date.now(), observeHolder = null }) {
  const invalid = checkName(resource);
  if (invalid) return invalid;
  return immediate(db, () => {
    ensure(db);
    return serveNextWaiterInner(db, resource, now, observeHolder);
  });
}
