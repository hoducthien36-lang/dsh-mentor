/**
 * v2.0 M2 · SagaLLM 补偿事务回滚 + WAL 崩溃安全日志 + SendDMail 反事实时间旅行 + POST_GREEN_CHURN 守卫
 *
 * 吸收来源：
 *   - Stanford SagaLLM (PVLDB 2025)：多阶段补偿事务 + 顺序 WAL 崩溃恢复；
 *   - MoonshotAI kimi-cli SendDMail + gemini-cli/Cline 三向 Rewind：
 *     补齐 kimi-cli `# TODO: allow restoring filesystem state` 缺口，实现上下文与磁盘原子同步回退并注入未来复盘；
 *   - POST_GREEN_CHURN & Progress-Epoch：防止绿灯后继续乱改导致回归震荡或进度纪元停滞。
 *
 * 零外部依赖。
 */

import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile } from "node:fs/promises";
import { serializeFileOp } from "./atomic-json.js";

function sha12(text) {
  return createHash("sha256").update(String(text ?? ""), "utf8").digest("hex").slice(0, 12);
}

function safeSlug(id) {
  const raw = String(id ?? "task");
  const clean = raw.replace(/[^a-zA-Z0-9._-]+/gu, "_").slice(0, 48) || "task";
  // 附带哈希后缀，彻底消除大小写/字符替换碰撞以及 Windows DOS 保留设备名（CON/NUL/PRN/AUX 等）风险
  return `${clean}-${sha12(raw).slice(0, 8)}`;
}

function walChecksum(record) {
  return sha12(JSON.stringify({
    id: record.id,
    taskId: record.taskId ?? null,
    type: record.type,
    stageId: record.stageId,
    payload: record.payload,
  }));
}

function legacyWalChecksum(record) {
  return sha12(JSON.stringify({
    id: record.id,
    type: record.type,
    stageId: record.stageId,
    payload: record.payload,
  }));
}

/* ------------------------------------------------------------------ *
 * 1. Crash-Safe JSONL Write-Ahead Log (WAL)
 * ------------------------------------------------------------------ */

export function walFilePath(stateDir, taskId) {
  return path.join(stateDir, "wal", `${safeSlug(taskId)}.wal.jsonl`);
}

/** 追加一条带校验和的 WAL 日志记录（按文件串行 + fsync，仅当 stateDir 非空时落盘）。 */
export async function appendWalEntry(stateDir, taskId, entry) {
  const record = {
    id: entry?.id || `wal_${randomUUID().slice(0, 8)}`,
    at: entry?.at ?? Date.now(),
    taskId,
    type: entry?.type || "event",
    stageId: entry?.stageId ?? null,
    payload: entry?.payload ?? null,
  };
  const signed = { ...record, checksum: walChecksum(record) };
  if (stateDir) {
    const file = walFilePath(stateDir, taskId);
    await serializeFileOp(file, async () => {
      await mkdir(path.dirname(file), { recursive: true });
      const handle = await open(file, "a");
      try {
        await handle.writeFile(JSON.stringify(signed) + "\n", "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
    });
  }
  return signed;
}

/** 从磁盘重放 WAL（自动跳过断电写入导致的末尾半截损坏行；按时序状态机精确追踪重试阶段）。 */
export async function replayWal(stateDir, taskId) {
  if (!stateDir) return { ok: true, entries: [], corruptedLines: 0, uncommittedStages: [] };
  const file = walFilePath(stateDir, taskId);
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { ok: true, entries: [], corruptedLines: 0, uncommittedStages: [] };
    return { ok: false, error: String(err?.message ?? err), entries: [], corruptedLines: 0, uncommittedStages: [] };
  }

  const entries = [];
  let corruptedLines = 0;
  // 按时序状态跃迁而非单调 Set，确保已提交阶段在后续返工/重跑期间崩溃仍被精准检出
  const stageState = new Map();

  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      const validChecksum = obj.checksum === walChecksum(obj) || obj.checksum === legacyWalChecksum(obj);
      if (!validChecksum || (obj.taskId !== undefined && obj.taskId !== taskId)) {
        corruptedLines += 1;
        continue;
      }
      entries.push(obj);
      if (obj.stageId) {
        if (obj.type === "saga/begin") stageState.set(obj.stageId, "started");
        else if (obj.type === "saga/commit") stageState.set(obj.stageId, "committed");
        else if (obj.type === "saga/compensate") stageState.set(obj.stageId, "compensated");
      }
    } catch {
      corruptedLines += 1;
    }
  }

  const uncommittedStages = [...stageState.entries()]
    .filter(([, st]) => st === "started")
    .map(([id]) => id);
  return { ok: true, entries, corruptedLines, uncommittedStages };
}

