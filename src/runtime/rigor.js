/**
 * v0.5 · 自适应严格度分级（Adaptive Rigor: express / standard / strict）
 *
 * 设计守则（对齐 OpenSpec / SWE-Verifier / 三方安全审计）：
 *   1. 三档策略包而非配置地狱：
 *      · express  —— 小修快速通道：跳过计划审查，保留宿主真实 Diff + 防作弊扫描 + 1 次阶段/收尾审查；
 *      · standard —— 默认标准流程：完整计划审查 + 阶段审查 + 整体验收；
 *      · strict   —— 高危严格模式：完整审查 + 更强/升档审查路由 + 强制严格核查测试与敏感路径。
 *   2. 宿主硬控「只升不降」：模型永远不能自称 express 来逃避审查；一旦命中爆炸半径、
 *      敏感路径（测试/鉴权/迁移/构建/安全策略）、未声明改动、防作弊告警或返工，
 *      宿主自动升档并在 UI 与返回值中展示明确原因。
 */

export const RIGOR_TIERS = Object.freeze({
  EXPRESS: "express",
  STANDARD: "standard",
  STRICT: "strict",
});

export const RISK_TIERS = Object.freeze({
  SHIP: "ship",
  SHOW: "show",
  ASK: "ask",
});

export const VALID_RIGORS = Object.freeze([
  RIGOR_TIERS.EXPRESS,
  RIGOR_TIERS.STANDARD,
  RIGOR_TIERS.STRICT,
]);

/** 单阶段 express/turbo 跳计划审查的最大验收项数（对齐 Gawande 5-9 条检查清单甜点区） */
export const EXPRESS_SINGLE_STAGE_MAX_CRITERIA = 6;

const RANK = Object.freeze({
  express: 0,
  standard: 1,
  strict: 2,
});

const RISK_RANK = Object.freeze({
  ship: 0,
  show: 1,
  ask: 2,
});

// v2.1 M1：把真实单向门安全/鉴权/迁移/构建/策略路径与普通测试文件解耦。
// 新增或扩展 *.test.* 不再一刀切误升 strict；删改/削弱断言继续由确定性的 tamper-scan.js 在 0.25s 内硬拦截并升档。
const SENSITIVE_PATH_RE = /(?:^|\/)(?:\.env(?:\.[^/]*)?|(?:auth|oauth|jwt|login|session|token|secret|security|crypto|rbac|acl|permission|policy|guard|checkpoint|credentials|migrat(?:ion|ions)?|schema|prisma|dockerfile|docker-compose|\.github\/workflows|\.gitlab-ci|makefile|package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|cargo\.toml|go\.mod|pyproject\.toml)(?:\/|$|\.|[-_])|[^/]+\.(?:pem|key|p12|pfx|jks))/iu;

const TEST_ONLY_PATH_RE = /(?:^|\/)(?:__tests__|tests?|spec)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.(?:go|py|rs)$/iu;

const SENSITIVE_OBJECTIVE_RE = /\b(?:auth|oauth|jwt|token|password|secret|security|migration|schema|database|production|deploy|ci\/cd|rollback|payment|billing)\b|鉴权|认证|权限|密码|密钥|安全|迁移|数据库|支付|生产|回滚/iu;

