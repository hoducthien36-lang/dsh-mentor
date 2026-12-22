/**
 * v2.0 M1 · 高阶验证智能层（Opera Delta-Diff / 零增量拦截 / FIFO 工具输出遮蔽 /
 *          4 级文件压缩状态 / Verbosity 去偏裁剪 / SpecRover 契约 / 蜕变测试提示 /
 *          Refute-or-Promote 协议 / Who&When 自动化阶段失败归因）
 *
 * 零外部依赖；纯函数。
 */

import { createHash } from "node:crypto";

/* ------------------------------------------------------------------ *
 * 1. Opera Delta-Diff 优先 + 零增量提交硬拦截（防空转死循环）
 * ------------------------------------------------------------------ */

export function computeDiffFingerprint(unifiedDiff = "", changedFiles = []) {
  const normFiles = (Array.isArray(changedFiles) ? changedFiles : [])
    .map((f) => `${f?.path ?? f}:${f?.status ?? "M"}:${f?.addedLines ?? 0}:${f?.removedLines ?? 0}`)
    .sort()
    .join("|");
  return createHash("sha256")
    .update(String(unifiedDiff ?? "").trim() + "\n--\n" + normFiles)
    .digest("hex")
    .slice(0, 16);
}

/**
 * 检查返工阶段（attempt >= 2）是否相比上一轮审查提交了零代码增量（Zero-Delta）。
 * 当基线或当前工作区快照被截断（如超大非 Git 仓触发 6,000 文件上限）或存在不可读项时，
 * 差异集合无法覆盖窗口外文件，必须 fail-open 豁免，绝不可把「没扫到」当成「没改动」。
 */
export function checkZeroDeltaSubmission({
  previousDiffAudit = null,
  currentUnifiedDiff = "",
  currentChangedFiles = [],
  attempt = 1,
  allowZeroDelta = false,
  truncated = false,
  incomplete = false,
  scopeContentUnchanged = false,
} = {}) {
  const currentFingerprint = computeDiffFingerprint(currentUnifiedDiff, currentChangedFiles);
  const snapshotPartial = Boolean(
    truncated ||
    incomplete ||
    previousDiffAudit?.truncated ||
    previousDiffAudit?.incomplete,
  );
  if (snapshotPartial) {
    return {
      blocked: false,
      isZeroDelta: false,
      skippedReason: "snapshot-truncated-or-incomplete",
      currentFingerprint,
      previousFingerprint: previousDiffAudit?.diffFingerprint ?? null,
      reason: null,
    };
  }
  if (allowZeroDelta || attempt < 2) {
    return { blocked: false, isZeroDelta: false, currentFingerprint, previousFingerprint: previousDiffAudit?.diffFingerprint ?? null };
  }
  if (!previousDiffAudit?.diffFingerprint) {
    // v2.5.1 P2-4：上一轮审计缺范围指纹（旧版自动上报）时不再直接放行；
    // 调用方若已用 scopeDigest 证明阶段负责文件内容完全未变，仍按零增量拦截。
    if (scopeContentUnchanged === true) {
      return {
        blocked: true,
        isZeroDelta: true,
        currentFingerprint,
        previousFingerprint: currentFingerprint,
        reason: `第 ${attempt} 轮上报较上一轮阶段负责文件内容完全一致（Zero-Delta 指纹 ${currentFingerprint}；上一轮审计缺少范围指纹，按内容摘要兜底判定），已拦截空转重复送审；请真正修改代码或解决整改项后再上报。`,
      };
    }
    return { blocked: false, isZeroDelta: false, currentFingerprint, previousFingerprint: previousDiffAudit?.diffFingerprint ?? null };
  }
  const isZeroDelta = previousDiffAudit.diffFingerprint === currentFingerprint;
  return {
    blocked: isZeroDelta,
    isZeroDelta,
    currentFingerprint,
    previousFingerprint: previousDiffAudit.diffFingerprint,
    reason: isZeroDelta
      ? `第 ${attempt} 轮上报较上一轮代码改动完全一致（Zero-Delta 指纹 ${currentFingerprint}），已拦截空转重复送审；请真正修改代码或解决整改项后再上报。`
      : null,
  };
}

/* ------------------------------------------------------------------ *
 * 2. 反向扫描 FIFO 工具输出遮蔽 + 4 级文件压缩状态（吸收 gemini-cli）
 * ------------------------------------------------------------------ */

