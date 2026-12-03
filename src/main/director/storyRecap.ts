import type { Chapter, MemoryBlock } from '../../shared/types.js'
import { dbEpoch } from '../db.js'
import * as store from '../store.js'
import { callJson } from './callJson.js'
import { onSummaryCorrected, scheduleSummaryProofread } from './consolidate.js'

/**
 * 前情梗概（长期记忆·合并式）：每条线一行 `running` 梗概，新章入书后把新章纪要并进去、原地更新，
 * 取代旧的「逐章单块压缩 + 保头截尾」。固定四段：主线脉络 / 伏笔状态（已埋、已回收）/ 人物关系 / 时间地点。
 * - 全部后台执行（fire-and-forget）：失败只记日志，绝不让写章任务失败。
 * - 同一条线同一时刻只跑一个合并循环；循环每一步重读库，合并期间新入书的章下一步自然带上。
 * - 旧的逐章压缩块（kind=legacy）不再新增，只在首次构建时当参考材料。
 * - 「第 N 章」一律指本线有效章序列里的位置；梗概覆盖到哪用章节 id 定位（分叉线里章序号从 1 重排，不能用序号当锚）。
 * - 纪要被系统对照原文更正过（阶段三，consolidate.ts）、或导演改稿时交了新纪要（2026-12-03，loop.ts 的 revise_chapter summary）：
 *   已并进梗概的章按新纪要更正，不重写纪要；巩固任务时还能整份重建（rebuildRunningRecap：全部纪要 + 事件时间线 → 新梗概，不合格保留旧的）。
 * - 导演还能直接改梗概（applyRecapPatch，patch_recap 工具）：字面替换、全部命中才写；合并循环在跑时排队到那一步结束后套用。
 */

/** 一批最多并多少章的纪要（补建长书时分批，免得一次喂太多压不好） */
const BATCH_CHAPTERS = 30
/** 梗概提示词里的目标长度（字，不计空白） */
const RECAP_SOFT_LIMIT = 1500
/** 落库硬上限（字，不计空白）：超过先让模型压一次，仍超则硬截 */
const RECAP_HARD_LIMIT = 2200
/** 旧压缩块首次合并时最多带入多少字 */
const LEGACY_REF_LIMIT = 6000
/** 最新一章结尾原文带入多少字（核对当前时间、地点、在场人物用） */
const TAIL_CHARS = 400
/** 单章纪要每条最多带入多少字 */
const SUMMARY_LIMIT = 400
/** 连续合并的步数上限（防模型产出不推进时死循环；千章的书也够） */
const MAX_STEPS = 40
/** 合并失败后的冷却：期间不再触发（模型故障时不反复白烧） */
const FAIL_COOLDOWN_MS = 60_000

/** 桩按这行身份识别后台调用（scripts/smoke-m3-stub.mjs 的旁路路由，改这里要同步改桩） */
const RECAP_ROLE = '你是前情梗概维护员，只输出 JSON。'
const SUMMARY_ROLE = '你是章纪要维护员，只输出 JSON。'
/**
 * 占位写成一句说明而不是「本章纪要」四个字：模型会把提示里的字段名当正文回显，
 * 线上纪要开头普遍带「本章纪要：」。落库前再由 SUMMARY_ECHO_RE 剥一层保险。
 */
const SUMMARY_JSON_HINT = '{"summary":"（本章纪要正文，150-250 字）"}'
const SUMMARY_ECHO_RE =
  /^(?:[（(]本章纪要正文[，,]\s*150-250\s*字[）)]\s*[:：]?|(?:本章纪要正文|本章纪要|纪要)\s*[:：])\s*/
/** 整份重建的身份行（巩固任务）：与日常合并分开，桩才能分别应答 */
const REBUILD_ROLE = '你是前情梗概重建员，只输出 JSON。'

/** 整份重建时：最近这些章的纪要多带些字，更早的只带一句 */
const REBUILD_RECENT = 30
const REBUILD_SUMMARY_RECENT = 200
const REBUILD_SUMMARY_OLD = 80
/** 全部纪要 / 事件时间线各带入多少字（超了先砍更早的纪要、再砍更早的事件，最近的留下） */
const REBUILD_SUMMARIES_MAX = 18000
const REBUILD_EVENTS_MAX = 6000
/** 重建结果比旧梗概短过这个比例就不采纳：多半是模型偷懒只写了个骨架，换了反而更糟 */
const REBUILD_MIN_RATIO = 0.5

const RECAP_JSON_HINT =
  '{"plot":"主线脉络","foreshadowsOpen":"已埋未回收的伏笔","foreshadowsResolved":"已回收的伏笔","relations":"人物关系","timePlace":"时间地点"}'

