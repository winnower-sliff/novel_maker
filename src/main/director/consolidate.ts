import type { Chapter } from '../../shared/types.js'
import { type EvidenceVerdict, evidenceInText, phraseInText } from '../agent/evidence.js'
import { dbEpoch } from '../db.js'
import * as store from '../store.js'
import { callJson } from './callJson.js'
import { replaceLiteral } from './steps.js'

/**
 * 纪要对照原文复核（长期记忆阶段三）：章节纪要是写作子智能体交稿时顺手写的，线上实锤过纪要里混进正文根本没有的
 * 用词（「灰袍」只在纪要里、正文写的是蓑衣）——纪要并进前情梗概、带进后续写作，就成了「遗忘」与「幻觉」的源头。
 * 这里用 utility 槽对照本章正文核对纪要，找出正文没有的名字 / 名词 / 数字 / 说法并改正。
 * - 改法是机械的：模型只给「纪要里的哪个词或短语 → 换成正文里的哪种说法」，服务端逐条核对
 *   （指认的确不在正文、替换的说法确在正文、依据原句确在正文——都用 evidence.ts 的同一套归一化），
 *   过了核对的才替换进去。不让模型整段重写纪要：重写出来的话没法核对，等于换一种方式信它。
 * - 只换词、不删内容（2026-12-03 线上实锤：整句被换成正文碎片「…安葬。推车。途中…」或整句被删，纪要改残）：
 *   指认与替换说法都限 2–12 / 1–12 字、指认不含句末标点，right 为空的删除项不采纳。
 * - 只改写 chapters.summary，正文一个字不动；改写前的旧纪要留痕在 archive_marks.summary_prev 与日志里。
 * - 纪要改过就通知前情梗概按新纪要更正（storyRecap 在加载时登记回调，两个模块不互相 import）。
 * - 调度照 archive.ts：入书后与取写作上下文后后台跑（每轮至多 20 章，新的先校），fire-and-forget、
 *   失败只记日志并冷却 60 秒、同线串行；调模型期间恢复过备份或这一章的纪要 / 正文变了就不写回。
 */

/** 一轮后台最多校对多少章：长书回填时分几轮，下一次取上下文时接着校 */
const MAX_STEPS = 20
/** 校对失败后的冷却：期间不再触发（模型故障时不反复白烧） */
const FAIL_COOLDOWN_MS = 60_000
/** 带给模型的正文上限（超长章截断；指认的词若出现在截掉的部分，服务端按全文核对时自然不采纳） */
const MAX_CHAPTER_CHARS = 12000
/** 单条指认里 wrong / right 的长度上限：纪要是几百字的摘要，出错的那一截不会太长 */
const FIX_MAX = 60
/**
 * 指认的「错处」与替换说法都只能是词或短语（不超过这个字数）。
 * 2026-12-03 线上实锤：整句指认被换成正文碎片（「…安葬。推车。途中…」）或被整句删掉，纪要改残。
 */
const FIX_PHRASE_MAX = 12
/** 含这些就是整句 / 整段，不是词或短语 */
const SENTENCE_PUNCT_RE = /[。！？；…\r\n]/
/** 一次最多采纳多少处 */
const FIXES_MAX = 12
/** 改写后的纪要上限（与写作子智能体交回执时的上限一致） */
const SUMMARY_MAX = 600
/** 日志留痕时引用原句的上限 */
const LOG_QUOTE_MAX = 120

/** 身份行：冒烟桩按它把后台校对调用路由到旁路应答，改这里要同步 scripts/smoke-m3-stub.mjs 等 */
const PROOFREAD_ROLE = '你是章纪要校对员，只输出 JSON。'

const PROOFREAD_JSON_HINT =
  '{"fixes":[{"wrong":"纪要里正文没有的说法（词或短语，不超过 12 字）","right":"正文里最短够用的说法（2–8 字的词或短语，不整句照搬）","evidence":"正文里连续的一句原话"}]}'

