/**
 * dsh-mentor 适配层：审查唤醒队列、主会话空闲等待与裁决/失败批处理投递。
 */

import { resolveAgentOptions } from "../runtime/model-routing.js";
import { computeNextStep } from "../state/guard.js";
import { loadCreateUserMessage } from "../runtime/host-message.js";
import { sameReviewScope } from "../review/job-scope.js";
import { appendWakeDispatch, buildPlanWakeMessage, buildWakeMessage } from "../review/wake.js";
import { teamAttention } from "../runtime/team.js";

/* ------------------------------------------------------------------ *
 * 自动审查：stage_report 成功之后起一个 reviewer 子会话
 *
 * 对照 dsh-task-supervisor/patched/lib/index.mjs:4708-4759 的写法：
 *   ctx.agents.create({ sessionId, parentAgent, meta: childSessionMeta(...) })
 *   → session.append("subagent/descriptor", snapshotSubagentDescriptor(...))
 *   → handle.agent.followup(createUserMessage({...}))
 * 目的：不再依赖人工调 mentor_review_apply 才能把 reviewing 推出去。
 * ------------------------------------------------------------------ */

export const REVIEWER_PREFIX = "mentor-review-";

/** reviewer 投递消息的超时窗口（ms）。超过即视为派发失败，写进 reviewDispatches。 */
export const REVIEW_FOLLOWUP_TIMEOUT_MS = 15000;

/**
 * 给 followup 的返回值加超时窗口。
 *
 * followup 可能返回 void（同步投递）、也可能返回 Promise。两种都要能等：
 *   - void → 立即 resolve
 *   - Promise → 与超时竞速；超时 timer 用 unref 避免拖住进程退出
 */
