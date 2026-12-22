/**
 * 持久化层（SPEC §5）。
 *
 * 三条硬要求：
 *   1. 原子写：写 .tmp → fsync → rename，避免半截文件
 *   2. 损坏不静默重建：先移入 quarantine/ 再新建，并把隔离路径返回
 *   3. revision 冲突检测：写入前比对 expectedRevision
 */

import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";

import { ERR, MentorError } from "../errors.js";

const WIN_RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const RENAME_BACKOFF_MS = [10, 25, 50, 100, 200];

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 原子写入任意可序列化对象为 JSON（v2.2 M2：UUID 临时文件名防同毫秒碰撞 + Windows EPERM/EBUSY 指数退避重试）。
 *
 * @param {string} filePath 目标文件绝对路径
 * @param {unknown} data
 */
async function atomicWriteJsonWithSha(filePath, data) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });

  const tmp = `${filePath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`;
  const text = `${JSON.stringify(data, null, 2)}\n`;
  const sha256 = fingerprintOf(text).sha256;

  let handle;
  try {
    handle = await fs.open(tmp, "w");
    await handle.writeFile(text, "utf8");
    // 落盘后再改名，保证 rename 之后读到的是完整内容
    await handle.sync();
  } catch (err) {
    if (handle) { try { await handle.close(); } catch {} handle = null; }
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch (closeErr) {
        await fs.rm(tmp, { force: true }).catch(() => {});
        throw closeErr;
      }
    }
  }

  const retryOnWin = process.platform === "win32";
  let lastErr = null;
  for (let attempt = 0; attempt <= RENAME_BACKOFF_MS.length; attempt += 1) {
    try {
      await fs.rename(tmp, filePath);
      return sha256;
    } catch (err) {
      lastErr = err;
      if (retryOnWin && attempt < RENAME_BACKOFF_MS.length && WIN_RETRYABLE_RENAME_CODES.has(err?.code)) {
        await sleepMs(RENAME_BACKOFF_MS[attempt]);
        continue;
      }
      break;
    }
  }
  // rename 失败要清掉临时文件，避免堆积
  await fs.rm(tmp, { force: true }).catch(() => {});
  throw lastErr;
}

export async function atomicWriteJson(filePath, data) {
  await atomicWriteJsonWithSha(filePath, data);
}

/**
 * 读取状态文件。
 *
 * - 文件不存在：返回 { state: null, created: true }，由调用方决定初始化
 * - 解析/校验失败：移入 quarantine 后返回 { state: null, corrupt: true, quarantinedTo }
 * - 正常：返回 { state, fingerprint }
 *
 * @param {string} filePath
 * @param {{quarantineDir?:string, validate?:(v:any)=>void}} [options]
 */
