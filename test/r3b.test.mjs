// R3 独立复核 7 项残余修复的行为级回归断言（RB-01..RB-07）。
// 覆盖：P1-1 接班事务、P1-2 释放前核对、P1-3 操作台账、P2-4 客户端终态、
//       P2-5 台账队列、P2-6 归档名唯一、P2-7 摘要与快照同源。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { promises as fsp } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";

import {
  createSessionStores,
  writeHandoffJournal,
  readHandoffJournals,
  taskContentDigest,
} from "../src/runtime/session-stores.js";
import { exportTaskPassport, importTaskPassport } from "../src/runtime/task-passport.js";
import { createStore } from "../src/adapter/store-factory.js";
import { dispatchCommand } from "../src/rpc/command.js";
import {
  createMemoryStore,
  getOperationRecord,
  isOperationActive,
  listOperations,
  markOperationRevision,
  markOperationStart,
  finishOperation,
} from "../src/tools/handlers.js";
import { writeState } from "../src/persist/store.js";
import {
  computeSnapshotBoundFileDigests,
  reviewedSnapshotIdentityKey,
} from "../src/runtime/checkpoints.js";
import { runStagePreGate, buildStageAuditEntry } from "../src/adapter/stage-pipeline.js";
import { captureWorkspaceSnapshot } from "../src/runtime/workspace-diff.js";

const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const sessionKey = (sessionId) =>
  createHash("sha256").update(String(sessionId)).digest("hex").slice(0, 32);

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function tempRoot(t, label) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `mentor-r3b-${label}-`));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }));
  return root;
}

function baseTask(id, session, overrides = {}) {
  return {
    id,
    mainSessionId: session,
    workspaceRoot: "",
    objective: "r3b",
    phase: "active",
    revision: 1,
    enabled: true,
    planVersion: 1,
    approvedPlanVersion: 1,
    stages: [],
    criteria: [],
    nodeRuns: [],
    findings: [],
    reviews: [],
    ownershipGeneration: 1,
    updatedAt: 1000,
    ...overrides,
  };
}

async function writeSessionState(stateDir, sessionId, task) {
  const dir = path.join(stateDir, "sessions", sessionKey(sessionId));
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, "mentor-task.json");
  await writeState(file, task);
  return file;
}

async function journalFor(stateDir, taskId) {
  const journals = await readHandoffJournals(stateDir);
  return journals.find((entry) => entry.taskId === taskId) ?? null;
}

async function clientFragment(file, startMarker, endMarker, name, sandbox = {}) {
  const text = await fs.readFile(new URL(`../src/client/${file}`, import.meta.url), "utf8");
  const i = text.indexOf(startMarker);
  const j = text.indexOf(endMarker, i + startMarker.length);
  assert.ok(i >= 0 && j > i, `${file}: fragment markers not found`);
  return runInNewContext(text.slice(i, j) + `\n${name}`, sandbox);
}

async function clientPieces(liveState) {
  const isTaskNotFoundError = await clientFragment(
    "03-rpc-and-dag.js",
    "function isTaskNotFoundError",
    "function isTimeoutError",
    "isTaskNotFoundError",
  );
  const confirmedOperationPatch = await clientFragment(
    "05-live-and-sections.js",
    "function findOperationEntry",
    "function pendingOperationText",
    "confirmedOperationPatch",
    { liveState },
  );
  const pendingOperationText = await clientFragment(
    "05-live-and-sections.js",
    "function pendingOperationText",
    "function refreshLive",
    "pendingOperationText",
  );
  return { isTaskNotFoundError, confirmedOperationPatch, pendingOperationText };
}

async function driveRefresh({ liveState, responses, confirmedOperationPatch, isTaskNotFoundError, rounds = 6 }) {
  const calls = [];
  const counters = { scheduled: 0 };
  const fetchState = async (_ctx, selection) => {
    calls.push(selection);
    const next = responses.shift();
    return typeof next === "function" ? next() : next;
  };
  const publishLive = (patch) => { liveState.value = { ...liveState.value, ...patch }; };
  const scheduleLive = () => { counters.scheduled += 1; };
  const refreshLive = await clientFragment(
    "05-live-and-sections.js",
    "function refreshLive()",
    "function startLive(ctx)",
    "refreshLive",
    { liveState, fetchState, publishLive, scheduleLive, confirmedOperationPatch, isTaskNotFoundError },
  );
  await refreshLive();
  for (let i = 0; i < rounds && liveState.pending; i += 1) await liveState.pending;
  return { calls, counters };
}

async function takeoverFixture(t, label, taskId) {
  const root = await tempRoot(t, label);
  const ws = path.join(root, "ws");
  const stateDir = path.join(root, "state");
  await fs.mkdir(ws);
  await fs.mkdir(stateDir);
  const cs = await createSessionStores(createStore, { stateDir });
  const task = baseTask(taskId, "session-A", { workspaceRoot: ws, revision: 1 });
  const a = await cs.forSession("session-A");
  a.set(task);
  await a.flushStrict();
  const out = await exportTaskPassport({ task: a.get(), stateDir });
  assert.ok(out.ok, out.message);
  const passport = out.passport;
  const b = await cs.forSession("session-B");
  const load = (extra = {}) => importTaskPassport({
    workspaceRoot: ws,
    stateDir,
    passport,
    targetStore: b,
    targetSessionId: "session-B",
    replaceActive: true,
    findOtherOwners: (id, targetStore) => cs.otherOwners(id, targetStore),
    archiveOtherOwner: (owner, meta) => cs.archiveOwner(owner?.store ?? owner, meta),
    releaseOtherOwner: (owner, meta) => cs.releaseOwner(owner?.store ?? owner, meta),
    withTaskLock: (id, fn) => cs.withTaskLock(id, fn),
    ...extra,
  });
  return { root, ws, stateDir, cs, task, a, b, passport, load };
}

/* ------------------------------------------------------------------ *
 * RB-01 (goal-1) 接班事务：释放与提交间注入失败不留无持有者窗口
 * ------------------------------------------------------------------ */
