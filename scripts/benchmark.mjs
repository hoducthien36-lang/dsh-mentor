/**
 * dsh-mentor 可复跑端到端性能与质量基准测试套件（零外部依赖）
 *
 * 用法：
 *   node scripts/benchmark.mjs          # 输出可读基准表 + 回归门槛检查
 *   node scripts/benchmark.mjs --json   # 输出机器可读 JSON 基准报告
 *
 * 覆盖 6 项核心实战场景：
 *   1. 插件冷启动与 27 个 MCP 工具注册（apply）
 *   2. 计划预检 Linter + DAG + 4-Hop 可分解度（<5ms 目标）
 *   3. 工作区批处理快照 vs 零增量瞬时短路（Git Plumbing 加速比）
 *   4. 多语言自动语法门禁 + CAS 验证动作缓存（冷/热命中加速比）
 *   5. ARBITER 零文件系统反例沙箱 + <5ms 负空间风险探针 + 规则编译器
 *   6. 多阶段 Worktree 双并行物理隔离合入 + DSSE Ed25519 签发/离线验签
 */

import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { apply, TOOL_NAMES } from "../lib/index.js";
import { validatePlan } from "../src/plan/dag.js";
import { lintPlanPreflight } from "../src/plan/preflight-linter.js";
import { analyzeDecomposability } from "../src/runtime/blast-radius.js";
import { captureWorkspaceSnapshot, computeStageDiffAudit } from "../src/runtime/workspace-diff.js";
import { runAutoSyntaxPrechecks } from "../src/runtime/prechecks.js";
import { clearVerifyCache } from "../src/runtime/verify-cache.js";
import { runCounterexampleProbe } from "../src/review/probe-sandbox.js";
import { extractDiffHazards } from "../src/review/hazard-extractor.js";
import { compileFindingToGuardRule } from "../src/review/rule-compiler.js";
import {
  probeGitWorktree,
  createWorkerWorktree,
  captureWorktreeDiff,
  mergeWorktreeSequential,
  cleanupWorktree,
} from "../src/runtime/worktree.js";
import { signVerificationReceiptDsse, verifyDsseReceiptEnvelope } from "../src/review/provenance-dsse.js";

const JSON_MODE = process.argv.includes("--json");
const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function round2(n) {
  return Math.round(n * 100) / 100;
}

async function bench(name, fn, { budgetMs = null } = {}) {
  const memBefore = process.memoryUsage().rss;
  const t0 = performance.now();
  const detail = await fn();
  const elapsedMs = round2(performance.now() - t0);
  const rssDeltaMb = round2((process.memoryUsage().rss - memBefore) / (1024 * 1024));
  const ok = budgetMs == null ? true : elapsedMs <= budgetMs;
  return { name, elapsedMs, budgetMs, ok, rssDeltaMb, detail };
}

