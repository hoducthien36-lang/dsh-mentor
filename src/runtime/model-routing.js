/**
 * v0.3 + v0.5 · 审查/执行分模型路由与返工/严格度自动升档（Heterogeneous Model Routing + Attempt Escalation）
 *
 * 允许在插件配置中为独立审查员（reviewerModel）和并行执行助手（workerModel）
 * 单独指定 provider / model / reasoningEffort，并支持：
 *   · byKind: { plan?, stage?, completion? }
 *   · byRigor: { express?, standard?, strict? }   (v0.5)
 *   · escalateOnAttempt: { minAttempt?, provider?, model?, reasoningEffort? } (v0.5)
 *
 * 安全红线：绝不对未配置且主会话本身未启用 reasoningEffort 的非推理端点盲目注入 reasoningEffort，
 * 避免上游 API 返回 400。缺省时完全继承主会话模型，保持零侵入向后兼容。
 */

const VALID_KINDS = ["plan", "stage", "completion"];
const VALID_RIGORS = ["express", "standard", "strict"];
const VALID_RISK_TIERS = ["ship", "show", "ask"];

const PROVIDER_INFRA_ERROR_RE = /\b(?:400|401|403|404|429|500|502|503|504|rate[_ -]?limit|overloaded|model[_ -]?not[_ -]?found|unknown[_ -]?model|invalid[_ -]?model|provider|econnreset|etimedout|enotfound|fetch\s+failed|network|timeout|service\s+unavailable)\b/iu;

/** 判断审查派发失败是否属于模型/提供商基建错误（允许安全自动回落），而非安全策略/预算/越界拦截。 */
export function isProviderModelInfraError(message) {
  const text = String(message ?? "").trim();
  if (!text) return false;
  if (/reviewer-forbidden-tool|reviewer-tool-budget-exceeded|reviewer-budget-exceeded|plugin-disposed|task-stopped|user-control|cancelled|abort|plan-changed|review-job-no-longer-current/iu.test(text)) {
    return false;
  }
  return PROVIDER_INFRA_ERROR_RE.test(text);
}

function nonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function parseSingleRoute(raw) {
  if (raw == null) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const slash = trimmed.indexOf("/");
    if (slash > 0 && slash < trimmed.length - 1) {
      return {
        provider: trimmed.slice(0, slash).trim(),
        model: trimmed.slice(slash + 1).trim(),
      };
    }
    return { model: trimmed };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) return null;
  const provider = nonEmpty(raw.provider);
  const model = nonEmpty(raw.model);
  const reasoningEffort = nonEmpty(raw.reasoningEffort);
  if (!provider && !model && !reasoningEffort) return null;
  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

/**
 * 归一化配置里的模型路由声明。
 * 支持：
 *   - null / undefined / "" → null（继承主会话）
 *   - "provider/model" 或 "model"
 *   - { provider?, model?, reasoningEffort?, byKind?, byRigor?, escalateOnAttempt? }
 */
