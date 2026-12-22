// 复查（2026-12-15）修复点 P1-1..P1-3、P2-4..P2-7 的行为级回归断言。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";

import { exportTaskPassport, importTaskPassport, verifyTaskPassport } from "../src/runtime/task-passport.js";
import { restorePhase } from "../src/runtime/phase-writer.js";
import { captureWorkspaceSnapshot } from "../src/runtime/workspace-diff.js";
import { createAdminActions } from "../src/adapter/admin-actions.js";
import { runStagePreGate, buildStageAuditEntry } from "../src/adapter/stage-pipeline.js";
import { computeDiffFingerprint } from "../src/runtime/verification-intel.js";
import { taskRestore } from "../src/tools/handlers.js";

const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mentor-rr-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const ws = path.join(root, "ws");
  const stateDir = path.join(root, "state");
  await fs.mkdir(ws);
  await fs.mkdir(stateDir);
  const opts = { workspaceRoot: ws, stateDir, taskId: "rr" };
  const task = {
    id: "rr", workspaceRoot: ws, objective: "verify", phase: "active", revision: 1,
    enabled: true, planVersion: 1, approvedPlanVersion: 1, stages: [], criteria: [], nodeRuns: [],
  };
  let current = task;
  const store = {
    get: () => current,
    set: (v) => { current = v; },
    restoreMemory: (v) => { current = v; },
    settings: { stateDir },
  };
  const snap = () => captureWorkspaceSnapshot({ ...opts, saveBlobs: true });
  const write = (name, value) => fs.writeFile(path.join(ws, name), value);
  const pack = async () => {
    const out = await exportTaskPassport({ task, stateDir });
    assert.ok(out.ok, out.message);
    return out.passport;
  };
  const load = (passport, extra = {}) =>
    importTaskPassport({ ...opts, passport, targetStore: store, targetSessionId: "dest", ...extra });
  return { ws, stateDir, task, store, snap, write, pack, load };
}

/** 带 attempt 参数的 gate；默认 attempt=1（不触发零增量门槛）。 */
function makeGate(f) {
  return async (stageId, attempt = 1, task = f.task) => (await runStagePreGate({
    store: f.store,
    task,
    args: { stageId, attempt },
    human: false,
    cfg: { stateDir: f.stateDir },
  })).hostDiffResult;
}

/** 归档任务 + 已验收完成态的固定骨架（合规计划：criterion 被 stage 引用、stage 已 accepted）。 */
function completedArchivedTask(f) {
  f.task.phase = "archived";
  f.task.preArchivePhase = "completed";
  f.task.stages = [{ id: "a", criterionIds: ["c1"], writePaths: ["done.txt"] }];
  f.task.criteria = [{ id: "c1", text: "done" }];
  return f;
}

test("RR-01 (P1-1) archived-completed passport: unverified rejected, evidence keeps completed, forced drift restores active", async (t) => {
  // (a) 归档后 completed 无独立证据 + 未 force → completed-unverified 拒绝，store 不被替换
  const a = completedArchivedTask(await setup(t));
  await a.write("done.txt", "finished");
  a.task.nodeRuns = [{ stageId: "a", status: "accepted", attempt: 1, reports: [] }];
  const pa = await a.pack();
  assert.equal(pa.task.phase, "archived");
  assert.equal(pa.task.preArchivePhase, "completed");
  a.store.set(null);
  const denied = await a.load(pa);
  assert.equal(denied.ok, false, denied.message);
  assert.equal(denied.reason, "completed-unverified");
  assert.equal(denied.verify?.evidenceBacked, false);
  assert.equal(a.store.get(), null, "拒绝时不得写入目标 store");

  // (b) 有独立证据 → completed 保留；restore 后仍是 completed
  const b = completedArchivedTask(await setup(t));
  await b.write("done.txt", "finished");
  b.task.nodeRuns = [{
    stageId: "a", status: "accepted", attempt: 1,
    reports: [{ planVersion: 1, attempt: 1, evidenceFiles: [{ file: "done.txt", textSha256: sha256("finished") }] }],
  }];
  const pb = await b.pack();
  assert.equal(pb.evidenceBinding?.["done.txt"], "accepted");
  b.store.set(null);
  const kept = await b.load(pb);
  assert.equal(kept.ok, true, kept.message);
  assert.equal(kept.recoveryPhase, "completed");
  assert.equal(kept.recoveryAdjusted, false);
  assert.equal(b.store.get().phase, "archived");
  assert.equal(b.store.get().preArchivePhase, "completed");
  const restoredB = taskRestore(b.store, {});
  assert.equal(restoredB.ok, true, restoredB.message);
  assert.equal(b.store.get().phase, "completed");

  // (c) force 导入漂移证据 → preArchivePhase 降为 active，恢复后是 active 而不是 completed
  const c = completedArchivedTask(await setup(t));
  await c.write("done.txt", "finished");
  c.task.nodeRuns = [{
    stageId: "a", status: "accepted", attempt: 1,
    reports: [{ planVersion: 1, attempt: 1, evidenceFiles: [{ file: "done.txt", textSha256: sha256("finished") }] }],
  }];
  const pc = await c.pack();
  await c.write("done.txt", "drifted-after-acceptance");
  c.store.set(null);
  const forced = await c.load(pc, { force: true });
  assert.equal(forced.ok, true, forced.message);
  assert.equal(forced.recoveryPhase, "active");
  assert.equal(forced.recoveryAdjusted, true);
  const curC = c.store.get();
  assert.equal(curC.phase, "archived");
  assert.equal(curC.preArchivePhase, "active", "失效的 completed 恢复目标必须降级为 active");
  assert.equal(curC.completedAt, null);
  assert.throws(
    () => restorePhase(c.store, "completed"),
    (err) => err?.code === "E_ILLEGAL_TRANSITION",
    "restorePhase 必须拒绝恢复到 completed",
  );
  const restoredC = taskRestore(c.store, {});
  assert.equal(restoredC.ok, true, restoredC.message);
  assert.equal(c.store.get().phase, "active");
  assert.notEqual(c.store.get().phase, "completed");
});

