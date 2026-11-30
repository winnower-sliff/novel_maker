import type { Chapter, Character, EventKind } from '../../shared/types.js'
import { type EvidenceVerdict, evidenceInText } from '../agent/evidence.js'
import { dbEpoch } from '../db.js'
import * as store from '../store.js'
import { callJson } from './callJson.js'

/**
 * 全书档案·事件时间线（长期记忆阶段二）：每章入书后用 utility 槽按正文抽 3-10 条事件
 * （类型 / 涉及人物 / 地点 / 一句话描述 / 本章原句），同一次产出「谁因此得知了什么」（追加进人物的已知清单）
 * 与「本章对人物用了什么称呼」（积累成人物别称，供检索与写作简报认人）。
 * - 全部后台执行（fire-and-forget）：失败只记日志并冷却，绝不让写章任务失败。
 * - 事件挂章节 id：分叉线共享祖先章的事件，不拷贝；「第 N 章」由读的一方按自己的有效章序列现算。
 * - 原句必须确在正文里（复用 evidence.ts 的归一化规则），对不上的整条丢弃——档案是参考材料，
 *   不许混进正文没写的事；它不自动改设定卡、人物状态或正文，作者保留最终决定权。
 *   被丢弃的留痕进日志（描述 + 所引原句 + 原因），否则排障时只知道「丢了几条」。
 * - 已知清单是必答项：真实模型抽查里同一章重放有两次为空、漏掉「得知对方姓名」这类关键信息——
 *   整章一条都没抽到而本章出场的人物不少于两人时，再补问一次只问「谁得知了什么」（最多一次，仍为空只记日志）。
 * - 别称必须是本章正文里逐字出现的字样（服务端核对），只增不删。
 * - 没抽过、或正文改过（指纹对不上）的章才抽；抽过且正文没变不重复调模型。
 */

/** 每章最多留几条事件（模型按要求给 3-10 条，校验后只会更少） */
const MAX_EVENTS = 10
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
/** 别称的长度范围：单字（她 / 老）拿去匹配满篇都是，过长的多半是把半句话当成了称呼 */
const ALIAS_MIN = 2
const ALIAS_MAX = 12
/** 日志留痕时引用原句的上限 */
const LOG_QUOTE_MAX = 120

/** 身份行：冒烟桩按它把后台抽取调用路由到旁路应答，改这里要同步 scripts/smoke-m3-stub.mjs 等 */
const ARCHIVE_ROLE = '你是全书档案维护员，只输出 JSON。'
/** 已知清单补问的身份行：与抽取分开，桩才能分别应答 */
const KNOWLEDGE_ROLE = '你是人物所知记录员，只输出 JSON。'

const ARCHIVE_JSON_HINT =
  '{"events":[{"type":"event|relation|place|foreshadow","characters":["人名"],"place":"地点","desc":"一句话描述","evidence":"本章原句","learned":[{"character":"人物表里的名字","fact":"得知了什么"}]}],"aliases":[{"character":"人物表里的名字","alias":"本章正文里对他的称呼"}]}'

/** 人物表与已知清单的共通纪律（两次调用的提示词共用，免得两处写着写着不一样） */
const LEARNED_RULES = `- 必须记下来的：得知对方的姓名、身份或来历（如「沈青梧得知对方叫裴渡」）；得知秘密、真相、计划、交易；发现线索或物件的异样；看清某人的真面目；收到消息、命令或承诺。
- 不记的：人物早在前文就知道的事；只是「看见某人在场」「听到某人说了一句」却没有任何新信息的；读者知道但人物并不知道的事。
- character 必须是人物表里的名字（原样）；人物表里没有的人不写进 learned，但可以作为事件的涉及人物。
- fact 一句话写「得知了什么」，站在这个人物的视角（写「对方名叫裴渡」，不写「沈青梧得知对方名叫裴渡」）。`

