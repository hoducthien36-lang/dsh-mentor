// R3C 独立复核 5 项残余修复的行为级回归断言（RD-01..RD-05）。
// 覆盖：goal-1 团队调度不提前唤醒主会话 / goal-2 双副本 owner 确定性选择 /
//       goal-3 启动去重保护目标副本 / goal-4 工具通道 withOperation 等持久化 /
//       goal-5 集中错误目录 ERR.PERSIST_FAILED。
// 约束：每用例独立 mkdtemp 目录、不写 .dsh、t.after 清理；不用真实 sleep 造时序。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";

import { apply } from "../lib/index.js";
import { teamAttention, teamSettlingStages } from "../src/runtime/team.js";
import { scheduleTeam, teamInFlightStages } from "../src/runtime/team-runtime.js";
import { computeNextStep } from "../src/state/guard.js";
import {
  createSessionStores,
  writeHandoffJournal,
  readHandoffJournals,
  taskContentDigest,
} from "../src/runtime/session-stores.js";
import { createStore } from "../src/adapter/store-factory.js";
import {
  HANDLERS,
  createMemoryStore,
  getOperationRecord,
  isOperationActive,
  markOperationStart,
} from "../src/tools/handlers.js";
import { dispatchCommand } from "../src/rpc/command.js";
import { ERR } from "../src/errors.js";

/* ------------------------------------------------------------------ *
 * 公共夹具
 * ------------------------------------------------------------------ */
const sessionKey = (sessionId) =>
  createHash("sha256").update(String(sessionId)).digest("hex").slice(0, 32);

async function tempRoot(t, label) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `mentor-r3d-${label}-`));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }));
  return root;
}

/** 事件循环让出：只清微任务/立即回调，不注入真实 sleep 造时序。 */
async function drainUntil(predicate, label = "condition", limit = 200000) {
  for (let i = 0; i < limit; i += 1) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`workflow stalled after ${limit} event-loop turns waiting for ${label}`);
}

