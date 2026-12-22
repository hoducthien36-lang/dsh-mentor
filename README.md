# dsh-mentor

> **Clean-room, zero-dependency task supervision & independent verification plugin for DeepSeek Harness.**
>
> 面向 DeepSeek Harness 的洁净室、零外部依赖任务督导与独立审查插件 —— 为复杂 AI 编程任务提供 DAG 计划审查、前置硬检查、真实 Diff 审计、变异测试防空洞、独立只读审查、卡死熔断与苹果风交互式思维导图面板。

---

## 界面演示（真机实拍）

### 1. 苹果风交互式思维导图 & 节点详情抽屉（深色模式）
首屏即呈现 **Apple Freeform / MindNode** 点阵画布与有机三次贝塞尔曲线，自动缩放适配视口（零右边缘裁切）；点选任意阶段节点自动聚焦上下游链路并压暗无关分支，底部展开 **Node Inspector** 显示依赖、写入范围、硬检查、变更统计、验收勾选与一键预览回滚。

![Apple-style Mind-Map & Node Inspector](docs/assets/mindmap-ui.png)

### 2. 并行执行助手（Git Worktree 隔离）与独立审查员（浅色高对比模式）
明暗双主题均采用高对比度清晰排版；智能体视图实时展示主智能体、独立 Git Worktree 物理隔离的执行助手与只读独立审查员状态。

![Agents & Worktree Isolation (Light Mode)](docs/assets/agents-worktree-light.png)

### 3. 项目经验沉淀（ACE）与跨会话无损接班
自动提炼高价值审查教训、人工采纳后按路径作用域自动注入，并提供一键复制 `/mentor takeover <taskId>` 跨会话无损接管命令。

![Project Lessons & Cross-Session Handoff](docs/assets/lessons-handoff-light.png)

### 4. 返工熔断保护、真实 Diff 变更收据与快照回滚
连续返工达到上限自动暂停并输出升级简报；真实比对工作区 Diff，清晰标出未声明文件与测试断言削弱提示，支持从阶段前快照一键预览并安全回滚。

![Rework Circuit Breaker & Real Diff Audit](docs/assets/diff-audit-breaker-dark.png)

---

## 核心特性（v2.5.2）

