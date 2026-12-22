import { createHash } from "node:crypto";
import { readdir, mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { calibrateWork } from "./work-history.js";
import { atomicWriteJson, writeState } from "../persist/store.js";
import { queryAcceptedLessons, listProjectLessons, recordLessonFeedback } from "./lessons.js";
import { canonicalJson } from "../common.js";
import { PHASE_WRITE_FLAG } from "./phase-writer.js";
import {
  listOperations,
  operationsSummary,
  seedOperations,
  setOperationSink,
} from "../tools/handlers.js";

/**
 * 03/P1-1：跨会话接班事务日志。
 *
 * 契约（审查要求，增量字段另列）：
 *   { sourceSessionId, taskId, generation, stateDigest, targetCopyId, stage, ... }
 *   stage：prepared →（目标副本持久化确认）committed →（旧归属释放）released；
 *          prepared/committed 失败时 aborted。
 * 唯一键 = sourceSessionId + generation（文件名取 sha256 前 32 位），同源同代并发接班天然落到同一日志。
 * 崩溃恢复规则：prepared→撤销（回滚目标副本、保持源）；committed→完成（补释放源，但必须确认目标副本仍在）；
 *               released→完成（幂等空操作）；aborted→撤销（幂等空操作）。
 * R3b 复核 P1-1：committed 补释放被拒（源已推进/切换任务）时保留 committed 与源副本；启动去重不得移除
 *               被仍处于 prepared/committed（或 aborted 但 preservedTarget/needsManual）日志保护的源副本。
 * R3b 复核 P2-5：prepared 回滚前先核对目标副本当前内容摘要/代数与日志记录一致；目标已推进（崩溃后又有
 *                后续进度）则保留目标，日志置 aborted 并标记 preservedTarget/needsManual（不凭事务 ID 回滚）。
 */
export const HANDOFF_JOURNAL_DIR = "handoffs";
export const HANDOFF_STAGES = Object.freeze(["prepared", "committed", "released", "aborted"]);
const HANDOFF_STAGE_SET = new Set(HANDOFF_STAGES);
const HANDOFF_TRANSITIONS = Object.freeze({
  prepared: ["committed", "aborted"],
  committed: ["released", "aborted"],
  released: [],
  aborted: [],
});

/** 与 task-passport 的 taskStateDigest 同构：内容摘要，排除纯观测字段 lastPersistError。 */
export function taskContentDigest(task) {
  if (!task || typeof task !== "object") return null;
  let stable = task;
  if (Object.prototype.hasOwnProperty.call(task, "lastPersistError")) {
    stable = { ...task };
    delete stable.lastPersistError;
  }
  try {
    return createHash("sha256").update(canonicalJson(stable)).digest("hex");
  } catch {
    return null;
  }
}

/** 03/P1-2：源持有者版本核对（ID + 会话 + 代数 + 内容摘要）。不满足则拒绝归档/释放。 */
export function ownerVersionMismatch(task, meta = {}) {
  if (!task || typeof task !== "object") return null;
  const given = (value) => value !== undefined && value !== null;
  if (given(meta.taskId) && task.id !== meta.taskId) {
    return {
      reason: "owner-task-changed",
      message: `源会话任务已切换（期望 ${meta.taskId}，实际 ${task.id ?? "无任务"}）`,
      expectedTaskId: meta.taskId,
      actualTaskId: task.id ?? null,
    };
  }
  if (given(meta.sessionId) && (task.mainSessionId ?? null) !== meta.sessionId) {
    return {
      reason: "owner-session-changed",
      message: `源会话归属已变化（期望 ${meta.sessionId}，实际 ${task.mainSessionId ?? "无"}）`,
      expectedSessionId: meta.sessionId,
      actualSessionId: task.mainSessionId ?? null,
    };
  }
  if (given(meta.generation)) {
    const actual = Number.isInteger(task.ownershipGeneration) ? task.ownershipGeneration : 1;
    if (actual !== meta.generation) {
      return {
        reason: "owner-generation-changed",
        message: `源任务代数已推进（期望 ${meta.generation}，实际 ${actual}）`,
        expectedGeneration: meta.generation,
        actualGeneration: actual,
      };
    }
  }
  if (given(meta.stateDigest)) {
    const actual = taskContentDigest(task);
    if (actual !== meta.stateDigest) {
      return {
        reason: "owner-state-changed",
        message: `源任务内容摘要已变化（期望 ${String(meta.stateDigest).slice(0, 12)}，实际 ${String(actual ?? "").slice(0, 12)}）`,
        expectedStateDigest: meta.stateDigest,
        actualStateDigest: actual,
      };
    }
  }
  return null;
}

export function handoffJournalKey(sourceSessionId, generation) {
  return createHash("sha256")
    .update(`${String(sourceSessionId ?? "unknown-session")}#${String(generation ?? 0)}`)
    .digest("hex")
    .slice(0, 32);
}

export function handoffJournalFile(stateDir, sourceSessionId, generation) {
  return path.join(stateDir, HANDOFF_JOURNAL_DIR, `${handoffJournalKey(sourceSessionId, generation)}.json`);
}

/** 写 prepared 交接日志（原子落盘）。缺必需字段或 IO 失败都返回 {ok:false,error}，由调用方 fail-closed。 */
export async function writeHandoffJournal(stateDir, entry = {}) {
  if (!stateDir) return { ok: false, error: new Error("缺少 stateDir，无法持久化交接日志") };
  const missing = ["sourceSessionId", "taskId", "generation", "stateDigest", "targetCopyId"].filter(
    (key) => entry[key] === undefined || entry[key] === null,
  );
  if (missing.length > 0) {
    return { ok: false, error: new Error(`交接日志缺少字段：${missing.join("、")}`) };
  }
  const stage = String(entry.stage ?? "prepared");
  if (!HANDOFF_STAGE_SET.has(stage)) {
    return { ok: false, error: new Error(`交接日志 stage 非法：${stage}`) };
  }
  const key = handoffJournalKey(entry.sourceSessionId, entry.generation);
  const file = path.join(stateDir, HANDOFF_JOURNAL_DIR, `${key}.json`);
  const now = Date.now();
  const journal = {
    ...entry,
    key,
    stage,
    createdAt: entry.createdAt ?? now,
    updatedAt: now,
  };
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await atomicWriteJson(file, journal);
    return { ok: true, key, file, journal };
  } catch (error) {
    return { ok: false, error };
  }
}

