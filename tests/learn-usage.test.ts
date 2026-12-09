import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { normalizeConfig, setActiveConfig } from "../src/config.mjs";
import { openLearningDb, runLearn } from "../src/learn/cli.mjs";
import { PACKAGE_VERSION, registerLearningRun } from "../src/learn/telemetry.mjs";
import { MAX_RECORDS_PER_RUN, recordUsage, usageReport, validateUsage } from "../src/learn/usage.mjs";

const repo = "example/usage";
const D = (c: string) => c.repeat(64);
const rec = (o = {}) => ({ runId: "r1", issue: 1, role: "worker", provider: "anthropic", model: "claude-x", source: "orca-receipt", inputTokens: 100, outputTokens: 50, costUsd: 0.5, costKind: "billed", receiptDigest: D("a"), ...o });

describe("usage visibility", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "orca-usage-"));
    setActiveConfig(normalizeConfig({ repo, stateDir: ".state" }, { repoRoot: root }));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const withDb = <T,>(fn: (db: ReturnType<typeof openLearningDb>) => T) => { const db = openLearningDb(root); try { return fn(db); } finally { db.close(); } };
  const setup = () => withDb((db) => { registerLearningRun(db, repo, { runId: "r1", issue: 1, packageVersion: PACKAGE_VERSION, workflow: "fleet", reviewMode: "default" }); registerLearningRun(db, repo, { runId: "r2", issue: 2, packageVersion: PACKAGE_VERSION, workflow: "fleet", reviewMode: "default" }); });
  const add = (o = {}) => withDb((db) => recordUsage(db, repo, validateUsage(rec(o)).usage as never));

  it("validates strictly: no free text, no inferred cost, kind-consistent dollars", () => {
    expect(validateUsage(rec()).usage).toMatchObject({ costKind: "billed", costUsd: 0.5 });
    expect(validateUsage(rec({ prompt: "secret text" })).error).toMatch(/unknown field prompt/);
    expect(validateUsage(rec({ costKind: "subscription", costUsd: 3 })).error).toMatch(/subscription usage is not API spend/);
    expect(validateUsage(rec({ costKind: "unknown", costUsd: 1 })).error).toBeTruthy();
    expect(validateUsage(rec({ costKind: "estimated", costUsd: undefined })).error).toMatch(/requires costUsd/);
    expect(validateUsage(rec({ inputTokens: -1 })).error).toMatch(/unknown is not zero/);
    expect(validateUsage(rec({ role: "boss" })).error).toBeTruthy();
    expect(validateUsage(rec({ receiptDigest: "abc" })).error).toMatch(/receiptDigest/);
    expect(validateUsage(rec({ provider: "Open AI" })).error).toBeTruthy();
    expect(validateUsage(null).error).toBeTruthy();
  });

  it("stores only attributable usage, idempotently, and refuses conflicts and floods", () => {
    setup();
    expect(add()).toMatchObject({ ok: true, alreadyRecorded: false });
    expect(add()).toMatchObject({ ok: true, alreadyRecorded: true });
    expect(add({ costUsd: 9 })).toMatchObject({ ok: false, code: "USAGE_CONFLICT" });
    expect(add({ runId: "ghost", receiptDigest: D("b") })).toMatchObject({ ok: false, code: "UNREGISTERED_RUN" });
    expect(add({ issue: 2, receiptDigest: D("b") })).toMatchObject({ ok: false, code: "UNREGISTERED_RUN" });
    for (let i = 1; i < MAX_RECORDS_PER_RUN; i += 1) add({ receiptDigest: i.toString(16).padStart(64, "0"), inputTokens: 1, outputTokens: 1, costUsd: 0.001 });
    expect(add({ receiptDigest: D("f") })).toMatchObject({ code: "USAGE_LIMIT" });
  });

  it("reports unknown as unknown, separates billed, estimated and subscription, and never prices subscription", () => {
    setup();
    add();                                                                                       // worker billed
    add({ receiptDigest: D("b"), inputTokens: 10, outputTokens: null, costUsd: 0.25, costKind: "estimated" });
    add({ runId: "r2", issue: 2, role: "reviewer", provider: "openai-codex", model: null, receiptDigest: D("c"), inputTokens: null, outputTokens: null, costUsd: null, costKind: "subscription", source: "operator-entered" });
    add({ runId: "r2", issue: 2, role: "reviewer", provider: "openai-codex", model: null, receiptDigest: D("d"), inputTokens: null, outputTokens: null, costUsd: null, costKind: "unknown" });
    const report = withDb((db) => usageReport(db, repo));
    expect(report.authorizes).toBe(false);
    expect(report.coverage).toMatchObject({ registeredRuns: 2, runsWithUsage: 2, runsWithoutUsage: 0 });
    const worker = report.groups.find((g: { role: string }) => g.role === "worker");
    expect(worker).toMatchObject({ records: 2, tokens: { inputSamples: 2, input: 110, outputSamples: 1, output: 50 }, apiSpend: { billedRecords: 1, billedUsd: 0.5, estimatedRecords: 1, estimatedUsd: 0.25 } });
    const reviewer = report.groups.find((g: { role: string }) => g.role === "reviewer");
    expect(reviewer).toMatchObject({ tokens: { inputSamples: 0, input: null, outputSamples: 0, output: null }, apiSpend: { billedUsd: null, estimatedUsd: null }, subscription: { records: 1 }, unknownCostRecords: 1 });
  });

  it("shows no data as no data, and a run without usage as unknown rather than free", () => {
    setup();
    expect(withDb((db) => usageReport(db, repo))).toMatchObject({ groups: [], coverage: { registeredRuns: 2, runsWithUsage: 0, runsWithoutUsage: 2 } });
  });

  it("works through the learn CLI and appears in learn report", () => {
    setup();
    const file = join(root, "u.json");
    writeFileSync(file, JSON.stringify(rec()));
    expect(runLearn(["usage", "--input", file], { repoRoot: root })).toMatchObject({ code: 0, result: { ok: true } });
    expect(runLearn(["usage", "--input", file], { repoRoot: root })).toMatchObject({ code: 0, result: { alreadyRecorded: true } });
    writeFileSync(file, JSON.stringify(rec({ transcript: "x" })));
    expect(runLearn(["usage", "--input", file], { repoRoot: root }).code).toBe(2);
    const report = runLearn(["report"], { repoRoot: root });
    expect(report.result.usage.groups).toHaveLength(1);
    expect(runLearn(["usage"], { repoRoot: root }).code).toBe(2);
  });
});
