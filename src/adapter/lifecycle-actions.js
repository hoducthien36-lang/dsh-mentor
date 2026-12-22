/**
 * dsh-mentor 适配层：核心生命周期处理器
 * （任务创建并发初始化 / 计划提交与修订 / 审查裁决与污点回滚 / 整体验收与证书复用 / 节点启动与派工）。
 */

import { DEFAULT_MAX_PARALLEL } from "../tools/parallel.js";
import { buildContractPlan } from "../plan/parallelism.js";
import { computeAirlockTaintClosure } from "../plan/dag.js";
import { latestReviewJob } from "../review/job-scope.js";
import { reviewerPolicyViolation } from "../review/reviewer-policy.js";
import { ERR, MentorError } from "../errors.js";
import { requestCheckpoint, applyBoundReview } from "../runtime/checkpoints.js";
import { computeNextStep } from "../state/guard.js";
import { detectSuggestedPrechecks } from "../runtime/prechecks.js";
import { lintPlanPreflight } from "../plan/preflight-linter.js";
import { recordLessonFeedback } from "../runtime/lessons.js";
import { captureWorkspaceSnapshot } from "../runtime/workspace-diff.js";
import { evaluatePlanRigor, RIGOR_TIERS } from "../runtime/rigor.js";
import { readTrustBattery, recordQualityOutcome } from "../runtime/trust-battery.js";
import { EFFICIENCY_PROFILES } from "../runtime/efficiency-profile.js";
import { analyzePlanAmbiguity } from "../plan/ambiguity-gate.js";
import { verifyAndPinMcpTools } from "../runtime/mcp-schema-pin.js";
import { setPhase } from "../runtime/phase-writer.js";
import { PHASES } from "../state/machine.js";
import { teamAttention } from "../runtime/team.js";
import { teamInFlightStages } from "../runtime/team-runtime.js";
import { observationFamily } from "../runtime/work-history.js";
import { loadRepoPolicy, mergeMonotonePolicy } from "../runtime/policy-cascade.js";
import { reviewDispatchReceipt, wakeMain } from "./review-queue.js";
import { successorCheckpoints } from "./stage-pipeline.js";
import { mentorRuntimeOwners, cancelMentorRuntime, updateRuntimeReview } from "./worker-runtime.js";
import { recoverInterrupted } from "./action-guidance.js";
import { isWeakFastTriageRevise } from "../review/coverage-ledger.js";
import { readEvidenceText } from "../review/evidence-reader.js";
import { loadCreateUserMessage } from "../runtime/host-message.js";

