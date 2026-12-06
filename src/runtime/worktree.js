/**
 * v0.4 · 并行 Git Worktree 物理隔离与顺序合并闸门
 *
 * 仅在配置 `workerIsolation: "worktree"` 时启用（默认 `"none"`，保持零侵入兼容）。
 * 设计守则（对齐三方审计共识）：
 *   1. 固定基线提交（baseHead）：派工前校验 Git 仓库与有效 HEAD；
 *   2. 物理隔离：每个写入型 worker 在独立 `.mentor-worktrees/<id>` 目录与临时分支运行；
 *   3. 顺序合并闸门：全部 worker 结束并释放句柄后，先重检 HEAD 是否漂移，再逐个
 *      `git apply --check --3way` 预检并合入主工作区；冲突即停并保留分支，零数据丢失；
 *   4. Windows 安全清理：仅用 `git worktree remove --force` + `git worktree prune`
 *      （带短重试处理句柄释放），严禁用盲目递归删除兜底。
 */

import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFile, lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { collectFilterDisableFlags, isBenignExternalCachePath } from "./workspace-diff.js";
import { isSensitivePath } from "../review/evidence-reader.js";

const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const WORKTREE_DIR_NAME = ".mentor-worktrees";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const safeSlug = (v) => String(v ?? "x").replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "x";
const normalizeRepoKey = (p) => {
  const abs = path.resolve(String(p ?? ""));
  return process.platform === "win32" ? abs.toLowerCase() : abs;
};

/** H1.2：仓库级异步 FIFO 互斥锁，彻底消除 Team 并发派发时的 .git/index.lock 与 git apply 写竞争。 */
const repoMergeMutex = new Map();

export function withRepoWorktreeLock(repoRoot, fn) {
  const key = normalizeRepoKey(repoRoot);
  const prior = repoMergeMutex.get(key) ?? Promise.resolve();
  const next = prior.then(() => fn(), () => fn());
  const tail = next.then(() => {}, () => {});
  repoMergeMutex.set(key, tail);
  tail.finally(() => {
    if (repoMergeMutex.get(key) === tail) repoMergeMutex.delete(key);
  });
  return next;
}

export function runGit(cwd, args, { timeoutMs = GIT_TIMEOUT_MS, env = null } = {}) {
  return new Promise((resolve) => {
    execFile("git", args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: GIT_MAX_BUFFER,
      windowsHide: true,
      ...(env ? { env: { ...process.env, ...env } } : {}),
    }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
        stdout: String(stdout ?? ""),
        stderr: String(stderr ?? (error && !stderr ? error.message : "")),
      });
    });
  });
}

async function unlinkSilent(filePath) {
  for (let i = 0; i < 4; i += 1) {
    try { await unlink(filePath); return; } catch (err) {
      if (err?.code === "ENOENT") return;
      await sleep(25 * (i + 1));
    }
  }
}

/** P0-1：带完整 filter/hook/fsmonitor 禁用的安全 git 执行器，杜绝不可信仓库 RCE。 */
async function runSafeGit(repoRoot, cwd, args, opts = {}) {
  const noFilterFlags = await collectFilterDisableFlags(repoRoot);
  return runGit(cwd, [...noFilterFlags, ...args], opts);
}