const ARCHIVE_SYSTEM = `${ARCHIVE_ROLE}
你维护一部小说的「事件时间线」：每写完一章，从中抽出本章发生的要紧事件，供主智能体和写作子智能体随时查阅，避免遗忘与前后矛盾。这是长期记忆，准确性第一。

## 铁律
- 只依据本章正文。正文里没有写的不抽、不推测、不补细节。
- evidence 必须是本章正文里连续的一句原话，逐字照抄（不要改字、不要改标点、不要省略中间）。系统会逐字核对，对不上的整条丢弃。
- 人名、地名、称呼照正文原样。
- 3-10 条，按正文先后排。
- type 四选一：event 发生的事 / relation 人物关系变化 / place 地点转移 / foreshadow 伏笔埋设或回收。

## 必记的类别（漏了，后续写作就会前后矛盾）
- 关键行动与后果：谁做了什么、导致了什么。
- 新出场的人物，哪怕还没有名字（「乌篷船上的人影」「戴斗笠的老者」）也要记一条，描述里写清他做了什么。
- 新出现的物件（信物、兵器、书信、器皿）及其来历或去向。
- 地点转移：人物到了哪里、离开了哪里。
- 人物关系的变化：结盟、反目、结怨、托付、认亲。
- 伏笔的埋设或回收、悬念的抛出或解答。
- 人物得知的重要信息（写进这条事件的 learned）。
日常铺垫、纯心理描写、重复交代的不抽。

## learned（谁因此得知了什么）—— 必答项
- 每一条事件都要问一遍：这件事让人物表里的谁「得知 / 发现 / 意识到 / 被告知 / 认出」了什么他此前不知道的信息？有就写进这条事件的 learned；确实没有才留空。
${LEARNED_RULES}

## aliases（本章正文里对人物表里的人用了什么称呼）
- 人物表里的名字在本章正文里被叫作别的——绰号、职业称呼、尊称、「姓氏 + 身份」（柳三娘被叫作「船娘」）——就记一条 {"character":"柳三娘","alias":"船娘"}。
- alias 必须是本章正文里逐字出现的字样，系统会核对，对不上的丢弃；本章正文里一直用本名的、或本章没出场的人，不记。
- 一个称呼对应人物表里几个人时各记各的，不必判断归属。`

const KNOWLEDGE_JSON_HINT =
  '{"learned":[{"character":"人物表里的名字","fact":"得知了什么","evidence":"本章原句"}]}'

