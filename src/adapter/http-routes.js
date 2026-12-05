/**
 * dsh-mentor 适配层：面板 State/Command HTTP 端点、Hot-UI 路由、加载观测文件与隔离自检种子。
 */

import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createStateHandler } from "../rpc/state.js";
import { COMMAND_ACTIONS, dispatchCommand } from "../rpc/command.js";
import { atomicWriteJson } from "../persist/store.js";
import { runMentorCommand } from "../commands/channel.js";
import { setPhase } from "../runtime/phase-writer.js";
import { PHASES } from "../state/machine.js";
import { loadCreateUserMessage } from "../runtime/host-message.js";
import { runtimePayload } from "../runtime/activity.js";
import { listProjectLessons } from "../runtime/lessons.js";
import { defaultSessionIdOf } from "./review-queue.js";

/**
 * 真机回归专用：加载后**延迟**创建任务。
 *
 * 与 selfCheckOnLoad 的区别：selfCheck 在加载期立刻造任务并跑完整闭环，首屏
 * 就已经是 completed，看不到 idle 空态；seed 让页面先保持 idle，到点才建任务，
 * 再隔一段时间推进 revision —— 用来验证前端两件运行时行为：
 *   ① idle → 外部创建 → 一个轮询周期内自动切进度条（不需要刷新页面）
 *   ② 面板打开时随 revision 变化自动更新
 *
 * 同样只由隔离 profile 配置，生产环境必须保持关闭。
 */
export async function runSeedViaTools(built, opts) {
  const byName = new Map(built.map((b) => [b.name, b.tool]));
  const seedExec = {
    agent: {
      session: {
        id: `mentor-seed-${randomUUID().slice(0, 8)}`,
        header: { cwd: opts?.workspaceRoot || process.cwd() },
      },
    },
  };

  const step = async (label, toolName, args) => {
    const tool = byName.get(toolName);
    if (!tool) throw new Error(`seed: 工具未注册 ${toolName}`);
    const raw = await tool.execute(args ?? {}, seedExec);
    if (typeof raw !== "string") {
      throw new Error(`seed: ${toolName}.execute 应返回字符串，实际 ${typeof raw}`);
    }
    const out = JSON.parse(raw);
    process.stderr.write(
      `[dsh-mentor] seed ${label} t=${Date.now()} via ${toolName}.execute: ${JSON.stringify(out).slice(0, 240)}\n`,
    );
    if (!out?.ok) {
      throw new Error(`seed: ${label} 失败: ${out?.message || out?.code || "unknown"}`);
    }
    return out;
  };
  const sleep = (ms) => new Promise((r) => {
    const t = setTimeout(r, ms);
    t.unref?.();
  });

  await sleep(opts.createAfterMs);
  process.stderr.write(`[dsh-mentor] seed idle-window-over t=${Date.now()}\n`);
  await step("create", "mentor_task_create", {
    objective: "真机 seed：外部创建以验证自动切换",
    userMessageSeq: 0,
  });

  await sleep(opts.advanceAfterMs);
  await step("plan_submit", "mentor_plan_submit", {
    criteria: [{ id: "c1", text: "seed 验收项" }],
    stages: [{ id: "s1", criterionIds: ["c1"], dependsOn: [] }],
  });
}


/**
 * 加载期自检：把已注册工具的 execute 依次调用一遍，跑完整闭环。
 * 与上一版的区别（审查指出）：上一版直接调 HANDLERS，绕过了工具层，
 * 只能证明业务逻辑成立，不能证明「工具经 defineTool 注册后 execute 可执行」。
 * 这一版走 tool.execute(args, exec)，与宿主调用路径一致——包括参数 schema
 * 校验、结果序列化。
 *
 * 仍不等于「模型经工具协议调用」：这里没有模型，是由 apply() 主动驱动。
 */
