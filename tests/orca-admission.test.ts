import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireResource } from "../src/auto/resources.mjs";
import { claimIssue, openState } from "../src/auto/state.mjs";
import { DEFAULT_LIMITS, admit, decide, limitsFromConfig, readHost } from "../src/orca/admission.mjs";
import { parseArgs } from "../src/orca/cli.mjs";
import { tick } from "../src/orca/dispatcher.mjs";

const T0 = 1_000_000;
const meminfo = (totalMb: number, availMb: number, swapTotalMb = 0, swapFreeMb = 0) =>
  `MemTotal: ${totalMb * 1024} kB\nMemFree: 1 kB\nMemAvailable: ${availMb * 1024} kB\nSwapTotal: ${swapTotalMb * 1024} kB\nSwapFree: ${swapFreeMb * 1024} kB\n`;
const fake = (files: Record<string, string>, cpus = 4) => readHost({ read: (f: string) => files[f] ?? null, cpuCount: () => cpus, os: "linux" });
const host = (totalMb: number, availMb: number, load = "0.50", swap: [number, number] = [0, 0], psi?: number) =>
  fake({ "/proc/meminfo": meminfo(totalMb, availMb, ...swap), "/proc/loadavg": `${load} 0 0 1/1 1`, ...(psi === undefined ? {} : { "/proc/pressure/memory": `some avg10=${psi.toFixed(2)} avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n` }) });

describe("readHost", () => {
  it("parses memory, load and swap, and lets a tighter cgroup limit govern", () => {
    expect(host(7168, 3000, "2.00", [1000, 500])).toMatchObject({ ok: true, totalMb: 7168, availableMb: 3000, loadPerCpu: 0.5, swapUsedFraction: 0.5 });
    const cg = fake({ "/proc/meminfo": meminfo(7168, 6000), "/proc/loadavg": "0 0 0 1/1 1", "/sys/fs/cgroup/memory.max": String(2048 * 1048576), "/sys/fs/cgroup/memory.current": String(1500 * 1048576) });
    expect(cg).toMatchObject({ totalMb: 2048, availableMb: 548 });
    expect(fake({ "/proc/meminfo": meminfo(7168, 6000), "/proc/loadavg": "0 0 0 1/1 1", "/sys/fs/cgroup/memory.max": "max", "/sys/fs/cgroup/memory.current": "1" })).toMatchObject({ totalMb: 7168 });
  });
  it("fails closed when unmeasurable or not Linux", () => {
    expect(fake({})).toMatchObject({ ok: false });
    expect(fake({ "/proc/meminfo": "garbage", "/proc/loadavg": "0 0 0" })).toMatchObject({ ok: false });
    expect(readHost({ os: "darwin" })).toMatchObject({ ok: false });
  });
});

describe("decide", () => {
  it("admits when memory, load and swap are fine", () => {
    expect(decide({ kind: "worker", host: host(7168, 4000) })).toMatchObject({ decision: "ADMIT", reasons: [] });
  });
  it("queues transient pressure with every reason, and refuses what can never fit or cannot be measured", () => {
    const q = decide({ kind: "gate", host: host(7168, 1000, "9.0", [1000, 100], 30) });
    expect(q.decision).toBe("QUEUE");
    expect(q.reasons).toHaveLength(3);
    expect(q.reasons.join()).toMatch(/memory pressure 30%/);
    expect(decide({ kind: "gate", host: host(2048, 2000) })).toMatchObject({ decision: "REFUSE" });
    expect(decide({ kind: "worker", host: { ok: false, error: "x" } })).toMatchObject({ decision: "REFUSE" });
    expect(decide({ kind: "bogus" as never, host: host(7168, 4000) })).toMatchObject({ decision: "REFUSE" });
  });
  it("does not queue on a full swap device alone: ample RAM, low load and no stalls is admitted", () => {
    // Reported on a real host: 4.2 GB available, low CPU, swap 63% used (cold pages) blocked every launch.
    const h = host(7168, 4200, "0.30", [4096, 1516], 0.4);
    expect(h).toMatchObject({ swapUsedFraction: 0.63, memoryPressure: 0.4 });
    expect(decide({ kind: "worker", host: h })).toMatchObject({ decision: "ADMIT", reasons: [] });
    expect(decide({ kind: "gate", host: h })).toMatchObject({ decision: "ADMIT" });
    expect(decide({ kind: "worker", host: host(7168, 4200, "0.30", [4096, 100]) }).decision).toBe("ADMIT");
  });

  it("queues on real thrashing, and honours an opt-in swap limit only when headroom is also thin", () => {
    expect(decide({ kind: "worker", host: host(7168, 4200, "0.30", [4096, 1516], 25) })).toMatchObject({ decision: "QUEUE" });
    const strict = { ...DEFAULT_LIMITS, maxSwapUsedFraction: 0.5 };
    expect(decide({ kind: "worker", host: host(7168, 4200, "0.30", [4096, 1516]), limits: strict }).decision).toBe("ADMIT");
    expect(decide({ kind: "worker", host: host(7168, 2000, "0.30", [4096, 1516]), limits: strict }).reasons.join()).toMatch(/swap 63% used.*only 2000 MB/);
  });

  it("reads operator limits from config and ignores invalid values", () => {
    expect(limitsFromConfig(null)).toBe(DEFAULT_LIMITS);
    const l = limitsFromConfig({ admission: { workerMinAvailableMb: 1000, gateMinAvailableMb: -5, maxLoadPerCpu: "high", maxMemoryPressure: 25, maxSwapUsedFraction: 0.8 } });
    expect(l).toMatchObject({ worker: { minAvailableMb: 1000 }, gate: { minAvailableMb: DEFAULT_LIMITS.gate.minAvailableMb }, maxLoadPerCpu: 1.5, maxMemoryPressure: 25, maxSwapUsedFraction: 0.8 });
  });

  it("reports wait time from the first queued moment", () => {
    expect(decide({ kind: "worker", host: host(7168, 100), now: T0 + 5000, queuedSince: T0 })).toMatchObject({ decision: "QUEUE", waitedMs: 5000 });
  });
});

