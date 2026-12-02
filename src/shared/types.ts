import type { ModelSlot, ProviderId } from './providers.js'

/**
 * v2 共享类型（M1 最小集）：LLM 消息/工具、模型配置、服务器状态、用量记账。
 * 输入类型与枚举在 contract.ts（zod 单一事实源），这里只放纯数据形状。
 */

// ── LLM 消息（协议中立内部形态；OpenAI 转换在 main/llmOpenai.ts） ──────────

export interface TextBlock {
  type: 'text'
  text: string
}

export interface ToolUseBlock {
  type: 'tool_use'
  id: string
  name: string
  input: Record<string, unknown>
}

export interface ToolResultBlock {
  type: 'tool_result'
  tool_use_id: string
  content: string
  is_error?: boolean
}

export type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock

export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string | ContentBlock[]
  /** assistant 的思考链：思考模式带工具的续轮必须原样回传（DeepSeek 文档要求）；思考关闭时不带 */
  reasoning?: string
}

export interface ToolDef {
  name: string
  description: string
  input_schema: Record<string, unknown>
}

export interface UsageInfo {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
}

export interface ChatResult {
  text: string
  /** 思考链全文（网关 reasoning 字段或 <think> 标签剥出） */
  thinking?: string
  usage: UsageInfo
  model: string
  stopReason: string | null
  durationMs: number
  headers: Record<string, string>
  toolUses: Array<{
    id: string
    name: string
    input: Record<string, unknown>
    /** 参数 JSON 解析失败标记（input 已清空，调用方不得执行）：truncated=输出被长度上限截断，invalid=JSON 不完整或非法 */
    inputError?: 'truncated' | 'invalid'
    /** 解析失败时留下的原始片段（截断的 finish 从里面抢救已完整的文本） */
    rawInput?: string
  }>
}

// ── 模型配置 ─────────────────────────────────────────────────────────────────

/** 槽位路由：undefined 回退 director 槽 */
export type ModelRouting = Partial<Record<ModelSlot, { provider: ProviderId; model: string }>>

export interface ProviderProfile {
  baseUrl: string
  defaultModel: string
  /** 逗号/换行分隔的自定义模型清单（手机端输入方便） */
  customModels: string
}

export interface SettingsView {
  provider: ProviderId
  profiles: Record<ProviderId, ProviderProfile>
  configuredProviders: ProviderId[]
  /** 当前 provider 的 API Key 掩码（形如 sk-***abcd），未配置为 null */
  apiKeyMasked: string | null
  routing: ModelRouting
}

// ── 服务器状态 ───────────────────────────────────────────────────────────────

export interface ServerStatus {
  running: boolean
  port: number
  /** 局域网/Tailscale 可达地址（含端口），无则 null */
  url: string | null
  lanReachable: boolean
  clients: number
  /** 服务器版本（package.json version） */
  version: string
  /** 进程运行秒数 */
  uptimeS: number
  error: string | null
}

// ── 模型探测 / 用量 ─────────────────────────────────────────────────────────

export interface ModelProbeResult {
  source: 'endpoint' | 'builtin'
  models: string[]
}

export interface UsageRecord {
  ts: number
  model: string
  /** 记账分类：槽位名（director/writer/reviewer/utility）或 'chat' */
  purpose: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  durationMs: number
  ratelimit?: Record<string, string>
}

export interface WindowStats {
  windowStart: number
  requests: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
}

export interface GroupStats extends Omit<WindowStats, 'windowStart'> {
  key: string
}

export interface UsageStats {
  window5h: WindowStats
  totals: Omit<WindowStats, 'windowStart'>
  byDay: GroupStats[]
  byModel: GroupStats[]
  byPurpose: GroupStats[]
}

/** 数据目录里的一份备份（操作前快照 / 手动备份 / 每日备份） */
export interface BackupEntry {
  name: string
  kind: 'op' | 'daily'
  /** 备份由来：daily / manual / pre-migrate / pre-restore / del-chapter / card-<id> … */
  tag: string
  size: number
  /** 备份时间戳 */
  at: number
  /** 排序键（时间 + 同秒序号） */
  key: string
}

// ── 范文（完整书入库，agent 经工具节选翻阅） ────────────────────────────────

