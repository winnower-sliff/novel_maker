import type { AgentReport, Book, Chapter, LintReport } from '../../shared/types.js'
import { lintChapter } from '../lint.js'
import { callJson } from './callJson.js'
import { type BriefFocus, buildStoryBrief } from './context.js'
import { bookBasics, directorPersona, redlineBlock, styleBlock, wordListBlock } from './prompts.js'
import { reviewStyle, styleProfileBlock } from './styleProfile.js'

/**
 * 写作子步骤（供 jobs.ts 编排、agent 工具调用）：
 * 自检 / 改章计划 / 计划书 / 审读·审计·诊断。
 * 正文生成由导演直写（agent/loop.ts + agent/draft.ts），这里不再拼写作提示。
 * 每步一到数次 LLM 调用；可取消的入口都收 AbortSignal（任务被取消/看门狗终止时立刻停手）。
 */

const WRITER_SLOT = 'writer' as const

/**
 * 书的稳定信息（基础信息/红线/正负词/文风）+ 写作简报：改稿、审读、审计、诊断共用这一份。
 * 判断文风的步骤（审读、审计）带上本书既有文风画像（系统整理的参照，有画像才出这一节）。
 */
function base(
  book: Book,
  lineId: string,
  focus?: BriefFocus,
  opts: { styleProfile?: boolean } = {}
): string {
  return `${bookBasics(book)}${redlineBlock(book)}${wordListBlock(book)}${styleBlock(book)}${
    opts.styleProfile ? styleProfileBlock(book.id) : ''
  }\n\n${buildStoryBrief(book, lineId, focus)}`
}

// ── selfcheck（W6：零成本 lint；写作子智能体用它主持退回与入书） ──────────────

export function selfCheck(
  book: Book,
  _lineId: string,
  draft: string,
  prevTail?: string
): LintReport {
  return lintChapter(draft, {
    prevTail,
    targetWords: book.targetWords,
    bannedWords: book.negativeWords
  })
}

// ── revise：改章（局部编辑为主，整章重写为兜底；替换见 store.replaceChapterContent） ──

export interface ReviseInput {
  book: Book
  lineId: string
  chapter: Chapter
  instruction: string
  /** 局部改：引述要改的那一段原文 */
  segment?: string
}

/** 模型产出的改稿计划：多处局部替换，或整章重写 */
export interface RevisePlan {
  /** 整章重写（推倒重来时才用） */
  rewrite?: string
  /** 局部替换：find=原文逐字引文；replace=改后文本（空串=删除该片段） */
  edits?: Array<{ find: string; replace: string }>
}

/**
 * 字面量替换全部命中处（agent/writer.ts 的 revise_draft 也用它）。
 * 不走 String.replace：替换串里的 $& $' 会被当成特殊模式展开
 */
export function replaceLiteral(
  text: string,
  find: string,
  replace: string
): { next: string; hits: number } {
  const parts: string[] = []
  let from = 0
  for (let hits = 0; ; hits++) {
    const at = text.indexOf(find, from)
    if (at < 0) return { next: parts.concat(text.slice(from)).join(''), hits }
    parts.push(text.slice(from, at), replace)
    from = at + find.length
  }
}

export type ReviseApplied = {
  next: string
  /** 命中的 edits 条数 / 总条数 */
  applied: number
  total: number
  /** 局部替换实际改动的处数（一条 find 在全文命中多次都算上） */
  hits: number
  mode: 'edits' | 'rewrite'
}

/** 应用改稿计划；edits 全未命中时报 noHit（调用方据此改走整章重写或提示作者） */
export function applyRevisePlan(
  content: string,
  plan: RevisePlan
): ReviseApplied | { noHit: true } {
  const rw = plan.rewrite?.trim()
  if (rw) return { next: rw, applied: 1, total: 1, hits: 1, mode: 'rewrite' }
  const edits = (plan.edits ?? []).filter(
    (e) => e && typeof e.find === 'string' && e.find.length > 0
  )
  if (!edits.length) return { noHit: true }
  let next = content
  let applied = 0
  let hits = 0
  for (const e of edits) {
    const r = replaceLiteral(next, e.find, e.replace ?? '')
    if (!r.hits) continue
    next = r.next
    applied++
    hits += r.hits
  }
  if (!applied) return { noHit: true }
  return { next, applied, total: edits.length, hits, mode: 'edits' }
}

