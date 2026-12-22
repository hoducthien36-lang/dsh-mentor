import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile as readFileBytes, stat as statFile } from "node:fs/promises";
import path from "node:path";
import { verificationPoint } from "../plan/dag.js";
import { evidenceImpact, changedBindings, findRecheckLoop, reopenEvidence } from "../review/criterion-evidence.js";
import { HANDLERS } from "../tools/handlers.js";
import { createFinding, createReview, closeFinding, findingById, prepareReviewFindings } from "../review/review.js";
import { reviewableReports, readEvidenceText, isSensitivePath } from "../review/evidence-reader.js";
import { ERR, MentorError } from "../errors.js";
import { PHASES, allowedNext, transition, checkCompletionReadiness } from "../state/machine.js";
import { latestReviewJob, isRetryableReview } from "../review/job-scope.js";
import { setPhase } from "./phase-writer.js";
import { hashLineBase36 } from "./hashline.js";
import { COMPLETION_FUSION_MODES, normalizeCompletionFusionMode } from "./efficiency-profile.js";
import { hasModifiedExportedSignature, capNarrativeForReviewer } from "./verification-intel.js";
import { computeParallelism } from "../plan/parallelism.js";

const fail = (code, message, details = {}) => { throw new MentorError(code, message, details); };
const active = (task) => task && task.enabled !== false && !["paused", "archived", "completed"].includes(task.phase);

export function requestCheckpoint(store, kind, evidence = "") {
  const task = store.get();
  if (!active(task)) fail(ERR.TASK_INACTIVE, "任务已暂停、关闭或结束，不能启动审查");
  if (!["plan", "completion"].includes(kind)) fail(ERR.REVIEW_SCOPE, "未知检查点");
  if ((task.reviewJobs ?? []).some(j => ["queued", "running"].includes(j.status))) {
    fail(ERR.REVIEW_PENDING, "仍有审查进行中，完成后再提交此检查点");
  }
  if ((task.nodeRuns ?? []).some(r => ["running", "awaiting-integration"].includes(r.status))) {
    fail(ERR.WORK_PENDING, "先完成在途工作和集成，再提交检查点");
  }
  if (kind === "completion") {
    if (!task.stages?.length || task.stages.some(s => !task.nodeRuns.some(r => r.stageId === s.id && r.status === "accepted"))) {
      fail(ERR.STAGE_NOT_ACCEPTED, "整体验收前必须先完成所有阶段验收");
    }
    const changes = evidenceImpact(task, undefined, {fingerprint:true});
    if (changes.length) {
      const loop = findRecheckLoop(task, changes);
      if (loop.loop) {
        fail(ERR.EVIDENCE_MISMATCH, "同一文件的自动返工已重复触发，已停止自动重开以避免死循环；请人工核对计划依赖与写域",
          { changes, loopDetected: true, repeated: loop.repeated, priorRecheckIds: loop.priorRecheckIds });
      }
      const receipt = reopenEvidence(store, changes);
      fail(ERR.EVIDENCE_MISMATCH, "已重新打开证据变化的阶段及其依赖，请按 recheck 核对受影响的验收项", {changes, recheckId:receipt.id, reopened:true});
    }
    if (typeof evidence !== "string" || !evidence.trim()) fail(ERR.EVIDENCE_REQUIRED, "请提供整体交付物、结果与限制，不能仅列出阶段已通过");
  }
  const stageId = kind === "plan" ? "__plan__" : "__completion__";
  const checkpoint = { kind, stageId, attempt: task.planVersion, planVersion: task.planVersion, evidence, requestedAt: Date.now() };
  // 2026-11-09（T1 契约）：检查点不再替状态机做决定。
  //
  // 计划审查过去是在这里把 phase 直接写成 "reviewing"，而转移表里
  // awaiting-approval → reviewing 根本不存在 —— 于是每次 plan_submit 都造一条非法边，
  // 判 revise 时写回 planning（reviewing → planning）又造一条。
  // 现在：计划审查只在 planning 下提出，**不改 phase**，只挂 pendingCheckpoint；
  // 审查通过/打回时由 applyBoundReview 走 planning→awaiting-approval / active（合法边）。
  if (kind === "plan") {
    if (task.phase !== PHASES.PLANNING) {
      fail(ERR.ILLEGAL_TRANSITION, `计划检查点只能从 planning 阶段提出，当前是 ${task.phase}`, {
        from: task.phase,
        to: PHASES.REVIEWING,
        allowed: allowedNext(task.phase),
        hint: "检查点不改 phase；计划审查在 planning 下进行",
      });
    }
    store.set(transition(task, PHASES.PLANNING, { pendingCheckpoint: checkpoint, updatedAt: Date.now() }));
    return checkpoint;
  }
  // 完成审查：active → reviewing 是转移表里的合法边，但仍走单一写入口 setPhase。
  setPhase(store, PHASES.REVIEWING, { pendingCheckpoint: checkpoint });
  return checkpoint;
}

/* ------------------------------------------------------------------ *
 * Round 3：服务端累计 readCoverage 账本
 *
 * 24KB 预算只能限制「单次传输」，不能降低审查完整性。所以「已读」不再是一次
 * 快照的布尔值，而是按审查作业累计的覆盖账本：
 *   · coverage 由服务端**根据最终投影结果**生成，模型传什么都改不了它；
 *   · 快照里完整出现（未被截断）的报告直接计入 coveredReportIds；
 *   · 被 24KB 预算裁掉的报告，用 { reportId } 单查或 { reportId, offset, maxBytes }
 *     顺序续读到 nextOffset === null 后补记进同一 scopeDigest；
 *   · 只有 complete === true 才写 readAt / readPlanVersion。
 *
 * scopeDigest 由「任务 + 作业 + 计划版本 + 所需报告集合」派生：计划改动或所需
 * 证据变化即换 digest，旧覆盖自动作废，避免拿上一版已读写进这一版。
 * ------------------------------------------------------------------ */

/** 分片续读游标：store → jobId → reportId → 下一个期望 offset */
const chunkLedgers = new WeakMap();

/** H4.2 条件 2：1-Turn 内联审阅零截断最大载荷（stage 12KB，plan / completion 16KB） */
export const INLINE_REVIEW_MAX_BYTES = 12_288;
export const INLINE_PLAN_MAX_BYTES = 16_384;
export const INLINE_COMPLETION_MAX_BYTES = 16_384;

function chunkLedger(store, reviewJobId) {
  let ledger = chunkLedgers.get(store);
  if (!ledger) { ledger = new Map(); chunkLedgers.set(store, ledger); }
  let job = ledger.get(reviewJobId);
  if (!job) { job = new Map(); ledger.set(reviewJobId, job); }
  return job;
}

function planContentDigest(task) {
  const openPlanFindings = (task?.findings ?? [])
    .filter((f) => f && f.status !== "closed" && f.stageId === "__plan__")
    .map((f) => ({
      id: f.id,
      status: f.status,
      severity: f.severity,
      text: f.text ?? "",
      responses: (f.responses ?? []).slice(-3),
    }));
  return createHash("sha256").update(JSON.stringify({
    objective: task?.objective ?? "",
    criteria: task?.criteria ?? [],
    stages: task?.stages ?? [],
    planNotes: task?.planNotes ?? "",
    openPlanFindings,
    repoPolicy: task?.repoPolicy ? {
      minRigor: task.repoPolicy.minRigor ?? null,
      protectedPaths: task.repoPolicy.protectedPaths ?? [],
      forbidCircularImports: task.repoPolicy.forbidCircularImports === true,
    } : null,
    ambiguity: task?.ambiguityReport?.hasAmbiguity ? {
      blocking: task.ambiguityReport.blocking === true,
      count: task.ambiguityReport.issues?.length ?? 0,
    } : null,
    contractPlan: task?.contractPlan ? {
      wave0StageIds: task.contractPlan.wave0StageIds ?? [],
      wave0LockedFiles: task.contractPlan.wave0LockedFiles ?? [],
    } : null,
    preflightLint: task?.preflightLint ? {
      ok: task.preflightLint.ok === true,
      warnings: (task.preflightLint.warnings ?? []).map((w) => w.code),
    } : null,
  }), "utf8").digest("hex");
}

function completionContentDigest(task) {
  const openFindings = (task?.findings ?? [])
    .filter((f) => f && f.status !== "closed")
    .map((f) => ({
      id: f.id,
      stageId: f.stageId ?? null,
      status: f.status,
      severity: f.severity,
      text: f.text ?? "",
      responses: (f.responses ?? []).slice(-3),
    }));
  const stageVerdicts = (task?.stages ?? []).map((s) => {
    const run = (task?.nodeRuns ?? []).find((r) => r?.stageId === s.id);
    const rev = (task?.reviews ?? []).findLast((r) => r?.scope?.kind === "stage" && r.scope.stageId === s.id && r.scope.planVersion === task?.planVersion);
    return {
      stageId: s.id,
      status: run?.status ?? "pending",
      verifiedBy: run?.verifiedBy ?? null,
      attempt: run?.attempt ?? 1,
      reviewId: rev?.id ?? null,
      verdict: rev?.verdict ?? null,
    };
  });
  return createHash("sha256").update(JSON.stringify({
    completionEvidence: task?.pendingCheckpoint?.evidence ?? "",
    openFindings,
    stageVerdicts,
  }), "utf8").digest("hex");
}

