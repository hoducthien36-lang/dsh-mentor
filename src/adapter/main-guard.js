/**
 * dsh-mentor 适配层：主会话零信任运行时前置守卫
 * （paused 写保护含 apply_patch + protectedPaths 符号链接 realpath 校验 + Mini-TFA 污点追踪 + 5 级命令策略级联）。
 */

import { realpathSync } from "node:fs";
import path from "node:path";

import { RIGOR_TIERS } from "../runtime/rigor.js";
import { createSessionTaintState, evaluateTaintTransition } from "../runtime/taint-guard.js";
import { isWriteToolName, extractWriteTargetPaths, evaluateCommandPolicy } from "../runtime/policy-cascade.js";
import { globMatchesPath } from "../common.js";

export function registerMainSessionGuard(ctx, store, cfg, disposers) {
  if (typeof ctx?.tools?.guard !== "function") return;
  const taintBySession = new Map();
  const recordSecurityBlock = (scopedStore, entry) => {
    try {
      const cur = scopedStore?.get?.();
      if (!cur || ["archived", "completed"].includes(cur.phase)) return;
      const blocks = [...(cur.securityBlocks ?? []), { at: Date.now(), ...entry }].slice(-40);
      scopedStore.set({ ...cur, securityBlocks: blocks });
    } catch {}
  };
  const resolveCanonical = (rootDir, rawTarget) => {
    const abs = path.resolve(rootDir, String(rawTarget ?? ""));
    let best = abs;
    try {
      let probe = abs;
      const tail = [];
      while (probe && probe !== path.dirname(probe)) {
        try {
          const rp = realpathSync(probe);
          best = tail.length ? path.join(rp, ...tail.reverse()) : rp;
          break;
        } catch {
          tail.push(path.basename(probe));
          probe = path.dirname(probe);
        }
      }
    } catch {}
    return process.platform === "win32" ? best.toLowerCase() : best;
  };

  const disposeMainGuard = ctx.tools.guard((exec) => {
    const sid = exec?.agent?.session?.id;
    if (!sid) return;
    const scoped = store.findSession(sid);
    const task = scoped?.get?.();
    if (!task || task.enabled === false || ["archived", "completed"].includes(task.phase)) return;
    if (sid !== task.mainSessionId) return; // 子会话已有专属最小权限守卫
    const toolName = String(exec.name ?? "");
    if (!toolName || toolName.startsWith("mentor_")) return;

    // 1) paused 状态下硬拦截所有写工具（含 DSH v0.2.3+ apply_patch）
    if (task.phase === "paused" && isWriteToolName(toolName)) {
      const reason = `mentor-paused-write-blocked: 任务处于 paused 状态，禁止通过 ${toolName} 修改工作区`;
      recordSecurityBlock(scoped, { kind: "paused-write", tool: toolName, reason });
      return reason;
    }

    // 2) 仓库 .mentor/policy.json protectedPaths 写保护（同时支持 literal realpath 防符号链接绕过与 glob 匹配 + fail-closed）
    if (isWriteToolName(toolName) && Array.isArray(task.repoPolicy?.protectedPaths) && task.repoPolicy.protectedPaths.length) {
      const targets = extractWriteTargetPaths(toolName, exec.arguments);
      if (targets.length === 0) {
        const reason = `mentor-policy-protected-path: .mentor/policy.json 已启用受保护路径，拒绝无法解析目标文件的 ${toolName} 写入（fail-closed）`;
        recordSecurityBlock(scoped, { kind: "protected-path", tool: toolName, target: "<unparsed-target>", reason });
        return reason;
      }
      const rootDir = task.workspaceRoot || process.cwd();
      const canonicalRoot = resolveCanonical(rootDir, ".");
      const sep = path.sep;
      const rootPrefix = canonicalRoot.endsWith(sep) ? canonicalRoot : canonicalRoot + sep;
      for (const t of targets) {
        const resolvedT = resolveCanonical(rootDir, t);
        const inWorkspace = resolvedT === canonicalRoot || resolvedT.startsWith(rootPrefix);
        const relPosix = inWorkspace ? path.relative(canonicalRoot, resolvedT).replace(/\\/gu, "/") : "";
        const hitProtected = task.repoPolicy.protectedPaths.find((pp) => {
          const cleanPp = String(pp ?? "").trim();
          if (!cleanPp) return false;
          if (/[*?]/u.test(cleanPp)) {
            return Boolean(relPosix && globMatchesPath(cleanPp, relPosix));
          }
          const resolvedP = resolveCanonical(rootDir, cleanPp);
          const pPrefix = resolvedP.endsWith(sep) ? resolvedP : resolvedP + sep;
          return resolvedT === resolvedP || resolvedT.startsWith(pPrefix);
        });
        if (hitProtected) {
          const reason = `mentor-policy-protected-path: .mentor/policy.json 禁止修改受保护路径 ${hitProtected}`;
          recordSecurityBlock(scoped, { kind: "protected-path", tool: toolName, target: t.replace(/\\/gu, "/"), reason });
          return reason;
        }
      }
    }

    // 2.5) v2.3/v2.4 <5ms Pre-Write Scope Guard（OpenHands 双语料分离：仅查可执行写工具参数，不查文本提示）：
    //      支持 literal 路径（realpath 防符号链接越界）与 glob 通配符写域，并在 testChangePolicy="none" 下
    //      同时覆盖 apply_patch 补丁与 edit 工具（old_string/new_string）的测试断言删除预拦截。
    if (isWriteToolName(toolName) && task.phase === "active" && !task.pendingCheckpoint) {
      const runningRuns = (task.nodeRuns ?? []).filter((r) =>
        r && !r.batchId && !r.workerSessionId && (
          r.status === "running" ||
          (["pending", "rework"].includes(r.status) && Number.isFinite(r.startedAt) && r.startedAttempt === r.attempt)
        ),
      );
      if (runningRuns.length === 1) {
        const activeStage = (task.stages ?? []).find((s) => s && s.id === runningRuns[0].stageId);
        const declaredWrites = Array.isArray(activeStage?.writePaths) ? activeStage.writePaths.filter((p) => typeof p === "string" && p.trim()) : [];
        const targets = extractWriteTargetPaths(toolName, exec.arguments);
        const isPatchTool = /(?:^|_)patch$/iu.test(toolName);
        if (isPatchTool && targets.length === 0 && (declaredWrites.length > 0 || (activeStage && (activeStage.testChangePolicy ?? "none") === "none"))) {
          const reason = `mentor-stage-write-scope: 无法解析补丁工具 ${toolName} 的写入目标路径，按 fail-closed 拦截`;
          recordSecurityBlock(scoped, { kind: "write-scope", stageId: activeStage?.id ?? null, tool: toolName, target: "(unparseable-patch)", reason });
          return reason;
        }
        if (declaredWrites.length > 0 && targets.length > 0) {
          const rootDir = task.workspaceRoot || process.cwd();
          const canonicalRoot = resolveCanonical(rootDir, ".");
          const sep = path.sep;
          const rootPrefix = canonicalRoot.endsWith(sep) ? canonicalRoot : canonicalRoot + sep;
          const literalAllowed = declaredWrites.filter((wp) => !/[*?]/u.test(wp)).map((wp) => resolveCanonical(rootDir, wp));
          const globAllowed = declaredWrites.filter((wp) => /[*?]/u.test(wp));
          for (const t of targets) {
            const resolvedT = resolveCanonical(rootDir, t);
            const inWorkspace = resolvedT === canonicalRoot || resolvedT.startsWith(rootPrefix);
            const relPosix = inWorkspace ? path.relative(canonicalRoot, resolvedT).replace(/\\/gu, "/") : "";
            const allowed = literalAllowed.some((rp) => {
              const rpPrefix = rp.endsWith(sep) ? rp : rp + sep;
              return resolvedT === rp || resolvedT.startsWith(rpPrefix);
            }) || (inWorkspace && relPosix && globAllowed.some((g) => globMatchesPath(g, relPosix)));
            if (!allowed) {
              const reason = `mentor-stage-write-scope: 正在执行的阶段 ${activeStage.id} 声明写域为 [${declaredWrites.slice(0, 4).join(", ")}]，禁止越域写入 ${t.replace(/\\/gu, "/")}`;
              recordSecurityBlock(scoped, { kind: "write-scope", stageId: activeStage.id, tool: toolName, target: t.replace(/\\/gu, "/"), reason });
              return reason;
            }
          }
        }
        // 当阶段声明 testChangePolicy === "none" 时，预拦截 patch / edit / multi_edit / 整文件覆写删除测试断言的行为
        if (activeStage && (activeStage.testChangePolicy ?? "none") === "none" && targets.length > 0) {
          const touchesTest = targets.some((t) => /(?:^|\/)(?:__tests__|tests?|spec)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.(?:go|py|rs)$|(?:^|\/)test_[^/]*\.py$/iu.test(t.replace(/\\/gu, "/")));
          if (touchesTest) {
            const ASSERT_RE = /\b(?:assert(?:\.\w+)?\s*\(|expect\s*\(|assertEqual\s*\()/gu;
            const patchText = String(exec.arguments?.patch ?? exec.arguments?.diff ?? exec.arguments?.input ?? "");
            const patchDropsAssert = Boolean(patchText && /^-[^-].*\b(?:assert(?:\.\w+)?\s*\(|expect\s*\(|assertEqual\s*\()/mu.test(patchText));
            const editPairs = [];
            const topOld = exec.arguments?.old_string ?? exec.arguments?.oldText ?? exec.arguments?.Target;
            const topNew = exec.arguments?.new_string ?? exec.arguments?.newText ?? exec.arguments?.Replacement;
            if (typeof topOld === "string" || typeof topNew === "string") {
              editPairs.push([String(topOld ?? ""), String(topNew ?? "")]);
            }
            if (Array.isArray(exec.arguments?.edits)) {
              for (const ed of exec.arguments.edits) {
                if (ed && typeof ed === "object") {
                  editPairs.push([
                    String(ed.old_string ?? ed.oldText ?? ed.Target ?? ""),
                    String(ed.new_string ?? ed.newText ?? ed.Replacement ?? ""),
                  ]);
                }
              }
            }
            const editDropsAssert = editPairs.some(([oldStr, newStr]) => {
              const oldAsserts = oldStr ? (oldStr.match(ASSERT_RE) ?? []).length : 0;
              const newAsserts = newStr ? (newStr.match(ASSERT_RE) ?? []).length : 0;
              return oldAsserts > 0 && newAsserts < oldAsserts;
            });
            const fullWriteWipesTest = /^(?:write|write_file|create_file)$/iu.test(toolName) &&
              typeof (exec.arguments?.content ?? exec.arguments?.Content) === "string" &&
              ((String(exec.arguments?.content ?? exec.arguments?.Content).match(ASSERT_RE) ?? []).length === 0);
            if (patchDropsAssert || editDropsAssert || fullWriteWipesTest) {
              const reason = `mentor-prewrite-test-tamper: 阶段 ${activeStage.id} 的 testChangePolicy=none，禁止在写盘前直接删除或清空测试断言`;
              recordSecurityBlock(scoped, { kind: "prewrite-test-tamper", stageId: activeStage.id, tool: toolName, reason });
              return reason;
            }
          }
        }
      }
    }

    // 3) Mini-TFA 跨工具污点追踪（LRU 128 上限且优先淘汰非活跃会话防安全污点丢失）
    if (cfg.enableTaintGuard !== false) {
      let taintState = taintBySession.get(sid);
      if (!taintState) {
        taintState = createSessionTaintState(sid);
        taintBySession.set(sid, taintState);
        while (taintBySession.size > 128) {
          const activeSids = new Set([sid]);
          for (const st of typeof store.all === "function" ? store.all() : [scoped]) {
            const t = st?.get?.();
            if (!t) continue;
            if (t.mainSessionId) activeSids.add(t.mainSessionId);
            for (const j of t.reviewJobs ?? []) {
              if (["queued", "running"].includes(j?.status) && j.sessionId) activeSids.add(j.sessionId);
            }
            for (const w of t.workers ?? []) {
              if (["queued", "running"].includes(w?.status) && w.sessionId) activeSids.add(w.sessionId);
            }
          }
          let victim = null;
          for (const k of taintBySession.keys()) {
            if (!activeSids.has(k)) { victim = k; break; }
          }
          if (victim === null) victim = taintBySession.keys().next().value;
          if (victim === undefined) break;
          taintBySession.delete(victim);
        }
      } else {
        taintBySession.delete(sid);
        taintBySession.set(sid, taintState);
      }
      const tRes = evaluateTaintTransition(taintState, {
        toolName,
        args: exec.arguments ?? {},
        phase: task.phase,
        role: "main",
        strict: task.rigor?.tier === RIGOR_TIERS.STRICT,
      });
      if (tRes.blocked) {
        recordSecurityBlock(scoped, { kind: "tfa-block", code: tRes.code, tool: toolName, reason: tRes.reason, labels: tRes.labels });
        return `${tRes.code}: ${tRes.reason}`;
      }
    }

    // 4) 5 级确定性命令策略级联（拦截 P0 破坏性命令与只读阶段写 Shell）
    if (cfg.enableCommandPolicy !== false && /^(?:bash|sh|zsh|pwsh|powershell|cmd|cg|exec_command|run_command|shell)$/iu.test(toolName)) {
      const cmd = exec.arguments?.command ?? exec.arguments?.cmd ?? exec.arguments?.script ?? exec.arguments?.CommandLine ?? exec.arguments?.input ?? "";
      if (typeof cmd === "string" && cmd.trim()) {
        const polRes = evaluateCommandPolicy(cmd, {
          phase: task.phase,
          role: "main",
          policy: task.repoPolicy ?? null,
        });
        if (polRes.decision === "deny") {
          recordSecurityBlock(scoped, { kind: "command-policy", stage: polRes.stage, ruleId: polRes.ruleId, tool: toolName, reason: polRes.reason });
          return `${polRes.ruleId}: ${polRes.reason}`;
        }
      }
    }
  });
  if (typeof disposeMainGuard === "function") disposers.push(disposeMainGuard);
  disposers.push(() => taintBySession.clear());
}
