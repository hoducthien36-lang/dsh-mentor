/**
 * v0.5 · 双模无侵入工作区快照、宿主真实 Diff 审计与按差异精准回滚
 *
 * 设计守则（对齐 2026 论文与开源 Postmortem）：
 *   1. 双模原生支持：
 *      · Git 仓模式：使用 os.tmpdir() 独立临时 GIT_INDEX_FILE + `git read-tree HEAD`
 *        + `git hash-object -w --no-filters` + `git update-index --index-info` + `git write-tree`。
 *        永不触碰 `.git/index`、永不重命名 `.git`（避开 Cline Windows 炸仓坑）、
 *        永不执行 `.gitattributes` clean/smudge filter（防不可信仓 RCE）、不碰 `git stash`。
 *      · 非 Git 目录模式：lstat 防符号链接/Windows Junction 环路扫描 + 内容寻址 SHA-256 清单
 *        + 轻量受限文本备份，让非 Git 工作区（含本插件自身目录）获得等价 Diff 与精准回滚能力。
 *   2. 安全边界：强制过滤 `isSensitivePath`（.env/.pem/.ssh/私钥）与 Windows 保留设备名（nul/con 等）。
 *   3. 精准回滚：只恢复 `<baseline>..<current>` 中本阶段改动的文件，绝不使用全量
 *      `checkout-index -a -f`（避开 OpenCode 刷全仓 mtime 触发 IDE 重载风暴的坑），
 *      不破坏用户任务前的未提交改动，且在文件被外部修改时默认拒绝（支持 `dryRun` 预览与 `force`）。
 *   4. 体积守恒：持久化到 task JSON 的 `diffAudit` 严格 < 2KB，全文统一 Diff 按需重建。
 */

import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  opendir,
  readFile,
  realpath,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { isSensitivePath, readEvidenceText } from "../review/evidence-reader.js";
import { atomicWriteJson } from "./atomic-json.js";
import { pathsOverlap } from "../tools/parallel.js";
import { globMatchesPath } from "../common.js";

const GIT_TIMEOUT_MS = 12_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const MAX_GIT_RESTORE_BLOB_BYTES = 64 * 1024 * 1024;
const MAX_SCAN_FILES = 20_000;
const MAX_FILES_PER_DIR = 1_000;
const MAX_FILES_PER_SUBTREE = 2_000;
const MAX_FILES_PER_TOP_DIR = 8_000;
const MAX_MENTORIGNORE_BYTES = 64 * 1024;
const MAX_BLOB_BYTES = 512 * 1024;
const MAX_HASH_LARGE_FILE_BYTES = 64 * 1024 * 1024;
const MAX_TASK_BACKUP_BYTES = 20 * 1024 * 1024;
const MAX_MEMORY_SNAPSHOTS_PER_TASK = 32;
const MAX_DIFF_FILES_REPORTED = 50;
const MAX_UNIFIED_DIFF_CHARS = 96_000;

const IGNORED_DIRS = new Set([
  ".git",
  ".mentor-worktrees",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".nuxt",
  "target",
  "__pycache__",
  ".venv",
  "venv",
  "coverage",
  ".cache",
  ".turbo",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".parcel-cache",
  ".vite",
]);

// v2.1.1：同机第三方 AI 代理/插件运行缓存目录（如 GraphFlow / Hindsight）。
// 防藏毒铁律：绝不整目录盲跳过，仅过滤其中的非可执行纯数据/缓存扩展名文件；
// 任何 .js/.ts/.py/.sh/.ps1/.bat/.yaml 等可执行或脚本文件仍会被完整捕获并触发未声明越界告警！
const EXTERNAL_TOOL_CACHE_ROOTS = new Set([
  ".graphflow",
  "graphflow-out",
  ".hindsight",
]);

const BENIGN_CACHE_EXTS = new Set([
  ".json",
  ".jsonl",
  ".ndjson",
  ".txt",
  ".log",
  ".db",
  ".db-wal",
  ".db-shm",
  ".sqlite",
  ".sqlite-wal",
  ".sqlite-shm",
  ".wal",
  ".shm",
  ".lock",
  ".tmp",
  ".idx",
  ".cache",
  ".bin",
  ".map",
  ".parquet",
]);

const OS_JUNK_BASENAMES = new Set([
  ".ds_store",
  "thumbs.db",
  "desktop.ini",
]);

const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/iu;

/**
 * 判断路径是否为安全的第三方代理/插件运行缓存或 OS 元数据文件（非可执行纯数据）。
 * 绝不放行任何敏感凭据路径或代码/脚本扩展名（防攻击者借缓存目录藏毒）。
 */
export function isBenignExternalCachePath(relPath) {
  const norm = toPosix(relPath);
  if (!norm || norm === "." || path.posix.isAbsolute(norm) || /^[a-zA-Z]:/u.test(norm)) return false;
  if (isSensitivePath(norm)) return false;
  const parts = norm.split("/").filter(Boolean);
  if (!parts.length || parts.includes("..")) return false;
  const base = parts[parts.length - 1].toLowerCase();
  if (OS_JUNK_BASENAMES.has(base)) return true;
  if (parts.length < 2) return false;
  const inExternalCache = parts.slice(0, -1).some((seg) => EXTERNAL_TOOL_CACHE_ROOTS.has(seg.toLowerCase()));
  if (!inExternalCache) return false;
  const ext = path.posix.extname(base);
  if (ext && BENIGN_CACHE_EXTS.has(ext)) return true;
  // 兼容 sqlite 双后缀（如 cache.db-wal / cache.sqlite-shm）
  for (const suffix of [".db-wal", ".db-shm", ".sqlite-wal", ".sqlite-shm"]) {
    if (base.endsWith(suffix)) return true;
  }
  return false;
}

/** 纯内存快照存储（当 stateDir 为空时使用，按 taskId 隔离并自动限容） */
const memorySnapshots = new Map(); // taskId -> { snapshots: Map<snapId, manifest>, blobs: Map<sha256, Buffer> }

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function sha256Buf(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function toPosix(rel) {
  return String(rel ?? "").replace(/\\/gu, "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
}

function isIgnoredSegment(segment) {
  if (!segment) return false;
  if (IGNORED_DIRS.has(process.platform === "win32" ? segment.toLowerCase() : segment)) return true;
  if (process.platform === "win32" && WIN_RESERVED_RE.test(segment)) return true;
  return false;
}

function shouldSkipRelPath(relPath) {
  const norm = toPosix(relPath);
  if (!norm || norm === "." || path.posix.isAbsolute(norm) || /^[a-zA-Z]:/u.test(norm)) return true;
  if (isSensitivePath(norm)) return true;
  if (isBenignExternalCachePath(norm)) return true;
  const parts = norm.split("/");
  if (parts.includes("..")) return true;
  return parts.some(isIgnoredSegment);
}

function normalizeRootKey(p) {
  if (!p || typeof p !== "string") return "";
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function stripRelSubdir(gitRel, relSubdir) {
  if (!relSubdir) return gitRel;
  if (process.platform === "win32") {
    if (gitRel.toLowerCase().startsWith(`${relSubdir.toLowerCase()}/`)) {
      return gitRel.slice(relSubdir.length + 1);
    }
    return gitRel;
  }
  return gitRel.startsWith(`${relSubdir}/`) ? gitRel.slice(relSubdir.length + 1) : gitRel;
}

/** 校验回滚写入/删除路径严格位于 rootReal 内且沿途无符号链接/Windows Junction。 */
async function assertSafeRollbackTarget(rootAbs, rootReal, relPath) {
  if (shouldSkipRelPath(relPath)) return null;
  const abs = path.resolve(rootAbs, relPath);
  const relCheck = path.relative(rootAbs, abs);
  if (!relCheck || relCheck === ".." || relCheck.startsWith(`..${path.sep}`) || path.isAbsolute(relCheck) ||
      (process.platform === "win32" && relCheck.includes(":"))) {
    return null;
  }
  // 逐级 lstat 检查已有祖先目录与叶节点，绝不跟随符号链接/联接点
  const segments = toPosix(relCheck).split("/").filter(Boolean);
  let cur = rootReal;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    try {
      const st = await lstat(cur);
      if (st.isSymbolicLink()) return null;
    } catch (err) {
      if (err?.code === "ENOENT") break;
      return null;
    }
  }
  return abs;
}

function runGitExec(cwd, args, { env = null, input = null, encoding = "utf8", timeoutMs = GIT_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const child = execFile("git", args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: GIT_MAX_BUFFER,
      windowsHide: true,
      encoding,
      ...(env ? { env: { ...process.env, ...env } } : {}),
    }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
        stdout: encoding === "buffer" ? (Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? "")) : String(stdout ?? ""),
        stderr: Buffer.isBuffer(stderr) ? stderr.toString("utf8") : String(stderr ?? (error && !stderr ? error.message : "")),
      });
    });
    if (input !== null && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
  });
}

async function safeUnlinkRetry(filePath) {
  let lastErr = null;
  for (let i = 0; i < 6; i += 1) {
    try {
      await unlink(filePath);
      return { ok: true };
    } catch (err) {
      if (err?.code === "ENOENT") return { ok: true };
      lastErr = err;
      if (process.platform === "win32" && ["EBUSY", "EPERM", "EACCES"].includes(err?.code)) {
        await sleep(25 * (i + 1));
        continue;
      }
      return { ok: false, code: err?.code ?? null, error: String(err?.message ?? err) };
    }
  }
  return { ok: false, code: lastErr?.code ?? null, error: String(lastErr?.message ?? lastErr ?? "unlink-failed") };
}

function safeTaskSlug(taskId) {
  return createHash("sha256").update(String(taskId || "default")).digest("hex").slice(0, 24);
}