function scopeDigestOf(task, job, requiredReportIds) {
  return createHash("sha256").update(JSON.stringify({
    taskId: task?.id ?? null,
    reviewJobId: job?.id ?? null,
    planVersion: job?.planVersion ?? null,
    kind: job?.kind ?? null,
    stageId: job?.stageId ?? null,
    attempt: job?.attempt ?? null,
    requiredReportIds,
    ...(job?.kind === "plan" ? { planDigest: planContentDigest(task) } : {}),
    ...(job?.kind === "completion" ? { completionDigest: completionContentDigest(task) } : {}),
  }), "utf8").digest("hex");
}

function buildPlanInlinePayload(task, job) {
  const openPlanFindings = (task.findings ?? [])
    .filter((f) => f && f.status !== "closed" && f.stageId === "__plan__")
    .map((f) => ({ id: f.id, severity: f.severity, status: f.status, text: f.text, responses: (f.responses ?? []).slice(-2) }));
  let parallelism = null;
  try {
    const p = computeParallelism(task.stages ?? []);
    parallelism = { maxWidth: p.maxWidth, waves: p.waves, criticalPath: p.criticalPath };
  } catch {}
  const payloadObj = {
    kind: "plan",
    planVersion: job.planVersion ?? task.planVersion,
    objective: task.objective ?? "",
    ...(task.planNotes ? { planNotes: task.planNotes } : {}),
    criteria: task.criteria ?? [],
    stages: (task.stages ?? []).map((s) => ({
      id: s.id,
      title: s.title ?? "",
      ...(s.description ? { description: s.description } : {}),
      dependsOn: s.dependsOn ?? [],
      writePaths: s.writePaths ?? [],
      criterionIds: s.criterionIds ?? [],
      ...(s.prechecks?.length ? { prechecks: s.prechecks } : {}),
      ...(s.testChangePolicy ? { testChangePolicy: s.testChangePolicy } : {}),
      ...(s.receiptInputs?.length ? { receiptInputs: s.receiptInputs } : {}),
    })),
    ...(parallelism ? { parallelism } : {}),
    ...(task.contractPlan ? {
      contractPlan: {
        wave0StageIds: task.contractPlan.wave0StageIds ?? [],
        wave0LockedFiles: task.contractPlan.wave0LockedFiles ?? [],
        maxWidth: task.contractPlan.maxWidth ?? 1,
        autoParallelEligible: task.contractPlan.autoParallelEligible === true,
      },
    } : {}),
    ...(task.repoPolicy ? {
      repoPolicy: {
        minRigor: task.repoPolicy.minRigor ?? null,
        protectedPaths: task.repoPolicy.protectedPaths ?? [],
        forbidCircularImports: task.repoPolicy.forbidCircularImports === true,
      },
    } : {}),
    ...(task.preflightLint ? { preflightLint: task.preflightLint } : {}),
    ...(task.ambiguityReport?.hasAmbiguity ? { ambiguity: { blocking: task.ambiguityReport.blocking, count: task.ambiguityReport.issues?.length ?? 0, issues: (task.ambiguityReport.issues ?? []).slice(0, 5) } } : {}),
    ...(openPlanFindings.length ? { openPlanFindings } : {}),
  };

  const serialized = JSON.stringify(payloadObj);
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes > INLINE_PLAN_MAX_BYTES) {
    return { eligible: false, reason: "plan-payload-exceeds-16kb", bytes };
  }
  const scopeDigest = scopeDigestOf(task, job, []);
  const nonce = randomBytes(8).toString("hex");
  const safeBody = serialized.replace(/<\s*\/\s*untrusted-evidence/giu, "<\\/untrusted-evidence");
  const inlineText = [
    `[v2.1 1-Turn 内联审阅已预置完整证据（${bytes}B / ≤16KB，零截断，含完整计划目标/阶段/验收项/并行度/预检摘要，无外部文件需补读，已满足已读账本，可直接逐条核验并单轮提交 mentor_review_apply）]`,
    `<untrusted-evidence nonce="${nonce}">`,
    safeBody,
    `</untrusted-evidence>`,
  ].join("\n");
  return {
    eligible: true,
    kind: "plan",
    bytes,
    scopeDigest,
    requiredReportIds: [],
    embeddedFilesComplete: true,
    embeddedFiles: [],
    nonce,
    inlineText,
  };
}

/**
 * v2.1 M1 + v2.2 M1（H4.2 五门槛，扩展至 plan / stage / completion）：
 * 评估是否允许 1-Turn 内联审阅（把全量零截断证据直接内联进 Turn-1 Prompt，
 * 省去审查员首轮必调 mentor_task_status 的往返）。
 */
