import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type {
  Book,
  Card,
  CardKind,
  Chapter,
  ChapterMeta,
  Character,
  CharacterState,
  ChatMessageRow,
  EventKind,
  Foreshadow,
  ForeshadowStatus,
  Job,
  JobKind,
  JobPayload,
  JobState,
  JobStep,
  KnowledgeItem,
  MemoryBlock,
  MemoryKind,
  SampleInfo,
  StoryEvent,
  StoryLine,
  StyleProfile
} from '../shared/types.js'
import { dbEpoch, getDb, snapshotDb } from './db.js'
import { parseSampleSections } from './sampleParse.js'
import { indexChapterContent, unindexChapter } from './searchIndex.js'

/** 行→对象映射（snake_case 列 ↔ camelCase 字段） */

function rowToBook(r: Record<string, unknown>): Book {
  return {
    id: r.id as string,
    title: r.title as string,
    intro: (r.intro as string) ?? '',
    genre: (r.genre as string) ?? '',
    styleName: (r.style_name as string) ?? '',
    styleSample: (r.style_sample as string) ?? '',
    styleNotes: (r.style_notes as string) ?? '',
    styleSampleSource: (r.style_sample_source as string) ?? '',
    sampleSources: JSON.parse((r.sample_sources as string) || '[]') as string[],
    targetWords: (r.target_words as number) ?? 2000,
    redlines: JSON.parse((r.redlines as string) || '[]') as string[],
    positiveWords: JSON.parse((r.positive_words as string) || '[]') as string[],
    negativeWords: JSON.parse((r.negative_words as string) || '[]') as string[],
    planMode: Boolean(r.plan_mode),
    draft: Boolean(r.draft),
    activeLineId: (r.active_line_id as string) ?? '',
    archived: Boolean(r.archived),
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number
  }
}

function rowToLine(r: Record<string, unknown>): StoryLine {
  return {
    id: r.id as string,
    bookId: r.book_id as string,
    parentLineId: (r.parent_line_id as string) ?? '',
    forkChapterId: (r.fork_chapter_id as string) ?? '',
    forkOrder: Number(r.fork_order ?? -1),
    name: r.name as string,
    note: (r.note as string) ?? '',
    nextGuide: (r.next_guide as string) ?? '',
    createdAt: r.created_at as number
  }
}

function rowToChapter(r: Record<string, unknown>): Chapter {
  return {
    id: r.id as string,
    lineId: r.line_id as string,
    parentChapterId: (r.parent_chapter_id as string) ?? '',
    orderNo: r.order_no as number,
    title: (r.title as string) ?? '',
    content: (r.content as string) ?? '',
    wordCount: (r.word_count as number) ?? 0,
    summary: (r.summary as string) ?? '',
    guide: (r.guide as string) ?? '',
    meta: JSON.parse((r.meta as string) || '{}') as ChapterMeta,
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number
  }
}

function rowToCard(r: Record<string, unknown>): Card {
  return {
    id: r.id as string,
    bookId: r.book_id as string,
    lineId: r.line_id as string,
    kind: (r.kind as CardKind) ?? 'custom',
    title: r.title as string,
    readerText: (r.reader_text as string) ?? '',
    authorText: (r.author_text as string) ?? '',
    revealPlan: (r.reveal_plan as string) ?? '',
    data: JSON.parse((r.data as string) || '{}') as Record<string, unknown>,
    pinned: Boolean(r.pinned),
    tags: JSON.parse((r.tags as string) || '[]') as string[],
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number
  }
}

/** 人物别称列的容错读取：脏数据（不是 JSON 数组）当作没有别称，别让一个人物读不出来 */
function parseAliases(raw: unknown): string[] {
  try {
    const v = JSON.parse((raw as string) || '[]') as unknown
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x) : []
  } catch {
    return []
  }
}

function rowToCharacter(r: Record<string, unknown>): Character {
  return {
    id: r.id as string,
    bookId: r.book_id as string,
    lineId: r.line_id as string,
    name: r.name as string,
    role: (r.role as string) ?? '',
    data: JSON.parse((r.data as string) || '{}') as Record<string, unknown>,
    state: JSON.parse((r.state as string) || '{}') as CharacterState,
    relations: JSON.parse((r.relations as string) || '[]') as Character['relations'],
    pinned: Boolean(r.pinned),
    tags: JSON.parse((r.tags as string) || '[]') as string[],
    aliases: parseAliases(r.aliases),
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number
  }
}

function rowToForeshadow(r: Record<string, unknown>): Foreshadow {
  return {
    id: r.id as string,
    bookId: r.book_id as string,
    lineId: r.line_id as string,
    title: r.title as string,
    detail: (r.detail as string) ?? '',
    plantedChapterId: (r.planted_chapter_id as string) ?? '',
    plannedChapterId: (r.planned_chapter_id as string) ?? '',
    resolvedChapterId: (r.resolved_chapter_id as string) ?? '',
    status: (r.status as ForeshadowStatus) ?? 'open',
    priority: (r.priority as number) ?? 1,
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number
  }
}

function rowToMemory(r: Record<string, unknown>): MemoryBlock {
  return {
    id: r.id as string,
    lineId: r.line_id as string,
    fromOrder: r.from_order as number,
    toOrder: r.to_order as number,
    content: r.content as string,
    kind: r.kind === 'running' ? 'running' : 'legacy',
    lastChapterId: (r.last_chapter_id as string) ?? '',
    createdAt: r.created_at as number
  }
}

function rowToEvent(r: Record<string, unknown>): StoryEvent {
  const kind = r.kind as EventKind
  return {
    id: r.id as string,
    chapterId: r.chapter_id as string,
    seq: r.seq as number,
    kind: kind === 'relation' || kind === 'place' || kind === 'foreshadow' ? kind : 'event',
    characters: JSON.parse((r.characters as string) || '[]') as string[],
    place: (r.place as string) ?? '',
    description: r.description as string,
    evidence: r.evidence as string,
    createdAt: r.created_at as number
  }
}

function rowToKnowledge(r: Record<string, unknown>): KnowledgeItem {
  return {
    id: r.id as string,
    characterId: r.character_id as string,
    chapterId: r.chapter_id as string,
    eventId: r.event_id as string,
    fact: r.fact as string,
    createdAt: r.created_at as number
  }
}

function rowToMessage(r: Record<string, unknown>): ChatMessageRow {
  return {
    id: r.id as string,
    bookId: r.book_id as string,
    chapterId: (r.chapter_id as string) ?? '',
    role: r.role as 'user' | 'assistant',
    content: (r.content as string) ?? '',
    meta: JSON.parse((r.meta as string) || '{}') as Record<string, unknown>,
    createdAt: r.created_at as number
  }
}

function rowToJob(r: Record<string, unknown>): Job {
  return {
    id: r.id as string,
    bookId: r.book_id as string,
    lineId: r.line_id as string,
    kind: r.kind as JobKind,
    state: r.state as JobState,
    step: (r.step as JobStep) ?? '',
    payload: JSON.parse((r.payload as string) || '{}') as JobPayload,
    error: (r.error as string) ?? '',
    chapterId: (r.chapter_id as string) ?? '',
    watchdogAt: (r.watchdog_at as number) ?? 0,
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number
  }
}

export function countWords(text: string): number {
  return text.replace(/\s/g, '').length
}

// ── books ────────────────────────────────────────────────────────────────────

export function createBook(input: { title: string; genre?: string; targetWords?: number }): Book {
  const db = getDb()
  const now = Date.now()
  const bookId = randomUUID()
  const lineId = randomUUID()
  // 顺带清掉历史误触留下的草稿书（无用户发言的 draft 书）
  purgeDraftBooks()
  db.prepare(
    `INSERT INTO books (id, title, genre, target_words, redlines, active_line_id, draft, created_at, updated_at)
     VALUES (?, ?, ?, ?, '[]', ?, 1, ?, ?)`
  ).run(bookId, input.title, input.genre ?? '', input.targetWords ?? 2000, lineId, now, now)
  db.prepare(`INSERT INTO lines (id, book_id, name, created_at) VALUES (?, ?, '主线', ?)`).run(
    lineId,
    bookId,
    now
  )
  return getBook(bookId) as Book
}

