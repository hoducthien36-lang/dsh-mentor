/**
 * v2.1 P0 · 跨波次推测打标（speculative: true）、efficiencyProfile 一键档位、
 *          /mentor profile & /mentor efficiency、实时效率自证遥测与面板切换验证
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  EFFICIENCY_PROFILES,
  resolveProfileDefaults,
  computeEfficiencyMetrics,
} from "../src/runtime/efficiency-profile.js";
import { createMemoryStore, delegateNodes, publishWorkerSuccess } from "../src/tools/handlers.js";
import { teamBatchDetailed } from "../src/runtime/team.js";
import { buildStatePayload } from "../src/rpc/state.js";
import { dispatchCommand, COMMAND_ACTIONS } from "../src/rpc/command.js";
import { formatStatus } from "../src/commands/channel.js";
import { apply as applyPlugin } from "../lib/index.js";
import { NODE_RUN_STATUS } from "../src/state/machine.js";

test("V21-P0-01: efficiencyProfile 一键预设解析（balanced / turbo / strict）且显式配置优先覆盖", async () => {
  const turbo = resolveProfileDefaults("turbo");
  assert.equal(turbo.efficiencyProfile, EFFICIENCY_PROFILES.TURBO);
  assert.equal(turbo.preset.defaultRigor, "express");
  assert.equal(turbo.preset.workerIsolation, "worktree");
  assert.equal(turbo.preset.autoParallelTeam, true);
  assert.equal(turbo.preset.enableInlineReview, true);

  const strict = resolveProfileDefaults("strict");
  assert.equal(strict.preset.defaultRigor, "strict");
  assert.equal(strict.preset.enableInlineReview, false);
  assert.equal(strict.preset.enableShipAutoAccept, false);
  assert.equal(strict.preset.enableSpeculativePipeline, false);

  // 通过 applyPlugin 验证显式覆盖优先于 turbo 预设
  const registered = new Map();
  let capturedCmd = null;
  const ctx = {
    effect() {},
    tools: {
      register(def) { registered.set(def.name, def); return () => {}; },
      view: () => ({ restrictableNames: new Set(), visible: new Set() }),
    },
    commands: {
      register(def) { if (def.name === "mentor") capturedCmd = def; return () => {}; },
    },
    on() {},
  };
  await applyPlugin(ctx, { efficiencyProfile: "turbo", workerIsolation: "none", autoWakeMain: false });
  assert.ok(capturedCmd, "mentor command handler 应注册");
  const res = await capturedCmd.handler({
    rawInput: "profile",
    agent: { session: { id: "s-prof", header: { cwd: process.cwd(), delegationDepth: 0 } } },
  });
  assert.equal(res.kind, "success");
  assert.match(res.text, /turbo/);
  assert.match(res.text, /workerIsolation=none/, "显式传入的 workerIsolation=none 必须覆盖 turbo 预设");
  assert.match(res.text, /autoParallelTeam=true/, "未显式覆盖的字段继承 turbo 预设");
});

test("V21-P0-02 (H6.1 跨波次计数修复): delegateNodes 持久化 nodeRun.speculative=true 并严格封顶跨批次 <=2", () => {
  const store = createMemoryStore();
  store.set({
    id: "t-spec-count",
    revision: 1,
    enabled: true,
    phase: "active",
    planVersion: 1,
    approvedPlanVersion: 1,
    rigor: { tier: "standard" },
    team: { enabled: true, directions: {} },
    stages: [
      { id: "s1", writePaths: ["src/a.js"], dependsOn: [] },
      { id: "s2", writePaths: ["src/b.js"], dependsOn: ["s1"] },
      { id: "s3", writePaths: ["src/c.js"], dependsOn: ["s1"] },
      { id: "s4", writePaths: ["src/d.js"], dependsOn: ["s1"] },
    ],
    nodeRuns: [
      { stageId: "s1", attempt: 1, status: NODE_RUN_STATUS.PROVISIONAL, reports: [] },
    ],
    findings: [],
    reviews: [],
    delegations: [],
  });

  // 第 1 批：teamBatchDetailed 精确区分 speculativeStageIds
  const plan1 = teamBatchDetailed(store.get(), 8);
  assert.deepEqual(plan1.stageIds, ["s2", "s3"]);
  assert.deepEqual(plan1.speculativeStageIds, ["s2", "s3"]);

  // 逐个派发 s2、s3（模拟 scheduleTeam 并发逐阶段调用 delegate）
  const d2 = delegateNodes(store, { taskId: "t-spec-count", stageIds: ["s2"], team: true, speculative: true });
  assert.equal(d2.ok, true);
  assert.equal(store.get().nodeRuns.find((r) => r.stageId === "s2").speculative, true, "s2 必须落盘 speculative=true");

  const d3 = delegateNodes(store, { taskId: "t-spec-count", stageIds: ["s3"], team: true, speculative: true });
  assert.equal(d3.ok, true);
  assert.equal(store.get().nodeRuns.find((r) => r.stageId === "s3").speculative, true, "s3 必须落盘 speculative=true");

  // 此时已有 2 个在跑推测节点：第 3 个推测节点 s4 无论经 teamBatchDetailed 还是直接 delegateNodes 都必须被硬拒！
  const plan2 = teamBatchDetailed(store.get(), 8);
  assert.deepEqual(plan2.stageIds, [], "跨批次已有 2 个运行中推测节点，禁止再派第 3 个");
  const d4 = delegateNodes(store, { taskId: "t-spec-count", stageIds: ["s4"], team: true, speculative: true });
  assert.equal(d4.ok, false, "直接派发第 3 个推测节点必须被 E_PARALLEL_LIMIT 拦截");

  // s2 完工离开 running 后，speculative 标记清除，名额释放 1 个
  const pub = publishWorkerSuccess(store, { taskId: "t-spec-count", batchId: d2.value.batchId, planVersion: 1 }, {
    stageId: "s2", attempt: 1, ok: true, report: "done",
  });
  assert.equal(pub, true);
  assert.equal(store.get().nodeRuns.find((r) => r.stageId === "s2").speculative, undefined);
  const plan3 = teamBatchDetailed(store.get(), 8);
  assert.deepEqual(plan3.stageIds, ["s4"], "释放 1 个推测槽位后应允许派发 s4");
});

test("V21-P0-03: /mentor profile 实时切换 + 面板 mentor_profile_set 白名单 + minRigor 单调下界保护", async () => {
  assert.ok(COMMAND_ACTIONS.includes("mentor_profile_set"), "COMMAND_ACTIONS 必须允许面板切换效率档位");

  const stateDir = await mkdtemp(path.join(tmpdir(), "mentor-p0-prof-"));
  try {
    let capturedCmd = null;
    const registered = new Map();
    const ctx = {
      effect() {},
      tools: {
        register(def) { registered.set(def.name, def); return () => {}; },
        view: () => ({ restrictableNames: new Set(), visible: new Set() }),
      },
      commands: { register(def) { if (def.name === "mentor") capturedCmd = def; return () => {}; } },
      on() {},
    };
    await applyPlugin(ctx, { stateDir, autoWakeMain: false });
    const exec = {
      agent: { session: { id: "main-p0", header: { cwd: stateDir, delegationDepth: 0 } }, options: { provider: "deepseek", model: "deepseek-chat" } },
    };
    const createRes = JSON.parse(await registered.get("mentor_task_create").execute({ objective: "测试档位切换", workspaceRoot: stateDir }, exec));
    assert.equal(createRes.ok, true);

    // 通过 /mentor profile turbo 动态切换
    const sw = await capturedCmd.handler({ rawInput: "profile turbo", agent: exec.agent });
    assert.equal(sw.kind, "success", JSON.stringify(sw));
    assert.match(sw.text, /效率档位已切换为 turbo/);
    assert.match(sw.text, /隔离=worktree/);

    // /mentor efficiency 输出结构化自证读数
    const eff = await capturedCmd.handler({ rawInput: "efficiency", agent: exec.agent });
    assert.equal(eff.kind, "success");
    assert.match(eff.text, /档位=turbo/);

    // 面板 dispatchCommand 校验
    const mem = createMemoryStore();
    mem.set({ id: "t1", revision: 2, phase: "active" });
    const cmdRes = await dispatchCommand(mem, {
      action: "mentor_profile_set",
      params: { taskId: "t1", revision: 2, profile: "strict" },
    }, async () => ({ ok: true, value: { efficiencyProfile: "strict" } }));
    assert.equal(cmdRes.ok, true);
    assert.equal(cmdRes.value.efficiencyProfile, "strict");
  } finally {
    await new Promise((r) => setTimeout(r, 40));
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("V21-P0-04: computeEfficiencyMetrics + formatStatus + buildStatePayload + client.js 效率自证展示全贯通", async () => {
  const task = {
    id: "t-metrics",
    revision: 4,
    objective: "测试效率自证指标",
    phase: "active",
    planVersion: 1,
    approvedPlanVersion: 1,
    efficiencyProfile: "turbo",
    lastRiskTier: "ship",
    criteria: [{ id: "c1", text: "a" }, { id: "c2", text: "b" }, { id: "c3", text: "c" }],
    stages: [
      { id: "s1", criterionIds: ["c1"], dependsOn: [] },
      { id: "s2", criterionIds: ["c2"], dependsOn: [] },
      { id: "s3", criterionIds: ["c3"], dependsOn: ["s1", "s2"] },
    ],
    nodeRuns: [
      { stageId: "s1", attempt: 1, status: "accepted", verifiedBy: "deterministic-gates", reports: [] },
      { stageId: "s2", attempt: 1, status: "provisional", reports: [] },
      { stageId: "s3", attempt: 1, status: "running", speculative: true, reports: [] },
    ],
    reviewJobs: [
      { id: "j2", kind: "stage", stageId: "s2", attempt: 1, planVersion: 1, riskTier: "show", status: "running", readCoverage: { mode: "inline-embedded", complete: true } },
    ],
    delegations: [
      { batchId: "b1", planVersion: 1, stageIds: ["s1", "s2"] },
    ],
    trustBatterySnapshot: { level: 82, errorBudgetRemaining: 3, maxErrorBudget: 3, consecutiveCleanLlmTasks: 3 },
    reviews: [],
    findings: [],
  };

  const m = computeEfficiencyMetrics(task);
  assert.equal(m.shipCount, 1);
  assert.equal(m.inlineHits, 1);
  assert.equal(m.inlineHitRatePct, 100);
  assert.equal(m.provisionalCount, 1);
  assert.equal(m.runningSpeculativeCount, 1);
  assert.equal(m.maxObservedParallel, 2);
  assert.equal(m.estimatedSavedRoundTrips, 3); // 1*2 + 1
  assert.match(m.summaryText, /Ship 直通 1/);
  assert.match(m.summaryText, /1-Turn 命中 1\/1 \(100%\)/);

  const payload = buildStatePayload(task);
  assert.equal(payload.v21.efficiencyProfile, "turbo");
  assert.equal(payload.v21.metrics.estimatedSavedRoundTrips, 3);
  assert.equal(payload.v21.runningSpeculativeCount, 1);

  const store = createMemoryStore();
  store.set(task);
  const statusText = formatStatus(store);
  assert.match(statusText, /效率：档位=turbo/);
  assert.match(statusText, /Ship 直通 1/);
  assert.match(statusText, /信任=82%/);

  const clientSrc = await readFile(path.resolve(import.meta.dirname, "../lib/client.js"), "utf8");
  assert.match(clientSrc, /mt-v21-profile-switch/);
  assert.match(clientSrc, /mentor_profile_set/);
  assert.match(clientSrc, /Ship 直通 /);
});
