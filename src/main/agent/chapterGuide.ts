/**
 * 章节指引（DECISIONS §20）：每章一份「写给这一章的要求」——写作前定下的设计与改稿前追加的要求。
 * 作者的原话：「写章后期更新修改时会忘掉很多很久之前设计的本章设计」——直写到几十章之后只看得到前情梗概，
 * 当初为某一章定下的设计早就被压没了；指引跟着章行走，写这一章、改这一章时都带在身边。
 * 这里只有上限与纯函数：存储是 chapters.guide / lines.next_guide，读写入口是 tools.ts 的 update_chapter_guide，
 * 入书种子在 loop.ts 的 commit_chapter，注入随 write_chapter_draft / revise_chapter 的回执（loop.ts）。
 */

/** 单次输入与存库上限（字） */
export const GUIDE_MAX = 8000
/** 回给模型 / 注入开写与整章重写回执时的上限（字） */
export const GUIDE_CLIP = 3000

export function clipGuide(text: string, max: number = GUIDE_CLIP): string {
  return text.length > max ? `${text.slice(0, max)}…（截断）` : text
}

/** 入书时的种子：作者交代 / 提前登记的要求 / 写作时的设计简报，非空段以空行拼接 */
export function chapterGuideSeed(parts: {
  author?: string
  registered?: string
  brief?: string
}): string {
  const sections: string[] = []
  const add = (title: string, text: string | undefined, max: number): void => {
    const body = text?.trim()
    if (body) sections.push(`## ${title}\n${clipGuide(body, max)}`)
  }
  add('作者交代', parts.author, 2000)
  add('提前登记的要求', parts.registered, 3000)
  add('写作时的设计简报', parts.brief, 3000)
  return sections.join('\n\n')
}

/**
 * 往指引末尾加一段（空行分隔）。与末段完全相同就不重复追加（'duplicate'）；
 * 加完超过上限也拒（'too_long'）——由调用方回话，不悄悄截断作者的要求
 */
export function appendGuide(current: string, paragraph: string): string | 'duplicate' | 'too_long' {
  const lastParagraph = current
    .split(/\n{2,}/)
    .map((s) => s.trim())
    .filter(Boolean)
    .at(-1)
  if (lastParagraph === paragraph) return 'duplicate'
  const next = current.trim() ? `${current.trim()}\n\n${paragraph}` : paragraph
  return next.length > GUIDE_MAX ? 'too_long' : next
}
