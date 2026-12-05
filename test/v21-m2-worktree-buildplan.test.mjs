/**
 * v2.1 M2 · Shadow-Base 多波次 Worktree（彻底消灭 Wave 2 脏工作区崩溃，H1.1–H1.4）
 *          + 结构化三路合并兜底 + 可逆补丁气闸回滚 + 4-Hop Fail-Closed 可分解度与 Wave 0 契约建图（H5.1/H5.2）
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  runGit,
  probeGitWorktree,
  captureWaveBaseCommit,
  createWorkerWorktree,
  captureWorktreeDiff,
  mergeWorktreeSequential,
  revertAirlockPatch,
  cleanupWorktree,
} from "../src/runtime/worktree.js";
import { computeBlastRadius, analyzeDecomposability } from "../src/runtime/blast-radius.js";
import { buildContractPlan } from "../src/plan/parallelism.js";

async function makeTempGitRepo(files = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "mentor-v21-wt-"));
  await runGit(dir, ["init", "-b", "main"]);
  await runGit(dir, ["config", "user.name", "Test"]);
  await runGit(dir, ["config", "user.email", "test@local"]);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
  }
  await runGit(dir, ["add", "-A"]);
  await runGit(dir, ["commit", "-m", "init"]);
  return dir;
}

test("V21-M2-01 (H1.1 + H1.2 + H1.3): 真实多波次 Wave 1 -> Wave 2 Shadow-Base 零崩溃 + 气闸可逆回滚 + 零污染用户 HEAD", async () => {
  const repo = await makeTempGitRepo({
    "src/base.js": "export const BASE = 1;\n",
    "package.json": JSON.stringify({ name: "demo", version: "1.0.0" }, null, 2) + "\n",
  });
  try {
    const probe1 = await probeGitWorktree(repo);
    assert.equal(probe1.available, true);
    const initialHead = probe1.baseHead;

    // --- Wave 1：创建 worktree 写入 src/wave1.js 并合入主工作区（未提交！） ---
    const wb1 = await captureWaveBaseCommit({ repoRoot: repo, baseHead: initialHead });
    assert.equal(wb1.ok, true);
    const wt1 = await createWorkerWorktree({
      repoRoot: repo,
      batchId: "b1",
      stageId: "s1",
      attempt: 1,
      baseHead: initialHead,
      waveBaseCommit: wb1.waveBaseCommit,
    });
    assert.equal(wt1.ok, true);
    await writeFile(path.join(wt1.worktreePath, "src/wave1.js"), "export const W1 = 42;\n", "utf8");
    const diff1 = await captureWorktreeDiff({ worktreePath: wt1.worktreePath, stageId: "s1", attempt: 1 });
    assert.equal(diff1.ok, true);

    const m1 = await mergeWorktreeSequential({
      repoRoot: repo,
      baseHead: initialHead,
      expectedTreeSha: wb1.waveTreeSha,
      items: [{ ...wt1, stageId: "s1", ...diff1 }],
    });
    assert.equal(m1.ok, true);
    assert.equal(m1.results[0].status, "merged");
    assert.equal(m1.results[0].airlock.reversible, true);
    await cleanupWorktree({ repoRoot: repo, worktreePath: wt1.worktreePath, branch: wt1.branch, keepBranch: false });

    // 确认此时主工作区是脏的（Wave 1 未提交）且用户 HEAD 丝毫未动！
    const probe2 = await probeGitWorktree(repo);
    assert.equal(probe2.baseHead, initialHead, "用户 HEAD 绝不被影子树修改");
    assert.ok(probe2.dirtyFiles.some((f) => f.includes("wave1.js")));

    // --- Wave 2：在脏主工作区上捕获影子树快照，Wave 2 worktree 必须直接看到 src/wave1.js！ ---
    const wb2 = await captureWaveBaseCommit({ repoRoot: repo, baseHead: initialHead });
    assert.equal(wb2.ok, true);
    assert.equal(wb2.hasDirtyOverlay, true);
    const wt2 = await createWorkerWorktree({
      repoRoot: repo,
      batchId: "b2",
      stageId: "s2",
      attempt: 1,
      baseHead: initialHead,
      waveBaseCommit: wb2.waveBaseCommit,
    });
    assert.equal(wt2.ok, true);
    const seenW1 = await readFile(path.join(wt2.worktreePath, "src/wave1.js"), "utf8");
    assert.match(seenW1, /W1 = 42/, "Wave 2 worktree 必须无缝看到 Wave 1 已合入但未提交的文件！");

    await writeFile(path.join(wt2.worktreePath, "src/wave2.js"), "import { W1 } from './wave1.js';\nexport const W2 = W1 + 1;\n", "utf8");
    const diff2 = await captureWorktreeDiff({ worktreePath: wt2.worktreePath, stageId: "s2", attempt: 1 });
    const m2 = await mergeWorktreeSequential({
      repoRoot: repo,
      baseHead: initialHead,
      expectedTreeSha: wb2.waveTreeSha,
      items: [{ ...wt2, stageId: "s2", ...diff2 }],
    });
    assert.equal(m2.ok, true);
    assert.equal(m2.results[0].status, "merged");
    await cleanupWorktree({ repoRoot: repo, worktreePath: wt2.worktreePath, branch: wt2.branch, keepBranch: false });

    // H1.3 可逆补丁气闸：若 Wave 2 异步 Show 判 revise，可干净逆转 Wave 2 且保留 Wave 1！
    const rev = await revertAirlockPatch({ repoRoot: repo, patch: m2.results[0].airlock.patch, stageId: "s2" });
    assert.equal(rev.ok, true);
    const w1StillThere = await readFile(path.join(repo, "src/wave1.js"), "utf8");
    assert.match(w1StillThere, /W1 = 42/);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("V21-M2-02: 结构化三路合并自动化解并行修改 JSON 不同键的相邻行假冲突", async () => {
  const repo = await makeTempGitRepo({
    "config.json": JSON.stringify({ a: 1, b: 2 }, null, 2) + "\n",
  });
  try {
    const probe = await probeGitWorktree(repo);
    const wb = await captureWaveBaseCommit({ repoRoot: repo, baseHead: probe.baseHead });
    const wtA = await createWorkerWorktree({ repoRoot: repo, batchId: "b", stageId: "sA", baseHead: probe.baseHead, waveBaseCommit: wb.waveBaseCommit });
    const wtB = await createWorkerWorktree({ repoRoot: repo, batchId: "b", stageId: "sB", baseHead: probe.baseHead, waveBaseCommit: wb.waveBaseCommit });

    await writeFile(path.join(wtA.worktreePath, "config.json"), JSON.stringify({ a: 1, b: 2, featA: true }, null, 2) + "\n", "utf8");
    await writeFile(path.join(wtB.worktreePath, "config.json"), JSON.stringify({ a: 1, b: 2, featB: true }, null, 2) + "\n", "utf8");

    const dA = await captureWorktreeDiff({ worktreePath: wtA.worktreePath, stageId: "sA" });
    const dB = await captureWorktreeDiff({ worktreePath: wtB.worktreePath, stageId: "sB" });

    const m = await mergeWorktreeSequential({
      repoRoot: repo,
      baseHead: probe.baseHead,
      expectedTreeSha: wb.waveTreeSha,
      items: [
        { ...wtA, stageId: "sA", ...dA },
        { ...wtB, stageId: "sB", ...dB },
      ],
      enableStructuralMerge: true,
    });
    assert.equal(m.ok, true, "两个 Worker 修改 JSON 不同键应通过结构化三路合并无冲突合入");
    assert.equal(m.results[1].mergeStrategy, "structural-3way");
    const mergedCfg = JSON.parse(await readFile(path.join(repo, "config.json"), "utf8"));
    assert.deepEqual(mergedCfg, { a: 1, b: 2, featA: true, featB: true });

    await cleanupWorktree({ repoRoot: repo, worktreePath: wtA.worktreePath, branch: wtA.branch });
    await cleanupWorktree({ repoRoot: repo, worktreePath: wtB.worktreePath, branch: wtB.branch });
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("V21-M2-03 (H5.1 + H5.2): 4-Hop 反向导入闭包、Hub 隔离、Fail-Closed 可分解度与 Wave 0 契约建图", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "mentor-v21-graph-"));
  try {
    // 构造 4-Hop 链：d -> c -> b -> a，外加独立模块 x, y 与 6 个导入 core.js 的 Hub
    const files = {
      "src/a.js": "export const A = 1;\n",
      "src/b.js": "export * from './a.js';\n",
      "src/c.js": "import { A } from './b.js';\nexport const C = A;\n",
      "src/d.js": "import { C } from './c.js';\nexport const D = C;\n",
      "src/x.js": "export const X = 1;\n",
      "src/y.js": "export const Y = 2;\n",
      "src/core.js": "export const CORE = true;\n",
      "src/u1.js": "import { CORE } from './core.js';\n",
      "src/u2.js": "import { CORE } from './core.js';\n",
      "src/u3.js": "import { CORE } from './core.js';\n",
      "src/u4.js": "import { CORE } from './core.js';\n",
      "src/u5.js": "import { CORE } from './core.js';\n",
    };
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, content, "utf8");
    }

    const br = computeBlastRadius({ workspaceRoot: dir, changedFiles: ["src/a.js", "src/core.js"] });
    assert.equal(br.ok, true);
    assert.ok(br.reverseImporters.includes("src/d.js"), "4-Hop 闭包必须穿透 barrel export* 追到 src/d.js");
    assert.ok(br.hubFiles.includes("src/core.js"), "inDegree >= 5 的 core.js 必须被标为 Hub 文件");

    // H5.2 Fail-Closed：大量不受支持的扩展名（.sql/.yml > 20%）必须退回串行
    const failClosed = analyzeDecomposability({
      workspaceRoot: dir,
      stages: [
        { id: "s1", writePaths: ["db/001.sql"] },
        { id: "s2", writePaths: ["deploy/app.yml"] },
      ],
    });
    assert.equal(failClosed.decomposable, false);
    assert.equal(failClosed.score, 0);
    assert.equal(failClosed.recommendedMaxParallel, 1);

    // H5.1 Wave 0 契约锁：core.js (Hub) 编入 Wave 0，独立 x.js / y.js 并入 Wave 1 并生成契约卡
    const decomp = analyzeDecomposability({
      workspaceRoot: dir,
      stages: [
        { id: "s0", writePaths: ["src/core.js"] },
        { id: "s1", writePaths: ["src/x.js"], dependsOn: ["s0"] },
        { id: "s2", writePaths: ["src/y.js"], dependsOn: ["s0"] },
      ],
      maxParallel: 8,
    });
    const plan = buildContractPlan(
      [
        { id: "s0", writePaths: ["src/core.js"] },
        { id: "s1", writePaths: ["src/x.js"], dependsOn: ["s0"] },
        { id: "s2", writePaths: ["src/y.js"], dependsOn: ["s0"] },
      ],
      { maxParallel: 8, decomposability: decomp },
    );
    assert.deepEqual(plan.wave0StageIds, ["s0"]);
    assert.deepEqual(plan.waves, [["s0"], ["s1", "s2"]]);
    assert.ok(plan.effectiveMaxParallel <= 4, "自动并发扇出硬封顶 <= 4");
    assert.match(plan.contractCard, /Wave 0 锁定契约卡/);

    // P1-5：coupledPairs 绝不排进同一波次，且乱序输入拓扑排序后仍正确识别 Wave 0
    const coupledPlan = buildContractPlan(
      [
        { id: "s2", writePaths: ["src/b.js"], dependsOn: ["s0"] },
        { id: "s1", writePaths: ["src/a.js"], dependsOn: ["s0"] },
        { id: "s0", writePaths: ["src/types.js"], dependsOn: [] },
      ],
      { maxParallel: 4, decomposability: { decomposable: true, hubStages: [], coupledPairs: [["s1", "s2"]] } },
    );
    assert.deepEqual(coupledPlan.wave0StageIds, ["s0"]);
    assert.equal(coupledPlan.waves.some((w) => w.includes("s1") && w.includes("s2")), false, "coupledPairs 严禁并发在同波次");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
