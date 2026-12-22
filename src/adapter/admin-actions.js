/**
 * dsh-mentor 适配层：查询、人工控制、工作区切换与团队协作动作处理器。
 * 将原 lib/index.js 中 1,311 行巨型 runActionInner 拆解为清晰可读的单职责函数。
 */

import path from "node:path";
import { createHash } from "node:crypto";

import { readEvidenceText } from "../review/evidence-reader.js";
import { collectDependents } from "../plan/dag.js";
import {
  HANDLERS,
  taskRestore,
  beginExclusiveTaskOp,
  endExclusiveTaskOp,
  activeExclusiveTaskOp,
  assertNoExclusiveTaskOp,
  taskRestoreDigest,
} from "../tools/handlers.js";
import { ERR, MentorError } from "../errors.js";
import { recordReviewRead } from "../runtime/checkpoints.js";
import { runtimePayload, aggregateTaskTokenMetrics } from "../runtime/activity.js";
import { setLessonStatus } from "../runtime/lessons.js";
import { captureWorkspaceSnapshot, rollbackToSnapshot } from "../runtime/workspace-diff.js";
import { evaluatePlanRigor, normalizeRigor, RIGOR_TIERS } from "../runtime/rigor.js";
import { VALID_EFFICIENCY_PROFILES, PROFILE_PRESETS } from "../runtime/efficiency-profile.js";
import { analyzePlanAmbiguity } from "../plan/ambiguity-gate.js";
import { setPhase } from "../runtime/phase-writer.js";
import { PHASES } from "../state/machine.js";
import { changeDirection, recordTeamNote, recommendWork, teamAttention, teamContext, updateTeam } from "../runtime/team.js";
import { loadRepoPolicy, mergeMonotonePolicy } from "../runtime/policy-cascade.js";
import { acknowledgeReviewSnapshot } from "./review-queue.js";
import { mentorRuntimeOwners, cancelMentorRuntime } from "./worker-runtime.js";
import { recoverInterrupted } from "./action-guidance.js";

async function handleTaskStatus({ args, store, task, sid, ctx, registry, human, VERSION }) {
  if (args.handoff === true) {
    const t = store.get();
    if (!t) return { ok: true, value: { task: null, handoffOnly: true, handoff: null } };
    const { buildShiftHandoff } = await import("../runtime/handoff-shift.js");
    return { ok: true, value: { taskId: t.id, handoffOnly: true, handoff: buildShiftHandoff(t) } };
  }
  if (args.receipt === true) {
    if (!human && task && sid && sid !== task.mainSessionId) {
      throw new MentorError(ERR.REVIEW_IDENTITY, "独立审查员请按审查协议使用 mentor_task_status 快照与 mentor_evidence_read，不能直接取汇总收据");
    }
    const t = store.get();
    if (!t) return { ok: true, value: { task: null, receiptOnly: true, receipt: null } };
    const { buildVerificationReceipt } = await import("../review/receipt.js");
    const rec = buildVerificationReceipt(t);
    if (!human && rec.markdown.length > 16000) rec.markdown = rec.markdown.slice(0, 16000) + "\n…(truncated)";
    return { ok: true, value: { taskId: t.id, receiptOnly: true, receipt: rec } };
  }
  if (args.passport === true) {
    if (!human) throw new MentorError(ERR.HUMAN_REQUIRED, "导出任务护照只能由人工执行 /mentor passport export 或在面板操作");
    const t = store.get();
    if (!t) return { ok: true, value: { task: null, passportOnly: true, passport: null } };
    const { exportTaskPassport } = await import("../runtime/task-passport.js");
    const exported = await exportTaskPassport({ task: t, stateDir: store.settings?.stateDir ?? "" });
    return { ok: true, value: { taskId: t.id, passportOnly: true, ...exported } };
  }
  if (args.trace === true) {
    if (!human) throw new MentorError(ERR.HUMAN_REQUIRED, "导出 ATIF 轨迹只能由人工执行 /mentor trace 或在面板操作");
    const t = store.get();
    if (!t) return { ok: true, value: { task: null, traceOnly: true, trace: null } };
    const { buildAtifTrace } = await import("../runtime/atif-trace.js");
    const trace = buildAtifTrace(t, {
      pluginVersion: VERSION,
      defaultRigor: store.settings?.defaultRigor,
      metrics: aggregateTaskTokenMetrics(t, registry),
    });
    return { ok: true, value: { taskId: t.id, traceOnly: true, trace } };
  }
  if (args.findingId) return HANDLERS.mentor_task_status(store, args);

  const value = runtimePayload(ctx, store, registry, {
    stageId: args.stageId,
    reportId: args.reportId,
    reviewJobId: args.reviewJobId,
    workerId: args.workerId,
    offset: args.offset,
    maxBytes: args.maxBytes,
    limit: args.limit,
  });
  if (value.taskId && !args.reportId && !args.reviewJobId && !args.workerId) {
    recordReviewRead(store, sid, { stageId: args.stageId, snapshot: value });
  } else if (value.taskId && args.reportId && value.found) {
    recordReviewRead(store, sid, {
      reportRead: args.offset === undefined && args.maxBytes === undefined
        ? { reportId: args.reportId, mode: "full" }
        : { reportId: args.reportId, mode: "chunk", offset: value.offset, nextOffset: value.nextOffset, sha256: value.sha256 ?? null },
    });
  }
  const alerts = (task?.reviewJobs ?? []).filter((j) => j && j.runtimeWarning).map((j) => ({
    reviewJobId: j.id,
    kind: j.kind ?? null,
    stageId: j.stageId ?? null,
    attempt: j.attempt ?? null,
    verdict: j.verdict ?? null,
    at: j.runtimeWarning.at ?? null,
    message: String(j.runtimeWarning.message ?? ""),
  }));
  if (value.taskId && !human && sid === task?.mainSessionId) {
    acknowledgeReviewSnapshot(store, value);
    if (value.team?.attention?.waiting && !args.stageId && !args.reportId && !args.reviewJobId && !args.workerId) {
      value.nextStep = {
        code: "TEAM_WAIT",
        text: value.team.attention.text + "。结束本回合，无需轮询。",
        allowedActions: ["mentor_task_pause", "mentor_task_clear"],
      };
    }
  }
  if (alerts.length) value.alerts = alerts;
  return { ok: true, value };
}