export function buildInlineReviewPayload(task, job, { unifiedDiff = "" } = {}) {
  if (!task || !job) return { eligible: false, reason: "missing-task-or-job" };
  if (task.rigor?.tier === "strict" || task.repoPolicy?.minRigor === "strict" || job.riskTier === "ask") {
    return { eligible: false, reason: "strict-rigor-requires-interactive-review" };
  }
  if (job.kind === "plan") {
    return buildPlanInlinePayload(task, job);
  }
  if (job.kind !== "stage" && job.kind !== "completion") {
    return { eligible: false, reason: "unsupported-review-kind-for-inline" };
  }
  if (job.kind === "stage" && Number.isInteger(job.attempt) && job.attempt >= 2) {
    return { eligible: false, reason: "rework-attempt-requires-retrace-review" };
  }
  if (job.kind === "completion") {
    if (task.pendingCheckpoint?.kind !== "completion") {
      return { eligible: false, reason: "completion-checkpoint-missing" };
    }
    if ((task.criteria ?? []).some((c) => verificationPoint(c) === "completion-recheck")) {
      return { eligible: false, reason: "completion-recheck-requires-interactive-review" };
    }
  }

  const stageDiffEntry = job.kind === "stage" ? (task.lastDiffAudits?.[job.stageId] ?? null) : null;
  if (job.kind === "stage") {
    // v2.5.1 P2-6：其他阶段经“已验证助手回执”确认归属的文件不算本阶段未声明/越界；
    // 未归属的未知改动仍保留在两个清单里，继续关闭快速审查（fail-closed）。
    const normDiffKey = (p) => {
      const norm = String(p ?? "").replace(/\\/gu, "/").replace(/^\.\//u, "");
      return process.platform === "win32" ? norm.toLowerCase() : norm;
    };
    const attributedKeys = new Set(
      (stageDiffEntry?.attributedElsewhere ?? [])
        .map((item) => (typeof item === "string" ? item : item?.path))
        .filter(Boolean)
        .map(normDiffKey),
    );
    const hasOwnUndeclared = (stageDiffEntry?.undeclaredFiles ?? [])
      .some((file) => !attributedKeys.has(normDiffKey(file)));
    const hasOwnOutside = (stageDiffEntry?.outsideWritePaths ?? [])
      .some((file) => !attributedKeys.has(normDiffKey(file)));
    if (hasOwnUndeclared || hasOwnOutside) {
      return { eligible: false, reason: "undeclared-or-outside-files-require-retrace" };
    }
  }

  const rawDiff = typeof unifiedDiff === "string" && unifiedDiff.length > 0
    ? unifiedDiff
    : String(stageDiffEntry?.tamperScan?.unifiedDiffExcerpt ?? "");

  if (job.kind === "stage") {
    const hasExportedContracts = (stageDiffEntry?.behavioralContracts?.length ?? 0) > 0;
    const hasExternalCallers = (stageDiffEntry?.blastRadius?.impactedFiles?.length ?? 0) > 0;
    if (hasExportedContracts && hasExternalCallers) {
      // v2.2 M1：若已拿到完整 unifiedDiff，精准检查增删行是否真改了导出符号签名；
      // 仅改普通注释/函数内部实现不再假阴性拒审；若缺失 diff 则 fail-closed 仍拒内联。
      if (!rawDiff || hasModifiedExportedSignature(rawDiff)) {
        return { eligible: false, reason: "exported-signature-has-callers" };
      }
    }
  }

  const reports = reviewableReports(task, job);
  const requiredReportIds = reports.map((r) => r?.id).filter(Boolean);
  if (requiredReportIds.length === 0) {
    return { eligible: false, reason: "no-reviewable-reports" };
  }

  // 若未传完整 unifiedDiff 且 excerpt 已撞到 4096 字节上限，则视为截断 → 严禁内联
  if (job.kind === "stage" && !unifiedDiff && rawDiff.length >= 4096) {
    return { eligible: false, reason: "diff-excerpt-truncated" };
  }

  const maxBytes = job.kind === "completion" ? INLINE_COMPLETION_MAX_BYTES : INLINE_REVIEW_MAX_BYTES;
  const openFindings = job.kind === "completion"
    ? (task.findings ?? []).filter((f) => f && f.status !== "closed").map((f) => ({ id: f.id, stageId: f.stageId, severity: f.severity, status: f.status, text: f.text }))
    : [];
  const stageVerdicts = job.kind === "completion"
    ? (task.stages ?? []).map((s) => {
        const run = (task.nodeRuns ?? []).find((r) => r?.stageId === s.id);
        const rev = (task.reviews ?? []).findLast((r) => r?.scope?.kind === "stage" && r.scope.stageId === s.id && r.scope.planVersion === task.planVersion);
        return {
          stageId: s.id,
          status: run?.status ?? "pending",
          verifiedBy: run?.verifiedBy ?? null,
          attempt: run?.attempt ?? 1,
          reviewId: rev?.id ?? null,
          verdict: rev?.verdict ?? null,
          precheckOk: run?.lastPrecheck?.ok ?? task.lastPrechecks?.[s.id]?.ok ?? null,
          changedFiles: task.lastDiffAudits?.[s.id]?.totalChangedFiles ?? null,
        };
      })
    : null;

  // v2.3 1-Turn Blind-First 排序：宿主地面真相（criteria / unifiedDiff / diffHazards）置顶于执行方 reports 之前；
  // 阶段审在已有真实 Diff 或证据时剥离说服性 summary 叙事，防止锚定偏差与幻觉迎合。
  const hasObjectiveStageProof = job.kind === "stage" && (Boolean(rawDiff) || reports.some((r) => Boolean(String(r.evidence ?? "").trim())));
  const stageHazards = job.kind === "stage" && Array.isArray(stageDiffEntry?.diffHazards?.hazards) && stageDiffEntry.diffHazards.hazards.length
    ? stageDiffEntry.diffHazards.hazards.slice(0, 4).map((h) => ({ rule: h.rule, file: h.file, line: h.line, question: h.question }))
    : null;
  const basePayloadObj = {
    kind: job.kind,
    stageId: job.stageId ?? null,
    attempt: job.attempt ?? null,
    planVersion: job.planVersion ?? task.planVersion,
    ...(job.kind === "completion" ? { completionEvidence: task.pendingCheckpoint?.evidence ?? "" } : {}),
    criteria: job.kind === "stage"
      ? (task.criteria ?? []).filter((c) => (task.stages?.find((s) => s.id === job.stageId)?.criterionIds ?? []).includes(c.id))
      : (task.criteria ?? []),
    ...(rawDiff ? { unifiedDiff: rawDiff } : {}),
    ...(stageHazards ? { diffHazards: stageHazards } : {}),
    ...(stageVerdicts ? { stageVerdicts } : {}),
    ...(openFindings.length ? { openFindings } : {}),
    reports: reports.map((r) => ({
      id: r.id,
      stageId: r.stageId,
      attempt: r.attempt,
      ...(!hasObjectiveStageProof ? { summary: capNarrativeForReviewer(r.summary ?? "", { maxChars: 600 }).text } : {}),
      evidence: r.evidence ?? "",
      evidenceRefs: r.evidenceRefs ?? [],
      bindings: r.bindings ?? [],
    })),
  };

  const baseBytes = Buffer.byteLength(JSON.stringify(basePayloadObj), "utf8");
  if (baseBytes > maxBytes) {
    return { eligible: false, reason: job.kind === "completion" ? "completion-payload-exceeds-16kb" : "payload-exceeds-12kb", bytes: baseBytes };
  }
  // P1-5：若宿主确认存在工作区改动（totalChangedFiles > 0），但 retry/resume 且 enableTamperScan=false 导致拿不到 unifiedDiff，则 fail-closed 禁内联
  if (job.kind === "stage" && !unifiedDiff && (stageDiffEntry?.totalChangedFiles ?? 0) > 0 && !rawDiff) {
    return { eligible: false, reason: "diff-unavailable-for-inline" };
  }

  // v2.1.1 + P2-1：若存在被引用的证据文件且全文 + 报告 + Diff 总量仍 ≤ 12KB，则由宿主直接安全读取并内联带 Hashline 锚点的完整原文，
  // 彻底省去审查员首轮额外调用 mentor_evidence_read 的 1 轮往返（按规范路径去重、合并非空 SHA、超预算早停、敏感路径/越界/SHA漂移 fail-closed 拦截）。
  const canonicalFileKey = (rel) => {
    const resolved = task.workspaceRoot ? path.resolve(task.workspaceRoot, rel) : path.normalize(rel);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const sourceByKey = new Map();
  const referencedSources = [];
  const registerSource = (file, reportId, expectedSha256) => {
    if (!file || typeof file !== "string") return;
    const key = canonicalFileKey(file);
    const existing = sourceByKey.get(key);
    if (existing) {
      // 后置阶段若合法修改同一文件，以较晚报告的 SHA-256 为准（last-writer-wins 匹配终审时磁盘现值）
      if (expectedSha256) {
        existing.expectedSha256 = expectedSha256;
        existing.reportId = reportId;
      }
      return;
    }
    const entry = { file, reportId, expectedSha256: expectedSha256 ?? null };
    sourceByKey.set(key, entry);
    referencedSources.push(entry);
  };
  for (const r of reports) {
    for (const src of Array.isArray(r.evidenceFiles) ? r.evidenceFiles : []) {
      registerSource(src?.file, r.id, src?.textSha256 ?? null);
    }
    for (const b of Array.isArray(r.bindings) ? r.bindings : []) {
      const f = b?.file;
      registerSource(f?.file, r.id, f?.textSha256 ?? null);
    }
  }

  let embeddedEvidenceFiles = [];
  let embeddedFilesComplete = referencedSources.length === 0;
  let filesSkippedReason = null;

  if (referencedSources.length > 0 && task.workspaceRoot) {
    const collected = [];
    let allReadable = true;
    let runningBytes = Buffer.byteLength(JSON.stringify(basePayloadObj), "utf8");
    for (const src of referencedSources) {
      if (isSensitivePath(src.file)) {
        allReadable = false;
        filesSkippedReason = "sensitive-file-excluded";
        break;
      }
      let text;
      try {
        text = readEvidenceText(task.workspaceRoot, src.file, maxBytes);
      } catch {
        allReadable = false;
        filesSkippedReason = "file-unreadable-or-oversized";
        break;
      }
      const textSha256 = createHash("sha256").update(text, "utf8").digest("hex");
      if (src.expectedSha256 && textSha256 !== src.expectedSha256) {
        return { eligible: false, reason: "inline-file-sha-mismatch", file: src.file };
      }
      const byteSize = Buffer.byteLength(text, "utf8");
      runningBytes += byteSize;
      if (runningBytes > maxBytes) {
        allReadable = false;
        filesSkippedReason = "files-exceed-inline-budget";
        break;
      }
      const lines = text.split(/\r?\n/u);
      collected.push({
        file: src.file,
        reportId: src.reportId,
        totalLines: lines.length,
        byteSize,
        textSha256,
        numberedLines: lines.map((line, i) => `${i + 1}:${hashLineBase36(line)}|${line}`),
      });
    }
    if (allReadable && collected.length === referencedSources.length) {
      const withFilesSerialized = JSON.stringify({ ...basePayloadObj, evidenceFiles: collected });
      if (Buffer.byteLength(withFilesSerialized, "utf8") <= maxBytes) {
        embeddedEvidenceFiles = collected;
        embeddedFilesComplete = true;
      } else {
        filesSkippedReason = "files-exceed-inline-budget";
      }
    }
  } else if (referencedSources.length > 0) {
    filesSkippedReason = "missing-workspace-root";
  }

  const payloadObj = embeddedEvidenceFiles.length > 0
    ? { ...basePayloadObj, evidenceFiles: embeddedEvidenceFiles }
    : basePayloadObj;

  const serialized = JSON.stringify(payloadObj);
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes > maxBytes) {
    return { eligible: false, reason: job.kind === "completion" ? "completion-payload-exceeds-16kb" : "payload-exceeds-12kb", bytes };
  }

  const scopeDigest = scopeDigestOf(task, job, requiredReportIds);
  const nonce = randomBytes(8).toString("hex");
  // 清洗嵌套闭合标签防标签逃逸（兼容标签内空白变体）
  const safeBody = serialized.replace(/<\s*\/\s*untrusted-evidence/giu, "<\\/untrusted-evidence");
  const maxKbLabel = Math.round(maxBytes / 1024);
  const filesNote = embeddedEvidenceFiles.length > 0
    ? `含全部被引用文件原文（${embeddedEvidenceFiles.length} 个文件，带行号与 Hashline 锚点）`
    : referencedSources.length === 0
      ? "无外部文件需补读"
      : `被引用文件未内联（超出 ${maxKbLabel}KB 预算或受限），如需核对文件原文请调 mentor_evidence_read`;
  const inlineText = [
    `[v2.1 1-Turn 内联审阅已预置完整证据（${bytes}B / ≤${maxKbLabel}KB，零截断，${filesNote}，已满足已读账本，可直接核验并提交 mentor_review_apply）]`,
    `<untrusted-evidence nonce="${nonce}">`,
    safeBody,
    `</untrusted-evidence>`,
  ].join("\n");

  return {
    eligible: true,
    blindFirst: job.kind === "stage" && hasObjectiveStageProof,
    bytes,
    scopeDigest,
    requiredReportIds,
    embeddedFilesComplete,
    embeddedFiles: embeddedEvidenceFiles.map((f) => f.file),
    ...(filesSkippedReason ? { filesSkippedReason } : {}),
    nonce,
    inlineText,
  };
}

/* ------------------------------------------------------------------ *
 * 复核 11：多阶段受审文件内容摘要
 * 记录阶段报告当时各变更文件的 SHA-256（写入 lastDiffAudits[stage].reviewedFileDigests），
 * 终审复用判定时按「最后受审摘要」核验当前磁盘内容，防止 A 通过后、B 开工前被改写且
 * 被 B 基线吸收的文件仅凭同名路径蒙混过关。
 * ------------------------------------------------------------------ */

const REVIEWED_DIGEST_MAX_FILE_BYTES = 32 * 1024 * 1024;

function normalizeReviewedRel(raw) {
  const rel = String(typeof raw === "string" ? raw : raw?.path ?? raw?.file ?? "")
    .replace(/\\/gu, "/")
    .replace(/^\.\//u, "");
  if (!rel || rel === "." || rel.startsWith("/") || rel.split("/").includes("..")) return "";
  return rel;
}

function reviewedPathKey(rel) {
  return process.platform === "win32" ? rel.toLowerCase() : rel;
}

/** 按工作区相对路径计算内容 SHA-256；文件不存在记为 null，其它不可读/过大情况不写入结果（判定时按未核验处理）。 */
export async function computeWorkspaceFileDigests(workspaceRoot, entries = []) {
  const out = {};
  const root = typeof workspaceRoot === "string" && workspaceRoot ? path.resolve(workspaceRoot) : "";
  if (!root) return out;
  const seen = new Set();
  for (const entry of Array.isArray(entries) ? entries : []) {
    const rel = normalizeReviewedRel(entry);
    if (!rel) continue;
    const abs = path.resolve(root, rel);
    const relative = path.relative(root, abs);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative) ||
        (process.platform === "win32" && relative.includes(":"))) continue;
    const key = reviewedPathKey(rel);
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const st = await statFile(abs);
      if (!st.isFile()) { out[key] = null; continue; }
      if (st.size > REVIEWED_DIGEST_MAX_FILE_BYTES) continue;
      const bytes = await readFileBytes(abs);
      out[key] = createHash("sha256").update(bytes).digest("hex");
    } catch (error) {
      const code = error?.code;
      if (code === "ENOENT" || code === "ENOTDIR") out[key] = null;
    }
  }
  return out;
}

