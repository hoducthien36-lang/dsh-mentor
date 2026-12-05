/**
 * v2.0 M2 · 5 轮滑动窗口事件溯源 `FileHistory`（吸收 MoonshotAI kimi-code + anomalyco/opencode）
 *
 * 为什么不做逐工具调用的全仓影子 Git 提交？
 *   Cline 与 gemini-cli 实证均表明大仓库逐工具 Git 快照会严重拖慢 I/O；
 *   本模块采用 `kimi-code` 5 轮滑动窗口轻量内容寻址备份 + `opencode` 快照卫生规范：
 *     - 仅备份本轮实际被修改/创建的文件，单文件上限 2 MiB（超限标 oversize 不爆内存）；
 *     - 严格过滤 `.git` / `node_modules` 与敏感文件；
 *     - `restore()` 强制词法 + realpath 路径穿越防线与符号链接拒绝；
 *     - 超过 `maxTurns`（默认 5）自动淘汰旧轮次并 GC 无引用内容块。
 *
 * 零外部依赖。
 */

import path from "node:path";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, realpath, unlink, writeFile } from "node:fs/promises";
import { isSensitivePath } from "../review/evidence-reader.js";

export const FILE_HISTORY_TURN_WINDOW = 5;
export const MAX_SNAPSHOT_FILE_BYTES = 2 * 1024 * 1024;
const SKIP_SEGMENTS = new Set([".git", ".jj", "node_modules", ".dsh", ".mentor-worktrees"]);

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function relKey(rel) {
  return process.platform === "win32" ? String(rel ?? "").toLowerCase() : String(rel ?? "");
}

function normalizeRel(rootReal, rawFile, rawRoot = null) {
  if (typeof rawFile !== "string" || !rawFile.trim()) return null;
  let abs;
  if (path.isAbsolute(rawFile)) {
    const resolvedRaw = path.resolve(rawFile);
    if (rawRoot && rawRoot !== rootReal) {
      const relFromRawRoot = path.relative(rawRoot, resolvedRaw);
      if (relFromRawRoot && relFromRawRoot !== ".." && !relFromRawRoot.startsWith(".." + path.sep) && !path.isAbsolute(relFromRawRoot)) {
        abs = path.resolve(rootReal, relFromRawRoot);
      } else {
        abs = resolvedRaw;
      }
    } else {
      abs = resolvedRaw;
    }
  } else {
    abs = path.resolve(rootReal, rawFile);
  }
  const rel = path.relative(rootReal, abs);
  if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) return null;
  if (process.platform === "win32" && rel.includes(":")) return null;
  const posix = rel.replace(/\\/gu, "/");
  if (posix.split("/").some((s) => SKIP_SEGMENTS.has(s.toLowerCase())) || isSensitivePath(posix)) return null;
  return { abs, rel: posix };
}

async function assertNoSymlinkEscape(rootReal, absTarget) {
  const rel = path.relative(rootReal, absTarget);
  if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
    throw new Error(`路径越出工作区：${absTarget}`);
  }
  let cur = rootReal;
  for (const seg of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, seg);
    try {
      const st = await lstat(cur);
      if (st.isSymbolicLink()) throw new Error(`拒绝穿越符号链接：${seg}`);
    } catch (err) {
      if (err?.code === "ENOENT") break;
      throw err;
    }
  }
}

/**
 * 创建单任务 5 轮滑动窗口轻量文件历史账本。
 */
