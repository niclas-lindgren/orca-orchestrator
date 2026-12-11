// Review-send evidence only: no worker lifecycle, timers, or automatic replay.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { hostname } from "node:os";

export const messageHash = (text) => createHash("sha256").update(text).digest("hex");
export function sendStatePaths(stateDir, pageId) {
  const dir = join(stateDir, "review-sends");
  const key = messageHash(String(pageId));
  return { dir, record: join(dir, `${key}.json`), lock: join(dir, `${key}.lock`) };
}

export function readSendIntent(paths) {
  try {
    const record = JSON.parse(readFileSync(paths.record, "utf8"));
    if (record.version !== 1 || typeof record.pageId !== "string" ||
        !/^[a-f0-9]{64}$/.test(record.messageHash) ||
        !Number.isSafeInteger(record.beforeCount) || record.beforeCount < 0 ||
        !["attempted", "sent"].includes(record.state) || typeof record.url !== "string" ||
        (record.looseHash !== undefined && !/^[a-f0-9]{64}$/.test(record.looseHash)) ||
        (record.looseHashV2 !== undefined && !/^[a-f0-9]{64}$/.test(record.looseHashV2)) ||
        (record.history !== undefined && (!Array.isArray(record.history) || record.history.some((h) => !/^[a-f0-9]{64}$/.test(h)))) ||
        (record.state === "sent" && typeof record.sentUrl !== "string")) {
      throw new Error("Invalid review send intent");
    }
    return record;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export function writeSendIntent(paths, record) {
  mkdirSync(paths.dir, { recursive: true });
  const temporary = `${paths.record}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(record), { flag: "wx", mode: 0o600, flush: true });
    renameSync(temporary, paths.record);
  } finally {
    try { unlinkSync(temporary); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

// Locks never expire on time alone. A crash leaves evidence requiring operator investigation;
// read-only reconciliation remains available, but it does not unlock or submit anything.
export function acquireSendLock(paths) {
  mkdirSync(paths.dir, { recursive: true });
  try {
    writeFileSync(paths.lock, JSON.stringify({ pid: process.pid, executionHost: hostname(), createdAt: new Date().toISOString() }), { flag: "wx", mode: 0o600, flush: true });
  } catch (error) {
    if (error.code === "EEXIST") return null;
    throw error;
  }
  return () => unlinkSync(paths.lock);
}