function baseTask(id, session, overrides = {}) {
  return {
    id,
    mainSessionId: session,
    workspaceRoot: "",
    objective: "r3d",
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

function teamTask(overrides = {}) {
  return {
    id: "rd01-task",
    mainSessionId: "main",
    workspaceRoot: "",
    objective: "r3d-team",
    phase: "active",
    revision: 1,
    enabled: true,
    planVersion: 1,
    approvedPlanVersion: 1,
    stages: [{ id: "s1", title: "s1", criterionIds: ["c1"], dependsOn: [] }],
    criteria: [{ id: "c1", text: "c1" }],
    nodeRuns: [],
    findings: [],
    reviews: [],
    reviewJobs: [],
    delegations: [],
    team: { enabled: true, mode: "team", directions: {}, notes: [] },
    ownershipGeneration: 1,
    updatedAt: 1000,
    ...overrides,
  };
}

function fakeStore(initial) {
  let task = initial;
  return {
    get: () => task,
    set: (next) => { task = next; return task; },
    settings: { maxParallelNodes: 2, autoWakeMain: true },
  };
}

async function writeSessionState(stateDir, sessionId, task) {
  const dir = path.join(stateDir, "sessions", sessionKey(sessionId));
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, "mentor-task.json");
  await fs.writeFile(file, JSON.stringify(task, null, 2), "utf8");
  return file;
}

async function journalFor(stateDir, taskId) {
  const journals = await readHandoffJournals(stateDir);
  return journals.find((entry) => entry.taskId === taskId) ?? null;
}

/** 双副本 + committed 交接日志夹具：源副本代数/修订更高，目标副本较旧但被日志指定。 */
async function dualCopyCommittedFixture(t, label, options) {
  const {
    taskId,
    sourceSession,
    targetSession,
    copyId,
    sourceGeneration = 5,
    sourceRevision = 9,
    targetGeneration = 2,
    targetRevision = 2,
  } = options;
  const root = await tempRoot(t, label);
  const stateDir = path.join(root, "state");
  await fs.mkdir(stateDir);
  const sourceAtJournal = baseTask(taskId, sourceSession, {
    revision: 1,
    ownershipGeneration: 1,
    updatedAt: 100,
  });
  // 源已推进到更高代数/修订（补释放必被拒 → 日志保持 committed，双副本共存）
  const sourceTask = baseTask(taskId, sourceSession, {
    revision: sourceRevision,
    ownershipGeneration: sourceGeneration,
    updatedAt: 900,
    nodeRuns: [{ stageId: "s1", attempt: 1, status: "accepted" }],
  });
  const targetTask = baseTask(taskId, targetSession, {
    revision: targetRevision,
    ownershipGeneration: targetGeneration,
    updatedAt: 200,
    passportImportTxn: copyId,
    passportImportedAt: 150,
  });
  await writeSessionState(stateDir, sourceSession, sourceTask);
  await writeSessionState(stateDir, targetSession, targetTask);
  const written = await writeHandoffJournal(stateDir, {
    sourceSessionId: sourceSession,
    taskId,
    generation: targetGeneration,
    stateDigest: taskContentDigest(targetTask),
    targetCopyId: copyId,
    stage: "committed",
    sourceGeneration: 1,
    sourceStateDigest: taskContentDigest(sourceAtJournal),
    targetSessionId: targetSession,
    priorTarget: null,
    reason: "passport-takeover",
  });
  assert.ok(written.ok, written.error?.message);
  return { root, stateDir, taskId, sourceSession, targetSession, copyId, sourceTask, targetTask };
}

/* ------------------------------------------------------------------ *
 * RD-01 (goal-1) 团队 settle 期间主会话不被意外唤醒
 * ------------------------------------------------------------------ */
test("RD-01 (goal-1) 团队 settle 中 awaiting-integration 归 worker/waiting（held 后、fallback 前），in-flight 可观察且不唤醒主会话", async (t) => {
  await tempRoot(t, "rd01");

  // (1) 纯语义：team 批次处于 settle（awaiting-integration / reported / provisional）时 attention 归 worker 且 waiting
  const teamBatch = { batchId: "b-team", team: true, planVersion: 1, stageIds: ["s1"], status: "running" };
  for (const status of ["awaiting-integration", "reported", "provisional"]) {
    const task = teamTask({
      delegations: [teamBatch],
      nodeRuns: [{ stageId: "s1", attempt: 1, status, batchId: "b-team" }],
    });
    assert.deepEqual(teamSettlingStages(task), ["s1"], `${status} 必须视为团队 settle 中`);
    const attention = teamAttention(task);
    assert.equal(attention.owner, "worker", `${status} 阶段归 worker 接管`);
    assert.equal(attention.waiting, true, `${status} 阶段不得展示为主会话待办`);
  }
  // 关键回归：awaiting-integration 时 nextCode=INTEGRATE 且没有 running/queued 工作（stillInFlight=false），
  // 抑制提前唤醒只能来自 teamAttention().waiting，而不是 stillInFlight 分支。
  const awaitingTask = teamTask({
    delegations: [teamBatch],
    nodeRuns: [{ stageId: "s1", attempt: 1, status: "awaiting-integration", batchId: "b-team" }],
  });
  assert.equal(computeNextStep(awaitingTask).code, "INTEGRATE");
  assert.equal(awaitingTask.nodeRuns.some((r) => r.status === "running"), false);
  assert.equal((awaitingTask.reviewJobs ?? []).some((j) => ["queued", "running"].includes(j.status)), false);
  assert.equal(teamAttention(awaitingTask).waiting, true);

  // (2) 人工派工（非 team 批次）的 awaiting-integration 仍归主会话 —— 抑制只覆盖 team 批次
  const manualTask = teamTask({
    delegations: [{ batchId: "b-manual", planVersion: 1, stageIds: ["s1"], status: "running" }],
    nodeRuns: [{ stageId: "s1", attempt: 1, status: "awaiting-integration", batchId: "b-manual" }],
  });
  assert.deepEqual(teamSettlingStages(manualTask), []);
  const manualAttention = teamAttention(manualTask);
  assert.equal(manualAttention.owner, "main");
  assert.equal(manualAttention.waiting, false);

  // (3) 用户 hold 的暂缓优先于 settle 判定（teamAttention 里 held 在前、settling 在后）
  const heldTask = teamTask({
    team: { enabled: true, mode: "team", directions: { s1: { text: "hold", hold: true } }, notes: [] },
    delegations: [teamBatch],
    nodeRuns: [{ stageId: "s1", attempt: 1, status: "awaiting-integration", batchId: "b-team" }],
  });
  const heldAttention = teamAttention(heldTask);
  assert.equal(heldAttention.owner, "user");
  assert.equal(heldAttention.waiting, false);

  // (4) 行为：scheduleTeam 派出的 team 批次在 settle 全程可观察（teamInFlightStages），期间不触发 continue 唤醒
  const runGate = Promise.withResolvers();
  const reportGate = Promise.withResolvers();
  const store = fakeStore(teamTask());
  const notices = [];
  const main = {
    session: { id: "main" },
    options: { model: "test", provider: "test" },
    async followup(message) { notices.push(message); },
  };
  const ctx = { agents: { get: (id) => (id === "main" ? main : undefined), create: async () => ({}) } };
  const calls = { delegate: [], report: [], spawn: [], continue: [], checkpoint: [] };
  const helpers = {
    delegate: (st, binding) => {
      calls.delegate.push(binding);
      const cur = st.get();
      st.set({
        ...cur,
        delegations: [...(cur.delegations ?? []), {
          batchId: "b-1", team: true, planVersion: cur.planVersion, stageIds: binding.stageIds, status: "running",
        }],
        nodeRuns: [...(cur.nodeRuns ?? []), {
          stageId: binding.stageIds[0], attempt: 1, status: "running", batchId: "b-1",
        }],
      });
      return {
        ok: true,
        value: {
          batchId: "b-1",
          stageIds: binding.stageIds,
          planVersion: cur.planVersion,
          dispatchPlan: [{ stageId: binding.stageIds[0], attempt: 1 }],
        },
      };
    },
    run: async () => runGate.promise,
    report: async (st, args) => { calls.report.push(args); return reportGate.promise; },
    spawn: async (c, st, exec, input) => { calls.spawn.push(input); return { queued: true }; },
    checkpoint: (st, kind, evidence) => {
      calls.checkpoint.push({ kind, evidence });
      return { kind, planVersion: st.get().planVersion, evidence };
    },
    continue: async (c, st, reason) => { calls.continue.push(reason); },
    canTryFastFinalize: () => false,
    tryFastFinalize: async () => ({ fused: false }),
  };

  const started = scheduleTeam(ctx, store, main, helpers);
  assert.deepEqual(started, ["s1"], "团队自动派发就绪阶段");
  assert.deepEqual(teamInFlightStages(store), ["s1"], "settle 完成前必须记为 in-flight");
  assert.equal(teamAttention(store.get()).owner, "worker");
  assert.equal(teamAttention(store.get()).waiting, true, "worker 执行中归 worker");

  // 交付回 awaiting-integration（settle 自动上报未落定）
  store.set({
    ...store.get(),
    nodeRuns: [{ ...store.get().nodeRuns[0], status: "awaiting-integration" }],
  });
  runGate.resolve({ workers: [{ delivery: { evidence: "fixture delivery", evidenceRefs: [] } }] });
  await drainUntil(() => calls.report.length === 1, "settle 进入自动上报");
  assert.deepEqual(teamInFlightStages(store), ["s1"], "上报未落定前仍在途");
  assert.deepEqual(teamSettlingStages(store.get()), ["s1"]);
  const settlingAttention = teamAttention(store.get());
  assert.equal(settlingAttention.owner, "worker");
  assert.equal(settlingAttention.waiting, true, "settle 中 awaiting-integration 阶段不得让主会话介入");

  // 上报成功 → 派发阶段审查（queued/running）→ settle 结束，in-flight 清空且没有 continue 唤醒
  store.set({
    ...store.get(),
    nodeRuns: [{ ...store.get().nodeRuns[0], status: "reported" }],
    reviewJobs: [{ id: "job-1", kind: "stage", stageId: "s1", attempt: 1, planVersion: 1, status: "running", sessionId: "reviewer-1" }],
  });
  reportGate.resolve({ ok: true });
  await drainUntil(() => teamInFlightStages(store).length === 0, "settle 结束清理 in-flight");
  assert.equal(calls.continue.length, 0, "settle 全程不触发主会话 continue");
  assert.equal(notices.length, 0, "主会话未收到任何唤醒消息");
  assert.equal(calls.spawn.filter((input) => input.kind === "stage").length, 1, "阶段审查照常派发");
  assert.equal(calls.spawn.filter((input) => input.kind === "completion").length, 0, "尚有阶段未接受，不派发 completion");
});

/* ------------------------------------------------------------------ *
 * RD-01b (goal-1) 全阶段 accepted 后自动派发 completion，主会话 notices=0
 * ------------------------------------------------------------------ */
test("RD-01b (goal-1) 全部阶段 accepted 且无团队异常 → scheduleTeam 自动申请并派发 completion，主会话不被唤醒", async (t) => {
  await tempRoot(t, "rd01b");
  const store = fakeStore(teamTask({
    phase: "active",
    nodeRuns: [{
      stageId: "s1", attempt: 1, status: "accepted",
      reports: [{ id: "rep-1", planVersion: 1, summary: "delivered" }],
    }],
  }));
  const notices = [];
  const main = {
    session: { id: "main" },
    options: { model: "test", provider: "test" },
    async followup(message) { notices.push(message); },
  };
  const ctx = { agents: { get: () => main, create: async () => ({}) } };
  const calls = { delegate: [], checkpoint: [], spawn: [], continue: [] };
  const helpers = {
    delegate: () => { calls.delegate.push(1); return { ok: false, message: "不应再派发新阶段" }; },
    run: async () => { throw new Error("不应执行新阶段"); },
    report: async () => ({ ok: false, message: "不应上报" }),
    checkpoint: (st, kind, evidence) => {
      calls.checkpoint.push({ kind, evidence });
      return { kind, stageId: "__completion__", attempt: st.get().planVersion, planVersion: st.get().planVersion, evidence, requestedAt: 1 };
    },
    spawn: async (c, st, exec, input) => { calls.spawn.push(input); return { queued: true }; },
    continue: async (c, st, reason) => { calls.continue.push(reason); },
    canTryFastFinalize: () => false,
    tryFastFinalize: async () => ({ fused: false }),
  };

  assert.equal(computeNextStep(store.get()).code, "READY_TO_COMPLETE", "夹具前提：全阶段 accepted、无阻断项");
  const started = scheduleTeam(ctx, store, main, helpers);
  assert.deepEqual(started, [], "没有新阶段可派发");
  await drainUntil(() => calls.spawn.length === 1, "completion 审查自动派发");
  assert.equal(calls.delegate.length, 0);
  assert.equal(calls.checkpoint.length, 1, "自动申请整体验收检查点一次");
  assert.equal(calls.checkpoint[0].kind, "completion");
  assert.match(calls.checkpoint[0].evidence, /rep-1|delivered/, "整体验收证据引用已接受阶段的报告");
  assert.equal(calls.spawn[0].kind, "completion", "自动派发的是 completion 审查");
  assert.equal(store.get().team.completionRequestedVersion, 1, "登记已请求 completion 的 planVersion，避免重复申请");
  // 让 spawn().then(handleCompletionDispatch) 跑完再看唤醒
  await drainUntil(() => true, "flush microtasks");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.continue.length, 0, "completion 成功派发不触发 continue");
  assert.equal(notices.length, 0, "主会话 notices=0（teamReadyToComplete 抑制提前唤醒，completion 仍自动开始）");
});