export function createFileHistoryLedger({
  workspaceRoot,
  maxTurns = FILE_HISTORY_TURN_WINDOW,
  maxFileBytes = MAX_SNAPSHOT_FILE_BYTES,
} = {}) {
  const root = path.resolve(workspaceRoot);
  const turns = []; // [{ turnId, at, files: [{ rel, existed, hash, size, oversize }] }]
  const blobs = new Map(); // hash -> Buffer

  function pruneDisplacedBlobs() {
    while (turns.length > maxTurns) {
      turns.shift();
    }
    const referenced = new Set();
    for (const t of turns) {
      for (const f of t.files) {
        if (f.hash) referenced.add(f.hash);
      }
    }
    for (const hash of [...blobs.keys()]) {
      if (!referenced.has(hash)) blobs.delete(hash);
    }
  }

  return {
    /** 在一轮写入前快照目标文件当前状态（存在则存 hash+blob，不存在记 existed:false 以便回退时删除）。 */
    async recordTurnSnapshot(turnId, targetFiles = []) {
      const rootReal = await realpath(root);
      const uniqueFiles = [];
      const seen = new Set();
      for (const raw of Array.isArray(targetFiles) ? targetFiles : []) {
        const norm = normalizeRel(rootReal, raw, root);
        const key = norm ? relKey(norm.rel) : "";
        if (!norm || seen.has(key)) continue;
        seen.add(key);
        uniqueFiles.push(norm);
      }

      const captured = [];
      for (const { abs, rel } of uniqueFiles) {
        try {
          await assertNoSymlinkEscape(rootReal, abs);
          const st = await lstat(abs);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          if (st.size > maxFileBytes) {
            captured.push({ rel, existed: true, hash: null, size: st.size, oversize: true });
            continue;
          }
          const buf = await readFile(abs);
          const hash = sha256(buf);
          if (!blobs.has(hash)) blobs.set(hash, buf);
          captured.push({ rel, existed: true, hash, size: buf.length, oversize: false });
        } catch (err) {
          if (err?.code === "ENOENT") {
            captured.push({ rel, existed: false, hash: null, size: 0, oversize: false });
          }
          // 符号链接或不可读路径跳过该文件，不中断整轮快照
        }
      }

      const existingIdx = turns.findIndex((t) => t.turnId === turnId);
      if (existingIdx >= 0) {
        // 同一 turnId 多次写入时合并保留每个文件最早的前置态，绝不覆盖首次快照（Windows 大小写归一）
        const seenRel = new Set(turns[existingIdx].files.map((f) => relKey(f.rel)));
        for (const item of captured) {
          const key = relKey(item.rel);
          if (!seenRel.has(key)) {
            turns[existingIdx].files.push(item);
            seenRel.add(key);
          }
        }
      } else {
        turns.push({ turnId, at: Date.now(), files: captured });
      }
      pruneDisplacedBlobs();
      return { ok: true, turnId, trackedCount: captured.length, windowSize: turns.length, blobCount: blobs.size };
    },

    /** 回滚到指定 turnId 的磁盘文件状态（逆序重放 turnId..latest，防路径穿越）。 */
    async restoreToTurn(turnId, { dryRun = false } = {}) {
      const idx = turns.findIndex((t) => t.turnId === turnId);
      if (idx < 0) {
        return { ok: false, reason: "turn-not-in-window", message: `找不到检查点 ${turnId}（可能已超出 ${maxTurns} 轮滑动窗口）` };
      }
      const rootReal = await realpath(root);
      // 合并从 turnId 到最新轮次的受影响文件，取每个文件在 [idx..] 中最早记录的前置态（Windows 大小写归一）
      const restorePlan = new Map();
      for (let i = idx; i < turns.length; i += 1) {
        for (const f of turns[i].files) {
          const key = relKey(f.rel);
          if (!restorePlan.has(key)) restorePlan.set(key, f);
        }
      }

      const restoredFiles = [];
      const deletedFiles = [];
      const skippedOversize = [];

      for (const rec of restorePlan.values()) {
        const rel = rec.rel;
        const abs = path.resolve(rootReal, rel);
        await assertNoSymlinkEscape(rootReal, abs);
        if (rec.oversize) {
          skippedOversize.push(rel);
          continue;
        }
        if (!rec.existed) {
          deletedFiles.push(rel);
          if (!dryRun) {
            try { await unlink(abs); } catch (err) { if (err?.code !== "ENOENT") throw err; }
          }
        } else {
          const buf = blobs.get(rec.hash);
          if (!buf) continue;
          restoredFiles.push(rel);
          if (!dryRun) {
            await mkdir(path.dirname(abs), { recursive: true });
            await writeFile(abs, buf);
          }
        }
      }

      if (!dryRun) {
        turns.splice(idx);
        pruneDisplacedBlobs();
      }
      return { ok: true, dryRun, turnId, restoredFiles, deletedFiles, skippedOversize };
    },

    listTurns() {
      return turns.map((t) => ({
        turnId: t.turnId,
        at: t.at,
        files: t.files.map((f) => ({ rel: f.rel, existed: f.existed, oversize: f.oversize })),
      }));
    },

    stats() {
      return { turnCount: turns.length, maxTurns, blobCount: blobs.size };
    },
  };
}