/** 已入库范文（samples 表行，content 全文仅经 getSample/read_sample 工具取） */
export interface SampleInfo {
  id: string
  name: string
  chars: number
  preview: string
  createdAt: number
  /** 结构化出的章节数（导入时自动切节；资料段不计入） */
  chapterCount?: number
}

/**
 * 导入结果：name 是最终入库的书名。范文只增不改——同名已存在时不覆盖，
 * 另存为「名（2）」，并带上原来的书名让手机端提示作者。
 */
export interface SampleImportResult extends SampleInfo {
  /** 发生了重名另存时的原书名（没另存就不带） */
  originalName?: string
}

/** imports 目录待导入文件（只 stat + 读文件头，不读全文，故无精确字数） */
export interface SampleFileInfo {
  fileName: string
  sizeBytes: number
  preview: string
}

/** 范文结构节（阅读目录条目；start/end 为全文偏移，供 sample:readText 取正文） */
export interface SampleSectionView {
  kind: 'chapter' | 'section'
  label: string
  start: number
  end: number
  chars: number
}

/** 关键词全文命中（index 为全文偏移，snippet 为上下文摘句） */
export interface SampleSearchHit {
  label: string
  index: number
  snippet: string
}

/** sample:readText 取到的正文窗口 */
export interface SampleText {
  from: number
  chars: number
  text: string
}

// ── 领域模型：分叉树（DECISIONS.md D1-D6 / B6-B8 / W9 / W12） ────────────────

export interface Book {
  id: string
  title: string
  intro: string
  genre: string
  /** 文风卡（B3）：名称+参考样本+风格要点 */
  styleName: string
  styleSample: string
  styleNotes: string
  /** 绑定的完整范文（samples.id，agent 经 read_sample 工具翻阅） */
  styleSampleSource: string
  /** 绑定的范文数组（多本；styleSampleSource 为旧单值兼容字段，逻辑一律以此数组为准） */
  sampleSources: string[]
  /** 章节目标字数（B4，agent 微调 ±20%） */
  targetWords: number
  /** 剧情红线（B2）：走向/正文/新线永远避开 */
  redlines: string[]
  /** 正向词（多用倾向的词/意象/表达，写作时反复注入） */
  positiveWords: string[]
  /** 负向词（禁用词，写作时反复注入+自检硬闸） */
  negativeWords: string[]
  /** 计划模式：写章前先出计划书等作者批准 */
  planMode: boolean
  /** 草稿书：创建后用户还没发过言；一旦发言即转正（前端各列表一律过滤） */
  draft: boolean
  activeLineId: string
  archived: boolean
  createdAt: number
  updatedAt: number
}

export interface StoryLine {
  id: string
  bookId: string
  /** 主线为空串 */
  parentLineId: string
  /** 分叉点的章（主线为空串；跨线引用） */
  forkChapterId: string
  /** 分叉点章的序号（主线/未知为 -1）：分叉点章被删后的兜底切点 */
  forkOrder: number
  /** agent 自动起（如「复仇线」）；主线固定「主线」 */
  name: string
  note: string
  createdAt: number
}

export interface ChapterMeta {
  /** 用户选定的走向（卡片或自由输入） */
  direction?: { source: 'card' | 'free'; cardIndex?: number; text: string }
  outline?: ChapterOutline
  scenes?: Scene[] | null
  [key: string]: unknown
}

export interface Chapter {
  id: string
  lineId: string
  /** 前一章（本线内链式；分叉线首章指向父线分叉点） */
  parentChapterId: string
  orderNo: number
  title: string
  content: string
  wordCount: number
  /** 本章摘要（章纪要：并进前情梗概，也作近章细记；改稿后后台按新正文重写） */
  summary: string
  meta: ChapterMeta
  createdAt: number
  updatedAt: number
}

export interface ChapterVersion {
  id: string
  chapterId: string
  content: string
  /** 留底原因（哪类任务、任务 id） */
  reason: string
  wordCount: number
  /** 旧版的章题与纪要（v6 起；更早的留底行为空 = 恢复时保持现值） */
  title: string
  summary: string
  createdAt: number
}

/** 内置设定卡类别（slug）；类别可自由扩展——自定义类别建议 2-6 字中文词，空类别自动消失 */
export type CardKind = 'geography' | 'faction' | 'history' | 'power' | 'item' | 'custom'

