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
 * - 按人名查时连同别称一起找（正文写「船娘」，按本名「柳三娘」也查得到那场戏，反过来一样）；
 *   靠别称 / 本名才命中的行标明「该段以『船娘』称呼」。别称是系统按正文自动整理的参考，仍以正文为准。
 */

export type SearchScope = 'chapters' | 'cards' | 'characters' | 'foreshadows' | 'events'

export interface SearchOptions {
  /** 限定板块；缺省全查 */
  scope?: SearchScope
  /** 强制不用 FTS5 索引（LIKE + 内存打分）：本机 SQLite 不带 FTS5 时自动走这条路，冒烟用它验证兜底 */
  scan?: boolean
}

/**
 * 称呼展开：查询里点名了某个人物（本名或别称），就把他在正文里的其余称呼一起按原样找。
 * name = 人物表里的本名；term = 拿去正文里找的字样；ownName = term 就是本名（查询里用的是别称）；
 * longer = 同一个人物更长的、包含 term 的称呼——term 嵌在它们里面的出现不算「用了 term 这个称呼」。
 */
interface NameExpansion {
  name: string
  term: string
  ownName: boolean
  longer: string[]
}

/** 占位符：与被替换的称呼等长，原文字符串里的位置才对得上 */
const MASK = '\u0000'

/**
 * 文本里第一次「用 term 这个称呼」提到人物的位置（没有 = -1）。
 * 嵌在他另一个更长称呼里的出现不算：正文写「柳三娘」时，不能说这一段以『三娘』称呼。
 */
function termAt(text: string, x: Pick<NameExpansion, 'term' | 'longer'>): number {
  if (!text.includes(x.term)) return -1
  let masked = text
  for (const longer of x.longer) masked = masked.replaceAll(longer, MASK.repeat(longer.length))
  return masked.indexOf(x.term)
}

/**
 * 一个别称被几个人物占用时各自都算（不强行判归属）；同一个字样只展开一次，归给先匹配到的人物。
 * 查询里已经用来点名这个人的称呼不再展开，其余称呼（包括本名）都拿去找。
 */
function aliasExpansion(characters: Character[], query: string): NameExpansion[] {
  const out: NameExpansion[] = []
  const seen = new Set<string>()
  for (const c of characters) {
    const names = store.callNamesOf(c)
    const entry = (term: string): NameExpansion => ({
      name: c.name,
      term,
      ownName: term === c.name,
      longer: names.filter((n) => n !== term && n.includes(term))
    })
    if (!names.some((n) => termAt(query, entry(n)) >= 0)) continue
    for (const term of names) {
      if (termAt(query, entry(term)) >= 0 || seen.has(term)) continue
      seen.add(term)
      out.push(entry(term))
    }
  }
  return out
}