export function withFollowupTimeout(pending, ms, signal = null) {
  if (!pending || typeof pending.then !== "function") return Promise.resolve();
  if (signal?.aborted) {
    // 挂上静音 catch，避免原 pending 随后异步 reject 触发 unhandledRejection
    Promise.resolve(pending).catch(() => {});
    return Promise.reject(signal.reason ?? new Error("cancelled"));
  }
  let timer = null;
  let onAbort = null;
  const cleanup = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (signal && onAbort) { signal.removeEventListener("abort", onAbort); onAbort = null; }
  };
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      cleanup();
      reject(new Error(`followup 超时 ${ms}ms`));
    }, ms);
    if (timer && typeof timer.unref === "function") timer.unref();
    if (signal) {
      onAbort = () => {
        cleanup();
        reject(signal.reason ?? new Error("cancelled"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  return Promise.race([
    Promise.resolve(pending).finally(cleanup),
    timeout,
  ]);
}

/**
 * Reviewer 子会话的 agentOptions：从主 agent 的 options 继承 provider/model。
 *
 * 对照 dsh-task-supervisor/patched/lib/index.mjs:3667-3686 的 reviewerOptions()：
 * 它还会去 ctx.sessionProjections 里读用户的模型选择，这里先做最稳的一档 ——
 * 直接继承主 agent 的当前 options。拿不到 provider/model 就返回 null，
 * 让调用方降级成 queued:false，而不是起一个必然报错的空会话。
 */
export function reviewerAgentOptions(main, route = null, opts = {}) {
  return resolveAgentOptions(main, route, opts);
}

/**
 * 起 reviewer 子会话。任何一步失败都返回 {queued:false, reason}，
 * 让上报结果降级成「可人工推进」，绝不静默停在 reviewing。
 */
/* ------------------------------------------------------------------ *
 * Round 3：pendingMainReviews 由「单槽覆盖」升级为「每 store 队列」
 *
 * 旧实现只有一个槽位：并行审查接连完成时，后来的会 settle 掉先来的
 * （reason=superseded），主会话永远看不到被覆盖那条的裁决 —— 静默丢弃。
 *
 * 现在：
 *   · entries: Map<deliveryKey, notice> —— 所有未送达裁决各自排队；
 *   · flushing 单飞 —— 同一时刻只有一次投递在推进；
 *   · observed 与 notified 解耦 —— 主会话主动读到某条（即使只读了 stageId B）
 *     只把**实际返回过**的那条标 observed，未读项继续等待投递；
 *   · 投递时重新过滤仍有效的条目：单条保持原 source 形状，多条合并成一份
 *     带逐条阶段/attempt/planVersion/verdict 的摘要；只有 followup 真正成功
 *     才给每条记 notified 并调用各自 finish。失败写 continuation needs-attention
 *     并列出未送达 reviewJobIds。
 * ------------------------------------------------------------------ */
export const pendingMainReviews = new WeakMap();
export const mentorWakeInFlight = new WeakMap();
// A status read can finish before the reviewer has constructed its notification.
const reviewReceipts = new WeakMap();
function readNotice(store, notice) {
  const receipt = reviewReceipts.get(store);
  return !!receipt && receipt.taskId === store.get()?.id && receipt.jobs.get(notice.jobId) === notice.jobStatus;
}
export function reviewQueue(store) {
  let state = pendingMainReviews.get(store);
  if (!state) {
    state = { entries: new Map(), flushing: null };
    pendingMainReviews.set(store, state);
  }
  return state;
}
export function acknowledgeReviewSnapshot(store, value) {
  // Only acknowledge jobs actually returned, including stage-filtered snapshots.
  const jobs = value.reviewJobOnly ? (value.found ? [value.reviewJob] : []) : value.reviewJobs ?? [];
  let receipt = reviewReceipts.get(store);
  for (const job of jobs) {
    if (!["completed", "failed"].includes(job.status)) continue;
    if (receipt?.taskId !== value.taskId) {
      receipt = { taskId: value.taskId, jobs: new Map() };
      reviewReceipts.set(store, receipt);
    }
    receipt.jobs.set(job.id, job.status);
  }
  // 只把「本次真的返回过」的条目记为已观察：读 B 不能顺手把未读的 A 也结掉。
  const state = pendingMainReviews.get(store);
  if (!state?.entries?.size) return;
  for (const [key, entry] of [...state.entries]) {
    if (!readNotice(store, entry.notice)) continue;
    state.entries.delete(key);
    entry.observed = true;
    entry.result = { status: "skipped", reason: "main-read-status" };
    entry.notice.finish(entry.result);
  }
}
export function settlePendingReview(store, reason) {
  const state = pendingMainReviews.get(store);
  if (!state) return;
  if (state.retryTimer) {
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }
  for (const [key, entry] of [...state.entries]) {
    state.entries.delete(key);
    if (entry.result) continue;
    entry.result = { status: "skipped", reason };
    entry.notice.finish(entry.result);
  }
  // 保持飞行中状态对象不被删除，维护 single-flight 不变量，避免并发双发 followup
  if (!state.flushing) pendingMainReviews.delete(store);
}

function noticeLine(entry) {
  const n = entry.notice;
  const kind = n.kind === "plan" ? "计划审查" : n.kind === "completion" ? "整体验收" : "阶段 " + (n.stageId ?? "?");
  const verdict = n.verdict ?? (n.jobStatus === "failed" ? "审查失败" : "未知裁决");
  return `${kind} · attempt ${n.attempt ?? "?"} · planVersion ${n.planVersion ?? "?"} · ${verdict}`;
}

function failReviewBatch(store, entries, reason, taskId) {
  const state = pendingMainReviews.get(store);
  const activeEntries = entries.filter((e) => !e.result);
  if (!activeEntries.length) return false;
  try {
    const current = store.get();
    if (!store.shuttingDown && current?.id === taskId) {
      store.set({ ...current, continuation: {
        status: "needs-attention", kind: "review-delivery-failed",
        reviewJobIds: activeEntries.map(entry => entry.notice.jobId),
        at: Date.now(),
        reason: "审查结果未能送达主会话：" + reason + "。请读取 mentor_task_status 查看这些审查的裁决。",
      } });
    }
  } catch (error) {
    process.stderr.write("[dsh-mentor] review-delivery continuation: " + String(error?.message ?? error) + "\n");
  }
  for (const entry of activeEntries) {
    state?.entries.delete(entry.key);
    if (entry.result) continue;
    entry.result = { status: "failed", reason };
    entry.notice.finish(entry.result);
  }
  return false;
}

async function deliverReviewBatch(store, agent, entries, taskId) {
  if (entries.length === 1) {
    try {
      await withFollowupTimeout(agent.followup(entries[0].notice.message), REVIEW_FOLLOWUP_TIMEOUT_MS);
      return true;
    } catch (error) {
      return failReviewBatch(store, entries, "delivery-failed: " + String(error?.message ?? error), taskId);
    }
  }
  try {
    const { createUserMessage } = await loadCreateUserMessage();
    const text = "[mentor] 有 " + entries.length + " 条审查结果等待处理（按完成顺序）：\n" +
      entries.map((entry, index) => `${index + 1}. ${noticeLine(entry)}（${entry.notice.jobId}）`).join("\n") +
      "\n读取 mentor_task_status 查看完整记录后继续原任务；每条裁决都会单独留投递回执，未读的条目不会被丢弃。";
    const message = createUserMessage({
      source: { kind: "dsh-mentor-wake-batch", taskId,
        reviewJobIds: entries.map(entry => entry.notice.jobId),
        deliveryKeys: entries.map(entry => entry.key),
        stageIds: [...new Set(entries.map(entry => entry.notice.stageId).filter(Boolean))] },
      content: [{ type: "text", text }],
    });
    await withFollowupTimeout(agent.followup(message), REVIEW_FOLLOWUP_TIMEOUT_MS);
    return true;
  } catch (error) {
    return failReviewBatch(store, entries, "delivery-failed: " + String(error?.message ?? error), taskId);
  }
}

function deadReviewReason(store, entry, taskId) {
  const task = store.get();
  if (!task || task.id !== taskId) return "task-changed";
  if (store.settings?.autoWakeMain === false) return "auto-wake-disabled";
  if (entry.observed) return "main-read-status";
  if (readNotice(store, entry.notice)) return "main-read-status";
  if (!entry.notice.current()) return "review-no-longer-current";
  return null;
}

const FLUSH_WHEN_IDLE_TIMEOUT_MS = 15_000;
const MAX_FLUSH_IDLE_RETRIES = 60;

function flushReviewQueue(store, agent, state, taskId) {
  state.latestAgent = agent;
  state.latestTaskId = taskId;
  if (state.retryTimer) {
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }
  if (state.flushing) return state.flushing;
  state.flushing = (async () => {
    let reschedule = false;
    try {
      for (let guard = 0; guard < 32; guard++) {
        if (!state.entries.size) break;
        const curAgent = state.latestAgent ?? agent;
        const curTaskId = state.latestTaskId ?? taskId;
        // autoWakeMain === false 时直接跳过忙等，交由下方 deadReviewReason 立即清理，不空转 60 轮
        if (store.settings?.autoWakeMain !== false) {
          let spins = 0;
          let idleTimedOut = false;
          while (curAgent.status === "running" && typeof curAgent.whenIdle === "function" && spins < 8 &&
                 store.settings?.autoWakeMain !== false) {
            let timer = null;
            const res = await Promise.race([
              Promise.resolve(curAgent.whenIdle()).then(() => "idle", () => "idle"),
              new Promise((resolve) => {
                timer = setTimeout(() => resolve("timeout"), FLUSH_WHEN_IDLE_TIMEOUT_MS);
                timer.unref?.();
              }),
            ]).finally(() => { if (timer) clearTimeout(timer); });
            spins += 1;
            if (res === "timeout") { idleTimedOut = true; break; }
          }
          if (idleTimedOut || curAgent.status === "running") {
            state.idleRetries = (state.idleRetries ?? 0) + 1;
            if (state.idleRetries <= MAX_FLUSH_IDLE_RETRIES && !store.shuttingDown) {
              reschedule = true;
            } else {
              for (const [key, entry] of [...state.entries]) {
                state.entries.delete(key);
                if (entry.result) continue;
                entry.result = { status: "skipped", reason: "main-busy-timeout" };
                entry.notice.finish(entry.result);
              }
              state.idleRetries = 0;
            }
            break;
          }
        }
        state.idleRetries = 0;
        if (!state.entries.size) break;
        const live = [];
        for (const [key, entry] of [...state.entries]) {
          const reason = deadReviewReason(store, entry, entry.taskId ?? curTaskId);
          if (!reason) { live.push(entry); continue; }
          state.entries.delete(key);
          if (entry.result) continue;
          entry.result = { status: "skipped", reason };
          entry.notice.finish(entry.result);
        }
        if (!live.length) continue;
        const batchTaskId = live[0]?.taskId ?? curTaskId;
        const batchAgent = live[0]?.agent ?? curAgent;
        const sameTarget = live.filter((e) => (e.taskId ?? curTaskId) === batchTaskId && (e.agent ?? curAgent) === batchAgent);
        const sent = await deliverReviewBatch(store, batchAgent, sameTarget, batchTaskId);
        if (!sent) {
          // 若同窗口又有并发入队条目，不得搁浅在 state.entries 中
          if (state.entries.size > 0 && !store.shuttingDown) reschedule = true;
          break;
        }
        for (const entry of sameTarget) {
          state.entries.delete(entry.key);
          entry.notified = true;
          if (entry.result) continue;
          entry.result = { status: "sent", reason: null };
          entry.notice.finish(entry.result);
        }
      }
      if (state.entries.size > 0 && !reschedule && !store.shuttingDown) {
        reschedule = true;
      }
    } catch (error) {
      const errMsg = "flush-error: " + String(error?.message ?? error);
      process.stderr.write("[dsh-mentor] review queue flush: " + String(error?.message ?? error) + "\n");
      if (state.entries.size > 0) {
        failReviewBatch(store, [...state.entries.values()], errMsg, state.latestTaskId ?? taskId);
      }
    } finally {
      state.flushing = null;
      if (reschedule && state.entries.size > 0 && !store.shuttingDown) {
        if (state.retryTimer) clearTimeout(state.retryTimer);
        state.retryTimer = setTimeout(() => {
          state.retryTimer = null;
          if (state.entries.size > 0 && !store.shuttingDown) {
            void flushReviewQueue(store, state.latestAgent ?? agent, state, state.latestTaskId ?? taskId);
          }
        }, 2000);
        state.retryTimer.unref?.();
      }
    }
  })();
  return state.flushing;
}

export async function deliverReview(store, agent, notice) {
  const taskId = store.get()?.id ?? null;
  const stale = () => !notice.current() || store.settings?.autoWakeMain === false;
  const finish = (status, reason = null) => {
    const result = {status, reason};
    notice.finish(result);
    return result;
  };
  if (stale()) return finish("skipped", "review-no-longer-current");
  if (readNotice(store, notice)) return finish("skipped", "main-read-status");
  const state = reviewQueue(store);
  if (state.entries.has(notice.key)) return {status:"deferred", reason:"main-running"};
  const entry = { key: notice.key, notice, taskId, agent, observed: false, notified: false, result: null };
  state.entries.set(notice.key, entry);
  const flush = flushReviewQueue(store, agent, state, taskId);
  if (agent.status === "running") return {status:"deferred", reason:"main-running"};
  await flush;
  if (!entry.result && state.entries.has(entry.key)) return {status:"deferred", reason:"main-running"};
  return entry.result ?? {status:"skipped", reason:"not-delivered"};
}
export async function notifyReviewFailure(ctx, store, binding) {
  if (store.shuttingDown) return;
  let task = store.get();
  const job = task?.reviewJobs?.find((j) => j.id === binding.id);
  if (
    !job ||
    job.status !== "failed" ||
    job.interruptedByPauseAt != null ||
    job.failureNotification ||
    task.planVersion !== binding.planVersion ||
    task.enabled === false ||
    !["planning", "active", "reviewing"].includes(task.phase) ||
    task.reviewJobs.findLast((j) => sameReviewScope(j, job))?.id !== job.id
  ) {
    return;
  }
  const attempted = task.reviewJobs.some(
    (j) => sameReviewScope(j, job) && j.failureNotification?.attempted,
  );
  const allowed = store.settings?.autoWakeMain !== false && !attempted;
  const now = Date.now();
  const notification = {
    status: allowed ? "pending" : "suppressed",
    attempted: allowed,
    at: now,
    reason: attempted ? "scope-notification-limit" : allowed ? null : "auto-wake-disabled",
  };
  store.set({
    ...task,
    reviewJobs: task.reviewJobs.map((j) =>
      j.id === job.id ? { ...j, failureNotification: notification } : j,
    ),
    continuation: {
      status: "needs-attention",
      kind: "review-failed",
      reviewJobId: job.id,
      at: now,
      reason: `独立审查失败：${job.error || "未返回裁决"}。请查看原因后重试；持续失败需人工处理。`,
    },
  });
  if (!allowed) return;

  const taskId = task.id;
  const stillCurrent = () => {
    task = store.get();
    return (
      task?.id === taskId &&
      task.planVersion === binding.planVersion &&
      task.enabled !== false &&
      ["planning", "active", "reviewing"].includes(task.phase) &&
      task.reviewJobs?.findLast((j) => sameReviewScope(j, job))?.id === job.id &&
      task.reviewJobs.find((j) => j.id === job.id)?.status === "failed"
    );
  };
  const finish = (result) => {
    const current = store.get();
    if (current?.id === taskId) {
      store.set({
        ...current,
        reviewJobs: current.reviewJobs.map((j) =>
          j.id === job.id
            ? { ...j, failureNotification: { ...notification, ...result, at: Date.now() } }
            : j,
        ),
      });
    }
  };

  try {
    const resolved = ctx.agents?.get(defaultSessionIdOf(task.mainSessionId));
    const agent = typeof resolved?.followup === "function" ? resolved : resolved?.agent;
    if (!agent?.followup) throw new Error("main-session-gone");
    const { createUserMessage } = await loadCreateUserMessage();
    const message = createUserMessage({
      source: { kind: "dsh-mentor-review-failed", taskId, reviewJobId: job.id },
      content: [
        {
          type: "text",
          text: "[mentor] 独立审查失败，尚未产生有效裁决。先读取 mentor_task_status 查看 reviewJobs[].error。确认故障可恢复后可重试一次；仍失败则说明原因并等待人工处理，不得自动反复重试或自行放行。",
        },
      ],
    });
    await deliverReview(store, agent, {
      key: job.id,
      jobId: job.id,
      jobStatus: "failed",
      kind: job.kind ?? null,
      stageId: job.stageId ?? null,
      attempt: job.attempt ?? null,
      planVersion: job.planVersion ?? task.planVersion,
      verdict: null,
      current: stillCurrent,
      message,
      finish,
    });
  } catch (error) {
    finish({ status: "failed", reason: String(error?.message ?? error) });
  }
}

export function reviewDispatchReceipt(store, exec, taskId, job, duplicate = false) {
  const result = { queued: true, reviewJobId: job.id, reviewerSessionId: job.sessionId,
    ...(duplicate ? { duplicate: true } : {}) };
  const current = store.get();
  if (current?.id !== taskId || current.mainSessionId !== exec?.agent?.session?.id ||
      !current.reviewJobs?.some(j => j.id === job.id && ["queued", "running"].includes(j.status)) ||
      computeNextStep(current).code !== "REVIEW_IN_PROGRESS") return result;
  // A stage that the main session already started may still need its report.
  if (!current.pendingCheckpoint && current.nodeRuns?.some(r =>
      r.status === "running" && !r.batchId && !r.workerSessionId)) return result;
  if (store.settings?.autoWakeMain === false) {
    return { ...result, nextAction: "自动唤醒已关闭。结束当前回合，用户可从面板查看裁决并手动继续。" };
  }
  if (current.team?.enabled && !teamAttention(current)?.waiting) return result;
  // The executor keys this signal by the original execution object.
  exec.concludeTurn?.();
  return { ...result, nextAction: current.team?.enabled
    ? "结束本回合。团队会自动接力，需要主会话处理时会通知，无需轮询。"
    : "等待独立裁决，结束本回合。裁决会唤醒主会话，无需运行 sleep 或轮询。" };
}

export async function wakeMain(ctx, store, applied, options = {}) {
  const task = store.get();
  const stageId = applied?.stageId ?? applied?.kind;
  const attempt = applied?.attempt ?? 1;
  const verdict = applied?.verdict;
  const key = [task?.id, applied?.reviewJobId ?? applied?.reviewId ?? stageId,
    applied?.planVersion ?? task?.planVersion, attempt, verdict].join("/");
  const reviewJobId = applied?.reviewJobId;
  const fail = (reason) => {
    if (task && store.get()?.id === task.id) recordWake(store, { key, reviewJobId, queued: false, reason, stageId, attempt, verdict });
    return { queued: false, reason, key };
  };
  if (!task || !task.mainSessionId) return fail("no-main-session");
  if (options.enabled === false || task.enabled === false) return fail("disabled");
  const currentReview = () => {
    const now = store.get();
    if (now?.id !== task.id || now.enabled === false || now.archivedAt || ["paused","archived"].includes(now.phase) ||
        now.planVersion !== task.planVersion) return false;
    const job = applied?.reviewJobId && now.reviewJobs?.find(j => j.id === applied.reviewJobId);
    if (applied?.reviewJobId && (!job || job.status !== "completed" ||
        now.reviewJobs.findLast(j => j.kind === job.kind && j.stageId === job.stageId && j.planVersion === job.planVersion)?.id !== job.id)) return false;
    if (now.phase === "completed") return job?.kind === "completion" && job.verdict === "pass" && verdict === "pass";
    if (job?.kind === "stage") {
      const run = now.nodeRuns?.find(r => r.stageId === stageId);
      // A revise advances the run to its next attempt in the same transaction.
      if (verdict === "revise") return run?.status === "rework" && run.attempt === attempt + 1;
      return run?.status === "accepted" && run.attempt === attempt;
    }
    return true;
  };
  if (!currentReview()) return fail("task-inactive");
  if (applied?.taskId && applied.taskId !== task.id) return fail("stale-task");
  if (applied?.planVersion !== undefined && applied.planVersion !== task.planVersion) return fail("stale-plan");
  if (!stageId || !Number.isInteger(attempt) || !verdict) return fail("invalid");
  if ((task.wakeDispatches ?? []).some((entry) => entry.key === key && entry.queued === true)) {
    return { queued: false, reason: "duplicate", key };
  }
  if (!ctx?.agents?.get) return fail("host-agents-unavailable");
  const pending = mentorWakeInFlight.get(store) ?? new Set();
  mentorWakeInFlight.set(store, pending);
  if (pending.has(key)) return { queued: false, reason: "delivery-in-progress", key };
  pending.add(key);
  try {
    const resolved = ctx.agents.get((options.deps?.sessionIdOf ?? defaultSessionIdOf)(task.mainSessionId));
    const agent = typeof resolved?.followup === "function" ? resolved : resolved?.agent;
    if (!agent?.followup) return fail("main-session-gone");
    const createMessage = options.deps?.createUserMessage ?? (await loadCreateUserMessage()).createUserMessage;
    if (typeof createMessage !== "function") return fail("llm-unavailable");
    const current = store.get();
    if (!currentReview()) return fail("task-inactive");
    // 2026-11-09 真机教训：plan 审查文案原来不带 planVersion / attempt，五轮 revise 一字不差，
    // 主会话里看起来像同一条消息被重复投递（实际是五轮不同的裁决）。带上轮次可辨识。
    const planVersion = applied?.planVersion ?? current.planVersion;
    const text = applied.kind === "plan"
      ? buildPlanWakeMessage({ verdict, planVersion, attempt }, current)
      : applied.kind === "completion"
        ? (verdict==="pass" ? "[mentor] 整体验收已通过。读取任务状态，向用户汇报交付物、实际验证与限制。" : "[mentor] 整体验收需要整改。读取任务状态中的具体缺口，继续原任务。")
        : buildWakeMessage({ stageId, attempt, verdict, planVersion: current.planVersion }, current);
    const message = createMessage({ source: { kind: "dsh-mentor-wake", taskId: task.id, reviewJobId: applied.reviewJobId, stageId, attempt, verdict },
      content: [{ type: "text", text }] });
    const delivery = await deliverReview(store, agent, {
      key, jobId:applied.reviewJobId, jobStatus:"completed", current: currentReview, message,
      kind: applied.kind ?? null, stageId: stageId ?? null, attempt, planVersion: current.planVersion,
      verdict: verdict ?? null,
      finish({status, reason}) {
        if (store.get()?.id === task.id) recordWake(store, {
          key, reviewJobId, queued: status === "sent", status, reason, stageId, attempt, verdict, message: text
        });
      }
    });
    return { queued: delivery.status === "sent", status: delivery.status, reason: delivery.reason ?? "ok", key };
  } catch (error) { return fail("delivery-failed: " + String(error?.message ?? error)); }
  finally { pending.delete(key); }
}

/** SessionId 构造：宿主包在就拿真的，拿不到退回原字符串（agents.get 也接受） */
export function defaultSessionIdOf(raw) {
  return raw;
}

/** 记一条唤醒审计（容量由 wake.js 的 WAKE_LOG_LIMIT 控制） */
export function recordWake(store, entry) {
  try {
    const task = store.get();
    if (!task) return;
    store.set({ ...task, wakeDispatches: appendWakeDispatch(task, entry) });
  } catch (err) {
    process.stderr.write(`[dsh-mentor] 记录 wake 失败: ${String((err && err.message) ?? err)}\n`);
  }
}
