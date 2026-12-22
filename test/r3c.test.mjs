// R3b 独立复核 5 项残余修复的行为级回归断言（RC-01..RC-05，拆成 8 个 test）。
// 覆盖：P1-1 启动去重保留受保护源、P1-2 最终 CAS 与日志窗口、P1-3 持久化失败 RPC 返回失败、
//       P2-4 台账 mismatch 终态、P2-5 prepared 恢复不盲回滚。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { readdirSync } from "node:fs";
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
import { createMemoryStore, getOperationRecord, isOperationActive } from "../src/tools/handlers.js";
import { writeState } from "../src/persist/store.js";

const sessionKey = (sessionId) =>
  createHash("sha256").update(String(sessionId)).digest("hex").slice(0, 32);

async function tempRoot(t, label) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `mentor-r3c-${label}-`));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }));
  return root;
}

function baseTask(id, session, overrides = {}) {
  return {
    id,
    mainSessionId: session,
    workspaceRoot: "",
    objective: "r3c",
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

/** 客户端源码片段：与 r3b/review3 相同的片段装配方式，用于行为断言客户端纯函数。 */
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

/** 接班夹具（同 r3b）：A 会话持有任务，B 为接班目标，stateDir 独立。 */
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

/** 启动恢复夹具：按日志参数写入源/目标会话状态，再跑一次 createSessionStores。 */
async function handoffRecoveryFixture(t, label, options) {
  const root = await tempRoot(t, label);
  const ws = path.join(root, "ws");
  const stateDir = path.join(root, "state");
  await fs.mkdir(ws);
  await fs.mkdir(stateDir);
  const {
    taskId,
    stage,
    sourceTask,
    targetTask,
    generation,
    stateDigest,
    targetCopyId,
    sourceGeneration,
    sourceStateDigest,
    targetSessionId = "session-B",
    priorTarget = null,
  } = options;
  await writeSessionState(stateDir, "session-A", sourceTask);
  if (targetTask) await writeSessionState(stateDir, targetSessionId, targetTask);
  const written = await writeHandoffJournal(stateDir, {
    sourceSessionId: "session-A",
    taskId,
    generation,
    stateDigest,
    targetCopyId,
    stage,
    sourceGeneration,
    sourceStateDigest,
    targetSessionId,
    priorTarget,
    reason: "passport-takeover",
  });
  assert.ok(written.ok, written.error?.message);
  return { root, ws, stateDir, taskId, journalKey: written.key };
}

/* ------------------------------------------------------------------ *
 * RC-01 (goal-1) committed 补释放被拒后，普通去重保留被保护源副本
 * ------------------------------------------------------------------ */
test("RC-01 (goal-1) committed 补释放被拒（源已推进）→ 启动去重不移除源副本，owners 保留、源 revision 不变、dedupePreserved 标记且二次启动幂等", async (t) => {
  const root = await tempRoot(t, "rc01");
  const ws = path.join(root, "ws");
  const stateDir = path.join(root, "state");
  await fs.mkdir(ws);
  await fs.mkdir(stateDir);
  const taskId = "rc01-task";

  // 日志记录源 v1；实际源已被推进到 v2（重启补释放会被 owner-state-changed 拒绝）
  const sourceAtJournal = baseTask(taskId, "session-A", {
    workspaceRoot: ws,
    revision: 1,
    ownershipGeneration: 1,
    updatedAt: 100,
  });
  const sourceAdvanced = {
    ...sourceAtJournal,
    revision: 2,
    updatedAt: 300,
    nodeRuns: [{ stageId: "s1", attempt: 1, status: "pending" }],
  };
  const targetCopy = baseTask(taskId, "session-B", {
    workspaceRoot: ws,
    revision: 2,
    ownershipGeneration: 2,
    updatedAt: 200,
    passportImportTxn: "rc01-copy",
    passportImportedAt: 150,
  });
  await writeSessionState(stateDir, "session-A", sourceAdvanced);
  await writeSessionState(stateDir, "session-B", targetCopy);
  const written = await writeHandoffJournal(stateDir, {
    sourceSessionId: "session-A",
    taskId,
    generation: 2,
    stateDigest: taskContentDigest(targetCopy),
    targetCopyId: "rc01-copy",
    stage: "committed",
    sourceGeneration: 1,
    sourceStateDigest: taskContentDigest(sourceAtJournal),
    targetSessionId: "session-B",
    priorTarget: null,
    reason: "passport-takeover",
  });
  assert.ok(written.ok, written.error?.message);

  const sourceFile = path.join(stateDir, "sessions", sessionKey("session-A"), "mentor-task.json");
  const cs = await createSessionStores(createStore, { stateDir });

  const owners = cs.all().filter((s) => s.get()?.id === taskId);
  assert.equal(owners.length, 2, "受交接日志保护的源副本不得被普通去重移除（两份都在）");
  assert.deepEqual(
    owners.map((s) => s.get().mainSessionId).sort(),
    ["session-A", "session-B"],
    "owners 必须保留源与目标两个会话",
  );
  const sourceStore = owners.find((s) => s.get().mainSessionId === "session-A");
  const targetStore = owners.find((s) => s.get().mainSessionId === "session-B");
  assert.equal(sourceStore.get().revision, 2, "源保持推进后的 revision 不变");
  assert.equal(targetStore.get().revision, 2);
  assert.equal(targetStore.get().ownershipGeneration, 2);
  const onDisk = JSON.parse(await fs.readFile(sourceFile, "utf8"));
  assert.equal(onDisk.mainSessionId, "session-A", "源磁盘文件必须保留");
  assert.equal(onDisk.revision, 2);

  let journal = await journalFor(stateDir, taskId);
  assert.equal(journal?.stage, "committed", "补释放被拒时日志必须保持 committed 供下次启动重试");
  assert.equal(journal?.dedupePreserved, true, "命中保护时必须写 dedupePreserved 标记");
  assert.equal(journal?.dedupePreservedSessionId, "session-A");
  assert.ok(Number.isFinite(journal?.dedupePreservedAt), "dedupePreservedAt 必须是时间戳数字");
  assert.equal(journal?.sourceReleaseReason, "owner-state-changed", "拒因应记录 owner-state-changed");
  await cs.close();

  // 二次启动：同样保留源与目标，结果幂等
  const cs2 = await createSessionStores(createStore, { stateDir });
  const owners2 = cs2.all().filter((s) => s.get()?.id === taskId);
  assert.equal(owners2.length, 2, "二次启动仍保留两份副本");
  assert.deepEqual(
    owners2.map((s) => s.get().mainSessionId).sort(),
    ["session-A", "session-B"],
  );
  assert.equal(
    owners2.find((s) => s.get().mainSessionId === "session-A").get().revision,
    2,
    "二次启动源版本不变",
  );
  journal = await journalFor(stateDir, taskId);
  assert.equal(journal?.stage, "committed");
  assert.equal(journal?.dedupePreserved, true);
  assert.equal(JSON.parse(await fs.readFile(sourceFile, "utf8")).revision, 2, "二次启动源磁盘文件仍在");
  await cs2.close();
});

/* ------------------------------------------------------------------ *
 * RC-02 (goal-2) 日志写入窗口内目标并发推进 → 最终 CAS 拒绝
 * ------------------------------------------------------------------ */
test("RC-02 (goal-2) 日志写入窗口注入目标并发推进 → 最终 CAS 拒绝（target-changed），日志 aborted，目标保持并发写入，最终检查到 set 无 await", async (t) => {
  const f = await takeoverFixture(t, "rc02", "rc02-task");
  const handoffsDir = path.join(f.stateDir, "handoffs");
  const rawGet = f.b.get;
  let injected = null;

  // 在「交接日志已落盘」这一窗口注入另一路并发写入（目标任务被切换为新任务）。
  // 被注入的 get 只在日志写入完成之后才首次命中，对应 task-passport 最终 CAS 的 commitBase 读取。
  f.b.get = () => {
    if (!injected) {
      let hasJournal = false;
      try {
        hasJournal = readdirSync(handoffsDir).some((name) => name.endsWith(".json"));
      } catch {}
      if (hasJournal) {
        injected = baseTask("rc02-concurrent", "session-B", {
          workspaceRoot: f.ws,
          revision: 7,
          ownershipGeneration: 5,
          updatedAt: 500,
        });
        f.b.set(injected);
      }
    }
    return rawGet();
  };

  const res = await f.load();
  assert.ok(injected, "注入点必须命中：日志写入窗口内目标被并发推进");
  assert.equal(res.ok, false, res.message);
  assert.equal(res.reason, "target-changed", JSON.stringify({ reason: res.reason, message: res.message }));
  assert.equal(res.handoffJournal?.journaled, true);
  assert.equal(res.handoffJournal?.stage, "aborted", "冲突必须撤销交接日志");
  assert.equal(res.handoffJournal?.sourceRetained, true);
  assert.equal(res.ownershipTakeover?.journaled, true);

  const journal = await journalFor(f.stateDir, "rc02-task");
  assert.equal(journal?.stage, "aborted");
  assert.equal(journal?.recoveredBy, "import-commit-conflict");

  // 目标保持并发写入，导入结果不得覆盖
  assert.equal(f.b.get()?.id, "rc02-concurrent", "目标保持并发写入");
  assert.equal(f.b.get()?.revision, 7);
  assert.equal(f.b.get()?.passportImportTxn, undefined, "导入结果不得写入目标");
  await f.b.flushStrict();
  const targetDisk = JSON.parse(
    await fs.readFile(path.join(f.stateDir, "sessions", sessionKey("session-B"), "mentor-task.json"), "utf8"),
  );
  assert.equal(targetDisk.id, "rc02-concurrent", "并发写入必须持久化保留");
  assert.equal(targetDisk.passportImportTxn, undefined);
  // 源归属尚未释放
  assert.equal(f.a.get()?.id, "rc02-task");
  assert.equal(f.a.get()?.mainSessionId, "session-A");
  await f.cs.close();

  // 静态断言：最终版本复核到 set 之间无 await（并发窗口已封闭），且顺序正确
  const source = await fs.readFile(new URL("../src/runtime/task-passport.js", import.meta.url), "utf8");
  const finalCheckAt = source.indexOf("const commitBase = targetStore.get();");
  const setAt = source.indexOf("targetStore.set(importedTask", finalCheckAt);
  assert.ok(finalCheckAt > 0 && setAt > finalCheckAt, "最终 CAS 检查与 targetStore.set 必须存在");
  const casWindow = source.slice(finalCheckAt, setAt);
  assert.equal(/\bawait\b/.test(casWindow), false, "最终版本检查到 set 之间不得有 await");
  assert.match(casWindow, /versionConflict\(commitBase, existingSnapshot\)/, "最终 CAS 必须复检目标版本");
  assert.match(casWindow, /listOtherOwners\(\)/, "最终 CAS 必须复检同 ID 归属");
  const journalWriteAt = source.indexOf("await writeHandoffJournal(stateDir");
  assert.ok(journalWriteAt > 0 && journalWriteAt < finalCheckAt, "最终 CAS 必须发生在交接日志写入之后");
  const finalizeAt = source.indexOf("const finalizeCommitConflict");
  const finalizeEnd = source.indexOf("const finalizeOwnerConflict", finalizeAt);
  assert.match(
    source.slice(finalizeAt, finalizeEnd),
    /abortHandoffJournals\("import-commit-conflict"\)/,
    "冲突分支必须撤销交接日志",
  );
});

/* ------------------------------------------------------------------ *
 * RC-03 (goal-3) 持久化失败 RPC 返回 E_PERSIST_FAILED
 * ------------------------------------------------------------------ */
test("RC-03 (goal-3) 面板命令 flush 抛错 → RPC 返回 E_PERSIST_FAILED 且台账 failed（含持久化失败）；正常路径 done", async (t) => {
  await tempRoot(t, "rc03");
  const store = createMemoryStore(baseTask("rc03-task", "session-rc03", { revision: 2 }));
  store.flushStrict = async () => { throw new Error("disk full"); };
  const dispatch = async () => ({ ok: true, value: { paused: true } });

  const failed = await dispatchCommand(store, {
    action: "mentor_task_pause",
    params: { taskId: "rc03-task", revision: 2, operationId: "op-persist-fail" },
  }, dispatch);
  assert.equal(failed.ok, false, "持久化失败不得把成功结果返回给调用方");
  assert.equal(failed.error?.code, "E_PERSIST_FAILED");
  assert.match(String(failed.error?.message ?? ""), /状态持久化失败/);
  assert.equal(failed.error?.details?.operationId, "op-persist-fail");
  assert.match(String(failed.error?.details?.cause ?? ""), /disk full/);
  assert.equal(failed.value, undefined, "失败信封不得携带 value");
  const rec = getOperationRecord(store, "op-persist-fail");
  assert.equal(rec?.status, "failed", "持久化失败必须让台账结算为 failed");
  assert.match(String(rec?.error ?? ""), /状态持久化失败/, "台账 error 必须含持久化失败");
  assert.match(String(rec?.error ?? ""), /disk full/);
  assert.equal(rec?.action, "mentor_task_pause");
  assert.equal(rec?.taskId, "rc03-task");
  assert.equal(isOperationActive(store, "op-persist-fail"), false);

  // 正常路径：flush 成功 → done
  const okStore = createMemoryStore(baseTask("rc03-ok", "session-rc03", { revision: 1 }));
  let flushCount = 0;
  okStore.flushStrict = async () => { flushCount += 1; };
  const okRes = await dispatchCommand(okStore, {
    action: "mentor_task_pause",
    params: { taskId: "rc03-ok", revision: 1, operationId: "op-persist-ok" },
  }, async () => ({ ok: true, value: { paused: true, revision: 1 } }));
  assert.equal(okRes.ok, true, JSON.stringify(okRes));
  assert.deepEqual(okRes.value, { paused: true, revision: 1 });
  assert.equal(flushCount, 1, "命令返回前必须等待落盘完成");
  const okRec = getOperationRecord(okStore, "op-persist-ok");
  assert.equal(okRec?.status, "done");
  assert.equal(okRec?.error, undefined);
  assert.equal(okRec?.resultRevision, 1);
  assert.equal(isOperationActive(okStore, "op-persist-ok"), false);
});

/* ------------------------------------------------------------------ *
 * RC-04 (goal-4) 台账 mismatch 终态
 * ------------------------------------------------------------------ */
test("RC-04 (goal-4) 台账 action mismatch / taskId mismatch / 双 mismatch → 立即落 mismatch 终态（含操作 ID 与已恢复任务列表），不滞留 pending，refreshLive 后列表恢复", async (t) => {
  await tempRoot(t, "rc04");
  const liveState = { value: { pendingOperation: null } };
  const { confirmedOperationPatch, pendingOperationText } = await clientPieces(liveState);
  const basePending = () => ({
    id: "op-mm",
    action: "mentor_task_pause",
    taskId: "t1",
    revision: 3,
    at: Date.now(),
    status: "pending",
  });
  const envWith = (entry) => ({
    value: { task: { taskId: "t1", revision: 4, operations: { "op-mm": entry } } },
  });
  const cases = [
    { name: "action mismatch", entry: { action: "mentor_task_clear", taskId: "t1", status: "done", resultRevision: 4 }, field: "action" },
    { name: "taskId mismatch", entry: { action: "mentor_task_pause", taskId: "t2", status: "done", resultRevision: 4 }, field: "taskId" },
    { name: "双 mismatch", entry: { action: "mentor_task_clear", taskId: "t2", status: "done", resultRevision: 4 }, field: "action+taskId" },
  ];
  for (const c of cases) {
    liveState.value.pendingOperation = basePending();
    const patch = confirmedOperationPatch({ taskId: "t1", revision: 4, phase: "active" }, envWith(c.entry));
    assert.ok(patch, `${c.name}: mismatch 必须立即产出终态 patch，不得返回 null 滞留 pending`);
    assert.equal(patch.pendingOperation.status, "mismatch", c.name);
    assert.equal(patch.pendingOperation.mismatchBy, "operation-ledger");
    assert.equal(patch.pendingOperation.mismatchField, c.field);
    assert.equal(patch.pendingOperation.ledgerAction, c.entry.action);
    assert.equal(patch.pendingOperation.ledgerTaskId, c.entry.taskId);
    assert.ok(Number.isFinite(patch.pendingOperation.mismatchAt), `${c.name}: mismatchAt 必须是时间戳`);
    liveState.value.pendingOperation = patch.pendingOperation;
    const text = pendingOperationText(liveState.value);
    assert.match(text, /操作台账记录与本次请求不一致/, c.name);
    assert.ok(text.includes("op-mm"), `${c.name}: 提示应带操作 ID，实际：${text}`);
    assert.match(text, /已恢复任务列表/, c.name);
    assert.equal(liveState.value.pendingOperation.status, "mismatch", `${c.name}: 不得滞留 pending`);
  }

  // refreshLive：mismatch 终态后不再按 operationId 轮询，任务列表照常恢复
  const refreshState = {
    value: {
      pendingOperation: liveState.value.pendingOperation,
      task: { taskId: "t1", revision: 4, phase: "active" },
      tasks: [],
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
        task: { taskId: "t1", revision: 5, phase: "active" },
        tasks: [{ taskId: "t1" }, { taskId: "t2" }],
      },
    }],
    confirmedOperationPatch: refreshConfirmed,
    isTaskNotFoundError,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].operationId, undefined, "mismatch 终态不得继续按 operationId 轮询");
  assert.equal(calls[0].taskId, "t1");
  assert.deepEqual(refreshState.value.tasks.map((row) => row.taskId), ["t1", "t2"], "任务列表必须恢复");
  assert.equal(refreshState.value.task?.taskId, "t1");
  assert.equal(refreshState.value.pendingOperation.status, "mismatch");
});

