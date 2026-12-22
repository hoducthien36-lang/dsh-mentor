import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

import {
  captureWorkspaceSnapshot,
  computeStageDiffAudit,
  readFileDiffExcerpt,
  rollbackToSnapshot,
} from "../src/runtime/workspace-diff.js";
import { createAdminActions } from "../src/adapter/admin-actions.js";
import {
  mergeWorktreeSequential,
  revertStructuralMerge,
} from "../src/runtime/worktree.js";
import { structuralMergeImports } from "../src/runtime/structural-merge.js";
import {
  resolveNodeExecutable,
  runAutoSyntaxPrechecks,
  runAutoSyntaxPrechecksAll,
  runScopedChangedTestPrechecks,
  scrubbedEnv,
} from "../src/runtime/prechecks.js";
import { runStagePreGate, collectStagePrechecks } from "../src/adapter/stage-pipeline.js";
import { createWorkerOrchestrator, recordRuntimeWorker } from "../src/adapter/worker-runtime.js";
import { scheduleTeam } from "../src/runtime/team-runtime.js";
import { applyBoundReview } from "../src/runtime/checkpoints.js";
import { buildReviewCoverageLedger } from "../src/review/coverage-ledger.js";
import { runDiffScopedMutationTest, verifyFailToPass } from "../src/runtime/diff-mutation.js";
import { createPersistentStore, createStore } from "../src/adapter/store-factory.js";
import { takeoverTaskSession } from "../src/runtime/handoff-shift.js";
import {
  exportTaskPassport,
  verifyTaskPassport,
  importTaskPassport,
  MAX_PASSPORT_FILE_BYTES,
} from "../src/runtime/task-passport.js";
import { createSlashCommandHandler } from "../src/adapter/slash-commands.js";
import { createSessionStores } from "../src/runtime/session-stores.js";
import { createMemoryStore, stageReportGated } from "../src/tools/handlers.js";
import { computeNextStep } from "../src/state/guard.js";
import { checkZeroDeltaSubmission, computeDiffFingerprint } from "../src/runtime/verification-intel.js";
import { ERR } from "../src/errors.js";

function sha256(str) {
  return createHash("sha256").update(str).digest("hex");
}

function initGitRepo(dir) {
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: dir, stdio: "ignore" });
}

function gitCommitAll(dir, msg) {
  execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", msg], { cwd: dir, stdio: "ignore" });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
}

function safeRm(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
}

test("CK-01 (#1): parallel stage rollback blocks overwriting sibling stage deliverables", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck01-ws-"));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck01-st-"));
  try {
    fs.writeFileSync(path.join(ws, "a.js"), "export const a = 0;\n", "utf8");
    const snapBeforeA = await captureWorkspaceSnapshot({ workspaceRoot: ws, stateDir, taskId: "t1", saveBlobs: true });

    // Parallel stage s1 writes a.js, independent sibling stage s2 writes b.js and gets accepted
    fs.writeFileSync(path.join(ws, "a.js"), "export const a = 1;\n", "utf8");
    fs.writeFileSync(path.join(ws, "b.js"), "export const b = 99;\n", "utf8");
    const snapAfter = await captureWorkspaceSnapshot({ workspaceRoot: ws, stateDir, taskId: "t1", saveBlobs: true });

    const task = {
      id: "t1",
      objective: "parallel stages",
      phase: "active",
      planVersion: 1,
      workspaceRoot: ws,
      stages: [
        { id: "s1", title: "A", criterionIds: ["c1"], writePaths: ["a.js"], dependsOn: [] },
        { id: "s2", title: "B", criterionIds: ["c2"], writePaths: ["b.js"], dependsOn: [] },
      ],
      criteria: [{ id: "c1", text: "a" }, { id: "c2", text: "b" }],
      nodeRuns: [
        { stageId: "s1", attempt: 1, status: "accepted" },
        { stageId: "s2", attempt: 1, status: "accepted" },
      ],
      stageCheckpoints: { s1: snapBeforeA },
      lastDiffAudits: {
        s1: { changedFiles: [{ path: "a.js", status: "modified" }], currentSnapshot: snapAfter },
        s2: { changedFiles: [{ path: "b.js", status: "added" }], currentSnapshot: snapAfter },
      },
      reviews: [],
      findings: [],
      revision: 3,
    };
    const store = createMemoryStore(task);
    store.settings = { stateDir };
    const admin = createAdminActions({ VERSION: "2.5.1", startTeam: () => [], deliverTeamNote: () => {}, continueMain: async () => ({}) });
    const runRollback = (args) => admin.tryHandlePreAuthAction("mentor_stage_rollback", args, { store, task: store.get(), human: true, cfg: { stateDir } });

    // Dry-run must surface siblingConflicts
    const preview = await runRollback({ stageId: "s1", dryRun: true });
    assert.equal(preview.ok, true);
    assert.deepEqual(preview.value.siblingConflicts, ["b.js"]);

    // Execute must refuse to delete s2's b.js
    const blocked = await runRollback({ stageId: "s1", force: true });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.details?.reason, "sibling-stage-conflict");
    assert.equal(fs.existsSync(path.join(ws, "b.js")), true, "sibling stage deliverable b.js must survive");
    assert.equal(store.get().nodeRuns.find((r) => r.stageId === "s2").status, "accepted");
  } finally {
    safeRm(ws);
    safeRm(stateDir);
  }
});

test("CK-02 (#2): partial rollback syncs affected stages to rework and invalidates stale audits", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck02-ws-"));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck02-st-"));
  try {
    fs.writeFileSync(path.join(ws, "a.js"), "v1\n", "utf8");
    const snap0 = await captureWorkspaceSnapshot({ workspaceRoot: ws, stateDir, taskId: "t2", saveBlobs: true });

    fs.writeFileSync(path.join(ws, "a.js"), "v2\n", "utf8");
    fs.writeFileSync(path.join(ws, "b.js"), "extra\n", "utf8");
    const snap1 = await captureWorkspaceSnapshot({ workspaceRoot: ws, stateDir, taskId: "t2", saveBlobs: true });

    // Replace b.js with a non-empty directory after preview? Instead: make a.js restore succeed and b.js fail via a directory collision on restore!
    // Create snap with c.js backed up, then replace c.js with a non-empty directory so atomic rename fails on c.js while a.js succeeds!
    fs.writeFileSync(path.join(ws, "c.js"), "c1\n", "utf8");
    const snapWithC = await captureWorkspaceSnapshot({ workspaceRoot: ws, stateDir, taskId: "t2", saveBlobs: true });
    fs.writeFileSync(path.join(ws, "a.js"), "v3\n", "utf8");
    fs.rmSync(path.join(ws, "c.js"));
    fs.mkdirSync(path.join(ws, "c.js"));
    fs.writeFileSync(path.join(ws, "c.js", "blocker.txt"), "keep", "utf8");

    const task = {
      id: "t2",
      objective: "partial rollback",
      phase: "active",
      planVersion: 1,
      workspaceRoot: ws,
      stages: [{ id: "s1", title: "S1", criterionIds: ["c1"], writePaths: ["a.js", "c.js"] }],
      criteria: [{ id: "c1", text: "ok" }],
      nodeRuns: [{ stageId: "s1", attempt: 1, status: "accepted" }],
      stageCheckpoints: { s1: snapWithC },
      lastDiffAudits: { s1: { changedFiles: [{ path: "a.js" }], currentSnapshot: snap1 } },
      waveTreeSha: "deadbeef",
      reviews: [],
      findings: [],
      revision: 2,
    };
    const store = createMemoryStore(task);
    store.settings = { stateDir };
    const admin = createAdminActions({ VERSION: "2.5.1", startTeam: () => [], deliverTeamNote: () => {}, continueMain: async () => ({}) });
    const res = await admin.tryHandlePreAuthAction("mentor_stage_rollback", { stageId: "s1", force: true }, { store, task: store.get(), human: true, cfg: { stateDir } });
    assert.equal(res.ok, false);
    assert.equal(res.code, "E_ROLLBACK_PARTIAL");
    assert.ok(res.details.restoredFiles.includes("a.js"), "first file restored before second failed");
    assert.ok(res.details.failedRestores.some((x) => x.path === "c.js"));
    const after = store.get();
    assert.equal(after.nodeRuns.find((r) => r.stageId === "s1").status, "rework", "affected stage must enter rework on partial disk mutation");
    assert.equal(after.waveTreeSha, null);
    assert.equal(after.lastDiffAudits.s1, undefined);
    assert.equal(after.rollbackHistory.at(-1).partial, true);
  } finally {
    safeRm(ws);
    safeRm(stateDir);
  }
});

