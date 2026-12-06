/**
 * v2.4 · 审阅覆盖率账本（CodeRabbit Security Coverage Ledger）+ 拒绝重采样判定（Codex Denial Resampling）
 *
 * 1. Coverage Ledger：追踪审查范围中的每个改动文件是否真被内联嵌入或被 `mentor_evidence_read` 读取，
 *    产出 `scopeFiles / inspectedFiles / uninspectedFiles / coveragePct`，防止“只看第 1 个文件就放行后面 4 个”。
 * 2. Denial Resampling：快模型分诊（fastTriage）在确定性检查全绿阶段给出“弱证据 revise”（0 引文、0 锚点、0 反例）时，
 *    触发透明升档至主推理模型二次确认，显著压低快模型假阳性返工。
 *
 * 零外部依赖；纯函数。
 */

function normRel(p) {
  return String(p ?? "").replace(/\\/gu, "/").replace(/^\.\//u, "").trim();
}

function pathKey(rel) {
  return process.platform === "win32" ? rel.toLowerCase() : rel;
}

/** 计算当前审查作业的文件级覆盖率账本（Windows 大小写不敏感对齐，保留原始展示路径）。 */
export function buildReviewCoverageLedger(task, job, events = []) {
  if (!task || !job || job.kind === "plan") {
    return { scopeFiles: [], inspectedFiles: [], uninspectedFiles: [], coveragePct: 100 };
  }

  const scopeMap = new Map();
  const addScope = (raw) => {
    const rel = normRel(raw);
    if (!rel) return;
    const key = pathKey(rel);
    if (!scopeMap.has(key)) scopeMap.set(key, rel);
  };
  if (job.kind === "stage" && job.stageId) {
    const audit = task.lastDiffAudits?.[job.stageId];
    for (const f of Array.isArray(audit?.changedFiles) ? audit.changedFiles : []) {
      addScope(typeof f === "string" ? f : f?.path);
    }
    if (scopeMap.size === 0) {
      const stage = (task.stages ?? []).find((s) => s && s.id === job.stageId);
      for (const wp of Array.isArray(stage?.writePaths) ? stage.writePaths : []) {
        addScope(wp);
      }
    }
  } else if (job.kind === "completion") {
    for (const audit of Object.values(task.lastDiffAudits ?? {})) {
      for (const f of Array.isArray(audit?.changedFiles) ? audit.changedFiles : []) {
        addScope(typeof f === "string" ? f : f?.path);
      }
    }
  }

  const inspectedKeys = new Set();
  const addInspected = (raw) => {
    const rel = normRel(raw);
    if (rel) inspectedKeys.add(pathKey(rel));
  };
  // 1) 1-Turn 内联已嵌入的文件直接计为已审
  if (job.inlineEligible === true && Array.isArray(job.inlineEmbeddedFiles)) {
    for (const f of job.inlineEmbeddedFiles) addInspected(f);
  }
  // 2) 若内联载荷含全量 unifiedDiff，则 scope 内文件已通过完整 diff 暴露给审查员
  if (job.inlineEligible === true && job.inlineHasUnifiedDiff === true) {
    for (const k of scopeMap.keys()) inspectedKeys.add(k);
  }
  // 3) 交互式工具调用 `mentor_evidence_read` 记录（兼容 DSH 字符串化 arguments，且排除 isError=true 的失败调用）
  const eventList = Array.isArray(events) ? events : [];
  const failedCallIds = new Set();
  for (const ev of eventList) {
    if (ev?.type !== "tool/result") continue;
    const msg = ev.data?.message;
    const cid = ev.data?.callId ?? ev.data?.toolCallId ?? ev.data?.id ?? msg?.toolCallId ?? msg?.source?.callId ?? null;
    const isErr = ev.data?.isError === true || msg?.isError === true;
    if (cid && isErr) failedCallIds.add(cid);
  }
  for (const ev of eventList) {
    if (ev?.type !== "tool/call") continue;
    if (ev.data?.name !== "mentor_evidence_read") continue;
    const cid = ev.data?.callId ?? ev.data?.toolCallId ?? ev.data?.id ?? null;
    if (cid && failedCallIds.has(cid)) continue;
    const rawArgs = ev.data?.arguments ?? ev.data?.args ?? {};
    let args = {};
    if (typeof rawArgs === "string") {
      try {
        const parsed = JSON.parse(rawArgs);
        if (parsed && typeof parsed === "object") args = parsed;
      } catch { continue; }
    } else if (rawArgs && typeof rawArgs === "object") {
      args = rawArgs;
    }
    if (args?.mode === "diff" || args?.mode === "blind-diff") {
      if (args.file) {
        addInspected(args.file);
      } else {
        for (const k of scopeMap.keys()) inspectedKeys.add(k);
      }
    } else if (args?.file) {
      addInspected(args.file);
    }
  }

  const scopeEntries = [...scopeMap.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  const scopeFiles = scopeEntries.map(([, display]) => display);
  const inspectedFiles = scopeEntries.filter(([k]) => inspectedKeys.has(k)).map(([, display]) => display);
  const uninspectedFiles = scopeEntries.filter(([k]) => !inspectedKeys.has(k)).map(([, display]) => display);
  const coveragePct = scopeFiles.length > 0 ? Math.round((inspectedFiles.length / scopeFiles.length) * 100) : 100;

  return {
    scopeFiles,
    inspectedFiles,
    uninspectedFiles,
    coveragePct,
  };
}

/**
 * 判断一次快模型分诊 `revise` 是否属于弱证据拒绝（可触发 Codex 风格 Denial Resampling 升档复核）。
 * 严格仅检查 `blocking` 问题，避免旁带一条带锚点的 `advisory` 掩护空洞 `blocking` 逃逸重采样。
 */
export function isWeakFastTriageRevise(task, job, args = {}) {
  if (!task || !job || args.verdict !== "revise") return false;
  if (job.fastTriage !== true || job.escalatedFromFastTriage === true) return false;
  if (job.kind !== "stage" || !job.stageId) return false;

  const pre = task.lastPrechecks?.[job.stageId] ?? task.nodeRuns?.find((r) => r?.stageId === job.stageId)?.lastPrecheck;
  if (!pre || pre.ok !== true || (pre.passed ?? 0) <= 0) return false;

  const findings = Array.isArray(args.findings) ? args.findings : [];
  const blockingFindings = findings.filter((f) => typeof f === "string" || (f && typeof f === "object" && (f.severity ?? "blocking") === "blocking"));
  if (blockingFindings.length === 0) return false;

  const hasConcreteEvidence = blockingFindings.some((f) => {
    if (!f || typeof f !== "object") return false;
    const hasQuote = Array.isArray(f.quotes) && f.quotes.some((q) => typeof q === "string" && q.trim().length > 0);
    const hasAnchor = typeof f.anchor === "string" && f.anchor.trim().length > 0;
    const hasConfirmedProbe = f.probeVerification?.reproduced === true;
    return hasQuote || hasAnchor || hasConfirmedProbe;
  });
  return !hasConcreteEvidence;
}
