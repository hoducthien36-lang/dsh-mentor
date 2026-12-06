/**
 * v2.5 架构适应度测试套件（Architecture Fitness Tests）
 *
 * 永久锁定全仓工程边界，防止未来演进引入隐性退化：
 *   1. AF-01：全仓零静态 ESM 循环依赖（lib/ + src/）；
 *   2. AF-02：严格分层依赖矩阵（Layer-0 零依赖叶子、禁止反向依赖 adapter/lib、client 零 node:* 隔离）；
 *   3. AF-03：冷启动按需懒加载隔离（lib/index.js 静态入口图禁止急切拉起 20 个冷路径重型模块）；
 *   4. AF-04：src/common.js 纯函数契约、向后兼容再导出等价性及零私拷贝重复声明校验；
 *   5. AF-05：发布硬不变量（零运行时依赖、27 工具、lib/index.js < 1400 行、KV-Cache Token-0 前缀、lib/client.js 零漂移）；
 *   6. AF-06：懒加载路径端到端回归（按需触发 /mentor help、/mentor health 与 Cordis 可选服务桥接均 100% 正常工作）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import { TOOL_NAMES, apply, runtimeReviewPrompt } from "../lib/index.js";
import {
  canonicalJson,
  staticGlobPrefix,
  globMatchesPath,
  sanitizeDsmlArtifacts,
  isSafeRegexPattern,
} from "../src/common.js";
import { sanitizeDsmlArtifacts as otelSanitizeDsml } from "../src/runtime/otel-export.js";
import { globMatchesPath as lessonsGlobMatchesPath } from "../src/runtime/lessons.js";
import { isSafeRegexPattern as ruleCompilerIsSafeRegex } from "../src/review/rule-compiler.js";
import { assembleClientBundle } from "../scripts/build-client.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

function walkJsFiles(relDir, acc = []) {
  const absDir = path.join(ROOT, relDir);
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    const abs = path.join(absDir, entry.name);
    const rel = path.relative(ROOT, abs).replace(/\\/gu, "/");
    if (entry.isDirectory()) walkJsFiles(rel, acc);
    else if (entry.name.endsWith(".js")) acc.push(rel);
  }
  return acc;
}

function parseStaticSpecifiers(relFile) {
  const src = readFileSync(path.join(ROOT, relFile), "utf8");
  const specs = [];
  const re = /(?:^|\n)\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gu;
  for (const m of src.matchAll(re)) {
    specs.push(m[1]);
  }
  return [...new Set(specs)];
}

function parseStaticRelativeTargets(relFile) {
  const abs = path.join(ROOT, relFile);
  return parseStaticSpecifiers(relFile)
    .filter((s) => s.startsWith("."))
    .map((s) => path.relative(ROOT, path.resolve(path.dirname(abs), s)).replace(/\\/gu, "/"));
}

function layerOf(relFile) {
  if (relFile.startsWith("lib/")) return "lib";
  const parts = relFile.split("/");
  return parts.length === 2 ? "src-leaf" : parts[1];
}

function bfsStaticReachable(entryRel) {
  const visited = new Set([entryRel]);
  const queue = [entryRel];
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const nxt of parseStaticRelativeTargets(cur)) {
      if (!visited.has(nxt)) {
        visited.add(nxt);
        queue.push(nxt);
      }
    }
  }
  return visited;
}

test("AF-01 (Zero Circular ESM Imports): 全仓 lib/ 与 src/ 静态模块图零循环依赖", () => {
  const allProd = [...walkJsFiles("lib"), ...walkJsFiles("src")].filter(
    (rel) => rel !== "lib/client.js" && !rel.startsWith("src/client/"),
  );
  const adj = new Map(allProd.map((f) => [f, parseStaticRelativeTargets(f)]));
  const color = new Map();
  const cycles = [];

  function dfs(u, stack) {
    color.set(u, 1);
    for (const v of adj.get(u) ?? []) {
      if (color.get(v) === 1) {
        cycles.push([...stack.slice(stack.indexOf(v)), v]);
      } else if (!color.get(v) && adj.has(v)) {
        dfs(v, [...stack, v]);
      }
    }
    color.set(u, 2);
  }

  for (const f of allProd) {
    if (!color.get(f)) dfs(f, [f]);
  }
  assert.deepEqual(cycles, [], `检测到静态循环依赖：${JSON.stringify(cycles)}`);
});

test("AF-02 (Layer Dependency Boundaries): 严格分层边界与客户端零 node:* 隔离", () => {
  const srcFiles = walkJsFiles("src");
  const violations = [];

  // 1) Layer-0 叶子模块（src/errors.js, src/common.js）必须零外部/内部导入
  for (const leaf of ["src/errors.js", "src/common.js"]) {
    const specs = parseStaticSpecifiers(leaf);
    if (specs.length > 0) {
      violations.push(`Layer-0 叶子 ${leaf} 不允许任何 import/export from，实际：${specs.join(", ")}`);
    }
  }

  // 2) 全 src/ 不得反向依赖 lib/；核心与运行时层不得反向依赖 adapter/；state & persist 遵守下沉边界
  const noAdapterLayers = new Set(["state", "plan", "tools", "persist", "rpc", "commands", "review", "runtime"]);
  for (const rel of srcFiles) {
    const fromLayer = layerOf(rel);
    const specs = parseStaticSpecifiers(rel);

    if (fromLayer === "client") {
      for (const s of specs) {
        if (s.startsWith("node:") || s.startsWith(".")) {
          violations.push(`客户端源码 ${rel} 不应静态导入 ${s}`);
        }
      }
      continue;
    }

    for (const tgt of parseStaticRelativeTargets(rel)) {
      const toLayer = layerOf(tgt);
      if (toLayer === "lib") {
        violations.push(`禁止反向依赖入口层：${rel} -> ${tgt}`);
      }
      if (noAdapterLayers.has(fromLayer) && toLayer === "adapter") {
        violations.push(`禁止下层反向依赖适配层：${rel} -> ${tgt}`);
      }
      if (fromLayer === "state" && !["state", "plan", "review", "src-leaf"].includes(toLayer)) {
        violations.push(`state 层越界依赖：${rel} -> ${tgt} (${toLayer})`);
      }
      if (fromLayer === "persist" && !["persist", "src-leaf"].includes(toLayer)) {
        violations.push(`persist 层越界依赖：${rel} -> ${tgt} (${toLayer})`);
      }
    }
  }

  // 3) lib/client.js 严禁导入 node:*
  const clientSpecs = parseStaticSpecifiers("lib/client.js").filter((s) => s.startsWith("node:"));
  if (clientSpecs.length > 0) {
    violations.push(`lib/client.js 不得包含 node:* 导入：${clientSpecs.join(", ")}`);
  }

  assert.deepEqual(violations, [], `分层架构违规：\n${violations.join("\n")}`);
});

test("AF-03 (Cold-Start Lazy-Load Isolation): 入口静态依赖图隔离 20 个冷路径重型模块", () => {
  const eager = bfsStaticReachable("lib/index.js");

  const mustStayLazy = [
    "src/adapter/slash-commands.js",
    "src/commands/channel.js",
    "src/runtime/diff-mutation.js",
    "src/review/provenance-dsse.js",
    "src/review/sarif.js",
    "src/runtime/otel-export.js",
    "src/runtime/task-passport.js",
    "src/runtime/atif-trace.js",
    "src/runtime/slop-detector.js",
    "src/review/probe-sandbox.js",
    "src/runtime/blast-radius.js",
    "src/review/rule-compiler.js",
    "src/review/receipt.js",
    "src/runtime/handoff-shift.js",
    "src/runtime/saga-wal.js",
    "src/runtime/fitness-import.js",
    "src/runtime/task-health.js",
    "src/runtime/worktree.js",
    "src/runtime/structural-merge.js",
    "src/runtime/verify-review-recovery.js",
  ];

  const leaked = mustStayLazy.filter((mod) => eager.has(mod));
  assert.deepEqual(leaked, [], `以下冷路径模块被重新引入了急切启动依赖图：${leaked.join(", ")}`);
  assert.ok(eager.size <= 70, `冷启动急切加载模块数应 <= 70（当前 ${eager.size}）`);
});

test("AF-04 (Shared Pure Utilities & Zero Duplication): src/common.js 契约、再导出等价与零私拷贝", () => {
  // 1) canonicalJson 与 JSON.stringify 对齐：省略 undefined 属性、数组 undefined -> null、键字典序
  assert.equal(
    canonicalJson({ b: 2, a: 1, skip: undefined, arr: [1, undefined, null, { z: 9, y: undefined, x: 0 }] }),
    '{"a":1,"arr":[1,null,null,{"x":0,"z":9}],"b":2}',
  );
  assert.equal(canonicalJson(undefined), "null");

  // 2) staticGlobPrefix
  assert.equal(staticGlobPrefix("src/security/**/*.js"), "src/security");
  assert.equal(staticGlobPrefix("*.md"), "");
  assert.equal(staticGlobPrefix("a/b/c.js"), "a/b/c.js");

  // 3) globMatchesPath（纯 DP 防 ReDoS）
  assert.equal(globMatchesPath("src/**/*.js", "src/a/b/c.js"), true);
  assert.equal(globMatchesPath("src/*.js", "src/a/b.js"), false);
  assert.equal(globMatchesPath("src/security", "src/security/auth.js"), true);
  const redosStart = performance.now();
  assert.equal(globMatchesPath("*a*a*a*a*a*a*a*a*b", "a".repeat(200)), false);
  assert.ok(performance.now() - redosStart < 50, "globMatchesPath 必须在 50ms 内完成防 ReDoS 线性判定");

  // 4) sanitizeDsmlArtifacts
  const clean = sanitizeDsmlArtifacts("ok</｜DSML｜function_calls><DSML:tag>done");
  assert.deepEqual(clean, { text: "okdone", removed: 2 });

  // 5) 向后兼容再导出引用恒等
  assert.equal(otelSanitizeDsml, sanitizeDsmlArtifacts);
  assert.equal(lessonsGlobMatchesPath, globMatchesPath);
  assert.equal(ruleCompilerIsSafeRegex, isSafeRegexPattern);
  assert.equal(isSafeRegexPattern("foo\\(\\)"), true);
  assert.equal(isSafeRegexPattern("(a+)+$"), false);

  // 6) 全仓禁止再次私拷贝纯工具函数
  const prodFiles = [...walkJsFiles("lib"), ...walkJsFiles("src")].filter(
    (rel) => rel !== "src/common.js" && rel !== "lib/client.js" && !rel.startsWith("src/client/"),
  );
  const dupes = [];
  for (const rel of prodFiles) {
    const txt = readFileSync(path.join(ROOT, rel), "utf8");
    for (const fn of ["canonicalJson", "staticGlobPrefix", "globMatchesPath", "sanitizeDsmlArtifacts", "isSafeRegexPattern"]) {
      if (new RegExp(`\\bfunction\\s+${fn}\\s*\\(`, "u").test(txt)) {
        dupes.push(`${rel} 重复定义了 function ${fn}`);
      }
    }
  }
  assert.deepEqual(dupes, [], `检测到重复纯工具函数定义：\n${dupes.join("\n")}`);
});

