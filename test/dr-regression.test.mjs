import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { captureWorkspaceSnapshot, rollbackToSnapshot } from "../src/runtime/workspace-diff.js";
import { exportTaskPassport, importTaskPassport } from "../src/runtime/task-passport.js";
import { createAdminActions } from "../src/adapter/admin-actions.js";
import { runStagePreGate } from "../src/adapter/stage-pipeline.js";
import { computeDiffFingerprint } from "../src/runtime/verification-intel.js";

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mentor-dr-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const ws = path.join(root, "ws"), stateDir = path.join(root, "state");
  await fs.mkdir(ws);
  await fs.mkdir(stateDir);
  const opts = { workspaceRoot: ws, stateDir, taskId: "dr" };
  const task = { id: "dr", workspaceRoot: ws, objective: "verify", phase: "active", revision: 1,
    enabled: true, planVersion: 1, approvedPlanVersion: 1, stages: [], criteria: [], nodeRuns: [] };
  let current = task;
  const store = { get: () => current, set: v => current = v, restoreMemory: v => current = v, settings: { stateDir } };
  const snap = () => captureWorkspaceSnapshot({ ...opts, saveBlobs: true });
  const write = (name, value) => fs.writeFile(path.join(ws, name), value);
  const pack = async () => {
    const out = await exportTaskPassport({ task, stateDir });
    assert.ok(out.ok, out.message);
    return out.passport;
  };
  const load = (passport, extra = {}) => importTaskPassport({ ...opts, passport, targetStore: store, targetSessionId: "dest", ...extra });
  const change = (workspaceRoot = ws) => createAdminActions({}).tryHandleMainOnlyAction("mentor_workspace_set", { workspaceRoot }, { store, task: store.get() });
  const policy = async data => {
    await fs.mkdir(path.join(ws, ".mentor"), { recursive: true });
    await write(".mentor/policy.json", JSON.stringify(data));
  };
  return { ws, stateDir, task, store, snap, write, pack, load, change, policy,
    rollback: targetSnapshot => rollbackToSnapshot({ ...opts, targetSnapshot, force: true }) };
}

async function gate(f, id) {
  return (await runStagePreGate({ store: f.store, task: f.task, args: { stageId: id, attempt: 2 }, human: false, cfg: { stateDir: f.stateDir } })).hostDiffResult;
}

const sha256 = text => createHash("sha256").update(text, "utf8").digest("hex");

test("DR-01 archive wait revision advance rejects stale passport without replacing", async t => {
  const f = await setup(t);
  const p = await f.pack();
  f.store.set({ ...f.task, revision: 3 });
  let archivedRev = null, cancelled = false;
  const r = await f.load(p, {
    replaceActive: true,
    archiveExisting: async s => {
      archivedRev = s.get().revision;
      s.set({ ...s.get(), revision: archivedRev + 1 });
    },
    cancelExistingRuntime: async () => { cancelled = true; },
  });
  assert.equal(archivedRev, 3);
  assert.equal(r.ok, false);
  assert.equal(r.reason, "stale-passport");
  assert.equal(cancelled, false);
  assert.equal(f.store.get().revision, 4);
  assert.equal(f.store.get().passportImportedAt, undefined);

  const g = await setup(t);
  const p2 = await g.pack();
  g.store.set({ ...g.task, revision: 3 });
  let archivedRev2 = null;
  const ok = await g.load(p2, { replaceActive: true, archiveExisting: s => { archivedRev2 = s.get().revision; } });
  assert.equal(ok.ok, true, ok.message);
  assert.equal(archivedRev2, 3);
  assert.equal(g.store.get().revision, 4);
  assert.equal(typeof g.store.get().passportImportedAt, "number");
});

test("DR-02 write failure after runtime cancel yields recoverable paused task", async t => {
  const f = await setup(t);
  const p = await f.pack();
  f.store.set({
    ...f.task,
    nodeRuns: [{ stageId: "a", status: "running", attempt: 1 }],
    reviewJobs: [{ id: "rj1", status: "running" }],
  });
  f.store.flushStrict = async () => { throw new Error("disk full"); };
  let cancelled = false;
  const r = await f.load(p, { cancelExistingRuntime: async () => { cancelled = true; } });
  assert.equal(cancelled, true);
  assert.equal(r.ok, false);
  assert.equal(r.reason, "passport-write-failed");
  const cur = f.store.get();
  assert.equal(cur.phase, "paused");
  assert.equal(cur.pauseReason, "recovery-failed");
  assert.equal(cur.prePausePhase, "active");
  assert.ok(String(cur.passportImportError?.message ?? "").includes("disk full"));
  assert.equal(cur.nodeRuns[0].status, "rework");
  assert.equal(cur.reviewJobs[0].status, "failed");
  assert.equal(cur.ownershipGeneration, undefined);
});