/** 清掉从未有过用户发言的草稿书（级联删空设定；误触「开新书」不留痕） */
export function purgeDraftBooks(): number {
  const db = getDb()
  return Number(
    db
      .prepare(
        `DELETE FROM books WHERE draft = 1 AND id NOT IN
         (SELECT DISTINCT book_id FROM messages WHERE role = 'user')`
      )
      .run().changes
  )
}

export function getBook(id: string): Book | null {
  const r = getDb().prepare('SELECT * FROM books WHERE id = ?').get(id)
  return r ? rowToBook(r) : null
}

export function listBooks(): Book[] {
  return (
    getDb().prepare('SELECT * FROM books ORDER BY updated_at DESC').all() as Record<
      string,
      unknown
    >[]
  ).map(rowToBook)
}

export interface BookPatch {
  title?: string
  intro?: string
  genre?: string
  styleName?: string
  styleSample?: string
  styleNotes?: string
  styleSampleSource?: string
  sampleSources?: string[]
  targetWords?: number
  redlines?: string[]
  positiveWords?: string[]
  negativeWords?: string[]
  planMode?: boolean
  archived?: boolean
}

export function updateBook(id: string, patch: BookPatch): Book | null {
  const set: string[] = []
  const vals: SQLInputValue[] = []
  const push = (col: string, v: SQLInputValue): void => {
    set.push(`${col} = ?`)
    vals.push(v)
  }
  if (patch.title !== undefined) push('title', patch.title)
  if (patch.intro !== undefined) push('intro', patch.intro)
  if (patch.genre !== undefined) push('genre', patch.genre)
  if (patch.styleName !== undefined) push('style_name', patch.styleName)
  if (patch.styleSample !== undefined) push('style_sample', patch.styleSample)
  if (patch.styleNotes !== undefined) push('style_notes', patch.styleNotes)
  if (patch.styleSampleSource !== undefined) push('style_sample_source', patch.styleSampleSource)
  if (patch.sampleSources !== undefined) push('sample_sources', JSON.stringify(patch.sampleSources))
  if (patch.targetWords !== undefined) push('target_words', patch.targetWords)
  if (patch.redlines !== undefined) push('redlines', JSON.stringify(patch.redlines))
  if (patch.positiveWords !== undefined) push('positive_words', JSON.stringify(patch.positiveWords))
  if (patch.negativeWords !== undefined) push('negative_words', JSON.stringify(patch.negativeWords))
  if (patch.planMode !== undefined) push('plan_mode', patch.planMode ? 1 : 0)
  if (patch.archived !== undefined) push('archived', patch.archived ? 1 : 0)
  if (!set.length) return getBook(id)
  push('updated_at', Date.now())
  vals.push(id)
  getDb()
    .prepare(`UPDATE books SET ${set.join(', ')} WHERE id = ?`)
    .run(...vals)
  return getBook(id)
}

/** 本书的文风画像（阶段三）；没有（还没正文 / 还没巩固过）或存坏了返回 null */
export function getStyleProfile(bookId: string): StyleProfile | null {
  const r = getDb().prepare('SELECT style_profile FROM books WHERE id = ?').get(bookId) as
    | { style_profile?: string }
    | undefined
  if (!r?.style_profile) return null
  try {
    const p = JSON.parse(r.style_profile) as StyleProfile
    return p && p.version === 1 && p.stats ? p : null
  } catch {
    console.warn(`[store] 书 ${bookId.slice(0, 8)} 的文风画像存坏了，当作没有`)
    return null
  }
}

export function saveStyleProfile(bookId: string, profile: StyleProfile): void {
  getDb()
    .prepare('UPDATE books SET style_profile = ? WHERE id = ?')
    .run(JSON.stringify(profile), bookId)
}

/** 删书（D4：真删除仅此与删线；删除前自动快照当日库） */
export function deleteBook(id: string): boolean {
  const book = getBook(id)
  if (!book) return false
  snapshotDb(`book-${id.slice(0, 8)}`)
  getDb().prepare('DELETE FROM books WHERE id = ?').run(id)
  return true
}

// ── lines（分叉树核心） ──────────────────────────────────────────────────────

export function listLines(bookId: string): StoryLine[] {
  return (
    getDb()
      .prepare('SELECT * FROM lines WHERE book_id = ? ORDER BY created_at')
      .all(bookId) as Record<string, unknown>[]
  ).map(rowToLine)
}

export function getLine(id: string): StoryLine | null {
  const r = getDb().prepare('SELECT * FROM lines WHERE id = ?').get(id)
  return r ? rowToLine(r) : null
}

export function activeLine(book: Book): StoryLine | null {
  return book.activeLineId ? getLine(book.activeLineId) : null
}

export function getLineThrow(lineId: string): StoryLine {
  const line = getLine(lineId)
  if (!line) throw new Error(`line ${lineId} 不存在`)
  return line
}

/**
 * 开新线（D1）：从 forkChapterId 之后分叉。
 * 深拷贝 cards/characters/foreshadows/memories 到新线——此后各线独立演化（真平行宇宙）。
 */
