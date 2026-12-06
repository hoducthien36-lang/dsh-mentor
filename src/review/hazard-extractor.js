/**
 * v2.3 · 5ms 负空间风险探针（Negative-Space Diff Hazard Extractor）
 *
 * 零外部依赖、纯正则扫描 unifiedDiff 的新增行（`+`，排除 `+++`），
 * 提取 10 类跨语言高频致命隐患并生成 ≤4 条带行号的「手术刀级核查问题」，
 * 注入到审查员 Prompt（严格位于 `[MENTOR-CFI-NONCE:...]` 之后，0 破坏 KV Cache 前缀）。
 *
 * 灵感来源：真实实战漏检（json.loads("null") 无根类型校验、裸 except: pass、静默吞异常、
 * 缺 encoding、缺 timeout、SQL 拼接、禁用 lint 等）与 Anthropic/Meta RADAR 负空间审查研究。
 */

import { globMatchesPath, isSafeRegexPattern } from "../common.js";

const MAX_HAZARDS_RETURNED = 6;
const MAX_DIFF_LINES_SCAN = 4000;
const COMMENT_ONLY_LINE_RE = /^(?:\/\/|#(?!\s*(?:noqa|type:\s*ignore))|\/\*|\*(?:\s|$))/iu;

const HUNK_HEADER_RE = /^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/u;
const FILE_HEADER_RE = /^\+\+\+\s+(?:b\/)?(.+)$/u;

const TEST_PATH_RE = /(?:^|\/)(?:__tests__|tests?|spec)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.(?:go|py|rs)$|(?:^|\/)test_[^/]*\.py$/iu;

const HAZARD_RULES = [
  {
    id: "JSON_PARSE_NO_ROOT_TYPE",
    severity: "high",
    pattern: /\b(?:JSON\.parse|json\.loads|json\.load)\s*\(/u,
    windowGuard: /\b(?:isinstance|Array\.isArray|typeof\b|isPlainObject|schema\.parse|zod|pydantic)\b/u,
    question: (f, l) => `${f}:${l} 解析了外部 JSON，若输入为 null / [] / 标量而非预期对象，后续属性访问是否会崩溃？`,
  },
  {
    id: "SWALLOWED_EXCEPTION",
    severity: "high",
    pattern: /(?:catch\s*(?:\([^)]*\))?\s*\{\s*\}|\bexcept(?:\s+[A-Za-z0-9_.,()]+(?:\s+[A-Za-z0-9_.,()]+)*)?\s*:\s*pass\b)/u,
    question: (f, l) => `${f}:${l} 存在空 catch / except: pass 静默吞掉异常，是否会掩盖真实故障或返回错误成功态？`,
  },
  {
    id: "BROAD_CATCH_RETURN_SUCCESS",
    severity: "high",
    pattern: /(?:catch\s*(?:\([^)]*\))?\s*\{[^}]*return\s+(?:true|\{\s*ok\s*:\s*true)|except\b[^:]*:\s*return\s+True\b)/u,
    question: (f, l) => `${f}:${l} 在异常捕获分支直接返回 true/ok:true，是否构成假阳性放行？`,
  },
  {
    id: "LINT_SUPPRESSION",
    severity: "medium",
    pattern: /(?:@ts-ignore|@ts-expect-error|eslint-disable|#\s*noqa\b|#\s*type:\s*ignore\b|\/\/\s*nolint\b)/iu,
    question: (f, l) => `${f}:${l} 新增了静态检查/类型抑制注释，是否绕过了真实类型或安全错误？`,
  },
  {
    id: "FALSY_VS_NULL",
    severity: "medium",
    pattern: /\b(?:port|count|timeout|limit|index|offset|enabled|retries|min|max)\s*\|\|\s*(?!false\b)/u,
    question: (f, l) => `${f}:${l} 对数值/布尔敏感字段使用 || 兜底，当合法值为 0 或 false 时是否会被误覆盖（应考虑 ??）？`,
  },
  {
    id: "IO_NO_ENCODING",
    severity: "medium",
    fileExt: /\.py$/iu,
    pattern: /\bopen\s*\([^)]*\)/u,
    lineExclude: /\bencoding\s*=|["'][rwa+]?b["']/u,
    question: (f, l) => `${f}:${l} Python open() 未显式指定 encoding="utf-8"，在 Windows GBK 默认编码下是否会触发 UnicodeDecodeError？`,
  },
  {
    id: "SUBPROCESS_NO_TIMEOUT",
    severity: "high",
    pattern: /\b(?:subprocess\.(?:run|check_output|check_call|call)|execSync|spawnSync)\s*\(/u,
    windowGuard: /\btimeout\s*[:=]/u,
    question: (f, l) => `${f}:${l} 启动同步子进程未见 timeout 参数，若外部命令挂起是否会永久阻塞主循环？`,
  },
  {
    id: "UNCHECKED_ARGV",
    severity: "medium",
    pattern: /\b(?:sys\.argv\[\s*[1-9]\d*\s*\]|process\.argv\[\s*[2-9]\d*\s*\])/u,
    windowGuard: /\b(?:len\s*\(\s*sys\.argv|process\.argv\.length|argparse|ArgumentParser)\b/u,
    question: (f, l) => `${f}:${l} 直接下标读取 CLI 参数，缺少参数时是否会抛 IndexError/undefined 异常？`,
  },
  {
    id: "SQL_INTERPOLATION",
    severity: "high",
    pattern: /(?:`[^`]*\b(?:SELECT|INSERT|UPDATE|DELETE)\b[^`]*\$\{|f["'][^"']*\b(?:SELECT|INSERT|UPDATE|DELETE)\b[^"']*\{)/iu,
    question: (f, l) => `${f}:${l} 疑似用字符串插值拼接 SQL 语句，是否存在 SQL 注入风险（应改为参数化查询）？`,
  },
  {
    id: "UNSAFE_EVAL_EXEC",
    severity: "high",
    pattern: /\b(?:eval\s*\(|new\s+Function\s*\(|pickle\.loads?\s*\(|yaml\.load\s*\()/u,
    lineExclude: /SafeLoader|CSafeLoader/u,
    question: (f, l) => `${f}:${l} 新增了动态执行/不安全反序列化调用（eval/Function/pickle/yaml.load），输入边界是否严格受控？`,
  },
];

/**
 * 扫描 unifiedDiff 新增行，提取负空间高危隐患（纯函数，<5ms，0 外部依赖）。
 *
 * @param {string} unifiedDiff
 * @param {Array<string|{path?:string}>} [changedFiles]
 * @returns {{ ok: true, hazards: Array<{ rule: string, severity: string, file: string, line: number, excerpt: string, question: string }>, total: number, elapsedMs: number }}
 */
export function extractDiffHazards(unifiedDiff = "", changedFiles = [], { extraRules = [], isSuppressed = null } = {}) {
  const t0 = performance.now();
  const text = String(unifiedDiff ?? "");
  if (!text.trim()) {
    return { ok: true, hazards: [], total: 0, suppressedCount: 0, elapsedMs: 0 };
  }

  // v2.4: 合并内建 10 条规则与项目「错一次永不再犯」编译规则
  const compiledExtras = [];
  for (const r of Array.isArray(extraRules) ? extraRules : []) {
    if (!r || typeof r.pattern !== "string" || !r.id || !isSafeRegexPattern(r.pattern)) continue;
    try {
      const re = new RegExp(r.pattern, "u");
      compiledExtras.push({
        id: r.id,
        severity: r.severity === "medium" ? "medium" : "high",
        fileGlob: r.fileGlob || "*",
        pattern: re,
        question: (f, l) => `${f}:${l} ${r.question || "命中项目编译防回归规则"}`,
        compiled: true,
      });
    } catch {}
  }
  const activeRules = compiledExtras.length ? [...HAZARD_RULES, ...compiledExtras] : HAZARD_RULES;

  const lines = text.split(/\r?\n/u).slice(0, MAX_DIFF_LINES_SCAN);
  const hazards = [];
  const seenKey = new Set();
  let suppressedCount = 0;

  let currentFile = typeof changedFiles?.[0] === "string"
    ? changedFiles[0]
    : (changedFiles?.[0]?.path ?? "unknown");
  let currentLine = 0;

  let hunkStartIdx = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    if (raw.startsWith("+++ ")) {
      const m = raw.match(FILE_HEADER_RE);
      if (m && m[1] !== "/dev/null") {
        currentFile = m[1].trim().replace(/\\/gu, "/");
      }
      hunkStartIdx = i + 1;
      continue;
    }
    if (raw.startsWith("--- ")) {
      hunkStartIdx = i + 1;
      continue;
    }
    if (raw.startsWith("@@ ")) {
      const m = raw.match(HUNK_HEADER_RE);
      if (m) currentLine = Math.max(1, Number(m[1]) || 1);
      hunkStartIdx = i + 1;
      continue;
    }
    if (raw.startsWith("-")) {
      continue;
    }
    if (raw.startsWith("+")) {
      const code = raw.slice(1, 2001);
      const lineNo = Math.max(1, currentLine);
      currentLine += 1;

      const trimmed = code.trim();
      if (!trimmed) continue;
      const isCommentLine = COMMENT_ONLY_LINE_RE.test(trimmed);
      const isTestFile = TEST_PATH_RE.test(currentFile);

      // 构造严格限定在当前 hunk 边界内的 ±4 行上下文窗口，避免跨文件头污染 windowGuard
      const winLines = [];
      for (let k = Math.max(hunkStartIdx, i - 4); k < Math.min(lines.length, i + 5); k += 1) {
        const wl = lines[k];
        if (k > i && (wl.startsWith("+++ ") || wl.startsWith("--- ") || wl.startsWith("@@ ") || wl.startsWith("diff --git "))) break;
        if (wl.startsWith("-")) continue;
        winLines.push((wl.startsWith("+") ? wl.slice(1) : wl).slice(0, 2000));
      }
      const windowText = winLines.join("\n");

      for (const rule of activeRules) {
        // 跳过纯注释行（防止文档/注释提及 eval/json.loads 产生误报），但保留 LINT_SUPPRESSION 扫描
        if (isCommentLine && rule.id !== "LINT_SUPPRESSION") continue;
        // 测试文件跳过注释/falsy/argv 轻告警，仍保留高危扫描
        if (isTestFile && rule.severity !== "high") continue;
        if (rule.fileExt && !rule.fileExt.test(currentFile)) continue;
        if (rule.fileGlob && rule.fileGlob !== "*" && !globMatchesPath(rule.fileGlob, currentFile)) continue;
        if (!rule.pattern.test(code)) continue;
        if (rule.lineExclude && rule.lineExclude.test(code)) continue;
        if (rule.windowGuard && rule.windowGuard.test(windowText)) continue;
        if (typeof isSuppressed === "function" && isSuppressed(rule.id, currentFile)) {
          suppressedCount += 1;
          continue;
        }

        const dedup = `${rule.id}|${currentFile}`;
        if (seenKey.has(dedup)) continue;
        seenKey.add(dedup);

        hazards.push({
          rule: rule.id,
          severity: rule.severity,
          file: currentFile,
          line: lineNo,
          excerpt: trimmed.slice(0, 120),
          question: rule.question(currentFile, lineNo),
          ...(rule.compiled ? { compiled: true } : {}),
        });
      }
      continue;
    }
    if (raw.startsWith(" ")) {
      currentLine += 1;
    }
  }

  hazards.sort((a, b) => {
    const rank = { high: 0, medium: 1 };
    return (rank[a.severity] ?? 2) - (rank[b.severity] ?? 2) || a.file.localeCompare(b.file) || a.line - b.line;
  });

  const capped = hazards.slice(0, MAX_HAZARDS_RETURNED);
  return {
    ok: true,
    hazards: capped,
    total: hazards.length,
    suppressedCount,
    elapsedMs: +(performance.now() - t0).toFixed(3),
  };
}

/** 格式化为审查员 Prompt 中的负空间精准核查问题（最多 4 条，严格位于 CFI-NONCE 之后）。 */
export function formatHazardsForPrompt(hazardResult, { maxItems = 4 } = {}) {
  const list = Array.isArray(hazardResult)
    ? hazardResult
    : (Array.isArray(hazardResult?.hazards) ? hazardResult.hazards : []);
  if (!list.length) return "";
  const items = list.slice(0, maxItems).map((h, idx) => `${idx + 1}. [${h.rule}] ${h.question}`);
  return `负空间风险探针（宿主从 Diff 新增行检出 ${list.length} 处高危疑点，请逐条实证核查或证伪）：\n${items.join("\n")}`;
}