test("RB-01 (goal-1) 交接释放阶段注入失败：目标回滚且源保留/从归档恢复，交接日志 aborted，重启后仍有唯一持有者", async (t) => {
  const taskId = "rb01-task";

  // (a) 释放已执行但随后抛错：源从归档恢复、目标回滚，恢复到唯一持有者
  const fa = await takeoverFixture(t, "rb01-a", taskId);
  const resA = await fa.load({
    releaseOtherOwner: async (owner, meta) => {
      await fa.cs.releaseOwner(owner?.store ?? owner, meta);
      throw new Error("injected release failure after release");
    },
  });
  assert.equal(resA.ok, false, resA.message);
  assert.equal(resA.reason, "owner-release-failed");
  assert.equal(resA.rollback?.ok, true, JSON.stringify(resA.rollback));
  assert.equal(resA.restoredOwners?.length, 1, JSON.stringify(resA.restoredOwners));
  assert.equal(resA.handoffJournal?.stage, "aborted");
  assert.equal(fa.a.get()?.id, taskId, "源归属必须从归档恢复");
  assert.equal(fa.a.get()?.mainSessionId, "session-A");
  assert.equal(fa.a.get()?.revision, 1, "恢复的是归档时的源版本");
  assert.equal(fa.b.get(), null, "目标副本必须回滚");
  assert.equal(fa.cs.otherOwners(taskId, null).length, 1);
  assert.equal((await journalFor(fa.stateDir, taskId))?.stage, "aborted");
  await fa.cs.close();
  const restartA = await createSessionStores(createStore, { stateDir: fa.stateDir });
  assert.deepEqual(
    restartA.all().filter((s) => s.get()?.id === taskId).map((s) => s.get().mainSessionId),
    ["session-A"],
    "重启后仍只有源会话持有任务",
  );
  await restartA.close();

  // (b) 释放直接抛错（尚未释放）：源保持、目标回滚
  const fb = await takeoverFixture(t, "rb01-b", taskId);
  const resB = await fb.load({
    releaseOtherOwner: async () => { throw new Error("injected release failure before release"); },
  });
  assert.equal(resB.ok, false, resB.message);
  assert.equal(resB.reason, "owner-release-failed");
  assert.equal(resB.rollback?.ok, true, JSON.stringify(resB.rollback));
  assert.equal(fb.a.get()?.id, taskId);
  assert.equal(fb.a.get()?.mainSessionId, "session-A");
  assert.equal(fb.b.get(), null);
  assert.equal(fb.cs.otherOwners(taskId, null).length, 1);
  assert.equal((await journalFor(fb.stateDir, taskId))?.stage, "aborted");
  assert.equal(fb.a.get()?.passportImportedAt, undefined, "源任务未被导入覆盖");
  await fb.cs.close();
  const restartB = await createSessionStores(createStore, { stateDir: fb.stateDir });
  assert.deepEqual(
    restartB.all().filter((s) => s.get()?.id === taskId).map((s) => s.get().mainSessionId),
    ["session-A"],
  );
  await restartB.close();
});

/* ------------------------------------------------------------------ *
 * RB-01b (goal-1) 重启恢复：prepared 撤销，committed 完成，重复恢复幂等
 * ------------------------------------------------------------------ */
async function recoveryFixture(t, label, stage) {
  const root = await tempRoot(t, label);
  const ws = path.join(root, "ws");
  const stateDir = path.join(root, "state");
  await fs.mkdir(ws);
  await fs.mkdir(stateDir);
  const taskId = `rb01b-${stage}`;
  const sourceTask = baseTask(taskId, "session-A", {
    workspaceRoot: ws,
    revision: 1,
    ownershipGeneration: 1,
    updatedAt: 100,
  });
  const targetCopy = baseTask(taskId, "session-B", {
    workspaceRoot: ws,
    revision: 2,
    ownershipGeneration: 2,
    updatedAt: 200,
    passportImportTxn: `copy-${stage}`,
    passportImportedAt: 150,
  });
  await writeSessionState(stateDir, "session-A", sourceTask);
  await writeSessionState(stateDir, "session-B", targetCopy);
  const journal = await writeHandoffJournal(stateDir, {
    sourceSessionId: "session-A",
    taskId,
    generation: 2,
    stateDigest: taskContentDigest(targetCopy),
    targetCopyId: `copy-${stage}`,
    stage,
    sourceGeneration: 1,
    sourceStateDigest: taskContentDigest(sourceTask),
    targetSessionId: "session-B",
    priorTarget: null,
    reason: "passport-takeover",
  });
  assert.ok(journal.ok, journal.error?.message);
  return { root, ws, stateDir, taskId, sourceTask, targetCopy, journalKey: journal.key };
}

test("RB-01b (goal-1) 重启恢复：prepared 撤销回滚目标保持源，committed 补释放源，重复恢复结果一致", async (t) => {
  // prepared → 回滚目标副本、源保持；owners=1 原会话
  const prep = await recoveryFixture(t, "rb01b-prepared", "prepared");
  const csPrep = await createSessionStores(createStore, { stateDir: prep.stateDir });
  assert.equal((await journalFor(prep.stateDir, prep.taskId))?.stage, "aborted");
  let owners = csPrep.all().filter((s) => s.get()?.id === prep.taskId);
  assert.equal(owners.length, 1, "prepared 撤销后只保留源持有者");
  assert.equal(owners[0].get().mainSessionId, "session-A");
  assert.equal(owners[0].get().revision, 1, "源任务保持原版本");
  const prepTargetFile = path.join(prep.stateDir, "sessions", sessionKey("session-B"), "mentor-task.json");
  await assert.rejects(fs.stat(prepTargetFile), (err) => err?.code === "ENOENT", "目标副本必须回滚");
  const prepSourceFile = path.join(prep.stateDir, "sessions", sessionKey("session-A"), "mentor-task.json");
  assert.equal(JSON.parse(await fs.readFile(prepSourceFile, "utf8")).mainSessionId, "session-A");
  await csPrep.close();
  const csPrep2 = await createSessionStores(createStore, { stateDir: prep.stateDir });
  assert.equal((await journalFor(prep.stateDir, prep.taskId))?.stage, "aborted");
  owners = csPrep2.all().filter((s) => s.get()?.id === prep.taskId);
  assert.deepEqual(owners.map((s) => s.get().mainSessionId), ["session-A"], "重复恢复结果一致");
  await csPrep2.close();

  // committed → 完成：确认目标副本仍在后补释放源；owners=1 目标会话
  const comm = await recoveryFixture(t, "rb01b-committed", "committed");
  const csComm = await createSessionStores(createStore, { stateDir: comm.stateDir });
  assert.equal((await journalFor(comm.stateDir, comm.taskId))?.stage, "released");
  owners = csComm.all().filter((s) => s.get()?.id === comm.taskId);
  assert.equal(owners.length, 1, "committed 完成后只剩目标持有者");
  assert.equal(owners[0].get().mainSessionId, "session-B");
  assert.equal(owners[0].get().ownershipGeneration, 2);
  const commSourceFile = path.join(comm.stateDir, "sessions", sessionKey("session-A"), "mentor-task.json");
  await assert.rejects(fs.stat(commSourceFile), (err) => err?.code === "ENOENT", "源归属已补释放");
  await csComm.close();
  const csComm2 = await createSessionStores(createStore, { stateDir: comm.stateDir });
  assert.equal((await journalFor(comm.stateDir, comm.taskId))?.stage, "released");
  owners = csComm2.all().filter((s) => s.get()?.id === comm.taskId);
  assert.deepEqual(owners.map((s) => s.get().mainSessionId), ["session-B"], "重复恢复结果一致");
  await csComm2.close();
});

