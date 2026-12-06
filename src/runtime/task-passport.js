/**
 * 自动校验的跨会话「任务护照（Task Passport）」（v1.0，对齐 GitHub AHP 理念）。
 *
 * 将跨会话接班升级为带加密指纹与工作区漂移自检的可携带状态包：
 *   - 导出：收集任务状态快照 + 当前工作区 Git Tree SHA / 非 Git manifestDigest 指纹 +
 *     全部 evidenceFiles 的 SHA-256 指纹 + 规范 JSON 的 SHA-256 完整性校验摘要 +
 *     配置 stateDir 时的本地 HMAC-SHA256 签名（防本机伪造）；
 *   - 校验与导入：先验完整性与签名，再核对工作区与证据文件是否漂移（含非 Git manifestDigest）；
 *     严格校验 phase 合法性与 plan DAG；若导入计划含 shell prechecks 自动撤回批准并强制
 *     `requireApproval: true`（杜绝伪造护照借 prechecks RCE）；取消原会话在途运行并安全替换，
 *     不泄露旧任务残留字段、不因旧任务终态而崩溃。
 *
 * 零外部依赖；导出前自动脱敏常见凭据并排除敏感文件。
 */

import path from "node:path";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile, lstat, realpath } from "node:fs/promises";

import { captureWorkspaceSnapshot } from "./workspace-diff.js";
import { redactSecrets } from "./atif-trace.js";
import { isSensitivePath } from "../review/evidence-reader.js";
import { collectDependents, validatePlan } from "../plan/dag.js";
import { isPhase } from "../state/machine.js";
import { PHASE_WRITE_FLAG } from "./phase-writer.js";
import { loadRepoPolicy, mergeMonotonePolicy } from "./policy-cascade.js";
import { serializeFileOp, atomicWriteJson } from "./atomic-json.js";
import { canonicalJson } from "../common.js";

export const PASSPORT_SCHEMA_VERSION = "dsh-mentor-passport/1.0";
export const MAX_PASSPORT_FILE_BYTES = 4 * 1024 * 1024;
const HMAC_KEY_FILE = ".passport-hmac.key";

function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}

function safeSlug(id) {
  const clean = String(id ?? "task").replace(/[^a-zA-Z0-9._-]/gu, "_").slice(0, 64);
  const hash = sha256Hex(String(id ?? "task")).slice(0, 8);
  return `${clean || "task"}-${hash}`;
}

async function loadOrCreateLocalHmacKey(stateDir) {
  if (!stateDir) return null;
  const keyFile = path.join(stateDir, HMAC_KEY_FILE);
  try {
    const existing = (await readFile(keyFile, "utf8")).trim();
    if (existing.length >= 32) return existing;
  } catch {}
  try {
    await mkdir(stateDir, { recursive: true });
    const fresh = randomBytes(32).toString("hex");
    // flag: "wx" 互斥创建，杜绝并发首次导出覆盖密钥导致首张护照验签永久失效
    await writeFile(keyFile, fresh, { encoding: "utf8", mode: 0o600, flag: "wx" });
    return fresh;
  } catch (err) {
    if (err?.code === "EEXIST") {
      try {
        const winner = (await readFile(keyFile, "utf8")).trim();
        if (winner.length >= 32) return winner;
      } catch {}
    }
    return null;
  }
}

async function readLocalHmacKey(stateDir) {
  if (!stateDir) return null;
  try {
    const existing = (await readFile(path.join(stateDir, HMAC_KEY_FILE), "utf8")).trim();
    return existing.length >= 32 ? existing : null;
  } catch {
    return null;
  }
}

function normalizeRelToRoot(root, rawFile) {
  if (typeof rawFile !== "string" || !rawFile.trim()) return "";
  const trimmed = rawFile.trim();
  if (root && path.isAbsolute(trimmed)) {
    const rel = path.relative(path.resolve(root), path.resolve(trimmed));
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel.replace(/\\/gu, "/");
    }
  }
  return trimmed.replace(/\\/gu, "/").replace(/^\.\//u, "");
}

/**
 * 安全计算工作区内文件的 SHA-256（逐级 lstat + realpath 严防祖先符号链接/联接点逃逸与敏感文件别名绕过）。
 */