/** 任务创建后并发执行各项初始化采集，单次批量写盘（替代原 7 次串行 await + 7 次落盘）。 */
export async function afterTaskCreate({ store, prevTask, args, r, ctx, registry }) {
  if (prevTask) await cancelMentorRuntime(store, prevTask.id, "task-replaced");
  const current = store.get();
  if (!current) return;

  try {
    const loadedPol = current.workspaceRoot ? await loadRepoPolicy(current.workspaceRoot).catch(() => null) : null;
    const [calibration, lessons, suggestedPrechecks, baseSnap, pinRes] = await Promise.all([
      Promise.resolve(registry.calibration?.(current, current.workClass)).catch(() => null),
      Promise.resolve(registry.lessons?.(current, args.lessonQuery)).catch(() => null),
      current.workspaceRoot ? detectSuggestedPrechecks(current.workspaceRoot).catch(() => []) : Promise.resolve([]),
      (store.settings?.enableDiffAudit !== false && current.workspaceRoot && !current.stageCheckpoints?.__task__)
        ? captureWorkspaceSnapshot({
            workspaceRoot: current.workspaceRoot,
            stateDir: store.settings?.stateDir ?? "",
            taskId: current.id,
            pin: true,
            focusPaths: (current.stages ?? []).flatMap((s) => s?.writePaths ?? []),
            ignorePaths: mergeMonotonePolicy(current.repoPolicy, loadedPol?.policy)?.ignorePaths ?? [],
          }).catch(() => null)
        : Promise.resolve(null),
      (store.settings?.enableMcpSchemaPin !== false && typeof ctx?.tools?.list === "function")
        ? Promise.resolve(ctx.tools.list()).then((tools) => verifyAndPinMcpTools({ stateDir: store.settings?.stateDir ?? "", tools })).catch(() => null)
        : Promise.resolve(null),
    ]);

    const latest = store.get();
    if (!latest || latest.id !== current.id) return;

    const patch = {};
    if (!latest.efficiencyProfile) patch.efficiencyProfile = store.settings?.efficiencyProfile ?? EFFICIENCY_PROFILES.BALANCED;
    if (calibration) { patch.calibration = calibration; r.value.calibration = calibration; }
    if (lessons?.length) {
      r.value.relatedLessons = lessons;
      const fps = lessons.map((l) => l.fingerprint).filter(Boolean);
      if (fps.length) patch.injectedLessonFingerprints = fps;
    }
    if (suggestedPrechecks?.length) {
      patch.suggestedPrechecks = suggestedPrechecks;
      r.value.suggestedPrechecks = suggestedPrechecks;
    }
    if (baseSnap?.ok && !latest.stageCheckpoints?.__task__) {
      patch.stageCheckpoints = { ...(latest.stageCheckpoints ?? {}), __task__: baseSnap };
    }
    if (store.settings?.enableAmbiguityGate !== false) {
      const amb = analyzePlanAmbiguity({ objective: latest.objective });
      if (amb.hasAmbiguity) { patch.ambiguityReport = amb; r.value.ambiguityReport = amb; }
    }
    if (pinRes?.alerts?.length) {
      patch.mcpSchemaAlerts = pinRes.alerts;
      r.value.mcpSchemaAlerts = pinRes.alerts;
    }
    if (loadedPol?.found && loadedPol.policy) {
      const mergedPol = mergeMonotonePolicy(latest.repoPolicy ?? null, loadedPol.policy);
      patch.repoPolicy = mergedPol;
      patch.repoPolicySha256 = loadedPol.sha256;
      if (mergedPol.requireApproval) patch.requireApproval = true;
      r.value.repoPolicyLoaded = true;
      if (mergedPol.minRigor) {
        const enforcedRigor = evaluatePlanRigor({
          requested: latest.rigor?.requested ?? null,
          defaultRigor: store.settings?.defaultRigor ?? RIGOR_TIERS.STANDARD,
          currentTier: latest.rigor?.tier ?? null,
          minRigor: mergedPol.minRigor,
          userExplicit: latest.rigor?.userExplicit === true,
          stages: latest.stages ?? [],
          criteria: latest.criteria ?? [],
          objective: latest.objective ?? "",
        });
        patch.rigor = enforcedRigor;
        r.value.rigor = enforcedRigor;
      }
    }
    if (Object.keys(patch).length > 0) {
      store.set({ ...latest, ...patch });
    }
  } catch (error) {
    r.value.lessonLookupError = String(error?.message ?? error);
  }
}