| 模块 | 能力说明 |
|---|---|
| **自驱动验证、ARBITER 反例沙箱与全仓硬化（v2.3–v2.5.2）** | **快模型优先分诊（Fast-First Triage）+ 共形透明升档**、`turbo` 模式**乐观异步计划审计**（Stage 1 零阻塞并发启动，审出阻断自动 `steer` 纠偏）、**1-Turn 盲审优先 + `<5ms` 负空间风险探针**（10 类跨语言致命隐患扫描，严格位于 `[MENTOR-CFI-NONCE]` 之后零破坏 KV Cache）、**ARBITER 零文件系统反例沙箱**（`node:vm` 空原型 + 禁用 `Promise`/静态方法 + VM 内超时闭包冻结序列化，实证复现真 Bug、证伪幻觉挑刺）、**「错一次永不再犯」声明式规则编译器 + 2 次人工误报自动抑制闭环**（`compiled-guards.json` + `.mentor/guards.json`，括号深度与通配符 ReDoS 防护）、**Review-ROI 预算治理与严格回执文件覆盖率账本 + Denial Resampling**、**待人拍板收件箱（Human-Attention Inbox）与一键快审重试 UI**；完成 v2.5.0–v2.5.2 全链路多轮硬化（Windows Electron 桌面版独立真 `node.exe` 解析与 `ELECTRON_RUN_AS_NODE` 隔离、超大非 Git 工作区 BFS 流式子树配额 + `.mentorignore` + 截断零增量防误杀、跨会话接班/双副本去重/操作台账/护照恢复全链路事务加固、真实 Chrome CDP 客户端 E2E 回归；20 冷路径模块按需懒加载、零循环依赖、零死导入、81 个测试文件 / 922 项回归测试 100% 锁定）。 |
| **零摩擦极速验证与预检引擎（v2.2 · M1–M3）** | **全周期 1-Turn 内联审阅**（扩展覆盖 `plan` / `stage` / `completion` ≤16KB 零截断载荷、CSPRNG `<untrusted-evidence>` 防注入、`planContentDigest`/`completionContentDigest` 漂移拦截与 `strict`/`ask` 严禁内联）、**<5ms 确定性计划预检器（`E_PLAN_INVALID`）**（在消耗 LLM 计划审前秒拦重复 ID/路径逃逸/敏感文件/`protectedPaths` 并提醒编号遗漏/缺 `observe`/冗余依赖/无理由串行链）、**Diff 级导出签名精准识别**（改注释/函数体不再误拒 1-Turn）、**0 依赖 CAS 验证动作缓存与并发异步语法校验**（仅缓存通过项 + `package.json type` + `scrubbedEnv` 签名防投毒）、**风险分轨模型路由 + 基建故障单次自动回落 + Termination-Lag 遗忘裁决单次 `followup` 挽救**、**瓶颈 X-Ray 耗时/缓存自证条**、规划期档位切换器可见性与 `/mentor model \| dsse verify \| sarif import` 完整闭环。 |
| **高吞吐多线程引擎（v2.1 · M1–M3）** | **一键效率档位（`efficiencyProfile: balanced \| turbo \| strict`）**、**终审证书零增量复用（`enableCompletionFusion: single-stage \| all \| off`）**（单阶段任务与 `turbo` 全审多阶段经 9 重 Fail-Closed 门禁与实时磁盘快照零增量校验直接复用阶段独立审查证书，零伪造 `reviews`、防阶段间隙基线洗白）、**`Ship / Show / Ask` 三轨风控路由**（拆除 `*.test.*` 误升 `strict`，叠加 2-Hop 反向导入与 Diff 危险汇点 3 层单向门分类）、**批处理工作区快照 + 零增量瞬时短路**、**Shadow-Base 脱离式影子树多波次 Worktree**（消除 Wave 2 脏工作区崩溃 + FIFO 互斥锁 + 流式合入 + 气闸可逆回滚）、**Wave 0 契约锁与 130-Token 契约卡**、**`PROVISIONAL` 深度=1 推测流水线 + 3 图污点中止 + 一击熔断**与**非对称信任电池与质量专属 SRE 错误预算**。 |
| **零信任运行时安全（M0）** | **Mini-TFA 跨工具污点追踪**（拦截密钥外泄与非可信输入注入执行）、**5 级确定性命令策略级联**（拦截破坏性命令/PowerShell `-EncodedCommand`/只读阶段写 Shell）、`.mentor/policy.json` 单调仓库策略（`protectedPaths` / 分层适应度 / `minRigor` / 禁循环依赖）、DSH v0.2.3+ `apply_patch` 写保护与 **KV-Cache 静态 26 工具前缀表**。 |
| **验证智能与防作弊（M1）** | **Hashline 3-char 内容锚点**（`line:hash` 防行号漂移）、**4-Hop 反向导入影响面与 TIA 单测推荐**（`/mentor blast`）、**Unicode Trojan Source + AI Copy-Paste Slop 检测**、**Opera 零增量返工拦截**、行为契约推断、因果失败归因（`/mentor blame`）、**Diff-scoped 变异测试**（`/mentor mutate`）与 **Fail-to-Pass（`f2p`）**。 |
| **崩溃恢复、时间旅行与结构化合并（M2）** | **Saga WAL 预写日志**、按回合文件快照与 **3-Way 反事实时间旅行分叉**（`/mentor rewind --code \| --context \| --both --postmortem`）、**0 依赖 JSON/Import 语义三路合并**、可选 `mergiraf` / Jujutsu (`.jj`) 探测、**Merge Slot 原子互斥锁**、**Git Worktree** 并行物理隔离与 LbMAS 类型化黑板。 |
| **可信证明与生态互通（M3）** | 原生 `node:crypto` **in-toto v1 / DSSE Ed25519** 签名验证收据（`/mentor dsse`）、**SARIF 2.1.0 双向互通**（`/mentor sarif`）、**OTel GenAI** Span 导出（`/mentor otel`）、**ATIF-v1.8 + Conformal Prediction 共形离线校准**（`/mentor calibrate`）、`AGENTS.md / CLAUDE.md` 自动发现（`/mentor agents-md`）与 DSH 原生 Cordis 服务无感桥接。 |
| **苹果风思维导图工作台 v2.0（M4）** | `概览` 首屏 **Apple Freeform / MindNode** 交互画布升级为三段式**语义缩放 LOD**（宏观 / 中观 / 微观）、GPU `matrix()` 拖拽平移与滚轮缩放、波次泳道头、键盘导航、可展开尝试时间线、**一键引用到输入框**、三模式时间旅行抽屉、**Trace Waterfall 瀑布流条**与**一键离线 HTML 审计导出**。 |
| **严格工程契约** | **0 运行时第三方依赖**（纯 Node.js ≥ 22 内置模块 + 宿主 React）；严格锁定 **27 个全局 MCP 工具**；完整洁净室边界审计与 MIT 开源许可（见 [CLEANROOM.md](CLEANROOM.md)）。 |

---

## 快速安装与启用（DeepSeek Harness）

### 方式一：通过 DSH 插件市场索引源安装（推荐）
在 DeepSeek Harness 中打开 **插件 → 发现 → 添加自定义索引源**，粘贴本仓库提供的 Format 1 市场索引地址即可浏览并一键安装：

