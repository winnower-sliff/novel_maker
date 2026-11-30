import { dbEpoch, getDb } from './db.js'

/**
 * 全书检索的底层：中文分词 + FTS5 全文索引（章节正文段落）+ 内存打分。
 * 只依赖 db.ts——store.ts 的写入路径要调它维护索引，不能反过来依赖 store。
 * - 写入与查询都用 Intl.Segmenter('zh', word) 分词。分词器不认识人名地名（「林晚」切成 林|晚），
 *   所以把原文里相邻的单字重新并成一个词：人名、器物名就能整词命中。
 * - FTS5 在第一次用到时探测：本机 SQLite 不带 FTS5 就不建索引，查询退回 LIKE + 内存打分（BM25 公式相同）。
 * - 索引里只放章节正文段落（体量大，必须建索引）；标题 / 纪要 / 设定卡 / 人物 / 伏笔 / 事件
 *   每条线只有几十到几千条短文本，查询时在内存里用同一套分词与打分，不进索引也就不用维护。
 */

/**
 * 停用词：虚词与提问套话，查询里只会带来噪声；索引里去掉它们，相邻单字也不会被它们隔开。
 * 只收几乎不进人名、器物名的字——「可 / 能 / 应 / 得 / 会」这类常是词的一部分（内应、得知），不收。
 * 文风画像统计高频词（styleProfile.ts）也用它过滤。
 */
export const STOPWORDS = new Set(
  (
    '的 了 是 在 和 与 就 都 而 及 或 着 过 吗 呢 吧 啊 呀 把 被 给 向 往 对 从 到 于 比 为 以 之 其 这 那 ' +
    '也 又 还 再 才 却 并 等 他 她 它 你 我 谁 某 每 各 没 不 很 太 更 最 已 将 只 但 因 所 以 此 该 地 个 些 ' +
    '什么 怎么 什么时候 哪些 哪个 是否 可以 已经 然后 如果 但是 因为 所以 没有 一个 我们 他们 自己 时候 一下 一些 ' +
    '这样 那样 还是 就是 不是 以及 或者 并且 不过 于是'
  ).split(' ')
)

/** 相邻单字最多并成几个字：人名、器物名一般 2-4 字；更长的多半是一串生僻字，并起来只会是噪声 */
const MERGE_MAX = 4
/** 一个检索段落的字数上限：自然段短于它就整段算，长段按句切块 */
export const PASSAGE_MAX = 240
/** BM25 参数（与 SQLite FTS5 的缺省一致） */
const K1 = 1.2
const B = 0.75

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
const WORD = /^[\p{L}\p{N}]+$/u

/**
 * 分词：多字词原样保留；原文里相邻的单字（去掉停用词后仍相邻）两两成词，整串不长时整串也算一个词；
 * 落单的单字丢弃。只并整串不行——「林晚蹲在」会把人名和后面的动词粘成一个词，搜「林晚」就搜不到。
 */
export function tokenize(text: string): string[] {
  const out: string[] = []
  let run = ''
  let runEnd = -1
  const flush = (): void => {
    if (run.length >= 2) {
      for (let i = 0; i + 1 < run.length; i++) out.push(run.slice(i, i + 2))
      if (run.length > 2 && run.length <= MERGE_MAX) out.push(run)
    }
    run = ''
    runEnd = -1
  }
  for (const s of segmenter.segment(text)) {
    if (!s.isWordLike) {
      flush()
      continue
    }
    const w = s.segment
    if (!WORD.test(w) || STOPWORDS.has(w)) {
      flush()
      continue
    }
    if (w.length > 1) {
      flush()
      out.push(w)
    } else {
      if (runEnd !== s.index) flush()
      run += w
      runEnd = s.index + 1
    }
  }
  flush()
  return out
}

export interface Passage {
  text: string
  /** 段落在正文里的起始偏移 */
  start: number
}

/** 把正文切成检索段落：自然段为单位，超长段按句切块（块内保留句末标点） */
export function passages(text: string): Passage[] {
  const out: Passage[] = []
  const push = (chunk: string, start: number): void => {
    const trimmed = chunk.trim()
    if (trimmed)
      out.push({ text: trimmed, start: start + (chunk.length - chunk.trimStart().length) })
  }
  let offset = 0
  for (const para of text.split('\n')) {
    const block = para
    if (block.length <= PASSAGE_MAX) push(block, offset)
    else {
      let buf = ''
      let bufStart = offset
      for (const sentence of block.split(/(?<=[。！？!?…）”」』])/)) {
        if (buf && buf.length + sentence.length > PASSAGE_MAX) {
          push(buf, bufStart)
          bufStart += buf.length
          buf = ''
        }
        buf += sentence
      }
      push(buf, bufStart)
    }
    offset += para.length + 1
  }
  return out
}

