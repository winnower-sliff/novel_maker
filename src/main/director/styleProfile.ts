import type { AgentReport, Book, Chapter, StyleProfile, StyleStats } from '../../shared/types.js'
import { evidenceInText } from '../agent/evidence.js'
import { STOPWORDS } from '../searchIndex.js'
import * as store from '../store.js'
import { callJson } from './callJson.js'

/**
 * 文风画像（长期记忆阶段三）：每本书一份，回答「这本书写到现在的文风长什么样」，给写作子智能体与审读当参照。
 * 用户抱怨「风格不统一」——直写的导演每章只看作者的文风设置与一段范文，看不到自己前几章实际写成了什么样。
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
/** 审读里「风格」一节的身份行：与审读主调用分开，桩才能分别应答；失败也只是少这一节 */
const STYLE_REVIEW_ROLE = '你是文风审读员，只输出 JSON。'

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

// ── 审读的「风格」一节（阶段三 ⑤） ──────────────────────────────────────────

/** 偏离最多列几条、建议最多几条 */
const DEVIATION_MAX = 3
const STYLE_SUGGESTIONS_MAX = 2
/** 带给模型的本章正文上限 */
const REVIEW_CHARS = 12000
/** 前几章各带开头多少字（给模型看「之前写成了什么样」） */
const PREV_CHAPTERS = 3
const PREV_CHARS = 500
/** 字数偏离：超出目标字数的 ±20% 才提 */
const WORDS_TOLERANCE = 0.2
/**
 * 口癖：某个词本章用得远比其余章节密。常见叙事口癖词（忽然 / 一丝 / 微微……）门槛低些，
 * 其余词要么密得离谱、要么次数很多才算——场景词（码头、灯笼）在一场戏里反复出现是正常的，不是口癖。
 */
const TIC_WORDS = new Set(
  '忽然 突然 一丝 一抹 一缕 一股 微微 淡淡 缓缓 轻轻 深深 默默 静静 悄悄 渐渐 随即 顿时 瞬间 片刻 刹那 不由 不禁 似乎 仿佛 好像 隐约 依稀 竟然 居然 赫然 蓦然 蓦地 陡然 骤然 猛然 悚然 黯然 欣然 俨然 恍然 索性 干脆 依旧 仍然 仍旧 依然 不由得 忍不住 禁不住 下意识 本能 一丝丝 点了点头 摇了摇头 深吸一口气 苦笑 冷笑 苍白 沙哑 低吼 咆哮'.split(
    ' '
  )
)
/** 口癖最多列几个 */
const TIC_MAX = 3

const STYLE_REVIEW_JSON_HINT =
  '{"level":"good|warn|bad","overall":"一两句总评：本章与本书既有文风、作者文风设置的贴合程度","findings":[{"quote":"本章正文里连续的一句原话，逐字照抄","comment":"哪里偏离了、偏向什么样"}],"suggestions":["0-2 条可执行的修改建议"]}'

const STYLE_REVIEW_SYSTEM = `${STYLE_REVIEW_ROLE}
你是独立的审稿编辑，只检查一章正文与「这本书已有的文风」是否一致，只给建议、不改稿。
对照的依据依次是：作者的文风设置（最高）、本书既有文风画像（系统按已写正文统计与提炼）、前几章的开头。

## 铁律
- 只指出本章与对照依据明显不一致的地方：句式长短与节奏、叙述视角与距离、对白的密度与习惯、用词与意象、情绪表达方式、段落长短。
- 没有明显偏离就 level 写 good、findings 写 []，不要为了凑数挑毛病；作者设置里没有、画像里也看不出的「应当如何」不要臆造。
- findings 至多 ${DEVIATION_MAX} 条，每条 quote 是本章正文里能体现偏离的一句连续原话，逐字照抄（不改字、不改标点、不省略）——系统会核对，对不上的那条丢弃。
- comment 写清偏离了什么、偏向什么样，不复述剧情。
- suggestions 0-${STYLE_SUGGESTIONS_MAX} 条可执行的修改建议。`

export interface StyleReview {
  findings: AgentReport['findings']
  suggestions: string[]
}

/** 确定性指标：字数偏离目标、本章的高频口癖（与其余章节比）。不调模型 */
function styleMetrics(
  book: Book,
  lineId: string,
  chapter: Chapter,
  others: Chapter[]
): { level: 'good' | 'warn'; lines: string[] } {
  const lines: string[] = []
  let warn = false
  const words = chapter.content.replace(/\s/g, '').length
  if (book.targetWords > 0) {
    const ratio = words / book.targetWords
    const dev = Math.round((ratio - 1) * 100)
    if (Math.abs(ratio - 1) > WORDS_TOLERANCE) {
      warn = true
      lines.push(
        `本章 ${words} 字，目标 ${book.targetWords} 字，${dev > 0 ? '超出' : '少了'} ${Math.abs(dev)}%（建议在 ±20% 内）`
      )
    } else lines.push(`本章 ${words} 字，目标 ${book.targetWords} 字，在 ±20% 内`)
  }
  const names = rosterNames(lineId)
  const mine = wordFreq(chapter.content, names)
  const restFreq = wordFreq(others.map((c) => c.content).join('\n'), names)
  const restChars = others.reduce((n, c) => n + charCount(c.content), 0)
  const mineChars = charCount(chapter.content)
  const positive = new Set(book.positiveWords.map((w) => w.trim()))
  const tics = [...mine]
    .filter(([w]) => !positive.has(w))
    .map(([w, count]) => {
      const here = (count * 10000) / Math.max(mineChars, 1)
      const there = ((restFreq.get(w) ?? 0) * 10000) / Math.max(restChars, 1)
      return { w, count, here, there }
    })
    .filter((t) =>
      TIC_WORDS.has(t.w)
        ? t.count >= 4 && t.here >= 20 && t.here >= 3 * t.there
        : t.count >= 6 && t.here >= 40 && t.here >= 3 * t.there
    )
    .sort((a, b) => b.count - a.count)
    .slice(0, TIC_MAX)
  if (tics.length) {
    warn = true
    lines.push(
      `高频口癖：${tics
        .map(
          (t) =>
            `「${t.w}」${t.count} 次（每万字 ${Math.round(t.here)} 次${restChars ? `，其余章节平均 ${Math.round(t.there)} 次` : ''}）`
        )
        .join('、')}`
    )
  }
  return { level: warn ? 'warn' : 'good', lines }
}