async function hashWorkspaceFileSafe(workspaceRoot, relPath) {
  if (!workspaceRoot || !relPath || typeof relPath !== "string") return null;
  const norm = normalizeRelToRoot(workspaceRoot, relPath);
  if (!norm || norm.startsWith("/") || norm.split("/").includes("..") || isSensitivePath(norm)) return null;
  try {
    const rootReal = await realpath(workspaceRoot);
    const abs = path.resolve(rootReal, norm);
    const relCheck = path.relative(rootReal, abs);
    if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) return null;
    // 逐级检查祖先目录与叶节点，拒绝任何符号链接/Windows Junction
    let cur = rootReal;
    for (const seg of relCheck.replace(/\\/gu, "/").split("/").filter(Boolean)) {
      cur = path.join(cur, seg);
      const st = await lstat(cur);
      if (st.isSymbolicLink()) return null;
    }
    const fileReal = await realpath(abs);
    const realRel = path.relative(rootReal, fileReal);
    if (!realRel || realRel.startsWith("..") || path.isAbsolute(realRel)) return null;
    if (isSensitivePath(realRel.replace(/\\/gu, "/"))) return null;
    const st = await lstat(fileReal);
    if (!st.isFile() || st.size > 2 * 1024 * 1024) return null;
    const buf = await readFile(fileReal);
    return sha256Hex(buf);
  } catch {
    return null;
  }
}

/**
 * 导出带工作区指纹、完整性摘要与本地 HMAC 签名的任务护照。
 */