test("CK-03 & CK-04 (#3 & #4): atomic structural merge & revert compensate earlier files on mid-batch write failure", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck03-"));
  try {
    initGitRepo(dir);
    fs.writeFileSync(path.join(dir, "a.json"), JSON.stringify({ a: 1 }, null, 2) + "\n", "utf8");
    fs.writeFileSync(path.join(dir, "b.json"), JSON.stringify({ b: 1 }, null, 2) + "\n", "utf8");
    const baseHead = gitCommitAll(dir, "init");

    // 1) Test revertStructuralMerge atomic batch & mid-batch compensation:
    //    On Windows, a read-only target file allows readFile() hash verification to succeed, then fails atomic rename with EPERM!
    //    (On POSIX, making parent dir read-only achieves the same mid-batch failure.)
    fs.writeFileSync(path.join(dir, "a.json"), JSON.stringify({ a: 2 }, null, 2) + "\n", "utf8");
    fs.writeFileSync(path.join(dir, "b.json"), JSON.stringify({ b: 2 }, null, 2) + "\n", "utf8");
    const afterA = fs.readFileSync(path.join(dir, "a.json"), "utf8");
    const afterB = fs.readFileSync(path.join(dir, "b.json"), "utf8");
    const bSubDir = path.join(dir, "ro-sub");
    fs.mkdirSync(bSubDir, { recursive: true });
    const roFile = path.join(bSubDir, "b.json");
    fs.writeFileSync(roFile, afterB, "utf8");
    if (process.platform === "win32") {
      fs.chmodSync(roFile, 0o444);
    } else {
      fs.chmodSync(bSubDir, 0o555);
    }
    try {
      const revRes = await revertStructuralMerge({
        repoRoot: dir,
        stageId: "s1",
        snapshots: [
          { rel: "a.json", prevText: JSON.stringify({ a: 1 }, null, 2) + "\n", postMergeSha256: sha256(afterA) },
          { rel: "ro-sub/b.json", prevText: JSON.stringify({ b: 1 }, null, 2) + "\n", postMergeSha256: sha256(afterB) },
        ],
      });
      assert.equal(revRes.ok, false);
      assert.equal(revRes.reason, "structural-revert-write-failed");
      assert.equal(revRes.failedFile, "ro-sub/b.json");
      assert.ok(revRes.compensatedFiles.includes("a.json"), "a.json must be compensated back after ro-sub/b.json failed");
      assert.equal(fs.readFileSync(path.join(dir, "a.json"), "utf8"), afterA, "a.json restored to pre-revert state");
    } finally {
      try { fs.chmodSync(bSubDir, 0o755); } catch {}
      try { fs.chmodSync(roFile, 0o666); } catch {}
    }

    // 2) Test mergeWorktreeSequential forward structural-write-failed compensation + clean structural-3way merge
    fs.rmSync(bSubDir, { recursive: true, force: true });
    execFileSync("git", ["checkout", "-b", "wt/s1", baseHead], { cwd: dir, stdio: "ignore" });
    fs.writeFileSync(path.join(dir, "a.json"), JSON.stringify({ a: 1, theirs: 2 }, null, 2) + "\n", "utf8");
    fs.writeFileSync(path.join(dir, "b.json"), JSON.stringify({ b: 1, theirs: 2 }, null, 2) + "\n", "utf8");
    const patch = execFileSync("git", ["diff"], { cwd: dir, encoding: "utf8" });
    const theirsSha = gitCommitAll(dir, "theirs");
    execFileSync("git", ["checkout", baseHead], { cwd: dir, stdio: "ignore" });
    const oursA = JSON.stringify({ a: 1, ours: 1 }, null, 2) + "\n";
    const oursB = JSON.stringify({ b: 1, ours: 1 }, null, 2) + "\n";
    fs.writeFileSync(path.join(dir, "a.json"), oursA, "utf8");
    fs.writeFileSync(path.join(dir, "b.json"), oursB, "utf8");

    // 2a) Mid-batch forward write failure: b.json read-only → a.json compensated back & status=structural-write-failed!
    if (process.platform === "win32") {
      fs.chmodSync(path.join(dir, "b.json"), 0o444);
      try {
        const failRes = await mergeWorktreeSequential({
          repoRoot: dir,
          baseHead,
          items: [{ stageId: "s1", attempt: 1, branch: "wt/s1", commitSha: theirsSha, hasChanges: true, patch, changedFiles: ["a.json", "b.json"] }],
          enableStructuralMerge: true,
        });
        assert.equal(failRes.ok, false);
        assert.equal(failRes.reason, "structural-merge-write-failed");
        assert.equal(failRes.results[0].status, "structural-write-failed");
        assert.equal(failRes.results[0].failedFile, "b.json");
        assert.ok(failRes.results[0].compensatedFiles.includes("a.json"));
        assert.equal(fs.readFileSync(path.join(dir, "a.json"), "utf8"), oursA, "a.json must be compensated after b.json write failed");
      } finally {
        fs.chmodSync(path.join(dir, "b.json"), 0o666);
      }
    }

    // 2b) Clean forward structural-3way merge succeeds via atomic batch
    const mRes = await mergeWorktreeSequential({
      repoRoot: dir,
      baseHead,
      items: [{ stageId: "s1", attempt: 1, branch: "wt/s1", commitSha: theirsSha, hasChanges: true, patch, changedFiles: ["a.json", "b.json"] }],
      enableStructuralMerge: true,
    });
    assert.equal(mRes.ok, true, JSON.stringify(mRes));
    assert.equal(mRes.results[0].mergeStrategy, "structural-3way");
    const mergedA = JSON.parse(fs.readFileSync(path.join(dir, "a.json"), "utf8"));
    assert.equal(mergedA.ours, 1);
    assert.equal(mergedA.theirs, 2);
  } finally {
    safeRm(dir);
  }
});

test("CK-05 (#5): incomplete snapshots propagate incomplete=true and block auto-rollback", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck05-ws-"));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck05-st-"));
  try {
    fs.writeFileSync(path.join(ws, "keep.txt"), "important\n", "utf8");
    const snap = await captureWorkspaceSnapshot({ workspaceRoot: ws, stateDir, taskId: "t5", saveBlobs: true });
    assert.equal(snap.ok, true);
    assert.equal(snap.incomplete, false);

    // Simulate an unreadable-dir baseline snapshot
    const incompleteSnap = { ...snap, incomplete: true, unreadableCount: 1, unreadablePaths: ["locked-dir"] };
    fs.writeFileSync(path.join(ws, "maybe-old.txt"), "do-not-delete\n", "utf8");

    const diff = await computeStageDiffAudit({ workspaceRoot: ws, stateDir, taskId: "t5", baseline: incompleteSnap });
    assert.equal(diff.ok, true);
    assert.equal(diff.incomplete, true);

    const rb = await rollbackToSnapshot({
      workspaceRoot: ws,
      stateDir,
      taskId: "t5",
      targetSnapshot: incompleteSnap,
      force: true,
    });
    assert.equal(rb.ok, false);
    assert.equal(rb.reason, "rollback-snapshot-incomplete");
    assert.equal(fs.existsSync(path.join(ws, "maybe-old.txt")), true, "incomplete snapshot must never auto-delete");
  } finally {
    safeRm(ws);
    safeRm(stateDir);
  }
});

test("CK-06 (#6): corrupted non-Git manifest blob fails SHA-256 verification before overwriting workspace", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck06-ws-"));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck06-st-"));
  try {
    const original = "export const intact = true;\n";
    fs.writeFileSync(path.join(ws, "app.js"), original, "utf8");
    const snap = await captureWorkspaceSnapshot({ workspaceRoot: ws, stateDir, taskId: "t6", saveBlobs: true });

    // Corrupt the stored blob on disk (located under stateDir/snapshots/<slug>/blobs/<sha256>)
    const hash = sha256(original);
    const snapRoot = path.join(stateDir, "snapshots");
    const taskSlugs = fs.readdirSync(snapRoot);
    assert.ok(taskSlugs.length >= 1);
    const blobFile = path.join(snapRoot, taskSlugs[0], "blobs", hash);
    assert.equal(fs.existsSync(blobFile), true);
    fs.writeFileSync(blobFile, "CORRUPTED_TRUNCATED_GARBAGE", "utf8");

    // Mutate workspace file and attempt rollback
    fs.writeFileSync(path.join(ws, "app.js"), "export const intact = false;\n", "utf8");
    const rb = await rollbackToSnapshot({
      workspaceRoot: ws,
      stateDir,
      taskId: "t6",
      targetSnapshot: snap,
      force: true,
    });
    assert.equal(rb.ok, false);
    assert.equal(rb.reason, "rollback-incomplete-backup");
    assert.deepEqual(rb.missingBackups, ["app.js"]);
    assert.equal(fs.readFileSync(path.join(ws, "app.js"), "utf8"), "export const intact = false;\n", "must not write corrupt blob onto disk");
  } finally {
    safeRm(ws);
    safeRm(stateDir);
  }
});

test("CK-07 (#7): rollback confirmation bound to previewToken rejects newly created post-preview files even with force=true", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck07-ws-"));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck07-st-"));
  try {
    fs.writeFileSync(path.join(ws, "a.js"), "v1\n", "utf8");
    const snap0 = await captureWorkspaceSnapshot({ workspaceRoot: ws, stateDir, taskId: "t7", saveBlobs: true });
    fs.writeFileSync(path.join(ws, "a.js"), "v2\n", "utf8");
    const snap1 = await captureWorkspaceSnapshot({ workspaceRoot: ws, stateDir, taskId: "t7", saveBlobs: true });

    const preview = await rollbackToSnapshot({
      workspaceRoot: ws,
      stateDir,
      taskId: "t7",
      targetSnapshot: snap0,
      currentSnapshot: snap1,
      dryRun: true,
    });
    assert.equal(preview.ok, true);
    assert.equal(typeof preview.previewToken, "string");
    assert.ok(preview.previewToken.length >= 16);

    // User creates a brand new file AFTER viewing preview
    fs.writeFileSync(path.join(ws, "brand-new.txt"), "precious work\n", "utf8");

    const execRes = await rollbackToSnapshot({
      workspaceRoot: ws,
      stateDir,
      taskId: "t7",
      targetSnapshot: snap0,
      currentSnapshot: snap1,
      force: true,
      expectedPreviewToken: preview.previewToken,
    });
    assert.equal(execRes.ok, false);
    assert.equal(execRes.reason, "rollback-preview-stale");
    assert.equal(fs.existsSync(path.join(ws, "brand-new.txt")), true, "post-preview file must NOT be deleted");
  } finally {
    safeRm(ws);
    safeRm(stateDir);
  }
});

test("CK-08 & CK-09 (#8 & #9): Git rollback streams >8 MiB blobs cleanly and preserves tree mode metadata", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck08-"));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck08-st-"));
  try {
    initGitRepo(dir);
    // 9 MiB binary/text payload exceeding the old 8 MiB execFile maxBuffer limit
    const bigPayload = Buffer.alloc(9 * 1024 * 1024, 0x41);
    fs.writeFileSync(path.join(dir, "large.bin"), bigPayload);
    fs.writeFileSync(path.join(dir, "run.sh"), "#!/bin/sh\necho hi\n", "utf8");
    gitCommitAll(dir, "init big");
    execFileSync("git", ["update-index", "--chmod=+x", "run.sh"], { cwd: dir, stdio: "ignore" });
    gitCommitAll(dir, "chmod exec");

    const snap0 = await captureWorkspaceSnapshot({ workspaceRoot: dir, stateDir, taskId: "t8" });
    assert.equal(snap0.ok, true);
    assert.equal(snap0.mode, "git");

    // Mutate both the >8 MiB file and the script
    fs.writeFileSync(path.join(dir, "large.bin"), "shrunk\n", "utf8");
    fs.writeFileSync(path.join(dir, "run.sh"), "#!/bin/sh\necho changed\n", "utf8");
    const snap1 = await captureWorkspaceSnapshot({ workspaceRoot: dir, stateDir, taskId: "t8" });

    const rb = await rollbackToSnapshot({
      workspaceRoot: dir,
      stateDir,
      taskId: "t8",
      targetSnapshot: snap0,
      currentSnapshot: snap1,
      force: true,
    });
    assert.equal(rb.ok, true, JSON.stringify(rb));
    assert.equal(fs.statSync(path.join(dir, "large.bin")).size, 9 * 1024 * 1024);
    assert.equal(fs.readFileSync(path.join(dir, "run.sh"), "utf8"), "#!/bin/sh\necho hi\n");
    if (process.platform !== "win32") {
      assert.equal((fs.statSync(path.join(dir, "run.sh")).mode & 0o111) !== 0, true);
    }
  } finally {
    safeRm(dir);
    safeRm(stateDir);
  }
});

