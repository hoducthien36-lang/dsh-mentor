/**
 * v2.2 M1 · 确定性计划预检器（Deterministic <5ms Plan Pre-Flight Linter）
 *
 * 灵感源自 FlowPlan (Nov 2026) 结构化先验计划核验与真实 DSH 会话复盘
 * （task_mwt8ebjy 曾因遗漏编号要求/未拆分并行/缺回执观测导致 13 轮计划返工、白耗 1,059s）。
 *
 * 分层原则：
 *   · blockingErrors —— 明确违反结构/安全硬契约的缺陷，在进入 60-100s LLM 计划审查前 <5ms 秒级拦截：
 *       1. 重复 criterion.id，或纯空白 criterion.text / stage.title；
 *       2. 同一阶段内重复的 criterionIds 或 dependsOn；
 *       3. writePaths 越界（../ 或绝对逃逸）、命中凭据/密钥敏感文件（.env/.ssh/.git/），
 *          或违反 .mentor/policy.json protectedPaths。
 *   · warnings       —— 高价值启发式告警（不阻断最小夹具，但回传主会话并直嵌 Turn-1 计划审查载荷）：
 *       1. objective 中含编号清单（①②③ / 1. 2. 3.）而 criteria 数量明显少于清单项；
 *       2. 含实跑/测试/退出码语义的验收项未设 observe: true 且阶段无 prechecks；
 *       3. 3+ 阶段完全串行（maxWidth=1）且写域互不相交、缺少 planNotes 串行理由；
 *       4. 冗余传递依赖（C 同时依赖 A 和 B，而 B 已依赖 A）；
 *       5. 明确代码修改任务但 writePaths 为空或使用过宽通配（. / * / ./）；
 *       6. decomposability.coupledPairs 并行写域耦合告警 + extractHighRiskAssumptions 高危假设探测。
 */

import fs from "node:fs";
import path from "node:path";
import { isSensitivePath } from "../review/evidence-reader.js";
import { computeParallelism } from "./parallelism.js";
import { pathsOverlap } from "../tools/parallel.js";
import { globMatchesPath, staticGlobPrefix } from "../common.js";
import { extractHighRiskAssumptions } from "../runtime/verification-intel.js";

