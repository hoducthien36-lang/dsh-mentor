/**
 * v2.4 · 「错一次永不再犯」声明式规则编译器（Never-Again Declarative Rule Compiler）
 *
 * 灵感来源：瑞士奶酪模型 + OpenAI《Harness Engineering》+ 狂想 #4
 * 核心机制：
 *   - 把审查员抓出的真实阻断 Bug（或人工 `/mentor guard add`）编译成 <5ms 零依赖的
 *     声明式正则探针规则，持久化至 `<stateDir>/compiled-guards.json`（同时支持只读加载
 *     仓库内人工提交的 `<workspaceRoot>/.mentor/guards.json`）；
 *   - 严格内建 ReDoS 防护（禁止嵌套量词与超长正则），绝不卡死主循环；
 *   - 规则自动注入 `extractDiffHazards()`，让团队每次踩坑永久变成免费确定性防线。
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { normalizeProjectKey, sanitizeLessonText, isPoisonedLessonText } from "../runtime/lessons.js";
import { serializeFileOp, atomicWriteJson } from "../runtime/atomic-json.js";

const MAX_COMPILED_RULES = 64;
const MAX_PATTERN_LEN = 160;
const MAX_QUANTIFIERS_PER_PATTERN = 10;
const BACKREF_RE = /\\[1-9]/u;
const CHAINED_WILDCARD_RE = /(?:\.[+*][?]?){3,}|(?:\.\*[^.\r\n]{0,6}){3,}/u;
// 拦截 >=3 个连续/相邻带重复量词的原子（如 \w+\w+\w+、a+a+a+、[a-z]*[a-z]*[a-z]*），防止多项式回溯
const ADJACENT_QUANTIFIED_RE = /(?:(?:\\.|\[[^\]]*\]|[^\\()[\]|+*?{}])(?:[+*]|\{\d+,?\d*\})[?]?){3,}/u;
const BACKTICK_TOKEN_RE = /`([^`\r\n]{3,80})`/gu;

function escapeRegexLiteral(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** 括号深度扫描：拦截一切带外层量词的嵌套量词（含 ? 与 {m,n}）、带外层量词的分支交替、以及过多量词，彻底防御 ReDoS。 */
function hasReDoSQuantifierHazard(pattern) {
  let inCharClass = false;
  let totalQuantifiers = 0;
  const stack = []; // [{ hasInnerQuantifier, hasAlternation }]
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "[" && !inCharClass) {
      inCharClass = true;
      continue;
    }
    if (ch === "]" && inCharClass) {
      inCharClass = false;
      continue;
    }
    if (inCharClass) continue;
    if (ch === "(") {
      stack.push({ hasInnerQuantifier: false, hasAlternation: false });
      continue;
    }
    if (ch === "|" && stack.length > 0) {
      stack[stack.length - 1].hasAlternation = true;
      continue;
    }
    if (ch === ")") {
      const frame = stack.pop();
      if (!frame) continue;
      // 查看紧随 `)` 之后是否存在外层量词 (+ / * / {m,n})
      let j = i + 1;
      while (j < pattern.length && pattern[j] === " ") j += 1;
      const nextCh = pattern[j] ?? "";
      const outerQuantified = nextCh === "+" || nextCh === "*" || nextCh === "{";
      if (outerQuantified && (frame.hasInnerQuantifier || frame.hasAlternation)) {
        return true;
      }
      if (stack.length > 0) {
        if (frame.hasInnerQuantifier || outerQuantified || nextCh === "?") stack[stack.length - 1].hasInnerQuantifier = true;
        if (frame.hasAlternation) stack[stack.length - 1].hasAlternation = true;
      }
      continue;
    }
    const prevCh = i > 0 ? pattern[i - 1] : "";
    // 排除 (?: / (?= / (?! 分组前缀与 +? / *? / ?? / {m,n}? 懒惰修饰符
    const isOptionalQuantifier = ch === "?" && prevCh !== "(" && prevCh !== "+" && prevCh !== "*" && prevCh !== "?" && prevCh !== "}";
    if (ch === "+" || ch === "*" || ch === "{" || isOptionalQuantifier) {
      totalQuantifiers += 1;
      if (totalQuantifiers > MAX_QUANTIFIERS_PER_PATTERN) return true;
      if (stack.length > 0) {
        stack[stack.length - 1].hasInnerQuantifier = true;
      }
    }
  }
  return false;
}

