import type { AgentReport, Book, Chapter, StyleProfile } from '../../shared/types.js'
import { type EvidenceVerdict, evidenceInText } from '../agent/evidence.js'
import * as store from '../store.js'
import { callJson } from './callJson.js'
import { summaryProofreadSettled } from './consolidate.js'
import { type RecapRebuild, rebuildRunningRecap } from './storyRecap.js'
import { refreshStyleProfile, statsLine } from './styleProfile.js'

/**
 * 巩固任务（长期记忆阶段三）：每 8 章自动排的全书审计，在原审计之外多做几件事——
 * ① 对照近期原文与事件时间线复核设定卡 / 人物状态 / 伏笔，不一致只作为建议写进审计报告；
 * ② 把正文里立住、设定里却没有的事实提炼成新设定卡（每张带原句、服务端核对后才落库）；
 * ③ 用校对后的纪要 + 事件时间线整份重建前情梗概（storyRecap.rebuildRunningRecap）；
 * ④ 刷新文风画像（styleProfile.refreshStyleProfile）。
 * - 作者保留最终决定权：绝不自动改正文；设定卡 / 人物状态 / 伏笔的不一致只建议，不替作者改。
 * - 与原审计分开调用、分别兜底：任何一步失败都只记日志、在报告里写明「这一步没做成」，原审计照常出报告。
 * - 模型产出一律经服务端核对（依据原句逐字在正文里、指到的条目确在台账里、新卡不与现有卡同题），对不上就丢并留痕。
 */

/** 对照最近几章原文（每章最多带这么多字） */
const RECENT_CHAPTERS = 4
const RECENT_CHARS = 4000
/** 事件时间线带最近多少章（两个审计周期） */
const EVENT_CHAPTERS = 16
const EVENT_CHARS = 6000
const CARD_CHARS = 6000
const CARD_ITEM_CHARS = 200
const CHARACTER_CHARS = 4000
const FORESHADOW_CHARS = 3000
/** 每次至多提炼几张新卡 */
const NEW_CARDS_MAX = 5
/** 报告里至多列几条不一致（其余合并成一句「另有 N 处」） */
const INCONSISTENCY_MAX = 8
const CARD_TITLE_MAX = 40
const CARD_TEXT_MAX = 300
const NAME_MAX = 40
const NOTE_MAX = 200
const LOG_QUOTE_MAX = 120
/** 重建梗概前最多等后台校对多久：想用校对后的纪要，但审计任务不能无限期等回填 */
const PROOFREAD_WAIT_MS = 45_000

/** 身份行：冒烟桩按它把巩固调用路由到旁路应答，改这里要同步 scripts/smoke-m3-stub.mjs 等 */
const CONSOLIDATION_ROLE = '你是设定巩固员，只输出 JSON。'

const CONSOLIDATION_JSON_HINT =
  '{"inconsistencies":[{"target":"card|character|foreshadow","name":"台账里的标题或人物名","setting":"台账现在怎么写","text":"正文里实际怎样","evidence":"近期原文里连续的一句原话"}],"newCards":[{"kind":"geography|faction|history|power|item|custom","title":"标题","readerText":"正文里写出来的事实","authorText":"","evidence":"近期原文里连续的一句原话"}]}'

const CONSOLIDATION_SYSTEM = `${CONSOLIDATION_ROLE}
每写若干章，你对照近期正文与事件时间线，检查这本书的设定卡 / 人物状态 / 伏笔台账是否还跟得上故事，
并把正文里立住、设定里却没有的事实提炼成新设定卡。作者保留最终决定权：你只提建议与新卡，系统不会自动改动任何设定、人物状态、伏笔或正文。

## 材料说明
- 〔近期原文〕〔事件时间线〕是事实依据（事件时间线是系统按正文逐句核对过的）；〔设定卡〕〔人物状态〕〔伏笔〕是当前台账。
- 「第 N 章」按本书有效章序列的位置计。

## inconsistencies（台账与正文不一致之处）—— 只建议，不自动改
- 逐条核对台账：设定卡、人物状态（位置、身体状况、情绪、持有物、目标）、未闭合伏笔，与近期正文、事件时间线有没有矛盾或已过时
  （如人物早已离开某地、状态还写着在那儿；伏笔已回收仍标 open；设定卡写的规矩与正文里发生的事相反）。
- 每条 {"target":"card|character|foreshadow","name":"台账里的标题或人物名（原样）","setting":"台账现在怎么写（摘录）","text":"正文里实际怎样","evidence":"近期原文里连续的一句原话，逐字照抄"}。
- name 必须是台账里已有的标题 / 人物名，系统对不上就丢弃。正文没提到的不算矛盾；没有不一致就写 []，不要凑数。

## newCards（正文里立住、设定里没有的事实）
- 「立住」= 正文里明确写出、且会影响后续写作的事实：地点与规矩、势力与其人物、物品与来历、体系 / 规则、发生过的大事。一次性的动作、临时的心情不算。
- 先看〔设定卡〕，已有同题的卡不要再提（系统也会按标题去重）。
- 每条 {"kind":"geography|faction|history|power|item|custom","title":"2-10 字的标题","readerText":"读者已知的层面（正文里写出来的）","authorText":"正文明确写了才写，否则留空","evidence":"近期原文里连续的一句原话，逐字照抄"}。
- 最多 ${NEW_CARDS_MAX} 条，挑对后续写作最重要的。正文里没有依据的不要提。`