export async function exportTaskPassport({
  task,
  stateDir = "",
  workspaceRoot = null,
} = {}) {
  if (!task || typeof task !== "object") {
    return { ok: false, reason: "no-task", message: "当前没有可导出护照的任务" };
  }
  const root = workspaceRoot || task.workspaceRoot || null;
  let workspaceFingerprint = null;
  if (root) {
    const snap = await captureWorkspaceSnapshot({ workspaceRoot: root, stateDir, taskId: task.id });
    if (snap.ok) {
      workspaceFingerprint = {
        ok: true,
        mode: snap.mode,
        id: snap.id,
        treeSha: snap.treeSha ?? null,
        manifestDigest: snap.manifestDigest ?? null,
        baseHead: snap.baseHead ?? null,
        fileCount: snap.fileCount ?? null,
        incomplete: Boolean(snap.incomplete),
        truncated: Boolean(snap.truncated),
        hasUnhashedFiles: Boolean(snap.hasUnhashedFiles),
        at: snap.at,
      };
    } else {
      workspaceFingerprint = {
        ok: false,
        id: null,
        reason: snap.reason || "snapshot-capture-failed",
        at: Date.now(),
      };
    }
  }

  // 收集各阶段引用过的证据文件：严格以报告绑定的验收指纹（textSha256/sha256）为准，
  // 同时单独采样导出时磁盘指纹（exportedEvidenceFingerprints），若验收后、导出前已被修改立即标记预导出漂移。
  const evidenceMap = {};
  const exportedEvidenceMap = {};
  const preExportDriftedFiles = [];
  const fileStages = {};
  for (const run of Array.isArray(task.nodeRuns) ? task.nodeRuns : []) {
    if (!run?.stageId) continue;
    for (const rep of Array.isArray(run.reports) ? run.reports : []) {
      for (const ef of Array.isArray(rep?.evidenceFiles) ? rep.evidenceFiles : []) {
        const f = ef?.file;
        if (!f || typeof f !== "string") continue;
        const norm = normalizeRelToRoot(root, f);
        if (!norm || norm.startsWith("/") || norm.includes("..")) continue;
        if (!fileStages[norm]) fileStages[norm] = [];
        if (!fileStages[norm].includes(run.stageId)) fileStages[norm].push(run.stageId);
        const acceptedHash = ef.textSha256 ?? ef.sha256 ?? null;
        if (acceptedHash) {
          // 同一文件多次上报时以后续更新报告的绑定指纹为准
          evidenceMap[norm] = acceptedHash;
        } else if (evidenceMap[norm] === undefined) {
          evidenceMap[norm] = null;
        }
      }
    }
  }
  for (const norm of Object.keys(evidenceMap)) {
    const liveHash = root ? await hashWorkspaceFileSafe(root, norm) : null;
    exportedEvidenceMap[norm] = liveHash;
    const acceptedHash = evidenceMap[norm];
    if (acceptedHash) {
      if (liveHash !== acceptedHash) {
        preExportDriftedFiles.push({
          file: norm,
          reason: liveHash === null ? "missing-or-unreadable" : "modified-before-export",
          acceptedHash: String(acceptedHash).slice(0, 12),
          exportedHash: liveHash ? liveHash.slice(0, 12) : null,
          stages: [...(fileStages[norm] ?? [])],
        });
      }
    } else if (liveHash) {
      evidenceMap[norm] = liveHash;
    }
  }

  const compactSanitizedTask = (obj) => {
    const copy = structuredClone(obj);
    if (Array.isArray(copy.nodeRuns)) {
      copy.nodeRuns = copy.nodeRuns.map((run) => {
        if (!run || !Array.isArray(run.reports)) return run;
        const lastIdx = run.reports.length - 1;
        return {
          ...run,
          reports: run.reports.map((rep, idx) => {
            if (!rep || typeof rep !== "object") return rep;
            const maxLen = idx === lastIdx ? 4000 : 800;
            return {
              ...rep,
              ...(typeof rep.evidence === "string" && rep.evidence.length > maxLen
                ? { evidence: `${rep.evidence.slice(0, maxLen)}\n…[passport compacted]` }
                : {}),
              ...(typeof rep.summary === "string" && rep.summary.length > maxLen
                ? { summary: `${rep.summary.slice(0, maxLen)}…[passport compacted]` }
                : {}),
            };
          }),
        };
      });
    }
    if (Array.isArray(copy.reviews)) {
      copy.reviews = copy.reviews.map((rev) => {
        if (!rev || typeof rev !== "object") return rev;
        return {
          ...rev,
          ...(typeof rev.summary === "string" && rev.summary.length > 2000
            ? { summary: `${rev.summary.slice(0, 2000)}…[passport compacted]` }
            : {}),
          ...(Array.isArray(rev.checks)
            ? {
                checks: rev.checks.map((c) =>
                  c && typeof c.evidence === "string" && c.evidence.length > 800
                    ? { ...c, evidence: `${c.evidence.slice(0, 800)}…[passport compacted]` }
                    : c),
              }
            : {}),
        };
      });
    }
    if (copy.lastDiffAudits && typeof copy.lastDiffAudits === "object") {
      for (const audit of Object.values(copy.lastDiffAudits)) {
        if (audit?.tamperScan && typeof audit.tamperScan.unifiedDiffExcerpt === "string") {
          audit.tamperScan.unifiedDiffExcerpt = audit.tamperScan.unifiedDiffExcerpt.slice(0, 512);
        }
      }
    }
    if (copy.lastPrechecks && typeof copy.lastPrechecks === "object") {
      for (const pre of Object.values(copy.lastPrechecks)) {
        if (Array.isArray(pre?.results)) {
          pre.results = pre.results.map((item) =>
            item && typeof item === "object"
              ? { ...item, stdoutTail: String(item.stdoutTail ?? "").slice(-200), stderrTail: String(item.stderrTail ?? "").slice(-200) }
              : item);
        }
      }
    }
    return copy;
  };

  let sanitizedTask = redactSecrets({
    id: task.id,
    objective: task.objective,
    phase: task.phase,
    ...(task.prePausePhase ? { prePausePhase: task.prePausePhase } : {}),
    ...(task.pauseReason ? { pauseReason: task.pauseReason } : {}),
    enabled: task.enabled !== false,
    planVersion: task.planVersion ?? 0,
    approvedPlanVersion: task.approvedPlanVersion ?? null,
    requireApproval: Boolean(task.requireApproval),
    workspaceRoot: root,
    workClass: task.workClass ?? null,
    rigor: task.rigor ?? null,
    criteria: task.criteria ?? [],
    requiredCriteria: task.requiredCriteria ?? null,
    stages: task.stages ?? [],
    nodeRuns: task.nodeRuns ?? [],
    reviews: task.reviews ?? [],
    findings: task.findings ?? [],
    lastPrechecks: task.lastPrechecks ?? null,
    lastDiffAudits: task.lastDiffAudits ?? null,
    ambiguityReport: task.ambiguityReport ?? null,
    clarifications: task.clarifications ?? [],
    ownershipGeneration: Number.isInteger(task.ownershipGeneration) ? task.ownershipGeneration : 1,
    sessionHistory: Array.isArray(task.sessionHistory) ? task.sessionHistory.slice(-10) : [],
    revision: task.revision ?? 1,
    createdAt: task.createdAt ?? Date.now(),
    updatedAt: task.updatedAt ?? Date.now(),
  });

  const buildSignedPassport = (taskBody, compacted = false) => {
    const payload = {
      schemaVersion: PASSPORT_SCHEMA_VERSION,
      exportedAt: Date.now(),
      taskId: task.id,
      workspaceRoot: root,
      workspaceFingerprint,
      evidenceFingerprints: evidenceMap,
      exportedEvidenceFingerprints: exportedEvidenceMap,
      ...(preExportDriftedFiles.length ? { preExportDriftedFiles } : {}),
      evidenceStages: fileStages,
      ...(compacted ? { compactedForSize: true } : {}),
      task: taskBody,
    };
    const canonical = canonicalJson(payload);
    const integrityDigest = sha256Hex(canonical);
    return { payload, canonical, integrityDigest };
  };

  const hmacKey = await loadOrCreateLocalHmacKey(stateDir);
  let compacted = false;
  let built = buildSignedPassport(sanitizedTask, false);
  let localSignature = hmacKey ? createHmac("sha256", hmacKey).update(built.canonical).digest("hex") : null;
  let passport = { ...built.payload, integrityDigest: built.integrityDigest, ...(localSignature ? { localSignature } : {}) };
  let byteSize = Buffer.byteLength(`${JSON.stringify(passport, null, 2)}\n`, "utf8");
  if (byteSize > MAX_PASSPORT_FILE_BYTES) {
    sanitizedTask = compactSanitizedTask(sanitizedTask);
    compacted = true;
    built = buildSignedPassport(sanitizedTask, true);
    localSignature = hmacKey ? createHmac("sha256", hmacKey).update(built.canonical).digest("hex") : null;
    passport = { ...built.payload, integrityDigest: built.integrityDigest, ...(localSignature ? { localSignature } : {}) };
    byteSize = Buffer.byteLength(`${JSON.stringify(passport, null, 2)}\n`, "utf8");
  }
  const overImportLimit = byteSize > MAX_PASSPORT_FILE_BYTES;
  const integrityDigest = built.integrityDigest;

  let file = null;
  if (stateDir) {
    const dir = path.join(stateDir, "passports");
    file = path.join(dir, `${safeSlug(task.id)}.passport.json`);
    await serializeFileOp(file, () => atomicWriteJson(file, passport));
  }

  return {
    ok: true,
    file,
    integrityDigest,
    signed: Boolean(localSignature),
    workspaceFingerprint,
    evidenceCount: Object.keys(evidenceMap).length,
    preExportDriftedFiles,
    byteSize,
    compacted,
    overImportLimit,
    passport,
  };
}