/** 计划提交 / 修订后置：清理旧审、评估 rigor/模糊度/可分解度/预检摘要，并决定 turbo 跳过计划审或派发 1-Turn 计划审。 */
export async function afterPlanSubmitOrAmend({
  name, store, r, amended, assertAmendCurrent, ctx, cfg, exec, registry, spawnReviewer,
}) {
  if (amended) {
    await cancelMentorRuntime(store, amended.taskId, "plan-changed");
    assertAmendCurrent();
    recoverInterrupted(store, "计划已更新，旧审查作废", amended);
  }
  const planned = store.get();
  const family = planned.workClassSource === "observations" || !planned.workClass ? observationFamily(planned.criteria) : planned.workClass;
  if (family || planned.workClassSource === "observations") {
    let calibration = null;
    if (family) {
      try { calibration = await registry.calibration?.(planned, family, planned.stages.length); }
      catch (error) { r.value.historyLookupError = String(error?.message ?? error); }
    }
    const latest = store.get();
    assertAmendCurrent();
    if (latest?.id !== planned.id || latest.planVersion !== planned.planVersion) {
      throw new MentorError(ERR.STALE_PLAN, "获取历史经验期间计划已变化");
    }
    store.set({
      ...latest,
      workClass: family,
      workClassSource: !planned.workClass || planned.workClassSource === "observations" ? "observations" : "explicit",
      calibration: calibration ?? null,
    });
    if (calibration) r.value.calibration = calibration;
  }
  assertAmendCurrent();

  const curForPlan = store.get();
  const [baseSnap, trustSnap] = await Promise.all([
    (curForPlan && store.settings?.enableDiffAudit !== false && curForPlan.workspaceRoot && !curForPlan.stageCheckpoints?.__task__)
      ? captureWorkspaceSnapshot({
          workspaceRoot: curForPlan.workspaceRoot,
          stateDir: store.settings?.stateDir ?? "",
          taskId: curForPlan.id,
          pin: true,
          focusPaths: (curForPlan.stages ?? []).flatMap((s) => s?.writePaths ?? []),
          ignorePaths: curForPlan.repoPolicy?.ignorePaths ?? [],
        }).catch(() => null)
      : Promise.resolve(null),
    (cfg.stateDir && curForPlan?.workspaceRoot)
      ? readTrustBattery(cfg.stateDir, curForPlan.workspaceRoot).catch(() => null)
      : Promise.resolve(null),
  ]);
  assertAmendCurrent();
  const latestPlan = store.get();
  if (latestPlan?.id === planned.id && latestPlan.planVersion === planned.planVersion && !store.shuttingDown) {
    const checkpointsPatch = baseSnap?.ok && !latestPlan.stageCheckpoints?.__task__
      ? { stageCheckpoints: { ...(latestPlan.stageCheckpoints ?? {}), __task__: baseSnap } }
      : {};
    const rigorEval = evaluatePlanRigor({
      requested: latestPlan.rigor?.requested ?? null,
      defaultRigor: store.settings?.defaultRigor ?? RIGOR_TIERS.STANDARD,
      minRigor: latestPlan.repoPolicy?.minRigor ?? null,
      userExplicit: latestPlan.rigor?.userExplicit === true,
      currentTier: name === "mentor_plan_amend" ? (latestPlan.rigor?.tier ?? null) : null,
      stages: latestPlan.stages ?? [],
      criteria: latestPlan.criteria ?? [],
      objective: latestPlan.objective ?? "",
    });
    let ambiguityPatch = {};
    if (store.settings?.enableAmbiguityGate !== false) {
      const amb = analyzePlanAmbiguity({
        objective: latestPlan.objective ?? "",
        stages: latestPlan.stages ?? [],
        criteria: latestPlan.criteria ?? [],
        clarifications: latestPlan.clarifications ?? [],
      });
      ambiguityPatch = {
        ambiguityReport: amb,
        ...(amb.blocking && store.settings?.strictClarificationGate === true ? { requireApproval: true } : {}),
      };
      if (amb.hasAmbiguity) r.value.ambiguityReport = amb;
    }
    const effectiveCheckpoints = checkpointsPatch.stageCheckpoints ?? latestPlan.stageCheckpoints;
    const hasStageActivity = (latestPlan.nodeRuns ?? []).some((n) => n && n.status !== "pending");
    const planSnapKey = name === "mentor_plan_submit" && (latestPlan.planVersion ?? 0) <= 1 && !hasStageActivity
      ? (effectiveCheckpoints?.__task__?.treeSha || effectiveCheckpoints?.__task__?.manifestDigest || null)
      : null;
    let decomposability = null;
    if (latestPlan.workspaceRoot && (latestPlan.stages?.length ?? 0) >= 2) {
      const { analyzeDecomposability } = await import("../runtime/blast-radius.js");
      decomposability = analyzeDecomposability({
        workspaceRoot: latestPlan.workspaceRoot,
        stages: latestPlan.stages,
        maxParallel: store.settings?.maxParallelNodes ?? DEFAULT_MAX_PARALLEL,
        workspaceStateKey: planSnapKey,
      });
    }
    const preflightLint = lintPlanPreflight({
      objective: latestPlan.objective ?? "",
      criteria: latestPlan.criteria ?? [],
      stages: latestPlan.stages ?? [],
      planNotes: latestPlan.planNotes ?? "",
      workspaceRoot: latestPlan.workspaceRoot ?? null,
      repoPolicy: latestPlan.repoPolicy ?? null,
      decomposability,
    });
    const contractPlan = (latestPlan.stages?.length ?? 0) >= 2
      ? buildContractPlan(latestPlan.stages, { maxParallel: store.settings?.maxParallelNodes ?? DEFAULT_MAX_PARALLEL, decomposability })
      : null;
    const autoTeamPatch = store.settings?.autoParallelTeam === true && contractPlan?.autoParallelEligible && !latestPlan.team?.enabled
      ? { team: { ...(latestPlan.team ?? {}), enabled: true, mode: "auto-wave" } }
      : {};
    assertAmendCurrent();
    const freshPlanBeforeWrite = store.get();
    if (!freshPlanBeforeWrite || freshPlanBeforeWrite.id !== planned.id ||
        freshPlanBeforeWrite.planVersion !== planned.planVersion || store.shuttingDown) {
      return;
    }
    store.set({
      ...freshPlanBeforeWrite,
      ...checkpointsPatch,
      rigor: rigorEval,
      preflightLint,
      ...ambiguityPatch,
      ...(decomposability ? { decomposability } : {}),
      ...(contractPlan ? { contractPlan } : {}),
      ...(trustSnap ? { trustBatterySnapshot: trustSnap } : {}),
      ...autoTeamPatch,
    });
    r.value.rigor = rigorEval;
    if (preflightLint.warnings.length || preflightLint.highRiskAssumptions.length) r.value.preflightLint = preflightLint;
    if (decomposability) r.value.decomposability = decomposability;
    if (contractPlan) r.value.contractPlan = contractPlan;

    assertAmendCurrent();
    const readyForExpress = name === "mentor_plan_submit" &&
      rigorEval.skipPlanReview === true &&
      store.get()?.requireApproval !== true &&
      store.get()?.ambiguityReport?.blocking !== true &&
      store.get()?.phase === PHASES.PLANNING;
    if (readyForExpress) {
      const latestExpress = store.get();
      setPhase(store, PHASES.ACTIVE, {
        approvedPlanVersion: latestExpress.planVersion,
        approvedAt: Date.now(),
        autoApproved: true,
        expressPlanReviewSkipped: true,
      });
      r.value = { ...r.value, requiresReview: false, reviewPending: false, reviewQueued: false, expressSkippedPlanReview: true, phase: store.get()?.phase };
      return;
    }

    // v2.3 Optimistic Async Plan Audit（turbo 默认开启或显式 enableOptimisticPlanReview=true）：
    // 预检全绿、非 strict、非人工审批且无阻塞歧义时，立即放行 Stage 1 进入 active，同时在后台异步跑独立计划审查；
    // 若后台计划审检出 blocking 问题，通过 agent.steer / wakeMain 实时纠偏，彻底消除冷计划审的 1-2 分钟干等！
    const readyForOptimisticPlan = name === "mentor_plan_submit" &&
      store.settings?.enableOptimisticPlanReview === true &&
      rigorEval.tier !== RIGOR_TIERS.STRICT &&
      preflightLint.ok === true &&
      store.get()?.requireApproval !== true &&
      store.get()?.ambiguityReport?.blocking !== true &&
      store.get()?.phase === PHASES.PLANNING;
    if (readyForOptimisticPlan) {
      const latestOpt = store.get();
      setPhase(store, PHASES.ACTIVE, {
        approvedPlanVersion: latestOpt.planVersion,
        approvedAt: Date.now(),
        autoApproved: true,
        optimisticPlanReview: {
          status: "running",
          planVersion: latestOpt.planVersion,
          startedAt: Date.now(),
        },
      });
      const optCp = {
        kind: "plan",
        stageId: "__plan__",
        attempt: latestOpt.planVersion,
        planVersion: latestOpt.planVersion,
        optimistic: true,
      };
      const dispatch = await spawnReviewer(ctx, store, exec, optCp);
      const afterOptDispatch = store.get();
      if (afterOptDispatch?.id === latestOpt.id && afterOptDispatch.optimisticPlanReview?.planVersion === latestOpt.planVersion) {
        if (dispatch?.queued !== true) {
          store.set({
            ...afterOptDispatch,
            optimisticPlanReview: { ...afterOptDispatch.optimisticPlanReview, status: "failed", error: dispatch?.reason ?? "dispatch-failed", updatedAt: Date.now() },
          });
        } else if (dispatch.reviewJobId && afterOptDispatch.optimisticPlanReview.status === "running") {
          store.set({
            ...afterOptDispatch,
            optimisticPlanReview: { ...afterOptDispatch.optimisticPlanReview, reviewJobId: dispatch.reviewJobId },
          });
        }
      }
      r.value = {
        ...r.value,
        optimisticPlanReview: true,
        reviewQueued: dispatch?.queued === true,
        reviewDispatch: dispatch,
        phase: store.get()?.phase,
      };
      return;
    }
  }
  assertAmendCurrent();
  const cp = requestCheckpoint(store, "plan");
  const dispatch = await spawnReviewer(ctx, store, exec, cp);
  r.value = { ...r.value, reviewQueued: dispatch?.queued === true, reviewDispatch: dispatch, phase: store.get()?.phase };
}

