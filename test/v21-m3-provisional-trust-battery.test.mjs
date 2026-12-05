/**
 * v2.1 M3 · PROVISIONAL 状态机不变量（H2.1–H2.3）+ 3 图全气闸污点闭包（H6.2）
 *          + 非对称信任电池与质量专属 SRE 错误预算（H3.1/H6.3）+ 一击熔断（H6.1）+ 300 行防衰减水位线（H4.3）
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { NODE_RUN_STATUS, PHASES, checkCompletionReadiness } from "../src/state/machine.js";
import { readyNodes, assertDependenciesReady, computeAirlockTaintClosure } from "../src/plan/dag.js";
import { applyReview, createReview } from "../src/review/review.js";
import { recheckScope, evidenceImpact } from "../src/review/criterion-evidence.js";
import { isRetryableReview } from "../src/review/job-scope.js";
import {
  DEFAULT_TRUST_BATTERY,
  applyTrustBatteryEvent,
  readTrustBattery,
  recordQualityOutcome,
  evaluateSpeculationGuard,
  checkCoalescedWatermark,
} from "../src/runtime/trust-battery.js";

test("V21-M3-01 (H2.1 + H2.2 + H2.3): PROVISIONAL 仅允许深度=1 推测前瞻，绝不允许提前结单，revise 全 5 态级联失效", () => {
  const stages = [
    { id: "s1", dependsOn: [], criterionIds: ["c1"] },
    { id: "s2", dependsOn: ["s1"], criterionIds: ["c2"] },
    { id: "s3", dependsOn: ["s2"], criterionIds: ["c3"] },
  ];
  const runs = [
    { stageId: "s1", attempt: 1, status: NODE_RUN_STATUS.PROVISIONAL, reports: [] },
    { stageId: "s2", attempt: 1, status: NODE_RUN_STATUS.PENDING, reports: [] },
    { stageId: "s3", attempt: 1, status: NODE_RUN_STATUS.PENDING, reports: [] },
  ];

  // 默认严格模式：s2 不可就绪；开启 allowProvisional=true 时 s2 可前瞻（深度=1）
  assert.deepEqual(readyNodes(stages, runs), []);
  assert.deepEqual(readyNodes(stages, runs, { allowProvisional: true }), ["s2"]);
  assert.doesNotThrow(() => assertDependenciesReady(stages[1], runs, { allowProvisional: true }));

  // 深度=2 禁止推测：若 s1 与 s2 均 provisional，s3 严禁被放行（H6.1）
  const depth2Runs = [
    { stageId: "s1", attempt: 1, status: NODE_RUN_STATUS.PROVISIONAL, reports: [] },
    { stageId: "s2", attempt: 1, status: NODE_RUN_STATUS.PROVISIONAL, reports: [] },
    { stageId: "s3", attempt: 1, status: NODE_RUN_STATUS.PENDING, reports: [] },
  ];
  assert.deepEqual(readyNodes(stages, depth2Runs, { allowProvisional: true }), [], "严格封顶推测深度 = 1");

  // H2.2：存在 provisional 节点或 queued/running reviewJobs 时，checkCompletionReadiness 必拒！
  const almostDoneTask = {
    phase: PHASES.REVIEWING,
    planVersion: 1,
    stages: [{ id: "s1", dependsOn: [] }],
    nodeRuns: [{ stageId: "s1", attempt: 1, status: NODE_RUN_STATUS.ACCEPTED }],
    findings: [],
    reviews: [{ id: "rev1", verdict: "pass" }],
    reviewJobs: [{ id: "j1", planVersion: 1, status: "running" }],
  };
  const readiness = checkCompletionReadiness(almostDoneTask);
  assert.equal(readiness.ok, false);
  assert.ok(readiness.unmet.some((u) => u.code === "unmet_async_review_pending"));

  // H2.3：上游 revise 必须把 running / awaiting-integration / provisional 后继全部级联失效！
  const taskRunningDownstream = {
    stages,
    findings: [],
    reviews: [],
    nodeRuns: [
      { stageId: "s1", attempt: 1, status: NODE_RUN_STATUS.PROVISIONAL, reports: [] },
      { stageId: "s2", attempt: 1, status: NODE_RUN_STATUS.RUNNING, batchId: "b1", workerSessionId: "w2", reports: [] },
      { stageId: "s3", attempt: 1, status: NODE_RUN_STATUS.AWAITING_INTEGRATION, batchId: "b2", reports: [] },
    ],
  };
  const rev = createReview({
    id: "r-revise",
    verdict: "revise",
    summary: "s1 边界有误",
    stageId: "s1",
    attempt: 1,
    findings: [{ id: "f-s1-1", stageId: "s1", severity: "blocking", text: "边界缺校验", status: "open" }],
  });
  const afterRevise = applyReview(taskRunningDownstream, rev);
  assert.deepEqual(afterRevise.invalidated.sort(), ["s2", "s3"]);
  assert.equal(afterRevise.nodeRuns.find((r) => r.stageId === "s2").status, "rework");
  assert.equal(afterRevise.nodeRuns.find((r) => r.stageId === "s2").attempt, 2);
  assert.equal(afterRevise.nodeRuns.find((r) => r.stageId === "s3").status, "rework");
});

test("V21-M3-02 (H6.2 + H4.1): 3 图全气闸污点闭包捕获跨分支隐性污染，且 Ship 阶段不可被 recheckScope 继承", () => {
  const task = {
    planVersion: 1,
    stages: [
      { id: "s1", dependsOn: [], writePaths: ["src/shared.js"], criterionIds: ["c1"] },
      { id: "s2", dependsOn: [], writePaths: ["src/other.js"], criterionIds: ["c2"] }, // 未声明 dependsOn s1，但读了 shared.js！
      { id: "s3", dependsOn: [], writePaths: ["src/consumer.js"], criterionIds: ["c3"] }, // 反向导入 shared.js！
      { id: "s4", dependsOn: [], writePaths: ["src/isolated.js"], criterionIds: ["c4"] }, // 真独立
    ],
    nodeRuns: [
      { stageId: "s1", attempt: 1, status: "provisional", reports: [] },
      { stageId: "s2", attempt: 1, status: "accepted", verifiedBy: "deterministic-gates", reports: [{ id: "r2", evidenceFiles: [{ file: "src/shared.js" }], bindings: [{ criterionId: "c2" }] }] },
      { stageId: "s3", attempt: 1, status: "running", reports: [] },
      { stageId: "s4", attempt: 1, status: "accepted", reports: [{ id: "r4", evidenceFiles: [{ file: "src/isolated.js" }] }] },
    ],
    reviews: [{ id: "fake", verdict: "pass", scope: { stageId: "s2", attempt: 1, planVersion: 1 }, checks: [{ status: "passed", criterionIds: ["c2"] }] }],
  };

  const tainted = computeAirlockTaintClosure({
    task,
    stageId: "s1",
    changedFiles: ["src/shared.js"],
    reverseImporters: ["src/consumer.js"],
  });
  assert.deepEqual([...tainted].sort(), ["s2", "s3"], "必须同时捕获证据读污点 s2 与反向导入污点 s3，且不误伤真独立 s4");

  // H4.1：verifiedBy === "deterministic-gates" 的阶段绝不允许被 recheckScope 继承 retainedCriterionIds
  const scope = recheckScope(task, [{ stageId: "s2", criterionIds: [] }]);
  const s2Affected = scope.affected.find((a) => a.stageId === "s2");
  assert.ok(s2Affected);
  assert.deepEqual(s2Affected.retainedCriterionIds, [], "Ship 确定性通过阶段严禁继承独立 LLM 保留项");

  // P1-4：provisional 阶段必须受 evidenceImpact 磁盘篡改检查保护，且审查失败时可重试（防死锁）
  const provTask = {
    planVersion: 1,
    workspaceRoot: "/tmp/demo",
    nodeRuns: [{
      stageId: "s1",
      attempt: 1,
      status: "provisional",
      reports: [{ id: "r1", bindings: [{ criterionId: "c1", file: { file: "a.js", textSha256: "old-hash" } }] }],
    }],
    reviewJobs: [{ id: "j1", kind: "stage", stageId: "s1", attempt: 1, planVersion: 1, status: "failed" }],
  };
  const impact = evidenceImpact(provTask, "s1", { read: () => "tampered content" });
  assert.equal(impact.length, 1, "provisional 阶段磁盘篡改必须被 evidenceImpact 拦截");
  assert.equal(isRetryableReview(provTask, provTask.reviewJobs[0]), true, "provisional 阶段审查失败必须允许重试");
});

test("V21-M3-03 (H3.1 + H6.1 + H6.3 + H4.3): 非对称信任电池防刷分、基建错 0 扣分、5 连绿恢复、一击熔断与 300 行水位线", async () => {
  const tmpState = await mkdtemp(path.join(tmpdir(), "mentor-v21-tb-"));
  try {
    const ws = path.join(tmpState, "repo-a");
    let state = await readTrustBattery(tmpState, ws);
    assert.equal(state.level, DEFAULT_TRUST_BATTERY.level);
    assert.equal(state.errorBudgetRemaining, 3);

    // H3.1：Ship (deterministic-gates) 连续跑 10 次也绝不充电、不涨连胜！
    for (let i = 0; i < 10; i += 1) {
      state = await recordQualityOutcome(tmpState, ws, { outcome: "pass", verifiedBy: "deterministic-gates" });
    }
    assert.equal(state.level, 70, "Ship 贡献 0 信任充电（彻底堵死刷分漏洞）");
    assert.equal(state.consecutiveCleanLlmTasks, 0);

    // H6.3：基础设施故障（REVIEW_FAULT / timeout）绝对 0 扣分、0 耗预算
    state = await recordQualityOutcome(tmpState, ws, { outcome: "fault", faultKind: "infra" });
    assert.equal(state.level, 70);
    assert.equal(state.errorBudgetRemaining, 3);
    assert.equal(state.totalInfraFaults, 1);

    // 安全故障：瞬间拉紧（预算归 0 + 电量 <= 30）
    state = await recordQualityOutcome(tmpState, ws, { outcome: "fault", faultKind: "security" });
    assert.equal(state.errorBudgetRemaining, 0);
    assert.ok(state.level <= 30);

    // 慢恢复滞回：前 4 次独立 LLM 通过预算仍为 0，第 5 次连绿才恢复完整预算！
    for (let i = 0; i < 4; i += 1) {
      state = await recordQualityOutcome(tmpState, ws, { outcome: "pass", verifiedBy: "independent-llm" });
      assert.equal(state.errorBudgetRemaining, 0);
    }
    state = await recordQualityOutcome(tmpState, ws, { outcome: "pass", verifiedBy: "independent-llm" });
    assert.equal(state.errorBudgetRemaining, 3, "连续 5 次真实独立 LLM 验收通过后恢复错误预算");
    assert.ok(state.level >= 65);

    // H6.1：一击单调熔断 + 扇出上限 <= 2
    const healthyGuard = evaluateSpeculationGuard({ planVersion: 1, rigor: { tier: "standard" }, nodeRuns: [], reviews: [] }, { maxSpeculativeWorkers: 6 });
    assert.equal(healthyGuard.allowed, true);
    assert.equal(healthyGuard.maxSpeculativeWorkers, 2, "推测扇出硬封顶 <= 2");
    const trippedGuard = evaluateSpeculationGuard({ planVersion: 1, speculationDisabled: true, rigor: { tier: "standard" }, nodeRuns: [], reviews: [] });
    assert.equal(trippedGuard.allowed, false);
    assert.equal(trippedGuard.reason, "one-strike-kill-switch-active");

    // H4.3：300 行聚合防衰减水位线
    const wm = checkCoalescedWatermark({
      planVersion: 1,
      stages: [
        { id: "s1", criterionIds: ["c1", "c2"] },
        { id: "s2", criterionIds: ["c3", "c4"] },
      ],
      nodeRuns: [
        { stageId: "s1", attempt: 1, status: "accepted" },
        { stageId: "s2", attempt: 1, status: "provisional" },
      ],
      reviews: [],
      lastDiffAudits: {
        s1: { totalDiffLines: 180, totalChangedFiles: 3 },
        s2: { totalDiffLines: 160, totalChangedFiles: 3 },
      },
    });
    assert.equal(wm.mustCheckpoint, true, "未审累计 340 行 > 300 行必须强制插入中间核验");
    assert.equal(wm.unreviewedLines, 340);
  } finally {
    await rm(tmpState, { recursive: true, force: true });
  }
});