const PROOFREAD_SYSTEM = `${PROOFREAD_ROLE}
你核对一部小说的「章节纪要」：纪要是写手写完正文后顺手写的摘要，常混进正文里根本没有的用词——人名、称呼、地名、物件、数字写错，
或者写了正文里没发生的事。这些错误会并进前情梗概、带进后续写作。你的任务是把它们找出来并给出改正。

## 铁律
- 只依据本章正文。正文里没有的，就是纪要错了；正文里有的写法才算对。
- 只挑正文里确实对不上的：名字 / 称呼 / 地名 / 物件 / 数字 / 身份 / 动作或结果写错。
- 只换词、不删内容：纪要里正文没发生的事不要指认（删句会让纪要残缺），拿不准的不列。
- 不改文风、不润色、不补充正文里有而纪要没写的内容——纪要短不是错。
- fixes 每一条：
  - wrong：纪要里出错的那一截，逐字照抄纪要，**只指认词或短语（2–12 字）**，不含句号、问号、感叹号、分号、省略号——整句 / 整段不接受。要选到正文里确实找不到的程度（太短的字样正文里到处都有，不算错）。
  - right：改正后的说法，必须是正文里逐字出现的字样（照抄正文，不改字），1–12 字；取正文里**最短够用**的那一截——通常是一个词或短语（2–8 字，如「灰袍」→「青衫」），不要整句照搬：right 会原样替换进纪要的同一位置，整句会让纪要不通顺。**不给删除项**：没有可换的词就不要列这一条，right 不能是空串。
  - evidence：正文里能证明该改法的一句连续原话，逐字照抄（不省略、不改标点）。
- 系统会逐条核对：wrong 得确实不在正文里、right 得确实在正文里、evidence 得是正文原话，对不上的那条不采纳。拿不准的不列。
- 纪要没有问题时 fixes 写 []。`

interface ProofreadJson {
  fixes?: unknown
}

/** 核对通过的一处指认 */
interface Fix {
  wrong: string
  right: string
  evidence: string
}

// ── 进程内调度（同线串行） ────────────────────────────────────────────────────

const active = new Set<string>()
const inflight = new Map<string, Promise<void>>()
const failedAt = new Map<string, number>()

let correctedSink: (chapterId: string) => void = () => {}

/**
 * 登记「纪要被改写了」的回调（前情梗概要按新纪要更正）。由 storyRecap.ts 在加载时登记——
 * 它也要在本模块重写纪要后通知这里，两个模块互相 import 会成环，所以这边只留一个登记口。
 */
export function onSummaryCorrected(sink: (chapterId: string) => void): void {
  correctedSink = sink
}

/** 新章入书后 / 取写作上下文后调用：把本线还没校对过（或纪要改过）的章补上校对。后台执行，失败只记日志 */
export function scheduleSummaryProofread(lineId: string): void {
  if (active.has(lineId)) return
  if (Date.now() - (failedAt.get(lineId) ?? 0) < FAIL_COOLDOWN_MS) return
  active.add(lineId)
  const p = run(lineId)
    .catch(() => {})
    .finally(() => {
      active.delete(lineId)
      inflight.delete(lineId)
    })
  inflight.set(lineId, p)
}

/**
 * 等在跑的校对结束（冒烟、巩固任务与收尾用）。给 lineId 只等那一条线；timeoutMs > 0 时最多等这么久
 * （巩固任务等着用校对后的纪要重建梗概，但不能让审计任务无限期等后台回填）。
 */
export function summaryProofreadSettled(lineId?: string, timeoutMs = 0): Promise<void> {
  const pending = (lineId ? [inflight.get(lineId)] : [...inflight.values()]).filter(
    (p): p is Promise<void> => Boolean(p)
  )
  if (!pending.length) return Promise.resolve()
  const all = Promise.all(pending).then(() => undefined)
  if (timeoutMs <= 0) return all
  // 计时器在等完后清掉：不然它会吊着进程的事件循环，直到超时才肯退出（冒烟脚本就是这样白等 45 秒）
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeoutMs)
    all.then(() => {
      clearTimeout(timer)
      resolve()
    })
  })
}

