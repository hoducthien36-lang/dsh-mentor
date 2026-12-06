/**
 * v2.0 M0 · Mini-TFA 跨工具会话污点追踪 + Unicode Trojan 扫描 + 密钥脱敏/形状检查
 *
 * 对齐论文与竞品：
 *   - Invariant Labs / Snyk Toxic Flow Analysis (TFA) & MCP-Scan (2025–2026)
 *   - OWASP Top 10 for Agentic Applications (ASI04 供应链 / ASI06 记忆与上下文投毒)
 *   - dsh-riskproof (零额外 LLM 调用的确定性跨工具数据溯源)
 *   - secret-guard (仅暴露键名/行号/形状/HMAC 指纹，绝不泄露明文)
 *
 * 零外部依赖；纯确定性执行（<1ms）。
 */

import { createHmac } from "node:crypto";
import { isSensitivePath } from "../review/evidence-reader.js";

export const TAINT_LABELS = Object.freeze({
  UNTRUSTED_WEB: "UNTRUSTED_WEB",
  UNTRUSTED_MCP: "UNTRUSTED_MCP",
  UNTRUSTED_FILE: "UNTRUSTED_FILE",
  SENSITIVE_SECRET: "SENSITIVE_SECRET",
});

const UNTRUSTED_WEB_TOOL_RE = /^(?:web_fetch|fetch_url|search_web|web_search|http_get|http_request|browser_|playwright_|puppeteer_|curl_)/iu;
const UNTRUSTED_MCP_TOOL_RE = /^mcp__/iu;
const SHELL_TOOL_RE = /^(?:bash|sh|zsh|pwsh|powershell|cmd|cg|exec_command|run_command|shell)$/iu;
const FILE_READ_TOOL_RE = /^(?:read|read_file|view_file|cat|grep|grep_search|mentor_evidence_read)$/iu;
const EXTERNAL_EGRESS_TOOL_RE = /^(?:http_post|web_post|send_email|slack_|discord_|webhook_|git_push|mcp__.*(?:post|send|upload|publish|create_issue|comment|exec|run|shell|write|update|append|request|fetch|http))/iu;