/* ------------------------------------------------------------------ *
 * RB-02 (goal-2) 归档/释放前核对源版本
 * ------------------------------------------------------------------ */
test("RB-02 (goal-2) 归档等待期间源推进或切换任务被拒（owner-state-changed / owner-task-changed），正确释放必须传元数据", async (t) => {
  // (a) 归档等待期间源推进 → 归档被拒 owner-state-changed
  const fa = await takeoverFixture(t, "rb02-archive-advance", "rb02-a");
  let advanced = false;
  const resA = await fa.load({
    archiveOtherOwner: async (owner, meta) => {
      if (!advanced) {
        advanced = true;
        const cur = owner.store.get();
        owner.store.set({ ...cur, revision: (cur.revision ?? 0) + 1 });
        await owner.store.flushStrict();
      }
      return fa.cs.archiveOwner(owner?.store ?? owner, meta);
    },
  });
  assert.equal(resA.ok, false, resA.message);
  assert.equal(resA.reason, "owner-archive-failed");
  assert.equal(resA.ownerCheck?.reason, "owner-state-changed");
  assert.equal(fa.b.get(), null, "拒绝接班时不得写入目标");
  assert.equal(fa.a.get()?.id, "rb02-a");
  assert.equal(fa.a.get()?.revision, 2);
  await fa.cs.close();

  // (b) 归档等待期间源切换成另一任务 → owner-task-changed
  const fb = await takeoverFixture(t, "rb02-archive-switch", "rb02-b");
  let switched = false;
  const resB = await fb.load({
    archiveOtherOwner: async (owner, meta) => {
      if (!switched) {
        switched = true;
        owner.store.set(baseTask("rb02-b-other", "session-A", { workspaceRoot: fb.ws, revision: 1 }));
        await owner.store.flushStrict();
      }
      return fb.cs.archiveOwner(owner?.store ?? owner, meta);
    },
  });
  assert.equal(resB.ok, false, resB.message);
  assert.equal(resB.reason, "owner-archive-failed");
  assert.equal(resB.ownerCheck?.reason, "owner-task-changed");
  assert.equal(fb.b.get(), null);
  assert.equal(fb.a.get()?.id, "rb02-b-other");
  await fb.cs.close();

  // (c) 归档成功后、释放前源推进 → 释放被拒 owner-state-changed，回滚目标、源保持
  const fc = await takeoverFixture(t, "rb02-release-advance", "rb02-c");
  let releaseAdvanced = false;
  const resC = await fc.load({
    releaseOtherOwner: async (owner, meta) => {
      if (!releaseAdvanced) {
        releaseAdvanced = true;
        const cur = owner.store.get();
        owner.store.set({ ...cur, revision: (cur.revision ?? 0) + 1 });
        await owner.store.flushStrict();
      }
      return fc.cs.releaseOwner(owner?.store ?? owner, meta);
    },
  });
  assert.equal(resC.ok, false, resC.message);
  assert.equal(resC.reason, "owner-release-failed");
  assert.equal(resC.releaseReason, "owner-state-changed");
  assert.equal(resC.ownerCheck?.reason, "owner-state-changed");
  assert.equal(resC.rollback?.ok, true, JSON.stringify(resC.rollback));
  assert.equal(resC.handoffJournal?.stage, "aborted");
  assert.equal(fc.a.get()?.id, "rb02-c", "源保持持有（推进后的版本）");
  assert.equal(fc.a.get()?.revision, 2);
  assert.equal(fc.b.get(), null, "目标副本必须回滚");
  assert.equal((await journalFor(fc.stateDir, "rb02-c"))?.stage, "aborted");
  assert.equal(fc.cs.otherOwners("rb02-c", null).length, 1);
  await fc.cs.close();

  // (d) 归档成功后、释放前源切换任务 → 释放被拒 owner-task-changed，不覆盖源、目标保留为持有者
  const fd = await takeoverFixture(t, "rb02-release-switch", "rb02-d");
  let releaseSwitched = false;
  const resD = await fd.load({
    releaseOtherOwner: async (owner, meta) => {
      if (!releaseSwitched) {
        releaseSwitched = true;
        owner.store.set(baseTask("rb02-d-other", "session-A", { workspaceRoot: fd.ws, revision: 1 }));
        await owner.store.flushStrict();
      }
      return fd.cs.releaseOwner(owner?.store ?? owner, meta);
    },
  });
  assert.equal(resD.ok, false, resD.message);
  assert.equal(resD.reason, "owner-release-failed");
  assert.equal(resD.releaseReason, "owner-task-changed");
  assert.equal(resD.ownerCheck?.reason, "owner-task-changed");
  assert.equal(resD.rollback?.reason, "source-switched-task");
  assert.equal(fd.a.get()?.id, "rb02-d-other", "不得覆盖已切换任务的源会话");
  assert.equal(fd.b.get()?.id, "rb02-d", "目标副本必须保留为持有者");
  assert.equal(fd.b.get()?.mainSessionId, "session-B");
  assert.equal(fd.cs.otherOwners("rb02-d", null).length, 1);
  assert.equal((await journalFor(fd.stateDir, "rb02-d"))?.stage, "committed");
  await fd.cs.close();

  // (e) 元数据是释放前置条件：缺 taskId/generation/stateDigest 拒绝，摘要不符拒绝，齐全才释放
  const fe = await takeoverFixture(t, "rb02-meta", "rb02-e");
  const expectedDigest = taskContentDigest(fe.a.get());
  const noMeta = await fe.cs.releaseOwner(fe.a, {});
  assert.equal(noMeta.ok, false);
  assert.equal(noMeta.reason, "owner-release-unverified");
  assert.deepEqual([...noMeta.missing].sort(), ["generation", "stateDigest", "taskId"]);
  assert.equal(fe.a.get()?.id, "rb02-e", "缺元数据不得释放旧归属");
  const wrong = await fe.cs.releaseOwner(fe.a, { taskId: "rb02-e", generation: 1, stateDigest: "0".repeat(64) });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.reason, "owner-state-changed");
  assert.equal(fe.a.get()?.id, "rb02-e", "摘要不符不得释放旧归属");
  const good = await fe.cs.releaseOwner(fe.a, { taskId: "rb02-e", generation: 1, stateDigest: expectedDigest });
  assert.equal(good.ok, true, JSON.stringify(good));
  assert.equal(good.released, true);
  assert.equal(fe.a.get(), null, "元数据齐全才允许释放");
  const releasedFile = path.join(fe.stateDir, "sessions", sessionKey("session-A"), "mentor-task.json");
  await assert.rejects(fs.stat(releasedFile), (err) => err?.code === "ENOENT");
  await fe.cs.close();
});