/** 共享的受版本围栏保护的 Fast-Triage 透明升档助手（供 escalate:true 与 Denial Resampling 复用）。 */
async function escalateFastTriageJob({ store, task, job, reason, denialResampled = false, exec, ctx, spawnReviewer }) {
  updateRuntimeReview(store, task.id, job, {
    status: "escalated",
    escalatedAt: Date.now(),
    escalateReason: reason,
  });
  const mainAgent = ctx?.agents?.get?.(task.mainSessionId) ?? null;
  const mainExec = mainAgent ? { agent: typeof mainAgent.followup === "function" ? mainAgent : mainAgent.agent } : { agent: null };
  const escalatedDispatch = await spawnReviewer(ctx, store, mainExec, {
    kind: job.kind,
    stageId: job.stageId,
    attempt: job.attempt,
    riskTier: job.riskTier,
    optimistic: job.optimistic === true,
    escalatedFromFastTriage: true,
  });
  if (job.kind === "plan" && job.optimistic === true) {
    const afterEsc = store.get();
    if (afterEsc?.id === task.id && afterEsc.optimisticPlanReview?.planVersion === job.planVersion && afterEsc.optimisticPlanReview.status === "running") {
      store.set({
        ...afterEsc,
        optimisticPlanReview: escalatedDispatch?.queued && escalatedDispatch.reviewJobId
          ? { ...afterEsc.optimisticPlanReview, reviewJobId: escalatedDispatch.reviewJobId }
          : { ...afterEsc.optimisticPlanReview, status: "failed", failedAt: Date.now(), error: String(escalatedDispatch?.reason || "escalate-dispatch-failed").slice(0, 200) },
      });
    }
  }
  return {
    ok: true,
    value: {
      taskId: task.id,
      escalated: true,
      ...(denialResampled ? { denialResampled: true } : {}),
      fromReviewJobId: job.id,
      escalateReason: reason,
      escalatedDispatch,
    },
  };
}

