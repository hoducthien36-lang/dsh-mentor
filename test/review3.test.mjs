// 全链路复核（2026-12-15）13 项修复的 R3-01..R3-13 行为级回归断言。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { runInNewContext } from "node:vm";

import { exportTaskPassport, importTaskPassport } from "../src/runtime/task-passport.js";
import { createSessionStores } from "../src/runtime/session-stores.js";
import { createStore, createPersistentStore } from "../src/adapter/store-factory.js";
import {
  createMemoryStore,
  taskRestoreDigest,
  activeExclusiveTaskOp,
  delegateNodes,
  planSubmit,
  taskClear,
} from "../src/tools/handlers.js";
import {
  cancelMentorRuntime,
  ownMentorRun,
  releaseMentorRun,
  mentorRuntimeOwners,
} from "../src/adapter/worker-runtime.js";
import { captureWorkspaceSnapshot, computeStageDiffAudit } from "../src/runtime/workspace-diff.js";
import { createAdminActions } from "../src/adapter/admin-actions.js";
import { runStagePreGate, successorCheckpoints } from "../src/adapter/stage-pipeline.js";
import { findInterStageUnreviewedFiles } from "../src/runtime/checkpoints.js";
import { writeState } from "../src/persist/store.js";

const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");

async function tempRoot(t, label) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `mentor-r3-${label}-`));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }));
  return root;
}

async function setup(t, overrides = {}) {
  const root = await tempRoot(t, "base");
  const ws = path.join(root, "ws");
  const stateDir = path.join(root, "state");
  await fs.mkdir(ws);
  await fs.mkdir(stateDir);
  const task = {
    id: "r3",
    workspaceRoot: ws,
    objective: "verify",
    phase: "active",
    revision: 1,
    enabled: true,
    planVersion: 1,
    approvedPlanVersion: 1,
    stages: [],
    criteria: [],
    nodeRuns: [],
    ...overrides,
  };
  const store = createMemoryStore(task);
  store.settings = { stateDir };
  const snapshot = () => captureWorkspaceSnapshot({ workspaceRoot: ws, stateDir, taskId: task.id, saveBlobs: true });
  const write = (name, value) => fs.writeFile(path.join(ws, name), value);
  const pack = async () => {
    const out = await exportTaskPassport({ task: store.get(), stateDir });
    assert.ok(out.ok, out.message);
    return out.passport;
  };
  const load = (passport, extra = {}) => importTaskPassport({
    workspaceRoot: ws,
    stateDir,
    passport,
    targetStore: store,
    targetSessionId: "dest",
    ...extra,
  });
  return { root, ws, stateDir, task, store, snapshot, write, pack, load };
}

async function clientFragment(file, startMarker, endMarker, name, sandbox = {}) {
  const text = await fs.readFile(new URL(`../src/client/${file}`, import.meta.url), "utf8");
  const i = text.indexOf(startMarker);
  const j = text.indexOf(endMarker, i + startMarker.length);
  assert.ok(i >= 0 && j > i, `${file}: fragment markers not found`);
  return runInNewContext(text.slice(i, j) + `\n${name}`, sandbox);
}

async function rollbackFixture(t, label) {
  const root = await tempRoot(t, `04-${label}`);
  const ws = path.join(root, "ws");
  const stateDir = path.join(root, "state");
  await fs.mkdir(ws);
  await fs.mkdir(stateDir);
  await fs.writeFile(path.join(ws, "a.js"), "v1\n", "utf8");
  const before = await captureWorkspaceSnapshot({ workspaceRoot: ws, stateDir, taskId: `rb-${label}`, saveBlobs: true });
  await fs.writeFile(path.join(ws, "a.js"), "v2\n", "utf8");
  const after = await captureWorkspaceSnapshot({ workspaceRoot: ws, stateDir, taskId: `rb-${label}`, saveBlobs: true });
  const task = {
    id: `rb-${label}`,
    workspaceRoot: ws,
    objective: "rollback",
    phase: "active",
    revision: 2,
    enabled: true,
    planVersion: 1,
    approvedPlanVersion: 1,
    stages: [{ id: "s1", criterionIds: ["c1"], writePaths: ["a.js"] }],
    criteria: [{ id: "c1", text: "ok" }],
    nodeRuns: [{ stageId: "s1", attempt: 1, status: "accepted" }],
    stageCheckpoints: { s1: before },
    lastDiffAudits: { s1: { changedFiles: [{ path: "a.js", status: "modified" }], currentSnapshot: after } },
    reviews: [],
    findings: [],
  };
  const store = createMemoryStore(task);
  store.settings = { stateDir };
  store.flushStrict = async () => {};
  const admin = createAdminActions({
    VERSION: "2.5.1",
    startTeam: () => [],
    deliverTeamNote: () => {},
    continueMain: async () => ({}),
  });
  const run = (args) => admin.tryHandlePreAuthAction("mentor_stage_rollback", args, {
    store,
    task: store.get(),
    human: true,
    cfg: { stateDir },
  });
  return { root, ws, stateDir, task, store, admin, run };
}

/* ------------------------------------------------------------------ *
 * R3-01 唯一归属
 * ------------------------------------------------------------------ */
