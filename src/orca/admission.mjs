// Measured, read-only host admission for new workers and expensive gate/install work.
// It decides ADMIT, QUEUE (transient: try later) or REFUSE (can never fit, or the host
// cannot be measured) and says why. It never kills, stops, throttles or reschedules
// anything and never replaces the concurrency caps or the shared resource grants; it
// is one more reason to wait. Linux only: another platform is REFUSE, not a guess.
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { cpus, platform } from "node:os";
import { join } from "node:path";
import { listResources } from "../auto/resources.mjs";

export const DEFAULT_LIMITS = Object.freeze({
  worker: { minAvailableMb: 1536 },
  install: { minAvailableMb: 2048 },
  gate: { minAvailableMb: 3072 },
  maxLoadPerCpu: 1.5,
  // Memory pressure (PSI `some avg10`, percent of time tasks stalled on memory) is the thrashing signal. A full
  // swap device alone is not: cold pages parked in swap cost nothing while RAM is free and nothing stalls.
  maxMemoryPressure: 10,
  // Opt-in only (null = off). When set, swap fullness queues work only if RAM headroom is also thin.
  maxSwapUsedFraction: null,
});

const num = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
/** Operator limits from `orca.config.json` `admission`, over the defaults. Invalid values are ignored, never trusted. */
export function limitsFromConfig(config = null) {
  const a = config?.admission;
  if (!a || typeof a !== "object") return DEFAULT_LIMITS;
  const swap = a.maxSwapUsedFraction === null ? null : num(a.maxSwapUsedFraction);
  return {
    worker: { minAvailableMb: num(a.workerMinAvailableMb) ?? DEFAULT_LIMITS.worker.minAvailableMb },
    install: { minAvailableMb: num(a.installMinAvailableMb) ?? DEFAULT_LIMITS.install.minAvailableMb },
    gate: { minAvailableMb: num(a.gateMinAvailableMb) ?? DEFAULT_LIMITS.gate.minAvailableMb },
    maxLoadPerCpu: num(a.maxLoadPerCpu) ?? DEFAULT_LIMITS.maxLoadPerCpu,
    maxMemoryPressure: num(a.maxMemoryPressure) ?? DEFAULT_LIMITS.maxMemoryPressure,
    maxSwapUsedFraction: swap ?? DEFAULT_LIMITS.maxSwapUsedFraction,
  };
}
// Gate and install work is serialized through these shared grants (resource-acquire).
const SERIAL = { gate: /^gate:/, install: /^install:/ };

const readText = (file) => { try { return readFileSync(file, "utf8"); } catch { return null; } };
const mb = (kb) => Math.floor(kb / 1024);

/** Parse /proc/meminfo, /proc/loadavg and cgroup v2 limits. Returns null fields when unmeasurable. */
export function readHost({ read = readText, cpuCount = () => cpus().length, os = platform() } = {}) {
  if (os !== "linux") return { ok: false, error: `unsupported platform ${os}` };
  const meminfo = read("/proc/meminfo");
  const loadavg = read("/proc/loadavg");
  if (!meminfo || !loadavg) return { ok: false, error: "/proc/meminfo or /proc/loadavg unreadable" };
  const field = (name) => { const m = new RegExp(`^${name}:\\s+(\\d+) kB`, "m").exec(meminfo); return m ? Number(m[1]) : null; };
  const total = field("MemTotal");
  const available = field("MemAvailable");
  const load1 = Number(loadavg.split(" ")[0]);
  if (total === null || available === null || !Number.isFinite(load1)) return { ok: false, error: "memory or load fields missing" };
  let totalMb = mb(total);
  let availableMb = mb(available);
  // A container's own limit can be far below the host's; the tighter bound governs.
  const max = read("/sys/fs/cgroup/memory.max")?.trim();
  const cur = read("/sys/fs/cgroup/memory.current")?.trim();
  if (max && /^\d+$/.test(max) && cur && /^\d+$/.test(cur)) {
    const limitMb = Math.floor(Number(max) / 1048576);
    totalMb = Math.min(totalMb, limitMb);
    availableMb = Math.min(availableMb, Math.max(0, limitMb - Math.floor(Number(cur) / 1048576)));
  }
  // Pressure stall information (Linux 4.20+, cgroup-aware kernels). Absent means unmeasured, not zero.
  const psi = /^some avg10=([\d.]+)/m.exec(read("/proc/pressure/memory") ?? "");
  const memoryPressure = psi ? Number(psi[1]) : null;
  const swapTotal = field("SwapTotal") ?? 0;
  const swapFree = field("SwapFree") ?? 0;
  const cpuN = Math.max(1, cpuCount());
  return { ok: true, totalMb, availableMb, cpus: cpuN, load1, loadPerCpu: Number((load1 / cpuN).toFixed(2)), memoryPressure, swapUsedFraction: swapTotal > 0 ? Number(((swapTotal - swapFree) / swapTotal).toFixed(2)) : 0 };
}