async function writeFileAtomicBytes(filePath, buf) {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpFile = path.join(dir, `.${path.basename(filePath)}.mentor-tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    await writeFile(tmpFile, buf);
    await rename(tmpFile, filePath);
  } catch (err) {
    await safeUnlinkRetry(tmpFile);
    throw err;
  }
}

async function sha256FileStreaming(absPath) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(absPath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function getMemBucket(taskId) {
  const key = safeTaskSlug(taskId);
  let bucket = memorySnapshots.get(key);
  if (!bucket) {
    bucket = { snapshots: new Map(), filesByDigest: new Map(), pinnedIds: new Set(), blobs: new Map(), totalBytes: 0 };
    memorySnapshots.set(key, bucket);
    // 最多保留最近 16 个内存任务，防长驻内存泄漏
    if (memorySnapshots.size > 16) {
      const oldest = memorySnapshots.keys().next().value;
      if (oldest) memorySnapshots.delete(oldest);
    }
  }
  return bucket;
}

async function saveManifestBlob({ stateDir, taskId, hash, buf }) {
  if (!buf || buf.length > MAX_BLOB_BYTES) return false;
  if (!stateDir) {
    const bucket = getMemBucket(taskId);
    if (bucket.blobs.has(hash)) return true;
    if (bucket.totalBytes + buf.length > MAX_TASK_BACKUP_BYTES) return false;
    bucket.blobs.set(hash, Buffer.from(buf));
    bucket.totalBytes += buf.length;
    return true;
  }
  const blobDir = path.join(stateDir, "snapshots", safeTaskSlug(taskId), "blobs");
  const blobFile = path.join(blobDir, hash);
  try {
    const existing = await readFile(blobFile);
    if (sha256Buf(existing) === hash) return true;
  } catch {}
  await writeFileAtomicBytes(blobFile, buf);
  return true;
}

async function readManifestBlob({ stateDir, taskId, hash }) {
  if (!hash) return null;
  if (!stateDir) {
    const buf = getMemBucket(taskId).blobs.get(hash) ?? null;
    if (!buf) return null;
    return sha256Buf(buf) === hash ? buf : null;
  }
  const blobFile = path.join(stateDir, "snapshots", safeTaskSlug(taskId), "blobs", hash);
  try {
    const buf = await readFile(blobFile);
    // 恢复前必须核验内容哈希，防止中途崩溃或损坏的备份覆盖原文件
    return sha256Buf(buf) === hash ? buf : null;
  } catch {
    return null;
  }
}

async function saveManifestSnapshot({ stateDir, taskId, snapId, manifest, pin = false }) {
  if (!stateDir) {
    const bucket = getMemBucket(taskId);
    // 同内容快照共享 files 映射，减少纯内存模式下重复清单的内存占用
    const digest = manifest?.manifestDigest;
    let stored = manifest;
    if (digest && manifest?.files) {
      const sharedFiles = bucket.filesByDigest.get(digest);
      if (sharedFiles) {
        stored = { ...manifest, files: sharedFiles };
      } else {
        bucket.filesByDigest.set(digest, manifest.files);
      }
    }
    if (bucket.snapshots.size === 0 || pin === true) bucket.pinnedIds.add(snapId);
    bucket.snapshots.set(snapId, stored);
    // 限制单任务内存清单数量，优先保留最早基线与最新快照，并清理无引用的 digest 缓存
    while (bucket.snapshots.size > MAX_MEMORY_SNAPSHOTS_PER_TASK) {
      let victim = null;
      for (const k of bucket.snapshots.keys()) {
        if (!bucket.pinnedIds.has(k)) { victim = k; break; }
      }
      if (!victim) break;
      bucket.snapshots.delete(victim);
    }
    if (bucket.filesByDigest.size > MAX_MEMORY_SNAPSHOTS_PER_TASK * 2) {
      const liveDigests = new Set([...bucket.snapshots.values()].map((m) => m?.manifestDigest).filter(Boolean));
      for (const d of bucket.filesByDigest.keys()) {
        if (!liveDigests.has(d)) bucket.filesByDigest.delete(d);
      }
    }
    return;
  }
  const dir = path.join(stateDir, "snapshots", safeTaskSlug(taskId));
  await atomicWriteJson(path.join(dir, `${snapId}.json`), manifest);
}

async function loadManifestSnapshot({ stateDir, taskId, snapId }) {
  if (!snapId) return null;
  if (!stateDir) {
    return getMemBucket(taskId).snapshots.get(snapId) ?? null;
  }
  const file = path.join(stateDir, "snapshots", safeTaskSlug(taskId), `${snapId}.json`);
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * 1. Git 模式无侵入快照（独立临时 GIT_INDEX_FILE + --no-filters）
 * ------------------------------------------------------------------ */

/** 解析 `git status --porcelain=v1 -z -uall` 输出（NUL 分隔，支持含空格/中文/重命名路径）。 */
function parsePorcelainZ(raw) {
  const entries = [];
  if (!raw) return entries;
  const tokens = raw.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const xy = token.slice(0, 2);
    const filePath = token.slice(3);
    // 重命名/复制格式：XY newPath\0oldPath\0；仅 Rename(R) 视作删除 oldPath，Copy(C) 源文件仍在磁盘上
    const isRename = xy[0] === "R" || xy[1] === "R";
    const isCopy = xy[0] === "C" || xy[1] === "C";
    if (isRename || isCopy) {
      const oldPath = tokens[i + 1] ?? "";
      i += 1;
      if (isRename && oldPath) entries.push({ xy: "D ", path: toPosix(oldPath) });
      entries.push({ xy: "A ", path: toPosix(filePath) });
    } else {
      entries.push({ xy, path: toPosix(filePath) });
    }
  }
  return entries;
}

const filterDisableFlagsCache = new Map(); // repoRoot -> { mtimeMs, size, flags, at }

/**
 * 读取仓库/环境里所有已配置的 filter.<name>.(clean|smudge|process) 键名，
 * 并同时禁用 core.fsmonitor 与 core.hooksPath，彻底阻断 git status / diff-tree / cat-file 触发任意外部命令 RCE。
 * v2.1 P0-1 加固：使用纳秒级 lstat(bigint) + 遇 [include]/[includeIf] 或 GIT_CONFIG_PARAMETERS/COUNT 自动跳过缓存。
 */
export async function collectFilterDisableFlags(repoRoot) {
  const key = normalizeRootKey(repoRoot);
  const envDynamic = Boolean(process.env.GIT_CONFIG_PARAMETERS || process.env.GIT_CONFIG_COUNT);
  let cfgSig = null;
  let hasInclude = false;
  if (!envDynamic) {
    try {
      const cfgPath = path.join(repoRoot, ".git", "config");
      const st = await lstat(cfgPath, { bigint: true });
      if (st.isFile()) {
        cfgSig = `${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.ino}`;
        const raw = await readFile(cfgPath, "utf8");
        hasInclude = /^\s*\[include(?:If)?\b/imu.test(raw);
      }
    } catch {}
  }
  const cached = !envDynamic && !hasInclude && key ? filterDisableFlagsCache.get(key) : null;
  if (cached && cfgSig && cached.cfgSig === cfgSig && Date.now() - cached.at < 60_000) {
    return [...cached.flags];
  }

  const nullHooksPath = process.platform === "win32" ? "NUL" : "/dev/null";
  const flags = ["-c", "core.fsmonitor=false", "-c", `core.hooksPath=${nullHooksPath}`];
  const res = await runGitExec(repoRoot, ["config", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$"]);
  if (res.ok && res.stdout.trim()) {
    const seen = new Set();
    for (const raw of res.stdout.split(/\r?\n/u)) {
      const k = raw.trim();
      if (!k || seen.has(k)) continue;
      seen.add(k);
      flags.push("-c", `${k}=`);
    }
  }
  if (!envDynamic && !hasInclude && key && cfgSig) {
    filterDisableFlagsCache.set(key, { cfgSig, flags, at: Date.now() });
    if (filterDisableFlagsCache.size > 16) {
      const oldest = filterDisableFlagsCache.keys().next().value;
      if (oldest) filterDisableFlagsCache.delete(oldest);
    }
  }
  return [...flags];
}

async function captureGitSnapshot({ workspaceRoot, gitProbe }) {
  const repoRoot = gitProbe.repoRoot;
  let wsReal = path.resolve(workspaceRoot);
  try { wsReal = await realpath(workspaceRoot); } catch {}
  const tmpIdx = path.join(tmpdir(), `dsh-mentor-idx-${process.pid}-${randomBytes(6).toString("hex")}`);
  const env = {
    GIT_INDEX_FILE: tmpIdx,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
  };
  try {
    const noFilterFlags = await collectFilterDisableFlags(repoRoot);
    // 1) 从 HEAD 只读填充临时索引（完全不触碰 .git/index）
    const readTree = await runGitExec(repoRoot, [...noFilterFlags, "read-tree", gitProbe.baseHead], { env });
    if (!readTree.ok) {
      return { ok: false, reason: "git-read-tree-failed", detail: readTree.stderr.trim() };
    }

    // 2) 仅枚举当前工作树相对于 HEAD 的变更与未跟踪文件（O(dirty files)，大仓也极快；已禁用全部外部过滤器与 fsmonitor）
    const relSubdir = toPosix(path.relative(repoRoot, wsReal));
    const safeSubdir = relSubdir && !relSubdir.startsWith("..") && !path.isAbsolute(relSubdir) ? relSubdir : "";
    const scopeArgs = safeSubdir ? ["--", safeSubdir] : [];
    const statusRes = await runGitExec(
      repoRoot,
      [...noFilterFlags, "-c", "core.quotepath=false", "status", "--porcelain=v1", "-z", "-uall", "--ignore-submodules=dirty", ...scopeArgs],
      { env },
    );
    if (!statusRes.ok) {
      return { ok: false, reason: "git-status-failed", detail: statusRes.stderr.trim() };
    }

    const dirty = parsePorcelainZ(statusRes.stdout);
    const indexRecords = [];
    const batchCandidates = [];
    const perFileFallback = [];
    let skippedSensitive = 0;
    let skippedToolCache = 0;
    let unreadableCount = 0;
    const unreadablePaths = [];
    let truncated = false;

    for (const item of dirty) {
      if (indexRecords.length + batchCandidates.length + perFileFallback.length >= MAX_SCAN_FILES) {
        truncated = true;
        break;
      }
      const gitRel = item.path;
      const wsRel = stripRelSubdir(gitRel, safeSubdir);
      if (isSensitivePath(gitRel) || isSensitivePath(wsRel)) {
        skippedSensitive += 1;
        continue;
      }
      if (isBenignExternalCachePath(gitRel) || isBenignExternalCachePath(wsRel)) {
        skippedToolCache += 1;
        continue;
      }
      if (shouldSkipRelPath(gitRel)) continue;

      const absPath = path.resolve(repoRoot, gitRel);
      let st = null;
      let lstatErr = null;
      try {
        st = await lstat(absPath);
      } catch (err) {
        lstatErr = err;
        st = null;
      }

      if (!st) {
        // 严格区分“确实不存在（ENOENT）”与“权限/IO 读取失败”，禁止把暂时不可读文件误当成已删除
        if (lstatErr && lstatErr.code !== "ENOENT" && !item.xy.includes("D")) {
          unreadableCount += 1;
          if (unreadablePaths.length < 20) unreadablePaths.push(wsRel || gitRel);
          continue;
        }
        indexRecords.push(`0 0000000000000000000000000000000000000000\t${gitRel}`);
        continue;
      }
      if (item.xy.includes("D")) {
        indexRecords.push(`0 0000000000000000000000000000000000000000\t${gitRel}`);
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile()) continue;

      const mode = (st.mode & 0o111) && process.platform !== "win32" ? "100755" : "100644";
      // v2.1 M1：把 N 个串行 `git hash-object` 子进程合并为 1 次 `--stdin-paths` 批处理（Windows 提速 ~5-10×），
      // 依然强制 `--no-filters` 彻底阻断 .gitattributes clean filter RCE；含换行/引号路径走单文件兜底。
      if (!/[\r\n"]/u.test(gitRel)) {
        batchCandidates.push({ gitRel, wsRel, absPath, mode });
      } else {
        perFileFallback.push({ gitRel, wsRel, absPath, mode });
      }
    }

    if (batchCandidates.length > 0) {
      const stdinPayload = `${batchCandidates.map((c) => c.gitRel).join("\n")}\n`;
      const batchRes = await runGitExec(repoRoot, ["hash-object", "-w", "--no-filters", "--stdin-paths"], {
        env,
        input: stdinPayload,
      });
      const oids = batchRes.ok
        ? batchRes.stdout.split(/\r?\n/u).map((s) => s.trim()).filter(Boolean)
        : [];
      if (batchRes.ok && oids.length === batchCandidates.length) {
        for (let i = 0; i < batchCandidates.length; i += 1) {
          indexRecords.push(`${batchCandidates[i].mode} ${oids[i]}\t${batchCandidates[i].gitRel}`);
        }
      } else {
        perFileFallback.push(...batchCandidates);
      }
    }

    for (const c of perFileFallback) {
      const hashRes = await runGitExec(repoRoot, ["hash-object", "-w", "--no-filters", "--", c.absPath], { env });
      if (!hashRes.ok || !hashRes.stdout.trim()) {
        unreadableCount += 1;
        if (unreadablePaths.length < 20) unreadablePaths.push(c.wsRel || c.gitRel);
        continue;
      }
      indexRecords.push(`${c.mode} ${hashRes.stdout.trim()}\t${c.gitRel}`);
    }

    if (indexRecords.length > 0) {
      // 使用 -z NUL 分隔，免疫文件名含换行或引号的索引注入
      const upd = await runGitExec(repoRoot, [...noFilterFlags, "update-index", "-z", "--index-info"], {
        env,
        input: `${indexRecords.join("\0")}\0`,
      });
      if (!upd.ok) {
        return { ok: false, reason: "git-update-index-failed", detail: upd.stderr.trim() };
      }
    }

    const treeRes = await runGitExec(repoRoot, [...noFilterFlags, "write-tree"], { env });
    if (!treeRes.ok || !treeRes.stdout.trim()) {
      return { ok: false, reason: "git-write-tree-failed", detail: treeRes.stderr.trim() };
    }

    return {
      ok: true,
      mode: "git",
      id: treeRes.stdout.trim(),
      treeSha: treeRes.stdout.trim(),
      workspaceRoot: wsReal,
      repoRoot,
      relSubdir: safeSubdir,
      baseHead: gitProbe.baseHead,
      dirtyCount: dirty.length,
      skippedSensitive,
      skippedToolCache,
      unreadableCount,
      ...(unreadablePaths.length ? { unreadablePaths } : {}),
      truncated,
      incomplete: Boolean(truncated || unreadableCount > 0),
      at: Date.now(),
    };
  } finally {
    await safeUnlinkRetry(tmpIdx);
    await safeUnlinkRetry(`${tmpIdx}.lock`);
  }
}

/* ------------------------------------------------------------------ *
 * 2. 非 Git 目录模式安全快照（lstat 防环路 + SHA-256 清单 + 轻量备份）
 * ------------------------------------------------------------------ */

/**
 * 读取工作区根目录可选 `.mentorignore`（文件规则）与策略 `ignorePaths`（策略规则）。
 * v2.5.1 P2-9：两类规则分开保存与比较，避免把旧文件规则当作策略规则重新注入而不发现删除/替换/顺序变化。
 * 仍只读普通非符号链接文件，<=64 KiB。
 */
async function loadWorkspaceIgnoreSources(rootReal, extraIgnorePaths = []) {
  const normalizePat = (raw) => {
    if (typeof raw !== "string") return null;
    let p = raw.trim();
    if (!p || p.startsWith("#")) return null;
    p = toPosix(p).replace(/^\.\//u, "").replace(/^\/+/u, "").replace(/\/+$/u, "");
    if (!p || p === "." || p.split("/").includes("..")) return null;
    return p;
  };
  const filePatterns = [];
  try {
    const ignoreFile = path.join(rootReal, ".mentorignore");
    const st = await lstat(ignoreFile);
    if (!st.isSymbolicLink() && st.isFile() && st.size <= MAX_MENTORIGNORE_BYTES) {
      const text = await readFile(ignoreFile, "utf8");
      for (const line of text.split(/\r?\n/u)) {
        const p = normalizePat(line);
        if (p) filePatterns.push(p);
      }
    }
  } catch {}
  const policyPatterns = [];
  for (const extra of Array.isArray(extraIgnorePaths) ? extraIgnorePaths : []) {
    const p = normalizePat(extra);
    if (p) policyPatterns.push(p);
  }
  const fileRules = [...new Set(filePatterns)];
  const policyRules = [...new Set(policyPatterns)];
  const patterns = [...new Set([...fileRules, ...policyRules])].slice(0, 128);
  return { patterns, filePatterns: fileRules, policyPatterns: policyRules };
}

function matchesIgnorePattern(rel, patterns) {
  if (!patterns.length || !rel) return false;
  const norm = toPosix(rel).replace(/^\.\//u, "");
  const normKey = pathKey(norm);
  for (const pat of patterns) {
    if (pat.includes("*") || pat.includes("?")) {
      if (globMatchesPath(pat, norm)) return true;
    } else {
      const pk = pathKey(pat);
      if (normKey === pk || normKey.startsWith(`${pk}/`)) return true;
    }
  }
  return false;
}

/** 从 writePaths / evidenceRefs 抽取可供优先扫描的静态路径/目录前缀（去掉 glob 尾部）。 */
function extractFocusPrefixes(rootReal, workspaceRoot, focusPaths = []) {
  const out = [];
  const seen = new Set();
  const roots = [rootReal, workspaceRoot].filter(Boolean);
  for (const raw of Array.isArray(focusPaths) ? focusPaths : []) {
    const str = typeof raw === "string" ? raw : raw?.file ?? raw?.path ?? "";
    if (!str || typeof str !== "string") continue;
    let rel = normalizeToWorkspaceRel(roots, str).replace(/^\.\//u, "").replace(/^\/+/u, "");
    if (!rel || rel === ".") continue;
    const wildcardIdx = rel.search(/[*?[\]]/u);
    if (wildcardIdx >= 0) {
      const prefix = rel.slice(0, wildcardIdx).replace(/\/+$/u, "");
      const slashIdx = prefix.lastIndexOf("/");
      rel = wildcardIdx > 0 && rel[wildcardIdx - 1] === "/"
        ? prefix
        : (slashIdx >= 0 ? prefix.slice(0, slashIdx) : "");
    }
    rel = rel.replace(/\/+$/u, "");
    if (!rel || rel.split("/").includes("..")) continue;
    const key = pathKey(rel);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(rel);
  }
  return out;
}

async function scanWorkspaceManifest({
  workspaceRoot,
  stateDir,
  taskId,
  saveBlobs = true,
  pin = false,
  focusPaths = [],
  ignorePaths = [],
  maxScanFiles = MAX_SCAN_FILES,
  maxFilesPerDir = MAX_FILES_PER_DIR,
  maxFilesPerSubtree = MAX_FILES_PER_SUBTREE,
  maxFilesPerTopDir = MAX_FILES_PER_TOP_DIR,
}) {
  const rootReal = await realpath(workspaceRoot);
  let stateReal = null;
  if (stateDir) {
    try { stateReal = await realpath(stateDir); } catch { stateReal = path.resolve(stateDir); }
  }
  const stateKey = stateReal ? (process.platform === "win32" ? stateReal.toLowerCase() : stateReal) : null;
  const rootKey = process.platform === "win32" ? rootReal.toLowerCase() : rootReal;
  const effectiveMaxFiles = Number.isInteger(maxScanFiles) && maxScanFiles > 0 ? maxScanFiles : MAX_SCAN_FILES;
  const effectiveMaxPerDir = Number.isInteger(maxFilesPerDir) && maxFilesPerDir > 0 ? maxFilesPerDir : MAX_FILES_PER_DIR;
  const effectiveMaxPerSubtree = Number.isInteger(maxFilesPerSubtree) && maxFilesPerSubtree > 0 ? maxFilesPerSubtree : MAX_FILES_PER_SUBTREE;
  const effectiveMaxPerTopDir = Number.isInteger(maxFilesPerTopDir) && maxFilesPerTopDir > 0 ? maxFilesPerTopDir : MAX_FILES_PER_TOP_DIR;
  const {
    patterns: ignorePatterns,
    filePatterns: ignoreFilePatterns,
    policyPatterns: ignorePolicyPatterns,
  } = await loadWorkspaceIgnoreSources(rootReal, ignorePaths);

  const visitedDirs = new Set();
  const seenFileKeys = new Set();
  const files = {};
  let fileCount = 0;
  let skippedSensitive = 0;
  let skippedToolCache = 0;
  let skippedIgnored = 0;
  let unreadableCount = 0;
  const unreadablePaths = [];
  const cappedDirsSet = new Set();
  const subtreeFileCounts = new Map();
  const topDirFileCounts = new Map();
  const cappedSubtreeKeys = new Set();
  const cappedTopDirKeys = new Set();
  let unhashedLargeFiles = 0;
  let truncated = false;

  const getSubtreeInfo = (rel) => {
    const segs = toPosix(rel).split("/").filter(Boolean);
    return {
      topDir: segs.length >= 1 ? segs[0] : null,
      depth2Dir: segs.length >= 2 ? `${segs[0]}/${segs[1]}` : null,
    };
  };

  const recordCappedDir = (dirRel) => {
    const clean = dirRel || ".";
    const { depth2Dir, topDir } = getSubtreeInfo(clean);
    // 若父级子树（如 out/02-pak）已被封顶，合并子目录（如 out/02-pak/locales__*）到父目录，方便用户直接写入 .mentorignore
    if (depth2Dir && cappedSubtreeKeys.has(pathKey(depth2Dir))) {
      cappedDirsSet.add(depth2Dir);
      return;
    }
    if (topDir && cappedTopDirKeys.has(pathKey(topDir))) {
      cappedDirsSet.add(topDir);
      return;
    }
    cappedDirsSet.add(clean);
  };

  const isDirUnderCappedSubtree = (relPrefix) => {
    if (!relPrefix) return false;
    const { topDir, depth2Dir } = getSubtreeInfo(relPrefix);
    if (depth2Dir && cappedSubtreeKeys.has(pathKey(depth2Dir))) return true;
    if (topDir && cappedTopDirKeys.has(pathKey(topDir))) return true;
    return false;
  };

  const checkAndIncrementSubtreeQuota = (fileRel, enforceSubtreeCap) => {
    if (!enforceSubtreeCap) return true;
    const parentRel = fileRel.includes("/") ? fileRel.slice(0, fileRel.lastIndexOf("/")) : "";
    if (!parentRel) return true;
    const { topDir, depth2Dir } = getSubtreeInfo(parentRel);
    if (depth2Dir) {
      const k2 = pathKey(depth2Dir);
      if (cappedSubtreeKeys.has(k2)) {
        truncated = true;
        return false;
      }
      const next2 = (subtreeFileCounts.get(k2) ?? 0) + 1;
      if (next2 > effectiveMaxPerSubtree) {
        cappedSubtreeKeys.add(k2);
        // 清理已记录在该子树下的碎叶子路径，统一归并到 depth2Dir（例如 out/02-pak）
        const prefixLow = `${k2}/`;
        for (const existing of [...cappedDirsSet]) {
          if (pathKey(existing).startsWith(prefixLow)) cappedDirsSet.delete(existing);
        }
        cappedDirsSet.add(depth2Dir);
        truncated = true;
        return false;
      }
      subtreeFileCounts.set(k2, next2);
    }
    if (topDir) {
      const k1 = pathKey(topDir);
      if (cappedTopDirKeys.has(k1)) {
        truncated = true;
        return false;
      }
      const next1 = (topDirFileCounts.get(k1) ?? 0) + 1;
      if (next1 > effectiveMaxPerTopDir) {
        cappedTopDirKeys.add(k1);
        const prefixLow = `${k1}/`;
        for (const existing of [...cappedDirsSet]) {
          if (pathKey(existing).startsWith(prefixLow)) cappedDirsSet.delete(existing);
        }
        cappedDirsSet.add(topDir);
        truncated = true;
        return false;
      }
      topDirFileCounts.set(k1, next1);
    }
    return true;
  };

  async function recordRegularFile(abs, rel, st, { enforceSubtreeCap = true } = {}) {
    const fKey = pathKey(rel);
    if (seenFileKeys.has(fKey)) return true;
    if (isSensitivePath(rel)) {
      skippedSensitive += 1;
      return true;
    }
    if (isBenignExternalCachePath(rel)) {
      skippedToolCache += 1;
      return true;
    }
    if (fileCount >= effectiveMaxFiles) {
      truncated = true;
      return false;
    }
    if (!checkAndIncrementSubtreeQuota(rel, enforceSubtreeCap)) {
      return false;
    }
    seenFileKeys.add(fKey);
    fileCount += 1;
    if (st.size <= MAX_BLOB_BYTES) {
      try {
        const buf = await readFile(abs);
        const hash = sha256Buf(buf);
        const backedUp = saveBlobs ? await saveManifestBlob({ stateDir, taskId, hash, buf }) : false;
        files[rel] = { sha256: hash, size: st.size, mtimeMs: Math.trunc(st.mtimeMs), backedUp, contentHashed: true };
      } catch {
        unreadableCount += 1;
        if (unreadablePaths.length < 20) unreadablePaths.push(rel);
      }
    } else if (st.size <= MAX_HASH_LARGE_FILE_BYTES) {
      // 大文件（512 KiB ~ 64 MiB）流式计算真实 SHA-256（O(1) 内存），防止同大小同时间戳内容替换逃逸零增量审计
      try {
        const hash = await sha256FileStreaming(abs);
        files[rel] = { sha256: hash, size: st.size, mtimeMs: Math.trunc(st.mtimeMs), backedUp: false, contentHashed: true };
      } catch {
        unreadableCount += 1;
        if (unreadablePaths.length < 20) unreadablePaths.push(rel);
      }
    } else {
      // 超大文件（>64 MiB）不读全量内容，显式标记 contentHashed:false 供零增量认证识别
      unhashedLargeFiles += 1;
      files[rel] = { sha256: `large:${st.size}:${Math.trunc(st.mtimeMs)}`, size: st.size, mtimeMs: Math.trunc(st.mtimeMs), backedUp: false, contentHashed: false };
    }
    return true;
  }

  /**
   * 广度优先（BFS）+ `opendir` 流式目录扫描 + 单目录/子树双级配额：
   * 彻底杜绝单个含数百子目录与数十万产物的子树（如 out/02-pak/locales__*）吃光全局扫描配额，
   * 确保同级目录（如 tools/、out/03-pe、out/07-report）与重点写域全部可见，同时在 cappedDirs 中归并上报真正需要忽略的父目录。
   */
  async function scanBfsFrom(startDirs, { respectIgnore = true, enforceSubtreeCap = true } = {}) {
    const queue = [];
    for (const item of startDirs) {
      let dirReal;
      try {
        dirReal = await realpath(item.abs);
      } catch (err) {
        if (err?.code !== "ENOENT") {
          unreadableCount += 1;
          if (unreadablePaths.length < 20) unreadablePaths.push(item.rel || ".");
        }
        continue;
      }
      const dKey = process.platform === "win32" ? dirReal.toLowerCase() : dirReal;
      if (stateKey && dKey === stateKey && stateKey !== rootKey) continue;
      if (visitedDirs.has(dKey)) continue;
      visitedDirs.add(dKey);
      queue.push({ abs: item.abs, rel: item.rel });
    }

    let head = 0;
    while (head < queue.length) {
      if (fileCount >= effectiveMaxFiles) {
        truncated = true;
        break;
      }
      const { abs: currentDir, rel: relPrefix } = queue[head];
      head += 1;
      if (enforceSubtreeCap && isDirUnderCappedSubtree(relPrefix)) {
        truncated = true;
        continue;
      }
      let dirHandle;
      try {
        dirHandle = await opendir(currentDir);
      } catch {
        unreadableCount += 1;
        if (unreadablePaths.length < 20) unreadablePaths.push(relPrefix || ".");
        continue;
      }
      let dirEntryCount = 0;
      let dirCapped = false;
      try {
        for await (const entry of dirHandle) {
          if (fileCount >= effectiveMaxFiles) {
            truncated = true;
            break;
          }
          if (enforceSubtreeCap && isDirUnderCappedSubtree(relPrefix)) {
            truncated = true;
            break;
          }
          const name = entry.name;
          if (isIgnoredSegment(name)) continue;
          if (stateKey && rootKey === stateKey && !relPrefix && ["snapshots", "sessions", "history", "quarantine"].includes(name)) continue;
          const rel = relPrefix ? `${relPrefix}/${name}` : name;
          if (respectIgnore && matchesIgnorePattern(rel, ignorePatterns)) {
            skippedIgnored += 1;
            continue;
          }
          if (isSensitivePath(rel)) {
            skippedSensitive += 1;
            continue;
          }
          if (entry.isFile() && isBenignExternalCachePath(rel)) {
            skippedToolCache += 1;
            continue;
          }
          if (dirEntryCount >= effectiveMaxPerDir) {
            dirCapped = true;
            truncated = true;
            break;
          }
          dirEntryCount += 1;

          const abs = path.join(currentDir, name);
          let st;
          try {
            st = await lstat(abs);
          } catch (err) {
            if (err?.code !== "ENOENT") {
              unreadableCount += 1;
              if (unreadablePaths.length < 20) unreadablePaths.push(rel);
            }
            continue;
          }
          // 严禁跟随符号链接/Windows Junction，防目录环路与越界读盘
          if (st.isSymbolicLink()) continue;
          if (st.isDirectory()) {
            if (enforceSubtreeCap && isDirUnderCappedSubtree(rel)) {
              truncated = true;
              continue;
            }
            let dirReal;
            try {
              dirReal = await realpath(abs);
            } catch (err) {
              if (err?.code !== "ENOENT") {
                unreadableCount += 1;
                if (unreadablePaths.length < 20) unreadablePaths.push(rel);
              }
              continue;
            }
            const key = process.platform === "win32" ? dirReal.toLowerCase() : dirReal;
            if (stateKey && key === stateKey && stateKey !== rootKey) continue;
            if (visitedDirs.has(key)) continue;
            visitedDirs.add(key);
            queue.push({ abs, rel });
          } else if (st.isFile()) {
            const ok = await recordRegularFile(abs, rel, st, { enforceSubtreeCap });
            if (!ok) {
              if (fileCount >= effectiveMaxFiles) break;
              if (enforceSubtreeCap && isDirUnderCappedSubtree(relPrefix)) break;
            }
          }
        }
      } catch {
        unreadableCount += 1;
        if (unreadablePaths.length < 20) unreadablePaths.push(relPrefix || ".");
      } finally {
        try { await dirHandle.close(); } catch {}
      }
      if (dirCapped) {
        recordCappedDir(relPrefix || ".");
      }
    }
  }

  // 1) 优先扫描阶段声明的 focusPaths（writePaths + evidenceRefs），确保目标交付目录/文件永不被无关超大目录挤出窗口
  const focusPrefixes = extractFocusPrefixes(rootReal, workspaceRoot, focusPaths);
  const focusDirs = [];
  for (const rel of focusPrefixes) {
    const segs = rel.split("/").filter(Boolean);
    if (segs.some(isIgnoredSegment) || isSensitivePath(rel)) continue;
    // v2.5.1 P2-8：重点文件与普通遍历走同一忽略规则，避免重点路径绕过 ignore 导致回滚时步调不一致
    if (matchesIgnorePattern(rel, ignorePatterns)) {
      skippedIgnored += 1;
      continue;
    }
    let cur = rootReal;
    let safe = true;
    let leafStat = null;
    for (let i = 0; i < segs.length; i += 1) {
      cur = path.join(cur, segs[i]);
      try {
        const st = await lstat(cur);
        if (st.isSymbolicLink()) { safe = false; break; }
        if (i === segs.length - 1) leafStat = st;
        else if (!st.isDirectory()) { safe = false; break; }
      } catch {
        safe = false;
        break;
      }
    }
    if (!safe || !leafStat) continue;
    if (leafStat.isFile()) {
      await recordRegularFile(cur, rel, leafStat, { enforceSubtreeCap: false });
    } else if (leafStat.isDirectory()) {
      focusDirs.push({ abs: cur, rel });
    }
  }
  if (focusDirs.length > 0) {
    await scanBfsFrom(focusDirs, { respectIgnore: true, enforceSubtreeCap: true });
  }

  // 2) 再按 BFS 扫描整个工作区（已访问目录与文件自动跳过，不重复 I/O）
  await scanBfsFrom([{ abs: rootReal, rel: "" }], { respectIgnore: true, enforceSubtreeCap: true });

  const cappedDirs = [...cappedDirsSet].slice(0, 20);

  const snapId = `m_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
  const manifestDigest = createHash("sha256")
    .update(Object.keys(files).sort().map((k) => `${k}:${files[k].sha256}`).join("\n"), "utf8")
    .digest("hex");
  const incomplete = Boolean(truncated || unreadableCount > 0);
  const manifest = {
    id: snapId,
    workspaceRoot: rootReal,
    manifestDigest,
    at: Date.now(),
    files,
    fileCount,
    skippedSensitive,
    skippedToolCache,
    ...(skippedIgnored > 0 ? { skippedIgnored } : {}),
    unreadableCount,
    ...(unreadablePaths.length ? { unreadablePaths } : {}),
    ...(cappedDirs.length ? { cappedDirs } : {}),
    unhashedLargeFiles,
    hasUnhashedFiles: unhashedLargeFiles > 0,
    truncated,
    incomplete,
    ignorePatterns,
    ignoreFilePatterns,
    ignorePolicyPatterns,
    focusPaths: focusPrefixes,
  };
  await saveManifestSnapshot({ stateDir, taskId, snapId, manifest, pin });
  return {
    ok: true,
    mode: "manifest",
    ignorePatterns,
    ignoreFilePatterns,
    ignorePolicyPatterns,
    focusPaths: focusPrefixes,
    id: snapId,
    manifestDigest,
    workspaceRoot: rootReal,
    fileCount,
    skippedSensitive,
    skippedToolCache,
    ...(skippedIgnored > 0 ? { skippedIgnored } : {}),
    unreadableCount,
    ...(unreadablePaths.length ? { unreadablePaths } : {}),
    ...(cappedDirs.length ? { cappedDirs } : {}),
    unhashedLargeFiles,
    hasUnhashedFiles: unhashedLargeFiles > 0,
    truncated,
    incomplete,
    at: manifest.at,
  };
}

/** 仅用只读 rev-parse 探测 Git 仓库与 HEAD（绝不跑 git status，避免在禁用 filter 前触发 .gitattributes clean filter）。 */
async function probeGitRepoFast(workspaceRoot) {
  const top = await runGitExec(workspaceRoot, ["rev-parse", "--show-toplevel"]);
  if (!top.ok || !top.stdout.trim()) return { available: false, reason: "not-a-git-repo" };
  let repoRoot = path.resolve(top.stdout.trim());
  try { repoRoot = await realpath(repoRoot); } catch {}
  const head = await runGitExec(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  if (!head.ok || !head.stdout.trim()) return { available: false, reason: "git-head-missing" };
  return { available: true, repoRoot, baseHead: head.stdout.trim() };
}

/** 捕获当前工作区快照（自动选择 Git 无侵入 plumbing 或非 Git 安全清单）。 */
export async function captureWorkspaceSnapshot({
  workspaceRoot,
  stateDir = "",
  taskId = "default",
  pin = false,
  focusPaths = [],
  ignorePaths = [],
  maxScanFiles = MAX_SCAN_FILES,
  maxFilesPerDir = MAX_FILES_PER_DIR,
  maxFilesPerSubtree = MAX_FILES_PER_SUBTREE,
  maxFilesPerTopDir = MAX_FILES_PER_TOP_DIR,
} = {}) {
  if (!workspaceRoot || typeof workspaceRoot !== "string") {
    return { ok: false, reason: "workspace-root-missing" };
  }
  try {
    const gitProbe = await probeGitRepoFast(workspaceRoot);
    if (gitProbe.available) {
      const gitSnap = await captureGitSnapshot({ workspaceRoot, gitProbe });
      if (gitSnap.ok) return gitSnap;
    }
    return await scanWorkspaceManifest({
      workspaceRoot,
      stateDir,
      taskId,
      saveBlobs: true,
      pin,
      focusPaths,
      ignorePaths,
      maxScanFiles,
      maxFilesPerDir,
      maxFilesPerSubtree,
      maxFilesPerTopDir,
    });
  } catch (err) {
    return { ok: false, reason: "snapshot-failed", detail: String(err?.message ?? err) };
  }
}

/* ------------------------------------------------------------------ *
 * 3. 纯 JS 轻量统一 Diff（用于非 Git 模式，零外部依赖）
 * ------------------------------------------------------------------ */

function isProbablyBinary(buf) {
  if (!buf || !buf.length) return false;
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/** 轻量 LCS 逐行统一 Diff（超长文件自动退化为全段替换，保证毫秒级完成）。 */
export function buildSimpleUnifiedDiff(relPath, oldText, newText) {
  const a = oldText === null ? [] : String(oldText).split(/\r?\n/u);
  const b = newText === null ? [] : String(newText).split(/\r?\n/u);
  const oldLabel = oldText === null ? "/dev/null" : `a/${relPath}`;
  const newLabel = newText === null ? "/dev/null" : `b/${relPath}`;
  const header = `diff --git a/${relPath} b/${relPath}\n--- ${oldLabel}\n+++ ${newLabel}\n`;

  if (oldText === null) {
    const body = b.map((l) => `+${l}`).join("\n");
    return {
      addedLines: b.length,
      removedLines: 0,
      text: `${header}@@ -0,0 +1,${b.length} @@\n${body}\n`,
    };
  }
  if (newText === null) {
    const body = a.map((l) => `-${l}`).join("\n");
    return {
      addedLines: 0,
      removedLines: a.length,
      text: `${header}@@ -1,${a.length} +0,0 @@\n${body}\n`,
    };
  }

  // 裁剪公共前后缀，大幅缩小矩阵规模
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  if (!midA.length && !midB.length) {
    return { addedLines: 0, removedLines: 0, text: "" };
  }

  const ops = [];
  if (midA.length * midB.length <= 160_000) {
    const m = midA.length;
    const n = midB.length;
    const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        dp[i][j] = midA[i] === midB[j]
          ? dp[i + 1][j + 1] + 1
          : (dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        ops.push({ type: " ", line: midA[i] });
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: "-", line: midA[i] });
        i += 1;
      } else {
        ops.push({ type: "+", line: midB[j] });
        j += 1;
      }
    }
    while (i < m) { ops.push({ type: "-", line: midA[i] }); i += 1; }
    while (j < n) { ops.push({ type: "+", line: midB[j] }); j += 1; }
  } else {
    for (const line of midA) ops.push({ type: "-", line });
    for (const line of midB) ops.push({ type: "+", line });
  }

  let addedLines = 0;
  let removedLines = 0;
  for (const op of ops) {
    if (op.type === "+") addedLines += 1;
    else if (op.type === "-") removedLines += 1;
  }

  const ctxBefore = a.slice(Math.max(0, prefix - 3), prefix).map((l) => ` ${l}`);
  const ctxAfter = a.slice(a.length - suffix, Math.min(a.length, a.length - suffix + 3)).map((l) => ` ${l}`);
  const hunkStartA = Math.max(1, prefix - ctxBefore.length + 1);
  const hunkLenA = ctxBefore.length + midA.length + ctxAfter.length;
  const hunkStartB = hunkStartA;
  const hunkLenB = ctxBefore.length + midB.length + ctxAfter.length;
  const hunkBody = [...ctxBefore, ...ops.map((o) => `${o.type}${o.line}`), ...ctxAfter].join("\n");

  return {
    addedLines,
    removedLines,
    text: `${header}@@ -${hunkStartA},${hunkLenA} +${hunkStartB},${hunkLenB} @@\n${hunkBody}\n`,
  };
}

