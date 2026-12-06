/**
 * v2.0 M3 · 0 依赖 SARIF 2.1.0 双向互通（导出直连 GitHub Code Scanning / VS Code + 导入 CodeQL / Semgrep / ast-grep）
 *
 * 零外部依赖；严格符合 OASIS SARIF 2.1.0 JSON Schema。
 */

import { createHash } from "node:crypto";
import { globMatchesPath } from "../common.js";
import { createFinding, FINDING_STATUS, SEVERITY } from "./review.js";

export const SARIF_SCHEMA = "https://json.schemastore.org/sarif-2.1.0.json";
export const SARIF_VERSION = "2.1.0";

function toSarifLevel(severity) {
  const s = String(severity ?? "").toLowerCase();
  if (s === "blocking" || s === "block" || s === "error" || s === "critical" || s === "high") return "error";
  if (s === "warning" || s === "advisory" || s === "medium") return "warning";
  return "note";
}

function positiveIntOrNull(n) {
  return Number.isInteger(n) && n >= 1 ? n : null;
}

function parseAnchorLine(anchor) {
  if (typeof anchor !== "string") return null;
  const m = anchor.match(/^(\d+):/u);
  if (!m) return null;
  return positiveIntOrNull(Number.parseInt(m[1], 10));
}

/**
 * 将 dsh-mentor 任务中的 findings、tamperScan、slopScan、securityBlocks 与失败 prechecks 导出为标准 SARIF 2.1.0。
 */
export function exportTaskToSarif(task, { pluginVersion = "2.0.0" } = {}) {
  const results = [];
  const rulesMap = new Map();

  const registerRule = (id, name, shortDesc) => {
    if (!rulesMap.has(id)) {
      rulesMap.set(id, {
        id,
        name: name || id,
        shortDescription: { text: shortDesc || id },
      });
    }
  };

  // 1. 审查 Findings
  for (const f of Array.isArray(task?.findings) ? task.findings : []) {
    if (!f || f.status === "closed") continue;
    const ruleId = f.severity === "blocking" ? "MENTOR_BLOCKING_FINDING" : "MENTOR_ADVISORY_FINDING";
    registerRule(ruleId, ruleId, "Independent Mentor Review Finding");
    const line = positiveIntOrNull(f.line) ?? parseAnchorLine(f.anchor);
    const locations = [];
    if (f.file || line) {
      locations.push({
        physicalLocation: {
          artifactLocation: { uri: String(f.file || f.stageId || "workspace").replace(/\\/gu, "/") },
          ...(line ? { region: { startLine: line } } : {}),
        },
      });
    }
    results.push({
      ruleId,
      level: toSarifLevel(f.severity),
      message: { text: `[${f.stageId || "task"}] ${f.text}` },
      locations,
      properties: {
        findingId: f.id,
        stageId: f.stageId ?? null,
        anchor: f.anchor ?? null,
        unverified: Boolean(f.unverified),
      },
    });
  }

  // 2. Tamper / Unicode Trojan / AI Slop 扫描结果
  for (const [stageId, audit] of Object.entries(task?.lastDiffAudits ?? {})) {
    const items = [
      ...(Array.isArray(audit?.tamperScan?.blocks) ? audit.tamperScan.blocks : []),
      ...(Array.isArray(audit?.tamperScan?.warnings) ? audit.tamperScan.warnings : []),
    ];
    for (const item of items) {
      const ruleId = item.rule || "MENTOR_TAMPER";
      registerRule(ruleId, ruleId, item.summary || ruleId);
      results.push({
        ruleId,
        level: toSarifLevel(item.severity),
        message: { text: `[${stageId}] ${item.summary || ruleId}` },
        locations: item.file ? [{
          physicalLocation: {
            artifactLocation: { uri: String(item.file).replace(/\\/gu, "/") },
            ...(positiveIntOrNull(item.line ?? item.startLine) ? { region: { startLine: positiveIntOrNull(item.line ?? item.startLine) } } : {}),
          },
        }] : [],
        properties: { stageId },
      });
    }
  }

  // 3. 运行时安全拦截（TFA / 策略级联）
  for (const sb of Array.isArray(task?.securityBlocks) ? task.securityBlocks : []) {
    const ruleId = sb.code || sb.ruleId || "MENTOR_SECURITY_BLOCK";
    registerRule(ruleId, ruleId, "Zero-Trust Runtime Security Block");
    results.push({
      ruleId,
      level: "error",
      message: { text: sb.reason || ruleId },
      locations: sb.target ? [{
        physicalLocation: { artifactLocation: { uri: String(sb.target).replace(/\\/gu, "/") } },
      }] : [],
      properties: { kind: sb.kind, tool: sb.tool ?? null },
    });
  }

  return {
    $schema: SARIF_SCHEMA,
    version: SARIF_VERSION,
    runs: [
      {
        tool: {
          driver: {
            name: "dsh-mentor",
            version: pluginVersion,
            informationUri: "https://github.com/hoducthien36-lang/dsh-mentor",
            rules: [...rulesMap.values()],
          },
        },
        results,
      },
    ],
  };
}