type Target = 'card' | 'character' | 'foreshadow'

/** 核对通过的一处不一致：name 确在台账里、evidence 确在近期某一章的正文里 */
export interface Inconsistency {
  target: Target
  name: string
  setting: string
  text: string
  evidence: string
  /** 依据原句所在的章（本线有效章序列里的位置） */
  pos: number
}

/** 巩固结果：审计任务把它并进报告；哪一步没做成也如实写上 */
export interface ConsolidationOutcome {
  inconsistencies: Inconsistency[]
  newCards: Array<{ id: string; title: string }>
  /** 前情梗概整份重建的结果；没做（失败 / 取消）时为 undefined */
  recap?: RecapRebuild
  /** 刷新后的文风画像；没做（失败 / 取消 / 书还没正文）时为 undefined */
  style?: StyleProfile
  /** 写进审计报告的发现（系统整理，以正文为准） */
  findings: AgentReport['findings']
  /** 总评后面追加的一段「【巩固】…」；什么都没做成也没失败时为空串 */
  summary: string
  /** 没做成的步骤与原因 */
  failures: string[]
}

/** pos = 在本线有效章序列里的序号（从 1 起） */
type ChapterAt = Chapter & { pos: number }

const TARGET_OF: Record<string, Target> = {
  card: 'card',
  设定卡: 'card',
  设定: 'card',
  character: 'character',
  人物: 'character',
  人物状态: 'character',
  foreshadow: 'foreshadow',
  伏笔: 'foreshadow'
}
const TARGET_LABEL: Record<Target, string> = {
  card: '设定卡',
  character: '人物状态',
  foreshadow: '伏笔'
}
/** 内置设定卡类别（其余自定义类别只收 2-6 个汉字的，免得模型随手编个英文词就多出一个标签页） */
const BUILTIN_KINDS = new Set(['geography', 'faction', 'history', 'power', 'item', 'custom'])
const CUSTOM_KIND = /^\p{Script=Han}{2,6}$/u

