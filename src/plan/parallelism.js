import { findWriteConflicts, normalizeMaxParallel } from "../tools/parallel.js";

/**
 * 并行度分析（纯函数，不依赖 DSH）。
 *
 * 为什么需要它：并行上限再高也受计划形状限制 —— s1→s2→s3→s4 这种链式计划，
 * 上限 16 也只能同时跑 1 个。所以把「计划能不能并行」变成提交计划时就能看到的数字，
 * 而不是执行时的体感。
 *
 * 输出：波浪分层（waves）、最大并行宽度（maxWidth）、关键路径长度、
 * 串行轮数、本可并行却被串起来的节点数，以及针对宽度=1 计划的拆分建议。
 */

/**
 * @typedef {{id:string, dependsOn?:string[], writePaths?:string[]}} Stage
 */

/** 按 dependsOn 做拓扑分层：第 n 层 = 前 n-1 层全部就绪后才能开始的节点 */
export function computeWaves(stages) {
  const list = Array.isArray(stages) ? stages : [];
  const byId = new Map(list.map((s) => [s.id, s]));
  const done = new Set();
  const waves = [];
  let guard = 0;

  while (done.size < list.length && guard <= list.length + 1) {
    guard += 1;
    const layer = list
      .filter((s) => !done.has(s.id))
      .filter((s) => (s.dependsOn ?? []).every((d) => byId.has(d) && done.has(d)))
      .map((s) => s.id);
    if (layer.length === 0) break; // 有环或依赖缺失，剩余节点不参与分层
    for (const id of layer) done.add(id);
    waves.push(layer);
  }

  return { waves, leftover: list.filter((s) => !done.has(s.id)).map((s) => s.id) };
}

/** 关键路径长度（这里取分层轮数：每轮只能等上一轮全部结束） */
export function countCriticalPath(stages) {
  return computeWaves(stages).waves.length;
}

/**
 * 并行度总报告。
 *
 * @param {Stage[]} stages
 * @returns {{maxWidth:number, waves:string[][], criticalPathLength:number, serialRounds:number, parallelizableCount:number, nodeCount:number, leftover:string[]}}
 */
export function computeParallelism(stages, options = {}) {
  const list = Array.isArray(stages) ? stages : [];
  const { waves, leftover } = computeWaves(list);
  const maxWidth = waves.reduce((m, w) => Math.max(m, w.length), 0);
  const serialRounds = waves.length;

  // 本可并行却被串起来：分层里宽度>1 的轮次带来的「本可同时」机会，
  // 用「节点数 - 轮数」衡量 —— 差越大说明并行被利用得越多。
  const parallelizableCount = Math.max(0, list.length - leftover.length - serialRounds);

  const schedule = executionWaves(list, options.maxParallel);
  // 仅检查可同波次并发的阶段写域冲突（避免对合法串行链 s1 -> s2 误报冲突）
  const stageById = new Map(list.map((s) => [s.id, s]));
  const writeConflicts = [];
  for (const waveIds of waves) {
    if (waveIds.length < 2) continue;
    const waveStages = waveIds.map((id) => stageById.get(id)).filter(Boolean);
    writeConflicts.push(...findWriteConflicts(waveStages));
  }
  return {
    executionWaves: schedule.waves,
    usableParallelism: schedule.maxWidth,
    executionRounds: schedule.waves.length,
    maxParallel: schedule.maxParallel,
    writeConflicts,
    nodeCount: list.length,
    maxWidth,
    waves,
    criticalPathLength: waves.length,
    serialRounds,
    parallelizableCount,
    leftover,
  };
}

/**
 * 拆分建议：只在「节点 ≥3 且当前宽度 =1」时给，避免噪音。
 *
 * @param {Stage[]} stages
 * @param {ReturnType<typeof computeParallelism>} [report] 可传入已算好的报告
 * @returns {{needed:boolean, reason:string, suggestions:string[]}}
 */