/* ------------------------------------------------------------------ *
 * RD-01c (goal-1) 团队异常仍会唤醒主会话（抑制不是单向不可逆）
 * ------------------------------------------------------------------ */
async function teamHarness(t, workspaceRoot) {
  const tools = new Map();
  const children = new Map();
  const notices = [];
  const main = {
    session: { id: "main", header: { cwd: workspaceRoot } },
    options: { provider: "test", model: "test" },
    ctx: { get: () => undefined },
    async followup(message) { notices.push(message); },
    steer(message) { this.steered = message; },
  };
  const ctx = {
    tools: { register(tool) { tools.set(tool.name, tool); } },
    agents: {
      get(id) { return id === main.session.id ? main : children.get(id)?.agent; },
      async create({ sessionId, setup, signal }) {
        const local = new Map();
        const idle = Promise.withResolvers();
        const events = [{ type: "turn/end", data: { reason: { kind: "completed" } } }];
        const agent = {
          session: { id: sessionId, append() {}, snapshotEvents: () => events },
          whenIdle: () => idle.promise,
          steer(message) { this.peer = message; },
          async followup(message) { this.input = message; },
        };
        const record = { agent, local, finish: idle.resolve, signal };
        children.set(sessionId, record);
        const names = new Set(["read", "glob", "grep", "write", "edit", "mentor_task_status"]);
        await setup({
          tools: {
            restrict() {},
            guard(check) { record.guard = check; },
            get() {},
            view: () => ({ visible: names, restrictableNames: names }),
            register: (tool) => local.set(tool.name, tool),
          },
        }, agent);
        return { agent, dispose: idle.resolve };
      },
    },
  };
  const plugin = await apply(ctx, { stateDir: "", maxParallelNodes: 2 });
  t.after(() => plugin());
  const store = await plugin.store.forSession("main");
  const call = async (name, args = {}, agent = main, registry = tools) =>
    JSON.parse(await registry.get(name).execute(args, { agent }));
  return { store, call, children, main, notices };
}