export async function genRevisePlan(input: ReviseInput, signal?: AbortSignal): Promise<RevisePlan> {
  const { book, lineId, chapter, instruction, segment } = input
  // 带上改稿指令：被点名的人物顺带带出人设，改出来的言行不跑偏
  const ctx = base(book, lineId, { text: `${instruction}\n${segment ?? ''}` })
  const segBlock = segment
    ? `\n## 作者圈定的目标段\n作者只想动下面这一段（改动都落在这里，其余部分不碰）：\n${segment}`
    : ''
  return await callJson<RevisePlan>({
    slot: WRITER_SLOT,
    system: directorPersona(),
    user: `${ctx}

## 任务
改第${chapter.orderNo}章《${chapter.title}》。当前正文：
${chapter.content}

## 作者的修改指令
${instruction}${segBlock}

## 改稿方式（重要）
- 默认用**局部替换**（edits）：每处改动给一条 {find, replace}。find=要改的原文**逐字引文**（10 字以上、足以在全文中唯一定位，含标点）；replace=改后的完整文本（空串=删除）。
- 可以一次给多条 edits（多处修改），按顺序应用。
- 只有指令要求推倒重写/大结构调整（如换视角、重排全章）才用 rewrite：输出整章新正文。
- 未被点名的部分一个字都不要动。`,
    jsonHint:
      '{"edits":[{"find":"原文精确引文","replace":"改后文本"}]}\n或 {"rewrite":"整章新正文"}',
    maxTokens: Math.max(Math.ceil(chapter.content.length * 1.6), 4096),
    signal
  })
}

// ── 计划模式（书级开关：写章前先出计划书，作者过目后才动笔） ──────────────────

/** 计划书里最多带多少字的下一章要求 */
const PLAN_GUIDE_MAX = 2000

export async function genChapterPlan(
  book: Book,
  lineId: string,
  hint: string,
  signal?: AbortSignal,
  guide = ''
): Promise<string> {
  const ctx = base(book, lineId)
  const nextGuide = guide.trim()
  const res = await callJson<{ plan?: string }>({
    slot: 'utility',
    system: directorPersona(),
    user: `${ctx}

## 任务
为下一章制定写作计划书（作者开了「先计划」模式：动笔前要先过目）。
${hint ? `作者给的倾向：${hint}\n` : '作者没有给倾向，综合现状自主定。'}${
  nextGuide
    ? `作者提前登记的要求（计划必须照它定）：\n${nextGuide.slice(0, PLAN_GUIDE_MAX)}${nextGuide.length > PLAN_GUIDE_MAX ? '…（截断）' : ''}\n`
    : ''
}计划书 ≤600 字，用 Markdown 小节写清楚：
- **走向**：本章主线与结尾悬念
- **设定改动**：要新增/修改哪些设定卡、人物状态（不动就写「无」）
- **伏笔**：要埋/回收哪些伏笔（没有写「无」）
- **风险**：连续性/文风上要注意的点`,
    jsonHint: '{"plan":"# 下一章计划\\n- **走向**：…"}',
    maxTokens: 1500,
    signal
  })
  if (!res?.plan?.trim()) throw new Error('模型未产出计划')
  return res.plan.trim()
}

// ── 子代理审读（M4：review 七维 / audit 漂移+空转+连续性 / diagnose 问答） ────

const REVIEWER_PERSONA = `你是独立的审稿编辑（与写作视角隔离），只读不写。纪律：
- 每条发现必须附原文引文（quote，20 字以内），无引文不收录。
- 好的维度也要给 good 评语，七维全评，不许空着。
- 不复述剧情，只给编辑判断。`

export async function genReview(
  book: Book,
  lineId: string,
  chapter: Chapter,
  signal?: AbortSignal
): Promise<AgentReport> {
  const ctx = base(book, lineId, undefined, { styleProfile: true })
  const report = await callJson<AgentReport>({
    slot: 'reviewer',
    system: REVIEWER_PERSONA,
    user: `${ctx}

## 任务
审读第${chapter.orderNo}章《${chapter.title}》正文：
${chapter.content.slice(0, 14000)}

按七个维度评审：张力 / 文风 / 节奏 / 逻辑 / 对话 / 感官 / 钩子（章末留人程度）。
每维一条 finding：level（good=达标/warn=可改进/bad=有问题）、quote（原文引文）、comment（具体判断，不复述剧情）。
verdict 是 100 字内总评。score 是 1-5 总分。suggestions 给 0-3 条可执行的修改建议。`,
    jsonHint: `{"verdict":"...","score":4,"findings":[{"dimension":"张力","level":"warn","quote":"...","comment":"..."}],"suggestions":["..."]}`,
    maxTokens: 3000,
    signal
  })
  if (!report?.verdict) throw new Error('模型未产出有效审读报告')
  const normalized = normalizeReport(report, 'review')
  // 「风格」一节（阶段三）：本章与既有文风 / 前几章 / 作者文风设置的偏离（引句逐条核对本章正文）+ 确定性指标；
  // 只给建议、不改稿。这一节自己兜底，模型那步失败只是少它，不让审读失败
  const style = await reviewStyle(book, lineId, chapter, signal)
  normalized.findings.push(...style.findings)
  normalized.suggestions.push(...style.suggestions)
  return normalized
}

