// Hash-only evidence for an unsent guard request. Separate from submitted intents:
// clearing a composer must never revise an attempted Send or recover a send lock.
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { messageHash } from "./review-send-state.mjs";

export const isDraftHash = (hash) => typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash);
const draftDir = (stateDir) => join(stateDir, "review-drafts");
const pageKey = (pageId) => messageHash(pageId);
const recordName = (pageId, token) => `${pageKey(pageId)}-${token}.json`;

export function listDraftRequests(stateDir) {
  const dir = draftDir(stateDir);
  let files;
  try { files = readdirSync(dir); } catch (error) { if (error.code === "ENOENT") return []; throw error; }
  return files.filter(isRecord).flatMap((file) => {
    let record;
    try { record = JSON.parse(readFileSync(join(dir, file), "utf8")); }
    catch (error) { if (error.code === "ENOENT") return []; throw error; }
    const { pageId, url, workspace, draftHash, holder } = record;
    if (record.version !== 1 || typeof pageId !== "string" || recordName(pageId, holder?.token) !== file ||
        typeof url !== "string" || typeof workspace !== "string" || !isDraftHash(draftHash) ||
        holder?.resource !== "review-browser" || !Number.isSafeInteger(holder.token) || holder.token <= 0 ||
        !Number.isSafeInteger(holder.issue) || typeof holder.runId !== "string" ||
        typeof holder.owner !== "string" || typeof holder.host !== "string") throw new Error("Invalid review draft record");
    return [record];
  });
}
const isRecord = (file) => /^[a-f0-9]{64}-\d+\.json$/.test(file);

function writeRecord(path, data) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(data), { flag: "wx", mode: 0o600, flush: true });
    renameSync(temporary, path);
  } finally {
    try { unlinkSync(temporary); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

export function recordDraftRequest(stateDir, record) {
  const dir = draftDir(stateDir);
  mkdirSync(dir, { recursive: true });
  writeRecord(join(dir, recordName(record.pageId, record.holder.token)), { ...record, version: 1 });
}

export function forgetDraftRequest(stateDir, pageId, token) {
  try { unlinkSync(join(draftDir(stateDir), recordName(pageId, token))); return true; }
  catch (error) { if (error.code !== "ENOENT") throw error; return false; }
}

export function forgetPageDraftRequests(stateDir, pageId) {
  const dir = draftDir(stateDir);
  let files;
  try { files = readdirSync(dir); } catch (error) { if (error.code === "ENOENT") return; throw error; }
  const prefix = `${pageKey(pageId)}-`;
  for (const file of files.filter((f) => f.startsWith(prefix) && isRecord(f))) {
    forgetDraftRequest(stateDir, pageId, Number(file.slice(prefix.length, -5)));
  }
}

export function draftAudit(stateDir, evidence) {
  const dir = join(draftDir(stateDir), "audit");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${randomUUID()}.json`);
  const receipt = { ...evidence, version: 1, attemptedAt: new Date().toISOString() };
  writeRecord(file, { ...receipt, outcome: "pending" });
  return { file, finish: (outcome) => writeRecord(file, { ...receipt, outcome, finishedAt: new Date().toISOString() }) };
}
