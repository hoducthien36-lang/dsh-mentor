  function normalizeState(env) {
    if (!env || env.ok !== true) return env;
    const v = env.value;
    if (v === null || v === undefined) return { ok: true, value: { task: null } };
    if (typeof v !== "object") return { ok: true, value: { task: null } };
    if (Object.prototype.hasOwnProperty.call(v, "task")) {
      return { ok: true, value: { ...v, task: v.task === undefined ? null : v.task } };
    }
    if (typeof v.taskId === "string") return { ok: true, value: { task: v, tasks: v.tasks || [] } };
    // 兼容旧测试夹具/旧版宿主：任务对象用 id + phase 标识
    if (typeof v.id === "string" && typeof v.phase === "string") {
      return { ok: true, value: { task: v } };
    }
    return { ok: true, value: { task: null } };
  }

  /**
   * 取数超时：宿主忙 / 连接半死时 connection.rpc.call 可能永不 settle。
   * 没有超时的话 ComposerBar 会冻结在旧状态、MentorPanel 的 loading 永不复位
   * （刷新按钮永久 disabled），而且定时器还会不断往上堆挂起请求。
   *
   * 2026-11-03 修：默认 8s，`__test.setFetchTimeout(ms)` 可调（只为单测）。
   */
  const FETCH_TIMEOUT = { ms: 8000 };

  function withTimeout(promise, ms, label) {
    if (!(ms > 0)) return promise;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        const err = new Error(`${label} 取数超时（${ms}ms）`);
        err.code = "E_TIMEOUT";
        err.timeout = true;
        reject(err);
      }, ms);
      promise.then(
        (v) => {
          clearTimeout(t);
          resolve(v);
        },
        (e) => {
          clearTimeout(t);
          reject(e);
        },
      );
    });
  }

  /**
   * 明确的任务不存在错误（旧选择失效）与普通网络错误分开处理：
   * 只有服务端明确说任务不存在/未加载时才清空失效选择；网络抖动保留现有重试。
   */
  function isTaskNotFoundError(envOrError) {
    const error = envOrError && envOrError.error ? envOrError.error : envOrError;
    if (!error) return false;
    const code = typeof error.code === "string" ? error.code : "";
    if (code === "E_TASK_NOT_FOUND" || code === "TASK_NOT_FOUND") return true;
    const msg = String(error.message ?? error ?? "");
    // 只认定「任务」为主语的明确不存在错误；泛化 E_NOT_FOUND / 其它对象未找到不算。
    return (
      /任务不存在/.test(msg) ||
      /任务尚未加载/.test(msg) ||
      /task[_\s-]*not[_\s-]*found/i.test(msg)
    );
  }

  function isTimeoutError(err) {
    return Boolean(
      err &&
        (err.timeout === true ||
          err.code === "E_TIMEOUT" ||
          /取数超时/.test(String(err.message ?? err))),
    );
  }

  function fetchState(ctx, selection = {}) {
    const connection =
      ctx && typeof ctx.get === "function" ? ctx.get("connection") : undefined;
    if (
      !connection ||
      !connection.rpc ||
      typeof connection.rpc.call !== "function"
    ) {
      return Promise.resolve({
        ok: false,
        error: { code: "E_NO_CONNECTION", message: "connection 服务不可用" },
      });
    }

    // 保持同步调用（不要包进微任务）：单测靠「调用即产生一条 pending」来驱动，
    // 延后一拍会让取数变成异步发起、断言时机全乱。同步抛错单独兜住。
    const call = (channel, method) => {
      let pending;
      try {
        pending = connection.rpc.call(channel, method, selection);
      } catch (err) {
        return Promise.reject(err);
      }
      return withTimeout(pending, FETCH_TIMEOUT.ms, method);
    };

    return call("/api", "mentor/state")
      .catch((err) => {
        const msg = String((err && err.message) ?? err);
        // 宿主没有 fetch 注册表时该路径 404，回退到 rpc 通道
        if (/HTTP 404\b/.test(msg) || /\b404\b/.test(msg)) {
          return call("/mentor", "state");
        }
        throw err;
      })
      .then((env) => {
        const normalized = normalizeState(env);
        if (normalized && normalized.ok !== true && isTaskNotFoundError(normalized)) {
          return {
            ...normalized,
            error: {
              ...(normalized.error || {}),
              code: "E_TASK_NOT_FOUND",
              message:
                normalized.error?.message || "任务不存在或尚未加载，请刷新任务列表",
            },
          };
        }
        return normalized;
      })
      .catch((err) => {
        const message = String((err && err.message) ?? err);
        return {
          ok: false,
          error: {
            code: isTaskNotFoundError({ message }) ? "E_TASK_NOT_FOUND" : "E_FETCH_FAILED",
            message,
          },
        };
      });
  }

  /**
   * 调控制接口（Clear / 暂停 / 恢复 / 关闭导师 / 启用导师）。
   *
   * 2026-11-04：服务端的六个控制接口原本只有 tool 通道（模型调用），
   * 而 UI 按钮走的是 connection rpc（客户端通道）——两套通道不互通。
   * 服务端在同一个端点里加了 action 分派（commandHandler），这里配套发 payload。
   *
   * @param {object} ctx cordis 上下文
   * @param {string} action 工具名，如 mentor_task_clear
   * @param {object} [params]
   * @returns {Promise<{ok:boolean, value?:object, error?:{code:string,message:string,details?:object}}>}
   */
  let operationSeq = 0;
  function nextOperationId() {
    operationSeq += 1;
    return `op-${Date.now().toString(36)}-${operationSeq.toString(36)}`;
  }

  function callCommand(ctx, action, params = {}) {
    const operationId =
      typeof params?.operationId === "string" && params.operationId
        ? params.operationId
        : nextOperationId();
    const requestParams = { ...params, operationId };
    const connection =
      ctx && typeof ctx.get === "function" ? ctx.get("connection") : undefined;
    if (!connection || !connection.rpc || typeof connection.rpc.call !== "function") {
      return Promise.resolve({
        ok: false,
        operationId,
        error: { code: "E_NO_CONNECTION", message: "connection 服务不可用", operationId },
      });
    }
    const run = (channel, method) => {
      let pending;
      try {
        pending = connection.rpc.call(channel, method, { action, params: requestParams });
      } catch (err) {
        return Promise.reject(err);
      }
      return withTimeout(pending, FETCH_TIMEOUT.ms, `${method}:${action}`);
    };
    return run("/api", "mentor/state")
      .catch((err) => {
        const msg = String((err && err.message) ?? err);
        if (isTimeoutError(err)) throw err;
        if (/HTTP 404\b/.test(msg) || /\b404\b/.test(msg)) {
          return run("/mentor", "state");
        }
        throw err;
      })
      .then((raw) => {
        if (raw && typeof raw === "object" && "ok" in raw) {
          return { ...raw, operationId };
        }
        return {
          ok: false,
          operationId,
          error: { code: "E_BAD_RESPONSE", message: "控制响应形状异常", operationId },
        };
      })
      .catch((err) => {
        if (isTimeoutError(err)) {
          // 超时只结束等待，不撤销后台操作；不能当成确定失败。
          // 带操作 ID 返回，由调用方按 ID 记录并在后续状态刷新里确认结果。
          return {
            ok: false,
            pending: true,
            operationId,
            error: {
              code: "E_COMMAND_TIMEOUT",
              message: `操作结果待确认（操作 ID ${operationId}）：请求超时，后台可能仍在执行，请稍后核对任务状态`,
              operationId,
              pending: true,
            },
          };
        }
        const message = String((err && err.message) ?? err);
        return {
          ok: false,
          operationId,
          error: {
            code: isTaskNotFoundError({ message }) ? "E_TASK_NOT_FOUND" : "E_COMMAND_FAILED",
            message,
            operationId,
          },
        };
      });
  }

  /* ================================================================== *
   * 小组件
   * ================================================================== */

  const PHASE_CLASS = {
    planning: "mt-badge-planning",
    // 2026-11-04 控制接口：新增三个状态对应的徽标样式
    "awaiting-approval": "mt-badge-planning",
    active: "mt-badge-active",
    reviewing: "mt-badge-reviewing",
    paused: "mt-badge-warn",
    completed: "mt-badge-completed",
    archived: "mt-badge-idle",
  };

  function chip(label, kind) {
    return React.createElement(
      "span",
      { className: "mt-chip" + (kind ? " mt-chip-" + kind : "") },
      label,
    );
  }

  function SectionTitle(text, count) {
    return React.createElement(
      "div",
      { className: "mt-section-title" },
      React.createElement("span", null, text),
      typeof count === "number"
        ? React.createElement("span", { className: "mt-count" }, "(" + count + ")")
        : null,
    );
  }

  /** 计划验收项：显示被哪些 stage 引用 */
  function CriteriaBlock(criteria, stages) {
    if (!Array.isArray(criteria) || criteria.length === 0) {
      return React.createElement("div", { className: "mt-empty" }, "尚无验收项");
    }
    const refBy = {};
    for (const st of stages || []) {
      for (const cid of st.criterionIds || []) {
        (refBy[cid] = refBy[cid] || []).push(st.id);
      }
    }
    return React.createElement(
      "div",
      null,
      ...criteria.map((c) =>
        React.createElement(
          "div",
          { className: "mt-row", key: "crit-" + c.id },
          React.createElement(
            "div",
            { className: "mt-row-main" },
            React.createElement("span", { className: "mt-id" }, c.id),
            React.createElement("span", { className: "mt-text" }, c.text || ""),
          ),
          refBy[c.id]
            ? React.createElement(
                "div",
                { className: "mt-meta" },
                "被阶段引用：" + refBy[c.id].join(", "),
              )
            : React.createElement(
                "div",
                { className: "mt-meta" },
                "未被任何阶段引用",
              ),
        ),
      ),
    );
  }

  /** 阶段：合并 stages 定义与 nodeRuns 运行态 */
  function StagesBlock(stages, nodeRuns) {
    if (!Array.isArray(stages) || stages.length === 0) {
      return React.createElement("div", { className: "mt-empty" }, "尚无阶段");
    }
    const runOf = {};
    for (const run of nodeRuns || []) runOf[run.stageId] = run;

    return React.createElement(
      "div",
      null,
      ...stages.map((st) => {
        const run = runOf[st.id];
        const status = run ? run.status : "pending";
        const deps = (st.dependsOn || []).join(", ");
        const reports = run && Array.isArray(run.reports) ? run.reports.length : 0;
        return React.createElement(
          "div",
          { className: "mt-row", key: "stage-" + st.id },
          React.createElement(
            "div",
            { className: "mt-row-main" },
            React.createElement("span", { className: "mt-id" }, st.id),
            React.createElement(
              "span",
              { className: "mt-text" },
              st.title || "(未命名阶段)",
            ),
            chip(status, status),
          ),
          React.createElement(
            "div",
            { className: "mt-meta" },
            "attempt " + (run ? run.attempt : 0),
            " · 上报 " + reports + " 次",
            deps ? " · 依赖 " + deps : " · 无依赖",
          ),
        );
      }),
    );
  }

  /** 未关闭问题：区分 severity 与 status */
  function FindingsBlock(unresolved) {
    const items = (unresolved && unresolved.items) || [];
    if (items.length === 0) {
      return React.createElement(
        "div",
        { className: "mt-empty" },
        "没有未关闭的问题",
      );
    }
    return React.createElement(
      "div",
      null,
      ...items.map((f) =>
        React.createElement(
          "div",
          { className: "mt-row", key: "find-" + f.id },
          React.createElement(
            "div",
            { className: "mt-row-main" },
            React.createElement("span", { className: "mt-id" }, f.id),
            chip(f.severity, f.severity),
            chip(f.status, f.status),
          ),
          React.createElement(
            "div",
            { className: "mt-meta mt-text" },
            f.text || "",
          ),
        ),
      ),
    );
  }

  /* ================================================================== *
   * 主组件
   * ================================================================== */

  /* ------------------------------------------------------------------ *
   * DAG 图：拓扑分层 + 贝塞尔连线
   *
   * 布局思路（参考旧督导插件的分层算法，代码独立实现）：
   *   1. level(id) = max(依赖的 level) + 1 —— 无依赖在第 0 列
   *   2. 同列按 stages 出现顺序纵向堆叠
   *   3. 每列按「本列行数 vs 最大行数」垂直居中，避免上重下轻
   *   4. 连线从父节点右边缘到子节点左边缘，三次贝塞尔 + 小箭头
   * 数据全部来自 task.stages[].dependsOn 与 nodeRuns[].status，不额外取数。
   * ------------------------------------------------------------------ */

  const DAG_NODE_W = 152;
  const DAG_NODE_H = 62;
  const DAG_COL_GAP = 22;
  const DAG_ROW_GAP = 12;
  const DAG_PAD = 6;

  /** 取某个 stage 的依赖 id 列表；兼容 dependsOn 缺失或非数组 */
  function dagDependencies(stages, index) {
    const stage = stages[index];
    const raw = stage && Array.isArray(stage.dependsOn) ? stage.dependsOn : [];
    const known = new Set(stages.map((s) => s && s.id));
    return raw.filter((id) => known.has(id));
  }

  /** 递归求层级，用 Map 记忆化；环由 seen 集合挡住，避免无限递归 */
  function dagLayout(stages) {
    const colStep = DAG_NODE_W + DAG_COL_GAP;
    const rowStep = DAG_NODE_H + DAG_ROW_GAP;
    const levels = new Map();
    const visiting = new Set();
    const levelOf = (index) => {
      const id = stages[index] && stages[index].id;
      if (levels.has(id)) return levels.get(id);
      if (visiting.has(id)) return 0; // 环：就地截断，不抛错
      visiting.add(id);
      const deps = dagDependencies(stages, index);
      let value = 0;
      if (deps.length > 0) {
        value = -1;
        for (const depId of deps) {
          const depIndex = stages.findIndex((s) => s && s.id === depId);
          if (depIndex >= 0) value = Math.max(value, levelOf(depIndex));
        }
        value += 1;
      }
      visiting.delete(id);
      levels.set(id, value);
      return value;
    };

    const rowsPerCol = new Map();
    const placed = [];
    stages.forEach((stage, i) => {
      const col = levelOf(i);
      const row = rowsPerCol.get(col) || 0;
      rowsPerCol.set(col, row + 1);
      placed.push({ stage, index: i, col, row });
    });

    const maxRows = Math.max(1, ...rowsPerCol.values());
    const positions = new Map();
    for (const item of placed) {
      const x = DAG_PAD + item.col * colStep;
      const centred = item.row + (maxRows - (rowsPerCol.get(item.col) || 1)) / 2;
      const y = DAG_PAD + centred * rowStep;
      positions.set(item.stage.id, { x, y, col: item.col, row: item.row });
    }

    const cols = Math.max(0, ...levels.values()) + 1;
    return {
      positions,
      width: DAG_PAD * 2 + cols * DAG_NODE_W + (cols - 1) * DAG_COL_GAP,
      height: DAG_PAD * 2 + maxRows * DAG_NODE_H + (maxRows - 1) * DAG_ROW_GAP,
    };
  }

  /** 节点状态 → 视觉分类 */
  function dagNodeTone(status) {
    if (status === "accepted" || status === "passed") return "ok";
    if (status === "rework" || status === "rejected" || status === "awaiting-integration") return "warn";
    if (status === "reported" || status === "provisional" || status === "reviewing") return "live";
    if (status === "running" || status === "in_progress" || status === "executing") return "live";
    return "wait";
  }

  function dagStatusLabel(status) {
    return (
      {
        accepted: "已通过",
        passed: "已通过",
        provisional: "待定审阅",
        reported: "待审查",
        reviewing: "审查中",
        rework: "待返工",
        rejected: "需修订",
        "awaiting-integration": "待核对",
        running: "执行中",
        in_progress: "执行中",
        executing: "执行中",
        paused: "已暂停",
        stopped: "已停止",
        failed: "失败",
        blocked: "受阻",
        pending: "待开始",
      }[status] || "待开始"
    );
  }

  /* ------------------------------------------------------------------ *
   * 交互式思维导图（MindMapView）：Whimsical / XMind / Linear 风格
   *
   * 布局算法（纯函数 layoutMindMap，无外部依赖，可单测）：
   *   - 第 0 列：任务总目标根节点（Root），纵向居中
   *   - 第 1..K 列：按 DAG 拓扑深度排布各阶段节点，平行分支自然分叉、汇聚
   *   - 最末梢分支（可选展开）：挂出该阶段的验收标准 / 变更收据 / 前置检查微胶囊
   *   - 三次贝塞尔曲线按层级渐变线宽（根分支 2.2px → 阶段依赖 1.8px → 叶子 1.3px）
   *   - 点击任意节点：聚焦其上下游依赖链（无关节点压暗至 36%）+ 底部弹出轻量节点详情
   * ------------------------------------------------------------------ */

