/**
 * v2.1 M3 · 非对称信任电池（Shopify Trust Battery）+ 质量专属 SRE 错误预算
 *          + 推测执行一击熔断守卫（H6.1）+ 聚合核验防衰减水位线（H4.3）
 *
 * 红队加固守则：
 *   - H3.1 非对称充电：`Ship`（deterministic-gates）任务贡献 0 充电、0 连续绿灯计数，彻底堵死刷分漏洞；
 *     只有真实独立 LLM 验收通过（!selfReviewed && verdict === "pass"）才给电池充电。
 *   - H6.3 质量错 vs 基建错严格隔离：`infra` 故障（REVIEW_FAULT / 超时 / host-agents-unavailable）0 扣分；
 *     单任务内只紧不松，跨任务需连续 5 次干净的独立 LLM 验收通过才恢复错误预算与电池档位。
 *   - 0 外部依赖，持久化在 `<stateDir>/trust-battery.json`（零新增 MCP 工具）。
 */

import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { serializeFileOp, atomicWriteJson } from "./atomic-json.js";

export const DEFAULT_TRUST_BATTERY = Object.freeze({
  level: 70, // 0..100
  errorBudgetRemaining: 3,
  maxErrorBudget: 3,
  consecutiveCleanLlmTasks: 0,
  totalQualityFaults: 0,
  totalInfraFaults: 0,
  updatedAt: null,
});

export const RECOVERY_CLEAN_STREAK = 5;

function repoKeyOf(workspaceRoot) {
  const norm = path.resolve(String(workspaceRoot || "default"));
  const lower = process.platform === "win32" ? norm.toLowerCase() : norm;
  return createHash("sha1").update(lower).digest("hex").slice(0, 16);
}

function batteryFilePath(stateDir) {
  if (!stateDir || typeof stateDir !== "string") return null;
  return path.join(stateDir, "trust-battery.json");
}