/* ------------------------------------------------------------------ *
 * RB-03 (goal-3) 校验失败不登记，无关写入不误确认
 * ------------------------------------------------------------------ */
test("RB-03 (goal-3) 校验失败不 markOperationStart；过期请求后插入无关写入不出现可被误确认的 pending/done", async (t) => {
  await tempRoot(t, "rb03");
  const task = baseTask("rb03-task", "session-rb03", { revision: 2 });
  const store = createMemoryStore(task);
  store.flushStrict = async () => {};
  let dispatched = 0;
  const dispatch = async () => { dispatched += 1; return { ok: true, value: { revision: 2 } }; };

  const staleRev = await dispatchCommand(store, {
    action: "mentor_task_pause",
    params: { taskId: "rb03-task", revision: 1, operationId: "op-stale-rev" },
  }, dispatch);
  assert.equal(staleRev.ok, false);
  assert.equal(staleRev.error.code, "E_STALE_REVISION");
  assert.equal(dispatched, 0, "校验失败不得进入命令执行");
  assert.equal(getOperationRecord(store, "op-stale-rev"), null, "校验失败不得 markOperationStart 登记");
  assert.equal(isOperationActive(store, "op-stale-rev"), false);

  const staleTask = await dispatchCommand(store, {
    action: "mentor_task_pause",
    params: { taskId: "other-task", revision: 2, operationId: "op-stale-task" },
  }, dispatch);
  assert.equal(staleTask.ok, false);
  assert.equal(staleTask.error.code, "E_STALE_TASK");
  assert.equal(getOperationRecord(store, "op-stale-task"), null);
  assert.equal(dispatched, 0);

  // 过期请求后插入无关写入与无关命令：不得把过期操作误标 pending/done
  store.set({ ...store.get(), revision: 3, note: "unrelated-write" });
  assert.equal(markOperationRevision(store, 3), null, "markOperationRevision 改为空操作，通用写入不再推断成功");
  const unrelated = await dispatchCommand(store, {
    action: "mentor_task_pause",
    params: { taskId: "rb03-task", revision: 3 },
  }, dispatch);
  assert.equal(unrelated.ok, true);
  assert.equal(dispatched, 1);
  assert.deepEqual(listOperations(store), [], "过期请求不得留下任何 pending/done 记录");

  // 校验通过后才登记；命令完整返回并持久化后 done
  const valid = await dispatchCommand(store, {
    action: "mentor_task_pause",
    params: { taskId: "rb03-task", revision: 3, operationId: "op-valid" },
  }, dispatch);
  assert.equal(valid.ok, true);
  const rec = getOperationRecord(store, "op-valid");
  assert.equal(rec?.status, "done");
  assert.equal(rec?.action, "mentor_task_pause");
  assert.equal(rec?.taskId, "rb03-task");
  assert.equal(rec?.resultRevision, 3);
});

/* ------------------------------------------------------------------ *
 * RB-03b (goal-3) 同 store 两个并发 operationId 独立结算
 * ------------------------------------------------------------------ */