describe("admit with shared gate grants", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "orca-adm-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("queues a second gate behind a held gate grant, tracks wait time, and clears it on admit", () => {
    const db = openState(":memory:");
    claimIssue(db, { issue: 1, owner: "a", runId: "r1", now: T0 });
    acquireResource(db, { resource: "gate:full", issue: 1, owner: "a", runId: "r1", host: "h", operation: "verify", now: T0 });
    const h = host(7168, 6000);
    const first = admit({ stateDir: dir, db, kind: "gate", issue: 2, host: h, now: T0 + 1000 });
    expect(first).toMatchObject({ decision: "QUEUE", authorizes: false, holders: [{ resource: "gate:full", issue: 1, holderStatus: "live" }] });
    const later = admit({ stateDir: dir, db, kind: "gate", issue: 2, host: h, now: T0 + 9000 });
    expect(later.waitedMs).toBe(8000);
    // A worker is not blocked by a gate grant.
    expect(admit({ stateDir: dir, db, kind: "worker", issue: 2, host: h, now: T0 + 9000 }).decision).toBe("ADMIT");
    db.prepare("DELETE FROM resource_grants").run();
    expect(admit({ stateDir: dir, db, kind: "gate", issue: 2, host: h, now: T0 + 10000 })).toMatchObject({ decision: "ADMIT", waitedMs: 9000 });
    expect(JSON.parse(readFileSync(join(dir, "admission-queue.json"), "utf8"))).toEqual({});
  });

  it("does not let an unwritable queue file break a decision", () => {
    const db = openState(":memory:");
    writeFileSync(join(dir, "blocker"), "");
    expect(admit({ stateDir: join(dir, "blocker", "x"), db, kind: "worker", host: host(7168, 10), now: T0 }).decision).toBe("QUEUE");
  });
});

describe("dispatcher opt-in admission", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "orca-adm-tick-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const noisy = (() => { throw new Error("must not reach GitHub or Orca"); }) as never;

  it("holds new dispatch with HOST_CONSTRAINED when the opt-in memory floor is not met", () => {
    writeFileSync(join(dir, "dispatcher.json"), JSON.stringify({ enabled: true, window: { startHour: 0, endHour: 24 }, minAvailableMemMb: 4000 }));
    const exec = ((c: string, a: string[]) => {
      if (c === "orca") return { status: 0, stdout: JSON.stringify({ result: { workers: [] } }), stderr: "" };
      if (c === "gh") return { status: 0, stdout: "[]", stderr: "" };
      return { status: 0, stdout: JSON.stringify({ ok: true, runs: [] }), stderr: "" };
    }) as never;
    const report = tick({ repoRoot: dir, stateDir: dir, exec, now: () => T0, readHostFn: () => host(7168, 500) });
    expect(report.outcome).toBe("HOST_CONSTRAINED");
    expect(report.errors.join()).toMatch(/admission QUEUE: available memory 500 MB/);
    expect(existsSync(join(dir, "admission-queue.json"))).toBe(true);
    void noisy;
  });
});

describe("cli", () => {
  it("parses the admission command", () => {
    expect(parseArgs(["admission", "--kind", "gate", "--issue", "3", "--min-mem-mb", "4000"])).toMatchObject({ command: "admission", kind: "gate", issue: 3, minMemMb: 4000 });
    expect(parseArgs(["admission", "--kind", "vm"])).toHaveProperty("error");
    expect(DEFAULT_LIMITS.gate.minAvailableMb).toBeGreaterThan(DEFAULT_LIMITS.worker.minAvailableMb);
  });
});