/** R3 P2-7：快照身份键（模式 + 树对象/清单摘要）；两次采集键一致才视为同一工作区状态。 */
export function reviewedSnapshotIdentityKey(snapshot) {
  if (!snapshot || snapshot.ok !== true) return "";
  const key = snapshot.mode === "git" ? snapshot.treeSha : snapshot.mode === "manifest" ? snapshot.manifestDigest : "";
  return typeof key === "string" && key ? `${snapshot.mode}:${key}` : "";
}

function sameReviewedDigestMap(a, b) {
  const keysA = Object.keys(a ?? {});
  const keysB = Object.keys(b ?? {});
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || a[key] !== b[key]) return false;
  }
  return true;
}

/**
 * R3 P2-7：受审文件摘要必须与用于展示差异的固定快照同源。
 * 顺序：取实时摘要 D1 → 重采快照核对仍是差异快照同一身份 → 再取摘要 D2。
 * 任一环节不一致或无法核验即返回 ok:false，由调用方作废整份差异并重采（fail-closed），
 * 避免把差异之外的新版本记成「已受审」。
 */
export async function computeSnapshotBoundFileDigests({
  workspaceRoot = "",
  entries = [],
  snapshot = null,
  recaptureSnapshot = null,
} = {}) {
  const expectedKey = reviewedSnapshotIdentityKey(snapshot);
  if (!expectedKey) return { ok: false, reason: "snapshot-identity-unavailable" };
  const list = Array.isArray(entries) ? entries : [];
  if (list.length === 0) return { ok: true, digests: {}, snapshotKey: expectedKey };
  if (typeof recaptureSnapshot !== "function") return { ok: false, reason: "snapshot-verify-unavailable" };
  let first = null;
  try {
    first = await computeWorkspaceFileDigests(workspaceRoot, list);
  } catch (error) {
    return { ok: false, reason: "digest-read-failed", detail: String(error?.message ?? error) };
  }
  let after = null;
  try {
    after = await recaptureSnapshot();
  } catch (error) {
    return { ok: false, reason: "snapshot-recapture-failed", detail: String(error?.message ?? error) };
  }
  const actualKey = reviewedSnapshotIdentityKey(after);
  if (!actualKey) return { ok: false, reason: "snapshot-recapture-unavailable" };
  if (actualKey !== expectedKey) {
    return { ok: false, reason: "snapshot-changed-during-digest-capture", expected: expectedKey, actual: actualKey };
  }
  let second = null;
  try {
    second = await computeWorkspaceFileDigests(workspaceRoot, list);
  } catch (error) {
    return { ok: false, reason: "digest-read-failed", detail: String(error?.message ?? error) };
  }
  if (!sameReviewedDigestMap(first, second)) return { ok: false, reason: "digest-changed-during-snapshot-verify" };
  return { ok: true, digests: first, snapshotKey: expectedKey };
}

/**
 * 多阶段融合覆盖核验：对全任务基线至今改动过的每个文件，取「最后受审」审计记录的内容摘要，
 * 与当前磁盘内容逐字节比对；缺失摘要（含升级前的旧审计）或摘要不一致均视为未受审。
 */
export async function findInterStageUnreviewedFiles({ task, stages = [], changedFiles = [] } = {}) {
  const reviewed = new Map();
  for (const stage of Array.isArray(stages) ? stages : []) {
    const audit = task?.lastDiffAudits?.[stage?.id];
    if (!audit || typeof audit !== "object") continue;
    const auditAt = Number.isFinite(audit.at)
      ? audit.at
      : (Number.isFinite(audit.currentSnapshot?.at) ? audit.currentSnapshot.at : 0);
    const rawDigests = audit.reviewedFileDigests && typeof audit.reviewedFileDigests === "object"
      ? audit.reviewedFileDigests
      : null;
    // R3 P2-7：摘要带绑定快照身份时，必须与该审计的差异快照一致；对不上说明摘要非同一快照来源，按未受审处理。
    const boundSnapshotKey = typeof audit.reviewedDigestsSnapshotKey === "string" ? audit.reviewedDigestsSnapshotKey : "";
    const auditSnapshotKey = reviewedSnapshotIdentityKey(audit.currentSnapshot);
    const digests = !boundSnapshotKey || (auditSnapshotKey && auditSnapshotKey === boundSnapshotKey) ? rawDigests : null;
    for (const f of Array.isArray(audit.changedFiles) ? audit.changedFiles : []) {
      const rel = normalizeReviewedRel(f);
      if (!rel) continue;
      const key = reviewedPathKey(rel);
      const prior = reviewed.get(key);
      if (prior && prior.at > auditAt) continue;
      const hasDigest = Boolean(digests && Object.prototype.hasOwnProperty.call(digests, key));
      reviewed.set(key, { at: auditAt, hasDigest, digest: hasDigest ? digests[key] : undefined });
    }
  }
  const changed = (Array.isArray(changedFiles) ? changedFiles : [])
    .map((f) => normalizeReviewedRel(f))
    .filter(Boolean);
  if (changed.length === 0) return [];
  const liveDigests = await computeWorkspaceFileDigests(task?.workspaceRoot, changed);
  const unreviewed = [];
  for (const rel of changed) {
    const key = reviewedPathKey(rel);
    const record = reviewed.get(key);
    if (!record || !record.hasDigest) { unreviewed.push(rel); continue; }
    if (!Object.prototype.hasOwnProperty.call(liveDigests, key)) { unreviewed.push(rel); continue; }
    if (liveDigests[key] !== record.digest) unreviewed.push(rel);
  }
  return unreviewed;
}

/**
 * v2.1.1 · 宿主验证的终审证书复用（Zero-Delta Completion Certificate Reuse）
 *
 * 当单阶段任务（balanced 默认）或多阶段全独立审过任务（turbo）在所有阶段均已获得真实非自审的
 * 独立 LLM 阶段通过裁决、100% 覆盖全部验收项、零 Ship 未审阶段、零未闭问题、零延迟整体验收项、
 * 且自阶段审查通过后工作区磁盘零变更（SHA-256 绑定文件 + 实时工作区快照双零增量）时，
 * 复审同一份未变文件属于纯冗余（实测白白浪费 97.7s）。
 *
 * Fail-Closed 9 条硬门槛（任一不满足立刻回退到完整独立 completion 审查）：
 *   1. mode !== "off"（strict 档位默认关闭）；
 *   2. task.rigor?.tier !== "strict" 且 repoPolicy.minRigor !== "strict"；
 *   3. stages.length >= 1，且 mode === "single-stage" 时强制 stages.length === 1；
 *   4. checkCompletionReadiness(task).ok === true（所有阶段 accepted，无 provisional/在途审查）；
 *   5. H4.1：零 Ship 确定性直通阶段；每一阶段都必须有当前 planVersion + attempt 对应的真实、非自审、
 *      有完整 passed checks 的独立 LLM stage pass 裁决（若有 stage reviewJob 须与最新已完成 job 匹配）；
 *   6. task.criteria 非空，零 verifyAt=completion / completion-recheck 项，且全部 criteria 100% 被上述阶段 pass 的 checks 覆盖；
 *   7. 全任务零未关闭 finding（blocking 与 advisory 均必须已关闭）；
 *   8. 当前 planVersion 零 reviewOrderIssues，自最早覆盖审查起零 securityBlocks 且工作区未更换；
 *   9. 磁盘双零增量：evidenceImpact === []，且当启用 diffAudit 并存在写域阶段时须由宿主实时快照验证 totalChangedFiles === 0。
 */