test("R3-01 双会话导入唯一归属：默认拒绝，--replace 接班归档，重启后仍唯一", async (t) => {
  const root = await tempRoot(t, "01");
  const stateDir = path.join(root, "state");
  const ws = path.join(root, "ws");
  await fs.mkdir(stateDir);
  await fs.mkdir(ws);

  const cs = await createSessionStores(createStore, { stateDir });
  const task = {
    id: "shared-01",
    mainSessionId: "session-A",
    workspaceRoot: ws,
    objective: "unique owner",
    phase: "active",
    revision: 1,
    enabled: true,
    planVersion: 1,
    approvedPlanVersion: 1,
    stages: [],
    criteria: [],
    nodeRuns: [],
    ownershipGeneration: 1,
  };
  const a = await cs.forSession("session-A");
  a.set(task);
  await a.flushStrict();
  const out = await exportTaskPassport({ task: a.get(), stateDir });
  assert.ok(out.ok, out.message);
  const passport = out.passport;

  const b = await cs.forSession("session-B");
  assert.equal(b.get(), null);

  const wire = {
    workspaceRoot: ws,
    stateDir,
    passport,
    targetStore: b,
    targetSessionId: "session-B",
    archiveExisting: (st) => cs.archiveBeforeReplace(st),
    cancelExistingRuntime: async (st, tid, reason) => cancelMentorRuntime(st, tid, reason),
    findOtherOwners: (taskId, targetStore) => cs.otherOwners(taskId, targetStore),
    archiveOtherOwner: (owner, meta) => cs.archiveOwner(owner?.store ?? owner, meta),
    releaseOtherOwner: (owner, meta) => cs.releaseOwner(owner?.store ?? owner, meta),
    withTaskLock: (taskId, fn) => cs.withTaskLock(taskId, fn),
  };

  const denied = await importTaskPassport(wire);
  assert.equal(denied.ok, false, denied.message);
  assert.equal(denied.reason, "task-id-owned-by-other-session");
  assert.equal(denied.existingTaskId, "shared-01");
  assert.equal(denied.owners[0].sessionId, "session-A");
  assert.equal(b.get(), null, "未确认接班不得在 B 生成第二份同 ID 任务");
  assert.equal(a.get()?.id, "shared-01", "原持有者 A 保持归属");

  const replaced = await importTaskPassport({ ...wire, replaceActive: true });
  assert.equal(replaced.ok, true, replaced.message);
  assert.equal(replaced.ownershipTakeover?.from?.length, 1);
  const archivedTo = replaced.ownershipTakeover.from[0].archivedTo;
  assert.ok(archivedTo, "接班必须留下可恢复的归档副本");
  assert.equal(replaced.ownershipGeneration, 2, "接班后代数前进");
  assert.equal(b.get()?.id, "shared-01");
  assert.equal(b.get()?.mainSessionId, "session-B");
  assert.equal(a.get(), null, "旧持有者归属已释放");
  assert.equal(cs.otherOwners("shared-01", b).length, 0, "注册表内只剩一个 owner");

  const dupDir = path.join(stateDir, "history", "duplicates");
  const files = await fs.readdir(dupDir);
  const takeoverFile = files.find((f) => f.includes("takeover"));
  assert.ok(takeoverFile, `应存在 takeover 归档文件：${JSON.stringify(files)}`);
  const archived = JSON.parse(await fs.readFile(path.join(dupDir, takeoverFile), "utf8"));
  assert.equal(archived.id, "shared-01");
  assert.equal(archived.mainSessionId, "session-A");
  assert.equal(archived.revision, 1);
  assert.equal(path.resolve(archivedTo), path.resolve(path.join(dupDir, takeoverFile)));

  await cs.close();
  const cs2 = await createSessionStores(createStore, { stateDir });
  const owners = cs2.all().filter((s) => s.get()?.id === "shared-01");
  assert.equal(owners.length, 1, "重启去重后同一 task.id 只保留一份");
  assert.equal(owners[0].get().mainSessionId, "session-B");
  await cs2.close();
});

/* ------------------------------------------------------------------ *
 * R3-02 取消接口
 * ------------------------------------------------------------------ */
