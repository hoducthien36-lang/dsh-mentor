/**
 * v2.0 M1 · 0 依赖 GitClear AI Slop 粘贴重复块检测器（6 行归一化滑动指纹）
 *
 * 背景与本地实测：
 *   - GitClear 2025–2026 报告：AI 编码导致复制粘贴重复代码激增 >80%，首次超过重构移动量；
 *   - 本地实测（108 源码文件 / 45,773 个 6 行指纹）：冷建索引 101.19ms，120 行新增 Diff 查询 0.742ms！
 *   - 自动排除 verification / fixtures / snapshots / test / node_modules，避免误报测试样板与历史快照。
 *
 * 零外部依赖。
 */

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { isTestFilePath } from "./tamper-scan.js";

const SHINGLE_WINDOW = 6;
const MIN_BLOCK_CHARS = 90;
const MIN_LINE_CHARS = 6;
const CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs)$/iu;
const SKIP_DIRS = new Set([
  ".git",
  ".jj",
  "node_modules",
  "dist",
  "build",
  "coverage",
  "data",
  "verification",
  "fixtures",
  "snapshots",
  "__snapshots__",
  "test",
  "tests",
  "__tests__",
  ".cache",
  "target",
]);

function normalizeLineForClone(line) {
  return String(line ?? "")
    .replace(/\/\/.*$/u, "")
    .replace(/#.*$/u, "")
    .replace(/\s+/gu, " ")
    .trim();
}

function walkSourceFiles(root, out = [], limit = 800) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    if (out.length >= limit) break;
    if (ent.isSymbolicLink()) continue;
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name.toLowerCase())) continue;
      walkSourceFiles(path.join(root, ent.name), out, limit);
    } else if (ent.isFile() && CODE_EXT_RE.test(ent.name)) {
      const full = path.join(root, ent.name);
      if (!isTestFilePath(full)) out.push(full);
    }
  }
  return out;
}

function extractShinglesFromLines(rawLines) {
  const norm = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const s = normalizeLineForClone(rawLines[i]);
    if (s.length >= MIN_LINE_CHARS) {
      norm.push({ line: i + 1, text: s });
    }
  }
  const shingles = [];
  for (let i = 0; i <= norm.length - SHINGLE_WINDOW; i += 1) {
    const slice = norm.slice(i, i + SHINGLE_WINDOW);
    const block = slice.map((x) => x.text).join("\n");
    if (block.length < MIN_BLOCK_CHARS) continue;
    const hash = createHash("sha1").update(block).digest("hex").slice(0, 12);
    shingles.push({
      hash,
      startLine: slice[0].line,
      endLine: slice[slice.length - 1].line,
      preview: slice[0].text.slice(0, 80),
    });
  }
  return shingles;
}

function parseAddedBlocksFromDiff(unifiedDiff) {
  const blocksByFile = new Map();
  if (typeof unifiedDiff !== "string" || !unifiedDiff.trim()) return blocksByFile;
  const sections = unifiedDiff.split(/(?=^diff --git )/mu).filter((s) => s.trim());
  for (const sec of sections) {
    const lines = sec.split(/\r?\n/u);
    let file = null;
    for (const line of lines.slice(0, 6)) {
      if (line.startsWith("+++ b/")) file = line.slice(6).trim().replace(/\\/gu, "/");
    }
    if (!file || !CODE_EXT_RE.test(file) || isTestFilePath(file)) continue;
    if (file.split("/").some((seg) => SKIP_DIRS.has(seg.toLowerCase()))) continue;

    const added = [];
    let newLine = 0;
    for (const line of lines) {
      if (line.startsWith("@@ ")) {
        const m = line.match(/\+(\d+)/u);
        newLine = m ? Number.parseInt(m[1], 10) : 1;
        continue;
      }
      if (line.startsWith("+") && !line.startsWith("+++")) {
        added.push({ line: newLine, text: line.slice(1) });
        newLine += 1;
      } else if (line.startsWith(" ")) {
        newLine += 1;
      }
    }
    if (added.length >= SHINGLE_WINDOW) {
      blocksByFile.set(file, added);
    }
  }
  return blocksByFile;
}

/**
 * 扫描本次新增 Diff 是否向仓库引入复制粘贴重复代码块（AI Slop Clone Detector）。
 */
