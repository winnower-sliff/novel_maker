/**
 * 沉淀证据校验（M5）：写章任务里 save_card / save_foreshadow 必须附「本章原句」，
 * 这里做纯字符串核对——去空白后原句得是本章正文的连续子串。不调模型、不读设定含义：
 * 目的只是挡住「正文里没写的设定」被当成事实存进长期记忆。
 */

/** 不足这个长度的原句证明不了什么（「的」「沈」这种片语在哪一章都能命中） */
const MIN_LENGTH = 6

/** 引号变体归一：模型抄原句时常把「」换成“”，这不算篡改 */
const QUOTE_ALIASES: Record<string, string> = {
  '“': '"',
  '”': '"',
  '「': '"',
  '」': '"',
  '『': '"',
  '』': '"',
  '‘': "'",
  '’': "'"
}

function squash(text: string): string {
  let out = ''
  for (const ch of text) out += QUOTE_ALIASES[ch] ?? ch
  return out.replace(/\s/g, '')
}

/** 模型常用「……原句……」标记截取：首尾省略号不是正文的一部分 */
function trimEllipsis(text: string): string {
  return text.replace(/^[….]+|[….]+$/g, '')
}

export type EvidenceVerdict = 'ok' | 'too_short' | 'not_found'

export function evidenceInText(evidence: string, content: string): EvidenceVerdict {
  const quote = squash(trimEllipsis(evidence.trim()))
  if (quote.length < MIN_LENGTH) return 'too_short'
  return squash(content).includes(quote) ? 'ok' : 'not_found'
}

/**
 * 原句对不上正文时退一步取最长逐字片段的门槛（字 = 归一化后的字数）：
 * 真实模型抽查一章 4 条丢 2 条、其中一条是本章核心剧情，引句与正文只差标点或漏一两个字。
 * 不足 12 字的公共片段证明不了模型引的是这一处，照旧丢弃。
 */
const FALLBACK_MIN = 12
/** 引句拿去做 DP 的上限：模型整段照抄时引句可到上千字，再长对结果没影响（开头早就对上了） */
const FALLBACK_QUOTE_MAX = 1000

/** 归一化（引号变体、去空白），并记下每个归一化字符在原文里的起始下标——片段要能映射回原文 */
function squashIndexed(text: string): { text: string; at: number[] } {
  let out = ''
  const at: number[] = []
  let i = 0
  for (const ch of text) {
    if (!/\s/.test(ch)) {
      out += QUOTE_ALIASES[ch] ?? ch
      for (let k = 0; k < ch.length; k++) at.push(i)
    }
    i += ch.length
  }
  return { text: out, at }
}

/**
 * 模型引的原句与正文的最长公共子串（同一套归一化：引号变体、空白不算差异）。
 * ≥ 12 字就返回正文里对应的那一段原文（两头的标点 / 空白修掉；逐字来自正文，再核对必过）；不足返回 null。
 * length 是返回片段去空白后的字数（日志留痕用）。
 * O(n·m) 的滚动数组 DP：正文几千字 × 引句百字在 1 毫秒上下，正文两万字 × 引句上千字也就几十毫秒。
 */
export function evidenceFallback(
  evidence: string,
  content: string
): { text: string; length: number } | null {
  const q = squash(trimEllipsis(evidence.trim()))
  if (q.length < FALLBACK_MIN) return null
  const c = squashIndexed(content)
  const m = Math.min(q.length, FALLBACK_QUOTE_MAX)
  const dp = new Uint32Array(m + 1)
  let best = 0
  let bestEnd = 0 // 最长片段在归一化正文里的结尾（不含）
  for (let i = 0; i < c.text.length; i++) {
    const ch = c.text.charCodeAt(i)
    for (let j = m; j > 0; j--) {
      const v = ch === q.charCodeAt(j - 1) ? (dp[j - 1] ?? 0) + 1 : 0
      dp[j] = v
      if (v > best) {
        best = v
        bestEnd = i + 1
      }
    }
  }
  if (best < FALLBACK_MIN) return null
  const from = c.at[bestEnd - best] ?? 0
  const lastStart = c.at[bestEnd - 1] ?? 0
  // 结尾按最后一个字符的实际宽度算：代理对（生僻字）占两个 UTF-16 单元
  const to = lastStart + ((content.codePointAt(lastStart) ?? 0) > 0xffff ? 2 : 1)
  const raw = content.slice(from, to)
  // 片段两头常带着衔接处的标点 / 换行（模型引句正是在那里和正文重新对上的）：修掉更好读，仍是正文原样；
  // 修到核对不过（几乎不可能）就留原片段
  const trimmed = raw.replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu, '')
  const kept = evidenceInText(trimmed, content) === 'ok' ? trimmed : raw
  return { text: kept, length: kept.replace(/\s/g, '').length }
}

/**
 * 某个说法在正文里有没有出现（同一套归一化：引号变体、空白不算差异）。
 * 纪要校对时核对模型指认的「正文里没有的词」与「替换成的词」——两头的判断都得用同一把尺子。
 */
export function phraseInText(phrase: string, content: string): boolean {
  const q = squash(phrase)
  return q.length > 0 && squash(content).includes(q)
}
