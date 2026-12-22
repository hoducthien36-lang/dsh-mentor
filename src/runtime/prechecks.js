/**
 * v0.3 · 前置确定性硬检查门禁（Deterministic Pre-Review Gate / Sensors First）
 *
 * 在 mentor_stage_report 启动独立 LLM 审查前，先按阶段声明或全局配置运行确定性命令
 * （语法检查、单测、lint 等）：
 *   · 任一项失败 → 直接拦截上报并把退出码与输出尾部回传给主会话自修，零消耗审查 LLM；
 *   · 全部通过 → 放行并把摘要附给独立审查员，让审查员专注逻辑、边界与需求覆盖。
 */

import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync, existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import * as nodeModule from "node:module";
import path from "node:path";
import vm from "node:vm";
import { ERR } from "../errors.js";
import { redactSensitiveOutput } from "./taint-guard.js";
import { evaluateCommandPolicy } from "./policy-cascade.js";
import {
  buildPrecheckCacheKey,
  buildSyntaxCacheKey,
  getVerifyCacheEntry,
  isCacheableShellCommand,
  setVerifyCacheEntry,
} from "./verify-cache.js";

let cachedPwshAvailable = null;

/** 检测本机 PATH 上是否存在 PowerShell 7 (`pwsh`)，结果进程内缓存一次。 */
export function detectPwshOnPath() {
  if (cachedPwshAvailable !== null) return cachedPwshAvailable;
  if (process.platform !== "win32") {
    cachedPwshAvailable = false;
    return false;
  }
  try {
    const res = spawnSync("where", ["pwsh"], { windowsHide: true, stdio: "ignore", timeout: 3000 });
    cachedPwshAvailable = res?.status === 0;
  } catch {
    cachedPwshAvailable = false;
  }
  return cachedPwshAvailable;
}

const LEADING_PWSH_RE = /^(\s*)(?:"pwsh(?:\.exe)?"|pwsh(?:\.exe)?)(?=\s|$)/iu;

/**
 * Windows 兼容回退：DSH 的 Shell 工具名叫 `pwsh`，但本机可能只装了 Windows PowerShell 5.1 (`powershell.exe`)。
 * 若 precheck 以 `pwsh` 开头且 PATH 中不存在 `pwsh`，透明改写为 `powershell` 并附带显式 note。
 */
export function resolvePrecheckCommand(command, {
  platform = process.platform,
  hasPwsh = platform === "win32" ? detectPwshOnPath() : true,
} = {}) {
  const raw = String(command ?? "");
  if (platform === "win32" && !hasPwsh && LEADING_PWSH_RE.test(raw)) {
    const rewritten = raw.replace(LEADING_PWSH_RE, "$1powershell");
    return {
      command: rewritten,
      originalCommand: raw,
      fallbackFrom: "pwsh",
      note: "本机 PATH 未找到 pwsh (PowerShell 7)，已自动回退至 Windows PowerShell 5.1 (powershell)",
    };
  }
  return { command: raw, originalCommand: raw, fallbackFrom: null, note: null };
}

export const MAX_PRECHECKS_PER_STAGE = 8;
export const MAX_TOTAL_PRECHECKS = 16;
export const MAX_PRECHECK_COMMAND_LENGTH = 512;
export const DEFAULT_PRECHECK_TIMEOUT_MS = 30_000;
export const MIN_PRECHECK_TIMEOUT_MS = 1_000;
export const MAX_PRECHECK_TIMEOUT_MS = 120_000;
const OUTPUT_TAIL_CAP = 1200;
const EXEC_MAX_BUFFER = 256 * 1024;

function clampTimeout(value, fallback = DEFAULT_PRECHECK_TIMEOUT_MS) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(MIN_PRECHECK_TIMEOUT_MS, Math.min(MAX_PRECHECK_TIMEOUT_MS, Math.trunc(n)));
}

function tailText(value, cap = OUTPUT_TAIL_CAP) {
  const text = String(value ?? "").trim();
  if (text.length <= cap) return text;
  return "…(truncated)\n" + text.slice(-cap);
}

/**
 * 归一化单条前置检查声明。
 * 支持简写字符串 `"node --check lib/index.js"` 或对象 `{ id?, label?, command, cwd?, timeoutMs? }`。
 */
export function normalizePrecheck(spec, index = 0) {
  if (typeof spec === "string") {
    const command = spec.trim();
    if (!command || command.length > MAX_PRECHECK_COMMAND_LENGTH || command.includes("\0")) return null;
    return { id: `precheck_${index + 1}`, label: command.slice(0, 64), command, cwd: null, timeoutMs: null };
  }
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return null;
  const command = typeof spec.command === "string" ? spec.command.trim() : "";
  if (!command || command.length > MAX_PRECHECK_COMMAND_LENGTH || command.includes("\0")) return null;
  const id = typeof spec.id === "string" && spec.id.trim() ? spec.id.trim() : `precheck_${index + 1}`;
  const label = typeof spec.label === "string" && spec.label.trim() ? spec.label.trim() : command.slice(0, 64);
  const cwd = typeof spec.cwd === "string" && spec.cwd.trim() ? spec.cwd.trim() : null;
  if (cwd && cwd.includes("\0")) return null;
  const timeoutMs = spec.timeoutMs === undefined || spec.timeoutMs === null
    ? null
    : (Number.isFinite(Number(spec.timeoutMs)) && Number(spec.timeoutMs) >= MIN_PRECHECK_TIMEOUT_MS
        ? clampTimeout(spec.timeoutMs)
        : NaN);
  if (Number.isNaN(timeoutMs)) return null;
  return { id, label, command, cwd, timeoutMs };
}

/** 校验所有阶段的 prechecks 声明（由 validatePlan 调用，一次收齐全部错误）。 */
export function validateStagePrechecks(stages) {
  const errors = [];
  for (const stage of Array.isArray(stages) ? stages : []) {
    if (!stage || stage.prechecks === undefined) continue;
    if (!Array.isArray(stage.prechecks)) {
      errors.push({
        code: ERR.EMPTY_PLAN,
        message: `stage ${stage.id} 的 prechecks 必须是数组`,
        details: { stageId: stage.id },
      });
      continue;
    }
    if (stage.prechecks.length > MAX_PRECHECKS_PER_STAGE) {
      errors.push({
        code: ERR.EMPTY_PLAN,
        message: `stage ${stage.id} 的 prechecks 最多允许 ${MAX_PRECHECKS_PER_STAGE} 条（当前 ${stage.prechecks.length} 条）`,
        details: { stageId: stage.id, max: MAX_PRECHECKS_PER_STAGE, got: stage.prechecks.length },
      });
    }
    stage.prechecks.forEach((item, index) => {
      const norm = normalizePrecheck(item, index);
      if (!norm) {
        errors.push({
          code: ERR.EMPTY_PLAN,
          message: `stage ${stage.id} 的第 ${index + 1} 条 precheck 无效（需非空 command 且 ≤${MAX_PRECHECK_COMMAND_LENGTH} 字符，timeoutMs ≥ ${MIN_PRECHECK_TIMEOUT_MS}）`,
          details: { stageId: stage.id, index },
        });
        return;
      }
      const pol = evaluateCommandPolicy(norm.command, { phase: "active" });
      if (pol.decision === "deny") {
        errors.push({
          code: ERR.PLAN_INVALID,
          message: `stage ${stage.id} 的第 ${index + 1} 条 precheck 命中安全硬拦截（${pol.ruleId}）：${pol.reason}`,
          details: { stageId: stage.id, index, ruleId: pol.ruleId },
        });
      }
    });
  }
  return errors;
}