export function normalizeModelRoute(raw) {
  if (raw == null) return null;
  const base = parseSingleRoute(raw);
  let byKind = null;
  let byRigor = null;
  let byRiskTier = null;
  let escalateOnAttempt = null;
  let fallback = null;

  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    if (raw.byKind && typeof raw.byKind === "object") {
      const map = {};
      for (const kind of VALID_KINDS) {
        const parsed = parseSingleRoute(raw.byKind[kind]);
        if (parsed) map[kind] = parsed;
      }
      if (Object.keys(map).length > 0) byKind = map;
    }
    if (raw.byRigor && typeof raw.byRigor === "object") {
      const map = {};
      for (const tier of VALID_RIGORS) {
        const parsed = parseSingleRoute(raw.byRigor[tier]);
        if (parsed) map[tier] = parsed;
      }
      if (Object.keys(map).length > 0) byRigor = map;
    }
    if (raw.byRiskTier && typeof raw.byRiskTier === "object") {
      const map = {};
      for (const rt of VALID_RISK_TIERS) {
        const parsed = parseSingleRoute(raw.byRiskTier[rt]);
        if (parsed) map[rt] = parsed;
      }
      if (Object.keys(map).length > 0) byRiskTier = map;
    }
    if (raw.escalateOnAttempt && typeof raw.escalateOnAttempt === "object") {
      const parsed = parseSingleRoute(raw.escalateOnAttempt);
      if (parsed) {
        const minAttempt = Number.isInteger(raw.escalateOnAttempt.minAttempt) && raw.escalateOnAttempt.minAttempt >= 2
          ? raw.escalateOnAttempt.minAttempt
          : 2;
        escalateOnAttempt = { minAttempt, ...parsed };
      }
    }
    if (raw.fallback === "main") {
      fallback = "main";
    } else if (raw.fallback === false) {
      fallback = false;
    } else if (raw.fallback !== undefined && raw.fallback !== null) {
      const parsedFb = parseSingleRoute(raw.fallback);
      if (parsedFb) fallback = parsedFb;
    }
  }

  if (!base && !byKind && !byRigor && !byRiskTier && !escalateOnAttempt && fallback === null) return null;
  return {
    ...(base ?? {}),
    ...(byKind ? { byKind } : {}),
    ...(byRigor ? { byRigor } : {}),
    ...(byRiskTier ? { byRiskTier } : {}),
    ...(escalateOnAttempt ? { escalateOnAttempt } : {}),
    ...(fallback !== null ? { fallback } : {}),
  };
}

const EFFORT_LADDER = ["low", "medium", "high"];

/**
 * v2.3 Fast-First Triage：慢思考/重型推理模型 → 同家族低延迟非推理兄弟模型映射表。
 * 仅在非 strict、非 ask、attempt === 1、未显式指定 reviewerModel 且开启 enableFastTriage 时启用；
 * 若兄弟模型在当前 Provider 不可用，spawnReviewer 会自动 1 次回落到主会话原模型；
 * 若快速分诊发现高风险歧义，审查员可提交 escalate:true 透明升档至主推理模型复审。
 */
export const FAST_SIBLING_MAP = Object.freeze({
  "deepseek-reasoner": "deepseek-chat",
  "deepseek-r1": "deepseek-chat",
  "o1": "gpt-4o-mini",
  "o1-pro": "gpt-4o",
  "o3": "o4-mini",
  "o3-pro": "o4-mini",
  "claude-opus-4": "claude-sonnet-4",
  "claude-opus-4-1": "claude-sonnet-4",
  "gemini-2.5-pro": "gemini-2.5-flash",
});

// 已知支持 reasoning_effort 参数的推理快兄弟白名单（其余如 gpt-4o-mini / deepseek-chat 必须清空 reasoningEffort 防 HTTP 400）
const REASONING_CAPABLE_FAST_SIBLINGS = new Set(["o4-mini"]);
const FAST_SIBLING_KEYS_BY_LEN = Object.keys(FAST_SIBLING_MAP).sort((a, b) => b.length - a.length);

export function resolveFastTriageModel(model) {
  if (typeof model !== "string" || !model.trim()) return null;
  const clean = model.trim();
  const slashIdx = clean.lastIndexOf("/");
  const prefix = slashIdx >= 0 ? clean.slice(0, slashIdx + 1) : "";
  const base = (slashIdx >= 0 ? clean.slice(slashIdx + 1) : clean).toLowerCase();
  if (Object.hasOwn(FAST_SIBLING_MAP, base)) {
    return prefix + FAST_SIBLING_MAP[base];
  }
  // 支持 provider 前缀与日期/版本后缀匹配（按键长降序防 o1 抢先吞掉 o1-pro，同时排除 o1-mini/o3-mini 等已是快模型）
  for (const slowKey of FAST_SIBLING_KEYS_BY_LEN) {
    if (base.startsWith(slowKey + "-")) {
      const suffix = base.slice(slowKey.length + 1);
      if (/^(?:mini|flash|nano|haiku|fast)\b/u.test(suffix)) return null;
      return prefix + FAST_SIBLING_MAP[slowKey];
    }
  }
  return null;
}