test("RB-03b (goal-3) 同 store 两个并发 operationId 各自按 ID 独立结算，op-a done 时 op-b 仍 pending，op-b 失败不影响 op-a", async (t) => {
  await tempRoot(t, "rb03b");
  const task = baseTask("rb03b-task", "session-rb03b", { revision: 2 });
  const store = createMemoryStore(task);
  let flushCount = 0;
  store.flushStrict = async () => { flushCount += 1; };

  const starts = { "op-a": deferred(), "op-b": deferred() };
  const gates = { "op-a": deferred(), "op-b": deferred() };
  const dispatch = (_action, params) => {
    const id = params.operationId;
    starts[id].resolve();
    return gates[id].promise;
  };

  const callA = dispatchCommand(store, {
    action: "mentor_task_pause",
    params: { taskId: "rb03b-task", revision: 2, operationId: "op-a" },
  }, dispatch);
  const callB = dispatchCommand(store, {
    action: "mentor_task_pause",
    params: { taskId: "rb03b-task", revision: 2, operationId: "op-b" },
  }, dispatch);
  await Promise.all([starts["op-a"].promise, starts["op-b"].promise]);
  assert.equal(getOperationRecord(store, "op-a")?.status, "pending");
  assert.equal(getOperationRecord(store, "op-b")?.status, "pending");
  assert.equal(isOperationActive(store, "op-a"), true);
  assert.equal(isOperationActive(store, "op-b"), true);

  store.set({ ...store.get(), revision: 3, note: "unrelated-write" });
  assert.equal(getOperationRecord(store, "op-a")?.status, "pending", "无关写入不得结算操作");
  assert.equal(getOperationRecord(store, "op-b")?.status, "pending", "无关写入不得结算操作");

  gates["op-a"].resolve({ ok: true, value: { paused: true } });
  const resA = await callA;
  assert.equal(resA.ok, true);
  assert.equal(getOperationRecord(store, "op-a")?.status, "done");
  assert.equal(getOperationRecord(store, "op-b")?.status, "pending", "op-a 结算时 op-b 仍 pending");
  assert.equal(isOperationActive(store, "op-a"), false);
  assert.equal(isOperationActive(store, "op-b"), true, "op-a 完成不得移除 op-b 的进行中登记");

  gates["op-b"].resolve({ ok: false, message: "op-b failed" });
  const resB = await callB;
  assert.equal(resB.ok, false);
  assert.equal(resB.error.code, "E_CONTROL_FAILED");
  assert.equal(getOperationRecord(store, "op-b")?.status, "failed");
  assert.match(String(getOperationRecord(store, "op-b")?.error ?? ""), /op-b failed/);
  assert.equal(getOperationRecord(store, "op-a")?.status, "done", "op-b 失败不影响 op-a 已结算结果");
  assert.equal(getOperationRecord(store, "op-a")?.resultRevision, 3);
  assert.equal(isOperationActive(store, "op-b"), false);
  assert.ok(flushCount >= 2, "每个操作完成前各自等待持久化");
});

/* ------------------------------------------------------------------ *
 * RB-04 (goal-4) 客户端终态：failed
 * ------------------------------------------------------------------ */
test("RB-04 (goal-4) 台账 failed → 客户端终态 failed 提示并结束待确认", async (t) => {
  await tempRoot(t, "rb04");
  const liveState = { value: { pendingOperation: null } };
  const { confirmedOperationPatch, pendingOperationText } = await clientPieces(liveState);
  liveState.value.pendingOperation = {
    id: "op-1",
    action: "mentor_task_pause",
    taskId: "t1",
    revision: 3,
    at: Date.now(),
    status: "pending",
  };
  const env = {
    value: {
      task: {
        taskId: "t1",
        revision: 4,
        operations: {
          "op-1": {
            action: "mentor_task_pause",
            taskId: "t1",
            status: "failed",
            resultRevision: null,
            error: "任务已暂停，无法重复执行",
          },
        },
      },
    },
  };
  const patch = confirmedOperationPatch({ taskId: "t1", revision: 4, phase: "active" }, env);
  assert.ok(patch, "failed 必须产出终态 patch");
  assert.equal(patch.pendingOperation.status, "failed");
  assert.equal(patch.pendingOperation.failedBy, "operation-ledger");
  assert.match(String(patch.pendingOperation.error ?? ""), /无法重复执行/);
  liveState.value.pendingOperation = patch.pendingOperation;
  const text = pendingOperationText(liveState.value);
  assert.match(text, /操作执行失败/);
  assert.match(text, /无法重复执行/);
  assert.match(text, /已恢复任务列表/);
  assert.ok(text.includes("op-1"), `提示应带操作 ID：${text}`);
});

/* ------------------------------------------------------------------ *
 * RB-04b (goal-4) 客户端终态：expired（超 5 分钟）
 * ------------------------------------------------------------------ */
test("RB-04b (goal-4) 台账过期（超 5 分钟 pending）→ 终态 expired 提示并恢复任务列表", async (t) => {
  await tempRoot(t, "rb04b");
  const liveState = { value: { pendingOperation: null } };
  const { confirmedOperationPatch, pendingOperationText } = await clientPieces(liveState);
  const agedAt = Date.now() - 6 * 60 * 1000;

  // (a) 台账查不到该操作且超过 5 分钟 → expired
  liveState.value.pendingOperation = {
    id: "op-old",
    action: "mentor_task_pause",
    taskId: "t1",
    revision: 3,
    at: agedAt,
    status: "pending",
  };
  const missingEntry = confirmedOperationPatch(
    { taskId: "t1", revision: 5, phase: "active" },
    { value: { task: { taskId: "t1", revision: 5, operations: {} } } },
  );
  assert.equal(missingEntry?.pendingOperation?.status, "expired");
  assert.equal(missingEntry.pendingOperation.expiredBy, "operation-ledger");
  liveState.value.pendingOperation = missingEntry.pendingOperation;
  let text = pendingOperationText(liveState.value);
  assert.match(text, /操作台账已过期，无法确认结果/);
  assert.match(text, /已恢复任务列表/);

  // (b) 台账仍 pending 但超过 5 分钟 → 同样 expired
  liveState.value.pendingOperation = { ...missingEntry.pendingOperation, status: "pending" };
  const staleEntry = confirmedOperationPatch(
    { taskId: "t1", revision: 5, phase: "active" },
    { value: { task: { taskId: "t1", revision: 5, operations: { "op-old": { action: "mentor_task_pause", taskId: "t1", status: "pending", resultRevision: null } } } } },
  );
  assert.equal(staleEntry?.pendingOperation?.status, "expired");

  // (c) refreshLive：过期终态写入后任务列表照常恢复（不被隐藏/清空）
  const refreshState = {
    value: {
      pendingOperation: {
        id: "op-aged",
        action: "mentor_task_pause",
        taskId: "t1",
        revision: 2,
        at: agedAt,
        status: "pending",
      },
      task: { taskId: "t1", revision: 2, phase: "active" },
      tasks: [{ taskId: "t1" }, { taskId: "t2" }],
      loaded: true,
      error: null,
      undoArchive: null,
    },
    listeners: new Set(),
    ctx: {},
    pending: null,
    epoch: 0,
    stopped: false,
    taskId: "t1",
    timer: null,
  };
  const { confirmedOperationPatch: refreshConfirmed, isTaskNotFoundError } = await clientPieces(refreshState);
  const { calls } = await driveRefresh({
    liveState: refreshState,
    responses: [{
      ok: true,
      value: {
        task: { taskId: "t1", revision: 3, phase: "active" },
        tasks: [{ taskId: "t1" }, { taskId: "t2" }],
      },
    }],
    confirmedOperationPatch: refreshConfirmed,
    isTaskNotFoundError,
  });
  assert.equal(calls[0].operationId, "op-aged", "pending 期间按 operationId 查询台账");
  assert.equal(refreshState.value.pendingOperation.status, "expired");
  assert.deepEqual(refreshState.value.tasks.map((task) => task.taskId), ["t1", "t2"], "任务列表必须恢复展示");
  assert.equal(refreshState.value.task?.taskId, "t1");
});