/**
 * 导入外部静态分析工具（CodeQL / Semgrep / Opengrep / ast-grep）产出的 SARIF 2.1.0 报告，
 * 转化为 dsh-mentor 可直接作为门禁或审查依据的结构化 findings。
 */
export function importSarifFindings(sarifInput, { stageId = null, maxFindings = 100 } = {}) {
  let doc;
  if (typeof sarifInput === "string") {
    try {
      doc = JSON.parse(sarifInput);
    } catch (err) {
      return { ok: false, reason: "invalid-sarif", error: String(err?.message ?? err), findings: [] };
    }
  } else {
    doc = sarifInput;
  }
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.runs)) {
    return { ok: false, reason: "invalid-sarif", findings: [] };
  }
  const imported = [];
  for (const run of doc.runs) {
    const toolName = run?.tool?.driver?.name || "external-sarif";
    const ruleLevelById = new Map();
    for (const rule of Array.isArray(run?.tool?.driver?.rules) ? run.tool.driver.rules : []) {
      if (rule?.id && rule?.defaultConfiguration?.level) {
        ruleLevelById.set(rule.id, String(rule.defaultConfiguration.level).toLowerCase());
      }
    }
    for (const r of Array.isArray(run?.results) ? run.results : []) {
      if (imported.length >= maxFindings) break;
      // 遵循 SARIF 2.1.0：跳过已被抑制（suppressions）或非 fail（pass/notApplicable/informational）的结果
      if (Array.isArray(r?.suppressions) && r.suppressions.length > 0) continue;
      if (r?.kind && String(r.kind).toLowerCase() !== "fail") continue;
      const loc = r?.locations?.[0]?.physicalLocation;
      let file = loc?.artifactLocation?.uri ? String(loc.artifactLocation.uri).trim() : null;
      if (file) {
        file = file.replace(/^file:\/\/\/?/iu, "");
        try { file = decodeURIComponent(file); } catch {}
        file = file.replace(/\\/gu, "/");
      }
      const line = positiveIntOrNull(loc?.region?.startLine);
      const level = String(r?.level ?? ruleLevelById.get(r?.ruleId) ?? "warning").toLowerCase();
      imported.push({
        sourceTool: toolName,
        ruleId: r?.ruleId || "SARIF_RULE",
        stageId,
        severity: level === "error" ? "blocking" : "advisory",
        file,
        line,
        text: `[${toolName}/${r?.ruleId || "rule"}] ${r?.message?.text || "SARIF finding"}`,
      });
    }
  }
  const blockingCount = imported.filter((f) => f.severity === "blocking").length;
  return {
    ok: true,
    total: imported.length,
    blockingCount,
    advisoryCount: imported.length - blockingCount,
    findings: imported,
  };
}

function normRelPath(p) {
  return String(p ?? "").trim().replace(/\\/gu, "/").replace(/^(?:\.\/)+/u, "").toLowerCase();
}

function sarifFindingFingerprint(item) {
  return createHash("sha256")
    .update(JSON.stringify({
      sourceTool: item.sourceTool ?? "external-sarif",
      ruleId: item.ruleId ?? "SARIF_RULE",
      file: item.file ? normRelPath(item.file) : null,
      line: Number.isInteger(item.line) ? item.line : null,
      text: String(item.text ?? "").trim(),
    }), "utf8")
    .digest("hex")
    .slice(0, 16);
}