test("CK-10 (#10): non-Git >512 KiB file modified with same size and preserved mtime is detected via streaming SHA-256", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck10-ws-"));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck10-st-"));
  try {
    const f = path.join(ws, "big.dat");
    const buf1 = Buffer.alloc(600 * 1024, 0x61);
    fs.writeFileSync(f, buf1);
    const st1 = fs.statSync(f);

    const snap0 = await captureWorkspaceSnapshot({ workspaceRoot: ws, stateDir, taskId: "t10", saveBlobs: true });
    assert.equal(snap0.ok, true);
    assert.equal(snap0.hasUnhashedFiles, false);

    // Same exact length (600 KiB) AND restore exact original atime/mtime
    const buf2 = Buffer.alloc(600 * 1024, 0x61);
    buf2[12345] = 0x62;
    fs.writeFileSync(f, buf2);
    fs.utimesSync(f, st1.atime, st1.mtime);

    const diff = await computeStageDiffAudit({ workspaceRoot: ws, stateDir, taskId: "t10", baseline: snap0 });
    assert.equal(diff.ok, true);
    assert.equal(diff.allChangedFiles.some((x) => x.path === "big.dat" && x.status === "modified"), true,
      "same-size same-mtime >512KiB edit must be caught by streaming SHA-256");
  } finally {
    safeRm(ws);
    safeRm(stateDir);
  }
});

test("CK-11 (#11): team auto-report executes criterion.verifyCmd and blocks review when verifyCmd fails", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck11-ws-"));
  try {
    fs.writeFileSync(path.join(ws, "a.js"), "export const ok = true;\n", "utf8");
    const task = {
      id: "t11",
      objective: "team verifyCmd",
      phase: "active",
      planVersion: 1,
      approvedPlanVersion: 1,
      mainSessionId: "main-1",
      workspaceRoot: ws,
      team: { enabled: true, mode: "delivery" },
      stages: [{ id: "s1", title: "S1", criterionIds: ["c1"], writePaths: ["a.js"] }],
      criteria: [{ id: "c1", text: "must pass cmd", verifyCmd: "node -e \"process.exit(1)\"" }],
      nodeRuns: [{ stageId: "s1", attempt: 1, status: "awaiting-integration", batchId: "b1", reports: [] }],
      reviews: [],
      findings: [],
      revision: 1,
    };
    const store = createMemoryStore(task);
    store.settings = { enableDiffAudit: false, enablePrechecks: true };

    // Verify collectStagePrechecks includes criterion.verifyCmd
    const preList = collectStagePrechecks(task, task.stages[0], store.settings);
    assert.equal(preList.some((p) => p.id === "verify_c1"), true);

    // Run team schedule via createWorkerOrchestrator's wired report helper directly through scheduleTeam
    let reviewerSpawned = false;
    const orch = createWorkerOrchestrator({
      continueMain: async () => {},
      spawnReviewer: async () => { reviewerSpawned = true; return { queued: true }; },
      canPrecheckFastFinalize: () => false,
      tryFastFinalizeCompletion: async () => ({ fused: false }),
    });
    // Trigger runStagePreGate directly (same path wired into orch.startTeam's report callback)
    await assert.rejects(
      () => runStagePreGate({
        store,
        task: store.get(),
        args: { taskId: "t11", stageId: "s1", attempt: 1, planVersion: 1, evidence: "done" },
        human: false,
        cfg: store.settings,
      }),
      (err) => err?.code === ERR.PRECHECK_FAILED,
    );
    assert.equal(reviewerSpawned, false);
    assert.equal(typeof orch.startTeam, "function");
  } finally {
    safeRm(ws);
  }
});

test("CK-12 (#12): main-session runStagePreGate & runAutoSyntaxPrechecksAll catch syntax error in 21st file", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck12-ws-"));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck12-st-"));
  try {
    const snap0 = await captureWorkspaceSnapshot({ workspaceRoot: ws, stateDir, taskId: "t12", saveBlobs: true });
    for (let i = 1; i <= 20; i += 1) {
      fs.writeFileSync(path.join(ws, `f${String(i).padStart(2, "0")}.js`), `export const v${i} = ${i};\n`, "utf8");
    }
    fs.writeFileSync(path.join(ws, "f21.js"), "export const broken = (\n", "utf8");

    const allRes = await runAutoSyntaxPrechecksAll({
      workspaceRoot: ws,
      changedFiles: Array.from({ length: 21 }, (_, i) => `f${String(i + 1).padStart(2, "0")}.js`),
    });
    assert.equal(allRes.ok, false);
    assert.equal(allRes.total, 21);

    const task = {
      id: "t12",
      objective: "21-file syntax",
      phase: "active",
      planVersion: 1,
      workspaceRoot: ws,
      stages: [{ id: "s1", title: "S1", criterionIds: ["c1"], writePaths: ["f*.js"] }],
      criteria: [{ id: "c1", text: "ok" }],
      nodeRuns: [{ stageId: "s1", attempt: 1, status: "pending" }],
      stageCheckpoints: { s1: snap0 },
      reviews: [],
      findings: [],
      revision: 1,
    };
    const store = createMemoryStore(task);
    store.settings = { stateDir, enableDiffAudit: true, enablePrechecks: true, enableAutoSyntaxPrecheck: true };
    await assert.rejects(
      () => runStagePreGate({
        store,
        task,
        args: { taskId: "t12", stageId: "s1", attempt: 1, planVersion: 1, evidence: "all 21 files" },
        human: false,
        cfg: store.settings,
      }),
      (err) => err?.code === ERR.PRECHECK_FAILED && /f21\.js/u.test(err.message),
    );
  } finally {
    safeRm(ws);
    safeRm(stateDir);
  }
});

test("CK-13 (#13): stale planVersion worker write is ignored after plan revision", () => {
  const store = createMemoryStore({
    id: "t13",
    planVersion: 2,
    phase: "active",
    nodeRuns: [{ stageId: "s1", attempt: 1, batchId: "b2", status: "running" }],
    workers: [],
    revision: 5,
  });
  recordRuntimeWorker(store, "t13", "b1", "s1", 1, {
    planVersion: 1,
    sessionId: "w-stale",
    status: "completed",
  });
  assert.equal(store.get().workers.length, 0, "stale planVersion worker update must be ignored");
});

test("CK-14 (#14): completion revise clears team.completionRequestedVersion so same planVersion can auto re-request completion", () => {
  const task = {
    id: "t14",
    objective: "team completion re-request",
    phase: "reviewing",
    planVersion: 1,
    approvedPlanVersion: 1,
    mainSessionId: "m1",
    team: { enabled: true, mode: "delivery", completionRequestedVersion: 1 },
    stages: [{ id: "s1", title: "S1", criterionIds: ["c1"], writePaths: ["a.js"] }],
    criteria: [{ id: "c1", text: "ok" }],
    nodeRuns: [{ stageId: "s1", attempt: 1, status: "accepted", reports: [{ id: "r1", planVersion: 1, summary: "ok" }] }],
    pendingCheckpoint: { kind: "completion", planVersion: 1, evidence: "all done", at: Date.now() },
    reviewJobs: [{
      id: "rj1",
      kind: "completion",
      planVersion: 1,
      status: "running",
      stageId: "__completion__",
      attempt: 1,
      sessionId: "rev1",
      startedAt: Date.now(),
      readAt: Date.now(),
      readPlanVersion: 1,
      readCoverage: { complete: true },
    }],
    reviews: [],
    findings: [],
    revision: 3,
  };
  const store = createMemoryStore(task);
  const applied = applyBoundReview(store, {
    taskId: "t14",
    reviewJobId: "rj1",
    kind: "completion",
    planVersion: 1,
    stageId: "__completion__",
    attempt: 1,
    verdict: "revise",
    summary: "needs one small fix",
    checks: [{ criterionIds: ["c1"], criterion: "ok", source: "a.js:1", passed: false, observation: "missing edge case" }],
    findings: [{ severity: "blocking", stageId: "__completion__", text: "fix edge case" }],
  }, "rev1");
  assert.equal(applied.ok, true);
  assert.equal(store.get().phase, "active");
  assert.equal(store.get().team.completionRequestedVersion, null, "completionRequestedVersion must clear on revise");

  // Close blocking finding manually → READY_TO_COMPLETE → scheduleTeam must re-request completion in same planVersion!
  const cur = store.get();
  store.set({
    ...cur,
    findings: cur.findings.map((f) => ({ ...f, status: "closed" })),
  });
  let requestedCompletion = 0;
  const fakeMain = { session: { id: "m1" }, options: { model: "m", provider: "p" } };
  scheduleTeam({ agents: { create: () => {} } }, store, fakeMain, {
    delegate: () => ({ ok: false, message: "none" }),
    checkpoint: (_st, kind) => {
      if (kind === "completion") requestedCompletion += 1;
      return { kind, planVersion: 1, evidence: "re-submitted" };
    },
    report: stageReportGated,
    run: async () => ({ workers: [] }),
    spawn: async () => ({ queued: true }),
    continue: async () => {},
  });
  assert.equal(requestedCompletion, 1, "must automatically re-request completion review after revise + fix");
});

test("CK-15 (#15): readFileDiffExcerpt directly reads the 55th changed file in both manifest and git modes", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck15-ws-"));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck15-st-"));
  try {
    const snap0 = await captureWorkspaceSnapshot({ workspaceRoot: ws, stateDir, taskId: "t15", saveBlobs: true });
    for (let i = 1; i <= 55; i += 1) {
      fs.writeFileSync(path.join(ws, `f${String(i).padStart(2, "0")}.txt`), `content-${i}\n`, "utf8");
    }
    const ex = await readFileDiffExcerpt({
      workspaceRoot: ws,
      stateDir,
      taskId: "t15",
      baseline: snap0,
      file: "f55.txt",
    });
    assert.equal(ex.ok, true);
    assert.match(ex.diff, /\+content-55/u, "must return direct diff for 55th file beyond 50-file cap");

    // Also test Git mode directly
    initGitRepo(ws);
    gitCommitAll(ws, "base");
    const gitSnap0 = await captureWorkspaceSnapshot({ workspaceRoot: ws, stateDir, taskId: "t15g" });
    for (let i = 1; i <= 55; i += 1) {
      fs.writeFileSync(path.join(ws, `f${String(i).padStart(2, "0")}.txt`), `updated-${i}\n`, "utf8");
    }
    const gitEx = await readFileDiffExcerpt({
      workspaceRoot: ws,
      stateDir,
      taskId: "t15g",
      baseline: gitSnap0,
      file: "f55.txt",
    });
    assert.equal(gitEx.ok, true);
    assert.match(gitEx.diff, /\+updated-55/u);
  } finally {
    safeRm(ws);
    safeRm(stateDir);
  }
});

test("CK-16 (#16): coverage ledger never reports 100% when audit.changedFiles denominator is truncated", () => {
  const first50 = Array.from({ length: 50 }, (_, i) => ({ path: `src/f${i + 1}.js`, status: "modified" }));
  const task = {
    lastDiffAudits: {
      s1: {
        changedFiles: first50,
        totalChangedFiles: 60,
        truncatedFiles: true,
      },
    },
  };
  const job = {
    kind: "stage",
    stageId: "s1",
    inlineEligible: true,
    inlineEmbeddedFiles: first50.map((f) => f.path),
  };
  const ledger = buildReviewCoverageLedger(task, job, []);
  assert.equal(ledger.denominatorTruncated, true);
  assert.equal(ledger.coverageUnknown, true);
  assert.equal(ledger.totalScopeFiles, 60);
  assert.equal(ledger.coveragePct, 83);
  assert.ok(ledger.coveragePct < 100, "truncated 50/60 coverage must never report 100%");
});