async function readStoreMap(stateDir) {
  const file = batteryFilePath(stateDir);
  if (!file) return {};
  try {
    const raw = await readFile(file, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

async function writeStoreMap(stateDir, map) {
  const file = batteryFilePath(stateDir);
  if (!file) return false;
  await atomicWriteJson(file, map);
  return true;
}

/** 读取指定仓库的信任电池与质量错误预算状态。 */
export async function readTrustBattery(stateDir, workspaceRoot) {
  const map = await readStoreMap(stateDir);
  const key = repoKeyOf(workspaceRoot);
  const entry = map[key];
  if (!entry || typeof entry !== "object") {
    return { ...DEFAULT_TRUST_BATTERY, repoKey: key };
  }
  return {
    ...DEFAULT_TRUST_BATTERY,
    ...entry,
    repoKey: key,
  };
}

/**
 * 纯函数状态转移：按 H3.1（非对称充电）与 H6.3（质量错 vs 基建错分离 + 5 连绿恢复滞回）更新电池。
 *
 * @param {object} current
 * @param {{ outcome?: "pass"|"fault", verifiedBy?: "independent-llm"|"deterministic-gates"|"self-reviewed", faultKind?: "quality"|"security"|"infra" }} event
 */
export function applyTrustBatteryEvent(current, event = {}) {
  const base = { ...DEFAULT_TRUST_BATTERY, ...(current && typeof current === "object" ? current : {}) };
  const outcome = event.outcome ?? "pass";
  const verifiedBy = event.verifiedBy ?? "independent-llm";
  const faultKind = event.faultKind ?? null;
  const now = Date.now();

  // H6.3：基础设施故障（REVIEW_FAULT / timeout / host-agents-unavailable）绝对 0 扣分、不断连胜
  if (outcome === "fault" && faultKind === "infra") {
    return {
      ...base,
      totalInfraFaults: (base.totalInfraFaults ?? 0) + 1,
      updatedAt: now,
    };
  }

  // 安全/防作弊/未声明改动故障：瞬间拉满收紧（预算归零 + 电量打到 ≤30 + 清空连胜）
  if (outcome === "fault" && faultKind === "security") {
    return {
      ...base,
      level: Math.min(base.level, 30),
      errorBudgetRemaining: 0,
      consecutiveCleanLlmTasks: 0,
      totalQualityFaults: (base.totalQualityFaults ?? 0) + 1,
      updatedAt: now,
    };
  }

  // 普通质量故障（revise / precheck 失败 / evidence mismatch）
  if (outcome === "fault") {
    return {
      ...base,
      level: Math.max(0, base.level - 18),
      errorBudgetRemaining: Math.max(0, (base.errorBudgetRemaining ?? 3) - 1),
      consecutiveCleanLlmTasks: 0,
      totalQualityFaults: (base.totalQualityFaults ?? 0) + 1,
      updatedAt: now,
    };
  }

  // H3.1 非对称防刷分：deterministic-gates（Ship）或 self-reviewed 绝对 0 充电、0 连胜！
  if (verifiedBy !== "independent-llm") {
    return {
      ...base,
      updatedAt: now,
    };
  }

  // 真实独立 LLM 验收通过：小步充电，连续 5 次干净通过后恢复完整错误预算
  const nextStreak = (base.consecutiveCleanLlmTasks ?? 0) + 1;
  const restoredBudget = nextStreak >= RECOVERY_CLEAN_STREAK
    ? (base.maxErrorBudget ?? 3)
    : (base.errorBudgetRemaining ?? 0);
  const nextLevel = nextStreak >= RECOVERY_CLEAN_STREAK
    ? Math.min(100, Math.max(base.level + 8, 65))
    : Math.min(100, base.level + 6);

  return {
    ...base,
    level: nextLevel,
    errorBudgetRemaining: restoredBudget,
    consecutiveCleanLlmTasks: nextStreak,
    updatedAt: now,
  };
}

/** 落盘记录一次质量/基建事件到 `<stateDir>/trust-battery.json`（按文件串行锁 + 原子重试落盘）。 */
export async function recordQualityOutcome(stateDir, workspaceRoot, event = {}) {
  const lockKey = batteryFilePath(stateDir) || "memory:trust-battery";
  return serializeFileOp(lockKey, async () => {
    const key = repoKeyOf(workspaceRoot);
    const map = await readStoreMap(stateDir);
    const next = applyTrustBatteryEvent(map[key] ?? DEFAULT_TRUST_BATTERY, event);
    map[key] = { ...next, repoKey: key };
    await writeStoreMap(stateDir, map);
    return map[key];
  });
}

/**
 * H6.1：推测流水线守卫（深度=1 + 扇出≤2 + 一击单调熔断）。
 */
export function evaluateSpeculationGuard(task, { maxSpeculativeWorkers = 2 } = {}) {
  if (!task || typeof task !== "object") {
    return { allowed: false, maxSpeculativeWorkers: 0, reason: "no-task" };
  }
  if (task.speculationDisabled === true) {
    return { allowed: false, maxSpeculativeWorkers: 0, reason: "one-strike-kill-switch-active" };
  }
  if (task.rigor?.tier === "strict") {
    return { allowed: false, maxSpeculativeWorkers: 0, reason: "strict-rigor-disables-speculation" };
  }
  const hasReviseInPlan = (task.reviews ?? []).some(
    (r) => r && r.verdict === "revise" && (r.scope?.planVersion == null || r.scope.planVersion === task.planVersion),
  );
  if (hasReviseInPlan) {
    return { allowed: false, maxSpeculativeWorkers: 0, reason: "revise-occurred-in-plan-version" };
  }
  const runningSpeculative = (task.nodeRuns ?? []).filter((r) => r && r.status === "running" && r.speculative === true).length;
  const cap = Math.max(1, Math.min(Number(maxSpeculativeWorkers) || 2, 2));
  const remainingSlots = Math.max(0, cap - runningSpeculative);
  if (remainingSlots <= 0) {
    return { allowed: false, maxSpeculativeWorkers: cap, remainingSlots: 0, reason: "speculative-fanout-cap-reached" };
  }
  return {
    allowed: true,
    maxDepth: 1,
    maxSpeculativeWorkers: cap,
    remainingSlots,
    reason: "speculation-ready",
  };
}

/**
 * H4.3：聚合核验防上下文衰减水位线（Coalesced Verification Watermark）。
 *
 * 累计未做独立 LLM 审阅的改动超过任一阈值（>300 行 或 >8 文件 或 >6 验收项）时，
 * 强制插入一次中间独立核验，绝不攒出 2,000 行橡胶图章巨石。
 */
export function checkCoalescedWatermark(task, { maxLines = 300, maxFiles = 8, maxCriteria = 6 } = {}) {
  if (!task || typeof task !== "object") {
    return { mustCheckpoint: false, unreviewedLines: 0, unreviewedFiles: 0, unreviewedCriteria: 0, reasons: [] };
  }
  const llmReviewedStages = new Set(
    (task.reviews ?? [])
      .filter((r) => r && !r.selfReviewed && r.verdict === "pass" && r.scope?.kind === "stage" &&
        (r.scope?.planVersion == null || r.scope.planVersion === task.planVersion))
      .map((r) => `${r.scope.stageId}@${r.scope.attempt}`),
  );

  let unreviewedLines = 0;
  let unreviewedFiles = 0;
  const unreviewedCriteriaSet = new Set();
  const unreviewedStageIds = [];

  for (const run of task.nodeRuns ?? []) {
    if (!run?.stageId) continue;
    if (!["accepted", "provisional", "reported"].includes(run.status)) continue;
    const key = `${run.stageId}@${run.attempt ?? 1}`;
    if (llmReviewedStages.has(key)) continue;
    unreviewedStageIds.push(run.stageId);
    const audit = task.lastDiffAudits?.[run.stageId] ?? run.lastDiffAudit ?? null;
    unreviewedLines += Number(audit?.totalDiffLines ?? 0);
    unreviewedFiles += Number(audit?.totalChangedFiles ?? 0);
    const st = (task.stages ?? []).find((s) => s.id === run.stageId);
    for (const cid of st?.criterionIds ?? []) unreviewedCriteriaSet.add(cid);
  }

  const unreviewedCriteria = unreviewedCriteriaSet.size;
  const reasons = [];
  if (unreviewedLines > maxLines) reasons.push(`未审累计改动 ${unreviewedLines} 行 > ${maxLines} 行水位线`);
  if (unreviewedFiles > maxFiles) reasons.push(`未审累计改动 ${unreviewedFiles} 文件 > ${maxFiles} 文件水位线`);
  if (unreviewedCriteria > maxCriteria) reasons.push(`未审验收项 ${unreviewedCriteria} 条 > ${maxCriteria} 条水位线`);

  return {
    mustCheckpoint: reasons.length > 0,
    unreviewedLines,
    unreviewedFiles,
    unreviewedCriteria,
    unreviewedStageIds,
    reasons,
  };
}