export function forkLine(
  bookId: string,
  forkChapterId: string,
  name: string,
  note = ''
): StoryLine | null {
  const db = getDb()
  const book = getBook(bookId)
  if (!book) return null
  const forkChapter = getChapter(forkChapterId)
  if (!forkChapter) return null
  const parentLine = getLineThrow(forkChapter.lineId)
  if (parentLine.bookId !== bookId) return null
  const now = Date.now()
  const lineId = randomUUID()

  // 深拷贝列白名单（与 db.ts 建表列对齐；列名来自本常量，无注入面）
  const COPY_COLUMNS = {
    cards: ['kind', 'title', 'reader_text', 'author_text', 'reveal_plan', 'data', 'pinned', 'tags'],
    characters: ['name', 'role', 'data', 'state', 'relations', 'pinned', 'tags', 'aliases'],
    foreshadows: [
      'title',
      'detail',
      'planted_chapter_id',
      'planned_chapter_id',
      'resolved_chapter_id',
      'status',
      'priority'
    ]
  } as const

  db.exec('BEGIN')
  try {
    db.prepare(
      `INSERT INTO lines (id, book_id, parent_line_id, fork_chapter_id, fork_order, name, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(lineId, bookId, parentLine.id, forkChapterId, forkChapter.orderNo, name, note, now)

    // 设定深拷贝（新 id，挂新线；created_at 保留原值）
    const charIdMap = new Map<string, string>()
    for (const t of ['cards', 'characters', 'foreshadows'] as const) {
      const rows = db.prepare(`SELECT * FROM ${t} WHERE line_id = ?`).all(parentLine.id) as Record<
        string,
        SQLInputValue | undefined
      >[]
      const cols = COPY_COLUMNS[t]
      const ins = db.prepare(
        `INSERT INTO ${t} (id, book_id, line_id, ${cols.join(', ')}, created_at, updated_at)
         VALUES (${['id', 'book_id', 'line_id', ...cols].map(() => '?').join(', ')}, ?, ?)`
      )
      for (const r of rows) {
        const copyId = randomUUID()
        if (t === 'characters') charIdMap.set(String(r.id), copyId)
        ins.run(copyId, bookId, lineId, ...cols.map((c) => r[c] ?? ''), r.created_at ?? now, now)
      }
    }

    // 事件时间线挂章节（祖先章的事件各线共享），不拷贝；人物的已知清单跟着人物副本走——
    // 只带新线有效章里的章带来的所知：父线在分叉点之后才写出的情节，新线的人物不该「未卜先知」。
    // 别称不是人物的所知、只是「正文怎么叫他」的检索线索，随 COPY_COLUMNS 整份带过去，不按分叉点截断
    const inherited = effectiveChapters(lineId)
    copyKnowledgeForFork(
      db,
      charIdMap,
      inherited.map((c) => c.id)
    )

    // 旧的逐章压缩块：只带 fork 点之前的块（部分覆盖的块整块带过——压缩摘要多带无害）
    const memRows = db
      .prepare("SELECT * FROM memories WHERE line_id = ? AND kind = 'legacy' AND to_order <= ?")
      .all(parentLine.id, forkChapter.orderNo) as Record<string, SQLInputValue | undefined>[]
    const memIns = db.prepare(
      `INSERT INTO memories (id, line_id, from_order, to_order, content, created_at, kind, last_chapter_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    for (const r of memRows) {
      memIns.run(
        randomUUID(),
        lineId,
        r.from_order ?? 0,
        r.to_order ?? 0,
        r.content ?? '',
        r.created_at ?? now,
        'legacy',
        ''
      )
    }

    // 前情梗概：覆盖范围没越过分叉点的整行带过去，此后各线独立演化；
    // 越过了（含分叉点之后的剧情）不带，留给后台按本线的有效章重建。位置按新线的有效章序列算
    const running = getRunningMemory(parentLine.id)
    if (running) {
      const anchorAt = inherited.findIndex((c) => c.id === running.lastChapterId)
      const forkAt = inherited.findIndex((c) => c.id === forkChapterId)
      if (anchorAt >= 0 && anchorAt <= forkAt) {
        memIns.run(
          randomUUID(),
          lineId,
          1,
          anchorAt + 1,
          running.content,
          running.createdAt,
          'running',
          running.lastChapterId
        )
      }
    }

    db.prepare('UPDATE books SET active_line_id = ?, updated_at = ? WHERE id = ?').run(
      lineId,
      now,
      bookId
    )
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
  return getLine(lineId)
}

/** 切换激活线（写作永远在激活线尾） */
export function activateLine(bookId: string, lineId: string): boolean {
  const db = getDb()
  const line = getLine(lineId)
  if (!line || line.bookId !== bookId) return false
  db.prepare('UPDATE books SET active_line_id = ?, updated_at = ? WHERE id = ?').run(
    lineId,
    Date.now(),
    bookId
  )
  return true
}

/** 删线（D4）：级联删子树（所有 fork 自它的线），主线不可删；删前快照 */
export function deleteLine(lineId: string): boolean {
  const db = getDb()
  const line = getLine(lineId)
  if (!line) return false
  if (!line.parentLineId) throw new Error('主线不可删除')
  snapshotDb(`line-${lineId.slice(0, 8)}`)
  const collect = (id: string, acc: string[] = []): string[] => {
    acc.push(id)
    const children = (
      db.prepare('SELECT id FROM lines WHERE parent_line_id = ?').all(id) as Record<
        string,
        unknown
      >[]
    ).map((r) => r.id as string)
    for (const c of children) collect(c, acc)
    return acc
  }
  const all = collect(lineId)
  const _tx = db
  db.exec('BEGIN')
  try {
    for (const id of all) db.prepare('DELETE FROM lines WHERE id = ?').run(id)
    // 激活线被删则回退主线
    const book = getBook(line.bookId)
    if (book && all.includes(book.activeLineId)) {
      const main = db
        .prepare(`SELECT id FROM lines WHERE book_id = ? AND parent_line_id = ''`)
        .get(line.bookId) as { id: string } | undefined
      if (main)
        db.prepare('UPDATE books SET active_line_id = ? WHERE id = ?').run(main.id, line.bookId)
    }
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
  return true
}

// ── chapters ─────────────────────────────────────────────────────────────────

export function listChapters(lineId: string): Chapter[] {
  return (
    getDb()
      .prepare('SELECT * FROM chapters WHERE line_id = ? ORDER BY order_no')
      .all(lineId) as Record<string, unknown>[]
  ).map(rowToChapter)
}

export function getChapter(id: string): Chapter | null {
  const r = getDb().prepare('SELECT * FROM chapters WHERE id = ?').get(id)
  return r ? rowToChapter(r) : null
}

/**
 * 线的有效章列表（分叉树核心读操作）：
 * 祖先线中 fork 点之前（含）的章 + 本线全部章，按序拼接。
 * 目录/阅读/写作上下文/记忆组装都以此为准。
 */
export function effectiveChapters(lineId: string): Chapter[] {
  const line = getLineThrow(lineId)
  const own = listChapters(lineId)
  if (!line.parentLineId) return own
  // 分叉点章还在：按位置截——取它所在线的有效章里到它为止（含）的前缀。分叉点可以是直接父线的章，
  // 也可以是更早祖先线继承下来的章；各线的章序号从 1 重排、跨线不可比，不能拿序号去过滤
  const fork = getChapter(line.forkChapterId)
  if (fork) {
    const inherited = effectiveChapters(fork.lineId)
    const at = inherited.findIndex((c) => c.id === fork.id)
    if (at >= 0) return [...inherited.slice(0, at + 1), ...own]
  }
  // 分叉点章已被删（历史遗留）：按建线时记下的序号切，且只拿它比较直接父线自己的章——
  // 更早祖先线继承下来的章全部保留（它们总排在父线自己的章之前），不把整条祖先线丢掉
  const cut = line.forkOrder
  if (cut < 0) return own
  const parentPart = effectiveChapters(line.parentLineId).filter(
    (c) => c.lineId !== line.parentLineId || c.orderNo <= cut
  )
  return [...parentPart, ...own]
}

/** 上一章（写作接缝用）：有效章列表尾章 */
export function previousChapter(lineId: string): Chapter | null {
  const list = effectiveChapters(lineId)
  return list.length ? (list[list.length - 1] as Chapter) : null
}

/** 入书（W4）：finalize 步落库。guide = 这一章的章节指引（入书时由 commit_chapter 拼好的种子）；入书后清空本线的下一章要求槽 */
export function insertChapter(input: {
  lineId: string
  parentChapterId: string
  title: string
  content: string
  summary: string
  guide?: string
  meta: ChapterMeta
}): Chapter {
  const db = getDb()
  const now = Date.now()
  const id = randomUUID()
  const max = db
    .prepare('SELECT MAX(order_no) AS m FROM chapters WHERE line_id = ?')
    .get(input.lineId) as { m: number | null }
  const orderNo = (max.m ?? 0) + 1
  db.prepare(
    `INSERT INTO chapters (id, line_id, parent_chapter_id, order_no, title, content, word_count, summary, guide, meta, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    input.lineId,
    input.parentChapterId,
    orderNo,
    input.title,
    input.content,
    countWords(input.content),
    input.summary,
    input.guide ?? '',
    JSON.stringify(input.meta),
    now,
    now
  )
  indexChapterContent(id, input.content)
  // 槽里的要求已经种进这一章的指引：槽留给再下一章
  db.prepare('UPDATE lines SET next_guide = ? WHERE id = ?').run('', input.lineId)
  return getChapter(id) as Chapter
}

/** 改一章的章节指引（update_chapter_guide 工具）：正文 / 纪要 / 字数不动 */
export function setChapterGuide(chapterId: string, text: string): Chapter | null {
  getDb()
    .prepare('UPDATE chapters SET guide = ?, updated_at = ? WHERE id = ?')
    .run(text, Date.now(), chapterId)
  return getChapter(chapterId)
}

/** 改一条线的下一章要求槽（update_chapter_guide 不传 chapterId）：各线各自一个槽 */
export function setNextGuide(lineId: string, text: string): StoryLine | null {
  getDb().prepare('UPDATE lines SET next_guide = ? WHERE id = ?').run(text, lineId)
  return getLine(lineId)
}

/**
 * 改章：替换正文（不改章题 / 纪要），全文索引同步。
 * 2026-12-02 起不再留底——用户决定去掉整套改稿留底（chapter_versions 从此是死表，表与旧数据保留）。
 */
export function replaceChapterContent(chapterId: string, content: string): Chapter | null {
  const db = getDb()
  const ch = getChapter(chapterId)
  if (!ch) return null
  db.prepare('UPDATE chapters SET content = ?, word_count = ?, updated_at = ? WHERE id = ?').run(
    content,
    countWords(content),
    Date.now(),
    chapterId
  )
  indexChapterContent(chapterId, content)
  return getChapter(chapterId)
}

/** 只改章题：正文 / 纪要 / 字数不动，不触发索引或任何后台链。 */
export function renameChapterTitle(chapterId: string, title: string): Chapter | null {
  const db = getDb()
  const ch = getChapter(chapterId)
  if (!ch) return null
  db.prepare('UPDATE chapters SET title = ?, updated_at = ? WHERE id = ?').run(
    title,
    Date.now(),
    chapterId
  )
  return getChapter(chapterId)
}

/** 纪要摘要写回（入书时由 commit_chapter 写入；改稿后后台按新正文重写） */
export function updateChapterSummary(chapterId: string, summary: string): void {
  getDb()
    .prepare('UPDATE chapters SET summary = ?, updated_at = ? WHERE id = ?')
    .run(summary, Date.now(), chapterId)
}

/** 以该章为起点、仍然存在的分叉线（删章前的保护检查） */
export function forkPointOf(chapterId: string): { id: string; name: string } | null {
  const r = getDb()
    .prepare('SELECT id, name FROM lines WHERE fork_chapter_id = ?')
    .get(chapterId) as { id: string; name: string } | undefined
  return r ? { id: r.id, name: r.name || '未命名线' } : null
}

/**
 * 删章（agent 写作回退用）：只允许删本线最后一章，保持 order_no 稠密。
 */
export function deleteLastChapter(lineId: string): Chapter | null {
  const db = getDb()
  const chapters = listChapters(lineId)
  const last = chapters[chapters.length - 1]
  if (!last) return null
  const fork = forkPointOf(last.id)
  if (fork) {
    throw new Error(`《${last.title}》是分叉线「${fork.name}」的起点，不能删；要删请先删那条分叉线`)
  }
  db.prepare('DELETE FROM chapter_versions WHERE chapter_id = ?').run(last.id)
  db.prepare('DELETE FROM chapters WHERE id = ?').run(last.id)
  unindexChapter(last.id)
  // 前情梗概盖到了被删的章：不做「反合并」，直接删掉，之后由后台按现有章节重建
  const running = getRunningMemory(lineId)
  if (running && !effectiveChapters(lineId).some((c) => c.id === running.lastChapterId))
    deleteRunningMemory(lineId)
  return last
}

// ── cards / characters / foreshadows（挂 line，各线独立） ─────────────────────

export function listCards(lineId: string, opts?: { kind?: string; q?: string }): Card[] {
  const db = getDb()
  let sql = 'SELECT * FROM cards WHERE line_id = ?'
  const vals: SQLInputValue[] = [lineId]
  if (opts?.kind) {
    sql += ' AND kind = ?'
    vals.push(opts.kind)
  }
  if (opts?.q) {
    sql += ' AND (title LIKE ? OR reader_text LIKE ? OR author_text LIKE ?)'
    const like = `%${opts.q}%`
    vals.push(like, like, like)
  }
  sql += ' ORDER BY pinned DESC, updated_at DESC'
  return (db.prepare(sql).all(...vals) as Record<string, unknown>[]).map(rowToCard)
}

export function getCard(id: string): Card | null {
  const r = getDb().prepare('SELECT * FROM cards WHERE id = ?').get(id)
  return r ? rowToCard(r) : null
}

/** 类别清单（含各类卡数）——类别由卡派生，无卡的类别不出现 */
export function listCardKinds(lineId: string): Array<{ kind: string; count: number }> {
  const rows = getDb()
    .prepare(
      'SELECT kind, COUNT(*) AS n FROM cards WHERE line_id = ? GROUP BY kind ORDER BY n DESC'
    )
    .all(lineId) as Array<Record<string, unknown>>
  return rows.map((r) => ({ kind: (r.kind as string) ?? 'custom', count: Number(r.n) }))
}

/** 整类重命名：该类别全部卡迁移到新类别（不动内容不刷 updated_at），返回迁移卡数 */
export function renameCardKind(lineId: string, oldKind: string, newKind: string): number {
  const r = getDb()
    .prepare('UPDATE cards SET kind = ? WHERE line_id = ? AND kind = ?')
    .run(newKind, lineId, oldKind)
  return Number(r.changes)
}

export interface CardInput {
  lineId: string
  kind?: string
  /** 改卡可不传（保留原名）；新建缺省「未命名」 */
  title?: string
  readerText?: string
  authorText?: string
  revealPlan?: string
  /** 结构化数据：对象数组渲染成表格（AI 表格化 CRUD） */
  data?: Record<string, unknown>
  pinned?: boolean
  tags?: string[]
}

export function saveCard(input: CardInput & { id?: string }): Card | null {
  const db = getDb()
  const now = Date.now()
  const line = getLineThrow(input.lineId)
  if (input.id) {
    const old = getCard(input.id)
    if (!old) return null
    db.prepare(
      `UPDATE cards SET kind = ?, title = ?, reader_text = ?, author_text = ?, reveal_plan = ?, data = ?, pinned = ?, tags = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      input.kind ?? old.kind,
      input.title ?? old.title,
      input.readerText ?? old.readerText,
      input.authorText ?? old.authorText,
      input.revealPlan ?? old.revealPlan,
      JSON.stringify(input.data ?? old.data),
      (input.pinned ?? old.pinned) ? 1 : 0,
      JSON.stringify(input.tags ?? old.tags),
      now,
      input.id
    )
    return getCard(input.id)
  }
  const id = randomUUID()
  db.prepare(
    `INSERT INTO cards (id, book_id, line_id, kind, title, reader_text, author_text, reveal_plan, data, pinned, tags, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    line.bookId,
    input.lineId,
    input.kind ?? 'custom',
    input.title ?? '未命名',
    input.readerText ?? '',
    input.authorText ?? '',
    input.revealPlan ?? '',
    JSON.stringify(input.data ?? {}),
    input.pinned ? 1 : 0,
    JSON.stringify(input.tags ?? []),
    now,
    now
  )
  return getCard(id)
}

export function deleteCard(id: string): boolean {
  const r = getDb().prepare('DELETE FROM cards WHERE id = ?').run(id)
  return Number(r.changes) > 0
}

export function listCharacters(lineId: string, opts?: { q?: string }): Character[] {
  const db = getDb()
  let sql = 'SELECT * FROM characters WHERE line_id = ?'
  const vals: SQLInputValue[] = [lineId]
  if (opts?.q) {
    // 别称也能搜到人：正文里叫「船娘」，作者按这个叫法查人物表
    sql += ' AND (name LIKE ? OR role LIKE ? OR data LIKE ? OR aliases LIKE ?)'
    const like = `%${opts.q}%`
    vals.push(like, like, like, like)
  }
  sql += ' ORDER BY pinned DESC, updated_at DESC'
  return (db.prepare(sql).all(...vals) as Record<string, unknown>[]).map(rowToCharacter)
}

export function getCharacter(id: string): Character | null {
  const r = getDb().prepare('SELECT * FROM characters WHERE id = ?').get(id)
  return r ? rowToCharacter(r) : null
}

/**
 * 一个人物在正文里的全部称呼：本名在前、别称在后。不足 2 字的不算——单字（她 / 老）拿来匹配满篇都是。
 * 检索、写作简报认人、已知清单补问都按这份名单：正文写「船娘」也算提到了柳三娘。
 */
export function callNamesOf(c: Character): string[] {
  return [c.name, ...c.aliases].filter((n) => n.length >= 2)
}

/** 文本是否提到这个人物（本名或任一别称逐字出现） */
export function mentionsCharacter(text: string, c: Character): boolean {
  return callNamesOf(c).some((n) => text.includes(n))
}

export interface CharacterInput {
  lineId: string
  /** 改人物可不传（保留原名）；新建缺省「未命名」 */
  name?: string
  role?: string
  data?: Record<string, unknown>
  state?: CharacterState
  relations?: Character['relations']
  pinned?: boolean
  tags?: string[]
}

export function saveCharacter(input: CharacterInput & { id?: string }): Character | null {
  const db = getDb()
  const now = Date.now()
  const line = getLineThrow(input.lineId)
  if (input.id) {
    const old = getCharacter(input.id)
    if (!old) return null
    db.prepare(
      `UPDATE characters SET name = ?, role = ?, data = ?, state = ?, relations = ?, pinned = ?, tags = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      input.name ?? old.name,
      input.role ?? old.role,
      JSON.stringify(input.data ?? old.data),
      JSON.stringify(input.state ?? old.state),
      JSON.stringify(input.relations ?? old.relations),
      (input.pinned ?? old.pinned) ? 1 : 0,
      JSON.stringify(input.tags ?? old.tags),
      now,
      input.id
    )
    return getCharacter(input.id)
  }
  const id = randomUUID()
  db.prepare(
    `INSERT INTO characters (id, book_id, line_id, name, role, data, state, relations, pinned, tags, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    line.bookId,
    input.lineId,
    input.name ?? '未命名',
    input.role ?? '',
    JSON.stringify(input.data ?? {}),
    JSON.stringify(input.state ?? {}),
    JSON.stringify(input.relations ?? []),
    input.pinned ? 1 : 0,
    JSON.stringify(input.tags ?? []),
    now,
    now
  )
  return getCharacter(id)
}

/** 人设 tags 增量更新（add/delete 去重保序） */
export function updateCharacterTags(
  id: string,
  opts: { add?: string[]; delete?: string[] }
): Character | null {
  const old = getCharacter(id)
  if (!old) return null
  const del = new Set(opts.delete ?? [])
  const next: string[] = []
  for (const t of [...old.tags, ...(opts.add ?? [])]) {
    if (!del.has(t) && !next.includes(t)) next.push(t)
  }
  getDb()
    .prepare('UPDATE characters SET tags = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(next), Date.now(), id)
  return getCharacter(id)
}

/** 人设 data 浅合并（只改传入的顶层键，未传键保留原值）；deleteKeys 删顶层键（不存在的键静默跳过） */
export function updateCharacterData(
  id: string,
  merge: Record<string, unknown>,
  deleteKeys: string[] = []
): Character | null {
  const old = getCharacter(id)
  if (!old) return null
  const next = { ...old.data, ...merge }
  for (const k of deleteKeys) delete next[k]
  getDb()
    .prepare('UPDATE characters SET data = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(next), Date.now(), id)
  return getCharacter(id)
}

/** agent 收尾批量更新活状态（B8）；人不可见的内部接口 */
export function patchCharacterStates(patches: Array<{ id: string; patch: CharacterState }>): void {
  const db = getDb()
  const now = Date.now()
  const upd = db.prepare('UPDATE characters SET state = ?, updated_at = ? WHERE id = ?')
  for (const p of patches) {
    const old = getCharacter(p.id)
    if (!old) continue
    upd.run(JSON.stringify({ ...old.state, ...p.patch }), now, p.id)
  }
}

// 存量清扫的换库防重（同 sweepLegacyAliases 的 epoch 模式）
let sweptStateRelationsEpoch = -1

/** 存量清扫：relations 是关系网保留键，活状态里混进来的脏键一次性删除（不动 updated_at，后台记账不该让人物往前跳） */
export function sweepStateRelations(): void {
  const epoch = dbEpoch()
  if (sweptStateRelationsEpoch === epoch) return
  sweptStateRelationsEpoch = epoch
  const db = getDb()
  const rows = db
    .prepare('SELECT id, name, state FROM characters WHERE state LIKE \'%"relations"%\'')
    .all() as Array<{ id: string; name: string; state: string }>
  let swept = 0
  for (const row of rows) {
    let st: Record<string, unknown>
    try {
      st = JSON.parse(row.state) as Record<string, unknown>
    } catch {
      continue
    }
    if (!('relations' in st)) continue
    delete st.relations
    db.prepare('UPDATE characters SET state = ? WHERE id = ?').run(JSON.stringify(st), row.id)
    swept++
    console.log(`[store] 清理活状态脏键：${row.name}→relations`)
  }
  if (swept > 0) console.log(`[store] 活状态脏键清理完成：${swept} 人`)
}

export function deleteCharacter(id: string): boolean {
  const r = getDb().prepare('DELETE FROM characters WHERE id = ?').run(id)
  return Number(r.changes) > 0
}

/**
 * 给人物追加别称（全书档案抽取时调用）：只增不删、去重保序，同一个别称给了几个人物就各记各的
 * （不强行判归属——正文里一个称呼可能确实指两个人，匹配时各自都算）。
 * 不动 updated_at：后台记账不该让人物在列表里「刚被改过」似的往前跳。返回这次真正新加的（给日志用）。
 */
export function appendCharacterAliases(
  items: Array<{ characterId: string; alias: string }>
): Array<{ characterId: string; alias: string }> {
  const db = getDb()
  const byChar = new Map<string, string[]>()
  for (const { characterId, alias } of items) {
    const a = alias.trim()
    if (!a) continue
    const list = byChar.get(characterId) ?? []
    if (!list.includes(a)) list.push(a)
    byChar.set(characterId, list)
  }
  const upd = db.prepare('UPDATE characters SET aliases = ? WHERE id = ?')
  const added: Array<{ characterId: string; alias: string }> = []
  for (const [characterId, incoming] of byChar) {
    const old = getCharacter(characterId)
    if (!old) continue
    const next = [...old.aliases]
    for (const a of incoming)
      if (!next.includes(a)) {
        next.push(a)
        added.push({ characterId, alias: a })
      }
    if (next.length !== old.aliases.length) upd.run(JSON.stringify(next), characterId)
  }
  return added
}

/** 全部人物副本（各线的都在内）：存量别称清理用，平时按线取人请用 listCharacters */
export function listAllCharacters(): Character[] {
  return (getDb().prepare('SELECT * FROM characters').all() as Record<string, unknown>[]).map(
    rowToCharacter
  )
}

/** 整份改写别称（存量清理只删不像称呼的）；不动 updated_at：后台记账不该让人物在列表里「刚被改过」似的往前跳 */
export function replaceCharacterAliases(id: string, aliases: string[]): void {
  getDb().prepare('UPDATE characters SET aliases = ? WHERE id = ?').run(JSON.stringify(aliases), id)
}

export function listForeshadows(lineId: string, status?: ForeshadowStatus): Foreshadow[] {
  const db = getDb()
  let sql = 'SELECT * FROM foreshadows WHERE line_id = ?'
  const vals: SQLInputValue[] = [lineId]
  if (status) {
    sql += ' AND status = ?'
    vals.push(status)
  }
  sql += ' ORDER BY priority DESC, updated_at DESC'
  return (db.prepare(sql).all(...vals) as Record<string, unknown>[]).map(rowToForeshadow)
}

export function getForeshadow(id: string): Foreshadow | null {
  const r = getDb().prepare('SELECT * FROM foreshadows WHERE id = ?').get(id)
  return r ? rowToForeshadow(r) : null
}

export interface ForeshadowInput {
  lineId: string
  /** 改伏笔可不传（保留原名）；新建缺省「未命名伏笔」 */
  title?: string
  detail?: string
  plantedChapterId?: string
  plannedChapterId?: string
  resolvedChapterId?: string
  status?: ForeshadowStatus
  priority?: number
}

export function saveForeshadow(input: ForeshadowInput & { id?: string }): Foreshadow | null {
  const db = getDb()
  const now = Date.now()
  const line = getLineThrow(input.lineId)
  if (input.id) {
    const old = getForeshadow(input.id)
    if (!old) return null
    db.prepare(
      `UPDATE foreshadows SET title = ?, detail = ?, planted_chapter_id = ?, planned_chapter_id = ?, resolved_chapter_id = ?, status = ?, priority = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      input.title ?? old.title,
      input.detail ?? old.detail,
      input.plantedChapterId ?? old.plantedChapterId,
      input.plannedChapterId ?? old.plannedChapterId,
      input.resolvedChapterId ?? old.resolvedChapterId,
      input.status ?? old.status,
      input.priority ?? old.priority,
      now,
      input.id
    )
    return getForeshadow(input.id)
  }
  const id = randomUUID()
  db.prepare(
    `INSERT INTO foreshadows (id, book_id, line_id, title, detail, planted_chapter_id, planned_chapter_id, resolved_chapter_id, status, priority, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    line.bookId,
    input.lineId,
    input.title ?? '未命名伏笔',
    input.detail ?? '',
    input.plantedChapterId ?? '',
    input.plannedChapterId ?? '',
    input.resolvedChapterId ?? '',
    input.status ?? 'open',
    input.priority ?? 1,
    now,
    now
  )
  return getForeshadow(id)
}

export function deleteForeshadow(id: string): boolean {
  const r = getDb().prepare('DELETE FROM foreshadows WHERE id = ?').run(id)
  return r.changes > 0
}

// ── memories（前情梗概 running + 旧的逐章压缩块 legacy） ─────────────────────

export function listMemories(lineId: string, kind?: MemoryKind): MemoryBlock[] {
  const db = getDb()
  const rows = kind
    ? (db
        .prepare('SELECT * FROM memories WHERE line_id = ? AND kind = ? ORDER BY from_order')
        .all(lineId, kind) as Record<string, unknown>[])
    : (db
        .prepare('SELECT * FROM memories WHERE line_id = ? ORDER BY from_order')
        .all(lineId) as Record<string, unknown>[])
  return rows.map(rowToMemory)
}

/** 本线的前情梗概（每线至多一行 running；没有返回 null，调用方回退到旧的压缩块） */
export function getRunningMemory(lineId: string): MemoryBlock | null {
  const r = getDb()
    .prepare("SELECT * FROM memories WHERE line_id = ? AND kind = 'running'")
    .get(lineId) as Record<string, unknown> | undefined
  return r ? rowToMemory(r) : null
}

/** 写入或原地更新本线的前情梗概（同一条线复用同一行，不追加） */
export function upsertRunningMemory(input: {
  lineId: string
  content: string
  toOrder: number
  lastChapterId: string
}): void {
  const db = getDb()
  const updated = db
    .prepare(
      "UPDATE memories SET content = ?, to_order = ?, last_chapter_id = ? WHERE line_id = ? AND kind = 'running'"
    )
    .run(input.content, input.toOrder, input.lastChapterId, input.lineId)
  if (Number(updated.changes) > 0) return
  db.prepare(
    `INSERT INTO memories (id, line_id, from_order, to_order, content, created_at, kind, last_chapter_id)
     VALUES (?, ?, 1, ?, ?, ?, 'running', ?)`
  ).run(randomUUID(), input.lineId, input.toOrder, input.content, Date.now(), input.lastChapterId)
}

export function deleteRunningMemory(lineId: string): void {
  getDb().prepare("DELETE FROM memories WHERE line_id = ? AND kind = 'running'").run(lineId)
}

// ── events / character_knowledge / archive_marks（全书档案：事件时间线与人物已知清单） ──

/** 每个人物的已知清单上限：超出丢最旧（清单是给写作看的参考，不是流水账） */
export const KNOWLEDGE_CAP = 30

function inPlaceholders(n: number): string {
  return Array.from({ length: n }, () => '?').join(', ')
}

/** 这些章的事件，按调用方给的章序排（= 本线有效章序列），章内按 seq */
export function listEvents(chapterIds: string[]): StoryEvent[] {
  const ids = [...new Set(chapterIds)]
  if (!ids.length) return []
  const rows = getDb()
    .prepare(`SELECT * FROM events WHERE chapter_id IN (${inPlaceholders(ids.length)})`)
    .all(...ids) as Record<string, unknown>[]
  const order = new Map(ids.map((id, i) => [id, i]))
  return rows
    .map(rowToEvent)
    .sort((a, b) => (order.get(a.chapterId) ?? 0) - (order.get(b.chapterId) ?? 0) || a.seq - b.seq)
}

/** 单条事件（按 id）；没有返回 null（导演的 update_event 工具用） */
export function getEvent(id: string): StoryEvent | null {
  const r = getDb().prepare('SELECT * FROM events WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined
  return r ? rowToEvent(r) : null
}

/** update_event 的部分更新：只给要改的字段，没传的保持原值（characters 传了就整组替换） */
export interface EventPatch {
  kind?: EventKind
  characters?: string[]
  place?: string
  description?: string
}

/** 导演修改单条事件（部分更新）；事件不存在返回 null。不动 evidence 与 seq——原句来自正文，次序是章内的位置 */
export function updateEvent(id: string, patch: EventPatch): StoryEvent | null {
  const old = getEvent(id)
  if (!old) return null
  const next = {
    kind: patch.kind ?? old.kind,
    characters: patch.characters ?? old.characters,
    place: patch.place ?? old.place,
    description: patch.description ?? old.description
  }
  getDb()
    .prepare('UPDATE events SET kind = ?, characters = ?, place = ?, description = ? WHERE id = ?')
    .run(next.kind, JSON.stringify(next.characters), next.place, next.description, id)
  return getEvent(id)
}

/**
 * 导演删除单条事件；返回是否删了行。已落库的「得知」（character_knowledge.event_id 指向它）保留——
 * 那是人物记忆，不随事件删除。FK 开着时 event_id 的 ON DELETE CASCADE 会连带删掉所知，而列本身 NOT NULL、
 * 改成空串也过不了 FK 校验——所以在本连接上临时关掉 FK 检查完成「置空引用 + 删事件」（挂空引用无害：
 * FK 只在写行时校验，读路径不查；事务提交后立即恢复）。
 */
export function deleteEvent(id: string): boolean {
  const db = getDb()
  db.exec('PRAGMA foreign_keys = OFF')
  db.exec('BEGIN')
  try {
    db.prepare("UPDATE character_knowledge SET event_id = '' WHERE event_id = ?").run(id)
    const r = db.prepare('DELETE FROM events WHERE id = ?').run(id)
    db.exec('COMMIT')
    return Number(r.changes) > 0
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  } finally {
    db.exec('PRAGMA foreign_keys = ON')
  }
}

/** 正文指纹（archive_marks 用）：只为判断「正文变没变」（改稿后事件时间线重抽），不做安全用途 */
export function contentHash(text: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0xcbf29ce4
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ code, 0x01000193)
    h2 = Math.imul(h2 ^ code, 0x01000193)
  }
  return `${(h1 >>> 0).toString(36)}${(h2 >>> 0).toString(36)}.${text.length}`
}

/** 还没抽过、或正文改过（指纹对不上）的章：后台补建就补这些 */
export function unarchivedChapters(chapters: Chapter[]): Chapter[] {
  if (!chapters.length) return []
  const marks = new Map(
    (
      getDb().prepare('SELECT chapter_id, content_hash FROM archive_marks').all() as {
        chapter_id: string
        content_hash: string
      }[]
    ).map((r) => [r.chapter_id, r.content_hash])
  )
  return chapters.filter((c) => marks.get(c.id) !== contentHash(c.content))
}

/** 这些人物的已知清单（按入书先后 = 故事顺序；每人至多 KNOWLEDGE_CAP 条） */
export function listKnowledge(characterIds: string[]): Map<string, KnowledgeItem[]> {
  const out = new Map<string, KnowledgeItem[]>()
  const ids = [...new Set(characterIds)]
  if (!ids.length) return out
  const rows = getDb()
    .prepare(
      `SELECT * FROM character_knowledge WHERE character_id IN (${inPlaceholders(ids.length)}) ORDER BY created_at, rowid`
    )
    .all(...ids) as Record<string, unknown>[]
  for (const r of rows) {
    const item = rowToKnowledge(r)
    const list = out.get(item.characterId)
    if (list) list.push(item)
    else out.set(item.characterId, [item])
  }
  return out
}

export interface EventInput {
  kind: EventKind
  characters: string[]
  place: string
  description: string
  evidence: string
  /** 谁因此得知了什么（人物 id 由调用方按名字解析好；人物表里查无此人的不在这里） */
  learned?: Array<{ characterId: string; fact: string }>
}

/**
 * 整章重写事件时间线：旧事件与它们带来的所知一并换成最新的（重抽 = 以最新正文为准），
 * 并记下这次抽取对应的正文指纹。事务内完成，外部不会看到半截。
 */
export function replaceChapterArchive(
  chapterId: string,
  hash: string,
  events: EventInput[]
): StoryEvent[] {
  const db = getDb()
  const chapter = getChapter(chapterId)
  if (!chapter) return []
  const extractedAt = Date.now()
  // 所知按「章的入书时间」排：清单是按故事顺序看的，重抽旧章不该把它挪到最新；
  // 超出上限丢最旧时丢的也该是故事里最早得知的
  const learnedAt = chapter.createdAt
  const knownOf = db.prepare('SELECT fact FROM character_knowledge WHERE character_id = ?')
  const insKnow = db.prepare(
    'INSERT INTO character_knowledge (id, character_id, chapter_id, event_id, fact, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  )
  const insEvent = db.prepare(
    'INSERT INTO events (id, chapter_id, seq, kind, characters, place, description, evidence, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  )
  const trim = db.prepare(
    `DELETE FROM character_knowledge WHERE id IN (
       SELECT id FROM character_knowledge WHERE character_id = ?
       ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ${KNOWLEDGE_CAP})`
  )
  const out: StoryEvent[] = []
  db.exec('BEGIN')
  try {
    db.prepare('DELETE FROM character_knowledge WHERE chapter_id = ?').run(chapterId)
    db.prepare('DELETE FROM events WHERE chapter_id = ?').run(chapterId)
    const facts = new Map<string, Set<string>>()
    events.forEach((e, i) => {
      const id = randomUUID()
      insEvent.run(
        id,
        chapterId,
        i + 1,
        e.kind,
        JSON.stringify(e.characters),
        e.place,
        e.description,
        e.evidence,
        extractedAt
      )
      for (const l of e.learned ?? []) {
        let set = facts.get(l.characterId)
        if (!set) {
          set = new Set((knownOf.all(l.characterId) as { fact: string }[]).map((r) => r.fact))
          facts.set(l.characterId, set)
        }
        // 同一个人同一件事只记一次（不同章反复得知同一件事是常事）
        if (set.has(l.fact)) continue
        set.add(l.fact)
        insKnow.run(randomUUID(), l.characterId, chapterId, id, l.fact, learnedAt)
      }
      out.push({
        id,
        chapterId,
        seq: i + 1,
        kind: e.kind,
        characters: e.characters,
        place: e.place,
        description: e.description,
        evidence: e.evidence,
        createdAt: extractedAt
      })
    })
    for (const characterId of facts.keys()) trim.run(characterId)
    db.prepare(
      `INSERT INTO archive_marks (chapter_id, content_hash, at) VALUES (?, ?, ?)
       ON CONFLICT(chapter_id) DO UPDATE SET content_hash = excluded.content_hash, at = excluded.at`
    ).run(chapterId, hash, extractedAt)
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
  return out
}

/** 分叉时把人物的已知清单带给新线的人物副本：只带分叉点之前（含）那些章带来的所知 */
function copyKnowledgeForFork(
  db: DatabaseSync,
  charIdMap: Map<string, string>,
  chapterIds: string[]
): void {
  if (!charIdMap.size || !chapterIds.length) return
  const placeholders = inPlaceholders(chapterIds.length)
  const sel = db.prepare(
    `SELECT chapter_id, event_id, fact, created_at FROM character_knowledge
     WHERE character_id = ? AND chapter_id IN (${placeholders}) ORDER BY created_at, rowid`
  )
  const ins = db.prepare(
    'INSERT INTO character_knowledge (id, character_id, chapter_id, event_id, fact, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  )
  for (const [oldId, newId] of charIdMap) {
    const rows = sel.all(oldId, ...chapterIds) as Record<string, unknown>[]
    for (const r of rows)
      ins.run(
        randomUUID(),
        newId,
        r.chapter_id as string,
        r.event_id as string,
        r.fact as string,
        r.created_at as number
      )
  }
}

// ── messages（对话历史，M5 按章回看） ─────────────────────────────────────────

/** 消息时间戳单调递增兜底：同一毫秒内连续落库（思考/工具卡交错）时排序仍稳定 */
let lastMsgTs = 0

export function appendMessage(input: {
  bookId: string
  chapterId?: string
  role: 'user' | 'assistant'
  content: string
  meta?: Record<string, unknown>
}): ChatMessageRow {
  const db = getDb()
  const id = randomUUID()
  const now = Math.max(Date.now(), lastMsgTs + 1)
  lastMsgTs = now
  // 用户第一次发言 = 书真正立起来（草稿转正，用户决策：没产生对话的书不算书）
  if (input.role === 'user') {
    db.prepare('UPDATE books SET draft = 0 WHERE id = ? AND draft = 1').run(input.bookId)
  }
  db.prepare(
    `INSERT INTO messages (id, book_id, chapter_id, role, content, meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    input.bookId,
    input.chapterId ?? '',
    input.role,
    input.content,
    JSON.stringify(input.meta ?? {}),
    now
  )
  return rowToMessage(
    db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as Record<string, unknown>
  )
}

export function listMessages(
  bookId: string,
  opts?: { chapterId?: string; limit?: number }
): ChatMessageRow[] {
  const db = getDb()
  let sql = 'SELECT * FROM messages WHERE book_id = ?'
  const vals: SQLInputValue[] = [bookId]
  if (opts?.chapterId) {
    sql += ' AND chapter_id = ?'
    vals.push(opts.chapterId)
  }
  sql += ' ORDER BY created_at DESC LIMIT ?'
  vals.push(opts?.limit ?? 200)
  return (db.prepare(sql).all(...vals) as Record<string, unknown>[]).map(rowToMessage).reverse()
}

/** 改一条消息的 meta（合并语义）：插话送达后回写 deliveredAt，作者的气泡从「等导演」翻成「已看到」 */
export function patchMessageMeta(
  id: string,
  patch: Record<string, unknown>
): ChatMessageRow | null {
  const db = getDb()
  const row = db.prepare('SELECT meta FROM messages WHERE id = ?').get(id) as
    | { meta: string }
    | undefined
  if (!row) return null
  let meta: Record<string, unknown> = {}
  try {
    meta = JSON.parse(row.meta) as Record<string, unknown>
  } catch {
    // 旧数据 meta 不是合法 JSON：当作空对象重建
  }
  db.prepare('UPDATE messages SET meta = ? WHERE id = ?').run(
    JSON.stringify({ ...meta, ...patch }),
    id
  )
  return rowToMessage(
    db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as Record<string, unknown>
  )
}

// ── jobs（任务流水线 W12；执行编排在 jobs.ts） ───────────────────────────────

export function insertJob(input: {
  bookId: string
  lineId: string
  kind: JobKind
  payload?: Partial<JobPayload>
}): Job {
  const db = getDb()
  const id = randomUUID()
  const now = Date.now()
  db.prepare(
    `INSERT INTO jobs (id, book_id, line_id, kind, state, payload, created_at, updated_at) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?)`
  ).run(id, input.bookId, input.lineId, input.kind, JSON.stringify(input.payload ?? {}), now, now)
  return getJob(id) as Job
}

export function getJob(id: string): Job | null {
  const r = getDb().prepare('SELECT * FROM jobs WHERE id = ?').get(id)
  return r ? rowToJob(r) : null
}

export function listJobs(bookId?: string, limit = 20): Job[] {
  const db = getDb()
  const sql = bookId
    ? 'SELECT * FROM jobs WHERE book_id = ? ORDER BY created_at DESC LIMIT ?'
    : 'SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?'
  const vals = bookId ? [bookId, limit] : [limit]
  return (db.prepare(sql).all(...vals) as Record<string, unknown>[]).map(rowToJob)
}

export type JobPatch = {
  state?: JobState
  step?: JobStep | ''
  payload?: Partial<JobPayload>
  error?: string
  chapterId?: string
  watchdogAt?: number
}

export function updateJob(id: string, patch: JobPatch): Job | null {
  const db = getDb()
  const job = getJob(id)
  if (!job) return null
  const payload =
    patch.payload !== undefined
      ? JSON.stringify({ ...job.payload, ...patch.payload })
      : JSON.stringify(job.payload)
  db.prepare(
    `UPDATE jobs SET state = ?, step = ?, payload = ?, error = ?, chapter_id = ?, watchdog_at = ?, updated_at = ?
     WHERE id = ?`
  ).run(
    patch.state ?? job.state,
    patch.step ?? job.step,
    payload,
    patch.error ?? job.error,
    patch.chapterId ?? job.chapterId,
    patch.watchdogAt ?? job.watchdogAt,
    Date.now(),
    id
  )
  return getJob(id)
}

/**
 * 任务收尾（条件写入）：仍是 running 才落，已被取消/看门狗先定终态的不覆盖。
 * 返回任务当前实际状态——调用方据此判断自己是否「跑输了」（如已被取消）。
 */
export function finishJob(id: string, patch: JobPatch): Job | null {
  const db = getDb()
  const job = getJob(id)
  if (!job) return null
  const payload =
    patch.payload !== undefined
      ? JSON.stringify({ ...job.payload, ...patch.payload })
      : JSON.stringify(job.payload)
  db.prepare(
    `UPDATE jobs SET state = ?, step = ?, payload = ?, error = ?, chapter_id = ?, watchdog_at = ?, updated_at = ?
     WHERE id = ? AND state = 'running'`
  ).run(
    patch.state ?? job.state,
    patch.step ?? job.step,
    payload,
    patch.error ?? job.error,
    patch.chapterId ?? job.chapterId,
    patch.watchdogAt ?? job.watchdogAt,
    Date.now(),
    id
  )
  return getJob(id)
}

/**
 * 队列按入队先后取下一个：按 updated_at 排——它只在「进入 queued」的那一刻变（新建 / 计划批准 / 重试 / 暂停后继续），
 * 所以暂停后继续的任务排到队尾，而不是凭创建时间插到别人前面（同毫秒的按落库顺序）
 */
export function nextQueuedJob(): Job | null {
  const r = getDb()
    .prepare(`SELECT * FROM jobs WHERE state = 'queued' ORDER BY updated_at ASC, rowid ASC LIMIT 1`)
    .get()
  return r ? rowToJob(r) : null
}

function markJobsFailed(ids: string[], reason: string): void {
  if (!ids.length) return
  const db = getDb()
  const stmt = db.prepare(
    `UPDATE jobs SET state = 'failed', error = ?, updated_at = ? WHERE id = ? AND state = 'running'`
  )
  for (const id of ids) stmt.run(reason, Date.now(), id)
}

/** 看门狗（W12）：running 且超时无进展的任务标 failed，返回被终止的任务 id */
export function failStuckJobs(timeoutMs = 10 * 60 * 1000): string[] {
  const ids = (
    getDb()
      .prepare(
        `SELECT id FROM jobs WHERE state = 'running' AND watchdog_at > 0 AND watchdog_at < ?`
      )
      .all(Date.now() - timeoutMs) as { id: string }[]
  ).map((r) => r.id)
  markJobsFailed(ids, `超过 ${Math.max(1, Math.round(timeoutMs / 60000))} 分钟没有新进展，已终止`)
  return ids
}

/** 服务重启后的恢复：上个进程遗留的 running 任务不可能再完成 */
export function failInterruptedJobs(): string[] {
  const ids = (
    getDb().prepare(`SELECT id FROM jobs WHERE state = 'running'`).all() as { id: string }[]
  ).map((r) => r.id)
  markJobsFailed(ids, '电脑端服务重启，任务被打断')
  return ids
}

// ── 范文（完整书入库，agent 节选翻阅） ───────────────────────────────────────

/** 列表/摘要只取前 120 字预览，不把范文全文读进内存 */
const SAMPLE_BRIEF_SQL =
  'SELECT id, name, chars, created_at, substr(content, 1, 120) AS preview FROM samples'

function rowToSample(r: Record<string, unknown>): SampleInfo {
  return {
    id: r.id as string,
    name: r.name as string,
    chars: (r.chars as number) ?? 0,
    preview: (r.preview as string) ?? '',
    createdAt: r.created_at as number
  }
}

/**
 * 导入范文：只增不改——同名已存在也不覆盖（用户硬约束：已导入的范文必须保留），
 * 书名撞了就另存为「名（2）」「名（3）」。导入即结构化切节（章+资料段）。
 * 返回值里的 name 是最终入库的书名，调用方据此提示作者是否另存。
 */
export function saveSample(name: string, content: string): SampleInfo {
  const db = getDb()
  const clean = content.replace(/\r\n/g, '\n')
  const chars = clean.length
  const id = randomUUID()
  db.prepare(
    'INSERT INTO samples (id, name, chars, content, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(id, uniqueSampleName(db, name), chars, clean, Date.now())
  const chapterCount = writeSampleSections(id, clean)
  const r = db.prepare(`${SAMPLE_BRIEF_SQL} WHERE id = ?`).get(id) as Record<string, unknown>
  return { ...rowToSample(r), chapterCount }
}

/** 撞名时顺延成「名（2）」「名（3）」…（范文总量小，读一遍全部书名足够） */
function uniqueSampleName(db: DatabaseSync, base: string): string {
  const rows = db.prepare('SELECT name FROM samples').all() as { name: string }[]
  const taken = new Set(rows.map((r) => r.name))
  if (!taken.has(base)) return base
  for (let n = 2; ; n++) {
    const candidate = `${base}（${n}）`
    if (!taken.has(candidate)) return candidate
  }
}

/** 结构化切节入库（章+资料大段），供 read_sample 直达检索；返回切出的章数 */
function writeSampleSections(sampleId: string, content: string): number {
  const sections = parseSampleSections(sampleId, content)
  const db = getDb()
  const ins = db.prepare(
    'INSERT INTO sample_sections (id, sample_id, kind, label, start, end, chars) VALUES (?, ?, ?, ?, ?, ?, ?)'
  )
  db.exec('BEGIN')
  try {
    for (const s of sections) ins.run(s.id, s.sampleId, s.kind, s.label, s.start, s.end, s.chars)
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
  return sections.filter((s) => s.kind === 'chapter').length
}

/** 幂等懒解析：老库范文首次访问时补切节 */
export function ensureSampleParsed(sampleId: string): void {
  const db = getDb()
  const has = db
    .prepare('SELECT COUNT(*) n FROM sample_sections WHERE sample_id = ?')
    .get(sampleId) as { n: number }
  if ((has?.n ?? 0) > 0) return
  const r = db.prepare('SELECT content FROM samples WHERE id = ?').get(sampleId) as
    | { content: string }
    | undefined
  if (!r?.content) return
  writeSampleSections(sampleId, r.content)
}

export interface SampleSectionRow {
  kind: 'chapter' | 'section'
  label: string
  start: number
  end: number
  chars: number
}

/** 某范文的全部节（先保证已解析） */
export function listSampleSections(sampleId: string): SampleSectionRow[] {
  ensureSampleParsed(sampleId)
  return getDb()
    .prepare(
      'SELECT kind, label, start, end, chars FROM sample_sections WHERE sample_id = ? ORDER BY start'
    )
    .all(sampleId) as unknown as SampleSectionRow[]
}

/** 关键词搜节：label 命中优先；否则全文定位含关键词的最近节 */
export function searchSampleSections(
  sampleId: string,
  content: string,
  q: string
): { section: SampleSectionRow | null; offset: number; snippet: string } {
  const sections = listSampleSections(sampleId)
  const byLabel = sections.find((s) => s.label.includes(q))
  if (byLabel) return { section: byLabel, offset: byLabel.start, snippet: '' }
  const idx = content.indexOf(q)
  if (idx >= 0) {
    const sec = [...sections].reverse().find((s) => s.start <= idx && idx < s.end) ?? null
    const snippet = content.slice(Math.max(0, idx - 60), idx + q.length + 120)
    return { section: sec, offset: sec ? sec.start : Math.max(0, idx - 200), snippet }
  }
  return { section: null, offset: -1, snippet: '' }
}

export function listSamples(): SampleInfo[] {
  const db = getDb()
  const rows = db.prepare(`${SAMPLE_BRIEF_SQL} ORDER BY created_at DESC`).all() as Record<
    string,
    unknown
  >[]
  // 老库范文首次访问时补切节（幂等）
  for (const r of rows) ensureSampleParsed(r.id as string)
  const counts = db
    .prepare(
      "SELECT sample_id, COUNT(*) n FROM sample_sections WHERE kind = 'chapter' GROUP BY sample_id"
    )
    .all() as { sample_id: string; n: number }[]
  const byId = new Map(counts.map((c) => [c.sample_id, c.n]))
  return rows.map((r) => ({
    ...rowToSample(r),
    chapterCount: byId.get(r.id as string) ?? 0
  }))
}

/** 只查存在性，不读全文（绑定校验等轻量场景用） */
export function sampleExists(id: string): boolean {
  return Boolean(getDb().prepare('SELECT 1 FROM samples WHERE id = ?').get(id))
}

export function getSample(
  id: string
): { id: string; name: string; chars: number; content: string } | null {
  const r = getDb().prepare('SELECT * FROM samples WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined
  if (!r) return null
  return {
    id: r.id as string,
    name: r.name as string,
    chars: (r.chars as number) ?? 0,
    content: (r.content as string) ?? ''
  }
}

export function deleteSample(id: string): boolean {
  const db = getDb()
  // 从各书的绑定数组中移除（书量小，读改写简单可靠）
  const books = db
    .prepare("SELECT id, sample_sources FROM books WHERE sample_sources LIKE '%' || ? || '%'")
    .all(id) as { id: string; sample_sources: string }[]
  const upd = db.prepare('UPDATE books SET sample_sources = ? WHERE id = ?')
  for (const b of books) {
    try {
      const arr = JSON.parse(b.sample_sources || '[]') as string[]
      const next = arr.filter((x) => x !== id)
      if (next.length !== arr.length) upd.run(JSON.stringify(next), b.id)
    } catch {
      upd.run('[]', b.id)
    }
  }
  db.prepare("UPDATE books SET style_sample_source = '' WHERE style_sample_source = ?").run(id)
  db.prepare('DELETE FROM sample_sections WHERE sample_id = ?').run(id)
  return db.prepare('DELETE FROM samples WHERE id = ?').run(id).changes > 0
}

/** 导出类型给 handlers/director 使用 */
export type { DatabaseSync }