interface RecapJson {
  plot?: string
  foreshadowsOpen?: string
  foreshadowsResolved?: string
  relations?: string
  timePlace?: string
}

/** pos = 在本线有效章序列里的序号（从 1 起） */
type ChapterAt = Chapter & { pos: number }

interface RecapWork {
  lineId: string
  /** 开算时本线被安排整份重建的次数（见 rebuilds） */
  rebuilds: number
  /** 现有梗概；null = 首次构建 */
  running: MemoryBlock | null
  /** 参考材料：旧的逐章压缩块，或锚点已失效的旧梗概 */
  reference: string
  /** 本次要并入的新章 */
  fresh: ChapterAt[]
  /** 已并入过、但正文改了，要按新纪要更正梗概的章（纪要要先按新正文重写） */
  revised: ChapterAt[]
  /** 已并入过、纪要被系统对照原文更正的章：按新纪要更正梗概，不重写纪要 */
  corrected: ChapterAt[]
  /** 这批章里正文改过、纪要要先按新正文重写的 */
  resummarize: ChapterAt[]
  chapters: ChapterAt[]
  /** 这一步做完后梗概覆盖到的章 */
  covers: { id: string; pos: number }
}

function textLen(text: string): number {
  return text.replace(/\s/g, '').length
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…（截断）`
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

/** 模型输出的四段拼成入库文本；五段全空视为无效产出 */
function renderRecap(raw: unknown): string | null {
  const r = (raw ?? {}) as Record<string, unknown>
  const plot = str(r.plot)
  const open = str(r.foreshadowsOpen)
  const resolved = str(r.foreshadowsResolved)
  const relations = str(r.relations)
  const timePlace = str(r.timePlace)
  if (!plot && !open && !resolved && !relations && !timePlace) return null
  return [
    '【主线脉络】',
    plot || '（暂无）',
    '【伏笔状态】',
    `已埋：${open || '（暂无）'}`,
    `已回收：${resolved || '（尚无）'}`,
    '【人物关系】',
    relations || '（暂无）',
    '【时间地点】',
    timePlace || '（暂无）'
  ].join('\n')
}

// ── 进程内调度（同线串行；改稿待重并的章先记在这里） ──────────────────────────

const active = new Set<string>()
const inflight = new Map<string, Promise<void>>()
const pendingRevisions = new Map<string, Set<string>>()
/** 纪要被系统对照原文更正 / 导演交了新纪要的章（consolidate.ts 经 onSummaryCorrected 登记、loop.ts 经 noteRevisedChapter）：已并进梗概的要按新纪要更正 */
const pendingCorrections = new Map<string, Set<string>>()
/**
 * 导演直接修改前情梗概的排队（applyRecapPatch）：这条线的合并 / 重建正拿着开算时的旧梗概，
 * 这时写进去会被整份覆盖——先记在这里，那一步落库后、下一步开算前套用
 */
const pendingPatches = new Map<string, Array<{ edits: RecapPatch[]; epoch: number }>>()
const failedAt = new Map<string, number>()
/** 每条线被安排整份重建的次数：合并拿开算时的数对照，对不上说明这步并的是改稿前的旧材料，不写回 */
const rebuilds = new Map<string, number>()

/** 新章入书后调用：把新章纪要并进本线的前情梗概（后台执行，失败只记日志） */
export function scheduleStoryRecap(lineId: string): void {
  if (active.has(lineId)) return // 在跑的循环每一步都重读库，这次的新内容下一步自然带上
  if (Date.now() - (failedAt.get(lineId) ?? 0) < FAIL_COOLDOWN_MS) return
  active.add(lineId)
  const p = run(lineId)
    .catch(() => {})
    .finally(() => {
      active.delete(lineId)
      inflight.delete(lineId)
      // 合并中途失败 / 作废时排队的导演修改还没套：梗概仍是旧原文，现在补上（正常路径在每一步结束后已套过，这里是空的）
      flushPatches(lineId)
    })
  inflight.set(lineId, p)
}

/**
 * 改稿成功后调用：后台按新正文重写该章纪要，并把梗概里涉及本章的说法更正。
 * summaryFresh = 导演改稿时交了新纪要（revise_chapter 的 summary，已直接落库）：不让 summarizeChapter 覆盖它，
 * 只按新纪要更正梗概（与系统校对同一条路）。
 */
export function noteRevisedChapter(chapterId: string, opts: { summaryFresh?: boolean } = {}): void {
  const chapter = store.getChapter(chapterId)
  if (!chapter) return
  if (opts.summaryFresh === true) {
    noteSummaryCorrected(chapterId)
    return
  }
  const set = pendingRevisions.get(chapter.lineId) ?? new Set<string>()
  set.add(chapterId)
  pendingRevisions.set(chapter.lineId, set)
  scheduleStoryRecap(chapter.lineId)
  invalidateInherited(chapter, true)
}

/**
 * 纪要被系统对照原文更正后调用（consolidate.ts 登记）：已并进梗概的章按新纪要更正，不重写纪要——它刚改好；
 * 还没并进去的章下一步合并自然用新纪要。子线也继承的章，那些线的梗概里是更正前的旧说法，同样安排重建。
 */
export function noteSummaryCorrected(chapterId: string): void {
  const chapter = store.getChapter(chapterId)
  if (!chapter) return
  const set = pendingCorrections.get(chapter.lineId) ?? new Set<string>()
  set.add(chapterId)
  pendingCorrections.set(chapter.lineId, set)
  scheduleStoryRecap(chapter.lineId)
  invalidateInherited(chapter, false)
}

/**
 * 改到（或更正了）子线也继承的章（在它的分叉点之前）：那些线的前情梗概里还是旧情节 / 旧说法——删掉，
 * 下次进入那条线时由补建机制重建，不为没人看的线白烧模型。
 * resummarize（正文改了）：同时把这一章记进那些线的待重并清单——它们若在本线重写纪要之前就重建，会自己按新正文重写，不并进旧纪要；
 * 只是纪要更正时不记：那些线重建时直接用现成的新纪要。
 */
function invalidateInherited(chapter: Chapter, resummarize: boolean): void {
  const line = store.getLine(chapter.lineId)
  if (!line) return
  for (const other of store.listLines(line.bookId)) {
    if (other.id === chapter.lineId) continue
    if (!store.effectiveChapters(other.id).some((c) => c.id === chapter.id)) continue
    if (resummarize) {
      const set = pendingRevisions.get(other.id) ?? new Set<string>()
      set.add(chapter.id)
      pendingRevisions.set(other.id, set)
    }
    rebuilds.set(other.id, (rebuilds.get(other.id) ?? 0) + 1)
    store.deleteRunningMemory(other.id)
  }
}

onSummaryCorrected(noteSummaryCorrected)

// ── 导演直接修改前情梗概（patch_recap 工具） ─────────────────────────────────

export interface RecapPatch {
  /** 梗概原文里要改的那一截（字面精确匹配） */
  find: string
  /** 改后的文本；空串 = 删掉 */
  replace: string
}

export type RecapPatchResult =
  | { ok: true; queued: boolean; hits: number; content: string }
  | { ok: false; missing: string[] }

/**
 * 导演直接修改本线的前情梗概：对当前 running 梗概做字面替换（find 的全部出现都换），不改覆盖范围。
 * 全部命中才写——任一 find 不在梗概里整批不写，返回没命中的（missing）。
 * 这条线正有合并 / 重建在跑时先排队（queued）：那一步拿的是开算时的旧梗概，这时写进去会被它整份覆盖；
 * 等它落库后再套用，套用时未命中只记日志（flushPatches）——工具那边已经按当时的原文核对过、回过话了。
 */
export function applyRecapPatch(lineId: string, edits: RecapPatch[]): RecapPatchResult {
  if (active.has(lineId)) {
    const batches = pendingPatches.get(lineId) ?? []
    batches.push({ edits, epoch: dbEpoch() })
    pendingPatches.set(lineId, batches)
    return {
      ok: true,
      queued: true,
      hits: 0,
      content: store.getRunningMemory(lineId)?.content ?? ''
    }
  }
  const running = store.getRunningMemory(lineId)
  const missing = missingPatches(running, edits)
  if (!running || missing.length) return { ok: false, missing }
  const { content, hits } = patchRecap(running.content, edits)
  store.upsertRunningMemory({
    lineId,
    content,
    toOrder: running.toOrder,
    lastChapterId: running.lastChapterId
  })
  console.log(`[recap] 导演修改前情梗概：${hits} 处（line=${lineId.slice(0, 8)}）`)
  return { ok: true, queued: false, hits, content }
}

/** 这批修改里不在梗概原文里的 find（空 find 也算：split('') 会把全文拆成单字） */
function missingPatches(running: MemoryBlock | null, edits: RecapPatch[]): string[] {
  return edits.filter((e) => !e.find || !running?.content.includes(e.find)).map((e) => e.find)
}

/** 字面替换：edits 按顺序套用，前一条改完的文本再给后一条匹配 */
function patchRecap(content: string, edits: RecapPatch[]): { content: string; hits: number } {
  let next = content
  let hits = 0
  for (const e of edits) {
    const parts = next.split(e.find)
    hits += parts.length - 1
    next = parts.join(e.replace)
  }
  return { content: next, hits }
}

/**
 * 把排队的导演修改套到当前梗概上：每批仍要求全部命中，未命中的只记日志、不抛（工具那边已经回过话）；
 * 排队期间恢复过备份（库被换过）的批次不套——它是对着另一个库的梗概核对过的。
 */
function flushPatches(lineId: string): void {
  const batches = pendingPatches.get(lineId)
  if (!batches?.length) return
  pendingPatches.delete(lineId)
  try {
    const epoch = dbEpoch()
    for (const { edits, epoch: queuedAt } of batches) {
      if (queuedAt !== epoch) {
        console.warn('[recap] 导演修改前情梗概：排队期间库被换过，这批不套用')
        continue
      }
      const running = store.getRunningMemory(lineId)
      const missing = missingPatches(running, edits)
      if (!running || missing.length) {
        console.warn(
          `[recap] 导演修改前情梗概未命中（后台已改写）：${missing
            .map((f) => `「${clip(f, 40)}」`)
            .join('、')}${running ? '' : '（这条线已没有前情梗概）'}`
        )
        continue
      }
      const { content, hits } = patchRecap(running.content, edits)
      store.upsertRunningMemory({
        lineId,
        content,
        toOrder: running.toOrder,
        lastChapterId: running.lastChapterId
      })
      console.log(`[recap] 导演修改前情梗概：${hits} 处（line=${lineId.slice(0, 8)}）`)
    }
  } catch (err) {
    console.warn(
      `[recap] 导演修改前情梗概套用失败：${err instanceof Error ? err.message : String(err)}`
    )
  }
}

/** 等在跑的合并全部结束（冒烟与收尾用） */
export function storyRecapSettled(): Promise<void> {
  return Promise.all([...inflight.values()]).then(() => undefined)
}

async function run(lineId: string): Promise<void> {
  try {
    for (let steps = 1; ; steps++) {
      if (!store.getLine(lineId)) return
      const work = takeWork(lineId)
      if (!work) return
      if (steps > MAX_STEPS) {
        console.warn(
          `[recap] 连续合并超过 ${MAX_STEPS} 步仍未追平，先停下（line=${lineId.slice(0, 8)}）`
        )
        return
      }
      const epoch = dbEpoch()
      await runStep(work, epoch)
      // 调模型期间恢复过备份（库被换掉）：后面的步骤都基于旧库，整轮作罢
      if (epoch !== dbEpoch()) return
      // 合并期间排队的导演修改（patch_recap）：这一步已落库、下一步还没开算，现在套上去才不会被整份覆盖
      flushPatches(lineId)
    }
  } catch (err) {
    failedAt.set(lineId, Date.now())
    console.warn(
      `[recap] 前情梗概合并失败，${FAIL_COOLDOWN_MS / 1000} 秒后再试（line=${lineId.slice(0, 8)}）：${
        err instanceof Error ? err.message : String(err)
      }`
    )
  }
}

/** 算出这一步要并什么；没有要并的就返回 null（不调模型） */
function takeWork(lineId: string): RecapWork | null {
  const chapters: ChapterAt[] = store
    .effectiveChapters(lineId)
    .map((c, i) => ({ ...c, pos: i + 1 }))
  const running = store.getRunningMemory(lineId)
  // 锚点章不在本线有效章里（分叉点更早、章被删、恢复过备份）：这份梗概不再可信，整份重建，旧内容只当参考
  const anchorPos = running ? chapters.findIndex((c) => c.id === running.lastChapterId) : -1
  const trusted = running !== null && anchorPos >= 0
  const pending = pendingRevisions.get(lineId)
  // 章已经不在了的登记项顺手清掉；别的线继承来的改稿登记，原线已不再等着重写纪要（重写完或章已不在）
  // 的也清掉——本线直接用现成的新纪要，不重复调模型
  if (pending)
    for (const id of pending) {
      const own = store.getChapter(id)
      if (!own || !chapters.some((c) => c.id === id)) pending.delete(id)
      else if (own.lineId !== lineId && !pendingRevisions.get(own.lineId)?.has(id))
        pending.delete(id)
    }
  const isPending = (c: ChapterAt): boolean => Boolean(pending?.has(c.id))
  const corrections = pendingCorrections.get(lineId)
  // 登记项里的章已经不在了的顺手清掉
  if (corrections)
    for (const id of corrections) if (!chapters.some((c) => c.id === id)) corrections.delete(id)
  const isCorrected = (c: ChapterAt): boolean => Boolean(corrections?.has(c.id))

  const fresh = chapters.slice(anchorPos + 1, anchorPos + 1 + BATCH_CHAPTERS)
  // 已并入过 = 位置不晚于锚点章（anchorPos 是 0 起、pos 是 1 起）：最新一章被改稿是最常见的情形，不能漏
  const revised = trusted ? chapters.filter((c) => c.pos <= anchorPos + 1 && isPending(c)) : []
  const resummarize = fresh.filter(isPending)
  // 纪要被更正的章：已并进梗概的要让模型按新纪要更正；还没并的（在这批新章里）合并时自然用新纪要
  const corrected = trusted
    ? chapters.filter((c) => c.pos <= anchorPos + 1 && isCorrected(c) && !isPending(c))
    : []
  if (!fresh.length && !revised.length && !corrected.length) return null
  // 没有旧梗概可依托时，这批章至少得有一条纪要可并，否则没有材料
  if (!trusted && !fresh.some((c) => c.summary.trim() || isPending(c))) return null

  const lastFresh = fresh.at(-1)
  const covers = lastFresh
    ? { id: lastFresh.id, pos: lastFresh.pos }
    : { id: running?.lastChapterId ?? '', pos: running?.toOrder ?? 0 }

  let reference = ''
  if (running && !trusted) reference = running.content
  else if (!running)
    reference = clip(
      store
        .listMemories(lineId, 'legacy')
        .map((m) => `第${m.fromOrder}-${m.toOrder}章：${m.content}`)
        .join('\n'),
      LEGACY_REF_LIMIT
    )

  return {
    lineId,
    rebuilds: rebuilds.get(lineId) ?? 0,
    running: trusted ? running : null,
    reference,
    fresh,
    revised,
    corrected,
    resummarize,
    chapters,
    covers
  }
}

async function runStep(work: RecapWork, epoch: number): Promise<void> {
  for (const c of [...work.revised, ...work.resummarize]) await summarizeChapter(c, epoch)
  const res = await callJson<RecapJson>(mergeCall(work))
  const text = renderRecap(res)
  if (!text) throw new Error('模型没有产出有效的梗概')
  const content = await fitRecap(text)
  // 调模型期间章可能被删、线被删、恢复过备份：这批章已不在本线里，结果作废，下一步重算
  if (epoch !== dbEpoch() || !stillInLine(work.lineId, work.covers.id)) return
  // 调模型期间本线被安排整份重建（改到它也继承的章）：这步并的是改稿前的旧梗概 / 旧纪要，同样作废
  if ((rebuilds.get(work.lineId) ?? 0) !== work.rebuilds) return
  store.upsertRunningMemory({
    lineId: work.lineId,
    content,
    toOrder: work.covers.pos,
    lastChapterId: work.covers.id
  })
  const pending = pendingRevisions.get(work.lineId)
  for (const c of [...work.revised, ...work.resummarize]) pending?.delete(c.id)
  // 这一步并入 / 更正到的章，纪要的新版本已经在梗概里了；更靠后批次里的登记留着下一步用
  const corrections = pendingCorrections.get(work.lineId)
  for (const c of [...work.corrected, ...work.fresh]) corrections?.delete(c.id)
  console.log(
    `[recap] 前情梗概已更新：覆盖到第 ${work.covers.pos} 章，${textLen(content)} 字（line=${work.lineId.slice(0, 8)}）`
  )
}

function stillInLine(lineId: string, chapterId: string): boolean {
  try {
    return store.effectiveChapters(lineId).some((c) => c.id === chapterId)
  } catch {
    return false
  }
}

/** 按正文重写一章纪要（改稿后用）。调用期间正文又变了就按最新正文重来；库被换过（恢复备份）就不写 */
async function summarizeChapter(at: ChapterAt, epoch: number): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = store.getChapter(at.id)
    if (!current) return
    const res = await callJson<{ summary?: string }>({
      slot: 'utility',
      system: SUMMARY_ROLE,
      user: `第${at.pos}章《${current.title}》正文：
${clip(current.content, 12000)}

写本章纪要（150-250 字）：按顺序写清关键事件、人物状态或关系的变化、新埋或回收的伏笔、结尾停在什么局面。只写这一章正文里确实发生的事。`,
      jsonHint: SUMMARY_JSON_HINT,
      maxTokens: 1000
    })
    // 剥掉回显的「本章纪要：」前缀：纪要原样并进前情梗概，带着这四个字每章都多一句废话
    const summary = str(res?.summary).replace(SUMMARY_ECHO_RE, '')
    if (!summary) throw new Error(`第${at.pos}章没有产出纪要`)
    const latest = store.getChapter(at.id)
    if (!latest || epoch !== dbEpoch()) return
    if (latest.content !== current.content) continue
    store.updateChapterSummary(at.id, summary)
    at.summary = summary
    // 新纪要也是模型顺手写的：交给后台对照原文校对（consolidate.ts），过了核对的说法才并进梗概的更正
    scheduleSummaryProofread(at.lineId)
    return
  }
}

function mergeCall(work: RecapWork): {
  slot: 'utility'
  system: string
  user: string
  jsonHint: string
  maxTokens: number
} {
  const parts: string[] = ['把下面这批新章节的纪要并进「前情梗概」。']
  if (work.running) {
    // 有章的纪要变了（改稿 / 导演交的新纪要 / 系统校对）才提：旧梗概里涉及那些章的说法可能已被推翻
    const stale = work.revised.length || work.corrected.length
    parts.push(
      `〔现有前情梗概〕（已覆盖到第 ${work.running.toOrder} 章${
        stale ? '；可能含已被改稿推翻的旧说法，涉及下面这些章的条目以新纪要为准' : ''
      }）\n${work.running.content}`
    )
  }
  if (work.reference) {
    parts.push(
      `〔旧的前情摘要〕（零散、可能过时，只作参考；与下面的章节纪要冲突时以纪要为准）\n${work.reference}`
    )
  }
  if (work.fresh.length) {
    parts.push(
      `〔要并入的新章纪要〕\n${work.fresh
        .map(
          (c) =>
            `第${c.pos}章《${c.title}》：${c.summary.trim() ? clip(c.summary.trim(), SUMMARY_LIMIT) : '（无纪要）'}`
        )
        .join('\n')}`
    )
  }
  if (work.revised.length) {
    parts.push(
      `〔已改稿的章〕以下章的正文已被作者改过，以这里的新纪要为准；梗概里涉及本章的说法要按新纪要更正，被推翻的旧说法删掉：\n${work.revised
        .map((c) => `第${c.pos}章《${c.title}》：${clip(c.summary.trim(), SUMMARY_LIMIT)}`)
        .join('\n')}`
    )
  }
  if (work.corrected.length) {
    parts.push(
      `〔纪要已更新的章〕（导演改稿后交的新纪要 / 系统校对更正，以这里的新纪要为准）梗概里涉及本章的说法照新纪要改过来：被新纪要推翻的旧说法删掉；已废的伏笔从已埋里去掉、不要挪到已回收。\n${work.corrected
        .map((c) => `第${c.pos}章《${c.title}》：${clip(c.summary.trim(), SUMMARY_LIMIT)}`)
        .join('\n')}`
    )
  }
  const latest = work.chapters.at(-1)
  if (latest && latest.id === work.covers.id && latest.content.trim()) {
    parts.push(
      `〔最新一章结尾原文〕第${latest.pos}章《${latest.title}》（只用来核对当前的时间、地点、在场人物）\n…${latest.content.trimEnd().slice(-TAIL_CHARS)}`
    )
  }
  parts.push(
    `输出合并后的完整前情梗概（不是只写新增部分），合计不超过 ${RECAP_SOFT_LIMIT} 字。没有新信息的段落沿用现有内容。`
  )
  return {
    slot: 'utility',
    system: `${RECAP_ROLE}
你维护一部小说的「前情梗概」：新章节并进来时更新它，供主智能体和写作子智能体随时查阅。这是长期记忆，准确性第一。

## 铁律
- 只依据给定材料。材料里没有的，不写、不推测、不补细节、不编人名地名数字。
- 新内容并进来时改写对应条目：被新章推翻的旧说法删掉或改成现状。不要只在末尾追加，不要重复。
- 人名、地名、称呼、数字照材料原样。
- 固定四段，每段用紧凑的条目写（谁做了什么、导致什么）：
  - plot 主线脉络：到目前为止的故事主线，按因果顺序。
  - foreshadowsOpen 已埋未回收的伏笔：每条写「伏笔—现状」；本章新埋的进这里，本章回收的挪到 foreshadowsResolved。
  - foreshadowsResolved 已回收的伏笔：每条写「伏笔—怎么回收的」。
  - relations 人物关系：主要人物两两之间的现状（同盟、敌对、亲属、债务等）。
  - timePlace 时间地点：最新一章结尾时的时间、地点、在场人物与局面。`,
    user: parts.join('\n\n'),
    jsonHint: RECAP_JSON_HINT,
    maxTokens: 4000
  }
}

/** 落库前卡长度：超了先让模型压一次，仍超则硬截并记日志 */
async function fitRecap(text: string): Promise<string> {
  if (textLen(text) <= RECAP_HARD_LIMIT) return text
  try {
    const res = await callJson<RecapJson>({
      slot: 'utility',
      system: RECAP_ROLE,
      user: `下面这份前情梗概太长了（${textLen(text)} 字）。压缩到 ${RECAP_SOFT_LIMIT} 字以内：保留全部关键事实（主线因果、未回收与已回收的伏笔、人物关系现状、当前时间地点），删掉细节和重复，四段结构不变，不要添加任何原文没有的内容。

〔前情梗概〕
${text}`,
      jsonHint: RECAP_JSON_HINT,
      maxTokens: 3000
    })
    const condensed = renderRecap(res)
    if (condensed && textLen(condensed) < textLen(text)) text = condensed
  } catch (err) {
    console.warn(`[recap] 超长梗概压缩失败：${err instanceof Error ? err.message : String(err)}`)
  }
  if (textLen(text) > RECAP_HARD_LIMIT) {
    console.warn(`[recap] 压缩后仍超长（${textLen(text)} 字），硬截到约 ${RECAP_HARD_LIMIT} 字`)
    text = clip(text, RECAP_HARD_LIMIT)
  }
  return text
}

// ── 整份重建（巩固任务，阶段三） ──────────────────────────────────────────────

/** 重建的结果：ok=false 时 reason 说明为什么没做成 / 不合格，调用方保留旧梗概 */
export interface RecapRebuild {
  ok: boolean
  /** ok 时：新梗概的字数（不计空白）与覆盖到的章数 */
  chars: number
  covers: number
  /** ok 时：重建结果与旧梗概一字不差就没有换 */
  changed: boolean
  reason: string
}

/** 五段里至少这几段有内容才算一份完整的梗概（主线脉络必须有） */
function acceptableRecap(res: RecapJson): boolean {
  const filled = [
    res.plot,
    res.foreshadowsOpen,
    res.foreshadowsResolved,
    res.relations,
    res.timePlace
  ].filter((s) => str(s).length > 0).length
  return str(res.plot).length > 0 && filled >= 3
}

/** 全部章节纪要：最近的章多带些字、更早的只带一句；超限先砍更早的（第 1 章是故事的起点，总留着） */
function rebuildSummaries(chapters: ChapterAt[]): string {
  const lineOf = (c: ChapterAt): string => {
    const body = c.summary.trim()
    const limit =
      c.pos > chapters.length - REBUILD_RECENT ? REBUILD_SUMMARY_RECENT : REBUILD_SUMMARY_OLD
    return `第${c.pos}章《${c.title}》：${body ? clip(body, limit) : '（无纪要）'}`
  }
  const lines = chapters.map(lineOf)
  const keep = new Array<boolean>(lines.length).fill(true)
  let total = lines.reduce((n, l) => n + l.length, 0)
  const recentFrom = chapters.length - REBUILD_RECENT
  for (let i = 1; total > REBUILD_SUMMARIES_MAX && i < recentFrom; i++) {
    total -= lines[i]?.length ?? 0
    keep[i] = false
  }
  return lines.filter((_, i) => keep[i]).join('\n')
}

/** 事件时间线：从最新的事件往回装，装到上限为止（最近的留给写手最有用） */
function rebuildTimeline(chapters: ChapterAt[]): string {
  const recent = chapters.slice(-REBUILD_RECENT)
  const pos = new Map(recent.map((c) => [c.id, c.pos]))
  const lines = store.listEvents(recent.map((c) => c.id)).map((e) => {
    const kind =
      e.kind === 'relation'
        ? '关系变化'
        : e.kind === 'place'
          ? '地点转移'
          : e.kind === 'foreshadow'
            ? '伏笔'
            : '事件'
    return `第${pos.get(e.chapterId) ?? '?'}章〔${kind}〕${clip(e.description, 120)}${
      e.characters.length ? `（人物：${e.characters.join('、')}）` : ''
    }`
  })
  const out: string[] = []
  let used = 0
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i] ?? ''
    if (used + l.length > REBUILD_EVENTS_MAX) break
    out.unshift(l)
    used += l.length
  }
  return out.join('\n')
}

function rebuildCall(
  lineId: string,
  chapters: ChapterAt[]
): {
  slot: 'utility'
  system: string
  user: string
  jsonHint: string
  maxTokens: number
} {
  const running = store.getRunningMemory(lineId)
  return {
    slot: 'utility',
    system: `${REBUILD_ROLE}
你维护一部小说的「前情梗概」，供主智能体和写作子智能体随时查阅。这次不合并新章，而是把全书到目前为止的梗概整份重建一遍。这是长期记忆，准确性第一。

## 铁律
- 只依据给定材料：章节纪要与事件时间线。材料里没有的，不写、不推测、不补细节、不编人名地名数字。
- 事件时间线是系统按正文逐句核对过的；纪要与它冲突时以事件为准，旧的前情梗概只作参考。
- 人名、地名、称呼、数字照材料原样。
- 固定四段，每段用紧凑的条目写（谁做了什么、导致什么）：
  - plot 主线脉络：到目前为止的故事主线，按因果顺序，早期的事可以压成一两句。
  - foreshadowsOpen 已埋未回收的伏笔：每条写「伏笔—现状」。
  - foreshadowsResolved 已回收的伏笔：每条写「伏笔—怎么回收的」。
  - relations 人物关系：主要人物两两之间的现状（同盟、敌对、亲属、债务等）。
  - timePlace 时间地点：最新一章结尾时的时间、地点、在场人物与局面。`,
    user: `〔全部章节纪要〕（共 ${chapters.length} 章；纪要经系统对照原文校对过）
${rebuildSummaries(chapters)}

〔事件时间线〕（最近 ${Math.min(chapters.length, REBUILD_RECENT)} 章）
${rebuildTimeline(chapters)}${
  running
    ? `\n\n〔旧的前情梗概〕（只作参考，可能与纪要 / 事件有出入；以纪要和事件为准）\n${running.content}`
    : ''
}

输出重建后的完整前情梗概，合计不超过 ${RECAP_SOFT_LIMIT} 字。`,
    jsonHint: RECAP_JSON_HINT,
    maxTokens: 4000
  }
}

/**
 * 整份重建本线的前情梗概（巩固任务调用）：全部章节纪要 + 事件时间线 → 新梗概，盖到最新一章。
 * 重建失败、或产出不合格（空 / 结构残缺 / 比旧的短太多）就保留旧的。不抛错，结果看返回值。
 * 同线串行：先等在跑的合并循环收尾，重建期间挡住新的合并，结束后把被挡下的（新章 / 改稿登记）接着并掉。
 */
export async function rebuildRunningRecap(
  lineId: string,
  signal?: AbortSignal
): Promise<RecapRebuild> {
  for (let p = inflight.get(lineId); p; p = inflight.get(lineId)) await p
  if (!store.getLine(lineId))
    return { ok: false, chars: 0, covers: 0, changed: false, reason: '线已不存在' }
  const chapters = store.effectiveChapters(lineId).map((c, i) => ({ ...c, pos: i + 1 }))
  const last = chapters.at(-1)
  if (!last) return { ok: false, chars: 0, covers: 0, changed: false, reason: '还没有章节' }
  active.add(lineId)
  try {
    const epoch = dbEpoch()
    const rebuildsBefore = rebuilds.get(lineId) ?? 0
    const res = await callJson<RecapJson>({ ...rebuildCall(lineId, chapters), signal })
    const old = store.getRunningMemory(lineId)
    if (!acceptableRecap(res)) {
      console.warn('[recap] 前情梗概重建：模型产出不合格（空 / 结构残缺），保留原有的')
      return {
        ok: false,
        chars: 0,
        covers: 0,
        changed: false,
        reason: '模型产出不合格（空 / 结构残缺）'
      }
    }
    const content = await fitRecap(renderRecap(res) ?? '')
    if (old && textLen(content) * (1 / REBUILD_MIN_RATIO) < textLen(old.content)) {
      console.warn(
        `[recap] 前情梗概重建：新梗概只有 ${textLen(content)} 字、不足旧梗概的一半，像是只写了个骨架，保留原有的`
      )
      return { ok: false, chars: 0, covers: 0, changed: false, reason: '新梗概过于简略' }
    }
    // 调模型期间恢复过备份（库被换掉）、线被删、本线又被安排重建（改到它也继承的章）：结果作废
    if (epoch !== dbEpoch() || !store.getLine(lineId))
      return { ok: false, chars: 0, covers: 0, changed: false, reason: '期间库被换过或线已不在' }
    if ((rebuilds.get(lineId) ?? 0) !== rebuildsBefore)
      return {
        ok: false,
        chars: 0,
        covers: 0,
        changed: false,
        reason: '期间章节被改动，下次取写作上下文时重建'
      }
    const changed = !old || old.content !== content
    if (changed)
      store.upsertRunningMemory({ lineId, content, toOrder: last.pos, lastChapterId: last.id })
    // 重建用的就是各章现下的纪要：之前登记的「纪要已更正」都已经在梗概里了
    pendingCorrections.get(lineId)?.clear()
    console.log(
      `[recap] 前情梗概已整份重建：覆盖到第 ${last.pos} 章，${textLen(content)} 字${
        changed ? '' : '（与原有内容一致）'
      }（line=${lineId.slice(0, 8)}）`
    )
    return { ok: true, chars: textLen(content), covers: last.pos, changed, reason: '' }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    console.warn(`[recap] 前情梗概重建失败，保留原有的（line=${lineId.slice(0, 8)}）：${reason}`)
    return { ok: false, chars: 0, covers: 0, changed: false, reason }
  } finally {
    active.delete(lineId)
    // 重建期间排队的导演修改（patch_recap）：重建结果已落库（或保留了旧的），现在套上去
    flushPatches(lineId)
    // 重建期间被挡下的合并（新章 / 改稿 / 更正登记）现在接着做；没有待办就不会调模型
    scheduleStoryRecap(lineId)
  }
}
