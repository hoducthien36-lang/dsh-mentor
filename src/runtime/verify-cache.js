/**
 * v2.2 M2 · 内容寻址验证动作缓存（Content-Addressed Verification Action Cache, CAS）
 *
 * 灵感源自 Bazel / Buck2 Action Cache：
 *   - 语法检查（auto-syntax）：按 `sha256(fileContent) + ext + moduleType + toolSig` 绝对内容寻址（不可变，零过期误命中）；
 *   - Shell 前置硬检查（precheck）：按 `workspaceDigest + command + cwd + envSig(含 .env/lockfile mtime) + nodeVersion`
 *     寻址，保守 TTL（默认 10 分钟），且严格 Fail-Closed：
 *       1. 所有类型均仅缓存「通过（ok: true）」结果（失败/超时绝不缓存，避免永久投毒或掩盖偶发故障）；
 *       2. 命中 custom/mock runner、strict+rework、noCache=true、或含易变标记（--watch / curl / wget / date / docker）
 *          时自动绕过缓存；
 *       3. 内存 LRU 上限 512 条 + 可选防抖原子落盘至 `stateDir/verify-cache.json`（跨插件重载/DSH 重启持久复用）。
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { atomicWriteJson } from "../persist/store.js";

export const VERIFY_CACHE_MAX_ENTRIES = 512;
export const DEFAULT_PRECHECK_CACHE_TTL_MS = 10 * 60 * 1000;
export const VERIFY_CACHE_FILE_NAME = "verify-cache.json";
const VERIFY_CACHE_SCHEMA_VERSION = 1;
const PERSIST_DEBOUNCE_MS = 250;
const MAX_PERSISTED_TAIL_CHARS = 512;

const NON_HERMETIC_CMD_RE = /(?:^|\s)(?:--watch|-w)(?=\s|$)|\b(?:curl|wget|fetch|date|Get-Date|nc|ssh|ping|docker)\b|https?:\/\//iu;

const cacheMap = new Map(); // key -> { kind, value, savedDurationMs, storedAt, expiresAt }
const stats = {
  hits: 0,
  misses: 0,
  savedMs: 0,
  loadedFromDisk: 0,
  persistedWrites: 0,
};

let persistFilePath = null;
let persistTimer = null;
let persistInFlight = Promise.resolve();
let dirty = false;

function compactValueForPersist(value) {
  if (!value || typeof value !== "object") return value;
  const copy = { ...value };
  if (typeof copy.stdoutTail === "string" && copy.stdoutTail.length > MAX_PERSISTED_TAIL_CHARS) {
    copy.stdoutTail = copy.stdoutTail.slice(-MAX_PERSISTED_TAIL_CHARS);
  }
  if (typeof copy.stderrTail === "string" && copy.stderrTail.length > MAX_PERSISTED_TAIL_CHARS) {
    copy.stderrTail = copy.stderrTail.slice(-MAX_PERSISTED_TAIL_CHARS);
  }
  return copy;
}

function schedulePersist() {
  if (!persistFilePath) return;
  dirty = true;
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void flushVerifyCache();
  }, PERSIST_DEBOUNCE_MS);
  persistTimer.unref?.();
}

/**
 * 启用 CAS 缓存跨进程磁盘持久化（读取已有 stateDir/verify-cache.json 并自动过滤过期/非通过项）。
 */
export async function initVerifyCachePersistence(stateDir, { now = Date.now() } = {}) {
  if (!stateDir || typeof stateDir !== "string" || !stateDir.trim()) {
    persistFilePath = null;
    return { ok: false, loaded: 0, path: null };
  }
  const target = path.join(path.resolve(stateDir), VERIFY_CACHE_FILE_NAME);
  if (persistFilePath && persistFilePath !== target) {
    // 切换 stateDir 时先隔离内存缓存，防跨工作区/跨 stateDir 污染
    cacheMap.clear();
  }
  persistFilePath = target;
  let loaded = 0;
  try {
    const raw = JSON.parse(await readFile(target, "utf8"));
    if (raw && raw.version === VERIFY_CACHE_SCHEMA_VERSION && Array.isArray(raw.entries)) {
      for (const item of raw.entries) {
        if (!item || typeof item.key !== "string" || !item.value || item.value.ok !== true) continue;
        const kind = item.kind || "precheck";
        // 仅允许纯内容哈希的 auto-syntax 永不过期；precheck 条目强制受 TTL 上限约束，防磁盘注入永久假绿
        const maxAllowedExpiry = now + DEFAULT_PRECHECK_CACHE_TTL_MS;
        let expiresAt = item.expiresAt === null ? null : Number(item.expiresAt);
        if (kind !== "auto-syntax") {
          if (expiresAt === null || !Number.isFinite(expiresAt) || now > expiresAt) continue;
          if (expiresAt > maxAllowedExpiry) expiresAt = maxAllowedExpiry;
        } else if (expiresAt !== null && (!Number.isFinite(expiresAt) || now > expiresAt)) {
          continue;
        }
        if (!cacheMap.has(item.key)) {
          cacheMap.set(item.key, {
            kind,
            value: compactValueForPersist(item.value),
            savedDurationMs: Math.max(0, Number(item.savedDurationMs) || 0),
            storedAt: Number.isFinite(item.storedAt) ? item.storedAt : now,
            expiresAt,
          });
          loaded += 1;
        }
        if (cacheMap.size >= VERIFY_CACHE_MAX_ENTRIES) break;
      }
      stats.loadedFromDisk += loaded;
    }
  } catch {
    // 首次运行或缓存损坏时静默以空缓存启动（绝不阻塞插件加载）
  }
  return { ok: true, loaded, path: target };
}

