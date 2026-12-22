/**
 * dsh-mentor 适配层：阶段上报（mentor_stage_report）三段式流水线。
 *   1. runStagePreGate       —— Diff 审计 + 零增量/分层/循环依赖/防改测试拦截 + 前置硬检查 & 多语言只读语法检查；
 *   2. enrichAndDispatchStage —— 按改动文件类型按需计算 Blast Radius(复用 workspaceStateKey) / Slop / 行为契约，
 *                                单次批量落盘并分流 Ship 极速直通 / Show 推测流水线 / 1-Turn 独立审查。
 */

import { ERR, MentorError } from "../errors.js";
import { readEvidenceText } from "../review/evidence-reader.js";
import {
  runStagePrechecks,
  runAutoSyntaxPrechecksAll,
  runScopedChangedTestPrechecks,
  DEFAULT_PRECHECK_TIMEOUT_MS,
} from "../runtime/prechecks.js";
import { extractDiffHazards } from "../review/hazard-extractor.js";
import { loadSuppressionMatcher } from "../runtime/lessons.js";
import { captureWorkspaceSnapshot, computeStageDiffAudit } from "../runtime/workspace-diff.js";
import { computeSnapshotBoundFileDigests } from "../runtime/checkpoints.js";
import { scanDiffForTampering } from "../runtime/tamper-scan.js";
import { escalateRigorOnReport, classifyChangeRisk, RIGOR_TIERS, RISK_TIERS } from "../runtime/rigor.js";
import { readTrustBattery, recordQualityOutcome, evaluateSpeculationGuard, checkCoalescedWatermark } from "../runtime/trust-battery.js";
import { verifyAndPinMcpTools } from "../runtime/mcp-schema-pin.js";
import { setPhase } from "../runtime/phase-writer.js";
import { PHASES } from "../state/machine.js";
import { updateTeam } from "../runtime/team.js";
import { evaluateArchitectureFitness } from "../runtime/policy-cascade.js";
import { checkZeroDeltaSubmission, computeDiffFingerprint, inferBehavioralContractsAndMetamorphicHints } from "../runtime/verification-intel.js";
import { pathsOverlap } from "../tools/parallel.js";

const JS_TS_CODE_EXT_RE = /\.(?:[cm]?[jt]sx?)$/iu;
const ANY_CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|rb|php|sh|bash|ps1|c|cc|cpp|h|hpp|sql)$/iu;
// R3 P2-7：差异快照与受审文件摘要分两次读取，不一致即作废整份差异重采；连续不一致则 fail-closed。
const MAX_STAGE_DIFF_SNAPSHOT_ATTEMPTS = 3;

function relPathOf(entry) {
  return (typeof entry === "string" ? entry : entry?.path ?? "").replace(/\\/gu, "/");
}

