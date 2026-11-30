import type { Book, StyleProfile, StyleStats } from '../../shared/types.js'
import { evidenceInText } from '../agent/evidence.js'
import { STOPWORDS } from '../searchIndex.js'
import * as store from '../store.js'
import { callJson } from './callJson.js'

/**
 * 文风画像（长期记忆阶段三）：每本书一份，回答「这本书写到现在的文风长什么样」，给写作子智能体与审读当参照。
 * 用户抱怨「风格不统一」——写手每章只看作者的文风设置与一段范文，看不到自己前几章实际写成了什么样。
 * - 确定性统计（纯代码算、不调模型）：平均句长、短句占比、对白占比、段均字数、叙述人称、高频词。
 *   「字」= 字母 / 数字 / 汉字，不含标点与空白；句以 。！？… 分；短句 = 10 字以内；对白 = 引号内的字；
 *   人称按旁白（去掉引号内）里「我」与「他 / 她 / 它」的次数比；高频词用 Intl.Segmenter 分词，去掉人物名与停用词。
 * - 模型提炼 3-6 条要点，各带近几章正文的原句——原句核对不上就丢那条（evidence.ts 的同一套规则）。
 * - 巩固任务时刷新（refreshStyleProfile）；书还没有正文时没有画像。
 * - 只是参照：写作子智能体的系统提示里放在作者的文风设置之后、不覆盖它；审读拿它判「风格一致性」。
 */

/** 短句的门槛（字，不含标点） */
const SHORT_SENTENCE = 10
/** 人称判断：旁白里两种代词加起来不足这么多就不下结论 */
const PERSON_MIN = 20
/** 人称判断：一方超过另一方的这个倍数才算它的视角 */
const PERSON_RATIO = 1.5
/** 高频词留几个 */
const TOP_WORDS = 15
/** 模型看近几章、每章开头多少字 */
const SAMPLE_CHAPTERS = 5
const SAMPLE_CHARS = 1500
const POINTS_MIN = 3
const POINTS_MAX = 6
const POINT_TEXT_MAX = 120
const POINT_EVIDENCE_MAX = 120
/** 至少这么多章有正文才画得出像 */
const MIN_CHAPTERS = 2
/** 系统提示里高频词列几个 */
const BLOCK_WORDS = 8

/** 身份行：冒烟桩按它路由画像调用的旁路应答，改这里要同步 scripts/smoke-m3-stub.mjs 等 */
const PROFILE_ROLE = '你是文风画像师，只输出 JSON。'

const PROFILE_JSON_HINT =
  '{"points":[{"text":"一条文风要点（句式 / 节奏 / 对话习惯 / 叙事视角 / 意象与用词 / 情绪表达）","evidence":"节选里连续的一句原话，逐字照抄"}]}'

const PROFILE_SYSTEM = `${PROFILE_ROLE}
你为一部已写到一定篇幅的小说提炼「文风画像」的要点：之后的写作子智能体会照它保持风格统一，审读会照它判断有没有跑偏。只描述这本书已经写成的样子，不评价好坏、不给改进建议。

## 铁律
- 只依据给出的统计与正文节选。节选里看不出来的不写；不要把某一处的特例当成全书习惯。
- ${POINTS_MIN}-${POINTS_MAX} 条，每条一个侧面，挑最能区分「这本书的写法」的：句式长短与节奏、叙述视角与距离（贴着人物写还是旁观）、
  对白的密度与习惯（带不带说话方式修饰、口语还是书面）、意象与用词偏好、情绪怎么表达（直给还是藏在动作里）、段落长短。
- 每条 text 一两句话，具体到能照着写（「短句为主，动作描写多过心理独白」而不是「文风独特」）。
- 每条带 evidence：节选里能体现这一条的一句连续原话，逐字照抄（不改字、不改标点、不省略）。系统会核对，对不上的那条丢弃。`

const PERSON_LABEL: Record<StyleStats['person'], string> = {
  first: '第一人称',
  third: '第三人称',
  mixed: '人称混杂',
  unknown: '看不出来'
}

