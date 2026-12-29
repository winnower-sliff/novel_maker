import type { Book, LintReport, ToolDef } from '../../shared/types.js'
import { StepError } from '../director/callJson.js'
import { replaceLiteral, selfCheck } from '../director/steps.js'
import * as store from '../store.js'
import type { ToolResult } from './tools.js'

/**
 * 导演直写的交稿主持（原写作子智能体的自检闸，写手裁撤后搬进主循环）：
 * submit_draft 分段累计 → done 自检（书级负向词=major 等）→ 退回最多 2 次 →
 * revise_draft 就地改、改完自动复检。草稿只在内存里，不落库；
 * 作者侧的卡片详情一律不带正文——正文不进聊天流，入书后才以成品卡出现。
 */

/** 自检最多退回这么多次，仍 major 就带着报告放行（入书 / 替换由导演决定） */
const MAX_RETURNS = 2
/** 没走 submit_draft、把正文直接当回复输出时的整章收稿下限（loop 的纯文本兜底用） */
export const PLAIN_TEXT_MIN = 200

export const SUBMIT_DRAFT_DEF: ToolDef = {
  name: 'submit_draft',
  description:
    '交一段正文（接在已交内容之后，每段 1500 字以内）。本章写完时传 done:true 触发自检：有问题会把原句和改法退回给你，revise_draft 改完系统会自动复检；通过后 commit_chapter 入书（整章重写则自动替换进原章）。',
  input_schema: {
    type: 'object',
    properties: {
      text: { type: 'string', description: '这一段正文（只写正文，不要说明）' },
      done: { type: 'boolean', description: 'true=本章写完，跑自检' }
    }
  }
}

export const REVISE_DRAFT_DEF: ToolDef = {
  name: 'revise_draft',
  description:
    '改已交的草稿：find=草稿里逐字连续的一段原句，replace=改后文本（空串=删除）。字面量精确替换，命中的每一处都换；找不到原句会失败，并回你草稿的开头与结尾。被自检退回后改完，系统会自动复检并告诉你过没过。',
  input_schema: {
    type: 'object',
    properties: {
      find: { type: 'string', description: '原文逐字引文（不改字、不用省略号拼接两处）' },
      replace: { type: 'string', description: '改后的文本，空串=删除' }
    },
    required: ['find', 'replace']
  }
}

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s
}

function refuse(summary: string, data: string): ToolResult {
  return { ok: false, summary, data }
}

/** 负向词在正文里的全部出现位置（单字负向词与 lint 同口径先滤掉） */
function occurrences(text: string, w: string): number[] {
  const spots: number[] = []
  for (let at = text.indexOf(w); at >= 0; at = text.indexOf(w, at + w.length)) spots.push(at)
  return spots
}

/**
 * 退回时给导演看的问题清单。负向词补全全部出现位置：
 * lint 对每个负向词只报首处，重复出现会让导演改一处又被退一次，白白耗掉退回次数。
 */
function issuesForModel(report: LintReport, text: string, banned: string[]): string {
  const lines = report.issues
    .filter((i) => i.rule !== '负向词')
    .map((i) => `[${i.level}/${i.rule}] ${i.quote ? `「${i.quote}」` : ''}${i.advice}`)
  for (const word of banned) {
    const w = word.trim()
    if (w.length < 2) continue // 与 lint 同口径：单字负向词不查
    const spots = occurrences(text, w)
    if (spots.length) {
      lines.push(
        `[major/负向词]「${w}」是本书禁用词，共 ${spots.length} 处，都要换掉：\n${spots
          .map(
            (at, i) =>
              `  ${i + 1}. …${text.slice(Math.max(0, at - 15), at + w.length + 15).replace(/\s+/g, ' ')}…`
          )
          .join('\n')}`
      )
    }
  }
  return lines.join('\n')
}

/**
 * 同一份自检结论给作者看的版本（工具卡详情）：只留规则与改法、负向词报处数，
 * 不带正文原句——正文不进聊天流，入书后才在成品卡里出现。
 */
function issuesForAuthor(report: LintReport, text: string, banned: string[]): string[] {
  const lines = report.issues
    .filter((i) => i.rule !== '负向词')
    .map((i) => `${i.rule}：${i.advice}`)
  for (const word of banned) {
    const w = word.trim()
    if (w.length < 2) continue
    const count = occurrences(text, w).length
    if (count) lines.push(`负向词：「${w}」是本书禁用词，共 ${count} 处`)
  }
  return lines
}

/** 接缝参考：新章看本线末章；重写旧章看它前面那一章（不一定是末章） */
function prevTailOf(lineId: string, chapterId?: string): string | undefined {
  const list = store.effectiveChapters(lineId)
  const at = chapterId ? list.findIndex((c) => c.id === chapterId) : -1
  const prev = chapterId ? list[at - 1] : list.at(-1)
  return prev?.content.slice(-500)
}

