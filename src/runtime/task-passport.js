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
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile, lstat, realpath } from "node:fs/promises";

import { captureWorkspaceSnapshot } from "./workspace-diff.js";
import { redactSecrets } from "./atif-trace.js";
import { isSensitivePath } from "../review/evidence-reader.js";
import { collectDependents, validatePlan } from "../plan/dag.js";
import { PHASES, isPhase } from "../state/machine.js";
import { PHASE_WRITE_FLAG, normalizeResumeTarget, resolveArchivedRestoreTarget } from "./phase-writer.js";
import { loadRepoPolicy, mergeMonotonePolicy } from "./policy-cascade.js";
import { serializeFileOp, atomicWriteJson } from "./atomic-json.js";
import { canonicalJson } from "../common.js";
import { updateHandoffJournal, writeHandoffJournal } from "./session-stores.js";

export const PASSPORT_SCHEMA_VERSION = "dsh-mentor-passport/1.0";
export const MAX_PASSPORT_FILE_BYTES = 4 * 1024 * 1024;
const HMAC_KEY_FILE = ".passport-hmac.key";

function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}

/**
 * 12：任务内容摘要，用来识别「revision 没变但运行态被改写」的存储级变更。
 * worker-runtime 写 workers / nodeRuns / stageCheckpoints 时沿用旧 revision，
 * 只看 revision 会漏掉这类更新；这里对完整任务对象取摘要，排除纯观测字段
 * （lastPersistError 由 store-factory 在落盘失败时写入，不代表任务状态推进）。
 */