async function runAll() {
  const startedAt = new Date().toISOString();
  const results = [];

  // 1) Cold Plugin Registration (apply)
  results.push(await bench("1. Plugin Registration (27 Tools)", async () => {
    const regTools = [];
    let dispose = null;
    const fakeCtx = {
      tools: { register: (t) => { regTools.push(t.name); return () => {}; }, guard: () => () => {} },
      effect: (fn) => { dispose = fn; },
    };
    await apply(fakeCtx, { autoWakeMain: false });
    dispose?.();
    return { registeredTools: regTools.length, expected: TOOL_NAMES.length };
  }, { budgetMs: 500 }));

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "mentor-bench-"));
  try {
  // 2) Plan Preflight Linter + DAG + Decomposability (50 iterations averaged)
  results.push(await bench("2. Plan Preflight + DAG (avg/iter)", async () => {
    const planWs = path.join(tmpDir, "plan-ws");
    await mkdir(path.join(planWs, "src"), { recursive: true });
    await writeFile(path.join(planWs, "src/alpha.js"), "export const alpha = () => 1;\n", "utf8");
    await writeFile(path.join(planWs, "src/beta.js"), "export const beta = () => 2;\n", "utf8");
    await writeFile(path.join(planWs, "src/gamma.js"), "import { alpha } from './alpha.js';\nexport const gamma = () => alpha() + 1;\n", "utf8");
    const plan = {
      objective: "① 实现 alpha 模块；② 实现 beta 模块；③ 组装 gamma 模块",
      criteria: [
        { id: "c1", text: "实现 alpha", observe: { tool: "read", outcome: "success" } },
        { id: "c2", text: "实现 beta", observe: { tool: "edit", outcome: "success" } },
        { id: "c3", text: "组装 gamma" },
      ],
      stages: [
        { id: "s1", title: "Alpha 模块", criterionIds: ["c1"], dependsOn: [], writePaths: ["src/alpha.js"] },
        { id: "s2", title: "Beta 模块", criterionIds: ["c2"], dependsOn: [], writePaths: ["src/beta.js"] },
        { id: "s3", title: "Gamma 模块", criterionIds: ["c3"], dependsOn: ["s1"], writePaths: ["src/gamma.js"] },
      ],
    };
    const iters = 50;
    const t0 = performance.now();
    let okCount = 0;
    for (let i = 0; i < iters; i += 1) {
      const lint = lintPlanPreflight({ ...plan, workspaceRoot: planWs, repoPolicy: { protectedPaths: ["src/security/**"] } });
      const dag = validatePlan(plan);
      if (lint.ok && dag.ok) okCount += 1;
    }
    const perIterMs = round2((performance.now() - t0) / iters);
    const decomp = analyzeDecomposability({ workspaceRoot: planWs, stages: plan.stages });
    return { perIterMs, iters, okCount, decomposable: Boolean(decomp?.decomposable), score: decomp?.score ?? 0 };
  }, { budgetMs: 250 }));

  // 3) Workspace Git Snapshot + Zero-Delta Short-Circuit
  results.push(await bench("3. Git Snapshot & Zero-Delta Diff", async () => {
    const t1 = performance.now();
    const s1 = await captureWorkspaceSnapshot({ workspaceRoot: REPO_ROOT });
    const snapMs = round2(performance.now() - t1);

    const t2 = performance.now();
    const zeroDiff = await computeStageDiffAudit({
      workspaceRoot: REPO_ROOT,
      baseline: s1,
      current: s1,
      writePaths: ["src/"],
    });
    const zeroDeltaMs = round2(performance.now() - t2);

    return {
      mode: s1.mode,
      snapMs,
      zeroDeltaMs,
      zeroDeltaHit: zeroDiff.ok === true && (zeroDiff.audit?.totalChangedFiles ?? 0) === 0,
    };
  }, { budgetMs: 3000 }));

  // 4) Multilingual Auto-Syntax + CAS Verification Cache (Cold vs Warm)
    await mkdir(path.join(tmpDir, "src"), { recursive: true });
    const sampleFiles = [];
    for (let i = 0; i < 6; i += 1) {
      const rel = `src/mod_${i}.mjs`;
      await writeFile(path.join(tmpDir, rel), `export function fn${i}(x) { return x + ${i}; }\n`, "utf8");
      sampleFiles.push(rel);
    }
    await writeFile(path.join(tmpDir, "src/data.json"), JSON.stringify({ ok: true, items: [1, 2, 3] }), "utf8");
    sampleFiles.push("src/data.json");

    clearVerifyCache();
    results.push(await bench("4. Auto-Syntax + CAS Cache (Cold→Warm)", async () => {
      const tCold = performance.now();
      const cold = await runAutoSyntaxPrechecks({ workspaceRoot: tmpDir, changedFiles: sampleFiles });
      const coldMs = round2(performance.now() - tCold);

      const tWarm = performance.now();
      const warm = await runAutoSyntaxPrechecks({ workspaceRoot: tmpDir, changedFiles: sampleFiles });
      const warmMs = round2(performance.now() - tWarm);

      const speedup = warmMs > 0 ? round2(coldMs / warmMs) : 999;
      return {
        files: sampleFiles.length,
        coldMs,
        warmMs,
        speedupX: speedup,
        warmCacheHits: warm.cacheHits ?? 0,
        allOk: cold.ok && warm.ok,
      };
    }, { budgetMs: 4000 }));

    // 5) ARBITER Zero-FS Sandbox + 5ms Negative-Space Hazard + Rule Compiler
    results.push(await bench("5. ARBITER Sandbox + Hazards + Compiler", async () => {
      const tProbe = performance.now();
      const repro = runCounterexampleProbe({
        targetSource: `export function parsePort(p) { return p || 3000; }`,
        probeCode: `assert.equal(parsePort(0), 0);`,
      });
      const probeMs = round2(performance.now() - tProbe);

      const compiled = compileFindingToGuardRule({
        id: "f-bench",
        severity: "blocking",
        text: "禁止调用 `dangerouslySetInnerHTML`",
        quotes: ["dangerouslySetInnerHTML"],
      });

      const bigDiff = [
        "+++ b/src/app.js",
        "@@ -1,1 +1,60 @@",
        ...Array.from({ length: 50 }, (_, i) => `+const v${i} = ${i};`),
        "+const parsed = JSON.parse(rawBody);",
        "+el.dangerouslySetInnerHTML = html;",
      ].join("\n");

      const tHz = performance.now();
      const hz = extractDiffHazards(bigDiff, ["src/app.js"], { extraRules: compiled.ok ? [compiled.rule] : [] });
      const hazardMs = round2(performance.now() - tHz);

      return {
        probeVerdict: repro.verdict,
        probeMs,
        hazardMs,
        hazardsFound: hz.hazards.length,
        compiledRuleOk: compiled.ok,
      };
    }, { budgetMs: 500 }));

    // 6) Dual-Worktree Parallel Isolation & Sequential Merge + DSSE Ed25519 Sign/Verify
    const gitRepo = path.join(tmpDir, "repo");
    await mkdir(path.join(gitRepo, "src"), { recursive: true });
    await writeFile(path.join(gitRepo, "src/a.js"), "export const a = 1;\n", "utf8");
    await writeFile(path.join(gitRepo, "src/b.js"), "export const b = 1;\n", "utf8");
    execFileSync("git", ["init", "-b", "main"], { cwd: gitRepo, windowsHide: true, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "bench@mentor.local"], { cwd: gitRepo, windowsHide: true, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Mentor Bench"], { cwd: gitRepo, windowsHide: true, stdio: "ignore" });
    execFileSync("git", ["add", "."], { cwd: gitRepo, windowsHide: true, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: gitRepo, windowsHide: true, stdio: "ignore" });

    results.push(await bench("6. Dual Worktree Merge + DSSE Ed25519", async () => {
      const probe = await probeGitWorktree(gitRepo);
      const wt1 = await createWorkerWorktree({ repoRoot: probe.repoRoot, baseHead: probe.baseHead, batchId: "b1", stageId: "s1", attempt: 1 });
      const wt2 = await createWorkerWorktree({ repoRoot: probe.repoRoot, baseHead: probe.baseHead, batchId: "b1", stageId: "s2", attempt: 1 });
      await writeFile(path.join(wt1.worktreePath, "src/a.js"), "export const a = 2;\n", "utf8");
      await writeFile(path.join(wt2.worktreePath, "src/b.js"), "export const b = 2;\n", "utf8");
      const d1 = await captureWorktreeDiff({ worktreePath: wt1.worktreePath, baseHead: probe.baseHead, stageId: "s1", writePaths: ["src/a.js"] });
      const d2 = await captureWorktreeDiff({ worktreePath: wt2.worktreePath, baseHead: probe.baseHead, stageId: "s2", writePaths: ["src/b.js"] });
      const merged = await mergeWorktreeSequential({
        repoRoot: probe.repoRoot,
        baseHead: probe.baseHead,
        items: [
          { stageId: "s1", branch: wt1.branch, patch: d1.patch, commitSha: d1.commitSha, hasChanges: d1.hasChanges, changedFiles: d1.changedFiles },
          { stageId: "s2", branch: wt2.branch, patch: d2.patch, commitSha: d2.commitSha, hasChanges: d2.hasChanges, changedFiles: d2.changedFiles },
        ],
      });
      await cleanupWorktree({ repoRoot: probe.repoRoot, worktreePath: wt1.worktreePath, branch: wt1.branch, keepBranch: false });
      await cleanupWorktree({ repoRoot: probe.repoRoot, worktreePath: wt2.worktreePath, branch: wt2.branch, keepBranch: false });

      const tDsse = performance.now();
      const signed = await signVerificationReceiptDsse({
        task: { id: "t-bench", objective: "bench", phase: "completed", planVersion: 1, criteria: [], stages: [{ id: "s1", title: "s1", criterionIds: [] }], nodeRuns: [], reviews: [], findings: [] },
      });
      const verified = verifyDsseReceiptEnvelope({ envelope: signed.envelope, publicKeyPem: signed.publicKeyPem });
      const dsseMs = round2(performance.now() - tDsse);

      return {
        mergedOk: merged.ok,
        mergedCount: merged.results.filter((r) => r.status === "merged").length,
        dsseMs,
        dsseValid: verified.valid,
      };
    }, { budgetMs: 8000 }));
  } finally {
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }

  const correctnessEntries = [
    ["reg.registeredTools === 27", results[0]?.detail?.registeredTools === 27],
    ["preflight.okCount === 50", results[1]?.detail?.okCount === 50],
    ["preflight.decomposable === true", results[1]?.detail?.decomposable === true],
    ["diff.zeroDeltaHit === true", results[2]?.detail?.zeroDeltaHit === true],
    ["cas.allOk && warmCacheHits === 7", results[3]?.detail?.allOk === true && results[3]?.detail?.warmCacheHits === 7],
    ["arbiter.confirmed-bug && hazards >= 2", results[4]?.detail?.probeVerdict === "confirmed-bug" && results[4]?.detail?.hazardsFound >= 2],
    ["worktree.mergedOk && count === 2 && dsseValid", results[5]?.detail?.mergedOk === true && results[5]?.detail?.mergedCount === 2 && results[5]?.detail?.dsseValid === true],
  ];
  const failedCorrectness = correctnessEntries.filter(([, ok]) => !ok).map(([name]) => name);
  const allCorrect = failedCorrectness.length === 0;
  const allWithinBudget = results.every((r) => r.ok) && allCorrect;
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const report = {
    version: pkg.version,
    node: process.version,
    platform: process.platform,
    startedAt,
    allCorrect,
    failedCorrectness,
    allWithinBudget,
    results,
  };

  if (JSON_MODE) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`\n=== dsh-mentor v${report.version} Benchmark Suite (${report.node} / ${report.platform}) ===\n`);
    for (const r of results) {
      const status = r.ok ? "PASS" : "SLOW";
      const budget = r.budgetMs != null ? ` / budget ${r.budgetMs}ms` : "";
      console.log(`[${status}] ${r.name.padEnd(42)} ${String(r.elapsedMs).padStart(7)}ms${budget}  (rss ${r.rssDeltaMb >= 0 ? "+" : ""}${r.rssDeltaMb}MB)`);
      console.log(`       ${JSON.stringify(r.detail)}`);
    }
    console.log(`\nSummary: ${results.filter((r) => r.ok).length}/${results.length} within budget; correctness=${allCorrect ? "PASS" : `FAIL (${failedCorrectness.join(", ")})`}.\n`);
  }

  if (!allWithinBudget) process.exitCode = 1;
}

runAll().catch((err) => {
  console.error("[benchmark] fatal:", err);
  process.exitCode = 1;
});