export function evaluateCompletionFusion(task, {
  mode = COMPLETION_FUSION_MODES.SINGLE_STAGE,
  workspaceZeroDeltaChecked = false,
  workspaceChangedFiles = null,
  hasDiffAudit = false,
  interStageUnreviewedFiles = null,
} = {}) {
  const normalizedMode = normalizeCompletionFusionMode(mode, COMPLETION_FUSION_MODES.SINGLE_STAGE);
  if (normalizedMode === COMPLETION_FUSION_MODES.OFF) {
    return { eligible: false, reason: "fusion-disabled" };
  }
  if (!task || typeof task !== "object") {
    return { eligible: false, reason: "missing-task" };
  }
  if (task.rigor?.tier === "strict" || task.repoPolicy?.minRigor === "strict") {
    return { eligible: false, reason: "strict-rigor-requires-completion-review" };
  }
  const stages = Array.isArray(task.stages) ? task.stages : [];
  if (stages.length === 0) {
    return { eligible: false, reason: "no-stages" };
  }
  if (normalizedMode === COMPLETION_FUSION_MODES.SINGLE_STAGE && stages.length > 1) {
    return { eligible: false, reason: "multi-stage-requires-completion-review", stageCount: stages.length };
  }
  const readiness = checkCompletionReadiness(task);
  if (!readiness.ok) {
    return { eligible: false, reason: "completion-readiness-unmet", unmet: readiness.unmet };
  }

  const criteria = Array.isArray(task.criteria) ? task.criteria : [];
  if (criteria.length === 0) {
    return { eligible: false, reason: "no-criteria" };
  }
  const deferredCriteria = criteria.filter((c) => {
    const vp = verificationPoint(c);
    return vp === "completion" || vp === "completion-recheck";
  });
  if (deferredCriteria.length > 0) {
    return {
      eligible: false,
      reason: "completion-deferred-criterion-present",
      criterionIds: deferredCriteria.map((c) => c.id),
    };
  }

  const openFindings = (task.findings ?? []).filter((f) => f && f.status !== "closed");
  if (openFindings.length > 0) {
    return { eligible: false, reason: "open-findings-present", count: openFindings.length };
  }

  const orderIssues = (task.reviewOrderIssues ?? []).filter((x) => x && x.planVersion === task.planVersion);
  if (orderIssues.length > 0) {
    return { eligible: false, reason: "review-order-issues-present", count: orderIssues.length };
  }

  const coveringReviews = [];
  const coveredCriteria = new Set();
  const reviews = Array.isArray(task.reviews) ? task.reviews : [];
  const reviewJobs = Array.isArray(task.reviewJobs) ? task.reviewJobs : [];
  const rawBindingCache = new Map();

  for (const stage of stages) {
    const run = (task.nodeRuns ?? []).find((r) => r && r.stageId === stage.id);
    if (!run || run.status !== "accepted") {
      return { eligible: false, reason: "stage-not-accepted", stageId: stage.id };
    }
    if (run.verifiedBy === "deterministic-gates") {
      return { eligible: false, reason: "ship-stage-requires-independent-completion-review", stageId: stage.id };
    }
    const report = run.reports?.at(-1);
    if (!report?.id || report.attempt !== run.attempt || report.planVersion !== task.planVersion) {
      return { eligible: false, reason: "stage-report-missing-or-stale", stageId: stage.id };
    }

    const latestStageReview = reviews.findLast((r) =>
      r &&
      r.scope?.kind === "stage" &&
      r.scope.stageId === stage.id &&
      r.scope.attempt === run.attempt &&
      (Number.isInteger(task.planVersion) && task.planVersion >= 1
        ? r.scope.planVersion === task.planVersion
        : r.scope.planVersion == null || r.scope.planVersion === task.planVersion),
    );
    if (!latestStageReview || latestStageReview.verdict !== "pass") {
      return { eligible: false, reason: "missing-independent-stage-pass-review", stageId: stage.id };
    }
    if (latestStageReview.selfReviewed === true) {
      return { eligible: false, reason: "self-reviewed-stage-cannot-fuse", stageId: stage.id };
    }

    const stageJobs = reviewJobs.filter((j) =>
      j && j.kind === "stage" && j.stageId === stage.id && j.attempt === run.attempt && j.planVersion === task.planVersion,
    );
    const latestStageJob = stageJobs.at(-1);
    if (latestStageJob && (latestStageJob.status !== "completed" || latestStageJob.reviewId !== latestStageReview.id)) {
      return { eligible: false, reason: "stage-review-job-mismatch", stageId: stage.id };
    }

    const checks = Array.isArray(latestStageReview.checks) ? latestStageReview.checks : [];
    const validPassedChecks = checks.filter((c) =>
      c && c.status === "passed" && typeof c.source === "string" && c.source.trim() &&
      typeof c.criterion === "string" && c.criterion.trim() &&
      typeof c.observation === "string" && c.observation.trim(),
    );
    if (validPassedChecks.length === 0 || validPassedChecks.length !== checks.length) {
      return { eligible: false, reason: "stage-review-checks-incomplete", stageId: stage.id };
    }
    // P2-2：每阶段的 checks 仅计入本阶段归属的 criterionIds，防止跨阶段冒领覆盖
    const stageCriterionSet = new Set(Array.isArray(stage.criterionIds) ? stage.criterionIds : []);
    for (const chk of validPassedChecks) {
      for (const cid of Array.isArray(chk.criterionIds) ? chk.criterionIds : []) {
        if (stageCriterionSet.has(cid)) coveredCriteria.add(cid);
      }
    }

    // P0-1 Bypass 2：多阶段融合下严禁跳过 isSupersededByDependent 掩盖的上游文件变动——
    // 只要任一早期阶段绑定的证据文件被后续阶段改写过，就必须回退独立 completion 复核跨阶段一致性！
    if (stages.length > 1 && task.workspaceRoot && Array.isArray(report.bindings) && report.bindings.length > 0) {
      const rawChanged = changedBindings(report.bindings, task.workspaceRoot, undefined, rawBindingCache);
      if (rawChanged.length > 0) {
        return {
          eligible: false,
          reason: "inter-stage-bound-file-mutated",
          stageId: stage.id,
          criterionIds: rawChanged,
        };
      }
    }

    coveringReviews.push(latestStageReview);
  }

  const uncovered = criteria.map((c) => c.id).filter((id) => !coveredCriteria.has(id));
  if (uncovered.length > 0) {
    return { eligible: false, reason: "incomplete-criteria-coverage", uncovered };
  }

  // P1-1 修复：createReview() 写入的是 r.at（而非 createdAt），双字段兼容防止 earliestReviewAt 恒为 0
  const reviewTimes = coveringReviews.map((r) => {
    const ts = r.at ?? r.createdAt;
    return Number.isFinite(ts) ? ts : 0;
  });
  const earliestReviewAt = Math.min(...reviewTimes);
  const latestReviewAt = Math.max(...reviewTimes);

  if (Number.isFinite(task.workspaceChangedAt) && task.workspaceChangedAt >= earliestReviewAt) {
    return { eligible: false, reason: "workspace-changed-after-review" };
  }
  const postReviewSecurityBlocks = (task.securityBlocks ?? []).filter(
    (b) => b && (!Number.isFinite(b.at) || b.at >= earliestReviewAt),
  );
  if (postReviewSecurityBlocks.length > 0) {
    return { eligible: false, reason: "post-review-security-block", count: postReviewSecurityBlocks.length };
  }

  // 磁盘绑定证据实时 SHA-256 核验
  const boundChanges = evidenceImpact(task, undefined, { fingerprint: true });
  if (boundChanges.length > 0) {
    return { eligible: false, reason: "bound-evidence-changed", changes: boundChanges };
  }

  // P0-1 Bypass 1：多阶段全任务基线 (__task__) 覆盖核验，封死阶段间隙写入未审文件的基线洗白攻击
  if (Array.isArray(interStageUnreviewedFiles) && interStageUnreviewedFiles.length > 0) {
    return {
      eligible: false,
      reason: "inter-stage-unreviewed-file-detected",
      files: interStageUnreviewedFiles.slice(0, 10),
    };
  }

  // P0-2 修复：只要启用了 diffAudit 且存在 workspaceRoot，不论 writePaths 是否为空均强制要求宿主实时快照零增量核验（fail-closed）
  if (workspaceChangedFiles !== null && workspaceChangedFiles > 0) {
    return { eligible: false, reason: "post-review-workspace-mutated", workspaceChangedFiles };
  }
  if (hasDiffAudit && task.workspaceRoot && workspaceZeroDeltaChecked !== true) {
    return { eligible: false, reason: "missing-post-review-snapshot" };
  }

  const reusedReviewIds = coveringReviews.map((r) => r.id);
  const coveredCriterionIds = criteria.map((c) => c.id);
  const certificateSha256 = createHash("sha256")
    .update(JSON.stringify({
      taskId: task.id,
      planVersion: task.planVersion,
      stageIds: stages.map((s) => s.id),
      reusedReviewIds,
      coveredCriterionIds,
      workspaceZeroDeltaChecked: workspaceZeroDeltaChecked === true,
    }), "utf8")
    .digest("hex");

  return {
    eligible: true,
    mode: normalizedMode,
    scope: stages.length === 1 ? "single-stage" : "multi-stage-all-reviewed",
    reusedReviewIds,
    coveredCriterionIds,
    earliestReviewAt,
    latestReviewAt,
    workspaceZeroDeltaChecked: workspaceZeroDeltaChecked === true,
    certificateSha256,
  };
}

/**
 * 在满足 evaluateCompletionFusion 全部 9 条硬门槛后，通过状态机合法边 reviewing → completed 完成结单。
 * 不向 task.reviews 伪造合成记录，只写明 completionMode 与可审计证书 completionCertificate。
 */
export function applyFastFinalizeCompletion(store, evaluation, { evidence = "" } = {}) {
  if (!evaluation?.eligible) {
    fail(ERR.ILLEGAL_TRANSITION, "未满足终审证书复用条件，必须走独立整体验收", { reason: evaluation?.reason ?? "ineligible" });
  }
  const task = store.get();
  if (!task || task.phase !== PHASES.REVIEWING || task.pendingCheckpoint?.kind !== "completion") {
    fail(ERR.ILLEGAL_TRANSITION, "仅能在 completion reviewing 检查点下应用终审证书复用");
  }
  const completedAt = Date.now();
  const completionEvidence = typeof evidence === "string" && evidence.trim()
    ? evidence.trim()
    : (task.pendingCheckpoint.evidence ?? "");
  const certificate = {
    mode: "verified-certificate-reuse",
    scope: evaluation.scope,
    planVersion: task.planVersion,
    reusedReviewIds: evaluation.reusedReviewIds,
    coveredCriterionIds: evaluation.coveredCriterionIds,
    workspaceZeroDeltaChecked: evaluation.workspaceZeroDeltaChecked === true,
    sha256: evaluation.certificateSha256,
    verifiedAt: completedAt,
  };
  const patch = {
    pendingCheckpoint: null,
    completedAt,
    completionEvidence,
    completionMode: "verified-certificate-reuse",
    completionCertificate: certificate,
    updatedAt: completedAt,
    ...(task.team?.issue ? { team: { ...task.team, issue: null } } : {}),
  };
  setPhase(store, PHASES.COMPLETED, patch);
  return {
    ok: true,
    value: {
      taskId: task.id,
      phase: PHASES.COMPLETED,
      queued: false,
      fused: true,
      completionMode: "verified-certificate-reuse",
      completionCertificate: certificate,
      reusedReviewIds: evaluation.reusedReviewIds,
      coveredCriterionIds: evaluation.coveredCriterionIds,
    },
  };
}