/* ------------------------------------------------------------------ *
 * RC-05a (goal-5) prepared 目标内容摘要已推进
 * ------------------------------------------------------------------ */
test("RC-05a (goal-5) prepared 恢复目标内容已推进（摘要变化）→ 不回滚，日志 aborted/startup-preserve-advanced（preservedTarget+needsManual），目标保留新进度", async (t) => {
  const taskId = "rc05a-task";
  const sourceTask = baseTask(taskId, "session-A", {
    revision: 1,
    ownershipGeneration: 1,
    updatedAt: 100,
  });
  const targetAtJournal = baseTask(taskId, "session-B", {
    revision: 2,
    ownershipGeneration: 2,
    updatedAt: 200,
    passportImportTxn: "rc05a-copy",
    passportImportedAt: 150,
  });
  const advancedTarget = {
    ...targetAtJournal,
    revision: 3,
    updatedAt: 400,
    nodeRuns: [{ stageId: "s1", attempt: 1, status: "running" }],
  };
  const f = await handoffRecoveryFixture(t, "rc05a", {
    taskId,
    stage: "prepared",
    sourceTask,
    targetTask: advancedTarget,
    generation: 2,
    stateDigest: taskContentDigest(targetAtJournal),
    targetCopyId: "rc05a-copy",
    sourceGeneration: 1,
    sourceStateDigest: taskContentDigest(sourceTask),
  });

  const cs = await createSessionStores(createStore, { stateDir: f.stateDir });
  const journal = await journalFor(f.stateDir, taskId);
  assert.equal(journal?.stage, "aborted");
  assert.equal(journal?.recoveredBy, "startup-preserve-advanced");
  assert.equal(journal?.preservedTarget, true);
  assert.equal(journal?.needsManual, true);
  assert.equal(journal?.expectedStateDigest, taskContentDigest(targetAtJournal));
  assert.equal(journal?.actualStateDigest, taskContentDigest(advancedTarget));
  assert.equal(journal?.expectedGeneration, 2);
  assert.equal(journal?.actualGeneration, 2);

  const owners = cs.all().filter((s) => s.get()?.id === taskId);
  const target = owners.find((s) => s.get().mainSessionId === "session-B");
  assert.ok(target, "目标副本必须保留（绝不回滚）");
  assert.equal(target.get().revision, 3, "目标保留并发推进后的进度");
  assert.deepEqual(target.get().nodeRuns, advancedTarget.nodeRuns);
  const targetDisk = JSON.parse(
    await fs.readFile(path.join(f.stateDir, "sessions", sessionKey("session-B"), "mentor-task.json"), "utf8"),
  );
  assert.equal(targetDisk.revision, 3, "目标磁盘进度保留");
  assert.deepEqual(targetDisk.nodeRuns, advancedTarget.nodeRuns);
  const source = owners.find((s) => s.get().mainSessionId === "session-A");
  assert.ok(source, "源副本受 aborted+preservedTarget 日志保护，不被去重移除");
  assert.equal(source.get().revision, 1);
  assert.equal((await journalFor(f.stateDir, taskId))?.dedupePreserved, true, "保护命中必须写 dedupePreserved");
  await cs.close();
});