const teamPlan = {
  criteria: ["a", "b"].map((id) => ({ id, text: id })),
  stages: ["a", "b"].map((id) => ({ id, title: id, criterionIds: [id], dependsOn: [] })),
};

test("RD-01c (goal-1) 团队异常（可重试审查失败 / order conflict / team.issue / worker blocked）仍会唤醒主会话", async (t) => {
  const workspace = await tempRoot(t, "rd01c");
  // (1) 纯语义：三种团队异常在 teamAttention 里都归主会话（先于 settling/fallback 判定）
  const failedTask = teamTask({
    nodeRuns: [{ stageId: "s1", attempt: 1, status: "reported", batchId: "b-team" }],
    reviewJobs: [{ id: "j-fail", kind: "stage", stageId: "s1", attempt: 1, planVersion: 1, status: "failed", error: "boom" }],
  });
  const failedAttention = teamAttention(failedTask);
  assert.equal(failedAttention.owner, "main", "可重试审查失败必须交给主会话");
  assert.equal(failedAttention.waiting, false);
  assert.equal(computeNextStep(failedTask).code, "REVIEW_FAILED");

  const orderTask = teamTask({
    criteria: [{ id: "c1", text: "c1", verifyAt: "completion" }],
    stages: [{ id: "s1", title: "s1", criterionIds: ["c1"], dependsOn: [] }],
  });
  const orderAttention = teamAttention(orderTask);
  assert.equal(orderAttention.owner, "main", "order conflict 必须交给主会话");
  assert.equal(orderAttention.waiting, false);
  assert.match(orderAttention.text, /修订计划/);

  const issueTask = teamTask({
    team: { enabled: true, mode: "team", directions: {}, notes: [], issue: "团队异常：派发失败" },
  });
  const issueAttention = teamAttention(issueTask);
  assert.equal(issueAttention.owner, "main", "team.issue 必须交给主会话");
  assert.equal(issueAttention.waiting, false);
  assert.equal(issueAttention.text, "团队异常：派发失败");

  // (2) 真实插件链路：worker 受阻时主会话确实收到唤醒通知（抑制不是单向不可逆）
  const fixture = await teamHarness(t, workspace);
  assert.ok((await fixture.call("mentor_task_create", { objective: "blocked branch", workspaceRoot: workspace })).ok);
  assert.ok((await fixture.call("mentor_team_start")).ok);
  const submitted = await fixture.call("mentor_plan_submit", teamPlan);
  assert.ok(submitted.ok, JSON.stringify(submitted));
  const planJob = await drainUntil(
    () => fixture.store.get()?.reviewJobs?.find((j) => j.kind === "plan" && j.status === "running"),
    "计划审查派发",
  );
  const planReviewer = fixture.children.get(planJob.sessionId);
  assert.ok(planReviewer, "计划审查会话必须已创建");
  const read = await fixture.call("mentor_task_status", {}, planReviewer.agent);
  assert.ok(read.ok, JSON.stringify(read));
  const approved = await fixture.call("mentor_review_apply", {
    reviewJobId: planJob.id,
    kind: planJob.kind,
    stageId: planJob.stageId,
    attempt: planJob.attempt,
    planVersion: planJob.planVersion,
    verdict: "pass",
    checks: [{
      source: "fixture", criterion: "fixture", observation: "fixture", status: "passed",
      criterionIds: teamPlan.criteria.map((c) => c.id),
    }],
  }, planReviewer.agent);
  planReviewer.finish();
  assert.ok(approved.ok, JSON.stringify(approved));
  assert.ok((await fixture.call("mentor_task_approve", { planVersion: planJob.planVersion })).ok, "计划批准后团队自动派发");

  const worker = await drainUntil(() =>
    [...fixture.children.values()].find((child) =>
      child.agent.input?.source?.stageId === "a" && child.local.has("mentor_team_deliver") && !child.signal.aborted),
    "阶段 a 的团队执行者");
  const delivered = await fixture.call("mentor_team_deliver", { blocked: "缺少必要输入" }, worker.agent, worker.local);
  assert.ok(delivered.ok, JSON.stringify(delivered));
  worker.finish();
  const notice = await drainUntil(() => fixture.notices[0], "主会话收到团队异常通知");
  assert.match(notice.content[0].text, /缺少必要输入/, "受阻原因必须送达主会话");
  assert.equal(fixture.notices.length, 1, "只唤醒一次，其余阶段继续运行");
  await fixture.call("mentor_task_pause");
});