const KNOWLEDGE_SYSTEM = `${KNOWLEDGE_ROLE}
你补记一部小说里「人物得知了什么」的清单：写作时靠它核对「他此刻知道什么」，免得人物忘记或未卜先知。只依据正文，准确性第一。

## 规则
- 只列本章出场的人物表里的人，每人得知几件事就写几条。
- 只记正文明确写了某人「得知 / 发现 / 意识到 / 被告知 / 认出 / 看清」的、他此前不知道的信息。
${LEARNED_RULES}
- evidence 必须是正文里体现「他得知了这件事」的连续一句原话，逐字照抄；系统会逐字核对，对不上的丢弃。
- 本章确实没有人得知新信息时输出 {"learned":[]}。`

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
      const { events, aliases } = await extract(chapter, pos)
      // 调模型期间恢复过备份（库被换掉）：后面的步骤都基于旧库，整轮作罢
      if (epoch !== dbEpoch()) return
      // 抽取期间这一章又被改了或被删了：这次结果对应旧正文，不写回，下一轮按最新正文重抽
      const latest = store.getChapter(chapter.id)
      if (!latest || latest.content !== chapter.content) continue
      store.replaceChapterArchive(chapter.id, store.contentHash(chapter.content), events)
      const added = store.appendCharacterAliases(aliases)
      console.log(
        `[archive] 事件时间线：第 ${pos} 章记下 ${events.length} 条事件（line=${lineId.slice(0, 8)}）`
      )
      if (added.length)
        console.log(
          `[archive] 第 ${pos} 章记下别称：${added
            .map((a) => `${store.getCharacter(a.characterId)?.name ?? '?'}→${a.alias}`)
            .join('、')}`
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

/** 含有这一章的全部线上的全部人物副本：事件挂章节共享，但「人物」挂线——各线的副本都要记下自己得知的事、各自的别称 */
function charactersSharing(chapter: Chapter): Character[] {
  const own = store.getLine(chapter.lineId)
  if (!own) return []
  const out: Character[] = []
  for (const line of store.listLines(own.bookId)) {
    if (!store.effectiveChapters(line.id).some((c) => c.id === chapter.id)) continue
    out.push(...store.listCharacters(line.id))
  }
  return out
}

/** 给模型看的人物表：本名（又称：别称…）；同名人物在各线的副本并成一行 */
function rosterText(sharing: Character[]): string {
  const aliasesOf = new Map<string, Set<string>>()
  for (const c of sharing) {
    let set = aliasesOf.get(c.name)
    if (!set) {
      set = new Set()
      aliasesOf.set(c.name, set)
    }
    for (const a of c.aliases) set.add(a)
  }
  const names = [...new Set(sharing.map((c) => c.name))]
  return names.length
    ? names
        .map((n) => {
          const a = [...(aliasesOf.get(n) ?? [])]
          return a.length ? `${n}（又称：${a.join('、')}）` : n
        })
        .join('、')
    : '（暂无）'
}

/** 模型把别称当人物名写时换回本名（人物表里查无此人的照旧不认） */
function nameResolver(sharing: Character[]): (name: string) => string {
  const byAlias = new Map<string, string>()
  for (const c of sharing) for (const a of c.aliases) if (!byAlias.has(a)) byAlias.set(a, c.name)
  return (name) => byAlias.get(name) ?? name
}

/** 本章出场的人物表里的人：本名或别称在正文里逐字出现（同名副本算一个；单字本名太容易误中，不算） */
function presentRoster(sharing: Character[], content: string): string[] {
  const names = new Set<string>()
  for (const c of sharing)
    if (
      c.name.length >= 2 &&
      (content.includes(c.name) || c.aliases.some((a) => content.includes(a)))
    )
      names.add(c.name)
  return [...names]
}

function chapterText(chapter: Chapter): string {
  return chapter.content.length > MAX_CHAPTER_CHARS
    ? `${chapter.content.slice(0, MAX_CHAPTER_CHARS)}…（正文过长，已截断）`
    : chapter.content
}

interface Extracted {
  events: store.EventInput[]
  /** 校验通过的别称（已按名字解析到各线的人物副本） */
  aliases: Array<{ characterId: string; alias: string }>
}

async function extract(chapter: Chapter, pos: number): Promise<Extracted> {
  const sharing = charactersSharing(chapter)
  const roster = [...new Set(sharing.map((c) => c.name))]
  const resolveName = nameResolver(sharing)
  const material = `〔人物表〕${rosterText(sharing)}\n\n第${pos}章《${chapter.title}》正文：\n${chapterText(chapter)}`
  const res = await callJson<ArchiveJson>({
    slot: 'utility',
    system: ARCHIVE_SYSTEM,
    user: `${material}\n\n抽出本章的事件。`,
    jsonHint: ARCHIVE_JSON_HINT,
    maxTokens: 3500
  })
  const events = parseEvents(res, chapter.content, roster, pos, resolveName).map((e) =>
    toEventInput(e, sharing)
  )
  const reported = parseAliases(res, chapter.content, roster, pos, resolveName)
  const aliases = reported.flatMap((a) =>
    sharing.filter((c) => c.name === a.name).map((c) => ({ characterId: c.id, alias: a.alias }))
  )

  // 已知清单必答：整章一条都没有、而本章出场的人物不少于两人，多半是漏了——补问一次，只问「谁得知了什么」。
  // 这一章才报上来的别称也算已知：头一回用别称呼人物的章，否则出场人数会数不够
  if (!events.some((e) => e.learned?.length)) {
    const known = sharing.map((c) => ({
      ...c,
      aliases: [...c.aliases, ...reported.filter((a) => a.name === c.name).map((a) => a.alias)]
    }))
    const present = presentRoster(known, chapter.content)
    if (present.length >= 2) {
      const extra = await callJson<ArchiveJson>({
        slot: 'utility',
        system: KNOWLEDGE_SYSTEM,
        user: `${material}\n\n列出本章人物表里的人各自得知了什么。`,
        jsonHint: KNOWLEDGE_JSON_HINT,
        maxTokens: 1500
      })
      const learned = parseLearned(extra, chapter.content, roster, pos, resolveName)
      if (learned.length)
        for (const l of learned)
          events.push(
            toEventInput(
              {
                kind: 'event',
                characters: [l.name],
                place: '',
                description: l.fact.includes(l.name) ? l.fact : `${l.name}得知：${l.fact}`,
                evidence: l.evidence,
                learnedNames: [{ name: l.name, fact: l.fact }]
              },
              sharing
            )
          )
      else
        console.log(
          `[archive] 第 ${pos} 章补问后已知清单仍为 0 条（出场人物：${present.join('、')}）`
        )
    }
  }
  return { events, aliases }
}

// ── 解析与校验 ────────────────────────────────────────────────────────────────

interface ArchiveJson {
  events?: unknown
  aliases?: unknown
  learned?: unknown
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

/** 核对没过的原因（写进日志，排障时一眼看出是模型抄错了还是没抄） */
function reasonOf(verdict: EvidenceVerdict | 'no_desc'): string {
  if (verdict === 'no_desc') return '没有描述'
  if (verdict === 'too_short') return '原句太短，不足 6 字'
  return '原句对不上正文'
}

function quote(text: string): string {
  return text.length > LOG_QUOTE_MAX ? `${text.slice(0, LOG_QUOTE_MAX)}…` : text
}

/** 同名人物在各线各有一个副本：每条线里的他都得知了这件事 */
function toEventInput(e: ParsedEvent, sharing: Character[]): store.EventInput {
  const { learnedNames, ...rest } = e
  return {
    ...rest,
    learned: learnedNames.flatMap((l) =>
      sharing.filter((c) => c.name === l.name).map((c) => ({ characterId: c.id, fact: l.fact }))
    )
  }
}

/**
 * 模型产出 → 可落库的事件：原句对不上正文的整条丢弃并留痕；人物表里查无此人的「得知」不记。
 * 只做字符串核对，不读设定含义——目的是挡住「正文里没写的事」混进长期记忆。
 */
function parseEvents(
  raw: unknown,
  content: string,
  roster: string[],
  pos: number,
  resolveName: (name: string) => string
): ParsedEvent[] {
  const list = (raw as ArchiveJson | null)?.events
  const rosterSet = new Set(roster)
  const out: ParsedEvent[] = []
  const dropped: string[] = []
  const unknown: string[] = []
  if (Array.isArray(list))
    for (const item of list) {
      if (out.length >= MAX_EVENTS) {
        console.warn(`[archive] 第 ${pos} 章模型给了 ${list.length} 条，只留前 ${MAX_EVENTS} 条`)
        break
      }
      if (typeof item !== 'object' || item === null) continue
      const e = item as Record<string, unknown>
      const description = str(e.desc ?? e.description, DESC_MAX)
      const evidence = typeof e.evidence === 'string' ? e.evidence.trim() : ''
      const verdict = description ? evidenceInText(evidence, content) : 'no_desc'
      if (verdict !== 'ok') {
        dropped.push(
          `（${reasonOf(verdict)}）${description ? `「${description}」` : '（没有描述）'}｜所引原句「${quote(evidence)}」`
        )
        continue
      }
      const learnedNames: ParsedEvent['learnedNames'] = []
      if (Array.isArray(e.learned))
        for (const l of e.learned) {
          if (typeof l !== 'object' || l === null) continue
          const name = resolveName(str((l as { character?: unknown }).character, NAME_MAX))
          const fact = str((l as { fact?: unknown }).fact, FACT_MAX)
          if (!name || !fact) continue
          if (rosterSet.has(name)) learnedNames.push({ name, fact })
          else unknown.push(`${name}｜${fact}`)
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
  for (const d of dropped) console.warn(`[archive] 第 ${pos} 章丢弃一条事件：${d}`)
  if (dropped.length)
    console.warn(`[archive] 第 ${pos} 章有 ${dropped.length} 条事件没过核对，已丢弃`)
  if (unknown.length)
    console.warn(
      `[archive] 第 ${pos} 章 ${unknown.length} 条「得知」的人物不在人物表里，不记：${unknown.join('；')}`
    )
  return out
}

/**
 * 模型产出 → 可落库的别称：人物得在人物表里、字样得在本章正文里逐字出现、不能是本名或别人的本名。
 * 同一个别称给了几个人物时各记各的（正文里一个称呼可能确实指两个人，归属留给读的人判断）。
 */
function parseAliases(
  raw: unknown,
  content: string,
  roster: string[],
  pos: number,
  resolveName: (name: string) => string
): Array<{ name: string; alias: string }> {
  const list = (raw as ArchiveJson | null)?.aliases
  if (!Array.isArray(list)) return []
  const rosterSet = new Set(roster)
  const out: Array<{ name: string; alias: string }> = []
  const seen = new Set<string>()
  const dropped: string[] = []
  for (const item of list) {
    if (typeof item !== 'object' || item === null) continue
    const a = item as Record<string, unknown>
    const name = resolveName(str(a.character, NAME_MAX))
    const alias = str(a.alias, ALIAS_MAX)
    if (!name || !alias || alias === name) continue
    if (!rosterSet.has(name)) dropped.push(`${name}→${alias}（不在人物表里）`)
    else if (alias.length < ALIAS_MIN) dropped.push(`${name}→${alias}（不足 ${ALIAS_MIN} 字）`)
    else if (rosterSet.has(alias)) dropped.push(`${name}→${alias}（是人物表里的本名）`)
    else if (!content.includes(alias)) dropped.push(`${name}→${alias}（本章正文里没有这个字样）`)
    else if (!seen.has(`${name}\u0000${alias}`)) {
      seen.add(`${name}\u0000${alias}`)
      out.push({ name, alias })
    }
  }
  if (dropped.length)
    console.warn(
      `[archive] 第 ${pos} 章有 ${dropped.length} 个称呼没过核对，不记：${dropped.join('；')}`
    )
  return out
}

/** 补问的产出 → 可落库的「得知」：人物得在人物表里，原句得在本章正文里；对不上的留痕 */
function parseLearned(
  raw: unknown,
  content: string,
  roster: string[],
  pos: number,
  resolveName: (name: string) => string
): Array<{ name: string; fact: string; evidence: string }> {
  const list = (raw as ArchiveJson | null)?.learned
  if (!Array.isArray(list)) return []
  const rosterSet = new Set(roster)
  const out: Array<{ name: string; fact: string; evidence: string }> = []
  const dropped: string[] = []
  for (const l of list) {
    if (typeof l !== 'object' || l === null) continue
    const name = resolveName(str((l as { character?: unknown }).character, NAME_MAX))
    const fact = str((l as { fact?: unknown }).fact, FACT_MAX)
    const evidence =
      typeof (l as { evidence?: unknown }).evidence === 'string'
        ? (l as { evidence: string }).evidence.trim()
        : ''
    if (!name || !fact) continue
    const verdict = evidenceInText(evidence, content)
    if (!rosterSet.has(name)) dropped.push(`${name}｜${fact}（不在人物表里）`)
    else if (verdict !== 'ok')
      dropped.push(`${name}｜${fact}（${reasonOf(verdict)}，所引原句「${quote(evidence)}」）`)
    else out.push({ name, fact, evidence })
  }
  if (dropped.length)
    console.warn(
      `[archive] 第 ${pos} 章补问的「得知」有 ${dropped.length} 条没过核对，不记：${dropped.join('；')}`
    )
  return out
}