export interface DraftGateOpts {
  book: Book
  lineId: string
  /** 整章重写：替换目标章的 id（接缝看它前面那一章）；新章不传 */
  chapterId?: string
  /** 目标字数；0 = 不查字数（整章重写） */
  targetWords: number
  signal?: AbortSignal
  /** 每次交稿 / 回改后的累计字数（loop 转 job:progress） */
  onProgress?: (chars: number) => void
}

export interface DraftGate {
  /**
   * submit_draft：交一段 / done 自检 / 空段复检。
   * 返回 null = 自检放行（调用方决定下一步：新章 commit_chapter、整章重写替换进原章）
   */
  submit(input: Record<string, unknown>): ToolResult | null
  /** revise_draft：字面量替换；被退回后改完自动复检。返回 null = 复检放行 */
  revise(input: Record<string, unknown>): ToolResult | null
  /** 纯文本兜底：把导演直接输出的一整段正文收进草稿（不进聊天流） */
  absorb(text: string): void
  /** 最近一次 revise_draft 命中的替换处数（放行话拼「改了 N 处」用） */
  readonly lastHits: number
  /** 草稿现有字数（去空白） */
  words(): number
  /** 全部已收正文 */
  content(): string
  /** 放行时给模型的收稿结果（新章口径：接着 commit_chapter 入书） */
  passResult(lead?: string): ToolResult
  /** 最终自检报告（改动后没自检过会现跑一次；commit_chapter 的 lint 注记用） */
  finalReport(): LintReport
}

