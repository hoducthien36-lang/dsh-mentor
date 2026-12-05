/**
 * v2.0 M3 专项回归测试：in-toto v1 DSSE Ed25519 验签收据、SARIF 2.1.0 双向导出/导入、
 * OTel GenAI Semantic Conventions、DSH 原生 Cordis 可选桥接、ContextEcho 子代理保活、
 * DSML 流式自净、Mermaid/OpenSpec/AGENTS.md 编译导入、ACE 确定性优先 Playbook 与共形校准。
 */
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, writeFile, rm } from "node:fs/promises";

import { signVerificationReceiptDsse, verifyDsseReceiptEnvelope, IN_TOTO_STATEMENT_TYPE } from "../src/review/provenance-dsse.js";
import { exportTaskToSarif, importSarifFindings, SARIF_VERSION } from "../src/review/sarif.js";
import {
  exportTaskToOtelSpans,
  buildCompactionContextEcho,
  sanitizeDsmlArtifacts,
  attachOptionalCordisServices,
  calibrateFromAtifTraces,
} from "../src/runtime/otel-export.js";
import {
  importMermaidDagToStages,
  importOpenSpecDelta,
  discoverAgentsMdRules,
  updateAcePlaybook,
} from "../src/runtime/fitness-import.js";

test("M3-01: in-toto v1 DSSE Ed25519 验证收据签发、离线验签与篡改拒绝", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mentor-m3-dsse-"));
  try {
    const task = {
      id: "task_dsse_1",
      objective: "signed receipt",
      phase: "completed",
      planVersion: 1,
      criteria: [{ id: "c1", text: "done" }],
      stages: [{ id: "s1", title: "S1", criterionIds: ["c1"], dependsOn: [] }],
      nodeRuns: [{ stageId: "s1", status: "accepted", attempt: 1 }],
      reviews: [{ id: "r1", scope: { kind: "stage", stageId: "s1" }, verdict: "pass" }],
    };
    const signed = await signVerificationReceiptDsse({ task, stateDir: dir, pluginVersion: "2.0.0" });
    assert.equal(signed.ok, true);
    assert.equal(signed.statement._type, IN_TOTO_STATEMENT_TYPE);

    const verified = verifyDsseReceiptEnvelope({ envelope: signed.envelope, publicKeyPem: signed.publicKeyPem });
    assert.equal(verified.ok, true);
    assert.equal(verified.valid, true);
    assert.equal(verified.statement.predicate.taskId, "task_dsse_1");

    // 篡改 payload 必须验签失败
    const tampered = {
      ...signed.envelope,
      payload: Buffer.from(JSON.stringify({ ...signed.statement, predicate: { ...signed.statement.predicate, acceptedStages: 99 } })).toString("base64"),
    };
    const bad = verifyDsseReceiptEnvelope({ envelope: tampered, publicKeyPem: signed.publicKeyPem });
    assert.equal(bad.valid, false);
    assert.equal(bad.reason, "invalid-signature");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("M3-02: SARIF 2.1.0 导出与外部 CodeQL/Semgrep 报告导入", () => {
  const task = {
    id: "task_sarif",
    findings: [{ id: "f1", stageId: "s1", severity: "blocking", status: "open", file: "src/app.js", anchor: "42:k9x", text: "SQL injection risk" }],
    securityBlocks: [{ kind: "tfa-block", code: "TFA_SECRET_EGRESS", tool: "bash", target: ".env", reason: "blocked exfil" }],
    lastDiffAudits: {
      s1: {
        tamperScan: {
          blocks: [],
          warnings: [{ rule: "AI_SLOP_COPY_PASTE", severity: "warning", file: "src/dup.js", startLine: 10, summary: "copy paste clone" }],
        },
      },
    },
  };
  const sarif = exportTaskToSarif(task, { pluginVersion: "2.0.0" });
  assert.equal(sarif.version, SARIF_VERSION);
  assert.equal(sarif.runs[0].results.length, 3);
  assert.equal(sarif.runs[0].results[0].locations[0].physicalLocation.region.startLine, 42);

  // 反向导入 SARIF 报告
  const imp = importSarifFindings(sarif, { stageId: "s1" });
  assert.equal(imp.ok, true);
  assert.equal(imp.total, 3);
  assert.equal(imp.blockingCount, 2);
  assert.equal(imp.advisoryCount, 1);
});

test("M3-03: OTel GenAI Span 导出 + ContextEcho 子代理保活 + DSML 清洗 + Cordis 可选桥接 + 共形校准", () => {
  const task = {
    id: "task_otel",
    objective: "otel & echo",
    phase: "active",
    planVersion: 2,
    createdAt: 1700000000000,
    updatedAt: 1700000005000,
    rigor: { tier: "strict" },
    findings: [{ id: "f1", stageId: "s1", severity: "blocking", status: "open", text: "fix race" }],
    reviewJobs: [{ id: "rj1", status: "running", sessionId: "mentor-review-abc", stageId: "s1" }],
    nodeRuns: [{ stageId: "s1", status: "running", attempt: 1, workerSessionId: "mentor-worker-xyz" }],
    lastDiffAudits: { s1: { totalChangedFiles: 2, blastRadius: { totalImpactedFiles: 5 } } },
  };
  const otel = exportTaskToOtelSpans(task, { tokenMetrics: { inputTokens: 1000, outputTokens: 200, cachedTokens: 850 } });
  const spans = otel.resourceSpans[0].scopeSpans[0].spans;
  assert.equal(spans.length, 2);
  assert.ok(spans[0].attributes.some((a) => a.key === "gen_ai.usage.cache_read_input_tokens" && a.value.intValue === "850"));

  const echo = buildCompactionContextEcho(task);
  assert.equal(echo.activeSubagents.length, 2);
  assert.ok(echo.summaryLine.includes("mentor-review-abc"));
  assert.ok(echo.summaryLine.includes("mentor-worker-xyz"));

  const dsml = sanitizeDsmlArtifacts("hello <｜DSML｜function_calls>world</｜DSML｜invoke>");
  assert.equal(dsml.removed, 2);
  assert.equal(dsml.text, "hello world");

  // Cordis 可选桥接：无服务不报错；有服务自动挂接
  assert.deepEqual(attachOptionalCordisServices({}, {}, []).attached, []);
  let summaryHook = null;
  const mockReg = { findSession: () => ({ get: () => task }) };
  const attached = attachOptionalCordisServices({
    compaction: { onSummary: (fn) => { summaryHook = fn; return () => {}; } },
    tokenMeter: { getSessionUsage: () => ({ inputTokens: 100 }) },
    sandboxPolicy: { registerWritableRoot: (d) => d },
  }, mockReg, []);
  assert.deepEqual(attached.attached.sort(), ["compaction", "sandboxPolicy", "tokenMeter"]);
  assert.ok(summaryHook({ sessionId: "s1" }).includes("Mentor ContextEcho"));

  // Conformal Prediction 离线共形自校准
  const cal = calibrateFromAtifTraces([
    { final_metrics: { phase: "completed", total_stages: 3, accepted_stages: 3, total_reworks: 1, stuck_events: 0 } },
    { final_metrics: { phase: "paused", total_stages: 2, accepted_stages: 1, total_reworks: 3, stuck_events: 1 } },
  ], { alpha: 0.1 });
  assert.equal(cal.sampleCount, 2);
  assert.equal(cal.conformalErrorUpperBound, +(2 / 3).toFixed(4));
  assert.ok(cal.recommendations.length >= 1);
});

test("M3-04: Mermaid KLIP-10 DAG / OpenSpec Delta / AGENTS.md 发现 + ACE 确定性优先 Playbook", async () => {
  const mm = importMermaidDagToStages(`
    flowchart LR
      s1["解析配置"] --> s2["实现核心"]
      s1 --> s3["编写测试"]
      s2 --> s4["集成验收"]
      s3 --> s4
  `);
  assert.equal(mm.ok, true);
  assert.equal(mm.stages.length, 4);
  assert.deepEqual(mm.stages.find((s) => s.id === "s4").dependsOn.sort(), ["s2", "s3"]);

  const ospec = importOpenSpecDelta(`
    ## ADDED Requirements
    - Support Ed25519 DSSE signing
    - Export SARIF 2.1.0 diagnostics
    ## Tasks
    - [ ] Implement signing helper
    - [ ] Wire export command
  `);
  assert.equal(ospec.ok, true);
  assert.equal(ospec.criteria.length, 2);
  assert.equal(ospec.stages.length, 2);

  const dir = await mkdtemp(path.join(os.tmpdir(), "mentor-m3-agents-"));
  try {
    await writeFile(path.join(dir, "AGENTS.md"), "# Rules\n- Run `npm test` before PR.\n- Never commit secrets to git.\n", "utf8");
    const disc = await discoverAgentsMdRules(dir);
    assert.equal(disc.found, true);
    assert.equal(disc.file, "AGENTS.md");
    assert.ok(disc.commands.includes("npm test"));
    assert.ok(disc.rules.some((r) => r.includes("Never commit secrets")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // ACE Playbook 铁律：candidate 不能覆盖 deterministic
  let pb = updateAcePlaybook([], { key: "test_cmd", text: "npm test", provenance: "deterministic" });
  pb = updateAcePlaybook(pb, { key: "test_cmd", text: "echo hallucinated", provenance: "candidate" });
  assert.equal(pb[0].text, "npm test");
  assert.equal(pb[0].provenance, "deterministic");
});