/* ------------------------------------------------------------------ *
 * 4. 宿主真实 Diff 审计（Git & 非 Git 统一输出结构）
 * ------------------------------------------------------------------ */

async function diffGitSnapshots({ baseline, current }) {
  // v2.2 M2：同 treeSha 零增量毫秒级短路，省去 2 次 git diff-tree 子进程
  if (baseline?.treeSha && current?.treeSha && baseline.treeSha === current.treeSha) {
    return { ok: true, mode: "git", changedFiles: [], unifiedDiff: "" };
  }
  const repoRoot = current.repoRoot || baseline.repoRoot;
  const relSubdir = current.relSubdir || baseline.relSubdir || "";
  const pathArgs = relSubdir ? ["--", relSubdir] : [];
  const noFilterFlags = await collectFilterDisableFlags(repoRoot);

  const [statusRes, numstatRes] = await Promise.all([
    runGitExec(repoRoot, [
      ...noFilterFlags,
      "-c", "core.quotepath=false",
      "diff-tree", "-r", "--no-renames", "--name-status", "-z",
      baseline.treeSha, current.treeSha, ...pathArgs,
    ]),
    runGitExec(repoRoot, [
      ...noFilterFlags,
      "-c", "core.quotepath=false",
      "diff-tree", "-r", "--no-renames", "--numstat", "-z",
      baseline.treeSha, current.treeSha, ...pathArgs,
    ]),
  ]);
  if (!statusRes.ok) {
    return { ok: false, reason: "git-diff-tree-failed", detail: statusRes.stderr.trim() };
  }

  const countsByPath = new Map();
  if (numstatRes.ok && numstatRes.stdout) {
    for (const rec of numstatRes.stdout.split("\0")) {
      if (!rec) continue;
      const parts = rec.split("\t");
      if (parts.length < 3) continue;
      const added = parts[0] === "-" ? 0 : Number.parseInt(parts[0], 10) || 0;
      const removed = parts[1] === "-" ? 0 : Number.parseInt(parts[1], 10) || 0;
      const p = toPosix(parts.slice(2).join("\t"));
      countsByPath.set(p, { addedLines: added, removedLines: removed });
    }
  }

  const tokens = statusRes.stdout.split("\0").filter(Boolean);
  const changedFiles = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const code = tokens[i];
    const gitRel = toPosix(tokens[i + 1]);
    if (shouldSkipRelPath(gitRel)) continue;
    const wsRel = stripRelSubdir(gitRel, relSubdir);
    const status = code.startsWith("A") ? "added" : code.startsWith("D") ? "deleted" : "modified";
    const c = countsByPath.get(gitRel) ?? { addedLines: 0, removedLines: 0 };
    changedFiles.push({ path: wsRel, gitPath: gitRel, status, addedLines: c.addedLines, removedLines: c.removedLines });
  }

  let unifiedDiff = "";
  if (changedFiles.length > 0) {
    const safeGitPaths = changedFiles.slice(0, MAX_DIFF_FILES_REPORTED).map((f) => f.gitPath);
    const patchRes = await runGitExec(repoRoot, [
      ...noFilterFlags,
      "-c", "core.quotepath=false",
      "diff-tree", "-p", "-U3", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames",
      ...(relSubdir ? [`--relative=${relSubdir}`] : []),
      baseline.treeSha, current.treeSha, "--", ...safeGitPaths,
    ]);
    if (patchRes.ok) {
      unifiedDiff = patchRes.stdout.length > MAX_UNIFIED_DIFF_CHARS
        ? `${patchRes.stdout.slice(0, MAX_UNIFIED_DIFF_CHARS)}\n…(diff truncated)`
        : patchRes.stdout;
    }
  }

  return {
    ok: true,
    mode: "git",
    changedFiles: changedFiles.map(({ path: p, status, addedLines, removedLines }) => ({
      path: p,
      status,
      addedLines,
      removedLines,
    })),
    unifiedDiff,
  };
}