async function run(lineId: string): Promise<void> {
  try {
    for (let step = 0; step < MAX_STEPS; step++) {
      if (!store.getLine(lineId)) return
      const chapters = store.effectiveChapters(lineId)
      const todo = store.unproofreadChapters(chapters)
      if (!todo.length) return
      // 新的先校：最新几章的纪要马上要并进前情梗概，长书回填时不必等全书校完
      const chapter = todo[todo.length - 1]
      if (!chapter) return
      const pos = chapters.findIndex((c) => c.id === chapter.id) + 1
      // 还没有纪要（没走交稿工具入书的章）：没东西可核，记一笔即可，免得每轮都捞到它
      if (!chapter.summary.trim()) {
        store.markSummaryProofread(chapter.id, store.contentHash(chapter.summary))
        continue
      }
      const epoch = dbEpoch()
      await proofread(chapter, pos, epoch)
      // 调模型期间恢复过备份（库被换掉）：后面的步骤都基于旧库，整轮作罢
      if (epoch !== dbEpoch()) return
    }
    console.warn(
      `[consolidate] 本轮校对了 ${MAX_STEPS} 章仍未追平，下一次取写作上下文时继续（line=${lineId.slice(0, 8)}）`
    )
  } catch (err) {
    failedAt.set(lineId, Date.now())
    console.warn(
      `[consolidate] 纪要校对失败，${FAIL_COOLDOWN_MS / 1000} 秒后再试（line=${lineId.slice(0, 8)}）：${
        err instanceof Error ? err.message : String(err)
      }`
    )
  }
}

function chapterText(chapter: Chapter): string {
  return chapter.content.length > MAX_CHAPTER_CHARS
    ? `${chapter.content.slice(0, MAX_CHAPTER_CHARS)}…（正文过长，已截断）`
    : chapter.content
}

function str(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : ''
}

/** 核对没过的原因（写进日志，排障时一眼看出是模型指认错了还是依据抄错了） */
function reasonOf(verdict: EvidenceVerdict): string {
  return verdict === 'too_short' ? '原句太短，不足 6 字' : '原句对不上正文'
}

function quote(text: string): string {
  return text.length > LOG_QUOTE_MAX ? `${text.slice(0, LOG_QUOTE_MAX)}…` : text
}

/**
 * 模型产出 → 核对通过的指认。只做字符串核对，不读含义：
 * wrong 得是纪要里的词或短语（2–12 字、不含句末标点）且确不在正文里；right 得是正文里 1–12 字的词或短语，不许为空（不删内容）；
 * evidence 得是正文原句。对不上的一条不采纳并留痕。
 */
function parseFixes(
  raw: unknown,
  summary: string,
  content: string,
  pos: number
): { fixes: Fix[]; dropped: number } {
  const list = (raw as ProofreadJson | null)?.fixes
  const fixes: Fix[] = []
  const dropped: string[] = []
  const seen = new Set<string>()
  if (Array.isArray(list))
    for (const item of list) {
      if (fixes.length >= FIXES_MAX) {
        console.warn(
          `[consolidate] 第 ${pos} 章模型给了 ${list.length} 处指认，只核对前 ${FIXES_MAX} 处`
        )
        break
      }
      if (typeof item !== 'object' || item === null) continue
      const f = item as Record<string, unknown>
      const wrong = str(f.wrong, FIX_MAX)
      const right = str(f.right, FIX_MAX)
      const evidence = typeof f.evidence === 'string' ? f.evidence.trim() : ''
      if (!wrong || wrong.length < 2 || seen.has(wrong)) continue
      // 线上实锤：整句指认被换成正文碎片、或整句被删，纪要改残——只接受词或短语的替换
      if (wrong.length > FIX_PHRASE_MAX || SENTENCE_PUNCT_RE.test(wrong))
        dropped.push(`「${quote(wrong)}」（整句 / 整段不接受，只换词或短语）`)
      else if (!summary.includes(wrong)) dropped.push(`「${wrong}」（纪要里找不到这个说法）`)
      else if (phraseInText(wrong, content)) dropped.push(`「${wrong}」（正文里其实有这个说法）`)
      else if (!right) dropped.push(`「${wrong}」（不允许删除）`)
      else if (right.length > FIX_PHRASE_MAX)
        dropped.push(
          `「${wrong}→${quote(right)}」（替换的说法超过 ${FIX_PHRASE_MAX} 字，只换词或短语）`
        )
      else if (!phraseInText(right, content))
        dropped.push(`「${wrong}→${right}」（替换的说法正文里没有）`)
      else {
        const verdict = evidenceInText(evidence, content)
        if (verdict !== 'ok')
          dropped.push(`「${wrong}」（${reasonOf(verdict)}，所引原句「${quote(evidence)}」）`)
        else {
          seen.add(wrong)
          fixes.push({ wrong, right, evidence })
        }
      }
    }
  if (dropped.length)
    console.warn(
      `[consolidate] 第 ${pos} 章有 ${dropped.length} 处指认没过核对，不采纳：${dropped.join('；')}`
    )
  return { fixes, dropped: dropped.length }
}

