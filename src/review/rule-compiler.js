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
import { isSafeRegexPattern } from "../common.js";
export { isSafeRegexPattern };

const MAX_COMPILED_RULES = 64;
const BACKTICK_TOKEN_RE = /`([^`\r\n]{3,80})`/gu;

function escapeRegexLiteral(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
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

function sanitizeLoadedRule(r) {
  if (!r || typeof r !== "object" || !isSafeRegexPattern(r.pattern)) return null;
  const rawId = typeof r.id === "string" ? r.id.trim().replace(/[^a-zA-Z0-9._-]/gu, "_").slice(0, 64) : "";
  if (!rawId) return null;
  const rawQuestion = typeof r.question === "string" ? sanitizeLessonText(r.question).slice(0, 220) : "";
  if (rawQuestion && isPoisonedLessonText(rawQuestion)) return null;
  return {
    ...r,
    id: rawId,
    question: rawQuestion || "命中项目编译防回归规则",
  };
}

async function readRulesFile(filePath) {
  if (!filePath) return [];
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.rules) ? parsed.rules : []);
    return list.map(sanitizeLoadedRule).filter(Boolean);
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
    // 按 projectKey 独立限容，避免项目 B 的规则把项目 A 的规则挤掉
    const perProject = new Map();
    for (const item of byKey.values()) {
      const pk = item.projectKey ?? "";
      if (!perProject.has(pk)) perProject.set(pk, []);
      perProject.get(pk).push(item);
    }
    const list = [];
    for (const items of perProject.values()) {
      list.push(...items.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, MAX_COMPILED_RULES));
    }
    const projectTotal = (perProject.get(projectKey) ?? []).length;
    await atomicWriteJson(file, { schemaVersion: 1, updatedAt: Date.now(), rules: list });
    return { ok: true, rule: record, total: Math.min(projectTotal, MAX_COMPILED_RULES) };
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
    const anchorFile = typeof f.anchor === "string" && !/^\d+:/u.test(f.anchor)
      ? f.anchor.replace(/:\d+(?::[0-9a-z]{2,3})?$/iu, "").trim()
      : "";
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