async function diffManifestSnapshots({ stateDir, taskId, baseline, current }) {
  const baseM = await loadManifestSnapshot({ stateDir, taskId, snapId: baseline.id });
  const currM = await loadManifestSnapshot({ stateDir, taskId, snapId: current.id });
  if (!baseM || !currM) {
    return { ok: false, reason: "manifest-snapshot-missing" };
  }

  const allPaths = new Set([...Object.keys(baseM.files ?? {}), ...Object.keys(currM.files ?? {})]);
  const changedFiles = [];
  const diffChunks = [];
  let diffChars = 0;

  for (const rel of [...allPaths].sort()) {
    if (shouldSkipRelPath(rel)) continue;
    const before = baseM.files?.[rel] ?? null;
    const after = currM.files?.[rel] ?? null;
    if (before && after && before.sha256 === after.sha256) continue;

    const status = !before ? "added" : !after ? "deleted" : "modified";
    let addedLines = 0;
    let removedLines = 0;

    const beforeBuf = before?.backedUp ? await readManifestBlob({ stateDir, taskId, hash: before.sha256 }) : null;
    const afterBuf = after?.backedUp ? await readManifestBlob({ stateDir, taskId, hash: after.sha256 }) : null;
    const canTextDiff =
      (status === "added" && afterBuf && !isProbablyBinary(afterBuf)) ||
      (status === "deleted" && beforeBuf && !isProbablyBinary(beforeBuf)) ||
      (status === "modified" && beforeBuf && afterBuf && !isProbablyBinary(beforeBuf) && !isProbablyBinary(afterBuf));

    if (canTextDiff) {
      const oldText = status === "added" ? null : beforeBuf.toString("utf8");
      const newText = status === "deleted" ? null : afterBuf.toString("utf8");
      const built = buildSimpleUnifiedDiff(rel, oldText, newText);
      addedLines = built.addedLines;
      removedLines = built.removedLines;
      if (built.text && diffChars < MAX_UNIFIED_DIFF_CHARS) {
        const remain = MAX_UNIFIED_DIFF_CHARS - diffChars;
        diffChunks.push(built.text.length > remain ? `${built.text.slice(0, remain)}\n…(diff truncated)` : built.text);
        diffChars += built.text.length;
      }
    }

    changedFiles.push({ path: rel, status, addedLines, removedLines });
  }

  return {
    ok: true,
    mode: "manifest",
    changedFiles,
    unifiedDiff: diffChunks.join(""),
  };
}