/* ------------------------------------------------------------------ *
 * RC-05b (goal-5) prepared 目标代数已推进
 * ------------------------------------------------------------------ */
test("RC-05b (goal-5) prepared 恢复目标代数已推进（同事务但 generation 变化）→ 不回滚，日志 aborted/startup-preserve-advanced，目标保留新代数", async (t) => {
  const taskId = "rc05b-task";
  const sourceTask = baseTask(taskId, "session-A", {
    revision: 1,
    ownershipGeneration: 1,
    updatedAt: 100,
  });
  const targetAtJournal = baseTask(taskId, "session-B", {
    revision: 2,
    ownershipGeneration: 2,
    updatedAt: 200,
    passportImportTxn: "rc05b-copy",
    passportImportedAt: 150,
  });
  const advancedTarget = {
    ...targetAtJournal,
    revision: 3,
    ownershipGeneration: 3,
    updatedAt: 350,
  };
  const f = await handoffRecoveryFixture(t, "rc05b", {
    taskId,
    stage: "prepared",
    sourceTask,
    targetTask: advancedTarget,
    generation: 2,
    stateDigest: taskContentDigest(targetAtJournal),
    targetCopyId: "rc05b-copy",
    sourceGeneration: 1,
    sourceStateDigest: taskContentDigest(sourceTask),
  });

  const cs = await createSessionStores(createStore, { stateDir: f.stateDir });
  const journal = await journalFor(f.stateDir, taskId);
  assert.equal(journal?.stage, "aborted");
  assert.equal(journal?.recoveredBy, "startup-preserve-advanced");
  assert.equal(journal?.preservedTarget, true);
  assert.equal(journal?.needsManual, true);
  assert.equal(journal?.expectedGeneration, 2);
  assert.equal(journal?.actualGeneration, 3);
  assert.equal(journal?.expectedStateDigest, taskContentDigest(targetAtJournal));
  assert.equal(journal?.actualStateDigest, taskContentDigest(advancedTarget));

  const owners = cs.all().filter((s) => s.get()?.id === taskId);
  const target = owners.find((s) => s.get().mainSessionId === "session-B");
  assert.ok(target, "目标副本必须保留（绝不回滚）");
  assert.equal(target.get().ownershipGeneration, 3, "目标保留新代数");
  assert.equal(target.get().revision, 3);
  const targetDisk = JSON.parse(
    await fs.readFile(path.join(f.stateDir, "sessions", sessionKey("session-B"), "mentor-task.json"), "utf8"),
  );
  assert.equal(targetDisk.ownershipGeneration, 3);
  assert.equal(targetDisk.revision, 3);
  assert.ok(owners.find((s) => s.get().mainSessionId === "session-A"), "源副本同样受保护保留");
  await cs.close();
});