```text
https://raw.githubusercontent.com/hoducthien36-lang/dsh-mentor/main/market-index.json
```

### 方式二：在 DSH 插件管理器中直接通过 GitHub 地址安装
在 DeepSeek Harness **插件 → 安装** 中直接输入仓库地址：

```text
https://github.com/hoducthien36-lang/dsh-mentor
```

### 方式三：本地克隆并按 Profile 挂载

1. 克隆本仓库到本地任意目录（例如 `<path>/dsh-mentor`）：

```bash
git clone https://github.com/hoducthien36-lang/dsh-mentor.git
```

2. 在你的 DeepSeek Harness profile 中链接并启用 `dsh-mentor`（参考 `cordis.patch.yml`）：

```yaml
- insert:
    - id: mentor
      name: "dsh-mentor"
      config:
        # 显式指定持久化目录；留空则以纯内存模式运行，绝不误写磁盘
        stateDir: "./data"
```

3. 重启或重载 DeepSeek Harness 即可在顶部看到「导师模式」与「Clear」按钮，在输入框上方看到苹果风任务导图面板。

---

## 常用 Slash 命令

| 命令 | 说明 |
|---|---|
| `/mentor new <目标>` | 创建受督导任务并进入规划阶段 |
| `/mentor status` | 查看当前任务进度、阶段与下一步指引 |
| `/mentor approve` / `pause` / `resume` | 批准计划 / 暂停 / 恢复任务 |
| `/mentor clear` / `restore [taskId]` | 归档当前任务（10 秒内面板一键撤销）/ 随时恢复归档任务 |
| `/mentor handoff` / `takeover <taskId>` | 生成跨会话接班简报（≤4KB）/ 在新会话原子接管 |
| `/mentor rigor [express\|standard\|strict]` | 查看或调整审查严格度（支持升档/留痕） |
| `/mentor profile [balanced\|turbo\|strict]` | 查看或一键切换效率档位（`turbo` 一键启用极速多线程 + Worktree + 自动并行 + 1-Turn 内联） |
| `/mentor efficiency` / `roi` | 查看实时效率自证报告（Ship 直通数、1-Turn 命中率、并行峰宽、信任电池）与分路由 Review-ROI 预算统计 |
| `/mentor guard [list\|add\|compile\|clear]` | 管理「错一次永不再犯」确定性防回归规则（支持 ReDoS 安全校验与误报抑制闭环） |
| `/mentor model` | 查看当前主会话 / 快审 / 独立审查模型路由配置 |
| `/mentor rollback <stageId> [--confirm]` | 预览或确认回滚指定阶段的文件快照 |
| `/mentor clarify [questionId] [answer]` | 查看或回答前置模糊边界澄清问题 |
| `/mentor mutate [stageId]` / `f2p` | 对阶段改动执行 Diff-scoped 变异测试 / Fail-to-Pass 基线对照核验 |
| `/mentor blast [stageId]` / `blame [stageId]` | 4-Hop 影响面与 TIA 单测分析 / 因果失败归因 |
| `/mentor rewind [stageId] [--code\|--context\|--both] [--postmortem ...]` | 三模式反事实时间旅行与 SendDMail 复盘分叉 |
| `/mentor dsse [verify <file>]` / `sarif [import <file>]` / `otel` / `calibrate` | 签发与离线验签 Ed25519 DSSE 收据 / SARIF 2.1.0 双向导出与导入 / OTel Span 导出 / ATIF 共形自校准 |
| `/mentor agents-md` / `pins [trust <tool>]` | 发现 `AGENTS.md / CLAUDE.md` 规则 / 查看或信任 MCP Schema 固定哈希 |
| `/mentor receipt` / `passport` / `trace` / `health` | 导出 PR 验证收据 / SHA-256 任务护照 / ATIF-v1.8 轨迹 / 任务健康评分 |

---

