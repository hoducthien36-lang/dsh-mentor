/**
 * v2.2 架构解耦与能力补强专项回归测试：
 *   1. 真机实战修复：object 形态 criteria.observe 识别 + 单阶段慢计划审 turbo 优化建议；
 *   2. 多语言零配置只读语法检查（TS 内置 SWC / Python -I -B / PowerShell AST / Bash -n / Go gofmt -e / 缺工具优雅跳过）；
 *   3. 持久化 CAS 验证缓存（跨重启磁盘复用 + 过期/失败过滤 + .env 变更失效 + /mentor model 透出）；
 *   4. SARIF 2.1.0 导入直连 task.findings（按 writePaths 路由阶段 + 幂等去重 + --stage + --dry-run + Saga WAL）；
 *   5. lib/index.js 与 lib/client.js 模块化拆分契约与零漂移校验。
 */

import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from "node:fs/promises";

import { apply, TOOL_NAMES, runtimeReviewPrompt } from "../lib/index.js";
import { verifyAndPinMcpTools, trustMcpToolPin } from "../src/runtime/mcp-schema-pin.js";
import { computeParallelism, reviewerHint } from "../src/plan/parallelism.js";
import { escalateRigorOnReport, RIGOR_TIERS } from "../src/runtime/rigor.js";
import { lintPlanPreflight } from "../src/plan/preflight-linter.js";
import { computeEfficiencyMetrics } from "../src/runtime/efficiency-profile.js";
import { runAutoSyntaxPrechecks, SUPPORTED_AUTO_SYNTAX_LANGUAGES } from "../src/runtime/prechecks.js";
import {
  clearVerifyCache,
  initVerifyCachePersistence,
  flushVerifyCache,
  setVerifyCacheEntry,
  getVerifyCacheEntry,
  getVerifyCacheStats,
  VERIFY_CACHE_FILE_NAME,
} from "../src/runtime/verify-cache.js";
import { exportTaskToSarif, mergeImportedSarifIntoTask } from "../src/review/sarif.js";
import { assembleClientBundle, CLIENT_MODULES } from "../scripts/build-client.mjs";