test("R3-02 取消接口返回明确结果：dispose/abort 失败保留追踪，正常 stopped，无执行者 noRuntime", async (t) => {
  await tempRoot(t, "02");
  const store = { settings: { disposeTimeoutMs: 200 } };

  let aborted = false;
  let disposed = false;
  const okOwner = ownMentorRun(store, "task-ok", "k-ok", { abort() { aborted = true; } });
  okOwner.handle = { dispose: async () => { disposed = true; } };
  const okRes = await cancelMentorRuntime(store, "task-ok", "test");
  assert.equal(okRes.ok, true);
  assert.equal(okRes.noRuntime, false);
  assert.equal(okRes.cancelled, 1);
  assert.equal(okRes.stopped, 1);
  assert.equal(okRes.failed, 0);
  assert.equal(okRes.results[0].status, "stopped");
  assert.equal(aborted, true);
  assert.equal(disposed, true);
  assert.equal(mentorRuntimeOwners.get(store)?.has("k-ok"), false, "正常释放后移除 owner 追踪");

  const disposeOwner = ownMentorRun(store, "task-dispose", "k-dispose", { abort() {} });
  disposeOwner.handle = { dispose: async () => { throw new Error("dispose boom"); } };
  const disposeRes = await cancelMentorRuntime(store, "task-dispose", "test");
  assert.equal(disposeRes.ok, false);
  assert.equal(disposeRes.failed, 1);
  assert.equal(disposeRes.stopped, 0);
  assert.equal(disposeRes.results[0].status, "failed");
  assert.equal(disposeRes.results[0].stage, "dispose");
  assert.match(disposeRes.results[0].error, /dispose boom/u);
  assert.equal(mentorRuntimeOwners.get(store)?.has("k-dispose"), true, "dispose 失败必须保留追踪");

  const abortOwner = ownMentorRun(store, "task-abort", "k-abort", {
    abort: () => { throw new Error("abort boom"); },
  });
  const abortRes = await cancelMentorRuntime(store, "task-abort", "test");
  assert.equal(abortRes.ok, false);
  assert.equal(abortRes.failed, 1);
  assert.equal(abortRes.results[0].stage, "abort");
  assert.match(abortRes.results[0].error, /abort boom/u);
  assert.equal(mentorRuntimeOwners.get(store)?.has("k-abort"), true, "abort 失败必须保留追踪");
  assert.ok(abortOwner, "owner 引用仍有效");

  const failedRelease = await releaseMentorRun(store, "k-direct-fail", {
    taskId: "task-direct",
    key: "k-direct-fail",
    handle: { dispose: async () => { throw new Error("direct dispose"); } },
  });
  assert.equal(failedRelease.status, "failed");
  assert.equal(failedRelease.stage, "dispose");
  const okRelease = await releaseMentorRun(store, "k-direct-ok", {
    taskId: "task-direct",
    key: "k-direct-ok",
    handle: { dispose: async () => {} },
  });
  assert.equal(okRelease.status, "stopped");

  const empty = { settings: {} };
  const none = await cancelMentorRuntime(empty, "task-none", "test");
  assert.equal(none.ok, true);
  assert.equal(none.noRuntime, true);
  assert.equal(none.cancelled, 0);
  assert.equal(none.stopped, 0);
  assert.equal(none.failed, 0);
  assert.deepEqual(none.results, []);
});

/* ------------------------------------------------------------------ *
 * R3-03 noRuntime 空闲任务写失败
 * ------------------------------------------------------------------ */
test("R3-03 noRuntime 空闲任务导入写失败：原任务状态不变（不改 paused / 不加 pauseReason）", async (t) => {
  const f = await setup(t, { id: "idle-03" });
  const passport = await f.pack();
  const original = f.store.get();
  const mem = createMemoryStore(original);
  let flushes = 0;
  const target = {
    ...mem,
    settings: { stateDir: f.stateDir },
    flushStrict: async () => {
      flushes += 1;
      throw new Error("disk full");
    },
  };
  const r = await importTaskPassport({
    workspaceRoot: f.ws,
    stateDir: f.stateDir,
    passport,
    targetStore: target,
    targetSessionId: "dest",
    cancelExistingRuntime: async (st, tid, reason) => cancelMentorRuntime(st, tid, reason),
  });
  assert.equal(r.ok, false, r.message);
  assert.equal(r.reason, "passport-write-failed");
  assert.equal(r.runtimeCancel, "no-runtime");
  assert.equal(r.memoryState, "restored-original");
  assert.equal(flushes, 1);
  assert.equal(target.get(), original, "空闲任务写失败必须恢复原对象");
  assert.equal(target.get().phase, "active");
  assert.equal(target.get().pauseReason, undefined);
  assert.equal(target.get().prePausePhase, undefined);
  assert.equal(target.get().passportImportError, undefined);
});

/* ------------------------------------------------------------------ *
 * R3-04 回滚独占与状态同步
 * ------------------------------------------------------------------ */