test("CK-17 (#17): verifyFailToPass marks baseline timeout and spawn error as inconclusive, never verified-f2p", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck17-ws-"));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck17-st-"));
  try {
    fs.writeFileSync(path.join(ws, "lib.js"), "export const x = 1;\n", "utf8");
    fs.writeFileSync(path.join(ws, "lib.test.js"), "console.log('ok');\n", "utf8");
    const snap0 = await captureWorkspaceSnapshot({ workspaceRoot: ws, stateDir, taskId: "t17", saveBlobs: true });
    fs.writeFileSync(path.join(ws, "lib.js"), "export const x = 2;\n", "utf8");

    let call = 0;
    const timeoutRes = await verifyFailToPass({
      workspaceRoot: ws,
      baselineSnapshot: snap0,
      stateDir,
      taskId: "t17",
      changedFiles: ["lib.js", "lib.test.js"],
      runner: async () => (++call === 1 ? { ok: true, exitCode: 0 } : { ok: false, timedOut: true, exitCode: null }),
    });
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.status, "baseline-timeout");
    assert.equal(timeoutRes.verifiedF2P, false);
    assert.equal(timeoutRes.inconclusive, true);

    call = 0;
    const envErrRes = await verifyFailToPass({
      workspaceRoot: ws,
      baselineSnapshot: snap0,
      stateDir,
      taskId: "t17",
      changedFiles: ["lib.js", "lib.test.js"],
      runner: async () => (++call === 1 ? { ok: true, exitCode: 0 } : { ok: false, timedOut: false, spawnError: true, errorCode: "ENOENT", exitCode: null }),
    });
    assert.equal(envErrRes.ok, false);
    assert.equal(envErrRes.status, "baseline-env-error");
    assert.equal(envErrRes.verifiedF2P, false);
  } finally {
    safeRm(ws);
    safeRm(stateDir);
  }
});

test("CK-18 (#18): diff mutation test never claims '全杀 100%' when all evaluated mutants timed out", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck18-ws-"));
  try {
    fs.writeFileSync(path.join(ws, "calc.js"), "export function ok(a, b) {\n  return a === b;\n}\n", "utf8");
    const unifiedDiff = [
      "diff --git a/calc.js b/calc.js",
      "--- a/calc.js",
      "+++ b/calc.js",
      "@@ -1,3 +1,3 @@",
      " export function ok(a, b) {",
      "+  return a === b;",
      " }",
    ].join("\n");
    let runs = 0;
    const res = await runDiffScopedMutationTest({
      workspaceRoot: ws,
      unifiedDiff,
      runner: async () => (++runs === 1 ? { ok: true, timedOut: false, exitCode: 0 } : { ok: false, timedOut: true, exitCode: null }),
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, "inconclusive-timeout");
    assert.equal(res.inconclusive, true);
    assert.equal(res.mutationScore, null);
    assert.equal(res.killed, 0);
    assert.ok(res.timedOut >= 1);
    assert.match(res.summary, /未确定|无法认定/u);
    assert.doesNotMatch(res.summary, /变异测试全杀|100%/u);
  } finally {
    safeRm(ws);
  }
});

test("CK-19 (#19): structuralMergeImports rejects side-effect / non-append import reordering conflicts", () => {
  const base = 'import a from "./a.js";\n\nexport const x = a;\n';
  const ours = 'import a from "./a.js";\nimport b from "./b.js";\n\nexport const x = a;\n';
  const theirsSideEffect = 'import "./polyfill.js";\nimport a from "./a.js";\n\nexport const x = a;\n';

  const conflictRes = structuralMergeImports(base, ours, theirsSideEffect);
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.reason, "import-order-conflict");

  // Single-side side-effect import (ours unchanged imports, body changed) preserves exact theirs order!
  const oursBodyOnly = 'import a from "./a.js";\n\nexport const x = a + 1;\n';
  const singleRes = structuralMergeImports(base, oursBodyOnly, theirsSideEffect);
  assert.equal(singleRes.ok, true);
  assert.ok(singleRes.mergedText.indexOf('import "./polyfill.js"') < singleRes.mergedText.indexOf('import a from "./a.js"'));
});

test("CK-20 (#20): failed diff audit sets preGateError so Ship auto-accept cannot skip independent review", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck20-ws-"));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck20-st-"));
  try {
    fs.writeFileSync(path.join(ws, "a.js"), "export const a = 1;\n", "utf8");
    // Forged manifest snapshot ID that does not exist → computeStageDiffAudit returns ok:false
    const missingBaseline = { ok: true, mode: "manifest", id: "m_nonexistent_snap", workspaceRoot: ws };
    const task = {
      id: "t20",
      objective: "diff audit fail",
      phase: "active",
      planVersion: 1,
      workspaceRoot: ws,
      stages: [
        { id: "s1", title: "S1", criterionIds: ["c1"], writePaths: ["a.js"] },
        { id: "s2", title: "S2", criterionIds: ["c2"], writePaths: ["b.js"] },
      ],
      criteria: [{ id: "c1", text: "a" }, { id: "c2", text: "b" }],
      nodeRuns: [{ stageId: "s1", attempt: 1, status: "pending" }],
      stageCheckpoints: { s1: missingBaseline },
      reviews: [],
      findings: [],
      revision: 1,
    };
    const store = createMemoryStore(task);
    store.settings = { stateDir, enableDiffAudit: true, enablePrechecks: false };
    const pre = await runStagePreGate({
      store,
      task,
      args: { taskId: "t20", stageId: "s1", attempt: 1, planVersion: 1, evidence: "done" },
      human: false,
      cfg: store.settings,
    });
    assert.equal(pre.hostDiffResult, null);
    assert.match(String(pre.preGateError ?? ""), /diff-audit-failed/u, "failed diff audit must set preGateError to block Ship fast-track");
  } finally {
    safeRm(ws);
    safeRm(stateDir);
  }
});

test("CK-21 (#21): explicit package.json type=commonjs rejects static ESM import in .js files", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck21-ws-"));
  try {
    fs.writeFileSync(path.join(ws, "package.json"), JSON.stringify({ name: "cjs-pkg", type: "commonjs" }), "utf8");
    fs.writeFileSync(path.join(ws, "bad-cjs.js"), 'import fs from "node:fs";\nconsole.log(fs);\n', "utf8");
    const res = await runAutoSyntaxPrechecks({
      workspaceRoot: ws,
      changedFiles: ["bad-cjs.js"],
      useCache: false,
    });
    assert.equal(res.ok, false, "static ESM import inside explicit type=commonjs .js must fail syntax check");
  } finally {
    safeRm(ws);
  }
});

test("CK-22 (#22): startup read-failed blocks subsequent store.set() from overwriting existing state file", () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck22-st-"));
  try {
    const st = createPersistentStore(stateDir, null, {
      kind: "read-failed",
      message: "EACCES: permission denied",
      at: Date.now(),
    });
    assert.equal(st.readBlocked, true);
    assert.throws(
      () => st.set({ id: "new-task", phase: "planning", revision: 1 }),
      (err) => err?.code === ERR.STATE_CORRUPT,
    );
  } finally {
    safeRm(stateDir);
  }
});

test("CK-23 (#23): two persistent stores sharing stateDir cannot silently overwrite each other", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck23-st-"));
  try {
    const baseTask = {
      id: "t23",
      objective: "shared stateDir",
      phase: "active",
      planVersion: 1,
      criteria: [],
      stages: [],
      nodeRuns: [],
      findings: [],
      reviews: [],
      revision: 1,
    };
    const hostA = await createStore(stateDir);
    hostA.set(baseTask);
    await hostA.flushStrict();

    // Two independent host instances load the same initial state
    const inst1 = await createStore(stateDir);
    const inst2 = await createStore(stateDir);

    inst1.set({ ...inst1.get(), objective: "written-by-host-1", revision: 2 });
    await inst1.flushStrict();

    // inst2 still holds stale disk fingerprint → must fail with REVISION_CONFLICT and NOT overwrite host-1
    inst2.set({ ...inst2.get(), objective: "stale-host-2-overwrite", revision: 2 });
    await assert.rejects(
      () => inst2.flushStrict(),
      (err) => err?.code === ERR.REVISION_CONFLICT,
    );
    const onDisk = JSON.parse(fs.readFileSync(path.join(stateDir, "mentor-task.json"), "utf8"));
    assert.equal(onDisk.objective, "written-by-host-1", "stale host-2 must never overwrite host-1 on disk");
  } finally {
    safeRm(stateDir);
  }
});

test("CK-24 (#24): takeoverTaskSession freezes source writes and retries on concurrent source mutation", async () => {
  const baseTask = {
    id: "t24",
    objective: "shift takeover",
    phase: "active",
    planVersion: 1,
    mainSessionId: "sess-old",
    ownershipGeneration: 1,
    criteria: [],
    stages: [],
    nodeRuns: [],
    findings: [],
    reviews: [],
    revision: 1,
    updatedAt: 1000,
  };
  let sourceState = baseTask;
  let injectedConcurrentEdit = false;
  const sourceStore = {
    get: () => sourceState,
    set: (v) => { sourceState = v; },
    clear: () => { sourceState = null; },
    flush: async () => {},
  };
  let targetState = null;
  const targetStore = {
    get: () => targetState,
    set: (v) => { targetState = v; },
    restoreMemory: (v) => { targetState = v; },
    clear: () => { targetState = null; },
    flushStrict: async () => {
      if (!injectedConcurrentEdit) {
        injectedConcurrentEdit = true;
        // Simulate old session pausing during target flush window!
        sourceState = { ...sourceState, phase: "paused", pauseReason: "concurrent-pause", revision: 2, updatedAt: 2000 };
      }
    },
  };
  const registry = {
    findSession: (sid) => (sid === "sess-old" ? sourceStore : null),
    forSession: async () => targetStore,
  };
  const res = await takeoverTaskSession({
    registry,
    sourceStore,
    targetSessionId: "sess-new",
    reason: "shift",
  });
  assert.equal(res.ok, true);
  assert.equal(targetStore.get().phase, "paused", "concurrent pause on source session must be preserved after retry");
  assert.equal(targetStore.get().pauseReason, "concurrent-pause");
  assert.equal(sourceStore.get(), null);
});