export interface Card {
  id: string
  bookId: string
  lineId: string
  /** 内置六类 slug 或自定义类别名（见 CardKind） */
  kind: string
  title: string
  /** 读者已知层：写作措辞不得超出此层（B6） */
  readerText: string
  /** 作者真相层：含未揭示设定与计划揭示章 */
  authorText: string
  revealPlan: string
  /** 结构化数据：对象数组渲染成表格（势力的成员表、物品的造价表等） */
  data: Record<string, unknown>
  /** 钉选=每次写作必进上下文（B7） */
  pinned: boolean
  tags: string[]
  createdAt: number
  updatedAt: number
}

/** 人物活状态（B8 七要素，agent 每章收尾自动更新）；额外键放任意 JSON（表格/嵌套） */
export interface CharacterState {
  location?: string
  body?: string
  mood?: string
  items?: string
  knows?: string
  goal?: string
  [key: string]: unknown
}

export interface CharacterRelation {
  to: string
  label: string
}

export interface Character {
  id: string
  bookId: string
  lineId: string
  name: string
  role: string
  /** 人设数据（你是谁）：背景/外貌/性格等自由键值，浅合并更新 */
  data: Record<string, unknown>
  state: CharacterState
  relations: CharacterRelation[]
  pinned: boolean
  tags: string[]
  /**
   * 别称：正文里对这个人的其他称呼（船娘、周叔……），系统抽事件时按正文逐字核对后记下，只增不删。
   * 检索与写作简报按它认人；参考材料，以正文为准。
   */
  aliases: string[]
  createdAt: number
  updatedAt: number
}

export type ForeshadowStatus = 'open' | 'planned' | 'resolved'

export interface Foreshadow {
  id: string
  bookId: string
  lineId: string
  title: string
  detail: string
  plantedChapterId: string
  plannedChapterId: string
  resolvedChapterId: string
  status: ForeshadowStatus
  priority: number
  createdAt: number
  updatedAt: number
}

/** running=前情梗概（每线一行，新章入书后合并更新）；legacy=旧的逐章压缩块（只读保留，首次合并时当参考材料） */
export type MemoryKind = 'legacy' | 'running'

export interface MemoryBlock {
  id: string
  lineId: string
  fromOrder: number
  /** running：梗概覆盖到第几章（本线有效章序列里的位置）；legacy：旧压缩块的章区间终点 */
  toOrder: number
  content: string
  kind: MemoryKind
  /** running：覆盖到的最后一章 id（按 id 定位，分叉线里章序号会从 1 重排） */
  lastChapterId: string
  createdAt: number
}

/** 事件类型：event=发生的事 / relation=人物关系变化 / place=地点转移 / foreshadow=伏笔埋设或回收 */
export type EventKind = 'event' | 'relation' | 'place' | 'foreshadow'

/**
 * 事件时间线（全书档案，系统自动抽取的参考材料，以正文为准）。
 * 挂章节 id 而不挂线：分叉线共享祖先章的事件；「第 N 章」按请求的线用有效章序列现算，这里不存。
 */
export interface StoryEvent {
  id: string
  chapterId: string
  /** 本章内的次序（从 1 起） */
  seq: number
  kind: EventKind
  /** 涉及人物名（照正文称呼，不要求已在人物表里） */
  characters: string[]
  place: string
  /** 一句话描述 */
  description: string
  /** 本章原句（服务端核对过确在正文里） */
  evidence: string
  createdAt: number
}

/** 人物「已知清单」的一条：谁在哪一章、因为哪个事件得知了什么 */
export interface KnowledgeItem {
  id: string
  characterId: string
  chapterId: string
  eventId: string
  fact: string
  createdAt: number
}

// ── 文风画像（长期记忆阶段三）：每本书一份，系统整理的参考材料，以正文为准 ──

