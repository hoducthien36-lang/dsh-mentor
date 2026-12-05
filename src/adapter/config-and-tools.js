/**
 * dsh-mentor 适配层：默认配置归一化与 27 个全局 MCP 工具参数 Schema 声明。
 */

import { DEFAULT_MAX_PARALLEL } from "../tools/parallel.js";
import { DEFAULT_PRECHECK_TIMEOUT_MS } from "../runtime/prechecks.js";
import { normalizeModelRoute } from "../runtime/model-routing.js";
import { normalizeRigor, RIGOR_TIERS } from "../runtime/rigor.js";
import {
  EFFICIENCY_PROFILES,
  COMPLETION_FUSION_MODES,
  normalizeCompletionFusionMode,
  resolveProfileDefaults,
} from "../runtime/efficiency-profile.js";

export const DEFAULTS = {
  // 2026-11-07 修 P0：默认值曾硬编码开发目录
  //   "E:/caten/projects/dsh-mentor-clean-room/data"
  // 后果：任何加载插件但不配 stateDir 的进程（单测、隔离实例、别的 profile）
  // 都会读写同一份生产任务文件，实测把 desktop 会话的任务 revision 从 4 推到 38。
  // 默认改为空 = 纯内存；需要落盘的 profile 必须显式配置（desktop 已配）。
  stateDir: "",
  // 独立审查必须给出实际检查结果；内部 handler 也默认校验清单。
  requireChecksForPass: true,
  // 默认并发只由 parallel.js 定义；失败节点返工，成功结果保留待集成。
  maxParallelNodes: DEFAULT_MAX_PARALLEL,
  // 2026-11-05 自动唤醒：审查裁决后主动把结果投给主轴，避免任务停在原地等人。
  // 默认开；设 false 完全不投递（连 agents.get 都不调），用于测试/隔离环境。
  autoWakeMain: true,
  // v0.3 ① 前置确定性硬检查门禁（默认开；仅当阶段或配置声明 prechecks 时执行）
  enablePrechecks: true,
  precheckTimeoutMs: DEFAULT_PRECHECK_TIMEOUT_MS,
  stagePrechecks: [],
  // v0.3 ② 审查/执行分模型路由（null = 继承主会话模型）
  reviewerModel: null,
  workerModel: null,
  // v0.3 ③ 阶段返工熔断上限（同一 planVersion 下单阶段连续 revise 达到上限自动暂停交给人；0 = 关闭）
  maxStageReworks: 3,
  // v0.4 并行 worker 物理隔离模式："none"（默认，共享工作区+写域守卫）| "worktree"（独立 Git worktree + 顺序合并闸门）
  workerIsolation: "none",
  // v0.5 自适应严格度（"express" | "standard" | "strict"，宿主按风险只升不降）
  defaultRigor: RIGOR_TIERS.STANDARD,
  // v0.5 宿主双模真实 Diff 审计与无侵入阶段快照（默认开）
  enableDiffAudit: true,
  // v0.5 离线零依赖防改测试静态扫描（默认开）
  enableTamperScan: true,
  // v0.5 零配置改动文件安全语法检查（仅 execFile 直接二进制，绝不跑 package.json 脚本）
  enableAutoSyntaxPrecheck: true,
  // v0.6 Strict 级 RETRACE 反向盲审（默认开，仅在 strict / attempt>=2 / 未声明改动时触发）
  enableRetrace: true,
  // v0.6 实时回合内 5 模式死循环检测（主会话 + Worker 看门狗）
  enableStuckDetector: true,
  // v0.6 模糊需求前置澄清 / 弃权门（默认开启提示；strictClarificationGate=true 时对阻断项要求人工批准）
  enableAmbiguityGate: true,
  strictClarificationGate: false,
  // v1.0 本地 ATIF v1.8 轨迹自动落盘（需配置 stateDir）
  enableAtifTrace: true,
  // v1.0 Strict 墙内可选 Diff 范围增量变异测试（默认关闭，需显式开启或人工 /mentor mutate）
  enableDiffMutation: false,
  // v1.0 外部 MCP 工具 Schema 哈希固定防 Rug-Pull 投毒
  enableMcpSchemaPin: true,
  // v2.0 M0 跨工具会话污点追踪（Mini-TFA）与 5 级确定性命令策略级联
  enableTaintGuard: true,
  enableCommandPolicy: true,
  // v2.0 M1 高精度验证核（零增量拦截 / 反向导入影响面 / AI Slop 粘贴检测）
  enableZeroDeltaGuard: true,
  enableBlastRadius: true,
  enableSlopDetector: true,
  // v2.1 高吞吐多线程配置开关（P0：一键档位 efficiencyProfile: balanced | turbo | strict，显式字段优先覆盖预设）
  efficiencyProfile: EFFICIENCY_PROFILES.BALANCED,
  enableInlineReview: true,
  enableCompletionFusion: COMPLETION_FUSION_MODES.SINGLE_STAGE,
  // v2.3 Fast-First Triage 与异步乐观计划审（turbo 默认开，balanced 默认稳妥阻塞计划审）
  enableFastTriage: true,
  enableOptimisticPlanReview: false,
  enableDenialResampling: false,
  enableScopedTestPrecheck: true,
  enableHazardExtractor: true,
  allowDirtyWaveBase: true,
  enableStructuralMerge: true,
  enablePostWaveIntegration: true,
  enableShipAutoAccept: true,
  enableSpeculativePipeline: true,
  enableWorkerLocalPrecheck: true,
  enableWorktreeStreamingMerge: true,
  autoParallelTeam: false,
};

