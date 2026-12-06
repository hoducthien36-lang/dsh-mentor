/**
 * v2.0 M2 · 结构化合并（可选 mergiraf + 0 依赖 JSON/Import 语义三路合并）+ Jujutsu (.jj/) 探测
 *          + Merge Slot 互斥锁 + LbMAS 类型化黑板 + Beads 防碰撞哈希 ID / 租约 / Ephemeral Wisps
 *          + Trae-Agent 等价组多数投票多候选裁决
 *
 * 零外部依赖；所有外部工具（mergiraf / jj）均“存在则增强、缺失 0 依赖优雅降级”。
 */

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";

/* ------------------------------------------------------------------ *
 * 1. VCS & 合并驱动探测（.git / .jj Jujutsu / sparse-checkout / mergiraf）
 * ------------------------------------------------------------------ */

export function detectVcsCapabilities(workspaceRoot) {
  if (!workspaceRoot || typeof workspaceRoot !== "string") {
    return { hasGit: false, hasJujutsu: false, isSparseCheckout: false, hasMergiraf: false, vcs: "none" };
  }
  const root = path.resolve(workspaceRoot);
  const hasGit = fs.existsSync(path.join(root, ".git"));
  const hasJujutsu = fs.existsSync(path.join(root, ".jj"));
  let isSparseCheckout = false;
  if (hasGit) {
    try {
      const sp = spawnSync("git", ["config", "--bool", "core.sparseCheckout"], { cwd: root, encoding: "utf8", windowsHide: true, timeout: 1500 });
      isSparseCheckout = sp.status === 0 && sp.stdout.trim().toLowerCase() === "true";
    } catch {}
  }
  let hasMergiraf = false;
  try {
    const cmd = process.platform === "win32" ? "where" : "which";
    const res = spawnSync(cmd, ["mergiraf"], { windowsHide: true, stdio: "ignore", timeout: 1500 });
    hasMergiraf = res.status === 0;
  } catch {}
  return {
    hasGit,
    hasJujutsu,
    isSparseCheckout,
    hasMergiraf,
    vcs: hasJujutsu ? (hasGit ? "jj+git" : "jj") : (hasGit ? "git" : "none"),
  };
}

/* ------------------------------------------------------------------ *
 * 2. 0 依赖结构化三路合并（JSON 键级合并 + JS/TS Import 块并集合并）
 * ------------------------------------------------------------------ */

function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function mergeJsonObject(base, ours, theirs, keyPath = "", conflicts = []) {
  if (deepEqual(ours, theirs)) return ours;
  if (deepEqual(base, ours)) return theirs;
  if (deepEqual(base, theirs)) return ours;
  if (
    base && ours && theirs &&
    typeof base === "object" && typeof ours === "object" && typeof theirs === "object" &&
    !Array.isArray(base) && !Array.isArray(ours) && !Array.isArray(theirs)
  ) {
    const keys = new Set([...Object.keys(base), ...Object.keys(ours), ...Object.keys(theirs)]);
    const out = Object.create(null);
    const setKey = (obj, k, v) => Object.defineProperty(obj, k, { value: v, enumerable: true, writable: true, configurable: true });
    for (const k of keys) {
      const nextPath = keyPath ? `${keyPath}.${k}` : k;
      const inB = Object.prototype.hasOwnProperty.call(base, k);
      const inO = Object.prototype.hasOwnProperty.call(ours, k);
      const inT = Object.prototype.hasOwnProperty.call(theirs, k);
      if (inO && inT) {
        setKey(out, k, mergeJsonObject(inB ? base[k] : undefined, ours[k], theirs[k], nextPath, conflicts));
      } else if (inO && !inB) {
        setKey(out, k, ours[k]);
      } else if (inT && !inB) {
        setKey(out, k, theirs[k]);
      } else if (!inO && inT && deepEqual(base[k], theirs[k])) {
        // ours 删除了键且 theirs 未改 → 保留删除
      } else if (!inT && inO && deepEqual(base[k], ours[k])) {
        // theirs 删除了键且 ours 未改 → 保留删除
      } else if (!inO && !inT) {
        // 双分支收敛删除同一键 → 保留删除，不报假冲突
      } else {
        conflicts.push({ path: nextPath, ours: ours[k], theirs: theirs[k] });
        setKey(out, k, ours[k] ?? theirs[k]);
      }
    }
    return out;
  }
  conflicts.push({ path: keyPath || "<root>", ours, theirs });
  return ours;
}

