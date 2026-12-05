/**
 * v2.4 · ARBITER 零文件系统可执行反例沙箱（Zero-FS Counterexample Probe Sandbox）
 *
 * 安全铁律（已通过宿主原型逃逸深度加固）：
 *   1. 绝不向 `vm.createContext` 注入任何宿主领域对象/构造器（Object/Array/Error/Function 等），
 *      全部内置类型严格使用 VM 独立领域原生对象，彻底阻断宿主原型链污染与构造器逃逸；
 *   2. 启用 `codeGeneration: { strings: false, wasm: false }`，在 VM 领域内物理禁用 `eval`/`new Function`/Wasm；
 *   3. `assert` 与 `console` 均在 VM 领域内部定义，只向宿主传回序列化后的原始字符串结果（无跨领域对象引用）；
 *   4. 词法防线 + 24KB 体积上限 + 硬 CPU 超时（默认 1500ms，上限 3000ms），防死循环。
 */

import vm from "node:vm";

const MAX_CODE_BYTES = 24_576;
const MAX_OUTPUT_BYTES = 4_096;
const DEFAULT_TIMEOUT_MS = 1_500;
const MAX_TIMEOUT_MS = 3_000;

// 词法首道防线（配合真实 VM 领域零宿主对象隔离 + Promise 微任务禁用构成纵深防御）
const ESCAPE_TOKEN_RE = /\b(?:process|require|child_process|globalThis|__proto__|prototype|constructor|queueMicrotask|async|await)\b|\bimport\s*\(/u;
const TARGET_ASYNC_RE = /\b(?:queueMicrotask|async|await)\b/u;
const TARGET_ESCAPE_RE = /\bchild_process\b|\bimport\s*\(/u;

/** 把简单 ESM target 源码剥离 import/export，保留命名与默认导出供沙箱内直接调用。 */
function stripEsmForSandbox(source = "") {
  return String(source ?? "")
    .replace(/^\s*import\s+(?:[\s\S]*?\s+from\s+)?["'][^"']+["'];?\s*$/gmu, "")
    .replace(/^\s*export\s+\{[^}]*\};?\s*$/gmu, "")
    .replace(/^\s*export\s+default\s+(?=(?:async\s+)?function\s+[A-Za-z_$][\w$]*|class\s+[A-Za-z_$][\w$]*)/gmu, "")
    .replace(/^\s*export\s+default\s+/gmu, "const __defaultExport = ")
    .replace(/^\s*export\s+(?=(?:async\s+)?(?:function|const|let|var|class)\b)/gmu, "");
}

/** VM 领域内自包含前置定义（零宿主对象跨界传递；闭包冻结 JSON.stringify 防探针篡改序列化结果）。 */
const VM_PRELUDE = `
"use strict";
const __mentorEnv = (() => {
  const __stringify = JSON.stringify;
  const __objectIs = Object.is;
  const __logs = [];
  let __logBytes = 0;
  const __fmt = (a) => {
    if (typeof a === "string") return a;
    try { return __stringify(a); } catch { return String(a); }
  };
  const __pushLog = (...args) => {
    const line = args.map(__fmt).join(" ");
    if (__logBytes + line.length <= ${MAX_OUTPUT_BYTES}) {
      __logs.push(line);
      __logBytes += line.length;
    }
  };
  const consoleObj = Object.freeze({ log: __pushLog, warn: __pushLog, error: __pushLog });
  const assertFn = (cond, msg = "Assertion failed") => {
    if (!cond) throw new Error(String(msg));
  };
  assertFn.equal = (a, b, msg) => {
    if (!__objectIs(a, b)) throw new Error(msg || ("Expected " + __fmt(a) + " === " + __fmt(b)));
  };
  assertFn.deepEqual = (a, b, msg) => {
    if (__fmt(a) !== __fmt(b)) throw new Error(msg || ("DeepEqual failed: " + __fmt(a) + " !== " + __fmt(b)));
  };
  assertFn.throws = (fn, msg) => {
    let threw = false;
    try { fn(); } catch { threw = true; }
    if (!threw) throw new Error(msg || "Expected function to throw");
  };
  Object.freeze(assertFn);
  const __denyAsync = () => {
    const err = new Error("Async microtasks are disabled in sync probe sandbox");
    err.name = "SandboxPolicyError";
    throw err;
  };
  if (typeof Promise === "function" && Promise.prototype) {
    for (const m of ["then", "catch", "finally"]) {
      Object.defineProperty(Promise.prototype, m, { value: __denyAsync, writable: false, configurable: false });
    }
  }
  const pack = (ret, err) => {
    const errObj = err ? { name: String(err && err.name || "Error"), message: String(err && err.message || err) } : null;
    const repro = !errObj && (ret === "BUG_REPRODUCED" || Boolean(ret && typeof ret === "object" && ret.reproduced === true));
    return __stringify({ repro, err: errObj, output: __logs.join("\\n") });
  };
  return Object.freeze({ console: consoleObj, assert: assertFn, pack });
})();
const console = __mentorEnv.console;
const assert = __mentorEnv.assert;
Object.defineProperty(this, "__mentorPack", { value: __mentorEnv.pack, writable: false, configurable: false });
`;

/**
 * 在零文件系统、零宿主对象引用的硬超时纯 JS 沙箱中执行审查员提交的反例探针。
 */
export function runCounterexampleProbe({
  targetSource = "",
  probeCode = "",
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const t0 = performance.now();
  const cleanProbe = String(probeCode ?? "").trim();
  const cleanTarget = String(targetSource ?? "");

  if (!cleanProbe) {
    return { ok: false, reproduced: false, verdict: "inconclusive", reason: "empty-probe", durationMs: 0 };
  }
  if (Buffer.byteLength(cleanProbe, "utf8") + Buffer.byteLength(cleanTarget, "utf8") > MAX_CODE_BYTES) {
    return { ok: false, reproduced: false, verdict: "inconclusive", reason: "probe-exceeds-size-limit", durationMs: 0 };
  }
  if (ESCAPE_TOKEN_RE.test(cleanProbe)) {
    return { ok: false, reproduced: false, verdict: "inconclusive", reason: "sandbox-policy-blocked-token", durationMs: 0 };
  }
  if (TARGET_ESCAPE_RE.test(cleanTarget)) {
    return { ok: false, reproduced: false, verdict: "inconclusive", reason: "sandbox-policy-blocked-token", durationMs: 0 };
  }
  if (TARGET_ASYNC_RE.test(cleanTarget)) {
    return { ok: false, reproduced: false, verdict: "inconclusive", reason: "sandbox-policy-blocked-async", durationMs: 0 };
  }

  const capTimeout = Math.max(100, Math.min(Number(timeoutMs) || DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS));

  // 彻底空原型上下文：零宿主对象注入；禁用 Promise.prototype.then/catch/finally + 词法禁 async/await/queueMicrotask，
  // 避免微任务逃逸拖死宿主事件循环（同时规避 Node.js 在 async_hooks/AsyncLocalStorage 激活时
  // microtaskMode:"afterEvaluate" 触发 timeout 导致 C++ InternalCallbackScope::Close 进程级 abort 的已知缺陷）
  const ctx = vm.createContext(Object.create(null), {
    name: "dsh-mentor-arbiter-probe",
    codeGeneration: { strings: false, wasm: false },
  });

  // 1) 独立加载预置与被测源码（任何顶层初始化错误严格归类为 target-load-error，与探针执行隔离）
  const targetScriptSrc = [VM_PRELUDE, stripEsmForSandbox(cleanTarget)].join("\n");
  try {
    const targetScript = new vm.Script(targetScriptSrc, { filename: "mentor-target.js" });
    targetScript.runInContext(ctx, { timeout: capTimeout, breakOnSigint: true });
  } catch (err) {
    const durationMs = +(performance.now() - t0).toFixed(2);
    const msg = String(err?.message ?? err);
    if (/Script execution timed out/iu.test(msg)) {
      return { ok: false, reproduced: false, verdict: "inconclusive", reason: "probe-timeout", thrownError: msg.slice(0, 240), output: "", durationMs };
    }
    if (err?.name === "SyntaxError") {
      return { ok: false, reproduced: false, verdict: "inconclusive", reason: "target-syntax-error", thrownError: msg.slice(0, 240), output: "", durationMs };
    }
    return { ok: false, reproduced: false, verdict: "inconclusive", reason: "target-load-error", thrownError: msg.slice(0, 320), output: "", durationMs };
  }

  // 2) 独立编译并执行探针函数体，序列化强制走不可篡改的闭包 __mentorPack
  let probeScript;
  try {
    probeScript = new vm.Script(`(function __mentorProbe__() {\n${cleanProbe}\n})()`, { filename: "mentor-probe.js" });
  } catch (err) {
    const durationMs = +(performance.now() - t0).toFixed(2);
    return {
      ok: false,
      reproduced: false,
      verdict: "inconclusive",
      reason: "probe-syntax-error",
      thrownError: String(err?.message ?? err).slice(0, 240),
      output: "",
      durationMs,
    };
  }

  let rawJson = null;
  try {
    const ret = probeScript.runInContext(ctx, { timeout: capTimeout, breakOnSigint: true });
    rawJson = ctx.__mentorPack(ret, null);
  } catch (err) {
    const durationMs = +(performance.now() - t0).toFixed(2);
    const msg = String(err?.message ?? err);
    if (/Script execution timed out/iu.test(msg)) {
      return {
        ok: false,
        reproduced: false,
        verdict: "inconclusive",
        reason: "probe-timeout",
        thrownError: msg.slice(0, 240),
        output: "",
        durationMs,
      };
    }
    rawJson = ctx.__mentorPack(null, err);
  }

  const durationMs = +(performance.now() - t0).toFixed(2);
  const parsed = typeof rawJson === "string" ? JSON.parse(rawJson) : null;
  if (parsed?.err) {
    if (parsed.err.name === "SyntaxError" || parsed.err.name === "SandboxPolicyError" || parsed.err.name === "ReferenceError") {
      const reason = parsed.err.name === "SandboxPolicyError"
        ? "sandbox-policy-blocked-async"
        : parsed.err.name === "ReferenceError"
          ? "probe-reference-error"
          : "probe-syntax-error";
      return {
        ok: false,
        reproduced: false,
        verdict: "inconclusive",
        reason,
        thrownError: `${parsed.err.name}: ${String(parsed.err.message ?? "")}`.slice(0, 240),
        output: String(parsed.output ?? ""),
        durationMs,
      };
    }
    return {
      ok: true,
      reproduced: true,
      verdict: "confirmed-bug",
      thrownError: `${parsed.err.name}: ${parsed.err.message}`.slice(0, 320),
      output: String(parsed.output ?? ""),
      durationMs,
    };
  }
  const reproduced = Boolean(parsed?.repro);
  return {
    ok: true,
    reproduced,
    verdict: reproduced ? "confirmed-bug" : "refuted-hallucination",
    thrownError: null,
    output: String(parsed?.output ?? ""),
    durationMs,
  };
}

/**
 * 批量验证审查 findings 上可选附带的 counterexample 探针（仅用于 revise 核验，零拖慢 pass）。
 */
export function verifyFindingCounterexamples(findings = [], { readFileContent = null, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const list = Array.isArray(findings) ? findings : [];
  let confirmed = 0;
  let refuted = 0;
  let inconclusive = 0;

  const annotated = list.map((f) => {
    if (!f || typeof f !== "object" || !f.counterexample || typeof f.counterexample !== "object") return f;
    const ce = f.counterexample;
    // 优先读取真实工作区文件，避免不可信审查员用伪造 targetSource 覆盖真实代码
    let targetSource = "";
    if (ce.file && typeof readFileContent === "function") {
      try { targetSource = String(readFileContent(ce.file) ?? ""); } catch {}
    }
    if (!targetSource && typeof ce.targetSource === "string") {
      targetSource = ce.targetSource;
    }
    const probeRes = runCounterexampleProbe({
      targetSource,
      probeCode: ce.probeCode ?? "",
      timeoutMs,
    });
    if (probeRes.verdict === "confirmed-bug") confirmed += 1;
    else if (probeRes.verdict === "refuted-hallucination") refuted += 1;
    else inconclusive += 1;
    return {
      ...f,
      probeVerification: {
        verdict: probeRes.verdict,
        reproduced: probeRes.reproduced,
        durationMs: probeRes.durationMs,
        ...(probeRes.thrownError ? { error: probeRes.thrownError } : {}),
        ...(probeRes.reason ? { reason: probeRes.reason } : {}),
      },
    };
  });

  return { findings: annotated, summary: { confirmed, refuted, inconclusive } };
}