/** 校验自定义/编译正则的安全性（长度限制 + 括号深度 ReDoS 防护 + 禁反向引用与连续量词 + 语法可编译）。 */
export function isSafeRegexPattern(patternStr) {
  if (typeof patternStr !== "string") return false;
  const trimmed = patternStr.trim();
  if (!trimmed || trimmed.length > MAX_PATTERN_LEN) return false;
  if (BACKREF_RE.test(trimmed) || CHAINED_WILDCARD_RE.test(trimmed) || ADJACENT_QUANTIFIED_RE.test(trimmed)) return false;
  if (hasReDoSQuantifierHazard(trimmed)) return false;
  try {
    new RegExp(trimmed, "u");
    return true;
  } catch {
    return false;
  }
}

const CODE_TOKEN_SHAPE_RE = /[A-Za-z_][A-Za-z0-9_.]*\s*\(|===|!==|[A-Za-z_]+\.[A-Za-z_]+|[a-z][A-Za-z0-9]*[A-Z][A-Za-z0-9_]*|[a-z][a-z0-9]*_[a-z0-9_]+/u;

function inferPatternFromFinding(finding) {
  const quotes = Array.isArray(finding?.quotes) ? finding.quotes : [];
  for (const q of quotes) {
    const clean = String(q ?? "").trim();
    if (clean.length >= 4 && clean.length <= 72 && CODE_TOKEN_SHAPE_RE.test(clean)) {
      return escapeRegexLiteral(clean);
    }
  }
  const text = String(finding?.text ?? "");
  BACKTICK_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = BACKTICK_TOKEN_RE.exec(text)) !== null) {
    const token = m[1].trim();
    if (token.length >= 4 && token.length <= 64 && CODE_TOKEN_SHAPE_RE.test(token)) {
      return escapeRegexLiteral(token);
    }
  }
  return null;
}

/**
 * 将单条闭环阻断 finding 或显式规格编译为可执行的 `<5ms` 负空间探针规则。
 */
export function compileFindingToGuardRule(finding, {
  id = null,
  pattern = null,
  fileGlob = "*",
  severity = "high",
  question = null,
} = {}) {
  const rawText = sanitizeLessonText(finding?.text ?? question ?? "");
  if (!rawText || isPoisonedLessonText(rawText)) {
    return { ok: false, reason: "empty-or-poisoned-rule" };
  }
  const resolvedPattern = typeof pattern === "string" && pattern.trim()
    ? pattern.trim()
    : inferPatternFromFinding(finding);
  if (!resolvedPattern || !isSafeRegexPattern(resolvedPattern)) {
    return { ok: false, reason: "no-safe-code-pattern" };
  }
  const cleanGlob = String(fileGlob || "*").trim().replace(/\\/gu, "/").replace(/^\.\//u, "") || "*";
  const hash = createHash("sha256").update(`${cleanGlob}|${resolvedPattern}`, "utf8").digest("hex").slice(0, 8).toUpperCase();
  const ruleId = typeof id === "string" && id.trim()
    ? id.trim().toUpperCase().replace(/[^A-Z0-9_-]/gu, "_").slice(0, 48)
    : `COMPILED_${hash}`;
  const cleanQuestion = sanitizeLessonText(question || `命中项目自编译防回归规则：${rawText}`);
  return {
    ok: true,
    rule: {
      id: ruleId,
      severity: severity === "medium" ? "medium" : "high",
      fileGlob: cleanGlob,
      pattern: resolvedPattern,
      question: cleanQuestion,
      sourceFindingId: finding?.id ?? null,
      compiledAt: Date.now(),
    },
  };
}

function compiledGuardsFilePath(stateDir) {
  return stateDir ? path.join(stateDir, "compiled-guards.json") : null;
}

async function readRulesFile(filePath) {
  if (!filePath) return [];
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.rules) ? parsed.rules : []);
    return list.filter((r) => r && typeof r === "object" && isSafeRegexPattern(r.pattern));
  } catch {
    return [];
  }
}

