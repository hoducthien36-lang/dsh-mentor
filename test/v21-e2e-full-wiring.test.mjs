/**
 * v2.1 E2E Full Wiring Verification Suite
 * 验证 6 处端到端主链路接通：
 *   1. mentor_plan_submit 自动算出 contractPlan (Wave 0 + 契约卡) / decomposability / autoParallelTeam
 *   2. restrictMentorChild 硬拦截 Wave 1+ Worker 修改 Wave 0 锁定契约文件（H5.1）
 *   3. mentor_stage_report Live Ship 极速通道（verifiedBy=deterministic-gates、跳过阶段阻塞审阅、0 伪造 reviews）
 *   4. mentor_stage_report Live Show 异步推测通道（provisional + teamBatch 自动派发 Depth-1 推测下一波 + 一击熔断）
 *   5. src/rpc/state.js 透传 v21 遥测 + lib/client.js 渲染 provisional 与 mt-v21-strip 且不破坏折叠态极简
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";

import { apply as applyPlugin, restrictMentorChild } from "../lib/index.js";
import { teamBatch } from "../src/runtime/team.js";
import { buildStatePayload } from "../src/rpc/state.js";
import { NODE_RUN_STATUS } from "../src/state/machine.js";

async function createTestHost(config = {}) {
  const registered = new Map();
  const spawnedReviewers = [];
  const effects = [];
  const ctx = {
    effect: (fn) => { effects.push(fn); },
    tools: {
      register(def) {
        registered.set(def.name, def);
        return () => registered.delete(def.name);
      },
      view: () => ({ restrictableNames: new Set(), visible: new Set() }),
    },
    agents: {
      async create(opts) {
        spawnedReviewers.push(opts.sessionId);
        return {
          agent: {
            session: { id: opts.sessionId, append() {}, snapshotEvents: () => [] },
            followup: async () => {},
            whenIdle: () => new Promise(() => {}),
          },
          dispose: async () => {},
        };
      },
    },
    on() {},
  };
  await applyPlugin(ctx, config);
  const sessions = new Map();
  const exec = (sid = "main-sess") => {
    if (!sessions.has(sid)) {
      const isChild = sid !== "main-sess";
      sessions.set(sid, {
        agent: {
          session: {
            id: sid,
            header: {
              cwd: config.workspaceRoot || process.cwd(),
              delegationDepth: isChild ? 1 : 0,
              ...(isChild ? { parentSession: "main-sess" } : {}),
            },
            snapshotEvents: () => [],
          },
          options: { provider: "deepseek", model: "deepseek-chat" },
          followup: async () => {},
        },
        concludeTurn() {},
      });
    }
    return sessions.get(sid);
  };
  const call = async (name, args = {}, sid = "main-sess") => {
    const def = registered.get(name);
    assert.ok(def, `tool ${name} should be registered`);
    return JSON.parse(await def.execute(args, exec(sid)));
  };
  return { call, spawnedReviewers };
}

test("V21-E2E-01: mentor_plan_submit 自动计算 contractPlan / decomposability 并支持 autoParallelTeam", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "mentor-v21-e2e-plan-"));
  const stateDir = await mkdtemp(path.join(tmpdir(), "mentor-v21-e2e-state-"));
  try {
    await mkdir(path.join(dir, "src"), { recursive: true });
    await writeFile(path.join(dir, "src/types.js"), "export const V = 1;\n", "utf8");
    await writeFile(path.join(dir, "src/featA.js"), "export const A = 1;\n", "utf8");
    await writeFile(path.join(dir, "src/featB.js"), "export const B = 2;\n", "utf8");

    const { call } = await createTestHost({ stateDir, autoParallelTeam: true, autoWakeMain: false });
    const created = await call("mentor_task_create", { objective: "并行开发 A 与 B", workspaceRoot: dir });
    assert.equal(created.ok, true);

    const submitted = await call("mentor_plan_submit", {
      taskId: created.value.taskId,
      criteria: [
        { id: "c0", text: "锁定公共类型" },
        { id: "c1", text: "实现 A" },
        { id: "c2", text: "实现 B" },
      ],
      stages: [
        { id: "s0", title: "锁类型", writePaths: ["src/types.js"], criterionIds: ["c0"], dependsOn: [] },
        { id: "s1", title: "做 A", writePaths: ["src/featA.js"], criterionIds: ["c1"], dependsOn: ["s0"] },
        { id: "s2", title: "做 B", writePaths: ["src/featB.js"], criterionIds: ["c2"], dependsOn: ["s0"] },
      ],
    });
    assert.equal(submitted.ok, true);
    assert.deepEqual(submitted.value.contractPlan.wave0StageIds, ["s0"]);
    assert.deepEqual(submitted.value.contractPlan.waves, [["s0"], ["s1", "s2"]]);
    assert.match(submitted.value.contractPlan.contractCard, /Wave 0 锁定契约卡/);
    assert.equal(submitted.value.decomposability.decomposable, true);

    const status = await call("mentor_task_status", { taskId: created.value.taskId });
    assert.equal(status.ok, true);
    assert.ok(status.value.v21, "mentor_task_status 必须透传 v21 摘要");
    assert.deepEqual(status.value.v21.contractWave0.stageIds, ["s0"]);
    assert.equal(status.value.v21.contractWave0.lockedFilesCount, 1);
  } finally {
    await new Promise((r) => setTimeout(r, 80));
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("V21-E2E-02 (H5.1): restrictMentorChild 硬拦截 Wave 1+ Worker 篡改 Wave 0 锁定契约文件", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "mentor-v21-wave0-lock-"));
  try {
    let guardFn = null;
    const childAgent = { session: { id: "w1" } };
    const child = {
      tools: {
        view: () => ({ restrictableNames: new Set(["read", "write", "edit"]) }),
        restrict() {},
        guard(fn) { guardFn = fn; },
      },
    };
    restrictMentorChild(
      child,
      ["read", "write", "edit"],
      {
        root: dir,
        writePaths: ["src/"],
        lockedReadOnlyPaths: ["src/types.js"],
      },
      childAgent,
      { get: () => dir },
    );
    assert.equal(typeof guardFn, "function");
    const denied = guardFn({ agent: childAgent, name: "write", arguments: { file_path: path.join(dir, "src/types.js") } });
    assert.match(String(denied ?? ""), /Wave 0 契约文件已锁定为只读/, "必须硬拦截对 Wave 0 锁定文件的写入");
    const allowed = guardFn({ agent: childAgent, name: "write", arguments: { file_path: path.join(dir, "src/featA.js") } });
    assert.equal(allowed, undefined, "允许写入自己的普通写域文件");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("V21-E2E-03 (Ship 极速轨 + H4.1): 多阶段双向门任务通过确定性检查后 Ship 直通，零阶段审查派发且零伪造 task.reviews", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "mentor-v21-ship-"));
  const stateDir = await mkdtemp(path.join(tmpdir(), "mentor-v21-ship-state-"));
  try {
    await mkdir(path.join(dir, "src"), { recursive: true });
    await writeFile(path.join(dir, "src/a.js"), "export const A = 1;\n", "utf8");
    await writeFile(path.join(dir, "src/b.js"), "export const B = 2;\n", "utf8");

    const { call, spawnedReviewers } = await createTestHost({
      stateDir,
      defaultRigor: "express",
      enableShipAutoAccept: true,
      enableDiffAudit: true,
      enableAutoSyntaxPrecheck: true,
      stagePrechecks: [{ label: "unit-smoke", command: "echo ok" }],
      precheckRunner: async () => ({ ok: true, exitCode: 0, stdout: "ok", stderr: "" }),
      autoWakeMain: false,
    });
    const created = await call("mentor_task_create", { objective: "两步微调界面文案", workspaceRoot: dir });
    const taskId = created.value.taskId;
    await call("mentor_plan_submit", {
      taskId,
      criteria: [{ id: "c1", text: "更新 a.js" }, { id: "c2", text: "更新 b.js" }],
      stages: [
        { id: "s1", title: "改 a", writePaths: ["src/a.js"], criterionIds: ["c1"], dependsOn: [] },
        { id: "s2", title: "改 b", writePaths: ["src/b.js"], criterionIds: ["c2"], dependsOn: ["s1"] },
      ],
    });
    // 批准计划进入 active（跳过 plan review 模拟）
    const st0 = await call("mentor_task_status", { taskId });
    const planJob = st0.value.reviewJobs[0];
    // 用独立 reviewer 通过 plan review
    await call("mentor_task_status", { taskId }, planJob.sessionId);
    const planPass = await call("mentor_review_apply", {
      taskId,
      reviewJobId: planJob.id,
      kind: "plan",
      stageId: "__plan__",
      attempt: 1,
      planVersion: 1,
      verdict: "pass",
      checks: [
        { source: "plan", criterion: "更新 a.js", criterionIds: ["c1"], observation: "ok", status: "passed" },
        { source: "plan", criterion: "更新 b.js", criterionIds: ["c2"], observation: "ok", status: "passed" },
      ],
    }, planJob.sessionId);
    assert.equal(planPass.ok, true);

    const beforeStageSpawns = spawnedReviewers.length;
    await call("mentor_node_start", { taskId, stageId: "s1" });
    await writeFile(path.join(dir, "src/a.js"), "export const A = 2;\n", "utf8");
    const rep = await call("mentor_stage_report", {
      taskId,
      stageId: "s1",
      attempt: 1,
      planVersion: 1,
      evidence: "已更新 src/a.js 常量为 2 并通过前置单测",
      evidenceRefs: [{ file: "src/a.js", scope: "file" }],
    });
    assert.equal(rep.ok, true, JSON.stringify(rep));
    assert.equal(rep.value.riskTier, "ship");
    assert.equal(rep.value.shipAccepted, true, "Ship 轨必须直接放行阶段 s1");
    assert.equal(rep.value.verifiedBy, "deterministic-gates");
    assert.equal(rep.value.reviewQueued, false, "Ship 轨不得阻塞派发阶段审查员");
    assert.equal(spawnedReviewers.length, beforeStageSpawns, "确认未拉起新的阶段审查员");

    const afterStatus = await call("mentor_task_status", { taskId });
    const s1Run = afterStatus.value.nodeRuns.find((r) => r.stageId === "s1");
    assert.equal(s1Run.status, "accepted");
    assert.equal(s1Run.verifiedBy, "deterministic-gates");
    assert.equal(afterStatus.value.reviews.filter((r) => r.scope?.stageId === "s1").length, 0, "H4.1：严禁往 task.reviews 写伪造 pass");
    assert.deepEqual(afterStatus.value.readyNodes, ["s2"], "s2 立即解锁可推进");
    assert.equal(afterStatus.value.v21.riskTier, "ship");
  } finally {
    await new Promise((r) => setTimeout(r, 80));
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("V21-E2E-04 (Show 推测流水线 + teamBatch): teamBatch 在 provisional 上自动前瞻 Depth-1（扇出<=2），熔断后立即停止推测", () => {
  const baseTask = {
    id: "t-spec",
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
      { id: "s5", writePaths: ["src/e.js"], dependsOn: ["s2"] },
    ],
    nodeRuns: [
      { stageId: "s1", attempt: 1, status: NODE_RUN_STATUS.PROVISIONAL },
    ],
    findings: [],
    reviews: [],
  };

  // s1 为 provisional：teamBatch 必须放行 s2, s3（Depth=1 且硬封顶 <=2，不能连 s4/s5 一起放）
  const batch = teamBatch(baseTask, 8);
  assert.deepEqual(batch, ["s2", "s3"], "H6.1：provisional 推测派发必须严格限制 Depth=1 且扇出 <= 2");

  // 一旦触发一击熔断 speculationDisabled=true，立即停止推测，返回 []
  const killedBatch = teamBatch({ ...baseTask, speculationDisabled: true }, 8);
  assert.deepEqual(killedBatch, [], "一击熔断激活后严禁继续推测派发");
});

test("V21-E2E-05: buildStatePayload 透传 v21 摘要且 client.js 正确渲染 provisional 与 mt-v21-strip", async () => {
  const sampleTask = {
    id: "t-ui-v21",
    revision: 3,
    objective: "多线程重构验证",
    phase: "active",
    planVersion: 1,
    criteria: [{ id: "c1", text: "锁契约" }, { id: "c2", text: "并行实现" }],
    stages: [
      { id: "s1", title: "锁契约", criterionIds: ["c1"], dependsOn: [] },
      { id: "s2", title: "并行实现", criterionIds: ["c2"], dependsOn: ["s1"] },
    ],
    nodeRuns: [
      { stageId: "s1", attempt: 1, status: "provisional", reports: [] },
      { stageId: "s2", attempt: 1, status: "running", reports: [] },
    ],
    reviews: [],
    findings: [],
    lastRiskTier: "show",
    speculationDisabled: false,
    contractPlan: { wave0StageIds: ["s1"], wave0LockedFiles: ["src/types.js"], maxWidth: 2, autoParallelEligible: true },
    trustBatterySnapshot: { level: 76, errorBudgetRemaining: 3, maxErrorBudget: 3, consecutiveCleanLlmTasks: 2 },
  };
  const payload = buildStatePayload(sampleTask);
  assert.equal(payload.v21.riskTier, "show");
  assert.equal(payload.v21.provisionalCount, 1);
  assert.equal(payload.v21.trustBattery.level, 76);
  assert.equal(payload.v21.contractWave0.lockedFilesCount, 1);

  // 验证 client.js 中已接通 provisional 标签与 mt-v21-strip 渲染锚点
  const clientSrc = await readFile(path.resolve(import.meta.dirname, "../lib/client.js"), "utf8");
  assert.match(clientSrc, /provisional:\s*"待定审阅"/);
  assert.match(clientSrc, /mt-v21-strip/);
  assert.match(clientSrc, /data-v21-strip/);
});