/* ------------------------------------------------------------------ *
 * RB-04c (goal-4) 客户端终态：missing（任务查无此任务）
 * ------------------------------------------------------------------ */
test("RB-04c (goal-4) 操作进行中任务被删除（查无此任务）→ 终态 missing 提示、列表恢复且不再滞留 pending", async (t) => {
  await tempRoot(t, "rb04c");
  const liveState = {
    value: {
      pendingOperation: {
        id: "op-missing",
        action: "mentor_task_pause",
        taskId: "A",
        revision: 1,
        at: Date.now(),
        status: "pending",
      },
      task: null,
      tasks: [{ taskId: "A", id: "A" }, { taskId: "B", id: "B" }],
      loaded: true,
      error: null,
      undoArchive: null,
    },
    listeners: new Set(),
    ctx: {},
    pending: null,
    epoch: 0,
    stopped: false,
    taskId: null,
    timer: null,
  };
  const {
    isTaskNotFoundError,
    confirmedOperationPatch,
    pendingOperationText,
  } = await clientPieces(liveState);
  const { calls } = await driveRefresh({
    liveState,
    responses: [
      { ok: false, error: { code: "E_TASK_NOT_FOUND", message: "任务不存在或尚未加载，请刷新任务列表" } },
      { ok: true, value: { task: { taskId: "B", id: "B", revision: 1 }, tasks: [{ taskId: "B", id: "B" }] } },
    ],
    confirmedOperationPatch,
    isTaskNotFoundError,
  });
  assert.equal(liveState.taskId, null, "失效选择必须清空 taskId");
  assert.equal(calls[0].taskId, "A", "pending.taskId 作为临时选择查询一次");
  assert.equal(calls[0].operationId, "op-missing");
  assert.equal(calls.length, 2, "清空后立刻重取当前会话任务列表");
  assert.equal(calls[1].taskId, undefined, "pending.taskId 不得被补回下一轮查询");
  assert.equal(calls[1].operationId, undefined, "终态后不再按 operationId 轮询");
  assert.equal(liveState.value.pendingOperation.status, "missing");
  assert.equal(liveState.value.pendingOperation.missingTaskId, "A");
  assert.equal(liveState.value.pendingOperation.missingBy, "task-not-found");
  assert.equal(liveState.value.task?.taskId, "B");
  assert.deepEqual(liveState.value.tasks.map((task) => task.taskId), ["B"], "任务列表恢复且剔除已消失任务");
  const text = pendingOperationText(liveState.value);
  assert.match(text, /目标任务已不存在或已切换/);
  assert.match(text, /已恢复任务列表/);
  assert.ok(text.includes("op-missing"), `提示应带操作 ID：${text}`);
});

/* ------------------------------------------------------------------ *
 * RB-05 (goal-5) 台账写失败暴露 + drain 等待 operations 队列
 * ------------------------------------------------------------------ */
test("RB-05 (goal-5) operations.json 写失败暴露且不静默；drain() 等待 operations 队列慢写完成后才返回", async (t) => {
  const root = await tempRoot(t, "rb05");
  const stateDir = path.join(root, "state");
  await fs.mkdir(stateDir);
  const cs = await createSessionStores(createStore, { stateDir });
  const store = await cs.forSession("session-F");
  const task = baseTask("rb05-task", "session-F", { revision: 1 });
  store.set(task);
  await store.flushStrict();
  const opsFile = path.join(stateDir, "sessions", sessionKey("session-F"), "operations.json");
  await fs.mkdir(opsFile, { recursive: true }); // 重命名目标变成目录 → 写盘必然失败

  markOperationStart(store, { operationId: "op-fail", action: "mentor_task_pause", taskId: "rb05-task" });
  await cs.drain();

  const persistError = store.get()?.lastPersistError;
  assert.equal(persistError?.kind, "operations", "lastPersistError 必须标出 operations 来源");
  assert.match(String(persistError?.message ?? ""), /操作台账保存失败/);
  const row = cs.summaries().find((entry) => entry.taskId === "rb05-task");
  assert.ok(row, "任务摘要应包含该任务");
  assert.ok(row.operationsPersistError, "summaries 必须暴露 operationsPersistError");
  assert.equal(row.operationsPersistError.file, opsFile);
  assert.ok(typeof row.operationsPersistError.message === "string" && row.operationsPersistError.message.length > 0);
  assert.equal(row.operations?.["op-fail"]?.status, "pending", "写盘失败不改变台账里的操作状态");

  // 修复写盘目标后，下一次写成功会清除失败标记并真正落盘
  await fs.rm(opsFile, { recursive: true, force: true });
  finishOperation(store, { operationId: "op-fail", status: "done", resultRevision: 1 });
  await cs.drain();
  assert.equal(store.get()?.lastPersistError, undefined, "成功写盘后清除 operations 失败标记");
  assert.equal(cs.summaries().find((entry) => entry.taskId === "rb05-task")?.operationsPersistError, undefined);
  const saved = JSON.parse(await fs.readFile(opsFile, "utf8"));
  assert.equal(saved.operations["op-fail"].status, "done");
  await cs.close();

  // drain() 必须等待 operations 队列：用可控异步把 operations.json 的 rename 卡住
  const slowStateDir = path.join(root, "slow-state");
  await fs.mkdir(slowStateDir);
  const csSlow = await createSessionStores(createStore, { stateDir: slowStateDir });
  const storeSlow = await csSlow.forSession("session-S");
  const slowTask = baseTask("rb05-slow", "session-S", { revision: 1 });
  storeSlow.set(slowTask);
  await storeSlow.flushStrict();
  const slowOpsFile = path.join(slowStateDir, "sessions", sessionKey("session-S"), "operations.json");
  const entered = deferred();
  const release = deferred();
  const origRename = fsp.rename;
  fsp.rename = async (from, to) => {
    if (typeof to === "string" && path.resolve(to).toLowerCase() === path.resolve(slowOpsFile).toLowerCase()) {
      entered.resolve();
      await release.promise;
    }
    return origRename(from, to);
  };
  try {
    markOperationStart(storeSlow, { operationId: "op-slow", action: "mentor_task_pause", taskId: "rb05-slow" });
    await entered.promise;
    let drained = false;
    const drainPromise = csSlow.drain().then(() => { drained = true; });
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(drained, false, "operations.json 慢写未完成时 drain() 不得返回");
    release.resolve();
    await drainPromise;
    assert.equal(drained, true);
    const written = JSON.parse(await fs.readFile(slowOpsFile, "utf8"));
    assert.equal(written.operations["op-slow"].status, "pending");
    assert.equal(written.operations["op-slow"].taskId, "rb05-slow");
  } finally {
    fsp.rename = origRename;
  }
  await csSlow.close();
});

