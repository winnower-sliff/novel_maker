import type { Chapter, EventKind } from '../../shared/types.js'
import { evidenceInText } from '../agent/evidence.js'
import { dbEpoch } from '../db.js'
import * as store from '../store.js'
import { callJson } from './callJson.js'

/**
 * 全书档案·事件时间线（长期记忆阶段二）：每章入书后用 utility 槽按正文抽 3-8 条事件
 * （类型 / 涉及人物 / 地点 / 一句话描述 / 本章原句），顺带产出「谁因此得知了什么」追加进人物的已知清单。
 * - 全部后台执行（fire-and-forget）：失败只记日志并冷却，绝不让写章任务失败。
 * - 事件挂章节 id：分叉线共享祖先章的事件，不拷贝；「第 N 章」由读的一方按自己的有效章序列现算。
 * - 原句必须确在正文里（复用 evidence.ts 的归一化规则），对不上的整条丢弃——档案是参考材料，
 *   不许混进正文没写的事；它不自动改设定卡、人物状态或正文，作者保留最终决定权。
 * - 没抽过、或正文改过（指纹对不上）的章才抽；抽过且正文没变不重复调模型。
 */

/** 每章最多留几条事件（模型按要求给 3-8 条，校验后只会更少） */
const MAX_EVENTS = 8
/** 一轮后台最多抽多少章：千章的书回填时分几轮，下一次取上下文时接着抽 */
const MAX_STEPS = 60
/** 抽取失败后的冷却：期间不再触发（模型故障时不反复白烧） */
const FAIL_COOLDOWN_MS = 60_000
/** 带给模型的正文上限（超长章截断，尾部抽不到的事件由改稿重抽或人工补） */
const MAX_CHAPTER_CHARS = 12000
const DESC_MAX = 200
const FACT_MAX = 100
const PLACE_MAX = 40
const NAME_MAX = 20
const MAX_EVENT_CHARACTERS = 8

/** 身份行：冒烟桩按它把后台抽取调用路由到旁路应答，改这里要同步 scripts/smoke-m3-stub.mjs 等 */
const ARCHIVE_ROLE = '你是全书档案维护员，只输出 JSON。'

const ARCHIVE_JSON_HINT =
  '{"events":[{"type":"event|relation|place|foreshadow","characters":["人名"],"place":"地点","desc":"一句话描述","evidence":"本章原句","learned":[{"character":"人物表里的名字","fact":"得知了什么"}]}]}'

const ARCHIVE_SYSTEM = `${ARCHIVE_ROLE}
你维护一部小说的「事件时间线」：每写完一章，从中抽出本章发生的要紧事件，供主智能体和写作子智能体随时查阅，避免遗忘与前后矛盾。这是长期记忆，准确性第一。

## 铁律
- 只依据本章正文。正文里没有写的不抽、不推测、不补细节。
- evidence 必须是本章正文里连续的一句原话，逐字照抄（不要改字、不要改标点、不要省略中间）。系统会逐字核对，对不上的整条丢弃。
- 人名、地名、称呼照正文原样。
- 只抽对后续剧情有影响的事：关键行动与后果、人物关系的变化、地点转移、伏笔的埋设或回收、人物得知的重要信息。日常铺垫、心理描写、重复交代的不抽。
- 3-8 条，按正文先后排。
- type 四选一：event 发生的事 / relation 人物关系变化 / place 地点转移 / foreshadow 伏笔埋设或回收。

## learned（谁因此得知了什么）
- 只记正文明确写了某人「得知 / 发现 / 意识到 / 被告知」的信息，且是他此前不知道的。
- character 必须是人物表里的名字（原样）；人物表里没有的人不写进 learned，但可以作为事件的涉及人物。
- fact 一句话写「得知了什么」，站在这个人物的视角。`

// ── 进程内调度（同线串行） ────────────────────────────────────────────────────

const active = new Set<string>()
const inflight = new Map<string, Promise<void>>()
const failedAt = new Map<string, number>()

