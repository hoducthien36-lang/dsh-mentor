/**
 * v2.0 M1 专项回归测试：Hashline Base36 锚点、4 级渐进定位、0 依赖反向导入影响面/TIA、
 * GitClear AI Slop 重复检测、Opera 零增量拦截、FIFO 工具裁剪、Judge 去偏、SpecRover/蜕变提示与 Who&When 归因。
 */
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";

import { hashLineBase36, makeLineAnchor, formatHashline, verifyHashlineAnchor, seekSequenceProgressive } from "../src/runtime/hashline.js";
import { checkEvidenceSync } from "../src/review/evidence-check.js";
import { readReportExcerpt } from "../src/review/evidence-reader.js";
import { createFinding } from "../src/review/review.js";
import { computeBlastRadius } from "../src/runtime/blast-radius.js";
import { detectDiffCopyPasteSlop } from "../src/runtime/slop-detector.js";
import {
  checkZeroDeltaSubmission,
  computeDiffFingerprint,
  maskToolOutputsFifo,
  updateFileCompressionState,
  capNarrativeForReviewer,
  checkReviewerCooldown,
  inferBehavioralContractsAndMetamorphicHints,
  extractHighRiskAssumptions,
  attributeStageFailure,
} from "../src/runtime/verification-intel.js";

test("M1-01: Hashline 2-char base36 锚点校验（精确匹配 + 窗口漂移 + 邻近行诊断）与 evidence-check 集成", () => {
  const lines = [
    "export function add(a, b) {",
    "  const sum = a + b;",
    "  return sum;",
    "}",
  ];
  const anchor2 = makeLineAnchor(2, lines[1]);
  assert.match(anchor2, /^2:[0-9a-z]{3}$/);
  assert.ok(formatHashline(2, lines[1]).startsWith(`${anchor2}| `));

  const exact = verifyHashlineAnchor(lines, anchor2);
  assert.equal(exact.ok, true);
  assert.equal(exact.tier, "exact");
  assert.equal(exact.matchedLine, 2);

  // 插入 2 行后原行漂移到第 4 行，仍可在 ±5 窗口内精准追踪
  const drifted = ["// header 1", "// header 2", ...lines];
  const moved = verifyHashlineAnchor(drifted, anchor2);
  assert.equal(moved.ok, true);
  assert.equal(moved.tier, "window-drift");
  assert.equal(moved.matchedLine, 4);
  assert.equal(moved.driftedBy, 2);

  // checkEvidenceSync 直接接受 { file, anchor } 无需手抄 snippet
  const check = checkEvidenceSync(
    [{ file: "math.js", anchor: anchor2 }],
    () => lines.join("\n"),
  );
  assert.equal(check.ok, true);
  assert.equal(check.evidence[0].matchedAt, 2);
  assert.equal(check.evidence[0].anchor, anchor2);

  // Codex 4 级渐进定位
  const seek = seekSequenceProgressive(lines, "const sum = a + b;");
  assert.equal(seek.ok, true);
  assert.equal(seek.line, 2);
});

