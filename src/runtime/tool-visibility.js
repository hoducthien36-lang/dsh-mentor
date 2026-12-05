/**
 * v2.0 M0 · Token-0 静态主会话工具目录（Manus「Mask, Don't Remove」KV-Cache 保卫战）
 *
 * 实证根因：DeepSeek 自动磁盘前缀缓存与 Frontier KV-Cache 从 Token 0 严格逐字节匹配，
 * `TOOLS` 目录位于 Token 0 占 11,512 字符 (~3,598 tokens)。v1.0.0 在主会话切阶段时通过
 * 13 处条件动态显隐工具，每切一次阶段就整链炸毁 KV-Cache。
 *
 * v2.0 规则：
 *   1. `mentor_review_waive` 与无会话身份永远不可见；
 *   2. 子会话（reviewer / worker / 陌生会话）保持严格最小权限收窄不变；
 *   3. 主会话（`!task || sid === task.mainSessionId`）26 个非 waive 工具在全生命周期
 *      保持 100% 静态不变；动作合法性与阶段门禁由 `handlers.js` 与 `ctx.tools.guard`
 *      在运行时返回结构化错误码与 nextStep 引导，彻底消除 KV-Cache 击穿。
 */

export const STATIC_MAIN_CATALOG = true;

export function mentorToolVisible(name, task, sid, _step) {
  if (!sid || name === "mentor_review_waive") return false;
  if (task && sid !== task.mainSessionId) {
    const reviewer = task.reviewJobs?.some(j => j.sessionId === sid && j.planVersion === task.planVersion &&
      ["running", "queued"].includes(j.status));
    if (reviewer) return name === "mentor_task_status" || name === "mentor_review_apply";
    const activeWorkerRun = task.nodeRuns?.find(r => r.workerSessionId === sid && r.status === "running");
    if (activeWorkerRun) {
      const stage = task.stages?.find(s => s.id === activeWorkerRun.stageId);
      const collaboration = Boolean(task.team?.enabled || stage?.receiptInputs?.length);
      return name === "mentor_task_status" && collaboration;
    }
    return false;
  }
  // 主会话固定暴露全部非 waive 工具，确保跨阶段 Token-0 工具目录字节级不变
  return true;
}
