/**
 * v2.0 M2 专项回归测试：SagaLLM 逆序补偿与 WAL 崩溃恢复、5 轮滑动窗口 FileHistory、
 * SendDMail 原子时间旅行（三向还原）、POST_GREEN_CHURN、结构化 JSON/Import 合并、
 * Merge Slot 互斥锁、Jujutsu (.jj/) 探测、LbMAS 黑板/租约回收/Wisps 与 Best-of-N 等价组投票。
 */
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, writeFile, readFile, appendFile, rm } from "node:fs/promises";

import {
  appendWalEntry,
  replayWal,
  walFilePath,
  createSagaCoordinator,
  executeCounterfactualRewind,
  evaluatePostGreenChurn,
} from "../src/runtime/saga-wal.js";
import { createFileHistoryLedger } from "../src/runtime/file-history.js";
import {
  detectVcsCapabilities,
  structuralMergeJson,
  structuralMergeImports,
  acquireMergeSlot,
  releaseMergeSlot,
  makeHashBeadId,
  createBlackboard,
  selectBestCandidatePatch,
} from "../src/runtime/structural-merge.js";

test("M2-01: SagaLLM WAL 崩溃安全重放（容忍断电半截行）+ 逆序补偿回滚", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mentor-m2-wal-"));
  try {
    const order = [];
    const saga = createSagaCoordinator({ stateDir: dir, taskId: "task_saga_1" });
    await saga.beginStage("s1", { compensation: () => order.push("undo-s1") });
    await saga.commitStage("s1");
    await saga.beginStage("s2", { compensation: () => order.push("undo-s2") });
    await saga.beginStage("s3", { compensation: () => order.push("undo-s3") });

    // 模拟断电写入半截损坏 JSON 行到 WAL 末尾
    await appendFile(walFilePath(dir, "task_saga_1"), '{"id":"broken_crash_line', "utf8");

    const replayed = await replayWal(dir, "task_saga_1");
    assert.equal(replayed.ok, true);
    assert.equal(replayed.corruptedLines, 1);
    assert.deepEqual(replayed.uncommittedStages.sort(), ["s2", "s3"]);

    // 逆序补偿回滚到 s1 之后（保留 s1，按 s3 -> s2 逆序补偿）
    const rb = await saga.rollbackTo("s1", "downstream-failure");
    assert.equal(rb.ok, true);
    assert.deepEqual(order, ["undo-s3", "undo-s2"]);
    assert.deepEqual(rb.rolledBack, ["s3", "s2"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("M2-02: 5 轮滑动窗口 FileHistory 轻量快照、原子还原与超窗 Blob 回收", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mentor-m2-fh-"));
  try {
    const f1 = path.join(dir, "app.js");
    const f2 = path.join(dir, "newfile.js");
    await writeFile(f1, "export const v = 1;\n", "utf8");

    const ledger = createFileHistoryLedger({ workspaceRoot: dir, maxTurns: 3 });
    await ledger.recordTurnSnapshot("turn-1", ["app.js", "newfile.js"]);
    await writeFile(f1, "export const v = 2;\n", "utf8");
    await writeFile(f2, "export const created = true;\n", "utf8");

    await ledger.recordTurnSnapshot("turn-2", ["app.js"]);
    await writeFile(f1, "export const v = 3;\n", "utf8");

    // 回退到 turn-1：app.js 恢复为 v=1，newfile.js 被移除
    const res = await ledger.restoreToTurn("turn-1");
    assert.equal(res.ok, true);
    assert.equal(await readFile(f1, "utf8"), "export const v = 1;\n");
    assert.deepEqual(res.deletedFiles, ["newfile.js"]);

    // 验证滑动窗口上限自动裁剪与无引用 blob 回收
    for (let i = 1; i <= 5; i += 1) {
      await writeFile(f1, `export const v = ${i};\n`, "utf8");
      await ledger.recordTurnSnapshot(`w-${i}`, ["app.js"]);
    }
    assert.equal(ledger.stats().turnCount, 3);
    assert.ok(ledger.stats().blobCount <= 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("M2-03: SendDMail 三向反事实时间旅行（同步还原磁盘+注入未来复盘）+ POST_GREEN_CHURN 守卫", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mentor-m2-dmail-"));
  try {
    const f = path.join(dir, "a.js");
    await writeFile(f, "v1", "utf8");
    const ledger = createFileHistoryLedger({ workspaceRoot: dir });
    await ledger.recordTurnSnapshot("cp-1", ["a.js"]);
    await writeFile(f, "v2-bad-branch", "utf8");

    const rw = await executeCounterfactualRewind({
      task: { id: "t_cf" },
      checkpointId: "cp-1",
      mode: "both",
      postmortem: "不要修改 parser 缓存键，会导致竞态",
      restoreFiles: (cp) => ledger.restoreToTurn(cp),
    });
    assert.equal(rw.ok, true);
    assert.equal(await readFile(f, "utf8"), "v1", "SendDMail 必须同步还原磁盘文件（补齐 kimi-cli TODO）");
    assert.ok(rw.dmailMessage.includes("不要修改 parser 缓存键"));
    assert.equal(rw.branch.mode, "both");

    // POST_GREEN_CHURN：绿灯后连续 2 次劣化触发告警
    const churn = evaluatePostGreenChurn({
      history: [
        { stageId: "s1", precheckOk: true, diffFingerprint: "green1" },
        { stageId: "s1", precheckOk: false, diffFingerprint: "bad1" },
      ],
      stageId: "s1",
      precheckOk: false,
      diffFingerprint: "bad2",
    });
    assert.equal(churn.postGreenChurn, true);
    assert.ok(churn.warning.includes("POST_GREEN_CHURN"));
    assert.equal(churn.greenHighWaterMark.diffFingerprint, "green1");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("M2-04: 0 依赖结构化 JSON/Import 合并 + .jj Jujutsu 探测 + Merge Slot 过期锁回收", async () => {
  // 1) JSON 键级三路合并（两分支各加相邻键零冲突）
  const baseJ = JSON.stringify({ name: "app", a: 1 }, null, 2);
  const oursJ = JSON.stringify({ name: "app", a: 1, b: 2 }, null, 2);
  const theirsJ = JSON.stringify({ name: "app", a: 1, c: 3 }, null, 2);
  const mj = structuralMergeJson(baseJ, oursJ, theirsJ);
  assert.equal(mj.ok, true);
  assert.deepEqual(JSON.parse(mj.mergedText), { name: "app", a: 1, b: 2, c: 3 });

  // 2) JS Import 块并集语义合并
  const baseJs = `import a from "./a.js";\n\nexport const x = 1;\n`;
  const oursJs = `import a from "./a.js";\nimport b from "./b.js";\n\nexport const x = 1;\n`;
  const theirsJs = `import a from "./a.js";\nimport c from "./c.js";\n\nexport const x = 1;\n`;
  const mi = structuralMergeImports(baseJs, oursJs, theirsJs);
  assert.equal(mi.ok, true);
  assert.ok(mi.mergedText.includes(`import b from "./b.js";`));
  assert.ok(mi.mergedText.includes(`import c from "./c.js";`));

  // 3) .jj/ 探测 + Merge Slot 互斥与陈旧锁自动回收
  const dir = await mkdtemp(path.join(os.tmpdir(), "mentor-m2-jj-"));
  try {
    await mkdir(path.join(dir, ".jj"), { recursive: true });
    const vcs = detectVcsCapabilities(dir);
    assert.equal(vcs.hasJujutsu, true);
    assert.equal(vcs.vcs, "jj");

    const lock1 = await acquireMergeSlot(dir, "worker-A", { ttlMs: 5000 });
    assert.equal(lock1.ok, true);
    const busy = await acquireMergeSlot(dir, "worker-B", { ttlMs: 5000 });
    assert.equal(busy.ok, false);
    assert.equal(busy.reason, "merge-slot-busy");
    assert.equal((await releaseMergeSlot(dir, "worker-A")).ok, true);
    assert.equal((await acquireMergeSlot(dir, "worker-B", { ttlMs: 5000 })).ok, true);
    await releaseMergeSlot(dir, "worker-B");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("M2-05: LbMAS 黑板 + Beads 防碰撞哈希 ID + 2× 宽限期死 Worker 回收 + Wisps GC + Best-of-N 等价组投票", () => {
  const id1 = makeHashBeadId("bd", "auth");
  const child1 = makeHashBeadId("bd", "sub", { parentId: id1, childIndex: 1 });
  assert.match(id1, /^bd-[0-9a-f]{6}$/);
  assert.equal(child1, `${id1}.1`);

  const bb = createBlackboard();
  bb.post({ kind: "fact", stageId: "s1", data: "api ready", ephemeral: false });
  bb.post({ kind: "checklist", stageId: "s1", data: "temp check", ephemeral: true });
  assert.equal(bb.snapshot().molecules.length, 1);
  assert.equal(bb.snapshot().wispsCount, 1);
  assert.equal(bb.gcEphemeralWisps().purged, 1);
  assert.equal(bb.snapshot().wispsCount, 0);

  const t0 = 1_000_000;
  assert.equal(bb.claimLease("s1", "w1", { ttlMs: 1000, now: t0 }).ok, true);
  assert.equal(bb.claimLease("s1", "w2", { ttlMs: 1000, now: t0 + 500 }).ok, false);
  // 超过 2× TTL 宽限期后死 Worker 被自动回收
  const reaped = bb.reapExpiredLeases({ now: t0 + 2001, graceMultiplier: 2 });
  assert.equal(reaped.length, 1);
  assert.equal(reaped[0].previousWorkerId, "w1");
  assert.equal(bb.claimLease("s1", "w2", { ttlMs: 1000, now: t0 + 2002 }).ok, true);

  // Best-of-N 等价组多数投票
  const sel = selectBestCandidatePatch([
    { id: "c1", testsPassed: false, equivalenceKey: "bad", changedLines: 2 },
    { id: "c2", testsPassed: true, equivalenceKey: "eqA", changedLines: 15 },
    { id: "c3", testsPassed: true, equivalenceKey: "eqA", changedLines: 6 },
    { id: "c4", testsPassed: true, equivalenceKey: "eqB", changedLines: 4 },
  ]);
  assert.equal(sel.ok, true);
  assert.equal(sel.winner.id, "c3", "应选最大等价组 eqA 中改动最精简的 c3");
  assert.equal(sel.winningGroupSize, 2);
});
