import type { Card, Chapter, Character, StoryEvent } from '../shared/types.js'
import {
  ensureIndex,
  excerpt,
  type MemDoc,
  matchPassages,
  type PassageHit,
  passages,
  rankInMemory,
  tokenize
} from './searchIndex.js'
import * as store from './store.js'

/**
 * 全书检索（search_project 的实现，长期记忆阶段二）：中文分词全文索引 + BM25，
 * 覆盖正文、章节纪要、章节标题、设定卡、人物、伏笔、事件；命中带本线「第 N 章」、出处类型与摘句。
 * - 「第 N 章」按请求的线用有效章序列现算（分叉线的章序号从 1 重排），只查这条线的故事范围内的内容。
 * - 任何查询都先做一遍原样子串命中（排在最前），再补分词命中：人名、器物名这类专有名词，原样命中才是准的。
 * - 短词（不足 3 字，或分词后为空）只走原样命中（LIKE 兜底）。
 * - 只在纪要或标题里命中的，写明「正文里没有，以正文为准」——纪要是事后概括，用词可能与正文不同；
 *   不点破的话，模型会带着关键词去 read_chapter，扑空后以为两个工具互相矛盾。
 */

export type SearchScope = 'chapters' | 'cards' | 'characters' | 'foreshadows' | 'events'

export interface SearchOptions {
  /** 限定板块；缺省全查 */
  scope?: SearchScope
  /** 强制不用 FTS5 索引（LIKE + 内存打分）：本机 SQLite 不带 FTS5 时自动走这条路，冒烟用它验证兜底 */
  scan?: boolean
}

const N = '\n'
/** 各板块最多列几条 */
const CAP = { content: 12, title: 6, summary: 6, card: 6, character: 5, foreshadow: 5, event: 8 }
/** 短于此长度的查询词不分词，直接按原样找 */
const SHORT_QUERY = 3
const EVENT_KIND_LABEL: Record<StoryEvent['kind'], string> = {
  event: '事件',
  relation: '关系变化',
  place: '地点转移',
  foreshadow: '伏笔'
}

/** 取对象里的字符串值（不含键名）：设定卡 data 的键是表头，搜「姓名」不该命中所有卡 */
function stringValues(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') {
    if (v.trim()) out.push(v)
  } else if (Array.isArray(v)) for (const x of v) stringValues(x, out)
  else if (v && typeof v === 'object') for (const x of Object.values(v)) stringValues(x, out)
  return out
}

function cardText(c: Card): string {
  return [
    c.title,
    c.tags.join('、'),
    `读者已知：${c.readerText}`,
    `作者真相：${c.authorText}`,
    stringValues(c.data).join('；')
  ]
    .filter((s) => s.trim())
    .join('｜')
}