/* ------------------------------------------------------------------ *
 * RD-02 (goal-2) 双副本共存时确定性选正确 owner
 * ------------------------------------------------------------------ */
test("RD-02 (goal-2) 双副本共存：committed 日志指定的目标副本胜出成为 taskStore 持有者，不受读盘/遍历顺序影响", async (t) => {
  const cases = [
    { label: "rd02-a", taskId: "rd02-task-a", sourceSession: "session-A", targetSession: "session-B", copyId: "rd02-copy-a" },
    // 交换会话名（sha 目录键与 readdir 顺序随之翻转）→ 仍必须选中目标副本
    { label: "rd02-b", taskId: "rd02-task-b", sourceSession: "session-B", targetSession: "session-A", copyId: "rd02-copy-b" },
  ];
  for (const item of cases) {
    const f = await dualCopyCommittedFixture(t, item.label, item);
    const cs = await createSessionStores(createStore, { stateDir: f.stateDir });
    const owners = cs.all().filter((s) => s.get()?.id === item.taskId);
    assert.equal(owners.length, 2, `${item.label}: 双副本必须共存（受交接日志保护）`);
    assert.deepEqual(
      owners.map((s) => s.get().mainSessionId).sort(),
      [item.sourceSession, item.targetSession].sort(),
      `${item.label}: 源与目标都保留`,
    );
    // 版本排序确实更偏向源副本：证明胜出来自交接日志的 owner 提示，而不是 (generation, revision, updatedAt) 比较
    assert.ok(f.sourceTask.ownershipGeneration > f.targetTask.ownershipGeneration, `${item.label}: 源代数更高`);
    assert.ok(f.sourceTask.revision > f.targetTask.revision, `${item.label}: 源修订更高`);

    const selected = await cs.select({ taskId: item.taskId });
    assert.equal(selected.get()?.id, item.taskId, `${item.label}: 按 taskId 必须命中持有者`);
    assert.equal(selected.get().mainSessionId, item.targetSession,
      `${item.label}: committed 日志指定的目标副本必须胜出（不受读盘/遍历顺序影响）`);
    assert.equal(selected.get().passportImportTxn, item.copyId, `${item.label}: 选中副本就是日志记录的目标副本`);
    assert.equal(selected.get().revision, f.targetTask.revision);
    // 日志保持 committed（源补释放被拒），保护提示仍有效
    const journal = await journalFor(f.stateDir, item.taskId);
    assert.equal(journal?.stage, "committed", `${item.label}: 补释放被拒后日志保持 committed`);
    assert.equal(journal?.targetCopyId, item.copyId);
    assert.equal(journal?.dedupePreservedRole, "target", `${item.label}: 启动去重保留的是目标副本`);
    await cs.close();
  }
});