/**
 * 校验任务护照的完整性摘要、本地 HMAC 签名以及当前工作区/证据文件是否发生漂移。
 */
export async function verifyTaskPassport({
  passport,
  workspaceRoot = null,
  stateDir = "",
  allowUnsigned = false,
} = {}) {
  if (!passport || typeof passport !== "object" || passport.schemaVersion !== PASSPORT_SCHEMA_VERSION) {
    return {
      ok: false,
      integrityOk: false,
      reason: "invalid-passport-schema",
      message: "任务护照格式或版本不受支持",
    };
  }
  const { integrityDigest, localSignature, ...unsigned } = passport;
  const canonical = canonicalJson(unsigned);
  const expected = sha256Hex(canonical);
  if (!integrityDigest || integrityDigest !== expected) {
    return {
      ok: false,
      integrityOk: false,
      reason: "integrity-mismatch",
      message: "任务护照完整性校验失败（文件可能已损坏或被篡改），拒绝加载",
      expected,
      received: integrityDigest ?? null,
    };
  }
  let signatureVerified = false;
  if (stateDir) {
    const hmacKey = await readLocalHmacKey(stateDir);
    if (hmacKey) {
      // v2.0 M0 (B2)：本机已存在 HMAC 密钥时，剥离 localSignature 不再静默放行，并使用 timingSafeEqual 验签
      if (!localSignature) {
        if (!allowUnsigned) {
          return {
            ok: false,
            integrityOk: false,
            signed: false,
            reason: "signature-missing",
            message: "本机已启用护照 HMAC 签名，但导入护照缺少 localSignature（疑似剥离签名伪造），拒绝加载",
          };
        }
      } else {
        const expectedSig = createHmac("sha256", hmacKey).update(canonical).digest("hex");
        const sigBuf = Buffer.from(String(localSignature), "utf8");
        const expBuf = Buffer.from(expectedSig, "utf8");
        if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
          return {
            ok: false,
            integrityOk: false,
            signed: false,
            reason: "signature-mismatch",
            message: "任务护照本地 HMAC 签名校验失败（疑似伪造护照），拒绝加载",
          };
        }
        signatureVerified = true;
      }
    } else if (!allowUnsigned) {
      return {
        ok: false,
        integrityOk: false,
        signed: false,
        reason: localSignature ? "signature-unverifiable" : "signature-missing",
        message: localSignature
          ? "护照携带 localSignature 但当前 stateDir 缺少本地 HMAC 密钥，按 fail-closed 拒绝静默跳过验签"
          : "当前 stateDir 已启用安全校验但护照缺少 localSignature（未显式允许无签名导入），拒绝加载",
      };
    }
  }

  const root = workspaceRoot || passport.workspaceRoot || null;
  const driftedEvidenceFiles = [];
  const affectedStageSet = new Set();
  const evidenceStages = passport.evidenceStages && typeof passport.evidenceStages === "object"
    ? passport.evidenceStages : {};

  if (root && passport.evidenceFingerprints && typeof passport.evidenceFingerprints === "object") {
    for (const [relPath, expectedHash] of Object.entries(passport.evidenceFingerprints)) {
      if (!expectedHash) continue;
      const liveHash = await hashWorkspaceFileSafe(root, relPath);
      if (liveHash !== expectedHash) {
        driftedEvidenceFiles.push({
          file: relPath,
          reason: liveHash === null ? "missing-or-unreadable" : "content-changed",
          expectedHash: String(expectedHash).slice(0, 12),
          actualHash: liveHash ? liveHash.slice(0, 12) : null,
        });
        for (const sid of Array.isArray(evidenceStages[relPath]) ? evidenceStages[relPath] : []) {
          affectedStageSet.add(sid);
          for (const dep of collectDependents(passport.task?.stages ?? [], sid)) {
            affectedStageSet.add(dep);
          }
        }
      }
    }
  }

  let workspaceDrifted = driftedEvidenceFiles.length > 0;
  let workspaceUnverifiable = false;
  let workspaceUnverifiableReason = null;
  let currentWorkspaceFingerprint = null;
  if (passport.workspaceFingerprint?.ok === false) {
    workspaceUnverifiable = true;
    workspaceUnverifiableReason = passport.workspaceFingerprint.reason || "export-snapshot-failed";
  } else if (passport.workspaceFingerprint?.id) {
    if (!root) {
      workspaceUnverifiable = true;
      workspaceUnverifiableReason = "workspace-root-missing";
    } else {
      const snap = await captureWorkspaceSnapshot({ workspaceRoot: root, stateDir, taskId: passport.taskId });
      if (!snap.ok) {
        workspaceUnverifiable = true;
        workspaceUnverifiableReason = snap.reason || "snapshot-capture-failed";
      } else {
        currentWorkspaceFingerprint = {
          mode: snap.mode,
          id: snap.id,
          treeSha: snap.treeSha ?? null,
          manifestDigest: snap.manifestDigest ?? null,
        };
        if (snap.incomplete === true || snap.truncated === true ||
            passport.workspaceFingerprint.incomplete === true || passport.workspaceFingerprint.truncated === true) {
          workspaceUnverifiable = true;
          workspaceUnverifiableReason = "snapshot-incomplete";
        } else if (snap.hasUnhashedFiles === true || passport.workspaceFingerprint.hasUnhashedFiles === true) {
          workspaceUnverifiable = true;
          workspaceUnverifiableReason = "snapshot-has-unhashed-files";
        }
        if (passport.workspaceFingerprint.mode === "git" && snap.mode === "git") {
          if (snap.treeSha !== passport.workspaceFingerprint.treeSha) {
            workspaceDrifted = true;
          }
        } else if (passport.workspaceFingerprint.mode === "manifest" && snap.mode === "manifest") {
          if (passport.workspaceFingerprint.manifestDigest && snap.manifestDigest &&
              snap.manifestDigest !== passport.workspaceFingerprint.manifestDigest) {
            workspaceDrifted = true;
          }
        } else if (passport.workspaceFingerprint.mode !== snap.mode) {
          workspaceDrifted = true;
        }
      }
    }
  } else if (root && Object.keys(passport.evidenceFingerprints ?? {}).length === 0) {
    workspaceUnverifiable = true;
    workspaceUnverifiableReason = "export-snapshot-missing";
  }

  const affectedStages = [...affectedStageSet];
  const verifyStatus = workspaceDrifted ? "drifted" : workspaceUnverifiable ? "unverifiable" : "verified";
  return {
    ok: true,
    integrityOk: true,
    signed: signatureVerified,
    status: verifyStatus,
    taskId: passport.taskId,
    workspaceRoot: root,
    workspaceDrifted,
    workspaceUnverifiable,
    workspaceUnverifiableReason,
    driftedEvidenceFiles,
    affectedStages,
    expectedWorkspaceFingerprint: passport.workspaceFingerprint ?? null,
    currentWorkspaceFingerprint,
    summary: workspaceDrifted
      ? (driftedEvidenceFiles.length > 0
          ? `护照完整但检测到 ${driftedEvidenceFiles.length} 个已验收证据文件发生漂移（影响阶段：${affectedStages.join("、") || "全局"}）。`
          : "护照完整，工作区快照较导出时有其他改动，建议核对后再推进。")
      : workspaceUnverifiable
        ? `⚠ 护照完整但无法核对工作区快照（${workspaceUnverifiableReason}），不能确认工作区零漂移，请人工核对后再推进。`
        : "护照完整性与工作区指纹均一致，可零漂移无缝续跑。",
  };
}