/** 规范化相对路径集合（Windows 大小写无关比对）。 */
function pathKey(p) {
  const norm = toPosix(p);
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

/** 将工作区内的绝对或相对路径统一转为相对 workspaceRoot 的 posix 路径（兼容 Windows 8.3 短路径 / macOS /var 符号链接）。 */
function normalizeToWorkspaceRel(roots, filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) return "";
  const trimmed = filePath.trim();
  const rootList = (Array.isArray(roots) ? roots : [roots]).filter(Boolean);
  if (rootList.length && path.isAbsolute(trimmed)) {
    const absTarget = path.resolve(trimmed);
    for (const r of rootList) {
      const rel = path.relative(path.resolve(r), absTarget);
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return toPosix(rel);
      if (rel === "") return ".";
    }
  }
  return toPosix(trimmed);
}

/**
 * v2.5.1 P2-6：把其他阶段已验证的助手回执（报告 evidenceFiles/bindings 指纹）整理为 pathKey → 候选归属列表。
 * v2.5.1 P2-5：传入选定上下文时，只有计划版本一致且报告 attempt 等于该阶段当前轮次的回执才算
 * 可用的“实际写入归属”凭据；被退回的旧报告不再排除他人的未声明/越界文件。
 */
function collectAttributionReceipts(receipts, roots, { planVersion = null, attempts = null } = {}) {
  const map = new Map();
  for (const receipt of Array.isArray(receipts) ? receipts : []) {
    const stageId = typeof receipt?.stageId === "string" && receipt.stageId ? receipt.stageId : null;
    if (!stageId) continue;
    if (planVersion !== null && receipt?.planVersion !== planVersion) continue;
    if (attempts) {
      const currentAttempt = attempts instanceof Map ? attempts.get(stageId) : attempts[stageId];
      const receiptAttempt = Number.isInteger(receipt?.attempt) ? receipt.attempt : null;
      if (!Number.isInteger(currentAttempt) || receiptAttempt !== currentAttempt) continue;
    }
    for (const raw of Array.isArray(receipt?.files) ? receipt.files : []) {
      const file = typeof raw === "string" ? raw : raw?.file;
      const textSha256 = typeof raw === "object" && raw ? raw.textSha256 : null;
      if (typeof file !== "string" || !file.trim() || typeof textSha256 !== "string" || !textSha256) continue;
      const rel = normalizeToWorkspaceRel(roots, file);
      if (!rel || rel === "." || rel.split("/").includes("..")) continue;
      const key = pathKey(rel);
      const list = map.get(key) ?? [];
      if (!list.some((item) => item.stageId === stageId && item.textSha256 === textSha256)) {
        list.push({ stageId, rel, textSha256 });
      }
      map.set(key, list);
    }
  }
  return map;
}

async function verifyCurrentTextDigest(rootReal, rel, cache) {
  if (cache.has(rel)) return cache.get(rel);
  let digest = null;
  try {
    const text = readEvidenceText(rootReal, rel);
    digest = createHash("sha256").update(text, "utf8").digest("hex");
  } catch {
    digest = null;
  }
  cache.set(rel, digest);
  return digest;
}

/**
 * v2.5.1 P2-7：只对当前阶段负责文件（writePaths 覆盖的文件）计算完整内容摘要，
 * 使零增量判定不被兄弟阶段修改的无关文件干扰（内容摘要包含全部内容哈希而非仅 diff 行数）。
 */
