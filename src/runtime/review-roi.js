/**
 * v2.4 · 闭环 Review-ROI 治理器与自适应验证算力预算（Review-ROI Governor & Compute Budget）
 *
 * 灵感来源：
 *   - 实测 15 会话（审查占墙钟 81%–91%）+ SWE-Verifier 选择性验证 + 狂想 #3（验证算力预算）；
 *   - 按仓库与模型路由持久化真实 `{ wallMs, ttftMs, promptTokens, cachedTokens, pass, revise, escalated }`；
 *   - 动态计算任务级审查耗时占比与剩余预算，给 `/mentor roi` 与 UI 面板提供科学可证伪的调优建议。
 *
 * 零外部依赖；原子写盘。
 */

import { readFile } from "node:fs/promises";
import path from "node:path";
import { normalizeProjectKey } from "./lessons.js";
import { serializeFileOp, atomicWriteJson } from "./atomic-json.js";

const MAX_RECENT_SAMPLES = 120;
const DEFAULT_MAX_REVIEW_RATIO = 0.35;

function roiFilePath(stateDir) {
  return stateDir ? path.join(stateDir, "review-roi.json") : null;
}

async function readRoiStore(stateDir) {
  const file = roiFilePath(stateDir);
  if (!file) return { schemaVersion: 1, samples: [] };
  try {
    const raw = await readFile(file, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.samples)) return parsed;
  } catch {}
  return { schemaVersion: 1, samples: [] };
}

/** 记录一条已完结审查作业的真实 ROI 样本到 `<stateDir>/review-roi.json`。 */
export async function recordReviewRoiSample(stateDir, { workspaceRoot = "", taskId = "", job = null } = {}) {
  const file = roiFilePath(stateDir);
  if (!file || !job || typeof job !== "object") return { ok: false };
  const projectKey = normalizeProjectKey(workspaceRoot);
  const dur = Number.isFinite(job.durationMs)
    ? Math.max(0, job.durationMs)
    : (Number.isFinite(job.startedAt) && Number.isFinite(job.completedAt ?? job.updatedAt)
        ? Math.max(0, (job.completedAt ?? job.updatedAt) - job.startedAt)
        : 0);
  const sample = {
    at: Date.now(),
    projectKey,
    taskId,
    jobId: job.id ?? null,
    kind: job.kind ?? "stage",
    model: job.modelRoute?.model || "inherited",
    fastTriage: job.fastTriage === true || job.modelRoute?.fastTriage === true,
    inlineEligible: job.inlineEligible === true,
    status: job.status ?? "completed",
    verdict: job.verdict ?? null,
    wallMs: dur,
    ttftMs: Number.isFinite(job.telemetry?.ttftMs) ? job.telemetry.ttftMs : null,
    promptTokens: Number(job.telemetry?.promptTokens ?? 0),
    cachedTokens: Number(job.telemetry?.cachedTokens ?? 0),
    completionTokens: Number(job.telemetry?.completionTokens ?? 0),
  };
  return serializeFileOp(file, async () => {
    const data = await readRoiStore(stateDir);
    const samples = [...data.samples.filter((s) => !sample.jobId || s.jobId !== sample.jobId), sample].slice(-MAX_RECENT_SAMPLES);
    await atomicWriteJson(file, { schemaVersion: 1, updatedAt: Date.now(), samples });
    return { ok: true, sample };
  });
}

