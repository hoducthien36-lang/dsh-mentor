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

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { isSensitivePath } from "../review/evidence-reader.js";
import { atomicWriteJson } from "./atomic-json.js";
import { pathsOverlap } from "../tools/parallel.js";

const GIT_TIMEOUT_MS = 12_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const MAX_SCAN_FILES = 6_000;
const MAX_BLOB_BYTES = 512 * 1024;
const MAX_TASK_BACKUP_BYTES = 20 * 1024 * 1024;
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

function getMemBucket(taskId) {
  const key = safeTaskSlug(taskId);
  let bucket = memorySnapshots.get(key);
  if (!bucket) {
    bucket = { snapshots: new Map(), blobs: new Map(), totalBytes: 0 };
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
    await lstat(blobFile);
    return true;
  } catch {}
  await mkdir(blobDir, { recursive: true });
  await writeFile(blobFile, buf);
  return true;
}

async function readManifestBlob({ stateDir, taskId, hash }) {
  if (!hash) return null;
  if (!stateDir) {
    return getMemBucket(taskId).blobs.get(hash) ?? null;
  }
  const blobFile = path.join(stateDir, "snapshots", safeTaskSlug(taskId), "blobs", hash);
  try {
    return await readFile(blobFile);
  } catch {
    return null;
  }
}