export function normalizeConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const { efficiencyProfile, preset } = resolveProfileDefaults(cfg.efficiencyProfile);
  return {
    efficiencyProfile,
    stateDir: typeof cfg.stateDir === "string" ? cfg.stateDir : DEFAULTS.stateDir,
    requireChecksForPass:
      typeof cfg.requireChecksForPass === "boolean"
        ? cfg.requireChecksForPass
        : DEFAULTS.requireChecksForPass,
    // 并行派发并发上限：1..16，具体边界校验在 src/tools/parallel.js
    maxParallelNodes:
      Number.isInteger(cfg.maxParallelNodes) && cfg.maxParallelNodes >= 1 && cfg.maxParallelNodes <= 16 ? cfg.maxParallelNodes : DEFAULTS.maxParallelNodes,
    reviewTimeoutMs: Number.isFinite(cfg.reviewTimeoutMs) && cfg.reviewTimeoutMs >= 1000 ? cfg.reviewTimeoutMs : 600000,
    workerTimeoutMs: Number.isFinite(cfg.workerTimeoutMs) && cfg.workerTimeoutMs >= 1000 ? cfg.workerTimeoutMs : 1200000,
    // 自动唤醒：默认开；设 false 完全不投递（连 agents.get 都不调）
    autoWakeMain: typeof cfg.autoWakeMain === "boolean" ? cfg.autoWakeMain : DEFAULTS.autoWakeMain,
    enablePrechecks: typeof cfg.enablePrechecks === "boolean" ? cfg.enablePrechecks : DEFAULTS.enablePrechecks,
    precheckTimeoutMs: Number.isFinite(cfg.precheckTimeoutMs) && cfg.precheckTimeoutMs >= 1000 ? cfg.precheckTimeoutMs : DEFAULTS.precheckTimeoutMs,
    stagePrechecks: Array.isArray(cfg.stagePrechecks) ? cfg.stagePrechecks : DEFAULTS.stagePrechecks,
    ...(typeof cfg.precheckRunner === "function" ? { precheckRunner: cfg.precheckRunner } : {}),
    reviewerModel: normalizeModelRoute(cfg.reviewerModel),
    workerModel: normalizeModelRoute(cfg.workerModel),
    maxStageReworks: Number.isInteger(cfg.maxStageReworks) && cfg.maxStageReworks >= 0 && cfg.maxStageReworks <= 20
      ? cfg.maxStageReworks
      : DEFAULTS.maxStageReworks,
    workerIsolation: cfg.workerIsolation === "worktree" ? "worktree" : cfg.workerIsolation === "none" ? "none" : preset.workerIsolation,
    defaultRigor: cfg.defaultRigor !== undefined ? normalizeRigor(cfg.defaultRigor, preset.defaultRigor) : preset.defaultRigor,
    enableDiffAudit: typeof cfg.enableDiffAudit === "boolean" ? cfg.enableDiffAudit : DEFAULTS.enableDiffAudit,
    enableTamperScan: typeof cfg.enableTamperScan === "boolean" ? cfg.enableTamperScan : DEFAULTS.enableTamperScan,
    enableAutoSyntaxPrecheck: typeof cfg.enableAutoSyntaxPrecheck === "boolean" ? cfg.enableAutoSyntaxPrecheck : DEFAULTS.enableAutoSyntaxPrecheck,
    enableRetrace: typeof cfg.enableRetrace === "boolean" ? cfg.enableRetrace : DEFAULTS.enableRetrace,
    enableStuckDetector: typeof cfg.enableStuckDetector === "boolean" ? cfg.enableStuckDetector : DEFAULTS.enableStuckDetector,
    enableAmbiguityGate: typeof cfg.enableAmbiguityGate === "boolean" ? cfg.enableAmbiguityGate : DEFAULTS.enableAmbiguityGate,
    strictClarificationGate: typeof cfg.strictClarificationGate === "boolean" ? cfg.strictClarificationGate : DEFAULTS.strictClarificationGate,
    enableAtifTrace: typeof cfg.enableAtifTrace === "boolean" ? cfg.enableAtifTrace : DEFAULTS.enableAtifTrace,
    enableDiffMutation: typeof cfg.enableDiffMutation === "boolean" ? cfg.enableDiffMutation : DEFAULTS.enableDiffMutation,
    ...(cfg.mutationTestSpec && typeof cfg.mutationTestSpec.file === "string" ? { mutationTestSpec: cfg.mutationTestSpec } : {}),
    enableMcpSchemaPin: typeof cfg.enableMcpSchemaPin === "boolean" ? cfg.enableMcpSchemaPin : DEFAULTS.enableMcpSchemaPin,
    enableTaintGuard: typeof cfg.enableTaintGuard === "boolean" ? cfg.enableTaintGuard : DEFAULTS.enableTaintGuard,
    enableCommandPolicy: typeof cfg.enableCommandPolicy === "boolean" ? cfg.enableCommandPolicy : DEFAULTS.enableCommandPolicy,
    enableZeroDeltaGuard: typeof cfg.enableZeroDeltaGuard === "boolean" ? cfg.enableZeroDeltaGuard : DEFAULTS.enableZeroDeltaGuard,
    enableBlastRadius: typeof cfg.enableBlastRadius === "boolean" ? cfg.enableBlastRadius : DEFAULTS.enableBlastRadius,
    enableSlopDetector: typeof cfg.enableSlopDetector === "boolean" ? cfg.enableSlopDetector : DEFAULTS.enableSlopDetector,
    enableInlineReview: typeof cfg.enableInlineReview === "boolean" ? cfg.enableInlineReview : preset.enableInlineReview,
    enableCompletionFusion: cfg.enableCompletionFusion !== undefined
      ? normalizeCompletionFusionMode(cfg.enableCompletionFusion, preset.enableCompletionFusion)
      : preset.enableCompletionFusion,
    enableFastTriage: typeof cfg.enableFastTriage === "boolean" ? cfg.enableFastTriage : preset.enableFastTriage,
    enableOptimisticPlanReview: typeof cfg.enableOptimisticPlanReview === "boolean" ? cfg.enableOptimisticPlanReview : preset.enableOptimisticPlanReview,
    enableDenialResampling: typeof cfg.enableDenialResampling === "boolean" ? cfg.enableDenialResampling : (preset.enableDenialResampling ?? DEFAULTS.enableDenialResampling),
    enableScopedTestPrecheck: typeof cfg.enableScopedTestPrecheck === "boolean" ? cfg.enableScopedTestPrecheck : DEFAULTS.enableScopedTestPrecheck,
    enableHazardExtractor: typeof cfg.enableHazardExtractor === "boolean" ? cfg.enableHazardExtractor : DEFAULTS.enableHazardExtractor,
    allowDirtyWaveBase: typeof cfg.allowDirtyWaveBase === "boolean" ? cfg.allowDirtyWaveBase : preset.allowDirtyWaveBase,
    enableStructuralMerge: typeof cfg.enableStructuralMerge === "boolean" ? cfg.enableStructuralMerge : preset.enableStructuralMerge,
    enablePostWaveIntegration: typeof cfg.enablePostWaveIntegration === "boolean" ? cfg.enablePostWaveIntegration : preset.enablePostWaveIntegration,
    enableShipAutoAccept: typeof cfg.enableShipAutoAccept === "boolean" ? cfg.enableShipAutoAccept : preset.enableShipAutoAccept,
    enableSpeculativePipeline: typeof cfg.enableSpeculativePipeline === "boolean" ? cfg.enableSpeculativePipeline : preset.enableSpeculativePipeline,
    enableWorkerLocalPrecheck: typeof cfg.enableWorkerLocalPrecheck === "boolean" ? cfg.enableWorkerLocalPrecheck : preset.enableWorkerLocalPrecheck,
    enableWorktreeStreamingMerge: typeof cfg.enableWorktreeStreamingMerge === "boolean" ? cfg.enableWorktreeStreamingMerge : preset.enableWorktreeStreamingMerge,
    autoParallelTeam: typeof cfg.autoParallelTeam === "boolean" ? cfg.autoParallelTeam : preset.autoParallelTeam,
  };
}

