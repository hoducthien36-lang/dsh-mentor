import { HANDLERS, finishOperation, markOperationStart } from "../tools/handlers.js";
import { ERR } from "../errors.js";

export const COMMAND_ACTIONS = Object.freeze([
  "mentor_task_approve",
  "mentor_task_pause",
  "mentor_task_resume",
  "mentor_task_clear",
  "mentor_task_restore",
  "mentor_task_off",
  "mentor_task_on",
  "mentor_review_retry",
  "mentor_task_continue",
  "mentor_review_waive",
  "mentor_team_start",
  "mentor_team_direction",
  "mentor_finding_close",
  "mentor_session_takeover",
  "mentor_lesson_accept",
  "mentor_lesson_dismiss",
  "mentor_stage_rollback",
  "mentor_rigor_set",
  "mentor_profile_set",
  "mentor_clarify_answer",
  "mentor_receipt_build",
  "mentor_passport_export",
  "mentor_trace_export",
]);

export async function dispatchCommand(store, payload, dispatch) {
  // 2026-11-08 修：fail 原来只带 code/message，调用方拿不到任何可操作信息。
  // 现在支持第三参 details，并给 E_UNKNOWN_ACTION 带上可用动作清单。
  const fail = (code, message, details) => ({
    ok: false,
    error: { code, message, ...(details === undefined ? {} : { details }) },
  });
  const action = payload?.action;
  const params = payload?.params ?? {};
  const task = store.get();
  const operationId = typeof params.operationId === "string" && params.operationId ? params.operationId : null;

  if (!COMMAND_ACTIONS.includes(action)) {
    return fail("E_UNKNOWN_ACTION", "不支持的面板操作", {
      known: [...COMMAND_ACTIONS],
      action: action ?? null,
    });
  }
  if (!task || params.taskId !== task.id) {
    return fail("E_STALE_TASK", "任务已改变，请刷新后重试", {
      expectedTaskId: params.taskId,
      currentTaskId: task?.id ?? null,
    });
  }
  if (params.revision !== task.revision) {
    return fail("E_STALE_REVISION", "任务状态已更新，请刷新后重试", {
      taskId: task.id,
      expectedRevision: params.revision,
      currentRevision: task.revision,
    });
  }

  // P1-3：选取 store 时不登记；只有任务/版本校验通过后才 markOperationStart。
  // 版本过期直接返回的请求不会在台账里留下 pending 记录，后续无关写入也就无从误确认。
  if (operationId) {
    try {
      markOperationStart(store, { operationId, action, taskId: task.id });
    } catch {}
  }

  let result;
  try {
    result = await (dispatch
      ? dispatch(action, params)
      : HANDLERS[action]?.(store, params));
  } catch (err) {
    result = {
      ok: false,
      code: err?.code ?? "E_CONTROL_FAILED",
      message: String(err?.message ?? err),
      details: err?.details,
    };
  }

  // P1-3：完成结算必须晚于任务状态持久化；提供 flush 的 store 先等写盘。
  let persistError = null;
  if (operationId) {
    try {
      if (typeof store?.flushStrict === "function") await store.flushStrict();
      else if (typeof store?.flush === "function") await store.flush();
    } catch (err) {
      persistError = String(err?.message ?? err);
    }
  }

  // P1-3：持久化失败时 RPC 必须返回失败，不能把原成功结果透给调用方；
  // R3D P2：错误码改由集中目录 ERR.PERSIST_FAILED（E_PERSIST_FAILED）提供，并与台账 failed 记录保持一致。
  let envelope;
  if (persistError) {
    envelope = fail(ERR.PERSIST_FAILED, "状态持久化失败，操作结果未写入磁盘", {
      operationId,
      action,
      cause: persistError,
      ...(result?.ok === true ? {} : { causeCode: result?.code ?? "E_CONTROL_FAILED" }),
      ...(result?.details === undefined ? {} : { causeDetails: result.details }),
    });
  } else {
    envelope = result?.ok
      ? { ok: true, value: result.value }
      : fail(result?.code ?? "E_CONTROL_FAILED", result?.message ?? "操作失败", result?.details);
  }

  // P1-3：按 operationId 独立结算（同 store 可并发多个 operationId）。
  // 只有该命令完整返回且持久化完成后才写 done；否则写 failed。
  if (operationId) {
    try {
      const current = store?.get?.();
      const rev = Number.isInteger(current?.revision)
        ? current.revision
        : (Number.isInteger(result?.value?.revision) ? result.value.revision : null);
      const ok = result?.ok === true && !persistError;
      finishOperation(store, {
        operationId,
        action,
        taskId: params.taskId ?? current?.id ?? null,
        status: ok ? "done" : "failed",
        resultRevision: rev,
        error: ok ? null : (persistError ? `状态持久化失败：${persistError}` : (result?.message ?? "操作失败")),
      });
    } catch {}
  }
  return envelope;
}