/** 把可选子目录解析并限制在 workspaceRoot 内（词法 + realpath 双重校验，防止符号链接/联接点逃逸）。 */
export function resolvePrecheckCwd(workspaceRoot, subCwd) {
  if (!workspaceRoot || typeof workspaceRoot !== "string") {
    return { ok: false, error: "缺少 workspaceRoot，无法安全运行前置硬检查" };
  }
  const root = path.resolve(workspaceRoot);
  const target = subCwd ? path.resolve(root, subCwd) : root;
  const lexicalRel = path.relative(root, target);
  if (lexicalRel === ".." || lexicalRel.startsWith(".." + path.sep) || path.isAbsolute(lexicalRel) ||
      (process.platform === "win32" && lexicalRel.includes(":"))) {
    return { ok: false, error: `precheck cwd 越出 workspaceRoot：${subCwd}` };
  }
  let realRoot;
  let realTarget;
  try {
    realRoot = realpathSync(root);
    realTarget = realpathSync(target);
  } catch (err) {
    return { ok: false, error: `precheck cwd 不存在或无法解析真实路径：${subCwd || "."} (${err?.code ?? err?.message ?? err})` };
  }
  const realRel = path.relative(realRoot, realTarget);
  if (realRel === ".." || realRel.startsWith(".." + path.sep) || path.isAbsolute(realRel) ||
      (process.platform === "win32" && realRel.includes(":"))) {
    return { ok: false, error: `precheck cwd 真实路径越出 workspaceRoot：${subCwd}` };
  }
  return { ok: true, cwd: realTarget };
}

function killProcessTree(child) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 3000,
      });
    } else {
      try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
    }
  } catch {
    try { child.kill("SIGKILL"); } catch {}
  }
}