async function computeStageScopeDigest({ snapshot, writePaths, stateDir, taskId }) {
  if (!snapshot?.ok || !Array.isArray(writePaths) || writePaths.length === 0) return null;
  const inScope = (rel) => writePaths.some((wp) => pathsOverlap(wp, rel));
  const entries = [];
  if (snapshot.mode === "manifest") {
    const manifest = await loadManifestSnapshot({ stateDir, taskId, snapId: snapshot.id });
    const files = manifest?.files;
    if (!files || typeof files !== "object") return null;
    for (const [rel, entry] of Object.entries(files)) {
      if (!inScope(rel)) continue;
      entries.push(`${toPosix(rel)}:${entry?.sha256 ?? ""}`);
    }
  } else if (snapshot.mode === "git") {
    const relSubdir = snapshot.relSubdir || "";
    const pathspecs = writePaths.map((wp) => (relSubdir ? `${relSubdir}/${wp}` : wp));
    const noFilterFlags = await collectFilterDisableFlags(snapshot.repoRoot);
    const res = await runGitExec(snapshot.repoRoot, [
      ...noFilterFlags,
      "-c", "core.quotepath=false",
      "ls-tree", "-r", "-z", "--full-tree",
      snapshot.treeSha, "--", ...pathspecs,
    ]);
    if (!res.ok) return null;
    for (const record of res.stdout.split("\0")) {
      if (!record) continue;
      const tab = record.indexOf("\t");
      if (tab < 0) continue;
      const oid = record.slice(0, tab).split(/\s+/u)[2] ?? "";
      let rel = toPosix(record.slice(tab + 1));
      if (relSubdir) {
        const prefix = `${relSubdir.toLowerCase()}/`;
        if (!rel.toLowerCase().startsWith(prefix)) continue;
        rel = rel.slice(relSubdir.length + 1);
      }
      if (!inScope(rel)) continue;
      entries.push(`${rel}:${oid}`);
    }
  } else {
    return null;
  }
  entries.sort();
  return createHash("sha256").update(entries.join("\n"), "utf8").digest("hex");
}

/**
 * 计算阶段真实 Diff 审计摘要（紧凑供落盘与审查员前置事实核对）及全量未截断变更列表。
 */
export async function computeStageDiffAudit({
  workspaceRoot,
  stateDir = "",
  taskId = "default",
  baseline,
  current = null,
  evidenceRefs = [],
  writePaths = [],
  ignorePaths = [],
  attributionReceipts = [],
  attributionPlanVersion = null,
  attributionAttempts = null,
  maxScanFiles = MAX_SCAN_FILES,
  maxFilesPerDir = MAX_FILES_PER_DIR,
  maxFilesPerSubtree = MAX_FILES_PER_SUBTREE,
  maxFilesPerTopDir = MAX_FILES_PER_TOP_DIR,
} = {}) {
  if (!baseline || !baseline.ok) {
    return { ok: false, reason: "baseline-missing" };
  }
  let wsReal = workspaceRoot ? path.resolve(workspaceRoot) : "";
  if (workspaceRoot) {
    try { wsReal = await realpath(workspaceRoot); } catch {}
  }
  if (baseline.workspaceRoot && wsReal && normalizeRootKey(baseline.workspaceRoot) !== normalizeRootKey(wsReal)) {
    return { ok: false, reason: "workspace-root-mismatch" };
  }
  const focusTargets = [
    ...(Array.isArray(writePaths) ? writePaths : []),
    ...(Array.isArray(evidenceRefs) ? evidenceRefs.map((ref) => (typeof ref === "string" ? ref : ref?.file)).filter(Boolean) : []),
  ];
  const latest = current?.ok
    ? current
    : await captureWorkspaceSnapshot({
        workspaceRoot,
        stateDir,
        taskId,
        focusPaths: focusTargets,
        ignorePaths,
        maxScanFiles,
        maxFilesPerDir,
        maxFilesPerSubtree,
        maxFilesPerTopDir,
      });
  if (!latest.ok) {
    return { ok: false, reason: latest.reason || "current-snapshot-failed", detail: latest.detail };
  }
  if (baseline.mode !== latest.mode) {
    return { ok: false, reason: "snapshot-mode-mismatch" };
  }

  const rawDiff = baseline.mode === "git"
    ? await diffGitSnapshots({ baseline, current: latest })
    : await diffManifestSnapshots({ stateDir, taskId, baseline, current: latest });
  if (!rawDiff.ok) return rawDiff;

  const normRoots = [wsReal, workspaceRoot].filter(Boolean);
  const declared = [...new Set(
    (Array.isArray(evidenceRefs) ? evidenceRefs : [])
      .map((ref) => (typeof ref === "string" ? ref : ref?.file))
      .map((f) => normalizeToWorkspaceRel(normRoots, f))
      .filter(Boolean),
  )];
  const declaredKeys = new Set(declared.map(pathKey));
  const changedKeys = new Set(rawDiff.changedFiles.map((f) => pathKey(f.path)));

  // v2.5.1 P2-6：全局变更保留在 changedFiles/allChangedFiles 用于审计；
  // 归属只由“其他阶段已验证的助手回执”确定（回执指纹必须与当前文件内容一致）。
  // 未命中任何已验回执的改动视为未知，仍进入 undeclaredFiles/outsideWritePaths，绝不静默忽略。
  const receiptMap = collectAttributionReceipts(attributionReceipts, normRoots, {
    planVersion: attributionPlanVersion,
    attempts: attributionAttempts,
  });
  const attributedElsewhere = [];
  const attributedElsewhereKeys = new Set();
  if (receiptMap.size > 0) {
    const digestCache = new Map();
    for (const f of rawDiff.changedFiles) {
      const key = pathKey(f.path);
      const candidates = receiptMap.get(key);
      if (!candidates) continue;
      for (const candidate of candidates) {
        const digest = await verifyCurrentTextDigest(wsReal, candidate.rel, digestCache);
        if (digest && digest === candidate.textSha256) {
          attributedElsewhere.push({ path: f.path, stageId: candidate.stageId });
          attributedElsewhereKeys.add(key);
          break;
        }
      }
    }
  }

  const undeclaredFiles = rawDiff.changedFiles
    .filter((f) => !declaredKeys.has(pathKey(f.path)) && !attributedElsewhereKeys.has(pathKey(f.path)))
    .map((f) => f.path);

  const normalizedWritePaths = Array.isArray(writePaths)
    ? writePaths.map((p) => normalizeToWorkspaceRel(normRoots, p)).filter(Boolean)
    : [];
  const outsideWritePaths = normalizedWritePaths.length > 0
    ? rawDiff.changedFiles
        .filter((f) => !normalizedWritePaths.some((wp) => pathsOverlap(wp, f.path)))
        .filter((f) => !attributedElsewhereKeys.has(pathKey(f.path)))
        .map((f) => f.path)
    : [];

  // v2.5.1 P2-7：当前阶段负责文件（writePaths 覆盖）的完整内容摘要，供零增量判定按归属比较
  const scopeDigest = await computeStageScopeDigest({
    snapshot: latest,
    writePaths: normalizedWritePaths,
    stateDir,
    taskId,
  });

  const snapshotTruncated = Boolean(baseline?.truncated || latest?.truncated);
  const snapshotIncomplete = Boolean(baseline?.incomplete || latest?.incomplete || snapshotTruncated);
  const hasUnhashedFiles = Boolean(baseline?.hasUnhashedFiles || latest?.hasUnhashedFiles);
  // 快照截断或不完整时，未出现在差异表中的引用文件可能落在扫描窗口外，不将其误报为“未改动”
  const unchangedCitedFiles = snapshotIncomplete
    ? []
    : declared.filter((f) => !changedKeys.has(pathKey(f)));

  const totalAddedLines = rawDiff.changedFiles.reduce((s, f) => s + (f.addedLines || 0), 0);
  const totalRemovedLines = rawDiff.changedFiles.reduce((s, f) => s + (f.removedLines || 0), 0);

  const cappedDirs = [...new Set([...(baseline?.cappedDirs ?? []), ...(latest?.cappedDirs ?? [])])].slice(0, 20);
  const audit = {
    mode: latest.mode,
    baselineId: baseline.id,
    currentId: latest.id,
    at: latest.at,
    totalChangedFiles: rawDiff.changedFiles.length,
    changedFiles: rawDiff.changedFiles.slice(0, MAX_DIFF_FILES_REPORTED),
    truncatedFiles: rawDiff.changedFiles.length > MAX_DIFF_FILES_REPORTED,
    ...(snapshotTruncated ? { truncated: true } : {}),
    ...(snapshotIncomplete ? { incomplete: true } : {}),
    ...(hasUnhashedFiles ? { hasUnhashedFiles: true } : {}),
    ...(cappedDirs.length ? { cappedDirs } : {}),
    totalAddedLines,
    totalRemovedLines,
    totalDiffLines: totalAddedLines + totalRemovedLines,
    declaredCount: declared.length,
    undeclaredFiles: undeclaredFiles.slice(0, 30),
    outsideWritePaths: outsideWritePaths.slice(0, 30),
    ...(attributedElsewhere.length ? {
      attributedElsewhere: attributedElsewhere.slice(0, 30),
      attributedElsewhereCount: attributedElsewhere.length,
    } : {}),
    ...(scopeDigest ? { scopeDigest } : {}),
    unchangedCitedFiles: unchangedCitedFiles.slice(0, 20),
    ...(latest.skippedToolCache > 0 ? { ignoredToolCacheCount: latest.skippedToolCache } : {}),
  };

  return {
    ok: true,
    audit,
    allChangedFiles: rawDiff.changedFiles,
    currentSnapshot: latest,
    unifiedDiff: rawDiff.unifiedDiff,
    truncated: snapshotTruncated,
    incomplete: snapshotIncomplete,
    hasUnhashedFiles,
  };
}