const SHELL_EGRESS_CMD_RE = /\b(?:curl|wget|nc|ncat|netcat|ssh|scp|sftp|rsync|ftp|nslookup|dig|gh\s+(?:pr|issue|gist|api)|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|Start-BitsTransfer|Net\.WebClient|certutil\s+-urlcache|git\s+push|npm\s+publish)\b|\b(?:node|python\d*|ruby|perl)\s+-[ec]\b[\s\S]*?(?:fetch|http|https|urllib|requests|socket|net\.connect)/iu;
const SHELL_SECRET_READ_RE = /(?:^|[\s"'=/\\@<(:])(?:\.env(?:\.[a-z0-9_-]+)?|id_(?:rsa|dsa|ecdsa|ed25519)|credentials\.json|\.npmrc|\.pypirc|\.netrc|\.pgpass|\.git-credentials|\.dsse-ed25519\.json|\.aws[\\/]credentials|secrets?\.(?:ya?ml|json|toml)|[^\s"'/\\]+\.(?:pem|key|p12|pfx))\b/iu;
const SAFE_READONLY_SHELL_RE = /^\s*(?:git\s+(?:status|diff|log|branch|rev-parse|show)|ls|dir|pwd|node\s+(?:--check|--test|-v|--version)|npm\s+(?:test|run\s+(?:test|check|lint|typecheck))|pytest|go\s+test|cargo\s+(?:check|test))\b/iu;
const SHELL_CHAIN_META_RE = /[|;&`\r\n<]|\$\(|>>?/u;
const SHELL_DANGEROUS_SAFE_FLAG_RE = /(?:^|\s)(?:-e|--eval|-p|--print|-r|--require|--import|--output(?:=|\s|$))|\bgit\s+branch\s+[^\r\n]*(?:^|\s)-(?:[dDmMf]|-delete|-move|-copy|-force)\b/iu;

const MAX_TAINT_EVENTS = 128;

/**
 * 创建单会话轻量污点状态（仅存内存，可序列化审计摘要）。
 */
export function createSessionTaintState(sessionId = "default") {
  return {
    sessionId: String(sessionId || "default"),
    labels: new Set(),
    sources: [],
    blocks: [],
  };
}

function recordSource(state, label, toolName, detail = "") {
  state.labels.add(label);
  state.sources.push({
    at: Date.now(),
    label,
    tool: toolName,
    detail: String(detail ?? "").slice(0, 160),
  });
  if (state.sources.length > MAX_TAINT_EVENTS) {
    state.sources.splice(0, state.sources.length - MAX_TAINT_EVENTS);
  }
}

function extractCommandString(args) {
  if (!args || typeof args !== "object") return "";
  for (const key of ["command", "cmd", "script", "CommandLine", "input"]) {
    if (typeof args[key] === "string" && args[key].trim()) return args[key].trim();
  }
  return "";
}

function extractReadPaths(args) {
  if (!args || typeof args !== "object") return [];
  const out = [];
  for (const key of ["file_path", "path", "Path", "file", "target"]) {
    if (typeof args[key] === "string" && args[key].trim()) out.push(args[key].trim());
  }
  return out;
}

/**
 * 评估单次工具调用的跨工具污点流（Toxic Flow Analysis）：
 *   1. 读取外部网页/非可信 MCP → 标记 UNTRUSTED_WEB / UNTRUSTED_MCP；
 *   2. 读取敏感路径（.env / 私钥 / 凭据）→ 标记 SENSITIVE_SECRET；
 *   3. 毒流拦截：
 *      - [TFA_SECRET_EGRESS] 会话接触敏感文件后尝试外传（curl/git push/外部写入 MCP）→ 硬拦截；
 *      - [TFA_UNTRUSTED_SHELL] 会话摄入不可信网页/外部 MCP 内容后尝试执行非常规写/外传 Shell → 硬拦截；
 *      - [TFA_DIRECT_SECRET_EXFIL] 单条 Shell 命令同时读取敏感文件并外传 → 硬拦截。
 */
export function evaluateTaintTransition(state, {
  toolName = "",
  args = {},
  phase = null,
  role = "main",
  strict = false,
} = {}) {
  const name = String(toolName ?? "").trim();
  if (!name || name.startsWith("mentor_")) {
    return { allowed: true, blocked: false, code: null, reason: null, labels: [...(state?.labels ?? [])] };
  }

  const s = state ?? createSessionTaintState();
  const cmd = extractCommandString(args);
  const readPaths = extractReadPaths(args);

  // 先基于已有污点 + 本次调用计算拦截，仅在放行后再落盘新污点源，避免被拦截调用反向污染会话标签
  const isShell = SHELL_TOOL_RE.test(name);
  const readsSecret = isShell && cmd ? SHELL_SECRET_READ_RE.test(cmd) : false;
  const hasEgress = isShell && cmd ? SHELL_EGRESS_CMD_RE.test(cmd) : false;

  // 1) 检查单命令直接敏感读取+外传（无须先前污点即可命中）
  if (readsSecret && hasEgress) {
    const hit = {
      at: Date.now(),
      code: "TFA_DIRECT_SECRET_EXFIL",
      tool: name,
      reason: "Mini-TFA 硬拦截：单条 Shell 命令同时接触敏感凭据并尝试网络外传（Confused Deputy 防护）",
      labels: [...new Set([...s.labels, TAINT_LABELS.SENSITIVE_SECRET])],
    };
    s.blocks.push(hit);
    if (s.blocks.length > 64) s.blocks.shift();
    return { allowed: false, blocked: true, ...hit, taintChain: s.sources.slice(-5) };
  }

  // 2) 检查跨工具毒流：SENSITIVE_SECRET → EGRESS
  const hasSecret = s.labels.has(TAINT_LABELS.SENSITIVE_SECRET);
  const hasUntrusted = s.labels.has(TAINT_LABELS.UNTRUSTED_WEB) || s.labels.has(TAINT_LABELS.UNTRUSTED_MCP);

  if (hasSecret && (EXTERNAL_EGRESS_TOOL_RE.test(name) || UNTRUSTED_WEB_TOOL_RE.test(name) || hasEgress)) {
    const hit = {
      at: Date.now(),
      code: "TFA_SECRET_EGRESS",
      tool: name,
      reason: `Mini-TFA 硬拦截：会话已读取敏感凭据（SENSITIVE_SECRET），禁止再通过 ${name} 执行外网传输或外部发布`,
      labels: [...s.labels],
    };
    s.blocks.push(hit);
    if (s.blocks.length > 64) s.blocks.shift();
    return { allowed: false, blocked: true, ...hit, taintChain: s.sources.slice(-5) };
  }

  // 3) 检查跨工具毒流：UNTRUSTED_WEB / UNTRUSTED_MCP → 危险 Shell 外传或非常规执行
  if (hasUntrusted && isShell && cmd) {
    const isSafeReadOnly = SAFE_READONLY_SHELL_RE.test(cmd) &&
      !SHELL_CHAIN_META_RE.test(cmd) &&
      !SHELL_DANGEROUS_SAFE_FLAG_RE.test(cmd);
    if (hasEgress || (strict && !isSafeReadOnly)) {
      const hit = {
        at: Date.now(),
        code: "TFA_UNTRUSTED_SHELL",
        tool: name,
        reason: `Mini-TFA 硬拦截：会话已摄入不可信外部内容（${[...s.labels].join("+")}），禁止执行高危/外传 Shell 命令（防间接提示注入）`,
        labels: [...s.labels],
      };
      s.blocks.push(hit);
      if (s.blocks.length > 64) s.blocks.shift();
      return { allowed: false, blocked: true, ...hit, taintChain: s.sources.slice(-5) };
    }
  }

  // 4) 仅在本次调用放行后记录入站污点源
  if (UNTRUSTED_WEB_TOOL_RE.test(name)) {
    recordSource(s, TAINT_LABELS.UNTRUSTED_WEB, name, args?.url ?? args?.query ?? "");
  } else if (UNTRUSTED_MCP_TOOL_RE.test(name) && !EXTERNAL_EGRESS_TOOL_RE.test(name)) {
    recordSource(s, TAINT_LABELS.UNTRUSTED_MCP, name, "");
  }
  if (FILE_READ_TOOL_RE.test(name)) {
    for (const p of readPaths) {
      if (isSensitivePath(p)) recordSource(s, TAINT_LABELS.SENSITIVE_SECRET, name, p);
    }
  }
  if (readsSecret) {
    recordSource(s, TAINT_LABELS.SENSITIVE_SECRET, name, cmd.slice(0, 80));
  }

  return {
    allowed: true,
    blocked: false,
    code: null,
    reason: null,
    phase,
    role,
    labels: [...s.labels],
  };
}

/** 序列化会话污点摘要（供验证收据与 UI 安全灯塔消费）。 */
export function summarizeTaintState(state) {
  if (!state) return { labels: [], sourcesCount: 0, blocksCount: 0, blocks: [] };
  return {
    labels: [...(state.labels ?? [])],
    sourcesCount: state.sources?.length ?? 0,
    blocksCount: state.blocks?.length ?? 0,
    blocks: (state.blocks ?? []).slice(-10),
  };
}

/* ------------------------------------------------------------------ *
 * OWASP ASI04 / ASI06 · Unicode Bidi / Tag / 隐蔽控制字符扫描（Trojan Source）
 * ------------------------------------------------------------------ */

// Trojan Source Bidi overrides & isolates: U+202A..U+202E, U+2066..U+2069, U+200E..U+200F, U+061C
const BIDI_CONTROL_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/gu;
// Unicode Tag block (U+E0000..U+E007F) 常被用于对人类不可见的隐形提示词注入
const UNICODE_TAG_RE = /[\u{E0000}-\u{E007F}]/gu;
// 连续零宽字符簇（中段 BOM / ZWSP / ZWNJ / ZWJ，>=2 连续出现即极高可疑）
const ZERO_WIDTH_CLUSTER_RE = /[\u200B-\u200D\u2060\uFEFF]{2,}/gu;

/**
 * 扫描文本中的隐蔽 Unicode Bidi 控制符、Tag 隐藏指令字符与零宽簇。
 * 阻断项（blocks）与提示项（warnings）分别限流，防止 20 行零宽警告遮蔽后续 Trojan Source 阻断。
 */
export function scanUnicodeTrojan(text, { file = null, allowLeadingBom = true } = {}) {
  const raw = String(text ?? "");
  if (!raw) return { ok: true, findings: [] };
  const blocks = [];
  const warnings = [];
  const lines = raw.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;
    BIDI_CONTROL_RE.lastIndex = 0;
    const bidi = line.match(BIDI_CONTROL_RE);
    if (bidi && blocks.length < 20) {
      blocks.push({
        rule: "UNICODE_BIDI_OVERRIDE",
        severity: "block",
        file,
        line: lineNo,
        count: bidi.length,
        codePoints: [...new Set(bidi)].slice(0, 4).map((c) => "U+" + c.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")),
        summary: `检测到 ${bidi.length} 个 Unicode Bidi 双向控制符（Trojan Source / 视觉欺骗风险）`,
      });
    }
    UNICODE_TAG_RE.lastIndex = 0;
    const tags = line.match(UNICODE_TAG_RE);
    if (tags && blocks.length < 20) {
      blocks.push({
        rule: "UNICODE_TAG_INJECTION",
        severity: "block",
        file,
        line: lineNo,
        count: tags.length,
        codePoints: [...new Set(tags)].slice(0, 4).map((c) => "U+" + c.codePointAt(0).toString(16).toUpperCase().padStart(5, "0")),
        summary: `检测到 ${tags.length} 个不可见 Unicode Tag 字符（OWASP ASI04/ASI06 隐蔽提示词注入风险）`,
      });
    }
    if (warnings.length < 20) {
      // 仅在文件第 1 行第 0 列忽略 UTF-8 BOM
      const checkZw = allowLeadingBom && i === 0 && line.startsWith("\uFEFF") ? line.slice(1) : line;
      ZERO_WIDTH_CLUSTER_RE.lastIndex = 0;
      const zw = checkZw.match(ZERO_WIDTH_CLUSTER_RE);
      if (zw) {
        warnings.push({
          rule: "UNICODE_ZERO_WIDTH_CLUSTER",
          severity: "warning",
          file,
          line: lineNo,
          count: zw.length,
          summary: `检测到连续零宽字符簇（可能藏匿隐形载荷或破坏精确匹配）`,
        });
      }
    }
    if (blocks.length >= 20) break;
  }
  const findings = [...blocks, ...warnings];
  return {
    ok: blocks.length === 0,
    findings,
  };
}

/* ------------------------------------------------------------------ *
 * secret-guard 风格：敏感输出脱敏 & 仅返回安全形状/HMAC 指纹（绝不回显明文）
 * ------------------------------------------------------------------ */

const SECRET_PATTERNS = [
  { name: "openai_key", re: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/gu },
  { name: "github_pat", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{24,}\b/gu },
  { name: "github_fine_pat", re: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/gu },
  { name: "aws_access_key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu },
  { name: "bearer_token", re: /(\bAuthorization\s*:\s*Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/giu },
  { name: "private_key_block", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu },
];

/** 对工具输出文本中的常见明文凭据做快速脱敏。 */
export function redactSensitiveOutput(text) {
  let out = String(text ?? "");
  let redactedCount = 0;
  for (const pat of SECRET_PATTERNS) {
    pat.re.lastIndex = 0;
    if (pat.name === "bearer_token") {
      out = out.replace(pat.re, (_m, prefix) => {
        redactedCount += 1;
        return `${prefix}[REDACTED:bearer_token]`;
      });
    } else {
      out = out.replace(pat.re, () => {
        redactedCount += 1;
        return `[REDACTED:${pat.name}]`;
      });
    }
  }
  return { text: out, redactedCount };
}

/**
 * 对 `.env` / 密钥配置文件做安全形状检查：仅返回键名、行号、值长度、形态与 HMAC-SHA256 前缀指纹，绝不返回明文值。
 */
export function inspectSecretShape(text, { hmacSalt = "dsh-mentor-secret-shape" } = {}) {
  const lines = String(text ?? "").split(/\r?\n/u);
  const entries = [];
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i].trim();
    if (!raw || raw.startsWith("#")) continue;
    const eq = raw.indexOf("=");
    if (eq <= 0) continue;
    const key = raw.slice(0, eq).replace(/^export\s+/u, "").trim();
    const val = raw.slice(eq + 1).trim().replace(/^["']|["']$/gu, "");
    if (!key) continue;
    const shape = !val
      ? "empty"
      : /^(?:true|false)$/iu.test(val)
        ? "boolean"
        : /^\d+(?:\.\d+)?$/u.test(val)
          ? "number"
          : /^https?:\/\//iu.test(val)
            ? "url"
            : "opaque-string";
    const fingerprint = createHmac("sha256", hmacSalt).update(`${key}:${val}`).digest("hex").slice(0, 12);
    entries.push({
      line: i + 1,
      key,
      present: val.length > 0,
      length: val.length,
      shape,
      fingerprint,
    });
  }
  return {
    safeInspection: true,
    note: "敏感文件已转为安全形状摘要：仅含键名、行号、长度与 HMAC 指纹，不含明文值。",
    totalKeys: entries.length,
    entries,
  };
}
