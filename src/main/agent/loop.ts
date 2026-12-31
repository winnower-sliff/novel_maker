import type { ModelSlot } from '../../shared/providers.js'
import type {
  Book,
  ChatMessage,
  ChatResult,
  ContentBlock,
  LintReport,
  SampleInfo,
  ToolDef
} from '../../shared/types.js'
import { noteRevisedForArchive } from '../director/archive.js'
import { callJson, callRaw, isAbortError, StepError } from '../director/callJson.js'
import {
  bookBasics,
  directorPersona,
  redlineBlock,
  styleBlock,
  wordListBlock
} from '../director/prompts.js'
import { applyRevisePlan, genRevisePlan, type ReviseApplied } from '../director/steps.js'
import { noteRevisedChapter } from '../director/storyRecap.js'
import { styleProfileBlock } from '../director/styleProfile.js'
import { lintChapter, stripHtmlComments } from '../lint.js'
import { salvageTruncatedString } from '../llmOpenai.js'
import * as store from '../store.js'
import { chapterGuideSeed, clipGuide, GUIDE_CLIP } from './chapterGuide.js'
import {
  BRIEF_MAX,
  briefProblem,
  briefTooLong,
  cleanChapterTitle,
  explicitChapterTitle,
  isPlaceholderTitle
} from './chapterTitle.js'
import {
  createDraftGate,
  type DraftGate,
  PLAIN_TEXT_MIN,
  REVISE_DRAFT_DEF,
  SUBMIT_DRAFT_DEF
} from './draft.js'
import {
  execTool,
  READ_TOOLS,
  resolveChapterRef,
  type ToolCtx,
  type ToolInterceptor,
  type ToolResult,
  toolDefs
} from './tools.js'

/**
 * M6 agent 主循环：自由 LLM 工具循环（用户拍板「全面 agent 化」）。
 * - 普通工具（CRUD）走 execTool；主智能体的拦截工具在本文件：
 *   write_chapter_draft（开写）/ submit_draft / revise_draft（导演分段直写与改稿，交稿主持在 draft.ts）/
 *   read_last_draft / commit_chapter（落章）/ revise_chapter / finish（收工）等。
 *   写作子智能体已裁撤（DECISIONS §21）：正文由导演自己分段写。
 * - 同一个循环也是子智能体的运行器（runSubagent）：嵌套跑在父任务之下；只读调查员对作者不可见。
 * - 工具卡=messages 表独立行（meta={kind:'tool',jobId,name,summary}），聊天流即工作日志。
 * - 每轮系统提示重新注入红线/正负词/文风（防长程遗忘）。
 */

/** 消息字符量（blocks 逐块累计），供上下文压缩阈值判断 */
function messageChars(m: ChatMessage): number {
  if (typeof m.content === 'string') return m.content.length
  return m.content.reduce((n, b) => {
    if (b.type === 'text') return n + b.text.length
    if (b.type === 'tool_use') return n + b.name.length + JSON.stringify(b.input).length
    return n + b.content.length
  }, 0)
}

/** 压缩用的消息概览行：角色+文本/工具名+参数摘要/工具结果摘要 */
function messageToBrief(m: ChatMessage): string {
  if (typeof m.content === 'string') return `${m.role}: ${m.content}`
  return m.content
    .map((b) => {
      if (b.type === 'text') return `${m.role}: ${b.text.slice(0, 200)}`
      if (b.type === 'tool_use')
        return `${m.role}→工具 ${b.name}(${JSON.stringify(b.input).slice(0, 200)})`
      return `${m.role}←结果: ${b.content.slice(0, 300)}`
    })
    .join('\n')
}

/** 摘要调用失败时的降级：逐条截断保平铺信息 */
function fallbackDigest(mid: ChatMessage[]): string {
  return mid
    .map((m) => messageToBrief(m).slice(0, 120))
    .join('\n')
    .slice(0, 2400)
}

/**
 * 作者在任务运行中插进来的话（jobs.ts 的 startChat 分流送来）。
 * 送达点在 runAgentLoop 的 deliver：每次模型调用之前、收尾返回之前
 */
export interface Injection {
  text: string
  /** 这句是作者开着「只读」发的：只回答、不因它发起新改动 */
  readOnly?: boolean
}

export interface LoopOpts<I extends Injection = Injection> {
  jobId: string
  bookId: string
  /** 给 agent 的任务指令（写章/聊天/自由任务） */
  task: string
  /** 作者对本章的倾向（计划模式下留空，计划另给）：随任务文本交给导演，入书时种进章节指引 */
  chapterDirection?: string
  /** 计划模式下作者已批准的本章计划：随任务文本交给导演，入书时种进章节指引的「作者交代」 */
  chapterPlan?: string
  /**
   * 作者提前登记的下一章要求（lines.next_guide，jobs.ts 开跑时读出来）：随任务文本交给导演，
   * write_chapter_draft 开写时作为「本章指引」注入；入书时与作者交代、任务简报一起种进这一章的章节指引（chapters.guide）
   */
  chapterGuide?: string
  /** 对话历史（ChatMessage 文本投影；写章任务通常为空） */
  history: ChatMessage[]
  /** agent 可用工具（含拦截工具的 ToolDef） */
  tools: ToolDef[]
  /** 场景：写章（有 commit 链）或自由（无 commit） */
  mode: 'chapter' | 'free'
  /**
   * 只读任务（作者开着「只读」发的聊天）：写工具与意图工具一律拦下，只查与说。
   * 写章任务不受影响——只读只对 free 模式生效。运行中被写作模式的插话解锁后从此刻起可改
   * （写作任务不会因只读插话降级，闸门只松不紧）
   */
  readOnly?: boolean
  maxTurns?: number
  /** 覆盖系统提示（子智能体用自己的提示；默认导演人格 agentSystem） */
  system?: string
  /** 模型槽（默认 director） */
  slot?: ModelSlot
  /** 每轮输出预算（默认：思考关 4000、思考开 16384；截断补救轮翻倍） */
  maxTokens?: number
  /**
   * 子智能体运行形态（runSubagent 设置）：只能调自己 tools 清单里的工具；
   * intercept 接子循环自己的拦截工具，回 null 走默认拦截表与普通工具
   */
  subagent?: { intercept?: ToolInterceptor }
  /** 取一条待送达的插话（没有返回 undefined）。循环在每次模型调用之前、以及收尾返回之前各查一次——收尾前送达的插话把任务救活接着跑，作者的话绝不丢 */
  takeInjection?: () => I | undefined
  /** 插话送达模型时回调（jobs.ts 回写消息行的「导演已看到」） */
  onInjected?: (items: I[]) => void
  /** 只读任务被写作模式的插话解锁（从此刻起可改）时回调 */
  onUnlocked?: () => void
  /** 导演白话流式（chat 气泡预览；正文/改章不走这里——见 onProgress） */
  onDelta?: (t: string) => void
  /** 思考链流式（chat 折叠区；正文/改章不接） */
  onThinking?: (t: string) => void
  /** 思考模式：默认 disabled（思考 token 计入 max_tokens 吃工具循环预算）；仅 chat 链路开 */
  thinking?: 'enabled' | 'disabled'
  /** 取消信号（jobs 层在作者取消/看门狗触发时 abort）：每轮与每个工具执行前检查，并透传给全部 LLM 调用 */
  signal?: AbortSignal
  /** 每轮回调（jobs 层喂看门狗：有真实进展就续命，挂死不喂→照杀） */
  onTurn?: () => void
  /** 本轮流式输出中途断线、将从头重试时回调（jobs 层借此清空已推给前端的半截内容） */
  onRestart?: () => void
  /**
   * 生成进度（直写已累计字数）：实时推给前端并落进任务 payload。
   * null = 直写收工（入书 / 替换 / 取消），进度条收起。
   */
  onProgress?: (p: { phase: 'draft' | 'revise'; chars: number } | null) => void
  /** 落一条 assistant 消息（agent 白话/工具卡） */
  say: (content: string, meta?: Record<string, unknown>) => void
  /** 落章后回调（note chapter 消息/recap 进 payload/前情梗概合并/审计排队——jobs.ts 注入） */
  onChapterCommitted?: (
    chapter: { id: string; title: string; wordCount: number; orderNo: number; content: string },
    extra: { summary: string }
  ) => void
  /**
   * 改稿成功后回调（jobs.ts 注入：同一任务里多次改稿只在任务结束时各刷新一次，去抖）。
   * 不传时改完立即刷新（纪要重写 / 梗概合并 / 事件重抽）。
   * summaryFresh = 导演交了本章新纪要（已直接落库）：后台只把它并进前情梗概，不再按正文重写纪要。
   */
  onChapterRevised?: (chapterId: string, opts?: { summaryFresh?: boolean }) => void
  /** 意图动作（free 模式对话驱动；jobs.ts 注入避免循环依赖） */
  actions?: {
    startChapter?: (directionHint?: string) => string
    review?: (chapterId?: string) => Promise<string>
    audit?: () => Promise<string>
  }
}

export interface LoopResult {
  /** agent 最终白话（finish 的 message 或最后一轮文本） */
  text: string
  turns: number
  /** 本次会话写章次数 */
  chaptersCommitted: number
}

