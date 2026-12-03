import type { Book, Card, Character, StatusCard, StoryEvent } from '../../shared/types.js'
import { GUIDE_CLIP } from '../agent/chapterGuide.js'
import { pickRelated, type RelatedMemory } from '../search.js'
import {
  activeLine,
  effectiveChapters,
  getBook,
  getLine,
  getRunningMemory,
  listCards,
  listCharacters,
  listForeshadows,
  listMemories,
  mentionsCharacter
} from '../store.js'
import { knowledgeText } from './archive.js'

/**
 * 写作简报（导演与写手共用的同一份上下文，M3）：
 * 钉选设定 → 前情梗概 → 人物 → 伏笔 → 本章出场人物人设 → 相关设定卡 → 相关前情 → 近章细记 → 本章计划。
 * 稳定内容在前、每章都变的在后（DeepSeek 前缀缓存按前缀整体命中）。
 * 预算（字符）：引用≤35%、历史≤25%、检索≤15%，超限从低优先级截断。
 */

const BUDGET_TOTAL = 24000
const BUDGET_REF = Math.floor(BUDGET_TOTAL * 0.35)
const BUDGET_HISTORY = Math.floor(BUDGET_TOTAL * 0.25)
const BUDGET_LOOKUP = Math.floor(BUDGET_TOTAL * 0.15)

/** 近章细记带最后几章（更早的靠前情梗概） */
const RECENT_CHAPTERS = 8
/** 前情梗概入库时已卡在 2200 字内；这里只是防脏数据的兜底上限 */
const RECAP_MAX = 3000
const MAX_FOCUS_CHARACTERS = 6
const MAX_RELATED_CARDS = 5
/** 出场人物与相关设定卡是本章专属段：按「人数 × 单份上限」给足预算，免得排在后面的被截没 */
const BUDGET_CAST = 6000
const BUDGET_CARDS = 5000
const PERSONA_DATA_MAX = 400
const CARD_DATA_MAX = 800
/** 相关前情（事件 + 原文摘句）的总预算 */
const BUDGET_RELATED = 1500
/** 每个出场人物带几条「已知」（取最近的；全量用 get_character 查） */
const KNOWN_PER_CAST = 6