export const EXEMPT_PROTOCOL_TOOLS = Object.freeze([
  "mentor_task_status",
  "mentor_plan_submit",
  "mentor_plan_amend",
  "mentor_stage_report",
  "mentor_review_apply",
  "mentor_evidence_read",
  "mentor_completion_request",
]);

/**
 * 反向扫描 FIFO 工具输出裁剪：
 *   - 保护最新 recentBudgetChars（默认 50,000）字符与最后一轮；
 *   - 仅当可裁剪旧输出累计超过 triggerThresholdChars（默认 30,000）时成批遮蔽，保护 KV-Cache 前缀；
 *   - EXEMPT_PROTOCOL_TOOLS 永久免遮蔽。
 */
export function maskToolOutputsFifo(entries = [], {
  recentBudgetChars = 50_000,
  triggerThresholdChars = 30_000,
  exemptTools = EXEMPT_PROTOCOL_TOOLS,
} = {}) {
  const list = Array.isArray(entries) ? entries : [];
  if (!list.length) return { masked: false, entries: [], maskedCount: 0, savedChars: 0 };
  const exemptSet = new Set(exemptTools);

  let protectedChars = 0;
  let prunableChars = 0;
  const prunableIndexes = [];

  for (let i = list.length - 1; i >= 0; i -= 1) {
    const item = list[i];
    const text = String(item?.output ?? "");
    const len = text.length;
    const isLatest = i === list.length - 1;
    if (isLatest || protectedChars + len <= recentBudgetChars) {
      protectedChars += len;
      continue;
    }
    if (exemptSet.has(item?.toolName) || item?.masked === true) continue;
    prunableChars += len;
    prunableIndexes.push(i);
  }

  if (prunableChars < triggerThresholdChars) {
    return { masked: false, entries: list, maskedCount: 0, savedChars: 0 };
  }

  const idxSet = new Set(prunableIndexes);
  let savedChars = 0;
  const next = list.map((item, idx) => {
    if (!idxSet.has(idx)) return item;
    const oldLen = String(item?.output ?? "").length;
    const stub = `[masked tool output: ${item?.toolName || "tool"}, ${oldLen} chars omitted by FIFO context hygiene]`;
    savedChars += Math.max(0, oldLen - stub.length);
    return { ...item, output: stub, masked: true, originalChars: oldLen };
  });

  return { masked: true, entries: next, maskedCount: prunableIndexes.length, savedChars };
}

/** 4 级文件压缩状态机（FULL / PARTIAL / SUMMARY / EXCLUDED）。 */
export function updateFileCompressionState(state = {}, { file, tier = "FULL", content = null, range = null } = {}) {
  const VALID = new Set(["FULL", "PARTIAL", "SUMMARY", "EXCLUDED"]);
  const nextTier = VALID.has(tier) ? tier : "FULL";
  const sha256 = typeof content === "string"
    ? createHash("sha256").update(content, "utf8").digest("hex").slice(0, 16)
    : (state[file]?.sha256 ?? null);
  return {
    ...state,
    [file]: {
      file,
      tier: nextTier,
      sha256,
      ...(range ? { range } : {}),
      updatedAt: Date.now(),
    },
  };
}

/* ------------------------------------------------------------------ *
 * 3. Judge 去偏（Verbosity Bias 裁剪 + immuneTurns 冷却防递归）
 * ------------------------------------------------------------------ */

export function capNarrativeForReviewer(text, { maxChars = 2400 } = {}) {
  const raw = String(text ?? "").trim();
  if (raw.length <= maxChars) return { text: raw, capped: false, originalChars: raw.length };
  const head = raw.slice(0, Math.floor(maxChars * 0.65));
  const tail = raw.slice(-Math.floor(maxChars * 0.25));
  return {
    text: `${head}\n…[已按 Judge Verbosity 去偏规则裁剪 ${raw.length - maxChars} 字符长篇叙事，请以真实 Diff、Hashline 锚点与测试回执为准]…\n${tail}`,
    capped: true,
    originalChars: raw.length,
  };
}

export function checkReviewerCooldown(task, { stageId, immuneTurns = 3 } = {}) {
  const reviews = (Array.isArray(task?.reviews) ? task.reviews : [])
    .filter((r) => r?.scope?.stageId === stageId);
  const recentReviseStreak = [];
  for (let i = reviews.length - 1; i >= 0; i -= 1) {
    if (reviews[i].verdict === "revise") recentReviseStreak.push(reviews[i]);
    else break;
  }
  return {
    reviseStreak: recentReviseStreak.length,
    cooldownExceeded: immuneTurns > 0 && recentReviseStreak.length >= immuneTurns,
    immuneTurns,
  };
}

