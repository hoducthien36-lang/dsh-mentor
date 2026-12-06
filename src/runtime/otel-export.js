/**
 * v2.0 M3 · OpenTelemetry GenAI Semantic Conventions 导出 + DSH 原生 Cordis 服务可选融合
 *          + DSML 流式标签自净 + Conformal Prediction 共形离线自校准 (/mentor calibrate)
 *
 * 吸收来源：
 *   - DSH 宿主 App.asar 实测 104 个 Cordis 服务（compaction / tokenMeter / sandboxPolicy / userQuestions / actionCards / telemetry）
 *   - anomalyco/opencode `compaction-subagents.ts`（压缩前锚定活跃子代理 ID 防失联）
 *   - dsh-dsml-artifact-guard（清洗泄露 DSML 协议闭合标签）
 *   - Conformal Prediction（无分布假设共形误差上界校准）
 *
 * 零外部依赖；宿主缺失任意可选服务时 100% 优雅降级零报错。
 */

import { createHash } from "node:crypto";

/* ------------------------------------------------------------------ *
 * 1. OpenTelemetry GenAI Semantic Conventions Span 导出
 * ------------------------------------------------------------------ */

function hexId(seed, len) {
  return createHash("sha256").update(String(seed)).digest("hex").slice(0, len);
}

function toUnixNanoString(ts, fallbackMs) {
  let ms = typeof ts === "number" ? ts : (typeof ts === "string" ? Date.parse(ts) : Number(ts));
  if (!Number.isFinite(ms)) ms = fallbackMs;
  return String(BigInt(Math.trunc(ms)) * 1_000_000n);
}

export function exportTaskToOtelSpans(task, { pluginVersion = "2.0.0", tokenMetrics = null } = {}) {
  if (!task || typeof task !== "object") return { resourceSpans: [] };
  const now = Date.now();
  const traceId = hexId(`trace:${task.id}:${task.createdAt ?? 0}`, 32);
  const rootSpanId = hexId(`root:${task.id}`, 16);
  const startNano = toUnixNanoString(task.createdAt, now);
  const endNano = toUnixNanoString(task.updatedAt, now);

  const spans = [
    {
      traceId,
      spanId: rootSpanId,
      name: `dsh_mentor.task ${task.id}`,
      kind: 1,
      startTimeUnixNano: startNano,
      endTimeUnixNano: endNano,
      attributes: [
        { key: "gen_ai.system", value: { stringValue: "deepseek-harness" } },
        { key: "gen_ai.operation.name", value: { stringValue: "agent.supervise" } },
        { key: "gen_ai.agent.name", value: { stringValue: "dsh-mentor" } },
        { key: "dsh_mentor.plugin.version", value: { stringValue: pluginVersion } },
        { key: "dsh_mentor.task.phase", value: { stringValue: String(task.phase ?? "unknown") } },
        { key: "dsh_mentor.rigor.tier", value: { stringValue: String(task.rigor?.tier ?? "standard") } },
        { key: "dsh_mentor.security.blocks", value: { intValue: String((task.securityBlocks ?? []).length) } },
        ...(tokenMetrics ? [
          { key: "gen_ai.usage.input_tokens", value: { intValue: String(tokenMetrics.inputTokens ?? tokenMetrics.promptTokens ?? tokenMetrics.prompt_tokens ?? tokenMetrics.input_tokens ?? 0) } },
          { key: "gen_ai.usage.output_tokens", value: { intValue: String(tokenMetrics.outputTokens ?? tokenMetrics.completionTokens ?? tokenMetrics.completion_tokens ?? tokenMetrics.output_tokens ?? 0) } },
          { key: "gen_ai.usage.cache_read_input_tokens", value: { intValue: String(tokenMetrics.cachedTokens ?? tokenMetrics.cached_tokens ?? tokenMetrics.cacheReadInputTokens ?? tokenMetrics.cache_read_input_tokens ?? 0) } },
        ] : []),
      ],
    },
  ];

  for (const run of Array.isArray(task.nodeRuns) ? task.nodeRuns : []) {
    if (!run?.stageId) continue;
    const pre = task.lastPrechecks?.[run.stageId] ?? run.lastPrecheck ?? null;
    const audit = task.lastDiffAudits?.[run.stageId] ?? null;
    const mut = task.lastMutations?.[run.stageId] ?? null;
    spans.push({
      traceId,
      spanId: hexId(`stage:${task.id}:${run.stageId}:${run.attempt ?? 1}`, 16),
      parentSpanId: rootSpanId,
      name: `dsh_mentor.stage ${run.stageId}`,
      kind: 1,
      startTimeUnixNano: startNano,
      endTimeUnixNano: endNano,
      attributes: [
        { key: "gen_ai.operation.name", value: { stringValue: "agent.stage" } },
        { key: "dsh_mentor.stage.id", value: { stringValue: run.stageId } },
        { key: "dsh_mentor.stage.status", value: { stringValue: String(run.status ?? "pending") } },
        { key: "dsh_mentor.stage.attempt", value: { intValue: String(run.attempt ?? 0) } },
        { key: "dsh_mentor.precheck.ok", value: { boolValue: Boolean(pre?.ok ?? true) } },
        { key: "dsh_mentor.diff.changed_files", value: { intValue: String(audit?.totalChangedFiles ?? 0) } },
        { key: "dsh_mentor.blast.impacted_files", value: { intValue: String(audit?.blastRadius?.totalImpactedFiles ?? 0) } },
        ...(mut && typeof mut.mutationScore === "number"
          ? [{ key: "dsh_mentor.mutation.score", value: { doubleValue: mut.mutationScore } }]
          : []),
      ],
    });
  }

  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "dsh-mentor" } },
            { key: "service.version", value: { stringValue: pluginVersion } },
          ],
        },
        scopeSpans: [
          {
            scope: { name: "dsh-mentor", version: pluginVersion },
            spans,
          },
        ],
      },
    ],
  };
}