/* ------------------------------------------------------------------ *
 * RD-03 (goal-3) 特殊版本排序下启动去重保留目标副本
 * ------------------------------------------------------------------ */
test("RD-03 (goal-3) 源 gen5/rev9 vs 目标 gen2/rev2 + committed 日志 → 启动去重保留目标副本并记录 role=target，二次启动幂等", async (t) => {
  const f = await dualCopyCommittedFixture(t, "rd03", {
    taskId: "rd03-task",
    sourceSession: "session-A",
    targetSession: "session-B",
    copyId: "rd03-copy",
    sourceGeneration: 5,
    sourceRevision: 9,
    targetGeneration: 2,
    targetRevision: 2,
  });
  const cs = await createSessionStores(createStore, { stateDir: f.stateDir });
  const owners = cs.all().filter((s) => s.get()?.id === "rd03-task");
  assert.equal(owners.length, 2, "特殊版本排序下两份副本都保留（目标副本不得被去重清理）");
  const target = owners.find((s) => s.get().mainSessionId === "session-B");
  assert.ok(target, "目标副本必须保留");
  assert.equal(target.get().revision, 2, "目标副本内容原样保留");
  assert.equal(target.get().ownershipGeneration, 2);
  assert.equal(target.get().passportImportTxn, "rd03-copy");
  const targetFile = path.join(f.stateDir, "sessions", sessionKey("session-B"), "mentor-task.json");
  const targetDisk = JSON.parse(await fs.readFile(targetFile, "utf8"));
  assert.equal(targetDisk.mainSessionId, "session-B", "目标磁盘文件必须保留");
  assert.equal(targetDisk.revision, 2);
  const source = owners.find((s) => s.get().mainSessionId === "session-A");
  assert.equal(source.get().revision, 9, "源副本保持推进后的修订");
  assert.equal(source.get().ownershipGeneration, 5, "源副本保持推进后的代数");

  let journal = await journalFor(f.stateDir, "rd03-task");
  assert.equal(journal?.stage, "committed", "补释放被拒（源已推进）时日志保持 committed");
  assert.equal(journal?.dedupePreserved, true, "命中保护必须写 dedupePreserved 标记");
  assert.equal(journal?.dedupePreservedRole, "target", "被保留的一侧是目标副本");
  assert.equal(journal?.dedupePreservedSessionId, "session-B", "dedupePreservedSessionId 记录目标会话");
  assert.equal(journal?.dedupePreservedTargetSessionId, "session-B");
  assert.equal(journal?.dedupePreservedTargetCopyId, "rd03-copy");
  assert.ok(Number.isFinite(journal?.dedupePreservedAt), "dedupePreservedAt 必须是时间戳");
  await cs.close();

  // 二次启动：同样保留目标副本，role 仍为 target（幂等）
  const cs2 = await createSessionStores(createStore, { stateDir: f.stateDir });
  const owners2 = cs2.all().filter((s) => s.get()?.id === "rd03-task");
  assert.equal(owners2.length, 2, "二次启动仍保留两份副本");
  const target2 = owners2.find((s) => s.get().mainSessionId === "session-B");
  assert.ok(target2, "二次启动目标副本仍在");
  assert.equal(target2.get().revision, 2);
  journal = await journalFor(f.stateDir, "rd03-task");
  assert.equal(journal?.stage, "committed");
  assert.equal(journal?.dedupePreservedRole, "target");
  assert.equal(JSON.parse(await fs.readFile(targetFile, "utf8")).revision, 2, "二次启动目标磁盘文件仍在");
  await cs2.close();
});