test("M1-02: readReportExcerpt 输出每行 base36 hash 与 anchor，createFinding 保留 anchor 与 semiFormalTrace", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mentor-m1-er-"));
  try {
    const content = "const alpha = 1;\nconst beta = 2;\n";
    await writeFile(path.join(dir, "demo.js"), content, "utf8");
    const { createHash } = await import("node:crypto");
    const sha = createHash("sha256").update(content, "utf8").digest("hex");
    const task = {
      id: "t1",
      phase: "reviewing",
      planVersion: 1,
      workspaceRoot: dir,
      reviewJobs: [{ id: "j1", kind: "stage", stageId: "s1", attempt: 1, planVersion: 1, status: "running" }],
      nodeRuns: [{
        stageId: "s1",
        attempt: 1,
        reports: [{ id: "rep1", attempt: 1, planVersion: 1, evidenceFiles: [{ file: "demo.js", textSha256: sha }] }],
      }],
    };
    const res = readReportExcerpt(task, "t1", { id: "j1", kind: "stage", stageId: "s1", attempt: 1, planVersion: 1 }, { reportId: "rep1", file: "demo.js" });
    assert.equal(res.excerpt.length, 3);
    assert.equal(res.excerpt[0].hash, hashLineBase36("const alpha = 1;"));
    assert.equal(res.excerpt[0].anchor, makeLineAnchor(1, "const alpha = 1;"));

    const f = createFinding({
      reviewId: "r1",
      stageId: "s1",
      severity: "blocking",
      text: "alpha 溢出风险",
      anchor: res.excerpt[0].anchor,
      semiFormalTrace: { entry: "demo.js#1", path: "init", stateChange: "alpha=1", assertion: "alpha > 0" },
      refutationCheck: "已核实无上游边界保护",
    });
    assert.equal(f.anchor, res.excerpt[0].anchor);
    assert.equal(f.semiFormalTrace.entry, "demo.js#1");
    assert.equal(f.refutationCheck, "已核实无上游边界保护");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("M1-03: 0 依赖 1-Hop 反向导入影响面 (Blast Radius) + TIA 测试推荐 + 循环依赖检测", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mentor-m1-br-"));
  try {
    await mkdir(path.join(dir, "src"), { recursive: true });
    await mkdir(path.join(dir, "test"), { recursive: true });
    await writeFile(path.join(dir, "src/core.js"), `import { helper } from "./cycle.js";\nexport const core = () => helper();\n`, "utf8");
    await writeFile(path.join(dir, "src/cycle.js"), `import { core } from "./core.js";\nexport const helper = () => core;\n`, "utf8");
    await writeFile(path.join(dir, "src/service.js"), `import { core } from "./core.js";\nexport const run = () => core();\n`, "utf8");
    await writeFile(path.join(dir, "test/service.test.mjs"), `import { run } from "../src/service.js";\nconsole.log(run);\n`, "utf8");

    const br = computeBlastRadius({ workspaceRoot: dir, changedFiles: [{ path: "src/core.js" }] });
    assert.equal(br.ok, true);
    assert.ok(br.impactedFiles.includes("src/service.js"));
    assert.ok(br.affectedTests.includes("test/service.test.mjs"), "2-hop TIA 必须自动推荐关联测试");
    assert.ok(br.circularImports.length >= 1, "必须检测到 core.js <-> cycle.js 循环依赖");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("M1-04: GitClear AI Slop 粘贴重复块检测器识别跨文件与 Diff 内部复制粘贴", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mentor-m1-slop-"));
  try {
    const repeatedBlock = [
      "export function computeInvoiceTotal(items, discountRate) {",
      "  let subtotal = 0;",
      "  for (const item of items) {",
      "    subtotal += Number(item.price) * Number(item.quantity);",
      "  }",
      "  const finalAmount = subtotal * (1 - discountRate);",
      "  return Math.round(finalAmount * 100) / 100;",
      "}",
    ];
    await mkdir(path.join(dir, "src"), { recursive: true });
    await writeFile(path.join(dir, "src/billing.js"), repeatedBlock.join("\n") + "\n", "utf8");
    const unifiedDiff = [
      "diff --git a/src/checkout.js b/src/checkout.js",
      "--- /dev/null",
      "+++ b/src/checkout.js",
      "@@ -0,0 +1,8 @@",
      ...repeatedBlock.map((l) => "+" + l),
    ].join("\n");

    const scan = detectDiffCopyPasteSlop({ workspaceRoot: dir, unifiedDiff });
    assert.equal(scan.ok, false);
    assert.ok(scan.duplicateBlocks.length >= 1);
    assert.equal(scan.duplicateBlocks[0].matchedFile, "src/billing.js");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("M1-05: Opera 零增量拦截 + FIFO 工具遮蔽 + Verbosity 裁剪 + SpecRover/蜕变提示 + Who&When 归因", () => {
  const diffA = "diff --git a/a.js b/a.js\n@@ -1 +1 @@\n+const x = 1;\n";
  const fpA = computeDiffFingerprint(diffA, [{ path: "a.js", status: "M", addedLines: 1, removedLines: 0 }]);
  const zdBlocked = checkZeroDeltaSubmission({
    previousDiffAudit: { diffFingerprint: fpA },
    currentUnifiedDiff: diffA,
    currentChangedFiles: [{ path: "a.js", status: "M", addedLines: 1, removedLines: 0 }],
    attempt: 2,
  });
  assert.equal(zdBlocked.blocked, true);

  // FIFO 裁剪保护协议核心工具与最新窗口
  const entries = [
    { toolName: "bash", output: "x".repeat(20_000) },
    { toolName: "mentor_task_status", output: "y".repeat(20_000) },
    { toolName: "grep", output: "z".repeat(20_000) },
    { toolName: "read", output: "w".repeat(10_000) },
  ];
  const fifo = maskToolOutputsFifo(entries, { recentBudgetChars: 15_000, triggerThresholdChars: 30_000 });
  assert.equal(fifo.masked, true);
  assert.equal(fifo.entries[0].masked, true);
  assert.equal(fifo.entries[1].masked, undefined, "mentor_task_status 必须永久免遮蔽");
  assert.equal(fifo.entries[3].masked, undefined, "最新轮必须保护");

  const comp = updateFileCompressionState({}, { file: "a.js", tier: "SUMMARY", content: "hello" });
  assert.equal(comp["a.js"].tier, "SUMMARY");
  assert.ok(comp["a.js"].sha256);

  const capped = capNarrativeForReviewer("A".repeat(4000), { maxChars: 1000 });
  assert.equal(capped.capped, true);
  assert.ok(capped.text.length < 1500);

  const cd = checkReviewerCooldown({
    reviews: [
      { scope: { stageId: "s1" }, verdict: "revise" },
      { scope: { stageId: "s1" }, verdict: "revise" },
      { scope: { stageId: "s1" }, verdict: "revise" },
    ],
  }, { stageId: "s1", immuneTurns: 3 });
  assert.equal(cd.cooldownExceeded, true);

  const intel = inferBehavioralContractsAndMetamorphicHints({
    changedFiles: [{ path: "src/codec.js" }],
    readFileContent: () => `export function encodePayload(obj) { return JSON.stringify(obj); }\n`,
  });
  assert.equal(intel.contracts[0].symbol, "encodePayload");
  assert.ok(intel.metamorphicHints[0].invariant.includes("decode(encode(x))"));

  const assumptions = extractHighRiskAssumptions({ objective: "重构鉴权 token 与并发锁迁移" });
  assert.ok(assumptions.length >= 2);

  // Who&When 归因：s2 失败日志提到 s1 改过的 auth.js → 归因到上游 s1
  const attr = attributeStageFailure({
    stages: [
      { id: "s1", dependsOn: [] },
      { id: "s2", dependsOn: ["s1"] },
    ],
    nodeRuns: [
      { stageId: "s1", status: "accepted", attempt: 2 },
      { stageId: "s2", status: "rework", attempt: 1 },
    ],
    lastDiffAudits: {
      s1: { changedFiles: [{ path: "src/auth.js" }], undeclaredFiles: ["src/extra.js"] },
      s2: { changedFiles: [{ path: "src/ui.js" }] },
    },
    lastPrechecks: {
      s2: { ok: false, failed: 1, total: 1, results: [{ ok: false, command: "npm test", stderrTail: "TypeError in src/auth.js:42", stdoutTail: "" }] },
    },
  }, "s2");
  assert.equal(attr.ok, true);
  assert.equal(attr.rootCauseStageId, "s1");
  assert.equal(attr.suspects[0].isUpstream, true);
});