async function saveManifestSnapshot({ stateDir, taskId, snapId, manifest }) {
  if (!stateDir) {
    getMemBucket(taskId).snapshots.set(snapId, manifest);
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
      try {
        st = await lstat(absPath);
      } catch {
        st = null;
      }

      if (!st || item.xy.includes("D")) {
        indexRecords.push(`0 0000000000000000000000000000000000000000\t${gitRel}`);
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile()) continue;

      const mode = (st.mode & 0o111) && process.platform !== "win32" ? "100755" : "100644";
      // v2.1 M1：把 N 个串行 `git hash-object` 子进程合并为 1 次 `--stdin-paths` 批处理（Windows 提速 ~5-10×），
      // 依然强制 `--no-filters` 彻底阻断 .gitattributes clean filter RCE；含换行/引号路径走单文件兜底。
      if (!/[\r\n"]/u.test(gitRel)) {
        batchCandidates.push({ gitRel, absPath, mode });
      } else {
        perFileFallback.push({ gitRel, absPath, mode });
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
      if (!hashRes.ok || !hashRes.stdout.trim()) continue;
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
      truncated,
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

async function scanWorkspaceManifest({ workspaceRoot, stateDir, taskId, saveBlobs = true }) {
  const rootReal = await realpath(workspaceRoot);
  let stateReal = null;
  if (stateDir) {
    try { stateReal = await realpath(stateDir); } catch { stateReal = path.resolve(stateDir); }
  }
  const stateKey = stateReal ? (process.platform === "win32" ? stateReal.toLowerCase() : stateReal) : null;
  const rootKey = process.platform === "win32" ? rootReal.toLowerCase() : rootReal;
  const visitedDirs = new Set([rootKey]);
  const files = {};
  let fileCount = 0;
  let skippedSensitive = 0;
  let skippedToolCache = 0;
  let truncated = false;

  async function walk(currentDir, relPrefix) {
    if (fileCount >= MAX_SCAN_FILES) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (fileCount >= MAX_SCAN_FILES) {
        truncated = true;
        break;
      }
      const name = entry.name;
      if (isIgnoredSegment(name)) continue;
      if (stateKey && rootKey === stateKey && ["snapshots", "sessions", "history", "quarantine"].includes(name)) continue;
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      if (isSensitivePath(rel)) {
        skippedSensitive += 1;
        continue;
      }
      // 仅对常规文件快速跳过外部插件纯数据缓存（符号链接不走此分支，仍由下方 lstat 硬拦；代码脚本文件绝不跳过）
      if (entry.isFile() && isBenignExternalCachePath(rel)) {
        skippedToolCache += 1;
        continue;
      }
      const abs = path.join(currentDir, name);
      let st;
      try {
        st = await lstat(abs);
      } catch {
        continue;
      }
      // 严禁跟随符号链接/Windows Junction，防目录环路与越界读盘
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        let dirReal;
        try {
          dirReal = await realpath(abs);
        } catch {
          continue;
        }
        const key = process.platform === "win32" ? dirReal.toLowerCase() : dirReal;
        if (stateKey && key === stateKey && stateKey !== rootKey) continue;
        if (visitedDirs.has(key)) continue;
        visitedDirs.add(key);
        await walk(abs, rel);
      } else if (st.isFile()) {
        if (isBenignExternalCachePath(rel)) {
          skippedToolCache += 1;
          continue;
        }
        fileCount += 1;
        if (st.size <= MAX_BLOB_BYTES) {
          try {
            const buf = await readFile(abs);
            const hash = sha256Buf(buf);
            const backedUp = saveBlobs ? await saveManifestBlob({ stateDir, taskId, hash, buf }) : false;
            files[rel] = { sha256: hash, size: st.size, mtimeMs: Math.trunc(st.mtimeMs), backedUp };
          } catch {
            /* skip unreadable */
          }
        } else {
          // 大文件只记元信息指纹，不读入内存
          files[rel] = { sha256: `large:${st.size}:${Math.trunc(st.mtimeMs)}`, size: st.size, mtimeMs: Math.trunc(st.mtimeMs), backedUp: false };
        }
      }
    }
  }

  await walk(rootReal, "");
  const snapId = `m_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
  const manifestDigest = createHash("sha256")
    .update(Object.keys(files).sort().map((k) => `${k}:${files[k].sha256}`).join("\n"), "utf8")
    .digest("hex");
  const manifest = { id: snapId, workspaceRoot: rootReal, manifestDigest, at: Date.now(), files, fileCount, skippedSensitive, skippedToolCache, truncated };
  await saveManifestSnapshot({ stateDir, taskId, snapId, manifest });
  return {
    ok: true,
    mode: "manifest",
    id: snapId,
    manifestDigest,
    workspaceRoot: rootReal,
    fileCount,
    skippedSensitive,
    skippedToolCache,
    truncated,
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
export async function captureWorkspaceSnapshot({ workspaceRoot, stateDir = "", taskId = "default" } = {}) {
  if (!workspaceRoot || typeof workspaceRoot !== "string") {
    return { ok: false, reason: "workspace-root-missing" };
  }
  try {
    const gitProbe = await probeGitRepoFast(workspaceRoot);
    if (gitProbe.available) {
      const gitSnap = await captureGitSnapshot({ workspaceRoot, gitProbe });
      if (gitSnap.ok) return gitSnap;
    }
    return await scanWorkspaceManifest({ workspaceRoot, stateDir, taskId, saveBlobs: true });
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
  const latest = current?.ok ? current : await captureWorkspaceSnapshot({ workspaceRoot, stateDir, taskId });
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

  const undeclaredFiles = rawDiff.changedFiles
    .filter((f) => !declaredKeys.has(pathKey(f.path)))
    .map((f) => f.path);

  const normalizedWritePaths = Array.isArray(writePaths)
    ? writePaths.map((p) => normalizeToWorkspaceRel(normRoots, p)).filter(Boolean)
    : [];
  const outsideWritePaths = normalizedWritePaths.length > 0
    ? rawDiff.changedFiles
        .filter((f) => !normalizedWritePaths.some((wp) => pathsOverlap(wp, f.path)))
        .map((f) => f.path)
    : [];

  const unchangedCitedFiles = declared.filter((f) => !changedKeys.has(pathKey(f)));

  const totalAddedLines = rawDiff.changedFiles.reduce((s, f) => s + (f.addedLines || 0), 0);
  const totalRemovedLines = rawDiff.changedFiles.reduce((s, f) => s + (f.removedLines || 0), 0);

  const audit = {
    mode: latest.mode,
    baselineId: baseline.id,
    currentId: latest.id,
    at: latest.at,
    totalChangedFiles: rawDiff.changedFiles.length,
    changedFiles: rawDiff.changedFiles.slice(0, MAX_DIFF_FILES_REPORTED),
    truncatedFiles: rawDiff.changedFiles.length > MAX_DIFF_FILES_REPORTED,
    totalAddedLines,
    totalRemovedLines,
    totalDiffLines: totalAddedLines + totalRemovedLines,
    declaredCount: declared.length,
    undeclaredFiles: undeclaredFiles.slice(0, 30),
    outsideWritePaths: outsideWritePaths.slice(0, 30),
    unchangedCitedFiles: unchangedCitedFiles.slice(0, 20),
    ...(latest.skippedToolCache > 0 ? { ignoredToolCacheCount: latest.skippedToolCache } : {}),
  };

  return {
    ok: true,
    audit,
    allChangedFiles: rawDiff.changedFiles,
    currentSnapshot: latest,
    unifiedDiff: rawDiff.unifiedDiff,
    truncated: Boolean(baseline?.truncated || latest?.truncated),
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
    const norm = toPosix(file).replace(/^\.\//u, "");
    const sections = text.split(/(?=^diff --git )/mu);
    const matched = sections.filter((sec) => {
      const firstLine = sec.split(/\r?\n/u, 1)[0] ?? "";
      const m = firstLine.match(/^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/u);
      if (m) return toPosix(m[1]) === norm || toPosix(m[2]) === norm;
      return firstLine === `diff --git a/${norm} b/${norm}`;
    });
    text = matched.join("");
  }
  return {
    ok: true,
    mode: res.audit.mode,
    changedFiles: res.audit.changedFiles,
    undeclaredFiles: res.audit.undeclaredFiles,
    diff: text.slice(0, 24_000),
    truncated: text.length > 24_000,
  };
}

/* ------------------------------------------------------------------ *
 * 5. 按差异文件精准回滚（零全量 checkout，绝不刷无关文件 mtime）
 * ------------------------------------------------------------------ */

async function readFileFromGitTree(repoRoot, treeSha, gitRel) {
  const res = await runGitExec(repoRoot, ["cat-file", "-p", `${treeSha}:${gitRel}`], { encoding: "buffer" });
  return res.ok ? res.stdout : null;
}

/**
 * 将工作区精准回滚到 `targetSnapshot`（仅还原 target..current 之间发生变更的文件）。
 *
 * 保护守则：
 *   1. `dryRun: true` 只返回将丢弃/恢复的文件清单（供 Calm UI 5 秒预览），不写磁盘；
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
  const nowSnap = await captureWorkspaceSnapshot({ workspaceRoot, stateDir, taskId });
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
    } else if (currentSnapshot.truncated === true || nowSnap.truncated === true) {
      externalCheckBlocked = {
        reason: "external-check-snapshot-truncated",
        message: "阶段结束或当前工作区快照已截断，无法可靠核对外部人工修改，已中止回滚；确认覆盖请加 force",
      };
    } else {
      const drift = await computeStageDiffAudit({
        workspaceRoot,
        stateDir,
        taskId,
        baseline: currentSnapshot,
        current: nowSnap,
      });
      if (!drift.ok || drift.truncated === true) {
        externalCheckBlocked = {
          reason: "external-check-failed",
          message: "无法完成外部修改核对（差异计算失败或快照截断），已中止回滚；确认覆盖请加 force",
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

  // 使用全量未截断 allChangedFiles，彻底杜绝 >50 文件时的静默半回滚
  const fullChanges = delta.allChangedFiles;
  const toRestore = fullChanges.filter((f) => f.status === "modified" || f.status === "deleted").map((f) => f.path);
  const toDelete = fullChanges.filter((f) => f.status === "added").map((f) => f.path);

  // 预检所有待恢复文件的快照内容完整性（非 Git 模式下 >512 KiB 文件或丢失 blob 绝不能静默跳过后报 ok:true）
  const restorePayloads = new Map();
  const missingBackups = [];
  if (targetSnapshot.mode === "git") {
    const repoRoot = targetSnapshot.repoRoot;
    const relSubdir = targetSnapshot.relSubdir || "";
    for (const rel of toRestore) {
      const gitRel = relSubdir ? `${relSubdir}/${rel}` : rel;
      const bytes = await readFileFromGitTree(repoRoot, targetSnapshot.treeSha, gitRel);
      if (bytes === null) missingBackups.push(rel);
      else if (!dryRun) restorePayloads.set(rel, bytes);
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
      else if (!dryRun) restorePayloads.set(rel, bytes);
    }
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      mode: targetSnapshot.mode,
      targetSnapshotId: targetSnapshot.id,
      toRestore,
      toDelete,
      externalConflicts,
      missingBackups,
      truncated: snapshotTruncated,
      ...(externalCheckBlocked ? { externalCheckWarning: externalCheckBlocked.message } : {}),
      totalAffected: toRestore.length + toDelete.length,
    };
  }

  // 任一快照被截断时清单不完整，不能据此判定文件“新增”并删除，写盘前无条件中止自动回滚
  if (snapshotTruncated) {
    return {
      ok: false,
      reason: "rollback-snapshot-truncated",
      message: "目标或当前非 Git 快照因超过文件数上限被截断，清单不完整无法安全判定新增/删除文件，已中止自动回滚且未改动磁盘",
      truncated: true,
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

  if (missingBackups.length > 0) {
    return {
      ok: false,
      reason: "rollback-incomplete-backup",
      message: `以下 ${missingBackups.length} 个待恢复文件缺少可读快照内容（例如非 Git 工作区中超过 512 KiB 的未备份文件），已中止回滚且未改动磁盘：${missingBackups.slice(0, 5).join("、")}`,
      missingBackups,
      skippedFiles: missingBackups,
      toRestore,
      toDelete,
    };
  }

  const restoredFiles = [];
  const deletedFiles = [];
  const skippedFiles = [];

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

  for (const rel of toRestore) {
    const abs = safeTargets.get(rel);
    const bytes = restorePayloads.get(rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, bytes);
    restoredFiles.push(rel);
  }
  const failedDeletes = [];
  for (const rel of toDelete) {
    const abs = safeTargets.get(rel);
    const delRes = await safeUnlinkRetry(abs);
    if (delRes.ok) deletedFiles.push(rel);
    else failedDeletes.push({ path: rel, error: delRes.error, code: delRes.code });
  }
  if (failedDeletes.length > 0) {
    return {
      ok: false,
      dryRun: false,
      mode: targetSnapshot.mode,
      targetSnapshotId: targetSnapshot.id,
      reason: "rollback-delete-failed",
      message: `回滚未能删除 ${failedDeletes.length} 个新建文件（${failedDeletes.slice(0, 5).map((d) => d.path).join("、")}），磁盘仍残留部分文件`,
      restoredFiles,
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
