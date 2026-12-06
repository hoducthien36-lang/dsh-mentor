/**
 * dsh-mentor 适配层：失败信封归一化、重启中断恢复与按身份过滤的可执行引导。
 */

import { ERR, failureGuidance } from "../errors.js";
import { computeNextStep } from "../state/guard.js";

export function failure(e) {
  return {
    ok: false,
    code: e?.code ?? "E_MENTOR",
    message: String(e?.message ?? e),
    details: e?.details,
  };
}

export function matchesTask(task, expect) {
  return (
    Boolean(task) &&
    task.id === expect.taskId &&
    task.planVersion === expect.planVersion &&
    (expect.mainSessionId === undefined || task.mainSessionId === expect.mainSessionId)
  );
}

export function recoverInterrupted(store, reason, expect = null) {
  const task = store.get();
  if (expect && !matchesTask(task, expect)) return { applied: false, reason: "task-changed" };
  if (!task) return { applied: false, reason: "no-task" };
  const interrupted =
    (task.reviewJobs ?? []).some((j) => ["queued", "running"].includes(j.status)) ||
    (task.nodeRuns ?? []).some((r) => r.status === "running") ||
    (task.delegations ?? []).some((d) => d.status === "running");
  if (!interrupted) return { applied: false, reason: "no-interrupted-work" };
  const now = Date.now();
  store.set({
    ...task,
    reviewJobs: (task.reviewJobs ?? []).map((j) =>
      ["queued", "running"].includes(j.status)
        ? { ...j, status: "failed", error: reason, updatedAt: now }
        : j,
    ),
    nodeRuns: (task.nodeRuns ?? []).map((r) =>
      r.status === "running"
        ? {
            ...r,
            status: "rework",
            attempt: (r.attempt ?? 0) + 1,
            batchId: null,
            workerSessionId: null,
            failedReason: reason,
          }
        : r,
    ),
    delegations: (task.delegations ?? []).map((d) =>
      d.status === "running" ? { ...d, status: "cancelled", reason } : d,
    ),
    revision: (task.revision ?? 0) + 1,
    updatedAt: now,
  });
  return { applied: true };
}

/* ------------------------------------------------------------------ *
 * Round 3：失败结果的统一收口（可执行引导）
 *
 * 任何失败（抛出的 MentorError 或 handler 返回的 {ok:false}）都在这里补上：
 *   nextStep        —— 有任务时就是 computeNextStep，且 allowedActions 已按身份过滤
 *   allowedActions  —— 绝不给 reviewer / worker 推荐主会话动作
 *   humanActions    —— 只能由人做的操作（批准 / 放行 / 修状态文件）
 *   retryable       —— 原样重放是否可能成功
 *   recovery        —— wait / refresh / correct-input / retry / human / none
 *
 * 只补充缺失字段，不覆盖 handler 自己写的 details；工具信封形状不变：
 * { ok:false, code, message, details }。
 * ------------------------------------------------------------------ */
export const REVIEWER_ACTIONS = new Set(["mentor_task_status", "mentor_review_apply"]);
export const WORKER_ACTIONS = new Set(["mentor_task_status", "mentor_team_context", "mentor_team_note", "mentor_team_deliver"]);

/** 调用者身份：主会话 / 独立审查员 / 助手 / 其它。 */
export function callerRole(task, sid) {
  if (!task) return "main";
  if (!sid) return "guest";
  if (sid === task.mainSessionId) return "main";
  if ((task.reviewJobs ?? []).some(job => job?.sessionId === sid)) return "reviewer";
  if ((task.nodeRuns ?? []).some(run => run?.workerSessionId === sid) ||
      (task.workers ?? []).some(worker => worker?.sessionId === sid)) return "worker";
  return "guest";
}

export function humanActionsFor(code, details) {
  const out = [];
  for (const value of Array.isArray(details?.humanCommands) ? details.humanCommands : []) {
    if (typeof value === "string" && value.trim()) out.push(value.trim());
  }
  if (code === ERR.SELF_REVIEW_UNAUTHORIZED) out.push("/mentor waive <理由>");
  if (code === ERR.STATE_CORRUPT && !out.length) out.push("检查 stateDir 下的 mentor-task.json，或从 quarantine 目录恢复后用 mentor_task_status 复核");
  return [...new Set(out)];
}

export function guidedFailure(result, { task = null, sid = null, human = false } = {}) {
  if (!result || result.ok !== false) return result;
  const role = callerRole(task, sid);
  const guidance = failureGuidance(result.code);
  const baseNextStep = task ? computeNextStep(task) : null;
  let allowedActions = [...(baseNextStep ? baseNextStep.allowedActions : ["mentor_task_create"])];
  if (role === "reviewer") allowedActions = allowedActions.filter((name) => REVIEWER_ACTIONS.has(name));
  else if (role === "worker") allowedActions = allowedActions.filter((name) => WORKER_ACTIONS.has(name));
  else if (role !== "main") allowedActions = [];
  if (!human) {
    allowedActions = allowedActions.filter((name) => name !== "mentor_review_waive" && name !== "mentor_finding_close");
    if (task?.requireApproval) allowedActions = allowedActions.filter((name) => name !== "mentor_task_approve");
  }
  if (task && !["archived", "completed"].includes(task.phase)) {
    allowedActions = allowedActions.filter((name) => name !== "mentor_task_create");
  }
  allowedActions = [...new Set(allowedActions)];
  const nextStep = baseNextStep ? { ...baseNextStep, allowedActions } : null;
  const source = result.details && typeof result.details === "object" ? result.details : {};
  const details = { ...source };
  if (details.nextStep === undefined && nextStep) details.nextStep = nextStep;
  if (details.allowedActions === undefined) details.allowedActions = allowedActions;
  const humanActions = humanActionsFor(result.code, details);
  if (details.humanActions === undefined && humanActions.length) details.humanActions = humanActions;
  if (details.retryable === undefined) details.retryable = guidance.retryable;
  if (details.recovery === undefined) details.recovery = guidance.recovery;
  return { ok: false, code: result.code, message: result.message, details };
}

export function guidanceContext(registry, exec) {
  const sid = exec?.agent?.session?.id ?? null;
  let task = null;
  try {
    const store = exec?.store ?? (sid ? registry?.findSession?.(sid) : null);
    task = store?.get?.() ?? null;
  } catch {
    task = null;
  }
  return { task, sid };
}
