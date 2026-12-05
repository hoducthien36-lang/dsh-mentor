/**
 * v2.0 M3 · 外部规范/流程图编译导入（Mermaid KLIP-10 DAG / OpenSpec Delta-Spec / AGENTS.md）
 *          + ACE 结构化演化记忆 Playbook（尊重 dsh-track 确定性优先铁律）
 *
 * 零外部依赖。
 */

import path from "node:path";
import { existsSync, lstatSync } from "node:fs";
import { readFile } from "node:fs/promises";

const MAX_AGENTS_MD_BYTES = 25 * 1024; // AGENTS.md 2026 Progressive Disclosure 上限

/* ------------------------------------------------------------------ *
 * 1. Mermaid Flowchart -> mentor_plan_submit { stages, criteria } (吸收 kimi-cli KLIP-10)
 * ------------------------------------------------------------------ */

const MERMAID_EDGE_RE = /^\s*([A-Za-z0-9_-]+)(?:\[\s*["']?([^\]"']+)["']?\s*\])?\s*(?:-->|==>|\.-+>|-\.->)(?:\|[^|]*\|)?\s*([A-Za-z0-9_-]+)(?:\[\s*["']?([^\]"']+)["']?\s*\])?\s*$/u;
const MERMAID_NODE_RE = /^\s*([A-Za-z0-9_-]+)\[\s*["']?([^\]"']+)["']?\s*\]\s*$/u;

/**
 * 将 Mermaid 流程图（`flowchart TD/LR`）直接编译为合法的 `{ stages, criteria }` 计划结构。
 */
export function importMermaidDagToStages(mermaidText) {
  const nodes = new Map(); // id -> { id, title, dependsOn: Set }
  const ensureNode = (id, title = null) => {
    let n = nodes.get(id);
    if (!n) {
      n = { id, title: title || id, dependsOn: new Set() };
      nodes.set(id, n);
    } else if (title && n.title === n.id) {
      n.title = title;
    }
    return n;
  };

  for (const rawLine of String(mermaidText ?? "").split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("%%") || /^(?:flowchart|graph|subgraph|end)\b/iu.test(line)) continue;
    const edge = line.match(MERMAID_EDGE_RE);
    if (edge) {
      const [, fromId, fromLabel, toId, toLabel] = edge;
      ensureNode(fromId, fromLabel?.trim());
      const toNode = ensureNode(toId, toLabel?.trim());
      if (fromId !== toId) toNode.dependsOn.add(fromId);
      continue;
    }
    const single = line.match(MERMAID_NODE_RE);
    if (single) {
      ensureNode(single[1], single[2].trim());
    }
  }

  const stages = [];
  const criteria = [];
  for (const n of nodes.values()) {
    const cid = `c_${n.id}`;
    criteria.push({ id: cid, text: `完成阶段「${n.title}」并通过验证` });
    stages.push({
      id: n.id,
      title: n.title,
      description: n.title,
      criterionIds: [cid],
      dependsOn: [...n.dependsOn],
      writePaths: [],
    });
  }
  return { ok: stages.length > 0, stages, criteria };
}

/* ------------------------------------------------------------------ *
 * 2. OpenSpec Delta-Spec Markdown -> { criteria, stages }
 * ------------------------------------------------------------------ */

/**
 * 解析 OpenSpec Delta-Spec 文档（`## ADDED / MODIFIED Requirements` 与 `## Tasks` / checkbox 列表）。
 */
