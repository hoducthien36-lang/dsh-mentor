/**
 * v2.1 P0 · 效率档位一键预设（efficiencyProfile: balanced | turbo | strict）与实时效率自证遥测
 *
 * 设计守则：
 *   1. 一键档位而非配置地狱：
 *      · balanced（默认，100% 兼容历史行为）—— standard 严格度 + 1-Turn 内联审阅 + Show/Ship 按需开启；
 *      · turbo（一键极速多线程）—— express 默认严格度 + Git Worktree Shadow-Base 物理隔离 + 自动多波 Team
 *        + 流式合入 + 推测流水线 + 1-Turn 内联审阅（所有 3 层单向门与 .mentor/policy.json minRigor 仍硬生效）；
 *      · strict（高敏全阻断严审）—— strict 严格度 + Worktree 隔离 + 禁用 Ship/推测/1-Turn 内联。
 *   2. 显式配置项永远优先于档位预设（如 `{ efficiencyProfile: "turbo", workerIsolation: "none" }` 保留 none）。
 *   3. 实时效率自证遥测（纯函数，0 I/O，0 外部依赖）：统计 Ship 直通数、1-Turn 内联命中率、
 *      并行波次峰值宽度、推测运行数与预计节省审查往返轮次。
 */

import { RIGOR_TIERS } from "./rigor.js";

export const EFFICIENCY_PROFILES = Object.freeze({
  BALANCED: "balanced",
  TURBO: "turbo",
  STRICT: "strict",
});

export const VALID_EFFICIENCY_PROFILES = Object.freeze([
  EFFICIENCY_PROFILES.BALANCED,
  EFFICIENCY_PROFILES.TURBO,
  EFFICIENCY_PROFILES.STRICT,
]);

export const COMPLETION_FUSION_MODES = Object.freeze({
  OFF: "off",
  SINGLE_STAGE: "single-stage",
  ALL: "all",
});

export const VALID_COMPLETION_FUSION_MODES = Object.freeze([
  COMPLETION_FUSION_MODES.OFF,
  COMPLETION_FUSION_MODES.SINGLE_STAGE,
  COMPLETION_FUSION_MODES.ALL,
]);

export function normalizeCompletionFusionMode(value, fallback = COMPLETION_FUSION_MODES.SINGLE_STAGE) {
  if (value === false) return COMPLETION_FUSION_MODES.OFF;
  if (value === true) return COMPLETION_FUSION_MODES.SINGLE_STAGE;
  if (typeof value === "string") {
    const clean = value.trim().toLowerCase();
    if (clean === "zero-drift" || clean === "all-verified") return COMPLETION_FUSION_MODES.ALL;
    if (VALID_COMPLETION_FUSION_MODES.includes(clean)) return clean;
  }
  return VALID_COMPLETION_FUSION_MODES.includes(fallback) ? fallback : COMPLETION_FUSION_MODES.SINGLE_STAGE;
}

export const PROFILE_PRESETS = Object.freeze({
  balanced: Object.freeze({
    defaultRigor: RIGOR_TIERS.STANDARD,
    workerIsolation: "none",
    autoParallelTeam: false,
    enableInlineReview: true,
    enableCompletionFusion: COMPLETION_FUSION_MODES.SINGLE_STAGE,
    enableFastTriage: true,
    enableOptimisticPlanReview: false,
    enableShipAutoAccept: true,
    enableSpeculativePipeline: true,
    enableWorktreeStreamingMerge: true,
    enableWorkerLocalPrecheck: true,
    allowDirtyWaveBase: true,
    enableStructuralMerge: true,
    enablePostWaveIntegration: true,
  }),
  turbo: Object.freeze({
    defaultRigor: RIGOR_TIERS.EXPRESS,
    workerIsolation: "worktree",
    autoParallelTeam: true,
    enableInlineReview: true,
    enableCompletionFusion: COMPLETION_FUSION_MODES.ALL,
    enableFastTriage: true,
    enableOptimisticPlanReview: true,
    enableDenialResampling: true,
    enableShipAutoAccept: true,
    enableSpeculativePipeline: true,
    enableWorktreeStreamingMerge: true,
    enableWorkerLocalPrecheck: true,
    allowDirtyWaveBase: true,
    enableStructuralMerge: true,
    enablePostWaveIntegration: true,
  }),
  strict: Object.freeze({
    defaultRigor: RIGOR_TIERS.STRICT,
    workerIsolation: "worktree",
    autoParallelTeam: false,
    enableInlineReview: false,
    enableCompletionFusion: COMPLETION_FUSION_MODES.OFF,
    enableFastTriage: false,
    enableOptimisticPlanReview: false,
    enableShipAutoAccept: false,
    enableSpeculativePipeline: false,
    enableWorktreeStreamingMerge: false,
    enableWorkerLocalPrecheck: true,
    allowDirtyWaveBase: true,
    enableStructuralMerge: true,
    enablePostWaveIntegration: true,
  }),
});