/** 拦截工具的 ToolDef（拼在普通工具后） */
export function interceptorDefs(mode: 'chapter' | 'free'): ToolDef[] {
  const defs: ToolDef[] = [
    {
      name: 'finish',
      description:
        '任务完成时调用：带一句给作者的收尾白话（写完章=汇报本章成果+下一步建议；聊天=你的回答已说清则直接 finish）。',
      input_schema: {
        type: 'object',
        properties: { message: { type: 'string', description: '给作者的收尾白话' } },
        required: ['message']
      }
    },
    {
      name: 'revise_chapter',
      description:
        '改已有章。默认局部替换：先 read_chapter 读原文，把要改处直接给 edits（find=原文逐字引文，replace=改后文本，空串=删除；未点名处一字不动）。作者明确要求推倒重写时传 brief（整章重写的修改要求），你按它整章重写：submit_draft 分段交重写后的全章，done 自检通过后系统自动替换进原章。只改章题时传 title（书名号和「第 N 章」序号会自动去掉；可与 edits / brief 同用，只给 title 就是纯改章题、正文不动）。改完正文顺手交 summary（按新正文写的本章新纪要，传了就直接落库、后台不再重写）；只传 summary（没有 edits / brief / title）= 只更新本章纪要、正文与章题不动。只给 instruction 时由模型出改稿方案兜底，命中率不如自己给 edits。',
      input_schema: {
        type: 'object',
        properties: {
          chapterId: {
            type: 'string',
            description: '章节 id、「第N章」（本线有效章的位置）、章题或「last」=最新一章'
          },
          instruction: {
            type: 'string',
            description: '改稿指令（作者的原话或你的概括，如「更狠：把打斗写实，收尾更冷」）'
          },
          edits: {
            type: 'array',
            description: '局部修改：原文→改后 [{find, replace}]',
            items: {
              type: 'object',
              properties: {
                find: {
                  type: 'string',
                  description: '原文逐字引文（10 字以上、足以在全文中唯一定位，含标点）'
                },
                replace: { type: 'string', description: '改后的完整文本，空串=删除' }
              },
              required: ['find', 'replace']
            }
          },
          brief: {
            type: 'string',
            description:
              '整章重写时传：你的修改要求（与 edits 二选一）。传后你按它整章重写，submit_draft 分段交全章'
          },
          title: {
            type: 'string',
            description:
              '改章题（标题）。只给 title（或 title + instruction、但没有 edits / brief）就是纯改章题：正文、纪要、字数都不动。书名号和「第 N 章」序号会自动去掉；空、占位话（未定 / 由你自己拟题）、超过 24 字会被拒。要同时改正文，配合 edits 或 brief 一起给。'
          },
          summary: {
            type: 'string',
            description:
              '改完正文后的本章新纪要，按新正文写 150-400 字（关键事件、人物状态或关系的变化、伏笔、结尾局面；30-2000 字才有效）；传了就直接落库、后台不再重写。只传 summary（没有 edits / brief / title）= 只更新本章纪要，正文与章题不动'
          },
          segment: { type: 'string', description: '可选：只给 instruction 时，限定只改这段原文' }
        },
        required: ['chapterId', 'instruction']
      }
    },
    {
      name: 'spawn_subagent',
      description:
        '派只读调查员帮你翻资料（省你的上下文）：它自己多轮读章节/设定/人物/伏笔/范文/检索，只把最终结论带回来，调查过程不占你的空间。适合「把某线人物关系摸一遍」「查某伏笔现状」「找前文原句」这类读书量大的活；单点查询直接自己调读工具更快。',
      input_schema: {
        type: 'object',
        properties: {
          task: {
            type: 'string',
            description: '调查任务，要具体：查什么、按什么格式返回（一个子代理一个任务）'
          }
        },
        required: ['task']
      }
    }
  ]
  if (mode === 'free') {
    defs.push(
      {
        name: 'propose_chapter',
        description:
          '作者想写新章时调用：把写章任务排进队列，agent 据作者倾向（未给则综合现状）自主完成全章。当前有任务在跑则自动排队。',
        input_schema: {
          type: 'object',
          properties: {
            directionHint: {
              type: 'string',
              description: '可选：作者提到的方向倾向，会作为本章走向依据'
            }
          },
          required: []
        }
      },
      {
        name: 'request_review',
        description:
          '审读指定章（七维报告带引文）。不传 chapterId 默认审最近一章。报告直接返回给你，向作者转述要点。',
        input_schema: {
          type: 'object',
          properties: {
            chapterId: {
              type: 'string',
              description: '要审的章：章节 id、「第N章」或「last」=最新一章；不传默认最近一章'
            }
          },
          required: []
        }
      },
      {
        name: 'request_audit',
        description:
          '全书审计（文风漂移/剧情空转/连续性）。章数少于 2 会直接失败。报告返回给你，向作者转述要点。',
        input_schema: { type: 'object', properties: {}, required: [] }
      }
    )
  }
  if (mode === 'chapter') {
    defs.unshift(
      {
        name: 'write_chapter_draft',
        description:
          '开写本章正文（正文由你自己分段写，不再有写手）。brief=你写好的任务简报（60-4000 字，一般 300-1500 字够用）：本章要发生什么、出场人物与各自要点、要埋/收的伏笔、基调与节奏、想模仿的句子与要避免的。调它之后用 submit_draft 分段交正文（每段 1500 字以内），全部交完传 done:true 自检；被退回用 revise_draft 就地改。章题没定就不传 title 或留空，不要写占位说明——commit_chapter 时再定（2-12 字）。',
        input_schema: {
          type: 'object',
          properties: {
            brief: { type: 'string', description: '任务简报（60-4000 字）' },
            title: {
              type: 'string',
              description: '可选：章题。没定章题就不传或留空，不要写占位说明'
            },
            targetWords: {
              type: 'number',
              description: '可选：本章目标字数（不传用书的章节目标字数）'
            }
          },
          required: ['brief']
        }
      },
      {
        name: 'commit_chapter',
        description:
          '正文定稿入书（先 submit_draft {done:true} 自检通过）。summary=本章纪要（30-2000 字，按正文写：关键事件、人物状态或关系的变化、伏笔、结尾局面）——没有它前情梗概就缺这一章的素材，必须交。title=章题（2-12 字，不带书名号、不写「第 N 章」；开写时没给就现在给），不传沿用开写时的章题（都没有按「未命名」入书）。',
        input_schema: {
          type: 'object',
          properties: {
            summary: {
              type: 'string',
              description: '本章纪要（30-2000 字，并进前情梗概）'
            },
            title: {
              type: 'string',
              description:
                '可选：改定章题（2-12 字，不带书名号、不写「第 N 章」）；不传沿用开写时的章题'
            }
          }
        }
      },
      {
        name: 'read_last_draft',
        description:
          '读你已交的正文草稿（入书前可读）：默认从头 2000 字；from=从第几字起；maxChars 最多 8000。',
        input_schema: {
          type: 'object',
          properties: {
            from: { type: 'number', description: '从第几字起读（0 起）' },
            maxChars: { type: 'number', description: '本次取多少字（默认 2000，上限 8000）' }
          }
        }
      },
      SUBMIT_DRAFT_DEF,
      REVISE_DRAFT_DEF
    )
  }
  return defs
}

/** agent 系统提示（每轮重建，红线/正负词/文风随库内最新值注入） */
function sampleBlock(book: Book): string {
  if (!book.sampleSources.length) return ''
  // 每轮都重建系统提示：只取摘要，不把范文全文读进内存
  const byId = new Map(store.listSamples().map((s) => [s.id, s]))
  const bounds = book.sampleSources
    .map((id) => byId.get(id))
    .filter((s): s is SampleInfo => Boolean(s))
  if (!bounds.length) return ''
  const list = bounds
    .map(
      (s) =>
        `- 《${s.name}》（全文 ${s.chars} 字${s.chapterCount ? `，${s.chapterCount} 章` : ''}）`
    )
    .join('\n')
  return `

## 绑定范文
${list}
- read_sample 支持四种读法：toc 看目录（卷名/章节名清单，找不到位置时先用它）、chapter 章号直达（如第 3 章）、query 关键词检索（如「登船」「林岸」）、offsetPct 百分比翻页。
- 用途：模仿句式/节奏/叙事腔调——绝不抄内容、不搬人物情节。动笔前按本章要素检索一段找语感（write_chapter_draft 开写时系统也会自动检索一段范文起点带给你，更多语感自己 read_sample）。`
}

/**
 * 范文起点检索（用户决策：不固定截开头，动笔前按本章内容主动检索注入；
 * 检索词由 LLM 决定——按本章的场景/动作/意象/情绪自选，而非程序硬提人名）。
 * 一次轻量 LLM 调用出词 → 取首个命中片段（约 1200 字）随 write_chapter_draft 的回执带给导演当起点；
 * 要更多语感导演自己 read_sample，不再多段注入。
 * 出词失败或全 miss 返回 ''（不注入，不阻断写章）。
 */
export async function genStyleRefs(
  book: Book,
  chapter: { title: string; text: string },
  signal?: AbortSignal
): Promise<string> {
  if (!book.sampleSources.length) return ''
  const samples = book.sampleSources
    .map((id) => store.getSample(id))
    .filter((s): s is NonNullable<typeof s> => Boolean(s))
  if (!samples.length) return ''
  let queries: Array<{ sample: string; q: string }> = []
  try {
    const res = await callJson<{ queries?: Array<{ sample?: string; q?: string }> }>({
      slot: 'utility',
      system: '你是范文检索助手，只输出 JSON。',
      user: `你将为小说写作挑选范文参考段的检索词。

## 绑定范文
${samples.map((s, i) => `${i + 1}. 《${s.name}》`).join('\n')}

## 本章信息
标题：${chapter.title}
任务简报：${chapter.text.slice(0, 800)}

## 任务
针对每一本范文，给出 1-2 个用于在其全文中检索参考段的**关键词**。
- 词要来自本章的场景/动作/意象/情绪/桥段类型（如「夜袭」「审讯」「重逢」「暴雨中的对峙」），不要用本书人名（范文是另一部作品，人名大概率不存在）。
- 想模仿哪类写法（打斗节奏/对话密度/环境烘托），就检索那类桥段。

输出 JSON：{"queries":[{"sample":"范文名","q":"关键词"}]}，总数不超过 ${Math.min(4, samples.length * 2)} 个。`,
      jsonHint: '{"queries":[{"sample":"范文名","q":"关键词"}]}',
      signal
    })
    queries = (res.queries ?? [])
      .filter((x) => x.sample && x.q)
      .map((x) => ({ sample: x.sample ?? '', q: x.q ?? '' }))
  } catch (err) {
    if (isAbortError(err)) throw err
    return '' // 出词失败静默跳过
  }
  for (const s of samples) {
    const words = queries
      .filter((x) => x.sample.includes(s.name) || s.name.includes(x.sample))
      .map((x) => x.q)
    for (const q of words) {
      const hit = store.searchSampleSections(s.id, s.content, q)
      if (hit.offset < 0) continue
      return `◆ 《${s.name}》（检索词「${q}」）\n${s.content.slice(hit.offset, hit.offset + 1200)}`
    }
  }
  return ''
}

/** 记忆简报（紧凑版）：前情梗概 + 主要人物名单。细节靠工具拉，这里只保证导演每轮都记得书写到哪了 */
function memoryBrief(lineId: string): string {
  if (!lineId) return ''
  const parts: string[] = []
  const running = store.getRunningMemory(lineId)
  if (running) parts.push(`前情梗概（覆盖到第 ${running.toOrder} 章）：\n${running.content}`)
  const roster = store
    .listCharacters(lineId)
    .slice(0, 12)
    .map((c) => `${c.name}${c.role ? `（${c.role}）` : ''}`)
    .join('、')
  if (roster) parts.push(`主要人物：${roster}`)
  return parts.length
    ? `\n\n## 记忆简报（全貌用 get_write_context 取，细节用读类工具查）\n${parts.join('\n')}`
    : ''
}