test("RR-02 (P1-2) historical attribution does not exclude sibling protection when current content differs from receipt", async (t) => {
  const f = await setup(t);
  await f.write("a.js", "export const a = 0;\n");
  const snapBeforeA = await f.snap();
  await f.write("a.js", "export const a = 1;\n");
  await f.write("b.js", "export const b = 99;\n");
  const snapAfter = await f.snap();

  f.task.stages = [
    { id: "a", criterionIds: ["c1"], writePaths: ["a.js"] },
    { id: "b", criterionIds: ["c2"], writePaths: [] },
    { id: "c", criterionIds: ["c3"], writePaths: ["c.txt"] },
  ];
  f.task.criteria = [{ id: "c1", text: "a" }, { id: "c2", text: "b" }, { id: "c3", text: "c" }];
  f.task.nodeRuns = [
    { stageId: "a", attempt: 1, status: "accepted" },
    { stageId: "b", attempt: 1, status: "accepted" },
    {
      stageId: "c", attempt: 1, status: "accepted",
      // 旧回执指纹与 b.js 当前内容不符 → 归属已失效
      reports: [{ planVersion: 1, attempt: 1, evidenceFiles: [{ file: "b.js", textSha256: sha256("stale-b-content") }] }],
    },
  ];
  f.task.stageCheckpoints = { a: snapBeforeA };
  f.task.lastDiffAudits = {
    a: { changedFiles: [{ path: "a.js", status: "modified" }], currentSnapshot: snapAfter },
    b: {
      changedFiles: [{ path: "b.js", status: "added" }],
      // 历史归属仍存在（提示级），但当前内容与有效回执不一致
      attributedElsewhere: [{ path: "b.js", stageId: "c" }],
      attributedElsewhereCount: 1,
      currentSnapshot: snapAfter,
    },
    c: { changedFiles: [], currentSnapshot: snapAfter },
  };
  assert.equal(f.task.lastDiffAudits.b.attributedElsewhere[0].path, "b.js");

  const admin = createAdminActions({ VERSION: "2.5.1", startTeam: () => [], deliverTeamNote: () => {}, continueMain: async () => ({}) });
  const runRollback = (args) => admin.tryHandlePreAuthAction("mentor_stage_rollback", args, {
    store: f.store, task: f.store.get(), human: true, cfg: { stateDir: f.stateDir },
  });
  const preview = await runRollback({ stageId: "a", dryRun: true });
  assert.equal(preview.ok, true, preview.message);
  assert.deepEqual(preview.value.siblingConflicts, ["b.js"],
    "历史归属失效时 b.js 仍必须报兄弟冲突");
});

test("RR-03 (P1-3) cancel callback throwing aborts import with runtime-cancel-failed and never calls set", async (t) => {
  const f = await setup(t);
  const p = await f.pack();
  const existing = { ...f.task, nodeRuns: [{ stageId: "a", attempt: 1, status: "running" }] };
  f.store.set(existing);
  const originalSet = f.store.set;
  let setCalls = 0;
  f.store.set = (value, ...rest) => {
    setCalls += 1;
    return originalSet(value, ...rest);
  };
  const r = await f.load(p, {
    cancelExistingRuntime: async () => { throw new Error("cancel boom"); },
  });
  assert.equal(r.ok, false, r.message);
  assert.equal(r.reason, "runtime-cancel-failed");
  assert.equal(r.runtimeCancel?.outcome, "cancel-failed");
  assert.match(r.message, /cancel boom/u);
  assert.equal(setCalls, 0, "取消失败后不得调用 targetStore.set");
  assert.equal(f.store.get(), existing, "原任务现场必须保留");
  assert.equal(f.store.get().phase, "active");
});

