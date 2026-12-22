/**
 * P2-10 界面测试：真实浏览器 E2E。
 *
 * 与 test/b1-regression.test.mjs 的 B1-13/14/15 不同，这里不截源码、不模拟 DOM：
 *   1. 用真实 Chrome（--headless=new + CDP）打开本地 harness 页面；
 *   2. harness 按宿主契约加载 react / react-dom UMD 与 lib/client.js，
 *      通过 window.__ModuleLoader__.load 拿到 factory，再注入宿主 seed 模块执行；
 *   3. 用真实 react-dom createRoot 渲染 lib/client.js 导出的真实组件；
 *   4. 用真实 DOM click / 布局 / clipboard 断言：
 *      - 引用按钮真实调用 quoteTextToComposer（唯一可见输入框写入，否则走剪贴板）；
 *      - 切页按钮真实走 setTab（先关外观设置，再切 tab）；
 *      - autoZoom 在真实视口下测量并取两轴最小值。
 *
 * 前置：node_modules 下存在 react@18.3.1 / react-dom@18.3.1（package.json devDependencies）。
 * Chrome 不可用或依赖缺失时测试直接失败，不会 skip。
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REACT_UMD = path.join(REPO_ROOT, "node_modules", "react", "umd", "react.development.js");
const REACT_DOM_UMD = path.join(REPO_ROOT, "node_modules", "react-dom", "umd", "react-dom.development.js");
const CLIENT_BUNDLE = path.join(REPO_ROOT, "lib", "client.js");
const HARDCODED_CHROME_CANDIDATES = [
  "C:\\Users\\Administrator\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function resolveChromeExecutable(env = process.env, candidates = HARDCODED_CHROME_CANDIDATES) {
  const envChromePath = typeof env?.CHROME_PATH === "string" ? env.CHROME_PATH.trim() : "";
  const ordered = [
    ...(envChromePath ? [envChromePath] : []),
    ...(Array.isArray(candidates) ? candidates : []),
  ].filter((candidate) => typeof candidate === "string" && candidate.trim());
  for (const candidate of ordered) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    "找不到 Chrome 可执行文件，无法运行真实浏览器 E2E。候选路径：" +
      (ordered.length ? ordered.join(", ") : "(无)") +
      "（可用 CHROME_PATH 指定）",
  );
}

function findChrome() {
  return resolveChromeExecutable(process.env, HARDCODED_CHROME_CANDIDATES);
}

test("E2E-00 Chrome 路径解析：有效 CHROME_PATH 优先于硬编码候选，无效且无候选显式抛错", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-mentor-chrome-resolve-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const envChrome = path.join(tmp, "env-chrome.exe");
  const fallbackChrome = path.join(tmp, "fallback-chrome.exe");
  fs.writeFileSync(envChrome, "");
  fs.writeFileSync(fallbackChrome, "");

  assert.equal(
    resolveChromeExecutable({ CHROME_PATH: envChrome }, [fallbackChrome]),
    envChrome,
    "有效 CHROME_PATH 应优先于硬编码候选",
  );
  assert.equal(
    resolveChromeExecutable({}, [path.join(tmp, "missing-chrome.exe"), fallbackChrome]),
    fallbackChrome,
    "无 CHROME_PATH 时应回退到首个存在的候选",
  );
  assert.throws(
    () => resolveChromeExecutable({ CHROME_PATH: path.join(tmp, "missing-env-chrome.exe") }, []),
    (err) => err instanceof Error && /找不到 Chrome 可执行文件/.test(err.message),
    "CHROME_PATH 无效且无可用候选时必须抛错，不能 skip / return null",
  );
});

function baseTask(overrides = {}) {
  return {
    taskId: "e2e-task",
    id: "e2e-task",
    objective: "E2E 真实渲染验证",
    phase: "active",
    enabled: true,
    revision: 1,
    stages: [{ id: "s1", title: "阶段一", criterionIds: [] }],
    criteria: [],
    nodeRuns: [],
    findings: [],
    participants: [],
    ...overrides,
  };
}

function zoomTask() {
  const stages = [];
  for (let i = 0; i < 6; i++) stages.push({ id: `p${i}`, title: `并行${i}` });
  for (let i = 0; i < 8; i++) {
    stages.push({ id: `c${i}`, title: `链${i}`, ...(i ? { dependsOn: [`c${i - 1}`] } : {}) });
  }
  return baseTask({ taskId: "e2e-zoom", id: "e2e-zoom", objective: "视口测量", stages });
}

const HARNESS_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>dsh-mentor client E2E harness</title>
<style>
  html, body { margin: 0; padding: 0; }
  #app { width: 1200px; }
  #mind-root { width: 1200px; }
</style>
</head>
<body>
<div id="app">
  <div data-composer-seat id="seat" style="width:720px;margin:20px auto">
    <div id="slot-root"></div>
    <div data-composer-card style="width:640px;height:140px">
      <textarea id="composer-ta">draft</textarea>
    </div>
  </div>
  <div id="mind-root"></div>
</div>
<script>
  try { localStorage.clear(); } catch {}
  window.__ModuleLoader__ = {
    registrations: [],
    load(def) { this.registrations.push(def); window.__mentorBundle = def; },
  };
  window.__errors = [];
  window.addEventListener("error", (event) => {
    window.__errors.push(String((event && event.message) || (event && event.error) || event));
  });
</script>
<script src="/react.js"></script>
<script src="/react-dom.js"></script>
<script src="/client.js"></script>
<script>
  (function () {
    var def = window.__mentorBundle;
    var hostModules = { react: window.React, "react-dom": window.ReactDOM };
    try {
      if (!def || typeof def.factory !== "function") throw new Error("window.__ModuleLoader__.load 没有收到 factory");
      window.__mentorModule = def.factory(function (id) {
        if (Object.prototype.hasOwnProperty.call(hostModules, id)) return hostModules[id];
        throw new Error("host did not provide module: " + id);
      });
      window.__bootErr = null;
    } catch (err) {
      window.__mentorModule = null;
      window.__bootErr = String((err && err.stack) || err);
    }
    window.__mentorReady = true;
  })();
</script>
</body>
</html>
`;

class PageDriver {
  constructor(ws, baseUrl) {
    this.ws = ws;
    this.baseUrl = baseUrl;
    this.seq = 0;
    this.pending = new Map();
    this.consoleErrors = [];
    this.pageExceptions = [];
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
        this.consoleErrors.push(msg.params.args.map((arg) => arg.value ?? arg.description ?? "").join(" "));
      }
      if (msg.method === "Runtime.exceptionThrown") {
        const d = msg.params.exceptionDetails;
        this.pageExceptions.push(`${d.text} ${d.exception?.description ?? ""}`);
      }
    });
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async evaluate(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new Error(`page evaluate 失败：${d.text} ${d.exception?.description ?? ""}`);
    }
    return res.result.value;
  }

  async waitFor(expression, { timeout = 8000, interval = 50, label = expression } = {}) {
    const deadline = Date.now() + timeout;
    let lastError = null;
    for (;;) {
      try {
        const value = await this.evaluate(expression);
        if (value) return value;
      } catch (err) {
        lastError = err;
      }
      if (Date.now() >= deadline) {
        throw new Error(`waitFor 超时（${timeout}ms）：${label}${lastError ? `；最后错误：${lastError.message}` : ""}`);
      }
      await sleep(interval);
    }
  }

  async navigate() {
    await this.send("Page.navigate", { url: `${this.baseUrl}/?e2e=${Date.now()}` });
    await this.waitFor("document.readyState === 'complete' && window.__mentorReady === true", {
      label: "harness 页面加载",
      timeout: 15000,
    });
    // 每次导航后重新开启焦点仿真：剪贴板写入要求文档处于聚焦状态。
    await this.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    const boot = JSON.parse(
      await this.evaluate(
        "JSON.stringify({ bootErr: window.__bootErr, load: document.documentElement.getAttribute('data-mt-load'), bundleId: window.__mentorBundle && window.__mentorBundle.id, registrations: window.__ModuleLoader__.registrations.length })",
      ),
    );
    if (boot.bootErr) throw new Error(`lib/client.js factory 执行失败：${boot.bootErr}`);
    return boot;
  }

  assertNoPageErrors() {
    assert.deepEqual(this.consoleErrors, [], "页面不应有 console.error");
    assert.deepEqual(this.pageExceptions, [], "页面不应有未捕获异常");
  }
}

let shared = null;

async function ensureBrowser() {
  if (shared) return shared;

  const chromePath = findChrome();
  if (!fs.existsSync(REACT_UMD) || !fs.existsSync(REACT_DOM_UMD)) {
    throw new Error(
      "缺少 react/react-dom UMD 文件，无法渲染真实组件。请先在仓库根目录安装 devDependencies（或 node_modules 中放入 react/react-dom 18.3.1）。" +
        `\n期望文件：${REACT_UMD}\n期望文件：${REACT_DOM_UMD}`,
    );
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const send = (body, type, status = 200) => {
      res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
      res.end(body);
    };
    try {
      if (url.pathname === "/") return send(HARNESS_HTML, "text/html; charset=utf-8");
      if (url.pathname === "/react.js") return send(fs.readFileSync(REACT_UMD), "text/javascript; charset=utf-8");
      if (url.pathname === "/react-dom.js") return send(fs.readFileSync(REACT_DOM_UMD), "text/javascript; charset=utf-8");
      if (url.pathname === "/client.js") return send(fs.readFileSync(CLIENT_BUNDLE), "text/javascript; charset=utf-8");
      // 组件自检/热更新/轮询会请求这些宿主接口；harness 里统一 404，让组件走内置降级分支。
      req.resume();
      return send("not found", "text/plain", 404);
    } catch (err) {
      return send(String(err && err.stack), "text/plain", 500);
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-mentor-e2e-"));
  const chromeProc = spawn(
    chromePath,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--window-size=1400,900",
      `--user-data-dir=${profileDir}`,
      "--remote-debugging-port=0",
      "--remote-allow-origins=*",
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );

  let chromeLog = "";
  let spawnError = null;
  chromeProc.on("error", (err) => {
    spawnError = err;
  });
  chromeProc.stderr.on("data", (chunk) => {
    chromeLog += chunk.toString();
  });
  chromeProc.stdout.on("data", (chunk) => {
    chromeLog += chunk.toString();
  });

  let cdpPort = null;
  const devtoolsDeadline = Date.now() + 15000;
  while (Date.now() < devtoolsDeadline) {
    if (spawnError) break;
    const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(chromeLog);
    if (match) {
      cdpPort = Number(match[1]);
      break;
    }
    await sleep(100);
  }
  if (spawnError || !cdpPort) {
    try {
      chromeProc.kill();
    } catch {}
    server.close();
    throw new Error(
      `Chrome 启动失败（${chromePath}）：${spawnError ? spawnError.message : "未在 stderr 中看到 DevTools listening"}\n${chromeLog.slice(-2000)}`,
    );
  }

  let target = null;
  const targetDeadline = Date.now() + 15000;
  while (Date.now() < targetDeadline) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
      target = list.find((entry) => entry.type === "page");
      if (target) break;
    } catch {}
    await sleep(100);
  }
  if (!target) {
    try {
      chromeProc.kill();
    } catch {}
    server.close();
    throw new Error(`Chrome 已启动但没有 page target。\n${chromeLog.slice(-2000)}`);
  }

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("CDP WebSocket 连接超时")), 10000);
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.addEventListener("error", (event) => {
      clearTimeout(timer);
      reject(new Error(`CDP WebSocket 连接失败：${event.error?.message ?? "unknown"}`));
    });
  });

  const page = new PageDriver(ws, baseUrl);
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  // 真实剪贴板通道：给 harness 源授权，quote 的剪贴板分支才能被真实执行并读回。
  await page.send("Browser.grantPermissions", {
    permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
    origin: baseUrl,
  });

  shared = { server, baseUrl, chromePath, chromeProc, profileDir, ws, page };
  return shared;
}

test.after(async () => {
  if (!shared) return;
  const { server, chromeProc, profileDir, ws } = shared;
  shared = null;
  try {
    ws.close();
  } catch {}
  try {
    chromeProc.kill();
  } catch {}
  try {
    server.close();
  } catch {}
  await sleep(400);
  try {
    fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {}
});

const APPLY_AND_MOUNT_COMPOSER = (task) => `(() => {
  const M = window.__mentorModule;
  const task = ${JSON.stringify(task)};
  const regs = {};
  const calls = [];
  const slots = {
    inject(name, fn) { return fn(); },
    register(meta, component) { regs[meta.id] = component; return () => { delete regs[meta.id]; }; },
  };
  const connection = {
    rpc: {
      call: async (channel, method) => {
        calls.push(channel + " " + method);
        return { ok: true, value: { task, tasks: [task] } };
      },
    },
  };
  const ctx = {
    slots,
    get(name) {
      if (name === "slots") return slots;
      if (name === "connection") return connection;
      return undefined;
    },
  };
  const dispose = M.apply(ctx);
  window.__e2e = { task, regs, calls, slots, dispose };
  window.__reactRoot = ReactDOM.createRoot(document.getElementById("slot-root"));
  window.__reactRoot.render(React.createElement(regs["mentor-bar"]));
  return JSON.stringify({ regKeys: Object.keys(regs), applyAttr: document.documentElement.getAttribute("data-mt-apply") });
})()`;

const MOUNT_MINDMAP = (task) => `(() => {
  const T = window.__mentorModule.__test;
  const task = ${JSON.stringify(task)};
  window.__e2eTask = task;
  window.__reactRoot = ReactDOM.createRoot(document.getElementById("mind-root"));
  window.__reactRoot.render(React.createElement(T.MindMapView, { task }));
  return true;
})()`;

test("E2E-01 真实 react/react-dom 渲染 lib/client.js 的 ComposerBar（经 slots.register 挂载）", async () => {
  const { page } = await ensureBrowser();
  const boot = await page.navigate();
  assert.equal(boot.bundleId, "dsh-mentor/client", "lib/client.js 应通过 window.__ModuleLoader__.load 注册");
  assert.equal(boot.load, "1", "client 顶层应写入 data-mt-load");
  assert.equal(boot.registrations, 1, "应只注册一次 factory");

  const shape = JSON.parse(
    await page.evaluate(
      "JSON.stringify({ apply: typeof window.__mentorModule.apply, injectIsArray: Array.isArray(window.__mentorModule.inject), inject: window.__mentorModule.inject, testKeys: Object.keys(window.__mentorModule.__test).length })",
    ),
  );
  assert.equal(shape.apply, "function");
  assert.equal(shape.injectIsArray, true);
  assert.deepEqual(shape.inject, ["slots", "connection"]);
  assert.ok(shape.testKeys > 30, "真实模块应导出 __test 组件入口");

  const mounted = JSON.parse(await page.evaluate(APPLY_AND_MOUNT_COMPOSER(baseTask())));
  assert.deepEqual(mounted.regKeys.sort(), ["mentor-bar", "mentor-toggle"]);
  assert.equal(mounted.applyAttr, "1", "真实 apply(ctx) 应写入 data-mt-apply");

  await page.waitFor(
    `document.querySelectorAll('[role="tab"]').length === 4 && !!document.querySelector('.mt-work')`,
    { label: "ComposerBar 真实渲染出任务面板" },
  );

  const dom = JSON.parse(
    await page.evaluate(`JSON.stringify({
      portalInBody: !!document.querySelector("body > .mt-work"),
      slotAnchor: document.getElementById("slot-root").innerHTML.includes("data-mentor-anchor"),
      tabIds: [...document.querySelectorAll('[role="tab"]')].map((el) => el.id),
      selected: [...document.querySelectorAll('[role="tab"]')].filter((el) => el.getAttribute("aria-selected") === "true").map((el) => el.id),
      title: (document.querySelector('.mt-work-title') || {}).textContent || null,
      tabpanel: !!document.getElementById('mt-tabpanel'),
      liveTaskId: window.__mentorModule.__test.getLiveState().task?.taskId ?? null,
      errors: window.__errors,
    })`),
  );

  assert.equal(dom.portalInBody, true, "ComposerSurface 应通过 createPortal 把面板挂到 body");
  assert.equal(dom.slotAnchor, true, "slot-root 内应有 ComposerSurface 的 anchor 节点");
  assert.deepEqual(dom.tabIds, ["mt-tab-overview", "mt-tab-reviews", "mt-tab-issues", "mt-tab-agents"]);
  assert.deepEqual(dom.selected, ["mt-tab-overview"]);
  assert.equal(typeof dom.title, "string");
  assert.ok(dom.title.length > 0);
  assert.equal(dom.tabpanel, true);
  assert.equal(dom.liveTaskId, "e2e-task");
  assert.deepEqual(dom.errors, []);
  page.assertNoPageErrors();
});

test("E2E-02 引用按钮真实 click 调用 quoteTextToComposer（唯一可见输入框写入 / 否则剪贴板）", async () => {
  const { page } = await ensureBrowser();
  await page.navigate();
  await page.evaluate(MOUNT_MINDMAP(baseTask({ taskId: "e2e-quote", id: "e2e-quote", objective: "引用测试" })));
  await page.waitFor(
    `!!document.querySelector('[data-next-chip]') && !!document.querySelector('[data-composer-seat] textarea')`,
    { label: "MindMapView 渲染出下一步引用按钮" },
  );

  const command = await page.evaluate("window.__mentorModule.__test.suggestNextPromptChip(window.__e2eTask).command");
  assert.equal(typeof command, "string");
  assert.ok(command.length > 0);
  const chipLabel = await page.evaluate("document.querySelector('[data-next-chip]').textContent");
  assert.ok(chipLabel.includes("查看影响面与进度"), `下一步按钮文案应为真实渲染结果，实际：${chipLabel}`);

  const setClipboard = async (text) => {
    const result = await page.evaluate(
      `navigator.clipboard.writeText(${JSON.stringify(text)}).then(() => "ok", (err) => "ERR " + err.name + ": " + err.message)`,
    );
    assert.equal(result, "ok", "需要真实剪贴板写权限（Browser.grantPermissions + 焦点仿真）");
  };
  const readClipboard = () => page.evaluate("navigator.clipboard.readText()");
  const clickChip = () => page.evaluate("document.querySelector('[data-next-chip]').click()");
  const feedback = () => page.evaluate("(document.querySelector('.mt-mm-feedback') || {}).textContent || null");

  // 场景 1：恰好 1 个可见输入框 → 写入该输入框，不走剪贴板。
  await page.evaluate("document.getElementById('composer-ta').value = 'draft'");
  await setClipboard("sentinel-1");
  await clickChip();
  await page.waitFor(
    `document.getElementById('composer-ta').value === ${JSON.stringify(`draft\n${command}`)}`,
    { label: "唯一可见输入框被追加引用文本" },
  );
  await page.waitFor(`(document.querySelector('.mt-mm-feedback') || {}).textContent === '已填入下一步建议'`, {
    label: "composer 模式反馈提示",
  });
  assert.equal(await readClipboard(), "sentinel-1", "唯一输入框命中时不应写剪贴板");
  assert.equal(await feedback(), "已填入下一步建议");

  // 场景 2：1 个隐藏输入框 + 1 个可见输入框 → 隐藏的不计入候选，仍写入唯一可见输入框。
  await page.evaluate(`(() => {
    const hidden = document.createElement("textarea");
    hidden.id = "hidden-ta";
    hidden.style.display = "none";
    hidden.value = "hidden";
    document.querySelector("[data-composer-card]").appendChild(hidden);
    document.getElementById("composer-ta").value = "draft";
    return true;
  })()`);
  await setClipboard("sentinel-2");
  await clickChip();
  await page.waitFor(
    `document.getElementById('composer-ta').value === ${JSON.stringify(`draft\n${command}`)}`,
    { label: "隐藏输入框不计入候选，唯一可见输入框被追加" },
  );
  await page.waitFor(`(document.querySelector('.mt-mm-feedback') || {}).textContent === '已填入下一步建议'`, {
    label: "隐藏输入框场景的 composer 反馈",
  });
  assert.equal(await readClipboard(), "sentinel-2", "隐藏输入框存在时仍不应写剪贴板");
  assert.equal(await page.evaluate("document.getElementById('hidden-ta').value"), "hidden", "隐藏输入框不应被写入");

  // 场景 3：2 个可见输入框 → 不唯一，走剪贴板，两个输入框保持原值。
  await page.evaluate(`(() => {
    document.getElementById("hidden-ta").remove();
    const second = document.createElement("textarea");
    second.id = "second-ta";
    second.value = "two";
    document.querySelector("[data-composer-card]").appendChild(second);
    document.getElementById("composer-ta").value = "draft";
    return true;
  })()`);
  await setClipboard("sentinel-3");
  await clickChip();
  await page.waitFor(`(async () => (await navigator.clipboard.readText()) === ${JSON.stringify(command)})()`, {
    label: "两个可见输入框时走剪贴板写入",
  });
  await page.waitFor(`(document.querySelector('.mt-mm-feedback') || {}).textContent === '已复制到剪贴板'`, {
    label: "clipboard 模式反馈提示",
  });
  assert.equal(await page.evaluate("document.getElementById('composer-ta').value"), "draft");
  assert.equal(await page.evaluate("document.getElementById('second-ta').value"), "two");

  // 场景 4：0 个可见输入框 → 走剪贴板。
  await page.evaluate(`(() => {
    document.getElementById("second-ta").remove();
    document.getElementById("composer-ta").style.display = "none";
    return true;
  })()`);
  await setClipboard("sentinel-4");
  await clickChip();
  await page.waitFor(`(async () => (await navigator.clipboard.readText()) === ${JSON.stringify(command)})()`, {
    label: "零可见输入框时走剪贴板写入",
  });
  await page.waitFor(`(document.querySelector('.mt-mm-feedback') || {}).textContent === '已复制到剪贴板'`, {
    label: "零输入框场景的 clipboard 反馈",
  });
  assert.equal(await page.evaluate("document.getElementById('composer-ta').value"), "draft");
  assert.deepEqual(await page.evaluate("window.__errors"), []);
  page.assertNoPageErrors();
});

test("E2E-03 切页按钮真实 click 触发 setTab（先关外观设置，再切 tab）", async () => {
  const { page } = await ensureBrowser();
  await page.navigate();
  await page.evaluate(APPLY_AND_MOUNT_COMPOSER(baseTask()));
  await page.waitFor(`document.querySelectorAll('[role="tab"]').length === 4 && !!document.querySelector(".mt-work")`, {
    label: "ComposerBar 渲染出 tab 导航",
  });

  const snapshot = () =>
    page.evaluate(`JSON.stringify({
      appearanceOpen: !!document.querySelector(".mt-work-appearance"),
      appearanceExpanded: document.getElementById("mt-appearance-btn").getAttribute("aria-expanded"),
      selected: [...document.querySelectorAll('[role="tab"]')].filter((el) => el.getAttribute("aria-selected") === "true").map((el) => el.id),
      tabpanelLabel: document.getElementById("mt-tabpanel").getAttribute("aria-labelledby"),
      errors: window.__errors,
    })`);

  assert.equal(JSON.parse(await snapshot()).appearanceOpen, false);

  await page.evaluate('document.getElementById("mt-appearance-btn").click()');
  await page.waitFor('!!document.querySelector(".mt-work-appearance")', { label: "点击外观按钮后打开外观设置" });
  const opened = JSON.parse(await snapshot());
  assert.equal(opened.appearanceOpen, true);
  assert.equal(opened.appearanceExpanded, "true");
  assert.deepEqual(opened.selected, ["mt-tab-overview"], "打开外观设置不应切换 tab");

  // 真实点击切页按钮：如果它直接调 selectTab 而不走 setTab，外观设置不会关闭。
  await page.evaluate('document.getElementById("mt-tab-issues").click()');
  await page.waitFor('document.getElementById("mt-tab-issues").getAttribute("aria-selected") === "true"', {
    label: "切页按钮将 issues 设为选中",
  });
  await page.waitFor('!document.querySelector(".mt-work-appearance")', {
    label: "切页时关闭外观设置（setTab 先 setShowAppearance(false)）",
  });
  const switched = JSON.parse(await snapshot());
  assert.deepEqual(switched.selected, ["mt-tab-issues"]);
  assert.equal(switched.appearanceOpen, false, "切页必须走 setTab，先关外观再选 tab");
  assert.equal(switched.appearanceExpanded, "false");
  assert.equal(switched.tabpanelLabel, "mt-tab-issues");
  assert.deepEqual(switched.errors, []);

  // 再复验一次不同目标：overview → reviews。
  await page.evaluate('document.getElementById("mt-tab-overview").click()');
  await page.waitFor('document.getElementById("mt-tab-overview").getAttribute("aria-selected") === "true"');
  await page.evaluate('document.getElementById("mt-appearance-btn").click()');
  await page.waitFor('!!document.querySelector(".mt-work-appearance")');
  await page.evaluate('document.getElementById("mt-tab-reviews").click()');
  await page.waitFor('document.getElementById("mt-tab-reviews").getAttribute("aria-selected") === "true"');
  await page.waitFor('!document.querySelector(".mt-work-appearance")');
  const switched2 = JSON.parse(await snapshot());
  assert.deepEqual(switched2.selected, ["mt-tab-reviews"]);
  assert.equal(switched2.appearanceOpen, false);
  assert.equal(switched2.tabpanelLabel, "mt-tab-reviews");
  page.assertNoPageErrors();
});

const MEASURE_ZOOM = `(() => {
  const T = window.__mentorModule.__test;
  const task = window.__e2eTask;
  const layout = T.layoutMindMap(task, { showLeaves: false });
  const viewport = document.querySelector(".mt-mm-viewport");
  const canvas = document.querySelector(".mt-mm-canvas");
  if (!viewport || !canvas) return null;
  const rect = viewport.getBoundingClientRect();
  const cs = getComputedStyle(viewport);
  const paddingTop = parseFloat(cs.paddingTop);
  const paddingBottom = parseFloat(cs.paddingBottom);
  const maxHeight = parseFloat(cs.maxHeight);
  const viewWidth = viewport.clientWidth;
  const viewHeight = maxHeight - paddingTop - paddingBottom;
  const xZoom = Math.min(1, viewWidth > 40 ? (viewWidth - 22) / layout.width : 1);
  const yZoom = Math.min(1, viewHeight > 40 ? viewHeight / layout.height : 1);
  const expected = Math.min(1, xZoom, yZoom);
  const match = /^matrix\\(([^)]+)\\)$/.exec(canvas.style.transform || "");
  const matrix = match ? match[1].split(",").map(Number) : null;
  return {
    layout: { width: layout.width, height: layout.height },
    rect: { width: rect.width, height: rect.height },
    viewWidth,
    viewHeight,
    maxHeight,
    paddingTop,
    paddingBottom,
    xZoom,
    yZoom,
    expected,
    scale: matrix ? matrix[0] : null,
    matrix,
    lod: document.querySelector(".mt-mm-shell") ? document.querySelector(".mt-mm-shell").getAttribute("data-lod") : null,
  };
})()`;

const ZOOM_IN_SYNC = `((m) => !!m && m.scale !== null && Math.abs(m.scale - m.expected) < 0.002)((${MEASURE_ZOOM}))`;

test("E2E-04 autoZoom 在真实视口下真实测量并两轴取 min（含真实 resize 重测）", async () => {
  const { page } = await ensureBrowser();
  await page.navigate();
  const task = zoomTask();
  await page.evaluate(MOUNT_MINDMAP(task));
  await page.waitFor("!!document.querySelector('.mt-mm-viewport') && !!document.querySelector('.mt-mm-canvas')", {
    label: "MindMapView 渲染出真实视口与画布",
  });
  await page.waitFor(ZOOM_IN_SYNC, { label: "autoZoom 与真实视口测量一致（初始 1200px）" });

  const first = JSON.parse(await page.evaluate(`JSON.stringify((${MEASURE_ZOOM}))`));
  assert.ok(first.layout.width > 0 && first.layout.height > 0);
  assert.ok(first.rect.width > 0 && first.rect.height > 0, "getBoundingClientRect 必须给出真实视口盒子");
  assert.ok(Math.abs(first.rect.width - first.viewWidth) < 1, "视口无边框时 bounding rect 宽度应与 clientWidth 一致");
  assert.ok(first.rect.height <= first.maxHeight + 0.5, "真实布局下视口高度应受 maxHeight 约束");
  assert.ok(first.xZoom < 1 && first.yZoom < 1, "测试夹具应让两轴都产生缩放");
  assert.ok(first.yZoom < first.xZoom, "初始 1200px 下应由 Y 轴决定 autoZoom");
  assert.equal(first.expected, first.yZoom, "两轴取 min 时应选更小的 Y 轴");
  assert.ok(Math.abs(first.scale - first.yZoom) < 0.002, "真实渲染的 transform 缩放应等于 Y 轴比值");
  assert.ok(Math.abs(first.matrix[1]) < 1e-9 && Math.abs(first.matrix[2]) < 1e-9, "transform 应为纯缩放");
  assert.ok(Math.abs(first.matrix[3] - first.matrix[0]) < 1e-9, "两轴缩放应一致");

  // 真实改变视口宽度：ResizeObserver 触发重测，X 轴成为限制因素。
  await page.evaluate('document.getElementById("mind-root").style.width = "600px"');
  await page.waitFor('document.querySelector(".mt-mm-viewport").getBoundingClientRect().width < 700', {
    label: "浏览器布局真实收缩到 600px",
  });
  await page.waitFor(ZOOM_IN_SYNC, { label: "autoZoom 随真实 resize 重测（600px）" });

  const second = JSON.parse(await page.evaluate(`JSON.stringify((${MEASURE_ZOOM}))`));
  assert.ok(second.rect.width < first.rect.width, "真实视口宽度应随容器收缩");
  assert.ok(second.rect.height < first.rect.height, "真实视口高度应随缩放内容收缩（maxHeight 以内）");
  assert.ok(second.xZoom < second.yZoom, "600px 下应由 X 轴决定 autoZoom");
  assert.equal(second.expected, second.xZoom, "两轴取 min 时应选更小的 X 轴");
  assert.ok(Math.abs(second.scale - second.xZoom) < 0.002, "真实渲染的 transform 缩放应等于 X 轴比值");
  assert.ok(second.xZoom < first.xZoom, "容器变窄后 X 轴比值应下降");
  assert.ok(Math.abs(second.matrix[3] - second.matrix[0]) < 1e-9);
  assert.deepEqual(await page.evaluate("window.__errors"), []);
  page.assertNoPageErrors();
});