test("DR-03 raised approval requirement revokes old approval on import", async t => {
  const f = await setup(t);
  const p = await f.pack();
  assert.equal(p.task.approvedPlanVersion, 1);
  assert.equal(p.task.requireApproval, false);
  await f.policy({ requireApproval: true });
  f.store.set(null);
  const r = await f.load(p);
  assert.equal(r.ok, true, r.message);
  assert.equal(r.approvalRevoked, true);
  const cur = f.store.get();
  assert.equal(cur.phase, "awaiting-approval");
  assert.equal(cur.requireApproval, true);
  assert.equal(cur.approvedPlanVersion, null);

  // paused / archived 任务走恢复路径导入时，同样不能绕过新提高的审批要求
  for (const phase of ["paused", "archived"]) {
    const g = await setup(t);
    g.task.phase = phase;
    if (phase === "paused") {
      g.task.prePausePhase = "active";
      g.task.pauseReason = "user";
    } else {
      g.task.preArchivePhase = "active";
    }
    const p2 = await g.pack();
    assert.equal(p2.task.phase, phase);
    assert.equal(p2.task.requireApproval, false);
    await g.policy({ requireApproval: true });
    g.store.set(null);
    const r2 = await g.load(p2);
    assert.equal(r2.ok, true, `${phase}: ${r2.message}`);
    assert.equal(r2.approvalRevoked, true, `${phase} 应撤销旧批准`);
    const cur2 = g.store.get();
    assert.equal(cur2.phase, "awaiting-approval", `${phase} 恢复后应进入 awaiting-approval`);
    assert.equal(cur2.requireApproval, true, `${phase} 恢复后应要求人工批准`);
    assert.equal(cur2.approvedPlanVersion, null, `${phase} 恢复后旧批准版本应清零`);
  }
});

test("DR-04 completed without verifiable evidence is rejected then force-reopened", async t => {
  const f = await setup(t);
  f.task.phase = "completed";
  await f.write("done.txt", "finished");
  const p = await f.pack();
  assert.deepEqual(p.evidenceFingerprints, {});
  f.store.set(null);
  const denied = await f.load(p);
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, "completed-unverified");
  assert.equal(f.store.get(), null);
  const forced = await f.load(p, { force: true });
  assert.equal(forced.ok, true, forced.message);
  assert.equal(forced.completedReopenedForReview, true);
  const cur = f.store.get();
  assert.equal(cur.phase, "active");
  assert.equal(cur.completedAt, null);
});

test("DR-04b completed task with changed workspace snapshot is rejected as completed-unverified", async t => {
  const f = await setup(t);
  f.task.phase = "completed";
  await f.write("done.txt", "finished");
  const p = await f.pack();
  assert.equal(p.workspaceFingerprint?.ok, true);
  assert.deepEqual(p.evidenceFingerprints, {});
  await f.write("late.txt", "added after passport export");
  f.store.set(null);
  const denied = await f.load(p);
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, "completed-unverified");
  assert.match(denied.message, /复核/);
  assert.ok(denied.message.includes("--force"), denied.message);
  assert.equal(denied.verify?.workspaceDrifted, true);
  assert.equal(denied.verify?.proofBasis, "workspace-drifted");
  assert.equal(f.store.get(), null);
});

test("DR-04c completed task with unavailable snapshot is rejected as completed-unverified", async t => {
  const f = await setup(t);
  f.task.phase = "completed";
  f.task.workspaceRoot = path.join(f.ws, "..", "missing-workspace");
  const p = await f.pack();
  assert.equal(p.workspaceFingerprint?.ok, false);
  assert.equal(typeof p.workspaceFingerprint?.reason, "string");
  f.store.set(null);
  const denied = await f.load(p);
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, "completed-unverified");
  assert.match(denied.message, /复核/);
  assert.ok(denied.message.includes("--force"), denied.message);
  assert.equal(denied.verify?.workspaceUnverifiable, true);
  assert.equal(denied.verify?.proofBasis, "unverifiable");
  assert.equal(f.store.get(), null);
});

test("DR-05 workspace switch rejects when revision advances during waits", async t => {
  const f = await setup(t);
  f.task.workspaceRoot = f.stateDir;
  let bumped = false;
  f.store.settings = {
    get stateDir() {
      if (!bumped) {
        bumped = true;
        const cur = f.store.get();
        f.store.set({ ...cur, revision: (cur.revision ?? 0) + 1 });
      }
      return f.stateDir;
    },
  };
  await assert.rejects(f.change(), err => err?.code === "E_WORK_PENDING" || err?.code === "E_ILLEGAL_TRANSITION");
  assert.equal(bumped, true);
  assert.equal(f.store.get().revision, 2);
  assert.equal(path.resolve(f.store.get().workspaceRoot), path.resolve(f.stateDir));

  const g = await setup(t);
  g.task.workspaceRoot = g.stateDir;
  const ok = await g.change();
  assert.equal(ok.ok, true, ok.message);
  assert.equal(path.resolve(g.store.get().workspaceRoot), path.resolve(g.ws));
});