/**
 * 校对一章：核对通过的指认逐条替换进纪要；写回前再确认库没被换过、纪要与正文都没被别人动过
 * （调模型期间恢复过备份，后面的步骤都基于旧库：整轮作罢）。
 */
async function proofread(chapter: Chapter, pos: number, epoch: number): Promise<void> {
  const res = await callJson<ProofreadJson>({
    slot: 'utility',
    system: PROOFREAD_SYSTEM,
    user: `〔章节纪要（待核对）〕\n${chapter.summary}\n\n第${pos}章《${chapter.title}》正文：\n${chapterText(chapter)}`,
    jsonHint: PROOFREAD_JSON_HINT,
    maxTokens: 1500
  })
  if (epoch !== dbEpoch()) return
  const { fixes, dropped } = parseFixes(res, chapter.summary, chapter.content, pos)
  // 逐条替换；前面的替换可能已经改掉了后面那条指认的原文，所以每条都看当下还命不命中
  let next = chapter.summary
  const applied: Fix[] = []
  for (const fix of fixes) {
    const r = replaceLiteral(next, fix.wrong, fix.right)
    if (r.hits) {
      next = r.next
      applied.push(fix)
    }
  }
  const cleaned = applied.length ? next.trim() : chapter.summary
  if (
    applied.length &&
    (!cleaned || cleaned.length > Math.max(SUMMARY_MAX, chapter.summary.length))
  ) {
    console.warn(
      `[consolidate] 第 ${pos} 章改写后的纪要${cleaned ? '过长' : '为空'}，不采纳，纪要保持原样`
    )
    applied.length = 0
  }
  // 调模型期间这一章的纪要被重写（改稿后）或正文又变了：这次结果对应旧的，不写回，下一轮按最新的重校
  const latest = store.getChapter(chapter.id)
  if (!latest || latest.summary !== chapter.summary || latest.content !== chapter.content) return
  if (!applied.length) {
    store.markSummaryProofread(chapter.id, store.contentHash(chapter.summary))
    console.log(
      `[consolidate] 第 ${pos} 章纪要核对无误${dropped ? `（${dropped} 处指认没过核对，未采纳）` : ''}（line=${chapter.lineId.slice(
        0,
        8
      )}）`
    )
    return
  }
  store.applySummaryProofread(chapter.id, cleaned, chapter.summary)
  console.log(
    `[consolidate] 第 ${pos} 章纪要对照原文改写 ${applied.length} 处（line=${chapter.lineId.slice(0, 8)}）`
  )
  console.log(`[consolidate]   旧纪要：${quote(chapter.summary)}`)
  console.log(`[consolidate]   新纪要：${quote(cleaned)}`)
  for (const f of applied)
    console.log(`[consolidate]   · 「${f.wrong}」→「${f.right}」｜依据「${quote(f.evidence)}」`)
  correctedSink(chapter.id)
}