/* ------------------------------------------------------------------ *
 * 2. ContextEcho 压缩锚点生成器（含 opencode 活跃子代理 ID 保活）
 * ------------------------------------------------------------------ */

export function buildCompactionContextEcho(task) {
  if (!task || typeof task !== "object" || ["archived", "completed"].includes(task.phase)) return null;
  const openBlocking = (task.findings ?? [])
    .filter((f) => f && f.status !== "closed" && f.severity === "blocking")
    .slice(0, 6)
    .map((f) => `${f.id}(${f.stageId || "task"}): ${String(f.text).slice(0, 80)}`);
  const activeReviewers = (task.reviewJobs ?? [])
    .filter((j) => ["queued", "running"].includes(j.status))
    .map((j) => ({ id: j.id, sessionId: j.sessionId, stageId: j.stageId }));
  const activeWorkers = (task.nodeRuns ?? [])
    .filter((r) => r.status === "running" && r.workerSessionId)
    .map((r) => ({ stageId: r.stageId, sessionId: r.workerSessionId, attempt: r.attempt }));

  return {
    taskId: task.id,
    phase: task.phase,
    planVersion: task.planVersion ?? 0,
    rigor: task.rigor?.tier ?? "standard",
    objective: String(task.objective ?? "").slice(0, 240),
    openBlocking,
    activeSubagents: [...activeReviewers, ...activeWorkers].slice(0, 20),
    summaryLine: [
      `[Mentor ContextEcho] task=${task.id} phase=${task.phase} plan=v${task.planVersion ?? 0} rigor=${task.rigor?.tier ?? "standard"}`,
      openBlocking.length ? `未闭阻塞项(${openBlocking.length}): ${openBlocking.join(" | ")}` : "无未闭阻塞项",
      (activeReviewers.length + activeWorkers.length) > 0
        ? `活跃子代理(${activeReviewers.length + activeWorkers.length}): ${[...activeReviewers, ...activeWorkers].map((s) => s.sessionId).join(",")}`
        : null,
    ].filter(Boolean).join(" · "),
  };
}

/* ------------------------------------------------------------------ *
 * 3. DSML 泄露闭合标签流式自净（统一复用 Layer-0 src/common.js 并保留向后兼容导出）
 * ------------------------------------------------------------------ */

export { sanitizeDsmlArtifacts } from "../common.js";

/* ------------------------------------------------------------------ *
 * 4. 可选 DSH 原生 Cordis 服务安全桥接（缺失任何服务均 0 报错优雅降级）
 * ------------------------------------------------------------------ */

function tryResolve(ctx, name) {
  try {
    if (ctx?.[name]) return ctx[name];
  } catch {}
  if (typeof ctx?.get === "function") {
    try { return ctx.get(name); } catch {}
  }
  return undefined;
}

