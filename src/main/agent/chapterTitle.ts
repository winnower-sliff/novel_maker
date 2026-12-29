/**
 * 章题纯函数（原在 writer.ts，写手裁撤后搬到这里；任务简报的长度范围也在这）。
 * 章题来源只剩导演自己：write_chapter_draft / commit_chapter / revise_chapter 的 title。
 * 占位判定要保守：占位话漏网的代价（章题是一句占位话）远小于把真章题当占位。
 */

/** 任务简报的硬性范围：太短只能瞎编，太长反而稀释重点——都退回重提 */
export const BRIEF_MIN = 60
export const BRIEF_MAX = 4000

/** 只有上限的检查（整章重写的修改要求可以很短：原章全文都给了，一句话也能改） */
export function briefTooLong(brief: string): string | null {
  return brief.length > BRIEF_MAX
    ? `任务简报有 ${brief.length} 字，超过上限 ${BRIEF_MAX} 字：只留必须发生的、人物要点和硬约束，其余按人设与前情自然发挥。`
    : null
}

export function briefProblem(brief: string): string | null {
  if (brief.length < BRIEF_MIN) {
    return `任务简报只有 ${brief.length} 字，太短（至少 ${BRIEF_MIN} 字，一般 300-1500 字）。写清本章要发生什么、出场人物与各自要点、要埋 / 收的伏笔、基调与节奏、想模仿的句子与要避免的。`
  }
  return briefTooLong(brief)
}

// ── 章题 ─────────────────────────────────────────────────────────────────────

/** 网文章题长度范围：多在 2-12 字，更长的一句话多半不是章题 */
export const TITLE_MIN = 2
export const TITLE_MAX = 12
/** 导演给的章题去空白后超过这个长度：是一段说明不是章题，按占位处理 */
const DIRECTOR_TITLE_MAX = 24

/** 章题外面裹的书名号 / 引号不算章题的一部分（模型爱写《…》），可能一层套一层 */
const TITLE_WRAP = /^[《〈「『“”‘’"']+|[》〉」』“”‘’"']+$/g
/** 「第 N 章 / 回 / 节」：N 为数字或汉字数字 */
const CHAPTER_NO = /^第[0-9０-９零〇一二三四五六七八九十百千万两]+[章回节]$/
/** 章题前面的「第三章：」「第 3 回 」这类序号前缀 */
const CHAPTER_PREFIX = /^第[0-9０-９零〇一二三四五六七八九十百千万两]+[章回节][\s:：、·—-]*/
/** 整串就是这个的（可带「章题 / 标题 / 本章的」这类前缀）：占位词，不是章题 */
const PLACEHOLDER_WHOLE =
  /^(?:(?:本章|这一章|章|章节)?(?:的)?(?:题目|章题|章名|标题|题名|名|题)?)?(?:未定|待定|暂定|未命名|无题|无|略)$/
/**
 * 指令措辞：「未定，由模型自己拟」「题目自拟」。正常章题可能含「未定」二字（吉凶未定），
 * 所以只有这些措辞才算占位。
 */
const DIRECTIVE = [
  /(?:由|待|交给?|让|请)(?:写手|子智能体|写作子智能体|作者|你|模型|自己|导演)[^，。,.;；]{0,8}?(?:拟|定|起|取|命名)/,
  /(?:写手|子智能体|写作子智能体|作者|你|模型|自己|导演)[^，。,.;；]{0,8}?(?:拟题|定题|起名|命名|拟定)/,
  /拟题|自拟|另拟|待拟/
]

/** 去掉章题外面裹的书名号 / 引号与首尾空白；不是字符串当空 */
export function cleanChapterTitle(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  let s = raw.trim()
  for (;;) {
    const next = s.replace(TITLE_WRAP, '').trim()
    if (next === s) return s
    s = next
  }
}

/** 占位章题：空、整串是占位词或「第 N 章」、带「由你自己拟」这类指令措辞、或长过 24 字 */
export function isPlaceholderTitle(title: string): boolean {
  const t = cleanChapterTitle(title)
  if (!t) return true
  if (t.replace(/\s/g, '').length > DIRECTOR_TITLE_MAX) return true
  const bare = t.replace(/[\s\p{P}\p{S}]/gu, '')
  return PLACEHOLDER_WHOLE.test(bare) || CHAPTER_NO.test(bare) || DIRECTIVE.some((re) => re.test(t))
}

/**
 * 导演在 revise_chapter 里给的章题：去书名号 / 引号 /「第 N 章：」序号前缀后，
 * 空、占位话、或长过 24 字都当作没给（null）。
 */
export function explicitChapterTitle(raw: unknown): string | null {
  const t = cleanChapterTitle(raw).replace(CHAPTER_PREFIX, '').trim()
  if (!t || isPlaceholderTitle(t)) return null
  return t
}