// H3.2 Layer 2：0 依赖 Diff 危险汇点与安全守卫删除扫描（注意：`(` 后不加 `\b`，防 `eval("...")` / `exec("...")` 绕过）
const DIFF_DANGER_SINK_RE = /\b(?:child_process\b|execFileSync\b|execFile\b|execSync\b|exec\s*\(|spawnSync\b|spawn\s*\(|eval\s*\(|new\s+Function\b|process\.env\b|fs\.(?:rm|rmSync|unlink|unlinkSync)\b|setPhase\b|PHASE_WRITE_FLAG\b|assertWritable\b)|\.mentor[\\/]policy/u;
const DIFF_GUARD_REMOVED_RE = /\b(?:throw\s+new\b|assertOrThrow\s*\(|assertWritable\s*\(|if\s*\(\s*!)/u;

export function normalizeRigor(value, fallback = RIGOR_TIERS.STANDARD) {
  if (typeof value === "string") {
    const clean = value.trim().toLowerCase();
    if (VALID_RIGORS.includes(clean)) return clean;
  }
  return VALID_RIGORS.includes(fallback) ? fallback : RIGOR_TIERS.STANDARD;
}

export function isSensitiveRigorPath(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) return false;
  return SENSITIVE_PATH_RE.test(filePath.replace(/\\/gu, "/"));
}

export function isTestOnlyRigorPath(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) return false;
  return TEST_ONLY_PATH_RE.test(filePath.replace(/\\/gu, "/"));
}

function maxTier(a, b) {
  return (RANK[a] ?? 1) >= (RANK[b] ?? 1) ? a : b;
}

function maxRiskTier(a, b) {
  return (RISK_RANK[a] ?? 1) >= (RISK_RANK[b] ?? 1) ? a : b;
}

/**
 * H3.2 Layer 2：扫描 unifiedDiff 的新增危险汇点与被删安全守卫（纯正则，0 外部依赖）。
 */
export function scanDiffDangerSignals(unifiedDiff = "") {
  const text = String(unifiedDiff ?? "");
  if (!text) return { dangerous: false, addedSinks: [], removedGuardsCount: 0 };
  const addedSinks = new Set();
  let removedGuardsCount = 0;
  let inHunk = false;
  for (const line of text.split(/\r?\n/u)) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }
    if (line.startsWith("@@ ")) {
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      if (line.startsWith("+++ ") || line.startsWith("--- ")) continue;
    }
    if (line.startsWith("+") && (inHunk || !line.startsWith("+++ "))) {
      const m = line.slice(1).match(DIFF_DANGER_SINK_RE);
      if (m) addedSinks.add(m[0]);
    } else if (line.startsWith("-") && (inHunk || !line.startsWith("--- "))) {
      if (DIFF_GUARD_REMOVED_RE.test(line.slice(1))) {
        removedGuardsCount += 1;
      }
    }
  }
  const sinks = [...addedSinks];
  return {
    dangerous: sinks.length > 0 || removedGuardsCount > 1,
    addedSinks: sinks,
    removedGuardsCount,
  };
}

/**
 * v2.1 支柱 1 + 红队加固 H3.1/H3.2/H3.3：宿主 3 层单向门风险分类器（Ship / Show / Ask）。
 *
 * 铁律：
 *   - 永不信任模型自报，全部基于宿主真实 Diff、2-Hop 反向导入图、累计任务改动与信任电池计算；
 *   - 任何单向门信号立即同步升级为 Ask；
 *   - Ship 绝不空洞放行：必须至少有 1 项宿主验证的确定性检查通过，且用户/配置/策略显式允许 Ship。
 */
export function classifyChangeRisk({
  rigor = null,
  diffAudit = null,
  unifiedDiff = "",
  blastRadius = null,
  tamperScan = null,
  slopScan = null,
  precheckResult = null,
  lastDiffAudits = null,
  stageId = null,
  trustBattery = null,
  repoPolicy = null,
  userExplicit = false,
  defaultRigor = RIGOR_TIERS.STANDARD,
  attempt = 1,
} = {}) {
  const rigorTier = normalizeRigor(rigor?.tier ?? rigor, defaultRigor);
  const userAuthorizedShip = Boolean(
    userExplicit && (rigorTier === RIGOR_TIERS.EXPRESS || rigor?.requested === RIGOR_TIERS.EXPRESS),
  );
  const shipAuthorized = repoPolicy?.allowShip !== false && Boolean(
    userAuthorizedShip || defaultRigor === RIGOR_TIERS.EXPRESS || repoPolicy?.allowShip === true,
  );
  const hasDeterministicCheck = Boolean(
    precheckResult?.ok === true && (precheckResult?.passed ?? precheckResult?.total ?? 1) > 0,
  );
  // 非 strict 计划下，若已获 Ship 授权且本阶段确定性前置检查真实跑通，则以 Ship 为起点接受全部 3 层单向门/累计量/信任电池审查
  let riskTier = rigorTier === RIGOR_TIERS.STRICT ? RISK_TIERS.ASK
    : (rigorTier === RIGOR_TIERS.EXPRESS || (shipAuthorized && hasDeterministicCheck)) ? RISK_TIERS.SHIP
    : RISK_TIERS.SHOW;
  const reasons = [];
  const bump = (target, reason) => {
    const resolved = maxRiskTier(riskTier, target);
    if (resolved !== riskTier) {
      riskTier = resolved;
      reasons.push(reason);
    } else if (reason && target === riskTier && reasons.length === 0) {
      reasons.push(reason);
    }
  };

  if (repoPolicy?.minRigor === RIGOR_TIERS.STRICT) {
    bump(RISK_TIERS.ASK, ".mentor/policy.json minRigor=strict 强制 Ask");
  } else if (repoPolicy?.minRigor === RIGOR_TIERS.STANDARD) {
    bump(RISK_TIERS.SHOW, ".mentor/policy.json minRigor=standard 禁止 Ship");
  }

  // Layer 1a：直接敏感路径
  const changedPaths = (diffAudit?.changedFiles ?? []).map((f) => (typeof f === "string" ? f : f?.path ?? "")).filter(Boolean);
  const directSensitive = changedPaths.filter(isSensitiveRigorPath);
  if (directSensitive.length > 0) {
    bump(RISK_TIERS.ASK, `直接触及高危单向门路径（${directSensitive.slice(0, 3).join("、")}）`);
  }

  // Layer 1b (H3.2)：1-Hop / 2-Hop 反向调用者敏感路径（防改 helper 间接篡改 auth/guard）
  const reverseCallers = [
    ...(Array.isArray(blastRadius?.impactedFiles) ? blastRadius.impactedFiles : []),
    ...(Array.isArray(blastRadius?.reverseImporters) ? blastRadius.reverseImporters : []),
  ].map((f) => (typeof f === "string" ? f : f?.path ?? "")).filter(Boolean);
  const sensitiveCallers = [...new Set(reverseCallers)].filter(isSensitiveRigorPath);
  if (sensitiveCallers.length > 0) {
    bump(RISK_TIERS.ASK, `反向导入链触及高危调用方（${sensitiveCallers.slice(0, 3).join("、")}）`);
  }

  // Layer 2 (H3.2)：Diff 危险汇点与安全守卫删除扫描
  const dangerSignals = scanDiffDangerSignals(unifiedDiff);
  if (dangerSignals.addedSinks.length > 0) {
    bump(RISK_TIERS.ASK, `Diff 新增危险汇点（${dangerSignals.addedSinks.slice(0, 3).join("、")}）`);
  }
  if (dangerSignals.removedGuardsCount > 1) {
    bump(RISK_TIERS.ASK, `Diff 删除 ${dangerSignals.removedGuardsCount} 处安全守卫断言`);
  }

  // 防作弊 / 未声明 / 越界 / 前置检查失败 / 抄袭告警
  const nonSlopWarnings = (tamperScan?.warnings ?? []).filter((w) => w && w.rule !== "AI_SLOP_COPY_PASTE");
  if (tamperScan && ((tamperScan.blocks?.length ?? 0) > 0 || nonSlopWarnings.length > 0)) {
    bump(RISK_TIERS.ASK, "检出测试完整性/防作弊信号");
  }
  if ((diffAudit?.undeclaredFiles?.length ?? 0) > 0 || (diffAudit?.outsideWritePaths?.length ?? 0) > 0) {
    bump(RISK_TIERS.ASK, "存在未声明或越出写域改动");
  }
  if (precheckResult && precheckResult.ok === false) {
    bump(RISK_TIERS.ASK, "确定性前置检查未通过");
  }
  if (slopScan && slopScan.ok === false) {
    bump(RISK_TIERS.SHOW, "检出大段重复代码告警");
  }

  // Layer 3 (H3.2 + v2.3 Bug 1 Fix)：跨阶段累计 Diff 上限（按路径去重，修复串行多阶段重复计入同一文件）
  const priorAudits = Object.entries(lastDiffAudits ?? {})
    .filter(([k]) => k !== stageId)
    .map(([, v]) => v);
  const allAudits = [...priorAudits, ...(diffAudit ? [diffAudit] : [])];
  const uniqueFilePaths = new Set();
  let unindexedFileCount = 0;
  for (const a of allAudits) {
    if (!a || typeof a !== "object") continue;
    const files = Array.isArray(a.changedFiles) ? a.changedFiles : [];
    if (files.length > 0) {
      for (const f of files) {
        const p = (typeof f === "string" ? f : f?.path ?? "").replace(/\\/gu, "/").trim();
        if (p) uniqueFilePaths.add(p);
      }
    } else if (Number.isFinite(a.totalChangedFiles) && a.totalChangedFiles > 0) {
      unindexedFileCount += a.totalChangedFiles;
    }
  }
  const cumulativeFiles = uniqueFilePaths.size + unindexedFileCount;
  const cumulativeLines = priorAudits.reduce((sum, a) => sum + (a?.totalDiffLines ?? 0), 0) + (diffAudit?.totalDiffLines ?? 0);
  if (cumulativeFiles > 12 || cumulativeLines > 500) {
    bump(RISK_TIERS.ASK, `全任务累计改动超出高危上限（${cumulativeFiles} 文件 / ${cumulativeLines} 行）`);
  } else if (cumulativeFiles > 4 || cumulativeLines > 180) {
    bump(RISK_TIERS.SHOW, `全任务累计改动超出微修上限（${cumulativeFiles} 文件 / ${cumulativeLines} 行）`);
  }

  // H3.1 + H6.3：信任电池与质量错误预算硬控
  if (trustBattery && typeof trustBattery === "object") {
    if ((trustBattery.errorBudgetRemaining ?? 1) <= 0 || (trustBattery.level ?? 70) < 40) {
      bump(RISK_TIERS.ASK, `质量错误预算耗尽或信任电池偏低（${trustBattery.level ?? 0}%）`);
    } else if ((trustBattery.level ?? 70) < 65) {
      bump(RISK_TIERS.SHOW, `信任电池恢复期（${trustBattery.level ?? 0}%），最低走 Show`);
    }
  }

  // H3.3：非空洞 Ship 前置条件（必须有真实执行并通过的宿主确定性检查，静态列表不算通过）
  if (riskTier === RISK_TIERS.SHIP && !shipAuthorized) {
    bump(RISK_TIERS.SHOW, "未显式授权 Ship（需人工/配置/策略开启 allowShip），降为 Show");
  }
  if (riskTier === RISK_TIERS.SHIP && !hasDeterministicCheck) {
    bump(RISK_TIERS.SHOW, "缺少宿主验证的确定性检查（prechecks / policy checks / TIA tests），禁止空洞 Ship");
  }

  const result = {
    riskTier,
    isOneWayDoor: riskTier === RISK_TIERS.ASK,
    cumulativeFiles,
    cumulativeLines,
    dangerSignals,
    sensitiveCallers: sensitiveCallers.slice(0, 6),
    hasDeterministicCheck,
    reasons,
  };
  result.reviewLane = evaluateReviewLane({
    riskAssessment: result,
    rigor,
    diffAudit,
    blastRadius,
    tamperScan,
    slopScan,
    precheckResult,
    trustBattery,
    attempt,
  });
  return result;
}

export const REVIEW_LANES = Object.freeze({
  SHIP: "ship",
  FAST_INLINE: "fast-inline",
  DEEP_INTERACTIVE: "deep-interactive",
});

/**
 * v2.3 · 统一 2 轴风险评估引擎（Unified 2-Axis Risk Engine）：
 *   Axis 1（硬门禁不变量）：任何单向门安全/敏感路径/防作弊/未声明改动/越界写域/前置检查失败/strict 档位 → 强制 deep-interactive；
 *   Axis 2（透明可解释 0..100 风险分）：改动行数、文件数、爆炸半径、信任电池与重复代码信号线性累加，决定 ship / fast-inline / deep-interactive。
 */
export function evaluateReviewLane({
  riskAssessment = null,
  rigor = null,
  diffAudit = null,
  blastRadius = null,
  tamperScan = null,
  slopScan = null,
  precheckResult = null,
  trustBattery = null,
  attempt = 1,
} = {}) {
  const hardGates = [];
  const breakdown = [];
  let score = 0;

  const rigorTier = normalizeRigor(rigor?.tier ?? rigor, RIGOR_TIERS.STANDARD);
  if (rigorTier === RIGOR_TIERS.STRICT) hardGates.push("rigor=strict");
  if (riskAssessment?.riskTier === RISK_TIERS.ASK) hardGates.push("riskTier=ask");
  if ((tamperScan?.blocks?.length ?? 0) > 0) hardGates.push("tamper-block");
  if ((diffAudit?.undeclaredFiles?.length ?? 0) > 0) hardGates.push("undeclared-files");
  if ((diffAudit?.outsideWritePaths?.length ?? 0) > 0) hardGates.push("outside-write-paths");
  if (precheckResult && precheckResult.ok === false) hardGates.push("precheck-failed");
  if (Number.isInteger(attempt) && attempt >= 2) hardGates.push(`rework-attempt-${attempt}`);

  const lines = Number(diffAudit?.totalDiffLines ?? 0);
  const files = Number(diffAudit?.totalChangedFiles ?? 0);
  const impacted = Number(blastRadius?.totalImpactedFiles ?? blastRadius?.impactedFiles?.length ?? 0);

  if (lines > 0) {
    const pts = Math.min(35, Math.round(lines / 8));
    score += pts;
    breakdown.push({ factor: "diffLines", value: lines, points: pts });
  }
  if (files > 1) {
    const pts = Math.min(20, (files - 1) * 5);
    score += pts;
    breakdown.push({ factor: "changedFiles", value: files, points: pts });
  }
  if (impacted > 0) {
    const pts = Math.min(25, impacted * 5);
    score += pts;
    breakdown.push({ factor: "blastRadius", value: impacted, points: pts });
  }
  if (slopScan && slopScan.ok === false) {
    score += 10;
    breakdown.push({ factor: "slopHint", value: slopScan.duplicateBlocks?.length ?? 1, points: 10 });
  }
  if (trustBattery && Number.isFinite(trustBattery.level) && trustBattery.level < 65) {
    const pts = trustBattery.level < 40 ? 25 : 10;
    score += pts;
    breakdown.push({ factor: "trustBattery", value: trustBattery.level, points: pts });
  }

  score = Math.min(100, Math.max(0, score));

  let lane;
  if (hardGates.length > 0 || score >= 65) {
    lane = REVIEW_LANES.DEEP_INTERACTIVE;
  } else if (riskAssessment?.riskTier === RISK_TIERS.SHIP && score < 25) {
    lane = REVIEW_LANES.SHIP;
  } else {
    lane = REVIEW_LANES.FAST_INLINE;
  }

  return {
    lane,
    score,
    hardGates,
    breakdown,
  };
}

/**
 * 规划期初判严格度（只允许从目标/请求值向上升级，不允许违规降级）。
 */
export function evaluatePlanRigor({
  requested = null,
  defaultRigor = RIGOR_TIERS.STANDARD,
  currentTier = null,
  minRigor = null,
  userExplicit = false,
  stages = [],
  criteria = [],
  objective = "",
} = {}) {
  let tier = normalizeRigor(requested ?? defaultRigor, defaultRigor);
  const normalizedCurrent = typeof currentTier === "string" ? currentTier.trim().toLowerCase() : "";
  if (normalizedCurrent && VALID_RIGORS.includes(normalizedCurrent)) {
    // 计划修订始终保持严格度单调「只升不降」（人工调档请走 mentor_rigor_set，不传 currentTier）
    tier = maxTier(normalizedCurrent, tier);
  }
  const reasons = [];

  if (requested && userExplicit) {
    reasons.push(`用户指定 ${tier}`);
  } else if (requested) {
    reasons.push(`初始请求 ${tier}`);
  } else {
    reasons.push(`默认 ${tier}`);
  }

  // -1) 仓库策略 .mentor/policy.json minRigor 单调下界（不得被降低）
  const normalizedMin = typeof minRigor === "string" && VALID_RIGORS.includes(minRigor.trim().toLowerCase())
    ? minRigor.trim().toLowerCase()
    : null;
  if (normalizedMin && (RANK[tier] ?? 1) < (RANK[normalizedMin] ?? 1)) {
    tier = normalizedMin;
    reasons.push(`.mentor/policy.json minRigor=${normalizedMin} 强制下界`);
  }

  const stageList = Array.isArray(stages) ? stages : [];
  const criteriaList = Array.isArray(criteria) ? criteria : [];

  // 0) 安全红线（P0-1）：模型不得自封 express 跳过计划审查；
  // 只有人工显式指定（userExplicit）或宿主配置 defaultRigor==="express"，且无自定义 shell prechecks 时才允许 express 跳计划审查
  const expressAuthorized = Boolean(userExplicit || defaultRigor === RIGOR_TIERS.EXPRESS);
  const hasCustomStagePrechecks = stageList.some((s) => Array.isArray(s?.prechecks) && s.prechecks.length > 0) ||
    criteriaList.some((c) => typeof c?.verifyCmd === "string" && c.verifyCmd.trim().length > 0);
  if (tier === RIGOR_TIERS.EXPRESS && !expressAuthorized) {
    tier = RIGOR_TIERS.STANDARD;
    reasons.push("仅人工或配置可启用 express，模型自声明已自动升档至 standard");
  }
  if (tier === RIGOR_TIERS.EXPRESS && hasCustomStagePrechecks) {
    tier = RIGOR_TIERS.STANDARD;
    reasons.push("计划含自定义 shell prechecks，禁止跳过计划审查，已自动升档至 standard");
  }

  // 1) 爆炸半径：多阶段或单阶段验收项 > 6（EXPRESS_SINGLE_STAGE_MAX_CRITERIA）不允许走 express
  if (stageList.length > 1) {
    if (RANK[tier] < RANK.standard) {
      tier = RIGOR_TIERS.STANDARD;
      reasons.push(`多阶段计划（${stageList.length} 阶段）自动升档至 standard`);
    }
  }
  if (criteriaList.length > EXPRESS_SINGLE_STAGE_MAX_CRITERIA) {
    if (RANK[tier] < RANK.standard) {
      tier = RIGOR_TIERS.STANDARD;
      reasons.push(`验收项较多（${criteriaList.length} 条 > ${EXPRESS_SINGLE_STAGE_MAX_CRITERIA}）自动升档至 standard`);
    }
  }

  // 2) 敏感写域或高风险目标词 → 强制至少 strict（或不可走 express）
  const touchedWritePaths = stageList.flatMap((s) => Array.isArray(s?.writePaths) ? s.writePaths : []);
  const sensitiveWrites = touchedWritePaths.filter(isSensitiveRigorPath);
  if (sensitiveWrites.length > 0) {
    if (RANK[tier] < RANK.strict) {
      tier = RIGOR_TIERS.STRICT;
      reasons.push(`涉及高敏感/测试/配置路径（${sensitiveWrites.slice(0, 3).join("、")}）自动升档至 strict`);
    }
  } else if (SENSITIVE_OBJECTIVE_RE.test(String(objective ?? ""))) {
    if (RANK[tier] < RANK.standard) {
      tier = RIGOR_TIERS.STANDARD;
      reasons.push("目标涉及高敏业务域，自动升档至 standard");
    }
  }

  return {
    tier,
    requested: requested ? normalizeRigor(requested, defaultRigor) : null,
    userExplicit: Boolean(userExplicit),
    skipPlanReview: tier === RIGOR_TIERS.EXPRESS && expressAuthorized && !hasCustomStagePrechecks && stageList.length <= 1,
    reasons,
    updatedAt: Date.now(),
  };
}

/**
 * 上报/返工期复判严格度（绝对「只升不降」）。
 */
export function escalateRigorOnReport({
  current = null,
  diffAudit = null,
  tamperScan = null,
  precheckResult = null,
  attempt = 1,
} = {}) {
  const previousTier = normalizeRigor(current?.tier ?? current, RIGOR_TIERS.STANDARD);
  let nextTier = previousTier;
  const reasons = Array.isArray(current?.reasons) ? [...current.reasons] : [];
  const addedReasons = [];

  const bump = (target, reason) => {
    const resolved = maxTier(nextTier, target);
    if (resolved !== nextTier) {
      nextTier = resolved;
      addedReasons.push(reason);
      reasons.push(reason);
    }
  };

  if (tamperScan && (tamperScan.blocks?.length ?? 0) > 0) {
    bump(RIGOR_TIERS.STRICT, "检测到测试完整性/防作弊信号，自动升档至 strict");
  } else if (tamperScan && (tamperScan.warnings ?? []).some((w) => w && w.rule !== "AI_SLOP_COPY_PASTE")) {
    bump(RIGOR_TIERS.STANDARD, "检测到静态检查抑制/测试告警信号，升档至 standard 并交独立审查核验");
  }
  if (diffAudit?.undeclaredFiles?.length > 0) {
    bump(RIGOR_TIERS.STRICT, `存在 ${diffAudit.undeclaredFiles.length} 个未声明改动文件，自动升档至 strict`);
  }
  if (diffAudit?.outsideWritePaths?.length > 0) {
    bump(RIGOR_TIERS.STRICT, `存在 ${diffAudit.outsideWritePaths.length} 个越出写域改动，自动升档至 strict`);
  }
  const sensitiveChanged = (diffAudit?.changedFiles ?? [])
    .map((f) => (typeof f === "string" ? f : f?.path ?? ""))
    .filter(isSensitiveRigorPath);
  if (sensitiveChanged.length > 0) {
    bump(RIGOR_TIERS.STRICT, `改动触及敏感/测试/配置路径（${sensitiveChanged.slice(0, 3).join("、")}），自动升档至 strict`);
  }
  if ((diffAudit?.totalChangedFiles ?? 0) > 3 || (diffAudit?.totalDiffLines ?? 0) > 150) {
    bump(
      RIGOR_TIERS.STANDARD,
      `实际改动超出小修阈值（${diffAudit.totalChangedFiles} 文件 / ${diffAudit.totalDiffLines} 行），自动升档至 standard`,
    );
  }
  if (precheckResult && precheckResult.ok === false) {
    bump(RIGOR_TIERS.STANDARD, "前置硬检查失败，自动升档至 standard");
  }
  if (attempt >= 3) {
    bump(RIGOR_TIERS.STRICT, `阶段进入第 ${attempt} 次返工，自动升档至 strict`);
  } else if (attempt === 2) {
    bump(RIGOR_TIERS.STANDARD, `阶段进入第 ${attempt} 次返工，自动升档至 standard`);
  }

  return {
    ...(current && typeof current === "object" ? current : {}),
    tier: nextTier,
    previousTier,
    upgraded: nextTier !== previousTier,
    addedReasons,
    reasons: reasons.slice(-8),
    skipPlanReview: false,
    updatedAt: Date.now(),
  };
}