test("R3-04 回滚独占：delegate/plan_submit/clear 被 E_WORK_PENDING 拦截，flush 失败 E_ROLLBACK_PARTIAL，写盘前变更零改动", async (t) => {
  // (a) 回滚期间独占操作生效，成功后 stateSynced/stateFlushed
  const okF = await rollbackFixture(t, "ok");
  let observedExclusive = null;
  let handlerResults = null;
  okF.store.settings = {
    get stateDir() {
      if (!observedExclusive) {
        observedExclusive = activeExclusiveTaskOp(okF.task.id);
        handlerResults = {
          delegate: delegateNodes(okF.store, { stageIds: ["s1"] }),
          plan: planSubmit(okF.store, { criteria: [], stages: [] }),
          clear: taskClear(okF.store, {}),
        };
      }
      return okF.stateDir;
    },
  };
  const okRes = await okF.run({ stageId: "s1", force: true });
  assert.equal(okRes.ok, true, okRes.message ?? okRes.code);
  assert.equal(observedExclusive?.kind, "stage-rollback", "回滚期间必须登记独占操作");
  for (const [name, result] of Object.entries(handlerResults)) {
    assert.equal(result.ok, false, `${name} 应被拦截`);
    assert.equal(result.code, "E_WORK_PENDING", `${name} 错误码`);
  }
  assert.equal(okRes.value.stateSynced, true);
  assert.equal(okRes.value.stateFlushed, true);
  assert.ok(okRes.value.restoredFiles.includes("a.js"));
  assert.equal(await fs.readFile(path.join(okF.ws, "a.js"), "utf8"), "v1\n");
  assert.equal(activeExclusiveTaskOp(okF.task.id), null, "回滚结束必须释放独占");

  // (b) flush 失败 → E_ROLLBACK_PARTIAL，磁盘已变、状态未落盘
  const flushF = await rollbackFixture(t, "flush");
  flushF.store.flushStrict = async () => { throw new Error("flush boom"); };
  const flushRes = await flushF.run({ stageId: "s1", force: true });
  assert.equal(flushRes.ok, false);
  assert.equal(flushRes.code, "E_ROLLBACK_PARTIAL");
  assert.equal(flushRes.details.stateSynced, false);
  assert.equal(flushRes.details.stateSync.reason, "state-flush-failed");
  assert.match(flushRes.details.stateSync.error, /flush boom/u);
  assert.equal(flushRes.details.recovery.diskChanged, true);
  assert.ok(flushRes.details.restoredFiles.includes("a.js"));
  assert.equal(await fs.readFile(path.join(flushF.ws, "a.js"), "utf8"), "v1\n");
  assert.equal(flushF.store.get().nodeRuns.find((r) => r.stageId === "s1").status, "rework");
  assert.equal(activeExclusiveTaskOp(flushF.task.id), null);

  // (c) 写盘前任务计划变化 → abortedBeforeWrite，磁盘零改动
  const abortF = await rollbackFixture(t, "abort");
  let bumped = false;
  abortF.store.settings = {
    get stateDir() {
      if (!bumped) {
        bumped = true;
        const cur = abortF.store.get();
        abortF.store.set({ ...cur, planVersion: 2, revision: (cur.revision ?? 0) + 1 });
      }
      return abortF.stateDir;
    },
  };
  const abortRes = await abortF.run({ stageId: "s1", force: true });
  assert.equal(abortRes.ok, false);
  assert.equal(abortRes.code, "E_ROLLBACK_BLOCKED");
  assert.equal(abortRes.details.abortedBeforeWrite, true);
  assert.equal(abortRes.details.reason, "plan-changed");
  assert.equal(await fs.readFile(path.join(abortF.ws, "a.js"), "utf8"), "v2\n", "写盘前中止不得改文件");
  assert.equal(abortF.store.get().planVersion, 2);
  assert.equal(abortF.store.get().nodeRuns.find((r) => r.stageId === "s1").status, "accepted");
});

/* ------------------------------------------------------------------ *
 * R3-05 受控恢复
 * ------------------------------------------------------------------ */
test("R3-05 restoreMemory 受控恢复跨 phase 成功，未受控跨 phase 写入仍抛 E_PHASE_WRITE_BYPASS", async (t) => {
  const root = await tempRoot(t, "05");
  const stateDir = path.join(root, "state");
  await fs.mkdir(stateDir);
  const store = createPersistentStore(stateDir, null);
  const active = { id: "r3-05", phase: "active", revision: 1, stages: [], criteria: [], nodeRuns: [] };
  store.set(active);
  await store.flushStrict();
  const paused = {
    ...active,
    phase: "paused",
    prePausePhase: "active",
    pauseReason: "user",
    revision: 2,
    passportImportTxn: "txn-r3-05",
  };
  store.set(paused, { phaseWriter: true });
  await store.flushStrict();
  const restored = store.restoreMemory(active, {
    expectedTxn: "txn-r3-05",
    expectedDigest: taskRestoreDigest(store.get()),
  });
  assert.equal(restored.restored, true);
  assert.equal(restored.phase, "active");
  assert.equal(store.get().phase, "active");
  assert.equal(store.get().id, "r3-05");

  assert.throws(
    () => store.set({ ...store.get(), phase: "paused" }),
    (err) => err?.code === "E_PHASE_WRITE_BYPASS",
    "未受控跨 phase 写入必须被拒绝",
  );
  assert.equal(store.get().phase, "active");
});

/* ------------------------------------------------------------------ *
 * R3-06 文件锁所有权
 * ------------------------------------------------------------------ */