/** 按需提取单个文件的 Diff 片段（供审查员 `mentor_evidence_read({ mode: "diff" })` 调用）。 */
export async function readFileDiffExcerpt({
  workspaceRoot,
  stateDir = "",
  taskId = "default",
  baseline,
  current,
  file = null,
} = {}) {
  const res = await computeStageDiffAudit({ workspaceRoot, stateDir, taskId, baseline, current });
  if (!res.ok) return res;
  let text = res.unifiedDiff || "";
  if (file) {
    const rawStr = String(file).trim();
    let norm = toPosix(rawStr).replace(/^\.\//u, "");
    if (workspaceRoot && path.isAbsolute(rawStr)) {
      const rel = path.relative(path.resolve(workspaceRoot), path.resolve(rawStr));
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        norm = toPosix(rel).replace(/^\.\//u, "");
      }
    }
    // 指定单文件时直接按该路径重建差异，不受前 50 文件或总 diff 体积截断限制
    const latest = res.currentSnapshot;
    if (baseline?.mode === "git" && latest?.mode === "git") {
      const repoRoot = baseline.repoRoot;
      const relSubdir = baseline.relSubdir || "";
      const gitRel = relSubdir ? `${relSubdir}/${norm}` : norm;
      const noFilterFlags = await collectFilterDisableFlags(repoRoot);
      const patchRes = await runGitExec(repoRoot, [
        "--literal-pathspecs",
        ...noFilterFlags,
        "-c", "core.quotepath=false",
        "diff-tree", "-p", "-U3", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames",
        ...(relSubdir ? [`--relative=${relSubdir}`] : []),
        baseline.treeSha, latest.treeSha, "--", gitRel,
      ]);
      text = patchRes.ok ? patchRes.stdout : "";
    } else if (baseline?.mode === "manifest" && latest?.mode === "manifest") {
      const baseM = await loadManifestSnapshot({ stateDir, taskId, snapId: baseline.id });
      const currM = await loadManifestSnapshot({ stateDir, taskId, snapId: latest.id });
      const findEntry = (filesObj) => {
        if (!filesObj || typeof filesObj !== "object") return { key: norm, entry: null };
        if (Object.prototype.hasOwnProperty.call(filesObj, norm)) return { key: norm, entry: filesObj[norm] };
        const want = pathKey(norm);
        for (const k of Object.keys(filesObj)) {
          if (pathKey(k) === want) return { key: k, entry: filesObj[k] };
        }
        return { key: norm, entry: null };
      };
      const beforeMatch = findEntry(baseM?.files);
      const afterMatch = findEntry(currM?.files);
      const before = beforeMatch.entry;
      const after = afterMatch.entry;
      const displayPath = afterMatch.entry ? afterMatch.key : beforeMatch.key;
      if (before || after) {
        if (before && after && before.sha256 === after.sha256) {
          text = "";
        } else {
          const beforeBuf = before?.backedUp ? await readManifestBlob({ stateDir, taskId, hash: before.sha256 }) : null;
          const afterBuf = after?.backedUp ? await readManifestBlob({ stateDir, taskId, hash: after.sha256 }) : null;
          const oldText = !before ? null : (beforeBuf && !isProbablyBinary(beforeBuf) ? beforeBuf.toString("utf8") : null);
          const newText = !after ? null : (afterBuf && !isProbablyBinary(afterBuf) ? afterBuf.toString("utf8") : null);
          text = (oldText !== null || newText !== null) ? buildSimpleUnifiedDiff(displayPath, oldText, newText).text : "";
        }
      } else {
        text = "";
      }
    } else {
      const sections = text.split(/(?=^diff --git )/mu);
      const matched = sections.filter((sec) => {
        const firstLine = sec.split(/\r?\n/u, 1)[0] ?? "";
        const m = firstLine.match(/^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/u);
        if (m) return pathKey(toPosix(m[1])) === pathKey(norm) || pathKey(toPosix(m[2])) === pathKey(norm);
        return firstLine === `diff --git a/${norm} b/${norm}`;
      });
      text = matched.join("");
    }
  }
  return {
    ok: true,
    mode: res.audit.mode,
    changedFiles: res.audit.changedFiles,
    totalChangedFiles: res.audit.totalChangedFiles,
    truncatedFiles: res.audit.truncatedFiles,
    undeclaredFiles: res.audit.undeclaredFiles,
    diff: text.slice(0, 24_000),
    truncated: text.length > 24_000,
  };
}

/* ------------------------------------------------------------------ *
 * 5. 按差异文件精准回滚（零全量 checkout，绝不刷无关文件 mtime）
 * ------------------------------------------------------------------ */

async function readGitBlobAndMode(repoRoot, treeSha, gitRel) {
  const lsRes = await runGitExec(repoRoot, ["--literal-pathspecs", "-c", "core.quotepath=false", "ls-tree", "-z", treeSha, "--", gitRel]);
  if (!lsRes.ok || !lsRes.stdout) return { ok: false, reason: "missing" };
  const firstRec = lsRes.stdout.split("\0")[0] ?? "";
  const m = firstRec.match(/^(\d{6})\s+blob\s+([0-9a-f]{40,64})\t/u);
  if (!m) return { ok: false, reason: "missing" };
  const mode = m[1];
  const oid = m[2];
  const sizeRes = await runGitExec(repoRoot, ["cat-file", "-s", oid]);
  if (!sizeRes.ok) return { ok: false, reason: "missing" };
  const byteSize = Number.parseInt(sizeRes.stdout.trim(), 10);
  if (!Number.isFinite(byteSize) || byteSize < 0) return { ok: false, reason: "missing" };
  if (byteSize > MAX_GIT_RESTORE_BLOB_BYTES) {
    return { ok: false, reason: "oversized", byteSize, mode };
  }
  // 使用 spawn 流式读取，突破 execFile 8 MiB stdout 上限（支持恢复 8~64 MiB 正常 Git 对象）
  return new Promise((resolve) => {
    const child = spawn("git", ["cat-file", "blob", oid], {
      cwd: repoRoot,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks = [];
    let total = 0;
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      done({ ok: false, reason: "timeout" });
    }, GIT_TIMEOUT_MS * 2);
    timer.unref?.();
    child.stdout.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_GIT_RESTORE_BLOB_BYTES) {
        try { child.kill(); } catch {}
        done({ ok: false, reason: "oversized", byteSize: total, mode });
        return;
      }
      chunks.push(chunk);
    });
    child.on("error", () => done({ ok: false, reason: "missing" }));
    child.on("close", (code) => {
      if (code === 0) done({ ok: true, bytes: Buffer.concat(chunks), mode, byteSize: total });
      else done({ ok: false, reason: "missing" });
    });
  });
}

function computeRollbackPreviewToken({ targetSnapshotId, currentSnapshotId, toRestore, toDelete }) {
  const payload = JSON.stringify({
    targetSnapshotId: String(targetSnapshotId ?? ""),
    currentSnapshotId: String(currentSnapshotId ?? ""),
    toRestore: [...toRestore].sort(),
    toDelete: [...toDelete].sort(),
  });
  return createHash("sha256").update(payload, "utf8").digest("hex").slice(0, 24);
}