export function normalizeEfficiencyProfile(value, fallback = EFFICIENCY_PROFILES.BALANCED) {
  if (typeof value === "string") {
    const clean = value.trim().toLowerCase();
    if (VALID_EFFICIENCY_PROFILES.includes(clean)) return clean;
  }
  return VALID_EFFICIENCY_PROFILES.includes(fallback) ? fallback : EFFICIENCY_PROFILES.BALANCED;
}

/**
 * 解析 efficiencyProfile 对应的基础默认值（显式传入的字段将在调用方覆盖预设）。
 */
export function resolveProfileDefaults(rawProfile) {
  const profile = normalizeEfficiencyProfile(rawProfile, EFFICIENCY_PROFILES.BALANCED);
  return {
    efficiencyProfile: profile,
    preset: PROFILE_PRESETS[profile],
  };
}

/**
 * 实时计算当前任务的 v2.1 效率自证指标（纯函数，无磁盘/网络 I/O）。
 */
export function computeEfficiencyMetrics(task) {
  if (!task || typeof task !== "object") {
    return {
      shipCount: 0,
      inlineHits: 0,
      stageReviewsTotal: 0,
      reviewsTotal: 0,
      inlineHitRatePct: null,
      trueOneTurnHits: 0,
      provisionalCount: 0,
      runningSpeculativeCount: 0,
      parallelWavesCount: 0,
      maxObservedParallel: 0,
      completionFused: false,
      planReviewSkipped: false,
      precheckCacheHits: 0,
      precheckCacheSavedMs: 0,
      reviewTimeMs: { planMs: 0, stageMs: 0, completionMs: 0, totalReviewMs: 0 },
      reviewTimePct: null,
      slowestReview: null,
      estimatedSavedRoundTrips: 0,
      riskBreakdown: { ship: 0, show: 0, ask: 0 },
      summaryText: "",
    };
  }

  const runs = Array.isArray(task.nodeRuns) ? task.nodeRuns : [];
  const allJobs = (Array.isArray(task.reviewJobs) ? task.reviewJobs : []).filter(Boolean);
  const jobs = allJobs.filter((j) => j.planVersion == null || j.planVersion === task.planVersion);
  const delegations = (Array.isArray(task.delegations) ? task.delegations : [])
    .filter((d) => d && (d.planVersion == null || d.planVersion === task.planVersion));

  const shipCount = runs.filter((r) => r && r.status === "accepted" && r.verifiedBy === "deterministic-gates").length;
  const provisionalCount = runs.filter((r) => r && r.status === "provisional").length;
  const runningSpeculativeCount = runs.filter((r) => r && r.status === "running" && r.speculative === true).length;

  const stageJobs = jobs.filter((j) => j.kind === "stage");
  const reviewsTotal = jobs.length;
  const stageReviewsTotal = stageJobs.length;
  const inlineHits = jobs.filter((j) => j.readCoverage?.mode === "inline-embedded").length;
  const inlineHitRatePct = reviewsTotal > 0 ? Math.round((inlineHits / reviewsTotal) * 100) : null;
  const trueOneTurnHits = jobs.filter(
    (j) => j.readCoverage?.mode === "inline-embedded" && j.status === "completed" &&
      Number.isInteger(j.toolCallsUsed) && j.toolCallsUsed <= 1,
  ).length;

  // v2.2 M3：逐审查墙钟耗时与瓶颈 X-Ray 分解（跨 planVersion 统计真实全部审阅耗时，不遗漏废弃计划版本的墙钟成本）
  const reviewTimeMs = { planMs: 0, stageMs: 0, completionMs: 0, totalReviewMs: 0 };
  let slowestReview = null;
  for (const j of allJobs) {
    const dur = Number.isFinite(j.durationMs)
      ? Math.max(0, j.durationMs)
      : (Number.isFinite(j.startedAt) && Number.isFinite(j.completedAt ?? j.updatedAt) && j.status !== "running"
          ? Math.max(0, (j.completedAt ?? j.updatedAt) - j.startedAt)
          : 0);
    if (dur <= 0) continue;
    reviewTimeMs.totalReviewMs += dur;
    if (j.kind === "plan") reviewTimeMs.planMs += dur;
    else if (j.kind === "stage") reviewTimeMs.stageMs += dur;
    else if (j.kind === "completion") reviewTimeMs.completionMs += dur;
    if (!slowestReview || dur > slowestReview.durationMs) {
      slowestReview = { kind: j.kind, stageId: j.stageId ?? null, durationMs: dur };
    }
  }
  const endTs = task.completedAt ?? task.updatedAt ?? null;
  const taskElapsedMs = Number.isFinite(task.createdAt) && Number.isFinite(endTs) && endTs > task.createdAt
    ? endTs - task.createdAt
    : 0;
  const reviewTimePct = taskElapsedMs > 0 && reviewTimeMs.totalReviewMs > 0
    ? Math.min(100, Math.round((reviewTimeMs.totalReviewMs / taskElapsedMs) * 100))
    : null;

  // CAS 前置检查缓存命中汇总
  let precheckCacheHits = 0;
  let precheckCacheSavedMs = 0;
  const seenPrechecks = new Set();
  for (const r of runs) {
    const pc = r?.lastPrecheck;
    if (pc && !seenPrechecks.has(pc)) {
      seenPrechecks.add(pc);
      precheckCacheHits += Number(pc.cacheHits) || 0;
      precheckCacheSavedMs += Number(pc.cacheSavedMs) || 0;
    }
  }
  for (const pc of Object.values(task.lastPrechecks ?? {})) {
    if (pc && !seenPrechecks.has(pc)) {
      seenPrechecks.add(pc);
      precheckCacheHits += Number(pc.cacheHits) || 0;
      precheckCacheSavedMs += Number(pc.cacheSavedMs) || 0;
    }
  }

  const riskBreakdown = { ship: shipCount, show: 0, ask: 0 };
  for (const j of stageJobs) {
    if (j.riskTier === "show") riskBreakdown.show += 1;
    else if (j.riskTier === "ask") riskBreakdown.ask += 1;
    else if (j.riskTier === "ship") riskBreakdown.ship += 1;
  }

  const waveWidths = delegations.map((d) => Array.isArray(d.stageIds) ? d.stageIds.length : 0).filter((n) => n > 0);
  const parallelWavesCount = waveWidths.filter((w) => w >= 2).length;
  const plannedMaxWidth = Number(task.contractPlan?.maxWidth ?? 0);
  const maxObservedParallel = Math.max(0, ...waveWidths, plannedMaxWidth > 1 && task.team?.enabled ? plannedMaxWidth : 0);

  const completionFused = task.completionMode === "verified-certificate-reuse";
  const planReviewSkipped = task.expressPlanReviewSkipped === true;

  // 每次 Ship 直通省 2 轮阶段审查、每次 1-Turn 内联省 1 轮读状态往返、终审证书复用/跳计划审各省 2 轮
  const estimatedSavedRoundTrips = shipCount * 2 + inlineHits + (completionFused ? 2 : 0) + (planReviewSkipped ? 2 : 0);

  const parts = [];
  if (planReviewSkipped) parts.push("跳计划审");
  if (shipCount > 0) parts.push(`Ship 直通 ${shipCount}`);
  if (reviewsTotal > 0) parts.push(`1-Turn 命中 ${inlineHits}/${reviewsTotal} (${inlineHitRatePct}%)`);
  if (completionFused) parts.push("终审证复用");
  if (precheckCacheHits > 0) parts.push(`CAS 缓存 ${precheckCacheHits}`);
  if (reviewTimePct !== null) parts.push(`审阅占 ${reviewTimePct}%`);
  if (slowestReview && slowestReview.durationMs >= 1000) {
    const label = slowestReview.kind === "stage" ? `stage:${slowestReview.stageId}` : slowestReview.kind;
    parts.push(`最慢 ${label} ${(slowestReview.durationMs / 1000).toFixed(1)}s`);
  }
  if (maxObservedParallel >= 2) parts.push(`并行峰宽 ${maxObservedParallel}`);
  if (provisionalCount > 0) parts.push(`待定审阅 ${provisionalCount}`);
  if (runningSpeculativeCount > 0) parts.push(`推测执行 ${runningSpeculativeCount}`);
  if (estimatedSavedRoundTrips > 0) parts.push(`预计省 ${estimatedSavedRoundTrips} 轮往返`);

  const optimizationHint =
    (task.stages?.length ?? 0) === 1 &&
    reviewTimeMs.planMs >= 30_000 &&
    normalizeEfficiencyProfile(task.efficiencyProfile ?? "balanced") !== "turbo"
      ? `单阶段计划审查耗时 ${(reviewTimeMs.planMs / 1000).toFixed(1)}s；可切 /mentor profile turbo 跳过重复计划审`
      : null;

  return {
    shipCount,
    inlineHits,
    stageReviewsTotal,
    reviewsTotal,
    inlineHitRatePct,
    trueOneTurnHits,
    provisionalCount,
    runningSpeculativeCount,
    parallelWavesCount,
    maxObservedParallel,
    completionFused,
    planReviewSkipped,
    precheckCacheHits,
    precheckCacheSavedMs,
    reviewTimeMs,
    reviewTimePct,
    slowestReview,
    optimizationHint,
    estimatedSavedRoundTrips,
    riskBreakdown,
    summaryText: parts.join(" · "),
  };
}