test("CK-25, CK-26, CK-27, CK-28 (#25–#28): passport guards active replace, resets running stages, reopens completed phase, catches pre-export drift", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck25-ws-"));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck25-st-"));
  try {
    const v1Text = "export const v = 1;\n";
    fs.writeFileSync(path.join(ws, "a.js"), v1Text, "utf8");
    const acceptedSha = sha256(v1Text);

    // #28: Modify a.js AFTER acceptance but BEFORE exportTaskPassport
    fs.writeFileSync(path.join(ws, "a.js"), "export const v = 2; // pre-export tamper\n", "utf8");
    const completedTask = {
      id: "t-passport-1",
      objective: "passport checks",
      phase: "completed",
      completedAt: Date.now(),
      planVersion: 1,
      approvedPlanVersion: 1,
      workspaceRoot: ws,
      stages: [{ id: "s1", title: "S1", criterionIds: ["c1"], writePaths: ["a.js"] }],
      criteria: [{ id: "c1", text: "a" }],
      nodeRuns: [{ stageId: "s1", attempt: 1, status: "accepted", reports: [{ id: "r1", evidenceFiles: [{ file: "a.js", textSha256: acceptedSha }] }] }],
      reviews: [],
      findings: [],
      revision: 3,
    };
    const expDrifted = await exportTaskPassport({ task: completedTask, stateDir });
    assert.equal(expDrifted.ok, true);
    assert.equal(expDrifted.preExportDriftedFiles.length, 1, "#28 must record pre-export drift");
    assert.equal(expDrifted.passport.evidenceFingerprints["a.js"], acceptedSha, "#28 must keep acceptedSha256");

    const verDrifted = await verifyTaskPassport({ passport: expDrifted.passport, workspaceRoot: ws, stateDir });
    assert.equal(verDrifted.workspaceDrifted, true);
    assert.equal(verDrifted.driftedEvidenceFiles.length, 1);

    // #25: Refuse replacing a DIFFERENT active task without replaceActive=true
    const otherActiveStore = createMemoryStore({
      id: "other-active-task",
      phase: "active",
      revision: 5,
    });
    const blockedActive = await importTaskPassport({
      passport: expDrifted.passport,
      targetStore: otherActiveStore,
      targetSessionId: "sess-target",
      workspaceRoot: ws,
      stateDir,
      force: true,
    });
    assert.equal(blockedActive.ok, false);
    assert.equal(blockedActive.reason, "active-task-exists");
    assert.equal(otherActiveStore.get().id, "other-active-task");

    // #25 + #27: With replaceActive=true & force=true, archiveExisting is called AND completed phase reopens to active!
    let archivedOld = false;
    const forcedReplace = await importTaskPassport({
      passport: expDrifted.passport,
      targetStore: otherActiveStore,
      targetSessionId: "sess-target",
      workspaceRoot: ws,
      stateDir,
      force: true,
      replaceActive: true,
      archiveExisting: async () => { archivedOld = true; },
    });
    assert.equal(forcedReplace.ok, true);
    assert.equal(archivedOld, true, "#25 must archive existing task before replacing");
    assert.equal(forcedReplace.phase, "active", "#27 completed task with reopened stages must transition to active");
    assert.equal(otherActiveStore.get().completedAt, null);
    assert.equal(otherActiveStore.get().nodeRuns[0].status, "rework");

    // #26: Importing a task with a running stage converts it to rework so computeNextStep is not deadlocked
    const runningTask = {
      id: "t-running",
      objective: "in-flight stage",
      phase: "active",
      planVersion: 1,
      approvedPlanVersion: 1,
      workspaceRoot: ws,
      stages: [{ id: "s1", title: "S1", criterionIds: ["c1"], writePaths: ["a.js"] }],
      criteria: [{ id: "c1", text: "a" }],
      nodeRuns: [{ stageId: "s1", attempt: 1, status: "running", batchId: "b1", workerSessionId: "w1", reports: [] }],
      reviews: [],
      findings: [],
      revision: 2,
    };
    const expRunning = await exportTaskPassport({ task: runningTask, stateDir });
    const emptyStore = createMemoryStore(null);
    const impRunning = await importTaskPassport({
      passport: expRunning.passport,
      targetStore: emptyStore,
      targetSessionId: "sess-run",
      workspaceRoot: ws,
      stateDir,
    });
    assert.equal(impRunning.ok, true);
    assert.deepEqual(impRunning.interruptedStages, ["s1"]);
    assert.equal(emptyStore.get().nodeRuns[0].status, "rework");
    assert.notEqual(computeNextStep(emptyStore.get()).code, "WORK_IN_PROGRESS");
  } finally {
    safeRm(ws);
    safeRm(stateDir);
  }
});

test("CK-29, CK-30, CK-31 (#29–#31): passport unverifiable snapshot, unified verify/import workspaceRoot, and 4 MiB compaction contract", async () => {
  const ws1 = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck29-ws1-"));
  const ws2 = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck29-ws2-"));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck29-st-"));
  try {
    const content1 = "export const k = 1;\n";
    fs.writeFileSync(path.join(ws1, "k.js"), content1, "utf8");
    fs.writeFileSync(path.join(ws2, "k.js"), "export const k = 999;\n", "utf8");

    const task = {
      id: "t29",
      objective: "passport verify root & size",
      phase: "active",
      planVersion: 1,
      approvedPlanVersion: 1,
      workspaceRoot: ws1,
      stages: [{ id: "s1", title: "S1", criterionIds: ["c1"], writePaths: ["k.js"] }],
      criteria: [{ id: "c1", text: "k" }],
      nodeRuns: [{ stageId: "s1", attempt: 1, status: "accepted", reports: [{ id: "r1", evidenceFiles: [{ file: "k.js", textSha256: sha256(content1) }] }] }],
      reviews: [],
      findings: [],
      revision: 2,
    };
    const exp = await exportTaskPassport({ task, stateDir });
    assert.equal(exp.ok, true);

    // #29: Task with workspaceFingerprint but NO evidenceFiles verified against a non-existent directory must report workspaceUnverifiable (never claim consistent!)
    const noEvidenceTask = { ...task, id: "t29-unv", nodeRuns: [{ stageId: "s1", attempt: 1, status: "pending", reports: [] }] };
    const expNoEv = await exportTaskPassport({ task: noEvidenceTask, stateDir });
    const missingDir = path.join(os.tmpdir(), `mentor-missing-${Date.now()}`);
    const unv = await verifyTaskPassport({ passport: expNoEv.passport, workspaceRoot: missingDir, stateDir });
    assert.equal(unv.ok, true);
    assert.equal(unv.workspaceUnverifiable, true);
    assert.equal(unv.status, "unverifiable");
    assert.doesNotMatch(unv.summary, /工作区指纹均一致/u);

    // #30: /mentor passport verify in ws2 must verify against ws2 (catching drift) and print ws2 in output!
    const runCmd = createSlashCommandHandler({
      store: { shuttingDown: false, forAgent: async () => createMemoryStore(null) },
      ctx: {},
      cfg: { stateDir },
      VERSION: "2.5.1",
      runAction: async () => ({ ok: true, value: {} }),
    });
    const cliVerify = await runCmd({ session: { id: "s-ws2", header: { cwd: ws2 } } }, `passport verify ${exp.file}`);
    assert.equal(cliVerify.kind, "success");
    assert.equal(cliVerify.data.workspaceRoot, ws2);
    assert.equal(cliVerify.data.workspaceDrifted, true, "#30 verify must check current checkout ws2, not old ws1");
    assert.match(cliVerify.text, new RegExp(ws2.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")));

    // #31: Oversized >4 MiB task automatically compacts on export so it fits within MAX_PASSPORT_FILE_BYTES and can be re-imported via CLI!
    const hugeEvidence = "X".repeat(2_300_000);
    const hugeTask = {
      ...task,
      id: "t31-huge",
      nodeRuns: [{
        stageId: "s1",
        attempt: 2,
        status: "accepted",
        reports: [
          { id: "r1", evidence: hugeEvidence, summary: "old", evidenceFiles: [{ file: "k.js", textSha256: sha256(content1) }] },
          { id: "r2", evidence: hugeEvidence, summary: "latest", evidenceFiles: [{ file: "k.js", textSha256: sha256(content1) }] },
        ],
      }],
    };
    const expHuge = await exportTaskPassport({ task: hugeTask, stateDir });
    assert.equal(expHuge.ok, true);
    assert.equal(expHuge.compacted, true);
    assert.equal(expHuge.overImportLimit, false);
    assert.ok(expHuge.byteSize <= MAX_PASSPORT_FILE_BYTES);

    // And CLI passport verify accepts a ~2.6 MiB passport (previously rejected by 2 MiB CLI cap!)
    const pad26 = "Y".repeat(2_600_000);
    const medTask = { ...task, id: "t31-med", objective: "2.6MB", clarifications: [{ id: "q1", answer: pad26 }] };
    const expMed = await exportTaskPassport({ task: medTask, stateDir });
    assert.ok(expMed.byteSize > 2 * 1024 * 1024 && expMed.byteSize < MAX_PASSPORT_FILE_BYTES);
    const cliMed = await runCmd({ session: { id: "s-ws1", header: { cwd: ws1 } } }, `passport verify ${expMed.file}`);
    assert.equal(cliMed.kind, "success", `CLI must accept 2.6MB passport up to 4MB unified limit: ${cliMed.text}`);
  } finally {
    safeRm(ws1);
    safeRm(ws2);
    safeRm(stateDir);
  }
});

test("CK-32 (#32): successful disk persistence strips stale lastPersistError from JSON on disk", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck32-st-"));
  try {
    const st = await createStore(stateDir);
    const taskWithStaleErr = {
      id: "t32",
      objective: "strip stale persist error",
      phase: "active",
      planVersion: 1,
      criteria: [],
      stages: [],
      nodeRuns: [],
      findings: [],
      reviews: [],
      revision: 1,
      lastPersistError: { message: "OLD_TRANSIENT_EPERM", at: 12345 },
    };
    st.set(taskWithStaleErr);
    await st.flushStrict();

    const onDisk = JSON.parse(fs.readFileSync(path.join(stateDir, "mentor-task.json"), "utf8"));
    assert.equal(onDisk.lastPersistError, undefined, "disk JSON must never retain stale lastPersistError after successful write");
    assert.equal(st.get().lastPersistError, undefined);
  } finally {
    safeRm(stateDir);
  }
});