/**
 * 校验并安全导入任务护照到目标会话 store（仅限人工通道调用）。
 */
export async function importTaskPassport({
  passport,
  targetStore,
  targetSessionId,
  workspaceRoot = null,
  stateDir = "",
  force = false,
  replaceActive = false,
  archiveExisting = null,
  cancelExistingRuntime = null,
} = {}) {
  if (!targetStore || typeof targetStore.set !== "function") {
    return { ok: false, reason: "invalid-store", message: "缺少目标任务存储" };
  }
  if (!targetSessionId || typeof targetSessionId !== "string") {
    return { ok: false, reason: "missing-session", message: "缺少目标会话标识" };
  }
  const verify = await verifyTaskPassport({ passport, workspaceRoot, stateDir });
  if (!verify.ok || !verify.integrityOk) {
    return verify;
  }

  const srcTask = structuredClone(passport.task);
  if (!srcTask || typeof srcTask !== "object" || !srcTask.id || !isPhase(srcTask.phase)) {
    return { ok: false, reason: "invalid-task-state", message: "护照内的任务结构或 phase 不合法，拒绝导入" };
  }
  if (Array.isArray(srcTask.stages) && srcTask.stages.length > 0) {
    const planCheck = validatePlan({ criteria: srcTask.criteria ?? [], stages: srcTask.stages });
    if (!planCheck.ok) {
      return { ok: false, reason: "invalid-task-plan", message: "护照内的计划 DAG 校验失败，拒绝导入", errors: planCheck.errors };
    }
  }

  if (verify.driftedEvidenceFiles.length > 0 && !force) {
    return {
      ok: false,
      reason: "workspace-drifted",
      message: `检测到 ${verify.driftedEvidenceFiles.length} 个已验收证据文件发生漂移（${verify.driftedEvidenceFiles.map((d) => d.file).slice(0, 5).join("、")}），已阻止盲目导入；如确认把受影响阶段重开为 rework 请加 --force`,
      verify,
    };
  }

  // 防误覆写另一活动任务：目标会话若存在不同 taskId 的未终结任务，未显式传 replaceActive=true 必须拒绝；
  // 允许替换时先归档留出恢复副本，再取消在途运行时。
  const existing = targetStore.get();
  const isDifferentTask = Boolean(existing && existing.id !== srcTask.id);
  const isExistingActive = Boolean(isDifferentTask && !["archived", "completed"].includes(existing.phase));
  if (isExistingActive && !replaceActive) {
    return {
      ok: false,
      reason: "active-task-exists",
      message: `目标会话已有进行中的另一任务（${existing.id}，phase=${existing.phase}），拒绝静默替换；如确需覆盖请显式附加 --replace`,
      existingTaskId: existing.id,
      existingPhase: existing.phase,
    };
  }

  const affectedSet = new Set(verify.affectedStages);
  const reopenedStages = [];
  const interruptedStages = [];
  const nextRuns = (Array.isArray(srcTask.nodeRuns) ? srcTask.nodeRuns : []).map((run) => {
    if (!run) return run;
    if (affectedSet.has(run.stageId) && run.status !== "pending") {
      reopenedStages.push(run.stageId);
      return {
        ...run,
        status: "rework",
        attempt: Math.max(1, (run.attempt ?? 0) + 1),
        batchId: null,
        workerSessionId: null,
        workerStatus: null,
        failedReason: "passport-evidence-drifted",
      };
    }
    // 导入会清空 workers / delegations / reviewJobs / pendingCheckpoint，
    // 必须将中断的 running / provisional / reported 阶段转为可重派 rework，绝不留下无执行者的孤儿运行态。
    if (["running", "provisional", "reported"].includes(run.status)) {
      interruptedStages.push(run.stageId);
      return {
        ...run,
        status: "rework",
        attempt: Math.max(1, (run.attempt ?? 0) + 1),
        batchId: null,
        workerSessionId: null,
        workerStatus: null,
        failedReason: run.status === "reported"
          ? "passport-import-review-interrupted"
          : "passport-import-interrupted",
      };
    }
    return run;
  });

  // 若强制导入重开了阶段或清空了在途 reviewing 检查点，区分计划审与执行审：
  // 未批准计划的 reviewing 必须退回 planning（绝不绕过审批变 active），已批准的退回 active。
  let adjustedPhase = srcTask.phase;
  const planApproved = (srcTask.approvedPlanVersion ?? null) === (srcTask.planVersion ?? 0);
  const reopenedFromCompleted = reopenedStages.length > 0 && adjustedPhase === "completed";
  if (adjustedPhase === "reviewing") {
    adjustedPhase = planApproved ? "active" : "planning";
  } else if (reopenedFromCompleted) {
    adjustedPhase = "active";
  }

  // 安全防线（v2.0 M0 B2 + Red-Team #5）：若导入护照包含自定义 shell prechecks，覆盖 active/reviewing/paused/archived
  // 全部可恢复阶段强制撤回批准并清零 prePausePhase / preArchive*，杜绝借 paused→resume 或 archived→restore 旁路触发 RCE
  const hasShellPrechecks = (srcTask.stages ?? []).some((s) => Array.isArray(s?.prechecks) && s.prechecks.length > 0) ||
    (srcTask.criteria ?? []).some((c) => typeof c?.verifyCmd === "string" && c.verifyCmd.trim().length > 0);
  const safePhase = hasShellPrechecks && ["active", "reviewing", "paused", "archived"].includes(adjustedPhase)
    ? "awaiting-approval"
    : adjustedPhase;
  const sanitizedPrePausePhase = safePhase === "paused" && srcTask.prePausePhase === "reviewing"
    ? (planApproved ? "active" : "planning")
    : undefined;
  const effectiveRoot = workspaceRoot || srcTask.workspaceRoot || null;
  const loadedPolicy = effectiveRoot ? await loadRepoPolicy(effectiveRoot).catch(() => ({ found: false, policy: null })) : { found: false, policy: null };
  const mergedRepoPolicy = loadedPolicy.found && loadedPolicy.policy
    ? mergeMonotonePolicy(srcTask.repoPolicy ?? null, loadedPolicy.policy)
    : (srcTask.repoPolicy ?? null);

  // await loadRepoPolicy 之后复核目标会话当前任务，消除异步窗口 TOCTOU；
  // 替换活动任务时归档失败必须 fail-closed 终止覆盖，绝不静默吞错丢弃原任务。
  const existingNow = targetStore.get();
  const isDifferentNow = Boolean(existingNow && existingNow.id !== srcTask.id);
  const isActiveNow = Boolean(isDifferentNow && !["archived", "completed"].includes(existingNow.phase));
  if (isActiveNow && !replaceActive) {
    return {
      ok: false,
      reason: "active-task-exists",
      message: `目标会话已有进行中的另一任务（${existingNow.id}，phase=${existingNow.phase}），拒绝静默替换；如确需覆盖请显式附加 --replace`,
      existingTaskId: existingNow.id,
      existingPhase: existingNow.phase,
    };
  }
  if (isDifferentNow && typeof archiveExisting === "function") {
    try {
      await archiveExisting(targetStore);
    } catch (archErr) {
      if (isActiveNow) {
        return {
          ok: false,
          reason: "archive-existing-failed",
          message: `替换活动任务 ${existingNow.id} 前归档原任务失败，已中止覆盖：${String(archErr?.message ?? archErr)}`,
        };
      }
    }
  }
  if (existingNow && typeof cancelExistingRuntime === "function") {
    try { await cancelExistingRuntime(targetStore, existingNow.id, "passport-replaced"); } catch {}
  }

  const nextGeneration = (Number.isInteger(srcTask.ownershipGeneration) ? srcTask.ownershipGeneration : 1) + 1;
  const now = Date.now();
  const nextHistory = [
    ...(Array.isArray(srcTask.sessionHistory) ? srcTask.sessionHistory : []),
    { at: now, sessionId: targetSessionId, generation: nextGeneration, reason: "passport-import" },
  ].slice(-12);

  const importedTask = {
    ...srcTask,
    phase: safePhase,
    ...(sanitizedPrePausePhase ? { prePausePhase: sanitizedPrePausePhase } : {}),
    ...(reopenedFromCompleted ? { completedAt: null, completionEvidence: null } : {}),
    ...(hasShellPrechecks ? {
      prePausePhase: null,
      pauseReason: null,
      pausedAt: null,
      preArchivePhase: null,
      preArchivePauseReason: null,
      preArchivePrePausePhase: null,
      untrustedPrechecks: !verify.signed,
    } : {}),
    ...(mergedRepoPolicy ? { repoPolicy: mergedRepoPolicy, ...(loadedPolicy.sha256 ? { repoPolicySha256: loadedPolicy.sha256 } : {}) } : {}),
    requireApproval: hasShellPrechecks || Boolean(mergedRepoPolicy?.requireApproval) ? true : Boolean(srcTask.requireApproval),
    approvedPlanVersion: hasShellPrechecks ? null : (srcTask.approvedPlanVersion ?? null),
    mainSessionId: targetSessionId,
    workspaceRoot: workspaceRoot || srcTask.workspaceRoot || null,
    nodeRuns: nextRuns,
    reviewJobs: [],
    delegations: [],
    workers: [],
    pendingCheckpoint: null,
    ownershipGeneration: nextGeneration,
    sessionHistory: nextHistory,
    passportImportedAt: now,
    revision: (Number.isInteger(srcTask.revision) ? srcTask.revision : 0) + 1,
    updatedAt: now,
  };

  // 安全整对象替换：携带 PHASE_WRITE_FLAG 既不触发终态非法转移崩毁，也绝不混入旧任务残留字段
  targetStore.set(importedTask, PHASE_WRITE_FLAG);

  return {
    ok: true,
    taskId: importedTask.id,
    phase: importedTask.phase,
    requireApprovalForPrechecks: hasShellPrechecks,
    ownershipGeneration: nextGeneration,
    reopenedStages: verify.affectedStages,
    interruptedStages,
    verify,
  };
}

/** 安全从磁盘读取并解析任务护照（拒绝非 .json、敏感文件、符号链接及超过 4MB 文件）。 */
export async function readPassportFile(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw new Error("缺少任务护照文件路径");
  }
  const norm = filePath.trim().replace(/\\/gu, "/");
  if (!norm.toLowerCase().endsWith(".json") || isSensitivePath(norm)) {
    throw new Error("拒绝读取非 .json 或敏感路径文件");
  }
  const st = await lstat(filePath);
  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_PASSPORT_FILE_BYTES) {
    throw new Error("拒绝读取符号链接或超过 4MB 的护照文件");
  }
  const raw = await readFile(filePath, "utf8");
  return JSON.parse(raw);
}