/* ------------------------------------------------------------------ *
 * RC-05c (goal-5) 对照：prepared 目标与日志一致仍回滚
 * ------------------------------------------------------------------ */
test("RC-05c (goal-5) 对照：prepared 目标与日志完全一致（同槽+同代数+同摘要）仍回滚目标并 aborted/startup-abort，源保持唯一持有者", async (t) => {
  const taskId = "rc05c-task";
  const sourceTask = baseTask(taskId, "session-A", {
    revision: 1,
    ownershipGeneration: 1,
    updatedAt: 100,
  });
  const targetCopy = baseTask(taskId, "session-B", {
    revision: 2,
    ownershipGeneration: 2,
    updatedAt: 200,
    passportImportTxn: "rc05c-copy",
    passportImportedAt: 150,
  });
  const f = await handoffRecoveryFixture(t, "rc05c", {
    taskId,
    stage: "prepared",
    sourceTask,
    targetTask: targetCopy,
    generation: 2,
    stateDigest: taskContentDigest(targetCopy),
    targetCopyId: "rc05c-copy",
    sourceGeneration: 1,
    sourceStateDigest: taskContentDigest(sourceTask),
  });

  const cs = await createSessionStores(createStore, { stateDir: f.stateDir });
  const journal = await journalFor(f.stateDir, taskId);
  assert.equal(journal?.stage, "aborted");
  assert.equal(journal?.recoveredBy, "startup-abort", "一致目标必须走 prepared 撤销路径");
  assert.equal(Boolean(journal?.preservedTarget), false, "一致目标不得标记 preservedTarget");
  assert.equal(Boolean(journal?.needsManual), false, "一致目标不得标记 needsManual");
  const owners = cs.all().filter((s) => s.get()?.id === taskId);
  assert.equal(owners.length, 1, "目标回滚后只保留源持有者");
  assert.equal(owners[0].get().mainSessionId, "session-A");
  assert.equal(owners[0].get().revision, 1, "源保持原版本");
  const targetFile = path.join(f.stateDir, "sessions", sessionKey("session-B"), "mentor-task.json");
  await assert.rejects(fs.stat(targetFile), (err) => err?.code === "ENOENT", "目标副本必须被回滚删除");
  const sourceFile = path.join(f.stateDir, "sessions", sessionKey("session-A"), "mentor-task.json");
  assert.equal(JSON.parse(await fs.readFile(sourceFile, "utf8")).mainSessionId, "session-A");
  await cs.close();

  // 二次启动幂等：仍是 aborted + 唯一源持有者
  const cs2 = await createSessionStores(createStore, { stateDir: f.stateDir });
  const owners2 = cs2.all().filter((s) => s.get()?.id === taskId);
  assert.deepEqual(owners2.map((s) => s.get().mainSessionId), ["session-A"]);
  assert.equal((await journalFor(f.stateDir, taskId))?.stage, "aborted");
  await cs2.close();
});