/** 汇总仓库级 Review-ROI 统计（按模型路由分组，纯聚合）。 */
export function summarizeRoiSamples(samples = [], { workspaceRoot = "" } = {}) {
  const projectKey = normalizeProjectKey(workspaceRoot);
  const list = (Array.isArray(samples) ? samples : []).filter(
    (s) => s && (!projectKey || !s.projectKey || s.projectKey === projectKey),
  );
  if (!list.length) {
    return { totalJobs: 0, avgWallMs: 0, avgTtftMs: null, cacheHitRatePct: null, byRoute: [], advice: "暂无足够历史审查遥测样本。" };
  }

  const routeMap = new Map();
  let sumWall = 0;
  let sumTtft = 0;
  let ttftCount = 0;
  let sumPrompt = 0;
  let sumCached = 0;

  for (const s of list) {
    const key = `${s.model || "inherited"}${s.fastTriage ? " [fast]" : ""}`;
    let bucket = routeMap.get(key);
    if (!bucket) {
      bucket = { route: key, jobs: 0, totalWallMs: 0, pass: 0, revise: 0, escalated: 0, failed: 0, ttftSum: 0, ttftN: 0 };
      routeMap.set(key, bucket);
    }
    bucket.jobs += 1;
    bucket.totalWallMs += Number(s.wallMs) || 0;
    if (s.status === "escalated") bucket.escalated += 1;
    else if (s.status === "failed") bucket.failed += 1;
    else if (s.verdict === "pass") bucket.pass += 1;
    else if (s.verdict === "revise") bucket.revise += 1;
    if (Number.isFinite(s.ttftMs)) {
      bucket.ttftSum += s.ttftMs;
      bucket.ttftN += 1;
      sumTtft += s.ttftMs;
      ttftCount += 1;
    }
    sumWall += Number(s.wallMs) || 0;
    sumPrompt += Number(s.promptTokens) || 0;
    sumCached += Number(s.cachedTokens) || 0;
  }

  const byRoute = [...routeMap.values()].map((b) => ({
    route: b.route,
    jobs: b.jobs,
    avgWallMs: Math.round(b.totalWallMs / b.jobs),
    avgTtftMs: b.ttftN > 0 ? Math.round(b.ttftSum / b.ttftN) : null,
    pass: b.pass,
    revise: b.revise,
    escalated: b.escalated,
    failed: b.failed,
  })).sort((a, b) => b.jobs - a.jobs);

  const avgWallMs = Math.round(sumWall / list.length);
  const avgTtftMs = ttftCount > 0 ? Math.round(sumTtft / ttftCount) : null;
  const cacheHitRatePct = sumPrompt > 0 ? Math.min(100, Math.round((sumCached / sumPrompt) * 100)) : null;

  let advice = "审查延迟与命中率处于健康区间。";
  if (avgWallMs > 60_000) {
    advice = `单次审查均值偏高（${Math.round(avgWallMs / 1000)}s），建议启用 turbo 档位（乐观异步计划审 + 零漂移终审 + 快审分诊）。`;
  } else if (cacheHitRatePct !== null && cacheHitRatePct < 30 && list.length >= 3) {
    advice = `KV 缓存命中率偏低（${cacheHitRatePct}%），建议保持 1-Turn 内联审阅开启并减少中途计划修订。`;
  }

  return { totalJobs: list.length, avgWallMs, avgTtftMs, cacheHitRatePct, byRoute, advice };
}

export async function loadReviewRoiSummary(stateDir, { workspaceRoot = "" } = {}) {
  const data = await readRoiStore(stateDir);
  return summarizeRoiSamples(data.samples, { workspaceRoot });
}

/**
 * v2.4 验证算力预算拍卖评估（纯函数）：
 * 按单任务最大审查时间占比（默认 35%）实时衡量预算余量，把重型推理算力留给高风险阶段。
 */
export function computeVerificationBudget(task, { maxReviewRatio = DEFAULT_MAX_REVIEW_RATIO, now = Date.now() } = {}) {
  if (!task || typeof task !== "object") {
    return { reviewWallMs: 0, taskElapsedMs: 0, reviewWallRatio: 0, status: "healthy", recommendedAction: "normal" };
  }
  const jobs = Array.isArray(task.reviewJobs) ? task.reviewJobs : [];
  let reviewWallMs = 0;
  for (const j of jobs) {
    if (!j) continue;
    const dur = Number.isFinite(j.durationMs)
      ? Math.max(0, j.durationMs)
      : (Number.isFinite(j.startedAt)
          ? Math.max(0, (j.completedAt ?? (["running", "queued"].includes(j.status) ? now : j.updatedAt) ?? now) - j.startedAt)
          : 0);
    reviewWallMs += dur;
  }
  const endTs = task.completedAt ?? now;
  const taskElapsedMs = Number.isFinite(task.createdAt) && endTs > task.createdAt ? endTs - task.createdAt : reviewWallMs;
  const reviewWallRatio = taskElapsedMs > 0 ? +(reviewWallMs / taskElapsedMs).toFixed(3) : 0;
  const budgetTargetMs = Math.round(taskElapsedMs * maxReviewRatio);
  const budgetRemainingMs = budgetTargetMs - reviewWallMs;

  let status = "healthy";
  let recommendedAction = "normal";
  if (reviewWallRatio > Math.max(maxReviewRatio + 0.15, 0.5) && jobs.length >= 2) {
    status = "over-budget";
    recommendedAction = "prefer-fast-triage-and-zero-drift";
  } else if (reviewWallRatio > maxReviewRatio && jobs.length >= 1) {
    status = "tight";
    recommendedAction = "prefer-fast-inline";
  }

  return {
    reviewWallMs,
    taskElapsedMs,
    reviewWallRatio,
    reviewWallPct: Math.round(reviewWallRatio * 100),
    budgetRemainingMs,
    status,
    recommendedAction,
  };
}