export async function readState(filePath, options = {}) {
  const { quarantineDir, validate } = options;

  let raw;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { ok: true, state: null, created: true, corrupt: false, quarantinedTo: null };
    }
    throw err;
  }

  try {
    const parsed = JSON.parse(raw);
    if (typeof validate === "function") validate(parsed);
    return {
      ok: true,
      state: parsed,
      created: false,
      corrupt: false,
      quarantinedTo: null,
      fingerprint: fingerprintOf(raw),
    };
  } catch (err) {
    let target = null;
    let quarantineError;
    try {
      if (quarantineDir) target = await quarantineFile(filePath, quarantineDir);
    } catch (error) {
      quarantineError = String(error?.message ?? error);
    }
    return {
      ok: false,
      state: null,
      created: false,
      corrupt: true,
      quarantinedTo: target,
      ...(quarantineError !== undefined ? { quarantineFailed: true, quarantineError } : {}),
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

async function quarantineFile(filePath, quarantineDir) {
  await fs.mkdir(quarantineDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const base = path.basename(filePath);
  const target = path.join(quarantineDir, `${base}.${stamp}.${process.pid}.${randomUUID()}.corrupt`);
  await fs.rename(filePath, target);
  return target;
}

/**
 * 带 revision 检查的写入。
 *
 * @param {string} filePath
 * @param {object} state 必须含 revision
 * @param {{expectedRevision?:number}} [options]
 */
const writeStateChains = new Map();
// 锁心跳：持有期间周期性刷新锁文件 mtime，慢写/进程暂停不再被其他进程当成死锁。
const STATE_LOCK_HEARTBEAT_MS = 2_000;
// 仅用于「锁内容不可解析」的残锁（崩溃在 open 与写入之间）：超过该写入宽限才回收。
// 可校验持有者的锁一律按持有者存活判定，绝不按年龄强删。
const STATE_LOCK_CORRUPT_GRACE_MS = 5_000;
const STATE_LOCK_RETRY_MS = [10, 20, 40, 80, 120, 200, 300, 400];

function serializeStateWrite(filePath, fn) {
  const abs = path.resolve(filePath);
  const key = process.platform === "win32" ? abs.toLowerCase() : abs;
  const prev = writeStateChains.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => {});
  writeStateChains.set(key, tail);
  tail.finally(() => {
    if (writeStateChains.get(key) === tail) writeStateChains.delete(key);
  });
  return next;
}

/** 解析锁文件持有者；内容不可解析（崩溃在写入前）返回 null。 */
function parseStateLockOwner(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const token = typeof parsed.token === "string" && parsed.token ? parsed.token : null;
    if (!token) return null;
    return {
      token,
      pid: Number.isInteger(parsed.pid) ? parsed.pid : null,
      owner: typeof parsed.owner === "string" ? parsed.owner : null,
      at: typeof parsed.at === "number" ? parsed.at : null,
    };
  } catch {
    return null;
  }
}

/** 持有者进程是否仍存活（同机 pid 校验；EPERM 表示存在但无权发信号，也算存活）。 */
function stateLockOwnerAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function readStateLock(lockPath) {
  try {
    const [raw, st] = await Promise.all([fs.readFile(lockPath, "utf8"), fs.stat(lockPath)]);
    return { owner: parseStateLockOwner(raw), mtimeMs: st.mtimeMs };
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    return { owner: null, mtimeMs: 0, unreadable: true };
  }
}

/**
 * 回收陈旧锁：先确认持有者已不存在（或残锁内容不可解析且过了写入宽限），
 * 再用 rename 原子摘走并回读校验「仍是同一把锁」（token 一致/仍不可解析），一致才丢弃；
 * 若摘走瞬间已换成别人的新锁，原样放回，绝不误删。
 */
async function reclaimStaleStateLock(lockPath, snapshot) {
  const claiming = `${lockPath}.reclaim.${process.pid}.${randomUUID().slice(0, 8)}`;
  try {
    await fs.rename(lockPath, claiming);
  } catch (err) {
    if (err?.code === "ENOENT") return "gone";
    throw err;
  }
  let currentRaw = null;
  try { currentRaw = await fs.readFile(claiming, "utf8"); } catch {}
  const currentOwner = currentRaw === null ? null : parseStateLockOwner(currentRaw);
  const sameLock = snapshot.owner ? currentOwner?.token === snapshot.owner.token : currentOwner === null;
  if (sameLock) {
    await fs.rm(claiming, { force: true }).catch(() => {});
    return "reclaimed";
  }
  await fs.rename(claiming, lockPath).catch(() => {});
  return "changed";
}

/**
 * 释放本进程持有的锁：同样先 rename 摘走再核对 token，只删除确认是自己那把锁的文件；
 * 绝不按字符串包含或盲删路径，避免误删另一进程刚建的新锁。
 */
async function releaseOwnedStateLock(lockPath, token) {
  const claiming = `${lockPath}.release.${process.pid}.${randomUUID().slice(0, 8)}`;
  try {
    await fs.rename(lockPath, claiming);
  } catch {
    return false;
  }
  let currentRaw = null;
  try { currentRaw = await fs.readFile(claiming, "utf8"); } catch {}
  const currentOwner = currentRaw === null ? null : parseStateLockOwner(currentRaw);
  if (currentOwner?.token === token) {
    await fs.rm(claiming, { force: true }).catch(() => {});
    return true;
  }
  await fs.rename(claiming, lockPath).catch(() => {});
  return false;
}

/**
 * 跨进程文件级写锁（O_CREAT | O_EXCL 原子建锁 + 所有权校验回收），
 * 防止共用同一 stateDir 的两个宿主实例并发写盘互相覆盖。
 *
 * 2026-12-15 修（复核 09）：原实现只看锁文件 mtime 超 10 秒就删锁，慢磁盘/暂停进程会被第二个写者
 * 同时进入临界区。现在锁内容记录持有者 {pid, owner(hostname:pid), token, at}，持有期间每 2 秒
 * 刷新一次 mtime 续期；等待方只按「持有者 pid 是否存活」判定陈旧，不再按年龄强删；回收与释放
 * 都必须用 rename+token 回读确认删除的就是同一把锁。
 */
async function withStateFileLock(filePath, fn) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const lockPath = `${filePath}.lock`;
  const token = `${process.pid}:${Date.now()}:${randomUUID().slice(0, 8)}`;
  const owner = `${hostname()}:${process.pid}`;
  let acquired = false;
  for (let attempt = 0; attempt <= STATE_LOCK_RETRY_MS.length; attempt += 1) {
    try {
      const fh = await fs.open(lockPath, "wx");
      try {
        await fh.writeFile(JSON.stringify({ pid: process.pid, owner, token, at: Date.now() }), "utf8");
      } finally {
        await fh.close();
      }
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      const snapshot = await readStateLock(lockPath);
      if (!snapshot) continue; // 刚被释放
      if (snapshot.owner) {
        // 可校验持有者：pid 仍存活 → 一律等待（无论持有多久），只有确证进程已退出才回收
        if (!stateLockOwnerAlive(snapshot.owner.pid)) {
          const outcome = await reclaimStaleStateLock(lockPath, snapshot);
          if (outcome !== "changed") continue;
        }
      } else if (!snapshot.unreadable && Date.now() - (snapshot.mtimeMs || 0) > STATE_LOCK_CORRUPT_GRACE_MS) {
        // 内容不可解析（崩溃在 open 与写入之间）且已超过建锁写入宽限：按同一把残锁回收
        const outcome = await reclaimStaleStateLock(lockPath, snapshot);
        if (outcome !== "changed") continue;
      }
      if (attempt < STATE_LOCK_RETRY_MS.length) {
        await sleepMs(STATE_LOCK_RETRY_MS[attempt]);
      }
    }
  }
  if (!acquired) {
    throw new MentorError(
      ERR.REVISION_CONFLICT,
      "状态文件正被另一宿主进程写入（跨进程写锁超时），已拒绝覆盖",
      { filePath, lockPath },
    );
  }
  // 续期：持有期间持续刷新 mtime，慢写/暂停不再被误判为陈旧
  const heartbeat = setInterval(() => {
    const now = new Date();
    fs.utimes(lockPath, now, now).catch(() => {});
  }, STATE_LOCK_HEARTBEAT_MS);
  heartbeat.unref?.();
  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
    try { await releaseOwnedStateLock(lockPath, token); } catch {}
  }
}