test("R3-06 文件锁所有权：活持有者旧 mtime 不回收，死 pid 锁被回收后写入成功", async (t) => {
  const root = await tempRoot(t, "06");
  const dir = path.join(root, "state");
  await fs.mkdir(dir);
  const old = new Date(Date.now() - 24 * 60 * 60 * 1000);

  // 活持有者（当前进程）即使锁文件很旧也不得被按年龄回收
  const liveFile = path.join(dir, "live-state.json");
  const liveLock = `${liveFile}.lock`;
  await fs.writeFile(liveLock, JSON.stringify({
    pid: process.pid,
    owner: `test:${process.pid}`,
    token: "live-token",
    at: Date.now(),
  }), "utf8");
  await fs.utimes(liveLock, old, old);
  await assert.rejects(
    writeState(liveFile, { id: "live", phase: "active", revision: 1 }),
    (err) => err?.code === "E_REVISION_CONFLICT",
    "活持有者的旧锁必须等到超时而不是被回收",
  );
  const stillThere = JSON.parse(await fs.readFile(liveLock, "utf8"));
  assert.equal(stillThere.token, "live-token", "锁必须仍是原持有者那一把");
  await assert.rejects(fs.stat(liveFile), (err) => err?.code === "ENOENT", "未获得锁不得写状态文件");

  // 已退出进程的 pid：锁可被回收，随后写入成功
  const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  const deadPid = Number(child.stdout);
  assert.ok(Number.isInteger(deadPid) && deadPid > 0, `无法取得子进程 pid：${child.stdout}`);
  assert.throws(() => process.kill(deadPid, 0), "子进程应已退出");
  const deadFile = path.join(dir, "dead-state.json");
  const deadLock = `${deadFile}.lock`;
  await fs.writeFile(deadLock, JSON.stringify({
    pid: deadPid,
    owner: `test:${deadPid}`,
    token: "dead-token",
    at: Date.now(),
  }), "utf8");
  await fs.utimes(deadLock, old, old);
  await writeState(deadFile, { id: "dead", phase: "active", revision: 1 });
  const saved = JSON.parse(await fs.readFile(deadFile, "utf8"));
  assert.equal(saved.id, "dead");
  assert.equal(saved.revision, 1);
  await assert.rejects(fs.stat(deadLock), (err) => err?.code === "ENOENT", "写入完成后应释放锁");
});

/* ------------------------------------------------------------------ *
 * R3-07 导入事务
 * ------------------------------------------------------------------ */
test("R3-07 导入事务：失败回退不覆盖后续写入，磁盘已写后保留 later-write-preserved", async (t) => {
  const root = await tempRoot(t, "07");
  const ws = path.join(root, "ws");
  const stateDir = path.join(root, "state");
  await fs.mkdir(ws);
  await fs.mkdir(stateDir);
  const initial = {
    id: "r3-07",
    workspaceRoot: ws,
    objective: "txn",
    phase: "active",
    revision: 1,
    enabled: true,
    planVersion: 1,
    approvedPlanVersion: 1,
    stages: [],
    criteria: [],
    nodeRuns: [],
  };
  const baseStore = createPersistentStore(stateDir, null);
  baseStore.set(initial);
  await baseStore.flushStrict();
  const out = await exportTaskPassport({ task: initial, stateDir });
  assert.ok(out.ok, out.message);
  const passport = out.passport;

  let enterFlush;
  const flushEntered = new Promise((resolve) => { enterFlush = resolve; });
  let rejectFlush;
  const flushGate = new Promise((_, reject) => { rejectFlush = reject; });
  let firstFlush = true;
  const target = {
    ...baseStore,
    settings: { stateDir },
    flushStrict: async () => {
      if (firstFlush) {
        firstFlush = false;
        enterFlush();
        await flushGate;
      }
      return baseStore.flushStrict();
    },
  };

  const importing = importTaskPassport({
    passport,
    targetStore: target,
    targetSessionId: "dest",
    workspaceRoot: ws,
    stateDir,
  });
  await flushEntered;
  // 导入写入已进入磁盘队列：等它真正落盘，证明「磁盘已写」
  await baseStore.flush();
  const diskAfterImport = JSON.parse(await fs.readFile(baseStore.stateFile, "utf8"));
  assert.equal(diskAfterImport.id, "r3-07");
  assert.equal(typeof diskAfterImport.passportImportTxn, "string");
  assert.equal(diskAfterImport.revision, 2);

  // 可控异步：在导入等待保存期间插入第二次写入
  target.set({ ...target.get(), laterWrite: true });
  rejectFlush(new Error("injected flush failure"));
  const r = await importing;
  assert.equal(r.ok, false, r.message);
  assert.equal(r.reason, "passport-write-failed");
  assert.equal(r.concurrentWrite, true);
  assert.equal(r.memoryState, "later-write-preserved");
  assert.ok(!r.message.includes("内存保持原任务状态"), `不得宣称回退旧任务：${r.message}`);
  assert.match(r.message, /后续写入/u);
  assert.equal(target.get().laterWrite, true, "不得覆盖导入等待期间的后续写入");
  assert.equal(target.get().id, "r3-07");

  // 后续写入继续落盘并保留，磁盘与内存都可恢复/清理
  await baseStore.flush();
  const diskFinal = JSON.parse(await fs.readFile(baseStore.stateFile, "utf8"));
  assert.equal(diskFinal.id, "r3-07");
  assert.equal(diskFinal.laterWrite, true, "已写盘的后续写入不得被回退覆盖");
  assert.equal(diskFinal.revision, 2);
});

/* ------------------------------------------------------------------ *
 * R3-08 同 revision 运行态变化
 * ------------------------------------------------------------------ */