/** agent 系统提示（每轮重建，红线/正负词/文风/文风画像/记忆简报随库内最新值注入）；冒烟直调它断言提示内容 */
export function agentSystem(
  book: Book,
  lineId: string,
  mode: 'chapter' | 'free',
  readOnly = false
): string {
  const chapterDiscipline =
    mode === 'chapter'
      ? `

## 写章任务纪律（当前处于写章流程；走向由作者在聊天里给出或由你自主拟定）
1. 先 get_write_context 拿上下文（钉选设定/前情梗概/伏笔/人物现状/最近事件/近章），定本章走向。${book.sampleSources.length ? '需要找语感可用 read_sample 按本章要素检索一段范文（write_chapter_draft 开写时系统也会自动检索一段范文起点带给你）。' : ''}
2. 写任务简报，调 write_chapter_draft 开写：简报 60-4000 字，写清本章要发生什么、出场人物与各自要点、要埋/收的伏笔、基调与节奏、想模仿的句子与要避免的；章题定了就带上（title），没定就不传、不要写占位说明。正文由你自己分段写：submit_draft 每段 1500 字以内、直接接着已交内容写（不重复开头、不把正文当普通回复输出）；本章写完传 done:true 自检，被退回就用 revise_draft 就地改（改完自动复检，最多退回两次，仍不过就带着报告入书）。
3. commit_chapter 入书：summary 交本章纪要（30-2000 字，按正文写），章题没定就一并给 title（2-12 字）。入书后立即做沉淀，evidence 照抄正文原句：新设定 save_card、人物动向 patch_character_state、伏笔三态 save_foreshadow。save_card / save_foreshadow 必须附 evidence（本章正文里连续的一句原话，逐字照抄）——系统会核对原句确在正文里，对不上会退回让你重提；正文里没有写到的不许存。这是纪律，不许跳过。
4. 全部做完 finish 收尾（汇报+建议下一章走向）。`
      : `

## 自由任务纪律
- 先查再答：凡涉及书里已发生的事、人物、设定、伏笔（谁做过什么、关系如何、某个设定是什么），先用工具核对（get_write_context / get_character / get_card / list_foreshadows / search_project），再回答。你对这本书的记忆只有末尾的记忆简报，简报里没有的不能凭印象说。
- 查不到就明说「书里还没写到」或「我不确定」，并告诉作者怎么核实；不许编细节圆场。
- 作者表达的长期偏好（文风、节奏、口味、禁忌、终局方向）必须落库，不能只聊不记：当轮用 save_card 存成钉选卡（pinned=true、kind=custom、标题写明是作者偏好如「作者口味：不要感情线」、内容写进 authorText），之后每章写作都会带上；能进书配置的（文风/红线/正负词）同时用 update_book_config 写进去。
- 你没有 commit_chapter/write_chapter_draft 权限（写新章走「写下一章」流程，由写章任务里的导演自主定走向）。
- 作者要在已有章上改稿→revise_chapter：局部修改先 read_chapter 读原文，把要改处直接给 edits（原文→改后）；作者明确要求推倒重写才传 brief，你按修改要求整章重写（submit_draft 分段交全章，done 自检通过后自动替换进原章）。维护设定/人物/伏笔/红线/正负词→对应工具。
- 作者要写新章→直接调 propose_chapter（可带方向提示）排进写章队列，并告诉作者「已开章」；界面上没有「写下一章」按钮，不要让作者去找。
- 承诺即执行：凡对作者说「这就改/马上改/现在就动手」，必须在同一轮调用对应工具完成，只说不做是违规；改不动就明说原因，不许空头承诺。反过来，别把问句、建议或等作者拍板的报告说成承诺——要作者拿主意的就直接问，不要先说「我就改」再等回复。`
  // 只读是作者显式打开的（2026-12-01 事故后加的开关）：上面「偏好必须落库」「承诺即执行」两条这一轮都不适用，得明说
  const readonlyBlock =
    readOnly && mode === 'free'
      ? `

## 只读模式（作者此刻开着「只读」）
现在不能改动任何内容：save_* / patch_* / delete_* / 线操作 / revise_chapter / propose_chapter / request_review / request_audit 调了也会被系统拦下（作者会看到「已拦截」卡）。只查、只说——给分析、建议和示例文字。你此刻改不了任何东西，不要说「这就改」「我这就动」（作者会以为已经改了），要落实的改法一律写成「切回「写作」后发一句……」——作者切回后发来的话会直接送到你这里，届时直接动手。这一轮作者的偏好也先不落库、同样提醒作者切回后再说。`
      : ''
  // 稳定内容在前、每章都变的记忆简报在后（DeepSeek 前缀缓存按前缀整体命中）
  return `${directorPersona()}

${bookBasics(book)}
${redlineBlock(book)}
${wordListBlock(book)}
${styleBlock(book)}
${sampleBlock(book)}${styleProfileBlock(book.id)}
${chapterDiscipline}${readonlyBlock}

## 工具纪律
- 每次工具调用都会以小卡形式给作者看，大方用。
- 删除类工具已自动快照兜底，但删除前仍要确认作者意图。
- 工具结果太长会被截断，需要细节就用读类工具分页看。
- 要翻大量资料但只需要结论（摸人物关系、查伏笔现状、找前文原句）时，派 spawn_subagent 去调查——它只把最终结论带回你的上下文，省你自己的空间。日常单点查询不必派。
- 章节指引（update_chapter_guide）是每章一份「写给这一章的要求」，写这一章、改这一章时都带着它（write_chapter_draft / revise_chapter 的回执会注入）、read_chapter 也会带回它——别让作者的要求只留在聊天里被忘掉：作者对还没写的章提了要求而这次不动笔，当场 update_chapter_guide（不传 chapterId）登记为下一章要求；写新章先看 get_write_context 的「下一章已登记的要求」。
- 改稿前作者提的新要求，先 update_chapter_guide 的 append 进该章指引再动手；作者推翻了旧设计，顺手改 / 清那份指引。read_chapter 带回的本章指引是改稿的依据（作者本次明确推翻的除外）。
- revise_chapter 改完正文要顺手交 summary（本章新纪要，按新正文写）——不交的话后台只会照正文重写纪要，不知道你改了什么设定；涉及设定变化的（某伏笔已废、某关系已变），再用 patch_recap 把前情梗概里被这次改稿推翻的说法改掉或删掉，不然旧说法会一直留在记忆里。${memoryBrief(lineId)}`
}

/** 调查员系统提示（fresh 会话，只读，静默执行）；身份行也是冒烟桩路由子智能体调用的依据 */
const SUB_SYSTEM = `你是只读调查员，受导演指派调查小说项目的资料，只输出调查结论。

## 纪律
1. 你只有读类工具：绝不改动任何东西（也没有写类工具可用）。
2. 自己多轮翻资料凑齐证据（章节/设定/人物/伏笔/范文/检索），调查是你一个人的事，不要中途交半成品。
3. 材料够就 finish 汇报：按任务要求给要点/清单/原文摘录；需要原文的地方给准确引句；不要写调查流水账，不要客套。`

const MAX_DATA = 30000
const N = '\n'
/** read_last_draft：默认取 2000 字，一次最多 8000 字（全文回灌正是要省的开销） */
const READ_DRAFT_DEFAULT = 2000
const READ_DRAFT_MAX = 8000
/** revise_chapter 的 summary（导演交的本章新纪要）长度范围：太短不成纪要，太长是把正文抄进来了 */
const SUMMARY_MIN = 30
const SUMMARY_MAX = 2000

/**
 * 只读任务里导演还能用的工具：读类 + 看线 / 看人物详情 / 看设定类别 + 派只读调查员 + 收工。
 * 用白名单而不是黑名单：以后新增的工具在只读下默认拦，除非明确加进来
 */
const READONLY_ALLOWED: ReadonlySet<string> = new Set([
  ...READ_TOOLS,
  'list_lines',
  'get_character',
  'list_card_kinds',
  'spawn_subagent',
  'finish'
])
/** 拦截卡回给模型的话（模型只看 data）：它据此改口给建议，而不是换个写工具再试 */
const READONLY_DATA = '只读模式：不能改动任何内容。用文字给建议或示例，请作者切回「写作」后再发'

/** 即时执行承诺信号：这就改/马上删/现在就写…（拦「光说不练」：承诺了却不在本轮调工具） */
const ACT_NOW_RE = /(这就|现在就|马上|立刻|立即)[^。！？!?\n]{0,10}(改|删|建|写|加|换|存|更新|动)/g
const SENTENCE_END = /[。！？!?\n]/
/** 问句的征询词（所在句以问号收尾也算） */
const QUESTION_RE = /要不要|是否|能否|能不能|可不可以|可否|还是|需要[^。\n]{0,12}吗|吗\s*$|吗[，,]/
/** 举例 / 假设：句前有这些词，承诺只是打个比方 */
const EXAMPLE_RE = /(比如|例如|譬如|比方|就像|像是|诸如)[^。！？!?\n]{0,30}$/
/**
 * 条件承诺（要的话我这就改 / 你点头我马上加 / 如果要就立刻动）：承诺挂在作者的许可上，本来就该等作者决定。
 * 2026-12-02 线上观察：「要的话我这就改配置」被当成光说不练追问了一次，模型只能改口重说一遍。
 */
const CONDITIONAL_RE =
  /的话|若|如果|假如|要是|倘若|需不需要|要不要|是否需要|你(?:说|点头|同意|想要|愿意|需要|定|拍板|发话|吩咐)/
/** 承诺前紧挨着否定（我没说要现在就改 / 不用马上动）：不是承诺。单字否定词只在句首才算（「错别字」「非常」里的不算） */
const NEGATED_RE =
  /(?:不用|不必|不想|不要|不能|不该|不会|不准|不许|不可|不再|不是要|并非|并没|没有|没说|没打算|无需|无须|暂不|先不|非得)[^，。！？!?\n]{0,4}$|(?:^|[，。！？!?\s])(?:不|别|没|未|勿|莫|无|非)[^，。！？!?\n]{0,4}$/
/** 等作者拍板的报告：出了报告本就该等作者决定，不是光说不练 */
const REPORT_RE =
  /(请你|你来|由你|等你|你决定|你拍板|请再)[^。！？!?\n]{0,16}(决定|拍板|选|确认|定夺|回复)|(?:^|\n)\s*(?:结论|复查|建议|报告|复核|检查结果|诊断|方案)[^。\n]{0,8}[:：]/
