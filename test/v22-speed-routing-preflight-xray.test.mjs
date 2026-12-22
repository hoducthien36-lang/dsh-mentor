/**
 * v2.2.0 · 零摩擦极速验证、确定性计划预检、CAS 验证缓存、风险分轨路由与瓶颈 X-Ray 对抗性回归测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";

import { apply, runtimeReviewPrompt, TOOL_NAMES } from "../lib/index.js";
import {
  buildInlineReviewPayload,
  preseedInlineReadCoverage,
  applyBoundReview,
  INLINE_PLAN_MAX_BYTES,
  INLINE_COMPLETION_MAX_BYTES,
} from "../src/runtime/checkpoints.js";
import { hasModifiedExportedSignature } from "../src/runtime/verification-intel.js";
import { lintPlanPreflight } from "../src/plan/preflight-linter.js";
import {
  clearVerifyCache,
  getVerifyCacheStats,
  isCacheableShellCommand,
  setVerifyCacheEntry,
  getVerifyCacheEntry,
  buildPrecheckCacheKey,
} from "../src/runtime/verify-cache.js";
import { runAutoSyntaxPrechecks, runStagePrechecks } from "../src/runtime/prechecks.js";
import {
  normalizeModelRoute,
  resolveAgentOptions,
  resolveFallbackAgentOptions,
  isProviderModelInfraError,
} from "../src/runtime/model-routing.js";
import { computeBlastRadius } from "../src/runtime/blast-radius.js";
import { atomicWriteJson } from "../src/persist/store.js";
import { computeEfficiencyMetrics } from "../src/runtime/efficiency-profile.js";
import { buildStatePayload } from "../src/rpc/state.js";
import { createMemoryStore } from "../src/tools/handlers.js";
import { signVerificationReceiptDsse } from "../src/review/provenance-dsse.js";
import { exportTaskToSarif } from "../src/review/sarif.js";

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

async function createPluginHarness({ workspaceRoot, stateDir, config = {}, createHook = null }) {
  const tools = new Map();
  const commands = new Map();
  const effects = [];
  const createdReviewers = [];
  const reviewerHandles = new Map();
  const mainAgent = {
    session: { id: "sess-main-v22", header: { cwd: workspaceRoot } },
    options: { model: "deepseek-chat", provider: "deepseek" },
    status: "idle",
    whenIdle: async () => {},
    followup: async () => {},
  };

  const ctx = {
    tools: {
      register(def) {
        tools.set(def.name, def);
        return () => tools.delete(def.name);
      },
    },
    commands: {
      register(defOrName, handler) {
        if (defOrName && typeof defOrName === "object") {
          commands.set(defOrName.name, defOrName);
          return () => commands.delete(defOrName.name);
        }
        commands.set(defOrName, { name: defOrName, handler });
        return () => commands.delete(defOrName);
      },
    },
    agents: {
      get(sid) {
        if (sid === mainAgent.session.id) return { agent: mainAgent };
        const h = reviewerHandles.get(sid);
        return h ? { agent: h.agent } : null;
      },
      async create(opts) {
        if (typeof createHook === "function") {
          const override = await createHook(opts);
          if (override) return override;
        }
        const { sessionId, agentOptions } = opts;
        const idle = Promise.withResolvers();
        const followups = [];
        const steers = [];
        const events = [];
        const localTools = new Map();
        const guards = [];
        const agent = {
          session: {
            id: sessionId,
            header: { cwd: workspaceRoot },
            append: () => {},
            snapshotEvents: () => events,
          },
          options: agentOptions ?? mainAgent.options,
          whenIdle: () => idle.promise,
          followup: async (msg) => { followups.push(msg); },
          steer: async (msg) => { steers.push(msg); },
        };
        if (typeof opts.setup === "function") {
          await opts.setup({
            tools: {
              view: () => ({ restrictableNames: new Set(["mentor_task_status", "mentor_review_apply"]) }),
              restrict: () => {},
              guard: (fn) => { guards.push(fn); },
              register: (def) => { localTools.set(def.name, def); },
            },
          }, agent);
        }
        const handle = {
          sessionId,
          agent,
          agentOptions,
          followups,
          steers,
          events,
          localTools,
          guards,
          resolveIdle: () => idle.resolve(),
          dispose: async () => idle.resolve(),
        };
        reviewerHandles.set(sessionId, handle);
        createdReviewers.push(handle);
        return { agent, dispose: handle.dispose };
      },
    },
    effect(fn) { effects.push(fn); },
  };

  const applied = await apply(ctx, {
    stateDir,
    autoWakeMain: false,
    enableAtifTrace: false,
    ...config,
  });

  async function callTool(name, args = {}, agent = mainAgent) {
    const def = tools.get(name);
    assert.ok(def, `tool not registered: ${name}`);
    const raw = await def.execute(args, { agent });
    return JSON.parse(raw);
  }

  return {
    tools,
    commands,
    mainAgent,
    createdReviewers,
    reviewerHandles,
    callTool,
    async dispose() {
      for (const h of reviewerHandles.values()) h.resolveIdle();
      for (const fn of effects) { try { await fn(); } catch {} }
      if (typeof applied?.dispose === "function") await applied.dispose();
    },
  };
}

test("V22-01 (M1): 1-Turn 内联计划审查（planDigest 漂移拦截 + KV-Cache 前缀字节纯净 + 无需首轮 mentor_task_status）", async () => {
  const ws = await mkTempDir("dsh-v22-01-ws-");
  const stateDir = await mkTempDir("dsh-v22-01-state-");
  const h = await createPluginHarness({ workspaceRoot: ws, stateDir, config: { efficiencyProfile: "balanced" } });
  try {
    await h.callTool("mentor_task_create", { objective: "两阶段任务测试 1-Turn 计划审查", workspaceRoot: ws });
    const planRes = await h.callTool("mentor_plan_submit", {
      criteria: [
        { id: "c1", text: "生成 a.md 文档" },
        { id: "c2", text: "生成 b.md 文档" },
      ],
      stages: [
        { id: "s1", title: "写入 a.md", writePaths: ["a.md"], criterionIds: ["c1"] },
        { id: "s2", title: "写入 b.md", writePaths: ["b.md"], criterionIds: ["c2"] },
      ],
    });
    assert.equal(planRes.ok, true, JSON.stringify(planRes));
    assert.equal(h.createdReviewers.length, 1);

    const rev = h.createdReviewers[0];
    const promptText = rev.followups[0]?.content?.[0]?.text ?? "";
    const nonceIdx = promptText.indexOf("[MENTOR-CFI-NONCE:");
    const inlineIdx = promptText.indexOf("<untrusted-evidence");
    assert.ok(nonceIdx > 0 && inlineIdx > nonceIdx, "计划内联载荷必须严格置于 CFI-NONCE 之后");
    assert.match(promptText, /含完整计划目标\/阶段\/验收项/);

    // 验证静态前缀与非内联 Prompt 100% 字节一致
    const st = await h.callTool("mentor_task_status", {});
    const planJob = st.value.reviewJobs.find((j) => j.kind === "plan");
    assert.equal(planJob.readCoverage?.mode, "inline-embedded");
    assert.equal(planJob.readCoverage?.complete, true);
    assert.equal(planJob.inlineEligible, true);

    const plainPrompt = runtimeReviewPrompt({ id: st.value.taskId, objective: "x", planVersion: 1, stages: [], criteria: [] }, planJob, null, null);
    assert.equal(plainPrompt.slice(0, nonceIdx), promptText.slice(0, nonceIdx), "plan 内联不得破坏 Token-0 KV-Cache 静态前缀");

    // 独立 plan reviewer 无需调用 mentor_task_status，直接 1-Turn 提交 pass！
    const applied = await h.callTool("mentor_review_apply", {
      reviewJobId: planJob.id,
      kind: "plan",
      stageId: "__plan__",
      attempt: 1,
      planVersion: 1,
      verdict: "pass",
      checks: [{ source: "inline:plan", criterion: "两阶段完整覆盖", criterionIds: ["c1", "c2"], observation: "并行结构合理", status: "passed" }],
    }, rev.agent);
    assert.equal(applied.ok, true, JSON.stringify(applied));
    rev.resolveIdle();

    // 纯函数验证：若计划内容在预置后漂移，assertReviewRead 必须 E_REVIEW_UNREAD 拒审
    const memTask = {
      id: "t-drift", enabled: true, phase: "planning", planVersion: 1, mainSessionId: "m1",
      objective: "x", criteria: [{ id: "c1", text: "a" }], stages: [{ id: "s1", title: "s1", criterionIds: ["c1"] }],
      nodeRuns: [], reviews: [], findings: [],
      pendingCheckpoint: { kind: "plan", stageId: "__plan__", attempt: 1, planVersion: 1 },
      reviewJobs: [{ id: "jp1", kind: "plan", stageId: "__plan__", attempt: 1, planVersion: 1, sessionId: "rev-p", status: "running" }],
    };
    const inlinePlan = buildInlineReviewPayload(memTask, memTask.reviewJobs[0]);
    assert.equal(inlinePlan.eligible, true);
    assert.ok(inlinePlan.bytes <= INLINE_PLAN_MAX_BYTES);
    const store = createMemoryStore(memTask);
    assert.equal(preseedInlineReadCoverage(store, "jp1", inlinePlan), true);
    const cur = store.get();
    store.set({ ...cur, criteria: [...cur.criteria, { id: "c2", text: "sneaked" }] });
    assert.throws(
      () => applyBoundReview(store, {
        reviewJobId: "jp1", kind: "plan", stageId: "__plan__", attempt: 1, planVersion: 1, verdict: "pass",
        checks: [{ source: "inline", criterion: "a", criterionIds: ["c1"], observation: "ok", status: "passed" }],
      }, "rev-p"),
      (err) => err.code === "E_REVIEW_UNREAD",
    );
  } finally {
    await h.dispose();
    await safeRm(ws);
    await safeRm(stateDir);
  }
});

test("V22-02 (M1): 1-Turn 内联整体验收（多阶段 balanced 命中内联；strict 与 completion-recheck 严禁内联）", () => {
  const mkCompTask = (overrides = {}) => ({
    id: "t-comp-inline", enabled: true, phase: "reviewing", planVersion: 1, mainSessionId: "m1",
    objective: "两阶段整体验收", rigor: { tier: "standard" },
    criteria: [{ id: "c1", text: "一" }, { id: "c2", text: "二" }],
    stages: [
      { id: "s1", title: "阶段 1", writePaths: ["a.md"], criterionIds: ["c1"] },
      { id: "s2", title: "阶段 2", writePaths: ["b.md"], criterionIds: ["c2"] },
    ],
    nodeRuns: [
      { stageId: "s1", attempt: 1, status: "accepted", reports: [{ id: "r1", stageId: "s1", attempt: 1, planVersion: 1, summary: "ok1", evidence: "done1", bindings: [] }] },
      { stageId: "s2", attempt: 1, status: "accepted", reports: [{ id: "r2", stageId: "s2", attempt: 1, planVersion: 1, summary: "ok2", evidence: "done2", bindings: [] }] },
    ],
    reviews: [], findings: [],
    pendingCheckpoint: { kind: "completion", stageId: "__completion__", attempt: 1, planVersion: 1, evidence: "两阶段均完成" },
    reviewJobs: [{ id: "jc1", kind: "completion", stageId: "__completion__", attempt: 1, planVersion: 1, sessionId: "rev-c", status: "running" }],
    ...overrides,
  });

  const okTask = mkCompTask();
  const okRes = buildInlineReviewPayload(okTask, okTask.reviewJobs[0]);
  assert.equal(okRes.eligible, true);
  assert.ok(okRes.bytes <= INLINE_COMPLETION_MAX_BYTES);
  assert.match(okRes.inlineText, /"stageVerdicts":/);

  // strict 与 completion-recheck 必须拒内联
  const strictTask = mkCompTask({ rigor: { tier: "strict" } });
  assert.equal(buildInlineReviewPayload(strictTask, strictTask.reviewJobs[0]).eligible, false);
  const recheckTask = mkCompTask({ criteria: [{ id: "c1", text: "一" }, { id: "c2", text: "二", verifyAt: "completion-recheck" }] });
  assert.equal(buildInlineReviewPayload(recheckTask, recheckTask.reviewJobs[0]).reason, "completion-recheck-requires-interactive-review");
});

test("V22-03 (M1): hasModifiedExportedSignature 精准区分内部注释/函数体改动 vs 真实导出签名变更", () => {
  // 1) 仅修改函数内部实现与注释 → false（解锁 1-Turn 内联！）
  const bodyOnlyDiff = [
    "--- a/src/math.js",
    "+++ b/src/math.js",
    "@@ -10,5 +10,6 @@ export function add(a, b) {",
    "-  return a + b;",
    "+  // clamp NaN",
    "+  return Number(a) + Number(b);",
    " }",
  ].join("\n");
  assert.equal(hasModifiedExportedSignature(bodyOnlyDiff), false);

  // 2) 直接修改 export function 签名 → true
  const sigChangedDiff = [
    "--- a/src/math.js",
    "+++ b/src/math.js",
    "@@ -1,4 +1,4 @@",
    "-export function add(a, b) {",
    "+export function add(a, b, c = 0) {",
    "   return a + b;",
  ].join("\n");
  assert.equal(hasModifiedExportedSignature(sigChangedDiff), true);

  // 3) 多行导出函数签名参数改动（hunk header 含未闭合 `export function foo(`）→ true
  const multiLineSigDiff = [
    "--- a/src/math.js",
    "+++ b/src/math.js",
    "@@ -1,4 +1,5 @@ export function configure(",
    "   host,",
    "-  port,",
    "+  port = 8080,",
    "+  tls = true,",
    " ) {",
  ].join("\n");
  assert.equal(hasModifiedExportedSignature(multiLineSigDiff), true);

  // 4) 联调 buildInlineReviewPayload：有 behavioralContracts + externalCallers 但 unifiedDiff 仅改内部实现 → 放行 1-Turn！
  const task = {
    id: "t-sig", enabled: true, phase: "reviewing", planVersion: 1, rigor: { tier: "standard" },
    criteria: [{ id: "c1", text: "修注释" }],
    stages: [{ id: "s1", title: "s1", criterionIds: ["c1"], writePaths: ["src/math.js"] }],
    nodeRuns: [{ stageId: "s1", attempt: 1, status: "reported", reports: [{ id: "r1", stageId: "s1", attempt: 1, planVersion: 1, evidence: "ok", bindings: [] }] }],
    lastDiffAudits: { s1: { totalChangedFiles: 1, totalDiffLines: 2, behavioralContracts: [{ file: "src/math.js", signature: "add(a, b)" }], blastRadius: { impactedFiles: ["src/app.js"] } } },
    reviewJobs: [{ id: "j1", kind: "stage", stageId: "s1", attempt: 1, planVersion: 1, status: "running" }],
  };
  assert.equal(buildInlineReviewPayload(task, task.reviewJobs[0], { unifiedDiff: bodyOnlyDiff }).eligible, true, "未改导出签名时应放行 1-Turn");
  assert.equal(buildInlineReviewPayload(task, task.reviewJobs[0], { unifiedDiff: sigChangedDiff }).reason, "exported-signature-has-callers", "真实改动导出签名时必须拦截");
});

test("V22-04 (M1): 确定性计划预检器（<5ms）拦截重复 ID/越界/敏感/protectedPaths，并输出编号遗漏/缺 observe/串行链/冗余依赖提醒", async () => {
  const bad = lintPlanPreflight({
    objective: "① 核对配置 ② 运行测试 ③ 输出报告 ④ 检查日志",
    criteria: [
      { id: "c1", text: "运行测试验证退出码" },
      { id: "c1", text: "   " },
    ],
    stages: [
      { id: "s1", title: "修改敏感文件", writePaths: ["../escape.js", ".env", "protected/core.js"], criterionIds: ["c1", "c1"], dependsOn: [] },
    ],
    repoPolicy: { protectedPaths: ["protected/"] },
  });
  assert.equal(bad.ok, false);
  const codes = new Set(bad.blockingErrors.map((e) => e.code));
  assert.ok(codes.has("DUP_CRITERION_ID"));
  assert.ok(codes.has("EMPTY_CRITERION_TEXT"));
  assert.ok(codes.has("DUP_STAGE_CRITERION"));
  assert.ok(codes.has("WRITE_PATH_ESCAPE"));
  assert.ok(codes.has("WRITE_PATH_SENSITIVE"));
  assert.ok(codes.has("WRITE_PATH_PROTECTED"));

  // 端到端校验：模型侧提交含受保护/敏感写域计划在 store 变更前被直接拦截，不触发任何 LLM 审查
  const ws = await mkTempDir("dsh-v22-04-ws-");
  const stateDir = await mkTempDir("dsh-v22-04-state-");
  const h = await createPluginHarness({ workspaceRoot: ws, stateDir });
  try {
    await h.callTool("mentor_task_create", { objective: "安全预检测试", workspaceRoot: ws });
    const rejected = await h.callTool("mentor_plan_submit", {
      criteria: [{ id: "c1", text: "改 .env" }],
      stages: [{ id: "s1", title: "写入密钥", writePaths: [".env"], criterionIds: ["c1"] }],
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, "E_PLAN_INVALID");
    assert.equal(h.createdReviewers.length, 0, "预检硬拦截绝不能派发无效 LLM 计划审查");
    const st = await h.callTool("mentor_task_status", {});
    assert.equal(st.value.planVersion, 0, "预检拦截前绝不污染 store 状态");
  } finally {
    await h.dispose();
    await safeRm(ws);
    await safeRm(stateDir);
  }

  // 警告维度：编号缺口 + 缺 observe + 冗余依赖 + 3 阶段无理由串行 + 高危假设
  const warned = lintPlanPreflight({
    objective: "① 核对鉴权逻辑 ② 运行 node --test 退出码 ③ 更新并发锁 ④ 写报告",
    criteria: [
      { id: "c1", text: "运行 node --test 确认退出码为 0" },
      { id: "c2", text: "写报告" },
    ],
    stages: [
      { id: "s1", title: "修改 A", writePaths: ["a.js"], criterionIds: ["c1"], dependsOn: [] },
      { id: "s2", title: "修改 B", writePaths: ["b.js"], criterionIds: [], dependsOn: ["s1"] },
      { id: "s3", title: "修改 C", writePaths: ["."], criterionIds: ["c2"], dependsOn: ["s1", "s2"] },
    ],
  });
  assert.equal(warned.ok, true);
  const wCodes = new Set(warned.warnings.map((w) => w.code));
  assert.ok(wCodes.has("OBJECTIVE_NUMBERED_GAP"));
  assert.ok(wCodes.has("MISSING_OBSERVE_FOR_COMMAND"));
  assert.ok(wCodes.has("SERIAL_CHAIN_NO_JUSTIFICATION"));
  assert.ok(wCodes.has("REDUNDANT_TRANSITIVE_DEP"));
  assert.ok(wCodes.has("BROAD_WRITE_PATH"));
  assert.ok(warned.highRiskAssumptions.length >= 2);
});

test("V22-05 (M2): 内容寻址验证缓存（CAS）加速并发异步语法检查 & 仅缓存确定性通过命令且脱敏密钥", async () => {
  clearVerifyCache();
  const ws = await mkTempDir("dsh-v22-05-ws-");
  try {
    const files = [];
    for (let i = 0; i < 4; i += 1) {
      const name = `mod${i}.mjs`;
      await writeFile(path.join(ws, name), `export const v${i} = ${i};\n`, "utf8");
      files.push({ path: name, status: "added" });
    }
    const r1 = await runAutoSyntaxPrechecks({ workspaceRoot: ws, changedFiles: files });
    assert.equal(r1.ok, true);
    assert.equal(r1.total, 4);
    assert.equal(r1.cacheHits, 0);

    // 二次对 byte-identical 文件执行 → 100% 命中 CAS 缓存！
    const r2 = await runAutoSyntaxPrechecks({ workspaceRoot: ws, changedFiles: files });
    assert.equal(r2.ok, true);
    assert.equal(r2.cacheHits, 4, "未改动文件必须 100% 命中 CAS 语法缓存");

    // 修改其中 1 个文件 → 3 个命中缓存、1 个重新校验！
    await writeFile(path.join(ws, "mod0.mjs"), "export const v0 = 99;\n", "utf8");
    const r3 = await runAutoSyntaxPrechecks({ workspaceRoot: ws, changedFiles: files });
    assert.equal(r3.ok, true);
    assert.equal(r3.cacheHits, 3);

    // Shell precheck 缓存：仅缓存通过项、不缓存失败项、不缓存非确定性命令
    assert.equal(isCacheableShellCommand("node --test"), true);
    assert.equal(isCacheableShellCommand("curl https://example.com"), false);
    assert.equal(isCacheableShellCommand("npm test --watch"), false);

    const k = buildPrecheckCacheKey({ workspaceDigest: "tree123", command: "node -e ok", cwd: ws });
    assert.equal(setVerifyCacheEntry(k, { ok: false, exitCode: 1 }, { kind: "precheck" }), false, "失败的 shell precheck 绝不写入缓存");
    assert.equal(setVerifyCacheEntry(k, { ok: true, exitCode: 0, durationMs: 250 }, { kind: "precheck", savedDurationMs: 250 }), true);
    assert.equal(getVerifyCacheEntry(k)?.ok, true);
    assert.ok(getVerifyCacheStats().hits >= 8);

    // 密钥脱敏校验
    const secOut = await runStagePrechecks({
      workspaceRoot: ws,
      prechecks: [{ command: "echo secret" }],
      runner: async () => ({ ok: true, exitCode: 0, stdout: "token=sk-1234567890abcdef1234567890abcdef", stderr: "" }),
    });
    assert.equal(secOut.ok, true);
    assert.ok(!secOut.results[0].stdoutTail.includes("sk-1234567890abcdef1234567890abcdef"), "precheck 输出尾部必须脱敏 API 密钥");
  } finally {
    await safeRm(ws);
  }
});

test("V22-06 (M2): 风险分轨路由（byRiskTier + 安全 reasoningEffort 降档）与模型基建故障单次自动回落", async () => {
  const reasonerMain = { options: { provider: "openai", model: "gpt-5", reasoningEffort: "high" } };
  const nonReasonerMain = { options: { provider: "deepseek", model: "deepseek-chat" } };

  // 安全降档：仅当主会话端点已设 reasoningEffort 时在 show/express/turbo-plan 降一档；ask/strict 升/保高档
  assert.equal(resolveAgentOptions(reasonerMain, null, { kind: "stage", attempt: 1, rigor: "standard", riskTier: "show" }).reasoningEffort, "medium");
  assert.equal(resolveAgentOptions(reasonerMain, null, { kind: "plan", attempt: 1, rigor: "standard", efficiencyProfile: "turbo" }).reasoningEffort, "medium");
  assert.equal(resolveAgentOptions(reasonerMain, null, { kind: "stage", attempt: 1, rigor: "standard", riskTier: "ask" }).reasoningEffort, "high");
  assert.equal("reasoningEffort" in resolveAgentOptions(nonReasonerMain, null, { kind: "stage", riskTier: "show" }), false);

  // byRiskTier 显式模型路由 + fallback 归一化
  const route = normalizeModelRoute({
    model: "deepseek-chat",
    byRiskTier: { show: "fast/mini-judge", ask: "openai/gpt-5" },
    fallback: "main",
  });
  assert.equal(resolveAgentOptions(nonReasonerMain, route, { kind: "stage", riskTier: "show" }).model, "mini-judge");
  assert.equal(resolveAgentOptions(nonReasonerMain, route, { kind: "stage", riskTier: "ask" }).model, "gpt-5");
  assert.equal(resolveFallbackAgentOptions(nonReasonerMain, route, { provider: "fast", model: "mini-judge" }).model, "deepseek-chat");

  // 区分基建错 vs 安全拦截（绝不对 forbidden-tool/budget 触发回落）
  assert.equal(isProviderModelInfraError("404 model_not_found"), true);
  assert.equal(isProviderModelInfraError("429 rate_limit_exceeded"), true);
  assert.equal(isProviderModelInfraError("reviewer-forbidden-tool:write"), false);
  assert.equal(isProviderModelInfraError("reviewer-budget-exceeded:13"), false);

  // 端到端自动回落：自定义 reviewerModel 创会话报 404 → 自动回落主会话模型并记录 fallbackFrom！
  const ws = await mkTempDir("dsh-v22-06-ws-");
  const stateDir = await mkTempDir("dsh-v22-06-state-");
  let createAttempts = 0;
  const h = await createPluginHarness({
    workspaceRoot: ws,
    stateDir,
    config: { reviewerModel: "broken-provider/bad-model" },
    createHook: async (opts) => {
      createAttempts += 1;
      if (opts.agentOptions?.model === "bad-model") {
        throw new Error("404 model_not_found: bad-model");
      }
      return null;
    },
  });
  try {
    await h.callTool("mentor_task_create", { objective: "自动回落测试", workspaceRoot: ws });
    const planRes = await h.callTool("mentor_plan_submit", {
      criteria: [{ id: "c1", text: "完成任务" }],
      stages: [{ id: "s1", title: "阶段 1", writePaths: ["a.md"], criterionIds: ["c1"] }],
    });
    assert.equal(planRes.ok, true, JSON.stringify(planRes));
    assert.equal(createAttempts, 2, "自定义模型 404 后应自动尝试 1 次回落");
    assert.equal(h.createdReviewers.length, 1);
    assert.equal(h.createdReviewers[0].agentOptions.model, "deepseek-chat", "应自动回落到主会话模型");
    const st = await h.callTool("mentor_task_status", {});
    assert.equal(st.value.reviewJobs[0].modelRoute?.fallbackFrom?.model, "bad-model");
  } finally {
    await h.dispose();
    await safeRm(ws);
    await safeRm(stateDir);
  }
});

test("V22-07 (M2): Termination-Lag 纠偏（审查员干净结束忘调 apply → 单次 followup 挽救成功）与 75% 软预算警告", async () => {
  const ws = await mkTempDir("dsh-v22-07-ws-");
  const stateDir = await mkTempDir("dsh-v22-07-state-");
  let firstIdle = null;
  let secondIdle = null;
  let callToolRef = null;
  let nudgeSeen = 0;

  const h = await createPluginHarness({
    workspaceRoot: ws,
    stateDir,
    createHook: async (opts) => {
      firstIdle = Promise.withResolvers();
      secondIdle = Promise.withResolvers();
      let idleCount = 0;
      const agent = {
        session: {
          id: opts.sessionId,
          header: { cwd: ws },
          append: () => {},
          snapshotEvents: () => [{ type: "turn/end", data: { reason: { kind: "completed" } } }],
        },
        options: opts.agentOptions,
        whenIdle: () => {
          idleCount += 1;
          return idleCount === 1 ? firstIdle.promise : secondIdle.promise;
        },
        followup: async (msg) => {
          if (msg?.source?.kind === "dsh-mentor-review-nudge") {
            nudgeSeen += 1;
            const st = await callToolRef("mentor_task_status", {});
            const j = st.value.reviewJobs[0];
            await callToolRef("mentor_review_apply", {
              reviewJobId: j.id, kind: "plan", stageId: "__plan__", attempt: 1, planVersion: 1, verdict: "pass",
              checks: [{ source: "inline:plan", criterion: "ok", criterionIds: ["c1"], observation: "nudged pass", status: "passed" }],
            }, agent);
            secondIdle.resolve();
          }
        },
        steer: async () => {},
      };
      return { agent, dispose: async () => { firstIdle.resolve(); secondIdle.resolve(); } };
    },
  });
  callToolRef = h.callTool;
  try {
    await h.callTool("mentor_task_create", { objective: "测试审查员忘交裁决自动纠偏", workspaceRoot: ws });
    await h.callTool("mentor_plan_submit", {
      criteria: [{ id: "c1", text: "完成任务" }],
      stages: [{ id: "s1", title: "阶段 1", writePaths: ["a.md"], criterionIds: ["c1"] }],
    });
    // 模拟审查员第一轮只输出了总结文本就空闲（没调 mentor_review_apply）
    firstIdle.resolve();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(nudgeSeen, 1, "应发送恰好 1 次紧凑纠偏 followup");
    const st = await h.callTool("mentor_task_status", {});
    assert.equal(st.value.reviewJobs[0].status, "completed", "经单次 followup 挽救后应成功完成，不再误判 failed");
    assert.equal(st.value.phase, "active");
  } finally {
    await h.dispose();
    await safeRm(ws);
    await safeRm(stateDir);
  }
});

test("V22-08 (M2): atomicWriteJson 并发安全 + 非 Git 目录 blast-radius 传 workspaceStateKey 命中缓存", async () => {
  const dir = await mkTempDir("dsh-v22-08-");
  try {
    const target = path.join(dir, "state.json");
    // 并发 12 次写入同一目标，UUID 临时文件名 + 重试机制确保零崩溃、文件为合法 JSON
    await Promise.all(Array.from({ length: 12 }, (_, i) => atomicWriteJson(target, { seq: i })));
    const parsed = JSON.parse(await readFile(target, "utf8"));
    assert.equal(typeof parsed.seq, "number");

    // 非 Git 目录传 workspaceStateKey 启用图谱缓存
    await writeFile(path.join(dir, "a.js"), "export const x = 1;\n", "utf8");
    await writeFile(path.join(dir, "b.js"), "import { x } from './a.js'; console.log(x);\n", "utf8");
    const g1 = computeBlastRadius({ workspaceRoot: dir, changedFiles: ["a.js"], workspaceStateKey: "m_snap_1" });
    const g2 = computeBlastRadius({ workspaceRoot: dir, changedFiles: ["a.js"], workspaceStateKey: "m_snap_1" });
    assert.equal(g1.ok, true);
    assert.equal(g1.fromCache, false);
    assert.equal(g2.fromCache, true, "非 Git 目录传 workspaceStateKey 后第二次查询必须命中缓存");
    assert.deepEqual(g2.impactedFiles, ["b.js"]);
  } finally {
    await safeRm(dir);
  }
});

test("V22-09 (M3): planning 档位切换器可见性、瓶颈 X-Ray 遥测、/mentor model|dsse verify|sarif import 与卫生红线", async () => {
  const ws = await mkTempDir("dsh-v22-09-ws-");
  const stateDir = await mkTempDir("dsh-v22-09-state-");
  const h = await createPluginHarness({ workspaceRoot: ws, stateDir });
  try {
    // 1) mentor_task_create 立刻初始化 efficiencyProfile，使 planning 期即可看到 v21 档位切换器
    await h.callTool("mentor_task_create", { objective: "验证 planning 档位与瓶颈 X-Ray", workspaceRoot: ws });
    const st = await h.callTool("mentor_task_status", {});
    assert.equal(st.value.v21?.efficiencyProfile, "balanced", "刚创建任务就必须有 v21.efficiencyProfile");

    // 2) computeEfficiencyMetrics 瓶颈 X-Ray 指标完整
    const metrics = computeEfficiencyMetrics({
      planVersion: 1,
      createdAt: 1000,
      completedAt: 101_000,
      completionMode: "verified-certificate-reuse",
      expressPlanReviewSkipped: true,
      nodeRuns: [{ stageId: "s1", status: "accepted", lastPrecheck: { cacheHits: 3, cacheSavedMs: 420 } }],
      reviewJobs: [
        { id: "j1", kind: "stage", stageId: "s1", planVersion: 1, status: "completed", startedAt: 10_000, completedAt: 55_000, durationMs: 45_000, toolCallsUsed: 1, readCoverage: { mode: "inline-embedded" } },
      ],
    });
    assert.equal(metrics.reviewsTotal, 1);
    assert.equal(metrics.trueOneTurnHits, 1);
    assert.equal(metrics.reviewTimeMs.stageMs, 45_000);
    assert.equal(metrics.reviewTimePct, 45);
    assert.equal(metrics.slowestReview.stageId, "s1");
    assert.equal(metrics.precheckCacheHits, 3);
    assert.match(metrics.summaryText, /审阅占 45%/);
    assert.match(metrics.summaryText, /CAS 缓存 3/);

    // 3) /mentor model、/mentor dsse verify、/mentor sarif import 命令闭环
    const cmd = h.commands.get("mentor");
    const modelCmd = await cmd.handler({ agent: h.mainAgent, rawInput: "model" });
    assert.equal(modelCmd.kind, "success");
    assert.match(modelCmd.text, /CAS 验证缓存/);

    const signed = await signVerificationReceiptDsse({ task: { id: "t1", objective: "x", stages: [], nodeRuns: [], reviews: [] }, stateDir, pluginVersion: "2.2.0" });
    const dsseFile = path.join(ws, "receipt.dsse.json");
    await writeFile(dsseFile, JSON.stringify(signed), "utf8");
    const verifyCmd = await cmd.handler({ agent: h.mainAgent, rawInput: `dsse verify ${dsseFile}` });
    assert.equal(verifyCmd.kind, "success", verifyCmd.text);
    assert.match(verifyCmd.text, /验签通过/);

    const sarifObj = exportTaskToSarif({ id: "t1", findings: [{ id: "f1", stageId: "s1", severity: "blocking", status: "open", text: "demo issue" }] }, { pluginVersion: "2.2.0" });
    const sarifFile = path.join(ws, "out.sarif");
    await writeFile(sarifFile, JSON.stringify(sarifObj), "utf8");
    const sarifCmd = await cmd.handler({ agent: h.mainAgent, rawInput: `sarif import ${sarifFile}` });
    assert.equal(sarifCmd.kind, "success", sarifCmd.text);
    assert.match(sarifCmd.text, /已解析外部 SARIF/);

    // 4) UI 锚点 + 卫生红线
    const clientSrc = await readFile(path.resolve(import.meta.dirname, "../lib/client.js"), "utf8");
    assert.match(
      clientSrc,
      /\(v21Chips\.length \|\| canSwitchProfile\)|!\['archived','completed'\]\.includes\(task\.phase\)[\s\S]{0,160}mt-v21-profile-switch/,
      "planning 期档位切换器必须独立可见",
    );
    assert.match(clientSrc, /CAS 缓存 /);
    assert.match(clientSrc, /审阅占 /);
    assert.equal(existsSync(path.resolve(import.meta.dirname, "../lib/index.js.bak-20261122-before-verify-schema")), false, "遗留 .bak 必须清理");
    assert.equal(TOOL_NAMES.length, 27, "死守 27 个全局 MCP 工具红线");
    assert.equal(buildStatePayload(null).task, null);
  } finally {
    await h.dispose();
    await safeRm(ws);
    await safeRm(stateDir);
  }
});

test("V22-10 (Red-Team Hardening): 锁定 4 项 P0 与 8 项 P1 红队审计修复（路径规范化/DSSE 零盲信/strict 计划禁内联/CAS 防投毒/string[] 语法检）", async () => {
  const ws = await mkTempDir("dsh-v22-10-ws-");
  const stateDir = await mkTempDir("dsh-v22-10-state-");
  const outsideDir = await mkTempDir("dsh-v22-10-out-");
  const h = await createPluginHarness({ workspaceRoot: ws, stateDir });
  try {
    // [P0-1 + P1-2] 绝对路径/非规范相对路径/Windows 盘符相对路径/前导空白绕过全部拦截；.env.example 合法放行
    const absProtected = path.join(ws, "src", "auth", "login.js");
    const lintBypass = lintPlanPreflight({
      objective: "安全路径测试",
      criteria: [{ id: "c1", text: "ok" }],
      stages: [{
        id: "s1",
        title: "bypass probe",
        writePaths: [absProtected, "././src/auth/a.js", "src//auth/b.js", "C:..\\outside.js", " /etc/passwd"],
        criterionIds: ["c1"],
      }],
      workspaceRoot: ws,
      repoPolicy: { protectedPaths: ["src/auth"] },
    });
    assert.equal(lintBypass.ok, false);
    assert.equal(lintBypass.blockingErrors.filter((e) => e.code === "WRITE_PATH_PROTECTED").length, 3, "绝对与非规范路径均必须命中 WRITE_PATH_PROTECTED");
    assert.ok(lintBypass.blockingErrors.some((e) => e.code === "WRITE_PATH_ESCAPE" && e.path.includes("C:")));
    assert.ok(lintBypass.blockingErrors.some((e) => e.code === "WRITE_PATH_OUTSIDE_WORKSPACE"));

    const envExampleLint = lintPlanPreflight({
      objective: "更新示例配置",
      criteria: [{ id: "c1", text: "更新 .env.example" }],
      stages: [{ id: "s1", title: "更新模板", writePaths: [".env.example"], criterionIds: ["c1"] }],
      workspaceRoot: ws,
    });
    assert.equal(envExampleLint.ok, true, ".env.example 模板文件绝不能被误杀");

    // [P0-2] DSSE 严禁盲信文件自带公钥（攻击者自签伪造必须被本机可信公钥拒签）+ 跨目录路径拦截
    await h.callTool("mentor_task_create", { objective: "DSSE 红队校验", workspaceRoot: ws });
    await signVerificationReceiptDsse({ task: { id: "t-legit", objective: "x", stages: [], nodeRuns: [], reviews: [] }, stateDir, pluginVersion: "2.2.0" });
    const attackerState = await mkTempDir("dsh-v22-10-atk-");
    try {
      const forged = await signVerificationReceiptDsse({ task: { id: "t-forged", objective: "evil", stages: [], nodeRuns: [], reviews: [] }, stateDir: attackerState, pluginVersion: "2.2.0" });
      const forgedFile = path.join(ws, "forged dsse.json");
      await writeFile(forgedFile, JSON.stringify(forged), "utf8");
      const cmd = h.commands.get("mentor");
      const resForged = await cmd.handler({ agent: h.mainAgent, rawInput: `dsse verify ${forgedFile}` });
      assert.equal(resForged.kind, "error", "攻击者自签伪造公钥信封必须被本机可信公钥拒绝");

      // 跨目录文件拦截
      const outsideFile = path.join(outsideDir, "leak.json");
      await writeFile(outsideFile, JSON.stringify(forged), "utf8");
      const resOutside = await cmd.handler({ agent: h.mainAgent, rawInput: `dsse verify ${outsideFile}` });
      assert.equal(resOutside.kind, "error");
      assert.match(resOutside.text, /安全拦截/);
    } finally {
      await safeRm(attackerState);
    }

    // [P0-3] strict / minRigor:strict 严禁 plan 1-Turn 内联 + completion 篡改触发 E_REVIEW_UNREAD + 600 字符裁剪生效
    const strictPlanTask = {
      id: "t-sp", enabled: true, phase: "planning", planVersion: 1, rigor: { tier: "strict" },
      criteria: [{ id: "c1", text: "a" }], stages: [{ id: "s1", title: "s1", criterionIds: ["c1"] }],
      reviewJobs: [{ id: "jp-s", kind: "plan", stageId: "__plan__", attempt: 1, planVersion: 1, status: "running" }],
    };
    assert.equal(buildInlineReviewPayload(strictPlanTask, strictPlanTask.reviewJobs[0]).eligible, false, "strict 模式绝不允许 plan 1-Turn 内联");

    const compTask = {
      id: "t-ct", enabled: true, phase: "reviewing", planVersion: 1, mainSessionId: "m1", rigor: { tier: "standard" },
      criteria: [{ id: "c1", text: "a" }],
      stages: [{ id: "s1", title: "s1", criterionIds: ["c1"], writePaths: ["a.js"] }],
      nodeRuns: [{ stageId: "s1", attempt: 1, status: "accepted", reports: [{ id: "r1", stageId: "s1", attempt: 1, planVersion: 1, summary: "X".repeat(1200), evidence: "ok", bindings: [] }] }],
      reviews: [], findings: [],
      pendingCheckpoint: { kind: "completion", stageId: "__completion__", attempt: 1, planVersion: 1, evidence: "orig-evidence" },
      reviewJobs: [{ id: "jc-t", kind: "completion", stageId: "__completion__", attempt: 1, planVersion: 1, sessionId: "rev-ct", status: "running" }],
    };
    const compInline = buildInlineReviewPayload(compTask, compTask.reviewJobs[0]);
    assert.equal(compInline.eligible, true);
    assert.ok(!compInline.inlineText.includes("X".repeat(900)), "600 字符叙事裁剪必须真实生效");
    const cStore = createMemoryStore(compTask);
    assert.equal(preseedInlineReadCoverage(cStore, "jc-t", compInline), true);
    const mutated = cStore.get();
    cStore.set({ ...mutated, pendingCheckpoint: { ...mutated.pendingCheckpoint, evidence: "tampered-evidence" } });
    assert.throws(
      () => applyBoundReview(cStore, {
        reviewJobId: "jc-t", kind: "completion", stageId: "__completion__", attempt: 1, planVersion: 1, verdict: "pass",
        checks: [{ source: "inline", criterion: "a", criterionIds: ["c1"], observation: "ok", status: "passed" }],
      }, "rev-ct"),
      (err) => err.code === "E_REVIEW_UNREAD",
      "completion 证据在预置后遭篡改必须 E_REVIEW_UNREAD 拒审",
    );

    // [P0-4 + P1-8] auto-syntax 失败绝不缓存 + 兼容 string[]（修复 worktree 语法检查静默跳过）
    clearVerifyCache();
    assert.equal(setVerifyCacheEntry("k-bad-syn", { ok: false, exitCode: 1 }, { kind: "auto-syntax" }), false, "auto-syntax 失败结果绝不写入缓存");
    await writeFile(path.join(ws, "broken.mjs"), "export function bad( { return 1; }\n", "utf8");
    const strListRes = await runAutoSyntaxPrechecks({ workspaceRoot: ws, changedFiles: ["broken.mjs"] });
    assert.equal(strListRes.total, 1, "string[] 形式必须被正常扫描，不再静默跳过");
    assert.equal(strListRes.ok, false);

    // [P1-3] 非 Git 多行签名、rest 参数、export default 与 exports["foo"] 均被精准捕获
    const nonGitMultiDiff = [
      "--- a/src/api.js",
      "+++ b/src/api.js",
      "@@ -1,5 +1,6 @@",
      " export function fetchUser(",
      "   id,",
      "-  ...opts",
      "+  { retries = 3 } = {}",
      " ) {",
    ].join("\n");
    assert.equal(hasModifiedExportedSignature(nonGitMultiDiff), true);
    assert.equal(hasModifiedExportedSignature("@@ -1,1 +1,1 @@\n-export default oldVal;\n+export default newVal;"), true);
    assert.equal(hasModifiedExportedSignature('@@ -1,1 +1,1 @@\n-exports["foo"] = 1;\n+exports["foo"] = 2;'), true);

    // [P1-6] 排除 reviewer-tool-budget-exceeded 与 cancelled，且支持同模型 effort 降档回落
    assert.equal(isProviderModelInfraError("reviewer-tool-budget-exceeded:14/13"), false);
    assert.equal(isProviderModelInfraError("cancelled"), false);
    const effortFb = resolveFallbackAgentOptions(
      { options: { provider: "openai", model: "gpt-5", reasoningEffort: "low" } },
      { fallback: { provider: "openai", model: "gpt-5", reasoningEffort: "low" } },
      { provider: "openai", model: "gpt-5", reasoningEffort: "high" },
    );
    assert.equal(effortFb?.reasoningEffort, "low");
  } finally {
    await h.dispose();
    await safeRm(ws);
    await safeRm(stateDir);
    await safeRm(outsideDir);
  }
});