const COMMAND_OBSERVE_RE = /(?:实测|运行测试|执行命令|退出码|exit\s*code|stdout|stderr|node\s+--test|npm\s+test|pytest|cargo\s+test|go\s+test)/iu;
const CODE_EDIT_VERB_RE = /(?:修改|重构|修复|新增|实现|编写|更新|refactor|fix|implement|edit|add\s+function|update\s+module)/iu;
const BROAD_WRITE_PATH_RE = /^(?:\.|\.\/*|\*|\*\*|\/)$/u;
const CIRCLED_NUM_RE = /[①②③④⑤⑥⑦⑧⑨⑩]/gu;
const NUMBERED_LINE_RE = /(?:^|\n)\s*(?:\d+[.)、]|\(\d+\))\s+\S/gu;
const BENIGN_ENV_TEMPLATE_RE = /^\.env\.(?:example|sample|template|dist|defaults)$/iu;
const WIN_DRIVE_RELATIVE_RE = /^[a-zA-Z]:(?![\\/])/u;
const WIN_DRIVE_ABS_RE = /^[a-zA-Z]:[\\/]/u;
const UNC_PATH_RE = /^(?:\/\/|\\\\)/u;

function normPosix(p) {
  return String(p ?? "").trim().replace(/\\/gu, "/");
}

function canonicalRelPosix(p) {
  const raw = normPosix(p);
  if (!raw) return "";
  const normalized = path.posix.normalize(raw).replace(/^(?:\.\/)+/u, "");
  return normalized === "." ? "." : normalized;
}

function isSymlinkOutsideRoot(workspaceRoot, relPosix) {
  if (!workspaceRoot || !relPosix) return false;
  try {
    const realRoot = fs.realpathSync(path.resolve(workspaceRoot));
    const outside = (targetPath) => {
      const rel = path.relative(realRoot, targetPath);
      return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
    };
    const checkTarget = (startPath, depth = 0) => {
      if (depth > 16) return true; // fail-closed: 防止超深/循环符号链接
      let probe = startPath;
      while (probe && probe !== path.dirname(probe)) {
        let lst = null;
        try { lst = fs.lstatSync(probe); } catch {}
        if (lst) {
          if (lst.isSymbolicLink()) {
            const parentDir = path.dirname(probe);
            try {
              const realParent = fs.realpathSync(parentDir);
              if (outside(realParent)) return true;
            } catch {
              if (checkTarget(parentDir, depth + 1)) return true;
            }
            try {
              const realProbe = fs.realpathSync(probe);
              if (outside(realProbe)) return true;
              return false;
            } catch {
              const rawLink = fs.readlinkSync(probe);
              const resolvedTarget = path.resolve(parentDir, rawLink);
              if (outside(resolvedTarget)) return true;
              return checkTarget(resolvedTarget, depth + 1);
            }
          }
          const realProbe = fs.realpathSync(probe);
          return outside(realProbe);
        }
        probe = path.dirname(probe);
      }
      return false;
    };
    return checkTarget(path.resolve(realRoot, relPosix), 0);
  } catch {}
  return false;
}

function matchesProtectedPattern(relPath, pattern) {
  const norm = canonicalRelPosix(relPath).toLowerCase();
  const rawPat = normPosix(pattern).toLowerCase();
  if (!norm || !rawPat) return false;
  const trailingSlash = rawPat.endsWith("/") && rawPat !== "/";
  const pat = canonicalRelPosix(rawPat);
  if (!pat) return false;
  // 若声明写域为整个仓库根 "." / "**" / "*"，或与受保护路径/通配存在交集，一律拦截
  if (norm === "." || norm === "**" || norm === "**/*" || norm === "*") return true;
  const patPrefix = staticGlobPrefix(pat);
  if (patPrefix && (patPrefix === norm || patPrefix.startsWith(`${norm}/`))) return true;
  if (norm.includes("*") || norm.includes("?")) {
    if (pathsOverlap(norm, pat)) return true;
    if (patPrefix && globMatchesPath(norm, patPrefix)) return true;
  }
  if (pat.endsWith("/**")) {
    const prefix = pat.slice(0, -3).replace(/\/+$/u, "");
    return norm === prefix || norm.startsWith(`${prefix}/`);
  }
  if (pat.endsWith("/*")) {
    const prefix = pat.slice(0, -2).replace(/\/+$/u, "");
    return norm.startsWith(`${prefix}/`) && !norm.slice(prefix.length + 1).includes("/");
  }
  // 纯线性 DP glob 匹配（零回溯 ReDoS），支持 *.lock、**/*.cfg、src/*.config.js、config/**/secret?.json
  if (pat.includes("*") || pat.includes("?")) {
    if (globMatchesPath(pat, norm)) return true;
    if (!pat.includes("/")) {
      const base = norm.slice(norm.lastIndexOf("/") + 1);
      if (globMatchesPath(pat, base)) return true;
    }
    return false;
  }
  if (trailingSlash) {
    const clean = pat.replace(/\/+$/u, "");
    return norm === clean || norm.startsWith(`${clean}/`);
  }
  return norm === pat || norm.startsWith(`${pat}/`);
}

function detectRedundantDeps(stages) {
  const byId = new Map();
  for (const s of stages) {
    if (s?.id) byId.set(s.id, Array.isArray(s.dependsOn) ? s.dependsOn : []);
  }
  const reachable = (start, skipDirect) => {
    const visited = new Set();
    const stack = (byId.get(start) ?? []).filter((d) => d !== skipDirect);
    while (stack.length > 0) {
      const cur = stack.pop();
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const next of byId.get(cur) ?? []) {
        if (!visited.has(next)) stack.push(next);
      }
    }
    return visited;
  };
  const redundant = [];
  for (const s of stages) {
    if (!s?.id || !Array.isArray(s.dependsOn) || s.dependsOn.length < 2) continue;
    for (const dep of s.dependsOn) {
      const viaOthers = reachable(s.id, dep);
      if (viaOthers.has(dep)) {
        redundant.push({ stageId: s.id, redundantDep: dep });
      }
    }
  }
  return redundant;
}