/** 独立审查裁决落库：越界策略校验 + Fast-Triage 透明升档 + ARBITER 探针 + 拒绝重采样 + 污点闭包回滚 + 主会话唤醒。 */
export async function handleReviewApply({ store, task, sid, args, exec, ctx, cfg, startTeam, runPostCompletionHooks, spawnReviewer }) {
  const job = task?.reviewJobs?.find((j) => j.id === args.reviewJobId);
  if (job && sid && sid === job.sessionId && sid !== task.mainSessionId && ["queued", "running"].includes(job.status)) {
    const error = reviewerPolicyViolation(exec?.agent?.session?.snapshotEvents?.() ?? []);
    if (error) {
      updateRuntimeReview(store, task.id, job, { status: "failed", error });
      throw new MentorError(ERR.REVIEW_POLICY, "审查存在越界工具或超出调用预算，不能提交裁决", { reviewJobId: job.id, reason: error });
    }
    const jobVersionCurrent = job.planVersion === task.planVersion &&
      (args.planVersion === undefined || args.planVersion === job.planVersion) &&
      latestReviewJob(task, job)?.id === job.id;

    // v2.3 Conformal Fast-Triage 透明升档（受 planVersion + latestReviewJob 双重围栏保护）
    if (jobVersionCurrent && args.escalate === true && job.fastTriage === true && !job.escalatedFromFastTriage && typeof spawnReviewer === "function") {
      const reason = typeof args.escalateReason === "string" && args.escalateReason.trim()
        ? args.escalateReason.trim().slice(0, 240)
        : "fast-triage-requested-deep-review";
      return escalateFastTriageJob({ store, task, job, reason, exec, ctx, spawnReviewer });
    }

    // v2.4 ARBITER 零文件系统反例探针验证（仅在 revise 附带 counterexample 时按需懒加载触发，零拖慢 pass）
    if (args.verdict === "revise" && Array.isArray(args.findings) && args.findings.some((f) => f && typeof f === "object" && f.counterexample)) {
      const { verifyFindingCounterexamples } = await import("../review/probe-sandbox.js");
      const probeCheck = verifyFindingCounterexamples(args.findings, {
        readFileContent: task.workspaceRoot
          ? (rel) => { try { return readEvidenceText(task.workspaceRoot, rel); } catch { return null; } }
          : null,
      });
      args = { ...args, findings: probeCheck.findings };
      const blockingList = probeCheck.findings.filter((f) => typeof f === "string" || (f?.severity ?? "blocking") === "blocking");
      const allRefuted = blockingList.length > 0 && blockingList.every((f) => f && typeof f === "object" && f.probeVerification?.verdict === "refuted-hallucination");
      if (allRefuted) {
        throw new MentorError(
          ERR.REVIEW_VERDICT,
          `ARBITER 反例探针证伪了全部阻断项（refuted-hallucination，共 ${probeCheck.summary.refuted} 项未复现故障）；请重新核实代码后再提交裁决`,
          { probeSummary: probeCheck.summary },
        );
      }
    }

    // v2.4 Codex 风格拒绝重采样（Denial Resampling，受 planVersion + latestReviewJob 围栏保护，跨 await 重验状态）
    const freshForResample = store.get();
    const stillCurrentForResample = Boolean(
      freshForResample?.id === task.id &&
      freshForResample.planVersion === job.planVersion &&
      !store.shuttingDown &&
      latestReviewJob(freshForResample, job)?.id === job.id,
    );
    if (stillCurrentForResample && jobVersionCurrent && store.settings?.enableDenialResampling === true && typeof spawnReviewer === "function" && isWeakFastTriageRevise(freshForResample, job, args)) {
      return escalateFastTriageJob({
        store,
        task,
        job,
        reason: "denial-resampling-weak-revise",
        denialResampled: true,
        exec,
        ctx,
        spawnReviewer,
      });
    }
  }
  const r = applyBoundReview(store, job && args.attempt === undefined ? { ...args, attempt: job.attempt } : args, sid);
  if (!r.ok || r.value.duplicate) return r;

  let latest = store.get();
  if (r.value.verdict === "revise" && latest) {
    const revStageId = r.value.stageId;
    const stageAudit = revStageId ? latest.lastDiffAudits?.[revStageId] : null;
    const changedFiles = (stageAudit?.changedFiles ?? []).map((f) => (typeof f === "string" ? f : f?.path ?? "")).filter(Boolean);
    const revImporters = stageAudit?.blastRadius?.reverseImporters ?? stageAudit?.blastRadius?.impactedFiles ?? [];
    const tainted = revStageId && r.value.kind === "stage"
      ? computeAirlockTaintClosure({ task: latest, stageId: revStageId, changedFiles, reverseImporters: revImporters })
      : new Set();
    if (tainted.size > 0) {
      const activeOwners = mentorRuntimeOwners.get(store);
      if (activeOwners) {
        for (const ow of activeOwners.values()) {
          if (ow?.taskId === latest.id && ow?.stageId && tainted.has(ow.stageId)) {
            try { ow.controller?.abort?.(new Error("airlock-taint-rollback")); } catch {}
          }
        }
      }
      const taintedRuns = (latest.nodeRuns ?? []).map((run) =>
        tainted.has(run.stageId) && ["accepted", "provisional", "reported", "awaiting-integration", "running"].includes(run.status)
          ? { ...run, status: "rework", attempt: (run.attempt ?? 1) + 1, batchId: null, workerSessionId: null }
          : run);
      const taintedJobs = (latest.reviewJobs ?? []).map((j) =>
        j.planVersion === latest.planVersion && tainted.has(j.stageId) && ["queued", "running"].includes(j.status)
          ? { ...j, status: "cancelled", updatedAt: Date.now() }
          : j);
      const prunedAirlocks = Object.fromEntries(Object.entries(latest.airlockPatches ?? {}).filter(([k]) => k !== revStageId && !tainted.has(k)));
      store.set({ ...latest, speculationDisabled: true, nodeRuns: taintedRuns, reviewJobs: taintedJobs, airlockPatches: prunedAirlocks });
      r.value.taintedInvalidated = [...tainted];
    } else if (latest.speculationDisabled !== true || latest.airlockPatches?.[revStageId]) {
      const prunedAirlocks = Object.fromEntries(Object.entries(latest.airlockPatches ?? {}).filter(([k]) => k !== revStageId));
      store.set({ ...latest, speculationDisabled: true, airlockPatches: prunedAirlocks });
    }
    latest = store.get();
    // v2.3 Bug 3 Fix: plan 审查打回属于规划期完善，不应作为代码质量故障扣减 trust-battery
    if (r.value.kind !== "plan" && cfg.stateDir && latest?.workspaceRoot) {
      try { await recordQualityOutcome(cfg.stateDir, latest.workspaceRoot, { outcome: "fault", faultKind: "quality" }); } catch {}
    }
  } else if (r.value.verdict === "pass" && r.value.kind === "stage" && latest) {
    const patch = {};
    if (latest.airlockPatches?.[r.value.stageId]) {
      patch.airlockPatches = Object.fromEntries(Object.entries(latest.airlockPatches ?? {}).filter(([k]) => k !== r.value.stageId));
    }
    // 复核 05：与快速放行共用 successorCheckpoints —— 只给「直接且唯一依赖本阶段」的待开工后继预填基线；
    // 空依赖（独立节点）不预填快照，改由真正开工时（node_start / 派工采集）按当时工作区采集。
    const acceptedSnap = latest.lastDiffAudits?.[r.value.stageId]?.currentSnapshot;
    const nextCheckpoints = successorCheckpoints(latest, r.value.stageId, acceptedSnap?.ok ? acceptedSnap : null);
    if (nextCheckpoints !== latest.stageCheckpoints) patch.stageCheckpoints = nextCheckpoints;
    if (Object.keys(patch).length > 0) {
      store.set({ ...latest, ...patch });
      latest = store.get();
    }
  }

  if (cfg.stateDir && latest?.phase === "completed") {
    await runPostCompletionHooks(store, cfg);
  } else if (cfg.stateDir && latest?.continuation?.kind === "rework-circuit-breaker" &&
      latest.injectedLessonFingerprints?.length && !latest.lessonFeedbackRecorded) {
    try {
      await recordLessonFeedback(cfg.stateDir, { fingerprints: latest.injectedLessonFingerprints, outcome: "harmful", workspaceRoot: latest.workspaceRoot });
      const afterFb = store.get();
      if (afterFb?.id === latest.id) store.set({ ...afterFb, lessonFeedbackRecorded: true });
    } catch {}
  }

  const started = r.value.verdict === "pass" && r.value.kind !== "completion" ? startTeam(ctx, store) : [];
  if (started.length) r.value.startedStages = started;
  const afterWakeCheck = store.get();
  const stillInFlight = (afterWakeCheck?.nodeRuns ?? []).some((n) => n && n.status === "running") ||
    (afterWakeCheck?.reviewJobs ?? []).some((j) => j.planVersion === afterWakeCheck?.planVersion && ["queued", "running"].includes(j.status));
  const nextCode = computeNextStep(afterWakeCheck)?.code;
  const completionPending = afterWakeCheck?.pendingCheckpoint?.kind === "completion" && afterWakeCheck?.team?.enabled === true;
  // 团队调度刚派出的新阶段或仍由运行时接手的阶段（交接中/待送审）都不属于主会话，避免审查 pass 的瞬间把主会话提前唤醒。
  const teamAttending = teamAttention(afterWakeCheck);
  const teamStillSettling = teamInFlightStages(store).length > 0;
  // 所有阶段已接受且没有团队异常时，scheduleTeam 会自动申请整体验收，主会话不必被阶段 pass 唤醒。
  const teamReadyToComplete = afterWakeCheck?.team?.enabled === true && nextCode === "READY_TO_COMPLETE" &&
    !afterWakeCheck?.team?.issue;
  // v2.3 Optimistic Async Plan Audit 纠偏：若异步计划审检出阻断项，优先 mid-flight agent.steer 实时拉回主会话
  if (job?.optimistic === true && r.value.kind === "plan" && r.value.verdict === "revise" && cfg.autoWakeMain !== false) {
    try {
      const mainResolved = ctx?.agents?.get?.(afterWakeCheck?.mainSessionId);
      const mainAgent = typeof mainResolved?.steer === "function" ? mainResolved : mainResolved?.agent;
      if (typeof mainAgent?.steer === "function") {
        const steerText = `[mentor] 后台异步计划审查发现阻断缺陷（reviewId=${r.value.reviewId}），请立即暂停当前改动、读取 mentor_task_status 中的阻断项并用 mentor_plan_amend 修订计划！`;
        const { createUserMessage } = await loadCreateUserMessage();
        const steerMsg = createUserMessage({
          source: { kind: "dsh-mentor-optimistic-plan-revise", taskId: afterWakeCheck?.id ?? null, reviewId: r.value.reviewId },
          content: [{ type: "text", text: steerText }],
        });
        await Promise.resolve(mainAgent.steer(steerMsg));
        r.value.steeredMain = true;
      }
    } catch {}
  }

  const automatic = r.value.verdict === "pass" && r.value.kind !== "completion" &&
    (job?.optimistic === true || started.length > 0 || teamAttending?.waiting === true || completionPending ||
      teamStillSettling || teamReadyToComplete ||
      (stillInFlight && (nextCode === "REVIEW_IN_PROGRESS" || nextCode === "WORK_IN_PROGRESS")));
  if (!automatic && !r.value.steeredMain) r.value.wake = await wakeMain(ctx, store, r.value, { enabled: cfg.autoWakeMain !== false });
  return r;
}

