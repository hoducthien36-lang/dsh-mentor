/**
 * v2.1 M1 · 降噪分级（拆除 *.test.* 误升 strict）+ 3 层单向门分类器（H3.2/H3.3）
 *          + guard.js 独立兄弟阶段不误堵 + 1-Turn 内联审阅五门槛（H4.2）+ 批量快照提速
 */

import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  RIGOR_TIERS,
  RISK_TIERS,
  isSensitiveRigorPath,
  isTestOnlyRigorPath,
  evaluatePlanRigor,
  escalateRigorOnReport,
  scanDiffDangerSignals,
  classifyChangeRisk,
} from "../src/runtime/rigor.js";
import { computeNextStep } from "../src/state/guard.js";
import {
  buildInlineReviewPayload,
  preseedInlineReadCoverage,
  applyBoundReview,
  INLINE_REVIEW_MAX_BYTES,
} from "../src/runtime/checkpoints.js";
import { runtimeReviewPrompt, TOOL_NAMES } from "../lib/index.js";
import { createMemoryStore } from "../src/tools/handlers.js";
import { captureWorkspaceSnapshot } from "../src/runtime/workspace-diff.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("V21-M1-01: 拆除 *.test.* 误升 strict，但真实安全路径与防作弊删断言仍硬升 strict", () => {
  assert.equal(isSensitiveRigorPath("test/foo.test.mjs"), false, "正常新增单测文件不再误判为高危敏感路径");
  assert.equal(isSensitiveRigorPath("src/__tests__/bar.spec.ts"), false);
  assert.equal(isTestOnlyRigorPath("test/foo.test.mjs"), true);

  // 真实单向门路径依然硬拦截
  assert.equal(isSensitiveRigorPath("src/auth/jwt.js"), true);
  assert.equal(isSensitiveRigorPath("src/state/guard.js"), true);
  assert.equal(isSensitiveRigorPath("package.json"), true);

  const testStagePlan = evaluatePlanRigor({
    requested: "express",
    userExplicit: true,
    stages: [{ id: "s1", writePaths: ["src/ui/button.js", "test/button.test.mjs"], criterionIds: ["c1"] }],
    criteria: [{ id: "c1", text: "补充按钮单测" }],
    objective: "优化按钮样式并补单测",
  });
  assert.equal(testStagePlan.tier, RIGOR_TIERS.EXPRESS, "正常含单测微修不再误升 strict");

  // 删改/削弱断言仍由 tamperScan 瞬间升档 strict
  const tampered = escalateRigorOnReport({
    current: testStagePlan,
    diffAudit: { totalChangedFiles: 1, totalDiffLines: 10, changedFiles: [{ path: "test/button.test.mjs" }], undeclaredFiles: [], outsideWritePaths: [] },
    tamperScan: { ok: false, blocks: [{ rule: "assertion-removed" }], warnings: [] },
    attempt: 1,
  });
  assert.equal(tampered.tier, RIGOR_TIERS.STRICT);
});