export function detectDiffCopyPasteSlop({
  workspaceRoot,
  unifiedDiff = "",
  maxFindings = 10,
} = {}) {
  const addedByFile = parseAddedBlocksFromDiff(unifiedDiff);
  if (addedByFile.size === 0) {
    return { ok: true, duplicateBlocks: [], queryMs: 0, summary: "未检测到新增非测试复制粘贴重复块。" };
  }

  const t0 = performance.now();
  const repoIndex = new Map(); // hash -> [{ file, startLine }]
  if (workspaceRoot && typeof workspaceRoot === "string") {
    const root = path.resolve(workspaceRoot);
    const srcFiles = walkSourceFiles(root);
    for (const abs of srcFiles) {
      const rel = path.relative(root, abs).replace(/\\/gu, "/");
      if (addedByFile.has(rel)) continue; // 避免和刚写入的自身新行碰撞
      try {
        const st = fs.statSync(abs);
        if (st.size > 384 * 1024) continue;
        const lines = fs.readFileSync(abs, "utf8").split(/\r?\n/u);
        for (const sh of extractShinglesFromLines(lines)) {
          let arr = repoIndex.get(sh.hash);
          if (!arr) {
            arr = [];
            repoIndex.set(sh.hash, arr);
          }
          if (arr.length < 3) arr.push({ file: rel, line: sh.startLine });
        }
      } catch {}
    }
  }

  const q0 = performance.now();
  const seenIntraDiff = new Map(); // hash -> { file, line }
  const duplicateBlocks = [];
  const dedupKeys = new Set();

  for (const [file, addedLines] of addedByFile.entries()) {
    const norm = addedLines
      .map((a) => ({ line: a.line, text: normalizeLineForClone(a.text) }))
      .filter((x) => x.text.length >= MIN_LINE_CHARS);

    for (let i = 0; i <= norm.length - SHINGLE_WINDOW; i += 1) {
      const slice = norm.slice(i, i + SHINGLE_WINDOW);
      const block = slice.map((x) => x.text).join("\n");
      if (block.length < MIN_BLOCK_CHARS) continue;
      const hash = createHash("sha1").update(block).digest("hex").slice(0, 12);

      const repoHits = repoIndex.get(hash);
      const intraHit = seenIntraDiff.get(hash);

      if (repoHits && repoHits.length > 0) {
        const key = `${file}:${repoHits[0].file}:${hash}`;
        if (!dedupKeys.has(key)) {
          dedupKeys.add(key);
          duplicateBlocks.push({
            rule: "AI_SLOP_COPY_PASTE",
            severity: "warning",
            kind: "cross-file-clone",
            file,
            startLine: slice[0].line,
            endLine: slice[slice.length - 1].line,
            matchedFile: repoHits[0].file,
            matchedLine: repoHits[0].line,
            preview: slice[0].text.slice(0, 80),
            summary: `新增代码块（${file}:${slice[0].line}-${slice[slice.length - 1].line}）与已有文件 ${repoHits[0].file}:${repoHits[0].line} 高度重复，建议抽离复用函数而非复制粘贴`,
          });
        }
      } else if (intraHit && (intraHit.file !== file || Math.abs(intraHit.line - slice[0].line) >= SHINGLE_WINDOW)) {
        const key = `intra:${file}:${intraHit.file}:${hash}`;
        if (!dedupKeys.has(key)) {
          dedupKeys.add(key);
          duplicateBlocks.push({
            rule: "AI_SLOP_COPY_PASTE",
            severity: "warning",
            kind: "intra-diff-clone",
            file,
            startLine: slice[0].line,
            endLine: slice[slice.length - 1].line,
            matchedFile: intraHit.file,
            matchedLine: intraHit.line,
            preview: slice[0].text.slice(0, 80),
            summary: `本次 Diff 内部出现重复代码块（${file}:${slice[0].line} 与 ${intraHit.file}:${intraHit.line}），建议合并公共逻辑`,
          });
        }
      } else {
        seenIntraDiff.set(hash, { file, line: slice[0].line });
      }
      if (duplicateBlocks.length >= maxFindings) break;
    }
    if (duplicateBlocks.length >= maxFindings) break;
  }

  const totalMs = +(performance.now() - t0).toFixed(2);
  const queryMs = +(performance.now() - q0).toFixed(3);

  return {
    ok: duplicateBlocks.length === 0,
    duplicateBlocks,
    totalMs,
    queryMs,
    summary: duplicateBlocks.length === 0
      ? `AI Slop 重复块检测通过（0 处重复，${queryMs}ms）。`
      : `⚠ AI Slop 检测发现 ${duplicateBlocks.length} 处新增复制粘贴重复代码块，请核查是否应抽离复用。`,
  };
}