/** 0 依赖 JSON 键级语义三路合并（自动化解并行修改 package.json/config.json 的相邻行假冲突）。 */
export function structuralMergeJson(baseStr, oursStr, theirsStr) {
  try {
    const base = JSON.parse(baseStr);
    const ours = JSON.parse(oursStr);
    const theirs = JSON.parse(theirsStr);
    const conflicts = [];
    const merged = mergeJsonObject(base, ours, theirs, "", conflicts);
    return {
      ok: conflicts.length === 0,
      mergedText: JSON.stringify(merged, null, 2) + "\n",
      conflicts,
    };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err), mergedText: null, conflicts: [{ path: "<parse>", error: String(err?.message ?? err) }] };
  }
}

// 仅匹配完整的单行 import / require；多行 import { ... } from ... 必须显式拒绝合并，严禁把新 import 插进花括号内部
const COMPLETE_IMPORT_LINE_RE = /^\s*(?:import\s+(?:type\s+)?[\s\S]+?\s+from\s+["'][^"']+["']\s*;?|import\s+["'][^"']+["']\s*;?|(?:const|let|var)\s+[^=]+=\s*require\([^)]+\)\s*;?)\s*$/u;
const MULTILINE_IMPORT_OPEN_RE = /^\s*import\s+(?:type\s+)?(?:[\w*$]+\s*,\s*)?\{[^}]*$/u;

/**
 * 0 依赖 JS/TS 顶部 Import 块并集语义合并：
 * 当两个分支在文件顶部各自新增不同单行 import 且正文无冲突时，自动去重合并；
 * 若顶部存在多行 import 块则安全放弃结构化合并，避免生成语法损坏代码。
 */