/**
 * 加载当前项目全部可用自定义/编译规则（合并 stateDir/compiled-guards.json + 仓库 .mentor/guards.json）。
 */
export async function loadCompiledGuardRules({ stateDir = "", workspaceRoot = "" } = {}) {
  const projectKey = normalizeProjectKey(workspaceRoot);
  const [stateRules, repoRules] = await Promise.all([
    readRulesFile(compiledGuardsFilePath(stateDir)),
    workspaceRoot ? readRulesFile(path.join(workspaceRoot, ".mentor", "guards.json")) : Promise.resolve([]),
  ]);
  const scopedState = stateRules.filter((r) => !projectKey || !r.projectKey || r.projectKey === projectKey);
  const merged = new Map();
  for (const r of [...repoRules, ...scopedState]) {
    if (!r?.id || !isSafeRegexPattern(r.pattern)) continue;
    merged.set(r.id, r);
  }
  return [...merged.values()].slice(0, MAX_COMPILED_RULES);
}

/** 持久化一条编译规则到 stateDir/compiled-guards.json（串行原子写盘，幂等按 id 覆盖）。 */
export async function saveCompiledGuardRule(stateDir, workspaceRoot, rule) {
  const file = compiledGuardsFilePath(stateDir);
  if (!file) return { ok: false, reason: "no-stateDir" };
  if (!rule || !isSafeRegexPattern(rule.pattern)) return { ok: false, reason: "invalid-rule" };
  const projectKey = normalizeProjectKey(workspaceRoot);
  return serializeFileOp(file, async () => {
    const existing = await readRulesFile(file);
    const byKey = new Map(existing.map((r) => [`${r.projectKey ?? ""}|${r.id}`, r]));
    const record = { ...rule, projectKey, updatedAt: Date.now() };
    byKey.set(`${projectKey}|${record.id}`, record);
    const list = [...byKey.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, MAX_COMPILED_RULES);
    await atomicWriteJson(file, { schemaVersion: 1, updatedAt: Date.now(), rules: list });
    return { ok: true, rule: record, total: list.length };
  });
}

/** 从已完成任务的已闭环 blocking findings 自动编译“错一次永不再犯”防线规则。 */
export async function compileClosedFindingsFromTask(stateDir, task) {
  if (!stateDir || !task || task.phase !== "completed") return { compiled: [] };
  const compiled = [];
  for (const f of Array.isArray(task.findings) ? task.findings : []) {
    if (!f || f.status !== "closed" || f.severity !== "blocking") continue;
    const rev = (task.reviews ?? []).find((r) => r && r.id === f.resolvedByReviewId && r.verdict === "pass" && !r.selfReviewed);
    if (!rev) continue;
    const stage = (task.stages ?? []).find((s) => s && s.id === f.stageId);
    const stageWrites = Array.isArray(stage?.writePaths) ? stage.writePaths.filter((p) => typeof p === "string" && p.trim()) : [];
    const anchorFile = typeof f.anchor === "string" && f.anchor.includes(":") && !/^\d+:/u.test(f.anchor) ? f.anchor.split(":")[0].trim() : "";
    const fileGlob = (typeof f.file === "string" && f.file.trim()) || anchorFile || (stageWrites.length === 1 ? stageWrites[0] : "*");
    const res = compileFindingToGuardRule(f, { fileGlob });
    if (res.ok) {
      const saved = await saveCompiledGuardRule(stateDir, task.workspaceRoot ?? "", res.rule);
      if (saved.ok) compiled.push(saved.rule);
    }
  }
  return { compiled };
}

export async function clearCompiledGuardRules(stateDir, workspaceRoot) {
  const file = compiledGuardsFilePath(stateDir);
  if (!file) return { ok: false, removed: 0 };
  const projectKey = normalizeProjectKey(workspaceRoot);
  return serializeFileOp(file, async () => {
    const existing = await readRulesFile(file);
    const kept = projectKey ? existing.filter((r) => r.projectKey !== projectKey) : [];
    const removed = existing.length - kept.length;
    await atomicWriteJson(file, { schemaVersion: 1, updatedAt: Date.now(), rules: kept });
    return { ok: true, removed, remaining: kept.length };
  });
}