test("R3-08 同 revision 就地改 nodeRuns/workers 仍命中 target-runtime-changed", async (t) => {
  const f = await setup(t, {
    id: "r3-08",
    revision: 1,
    ownershipGeneration: 1,
    nodeRuns: [{ stageId: "s1", attempt: 1, status: "accepted" }],
    workers: [{ sessionId: "w1", status: "running" }],
  });
  const passport = await f.pack();
  // 目标版本更高 → 走 --replace + archiveExisting；归档等待期间同 revision 就地改运行态
  f.store.set({ ...f.store.get(), revision: 2 });
  let cancelled = false;
  let mutated = false;
  const r = await f.load(passport, {
    replaceActive: true,
    archiveExisting: async (st) => {
      const cur = st.get();
      // 注意：不调用 st.set，不改 revision，只就地改运行态
      cur.nodeRuns[0].status = "running";
      cur.workers[0].status = "completed";
      cur.workers.push({ sessionId: "w2", status: "running" });
      mutated = true;
    },
    cancelExistingRuntime: async () => { cancelled = true; },
  });
  assert.equal(mutated, true);
  assert.equal(r.ok, false, r.message);
  assert.equal(r.reason, "target-runtime-changed");
  assert.equal(r.targetStateChanged, true);
  assert.match(r.message, /同一 revision/u);
  assert.equal(cancelled, false, "版本冲突必须在取消旧运行之前中止");
  assert.equal(f.store.get().revision, 2, "不得推进目标 revision");
  assert.equal(f.store.get().nodeRuns[0].status, "running");
  assert.equal(f.store.get().passportImportedAt, undefined);
});

/* ------------------------------------------------------------------ *
 * R3-09 后继快照继承
 * ------------------------------------------------------------------ */