/* ------------------------------------------------------------------ *
 * 2. SagaLLM 逆序补偿事务管理器
 * ------------------------------------------------------------------ */

export function createSagaCoordinator({ stateDir = "", taskId = "default" } = {}) {
  const stack = []; // [{ stageId, compensation, meta, committed, compensated, compensating }]
  let rollbackChain = Promise.resolve();
  return {
    async beginStage(stageId, { compensation = null, meta = null } = {}) {
      // 先写 WAL 再改内存栈，保证落盘失败不出现内存与磁盘分叉
      const rec = await appendWalEntry(stateDir, taskId, { type: "saga/begin", stageId, payload: meta });
      stack.push({ stageId, compensation, meta, committed: false, compensated: false, compensating: false });
      return rec;
    },
    async commitStage(stageId, meta = null) {
      const rec = await appendWalEntry(stateDir, taskId, { type: "saga/commit", stageId, payload: meta });
      const entry = [...stack].reverse().find((s) => s.stageId === stageId && !s.compensated);
      if (entry) entry.committed = true;
      return rec;
    },
    /** 按逆序对已执行阶段执行补偿动作（串行防重入，校验 stopBeforeStageId 存在，单步失败记录错误并继续清理上游）。 */
    async rollbackTo(stopBeforeStageId = null, reason = "saga-rollback") {
      const run = async () => {
        if (stopBeforeStageId && !stack.some((s) => s.stageId === stopBeforeStageId)) {
          return {
            ok: false,
            reason: "stop-stage-not-found",
            rolledBack: [],
            errors: [{ stageId: stopBeforeStageId, error: `目标停靠阶段 ${stopBeforeStageId} 不在事务栈中，已拒绝全栈误回滚` }],
          };
        }
        const rolledBack = [];
        const errors = [];
        for (let i = stack.length - 1; i >= 0; i -= 1) {
          const item = stack[i];
          if (stopBeforeStageId && item.stageId === stopBeforeStageId) break;
          if (item.compensated || item.compensating) continue;
          item.compensating = true;
          try {
            if (typeof item.compensation === "function") {
              await item.compensation({ stageId: item.stageId, reason, meta: item.meta });
            }
            await appendWalEntry(stateDir, taskId, { type: "saga/compensate", stageId: item.stageId, payload: { reason } });
            item.compensated = true;
            rolledBack.push(item.stageId);
          } catch (err) {
            errors.push({ stageId: item.stageId, error: String(err?.message ?? err) });
          } finally {
            item.compensating = false;
          }
        }
        return { ok: errors.length === 0, rolledBack, errors };
      };
      const op = rollbackChain.then(run, run);
      rollbackChain = op.then(() => {}, () => {});
      return op;
    },
    snapshot() {
      return stack.map(({ stageId, committed, compensated, meta }) => ({ stageId, committed, compensated, meta }));
    },
  };
}

/* ------------------------------------------------------------------ *
 * 3. SendDMail 反事实时间旅行（三向还原：context-only | code-only | both）
 * ------------------------------------------------------------------ */

export const REWIND_MODES = Object.freeze(["context-only", "code-only", "both"]);

/**
 * 执行原子反事实时间旅行：
 *   - `code-only` / `both`：调用 `restoreFiles()` 同步恢复工作区文件（补齐 kimi-cli TODO）；
 *   - `context-only` / `both`：生成注入新分支的“来自未来的失败复盘（D-Mail Postmortem）”；
 *   - 记录分叉谱系到 `timeTravelBranches`，供 Mind-Map v2.0 渲染主干与废弃分支。
 */