/** 文风的确定性统计（纯代码算，不调模型）：口径见 src/main/director/styleProfile.ts */
export interface StyleStats {
  /** 参与统计的章数与总字数（字 = 字母 / 数字 / 汉字，不含标点与空白） */
  chapters: number
  chars: number
  /** 平均句长（字 / 句） */
  avgSentence: number
  /** 短句（10 字以内）占比，0-1 */
  shortRatio: number
  /** 对白（引号内的字）占比，0-1 */
  dialogueRatio: number
  /** 段均字数 */
  avgParagraph: number
  /** 叙述人称（按旁白里的代词统计） */
  person: 'first' | 'third' | 'mixed' | 'unknown'
  personCounts: { first: number; third: number }
  /** 高频词（不含人物名与停用词），count 为全书次数、 density 为每万字次数 */
  topWords: Array<{ word: string; count: number; density: number }>
}

export interface StyleProfile {
  version: 1
  /** 刷新时间 */
  at: number
  stats: StyleStats
  /** 模型提炼的要点（3-6 条，各带正文原句、服务端核对过） */
  points: Array<{ text: string; evidence: string }>
}

export interface ChatMessageRow {
  id: string
  bookId: string
  chapterId: string
  role: 'user' | 'assistant'
  content: string
  meta: Record<string, unknown>
  createdAt: number
}

// ── 任务流水线（W10/W12/W14） ────────────────────────────────────────────────

/** revise=改章（快捷钮/自由指令）；review/audit=子代理审读；diagnose=手动诊断问答 */
export type JobKind =
  | 'write'
  | 'onboard'
  | 'rewrite'
  | 'revise'
  | 'review'
  | 'audit'
  | 'diagnose'
  | 'chat'
/** paused = 作者按下暂停后任务在安全点停下（续跑状态在 payload.resume）；其余状态见各执行器 */
export type JobState =
  | 'queued'
  | 'running'
  | 'waiting_user'
  | 'paused'
  | 'done'
  | 'failed'
  | 'cancelled'
/** 写章五步：提案→章级大纲→分镜→正文→自检收尾（W3/W6）；revise 复用 draft/selfcheck/finalize */
export type JobStep =
  | 'proposal'
  | 'outline'
  | 'scene'
  | 'draft'
  | 'selfcheck'
  | 'finalize'
  | 'report'
  /** M6：走向确认后 agent 自主工作段（查资料→写→自检→入书→沉淀） */
  | 'agent'
  /** 计划模式：计划书已出，等作者过目 */
  | 'plan'

/** 走向卡片（W2）：默认 4 张类型不同，按需 1-5 张 */
export interface DirectionCard {
  kind: 'steady' | 'twist' | 'depth' | 'wild'
  /** 卡片标题（短语） */
  title: string
  /** 剧情预告（1-2 句） */
  preview: string
  /** 结构化标注：回收哪个伏笔/引入什么新元素等 */
  structure: string
  /** 弧线标注（如「开启 3 章追杀弧」） */
  arc: string
}

export interface ChapterOutline {
  title: string
  synopsis: string
  beats: string[]
}

export interface Scene {
  id: string
  summary: string
  viewpoint: string
  pace: string
}

/** 本章纪要卡（W4）：概要+设定变更清单（可撤销） */
export interface ChapterRecap {
  summary: string
  stateChanges: Array<{ characterId: string; name: string; patch: CharacterState }>
  cardOps: Array<{
    op: 'create' | 'update' | 'delete'
    cardId?: string
    kind?: string
    title?: string
    readerText?: string
    authorText?: string
  }>
  foreshadowOps: Array<{
    op: 'plant' | 'plan' | 'resolve'
    title: string
    detail: string
    foreshadowId?: string
    atOrder?: number
  }>
  /** agent 动态建议钮（2-3 个，随章情境变化；M4 用户决策） */
  quickActions?: Array<{ label: string; instruction: string }>
}