/** P0-1：校验结构化合并读写路径严格位于 repoRoot 内且沿途无符号链接/Windows Junction。 */
async function assertSafeRepoFile(repoRoot, relPath) {
  const norm = String(relPath ?? "").replace(/\\/gu, "/").replace(/^\.\//u, "");
  if (!norm || path.posix.isAbsolute(norm) || /^[a-zA-Z]:/u.test(norm) || norm.split("/").includes("..")) return null;
  let rootReal = path.resolve(repoRoot);
  try { rootReal = await realpath(repoRoot); } catch {}
  const abs = path.resolve(rootReal, norm);
  const relCheck = path.relative(rootReal, abs);
  if (!relCheck || relCheck === ".." || relCheck.startsWith(`..${path.sep}`) || path.isAbsolute(relCheck)) return null;
  let cur = rootReal;
  for (const seg of norm.split("/").filter(Boolean)) {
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

/**
 * H1.1：脱离式影子树快照（Detached Shadow-Base Commit）。
 *
 * 在独立临时 GIT_INDEX_FILE 中对当前工作区（包含 Wave 1..k-1 已合入但未提交的文件）
 * 生成 `git write-tree` + `git commit-tree`，**零修改用户 HEAD、分支和 .git/index**！
 * 彻底根除 Wave 2 worktree 必抛 `worktree-dirty-workspace` 及看不到 Wave 1 文件的致命 Bug。
 */
export async function captureWaveBaseCommit({ repoRoot, baseHead = null }) {
  return withRepoWorktreeLock(repoRoot, async () => {
    const headRes = await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]);
    if (!headRes.ok || !headRes.stdout.trim()) {
      return { ok: false, reason: "git-head-missing", detail: headRes.stderr.trim() };
    }
    const currentHead = headRes.stdout.trim();
    if (baseHead && currentHead !== baseHead) {
      return { ok: false, reason: "head-drifted", detail: `HEAD 已从 ${baseHead.slice(0, 8)} 漂移至 ${currentHead.slice(0, 8)}` };
    }

    const tmpIdx = path.join(tmpdir(), `mentor-wave-idx-${process.pid}-${randomBytes(6).toString("hex")}`);
    const env = {
      GIT_INDEX_FILE: tmpIdx,
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
    };
    try {
      await ensureGitExclude(repoRoot);
      const readTree = await runSafeGit(repoRoot, repoRoot, ["read-tree", currentHead], { env });
      if (!readTree.ok) {
        return { ok: false, reason: "wave-read-tree-failed", detail: readTree.stderr.trim() };
      }
      // 按过滤清单暂存非敏感、非外部缓存改动（杜绝 .env / 私钥进入对象库；已禁用全部外部过滤器与钩子）
      const addAll = await stageFilteredWorkspaceToIndex(repoRoot, repoRoot, env);
      if (!addAll.ok) {
        return { ok: false, reason: "wave-add-failed", detail: addAll.stderr.trim() };
      }
      const treeRes = await runSafeGit(repoRoot, repoRoot, ["write-tree"], { env });
      if (!treeRes.ok || !treeRes.stdout.trim()) {
        return { ok: false, reason: "wave-write-tree-failed", detail: treeRes.stderr.trim() };
      }
      const waveTreeSha = treeRes.stdout.trim();
      const headTreeRes = await runSafeGit(repoRoot, repoRoot, ["rev-parse", `${currentHead}^{tree}`]);
      if (headTreeRes.ok && headTreeRes.stdout.trim() === waveTreeSha) {
        return {
          ok: true,
          initialHead: currentHead,
          waveBaseCommit: currentHead,
          waveTreeSha,
          hasDirtyOverlay: false,
        };
      }
      const commitRes = await runSafeGit(repoRoot, repoRoot, [
        "-c", "user.name=dsh-mentor",
        "-c", "user.email=mentor@local",
        "commit-tree", waveTreeSha, "-p", currentHead, "-m", "mentor-wave-base",
      ], { env });
      if (!commitRes.ok || !commitRes.stdout.trim()) {
        return { ok: false, reason: "wave-commit-tree-failed", detail: commitRes.stderr.trim() };
      }
      return {
        ok: true,
        initialHead: currentHead,
        waveBaseCommit: commitRes.stdout.trim(),
        waveTreeSha,
        hasDirtyOverlay: true,
      };
    } finally {
      await unlinkSilent(tmpIdx);
      await unlinkSilent(`${tmpIdx}.lock`);
    }
  });
}

/** 按 porcelain -z 精准暂存非敏感、非外部工具缓存的改动，杜绝 `git add -A` 把 .env / 私钥吸入对象库。 */
async function stageFilteredWorkspaceToIndex(repoRoot, cwd, env = undefined) {
  const st = await runSafeGit(repoRoot, cwd, ["-c", "core.quotepath=false", "status", "--porcelain=v1", "-z", "-uall"], { env });
  if (!st.ok) return st;
  const tokens = st.stdout.split("\0");
  const toAdd = [];
  const toRemove = [];
  const isExcluded = (rel) => {
    const norm = String(rel ?? "").replace(/\\/gu, "/").replace(/^\.\//u, "");
    if (!norm || norm === WORKTREE_DIR_NAME || norm.startsWith(`${WORKTREE_DIR_NAME}/`)) return true;
    return isSensitivePath(norm) || isBenignExternalCachePath(norm);
  };
  for (let i = 0; i < tokens.length; i += 1) {
    const rec = tokens[i];
    if (!rec || rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    const p1 = rec.slice(3);
    const isRename = xy[0] === "R" || xy[1] === "R";
    const isCopy = xy[0] === "C" || xy[1] === "C";
    let oldPath = null;
    if (isRename || isCopy) {
      oldPath = tokens[i + 1] ?? null;
      i += 1;
    }
    if (isRename && oldPath && !isExcluded(oldPath)) toRemove.push(oldPath);
    if (isExcluded(p1)) continue;
    if (xy[0] === "D" || xy[1] === "D") toRemove.push(p1);
    else toAdd.push(p1);
  }
  const CHUNK = 64;
  for (let i = 0; i < toRemove.length; i += CHUNK) {
    const batch = toRemove.slice(i, i + CHUNK);
    const res = await runSafeGit(repoRoot, cwd, ["-c", "core.longpaths=true", "update-index", "--force-remove", "--", ...batch], { env });
    if (!res.ok) return res;
  }
  for (let i = 0; i < toAdd.length; i += CHUNK) {
    const batch = toAdd.slice(i, i + CHUNK);
    const res = await runSafeGit(repoRoot, cwd, ["-c", "core.longpaths=true", "add", "--", ...batch], { env });
    if (!res.ok) return res;
  }
  return { ok: true, stdout: "", stderr: "" };
}

/** 计算当前主工作区树哈希（不碰 .git/index），用于合并前验证期间无外部未协调修改。 */
async function computeWorkingTreeSha(repoRoot, currentHead) {
  const tmpIdx = path.join(tmpdir(), `mentor-wt-chk-${process.pid}-${randomBytes(6).toString("hex")}`);
  const env = { GIT_INDEX_FILE: tmpIdx, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };
  try {
    await ensureGitExclude(repoRoot);
    const rt = await runSafeGit(repoRoot, repoRoot, ["read-tree", currentHead], { env });
    if (!rt.ok) return null;
    const add = await stageFilteredWorkspaceToIndex(repoRoot, repoRoot, env);
    if (!add.ok) return null;
    const wt = await runSafeGit(repoRoot, repoRoot, ["write-tree"], { env });
    return wt.ok ? wt.stdout.trim() : null;
  } finally {
    await unlinkSilent(tmpIdx);
    await unlinkSilent(`${tmpIdx}.lock`);
  }
}

/** 探测工作区是否为有效 Git 仓库并固定基线 HEAD。 */
export async function probeGitWorktree(workspaceRoot) {
  if (!workspaceRoot || typeof workspaceRoot !== "string") {
    return { available: false, reason: "workspace-root-missing" };
  }
  const top = await runGit(workspaceRoot, ["rev-parse", "--show-toplevel"]);
  if (!top.ok || !top.stdout.trim()) {
    return { available: false, reason: "not-a-git-repo", detail: top.stderr.trim() };
  }
  const repoRoot = path.resolve(top.stdout.trim());
  const head = await runSafeGit(repoRoot, repoRoot, ["rev-parse", "--verify", "HEAD"]);
  if (!head.ok || !head.stdout.trim()) {
    return { available: false, reason: "git-head-missing", detail: head.stderr.trim() };
  }
  const status = await runSafeGit(repoRoot, repoRoot, ["-c", "core.quotepath=false", "status", "--porcelain"]);
  const dirtyFiles = status.ok
    ? status.stdout.split(/\r?\n/u).filter((l) => l.trim().length > 0).map((l) => l.slice(3).trim())
    : [];
  const { detectVcsCapabilities } = await import("./structural-merge.js");
  const vcs = detectVcsCapabilities(repoRoot);
  return {
    available: true,
    repoRoot,
    baseHead: head.stdout.trim(),
    dirtyFiles,
    vcs: vcs.vcs,
    hasJujutsu: vcs.hasJujutsu,
    isSparseCheckout: vcs.isSparseCheckout,
    hasMergiraf: vcs.hasMergiraf,
  };
}

/** 确保 `.mentor-worktrees/` 写入 `.git/info/exclude`，避免污染仓库 `git status`。 */
async function ensureGitExclude(repoRoot) {
  try {
    const gitDirRes = await runGit(repoRoot, ["rev-parse", "--git-common-dir"]);
    if (!gitDirRes.ok || !gitDirRes.stdout.trim()) return;
    const gitDir = path.resolve(repoRoot, gitDirRes.stdout.trim());
    const excludePath = path.join(gitDir, "info", "exclude");
    await mkdir(path.dirname(excludePath), { recursive: true });
    let existing = "";
    try { existing = await readFile(excludePath, "utf8"); } catch {}
    if (!existing.split(/\r?\n/u).some((line) => line.trim() === `${WORKTREE_DIR_NAME}/`)) {
      const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
      await appendFile(excludePath, `${prefix}${WORKTREE_DIR_NAME}/\n`, "utf8");
    }
  } catch { /* non-fatal */ }
}

/** 为单个并行 worker 创建物理隔离的 Git worktree 与临时分支（H1.4 + P0-1/P0-3：互斥锁 + 禁 filter/hook + UUID 零碰撞 + 长路径安全）。 */
export async function createWorkerWorktree({ repoRoot, batchId, stageId, attempt = 1, baseHead, waveBaseCommit = null }) {
  return withRepoWorktreeLock(repoRoot, async () => {
    await ensureGitExclude(repoRoot);
    const useTempRoot = process.platform === "win32" && path.resolve(repoRoot).length > 100;
    const worktreesBase = useTempRoot
      ? path.join(tmpdir(), "dsh-mentor-wt", createHash("sha1").update(normalizeRepoKey(repoRoot)).digest("hex").slice(0, 8))
      : path.join(repoRoot, WORKTREE_DIR_NAME);
    await mkdir(worktreesBase, { recursive: true });
    const slug = `${safeSlug(batchId)}-${safeSlug(stageId)}-a${attempt}-${randomUUID().slice(0, 8)}`;
    const worktreePath = path.join(worktreesBase, slug);
    const branch = `mentor-wt/${slug}`;
    const startPoint = waveBaseCommit || baseHead;

    const added = await runSafeGit(repoRoot, repoRoot, [
      "-c", "core.longpaths=true",
      "worktree", "add", "-b", branch, worktreePath, startPoint,
    ]);
    if (!added.ok) {
      return {
        ok: false,
        reason: "worktree-create-failed",
        detail: added.stderr.trim() || added.stdout.trim(),
      };
    }
    return {
      ok: true,
      repoRoot,
      baseHead,
      waveBaseCommit: startPoint,
      worktreePath,
      branch,
    };
  });
}

/** 采集隔离 worktree 中的全部改动并提交到临时分支（不触碰主分支；P0-1 禁用全部外部过滤器/钩子/ext-diff 并用 -z 安全解析非 ASCII 路径）。 */
export async function captureWorktreeDiff({ worktreePath, stageId, attempt = 1 }) {
  const add = await stageFilteredWorkspaceToIndex(worktreePath, worktreePath);
  if (!add.ok) {
    return { ok: false, reason: "worktree-stage-failed", detail: add.stderr.trim() };
  }
  const names = await runSafeGit(worktreePath, worktreePath, ["-c", "core.quotepath=false", "diff", "--no-ext-diff", "--no-textconv", "--cached", "--name-only", "-z"]);
  if (!names.ok) {
    return {
      ok: false,
      reason: "worktree-diff-names-failed",
      detail: names.stderr.trim() || "无法读取 worktree 已暂存改动文件列表",
      preserveWorktree: true,
    };
  }
  const changedFiles = names.stdout.split("\0").map((s) => s.trim()).filter(Boolean);
  if (!changedFiles.length) {
    return { ok: true, hasChanges: false, changedFiles: [], diffStat: "", patch: "", commitSha: null };
  }
  const statRes = await runSafeGit(worktreePath, worktreePath, ["-c", "core.quotepath=false", "diff", "--no-ext-diff", "--no-textconv", "--cached", "--stat"]);
  const patchRes = await runSafeGit(worktreePath, worktreePath, ["-c", "core.quotepath=false", "diff", "--no-ext-diff", "--no-textconv", "--cached", "--binary"]);
  if (!patchRes.ok) {
    return { ok: false, reason: "worktree-diff-failed", detail: patchRes.stderr.trim() };
  }
  const commit = await runSafeGit(worktreePath, worktreePath, [
    "-c", "user.name=dsh-mentor",
    "-c", "user.email=mentor@local",
    "commit", "--no-verify", "--no-gpg-sign", "-m", `mentor-wt: ${stageId} attempt ${attempt}`,
  ]);
  if (!commit.ok) {
    return {
      ok: false,
      reason: "worktree-commit-failed",
      detail: commit.stderr.trim() || commit.stdout.trim() || "临时分支提交失败",
      preserveWorktree: true,
    };
  }
  const rev = await runGit(worktreePath, ["rev-parse", "--verify", "HEAD"]);
  if (!rev.ok || !rev.stdout.trim()) {
    return {
      ok: false,
      reason: "worktree-rev-failed",
      detail: rev.stderr.trim() || "无法读取临时分支提交哈希",
      preserveWorktree: true,
    };
  }
  return {
    ok: true,
    hasChanges: true,
    changedFiles,
    diffStat: statRes.stdout.trim(),
    patch: patchRes.stdout,
    commitSha: rev.stdout.trim(),
  };
}

/** 检查指定 worktree 是否仍有未提交或未合入的本地改动，用于失败兜底保护。 */
export async function hasWorktreeChanges(worktreePath, baseHead, repoRoot = null) {
  const filterRoot = repoRoot || worktreePath;
  const status = await runSafeGit(filterRoot, worktreePath, ["-c", "core.quotepath=false", "status", "--porcelain=v1", "-z"]);
  if (!status.ok) return true; // fail-safe: 无法判定时视为有改动，禁止强删
  if (status.stdout.length > 0) return true;
  if (baseHead) {
    const head = await runSafeGit(filterRoot, worktreePath, ["rev-parse", "--verify", "HEAD"]);
    if (!head.ok || head.stdout.trim() !== baseHead) return true;
  }
  return false;
}

function sha256Text(text) {
  return createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

async function writeFileAtomicText(targetAbs, text) {
  const dir = path.dirname(targetAbs);
  const tmpPath = path.join(dir, `.${path.basename(targetAbs)}.mentor-tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    await writeFile(tmpPath, text, "utf8");
    await rename(tmpPath, targetAbs);
  } catch (err) {
    await unlinkSilent(tmpPath);
    throw err;
  }
}

async function applyAtomicTextBatch(items, getContent, getRollbackContent) {
  const applied = [];
  for (const item of items) {
    try {
      await writeFileAtomicText(item.safeAbs, getContent(item));
      applied.push(item);
    } catch (err) {
      const failedFile = item.rel;
      const error = String(err?.message ?? err);
      const compensatedFiles = [];
      const compensationFailures = [];
      for (const prev of [...applied].reverse()) {
        try {
          await writeFileAtomicText(prev.safeAbs, getRollbackContent(prev));
          compensatedFiles.push(prev.rel);
        } catch (compErr) {
          compensationFailures.push({ rel: prev.rel, error: String(compErr?.message ?? compErr) });
        }
      }
      return {
        ok: false,
        appliedFiles: applied.map((x) => x.rel),
        failedFile,
        error,
        compensatedFiles,
        compensationFailures,
      };
    }
  }
  return {
    ok: true,
    appliedFiles: applied.map((x) => x.rel),
    failedFile: null,
    error: null,
    compensatedFiles: [],
    compensationFailures: [],
  };
}

export async function revertStructuralMerge({ repoRoot, snapshots = [], stageId = "unknown" }) {
  if (!repoRoot || !Array.isArray(snapshots) || snapshots.length === 0) {
    return { ok: false, reason: "missing-structural-snapshots" };
  }
  return withRepoWorktreeLock(repoRoot, async () => {
    const validated = [];
    const conflictedFiles = [];
    for (const snap of snapshots) {
      if (
        !snap ||
        typeof snap.rel !== "string" ||
        typeof snap.prevText !== "string" ||
        typeof snap.postMergeSha256 !== "string" ||
        !snap.postMergeSha256
      ) {
        return { ok: false, reason: "invalid-structural-snapshot", detail: "结构化合并回滚快照缺少文件路径、原文或合并后哈希" };
      }
      const safeAbs = await assertSafeRepoFile(repoRoot, snap.rel);
      if (!safeAbs) {
        return { ok: false, reason: "unsafe-structural-revert-path", detail: `拒绝回滚越界或符号链接路径：${snap.rel}` };
      }
      let liveText = null;
      try {
        liveText = await readFile(safeAbs, "utf8");
      } catch {
        liveText = null;
      }
      if (liveText === null || sha256Text(liveText) !== snap.postMergeSha256) {
        conflictedFiles.push(snap.rel);
        continue;
      }
      validated.push({ rel: snap.rel, safeAbs, prevText: snap.prevText, liveText });
    }
    if (conflictedFiles.length > 0) {
      return {
        ok: false,
        reason: "structural-revert-conflict-modified",
        detail: `以下文件在结构化合并后已被修改，已保留现场并中止撤销：${conflictedFiles.join("、")}`,
        conflictedFiles,
      };
    }
    const batch = await applyAtomicTextBatch(
      validated,
      (item) => item.prevText,
      (item) => item.liveText,
    );
    if (!batch.ok) {
      return {
        ok: false,
        reason: "structural-revert-write-failed",
        detail: `原子撤销 ${batch.failedFile} 失败：${batch.error}`,
        failedFile: batch.failedFile,
        compensatedFiles: batch.compensatedFiles,
        compensationFailures: batch.compensationFailures,
        restoredFiles: [],
      };
    }
    return { ok: true, stageId, restoredFiles: batch.appliedFiles };
  });
}

export async function deleteWorktreeBranch({ repoRoot, branch }) {
  if (!repoRoot || !branch) return { ok: false, reason: "missing-branch" };
  return withRepoWorktreeLock(repoRoot, async () => {
    const del = await runSafeGit(repoRoot, repoRoot, ["branch", "-D", branch]);
    return { ok: del.ok, branchDeleted: del.ok, ...(del.ok ? {} : { error: del.stderr.trim() || del.stdout.trim() }) };
  });
}

/**
 * H1.3：可逆补丁气闸回滚（供 M3 推测流水线 Show 判 revise 时原子撤销单阶段补丁）。
 */
export async function revertAirlockPatch({ repoRoot, patch, stageId = "unknown" }) {
  if (!repoRoot || !patch) return { ok: false, reason: "missing-patch" };
  return withRepoWorktreeLock(repoRoot, async () => {
    const patchFile = path.join(tmpdir(), `mentor-rev-${safeSlug(stageId)}-${randomUUID().slice(0, 8)}.patch`);
    try {
      await writeFile(patchFile, patch, "utf8");
      const check = await runSafeGit(repoRoot, repoRoot, ["-c", "core.longpaths=true", "apply", "--reverse", "--check", patchFile]);
      if (!check.ok) {
        return { ok: false, reason: "reverse-patch-conflict", detail: check.stderr.trim() || "补丁已与后续改动纠缠，无法单步逆转" };
      }
      const applied = await runSafeGit(repoRoot, repoRoot, ["-c", "core.longpaths=true", "apply", "--reverse", patchFile]);
      if (!applied.ok) {
        return { ok: false, reason: "reverse-patch-failed", detail: applied.stderr.trim() };
      }
      return { ok: true, stageId };
    } finally {
      await unlinkSilent(patchFile);
    }
  });
}

/**
 * 顺序合并闸门（v2.1 M2：H1.1 影子树验证 + H1.2 仓库 FIFO 互斥锁 + H1.3 可逆补丁气闸 + 结构化合并兜底）：
 *   1. 在仓库级异步 FIFO 互斥锁内校验 HEAD === baseHead，若提供 expectedTreeSha 则额外校验期间无外部未协调修改；
 *   2. 逐个用 `git apply --check` 预检并应用补丁到主工作区（零污染）；冲突时可尝试 JSON/Import 无冲突结构化三路合并；
 *   3. 合入后记录可逆气闸元数据（airlock），任一真冲突立即中止后续合并并保留隔离分支。
 */
export async function mergeWorktreeSequential({
  repoRoot,
  baseHead,
  expectedTreeSha = null,
  allowedTreeShas = null,
  items = [],
  canMerge = null,
  enableStructuralMerge = true,
}) {
  return withRepoWorktreeLock(repoRoot, async () => {
    const results = [];
    if (typeof canMerge === "function" && !canMerge()) {
      for (const item of items) {
        results.push({
          stageId: item.stageId,
          branch: item.branch,
          status: "aborted-task-inactive",
          keepBranch: Boolean(item.hasChanges),
          detail: "任务已暂停、归档或计划变更，已停止合入并保留隔离分支",
        });
      }
      return { ok: false, reason: "task-inactive", results };
    }
    const headNow = await runSafeGit(repoRoot, repoRoot, ["rev-parse", "--verify", "HEAD"]);
    if (!headNow.ok || headNow.stdout.trim() !== baseHead) {
      for (const item of items) {
        results.push({
          stageId: item.stageId,
          branch: item.branch,
          status: "head-drifted",
          keepBranch: Boolean(item.hasChanges),
          detail: `主仓库 HEAD 已从 ${baseHead.slice(0, 8)} 漂移至 ${(headNow.stdout || "").trim().slice(0, 8) || "unknown"}，已停止自动合入并保留分支 ${item.branch}`,
        });
      }
      return { ok: false, reason: "head-drifted", results };
    }
    const extraAllowed = typeof allowedTreeShas === "function"
      ? allowedTreeShas()
      : (Array.isArray(allowedTreeShas) ? allowedTreeShas : []);
    const acceptedShas = new Set([expectedTreeSha, ...extraAllowed].filter(Boolean));
    if (acceptedShas.size > 0) {
      const liveTreeSha = await computeWorkingTreeSha(repoRoot, baseHead);
      if (!liveTreeSha || !acceptedShas.has(liveTreeSha)) {
        for (const item of items) {
          results.push({
            stageId: item.stageId,
            branch: item.branch,
            status: "workspace-drifted",
            keepBranch: Boolean(item.hasChanges),
            detail: !liveTreeSha
              ? `无法校验主工作区树哈希（fail-closed），已停止自动合入并保留分支 ${item.branch}`
              : `主工作区在波次执行期间发生外部未协调改动（树哈希 ${(expectedTreeSha || "").slice(0, 8)} → ${liveTreeSha.slice(0, 8)}），已停止自动合入并保留分支 ${item.branch}`,
          });
        }
        return { ok: false, reason: "workspace-drifted", results };
      }
    }

    let halted = false;
    let haltReason = null;
    for (const item of items) {
      if (!item.hasChanges || !item.patch) {
        results.push({ stageId: item.stageId, branch: item.branch, status: "no-changes", keepBranch: false });
        continue;
      }
      if (halted) {
        results.push({
          stageId: item.stageId,
          branch: item.branch,
          status: haltReason === "task-inactive" ? "aborted-task-inactive" : "skipped-after-conflict",
          keepBranch: true,
          detail: haltReason === "task-inactive"
            ? `任务已停止，分支 ${item.branch} 已保留`
            : `因前置阶段合并冲突而暂停合入，分支 ${item.branch} 已保留`,
        });
        continue;
      }
      if (typeof canMerge === "function" && !canMerge()) {
        halted = true;
        haltReason = "task-inactive";
        results.push({
          stageId: item.stageId,
          branch: item.branch,
          status: "aborted-task-inactive",
          keepBranch: true,
          detail: `应用补丁前检测到任务已停止，已终止合入并保留分支 ${item.branch}`,
        });
        continue;
      }
      const patchFile = path.join(tmpdir(), `mentor-wt-${safeSlug(item.stageId)}-${randomUUID().slice(0, 8)}.patch`);
      try {
        await writeFile(patchFile, item.patch, "utf8");
        const preTreeSha = await computeWorkingTreeSha(repoRoot, baseHead);
        // 必须用纯 --check（不带 --3way）：--3way 遇冲突会直接向工作区写冲突标记；
        // 纯 --check 完全只读，冲突时零污染主工作区并保留隔离分支。
        const dryRun = await runSafeGit(repoRoot, repoRoot, ["-c", "core.longpaths=true", "apply", "--check", patchFile]);
        if (!dryRun.ok) {
          // v2.1 M2：单文件 JSON / JS Import 块尝试 0 依赖结构化三路合并（仅在 0 语义冲突时写盘）
          let structuralMerged = false;
          if (enableStructuralMerge && item.commitSha && (item.changedFiles?.length ?? 0) > 0 && item.changedFiles.length <= 4) {
            const baseRef = item.waveBaseCommit || baseHead;
            const resolvedWrites = [];
            let allClean = true;
            for (const rel of item.changedFiles) {
              if (!/\.(?:json|[cm]?[jt]sx?)$/iu.test(rel)) { allClean = false; break; }
              const safeAbs = await assertSafeRepoFile(repoRoot, rel);
              if (!safeAbs) { allClean = false; break; }
              // P0-1：用 cat-file -p 替代 git show，彻底避免 textconv 触发
              const baseBlob = await runSafeGit(repoRoot, repoRoot, ["cat-file", "-p", `${baseRef}:${rel}`]);
              const theirsBlob = await runSafeGit(repoRoot, repoRoot, ["cat-file", "-p", `${item.commitSha}:${rel}`]);
              let oursText = null;
              try { oursText = await readFile(safeAbs, "utf8"); } catch { oursText = null; }
              if (!baseBlob.ok || !theirsBlob.ok || oursText === null) { allClean = false; break; }
              const { structuralThreeWayMerge } = await import("./structural-merge.js");
              const sm = structuralThreeWayMerge({
                filePath: rel,
                baseText: baseBlob.stdout,
                oursText,
                theirsText: theirsBlob.stdout,
              });
              if (!sm.ok || !sm.mergedText || (sm.conflicts?.length ?? 0) > 0) { allClean = false; break; }
              resolvedWrites.push({ rel, safeAbs, prevText: oursText, mergedText: sm.mergedText, strategy: sm.strategy });
            }
            if (allClean && resolvedWrites.length === item.changedFiles.length) {
              if (typeof canMerge === "function" && !(await Promise.resolve(canMerge(item)))) {
                halted = true;
                haltReason = "merge-aborted-stale-batch";
                results.push({ stageId: item.stageId, branch: item.branch, status: "aborted", keepBranch: true, detail: "任务已取消/修订或批次失效，终止结构化合入" });
                continue;
              }
              const batch = await applyAtomicTextBatch(
                resolvedWrites,
                (w) => w.mergedText,
                (w) => w.prevText,
              );
              if (batch.ok) {
                structuralMerged = true;
                results.push({
                  stageId: item.stageId,
                  branch: item.branch,
                  status: "merged",
                  mergeStrategy: "structural-3way",
                  keepBranch: false,
                  changedFiles: item.changedFiles ?? [],
                  airlock: {
                    stageId: item.stageId,
                    preTreeSha,
                    kind: "structural-3way",
                    reversible: true,
                    structuralSnapshots: resolvedWrites.map(({ rel, prevText, mergedText }) => ({
                      rel,
                      prevText,
                      postMergeSha256: sha256Text(mergedText),
                    })),
                  },
                });
              } else {
                halted = true;
                haltReason = "structural-merge-write-failed";
                results.push({
                  stageId: item.stageId,
                  branch: item.branch,
                  status: "structural-write-failed",
                  keepBranch: true,
                  detail: `结构化三路合并写入 ${batch.failedFile} 失败：${batch.error}`,
                  failedFile: batch.failedFile,
                  compensatedFiles: batch.compensatedFiles,
                  compensationFailures: batch.compensationFailures,
                });
                continue;
              }
            }
          }
          if (structuralMerged) continue;

          halted = true;
          haltReason = "merge-conflict";
          results.push({
            stageId: item.stageId,
            branch: item.branch,
            status: "conflict",
            keepBranch: true,
            detail: dryRun.stderr.trim() || "补丁预检冲突，已停止合入并保留隔离分支",
          });
          continue;
        }
        if (typeof canMerge === "function" && !canMerge()) {
          halted = true;
          haltReason = "task-inactive";
          results.push({
            stageId: item.stageId,
            branch: item.branch,
            status: "aborted-task-inactive",
            keepBranch: true,
            detail: `应用补丁前检测到任务已停止，已终止合入并保留分支 ${item.branch}`,
          });
          continue;
        }
        const applied = await runSafeGit(repoRoot, repoRoot, ["-c", "core.longpaths=true", "apply", patchFile]);
        if (!applied.ok) {
          halted = true;
          haltReason = "merge-conflict";
          results.push({
            stageId: item.stageId,
            branch: item.branch,
            status: "conflict",
            keepBranch: true,
            detail: applied.stderr.trim() || "补丁应用冲突，已保留隔离分支",
          });
          continue;
        }
        // H1.3：校验逆向补丁可干净回滚
        const revCheck = await runSafeGit(repoRoot, repoRoot, ["-c", "core.longpaths=true", "apply", "--reverse", "--check", patchFile]);
        results.push({
          stageId: item.stageId,
          branch: item.branch,
          status: "merged",
          mergeStrategy: "git-apply",
          keepBranch: false,
          changedFiles: item.changedFiles ?? [],
          airlock: {
            stageId: item.stageId,
            preTreeSha,
            patch: item.patch,
            reversible: revCheck.ok,
          },
        });
      } finally {
        await unlinkSilent(patchFile);
      }
    }

    const postTreeSha = !halted ? await computeWorkingTreeSha(repoRoot, baseHead) : null;
    return {
      ok: !halted,
      reason: halted ? (haltReason || "merge-conflict") : null,
      postTreeSha,
      results,
    };
  });
}

/**
 * H1.4 Windows 安全清理：仅通过 Git 原生命令卸载 worktree 与清理分支
 * （5 次指数退避 150→300→600→1200→2400ms 应对 Defender/SearchIndexer 句柄锁，绝不盲目 rm -rf）。
 */
export async function cleanupWorktree({ repoRoot, worktreePath, branch, keepBranch = false }) {
  return withRepoWorktreeLock(repoRoot, async () => {
    let removed = false;
    let lastError = "";
    const delays = [150, 300, 600, 1200, 2400];
    for (let attempt = 0; attempt < delays.length; attempt += 1) {
      const res = await runSafeGit(repoRoot, repoRoot, ["-c", "core.longpaths=true", "worktree", "remove", "--force", worktreePath]);
      if (res.ok) {
        removed = true;
        break;
      }
      lastError = res.stderr.trim() || res.stdout.trim();
      if (/is not a working tree/iu.test(lastError)) {
        removed = true;
        break;
      }
      await sleep(delays[attempt]);
    }
    await runSafeGit(repoRoot, repoRoot, ["worktree", "prune"]);

    let branchDeleted = false;
    if (!keepBranch && branch) {
      const del = await runSafeGit(repoRoot, repoRoot, ["branch", "-D", branch]);
      branchDeleted = del.ok;
    }
    return {
      ok: removed,
      branchDeleted,
      keepBranch,
      ...(!removed ? { error: lastError, orphanedPath: worktreePath } : {}),
    };
  });
}

/** H1.4：下次派发或归档时延迟回收历史残留的孤儿 worktree（仅用 git 原生命令）。 */
export async function pruneOrphanedWorktrees(repoRoot, orphanedPaths = []) {
  if (!repoRoot || !Array.isArray(orphanedPaths) || !orphanedPaths.length) {
    return { remaining: [], cleaned: [] };
  }
  const remaining = [];
  const cleaned = [];
  for (const p of orphanedPaths) {
    const res = await cleanupWorktree({ repoRoot, worktreePath: p, keepBranch: true });
    if (res.ok) cleaned.push(p);
    else remaining.push(p);
  }
  return { remaining, cleaned };
}