test("V21-M1-02 (H3.2 + H3.3): 3 层单向门分类器拦截反向调用敏感源、危险汇点、切香肠与空洞 Ship", () => {
  // 1) 改普通 helper 但被 auth 导入（2-Hop 反向敏感调用方）→ 必须 Ask
  const indirectAuth = classifyChangeRisk({
    rigor: RIGOR_TIERS.EXPRESS,
    diffAudit: { totalChangedFiles: 1, totalDiffLines: 15, changedFiles: [{ path: "src/utils/format.js" }], undeclaredFiles: [], outsideWritePaths: [] },
    blastRadius: { impactedFiles: ["src/auth/verify.js"], affectedTests: ["test/format.test.mjs"] },
    precheckResult: { ok: true },
    userExplicit: true,
  });
  assert.equal(indirectAuth.riskTier, RISK_TIERS.ASK);
  assert.equal(indirectAuth.isOneWayDoor, true);

  // 2) Diff 新增危险汇点（含引号实参 eval("...") / exec("...") / spawn("...") — P1-1 回归防绕过）→ 必须 Ask
  const sinkScan = scanDiffDangerSignals('+const a = eval("1+1");\n+exec("whoami");\n+spawn("sh", ["-c", "id"]);\n');
  assert.equal(sinkScan.dangerous, true);
  assert.ok(sinkScan.addedSinks.length >= 3, "必须命中全部引号实参 eval/exec/spawn 汇点");
  const sinkRisk = classifyChangeRisk({
    rigor: RIGOR_TIERS.EXPRESS,
    diffAudit: { totalChangedFiles: 1, totalDiffLines: 5, changedFiles: [{ path: "src/helper.js" }] },
    unifiedDiff: "+const out = process.env.SECRET_KEY;\n",
    precheckResult: { ok: true },
    userExplicit: true,
  });
  assert.equal(sinkRisk.riskTier, RISK_TIERS.ASK);

  // 3) 跨阶段切香肠累计超 500 行 → 必须 Ask
  const salami = classifyChangeRisk({
    rigor: RIGOR_TIERS.EXPRESS,
    stageId: "s3",
    diffAudit: { totalChangedFiles: 2, totalDiffLines: 120, changedFiles: [{ path: "src/c.js" }] },
    lastDiffAudits: {
      s1: { totalChangedFiles: 2, totalDiffLines: 200 },
      s2: { totalChangedFiles: 2, totalDiffLines: 200 },
    },
    precheckResult: { ok: true },
    userExplicit: true,
  });
  assert.equal(salami.riskTier, RISK_TIERS.ASK);
  assert.equal(salami.cumulativeLines, 520);

  // 4) H3.3 + P1-2 非空洞 Ship：静态 affectedTests 或 repoPolicy.checks 未实际运行通过 → 禁止 Ship，退回 Show
  const vacuous = classifyChangeRisk({
    rigor: RIGOR_TIERS.EXPRESS,
    diffAudit: { totalChangedFiles: 1, totalDiffLines: 10, changedFiles: [{ path: "src/label.js" }] },
    blastRadius: { affectedTests: ["test/label.test.mjs"] },
    repoPolicy: { checks: [{ cmd: "npm test" }] },
    precheckResult: null,
    userExplicit: true,
  });
  assert.equal(vacuous.riskTier, RISK_TIERS.SHOW, "未实际运行通过的静态测试列表绝不允许空洞 Ship");

  // 5) 有宿主验证的确定性检查 + 显式授权 + 双向门低风险 → 允许 Ship
  const validShip = classifyChangeRisk({
    rigor: RIGOR_TIERS.EXPRESS,
    diffAudit: { totalChangedFiles: 1, totalDiffLines: 18, changedFiles: [{ path: "src/label.js" }] },
    precheckResult: { ok: true },
    userExplicit: true,
  });
  assert.equal(validShip.riskTier, RISK_TIERS.SHIP);
});

test("V21-M1-03: guard.js 修复 REVIEWING 阶段误堵独立兄弟节点", () => {
  const task = {
    id: "t-sibling",
    enabled: true,
    phase: "reviewing",
    planVersion: 1,
    stages: [
      { id: "s1", dependsOn: [], criterionIds: ["c1"] },
      { id: "s2", dependsOn: [], criterionIds: ["c2"] },
    ],
    nodeRuns: [
      { stageId: "s1", attempt: 1, status: "reported", reports: [{ id: "r1", planVersion: 1 }] },
      { stageId: "s2", attempt: 1, status: "pending", reports: [] },
    ],
    reviewJobs: [{ id: "j1", kind: "stage", stageId: "s1", attempt: 1, planVersion: 1, status: "running" }],
    reviews: [],
  };
  const next = computeNextStep(task);
  assert.equal(next.code, "EXECUTE", "s1 在审时必须放行独立兄弟 s2，不再误报 REVIEW_IN_PROGRESS");
  assert.ok(next.allowedActions.includes("mentor_stage_report"));
});