export function createDraftGate(opts: DraftGateOpts): DraftGate {
  const { book } = opts
  const prevTail = prevTailOf(opts.lineId, opts.chapterId)
  let content = ''
  let report: LintReport | null = null
  let stale = false // 草稿在上次自检之后又改过
  let returns = 0
  // 自检刚退回过、还没改：改完（revise_draft）或再交一次 submit_draft（哪怕是空段）时系统自动复检
  let awaitingRecheck = false
  let hits = 0

  const words = (): number => content.replace(/\s/g, '').length
  const progress = (): void => opts.onProgress?.(words())
  const abort = (): void => {
    if (opts.signal?.aborted) throw new StepError('任务已取消', 'aborted')
  }
  const lint = (): LintReport => {
    const r = selfCheck({ ...book, targetWords: opts.targetWords }, opts.lineId, content, prevTail)
    report = r
    stale = false
    return r
  }
  const issues = (r: LintReport): string => issuesForModel(r, content, book.negativeWords)
  /** 作者侧的工具卡：详情换成说明（不带正文），meta 带累计字数 */
  const author = (r: ToolResult, card: string): ToolResult => ({
    ...r,
    card,
    cardMeta: { words: words() }
  })

  /**
   * 自检闸：有 major 且还能退回就退回改；通过或退回次数用完则放行（返回 null）。
   * 退回时记下「等着复检」：改完（revise_draft）或再交一次 submit_draft（哪怕是空段）时自动复检，
   * 省掉一轮（线上实锤：改完想复检却发了空段，被「这一段是空的」退回，12 轮就这么耗尽）。
   */
  const gate = (recheck = false): ToolResult | null => {
    if (!content.trim()) {
      return author(refuse('还没有正文', '先 submit_draft 交正文。'), '还没交正文，系统让它先交。')
    }
    const r = lint()
    if (r.pass || returns >= MAX_RETURNS) {
      awaitingRecheck = false
      return null
    }
    returns++
    awaitingRecheck = true
    return author(
      refuse(
        `自检退回（第 ${returns}/${MAX_RETURNS} 次）`,
        `${recheck ? '复检仍未通过，' : ''}自检退回（第 ${returns}/${MAX_RETURNS} 次），以下问题要改：\n${issues(r)}\n\n继续用 revise_draft 就地修改（find=原句逐字引文，replace=改后文本），改完系统会自动复检。`
      ),
      [
        recheck
          ? `改后复检仍有问题，再次退回（最多 ${MAX_RETURNS} 次）：`
          : `自检发现问题，退回（最多 ${MAX_RETURNS} 次）：`,
        ...issuesForAuthor(r, content, book.negativeWords).map((l) => `· ${l}`)
      ].join('\n')
    )
  }

  /** 自检放行：recheckLead 说明刚改了什么（「已替换 3 处，现在 N 字」）= 复检口吻；不传 = 交稿时的收稿 */
  const passResult = (lead?: string): ToolResult => {
    const r = report as LintReport
    const majors = r.issues.filter((i) => i.level === 'major').length
    if (majors) {
      return author(
        {
          ok: true,
          summary: `本章写完，自检有 ${majors} 处要改`,
          data: `${lead ?? `已收稿 ${words()} 字`}。自检仍有 ${majors} 个 major 问题，退回次数已用完——由你判断是否照此入书：\n${issues(r)}\n现在调用 commit_chapter 入书（summary 交本章纪要）。`
        },
        [
          '退回次数已用完，由你判断是否照此入书：',
          ...issuesForAuthor(r, content, book.negativeWords).map((l) => `· ${l}`)
        ].join('\n')
      )
    }
    return author(
      {
        ok: true,
        summary: '本章写完，自检通过',
        data: `${lead ? `${lead}。复检通过，` : `已收稿 ${words()} 字，自检通过。`}现在 commit_chapter 入书（summary 交本章纪要；章题没定就一并给 title）。`
      },
      lead ? `${lead}，复检通过。` : '自检通过。'
    )
  }

  const submit = (toolInput: Record<string, unknown>): ToolResult | null => {
    abort()
    const piece = typeof toolInput.text === 'string' ? toolInput.text.trim() : ''
    // 空段而已有草稿 = 想复检（线上实锤：改完想复检却发了空段，被「这一段是空的」退回，白费一轮）→ 直接复检
    const blank = toolInput.text !== undefined && !piece
    if (blank && !content.trim()) {
      return author(
        refuse(
          '这一段是空的',
          'submit_draft 的 text 是空白；先分段交正文，本章写完时只传 done:true 跑自检。'
        ),
        '交了一段空白，系统让它重交。'
      )
    }
    if (piece) {
      content = content ? `${content}\n\n${piece}` : piece
      stale = true
      progress()
    }
    if (toolInput.done !== true && !blank) {
      return author(
        {
          ok: true,
          summary: '交了一段',
          data: `已累计 ${words()} 字。末尾：…${content.slice(-150)}\n继续交下一段；本章写完时传 done:true。`
        },
        `这一段 ${piece.replace(/\s/g, '').length} 字，累计 ${words()} 字。正文不入聊天，定稿入书后在成品卡里看全文。`
      )
    }
    // 空段 = 复检请求：按复检的口吻回（仍不过要说「复检仍未通过」）；放行返回 null
    return gate(blank)
  }

  const revise = (toolInput: Record<string, unknown>): ToolResult | null => {
    abort()
    const find = typeof toolInput.find === 'string' ? toolInput.find : ''
    if (!find) {
      return author(
        refuse(
          '缺少原句',
          'revise_draft 要传 find（草稿里的原句，逐字照抄）和 replace（改后文本，空串=删除）。'
        ),
        '改稿没说要改哪句，系统让它重发。'
      )
    }
    if (!content) {
      return author(
        refuse('还没有正文', '先 submit_draft 交正文。'),
        '还没交正文就想改，系统让它先交。'
      )
    }
    const r = replaceLiteral(
      content,
      find,
      typeof toolInput.replace === 'string' ? toolInput.replace : ''
    )
    if (!r.hits) {
      return author(
        refuse(
          '改稿未命中原句',
          `草稿里找不到「${clip(find, 60)}」。草稿现有 ${words()} 字，逐字照抄其中的原句（不改字、不用省略号拼接两处）。\n开头：${content.slice(0, 300)}\n结尾：…${content.slice(-300)}`
        ),
        '要改的原句在草稿里没对上，系统让它对照草稿重改。'
      )
    }
    content = r.next
    stale = true
    hits = r.hits
    progress()
    // 被退回后改完：自动复检，过不过当场告诉导演，省掉一轮「传 done:true 再被退回」
    if (awaitingRecheck) {
      const fail = gate(true)
      if (fail) {
        return author(
          { ...fail, summary: '复检未通过，自检退回' },
          `按自检意见就地改了 ${r.hits} 处，复检仍有问题，再次退回。`
        )
      }
      return null // 复检放行
    }
    return author(
      {
        ok: true,
        summary: `改了 ${r.hits} 处`,
        data: `已替换 ${r.hits} 处，现在 ${words()} 字。改完 submit_draft 传 done:true 复检，或直接 commit_chapter 入书。`
      },
      `按自检意见就地改了 ${r.hits} 处，现在 ${words()} 字。`
    )
  }

  const absorb = (text: string): void => {
    content = content ? `${content}\n\n${text}` : text
    stale = true
    progress()
  }

  const finalReport = (): LintReport => {
    if (stale || !report) lint()
    return report as LintReport
  }

  return {
    submit,
    revise,
    absorb,
    get lastHits() {
      return hits
    },
    words,
    content: () => content,
    passResult,
    finalReport
  }
}