export function attachOptionalCordisServices(ctx, storeRegistry, disposers = []) {
  const attached = [];

  // 1) dsh-compaction ContextEcho 钩子
  const compaction = tryResolve(ctx, "compaction");
  if (compaction && typeof compaction.onSummary === "function") {
    try {
      const off = compaction.onSummary((payload) => {
        const sid = payload?.sessionId ?? payload?.agent?.session?.id;
        const scoped = sid ? storeRegistry?.findSession?.(sid) : null;
        const echo = buildCompactionContextEcho(scoped?.get?.());
        if (echo) return echo.summaryLine;
      });
      if (typeof off === "function") disposers.push(off);
      attached.push("compaction");
    } catch {}
  }

  // 2) dsh-token-meter 真实 Token / Cache 读数适配器
  const tokenMeter = tryResolve(ctx, "tokenMeter");
  if (tokenMeter && typeof tokenMeter.getSessionUsage === "function") {
    storeRegistry.readTokenUsage = (sessionId) => {
      try { return tokenMeter.getSessionUsage(sessionId) ?? null; } catch { return null; }
    };
    attached.push("tokenMeter");
  }

  // 3) dsh-sandbox-policy worktree 合法写目录授权适配器
  const sandboxPolicy = tryResolve(ctx, "sandboxPolicy");
  if (sandboxPolicy && typeof sandboxPolicy.registerWritableRoot === "function") {
    storeRegistry.authorizeWorktreeRoot = (dir) => {
      try { return sandboxPolicy.registerWritableRoot(dir); } catch { return null; }
    };
    attached.push("sandboxPolicy");
  }

  return { attached };
}

/* ------------------------------------------------------------------ *
 * 5. Conformal Prediction 共形离线自校准（/mentor calibrate over ATIF-v1.8）
 * ------------------------------------------------------------------ */

/**
 * 基于历史 ATIF 轨迹计算无分布假设共形误差上界（Split Conformal / Finite-Sample Bound）：
 *   upperBound = (failures + 1) / (n + 1)
 * 并输出具体可执行的严格度/返工阈值调优建议。
 */
export function calibrateFromAtifTraces(traces = [], { alpha = 0.1 } = {}) {
  const list = Array.isArray(traces) ? traces.filter((t) => t && typeof t === "object") : [];
  const n = list.length;
  if (n === 0) {
    return {
      ok: true,
      sampleCount: 0,
      alpha,
      conformalErrorUpperBound: null,
      conformalUpperErrorBound: null,
      conformalStuckUpperBound: null,
      recommendations: ["尚无历史 ATIF 轨迹，完成至少 1 个任务后再运行 /mentor calibrate。"],
      summary: "尚无历史 ATIF 轨迹，完成至少 1 个任务后再运行 /mentor calibrate。",
    };
  }

  let totalStages = 0;
  let acceptedStages = 0;
  let totalReworks = 0;
  let stuckTasks = 0;
  let waivedTasks = 0;
  let failedTasks = 0;

  for (const t of list) {
    const m = t.final_metrics ?? {};
    totalStages += Number(m.total_stages ?? 0);
    acceptedStages += Number(m.accepted_stages ?? 0);
    totalReworks += Number(m.total_reworks ?? 0);
    if (Number(m.stuck_events ?? 0) > 0) stuckTasks += 1;
    if (Number(m.waived_reviews ?? 0) > 0) waivedTasks += 1;
    const phase = t.phase ?? m.phase ?? null;
    if (phase && phase !== "completed") failedTasks += 1;
  }

  const avgReworkPerStage = totalStages > 0 ? +(totalReworks / totalStages).toFixed(3) : 0;
  // 有限样本共形风险上界：(k + 1) / (n + 1)
  const conformalErrorUpperBound = +((failedTasks + 1) / (n + 1)).toFixed(4);
  const conformalStuckUpperBound = +((stuckTasks + 1) / (n + 1)).toFixed(4);
  const recommendations = [];

  if (avgReworkPerStage > 1.0) {
    recommendations.push(`平均每阶段返工 ${avgReworkPerStage} 次偏高，建议为高风险仓库启用 defaultRigor='strict' 与前置 prechecks。`);
  }
  if (conformalStuckUpperBound > alpha) {
    recommendations.push(`卡死率共形上界 ${(conformalStuckUpperBound * 100).toFixed(1)}% 超过目标 α=${(alpha * 100).toFixed(0)}%，建议保持 enableZeroDeltaGuard 与 SendDMail 分叉启用。`);
  }
  if (waivedTasks > 0) {
    recommendations.push(`历史存在 ${waivedTasks} 个任务使用过人工 waive，建议检查异构 reviewerModel 配置以提升审查稳定性。`);
  }
  if (!recommendations.length) {
    recommendations.push(`各项共形风险上界健康（完成率 ${Math.round(((n - failedTasks) / n) * 100)}%），当前阈值配置最优。`);
  }

  return {
    ok: true,
    sampleCount: n,
    alpha,
    totalStages,
    acceptedStages,
    avgReworkPerStage,
    stuckTasks,
    waivedTasks,
    failedTasks,
    conformalErrorUpperBound,
    conformalStuckUpperBound,
    recommendations,
    summary: `共形校准完成（n=${n}，α=${alpha}）：未完结共形上界 ${(conformalErrorUpperBound * 100).toFixed(1)}%，均返工 ${avgReworkPerStage}/阶段。${recommendations[0]}`,
  };
}