/** 被追问后的抗议（上一条是问句 / 没有承诺）：再追就是逼它编个操作出来 */
const PROTEST_RE =
  /没有(?:说过|承诺|要|打算|说要|要执行)|(?:并|也|却|其实)没(?:有)?(?:承诺|打算|要)|并未承诺|并非承诺|不是承诺|不算承诺|上一(?:条|句|个回复)[^。\n]{0,10}(?:是问句|是在问|在提问|是询问|只是问|是提问)|(?:只是|仅仅是|不过是在)(?:询问|提问|问一下|问句)|(?:我)?这是?在问|是(?:个|一句)问句/

/** 承诺所在的句子：起止下标（不含分隔符）与紧跟的分隔符 */
function sentenceRange(text: string, at: number): { start: number; end: number } {
  let start = at
  while (start > 0 && !SENTENCE_END.test(text[start - 1] ?? '')) start--
  let end = at
  while (end < text.length && !SENTENCE_END.test(text[end] ?? '')) end++
  return { start, end }
}

/** 这一处是不是落在引号 / 书名号里（引用别人的话，不是自己在承诺） */
function insideQuote(text: string, at: number): boolean {
  let depth = 0
  let ascii = 0
  for (let i = 0; i < at; i++) {
    const c = text[i] ?? ''
    if (c === '"') ascii++
    else if ('‘“「『《'.includes(c)) depth++
    else if ('’”」』》'.includes(c)) depth = Math.max(0, depth - 1)
  }
  return ascii % 2 === 1 || depth > 0
}

/**
 * 回复里有没有「承诺了却没动手」的句子（拦「光说不练」）：返回第一处没被排除的承诺片段，没有则 null。
 * 排除（2026-12-01 线上实锤：复查报告与误触后的问句都被追问过，模型被逼得自行改了 6 章）：
 * 片段在引号 / 书名号里；所在句是问句；句前有「比如 / 例如」；紧挨着否定；句前挂着条件；整条是等作者拍板的报告。
 */
export function promiseToAct(text: string): string | null {
  if (!text.trim() || REPORT_RE.test(text)) return null
  for (const m of text.matchAll(ACT_NOW_RE)) {
    const at = m.index ?? 0
    if (insideQuote(text, at)) continue
    const { start, end } = sentenceRange(text, at)
    const sentence = text.slice(start, end)
    if (/[？?]/.test(text[end] ?? '') || QUESTION_RE.test(sentence)) continue
    const before = sentence.slice(0, at - start)
    if (EXAMPLE_RE.test(before) || NEGATED_RE.test(before) || CONDITIONAL_RE.test(before)) continue
    return m[0]
  }
  return null
}

/** 被追问后的抗议（没有承诺 / 上一条是问句）：不再追第二次 */
export function isPromiseProtest(text: string): boolean {
  return PROTEST_RE.test(text)
}

/** 调查员可用工具：只读类 + finish */
function researchTools(): ToolDef[] {
  const defs = toolDefs().filter((d) => READ_TOOLS.has(d.name))
  defs.push({
    name: 'finish',
    description: '调查完成时调用：给出最终结论。',
    input_schema: {
      type: 'object',
      properties: { message: { type: 'string', description: '调查结论（要点/清单/原文摘录）' } },
      required: ['message']
    }
  })
  return defs
}

/** 调查员规格：固定提示 + 读工具，没有自己的拦截工具 */
function researchSpec(task: string): SubagentSpec {
  return { kind: 'research', task, system: SUB_SYSTEM, tools: researchTools(), slot: 'director' }
}

function clipData(s: string): string {
  return s.length > MAX_DATA ? `${s.slice(0, MAX_DATA)}\n…（结果过长已截断）` : s
}

/** 子智能体规格（写手已裁撤，只剩只读调查员） */
export interface SubagentSpec {
  kind: 'research'
  /** 首条 user 消息：任务本身 */
  task: string
  system: string
  tools: ToolDef[]
  /** 模型槽：调查员与导演同槽 */
  slot: ModelSlot
  /** 每轮输出预算；不传用循环默认值 */
  maxTokens?: number
  intercept?: ToolInterceptor
}

/** 子智能体的宿主：父任务的取消信号、看门狗喂狗、进度出口与工具卡出口，嵌套循环原样透传 */
export interface SubagentHost {
  jobId: string
  bookId: string
  signal?: AbortSignal
  onTurn?: () => void
  onProgress?: LoopOpts['onProgress']
  say?: LoopOpts['say']
  /** 父任务只读时子循环同样只读（调查员本就只有读工具，这里是双保险） */
  readOnly?: boolean
}

/**
 * 子智能体的轮数上限：调查翻十几轮资料够用。
 */
const SUBAGENT_MAX_TURNS = { research: 12 } as const
const SUBAGENT_LABEL = { research: '调查员' } as const

/**
 * 子智能体运行器（只读调查员）：嵌套循环，默认对作者不可见（say 空操作）。
 * - 透传父循环的取消信号与喂狗：子循环卡死，父任务的看门狗照杀
 * - 只能调自己清单里的工具：模型幻觉出清单外的写工具也拒
 */
async function runSubagent(spec: SubagentSpec, host: SubagentHost): Promise<LoopResult> {
  const child = await runAgentLoop({
    jobId: host.jobId,
    bookId: host.bookId,
    task: spec.task,
    history: [],
    tools: spec.tools,
    mode: 'free',
    maxTurns: SUBAGENT_MAX_TURNS[spec.kind],
    system: spec.system,
    slot: spec.slot,
    maxTokens: spec.maxTokens,
    say: () => {},
    signal: host.signal,
    onTurn: host.onTurn,
    readOnly: host.readOnly,
    subagent: { intercept: spec.intercept }
  })
  if (child.turns >= SUBAGENT_MAX_TURNS[spec.kind]) {
    console.warn(
      `[agent] jobId=${host.jobId} ${SUBAGENT_LABEL[spec.kind]}跑满 ${SUBAGENT_MAX_TURNS[spec.kind]} 轮`
    )
  }
  return child
}

/** 任务简报在卡面上直接露出的字数（全文进卡片详情，点开看） */
const BRIEF_EXCERPT = 120

/**
 * 「开写」卡在动笔前就上墙：作者先看到导演给这一章定的任务简报，
 * 而不是等分段交稿的卡陆陆续续出来才见着简报。
 */
function sayDispatch(
  opts: Pick<LoopOpts, 'jobId' | 'say'>,
  tool: string,
  summary: string,
  brief: string
): void {
  opts.say(brief.slice(0, BRIEF_MAX), {
    kind: 'tool',
    jobId: opts.jobId,
    tool,
    summary,
    ok: true,
    brief: brief.length > BRIEF_EXCERPT ? `${brief.slice(0, BRIEF_EXCERPT)}…` : brief
  })
}