export async function runSelfCheckViaTools(built, cfg) {
  const byName = new Map(built.map((b) => [b.name, b.tool]));

  // 2026-11-07 修 P1：0.2.0 起工具都要宿主会话身份（runAction 从 exec.agent.session.id
  // 取 sid），而旧自检传的是空 exec —— create 直接 "当前操作缺少宿主会话身份"，
  // 之后每一步都因为没任务而连锁失败；stage_report 还会先被 schema 挡住
  // （缺 evidenceRefs）。自检因此长期静默失效，只剩一条 FAILED 日志。
  // 现在给一个假会话身份，并且只验证到「计划提交 + 审查派发结果」为止：
  // 阶段上报与完成请求都依赖真实审查通过，加载期无法造出真 reviewer。
  const sessionId = "selfcheck-" + randomUUID();
  const exec = {
    agent: {
      session: { id: sessionId, header: { cwd: process.cwd() } },
      // 给一对占位 provider/model：spawnReviewer 需要一个「模型已配置」的判据，
      // 空 options 会直接降级成 reviewer-model-unconfigured，走不到 agents.create。
      options: { provider: "selfcheck-probe", model: "selfcheck-probe" },
    },
  };

  const step = async (label, toolName, args) => {
    const tool = byName.get(toolName);
    if (!tool) throw new Error(`selfcheck: 工具未注册 ${toolName}`);
    const raw = await tool.execute(args ?? {}, exec);
    if (typeof raw !== "string") {
      throw new Error(`selfcheck: ${toolName}.execute 应返回字符串，实际 ${typeof raw}`);
    }
    const out = JSON.parse(raw);
    process.stderr.write(
      `[dsh-mentor] selfcheck ${label} via ${toolName}.execute: ${JSON.stringify(out).slice(0, 600)}\n`,
    );
    return out;
  };

  const created = await step("create", "mentor_task_create", {
    objective: "加载期闭环自检（经注册工具）",
    userMessageSeq: 0,
  });
  const planned = await step("plan_submit", "mentor_plan_submit", {
    criteria: [{ id: "c1", text: "自检验收项" }],
    stages: [{ id: "s1", criterionIds: ["c1"], dependsOn: [] }],
  });
  const status = await step("status", "mentor_task_status", {});

  const hostMessage = await loadCreateUserMessage();
  const dispatch = planned.value?.reviewDispatch ?? null;

  // 派发结果与「派发之后"发生了什么」分开记录。
  // 2026-11-07 修：上一版把 ok 算成「三次工具调用成功」，即使 reviewDispatch
  // queued:false 也会 ok:true —— 等于把没派发出去说成通过。
  const postStatus = await step("status_after_dispatch", "mentor_task_status", {});
  const jobs = postStatus.value?.reviewJobs ?? [];
  const latestJob = jobs.at(-1) ?? null;

  const summary = {
    // ok 只表示「工具层链路 + 审查派发」这一段成立；不是验收结论
    ok: Boolean(created.ok && planned.ok && status.ok && dispatch && dispatch.queued === true),
    stage: {
      create: created.ok === true,
      plan_submit: planned.ok === true,
      status: status.ok === true,
      reviewDispatched: dispatch ? dispatch.queued === true : false,
      reviewDispatchReason: dispatch ? (dispatch.reason ?? null) : "no-dispatch-result",
    },
    phase: postStatus.value?.phase ?? null,
    toolCount: built.length,
    messageSource: hostMessage.source,
    resolvedFrom: hostMessage.resolvedFrom ?? null,
    reviewJob: latestJob ? { status: latestJob.status, error: latestJob.error ?? null } : null,
    // 明确写清这个自检证明不了什么，避免被当成整链路验收
    doesNotProve: [
      "独立审查已完成（reviewer 需要真实模型；加载期无法等待）",
      "阶段上报与并行派发跑通",
      "整体验收通过",
    ],
  };
  // stderr 在 ELECTRON_RUN_AS_NODE + 管道下会被截断，验收结果原子落盘才算可核对
  try {
    await atomicWriteJson(path.join(cfg?.stateDir || ".", "selfcheck-result.json"), summary);
  } catch (err) {
    process.stderr.write(`[dsh-mentor] selfcheck 结果落盘失败: ${String(err?.message ?? err)}\n`);
  }
  process.stderr.write(`[dsh-mentor] selfcheck FINAL: ${JSON.stringify(summary)}\n`);
}