export async function executeCounterfactualRewind({
  task,
  checkpointId,
  mode = "both",
  postmortem = "",
  restoreFiles = null,
} = {}) {
  if (!task || typeof task !== "object") {
    return { ok: false, reason: "no-task", message: "当前没有可时间旅行的任务" };
  }
  const effectiveMode = REWIND_MODES.includes(mode) ? mode : "both";
  const branchId = `cf_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
  let fsResult = null;

  if (effectiveMode === "code-only" || effectiveMode === "both") {
    if (typeof restoreFiles !== "function") {
      return { ok: false, reason: "no-fs-restorer", message: `模式 ${effectiveMode} 需要文件系统快照还原器` };
    }
    fsResult = await restoreFiles(checkpointId);
    if (!fsResult?.ok) {
      return { ok: false, reason: "fs-restore-failed", message: fsResult?.message || "磁盘文件还原失败", fsResult };
    }
  }

  const dmailText = effectiveMode === "code-only"
    ? null
    : `[SendDMail · 反事实分叉 ${branchId}] 已回溯至检查点 ${checkpointId}（模式：${effectiveMode}）。来自未来分支的失败复盘：${String(postmortem || "原路线受阻，请避开已证伪方案重新探索。").trim()}`;

  const branchRecord = {
    branchId,
    parentCheckpointId: checkpointId,
    mode: effectiveMode,
    postmortem: String(postmortem || "").trim().slice(0, 800),
    restoredFiles: fsResult?.restoredFiles ?? [],
    deletedFiles: fsResult?.deletedFiles ?? [],
    at: Date.now(),
  };

  return {
    ok: true,
    branch: branchRecord,
    dmailMessage: dmailText,
    fsResult,
  };
}

/* ------------------------------------------------------------------ *
 * 4. POST_GREEN_CHURN 与 Progress-Epoch 停滞指纹守卫
 * ------------------------------------------------------------------ */

export function evaluatePostGreenChurn({
  history = [],
  stageId,
  precheckOk,
  diffFingerprint = null,
  maxPostGreenFlips = 2,
} = {}) {
  const prev = Array.isArray(history) ? history.filter((h) => h?.stageId === stageId) : [];
  const nextEntry = { stageId, precheckOk: Boolean(precheckOk), diffFingerprint, at: Date.now() };
  const full = [...prev, nextEntry];

  let everGreen = false;
  let postGreenRegressions = 0;
  let greenHighWaterMark = null;

  for (let i = 0; i < full.length; i += 1) {
    const cur = full[i];
    if (cur.precheckOk) {
      everGreen = true;
      greenHighWaterMark = cur;
    } else if (everGreen) {
      postGreenRegressions += 1;
    }
  }

  // 检测 Progress-Epoch 连续停滞（连续 3 次指纹毫无推进且均未转绿）
  const lastThree = full.slice(-3);
  const epochStalled = lastThree.length === 3 &&
    lastThree.every((x) => !x.precheckOk && x.diffFingerprint && x.diffFingerprint === lastThree[0].diffFingerprint);

  // 仅当本轮本身仍处于红灯失败时才触发回滚警告；一旦修复回绿则解除告警
  const churnTriggered = !nextEntry.precheckOk && postGreenRegressions >= Math.max(1, maxPostGreenFlips);
  return {
    postGreenChurn: churnTriggered,
    postGreenRegressions,
    epochStalled,
    greenHighWaterMark,
    warning: churnTriggered
      ? `POST_GREEN_CHURN：阶段 ${stageId} 绿灯后已出现 ${postGreenRegressions} 次劣化回归，建议立即回滚至 Green High-Water Mark（${greenHighWaterMark?.diffFingerprint ?? "last-green"}）`
      : epochStalled
        ? `PROGRESS_EPOCH_STALLED：阶段 ${stageId} 连续 3 轮指纹无推进，建议切换思路或触发 SendDMail 分叉`
        : null,
  };
}