function str(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : ''
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…（截断）`
}

function quote(text: string): string {
  return text.length > LOG_QUOTE_MAX ? `${text.slice(0, LOG_QUOTE_MAX)}…` : text
}

function reasonOf(verdict: EvidenceVerdict): string {
  return verdict === 'too_short' ? '原句太短，不足 6 字' : '原句对不上近期正文'
}

/** 同题的判断：去掉空白与标点后一样就算同一张卡 */
function titleKey(title: string): string {
  return title.replace(/[\s\p{P}]/gu, '')
}

/**
 * 审计出完报告后调用：做巩固的各步，返回要并进报告的内容。绝不抛错——
 * 每一步各自兜底，失败只记日志、在结果里写明；任务被取消时停下后面的步骤。
 */
export async function consolidateAfterAudit(
  book: Book,
  lineId: string,
  chapters: Chapter[],
  opts: { signal?: AbortSignal; tick?: () => void } = {}
): Promise<ConsolidationOutcome> {
  const outcome: ConsolidationOutcome = {
    inconsistencies: [],
    newCards: [],
    findings: [],
    summary: '',
    failures: []
  }
  const aborted = (): boolean => Boolean(opts.signal?.aborted)
  /** 一步一兜底：记下失败原因；取消则不再往下走 */
  const step = async (name: string, fn: () => Promise<void>): Promise<void> => {
    if (aborted()) return
    opts.tick?.()
    try {
      await fn()
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      outcome.failures.push(`${name}没做成（${reason}）`)
      console.warn(`[consolidation] ${name}失败：${reason}`)
    }
  }

  const at = chapters.map((c, i) => ({ ...c, pos: i + 1 }))
  await step('复核设定与提炼新卡', async () => {
    const res = await reviewSettings(book, lineId, at, opts.signal)
    outcome.inconsistencies = res.inconsistencies
    outcome.newCards = res.newCards
  })
  await step('重建前情梗概', async () => {
    // 重建想用校对后的纪要：先等在跑的校对落定（有上限，回填长书时不能让审计任务干等；没轮到的章之后更正时会增量并进去）
    await summaryProofreadSettled(lineId, PROOFREAD_WAIT_MS)
    if (aborted()) return
    opts.tick?.()
    const r = await rebuildRunningRecap(lineId, opts.signal)
    if (r.ok) outcome.recap = r
    else outcome.failures.push(`重建前情梗概没做成（${r.reason}），保留原有的`)
  })
  await step('刷新文风画像', async () => {
    const profile = await refreshStyleProfile(book, lineId, opts.signal)
    if (profile) outcome.style = profile
  })
  if (aborted()) outcome.failures.push('任务已取消，后面的巩固步骤没有做')
  outcome.findings.push(...findingsOf(outcome))
  outcome.summary = summaryOf(outcome)
  return outcome
}

/** 总评后追加的一段：让作者在报告开头就看得出巩固做了什么 */
function summaryOf(o: ConsolidationOutcome): string {
  const parts = [
    o.inconsistencies.length
      ? `台账有 ${o.inconsistencies.length} 处与近期正文对不上（只是建议，没替你改）`
      : o.failures.some((f) => f.startsWith('复核设定'))
        ? ''
        : '台账与近期正文没有对不上的地方',
    o.newCards.length ? `按正文提炼了 ${o.newCards.length} 张新设定卡（未钉选、以正文为准）` : '',
    o.recap ? `前情梗概已按校对后的纪要与事件时间线整份重建（${o.recap.chars} 字）` : '',
    o.style
      ? `文风画像已刷新（平均句长 ${o.style.stats.avgSentence} 字、对白 ${Math.round(o.style.stats.dialogueRatio * 100)}%）`
      : ''
  ].filter(Boolean)
  if (!parts.length && !o.failures.length) return ''
  return `【巩固】${parts.join('；') || '这一步没有产出'}${
    o.failures.length ? `。没做成的：${o.failures.join('；')}` : ''
  }`
}

/** 巩固结果 → 审计报告里的发现（系统整理，以正文为准；不一致只是建议，没有改动任何设定） */
function findingsOf(outcome: ConsolidationOutcome): AgentReport['findings'] {
  const findings: AgentReport['findings'] = []
  for (const x of outcome.inconsistencies.slice(0, INCONSISTENCY_MAX))
    findings.push({
      dimension: `${TARGET_LABEL[x.target]}复核`,
      level: 'warn',
      quote: x.evidence,
      comment: `「${x.name}」台账里写的是：${x.setting}；第${x.pos}章正文里是：${x.text}。（系统对照原文整理，以正文为准；只是建议，没有替你改${TARGET_LABEL[x.target]}）`
    })
  const rest = outcome.inconsistencies.length - INCONSISTENCY_MAX
  if (rest > 0)
    findings.push({
      dimension: '复核',
      level: 'warn',
      quote: '',
      comment: `另有 ${rest} 处台账与正文对不上，这里放不下；细节问导演，或到设定页逐条核对。`
    })
  if (outcome.newCards.length)
    findings.push({
      dimension: '提炼新卡',
      level: 'good',
      quote: '',
      comment: `按正文整理出 ${outcome.newCards.length} 张新设定卡（未钉选，标「系统整理」，以正文为准，不合适直接删）：${outcome.newCards
        .map((c) => `《${c.title}》`)
        .join('')}`
    })
  if (outcome.recap)
    findings.push({
      dimension: '前情梗概',
      level: 'good',
      quote: '',
      comment: outcome.recap.changed
        ? `已按校对后的纪要与事件时间线整份重建：${outcome.recap.chars} 字，覆盖到第 ${outcome.recap.covers} 章（系统整理，以正文为准）。`
        : `按校对后的纪要与事件时间线重建了一遍，与原有梗概一致，没有改动。`
    })
  if (outcome.style)
    findings.push({
      dimension: '文风画像',
      level: 'good',
      quote: '',
      comment: `已按 ${outcome.style.stats.chapters} 章正文刷新（系统整理，供写手与审读参照，不覆盖你的文风设置）：${statsLine(
        outcome.style.stats
      )}${outcome.style.points.length ? `；要点 ${outcome.style.points.length} 条` : ''}`
    })
  if (outcome.failures.length)
    findings.push({
      dimension: '巩固',
      level: 'warn',
      quote: '',
      comment: `巩固有几步没做成（不影响上面的审计）：${outcome.failures.join('；')}`
    })
  return findings
}

// ── 材料 ─────────────────────────────────────────────────────────────────────

function recentText(recent: ChapterAt[]): string {
  return recent
    .map((c) => `第${c.pos}章《${c.title}》：\n${clip(c.content, RECENT_CHARS)}`)
    .join('\n\n')
}

function timelineText(at: ChapterAt[]): string {
  const recent = at.slice(-EVENT_CHAPTERS)
  const pos = new Map(recent.map((c) => [c.id, c.pos]))
  const lines = store
    .listEvents(recent.map((c) => c.id))
    .map(
      (e) =>
        `第${pos.get(e.chapterId) ?? '?'}章〔${
          e.kind === 'relation'
            ? '关系变化'
            : e.kind === 'place'
              ? '地点转移'
              : e.kind === 'foreshadow'
                ? '伏笔'
                : '事件'
        }〕${clip(e.description, 120)}${e.characters.length ? `（人物：${e.characters.join('、')}）` : ''}${
          e.place ? `（地点：${e.place}）` : ''
        }`
    )
  return clip(lines.join('\n'), EVENT_CHARS)
}

function cardsText(lineId: string): string {
  const lines = store
    .listCards(lineId)
    .map(
      (c) =>
        `【${c.title}】(${c.kind})${c.readerText ? ` 读者已知：${clip(c.readerText, CARD_ITEM_CHARS)}` : ''}${
          c.authorText ? ` 作者真相：${clip(c.authorText, CARD_ITEM_CHARS)}` : ''
        }`
    )
  return clip(lines.join('\n'), CARD_CHARS)
}

function charactersText(lineId: string): string {
  const lines = store.listCharacters(lineId).map((c) => {
    const st = Object.entries(c.state)
      .filter(([, v]) => v)
      .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
      .join('；')
    const data = Object.entries(c.data)
      .filter(([, v]) => v !== null && v !== undefined && v !== '')
      .map(([k, v]) => `${k}：${typeof v === 'string' ? v : JSON.stringify(v)}`)
      .join('；')
    const rel = c.relations.length
      ? `；关系：${c.relations.map((r) => `${r.to}(${r.label})`).join('、')}`
      : ''
    return `【${c.name}】${c.role ? `(${c.role})` : ''}${st ? ` 状态：${st}` : ''}${rel}${
      data ? `\n  人设：${clip(data, 150)}` : ''
    }`
  })
  return clip(lines.join('\n'), CHARACTER_CHARS)
}

function foreshadowsText(lineId: string): string {
  const lines = store
    .listForeshadows(lineId)
    .filter((f) => f.status !== 'resolved')
    .map((f) => `[${f.status}] ${f.title}：${clip(f.detail, 120)}`)
  return clip(lines.join('\n'), FORESHADOW_CHARS)
}

// ── 复核设定 + 提炼新卡（一次调用，同一份材料） ─────────────────────────────

async function reviewSettings(
  book: Book,
  lineId: string,
  at: ChapterAt[],
  signal?: AbortSignal
): Promise<{ inconsistencies: Inconsistency[]; newCards: ConsolidationOutcome['newCards'] }> {
  const recent = at.slice(-RECENT_CHAPTERS)
  const res = await callJson<{ inconsistencies?: unknown; newCards?: unknown }>({
    slot: 'utility',
    system: CONSOLIDATION_SYSTEM,
    user: `〔近期原文〕
${recentText(recent)}

〔事件时间线〕（系统按正文逐句核对过的参考，以正文为准）
${timelineText(at)}

〔设定卡〕
${cardsText(lineId)}

〔人物状态〕
${charactersText(lineId)}

〔伏笔〕
${foreshadowsText(lineId)}

《${book.title}》写到第 ${at.length} 章。核对台账与正文，提炼新卡。`,
    jsonHint: CONSOLIDATION_JSON_HINT,
    maxTokens: 3500,
    signal
  })
  return {
    inconsistencies: parseInconsistencies(res?.inconsistencies, lineId, recent),
    newCards: parseNewCards(res?.newCards, lineId, recent)
  }
}

/** 依据原句在最近哪一章的正文里（逐字核对）；哪章都不在返回 null */
function locate(evidence: string, recent: ChapterAt[]): ChapterAt | null {
  if (!evidence) return null
  for (const c of recent) if (evidenceInText(evidence, c.content) === 'ok') return c
  return null
}

/** 原句为什么没过：太短 / 对不上（对哪章都一样，拿空文本判长度即可） */
function whyNot(evidence: string): EvidenceVerdict {
  return evidenceInText(evidence, '')
}

/**
 * 模型产出 → 核对通过的不一致：指到的条目得在台账里、依据原句得在近期正文里；对不上的丢弃并留痕。
 * 只做字符串核对，不读含义——挡住「正文里没写的事」混进建议。
 */
function parseInconsistencies(list: unknown, lineId: string, recent: ChapterAt[]): Inconsistency[] {
  if (!Array.isArray(list)) return []
  const roster: Record<Target, Set<string>> = {
    card: new Set(store.listCards(lineId).map((c) => c.title)),
    character: new Set(store.listCharacters(lineId).map((c) => c.name)),
    foreshadow: new Set(store.listForeshadows(lineId).map((f) => f.title))
  }
  const out: Inconsistency[] = []
  const dropped: string[] = []
  const seen = new Set<string>()
  for (const item of list) {
    if (typeof item !== 'object' || item === null) continue
    const x = item as Record<string, unknown>
    const target = TARGET_OF[str(x.target, NAME_MAX).toLowerCase()]
    const name = str(x.name, NAME_MAX)
    const setting = str(x.setting, NOTE_MAX)
    const text = str(x.text, NOTE_MAX)
    const evidence = typeof x.evidence === 'string' ? x.evidence.trim() : ''
    if (!target || !name || !setting || !text) continue
    const key = `${target}\u0000${name}\u0000${text}`
    if (seen.has(key)) continue
    if (!roster[target].has(name)) dropped.push(`${name}（台账里没有这一条）`)
    else {
      const at = locate(evidence, recent)
      if (!at)
        dropped.push(
          `${name}｜${text}（${reasonOf(whyNot(evidence))}，所引原句「${quote(evidence)}」）`
        )
      else {
        seen.add(key)
        out.push({ target, name, setting, text, evidence, pos: at.pos })
      }
    }
  }
  if (dropped.length)
    console.warn(
      `[consolidation] ${dropped.length} 条「不一致」没过核对，不进报告：${dropped.join('；')}`
    )
  return out
}

/**
 * 模型产出 → 落库的新卡：依据原句得在近期正文里、不与现有卡同题（本批内也不重复）、每次至多 NEW_CARDS_MAX 张。
 * 一律非钉选，标「系统整理」、附依据原句与出处；对不上的丢弃并留痕。
 */
function parseNewCards(
  list: unknown,
  lineId: string,
  recent: ChapterAt[]
): ConsolidationOutcome['newCards'] {
  if (!Array.isArray(list)) return []
  const titles = new Set(store.listCards(lineId).map((c) => titleKey(c.title)))
  const out: ConsolidationOutcome['newCards'] = []
  const dropped: string[] = []
  for (const item of list) {
    if (out.length >= NEW_CARDS_MAX) {
      console.warn(`[consolidation] 模型给了 ${list.length} 张新卡，只留前 ${NEW_CARDS_MAX} 张`)
      break
    }
    if (typeof item !== 'object' || item === null) continue
    const c = item as Record<string, unknown>
    const title = str(c.title, CARD_TITLE_MAX)
    if (!title) continue
    const evidence = typeof c.evidence === 'string' ? c.evidence.trim() : ''
    const at = locate(evidence, recent)
    if (!at) dropped.push(`《${title}》（${reasonOf(whyNot(evidence))}）`)
    else if (titles.has(titleKey(title))) dropped.push(`《${title}》（与现有卡同题）`)
    else {
      titles.add(titleKey(title))
      const kindRaw = str(c.kind, 10).toLowerCase()
      const kind = BUILTIN_KINDS.has(kindRaw)
        ? kindRaw
        : CUSTOM_KIND.test(kindRaw)
          ? kindRaw
          : 'custom'
      const saved = store.saveCard({
        lineId,
        kind,
        title,
        readerText: str(c.readerText, CARD_TEXT_MAX),
        authorText: str(c.authorText, CARD_TEXT_MAX),
        pinned: false,
        tags: ['系统整理'],
        data: {
          整理说明: '系统整理，以正文为准',
          依据原句: evidence,
          出处: `第${at.pos}章《${at.title}》`
        }
      })
      if (saved) out.push({ id: saved.id, title: saved.title })
    }
  }
  if (dropped.length)
    console.warn(`[consolidation] ${dropped.length} 张新卡没过核对，不落库：${dropped.join('；')}`)
  if (out.length)
    console.log(`[consolidation] 提炼新卡 ${out.length} 张：${out.map((c) => c.title).join('、')}`)
  return out
}