function bumpReasoningEffort(current) {
  if (typeof current !== "string") return undefined;
  const idx = EFFORT_LADDER.indexOf(current.trim().toLowerCase());
  if (idx < 0) return current;
  return EFFORT_LADDER[Math.min(EFFORT_LADDER.length - 1, idx + 1)];
}

function stepDownReasoningEffort(current) {
  if (typeof current !== "string") return undefined;
  const idx = EFFORT_LADDER.indexOf(current.trim().toLowerCase());
  if (idx < 0) return current;
  return EFFORT_LADDER[Math.max(0, idx - 1)];
}

/**
 * 结合主会话 options 与角色路由，推导子会话的 agentOptions。
 * 优先级（从低到高）：主会话 → route 基线 → byKind → byRiskTier → byRigor → escalateOnAttempt。
 * 若主会话本身已配置 reasoningEffort（证明端点支持），且未显式覆盖 effort 且模型未切换：
 *   - strict / ask / attempt >= 2：安全升一档（low→medium→high）；
 *   - express / show / turbo+plan（且 attempt === 1、非 strict/ask）：安全降一档（high→medium→low），压低轻量审查延迟。
 */
export function resolveAgentOptions(
  main,
  route,
  { kind, attempt = 1, rigor = null, riskTier = null, efficiencyProfile = null, enableFastTriage = false, escalatedFromFastTriage = false, forceFastTriage = false } = {},
) {
  const base = main && main.options && typeof main.options === "object" ? main.options : null;
  const normalized = normalizeModelRoute(route);
  const kindOverride = kind && normalized?.byKind?.[kind] ? normalized.byKind[kind] : null;
  const riskOverride = riskTier && normalized?.byRiskTier?.[riskTier] ? normalized.byRiskTier[riskTier] : null;
  const rigorOverride = rigor && normalized?.byRigor?.[rigor] ? normalized.byRigor[rigor] : null;
  const attemptOverride = normalized?.escalateOnAttempt && attempt >= normalized.escalateOnAttempt.minAttempt
    ? normalized.escalateOnAttempt
    : null;

  const hasBaseRoute = Boolean(normalized && (normalized.provider || normalized.model || normalized.reasoningEffort !== undefined));
  const hasExplicit = Boolean(hasBaseRoute || kindOverride || riskOverride || rigorOverride || attemptOverride);
  const effective = hasExplicit
    ? {
        ...(hasBaseRoute ? {
          ...(normalized.provider ? { provider: normalized.provider } : {}),
          ...(normalized.model ? { model: normalized.model } : {}),
          ...(normalized.reasoningEffort !== undefined ? { reasoningEffort: normalized.reasoningEffort } : {}),
        } : {}),
        ...(kindOverride ?? {}),
        ...(riskOverride ?? {}),
        ...(rigorOverride ?? {}),
        ...(attemptOverride ? {
          ...(attemptOverride.provider ? { provider: attemptOverride.provider } : {}),
          ...(attemptOverride.model ? { model: attemptOverride.model } : {}),
          ...(attemptOverride.reasoningEffort ? { reasoningEffort: attemptOverride.reasoningEffort } : {}),
        } : {}),
      }
    : null;

  const rest = base ? Object.fromEntries(
    Object.entries(base).filter(([k]) => !["provider", "model", "reasoningEffort"].includes(k)),
  ) : {};

  const baseProvider = nonEmpty(base?.provider);
  const baseModel = nonEmpty(base?.model);
  const provider = effective?.provider ?? baseProvider;
  let model = effective?.model ?? baseModel;
  if (!provider || !model) return null;

  const sameModelAsBase = provider === baseProvider && model === baseModel;
  let reasoningEffort = effective?.reasoningEffort !== undefined
    ? effective.reasoningEffort
    : (sameModelAsBase ? base?.reasoningEffort : undefined);

  // v2.3 Fast-First Triage：当主会话为慢思考模型且本轮属轻量分诊（或用户手动强制快审重试），路由到同家族快模型
  let fastTriage = false;
  const eligibleFastTriage = forceFastTriage === true || (
    enableFastTriage === true &&
    !escalatedFromFastTriage &&
    !hasExplicit &&
    attempt <= 1 &&
    rigor !== "strict" &&
    riskTier !== "ask" &&
    (kind === "plan" || kind === "stage")
  );
  if (eligibleFastTriage) {
    const fastSibling = resolveFastTriageModel(model);
    if (fastSibling && fastSibling !== model) {
      model = fastSibling;
      fastTriage = true;
      const siblingBase = fastSibling.slice(fastSibling.lastIndexOf("/") + 1).toLowerCase();
      if (reasoningEffort !== undefined) {
        reasoningEffort = REASONING_CAPABLE_FAST_SIBLINGS.has(siblingBase)
          ? stepDownReasoningEffort(reasoningEffort)
          : undefined;
      }
    }
  }

  // 仅当保持主会话同模型、端点本身声明了 reasoningEffort 且路由未显式覆盖时，按风险轨/严格度安全升降档
  if (!fastTriage && sameModelAsBase && effective?.reasoningEffort === undefined && base?.reasoningEffort !== undefined) {
    if (attempt >= 2 || rigor === "strict" || riskTier === "ask") {
      reasoningEffort = bumpReasoningEffort(base.reasoningEffort);
    } else if (
      attempt <= 1 &&
      (rigor === "express" || riskTier === "show" || (kind === "plan" && efficiencyProfile === "turbo"))
    ) {
      reasoningEffort = stepDownReasoningEffort(base.reasoningEffort);
    }
  }

  return {
    ...rest,
    provider,
    model,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(fastTriage ? { _fastTriage: true } : {}),
  };
}