/* ------------------------------------------------------------------ *
 * RB-06 (goal-6) 去重归档名唯一（含会话摘要+内容摘要）
 * ------------------------------------------------------------------ */
test("RB-06 (goal-6) 同版本不同内容/不同源会话的多个去重归档都保留，文件名含会话摘要与内容摘要", async (t) => {
  const root = await tempRoot(t, "rb06");
  const ws = path.join(root, "ws");
  const stateDir = path.join(root, "state");
  await fs.mkdir(ws);
  await fs.mkdir(stateDir);
  const taskId = "rb06-dup";
  const makeDupTask = (session, updatedAt) => ({
    id: taskId,
    mainSessionId: session,
    workspaceRoot: ws,
    objective: "dup",
    phase: "active",
    revision: 3,
    enabled: true,
    planVersion: 1,
    approvedPlanVersion: 1,
    stages: [],
    criteria: [],
    nodeRuns: [{ stageId: "s1", attempt: 1, status: "pending", marker: session }],
    findings: [],
    reviews: [],
    ownershipGeneration: 1,
    updatedAt,
  });
  const tasks = {
    "session-A": makeDupTask("session-A", 1000),
    "session-B": makeDupTask("session-B", 2000),
    "session-C": makeDupTask("session-C", 3000),
  };
  for (const [session, task] of Object.entries(tasks)) {
    await writeSessionState(stateDir, session, task);
  }
  const cs = await createSessionStores(createStore, { stateDir });
  const owners = cs.all().filter((s) => s.get()?.id === taskId);
  assert.equal(owners.length, 1, "重启去重后同 task.id 只保留一份");
  assert.equal(owners[0].get().mainSessionId, "session-C", "保留 rank 最新的副本");
  assert.equal(owners[0].get().nodeRuns[0].marker, "session-C");

  const dupDir = path.join(stateDir, "history", "duplicates");
  const names = (await fs.readdir(dupDir)).filter((name) => name.endsWith(".json"));
  assert.equal(names.length, 2, `同版本不同内容的两个旧副本都应保留：${JSON.stringify(names)}`);
  for (const session of ["session-A", "session-B"]) {
    const sessionTag = createHash("sha256").update(session).digest("hex").slice(0, 8);
    const contentTag = taskContentDigest(tasks[session]).slice(0, 16);
    const expected = `${sha256(taskId)}.restart-dedupe-g1-r3.s${sessionTag}.d${contentTag}.json`;
    assert.ok(
      names.includes(expected),
      `归档文件名必须含会话+内容摘要：期望 ${expected}，实际 ${JSON.stringify(names)}`,
    );
    const archived = JSON.parse(await fs.readFile(path.join(dupDir, expected), "utf8"));
    assert.equal(archived.id, taskId);
    assert.equal(archived.mainSessionId, session);
    assert.equal(archived.revision, 3);
    assert.equal(archived.ownershipGeneration, 1);
    assert.equal(archived.nodeRuns[0].marker, session, "两个归档各自保留不同内容");
    assert.ok(Array.isArray(archived.stages) && Array.isArray(archived.criteria), "归档副本保持可恢复任务形状");
  }
  const nameA = names.find((name) => name.includes(`.s${createHash("sha256").update("session-A").digest("hex").slice(0, 8)}.`));
  const nameB = names.find((name) => name.includes(`.s${createHash("sha256").update("session-B").digest("hex").slice(0, 8)}.`));
  assert.ok(nameA && nameB && nameA !== nameB, "两个归档文件必须各自独立，不得互相覆盖");
  await cs.close();
});

/* ------------------------------------------------------------------ *
 * RB-07 (goal-7) 摘要与差异快照同源
 * ------------------------------------------------------------------ */