export interface BriefFocus {
  /** 本章大纲、作者交代等文本：用来挑「本章出场人物」与「相关设定卡」 */
  text?: string
  /** 计划模式下已批准的本章计划 */
  plan?: string
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…（截断）`
}

function cardText(card: Card): string {
  const parts = [`【${card.title}】(${card.kind})`]
  if (card.readerText) parts.push(`读者已知：${card.readerText}`)
  if (card.authorText) parts.push(`作者真相：${card.authorText}`)
  if (card.revealPlan) parts.push(`揭示计划：${card.revealPlan}`)
  return parts.join('\n')
}

/** 人物现状一行：有别称的带出来（正文里叫他「船娘」时，写手才知道这里列的柳三娘就是那个人） */
function characterText(c: Character): string {
  const st = Object.entries(c.state)
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join('；')
  const rel = c.relations.length
    ? `；关系：${c.relations.map((r) => `${r.to}(${r.label})`).join('、')}`
    : ''
  return `【${c.name}】${c.role ? `（${c.role}）` : ''}${c.aliases.length ? `（又称：${c.aliases.join('、')}）` : ''}${st ? ` 状态：${st}` : ''}${rel}`
}

/** 出场人物的人设（data）+ 现状（state）+ 关系 + 已知清单（人物「知道 / 不知道」的边界） */
function characterPersona(lineId: string, c: Character): string {
  const data = Object.entries(c.data)
    .filter(([, v]) => v !== null && v !== undefined && v !== '')
    .map(([k, v]) => `${k}：${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join('；')
  const known = knowledgeText(lineId, c.id, KNOWN_PER_CAST)
  return `${characterText(c)}${data ? `\n人设：${clip(data, PERSONA_DATA_MAX)}` : ''}${
    known ? `\n已知（系统自动整理，以正文为准；清单外的事他此刻还不知道）：${known}` : ''
  }`
}

/** 设定卡全文，带完整 data */
function cardFull(card: Card): string {
  const hasData = card.data && Object.keys(card.data).length > 0
  return `${cardText(card)}${hasData ? `\n数据：${clip(JSON.stringify(card.data), CARD_DATA_MAX)}` : ''}`
}

const EVENT_KIND_LABEL: Record<StoryEvent['kind'], string> = {
  event: '事件',
  relation: '关系变化',
  place: '地点转移',
  foreshadow: '伏笔'
}

/**
 * 相关前情渲染：事件（带本线章号与原句）+ 原文摘句（带章号）。整段卡在 BUDGET_RELATED 内，
 * 什么都没有就不出这一节。全是系统自动整理的参考材料，标题里就标明「以正文为准」。
 */
function renderRelated(related: RelatedMemory, byFocus: boolean): string[] {
  if (!related.events.length && !related.excerpts.length) return []
  const lines: string[] = []
  if (related.events.length) {
    lines.push(byFocus ? '相关事件：' : '最近事件：')
    for (const { pos, event: e } of related.events) {
      const meta = [
        e.characters.length ? `人物：${e.characters.join('、')}` : '',
        e.place ? `地点：${e.place}` : ''
      ].filter(Boolean)
      lines.push(
        `- 第${pos}章〔${EVENT_KIND_LABEL[e.kind]}〕${clip(e.description, 120)}${
          meta.length ? `（${meta.join('；')}）` : ''
        } 原句：「${clip(e.evidence, 100)}」`
      )
    }
  }
  if (related.excerpts.length) {
    lines.push('原文摘句：')
    for (const x of related.excerpts) lines.push(`- 第${x.pos}章《${x.title}》：${x.text}`)
  }
  return [
    `## ${byFocus ? '相关前情' : '最近事件'}（系统自动整理的参考，以正文为准；拿不准用 search_project / read_chapter 核对）\n${clip(lines.join('\n'), BUDGET_RELATED)}`
  ]
}

/**
 * 本章出场人物：按大纲/交代里点名的人物挑（本名、别称或定位被提到——简报里写「船娘」也算点到柳三娘），
 * 不足时补钉选人物；一个都没点名时至少带前两位（主角人设是人物不跑偏的地基）。
 */
function pickCharacters(lineId: string, text: string): Character[] {
  const all = listCharacters(lineId)
  const named = text
    ? all.filter((c) => mentionsCharacter(text, c) || (c.role && text.includes(c.role)))
    : []
  const fill = all.filter((c) => c.pinned && !named.includes(c))
  const picked = [...named, ...fill].slice(0, MAX_FOCUS_CHARACTERS)
  return picked.length ? picked : all.slice(0, 2)
}

/** 相关设定卡：非钉选卡里标题或标签在本章文本里被提到的，按命中多少排序 */
function pickCards(lineId: string, text: string): Card[] {
  if (!text) return []
  return listCards(lineId)
    .filter((c) => !c.pinned)
    .map((card) => {
      let score = card.title && text.includes(card.title) ? 3 : 0
      for (const tag of card.tags) if (tag && text.includes(tag)) score += 2
      return { card, score }
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_RELATED_CARDS)
    .map((x) => x.card)
}

/**
 * 写作简报：导演（get_write_context / 系统提示）与写手（正文、改稿、审读、诊断）共用。
 * 不带 focus = 通用简报；写手动笔前传本章大纲等文本，会多带出场人物人设与相关设定卡。
 */
export function buildStoryBrief(_book: Book, lineId: string, focus: BriefFocus = {}): string {
  const sections: string[] = []
  const text = focus.text ?? ''

  // 1. 钉选引用（B7：钉选必进上下文）
  const pinnedCards = listCards(lineId).filter((c) => c.pinned)
  const pinnedChars = listCharacters(lineId).filter((c) => c.pinned)
  const refParts: string[] = []
  for (const c of pinnedCards) refParts.push(cardText(c))
  for (const c of pinnedChars) refParts.push(characterText(c))
  if (refParts.length) {
    sections.push(`## 钉选设定（作者指定每次必带）\n${clip(refParts.join('\n\n'), BUDGET_REF)}`)
  }

  // 2. 前情梗概（合并式：每线一行，新章入书后更新，整段注入不截尾）；
  //    还没有时回退到旧的逐章压缩块（legacy，不再新增）
  const running = getRunningMemory(lineId)
  if (running) {
    sections.push(`## 前情梗概（第 1-${running.toOrder} 章）\n${clip(running.content, RECAP_MAX)}`)
  } else {
    const mems = listMemories(lineId, 'legacy')
    if (mems.length) {
      const lines = mems.map((m) => `第${m.fromOrder}-${m.toOrder}章：${clip(m.content, 800)}`)
      sections.push(`## 更早前情（压缩摘要）\n${clip(lines.join('\n'), BUDGET_HISTORY)}`)
    }
  }

  // 3. 人物现状 + 伏笔台账（检索层）。「第 N 章」= 本线有效章序列里的位置（分叉线的章序号会从 1 重排）
  const chapters = effectiveChapters(lineId)
  const orderOf = (id: string): number | null => {
    const at = chapters.findIndex((c) => c.id === id)
    return at >= 0 ? at + 1 : null
  }
  const nextOrder = chapters.length + 1
  const mainChars = listCharacters(lineId).slice(0, 8)
  if (mainChars.length) {
    sections.push(`## 人物现状\n${clip(mainChars.map(characterText).join('\n'), BUDGET_LOOKUP)}`)
  }
  const fs = listForeshadows(lineId).filter((f) => f.status !== 'resolved')
  if (fs.length) {
    const lines = fs.slice(0, 20).map((f) => {
      const planned = f.plannedChapterId ? orderOf(f.plannedChapterId) : null
      return `- ${f.title}：${clip(f.detail, 120)}${planned ? `（计划于第 ${planned} 章前后回收）` : ''}${
        nextOrder >= (planned ?? Number.POSITIVE_INFINITY) ? ' ←已到期，优先考虑回收' : ''
      }`
    })
    sections.push(`## 未闭合伏笔\n${clip(lines.join('\n'), BUDGET_LOOKUP)}`)
  }

  // 4. 本章出场人物的人设 + 相关设定卡（只有带 focus 时才有）
  if (text) {
    const cast = pickCharacters(lineId, text)
    if (cast.length) {
      sections.push(
        `## 本章出场人物（人设与现状，言行要对得上人设；只能知道「已知」清单里的事）\n${clip(
          cast.map((c) => characterPersona(lineId, c)).join('\n\n'),
          BUDGET_CAST
        )}`
      )
    }
    const related = pickCards(lineId, text)
    if (related.length) {
      sections.push(
        `## 本章相关设定卡（细节以此为准，不要另编）\n${clip(related.map(cardFull).join('\n\n'), BUDGET_CARDS)}`
      )
    }
  }

  // 5. 相关前情（长期记忆阶段二）：按任务简报里的人物与关键词，从事件时间线与全文索引里挑最相关的；
  //    没有简报时（导演的通用简报）只带最近几条事件。系统自动整理的参考材料，细节以正文为准
  sections.push(...renderRelated(pickRelated(lineId, text, chapters), Boolean(text)))

  // 6. 最近章细记
  const recent = chapters.slice(-RECENT_CHAPTERS)
  if (recent.length) {
    const lines = recent.map((c) => `第${orderOf(c.id)}章《${c.title}》：${clip(c.summary, 300)}`)
    sections.push(`## 最近章节\n${clip(lines.join('\n'), BUDGET_HISTORY)}`)
    const prev = chapters[chapters.length - 1]
    if (prev?.content) {
      sections.push(`## 上一章结尾（接缝参考，不得重复）\n${clip(prev.content.slice(-500), 600)}`)
    }
  }

  // 7. 计划模式下已批准的本章计划（最动态，放最后）
  if (focus.plan?.trim()) {
    sections.push(`## 本章计划（作者已批准，按它写）\n${clip(focus.plan.trim(), 2000)}`)
  }

  return sections.join('\n\n')
}

/**
 * 写作上下文（get_write_context 工具与各步骤 prompt 用）= 不带本章 focus 的通用简报
 * + 作者提前为下一章登记的要求（lines.next_guide，update_chapter_guide 不传 chapterId 登记的）：写新章前必看
 */
export function buildWriteContext(_book: Book, lineId: string): string {
  const brief = buildStoryBrief(_book, lineId)
  const nextGuide = getLine(lineId)?.nextGuide.trim() ?? ''
  return nextGuide
    ? `${brief}\n\n## 下一章已登记的要求（作者提前登记的，写下一章必须照办）\n${clip(nextGuide, GUIDE_CLIP)}`
    : brief
}

function plannedOrderText(
  chapterId: string,
  chapters: Array<{ id: string; orderNo: number }>
): number | null {
  const hit = chapters.find((c) => c.id === chapterId)
  return hit ? hit.orderNo : null
}

/** 现状卡（W1：纯数据组装，零模型成本） */
export function buildStatusCard(bookId: string): StatusCard | null {
  const book = getBook(bookId)
  if (!book) return null
  const line = activeLine(book)
  if (!line) return null
  const chapters = effectiveChapters(line.id)
  const last = chapters[chapters.length - 1] ?? null
  const fs = listForeshadows(line.id).filter((f) => f.status !== 'resolved')
  const chars = listCharacters(line.id)
    .sort((a, b) => Number(b.pinned) - Number(a.pinned))
    .slice(0, 6)
  const staleDays = last ? Math.floor((Date.now() - last.updatedAt) / 86400000) || null : null
  return {
    bookId,
    bookTitle: book.title,
    lineName: line.name,
    chapterCount: chapters.length,
    lastChapter: last
      ? {
          orderNo: last.orderNo,
          title: last.title,
          summary: last.summary,
          updatedAt: last.updatedAt
        }
      : null,
    openForeshadows: fs.slice(0, 12).map((f) => ({
      title: f.title,
      detail: f.detail,
      status: f.status,
      plannedOrder: plannedOrderText(f.plannedChapterId, chapters)
    })),
    characters: chars.map((c) => ({ name: c.name, role: c.role, state: c.state })),
    staleDays: staleDays !== null && staleDays > 7 ? staleDays : null
  }
}