test("AF-05 (Hard Release Invariants): 零依赖、27 工具、入口行数、KV-Cache Token-0 前缀与客户端零漂移", () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(Object.keys(pkg.dependencies ?? {}).length, 0, "package.json 不得引入运行时外部 dependencies");
  assert.equal(TOOL_NAMES.length, 27, "对外工具数量必须严格锁定为 27");

  const indexSrc = readFileSync(path.join(ROOT, "lib/index.js"), "utf8");
  const indexLines = indexSrc.split(/\r?\n/u).length;
  assert.ok(indexLines < 1400, `lib/index.js 行数必须严格 < 1400（实际 ${indexLines}）`);
  assert.match(indexSrc, /^export function runtimeReviewPrompt\s*\(/mu, "runtimeReviewPrompt 必须物理导出于 lib/index.js");

  const promptText = runtimeReviewPrompt(
    {
      id: "task_af05",
      objective: "验证 KV-Cache 前缀",
      phase: "active",
      planVersion: 1,
      criteria: [{ id: "c1", text: "ok" }],
      stages: [{ id: "s1", title: "stage", criterionIds: ["c1"], writePaths: ["src/a.js"] }],
      nodeRuns: [{ stageId: "s1", status: "reported", attempt: 1 }],
      reports: [],
      findings: [],
      reviews: [],
      reviewJobs: [],
    },
    { id: "rj_1", kind: "stage", stageId: "s1", attempt: 1, planVersion: 1 },
  );
  assert.equal(
    promptText.startsWith("你是本任务的独立审查者"),
    true,
    "runtimeReviewPrompt Token-0 静态前缀必须以「你是本任务的独立审查者」开头以对齐 KV-Cache",
  );

  const actualClient = readFileSync(path.join(ROOT, "lib/client.js"), "utf8").replace(/\r\n/gu, "\n");
  assert.equal(actualClient, assembleClientBundle(), "lib/client.js 必须与 src/client/01..07 组装产物字节一致");
});