function relPathKey(entry) {
  const norm = relPathOf(entry).replace(/^\.\//u, "");
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

/**
 * v2.5.1 P2-6：收集其他阶段“已验证的助手回执”文件指纹。
 * 只有回执记录且当前内容仍与指纹一致的文件才可归属给该阶段；未知改动不在此列，不会被忽略。
 */
function buildAttributionReceipts(task, currentStageId) {
  const receipts = [];
  for (const run of task?.nodeRuns ?? []) {
    if (!run || !run.stageId || run.stageId === currentStageId) continue;
    if (run.status === "pending") continue;
    const report = run.reports?.at(-1);
    if (!report || report.planVersion !== task.planVersion) continue;
    // v2.5.1 P2-5：引用证据与实际写入归属分离——只有仍对应当前轮次（报告 attempt 与 run 当前 attempt 一致）的
    // 报告回执才可作为归属凭据；被退回的旧报告只保留引用价值，不再排除他人的未声明/越界文件。
    const runAttempt = Number.isInteger(run.attempt) ? run.attempt : 1;
    const reportAttempt = Number.isInteger(report.attempt) ? report.attempt : 1;
    if (reportAttempt !== runAttempt) continue;
    const files = [];
    const seen = new Set();
    const add = (file, textSha256) => {
      if (typeof file !== "string" || !file || typeof textSha256 !== "string" || !textSha256) return;
      const key = relPathKey(file);
      if (seen.has(key)) return;
      seen.add(key);
      files.push({ file, textSha256 });
    };
    for (const f of report.evidenceFiles ?? []) add(f?.file, f?.textSha256);
    for (const binding of report.bindings ?? []) add(binding?.file?.file, binding?.file?.textSha256);
    if (files.length) receipts.push({ stageId: run.stageId, attempt: runAttempt, planVersion: task.planVersion, files });
  }
  return receipts;
}

/** v2.5.1 P2-7：把阶段负责范围（writePaths）内的变更文件与 unified diff 单独取出。 */
function scopedDiffInputs(diffRes, stageDef) {
  const writePaths = (Array.isArray(stageDef?.writePaths) ? stageDef.writePaths : [])
    .filter((p) => typeof p === "string" && p.trim());
  const changedAll = diffRes?.allChangedFiles ?? diffRes?.audit?.changedFiles ?? [];
  const unifiedDiff = typeof diffRes?.unifiedDiff === "string" ? diffRes.unifiedDiff : "";
  if (!writePaths.length) return { changedFiles: changedAll, unifiedDiff };
  const changedFiles = changedAll.filter((f) => writePaths.some((wp) => pathsOverlap(wp, relPathOf(f))));
  const keys = new Set(changedFiles.map((f) => relPathKey(f)));
  const scopedUnified = unifiedDiff
    .split(/(?=^diff --git )/mu)
    .filter((section) => {
      const firstLine = section.split(/\r?\n/u, 1)[0] ?? "";
      const m = firstLine.match(/^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/u);
      if (!m) return false;
      return keys.has(relPathKey(m[1])) || keys.has(relPathKey(m[2]));
    })
    .join("");
  return { changedFiles, unifiedDiff: scopedUnified };
}

function computeScopedDiffFingerprint(diffRes, stageDef) {
  if (!(stageDef?.writePaths?.length > 0)) return null;
  const { changedFiles, unifiedDiff } = scopedDiffInputs(diffRes, stageDef);
  return computeDiffFingerprint(unifiedDiff, changedFiles);
}

/**
 * v2.5.1 P2-4：统一的阶段 Diff 审计条目构造器（主会话上报与助手自动上报共用）。
 * diffFingerprint 与 scopeDiffFingerprint 成对生成，保证自动上报后原样返工也能被零增量检查拦截。
 */
export function buildStageAuditEntry({ hostDiffResult, stageDef = null, extra = null } = {}) {
  if (!hostDiffResult?.ok) return null;
  const changedAll = hostDiffResult.allChangedFiles ?? hostDiffResult.audit?.changedFiles ?? [];
  const diffFingerprint = computeDiffFingerprint(hostDiffResult.unifiedDiff ?? "", changedAll);
  const scopeDiffFingerprint = computeScopedDiffFingerprint(hostDiffResult, stageDef);
  return {
    ...(hostDiffResult.audit ?? {}),
    diffFingerprint,
    ...(scopeDiffFingerprint ? { scopeDiffFingerprint } : {}),
    ...(extra && typeof extra === "object" ? extra : {}),
    ...(hostDiffResult.reviewedFileDigests && typeof hostDiffResult.reviewedFileDigests === "object"
      ? { reviewedFileDigests: hostDiffResult.reviewedFileDigests }
      : {}),
    // R3 P2-7：记录摘要绑定的快照身份，供终审核验摘要与差异快照同源（旧审计缺该字段按原样处理）。
    ...(typeof hostDiffResult.reviewedDigestsSnapshotKey === "string" && hostDiffResult.reviewedDigestsSnapshotKey
      ? { reviewedDigestsSnapshotKey: hostDiffResult.reviewedDigestsSnapshotKey }
      : {}),
    currentSnapshot: hostDiffResult.currentSnapshot,
  };
}

/** 统一收集阶段全部显式前置检查（全局 stagePrechecks + 阶段 prechecks + 关联验收项 verifyCmd）。 */
export function collectStagePrechecks(task, stageDef, settings = null) {
  if (!task || !stageDef) return [];
  const criterionVerifyPrechecks = (task.criteria ?? [])
    .filter((c) => c && (stageDef.criterionIds ?? []).includes(c.id) && typeof c.verifyCmd === "string" && c.verifyCmd.trim())
    .map((c) => ({
      id: `verify_${c.id}`,
      label: `criterion ${c.id}: ${c.verifyCmd.trim().slice(0, 48)}`,
      command: c.verifyCmd.trim(),
    }));
  return [
    ...(settings?.stagePrechecks ?? []),
    ...(Array.isArray(stageDef.prechecks) ? stageDef.prechecks : []),
    ...criterionVerifyPrechecks,
  ];
}

/** 阶段上报前置门禁（Diff 审计 → 确定性防作弊/架构拦截 → Shell & 多语言自动语法硬检查）。 */
export async function runStagePreGate({ store, task, args, human, cfg }) {
  const result = {
    precheckResult: null,
    hostDiffResult: null,
    tamperScanResult: null,
    preBlastRadius: null,
    rigorTierBeforeReport: task?.rigor?.tier ?? null,
  };
  if (!task) return result;

  const stageDef = (task.stages ?? []).find((s) => s && s.id === args.stageId);
  const planMatches = args.planVersion === undefined || args.planVersion === task.planVersion;
  const stageRun = (task.nodeRuns ?? []).find((r) => r && r.stageId === args.stageId);
  const reportAttempt = args.attempt ?? stageRun?.attempt ?? 1;

  // 1) 宿主计算真实工作区 Diff + 零增量/分层/循环依赖/防改测试静态扫描
  if (stageDef && planMatches && store.settings?.enableDiffAudit !== false && task.workspaceRoot) {
    // 未显式开工时，只借用真实前置阶段的最新验收快照。
    let baseline = task.stageCheckpoints?.[args.stageId] ?? null;
    if (!baseline?.ok) {
      for (const id of stageDef.dependsOn ?? []) {
        const snap = task.lastDiffAudits?.[id]?.currentSnapshot;
        if (snap?.ok && (task.nodeRuns ?? []).some(r => r.stageId === id && r.status === "accepted") &&
            (!baseline?.ok || snap.at > baseline.at)) baseline = snap;
      }
    }
    if (!baseline?.ok) {
      baseline = task.stageCheckpoints?.__task__ ?? null;
    }
    if (baseline?.ok) {
      try {
        const diffAuditArgs = {
          workspaceRoot: task.workspaceRoot,
          stateDir: store.settings?.stateDir ?? "",
          taskId: task.id,
          baseline,
          evidenceRefs: args.evidenceRefs ?? [],
          writePaths: stageDef.writePaths ?? [],
          ignorePaths: task.repoPolicy?.ignorePaths ?? [],
          attributionReceipts: buildAttributionReceipts(task, args.stageId),
          // v2.5.1 P2-5：归属回执的有效性由当前计划版本与各阶段当前 attempt 共同界定（退回后的旧报告不再有效）
          attributionPlanVersion: task.planVersion,
          attributionAttempts: new Map(
            (task.nodeRuns ?? [])
              .filter((run) => run?.stageId)
              .map((run) => [run.stageId, Number.isInteger(run.attempt) ? run.attempt : 1]),
          ),
        };
        // R3 P2-7：差异快照与受审文件摘要必须同源。摘要按实时工作区取；取完后重采快照核对仍是同一快照，
        // 不一致即作废本轮差异整轮重采（fail-closed，重采仍有竞态则拦截上报）。
        let diffRes = null;
        const digestAttempts = [];
        for (let snapshotAttempt = 1; snapshotAttempt <= MAX_STAGE_DIFF_SNAPSHOT_ATTEMPTS; snapshotAttempt += 1) {
          const candidate = await computeStageDiffAudit(diffAuditArgs);
          if (!candidate.ok) { diffRes = candidate; break; }
          const candidateChanged = candidate.allChangedFiles ?? candidate.audit?.changedFiles ?? [];
          const digestBound = await computeSnapshotBoundFileDigests({
            workspaceRoot: task.workspaceRoot,
            entries: candidateChanged,
            snapshot: candidate.currentSnapshot,
            recaptureSnapshot: () => captureWorkspaceSnapshot({
              workspaceRoot: task.workspaceRoot,
              stateDir: store.settings?.stateDir ?? "",
              taskId: task.id,
              focusPaths: [
                ...(stageDef.writePaths ?? []),
                ...(args.evidenceRefs ?? []).map((ref) => (typeof ref === "string" ? ref : ref?.file)).filter(Boolean),
              ],
              ignorePaths: task.repoPolicy?.ignorePaths ?? [],
            }),
          });
          if (digestBound.ok) {
            // 复核 11：记录本阶段受审当时各变更文件的内容摘要，供多阶段终审复用核验「最后版本确已受审」。
            candidate.reviewedFileDigests = digestBound.digests;
            candidate.reviewedDigestsSnapshotKey = digestBound.snapshotKey;
            diffRes = candidate;
            break;
          }
          digestAttempts.push({
            attempt: snapshotAttempt,
            reason: digestBound.reason ?? "unknown",
            ...(digestBound.expected ? { expected: digestBound.expected } : {}),
            ...(digestBound.actual ? { actual: digestBound.actual } : {}),
          });
        }
        if (!diffRes) {
          throw new MentorError(
            ERR.PRECHECK_FAILED,
            `阶段 ${args.stageId} 差异快照与受审文件摘要两次读取不一致（重采 ${digestAttempts.length} 次仍失败：${digestAttempts.map((a) => a.reason).join("、") || "unknown"}），已作废本次差异采集，请等工作区写入稳定后重试上报`,
            { stageId: args.stageId, snapshotDigestMismatch: true, attempts: digestAttempts },
          );
        }
        if (diffRes.ok) {
          result.hostDiffResult = diffRes;
          const changedAll = diffRes.allChangedFiles ?? diffRes.audit.changedFiles ?? [];
          const stageHasObserve = (stageDef.criterionIds ?? []).some((cid) => (task.criteria ?? []).some((c) => c?.id === cid && c.observe));

          const snapshotKey = diffRes.currentSnapshot?.treeSha || diffRes.currentSnapshot?.manifestDigest;
          const prevStageAudit = task.lastDiffAudits?.[args.stageId] ?? null;
          // v2.5.1 P2-7：优先按当前阶段负责文件（writePaths）的完整内容摘要比较，
          // 兄弟阶段修改无关文件不再让零增量判定失效；旧审计缺 scopeDigest 时回退原整项目摘要比较。
          const scopeDigest = diffRes.audit?.scopeDigest ?? null;
          const prevScopeDigest = prevStageAudit?.scopeDigest ?? null;
          const hasScopedDigest = typeof scopeDigest === "string" && typeof prevScopeDigest === "string";
          const sameScope = hasScopedDigest
            ? scopeDigest === prevScopeDigest
            : Boolean(snapshotKey) && snapshotKey === (prevStageAudit?.currentSnapshot?.treeSha || prevStageAudit?.currentSnapshot?.manifestDigest);
          if (
            store.settings?.enableZeroDeltaGuard !== false &&
            !human &&
            reportAttempt >= 2 &&
            (stageDef.writePaths?.length ?? 0) > 0 &&
            !stageHasObserve &&
            sameScope &&
            !diffRes.hasUnhashedFiles &&
            !diffRes.truncated &&
            !diffRes.incomplete &&
            !prevStageAudit?.truncated &&
            !prevStageAudit?.incomplete
          ) {
            const scoped = hasScopedDigest ? scopedDiffInputs(diffRes, stageDef) : null;
            const zd = checkZeroDeltaSubmission({
              previousDiffAudit: hasScopedDigest
                ? { ...prevStageAudit, diffFingerprint: prevStageAudit?.scopeDiffFingerprint ?? null }
                : prevStageAudit,
              currentUnifiedDiff: scoped ? scoped.unifiedDiff : diffRes.unifiedDiff,
              currentChangedFiles: scoped ? scoped.changedFiles : changedAll,
              attempt: reportAttempt,
              truncated: Boolean(diffRes.truncated),
              incomplete: Boolean(diffRes.incomplete),
              // v2.5.1 P2-4：上一轮审计缺 scopeDiffFingerprint（旧版自动上报）但阶段范围内容摘要一致时，
              // 仍按零增量拦截，避免“缺指纹直接放行”。
              scopeContentUnchanged: hasScopedDigest && sameScope,
            });
            if (zd.blocked) throw new MentorError(ERR.PRECHECK_FAILED, zd.reason, { stageId: args.stageId, zeroDelta: zd });
          }

          if (task.repoPolicy?.layerRules?.length > 0) {
            const fit = evaluateArchitectureFitness({
              policy: task.repoPolicy,
              changedFiles: changedAll,
              readFileContent: (rel) => { try { return readEvidenceText(task.workspaceRoot, rel); } catch { return null; } },
            });
            if (!fit.ok) {
              const detailMsg = fit.violations.slice(0, 3).map((v) => `${v.file} -> ${v.importSpec}（${v.remediation}）`).join("；");
              throw new MentorError(ERR.PRECHECK_FAILED, `架构适应度门禁拦截（${fit.violations.length} 处分层违规）：${detailMsg}`, { stageId: args.stageId, architectureFitness: fit });
            }
          }

          if (task.repoPolicy?.forbidCircularImports && store.settings?.enableBlastRadius !== false && task.workspaceRoot && changedAll.length > 0) {
            const snapStateKey = diffRes.currentSnapshot?.treeSha || diffRes.currentSnapshot?.manifestDigest || null;
            const { computeBlastRadius } = await import("../runtime/blast-radius.js");
            result.preBlastRadius = computeBlastRadius({ workspaceRoot: task.workspaceRoot, changedFiles: changedAll, workspaceStateKey: snapStateKey });
            if (result.preBlastRadius?.ok && result.preBlastRadius.circularImports?.length > 0) {
              const cycleMsg = result.preBlastRadius.circularImports.slice(0, 3).map((c) => c.join(" -> ")).join("；");
              throw new MentorError(ERR.PRECHECK_FAILED, `.mentor/policy.json 禁止循环依赖（检出 ${result.preBlastRadius.circularImports.length} 处）：${cycleMsg}`, { stageId: args.stageId, circularImports: result.preBlastRadius.circularImports });
            }
          }

          if (store.settings?.enableTamperScan !== false) {
            result.tamperScanResult = scanDiffForTampering({
              unifiedDiff: diffRes.unifiedDiff,
              changedFiles: changedAll,
              testChangePolicy: stageDef.testChangePolicy ?? "none",
              readCurrentFile: (rel) => { try { return readEvidenceText(task.workspaceRoot, rel); } catch { return null; } },
            });
            if (!result.tamperScanResult.ok) {
              const latestBeforeThrow = store.get();
              if (latestBeforeThrow?.id === task.id) {
                const escalatedOnTamper = escalateRigorOnReport({
                  current: latestBeforeThrow.rigor ?? null,
                  diffAudit: diffRes.audit,
                  tamperScan: result.tamperScanResult,
                  precheckResult: null,
                  attempt: reportAttempt,
                });
                const blockedScopeFingerprint = computeScopedDiffFingerprint(diffRes, stageDef);
                const blockedAuditEntry = {
                  ...diffRes.audit,
                  ...(blockedScopeFingerprint ? { scopeDiffFingerprint: blockedScopeFingerprint } : {}),
                  tamperScan: {
                    ok: false,
                    policy: result.tamperScanResult.policy,
                    blocks: result.tamperScanResult.blocks,
                    warnings: result.tamperScanResult.warnings,
                    unifiedDiffExcerpt: String(diffRes.unifiedDiff ?? "").slice(0, 4096),
                  },
                  currentSnapshot: diffRes.currentSnapshot,
                };
                store.set({
                  ...latestBeforeThrow,
                  rigor: escalatedOnTamper,
                  speculationDisabled: true,
                  lastDiffAudits: { ...(latestBeforeThrow.lastDiffAudits ?? {}), [args.stageId]: blockedAuditEntry },
                });
                if (cfg.stateDir && latestBeforeThrow.workspaceRoot) {
                  try { await recordQualityOutcome(cfg.stateDir, latestBeforeThrow.workspaceRoot, { outcome: "fault", faultKind: "security" }); } catch {}
                }
              }
              const summary = result.tamperScanResult.blocks.map((b) => `[${b.rule}] ${b.file}${b.line ? ":" + b.line : ""} ${b.summary}`).join("；");
              throw new MentorError(
                ERR.PRECHECK_FAILED,
                `阶段 ${args.stageId} 命中测试防作弊硬拦截（${result.tamperScanResult.blocks.length} 项）：${summary}。如确属合法删除/重做测试，请在计划阶段显式声明 testChangePolicy`,
                { stageId: args.stageId, tamperScan: result.tamperScanResult, diffAudit: diffRes.audit },
              );
            }
          }
          if (diffRes.incomplete === true || diffRes.truncated === true || diffRes.hasUnhashedFiles === true) {
            result.preGateError = `diff-audit-incomplete:${diffRes.truncated ? "truncated" : diffRes.hasUnhashedFiles ? "unhashed-large-files" : "unreadable"}`;
          }
        } else {
          result.preGateError = `diff-audit-failed:${diffRes.reason || "unknown"}`;
        }
      } catch (err) {
        if (err instanceof MentorError) throw err;
        result.preGateError = String(err?.message ?? err);
        process.stderr.write(`[dsh-mentor] stage pre-gate warning (${args.stageId}): ${result.preGateError}\n`);
      }
    }
  }

  // 2) 显式前置硬检查（含 criterion.verifyCmd，CAS 缓存）+ 多语言只读安全语法检查
  if (store.settings?.enablePrechecks !== false && stageDef && planMatches) {
    const prechecks = collectStagePrechecks(task, stageDef, store.settings);
    const wsDigest = result.hostDiffResult?.currentSnapshot?.treeSha || result.hostDiffResult?.currentSnapshot?.manifestDigest || null;
    const allowPrecheckCache = !(task.rigor?.tier === RIGOR_TIERS.STRICT && reportAttempt >= 2);
    if (prechecks.length > 0) {
      result.precheckResult = await runStagePrechecks({
        workspaceRoot: task.workspaceRoot,
        prechecks,
        timeoutMs: store.settings?.precheckTimeoutMs,
        runner: store.settings?.precheckRunner,
        workspaceDigest: wsDigest,
        useCache: allowPrecheckCache,
        repoPolicy: task.repoPolicy ?? null,
      });
    }
    const syntaxTargets = result.hostDiffResult?.allChangedFiles ?? result.hostDiffResult?.audit?.changedFiles ?? [];
    if (store.settings?.enableAutoSyntaxPrecheck !== false && syntaxTargets.length > 0 && (!result.precheckResult || result.precheckResult.ok)) {
      const autoRes = await runAutoSyntaxPrechecksAll({
        workspaceRoot: task.workspaceRoot,
        changedFiles: syntaxTargets,
        timeoutMs: Math.min(store.settings?.precheckTimeoutMs ?? DEFAULT_PRECHECK_TIMEOUT_MS, 15_000),
        useCache: allowPrecheckCache,
      });
      if (autoRes.total > 0 || !autoRes.ok) {
        result.precheckResult = result.precheckResult
          ? {
              ok: result.precheckResult.ok && autoRes.ok,
              total: result.precheckResult.total + autoRes.total,
              passed: result.precheckResult.passed + autoRes.passed,
              failed: result.precheckResult.failed + autoRes.failed,
              durationMs: result.precheckResult.durationMs + autoRes.durationMs,
              cacheHits: (result.precheckResult.cacheHits ?? 0) + (autoRes.cacheHits ?? 0),
              cacheSavedMs: (result.precheckResult.cacheSavedMs ?? 0) + (autoRes.cacheSavedMs ?? 0),
              results: [...result.precheckResult.results, ...autoRes.results],
            }
          : autoRes;
      }
    }
    // v2.3: 范围改动单测自动发现并执行（仅针对改动列表里使用 node:test / unittest 的测试文件，15s 硬上限 + CAS 缓存）
    if (store.settings?.enableScopedTestPrecheck !== false && syntaxTargets.length > 0 && (!result.precheckResult || result.precheckResult.ok)) {
      const scopedRes = await runScopedChangedTestPrechecks({
        workspaceRoot: task.workspaceRoot,
        changedFiles: syntaxTargets,
        workspaceDigest: wsDigest,
        timeoutMs: Math.min(store.settings?.precheckTimeoutMs ?? DEFAULT_PRECHECK_TIMEOUT_MS, 15_000),
        useCache: allowPrecheckCache,
      });
      if (scopedRes.total > 0) {
        result.precheckResult = result.precheckResult
          ? {
              ok: result.precheckResult.ok && scopedRes.ok,
              total: result.precheckResult.total + scopedRes.total,
              passed: result.precheckResult.passed + scopedRes.passed,
              failed: result.precheckResult.failed + scopedRes.failed,
              durationMs: result.precheckResult.durationMs + scopedRes.durationMs,
              cacheHits: (result.precheckResult.cacheHits ?? 0) + (scopedRes.cacheHits ?? 0),
              cacheSavedMs: (result.precheckResult.cacheSavedMs ?? 0) + (scopedRes.cacheSavedMs ?? 0),
              results: [...result.precheckResult.results, ...scopedRes.results],
            }
          : scopedRes;
      }
    }
    if (result.precheckResult) {
      const afterPrecheck = store.get();
      if (!afterPrecheck || afterPrecheck.id !== task.id || afterPrecheck.planVersion !== task.planVersion ||
          store.shuttingDown || !["active", "reviewing"].includes(afterPrecheck.phase)) {
        throw new MentorError(ERR.STALE_PLAN, "前置硬检查执行期间任务或计划已变化，请读取当前状态后再上报");
      }
      const precheckRecord = { at: Date.now(), ...result.precheckResult };
      const updatedRuns = (afterPrecheck.nodeRuns ?? []).map((run) =>
        run && run.stageId === args.stageId ? { ...run, lastPrecheck: precheckRecord } : run);
      const escalated = afterPrecheck.rigor
        ? escalateRigorOnReport({
            current: afterPrecheck.rigor,
            diffAudit: result.hostDiffResult?.audit ?? null,
            tamperScan: result.tamperScanResult,
            precheckResult: result.precheckResult,
            attempt: reportAttempt,
          })
        : null;
      store.set({
        ...afterPrecheck,
        ...(escalated ? { rigor: escalated } : {}),
        nodeRuns: updatedRuns,
        lastPrechecks: { ...(afterPrecheck.lastPrechecks ?? {}), [args.stageId]: precheckRecord },
      });
      if (!result.precheckResult.ok) {
        const failedNames = result.precheckResult.results.filter((item) => !item.ok).map((item) => item.label).join("、");
        throw new MentorError(
          ERR.PRECHECK_FAILED,
          `阶段 ${args.stageId} 前置确定性硬检查未通过（${result.precheckResult.failed}/${result.precheckResult.total} 失败：${failedNames}），已拦截上报且未启动独立审查，请修复后重新上报`,
          { stageId: args.stageId, precheck: result.precheckResult },
        );
      }
    }
  }
  return result;
}

/** 阶段上报后置：按需分析影响面/契约/风险分轨、单次批量落盘并分流 Ship / Show / 独立审查。 */
export function successorCheckpoints(current, stageId, acceptedSnap) {
  let nextCheckpoints = current.stageCheckpoints;
  if (acceptedSnap) {
    const stages = current.stages ?? [];
    for (const next of stages) {
      if (!next?.id || next.id === stageId) continue;
      // 复核 05：只给「直接且唯一依赖本阶段」的待开工后继继承已验收基线。
      // 空依赖（独立节点）或多依赖节点不预填，改由真正开工时按当时工作区重新采集。
      const deps = Array.isArray(next.dependsOn) ? next.dependsOn : [];
      if (deps.length !== 1 || deps[0] !== stageId) continue;
      if (nextCheckpoints?.[next.id]?.ok) continue;
      const run = (current.nodeRuns ?? []).find((n) => n && n.stageId === next.id);
      if (run && run.status !== "pending") continue;
      nextCheckpoints = { ...nextCheckpoints, [next.id]: acceptedSnap };
    }
  }
  return nextCheckpoints;
}

export async function enrichAndDispatchStage({ store, ctx, cfg, exec, args, r, preState, startTeam, spawnReviewer }) {
  const { precheckResult, hostDiffResult, tamperScanResult, preBlastRadius, rigorTierBeforeReport } = preState;
  let current = store.get();
  const escalated = escalateRigorOnReport({
    current: current?.rigor ?? null,
    diffAudit: hostDiffResult?.ok ? hostDiffResult.audit : null,
    tamperScan: tamperScanResult,
    precheckResult,
    attempt: r.value.attempt ?? 1,
  });
  const upgradedOverall = Boolean(rigorTierBeforeReport && escalated.tier !== rigorTierBeforeReport) || escalated.upgraded;
  const rigorFinal = upgradedOverall
    ? { ...escalated, previousTier: rigorTierBeforeReport ?? escalated.previousTier, upgraded: true }
    : escalated;

  let auditEntry = null;
  let mutationResult = null;
  let refreshedMcpAlerts = null;

  if (hostDiffResult?.ok) {
    const changedAll = hostDiffResult.allChangedFiles ?? hostDiffResult.audit.changedFiles ?? [];
    const stageDefForScope = (current?.stages ?? []).find((s) => s && s.id === args.stageId) ?? null;
    const hasJsTsChange = changedAll.some((f) => JS_TS_CODE_EXT_RE.test(relPathOf(f)));
    const hasAnyCodeChange = hasJsTsChange || changedAll.some((f) => ANY_CODE_EXT_RE.test(relPathOf(f)));
    const snapStateKey = hostDiffResult.currentSnapshot?.treeSha || hostDiffResult.currentSnapshot?.manifestDigest || null;

    let blastRadius = preBlastRadius;
    if (!blastRadius && hasJsTsChange && store.settings?.enableBlastRadius !== false && current?.workspaceRoot) {
      try {
        const { computeBlastRadius } = await import("../runtime/blast-radius.js");
        blastRadius = computeBlastRadius({ workspaceRoot: current.workspaceRoot, changedFiles: changedAll, workspaceStateKey: snapStateKey });
      } catch {}
    }
    let slopScan = null;
    if (hasAnyCodeChange && (hostDiffResult.audit?.totalDiffLines ?? 0) >= 15 && store.settings?.enableSlopDetector !== false && current?.workspaceRoot && hostDiffResult.unifiedDiff) {
      try {
        const { detectDiffCopyPasteSlop } = await import("../runtime/slop-detector.js");
        slopScan = detectDiffCopyPasteSlop({ workspaceRoot: current.workspaceRoot, unifiedDiff: hostDiffResult.unifiedDiff });
      } catch {}
    }
    const contractIntel = hasJsTsChange && current?.workspaceRoot
      ? inferBehavioralContractsAndMetamorphicHints({
          changedFiles: changedAll,
          readFileContent: (rel) => { try { return readEvidenceText(current.workspaceRoot, rel); } catch { return null; } },
        })
      : { contracts: [], metamorphicHints: [] };

    let diffHazards = null;
    if (store.settings?.enableHazardExtractor !== false && hostDiffResult.unifiedDiff) {
      const [extraRules, isSuppressed] = await Promise.all([
        import("../review/rule-compiler.js")
          .then(({ loadCompiledGuardRules }) => loadCompiledGuardRules({ stateDir: cfg?.stateDir ?? store.settings?.stateDir ?? "", workspaceRoot: current?.workspaceRoot ?? "" }))
          .catch(() => []),
        loadSuppressionMatcher(cfg?.stateDir ?? store.settings?.stateDir ?? "", { workspaceRoot: current?.workspaceRoot ?? "" }).catch(() => null),
      ]);
      diffHazards = extractDiffHazards(hostDiffResult.unifiedDiff, changedAll, { extraRules, isSuppressed });
    }

    auditEntry = buildStageAuditEntry({
      hostDiffResult,
      stageDef: stageDefForScope,
      extra: {
        ...(blastRadius?.ok ? { blastRadius } : {}),
        ...(slopScan ? { slopScan } : {}),
        ...(diffHazards?.hazards?.length ? { diffHazards } : {}),
        ...(contractIntel.contracts.length ? { behavioralContracts: contractIntel.contracts } : {}),
        ...(contractIntel.metamorphicHints.length ? { metamorphicHints: contractIntel.metamorphicHints } : {}),
        ...(tamperScanResult ? {
          tamperScan: {
            ok: tamperScanResult.ok,
            policy: tamperScanResult.policy,
            blocks: tamperScanResult.blocks,
            // v2.3 Bug 2 Fix: slopScan 仅作为审核辅助提示挂在 auditEntry.slopScan，不再混入 tamperScan.warnings 误触发 ASK
            warnings: [...(tamperScanResult.warnings ?? [])],
            unifiedDiffExcerpt: String(hostDiffResult.unifiedDiff ?? "").slice(0, 4096),
          },
        } : {}),
      },
    });

    const [mutRes, mcpPinRes] = await Promise.all([
      (store.settings?.enableDiffMutation === true && rigorFinal.tier === RIGOR_TIERS.STRICT &&
        store.settings?.mutationTestSpec && current?.workspaceRoot && hostDiffResult.unifiedDiff)
        ? import("../runtime/diff-mutation.js")
            .then(({ runDiffScopedMutationTest }) => runDiffScopedMutationTest({ workspaceRoot: current.workspaceRoot, unifiedDiff: hostDiffResult.unifiedDiff, testSpec: store.settings.mutationTestSpec }))
            .catch(() => null)
        : Promise.resolve(null),
      (store.settings?.enableMcpSchemaPin !== false && typeof ctx?.tools?.list === "function")
        ? Promise.resolve(ctx.tools.list()).then((tools) => verifyAndPinMcpTools({ stateDir: store.settings?.stateDir ?? "", tools })).catch(() => null)
        : Promise.resolve(null),
    ]);
    mutationResult = mutRes;
    if (mcpPinRes?.alerts?.length) refreshedMcpAlerts = mcpPinRes.alerts;
  }

  const trustBattery = cfg.stateDir && current?.workspaceRoot
    ? await readTrustBattery(cfg.stateDir, current.workspaceRoot).catch(() => null)
    : null;

  // 防异步竞态覆盖：loadCompiledGuardRules / runDiffScopedMutationTest / readTrustBattery 跨多个 await，
  // 落盘与派发前必须重读最新状态并校验任务/计划版本、活跃态以及当前阶段仍停留在同一轮次 reported 状态，
  // 杜绝并发 revise 或 mentor_rework_stage 后被快轨覆写为 accepted/provisional。
  const freshAfterAsync = store.get();
  const freshRun = (freshAfterAsync?.nodeRuns ?? []).find((n) => n && n.stageId === args.stageId);
  if (current && (!freshAfterAsync || freshAfterAsync.id !== current.id ||
      freshAfterAsync.planVersion !== current.planVersion || store.shuttingDown ||
      ["paused", "archived", "completed"].includes(freshAfterAsync.phase) ||
      !freshRun || freshRun.status !== "reported" || freshRun.attempt !== r.value.attempt)) {
    r.value = { ...r.value, staleAborted: true, reviewQueued: false };
    return;
  }
  current = freshAfterAsync ?? current;
  // 跨 await 重算单调严格度，避免并发人工 `/mentor rigor strict` 被过期快照降级覆盖
  const refreshedEscalated = escalateRigorOnReport({
    current: current?.rigor ?? rigorFinal,
    diffAudit: hostDiffResult?.ok ? hostDiffResult.audit : null,
    tamperScan: tamperScanResult,
    precheckResult,
    attempt: r.value.attempt ?? 1,
  });
  const effectiveRigor = refreshedEscalated.tier !== rigorFinal.tier ? refreshedEscalated : rigorFinal;

  const riskAssessment = classifyChangeRisk({
    rigor: effectiveRigor,
    diffAudit: hostDiffResult?.ok ? hostDiffResult.audit : null,
    unifiedDiff: hostDiffResult?.unifiedDiff ?? "",
    blastRadius: auditEntry?.blastRadius ?? preBlastRadius ?? null,
    tamperScan: tamperScanResult,
    slopScan: auditEntry?.slopScan ?? null,
    precheckResult,
    lastDiffAudits: current?.lastDiffAudits ?? null,
    stageId: args.stageId,
    trustBattery,
    repoPolicy: current?.repoPolicy ?? null,
    userExplicit: Boolean(current?.rigor?.userExplicit),
    defaultRigor: store.settings?.defaultRigor ?? cfg.defaultRigor,
    attempt: r.value.attempt ?? 1,
  });

  // 单次合并落盘（把原 3 次串行 store.set 合并为 1 次）
  if (current) {
    const precheckRecord = precheckResult ? (current.lastPrechecks?.[args.stageId] ?? { at: Date.now(), ...precheckResult }) : null;
    const updatedRuns = (precheckRecord || hostDiffResult?.ok)
      ? (current.nodeRuns ?? []).map((run) => {
          if (!run || run.stageId !== args.stageId) return run;
          return {
            ...run,
            ...(precheckRecord ? { lastPrecheck: precheckRecord } : {}),
            ...(hostDiffResult?.ok ? { lastDiffAudit: hostDiffResult.audit } : {}),
          };
        })
      : current.nodeRuns;
    store.set({
      ...current,
      ...(hostDiffResult?.ok || upgradedOverall ? { rigor: effectiveRigor } : {}),
      nodeRuns: updatedRuns,
      ...(auditEntry ? { lastDiffAudits: { ...(current.lastDiffAudits ?? {}), [args.stageId]: auditEntry } } : {}),
      ...(mutationResult ? { lastMutations: { ...(current.lastMutations ?? {}), [args.stageId]: mutationResult } } : {}),
      ...(refreshedMcpAlerts ? { mcpSchemaAlerts: refreshedMcpAlerts } : {}),
      lastRiskTier: riskAssessment.riskTier,
      ...(riskAssessment.reviewLane ? { lastReviewLane: riskAssessment.reviewLane } : {}),
      ...(trustBattery ? { trustBatterySnapshot: trustBattery } : {}),
    });
    current = store.get();
  }

  if (precheckResult) r.value = { ...r.value, precheck: precheckResult };
  if (hostDiffResult?.ok) {
    r.value = {
      ...r.value,
      diffAudit: hostDiffResult.audit,
      ...(mutationResult ? { mutation: mutationResult } : {}),
      ...(refreshedMcpAlerts ? { mcpSchemaAlerts: refreshedMcpAlerts } : {}),
      ...(tamperScanResult?.warnings?.length ? { tamperWarnings: tamperScanResult.warnings } : {}),
      ...(upgradedOverall ? { rigorUpgraded: rigorFinal } : {}),
    };
  } else if (upgradedOverall) {
    r.value = { ...r.value, rigorUpgraded: rigorFinal };
  }

  const issue = current?.team?.issue;
  if (issue?.startsWith(args.stageId + " 上报待处理：") || issue === args.stageId + " 已返回，等待主会话核对证据后上报。") {
    updateTeam(store, { issue: null });
    current = store.get() ?? current;
  }

  const watermark = checkCoalescedWatermark(current);
  const isMultiStage = (current?.stages?.length ?? 0) > 1;
  const canShipFastTrack = !preState.preGateError &&
    riskAssessment.riskTier === RISK_TIERS.SHIP &&
    !watermark.mustCheckpoint &&
    store.settings?.enableShipAutoAccept !== false &&
    isMultiStage;

  if (canShipFastTrack) {
    const shipRuns = (current.nodeRuns ?? []).map((run) =>
      run && run.stageId === args.stageId
        ? {
            ...run,
            status: "accepted",
            verifiedBy: "deterministic-gates",
            deterministicReceipt: {
              diffFingerprint: auditEntry?.diffFingerprint ?? null,
              precheckOk: true,
              tamperScanOk: tamperScanResult?.ok !== false,
              at: Date.now(),
            },
          }
        : run);
    const nextAirlock = current.airlockPatches?.[args.stageId]
      ? Object.fromEntries(Object.entries(current.airlockPatches).filter(([k]) => k !== args.stageId))
      : current.airlockPatches;
    const acceptedSnap = hostDiffResult?.currentSnapshot?.ok ? hostDiffResult.currentSnapshot : null;
    const nextCheckpoints = successorCheckpoints(current, args.stageId, acceptedSnap);
    store.set({
      ...current,
      nodeRuns: shipRuns,
      ...(nextAirlock !== current.airlockPatches ? { airlockPatches: nextAirlock } : {}),
      ...(nextCheckpoints !== current.stageCheckpoints ? { stageCheckpoints: nextCheckpoints } : {}),
      updatedAt: Date.now(),
    });
    const afterShip = store.get();
    const hasRemaining = (afterShip?.stages ?? []).some((s) => !(afterShip.nodeRuns ?? []).some((n) => n.stageId === s.id && n.status === "accepted"));
    if (hasRemaining && afterShip?.phase === PHASES.REVIEWING) setPhase(store, PHASES.ACTIVE);
    const started = startTeam(ctx, store, exec?.agent);
    r.value = {
      ...r.value,
      riskTier: RISK_TIERS.SHIP,
      shipAccepted: true,
      verifiedBy: "deterministic-gates",
      reviewQueued: false,
      ...(started.length ? { startedStages: started } : {}),
    };
    return;
  }

  const specGuard = evaluateSpeculationGuard(current);
  const canShowSpeculative = !preState.preGateError &&
    riskAssessment.riskTier === RISK_TIERS.SHOW &&
    !watermark.mustCheckpoint &&
    store.settings?.enableSpeculativePipeline !== false &&
    isMultiStage &&
    Boolean(current?.team?.enabled) &&
    specGuard.allowed;
  if (canShowSpeculative) {
    const provRuns = (current.nodeRuns ?? []).map((run) =>
      run && run.stageId === args.stageId ? { ...run, status: "provisional" } : run);
    store.set({ ...current, nodeRuns: provRuns, updatedAt: Date.now() });
    if (store.get()?.phase === PHASES.REVIEWING) setPhase(store, PHASES.ACTIVE);
  }
  const dispatch = await spawnReviewer(ctx, store, exec, {
    kind: "stage",
    stageId: args.stageId,
    attempt: r.value.attempt,
    riskTier: riskAssessment.riskTier,
    unifiedDiff: hostDiffResult?.unifiedDiff ?? "",
  });
  let specStarted = [];
  if (canShowSpeculative) {
    if (dispatch?.queued === true) {
      specStarted = startTeam(ctx, store, exec?.agent);
    } else {
      // 审查未能入队时撤销 provisional 乐观标记，严禁在无审查员托管状态下派发下游
      const curAfterFail = store.get();
      if (curAfterFail?.id === current.id) {
        const revertedRuns = (curAfterFail.nodeRuns ?? []).map((run) =>
          run && run.stageId === args.stageId && run.status === "provisional" ? { ...run, status: "reported" } : run);
        store.set({ ...curAfterFail, nodeRuns: revertedRuns, updatedAt: Date.now() });
      }
    }
  }
  r.value = {
    ...r.value,
    riskTier: riskAssessment.riskTier,
    ...(canShowSpeculative ? { provisional: true } : {}),
    ...(specStarted.length ? { speculativeStarted: specStarted } : {}),
    ...(watermark.mustCheckpoint ? { coalescedWatermark: watermark } : {}),
    reviewQueued: dispatch?.queued === true,
    reviewDispatch: dispatch,
  };
}