/**
 * 逐条参数用「属性映射」：每个键一个属性 spec。
 *
 * 真机约束（假 ctx 测试发现不了）：required 只能写 `true` 或**整个省略**，
 * 显式写 required:false 会被 compilePropertyMap 拒绝，报
 *   JsonSchemaError: parameters.X.required must be true when present
 */
export const prop = (type) => (desc, required = false) => ({
  type,
  description: desc,
  ...(required ? { required: true } : {}),
});
export const S = prop("string");
export const N = prop("number");
export const A = prop("array");

/** taskId 是可选校验参数：SPEC §4 要求各工具带它，本实现据此核对任务身份 */
export const TASK_ID = () => S("目标任务 id；单任务实现下传入即核对，缺省用当前任务");

export const TOOLS = {
  mentor_work_mode: {
    description: "收到目标时选择工作方式。已知校验走现有工具，根因未知先诊断，多项独立交付启用团队。",
    parameters: { taskId: TASK_ID(), workClass: S("同类任务的稳定名称，用于查本项目实测数据"), workspaceRoot: S("尚未建任务时的项目绝对路径"), stages: { type: "array", description: "已知计划时传入依赖和写入路径，按可同时执行的阶段推荐。", items: {
      type: "object", additionalProperties: false, properties: { id: S("阶段编号", true), dependsOn: { type: "array", items: { type: "string" } },
        writePaths: { type: "array", items: { type: "string" } } } } },
      requiresIndependentReview: prop("boolean")("用户是否明确要求独立审查"),
      independentOutputs: N("尚无计划时，可同时开工且有独立成果的交付数量"), unknownCause: prop("boolean")("是否需要定位未知根因"),
      verifier: S("已有验证器。审查暂停恢复用 review-recovery") },
  },
  mentor_team_start: {
    description: "启用团队自动执行。计划通过后自动派工，各阶段独立上报和审查，下游就绪立即接力。诊断模式先记录待证假设。",
    parameters: { taskId: TASK_ID(), mode: S("team 或 diagnosis") },
  },
  mentor_team_direction: {
    description: "调整指定阶段的执行方向。暂停时只挂起这一阶段；可恢复或重试。改变用户目标或交付标准时用计划修订。",
    parameters: { taskId: TASK_ID(), stageId: S("阶段编号", true), direction: S("新方向和依据", true),
      hold: prop("boolean")("暂缓这个阶段") },
  },
  mentor_team_note: {
    description: "向团队发布产物、观察、决定或待证假设。用 toStageId 定向交给受影响阶段。",
    parameters: { taskId: TASK_ID(), kind: S("artifact / observation / hypothesis / decision", true), text: S("简洁说明", true),
      evidence: S("原始证据或产物位置"), nextCheck: S("用于证伪假设的下一步观察"), toStageId: S("接收阶段"),
      receiptCriterionIds: {type:"array",items:{type:"string"},description:"助手可附上已实际取得的本阶段宿主回执"},
      onRefuted: {type:"object",additionalProperties:false,description:"主会话可约定有指定回执推翻假设时暂缓或改派路线",properties:{
        stageId:S("调整哪个阶段",true),criterionId:S("所需回执验收项",true),action:S("hold 或 redirect",true),direction:S("新的方向和依据",true)}},
      replaces: S("复核后更正自己先前的观察时，填写旧观察编号，并给出新证据"),
      hypothesisId: S("仅在核对已发布的假设时填写它的编号"), outcome: S("填写 hypothesisId 时使用 supports / refutes / inconclusive") },
  },
  mentor_team_context: {
    description: "读取定向协作信息、依赖成果和本项目已经完成的相关工作经验。",
    parameters: { taskId: TASK_ID(), stageId: S("接收阶段编号"), query: S("筛选历史经验的关键词") },
  },
  mentor_verify_review_recovery: {
    description: "验证 Mentor 自身的暂停恢复时直接调用。用内存任务走暂停、恢复、旧裁决提交、新裁决和消息投递，逐项返回结果。使用模拟宿主，不需要新建文件、暂停当前任务或等待用户。",
    parameters: {
      taskId: TASK_ID(),
      note: S("验证备注，可省略"),
    },
  },
  mentor_task_create: {
    description: "创建受督导任务。逐项验收目标可通过 acceptanceGoals 登记，返回的 requiredCriteria 必须分配到阶段。如果只是验证导师自身的暂停恢复，直接调用 mentor_verify_review_recovery。",
    parameters: {
      objective: S("任务目标陈述", true),
      acceptanceGoals: A("用户明确要求逐项核验的结果，每项一段原文。未单列目标时可省略。"),
      lessonQuery: S("从本工作区检索以往整改经验的关键词"),
      workspaceRoot: S("项目绝对目录。省略时读取当前会话工作目录；会话仍在 Harness 默认目录时请显式指定目标项目。"),
      userMessageSeq: N("触发本任务的人类消息序号"),
      // 可选参数不能显式写 required:false —— 真机 schema 会拒（见
      // test 里那条「可选参数不得显式带 required:false」的防回归）
      workClass: S("同类工作共用的名称，例如权限验证、界面修复"),
      rigor: S("可选严格度：express（小修快速，跳过计划审查）/ standard（默认）/ strict（严格）；宿主按实际改动风险只升不降"),
      requireApproval: prop("boolean")(
        "true 时计划提交后停在 awaiting-approval 等 mentor_task_approve；缺省自动批准",
      ),
    },
  },
  mentor_task_status: {
    description:
      "读取当前任务快照：阶段、计划、节点运行、就绪节点与未解决问题清单。传 findingId 可单查一条整改项。快照过大时宿主会截断中段——用 reportId 精确取回某条阶段报告全文（只回该条、不附带整快照），或用 stageId 只看某个阶段、limit 控制每个阶段回最近几条报告（默认 3，单条截前 4000 字符）。返回体带 snapshotBytes / snapshotTruncated / omitted，说明这次在 24KB 预算内裁掉了什么。被裁掉的大报告用 { reportId, offset, maxBytes } 按 UTF-8 分片续读到 nextOffset 为 null，服务端会把已读累计进本审查作业的 readCoverage；只有读全（complete）才能提交裁决。返回值带 reportTotal / reportsTruncated 说明是否发生分页。助手用 workerId 单查其完整记录（含 report 原文）。审查作业默认返回最近 12 条摘要（limit 可缩小），用 reviewJobId 可单查该作业的派发状态、通知、正文与裁决。独立审查须先读取完整任务快照，或用 stageId 读取本阶段快照；仅查 findingId / reportId / reviewJobId / workerId 不计为已读任务。",
    parameters: {
      taskId: TASK_ID(),
      findingId: S("只看这条 finding"),
      stageId: S("只看这个阶段的运行、审查、问题和通知记录"),
      reportId: S("只回这条阶段报告的全文（形如 rep_xxx）；大快照被截断时用它取回证据"),
      reviewJobId: S("只回这次审查的派发记录、通知、输出与裁决；不附带整快照，不计为已读取任务"),
      workerId: S("只回这个助手的完整记录（键为 workers[].key 或 sessionId）；不附带整快照"),
      offset: { type: "number", description: "配合 reportId 分片续读：UTF-8 字节起点，默认 0" },
      maxBytes: { type: "number", description: "配合 reportId 分片续读：单次最多返回的 UTF-8 字节数，默认整条" },
      limit: { type: "number", description: "每阶段报告条数默认 3；显式指定时也限制审查历史条数（最多 12）" },
    },
  },
  mentor_plan_submit: {
    description:
      "提交 criteria 与 stages 组成的计划 DAG。会做引用完整性、依赖环、writePaths 冲突等校验，不通过返回详细错误清单。",
    parameters: {
      taskId: TASK_ID(),
      criteria: A("验收项数组：{id,text,observe?}。要用本阶段助手的宿主记录验收工具行为时声明 observe:{tool,outcome,target?,errorCode?,error?,errorContains?}，outcome 是 success/error/unavailable；target 是精确文件路径，权限拒绝优先用 errorCode（如 worker-write-outside-owned-paths），非守卫错误可用 errorContains 匹配子串，error 兼容既有拒绝原文。verifyAt 默认 stage；整体验收项用 completion，须验证实际自动返工用 completion-recheck。后二者保留在 criteria，不放入阶段 criterionIds。文件改动本身另设阶段项。这些条目自动保留。其余验收项写可观察结果；小任务可共用一份实跑记录。仅在用户明确要求时把逐行引用、重复抄录或单独报告格式列为交付条件", true),
      stages: A("阶段数组：{id,title,description,criterionIds,dependsOn,writePaths,receiptInputs?,prechecks?}。要求两名助手直接交接时，在接收阶段声明 receiptInputs:[{stageId,criterionId}]，直接依赖发送阶段，两端由助手执行。可声明 prechecks（命令字符串或 {id?,label?,command,cwd?,timeoutMs?} 数组），在提交阶段证据前先跑确定性硬检查，未通过直接拦截而不消耗审查会话。明确真实依赖和相互独立的文件范围以便并行", true),
    },
  },
  mentor_plan_amend: {
    description:
      "修订已生效的计划（active / reviewing 阶段可用）。必须带 reason；修订会 planVersion+1 并记入 amendments[]，供审查看「计划为什么变了」。传 criteria/stages 只覆盖给出的那部分。",
    parameters: {
      taskId: TASK_ID(),
      reason: S("为什么改计划（必填，会留痕）", true),
      criteria: A("新的验收项数组；stage 为阶段项，verifyAt 为 completion 或 completion-recheck 的项只归整体验收。缺省保持原样"),
      stages: A("新的阶段数组；缺省保持原样"),
    },
  },
  mentor_stage_report: {
    description:
      "为某个阶段提交证据。会校验 stage 存在、attempt 与当前一致、前置阶段已接受；并按 SPEC §2.6 报告门槛校验：全文证据按文件登记指纹，片段证据逐字核对；planVersion 必须等于当前计划版本、本任务不得存在未响应的 finding。通过后状态置 reported 等待审查。",
    parameters: {
      taskId: TASK_ID(),
      stageId: S("阶段 id", true),
      attemptRef: S("核对成果时从状态的 reportBindings、开始阶段或派工回执原样传入；重做与助手交付须绑定本轮"),
      attempt: N("兼容旧调用的尝试号；新调用使用 attemptRef"),
      evidence: S("简述结论、实际操作与限制。行号由 evidenceRefs 记录，正文无需重复列行号", true),
      evidenceRefs: A(
        "全文验收（如零依赖、无 CLI 副作用）每个文本文件只传一次 {file,scope:'file'}，不列逐行引用。局部事实用 {file,snippet}，只在多行命中时补 line。可加 criterionIds 将引用绑定到具体结论；全部由已声明的助手回执验证时可传空数组。",
        true,
      ),
      planVersion: N("本报告依据的计划版本（必填，须等于当前 planVersion）", true),
      receiptCallIds: {type:"array",items:{type:"string"},description:"可选。主会话自执行（建议先 mentor_node_start）与助手执行均会自动从宿主事件流绑定匹配的 observe 工具回执；仅需限定特定调用时再显式传入 callId"},
      summary: S("一句话说明"),
      integrationEvidence: S("核对助手交付（或并行）成果后的汇总验证结论，awaiting-integration 阶段必填"),
      quotes: A("自证引文数组：每条必须在 evidence 里逐字出现，否则拒收并列未命中片段"),
    },
  },
  mentor_completion_request: {
    description:
      "请求完成任务。前置条件：全部阶段 accepted、无未关闭的 blocking finding、最近裁决 pass、处于 reviewing。",
    parameters: { taskId: TASK_ID(), evidence: S("整体交付物、验收结果与限制", true) },
  },
  mentor_finding_respond: {
    description:
      "响应一条整改项。注意：响应不等于关闭，只有后续 pass 审查显式复核才会关闭。",
    parameters: {
      taskId: TASK_ID(),
      findingId: S("整改项 id", true),
      summary: S("响应说明", true),
      evidenceIds: A("关联证据 id 数组（必须是本任务真实存在的 report / review / finding id，否则拒收）"),
    },
  },
  mentor_finding_close: {
    description:
      "强制关闭一条整改项（用户侧出口）。不需要 responded 状态、不需要审查复核，用于 reviewer 迟迟不给 markedResolved 导致任务被 blocking finding 挡死的情况。已关闭时幂等返回。",
    parameters: {
      taskId: TASK_ID(),
      findingId: S("整改项 id", true),
      reason: S("关闭理由（会记入 finding.closeReason）"),
    },
  },
  mentor_review_apply: {
    description:
      "应用一次审查裁决（pass 或 revise）。revise 须带新 findings 或引用尚未解决的 existingFindingIds，不能只因旧问题未关闭而重复新建问题。可用 markedResolved 显式复核关闭已响应的整改项（仅限 pass）。findings 里的结构化项若带 quotes，会用被审阶段最近一次 evidence 逐字校验引文，失真即拒收（E_QUOTE_NOT_FOUND）。",
    parameters: {
      taskId: TASK_ID(),
      reviewJobId: S("独立审查编号", true),
      kind: S("plan、stage 或 completion", true),
      planVersion: N("审查绑定的计划版本", true),
      stageId: S("阶段 id", true),
      attempt: N("兼容旧调用；省略时由 reviewJobId 绑定"),
      verdict: S("pass 或 revise", true),
      findings: A("问题清单，字符串或 {id,severity,text,quotes,anchor?,counterexample?:{file?,probeCode}}；带 quotes 时校验引文，带 counterexample 时由宿主在零 FS 沙箱实跑验证"),
      completionOnlyCriterionId: S("本阶段被要求拿出仅整体验收才会产生的证据时，revise 并填写对应验收项；主会话将修订计划"),
      existingFindingIds: A("revise 时引用仍未解决的旧 finding id；不会重复新建，也不会关闭问题"),
      markedResolved: A("本次复核确认解决的 finding id 数组；completion 复核阶段问题须用 checks.findingIds/reportIds 绑定当前报告"),
      evidenceText: S("被审原文；缺省取该阶段最近一次上报的 evidence"),
      checks: A("实际检查结果：{source,criterion,criterionIds,observation,status,findingIds?,reportIds?,recheckId?}；pass 须覆盖全部验收项；completion 关闭阶段问题时须同时绑定问题 id、当前阶段 report id 和阶段验收项"),
      escalate: prop("boolean")("仅 Fast-First Triage 快审模型可用：若发现高危疑点需完整推理模型深度复审，置 true 触发透明升档"),
      escalateReason: S("escalate=true 时说明需升档深度复审的疑点"),
    },
  },
  mentor_rework_stage: {
    description:
      "主动返工一个已接受的阶段。与「审查判 revise」的区别：revise 是裁决的被动结果，本工具是主动发起（例如上游阶段本身没被质疑、但判断它需要重做）。该阶段置 rework 且 attempt+1；传递依赖它的、当前已 accepted 的后继阶段会一并失效，防止拿旧结果继续推进。返回新的 readyNodes。",
    parameters: {
      taskId: TASK_ID(),
      stageId: S("要返工的阶段 id", true),
    },
  },

  mentor_delegate_nodes: {
    description:
      `并行派发一批就绪阶段。校验 stageIds 非空、无重复、在就绪集内，以及并发上限（1..16，默认 ${DEFAULT_MAX_PARALLEL}）和写域冲突。计划版本、批次与尝试号由运行时绑定并在内部回填时校验。默认受理后立即返回；助手完成时通知主会话，可先集成已返回的阶段。关闭自动唤醒或指定 waitForCompletion 时，本次调用等待最终回执。执行失败可能暂停任务；worker 不提供 shell。`,
    parameters: {
      taskId: TASK_ID(),
      stageIds: A("要并行派发的阶段 id 列表（必须都在当前就绪集内）", true),
      maxParallel: N(`并发上限（1..16，缺省取配置，默认 ${DEFAULT_MAX_PARALLEL}）`),
      waitForCompletion: prop("boolean")("等待整批完成并直接返回助手报告"),
    },
  },

  mentor_node_start: {
    description:
      "可选：记录主轴开始某个就绪阶段，用于进度展示（不改验收语义，不上报也能直接 mentor_stage_report）。对齐旧 supervisor 的 task_start_node。阶段必须存在且当前就绪；同一 attempt 重复调用幂等返回 duplicate。",
    parameters: {
      taskId: TASK_ID(),
      stageId: S("阶段 id", true),
      attempt: N("当前尝试号；阶段还没跑过时省略即视为 1"),
    },
  },

  /* ---- 控制接口（2026-11-04 新增，对齐旧 supervisor 的 task-* 命令） ---- */

  mentor_task_approve: {
    description:
      "批准当前计划：awaiting-approval → active。对应旧 supervisor 的 task-approve。非 awaiting-approval 阶段调用会明确报错而不是静默改状态；同一版计划重复批准幂等返回 duplicate。传 planVersion 可拒绝陈旧的批准。",
    parameters: {
      taskId: TASK_ID(),
      planVersion: N("要批准的计划版本；传了就必须与当前 planVersion 一致，否则视为陈旧批准"),
    },
  },
  mentor_task_pause: {
    description:
      "暂停当前任务：记下暂停前的状态后置为 paused，之后所有写操作（上报证据、提交计划、落审查裁决等）都会被拒。对应旧 supervisor 的 task-pause。用 mentor_task_resume 恢复。此操作会结束自动推进，验证暂停恢复请用 mentor_verify_review_recovery。",
    parameters: {
      taskId: TASK_ID(),
      reason: S(
        "暂停原因，必须是枚举：user / decision / review-fault / restart / recovery-stalled / planning-stalled / recovery-failed / supervisor-stopped（缺省 user）",
      ),
    },
  },
  mentor_task_resume: {
    description:
      "恢复暂停的任务，精确回到暂停前的状态（planning / awaiting-approval / active / reviewing）。自动重新派发本次暂停打断且仍有效的审查。导师被关闭时先 mentor_task_on。",
    parameters: { taskId: TASK_ID() },
  },
  mentor_task_clear: {
    description:
      "归档当前任务（Clear）：任何状态（含已完成）都能归档，phase 置 archived 并保留全部记录。对应旧 supervisor 的 task-clear。已归档时幂等返回 duplicate。归档后状态条不再显示该任务。",
    parameters: {
      taskId: TASK_ID(),
      reason: S("归档原因（缺省 user-clear）"),
    },
  },
  mentor_task_off: {
    description:
      "关闭导师：只把 enabled 置 false，phase 与任务记录原样保留。对应旧 supervisor 的 task-off。关闭后所有写操作被拒，但仍可查看状态与归档。",
    parameters: { taskId: TASK_ID() },
  },
  mentor_task_on: {
    description:
      "重新启用导师：只把 enabled 置 true，不会自动恢复任务。对应旧 supervisor 的 task-on。若任务仍在 paused，需再调 mentor_task_resume。",
    parameters: { taskId: TASK_ID() },
  },
};