/* ------------------------------------------------------------------ *
 * RC-05d (goal-5) 对照：committed 源版本一致仍补释放
 * ------------------------------------------------------------------ */
test("RC-05d (goal-5) 对照：committed 目标副本确认且源版本一致 → 补释放源并 released/startup-complete，目标成唯一持有者", async (t) => {
  const taskId = "rc05d-task";
  const sourceTask = baseTask(taskId, "session-A", {
    revision: 1,
    ownershipGeneration: 1,
    updatedAt: 100,
  });
  const targetCopy = baseTask(taskId, "session-B", {
    revision: 2,
    ownershipGeneration: 2,
    updatedAt: 200,
    passportImportTxn: "rc05d-copy",
    passportImportedAt: 150,
  });
  const f = await handoffRecoveryFixture(t, "rc05d", {
    taskId,
    stage: "committed",
    sourceTask,
    targetTask: targetCopy,
    generation: 2,
    stateDigest: taskContentDigest(targetCopy),
    targetCopyId: "rc05d-copy",
    sourceGeneration: 1,
    sourceStateDigest: taskContentDigest(sourceTask),
  });

  const cs = await createSessionStores(createStore, { stateDir: f.stateDir });
  const journal = await journalFor(f.stateDir, taskId);
  assert.equal(journal?.stage, "released");
  assert.equal(journal?.recoveredBy, "startup-complete");
  const owners = cs.all().filter((s) => s.get()?.id === taskId);
  assert.equal(owners.length, 1, "committed 完成后只剩目标持有者");
  assert.equal(owners[0].get().mainSessionId, "session-B");
  assert.equal(owners[0].get().ownershipGeneration, 2);
  const sourceFile = path.join(f.stateDir, "sessions", sessionKey("session-A"), "mentor-task.json");
  await assert.rejects(fs.stat(sourceFile), (err) => err?.code === "ENOENT", "源归属已补释放");
  const targetFile = path.join(f.stateDir, "sessions", sessionKey("session-B"), "mentor-task.json");
  assert.equal(JSON.parse(await fs.readFile(targetFile, "utf8")).mainSessionId, "session-B");
  await cs.close();
});