function characterText(c: Character): string {
  const state = Object.entries(c.state)
    .filter(([, v]) => v !== null && v !== undefined && v !== '')
    .map(([k, v]) => `${k}：${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join('；')
  const rel = c.relations.map((r) => `${r.to}（${r.label}）`).join('、')
  return [
    `${c.name}${c.role ? `（${c.role}）` : ''}`,
    c.tags.join('、'),
    stringValues(c.data).join('；'),
    `状态：${state}`,
    `关系：${rel}`
  ]
    .filter((s) => s.trim() && !s.endsWith('：'))
    .join('｜')
}

function eventText(e: StoryEvent): string {
  return [
    e.description,
    e.characters.length ? `人物：${e.characters.join('、')}` : '',
    e.place ? `地点：${e.place}` : '',
    `原句：${e.evidence}`
  ]
    .filter(Boolean)
    .join('｜')
}

/** 短文本板块的命中：原样命中在前，分词命中在后 */
function hitDocs<T extends MemDoc>(
  docs: T[],
  query: string,
  tokens: string[]
): { exact: T[]; fuzzy: T[] } {
  const exact = docs.filter((d) => d.text.includes(query))
  if (!tokens.length) return { exact, fuzzy: [] }
  let fuzzy = rankInMemory(docs, tokens, true)
  if (!fuzzy.length && tokens.length > 1) fuzzy = rankInMemory(docs, tokens, false)
  const seen = new Set(exact.map((d) => d.ref))
  return { exact, fuzzy: fuzzy.filter((h) => !seen.has(h.doc.ref)).map((h) => h.doc) }
}

/** 正文命中：原样子串在前（按章序），分词命中在后（按相关度）；每章只留最相关的一段 */
function contentHits(
  query: string,
  tokens: string[],
  chapters: ChapterAt[],
  scan: boolean
): ContentHit[] {
  const exact: ContentHit[] = []
  for (const { c, pos } of chapters) {
    const at = c.content.indexOf(query)
    if (at < 0) continue
    const p = passages(c.content).find((x) => at >= x.start && at < x.start + x.text.length)
    exact.push({
      chapterId: c.id,
      pos,
      passage: p?.text ?? c.content.slice(at, at + 160),
      exact: true,
      score: 0
    })
  }
  if (!tokens.length) return exact

  const exactIds = new Set(exact.map((h) => h.chapterId))
  const posOf = new Map(chapters.map(({ c, pos }) => [c.id, pos]))
  const fuzzy: ContentHit[] = []
  if (!scan) {
    ensureIndex()
    let hits = matchPassages(tokens, true, 400)
    if (!hits.length && tokens.length > 1) hits = matchPassages(tokens, false, 400)
    const best = new Map<string, PassageHit>()
    for (const h of hits) {
      if (!posOf.has(h.ref) || exactIds.has(h.ref)) continue
      const cur = best.get(h.ref)
      if (!cur || h.score > cur.score) best.set(h.ref, h)
    }
    for (const [ref, h] of best)
      fuzzy.push({
        chapterId: ref,
        pos: posOf.get(ref) ?? 0,
        passage: h.text,
        exact: false,
        score: h.score
      })
  } else {
    // 没有 FTS5：先用词的原样子串筛出候选章（LIKE 兜底），再在内存里按段打分
    const docs: Array<MemDoc & { pos: number }> = []
    for (const { c, pos } of chapters) {
      if (exactIds.has(c.id) || !tokens.some((t) => c.content.includes(t))) continue
      for (const p of passages(c.content)) docs.push({ ref: c.id, text: p.text, pos })
    }
    let hits = rankInMemory(docs, tokens, true)
    if (!hits.length && tokens.length > 1) hits = rankInMemory(docs, tokens, false)
    const best = new Map<string, ContentHit>()
    for (const h of hits) {
      const cur = best.get(h.doc.ref)
      if (!cur || h.score > cur.score)
        best.set(h.doc.ref, {
          chapterId: h.doc.ref,
          pos: h.doc.pos,
          passage: h.doc.text,
          exact: false,
          score: h.score
        })
    }
    fuzzy.push(...best.values())
  }
  fuzzy.sort((a, b) => b.score - a.score)
  return [...exact, ...fuzzy]
}

interface ContentHit {
  chapterId: string
  pos: number
  passage: string
  exact: boolean
  score: number
}

/** pos = 在本线有效章序列里的序号（从 1 起） */
interface ChapterAt {
  c: Chapter
  pos: number
}

export interface SearchResult {
  /** 给模型看的结果 */
  data: string
  /** 列出的条数 */
  count: number
  /** 分词结果（给调用方判断走了哪条路） */
  tokens: string[]
}

function eventMeta(e: StoryEvent): string {
  const parts = [
    e.characters.length ? `人物：${e.characters.join('、')}` : '',
    e.place ? `地点：${e.place}` : ''
  ].filter(Boolean)
  return parts.length ? `（${parts.join('；')}）` : ''
}

export function searchProject(lineId: string, q: string, opts: SearchOptions = {}): SearchResult {
  const query = q.trim()
  if (!query) return { data: 'q 不能为空', count: 0, tokens: [] }
  const scope = opts.scope
  const want = (s: SearchScope): boolean => !scope || scope === s
  const tokens = [...new Set(tokenize(query))]
  // 短词（人名多是两个字）分不出有意义的词，原样子串反而最准
  const words = query.length < SHORT_QUERY || !tokens.length ? [] : tokens
  const chapters: ChapterAt[] = store.effectiveChapters(lineId).map((c, i) => ({ c, pos: i + 1 }))
  const posOf = new Map(chapters.map(({ c, pos }) => [c.id, pos]))
  const titleOf = new Map(chapters.map(({ c }) => [c.id, c.title]))
  const terms = [query, ...words]
  const rows: string[] = []
  const notes: string[] = []

  // 正文
  const hits = want('chapters') ? contentHits(query, words, chapters, opts.scan === true) : []
  const contentIds = new Set(hits.map((h) => h.chapterId))
  for (const h of hits.slice(0, CAP.content))
    rows.push(
      `[正文] 第${h.pos}章《${titleOf.get(h.chapterId) ?? ''}》(id=${h.chapterId})：${excerpt(h.passage, terms, 30, 90)}`
    )
  if (hits.length > CAP.content)
    notes.push(
      `（正文共 ${hits.length} 章命中，只列了最靠前 / 最相关的 ${CAP.content} 章；要看后面的请换更具体的词）`
    )

  // 标题 / 纪要：本章正文也命中的不再重复列；只在标题 / 纪要里的要点名「正文里没有」
  if (want('chapters')) {
    const title = hitDocs(
      chapters
        .filter(({ c }) => !contentIds.has(c.id))
        .map(({ c, pos }) => ({ ref: c.id, text: c.title, pos, title: c.title })),
      query,
      words
    )
    const summary = hitDocs(
      chapters
        .filter(({ c }) => !contentIds.has(c.id) && c.summary)
        .map(({ c, pos }) => ({
          ref: c.id,
          text: c.summary,
          pos,
          title: c.title,
          summary: c.summary
        })),
      query,
      words
    )
    const titleHits = [...title.exact, ...title.fuzzy]
    const summaryHits = [...summary.exact, ...summary.fuzzy]
    for (const d of titleHits.slice(0, CAP.title))
      rows.push(
        `[标题] 第${d.pos}章《${d.title}》(id=${d.ref})：只在标题里，本章正文里没有「${query}」，以正文为准`
      )
    for (const d of summaryHits.slice(0, CAP.summary))
      rows.push(
        `[纪要] 第${d.pos}章《${d.title}》(id=${d.ref})：${excerpt(d.summary, terms)}（只在纪要里，本章正文里没有「${query}」；纪要是事后概括，用词可能与正文不同，以正文为准）`
      )
    if (!hits.length && (titleHits.length || summaryHits.length))
      notes.push(
        `注意：「${query}」在全部章节的正文里都没有出现，上面只在标题或纪要里命中——纪要是事后概括，用词可能与正文不同，以正文为准。`
      )
  }

  // 设定卡 / 人物 / 伏笔（挂线，各线独立）
  if (want('cards')) {
    const { exact, fuzzy } = hitDocs(
      store.listCards(lineId).map((card) => ({ ref: card.id, text: cardText(card), card })),
      query,
      words
    )
    for (const d of [...exact, ...fuzzy].slice(0, CAP.card))
      rows.push(`[设定卡] ${d.card.title} (id=${d.card.id})：${excerpt(d.text, terms, 20, 80)}`)
  }
  if (want('characters')) {
    const { exact, fuzzy } = hitDocs(
      store
        .listCharacters(lineId)
        .map((character) => ({ ref: character.id, text: characterText(character), character })),
      query,
      words
    )
    for (const d of [...exact, ...fuzzy].slice(0, CAP.character))
      rows.push(
        `[人物] ${d.character.name} (id=${d.character.id})：${excerpt(d.text, terms, 20, 80)}`
      )
  }
  if (want('foreshadows')) {
    const { exact, fuzzy } = hitDocs(
      store.listForeshadows(lineId).map((foreshadow) => ({
        ref: foreshadow.id,
        text: `${foreshadow.title}｜${foreshadow.detail}`,
        foreshadow
      })),
      query,
      words
    )
    for (const d of [...exact, ...fuzzy].slice(0, CAP.foreshadow))
      rows.push(
        `[伏笔] ${d.foreshadow.title} (id=${d.foreshadow.id})：${excerpt(d.text, terms, 0, 80)}`
      )
  }

  // 事件时间线（挂章节，按本线章序）
  if (want('events')) {
    const { exact, fuzzy } = hitDocs(
      store.listEvents([...posOf.keys()]).map((event) => ({
        ref: event.id,
        text: eventText(event),
        event
      })),
      query,
      words
    )
    const byChapter = [...exact].sort(
      (a, b) => (posOf.get(a.event.chapterId) ?? 0) - (posOf.get(b.event.chapterId) ?? 0)
    )
    for (const d of [...byChapter, ...fuzzy].slice(0, CAP.event))
      rows.push(
        `[事件] 第${posOf.get(d.event.chapterId) ?? '?'}章〔${EVENT_KIND_LABEL[d.event.kind]}〕${
          d.event.description
        }${eventMeta(d.event)} 原句：「${excerpt(d.event.evidence, terms, 0, 120)}」`
      )
  }

  const head = `检索「${query}」${
    words.length ? `（分词：${words.join(' ')}）` : '（短词，按原样匹配）'
  }，共 ${rows.length} 条：`
  const data = rows.length
    ? [head, ...rows, ...notes].join(N)
    : `没有找到与「${query}」相关的内容。可以换个说法（人名、器物名用原样），或用 list_chapters 按纪要翻。`
  return { data, count: rows.length, tokens: words }
}