/**
 * Pure decision. `grants` is `listResources` output; `queuedSince` the first time this
 * request was queued (for wait time), or null.
 */
export function decide({ kind, host, limits = DEFAULT_LIMITS, grants = [], now = Date.now(), queuedSince = null }) {
  const need = limits[kind]?.minAvailableMb;
  if (!Number.isFinite(need)) return { decision: "REFUSE", kind, reasons: [`unknown kind or limit for ${kind}`] };
  if (!host?.ok) return { decision: "REFUSE", kind, reasons: [`host not measurable: ${host?.error ?? "unknown"}; unknown state fails closed`] };
  const measured = { totalMb: host.totalMb, availableMb: host.availableMb, loadPerCpu: host.loadPerCpu, swapUsedFraction: host.swapUsedFraction, memoryPressure: host.memoryPressure ?? null };
  if (need > host.totalMb) return { decision: "REFUSE", kind, reasons: [`needs ${need} MB but the host or cgroup has only ${host.totalMb} MB; it can never fit`], measured };
  const reasons = [];
  if (host.availableMb < need) reasons.push(`available memory ${host.availableMb} MB is below the ${need} MB needed for ${kind}`);
  if (host.loadPerCpu > limits.maxLoadPerCpu) reasons.push(`load ${host.loadPerCpu} per CPU exceeds ${limits.maxLoadPerCpu}`);
  if (host.memoryPressure !== null && host.memoryPressure !== undefined && host.memoryPressure > limits.maxMemoryPressure) reasons.push(`memory pressure ${host.memoryPressure}% of time stalled (limit ${limits.maxMemoryPressure}%): the host is actively thrashing`);
  // Swap fullness alone is informational. With a configured limit it queues only when RAM headroom is also thin.
  if (limits.maxSwapUsedFraction !== null && limits.maxSwapUsedFraction !== undefined && host.swapUsedFraction > limits.maxSwapUsedFraction && host.availableMb < need * 2)
    reasons.push(`swap ${Math.round(host.swapUsedFraction * 100)}% used, above the configured ${Math.round(limits.maxSwapUsedFraction * 100)}%, with only ${host.availableMb} MB available`);
  const holders = SERIAL[kind] ? grants.filter((g) => SERIAL[kind].test(g.resource)) : [];
  for (const g of holders) reasons.push(`${g.resource} is held by issue #${g.issue} (${g.operation}) for ${Math.round((now - g.grantedAt) / 1000)}s; holder status ${g.holderStatus}`);
  if (!reasons.length) return { decision: "ADMIT", kind, reasons: [], measured, waitedMs: queuedSince === null ? 0 : now - queuedSince };
  return { decision: "QUEUE", kind, reasons, measured, waitedMs: queuedSince === null ? 0 : now - queuedSince, holders: holders.map((g) => ({ resource: g.resource, issue: g.issue, holderStatus: g.holderStatus })) };
}

const queueFile = (stateDir) => join(stateDir, "admission-queue.json");
function readQueue(stateDir) {
  try { const v = JSON.parse(readFileSync(queueFile(stateDir), "utf8")); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; } catch { return {}; }
}
function writeQueue(stateDir, value) {
  try {
    mkdirSync(stateDir, { recursive: true });
    const tmp = `${queueFile(stateDir)}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(value)}\n`);
    renameSync(tmp, queueFile(stateDir));
  } catch { /* wait-time bookkeeping must never block or fail a decision */ }
}

export const admissionLogFile = (stateDir) => join(stateDir, "admission-log.jsonl");
// Bounded durable record that a real measurement happened (evidence for the pilot report); never read to decide anything.
function logMeasurement(stateDir, entry) {
  try {
    mkdirSync(stateDir, { recursive: true });
    const file = admissionLogFile(stateDir);
    appendFileSync(file, `${JSON.stringify(entry)}\n`);
    const text = readFileSync(file, "utf8");
    if (text.length > 64_000) writeFileSync(file, `${text.trim().split("\n").slice(-200).join("\n")}\n`);
  } catch { /* evidence only */ }
}

/** Measure, decide, and keep the first-queued time so wait time is reportable. Starts and stops nothing. */
export function admit({ stateDir, db, kind, issue = null, limits = DEFAULT_LIMITS, host = readHost(), now = Date.now() }) {
  const key = `${kind}:${issue ?? "any"}`;
  const queue = readQueue(stateDir);
  const verdict = decide({ kind, host, limits, grants: listResources(db, { now }), now, queuedSince: queue[key] ?? null });
  if (verdict.decision === "QUEUE") {
    if (queue[key] === undefined) writeQueue(stateDir, { ...queue, [key]: now });
  } else if (key in queue) {
    const { [key]: _gone, ...rest } = queue;
    writeQueue(stateDir, rest);
  }
  if (host?.ok) logMeasurement(stateDir, { at: now, kind, decision: verdict.decision, availableMb: host.availableMb, totalMb: host.totalMb, loadPerCpu: host.loadPerCpu });
  return { ok: true, authorizes: false, issue, ...verdict };
}