## 核心配置项

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `stateDir` | `""`（纯内存） | 持久化目录。留空时不落盘；配置后按主会话分目录存储任务状态、`<stateDir>/lessons.json` 与 `<stateDir>/trust-battery.json`。 |
| `efficiencyProfile` | `"balanced"` | 一键效率预设：`"balanced"`（默认稳健）/ `"turbo"`（一键开启 `express` + `worktree` + `autoParallelTeam` + 流式合入 + 推测流水线 + 1-Turn 内联）/ `"strict"`（高敏全阻断严审）。任何显式单项配置均优先覆盖预设。 |
| `autoParallelTeam` | `false`（`turbo` 下 `true`） | 计划通过 4-Hop Fail-Closed 可分解度校验且存在并行波次时自动启用多波次 Team 并发执行。 |
| `enableInlineReview` | `true` | 开启 1-Turn 内联审阅（严格遵守 H4.2 五门槛与 ≤16KB 零截断约束）。 |
| `enableShipAutoAccept` / `enableSpeculativePipeline` | `true` / `true` | 开启双向门 `Ship` 确定性直通（保留最终独立 LLM 验收）与 `Show` 轨 Depth-1 推测流水线（含一击熔断）。 |
| `maxParallelNodes` | `8`（范围 `1–16`） | 最大并行执行助手数（不含主会话与独立审查会话）。 |
| `enablePrechecks` | `true` | 是否在阶段上报前执行前置确定性硬检查（Windows 无 `pwsh` 时自动透明回退 `powershell`）。 |
| `precheckTimeoutMs` | `30000` | 单条前置硬检查超时（毫秒）。 |
| `reviewerModel` / `workerModel` | `null`（继承主会话） | 支持为计划/阶段/终审或执行助手配置异构模型路由（`"provider/model"` 或 `{ byKind: { plan, stage, completion } }`）。 |
| `maxStageReworks` | `3`（`0` 关闭） | 同版计划单阶段连续返工熔断上限，触发后暂停并输出升级简报。 |
| `workerIsolation` | `"none"` | 可选 `"worktree"` 为并行写入型助手启用独立 Git Worktree 物理隔离与安全合并闸门。 |
| `enableStuckDetector` | `true` | 开启行为级循环卡死检测（首次纠偏，二次熔断交由人工）。 |
| `strictClarificationGate` | `false` | 开启后，检测到高危自相矛盾或无边界破坏性需求时在规划前阻断澄清。 |

---

## 开发与测试

要求 **Node.js ≥ 22**（零外部依赖，无需 `npm install`）：

```bash
# 1. 全仓语法检查 + 客户端 7 模块零漂移校验
npm run check

# 2. 运行全量单元测试套件（72 个测试文件 / 808 项测试，覆盖状态机 / DAG / 架构适应度 / ARBITER 沙箱 / 规则编译 / Worktree / 多线程引擎 / UI 导图）
npm test
```

---

## 仓库结构

```text
├── lib/
│   ├── index.js          # DSH 服务端插件入口（<1,400 行，27 个工具 + 20 模块按需懒加载 + Slash 命令 + RPC 端点）
│   ├── client.js         # 前端面板构建产物（由 src/client/01..07 确定性拼装，零外部构建依赖）
│   └── hot-ui.js         # UI 热替换薄壳（marker: v9-pro）
├── scripts/              # 零依赖语法检查（check-syntax.mjs）、客户端打包（build-client.mjs）与性能基准（benchmark.mjs）
├── src/
│   ├── common.js         # Layer-0 零依赖共享纯函数（canonicalJson / glob / DSML 脱敏 / ReDoS 校验）
│   ├── errors.js         # 结构化错误码与可执行恢复指引
│   ├── adapter/          # 11 个模块化适配层（配置/工具、Store、队列、Worker 运行时、HTTP 路由、主守卫、Slash 命令等）
│   ├── client/           # 7 个模块化前端源码（苹果风思维导图、待人拍板收件箱、Node Inspector、离线 HTML 导出）
│   ├── commands/         # /mentor 命令解析、状态格式化与帮助文本
│   ├── plan/             # DAG 校验、<5ms 预检器、并行度分析、计划修订与变更回显
│   ├── review/           # 独立审查协议、ARBITER 反例沙箱、规则编译器、负空间探针、覆盖率账本、DSSE/SARIF
│   ├── runtime/          # 7 语言自动语法门禁、CAS 缓存、Worktree/结构化合并、Saga WAL、污点与策略级联、ROI/信任电池
│   ├── state/            # 任务状态机与单入口相变守卫
│   ├── tools/            # 内部工具处理器与并发派发原语
│   ├── rpc/              # 面板状态投影与控制指令分发
│   └── persist/          # fsync 原子落盘、每路径写串行化与按主会话隔离存储
├── test/                 # 72 个自动化测试文件（808 项测试，零外部依赖）
├── docs/assets/          # 界面预览截图
├── cordis.patch.yml      # DeepSeek Harness 插件挂载声明
├── SPEC.md               # 独立编写的行为规格说明书
├── CLEANROOM.md          # 洁净室开发边界声明与相似度审计记录
└── LICENSE               # MIT License
```

---

## 许可与洁净室声明

本项目以 **[MIT License](LICENSE)** 开源发布。所有源代码依据独立编写的行为规格（[SPEC.md](SPEC.md)）从零实现，未复制任何未授权上游源码，完整边界说明见 [CLEANROOM.md](CLEANROOM.md)。