/**
 * 新章入书后 / 取写作上下文后调用：把本线还没抽过（或改过稿）的章补上事件。
 * 后台执行，失败只记日志；同一条线同一时刻只跑一个循环。
 */
export function scheduleEventExtraction(lineId: string): void {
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

/** 改稿成功后调用：这一章的事件与人物所知要按新正文重抽（正文指纹已对不上，调度后自然带上） */
export function noteRevisedForArchive(chapterId: string): void {
  const chapter = store.getChapter(chapterId)
  if (chapter) scheduleEventExtraction(chapter.lineId)
}

/** 等在跑的抽取全部结束（冒烟与收尾用） */
export function eventExtractionSettled(): Promise<void> {
  return Promise.all([...inflight.values()]).then(() => undefined)
}

/** 本线有效章序列里每章的「第 N 章」（各线章序号从 1 重排，只能现算） */
function positionsOf(lineId: string): Map<string, number> {
  return new Map(store.effectiveChapters(lineId).map((c, i) => [c.id, i + 1]))
}

/**
 * 人物已知清单的文本（给模型看的参考材料）：「第N章 得知…」，按故事顺序，只带最近 limit 条。
 * 不在本线有效章里的章带来的所知不列（分叉后的线各自演化）。
 */
export function knowledgeText(lineId: string, characterId: string, limit: number): string {
  const pos = positionsOf(lineId)
  const items = (store.listKnowledge([characterId]).get(characterId) ?? []).filter((k) =>
    pos.has(k.chapterId)
  )
  return items
    .slice(-limit)
    .map((k) => `第${pos.get(k.chapterId)}章 ${k.fact}`)
    .join('；')
}

async function run(lineId: string): Promise<void> {
  try {
    for (let step = 0; step < MAX_STEPS; step++) {
      if (!store.getLine(lineId)) return
      const chapters = store.effectiveChapters(lineId)
      const todo = store.unarchivedChapters(chapters)
      if (!todo.length) return
      // 新的先抽：最新几章的事件对写作最有用，长书回填时不必等全书抽完
      const chapter = todo[todo.length - 1]
      if (!chapter) return
      const pos = chapters.findIndex((c) => c.id === chapter.id) + 1
      const epoch = dbEpoch()
      const events = await extract(chapter, pos)
      // 调模型期间恢复过备份（库被换掉）：后面的步骤都基于旧库，整轮作罢
      if (epoch !== dbEpoch()) return
      // 抽取期间这一章又被改了或被删了：这次结果对应旧正文，不写回，下一轮按最新正文重抽
      const latest = store.getChapter(chapter.id)
      if (!latest || latest.content !== chapter.content) continue
      store.replaceChapterArchive(chapter.id, store.contentHash(chapter.content), events)
      console.log(
        `[archive] 事件时间线：第 ${pos} 章记下 ${events.length} 条事件（line=${lineId.slice(0, 8)}）`
      )
    }
    console.warn(
      `[archive] 本轮抽了 ${MAX_STEPS} 章仍未追平，下一次取写作上下文时继续（line=${lineId.slice(0, 8)}）`
    )
  } catch (err) {
    failedAt.set(lineId, Date.now())
    console.warn(
      `[archive] 事件抽取失败，${FAIL_COOLDOWN_MS / 1000} 秒后再试（line=${lineId.slice(0, 8)}）：${
        err instanceof Error ? err.message : String(err)
      }`
    )
  }
}

/** 含有这一章的全部线：事件挂章节共享，但「人物」挂线——各线的人物副本都要记下自己得知的事 */
function linesSharing(
  chapter: Chapter
): Array<{ lineId: string; characterId: string; name: string }> {
  const own = store.getLine(chapter.lineId)
  if (!own) return []
  const out: Array<{ lineId: string; characterId: string; name: string }> = []
  for (const line of store.listLines(own.bookId)) {
    if (!store.effectiveChapters(line.id).some((c) => c.id === chapter.id)) continue
    for (const c of store.listCharacters(line.id))
      out.push({ lineId: line.id, characterId: c.id, name: c.name })
  }
  return out
}

async function extract(chapter: Chapter, pos: number): Promise<store.EventInput[]> {
  const sharing = linesSharing(chapter)
  const roster = [...new Set(sharing.map((c) => c.name))]
  const res = await callJson<ArchiveJson>({
    slot: 'utility',
    system: ARCHIVE_SYSTEM,
    user: `〔人物表〕${roster.join('、') || '（暂无）'}

第${pos}章《${chapter.title}》正文：
${chapter.content.length > MAX_CHAPTER_CHARS ? `${chapter.content.slice(0, MAX_CHAPTER_CHARS)}…（正文过长，已截断）` : chapter.content}

抽出本章的事件。`,
    jsonHint: ARCHIVE_JSON_HINT,
    maxTokens: 2500
  })
  return parseEvents(res, chapter.content, roster, pos).map((e) => {
    const { learnedNames, ...rest } = e
    // 同名人物在各线各有一个副本：每条线里的他都得知了这件事
    const learned = learnedNames.flatMap((l) =>
      sharing
        .filter((c) => c.name === l.name)
        .map((c) => ({ characterId: c.characterId, fact: l.fact }))
    )
    return { ...rest, learned }
  })
}

// ── 解析与校验 ────────────────────────────────────────────────────────────────

interface ArchiveJson {
  events?: unknown
}

/** 校验通过的一条事件；「得知」此时还只认名字，落库前再按线解析成人物 id */
interface ParsedEvent extends Omit<store.EventInput, 'learned'> {
  learnedNames: Array<{ name: string; fact: string }>
}

function str(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : ''
}

function kindOf(v: unknown): EventKind {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : ''
  if (s === 'relation' || s.includes('关系')) return 'relation'
  if (s === 'place' || s.includes('地点')) return 'place'
  if (s === 'foreshadow' || s.includes('伏笔')) return 'foreshadow'
  return 'event'
}

/**
 * 模型产出 → 可落库的事件：原句对不上正文的整条丢弃；人物表里查无此人的「得知」不记。
 * 只做字符串核对，不读设定含义——目的是挡住「正文里没写的事」混进长期记忆。
 */
export function parseEvents(
  raw: unknown,
  content: string,
  roster: string[],
  pos: number
): ParsedEvent[] {
  const list = (raw as { events?: unknown } | null)?.events
  const rosterSet = new Set(roster)
  const out: ParsedEvent[] = []
  let dropped = 0
  if (Array.isArray(list))
    for (const item of list) {
      if (out.length >= MAX_EVENTS) break
      if (typeof item !== 'object' || item === null) continue
      const e = item as Record<string, unknown>
      const description = str(e.desc ?? e.description, DESC_MAX)
      const evidence = typeof e.evidence === 'string' ? e.evidence.trim() : ''
      if (!description || evidenceInText(evidence, content) !== 'ok') {
        dropped += 1
        continue
      }
      const learnedNames: ParsedEvent['learnedNames'] = []
      if (Array.isArray(e.learned))
        for (const l of e.learned) {
          if (typeof l !== 'object' || l === null) continue
          const name = str((l as { character?: unknown }).character, NAME_MAX)
          const fact = str((l as { fact?: unknown }).fact, FACT_MAX)
          if (name && fact && rosterSet.has(name)) learnedNames.push({ name, fact })
        }
      out.push({
        kind: kindOf(e.type ?? e.kind),
        characters: [
          ...new Set(
            (Array.isArray(e.characters) ? e.characters : [])
              .map((c) => str(c, NAME_MAX))
              .filter(Boolean)
          )
        ].slice(0, MAX_EVENT_CHARACTERS),
        place: str(e.place, PLACE_MAX),
        description,
        evidence,
        learnedNames
      })
    }
  if (dropped) console.warn(`[archive] 第 ${pos} 章有 ${dropped} 条事件的原句对不上正文，已丢弃`)
  return out
}