/** 推进交接日志 stage（幂等；只允许 prepared→committed/aborted、committed→released/aborted）。 */
export async function updateHandoffJournal(stateDir, key, stage, patch = {}) {
  if (!stateDir || !key) return { ok: false, error: new Error("缺少 stateDir 或交接日志 key") };
  if (!HANDOFF_STAGE_SET.has(stage)) return { ok: false, error: new Error(`交接日志 stage 非法：${stage}`) };
  const file = path.join(stateDir, HANDOFF_JOURNAL_DIR, `${key}.json`);
  let current = null;
  try {
    current = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    return { ok: false, error, reason: "journal-not-found" };
  }
  if (!current || typeof current !== "object") return { ok: false, error: new Error("交接日志损坏") };
  if (current.stage !== stage) {
    const allowed = HANDOFF_TRANSITIONS[current.stage] ?? [];
    if (!allowed.includes(stage)) {
      return {
        ok: false,
        reason: "invalid-transition",
        error: new Error(`交接日志不允许 ${current.stage} → ${stage}`),
        currentStage: current.stage,
      };
    }
  }
  const next = { ...current, ...patch, stage, updatedAt: Date.now() };
  try {
    await atomicWriteJson(file, next);
    return { ok: true, key, file, journal: next };
  } catch (error) {
    return { ok: false, error };
  }
}