/* ------------------------------------------------------------------ *
 * 面板取数端点（可选能力：connection 服务不可用时静默跳过）
 * ------------------------------------------------------------------ */

/** 已注册过端点的 connection 实例；cordis 的 inject fork 可能触发多次，需幂等 */
const wiredConnections = new WeakSet();

/**
 * 注册只读状态端点，供客户端面板取数。
 *
 * 报文与 Connection 的 unary RPC 通道同形：
 *   请求  { type: "client-request", rpcId, payload }
 *   响应  { type: "server-response", rpcId, result }   result = {ok,value} | {ok,error}
 *
 * 两条规则来自 Cordis 4 的实际行为（真机验证过一次失败）：
 *
 *   1. **fiber 只能看到自己 inject 过的服务**。插件的 `inject = ["tools"]` 不含
 *      connection，所以`ctx.get("connection")` 直接返回 undefined。要拿它必须用
 *      `ctx.inject(["connection"], cb)` 创建一个 fork，从回调参数里取——普通的
 *      `inject()` 调用会落到 next-step inbox，拿不到当前值。
 *   2. **优先 `connection.fetch.register`**：`rpc.handle` 通过 Connection 插件自己
 *      fiber 上的 owner.webServer 注册，而 DSH 挂载该行时不带 webServer，第三方插件的
 *      rpc.handle 会静默失效。没有 fetch 注册表时才回退。
 *
 * 注册失败只记日志、不抛——面板是可选能力，不能因此让插件整体不激活。
 *
 * @returns {string|null} 同步可确定时返回注册目标，走 inject fork 时返回 "inject-fork"
 */
export function registerStateEndpoint(ctx, store, disposers, { runAction, cfg } = {}) {
  // 首次同步尝试必须包 try：cordis fiber 访问未 inject 的服务会抛异常，
  // 面板只是可选能力，绝不能让它的失败冒泡成插件激活失败。
  try {
    if (tryRegisterRoutes(ctx, store, disposers, runAction, cfg)) {
      return "sync";
    }
  } catch (err) {
    process.stderr.write(
      `[dsh-mentor] 同步注册尝试失败（改用 inject fork）: ${String(
        (err && err.message) ?? err,
      )}\n`,
    );
  }

  // 无 cordis inject（普通宿主）：上面的同步尝试就是全部
  if (!ctx || typeof ctx.inject !== "function") {
    return null;
  }

  // Cordis 4：从 inject fork 里再试一次，拿到真正带 connection 的 ctx
  try {
    const forkDispose = ctx.inject(["connection"], (injected) => {
      if (store?.shuttingDown) return;
      const target = injected ?? ctx;
      const ok = tryRegisterRoutes(target, store, disposers, runAction, cfg);
      if (!ok) {
        process.stderr.write(
          "[dsh-mentor] connection fork 已触发但端点仍未注册\n",
        );
      }
    });
    if (typeof forkDispose === "function") disposers.push(forkDispose);
    return "inject-fork";
  } catch (err) {
    process.stderr.write(
      `[dsh-mentor] ctx.inject(["connection"]) 失败: ${String(
        (err && err.message) ?? err,
      )}\n`,
    );
    return null;
  }
}

/**
 * 从 ctx / inject fork / connection 对象里解出 connection 服务并注册路由。
 * 幂等：同一 connection 只注册一次。
 *
 * @returns {boolean} 是否已注册（或此前已注册）
 */