/* ------------------------------------------------------------------ *
 * RD-04 (goal-4) 工具通道 withOperation 结算前等持久化
 * ------------------------------------------------------------------ */
test("RD-04 (goal-4) 工具通道 withOperation：operationId && !outerOwned && 有 flush → flush 前 pending、flush 后 done；flush 失败 → E_PERSIST_FAILED + 台账 failed", async (t) => {
  await tempRoot(t, "rd04");

  // (1) flush 成功：结算推迟到 flush 之后
  const store = createMemoryStore(baseTask("rd04-task", "session-rd04", { revision: 1, enabled: true, phase: "active" }));
  const gate = Promise.withResolvers();
  let flushCalls = 0;
  store.flushStrict = () => { flushCalls += 1; return gate.promise; };
  const pendingResult = HANDLERS.mentor_task_off(store, { taskId: "rd04-task", operationId: "op-rd04" });
  assert.ok(pendingResult && typeof pendingResult.then === "function", "有 flush 时工具通道返回可等待的结果（结算在 flush 之后）");
  assert.equal(flushCalls, 1, "返回前已发起持久化");
  const before = getOperationRecord(store, "op-rd04");
  assert.equal(before?.status, "pending", "flush 完成前台账必须仍是 pending");
  assert.equal(isOperationActive(store, "op-rd04"), true);
  assert.equal(pendingResult.ok, true, "同步结果字段透出（工具适配层同步后处理）");
  assert.equal(store.get().enabled, false, "handler 本身已生效");
  gate.resolve();
  const settled = await pendingResult;
  assert.equal(settled.ok, true, JSON.stringify(settled));
  const after = getOperationRecord(store, "op-rd04");
  assert.equal(after?.status, "done", "flush 完成后台账才结算 done");
  assert.equal(after?.error, undefined);
  assert.equal(after?.action, "mentor_task_off");
  assert.equal(after?.taskId, "rd04-task");
  assert.equal(after?.resultRevision, 2, "done 记录持久化后的 revision");
  assert.equal(isOperationActive(store, "op-rd04"), false);

  // (2) flush 失败：返回 E_PERSIST_FAILED，台账 failed 且带持久化失败信息
  const failStore = createMemoryStore(baseTask("rd04-fail", "session-rd04", { revision: 1, enabled: true, phase: "active" }));
  failStore.flushStrict = async () => { throw new Error("disk full"); };
  const awaitable = HANDLERS.mentor_task_off(failStore, { taskId: "rd04-fail", operationId: "op-rd04-fail" });
  const failure = await awaitable;
  assert.equal(failure.ok, false, "持久化失败不得返回成功");
  assert.equal(failure.code, ERR.PERSIST_FAILED);
  assert.equal(failure.code, "E_PERSIST_FAILED");
  assert.match(String(failure.message ?? ""), /状态持久化失败/);
  assert.equal(failure.details?.operationId, "op-rd04-fail");
  assert.match(String(failure.details?.cause ?? ""), /disk full/);
  const failRecord = getOperationRecord(failStore, "op-rd04-fail");
  assert.equal(failRecord?.status, "failed", "flush 失败必须让台账结算为 failed");
  assert.match(String(failRecord?.error ?? ""), /状态持久化失败/);
  assert.match(String(failRecord?.error ?? ""), /disk full/);
  assert.equal(isOperationActive(failStore, "op-rd04-fail"), false);

  // (3) outerOwned（外层命令已登记 operationId）：handler 不重复登记、也不提前结算
  const outerStore = createMemoryStore(baseTask("rd04-outer", "session-rd04", { revision: 1, enabled: true, phase: "active" }));
  outerStore.flushStrict = async () => {};
  markOperationStart(outerStore, { operationId: "op-outer", action: "mentor_task_pause", taskId: "rd04-outer" });
  const outerResult = HANDLERS.mentor_task_off(outerStore, { taskId: "rd04-outer", operationId: "op-outer" });
  assert.equal(typeof outerResult?.then, "undefined", "外层已持有 operationId 时保持原同步路径");
  assert.equal(outerResult.ok, true, JSON.stringify(outerResult));
  const outerRecord = getOperationRecord(outerStore, "op-outer");
  assert.equal(outerRecord?.status, "pending", "外层命令尚未结算，handler 不得抢先标 done");
  assert.equal(isOperationActive(outerStore, "op-outer"), true);
});