export function suggestSplit(stages, report) {
  const list = Array.isArray(stages) ? stages : [];
  const r = report ?? computeParallelism(list);

  if (list.length < 3) {
    return { needed: false, reason: "节点少于 3 个，拆并行没有收益", suggestions: [] };
  }
  if (r.maxWidth > 1) {
    return { needed: false, reason: `当前已有宽度 ${r.maxWidth} 的并行轮次`, suggestions: [] };
  }

  const suggestions = [
    "按文件粒度拆：把同一阶段要改的多个互不相干的文件拆成多个节点，各自声明 writePaths，可同轮并发。",
    "按三分类拆：设计 / 实现 / 回归 三类里，同一类内部的独立项可以并行，跨类保持依赖。",
    "逐条说明依赖：只保留确实需要前序产物的边；独立调查、不同文件实现可并行，最后单列集成节点。不能为了凑并发移除真实依赖。",
  ];

  return {
    needed: true,
    reason: `${list.length} 个节点的计划宽度恒为 1（完全串行）`,
    suggestions,
  };
}

/** 生成写进 reviewer 提示的一句话，让规划期审查必须看并行度 */
export function reviewerHint(report) {
  const r = report ?? { maxWidth: 0, serialRounds: 0, nodeCount: 0 };
  if (r.nodeCount <= 1) return "单节点计划，无需评估并行度。";
  if (r.maxWidth > 1) {
    return `并行度：${r.nodeCount} 节点 / ${r.serialRounds} 轮 / 最大宽度 ${r.maxWidth}（存在并行轮次）。`;
  }
  if (r.nodeCount === 2) {
    return "并行度：2 节点 / 2 轮（小规模因果串行，无需为凑并行强行拆细）。";
  }
  return `并行度：${r.nodeCount} 节点 / ${r.serialRounds} 轮 / 最大宽度 1（完全串行）——请要求作者说明为何不能拆并行。`;
}

/** 在已声明依赖、写域和并发上限内计算可执行批次，不修改用户计划。 */
export function executionWaves(stages, maxParallel) {
  const limit = normalizeMaxParallel(maxParallel);
  const list = Array.isArray(stages) ? stages : [];
  const done = new Set();
  const waves = [];
  while (done.size < list.length) {
    const candidates = list.filter((stage) => !done.has(stage.id) &&
      (stage.dependsOn ?? []).every((dependency) => done.has(dependency)));
    const selected = [];
    for (const stage of candidates) {
      if (selected.length >= limit) break;
      if (!findWriteConflicts([...selected, stage]).length) selected.push(stage);
    }
    if (!selected.length) break;
    waves.push(selected.map((stage) => stage.id));
    selected.forEach((stage) => done.add(stage.id));
  }
  return { waves, maxParallel: limit, maxWidth: Math.max(0, ...waves.map((wave) => wave.length)),
    leftover: list.filter((stage) => !done.has(stage.id)).map((stage) => stage.id) };
}

/** 根据当前状态推荐一个无写冲突的派发批次；真实准入仍由 handler 校验。 */
export function recommendParallelBatch(stages, readyNodeIds, runningNodeIds = [], maxParallel) {
  const limit = normalizeMaxParallel(maxParallel);
  const ready = new Set(readyNodeIds ?? []);
  const running = new Set(runningNodeIds ?? []);
  const active = (stages ?? []).filter((stage) => running.has(stage.id));
  const selected = [];
  for (const stage of stages ?? []) {
    if (!ready.has(stage.id) || running.has(stage.id)) continue;
    if (selected.length >= Math.max(0, limit - active.length)) break;
    if (!findWriteConflicts([...active, ...selected, stage]).length) selected.push(stage);
  }
  return { stageIds: selected.map((stage) => stage.id), activeCount: active.length,
    maxParallel: limit, availableSlots: Math.max(0, limit - active.length) };
}

const CONTRACT_PATH_RE = /(?:^|\/)(?:types?|contracts?|schemas?|interfaces?|constants?|rpc|index\.[cm]?[jt]sx?|machine\.js|errors\.js|package\.json)(?:\/|$|\.)/iu;

/**
 * v2.1 M2 + H5.1：契约先行 BuildPlan（对齐 NP-Bench Algorithm 1 + Co-Coder Hub 隔离 + STALE 130-Token 契约卡）。
 *
 * 1. 自动识别修改公共接口/类型/Schema/Hub 文件的阶段，固定编入串行 Wave 0（契约锁）；
 * 2. Wave 1+ 按写域互斥 + 并发甜点区封顶（<=4）贪心图着色分波；
 * 3. 生成 ~130-Token 只读契约不变量卡片（contractCard），供 Wave 1+ 并行 Worker 消费且禁止修改 Wave 0 文件。
 */