/**
 * `POST /api/mentor/hot-ui` —— 返回 lib/hot-ui.js 的源码文本与 sha256。
 *
 * 客户端外壳（lib/client.js）用 `new Function` 求值这份源码，从而做到
 * 「改 UI 不刷新页面」：真机实测 DSH 页面允许 new Function、无 meta CSP，
 * 而 `window.__ModuleLoader__` 又不支持重复注册（duplicate factory registration），
 * 所以绕开模块系统、改走源码下发 + 运行时求值。
 *
 * 走 POST 而不是 GET：真机实测该 fetch 注册表上 GET 路由（无论 requestBody
 * 声明 none 与否）一律返回 400 空体，而 POST + buffered 与 state 路由一致、可用。
 *
 * 每次请求都从磁盘重读，所以改文件后下一次拉取就能拿到新内容。
 */
export function registerHotUiRoute(fetchRegistry, disposers) {
  if (!fetchRegistry || typeof fetchRegistry.register !== "function") return;
  const HOT_UI_PATH = "/api/mentor/hot-ui";
  try {
    const dispose = fetchRegistry.register({
      path: HOT_UI_PATH,
      methods: ["POST"],
      requestBody: "buffered",
      fetch: async (request) => {
        let message = {};
        try {
          message = await request.json();
        } catch {
          message = {};
        }
        const rpcId =
          message && typeof message.rpcId === "string" ? message.rpcId : "";
        try {
          const source = await readFile(new URL("../../lib/hot-ui.js", import.meta.url), "utf8");
          const sha256 = createHash("sha256")
            .update(source)
            .digest("hex")
            .slice(0, 16);
          return Response.json({
            type: "server-response",
            rpcId,
            result: { ok: true, value: { sha256, source } },
          });
        } catch (err) {
          return Response.json({
            type: "server-response",
            rpcId,
            result: {
              ok: false,
              error: {
                code: "E_HOT_UI",
                message: String((err && err.message) ?? err),
              },
            },
          });
        }
      },
    });
    if (typeof dispose === "function") disposers.push(dispose);
    process.stderr.write(
      `[dsh-mentor] hot-ui endpoint via fetch.register(${HOT_UI_PATH})\n`,
    );
  } catch (err) {
    process.stderr.write(
      `[dsh-mentor] hot-ui fetch.register 失败: ${String(
        (err && err.message) ?? err,
      )}\n`,
    );
  }
}

/**
 * `POST /api/mentor/selfcheck` —— 只读自检：回答「这个页面现在跑的是哪一版插件」。
 *
 * 存在理由（2026-11-03）：桌面实例 19387 不暴露 CDP，launch token 是进程内
 * `processLaunchToken` 随机会话值、不落盘，ego 浏览器又是独立 profile，
 * 所以工具侧**读不到**桌面页面的 DOM，也就无法回答「用户屏幕上是新版还是旧版」。
 * 之前只能反复让用户重启/刷新来试，正好是「卡住」的成因。
 *
 * 方案：把版本号变成页面上的可见文本。页面自己 POST 这个路由拿读数，
 * 渲染成 `plugin <clientSha8> · ui:<marker>`，用户一眼就能回报数字。
 *
 * 注意用 POST 而非 GET：与本插件既有的 hot-ui / state 路由一致——真机实测该
 * fetch 注册表上 GET 路由一律 400 空体，POST + buffered 才可用。
 *
 * 返回内容不含任何凭据：只有两个源码哈希、hot-ui 的 MARKER 文本、进程启动时刻。
 */
/**
 * 观测落盘（c2）：把「服务端插件跑到哪一版 / 页面有没有回来拉过 selfcheck」
 * 写成一个 JSON 文件，供 agent 直接读文件判定，**不新增任何网络鉴权面**。
 *
 * 为什么不是 HTTP：插件的 fetch 路由只能注册进宿主 registry，请求必过宿主鉴权
 * 中间件 —— 实测 GET/POST /api/mentor/selfcheck 从 Shell 直连恒 401。落盘是插件
 * 自己完全可控的那条路。
 *
 * 能证明：插件已加载、磁盘上是哪一版 client、页面何时回来取过数。
 * 不能证明：页面此刻渲染成什么样、角标是否可见（那需要 DOM，见报告「未验证」）。
 */