test("RR-04 (P2-4) auto-report audit entry carries scopeDiffFingerprint and unchanged rework is blocked as Zero-Delta", async (t) => {
  const f = await setup(t);
  f.task.stages = [{ id: "a", criterionIds: ["c1"], writePaths: ["file.txt"] }];
  f.task.criteria = [{ id: "c1", text: "a" }];
  f.task.nodeRuns = [{ stageId: "a", attempt: 1, status: "pending" }];
  f.task.stageCheckpoints = { a: await f.snap() };
  await f.write("file.txt", "hello");
  const gate = makeGate(f);

  const first = await gate("a", 1);
  assert.equal(first?.ok, true, first?.reason);
  // worker-runtime 自动上报走同一构造器（src/adapter/worker-runtime.js 的 report 回调）
  const auditEntry = buildStageAuditEntry({ hostDiffResult: first, stageDef: f.task.stages[0] });
  assert.ok(auditEntry, "审计条目应生成");
  assert.equal(typeof auditEntry.diffFingerprint, "string");
  assert.equal(typeof auditEntry.scopeDiffFingerprint, "string", "自动上报必须写入 scopeDiffFingerprint");
  assert.equal(auditEntry.scopeDiffFingerprint,
    computeDiffFingerprint(first.unifiedDiff, first.allChangedFiles),
    "scopeDiffFingerprint 应等于阶段范围 diff 指纹");

  // 原样返工（attempt 2，无任何改动）→ E_PRECHECK_FAILED / Zero-Delta
  f.task.lastDiffAudits = { a: auditEntry };
  const blocked = await gate("a", 2).then(() => null, (err) => err);
  assert.ok(blocked, "原样返工必须被零增量守卫拦截");
  assert.equal(blocked.code, "E_PRECHECK_FAILED");
  assert.match(blocked.message, /Zero-Delta/u);
  assert.equal(blocked.details?.zeroDelta?.blocked, true);
  assert.equal(blocked.details?.zeroDelta?.isZeroDelta, true);
  assert.equal(blocked.details?.zeroDelta?.previousFingerprint, auditEntry.scopeDiffFingerprint);

  // 旧版自动上报缺 scopeDiffFingerprint（只有 scopeDigest）也不得放行
  const legacyAudit = { ...auditEntry };
  delete legacyAudit.scopeDiffFingerprint;
  f.task.lastDiffAudits = { a: legacyAudit };
  const blockedLegacy = await gate("a", 2).then(() => null, (err) => err);
  assert.ok(blockedLegacy, "缺 scopeDiffFingerprint 的旧审计仍应被零增量守卫兜底拦截");
  assert.equal(blockedLegacy.code, "E_PRECHECK_FAILED");
  assert.match(blockedLegacy.message, /Zero-Delta/u);
  assert.equal(blockedLegacy.details?.zeroDelta?.blocked, true);
});

test("RR-05 (P2-5) returned old report (attempt != current run attempt) no longer attributes another stage's files", async (t) => {
  const f = await setup(t);
  f.task.stages = [
    { id: "a", criterionIds: ["c1"], writePaths: ["file.txt"] },
    { id: "b", criterionIds: ["c2"], writePaths: ["b.txt"] },
  ];
  f.task.criteria = [{ id: "c1", text: "a" }, { id: "c2", text: "b" }];
  f.task.nodeRuns = [
    { stageId: "a", attempt: 1, status: "accepted" },
    {
      stageId: "b", attempt: 2, status: "accepted",
      // 被退回的旧报告：attempt 1 与当前 attempt 2 不一致
      reports: [{ attempt: 1, planVersion: 1, evidenceFiles: [{ file: "b.txt", textSha256: sha256("sib-content") }] }],
    },
  ];
  f.task.stageCheckpoints = { a: await f.snap() };
  await f.write("b.txt", "sib-content");
  const gate = makeGate(f);

  const stale = await gate("a", 1);
  assert.equal(stale?.ok, true, stale?.reason);
  assert.ok(stale.audit.undeclaredFiles.includes("b.txt"),
    `旧报告回执不得排除 b.txt：${JSON.stringify(stale.audit.undeclaredFiles)}`);
  assert.ok(stale.audit.outsideWritePaths.includes("b.txt"),
    `旧报告回执不得排除 b.txt 越界提示：${JSON.stringify(stale.audit.outsideWritePaths)}`);
  assert.equal(stale.audit.attributedElsewhere?.length ?? 0, 0, "旧报告不参与归属");

  // 对照：同一回执改回当前轮次 attempt=2 后即可正常归属
  f.task.nodeRuns[1].reports[0].attempt = 2;
  const fresh = await gate("a", 1);
  assert.equal(fresh?.ok, true, fresh?.reason);
  assert.deepEqual(fresh.audit.attributedElsewhere, [{ path: "b.txt", stageId: "b" }]);
  assert.ok(!fresh.audit.undeclaredFiles.includes("b.txt"));
  assert.ok(!fresh.audit.outsideWritePaths.includes("b.txt"));
});