function matchStageForSarifFile(task, file, defaultStageId = null) {
  const stages = Array.isArray(task?.stages) ? task.stages : [];
  if (defaultStageId && (defaultStageId === "__completion__" || defaultStageId === "__plan__" || stages.some((s) => s?.id === defaultStageId))) {
    return defaultStageId;
  }
  const rel = normRelPath(file);
  if (rel) {
    for (const s of stages) {
      for (const wp of Array.isArray(s?.writePaths) ? s.writePaths : []) {
        const normWp = normRelPath(wp).replace(/\/+$/u, "");
        if (!normWp || normWp === ".") continue;
        if (rel === normWp || rel.startsWith(`${normWp}/`) || (/[*?]/u.test(normWp) && globMatchesPath(normWp, rel))) {
          return s.id;
        }
      }
    }
  }
  const activeRun = (task?.nodeRuns ?? []).find((r) => ["running", "reported", "rework"].includes(r?.status));
  if (activeRun?.stageId) return activeRun.stageId;
  if (stages[0]?.id) return stages[0].id;
  return "__completion__";
}

/**
 * 将解析后的外部 SARIF 诊断结果幂等写入任务 `findings[]`（自动按文件归属路由阶段、按指纹去重防重复写入）。
 */
export function mergeImportedSarifIntoTask(task, importedFindings = [], {
  defaultStageId = null,
  maxAdd = 50,
  at = Date.now(),
} = {}) {
  if (!task || typeof task !== "object") {
    return { ok: false, reason: "no-active-task", added: 0, skippedDuplicates: 0, findings: [] };
  }
  const existing = Array.isArray(task.findings) ? task.findings : [];
  const existingFingerprints = new Set();
  const existingTextKeys = new Set();
  for (const f of existing) {
    if (!f || f.status === FINDING_STATUS.CLOSED) continue;
    if (f.sarifKey) existingFingerprints.add(f.sarifKey);
    existingTextKeys.add(`${f.stageId ?? ""}|${f.severity ?? ""}|${String(f.text ?? "").trim()}`);
  }

  const created = [];
  let skippedDuplicates = 0;
  const stageBreakdown = {};

  for (const item of Array.isArray(importedFindings) ? importedFindings : []) {
    if (created.length >= maxAdd) break;
    if (!item || typeof item.text !== "string" || !item.text.trim()) continue;
    const cleanText = item.text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/gu, " ").trim().slice(0, 1000);
    if (!cleanText) continue;
    const fp = sarifFindingFingerprint({ ...item, text: cleanText });
    const stageId = matchStageForSarifFile(task, item.file, defaultStageId || item.stageId || null);
    const severity = item.severity === SEVERITY.BLOCKING ? SEVERITY.BLOCKING : SEVERITY.ADVISORY;
    const textKey = `${stageId}|${severity}|${cleanText}`;
    if (existingFingerprints.has(fp) || existingTextKeys.has(textKey)) {
      skippedDuplicates += 1;
      continue;
    }
    const validLine = positiveIntOrNull(item.line);
    const base = createFinding({
      reviewId: null,
      stageId,
      severity,
      text: cleanText,
      anchor: validLine ? `${validLine}:sarif` : undefined,
      at,
    });
    const enriched = {
      ...base,
      source: "sarif-import",
      sourceTool: item.sourceTool || "external-sarif",
      ruleId: item.ruleId || "SARIF_RULE",
      ...(item.file ? { file: item.file } : {}),
      ...(validLine ? { line: validLine } : {}),
      sarifKey: fp,
    };
    created.push(enriched);
    existingFingerprints.add(fp);
    existingTextKeys.add(textKey);
    stageBreakdown[stageId] = (stageBreakdown[stageId] ?? 0) + 1;
  }

  const blockingAdded = created.filter((f) => f.severity === SEVERITY.BLOCKING).length;
  return {
    ok: true,
    added: created.length,
    blockingAdded,
    advisoryAdded: created.length - blockingAdded,
    skippedDuplicates,
    stageBreakdown,
    createdFindings: created,
    findings: [...existing, ...created],
  };
}
