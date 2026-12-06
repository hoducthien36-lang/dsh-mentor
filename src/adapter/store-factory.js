/**
 * dsh-mentor 适配层：任务持久化 Store、lastReviewer 生命周期追踪与启动损坏隔离恢复。
 */

import { mkdir, unlink } from "node:fs/promises";
import path from "node:path";

import { createMemoryStore } from "../tools/handlers.js";
import { ERR, MentorError } from "../errors.js";
import { atomicWriteJson, readState, writeState, assertStateShape } from "../persist/store.js";
import { cancelMentorRuntime } from "./worker-runtime.js";

export const STATE_FILE_NAME = "mentor-task.json";
export const STARTUP_ERROR_FILE = "mentor-startup-error.json";

/**
 * 持久化 store（c3）：cfg.stateDir 非空时启用，重启后任务不丢。
 *
 * 2026-11-04 修 P1-7：写盘失败原来只写 stderr（桌面 App 场景没人看得到）。
 * 现在把失败记进内存 task 的 `lastPersistError`，mentor_task_status 直接可读。
 * 内存仍是权威、不回滚 —— 避免一次落盘抖动打断正在推进的工作。
 *
 * @param {string} stateDir
 * @param {object|null} initial 从盘上恢复的 task
 * @param {object|null} startupError 启动期 readState 的错误，合并进下一个 task
 */
export function createPersistentStore(stateDir, initial, startupError, initialDiskFingerprint = null) {
  const file = path.join(stateDir, STATE_FILE_NAME);
  const mem = createMemoryStore(initial);
  let chain = Promise.resolve();
  let lastWriteError = null;
  let pendingStartupError = startupError ?? null;
  let knownDiskSha256 = typeof initialDiskFingerprint === "string" ? initialDiskFingerprint : null;
  let takeoverFreezeReason = null;
  const quarantineFailed = startupError?.kind === "quarantine-failed";
  const readBlocked = startupError?.kind === "read-failed";

  return {
    quarantineFailed,
    readBlocked,
    lastStateError: startupError ?? null,
    setTakeoverFreeze: (reason) => {
      takeoverFreezeReason = reason ? String(reason) : null;
    },
    get: () => mem.get(),
    // 2026-11-09：meta 必须透传到内存 store —— phase-writer 的授权标记就在这里，
    // 少传一层，setPhase 会被 store 判成旁路（E_PHASE_WRITE_BYPASS）。
    set: (next, meta) => {
      if (quarantineFailed) throw new MentorError(ERR.STATE_CORRUPT,
        "损坏状态文件隔离失败，禁止覆盖原文件", startupError);
      if (readBlocked) throw new MentorError(ERR.STATE_CORRUPT,
        "启动期读取已有状态文件失败，恢复读取或手动处理前禁止覆盖原文件", startupError);
      if (takeoverFreezeReason) throw new MentorError(ERR.STALE_PLAN,
        `任务正在跨会话交接中（${takeoverFreezeReason}），源会话已冻结写入，请在新会话重试`);
      // 启动期错误只挂到第一个写入的 task 上，之后不再重复
      let merged = next;
      if (pendingStartupError && next && typeof next === "object") {
        merged = { ...next, lastStateError: pendingStartupError };
        pendingStartupError = null;
      }
      mem.set(merged, meta);
      // 落盘前移除上次失败遗留的 lastPersistError，确保成功写入磁盘的 JSON 不残留过期失败标记
      const toPersist = merged && typeof merged === "object" && Object.prototype.hasOwnProperty.call(merged, "lastPersistError")
        ? (() => { const { lastPersistError: _staleErr, ...clean } = merged; return clean; })()
        : merged;
      chain = chain.then(() =>
        writeState(file, toPersist, {
          expectedFingerprint: knownDiskSha256,
          onFingerprint: (sha) => { knownDiskSha256 = sha; },
        }).then(
          () => {
            lastWriteError = null;
            const cur = mem.get();
            if (cur && typeof cur === "object" && cur.lastPersistError) {
              const { lastPersistError: _cleared, ...rest } = cur;
              mem.set(rest);
            }
          },
          (err) => {
            lastWriteError = err;
            const message = String((err && err.message) ?? err);
            process.stderr.write(`[dsh-mentor] state 落盘失败: ${message}\n`);
            const cur = mem.get();
            if (cur && typeof cur === "object") {
              // 只打标记不推进 revision：这是观测信息，不是任务状态变更
              mem.set({ ...cur, lastPersistError: { message, at: Date.now() } });
            }
          },
        ),
      );
      return merged;
    },
    clear: () => {
      mem.clear();
    },
    restoreMemory: (prev) => {
      if (prev == null) mem.clear();
      else mem.set(prev);
    },
    removePersisted: async () => {
      mem.clear();
      chain = chain.then(() =>
        unlink(file).then(
          () => { knownDiskSha256 = null; },
          (err) => {
            if (err?.code === "ENOENT") {
              knownDiskSha256 = null;
              return;
            }
            process.stderr.write(`[dsh-mentor] 清理源会话状态文件失败: ${String(err?.message ?? err)}\n`);
          },
        ),
      );
      await chain;
    },
    flush: () => chain,
    flushStrict: async () => {
      await chain;
      if (lastWriteError) throw lastWriteError;
    },
    async drain() {
      let seen;
      while (chain !== seen) { seen = chain; await seen; }
    },
    stateFile: file,
  };
}