function defaultRunner({ command, cwd, timeoutMs }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      detached: process.platform !== "win32",
      env: scrubbedEnv({ scrubSecrets: true }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const appendCap = (cur, chunk) => {
      const next = cur + chunk.toString("utf8");
      return next.length > EXEC_MAX_BUFFER ? next.slice(-EXEC_MAX_BUFFER) : next;
    };
    child.stdout?.on("data", (c) => { stdout = appendCap(stdout, c); });
    child.stderr?.on("data", (c) => { stderr = appendCap(stderr, c); });

    const finish = (error, code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const durationMs = Date.now() - started;
      const exitCode = timedOut ? 124 : (typeof code === "number" ? code : (error ? 1 : 0));
      resolve({
        ok: !error && !timedOut && exitCode === 0,
        exitCode,
        timedOut,
        durationMs,
        stdout,
        stderr: stderr || (error ? String(error.message ?? error) : ""),
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
      // 若孙进程继承了 stdio 句柄导致 close 永不触发，短宽限后强制收束防永久挂起
      const forceTimer = setTimeout(() => finish(null, 124), 250);
      forceTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();

    child.on("error", (err) => finish(err, 1));
    child.on("close", (code) => finish(null, code));
  });
}

const ENV_DRIFT_WATCH_FILES = [
  ".env",
  ".env.local",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "node_modules/.package-lock.json",
];

async function computeWorkspaceEnvMtimeSig(workspaceRoot) {
  if (!workspaceRoot) return "";
  const parts = await Promise.all(ENV_DRIFT_WATCH_FILES.map(async (rel) => {
    try {
      const st = await stat(path.join(workspaceRoot, rel));
      return `${rel}:${st.size}:${Math.trunc(st.mtimeMs)}`;
    } catch {
      return "";
    }
  }));
  return parts.filter(Boolean).join("|");
}

/**
 * 顺序执行阶段前置硬检查，收集全部结果（让主会话一轮修完所有失败项）。
 */
export async function runStagePrechecks({
  workspaceRoot,
  prechecks,
  timeoutMs = DEFAULT_PRECHECK_TIMEOUT_MS,
  runner = defaultRunner,
  workspaceDigest = null,
  useCache = true,
  repoPolicy = null,
} = {}) {
  const rawList = Array.isArray(prechecks) ? prechecks : [];
  if (!rawList.length) {
    return { ok: true, total: 0, passed: 0, failed: 0, durationMs: 0, cacheHits: 0, cacheSavedMs: 0, results: [] };
  }
  // v0.4 修复 P1：绝不静默截断超限检查，也不丢弃非法配置项（fail-closed）
  if (rawList.length > MAX_TOTAL_PRECHECKS) {
    return {
      ok: false,
      total: rawList.length,
      passed: 0,
      failed: 1,
      durationMs: 0,
      cacheHits: 0,
      cacheSavedMs: 0,
      results: [{
        id: "precheck_limit",
        label: "前置硬检查数量超限",
        command: "",
        ok: false,
        exitCode: -1,
        timedOut: false,
        durationMs: 0,
        stdoutTail: "",
        stderrTail: `合并后的前置硬检查共 ${rawList.length} 条，超过上限 ${MAX_TOTAL_PRECHECKS} 条，已拒绝静默截断`,
      }],
    };
  }

  const startedAt = Date.now();
  const defaultTimeout = clampTimeout(timeoutMs, DEFAULT_PRECHECK_TIMEOUT_MS);
  const results = [];
  let cacheHits = 0;
  let cacheSavedMs = 0;
  const canUseShellCache = Boolean(useCache !== false && runner === defaultRunner && workspaceDigest);
  const envMtimeSig = canUseShellCache ? await computeWorkspaceEnvMtimeSig(workspaceRoot) : "";
  const shellEnvSig = canUseShellCache
    ? createHash("sha256")
        .update(JSON.stringify({
          env: Object.entries(scrubbedEnv({ scrubSecrets: true })).sort(([a], [b]) => a.localeCompare(b)),
          envMtimeSig,
        }), "utf8")
        .digest("hex")
        .slice(0, 16)
    : "";

  for (let idx = 0; idx < rawList.length; idx += 1) {
    const item = normalizePrecheck(rawList[idx], idx);
    if (!item) {
      results.push({
        id: `precheck_${idx + 1}`,
        label: "无效前置硬检查配置",
        command: String(rawList[idx]?.command ?? rawList[idx] ?? "").slice(0, 120),
        ok: false,
        exitCode: -1,
        timedOut: false,
        durationMs: 0,
        stdoutTail: "",
        stderrTail: `第 ${idx + 1} 条前置硬检查配置无效（需非空 command 且 ≤${MAX_PRECHECK_COMMAND_LENGTH} 字符，timeoutMs ≥ ${MIN_PRECHECK_TIMEOUT_MS}），门禁按 fail-closed 拦截`,
      });
      continue;
    }
    const pol = evaluateCommandPolicy(item.command, { phase: "active", repoPolicy });
    if (pol.decision === "deny") {
      results.push({
        id: item.id,
        label: item.label,
        command: item.command,
        ok: false,
        exitCode: -1,
        timedOut: false,
        durationMs: 0,
        stdoutTail: "",
        stderrTail: `安全硬拦截（${pol.ruleId}）：${pol.reason}`,
      });
      continue;
    }
    const cwdCheck = resolvePrecheckCwd(workspaceRoot, item.cwd);
    if (!cwdCheck.ok) {
      results.push({
        id: item.id,
        label: item.label,
        command: item.command,
        ok: false,
        exitCode: -1,
        timedOut: false,
        durationMs: 0,
        stdoutTail: "",
        stderrTail: cwdCheck.error,
      });
      continue;
    }
    const itemTimeout = item.timeoutMs ?? defaultTimeout;
    const resolvedCmd = resolvePrecheckCommand(item.command);
    const cacheKey = canUseShellCache && isCacheableShellCommand(resolvedCmd.command)
      ? buildPrecheckCacheKey({ workspaceDigest, command: resolvedCmd.command, cwd: cwdCheck.cwd, envSig: shellEnvSig })
      : null;
    if (cacheKey) {
      const cached = getVerifyCacheEntry(cacheKey);
      if (cached && cached.ok === true) {
        cacheHits += 1;
        cacheSavedMs += Math.max(0, Number(cached.durationMs) || 0);
        results.push({
          ...cached,
          id: item.id,
          label: item.label,
          command: item.command,
          durationMs: 0,
          fromCache: true,
        });
        continue;
      }
    }
    const execStart = Date.now();
    try {
      const out = await runner({ command: resolvedCmd.command, cwd: cwdCheck.cwd, timeoutMs: itemTimeout, item });
      const ok = Boolean(out?.ok);
      const entry = {
        id: item.id,
        label: item.label,
        command: item.command,
        ...(resolvedCmd.fallbackFrom ? {
          executedCommand: resolvedCmd.command,
          fallbackFrom: resolvedCmd.fallbackFrom,
          note: resolvedCmd.note,
        } : {}),
        ok,
        exitCode: Number.isInteger(out?.exitCode) ? out.exitCode : (ok ? 0 : 1),
        timedOut: Boolean(out?.timedOut),
        durationMs: Number.isFinite(out?.durationMs) ? Math.max(0, Math.trunc(out.durationMs)) : (Date.now() - execStart),
        stdoutTail: redactSensitiveOutput(tailText(out?.stdout)).text,
        stderrTail: redactSensitiveOutput(tailText(out?.stderr)).text,
      };
      if (cacheKey && ok) {
        setVerifyCacheEntry(cacheKey, entry, { kind: "precheck", savedDurationMs: entry.durationMs });
      }
      results.push(entry);
    } catch (err) {
      results.push({
        id: item.id,
        label: item.label,
        command: item.command,
        ...(resolvedCmd.fallbackFrom ? {
          executedCommand: resolvedCmd.command,
          fallbackFrom: resolvedCmd.fallbackFrom,
          note: resolvedCmd.note,
        } : {}),
        ok: false,
        exitCode: -1,
        timedOut: false,
        durationMs: Date.now() - execStart,
        stdoutTail: "",
        stderrTail: redactSensitiveOutput(tailText(err?.message ?? err)).text,
      });
    }
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  return {
    ok: failed === 0,
    total: results.length,
    passed,
    failed,
    durationMs: Date.now() - startedAt,
    cacheHits,
    cacheSavedMs,
    results,
  };
}

/** 给独立审查员提示用的精简摘要（仅在前置硬检查全部通过后注入）。 */
export function formatPrecheckPromptSummary(precheck) {
  if (!precheck || !precheck.total) return "";
  const items = (precheck.results ?? [])
    .map((r) => `${r.label}（${r.ok ? "通过" : "失败"}，${r.durationMs}ms${r.note ? `；${r.note}` : ""}）`)
    .join("；");
  return `前置确定性硬检查已通过（${precheck.passed}/${precheck.total}，耗时 ${precheck.durationMs}ms）：${items}。请重点审查逻辑正确性、边界条件与验收项覆盖。`;
}

/* ------------------------------------------------------------------ *
 * v0.5 · 安全零配置快速语法检查 + 只读建议探测
 *
 * 安全红线（防不可信仓库 RCE）：
 *   1. 自动执行仅使用 execFile（绝不经由 shell）+ 清洗环境变量（清除 NODE_OPTIONS /
 *      PYTHONSTARTUP / PYTHONPATH）+ 仅调用固定系统二进制（node --check），
 *      严禁自动执行 package.json scripts、npx、make 或 node_modules/.bin/*.cmd；
 *   2. 仓库构建/单测脚本仅作为只读建议（suggestedPrechecks）返回给主会话与用户显式采纳。
 * ------------------------------------------------------------------ */

const MAX_AUTO_SYNTAX_FILES = 20;
const AUTO_SYNTAX_TIMEOUT_MS = 10_000;
const MAX_MANIFEST_READ_BYTES = 256 * 1024;
const JS_EXT_RE = /\.(?:[cm]?js)$/iu;
const TS_EXT_RE = /\.(?:[cm]?ts)$/iu;
const JSON_EXT_RE = /\.json$/iu;
const PY_EXT_RE = /\.py$/iu;
const PS1_EXT_RE = /\.ps1$/iu;
const SH_EXT_RE = /\.(?:sh|bash)$/iu;
const GO_EXT_RE = /\.go$/iu;

export const SUPPORTED_AUTO_SYNTAX_LANGUAGES = Object.freeze([
  "javascript",
  "typescript",
  "json",
  "python",
  "powershell",
  "shell",
  "go",
]);

const cachedBinaryAvailability = new Map();

function detectBinaryOnPath(candidates, probeArgs = ["--version"]) {
  const key = candidates.join("|");
  if (cachedBinaryAvailability.has(key)) return cachedBinaryAvailability.get(key);
  for (const bin of candidates) {
    try {
      const probe = spawnSync(bin, probeArgs, {
        windowsHide: true,
        stdio: "ignore",
        timeout: 2500,
        env: scrubbedEnv({ scrubSecrets: true }),
      });
      if (!probe.error && probe.status === 0) {
        cachedBinaryAvailability.set(key, bin);
        return bin;
      }
    } catch {}
  }
  cachedBinaryAvailability.set(key, null);
  return null;
}

function defaultSyntaxToolDetector(lang) {
  if (lang === "python") return detectBinaryOnPath(process.platform === "win32" ? ["python", "python3"] : ["python3", "python"], ["--version"]);
  if (lang === "powershell") return detectBinaryOnPath(process.platform === "win32" ? ["pwsh", "powershell"] : ["pwsh"], ["-NoProfile", "-NonInteractive", "-Command", "exit 0"]);
  if (lang === "shell") return detectBinaryOnPath(["bash"], ["--version"]);
  if (lang === "go") return detectBinaryOnPath(["gofmt"], ["-h"]);
  return null;
}

function isSupportedAutoSyntaxPath(p) {
  return JS_EXT_RE.test(p)
    || TS_EXT_RE.test(p)
    || JSON_EXT_RE.test(p)
    || PY_EXT_RE.test(p)
    || PS1_EXT_RE.test(p)
    || SH_EXT_RE.test(p)
    || GO_EXT_RE.test(p);
}

const PY_AST_CHECK_CODE = "import ast, sys; ast.parse(open(sys.argv[1], 'rb').read(), filename=sys.argv[1])";
const PS1_AST_CHECK_CODE = "$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile($env:DSH_MENTOR_CHECK_FILE, [ref]$null, [ref]$e); if ($e -and $e.Count -gt 0) { $e | ForEach-Object { [Console]::Error.WriteLine($_.ToString()) }; exit 1 }";

const JSONC_PATH_RE = /(?:^|\/)(?:[tj]sconfig(?:\.[^/]+)?\.json|\.vscode\/[^/]+\.json)$/iu;
const SCRUB_ENV_KEYS = new Set([
  "NODE_OPTIONS",
  "NODE_EXTRA_CA_CERTS",
  "PYTHONSTARTUP",
  "PYTHONPATH",
  "PYTHONHOME",
]);

const SECRET_ENV_KEY_RE = /(?:^|_)(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|AUTH_TOKEN|ACCESS_KEY)(?:$|_)|^(?:OPENAI_|ANTHROPIC_|DEEPSEEK_|GEMINI_|GITHUB_TOKEN|GH_TOKEN|NPM_TOKEN|AWS_SECRET|AWS_SESSION)/iu;

let cachedRealNode = null;

function isUsableRealNodeBinary(candidate, currentExecPath) {
  if (!candidate || typeof candidate !== "string") return false;
  if (currentExecPath) {
    try {
      const candKey = process.platform === "win32" ? path.resolve(candidate).toLowerCase() : path.resolve(candidate);
      const execKey = process.platform === "win32" ? path.resolve(currentExecPath).toLowerCase() : path.resolve(currentExecPath);
      if (candKey === execKey) return false;
    } catch {}
  }
  try {
    const probeEnv = { ...process.env };
    for (const k of Object.keys(probeEnv)) {
      if (k.toUpperCase() === "ELECTRON_RUN_AS_NODE") delete probeEnv[k];
    }
    const probe = spawnSync(candidate, ["-v"], {
      windowsHide: true,
      encoding: "utf8",
      timeout: 2500,
      env: probeEnv,
    });
    return !probe.error && probe.status === 0 && /^v\d+\./u.test(String(probe.stdout ?? "").trim());
  } catch {
    return false;
  }
}

function isElectronHostProcess(execPath = process.execPath) {
  if (process.versions?.electron) return true;
  if (!execPath || typeof execPath !== "string") return false;
  const base = path.basename(execPath).toLowerCase();
  return base === "electron" || base === "electron.exe" || base.includes("harness.exe");
}

/**
 * 解析真正独立的 Node.js 可执行文件：
 * 在 Electron 桌面宿主（如 Windows 下的 `DeepSeek Harness.exe`）中，`process.execPath` 指向 Electron 二进制，
 * 直接拿它跑 `node --test` 会导致无环境变量时假退出 0、带 `ELECTRON_RUN_AS_NODE=1` 时清理临时目录触发 EPERM。
 * 优先级：
 *   1. 非 Electron 进程 → 直接返回 `process.execPath`；
 *   2. Electron 进程 → 优先探测宿主自带的独立 Node（`resources/runtime/primary-runtime/dependencies/node/bin/node(.exe)` 等），
 *      其次探测系统 `PATH` 上的 `node(.exe)`，校验 `-v` 输出 `v<major>.` 后缓存复用；
 *   3. 仅在系统完全不存在独立 Node 时才降级回 `process.execPath` 并标记 `isElectronFallback: true`。
 */
export function resolveNodeExecutable({
  isElectron = isElectronHostProcess(),
  execPath = process.execPath,
  resourcesPath = process.resourcesPath ?? "",
  probe = null,
  bypassCache = false,
} = {}) {
  const defaultIsElectron = isElectronHostProcess();
  const useDefaultCache = !bypassCache && probe === null && isElectron === defaultIsElectron && execPath === process.execPath;
  if (useDefaultCache && cachedRealNode) return cachedRealNode;

  if (!isElectron) {
    const res = { bin: execPath, isElectronFallback: false, source: "process-execPath" };
    if (useDefaultCache) cachedRealNode = res;
    return res;
  }

  const nodeName = process.platform === "win32" ? "node.exe" : "node";
  const execDir = execPath ? path.dirname(execPath) : "";
  const resourceDirs = [
    resourcesPath,
    execDir ? path.join(execDir, "resources") : "",
    execDir ? path.resolve(execDir, "..", "Resources") : "",
  ].filter(Boolean);

  const fileCandidates = [];
  for (const rDir of resourceDirs) {
    fileCandidates.push(
      path.join(rDir, "runtime", "primary-runtime", "dependencies", "node", "bin", nodeName),
      path.join(rDir, "runtime", "primary-runtime", "dependencies", "node", nodeName),
      path.join(rDir, "node", "bin", nodeName),
      path.join(rDir, "node", nodeName),
    );
  }
  if (execDir) {
    fileCandidates.push(path.join(execDir, nodeName));
  }

  const checkBin = typeof probe === "function"
    ? (cand) => Boolean(probe(cand))
    : (cand) => isUsableRealNodeBinary(cand, execPath);

  const tried = new Set();
  for (const cand of fileCandidates) {
    const key = process.platform === "win32" ? cand.toLowerCase() : cand;
    if (tried.has(key)) continue;
    tried.add(key);
    if (typeof probe !== "function" && !existsSync(cand)) continue;
    if (checkBin(cand)) {
      const res = { bin: cand, isElectronFallback: false, source: "bundled-node" };
      if (useDefaultCache) cachedRealNode = res;
      return res;
    }
  }

  for (const pathBin of process.platform === "win32" ? ["node.exe", "node"] : ["node"]) {
    if (checkBin(pathBin)) {
      const res = { bin: pathBin, isElectronFallback: false, source: "path-node" };
      if (useDefaultCache) cachedRealNode = res;
      return res;
    }
  }

  const fallback = { bin: execPath, isElectronFallback: true, source: "electron-fallback" };
  if (useDefaultCache) cachedRealNode = fallback;
  return fallback;
}

export function scrubbedEnv({ scrubSecrets = false, resolvedNode = null } = {}) {
  const env = { ...process.env };
  // Windows 环境变量大小写不敏感，必须按大写统一剔除防 Node_Options 绕过；
  // v2.0 M0 (B4)：执行仓库自定义命令时同步剔除宿主 API Key/Token/Secret 环境变量，防凭据外泄。
  for (const key of Object.keys(env)) {
    if (SCRUB_ENV_KEYS.has(key.toUpperCase())) {
      delete env[key];
      continue;
    }
    if (scrubSecrets && SECRET_ENV_KEY_RE.test(key)) {
      delete env[key];
    }
  }
  env.GIT_TERMINAL_PROMPT = "0";
  const resolved = resolvedNode ?? resolveNodeExecutable();
  if (resolved.isElectronFallback) {
    // 仅在系统无独立 Node、被迫回落 Electron 二进制时设置 ELECTRON_RUN_AS_NODE=1
    env.ELECTRON_RUN_AS_NODE = "1";
  } else {
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === "ELECTRON_RUN_AS_NODE") delete env[key];
    }
    // Electron 桌面宿主下将解析到的独立 Node 所在目录前置进 PATH，确保 shell precheck（如 `node --test`）也命中真 Node
    if (resolved.source === "bundled-node" && path.isAbsolute(resolved.bin)) {
      const nodeDir = path.dirname(resolved.bin);
      const pathKeyName = Object.keys(env).find((k) => k.toUpperCase() === "PATH") || "PATH";
      const curPath = String(env[pathKeyName] ?? "");
      const parts = curPath.split(path.delimiter).filter(Boolean);
      const already = parts.some((p) => (process.platform === "win32" ? p.toLowerCase() === nodeDir.toLowerCase() : p === nodeDir));
      if (!already) {
        env[pathKeyName] = curPath ? `${nodeDir}${path.delimiter}${curPath}` : nodeDir;
      }
    }
  }
  return env;
}

const ESM_SYNTAX_HINT_RE = /(?:^|[\r\n])\s*(?:import\s+[\s{*'"a-zA-Z0-9_$]|export\s+(?:default\b|const\b|let\b|var\b|function\b|async\b|class\b|\{|\*))/u;

/**
 * 零依赖校验 JS/ESM 源码语法（绕开 Node 24 `--check` 在无 type:module 目录下对损坏 ESM 误返 0 的缺陷）。
 */
export function checkJsSyntaxFromSource(source, filename = "check.js") {
  const code = String(source ?? "");
  const lowName = String(filename ?? "").toLowerCase();
  const isEsm = lowName.endsWith(".mjs") || (!lowName.endsWith(".cjs") && ESM_SYNTAX_HINT_RE.test(code));
  if (!isEsm) {
    try {
      new vm.Script(code, { filename });
      return { ok: true, stderr: "" };
    } catch (err) {
      return { ok: false, stderr: String(err?.message ?? err) };
    }
  }
  // ESM 走隔离独立 node --input-type=module --check（stdin 传入源码，不依赖 package.json type 字段，绝不执行代码）
  const res = spawnSync(resolveNodeExecutable().bin, ["--input-type=module", "--check"], {
    input: code,
    encoding: "utf8",
    windowsHide: true,
    timeout: 5000,
    env: scrubbedEnv({ scrubSecrets: true }),
  });
  if (res.error) return { ok: false, stderr: String(res.error.message ?? res.error) };
  if (res.status !== 0) return { ok: false, stderr: String(res.stderr || res.stdout || "ESM syntax error").trim() };
  return { ok: true, stderr: "" };
}

function runDirectBinary(bin, args, { cwd, timeoutMs = AUTO_SYNTAX_TIMEOUT_MS, extraEnv = null }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const baseEnv = scrubbedEnv({ scrubSecrets: true });
    const env = extraEnv ? { ...baseEnv, ...extraEnv } : baseEnv;
    execFile(bin, args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: EXEC_MAX_BUFFER,
      windowsHide: true,
      env,
    }, (error, stdout, stderr) => {
      const durationMs = Date.now() - started;
      const timedOut = Boolean(error && (error.killed || error.signal === "SIGTERM") && durationMs >= timeoutMs - 50);
      const exitCode = error ? (typeof error.code === "number" ? error.code : 1) : 0;
      resolve({
        ok: !error,
        exitCode,
        timedOut,
        durationMs,
        stdout: String(stdout ?? ""),
        stderr: String(stderr ?? (error && !stderr ? error.message : "")),
      });
    });
  });
}

async function detectNearestPackageType(absFilePath, workspaceRoot, dirCache) {
  let stopDir = path.resolve(workspaceRoot);
  try { stopDir = realpathSync(stopDir); } catch {}
  const stopKey = process.platform === "win32" ? stopDir.toLowerCase() : stopDir;
  let dir = path.dirname(path.resolve(absFilePath));
  const visited = [];
  while (dir) {
    const dirKey = process.platform === "win32" ? dir.toLowerCase() : dir;
    if (dirCache.has(dirKey)) {
      const hit = dirCache.get(dirKey);
      for (const v of visited) dirCache.set(v, hit);
      return hit;
    }
    visited.push(dirKey);
    try {
      const raw = await readFile(path.join(dir, "package.json"), "utf8");
      const parsed = JSON.parse(raw);
      const t = parsed?.type === "module"
        ? "module"
        : (parsed?.type === "commonjs" ? "commonjs" : "unspecified");
      for (const v of visited) dirCache.set(v, t);
      return t;
    } catch {}
    const parent = path.dirname(dir);
    if (dirKey === stopKey || parent === dir) break;
    dir = parent;
  }
  for (const v of visited) dirCache.set(v, "unspecified");
  return "unspecified";
}

/**
 * 异步非阻塞版 ESM 源码级语法校验（v2.2 M2：替代热路径上的 spawnSync，不阻塞事件循环；安全捕获同步异常与真实 timedOut）。
 */
function checkEsmSyntaxAsync(code, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const started = Date.now();
    const outChunks = [];
    const errChunks = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;
    let timedOut = false;
    const finish = (ok, errText = "") => {
      if (settled) return;
      settled = true;
      resolve({ ok, timedOut, stderr: errText, durationMs: Date.now() - started });
    };
    let child;
    try {
      child = spawn(resolveNodeExecutable().bin, ["--input-type=module", "--check"], {
        windowsHide: true,
        env: scrubbedEnv({ scrubSecrets: true }),
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      finish(false, String(err?.message ?? err));
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGTERM"); } catch {}
      finish(false, "ESM syntax check timed out");
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (d) => {
      const buf = Buffer.isBuffer(d) ? d : Buffer.from(String(d), "utf8");
      if (outBytes < 16384) { outChunks.push(buf); outBytes += buf.length; }
    });
    child.stderr?.on("data", (d) => {
      const buf = Buffer.isBuffer(d) ? d : Buffer.from(String(d), "utf8");
      if (errBytes < 16384) { errChunks.push(buf); errBytes += buf.length; }
    });
    child.on("error", (err) => { clearTimeout(timer); finish(false, String(err?.message ?? err)); });
    child.on("close", (codeStatus) => {
      clearTimeout(timer);
      if (codeStatus === 0) finish(true, "");
      else {
        const stderrStr = Buffer.concat(errChunks).toString("utf8");
        const stdoutStr = Buffer.concat(outChunks).toString("utf8");
        finish(false, String(stderrStr || stdoutStr || "ESM syntax error").trim());
      }
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(code);
  });
}

const AUTO_SYNTAX_CONCURRENCY = 4;

/**
 * 零配置多语言安全语法硬检查（v2.2：JS/MJS/CJS + TS/MTS/CTS + JSON + Python + PowerShell + Bash + Go；
 * 严格只读 AST/解析器、无 __pycache__/临时产物污染、受限并发 4 + 内容寻址 CAS 缓存，缺工具链自动优雅跳过）。
 */
export async function runAutoSyntaxPrechecks({
  workspaceRoot,
  changedFiles = [],
  timeoutMs = AUTO_SYNTAX_TIMEOUT_MS,
  binaryRunner = runDirectBinary,
  toolDetector = defaultSyntaxToolDetector,
  useCache = true,
} = {}) {
  const cwdCheck = resolvePrecheckCwd(workspaceRoot, null);
  if (!cwdCheck.ok) {
    const hasFiles = Array.isArray(changedFiles) && changedFiles.length > 0;
    if (!hasFiles) {
      return { ok: true, total: 0, passed: 0, failed: 0, durationMs: 0, cacheHits: 0, cacheSavedMs: 0, results: [], auto: true, truncated: false };
    }
    return {
      ok: false,
      total: 1,
      passed: 0,
      failed: 1,
      durationMs: 0,
      cacheHits: 0,
      cacheSavedMs: 0,
      results: [{
        id: "auto_cwd_invalid",
        label: "auto-syntax: invalid workspaceRoot",
        command: "",
        ok: false,
        exitCode: 1,
        timedOut: false,
        durationMs: 0,
        stdoutTail: "",
        stderrTail: redactSensitiveOutput(cwdCheck.error || "invalid workspaceRoot").text,
        auto: true,
      }],
      auto: true,
      truncated: false,
    };
  }
  const allSupported = (Array.isArray(changedFiles) ? changedFiles : [])
    .map((f) => (typeof f === "string" ? { path: f, status: "modified" } : f))
    .filter((f) => f && f.status !== "deleted" && typeof f.path === "string" && f.path.trim())
    .map((f) => f.path.replace(/\\/gu, "/"))
    .filter((p) => isSupportedAutoSyntaxPath(p));
  const activeFiles = allSupported.slice(0, MAX_AUTO_SYNTAX_FILES);
  const truncated = allSupported.length > activeFiles.length;

  if (!activeFiles.length) {
    return { ok: true, total: 0, passed: 0, failed: 0, durationMs: 0, cacheHits: 0, cacheSavedMs: 0, results: [], auto: true, truncated: false };
  }

  const startedAt = Date.now();
  const perFileTimeout = clampTimeout(timeoutMs, AUTO_SYNTAX_TIMEOUT_MS);
  const allowCache = Boolean(useCache !== false && binaryRunner === runDirectBinary);
  const pkgTypeCache = new Map();
  let cacheHits = 0;
  let cacheSavedMs = 0;

  async function trySyntaxCacheLookup(absPath, ext, moduleType, toolSig) {
    try {
      const raw = await readFile(absPath, "utf8");
      if (Buffer.byteLength(raw, "utf8") > MAX_MANIFEST_READ_BYTES) {
        return { raw: null, cacheKey: null, cached: null };
      }
      if (!allowCache) {
        // 严审重做（useCache=false）仍须保留 raw 源码供 checkEsmSyntaxAsync 检查 ESM 语法，仅跳过缓存读写
        return { raw, cacheKey: null, cached: null };
      }
      const fileSha256 = createHash("sha256").update(raw, "utf8").digest("hex");
      const cacheKey = buildSyntaxCacheKey({ fileSha256, ext, moduleType, toolSig });
      const cached = cacheKey ? getVerifyCacheEntry(cacheKey) : null;
      return { raw, cacheKey, cached: cached && cached.ok === true ? cached : null };
    } catch {
      return { raw: null, cacheKey: null, cached: null };
    }
  }

  async function checkOneFile(rel, idx) {
    const absCheck = resolvePrecheckCwd(workspaceRoot, rel);
    if (!absCheck.ok) return null;
    const execStart = Date.now();
    const ext = (path.extname(rel) || "").toLowerCase();

    // 1) JSON
    if (JSON_EXT_RE.test(rel)) {
      if (JSONC_PATH_RE.test(rel)) return null;
      const hit = await trySyntaxCacheLookup(absCheck.cwd, ".json", "json", "json-builtin");
      if (hit.cached) {
        cacheHits += 1;
        cacheSavedMs += Math.max(0, Number(hit.cached.durationMs) || 0);
        return { ...hit.cached, id: `auto_json_${idx + 1}`, label: `auto-syntax: JSON.parse ${rel}`, command: `JSON.parse(${rel})`, durationMs: 0, fromCache: true };
      }
      try {
        const raw = hit.raw ?? await readFile(absCheck.cwd, "utf8");
        if (Buffer.byteLength(raw, "utf8") <= MAX_MANIFEST_READ_BYTES) {
          JSON.parse(raw);
          const entry = {
            id: `auto_json_${idx + 1}`,
            label: `auto-syntax: JSON.parse ${rel}`,
            command: `JSON.parse(${rel})`,
            ok: true,
            exitCode: 0,
            timedOut: false,
            durationMs: Date.now() - execStart,
            stdoutTail: "",
            stderrTail: "",
            auto: true,
            language: "json",
          };
          if (allowCache && hit.cacheKey) setVerifyCacheEntry(hit.cacheKey, entry, { kind: "auto-syntax", savedDurationMs: entry.durationMs });
          return entry;
        }
        return null;
      } catch (err) {
        return {
          id: `auto_json_${idx + 1}`,
          label: `auto-syntax: JSON.parse ${rel}`,
          command: `JSON.parse(${rel})`,
          ok: false,
          exitCode: 1,
          timedOut: false,
          durationMs: Date.now() - execStart,
          stdoutTail: "",
          stderrTail: redactSensitiveOutput(tailText(err?.message ?? err)).text,
          auto: true,
          language: "json",
        };
      }
    }

    // 2) TypeScript (.ts / .mts / .cts) — 0 依赖 Node 内置 SWC stripTypeScriptTypes (<1ms，零子进程)
    if (TS_EXT_RE.test(rel)) {
      const stripFn = typeof nodeModule.stripTypeScriptTypes === "function" ? nodeModule.stripTypeScriptTypes : null;
      if (!stripFn) return null;
      const hit = await trySyntaxCacheLookup(absCheck.cwd, ext, "typescript", `node-ts:${process.version}`);
      if (hit.cached) {
        cacheHits += 1;
        cacheSavedMs += Math.max(0, Number(hit.cached.durationMs) || 0);
        return { ...hit.cached, id: `auto_ts_${idx + 1}`, label: `auto-syntax: ts-parse ${rel}`, command: `stripTypeScriptTypes(${rel})`, durationMs: 0, fromCache: true };
      }
      try {
        const raw = hit.raw ?? await readFile(absCheck.cwd, "utf8");
        if (Buffer.byteLength(raw, "utf8") > MAX_MANIFEST_READ_BYTES) return null;
        stripFn(raw, { mode: "transform" });
        const entry = {
          id: `auto_ts_${idx + 1}`,
          label: `auto-syntax: ts-parse ${rel}`,
          command: `stripTypeScriptTypes(${rel})`,
          ok: true,
          exitCode: 0,
          timedOut: false,
          durationMs: Date.now() - execStart,
          stdoutTail: "",
          stderrTail: "",
          auto: true,
          language: "typescript",
        };
        if (allowCache && hit.cacheKey) setVerifyCacheEntry(hit.cacheKey, entry, { kind: "auto-syntax", savedDurationMs: entry.durationMs });
        return entry;
      } catch (err) {
        // 仅拦截真正的语法错误（ERR_INVALID_TYPESCRIPT_SYNTAX）；对冷门实验语法不误杀
        if (err?.code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") return null;
        return {
          id: `auto_ts_${idx + 1}`,
          label: `auto-syntax: ts-parse ${rel}`,
          command: `stripTypeScriptTypes(${rel})`,
          ok: false,
          exitCode: 1,
          timedOut: false,
          durationMs: Date.now() - execStart,
          stdoutTail: "",
          stderrTail: redactSensitiveOutput(tailText(err?.message ?? err)).text,
          auto: true,
          language: "typescript",
        };
      }
    }

    // 3) Python (.py) / PowerShell (.ps1) / Shell (.sh/.bash) / Go (.go) — 严格只读解析器 + 缺工具优雅跳过
    if (PY_EXT_RE.test(rel) || PS1_EXT_RE.test(rel) || SH_EXT_RE.test(rel) || GO_EXT_RE.test(rel)) {
      let lang = "python";
      let cmdLabel = "";
      let bin = null;
      let args = [];
      let extraEnv = null;
      if (PY_EXT_RE.test(rel)) {
        lang = "python";
        bin = toolDetector("python");
        args = ["-I", "-B", "-c", PY_AST_CHECK_CODE, absCheck.cwd];
        cmdLabel = `python -I -B ast.parse ${rel}`;
      } else if (PS1_EXT_RE.test(rel)) {
        lang = "powershell";
        bin = toolDetector("powershell");
        args = ["-NoProfile", "-NonInteractive", "-Command", PS1_AST_CHECK_CODE];
        extraEnv = { DSH_MENTOR_CHECK_FILE: absCheck.cwd };
        cmdLabel = `pwsh Parser::ParseFile ${rel}`;
      } else if (SH_EXT_RE.test(rel)) {
        lang = "shell";
        bin = toolDetector("shell");
        args = ["-n", absCheck.cwd];
        cmdLabel = `bash -n ${rel}`;
      } else {
        lang = "go";
        bin = toolDetector("go");
        args = ["-e", absCheck.cwd];
        cmdLabel = `gofmt -e ${rel}`;
      }
      if (!bin) return null;

      const hit = await trySyntaxCacheLookup(absCheck.cwd, ext, lang, `${lang}:${bin}`);
      if (hit.cached) {
        cacheHits += 1;
        cacheSavedMs += Math.max(0, Number(hit.cached.durationMs) || 0);
        return { ...hit.cached, id: `auto_${lang}_${idx + 1}`, label: `auto-syntax: ${cmdLabel}`, command: cmdLabel, durationMs: 0, fromCache: true };
      }
      const out = await binaryRunner(bin, args, { cwd: cwdCheck.cwd, timeoutMs: perFileTimeout, ...(extraEnv ? { extraEnv } : {}) });
      const entry = {
        id: `auto_${lang}_${idx + 1}`,
        label: `auto-syntax: ${cmdLabel}`,
        command: cmdLabel,
        ok: Boolean(out?.ok),
        exitCode: Number.isInteger(out?.exitCode) ? out.exitCode : (out?.ok ? 0 : 1),
        timedOut: Boolean(out?.timedOut),
        durationMs: Number.isFinite(out?.durationMs) ? Math.max(0, Math.trunc(out.durationMs)) : (Date.now() - execStart),
        stdoutTail: lang === "go" ? "" : redactSensitiveOutput(tailText(out?.stdout)).text,
        stderrTail: redactSensitiveOutput(tailText(out?.stderr)).text,
        auto: true,
        language: lang,
      };
      if (allowCache && hit.cacheKey && entry.ok === true) {
        setVerifyCacheEntry(hit.cacheKey, entry, { kind: "auto-syntax", savedDurationMs: entry.durationMs });
      }
      return entry;
    }

    // 4) JS / MJS / CJS：默认执行器下先读源码计算内容哈希 + 最近 package.json type，命中 CAS 缓存直接 <1ms 返回；
    // 严格遵守已确认的模块类型（显式 type="commonjs" 不得按 ESM 放行，type="module" 必须按 ESM 解析）。
    let rawJs = null;
    let syntaxCacheKey = null;
    const moduleType = ext === ".mjs"
      ? "module"
      : ext === ".cjs"
        ? "commonjs"
        : await detectNearestPackageType(absCheck.cwd, workspaceRoot, pkgTypeCache);
    if (binaryRunner === runDirectBinary) {
      const hit = await trySyntaxCacheLookup(absCheck.cwd, ext || ".js", moduleType, process.version);
      rawJs = hit.raw;
      syntaxCacheKey = hit.cacheKey;
      if (hit.cached) {
        cacheHits += 1;
        cacheSavedMs += Math.max(0, Number(hit.cached.durationMs) || 0);
        return {
          ...hit.cached,
          id: `auto_js_${idx + 1}`,
          label: `auto-syntax: node --check ${rel}`,
          command: `node --check ${rel}`,
          durationMs: 0,
          fromCache: true,
        };
      }
    }

    let out;
    const lowRel = rel.toLowerCase();
    const shouldCheckAsEsm = lowRel.endsWith(".mjs") ||
      (!lowRel.endsWith(".cjs") && (moduleType === "module" || (moduleType !== "commonjs" && ESM_SYNTAX_HINT_RE.test(rawJs ?? ""))));
    if (binaryRunner === runDirectBinary && rawJs !== null && shouldCheckAsEsm) {
      const esmCheck = await checkEsmSyntaxAsync(rawJs, perFileTimeout);
      out = {
        ok: esmCheck.ok,
        exitCode: esmCheck.ok ? 0 : 1,
        timedOut: Boolean(esmCheck.timedOut),
        durationMs: esmCheck.durationMs,
        stdout: "",
        stderr: esmCheck.stderr,
      };
    } else {
      out = await binaryRunner(resolveNodeExecutable().bin, ["--check", absCheck.cwd], {
        cwd: cwdCheck.cwd,
        timeoutMs: perFileTimeout,
      });
    }

    const entry = {
      id: `auto_js_${idx + 1}`,
      label: `auto-syntax: node --check ${rel}`,
      command: `node --check ${rel}`,
      ok: Boolean(out?.ok),
      exitCode: Number.isInteger(out?.exitCode) ? out.exitCode : (out?.ok ? 0 : 1),
      timedOut: Boolean(out?.timedOut),
      durationMs: Number.isFinite(out?.durationMs) ? Math.max(0, Math.trunc(out.durationMs)) : (Date.now() - execStart),
      stdoutTail: redactSensitiveOutput(tailText(out?.stdout)).text,
      stderrTail: redactSensitiveOutput(tailText(out?.stderr)).text,
      auto: true,
      language: "javascript",
    };
    if (allowCache && syntaxCacheKey && entry.ok === true) {
      setVerifyCacheEntry(syntaxCacheKey, entry, { kind: "auto-syntax", savedDurationMs: entry.durationMs });
    }
    return entry;
  }

  // 受限并发 4 批处理，保顺序输出
  const slots = new Array(activeFiles.length).fill(null);
  let cursor = 0;
  const workerCount = Math.min(AUTO_SYNTAX_CONCURRENCY, activeFiles.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (cursor < activeFiles.length) {
      const myIdx = cursor;
      cursor += 1;
      slots[myIdx] = await checkOneFile(activeFiles[myIdx], myIdx);
    }
  }));

  const results = slots.filter(Boolean);
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  return {
    ok: failed === 0,
    total: results.length,
    passed,
    failed,
    durationMs: Date.now() - startedAt,
    cacheHits,
    cacheSavedMs,
    results,
    auto: true,
    truncated,
  };
}

/**
 * 全量分批多语言只读安全语法检查：供主会话上报、worktree 局部校验与批尾集成校验共用，
 * 彻底消除 20 文件硬截断导致的第 21+ 个文件语法错误漏检；单批异常或意外截断均 fail-closed。
 */
export async function runAutoSyntaxPrechecksAll({
  workspaceRoot,
  changedFiles = [],
  timeoutMs = AUTO_SYNTAX_TIMEOUT_MS,
  binaryRunner = runDirectBinary,
  toolDetector = defaultSyntaxToolDetector,
  useCache = true,
  chunkSize = MAX_AUTO_SYNTAX_FILES,
  checkBatch = runAutoSyntaxPrechecks,
} = {}) {
  const deduped = [];
  const seen = new Set();
  for (const item of Array.isArray(changedFiles) ? changedFiles : []) {
    const obj = typeof item === "string" ? { path: item, status: "modified" } : item;
    if (!obj || obj.status === "deleted" || typeof obj.path !== "string" || !obj.path.trim()) continue;
    const norm = obj.path.replace(/\\/gu, "/");
    if (!isSupportedAutoSyntaxPath(norm)) continue;
    const key = process.platform === "win32" ? norm.toLowerCase() : norm;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push({ ...obj, path: norm });
  }
  if (!deduped.length) {
    return { ok: true, total: 0, passed: 0, failed: 0, durationMs: 0, cacheHits: 0, cacheSavedMs: 0, results: [], auto: true, truncated: false };
  }
  const step = Math.max(1, Math.min(MAX_AUTO_SYNTAX_FILES, Number(chunkSize) || MAX_AUTO_SYNTAX_FILES));
  const allResults = [];
  let total = 0;
  let passed = 0;
  let failed = 0;
  let durationMs = 0;
  let cacheHits = 0;
  let cacheSavedMs = 0;
  let truncated = false;
  let ok = true;

  for (let offset = 0; offset < deduped.length; offset += step) {
    const chunk = deduped.slice(offset, offset + step);
    const res = await checkBatch({
      workspaceRoot,
      changedFiles: chunk,
      timeoutMs,
      binaryRunner,
      toolDetector,
      useCache,
    });
    if (!res || typeof res.ok !== "boolean") {
      ok = false;
      failed += 1;
      total += 1;
      allResults.push({
        id: `auto_chunk_invalid_${offset}`,
        label: "auto-syntax: invalid batch result",
        command: "",
        ok: false,
        exitCode: 1,
        timedOut: false,
        durationMs: 0,
        stdoutTail: "",
        stderrTail: "auto-syntax batch returned invalid result",
        auto: true,
      });
      break;
    }
    if (Array.isArray(res.results)) allResults.push(...res.results);
    total += Number(res.total) || 0;
    passed += Number(res.passed) || 0;
    failed += Number(res.failed) || 0;
    durationMs += Number(res.durationMs) || 0;
    cacheHits += Number(res.cacheHits) || 0;
    cacheSavedMs += Number(res.cacheSavedMs) || 0;
    if (res.truncated === true) {
      truncated = true;
      ok = false;
      break;
    }
    if (res.ok === false) {
      ok = false;
      break;
    }
  }
  return {
    ok: ok && failed === 0 && !truncated,
    total,
    passed,
    failed,
    durationMs,
    cacheHits,
    cacheSavedMs,
    results: allResults,
    auto: true,
    truncated,
  };
}

/**
 * 只读探测项目清单文件并给出前置检查建议（绝不静默执行，必须由计划或人工显式声明才运行）。
 */
export async function detectSuggestedPrechecks(workspaceRoot) {
  const cwdCheck = resolvePrecheckCwd(workspaceRoot, null);
  if (!cwdCheck.ok) return [];
  const root = cwdCheck.cwd;
  const suggestions = [];

  async function tryReadText(rel) {
    try {
      const buf = await readFile(path.join(root, rel));
      if (buf.length > MAX_MANIFEST_READ_BYTES) return null;
      return buf.toString("utf8");
    } catch {
      return null;
    }
  }

  const pkgRaw = await tryReadText("package.json");
  if (pkgRaw) {
    try {
      const pkg = JSON.parse(pkgRaw);
      const scripts = pkg?.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
      for (const key of ["check", "typecheck", "lint", "test"]) {
        if (typeof scripts[key] === "string" && scripts[key].trim()) {
          suggestions.push({
            source: "package.json",
            label: `npm run ${key}`,
            command: `npm run ${key}`,
            scriptPreview: scripts[key].trim().slice(0, 120),
            requiresConfirmation: true,
          });
        }
      }
    } catch { /* ignore invalid json */ }
  }

  const tsconfig = await tryReadText("tsconfig.json");
  if (tsconfig) {
    suggestions.push({
      source: "tsconfig.json",
      label: "tsc --noEmit",
      command: "tsc --noEmit",
      requiresConfirmation: true,
    });
  }

  const pyproject = await tryReadText("pyproject.toml");
  if (pyproject) {
    suggestions.push({
      source: "pyproject.toml",
      label: "pytest -q",
      command: "pytest -q",
      requiresConfirmation: true,
    });
  }

  const cargo = await tryReadText("Cargo.toml");
  if (cargo) {
    suggestions.push({
      source: "Cargo.toml",
      label: "cargo check --offline",
      command: "cargo check --offline",
      requiresConfirmation: true,
    });
  }

  const gomod = await tryReadText("go.mod");
  if (gomod) {
    suggestions.push({
      source: "go.mod",
      label: "go test ./...",
      command: "go test ./...",
      requiresConfirmation: true,
    });
  }

  return suggestions.slice(0, 8);
}

const SCOPED_NODE_TEST_RE = /\.(?:test|spec)\.(?:m?js|cjs)$/iu;
const SCOPED_PY_TEST_RE = /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.py)$/iu;
const MAX_SCOPED_TESTS = 4;

/**
 * v2.3 · 零配置范围单测自动发现（Scoped Changed-Test Auto-Discovery）：
 * 仅从当前阶段真实改动文件中筛出被修改/新增的测试文件（≤4 个），绝不跑全仓慢测试。
 */
export function discoverScopedChangedTests({ workspaceRoot, changedFiles = [] } = {}) {
  if (!workspaceRoot || !Array.isArray(changedFiles) || !changedFiles.length) return [];
  const cwdCheck = resolvePrecheckCwd(workspaceRoot, null);
  if (!cwdCheck.ok) return [];
  const root = cwdCheck.cwd;
  const discovered = [];
  const seen = new Set();

  for (const item of changedFiles) {
    const rel = (typeof item === "string" ? item : item?.path ?? "").replace(/\\/gu, "/").replace(/^\.\//u, "").trim();
    if (!rel || seen.has(rel)) continue;
    let runnerKind = null;
    if (SCOPED_NODE_TEST_RE.test(rel)) runnerKind = "node-test";
    else if (SCOPED_PY_TEST_RE.test(rel)) runnerKind = "py-test";
    if (!runnerKind) continue;

    const absCheck = resolvePrecheckCwd(workspaceRoot, rel);
    if (!absCheck.ok) continue;
    const lexAbs = path.resolve(root, rel);
    try {
      const st = lstatSync(lexAbs);
      if (st.isSymbolicLink() || !st.isFile()) continue;
    } catch { continue; }
    seen.add(rel);
    discovered.push({ rel, abs: absCheck.cwd, runnerKind });
    if (discovered.length >= MAX_SCOPED_TESTS) break;
  }
  return discovered;
}

/**
 * v2.3 · 确定性范围单测执行器（仅对改动的测试文件直接 execFile 运行，15s 硬上限，支持 CAS 缓存）。
 */
export async function runScopedChangedTestPrechecks({
  workspaceRoot,
  changedFiles = [],
  workspaceDigest = null,
  timeoutMs = 15_000,
  useCache = true,
} = {}) {
  const targets = discoverScopedChangedTests({ workspaceRoot, changedFiles });
  if (!targets.length) {
    return { ok: true, total: 0, passed: 0, failed: 0, durationMs: 0, cacheHits: 0, cacheSavedMs: 0, results: [], scopedTests: true };
  }
  const cwdCheck = resolvePrecheckCwd(workspaceRoot, null);
  if (!cwdCheck.ok) {
    return { ok: true, total: 0, passed: 0, failed: 0, durationMs: 0, cacheHits: 0, cacheSavedMs: 0, results: [], scopedTests: true };
  }
  const root = cwdCheck.cwd;
  const capTimeout = Math.max(2000, Math.min(Number(timeoutMs) || 15_000, 30_000));
  const startedAt = Date.now();
  const results = [];
  let cacheHits = 0;
  let cacheSavedMs = 0;

  for (let i = 0; i < targets.length; i += 1) {
    const t = targets[i];
    let fileContent;
    try {
      fileContent = await readFile(t.abs, "utf8");
    } catch {
      continue;
    }
    const contentHash = createHash("sha256").update(fileContent, "utf8").digest("hex").slice(0, 16);
    const wsTag = typeof workspaceDigest === "string" && workspaceDigest.trim().length > 0
      ? workspaceDigest.trim().slice(0, 16)
      : (await computeWorkspaceEnvMtimeSig(workspaceRoot) || "ws-local");
    const wsKey = createHash("sha256").update(path.resolve(workspaceRoot).toLowerCase()).digest("hex").slice(0, 8);
    const cacheKey = useCache !== false
      ? `scoped-test:${wsKey}:${t.runnerKind}:${t.rel}:${contentHash}:${wsTag}`
      : null;
    if (cacheKey) {
      const hit = getVerifyCacheEntry(cacheKey);
      if (hit && hit.ok === true) {
        cacheHits += 1;
        cacheSavedMs += Number(hit.durationMs) || 0;
        results.push({ ...hit, fromCache: true });
        continue;
      }
    }

    let bin = null;
    let args = [];
    if (t.runnerKind === "node-test") {
      // 仅当文件使用 node:test 时自动跑真实 node --test（避开 Electron Harness.exe 假通过 / EPERM）
      if (!/from\s+["']node:test["']|require\s*\(\s*["']node:test["']\s*\)/u.test(fileContent)) continue;
      bin = resolveNodeExecutable().bin;
      args = ["--test", "--test-force-exit", t.abs];
    } else if (t.runnerKind === "py-test") {
      // 优先使用标准库 unittest 跑纯 unittest 测试文件，避免未装 pytest 时误报
      if (!/\bunittest\b/u.test(fileContent)) continue;
      bin = process.platform === "win32" ? "python" : "python3";
      args = ["-m", "unittest", t.abs];
    }
    if (!bin) continue;

    const runOne = await new Promise((resolve) => {
      const t0 = Date.now();
      execFile(bin, args, {
        cwd: root,
        timeout: capTimeout,
        maxBuffer: EXEC_MAX_BUFFER,
        windowsHide: true,
        env: scrubbedEnv({ scrubSecrets: true }),
      }, (err, stdout, stderr) => {
        const durationMs = Date.now() - t0;
        if (err && err.code === "ENOENT") {
          resolve({ skipped: true });
          return;
        }
        const timedOut = Boolean(err?.killed && err?.signal);
        const exitCode = timedOut ? 124 : (typeof err?.code === "number" ? err.code : (err ? 1 : 0));
        resolve({
          skipped: false,
          ok: !err && exitCode === 0,
          exitCode,
          timedOut,
          durationMs,
          stdoutTail: tailText(redactSensitiveOutput(stdout).text),
          stderrTail: tailText(redactSensitiveOutput(stderr || (err ? String(err.message ?? err) : "")).text),
        });
      });
    });

    if (runOne.skipped) continue;
    const entry = {
      id: `scoped_test_${i + 1}`,
      label: `scoped-test: ${t.rel}`,
      command: `${path.basename(bin)} ${args.slice(0, -1).join(" ")} ${t.rel}`,
      ok: runOne.ok,
      exitCode: runOne.exitCode,
      timedOut: runOne.timedOut,
      durationMs: runOne.durationMs,
      stdoutTail: runOne.stdoutTail,
      stderrTail: runOne.stderrTail,
      auto: true,
      scopedTest: true,
    };
    if (cacheKey && entry.ok === true) {
      setVerifyCacheEntry(cacheKey, entry, { kind: "scoped-test", savedDurationMs: entry.durationMs });
    }
    results.push(entry);
  }

  const passed = results.filter((r) => r.ok).length;
  return {
    ok: results.length === passed,
    total: results.length,
    passed,
    failed: results.length - passed,
    durationMs: Date.now() - startedAt,
    cacheHits,
    cacheSavedMs,
    results,
    scopedTests: true,
  };
}