// 加载期观测默认落到系统临时目录，而不是开发目录或 POSIX 当前工作目录
const defaultObservationDir = path.join(os.tmpdir(), "dsh-mentor-observation");
let observationDir = defaultObservationDir;
export function observationFilePath(dir = observationDir) { return path.join(dir,"mentor-observation.json"); }

const OBS_MAX_REPORTS = 20;
const OBS_MAX_DIAG_BYTES = 8 * 1024;
const OBS_MAX_RPC_ID_CHARS = 128;

function sanitizeObsDiag(diag) {
  if (diag == null) return null;
  try {
    const encoded = JSON.stringify(diag);
    if (!encoded) return null;
    if (Buffer.byteLength(encoded, "utf8") <= OBS_MAX_DIAG_BYTES) return diag;
    return { truncated: true, bytes: Buffer.byteLength(encoded, "utf8") };
  } catch {
    return null;
  }
}

/** 读插件自身源码片段（相对本文件） */
async function readSource(rel) {
  try {
    return await readFile(new URL(`../../lib/${String(rel).replace(/^\.\//, "")}`, import.meta.url), "utf8");
  } catch {
    return null;
  }
}

/** 磁盘上 client.js 的 sha256 前 12 位；读不到返回 "unknown" */
export async function sourceSha(rel) {
  const src = await readSource(rel);
  return src ? createHash("sha256").update(src).digest("hex").slice(0, 12) : "unknown";
}

/** hot-ui.js 里 MARKER 的值；读不到返回 "unknown" */
export async function sourceMarker(rel) {
  const src = await readSource(rel);
  if (!src) return "unknown";
  const m = /MARKER\s*=\s*["']([^"']+)["']/.exec(src);
  return m ? m[1] : "unknown";
}

// 2026-11-04 修 P3-1：recordObservation 原本是「读文件 → 追加 → 写文件」，中间没有
// 任何串行化。selfcheck 每 30s 与加载期写入落在同一窗口时会互相覆盖，观测记录静默
// 丢条（真机 mentor-observation.json 里 reports 数量长期少于预期次数）。
// 在入队时捕获目标路径；不同文件独立排队，失败不阻断后续写入。
const observationChains = new Map();

export async function recordObservation(snapshot, filePath = observationFilePath()) {
  const file = path.resolve(filePath);
  const key = process.platform === "win32" ? file.toLowerCase() : file;
  const previous = observationChains.get(key) ?? Promise.resolve();
  const next = previous.then(() => doRecordObservation(snapshot, file));
  const settled = next.then(() => {}, () => {});
  observationChains.set(key, settled);
  void settled.then(() => {
    if (observationChains.get(key) === settled) observationChains.delete(key);
  });
  return next;
}

async function doRecordObservation(snapshot, file) {
  let previous = null;
  try {
    previous = JSON.parse(await readFile(file, "utf8"));
  } catch {
    previous = null;
  }
  const safeRpcId = typeof snapshot.rpcId === "string" ? snapshot.rpcId.slice(0, OBS_MAX_RPC_ID_CHARS) : null;
  const safeDiag = sanitizeObsDiag(snapshot.diag);
  const reports = Array.isArray(previous?.reports) ? previous.reports.slice(-(OBS_MAX_REPORTS - 1)) : [];
  reports.push({
    at: Date.now(),
    kind: typeof snapshot.kind === "string" ? snapshot.kind : "selfcheck",
    rpcId: safeRpcId,
    clientSha: snapshot.clientSha,
    // 页面报上来的真实渲染状态；旧记录没有这个字段，读的时候要容错
    diag: safeDiag,
  });
  const payload = {
    note: "dsh-mentor 运行态观测。插件在加载期与 selfcheck 时写入，只读消费；不含任何凭据。",
    writtenAt: Date.now(),
    observationFile: file,
    kind: typeof snapshot.kind === "string" ? snapshot.kind : "selfcheck",
    startedAt: snapshot.startedAt,
    clientSha: snapshot.clientSha,
    hotUiSha: snapshot.hotUiSha,
    hotUiMarker: snapshot.hotUiMarker,
    diag: safeDiag,
    reportCount: reports.length,
    reports,
  };
  await atomicWriteJson(file, payload);
  return file;
}