test("V21-M1-04 (H4.2): 1-Turn 内联审阅严格执行 5 条硬门槛与 KV-Cache 静态前缀纯净度", () => {
  const makeTask = (rigorTier = "standard", evidenceLen = 120, extraDiffEntry = {}) => ({
    id: "t-inline",
    enabled: true,
    phase: "reviewing",
    planVersion: 1,
    mainSessionId: "main-1",
    objective: "小修 UI 标题",
    rigor: { tier: rigorTier },
    criteria: [{ id: "c1", text: "标题更新" }],
    stages: [{ id: "s1", title: "改标题", dependsOn: [], criterionIds: ["c1"], writePaths: ["src/title.js"] }],
    nodeRuns: [{
      stageId: "s1",
      attempt: 1,
      status: "reported",
      reports: [{ id: "rep1", stageId: "s1", attempt: 1, planVersion: 1, evidence: "x".repeat(evidenceLen), summary: "ok", bindings: [] }],
    }],
    reviews: [],
    findings: [],
    lastDiffAudits: { s1: { totalChangedFiles: 1, totalDiffLines: 10, ...extraDiffEntry } },
    reviewJobs: [{ id: "job1", kind: "stage", stageId: "s1", attempt: 1, planVersion: 1, sessionId: "rev-1", status: "running" }],
  });

  // 门槛 1 + P1-3：strict / Ask 风险轨 / 返工 attempt>=2 / completion 整体验收 一律禁止内联
  const strictRes = buildInlineReviewPayload(makeTask("strict"), makeTask("strict").reviewJobs[0]);
  assert.equal(strictRes.eligible, false);
  assert.equal(strictRes.reason, "strict-rigor-requires-interactive-review");
  const askRes = buildInlineReviewPayload(makeTask("standard"), { ...makeTask("standard").reviewJobs[0], riskTier: "ask" });
  assert.equal(askRes.eligible, false);
  const reworkRes = buildInlineReviewPayload(makeTask("standard"), { ...makeTask("standard").reviewJobs[0], attempt: 2 });
  assert.equal(reworkRes.eligible, false);
  const compRes = buildInlineReviewPayload(makeTask("standard"), { ...makeTask("standard").reviewJobs[0], kind: "completion" });
  assert.equal(compRes.eligible, false);

  // 门槛 2：超 12,288 字节禁止内联
  const bigTask = makeTask("standard", INLINE_REVIEW_MAX_BYTES + 200);
  const bigRes = buildInlineReviewPayload(bigTask, bigTask.reviewJobs[0]);
  assert.equal(bigRes.eligible, false);
  assert.equal(bigRes.reason, "payload-exceeds-12kb");

  // 门槛 3：改动带外部调用方的导出签名禁止内联
  const sigTask = makeTask("standard", 100, {
    behavioralContracts: [{ file: "src/title.js", signature: "export function formatTitle(x)" }],
    blastRadius: { impactedFiles: ["src/app.js"] },
  });
  const sigRes = buildInlineReviewPayload(sigTask, sigTask.reviewJobs[0]);
  assert.equal(sigRes.eligible, false);
  assert.equal(sigRes.reason, "exported-signature-has-callers");

  // 门槛 4 & 5：合规载荷 → 内联块严格位于 [MENTOR-CFI-NONCE:...] 之后，且可 1-Turn 直提裁决，但证据漂移必拒
  const okTask = makeTask("standard", 100);
  const okJob = okTask.reviewJobs[0];
  const okRes = buildInlineReviewPayload(okTask, okJob, { unifiedDiff: "--- a/src/title.js\n+++ b/src/title.js\n+export const T=1;\n" });
  assert.equal(okRes.eligible, true);

  const promptNoInline = runtimeReviewPrompt(okTask, okJob, null, null);
  const promptInline = runtimeReviewPrompt(okTask, okJob, null, okRes);
  const nonceIdx = promptInline.indexOf("[MENTOR-CFI-NONCE:");
  const inlineIdx = promptInline.indexOf("<untrusted-evidence");
  assert.ok(nonceIdx > 0 && inlineIdx > nonceIdx, "内联证据必须严格置于 [MENTOR-CFI-NONCE:...] 之后");
  assert.equal(promptNoInline.slice(0, nonceIdx), promptInline.slice(0, nonceIdx), "Token-0 至 CFI-NONCE 静态前缀 100% 字节一致（KV-Cache 零破坏）");

  // 预置后若期间新增了新报告导致 scopeDigest 漂移，assertReviewRead 必须拒审（H4.2 条件 5）
  const store = createMemoryStore();
  store.set(okTask);
  assert.equal(preseedInlineReadCoverage(store, "job1", okRes), true);
  const mutated = store.get();
  mutated.nodeRuns[0].reports.push({ id: "rep2", stageId: "s1", attempt: 1, planVersion: 1, evidence: "late edit" });
  store.set(mutated);
  assert.throws(
    () => applyBoundReview(store, {
      reviewJobId: "job1",
      kind: "stage",
      stageId: "s1",
      attempt: 1,
      planVersion: 1,
      verdict: "pass",
      checks: [{ source: "inline", criterion: "标题更新", criterionIds: ["c1"], observation: "ok", status: "passed" }],
    }, "rev-1"),
    (err) => err.code === "E_REVIEW_UNREAD",
  );
});

test("V21-M1-05: TOOL_NAMES 严格锁定 27 个且批量 captureWorkspaceSnapshot 正常工作", async () => {
  assert.equal(TOOL_NAMES.length, 27, "零新增 MCP 工具红线");
  const t0 = performance.now();
  const snap = await captureWorkspaceSnapshot({ workspaceRoot: REPO_ROOT });
  const elapsed = performance.now() - t0;
  assert.equal(snap.ok, true);
  assert.equal(snap.mode, "git");
  assert.ok(typeof snap.treeSha === "string" && snap.treeSha.length === 40);
  // 批处理优化后应远快于旧版 1,155ms（留宽余阈值防 CI 机器抖动）
  assert.ok(elapsed < 5000, `captureWorkspaceSnapshot 耗时合理: ${elapsed.toFixed(1)}ms`);
});