/** 靠别称（或本名）才命中的行后面的标注 */
function calledNote(x: NameExpansion | undefined, unit: string): string {
  return x ? `（该${unit}以${x.ownName ? '本名' : ''}『${x.term}』称呼）` : ''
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

/** 带标签的字段：有内容才出现（没有就不留一个空标签） */
function field(label: string, value: string): string {
  const v = value.trim()
  return v ? `${label}：${v}` : ''
}

function cardText(c: Card): string {
  return [
    c.title,
    c.tags.join('、'),
    field('读者已知', c.readerText),
    field('作者真相', c.authorText),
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
  return [
    `${c.name}${c.role ? `（${c.role}）` : ''}${c.aliases.length ? `（又称：${c.aliases.join('、')}）` : ''}`,
    c.tags.join('、'),
    stringValues(c.data).join('；'),
    field('状态', state),
    field('关系', c.relations.map((r) => `${r.to}（${r.label}）`).join('、'))
  ]
    .filter((s) => s.trim())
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

/** 短文本板块的命中：原样命中在前（含靠称呼展开命中的，记下用的是哪个称呼），分词命中在后 */
function hitDocs<T extends MemDoc>(
  docs: T[],
  query: string,
  tokens: string[],
  expand: NameExpansion[] = []
): { exact: Array<{ doc: T; called?: NameExpansion }>; fuzzy: T[] } {
  const exact: Array<{ doc: T; called?: NameExpansion }> = []
  for (const doc of docs) {
    if (doc.text.includes(query)) {
      exact.push({ doc })
      continue
    }
    const called = expand.find((x) => termAt(doc.text, x) >= 0)
    if (called) exact.push({ doc, called })
  }
  if (!tokens.length) return { exact, fuzzy: [] }
  let fuzzy = rankInMemory(docs, tokens, true)
  if (!fuzzy.length && tokens.length > 1) fuzzy = rankInMemory(docs, tokens, false)
  const seen = new Set(exact.map((h) => h.doc.ref))
  return { exact, fuzzy: fuzzy.filter((h) => !seen.has(h.doc.ref)).map((h) => h.doc) }
}

/** 正文命中：原样子串在前（按章序），靠称呼展开的紧随其后（按章序），分词命中在后（按相关度）；每章只留最相关的一段 */
function contentHits(
  query: string,
  tokens: string[],
  chapters: ChapterAt[],
  scan: boolean,
  expand: NameExpansion[] = []
): ContentHit[] {
  const passageAt = (c: Chapter, at: number): string => {
    const p = passages(c.content).find((x) => at >= x.start && at < x.start + x.text.length)
    return p?.text ?? c.content.slice(at, at + 160)
  }
  const exact: ContentHit[] = []
  for (const { c, pos } of chapters) {
    const at = c.content.indexOf(query)
    if (at < 0) continue
    exact.push({ chapterId: c.id, pos, passage: passageAt(c, at), exact: true, score: 0 })
  }
  const aliased: ContentHit[] = []
  if (expand.length) {
    const taken = new Set(exact.map((h) => h.chapterId))
    for (const { c, pos } of chapters) {
      if (taken.has(c.id)) continue
      let called: NameExpansion | undefined
      for (const x of expand) {
        const at = termAt(c.content, x)
        if (at >= 0) {
          called = x
          aliased.push({
            chapterId: c.id,
            pos,
            passage: passageAt(c, at),
            exact: true,
            score: 0,
            called
          })
          break
        }
      }
    }
  }
  if (!tokens.length) return [...exact, ...aliased]

  const exactIds = new Set([...exact, ...aliased].map((h) => h.chapterId))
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
  return [...exact, ...aliased, ...fuzzy]
}

interface ContentHit {
  chapterId: string
  pos: number
  passage: string
  exact: boolean
  score: number
  /** 靠称呼展开（而不是查询本身）命中的：记下用的是哪个称呼 */
  called?: NameExpansion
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
  const characters = store.listCharacters(lineId)
  // 查询里点了名的人物：连同他在正文里的其他称呼一起按原样找
  const expand = aliasExpansion(characters, query)
  const chapters: ChapterAt[] = store.effectiveChapters(lineId).map((c, i) => ({ c, pos: i + 1 }))
  const posOf = new Map(chapters.map(({ c, pos }) => [c.id, pos]))
  const titleOf = new Map(chapters.map(({ c }) => [c.id, c.title]))
  const terms = [query, ...words, ...expand.map((x) => x.term)]
  const rows: string[] = []
  const notes: string[] = []

  // 正文
  const hits = want('chapters')
    ? contentHits(query, words, chapters, opts.scan === true, expand)
    : []
  const contentIds = new Set(hits.map((h) => h.chapterId))
  for (const h of hits.slice(0, CAP.content))
    rows.push(
      `[正文] 第${h.pos}章《${titleOf.get(h.chapterId) ?? ''}》(id=${h.chapterId})：${excerpt(h.passage, terms, 30, 90)}${calledNote(h.called, '段')}`
    )
  if (hits.length > CAP.content)
    notes.push(
      `（正文共 ${hits.length} 章命中，只列了最靠前 / 最相关的 ${CAP.content} 章；要看后面的请换更具体的词）`
    )
  if (hits.length && !hits.some((h) => !h.called && h.exact))
    notes.push(
      `注意：「${query}」在全部章节的正文里都没有原样出现；标了「该段以『…』称呼」的行，是按同一个人物的其他称呼找到的，以正文为准。`
    )

  // 标题 / 纪要：本章正文也命中的不再重复列；只在标题 / 纪要里的要点名「正文里没有」
  if (want('chapters')) {
    const title = hitDocs(
      chapters
        .filter(({ c }) => !contentIds.has(c.id))
        .map(({ c, pos }) => ({ ref: c.id, text: c.title, pos, title: c.title })),
      query,
      words,
      expand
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
      words,
      expand
    )
    const titleHits = [...title.exact, ...title.fuzzy.map((doc) => ({ doc, called: undefined }))]
    const summaryHits = [
      ...summary.exact,
      ...summary.fuzzy.map((doc) => ({ doc, called: undefined }))
    ]
    for (const { doc: d, called } of titleHits.slice(0, CAP.title))
      rows.push(
        `[标题] 第${d.pos}章《${d.title}》(id=${d.ref})：只在标题里，本章正文里没有「${query}」，以正文为准${calledNote(called, '标题')}`
      )
    for (const { doc: d, called } of summaryHits.slice(0, CAP.summary))
      rows.push(
        `[纪要] 第${d.pos}章《${d.title}》(id=${d.ref})：${excerpt(d.summary, terms)}（只在纪要里，本章正文里没有「${query}」；纪要是事后概括，用词可能与正文不同，以正文为准）${calledNote(called, '纪要')}`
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
      words,
      expand
    )
    const all = [...exact, ...fuzzy.map((doc) => ({ doc, called: undefined }))]
    for (const { doc: d, called } of all.slice(0, CAP.card))
      rows.push(
        `[设定卡] ${d.card.title} (id=${d.card.id})：${excerpt(d.text, terms, 20, 80)}${calledNote(called, '卡')}`
      )
  }
  if (want('characters')) {
    const { exact, fuzzy } = hitDocs(
      characters.map((character) => ({
        ref: character.id,
        text: characterText(character),
        character
      })),
      query,
      words,
      expand
    )
    const all = [...exact, ...fuzzy.map((doc) => ({ doc, called: undefined }))]
    for (const { doc: d } of all.slice(0, CAP.character))
      rows.push(
        `[人物] ${d.character.name}${d.character.aliases.length ? `（又称：${d.character.aliases.join('、')}）` : ''} (id=${d.character.id})：${excerpt(d.text, terms, 20, 80)}`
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
      words,
      expand
    )
    const all = [...exact, ...fuzzy.map((doc) => ({ doc, called: undefined }))]
    for (const { doc: d, called } of all.slice(0, CAP.foreshadow))
      rows.push(
        `[伏笔] ${d.foreshadow.title} (id=${d.foreshadow.id})：${excerpt(d.text, terms, 0, 80)}${calledNote(called, '条')}`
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
      words,
      expand
    )
    const byChapter = [...exact].sort(
      (a, b) => (posOf.get(a.doc.event.chapterId) ?? 0) - (posOf.get(b.doc.event.chapterId) ?? 0)
    )
    const all = [...byChapter, ...fuzzy.map((doc) => ({ doc, called: undefined }))]
    for (const { doc: d, called } of all.slice(0, CAP.event))
      rows.push(
        `[事件] 第${posOf.get(d.event.chapterId) ?? '?'}章〔${EVENT_KIND_LABEL[d.event.kind]}〕${
          d.event.description
        }${eventMeta(d.event)} 原句：「${excerpt(d.event.evidence, terms, 0, 120)}」${calledNote(called, '条')}`
      )
  }

  const expandNote = expand.length
    ? `；连同称呼一起找：${expand
        .map((x) => (x.ownName ? `本名${x.name}` : `${x.term}（=${x.name}）`))
        .join('、')}`
    : ''
  const head = `检索「${query}」${
    words.length ? `（分词：${words.join(' ')}${expandNote}）` : `（短词，按原样匹配${expandNote}）`
  }，共 ${rows.length} 条：`
  const data = rows.length
    ? [head, ...rows, ...notes].join(N)
    : `没有找到与「${query}」相关的内容。可以换个说法（人名、器物名用原样），或用 list_chapters 按纪要翻。`
  return { data, count: rows.length, tokens: words }
}

// ── 相关前情（写作简报自动注入） ─────────────────────────────────────────────

/** 任务简报里的写作指令用词（基调、节奏、伏笔……）：拿它们去查前情只会查出一堆无关的 */
const INSTRUCTION_WORDS = new Set(
  (
    '基调 节奏 短句 长句 情绪 动作 场景 氛围 对话 描写 心理 悬念 冲突 铺垫 交代 收尾 结尾 开头 中段 段落 ' +
    '字数 文风 范文 模仿 避免 直接 点破 含义 读者 角色 人物 情节 走向 主线 支线 故事 本章 一章 任务 简报 要求 ' +
    '目标 风格 语言 文字 笔法 叙事 视角 镜头 细节 设定 伏笔 线索 暗线 明线 高潮 转折 反派 主角 配角 前期 后期 ' +
    '之前 之后 后来 曾经 现在 未来 时间 事件 关系 状态 变化 发展 推进 展开 延续 承接 呼应 对照 衬托 渲染 强化 ' +
    '突出 强调 需要 应该 可以 必须 不要 注意 记得 一点 一些 这个 那个 时候 地方 东西 事情 问题 答案 真相 秘密'
  ).split(' ')
)
const MAX_KEYWORDS = 10
const MAX_CAST = 6
const RELATED_EVENTS = 6
const RELATED_EXCERPTS = 3
/** 不带简报时的「最近事件」条数 */
const RECENT_EVENTS = 5

export interface RelatedMemory {
  /** 最相关在前（同分取较新的章）；pos = 本线章号 */
  events: Array<{ pos: number; event: StoryEvent }>
  /** 原文摘句，每章至多一段 */
  excerpts: Array<{ pos: number; title: string; text: string }>
}

/**
 * 相关前情：从任务简报里认出人物（本名或别称）与关键词，查事件时间线，取最相关的事件与原文摘句。
 * 原文摘句只取人物 × 关键词同段共现的段落（没有人物时至少 2 个关键词），不够就少给甚至不给。
 * 没有简报文本（导演的通用简报）时只带最近几条事件。全是系统自动整理的参考材料，细节以正文为准。
 */
export function pickRelated(lineId: string, focus: string, chapters: Chapter[]): RelatedMemory {
  const posOf = new Map(chapters.map((c, i) => [c.id, i + 1]))
  const events = store.listEvents([...posOf.keys()])
  if (!focus.trim())
    return {
      events: events
        .slice(-RECENT_EVENTS)
        .map((event) => ({ pos: posOf.get(event.chapterId) ?? 0, event })),
      excerpts: []
    }

  // 出场人物按全部称呼认：简报里写「船娘」也算点名了柳三娘（别称由抽事件时按正文记下）
  const cast = store
    .listCharacters(lineId)
    .filter((c) => store.callNamesOf(c).some((n) => focus.includes(n)))
    .slice(0, MAX_CAST)
  // 每个出场人物在正文里的全部称呼（本名 + 别称）：事件与摘句按任一称呼认他
  const castNames = cast.map((c) => store.callNamesOf(c))
  const allNames = castNames.flat()
  // 关键词分两档：书里已有名目的（设定卡标题 / 标签、伏笔标题、事件地点）优先，其余的备选
  const named = new Set(
    [
      ...store.listCards(lineId).flatMap((c) => [c.title, ...c.tags]),
      ...store.listForeshadows(lineId).map((f) => f.title),
      ...events.map((e) => e.place)
    ]
      .filter(Boolean)
      .flatMap((s) => tokenize(s))
  )
  const seen = new Set<string>()
  const keywords: Array<{ word: string; weight: number }> = []
  // 两遍收词：书里已有名目的先占名额（它们最可能是真正的人、物、地），其余的补在后面
  const collect = (namedFirst: boolean): void => {
    for (const w of tokenize(focus)) {
      if (keywords.length >= MAX_KEYWORDS) break
      if (named.has(w) !== namedFirst || w.length < 2 || seen.has(w)) continue
      if (INSTRUCTION_WORDS.has(w)) continue
      if (allNames.some((n) => n.includes(w) || w.includes(n))) continue
      seen.add(w)
      keywords.push({ word: w, weight: named.has(w) ? 2 : 1 })
    }
  }
  collect(true)
  collect(false)
  const score = (text: string): number =>
    keywords.reduce((s, k) => s + (text.includes(k.word) ? k.weight : 0), 0) +
    castNames.reduce((s, names) => s + (names.some((n) => text.includes(n)) ? 3 : 0), 0)

  const picked = events
    .map((e) => ({ e, s: score(`${e.description} ${e.characters.join(' ')} ${e.place}`) }))
    .filter((x) => x.s >= 2)
    .sort((a, b) => b.s - a.s || (posOf.get(b.e.chapterId) ?? 0) - (posOf.get(a.e.chapterId) ?? 0))
    .slice(0, RELATED_EVENTS)
    .map((x) => ({ pos: posOf.get(x.e.chapterId) ?? 0, event: x.e }))

  // 原文摘句只取「简报里的人物（任一称呼）× 简报关键词」同一段里都出现的段落；没有人物时至少 2 个关键词同段。
  // 只按人物兜底的段落不要（真实模型抽查里出过「沈青梧没往码头去」这种只有人、没有事的段落）；
  // 一条都不够就少给甚至不给，不硬凑。逐段按字面核对，不走 FTS：有没有 FTS5 结果都一样，
  // 分词命中分不清「码头」是关键词还是别的词的一部分。
  const wanted = keywords.map((k) => k.word)
  const hasPerson = (text: string): boolean =>
    castNames.some((n) => n.some((x) => text.includes(x)))
  const keywordCount = (text: string): number =>
    keywords.filter((k) => text.includes(k.word)).length
  const qualifies = (text: string): boolean =>
    castNames.length ? hasPerson(text) && keywordCount(text) >= 1 : keywordCount(text) >= 2
  const candidates: Array<{ ref: string; text: string; s: number }> = []
  if (wanted.length && (castNames.length || wanted.length >= 2))
    for (const c of chapters) {
      // 先按整章粗筛，再逐段核对（千章的书每轮重建简报都要跑一遍，别白切段落）
      if (!qualifies(c.content)) continue
      for (const p of passages(c.content))
        if (qualifies(p.text)) candidates.push({ ref: c.id, text: p.text, s: score(p.text) })
    }
  const excerptHits = candidates.sort(
    (a, b) => b.s - a.s || (posOf.get(b.ref) ?? 0) - (posOf.get(a.ref) ?? 0)
  )
  const used = new Set<string>()
  const excerpts: RelatedMemory['excerpts'] = []
  for (const h of excerptHits) {
    if (excerpts.length >= RELATED_EXCERPTS) break
    if (used.has(h.ref)) continue
    used.add(h.ref)
    excerpts.push({
      pos: posOf.get(h.ref) ?? 0,
      title: chapters.find((c) => c.id === h.ref)?.title ?? '',
      text: excerpt(h.text, [...wanted, ...allNames], 40, 80)
    })
  }
  return { events: picked, excerpts }
}