export function registerSelfCheckRoute(fetchRegistry, disposers, file = observationFilePath()) {
  if (!fetchRegistry || typeof fetchRegistry.register !== "function") return;
  const SELFCHECK_PATH = "/api/mentor/selfcheck";
  const startedAt = Date.now() - Math.round(process.uptime() * 1000);

  const readShort = async (rel) => {
    try {
      const src = await readSource(rel);
      if (!src) return null;
      return {
        sha256: createHash("sha256").update(src).digest("hex").slice(0, 12),
        source: src,
      };
    } catch {
      return null;
    }
  };

  try {
    const dispose = fetchRegistry.register({
      path: SELFCHECK_PATH,
      methods: ["POST"],
      requestBody: "buffered",
      fetch: async (request) => {
        let message = {};
        try {
          message = await request.json();
        } catch {
          message = {};
        }
        const rpcId =
          message && typeof message.rpcId === "string" ? message.rpcId : "";

        const client = await readShort("./client.js");
        const hot = await readShort("./hot-ui.js");
        let marker = "unknown";
        if (hot) {
          const m = /MARKER\s*=\s*["']([^"']+)["']/.exec(hot.source);
          if (m) marker = m[1];
        }

        const snapshot = {
          rpcId,
          startedAt,
          clientSha: client ? client.sha256 : "unknown",
          hotUiSha: hot ? hot.sha256 : "unknown",
          hotUiMarker: marker,
          // 页面侧真实渲染状态（data-mt-bar / primitives / collapsed / phase …）。
          // agent 读落盘文件即可判定真机情况，不必再靠「请用户点一下再描述」。
          diag: message && message.diag ? message.diag : null,
        };
        // 落盘失败不影响响应：观测是附加能力，不能把主功能带崩
        try {
          await recordObservation(snapshot, file);
        } catch (err) {
          process.stderr.write(`[dsh-mentor] observation 落盘失败: ${String(err && err.message)}\n`);
        }

        return Response.json({
          type: "server-response",
          rpcId,
          result: {
            ok: true,
            value: {
              clientSha: snapshot.clientSha,
              hotUiSha: snapshot.hotUiSha,
              hotUiMarker: snapshot.hotUiMarker,
              startedAt,
              now: Date.now(),
            },
          },
        });
      },
    });
    if (typeof dispose === "function") disposers.push(dispose);
    process.stderr.write(
      `[dsh-mentor] selfcheck endpoint via fetch.register(${SELFCHECK_PATH})\n`,
    );
  } catch (err) {
    process.stderr.write(
      `[dsh-mentor] selfcheck fetch.register 失败: ${String(
        (err && err.message) ?? err,
      )}\n`,
    );
  }
}