/** 整体验收请求：支持终审证书零增量复用与 TOCTOU 防护。 */
export async function handleCompletionRequest({ store, task, args, exec, ctx, cfg, tryFastFinalizeCompletion, spawnReviewer }) {
  const checkpoint = task?.pendingCheckpoint;
  if (task?.team?.enabled && task.enabled !== false && task.phase === "reviewing" &&
      checkpoint?.kind === "completion" && checkpoint.planVersion === task.planVersion) {
    const job = latestReviewJob(task, checkpoint);
    if (job && ["queued", "running"].includes(job.status)) {
      return { ok: true, value: { taskId: task.id, ...reviewDispatchReceipt(store, exec, task.id, job, true) } };
    }
    if (job?.status === "failed") {
      throw new MentorError(ERR.REVIEW_PENDING, "本轮整体验收失败，请用 mentor_review_retry 重试原检查点", { reviewJobId: job.id });
    }
  }
  const cp = requestCheckpoint(store, "completion", args.evidence);
  const fast = await tryFastFinalizeCompletion(store, cfg, { evidence: args.evidence });
  if (fast.fused) return fast.result;
  const curAfterFast = store.get();
  if (!curAfterFast || curAfterFast.id !== task.id || curAfterFast.planVersion !== cp.planVersion ||
      curAfterFast.phase !== PHASES.REVIEWING || curAfterFast.pendingCheckpoint?.kind !== "completion") {
    if (curAfterFast?.id === task.id && curAfterFast.phase === PHASES.COMPLETED) {
      return { ok: true, value: { taskId: task.id, phase: PHASES.COMPLETED, queued: false, duplicate: true } };
    }
    throw new MentorError(ERR.REVIEW_STALE, "整体验收校验期间任务状态已变化，请读取最新状态后重试", {
      phase: curAfterFast?.phase ?? null,
      planVersion: curAfterFast?.planVersion ?? null,
    });
  }
  return { ok: true, value: { taskId: task.id, ...await spawnReviewer(ctx, store, exec, cp) } };
}