export interface JobPayload {
  /** proposal 产物 */
  cards?: DirectionCard[]
  /** 作者开章时的方向倾向（对话驱动 propose_chapter 带入，走向卡生成参考） */
  directionHint?: string
  /** 计划书（计划模式：写章前生成，批准后作为 direction 执行） */
  plan?: string
  /** chat 思考链流式落盘（thinkingSaver 3s 落，供断线恢复/兜底显示） */
  thinkingText?: string
  /** 用户选择（卡片序号或自由输入） */
  direction?: { source: 'card' | 'free'; cardIndex?: number; text: string }
  /** outline 产物 */
  outline?: ChapterOutline
  /** scene 产物（null=用户跳过分镜直接开写） */
  scenes?: Scene[] | null
  /** draft/selfcheck 产物 */
  draftText?: string
  draftWordCount?: number
  /** 写手进行中的进度（已写字数）；写手收工即清除。断线 / 重开后前端以它补回进度条 */
  progress?: { phase: 'draft' | 'revise'; chars: number }
  /** 改章生效方式（局部修改 N 处 / 整章重写） */
  reviseMode?: string
  /** 自检报告（两轮：初检/自动修后复检） */
  lint?: LintReport
  autoFixed?: boolean
  /** finalize 产物（纪要卡） */
  recap?: ChapterRecap
  /** 流式正文关联的 requestId（SSE 补拉用） */
  draftRequestId?: string
  /** revise 启动参数（queued 重跑依据） */
  revise?: { chapterId: string; instruction: string; segment?: string }
  /** review/audit 启动参数 */
  reviewChapterId?: string
  /** diagnose 启动参数 */
  question?: string
  /** 只读任务（作者开着「只读」发的聊天）：导演只能查与说，写工具与意图工具一律拦下 */
  readOnly?: boolean
  /** chat 任务的完整回复 */
  answer?: string
  /** review/audit/diagnose 产物（结构化报告） */
  report?: AgentReport
  /**
   * 暂停时的续跑状态（对话历史 / 已查资料 / 当前草稿 / 子智能体进度）：只在 paused 时有意义，
   * 继续时原样恢复、跑完即清。可能很大（几十到几百 KB），列表类接口不带它
   */
  resume?: AgentLoopState
}

// ── agent 循环的续跑状态（任务暂停时存进 payload，继续时原样恢复；纯数据） ─────

/** 回执里的一条线索（人物状态 / 伏笔 / 设定），evidence 是核对过的草稿原句 */
export type ReceiptItem = Record<string, unknown>
export type ReceiptList = 'characters' | 'foreshadows' | 'settings'

/** 回执：写手交稿时给主智能体的结构化小结 */
export interface WriterReceipt {
  /** 本章纪要（100-200 字；写手没给则为空串） */
  summary: string
  /** 写手拟的章题（清洗后合格才有；没给或不合格为空串） */
  title: string
  characters: ReceiptItem[]
  foreshadows: ReceiptItem[]
  settings: ReceiptItem[]
  /** 原句对不上草稿而被丢弃的线索（标出来，免得主智能体照抄） */
  rejected: Array<{ list: ReceiptList; name: string; reason: string }>
  /** 写手没交回执 / 没走交稿工具时的说明；正常交稿为空串 */
  note: string
}

/** 写手交稿主持的状态：正文只在内存里，暂停是它唯一落盘的时机 */
export interface WriterSessionState {
  content: string
  report: LintReport | null
  /** 草稿在上次自检之后又改过 */
  stale: boolean
  returns: number
  /** 自检刚退回过、写手还没改：改完或再交一次（哪怕是空段）时系统自动复检 */
  awaitingRecheck: boolean
  receipt: WriterReceipt | null
}

export interface PendingToolUse {
  id: string
  name: string
  input: Record<string, unknown>
}

/**
 * 暂停时正执行到一半的一批工具调用（模型一次回了多个）：
 * 已执行完的留在 results，没开始的留在 remaining；续跑时合起来回灌给模型
 */
export interface PendingTools {
  results: ContentBlock[]
  /** 已开始、还没执行完的那个（只会是派子智能体的工具）：续跑时先把它做完 */
  current?: PendingToolUse & { sub?: SubagentState }
  remaining: PendingToolUse[]
}

/** 子智能体（调查员 / 写手）被暂停时的续跑状态：提示原样保存（续跑不重新组装），加子循环状态与写手的交稿状态 */
export interface SubagentState {
  kind: 'research' | 'write'
  task: string
  system: string
  slot: ModelSlot
  maxTokens?: number
  loop: AgentLoopState
  writer?: {
    lineId: string
    /** 整章重写（新章是 false） */
    rewriting: boolean
    /** 重写的原章 id（接缝参考按它算） */
    originalId?: string
    /** 0 = 不查字数（重写） */
    targetWords: number
    session: WriterSessionState
  }
}