/** 已注册的工具名（供测试与诊断使用） */
// 强制关闭只由人工 /mentor close 执行，不向模型注册此工具。
delete TOOLS.mentor_finding_close;
TOOLS.mentor_review_retry={description:"重新派发失败或超时的独立审查（可选 fastTriage=true 强制走低延迟快审模型）",parameters:{taskId:TASK_ID(),reviewJobId:S("失败审查编号"),fastTriage:prop("boolean")("true 时优先切到同家族快模型重跑")}};
TOOLS.mentor_workspace_set={description:"为旧任务绑定正确项目目录；不能在工作或审查运行中更换",parameters:{taskId:TASK_ID(),workspaceRoot:S("项目绝对目录",true)}};
TOOLS.mentor_review_waive={description:"人工放行本版计划里已失败的独立审查，之后主会话才能兜底裁决（会写入 reviewWaivers，裁决结果标记 selfReviewed）。只有人能调：模型侧调用一律被拒。",parameters:{taskId:TASK_ID(),reason:S("放行理由（必填，会记进 waivers 与 review）",true),reviewJobId:S("要放行的失败审查编号；缺省取当前版本最近一条 failed")}};
TOOLS.mentor_task_continue={description:"重试向主会话投递续跑提示",parameters:{taskId:TASK_ID()}};
export const TOOL_NAMES = Object.freeze(Object.keys(TOOLS));
