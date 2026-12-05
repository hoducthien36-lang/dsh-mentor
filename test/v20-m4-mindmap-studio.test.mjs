/**
 * v2.0 M4 专项回归测试：Apple Mind-Map v2.0 三段式 Semantic Zoom LOD、键盘 DAG 导航、
 * Trace Waterfall 指标聚合、nextPrompt 建议芯片、离线 HTML 审计包导出、Shadow DOM getRootNode 样式隔离。
 */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import vm from "node:vm";
import { readFile } from "node:fs/promises";

function loadClientTestApi(extraGlobals = {}) {
  const React = {
    Fragment: Symbol.for("react.fragment"),
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) };
    },
    useState(init) {
      return [typeof init === "function" ? init() : init, () => {}];
    },
    useEffect() {},
    useLayoutEffect() {},
    useRef(v) { return { current: v }; },
    useCallback(fn) { return fn; },
  };
  let loaded = null;
  const ctx = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    ...extraGlobals,
    window: {
      __ModuleLoader__: {
        load({ factory }) {
          loaded = factory((id) => {
            if (id === "react") return React;
            throw new Error("missing " + id);
          });
        },
      },
    },
  });
  return readFile(path.resolve("lib/client.js"), "utf8").then((src) => {
    vm.runInContext(src, ctx);
    return loaded.__test;
  });
}

test("M4-01: 三段式 Semantic Zoom LOD (<75% macro / 75-115% meso / >115% micro) 与键盘 DAG 导航", async () => {
  const api = await loadClientTestApi();
  assert.equal(api.mindMapSemanticLod(0.6), "macro");
  assert.equal(api.mindMapSemanticLod(0.74), "macro");
  assert.equal(api.mindMapSemanticLod(0.75), "meso");
  assert.equal(api.mindMapSemanticLod(1.0), "meso");
  assert.equal(api.mindMapSemanticLod(1.15), "meso");
  assert.equal(api.mindMapSemanticLod(1.35), "micro");

  const task = {
    id: "t-m4",
    objective: "Spatial DAG Navigation",
    phase: "active",
    stages: [
      { id: "s1", title: "Root", criterionIds: ["c1"], dependsOn: [] },
      { id: "s2", title: "Branch A", criterionIds: ["c2"], dependsOn: ["s1"] },
      { id: "s3", title: "Branch B", criterionIds: ["c3"], dependsOn: ["s1"] },
      { id: "s4", title: "Merge", criterionIds: ["c4"], dependsOn: ["s2", "s3"] },
    ],
    nodeRuns: [],
  };
  const lay = api.layoutMindMap(task);
  assert.equal(api.mindMapKeyboardNav(lay, null, "Home"), "s1");
  assert.equal(api.mindMapKeyboardNav(lay, "s1", "ArrowRight"), "s2");
  assert.equal(api.mindMapKeyboardNav(lay, "s2", "ArrowDown"), "s3");
  assert.equal(api.mindMapKeyboardNav(lay, "s3", "ArrowLeft"), "s1");
  assert.equal(api.mindMapKeyboardNav(lay, "s2", "Escape"), null);
});

test("M4-02: Trace Waterfall 指标聚合 + nextPrompt 芯片 + 离线 HTML 审计包防 XSS 导出", async () => {
  const api = await loadClientTestApi();
  const task = {
    id: "t-wf",
    objective: "Audit <script>alert(1)</script>",
    phase: "active",
    stages: [
      { id: "s1", title: "Auth", criterionIds: ["c1"], dependsOn: [] },
      { id: "s2", title: "UI", criterionIds: ["c2"], dependsOn: ["s1"] },
    ],
    nodeRuns: [
      { stageId: "s1", status: "accepted", attempt: 1 },
      { stageId: "s2", status: "rework", attempt: 2 },
    ],
    lastDiffAudits: {
      s1: { totalAddedLines: 80, totalRemovedLines: 10, blastRadius: { totalImpactedFiles: 4 }, slopScan: { ok: true, duplicateBlocks: [] } },
      s2: { totalAddedLines: 50, totalRemovedLines: 5, blastRadius: { totalImpactedFiles: 2 }, slopScan: { ok: false, duplicateBlocks: [{}] } },
    },
    securityBlocks: [{ kind: "tfa-block" }],
    timeTravelBranches: [{ branchId: "cf_1" }],
  };

  const wf = api.computeTraceWaterfall(task);
  assert.equal(wf.totalAdded, 130);
  assert.equal(wf.totalRemoved, 15);
  assert.equal(wf.totalImpacted, 6);
  assert.equal(wf.totalSlop, 1);
  assert.equal(wf.securityBlocks, 1);
  assert.equal(wf.branches, 1);

  const chip = api.suggestNextPromptChip(task);
  assert.ok(chip.command.includes("/mentor blame s2"));

  const html = api.buildOfflineHtmlAuditExport(task);
  assert.ok(html.includes("<!doctype html>"));
  assert.ok(!html.includes("<script>alert(1)</script>"), "导出离线 HTML 必须转义 XSS");
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
});

test("M4-03 (B8): ensureStyle 支持 DSH v0.2.3 Shadow DOM getRootNode() 样式隔离注入", async () => {
  const appended = [];
  const fakeShadowRoot = {
    nodeType: 11,
    querySelector: () => null,
    appendChild: (el) => appended.push(el),
  };
  const fakeDoc = {
    querySelector: () => null,
    createElement: (tag) => ({
      tag,
      attrs: {},
      textContent: "",
      setAttribute(k, v) { this.attrs[k] = v; },
    }),
    head: { appendChild: () => { throw new Error("should inject into shadowRoot, not document.head"); } },
  };
  const api = await loadClientTestApi({ document: fakeDoc });
  api.ensureStyle({ getRootNode: () => fakeShadowRoot });
  assert.equal(appended.length, 1);
  assert.ok(appended[0].textContent.includes(".mt-mm-lod-pill"));
});

test("M4-04: 毛玻璃模糊不被 prefers-reduced-transparency CSS 写死，且内联 backdropFilter 随滑块实时生效", async () => {
  const src = await readFile(path.resolve("lib/client.js"), "utf8");
  assert.ok(
    !/@media\(prefers-reduced-transparency:reduce\)\{[^}]*backdrop-filter\s*:\s*none/u.test(src),
    "不得用无条件 CSS @media(prefers-reduced-transparency:reduce) 锁死 backdrop-filter:none",
  );
  assert.ok(
    src.includes("onChange:e=>change({blur:Number(e.target.value),followSystemTransparency:false})"),
    "拖动毛玻璃模糊滑块时应解除 followSystemTransparency 覆盖",
  );
  assert.ok(
    src.includes("backdropFilter:backdrop,WebkitBackdropFilter:backdrop"),
    "ComposerSurface 应直接写入内联 backdropFilter/WebkitBackdropFilter 以即时响应模糊滑块",
  );
});