const TASK_STATE_OBSERVER_KEYS = ["lastPersistError"];
function taskStateDigest(task) {
  if (!task || typeof task !== "object") return null;
  let stable = task;
  if (TASK_STATE_OBSERVER_KEYS.some((key) => key in task)) {
    stable = { ...task };
    for (const key of TASK_STATE_OBSERVER_KEYS) delete stable[key];
  }
  try {
    return sha256Hex(canonicalJson(stable));
  } catch {
    return null;
  }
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

/** 按路径段判断是否逃出根目录/含父目录段：`report..final.md` 这类合法文件名不算 `..`。 */
function isOutsideOrParentRelative(rel) {
  if (!rel || path.isAbsolute(rel)) return true;
  return rel.replace(/\\/gu, "/").split("/").includes("..");
}

function normalizeRelToRoot(root, rawFile) {
  if (typeof rawFile !== "string" || !rawFile.trim()) return "";
  const trimmed = rawFile.trim();
  if (root && path.isAbsolute(trimmed)) {
    const rel = path.relative(path.resolve(root), path.resolve(trimmed));
    if (rel && !isOutsideOrParentRelative(rel)) {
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
  if (!norm || path.isAbsolute(norm) || norm.startsWith("/") || norm.split("/").includes("..") || isSensitivePath(norm)) return null;
  try {
    const rootReal = await realpath(workspaceRoot);
    const abs = path.resolve(rootReal, norm);
    const relCheck = path.relative(rootReal, abs);
    if (!relCheck || isOutsideOrParentRelative(relCheck)) return null;
    // 逐级检查祖先目录与叶节点，拒绝任何符号链接/Windows Junction
    let cur = rootReal;
    for (const seg of relCheck.replace(/\\/gu, "/").split("/").filter(Boolean)) {
      cur = path.join(cur, seg);
      const st = await lstat(cur);
      if (st.isSymbolicLink()) return null;
    }
    const fileReal = await realpath(abs);
    const realRel = path.relative(rootReal, fileReal);
    if (!realRel || isOutsideOrParentRelative(realRel)) return null;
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
  // P2-7：被排除的证据文件不能静默消失——记录原因，校验时计入未绑定清单，阻止把「有遗漏」误判成独立证据充分。
  const excludedEvidenceFiles = [];
  // 只有验收时就绑定在报告上的指纹（textSha256/sha256）才算「独立证据」；
  // 导出时现采的工作区哈希仅用于漂移提示，不能证明验收内容。
  const acceptedBoundFiles = new Set();
  for (const run of Array.isArray(task.nodeRuns) ? task.nodeRuns : []) {
    if (!run?.stageId) continue;
    for (const rep of Array.isArray(run.reports) ? run.reports.slice(-1) : []) {
      for (const ef of Array.isArray(rep?.evidenceFiles) ? rep.evidenceFiles : []) {
        const f = ef?.file;
        if (!f || typeof f !== "string") continue;
        const norm = normalizeRelToRoot(root, f);
        // P2-7：按路径段检查父目录段，不能用 norm.includes("..")（会误伤 report..final.md 这类合法文件名）。
        const excludedReason = !norm
          ? "empty-path"
          : (path.isAbsolute(norm) || norm.startsWith("/") || /^[A-Za-z]:\//u.test(norm))
            ? "absolute-path"
            : norm.split("/").includes("..")
              ? "parent-segment"
              : null;
        if (excludedReason) {
          const seen = excludedEvidenceFiles.find((item) => item.file === f && item.reason === excludedReason);
          if (seen) {
            if (!seen.stages.includes(run.stageId)) seen.stages.push(run.stageId);
          } else {
            excludedEvidenceFiles.push({ file: f, reason: excludedReason, stages: [run.stageId] });
          }
          continue;
        }
        if (!fileStages[norm]) fileStages[norm] = [];
        if (!fileStages[norm].includes(run.stageId)) fileStages[norm].push(run.stageId);
        const acceptedHash = ef.textSha256 ?? ef.sha256 ?? null;
        if (acceptedHash) {
          // 同一文件多次上报时以后续更新报告的绑定指纹为准
          evidenceMap[norm] = acceptedHash;
          acceptedBoundFiles.add(norm);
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
    repoPolicy: task.repoPolicy ?? null,
    preArchivePhase: task.preArchivePhase ?? null,
    preArchivePauseReason: task.preArchivePauseReason ?? null,
    preArchivePrePausePhase: task.preArchivePrePausePhase ?? null,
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
      evidenceBinding: Object.fromEntries(
        Object.keys(evidenceMap).map((file) => [file, acceptedBoundFiles.has(file) ? "accepted" : "export-sampled"]),
      ),
      exportedEvidenceFingerprints: exportedEvidenceMap,
      ...(preExportDriftedFiles.length ? { preExportDriftedFiles } : {}),
      ...(excludedEvidenceFiles.length ? { excludedEvidenceFiles } : {}),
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
  const evidenceEntries = passport.evidenceFingerprints && typeof passport.evidenceFingerprints === "object"
    ? Object.entries(passport.evidenceFingerprints) : [];
  const evidenceBinding = passport.evidenceBinding && typeof passport.evidenceBinding === "object"
    ? passport.evidenceBinding : {};
  // 独立证据 vs 仅工作区证明：只有带指纹、验收时绑定（evidenceBinding=accepted）且逐一核对一致的
  // 证据文件才构成可独立核验的证明；缺指纹或没有工作区可核对的文件计入 unverifiableEvidenceFiles，
  // 导出时现采的工作区哈希（export-sampled / 旧护照未记录绑定）只算工作区证明。
  const unverifiableEvidenceFiles = [];
  const unboundEvidenceFiles = [];
  let verifiedEvidenceFiles = 0;

  for (const [relPath, expectedHash] of evidenceEntries) {
    if (!expectedHash) {
      unverifiableEvidenceFiles.push({ file: relPath, reason: "missing-fingerprint" });
      continue;
    }
    if (!root) {
      unverifiableEvidenceFiles.push({ file: relPath, reason: "workspace-root-missing" });
      continue;
    }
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
      continue;
    }
    if (evidenceBinding[relPath] !== "accepted") {
      unboundEvidenceFiles.push({ file: relPath, reason: "not-bound-at-acceptance" });
      continue;
    }
    verifiedEvidenceFiles += 1;
  }

  // P2-7：导出阶段被排除的证据文件（父目录段/绝对路径等）同样计入未绑定清单，
  // 不能因为另一个有效文件核对通过，就把遗漏项当成「独立证据充分」。
  const excludedEvidenceFiles = Array.isArray(passport.excludedEvidenceFiles) ? passport.excludedEvidenceFiles : [];
  for (const item of excludedEvidenceFiles) {
    if (!item || typeof item.file !== "string") continue;
    unboundEvidenceFiles.push({
      file: item.file,
      reason: "excluded-from-passport",
      detail: item.reason ?? null,
      stages: Array.isArray(item.stages) ? item.stages : [],
    });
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
  } else if (root && evidenceEntries.length === 0) {
    workspaceUnverifiable = true;
    workspaceUnverifiableReason = "export-snapshot-missing";
  }
  if (!workspaceUnverifiable && unverifiableEvidenceFiles.length > 0) {
    workspaceUnverifiable = true;
    workspaceUnverifiableReason = "evidence-fingerprint-unverifiable";
  }

  const affectedStages = [...affectedStageSet];
  const verifyStatus = workspaceDrifted ? "drifted" : workspaceUnverifiable ? "unverifiable" : "verified";
  // 可由独立证据证明：至少一个验收时绑定的证据指纹逐一核对一致，且没有漂移/未绑定/无法核对的证据文件。
  // 否则只能靠工作区快照证明，completed 任务不能原样继承完成态。
  const evidenceBacked = verifiedEvidenceFiles > 0
    && driftedEvidenceFiles.length === 0
    && unverifiableEvidenceFiles.length === 0
    && unboundEvidenceFiles.length === 0;
  const proofBasis = evidenceBacked
    ? "independent-evidence"
    : workspaceDrifted
      ? "workspace-drifted"
      : workspaceUnverifiable
        ? "unverifiable"
        : "workspace-snapshot-only";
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
    evidenceBacked,
    proofBasis,
    verifiedEvidenceFiles,
    unverifiableEvidenceFiles,
    unboundEvidenceFiles,
    excludedEvidenceFiles,
    expectedWorkspaceFingerprint: passport.workspaceFingerprint ?? null,
    currentWorkspaceFingerprint,
    summary: workspaceDrifted
      ? (driftedEvidenceFiles.length > 0
          ? `护照完整但检测到 ${driftedEvidenceFiles.length} 个已验收证据文件发生漂移（影响阶段：${affectedStages.join("、") || "全局"}）。`
          : "护照完整，工作区快照较导出时有其他改动，建议核对后再推进。")
      : workspaceUnverifiable
        ? `⚠ 护照完整但无法核对工作区快照（${workspaceUnverifiableReason}），不能确认工作区零漂移，请人工核对后再推进。`
        : evidenceBacked
          ? "护照完整性与工作区指纹均一致，可零漂移无缝续跑。"
          : unboundEvidenceFiles.length > 0
            ? `⚠ 护照完整性与工作区指纹一致，但有 ${unboundEvidenceFiles.length} 个证据文件未被绑定或已被排除，不能判为独立证据充分；completed 任务不会原样保留，导入需人工复核。`
            : "⚠ 护照完整性与工作区指纹一致，但任务没有可独立核验的证据文件指纹（只能由工作区快照证明）；completed 任务不会原样保留，导入需人工复核。",
  };
}

/** 每个目标 store 串行执行导入，避免并发导入在异步等待期间互相覆盖。 */
const storeImportChains = new WeakMap();
async function serializeStoreImport(targetStore, fn) {
  const prev = storeImportChains.get(targetStore) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(() => {}, () => {});
  storeImportChains.set(targetStore, tail);
  try {
    return await run;
  } finally {
    if (storeImportChains.get(targetStore) === tail) storeImportChains.delete(targetStore);
  }
}

/**
 * P1-3：归一化取消回调的返回值。
 * 回调可返回 undefined/true（已等待取消完成）、{ cancelled: n } / { noRuntime: true } / { ok: false }。
 * 显式失败不会被当作成功；返回值无法判断时按「等待成功、取消已执行」处理（兼容既有回调）。
 */
function classifyRuntimeCancelResult(result) {
  if (result === false) return "no-runtime";
  if (result && typeof result === "object") {
    if (result.ok === false || result.error) return "cancel-failed";
    if (result.noRuntime === true || result.cancelled === 0 || result.cancelled === false) return "no-runtime";
    if (result.cancelled === true || (typeof result.cancelled === "number" && result.cancelled > 0)) return "cancelled";
  }
  return "cancelled";
}

/**
 * 写盘失败且旧运行已被取消时的兜底：把旧任务恢复成可继续的暂停状态，
 * 运行中的阶段转 rework（不留无执行者的 running 孤儿），并保留明确失败标记。
 * 原任务若是 paused/completed/archived 则保持原状态（不伪造 paused），由调用方按实际状态汇报。
 */
function buildRecoverablePausedTask(task, errorMessage) {
  if (!task || typeof task !== "object") return task;
  const now = Date.now();
  const recovered = {
    ...task,
    reviewJobs: (task.reviewJobs ?? []).map((job) =>
      job && ["queued", "running"].includes(job.status)
        ? { ...job, status: "failed", error: "passport-import-write-failed", updatedAt: now }
        : job),
    nodeRuns: (task.nodeRuns ?? []).map((run) =>
      run && run.status === "running"
        ? {
            ...run,
            status: "rework",
            attempt: (run.attempt ?? 0) + 1,
            batchId: null,
            workerSessionId: null,
            workerStatus: null,
            failedReason: "passport-import-write-failed",
          }
        : run),
    delegations: (task.delegations ?? []).map((d) =>
      d && d.status === "running" ? { ...d, status: "cancelled", reason: "passport-import-write-failed" } : d),
    updatedAt: now,
    passportImportError: { message: String(errorMessage ?? ""), at: now },
  };
  if (["paused", "archived", "completed"].includes(task.phase)) {
    return { ...recovered, revision: (task.revision ?? 0) + 1 };
  }
  return {
    ...recovered,
    phase: "paused",
    prePausePhase: task.prePausePhase && task.prePausePhase !== "paused" ? task.prePausePhase : (task.phase ?? null),
    pauseReason: "recovery-failed",
    pausedAt: now,
    revision: (task.revision ?? 0) + 1,
  };
}

/**
 * 校验并安全导入任务护照到目标会话 store（仅限人工通道调用）。
 */
export async function importTaskPassport(options = {}) {
  const targetStore = options?.targetStore;
  if (!targetStore || typeof targetStore.set !== "function") {
    return { ok: false, reason: "invalid-store", message: "缺少目标任务存储" };
  }
  const runImport = () => importTaskPassportLocked(options);
  const withTaskLock = options?.withTaskLock;
  const lockTaskId = options?.passport?.taskId ?? options?.passport?.task?.id ?? null;
  // 01 并发补口：按 taskId 的注册表级互斥。serializeStoreImport 只按目标 store 串行，
  // 跨会话并发 --replace 必须在同一把 taskId 锁内完成「查归属→停运行→归档→释放→set」，
  // 否则两个会话可能都在旧归属释放前通过查询，各自写出一份同 ID 任务。
  return serializeStoreImport(targetStore, () =>
    typeof withTaskLock === "function" && lockTaskId
      ? withTaskLock(lockTaskId, runImport)
      : runImport());
}

async function importTaskPassportLocked({
  passport,
  targetStore,
  targetSessionId,
  workspaceRoot = null,
  stateDir = "",
  force = false,
  replaceActive = false,
  archiveExisting = null,
  cancelExistingRuntime = null,
  findOtherOwners = null,
  archiveOtherOwner = null,
  releaseOtherOwner = null,
} = {}) {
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

  // 01：跨会话唯一归属。另一会话仍持有同 ID 任务时，绝不静默复制出第二份同名任务：
  // 未显式 --replace 直接拒绝；显式 --replace 才走「接班」（先停旧运行、归档可恢复副本、释放旧归属）。
  const listOtherOwners = () => {
    if (typeof findOtherOwners !== "function") return [];
    try {
      const owners = findOtherOwners(srcTask.id, targetStore);
      return Array.isArray(owners) ? owners.filter((o) => o && o.store && o.store !== targetStore) : [];
    } catch {
      return [];
    }
  };
  const describeOwners = (owners) => owners
    .map((o) => `${o.sessionId ?? "未知会话"}（phase=${o.phase ?? "?"}，revision=${o.revision ?? "?"}，generation=${o.ownershipGeneration ?? "?"}）`)
    .join("、");
  const ownerRejection = (owners) => ({
    ok: false,
    reason: "task-id-owned-by-other-session",
    message: `任务 ${srcTask.id} 仍由其他会话持有（${describeOwners(owners)}），拒绝在未确认接班的情况下复制出同 ID 的第二份任务；如确需接班请显式附加 --replace（先停止并归档原持有者副本），或先在原会话用 /mentor takeover 转移归属`,
    existingTaskId: srcTask.id,
    owners: owners.map((o) => ({
      sessionId: o.sessionId ?? null,
      phase: o.phase ?? null,
      revision: o.revision ?? null,
      ownershipGeneration: o.ownershipGeneration ?? null,
    })),
  });
  const otherOwnersAtEntry = listOtherOwners();
  if (otherOwnersAtEntry.length > 0 && !replaceActive) {
    return ownerRejection(otherOwnersAtEntry);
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
  const planApproved = (srcTask.approvedPlanVersion ?? null) === (srcTask.planVersion ?? 0);
  let adjustedPhase = srcTask.phase;
  if (adjustedPhase === PHASES.REVIEWING) {
    adjustedPhase = planApproved ? PHASES.ACTIVE : PHASES.PLANNING;
  }

  const effectiveRoot = workspaceRoot || srcTask.workspaceRoot || null;
  const loadedPolicy = effectiveRoot ? await loadRepoPolicy(effectiveRoot).catch(() => ({ found: false, policy: null })) : { found: false, policy: null };
  const mergedRepoPolicy = loadedPolicy.found && loadedPolicy.policy
    ? mergeMonotonePolicy(srcTask.repoPolicy ?? null, loadedPolicy.policy)
    : (srcTask.repoPolicy ?? null);

  // 安全防线（v2.0 M0 B2 + Red-Team #5）：若导入护照包含自定义 shell prechecks，覆盖 active/reviewing/paused/archived
  // 全部可恢复阶段强制撤回批准并清零 prePausePhase / preArchive*，杜绝借 paused→resume 或 archived→restore 旁路触发 RCE
  const hasShellPrechecks = (srcTask.stages ?? []).some((s) => Array.isArray(s?.prechecks) && s.prechecks.length > 0) ||
    (srcTask.criteria ?? []).some((c) => typeof c?.verifyCmd === "string" && c.verifyCmd.trim().length > 0);
  // P1-3：目标项目首次提高审批要求（护照任务本身未要求人工批准）时，旧批准一律作废并进入待批准；
  // paused / archived 的恢复路径同时清零，杜绝 resume / restore 绕过新审批要求。
  const policyRequiresApproval = Boolean(mergedRepoPolicy?.requireApproval);
  const approvalRevoked = hasShellPrechecks || (policyRequiresApproval && srcTask.requireApproval !== true);

  // P1-1：恢复动作走 preArchivePhase / prePausePhase，archived→paused 还会再走 preArchivePrePausePhase。
  // 完成态复核与审批/计划兜底必须作用在「实际可恢复到的阶段」，不能只检查外层 phase。
  const recordedRecoveryRaw = srcTask.phase === PHASES.ARCHIVED
    ? (srcTask.preArchivePhase === PHASES.PAUSED ? srcTask.preArchivePrePausePhase : srcTask.preArchivePhase)
    : srcTask.phase === PHASES.PAUSED
      ? srcTask.prePausePhase
      : null;
  let recoveryField = null;   // importedTask 中决定后续执行阶段的恢复字段
  let recoveryTarget = null;  // 该字段修正后的目标阶段
  if (srcTask.phase === PHASES.ARCHIVED) {
    const restored = resolveArchivedRestoreTarget(srcTask);
    if (restored === PHASES.PAUSED) {
      recoveryField = "preArchivePrePausePhase";
      recoveryTarget = normalizeResumeTarget(srcTask, srcTask.preArchivePrePausePhase);
    } else {
      recoveryField = "preArchivePhase";
      recoveryTarget = restored;
    }
  } else if (srcTask.phase === PHASES.PAUSED) {
    recoveryField = "prePausePhase";
    recoveryTarget = normalizeResumeTarget(srcTask, srcTask.prePausePhase);
  }

  // P1-4 + P1-1：completed 只有在独立证据文件指纹逐一核对一致时才可原样继承；
  // 外层 completed 与恢复链上的 completed 都要复核，不能只看外层。
  const completedTargetRecorded = adjustedPhase === PHASES.COMPLETED
    || (recoveryField !== null && !approvalRevoked && recordedRecoveryRaw === PHASES.COMPLETED);
  const completedTargetReachable = adjustedPhase === PHASES.COMPLETED
    || (recoveryField !== null && !approvalRevoked && recoveryTarget === PHASES.COMPLETED);
  const reopenedFromCompleted = reopenedStages.length > 0 && completedTargetReachable;
  if (reopenedFromCompleted) {
    if (adjustedPhase === PHASES.COMPLETED) adjustedPhase = PHASES.ACTIVE;
    if (recoveryField && recoveryTarget === PHASES.COMPLETED) recoveryTarget = PHASES.ACTIVE;
  }
  const completionUnverified = !reopenedFromCompleted && completedTargetReachable && !verify.evidenceBacked;
  if (completionUnverified && !force) {
    return {
      ok: false,
      reason: "completed-unverified",
      message: `护照内的任务处于 completed（含归档/暂停任务的恢复目标），但缺少可独立核验的证据文件指纹（证明来源：${verify.proofBasis}），不得原样继承完成态；请人工复核后附加 --force 导入，导入后会自动重开为 active 重新验收`,
      verify,
    };
  }
  if (completionUnverified) {
    if (adjustedPhase === PHASES.COMPLETED) adjustedPhase = PHASES.ACTIVE;
    if (recoveryField && recoveryTarget === PHASES.COMPLETED) recoveryTarget = PHASES.ACTIVE;
  }
  const completedStillReachable = adjustedPhase === PHASES.COMPLETED
    || (recoveryField !== null && !approvalRevoked && recoveryTarget === PHASES.COMPLETED);
  const completedDowngraded = completedTargetRecorded && !completedStillReachable;

  const recoverablePhases = ["active", "reviewing", "paused", "archived"];
  const safePhase = approvalRevoked && recoverablePhases.includes(adjustedPhase)
    ? "awaiting-approval"
    : adjustedPhase;

  // 恢复目标被复核/降级/审批修正后，同步改写 importedTask 的恢复字段（不能只改外层 phase）。
  const recoveryPatch = {};
  if (recoveryField === "preArchivePhase" && recoveryTarget !== srcTask.preArchivePhase) {
    recoveryPatch.preArchivePhase = recoveryTarget;
  } else if (recoveryField === "preArchivePrePausePhase" && recoveryTarget !== srcTask.preArchivePrePausePhase) {
    recoveryPatch.preArchivePrePausePhase = recoveryTarget;
  } else if (recoveryField === "prePausePhase" && recoveryTarget !== srcTask.prePausePhase) {
    recoveryPatch.prePausePhase = recoveryTarget;
  }

  // await loadRepoPolicy 之后复核目标会话当前任务，消除异步窗口 TOCTOU；
  // 替换活动任务时归档失败必须 fail-closed 终止覆盖，绝不静默吞错丢弃原任务。
  const existingNow = targetStore.get();
  // 12：快照必须与后续读取解耦——store.get() 可能返回被就地改写的同一对象引用；
  // 不深拷贝时 versionConflict 里 cur 与 snap 的摘要（及 revision/代数）恒等，同版本运行态变化会漏检。
  let existingSnapshot = existingNow;
  if (existingNow && typeof existingNow === "object") {
    try {
      existingSnapshot = structuredClone(existingNow);
    } catch {
      try { existingSnapshot = JSON.parse(JSON.stringify(existingNow)); } catch { existingSnapshot = existingNow; }
    }
  }
  const sameTask = existingNow && existingNow.id === srcTask.id;
  const stale = sameTask && ((existingNow.revision ?? 0) > (srcTask.revision ?? 0) ||
    (existingNow.ownershipGeneration ?? 1) > (srcTask.ownershipGeneration ?? 1));
  if (stale && (!replaceActive || typeof archiveExisting !== "function")) {
    return { ok: false, reason: "stale-passport", message: "护照早于当前进度，需显式 --replace 并备份后才能恢复" };
  }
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
  // await loadRepoPolicy 期间可能有新的同 ID 归属出现；未显式接班同样拒绝，显式接班则纳入代数计算。
  const otherOwnersAtCheck = listOtherOwners();
  if (otherOwnersAtCheck.length > 0 && !replaceActive) {
    return ownerRejection(otherOwnersAtCheck);
  }

  // 先在无副作用阶段准备好完整的新任务对象（校验/合并全部完成），归档或取消运行前不再做别的判断。
  const ownerGenerationFloor = otherOwnersAtCheck.reduce(
    (max, o) => Math.max(max, Number.isInteger(o.ownershipGeneration) ? o.ownershipGeneration : 1),
    1,
  );
  const nextGeneration = Math.max(
    sameTask ? existingNow.ownershipGeneration ?? 1 : 1,
    Number.isInteger(srcTask.ownershipGeneration) ? srcTask.ownershipGeneration : 1,
    ownerGenerationFloor,
  ) + 1;
  const now = Date.now();
  // 10：唯一导入事务标识——写失败后的回退只认这次导入写入的结果（配合恢复前内容摘要核对），
  // 绝不凭时间戳覆盖导入等待保存期间其他操作基于临时任务做出的后续写入。
  const importTxn = `passport-import:${now}:${randomUUID().slice(0, 8)}`;
  const nextHistory = [
    ...(Array.isArray(srcTask.sessionHistory) ? srcTask.sessionHistory : []),
    { at: now, sessionId: targetSessionId, generation: nextGeneration, reason: "passport-import" },
  ].slice(-12);

  const importedTask = {
    ...srcTask,
    ...recoveryPatch,
    phase: safePhase,
    ...(completedDowngraded ? { completedAt: null, completionEvidence: null } : {}),
    ...(approvalRevoked ? {
      prePausePhase: null,
      pauseReason: null,
      pausedAt: null,
      preArchivePhase: null,
      preArchivePauseReason: null,
      preArchivePrePausePhase: null,
      ...(hasShellPrechecks ? { untrustedPrechecks: !verify.signed } : {}),
    } : {}),
    ...(mergedRepoPolicy ? { repoPolicy: mergedRepoPolicy, ...(loadedPolicy.sha256 ? { repoPolicySha256: loadedPolicy.sha256 } : {}) } : {}),
    requireApproval: Boolean(approvalRevoked || srcTask.requireApproval),
    approvedPlanVersion: approvalRevoked ? null : (srcTask.approvedPlanVersion ?? null),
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
    passportImportTxn: importTxn,
    revision: Math.max(sameTask ? existingNow.revision ?? 0 : 0, Number.isInteger(srcTask.revision) ? srcTask.revision : 0) + 1,
    updatedAt: now,
  };

  // 归档与替换绑定同一版本：任何等待（归档/取消运行时）结束后都核对目标版本与代数，
  // 目标被推进或切换就停止替换，绝不按旧版本覆盖新进度。
  // 12：业务 revision 不是唯一判据——助手状态/阶段快照写入（recordRuntimeWorker、stageCheckpoints）
  // 沿用旧 revision，因此再比一次内容摘要，同版本运行态变化同样中止替换。
  const versionConflict = (cur, snap) => {
    if ((cur?.id ?? null) !== (snap?.id ?? null)) {
      return { reason: "target-changed", message: "导入期间目标任务已切换" };
    }
    if (cur && snap && ((cur.revision ?? 0) !== (snap.revision ?? 0) ||
        (cur.ownershipGeneration ?? 1) !== (snap.ownershipGeneration ?? 1))) {
      return {
        reason: "stale-passport",
        message: `导入期间目标任务已被推进（revision=${cur.revision ?? 0}，generation=${cur.ownershipGeneration ?? 1}），已中止替换，请重新导入最新护照`,
      };
    }
    if (cur && snap) {
      const curDigest = taskStateDigest(cur);
      const snapDigest = taskStateDigest(snap);
      if (curDigest && snapDigest && curDigest !== snapDigest) {
        return {
          reason: "target-runtime-changed",
          message: `导入期间目标任务在同一 revision=${cur.revision ?? 0} 下发生了运行态变更（助手状态/阶段快照被更新，stateDigest=${snapDigest.slice(0, 12)}→${curDigest.slice(0, 12)}），已中止替换，请重新导入最新护照或等运行结束后重试`,
          targetStateChanged: true,
          targetStateDigest: curDigest,
          snapshotStateDigest: snapDigest,
        };
      }
    }
    return null;
  };

  if ((isDifferentNow || stale) && typeof archiveExisting === "function") {
    try {
      await archiveExisting(targetStore);
    } catch (archErr) {
      if (isActiveNow || stale) {
        return {
          ok: false,
          reason: "archive-existing-failed",
          message: `替换活动任务 ${existingNow.id} 前归档原任务失败，已中止覆盖：${String(archErr?.message ?? archErr)}`,
        };
      }
    }
  }
  // 归档等待后先核对一次：目标被推进时旧运行还没被取消，直接中止即可保持原执行者。
  const afterArchiveConflict = versionConflict(targetStore.get(), existingSnapshot);
  if (afterArchiveConflict) return { ok: false, ...afterArchiveConflict };

  // P1-3：取消旧运行是替换的前提。回调抛错（或显式返回失败）必须 fail-closed 中止替换、保留现场；
  // 并区分 cancelled / no-runtime / cancel-failed 三种结果，绝不再用空 catch 吞掉取消失败。
  let runtimeCancelOutcome = "no-runtime";
  let runtimeCancelError = null;
  if (existingNow && typeof cancelExistingRuntime === "function") {
    try {
      const cancelResult = await cancelExistingRuntime(targetStore, existingNow.id, "passport-replaced");
      runtimeCancelOutcome = classifyRuntimeCancelResult(cancelResult);
    } catch (cancelErr) {
      runtimeCancelOutcome = "cancel-failed";
      runtimeCancelError = cancelErr;
    }
  }
  if (runtimeCancelOutcome === "cancel-failed") {
    return {
      ok: false,
      reason: "runtime-cancel-failed",
      message: `取消原任务运行失败，已中止护照替换并保留原任务现场：${String(runtimeCancelError?.message ?? runtimeCancelError)}`,
      runtimeCancel: {
        outcome: "cancel-failed",
        error: String(runtimeCancelError?.message ?? runtimeCancelError),
        taskId: existingNow?.id ?? null,
      },
    };
  }
  const runtimeCancelled = runtimeCancelOutcome === "cancelled";

  const cloneTaskSnapshot = (task) => {
    if (!task || typeof task !== "object") return task ?? null;
    try { return structuredClone(task); } catch {
      try { return JSON.parse(JSON.stringify(task)); } catch { return task; }
    }
  };
  // 结果对象里不暴露内部 pending 句柄（store 引用等），只保留可序列化的交接信息。
  const stripTakeoverRuntime = (takeover) => {
    if (!takeover || typeof takeover !== "object") return takeover;
    const { pending: _pending, ...rest } = takeover;
    return rest;
  };

  // 01 + P1-1：显式接班。另一会话仍持有同 ID 任务时，必须按「接班」而不是「复制」处理：
  // 先停旧运行、归档可恢复副本；随后准备目标副本并写交接日志、持久化确认，最后才释放旧归属。
  // 任一步失败都 fail-closed 中止，且始终保证至少一方持有任务（不留无持有者窗口）。
  let ownershipTakeover = null;
  const pendingHandoffs = [];
  const ownersToTakeOver = replaceActive ? listOtherOwners() : [];
  if (ownersToTakeOver.length > 0) {
    if (typeof archiveOtherOwner !== "function" || typeof releaseOtherOwner !== "function") {
      return {
        ok: false,
        reason: "owner-takeover-unsupported",
        message: `任务 ${srcTask.id} 仍由其他会话持有（${describeOwners(ownersToTakeOver)}），当前调用缺少归档/释放旧归属的能力，无法安全接班；拒绝生成同 ID 的第二份任务`,
        existingTaskId: srcTask.id,
      };
    }
    const takenOver = [];
    for (const owner of ownersToTakeOver) {
      const ownerTaskRaw = owner.store.get?.() ?? null;
      if (!ownerTaskRaw || ownerTaskRaw.id !== srcTask.id) continue;
      // P1-2：固定源版本（ID/会话/代数/内容摘要），后续释放前以此为条件核对；
      // 等待归档/提交期间源会话推进或切换任务都会使释放被拒。
      const ownerTask = cloneTaskSnapshot(ownerTaskRaw);
      const ownerSessionId = owner.sessionId ?? ownerTask.mainSessionId ?? null;
      const ownerGeneration = Number.isInteger(ownerTask.ownershipGeneration) ? ownerTask.ownershipGeneration : 1;
      const ownerStateDigest = taskStateDigest(ownerTask);
      // 先停旧运行（复用取消回调；失败即中止，保留原归属）
      if (typeof cancelExistingRuntime === "function") {
        let ownerCancelOutcome = "no-runtime";
        let ownerCancelError = null;
        try {
          ownerCancelOutcome = classifyRuntimeCancelResult(
            await cancelExistingRuntime(owner.store, ownerTask.id, "passport-takeover"),
          );
        } catch (err) {
          ownerCancelOutcome = "cancel-failed";
          ownerCancelError = err;
        }
        if (ownerCancelOutcome === "cancel-failed") {
          return {
            ok: false,
            reason: "runtime-cancel-failed",
            message: `取消原持有者会话（${owner.sessionId ?? "未知会话"}）运行失败，已中止护照接班并保留原归属：${String(ownerCancelError?.message ?? ownerCancelError)}`,
            runtimeCancel: {
              outcome: "cancel-failed",
              error: String(ownerCancelError?.message ?? ownerCancelError),
              taskId: ownerTask.id,
              sessionId: owner.sessionId ?? null,
            },
          };
        }
      }
      // P1-2：原持有者只在上方快照确认时归档；归档前由 archiveOwner 再次核对 ID/会话/代数/摘要，
      // 源已推进或切换任务则拒绝归档，避免把未核对的版本当作可释放依据。
      let archived = null;
      try {
        archived = await archiveOtherOwner(owner, {
          taskId: ownerTask.id,
          sessionId: ownerSessionId,
          generation: ownerGeneration,
          stateDigest: ownerStateDigest,
          reason: "passport-takeover",
        });
      } catch (archErr) {
        return {
          ok: false,
          reason: "owner-archive-failed",
          message: `归档原持有者会话（${owner.sessionId ?? "未知会话"}）副本失败，已中止护照接班并保留原归属：${String(archErr?.message ?? archErr)}`,
          existingTaskId: ownerTask.id,
        };
      }
      if (archived?.ok !== true) {
        const archiveError = archived?.error ?? archived?.message ?? "归档未确认成功";
        const detail = archiveError instanceof Error ? archiveError.message : String(archiveError);
        return {
          ok: false,
          reason: "owner-archive-failed",
          message: `归档原持有者会话（${owner.sessionId ?? "未知会话"}）副本失败，已中止护照接班并保留原归属（未释放旧归属）：${detail}`,
          existingTaskId: ownerTask.id,
          archiveResult: archived ?? null,
          ...(archived?.check ? { ownerCheck: archived.check } : {}),
        };
      }
      const requiredGeneration = ownerGeneration + 1;
      if (requiredGeneration > importedTask.ownershipGeneration) {
        importedTask.ownershipGeneration = requiredGeneration;
        importedTask.sessionHistory = importedTask.sessionHistory.map((entry, idx, arr) =>
          idx === arr.length - 1 && entry?.reason === "passport-import"
            ? { ...entry, generation: requiredGeneration }
            : entry);
      }
      pendingHandoffs.push({
        owner,
        ownerTask,
        ownerSessionId,
        ownerGeneration,
        ownerStateDigest,
        archived,
        journalKey: null,
      });
      takenOver.push({
        sessionId: ownerSessionId,
        taskId: ownerTask.id,
        phase: ownerTask.phase ?? null,
        revision: ownerTask.revision ?? null,
        ownershipGeneration: owner.ownershipGeneration ?? null,
        sourceGeneration: ownerGeneration,
        sourceStateDigest: ownerStateDigest,
        archivedTo: archived?.file ?? null,
      });
    }
    if (takenOver.length > 0) {
      ownershipTakeover = { from: takenOver, generation: importedTask.ownershipGeneration, journaled: false, journals: [] };
      ownershipTakeover.pending = pendingHandoffs;
    }
  }

  // 接班等待期间：目标可能被推进/切换，也可能出现新的同 ID 归属；必须重新核对后才允许提交。
  const afterTakeoverTargetConflict = versionConflict(targetStore.get(), existingSnapshot);
  if (afterTakeoverTargetConflict) {
    return {
      ok: false,
      ...afterTakeoverTargetConflict,
      message: `${afterTakeoverTargetConflict.message}${ownershipTakeover ? "（原持有者副本已归档，旧归属尚未释放）" : ""}`,
      ...(ownershipTakeover ? { ownershipTakeover: stripTakeoverRuntime(ownershipTakeover) } : {}),
    };
  }
  // P1-1 顺序调整后，待接管的源持有者会一直保留到目标持久化确认之后才释放；
  // 这里只拒绝「新出现」的同 ID 归属，已纳入本次交接的源持有者由后面的条件释放处理。
  const pendingOwnerStores = new Set(pendingHandoffs.map((handoff) => handoff.owner.store));
  const ownersAfterTakeover = listOtherOwners().filter((owner) => !pendingOwnerStores.has(owner.store));
  if (ownersAfterTakeover.length > 0) {
    return {
      ...ownerRejection(ownersAfterTakeover),
      ...(ownershipTakeover ? { ownershipTakeover: stripTakeoverRuntime(ownershipTakeover) } : {}),
    };
  }

  // 10：本次导入写入的内容摘要；写失败后用它核对「内存是否仍是本次导入写入的结果」
  const importedDigest = taskStateDigest(importedTask);
  // P1-1/P1-2：交接日志必须在目标落盘之前写入（prepared），任何 prepared 失败都不碰目标、不释放源。
  // 写日志是异步的，所以最终版本复核放在日志写入之后、紧贴 set（见下方「最终 CAS」），
  // 不能把版本检查留在 await 之前，否则日志写入这段 await 会重新打开并发覆盖窗口。
  const priorTargetSnapshot = (() => {
    const t = targetStore.get();
    return t && typeof t === "object" ? cloneTaskSnapshot(t) : null;
  })();
  const handoffJournalKeys = [];
  let journalFailure = null;
  if (pendingHandoffs.length > 0 && stateDir) {
    for (const handoff of pendingHandoffs) {
      const written = await writeHandoffJournal(stateDir, {
        sourceSessionId: handoff.ownerSessionId,
        taskId: importedTask.id,
        generation: importedTask.ownershipGeneration,
        stateDigest: importedDigest,
        targetCopyId: importTxn,
        stage: "prepared",
        // 增量字段：源版本（供恢复时条件释放）、目标会话与目标原状态（供 prepared 回滚）
        sourceGeneration: handoff.ownerGeneration,
        sourceStateDigest: handoff.ownerStateDigest,
        targetSessionId,
        priorTarget: priorTargetSnapshot,
        reason: "passport-takeover",
      });
      if (!written.ok) {
        journalFailure = { error: written.error, sourceSessionId: handoff.ownerSessionId };
        break;
      }
      handoff.journalKey = written.key;
      handoff.journalFile = written.file;
      handoffJournalKeys.push(written.key);
    }
    if (journalFailure) {
      for (const key of handoffJournalKeys) {
        try { await updateHandoffJournal(stateDir, key, "aborted", { recoveredBy: "import-abort" }); } catch {}
      }
      if (ownershipTakeover) ownershipTakeover.pending = undefined;
      return {
        ok: false,
        reason: "owner-handoff-journal-failed",
        message: `写交接日志失败，已中止护照接班并保留原归属（目标未写入、旧归属未释放）：${String(journalFailure.error?.message ?? journalFailure.error)}`,
        existingTaskId: importedTask.id,
        handoffJournal: { ok: false, ...journalFailure, abortedKeys: handoffJournalKeys },
        ...(ownershipTakeover ? { ownershipTakeover: stripTakeoverRuntime(ownershipTakeover) } : {}),
      };
    }
  }
  const handoffJournaled = handoffJournalKeys.length > 0;
  if (ownershipTakeover) {
    ownershipTakeover.journaled = handoffJournaled;
    ownershipTakeover.journals = handoffJournalKeys;
  }
  const abortHandoffJournals = async (recoveredBy) => {
    for (const key of handoffJournalKeys) {
      try { await updateHandoffJournal(stateDir, key, "aborted", { recoveredBy }); } catch {}
    }
  };
  // P1-2：最终 CAS 的失败分支需要异步撤销交接日志；用 helper 返回 Promise 由 async 函数自然结算，
  // 这样「最终版本检查 → set」之间没有任何 await（冲突分支直接 return，不会落到 set）。
  const finalizeCommitConflict = async (conflict) => {
    await abortHandoffJournals("import-commit-conflict");
    return {
      ok: false,
      ...conflict,
      message: `${conflict.message}${runtimeCancelled ? "（原任务运行可能已被取消，请重新评估当前任务后再操作）" : ""}`,
      ...(ownershipTakeover ? { ownershipTakeover: stripTakeoverRuntime(ownershipTakeover) } : {}),
      ...(handoffJournaled ? { handoffJournal: { journaled: true, keys: handoffJournalKeys, stage: "aborted", sourceRetained: true } } : {}),
    };
  };
  const finalizeOwnerConflict = async (owners) => {
    await abortHandoffJournals("import-commit-owner-conflict");
    return {
      ...ownerRejection(owners),
      ...(ownershipTakeover ? { ownershipTakeover: stripTakeoverRuntime(ownershipTakeover) } : {}),
      ...(handoffJournaled ? { handoffJournal: { journaled: true, keys: handoffJournalKeys, stage: "aborted", sourceRetained: true } } : {}),
    };
  };

  // P1-2 最终 CAS：以下到 targetStore.set 之间没有 await（冲突分支 return helper 的 Promise，不会继续执行）。
  // 所有异步步骤（归档、取消运行、写交接日志）都已结束；这里复检后同步 set，重新封闭并发覆盖窗口。
  const commitBase = targetStore.get();
  const commitConflict = versionConflict(commitBase, existingSnapshot);
  if (commitConflict) return finalizeCommitConflict(commitConflict);
  // 日志写入期间也可能冒出新的同 ID 归属（已纳入本次交接的 pending 源由后面的条件释放处理）。
  const ownersAfterJournal = listOtherOwners().filter((owner) => !pendingOwnerStores.has(owner.store));
  if (ownersAfterJournal.length > 0) return finalizeOwnerConflict(ownersAfterJournal);
  // 安全整对象替换：携带 PHASE_WRITE_FLAG 既不触发终态非法转移崩毁，也绝不混入旧任务残留字段
  const beforeCommit = commitBase;
  let writeError = null;
  let committedDigest = null;
  try {
    targetStore.set(importedTask, PHASE_WRITE_FLAG);
    // 允许 store 在写入时补充自己的字段（如启动期错误），以实际落入内存的对象为「本次导入结果」
    committedDigest = taskStateDigest(targetStore.get()) ?? importedDigest;
    if (targetStore.flushStrict) await targetStore.flushStrict();
    else await targetStore.flush?.();
  } catch (err) {
    writeError = err;
  }
  const expectedCommittedDigest = committedDigest ?? importedDigest;
  /** 释放被拒/交接日志提交失败时撤销已持久化的目标副本（仅当目标仍是我们这次导入写入的结果）。 */
  const rollbackCommittedTarget = async () => {
    const cur = targetStore.get();
    const curDigest = taskStateDigest(cur);
    const stillOurs = Boolean(
      cur && typeof cur === "object" &&
      cur.passportImportTxn === importTxn && curDigest === expectedCommittedDigest,
    );
    if (!stillOurs) return { ok: false, reason: "target-changed", currentTxn: cur?.passportImportTxn ?? null };
    try {
      if (beforeCommit && typeof beforeCommit === "object") {
        targetStore.set(beforeCommit, PHASE_WRITE_FLAG);
        if (targetStore.flushStrict) await targetStore.flushStrict();
        else await targetStore.flush?.();
      } else {
        if (typeof targetStore.removePersisted === "function") await targetStore.removePersisted();
        else { targetStore.clear?.(); await targetStore.flush?.(); }
        if (typeof targetStore.restoreMemory === "function") targetStore.restoreMemory(null);
      }
      return { ok: true };
    } catch (rollbackErr) {
      return { ok: false, error: String(rollbackErr?.message ?? rollbackErr) };
    }
  };
  if (writeError) {
    // P1-1：目标未持久化确认 → 交接日志撤销；旧归属尚未释放，源保持持有。
    await abortHandoffJournals("import-write-failed");
    const failureMessage = "导入保存失败：" + String(writeError?.message ?? writeError);
    // P2-6：内存恢复状态、恢复后的二次落盘结果、可用操作分开报告，不再设置内存成功就宣称「已恢复可继续」。
    const memoryRecovery = {
      applied: false, restoredOriginal: false, phase: beforeCommit?.phase ?? null,
      persisted: null, error: null, restoreError: null, concurrentWrite: false,
    };
    const currentAtFailure = targetStore.get();
    const currentDigest = taskStateDigest(currentAtFailure);
    const beforeDigest = taskStateDigest(beforeCommit);
    const expectedCommittedDigest = committedDigest ?? importedDigest;
    // 10：只有「内存仍是本次导入写入的结果」（唯一事务标识 + 内容摘要都一致）才允许回退或改写；
    // store-factory 的失败处理会附加 lastPersistError，taskStateDigest 已排除该观测字段。
    const stillImportResult = Boolean(
      currentAtFailure && typeof currentAtFailure === "object" &&
      currentAtFailure.passportImportTxn === importTxn && currentDigest === expectedCommittedDigest,
    );
    const restoreOriginal = () => {
      try {
        // 08：走受控恢复入口（跨 phase 回退不再触发 E_PHASE_WRITE_BYPASS），并再次校验事务标识/摘要
        const restored = targetStore.restoreMemory?.(beforeCommit, {
          expectedTxn: importTxn,
          expectedDigest: expectedCommittedDigest,
        });
        if (restored && typeof restored === "object" && restored.restored === false) {
          memoryRecovery.concurrentWrite = true;
          memoryRecovery.phase = targetStore.get()?.phase ?? beforeCommit?.phase ?? null;
          return;
        }
        memoryRecovery.restoredOriginal = true;
        memoryRecovery.phase = targetStore.get()?.phase ?? beforeCommit?.phase ?? null;
      } catch (restoreErr) {
        // 保留原写入错误为主因，恢复错误单独记录，不让恢复异常遮住导入失败原因
        memoryRecovery.restoreError = String(restoreErr?.message ?? restoreErr);
        memoryRecovery.phase = targetStore.get()?.phase ?? beforeCommit?.phase ?? null;
      }
    };
    if (stillImportResult) {
      if (runtimeCancelled && beforeCommit && typeof beforeCommit === "object") {
        // 旧运行已被取消：不能把内存恢复成“仍在运行”的假象，改成可恢复状态（原任务若是 completed/archived 则保持原状态）并如实记录。
        try {
          const recovered = buildRecoverablePausedTask(beforeCommit, failureMessage);
          targetStore.set(recovered, PHASE_WRITE_FLAG);
          memoryRecovery.applied = true;
          memoryRecovery.phase = recovered.phase;
        } catch (recoverErr) {
          restoreOriginal();
          memoryRecovery.applied = false;
          memoryRecovery.error = String(recoverErr?.message ?? recoverErr);
        }
        if (memoryRecovery.applied) {
          try {
            if (targetStore.flushStrict) await targetStore.flushStrict();
            else await targetStore.flush?.();
            memoryRecovery.persisted = true;
          } catch (flushErr) {
            memoryRecovery.persisted = false;
            memoryRecovery.error = String(flushErr?.message ?? flushErr);
          }
        }
      } else {
        restoreOriginal();
      }
    } else if ((currentAtFailure && currentDigest === beforeDigest) || (!currentAtFailure && !beforeCommit)) {
      // 初始 set 就没落进内存 / 内存仍是原任务：原状态天然未变，无需恢复动作。
      memoryRecovery.restoredOriginal = true;
      memoryRecovery.phase = currentAtFailure?.phase ?? beforeCommit?.phase ?? null;
    } else {
      // 10：导入等待保存期间，其他操作已基于临时任务写入（或内存已切换成别的任务）——
      // 回退旧任务会覆盖这些后续变更，因此保留现状并如实报告，绝不按时间戳盲目覆盖。
      memoryRecovery.concurrentWrite = true;
      memoryRecovery.phase = currentAtFailure?.phase ?? null;
    }
    const finalPhase = memoryRecovery.phase;
    const availableActions = [];
    if (finalPhase === PHASES.PAUSED) availableActions.push("mentor_task_resume");
    else if (finalPhase === PHASES.ARCHIVED) availableActions.push("/mentor restore");
    else if (finalPhase === PHASES.ACTIVE || finalPhase === PHASES.REVIEWING) availableActions.push("mentor_task_status");
    else if (finalPhase === PHASES.COMPLETED) availableActions.push("人工复核（completed 任务不能直接继续）");
    const messageParts = [failureMessage];
    if (runtimeCancelOutcome === "cancelled") messageParts.push("原任务运行已取消");
    else if (runtimeCancelOutcome === "no-runtime") messageParts.push("未发现在运行的原任务执行者，原任务状态保持不变");
    if (memoryRecovery.applied) {
      messageParts.push(`内存已恢复为 ${finalPhase}`);
      if (memoryRecovery.persisted === true) messageParts.push("且已落盘");
      else if (memoryRecovery.persisted === false) messageParts.push(`但恢复状态二次落盘失败（${memoryRecovery.error}），重启后不能保留，请修复磁盘后重新导入`);
    } else if (memoryRecovery.restoredOriginal) {
      messageParts.push(`内存保持原任务状态 ${finalPhase}`);
    } else if (memoryRecovery.concurrentWrite) {
      messageParts.push(`内存已被导入等待保存期间的后续写入更新为 ${finalPhase ?? "未知"}，未回退覆盖；请先核对当前任务再重试导入（必要时用导出的护照从备份恢复）`);
    } else {
      messageParts.push(`内存状态未能确认（恢复错误：${memoryRecovery.restoreError ?? memoryRecovery.error ?? "未知"}），原任务可能仍被本次导入占用`);
    }
    const memoryState = memoryRecovery.applied
      ? "recovered"
      : memoryRecovery.restoredOriginal
        ? "restored-original"
        : memoryRecovery.concurrentWrite
          ? "later-write-preserved"
          : "imported";
    const actionsUsable = memoryRecovery.concurrentWrite
      ? false
      : (!memoryRecovery.applied || memoryRecovery.persisted === true);
    if (availableActions.length > 0 && actionsUsable) {
      messageParts.push(`可用操作：${availableActions.join(" / ")}`);
    }
    const currentAfterFailure = targetStore.get();
    return {
      ok: false,
      reason: "passport-write-failed",
      message: messageParts.join("；"),
      memoryPhase: finalPhase,
      memoryState,
      recoveryPersisted: memoryRecovery.persisted,
      resumable: memoryRecovery.applied && memoryRecovery.persisted === true && finalPhase === PHASES.PAUSED,
      availableActions,
      runtimeCancel: runtimeCancelOutcome,
      importTxn,
      concurrentWrite: memoryRecovery.concurrentWrite,
      ...(memoryRecovery.restoreError ? { restoreError: memoryRecovery.restoreError } : {}),
      ...(runtimeCancelError ? { runtimeCancelError: String(runtimeCancelError?.message ?? runtimeCancelError) } : {}),
      // 10：恢复信息——原任务版本、当前内存版本、失败原因，供调用方据此决定重试/人工恢复
      recovery: {
        importTxn,
        writeError: failureMessage,
        memoryState,
        beforeTaskId: beforeCommit?.id ?? null,
        beforePhase: beforeCommit?.phase ?? null,
        beforeRevision: beforeCommit?.revision ?? null,
        currentTaskId: currentAfterFailure?.id ?? null,
        currentPhase: currentAfterFailure?.phase ?? null,
        currentRevision: currentAfterFailure?.revision ?? null,
        restoreError: memoryRecovery.restoreError,
      },
      ...(ownershipTakeover ? { ownershipTakeover: stripTakeoverRuntime(ownershipTakeover) } : {}),
      ...(handoffJournaled ? {
        handoffJournal: { journaled: true, keys: handoffJournalKeys, stage: "aborted", sourceRetained: true },
      } : {}),
    };
  }

  // P1-1：目标已持久化确认 → 交接日志进入 committed，随后才允许释放旧归属。
  let journalCommitError = null;
  for (const key of handoffJournalKeys) {
    const marked = await updateHandoffJournal(stateDir, key, "committed", { committedAt: Date.now() });
    if (!marked.ok) { journalCommitError = marked; break; }
  }
  if (journalCommitError) {
    const rolled = await rollbackCommittedTarget();
    if (rolled.ok) {
      await abortHandoffJournals("journal-commit-failed");
    } else {
      // 目标已持久化但日志未能全部 committed：尽量补写 committed 让重启恢复按「完成」收敛；
      // 补写失败则保留原日志（prepared 会在下次启动撤销目标、源仍持有），同样没有无持有者窗口。
      for (const key of handoffJournalKeys) {
        try { await updateHandoffJournal(stateDir, key, "committed", { committedAt: Date.now(), recoveredBy: "journal-commit-retry" }); } catch {}
      }
    }
    return {
      ok: false,
      reason: "owner-handoff-journal-failed",
      message: `交接日志提交（committed）失败：${String(journalCommitError.error?.message ?? journalCommitError.error)}；${rolled.ok ? "已回滚目标副本并保留原归属" : `目标回滚未完成（${rolled.reason ?? rolled.error ?? "未知"}），目标副本保持持久化，重启恢复将按交接日志收敛`}`,
      existingTaskId: importedTask.id,
      rollback: rolled,
      ...(ownershipTakeover ? { ownershipTakeover: stripTakeoverRuntime(ownershipTakeover) } : {}),
      ...(handoffJournaled ? { handoffJournal: { journaled: true, keys: handoffJournalKeys, stage: rolled.ok ? "aborted" : "committed" } } : {}),
    };
  }

  // P1-1：最后释放旧归属（删除其持久化状态并清空内存），释放前按源 ID/代数/内容摘要条件核对。
  const releaseResults = [];
  const releasedOwners = [];
  let releaseFailure = null;
  for (const handoff of pendingHandoffs) {
    let rel = null;
    try {
      rel = await releaseOtherOwner(handoff.owner, {
        taskId: handoff.ownerTask.id,
        sessionId: handoff.ownerSessionId,
        generation: handoff.ownerGeneration,
        stateDigest: handoff.ownerStateDigest,
        reason: "passport-takeover",
      });
    } catch (relErr) {
      releaseFailure = { handoff, error: relErr };
      break;
    }
    if (rel && typeof rel === "object" && rel.ok === false) {
      releaseFailure = { handoff, result: rel };
      break;
    }
    releasedOwners.push(handoff);
    releaseResults.push({ sessionId: handoff.ownerSessionId, taskId: handoff.ownerTask.id, released: rel?.released ?? true });
  }
  if (releaseFailure) {
    // 源已推进/切换任务时 releaseOwner 会拒绝释放。此时把已持久化的目标副本回滚、并恢复此前已释放的源，
    // 让接班整体撤销；任何一步无法确认就保留目标作为持有者，绝不留无持有者窗口。
    const failedHandoff = releaseFailure.handoff;
    const releaseError = releaseFailure.error ?? releaseFailure.result?.error ?? releaseFailure.result?.reason ?? "释放未确认成功";
    const releaseDetail = releaseError instanceof Error ? releaseError.message : String(releaseError);
    // 释放可能「已完成动作后再抛错」：若失败源 store 已空，需从归档恢复它；若它仍持有同一任务
    // （推进后的新版本也算持有者），可直接回滚目标；若它已切换成另一个任务，绝不能覆盖它，也不得回滚目标
    // （否则被接班的旧任务将无任何持有者）。
    const failedCurrent = failedHandoff.owner.store.get?.() ?? null;
    const failedStillHoldsTask = Boolean(failedCurrent && failedCurrent.id === failedHandoff.ownerTask.id);
    const failedEmpty = !failedCurrent;
    const failedSwitchedTask = Boolean(failedCurrent && failedCurrent.id !== failedHandoff.ownerTask.id);
    const restoreTargets = [...releasedOwners];
    if (failedEmpty) restoreTargets.push(failedHandoff);
    const restoredOwners = [];
    let restoredAll = !failedSwitchedTask;
    for (const handoff of restoreTargets) {
      const file = handoff.archived?.file;
      if (!file) { restoredAll = false; break; }
      try {
        const archivedTask = JSON.parse(await readFile(file, "utf8"));
        handoff.owner.store.set(archivedTask, PHASE_WRITE_FLAG);
        if (handoff.owner.store.flushStrict) await handoff.owner.store.flushStrict();
        else await handoff.owner.store.flush?.();
        restoredOwners.push({ sessionId: handoff.ownerSessionId, taskId: archivedTask.id });
      } catch {
        restoredAll = false;
        break;
      }
    }
    let rollback = { ok: false, reason: failedSwitchedTask ? "source-switched-task" : "owners-not-restored" };
    if (restoredAll) rollback = await rollbackCommittedTarget();
    if (restoredAll && rollback.ok) {
      await abortHandoffJournals("owner-release-rejected");
      return {
        ok: false,
        reason: "owner-release-failed",
        message: `释放原持有者会话（${failedHandoff.ownerSessionId ?? "未知会话"}）归属被拒/失败，已回滚目标副本并恢复此前已释放的源归属：${releaseDetail}`,
        existingTaskId: failedHandoff.ownerTask.id,
        ...(releaseFailure.result?.check ? { ownerCheck: releaseFailure.result.check } : {}),
        ...(releaseFailure.result?.reason ? { releaseReason: releaseFailure.result.reason } : {}),
        rollback,
        restoredOwners,
        ...(ownershipTakeover ? { ownershipTakeover: stripTakeoverRuntime(ownershipTakeover) } : {}),
        ...(handoffJournaled ? { handoffJournal: { journaled: true, keys: handoffJournalKeys, stage: "aborted" } } : {}),
      };
    }
    return {
      ok: false,
      reason: "owner-release-failed",
      message: `释放原持有者会话（${failedHandoff.ownerSessionId ?? "未知会话"}）归属失败：${releaseDetail}；目标副本已持久化并保留为持有者${failedSwitchedTask ? "（源已切换为另一任务，未覆盖源，也未回滚目标）" : ""}${handoffJournaled ? "（交接日志保持 committed，重启恢复会继续补释放源）" : ""}`,
      existingTaskId: failedHandoff.ownerTask.id,
      ...(releaseFailure.result?.check ? { ownerCheck: releaseFailure.result.check } : {}),
      ...(releaseFailure.result?.reason ? { releaseReason: releaseFailure.result.reason } : {}),
      rollback,
      restoredOwners,
      ...(failedStillHoldsTask ? { sourceStillHoldsTask: true } : {}),
      ...(ownershipTakeover ? { ownershipTakeover: stripTakeoverRuntime(ownershipTakeover) } : {}),
      ...(handoffJournaled ? { handoffJournal: { journaled: true, keys: handoffJournalKeys, stage: "committed" } } : {}),
    };
  }
  let releaseJournalError = null;
  for (const key of handoffJournalKeys) {
    const marked = await updateHandoffJournal(stateDir, key, "released", { releasedAt: Date.now() });
    if (!marked.ok) releaseJournalError = marked;
  }

  return {
    ok: true,
    taskId: importedTask.id,
    phase: importedTask.phase,
    recoveryPhase: recoveryField ? recoveryTarget : null,
    recoveryAdjusted: Object.keys(recoveryPatch).length > 0 || completedDowngraded,
    requireApprovalForPrechecks: hasShellPrechecks,
    approvalRevoked,
    completedReopenedForReview: completionUnverified,
    ownershipGeneration: importedTask.ownershipGeneration,
    runtimeCancel: runtimeCancelOutcome,
    importTxn,
    reopenedStages: verify.affectedStages,
    interruptedStages,
    verify,
    ...(ownershipTakeover ? { ownershipTakeover: stripTakeoverRuntime(ownershipTakeover) } : {}),
    ...(handoffJournaled ? {
      handoffJournal: {
        journaled: true,
        keys: handoffJournalKeys,
        stage: "released",
        releasedOwners: releaseResults,
        ...(releaseJournalError ? { releaseUpdateError: String(releaseJournalError.error?.message ?? releaseJournalError.error) } : {}),
      },
    } : {}),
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
