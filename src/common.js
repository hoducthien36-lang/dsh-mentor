/**
 * dsh-mentor Layer-0 纯叶子工具模块（零内部依赖、零 Node 内置依赖）。
 * 统一承载跨层复用的确定性纯函数，杜绝多处私拷贝漂移与冷启动耦合。
 */

/**
 * 确定性规范化 JSON 序列化（对象键按字典序稳定排序）。
 * 与 JSON.stringify 严格对齐：对象中值为 undefined 的属性必须省略，
 * 数组元素中的 undefined / null 序列化为 "null"，避免落盘回读后摘要或 HMAC 失配。
 */
export function canonicalJson(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value === "object" && typeof value.toJSON === "function") {
    return canonicalJson(value.toJSON());
  }
  if (typeof value !== "object") {
    const out = JSON.stringify(value);
    return out === undefined ? "null" : out;
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value)
    .filter((k) => {
      const v = value[k];
      return v !== undefined && typeof v !== "function" && typeof v !== "symbol";
    })
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

/**
 * 提取 POSIX glob 模式中首个通配符（* / ?）之前的静态路径前缀。
 * 例："src/security/**" -> "src/security"，"*.md" -> ""。
 */
export function staticGlobPrefix(pat) {
  const segs = String(pat ?? "").split("/");
  const out = [];
  for (const s of segs) {
    if (!s || s.includes("*") || s.includes("?")) break;
    out.push(s);
  }
  return out.join("/");
}

export function normalizeGlob(pattern) {
  if (typeof pattern !== "string") return "";
  return pattern.trim().replace(/\\/gu, "/").replace(/^\.\//u, "");
}

/** 轻量零依赖线性时间通配符匹配（支持 `*`, `**`, `?` 以及目录前缀；纯 DP 无回溯，彻底杜绝 ReDoS）。 */
export function globMatchesPath(pattern, filePath) {
  const pat = normalizeGlob(pattern);
  const target = normalizeGlob(filePath);
  if (!pat || !target || pat.length > 256 || target.length > 1024) return false;
  const collapsed = pat.replace(/\*{3,}/gu, "**").replace(/(?:\*\*\/)+/gu, "**/");
  const isWin = typeof process !== "undefined" && process.platform === "win32";
  const p = isWin ? collapsed.toLowerCase() : collapsed;
  const t = isWin ? target.toLowerCase() : target;
  if (p === "*" || p === "**" || p === "**/*") return true;
  if (!/[*?]/u.test(p)) {
    const clean = p.replace(/\/+$/u, "");
    return t === clean || t.startsWith(`${clean}/`);
  }
  const tokens = [];
  for (let i = 0; i < p.length; ) {
    if (p.startsWith("**/", i)) {
      tokens.push({ type: "globstar_dir" });
      i += 3;
    } else if (p.startsWith("**", i)) {
      tokens.push({ type: "globstar" });
      i += 2;
    } else if (p[i] === "*") {
      tokens.push({ type: "star" });
      i += 1;
    } else if (p[i] === "?") {
      tokens.push({ type: "qmark" });
      i += 1;
    } else {
      tokens.push({ type: "lit", ch: p[i] });
      i += 1;
    }
  }
  const n = t.length;
  let dp = new Uint8Array(n + 1);
  dp[0] = 1;
  for (const tok of tokens) {
    const next = new Uint8Array(n + 1);
    if (tok.type === "globstar") {
      let seen = false;
      for (let j = 0; j <= n; j++) {
        if (dp[j]) seen = true;
        if (seen) next[j] = 1;
      }
    } else if (tok.type === "globstar_dir") {
      let seen = false;
      for (let j = 0; j <= n; j++) {
        if (dp[j]) {
          next[j] = 1;
          seen = true;
        }
        if (seen && j > 0 && t[j - 1] === "/") next[j] = 1;
      }
    } else if (tok.type === "star") {
      let seen = false;
      for (let j = 0; j <= n; j++) {
        if (dp[j]) seen = true;
        if (seen) next[j] = 1;
        if (j < n && t[j] === "/") seen = false;
      }
    } else if (tok.type === "qmark") {
      for (let j = 0; j < n; j++) {
        if (dp[j] && t[j] !== "/") next[j + 1] = 1;
      }
    } else {
      for (let j = 0; j < n; j++) {
        if (dp[j] && t[j] === tok.ch) next[j + 1] = 1;
      }
    }
    dp = next;
  }
  return dp[n] === 1;
}

const DSML_ARTIFACT_RE = /<\/?｜DSML｜[^>]*>|<\/?DSML:[^>]*>/gu;

/**
 * 清洗模型流式输出中泄露的 DSML 协议闭合标签（吸收 dsh-dsml-artifact-guard）。
 * 返回 `{ text, removed }`，零副作用、可安全反复调用。
 */
export function sanitizeDsmlArtifacts(text) {
  const raw = String(text ?? "");
  DSML_ARTIFACT_RE.lastIndex = 0;
  let removed = 0;
  const cleaned = raw.replace(DSML_ARTIFACT_RE, () => {
    removed += 1;
    return "";
  });
  return { text: cleaned, removed };
}

const MAX_REGEX_PATTERN_LEN = 160;
const MAX_QUANTIFIERS_PER_PATTERN = 10;
const MAX_UNBOUNDED_WILDCARDS = 2;
const BACKREF_RE = /\\[1-9]/u;
const CHAINED_WILDCARD_RE = /(?:\.[+*][?]?){3,}|(?:\.\*[^.\r\n]{0,6}){3,}/u;
// 拦截 >=3 个连续/相邻带重复量词的原子（如 \w+\w+\w+、a+a+a+、[a-z]*[a-z]*[a-z]*），防止多项式回溯
const ADJACENT_QUANTIFIED_RE = /(?:(?:\\.|\[[^\]]*\]|[^\\()[\]|+*?{}])(?:[+*]|\{\d+,?\d*\})[?]?){3,}/u;
const UNBOUNDED_WILDCARD_RE = /(?<!\\)\.[+*]/gu;

/** 括号深度扫描：拦截一切带外层量词的嵌套量词（含 ? 与 {m,n}）、带外层量词的分支交替、以及过多量词，彻底防御 ReDoS。 */
function hasReDoSQuantifierHazard(pattern) {
  let inCharClass = false;
  let totalQuantifiers = 0;
  const stack = [];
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
  if (!trimmed || trimmed.length > MAX_REGEX_PATTERN_LEN) return false;
  if (BACKREF_RE.test(trimmed) || CHAINED_WILDCARD_RE.test(trimmed) || ADJACENT_QUANTIFIED_RE.test(trimmed)) return false;
  if ((trimmed.match(UNBOUNDED_WILDCARD_RE) ?? []).length > MAX_UNBOUNDED_WILDCARDS) return false;
  if (hasReDoSQuantifierHazard(trimmed)) return false;
  try {
    new RegExp(trimmed, "u");
    return true;
  } catch {
    return false;
  }
}