/**
 * 2026-11-04 修 P2-2：给 store 包一层 lastReviewer 生命周期。
 *
 * 写入由 spawnReviewer 负责（成功派发时登记 sessionId/stageId/attempt）；
 * 这里负责清空 —— 唯一可挂的「审查完成」信号是 task.reviews 多了一条，
 * 因为 reviewApply 是审查结果的唯一入库入口。
 */
export function withReviewerTracking(store) {
  const view = {
    ...store,
    get: () => store.get(),
    set: (next, meta) => {
      const previous = store.get();
      let merged = next;
      if (next && typeof next === "object") {
        const active = (next.reviewJobs ?? []).filter((job) => ["queued", "running"].includes(job.status));
        if (Array.isArray(next.reviewJobs)) {
          const latest = active.at(-1);
          // 内存态必须与落盘 JSON 等价：JSON 会丢掉 undefined 键，而 deepEqual
          // 会区分「有键但 undefined」和「无键」。这里统一补 null，避免同一条任务
          // 在内存与磁盘上形状不同（旧任务/手工任务的 review job 可能缺这些字段）。
          merged = { ...next, lastReviewer: latest ? {
            sessionId: latest.sessionId ?? null, stageId: latest.stageId ?? null,
            attempt: latest.attempt ?? null, reviewJobId: latest.id ?? null,
            kind: latest.kind ?? null, at: latest.startedAt ?? null,
          } : null };
        } else if (next.lastReviewer) {
          const pending = next.lastReviewer;
          const settled = (next.reviews ?? []).some((review) =>
            review.scope?.stageId === pending.stageId && review.scope?.attempt === pending.attempt &&
            (review.at ?? review.createdAt ?? 0) >= (pending.at ?? 0));
          if (settled) merged = { ...next, lastReviewer: null };
        }
      }
      const result = store.set(merged, meta);
      if (previous && (!merged || merged.id !== previous.id || merged.enabled === false ||
          ["paused", "archived"].includes(merged.phase))) {
        void cancelMentorRuntime(view, previous.id, "task-stopped");
      }
      return result;
    },
  };
  return view;
}

/** 有 stateDir 就从盘上恢复，否则退化为内存 store（原行为） */
export async function createStore(stateDir) {
  if (!stateDir) return withReviewerTracking({ ...createMemoryStore(), async drain() {} });
  const stateFile = path.join(stateDir, STATE_FILE_NAME);
  let restored = null;
  let restoredSha256 = null;
  let startupError = null;

  try {
    // 2026-11-04 修 P1-1：原来没传 validate，assertStateShape 全仓零调用点。
    // 文件是合法 JSON 但形状不对（例如用户手写 {} 想重置）时，后续工具会全部 TypeError。
    const r = await readState(stateFile, {
      validate: assertStateShape, quarantineDir: path.join(path.dirname(stateFile), "quarantine"),
    });
    if (r.corrupt) {
      startupError = {
        kind: r.quarantineFailed ? "quarantine-failed" : "corrupt",
        message: String(r.quarantineError ?? r.reason ?? "state 形状或内容不合法"),
        ...(r.quarantineFailed ? { quarantineFailed: true, reason: r.reason } : {}),
        quarantinedTo: r.quarantinedTo ?? null,
        at: Date.now(),
      };
    } else {
      restored = r.state;
      restoredSha256 = r.fingerprint?.sha256 ?? null;
    }
  } catch (err) {
    startupError = {
      kind: "read-failed",
      message: String((err && err.message) ?? err),
      quarantinedTo: null,
      at: Date.now(),
    };
  }

  await mkdir(stateDir, { recursive: true });

  if (startupError) {
    // P1-1：不再只写 stderr —— 旁路文件 + 挂到首个 task 的 lastStateError 两条路都留
    process.stderr.write(
      `[dsh-mentor] state 启动异常（${startupError.kind}）: ${startupError.message}\n`,
    );
    try {
      await atomicWriteJson(path.join(stateDir, STARTUP_ERROR_FILE), startupError);
    } catch (err) {
      process.stderr.write(
        `[dsh-mentor] 启动错误落盘失败: ${String((err && err.message) ?? err)}\n`,
      );
    }
  }

  if (restored && restored.id) {
    process.stderr.write(
      `[dsh-mentor] restored task ${restored.id} (phase ${restored.phase}, revision ${restored.revision})\n`,
    );
  }
  return withReviewerTracking(createPersistentStore(stateDir, restored, startupError, restoredSha256));
}