/** 读取 stateDir/handoffs 下全部交接日志（启动恢复用）。 */
export async function readHandoffJournals(stateDir) {
  if (!stateDir) return [];
  const dir = path.join(stateDir, HANDOFF_JOURNAL_DIR);
  let names = [];
  try {
    names = (await readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && /^[a-f0-9]{32}\.json$/u.test(entry.name))
      .map((entry) => entry.name);
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  const journals = [];
  for (const name of names.sort()) {
    try {
      journals.push(JSON.parse(await readFile(path.join(dir, name), "utf8")));
    } catch {
      /* 损坏的交接日志跳过，保留现场文件供人工检查 */
    }
  }
  return journals;
}

export async function createSessionStores(factory, config) {
  const stores = new Map();
  const creating = new Map();
  let closing = false;
  const legacy = await factory(config.stateDir);
  let selected = legacy;
  const applySettings = (store) => {
    store.settings = Object.freeze({ ...config, requireCheckpointReviews: true });
    store.shuttingDown = closing;
    return store;
  };
  // 操作台账持久化：与任务状态同目录 operations.json，重启后可继续按 operationId 查询。
  const operationWriteChains = new Map();
  // P2-5：台账写盘失败不再静默 —— 记到对应 store 上，随任务摘要暴露；同时写 stderr。
  const operationPersistErrors = new WeakMap();
  const hydrateStoreOperations = async (store, dir) => {
    if (!store || typeof store !== "object") return store;
    if (dir) {
      const file = path.join(dir, "operations.json");
      try {
        const raw = await readFile(file, "utf8");
        const parsed = JSON.parse(raw);
        const ops = parsed && typeof parsed === "object" ? (parsed.operations ?? parsed) : null;
        if (ops && typeof ops === "object") seedOperations(store, ops);
      } catch {}
      setOperationSink(store, (entry) => {
        if (!entry) return;
        const rows = listOperations(store);
        const data = { operations: {} };
        for (const row of rows) {
          data.operations[row.operationId] = {
            action: row.action,
            taskId: row.taskId,
            status: row.status,
            at: row.at,
            resultRevision: row.resultRevision,
            ...(row.error ? { error: row.error } : {}),
          };
        }
        const prev = operationWriteChains.get(file) ?? Promise.resolve();
        // P2-5：写失败必须可观察（原先 .catch(() => {}) 直接吞掉）。
        const next = prev.then(() => atomicWriteJson(file, data)).then(
          () => {
            operationPersistErrors.delete(store);
            // 台账恢复写入成功后清掉只属于台账的观测标记（其它来源的 lastPersistError 不动）。
            try {
              const current = store.get?.();
              if (current && typeof current === "object" && current.lastPersistError?.kind === "operations") {
                delete current.lastPersistError;
              }
            } catch {}
          },
          (err) => {
            const message = String(err?.message ?? err);
            const fail = { message, at: Date.now(), file };
            operationPersistErrors.set(store, fail);
            process.stderr.write(`[dsh-mentor] operations.json 落盘失败: ${message}\n`);
            // 沿用既有 lastPersistError 观测通道：只标观测字段，不推进 revision、不改内容摘要。
            // 直接标到内存任务上，避免再触发一次 state 落盘（那会在成功后被 store-factory 清掉标记）。
            try {
              const current = store.get?.();
              if (current && typeof current === "object") {
                current.lastPersistError = {
                  message: `操作台账保存失败：${message}`,
                  at: Date.now(),
                  kind: "operations",
                };
              }
            } catch (nested) {
              process.stderr.write(`[dsh-mentor] 台账失败标记写入失败: ${String(nested?.message ?? nested)}\n`);
            }
          },
        );
        operationWriteChains.set(file, next);
      });
    }
    // P1-3：不再包装 store.set 去推断操作完成。操作只能由 finishOperation 按 operationId 结算。
    return store;
  };
  applySettings(legacy);
  await hydrateStoreOperations(legacy, config.stateDir || null);
  stores.set("legacy", legacy);
  const base = config.stateDir ? path.join(config.stateDir, "sessions") : null;
  if (base) {
    await mkdir(base, { recursive: true });
    for (const entry of await readdir(base, { withFileTypes: true })) {
      if (entry.isDirectory() && /^[a-f0-9]{32}$/.test(entry.name)) {
        const dir = path.join(base, entry.name);
        const s = await factory(dir);
        applySettings(s);
        await hydrateStoreOperations(s, dir);
        stores.set(entry.name, s);
      }
    }
  }
  // v0.4 防脑裂：若崩溃导致同一 task.id 落在多个会话目录，启动期按 (ownershipGeneration, revision, updatedAt) 保留最新一份并清理旧副本。
  // 01：清理前先把旧副本落到 stateDir/history/duplicates/ 归档，保证重启去重不丢进度（归档失败则保留磁盘副本不删除）。
  const snapshotDuplicate = async (task, label) => {
    if (!config.stateDir || !task || typeof task !== "object") return { ok: true, file: null };
    try {
      const dir = path.join(config.stateDir, "history", "duplicates");
      await mkdir(dir, { recursive: true });
      const safeLabel = String(label ?? "duplicate").replace(/[^a-zA-Z0-9_-]/gu, "_").slice(0, 40) || "duplicate";
      // P2-6：同一任务同版本可能存在多个「内容不同」的旧副本；只用任务ID+标签+代数+revision 会互相覆盖。
      // 文件名追加源会话摘要与内容摘要，保证同版本不同内容（或不同源会话）的副本各自保留、均可恢复。
      const sessionTag = createHash("sha256")
        .update(String(task.mainSessionId ?? task.sessionId ?? "unknown-session"))
        .digest("hex")
        .slice(0, 8);
      const contentDigest = taskContentDigest(task) ?? createHash("sha256").update(canonicalJson(task)).digest("hex");
      const contentTag = contentDigest.slice(0, 16);
      const file = path.join(
        dir,
        `${createHash("sha256").update(String(task.id)).digest("hex")}.${safeLabel}.s${sessionTag}.d${contentTag}.json`,
      );
      await writeState(file, task);
      return { ok: true, file };
    } catch (err) {
      return { ok: false, error: err };
    }
  };
  const discardDuplicate = async (store, label = "restart-dedupe") => {
    const task = store.get();
    const archived = await snapshotDuplicate(task, `${label}-g${task?.ownershipGeneration ?? 0}-r${task?.revision ?? 0}`);
    if (!archived.ok) {
      // 归档失败时绝不删进度：只从本次内存索引移除（磁盘文件保持原样，下次启动会再次去重/归档）
      process.stderr.write(`[dsh-mentor] 重启去重前归档旧副本失败，保留磁盘副本不删除：${String(archived.error?.message ?? archived.error)}\n`);
      store.clear?.();
      return;
    }
    try {
      if (store.removePersisted) await store.removePersisted();
      else store.clear?.();
    } catch (err) {
      // 另一个宿主可能已更新磁盘。仅从本次会话索引移除旧副本。
      store.clear?.();
      process.stderr.write("[dsh-mentor] 保留无法安全清理的磁盘副本：" + err.message + "\n");
    }
  };
  // 03：启动去重必须在交接日志恢复之后执行（见 recoverHandoffs），否则 prepared 状态会把
  // 尚未确认的目标副本当成「更高代数的新副本」保留，反而丢弃仍然有效的源归属。
  const all = () => [...new Set(stores.values())];
  // R3d(P1-1/P1-2)：交接恢复结果（recoverHandoffs 之后填充）。按 taskId 查找持有者与启动去重都依赖它。
  let protectedHandoffSources = [];
  let protectedHandoffTargets = [];
  let handoffOwnerHints = [];
  const rank = (t) => [Number.isInteger(t?.ownershipGeneration) ? t.ownershipGeneration : 0, Number(t?.revision) || 0, Number(t?.updatedAt) || 0];
  const isNewer = (a, b) => {
    const ra = rank(a), rb = rank(b);
    for (let i = 0; i < ra.length; i += 1) { if (ra[i] !== rb[i]) return ra[i] > rb[i]; }
    return false;
  };
  // R3d(P1-1)：双副本共存时按 taskId 查找持有者必须确定性选中，不能依赖 stores 的读盘/遍历顺序。
  // 优先级：交接日志已 committed/released 指定的目标副本 → ownershipGeneration → revision → updatedAt → 存储键字典序（平局兜底）。
  const compareOwnerHints = (a, b) => {
    const ag = Number.isInteger(a?.generation) ? a.generation : 0;
    const bg = Number.isInteger(b?.generation) ? b.generation : 0;
    if (ag !== bg) return ag - bg;
    const au = Number(a?.updatedAt) || 0;
    const bu = Number(b?.updatedAt) || 0;
    if (au !== bu) return au - bu;
    return a?.key < b?.key ? -1 : a?.key > b?.key ? 1 : 0;
  };
  const handoffOwnerHintFor = (task) => {
    if (!task || typeof task !== "object") return null;
    const txn = typeof task.passportImportTxn === "string" ? task.passportImportTxn : null;
    const sessionId = task.mainSessionId ?? null;
    let best = null;
    for (const hint of handoffOwnerHints) {
      if (!hint || hint.taskId !== task.id) continue;
      const txnMatch = Boolean(hint.targetCopyId && txn && hint.targetCopyId === txn);
      const sessionMatch = Boolean(hint.targetSessionId && sessionId && hint.targetSessionId === sessionId);
      if (!txnMatch && !sessionMatch) continue;
      // 同会话但任务已被另一次导入覆盖（事务不同）：这份副本不是该日志记录的目标副本
      if (!txnMatch && hint.targetCopyId && txn) continue;
      if (!best || compareOwnerHints(hint, best) > 0) best = hint;
    }
    return best;
  };
  const ownerCandidateScore = (task) => {
    const hint = handoffOwnerHintFor(task);
    return [
      hint ? 1 : 0,
      hint ? (Number.isInteger(hint.generation) ? hint.generation : 0) : 0,
      hint ? Number(hint.updatedAt) || 0 : 0,
      ...rank(task),
    ];
  };
  const storesHoldingTask = (id) => {
    if (!id) return [];
    const rows = [];
    const seen = new Set();
    for (const [key, store] of stores.entries()) {
      if (seen.has(store)) continue;
      seen.add(store);
      const task = store.get?.();
      if (task && task.id === id) rows.push({ key, store, task });
    }
    rows.sort((a, b) => {
      const sa = ownerCandidateScore(a.task);
      const sb = ownerCandidateScore(b.task);
      for (let i = 0; i < Math.max(sa.length, sb.length); i += 1) {
        const av = sa[i] ?? 0, bv = sb[i] ?? 0;
        if (av !== bv) return bv - av;
      }
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });
    return rows;
  };
  const taskStore = (id) => storesHoldingTask(id)[0]?.store ?? null;
  // 01 并发补口：按 taskId 的注册表级互斥锁。serializeStoreImport 只按目标 store 串行，
  // 两个会话同时对同一 taskId 执行 --replace 时可能都在释放旧归属前通过归属查询，各自写入一份同 ID 任务。
  // 护照导入的「查归属→停运行→归档→释放→set」整段临界区都在这把锁内执行。
  const taskLocks = new Map();
  const withTaskLock = async (taskId, fn) => {
    const key = String(taskId ?? "");
    if (!key) return fn();
    const prev = taskLocks.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(() => {}, () => {});
    taskLocks.set(key, tail);
    try {
      return await run;
    } finally {
      if (taskLocks.get(key) === tail) taskLocks.delete(key);
    }
  };
  // 01：任务唯一归属查询与交接辅助。otherOwners 列出除当前目标外所有持有同一 task.id 的会话，
  // 供护照导入区分「复制」与「接班」；archiveOwner/releaseOwner 给交接留下可恢复记录并释放旧磁盘状态。
  const otherOwners = (taskId, exceptStore = null) => {
    if (!taskId) return [];
    return all()
      .filter((s) => s !== exceptStore)
      .map((s) => {
        const t = s.get();
        if (!t || t.id !== taskId) return null;
        return {
          store: s,
          taskId: t.id,
          sessionId: t.mainSessionId ?? null,
          phase: t.phase ?? null,
          revision: t.revision ?? null,
          ownershipGeneration: t.ownershipGeneration ?? null,
          // P1-2 增量字段：供条件归档/释放核对源版本内容
          stateDigest: taskContentDigest(t),
        };
      })
      .filter(Boolean);
  };
  const archiveOwner = async (store, meta = {}) => {
    const t = store?.get?.();
    if (!t) return { ok: true, file: null };
    // P1-2：归档前核对源版本（ID/会话/代数/内容摘要），源已推进或切换任务时拒绝归档旧版本。
    const mismatch = ownerVersionMismatch(t, meta);
    if (mismatch) return { ok: false, reason: mismatch.reason, error: new Error(mismatch.message), check: mismatch };
    const label = String(meta?.label ?? "takeover");
    // 带上代数/版本/时间戳，避免同一任务多次交接时归档副本互相覆盖；
    // snapshotDuplicate 内再追加源会话与内容摘要，同版本不同内容的多副本各自保留（P2-6）。
    return snapshotDuplicate(t, `${label}-g${t.ownershipGeneration ?? 0}-r${t.revision ?? 0}-${Date.now()}`);
  };
  const releaseOwner = async (store, meta = {}) => {
    const t = store?.get?.();
    if (!t) { store?.clear?.(); return { ok: true, released: false }; }
    // P1-2：必须提供源版本元数据（任务 ID + 代数 + 内容摘要），缺任何一项都拒绝释放（fail-closed）。
    const missing = ["taskId", "generation", "stateDigest"].filter(
      (key) => meta?.[key] === undefined || meta?.[key] === null,
    );
    if (missing.length > 0) {
      return {
        ok: false,
        released: false,
        reason: "owner-release-unverified",
        error: new Error(`缺少源版本校验元数据（${missing.join("、")}），拒绝释放旧归属`),
        missing,
      };
    }
    const mismatch = ownerVersionMismatch(t, meta);
    if (mismatch) {
      return {
        ok: false,
        released: false,
        reason: mismatch.reason,
        error: new Error(mismatch.message),
        check: mismatch,
      };
    }
    if (typeof store.removePersisted === "function") await store.removePersisted();
    else { store.clear?.(); await store.flush?.(); }
    return { ok: true, released: true, taskId: t.id, generation: meta.generation };
  };
  const findSession = sessionId => all().find(s => {
      const t = s.get();
      return t && (t.mainSessionId === sessionId || t.reviewJobs?.some(j => j.sessionId === sessionId) || t.nodeRuns?.some(r => r.workerSessionId === sessionId));
    });
  /** 把目标 store 回滚为接班前状态（prepared/committed 失败时撤销目标副本）。 */
  const rollbackTargetCopy = async (targetStore, priorTarget) => {
    try {
      if (priorTarget && typeof priorTarget === "object") {
        targetStore.set?.(priorTarget, PHASE_WRITE_FLAG);
        if (typeof targetStore.flushStrict === "function") await targetStore.flushStrict();
        else await targetStore.flush?.();
      } else {
        if (typeof targetStore.removePersisted === "function") await targetStore.removePersisted();
        else { targetStore.clear?.(); await targetStore.flush?.(); }
        if (typeof targetStore.restoreMemory === "function") targetStore.restoreMemory(null);
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  };
  /**
   * P1-1：启动期交接事务恢复。
   *   prepared  → 撤销：仅当目标副本仍与日志记录一致（同一任务槽 + 同一代数 + 同一内容摘要）才回滚目标；
   *               目标已推进（崩溃后又产生后续进度）则保留目标，日志置 aborted 并标 preservedTarget/needsManual；
   *               源保持不动。
   *   committed → 完成：确认目标副本仍在（防止目标丢失也把源释放导致无持有者），再条件释放源；成功置 released；
   *               释放被拒（源已推进/切换任务）保留 committed，并让该日志保护的源副本不被启动去重移除（P1-1）。
   *   released/aborted → 终态，幂等空操作（aborted 且 preservedTarget/needsManual 的日志仍保护源）。
   * 返回 { protectedSources, protectedTargets, ownerHints }：
   *   protectedSources：仍受日志保护、不得被启动去重移除的源副本（按 taskId + sourceSessionId 匹配）；
   *   protectedTargets（R3d P1-2）：同样受保护的目标副本（按 taskId + targetCopyId/targetSessionId 匹配），
   *     目标在版本排序里处于被淘汰位时也不得清理；
   *   ownerHints（R3d P1-1）：committed/released 日志已指定的目标持有者，按 taskId 查找时优先选它。
   */
  const recoverHandoffs = async () => {
    const finalStates = new Map();
    const collectProtection = () => {
      const protectedSources = [];
      const protectedTargets = [];
      const ownerHints = [];
      for (const state of finalStates.values()) {
        const journal = state.journal ?? {};
        const stage = state.stage;
        const protects = stage === "committed" || stage === "prepared" ||
          (stage === "aborted" && (state.needsManual === true || state.preservedTarget === true));
        if (protects) {
          if (journal.taskId && journal.sourceSessionId) {
            protectedSources.push({
              key: state.key,
              taskId: journal.taskId,
              sourceSessionId: journal.sourceSessionId,
              stage,
              ...(state.preservedTarget ? { preservedTarget: true } : {}),
              ...(state.needsManual ? { needsManual: true } : {}),
            });
          }
          // R3d(P1-2)：去重同时保护交接日志的目标副本（targetCopyId/targetSessionId），版本排序下也不清理。
          if (journal.taskId && (journal.targetSessionId || journal.targetCopyId)) {
            protectedTargets.push({
              key: state.key,
              taskId: journal.taskId,
              targetSessionId: journal.targetSessionId ?? null,
              targetCopyId: journal.targetCopyId ?? null,
              stage,
              ...(state.preservedTarget ? { preservedTarget: true } : {}),
              ...(state.needsManual ? { needsManual: true } : {}),
            });
          }
        }
        // R3d(P1-1)：committed/released 日志已指定目标副本为有效持有者，供按 taskId 查找时确定性优先。
        if ((stage === "committed" || stage === "released") && journal.taskId) {
          ownerHints.push({
            key: state.key,
            taskId: journal.taskId,
            targetSessionId: journal.targetSessionId ?? null,
            targetCopyId: journal.targetCopyId ?? null,
            stage,
            generation: Number.isInteger(journal.generation) ? journal.generation : null,
            updatedAt: Number(journal.updatedAt) || 0,
          });
        }
      }
      return { protectedSources, protectedTargets, ownerHints };
    };
    if (!config.stateDir) return collectProtection();
    let journals = [];
    try { journals = await readHandoffJournals(config.stateDir); } catch (error) {
      process.stderr.write(`[dsh-mentor] 读取交接日志失败：${String(error?.message ?? error)}\n`);
      return collectProtection();
    }
    for (const journal of journals) {
      if (!journal || typeof journal !== "object") continue;
      const key = journal.key ?? handoffJournalKey(journal.sourceSessionId, journal.generation);
      finalStates.set(key, {
        key,
        journal,
        stage: journal.stage,
        preservedTarget: journal.preservedTarget === true,
        needsManual: journal.needsManual === true,
      });
    }
    for (const journal of journals) {
      if (!journal || typeof journal !== "object") continue;
      const key = journal.key ?? handoffJournalKey(journal.sourceSessionId, journal.generation);
      const markFinal = (stage, patch = {}) => {
        const prev = finalStates.get(key) ?? { key, journal, stage: journal.stage };
        finalStates.set(key, { ...prev, ...patch, stage });
      };
      try {
        if (journal.stage !== "prepared" && journal.stage !== "committed") continue;
        const targetStore = findSession(journal.targetSessionId) ?? null;
        const targetTask = targetStore?.get?.() ?? null;
        const targetSlotMatches = Boolean(
          targetTask && targetTask.id === journal.taskId &&
          targetTask.mainSessionId === journal.targetSessionId,
        );
        const targetGeneration = Number.isInteger(targetTask?.ownershipGeneration) ? targetTask.ownershipGeneration : 1;
        const journalGeneration = Number.isInteger(journal.generation) ? journal.generation : 1;
        const targetDigest = targetTask ? taskContentDigest(targetTask) : null;
        const targetTxnMatches = Boolean(targetTask && targetTask.passportImportTxn === journal.targetCopyId);
        // P2-5：只有「同一任务槽 + 同一代数 + 同一内容摘要」才算日志记录的那份目标副本（不凭事务 ID 相同就认定可回滚）。
        const targetIsJournalCopy = Boolean(
          targetSlotMatches && targetDigest && targetDigest === journal.stateDigest &&
          targetGeneration === journalGeneration,
        );
        // 目标已推进：仍在我们的导入槽位（事务 ID 相同，或同代数下内容已变），但摘要/代数不再是日志记录的状态。
        const targetAdvancedPastJournal = Boolean(
          targetSlotMatches && !targetIsJournalCopy &&
          (targetTxnMatches || targetGeneration === journalGeneration),
        );
        const targetHoldsCopy = Boolean(targetSlotMatches && (targetTxnMatches || targetIsJournalCopy));
        if (journal.stage === "prepared") {
          let rolledBack = true;
          if (targetStore && targetIsJournalCopy) {
            const rolled = await rollbackTargetCopy(targetStore, journal.priorTarget ?? null);
            rolledBack = rolled.ok;
            if (!rolled.ok) {
              process.stderr.write(`[dsh-mentor] 交接日志 ${journal.key} 回滚目标副本失败，保留 prepared 供下次启动重试：${rolled.error}\n`);
            }
          } else if (targetStore && targetAdvancedPastJournal) {
            // P2-5：目标副本在崩溃后已产生后续进度，绝不凭事务 ID 相同就回滚；保留目标并标记需人工处理。
            const marked = await updateHandoffJournal(config.stateDir, key, "aborted", {
              recoveredAt: Date.now(),
              recoveredBy: "startup-preserve-advanced",
              preservedTarget: true,
              needsManual: true,
              expectedStateDigest: journal.stateDigest ?? null,
              actualStateDigest: targetDigest ?? null,
              expectedGeneration: journal.generation ?? null,
              actualGeneration: targetGeneration,
            });
            if (!marked.ok) {
              process.stderr.write(`[dsh-mentor] 交接日志 ${journal.key} 目标已推进但标记 aborted 失败（保留 prepared）：${String(marked.error?.message ?? marked.error ?? marked.reason)}\n`);
            } else {
              markFinal("aborted", { preservedTarget: true, needsManual: true });
              process.stderr.write(`[dsh-mentor] 交接日志 ${journal.key} 的 prepared 目标副本已推进（摘要/代数不再匹配日志记录），保留目标并标记 needsManual，未回滚\n`);
            }
            continue;
          }
          if (rolledBack) {
            const marked = await updateHandoffJournal(config.stateDir, key, "aborted", {
              recoveredAt: Date.now(),
              recoveredBy: "startup-abort",
            });
            if (marked.ok) markFinal("aborted", { preservedTarget: false, needsManual: false });
          }
          continue;
        }
        // committed：先确认目标副本已持久存在，否则绝不释放源
        if (!targetHoldsCopy) {
          process.stderr.write(`[dsh-mentor] 交接日志 ${journal.key} 处于 committed 但目标副本未确认，暂不释放源归属\n`);
          continue;
        }
        const sourceStore = journal.sourceSessionId ? findSession(journal.sourceSessionId) : null;
        let sourceReleased = true;
        if (sourceStore && sourceStore !== targetStore) {
          const srcTask = sourceStore.get?.() ?? null;
          if (srcTask && srcTask.id === journal.taskId) {
            const rel = await releaseOwner(sourceStore, {
              taskId: journal.taskId,
              sessionId: journal.sourceSessionId,
              generation: journal.sourceGeneration ?? undefined,
              stateDigest: journal.sourceStateDigest ?? undefined,
              reason: "passport-takeover-recovery",
            });
            if (!rel.ok) {
              sourceReleased = false;
              process.stderr.write(
                `[dsh-mentor] 交接日志 ${journal.key} 补释放源归属被拒（源已推进/切换任务），保留 committed 并保护源副本：${String(rel.error?.message ?? rel.reason ?? "unknown")}\n`,
              );
              // 增量字段：记录拒因供审计，日志保持 committed（下次启动可继续重试条件释放）。
              try {
                await updateHandoffJournal(config.stateDir, key, "committed", {
                  sourceReleaseRejectedAt: Date.now(),
                  sourceReleaseReason: rel.reason ?? rel.check?.reason ?? "owner-release-rejected",
                });
              } catch {}
            }
          }
        }
        if (sourceReleased) {
          const marked = await updateHandoffJournal(config.stateDir, key, "released", {
            recoveredAt: Date.now(),
            recoveredBy: "startup-complete",
          });
          if (marked.ok) markFinal("released", { preservedTarget: false, needsManual: false });
        }
      } catch (error) {
        process.stderr.write(`[dsh-mentor] 交接日志 ${journal.key ?? "?"} 恢复失败：${String(error?.message ?? error)}\n`);
      }
    }
    return collectProtection();
  };
  // 恢复交接事务后再做启动去重（顺序不能反，见上方注释）；恢复结果给出受日志保护的源/目标副本与 owner 提示。
  const recoveredHandoffs = await recoverHandoffs();
  protectedHandoffSources = recoveredHandoffs?.protectedSources ?? [];
  protectedHandoffTargets = recoveredHandoffs?.protectedTargets ?? [];
  handoffOwnerHints = recoveredHandoffs?.ownerHints ?? [];
  // P1-1：与仍处于 prepared/committed（或 aborted 但 preservedTarget/needsManual）交接日志冲突的源副本必须保留。
  const handoffProtectionFor = (task) => {
    if (!task || typeof task !== "object") return null;
    const sessionId = task.mainSessionId ?? null;
    return protectedHandoffSources.find(
      (entry) => entry.taskId === task.id && entry.sourceSessionId === sessionId,
    ) ?? null;
  };
  // R3d(P1-2)：交接日志的目标副本保护匹配（taskId + targetCopyId 事务号，或 targetSessionId 同槽）。
  const handoffTargetProtectionFor = (task) => {
    if (!task || typeof task !== "object") return null;
    const sessionId = task.mainSessionId ?? null;
    const txn = typeof task.passportImportTxn === "string" ? task.passportImportTxn : null;
    return protectedHandoffTargets.find((entry) => {
      if (entry.taskId !== task.id) return false;
      if (entry.targetCopyId && txn && entry.targetCopyId === txn) return true;
      return Boolean(entry.targetSessionId && sessionId && entry.targetSessionId === sessionId);
    }) ?? null;
  };
  const noteDedupePreserved = async (guard) => {
    if (!config.stateDir || !guard?.key) return;
    const role = guard.role === "target" ? "target" : "source";
    const sessionId = role === "target" ? (guard.targetSessionId ?? null) : guard.sourceSessionId;
    try {
      await updateHandoffJournal(config.stateDir, guard.key, guard.stage, {
        dedupePreservedAt: Date.now(),
        dedupePreserved: true,
        dedupePreservedSessionId: sessionId,
        // R3d 增量：记录被保留的一侧（source 沿用旧字段语义，target 另记目标会话/事务号）。
        dedupePreservedRole: role,
        ...(role === "target" ? {
          dedupePreservedTargetSessionId: guard.targetSessionId ?? null,
          dedupePreservedTargetCopyId: guard.targetCopyId ?? null,
        } : {}),
      });
    } catch {}
  };
  const describeDedupeGuard = (guard) => {
    const role = guard.role === "target" ? "目标" : "源";
    const sessionId = guard.role === "target" ? guard.targetSessionId : guard.sourceSessionId;
    return `启动去重保留受交接日志（${guard.stage}）保护的${role}副本：task=${guard.taskId} session=${sessionId}`;
  };
  const handoffDedupeGuardFor = (task) => {
    const source = handoffProtectionFor(task);
    if (source) return { ...source, role: "source" };
    const target = handoffTargetProtectionFor(task);
    if (target) return { ...target, role: "target" };
    return null;
  };
  const byTaskId = new Map();
  for (const s of new Set(stores.values())) {
    const t = s.get();
    if (!t?.id) continue;
    const prev = byTaskId.get(t.id);
    if (!prev) { byTaskId.set(t.id, s); continue; }
    if (isNewer(t, prev.get())) {
      const guard = handoffDedupeGuardFor(prev.get());
      if (guard) {
        // P1-1：受交接日志保护的源副本（源已推进、committed 补释放被拒）不得被去重移除；保留两份副本，日志留档。
        // R3d(P1-2)：目标副本同样受保护（版本排序处于被淘汰位时也不清理）。
        process.stderr.write(`[dsh-mentor] ${describeDedupeGuard(guard)}\n`);
        await noteDedupePreserved(guard);
      } else {
        await discardDuplicate(prev);
      }
      if (selected === prev) selected = s;
      byTaskId.set(t.id, s);
    } else {
      const guard = handoffDedupeGuardFor(t);
      if (guard) {
        process.stderr.write(`[dsh-mentor] ${describeDedupeGuard(guard)}\n`);
        await noteDedupePreserved(guard);
      } else {
        await discardDuplicate(s);
      }
      if (selected === s) selected = prev;
    }
  }
  const forSession = async (sessionId) => {
    if (closing) throw new Error("插件正在卸载，不能创建或选择会话");
    if (typeof sessionId !== "string" || !sessionId.trim()) throw new Error("当前操作缺少宿主会话身份");
    const found = findSession(sessionId);
    if (found) { selected = found; return found; }
    const key = createHash("sha256").update(sessionId).digest("hex").slice(0, 32);
    if (!stores.has(key)) {
      if (!creating.has(key)) {
        creating.set(
          key,
          factory(base ? path.join(base, key) : "")
            .then(async (s) => {
              applySettings(s);
              await hydrateStoreOperations(s, base ? path.join(base, key) : (config.stateDir || null));
              stores.set(key, s);
              return s;
            })
            .finally(() => creating.delete(key)),
        );
      }
      await creating.get(key);
    }
    if (closing) throw new Error("插件正在卸载，不能创建或选择会话");
    selected = stores.get(key);
    return selected;
  };
  // P1-3：选取 store 不再登记操作。面板命令由 dispatchCommand 在任务/版本校验
  // 通过之后才 markOperationStart，版本过期直接返回的请求不会在台账留下 pending 记录。
  const selectReadOnly = (payload) => {
    const safe = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
    const targetTaskId = safe.taskId || safe.params?.taskId;
    if (targetTaskId) {
      const s = taskStore(targetTaskId);
      if (!s) throw new Error("任务不存在或尚未加载，请刷新任务列表");
      return s;
    }
    if (typeof safe.sessionId === "string" && safe.sessionId.trim()) {
      const found = findSession(safe.sessionId);
      if (found) return found;
      const key = createHash("sha256").update(safe.sessionId).digest("hex").slice(0, 32);
      const byKey = stores.get(key);
      if (byKey) return byKey;
      // 显式按 sessionId 查询未知会话时返回空只读视图，绝不回退到其他会话的全局 selected 误导归属
      return { get: () => null, settings: config };
    }
    return selected;
  };
  // 2026-11-13 修：tasks 列表不过滤终态，导致面板把早已归档的任务（含其停在 rework 的阶段进度）
  // 当成进行中的任务一直显示。归档 = 不再关心，从 summaries 里剔除；all()/select()/get() 不受影响，
  // 归档任务仍可按 id 选中与读取。
  // 面板状态快照同时作为操作台账的查询通道：每条任务摘要附带最近操作记录。
  // 归档任务仅在有未决/近期操作时临时保留（供 clear 后凭 operationId 确认），
  // 没有操作记录时保持原来的过滤行为与字段集合。
  const summarize = () => {
    const recentCutoff = Date.now() - 5 * 60 * 1000;
    const rows = all().map((s) => {
      const t = s.get();
      if (!t) return null;
      const ops = operationsSummary(s, t.id);
      const hasRecentOp = Boolean(ops && Object.values(ops).some((entry) =>
        entry && (entry.status === "pending" || Number(entry.at) > recentCutoff)));
      if (t.phase === "archived" && !hasRecentOp) return null;
      const row = {
        taskId: t.id,
        mainSessionId: t.mainSessionId ?? null,
        objective: t.objective,
        phase: t.phase,
        revision: t.revision,
        updatedAt: Number(t.updatedAt) || 0,
      };
      if (ops) row.operations = ops;
      // P2-5：台账落盘失败也随任务摘要暴露（字段增量，无错误时不出现）。
      const opsError = operationPersistErrors.get(s);
      if (opsError) row.operationsPersistError = { ...opsError };
      return row;
    }).filter(Boolean);
    rows.sort((a, b) => b.updatedAt - a.updatedAt);
    return rows.map(({ updatedAt: _updatedAt, ...row }) => row);
  };
  async function projectHistory(current) {
    if (typeof current?.workspaceRoot !== "string" || !current.workspaceRoot.trim()) return [];
    const rootKey = value => {
      const resolved = path.resolve(value);
      return process.platform === "win32" ? resolved.toLowerCase() : resolved;
    };
    const root = rootKey(current.workspaceRoot);

    const MAX_PROJECT_HISTORY = 30;
    const MAX_ARCHIVE_SCAN = 500;
    const candidates = all().map(store => store.get()).filter(
      (t) => t && typeof t.workspaceRoot === "string" && t.workspaceRoot.trim() && rootKey(t.workspaceRoot) === root,
    );
    const seenIds = new Set([current.id, ...candidates.map((t) => t.id)]);
    if (config.stateDir) {
      const dir = path.join(config.stateDir, "history");
      try {
        const names = (await readdir(dir, { withFileTypes: true }))
          .filter(entry => entry.isFile() && /^[a-f0-9]{64}\.json$/u.test(entry.name));
        const files = await Promise.all(names.map(async entry => {
          const file = path.join(dir, entry.name);
          try { return { file, time: (await stat(file)).mtimeMs }; }
          catch { return null; }
        }));
        const sortedFiles = files.filter(Boolean).sort((a, b) => b.time - a.time).slice(0, MAX_ARCHIVE_SCAN);
        let matchedArchiveCount = 0;
        // 先按项目过滤，再截断至 30 条本项目历史，避免其他项目的归档把本项目样本全部挤掉
        for (const item of sortedFiles) {
          if (matchedArchiveCount >= MAX_PROJECT_HISTORY) break;
          try {
            const parsed = JSON.parse(await readFile(item.file, "utf8"));
            if (!parsed || typeof parsed.workspaceRoot !== "string" || !parsed.workspaceRoot.trim()) continue;
            if (rootKey(parsed.workspaceRoot) !== root) continue;
            if (seenIds.has(parsed.id)) continue;
            seenIds.add(parsed.id);
            candidates.push(parsed);
            matchedArchiveCount += 1;
          } catch {}
        }
      } catch (error) { if (error?.code !== "ENOENT") throw error; }
    }
    const history = [];
    const seen = new Set([current.id]);
    for (const task of candidates.filter(Boolean).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))) {
      if (seen.has(task.id) || typeof task.workspaceRoot !== "string" || !task.workspaceRoot.trim() || rootKey(task.workspaceRoot) !== root) continue;
      seen.add(task.id);
      history.push(task);
      if (history.length >= MAX_PROJECT_HISTORY) break;
    }
    return history;
  }
  async function lessons(current, query = "", { touchedPaths = null } = {}) {
    const keyword = String(query).trim().toLowerCase();
    const results = [];
    const seenLesson = new Set();
    if (config.stateDir && current?.workspaceRoot) {
      // v0.5 修复：持久化模式严格遵守 candidate-first，绝不经 projectHistory 泄漏未采纳历史 finding
      try {
        const accepted = await queryAcceptedLessons(config.stateDir, {
          workspaceRoot: current.workspaceRoot,
          query,
          touchedPaths,
          limit: 5,
        });
        for (const item of accepted) {
          const text = String(item.lesson ?? "").trim();
          if (!text || seenLesson.has(text.toLowerCase())) continue;
          seenLesson.add(text.toLowerCase());
          results.push({
            source: "accepted-lesson",
            fingerprint: item.fingerprint,
            kind: item.kind ?? item.source,
            taskId: item.sourceTaskIds?.at(-1) ?? null,
            stageId: item.stageId ?? null,
            lesson: text,
            rule: item.rule ?? text,
            ...(item.fileMatch?.length ? { fileMatch: item.fileMatch } : {}),
            occurrences: item.occurrences ?? 1,
            helpful: item.helpful ?? 0,
            harmful: item.harmful ?? 0,
          });
          if (results.length === 5) break;
        }
        if (results.length > 0) {
          try {
            await recordLessonFeedback(config.stateDir, {
              fingerprints: results.map((r) => r.fingerprint),
              outcome: "injected",
              workspaceRoot: current.workspaceRoot,
            });
          } catch {}
        }
      } catch {
        /* 读取异常不阻断主流程 */
      }
      return results;
    }
    // 仅纯内存模式（无 stateDir，兼容隔离单测）才回退检索内存会话历史闭环 finding
    for (const task of await projectHistory(current)) {
      for (const finding of task.findings ?? []) {
        if (finding.status !== "closed") continue;
        const review = task.reviews?.find(item => item.id === finding.resolvedByReviewId && item.verdict === "pass" && !item.selfReviewed);
        if (!review || (keyword && ![task.objective, finding.text].some(value => String(value).toLowerCase().includes(keyword)))) continue;
        const text = String(finding.text ?? "").trim();
        if (seenLesson.has(text.toLowerCase())) continue;
        seenLesson.add(text.toLowerCase());
        results.push({ taskId: task.id, planVersion: review.scope?.planVersion ?? task.planVersion, reviewId: review.id,
          findingId: finding.id, lesson: finding.text, response: finding.responses?.at(-1)?.summary ?? null,
          check: review.checks?.find(item => item.findingIds?.includes(finding.id))?.observation ?? null });
        if (results.length === 5) return results;
      }
    }
    return results;
  }
  async function projectLessons(workspaceRoot) {
    if (!config.stateDir || !workspaceRoot) return { accepted: [], candidates: [], dismissedCount: 0 };
    return listProjectLessons(config.stateDir, { workspaceRoot });
  }
  return {
    get shuttingDown() { return closing; },
    async close() {
      closing = true;
      for (const store of all()) store.shuttingDown = true;
      await Promise.allSettled([...creating.values()]);
      // 再次兜底标记，彻底封堵 creating 微任务窗口逃逸
      for (const store of all()) store.shuttingDown = true;
    },
    lessons,
    projectHistory,
    projectLessons,
    async calibration(current, workClass, stageCount) {
      return workClass ? calibrateWork(await projectHistory(current),workClass,stageCount) : null;
    },
    settings: Object.freeze({ ...config, requireCheckpointReviews: true }),
    get: () => selected.get(), set: (next, meta) => selected.set(next, meta), clear: () => selected.clear(),
    all, summaries: summarize, forSession, findSession, selectReadOnly,
    otherOwners, archiveOwner, releaseOwner, withTaskLock,
    async forAgent(agent) { return forSession(agent?.session?.id); },
    async select(payload = {}) {
      const safe = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
      const targetTaskId = safe.taskId || safe.params?.taskId;
      if (targetTaskId) {
        const s = taskStore(targetTaskId);
        if (!s) throw new Error("任务不存在或尚未加载，请刷新任务列表");
        return s;
      }
      if (typeof safe.sessionId === "string" && safe.sessionId.trim()) return forSession(safe.sessionId);
      return selected;
    },
    async archiveBeforeReplace(store) {
      const t=store.get();
      if (config.stateDir && t) await writeState(path.join(config.stateDir,"history",createHash("sha256").update(t.id).digest("hex")+".json"),t);
    },
    flush: () => Promise.all(all().map(s => s.flush?.())),
    async drain() {
      let stable = false;
      for (let round = 0; !stable && round < 16; round += 1) {
        await Promise.allSettled([...creating.values()]);
        const current = all();
        const seen = current.map(s => s.flush?.());
        await Promise.allSettled(current.map(s => s.drain?.() ?? s.flush?.()));
        // P2-5：退出/卸载等待任务 store 时也必须等操作台账（operations.json）写完。
        const opsSeen = [...operationWriteChains.values()];
        await Promise.allSettled(opsSeen);
        const latest = all();
        const opsLatest = [...operationWriteChains.values()];
        stable = creating.size === 0 && latest.length === current.length &&
          latest.every((s, i) => s === current[i] && s.flush?.() === seen[i]) &&
          opsLatest.length === opsSeen.length && opsLatest.every((p, i) => p === opsSeen[i]);
      }
      // 最后一轮可能又追加了台账写，循环退出后再兜底等一次。
      await Promise.allSettled([...operationWriteChains.values()]);
    },
  };
}