/** 摘句：从最早命中的词附近截一段（压平空白，首尾用省略号标出截断） */
export function excerpt(text: string, terms: string[], before = 40, after = 90): string {
  const flat = text.replace(/\s+/g, ' ')
  let at = -1
  let len = 0
  for (const t of terms) {
    const i = t ? flat.indexOf(t) : -1
    if (i >= 0 && (at < 0 || i < at)) {
      at = i
      len = t.length
    }
  }
  if (at < 0) return flat.length > before + after ? `${flat.slice(0, before + after)}…` : flat
  const start = Math.max(0, at - before)
  const end = Math.min(flat.length, at + len + after)
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`
}

// ── FTS5 索引（章节正文段落） ────────────────────────────────────────────────

const FTS_DDL =
  'CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(body, ref UNINDEXED, pos UNINDEXED, text UNINDEXED)'

let ftsOn = false
let probedEpoch = -1

/** 本库的 SQLite 带 FTS5 才建索引（恢复备份换了库会重新探测） */
export function ftsAvailable(): boolean {
  const epoch = dbEpoch()
  if (probedEpoch === epoch) return ftsOn
  probedEpoch = epoch
  try {
    getDb().exec(FTS_DDL)
    ftsOn = true
  } catch {
    ftsOn = false
    console.warn('[search] 本机 SQLite 不带 FTS5，全书检索退回 LIKE + 内存打分')
  }
  return ftsOn
}

/** 索引一章正文（先清掉这一章的旧段落）；没有 FTS5 或正文为空时什么都不做 */
export function indexChapterContent(ref: string, content: string): void {
  if (!ftsAvailable()) return
  const db = getDb()
  db.prepare('DELETE FROM search_fts WHERE ref = ?').run(ref)
  const ins = db.prepare('INSERT INTO search_fts (body, ref, pos, text) VALUES (?, ?, ?, ?)')
  db.exec('BEGIN')
  try {
    passages(content).forEach((p, i) => {
      const body = tokenize(p.text).join(' ')
      if (body) ins.run(body, ref, i, p.text)
    })
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

export function unindexChapter(ref: string): void {
  if (!ftsAvailable()) return
  getDb().prepare('DELETE FROM search_fts WHERE ref = ?').run(ref)
}

let ensuredEpoch = -1

/**
 * 每次换库后自检一次：索引里缺的章补上（老库升级、恢复旧备份、建索引中途被杀都会缺），
 * 章已不存在的段落清掉。只跑一次，之后的增删改由写入路径同步维护。
 */
export function ensureIndex(): void {
  const epoch = dbEpoch()
  if (ensuredEpoch === epoch || !ftsAvailable()) return
  ensuredEpoch = epoch
  const db = getDb()
  const missing = db
    .prepare(
      "SELECT id, content FROM chapters WHERE content != '' AND id NOT IN (SELECT ref FROM search_fts)"
    )
    .all() as { id: string; content: string }[]
  if (missing.length > 1) console.log(`[search] 全文索引补建 ${missing.length} 章`)
  for (const c of missing) indexChapterContent(c.id, c.content)
  db.prepare('DELETE FROM search_fts WHERE ref NOT IN (SELECT id FROM chapters)').run()
}

export interface PassageHit {
  ref: string
  pos: number
  text: string
  /** BM25，越大越相关 */
  score: number
}

/** FTS5 里匹配这些词的正文段落（and=true 要求全中；全中为空时调用方可用 OR 再放宽），最相关在前 */
export function matchPassages(tokens: string[], and: boolean, limit: number): PassageHit[] {
  if (!ftsAvailable() || !tokens.length) return []
  const expr = tokens.map((t) => `"${t.replaceAll('"', '""')}"`).join(and ? ' ' : ' OR ')
  const rows = getDb()
    .prepare(
      'SELECT ref, pos, text, bm25(search_fts) AS rank FROM search_fts WHERE search_fts MATCH ? ORDER BY rank LIMIT ?'
    )
    .all(expr, limit) as { ref: string; pos: number; text: string; rank: number }[]
  return rows.map((r) => ({ ref: r.ref, pos: r.pos, text: r.text, score: -r.rank }))
}

// ── 内存打分（短文本各板块 + 没有 FTS5 时的正文兜底） ────────────────────────

export interface MemDoc {
  ref: string
  text: string
}

export interface MemHit<T extends MemDoc> {
  doc: T
  /** BM25，越大越相关 */
  score: number
  /** 查询词里命中了几个 */
  matched: number
}

/** BM25：公式与 FTS5 一致；requireAll 时要求查询词全中 */
export function rankInMemory<T extends MemDoc>(
  docs: T[],
  tokens: string[],
  requireAll: boolean
): MemHit<T>[] {
  if (!docs.length || !tokens.length) return []
  const uniq = [...new Set(tokens)]
  const df = new Map<string, number>()
  const prepared = docs.map((doc) => {
    const toks = tokenize(doc.text)
    const tf = new Map<string, number>()
    for (const t of toks) {
      if (!uniq.includes(t)) continue
      tf.set(t, (tf.get(t) ?? 0) + 1)
      df.set(t, (df.get(t) ?? 0) + 1)
    }
    return { doc, tf, len: toks.length }
  })
  const avg = prepared.reduce((s, p) => s + p.len, 0) / prepared.length || 1
  const hits: MemHit<T>[] = []
  for (const p of prepared) {
    if (!p.tf.size || (requireAll && p.tf.size < uniq.length)) continue
    let score = 0
    for (const [t, f] of p.tf) {
      const idf = Math.log(1 + (docs.length - (df.get(t) ?? 0) + 0.5) / ((df.get(t) ?? 0) + 0.5))
      score += (idf * f * (K1 + 1)) / (f + K1 * (1 - B + (B * p.len) / avg))
    }
    hits.push({ doc: p.doc, score, matched: p.tf.size })
  }
  return hits.sort((a, b) => b.score - a.score)
}