test("CK-33 & CK-35 (#33 & #35): explicit unknown sessionId returns empty view and projectHistory filters before limiting to 30", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck33-st-"));
  const projA = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-projA-"));
  const projB = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-projB-"));
  try {
    const stores = await createSessionStores(createStore, { stateDir });
    const s1 = await stores.forSession("sess-known");
    s1.set({
      id: "t-known",
      objective: "known session task",
      phase: "active",
      mainSessionId: "sess-known",
      workspaceRoot: projA,
      criteria: [],
      stages: [],
      nodeRuns: [],
      findings: [],
      reviews: [],
      revision: 1,
      updatedAt: Date.now(),
    });
    await s1.flushStrict();

    // #33: Unknown explicit sessionId must return empty view, NOT leak s1's task
    const unknownView = stores.selectReadOnly({ sessionId: "sess-brand-new-unknown" });
    assert.equal(unknownView.get(), null, "explicit unknown sessionId must not fall back to global selected task");
    // Global selector (no sessionId) still returns selected
    assert.equal(stores.selectReadOnly({}).get()?.id, "t-known");

    // #35: Write 1 older archived task for projA + 35 newer archived tasks for projB into stateDir/history/
    const histDir = path.join(stateDir, "history");
    fs.mkdirSync(histDir, { recursive: true });
    const oldProjAFile = path.join(histDir, `${sha256("projA-old")}.json`);
    fs.writeFileSync(oldProjAFile, JSON.stringify({
      id: "task-projA-old",
      workspaceRoot: projA,
      phase: "archived",
      updatedAt: 1000,
    }), "utf8");
    const oldDate = new Date(Date.now() - 60_000);
    fs.utimesSync(oldProjAFile, oldDate, oldDate);

    for (let i = 0; i < 35; i += 1) {
      const f = path.join(histDir, `${sha256(`projB-${i}`)}.json`);
      fs.writeFileSync(f, JSON.stringify({
        id: `task-projB-${i}`,
        workspaceRoot: projB,
        phase: "archived",
        updatedAt: 2000 + i,
      }), "utf8");
    }

    const histA = await stores.projectHistory({ id: "t-known", workspaceRoot: projA });
    assert.equal(histA.some((t) => t.id === "task-projA-old"), true,
      "35 newer projB archives must NOT evict projA's older archive from projectHistory");
    assert.equal(histA.every((t) => t.workspaceRoot === projA), true);
  } finally {
    safeRm(stateDir);
    safeRm(projA);
    safeRm(projB);
  }
});

test("CK-34 (#34): memory-mode snapshots pin earliest baseline, deduplicate identical manifests, and stay bounded", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck34-ws-"));
  try {
    fs.writeFileSync(path.join(ws, "a.txt"), "v0\n", "utf8");
    const baseline = await captureWorkspaceSnapshot({ workspaceRoot: ws, stateDir: "", taskId: "t34-mem", saveBlobs: true });
    assert.equal(baseline.ok, true);

    // Capture 40 more snapshots with changing file contents
    for (let i = 1; i <= 40; i += 1) {
      fs.writeFileSync(path.join(ws, "a.txt"), `v${i}\n`, "utf8");
      const s = await captureWorkspaceSnapshot({ workspaceRoot: ws, stateDir: "", taskId: "t34-mem", saveBlobs: true });
      assert.equal(s.ok, true);
    }

    // Earliest pinned baseline must STILL be usable for diff and rollback!
    const diff = await computeStageDiffAudit({ workspaceRoot: ws, stateDir: "", taskId: "t34-mem", baseline });
    assert.equal(diff.ok, true);
    assert.equal(diff.allChangedFiles.some((f) => f.path === "a.txt"), true);
    const rb = await rollbackToSnapshot({
      workspaceRoot: ws,
      stateDir: "",
      taskId: "t34-mem",
      targetSnapshot: baseline,
      force: true,
    });
    assert.equal(rb.ok, true);
    assert.equal(fs.readFileSync(path.join(ws, "a.txt"), "utf8"), "v0\n");
  } finally {
    safeRm(ws);
  }
});

test("CK-36 (Red-Team #1a & #1b): serial ancestor s1->s2 rollback is allowed, while truncated parallel sibling fails closed", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck36-ws-"));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck36-st-"));
  try {
    fs.writeFileSync(path.join(ws, "app.js"), "export const v = 1;\n", "utf8");
    const snapAfterS1 = await captureWorkspaceSnapshot({ workspaceRoot: ws, stateDir, taskId: "t36", saveBlobs: true });

    // s2 depends on s1 and modifies the SAME app.js
    fs.writeFileSync(path.join(ws, "app.js"), "export const v = 2;\n", "utf8");
    const snapAfterS2 = await captureWorkspaceSnapshot({ workspaceRoot: ws, stateDir, taskId: "t36", saveBlobs: true });

    const serialTask = {
      id: "t36",
      objective: "serial s1 -> s2",
      phase: "active",
      planVersion: 1,
      workspaceRoot: ws,
      stages: [
        { id: "s1", title: "S1", criterionIds: ["c1"], writePaths: ["app.js"], dependsOn: [] },
        { id: "s2", title: "S2", criterionIds: ["c2"], writePaths: ["app.js"], dependsOn: ["s1"] },
      ],
      criteria: [{ id: "c1", text: "1" }, { id: "c2", text: "2" }],
      nodeRuns: [
        { stageId: "s1", attempt: 1, status: "accepted" },
        { stageId: "s2", attempt: 1, status: "accepted" },
      ],
      stageCheckpoints: { s2: snapAfterS1 },
      lastDiffAudits: {
        s1: { changedFiles: [{ path: "app.js", status: "modified" }], currentSnapshot: snapAfterS1 },
        s2: { changedFiles: [{ path: "app.js", status: "modified" }], currentSnapshot: snapAfterS2 },
      },
      team: { enabled: true, completionRequestedVersion: 1 },
      reviews: [],
      findings: [],
      revision: 3,
    };
    const store = createMemoryStore(serialTask);
    store.settings = { stateDir };
    const admin = createAdminActions({ VERSION: "2.5.1", startTeam: () => [], deliverTeamNote: () => {}, continueMain: async () => ({}) });
    const rbS2 = await admin.tryHandlePreAuthAction("mentor_stage_rollback", { stageId: "s2", force: true }, { store, task: store.get(), human: true, cfg: { stateDir } });
    assert.equal(rbS2.ok, true, `serial rollback of s2 must NOT be blocked by ancestor s1: ${JSON.stringify(rbS2)}`);
    assert.equal(fs.readFileSync(path.join(ws, "app.js"), "utf8"), "export const v = 1;\n");
    assert.equal(store.get().team.completionRequestedVersion, null, "rollback must also clear team.completionRequestedVersion");

    // Now add an independent parallel sibling s3 whose audit was truncated (>50 files) → rolling back s2 MUST fail closed!
    fs.writeFileSync(path.join(ws, "app.js"), "export const v = 3;\n", "utf8");
    const parallelTruncatedTask = {
      ...serialTask,
      stages: [
        ...serialTask.stages,
        { id: "s3", title: "S3", criterionIds: ["c3"], writePaths: [], dependsOn: [] },
      ],
      criteria: [...serialTask.criteria, { id: "c3", text: "3" }],
      nodeRuns: [
        { stageId: "s1", attempt: 1, status: "accepted" },
        { stageId: "s2", attempt: 1, status: "accepted" },
        { stageId: "s3", attempt: 1, status: "accepted" },
      ],
      lastDiffAudits: {
        ...serialTask.lastDiffAudits,
        s3: { changedFiles: [{ path: "other.js", status: "added" }], totalChangedFiles: 60, truncatedFiles: true },
      },
    };
    const store2 = createMemoryStore(parallelTruncatedTask);
    store2.settings = { stateDir };
    const rbBlocked = await admin.tryHandlePreAuthAction("mentor_stage_rollback", { stageId: "s2", force: true }, { store: store2, task: store2.get(), human: true, cfg: { stateDir } });
    assert.equal(rbBlocked.ok, false);
    assert.equal(rbBlocked.details?.reason, "sibling-stage-conflict");
  } finally {
    safeRm(ws);
    safeRm(stateDir);
  }
});

test("CK-37 (Red-Team #2 & #5): passport import preserves planning for unapproved reviewing and sanitizes paused prePausePhase", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck37-ws-"));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck37-st-"));
  try {
    fs.writeFileSync(path.join(ws, "a.js"), "export const a = 1;\n", "utf8");
    const planReviewTask = {
      id: "t37-plan-rev",
      objective: "unapproved plan in reviewing",
      phase: "reviewing",
      planVersion: 1,
      approvedPlanVersion: null,
      requireApproval: true,
      workspaceRoot: ws,
      stages: [{ id: "s1", title: "S1", criterionIds: ["c1"], writePaths: ["a.js"] }],
      criteria: [{ id: "c1", text: "ok" }],
      nodeRuns: [{ stageId: "s1", attempt: 0, status: "pending", reports: [] }],
      reviews: [],
      findings: [],
      revision: 2,
    };
    const exp1 = await exportTaskPassport({ task: planReviewTask, stateDir });
    const st1 = createMemoryStore(null);
    const imp1 = await importTaskPassport({ passport: exp1.passport, targetStore: st1, targetSessionId: "s-1", workspaceRoot: ws, stateDir });
    assert.equal(imp1.ok, true);
    assert.equal(imp1.phase, "planning", "unapproved plan in reviewing must transition to planning, never active");

    const pausedTask = { ...planReviewTask, id: "t37-paused", phase: "paused", prePausePhase: "reviewing" };
    const exp2 = await exportTaskPassport({ task: pausedTask, stateDir });
    const st2 = createMemoryStore(null);
    const imp2 = await importTaskPassport({ passport: exp2.passport, targetStore: st2, targetSessionId: "s-2", workspaceRoot: ws, stateDir });
    assert.equal(imp2.ok, true);
    assert.equal(imp2.phase, "paused");
    assert.equal(st2.get().prePausePhase, "planning", "paused prePausePhase=reviewing must be sanitized");
  } finally {
    safeRm(ws);
    safeRm(stateDir);
  }
});

test("CK-38 (Red-Team #3): failed export snapshot records workspaceFingerprint.ok=false and verifies as unverifiable", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck38-st-"));
  try {
    const missingWs = path.join(os.tmpdir(), `mentor-ck38-missing-${Date.now()}`);
    const task = {
      id: "t38-fail-exp",
      objective: "missing root on export",
      phase: "active",
      planVersion: 1,
      approvedPlanVersion: 1,
      workspaceRoot: missingWs,
      stages: [{ id: "s1", title: "S1", criterionIds: ["c1"], writePaths: ["a.js"] }],
      criteria: [{ id: "c1", text: "ok" }],
      nodeRuns: [{ stageId: "s1", attempt: 0, status: "pending", reports: [] }],
      reviews: [],
      findings: [],
      revision: 1,
    };
    const exp = await exportTaskPassport({ task, stateDir });
    assert.equal(exp.ok, true);
    assert.equal(exp.workspaceFingerprint?.ok, false);
    const ver = await verifyTaskPassport({ passport: exp.passport, workspaceRoot: missingWs, stateDir });
    assert.equal(ver.ok, true);
    assert.equal(ver.workspaceUnverifiable, true);
    assert.equal(ver.status, "unverifiable");
    assert.doesNotMatch(ver.summary, /工作区指纹均一致/u);
  } finally {
    safeRm(stateDir);
  }
});