/**
 * 纯函数确定性计划预检（<5ms，0 磁盘/网络 I/O）。
 */
export function lintPlanPreflight({
  objective = "",
  criteria = [],
  stages = [],
  planNotes = "",
  workspaceRoot = null,
  repoPolicy = null,
  decomposability = null,
} = {}) {
  const blockingErrors = [];
  const warnings = [];
  const criteriaList = Array.isArray(criteria) ? criteria : [];
  const stageList = Array.isArray(stages) ? stages : [];

  // 1) Blocking: 重复 criterion.id / 空文本
  const seenCriteria = new Set();
  for (const c of criteriaList) {
    const id = typeof c?.id === "string" ? c.id.trim() : "";
    if (id) {
      if (seenCriteria.has(id)) {
        blockingErrors.push({ code: "DUP_CRITERION_ID", message: `验收项 id 重复：${id}`, criterionId: id });
      }
      seenCriteria.add(id);
    }
    if (c && typeof c.text === "string" && c.text.trim().length === 0) {
      blockingErrors.push({ code: "EMPTY_CRITERION_TEXT", message: `验收项 ${id || "?"} 文本为空`, criterionId: id || null });
    }
  }

  // 2) Blocking: 阶段内重复 criterionIds / dependsOn，空白标题，及危险/越界/受保护 writePaths
  const protectedPaths = Array.isArray(repoPolicy?.protectedPaths) ? repoPolicy.protectedPaths : [];
  for (const s of stageList) {
    const sid = typeof s?.id === "string" ? s.id.trim() : "?";
    if (s && typeof s.title === "string" && s.title.trim().length === 0) {
      blockingErrors.push({ code: "EMPTY_STAGE_TITLE", message: `阶段 ${sid} 标题为空`, stageId: sid });
    }
    if (Array.isArray(s?.criterionIds)) {
      const seen = new Set();
      for (const cid of s.criterionIds) {
        if (seen.has(cid)) {
          blockingErrors.push({ code: "DUP_STAGE_CRITERION", message: `阶段 ${sid} 重复声明验收项 ${cid}`, stageId: sid, criterionId: cid });
        }
        seen.add(cid);
      }
    }
    if (Array.isArray(s?.dependsOn)) {
      const seen = new Set();
      for (const dep of s.dependsOn) {
        if (seen.has(dep)) {
          blockingErrors.push({ code: "DUP_STAGE_DEP", message: `阶段 ${sid} 重复声明依赖 ${dep}`, stageId: sid, dep });
        }
        seen.add(dep);
      }
    }
    for (const rawWp of Array.isArray(s?.writePaths) ? s.writePaths : []) {
      const trimmed = String(rawWp ?? "").trim();
      const wp = normPosix(trimmed);
      if (!wp) continue;
      // 1) 拦截 Windows 盘符相对路径（如 C:..\outside.js）与原始 .. 片段
      if (WIN_DRIVE_RELATIVE_RE.test(trimmed)) {
        blockingErrors.push({ code: "WRITE_PATH_ESCAPE", message: `阶段 ${sid} 的 writePath 含非法盘符相对路径：${wp}`, stageId: sid, path: wp });
        continue;
      }
      const isAbsLike = path.isAbsolute(trimmed) || WIN_DRIVE_ABS_RE.test(trimmed) || UNC_PATH_RE.test(trimmed) || wp.startsWith("/");
      let canonRel = "";
      if (isAbsLike) {
        if (!workspaceRoot) {
          blockingErrors.push({ code: "WRITE_PATH_OUTSIDE_WORKSPACE", message: `阶段 ${sid} 在未绑定工作区时禁止绝对 writePath：${wp}`, stageId: sid, path: wp });
          continue;
        }
        const rel = path.relative(path.resolve(workspaceRoot), path.resolve(trimmed));
        if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
          blockingErrors.push({ code: "WRITE_PATH_OUTSIDE_WORKSPACE", message: `阶段 ${sid} 的绝对 writePath 超出工作区：${wp}`, stageId: sid, path: wp });
          continue;
        }
        canonRel = rel === "" ? "." : canonicalRelPosix(rel);
      } else {
        canonRel = canonicalRelPosix(wp);
        if (canonRel === ".." || canonRel.startsWith("../") || wp.split("/").includes("..")) {
          blockingErrors.push({ code: "WRITE_PATH_ESCAPE", message: `阶段 ${sid} 的 writePath 含父目录逃逸：${wp}`, stageId: sid, path: wp });
          continue;
        }
      }
      if (workspaceRoot && canonRel && canonRel !== "." && isSymlinkOutsideRoot(workspaceRoot, canonRel)) {
        blockingErrors.push({ code: "WRITE_PATH_OUTSIDE_WORKSPACE", message: `阶段 ${sid} 的 writePath 经符号链接逃逸出工作区：${wp}`, stageId: sid, path: wp });
        continue;
      }
      const canonSegs = canonRel.split("/").filter(Boolean);
      const baseName = canonSegs[canonSegs.length - 1] ?? "";
      const isBenignEnvTemplate = BENIGN_ENV_TEMPLATE_RE.test(baseName);
      if (canonSegs.some((seg) => seg.toLowerCase() === ".git") || (!isBenignEnvTemplate && isSensitivePath(canonRel))) {
        blockingErrors.push({ code: "WRITE_PATH_SENSITIVE", message: `阶段 ${sid} 的 writePath 触及敏感凭据或 .git 目录：${wp}`, stageId: sid, path: wp });
        continue;
      }
      if (protectedPaths.some((pat) => matchesProtectedPattern(canonRel, pat))) {
        blockingErrors.push({ code: "WRITE_PATH_PROTECTED", message: `阶段 ${sid} 的 writePath 违反仓库 .mentor/policy.json protectedPaths：${wp}`, stageId: sid, path: wp });
      }
    }
  }

  // 3) Warning: objective 中的编号需求数显著大于 criteria 数
  const objText = String(objective ?? "");
  const circledMatches = objText.match(CIRCLED_NUM_RE) ?? [];
  const numberedMatches = objText.match(NUMBERED_LINE_RE) ?? [];
  const expectedItems = Math.max(new Set(circledMatches).size, numberedMatches.length);
  if (expectedItems >= 3 && criteriaList.length < expectedItems) {
    warnings.push({
      code: "OBJECTIVE_NUMBERED_GAP",
      message: `任务目标列出 ${expectedItems} 项编号要求，但当前仅定义 ${criteriaList.length} 条验收项，请核对是否遗漏需求`,
    });
  }

  // 4) Warning: 含实跑/测试命令语义的验收项既无 observe 又无阶段 prechecks
  const stageByCriterion = new Map();
  for (const s of stageList) {
    for (const cid of Array.isArray(s?.criterionIds) ? s.criterionIds : []) {
      stageByCriterion.set(cid, s);
    }
  }
  for (const c of criteriaList) {
    if (!c || (c.observe && typeof c.observe === "object")) continue;
    if (COMMAND_OBSERVE_RE.test(String(c.text ?? ""))) {
      const ownerStage = stageByCriterion.get(c.id);
      const hasPrechecks = Array.isArray(ownerStage?.prechecks) && ownerStage.prechecks.length > 0;
      if (!hasPrechecks) {
        warnings.push({
          code: "MISSING_OBSERVE_FOR_COMMAND",
          criterionId: c.id,
          message: `验收项 ${c.id} 要求实测命令/测试结果，建议配置结构化 observe（如 { tool, outcome }）或为所属阶段配置 prechecks 以获取宿主回执`,
        });
      }
    }
  }

  // 5) Warning: 3+ 阶段完全串行但写域不重叠且无 planNotes 理由
  if (stageList.length >= 3) {
    try {
      const pReport = computeParallelism(stageList);
      const stageNotesText = stageList.map((s) => `${s?.notes ?? ""} ${s?.rationale ?? ""}`).join(" ").trim();
      const notesLen = Math.max(String(planNotes ?? "").trim().length, stageNotesText.length);
      if (pReport.maxWidth === 1 && notesLen < 12) {
        let disjointPairs = 0;
        for (let i = 0; i < stageList.length - 1; i += 1) {
          const aW = stageList[i]?.writePaths ?? [];
          const bW = stageList[i + 1]?.writePaths ?? [];
          if (aW.length > 0 && bW.length > 0 && !aW.some((x) => bW.some((y) => pathsOverlap(x, y)))) {
            disjointPairs += 1;
          }
        }
        if (disjointPairs > 0) {
          warnings.push({
            code: "SERIAL_CHAIN_NO_JUSTIFICATION",
            message: `${stageList.length} 个阶段完全串行（并发宽度=1）但存在 ${disjointPairs} 组互不冲突的写域；建议拆并行或在 planNotes 说明串行原因`,
          });
        }
      }
    } catch {}
  }

  // 6) Warning: 冗余传递依赖
  const redundantDeps = detectRedundantDeps(stageList);
  if (redundantDeps.length > 0) {
    warnings.push({
      code: "REDUNDANT_TRANSITIVE_DEP",
      message: `存在 ${redundantDeps.length} 条冗余传递依赖：${redundantDeps.slice(0, 3).map((d) => `${d.stageId}→${d.redundantDep}`).join("、")}`,
      items: redundantDeps.slice(0, 6),
    });
  }

  // 7) Warning: 代码改动阶段缺失或过宽 writePaths
  for (const s of stageList) {
    const wps = Array.isArray(s?.writePaths) ? s.writePaths : [];
    const broad = wps.filter((p) => BROAD_WRITE_PATH_RE.test(normPosix(p)));
    if (broad.length > 0) {
      warnings.push({
        code: "BROAD_WRITE_PATH",
        stageId: s.id,
        message: `阶段 ${s.id} 使用了过宽 writePaths（${broad.join("、")}），建议收窄到具体目录或文件`,
      });
    } else if (wps.length === 0 && CODE_EDIT_VERB_RE.test(`${s?.title ?? ""} ${s?.description ?? ""}`)) {
      warnings.push({
        code: "MISSING_WRITE_PATHS_ON_EDIT_STAGE",
        stageId: s.id,
        message: `阶段 ${s.id} 含修改类动词但未声明 writePaths，建议补充写域以启用精准越界审计`,
      });
    }
  }

  // 8) Warning: 并行写域耦合 + 高危假设探测
  if (Array.isArray(decomposability?.coupledPairs) && decomposability.coupledPairs.length > 0) {
    warnings.push({
      code: "COUPLED_PARALLEL_STAGES",
      message: `检出 ${decomposability.coupledPairs.length} 组存在传递依赖耦合的并行阶段，建议串行化或加 Wave 0 契约锁`,
    });
  }
  const highRiskAssumptions = extractHighRiskAssumptions({ objective: objText, stages: stageList });

  const summary = blockingErrors.length > 0
    ? `预检拦截 ${blockingErrors.length} 项硬缺陷`
    : warnings.length > 0
      ? `预检通过（含 ${warnings.length} 条结构提醒）`
      : "预检全绿";

  return {
    ok: blockingErrors.length === 0,
    blockingErrors,
    warnings,
    highRiskAssumptions,
    summary,
  };
}

export function formatPreflightLintSummary(lint) {
  if (!lint) return "";
  const parts = [];
  if (lint.warnings?.length) {
    parts.push(`计划预检提醒（${lint.warnings.length}）：${lint.warnings.slice(0, 4).map((w) => w.message).join("；")}`);
  }
  if (lint.highRiskAssumptions?.length) {
    parts.push(`高危假设待核对：${lint.highRiskAssumptions.slice(0, 3).map((a) => `${a.id}(${a.question})`).join("；")}`);
  }
  return parts.join("\n");
}