test("DR-06 verified sibling receipt is attributed elsewhere while unknown change stays undeclared", async t => {
  const f = await setup(t);
  f.task.stages = [
    { id: "a", writePaths: ["a.txt"] },
    { id: "b", writePaths: ["b.txt"] },
    { id: "c", writePaths: ["c.txt"], dependsOn: ["a"] },
  ];
  await f.write("a.txt", "a");
  await f.write("seed.txt", "seed");
  const base = await f.snap();
  f.task.stageCheckpoints = { c: base };
  await f.write("b.txt", "sibling-content");
  await f.write("unknown.txt", "nobody wrote this");
  f.task.nodeRuns = [{
    stageId: "b", status: "accepted", attempt: 1,
    reports: [{ planVersion: 1, evidenceFiles: [{ file: "b.txt", textSha256: sha256("sibling-content") }] }],
  }];
  const r = await gate(f, "c");
  assert.equal(r?.ok, true, r?.reason);
  assert.deepEqual(r.audit.undeclaredFiles, ["unknown.txt"]);
  assert.deepEqual(r.audit.outsideWritePaths, ["unknown.txt"]);
  assert.equal(r.audit.attributedElsewhere?.length, 1);
  assert.deepEqual(r.audit.attributedElsewhere[0], { path: "b.txt", stageId: "b" });
  assert.deepEqual(r.allChangedFiles.map(x => x.path).sort(), ["b.txt", "unknown.txt"]);
});

test("DR-07 sibling file change does not bypass zero-delta guard", async t => {
  const f = await setup(t);
  f.task.stages = [{ id: "a", writePaths: ["file.txt"] }, { id: "b", writePaths: ["sib.txt"] }];
  f.task.stageCheckpoints = { a: await f.snap() };
  await f.write("file.txt", "hello");
  const first = await gate(f, "a");
  assert.equal(first?.ok, true, first?.reason);
  const fp = computeDiffFingerprint(first.unifiedDiff, first.allChangedFiles);
  f.task.lastDiffAudits = { a: { ...first.audit, diffFingerprint: fp, scopeDiffFingerprint: fp } };
  await f.write("sib.txt", "sibling change");
  const sibSnap = await f.snap();
  assert.notEqual(sibSnap.manifestDigest, first.currentSnapshot.manifestDigest);
  const err = await gate(f, "a").then(() => null, e => e);
  assert.ok(err, "兄弟阶段改动后应被零增量守卫拦截");
  assert.equal(err.code, "E_PRECHECK_FAILED");
  assert.match(err.message, /Zero-Delta/);
  assert.ok(err.message.includes(fp), `message 应含 Zero-Delta 指纹 ${fp}，实际：${err.message}`);
  assert.equal(err.details?.zeroDelta?.blocked, true);
  assert.equal(err.details?.zeroDelta?.isZeroDelta, true);
  assert.equal(err.details?.zeroDelta?.previousFingerprint, fp);
  assert.equal(err.details?.zeroDelta?.currentFingerprint, fp);
});

test("DR-08 focus path matched by ignore is excluded and survives rollback", async t => {
  const f = await setup(t);
  await f.write(".mentorignore", "ignored\n");
  await fs.mkdir(path.join(f.ws, "ignored"), { recursive: true });
  await f.write("ignored/prio.txt", "v1");
  await f.write("note.txt", "base");
  const snap = await captureWorkspaceSnapshot({
    workspaceRoot: f.ws, stateDir: f.stateDir, taskId: f.task.id, saveBlobs: true,
    focusPaths: ["ignored/prio.txt"],
  });
  assert.equal(snap.ok, true);
  assert.equal(snap.mode, "manifest");
  assert.equal(snap.fileCount, 2);
  assert.ok(snap.skippedIgnored >= 1);
  assert.ok(snap.focusPaths.includes("ignored/prio.txt"));
  await f.write("note.txt", "changed");
  await f.write("ignored/prio.txt", "v2");
  const rb = await f.rollback(snap);
  assert.equal(rb.ok, true, rb.message ?? rb.reason);
  assert.equal(await fs.readFile(path.join(f.ws, "note.txt"), "utf8"), "base");
  assert.equal(await fs.readFile(path.join(f.ws, "ignored/prio.txt"), "utf8"), "v2");
  assert.ok(!(rb.deletedFiles ?? []).includes("ignored/prio.txt"));
});

test("DR-09 ignore rule deletion, replacement and reorder all block rollback", async t => {
  const f = await setup(t);
  await f.write(".mentorignore", "dist\nbuild\ncache\n");
  await f.write("keep.txt", "keep");
  const base = await f.snap();
  const cases = [
    ["deleted", "dist\nbuild\n"],
    ["replaced", "dist\nbuild\nother\n"],
    ["reordered", "build\ndist\ncache\n"],
  ];
  for (const [label, content] of cases) {
    await f.write(".mentorignore", content);
    const rb = await f.rollback(base);
    assert.equal(rb.ok, false, label);
    assert.equal(rb.reason, "rollback-ignore-scope-changed", label);
  }
  assert.equal(await fs.readFile(path.join(f.ws, "keep.txt"), "utf8"), "keep");
});