test("CK-39 (Red-Team #4 & #6): takeover rollback restores previous terminal task to disk and passport --replace fails closed if archiveExisting throws", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck39-ws-"));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck39-st-"));
  try {
    fs.writeFileSync(path.join(ws, "a.js"), "export const a = 1;\n", "utf8");
    // 1) Takeover rollback with non-null prevTargetMemory must write prevTargetMemory back to disk on abort
    let targetDisk = { id: "old-done", phase: "completed", ownershipGeneration: 1, revision: 9 };
    let targetMem = targetDisk;
    let srcState = { id: "t39-src", phase: "active", mainSessionId: "s-old", ownershipGeneration: 1, revision: 1, updatedAt: 100 };
    const sourceStore = {
      get: () => srcState,
      set: (v) => { srcState = v; },
      clear: () => { srcState = null; },
      flush: async () => {},
    };
    const targetStore = {
      get: () => targetMem,
      set: (v) => { targetMem = v; },
      restoreMemory: (v) => { targetMem = v; },
      flushStrict: async () => {
        targetDisk = targetMem;
        // Continuously mutate source during every flush so all 3 takeover attempts abort & roll back!
        if (targetMem?.id === "t39-src") {
          srcState = { ...srcState, revision: srcState.revision + 1, updatedAt: srcState.updatedAt + 1 };
        }
      },
    };
    await assert.rejects(
      () => takeoverTaskSession({
        registry: { findSession: () => null, forSession: async () => targetStore },
        sourceStore,
        targetSessionId: "s-new",
        reason: "shift",
      }),
      (err) => err?.code === ERR.STALE_PLAN,
    );
    assert.equal(targetDisk.id, "old-done", "target disk must be rolled back to prevTargetMemory (no split-brain!)");

    // 2) Passport --replace fails closed if archiveExisting throws while replacing an active task
    const pTask = {
      id: "t39-import",
      objective: "import",
      phase: "active",
      planVersion: 1,
      approvedPlanVersion: 1,
      workspaceRoot: ws,
      stages: [{ id: "s1", title: "S1", criterionIds: ["c1"], writePaths: ["a.js"] }],
      criteria: [{ id: "c1", text: "ok" }],
      nodeRuns: [{ stageId: "s1", attempt: 0, status: "pending", reports: [] }],
      reviews: [],
      findings: [],
      revision: 1,
    };
    const exp = await exportTaskPassport({ task: pTask, stateDir });
    const activeStore = createMemoryStore({ id: "active-existing", phase: "active", revision: 4 });
    const imp = await importTaskPassport({
      passport: exp.passport,
      targetStore: activeStore,
      targetSessionId: "s-act",
      workspaceRoot: ws,
      stateDir,
      replaceActive: true,
      archiveExisting: async () => { throw new Error("ENOSPC: disk full"); },
    });
    assert.equal(imp.ok, false);
    assert.equal(imp.reason, "archive-existing-failed");
    assert.equal(activeStore.get().id, "active-existing", "active task must remain untouched when archiving fails");
  } finally {
    safeRm(ws);
    safeRm(stateDir);
  }
});

test("CK-40: truncated/incomplete snapshot fail-opens Zero-Delta guard in both verification-intel and runStagePreGate", async () => {
  const sameFiles = [{ path: "out/02-pak/a.bin", status: "added", addedLines: 0, removedLines: 0 }];
  const fp = computeDiffFingerprint("diff --git a/x b/x\n+1", sameFiles);

  // 1) Normal non-truncated identical fingerprint on attempt 2 still blocks
  const blocked = checkZeroDeltaSubmission({
    previousDiffAudit: { diffFingerprint: fp },
    currentUnifiedDiff: "diff --git a/x b/x\n+1",
    currentChangedFiles: sameFiles,
    attempt: 2,
  });
  assert.equal(blocked.blocked, true);

  // 2) Truncated current snapshot fail-opens
  const truncCur = checkZeroDeltaSubmission({
    previousDiffAudit: { diffFingerprint: fp },
    currentUnifiedDiff: "diff --git a/x b/x\n+1",
    currentChangedFiles: sameFiles,
    attempt: 2,
    truncated: true,
  });
  assert.equal(truncCur.blocked, false);
  assert.equal(truncCur.skippedReason, "snapshot-truncated-or-incomplete");

  // 3) Truncated previous audit fail-opens even if current is not truncated
  const truncPrev = checkZeroDeltaSubmission({
    previousDiffAudit: { diffFingerprint: fp, truncated: true },
    currentUnifiedDiff: "diff --git a/x b/x\n+1",
    currentChangedFiles: sameFiles,
    attempt: 2,
  });
  assert.equal(truncPrev.blocked, false);

  // 4) Real runStagePreGate with truncated baseline snapshot on attempt=2 does NOT falsely block with Zero-Delta
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck40-ws-"));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck40-st-"));
  try {
    fs.writeFileSync(path.join(ws, "in-window.txt"), "v1\n", "utf8");
    const snap0 = await captureWorkspaceSnapshot({ workspaceRoot: ws, stateDir, taskId: "t40", saveBlobs: true });
    fs.writeFileSync(path.join(ws, "in-window.txt"), "v2\n", "utf8");
    const truncatedBaseline = { ...snap0, truncated: true, incomplete: true };
    const firstDiff = await computeStageDiffAudit({
      workspaceRoot: ws,
      stateDir,
      taskId: "t40",
      baseline: truncatedBaseline,
      evidenceRefs: ["tools/out-of-window.py"],
    });
    assert.equal(firstDiff.ok, true);
    assert.equal(firstDiff.truncated, true);
    assert.equal(firstDiff.audit.truncated, true);
    assert.equal(firstDiff.audit.incomplete, true);
    assert.deepEqual(firstDiff.audit.unchangedCitedFiles, [], "truncated snapshot must not flag out-of-window cited files as unchanged");

    const sameFp = computeDiffFingerprint(firstDiff.unifiedDiff, firstDiff.allChangedFiles);
    const task = {
      id: "t40",
      objective: "huge repo truncated zero-delta",
      phase: "active",
      planVersion: 1,
      workspaceRoot: ws,
      stages: [{ id: "s1", title: "S1", criterionIds: ["c1"], writePaths: ["tools/out-of-window.py"] }],
      criteria: [{ id: "c1", text: "fix" }],
      nodeRuns: [{ stageId: "s1", attempt: 2, status: "rework" }],
      stageCheckpoints: { s1: truncatedBaseline },
      lastDiffAudits: { s1: { ...firstDiff.audit, diffFingerprint: sameFp } },
      reviews: [],
      findings: [],
      revision: 2,
    };
    const store = createMemoryStore(task);
    store.settings = { stateDir, enableDiffAudit: true, enableZeroDeltaGuard: true, enablePrechecks: false };
    const pre = await runStagePreGate({
      store,
      task,
      args: { taskId: "t40", stageId: "s1", attempt: 2, planVersion: 1, evidence: "updated out-of-window file" },
      human: false,
      cfg: store.settings,
    });
    assert.equal(pre.hostDiffResult?.ok, true);
    assert.equal(pre.hostDiffResult?.truncated, true);
  } finally {
    safeRm(ws);
    safeRm(stateDir);
  }
});

test("CK-41: explicit paper genie zoom animation is not disabled by systemReduced, and mind-map canvas restores smooth zoom transition", () => {
  const clientSrc = fs.readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  assert.doesNotMatch(clientSrc, /if\(policy!=='paper'\|\|systemReduced\)/u, "explicit paper motion must not be disabled by Windows MinAnimate=0");
  assert.match(clientSrc, /if\(policy!=='paper'\)\{/u);
  assert.match(clientSrc, /'data-motion-policy':appearance\.motion/u);
  assert.match(clientSrc, /\.mt-mm-canvas\{transition:transform 160ms var\(--mt-ease\)\}/u);
  assert.match(clientSrc, /\.mt-mm-viewport\[data-panning='1'\] \.mt-mm-stage,\.mt-mm-viewport\[data-panning='1'\] \.mt-mm-canvas\{transition:none\}/u);
});

test("CK-42: BFS opendir + per-dir cap + focusPaths + .mentorignore eliminates blind spots in giant non-Git artifact repos", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck42-ws-"));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck42-st-"));
  try {
    // Replicate exact lghub-unpack topology:
    //   out/00-inventory/ (2 files)
    //   out/02-pak/ (80 artifact files — exceeds small test maxFilesPerDir=20!)
    //   out/03-pe/ (target dir AFTER giant 02-pak alphabetically)
    //   out/07-report/ (target dir AFTER giant 02-pak alphabetically)
    //   tools/pe_resource.py (sibling dir AFTER out/ alphabetically)
    fs.mkdirSync(path.join(ws, "out", "00-inventory"), { recursive: true });
    fs.mkdirSync(path.join(ws, "out", "02-pak"), { recursive: true });
    fs.mkdirSync(path.join(ws, "out", "03-pe"), { recursive: true });
    fs.mkdirSync(path.join(ws, "out", "07-report"), { recursive: true });
    fs.mkdirSync(path.join(ws, "tools"), { recursive: true });

    fs.writeFileSync(path.join(ws, "out", "00-inventory", "inv.txt"), "inv\n", "utf8");
    for (let i = 0; i < 80; i += 1) {
      fs.writeFileSync(path.join(ws, "out", "02-pak", `chunk_${String(i).padStart(4, "0")}.bin`), `pak-${i}\n`, "utf8");
    }
    fs.writeFileSync(path.join(ws, "tools", "pe_resource.py"), "VERSION = 1\n", "utf8");

    // 1) WITHOUT .mentorignore: even with maxScanFiles=60 & maxFilesPerDir=20 (so out/02-pak exceeds BOTH!),
    //    BFS + per-dir cap MUST NOT starve sibling dirs tools/, out/03-pe/, out/07-report/!
    const snap0 = await captureWorkspaceSnapshot({
      workspaceRoot: ws,
      stateDir,
      taskId: "t42",
      maxScanFiles: 60,
      maxFilesPerDir: 20,
    });
    assert.equal(snap0.ok, true);
    assert.equal(snap0.truncated, true, "out/02-pak exceeded per-dir cap so truncated must remain true");
    assert.ok(snap0.cappedDirs?.includes("out/02-pak"), `expected out/02-pak in cappedDirs, got ${JSON.stringify(snap0.cappedDirs)}`);

    // Now modify tools/pe_resource.py and add out/03-pe/index.csv & out/07-report/summary.md (all alphabetically AFTER out/02-pak!)
    fs.writeFileSync(path.join(ws, "tools", "pe_resource.py"), "VERSION = 2\n", "utf8");
    fs.writeFileSync(path.join(ws, "out", "03-pe", "index.csv"), "name,size\na.dll,10\n", "utf8");
    fs.writeFileSync(path.join(ws, "out", "07-report", "summary.md"), "# Report\n", "utf8");

    const diff1 = await computeStageDiffAudit({
      workspaceRoot: ws,
      stateDir,
      taskId: "t42",
      baseline: snap0,
      writePaths: ["tools/pe_resource.py", "out/03-pe/**", "out/07-report/**"],
      maxScanFiles: 60,
      maxFilesPerDir: 20,
    });
    assert.equal(diff1.ok, true);
    const paths1 = diff1.allChangedFiles.map((f) => f.path);
    assert.ok(paths1.includes("tools/pe_resource.py"), `tools/pe_resource.py must be visible in diff: ${JSON.stringify(paths1)}`);
    assert.ok(paths1.includes("out/03-pe/index.csv"), `out/03-pe/index.csv must be visible in diff: ${JSON.stringify(paths1)}`);
    assert.ok(paths1.includes("out/07-report/summary.md"), `out/07-report/summary.md must be visible in diff: ${JSON.stringify(paths1)}`);
    assert.ok(diff1.audit.cappedDirs?.includes("out/02-pak"));

    // 2) WITH .mentorignore excluding out/02-pak: full scan completes with truncated=false & incomplete=false!
    fs.writeFileSync(path.join(ws, ".mentorignore"), "# unpacked pak dump\nout/02-pak/\n", "utf8");
    const snapClean0 = await captureWorkspaceSnapshot({
      workspaceRoot: ws,
      stateDir,
      taskId: "t42-clean",
      maxScanFiles: 60,
      maxFilesPerDir: 20,
    });
    assert.equal(snapClean0.ok, true);
    assert.equal(snapClean0.truncated, false, ".mentorignore must eliminate truncation cleanly");
    assert.equal(snapClean0.incomplete, false);

    fs.writeFileSync(path.join(ws, "out", "07-report", "extra.md"), "added\n", "utf8");
    const diffClean = await computeStageDiffAudit({
      workspaceRoot: ws,
      stateDir,
      taskId: "t42-clean",
      baseline: snapClean0,
      maxScanFiles: 60,
      maxFilesPerDir: 20,
    });
    assert.equal(diffClean.ok, true);
    assert.equal(diffClean.truncated, false);
    assert.ok(diffClean.allChangedFiles.some((f) => f.path === "out/07-report/extra.md" && f.status === "added"));
  } finally {
    safeRm(ws);
    safeRm(stateDir);
  }
});