/**
 * 审读报告的「风格」一节：本章与文风画像 / 前几章 / 作者文风设置的偏离（模型给，引句逐条核对本章正文，
 * 对不上就丢）+ 确定性指标（字数偏离目标、高频口癖）。只给建议、不改稿。模型这一步失败只记日志、少模型那部分，
 * 确定性指标照出——不让审读因为风格一节失败。
 */
export async function reviewStyle(
  book: Book,
  lineId: string,
  chapter: Chapter,
  signal?: AbortSignal
): Promise<StyleReview> {
  const findings: StyleReview['findings'] = []
  const suggestions: string[] = []
  try {
    const chapters = store.effectiveChapters(lineId)
    const at = chapters.findIndex((c) => c.id === chapter.id)
    const prev = (at > 0 ? chapters.slice(Math.max(0, at - PREV_CHAPTERS), at) : []).map(
      (c) =>
        `第${chapters.indexOf(c) + 1}章《${c.title}》：\n${c.content.trim().slice(0, PREV_CHARS)}`
    )
    const author = [
      book.styleName ? `文风：${book.styleName}` : '',
      book.styleNotes ? `风格要点：${book.styleNotes}` : '',
      book.styleSample.trim() ? `文风范例：${book.styleSample.trim().slice(0, 800)}` : ''
    ].filter(Boolean)
    const res = await callJson<{
      level?: unknown
      overall?: unknown
      findings?: unknown
      suggestions?: unknown
    }>({
      slot: 'utility',
      system: STYLE_REVIEW_SYSTEM,
      user: `〔作者的文风设置〕
${author.join('\n') || '（作者没有设置文风）'}
${styleProfileBlock(book.id)}
〔前几章开头〕（这本书之前写成的样子）
${prev.join('\n\n') || '（这是第一章，没有前文）'}

〔本章正文〕第${at + 1}章《${chapter.title}》
${chapter.content.trim().slice(0, REVIEW_CHARS)}

检查本章风格与以上依据的一致性。`,
      jsonHint: STYLE_REVIEW_JSON_HINT,
      maxTokens: 2000,
      signal
    })
    const raw = res
    const deviations: StyleReview['findings'] = []
    const dropped: string[] = []
    if (Array.isArray(raw.findings))
      for (const item of raw.findings) {
        if (deviations.length >= DEVIATION_MAX) break
        if (typeof item !== 'object' || item === null) continue
        const f = item as Record<string, unknown>
        const quote = typeof f.quote === 'string' ? f.quote.trim() : ''
        const comment =
          typeof f.comment === 'string' ? f.comment.trim().slice(0, POINT_TEXT_MAX) : ''
        if (!quote || !comment) continue
        const verdict = evidenceInText(quote, chapter.content)
        if (verdict !== 'ok')
          dropped.push(
            `${comment}（${verdict === 'too_short' ? '原句太短，不足 6 字' : '原句对不上本章正文'}：「${quote.slice(0, POINT_EVIDENCE_MAX)}」）`
          )
        else deviations.push({ dimension: '风格偏离', level: 'warn', quote, comment })
      }
    if (dropped.length)
      console.warn(
        `[style] 审读「风格」：${dropped.length} 条偏离没附上能核对的原句，未收录：${dropped.join('；')}`
      )
    const overall = typeof raw.overall === 'string' ? raw.overall.trim().slice(0, 200) : ''
    const level = raw.level === 'bad' ? 'bad' : 'warn'
    findings.push({
      dimension: '风格',
      level: deviations.length ? level : 'good',
      quote: '',
      comment:
        (overall || '模型没有给出风格总评。') +
        (deviations.length || !dropped.length
          ? ''
          : '（模型指出的偏离没附上能核对的本章原句，未收录。）')
    })
    findings.push(...deviations)
    if (Array.isArray(raw.suggestions))
      for (const s of raw.suggestions)
        if (typeof s === 'string' && s.trim() && suggestions.length < STYLE_SUGGESTIONS_MAX)
          suggestions.push(`风格：${s.trim().slice(0, POINT_TEXT_MAX)}`)
  } catch (err) {
    if (signal?.aborted) throw err
    const reason = err instanceof Error ? err.message : String(err)
    console.warn(`[style] 审读「风格」的模型检查没做成（不影响审读报告）：${reason}`)
    findings.push({
      dimension: '风格',
      level: 'good',
      quote: '',
      comment: `风格一致性的模型检查没做成（${reason.slice(0, 80)}），这次只有下面的确定性指标。`
    })
  }
  const others = store
    .effectiveChapters(lineId)
    .filter((c) => c.id !== chapter.id && c.content.trim())
  const metrics = styleMetrics(book, lineId, chapter, others)
  findings.push({
    dimension: '风格·指标',
    level: metrics.level,
    quote: '',
    comment: metrics.lines.join('；') || '本章没有可比的指标。'
  })
  return { findings, suggestions }
}
