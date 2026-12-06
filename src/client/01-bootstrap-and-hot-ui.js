  const React = require("react");
  // 2026-11-08 修 R2b：原来是无保护顶层解构 `const { createPortal } = require("react-dom")`。
  // 宿主不提供 react-dom seed 时，这里会直接把整个 factory 抛掉、状态条与面板全挂，
  // 与文件头「拿不到就退化」的承诺不符（同文件 ui-primitives 一直是有 try/catch 的）。
  // 改成可降级：拿不到就原位渲染（不再挂到 body），至少保证状态条可见。
  let createPortal = null;
  try {
    ({ createPortal } = require("react-dom") || {});
  } catch {
    createPortal = null;
  }
  /** 有 createPortal 就挂到指定容器，没有就原位渲染——降级不崩 */
  const portalTo = (children, container) =>
    typeof createPortal === "function" ? createPortal(children, container) : children;

  /**
   * DSH 官方 UI 组件库。
   *
   * 旧督导插件（dsh-task-supervisor）就是用它：`Button`×25、`DisclosureRow`×4，
   * 外加 `Menu` / `Checkbox` / `Modal` / `Input` / `MarkdownText`，以及
   * `IconChevronDownOutlineRegular` / `IconChecklistOutlineRegular` 这些图标组件。
   *
   * 用它而不是自己画的好处：字体、图标字形、主题变量、可访问性全由宿主提供。
   * 之前 98 处裸 createElement + 自写 CSS，字符（·/×/箭头等）落在没有对应字形的
   * 字体上就会显示成方块 —— 使用者反馈的「乱码」大概率源于此。
   *
   * 拿不到就退化成 null，下面的代码走手写 fallback，不会崩。
   */
  let UI = null;
  try {
    UI = require("@deepseek-ai/dsh-client-ui-primitives") || null;
  } catch (e) {
    UI = null;
  }

  /* ================================================================== *
   * 面板开关：模块级共享，两个挂载点各自订阅
   * ================================================================== */

  const panelState = { open: false };

  /* ================================================================== *
   * 薄壳热更新：把「UI 长什么样」交给一个可热替换的模块
   *
   * 背景（真机实测，verification/loader-probe.md）：
   *   - window.__ModuleLoader__ 不支持重复注册（duplicate factory registration），
   *     所以插件没法靠它换掉自己；
   *   - 但页面允许 new Function、且没有 meta CSP。
   * 于是这里走另一条路：UI 组件由 hotUi.current 间接提供，外壳定期向
   * `POST /api/mentor/hot-ui` 拉源码 + sha256，变了就重新求值、换引用、通知重渲染。
   * 效果：改 lib/hot-ui.js 不用刷新页面、不丢输入。
   *
   * 兜底：拉取/求值/结构校验任一失败 → hotUi.current 置空并标记 degraded，
   * 组件自动退回内置实现，界面不会挂。
   * ================================================================== */
  const hotUi = {
    current: null, // { marker, ComposerBar, MentorToggle, MentorPanel }
    sha: null,
    degraded: false,
    error: null,
    listeners: new Set(),
  };

  const HOT_UI_URL = "/api/mentor/hot-ui";
  const HOT_UI_POLL_MS = 8000;
  const HOT_UI_REQUIRED = ["ComposerBar", "MentorToggle", "MentorPanel"];

  /**
   * 求值一份 hot-ui 源码。纯函数，便于单测。
   * @param {string} source 形如 `(React, deps) => ui` 的箭头函数表达式源码
   * @param {*} React React 运行时
   * @param {object} deps 内置实现 { ComposerBar, MentorToggle, MentorPanel }
   */
  function evalHotUi(source, React, deps) {
    if (typeof source !== "string" || !source.trim()) {
      throw new Error("hot-ui 源码为空");
    }
    // eslint-disable-next-line no-new-func
    const factory = new Function(
      "React",
      "deps",
      "return (" + source + ")(React, deps);",
    );
    const ui = factory(React, deps);
    if (!ui || typeof ui !== "object") {
      throw new Error("hot-ui 未返回对象");
    }
    for (const key of HOT_UI_REQUIRED) {
      if (typeof ui[key] !== "function") {
        throw new Error("hot-ui 缺少组件 " + key);
      }
    }
    return ui;
  }

  function emitHotUi() {
    for (const fn of Array.from(hotUi.listeners)) {
      try {
        fn();
      } catch {}
    }
  }

  /**
   * 拉一次远端 UI 模块；sha 没变就什么都不做（避免无谓重渲染）。
   * @returns {Promise<boolean>} 是否发生了替换
   */
  async function refreshHotUi() {
    try {
      const r = await fetch(HOT_UI_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        cache: "no-store",
        body: JSON.stringify({
          type: "client-request",
          rpcId: "hot-ui-" + Math.random().toString(36).slice(2),
        }),
      });
      if (!r || !r.ok) throw new Error("HTTP " + (r && r.status));
      const envelope = await r.json();
      const result = envelope && envelope.result;
      if (!result || !result.ok) {
        throw new Error(
          (result && result.error && result.error.message) || "hot-ui 拉取失败",
        );
      }
      const value = result.value || {};
      if (value.sha256 && value.sha256 === hotUi.sha) return false;
      const ui = evalHotUi(value.source, React, {
        ComposerBar,
        MentorToggle,
        MentorPanel,
      });
      hotUi.current = ui;
      hotUi.sha = value.sha256 || null;
      hotUi.degraded = false;
      hotUi.error = null;
      emitHotUi();
      return true;
    } catch (err) {
      // 兜底：任何失败都退回内置 UI，并留下降级标记
      hotUi.degraded = true;
      hotUi.error = String((err && err.message) ?? err);
      hotUi.current = null;
      hotUi.sha = null;
      emitHotUi();
      return false;
    }
  }

  /** 订阅 hot-ui 变化的钩子 */
  function useHotUi() {
    const [, force] = React.useState(0);
    React.useEffect(() => {
      const fn = () => force((v) => v + 1);
      hotUi.listeners.add(fn);
      return () => hotUi.listeners.delete(fn);
    }, []);
    return hotUi.current;
  }

  /* ==================================================================
   * 版本自检：把「这个页面现在加载的是哪一版插件」变成可见读数
   *
   * 为什么需要（2026-11-03）：桌面实例 19387 不暴露 CDP、launch token 是进程内
   * 随机会话值不落盘、ego 浏览器又是独立 profile，于是工具侧**读不到**桌面页面
   * 的 DOM —— 也就答不了「用户屏幕上是新版还是旧版」。以前只能反复让用户
   * 重启/刷新去试，这正是旧会话里「卡住」的成因。
   *
   * 做法：页面自己 POST /api/mentor/selfcheck 拿读数，渲染成
   *   plugin 7f1d6d7e8440 · ui:v1
   * 用户一眼就能回报数字；隔离实例也能直接对 DOM 断言。
   *
   * 取数失败只降级成 `plugin unknown`，绝不抛错、绝不吃掉状态条本身。
   * ================================================================== */
  const SELF_CHECK_URL = "/api/mentor/selfcheck";
  const SELF_CHECK_POLL_MS = 30000;
  const selfCheck = {
    clientSha: null,
    marker: null,
    startedAt: null,
    error: null,
    at: 0,
  };
  const selfCheckListeners = new Set();

  function emitSelfCheck() {
    for (const fn of Array.from(selfCheckListeners)) {
      try {
        fn();
      } catch {}
    }
  }

  async function refreshSelfCheck() {
    try {
      const r = await fetch(SELF_CHECK_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        cache: "no-store",
        body: JSON.stringify({
          type: "client-request",
          rpcId: "selfcheck-" + Math.random().toString(36).slice(2),
          // s3：把 client 侧挂载结果一起报上去，让 agent 读落盘文件就能判定
          // 「右侧栏 tab 挂上了没 / 开过没」，不用靠人眼或浏览器。
          diag:
            typeof globalThis !== "undefined" && globalThis.__mtDiag
              ? globalThis.__mtDiag
              : null,
        }),
      });
      if (!r || !r.ok) throw new Error("HTTP " + (r && r.status));
      const envelope = await r.json();
      const result = envelope && envelope.result;
      if (!result || !result.ok) {
        throw new Error(
          (result && result.error && result.error.message) || "selfcheck 取数失败",
        );
      }
      const v = result.value || {};
      selfCheck.clientSha =
        typeof v.clientSha === "string" && v.clientSha !== "unknown"
          ? v.clientSha
          : null;
      selfCheck.marker = typeof v.hotUiMarker === "string" ? v.hotUiMarker : null;
      selfCheck.startedAt = v.startedAt || null;
      selfCheck.error = null;
    } catch (err) {
      // 降级：读数不可用，但状态条本身必须还在
      selfCheck.clientSha = null;
      selfCheck.marker = null;
      selfCheck.error = String((err && err.message) ?? err);
    }
    selfCheck.at = Date.now();
    emitSelfCheck();
  }

  function useSelfCheck() {
    const [, force] = React.useState(0);
    React.useEffect(() => {
      const fn = () => force((v) => v + 1);
      selfCheckListeners.add(fn);
      return () => selfCheckListeners.delete(fn);
    }, []);
    return selfCheck;
  }

  /** 版本角标：`plugin 7f1d6d7e · ui:v1`；取数失败降级 `plugin unknown` */
  function VersionChip() {
    const v = useSelfCheck();
    let text;
    if (v.error) text = "plugin unknown";
    else if (v.clientSha) {
      text = "plugin " + v.clientSha.slice(0, 8) + (v.marker ? " · ui:" + v.marker : "");
    } else {
      text = "plugin …";
    }
    return React.createElement(
      "span",
      {
        className: "mt-chip mt-chip-ver",
        key: "ver",
        title:
          "plugin 段 = 服务端当前 client.js 的 sha256 前 8 位（磁盘内容，不是页面已运行副本的证明）；" +
          "ui: 段 = 热替换 UI 模块的 MARKER。" +
          "能看见本角标本身，说明该页面已加载含自检的 client 版本。" +
          (v.error ? "（取数失败：" + v.error + "）" : ""),
      },
      text,
    );
  }

  /** 启动自检轮询：加载后 600ms 取一次，其后每 30s 一次 */
  function startSelfCheck() {
    let stopped = false;
    const kick = setTimeout(() => {
      if (!stopped) refreshSelfCheck();
    }, 600);
    const interval = setInterval(() => {
      if (!stopped) refreshSelfCheck();
    }, SELF_CHECK_POLL_MS);
    return () => {
      stopped = true;
      clearTimeout(kick);
      clearInterval(interval);
    };
  }

  /**
   * 生成一个「优先用热模块、失败回退内置」的组件。
   * @param {"ComposerBar"|"MentorToggle"|"MentorPanel"} name
   * @param {Function} fallback 内置实现
   */
  function makeHotSlot(name, fallback) {
    return function HotSlot(props) {
      const ui = useHotUi();
      const Comp = (ui && typeof ui[name] === "function" ? ui[name] : null) || fallback;
      return React.createElement(Comp, props);
    };
  }

  /** 启动热 UI 拉取：周期轮询 + 切回窗口/聚焦即刻拉 */
  function startHotUi() {
    let stopped = false;
    let last = 0;
    const trigger = () => {
      const now = Date.now();
      if (now - last < 1500) return; // 1.5s 节流
      last = now;
      if (!stopped) refreshHotUi();
    };
    const onVisibility = () => {
      try {
        if (document.visibilityState === "visible") trigger();
      } catch {}
    };
    try {
      document.addEventListener("visibilitychange", onVisibility);
      window.addEventListener("focus", trigger);
    } catch {}
    const kick = setTimeout(trigger, 300);
    const interval = setInterval(trigger, HOT_UI_POLL_MS);
    return () => {
      stopped = true;
      clearTimeout(kick);
      clearInterval(interval);
      try {
        document.removeEventListener("visibilitychange", onVisibility);
        window.removeEventListener("focus", trigger);
      } catch {}
    };
  }
  /** 自更新轮询的 dispose（页面生命周期内不主动释放） */
  let updaterDispose = null;
  /** 热 UI 拉取的 dispose */
  let hotUiDispose = null;
  /** 版本自检轮询的 dispose */
  let selfCheckDispose = null;
  /** 实时状态轮询与插槽注册的 dispose（重入 apply 时先释放，防监听器与插槽泄漏） */
  let liveDispose = null;
  const slotDisposers = [];
  const listeners = new Set();

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function setOpen(next) {
    if (panelState.open === next) return;
    panelState.open = next;
    // s3 L2：打开面板时触发宿主 openTab（若宿主提供），并记 openTabCalled
    if (next === true) {
      try {
        if (typeof globalThis.__mtOpenTab === "function") globalThis.__mtOpenTab();
      } catch {}
    }
    for (const fn of Array.from(listeners)) {
      try { fn(); } catch {}
    }
  }

  /** apply 时的 ctx，供组件按需取 connection */
  let pluginCtx = null;

  /* ================================================================== *
   * 样式：闭包内注入 <style>，data 属性防重
   * ================================================================== */