/**
 * 当自定义 reviewerModel 因提供商/模型基建错误失败时，推导单次安全回落模型（默认回落至主会话继承模型）。
 * 若配置 fallback: false 或当前选项已与回落目标相同，返回 null 防止越权回落或死循环。
 */
export function resolveFallbackAgentOptions(main, route, failedOptions) {
  const base = main && main.options && typeof main.options === "object" ? main.options : null;
  const normalized = normalizeModelRoute(route);
  if (normalized?.fallback === false) return null;
  const rest = base ? Object.fromEntries(
    Object.entries(base).filter(([k]) => !["provider", "model", "reasoningEffort"].includes(k)),
  ) : {};

  const baseProvider = nonEmpty(base?.provider);
  const baseModel = nonEmpty(base?.model);
  let targetProvider = baseProvider;
  let targetModel = baseModel;
  let targetEffort = base?.reasoningEffort;

  if (normalized?.fallback && normalized.fallback !== "main") {
    targetProvider = normalized.fallback.provider ?? targetProvider;
    targetModel = normalized.fallback.model ?? targetModel;
    const sameAsBase = targetProvider === baseProvider && targetModel === baseModel;
    targetEffort = normalized.fallback.reasoningEffort !== undefined
      ? normalized.fallback.reasoningEffort
      : (sameAsBase ? base?.reasoningEffort : undefined);
  }

  if (!targetProvider || !targetModel) return null;
  if (
    failedOptions &&
    failedOptions.provider === targetProvider &&
    failedOptions.model === targetModel &&
    (failedOptions.reasoningEffort ?? null) === (targetEffort ?? null)
  ) {
    return null;
  }
  return {
    ...rest,
    provider: targetProvider,
    model: targetModel,
    ...(targetEffort === undefined ? {} : { reasoningEffort: targetEffort }),
  };
}

/** 记录到 reviewJobs[] / workers[] 的轻量模型元数据（便于审阅与排障）。 */
export function summarizeModelRoute(resolved, main) {
  if (!resolved) return null;
  const base = main?.options;
  const inherited = Boolean(
    base &&
    base.provider === resolved.provider &&
    base.model === resolved.model &&
    (base.reasoningEffort ?? null) === (resolved.reasoningEffort ?? null),
  );
  return {
    provider: resolved.provider,
    model: resolved.model,
    ...(resolved.reasoningEffort === undefined ? {} : { reasoningEffort: resolved.reasoningEffort }),
    inherited,
  };
}