test("CK-43: Electron desktop prechecks resolve real standalone node.exe and never poison env with ELECTRON_RUN_AS_NODE", async () => {
  // 1) Non-Electron process keeps process.execPath directly
  const nonElectron = resolveNodeExecutable({
    isElectron: false,
    execPath: process.execPath,
    bypassCache: true,
  });
  assert.equal(nonElectron.bin, process.execPath);
  assert.equal(nonElectron.isElectronFallback, false);
  assert.equal(nonElectron.source, "process-execPath");

  // 2) Simulated Electron host prefers bundled standalone node over PATH and Electron execPath
  const fakeExec = process.platform === "win32"
    ? "C:\\Apps\\DeepSeek Harness\\DeepSeek Harness.exe"
    : "/opt/DeepSeek Harness/deepseek-harness";
  const fakeRes = process.platform === "win32"
    ? "C:\\Apps\\DeepSeek Harness\\resources"
    : "/opt/DeepSeek Harness/resources";
  const expectedBundled = path.join(
    fakeRes,
    "runtime",
    "primary-runtime",
    "dependencies",
    "node",
    "bin",
    process.platform === "win32" ? "node.exe" : "node",
  );
  const bundled = resolveNodeExecutable({
    isElectron: true,
    execPath: fakeExec,
    resourcesPath: fakeRes,
    probe: (cand) => cand === expectedBundled,
    bypassCache: true,
  });
  assert.equal(bundled.bin, expectedBundled);
  assert.equal(bundled.isElectronFallback, false);
  assert.equal(bundled.source, "bundled-node");

  // scrubbedEnv must strip ELECTRON_RUN_AS_NODE and prepend bundled node bin dir to PATH
  const prevRunAsNode = process.env.ELECTRON_RUN_AS_NODE;
  process.env.ELECTRON_RUN_AS_NODE = "1";
  try {
    const envBundled = scrubbedEnv({ resolvedNode: bundled });
    assert.equal(envBundled.ELECTRON_RUN_AS_NODE, undefined, "must not set ELECTRON_RUN_AS_NODE when real node is resolved");
    const pathKey = Object.keys(envBundled).find((k) => k.toUpperCase() === "PATH") || "PATH";
    const firstPathEntry = String(envBundled[pathKey] ?? "").split(path.delimiter)[0];
    assert.equal(
      process.platform === "win32" ? firstPathEntry.toLowerCase() : firstPathEntry,
      process.platform === "win32" ? path.dirname(expectedBundled).toLowerCase() : path.dirname(expectedBundled),
      "bundled node directory must be prepended to PATH for shell prechecks",
    );
  } finally {
    if (prevRunAsNode === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
    else process.env.ELECTRON_RUN_AS_NODE = prevRunAsNode;
  }

  // 3) Simulated Electron host with no bundled node falls back to PATH node
  const pathNode = resolveNodeExecutable({
    isElectron: true,
    execPath: fakeExec,
    resourcesPath: fakeRes,
    probe: (cand) => cand === "node.exe" || cand === "node",
    bypassCache: true,
  });
  assert.equal(pathNode.isElectronFallback, false);
  assert.equal(pathNode.source, "path-node");

  // 4) Simulated Electron host with NO real node anywhere falls back cleanly with isElectronFallback=true
  const fallback = resolveNodeExecutable({
    isElectron: true,
    execPath: fakeExec,
    resourcesPath: fakeRes,
    probe: () => false,
    bypassCache: true,
  });
  assert.equal(fallback.bin, fakeExec);
  assert.equal(fallback.isElectronFallback, true);
  assert.equal(fallback.source, "electron-fallback");
  const envFb = scrubbedEnv({ resolvedNode: fallback });
  assert.equal(envFb.ELECTRON_RUN_AS_NODE, "1", "fallback Electron binary must enable ELECTRON_RUN_AS_NODE=1");

  // 5) Real behavioral check: runScopedChangedTestPrechecks executes a real node:test with rmSync temp cleanup cleanly
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck43-ws-"));
  try {
    fs.mkdirSync(path.join(ws, "test"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, "test", "cleanup.test.mjs"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import fs from "node:fs";',
        'import os from "node:os";',
        'import path from "node:path";',
        'test("temp dir cleanup succeeds without EPERM", () => {',
        '  const d = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck43-sub-"));',
        '  fs.writeFileSync(path.join(d, "a.txt"), "ok", "utf8");',
        '  fs.rmSync(d, { recursive: true, force: true });',
        '  assert.equal(fs.existsSync(d), false);',
        '});',
      ].join("\n"),
      "utf8",
    );
    const res = await runScopedChangedTestPrechecks({
      workspaceRoot: ws,
      changedFiles: ["test/cleanup.test.mjs"],
    });
    assert.equal(res.ok, true, `scoped test precheck must pass cleanly: ${JSON.stringify(res)}`);
    assert.equal(res.results.length, 1);
    assert.equal(res.results[0].ok, true);
  } finally {
    safeRm(ws);
  }
});

test("CK-44: nested-subdirectory subtree budget prevents out/02-pak/locales__* from starving out/03-pe and rolls up cappedDirs to parent", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck44-ws-"));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "mentor-ck44-st-"));
  try {
    // Replicate nested pak explosion: 10 subdirs x 8 files = 80 files (> maxFilesPerSubtree=25),
    // even though each leaf dir (8 files) is WELL below maxFilesPerDir=50!
    for (let d = 0; d < 10; d += 1) {
      const sub = path.join(ws, "out", "02-pak", `locales__${String(d).padStart(2, "0")}`);
      fs.mkdirSync(sub, { recursive: true });
      for (let f = 0; f < 8; f += 1) {
        fs.writeFileSync(path.join(sub, `str_${f}.dat`), `d${d}-f${f}\n`, "utf8");
      }
    }
    // Sibling out/03-pe (15 files), out/07-report (4 files), tools/pe_resource.py — ALL alphabetically after out/02-pak
    fs.mkdirSync(path.join(ws, "out", "03-pe"), { recursive: true });
    for (let i = 0; i < 15; i += 1) {
      fs.writeFileSync(path.join(ws, "out", "03-pe", `res_${String(i).padStart(2, "0")}.bin`), `pe-${i}\n`, "utf8");
    }
    fs.mkdirSync(path.join(ws, "out", "07-report"), { recursive: true });
    for (let i = 0; i < 4; i += 1) {
      fs.writeFileSync(path.join(ws, "out", "07-report", `rep_${i}.md`), `rep-${i}\n`, "utf8");
    }
    fs.mkdirSync(path.join(ws, "tools"), { recursive: true });
    fs.writeFileSync(path.join(ws, "tools", "pe_resource.py"), "V = 1\n", "utf8");

    const snap0 = await captureWorkspaceSnapshot({
      workspaceRoot: ws,
      stateDir,
      taskId: "t44",
      maxScanFiles: 80,
      maxFilesPerDir: 50,
      maxFilesPerSubtree: 25,
      maxFilesPerTopDir: 70,
    });
    assert.equal(snap0.ok, true);
    assert.equal(snap0.truncated, true);
    assert.ok(snap0.cappedDirs?.includes("out/02-pak"), `expected parent rollup out/02-pak in cappedDirs, got ${JSON.stringify(snap0.cappedDirs)}`);
    assert.equal(
      snap0.cappedDirs?.some((d) => d.startsWith("out/02-pak/")),
      false,
      `leaf subdirs must be rolled up to out/02-pak, got ${JSON.stringify(snap0.cappedDirs)}`,
    );

    // Mutate out/03-pe, out/07-report, and tools/pe_resource.py WITHOUT .mentorignore and WITHOUT focusPaths
    fs.writeFileSync(path.join(ws, "out", "03-pe", "index.csv"), "pe,ok\n", "utf8");
    fs.writeFileSync(path.join(ws, "out", "03-pe", "res_14.bin"), "pe-14-updated\n", "utf8");
    fs.writeFileSync(path.join(ws, "out", "07-report", "rep_3.md"), "rep-3-updated\n", "utf8");
    fs.writeFileSync(path.join(ws, "tools", "pe_resource.py"), "V = 2\n", "utf8");

    const diff = await computeStageDiffAudit({
      workspaceRoot: ws,
      stateDir,
      taskId: "t44",
      baseline: snap0,
      maxScanFiles: 80,
      maxFilesPerDir: 50,
      maxFilesPerSubtree: 25,
      maxFilesPerTopDir: 70,
    });
    assert.equal(diff.ok, true);
    const changed = diff.allChangedFiles.map((f) => f.path);
    assert.ok(changed.includes("out/03-pe/index.csv"), `out/03-pe/index.csv must be visible: ${JSON.stringify(changed)}`);
    assert.ok(changed.includes("out/03-pe/res_14.bin"), `out/03-pe/res_14.bin must be visible: ${JSON.stringify(changed)}`);
    assert.ok(changed.includes("out/07-report/rep_3.md"), `out/07-report/rep_3.md must be visible: ${JSON.stringify(changed)}`);
    assert.ok(changed.includes("tools/pe_resource.py"), `tools/pe_resource.py must be visible: ${JSON.stringify(changed)}`);
    assert.deepEqual(diff.audit.cappedDirs, ["out/02-pak"]);
  } finally {
    safeRm(ws);
    safeRm(stateDir);
  }
});