export function tryRegisterRoutes(source, store, disposers, runAction, cfg = null) {
  const connection = resolveConnection(source);
  if (!connection) return false;

  // cordis 的 inject fork 可能触发多次，同一 connection 只接一次（仅在注册成功后标记，卸载时自动移除）
  if (wiredConnections.has(connection)) return true;
  const markWired = () => {
    wiredConnections.add(connection);
    disposers.push(() => wiredConnections.delete(connection));
  };

  // 2026-11-13 修②：面板「当前任务」区原先直接渲染 store.get()，没判 phase，
 // 已归档任务（实测 task_mw2ih4ru，s3 停在 rework）会连同阶段进度一直被当成进行中显示。
 // 只改展示路径：默认选中落在终态时喂一个空视图；显式带 taskId 打开仍返回完整快照，
 // 工具层 runAction 用的是另一个 store 变量，不受影响（归档任务仍可操作/读取）。
 const stateHandler=async(payload)=>{
  const safePayload=payload&&typeof payload==="object"&&!Array.isArray(payload)?payload:{};
  // 只读状态查询严禁通过随机 sessionId 创建新磁盘会话目录或劫持全局 selected 指针
  const scoped=typeof store.selectReadOnly==="function"
    ?store.selectReadOnly(safePayload)
    :await store.select(safePayload);
  const explicit=Boolean(safePayload.taskId||safePayload.params?.taskId);
  const current=scoped?.get?.();
  const settled=Boolean(current&&["archived","completed"].includes(current.phase));
  const view=!explicit&&settled?{get:()=>null,settings:scoped.settings}:scoped;
  const value=runtimePayload(source,view,store,{...safePayload,compact:false});
  if(!explicit&&current?.phase==="archived"&&Number.isFinite(current.archivedUndoUntil)&&current.archivedUndoUntil>Date.now()){
   value.recentUndoArchive={taskId:current.id,revision:current.revision,objective:current.objective||"导师任务",until:current.archivedUndoUntil};
  }
  if(value&&value.workspaceRoot&&store.settings?.stateDir){
   try{
    const projectLessons=await listProjectLessons(store.settings.stateDir,{workspaceRoot:value.workspaceRoot});
    if(projectLessons.candidates.length||projectLessons.accepted.length){
     value.projectLessons=projectLessons;
    }
   }catch{}
  }
  return {ok:true,value};
 };
  const FETCH_PATH = "/api/mentor/state";
  const RPC_CHANNEL = "/mentor";

  /**
   * 控制接口的 rpc 入口（给 UI 按钮用，与 tool 通道并列）。
   *
   * 分派逻辑在 src/rpc/command.js（可单测）—— 这里只做 IO 边界的转接。
   */
  const commandHandler = async payload => {
    const safePayload = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
    if (!COMMAND_ACTIONS.includes(safePayload.action)) {
      return {
        ok: false,
        error: {
          code: "E_UNKNOWN_ACTION",
          message: "不支持的面板操作",
          details: { known: [...COMMAND_ACTIONS], action: safePayload.action ?? null },
        },
      };
    }
    const scoped = await store.select(safePayload);
    return dispatchCommand(scoped, safePayload, (action, args) => {
      const id = scoped.get()?.mainSessionId;
      let main;
      try { if (id) main = source.agents.get(defaultSessionIdOf(id)); } catch {}
      return runAction(action, args, { agent: main?.agent ?? main, store: scoped }, store, source, cfg ?? store.settings, true);
    });
  };

  // 热替换 UI 模块路由：把 lib/hot-ui.js 的源码实时读给浏览器
  // （客户端外壳用 new Function 求值，做到「改 UI 不刷新页面」）
  registerHotUiRoute(connection.fetch, disposers);
  // 只读自检：把「页面加载的是哪一版」变成可读数字（见上方函数注释）
  registerSelfCheckRoute(connection.fetch, disposers, observationFilePath(store.settings?.stateDir || defaultObservationDir));

  const failEnvelope = (rpcId, code, message) => ({
    type: "server-response",
    rpcId,
    result: { ok: false, error: { code, message } },
  });

  const fetchRegistry = connection.fetch;
  if (fetchRegistry && typeof fetchRegistry.register === "function") {
    const route = {
      path: FETCH_PATH,
      methods: ["POST"],
      requestBody: "buffered",
      fetch: async (request) => {
        let message;
        try {
          message = await request.json();
        } catch {
          return Response.json(
            failEnvelope("", "E_BAD_REQUEST", "请求体不是合法 JSON"),
            { status: 400 },
          );
        }
        const rpcId =
          message && typeof message.rpcId === "string" ? message.rpcId : "";
        if (!message || message.type !== "client-request" || !rpcId) {
          return Response.json(
            failEnvelope(rpcId, "E_BAD_REQUEST", "不是有效的 client-request"),
            { status: 400 },
          );
        }
        let result;
        try {
          // 2026-11-04 控制接口：同一端点兼做 control 分派。
          // payload.action 存在时走 HANDLERS，否则返回状态快照。
          // 为什么要这个端点：六个控制接口是 tool（模型通道），
          // 而 UI 按钮走的是 connection rpc（客户端通道）——
          // 两套通道不互通，不补这一层，Clear 按钮点下去会拿到「方法不存在」。
          const action =
            message.payload && typeof message.payload.action === "string"
              ? message.payload.action
              : "";
          result = action ? await commandHandler(message.payload) : await stateHandler(message.payload);
        } catch (err) {
          result = {
            ok: false,
            error: {
              code: "E_INTERNAL",
              message: String((err && err.message) ?? err),
            },
          };
        }
        return Response.json({ type: "server-response", rpcId, result });
      },
    };
    try {
      const dispose = fetchRegistry.register(route);
      if (typeof dispose === "function") disposers.push(dispose);
      markWired();
      process.stderr.write(
        `[dsh-mentor] state endpoint via fetch.register(${FETCH_PATH})\n`,
      );
      return true;
    } catch (err) {
      process.stderr.write(
        `[dsh-mentor] fetch.register 失败: ${String(
          (err && err.message) ?? err,
        )}\n`,
      );
    }
  }

  const rpc = connection.rpc;
  if (rpc && typeof rpc.handle === "function") {
    try {
      const dispose = rpc.handle(RPC_CHANNEL, async (payload) => {
        try {
          return payload && typeof payload === "object" && payload.action
            ? await commandHandler(payload)
            : await stateHandler(payload);
        } catch (err) {
          return {
            ok: false,
            error: {
              code: "E_INTERNAL",
              message: String((err && err.message) ?? err),
            },
          };
        }
      }, {
        authority: "trusted-host",
      });
      if (typeof dispose === "function") disposers.push(dispose);
      markWired();
      process.stderr.write(
        `[dsh-mentor] state endpoint via rpc.handle(${RPC_CHANNEL})\n`,
      );
      return true;
    } catch (err) {
      process.stderr.write(
        `[dsh-mentor] rpc.handle 失败: ${String(
          (err && err.message) ?? err,
        )}\n`,
      );
    }
  }

  process.stderr.write(
    "[dsh-mentor] connection 在但无可用注册入口（fetch/rpc.handle 都缺）\n",
  );
  return false;
}