/**
 * 阶段回滚入口（复核 04）：非 dry-run 时登记任务级独占操作，回滚期间排斥
 * 派工 / 换任务 / 换计划（handlers 与 startTeam 入口都会检查并报 E_WORK_PENDING），
 * 避免回滚等待文件快照时任务状态被并发改写，导致「磁盘已回滚但状态没同步」。
 */
async function handleStageRollback(ctx) {
  const { args, task } = ctx ?? {};
  const isDryRun = args?.dryRun === true;
  if (isDryRun || !task?.id) return handleStageRollbackInner(ctx);
  const token = beginExclusiveTaskOp(task.id, "stage-rollback");
  if (!token) {
    const busy = activeExclusiveTaskOp(task.id);
    throw new MentorError(
      ERR.WORK_PENDING,
      "当前任务已有回滚/独占操作在进行，请等待完成后再试",
      { taskId: task.id, exclusiveOp: busy?.kind ?? null, since: busy?.at ?? null },
    );
  }
  try {
    return await handleStageRollbackInner(ctx);
  } finally {
    endExclusiveTaskOp(task.id, token);
  }
}

async function handleStageRollbackInner({ args, store, task, human }) {
  if (!human) throw new MentorError(ERR.HUMAN_REQUIRED, "阶段精准回滚只能由人工执行 /mentor rollback 或在面板确认操作");
  if (!task) throw new MentorError(ERR.NO_TASK, "当前没有任务");
  if (task.enabled === false || ["archived", "completed"].includes(task.phase)) {
    throw new MentorError(ERR.TASK_INACTIVE, "终态或已停用任务不能执行阶段回滚", { phase: task.phase, enabled: task.enabled !== false });
  }
  if (!task.workspaceRoot) throw new MentorError(ERR.WORKSPACE_REQUIRED, "当前任务缺少工作区路径，无法回滚");

  const isDryRun = args.dryRun === true;
  if (!isDryRun) {
    const activeReviews = (task.reviewJobs ?? []).filter((j) => ["queued", "running"].includes(j.status)).map((j) => j.id);
    const runningStages = (task.nodeRuns ?? []).filter((r) => r.status === "running").map((r) => r.stageId);
    if (activeReviews.length || runningStages.length) {
      throw new MentorError(ERR.WORK_PENDING, "当前有审查或阶段仍在运行，请先暂停或等待结束后再回滚", { reviewJobs: activeReviews, runningStages });
    }
  }
  const explicitStage = typeof args.stageId === "string" && args.stageId.trim() ? args.stageId.trim() : null;
  const inferredStage = explicitStage || task.continuation?.stageId || task.nodeRuns?.find((r) => ["rework", "reported", "running"].includes(r.status))?.stageId || null;
  if (!inferredStage && args.allowTaskFallback !== true) {
    throw new MentorError(
      ERR.EVIDENCE_UNKNOWN,
      "未指定回滚阶段且当前没有可推断的活动阶段，拒绝静默回滚整个任务；如确需回滚整任务请显式指定 stageId='__task__' 或附加 --allow-task-fallback",
      { stageId: null, availableCheckpoints: Object.keys(task.stageCheckpoints ?? {}) },
    );
  }
  let stageId = inferredStage || "__task__";
  let targetSnapshot = task.stageCheckpoints?.[stageId] ?? null;
  if (!targetSnapshot?.ok) {
    if (stageId !== "__task__" && args.allowTaskFallback === true && task.stageCheckpoints?.__task__?.ok) {
      stageId = "__task__";
      targetSnapshot = task.stageCheckpoints.__task__;
    } else {
      throw new MentorError(
        ERR.EVIDENCE_UNKNOWN,
        stageId !== "__task__" && task.stageCheckpoints?.__task__?.ok
          ? `找不到阶段 ${stageId} 的专属快照（拒绝静默回滚整任务基线；如确需回滚整任务请显式指定 stageId='__task__' 或附加 --allow-task-fallback）`
          : `找不到阶段 ${stageId} 的可回滚基线快照`,
        { stageId, availableCheckpoints: Object.keys(task.stageCheckpoints ?? {}) },
      );
    }
  }

  // 收集并行兄弟阶段（不属于本次回滚目标、下游后继或上游祖先）的已交付/声明文件，防止单阶段回滚误删并行兄弟产物；
  // 上游祖先阶段（s1 -> s2 回滚 s2 时 s1 是祖先）必须排除，避免串行任务回滚自身阶段被误判为兄弟冲突。
  const collectAncestors = (stagesList, startId) => {
    const byId = new Map((stagesList ?? []).filter((s) => s?.id).map((s) => [s.id, s]));
    const ancestors = new Set();
    const queue = [...(byId.get(startId)?.dependsOn ?? [])];
    while (queue.length > 0) {
      const id = queue.shift();
      if (!id || ancestors.has(id)) continue;
      ancestors.add(id);
      const st = byId.get(id);
      if (Array.isArray(st?.dependsOn)) {
        for (const dep of st.dependsOn) {
          if (dep && !ancestors.has(dep)) queue.push(dep);
        }
      }
    }
    return ancestors;
  };
  const preAffected = stageId === "__task__"
    ? new Set((task.stages ?? []).map((s) => s?.id).filter(Boolean))
    : new Set([stageId, ...collectDependents(task.stages ?? [], stageId)]);
  const ancestors = stageId === "__task__" ? new Set() : collectAncestors(task.stages ?? [], stageId);
  const protectedSiblingFiles = [];
  const unboundedSiblingStages = [];
  const normalizeProtectedKey = (p) => {
    const norm = String(p ?? "").replace(/\\/gu, "/").replace(/^\.\//u, "");
    return process.platform === "win32" ? norm.toLowerCase() : norm;
  };
  if (stageId !== "__task__") {
    // v2.5.1 P2-6：归属以“已验证的助手回执”为准。先按当前文件内容验证各阶段回执指纹，
    // 只有指纹仍匹配的文件才可算作该阶段归属；未知改动不归属任何阶段（仍按 fail-closed 保护）。
    const keyToRel = (raw) => {
      let rel = typeof raw === "string" ? raw : "";
      if (!rel) return "";
      if (path.isAbsolute(rel)) {
        const relFromRoot = path.relative(path.resolve(task.workspaceRoot), path.resolve(rel));
        if (relFromRoot && !relFromRoot.startsWith("..") && !path.isAbsolute(relFromRoot)) rel = relFromRoot;
      }
      return normalizeProtectedKey(rel);
    };
    const digestCache = new Map();
    const currentDigest = (rel) => {
      if (digestCache.has(rel)) return digestCache.get(rel);
      let digest = null;
      try {
        digest = createHash("sha256").update(readEvidenceText(task.workspaceRoot, rel), "utf8").digest("hex");
      } catch {
        digest = null;
      }
      digestCache.set(rel, digest);
      return digest;
    };
    const ownerFilesByStage = new Map();
    for (const run of task.nodeRuns ?? []) {
      if (!run?.stageId || run.status === "pending") continue;
      const report = run.reports?.at(-1);
      if (!report || report.planVersion !== task.planVersion) continue;
      // v2.5.1 P2-5：被退回的旧报告只保留引用证据价值，不再作为当前轮次的写入归属回执。
      const runAttempt = Number.isInteger(run.attempt) ? run.attempt : 1;
      const reportAttempt = Number.isInteger(report.attempt) ? report.attempt : 1;
      if (reportAttempt !== runAttempt) continue;
      const files = new Map();
      const add = (file, textSha256) => {
        const key = keyToRel(file);
        if (!key || files.has(key) || typeof textSha256 !== "string" || !textSha256) return;
        files.set(key, { file, textSha256 });
      };
      for (const f of report.evidenceFiles ?? []) add(f?.file, f?.textSha256);
      for (const binding of report.bindings ?? []) add(binding?.file?.file, binding?.file?.textSha256);
      if (files.size === 0) continue;
      const owner = ownerFilesByStage.get(run.stageId) ?? new Map();
      for (const [key, item] of files) {
        if (!owner.has(key)) owner.set(key, item);
      }
      ownerFilesByStage.set(run.stageId, owner);
    }
    const verifiedOwnerKeys = new Map();
    for (const [sid, files] of ownerFilesByStage) {
      const keys = new Set();
      for (const [key, item] of files) {
        const digest = currentDigest(item.file);
        if (digest && digest === item.textSha256) keys.add(key);
      }
      verifiedOwnerKeys.set(sid, keys);
    }
    const attributedToOtherStage = (key, selfStageId) => {
      for (const [sid, keys] of verifiedOwnerKeys) {
        if (sid !== selfStageId && keys.has(key)) return true;
      }
      return false;
    };

    const runByStage = new Map((task.nodeRuns ?? []).map((r) => [r?.stageId, r]));
    for (const s of task.stages ?? []) {
      if (!s?.id || preAffected.has(s.id) || ancestors.has(s.id)) continue;
      const r = runByStage.get(s.id);
      if (!r || r.status === "pending") continue;
      const audit = task.lastDiffAudits?.[s.id];
      const hasWritePaths = Array.isArray(s.writePaths) && s.writePaths.some((wp) => typeof wp === "string" && wp.trim());
      // 若并行兄弟阶段的差异审计被前 50 文件截断，或缺少审计且未声明 writePaths，无法穷举其产物范围，按 fail-closed 标记未封顶兄弟阶段
      if (audit?.truncatedFiles === true || (!audit && !hasWritePaths)) {
        unboundedSiblingStages.push(s.id);
      }
      const ownKeys = verifiedOwnerKeys.get(s.id) ?? new Set();
      const ownReceiptFiles = ownerFilesByStage.get(s.id);
      for (const key of ownKeys) {
        const item = ownReceiptFiles?.get(key);
        if (item) protectedSiblingFiles.push(item.file);
      }
      for (const f of audit?.changedFiles ?? []) {
        const p = typeof f === "string" ? f : f?.path;
        if (!p) continue;
        const key = normalizeProtectedKey(p);
        if (ownKeys.has(key)) {
          protectedSiblingFiles.push(p);
          continue;
        }
        // v2.5.1 P1-2：历史归属（audit.attributedElsewhere）只能作提示，不能单独排除兄弟保护；
        // 只有当前文件内容仍与有效回执（当前轮次报告）指纹一致时才可排除，否则按未知改动纳入保护。
        if (attributedToOtherStage(key, s.id)) continue;
        // 未知改动（无回执归属）或历史归属已失效都不忽略，仍纳入兄弟保护
        protectedSiblingFiles.push(p);
      }
      for (const wp of Array.isArray(s.writePaths) ? s.writePaths : []) {
        if (typeof wp === "string" && wp.trim()) protectedSiblingFiles.push(wp.trim());
      }
    }
  }

  // 复核 04：进入回滚时的任务版本指纹（id/planVersion/phase/revision/内容摘要），
  // 写盘前复核与写盘后状态写回都以它为准，绝不凭「入口查过一次在途工作」就假设没变。
  const entryDigest = taskRestoreDigest(task);
  const preWriteCheck = () => {
    const curNow = store.get();
    if (!curNow || curNow.id !== task.id) {
      return { ok: false, reason: "task-changed", message: "回滚等待期间任务已切换，已中止回滚且未改动磁盘" };
    }
    if (curNow.planVersion !== task.planVersion) {
      return { ok: false, reason: "plan-changed", message: `回滚等待期间计划版本已变化（${task.planVersion ?? 0}→${curNow.planVersion ?? 0}），已中止回滚且未改动磁盘` };
    }
    if (["archived", "completed"].includes(curNow.phase) || curNow.enabled === false) {
      return { ok: false, reason: "task-terminal", message: `回滚等待期间任务已进入终态或停用（phase=${curNow.phase}），已中止回滚且未改动磁盘` };
    }
    if ((curNow.reviewJobs ?? []).some((j) => ["queued", "running"].includes(j.status)) ||
        (curNow.nodeRuns ?? []).some((r) => r.status === "running")) {
      return { ok: false, reason: "work-pending", message: "回滚等待期间出现新的在途审查/阶段，已中止回滚且未改动磁盘" };
    }
    if (taskRestoreDigest(curNow) !== entryDigest) {
      return { ok: false, reason: "task-changed", message: "回滚等待期间任务状态已被并发更新，已中止回滚且未改动磁盘" };
    }
    return { ok: true };
  };
  const currentSnapshot = stageId !== "__task__" ? (task.lastDiffAudits?.[stageId]?.currentSnapshot ?? null) : null;
  const rb = await rollbackToSnapshot({
    workspaceRoot: task.workspaceRoot,
    stateDir: store.settings?.stateDir ?? "",
    taskId: task.id,
    targetSnapshot,
    currentSnapshot,
    dryRun: isDryRun,
    force: args.force === true,
    expectedPreviewToken: typeof args.previewToken === "string" ? args.previewToken : null,
    protectedSiblingFiles,
    unboundedSiblingStages,
    allowSiblingOverwrite: args.allowSiblingOverwrite === true,
    policyIgnorePaths: Array.isArray(task.repoPolicy?.ignorePaths) ? task.repoPolicy.ignorePaths : null,
    beforeWrite: isDryRun ? null : preWriteCheck,
  });
  const hasPartialMutation = Boolean(!rb.ok && !isDryRun && (rb.partialMutation || rb.restoredFiles?.length || rb.deletedFiles?.length));
  if (!rb.ok && !hasPartialMutation) {
    return { ok: false, code: "E_ROLLBACK_BLOCKED", message: rb.message || "回滚受阻", details: rb };
  }

  // 复核 04：磁盘已变之后的写回状态必须「核对版本 → 写入 → 等 flushStrict →
  // 核对确实成功」。任务 ID / 计划版本 / 终态变化或写回失败都不能再当成功返回，
  // 而是返回 E_ROLLBACK_PARTIAL（磁盘已变、状态未保存）+ 恢复信息。
  let stateSync = null;
  if (!rb.dryRun) {
    const cur = store.get();
    stateSync = {
      applied: false,
      flushed: false,
      reason: null,
      error: null,
      taskId: cur?.id ?? null,
      planVersion: cur?.planVersion ?? null,
      phase: cur?.phase ?? null,
      entryTaskId: task.id,
      entryPlanVersion: task.planVersion ?? null,
      entryPhase: task.phase ?? null,
    };
    if (!cur || cur.id !== task.id) stateSync.reason = "task-changed";
    else if (cur.planVersion !== task.planVersion) stateSync.reason = "plan-changed";
    else if (["archived", "completed"].includes(cur.phase) || cur.enabled === false) stateSync.reason = "task-terminal";
    if (!stateSync.reason) {
      const affected = stageId === "__task__"
        ? new Set((cur.nodeRuns ?? []).map((r) => r?.stageId).filter(Boolean))
        : new Set([stageId, ...collectDependents(cur.stages ?? [], stageId)]);
      const partialNote = hasPartialMutation ? `partial-rollback-incomplete: ${rb.message || rb.reason}` : null;
      const nextRuns = (cur.nodeRuns ?? []).map((r) => {
        if (!r || !affected.has(r.stageId) || r.status === "pending") return r;
        const nextRun = {
          ...r,
          status: "rework",
          attempt: Math.max(1, (r.attempt ?? 0) + 1),
          batchId: null,
          workerSessionId: null,
          workerStatus: null,
          failedReason: partialNote,
        };
        delete nextRun.lastDiffAudit;
        return nextRun;
      });
      const nextDiffAudits = { ...(cur.lastDiffAudits ?? {}) };
      for (const id of stageId === "__task__" ? Object.keys(nextDiffAudits) : affected) delete nextDiffAudits[id];
      // 同步失效下游阶段的过期快照、气闸补丁与 waveTreeSha，避免重做后下游仍锚定在被丢弃的旧快照上
      const nextCheckpoints = { ...(cur.stageCheckpoints ?? {}) };
      for (const id of stageId === "__task__" ? Object.keys(nextCheckpoints) : affected) {
        if (id !== "__task__" && id !== stageId) delete nextCheckpoints[id];
      }
      const nextAirlocks = stageId === "__task__" ? {} : { ...(cur.airlockPatches ?? {}) };
      if (stageId !== "__task__") {
        for (const id of affected) delete nextAirlocks[id];
      }
      const clearCheckpoint = cur.pendingCheckpoint && (stageId === "__task__" || cur.pendingCheckpoint.kind === "completion" || affected.has(cur.pendingCheckpoint.stageId));
      const clearContinuation = cur.continuation && (stageId === "__task__" || affected.has(cur.continuation.stageId));
      const rollbacks = [
        ...(cur.rollbackHistory ?? []),
        {
          at: Date.now(),
          stageId,
          affectedStages: [...affected],
          targetSnapshotId: rb.targetSnapshotId,
          partial: hasPartialMutation,
          restoredFiles: rb.restoredFiles ?? [],
          failedRestores: rb.failedRestores ?? [],
          deletedFiles: rb.deletedFiles ?? [],
          failedDeletes: rb.failedDeletes ?? [],
          skippedFiles: rb.skippedFiles ?? [],
        },
      ].slice(-20);
      const patch = {
        nodeRuns: nextRuns,
        lastDiffAudits: nextDiffAudits,
        stageCheckpoints: nextCheckpoints,
        airlockPatches: nextAirlocks,
        waveTreeSha: null,
        ...(cur.team?.completionRequestedVersion != null ? { team: { ...cur.team, completionRequestedVersion: null } } : {}),
        ...(clearCheckpoint ? { pendingCheckpoint: null } : {}),
        ...(clearContinuation ? { continuation: null } : {}),
        rollbackHistory: rollbacks,
        revision: cur.revision + 1,
        updatedAt: Date.now(),
      };
      try {
        if (clearCheckpoint && cur.phase === PHASES.REVIEWING) setPhase(store, PHASES.ACTIVE, patch);
        else store.set({ ...cur, ...patch });
        stateSync.applied = true;
        // 写回必须等 flushStrict：只改内存不算状态同步完成（常规写回原来不等待 flushStrict）
        try {
          if (typeof store.flushStrict === "function") await store.flushStrict();
          else await store.flush?.();
          stateSync.flushed = true;
        } catch (flushErr) {
          stateSync.reason = "state-flush-failed";
          stateSync.error = String(flushErr?.message ?? flushErr);
        }
      } catch (stateErr) {
        stateSync.reason = "state-write-failed";
        stateSync.error = String(stateErr?.message ?? stateErr);
      }
    }
    if (!stateSync.applied || !stateSync.flushed) {
      const curAfter = store.get();
      const stateReason = stateSync.reason ?? "state-sync-unknown";
      return {
        ok: false,
        code: "E_ROLLBACK_PARTIAL",
        message: rb.ok
          ? `工作区文件已按快照回滚，但任务状态未能同步保存（${stateReason}${stateSync.error ? `：${stateSync.error}` : ""}）；请勿按“已回滚”继续推进，重启后可能丢失回滚记录`
          : `回滚部分失败且任务状态未能同步保存（${stateReason}${stateSync.error ? `：${stateSync.error}` : ""}）：${rb.message || rb.reason || "未知原因"}`,
        details: {
          ...rb,
          stateSynced: false,
          stateSync,
          recovery: {
            diskChanged: Boolean(rb.ok || hasPartialMutation),
            stateSaved: false,
            taskId: task.id,
            entry: { phase: task.phase ?? null, planVersion: task.planVersion ?? null, revision: task.revision ?? null },
            current: {
              taskId: curAfter?.id ?? null,
              phase: curAfter?.phase ?? null,
              planVersion: curAfter?.planVersion ?? null,
              revision: curAfter?.revision ?? null,
            },
            restoredFiles: rb.restoredFiles ?? [],
            deletedFiles: rb.deletedFiles ?? [],
            failedRestores: rb.failedRestores ?? [],
            failedDeletes: rb.failedDeletes ?? [],
            nextActions: [
              "mentor_task_status 核对当前任务与阶段状态（回滚记录可能未保存）",
              "受影响阶段可能需要手动置为 rework 后重报",
              "修复状态文件写入问题后再重试回滚",
            ],
          },
        },
      };
    }
  }
  if (hasPartialMutation) {
    return { ok: false, code: "E_ROLLBACK_PARTIAL", message: rb.message || "回滚部分失败，受影响阶段已置为 rework", details: { ...rb, stateSynced: true, stateSync } };
  }
  return { ok: true, value: { taskId: task.id, stageId, ...rb, ...(stateSync ? { stateSynced: true, stateFlushed: stateSync.flushed } : {}) } };
}

async function handleWorkspaceSet({ args, store, task }) {
  if (!task || task.enabled === false || ["archived", "completed", "paused"].includes(task.phase)) {
    throw new MentorError(ERR.TASK_INACTIVE, "当前任务不能更换目录", { phase: task?.phase ?? null, enabled: task?.enabled !== false });
  }
  // 复核 04：回滚/导入等独占临界区期间排斥更换工作区（换任务/换计划相关）
  assertNoExclusiveTaskOp(task.id, "更换工作区");
  if ((task.reviewJobs ?? []).some((j) => ["running", "queued"].includes(j.status)) || (task.nodeRuns ?? []).some((r) => r.status === "running")) {
    throw new MentorError(ERR.WORK_PENDING, "请先等待在途工作结束", {
      reviewJobs: (task.reviewJobs ?? []).filter((j) => ["queued", "running"].includes(j.status)).map((j) => j.id),
      runningStages: (task.nodeRuns ?? []).filter((r) => r.status === "running").map((r) => r.stageId),
    });
  }
  if (typeof args.workspaceRoot !== "string" || !path.isAbsolute(args.workspaceRoot)) {
    throw new MentorError(ERR.WORKSPACE_REQUIRED, "需要绝对项目目录", { received: args.workspaceRoot ?? null });
  }
  const nextRoot = path.resolve(args.workspaceRoot);
  const prevRootNorm = task.workspaceRoot ? path.resolve(task.workspaceRoot) : "";
  const samePath = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
  const workspaceChanged = !samePath(nextRoot, prevRootNorm);
  const baseRevision = task.revision ?? 0;
  const basePlanVersion = task.planVersion ?? null;
  const baseApprovedPlanVersion = task.approvedPlanVersion ?? null;
  // 切换项目会丢弃全部阶段快照与审计；任何已验收/已提交报告都不能被带入新目录
  const hasAcceptedWork = (t) => (t?.nodeRuns ?? []).some((r) => r && (r.status === "accepted" || r.reports?.length));
  const switchBlockedByWork = (t, policy) =>
    Boolean(prevRootNorm) && (hasAcceptedWork(t) || Boolean(t?.approvedPlanVersion && policy?.requireApproval));

  let nextCheckpoints = task.stageCheckpoints;
  let loadedPol = null;
  if (workspaceChanged) {
    nextCheckpoints = {};
    const pol = await loadRepoPolicy(nextRoot);
    const policy = mergeMonotonePolicy(task.repoPolicy, pol.policy);
    if (switchBlockedByWork(task, policy)) {
      throw new MentorError(ERR.ILLEGAL_TRANSITION, "已有阶段报告或需重新审批，不能沿用原任务切换项目，请在新目录创建任务");
    }
    const baseSnap = store.settings?.enableDiffAudit !== false
      ? await captureWorkspaceSnapshot({ workspaceRoot: nextRoot, stateDir: store.settings?.stateDir ?? "",
          taskId: task.id, ignorePaths: policy?.ignorePaths ?? [], pin: true })
      : null;
    if (baseSnap?.ok) nextCheckpoints = { __task__: baseSnap };
    loadedPol = pol;
  }

  const latestWsTask = store.get();
  if (!latestWsTask || latestWsTask.id !== task.id || latestWsTask.enabled === false || ["archived", "completed", "paused"].includes(latestWsTask.phase)) {
    throw new MentorError(ERR.TASK_INACTIVE, "任务状态在切换工作区期间已变化");
  }
  const latestPrevNorm = latestWsTask.workspaceRoot ? path.resolve(latestWsTask.workspaceRoot) : "";
  if (!samePath(latestPrevNorm, prevRootNorm) ||
      (latestWsTask.reviewJobs ?? []).some((j) => ["running", "queued"].includes(j.status)) ||
      (latestWsTask.nodeRuns ?? []).some((r) => r.status === "running")) {
    throw new MentorError(ERR.WORK_PENDING, "切换工作区期间出现并发修改或在途工作，请重试");
  }
  // 等待策略读取与基线快照期间任务可能已完成阶段或已提交新报告：提交前按最新状态重做完整判定
  if (workspaceChanged && prevRootNorm) {
    const latestMergedPolicy = loadedPol?.found && loadedPol.policy
      ? mergeMonotonePolicy(latestWsTask.repoPolicy ?? null, loadedPol.policy)
      : (latestWsTask.repoPolicy ?? null);
    if (switchBlockedByWork(latestWsTask, latestMergedPolicy)) {
      throw new MentorError(ERR.ILLEGAL_TRANSITION, "已有阶段报告或需重新审批，不能沿用原任务切换项目，请在新目录创建任务");
    }
  }
  // 阶段/计划版本或批准版本在等待期间变化时，快照与后续补丁都基于过期判定，必须放弃本次切换
  if ((latestWsTask.revision ?? 0) !== baseRevision ||
      (latestWsTask.planVersion ?? null) !== basePlanVersion ||
      (latestWsTask.approvedPlanVersion ?? null) !== baseApprovedPlanVersion) {
    throw new MentorError(ERR.WORK_PENDING, "切换工作区期间任务状态或计划版本已更新，请重新读取状态后重试", {
      expectedRevision: baseRevision,
      currentRevision: latestWsTask.revision ?? null,
      expectedPlanVersion: basePlanVersion,
      currentPlanVersion: latestWsTask.planVersion ?? null,
    });
  }

  const policyPatch = {};
  if (workspaceChanged && loadedPol?.found && loadedPol.policy) {
    const mergedPol = mergeMonotonePolicy(latestWsTask.repoPolicy ?? null, loadedPol.policy);
    policyPatch.repoPolicy = mergedPol;
    policyPatch.repoPolicySha256 = loadedPol.sha256;
    if (mergedPol.requireApproval) policyPatch.requireApproval = true;
    if (mergedPol.minRigor) {
      policyPatch.rigor = evaluatePlanRigor({
        requested: latestWsTask.rigor?.requested ?? null,
        defaultRigor: store.settings?.defaultRigor ?? RIGOR_TIERS.STANDARD,
        currentTier: latestWsTask.rigor?.tier ?? null,
        minRigor: mergedPol.minRigor,
        userExplicit: latestWsTask.rigor?.userExplicit === true,
        stages: latestWsTask.stages ?? [],
        criteria: latestWsTask.criteria ?? [],
        objective: latestWsTask.objective ?? "",
      });
    }
  }
  const cleanedRuns = workspaceChanged
    ? (latestWsTask.nodeRuns ?? []).map((r) => {
        if (!r || !("lastDiffAudit" in r)) return r;
        const { lastDiffAudit: _drop, ...rest } = r;
        return rest;
      })
    : latestWsTask.nodeRuns;

  store.set({
    ...latestWsTask,
    workspaceRoot: nextRoot,
    workspaceChangedAt: workspaceChanged ? Date.now() : latestWsTask.workspaceChangedAt,
    ...(workspaceChanged ? {
      stageCheckpoints: nextCheckpoints,
      lastDiffAudits: {},
      nodeRuns: cleanedRuns,
      waveTreeSha: null,
      airlockPatches: {},
      suggestedPrechecks: [],
      trustBatterySnapshot: null,
    } : {}),
    ...policyPatch,
    revision: latestWsTask.revision + 1,
    updatedAt: Date.now(),
  });
  return {
    ok: true,
    value: {
      taskId: latestWsTask.id,
      workspaceRoot: store.get().workspaceRoot,
      ...(nextCheckpoints?.__task__?.ok ? { baselineSnapshotId: nextCheckpoints.__task__.id } : {}),
      ...(policyPatch.repoPolicy ? { repoPolicyLoaded: true } : {}),
      ...(policyPatch.rigor ? { rigor: policyPatch.rigor } : {}),
    },
  };
}

export function createAdminActions({ VERSION, startTeam, deliverTeamNote, continueMain }) {
  function tryHandlePreAuthAction(name, args, { store, task, sid, exec, registry, ctx, cfg, human }) {
    if (name === "mentor_session_takeover") {
      if (!human) throw new MentorError(ERR.HUMAN_REQUIRED, "跨会话接班只能由人工执行 /mentor takeover <taskId>");
      let source = store;
      if (args.taskId) {
        const matched = registry.all().find((s) => s.get()?.id === args.taskId);
        if (!matched) {
          throw new MentorError(ERR.TASK_MISMATCH, `未找到要接班的任务：${args.taskId}`, {
            requestedTaskId: args.taskId,
            currentTaskId: task?.id ?? null,
          });
        }
        source = matched;
      }
      return import("../runtime/handoff-shift.js").then(({ takeoverTaskSession }) => takeoverTaskSession({
        registry,
        sourceStore: source,
        targetSessionId: args.targetSessionId || sid,
        reason: args.reason,
        cancelSourceRuntime: async (srcStore, tid, reason) => {
          const outcome = await cancelMentorRuntime(srcStore, tid, reason);
          // 复核 02：取消失败（abort 抛错 / dispose 超时）不能继续交接，否则旧执行者还可能在跑
          if (outcome && outcome.ok === false) {
            throw new MentorError(
              ERR.WORK_PENDING,
              `取消原会话运行失败，已中止交接并保留原归属：${outcome.error ?? "未能确认执行者已停止"}`,
              { taskId: tid ?? null, runtimeCancel: outcome },
            );
          }
          recoverInterrupted(srcStore, "任务已交接至新会话");
          return outcome;
        },
      }));
    }
    if (args.taskId && args.taskId !== task?.id) {
      throw new MentorError(ERR.TASK_MISMATCH, `任务与当前会话不匹配：请求 ${args.taskId}，当前 ${task?.id ?? "（无任务）"}`, {
        requestedTaskId: args.taskId,
        currentTaskId: task?.id ?? null,
        multiTask: false,
      });
    }
    if (name === "mentor_work_mode") {
      return (async () => {
        const recommendation = recommendWork(args, cfg.maxParallelNodes);
        const workClass = args.workClass ?? task?.workClass;
        const current = task ?? { workspaceRoot: args.workspaceRoot ?? exec?.agent?.session?.header?.cwd };
        const history = await registry.calibration?.(current, workClass, args.stages?.length);
        if (history?.preferred === "serial" && recommendation.mode === "team") {
          return {
            ok: true,
            value: {
              mode: args.requiresIndependentReview ? "supervised" : "direct",
              history,
              next: "同项目同类工作中，串行方案的实测耗时更短且返工和人工介入未增加。按已有验收要求处理。",
            },
          };
        }
        return { ok: true, value: { ...recommendation, ...(history ? { history } : {}) } };
      })();
    }
    if (name === "mentor_task_status") {
      return handleTaskStatus({ args, store, task, sid, ctx, registry, human, VERSION });
    }
    if (name === "mentor_finding_close" && !human) {
      throw new MentorError(ERR.HUMAN_REQUIRED, "强制关闭问题只能由人工执行 /mentor close <问题编号> <理由>");
    }
    if (name === "mentor_task_restore") {
      if (!human) throw new MentorError(ERR.HUMAN_REQUIRED, "撤销归档只能由人工执行 /mentor restore 或在面板点击「撤销」");
      return taskRestore(store, args);
    }
    if (name === "mentor_lesson_accept" || name === "mentor_lesson_dismiss") {
      if (!human) throw new MentorError(ERR.HUMAN_REQUIRED, "采纳或忽略项目经验只能由人工在面板操作");
      if (!cfg.stateDir) throw new MentorError(ERR.INVALID_INPUT, "当前未启用持久化状态目录，无法更新项目经验");
      return setLessonStatus(cfg.stateDir, {
        fingerprint: args.fingerprint,
        status: name === "mentor_lesson_accept" ? "accepted" : "dismissed",
        workspaceRoot: task?.workspaceRoot,
        fileMatch: args.fileMatch ?? null,
      });
    }
    if (name === "mentor_clarify_answer") {
      if (!human) throw new MentorError(ERR.HUMAN_REQUIRED, "回答前置澄清问题只能由人工执行 /mentor clarify 或在面板操作");
      if (!task) throw new MentorError(ERR.NO_TASK, "当前没有任务");
      if (["archived", "completed"].includes(task.phase)) throw new MentorError(ERR.TASK_INACTIVE, "终态任务不能再补充澄清");
      const qid = typeof args.questionId === "string" ? args.questionId.trim() : "";
      const answer = typeof args.answer === "string" ? args.answer.trim() : "";
      if (!qid || !answer) throw new MentorError(ERR.INVALID_INPUT, "需要提供 questionId 与 answer");
      const nextClarifications = [...(task.clarifications ?? []).filter((c) => c?.id !== qid), { id: qid, answer, at: Date.now() }];
      const nextReport = analyzePlanAmbiguity({
        objective: task.objective ?? "",
        stages: task.stages ?? [],
        criteria: task.criteria ?? [],
        clarifications: nextClarifications,
      });
      store.set({ ...task, clarifications: nextClarifications, ambiguityReport: nextReport, revision: task.revision + 1, updatedAt: Date.now() });
      return { ok: true, value: { taskId: task.id, clarifications: nextClarifications, ambiguityReport: nextReport, revision: store.get().revision } };
    }
    if (name === "mentor_receipt_build") {
      if (!human && task && sid && sid !== task.mainSessionId) {
        throw new MentorError(ERR.REVIEW_IDENTITY, "独立审查员不能直接拉取整任务验证收据，请按审查协议取证");
      }
      if (!task) throw new MentorError(ERR.NO_TASK, "当前没有任务");
      return import("../review/receipt.js").then(({ buildVerificationReceipt }) => ({ ok: true, value: buildVerificationReceipt(task) }));
    }
    if (name === "mentor_passport_export") {
      if (!human) throw new MentorError(ERR.HUMAN_REQUIRED, "导出任务护照只能由人工触发");
      if (!task) throw new MentorError(ERR.NO_TASK, "当前没有任务");
      return import("../runtime/task-passport.js")
        .then(({ exportTaskPassport }) => exportTaskPassport({ task, stateDir: store.settings?.stateDir ?? "" }))
        .then((exported) =>
          exported.ok ? { ok: true, value: exported } : { ok: false, code: "E_PASSPORT_EXPORT", message: exported.message || "导出护照失败", details: exported });
    }
    if (name === "mentor_trace_export") {
      if (!human) throw new MentorError(ERR.HUMAN_REQUIRED, "导出 ATIF 轨迹只能由人工触发");
      if (!task) throw new MentorError(ERR.NO_TASK, "当前没有任务");
      return import("../runtime/atif-trace.js")
        .then(({ exportAtifTrace }) => exportAtifTrace(store.settings?.stateDir ?? "", task, { pluginVersion: VERSION, defaultRigor: store.settings?.defaultRigor }))
        .then((exported) => ({
          ok: true,
          value: { taskId: task.id, persisted: exported.persisted, file: exported.file, metrics: exported.trace.final_metrics, schemaVersion: exported.trace.schema_version },
        }));
    }
    if (name === "mentor_rigor_set") {
      if (!human) throw new MentorError(ERR.HUMAN_REQUIRED, "调整严格度只能由人工执行 /mentor rigor <express|standard|strict> 或在面板操作");
      if (!task) throw new MentorError(ERR.NO_TASK, "当前没有任务");
      if (["archived", "completed"].includes(task.phase)) throw new MentorError(ERR.TASK_INACTIVE, "终态任务不能调整严格度");
      const targetTier = normalizeRigor(args.rigor, "");
      if (!["express", "standard", "strict"].includes(String(args.rigor ?? "").trim().toLowerCase())) {
        throw new MentorError(ERR.ILLEGAL_TRANSITION, "严格度只接受 express / standard / strict", { received: args.rigor ?? null });
      }
      const nextRigor = evaluatePlanRigor({
        requested: targetTier,
        defaultRigor: store.settings?.defaultRigor ?? RIGOR_TIERS.STANDARD,
        minRigor: task.repoPolicy?.minRigor ?? null,
        userExplicit: true,
        stages: task.stages ?? [],
        criteria: task.criteria ?? [],
        objective: task.objective ?? "",
      });
      store.set({ ...task, rigor: nextRigor, revision: task.revision + 1, updatedAt: Date.now() });
      return { ok: true, value: { taskId: task.id, rigor: nextRigor, revision: store.get().revision } };
    }
    if (name === "mentor_profile_set") {
      if (!human) throw new MentorError(ERR.HUMAN_REQUIRED, "切换效率档位只能由人工执行 /mentor profile <balanced|turbo|strict> 或在面板点击");
      const rawProf = String(args.profile ?? "").trim().toLowerCase();
      if (!VALID_EFFICIENCY_PROFILES.includes(rawProf)) {
        throw new MentorError(ERR.ILLEGAL_TRANSITION, "效率档位只接受 balanced / turbo / strict", { received: args.profile ?? null });
      }
      const preset = PROFILE_PRESETS[rawProf];
      const nextSettings = Object.freeze({ ...(store.settings ?? cfg), efficiencyProfile: rawProf, ...preset });
      try { store.settings = nextSettings; } catch {}
      if (task && !["archived", "completed"].includes(task.phase)) {
        const nextRigor = evaluatePlanRigor({
          requested: preset.defaultRigor,
          defaultRigor: preset.defaultRigor,
          minRigor: task.repoPolicy?.minRigor ?? null,
          userExplicit: true,
          stages: task.stages ?? [],
          criteria: task.criteria ?? [],
          objective: task.objective ?? "",
        });
        const autoTeam = rawProf === "turbo" && task.contractPlan?.autoParallelEligible && !task.team?.enabled
          ? { team: { ...(task.team ?? {}), enabled: true, mode: "auto-wave" } }
          : {};
        store.set({ ...task, efficiencyProfile: rawProf, rigor: nextRigor, ...autoTeam, revision: task.revision + 1, updatedAt: Date.now() });
        return { ok: true, value: { taskId: task.id, efficiencyProfile: rawProf, rigor: nextRigor, preset, revision: store.get().revision } };
      }
      return { ok: true, value: { taskId: task?.id ?? null, efficiencyProfile: rawProf, preset } };
    }
    if (name === "mentor_stage_rollback") {
      return handleStageRollback({ args, store, task, human });
    }
    return null;
  }

  function tryHandleMainOnlyAction(name, args, { store, task, sid, exec, registry, ctx, human }) {
    if (name === "mentor_team_context") {
      if (!task || (!human && sid !== task.mainSessionId)) throw new MentorError(ERR.REVIEW_IDENTITY, "只有本任务主会话可查询项目经验");
      const stageDef = args.stageId ? (task.stages ?? []).find((s) => s && s.id === args.stageId) : null;
      const touchedPaths = Array.isArray(stageDef?.writePaths) && stageDef.writePaths.length ? stageDef.writePaths : null;
      return Promise.resolve(registry.lessons?.(task, args.query, { touchedPaths }) ?? []).then((lessons) => ({
        ok: true,
        value: { ...teamContext(task, args.stageId), lessons },
      }));
    }
    if (name === "mentor_team_start") {
      if (!task || task.enabled === false || ["archived", "completed", "paused"].includes(task.phase)) throw new MentorError(ERR.TASK_INACTIVE, "请先创建或恢复任务");
      const mode = args.mode ?? task.team?.mode ?? "team";
      if (!["team", "diagnosis"].includes(mode)) throw new MentorError(ERR.ILLEGAL_TRANSITION, "工作方式必须是 team 或 diagnosis");
      updateTeam(store, { enabled: true, mode, issue: null });
      const started = startTeam(ctx, store, exec?.agent);
      const attention = teamAttention(store.get());
      if (!human && attention?.waiting) exec?.concludeTurn?.();
      return { ok: true, value: { taskId: task.id, mode, started, attention } };
    }
    if (name === "mentor_team_direction") {
      const change = changeDirection(store, args);
      if (human && Number.isInteger(task.humanInterventions)) store.set({ ...store.get(), humanInterventions: task.humanInterventions + 1 });
      if (change.running) {
        const owner = [...(mentorRuntimeOwners.get(store)?.values() ?? [])].find((item) => item.taskId === task.id && item.stageId === args.stageId);
        owner?.controller.abort(new Error("team-direction-changed"));
      }
      const started = startTeam(ctx, store, exec?.agent);
      return { ok: true, value: { taskId: task.id, stageId: args.stageId, ...change.entry, started } };
    }
    if (name === "mentor_team_note") {
      if (!task || task.enabled === false || ["archived", "completed", "paused"].includes(task.phase)) throw new MentorError(ERR.TASK_INACTIVE, "当前不能发布协作信息");
      const note = recordTeamNote(store, args);
      deliverTeamNote(store, note);
      const started = note.kind === "hypothesis" || note.hypothesisId ? startTeam(ctx, store, exec?.agent) : [];
      return { ok: true, value: { ...note, started } };
    }
    if (name === "mentor_workspace_set") {
      return handleWorkspaceSet({ args, store, task });
    }
    if (name === "mentor_task_continue") {
      if (task && task.enabled !== false && !["paused", "archived", "completed"].includes(task.phase)) {
        store.set({ ...task, continuation: { status: "requested", at: Date.now() } });
      }
      const started = startTeam(ctx, store, exec?.agent);
      if (started.length) return { ok: true, value: { queued: true, started } };
      return continueMain(ctx, store, "用户请求继续任务").then((value) => ({ ok: true, value }));
    }
    return null;
  }

  return { tryHandlePreAuthAction, tryHandleMainOnlyAction };
}