/**
 * 立即将当前内存 CAS 缓存原子落盘（用于插件 dispose 或测试显式刷盘）。
 */
export async function flushVerifyCache({ now = Date.now(), detach = false } = {}) {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  const target = persistFilePath;
  if (detach) persistFilePath = null;
  if (!target || !dirty) {
    await persistInFlight.catch(() => {});
    return { ok: true, written: 0, path: target };
  }
  dirty = false;

  const entries = [];
  for (const [key, item] of cacheMap.entries()) {
    if (!item?.value || item.value.ok !== true) continue;
    if (item.expiresAt !== null && now > item.expiresAt) continue;
    entries.push({
      key,
      kind: item.kind,
      value: compactValueForPersist(item.value),
      savedDurationMs: item.savedDurationMs,
      storedAt: item.storedAt,
      expiresAt: item.expiresAt,
    });
  }
  const payload = {
    version: VERIFY_CACHE_SCHEMA_VERSION,
    updatedAt: now,
    entries: entries.slice(-VERIFY_CACHE_MAX_ENTRIES),
  };
  const writeOp = persistInFlight
    .catch(() => {})
    .then(async () => {
      await atomicWriteJson(target, payload);
      stats.persistedWrites += 1;
      return { ok: true, written: payload.entries.length, path: target };
    })
    .catch((err) => {
      if (!detach) dirty = true;
      return { ok: false, written: 0, path: target, error: String(err?.message ?? err) };
    });
  persistInFlight = writeOp;
  return writeOp;
}

export function isCacheableShellCommand(command) {
  const cmd = String(command ?? "").trim();
  if (!cmd) return false;
  return !NON_HERMETIC_CMD_RE.test(cmd);
}

export function buildSyntaxCacheKey({
  fileSha256,
  ext = ".js",
  moduleType = "unknown",
  toolSig = process.version,
  nodeVersion = process.version,
} = {}) {
  if (!fileSha256) return null;
  return createHash("sha256")
    .update(JSON.stringify({
      kind: "auto-syntax",
      fileSha256,
      ext: String(ext).toLowerCase(),
      moduleType: String(moduleType || "unknown"),
      toolSig: String(toolSig || nodeVersion),
    }), "utf8")
    .digest("hex");
}

export function buildPrecheckCacheKey({
  workspaceDigest,
  command,
  cwd,
  envSig = "",
  nodeVersion = process.version,
} = {}) {
  if (!workspaceDigest || !command || !cwd) return null;
  const resolvedCwd = path.resolve(String(cwd));
  const normCwd = process.platform === "win32" ? resolvedCwd.toLowerCase() : resolvedCwd;
  return createHash("sha256")
    .update(JSON.stringify({
      kind: "precheck",
      workspaceDigest: String(workspaceDigest),
      command: String(command).trim(),
      cwd: normCwd,
      envSig: String(envSig),
      nodeVersion,
    }), "utf8")
    .digest("hex");
}

export function getVerifyCacheEntry(key, { now = Date.now() } = {}) {
  if (!key) return null;
  const hit = cacheMap.get(key);
  if (!hit) {
    stats.misses += 1;
    return null;
  }
  if (hit.expiresAt !== null && now > hit.expiresAt) {
    cacheMap.delete(key);
    stats.misses += 1;
    return null;
  }
  // LRU refresh
  cacheMap.delete(key);
  cacheMap.set(key, hit);
  stats.hits += 1;
  stats.savedMs += Math.max(0, Number(hit.savedDurationMs) || 0);
  return structuredClone(hit.value);
}

export function setVerifyCacheEntry(key, value, {
  kind = "precheck",
  savedDurationMs = 0,
  ttlMs = DEFAULT_PRECHECK_CACHE_TTL_MS,
  now = Date.now(),
} = {}) {
  if (!key || !value) return false;
  // Fail-Closed：所有类型（含 auto-syntax）仅缓存通过结果（ok === true），绝不缓存超时/偶发失败防永久缓存投毒
  if (value.ok !== true) return false;
  const expiresAt = kind === "auto-syntax" || ttlMs === Infinity ? null : now + Math.max(1000, ttlMs);
  if (cacheMap.has(key)) cacheMap.delete(key);
  cacheMap.set(key, {
    kind,
    value: compactValueForPersist(structuredClone(value)),
    savedDurationMs: Math.max(0, Number(savedDurationMs) || 0),
    storedAt: now,
    expiresAt,
  });
  while (cacheMap.size > VERIFY_CACHE_MAX_ENTRIES) {
    const oldest = cacheMap.keys().next().value;
    if (oldest === undefined) break;
    cacheMap.delete(oldest);
  }
  schedulePersist();
  return true;
}

export function getVerifyCacheStats() {
  const total = stats.hits + stats.misses;
  return {
    entries: cacheMap.size,
    hits: stats.hits,
    misses: stats.misses,
    hitRatePct: total > 0 ? Math.round((stats.hits / total) * 100) : null,
    savedMs: stats.savedMs,
    persisted: Boolean(persistFilePath),
    persistPath: persistFilePath,
    loadedFromDisk: stats.loadedFromDisk,
    persistedWrites: stats.persistedWrites,
  };
}

export function clearVerifyCache({ keepPersistence = false } = {}) {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  cacheMap.clear();
  stats.hits = 0;
  stats.misses = 0;
  stats.savedMs = 0;
  stats.loadedFromDisk = 0;
  stats.persistedWrites = 0;
  dirty = false;
  if (!keepPersistence) persistFilePath = null;
}