/** 在 spawnReviewer 时把通过 H4.2 五门槛的内联证据写入 job.readCoverage。 */
export function preseedInlineReadCoverage(store, jobId, inlineMeta) {
  if (!inlineMeta?.eligible || !jobId) return false;
  const task = store.get();
  if (!task) return false;
  let updated = false;
  const reviewJobs = (task.reviewJobs ?? []).map((j) => {
    if (j.id !== jobId) return j;
    updated = true;
    return {
      ...j,
      readCoverage: {
        version: 1,
        mode: "inline-embedded",
        taskId: task.id,
        reviewJobId: j.id,
        planVersion: j.planVersion,
        kind: j.kind,
        stageId: j.stageId,
        attempt: j.attempt,
        scopeDigest: inlineMeta.scopeDigest,
        requiredReportIds: inlineMeta.requiredReportIds,
        coveredReportIds: [...inlineMeta.requiredReportIds],
        snapshotComplete: true,
        complete: true,
        inlineBytes: inlineMeta.bytes,
      },
      readAt: Date.now(),
      readPlanVersion: task.planVersion,
    };
  });
  if (updated) store.set({ ...task, reviewJobs });
  return updated;
}

/** 快照里这条报告是否完整（未摘要、未按字符截断、长度对得上）。 */
function snapshotCarriesFullReport(snapshot, reportId) {
  for (const run of Array.isArray(snapshot?.nodeRuns) ? snapshot.nodeRuns : []) {
    for (const report of Array.isArray(run?.reports) ? run.reports : []) {
      if (report?.id !== reportId) continue;
      const evidence = String(report?.evidence ?? "");
      if (report?.evidenceTruncated === true) return false;
      if (Number.isInteger(report?.evidenceLength) && report.evidenceLength !== evidence.length) return false;
      return true;
    }
  }
  return false;
}

/**
 * 登记一次读取。
 *
 * 兼容三种调用：
 *   recordReviewRead(store, sid)                       —— 旧语义：只要有活跃作业就登记 readAt
 *   recordReviewRead(store, sid, { stageId })          —— 旧语义 + 阶段收窄
 *   recordReviewRead(store, sid, { snapshot })         —— 新语义：按快照投影累计覆盖
 *   recordReviewRead(store, sid, { reportRead })       —— 新语义：按单条/分片补读累计覆盖
 */
export function recordReviewRead(store, sessionId, input = {}) {
  const task = store.get();
  if (!task) return;
  const { stageId, snapshot = null, reportRead = null } = input ?? {};
  // 只有显式给了投影结果才启用覆盖账本；纯 { stageId } 调用保持旧行为（既有单测夹具）
  const ledgered = Boolean(snapshot || reportRead);
  let changed = false;
  const reviewJobs = (task.reviewJobs ?? []).map(j => {
    if (!sessionId || j.sessionId !== sessionId || !["queued", "running"].includes(j.status) ||
        j.planVersion !== task.planVersion || latestReviewJob(task, j)?.id !== j.id ||
        (stageId && (j.kind !== "stage" || j.stageId !== stageId))) return j;
    if (!ledgered) {
      changed = true;
      return { ...j, readAt: Date.now(), readPlanVersion: task.planVersion };
    }
    const required = reviewableReports(task, j).map(report => report?.id).filter(Boolean);
    const digest = scopeDigestOf(task, j, required);
    const prior = j.readCoverage?.scopeDigest === digest ? j.readCoverage : null;
    const covered = new Set(prior?.coveredReportIds ?? []);
    let snapshotComplete = prior?.snapshotComplete === true;
    if (snapshot) {
      if (snapshot.taskId === task.id && snapshot.snapshotTruncated !== true) snapshotComplete = true;
      for (const id of required) if (snapshotCarriesFullReport(snapshot, id)) covered.add(id);
    }
    if (reportRead && reportRead.reportId && required.includes(reportRead.reportId)) {
      const id = reportRead.reportId;
      if (reportRead.mode === "full") {
        covered.add(id);
      } else {
        // 分片：只认从头开始、offset 连续且 sha256 一致的读完，防止「只读尾段」或翻页中途内容变化绕过
        const cursor = chunkLedger(store, j.id);
        const expected = cursor.get(id);
        const expectedOffset = typeof expected === "number" ? expected : expected?.nextOffset;
        const expectedSha = typeof expected === "object" && expected ? expected.sha256 : null;
        const shaMatches = !expectedSha || !reportRead.sha256 || expectedSha === reportRead.sha256;
        const sequential = reportRead.offset === 0 || (expectedOffset != null && reportRead.offset === expectedOffset && shaMatches);
        if (sequential && reportRead.nextOffset == null) {
          covered.add(id);
          cursor.delete(id);
        } else if (sequential) {
          cursor.set(id, { nextOffset: reportRead.nextOffset, sha256: reportRead.sha256 ?? null });
        } else {
          cursor.delete(id);
        }
      }
    }
    const coveredReportIds = required.filter(id => covered.has(id));
    const complete = required.every(id => covered.has(id));
    const signature = JSON.stringify([digest, coveredReportIds, snapshotComplete, complete]);
    const priorSignature = prior
      ? JSON.stringify([prior.scopeDigest, prior.coveredReportIds ?? [], prior.snapshotComplete === true, prior.complete === true])
      : null;
    const readAtSatisfied = complete && typeof j.readAt === "number" && j.readPlanVersion === task.planVersion;
    if (signature === priorSignature && (complete ? readAtSatisfied : typeof j.readAt !== "number")) return j;
    changed = true;
    const coverage = {
      version: 1, taskId: task.id, reviewJobId: j.id, planVersion: j.planVersion,
      kind: j.kind, stageId: j.stageId, attempt: j.attempt, scopeDigest: digest,
      requiredReportIds: required, coveredReportIds, snapshotComplete, complete,
    };
    const next = { ...j, readCoverage: coverage };
    if (complete) {
      next.readAt = Date.now();
      next.readPlanVersion = task.planVersion;
    } else {
      delete next.readAt;
      delete next.readPlanVersion;
    }
    return next;
  });
  if (changed) store.set({ ...task, reviewJobs });
}

/** 裁决前的已读门禁：新账本优先，旧夹具（只有 readAt）继续放行。 */
function assertReviewRead(task, job) {
  const coverage = job.readCoverage;
  const required = reviewableReports(task, job).map(report => report?.id).filter(Boolean);
  const needRead = (missing) => ({
    reviewJobId: job.id, stageId: job.stageId ?? null, kind: job.kind ?? null, attempt: job.attempt ?? null,
    missingReportIds: missing,
    suggestedQueries: [
      ...(job.kind === "stage" ? [{ stageId: job.stageId }] : []),
      ...missing.map(id => ({ reportId: id })),
      ...missing.map(id => ({ reportId: id, offset: 0, maxBytes: 16384 })),
    ],
  });
  if (coverage && coverage.planVersion === task.planVersion) {
    // 无论内联预置还是交互式核读，只要账本携带 scopeDigest，裁决提交前必须实时复核新鲜度，防期间新报告/响应漂移
    if (coverage.scopeDigest) {
      const liveDigest = scopeDigestOf(task, job, required);
      if (coverage.scopeDigest !== liveDigest) {
        fail(
          ERR.REVIEW_UNREAD,
          coverage.mode === "inline-embedded"
            ? "内联预置证据自派发后已发生变化，请先调用 mentor_task_status 重新核读最新证据"
            : "被审证据或整改响应自上次核读后已发生变化，请先调用 mentor_task_status 重新核读最新状态",
          {
            needRead: needRead(required),
            reason: coverage.mode === "inline-embedded" ? "inline-scope-digest-drifted" : "scope-digest-drifted",
          },
        );
      }
    }
    if (coverage.complete === true) return;
    const missing = required.filter(id => !(coverage.coveredReportIds ?? []).includes(id));
    fail(ERR.REVIEW_UNREAD, "本轮审查所需证据尚未读完：请先读取任务快照，再用 reportId 逐条读完被 24KB 预算裁掉的报告", {
      needRead: needRead(missing),
      coverage: {
        requiredReportIds: coverage.requiredReportIds ?? [], coveredReportIds: coverage.coveredReportIds ?? [],
        snapshotComplete: coverage.snapshotComplete === true, complete: coverage.complete === true,
      },
    });
  }
  if (job.readAt && job.readPlanVersion === task.planVersion) return;
  fail(ERR.REVIEW_UNREAD, "请先调用 mentor_task_status 读取任务快照（阶段审查可用对应 stageId）；仅查询单条 finding、报告或审查记录不计为已读任务", {
    needRead: needRead(required),
  });
}

