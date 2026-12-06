  const MM_ROOT_W = 126;
  const MM_ROOT_H = 58;
  const MM_STAGE_W = 156;
  const MM_STAGE_H = 62;
  const MM_LEAF_W = 142;
  const MM_LEAF_H = 22;
  const MM_COL_GAP = 26;
  const MM_ROW_GAP = 12;
  const MM_LEAF_GAP = 6;
  const MM_PAD = 10;

  /**
   * 为节点收集轻量末梢分支标签（不重复阶段标题，保持概览零重复）。
   */
  function buildStageLeaves(stage, run, task, claimById) {
    const leaves = [];
    const pre = run?.lastPrecheck || task?.lastPrechecks?.[stage.id];
    if (pre && pre.ok === false) {
      leaves.push({
        id: stage.id + ':pre',
        tone: 'err',
        text: '! 前置失败 ' + pre.failed + '/' + pre.total,
        title: '前置硬检查未通过（' + pre.failed + '/' + pre.total + ' 失败）',
      });
    } else if (pre && pre.ok === true && pre.total > 0) {
      leaves.push({
        id: stage.id + ':pre',
        tone: 'ok',
        text: '✓ 检查 ' + pre.passed + '/' + pre.total,
        title: '前置硬检查通过（' + pre.passed + '/' + pre.total + '）',
      });
    }
    const audit = task?.lastDiffAudits?.[stage.id];
    if (audit) {
      const undeclared = audit.undeclaredFiles?.length ?? audit.undeclaredCount ?? 0;
      leaves.push({
        id: stage.id + ':diff',
        tone: undeclared > 0 ? 'warn' : 'ok',
        text: 'Δ +' + (audit.totalAddedLines || 0) + '/-' + (audit.totalRemovedLines || 0) + (undeclared > 0 ? ' · 未声明' + undeclared : ''),
        title: '变更 ' + (audit.totalChangedFiles || 0) + ' 个文件',
      });
    }
    const cids = Array.isArray(stage.criterionIds) ? stage.criterionIds : [];
    for (const cid of cids.slice(0, 2)) {
      const cl = claimById.get(cid);
      const done = Boolean(cl?.proofs?.length);
      const rawText = cl?.title || cid;
      leaves.push({
        id: stage.id + ':crit:' + cid,
        tone: done ? 'ok' : 'wait',
        text: (done ? '✓ ' : '○ ') + (rawText.length > 14 ? rawText.slice(0, 14) + '…' : rawText),
        title: rawText,
      });
    }
    if (cids.length > 2) {
      leaves.push({
        id: stage.id + ':more',
        tone: 'wait',
        text: '+ 其余 ' + (cids.length - 2) + ' 项标准',
        title: '点击节点查看全部验收标准',
      });
    }
    return leaves.slice(0, 4);
  }

  /**
   * 计算思维导图坐标、连线与依赖集合（纯函数，环安全）。
   */
  function layoutMindMap(task, { showLeaves = false } = {}) {
    const stages = Array.isArray(task?.stages) ? task.stages : [];
    const runs = Array.isArray(task?.nodeRuns) ? task.nodeRuns : [];
    const runById = new Map(runs.filter(Boolean).map((r) => [r.stageId, r]));
    const claimById = new Map();
    for (const c of (task?.progress?.claims || [])) {
      if (c && c.id) claimById.set(c.id, c);
    }
    for (const c of (task?.criteria || [])) {
      if (c && c.id && !claimById.has(c.id)) claimById.set(c.id, { id: c.id, title: c.text || c.id, proofs: [] });
    }
    if (stages.length === 0) {
      return { root: null, nodes: [], leaves: [], edges: [], width: 0, height: 0, parentsOf: new Map(), childrenOf: new Map() };
    }

    const base = dagLayout(stages);
    const parentsOf = new Map();
    const childrenOf = new Map();
    stages.forEach((st, i) => {
      const deps = dagDependencies(stages, i);
      parentsOf.set(st.id, deps);
      for (const dep of deps) {
        if (!childrenOf.has(dep)) childrenOf.set(dep, []);
        childrenOf.get(dep).push(st.id);
      }
    });

    // 按列分组
    const colsMap = new Map();
    let maxStageCol = 0;
    for (const st of stages) {
      const p = base.positions.get(st.id);
      const col = p ? p.col : 0;
      if (col > maxStageCol) maxStageCol = col;
      if (!colsMap.has(col)) colsMap.set(col, []);
      colsMap.get(col).push(st);
    }

    // 决定哪些节点展开末梢微胶囊（仅无下游依赖的末梢节点，避免连线交叉）
    const leavesByStage = new Map();
    let maxLeafStackH = 0;
    if (showLeaves) {
      for (const st of stages) {
        const isTerminal = !(childrenOf.get(st.id)?.length);
        if (!isTerminal) continue;
        const lf = buildStageLeaves(st, runById.get(st.id), task, claimById);
        if (lf.length) {
          leavesByStage.set(st.id, lf);
          const stackH = lf.length * MM_LEAF_H + (lf.length - 1) * MM_LEAF_GAP;
          if (stackH > maxLeafStackH) maxLeafStackH = stackH;
        }
      }
    }

    // 计算每列所需的行槽高度（有末梢分支的列给足垂直空间防重叠）
    let maxColHeight = MM_ROOT_H;
    const colSlotHeights = new Map();
    const sortedCols = [...colsMap.keys()].sort((a, b) => a - b);
    for (const col of sortedCols) {
      const list = colsMap.get(col);
      const heights = list.map((st) => {
        const lf = leavesByStage.get(st.id);
        const leafH = lf ? lf.length * MM_LEAF_H + (lf.length - 1) * MM_LEAF_GAP : 0;
        return Math.max(MM_STAGE_H, leafH);
      });
      colSlotHeights.set(col, heights);
      const totalH = heights.reduce((a, b) => a + b, 0) + Math.max(0, list.length - 1) * MM_ROW_GAP;
      if (totalH > maxColHeight) maxColHeight = totalH;
    }

    const totalHeight = MM_PAD * 2 + Math.max(maxColHeight, maxLeafStackH, MM_ROOT_H);
    const rootX = MM_PAD;
    const rootY = Math.round((totalHeight - MM_ROOT_H) / 2);
    const root = { id: '__root__', x: rootX, y: rootY, w: MM_ROOT_W, h: MM_ROOT_H };

    const stageXBase = rootX + MM_ROOT_W + MM_COL_GAP;
    const stageStepX = MM_STAGE_W + MM_COL_GAP;
    const nodePos = new Map();
    const nodes = [];
    const leaves = [];

    for (const col of sortedCols) {
      const list = colsMap.get(col);
      const heights = colSlotHeights.get(col);
      const colH = heights.reduce((a, b) => a + b, 0) + Math.max(0, list.length - 1) * MM_ROW_GAP;
      let cursorY = Math.round((totalHeight - colH) / 2);
      const x = stageXBase + col * stageStepX;
      list.forEach((stage, idx) => {
        const slotH = heights[idx];
        const y = Math.round(cursorY + (slotH - MM_STAGE_H) / 2);
        const run = runById.get(stage.id);
        const status = (run && run.status) || 'pending';
        const tone = dagNodeTone(status);
        const item = { id: stage.id, stage, run, status, tone, x, y, w: MM_STAGE_W, h: MM_STAGE_H, col };
        nodePos.set(stage.id, item);
        nodes.push(item);

        const lf = leavesByStage.get(stage.id);
        if (lf && lf.length) {
          const stackH = lf.length * MM_LEAF_H + (lf.length - 1) * MM_LEAF_GAP;
          let ly = Math.round(cursorY + (slotH - stackH) / 2);
          const lx = x + MM_STAGE_W + MM_COL_GAP - 6;
          for (const chipItem of lf) {
            leaves.push({ ...chipItem, stageId: stage.id, x: lx, y: ly, w: MM_LEAF_W, h: MM_LEAF_H });
            ly += MM_LEAF_H + MM_LEAF_GAP;
          }
        }
        cursorY += slotH + MM_ROW_GAP;
      });
    }

    const edges = [];
    const bezier = (x1, y1, x2, y2) => {
      const dx = Math.max(16, (x2 - x1) * 0.52);
      return `M${x1} ${y1} C${Math.round(x1 + dx)} ${y1}, ${Math.round(x2 - dx)} ${y2}, ${x2} ${y2}`;
    };

    for (const node of nodes) {
      const deps = parentsOf.get(node.id) || [];
      if (deps.length === 0) {
        const x1 = root.x + root.w;
        const y1 = Math.round(root.y + root.h / 2);
        const x2 = node.x;
        const y2 = Math.round(node.y + node.h / 2);
        edges.push({ id: 'r-' + node.id, from: '__root__', to: node.id, tone: node.tone, strokeWidth: 2.5, d: bezier(x1, y1, x2, y2), endX: x2, endY: y2, kind: 'root' });
      } else {
        for (const depId of deps) {
          const parent = nodePos.get(depId);
          if (!parent) continue;
          const x1 = parent.x + parent.w;
          const y1 = Math.round(parent.y + parent.h / 2);
          const x2 = node.x;
          const y2 = Math.round(node.y + node.h / 2);
          edges.push({ id: depId + '-' + node.id, from: depId, to: node.id, tone: node.tone, strokeWidth: 2.0, d: bezier(x1, y1, x2, y2), endX: x2, endY: y2, kind: 'stage' });
        }
      }
    }

    for (const leaf of leaves) {
      const parent = nodePos.get(leaf.stageId);
      if (!parent) continue;
      const x1 = parent.x + parent.w;
      const y1 = Math.round(parent.y + parent.h / 2);
      const x2 = leaf.x;
      const y2 = Math.round(leaf.y + leaf.h / 2);
      edges.push({ id: 'lf-' + leaf.id, from: leaf.stageId, to: leaf.id, stageId: leaf.stageId, tone: leaf.tone === 'err' ? 'warn' : leaf.tone, strokeWidth: 1.4, d: bezier(x1, y1, x2, y2), endX: x2, endY: y2, kind: 'leaf' });
    }

    const maxNodeRight = nodes.reduce((m, n) => Math.max(m, n.x + n.w), root.x + root.w);
    const maxLeafRight = leaves.reduce((m, l) => Math.max(m, l.x + l.w), maxNodeRight);
    const width = maxLeafRight + MM_PAD;

    return { root, nodes, leaves, edges, width, height: totalHeight, parentsOf, childrenOf };
  }

  /** 计算点击聚焦时，属于目标节点上下游链路的节点集合 */
  function mindMapFocusSet(selectedId, parentsOf, childrenOf) {
    if (!selectedId || selectedId === '__root__') return null;
    const set = new Set(['__root__', selectedId]);
    const walk = (start, adj) => {
      const stack = [start];
      while (stack.length) {
        const cur = stack.pop();
        for (const nxt of (adj.get(cur) || [])) {
          if (!set.has(nxt)) { set.add(nxt); stack.push(nxt); }
        }
      }
    };
    walk(selectedId, parentsOf);
    walk(selectedId, childrenOf);
    return set;
  }

  /* ---- v2.0 M4: Mind-Map Spatial Canvas Pure Helpers (LOD / Keyboard DAG / Waterfall / Export / Quote) ---- */
  function mindMapSemanticLod(zoom) {
    const z = Number.isFinite(zoom) ? zoom : 1;
    if (z < 0.75) return 'macro';
    if (z > 1.15) return 'micro';
    return 'meso';
  }

  function mindMapLodLabel(lod) {
    return lod === 'macro' ? '宏观' : lod === 'micro' ? '微观' : '中观';
  }

  function mindMapKeyboardNav(layout, selectedId, key) {
    const nodes = Array.isArray(layout?.nodes) ? layout.nodes : [];
    if (!nodes.length) return null;
    if (key === 'Escape') return null;
    if (key === 'Home') return nodes[0].id;
    if (!selectedId) return nodes[0].id;
    const cur = nodes.find((n) => n.id === selectedId);
    if (!cur) return nodes[0].id;
    if (key === 'ArrowRight') {
      const children = layout.childrenOf?.get?.(selectedId) || [];
      if (children.length) return children[0];
    }
    if (key === 'ArrowLeft') {
      const parents = (layout.parentsOf?.get?.(selectedId) || []).filter((p) => p !== '__root__');
      if (parents.length) return parents[0];
    }
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      const sameCol = nodes.filter((n) => Math.abs(n.x - cur.x) < 12).sort((a, b) => a.y - b.y);
      const idx = sameCol.findIndex((n) => n.id === selectedId);
      if (idx >= 0 && sameCol.length > 1) {
        const nextIdx = key === 'ArrowDown' ? (idx + 1) % sameCol.length : (idx - 1 + sameCol.length) % sameCol.length;
        return sameCol[nextIdx].id;
      }
    }
    return selectedId;
  }

  function computeTraceWaterfall(task) {
    const stages = Array.isArray(task?.stages) ? task.stages : [];
    const runs = Array.isArray(task?.nodeRuns) ? task.nodeRuns : [];
    const audits = task?.lastDiffAudits && typeof task.lastDiffAudits === 'object' ? task.lastDiffAudits : {};
    let totalAdded = 0, totalRemoved = 0, totalImpacted = 0, totalSlop = 0;
    const segments = stages.map((st) => {
      const run = runs.find((r) => r?.stageId === st.id);
      const audit = audits[st.id];
      const added = Number(audit?.totalAddedLines || 0);
      const removed = Number(audit?.totalRemovedLines || 0);
      const impacted = Number(audit?.blastRadius?.totalImpactedFiles || 0);
      const slop = Number(audit?.slopScan?.duplicateBlocks?.length || 0);
      totalAdded += added;
      totalRemoved += removed;
      totalImpacted += impacted;
      totalSlop += slop;
      const status = run?.status || 'pending';
      const tone = status === 'accepted' ? 'ok' : status === 'rework' ? 'warn' : status === 'failed' ? 'err' : 'live';
      return {
        stageId: st.id,
        title: st.title || st.id,
        attempts: Math.max(1, Number(run?.attempt || 0)),
        status,
        tone,
        churn: added + removed,
        impacted,
      };
    });
    const securityBlocks = Array.isArray(task?.securityBlocks) ? task.securityBlocks.length : 0;
    const branches = Array.isArray(task?.timeTravelBranches) ? task.timeTravelBranches.length : 0;
    return {
      segments,
      totalAdded,
      totalRemoved,
      totalImpacted,
      totalSlop,
      securityBlocks,
      branches,
    };
  }

  function suggestNextPromptChip(task) {
    if (!task) return null;
    const openBlocking = (task.findings || []).filter((f) => f && f.status !== 'closed' && f.severity === 'blocking');
    if (task.phase === 'awaiting-approval') return { label: '批准计划并开工', command: '/mentor approve' };
    if (task.phase === 'paused') return { label: '恢复暂停任务', command: '/mentor resume' };
    if (openBlocking.length > 0) return { label: '查看并解决 ' + openBlocking.length + ' 项阻塞缺陷', command: '请优先修复未关闭的 blocking 缺陷并附 Hashline 锚点重新上报。' };
    if (task.phase === 'completed') return { label: '导出签名验证收据', command: '/mentor receipt' };
    const rework = (task.nodeRuns || []).find((r) => r?.status === 'rework');
    if (rework) return { label: '归因并修复 ' + rework.stageId, command: '/mentor blame ' + rework.stageId };
    return { label: '查看影响面与进度', command: '/mentor blast' };
  }

  function buildOfflineHtmlAuditExport(task) {
    const safe = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    const tid = task?.taskId || task?.id || 'task';
    const wf = computeTraceWaterfall(task);
    const rows = wf.segments.map((seg) =>
      '<tr><td>' + safe(seg.stageId) + '</td><td>' + safe(seg.title) + '</td><td>' + safe(seg.status) + '</td><td>' + seg.attempts + '</td><td>' + seg.churn + '</td><td>' + seg.impacted + '</td></tr>'
    ).join('');
    return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Mentor Audit · ' + safe(tid) + '</title>' +
      '<style>body{font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif;max-width:860px;margin:32px auto;padding:0 20px;color:#0f1115;background:#fafafc}' +
      'h1{font-size:20px}table{width:100%;border-collapse:collapse;margin:16px 0}th,td{padding:8px 10px;border-bottom:1px solid #e5e7eb;text-align:left;font-size:13px}' +
      '.meta{color:#4b5563;font-size:13px}</style></head><body>' +
      '<h1>dsh-mentor 审计简报 · ' + safe(tid) + '</h1>' +
      '<p class="meta">目标：' + safe(task?.objective || '') + ' · 状态：' + safe(task?.phase || '') + ' · 改动 +' + wf.totalAdded + '/-' + wf.totalRemoved + ' · 影响面 ' + wf.totalImpacted + ' · 安全拦截 ' + wf.securityBlocks + '</p>' +
      '<table><thead><tr><th>阶段</th><th>标题</th><th>状态</th><th>轮次</th><th>代码变动行</th><th>影响面</th></tr></thead><tbody>' + rows + '</tbody></table>' +
      '<details><summary>完整任务快照 JSON</summary><pre>' + safe(JSON.stringify(task || {}, null, 2).slice(0, 64000)) + '</pre></details></body></html>';
  }

  function quoteTextToComposer(text) {
    const value = String(text ?? '').trim();
    if (!value) return { ok: false, mode: 'empty' };
    try {
      if (typeof document !== 'undefined') {
        const candidates = [
          ...document.querySelectorAll('[data-composer-seat] textarea, [data-composer-seat] [contenteditable="true"], textarea, [contenteditable="true"][role="textbox"]'),
        ].filter((el) => !el.closest?.('.mt-work'));
        const input = candidates[0] || null;
        if (input) {
          if ('value' in input) {
            const sep = input.value && !input.value.endsWith('\n') ? '\n' : '';
            const nextVal = input.value + sep + value;
            const proto = typeof HTMLTextAreaElement !== 'undefined' && input instanceof HTMLTextAreaElement
              ? HTMLTextAreaElement.prototype
              : (typeof HTMLInputElement !== 'undefined' ? HTMLInputElement.prototype : null);
            const nativeSetter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
            if (nativeSetter) nativeSetter.call(input, nextVal);
            else input.value = nextVal;
            input.dispatchEvent(new Event('input', { bubbles: true }));
          } else {
            input.textContent = (input.textContent || '') + '\n' + value;
            input.dispatchEvent(new Event('input', { bubbles: true }));
          }
          input.focus?.();
          return { ok: true, mode: 'composer' };
        }
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        void navigator.clipboard.writeText(value);
        return { ok: true, mode: 'clipboard' };
      }
    } catch {}
    return { ok: false, mode: 'failed' };
  }

  function MindMapView({ task, claims, checkpoints, busy, rollbackBusy, onPreviewRollback }) {
    const stages = Array.isArray(task?.stages) ? task.stages : [];
    const [showLeaves, setShowLeaves] = React.useState(() => stages.length <= 2);
    const [selectedId, setSelectedId] = React.useState(null);
    const [manualZoom, setManualZoom] = React.useState(null);
    const [pan, setPan] = React.useState({ x: 0, y: 0 });
    const [panning, setPanning] = React.useState(false);
    const [showWaterfall, setShowWaterfall] = React.useState(false);
    const [timelineExpanded, setTimelineExpanded] = React.useState(false);
    const [rewindOpen, setRewindOpen] = React.useState(false);
    const [rewindPostmortem, setRewindPostmortem] = React.useState('');
    const [toastMsg, setToastMsg] = React.useState('');
    const [viewWidth, setViewWidth] = React.useState(0);
    const viewportRef = React.useRef(null);
    const dragRef = React.useRef(null);
    const toastTimerRef = React.useRef(null);
    const taskKey = task?.taskId || task?.id || '';
    React.useEffect(() => () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    }, []);
    React.useEffect(() => {
      setSelectedId(null);
      setShowLeaves(stages.length <= 2);
      setManualZoom(null);
      setPan((prev) => (prev.x === 0 && prev.y === 0 ? prev : { x: 0, y: 0 }));
      setTimelineExpanded(false);
      setRewindOpen(false);
      setRewindPostmortem('');
    }, [taskKey, stages.length]);

    React.useEffect(() => {
      const el = viewportRef.current;
      if (!el) return undefined;
      try { ensureStyle(el); } catch {}
      const measure = () => {
        const w = el.clientWidth || 0;
        if (w > 0) setViewWidth((prev) => (Math.abs(prev - w) > 2 ? w : prev));
      };
      measure();
      if (typeof ResizeObserver === 'function') {
        const ro = new ResizeObserver(measure);
        ro.observe(el);
        return () => ro.disconnect();
      }
      return undefined;
    }, [taskKey]);

    const layout = layoutMindMap(task, { showLeaves });
    if (!layout.root) return null;

    const autoZoom = viewWidth > 40 && layout.width > (viewWidth - 20)
      ? Math.max(0.45, Math.min(1, Math.floor(((viewWidth - 22) / layout.width) * 100) / 100))
      : 1;
    const zoom = manualZoom === null ? autoZoom : manualZoom;
    const lod = mindMapSemanticLod(zoom);

    const accepted = (task.nodeRuns || []).filter((r) => r && r.status === 'accepted').length;
    const focusSet = mindMapFocusSet(selectedId, layout.parentsOf, layout.childrenOf);
    const selectedNode = selectedId ? layout.nodes.find((n) => n.id === selectedId) : null;
    const claimById = new Map((claims || []).filter(Boolean).map((c) => [c.id, c]));
    const waterfall = computeTraceWaterfall(task);
    const nextChip = suggestNextPromptChip(task);

    // 按列计算波次泳道头（Wave 1, Wave 2...）
    const waveColumns = [];
    const seenCols = new Set();
    for (const n of layout.nodes) {
      const colKey = Math.round(n.x / 10) * 10;
      if (!seenCols.has(colKey)) {
        seenCols.add(colKey);
        waveColumns.push({ x: n.x, idx: waveColumns.length + 1 });
      }
    }

    const stageHintText = (node) => {
      const pre = node.run?.lastPrecheck || task.lastPrechecks?.[node.id];
      if (pre && pre.ok === false) return { text: '前置硬检查未通过（' + pre.failed + '/' + pre.total + ' 失败）', err: true };
      const audit = task.lastDiffAudits?.[node.id];
      if (audit) {
        const u = audit.undeclaredFiles?.length ?? audit.undeclaredCount ?? 0;
        const br = audit.blastRadius?.totalImpactedFiles || 0;
        return { text: '+' + (audit.totalAddedLines || 0) + '/-' + (audit.totalRemovedLines || 0) + (br > 0 ? ' · 波及 ' + br : '') + (u > 0 ? ' · 未声明 ' + u : ''), err: u > 0 };
      }
      const cids = node.stage.criterionIds || [];
      if (cids.length) {
        const done = cids.filter((id) => claimById.get(id)?.proofs?.length).length;
        return { text: '验收 ' + done + '/' + cids.length + (node.run?.attempt > 1 ? ' · 第' + node.run.attempt + '轮' : ''), err: false };
      }
      return { text: node.run?.attempt > 1 ? '第' + node.run.attempt + '轮' : dagStatusLabel(node.status), err: false };
    };

    const flashToast = (msg) => {
      setToastMsg(msg);
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      toastTimerRef.current = setTimeout(() => {
        toastTimerRef.current = null;
        setToastMsg((cur) => (cur === msg ? '' : cur));
      }, 2400);
    };

    const toggleSelect = (id) => {
      setTimelineExpanded(false);
      setRewindOpen(false);
      setSelectedId((cur) => (cur === id ? null : id));
    };
    const stepZoom = (delta) => setManualZoom((cur) => {
      const base = cur === null ? autoZoom : cur;
      return Math.max(0.45, Math.min(1.55, Math.round((base + delta) * 100) / 100));
    });
    const resetView = () => { setManualZoom(null); setPan({ x: 0, y: 0 }); };

    React.useEffect(() => {
      const el = viewportRef.current;
      if (!el || typeof el.addEventListener !== 'function') return undefined;
      const onWheel = (ev) => {
        if (!ev.ctrlKey && !ev.metaKey) return;
        ev.preventDefault?.();
        const delta = ev.deltaY < 0 ? 0.1 : -0.1;
        setManualZoom((cur) => {
          const base = cur === null ? autoZoom : cur;
          return Math.max(0.45, Math.min(1.55, Math.round((base + delta) * 100) / 100));
        });
      };
      el.addEventListener('wheel', onWheel, { passive: false });
      return () => el.removeEventListener('wheel', onWheel);
    }, [autoZoom]);
    const handlePointerDown = (ev) => {
      if (ev.target && ev.target.closest && ev.target.closest('button,input,textarea')) return;
      dragRef.current = { x: ev.clientX, y: ev.clientY, px: pan.x, py: pan.y };
      setPanning(true);
    };
    const handlePointerMove = (ev) => {
      if (!dragRef.current) return;
      setPan({ x: dragRef.current.px + (ev.clientX - dragRef.current.x), y: dragRef.current.py + (ev.clientY - dragRef.current.y) });
    };
    const handlePointerUp = () => {
      dragRef.current = null;
      setPanning(false);
    };
    const handleKeyDown = (ev) => {
      if (ev.target && ['INPUT', 'TEXTAREA'].includes(ev.target.tagName)) return;
      if (!ev.ctrlKey && !ev.metaKey && !ev.altKey && (ev.key === 'f' || ev.key === 'F')) { resetView(); return; }
      if (['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown', 'Home', 'Escape'].includes(ev.key)) {
        ev.preventDefault?.();
        setSelectedId((cur) => mindMapKeyboardNav(layout, cur, ev.key));
      }
    };
    const handleExportHtml = () => {
      try {
        const html = buildOfflineHtmlAuditExport(task);
        if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof document !== 'undefined') {
          const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
          const a = document.createElement('a');
          a.href = url;
          const safeName = String(task.taskId || task.id || 'task').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 64) || 'task';
          a.download = 'mentor-audit-' + safeName + '.html';
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
          flashToast('已导出离线 HTML 审计包');
        }
      } catch {
        flashToast('导出失败');
      }
    };

    const matrixTransform = 'matrix(' + zoom + ',0,0,' + zoom + ',' + Math.round(pan.x) + ',' + Math.round(pan.y) + ')';

    return h('div', { className: 'mt-mm-shell', 'data-mindmap': '1', 'data-lod': lod, tabIndex: 0, onKeyDown: handleKeyDown },
      h('div', { className: 'mt-mm-bar' },
        h('div', { className: 'mt-mm-legend' },
          h('span', { className: 'mt-mm-lod-pill', 'data-lod-pill': lod, title: '三段式语义缩放：宏观(<75%) / 中观(75-115%) / 微观(>115%)' }, mindMapLodLabel(lod)),
          h('span', { className: 'mt-mm-legend-item' }, h('i', { className: 'mt-mm-legend-dot', 'data-tone': 'ok' }), '通过'),
          h('span', { className: 'mt-mm-legend-item' }, h('i', { className: 'mt-mm-legend-dot', 'data-tone': 'live' }), '进行中'),
          h('span', { className: 'mt-mm-legend-item' }, h('i', { className: 'mt-mm-legend-dot', 'data-tone': 'warn' }), '返工'),
          toastMsg ? h('span', { className: 'mt-mm-legend-item', style: { color: 'var(--mt-accent)' } }, '· ' + toastMsg) : null),
        h('div', { className: 'mt-mm-tools' },
          h('button', { type: 'button', className: 'mt-mm-tool' + (showLeaves ? ' active' : ''), 'aria-pressed': showLeaves, onClick: () => setShowLeaves((v) => !v), title: '展开或收期末梢验收与变更分支' }, showLeaves ? '收起分支' : '展开分支'),
          h('button', { type: 'button', className: 'mt-mm-tool' + (showWaterfall ? ' active' : ''), 'aria-pressed': showWaterfall, onClick: () => setShowWaterfall((v) => !v), title: '切换底部 Trace Waterfall 指标条' }, '瀑布流'),
          h('button', { type: 'button', className: 'mt-mm-tool', onClick: handleExportHtml, title: '一键导出离线 HTML 审计简报' }, '导出'),
          h('button', { type: 'button', className: 'mt-mm-tool', onClick: () => stepZoom(-0.15), 'aria-label': '缩小导图', title: '缩小 (可切换宏观 LOD)' }, '−'),
          h('button', { type: 'button', className: 'mt-mm-tool' + (manualZoom === null && pan.x === 0 && pan.y === 0 ? ' active' : ''), onClick: resetView, 'aria-label': '自动适应视口', title: 'Fit 自适应视口 (快捷键 F)' }, Math.round(zoom * 100) + '%'),
          h('button', { type: 'button', className: 'mt-mm-tool', onClick: () => stepZoom(0.15), 'aria-label': '放大导图', title: '放大 (可切换微观 LOD)' }, '+'))),
      h('div', {
        className: 'mt-mm-viewport',
        ref: viewportRef,
        'data-panning': panning ? '1' : undefined,
        onPointerDown: handlePointerDown,
        onPointerMove: handlePointerMove,
        onPointerUp: handlePointerUp,
        onPointerCancel: handlePointerUp,
        onPointerLeave: handlePointerUp,
      },
        h('div', {
          className: 'mt-mm-stage',
          style: {
            width: Math.ceil(layout.width * zoom) + 'px',
            height: Math.ceil((layout.height + 24) * zoom) + 'px',
          },
        },
          h('div', {
            style: {
              position: 'relative',
              width: layout.width + 'px',
              height: (layout.height + 24) + 'px',
              transform: matrixTransform,
              transformOrigin: '0 0',
            },
          },
            waveColumns.map((w) => h('span', { key: 'wave-' + w.idx, className: 'mt-mm-wave-label', style: { left: w.x + 'px' } }, 'Wave ' + w.idx)),
            h('div', { style: { position: 'relative', top: '20px', width: layout.width + 'px', height: layout.height + 'px' } },
            h('svg', { className: 'mt-mm-svg', width: layout.width, height: layout.height, 'aria-hidden': 'true' },
              layout.edges.map((e) => {
                const isFocused = !focusSet || (e.kind === 'leaf'
                  ? focusSet.has(e.stageId)
                  : (focusSet.has(e.from) && focusSet.has(e.to)));
                return h(React.Fragment, { key: e.id },
                  h('path', {
                    className: 'mt-mm-edge',
                    d: e.d,
                    strokeWidth: e.strokeWidth,
                    'data-tone': e.tone,
                    'data-dim': isFocused ? undefined : '1',
                    'data-focus': focusSet && isFocused ? '1' : undefined,
                  }),
                  h('circle', {
                    className: 'mt-mm-dot-end',
                    cx: e.endX,
                    cy: e.endY,
                    r: e.kind === 'leaf' ? 2.2 : 2.8,
                    'data-tone': e.tone,
                    'data-dim': isFocused ? undefined : '1',
                  }));
              })),
            h('button', {
              type: 'button',
              className: 'mt-mm-node mt-mm-root',
              'data-mindmap-root': '1',
              style: { left: layout.root.x + 'px', top: layout.root.y + 'px', width: layout.root.w + 'px', height: layout.root.h + 'px' },
              onClick: () => setSelectedId(null),
              title: task.objective || '任务总目标',
            },
              h('span', { className: 'mt-mm-node-top' },
                h('span', { className: 'mt-mm-node-id' }, '目标'),
                h('span', { className: 'mt-mm-node-stat mt-num' }, accepted + '/' + stages.length)),
              h('span', { className: 'mt-mm-node-title' }, task.objective || '导师任务'),
              h('span', { className: 'mt-mm-node-sub' }, labelStatus(task.phase) + (task.planVersion ? ' · v' + task.planVersion : ''))),
            layout.nodes.map((node) => {
              const hint = stageHintText(node);
              const audit = task.lastDiffAudits?.[node.id];
              const churn = (audit?.totalAddedLines || 0) + (audit?.totalRemovedLines || 0);
              const heat = churn >= 120 ? 'high' : churn >= 30 ? 'mid' : undefined;
              const isSelected = selectedId === node.id;
              const isDim = Boolean(focusSet && !focusSet.has(node.id));
              return h('button', {
                key: node.id,
                type: 'button',
                className: 'mt-mm-node mt-mm-stage-node',
                'data-stage-id': node.id,
                'data-tone': node.tone,
                'data-heat': heat,
                'data-selected': isSelected ? '1' : undefined,
                'data-dim': isDim ? '1' : undefined,
                'aria-pressed': isSelected,
                style: { left: node.x + 'px', top: node.y + 'px', width: node.w + 'px', height: node.h + 'px' },
                onClick: () => toggleSelect(node.id),
                title: (node.stage.title || node.id) + ' · ' + dagStatusLabel(node.status),
              },
                h('span', { className: 'mt-mm-node-top' },
                  h('span', { className: 'mt-mm-node-id' }, node.id),
                  h('span', { className: 'mt-mm-node-stat', 'data-tone': node.tone }, dagStatusLabel(node.status))),
                h('span', { className: 'mt-mm-node-title' }, node.stage.title || node.id),
                h('span', { className: 'mt-mm-node-sub', 'data-err': hint.err ? '1' : undefined }, hint.text),
                lod === 'micro'
                  ? h('span', { className: 'mt-mm-micro-chips', 'data-micro-detail': '1' },
                      audit?.blastRadius?.totalImpactedFiles ? h('span', { className: 'mt-mm-micro-chip' }, '影响 ' + audit.blastRadius.totalImpactedFiles) : null,
                      audit?.slopScan && !audit.slopScan.ok ? h('span', { className: 'mt-mm-micro-chip' }, 'Slop ' + audit.slopScan.duplicateBlocks.length) : null,
                      node.run?.attempt > 1 ? h('span', { className: 'mt-mm-micro-chip' }, node.run.attempt + ' attempts') : null)
                  : null);
            }),
            lod !== 'macro' ? layout.leaves.map((leaf) => {
              const isDim = Boolean(focusSet && !focusSet.has(leaf.stageId));
              return h('div', {
                key: leaf.id,
                className: 'mt-mm-leaf',
                'data-tone': leaf.tone,
                'data-dim': isDim ? '1' : undefined,
                style: { left: leaf.x + 'px', top: leaf.y + 'px', maxWidth: leaf.w + 'px', height: leaf.h + 'px' },
                title: leaf.title || leaf.text,
              }, leaf.text);
            }) : null)))),
      selectedNode
        ? (() => {
            const st = selectedNode.stage;
            const pre = selectedNode.run?.lastPrecheck || task.lastPrechecks?.[st.id];
            const audit = task.lastDiffAudits?.[st.id];
            const deps = st.dependsOn || [];
            const cids = st.criterionIds || [];
            const attempts = Math.max(1, Number(selectedNode.run?.attempt || 1));
            const stageReviews = (task.reviews || []).filter((r) => r?.scope?.stageId === st.id);
            const canRollback = Boolean(checkpoints && checkpoints[st.id] && onPreviewRollback);
            const quotePayload = '[Mentor引用 ' + st.id + ' · ' + (st.title || st.id) + '] 状态=' + dagStatusLabel(selectedNode.status) +
              (audit ? ' 变更=' + (audit.totalChangedFiles || 0) + '文件(+' + (audit.totalAddedLines || 0) + '/-' + (audit.totalRemovedLines || 0) + ')' : '');
            return h('div', { className: 'mt-mm-inspector', 'data-mindmap-inspector': st.id },
              h('div', { className: 'mt-mm-insp-head' },
                h('span', { className: 'mt-pill' }, st.id),
                h('span', { className: 'mt-mm-insp-title' }, st.title || st.id),
                h('button', {
                  type: 'button',
                  className: 'mt-pill',
                  onClick: () => setTimelineExpanded((v) => !v),
                  title: '切换聚合 ↔ 展开尝试时间线',
                }, dagStatusLabel(selectedNode.status) + ' · ' + attempts + ' attempts ' + (timelineExpanded ? '▴' : '▾')),
                canRollback
                  ? h('button', { type: 'button', className: 'mt-chip-btn', disabled: busy || rollbackBusy, onClick: () => onPreviewRollback(st.id) }, rollbackBusy ? '预览中…' : '预览回滚')
                  : null,
                h('button', { type: 'button', className: 'mt-mm-insp-close', 'aria-label': '关闭节点详情', onClick: () => setSelectedId(null) }, '×')),
              h('div', { className: 'mt-mm-insp-grid' },
                deps.length ? h('span', { className: 'mt-pill' }, '依赖：' + deps.join(', ')) : h('span', { className: 'mt-pill' }, '入口阶段'),
                st.writePaths?.length ? h('span', { className: 'mt-pill', title: st.writePaths.join(', ') }, '写入范围 ' + st.writePaths.length + ' 项') : null,
                pre ? h('span', { className: 'mt-pill' }, pre.ok ? ('硬检查通过 ' + pre.passed + '/' + pre.total) : ('前置硬检查未通过（' + pre.failed + '/' + pre.total + ' 失败）')) : null,
                audit ? h('span', { className: 'mt-pill' }, '变更 ' + (audit.totalChangedFiles || 0) + ' 文件 (+' + (audit.totalAddedLines || 0) + '/-' + (audit.totalRemovedLines || 0) + ')') : null,
                audit?.blastRadius?.ok ? h('span', { className: 'mt-pill' }, '影响面 ' + audit.blastRadius.totalImpactedFiles + ' 模块 / ' + audit.blastRadius.totalAffectedTests + ' 测试') : null),
              timelineExpanded
                ? h('div', { className: 'mt-mm-timeline', 'data-attempt-timeline': '1' },
                    stageReviews.length
                      ? stageReviews.map((rv, i) => h('div', { key: rv.id || i, className: 'mt-mm-timeline-row' },
                          h('span', null, 'Attempt ' + (rv.scope?.attempt || (i + 1)) + ' · ' + labelStatus(rv.verdict)),
                          h('span', { className: 'mt-num' }, (rv.findings?.length || 0) + ' finding · ' + clockText(rv.at))))
                      : h('div', { className: 'mt-mm-timeline-row' }, '当前共 ' + attempts + ' 轮尝试，暂无历史审查记录。'))
                : null,
              cids.length
                ? h('div', { className: 'mt-mm-insp-list' }, cids.map((cid) => {
                    const cl = claimById.get(cid);
                    const done = Boolean(cl?.proofs?.length);
                    return h('div', { key: cid, className: 'mt-mm-insp-row' },
                      h('span', { className: 'mt-crit-mark', 'data-done': done ? '1' : '0' }, done ? '✓' : '○'),
                      h('span', null, cl?.title || cid));
                  }))
                : null,
              h('div', { className: 'mt-mm-direct-bar' },
                h('button', {
                  type: 'button',
                  className: 'mt-chip-btn',
                  onClick: () => {
                    const res = quoteTextToComposer(quotePayload);
                    flashToast(res.mode === 'composer' ? '已引用到输入框' : res.mode === 'clipboard' ? '已复制节点摘要' : '未找到输入框且无法写入剪贴板');
                  },
                }, '引用到输入框'),
                h('button', {
                  type: 'button',
                  className: 'mt-chip-btn',
                  onClick: () => setRewindOpen((v) => !v),
                }, rewindOpen ? '收起时间旅行' : '时间旅行分叉')),
              rewindOpen
                ? h('div', { className: 'mt-mm-rewind-box', 'data-rewind-box': st.id },
                    h('input', {
                      type: 'text',
                      className: 'mt-mm-rewind-input',
                      placeholder: '可选：写入给未来分支的失败复盘（SendDMail Postmortem）',
                      value: rewindPostmortem,
                      onChange: (e) => setRewindPostmortem(e.target.value),
                    }),
                    h('div', { className: 'mt-work-row' },
                      h('button', { type: 'button', className: 'mt-chip-btn', onClick: () => { quoteTextToComposer('/mentor rewind ' + st.id + ' --code'); flashToast('已生成仅代码回退命令'); } }, '仅回退代码'),
                      h('button', { type: 'button', className: 'mt-chip-btn', onClick: () => { quoteTextToComposer('/mentor rewind ' + st.id + ' --context' + (rewindPostmortem ? ' --postmortem ' + rewindPostmortem : '')); flashToast('已生成仅对话分叉命令'); } }, '仅回退对话'),
                      h('button', { type: 'button', className: 'mt-chip-btn', onClick: () => { quoteTextToComposer('/mentor rewind ' + st.id + ' --both' + (rewindPostmortem ? ' --postmortem ' + rewindPostmortem : '')); flashToast('已生成同步回退+分叉命令'); } }, '同步回退并分叉')))
                : null);
          })()
        : null,
      showWaterfall
        ? h('div', { className: 'mt-mm-waterfall', 'data-waterfall': '1' },
            h('div', { className: 'mt-mm-wf-stats' },
              h('span', { className: 'mt-num' }, '改动 +' + waterfall.totalAdded + '/-' + waterfall.totalRemoved),
              h('span', { className: 'mt-num' }, '波及 ' + waterfall.totalImpacted + ' 模块'),
              h('span', { className: 'mt-num' }, '安全拦截 ' + waterfall.securityBlocks),
              waterfall.totalSlop > 0 ? h('span', { className: 'mt-num' }, 'Slop ' + waterfall.totalSlop) : null,
              waterfall.branches > 0 ? h('span', { className: 'mt-num' }, '时间分叉 ' + waterfall.branches) : null),
            h('div', { className: 'mt-mm-wf-bar', title: '各阶段工作量与状态分布' },
              waterfall.segments.map((seg) => h('span', {
                key: seg.stageId,
                className: 'mt-mm-wf-seg',
                'data-tone': seg.tone,
                style: { flexGrow: Math.max(1, seg.attempts + Math.min(5, Math.floor(seg.churn / 20))) },
                title: seg.stageId + ' · ' + seg.attempts + ' 轮 · ' + seg.churn + ' 行变动',
              }))))
        : null,
      nextChip
        ? h('div', { style: { marginTop: '6px', display: 'flex', justifyContent: 'flex-end' } },
            h('button', {
              type: 'button',
              className: 'mt-mm-next-chip',
              'data-next-chip': '1',
              onClick: () => {
                quoteTextToComposer(nextChip.command);
                flashToast('已填入下一步建议');
              },
            }, '下一步 · ' + nextChip.label))
        : null);
  }

  /**
   * 输入框上方状态条的显隐开关。
   *
   * 2026-11-04 第四轮（用户裁定）：
   *   「点一下右上角的导师模式，显示输入框上方的UI，再点一下就消失」
   *
   * 取代了原先状态条右上角那个 × 小按钮。那个按钮的问题不在「能手动藏」，
   * 而在入口小、隐蔽、藏了之后看不见还容易回不来（点一次就永久消失）。
   * 换成常驻的顶部按钮后：
   *   · 入口一直在，丢不了；
   *   · 开关状态直接体现在按钮高亮上；
   *   · 选择持久化，刷新后保持。
   *
   * 与「有没有任务」是两层判断，互不干扰：
   *   开 → 显示任务或空态；关 → 动画收回后隐藏。
   *   保留组件以完成收回动画，并保留当前页签、滚动及外观设置。
   */