test("RR-06 (P2-6) write failure with recovery flush failure reports recoveryPersisted=false and resumable=false", async (t) => {
  const f = await setup(t);
  const p = await f.pack();
  f.store.set({
    ...f.task,
    nodeRuns: [{ stageId: "a", status: "running", attempt: 1 }],
    reviewJobs: [{ id: "rj1", status: "running" }],
  });
  let flushes = 0;
  f.store.flushStrict = async () => {
    flushes += 1;
    throw new Error("disk full");
  };
  const r = await f.load(p, { cancelExistingRuntime: async () => true });
  assert.equal(r.ok, false, r.message);
  assert.equal(r.reason, "passport-write-failed");
  assert.equal(flushes, 2, "首次保存 + 恢复状态二次落盘都失败");
  assert.equal(r.recoveryPersisted, false);
  assert.equal(r.resumable, false);
  assert.equal(r.memoryState, "recovered");
  assert.equal(r.memoryPhase, "paused");
  assert.ok(!r.message.includes("已恢复可继续"), `消息不得宣称已恢复可继续：${r.message}`);
  assert.ok(r.message.includes("二次落盘失败"), `消息应说明二次落盘失败：${r.message}`);
  assert.ok(!r.message.includes("可用操作"), `落盘失败时不应提示可用操作：${r.message}`);
  const cur = f.store.get();
  assert.equal(cur.phase, "paused");
  assert.equal(cur.pauseReason, "recovery-failed");
});

test("RR-07 (P2-7) report..final.md is evidence while ../outside.txt is excluded into unboundEvidenceFiles", async (t) => {
  const f = await setup(t);
  await f.write("report..final.md", "final-content");

  // (a) 仅合法文件名（含 ".." 但不是父目录段）→ 纳入证据且 evidenceBacked=true
  f.task.nodeRuns = [{
    stageId: "a", status: "accepted", attempt: 1,
    reports: [{ planVersion: 1, attempt: 1, evidenceFiles: [{ file: "report..final.md", textSha256: sha256("final-content") }] }],
  }];
  const p1 = await f.pack();
  assert.ok(p1.evidenceFingerprints["report..final.md"], "report..final.md 必须进入证据");
  assert.equal(p1.evidenceBinding?.["report..final.md"], "accepted");
  const v1 = await verifyTaskPassport({ passport: p1, workspaceRoot: f.ws, stateDir: f.stateDir });
  assert.equal(v1.ok, true, v1.message);
  assert.equal(v1.evidenceBacked, true, JSON.stringify(v1.unboundEvidenceFiles ?? []));
  assert.equal((v1.unboundEvidenceFiles ?? []).length, 0);
  assert.equal(v1.proofBasis, "independent-evidence");

  // (b) 追加 ../outside.txt → 被排除并记入 excludedEvidenceFiles → unboundEvidenceFiles → evidenceBacked=false
  f.task.nodeRuns[0].reports[0].evidenceFiles.push({ file: "../outside.txt", textSha256: sha256("outside") });
  const p2 = await f.pack();
  assert.ok(p2.evidenceFingerprints["report..final.md"], "合法文件仍进入证据");
  assert.ok(!Object.prototype.hasOwnProperty.call(p2.evidenceFingerprints, "../outside.txt"),
    "父目录段文件不得留在证据指纹表");
  assert.deepEqual(p2.excludedEvidenceFiles?.map((x) => x.file), ["../outside.txt"]);
  assert.equal(p2.excludedEvidenceFiles[0].reason, "parent-segment");
  assert.equal(p2.excludedEvidenceFiles[0].stages[0], "a");
  const v2 = await verifyTaskPassport({ passport: p2, workspaceRoot: f.ws, stateDir: f.stateDir });
  assert.equal(v2.ok, true, v2.message);
  assert.ok(v2.unboundEvidenceFiles.some((u) => u.file === "../outside.txt" && u.reason === "excluded-from-passport"),
    `excluded 证据必须计入 unboundEvidenceFiles：${JSON.stringify(v2.unboundEvidenceFiles)}`);
  assert.equal(v2.unboundEvidenceFiles.find((u) => u.file === "../outside.txt")?.detail, "parent-segment");
  assert.equal(v2.evidenceBacked, false, "有被排除的证据文件时不得判为独立证据充分");
});