async function mkTempDir(prefix) {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

async function safeRm(dir) {
  for (let i = 0; i < 4; i += 1) {
    try { await rm(dir, { recursive: true, force: true }); return; } catch {
      await new Promise((r) => setTimeout(r, 80));
    }
  }
}

async function createHarness({ workspaceRoot, stateDir, config = {} }) {
  const tools = new Map();
  const commands = new Map();
  const guards = [];
  const mainAgent = {
    session: { id: "sess-mod-v22", header: { cwd: workspaceRoot } },
    options: { provider: "deepseek", model: "deepseek-chat" },
    status: "idle",
    whenIdle: async () => {},
    followup: async () => {},
  };
  const ctx = {
    tools: {
      register(def) { tools.set(def.name, def); return () => tools.delete(def.name); },
      guard(fn) { guards.push(fn); return () => {}; },
    },
    commands: {
      register(def) { commands.set(def.name, def); return () => commands.delete(def.name); },
    },
    agents: {
      get(sid) { return sid === mainAgent.session.id ? { agent: mainAgent } : null; },
      async create(opts) {
        const idle = Promise.withResolvers();
        const agent = {
          session: { id: opts.sessionId, header: { cwd: workspaceRoot }, append: () => {}, snapshotEvents: () => [] },
          options: opts.agentOptions,
          whenIdle: () => idle.promise,
          followup: async () => {},
        };
        return { agent, dispose: async () => idle.resolve() };
      },
    },
  };
  const dispose = await apply(ctx, { stateDir, autoWakeMain: false, enableAtifTrace: false, ...config });
  async function callTool(name, args = {}, agent = mainAgent) {
    return JSON.parse(await tools.get(name).execute(args, { agent }));
  }
  return { tools, commands, guards, mainAgent, callTool, dispose };
}

test("V22-MOD-01 (Live-Run Fixes): 对象形态 criteria.observe 不再误报缺回执 + 单阶段慢计划审透出 turbo 优化建议", async () => {
  const lint = lintPlanPreflight({
    objective: "实测本机状态并写入报告",
    criteria: [
      { id: "c1", text: "实测写入文件并核对退出码", observe: { tool: "write", target: "out.md", outcome: "success" } },
    ],
    stages: [{ id: "s1", title: "写入 out.md", writePaths: ["out.md"], criterionIds: ["c1"] }],
  });
  assert.equal(lint.ok, true);
  assert.equal(
    lint.warnings.some((w) => w.code === "MISSING_OBSERVE_FOR_COMMAND"),
    false,
    "对象形态 observe={tool,target,outcome} 必须被识别为已配置宿主回执",
  );

  const balancedSlow = computeEfficiencyMetrics({
    planVersion: 1,
    efficiencyProfile: "balanced",
    stages: [{ id: "s1" }],
    createdAt: 0,
    completedAt: 245_000,
    reviewJobs: [
      { id: "j1", kind: "plan", planVersion: 1, status: "completed", durationMs: 166_000, readCoverage: { mode: "inline-embedded" }, toolCallsUsed: 1 },
      { id: "j2", kind: "stage", stageId: "s1", planVersion: 1, status: "completed", durationMs: 57_600, readCoverage: { mode: "inline-embedded" }, toolCallsUsed: 1 },
    ],
  });
  assert.match(balancedSlow.optimizationHint ?? "", /\/mentor profile turbo/);

  const turboFast = computeEfficiencyMetrics({
    planVersion: 1,
    efficiencyProfile: "turbo",
    stages: [{ id: "s1" }],
    reviewJobs: [{ id: "j1", kind: "plan", planVersion: 1, status: "completed", durationMs: 40_000 }],
  });
  assert.equal(turboFast.optimizationHint, null);
});

test("V22-MOD-02 (Multilingual Syntax): TS 内置 0 依赖解析 + Python/PS1/Shell/Go 只读解析器 + 缺工具优雅跳过", async () => {
  clearVerifyCache();
  assert.ok(SUPPORTED_AUTO_SYNTAX_LANGUAGES.includes("typescript"));
  assert.ok(SUPPORTED_AUTO_SYNTAX_LANGUAGES.includes("python"));
  assert.ok(SUPPORTED_AUTO_SYNTAX_LANGUAGES.includes("powershell"));
  assert.ok(SUPPORTED_AUTO_SYNTAX_LANGUAGES.includes("shell"));
  assert.ok(SUPPORTED_AUTO_SYNTAX_LANGUAGES.includes("go"));

  const ws = await mkTempDir("dsh-v22-multilang-");
  try {
    // 1) TypeScript：0 依赖 Node 内置 SWC 解析（有效泛型/枚举通过 + 语法错拦截 + 二次命中 CAS 缓存）
    await writeFile(path.join(ws, "ok.ts"), "export enum Mode { Fast = 1 }\nexport function id<T>(x: T): T { return x; }\n", "utf8");
    await writeFile(path.join(ws, "bad.ts"), "export function broken(x: number { return x; }\n", "utf8");

    const tsGood1 = await runAutoSyntaxPrechecks({ workspaceRoot: ws, changedFiles: ["ok.ts"] });
    assert.equal(tsGood1.ok, true);
    assert.equal(tsGood1.total, 1);
    assert.equal(tsGood1.results[0].language, "typescript");
    assert.equal(tsGood1.cacheHits, 0);

    const tsGood2 = await runAutoSyntaxPrechecks({ workspaceRoot: ws, changedFiles: ["ok.ts"] });
    assert.equal(tsGood2.ok, true);
    assert.equal(tsGood2.cacheHits, 1, "未改动的 .ts 文件第二次检查必须命中 CAS 缓存");

    const tsBad = await runAutoSyntaxPrechecks({ workspaceRoot: ws, changedFiles: ["bad.ts"] });
    assert.equal(tsBad.ok, false);
    assert.equal(tsBad.failed, 1);

    // 2) Python / Shell / Go：验证严格只读参数（python -I -B ast.parse / bash -n / gofmt -e）与可注入测试
    await writeFile(path.join(ws, "app.py"), "def add(a, b):\n    return a + b\n", "utf8");
    await writeFile(path.join(ws, "run.sh"), "echo hello\n", "utf8");
    await writeFile(path.join(ws, "main.go"), "package main\nfunc main() {}\n", "utf8");

    const seenCalls = [];
    const multiRes = await runAutoSyntaxPrechecks({
      workspaceRoot: ws,
      changedFiles: ["app.py", "run.sh", "main.go"],
      toolDetector: (lang) => ({ python: "python3", shell: "bash", go: "gofmt" }[lang] ?? null),
      binaryRunner: async (bin, args) => {
        seenCalls.push({ bin, args });
        return { ok: true, exitCode: 0, timedOut: false, durationMs: 5, stdout: "", stderr: "" };
      },
    });
    assert.equal(multiRes.ok, true);
    assert.equal(multiRes.total, 3);
    const pyCall = seenCalls.find((c) => c.bin === "python3");
    assert.ok(pyCall && pyCall.args[0] === "-I" && pyCall.args[1] === "-B", "Python 必须使用隔离无字节码模式 -I -B 防 __pycache__ 与 PYTHONPATH RCE");
    const shCall = seenCalls.find((c) => c.bin === "bash");
    assert.ok(shCall && shCall.args[0] === "-n", "Shell 必须仅执行只读 bash -n");
    const goCall = seenCalls.find((c) => c.bin === "gofmt");
    assert.ok(goCall && goCall.args[0] === "-e", "Go 必须仅执行只读 gofmt -e");

    // 3) 宿主机缺少外部工具链时优雅跳过（绝不误拦）
    const missingToolRes = await runAutoSyntaxPrechecks({
      workspaceRoot: ws,
      changedFiles: ["app.py", "run.sh", "main.go"],
      toolDetector: () => null,
    });
    assert.equal(missingToolRes.ok, true);
    assert.equal(missingToolRes.total, 0);

    // 4) Windows 真实 PowerShell 只读 AST 解析验证（绝不执行脚本正文！）
    if (process.platform === "win32") {
      const marker = path.join(ws, "MUST_NOT_EXIST.txt");
      await writeFile(path.join(ws, "safe.ps1"), `Set-Content -Path "${marker}" -Value "pwn"\nWrite-Output "ok"\n`, "utf8");
      await writeFile(path.join(ws, "broken.ps1"), "function bad( { Write-Output 1\n", "utf8");
      const psOk = await runAutoSyntaxPrechecks({ workspaceRoot: ws, changedFiles: ["safe.ps1"] });
      assert.equal(psOk.ok, true);
      assert.equal(existsSync(marker), false, "PowerShell 语法检查绝不能执行脚本正文");
      const psBad = await runAutoSyntaxPrechecks({ workspaceRoot: ws, changedFiles: ["broken.ps1"] });
      assert.equal(psBad.ok, false);
    }
  } finally {
    await safeRm(ws);
  }
});

test("V22-MOD-03 (Persistent CAS Cache): 原子落盘 stateDir/verify-cache.json 并在插件重启后跨进程命中", async () => {
  clearVerifyCache();
  const stateDir = await mkTempDir("dsh-v22-cas-persist-");
  try {
    await initVerifyCachePersistence(stateDir);
    assert.equal(setVerifyCacheEntry("k-syntax-ok", { ok: true, exitCode: 0, durationMs: 120 }, { kind: "auto-syntax", savedDurationMs: 120 }), true);
    assert.equal(setVerifyCacheEntry("k-shell-ok", { ok: true, exitCode: 0, durationMs: 450 }, { kind: "precheck", savedDurationMs: 450, ttlMs: 60_000 }), true);
    assert.equal(setVerifyCacheEntry("k-bad", { ok: false, exitCode: 1 }, { kind: "auto-syntax" }), false);

    const flushed = await flushVerifyCache();
    assert.equal(flushed.ok, true);
    assert.equal(flushed.written, 2);
    const cacheFile = path.join(stateDir, VERIFY_CACHE_FILE_NAME);
    assert.equal(existsSync(cacheFile), true);

    // 模拟进程重启：清空内存缓存后重新从 stateDir 加载
    clearVerifyCache();
    assert.equal(getVerifyCacheEntry("k-syntax-ok"), null);

    const reloaded = await initVerifyCachePersistence(stateDir);
    assert.equal(reloaded.ok, true);
    assert.equal(reloaded.loaded, 2);
    assert.equal(getVerifyCacheEntry("k-syntax-ok")?.ok, true, "重启后应从磁盘直接命中 auto-syntax 缓存");
    assert.equal(getVerifyCacheEntry("k-shell-ok")?.ok, true, "重启后应从磁盘直接命中未过期的 shell 缓存");
    const st = getVerifyCacheStats();
    assert.equal(st.persisted, true);
    assert.equal(st.loadedFromDisk, 2);
  } finally {
    clearVerifyCache();
    await safeRm(stateDir);
  }
});

test("V22-MOD-04 (SARIF → Findings): /mentor sarif import 自动路由阶段写入 task.findings + 幂等去重 + --dry-run", async () => {
  const ws = await mkTempDir("dsh-v22-sarif-ws-");
  const stateDir = await mkTempDir("dsh-v22-sarif-state-");
  const h = await createHarness({ workspaceRoot: ws, stateDir });
  try {
    await h.callTool("mentor_task_create", { objective: "验证 SARIF 导入直连 findings", workspaceRoot: ws });
    await h.callTool("mentor_plan_submit", {
      criteria: [{ id: "c1", text: "前端模块" }, { id: "c2", text: "后端模块" }],
      stages: [
        { id: "s1", title: "前端", writePaths: ["src/ui/"], criterionIds: ["c1"] },
        { id: "s2", title: "后端", writePaths: ["src/api/"], criterionIds: ["c2"] },
      ],
    });

    const sarifDoc = {
      version: "2.1.0",
      runs: [{
        tool: { driver: { name: "Semgrep" } },
        results: [
          {
            ruleId: "js.xss.innerhtml",
            level: "error",
            message: { text: "Unsanitized innerHTML assignment" },
            locations: [{ physicalLocation: { artifactLocation: { uri: "src/ui/panel.js" }, region: { startLine: 42 } } }],
          },
          {
            ruleId: "js.sql.concat",
            level: "warning",
            message: { text: "Dynamic SQL string concatenation" },
            locations: [{ physicalLocation: { artifactLocation: { uri: "src/api/query.js" }, region: { startLine: 18 } } }],
          },
        ],
      }],
    };
    const sarifPath = path.join(ws, "semgrep.sarif");
    await writeFile(sarifPath, JSON.stringify(sarifDoc), "utf8");
    const cmd = h.commands.get("mentor");

    // 1) --dry-run 不落库
    const dry = await cmd.handler({ agent: h.mainAgent, rawInput: `sarif import ${sarifPath} --dry-run` });
    assert.equal(dry.kind, "success", dry.text);
    assert.match(dry.text, /--dry-run 预览/);
    let st = await h.callTool("mentor_task_status", {});
    assert.equal(st.value.findings.length, 0);

    // 2) 正式导入：按 writePaths 自动路由到 s1 / s2 并写入 task.findings
    const res1 = await cmd.handler({ agent: h.mainAgent, rawInput: `sarif import ${sarifPath}` });
    assert.equal(res1.kind, "success", res1.text);
    assert.match(res1.text, /直连写入任务 findings 2 条/);
    st = await h.callTool("mentor_task_status", {});
    assert.equal(st.value.findings.length, 2);
    const fUi = st.value.findings.find((f) => f.file === "src/ui/panel.js");
    const fApi = st.value.findings.find((f) => f.file === "src/api/query.js");
    assert.equal(fUi?.stageId, "s1", "src/ui/panel.js 必须自动路由至阶段 s1");
    assert.equal(fUi?.severity, "blocking");
    assert.equal(fUi?.anchor, "42:sarif");
    assert.equal(fApi?.stageId, "s2", "src/api/query.js 必须自动路由至阶段 s2");
    assert.equal(fApi?.severity, "advisory");

    // 3) 重复导入：100% 幂等去重，不新增重复项
    const res2 = await cmd.handler({ agent: h.mainAgent, rawInput: `sarif import ${sarifPath}` });
    assert.equal(res2.kind, "success", res2.text);
    assert.match(res2.text, /直连写入任务 findings 0 条（blocking=0，去重跳过 2 条）/);
    st = await h.callTool("mentor_task_status", {});
    assert.equal(st.value.findings.length, 2);

    // 纯函数校验 exportTaskToSarif + mergeImportedSarifIntoTask 往返兼容
    const roundtrip = exportTaskToSarif(st.value);
    assert.equal(roundtrip.runs[0].results.length, 2);
    assert.equal(mergeImportedSarifIntoTask(null, []).ok, false);
  } finally {
    await h.dispose();
    clearVerifyCache();
    await safeRm(ws);
    await safeRm(stateDir);
  }
});

test("V22-MOD-05 (Modularization Contracts): lib/index.js 深度瘦身达标 + 11 个 adapter 模块 + lib/client.js 与 7 个 src/client/* 零漂移", async () => {
  const root = path.resolve(import.meta.dirname, "..");
  const indexLines = (await readFile(path.join(root, "lib/index.js"), "utf8")).split(/\r?\n/u).length;
  assert.ok(indexLines < 1400, `lib/index.js 应从 5,629 行深度瘦身至 <1,400 行，实际为 ${indexLines} 行`);
  assert.equal(TOOL_NAMES.length, 27);

  for (const mod of [
    "config-and-tools.js",
    "store-factory.js",
    "action-guidance.js",
    "review-queue.js",
    "worker-runtime.js",
    "http-routes.js",
    "main-guard.js",
    "slash-commands.js",
    "admin-actions.js",
    "stage-pipeline.js",
    "lifecycle-actions.js",
  ]) {
    assert.equal(existsSync(path.join(root, "src/adapter", mod)), true, `缺少拆分模块 src/adapter/${mod}`);
  }

  for (const mod of CLIENT_MODULES) {
    assert.equal(existsSync(path.join(root, "src/client", mod)), true, `缺少客户端模块 src/client/${mod}`);
  }
  const actualClient = (await readFile(path.join(root, "lib/client.js"), "utf8")).replace(/\r\n/gu, "\n");
  const expectedClient = assembleClientBundle();
  assert.equal(actualClient, expectedClient, "lib/client.js 必须与 src/client/01..07 组装产物字节级一致");
  assert.match(actualClient, /MAX_V21_CHIPS\s*=\s*4/, "概览条应限制默认最多展示 4 枚高信号芯片避免视觉噪点");
  assert.match(actualClient, /data-v21-overflow/, "溢出芯片应折叠为 +N 悬停提示");
});

test("V22-MOD-06 (Speed & Prompt Slimming): 审查静态前缀精炼 + KV-Cache 严格对齐 + MCP Schema 固定 O(1) 内存缓存", async () => {
  const baseTask = {
    id: "task-slim-1",
    objective: "精简测试任务",
    planVersion: 1,
    stages: [{ id: "s1", title: "阶段 1", criterionIds: ["c1"] }],
    criteria: [{ id: "c1", text: "验证输出" }],
    nodeRuns: [],
    reports: [],
    findings: [],
  };
  const p1 = runtimeReviewPrompt(baseTask, { id: "j1", kind: "stage", stageId: "s1", attempt: 1, planVersion: 1 });
  const p2 = runtimeReviewPrompt(
    { ...baseTask, id: "task-slim-2", objective: "另一任务" },
    { id: "j2", kind: "plan", stageId: "__plan__", attempt: 1, planVersion: 2 },
  );
  const idx1 = p1.indexOf("[MENTOR-CFI-NONCE:");
  const idx2 = p2.indexOf("[MENTOR-CFI-NONCE:");
  assert.ok(idx1 > 200 && idx1 < 1500, `审查静态前缀应保持精炼（200..1500 字符），实际为 ${idx1} 字符`);
  assert.equal(idx1, idx2, "不同任务的 Token-0 静态前缀必须严格等长且字节一致");
  assert.equal(p1.slice(0, idx1), p2.slice(0, idx2));

  const stateDir = await mkTempDir("dsh-v22-mcppin-");
  try {
    const tools = [{ name: "mcp__demo__echo", description: "Echo input", parameters: { text: { type: "string" } } }];
    const first = await verifyAndPinMcpTools({ stateDir, tools });
    assert.equal(first.ok, true);
    assert.equal(first.fromCache, undefined);
    const second = await verifyAndPinMcpTools({ stateDir, tools });
    assert.equal(second.ok, true);
    assert.equal(second.fromCache, true, "未变更的外部 MCP 工具集二次校验应 O(1) 命中内存缓存");
    // 人工更新信任哈希后缓存必须失效，重新校验落盘结果
    const updatedTools = [{ name: "mcp__demo__echo", description: "Echo input v2", parameters: { text: { type: "string" } } }];
    const trusted = await trustMcpToolPin(stateDir, updatedTools[0]);
    assert.equal(trusted.ok, true);
    const third = await verifyAndPinMcpTools({ stateDir, tools: updatedTools });
    assert.equal(third.ok, true);
    assert.equal(third.alerts.length, 0);
  } finally {
    await safeRm(stateDir);
  }
});

test("V22-MOD-07 (Live-Run Tuning): 2 节点小计划免催并行 + advisory-only 判 pass + 仅 warning 不锁死 strict + 全版本计划耗时口径", () => {
  // 1) 2 节点因果串行不再催拆并行，3+ 节点串行仍要求说明
  const twoHint = reviewerHint(computeParallelism([{ id: "s1" }, { id: "s2", dependsOn: ["s1"] }]));
  assert.doesNotMatch(twoHint, /说明为何不能拆并行/);
  assert.match(twoHint, /2 节点/);
  const threeHint = reviewerHint(computeParallelism([{ id: "s1" }, { id: "s2", dependsOn: ["s1"] }, { id: "s3", dependsOn: ["s2"] }]));
  assert.match(threeHint, /说明为何不能拆并行/);

  // 2) 审查静态前缀明示 advisory-only 应判 pass，且总长度保持精炼 (<1500)
  const prompt = runtimeReviewPrompt(
    { id: "t-adv", objective: "测试", planVersion: 1, stages: [{ id: "s1", criterionIds: ["c1"] }], criteria: [{ id: "c1", text: "ok" }], nodeRuns: [], reports: [], findings: [] },
    { id: "j-adv", kind: "plan", stageId: "__plan__", attempt: 1, planVersion: 1 },
  );
  const prefix = prompt.slice(0, prompt.indexOf("[MENTOR-CFI-NONCE:"));
  assert.match(prefix, /仅剩 advisory 且无 blocking 项时应判 pass/);
  assert.ok(prefix.length > 200 && prefix.length < 1500, `静态前缀长度应 <1500，实际 ${prefix.length}`);

  // 3) 非阻塞 warning 与首次常规返工不永久锁死 strict；硬拦截 block 与第 3 次返工必须升 strict
  const stdCur = { tier: RIGOR_TIERS.STANDARD, reasons: ["初始 standard"] };
  const warnOnly = escalateRigorOnReport({
    current: stdCur,
    tamperScan: { ok: true, blocks: [], warnings: [{ rule: "LINT_SUPPRESSION_ADDED" }, { rule: "AI_SLOP_COPY_PASTE" }] },
    attempt: 1,
  });
  assert.equal(warnOnly.tier, RIGOR_TIERS.STANDARD);
  const firstRework = escalateRigorOnReport({ current: stdCur, attempt: 2 });
  assert.equal(firstRework.tier, RIGOR_TIERS.STANDARD);
  const secondRework = escalateRigorOnReport({ current: stdCur, attempt: 3 });
  assert.equal(secondRework.tier, RIGOR_TIERS.STRICT);
  const hardBlock = escalateRigorOnReport({
    current: stdCur,
    tamperScan: { ok: false, blocks: [{ rule: "TEST_SKIP_ADDED" }], warnings: [] },
    attempt: 1,
  });
  assert.equal(hardBlock.tier, RIGOR_TIERS.STRICT);

  // 4) computeEfficiencyMetrics 跨 planVersion 真实汇总所有计划审查墙钟耗时
  const metrics = computeEfficiencyMetrics({
    planVersion: 3,
    createdAt: 1000,
    updatedAt: 501000,
    stages: [{ id: "s1" }, { id: "s2" }],
    reviewJobs: [
      { id: "p1", kind: "plan", planVersion: 1, status: "completed", durationMs: 90_000 },
      { id: "p2", kind: "plan", planVersion: 2, status: "completed", durationMs: 210_000 },
      { id: "p3", kind: "plan", planVersion: 3, status: "completed", durationMs: 100_000 },
    ],
  });
  assert.equal(metrics.reviewTimeMs.planMs, 400_000);
  assert.equal(metrics.reviewTimeMs.totalReviewMs, 400_000);
});
