/**
 * phase 的唯一写入口（契约见 test/contract-state-machine.test.mjs 的 T3）。
 *
 * 为什么要有这个模块：状态机（`src/state/machine.js`）定义了合法转移表，
 * 但历史上很多地方直接 `store.set({ ...task, phase })` 把它绕过去了 ——
 * 检查点路径因此在真实链路上制造了转移表里根本不存在的边
 * （`awaiting-approval → reviewing`、`reviewing → planning`），
 * 每次 `plan_submit` 都会发生一次。
 *
 * 本模块把「改 phase」收敛成一步：
 *   1. `transition()` 先断言目标边合法，并 revision+1；
 *   2. `store.set(next, { phaseWriter: true })` 让 store 知道这次变更是授权的。
 *
 * 任何绕过本模块的 phase 变更都会被 store 以 `E_PHASE_WRITE_BYPASS` 拒绝
 * （见 `src/tools/handlers.js` 的 createMemoryStore；包装 store 负责透传 meta）。
 *
 * 设计边界：只依赖 machine + errors，不 import handlers（避免循环依赖）。
 */

import { PHASES, isPhase, transition } from "../state/machine.js";
import { ERR, MentorError } from "../errors.js";

/** 暂停恢复 / 归档撤销后可以继续执行的阶段（停在 paused 之外的真实目标）。 */
const RESUME_TARGETS = Object.freeze([
  PHASES.PLANNING,
  PHASES.AWAITING_APPROVAL,
  PHASES.ACTIVE,
  PHASES.REVIEWING,
]);

/**
 * completed 是否仍有完成态依据（结构层面：阶段已验收、无未关闭阻断项、最近审查 pass 等）。
 * 证据指纹核对属于护照校验，这里只负责拦住「状态已被改坏却仍自称 completed」的恢复。
 */
export function isCompletionStateIntact(task) {
  if (!task || typeof task !== "object") return false;
  if ((task.findings ?? []).some((f) => f && f.severity === "blocking" && f.status !== "closed")) return false;
  if ((task.reviewJobs ?? []).some((j) => j && j.planVersion === task.planVersion && ["queued", "running"].includes(j.status))) {
    return false;
  }
  const runs = Array.isArray(task.nodeRuns) ? task.nodeRuns : [];
  const lastByStage = new Map();
  for (const run of runs) {
    if (run && run.stageId) lastByStage.set(run.stageId, run);
  }
  const stages = Array.isArray(task.stages) ? task.stages : [];
  for (const stage of stages) {
    const run = lastByStage.get(stage?.id);
    if (!run || run.status !== "accepted") return false;
  }
  // 仍在运行/返工/待定的节点（例如强制导入漂移证据后重开的阶段）都说明完成态已失效。
  for (const run of lastByStage.values()) {
    if (run.status !== "accepted") return false;
  }
  return true;
}

/**
 * 解析暂停恢复 / 归档撤销后真正继续执行的阶段。
 * 非法或失效的 prePausePhase / preArchivePrePausePhase 不能直接采用：
 *  - 缺失 / paused / archived / 未知阶段 → 按批准情况兜底；
 *  - reviewing 但当前计划未批准 → planning（已批准则 active），避免绕过计划审批；
 */
export function normalizeResumeTarget(task, rawTarget) {
  let target = rawTarget;
  if (!target || target === PHASES.PAUSED || target === PHASES.ARCHIVED || !RESUME_TARGETS.includes(target)) {
    target = task?.approvedPlanVersion ? PHASES.ACTIVE : PHASES.PLANNING;
  }
  if (target === PHASES.REVIEWING) {
    const planApproved = (task?.approvedPlanVersion ?? null) === (task?.planVersion ?? 0);
    target = planApproved ? PHASES.ACTIVE : PHASES.PLANNING;
  }
  return target;
}

/**
 * 归档任务实际应恢复到的阶段（P1-1）。
 * 不能只看外层 archived：preArchivePhase 是历史记录，
 *  - 缺失 / 非法 → 按批准情况兜底；
 *  - reviewing 未批准 → planning（已批准 → active）；
 *  - completed 但完成态已失效（阶段被重开等）→ 降级 active，绝不恢复成「阶段 rework、任务 completed」。
 */
