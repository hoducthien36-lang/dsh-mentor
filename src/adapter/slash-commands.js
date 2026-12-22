/**
 * dsh-mentor 适配层：/mentor 斜杠命令通道路由与安全 CLI 文件读取器。
 */

import { realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";

import { parseMentorCommand, helpText, formatStatus } from "../commands/channel.js";
import { isSensitivePath } from "../review/evidence-reader.js";
import { detectSuggestedPrechecks, resolveNodeExecutable } from "../runtime/prechecks.js";
import { getVerifyCacheStats } from "../runtime/verify-cache.js";
import { computeStageDiffAudit } from "../runtime/workspace-diff.js";
import { readTrustBattery } from "../runtime/trust-battery.js";
import {
  EFFICIENCY_PROFILES,
  PROFILE_PRESETS,
  computeEfficiencyMetrics,
} from "../runtime/efficiency-profile.js";
import { analyzePlanAmbiguity, formatClarificationMarkdown } from "../plan/ambiguity-gate.js";
import { attributeStageFailure } from "../runtime/verification-intel.js";
import { cancelMentorRuntime } from "./worker-runtime.js";

/** 把命令通道的返回收敛成宿主命令 handler 的形状 */
export function commandReply(out) {
  return { kind: out && out.kind === "error" ? "error" : "success", text: String((out && out.text) ?? "") };
}

const MAX_CLI_IMPORT_BYTES = 2 * 1024 * 1024;
const ALLOWED_TEST_BINARIES = new Set(["node", "npm", "pnpm", "yarn", "pytest", "vitest", "jest", "cargo", "go"]);
const UNIVERSAL_DANGEROUS_TEST_FLAGS_RE =
  /^--(?:eval|print|require|import|loader|experimental-loader|experimental-preload|input-type|exec|toolexec|shell|script-shell)(?:=.*)?$/u;
const NODE_DANGEROUS_SHORT_FLAG_RE = /^-[a-zA-Z]*[eprc]/u;
const GO_DANGEROUS_EXEC_FLAG_RE = /^--?(?:exec|toolexec)(?:=.*)?$/u;
const REQUIRED_SUBCOMMANDS = Object.freeze({
  go: new Set(["test"]),
  cargo: new Set(["test", "nextest"]),
  npm: new Set(["test", "t"]),
  pnpm: new Set(["test", "t"]),
  yarn: new Set(["test", "t"]),
});

export function validateCliTestSpec(file, args) {
  const rawFile = String(file ?? "").trim();
  if (!rawFile || /[\\/:\s]/u.test(rawFile)) {
    return { ok: false, error: `安全拦截：测试运行器必须是裸命令名，禁止含路径或驱动器分隔符（${rawFile}）` };
  }
  const bin = rawFile.toLowerCase().replace(/\.(?:exe|cmd|bat)$/iu, "");
  if (!ALLOWED_TEST_BINARIES.has(bin)) {
    return { ok: false, error: `安全拦截：仅允许常见测试运行器（${[...ALLOWED_TEST_BINARIES].join("/")}），拒绝执行 ${rawFile}` };
  }
  const cleanArgs = Array.isArray(args) ? args.map((a) => String(a)) : [];
  const allowedSubs = REQUIRED_SUBCOMMANDS[bin];
  if (allowedSubs) {
    const firstSub = cleanArgs[0]?.toLowerCase() ?? "";
    if (!allowedSubs.has(firstSub)) {
      return {
        ok: false,
        error: `安全拦截：${bin} 仅允许测试子命令（${[...allowedSubs].join("/")}），拒绝执行 ${cleanArgs[0] ?? "(空)"}`,
      };
    }
  }
  for (const arg of cleanArgs) {
    if (
      UNIVERSAL_DANGEROUS_TEST_FLAGS_RE.test(arg) ||
      (bin === "node" && NODE_DANGEROUS_SHORT_FLAG_RE.test(arg)) ||
      (bin === "go" && GO_DANGEROUS_EXEC_FLAG_RE.test(arg))
    ) {
      return { ok: false, error: `安全拦截：测试参数禁止内联代码执行或加载器标志（${arg}）` };
    }
  }
  return { ok: true, spec: { file: bin === "node" ? resolveNodeExecutable().bin : bin, args: cleanArgs } };
}

async function readSafeCliJsonFile(rawPathStr, rootDir, extraAllowedDir = null, { maxBytes = MAX_CLI_IMPORT_BYTES } = {}) {
  const cleaned = String(rawPathStr ?? "").trim().replace(/^["']|["']$/gu, "");
  if (!cleaned) return { ok: false, error: "文件路径为空" };
  const targetPath = path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(rootDir, cleaned);
  const allowedRoots = [rootDir, extraAllowedDir].filter(Boolean).map((d) => {
    try { return realpathSync(path.resolve(d)); } catch { return path.resolve(d); }
  });
  let realTarget;
  try {
    realTarget = realpathSync(targetPath);
  } catch (err) {
    return { ok: false, error: `文件不存在或无法解析：${String(err?.message ?? err)}` };
  }
  const matchedRoot = allowedRoots.find((base) => {
    const rel = path.relative(base, realTarget);
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  });
  if (!matchedRoot) {
    return { ok: false, error: "安全拦截：目标文件位于当前工作区与允许的插件子目录之外（拒绝跨目录读取）" };
  }
  const relForSens = path.relative(matchedRoot, realTarget).replace(/\\/gu, "/");
  if (isSensitivePath(relForSens) || isSensitivePath(realTarget) || isSensitivePath(path.basename(realTarget))) {
    return { ok: false, error: "安全拦截：禁止读取密钥/凭据等敏感文件" };
  }
  // 使用文件句柄 fstat + readFile 消除 stat→readFile TOCTOU 竞态
  const fh = await open(realTarget, "r");
  try {
    const st = await fh.stat();
    if (!st.isFile()) return { ok: false, error: "目标路径不是普通文件" };
    if (st.size > maxBytes) {
      return { ok: false, error: `文件过大（${st.size}B > ${maxBytes}B 上限），已拒绝读取` };
    }
    const text = await fh.readFile("utf8");
    return { ok: true, data: JSON.parse(text), realPath: realTarget };
  } finally {
    await fh.close();
  }
}

export function createSlashCommandHandler({ store, ctx, cfg, VERSION, runAction }) {
  const runCommandInner = async (agent, rawInput) => {
    const trimmed = typeof rawInput === "string" ? rawInput.trim() : "";
    const [verbHead = "", ...verbRest] = trimmed.split(/\s+/u);
    const lowVerb = verbHead.toLowerCase();
    if (lowVerb === "handoff") {
      const scoped = await store.forAgent(agent);
      const cur = scoped.get();
      if (!cur) return { kind: "error", text: "当前会话没有可交接的任务。" };
      if (["archived", "completed"].includes(cur.phase)) {
        return { kind: "error", text: `当前任务已处于终态（${cur.phase}），无需跨会话接班。` };
      }
      const { buildShiftHandoff } = await import("../runtime/handoff-shift.js");
      const brief = buildShiftHandoff(cur);
      return { kind: "success", text: brief.markdown, data: brief };
    }
    if (lowVerb === "restore") {
      const scoped = await store.forAgent(agent);
      const taskId = verbRest[0] || undefined;
      let targetStore = scoped;
      if (taskId) {
        const found = store.all().find(s => s.get()?.id === taskId);
        if (!found) return { kind: "error", text: `找不到任务 ${taskId}，请核对任务编号后重试。` };
        targetStore = found;
      } else if (!scoped.get()) {
        return { kind: "error", text: "当前会话没有可恢复的归档任务；如需恢复其他会话的任务，请指定编号：/mentor restore <taskId>" };
      }
      const r = await runAction("mentor_task_restore", { ...(taskId ? { taskId } : {}) }, { agent, store: targetStore }, store, ctx, cfg, true);
      return r.ok ? { kind: "success", text: formatStatus(targetStore), data: r.value } : { kind: "error", text: r.message, data: r };
    }
    if (lowVerb === "takeover") {
      const taskId = verbRest[0];
      if (!taskId) return { kind: "error", text: "需要指定任务编号：/mentor takeover <taskId>" };
      const scoped = await store.forAgent(agent);
      const r = await runAction("mentor_session_takeover", { taskId, reason: verbRest.slice(1).join(" ").trim() || "shift-handoff" }, { agent, store: scoped }, store, ctx, cfg, true);
      if (!r.ok) return { kind: "error", text: r.message, data: r };
      const nextScoped = await store.forAgent(agent);
      return { kind: "success", text: r.value.handoff?.markdown || formatStatus(nextScoped), data: r.value };
    }
    if (lowVerb === "rigor") {
      const scoped = await store.forAgent(agent);
      const tier = verbRest[0];
      if (!tier) {
        const cur = scoped.get();
        if (!cur) return { kind: "error", text: "当前会话没有活跃任务。用法：/mentor rigor <express|standard|strict>" };
        const info = cur.rigor;
        return { kind: "success", text: `当前严格度：${info?.tier ?? "standard"}${info?.reasons?.length ? "（" + info.reasons.join("；") + "）" : ""}`, data: info ?? null };
      }
      const r = await runAction("mentor_rigor_set", { rigor: tier }, { agent, store: scoped }, store, ctx, cfg, true);
      return r.ok ? { kind: "success", text: `严格度已更新为 ${r.value.rigor.tier}（${r.value.rigor.reasons.join("；")}）`, data: r.value } : { kind: "error", text: r.message, data: r };
    }
    if (lowVerb === "profile") {
      const scoped = await store.forAgent(agent);
      const target = verbRest[0];
      if (!target) {
        const cur = scoped.get();
        const effCfg = scoped.settings ?? cfg;
        const activeProfile = cur?.efficiencyProfile ?? effCfg.efficiencyProfile ?? EFFICIENCY_PROFILES.BALANCED;
        return {
          kind: "success",
          text: `当前效率档位：${activeProfile}（defaultRigor=${effCfg.defaultRigor}, workerIsolation=${effCfg.workerIsolation}, autoParallelTeam=${effCfg.autoParallelTeam}, inlineReview=${effCfg.enableInlineReview}, completionFusion=${effCfg.enableCompletionFusion}）。用法：/mentor profile <balanced|turbo|strict>`,
          data: { efficiencyProfile: activeProfile, preset: PROFILE_PRESETS[activeProfile] ?? null },
        };
      }
      const r = await runAction("mentor_profile_set", { profile: target }, { agent, store: scoped }, store, ctx, cfg, true);
      return r.ok
        ? { kind: "success", text: `效率档位已切换为 ${r.value.efficiencyProfile}（严格度=${r.value.rigor?.tier ?? r.value.preset.defaultRigor}，隔离=${r.value.preset.workerIsolation}，自动并行=${r.value.preset.autoParallelTeam}）`, data: r.value }
        : { kind: "error", text: r.message, data: r };
    }
    if (lowVerb === "efficiency") {
      const scoped = await store.forAgent(agent);
      const cur = scoped.get();
      if (!cur) return { kind: "error", text: "当前会话没有活跃任务。" };
      const metrics = computeEfficiencyMetrics(cur);
      const tb = cur.trustBatterySnapshot ?? (cfg.stateDir && cur.workspaceRoot ? await readTrustBattery(cfg.stateDir, cur.workspaceRoot).catch(() => null) : null);
      const prof = cur.efficiencyProfile ?? cfg.efficiencyProfile ?? EFFICIENCY_PROFILES.BALANCED;
      const lines = [
        `v2.2 效率自证面板（档位=${prof} · 轨道=${cur.lastRiskTier ?? "未判定"}）`,
        metrics.summaryText || "尚无阶段完成/审查数据",
        ...(metrics.optimizationHint ? [`⚡ 优化建议：${metrics.optimizationHint}`] : []),
        ...(tb ? [`信任电池：${tb.level}% · 错误预算 ${tb.errorBudgetRemaining}/${tb.maxErrorBudget} · 独立 LLM 连绿 ${tb.consecutiveCleanLlmTasks}/5`] : []),
      ];
      return { kind: "success", text: lines.join("\n"), data: { efficiencyProfile: prof, metrics, trustBattery: tb } };
    }
    if (lowVerb === "rollback") {
      const scoped = await store.forAgent(agent);
      const dryRun = verbRest.includes("--dry-run") || verbRest.includes("--preview");
      const force = verbRest.includes("--force");
      const allowTaskFallback = verbRest.includes("--allow-task-fallback") || verbRest.includes("--task-fallback");
      const stageId = verbRest.find((t) => !t.startsWith("--")) || undefined;
      const r = await runAction("mentor_stage_rollback", { ...(stageId ? { stageId } : {}), dryRun, force, allowTaskFallback }, { agent, store: scoped }, store, ctx, cfg, true);
      if (!r.ok) return { kind: "error", text: r.message, data: r };
      const v = r.value;
      const previewWarnings = [
        ...(v.truncated ? ["⛔ 快照已截断，禁止自动回滚"] : v.incomplete ? ["⛔ 快照存在不可读目录或文件，禁止自动回滚"] : []),
        ...(v.siblingConflicts?.length ? [`⛔ 涉及并行兄弟阶段产物：${v.siblingConflicts.slice(0, 5).join("、")}`] : []),
        ...(v.oversizedBackups?.length ? [`⛔ 超大 Git 对象（>64 MiB）：${v.oversizedBackups.slice(0, 5).map((x) => x.path || x).join("、")}`] : []),
        ...(v.missingBackups?.length ? [`⛔ 缺少备份文件：${v.missingBackups.slice(0, 5).join("、")}`] : []),
        ...(v.externalConflicts?.length ? [`⚠ 外部修改冲突：${v.externalConflicts.join("、")}`] : []),
        ...(!v.externalConflicts?.length && v.externalCheckWarning ? [`⚠ ${v.externalCheckWarning}`] : []),
      ];
      const hardBlocked = Boolean(v.truncated || v.incomplete || v.siblingConflicts?.length || v.oversizedBackups?.length || v.missingBackups?.length);
      const needsForce = Boolean(v.externalConflicts?.length || v.externalCheckWarning);
      const dryRunHint = hardBlocked
        ? "当前不可执行自动回滚。"
        : needsForce
          ? "确认覆盖请去掉 --dry-run 并附加 --force。"
          : "确认执行请去掉 --dry-run。";
      const text = v.dryRun
        ? `回滚预览（${v.stageId}）：将恢复 ${v.toRestore.length} 个文件、删除 ${v.toDelete.length} 个新建文件${previewWarnings.length ? `；${previewWarnings.join("；")}` : ""}。${dryRunHint}`
        : `已精准回滚阶段 ${v.stageId}：恢复 ${v.restoredFiles.length} 个文件、移除 ${v.deletedFiles.length} 个新建文件（未修改其他文件 mtime）。`;
      return { kind: "success", text, data: v };
    }
    if (lowVerb === "prechecks") {
      const scoped = await store.forAgent(agent);
      const root = scoped.get()?.workspaceRoot || agent?.session?.header?.cwd;
      if (!root) return { kind: "error", text: "未定位到项目目录，请先创建任务或切换工作目录。" };
      const list = await detectSuggestedPrechecks(root);
      if (!list.length) return { kind: "success", text: "未在项目根目录探测到常见构建/测试清单；改动 .js/.json 时仍会自动运行安全语法检查。", data: [] };
      const lines = list.map((s) => `  · [${s.source}] ${s.command}${s.scriptPreview ? `  (${s.scriptPreview})` : ""}`);
      return { kind: "success", text: "只读探测到的前置检查建议（需在计划或配置中显式声明才会执行）：\n" + lines.join("\n"), data: list };
    }
    if (lowVerb === "receipt") {
      const scoped = await store.forAgent(agent);
      const cur = scoped.get();
      if (!cur) return { kind: "error", text: "当前会话没有活跃任务，无法生成 PR 验证收据。" };
      const { buildVerificationReceipt } = await import("../review/receipt.js");
      const rec = buildVerificationReceipt(cur);
      return { kind: "success", text: rec.markdown, data: rec };
    }
    if (lowVerb === "clarify") {
      const scoped = await store.forAgent(agent);
      const cur = scoped.get();
      if (!cur) return { kind: "error", text: "当前会话没有活跃任务。" };
      if (verbRest.length === 0) {
        const rep = cur.ambiguityReport ?? analyzePlanAmbiguity({
          objective: cur.objective ?? "", stages: cur.stages ?? [], criteria: cur.criteria ?? [], clarifications: cur.clarifications ?? [],
        });
        return { kind: "success", text: formatClarificationMarkdown(rep), data: rep };
      }
      const [qid, ...ansWords] = verbRest;
      const answer = ansWords.join(" ").trim();
      if (!qid || !answer) return { kind: "error", text: "用法：/mentor clarify <问题ID> <你的决定>" };
      const r = await runAction("mentor_clarify_answer", { questionId: qid, answer }, { agent, store: scoped }, store, ctx, cfg, true);
      return r.ok
        ? { kind: "success", text: `已记录澄清（${qid}）。${formatClarificationMarkdown(r.value.ambiguityReport)}`, data: r.value }
        : { kind: "error", text: r.message, data: r };
    }
    if (lowVerb === "trace") {
      const scoped = await store.forAgent(agent);
      const cur = scoped.get();
      if (!cur) return { kind: "error", text: "当前会话没有可导出的任务轨迹。" };
      const { exportAtifTrace } = await import("../runtime/atif-trace.js");
      const exported = await exportAtifTrace(cfg.stateDir ?? "", cur, { pluginVersion: VERSION, defaultRigor: cfg.defaultRigor });
      const m = exported.trace.final_metrics;
      return {
        kind: "success",
        text: `已导出 ${exported.trace.schema_version} 脱敏轨迹${exported.file ? `：${exported.file}` : "（纯内存模式未落盘）"}\n步骤 ${m.total_steps} · 通过阶段 ${m.accepted_stages}/${m.total_stages} · 返工 ${m.total_reworks} · 卡死事件 ${m.stuck_events}`,
        data: exported,
      };
    }
    if (lowVerb === "replay") {
      const targetFile = verbRest.join(" ").trim() || null;
      if (!targetFile && !cfg.stateDir) {
        return { kind: "error", text: "未启用持久化 stateDir，请指定轨迹文件路径：/mentor replay <atif.json>" };
      }
      const scoped = await store.forAgent(agent).catch(() => null);
      const wsRoot = scoped?.get?.()?.workspaceRoot || agent?.session?.header?.cwd || null;
      let resolvedTarget = targetFile;
      if (targetFile) {
        const root = wsRoot || (cfg.stateDir ? path.join(cfg.stateDir, "traces") : process.cwd());
        const checked = await readSafeCliJsonFile(targetFile, root, cfg.stateDir ? path.join(cfg.stateDir, "traces") : null);
        if (!checked.ok) return { kind: "error", text: `ATIF 回放安全拦截：${checked.error}` };
        resolvedTarget = checked.realPath;
      }
      const { replayTraceDirectory } = await import("../runtime/atif-trace.js");
      const rep = await replayTraceDirectory(cfg.stateDir ?? "", resolvedTarget, { allowedRoots: wsRoot ? [wsRoot] : [] });
      const text = rep.totalTraces === 0
        ? "暂无已保存的历史 ATIF 轨迹可供回放（任务完成或执行 /mentor trace 后会生成）。"
        : `离线回归回放完成：共 ${rep.totalTraces} 条轨迹，通过 ${rep.passedTraces}/${rep.totalTraces}，退化项 ${rep.totalRegressions}。` +
          (rep.totalRegressions > 0 ? "\n" + rep.results.flatMap((x) => x.regressions ?? []).slice(0, 5).map((s) => "  · " + s).join("\n") : "");
      return { kind: rep.ok ? "success" : "error", text, data: rep };
    }
    if (lowVerb === "passport") {
      const scoped = await store.forAgent(agent);
      const sub = (verbRest[0] || "export").toLowerCase();
      const { exportTaskPassport, verifyTaskPassport, importTaskPassport, MAX_PASSPORT_FILE_BYTES } = await import("../runtime/task-passport.js");
      if (sub === "export") {
        const cur = scoped.get();
        if (!cur) return { kind: "error", text: "当前会话没有可导出护照的任务。" };
        const exp = await exportTaskPassport({ task: cur, stateDir: cfg.stateDir ?? "" });
        if (!exp.ok) return { kind: "error", text: exp.message || "导出护照失败", data: exp };
        const extra = [
          ...(exp.preExportDriftedFiles?.length ? [`⚠ 导出前检测到 ${exp.preExportDriftedFiles.length} 个已验收证据文件已改动`] : []),
          ...(exp.compacted ? ["已自动压缩冗长历史以适配 4MB 导入上限"] : []),
          ...(exp.overImportLimit ? [`⚠ 护照体积仍超过 4MB 上限（${exp.byteSize}B），直接回导会被拒绝`] : []),
        ];
        return {
          kind: "success",
          text: `已导出任务护照（${exp.integrityDigest.slice(0, 12)}）${exp.file ? `：${exp.file}` : "（未配置 stateDir，仅返回数据）"}，覆盖 ${exp.evidenceCount} 个证据文件指纹${extra.length ? `；${extra.join("；")}` : ""}。`,
          data: exp,
        };
      }
      if (sub === "verify" || sub === "import") {
        const force = verbRest.includes("--force");
        const replaceActive = verbRest.includes("--replace");
        const file = verbRest.slice(1).filter((t) => !t.startsWith("--")).join(" ").trim();
        if (!file) return { kind: "error", text: `用法：/mentor passport ${sub} <passport.json>${sub === "import" ? " [--force] [--replace]" : ""}` };
        try {
          const sessionRoot = scoped.get()?.workspaceRoot || agent?.session?.header?.cwd || null;
          const root = sessionRoot || process.cwd();
          const loaded = await readSafeCliJsonFile(
            file,
            root,
            cfg.stateDir ? path.join(cfg.stateDir, "passports") : null,
            { maxBytes: MAX_PASSPORT_FILE_BYTES },
          );
          if (!loaded.ok) return { kind: "error", text: `读取任务护照失败：${loaded.error}` };
          const passport = loaded.data;
          if (sub === "verify") {
            const v = await verifyTaskPassport({ passport, workspaceRoot: sessionRoot, stateDir: cfg.stateDir ?? "" });
            const rootNote = v.workspaceRoot ? `（核对目录：${v.workspaceRoot}）` : "";
            return { kind: v.ok ? "success" : "error", text: `${v.summary || v.message || "校验完成"}${rootNote}`, data: v };
          }
          const sid = agent?.session?.id;
          const imp = await importTaskPassport({
            passport,
            targetStore: scoped,
            targetSessionId: sid,
            workspaceRoot: sessionRoot,
            stateDir: cfg.stateDir ?? "",
            force,
            replaceActive,
            archiveExisting: (st) => store.archiveBeforeReplace?.(st),
            // 只取消旧运行；中断状态由导入后的任务（rework/清空 reviewJobs）承接，
            // 不再在提交前改写旧任务，避免写盘失败时留下“已取消但无法恢复”的中间态。
            // 02/03：显式回传每个执行者的取消结果（含 no-runtime / failed），绝不返回 undefined 冒充成功。
            cancelExistingRuntime: async (st, tid, reason) => {
              try {
                const result = await cancelMentorRuntime(st, tid, reason);
                if (result && typeof result === "object") return result;
                return { ok: false, error: "cancel-runtime-returned-no-result", noRuntime: false, cancelled: 0 };
              } catch (error) {
                return { ok: false, error: String(error?.message ?? error), noRuntime: false, cancelled: 0 };
              }
            },
            // 01：会话注册表内保证唯一归属——另一会话仍持有同 ID 任务时默认拒绝复制，
            // 显式 --replace 才由导入按「接班」流程停运行、归档副本并释放旧归属。
            findOtherOwners: (taskId, targetStore) => store.otherOwners?.(taskId, targetStore) ?? [],
            // P1-2：归档/释放都把源版本元数据（任务ID+会话+代数+内容摘要）原样传给注册表；
            // 缺失字段时用 owner 摘要兜底，仍缺 stateDigest 则 releaseOwner 会 fail-closed 拒绝释放。
            archiveOtherOwner: (owner, meta = {}) => store.archiveOwner?.(owner?.store ?? owner, {
              ...meta,
              taskId: meta.taskId ?? owner?.taskId ?? null,
              sessionId: meta.sessionId ?? owner?.sessionId ?? null,
              generation: meta.generation ?? owner?.ownershipGeneration ?? null,
              ...(meta.stateDigest ? {} : (owner?.stateDigest ? { stateDigest: owner.stateDigest } : {})),
            }),
            releaseOtherOwner: (owner, meta = {}) => store.releaseOwner?.(owner?.store ?? owner, {
              ...meta,
              taskId: meta.taskId ?? owner?.taskId ?? null,
              sessionId: meta.sessionId ?? owner?.sessionId ?? null,
              generation: meta.generation ?? owner?.ownershipGeneration ?? null,
              ...(meta.stateDigest ? {} : (owner?.stateDigest ? { stateDigest: owner.stateDigest } : {})),
            }),
            // 01 并发补口：跨会话同 taskId 的 --replace 用注册表级互斥串行，避免旧归属释放前双通过。
            withTaskLock: (taskId, fn) => store.withTaskLock?.(taskId, fn) ?? fn(),
          });
          const impNotes = [
            ...(imp.ok && imp.reopenedStages?.length ? [`因证据漂移重开阶段：${imp.reopenedStages.join("、")}`] : []),
            ...(imp.ok && imp.interruptedStages?.length ? [`已将中断阶段转为返工：${imp.interruptedStages.join("、")}`] : []),
            ...(imp.ok && imp.approvalRevoked ? ["目标项目要求人工批准，旧批准已作废，需重新批准计划"] : []),
            ...(imp.ok && imp.completedReopenedForReview ? ["⚠ 护照 completed 缺少可独立核验的证据文件指纹，已重开为 active 供人工复核"] : []),
            ...(imp.ok && !imp.verify?.evidenceBacked && !imp.completedReopenedForReview ? ["⚠ 该任务只能由工作区快照证明，无独立证据文件指纹，请人工复核"] : []),
            ...(imp.ok && imp.ownershipTakeover?.from?.length
              ? [`已从原持有会话（${imp.ownershipTakeover.from.map((o) => o.sessionId ?? o.taskId).join("、")}）接管唯一归属，旧副本已归档`]
              : []),
          ];
          return imp.ok
            ? { kind: "success", text: `已安全导入任务护照 ${imp.taskId}（generation=${imp.ownershipGeneration}）${impNotes.length ? `；${impNotes.join("；")}` : ""}。`, data: imp }
            : { kind: "error", text: imp.message || "导入护照失败", data: imp };
        } catch (err) {
          return { kind: "error", text: `读取任务护照失败：${String(err?.message ?? err)}` };
        }
      }
      return { kind: "error", text: "用法：/mentor passport <export|verify <file>|import <file> [--force] [--replace]>" };
    }
    if (lowVerb === "mutate" || lowVerb === "f2p") {
      const isMutate = lowVerb === "mutate";
      const scoped = await store.forAgent(agent);
      const cur = scoped.get();
      if (!cur || !cur.workspaceRoot) return { kind: "error", text: "当前会话没有带工作区的活跃任务。" };
      const stageId = verbRest[0] || cur.nodeRuns?.findLast?.((r) => r?.status !== "pending")?.stageId || cur.stages?.[0]?.id;
      const baseline = (stageId ? cur.stageCheckpoints?.[stageId] : null) ?? cur.stageCheckpoints?.__task__;
      if (!baseline?.ok) {
        return {
          kind: "error",
          text: isMutate
            ? "找不到阶段基线快照，无法定位本次 Diff 改动行。"
            : "找不到阶段基线快照，无法执行 Fail-to-Pass 验证。",
        };
      }
      const diffRes = await computeStageDiffAudit({
        workspaceRoot: cur.workspaceRoot,
        stateDir: cfg.stateDir ?? "",
        taskId: cur.id,
        baseline,
      });
      if (!diffRes.ok) return { kind: "error", text: `计算阶段 Diff 失败：${diffRes.reason}` };
      const validated = verbRest.length >= 2
        ? validateCliTestSpec(verbRest[1], verbRest.slice(2))
        : { ok: true, spec: { file: "node", args: ["--test"] } };
      if (!validated.ok) return { kind: "error", text: validated.error };
      if (isMutate) {
        const { runDiffScopedMutationTest } = await import("../runtime/diff-mutation.js");
        const mutRes = await runDiffScopedMutationTest({
          workspaceRoot: cur.workspaceRoot,
          unifiedDiff: diffRes.unifiedDiff,
          testSpec: validated.spec,
        });
        if (mutRes.ok && stageId && !store.shuttingDown && scoped.get()?.id === cur.id) {
          const latest = scoped.get();
          scoped.set({ ...latest, lastMutations: { ...(latest.lastMutations ?? {}), [stageId]: mutRes }, updatedAt: Date.now() });
        }
        return { kind: mutRes.ok ? "success" : "error", text: mutRes.summary || mutRes.message || "变异测试完成", data: mutRes };
      }
      const { verifyFailToPass } = await import("../runtime/diff-mutation.js");
      const f2p = await verifyFailToPass({
        workspaceRoot: cur.workspaceRoot,
        baselineSnapshot: baseline,
        stateDir: cfg.stateDir ?? "",
        taskId: cur.id,
        changedFiles: diffRes.allChangedFiles ?? diffRes.audit.changedFiles,
        testSpec: validated.spec,
      });
      return { kind: f2p.ok ? "success" : "error", text: f2p.summary || f2p.message || "F2P 验证完成", data: f2p };
    }
    if (lowVerb === "health") {
      const scoped = await store.forAgent(agent);
      const cur = scoped.get();
      const { evaluateTaskHealth } = await import("../runtime/task-health.js");
      const report = evaluateTaskHealth(cur);
      return { kind: report.ok ? "success" : "error", text: report.markdown, data: report };
    }
    if (lowVerb === "blast") {
      const scoped = await store.forAgent(agent);
      const cur = scoped.get();
      const root = cur?.workspaceRoot || agent?.session?.header?.cwd;
      if (!root) return { kind: "error", text: "未定位到工作区路径，无法分析影响面。" };
      const stageId = verbRest[0] || cur?.nodeRuns?.findLast?.((r) => r?.status !== "pending")?.stageId;
      const changed = (stageId ? cur?.lastDiffAudits?.[stageId]?.changedFiles : null) ?? verbRest.slice(0).map((p) => ({ path: p }));
      const { computeBlastRadius } = await import("../runtime/blast-radius.js");
      const br = computeBlastRadius({ workspaceRoot: root, changedFiles: changed });
      return { kind: br.ok ? "success" : "error", text: br.summary || "影响面分析完成", data: br };
    }
    if (lowVerb === "blame") {
      const scoped = await store.forAgent(agent);
      const cur = scoped.get();
      const attr = attributeStageFailure(cur, verbRest[0] || null);
      return { kind: attr.ok ? "success" : "error", text: attr.summary || "无法归因", data: attr };
    }
    if (lowVerb === "rewind") {
      const scoped = await store.forAgent(agent);
      const cur = scoped.get();
      if (!cur || ["completed", "archived"].includes(cur.phase)) {
        return { kind: "error", text: "当前会话没有活跃任务（终态任务不可时间旅行分叉）。" };
      }
      const pmIdx = verbRest.indexOf("--postmortem");
      const postmortem = pmIdx >= 0 ? verbRest.slice(pmIdx + 1).join(" ").trim() : "";
      const headTokens = pmIdx >= 0 ? verbRest.slice(0, pmIdx) : verbRest;
      // 仅从 --postmortem 之前的参数段解析模式与授权标志，避免复盘正文劫持参数；
      // 默认仅回退指定阶段且保留外部修改检查，扩大到任务基线或强制覆盖均须显式传参。
      const mode = headTokens.includes("--context") ? "context-only" : headTokens.includes("--code") ? "code-only" : "both";
      const allowTaskFallback = headTokens.includes("--allow-task-fallback") || headTokens.includes("--task-fallback");
      const force = headTokens.includes("--force");
      const explicitStage = headTokens.find((t) => !t.startsWith("--")) || null;
      const inferredStage = explicitStage || cur.nodeRuns?.findLast?.((r) => r?.status !== "pending")?.stageId || null;
      if (!inferredStage && !allowTaskFallback) {
        return {
          kind: "error",
          text: "未指定回溯阶段且当前没有已启动阶段，拒绝静默扩大到整个任务；如确需回退整个任务，请显式传入 `__task__` 或附加 `--allow-task-fallback`。",
        };
      }
      const stageId = inferredStage || "__task__";
      const { appendWalEntry, executeCounterfactualRewind } = await import("../runtime/saga-wal.js");
      const rw = await executeCounterfactualRewind({
        task: cur,
        checkpointId: stageId,
        mode,
        postmortem,
        restoreFiles: async (cpId) => {
          const rbRes = await runAction("mentor_stage_rollback", { stageId: cpId, allowTaskFallback, force }, { agent, store: scoped }, store, ctx, cfg, true);
          return rbRes.ok ? { ok: true, ...rbRes.value } : { ok: false, message: rbRes.message };
        },
      });
      if (!rw.ok) return { kind: "error", text: rw.message || "时间旅行失败", data: rw };
      const latest = scoped.get();
      if (!store.shuttingDown && latest?.id === cur.id && !["completed", "archived"].includes(latest.phase)) {
        const branches = [...(latest.timeTravelBranches ?? []), rw.branch].slice(-20);
        scoped.set({ ...latest, timeTravelBranches: branches, revision: (latest.revision ?? 0) + 1, updatedAt: Date.now() });
        if (cfg.stateDir) {
          try { await appendWalEntry(cfg.stateDir, latest.id, { type: "time-travel/rewind", stageId, payload: rw.branch }); } catch {}
        }
      }
      return { kind: "success", text: rw.dmailMessage || `已完成代码检查点 ${stageId} 回溯（${mode}）。`, data: rw };
    }
    if (lowVerb === "dsse") {
      const scoped = await store.forAgent(agent);
      const cur = scoped.get();
      const sub = (verbRest[0] || "sign").toLowerCase();
      const { signVerificationReceiptDsse, verifyDsseReceiptEnvelope, loadTrustedPublicKeyPem } = await import("../review/provenance-dsse.js");
      if (sub === "verify") {
        const allowSelfSigned = verbRest.slice(1).includes("--allow-self-signed");
        const fileArg = verbRest.slice(1).filter((t) => t !== "--allow-self-signed").join(" ").trim();
        if (!fileArg) return { kind: "error", text: "用法：/mentor dsse verify <envelope.json> [--allow-self-signed]" };
        const root = cur?.workspaceRoot || agent?.session?.header?.cwd || process.cwd();
        try {
          const loaded = await readSafeCliJsonFile(fileArg, root, cfg.stateDir ?? null);
          if (!loaded.ok) return { kind: "error", text: `DSSE 读取失败：${loaded.error}` };
          const raw = loaded.data;
          const trustedKey = await loadTrustedPublicKeyPem(cfg.stateDir ?? "");
          let verifyKeyPem = trustedKey?.publicKeyPem ?? null;
          let trustMode = "local-trusted-key";
          if (!verifyKeyPem) {
            if (allowSelfSigned && typeof raw?.publicKeyPem === "string" && raw.publicKeyPem.includes("PUBLIC KEY")) {
              verifyKeyPem = raw.publicKeyPem;
              trustMode = "self-signed-untrusted";
            } else {
              return { kind: "error", text: "DSSE 验签拦截：本机 stateDir 无可信 Ed25519 公钥，拒绝盲信文件自带公钥（如确认仅自检请显式附加 --allow-self-signed）。" };
            }
          }
          const verified = verifyDsseReceiptEnvelope({ envelope: raw.envelope ?? raw, publicKeyPem: verifyKeyPem });
          if (!verified.valid) {
            return { kind: "error", text: `DSSE 验签失败（${trustMode}）：${verified.reason || "invalid-signature"}`, data: { ...verified, trustMode } };
          }
          const tag = trustMode === "local-trusted-key" ? "本机可信公钥" : "自签名-非本机可信密钥";
          return { kind: "success", text: `DSSE Ed25519 验签通过[${tag}]（keyId=${verified.keyId ?? "?"}，taskId=${verified.statement?.predicate?.taskId ?? "?"}）。`, data: { ...verified, trustMode } };
        } catch (err) {
          return { kind: "error", text: `读取或解析 DSSE 文件失败：${String(err?.message ?? err)}` };
        }
      }
      if (sub !== "sign") {
        return { kind: "error", text: "用法：/mentor dsse <sign|verify <envelope.json> [--allow-self-signed]>" };
      }
      if (!cur) return { kind: "error", text: "当前会话没有可签发 DSSE 凭证的任务。" };
      const signed = await signVerificationReceiptDsse({ task: cur, stateDir: cfg.stateDir ?? "", pluginVersion: VERSION });
      return signed.ok
        ? { kind: "success", text: `已签发 in-toto v1 DSSE Ed25519 验证收据（keyId=${signed.keyId}，阶段 ${signed.statement.predicate.acceptedStages}/${signed.statement.predicate.totalStages}）。`, data: signed }
        : { kind: "error", text: signed.message || "签发失败", data: signed };
    }
    if (lowVerb === "sarif") {
      const scoped = await store.forAgent(agent);
      const cur = scoped.get();
      const sub = (verbRest[0] || "export").toLowerCase();
      const { exportTaskToSarif, importSarifFindings, mergeImportedSarifIntoTask } = await import("../review/sarif.js");
      if (sub === "import") {
        const tokens = verbRest.slice(1);
        const dryRun = tokens.includes("--dry-run");
        let stageOpt = null;
        const pathParts = [];
        for (let i = 0; i < tokens.length; i += 1) {
          if (tokens[i] === "--dry-run") continue;
          if (tokens[i] === "--stage" && i + 1 < tokens.length) {
            stageOpt = tokens[i + 1];
            i += 1;
            continue;
          }
          pathParts.push(tokens[i]);
        }
        const fileArg = pathParts.join(" ").trim();
        if (!fileArg) return { kind: "error", text: "用法：/mentor sarif import <report.sarif> [--stage <stageId>] [--dry-run]" };
        const root = cur?.workspaceRoot || agent?.session?.header?.cwd || process.cwd();
        try {
          const loaded = await readSafeCliJsonFile(fileArg, root, cfg.stateDir ?? null);
          if (!loaded.ok) return { kind: "error", text: `SARIF 读取失败：${loaded.error}` };
          const imported = importSarifFindings(loaded.data, { stageId: stageOpt });
          if (!imported.ok) {
            return { kind: "error", text: `SARIF 解析失败：${imported.reason || "invalid-sarif"}`, data: imported };
          }
          const blockingTotal = imported.findings.filter((f) => f.severity === "blocking").length;
          // 跨 await 重读最新任务状态，防覆盖并发裁决或状态变化
          const latest = scoped.get();
          const canCommit = Boolean(!store.shuttingDown && latest && (!cur || latest.id === cur.id) && !["completed", "archived"].includes(latest.phase) && !dryRun);
          if (!canCommit) {
            return {
              kind: "success",
              text: `已解析外部 SARIF 2.1.0 诊断 ${imported.findings.length} 条（blocking=${blockingTotal}）${dryRun ? "（--dry-run 预览，未写入任务）" : ""}。`,
              data: { ...imported, committed: false, added: 0, skippedDuplicates: 0 },
            };
          }
          const merged = mergeImportedSarifIntoTask(latest, imported.findings, { defaultStageId: stageOpt });
          if (merged.added > 0) {
            scoped.set({
              ...latest,
              findings: merged.findings,
              revision: (latest.revision ?? 0) + 1,
              updatedAt: Date.now(),
            });
            if (cfg.stateDir) {
              try {
                const { appendWalEntry } = await import("../runtime/saga-wal.js");
                await appendWalEntry(cfg.stateDir, latest.id, {
                  type: "sarif/import",
                  payload: { added: merged.added, blockingAdded: merged.blockingAdded, skippedDuplicates: merged.skippedDuplicates, stageBreakdown: merged.stageBreakdown },
                });
              } catch {}
            }
          }
          return {
            kind: "success",
            text: `已解析外部 SARIF 2.1.0 诊断 ${imported.findings.length} 条（blocking=${blockingTotal}），直连写入任务 findings ${merged.added} 条（blocking=${merged.blockingAdded}，去重跳过 ${merged.skippedDuplicates} 条）。`,
            data: { ...imported, committed: true, ...merged },
          };
        } catch (err) {
          return { kind: "error", text: `读取外部 SARIF 文件失败：${String(err?.message ?? err)}` };
        }
      }
      if (sub !== "export") {
        return { kind: "error", text: "用法：/mentor sarif <export|import <report.sarif> [--stage <stageId>] [--dry-run]>" };
      }
      if (!cur) return { kind: "error", text: "当前会话没有活跃任务，无法导出 SARIF 2.1.0。" };
      const sarif = exportTaskToSarif(cur, { pluginVersion: VERSION });
      const count = sarif.runs?.[0]?.results?.length ?? 0;
      return { kind: "success", text: `已导出 SARIF 2.1.0 诊断报告（共 ${count} 条结果）。`, data: sarif };
    }
    if (lowVerb === "model") {
      const scoped = await store.forAgent(agent);
      const effCfg = scoped.settings ?? cfg;
      const revRoute = effCfg.reviewerModel ?? null;
      const wrkRoute = effCfg.workerModel ?? null;
      const cacheStats = getVerifyCacheStats();
      const lines = [
        `审查模型路由：${revRoute ? JSON.stringify(revRoute) : "继承主会话（含安全 reasoningEffort 升降档）"}`,
        `助手模型路由：${wrkRoute ? JSON.stringify(wrkRoute) : "继承主会话"}`,
        `CAS 验证缓存：命中 ${cacheStats.hits} / 未命中 ${cacheStats.misses}（缓存 ${cacheStats.entries} 条，累计省 ${cacheStats.savedMs}ms，持久化=${cacheStats.persisted ? `磁盘/已加载 ${cacheStats.loadedFromDisk} 条` : "纯内存"}）`,
      ];
      return { kind: "success", text: lines.join("\n"), data: { reviewerModel: revRoute, workerModel: wrkRoute, verifyCache: cacheStats } };
    }
    if (lowVerb === "roi") {
      const scoped = await store.forAgent(agent);
      const cur = scoped.get();
      const root = cur?.workspaceRoot || agent?.session?.header?.cwd || "";
      const { loadReviewRoiSummary, computeVerificationBudget } = await import("../runtime/review-roi.js");
      const summary = cfg.stateDir ? await loadReviewRoiSummary(cfg.stateDir, { workspaceRoot: root }) : { totalJobs: 0, byRoute: [], advice: "未配置持久化 stateDir，仅展示当前任务预算。" };
      const budget = cur ? computeVerificationBudget(cur) : null;
      const lines = [
        `v2.4 Review-ROI 治理报告（历史审查 ${summary.totalJobs} 次 · 均值 ${Math.round((summary.avgWallMs || 0) / 1000)}s${summary.avgTtftMs != null ? ` · 均 TTFT ${summary.avgTtftMs}ms` : ""}${summary.cacheHitRatePct != null ? ` · 缓存命中 ${summary.cacheHitRatePct}%` : ""}）`,
        ...(summary.byRoute ?? []).slice(0, 6).map((r) =>
          `  · ${r.route}: ${r.jobs} 次 · 均 ${Math.round(r.avgWallMs / 1000)}s · pass ${r.pass} / revise ${r.revise}${r.escalated ? ` / 升档 ${r.escalated}` : ""}`,
        ),
        ...(budget ? [`当前任务审查预算：已用 ${Math.round(budget.reviewWallMs / 1000)}s（占比 ${budget.reviewWallPct}% · 状态 ${budget.status} · 建议 ${budget.recommendedAction}）`] : []),
        `建议：${summary.advice}`,
      ];
      return { kind: "success", text: lines.join("\n"), data: { summary, budget } };
    }
    if (lowVerb === "guard") {
      const scoped = await store.forAgent(agent);
      const cur = scoped.get();
      const root = cur?.workspaceRoot || agent?.session?.header?.cwd || "";
      const sub = (verbRest[0] || "list").toLowerCase();
      const {
        compileFindingToGuardRule,
        loadCompiledGuardRules,
        saveCompiledGuardRule,
        compileClosedFindingsFromTask,
        clearCompiledGuardRules,
      } = await import("../review/rule-compiler.js");
      if (sub === "add") {
        // 按独立 token "--" 分割，避免正则本身包含 --（如 --no-verify / i-- / <!--）被截断
        const sepTokenIdx = verbRest.indexOf("--", 1);
        const pattern = (sepTokenIdx >= 0 ? verbRest.slice(1, sepTokenIdx) : verbRest.slice(1)).join(" ").trim();
        const question = sepTokenIdx >= 0
          ? verbRest.slice(sepTokenIdx + 1).join(" ").trim()
          : `命中自定义防回归规则（${pattern}）`;
        const compiled = compileFindingToGuardRule({ text: question }, { pattern, question });
        if (!compiled.ok) return { kind: "error", text: `规则编译被拒（${compiled.reason}）：请提供安全且非空的正则模式，例如 /mentor guard add json\\.loads\\( -- 检查根类型校验` };
        if (!cfg.stateDir) return { kind: "success", text: `规则语法校验通过（${compiled.rule.id}），但未配置 stateDir 无法落盘。`, data: compiled.rule };
        const saved = await saveCompiledGuardRule(cfg.stateDir, root, compiled.rule);
        return saved.ok
          ? { kind: "success", text: `已编译并启用永久防线规则 ${saved.rule.id}（pattern=${saved.rule.pattern}，当前项目共 ${saved.total} 条）。`, data: saved }
          : { kind: "error", text: `保存规则失败：${saved.reason}` };
      }
      if (sub === "compile") {
        if (!cur) return { kind: "error", text: "当前会话没有活跃任务可编译规则。" };
        if (!cfg.stateDir) return { kind: "error", text: "未配置持久化 stateDir，无法落盘编译规则。" };
        const res = await compileClosedFindingsFromTask(cfg.stateDir, cur);
        return { kind: "success", text: res.compiled.length ? `已从本任务闭环阻断项编译 ${res.compiled.length} 条防线规则：${res.compiled.map((r) => r.id).join("、")}` : "本任务没有符合条件（已闭环且带代码片段的 blocking finding）可编译的规则。", data: res };
      }
      if (sub === "clear") {
        if (!cfg.stateDir) return { kind: "error", text: "未配置 stateDir。" };
        const res = await clearCompiledGuardRules(cfg.stateDir, root);
        return { kind: "success", text: `已清理当前项目 ${res.removed} 条编译规则（其余项目保留 ${res.remaining} 条）。`, data: res };
      }
      if (sub !== "list") {
        return { kind: "error", text: "用法：/mentor guard <list|add <正则> -- <核查问题>|compile|clear>" };
      }
      const rules = await loadCompiledGuardRules({ stateDir: cfg.stateDir ?? "", workspaceRoot: root });
      const text = rules.length === 0
        ? "当前项目尚无自定义/编译防线规则。可用 `/mentor guard add <正则> -- <核查问题>` 添加。"
        : `当前项目已启用 ${rules.length} 条「错一次永不再犯」防线规则：\n` + rules.map((r) => `  · [${r.id}] (${r.fileGlob}) /${r.pattern}/ — ${r.question}`).join("\n");
      return { kind: "success", text, data: rules };
    }
    if (lowVerb === "otel") {
      const scoped = await store.forAgent(agent);
      const cur = scoped.get();
      if (!cur) return { kind: "error", text: "当前会话没有活跃任务，无法导出 OTel GenAI 轨迹。" };
      const tokenMetrics = cur.mainSessionId ? store.readTokenUsage?.(cur.mainSessionId) : null;
      const { exportTaskToOtelSpans } = await import("../runtime/otel-export.js");
      const otel = exportTaskToOtelSpans(cur, { pluginVersion: VERSION, tokenMetrics });
      const spanCount = otel.resourceSpans?.[0]?.scopeSpans?.[0]?.spans?.length ?? 0;
      return { kind: "success", text: `已导出 OTel GenAI Semantic Conventions 追踪（共 ${spanCount} 个 Span）。`, data: otel };
    }
    if (lowVerb === "calibrate") {
      const [{ replayTraceDirectory }, { calibrateFromAtifTraces }] = await Promise.all([
        import("../runtime/atif-trace.js"),
        import("../runtime/otel-export.js"),
      ]);
      const rep = cfg.stateDir ? await replayTraceDirectory(cfg.stateDir, null) : { results: [] };
      const traces = (rep.results ?? []).map((x) => x.trace).filter(Boolean);
      const cal = calibrateFromAtifTraces(traces);
      return { kind: "success", text: cal.summary || cal.recommendations.join("\n"), data: cal };
    }
    if (lowVerb === "agents-md") {
      const scoped = await store.forAgent(agent);
      const root = scoped.get()?.workspaceRoot || agent?.session?.header?.cwd;
      const { discoverAgentsMdRules } = await import("../runtime/fitness-import.js");
      const discovered = await discoverAgentsMdRules(root);
      return discovered.found
        ? { kind: "success", text: `已发现 ${discovered.file}（${discovered.bytes} bytes）：提取 ${discovered.commands.length} 条命令、${discovered.rules.length} 条约束。`, data: discovered }
        : { kind: "success", text: "当前项目根目录未找到 AGENTS.md / CLAUDE.md。", data: discovered };
    }
    if (lowVerb === "pins") {
      const sub = (verbRest[0] || "list").toLowerCase();
      const { trustMcpToolPin, listMcpSchemaPins } = await import("../runtime/mcp-schema-pin.js");
      if (sub === "trust") {
        const toolName = verbRest[1];
        if (!toolName) return { kind: "error", text: "用法：/mentor pins trust <mcp__tool_name>" };
        const allTools = typeof ctx?.tools?.list === "function" ? await ctx.tools.list() : [];
        const found = (Array.isArray(allTools) ? allTools : []).find((t) => t?.name === toolName);
        if (!found) return { kind: "error", text: `未在当前宿主工具表中找到 ${toolName}` };
        const res = await trustMcpToolPin(cfg.stateDir ?? "", found);
        return res.ok
          ? { kind: "success", text: `已人工信任并更新 MCP 工具 ${res.name} 的 Schema 固定哈希（${res.sha256}）。`, data: res }
          : { kind: "error", text: res.message || "更新失败", data: res };
      }
      if (sub !== "list") {
        return { kind: "error", text: "用法：/mentor pins [list|trust <mcp__tool_name>]" };
      }
      const listed = await listMcpSchemaPins(cfg.stateDir ?? "");
      if (!listed.ok) return { kind: "error", text: `读取 MCP 固定表失败：${listed.readError}` };
      const text = listed.pins.length === 0
        ? "尚未固定任何外部 MCP 工具 Schema。"
        : "已固定的外部 MCP 工具 Schema：\n" + listed.pins.map((p) => `  · ${p.name} (${String(p.sha256).slice(0, 12)})`).join("\n");
      return { kind: "success", text, data: listed };
    }
    const parsed = parseMentorCommand(rawInput);
    if (parsed.error) return { kind: "error", text: parsed.error };
    if (parsed.verb === "help") {
      return {
        kind: "success",
        text: [
          helpText(),
          "常用提速与控制：",
          "  profile [balanced|turbo|strict]：切换效率档位（极速/平衡/严格）",
          "  efficiency：查看实时效率遥测（Ship/1-Turn/CAS 缓存/审阅瓶颈）",
          "  rigor [express|standard|strict]：查看或调整严格度（按风险只升不降）",
          "  rollback [stageId] [--dry-run] [--force]：按阶段快照精准回滚",
          "  handoff / takeover <taskId> / restore [taskId]：交接、接班或撤销归档",
          "进阶诊断与安全（按需）：",
          "  prechecks · clarify · receipt · model · health · blast · blame · roi · guard [list|add|compile|clear]",
          "  trace / replay · passport · sarif [export|import] · dsse [sign|verify] · pins · mutate · f2p · rewind · otel · calibrate · agents-md",
        ].join("\n"),
      };
    }
    const scoped = await store.forAgent(agent);
    const r = await runAction(parsed.action, parsed.params, { agent, store: scoped }, store, ctx, cfg, true);
    return r.ok
      ? { kind: "success", text: formatStatus(scoped), data: r.value }
      : { kind: "error", text: r.message, data: r };
  };
  const runCommand = async (agent, rawInput) => {
    try {
      return await runCommandInner(agent, rawInput);
    } catch (err) {
      return { kind: "error", text: `命令执行失败：${String(err?.message ?? err)}` };
    }
  };
  return runCommand;
}