export async function genAudit(
  book: Book,
  lineId: string,
  recent: Array<{ orderNo: number; title: string; summary: string }>,
  latestTwo: Chapter[],
  signal?: AbortSignal
): Promise<AgentReport> {
  const ctx = base(book, lineId, undefined, { styleProfile: true })
  const report = await callJson<AgentReport>({
    slot: 'reviewer',
    system: REVIEWER_PERSONA,
    user: `${ctx}

## 任务
对本书最近章节做跨章审计（三个固定维度+自由补充）：
1. 文风漂移：最近文风是否偏离开书定的文风（对照上文文风设定，以及「本书既有文风」画像——如有），是否趋同平淡。
2. 剧情空转：最近几章是否有实质推进（人物目标/关系/信息量/伏笔任一前进才算），连续 2 章无推进要标 bad。
3. 连续性：时间线/地点/人物状态/已知信息是否有前后矛盾。

## 最近章节摘要
${recent.map((c) => `第${c.orderNo}章《${c.title}》：${c.summary}`).join('\n')}

## 最近两章全文
${latestTwo.map((c) => `第${c.orderNo}章《${c.title}》：\n${c.content.slice(0, 6000)}`).join('\n\n')}

findings 每维一条（dimension 用「文风漂移/剧情空转/连续性」），verdict 100 字内总结健康状况，score 1-5，suggestions 给可执行修正方向。`,
    jsonHint: `{"verdict":"...","score":4,"findings":[{"dimension":"文风漂移","level":"good","quote":"...","comment":"..."}],"suggestions":["..."]}`,
    maxTokens: 3000,
    signal
  })
  if (!report?.verdict) throw new Error('模型未产出有效审计报告')
  return normalizeReport(report, 'audit')
}

export async function genDiagnose(
  book: Book,
  lineId: string,
  question: string,
  signal?: AbortSignal
): Promise<AgentReport> {
  const ctx = base(book, lineId)
  const report = await callJson<AgentReport>({
    slot: 'director',
    system: `${directorPersona()}

当前是诊断模式：作者在向你提问（关于剧情、人物、伏笔、下一步走向、如果开新线会怎样等）。基于全书上下文如实回答，判断要落在具体章节数据上。answer写在 verdict 字段。`,
    user: `${ctx}

## 作者的问题
${question}

verdict 里给出你的回答（300 字内，直接了当，可分点）。findings 里列出支撑你判断的证据（dimension=依据类型如「伏笔」「人物状态」，quote 引章节摘要或原文，comment 说明）。suggestions 给 0-3 条可选的下一步动作。score 填 0。`,
    jsonHint: `{"verdict":"...","score":0,"findings":[{"dimension":"伏笔","level":"warn","quote":"...","comment":"..."}],"suggestions":["..."]}`,
    maxTokens: 3000,
    signal
  })
  if (!report?.verdict) throw new Error('模型未产出有效诊断')
  return normalizeReport(report, 'diagnose')
}

function normalizeReport(raw: AgentReport, kind: AgentReport['kind']): AgentReport {
  return {
    kind,
    verdict: raw.verdict,
    score: typeof raw.score === 'number' ? raw.score : 0,
    findings: Array.isArray(raw.findings)
      ? raw.findings
          .filter((f) => f?.dimension)
          .map((f) => ({
            dimension: f.dimension,
            level: f.level === 'bad' || f.level === 'warn' ? f.level : 'good',
            quote: f.quote ?? '',
            comment: f.comment ?? ''
          }))
      : [],
    suggestions: Array.isArray(raw.suggestions) ? raw.suggestions.filter(Boolean) : []
  }
}