export function resolveArchivedRestoreTarget(task) {
  if (!task || task.phase !== PHASES.ARCHIVED) return null;
  let target = task.preArchivePhase;
  if (!target || target === PHASES.ARCHIVED || !isPhase(target)) {
    target = task.approvedPlanVersion ? PHASES.ACTIVE : PHASES.PLANNING;
  }
  if (target === PHASES.REVIEWING) {
    const planApproved = (task.approvedPlanVersion ?? null) === (task.planVersion ?? 0);
    target = planApproved ? PHASES.ACTIVE : PHASES.PLANNING;
  }
  if (target === PHASES.COMPLETED && !isCompletionStateIntact(task)) target = PHASES.ACTIVE;
  return target;
}

/**
 * store 只认这个标记。
 *
 * 用一次性冻结对象而不是可伪造的字符串：调用方必须拿到同一个引用，
 * 随手 `{ phaseWriter: true }` 也等价 —— 真正拦住的是「完全没走 setPhase」的写入，
 * 而不是防恶意代码（同进程内本就无所谓恶意）。
 */
export const PHASE_WRITE_FLAG = Object.freeze({ phaseWriter: true });

/**
 * 变更当前任务的 phase。
 *
 * @param {{get:Function,set:Function}} store 任何带 get/set 的 store（内存/持久化/代理都行）
 * @param {string} to 目标 phase
 * @param {object} [patch] 同一次转移要合并的字段（revision/updatedAt 由 transition 负责）
 * @returns {object} 新的任务对象
 * @throws {MentorError} E_NO_TASK（无任务）/ E_ILLEGAL_TRANSITION（转移表不允许）
 */
export function setPhase(store, to, patch = {}) {
  const task = store?.get?.();
  if (!task) {
    throw new MentorError(ERR.NO_TASK, "当前没有任务，不能变更 phase", { to: to ?? null });
  }
  const next = transition(task, to, patch);
  store.set(next, PHASE_WRITE_FLAG);
  return next;
}

/**
 * 人工撤销归档专用写入口（保持 archived 在常规状态机里仍是无出边终态，
 * 只有显式人工恢复命令才能经本入口带 PHASE_WRITE_FLAG 恢复）。
 */
export function restorePhase(store, to, patch = {}) {
  const task = store?.get?.();
  if (!task) {
    throw new MentorError(ERR.NO_TASK, "当前没有任务，无法恢复归档");
  }
  if (task.phase !== PHASES.ARCHIVED) {
    throw new MentorError(ERR.ILLEGAL_TRANSITION, `只有已归档任务才能撤销归档，当前是 ${task.phase}`, {
      phase: task.phase,
    });
  }
  if (!isPhase(to) || to === PHASES.ARCHIVED) {
    throw new MentorError(ERR.ILLEGAL_TRANSITION, `无效的恢复目标阶段：${String(to)}`, { to: to ?? null });
  }
  // P1-1：恢复目标必须等于「实际可恢复阶段」——由 preArchivePhase / 完成态复核 / 计划审批推导而来，
  // 不以调用方传入的 to 为准；不一致直接拒绝，避免绕过完成态复核或恢复到 preArchivePhase 之外的状态。
  const expected = resolveArchivedRestoreTarget(task);
  if (expected && to !== expected) {
    throw new MentorError(
      ERR.ILLEGAL_TRANSITION,
      `恢复目标 ${to} 与任务实际可恢复阶段 ${expected} 不一致，已拒绝恢复`,
      { to, expected, preArchivePhase: task.preArchivePhase ?? null },
    );
  }
  const next = {
    ...task,
    ...patch,
    phase: to,
    revision: (task.revision ?? 0) + 1,
    updatedAt: Date.now(),
    ...(to !== PHASES.COMPLETED ? { completedAt: null, completionEvidence: null } : {}),
  };
  store.set(next, PHASE_WRITE_FLAG);
  return next;
}