export async function removeStateIfOwned(filePath, expectedFingerprint) {
  return serializeStateWrite(filePath, () => withStateFileLock(filePath, async () => {
    const disk = await readState(filePath);
    if (disk.corrupt || (disk.state && (!expectedFingerprint || disk.fingerprint?.sha256 !== expectedFingerprint))) {
      throw new MentorError(ERR.REVISION_CONFLICT, "磁盘状态已变化，拒绝删除");
    }
    if (disk.state) await fs.unlink(filePath);
  }));
}

export async function writeState(filePath, state, options = {}) {
  if (!state || !Number.isSafeInteger(state.revision) || state.revision < 0) {
    throw new MentorError(
      ERR.INTERNAL,
      "writeState 需要带有效非负整数 revision 的状态对象",
    );
  }

  return serializeStateWrite(filePath, () =>
    withStateFileLock(filePath, async () => {
      const { expectedRevision, expectedFingerprint, onFingerprint } = options;
      if (expectedRevision !== undefined || expectedFingerprint !== undefined) {
        const current = await readState(filePath);
        if (current.corrupt) {
          throw new MentorError(
            ERR.STATE_CORRUPT,
            `目标状态文件已损坏，拒绝在未隔离前静默覆写：${current.reason ?? "corrupt JSON"}`,
            { filePath, reason: current.reason ?? null },
          );
        }
        if (current.state && !Number.isSafeInteger(current.state.revision)) {
          throw new MentorError(
            ERR.STATE_CORRUPT,
            "目标状态文件缺少合法数字 revision，拒绝静默覆写",
            { filePath },
          );
        }
        if (expectedRevision !== undefined) {
          const currentRevision = current.state ? current.state.revision : 0;
          if (currentRevision !== expectedRevision) {
            throw new MentorError(
              ERR.REVISION_CONFLICT,
              `revision 冲突：期望 ${expectedRevision}，实际 ${currentRevision}`,
              { expectedRevision, currentRevision },
            );
          }
        }
        if (expectedFingerprint !== undefined) {
          const currentSha = current.state ? (current.fingerprint?.sha256 ?? null) : null;
          if (currentSha !== expectedFingerprint) {
            throw new MentorError(
              ERR.REVISION_CONFLICT,
              `状态文件已被其他宿主进程修改（磁盘指纹冲突：期望 ${expectedFingerprint ? expectedFingerprint.slice(0, 12) : "empty"}，实际 ${currentSha ? currentSha.slice(0, 12) : "empty"}），已拒绝覆盖`,
              {
                expectedFingerprint,
                actualFingerprint: currentSha,
                diskRevision: current.state?.revision ?? null,
                diskTaskId: current.state?.id ?? null,
              },
            );
          }
        }
      }

      const writtenSha = await atomicWriteJsonWithSha(filePath, state);
      if (typeof onFingerprint === "function") {
        onFingerprint(writtenSha);
      }
      return state;
    }),
  );
}

