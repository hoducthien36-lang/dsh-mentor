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
  let denominatorTruncated = false;
  let truncatedOmittedCount = 0;
  const addScope = (raw) => {
    const rel = normRel(raw);
    if (!rel) return;
    const key = pathKey(rel);
    if (!scopeMap.has(key)) scopeMap.set(key, rel);
  };
  const collectAuditScope = (audit) => {
    const listed = Array.isArray(audit?.changedFiles) ? audit.changedFiles : [];
    for (const f of listed) {
      addScope(typeof f === "string" ? f : f?.path);
    }
    const reportedTotal = Number.isFinite(audit?.totalChangedFiles) ? Math.max(0, Math.trunc(audit.totalChangedFiles)) : listed.length;
    if (audit?.truncatedFiles === true || reportedTotal > listed.length) {
      denominatorTruncated = true;
      truncatedOmittedCount += Math.max(0, reportedTotal - listed.length);
    }
  };
  if (job.kind === "stage" && job.stageId) {
    const audit = task.lastDiffAudits?.[job.stageId];
    collectAuditScope(audit);
    if (scopeMap.size === 0) {
      const stage = (task.stages ?? []).find((s) => s && s.id === job.stageId);
      for (const wp of Array.isArray(stage?.writePaths) ? stage.writePaths : []) {
        addScope(wp);
      }
    }
  } else if (job.kind === "completion") {
    for (const audit of Object.values(task.lastDiffAudits ?? {})) {
      collectAuditScope(audit);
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
  // 3) 交互式工具调用 `mentor_evidence_read` 记录：必须存在对应的成功 `tool/result` 回执才计入覆盖，
  //    并优先以回执实际返回的文件/Diff 头为准，避免未完成请求或截断 Diff 虚报 100% 覆盖率。
  const eventList = Array.isArray(events) ? events : [];
  const extractResultText = (ev) => {
    const candidates = [
      ev?.data?.result,
      ev?.data?.output,
      ev?.data?.content,
      ev?.data?.message?.content,
    ];
    for (const raw of candidates) {
      if (typeof raw === "string") return raw;
      if (Array.isArray(raw)) {
        const joined = raw
          .filter((part) => part && typeof part === "object" && typeof part.text === "string")
          .map((part) => part.text)
          .join("\n");
        if (joined) return joined;
      }
    }
    return null;
  };
  const extractDiffHeaderFiles = (diffText) => {
    const out = [];
    if (typeof diffText !== "string" || !diffText) return out;
    for (const line of diffText.split(/\r?\n/u)) {
      const mGit = line.match(/^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/u);
      if (mGit) {
        out.push(mGit[2]);
        continue;
      }
      if (line.startsWith("+++ ")) {
        const mPlus = line.match(/^\+\+\+\s+(?:b\/)?(.+)$/u);
        if (mPlus && mPlus[1] !== "/dev/null") out.push(mPlus[1].trim());
      }
    }
    return out;
  };
  const parseToolResult = (ev) => {
    const msg = ev.data?.message;
    const isErr = ev.data?.isError === true || msg?.isError === true;
    const text = extractResultText(ev);
    const hasBody = typeof text === "string" && text.trim().length > 0;
    let payloadOk = true;
    let truncated = false;
    let hasConfirmedContent = false;
    const returnedFiles = [];
    if (hasBody) {
      let parsed = null;
      try {
        const obj = JSON.parse(text);
        if (obj && typeof obj === "object") parsed = obj;
      } catch {}
      if (parsed) {
        if (parsed.ok === false) payloadOk = false;
        if (parsed.truncated === true) truncated = true;
        const hasDiffField = Object.prototype.hasOwnProperty.call(parsed, "diff");
        const hasExcerptField = Object.prototype.hasOwnProperty.call(parsed, "excerpt");
        const nonEmptyDiff = typeof parsed.diff === "string" && parsed.diff.trim().length > 0;
        const nonEmptyExcerpt = Array.isArray(parsed.excerpt)
          ? parsed.excerpt.length > 0
          : (typeof parsed.excerpt === "string" && parsed.excerpt.trim().length > 0);

        if (hasDiffField) {
          // diff/blind-diff 载荷严禁在 diff 为空时回退到 changedFiles 虚报 100% 覆盖
          if (nonEmptyDiff) {
            returnedFiles.push(...extractDiffHeaderFiles(parsed.diff));
            hasConfirmedContent = true;
          }
        } else if (hasExcerptField) {
          if (nonEmptyExcerpt) {
            if (typeof parsed.file === "string" && parsed.file.trim()) returnedFiles.push(parsed.file);
            hasConfirmedContent = true;
          }
        } else {
          if (typeof parsed.file === "string" && parsed.file.trim()) {
            returnedFiles.push(parsed.file);
            hasConfirmedContent = true;
          }
          if (!truncated && Array.isArray(parsed.changedFiles)) {
            for (const f of parsed.changedFiles) {
              const p = typeof f === "string" ? f : f?.path;
              if (typeof p === "string" && p.trim()) {
                returnedFiles.push(p);
                hasConfirmedContent = true;
              }
            }
          }
        }
      } else {
        returnedFiles.push(...extractDiffHeaderFiles(text));
        hasConfirmedContent = true;
      }
    }
    return { isError: isErr, payloadOk, truncated, returnedFiles, hasBody, hasConfirmedContent };
  };

  const resultByCallId = new Map();
  for (const ev of eventList) {
    if (ev?.type !== "tool/result") continue;
    const msg = ev.data?.message;
    const cid = ev.data?.callId ?? ev.data?.toolCallId ?? ev.data?.id ?? msg?.toolCallId ?? msg?.source?.callId ?? null;
    if (!cid) continue;
    resultByCallId.set(cid, parseToolResult(ev));
  }
  let unknownCoverageCalls = 0;
  for (const ev of eventList) {
    if (ev?.type !== "tool/call") continue;
    if (ev.data?.name !== "mentor_evidence_read") continue;
    const cid = ev.data?.callId ?? ev.data?.toolCallId ?? ev.data?.id ?? null;
    if (!cid) continue;
    const res = resultByCallId.get(cid);
    if (!res || res.isError || res.payloadOk === false) continue;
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
      if (res.returnedFiles.length > 0) {
        for (const f of res.returnedFiles) addInspected(f);
      } else if (args.file && res.hasConfirmedContent) {
        addInspected(args.file);
      } else {
        // diff 回执为空、diff="" 或缺少可确认文件名单时，记为覆盖范围未知，绝不虚报覆盖率
        unknownCoverageCalls += 1;
      }
    } else if (res.returnedFiles.length > 0) {
      for (const f of res.returnedFiles) addInspected(f);
    } else if (args?.file && res.hasConfirmedContent) {
      addInspected(args.file);
    } else {
      unknownCoverageCalls += 1;
    }
  }

  const scopeEntries = [...scopeMap.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  const scopeFiles = scopeEntries.map(([, display]) => display);
  const inspectedFiles = scopeEntries.filter(([k]) => inspectedKeys.has(k)).map(([, display]) => display);
  const uninspectedFiles = scopeEntries.filter(([k]) => !inspectedKeys.has(k)).map(([, display]) => display);
  const totalScopeFiles = scopeFiles.length + (denominatorTruncated ? truncatedOmittedCount : 0);
  const effectiveDenominator = denominatorTruncated
    ? Math.max(totalScopeFiles, scopeFiles.length + (truncatedOmittedCount > 0 ? 0 : 1))
    : scopeFiles.length;
  const rawPct = effectiveDenominator > 0 ? Math.round((inspectedFiles.length / effectiveDenominator) * 100) : 100;
  // 分母被截断时绝不虚报 100% 覆盖率，同时明确标示 denominatorTruncated + coverageUnknown
  const coveragePct = denominatorTruncated ? Math.min(rawPct, 99) : rawPct;

  return {
    scopeFiles,
    inspectedFiles,
    uninspectedFiles,
    coveragePct,
    ...(denominatorTruncated ? { denominatorTruncated: true, totalScopeFiles, coverageUnknown: true } : {}),
    ...(unknownCoverageCalls > 0 ? { coverageUnknown: true, unknownCoverageCalls } : {}),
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