export async function runAgentLoop<I extends Injection = Injection>(
  opts: LoopOpts<I>
): Promise<LoopResult> {
  const { jobId, bookId, task, mode } = opts
  const maxTurns = opts.maxTurns ?? 30
  // 写章任务里沉淀设定/伏笔必须附本章原句，服务端核对（M5）；聊天模式由作者点名，不强制
  const ctx: ToolCtx = { bookId, requireEvidence: mode === 'chapter' }

  let book: Book
  {
    const initial = store.getBook(bookId)
    if (!initial) throw new Error('书不存在')
    book = initial
  }

  /**
   * 直写态（写手裁撤后，正文由导演在本循环里分段写）：
   * - new = write_chapter_draft 开写的新章，commit_chapter 入书
   * - rewrite = revise_chapter {brief} 进入的整章重写，自检放行后自动替换进原章
   * 交稿主持（分段累计 / 自检闸 / 自动复检）在 draft.ts 的 DraftGate；草稿只在内存里，不落库
   */
  type DirectNew = {
    kind: 'new'
    gate: DraftGate
    /** 导演给的章题（占位话开写时不记，commit_chapter 时给或按「未命名」入书） */
    title: string
    /** 任务简报（入书时种进章的章节指引） */
    brief: string
    targetWords: number
  }
  type DirectRewrite = {
    kind: 'rewrite'
    gate: DraftGate
    chapterId: string
    chapterTitle: string
    originalWords: number
    /** 改稿指令的摘要（完成话里「已按「…」整章重写」用） */
    instructionBrief: string
    summaryGiven: boolean
    summaryText: string
    renameSuffix: string
  }
  type DirectState = DirectNew | DirectRewrite
  let draft: DirectState | null = null
  let chaptersCommitted = 0
  let finishText = ''
  let lastFinishMessage = ''
  // 只读随插话可变：写作模式的插话解锁只读任务（写作任务不降级，闸门只松不紧）
  let readOnly = opts.readOnly === true
  // 轮次预算：插话送达就续（至少再给 8 轮），作者插多少句都不至于把任务卡死在「最大轮数」
  let budget = maxTurns
  /** 已送达的插话原文：上下文压缩时并入 task 消息，作者的话永远留在上下文里 */
  const injected: Array<{ text: string; readOnly: boolean }> = []
  // 模型每轮请求带的工具清单：free 模式进整章重写时临时补上直写工具（allowedTools 同步放行）
  const activeTools = [...opts.tools]
  // 模型只能调清单里的工具（runOne 里核对）；直写工具按需加入
  const allowedTools = new Set(opts.tools.map((t) => t.name))
  /** free（chat）模式没有直写工具：revise_chapter {brief} 进入整章重写时补进清单（下一轮请求起生效） */
  const ensureDirectTools = (): void => {
    const names = new Set(activeTools.map((t) => t.name))
    for (const def of [SUBMIT_DRAFT_DEF, REVISE_DRAFT_DEF]) {
      if (!names.has(def.name)) {
        activeTools.push(def)
        allowedTools.add(def.name)
      }
    }
  }

  const messages: ChatMessage[] = [...opts.history, { role: 'user', content: task }]
  const historyLen = opts.history.length
  let taskNote = '' // 并入 task 消息尾部的历次〔前情工作纪要〕
  const signal = opts.signal
  // 派子智能体（只读调查员）时的宿主：取消信号与喂狗挂在父任务上
  const subHost: SubagentHost = {
    jobId,
    bookId,
    signal,
    onTurn: opts.onTurn,
    get readOnly() {
      return readOnly
    }
  }

  /** 改稿后的后台刷新（纪要重写 / 梗概合并 / 事件重抽）；summaryFresh = 导演交了新纪要，后台只并入不重写 */
  const noteRevised = (chapterId: string, summaryFresh: boolean): void => {
    if (opts.onChapterRevised) opts.onChapterRevised(chapterId, { summaryFresh })
    else {
      noteRevisedChapter(chapterId, { summaryFresh })
      noteRevisedForArchive(chapterId)
    }
  }

  /**
   * 整章重写放行（自检通过或退回次数用完都放——作者保留最终决定权）：
   * 把重写稿替换进原章（不再留底），走与 revise_chapter 的 edits 路径同一套后台刷新，收直写态。
   */
  function finishRewrite(lead: string): ToolResult {
    const d = draft
    if (d?.kind !== 'rewrite') {
      return {
        ok: false,
        summary: '没有进行中的整章重写',
        data: '现在没有重写中的草稿。要整章重写就调 revise_chapter {brief}。'
      }
    }
    const clean = stripHtmlComments(d.gate.content())
    throwIfAborted()
    store.replaceChapterContent(d.chapterId, clean)
    if (d.summaryGiven) store.updateChapterSummary(d.chapterId, d.summaryText)
    noteRevised(d.chapterId, d.summaryGiven)
    const report = d.gate.finalReport()
    const majors = report.issues.filter((i) => i.level === 'major').length
    // 直写收工：进度条收起
    opts.onProgress?.(null)
    draft = null
    const summaryNote = d.summaryGiven
      ? '本章纪要已按你交的落库（后台不再重写）'
      : '本章纪要与前情梗概会在后台按新正文刷新'
    return {
      ok: true,
      summary: majors
        ? `重写《${d.chapterTitle}》完成（自检有 ${majors} 处要改）`
        : `重写《${d.chapterTitle}》完成`,
      data: `《${d.chapterTitle}》已按「${d.instructionBrief}」整章重写并替换${
        lead ? `（${lead}）` : ''
      }（现在 ${report.wordCount} 字，原章 ${d.originalWords} 字）。${summaryNote}。lint：${lintNote(report)}${d.renameSuffix}`,
      card: `整章重写完成：现在 ${report.wordCount} 字（原章 ${d.originalWords} 字）${
        majors ? `，自检仍有 ${majors} 处要改` : ''
      }。${summaryNote}。`
    }
  }

  /** 取消检查：jobs 层 abort（作者取消/看门狗）后不再发起任何调用、不再执行任何工具 */
  function throwIfAborted(): void {
    if (signal?.aborted) throw new StepError('任务已取消', 'aborted')
  }

  /** 压缩时并入 task 消息的插话原文块：中段的插话 user 行可能被压进纪要，原文在这里不丢 */
  function injectedBlock(): string {
    if (!injected.length) return ''
    const lines = injected.map(
      (x) => `- ${x.readOnly ? '（作者开着只读发的：只答不改）' : ''}${x.text}`
    )
    return `${N}${N}〔作者运行中插话（原文，以它为准）〕${N}${lines.join(N)}`
  }

  /**
   * 往对话尾部加一段 user 侧文本：末尾是 user 消息就并入（保持 user/assistant 交替，
   * tool_result 仍紧跟它所属的 tool_use），否则新起一条
   */
  function pushUser(text: string): void {
    const last = messages[messages.length - 1]
    if (last?.role === 'user') {
      if (typeof last.content === 'string') last.content = `${last.content}${N}${N}${text}`
      else last.content = [...last.content, { type: 'text', text }]
      return
    }
    messages.push({ role: 'user', content: text })
  }

  /**
   * 送达插话：取空待送达队列，合并成一条 user 消息交给模型；返回是否送达了（调用点据此决定接着跑还是照常收尾）。
   * 送达点只有「上一轮工具全部执行完之后」——同一轮的 tool_result 必须连续回灌，插话不能插在中间
   */
  function deliver(): boolean {
    if (!opts.takeInjection) return false
    const items: I[] = []
    for (;;) {
      const it = opts.takeInjection()
      if (!it) break
      items.push(it)
    }
    const tail = items.at(-1)
    if (!tail) return false
    const fromReadOnly = tail.readOnly === true
    let note: string
    if (readOnly && !fromReadOnly) {
      readOnly = false
      note = '作者已切回写作模式，从这句起可以改动——拿着你刚给的建议直接动手，不用让作者再发一遍。'
      opts.onUnlocked?.()
    } else if (fromReadOnly && !readOnly) {
      note = '这句是作者开着「只读」发的：只回答、不因这句发起新改动；原任务手头的改动照常。'
    } else {
      note = '作者在你干活时发来的，可能是在纠正或追加上面的要求，以它为准。'
    }
    const body = items.map((it, i) => (items.length > 1 ? `${i + 1}. ${it.text}` : it.text))
    // finish 之后才送达的插话把任务救活了：上一轮的收尾话作者还没看到，先补出来再接着干
    if (lastFinishMessage) {
      opts.say(lastFinishMessage, { kind: 'chat', jobId })
      lastFinishMessage = ''
    }
    pushUser(`〔作者插话〕${body.join(N)}${N}${N}（系统说明：${note}）`)
    for (const it of items) injected.push({ text: it.text, readOnly: it.readOnly === true })
    budget = Math.max(budget, turn + 8)
    opts.onInjected?.(items)
    return true
  }

  /**
   * 上下文压缩：累计超 60000 字时，把 task 之后、末尾 8 条之前的中间段摘要成〔前情工作纪要〕，
   * 并入 task 消息（任务原文与已送达的作者插话原文永远保留）。可重复触发——长任务一次压不住，只压一次上下文仍会涨爆。
   * 摘要失败退回逐条截断，保证调用必达。
   */
  async function compactIfNeeded(): Promise<void> {
    const chars = messages.reduce((n, m) => n + messageChars(m), 0)
    if (chars <= 60000) return
    const head = historyLen + 2
    const tailStart = Math.max(head, messages.length - 8)
    if (tailStart - head < 4) return // 中段太薄不值得压（兼作重复触发的节流）
    // 尾段必须从 assistant 消息起：tool_use 与其 tool_result 要么一起进纪要、要么一起留在尾段，不能被切开
    let safe = tailStart
    while (safe > head && messages[safe]?.role !== 'assistant') safe--
    if (safe <= head) return
    const mid = messages.slice(head, safe)
    const rows = mid.map(messageToBrief).join('\n').slice(0, 12000)
    let digest: string
    try {
      const res = await callJson<{ digest?: string }>({
        slot: 'utility',
        system: '你是会话纪要助手，只输出 JSON。',
        user: `以下是一段小说写作智能体的工作过程记录（工具调用与结果）。
把它压缩成 ≤400 字的工作纪要：已做了什么、拿到了哪些关键结论/数据（章节名、人物状态变化、伏笔决定等）、尚待办什么。保留可执行的细节，不要空话。

${rows}

输出 JSON：{"digest":"纪要文本"}`,
        jsonHint: '{"digest":"纪要文本"}',
        signal
      })
      digest = (res.digest ?? '').slice(0, 600) || fallbackDigest(mid)
    } catch (err) {
      if (isAbortError(err)) throw err
      digest = fallbackDigest(mid)
    }
    messages.splice(head, safe - head)
    taskNote += `${N}${N}〔前情工作纪要（${mid.length} 条已压缩）〕${N}${digest}`
    messages[historyLen + 1] = { role: 'user', content: `${task}${injectedBlock()}${taskNote}` }
  }

  let truncNudges = 0 // 截断补救次数（思考占满导致空响应、工具参数被截断都计入）：之后各轮输出预算翻倍
  let emptyNudges = 0 // 其中「思考占满、正文全空」推提示的次数（实锤：deepseek thinking 吃满 8192 token，正文/工具全空静默退出）
  /** 同一工具连续被截断的次数（解析成功即清零）：连续 2 次就不再让它原样重发，要求拆分 */
  const truncatedStreak = new Map<string, number>()
  let promiseNudges = 0 // 「光说不练」补救次数（实锤：白话承诺「这就改」但本轮无 tool_use，纯文本路径直接结束任务）
  /** 回灌 assistant 历史：思考模式开着时把这一轮的思考链一并带上（DeepSeek 带工具续轮的硬性要求）；思考关闭不带 */
  const assistantMessage = (content: ChatMessage['content'], thinking?: string): ChatMessage =>
    opts.thinking === 'enabled' && thinking?.trim()
      ? { role: 'assistant', content, reasoning: thinking }
      : { role: 'assistant', content }

  type ToolUse = ChatResult['toolUses'][number]

  /** 执行一个工具调用并落卡 */
  async function execToolUse(tu: ToolUse): Promise<{ result: ToolResult; block: ContentBlock }> {
    let result: ToolResult
    if (tu.inputError || typeof tu.input !== 'object' || tu.input === null) {
      // finish 被截断：把已完整的收尾白话前缀取出来当最终回答，不再让模型花 80 秒重发（调查员的 finish 同理）
      const salvaged =
        tu.name === 'finish' && tu.inputError === 'truncated'
          ? salvageTruncatedString(tu.rawInput ?? '', 'message').trim()
          : ''
      if (salvaged) {
        lastFinishMessage = `${salvaged}（回复被截断）`
        console.warn(
          `[agent] jobId=${jobId} 第 ${turn} 轮 finish 被截断，取已完整的 ${salvaged.length} 字当最终回答`
        )
        result = { ok: true, summary: '收工（回复被截断）', data: '已收尾' }
      } else if (tu.inputError === 'truncated') {
        truncNudges++ // 下一轮输出预算翻倍
        const streak = (truncatedStreak.get(tu.name) ?? 0) + 1
        truncatedStreak.set(tu.name, streak)
        console.warn(
          `[agent] jobId=${jobId} 第 ${turn} 轮工具 ${tu.name} 参数被截断（连续 ${streak} 次）`
        )
        result = {
          ok: false,
          summary: `${tu.name} 参数被截断`,
          data:
            streak >= 2
              ? `输出又被截断：「${tu.name}」已连续 ${streak} 次因为太长被截断，不要再原样重发。把这次要做的事拆成多次调用（例如 edits 分批、每批改几处；长文本分段给），或把参数精简到能一次输出完。`
              : '输出被截断（思考过长）：精简思考、直接输出工具调用；参数太长就拆成多次调用。'
        }
      } else {
        result = {
          ok: false,
          summary: `${tu.name} 参数解析失败`,
          data: '参数 JSON 解析失败（不是合法 JSON，也不是截断），请检查格式后重发：字符串里的换行要写成 \\n，正文里的双引号要转义成 \\"，数组与对象要闭合。'
        }
      }
    } else {
      truncatedStreak.delete(tu.name)
      try {
        result = await runOne(tu.name, (tu.input ?? {}) as Record<string, unknown>)
      } catch (err) {
        // 额度/网络/取消是整任务层面的失败，上抛由 jobs 层定终态；其余是工具内部异常，转成失败结果让模型自救
        if (err instanceof StepError) throw err
        // 中文报错是工具自己抛的业务提示（如「章节不存在」），只回给模型；其余才是内部异常，留堆栈
        if (!/[\u4e00-\u9fff]/.test(String((err as Error)?.message ?? ''))) {
          console.error(`[agent] jobId=${jobId} 工具 ${tu.name} 执行异常`, err)
        }
        result = {
          ok: false,
          summary: `${tu.name} 执行出错`,
          data: `工具执行时发生内部错误：${
            err instanceof Error ? err.message : String(err)
          }。可换个方式完成，或向作者说明。`
        }
      }
    }
    // 工具卡（作者可见的工作日志）：详情缺省用结果数据、截 2000 字防膨胀（全文走 resultBlocks 给 LLM）；
    // 工具可以用 card 换成给作者看的说明（直写的交稿卡不带正文），cardMeta 并进 meta（累计字数 / 任务简报）
    opts.say((result.card ?? result.data).slice(0, 2000), {
      kind: 'tool',
      jobId,
      tool: tu.name,
      summary: result.summary,
      ok: result.ok,
      ...result.cardMeta
    })
    return {
      result,
      block: {
        type: 'tool_result',
        tool_use_id: tu.id,
        content: result.ok ? clipData(result.data) : `失败：${result.data}`,
        is_error: !result.ok
      }
    }
  }

  /**
   * 执行一批工具调用，结果追加进 results；返回 finish 是否已收工（整批照常执行完——
   * 模型把 finish 和别的工具排在同一轮时，后面那些也是它交代的事，不能悄悄丢掉）
   */
  async function runToolBatch(list: ToolUse[], results: ContentBlock[]): Promise<boolean> {
    let finished = false
    for (const tu of list) {
      throwIfAborted() // 已取消：本轮剩余工具不再执行
      const r = await execToolUse(tu)
      results.push(r.block)
      if (tu.name === 'finish' && r.result.ok) finished = true
    }
    return finished
  }

  let turn = 0

  while (turn < budget) {
    opts.onTurn?.() // 每轮喂狗：有真实进展就续看门狗（挂死/死循环不喂→照杀）
    book = store.getBook(bookId) ?? book // 每轮重读（agent 可能改了配置/切了线）
    deliver() // 作者插话在每次模型调用之前送达（上一轮的工具已全部执行完）；系统提示每轮重建，解锁只读随之生效
    await compactIfNeeded()
    const line = store.activeLine(book)
    // 输出预算：思考计入输出 token（DeepSeek/GPT 系皆然），上限必须盖住「思考+正文」，只按实际生成计费；
    // 截断补救轮翻倍（8192 顶格实锤过三次静默中断，2026-11）
    const baseMax = opts.maxTokens ?? (opts.thinking === 'enabled' ? 16384 : 4000)
    const res = await callRaw(
      {
        slot: opts.slot ?? 'director',
        system: opts.system ?? agentSystem(book, line?.id ?? '', mode, readOnly),
        user: task,
        jsonHint: '',
        params: {
          messages,
          tools: activeTools,
          responseFormat: 'text',
          maxTokens: truncNudges > 0 ? baseMax * 2 : baseMax
        },
        onThinking: opts.onThinking,
        thinking: opts.thinking,
        signal,
        onRestart: opts.onRestart
      },
      opts.onDelta
    )
    // 思考块独立成卡（opencode 式交错：思考→工具→对话按真实顺序上墙）
    if ((res.thinking ?? '').trim()) {
      opts.say((res.thinking ?? '').trim().slice(0, 20000), { kind: 'thinking', jobId })
    }
    // 直写兜底：草稿开着时导演把正文直接当回复输出——够一章就收进草稿（不进聊天流），推它继续交
    const prose = res.text.trim()
    const dw = draft as DirectState | null
    if (prose && !res.toolUses.length && dw && nonspaceLen(prose) >= PLAIN_TEXT_MIN) {
      dw.gate.absorb(prose)
      turn++
      messages.push(assistantMessage(prose, res.thinking))
      messages.push({
        role: 'user',
        content: `（系统提示：你把正文直接当回复输出了，已收进草稿（累计 ${dw.gate.words()} 字），没有进聊天时间轴。继续用 submit_draft 交下一段；本章写完传 done:true 自检${
          dw.kind === 'rewrite' ? '，通过后系统自动替换进原章' : ''
        }。）`
      })
      continue
    }
    // 白话一律落库：带工具的轮次是过场说明（interim 标记，聊天历史回灌不取），纯文本轮是正式回复
    if (res.text.trim()) {
      opts.say(res.text.trim(), {
        kind: 'chat',
        jobId,
        interim: res.toolUses.length > 0 || undefined
      })
    }
    finishText = res.text.trim() || finishText
    turn++

    if (res.toolUses.length) {
      // 重建 assistant blocks（text + tool_use），供下轮回灌
      const blocks: ContentBlock[] = []
      if (res.text.trim()) blocks.push({ type: 'text', text: res.text.trim() })
      for (const tu of res.toolUses) {
        blocks.push({ type: 'tool_use', id: tu.id, name: tu.name, input: tu.input })
      }
      messages.push(assistantMessage(blocks, res.thinking))
    }
    if (!res.toolUses.length) {
      if (!res.text.trim() && res.stopReason === 'max_tokens' && emptyNudges < 2) {
        // 输出预算被思考耗尽（finish=length、无正文无工具）：不静默退出，推提示让模型直接作答
        emptyNudges++
        truncNudges++
        console.warn(
          `[agent] jobId=${jobId} 第 ${turn} 轮输出被截断（思考占满 max_tokens），第 ${emptyNudges} 次补救`
        )
        messages.push({
          role: 'user',
          content:
            '（系统提示：你上一轮把输出 token 全部耗在思考上，正文没有任何产出。现在压缩思考、直接给最终答复；要动手就调工具，不要重新展开长推理。）'
        })
        continue
      }
      if (!res.text.trim() && res.stopReason === 'max_tokens') {
        console.warn(`[agent] jobId=${jobId} 截断补救 ${emptyNudges} 次后仍空响应，放弃`)
        return {
          text: '（这轮回复被截断了：模型的思考占满输出上限，重试两次仍未产出。请把指令拆小一点再发，或稍后再试。）',
          turns: turn,
          chaptersCommitted
        }
      }
      // 光说不练检测：本轮承诺执行（这就改/马上删…）却没带任何工具调用——不放过，逼一轮。
      // 问句、报告、举例、引号里的承诺都不算（promiseToAct）；被追问后回「没有承诺 / 上一条是问句」也不再追第二次。
      // 只读下不追问：导演本就改不了，追问只会逼出第二遍「切回写作后我再改」（2026-12-02 线上实锤：两条几乎相同的更正卡）
      if (!readOnly && res.text.trim() && promiseNudges < 2) {
        const promise = promiseToAct(res.text)
        if (promise && promiseNudges > 0 && isPromiseProtest(res.text)) {
          console.warn(
            `[agent] jobId=${jobId} 第 ${turn} 轮模型说明上一条不是承诺（不再追问），按原回复收尾`
          )
          messages.push(assistantMessage(res.text.trim(), res.thinking))
          if (deliver()) continue
          return { text: finishText || '（导演没有说话）', turns: turn, chaptersCommitted }
        }
        if (promise) {
          promiseNudges++
          console.warn(
            `[agent] jobId=${jobId} 第 ${turn} 轮口头承诺「${promise}」但未调工具，第 ${promiseNudges} 次追问`
          )
          // 承诺原文先进历史，否则模型只看到「你刚才承诺了」却不知道自己承诺了什么
          messages.push(assistantMessage(res.text.trim(), res.thinking))
          messages.push({
            role: 'user',
            content:
              mode === 'free'
                ? '（系统提示：你刚才口头承诺要执行操作，但本轮没有调用任何工具。若确实有待执行的承诺，现在直接调用对应工具完成；若上一条其实没有承诺、只是提问或给建议，就用一句话等作者确认，不要再重复承诺。）'
                : '（系统提示：你刚才口头承诺要执行操作，但本轮没有调用任何工具。现在要么立即调用对应工具执行，要么向作者明确说明为什么暂不执行——禁止空头承诺。）'
          })
          continue
        }
      }
      // 纯文本终轮：作者的话此刻已经到了——先留在对话里，再查一次插话；有就接着跑，没有才收尾
      if (res.text.trim()) messages.push(assistantMessage(res.text.trim(), res.thinking))
      if (deliver()) continue
      return { text: finishText || '（导演没有说话）', turns: turn, chaptersCommitted }
    }

    // 执行这一轮的工具调用，结果回灌给模型
    const resultBlocks: ContentBlock[] = []
    const finished = await runToolBatch(res.toolUses, resultBlocks)
    messages.push({ role: 'user', content: resultBlocks })

    if (finished) {
      if (deliver()) continue // 收工后才到的插话把任务救活（deliver 会先把收尾话补给作者）
      const finishMsg = lastFinishMessage
      return {
        text: finishMsg || finishText || '完成',
        turns: turn,
        chaptersCommitted
      }
    }
  }
  opts.say(`已到最大轮数（${budget}），我先停在这里。`, { kind: 'chat', jobId })
  return { text: finishText || '到达最大轮数', turns: turn, chaptersCommitted }

  // ── 单工具执行（拦截工具内联） ──────────────────────────────────────────
  async function runOne(name: string, input: Record<string, unknown>): Promise<ToolResult> {
    if (opts.subagent) {
      // 模型幻觉出清单外的工具（写类居多）：拒掉，不给子智能体越权落库的机会
      if (!allowedTools.has(name)) {
        return {
          ok: false,
          summary: `${name} 不可用`,
          data: `你没有 ${name} 这个工具，只能用工具清单里的工具。`
        }
      }
      const taken = await opts.subagent.intercept?.(name, input)
      if (taken) return taken
    }
    // 只读闸在服务端：不管模型怎么想，写工具与意图工具到不了 store（卡照落，作者看得见导演试过）
    if (readOnly && !READONLY_ALLOWED.has(name)) {
      return { ok: false, summary: '已拦截（只读模式）', data: READONLY_DATA }
    }
    switch (name) {
      case 'finish': {
        lastFinishMessage = String(input.message ?? '')
        // 收工时还有一稿没定稿：提醒一句（带着没入书的草稿收工，这一稿就丢了）
        const draftNote = draft
          ? '（提醒：还有一稿没有定稿——新章用 commit_chapter 入书，整章重写随 done 自检通过自动替换；这样收工这一稿就丢了。）'
          : ''
        return { ok: true, summary: '收工', data: `已收尾${draftNote}` }
      }
      case 'write_chapter_draft': {
        const b = store.getBook(bookId) ?? book
        const line = store.activeLine(b)
        if (!line) return { ok: false, summary: '没有激活线', data: '当前书没有激活线' }
        const brief = String(input.brief ?? '').trim()
        const problem = briefProblem(brief)
        if (problem) return { ok: false, summary: '任务简报不合格', data: problem }
        // 导演给的是占位章题（「未定，由你自己拟题」之类）：不露占位话，这一章按「第 N 章」称呼，commit_chapter 时再定题
        const given = cleanChapterTitle(input.title)
        const untitled = isPlaceholderTitle(given)
        const position = store.effectiveChapters(line.id).length + 1
        const heading = untitled ? `第 ${position} 章` : `《${given}》`
        const targetWords =
          typeof input.targetWords === 'number' &&
          Number.isFinite(input.targetWords) &&
          input.targetWords > 0
            ? Math.trunc(input.targetWords)
            : b.targetWords
        sayDispatch(opts, name, `写${heading}`, brief)
        const styleRefs = await genStyleRefs(b, { title: heading, text: brief }, signal)
        // 进直写态：不再派写手（DECISIONS §21），正文由导演自己 submit_draft 分段交
        const gate = createDraftGate({
          book: b,
          lineId: line.id,
          targetWords,
          signal,
          onProgress: (chars) => opts.onProgress?.({ phase: 'draft', chars })
        })
        draft = { kind: 'new', gate, title: untitled ? '' : given, brief, targetWords }
        opts.onProgress?.({ phase: 'draft', chars: 0 })
        // 本章指引（作者提前登记的下一章要求）随开写注入，必须照办
        const guide = (opts.chapterGuide ?? '').trim()
        return {
          ok: true,
          summary: `开写${heading}`,
          data: [
            `已开写${heading}（目标 ${targetWords} 字）。正文用 submit_draft 分段交（每段 1500 字以内，直接接着已交内容写，不重复开头）；本章写完传 done:true 跑自检；被退回用 revise_draft 就地改（改完自动复检）。`,
            guide
              ? `## 本章指引（写作前定下的设计与要求，必须照办）\n${clipGuide(guide, GUIDE_CLIP)}`
              : '',
            untitled
              ? '章题没定：commit_chapter 时给 title（2-12 字，不带书名号、不写「第 N 章」）。'
              : '',
            styleRefs
              ? `## 范文起点（按本章内容自动检索；模仿句式节奏，严禁照抄内容或人名地名）\n${styleRefs}`
              : ''
          ]
            .filter(Boolean)
            .join('\n\n')
        }
      }
      case 'submit_draft': {
        if (!draft) {
          return {
            ok: false,
            summary: '没有进行中的直写',
            data: '先 write_chapter_draft 开写（写章任务）或 revise_chapter {brief} 进入整章重写，再用 submit_draft 交正文。'
          }
        }
        const r = draft.gate.submit(input)
        if (r) return r
        // 自检放行：新章提示去 commit_chapter；整章重写替换进原章
        return draft.kind === 'rewrite' ? finishRewrite('') : draft.gate.passResult()
      }
      case 'revise_draft': {
        if (!draft) {
          return {
            ok: false,
            summary: '没有进行中的直写',
            data: '先 write_chapter_draft 开写（写章任务）或 revise_chapter {brief} 进入整章重写，再用 revise_draft 改草稿。'
          }
        }
        const r = draft.gate.revise(input)
        if (r) return r
        const lead = `已替换 ${draft.gate.lastHits} 处，现在 ${draft.gate.words()} 字`
        return draft.kind === 'rewrite' ? finishRewrite(lead) : draft.gate.passResult(lead)
      }
      case 'read_last_draft': {
        if (!draft) {
          return {
            ok: false,
            summary: '没有草稿',
            data: '现在没有草稿：先 write_chapter_draft 开写（写章任务）或 revise_chapter {brief} 进入整章重写；已入书的章用 read_chapter 读。'
          }
        }
        const content = draft.gate.content()
        const total = content.length
        const from = Math.min(
          Math.max(0, Math.trunc(Number(input.from) || 0)),
          Math.max(0, total - 1)
        )
        const want =
          typeof input.maxChars === 'number' && input.maxChars > 0
            ? Math.trunc(input.maxChars)
            : READ_DRAFT_DEFAULT
        const end = Math.min(total, from + Math.min(want, READ_DRAFT_MAX))
        const more = end < total ? `\n…（第 ${from + 1}-${end} 字；继续往后传 from:${end}）` : ''
        return {
          ok: true,
          summary: `读草稿第 ${from + 1}-${end} 字`,
          data: `${content.slice(from, end)}${more}`,
          // 草稿是没入书的正文：只回给导演核对，工具卡详情换成说明
          card: `导演在核对直写的草稿（第 ${from + 1}-${end} 字，共 ${total} 字）。正文不入聊天，定稿入书后在成品卡里看全文。`
        }
      }
      case 'commit_chapter': {
        if (!draft) {
          return {
            ok: false,
            summary: '没有可入书的草稿',
            data: '先 write_chapter_draft 开写、submit_draft 交正文，再 commit_chapter'
          }
        }
        if (draft.kind === 'rewrite') {
          return {
            ok: false,
            summary: '重写中的草稿不走入书',
            data: '整章重写会在 submit_draft {done:true} 自检通过后自动替换进原章，不需要 commit_chapter。'
          }
        }
        if (!draft.gate.content().trim()) {
          return {
            ok: false,
            summary: '还没有正文',
            data: '先 submit_draft 交正文再 commit_chapter'
          }
        }
        // 导演交的本章纪要：30–2000 字，同 revise_chapter 的 summary 语义；没有它前情梗概就缺这一章的素材
        const summaryIn = typeof input.summary === 'string' ? input.summary.trim() : ''
        if (summaryIn && (summaryIn.length < SUMMARY_MIN || summaryIn.length > SUMMARY_MAX)) {
          return {
            ok: false,
            summary: '纪要无效',
            data: `summary 要 ${SUMMARY_MIN}–${SUMMARY_MAX} 字（现在是 ${summaryIn.length} 字）：按本章正文写纪要——关键事件、人物状态或关系的变化、伏笔、结尾停在什么局面。这次没有入书，修正后重发。`
          }
        }
        const b = store.getBook(bookId) ?? book
        const line = store.activeLine(b)
        if (!line) return { ok: false, summary: '没有激活线', data: '当前书没有激活线' }
        const prev = store.previousChapter(line.id)
        const clean = stripHtmlComments(draft.gate.content())
        // 章题可在这里改定：给了且不是占位话才覆盖，否则沿用开写时的章题（都没有按「未命名」入书）
        const wanted = cleanChapterTitle(input.title)
        const override = wanted && !isPlaceholderTitle(wanted) ? wanted : ''
        const title = override || draft.title || '未命名'
        // 章节指引的种子：作者交代（已批准的计划 / 倾向）+ 作者提前登记的要求 + 这次的任务简报。
        // 登记的要求取此刻槽里的最新值而不是开跑时的快照——写章途中导演还可能往槽里追加，入书后槽就清空了，
        // 用快照会把后登记的那部分丢掉。章行的 meta 不再写 brief / direction（全仓没有读者），留 '{}'
        const chapter = store.insertChapter({
          lineId: line.id,
          parentChapterId: prev?.id ?? '',
          title,
          content: clean,
          summary: '',
          guide: chapterGuideSeed({
            author: opts.chapterPlan || opts.chapterDirection,
            registered: store.getLine(line.id)?.nextGuide ?? '',
            brief: draft.brief
          }),
          meta: {}
        })
        if (summaryIn) store.updateChapterSummary(chapter.id, summaryIn)
        chaptersCommitted++
        // 自检报告（没跑过或改过后没复检会现跑）：major 提出来，入书与否由导演决定
        const report = draft.gate.finalReport()
        const majors = report.issues.filter((i) => i.level === 'major').length
        // 直写收工：进度条收起
        opts.onProgress?.(null)
        draft = null
        opts.onChapterCommitted?.(chapter, { summary: summaryIn })
        // 「第 N 章」按本线有效章序列的位置计（分叉线里章序号从 1 重排，orderNo 不可比）；
        // 带上章节 id：沉淀时 save_card / save_foreshadow 的证据要指向这一章
        const position = store.effectiveChapters(line.id).length
        const titleNote =
          wanted && !override
            ? `你传的章题「${wanted.slice(0, 30)}」是占位说法，没采用，沿用开写时的章题《${title}》。`
            : title === '未命名'
              ? '章题还没有，这一章按「未命名」入书了。'
              : ''
        const lintWarn = majors
          ? `注意：本章自检有 ${majors} 处 major（${lintNote(report)}），按你的判断入书了。`
          : ''
        const summaryNote = summaryIn
          ? '纪要已记录。'
          : '本章没交纪要：前情梗概里不会有这一章的素材，要补可用 revise_chapter 只传 summary。'
        return {
          ok: true,
          summary: `《${chapter.title}》已入书`,
          data: `已入书：第 ${position} 章《${chapter.title}》（${chapter.wordCount} 字，id=${chapter.id}）。${titleNote}${lintWarn}${summaryNote}继续沉淀（save_card/patch_character_state/save_foreshadow；save_card 与 save_foreshadow 必须带 evidence 原句），完成后 finish。`
        }
      }
      case 'revise_chapter': {
        const b = store.getBook(bookId) ?? book
        const line = store.activeLine(b)
        const resolved = resolveChapterRef(line?.id ?? '', input.chapterId)
        if ('problem' in resolved)
          return { ok: false, summary: '章节不存在', data: resolved.problem }
        const chapterId = resolved.chapter.id
        const chapter = resolved.chapter
        const instruction = String(input.instruction ?? '')
        // 导演交的新纪要：传了就直接落库，后台不再按正文重写——重写不知道导演改了什么设定，改稿后重写的纪要曾被（已裁撤的）纪要校对改残过
        const summaryText = typeof input.summary === 'string' ? input.summary.trim() : ''
        const summaryGiven = summaryText !== ''
        if (summaryGiven && (summaryText.length < SUMMARY_MIN || summaryText.length > SUMMARY_MAX))
          return {
            ok: false,
            summary: '纪要无效',
            data: `summary 要 ${SUMMARY_MIN}–${SUMMARY_MAX} 字（现在是 ${summaryText.length} 字）：按本章正文写纪要——关键事件、人物状态或关系的变化、伏笔、结尾停在什么局面。这次没有改动任何内容，修正后重发。`
          }
        const rawEdits: unknown = input.edits
        const hasEdits = Array.isArray(rawEdits) && rawEdits.length
        const brief = typeof input.brief === 'string' ? input.brief.trim() : ''
        // ── 章题（独立于正文改动）：只给 title（或 title + instruction、但没有 edits / brief）就是纯改章题 ──
        const rawTitle: unknown = input.title
        const hasTitle = rawTitle !== undefined && rawTitle !== null
        let renamedTitle: string | null = null
        if (hasTitle) {
          const want = explicitChapterTitle(rawTitle)
          if (want === null) {
            return {
              ok: false,
              summary: '章题不能用',
              data: '新章题不能用（空、占位话如「未定 / 由你自己拟题」，或超过 24 字）。给一个真正的章题，或去掉 title 只改正文。'
            }
          }
          if (want !== chapter.title) {
            store.renameChapterTitle(chapterId, want)
            renamedTitle = want
          }
        }
        const renameSuffix = renamedTitle
          ? `\n章题也已从《${chapter.title}》改为《${renamedTitle}》。`
          : ''
        const noHit = (): ToolResult => ({
          ok: false,
          summary: '改稿未命中原文',
          data: `修改定位失败：find 引文在原文中找不到，请重新引用原文逐字片段。${renameSuffix}`
        })
        /** 导演交的纪要落库并通知后台：只并进前情梗概、不重写；正文没动，事件也不用重抽 */
        const applySummary = (): void => {
          store.updateChapterSummary(chapterId, summaryText)
          if (opts.onChapterRevised) opts.onChapterRevised(chapterId, { summaryFresh: true })
          else noteRevisedChapter(chapterId, { summaryFresh: true })
        }
        /**
         * 改稿后的后台刷新走外层的 noteRevised（纪要重写 + 梗概合并、事件时间线重抽，fire-and-forget）；
         * jobs 层注入了去抖就交给它。summaryFresh = 导演交了新纪要：后台只并入、不重写
         */
        /** 回执里关于纪要 / 梗概的那一句：交了 summary 就说明已落库；没交提醒后台会重写、被推翻的旧说法要自己清 */
        const summaryNote = summaryGiven
          ? '纪要已按你交的落库（后台不再重写），前情梗概会在后台按它更正；这次改稿推翻了哪些旧说法，用 patch_recap 把前情梗概里的对应条目改掉或删掉。'
          : '本章纪要会在后台按新正文刷新（后台不知道你改了什么设定，改完顺手交 summary 更准）；前情梗概里涉及本章的旧说法需要你用 patch_recap 清理。'
        const apply = (applied: ReviseApplied): ToolResult => {
          const clean = stripHtmlComments(applied.next)
          const report = lintChapter(clean, { bannedWords: b.negativeWords })
          throwIfAborted()
          store.replaceChapterContent(chapterId, clean)
          if (summaryGiven) store.updateChapterSummary(chapterId, summaryText)
          noteRevised(chapterId, summaryGiven)
          const missed = applied.total - applied.applied
          return {
            ok: true,
            summary: `改好《${chapter.title}》`,
            data: `《${chapter.title}》已按「${briefOf(instruction)}」${
              applied.mode === 'rewrite'
                ? '整章重写'
                : `局部修改 ${applied.applied}/${applied.total} 处${
                    applied.hits > applied.applied
                      ? `（引文在全文重复出现，共改动 ${applied.hits} 处）`
                      : ''
                  }${missed > 0 ? `；${missed} 处引文未在原文中找到` : ''}`
            }并替换，${summaryNote}lint：${lintNote(report)}${renameSuffix}`
          }
        }

        // 只更新纪要：给了 summary、没有 edits / brief / title（instruction 视为对纪要的说明）
        if (summaryGiven && !hasEdits && !brief && !hasTitle) {
          applySummary()
          return {
            ok: true,
            summary: `更新《${chapter.title}》纪要`,
            data: `《${chapter.title}》纪要已按你交的落库，正文与章题没动；前情梗概会在后台按新纪要更正。`,
            card: `本章纪要已更新（正文与章题没动）：\n${summaryText}`
          }
        }

        // 纯改章题：给了 title 且没有 edits / brief（instruction 视为对改名的说明）
        if (hasTitle && !hasEdits && !brief) {
          let titleSummary: string
          let data: string
          if (renamedTitle === null) {
            titleSummary = '章题没变'
            data = `《${chapter.title}》本来就叫这个名，没有改动。`
          } else {
            const idx = store.effectiveChapters(chapter.lineId).findIndex((c) => c.id === chapterId)
            const shared = store
              .listLines(bookId)
              .filter((l) => store.effectiveChapters(l.id).some((c) => c.id === chapterId)).length
            titleSummary = `《${chapter.title}》改名为《${renamedTitle}》`
            data = `已改名：第 ${idx + 1} 章《${chapter.title}》→《${renamedTitle}》。正文与纪要没动。${
              shared > 1 ? `这一章同时属于 ${shared} 条线，改名对各线生效。` : ''
            }`
          }
          if (!summaryGiven) return { ok: true, summary: titleSummary, data }
          // 顺手交了纪要：章题之外把纪要也换了（正文照旧不动）
          applySummary()
          const renamed = data.replace('正文与纪要没动。', '正文没动。')
          return {
            ok: true,
            summary: titleSummary,
            data: `${renamed}${summaryNote}`,
            card: `${renamed}\n本章纪要已按你交的更新：\n${summaryText}`
          }
        }

        if (hasEdits) {
          // 逐条校验后才落章：缺 replace 的半截 edit 若按「删除」应用，等于悄悄删正文
          const edits: Array<{ find: string; replace: string }> = []
          for (const e of rawEdits) {
            const find = (e as { find?: unknown } | null)?.find
            const replace = (e as { replace?: unknown } | null)?.replace
            if (
              typeof e !== 'object' ||
              e === null ||
              typeof find !== 'string' ||
              !find ||
              typeof replace !== 'string'
            ) {
              return {
                ok: false,
                summary: 'edits 格式不对',
                data: '每条 edit 都要同时给 find（原文逐字引文）与 replace（改后文本；要删除传空串 ""）。这次没有改动任何内容，修正后重发。'
              }
            }
            edits.push({ find, replace })
          }
          const applied = applyRevisePlan(chapter.content, { edits })
          return 'noHit' in applied ? noHit() : apply(applied)
        }
        if (brief) {
          const tooLong = briefTooLong(brief)
          if (tooLong) return { ok: false, summary: '重写要求不合格', data: tooLong }
          if (draft) {
            return {
              ok: false,
              summary: '已有一稿在写',
              data: '当前已有一章在直写中（write_chapter_draft 开写的新章或上一次整章重写）。先把它写完入书 / 替换完，再发起新的重写。'
            }
          }
          // 进入导演直写态（不再派写手，DECISIONS §21）：重写不查字数（加长/缩短都是常见的改稿要求），
          // 自检放行后自动替换进原章；这一章的章节指引（当初的设计 + 之后追加的要求）随回执注入
          sayDispatch(opts, name, `重写《${chapter.title}》`, brief)
          const gate = createDraftGate({
            book: b,
            lineId: chapter.lineId,
            chapterId,
            targetWords: 0,
            signal,
            onProgress: (chars) => opts.onProgress?.({ phase: 'revise', chars })
          })
          draft = {
            kind: 'rewrite',
            gate,
            chapterId,
            chapterTitle: chapter.title,
            originalWords: chapter.wordCount,
            instructionBrief: briefOf(instruction),
            summaryGiven,
            summaryText,
            renameSuffix
          }
          // free（chat）模式没有直写工具：补进工具清单（下一轮请求起生效）
          ensureDirectTools()
          opts.onProgress?.({ phase: 'revise', chars: 0 })
          const guide = (chapter.guide ?? '').trim()
          return {
            ok: true,
            summary: `开始重写《${chapter.title}》`,
            data: [
              `进入整章重写：按修改要求把《${chapter.title}》整章重写。用 submit_draft 分段交重写后的全章（交的是全章，不是只交改动处；不查字数，长短按修改要求来）；交完传 done:true 自检，通过后系统自动替换进原章。`,
              guide
                ? `## 本章指引（本章当初的设计；与上面的修改要求冲突时以修改要求为准）\n${clipGuide(guide, GUIDE_CLIP)}`
                : ''
            ]
              .filter(Boolean)
              .join('\n\n')
          }
        }
        // 三条路径里的最后一条：只给 instruction 时由模型出改稿方案兜底
        const segment = typeof input.segment === 'string' ? input.segment : undefined
        const plan = await genRevisePlan(
          {
            book: b,
            lineId: chapter.lineId,
            chapter,
            instruction,
            segment
          },
          signal
        )
        const applied = applyRevisePlan(chapter.content, plan)
        return 'noHit' in applied ? noHit() : apply(applied)
      }
      case 'spawn_subagent': {
        const t = String(input.task ?? '').trim()
        if (!t) return { ok: false, summary: '调查任务为空', data: 'spawn_subagent 需要 task 参数' }
        const spec = researchSpec(t)
        const child = await runSubagent(spec, subHost)
        return {
          ok: true,
          summary: `调查员回报（${child.turns} 轮）`,
          data: child.text
        }
      }
      case 'propose_chapter': {
        const hint = typeof input.directionHint === 'string' ? input.directionHint : undefined
        const msg = opts.actions?.startChapter?.(hint)
        return {
          ok: true,
          summary: '已开章排队',
          data: msg ?? '写章任务已排进队列，我会自主完成全章。现在可以跟作者说「已开章」。'
        }
      }
      case 'request_review': {
        // 先把「第N章」「last」解析成确定的章：解析不了就明确拒绝，不能悄悄退回最新一章审错章
        const line = store.activeLine(store.getBook(bookId) ?? book)
        const resolved = resolveChapterRef(line?.id ?? '', input.chapterId ?? 'last')
        if ('problem' in resolved)
          return { ok: false, summary: '审读章节不存在', data: resolved.problem }
        const text = await opts.actions?.review?.(resolved.chapter.id)
        return {
          ok: !!text,
          summary: '审读报告已出',
          data: text ?? '审读功能不可用'
        }
      }
      case 'request_audit': {
        const text = await opts.actions?.audit?.()
        return {
          ok: !!text,
          summary: '审计报告已出',
          data: text ?? '审计功能不可用'
        }
      }
      default:
        return execTool(name, input, ctx)
    }
  }
}

function briefOf(s: string): string {
  return s.length > 40 ? `${s.slice(0, 40)}…` : s
}

/** 去空白后的字数（正文 / 纯文本兜底的「够不够一章」按这个口径） */
function nonspaceLen(s: string): number {
  return s.replace(/\s/g, '').length
}

/** 改章自检的一句话结论（只报告不入闸，问题大由作者再发指令） */
function lintNote(report: LintReport): string {
  return report.issues.length
    ? report.issues.map((i) => `[${i.rule}]${i.advice}`).join('；')
    : '干净'
}