/** agent 循环的可序列化快照：暂停时由循环写出，继续时喂回同一个循环 */
export interface AgentLoopState {
  /** 对话全文（含 tool_use / tool_result 块与思考链）：模型看到的就是这些 */
  messages: ChatMessage[]
  /** history 的长度：上下文压缩时的头部边界 */
  historyLen: number
  /** 并入 task 消息尾部的历次〔前情工作纪要〕 */
  taskNote: string
  /** 下一个该跑的轮次下标（= 已跑过的轮数）；总轮数上限跨暂停累计 */
  turn: number
  counters: {
    truncNudges: number
    emptyNudges: number
    promiseNudges: number
    /** 同一工具连续被截断的次数 */
    truncatedStreak: Array<[string, number]>
  }
  /** 写章会话内暂存的最近一稿（commit_chapter / read_last_draft 用） */
  lastDraft: {
    title: string
    brief: string
    content: string
    report: LintReport
    receipt: WriterReceipt
  } | null
  chaptersCommitted: number
  finishText: string
  pending?: PendingTools
}

/** 子代理审读报告（review 七维 / audit 漂移+空转+连续性 / diagnose 问答） */
export interface AgentReport {
  kind: 'review' | 'audit' | 'diagnose'
  /** 总评（diagnose=回答正文） */
  verdict: string
  /** 分维度发现（review 七维：张力/文风/节奏/逻辑/对话/感官/钩子） */
  findings: Array<{
    dimension: string
    level: 'good' | 'warn' | 'bad'
    quote: string
    comment: string
  }>
  /** 修复建议（可选动作清单） */
  suggestions: string[]
  /** 总体评级 1-5（diagnose 恒 0） */
  score: number
}

export interface Job {
  id: string
  bookId: string
  lineId: string
  kind: JobKind
  state: JobState
  step: JobStep | ''
  payload: JobPayload
  error: string
  chapterId: string
  watchdogAt: number
  createdAt: number
  updatedAt: number
}

// ── 自检（W6，零成本硬闸） ───────────────────────────────────────────────────

export interface LintIssue {
  rule: string
  level: 'major' | 'minor'
  quote: string
  advice: string
}

export interface LintReport {
  issues: LintIssue[]
  score: number
  pass: boolean
  wordCount: number
  targetWords: number | null
}

/** 改章固定快捷钮（章末常驻；agent 动态建议钮在 ChapterRecap.quickActions） */
export const QUICK_ACTIONS: Array<{ label: string; instruction: string }> = [
  {
    label: '更狠',
    instruction:
      '把整章的情绪浓度和冲突烈度再加狠一档：对抗更尖锐、代价更具体、句子更短促有力。保持情节走向不变。'
  },
  {
    label: '更柔',
    instruction:
      '把整章写得更柔软克制：放慢节奏、增加留白与细节感受、削弱直给的冲突，情绪藏在动作和景物里。保持情节走向不变。'
  },
  {
    label: '加长',
    instruction:
      '扩写本章至约原字数的 1.5 倍：把交代过快的段落展开成完整场景（对话、动作、感官细节），不注水不复述。'
  },
  {
    label: '缩短',
    instruction:
      '精简本章至约原字数的 0.7 倍：砍掉冗余交代与重复渲染，保留全部情节推进与关键画面，节奏更紧。'
  },
  {
    label: '重写',
    instruction:
      '推翻本章的写法，用另一种完全不同的处理方式重写（换切入视角、换场景调度、换叙事顺序），情节事实与结局不变。'
  }
]

// ── 现状卡（W1，纯数据组装零模型成本） ──────────────────────────────────────

export interface StatusCard {
  bookId: string
  bookTitle: string
  lineName: string
  chapterCount: number
  lastChapter: { orderNo: number; title: string; summary: string; updatedAt: number } | null
  /** 未闭合伏笔（open/planned，按优先级+计划章排序） */
  openForeshadows: Array<{
    title: string
    detail: string
    status: ForeshadowStatus
    plannedOrder: number | null
  }>
  /** 主要人物现状（pinned 优先，最多 6 人） */
  characters: Array<{ name: string; role: string; state: CharacterState }>
  /** 断更天数>7 时为 true（前端据此展示全量前情简报入口） */
  staleDays: number | null
}