/**
 * 解析 connection 服务：先当属性取（inject fork 的 ctx 上它是属性），
 * 再退到 ctx.get()。
 *
 * 两个访问都必须 try：cordis 的 fiber 对**未 inject 的服务**直接读属性会抛
 * `cannot get property "connection" without inject`，而不是返回 undefined。
 * 面板是可选能力，这里任何失败都只能降级成"没有"，不能冒泡。
 */
export function resolveConnection(source) {
  if (!source || typeof source !== "object") return undefined;

  try {
    if (source.connection) return source.connection;
  } catch {
    // 未 inject —— 继续尝试 ctx.get()
  }

  if (typeof source.get === "function") {
    try {
      return source.get("connection");
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * 解析可选服务（connection / commands 等）。
 *
 * 与 resolveConnection 同一套理由：cordis 的 fiber 对**未 inject 的服务**直接读属性
 * 会抛 `cannot get property "x" without inject`，所以两个访问都必须 try，
 * 拿不到就返回 undefined 让调用方降级 —— 附加通道缺失不该让插件起不来。
 */
export function resolveService(source, serviceName) {
  if (!source || typeof source !== "object") return undefined;

  try {
    if (source[serviceName]) return source[serviceName];
  } catch {
    // 未 inject —— 继续尝试 ctx.get()
  }

  if (typeof source.get === "function") {
    try {
      return source.get(serviceName);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function setObservationDir(dir) {
  observationDir = dir || defaultObservationDir;
  return observationDir;
}