/** 内容指纹：字节数与 sha256（用于"改前/改后"可比对） */
export function fingerprintOf(text) {
  return {
    bytes: Buffer.byteLength(text, "utf8"),
    sha256: createHash("sha256").update(text, "utf8").digest("hex"),
  };
}

/** 对文件取指纹（含 mtime），读不到返回 null */
export async function fileFingerprint(filePath) {
  try {
    const [raw, stat] = await Promise.all([
      fs.readFile(filePath, "utf8"),
      fs.stat(filePath),
    ]);
    return { ...fingerprintOf(raw), mtimeMs: stat.mtimeMs };
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
}

/**
 * 默认校验器：状态对象必须满足的最小形状。
 * 供 readState 的 validate 选项直接使用。
 */
export function assertStateShape(state) {
  const fail = (msg) => {
    throw new MentorError(ERR.STATE_CORRUPT, msg);
  };
  if (!state || typeof state !== "object") fail("状态必须是对象");
  if (typeof state.id !== "string" || state.id.length === 0) fail("缺少 id");
  if (typeof state.revision !== "number") fail("缺少 revision");
  if (typeof state.phase !== "string") fail("缺少 phase");
  if (!Array.isArray(state.criteria)) fail("criteria 必须是数组");
  if (!Array.isArray(state.stages)) fail("stages 必须是数组");
  if (!Array.isArray(state.nodeRuns)) fail("nodeRuns 必须是数组");
  if (!Array.isArray(state.findings)) fail("findings 必须是数组");
  if (!Array.isArray(state.reviews)) fail("reviews 必须是数组");
}