export function importOpenSpecDelta(markdownText) {
  const lines = String(markdownText ?? "").split(/\r?\n/u);
  let section = "";
  const criteria = [];
  const stages = [];

  for (const raw of lines) {
    const line = raw.trim();
    const h2 = line.match(/^##\s+(.+)$/u);
    if (h2) {
      section = h2[1].trim().toLowerCase();
      continue;
    }
    const bullet = line.match(/^[-*]\s+(?:\[[ xX]\]\s+)?(.+)$/u);
    if (!bullet) continue;
    const text = bullet[1].trim();
    if (!text) continue;

    if (section.includes("requirement") || section.includes("acceptance") || section.includes("added") || section.includes("modified")) {
      const id = `c_os_${criteria.length + 1}`;
      criteria.push({ id, text });
    } else if (section.includes("task") || section.includes("stage") || section.includes("step")) {
      const id = `s_os_${stages.length + 1}`;
      stages.push({
        id,
        title: text.slice(0, 64),
        description: text,
        criterionIds: [],
        dependsOn: stages.length > 0 ? [stages[stages.length - 1].id] : [],
        writePaths: [],
      });
    }
  }

  if (criteria.length === 0 && stages.length > 0) {
    stages.forEach((s, i) => {
      const cid = `c_os_${i + 1}`;
      criteria.push({ id: cid, text: s.description });
      s.criterionIds = [cid];
    });
  } else if (stages.length === 0 && criteria.length > 0) {
    stages.push({
      id: "s_os_1",
      title: "实现 OpenSpec 变更",
      description: criteria.map((c) => c.text).join("；"),
      criterionIds: criteria.map((c) => c.id),
      dependsOn: [],
      writePaths: [],
    });
  } else if (stages.length > 0 && criteria.length > 0) {
    // 把未分配的 criteria 均匀绑定到各 stage
    criteria.forEach((c, idx) => {
      stages[idx % stages.length].criterionIds.push(c.id);
    });
  }

  return { ok: stages.length > 0 && criteria.length > 0, criteria, stages };
}

/* ------------------------------------------------------------------ *
 * 3. AGENTS.md / CLAUDE.md 自动发现与规则提取（只读、25KB 上限）
 * ------------------------------------------------------------------ */

export async function discoverAgentsMdRules(workspaceRoot) {
  if (!workspaceRoot || typeof workspaceRoot !== "string") {
    return { found: false, file: null, commands: [], rules: [] };
  }
  const root = path.resolve(workspaceRoot);
  for (const name of ["AGENTS.md", "CLAUDE.md"]) {
    const abs = path.join(root, name);
    if (!existsSync(abs)) continue;
    try {
      const st = lstatSync(abs);
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_AGENTS_MD_BYTES) continue;
      const raw = await readFile(abs, "utf8");
      const commands = [];
      const rules = [];
      for (const m of raw.matchAll(/`((?:npm|pnpm|yarn|node|pytest|go|cargo|make)\s+[^`]{2,80})`/gu)) {
        const cmd = m[1].trim();
        if (!commands.includes(cmd)) commands.push(cmd);
      }
      for (const line of raw.split(/\r?\n/u)) {
        const t = line.trim();
        if (/^[-*]\s+/.test(t) && /(?:never|must|always|forbid|禁止|必须|严禁|绝不)/iu.test(t)) {
          rules.push(t.replace(/^[-*]\s+/u, "").slice(0, 180));
        }
      }
      return {
        found: true,
        file: name,
        bytes: st.size,
        commands: commands.slice(0, 12),
        rules: rules.slice(0, 20),
      };
    } catch {}
  }
  return { found: false, file: null, commands: [], rules: [] };
}

/* ------------------------------------------------------------------ *
 * 4. ACE 结构化演化记忆 Playbook（Generator -> Reflector -> Curator）
 *    严格遵守 dsh-track 铁律：LLM 候选条目绝不覆盖确定性事实！
 * ------------------------------------------------------------------ */

export function updateAcePlaybook(existing = [], entry = {}) {
  const list = Array.isArray(existing) ? existing.map((x) => ({ ...x })) : [];
  const key = String(entry.key ?? "").trim();
  const text = String(entry.text ?? "").trim();
  if (!key || !text) return list;

  const provenance = entry.provenance === "deterministic" ? "deterministic" : "candidate";
  const idx = list.findIndex((x) => x.key === key);
  if (idx >= 0) {
    // 铁律：candidate 不可覆盖已确认的 deterministic 条目
    if (list[idx].provenance === "deterministic" && provenance !== "deterministic") {
      return list;
    }
    list[idx] = {
      ...list[idx],
      text,
      provenance,
      hits: (list[idx].hits ?? 1) + 1,
      updatedAt: Date.now(),
    };
    return list;
  }
  list.push({
    key,
    category: entry.category || "rule",
    text,
    provenance,
    hits: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  return list.slice(-64);
}