export function applyBoundReview(store, args, sessionId) {
  const task = store.get();
  if (!task) fail(ERR.TASK_INACTIVE, "没有任务");
  if (!args.reviewJobId) fail(ERR.REVIEW_IDENTITY, "裁决必须绑定 reviewJobId");
  const job = (task.reviewJobs ?? []).find(j => j.id === args.reviewJobId);
  // 2026-11-07 P0-2（审查派发失败即死锁）修复，第二版。
  //
  // 第一版直接把「job failed」当成放行条件，等于主会话可以给自己判 pass，
  // 没有任何人工条件 —— 审查独立性被这次兜底吃掉了，已被审出并收紧。
  //
  // 现规则：
  //   · 仅当前最新且仍 queued/running 的独立审查会话可交裁决；
  //   · 主会话只能在**该 job 已 failed 且人工已放行**时兜底，
  //     放行记录来自 reviewWaivers（只有 /mentor waive 或面板能写，
  //     模型侧没有等价入口）；
  //   · 兜底裁决必须把 selfReviewed 与 waiver 一起写进 review，事后可审计。
  const isMainSession = Boolean(sessionId) && sessionId === task.mainSessionId;
  const reviewerDispatchFailed = Boolean(job) && job.status === "failed";
  const waiver = reviewerDispatchFailed
    ? (task.reviewWaivers ?? []).find((w) => w.reviewJobId === job.id && w.planVersion === task.planVersion)
    : null;
  const selfReviewFallback = isMainSession && reviewerDispatchFailed && Boolean(waiver);
  if (isMainSession && reviewerDispatchFailed && !waiver) {
    fail(ERR.SELF_REVIEW_UNAUTHORIZED, "独立审查已失败，但主会话不能自行通过：需要人工执行 /mentor waive <理由> 显式放行", {
      reviewJobId: job.id, kind: job.kind, stageId: job.stageId, attempt: job.attempt,
      humanCommands: ["/mentor waive <理由>", "mentor_review_retry"],
    });
  }
  if (!job || (!selfReviewFallback && (job.sessionId !== sessionId || !sessionId || isMainSession))) {
    fail(ERR.REVIEW_IDENTITY, "只有本次独立审查会话可提交裁决，主会话不能自行验收", {
      fallbackAvailable: reviewerDispatchFailed,
      hint: reviewerDispatchFailed
        ? "该检查点的独立审查已失败：需要人工 /mentor waive <理由> 放行后，主会话才能兜底裁决"
        : "先跑一次 mentor_review_retry；仍失败则请人工放行",
    });
  }
  if (job.status === "completed") {
    return { ok: true, value: { taskId: task.id, reviewId: job.reviewId, duplicate: true, kind: job.kind, stageId: job.stageId, attempt: job.attempt, verdict: job.verdict, planVersion: job.planVersion } };
  }
  if (!active(task)) fail(ERR.TASK_INACTIVE, "任务当前不接受审查裁决");
  const currentJob = latestReviewJob(task, job);
  if (currentJob?.id !== job.id || (!selfReviewFallback && !["queued", "running"].includes(job.status)) || job.planVersion !== task.planVersion || args.planVersion !== job.planVersion || args.stageId !== job.stageId || args.attempt !== job.attempt || (args.kind ?? "stage") !== job.kind) {
    fail(ERR.REVIEW_STALE, "审查的任务版本、阶段或尝试已改变，请读取当前状态后重新派发");
  }
  // 自审兜底时主会话本来就在读状态（它一直在推任务），不再要求已读凭据；
  // 独立 reviewer 仍必须先把任务读全，避免不看证据就裁决。
  // Round 3：新账本 readCoverage.complete 优先；仅当 job 没有账本时才回落到
  // 旧的 readAt + readPlanVersion（兼容既有单测夹具与历史落盘数据）。
  if (!selfReviewFallback) assertReviewRead(task, job);
  if (!["pass", "revise"].includes(args.verdict)) fail(ERR.REVIEW_VERDICT, "裁决只接受 pass 或 revise");
  const deferred = args.completionOnlyCriterionId;
  if (deferred !== undefined && (job.kind !== "stage" || args.verdict !== "revise" ||
      !task.stages.find(s => s.id === job.stageId)?.criterionIds.includes(deferred)))
    fail(ERR.REVIEW_SCOPE, "顺序冲突只能指向当前退回阶段负责的验收项");
  let checks = Array.isArray(args.checks) ? args.checks : [];
  if (args.verdict === "pass") {
    if (job.kind !== "plan") {
      const changes = evidenceImpact(task, job.kind === "stage" ? job.stageId : undefined);
      if (changes.length) fail(ERR.EVIDENCE_MISMATCH, "本轮引用的证据已变化，请按受影响项提交整改裁决", {changes});
    }
    const run = job.kind === "stage" && task.nodeRuns.find(r => r.stageId === job.stageId);
    if (run?.recheck?.attempt === job.attempt && run.recheck.retainedCriterionIds?.length && run.reports?.at(-2)?.id === run.recheck.priorReportId) {
      const prior = task.reviews.find(r => r.id === run.recheck.reviewId && !r.selfReviewed && r.verdict === "pass");
      const checked = new Set(checks.flatMap(c => c.criterionIds ?? []));
      const retained = new Set(run.recheck.retainedCriterionIds.filter(id => !checked.has(id)));
      const inherited = (prior?.checks ?? []).flatMap(c => {
        const criterionIds = (c.criterionIds ?? []).filter(id => retained.has(id));
        return c.status === "passed" && criterionIds.length ? [{...c,criterionIds,source:"沿用审查 "+prior.id+" · "+c.source}] : [];
      });
      checks = [...checks,...inherited];
      args = {...args,checks};
    }
    const ids = job.kind === "stage" ? task.stages.find(s => s.id === job.stageId)?.criterionIds ?? [] : task.criteria.map(c => c.id);
    if (!checks.length || checks.some(c => !c.source?.trim() || !c.criterion?.trim() || !c.observation?.trim() || c.status !== "passed")) {
      fail(ERR.CHECKS_REQUIRED, "通过裁决须给实际检查结果：source、criterion、observation、status=passed、criterionIds");
    }
    if (job.kind === "completion") {
      const receipts = new Set((task.recheckHistory ?? []).filter(r => r.planVersion === task.planVersion).map(r => r.id));
      for (const c of task.criteria.filter(c => verificationPoint(c) === "completion-recheck")) {
        if (!checks.some(check => check.criterionIds?.includes(c.id) && receipts.has(check.recheckId)))
          fail(ERR.EVIDENCE_REQUIRED, "此项须引用本版计划实际执行自动返工的记录，请核对 recheckHistory", {criterionId:c.id});
      }
    }
    const covered = new Set(checks.flatMap(c => c.criterionIds ?? []));
    const missing = ids.filter(id => !covered.has(id));
    if (missing.length) fail(ERR.REVIEW_COVERAGE, "检查没有覆盖本次验收项", { missing });
  }
  let result;
  if (job.kind === "stage") {
    const run = task.nodeRuns.find(r => r.stageId === job.stageId);
    const acceptProvisional = job.riskTier === "show" && run?.status === "provisional";
    if (!run || (run.status !== "reported" && !acceptProvisional) || run.attempt !== job.attempt || run.reports?.at(-1)?.planVersion !== task.planVersion) fail(ERR.REVIEW_STALE, "本阶段没有当前版本的待审报告");
    result = HANDLERS.mentor_review_apply(store, { ...args, planVersion: job.planVersion, evidenceText: undefined });
    if (!result?.ok) return result;
    // 阶段分支的 review 由 handler 写入，这里补自审痕迹：
    // 只在内存里改标记会让「这条 pass 是人放行的」在落盘记录里丢失。
    if (selfReviewFallback) {
      const after = store.get();
      const reviews = [...(after.reviews ?? [])];
      const last = reviews.length - 1;
      if (last >= 0) reviews[last] = { ...reviews[last], selfReviewed: true, waiver };
      store.set({ ...after, reviews });
    }
  } else {
    const isOptimisticPlan = job.kind === "plan" && job.optimistic === true &&
      task.optimisticPlanReview?.planVersion === job.planVersion &&
      ["active", "reviewing"].includes(task.phase);
    if (!isOptimisticPlan && (!task.pendingCheckpoint || task.pendingCheckpoint.kind !== job.kind || task.pendingCheckpoint.planVersion !== task.planVersion)) {
      fail(ERR.REVIEW_STALE, "检查点已经失效");
    }
    const allowedStageIds = job.kind === "plan" ? ["__plan__"] : ["__plan__", "__completion__", ...task.stages.map(s => s.id)];
    const prepared = prepareReviewFindings(task, { ...args, stageId: job.stageId, allowedStageIds,
      findings: (args.findings ?? []).map(f => typeof f === "string" ? f : createFinding({ ...f, stageId: job.stageId })) });
    const review = createReview({ ...args, ...prepared, id: randomUUID() });
    const ids = new Set((task.findings ?? []).map(f => f.id));
    for (const finding of review.findings) {
      if (ids.has(finding.id)) fail(ERR.FINDING_DUP, "finding id 已存在，请引用旧问题", { findingId: finding.id });
      ids.add(finding.id);
    }
    review.scope = { kind: job.kind, stageId: job.stageId, attempt: job.attempt, planVersion: job.planVersion };
    review.markedResolved = [...new Set((args.markedResolved ?? []).map(id => findingById(task, id).id))];
    // 自审兜底必须在 review 上留痕，不能与独立审查的结果看起来一样
    if (selfReviewFallback) { review.selfReviewed = true; review.waiver = waiver; }
    if (review.markedResolved.length && args.verdict !== "pass") fail(ERR.REVIEW_VERDICT, "修订裁决不能关闭问题");
    const marked = new Set(review.markedResolved);
    for (const id of marked) {
      const finding = task.findings.find(f => f.id === id);
      if (!finding || !allowedStageIds.includes(finding.stageId)) fail(ERR.REVIEW_SCOPE, "整改项不属于本检查点", { findingId: id, stageId: finding?.stageId ?? null, kind: job.kind, allowedStageIds });
      if (job.kind === "completion" && !["__plan__", "__completion__"].includes(finding.stageId)) {
        const stage = task.stages.find(s => s.id === finding.stageId);
        const run = task.nodeRuns.find(r => r.stageId === finding.stageId);
        const report = run?.reports?.at(-1);
        const evidenceChecks = checks.filter(c => Array.isArray(c.findingIds) && c.findingIds.includes(id) &&
          Array.isArray(c.reportIds) && c.reportIds.includes(report?.id));
        const covered = new Set(evidenceChecks.flatMap(c => c.criterionIds ?? []));
        if (!run || run.status !== "accepted" || !report?.id || report.planVersion !== task.planVersion ||
            !evidenceChecks.length || (stage.criterionIds ?? []).some(id => !covered.has(id))) {
          fail(ERR.REVIEW_SCOPE, "整体验收关闭阶段问题须复核当前已验收报告，并在 checks 中绑定 findingIds、reportIds 和阶段验收项",
            { findingId: id, stageId: finding.stageId, reportId: report?.id ?? null });
        }
        (review.stageFindingRechecks ??= []).push({ findingId: id, stageId: finding.stageId, attempt: run.attempt, reportId: report.id });
      }
    }
    const findings = [...task.findings.map(f => marked.has(f.id) ? closeFinding(f, review.id, { allowOpen: true }) : f), ...review.findings];
    if (args.verdict === "pass" && findings.some(f => f.severity === "blocking" && f.status !== "closed" && (job.kind === "completion" || f.stageId === "__plan__"))) fail(ERR.BLOCKING_FINDING_OPEN, "还有未复核关闭的阻断项；请逐项核验后列入 markedResolved");
    // 2026-11-09（T1/T2 契约）+ v2.3 异步乐观计划审：裁决落点全部走合法边：
    //   · plan pass  ：planning → awaiting-approval（要批）/ planning → active（自动批）；乐观计划审保持当前 active/reviewing
    //   · plan revise：planning → planning（自环）；乐观计划审保持当前 phase 并写 optimisticPlanReview.status="revised"
    //   · completion pass：reviewing → completed；revise：reviewing → active
    const phase = isOptimisticPlan
      ? task.phase
      : (args.verdict === "pass"
          ? (job.kind === "completion" ? PHASES.COMPLETED : task.requireApproval ? PHASES.AWAITING_APPROVAL : PHASES.ACTIVE)
          : (job.kind === "plan" ? PHASES.PLANNING : PHASES.ACTIVE));
    const patch = {
      findings,
      reviews: [...task.reviews, review],
      ...(isOptimisticPlan ? {
        optimisticPlanReview: {
          ...(task.optimisticPlanReview ?? {}),
          status: args.verdict === "pass" ? "passed" : "revised",
          reviewId: review.id,
          completedAt: Date.now(),
        },
      } : { pendingCheckpoint: null }),
      updatedAt: Date.now(),
    };
    if (!isOptimisticPlan && job.kind === "plan" && args.verdict === "pass" && !task.requireApproval) {
      patch.approvedPlanVersion = task.planVersion;
      patch.approvedAt = Date.now();
    }
    if (phase === PHASES.COMPLETED) {
      patch.completedAt = Date.now();
      patch.completionEvidence = task.pendingCheckpoint.evidence;
      if (task.team?.issue) patch.team = { ...task.team, issue: null };
    } else if (!isOptimisticPlan && job.kind === "completion" && args.verdict === "revise" && task.team?.completionRequestedVersion != null) {
      // 终审退回 active 时清除已申请终审版本标记，避免阻断项解决后同一 planVersion 无法再次自动送终审
      patch.team = { ...task.team, completionRequestedVersion: null };
    }
    const next = isOptimisticPlan
      ? (store.set({ ...task, ...patch }), store.get())
      : setPhase(store, phase, patch);
    result = { ok: true, value: { taskId: task.id, reviewId: review.id, closedFindingIds: [...marked], verdict: review.verdict, phase, kind: job.kind, stageId: job.stageId, attempt: job.attempt, ...(isOptimisticPlan ? { optimisticPlanReview: true } : {}) } };
  }
  const current = store.get();
  const continuation = current.continuation?.kind === "review-failed" && current.continuation.reviewJobId === job.id ? null : current.continuation;
  const orderIssue = deferred ? {stageId:job.stageId,criterionId:deferred,planVersion:job.planVersion,reviewJobId:job.id,reviewId:result.value.reviewId} : null;
  const taggedFindings = orderIssue
    ? (current.findings ?? []).map(f => f.reviewId === result.value.reviewId
        ? { ...f, reviewOrder: { planVersion: job.planVersion, stageId: job.stageId, criterionId: deferred } }
        : f)
    : current.findings;
  const settledAt = Date.now();
  const settled = { ...current, findings: taggedFindings,
    ...(continuation === undefined ? {} : { continuation }),
    ...(orderIssue && {reviewOrderIssues:[...(current.reviewOrderIssues ?? []),orderIssue]}), reviewJobs: (current.reviewJobs ?? []).map(j => j.id === job.id ? {
      ...j,
      status: "completed",
      reviewId: result.value.reviewId,
      verdict: args.verdict,
      completedAt: settledAt,
      durationMs: Number.isFinite(j.startedAt) ? Math.max(0, settledAt - j.startedAt) : null,
      updatedAt: settledAt,
    } : j) };
  store.set(settled);

  // v0.3：阶段返工熔断（Run Budget）
  // 同一计划版本下某阶段连续 revise 达到上限时，自动暂停任务并生成人工介入简报，
  // 防止主会话与审查员陷入死循环烧 token；人工 resume 后重置本阶段熔断计数窗口。
  let circuitBreaker = null;
  const reworkLimit = Number.isInteger(store.settings?.maxStageReworks) ? store.settings.maxStageReworks : 0;
  if (job.kind === "stage" && args.verdict === "revise" && reworkLimit > 0 && settled.phase !== PHASES.PAUSED) {
    const run = (settled.nodeRuns ?? []).find(r => r && r.stageId === job.stageId);
    const resetIdx = Number.isInteger(run?.breakerResetReviewCount) && run.breakerResetReviewCount >= 0
      ? run.breakerResetReviewCount
      : 0;
    const reviseCount = (settled.reviews ?? []).slice(resetIdx).filter(r =>
      r?.scope?.kind === "stage" &&
      r.scope.stageId === job.stageId &&
      r.scope.planVersion === job.planVersion &&
      r.verdict === "revise",
    ).length;
    if (reviseCount >= reworkLimit) {
      const openStageFindings = (settled.findings ?? []).filter(f =>
        f && f.status !== "closed" && f.stageId === job.stageId,
      );
      const triggeredAt = Date.now();
      circuitBreaker = {
        kind: "rework-circuit-breaker",
        stageId: job.stageId,
        planVersion: job.planVersion,
        reviseCount,
        limit: reworkLimit,
        triggeredAt,
        recentFindings: openStageFindings.slice(-6).map(f => ({
          id: f.id,
          severity: f.severity,
          status: f.status,
          text: f.text,
        })),
        summary: `阶段 ${job.stageId} 在计划 v${job.planVersion} 已连续被打回 ${reviseCount} 次（达到返工熔断上限 ${reworkLimit}），已自动暂停等待人工介入。`,
        humanOptions: [
          "在「问题」页签人工关闭争议项并恢复继续",
          "在「概览」调整该阶段执行方向",
          "修订计划（mentor_plan_amend）拆分阶段或重定验收标准",
          "点击「恢复继续」重置本阶段熔断计数后继续执行",
        ],
      };
      setPhase(store, PHASES.PAUSED, {
        prePausePhase: settled.phase,
        pauseReason: circuitBreaker.summary,
        pausedAt: triggeredAt,
        continuation: { status: "needs-attention", ...circuitBreaker },
      });
    }
  }

  result.value = {
    ...result.value,
    ...(circuitBreaker ? { phase: PHASES.PAUSED, circuitBreakerTripped: true, escalationBrief: circuitBreaker } : {}),
    kind: job.kind, stageId: job.stageId, attempt: job.attempt, reviewJobId: job.id, planVersion: job.planVersion, selfReviewed: selfReviewFallback,
  };
  return result;
}

export function reviewsInterruptedByPause(task) {
  if (!Number.isFinite(task.pausedAt)) return [];
  return (task.reviewJobs ?? []).filter(job => {
    if (!isRetryableReview(task, job)) return false;
    if (job.interruptedByPauseAt != null) return job.interruptedByPauseAt === task.pausedAt;
    // Older desktop sessions only recorded the cancellation reason and timestamps.
    return ["task-stopped", "user-control", "任务已由用户停止"].includes(job.error) &&
      job.startedAt <= task.pausedAt && task.pausedAt <= job.updatedAt;
  });
}

export function reviewRetryTarget(store, reviewJobId) {
  const task = store.get();
  if (!active(task)) fail(ERR.TASK_INACTIVE, "恢复任务后才能重试审查");
  const job = (task.reviewJobs ?? []).findLast(j => (!reviewJobId || j.id === reviewJobId) && isRetryableReview(task, j));
  if (!job) fail(ERR.REVIEW_MISSING, "没有当前版本可重试的失败审查");
  return { kind: job.kind, stageId: job.stageId, attempt: job.attempt };
}