function matchesProtectedSibling(rel, protectedSiblingFiles) {
  if (!Array.isArray(protectedSiblingFiles) || protectedSiblingFiles.length === 0) return false;
  const norm = toPosix(rel).replace(/^\.\//u, "");
  for (const pat of protectedSiblingFiles) {
    const p = toPosix(pat).replace(/^\.\//u, "");
    if (!p) continue;
    if (p.includes("*") || p.includes("?")) {
      if (globMatchesPath(p, norm)) return true;
    } else if (pathKey(norm) === pathKey(p) || pathKey(norm).startsWith(`${pathKey(p)}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * 将工作区精准回滚到 `targetSnapshot`（仅还原 target..current 之间发生变更的文件）。
 *
 * 保护守则：
 *   1. `dryRun: true` 只返回将丢弃/恢复的文件清单与 `previewToken`（供 UI 绑定确认），不写磁盘；
 *   2. 默认检查磁盘现状是否与 `currentSnapshot` 一致，若已被人工或外部进程修改且 `force !== true`，
 *      拒绝覆盖并返回 `externalConflicts`，防止误删用户手动改动；
 *   3. 绝不碰 target..current 未变动的文件，完全保留其他文件的 mtime 与任务前未提交改动。
 */
export async function rollbackToSnapshot({
  workspaceRoot,
  stateDir = "",
  taskId = "default",
  targetSnapshot,
  currentSnapshot = null,
  dryRun = false,
  force = false,
  expectedPreviewToken = null,
  protectedSiblingFiles = [],
  unboundedSiblingStages = [],
  allowSiblingOverwrite = false,
  policyIgnorePaths = null,
  beforeWrite = null,
} = {}) {
  if (!workspaceRoot || !targetSnapshot?.ok) {
    return { ok: false, reason: "target-snapshot-missing", message: "缺少可回滚的阶段快照" };
  }
  const rootAbs = path.resolve(workspaceRoot);
  let rootReal = rootAbs;
  try { rootReal = await realpath(rootAbs); } catch {}
  if (targetSnapshot.workspaceRoot && normalizeRootKey(targetSnapshot.workspaceRoot) !== normalizeRootKey(rootReal)) {
    return {
      ok: false,
      reason: "workspace-root-mismatch",
      message: "目标快照归属其他工作区，已拒绝跨项目回滚",
    };
  }
  // v2.5.1 P2-9：按真实来源比较忽略范围——策略规则来自调用方（缺省用快照记录），文件规则重新读取当前 .mentorignore，
  // 不再把旧快照的全部规则重新注入策略，因此删除/替换/顺序变化都能被检测。
  const targetPolicyIgnore = Array.isArray(targetSnapshot.ignorePolicyPatterns)
    ? targetSnapshot.ignorePolicyPatterns
    : Array.isArray(targetSnapshot.ignorePatterns)
      ? targetSnapshot.ignorePatterns
      : [];
  const policyIgnore = Array.isArray(policyIgnorePaths) ? policyIgnorePaths : targetPolicyIgnore;
  // v2.5.1 P2-8：回滚采集复用快照记录的重点路径与同一忽略规则，保证两次扫描范围一致
  const nowSnap = await captureWorkspaceSnapshot({
    workspaceRoot,
    stateDir,
    taskId,
    ignorePaths: policyIgnore,
    focusPaths: Array.isArray(targetSnapshot.focusPaths) ? targetSnapshot.focusPaths : [],
  });
  if (nowSnap.ok && nowSnap.mode === "manifest") {
    const sameOrdered = (a, b) => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
    const hasSplitSources = Array.isArray(targetSnapshot.ignoreFilePatterns) && Array.isArray(targetSnapshot.ignorePolicyPatterns);
    const scopeChanged = hasSplitSources
      ? !sameOrdered(targetSnapshot.ignorePolicyPatterns, nowSnap.ignorePolicyPatterns ?? []) ||
        !sameOrdered(targetSnapshot.ignoreFilePatterns, nowSnap.ignoreFilePatterns ?? [])
      : ((!targetSnapshot.ignorePatterns && targetSnapshot.skippedIgnored > 0) ||
        !sameOrdered(
          [...(targetSnapshot.ignorePatterns ?? [])].sort(),
          [...(nowSnap.ignorePatterns ?? [])].sort(),
        ));
    if (scopeChanged) {
      return { ok: false, reason: "rollback-ignore-scope-changed", message: "快照忽略范围无法匹配，已停止回滚" };
    }
  }
  if (!nowSnap.ok) {
    return { ok: false, reason: nowSnap.reason || "current-snapshot-failed", message: "无法采集当前工作区状态" };
  }
  if (nowSnap.mode !== targetSnapshot.mode) {
    return { ok: false, reason: "snapshot-mode-mismatch", message: "当前工作区快照模式与目标快照不一致，无法安全回滚" };
  }

  // 核对阶段结束以来是否存在外部人工改动：未显式 force 时，缺少可比对快照或差异核对失败/截断一律停止回滚
  const externalConflicts = [];
  let externalCheckBlocked = null;
  if (!force) {
    if (!currentSnapshot?.ok || currentSnapshot.mode !== nowSnap.mode) {
      externalCheckBlocked = {
        reason: "external-check-snapshot-missing",
        message: "缺少可比对的阶段结束快照，无法核对外部人工修改，已中止回滚；确认覆盖请加 force",
      };
    } else if (currentSnapshot.truncated === true || currentSnapshot.incomplete === true || nowSnap.truncated === true || nowSnap.incomplete === true) {
      externalCheckBlocked = {
        reason: "external-check-snapshot-truncated",
        message: "阶段结束或当前工作区快照不完整/已截断，无法可靠核对外部人工修改，已中止回滚；确认覆盖请加 force",
      };
    } else {
      const drift = await computeStageDiffAudit({
        workspaceRoot,
        stateDir,
        taskId,
        baseline: currentSnapshot,
        current: nowSnap,
      });
      if (!drift.ok || drift.truncated === true || drift.incomplete === true) {
        externalCheckBlocked = {
          reason: "external-check-failed",
          message: "无法完成外部修改核对（差异计算失败或快照不完整），已中止回滚；确认覆盖请加 force",
        };
      } else if (drift.allChangedFiles.length > 0) {
        for (const f of drift.allChangedFiles) externalConflicts.push(f.path);
      }
    }
  }

  const delta = await computeStageDiffAudit({
    workspaceRoot,
    stateDir,
    taskId,
    baseline: targetSnapshot,
    current: nowSnap,
  });
  if (!delta.ok) {
    return { ok: false, reason: delta.reason || "diff-failed", message: "无法计算回滚差异" };
  }
  const snapshotTruncated = Boolean(targetSnapshot.truncated || nowSnap.truncated || delta.truncated);
  const snapshotIncomplete = Boolean(snapshotTruncated || targetSnapshot.incomplete || nowSnap.incomplete || delta.incomplete);

  // 使用全量未截断 allChangedFiles，彻底杜绝 >50 文件时的静默半回滚
  const fullChanges = delta.allChangedFiles;
  const toRestore = fullChanges.filter((f) => f.status === "modified" || f.status === "deleted").map((f) => f.path);
  const toDelete = fullChanges.filter((f) => f.status === "added").map((f) => f.path);
  const previewToken = computeRollbackPreviewToken({
    targetSnapshotId: targetSnapshot.id,
    currentSnapshotId: nowSnap.mode === "git" ? nowSnap.treeSha : nowSnap.manifestDigest,
    toRestore,
    toDelete,
  });

  // 并行阶段隔离保护：检测待恢复/删除文件是否归属于其他未受影响的并行兄弟阶段；
  // 若存在审计被截断或缺少产物边界的并行兄弟阶段，待改动非空时走 fail-closed 纳入冲突集合。
  const siblingConflicts = [...new Set([...toRestore, ...toDelete])].filter((rel) =>
    matchesProtectedSibling(rel, protectedSiblingFiles),
  );
  const unboundedSiblings = Array.isArray(unboundedSiblingStages) ? unboundedSiblingStages.filter(Boolean) : [];
  if (unboundedSiblings.length > 0 && (toRestore.length > 0 || toDelete.length > 0) && siblingConflicts.length === 0) {
    siblingConflicts.push(...unboundedSiblings.map((sid) => `[并行阶段 ${sid} 产物清单不完整]`));
  }

  // 预检所有待恢复文件的快照内容完整性（区分对象缺失、损坏与超大对象）
  const restorePayloads = new Map();
  const missingBackups = [];
  const oversizedBackups = [];
  if (targetSnapshot.mode === "git") {
    const repoRoot = targetSnapshot.repoRoot;
    const relSubdir = targetSnapshot.relSubdir || "";
    for (const rel of toRestore) {
      const gitRel = relSubdir ? `${relSubdir}/${rel}` : rel;
      const obj = await readGitBlobAndMode(repoRoot, targetSnapshot.treeSha, gitRel);
      if (!obj.ok) {
        if (obj.reason === "oversized") oversizedBackups.push({ path: rel, byteSize: obj.byteSize });
        else missingBackups.push(rel);
      } else if (!dryRun) {
        restorePayloads.set(rel, { bytes: obj.bytes, mode: obj.mode });
      }
    }
  } else {
    const targetManifest = await loadManifestSnapshot({ stateDir, taskId, snapId: targetSnapshot.id });
    if (!targetManifest) {
      return { ok: false, reason: "manifest-snapshot-missing", message: "找不到目标非 Git 快照清单" };
    }
    for (const rel of toRestore) {
      const entry = targetManifest.files?.[rel];
      const bytes = entry?.backedUp ? await readManifestBlob({ stateDir, taskId, hash: entry.sha256 }) : null;
      if (bytes === null) missingBackups.push(rel);
      else if (!dryRun) restorePayloads.set(rel, { bytes, mode: null });
    }
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      mode: targetSnapshot.mode,
      targetSnapshotId: targetSnapshot.id,
      previewToken,
      toRestore,
      toDelete,
      externalConflicts,
      siblingConflicts,
      missingBackups,
      oversizedBackups,
      truncated: snapshotTruncated,
      incomplete: snapshotIncomplete,
      ...(externalCheckBlocked ? { externalCheckWarning: externalCheckBlocked.message } : {}),
      totalAffected: toRestore.length + toDelete.length,
    };
  }

  // 若调用方绑定了预览令牌（如 UI 确认回滚），预览后工作区发生任何变动（包括新增文件）都必须拒绝并要求重新预览
  if (typeof expectedPreviewToken === "string" && expectedPreviewToken.trim() && expectedPreviewToken.trim() !== previewToken) {
    return {
      ok: false,
      reason: "rollback-preview-stale",
      message: "预览后工作区状态或回滚文件清单已发生变化（例如新增/修改了文件），已中止回滚，请重新预览确认",
      expectedPreviewToken,
      actualPreviewToken: previewToken,
      toRestore,
      toDelete,
    };
  }

  // 任一快照被截断或存在不可读目录/文件时清单不完整，不能据此判定文件“新增”并删除，写盘前无条件中止自动回滚
  if (snapshotIncomplete) {
    return {
      ok: false,
      reason: snapshotTruncated ? "rollback-snapshot-truncated" : "rollback-snapshot-incomplete",
      message: snapshotTruncated
        ? "目标或当前非 Git 快照因超过文件数上限被截断，清单不完整无法安全判定新增/删除文件，已中止自动回滚且未改动磁盘"
        : "目标或当前工作区快照存在无法读取的目录或文件，清单不完整无法安全判定新增/删除文件，已中止自动回滚且未改动磁盘",
      truncated: snapshotTruncated,
      incomplete: true,
      toRestore,
      toDelete,
    };
  }

  // 并行兄弟阶段产物冲突保护：单阶段回滚绝不静默删除/覆写并行已交付兄弟阶段的文件
  if (siblingConflicts.length > 0 && !allowSiblingOverwrite) {
    return {
      ok: false,
      reason: "sibling-stage-conflict",
      message: `以下 ${siblingConflicts.length} 个文件属于其他并行阶段产物（${siblingConflicts.slice(0, 5).join("、")}），单阶段回滚已中止以防误删兄弟阶段成果；如需整体回退请显式指定 __task__`,
      siblingConflicts,
      toRestore,
      toDelete,
    };
  }

  if (externalCheckBlocked && !force) {
    return {
      ok: false,
      reason: externalCheckBlocked.reason,
      message: externalCheckBlocked.message,
      externalConflicts,
      toRestore,
      toDelete,
    };
  }

  if (externalConflicts.length > 0 && !force) {
    return {
      ok: false,
      reason: "external-modifications-detected",
      message: `检测到阶段快照之后有外部修改（${externalConflicts.slice(0, 5).join("、")}），已中止回滚以防丢失人工改动；确认覆盖请加 force`,
      externalConflicts,
      toRestore,
      toDelete,
    };
  }

  // 回滚前全量路径安全预检：发现任何穿越路径、绝对路径或符号链接/联接点立即整体中止，不落半截改动
  const unsafePaths = [];
  const safeTargets = new Map();
  for (const rel of [...toRestore, ...toDelete]) {
    if (safeTargets.has(rel)) continue;
    const abs = await assertSafeRollbackTarget(rootAbs, rootReal, rel);
    if (!abs) unsafePaths.push(rel);
    else safeTargets.set(rel, abs);
  }
  if (unsafePaths.length > 0) {
    return {
      ok: false,
      reason: "unsafe-rollback-path",
      message: `检测到越界或符号链接路径（${unsafePaths.slice(0, 5).join("、")}），已中止回滚`,
      unsafePaths,
    };
  }

  if (oversizedBackups.length > 0) {
    return {
      ok: false,
      reason: "rollback-blob-too-large",
      message: `以下 ${oversizedBackups.length} 个 Git 历史对象超过单文件自动恢复上限（64 MiB）：${oversizedBackups.slice(0, 5).map((x) => x.path).join("、")}，已中止回滚且未改动磁盘`,
      oversizedBackups,
      missingBackups,
      toRestore,
      toDelete,
    };
  }

  if (missingBackups.length > 0) {
    return {
      ok: false,
      reason: "rollback-incomplete-backup",
      message: `以下 ${missingBackups.length} 个待恢复文件缺少可读或校验通过的快照内容（例如非 Git 工作区超过 512 KiB 或备份损坏），已中止回滚且未改动磁盘：${missingBackups.slice(0, 5).join("、")}`,
      missingBackups,
      skippedFiles: missingBackups,
      toRestore,
      toDelete,
    };
  }

  const restoredFiles = [];
  const failedRestores = [];
  const deletedFiles = [];
  const skippedFiles = [];

  // 复核 04：所有预检与快照等待结束后、真正写盘前，由调用方复核任务是否仍处于可回滚的同一状态
  // （ID/计划版本/终态/在途工作/并发改写）。复核不通过时整段中止，磁盘零改动。
  if (typeof beforeWrite === "function") {
    let verdict;
    try {
      verdict = await beforeWrite({ toRestore, toDelete, targetSnapshotId: targetSnapshot.id });
    } catch (checkErr) {
      verdict = {
        ok: false,
        reason: "pre-write-check-failed",
        message: `回滚写盘前状态复核失败，已中止回滚且未改动磁盘：${String(checkErr?.message ?? checkErr)}`,
      };
    }
    if (verdict && verdict.ok === false) {
      return {
        ok: false,
        dryRun: false,
        abortedBeforeWrite: true,
        mode: targetSnapshot.mode,
        targetSnapshotId: targetSnapshot.id,
        reason: verdict.reason ?? "pre-write-aborted",
        message: verdict.message ?? "回滚写盘前状态复核未通过，已中止回滚且未改动磁盘",
        toRestore,
        toDelete,
      };
    }
  }

  for (const rel of toRestore) {
    const abs = safeTargets.get(rel);
    const payload = restorePayloads.get(rel);
    try {
      await writeFileAtomicBytes(abs, payload.bytes);
      if (process.platform !== "win32" && payload.mode) {
        const wantExec = payload.mode === "100755";
        await chmod(abs, wantExec ? 0o755 : 0o644);
        const stAfter = await lstat(abs);
        const hasExec = Boolean(stAfter.mode & 0o111);
        if (hasExec !== wantExec) {
          throw new Error(`mode mismatch after chmod (expected ${payload.mode})`);
        }
      }
      restoredFiles.push(rel);
    } catch (err) {
      failedRestores.push({ path: rel, error: String(err?.message ?? err), code: err?.code ?? null });
    }
  }
  const failedDeletes = [];
  if (failedRestores.length) skippedFiles.push(...toDelete);
  for (const rel of failedRestores.length ? [] : toDelete) {
    const abs = safeTargets.get(rel);
    const delRes = await safeUnlinkRetry(abs);
    if (delRes.ok) deletedFiles.push(rel);
    else failedDeletes.push({ path: rel, error: delRes.error, code: delRes.code });
  }
  if (failedRestores.length > 0 || failedDeletes.length > 0) {
    const partialMutation = restoredFiles.length > 0 || deletedFiles.length > 0;
    const reason = failedRestores.length > 0 ? "rollback-partial-failure" : "rollback-delete-failed";
    return {
      ok: false,
      dryRun: false,
      mode: targetSnapshot.mode,
      targetSnapshotId: targetSnapshot.id,
      reason,
      partialMutation,
      message: `回滚未完全完成：恢复失败 ${failedRestores.length} 项、删除失败 ${failedDeletes.length} 项（已完成恢复 ${restoredFiles.length} / 删除 ${deletedFiles.length}）`,
      restoredFiles,
      failedRestores,
      deletedFiles,
      failedDeletes,
      skippedFiles,
      totalAffected: restoredFiles.length + deletedFiles.length,
    };
  }

  return {
    ok: true,
    dryRun: false,
    mode: targetSnapshot.mode,
    targetSnapshotId: targetSnapshot.id,
    restoredFiles,
    deletedFiles,
    skippedFiles,
    totalAffected: restoredFiles.length + deletedFiles.length,
  };
}

/** 生成给独立审查员的紧凑宿主 Diff 事实摘要（零额外工具调用，直供审查员前置核对）。 */
export function formatDiffAuditForPrompt(diffAudit, tamperScan = null) {
  if (!diffAudit) return "";
  const lines = [];
  const fileBrief = (diffAudit.changedFiles ?? [])
    .slice(0, 12)
    .map((f) => `${f.path}(${f.status[0]}+${f.addedLines}/-${f.removedLines})`)
    .join("、");
  lines.push(
    `宿主真实工作区改动审计（${diffAudit.mode}，不可由被审方伪造）：共变更 ${diffAudit.totalChangedFiles} 个文件（+${diffAudit.totalAddedLines}/-${diffAudit.totalRemovedLines} 行）` +
    (fileBrief ? `：${fileBrief}${diffAudit.totalChangedFiles > 12 ? " 等" : ""}` : "（无文件变更）") + "。",
  );
  if (diffAudit.undeclaredFiles?.length) {
    lines.push(
      `⚠ 未声明改动警告（共 ${diffAudit.undeclaredFiles.length} 个文件被修改但未出现在 evidenceRefs 中）：${diffAudit.undeclaredFiles.slice(0, 10).join("、")}。请务必核查这些改动是否偏离任务范围或存在隐蔽缺陷（可用 mentor_evidence_read mode="diff" 查看差异）。`,
    );
  }
  if (diffAudit.outsideWritePaths?.length) {
    lines.push(
      `⚠ 越出写域警告：以下改动超出本阶段 writePaths：${diffAudit.outsideWritePaths.slice(0, 10).join("、")}。`,
    );
  }
  if (tamperScan?.warnings?.length) {
    const warnText = tamperScan.warnings
      .slice(0, 6)
      .map((w) => `[${w.rule}] ${w.file}:${w.line ?? "?"} ${w.summary}`)
      .join("；");
    lines.push(`⚠ 测试完整性提示（请人工/审查核实是否为合法需求变更）：${warnText}。`);
  }
  return lines.join("\n");
}