test("AF-06 (Lazy-Path End-to-End Smoke): 按需懒加载 /mentor 命令通道与可选 Cordis 桥接均可正常执行", async () => {
  const registeredCommands = new Map();
  let summaryCallback = null;
  const ctx = {
    tools: { register: () => () => {} },
    agents: { create: () => { throw new Error("not used"); } },
    commands: {
      register(spec) {
        registeredCommands.set(spec.name, spec);
        return () => registeredCommands.delete(spec.name);
      },
    },
    compaction: {
      onSummary(fn) {
        summaryCallback = fn;
        return () => { summaryCallback = null; };
      },
    },
    tokenMeter: { getSessionUsage: () => ({ inputTokens: 42, outputTokens: 10, cachedTokens: 30 }) },
  };

  const dispose = await apply(ctx, { stateDir: "" });
  try {
    assert.equal(typeof summaryCallback, "function", "存在可选 Cordis compaction 服务时应按需懒加载并挂接 onSummary");
    assert.equal(typeof dispose.store.readTokenUsage, "function", "存在 tokenMeter 服务时应挂接 readTokenUsage");
    assert.equal(registeredCommands.has("mentor"), true);

    const mentorCmd = registeredCommands.get("mentor");
    const fakeAgent = { session: { id: "sess_af06", header: { cwd: ROOT } } };

    const helpRes = await mentorCmd.handler({ agent: fakeAgent, rawInput: "help" });
    assert.equal(helpRes.kind, "success");
    assert.match(helpRes.text, /profile|rollback|passport/);

    const healthRes = await mentorCmd.handler({ agent: fakeAgent, rawInput: "health" });
    assert.equal(typeof healthRes.text, "string");
    assert.ok(healthRes.text.length > 0);
  } finally {
    await dispose();
  }
});