/* ------------------------------------------------------------------ *
 * RD-05 (goal-5) 集中错误目录 ERR.PERSIST_FAILED + rpc/command 行为
 * ------------------------------------------------------------------ */
test("RD-05 (goal-5) ERR.PERSIST_FAILED === \"E_PERSIST_FAILED\"，面板命令持久化失败返回该码（台账 failed）且成功路径等持久化", async (t) => {
  await tempRoot(t, "rd05");
  assert.equal(ERR.PERSIST_FAILED, "E_PERSIST_FAILED", "集中错误目录必须导出 E_PERSIST_FAILED");

  // (1) rpc/command 持久化失败：返回 ERR.PERSIST_FAILED（行为断言，与字面量双向对齐）
  const store = createMemoryStore(baseTask("rd05-task", "session-rd05", { revision: 3 }));
  store.flushStrict = async () => { throw new Error("disk full"); };
  const failed = await dispatchCommand(store, {
    action: "mentor_task_pause",
    params: { taskId: "rd05-task", revision: 3, operationId: "op-rd05" },
  }, async () => ({ ok: true, value: { paused: true } }));
  assert.equal(failed.ok, false, "持久化失败不得把成功结果返回给调用方");
  assert.equal(failed.error?.code, "E_PERSIST_FAILED", "rpc/command 必须返回 E_PERSIST_FAILED 字面量");
  assert.equal(failed.error?.code, ERR.PERSIST_FAILED, "与集中错误目录一致");
  assert.match(String(failed.error?.message ?? ""), /状态持久化失败/);
  assert.equal(failed.error?.details?.operationId, "op-rd05");
  assert.match(String(failed.error?.details?.cause ?? ""), /disk full/);
  assert.equal(failed.value, undefined, "失败信封不得携带 value");
  const record = getOperationRecord(store, "op-rd05");
  assert.equal(record?.status, "failed", "持久化失败必须让台账结算为 failed");
  assert.match(String(record?.error ?? ""), /状态持久化失败/);
  assert.match(String(record?.error ?? ""), /disk full/);
  assert.equal(isOperationActive(store, "op-rd05"), false);

  // (2) 对照：flush 成功路径 done，且返回前已等待持久化完成
  const okStore = createMemoryStore(baseTask("rd05-ok", "session-rd05", { revision: 1 }));
  let persisted = 0;
  okStore.flushStrict = async () => { persisted += 1; };
  const good = await dispatchCommand(okStore, {
    action: "mentor_task_pause",
    params: { taskId: "rd05-ok", revision: 1, operationId: "op-rd05-ok" },
  }, async () => ({ ok: true, value: { paused: true } }));
  assert.equal(good.ok, true, JSON.stringify(good));
  assert.deepEqual(good.value, { paused: true });
  assert.equal(persisted, 1, "命令返回前必须等待持久化完成");
  assert.equal(getOperationRecord(okStore, "op-rd05-ok")?.status, "done");
});