export function buildContractPlan(stages, { maxParallel = 4, decomposability = null } = {}) {
  const rawList = Array.isArray(stages) ? stages.filter((s) => s?.id) : [];
  const safeCap = Math.max(1, Math.min(normalizeMaxParallel(maxParallel), 4));
  const hubSet = new Set(Array.isArray(decomposability?.hubStages) ? decomposability.hubStages : []);

  // P1-5：先按依赖拓扑排序，消除输入顺序对 Wave 0 分类的影响
  const { waves: topoWaves, leftover: topoLeftover } = computeWaves(rawList);
  const byId = new Map(rawList.map((s) => [s.id, s]));
  const list = [...topoWaves.flat(), ...topoLeftover].map((id) => byId.get(id)).filter(Boolean);

  // 构建耦合边集合（P1-5：coupledPairs 绝不安排在同一波次并发）
  const coupledMap = new Map();
  for (const pair of Array.isArray(decomposability?.coupledPairs) ? decomposability.coupledPairs : []) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const [a, b] = pair;
    if (!coupledMap.has(a)) coupledMap.set(a, new Set());
    if (!coupledMap.has(b)) coupledMap.set(b, new Set());
    coupledMap.get(a).add(b);
    coupledMap.get(b).add(a);
  }

  const wave0Stages = [];
  const wave0IdSet = new Set();
  const restStages = [];
  for (const s of list) {
    const writes = Array.isArray(s.writePaths) ? s.writePaths : [];
    const isContractStage = hubSet.has(s.id) ||
      s.isContractWave === true ||
      writes.some((p) => CONTRACT_PATH_RE.test(String(p).replace(/\\/gu, "/")));
    const hasDepsOutsideWave0 = (s.dependsOn ?? []).some((d) => !wave0IdSet.has(d));
    if (isContractStage && !hasDepsOutsideWave0 && list.length >= 2) {
      wave0Stages.push(s);
      wave0IdSet.add(s.id);
    } else {
      restStages.push(s);
    }
  }

  // 若开启 Fail-Closed 且 decomposability 明确判定不可分解，则强制退回串行
  const effectiveCap = decomposability && decomposability.decomposable === false ? 1 : safeCap;
  const wave0Ids = wave0Stages.map((s) => s.id);
  const wave0Files = [...new Set(wave0Stages.flatMap((s) => s.writePaths ?? []))];

  const waves = [];
  if (wave0Ids.length > 0) {
    const w0Sched = executionWaves(wave0Stages, 1);
    waves.push(...w0Sched.waves);
  }
  if (restStages.length > 0) {
    // 遵守依赖 + 写域互斥 + coupledPairs 互斥 + Hub 阶段独立成波（禁止与任何兄弟并发）
    const done = new Set(wave0Ids);
    const remaining = [...restStages];
    let guard = 0;
    while (done.size < wave0Ids.length + restStages.length && guard <= restStages.length + 1) {
      guard += 1;
      const candidates = remaining.filter((s) => !done.has(s.id) && (s.dependsOn ?? []).every((d) => done.has(d)));
      if (!candidates.length) break;
      const selected = [];
      for (const stage of candidates) {
        if (selected.length >= effectiveCap) break;
        const isHub = hubSet.has(stage.id);
        if (isHub && selected.length > 0) continue;
        if (selected.some((sel) => hubSet.has(sel.id))) break;
        if (selected.some((sel) => coupledMap.get(stage.id)?.has(sel.id))) continue;
        if (!findWriteConflicts([...selected, stage]).length) {
          selected.push(stage);
          if (isHub) break;
        }
      }
      if (!selected.length) break;
      waves.push(selected.map((s) => s.id));
      for (const s of selected) done.add(s.id);
    }
  }

  const maxWidth = waves.reduce((m, w) => Math.max(m, w.length), 0);
  const contractCard = wave0Files.length > 0
    ? `[Wave 0 锁定契约卡 · 仅只读消费，Wave 1+ 严禁修改] 锁定阶段：${wave0Ids.join(", ")}；锁定文件：${wave0Files.slice(0, 8).join(", ")}；不变量：所有并行 Worker 必须严格遵守 Wave 0 已导出的函数签名、数据结构与错误码，禁止擅自改写公共接口。`
    : "";

  return {
    waves,
    wave0StageIds: wave0Ids,
    wave0LockedFiles: wave0Files,
    maxWidth,
    effectiveMaxParallel: effectiveCap,
    contractCard,
    autoParallelEligible: maxWidth >= 2 && (decomposability ? decomposability.decomposable !== false : true),
  };
}