/* ------------------------------------------------------------------ *
 * 4. SpecRover 行为契约推断 + keel 高危假设探测 + 蜕变测试提示
 * ------------------------------------------------------------------ */

const EXPORT_FN_RE = /export\s+(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(([^)]*)\)|export\s+const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s*)?\(([^)]*)\)\s*=>/gu;
const DIFF_EXPORT_SIG_RE = /(?:^|\s)(?:export\s+(?:default\b|(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|type|interface|enum|namespace|\{|\*))|module\.exports\b|exports(?:\.[A-Za-z_$]|\[))/u;
const EXPORT_BLOCK_TYPE_RE = /(?:^|\s)export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:interface|type|enum|namespace|\{)/u;
const PURE_METAMORPHIC_NAME_RE = /(?:parse|format|encode|decode|serialize|deserialize|normalize|sort|filter|merge|diff|hash|canonical|compress|decompress|convert|calc|compute|validate)/iu;

function opensMultilineExportSig(text) {
  if (!DIFF_EXPORT_SIG_RE.test(text)) return null;
  if (/\([^)]*$/u.test(text)) return "params";
  if (EXPORT_BLOCK_TYPE_RE.test(text) && !/\}\s*;?\s*$/u.test(text)) return "block";
  return null;
}

/**
 * v2.2 M1：精准判断 unifiedDiff 的增删行（含多行签名 hunk header 及无 header 上下文行）是否实际触及导出符号签名。
 * 修复 v2.1 仅靠整文件 behavioralContracts 导致改普通注释/函数体也被误拒 1-Turn 内联的假阴性，
 * 同时覆盖非 Git diff、多行解构/rest 参数、返回类型行与 export { } / interface / type / enum 块。
 */
export function hasModifiedExportedSignature(unifiedDiff = "") {
  const text = String(unifiedDiff ?? "");
  if (!text.trim()) return false;
  let openMode = null; // null | "params" | "block"
  for (const line of text.split(/\r?\n/u)) {
    if (line.startsWith("diff ") || line.startsWith("--- ") || line.startsWith("+++ ")) {
      openMode = null;
      continue;
    }
    if (line.startsWith("@@")) {
      // git diff hunk header 尾部携带所属外层函数上下文（如 `@@ -10,5 +10,5 @@ export function foo(`）
      const ctxIdx = line.indexOf("@@", 2);
      const headerCtx = ctxIdx >= 0 ? line.slice(ctxIdx + 2) : "";
      openMode = opensMultilineExportSig(headerCtx);
      continue;
    }
    if (line.startsWith(" ")) {
      const ctxBody = line.slice(1);
      const opened = opensMultilineExportSig(ctxBody);
      if (opened) {
        openMode = opened;
      } else if (openMode === "params" && /\)\s*(?::[^{=]+)?(?:\{|=>)/u.test(ctxBody)) {
        openMode = null;
      } else if (openMode === "block" && /^\s*\}\s*;?\s*$/u.test(ctxBody)) {
        openMode = null;
      }
      continue;
    }
    if ((line.startsWith("+") && !line.startsWith("+++")) || (line.startsWith("-") && !line.startsWith("---"))) {
      const body = line.slice(1);
      if (DIFF_EXPORT_SIG_RE.test(body)) return true;
      if (openMode === "params") {
        // 多行参数列表中任何非纯空/注释改动（含普通参数、...rest、解构 { a }/[a]、闭合返回类型 `): T {`）均视为签名改动
        const trimmed = body.trim();
        if (trimmed && !trimmed.startsWith("//") && !trimmed.startsWith("/*") && !trimmed.startsWith("*")) {
          return true;
        }
      } else if (openMode === "block") {
        const trimmed = body.trim();
        if (trimmed && !trimmed.startsWith("//") && !trimmed.startsWith("/*") && !trimmed.startsWith("*")) {
          return true;
        }
      }
    }
  }
  return false;
}

/** 从改动源码中提取导出符号作为 SpecRover 行为契约核验清单，并生成蜕变测试提示。 */
export function inferBehavioralContractsAndMetamorphicHints({ changedFiles = [], readFileContent = null } = {}) {
  const contracts = [];
  const metamorphicHints = [];
  if (typeof readFileContent !== "function") return { contracts, metamorphicHints };

  for (const item of Array.isArray(changedFiles) ? changedFiles : []) {
    const rel = (typeof item === "string" ? item : item?.path ?? "").replace(/\\/gu, "/");
    if (!rel || item?.status === "deleted" || !/\.(?:[cm]?[jt]s)$/iu.test(rel)) continue;
    let src;
    try { src = readFileContent(rel); } catch { src = null; }
    if (typeof src !== "string") continue;

    EXPORT_FN_RE.lastIndex = 0;
    let m;
    while ((m = EXPORT_FN_RE.exec(src)) !== null && contracts.length < 20) {
      const fnName = m[1] || m[3];
      const params = (m[2] ?? m[4] ?? "").replace(/\s+/gu, " ").trim().slice(0, 80);
      contracts.push({ file: rel, symbol: fnName, signature: `${fnName}(${params})` });
      if (PURE_METAMORPHIC_NAME_RE.test(fnName) && metamorphicHints.length < 6) {
        let invariant = "幂等性 / 边界空输入不变性";
        if (/encode|decode|serialize|deserialize|compress|decompress/iu.test(fnName)) {
          invariant = "往返一致不变性：decode(encode(x)) === x";
        } else if (/sort|normalize|canonical/iu.test(fnName)) {
          invariant = "幂等性与置换不变性：f(f(x)) === f(x)";
        } else if (/parse|validate/iu.test(fnName)) {
          invariant = "畸形/空/超大输入确定性拒收不崩溃";
        }
        metamorphicHints.push({ file: rel, symbol: fnName, invariant });
      }
    }
  }
  return { contracts, metamorphicHints };
}

/** 探测计划/目标中的高危未决假设（吸收 spec-driven keel Probe 阶段）。 */
export function extractHighRiskAssumptions({ objective = "", stages = [] } = {}) {
  const assumptions = [];
  const text = [objective, ...(Array.isArray(stages) ? stages.map((s) => `${s?.title ?? ""} ${s?.description ?? ""}`) : [])].join("\n");
  const patterns = [
    { id: "ASSUMP_SCHEMA_MIGRATION", severity: "High", re: /(?:migration|迁移|schema|数据库|破坏性|breaking)/iu, question: "是否需要向后兼容旧数据格式与零停机回滚？" },
    { id: "ASSUMP_AUTH_PERMISSION", severity: "High", re: /(?:auth|鉴权|权限|token|secret|密钥|加密|签名)/iu, question: "权限边界与密钥存储/脱敏策略是否已明确？" },
    { id: "ASSUMP_CONCURRENCY", severity: "High", re: /(?:并行|并发|worktree|race|锁|lock|async|原子)/iu, question: "并发写冲突与崩溃后半成品恢复语义是否已定义？" },
  ];
  for (const p of patterns) {
    if (p.re.test(text)) {
      assumptions.push({ id: p.id, severity: p.severity, question: p.question, resolved: false });
    }
  }
  return assumptions;
}

/** Refute-or-Promote + Strict Semi-Formal Trace 静态规则（置于 Reviewer 静态前缀区）。 */
export function buildRefuteOrPromoteRules() {
  return [
    "Refute-or-Promote：提出 blocking finding 前先用当前代码与实跑证据反驳自己；能反驳的丢弃，未证实的标 UNVERIFIED。",
    "高危缺陷尽量附 `锚点(行:base36) -> 路径 -> 违反断言` 链条，优先引用 Hashline 锚点（如 42:k9）。",
  ];
}

/* ------------------------------------------------------------------ *
 * 5. Who&When 自动化阶段失败归因（ICML 2025 Spotlight + TRAIL）
 * ------------------------------------------------------------------ */

/**
 * 当目标阶段出现 precheck 失败、tamper 拦截、变异存活或 revise 时，回溯 DAG 祖先与改动文件，
 * 定位“哪一阶段、哪一次尝试”最可能是下游崩溃根因。
 */
export function attributeStageFailure(task, targetStageId = null) {
  if (!task || typeof task !== "object") {
    return { ok: false, reason: "no-task", rootCauseStageId: null, suspects: [] };
  }
  const stages = Array.isArray(task.stages) ? task.stages : [];
  const runs = Array.isArray(task.nodeRuns) ? task.nodeRuns : [];
  const diffAudits = task.lastDiffAudits && typeof task.lastDiffAudits === "object" ? task.lastDiffAudits : {};
  const prechecks = task.lastPrechecks && typeof task.lastPrechecks === "object" ? task.lastPrechecks : {};

  const target = targetStageId
    || runs.find((r) => r?.status === "rework" || r?.status === "failed")?.stageId
    || runs.at(-1)?.stageId
    || null;
  if (!target) {
    return { ok: false, reason: "no-stage", rootCauseStageId: null, suspects: [] };
  }

  // 收集目标阶段及其全部传递上游祖先
  const byId = new Map(stages.map((s) => [s.id, s]));
  const ancestors = [];
  const visited = new Set();
  const queue = [target];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (visited.has(cur)) continue;
    visited.add(cur);
    ancestors.push(cur);
    for (const dep of byId.get(cur)?.dependsOn ?? []) {
      if (!visited.has(dep)) queue.push(dep);
    }
  }

  // 提取目标阶段失败日志中提及的文件名
  const targetPre = prechecks[target] ?? runs.find((r) => r?.stageId === target)?.lastPrecheck;
  const failBlob = (targetPre?.results ?? [])
    .filter((r) => !r.ok)
    .map((r) => `${r.command} ${r.stderrTail} ${r.stdoutTail}`)
    .join("\n");
  const targetFindings = (task.findings ?? [])
    .filter((f) => f && f.stageId === target && f.status !== "closed")
    .map((f) => f.text)
    .join("\n");
  const errorCorpus = `${failBlob}\n${targetFindings}`;

  const suspects = [];
  for (const sid of ancestors) {
    const run = runs.find((r) => r?.stageId === sid);
    const audit = diffAudits[sid];
    const pre = prechecks[sid] ?? run?.lastPrecheck;
    let score = 0;
    const signals = [];

    // 1. 失败日志直接命中该阶段改过的文件（强归因信号）
    const touchedFiles = (audit?.changedFiles ?? []).map((f) => f.path).filter(Boolean);
    const matchedFiles = touchedFiles.filter((fp) => errorCorpus.includes(fp) || errorCorpus.includes(fp.split("/").pop()));
    if (matchedFiles.length > 0) {
      score += 50 + Math.min(30, matchedFiles.length * 10);
      signals.push(`失败输出直接命中改动文件：${matchedFiles.slice(0, 4).join("、")}`);
    }
    // 2. 该阶段曾发生越写域或未声明改动
    if (audit?.undeclaredFiles?.length > 0) {
      score += 20;
      signals.push(`存在 ${audit.undeclaredFiles.length} 个未声明改动文件`);
    }
    if (audit?.outsideWritePaths?.length > 0) {
      score += 25;
      signals.push(`存在越写域改动：${audit.outsideWritePaths.slice(0, 3).join("、")}`);
    }
    // 3. 该阶段有过多次返工或前置检查失败
    const attempts = run?.attempt ?? 1;
    if (attempts >= 2) {
      score += Math.min(20, (attempts - 1) * 8);
      signals.push(`已返工 ${attempts - 1} 次`);
    }
    if (pre && pre.ok === false) {
      score += 30;
      signals.push(`前置硬检查失败（${pre.failed}/${pre.total}）`);
    }
    // 4. 曾被人工 waive 跳过独立审查（高风险盲区）
    const waived = (task.reviews ?? []).some((r) => r?.scope?.stageId === sid && (r.waived || r.selfReviewed));
    if (waived) {
      score += 18;
      signals.push("曾通过人工 waive 跳过独立审查");
    }

    if (score > 0 || sid === target) {
      suspects.push({
        stageId: sid,
        attempt: attempts,
        isUpstream: sid !== target,
        score,
        matchedFiles,
        signals: signals.length ? signals : ["当前直接报错阶段"],
      });
    }
  }

  suspects.sort((a, b) => b.score - a.score);
  const top = suspects[0] ?? null;
  return {
    ok: true,
    targetStageId: target,
    rootCauseStageId: top?.stageId ?? target,
    rootCauseAttempt: top?.attempt ?? 1,
    suspects,
    summary: top
      ? `Who&When 归因：最可能根因为阶段 ${top.stageId}（attempt ${top.attempt}${top.isUpstream ? "，上游阶段" : ""}，置信分 ${top.score}）—— ${top.signals.join("；")}`
      : `阶段 ${target} 暂无足够归因信号`,
  };
}