// ── 确定性统计 ───────────────────────────────────────────────────────────────

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
/** 统计用词：两个字以上的字母 / 数字串 */
const WORD = /^[\p{L}\p{N}]{2,}$/u
/** 「字」：字母与数字，不含标点、符号、空白 */
const CHAR = /[\p{L}\p{N}]/gu
const QUOTES = /「[^」]*」|“[^”]*”|『[^』]*』|"[^"]*"|‘[^’]*’/g
/** 句末标点（后面可以跟后引号 / 后括号）；换行也断句 */
const SENTENCE_END = /[。！？!?…]+[」’”"』）)]?|\n+/g
/** 文风统计里不算「高频词」的词：功能性的词，哪本书都多，看不出风格（检索用的停用词之外再补这些） */
const STYLE_STOPWORDS = new Set(
  (
    '只是 没有 知道 看着 出来 起来 过来 下去 回来 上来 一眼 一声 一句 这个 那个 这么 那么 现在 这里 那里 ' +
    '应该 一样 一点 不是 就是 看到 见到 听到 感到 觉得 仿佛 似乎 好像 终于 依旧'
  ).split(' ')
)
/** 第三人称代词：「其他」里的「他」不算 */
const THIRD = /(?<!其)他|她|它/g
const FIRST = /我/g

const charCount = (text: string): number => (text.match(CHAR) ?? []).length

/** 分词计频：两个字以上的词，去掉停用词与人物名（本名与别称，哪本书都围着人物转，不算是文风） */
export function wordFreq(text: string, names: Iterable<string>): Map<string, number> {
  const out = new Map<string, number>()
  const skip = new Set(names)
  for (const s of segmenter.segment(text)) {
    const w = s.segment
    if (!s.isWordLike || !WORD.test(w) || STOPWORDS.has(w) || STYLE_STOPWORDS.has(w) || skip.has(w))
      continue
    out.set(w, (out.get(w) ?? 0) + 1)
  }
  return out
}

/**
 * 一组章节正文的文风统计。names = 人物的本名与别称（不算高频词）。
 * 每项都写得能让模型直接读懂、照着写；口径写在类型注释里。
 */
export function computeStyleStats(texts: string[], names: Iterable<string> = []): StyleStats {
  const nameSet = new Set([...names].filter((n) => n.length >= 2))
  let chars = 0
  let sentences = 0
  let short = 0
  let paragraphs = 0
  let dialogueChars = 0
  let first = 0
  let third = 0
  const freq = new Map<string, number>()
  for (const text of texts) {
    if (!text.trim()) continue
    const total = charCount(text)
    chars += total
    for (const m of text.matchAll(QUOTES)) dialogueChars += charCount(m[0])
    const narration = text.replace(QUOTES, '')
    first += (narration.match(FIRST) ?? []).length
    third += (narration.match(THIRD) ?? []).length
    for (const para of text.split(/\n+/)) {
      if (!charCount(para)) continue
      paragraphs += 1
      for (const sentence of para.split(SENTENCE_END)) {
        const n = charCount(sentence)
        if (!n) continue
        sentences += 1
        if (n <= SHORT_SENTENCE) short += 1
      }
    }
    for (const [w, n] of wordFreq(text, nameSet)) freq.set(w, (freq.get(w) ?? 0) + n)
  }
  const person: StyleStats['person'] =
    first + third < PERSON_MIN
      ? 'unknown'
      : first > third * PERSON_RATIO
        ? 'first'
        : third > first * PERSON_RATIO
          ? 'third'
          : 'mixed'
  const per10k = chars ? 10000 / chars : 0
  return {
    chapters: texts.filter((t) => t.trim()).length,
    chars,
    avgSentence: sentences ? Number((chars / sentences).toFixed(1)) : 0,
    shortRatio: sentences ? Number((short / sentences).toFixed(2)) : 0,
    dialogueRatio: chars ? Number((dialogueChars / chars).toFixed(2)) : 0,
    avgParagraph: paragraphs ? Number((chars / paragraphs).toFixed(1)) : 0,
    person,
    personCounts: { first, third },
    topWords: [...freq]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh'))
      .slice(0, TOP_WORDS)
      .map(([word, count]) => ({ word, count, density: Number((count * per10k).toFixed(1)) }))
  }
}

/** 本书人物的本名与别称（高频词里要去掉） */
function rosterNames(lineId: string): string[] {
  return store.listCharacters(lineId).flatMap((c) => [c.name, ...c.aliases])
}

// ── 模型要点 + 刷新 ──────────────────────────────────────────────────────────

const pct = (n: number): string => `${Math.round(n * 100)}%`

/** 统计一行（给模型看的、给提示用的、给报告写的是同一段文字） */
export function statsLine(stats: StyleStats): string {
  const words = stats.topWords
    .slice(0, BLOCK_WORDS)
    .map((w) => w.word)
    .join('、')
  return `平均句长 ${stats.avgSentence} 字；短句（${SHORT_SENTENCE} 字以内）占 ${pct(stats.shortRatio)}；对白占 ${pct(
    stats.dialogueRatio
  )}；段均 ${stats.avgParagraph} 字；叙述人称：${PERSON_LABEL[stats.person]}（旁白里他 / 她 / 它 ${
    stats.personCounts.third
  } 次、我 ${stats.personCounts.first} 次）；高频词：${words || '（无明显）'}`
}

/**
 * 写作子智能体 / 审计 / 审读系统提示里的一节：「本书既有文风」。没有画像（书还没正文、还没巩固过）就不出这一节。
 * 放在作者的文风设置之后——只是参照，不覆盖作者设置。
 */
export function styleProfileBlock(bookId: string): string {
  const profile = store.getStyleProfile(bookId)
  if (!profile) return ''
  const lines = [
    `- 统计（${profile.stats.chapters} 章 · ${profile.stats.chars} 字）：${statsLine(profile.stats)}`
  ]
  if (profile.points.length)
    lines.push(...profile.points.map((p) => `- ${p.text}「${p.evidence}」`))
  return `\n## 本书既有文风（系统整理，供参照；与上面的文风设置冲突时以作者设置为准）\n${lines.join('\n')}\n`
}

/**
 * 刷新本书的文风画像：按本线有效章算统计 + 让模型看近几章节选提炼要点（原句核对不过就丢）。
 * 书还没有正文（不足 MIN_CHAPTERS 章有字）时返回 null、不动已有画像。调用方兜底（巩固任务里是一步）。
 */
export async function refreshStyleProfile(
  book: Book,
  lineId: string,
  signal?: AbortSignal
): Promise<StyleProfile | null> {
  const chapters = store.effectiveChapters(lineId)
  const withText = chapters.filter((c) => c.content.trim())
  if (withText.length < MIN_CHAPTERS) return null
  const stats = computeStyleStats(
    withText.map((c) => c.content),
    rosterNames(lineId)
  )
  const posOf = new Map(chapters.map((c, i) => [c.id, i + 1]))
  const sample = withText
    .slice(-SAMPLE_CHAPTERS)
    .map(
      (c) => `第${posOf.get(c.id)}章《${c.title}》：\n${c.content.trim().slice(0, SAMPLE_CHARS)}`
    )
    .join('\n\n')
  const res = await callJson<{ points?: unknown }>({
    slot: 'utility',
    system: PROFILE_SYSTEM,
    user: `《${book.title}》已写 ${withText.length} 章。统计：${statsLine(stats)}（共 ${stats.chars} 字）。

〔近几章正文节选〕
${sample}

提炼这本书的文风要点。`,
    jsonHint: PROFILE_JSON_HINT,
    maxTokens: 2000,
    signal
  })
  const points = parsePoints(res?.points, sample)
  const profile: StyleProfile = { version: 1, at: Date.now(), stats, points }
  store.saveStyleProfile(book.id, profile)
  console.log(
    `[style] 文风画像已刷新：${stats.chapters} 章 / ${stats.chars} 字，平均句长 ${stats.avgSentence}、对白 ${pct(
      stats.dialogueRatio
    )}、${PERSON_LABEL[stats.person]}；要点 ${points.length} 条`
  )
  return profile
}

/** 模型产出 → 核对过的要点：原句得在节选里（evidence.ts 规则），对不上的丢弃并留痕；至多 POINTS_MAX 条 */
function parsePoints(raw: unknown, sample: string): StyleProfile['points'] {
  if (!Array.isArray(raw)) return []
  const out: StyleProfile['points'] = []
  const dropped: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (out.length >= POINTS_MAX) break
    if (typeof item !== 'object' || item === null) continue
    const p = item as Record<string, unknown>
    const text = typeof p.text === 'string' ? p.text.trim().slice(0, POINT_TEXT_MAX) : ''
    const evidence = typeof p.evidence === 'string' ? p.evidence.trim() : ''
    if (!text || seen.has(text)) continue
    if (evidenceInText(evidence, sample) !== 'ok')
      dropped.push(`${text}（原句对不上节选：「${evidence.slice(0, POINT_EVIDENCE_MAX)}」）`)
    else {
      seen.add(text)
      out.push({ text, evidence: evidence.slice(0, POINT_EVIDENCE_MAX + 40) })
    }
  }
  if (dropped.length)
    console.warn(`[style] ${dropped.length} 条文风要点没过原句核对，丢弃：${dropped.join('；')}`)
  if (out.length < POINTS_MIN)
    console.warn(`[style] 文风要点只留下 ${out.length} 条（不足 ${POINTS_MIN} 条），画像以统计为主`)
  return out
}