test("RB-07 (goal-7) 摘要与差异快照两次读取不一致作废重采；连续 3 次仍不一致以 E_PRECHECK_FAILED（snapshotDigestMismatch）拦截", async (t) => {
  const root = await tempRoot(t, "rb07");

  // 单元：computeSnapshotBoundFileDigests 稳定 / 摘要漂移 / 快照身份漂移
  const stateDir = path.join(root, "state");
  await fs.mkdir(stateDir);
  const unitWs = path.join(root, "unit-ws");
  await fs.mkdir(unitWs);
  await fs.writeFile(path.join(unitWs, "a.txt"), "v1\n", "utf8");
  const stableSnap = await captureWorkspaceSnapshot({ workspaceRoot: unitWs, stateDir, taskId: "rb07-unit", saveBlobs: true });
  const okBound = await computeSnapshotBoundFileDigests({
    workspaceRoot: unitWs,
    entries: ["a.txt"],
    snapshot: stableSnap,
    recaptureSnapshot: () => captureWorkspaceSnapshot({ workspaceRoot: unitWs, stateDir, taskId: "rb07-unit", saveBlobs: true }),
  });
  assert.equal(okBound.ok, true, okBound.reason);
  assert.equal(okBound.digests["a.txt"], sha256("v1\n"));
  assert.equal(okBound.snapshotKey, reviewedSnapshotIdentityKey(stableSnap));

  const digestWs = path.join(root, "digest-ws");
  await fs.mkdir(digestWs);
  await fs.writeFile(path.join(digestWs, "a.txt"), "v1\n", "utf8");
  const digestSnap = await captureWorkspaceSnapshot({ workspaceRoot: digestWs, stateDir, taskId: "rb07-digest", saveBlobs: true });
  const digestBound = await computeSnapshotBoundFileDigests({
    workspaceRoot: digestWs,
    entries: ["a.txt"],
    snapshot: digestSnap,
    recaptureSnapshot: async () => {
      await fs.writeFile(path.join(digestWs, "a.txt"), "v2\n", "utf8");
      return digestSnap;
    },
  });
  assert.equal(digestBound.ok, false);
  assert.equal(digestBound.reason, "digest-changed-during-snapshot-verify");

  const snapWs = path.join(root, "snapshot-ws");
  await fs.mkdir(snapWs);
  await fs.writeFile(path.join(snapWs, "a.txt"), "v1\n", "utf8");
  const snapBefore = await captureWorkspaceSnapshot({ workspaceRoot: snapWs, stateDir, taskId: "rb07-snap", saveBlobs: true });
  const snapBound = await computeSnapshotBoundFileDigests({
    workspaceRoot: snapWs,
    entries: ["a.txt"],
    snapshot: snapBefore,
    recaptureSnapshot: async () => {
      await fs.writeFile(path.join(snapWs, "a.txt"), "v2\n", "utf8");
      return captureWorkspaceSnapshot({ workspaceRoot: snapWs, stateDir, taskId: "rb07-snap", saveBlobs: true });
    },
  });
  assert.equal(snapBound.ok, false);
  assert.equal(snapBound.reason, "snapshot-changed-during-digest-capture");

  // 阶段门禁：用可切换的 workspaceRoot getter 精确控制「重采快照读到的目录」
  const makeGateFixture = async (label, switchOnAccess) => {
    const dir = path.join(root, label);
    const ws1 = path.join(dir, "ws1");
    const ws2 = path.join(dir, "ws2");
    const gateState = path.join(dir, "state");
    const taskId = `${label}-task`;
    await fs.mkdir(ws1, { recursive: true });
    await fs.mkdir(ws2, { recursive: true });
    await fs.mkdir(gateState, { recursive: true });
    await fs.writeFile(path.join(ws1, "a.txt"), "base\n", "utf8");
    const baseline = await captureWorkspaceSnapshot({ workspaceRoot: ws1, stateDir: gateState, taskId, saveBlobs: true });
    await fs.writeFile(path.join(ws1, "a.txt"), "changed-v1\n", "utf8");
    await fs.writeFile(path.join(ws2, "a.txt"), "changed-v2\n", "utf8");
    let accesses = 0;
    const task = {
      id: taskId,
      objective: "verify",
      phase: "active",
      revision: 1,
      enabled: true,
      planVersion: 1,
      approvedPlanVersion: 1,
      stages: [{ id: "s1", criterionIds: ["c1"], writePaths: ["a.txt"] }],
      criteria: [{ id: "c1", text: "ok" }],
      nodeRuns: [{ stageId: "s1", attempt: 1, status: "pending" }],
      stageCheckpoints: { s1: baseline },
      findings: [],
      reviews: [],
    };
    Object.defineProperty(task, "workspaceRoot", {
      enumerable: true,
      configurable: true,
      get() {
        accesses += 1;
        return switchOnAccess(accesses) ? ws2 : ws1;
      },
    });
    const store = {
      get: () => task,
      set: (next) => {
        for (const [key, value] of Object.entries(next ?? {})) {
          if (key !== "workspaceRoot") task[key] = value;
        }
        return next;
      },
      settings: { stateDir: gateState, enablePrechecks: false, enableTamperScan: false },
    };
    return {
      gate: (args) => runStagePreGate({ store, task, args, human: false, cfg: { stateDir: gateState } }),
      task,
      accesses: () => accesses,
    };
  };

  // (a) 第一次重采不一致 → 作废重采，第二次一致 → 正常产出 diff 与绑定快照身份
  const retryFix = await makeGateFixture("gate-retry", (n) => n === 4);
  const gateRes = await retryFix.gate({ stageId: "s1", attempt: 1 });
  const hostDiff = gateRes.hostDiffResult;
  assert.ok(hostDiff?.ok, hostDiff?.reason ?? "gate 应重采成功");
  assert.equal(hostDiff.reviewedFileDigests["a.txt"], sha256("changed-v1\n"));
  assert.equal(hostDiff.reviewedDigestsSnapshotKey, reviewedSnapshotIdentityKey(hostDiff.currentSnapshot));
  assert.ok(hostDiff.reviewedDigestsSnapshotKey.startsWith("manifest:"), hostDiff.reviewedDigestsSnapshotKey);
  const auditEntry = buildStageAuditEntry({ hostDiffResult: hostDiff, stageDef: retryFix.task.stages[0] });
  assert.equal(auditEntry.reviewedDigestsSnapshotKey, hostDiff.reviewedDigestsSnapshotKey, "审计字段 reviewedDigestsSnapshotKey 必须落库");
  assert.equal(auditEntry.reviewedFileDigests["a.txt"], sha256("changed-v1\n"));
  assert.equal(retryFix.accesses(), 6, "第 1 次重采不一致作废、第 2 次一致才产出 diff");

  // (b) 连续 3 次重采都不一致 → E_PRECHECK_FAILED 且 details.snapshotDigestMismatch=true、attempts 有 3 条
  const failThree = await makeGateFixture("gate-fail", (n) => n >= 4 && n % 2 === 0);
  const err = await failThree.gate({ stageId: "s1", attempt: 1 }).then(() => null, (e) => e);
  assert.ok(err, "连续 3 次不一致必须拦截上报");
  assert.equal(err.code, "E_PRECHECK_FAILED");
  assert.equal(err.details?.snapshotDigestMismatch, true);
  assert.equal(err.details?.stageId, "s1");
  assert.equal(Array.isArray(err.details?.attempts), true);
  assert.equal(err.details.attempts.length, 3, "重采次数应为 3");
  assert.ok(
    err.details.attempts.every((attempt) => attempt.reason === "snapshot-changed-during-digest-capture"),
    JSON.stringify(err.details.attempts),
  );
  assert.equal(failThree.accesses(), 8, "3 次尝试各自读取 digest 目录与重采目录");
});