export function structuralMergeImports(baseStr, oursStr, theirsStr) {
  const extractImportedBindings = (importLine) => {
    const names = [];
    const m = importLine.match(/^\s*import\s+([\s\S]+?)\s+from\s+["'][^"']+["']/u);
    if (!m) return names;
    const clause = m[1].trim();
    const braceMatch = clause.match(/\{([^}]*)\}/u);
    if (braceMatch) {
      for (const part of braceMatch[1].split(",")) {
        const clean = part.trim();
        if (!clean) continue;
        const asParts = clean.split(/\s+as\s+/u);
        names.push((asParts[1] ?? asParts[0]).trim());
      }
    }
    const outsideBraces = clause.replace(/\{[^}]*\}/u, "").trim();
    for (const part of outsideBraces.split(",")) {
      const clean = part.trim();
      if (!clean) continue;
      const ns = clean.match(/^\*\s+as\s+([A-Za-z_$][\w$]*)$/u);
      if (ns) names.push(ns[1]);
      else if (/^[A-Za-z_$][\w$]*$/u.test(clean)) names.push(clean);
    }
    return names;
  };
  const splitParts = (src) => {
    const lines = String(src ?? "").split(/\r?\n/u);
    let idx = 0;
    let inBlockComment = false;
    // 先跳过顶部 shebang / 注释 / "use strict" 导语，避免真实文件直接判 body-conflict
    const prologueLines = [];
    while (idx < lines.length) {
      const trimmed = lines[idx].trim();
      if (inBlockComment) {
        prologueLines.push(lines[idx]);
        if (trimmed.includes("*/")) inBlockComment = false;
        idx += 1;
        continue;
      }
      if (trimmed === "" && prologueLines.length === 0) { idx += 1; continue; }
      if (trimmed.startsWith("#!") || trimmed.startsWith("//") || trimmed === '"use strict";' || trimmed === "'use strict';") {
        prologueLines.push(lines[idx]);
        idx += 1;
        continue;
      }
      if (trimmed.startsWith("/*")) {
        prologueLines.push(lines[idx]);
        if (!trimmed.includes("*/")) inBlockComment = true;
        idx += 1;
        continue;
      }
      break;
    }
    const importStart = idx;
    while (idx < lines.length) {
      const line = lines[idx];
      if (line.trim() === "") {
        idx += 1;
        continue;
      }
      if (MULTILINE_IMPORT_OPEN_RE.test(line)) {
        return { unsupported: true };
      }
      if (COMPLETE_IMPORT_LINE_RE.test(line)) {
        idx += 1;
        continue;
      }
      break;
    }
    const imports = lines.slice(importStart, idx).filter((l) => l.trim().length > 0);
    const body = lines.slice(idx).join("\n");
    return { unsupported: false, prologue: prologueLines.join("\n"), imports, body };
  };
  const b = splitParts(baseStr);
  const o = splitParts(oursStr);
  const t = splitParts(theirsStr);
  if (b.unsupported || o.unsupported || t.unsupported) {
    return { ok: false, reason: "multiline-import-unsupported", mergedText: null };
  }
  if (o.prologue !== t.prologue && o.prologue !== b.prologue && t.prologue !== b.prologue) {
    return { ok: false, reason: "prologue-conflict", mergedText: null };
  }
  const mergedPrologue = o.prologue === b.prologue ? t.prologue : o.prologue;

  let mergedBody;
  if (o.body === t.body) mergedBody = o.body;
  else if (o.body === b.body) mergedBody = t.body;
  else if (t.body === b.body) mergedBody = o.body;
  else return { ok: false, reason: "body-conflict", mergedText: null };

  const baseSet = new Set(b.imports);
  const oursSet = new Set(o.imports);
  const theirsSet = new Set(t.imports);
  const removedByOurs = new Set([...baseSet].filter((x) => !oursSet.has(x)));
  const removedByTheirs = new Set([...baseSet].filter((x) => !theirsSet.has(x)));
  // 若一方删掉某 import 而另一方修改了正文，可能仍引用该绑定，保守放弃自动合并
  if ((removedByOurs.size > 0 && t.body !== b.body) || (removedByTheirs.size > 0 && o.body !== b.body)) {
    return { ok: false, reason: "removed-import-with-body-change", mergedText: null };
  }

  const isSideEffectImport = (line) => /^\s*import\s+["'`][^"'`]+["'`]\s*;?\s*$/u.test(line);
  const sameSeq = (a, c) => a.length === c.length && a.every((v, idx) => v === c[idx]);
  const oursImportsUnchanged = sameSeq(o.imports, b.imports);
  const theirsImportsUnchanged = sameSeq(t.imports, b.imports);

  const mergedImports = [];
  if (oursImportsUnchanged && theirsImportsUnchanged) {
    mergedImports.push(...b.imports);
  } else if (oursImportsUnchanged) {
    // 仅 theirs 改动 import：原样保留 theirs 顺序（含前置副作用 import）
    mergedImports.push(...t.imports);
  } else if (theirsImportsUnchanged) {
    // 仅 ours 改动 import：原样保留 ours 顺序
    mergedImports.push(...o.imports);
  } else {
    // 两侧都改了 import：检查是否涉及顺序敏感操作（重排基线 import、副作用 import、或在已有基线 import 之前插入新 import）
    const retainedBase = b.imports.filter((line) => !removedByOurs.has(line) && !removedByTheirs.has(line));
    const retainedInOurs = o.imports.filter((line) => retainedBase.includes(line));
    const retainedInTheirs = t.imports.filter((line) => retainedBase.includes(line));
    if (!sameSeq(retainedInOurs, retainedBase) || !sameSeq(retainedInTheirs, retainedBase)) {
      return { ok: false, reason: "import-order-conflict", mergedText: null };
    }
    const addedByOurs = o.imports.filter((line) => !baseSet.has(line));
    const addedByTheirs = t.imports.filter((line) => !baseSet.has(line));
    const hasSideEffectChange = [...addedByOurs, ...addedByTheirs, ...removedByOurs, ...removedByTheirs].some(isSideEffectImport);
    if (hasSideEffectChange) {
      return { ok: false, reason: "import-order-conflict", mergedText: null };
    }
    // 检查任一侧是否在最后一个保留基线 import 之前插入了新 import（非尾部追加可能依赖初始化顺序）
    const hasNonAppendInsert = (seq) => {
      let lastBaseIdx = -1;
      for (let i = 0; i < seq.length; i += 1) {
        if (baseSet.has(seq[i])) lastBaseIdx = i;
      }
      if (lastBaseIdx < 0) return false;
      for (let i = 0; i < lastBaseIdx; i += 1) {
        if (!baseSet.has(seq[i])) return true;
      }
      return false;
    };
    if (hasNonAppendInsert(o.imports) || hasNonAppendInsert(t.imports)) {
      return { ok: false, reason: "import-order-conflict", mergedText: null };
    }
    const seen = new Set();
    const seenBindings = new Set();
    for (const line of [...o.imports, ...t.imports]) {
      if (seen.has(line)) continue;
      if (removedByOurs.has(line) || removedByTheirs.has(line)) continue;
      const bindings = extractImportedBindings(line);
      if (bindings.some((name) => seenBindings.has(name))) {
        return { ok: false, reason: "duplicate-import-binding", mergedText: null };
      }
      for (const name of bindings) seenBindings.add(name);
      seen.add(line);
      mergedImports.push(line);
    }
  }
  const prologuePrefix = mergedPrologue ? mergedPrologue + "\n\n" : "";
  const importPrefix = mergedImports.length ? mergedImports.join("\n") + "\n\n" : "";
  return { ok: true, mergedText: prologuePrefix + importPrefix + mergedBody, addedImports: mergedImports.length };
}

/** v2.1 M2：统一三路结构化合并分发器（JSON 走键级合并，JS/TS 走 Import 块并集合并）。 */
export function structuralThreeWayMerge({ filePath = "", baseText = "", oursText = "", theirsText = "" } = {}) {
  const norm = String(filePath ?? "").replace(/\\/gu, "/");
  if (/\.json$/iu.test(norm)) {
    const res = structuralMergeJson(baseText, oursText, theirsText);
    return { ...res, strategy: "json-3way" };
  }
  if (/\.[cm]?[jt]sx?$/iu.test(norm)) {
    const res = structuralMergeImports(baseText, oursText, theirsText);
    return { ...res, conflicts: res.ok ? [] : [{ path: norm, reason: res.reason ?? "body-conflict" }], strategy: "import-3way" };
  }
  return { ok: false, mergedText: null, conflicts: [{ path: norm, reason: "unsupported-extension" }], strategy: "none" };
}

/* ------------------------------------------------------------------ *
 * 3. Merge Slot 单例合并锁（吸收 gastownhall/beads + worktree-mgr）
 * ------------------------------------------------------------------ */

export async function acquireMergeSlot(stateDir, ownerId, { ttlMs = 30_000 } = {}) {
  const lockFile = path.join(stateDir, "merge-slot.lock.json");
  await mkdir(stateDir, { recursive: true });
  const now = Date.now();
  const payload = { ownerId, acquiredAt: now, expiresAt: now + ttlMs, pid: process.pid };

  try {
    await writeFile(lockFile, JSON.stringify(payload), { encoding: "utf8", flag: "wx" });
    return { ok: true, lockFile, ownerId };
  } catch (err) {
    if (err?.code !== "EEXIST") return { ok: false, reason: String(err?.message ?? err) };
    // 检查是否为过期或损坏陈旧锁（死进程自动回收：通过临时接管锁互斥，防止并发回收踩踏与 0 字节损坏永久死锁）
    const isFileExpiredByMtime = async (filePath, staleMs) => {
      try {
        const st = await stat(filePath);
        return now - st.mtimeMs > staleMs;
      } catch {
        return false;
      }
    };
    let existing = null;
    let lockCorruptAndExpired = false;
    try {
      existing = JSON.parse(await readFile(lockFile, "utf8"));
    } catch {
      lockCorruptAndExpired = await isFileExpiredByMtime(lockFile, ttlMs);
    }
    const lockExpired = lockCorruptAndExpired || Boolean(existing?.expiresAt && existing.expiresAt < now);
    if (lockExpired) {
      const reclaimGuard = `${lockFile}.reclaim`;
      const guardStaleMs = Math.max(ttlMs, 15_000);
      let guardAcquired = false;
      try {
        await writeFile(reclaimGuard, JSON.stringify({ ownerId, at: now }), { encoding: "utf8", flag: "wx" });
        guardAcquired = true;
      } catch (guardErr) {
        if (guardErr?.code === "EEXIST") {
          // 若上一个回收进程在 unlink(reclaimGuard) 前崩溃或留下 0 字节损坏文件，超时后自动清理防永久死锁
          let staleGuard = false;
          try {
            const oldGuard = JSON.parse(await readFile(reclaimGuard, "utf8"));
            staleGuard = !oldGuard?.at || now - Number(oldGuard.at) > guardStaleMs;
          } catch {
            staleGuard = await isFileExpiredByMtime(reclaimGuard, guardStaleMs);
          }
          if (staleGuard) {
            try {
              await unlink(reclaimGuard).catch(() => {});
              await writeFile(reclaimGuard, JSON.stringify({ ownerId, at: now }), { encoding: "utf8", flag: "wx" });
              guardAcquired = true;
            } catch {}
          }
        }
      }
      if (!guardAcquired) {
        return { ok: false, reason: "merge-slot-busy", holder: existing?.ownerId ?? "unknown", expiresAt: existing?.expiresAt ?? null };
      }
      try {
        // 再次核验原锁未被他人更新（或仍为过期损坏锁）
        let canReclaim = false;
        let latest = null;
        try {
          latest = JSON.parse(await readFile(lockFile, "utf8"));
          canReclaim = Boolean(existing && latest?.ownerId === existing.ownerId && latest?.expiresAt === existing.expiresAt && latest.expiresAt < Date.now());
        } catch {
          canReclaim = lockCorruptAndExpired || await isFileExpiredByMtime(lockFile, ttlMs);
        }
        if (canReclaim) {
          await unlink(lockFile).catch(() => {});
          await writeFile(lockFile, JSON.stringify(payload), { encoding: "utf8", flag: "wx" });
          return { ok: true, lockFile, ownerId, reclaimedFrom: existing?.ownerId ?? "corrupt-lock" };
        }
        return { ok: false, reason: "merge-slot-busy", holder: latest?.ownerId ?? "unknown", expiresAt: latest?.expiresAt ?? null };
      } catch {
        return { ok: false, reason: "merge-slot-busy" };
      } finally {
        await unlink(reclaimGuard).catch(() => {});
      }
    }
    return { ok: false, reason: "merge-slot-busy", holder: existing?.ownerId ?? "unknown", expiresAt: existing?.expiresAt ?? null };
  }
}

export async function releaseMergeSlot(stateDir, ownerId) {
  const lockFile = path.join(stateDir, "merge-slot.lock.json");
  try {
    const existing = JSON.parse(await readFile(lockFile, "utf8"));
    if (existing?.ownerId && existing.ownerId !== ownerId) {
      return { ok: false, reason: "not-owner" };
    }
    await unlink(lockFile);
    return { ok: true };
  } catch (err) {
    if (err?.code === "ENOENT") return { ok: true };
    return { ok: false, reason: String(err?.message ?? err) };
  }
}

/* ------------------------------------------------------------------ *
 * 4. Beads 防碰撞哈希 ID + LbMAS 类型化黑板 + 租约回收 + Ephemeral Wisps + Best-of-N 投票
 * ------------------------------------------------------------------ */

/** 生成防碰撞短哈希 ID（如 `bd-a1b2` 或层级子 ID `bd-a1b2.1`）。 */
export function makeHashBeadId(prefix = "bd", title = "", { parentId = null, childIndex = null, salt = "" } = {}) {
  if (parentId && Number.isInteger(childIndex) && childIndex >= 1) {
    return `${parentId}.${childIndex}`;
  }
  const digest = createHash("sha256").update(`${title}:${Date.now()}:${salt}:${Math.random()}`).digest("hex").slice(0, 6);
  return `${prefix}-${digest}`;
}

/**
 * 正式化 LbMAS 类型化黑板协调器（arXiv:2507.01701 + gastownhall/beads 租约/Wisps）。
 */
export function createBlackboard() {
  const entries = []; // { id, kind, stageId, author, ephemeral, data, at }
  const leases = new Map(); // stageId -> { workerId, claimedAt, ttlMs, expiresAt, heartbeatAt }
  const recoveryEvents = [];

  return {
    post({ kind = "fact", stageId = null, author = "main", ephemeral = false, data = null } = {}) {
      const id = makeHashBeadId(ephemeral ? "wisp" : "mol", `${kind}:${stageId}:${author}`);
      const item = { id, kind, stageId, author, ephemeral: Boolean(ephemeral), data, at: Date.now() };
      entries.push(item);
      return item;
    },
    query({ kind = null, stageId = null, includeEphemeral = true } = {}) {
      return entries.filter((e) =>
        (!kind || e.kind === kind) &&
        (!stageId || e.stageId === stageId) &&
        (includeEphemeral || !e.ephemeral),
      );
    },
    claimLease(stageId, workerId, { ttlMs = 60_000, now = Date.now() } = {}) {
      const existing = leases.get(stageId);
      if (existing && existing.workerId !== workerId && existing.expiresAt > now) {
        return { ok: false, reason: "already-claimed", holder: existing.workerId, expiresAt: existing.expiresAt };
      }
      const lease = { stageId, workerId, claimedAt: now, heartbeatAt: now, ttlMs, expiresAt: now + ttlMs };
      leases.set(stageId, lease);
      return { ok: true, lease };
    },
    heartbeatLease(stageId, workerId, { ttlMs = null, now = Date.now() } = {}) {
      const existing = leases.get(stageId);
      if (!existing || existing.workerId !== workerId) return { ok: false, reason: "lease-not-owned" };
      const nextTtl = ttlMs ?? existing.ttlMs;
      existing.heartbeatAt = now;
      existing.expiresAt = now + nextTtl;
      return { ok: true, lease: { ...existing } };
    },
    /** 2× 宽限期死 Worker 回收器（吸收 beads `bd reclaim`）。 */
    reapExpiredLeases({ now = Date.now(), graceMultiplier = 2 } = {}) {
      const reclaimed = [];
      for (const [stageId, lease] of leases.entries()) {
        const graceDeadline = lease.heartbeatAt + lease.ttlMs * graceMultiplier;
        if (now >= graceDeadline) {
          leases.delete(stageId);
          const ev = { at: now, stageId, previousWorkerId: lease.workerId, reason: "lease-expired-reclaimed" };
          recoveryEvents.push(ev);
          reclaimed.push(ev);
        }
      }
      return reclaimed;
    },
    /** 批量清理临时检查单 Wisps，保持永久审计分子账本洁净。 */
    gcEphemeralWisps() {
      const before = entries.length;
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        if (entries[i].ephemeral) entries.splice(i, 1);
      }
      return { purged: before - entries.length, remaining: entries.length };
    },
    snapshot() {
      return {
        molecules: entries.filter((e) => !e.ephemeral),
        wispsCount: entries.filter((e) => e.ephemeral).length,
        activeLeases: [...leases.values()],
        recoveryEvents: [...recoveryEvents],
      };
    },
  };
}

/**
 * Trae-Agent 风格等价组多数投票多候选补丁筛选器：
 *   1. 过滤掉未通过确定性测试（testsPassed !== true）的候选；
 *   2. 按归一化行为签名（outputSignature / normalizedDiffHash）分组统计票数；
 *   3. 优先选最大等价组，组内按改动行数最少（最小侵入）决胜。
 */
export function selectBestCandidatePatch(candidates = []) {
  const valid = (Array.isArray(candidates) ? candidates : []).filter((c) => c && c.testsPassed === true);
  if (!valid.length) {
    return { ok: false, reason: "no-passing-candidates", winner: null, groups: [] };
  }
  const groupsMap = new Map();
  for (const cand of valid) {
    const sig = cand.equivalenceKey
      || createHash("sha1").update(String(cand.normalizedOutput ?? cand.patch ?? "")).digest("hex").slice(0, 12);
    let grp = groupsMap.get(sig);
    if (!grp) {
      grp = { key: sig, members: [] };
      groupsMap.set(sig, grp);
    }
    grp.members.push(cand);
  }
  const groups = [...groupsMap.values()].sort((a, b) => b.members.length - a.members.length);
  const topGroup = groups[0];
  const winner = [...topGroup.members].sort((a, b) => (a.changedLines ?? Infinity) - (b.changedLines ?? Infinity))[0];
  return {
    ok: true,
    winner,
    winningGroupSize: topGroup.members.length,
    totalPassing: valid.length,
    groups: groups.map((g) => ({ key: g.key, count: g.members.length, ids: g.members.map((m) => m.id) })),
  };
}