test("R3-09 successorCheckpoints 仅给唯一依赖本阶段的 pending 后继预填", async () => {
  const snap = { ok: true, id: "snap-a" };
  const task = {
    stages: [
      { id: "a" },
      { id: "b" }, // 空依赖（独立节点）
      { id: "c", dependsOn: ["a", "b"] }, // 多依赖
      { id: "d", dependsOn: ["a"] }, // 唯一依赖且 pending
      { id: "e", dependsOn: ["a"] }, // 唯一依赖但 running
    ],
    nodeRuns: [
      { stageId: "a", status: "accepted", attempt: 1 },
      { stageId: "b", status: "pending", attempt: 1 },
      { stageId: "c", status: "pending", attempt: 1 },
      { stageId: "d", status: "pending", attempt: 1 },
      { stageId: "e", status: "running", attempt: 1 },
    ],
    stageCheckpoints: {},
  };
  const next = successorCheckpoints(task, "a", snap);
  assert.deepEqual(Object.keys(next), ["d"]);
  assert.equal(next.d, snap);
  assert.equal(Object.prototype.hasOwnProperty.call(next, "b"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(next, "c"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(next, "e"), false);
});

/* ------------------------------------------------------------------ *
 * R3-10 终审与阶段忽略范围一致
 * ------------------------------------------------------------------ */
test("R3-10 终审与阶段 ignorePaths 一致：非 Git 策略忽略目录不算新增", async (t) => {
  const root = await tempRoot(t, "10");
  const ws = path.join(root, "ws");
  const stateDir = path.join(root, "state");
  await fs.mkdir(ws);
  await fs.mkdir(stateDir);
  await fs.mkdir(path.join(ws, "ignored"), { recursive: true });
  await fs.writeFile(path.join(ws, "ignored", "old.txt"), "old\n", "utf8");
  await fs.writeFile(path.join(ws, "tracked.txt"), "base\n", "utf8");

  const baseline = await captureWorkspaceSnapshot({
    workspaceRoot: ws,
    stateDir,
    taskId: "r3-10",
    saveBlobs: true,
    ignorePaths: ["ignored"],
  });
  assert.deepEqual(baseline.ignorePatterns, ["ignored"]);

  const task = {
    id: "r3-10",
    workspaceRoot: ws,
    objective: "ignore scope",
    phase: "active",
    revision: 3,
    enabled: true,
    planVersion: 1,
    approvedPlanVersion: 1,
    stages: [{ id: "s1", criterionIds: ["c1"], writePaths: ["tracked.txt"] }],
    criteria: [{ id: "c1", text: "ok" }],
    nodeRuns: [{ stageId: "s1", attempt: 1, status: "pending" }],
    stageCheckpoints: { __task__: baseline },
    repoPolicy: { ignorePaths: ["ignored"] },
  };
  const store = { get: () => task, set: (v) => { Object.assign(task, v); }, settings: { stateDir } };
  const gate = await runStagePreGate({
    store,
    task,
    args: { stageId: "s1", attempt: 1 },
    human: false,
    cfg: { stateDir },
  });
  assert.equal(gate.hostDiffResult?.ok, true, gate.hostDiffResult?.reason);
  assert.equal(gate.hostDiffResult.audit.totalChangedFiles, 0, "阶段采集应忽略 ignored 目录");
  assert.deepEqual(gate.hostDiffResult.allChangedFiles, []);

  const finalWithPolicy = await computeStageDiffAudit({
    workspaceRoot: ws,
    stateDir,
    taskId: task.id,
    baseline,
    writePaths: [],
    ignorePaths: ["ignored"],
  });
  assert.equal(finalWithPolicy.ok, true, finalWithPolicy.reason);
  assert.equal(finalWithPolicy.audit.totalChangedFiles, 0, "终审采集使用同一策略忽略范围");
  assert.deepEqual(finalWithPolicy.allChangedFiles, []);

  const finalWithoutPolicy = await computeStageDiffAudit({
    workspaceRoot: ws,
    stateDir,
    taskId: task.id,
    baseline,
    writePaths: [],
  });
  const changed = finalWithoutPolicy.allChangedFiles ?? finalWithoutPolicy.audit?.changedFiles ?? [];
  assert.ok(
    changed.some((entry) => (typeof entry === "string" ? entry : entry.path) === "ignored/old.txt"),
    `缺少策略忽略时 ignored/old.txt 会被误判为新增：${JSON.stringify(changed)}`,
  );
});

/* ------------------------------------------------------------------ *
 * R3-11 多阶段受审摘要
 * ------------------------------------------------------------------ */
test("R3-11 findInterStageUnreviewedFiles：摘要过期或缺失判 unreviewed，内容一致判 reviewed", async (t) => {
  const root = await tempRoot(t, "11");
  const ws = path.join(root, "ws");
  await fs.mkdir(ws);
  await fs.writeFile(path.join(ws, "a.txt"), "v1", "utf8");
  const task = {
    workspaceRoot: ws,
    lastDiffAudits: {
      a: {
        at: 100,
        changedFiles: ["a.txt"],
        reviewedFileDigests: { "a.txt": sha256("v1") },
      },
    },
  };
  const stages = [{ id: "a" }];
  const unreviewed = (changedFiles = ["a.txt"]) =>
    findInterStageUnreviewedFiles({ task, stages, changedFiles });

  assert.deepEqual(await unreviewed(), [], "磁盘内容与受审摘要一致 → reviewed");

  await fs.writeFile(path.join(ws, "a.txt"), "v2", "utf8");
  assert.deepEqual(await unreviewed(), ["a.txt"], "摘要过期 → unreviewed");

  task.lastDiffAudits.a.reviewedFileDigests = {};
  assert.deepEqual(await unreviewed(), ["a.txt"], "缺少摘要 → unreviewed");

  task.lastDiffAudits.a.reviewedFileDigests = { "a.txt": sha256("v2") };
  assert.deepEqual(await unreviewed(), [], "缺失后补齐一致摘要 → reviewed");

  delete task.lastDiffAudits.a;
  assert.deepEqual(await unreviewed(), ["a.txt"], "缺少审计记录 → unreviewed");
});

/* ------------------------------------------------------------------ *
 * R3-12 面板失效选择恢复
 * ------------------------------------------------------------------ */
test("R3-12 isTaskNotFoundError 仅认明确任务错误；refreshLive not-found 清空 taskId 并重取，普通网络错误保留选择", async (t) => {
  await tempRoot(t, "12");
  const isTaskNotFoundError = await clientFragment(
    "03-rpc-and-dag.js",
    "function isTaskNotFoundError",
    "function isTimeoutError",
    "isTaskNotFoundError",
  );
  const cases = [
    { error: { code: "E_TASK_NOT_FOUND" } },
    { error: { message: "任务不存在或尚未加载，请刷新任务列表" } },
    { message: "task not found" },
    { error: { code: "E_NOT_FOUND", message: "文件不存在" } },
    { error: { code: "E_FETCH_FAILED", message: "connect ECONNREFUSED" } },
  ];
  assert.deepEqual(cases.map((c) => isTaskNotFoundError(c)), [true, true, true, false, false]);

  async function runRefresh({ taskId, task, tasks, responses }) {
    const liveState = {
      value: {
        task,
        tasks,
        loaded: true,
        error: null,
        pendingOperation: null,
      },
      listeners: new Set(),
      ctx: {},
      pending: null,
      epoch: 0,
      stopped: false,
      taskId,
      timer: null,
    };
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
      {
        liveState,
        fetchState,
        publishLive,
        scheduleLive,
        confirmedOperationPatch: () => null,
        isTaskNotFoundError,
      },
    );
    const result = await runInNewContext(
      "(async () => { const p = refreshLive(); await p; for (let i = 0; i < 4 && liveState.pending; i += 1) await liveState.pending; return { taskId: liveState.taskId, value: liveState.value, calls, scheduled: counters.scheduled, epoch: liveState.epoch }; })()",
      { refreshLive, liveState, calls, counters },
    );
    return { result, liveState };
  }

  const notFound = await runRefresh({
    taskId: "A",
    task: { taskId: "A", id: "A", revision: 1 },
    tasks: [{ taskId: "A", id: "A" }, { taskId: "B", id: "B" }],
    responses: [
      { ok: false, error: { code: "E_TASK_NOT_FOUND", message: "任务不存在或尚未加载，请刷新任务列表" } },
      { ok: true, value: { task: { taskId: "B", id: "B", revision: 1 }, tasks: [{ taskId: "B", id: "B" }] } },
    ],
  });
  assert.equal(notFound.liveState.taskId, null, "失效选择必须清空 taskId");
  assert.equal(notFound.result.value.task?.taskId, "B");
  assert.deepEqual(notFound.result.value.tasks.map((x) => x.taskId), ["B"]);
  assert.equal(notFound.result.calls.length, 2, "清空后应立刻重取当前会话任务列表");
  assert.equal(notFound.result.calls[0].taskId, "A");
  assert.equal(notFound.result.calls[1].taskId, undefined, "重取不得继续轮询旧 taskId");
  assert.equal(notFound.result.epoch, 1);

  const network = await runRefresh({
    taskId: "A",
    task: { taskId: "A", id: "A", revision: 1 },
    tasks: [{ taskId: "A", id: "A" }],
    responses: [
      { ok: false, error: { code: "E_FETCH_FAILED", message: "socket hang up" } },
    ],
  });
  assert.equal(network.liveState.taskId, "A", "普通网络错误应保留原选择");
  assert.equal(network.result.value.task?.taskId, "A", "不得清空当前任务");
  assert.match(network.result.value.error, /socket hang up/u);
  assert.equal(network.result.calls.length, 1);
  assert.equal(network.result.scheduled, 1, "普通错误继续走既有重试调度");
});

/* ------------------------------------------------------------------ *
 * R3-13 超时与操作台账
 * ------------------------------------------------------------------ */
test("R3-13 超时返回 pending+operationId；无台账 done 保持 pending；台账 done 且 resultRevision 匹配才 confirmed", async (t) => {
  await tempRoot(t, "13");
  const callCommand = await clientFragment(
    "03-rpc-and-dag.js",
    "const FETCH_TIMEOUT",
    "/* ================================================================== *",
    "callCommand",
    { setTimeout, clearTimeout },
  );
  const timeoutError = Object.assign(new Error("取数超时（1ms）"), { code: "E_TIMEOUT", timeout: true });
  const ctx = {
    get: (name) => name === "connection"
      ? { rpc: { call: async () => { throw timeoutError; } } }
      : undefined,
  };
  const timedOut = await callCommand(ctx, "mentor_task_restore", { operationId: "op-r3-13", taskId: "t1", revision: 2 });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.pending, true, "超时只能返回待确认，不能当确定失败");
  assert.equal(timedOut.operationId, "op-r3-13");
  assert.equal(timedOut.error.code, "E_COMMAND_TIMEOUT");
  assert.equal(timedOut.error.pending, true);
  assert.equal(timedOut.error.operationId, "op-r3-13");
  assert.match(timedOut.error.message, /操作结果待确认/u);

  const liveState = { value: { pendingOperation: null } };
  const confirmed = await clientFragment(
    "05-live-and-sections.js",
    "function findOperationEntry",
    "function pendingOperationText",
    "confirmedOperationPatch",
    { liveState },
  );
  const envWith = (op) => ({
    value: {
      task: {
        taskId: "t1",
        operations: op ? { "op-1": op } : {},
      },
    },
  });
  const withPending = (patch) => {
    liveState.value.pendingOperation = { ...patch };
    return liveState.value.pendingOperation;
  };

  // 没有台账记录 / 台账未 done：保持 pending，不 confirmed
  withPending({ id: "op-1", action: "mentor_task_pause", taskId: "t1", revision: 3, status: "pending" });
  assert.equal(confirmed({ taskId: "t1", revision: 5, phase: "active" }, envWith(null)), null);
  assert.equal(confirmed({ taskId: "t1", revision: 5, phase: "active" }, envWith({ action: "mentor_task_pause", taskId: "t1", status: "pending", resultRevision: null })), null);
  assert.equal(liveState.value.pendingOperation.status, "pending");
  // 任务 revision 未达到台账 resultRevision：不 confirmed
  assert.equal(confirmed({ taskId: "t1", revision: 4, phase: "active" }, envWith({ action: "mentor_task_pause", taskId: "t1", status: "done", resultRevision: 5 })), null);
  // 台账 done + resultRevision 匹配：confirmed
  const okPatch = confirmed(
    { taskId: "t1", revision: 5, phase: "active" },
    envWith({ action: "mentor_task_pause", taskId: "t1", status: "done", resultRevision: 5 }),
  );
  assert.equal(okPatch?.pendingOperation?.status, "confirmed");
  assert.equal(okPatch.pendingOperation.confirmedRevision, 5);
  assert.equal(okPatch.pendingOperation.confirmedBy, "operation-ledger");

  // restore：台账 done 但任务仍 archived 不 confirmed；phase 非 archived 且 revision 严格前进才 confirmed
  withPending({ id: "op-1", action: "mentor_task_restore", taskId: "t1", revision: 4, status: "pending" });
  const restoreEnv = envWith({ action: "mentor_task_restore", taskId: "t1", status: "done", resultRevision: 5 });
  assert.equal(confirmed({ taskId: "t1", revision: 5, phase: "archived" }, restoreEnv), null);
  const restorePatch = confirmed({ taskId: "t1", revision: 5, phase: "active" }, restoreEnv);
  assert.equal(restorePatch?.pendingOperation?.status, "confirmed");
  withPending({ id: "op-1", action: "mentor_task_restore", taskId: "t1", revision: 5, status: "pending" });
  assert.equal(confirmed({ taskId: "t1", revision: 5, phase: "active" }, restoreEnv), null, "restore 必须要求 revision 严格前进");
});
