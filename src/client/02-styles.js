  const STYLE_KEY = "dsh-mentor-panel";

  const CSS = `
.mt-toggle {
  background: transparent;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.28));
  color: var(--dsw-alias-label-secondary, #8e98a8);
  border-radius: 8px;
  padding: 4px 10px;
  font-size: 12px;
  font-weight: 500;
  line-height: 1.35;
  cursor: pointer;
  transition: color .15s ease, border-color .15s ease, background-color .15s ease, box-shadow .15s ease;
}
.mt-toggle:hover {
  color: var(--dsw-alias-label-primary, #eee);
  border-color: var(--dsw-alias-border-l2, rgba(148,163,184,.55));
  background: rgba(128,140,160,.08);
}
.mt-toggle-on {
  color: var(--dsw-alias-brand-primary, #3568D4);
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #3568D4) 42%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #3568D4) 10%, transparent);
}
.mt-toggle-on:hover {
  color: var(--dsw-alias-brand-primary, #3568D4);
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary, #3568D4) 62%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #3568D4) 15%, transparent);
}
/* 导师被 task_off 关掉时的样子：明显是「关」的，点一下能重新打开 */
.mt-toggle-off {
  color: rgba(220, 88, 88, .92);
  border-color: rgba(220, 88, 88, .48);
  border-style: dashed;
}

/* 顶部工具条：导师模式开关 + Clear（2026-11-04 控制接口）
   Clear 放这里而不是状态条操作栏：状态条可折叠、可被按钮整个关掉，
   而那些状态下按钮仍然必须在 —— 用户要的是「随时能 Clear」。 */
.mt-header-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.mt-clear {
  border-color: rgba(220, 88, 88, .35);
  color: rgba(220, 88, 88, .9);
}
.mt-clear:hover:not(:disabled) {
  border-color: rgba(220, 88, 88, .72);
  color: rgba(235, 95, 95, 1);
  background: rgba(220, 88, 88, .09);
}
.mt-clear:disabled {
  opacity: .36;
  cursor: not-allowed;
  border-color: var(--dsw-alias-border-l1, rgba(128,128,128,.25));
  color: var(--dsw-alias-label-secondary, #8e98a8);
}
/* 二次确认态：变成实心红，视觉上明确「这一下就删了」 */
.mt-work-team{display:grid;gap:8px;padding-top:10px;border-top:1px solid var(--mt-line);overflow-wrap:anywhere}
.mt-work-team-input{display:grid;gap:8px;padding-top:6px}
.mt-work-team-input textarea{width:100%;min-height:60px;resize:vertical;font:inherit;color:var(--mt-ink);background:var(--mt-surface);border:1px solid var(--mt-line-strong);border-radius:8px;padding:7px 9px;outline:none;transition:border-color .15s}
.mt-work-team-input textarea:focus{border-color:var(--mt-brand)}
.mt-clear-confirm {
  background: #dc2626;
  border-color: #dc2626;
  color: #fff;
  font-weight: 600;
}
.mt-clear-confirm:hover:not(:disabled) {
  background: #b91c1c;
  border-color: #b91c1c;
  color: #fff;
}
.mt-toast {
  margin-left: 4px;
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, #a8a8a8);
  white-space: nowrap;
}
.mt-panel {
  position: fixed;
  top: 64px;
  right: 16px;
  bottom: 96px;
  width: 380px;
  max-width: calc(100vw - 32px);
  display: flex;
  flex-direction: column;
  background: var(--dsw-alias-bg-overlay, #1f1f1f);
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.4));
  border-radius: 12px;
  box-shadow: 0 8px 32px rgba(0,0,0,.35);
  color: var(--dsw-alias-label-primary, #eee);
  font-size: 13px;
  line-height: 1.5;
  overflow: hidden;
  z-index: 900;
}
.mt-head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.28));
  flex: none;
}
.mt-title { font-weight: 600; flex: none; }
.mt-badge {
  font-size: 11px;
  padding: 1px 8px;
  border-radius: 9px;
  background: rgba(128,128,128,.22);
  color: var(--dsw-alias-label-secondary, #aaa);
  flex: none;
  font-family: ui-monospace, monospace;
}
.mt-badge-planning { background: rgba(120,120,200,.28); color: #b6b6ff; }
.mt-badge-active   { background: rgba(74,144,217,.30); color: #8cc4ff; }
.mt-badge-reviewing{ background: rgba(224,161,60,.28); color: #ffce78; }
.mt-badge-completed{ background: rgba(90,190,120,.28); color: #86e0a8; }
.mt-spacer { flex: 1; }
.mt-btn {
  background: none;
  border: none;
  color: var(--dsw-alias-label-secondary, #a8a8a8);
  cursor: pointer;
  font-size: 12px;
  padding: 2px 8px;
  border-radius: 6px;
}
.mt-btn:hover { background: rgba(128,128,128,.18); }
.mt-btn:disabled { opacity: .5; cursor: default; }
.mt-body { flex: 1; overflow: auto; padding: 4px 12px 16px; }
.mt-section-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary, #aaa);
  margin: 14px 0 6px;
  letter-spacing: .04em;
  display: flex;
  align-items: center;
  gap: 6px;
}
.mt-count {
  font-weight: 400;
  opacity: .7;
  font-family: ui-monospace, monospace;
}
.mt-row {
  padding: 5px 8px;
  border-radius: 7px;
  margin: 2px 0;
  background: rgba(128,128,128,.07);
}
.mt-row-main { display: flex; gap: 6px; align-items: baseline; flex-wrap: wrap; }
.mt-id {
  font-family: ui-monospace, monospace;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, #999);
  flex: none;
}
.mt-text { flex: 1; min-width: 0; word-break: break-word; }
.mt-meta {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, #888);
  margin-top: 2px;
}
.mt-dim { color: var(--dsw-alias-label-secondary, #888); }
/* ──────────────────────────────────────────────────────────────
   状态面板（浅色毛玻璃 · 八段纵排）
   颜色写死成深色系：卡面是白色玻璃，深色文字在任何宿主主题下都可读。
   ────────────────────────────────────────────────────────────── */
.mt-p {
  --mt-ink: #0F1115;
  --mt-ink2: #1A1D21;
  --mt-ink3: #2B2F36;
  --mt-hair: rgba(0,0,0,.075);
  --mt-hair2: rgba(0,0,0,.11);
  --mt-blue: #0071e3;
  --mt-green: #28a745;
  --mt-amber: #e8890c;
  position: relative;
  width: 100%;
  box-sizing: border-box;
  border-radius: 18px;
  background: linear-gradient(180deg, rgba(255,255,255,.86), rgba(255,255,255,.70));
  border: 1px solid rgba(255,255,255,.92);
  backdrop-filter: blur(34px) saturate(1.6);
  -webkit-backdrop-filter: blur(34px) saturate(1.6);
  box-shadow:
    0 1px 0 rgba(255,255,255,.95) inset,
    0 0 0 1px rgba(0,0,0,.05),
    0 14px 34px -18px rgba(30,50,100,.34);
  color: var(--mt-ink);
  font-size: 12.5px;
  line-height: 1.45;
  overflow: hidden;
  /* 展开态不得超过半屏：插件不该盖住对话内容（第一版吃过这个亏） */
  max-height: 46vh;
  cursor: pointer;
  user-select: none;
  transition: box-shadow .16s, transform .16s;
}
.mt-p:hover {
  box-shadow:
    0 1px 0 rgba(255,255,255,.95) inset,
    0 0 0 1px rgba(0,0,0,.07),
    0 18px 40px -18px rgba(30,50,100,.42);
}
.mt-p:focus-visible { outline: 2px solid var(--mt-blue); outline-offset: 2px; }

/* 1 · 顶栏 */
.mt-p-bar {
  display: flex; align-items: center; gap: 8px;
  padding: 9px 15px;
  border-bottom: 1px solid var(--mt-hair);
  font-size: 11.5px; color: var(--mt-ink2);
}
.mt-p-chev { width: 11px; height: 11px; opacity: .5; flex: none; }
/* 官方图标：天生朝下，展开时转 180° 朝上 */
.mt-p-chev-official { display: inline-flex; align-items: center; justify-content: center; }
.mt-p-chev-official svg { width: 11px; height: 11px; }
.mt-p-chev-flip { transform: rotate(180deg); }
/* 左上角箭头是真按钮：点它折叠/展开，不再只是张图 */
.mt-p-chev-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  margin: -3px 0 -3px -4px;
  border-radius: 5px;
  cursor: pointer;
  flex: none;
  transition: background .14s;
}
.mt-p-chev-btn:hover { background: rgba(0,0,0,.06); }
.mt-p-chev-btn:hover .mt-p-chev { opacity: .9; }
.mt-p-chev-btn:focus-visible { outline: 2px solid var(--mt-blue); outline-offset: 1px; }
.mt-p-chev-down { transform: rotate(180deg); }

/* 2026-11-04 第三轮：.mt-p-dismiss（× 按钮）与 .mt-p-mini（22px 窄恢复条）
   的样式已随之删除 —— 对应功能整体移除，规则改为「有任务就完整显示、没任务就不出现」。 */

/* 折叠态：只留顶栏和一行状态 */
.mt-p-collapsed-line {
  display: none;
  margin: 0;
  padding: 8px 15px 9px;
  font-size: 11.5px;
  color: var(--mt-ink2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.mt-p[data-collapsed="1"] .mt-p-collapsed-line { display: block; }
/* 折叠时收起展开区与操作栏；摘要区保留（旧版折叠时也一直显示摘要） */
.mt-p[data-collapsed="1"] .mt-p-inner,
.mt-p[data-collapsed="1"] .mt-p-ops { display: none; }
.mt-p-bar-name { font-weight: 600; color: var(--mt-ink); letter-spacing: -.012em; }
.mt-p-bar-sep { width: 1px; height: 10px; background: var(--mt-hair2); }
.mt-p-sp { flex: 1; }
.mt-p-link { font-size: 11px; color: var(--mt-blue); }

/* 主体 */
/* 2026-11-04 修 A10 / c6：展开区高度受视口约束。
   旧版展开后能占掉半屏，用户原话「这个UI太大了，给你自己都遮住了，还不能折叠」。
   这里给一个上限并允许内部滚动，保证聊天正文始终露出来。 */
.mt-p-inner {
  padding: 13px 15px 0;
  max-height: min(38vh, 320px);
  overflow-y: auto;
  overscroll-behavior: contain;
}

/* 2 · 大状态行 */
.mt-p-hero { display: flex; align-items: center; gap: 8px; margin-bottom: 7px; }
.mt-p-bullet {
  width: 8px; height: 8px; border-radius: 50%; flex: none; position: relative;
  background: var(--mt-blue); box-shadow: 0 0 0 3px rgba(0,113,227,.16);
}
.mt-p-bullet[data-tone="warn"] { background: var(--mt-amber); box-shadow: 0 0 0 3px rgba(232,137,12,.18); }
.mt-p-bullet[data-tone="ok"] { background: var(--mt-green); box-shadow: 0 0 0 3px rgba(40,167,69,.16); }
.mt-p-bullet[data-tone="wait"] { background: rgba(0,0,0,.28); box-shadow: none; }
.mt-p-bullet-live::after {
  content: ""; position: absolute; inset: -4px; border-radius: 50%;
  border: 1px solid rgba(0,113,227,.36);
  animation: mtPulse 2.4s ease-out infinite;
}
@keyframes mtPulse { 0% { transform: scale(.65); opacity: .9 } 70% { transform: scale(1.95); opacity: 0 } 100% { opacity: 0 } }
.mt-p-who { font-size: 14px; font-weight: 650; letter-spacing: -.02em; }
.mt-p-dot-sep { color: var(--mt-ink3); }
.mt-p-doing { font-size: 14px; font-weight: 500; color: var(--mt-ink2); letter-spacing: -.017em; }
.mt-p-ago { margin-left: auto; font-size: 11.5px; color: var(--mt-ink3); font-variant-numeric: tabular-nums; }

/* 3 · 指标行 */
.mt-p-metrics {
  display: flex; flex-wrap: wrap; gap: 0 6px;
  font-size: 11.5px; color: var(--mt-ink3); margin-bottom: 6px;
}
.mt-p-metric b { font-weight: 600; color: var(--mt-ink); font-variant-numeric: tabular-nums; }
.mt-p-metric-sep { color: rgba(0,0,0,.22); }

/* 4 · 解释行 */
.mt-p-explain { font-size: 11.5px; line-height: 1.6; color: var(--mt-ink3); margin-bottom: 11px; }

/* 5 · DAG */
.mt-dag-scroll { overflow: auto; overscroll-behavior: contain; margin: 0 -3px 10px; padding: 2px 3px; }
/* 状态条里的 DAG 只给个轮廓，别把聊天挤走；完整图去面板里看 */
.mt-dag-scroll-compact { max-height: 132px; }
.mt-dag-canvas { position: relative; margin: 0 auto; }
.mt-dag-svg { position: absolute; inset: 0; pointer-events: none; overflow: visible; }
.mt-dag-edge { fill: none; stroke: rgba(0,0,0,.30); stroke-width: 1.4; }
.mt-dag-edge.done { stroke: rgba(40,167,69,.60); }
.mt-dag-edge.live { stroke: rgba(232,137,12,.78); stroke-dasharray: 5 4; animation: mtFlow 1.15s linear infinite; }
@keyframes mtFlow { to { stroke-dashoffset: -18 } }
.mt-dag-arrow { fill: none; stroke: rgba(0,0,0,.36); stroke-width: 1.4; stroke-linecap: round; stroke-linejoin: round; }
.mt-dag-arrow.done { stroke: rgba(40,167,69,.72); }
.mt-dag-arrow.live { stroke: rgba(232,137,12,.88); }

.mt-dag-node {
  position: absolute;
  display: flex; flex-direction: column; justify-content: center; gap: 5px;
  padding: 10px 13px;
  box-sizing: border-box;
  border-radius: 13px;
  border: 1px solid rgba(0,0,0,.075);
  background: linear-gradient(180deg, rgba(255,255,255,.94), rgba(255,255,255,.78));
  box-shadow: 0 1px 0 #fff inset, 0 2px 8px -3px rgba(30,50,100,.16);
  color: var(--mt-ink);
  overflow: visible;
  transition: box-shadow .15s, transform .15s;
}
.mt-dag-node:hover { transform: translateY(-1px); box-shadow: 0 1px 0 #fff inset, 0 8px 18px -8px rgba(30,50,100,.3); }
.mt-dag-node[data-tone="ok"] { border-color: rgba(40,167,69,.28); }
.mt-dag-node[data-tone="warn"],
.mt-dag-node[data-tone="live"] {
  border-color: rgba(232,137,12,.42);
  box-shadow: 0 1px 0 #fff inset, 0 0 0 3px rgba(232,137,12,.10), 0 2px 8px -3px rgba(30,50,100,.16);
}
.mt-dag-node[data-tone="wait"] { opacity: .70; }
.mt-dag-top {
  display: flex; align-items: center; gap: 5px;
  font-size: 11px; line-height: 1.3; color: var(--mt-ink3); white-space: nowrap;
  overflow: hidden; text-overflow: ellipsis;
}
.mt-dag-dot { width: 6px; height: 6px; border-radius: 50%; flex: none; background: rgba(0,0,0,.26); }
.mt-dag-dot.ok { background: var(--mt-green); box-shadow: 0 0 0 3px rgba(40,167,69,.14); }
.mt-dag-dot.live { background: var(--mt-amber); box-shadow: 0 0 0 3px rgba(232,137,12,.16); animation: mtBlip 1.9s ease-in-out infinite; }
.mt-dag-dot.warn { background: #e8890c; box-shadow: 0 0 0 3px rgba(232,137,12,.16); }
@keyframes mtBlip { 0%,100% { opacity: 1 } 50% { opacity: .42 } }
.mt-dag-name {
  font-size: 13px; font-weight: 600; line-height: 1.32; letter-spacing: -.016em;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.mt-dag-meta { font-size: 11px; line-height: 1.3; color: var(--mt-ink3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

/* 常驻摘要区（对应旧版 dsh-task-inline-summary）：折叠展开都在 */
.mt-p-summary {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 9px 15px 10px;
  border-top: 1px solid var(--mt-hair);
}
.mt-p-summary-copy { flex: 1 1 auto; min-width: 0; }
.mt-p-summary-main {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: -.012em;
  color: var(--mt-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.mt-p-summary-hint {
  display: block;
  margin-top: 2px;
  font-size: 11px;
  line-height: 1.4;
  color: var(--mt-ink3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.mt-p-summary-link {
  flex: none;
  padding-top: 1px;
  font-size: 11.5px;
  color: var(--mt-blue);
  cursor: pointer;
}
/* 折叠时只留摘要主行，hints 收起 */
.mt-p[data-collapsed="1"] .mt-p-summary-hint { display: none; }

/* 展开区里的进度块（对应旧版 ReviewProgress） */
.mt-p-progress { padding-top: 0; }
/* 计划信息行 */
.mt-p-plan {
  margin: 0 0 9px;
  font-size: 11.5px;
  color: var(--mt-ink3);
}
/* 参与（旧版放在展开区末尾） */
.mt-p-participants {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  padding: 9px 0 12px;
  font-size: 11.5px;
}
.mt-p-participants-lbl { color: var(--mt-ink3); }
.mt-p-participants-who { font-weight: 500; color: var(--mt-ink2); }
.mt-p-participants-who[data-live="1"] { color: var(--mt-amber); }

/* 2026-11-04 修 A6：字形纵向被裁。
   原话「有些字体…下面一半像被砍掉了一样」。根因是若干行用了 nowrap + overflow:hidden
   却没给 line-height，CJK 字形的下缘被行盒切掉。这里统一补 line-height；
   nowrap 保留（顶栏必须单行），只保证行盒足够高。 */
.mt-p { line-height: 1.45; }
.mt-p-summary-main, .mt-p-summary-hint, .mt-p-collapsed-line, .mt-p-plan,
.mt-p-explain, .mt-p-obj, .mt-p-doing, .mt-p-ago, .mt-p-mini-text,
.mt-p-who, .mt-p-metric { line-height: 1.5; }

/* 6 · 参与 */
.mt-p-foot {
  display: flex; align-items: center; gap: 14px;
  padding: 10px 15px;
  border-top: 1px solid var(--mt-hair);
  font-size: 11.5px; color: var(--mt-ink2);
}
.mt-p-foot-lbl { color: var(--mt-ink3); }
.mt-p-foot-who { font-weight: 500; color: var(--mt-ink); }
.mt-p-foot-who[data-live="1"] { color: var(--mt-amber); }

/* 7 · 任务原话 */
.mt-p-obj { padding: 0 15px 11px; font-size: 12px; line-height: 1.55; color: var(--mt-ink2); }

/* 8 · 操作栏 */
.mt-p-ops {
  display: flex; align-items: center; justify-content: flex-end; gap: 8px;
  padding: 9px 15px;
  border-top: 1px solid var(--mt-hair);
  background: rgba(255,255,255,.34);
}
.mt-p-btn {
  width: 30px; height: 30px; border-radius: 8px;
  border: 1px solid rgba(0,0,0,.085);
  background: rgba(255,255,255,.85);
  display: flex; align-items: center; justify-content: center;
  cursor: pointer; transition: background .14s, transform .14s;
  box-shadow: 0 1px 2px rgba(30,50,100,.10);
}
.mt-p-btn:hover { background: #fff; transform: translateY(-1px); }
.mt-p-btn svg { width: 12px; height: 12px; fill: var(--mt-ink2); }
.mt-p-ops-txt { font-size: 11.5px; color: var(--mt-blue); cursor: pointer; }

/* 折叠 / 空闲：一行窄条 */
/* 2026-11-04 第三轮：旧的 .mt-p-mini-* 系列（另一套窄条样式）已删除。
   对应功能随 × 按钮一起移除。 */

/* 2026-11-04 第三轮修复：.mt-chip 的基础规则丢了选择器。
   原文是「直接以 font-size: 10px; 开头、末尾一个右花括号」的裸声明块，
   浏览器解析时会丢弃，导致 .mt-chip 只剩 -ver/-accepted 等修饰类能生效，
   基础排版缺失 —— 表现为「右上角错位/乱码」。
   同时去掉 ui-monospace：它在 Windows 上退化成 Courier New，
   中文与「·」容易被渲染成方块，这是使用者反复点名的「乱码」来源之一。 */
.mt-chip {
  display: inline-flex;
  align-items: center;
  font-size: 10px;
  padding: 0 6px;
  border-radius: 8px;
  background: rgba(128,128,128,.24);
  color: var(--dsw-alias-label-secondary, #bbb);
  flex: none;
  font-family: inherit;
  line-height: 1.6;
}
/* 2026-11-04 修：.mt-chip-ver 的 font-family: ui-monospace 一并去掉。
   上一轮只清掉了 .mt-chip 基础规则里的等宽字体，修饰类还留着 —— 而
   VersionChip 用的正是 mt-chip mt-chip-ver，所以真正的渲染路径仍然走
   Courier New，乱码风险没有真正消除。这里连修饰类一起换成继承字体。 */
.mt-chip-ver     { background: rgba(128,128,128,.16); color: #b9c2cc; font-family: inherit; letter-spacing: -.2px; }
.mt-chip-accepted { background: rgba(90,190,120,.30); color: #9ff0bd; }
.mt-chip-reported { background: rgba(224,161,60,.30); color: #ffd894; }
.mt-chip-rework   { background: rgba(224,108,108,.30); color: #ffb0b0; }
.mt-chip-pending  { background: rgba(128,128,128,.24); color: #bbb; }
.mt-chip-blocking { background: rgba(224,108,108,.30); color: #ffb0b0; }
.mt-chip-stale    { background: rgba(224,161,60,.26); color: #ffd894; }
/* 自动重载提示条（自更新） */
.mt-reload {
  position: fixed;
  left: 50%;
  top: 16px;
  transform: translateX(-50%);
  z-index: 9999;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 14px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-brand-primary, #4a90d9);
  background: var(--dsw-alias-bg-overlay, #1f1f1f);
  color: var(--dsw-alias-label-primary, #eee);
  font-size: 12px;
  box-shadow: 0 6px 24px rgba(0,0,0,.4);
}
.mt-reload button {
  background: none;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.45));
  color: var(--dsw-alias-label-secondary, #bbb);
  border-radius: 6px;
  padding: 2px 10px;
  font-size: 12px;
  cursor: pointer;
}
.mt-chip-advisory { background: rgba(224,161,60,.26); color: #ffd894; }
.mt-chip-open      { background: rgba(224,108,108,.22); color: #ffc0c0; }
.mt-chip-responded { background: rgba(74,144,217,.26); color: #a8d0ff; }
.mt-chip-closed    { background: rgba(90,190,120,.22); color: #9ff0bd; }
.mt-empty {
  color: var(--dsw-alias-label-secondary, #888);
  text-align: center;
  padding: 18px 8px;
  font-size: 12px;
}
.mt-error {
  color: var(--dsw-alias-state-error-primary, #e06c6c);
  padding: 10px 8px;
  font-size: 12px;
  word-break: break-word;
}
.mt-foot {
  flex: none;
  padding: 6px 12px;
  border-top: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.2));
  color: var(--dsw-alias-label-secondary, #888);
  font-size: 11px;
  display: flex;
  gap: 8px;
  align-items: center;
}
/* 输入框上方的状态条（conversation.composer.dock） */
.mt-bar {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 3px;
  width: 100%;
  max-width: 100%;
  box-sizing: border-box;
  padding: 5px 10px;
  margin-bottom: 6px;
  border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.32));
  background: var(--dsw-alias-bg-overlay, rgba(128,128,128,.08));
  color: var(--dsw-alias-label-primary, #eee);
  font-size: 12px;
  line-height: 1.4;
  cursor: pointer;
  user-select: none;
  transition: border-color .12s, background .12s;
}
/* 第一行：徽章 + 当前焦点 + 进度 + 版本；第二行：导师在做什么（小字） */
.mt-bar-main {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.mt-bar-sub {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 11px;
  line-height: 1.35;
  color: var(--dsw-alias-label-secondary, #9aa4ae);
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.mt-bar-sub-dot {
  flex: none;
  opacity: .45;
}
.mt-focus {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
  color: var(--dsw-alias-label-primary, #eee);
}
.mt-bar:hover {
  border-color: var(--dsw-alias-brand-primary, #4a90d9);
  background: var(--dsw-alias-bg-overlay, rgba(128,128,128,.14));
}
.mt-bar:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, #4a90d9);
  outline-offset: 1px;
}
.mt-bar-text {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-primary, #ddd);
}
.mt-bar-prog {
  flex: none;
  font-family: ui-monospace, monospace;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, #999);
}
.mt-bar-track {
  flex: none;
  width: 56px;
  height: 4px;
  border-radius: 2px;
  background: rgba(128,128,128,.28);
  overflow: hidden;
}
.mt-bar-fill {
  display: block;
  height: 100%;
  border-radius: 2px;
  background: var(--dsw-alias-brand-primary, #4a90d9);
  transition: width .25s;
}
.mt-bar-hint {
  flex: none;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, #888);
}
/* 常驻态（没有督导任务）：压暗，避免和「有任务」的进度条混淆 */
.mt-bar-idle {
  border-style: dashed;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #a8a8a8);
}
.mt-bar-idle .mt-bar-text {
  color: var(--dsw-alias-label-secondary, #9a9a9a);
}
`;

  /**
   * 2026-11-04 修 P2-1：把诊断写进 DOM 属性。
   * 浏览器 console 在嵌入场景常抓不到，DOM 属性一定读得到。
   */
  function writeDiagAttr(diag, doc) {
    const d = doc || (typeof document !== "undefined" ? document : null);
    if (!d || !d.documentElement) return false;
    try {
      d.documentElement.setAttribute("data-mentor-diag", JSON.stringify(diag));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 2026-11-04 修 P2-1：一处挂载失败必须同时落三处 —— diag 字段（供 selfcheck
   * 上报）、DOM 属性（面板上一眼可见，刷新前就可见）、console.warn（开发时）。
   * 原来只有 diag，页面一刷新就什么也查不到了；ensureStyle 抛错更会把后面所有
   * 诊断一起带走。纯函数便于单测。
   */
  function recordMountFailure(diag, key, err, doc) {
    const msg = String((err && err.message) ?? err);
    diag[key + "Err"] = msg;
    writeDiagAttr(diag, doc);
    return msg;
  }

  const DASHBOARD_CSS = `
/* Round 4 · calm panel. Outer shell carries the material; inner content has no containers.
   Tokens follow the GPT-6.2 spec: 4 font sizes, 4 spacing steps, 2 radii, one accent. */
.mt-work{
  --mt-panel-rgb:250,250,252;
  --mt-ink:#0F1115;--mt-ink2:#1A1D21;--mt-ink3:#2B2F36;
  --mt-line:rgba(15,23,42,.09);--mt-hover:rgba(15,23,42,.045);
  --mt-accent:#3568D4;--mt-on-accent:#FFFFFF;
  --mt-ok:#21835B;--mt-warn:#986300;--mt-err:#C43D42;
  --mt-apple-blue:#007AFF;--mt-apple-green:#34C759;--mt-apple-orange:#FF9500;--mt-apple-red:#FF3B30;
  --mt-glass-hi:rgba(255,255,255,.88);
  --mt-glass-surface:rgba(255,255,255,.82);
  --mt-glass-dot:rgba(15,23,42,.08);
  --mt-ease:cubic-bezier(.22,1,.36,1);
  color-scheme:light;isolation:isolate;z-index:40;
  color:var(--mt-ink);
  background:rgba(var(--mt-panel-rgb),var(--mt-panel-alpha,.92));
  backdrop-filter:blur(var(--mt-panel-blur,22px)) saturate(1.8);
  -webkit-backdrop-filter:blur(var(--mt-panel-blur,22px)) saturate(1.8);
  border:1px solid rgba(15,23,42,.10);border-radius:16px;
  box-shadow:inset 0 1px 0 var(--mt-glass-hi),0 2px 6px rgba(15,23,42,.05),0 18px 42px -18px rgba(15,23,42,.22);
  display:flex;flex-direction:column;min-height:0;overflow:hidden;
  max-width:calc(100vw - 20px);box-sizing:border-box;
  font:13px/1.5 -apple-system,BlinkMacSystemFont,'SF Pro Text','PingFang SC','Segoe UI','Microsoft YaHei',sans-serif;
  -webkit-font-smoothing:antialiased;
}
@media(prefers-color-scheme:dark){
  .mt-work[data-appearance-theme=system]{
    --mt-panel-rgb:28,28,31;
    --mt-ink:#F5F6F8;--mt-ink2:#E2E5EA;--mt-ink3:#C8CDD6;
    --mt-line:rgba(255,255,255,.11);--mt-hover:rgba(255,255,255,.07);
    --mt-accent:#82AAFF;--mt-on-accent:#191919;
    --mt-ok:#62C99A;--mt-warn:#DDB56A;--mt-err:#F08080;
    --mt-apple-blue:#0A84FF;--mt-apple-green:#30D158;--mt-apple-orange:#FF9F0A;--mt-apple-red:#FF453A;
    --mt-glass-hi:rgba(255,255,255,.13);
    --mt-glass-surface:rgba(44,44,48,.78);
    --mt-glass-dot:rgba(255,255,255,.075);
    color-scheme:dark;
    border-color:rgba(255,255,255,.13);
    box-shadow:inset 0 1px 0 var(--mt-glass-hi),0 2px 8px rgba(0,0,0,.32),0 22px 48px -18px rgba(0,0,0,.68);
  }
}
.mt-work[data-appearance-theme=dark]{
  --mt-panel-rgb:28,28,31;
  --mt-ink:#F5F6F8;--mt-ink2:#E2E5EA;--mt-ink3:#C8CDD6;
  --mt-line:rgba(255,255,255,.11);--mt-hover:rgba(255,255,255,.07);
  --mt-accent:#82AAFF;--mt-on-accent:#191919;
  --mt-ok:#62C99A;--mt-warn:#DDB56A;--mt-err:#F08080;
  --mt-apple-blue:#0A84FF;--mt-apple-green:#30D158;--mt-apple-orange:#FF9F0A;--mt-apple-red:#FF453A;
  --mt-glass-hi:rgba(255,255,255,.13);
  --mt-glass-surface:rgba(44,44,48,.78);
  --mt-glass-dot:rgba(255,255,255,.075);
  color-scheme:dark;
  border-color:rgba(255,255,255,.13);
  box-shadow:inset 0 1px 0 var(--mt-glass-hi),0 2px 8px rgba(0,0,0,.32),0 22px 48px -18px rgba(0,0,0,.68);
}
.mt-work *{box-sizing:border-box}
.mt-work>*{flex-shrink:0;min-width:0}
.mt-work button,.mt-work select,.mt-work textarea{font:inherit;color:inherit}
.mt-work button{cursor:pointer}
.mt-work button:disabled{cursor:default;opacity:.45}
.mt-work :focus-visible{outline:2px solid var(--mt-accent);outline-offset:1px}
.mt-num,.mt-work-count,.mt-record-time,.mt-tab-n,.mt-work-appearance output{font-variant-numeric:tabular-nums}
.mt-sr-only{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}

/* Header */
.mt-work-top{display:flex;align-items:center;gap:8px;padding:12px 12px 4px}
.mt-work-expand{display:flex;align-items:center;gap:8px;flex:1;min-width:0;padding:0;border:0;background:none;text-align:left}
.mt-work-logo{width:21px;height:21px;border-radius:6px;display:grid;place-items:center;flex:none;font-size:11px;font-weight:600;color:var(--mt-accent);background:color-mix(in srgb,var(--mt-accent) 12%,transparent)}
.mt-work-title{flex:1;min-width:0;font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mt-work-prog{display:inline-flex;align-items:center;gap:8px;flex:none}
.mt-work-meter{width:34px;height:3px;border-radius:2px;background:var(--mt-line);overflow:hidden;flex:none}
.mt-work-meter>i{display:block;height:100%;background:var(--mt-accent);transition:width 120ms var(--mt-ease)}
.mt-work[data-phase=completed] .mt-work-meter>i{background:var(--mt-ok)}
.mt-work-count{font-size:12px;color:var(--mt-ink2)}
.mt-work-chev{flex:none;font-size:11px;color:var(--mt-ink3);transition:color 120ms var(--mt-ease)}
.mt-work-expand:hover .mt-work-chev{color:var(--mt-ink)}

/* Status: dot + text, no pill background */
.mt-work-badge{display:inline-flex;align-items:center;gap:4px;flex:none;font-size:12px;font-weight:500;white-space:nowrap;color:var(--mt-ink2);transition:color 120ms var(--mt-ease)}
.mt-work-badge::before{content:'';width:6px;height:6px;border-radius:50%;background:currentColor;flex:none}
.mt-work-badge[data-status=pass],.mt-work-badge[data-status=accepted],.mt-work-badge[data-status=completed],.mt-work-badge[data-status=closed]{color:var(--mt-ok)}
.mt-work-badge[data-status=active],.mt-work-badge[data-status=running],.mt-work-badge[data-status=streaming],.mt-work-badge[data-status=executing],.mt-work-badge[data-status=responded]{color:var(--mt-accent)}
.mt-work-badge[data-status=reviewing],.mt-work-badge[data-status=reported],.mt-work-badge[data-status=awaiting-integration],.mt-work-badge[data-status=awaiting-approval],.mt-work-badge[data-status=rework],.mt-work-badge[data-status=paused],.mt-work-badge[data-status=open]{color:var(--mt-warn)}
.mt-work-badge[data-status=failed],.mt-work-badge[data-status=revise],.mt-work-badge[data-status=error],.mt-work-badge[data-status=rejected],.mt-work-badge[data-status=stopped]{color:var(--mt-err)}
.mt-work-badge[data-live='1']::before{animation:mtBreath 1.8s ease-in-out infinite}
@keyframes mtBreath{0%,100%{opacity:1}50%{opacity:.45}}

/* Sub-line */
.mt-work-next{display:flex;align-items:center;gap:8px;padding:0 12px 12px 41px;font-size:12px;color:var(--mt-ink2)}
.mt-work-next>span{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mt-icon-btn{width:24px;height:24px;display:inline-grid;place-items:center;flex:none;margin:-4px -4px -4px 0;padding:0;border:0;border-radius:6px;background:transparent;color:var(--mt-ink3);transition:color 120ms var(--mt-ease),background-color 120ms var(--mt-ease)}
.mt-icon-btn:hover{color:var(--mt-ink);background:var(--mt-hover)}
.mt-work-link{padding:0;border:0;background:none;font-size:12px;color:var(--mt-accent)}

/* Empty */
.mt-work-empty{margin:0;padding:0 12px 12px 41px;font-size:12px;color:var(--mt-ink2);overflow-wrap:anywhere}
.mt-work-body .mt-work-empty{padding:16px 0;text-align:center}
.mt-work-empty-tools{display:inline-flex;align-items:center;gap:4px;flex:none}
.mt-work-muted{font-size:12px;color:var(--mt-ink2)}
.mt-work-error{color:var(--mt-err);overflow-wrap:anywhere}

/* Tabs: text + 2px underline */
.mt-work-tabs{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 12px;border-top:1px solid var(--mt-line);border-bottom:1px solid var(--mt-line)}
.mt-work-tablist{display:flex;gap:16px;min-width:0;overflow-x:auto;scrollbar-width:none}
.mt-work-tablist::-webkit-scrollbar{display:none}
.mt-work-tabs [role=tab]{display:inline-flex;align-items:center;gap:4px;height:32px;margin-bottom:-1px;padding:0;border:0;border-bottom:2px solid transparent;background:none;font-size:13px;font-weight:500;color:var(--mt-ink2);white-space:nowrap;transition:color 120ms var(--mt-ease),border-color 120ms var(--mt-ease)}
.mt-work-tabs [role=tab]:hover{color:var(--mt-ink)}
.mt-work-tabs [role=tab].selected{color:var(--mt-ink);font-weight:600;border-bottom-color:var(--mt-accent)}
.mt-tab-n{font-size:11px;color:var(--mt-ink3)}
.mt-tab-n-warn{color:var(--mt-err);font-weight:600}
.mt-tab-dot{width:6px;height:6px;border-radius:50%;background:var(--mt-accent);animation:mtBreath 1.8s ease-in-out infinite}
.mt-work-picker{max-width:160px;min-width:0;padding:2px 6px;border:1px solid var(--mt-line);border-radius:6px;background:transparent;font-size:12px;color:var(--mt-ink);text-overflow:ellipsis}
.mt-work-picker option{background:rgb(var(--mt-panel-rgb));color:var(--mt-ink)}

/* Body */
.mt-work-body{flex:0 1 auto;min-height:0;max-height:min(40vh,340px);overflow:auto;overscroll-behavior:contain;padding:12px;scrollbar-width:thin;animation:mtFade 100ms var(--mt-ease)}
.mt-work-body:focus-visible{outline-offset:-2px}
.mt-work-body p{margin:4px 0;overflow-wrap:anywhere}
@keyframes mtFade{from{opacity:0}to{opacity:1}}

.mt-sec-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:0 0 9px}
.mt-sec-title{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;font-weight:600;letter-spacing:-.01em;color:var(--mt-ink2)}
.mt-sec-meta{margin-left:0;font-weight:400;color:var(--mt-ink3)}
/* macOS Segmented Control */
.mt-seg-mini{display:inline-flex;align-items:center;gap:2px;padding:2.5px;border:1px solid var(--mt-line);border-radius:9px;background:color-mix(in srgb,var(--mt-ink) 5%,transparent)}
.mt-seg-mini button{height:21px;padding:0 10px;border:0;border-radius:6.5px;background:transparent;font-size:11.5px;font-weight:500;color:var(--mt-ink3);transition:color 140ms var(--mt-ease),background-color 140ms var(--mt-ease),box-shadow 140ms var(--mt-ease)}
.mt-seg-mini button:hover{color:var(--mt-ink)}
.mt-seg-mini button.selected{color:var(--mt-ink);font-weight:600;background:var(--mt-glass-surface);box-shadow:inset 0 1px 0 var(--mt-glass-hi),0 1px 3px rgba(0,0,0,.16)}

/* Apple System Capsules & Pills */
.mt-pill{display:inline-flex;align-items:center;gap:4px;height:19px;padding:0 8px;border-radius:999px;font-size:11px;font-weight:500;line-height:1;border:1px solid var(--mt-line);background:color-mix(in srgb,var(--mt-ink) 4.5%,transparent);color:var(--mt-ink2);white-space:nowrap}
.mt-pill[data-rigor=strict]{border-color:color-mix(in srgb,var(--mt-apple-orange) 36%,transparent);background:color-mix(in srgb,var(--mt-apple-orange) 13%,transparent);color:var(--mt-apple-orange)}
.mt-pill[data-rigor=express]{border-color:color-mix(in srgb,var(--mt-apple-green) 36%,transparent);background:color-mix(in srgb,var(--mt-apple-green) 13%,transparent);color:var(--mt-apple-green)}
.mt-pill[data-rigor=standard]{border-color:color-mix(in srgb,var(--mt-apple-blue) 34%,transparent);background:color-mix(in srgb,var(--mt-apple-blue) 12%,transparent);color:var(--mt-apple-blue)}
.mt-chip-btn{display:inline-flex;align-items:center;gap:4px;height:25px;padding:0 11px;border:1px solid var(--mt-line);border-radius:999px;background:var(--mt-glass-surface);box-shadow:inset 0 1px 0 var(--mt-glass-hi),0 1px 2px rgba(0,0,0,.08);font-size:11.5px;font-weight:500;color:var(--mt-ink);transition:border-color 140ms var(--mt-ease),background-color 140ms var(--mt-ease),color 140ms var(--mt-ease),transform 140ms var(--mt-ease)}
.mt-chip-btn:hover:not(:disabled){border-color:color-mix(in srgb,var(--mt-apple-blue) 52%,transparent);background:color-mix(in srgb,var(--mt-apple-blue) 12%,var(--mt-glass-surface));color:var(--mt-apple-blue);transform:translateY(-.5px)}

/* Apple Frosted Notification Banners */
.mt-alerts{display:flex;flex-direction:column;gap:7px;margin:0 0 10px}
.mt-callout{display:flex;flex-direction:column;gap:6px;margin:0 0 8px;padding:8px 11px;border:1px solid color-mix(in srgb,var(--mt-apple-orange) 28%,transparent);border-radius:12px;background:color-mix(in srgb,var(--mt-apple-orange) 8%,transparent);box-shadow:inset 0 1px 0 var(--mt-glass-hi)}
.mt-alerts .mt-callout{margin:0}
.mt-callout-err{border-color:color-mix(in srgb,var(--mt-apple-red) 30%,transparent);background:color-mix(in srgb,var(--mt-apple-red) 8.5%,transparent)}
.mt-callout-row{display:flex;align-items:center;justify-content:space-between;gap:10px}
.mt-callout-text{flex:1;min-width:0;font-size:12px;line-height:1.45;color:var(--mt-ink)}
.mt-callout-actions{display:inline-flex;align-items:center;gap:6px;flex:none;flex-wrap:wrap}
.mt-btn-link{flex:none;padding:3px 10px;border:1px solid color-mix(in srgb,var(--mt-apple-blue) 34%,transparent);border-radius:999px;background:color-mix(in srgb,var(--mt-apple-blue) 12%,transparent);font-size:11.5px;font-weight:600;color:var(--mt-apple-blue);transition:background-color 140ms var(--mt-ease),border-color 140ms var(--mt-ease)}
.mt-btn-link:hover:not(:disabled){background:color-mix(in srgb,var(--mt-apple-blue) 20%,transparent);border-color:color-mix(in srgb,var(--mt-apple-blue) 55%,transparent)}

/* Apple Freeform / MindNode Organic Mind-Map Canvas */
.mt-mm-shell{display:flex;flex-direction:column;gap:0;min-width:0;max-width:100%;border:1px solid var(--mt-line);border-radius:12px;overflow:hidden;background:color-mix(in srgb,var(--mt-ink) 2.2%,transparent);box-shadow:inset 0 1px 0 var(--mt-glass-hi)}
.mt-mm-bar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 8px;padding:6px 10px;border-bottom:1px solid var(--mt-line);background:color-mix(in srgb,var(--mt-ink) 3%,transparent);font-size:11px;color:var(--mt-ink3)}
.mt-mm-legend{display:inline-flex;align-items:center;gap:9px;min-width:0;overflow:hidden;white-space:nowrap}
.mt-mm-legend-item{display:inline-flex;align-items:center;gap:4px}
.mt-mm-legend-dot{width:6.5px;height:6.5px;border-radius:50%;flex:none;background:var(--mt-ink3)}
.mt-mm-legend-dot[data-tone=ok]{background:var(--mt-apple-green);box-shadow:0 0 0 2.5px color-mix(in srgb,var(--mt-apple-green) 22%,transparent)}
.mt-mm-legend-dot[data-tone=live]{background:var(--mt-apple-blue);box-shadow:0 0 0 2.5px color-mix(in srgb,var(--mt-apple-blue) 22%,transparent)}
.mt-mm-legend-dot[data-tone=warn]{background:var(--mt-apple-orange);box-shadow:0 0 0 2.5px color-mix(in srgb,var(--mt-apple-orange) 22%,transparent)}
.mt-mm-tools{display:inline-flex;flex-wrap:wrap;align-items:center;gap:3px;flex:0 1 auto;max-width:100%;padding:2px;border-radius:999px;background:color-mix(in srgb,var(--mt-ink) 4.5%,transparent)}
.mt-mm-tool{height:20px;min-width:20px;padding:0 7px;border:0;border-radius:999px;background:transparent;font-size:11px;font-weight:500;color:var(--mt-ink2);transition:background-color 140ms var(--mt-ease),color 140ms var(--mt-ease),box-shadow 140ms var(--mt-ease)}
.mt-mm-tool:hover{color:var(--mt-ink);background:var(--mt-hover)}
.mt-mm-tool.active{color:var(--mt-apple-blue);background:var(--mt-glass-surface);box-shadow:inset 0 1px 0 var(--mt-glass-hi),0 1px 2px rgba(0,0,0,.12);font-weight:600}
.mt-mm-viewport{position:relative;overflow:auto;max-height:228px;padding:12px 10px;overscroll-behavior:contain;scrollbar-width:thin;background-image:radial-gradient(var(--mt-glass-dot) 1.15px,transparent 1.15px);background-size:18px 18px}
.mt-mm-stage{position:relative;transform-origin:0 0;transition:transform 160ms var(--mt-ease)}
.mt-mm-svg{position:absolute;inset:0;pointer-events:none;overflow:visible}
.mt-mm-edge{fill:none;stroke:color-mix(in srgb,var(--mt-ink3) 40%,transparent);stroke-linecap:round;transition:opacity 160ms var(--mt-ease),stroke 160ms var(--mt-ease)}
.mt-mm-edge[data-tone=ok]{stroke:color-mix(in srgb,var(--mt-apple-green) 78%,transparent)}
.mt-mm-edge[data-tone=live]{stroke:var(--mt-apple-blue);stroke-dasharray:6 4;animation:mtFlow 1.25s linear infinite}
.mt-mm-edge[data-tone=warn]{stroke:color-mix(in srgb,var(--mt-apple-orange) 86%,transparent)}
.mt-mm-edge[data-dim='1']{opacity:.18}
.mt-mm-edge[data-focus='1']{opacity:1}
.mt-mm-dot-end{fill:color-mix(in srgb,var(--mt-ink3) 56%,transparent);transition:opacity 160ms var(--mt-ease)}
.mt-mm-dot-end[data-tone=ok]{fill:var(--mt-apple-green)}
.mt-mm-dot-end[data-tone=live]{fill:var(--mt-apple-blue)}
.mt-mm-dot-end[data-tone=warn]{fill:var(--mt-apple-orange)}
.mt-mm-dot-end[data-dim='1']{opacity:.18}
/* MindNode / Freeform Squircle Nodes */
.mt-mm-node{position:absolute;display:flex;flex-direction:column;justify-content:center;gap:2px;padding:7px 11px;border:1px solid var(--mt-line);border-radius:13px;background:var(--mt-glass-surface);color:var(--mt-ink);text-align:left;box-shadow:inset 0 1px 0 var(--mt-glass-hi),0 2px 8px -3px rgba(0,0,0,.18);transition:border-color 160ms var(--mt-ease),box-shadow 160ms var(--mt-ease),opacity 160ms var(--mt-ease),transform 160ms var(--mt-ease)}
.mt-mm-node:hover{border-color:color-mix(in srgb,var(--mt-apple-blue) 56%,transparent);transform:translateY(-1.5px);box-shadow:inset 0 1px 0 var(--mt-glass-hi),0 8px 18px -8px rgba(0,0,0,.28)}
.mt-mm-node[data-dim='1']{opacity:.32}
.mt-mm-node[data-selected='1']{border-color:var(--mt-apple-blue);box-shadow:inset 0 1px 0 var(--mt-glass-hi),0 0 0 3px color-mix(in srgb,var(--mt-apple-blue) 28%,transparent),0 8px 20px -8px rgba(0,0,0,.30);transform:translateY(-1px)}
.mt-mm-root{border-color:color-mix(in srgb,var(--mt-apple-blue) 48%,var(--mt-line));border-radius:14px;background:linear-gradient(160deg,color-mix(in srgb,var(--mt-apple-blue) 16%,var(--mt-glass-surface)),var(--mt-glass-surface))}
.mt-mm-stage-node[data-tone=ok]{border-color:color-mix(in srgb,var(--mt-apple-green) 42%,var(--mt-line));background:linear-gradient(180deg,color-mix(in srgb,var(--mt-apple-green) 8%,var(--mt-glass-surface)),var(--mt-glass-surface))}
.mt-mm-stage-node[data-tone=live]{border-color:color-mix(in srgb,var(--mt-apple-blue) 52%,var(--mt-line));background:linear-gradient(180deg,color-mix(in srgb,var(--mt-apple-blue) 10%,var(--mt-glass-surface)),var(--mt-glass-surface))}
.mt-mm-stage-node[data-tone=warn]{border-color:color-mix(in srgb,var(--mt-apple-orange) 50%,var(--mt-line));background:linear-gradient(180deg,color-mix(in srgb,var(--mt-apple-orange) 9%,var(--mt-glass-surface)),var(--mt-glass-surface))}
.mt-mm-stage-node[data-tone=wait]{border-color:var(--mt-line)}
.mt-mm-node-top{display:flex;align-items:center;gap:5px;font-size:10.5px;line-height:1.25;color:var(--mt-ink3);white-space:nowrap;overflow:hidden}
.mt-mm-node-id{font-weight:600;color:var(--mt-ink2)}
.mt-mm-node-stat{margin-left:auto;font-size:10px;font-weight:600;color:var(--mt-ink3)}
.mt-mm-node-stat[data-tone=ok]{color:var(--mt-apple-green)}
.mt-mm-node-stat[data-tone=live]{color:var(--mt-apple-blue)}
.mt-mm-node-stat[data-tone=warn]{color:var(--mt-apple-orange)}
.mt-mm-node-title{font-size:12px;font-weight:600;letter-spacing:-.012em;line-height:1.3;color:var(--mt-ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mt-mm-node-sub{font-size:10.5px;line-height:1.25;color:var(--mt-ink2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mt-mm-node-sub[data-err='1']{color:var(--mt-apple-red);font-weight:500}
.mt-mm-leaf{position:absolute;display:inline-flex;align-items:center;gap:4px;padding:2px 9px;border:1px solid var(--mt-line);border-radius:999px;background:var(--mt-glass-surface);box-shadow:inset 0 1px 0 var(--mt-glass-hi),0 1px 3px rgba(0,0,0,.10);font-size:10.5px;line-height:1.35;color:var(--mt-ink2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;transition:opacity 160ms var(--mt-ease),border-color 160ms var(--mt-ease)}
.mt-mm-leaf[data-tone=ok]{border-color:color-mix(in srgb,var(--mt-apple-green) 42%,transparent);color:var(--mt-apple-green)}
.mt-mm-leaf[data-tone=warn]{border-color:color-mix(in srgb,var(--mt-apple-orange) 46%,transparent);color:var(--mt-apple-orange)}
.mt-mm-leaf[data-tone=err]{border-color:color-mix(in srgb,var(--mt-apple-red) 48%,transparent);color:var(--mt-apple-red)}
.mt-mm-leaf[data-dim='1']{opacity:.26}

/* Apple Sheet-Style Node Inspector */
.mt-mm-inspector{padding:10px 12px;border-top:1px solid var(--mt-line);background:color-mix(in srgb,var(--mt-glass-surface) 92%,transparent);display:flex;flex-direction:column;gap:7px;animation:mtFade 120ms var(--mt-ease)}
.mt-mm-insp-head{display:flex;align-items:center;gap:7px;min-width:0}
.mt-mm-insp-title{font-size:12.5px;font-weight:600;letter-spacing:-.012em;color:var(--mt-ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1;min-width:0}
.mt-mm-insp-close{width:22px;height:22px;border:0;border-radius:999px;background:color-mix(in srgb,var(--mt-ink) 6%,transparent);color:var(--mt-ink2);display:inline-grid;place-items:center;flex:none;transition:background-color 140ms var(--mt-ease),color 140ms var(--mt-ease)}
.mt-mm-insp-close:hover{color:var(--mt-ink);background:color-mix(in srgb,var(--mt-ink) 12%,transparent)}
.mt-mm-insp-grid{display:flex;flex-wrap:wrap;gap:6px}
.mt-mm-insp-list{display:flex;flex-direction:column;gap:4px;font-size:11.5px;color:var(--mt-ink2)}
.mt-mm-insp-row{display:flex;align-items:baseline;gap:6px}
.mt-fold-actions{display:flex;flex-wrap:wrap;gap:7px;margin-bottom:8px}

/* Stage list: icon column + text column, no row cards, no pills */
.mt-stage-list{display:flex;flex-direction:column;gap:12px;margin:0;padding:0;list-style:none}
.mt-stage-row{display:flex;align-items:flex-start;gap:8px}
.mt-stage-icon{width:14px;height:14px;margin-top:2px;flex:none;display:grid;place-items:center;font-size:11px;font-weight:700;line-height:1;color:var(--mt-ink3);transition:color 120ms var(--mt-ease)}
.mt-stage-icon[data-tone=ok]{color:var(--mt-ok)}
.mt-stage-icon[data-tone=live]{color:var(--mt-accent)}
.mt-stage-icon[data-tone=warn]{color:var(--mt-warn)}
.mt-stage-main{flex:1;min-width:0}
.mt-stage-head{display:flex;align-items:baseline;gap:8px;min-width:0}
.mt-stage-title{font-size:13px;font-weight:500;overflow-wrap:anywhere}
.mt-stage-row[data-tone=wait] .mt-stage-title{color:var(--mt-ink2)}
.mt-tag{flex:none;font-size:11px;color:var(--mt-ink3)}
.mt-stage-attempt{flex:none;font-size:11px;color:var(--mt-warn)}
.mt-stage-sub{margin-top:2px;font-size:12px;color:var(--mt-ink2);overflow-wrap:anywhere}

/* Folds: separated by a hairline */
.mt-fold{margin-top:12px;border-top:1px solid var(--mt-line)}
.mt-fold>summary{display:flex;align-items:center;gap:8px;padding:8px 0 0;list-style:none;cursor:pointer;user-select:none;font-size:12px;font-weight:600;color:var(--mt-ink2)}
.mt-fold>summary::-webkit-details-marker{display:none}
.mt-fold>summary::after{content:'';width:6px;height:6px;margin-left:auto;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;opacity:.7;transform:rotate(-45deg);transition:transform 120ms var(--mt-ease)}
.mt-fold[open]>summary::after{transform:rotate(45deg)}
.mt-fold-body{padding:8px 0 0}
.mt-record .mt-fold{margin-top:8px;border-top:0}
.mt-record .mt-fold>summary{padding-top:0}

/* Criteria and proofs */
.mt-crit-list{display:flex;flex-direction:column;gap:8px}
.mt-crit-head{display:flex;align-items:baseline;gap:8px}
.mt-crit-mark{width:14px;flex:none;text-align:center;font-size:11px;color:var(--mt-ink3)}
.mt-crit-mark[data-done='1']{color:var(--mt-ok);font-weight:700}
.mt-crit-text{flex:1;min-width:0;font-size:12px;overflow-wrap:anywhere}
.mt-crit-proofs{display:flex;flex-direction:column;gap:4px;margin:4px 0 0 22px;padding-left:16px}
.mt-proof-chip{font-size:12px;color:var(--mt-ink2);overflow-wrap:anywhere}
.mt-proof-chip strong{font-weight:500;color:var(--mt-ink)}
.mt-proof-chip code{font-size:11px;color:var(--mt-ink3)}
.mt-proof-chip pre{margin:4px 0 0;padding-left:8px;border-left:2px solid var(--mt-line);white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.5 'Cascadia Mono',Consolas,'Microsoft YaHei',monospace;color:var(--mt-ink2)}

/* Records (agents / reviews / issues): whitespace + hairline */
.mt-work-records{display:flex;flex-direction:column}
.mt-record{min-width:0;padding:12px 0;border-top:1px solid var(--mt-line);overflow-wrap:anywhere}
.mt-record:first-child{padding-top:0;border-top:0}
.mt-record:last-child{padding-bottom:0}
.mt-record-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.mt-record-title{font-size:13px;font-weight:600}
.mt-record-time{margin-left:auto;font-size:11px;color:var(--mt-ink3)}
.mt-record-body{margin:4px 0 0;font-size:13px}
.mt-record-sub{margin:4px 0 0;font-size:12px;color:var(--mt-ink2)}
.mt-work-avatar{width:18px;height:18px;border-radius:6px;display:grid;place-items:center;flex:none;font-size:11px;font-weight:600;color:var(--mt-accent);background:color-mix(in srgb,var(--mt-accent) 12%,transparent)}
.mt-work-issue[data-status=closed]{opacity:.88}
.mt-issue-blocking{font-size:11px;font-weight:600;color:var(--mt-err)}
.mt-inline-action{margin-left:auto;padding:0;border:0;background:none;font-size:12px;color:var(--mt-ink3);transition:color 120ms var(--mt-ease)}
.mt-inline-action:hover:not(:disabled){color:var(--mt-err)}
.mt-close-editor{display:flex;flex-direction:column;gap:8px;margin-top:8px}
.mt-close-editor textarea,.mt-work-team-input textarea{width:100%;min-height:44px;resize:vertical;padding:4px 8px;border:1px solid var(--mt-line);border-radius:6px;background:transparent;outline:none;font-size:12px;line-height:1.5;color:var(--mt-ink);transition:border-color 120ms var(--mt-ease)}
.mt-close-editor textarea:focus,.mt-work-team-input textarea:focus{border-color:var(--mt-accent)}
.mt-close-actions{display:flex;justify-content:flex-end;gap:8px}
.mt-closed-toggle{margin-top:12px;padding:0;border:0;background:none;text-align:left;font-size:12px;color:var(--mt-ink3)}
.mt-closed-toggle:hover{color:var(--mt-ink)}
.mt-btn-text{height:28px;padding:0 8px;border:0;border-radius:6px;background:none;font-size:12px;color:var(--mt-ink2);transition:color 120ms var(--mt-ease),background-color 120ms var(--mt-ease)}
.mt-btn-text:hover:not(:disabled){color:var(--mt-ink);background:var(--mt-hover)}
.mt-btn-primary{height:28px;padding:0 12px;border:0;border-radius:6px;background:var(--mt-accent);font-size:12px;font-weight:600;color:var(--mt-on-accent)}

/* Output: no box, a neutral rule on the left */
.mt-stream{position:relative;margin-top:8px}
.mt-work-output{margin:0;max-height:150px;overflow:auto;padding:0 0 0 8px;border-left:2px solid var(--mt-line);white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.5 'Cascadia Mono',Consolas,'Microsoft YaHei',monospace;color:var(--mt-ink2);scrollbar-width:thin}
.mt-work-stream{max-height:190px}
.mt-stream-latest{position:absolute;right:8px;bottom:8px;height:24px;padding:0 8px;border:1px solid var(--mt-line);border-radius:6px;background:rgb(var(--mt-panel-rgb));font-size:12px;color:var(--mt-accent);box-shadow:0 2px 8px -2px rgba(0,0,0,.18)}
.mt-work-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.mt-work-events,.mt-work-stages{margin:4px 0;padding-left:16px}
.mt-work-events li,.mt-work-stages li{padding:2px 0;font-size:12px;color:var(--mt-ink2)}

/* Team */
.mt-work-team{display:grid;gap:8px;margin-top:12px;padding-top:12px;border-top:1px solid var(--mt-line);overflow-wrap:anywhere}
.mt-work-team .mt-fold{margin-top:0;border-top:0}
.mt-work-team .mt-fold>summary{padding-top:0}
.mt-work-team-input{display:grid;gap:8px}
.mt-work-team-input .mt-work-picker{width:100%;max-width:100%;padding:4px 8px}

/* DAG inside the calm panel */
.mt-work .mt-dag-scroll{max-height:180px;margin:0;padding:4px 2px}
.mt-work .mt-dag-node,.mt-work .mt-dag-node[data-tone]{gap:2px;padding:6px 8px;border:1px solid var(--mt-line);border-radius:6px;background:rgb(var(--mt-panel-rgb));box-shadow:none;color:var(--mt-ink)}
.mt-work .mt-dag-node:hover{transform:none;box-shadow:none}
.mt-work .mt-dag-node[data-tone=ok]{border-color:color-mix(in srgb,var(--mt-ok) 40%,transparent)}
.mt-work .mt-dag-node[data-tone=live]{border-color:color-mix(in srgb,var(--mt-accent) 55%,transparent)}
.mt-work .mt-dag-node[data-tone=warn]{border-color:color-mix(in srgb,var(--mt-warn) 55%,transparent)}
.mt-work .mt-dag-node[data-tone=wait]{opacity:.92}
.mt-work .mt-dag-name{font-size:12px;font-weight:600}
.mt-work .mt-dag-top{font-size:11px;color:var(--mt-ink2)}
.mt-work .mt-dag-edge,.mt-work .mt-dag-arrow{stroke:color-mix(in srgb,var(--mt-ink3) 55%,transparent)}
.mt-work .mt-dag-edge.done,.mt-work .mt-dag-arrow.done{stroke:var(--mt-ok)}
.mt-work .mt-dag-edge.live,.mt-work .mt-dag-arrow.live{stroke:var(--mt-accent)}
.mt-work .mt-dag-dot{background:var(--mt-ink3);box-shadow:none}
.mt-work .mt-dag-dot.ok{background:var(--mt-ok)}
.mt-work .mt-dag-dot.live{background:var(--mt-accent);box-shadow:none}
.mt-work .mt-dag-dot.warn{background:var(--mt-warn);box-shadow:none}

/* Footer: one primary, quiet secondaries */
.mt-work-footer{display:flex;flex-direction:column;gap:8px;padding:8px 12px;border-top:1px solid var(--mt-line)}
.mt-work-foot-row{display:flex;align-items:center;justify-content:space-between;gap:8px}
.mt-work-foot-left{display:inline-flex;align-items:center;gap:8px;min-width:0}
.mt-stale-notice{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;color:var(--mt-warn)}
.mt-work-controls{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:6px}
.mt-work-controls button{height:28px;padding:0 13px;border:0;border-radius:8px;background:transparent;font-size:12px;font-weight:500;color:var(--mt-ink);transition:background-color 140ms var(--mt-ease),color 140ms var(--mt-ease),transform 140ms var(--mt-ease)}
.mt-work-controls button:hover:not(:disabled){background:var(--mt-hover)}
.mt-work-controls button.mt-ctrl-primary{background:var(--mt-apple-blue);font-weight:600;color:#FFFFFF;box-shadow:inset 0 1px 0 rgba(255,255,255,.24),0 1px 3px rgba(0,122,255,.28)}
.mt-work-controls button.mt-ctrl-primary:hover:not(:disabled){background:color-mix(in srgb,var(--mt-apple-blue) 90%,#fff);transform:translateY(-.5px)}
.mt-work-controls button.mt-ctrl-subtle{color:var(--mt-ink3)}
.mt-work-controls button.mt-ctrl-subtle:hover:not(:disabled){background:color-mix(in srgb,var(--mt-apple-red) 10%,transparent);color:var(--mt-apple-red)}

/* Appearance: a section, not a card */
.mt-work-appearance-button{display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 6px;border:0;border-radius:6px;background:transparent;font-size:12px;color:var(--mt-ink3);transition:color 120ms var(--mt-ease),background-color 120ms var(--mt-ease)}
.mt-work-appearance-button:hover{color:var(--mt-ink);background:var(--mt-hover)}
.mt-work-appearance-button[aria-expanded=true]{color:var(--mt-accent)}
.mt-work-appearance{margin:0 12px;padding:12px 0;border-top:1px solid var(--mt-line);color:var(--mt-ink)}
.mt-work-appearance-title{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;font-size:12px;font-weight:600;color:var(--mt-ink2)}
.mt-work-appearance-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px 16px}
.mt-work-appearance label{display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--mt-ink2)}
.mt-work-appearance-head{display:flex;align-items:center;justify-content:space-between;gap:4px}
.mt-work-appearance-head output{font-weight:500;color:var(--mt-ink)}
.mt-work-appearance input[type=range]{width:100%;margin:4px 0;accent-color:var(--mt-accent);cursor:pointer}
.mt-work-appearance-pills{display:inline-flex;gap:12px}
.mt-work-appearance-pills button{padding:0;border:0;background:none;font-size:12px;color:var(--mt-ink3)}
.mt-work-appearance-pills button.selected{color:var(--mt-accent);font-weight:600}
.mt-work-appearance-actions{display:flex;justify-content:flex-end;gap:4px;margin-top:12px}
.mt-work-appearance-actions button{height:28px;padding:0 8px;border:0;border-radius:6px;background:none;font-size:12px;color:var(--mt-ink2)}
.mt-work-appearance-actions button:hover{color:var(--mt-ink);background:var(--mt-hover)}

/* Short viewport: the shell owns the only vertical scroll */
.mt-work[data-compact='1']{overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin}
.mt-work[data-compact='1'] .mt-work-body{max-height:none;overflow:visible}

/* v0.4: Undo archive banner, shift handoff, project lessons */
.mt-work-empty-card .mt-callout{margin:8px 12px 0}
.mt-lesson-row{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;padding:6px 0;border-bottom:1px solid var(--mt-line);font-size:12px;line-height:1.45;color:var(--mt-ink)}
.mt-lesson-row:last-child{border-bottom:0}
.mt-lesson-ops{display:inline-flex;align-items:center;gap:8px;flex:none}
.mt-handoff-cmd{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;border:1px solid var(--mt-line);border-radius:6px;background:var(--mt-subtle);font-size:12px;color:var(--mt-ink)}
.mt-handoff-cmd code{font-family:'Cascadia Mono',Consolas,monospace;font-size:11.5px;color:var(--mt-ink);overflow-wrap:anywhere}

/* Light motion */
@keyframes mtSheetIn{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}
@keyframes mtSheetOut{from{opacity:1}to{opacity:0}}
.mt-work[data-motion=opening]{animation:mtSheetIn 160ms var(--mt-ease)}
.mt-work[data-motion=closing]{animation:mtSheetOut 100ms var(--mt-ease) forwards}

@media(max-width:560px){
  .mt-work-next,.mt-work-empty{padding-left:12px}
  .mt-work-appearance-grid{grid-template-columns:1fr}
  .mt-work-foot-row{flex-wrap:wrap}
}
@media(prefers-reduced-motion:reduce){
  .mt-work,.mt-work *,.mt-work *::before,.mt-work *::after{animation:none!important;transition:none!important}
  [data-mentor-toggle]{transition:none}
}

/* v2.0 M4: Apple Mind-Map v2.0 Spatial Canvas, Semantic Zoom LOD, Direct Manipulation & Time-Travel Studio */
.mt-mm-viewport{cursor:grab;touch-action:none;user-select:none}
.mt-mm-viewport[data-panning='1']{cursor:grabbing}
.mt-mm-lod-pill{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border-radius:999px;font-size:10.5px;font-weight:600;background:color-mix(in srgb,var(--mt-accent) 12%,transparent);color:var(--mt-accent)}
.mt-mm-wave-label{position:absolute;top:2px;font-size:10px;font-weight:600;letter-spacing:.03em;text-transform:uppercase;color:var(--mt-ink3);opacity:.78;pointer-events:none;line-height:14px}
.mt-mm-shell[data-lod=macro] .mt-mm-node-sub,.mt-mm-shell[data-lod=macro] .mt-mm-node-id{display:none}
.mt-mm-shell[data-lod=macro] .mt-mm-stage-node{justify-content:center;padding:6px 10px}
.mt-mm-shell[data-lod=micro] .mt-mm-stage-node{overflow:visible}
.mt-mm-micro-chips{position:absolute;left:6px;right:6px;top:calc(100% + 2px);display:flex;flex-wrap:nowrap;gap:3px;pointer-events:none;z-index:3}
.mt-mm-micro-chip{font-size:9px;line-height:13px;padding:0 5px;border-radius:4px;border:1px solid var(--mt-line);background:rgb(var(--mt-panel-rgb));color:var(--mt-ink2);max-width:50%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;box-shadow:0 1px 3px rgba(0,0,0,.14)}
.mt-mm-stage-node[data-heat=high]{box-shadow:0 0 0 2px color-mix(in srgb,var(--mt-apple-orange) 42%,transparent),0 6px 16px -8px color-mix(in srgb,var(--mt-apple-orange) 50%,transparent)}
.mt-mm-stage-node[data-heat=mid]{box-shadow:0 0 0 1.5px color-mix(in srgb,var(--mt-apple-blue) 30%,transparent)}
.mt-mm-direct-bar{display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin-top:8px;padding-top:8px;border-top:1px solid var(--mt-line)}
.mt-mm-timeline{display:grid;gap:4px;margin-top:8px;padding:8px;border-radius:8px;background:color-mix(in srgb,var(--mt-ink) 3.5%,transparent);font-size:11.5px}
.mt-mm-timeline-row{display:flex;align-items:center;justify-content:space-between;gap:8px;color:var(--mt-ink2)}
.mt-mm-rewind-box{display:grid;gap:6px;margin-top:8px;padding:8px;border:1px solid var(--mt-line);border-radius:8px;background:var(--mt-glass-surface)}
.mt-mm-rewind-input{width:100%;padding:5px 8px;border:1px solid var(--mt-line);border-radius:6px;background:transparent;font-size:12px;color:var(--mt-ink)}
.mt-mm-waterfall{display:grid;gap:6px;margin-top:8px;padding:8px 10px;border-top:1px solid var(--mt-line);font-size:11.5px;color:var(--mt-ink2)}
.mt-mm-wf-stats{display:flex;flex-wrap:wrap;gap:10px;align-items:center}
.mt-mm-wf-bar{display:flex;height:6px;border-radius:3px;overflow:hidden;background:color-mix(in srgb,var(--mt-ink) 8%,transparent);gap:1px}
.mt-mm-wf-seg{height:100%;min-width:4px;background:var(--mt-apple-blue)}
.mt-mm-wf-seg[data-tone=ok]{background:var(--mt-apple-green)}
.mt-mm-wf-seg[data-tone=warn]{background:var(--mt-apple-orange)}
.mt-mm-wf-seg[data-tone=err]{background:var(--mt-apple-red)}
.mt-mm-next-chip{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border:1px solid color-mix(in srgb,var(--mt-accent) 28%,transparent);border-radius:999px;background:color-mix(in srgb,var(--mt-accent) 8%,transparent);font-size:11.5px;color:var(--mt-accent);transition:background-color 140ms var(--mt-ease)}
.mt-mm-next-chip:hover{background:color-mix(in srgb,var(--mt-accent) 16%,transparent)}

/* Composer focus view */
.mt-work.mt-focus,.mt-work.mt-work-empty-card{
  border-radius:16px;box-shadow:0 3px 12px rgba(0,0,0,.05);
}
.mt-focus .mt-work-top{padding:0 14px;gap:8px;min-height:46px}
.mt-focus .mt-work-expand{min-height:46px;gap:12px}
.mt-focus:has(.mt-focus-mark:is([data-tone=attention],[data-tone=error])) [aria-expanded=false]>.mt-work-title{white-space:normal;overflow-wrap:anywhere;line-height:1.4;padding:7px 0}
.mt-focus .mt-work-title{font-size:14px;letter-spacing:-.015em;font-weight:550}
.mt-focus-mark{display:inline-flex;align-items:center;justify-content:center;gap:2px;width:22px;height:22px;flex:none;color:var(--mt-ink2)}
.mt-focus-mark i{width:3px;border-radius:4px;background:currentColor;height:7px}
.mt-focus-mark i:nth-child(2){height:15px}
.mt-focus-mark i:nth-child(3){height:10px}
.mt-focus-mark[data-tone=attention],.mt-focus-lead[data-tone=attention] .mt-focus-label{color:var(--mt-warn)}
.mt-focus-mark[data-tone=error],.mt-focus-lead[data-tone=error] .mt-focus-label{color:var(--mt-err)}
.mt-focus .mt-work-count{font:500 12px/1.4 ui-monospace,Consolas,monospace;color:var(--mt-ink3);white-space:nowrap}
.mt-focus .mt-work-chev{width:7px;height:7px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;transform:rotate(45deg);margin:-3px 3px 0 2px}
.mt-focus [aria-expanded=true]>.mt-work-chev{transform:rotate(225deg);margin-top:3px}
.mt-focus .mt-work-tabs{padding:0 18px;gap:6px;border-top:0}
.mt-focus .mt-work-tabs [role=tab]{height:36px;font-size:12px}
.mt-focus .mt-work-tabs [role=tab].selected{border-bottom-color:var(--mt-ink)}
.mt-focus .mt-work-body{padding:0 18px 2px}
.mt-focus-lead{padding:16px 0}
.mt-focus .mt-focus-label{margin:0 0 6px;color:var(--mt-ink3);font-size:12px;font-weight:500}
.mt-focus-lead h3{font-size:clamp(19px,3.4vw,24px);font-weight:600;letter-spacing:-.035em;line-height:1.3;margin:0;overflow-wrap:anywhere;text-wrap:pretty}
.mt-focus .mt-focus-detail{font-size:13px;line-height:1.5;color:var(--mt-ink2);margin:7px 0 0}
.mt-focus-disclosure{border-top:1px solid var(--mt-line)}
.mt-focus-disclosure>summary,.mt-focus-secondary>summary{cursor:pointer;font-size:12px;font-weight:500;padding:9px 0;list-style-position:inside;color:var(--mt-ink2)}
.mt-focus-disclosure[open]>summary{margin-bottom:5px}
.mt-focus .mt-work-footer{padding:5px 16px}
.mt-focus .mt-work-controls{align-items:center;flex-wrap:wrap}
.mt-focus-secondary[open]{flex-basis:100%}
.mt-focus-secondary[open]>div{display:flex;gap:6px;flex-wrap:wrap;padding-bottom:6px}
.mt-focus .mt-focus-tools{display:flex;align-items:center;gap:12px}
.mt-focus .mt-work-appearance-button{font-size:12px}
.mt-focus .mt-work-foot-row{align-items:flex-start}
.mt-focus-tools{min-height:34px}
.mt-focus .mt-work-next{padding:0 18px 10px;overflow-wrap:anywhere}
.mt-focus .mt-work-next>span{white-space:normal}
.mt-focus .mt-focus-sr{position:absolute;width:1px;height:1px;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
@media(prefers-reduced-motion:reduce){.mt-focus *, .mt-focus *::before{animation:none!important;transition:none!important}}

/* Header toggle feedback */
[data-mentor-toggle]{transition:background-color 160ms ease,color 160ms ease,box-shadow 160ms ease}
[data-mentor-toggle][aria-expanded=true]{box-shadow:0 0 0 2px rgba(53,104,212,.12)}
`;

  function ensureStyle(targetNode) {
    if (typeof document === "undefined") return;
    const selector = 'style[data-plugin-css="' + STYLE_KEY + '"]';
    // v2.0 M0/M4 (B8): 适配 DSH v0.2.3 React 19 / Shadow DOM，优先注入到宿主容器 getRootNode()
    let rootContainer = null;
    try {
      const rootNode = targetNode && typeof targetNode.getRootNode === "function" ? targetNode.getRootNode() : null;
      // 仅对真正的 ShadowRoot / DocumentFragment (nodeType === 11) 注入，避免对游离元素节点错注样式
      if (rootNode && rootNode !== document && rootNode.nodeType === 11 && typeof rootNode.querySelector === "function" && typeof rootNode.appendChild === "function") {
        rootContainer = rootNode;
      }
    } catch {}
    const host = rootContainer || document.head || document.documentElement;
    const queryRoot = rootContainer || document;
    const existing = queryRoot.querySelector(selector);
    if (existing) {
      if (existing.textContent !== CSS + DASHBOARD_CSS) existing.textContent = CSS + DASHBOARD_CSS;
      return;
    }
    const el = document.createElement("style");
    el.setAttribute("data-plugin-css", STYLE_KEY);
    el.textContent = CSS + DASHBOARD_CSS;
    host.appendChild(el);
  }

  /* ================================================================== *
   * 取数：/api/mentor/state，404 回退 /mentor 通道
   * ================================================================== */

  /**
   * 归一化宿主返回：两条通道（fetch 注册表 / rpc）都返回
   *   { ok: true, value: <mentor 任务状态值> }
   * 而任务状态值本身就是 { taskId, revision, phase, criteria, stages, ... }，
   * **没有**再包一层 { task }。客户端两个消费者（状态条 / 面板）都按 { task } 取值，
   * 所以在取数出口统一补齐。
   *
   * 2026-11-03 修：此前直接假设 value.task，导致真机上
   *   - 状态条恒为 idle（拿不到 task 就 return null，界面上看不到任何东西）
   *   - 面板恒显示「点击刷新取数」
   * 而服务端 /api/mentor/state 其实已经返回了 phase=completed、revision=12 的任务。
   * 三种形状都接受：{task}、裸任务、null。
   */
