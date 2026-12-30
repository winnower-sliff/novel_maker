import type {
  Book,
  CardKind,
  Chapter,
  Character,
  CharacterState,
  EventKind,
  ForeshadowStatus,
  StoryEvent,
  ToolDef
} from '../../shared/types.js'
import { snapshotDb } from '../db.js'
import { knowledgeText, scheduleEventExtraction } from '../director/archive.js'
import { buildWriteContext } from '../director/context.js'
import { applyRecapPatch, type RecapPatch, scheduleStoryRecap } from '../director/storyRecap.js'
import { chapterNoOfLabel } from '../sampleParse.js'
import { searchProject } from '../search.js'
import * as store from '../store.js'
import { appendGuide, clipGuide, GUIDE_MAX } from './chapterGuide.js'
import { evidenceInText } from './evidence.js'

/**
 * M6 agent 工具集：绑定 store 的全 CRUD（用户拍板「全都给，crud权限都给」）。
 * 普通工具（读/写/删/线操作）在这里；流式拦截工具（write_chapter_draft/commit_chapter/finish）
 * 在 loop.ts——它们要广播与落消息，不走纯函数协议。
 * 每个工具返回 {ok, summary, data}：summary 喂作者的工具卡，data 喂 LLM。
 */

export interface ToolCtx {
  bookId: string
  /** 写章任务：沉淀类工具（save_card / save_foreshadow）必须附本章原句，服务端核对（M5） */
  requireEvidence?: boolean
}

export interface ToolResult {
  ok: boolean
  /** 给作者看的一句话摘要（工具卡标题） */
  summary: string
  /** 给 LLM 看的详细结果 */
  data: string
  /** 工具卡展开后的详情，缺省用 data：正文这类不该进聊天流的内容，在这里换成给作者看的说明 */
  card?: string
  /** 并进工具卡 meta 的附加字段（如累计字数 words、任务简报 brief） */
  cardMeta?: Record<string, unknown>
}

/**
 * 拦截工具执行器（子智能体用）：按工具名接下自己的拦截工具并回结果；
 * 回 null 表示「不是我的」，交给默认拦截表与普通工具。
 */
export type ToolInterceptor = (
  name: string,
  input: Record<string, unknown>
) => Promise<ToolResult | null>

/** 只读工具名：调查员用它，写作子智能体在它之上再看人设 */
export const READ_TOOLS: ReadonlySet<string> = new Set([
  'get_book_config',
  'list_chapters',
  'read_chapter',
  'list_events',
  'list_cards',
  'get_card',
  'list_characters',
  'list_foreshadows',
  'get_write_context',
  'list_samples',
  'read_sample',
  'search_project'
])

function ctxBook(ctx: ToolCtx): Book {
  const book = store.getBook(ctx.bookId)
  if (!book) throw new Error('书不存在')
  return book
}

/** 当前激活线（agent 切线后以库内激活线为准） */
function ctxLine(ctx: ToolCtx): { book: Book; lineId: string } {
  const book = ctxBook(ctx)
  const line = store.activeLine(book)
  if (!line) throw new Error('当前书没有激活线')
  return { book, lineId: line.id }
}

/** 「最新一章」的几种说法：模型常把 last / 最新一章 当 chapterId 传 */
const LAST_CHAPTER_RE = /^(?:last|latest|最新|最新一章|最近一章|最后一章|末章)$/i
const CHAPTER_POSITION_RE = /^(?:第\s*)?(\d+)\s*章?$/

/**
 * 章节引用解析（read_chapter / revise_chapter / request_review 共用）。
 * 模型除了章节 id，更常照作者的说法传「第 3 章」「3」「last」——以前一律回「章节不存在」，
 * 白跑一轮 list_chapters 才拿得到 id（线上日志里隔几分钟一次）。按顺序认：
 * 1. 精确 id（全书范围，不限本线：分叉线上的章靠 id 直达）；
 * 2. 本线有效章的位置：「第 N 章」「N」「N章」（「第 N 章」= 本线有效章序列里的位置，跨线不可比）；
 * 3. 最新一章：last / 最新 / 最近一章 / 末章；
 * 4. 本线有效章里唯一的章题（可带书名号；重名不猜）。
 */
export function resolveChapterRef(
  lineId: string,
  ref: unknown
): { chapter: Chapter } | { problem: string } {
  const raw = typeof ref === 'string' ? ref.trim() : ''
  if (!raw) return { problem: '没有给章节：传章节 id（list_chapters 里有），或「第N章」「last」。' }
  const byId = store.getChapter(raw)
  if (byId) return { chapter: byId }
  const chapters = store.effectiveChapters(lineId)
  const position = CHAPTER_POSITION_RE.exec(raw)
  if (position) {
    const chapter = chapters[Number(position[1]) - 1]
    return chapter
      ? { chapter }
      : {
          problem: `「${raw}」超出本线的章数（本线现有 ${chapters.length} 章）。「第 N 章」按本线有效章序列数，用 list_chapters 看有哪些章。`
        }
  }
  if (LAST_CHAPTER_RE.test(raw)) {
    const chapter = chapters.at(-1)
    return chapter ? { chapter } : { problem: '当前线还没有章节。' }
  }
  const title = raw.replace(/^[《「『]|[》」』]$/g, '')
  const hits = chapters.filter((c) => c.title === title)
  const [only] = hits
  if (hits.length === 1 && only) return { chapter: only }
  if (hits.length > 1)
    return {
      problem: `本线有 ${hits.length} 章都叫《${title}》（${hits
        .map((c) => `第 ${chapters.indexOf(c) + 1} 章`)
        .join('、')}），没法确定是哪一章：改传章节 id 或「第N章」。`
    }
  return {
    problem: `章节「${raw.slice(0, 30)}」不存在：不是章节 id，也不是本线的章序号、章题或「last」。用 list_chapters 查（返回序号、标题和 id）。`
  }
}

const N = '\n'

/** 沉淀证据参数（save_card / save_foreshadow 共用）：写章任务里必填 evidence，服务端核对原句确在正文里 */
const EVIDENCE_PROPS = {
  evidence: {
    type: 'string',
    description:
      '原句佐证：本章正文里连续的一句原话（逐字照抄，至少 6 个字），证明这条内容确实写在正文里。写章任务里必填，系统会核对，对不上退回重提；作者在聊天里点名要求维护设定时可省'
  },
  chapterId: {
    type: 'string',
    description: '原句所在的章 id（commit_chapter 返回里有）；不传=本线最新一章'
  },
  chapterNo: { type: 'number', description: '原句在第几章（本线章序）；没有 id 时可用' }
} as const

// ── 工具定义（input_schema 精简，描述里带使用纪律） ──────────────────────────

export function toolDefs(): ToolDef[] {
  return [
    {
      name: 'get_book_config',
      description: '读本书全部配置：简介/文风/目标字数/剧情红线/正向词/负向词。改配置前先读。',
      input_schema: { type: 'object', properties: {} }
    },
    {
      name: 'list_chapters',
      description:
        '列当前线的完整章节序列（含分叉前祖先线的章），返回序号/标题/字数/每章摘要。掌握进度用。brief=true 只列序号+标题+字数（大书盘点省字数）。',
      input_schema: {
        type: 'object',
        properties: {
          q: { type: 'string', description: '可选，按标题/摘要过滤' },
          brief: { type: 'boolean', description: 'true=只列序号+标题+字数，不带摘要' }
        }
      }
    },
    {
      name: 'read_chapter',
      description:
        '读一章正文。chapterId 认章节 id、「第N章」（本线有效章的位置）、章题或「last」=最新一章，不传=最新一章。这一章有章节指引（写作前定下的设计与作者对这一章的要求）时正文前面带【本章指引】——改稿以它为准，作者本次明确推翻的除外。默认从头截 6000 字；q=关键词定位读（跳到命中处读前后文，找原句/查接缝用）；from=从第几字起读；需要全文传 full:true。',
      input_schema: {
        type: 'object',
        properties: {
          chapterId: {
            type: 'string',
            description:
              '章节 id（list_chapters 里有）、「第N章」序号、章题或「last」；不传=最新一章'
          },
          q: { type: 'string', description: '关键词定位：跳到该词首次出现处读前后文' },
          from: { type: 'number', description: '从第几字起读（0 起）' },
          full: { type: 'boolean', description: 'true=不截断全文' }
        }
      }
    },
    {
      name: 'list_events',
      description:
        '列一章的事件时间线（系统按正文自动抽取的参考材料，以正文为准）：每条带 id / 序号 / 类型 / 涉及人物 / 地点 / 一句话描述 / 原句。改某条事件前先看 id；update_event 改。',
      input_schema: {
        type: 'object',
        properties: {
          chapterId: {
            type: 'string',
            description:
              '章节 id（list_chapters 里有）、「第N章」序号、章题或「last」；不传=最新一章'
          }
        }
      }
    },
    {
      name: 'list_cards',
      description:
        '按类别筛选查看当前线设定卡：kind=类别；brief=true 只列标题清单（省字数，适合盘点），false/不传带 100 字摘要。',
      input_schema: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            description:
              '内置类别 slug：geography 地理/faction 势力/history 历史/power 力量体系/item 物品/custom 其他；也可用自定义类别名'
          },
          q: { type: 'string', description: '标题/正文关键词' },
          brief: { type: 'boolean', description: 'true=只列【类别】标题+id，不带正文摘要' }
        }
      }
    },
    {
      name: 'get_card',
      description: '读一张设定卡详情（读者已知层/作者真相层/揭示计划/钉选）。',
      input_schema: {
        type: 'object',
        properties: { cardId: { type: 'string' } },
        required: ['cardId']
      }
    },
    {
      name: 'list_card_kinds',
      description:
        '列当前线设定卡类别清单+各类卡数（类别由卡派生：无卡的类别自动消失；新建类别=用新类别名存卡）。',
      input_schema: { type: 'object', properties: {} }
    },
    {
      name: 'rename_card_kind',
      description:
        '整类重命名/合并：oldKind 全部卡迁移到 newKind（如把自定义类别改成规范 slug、或两个类别合并）。迁移后旧类别无卡自动消失。',
      input_schema: {
        type: 'object',
        properties: {
          oldKind: { type: 'string', description: '现有类别名' },
          newKind: { type: 'string', description: '目标类别名' }
        },
        required: ['oldKind', 'newKind']
      }
    },
    {
      name: 'list_characters',
      description:
        '列当前线人物：活状态（位置/身心/目标/所知）+关系+标签（有别称的一并标出）。brief=true 只列【定位】名字+id（盘点省字数）。q 可按本名、别称或人设关键词找。tags 传标签数组只列命中标签的人物（任一命中即中）；不传 tags 时结果尾部附全部标签索引（标签(人数)）——先看索引再按标签查。详情用 get_character。',
      input_schema: {
        type: 'object',
        properties: {
          q: { type: 'string', description: '本名 / 别称 / 人设关键词' },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: '按标签筛（命中任一即中）；不传=全部+附标签索引'
          },
          brief: { type: 'boolean', description: 'true=只列【定位】名字+id，不带状态' }
        }
      }
    },
    {
      name: 'get_character',
      description:
        '读单个人物完整详情：〔标签〕+〔别称〕（正文里对他的其他称呼，如柳三娘被叫作「船娘」）+〔人设 data〕全文+活状态+关系网+〔已知清单〕（他到每一章为止确认知道了什么，系统按正文自动整理；不在清单里的事他还不知道）。人设内容多时用它精读（比 list_characters 全量省）。',
      input_schema: {
        type: 'object',
        properties: {
          characterId: {
            type: 'string',
            description: '人物 id 或本名/别称（list_characters 可查）'
          },
          name: {
            type: 'string',
            description:
              '人物名兜底（没有 id 时按本名或别称匹配当前线；称呼被多人共用会被要求改用 id 或本名）'
          }
        }
      }
    },
    {
      name: 'list_foreshadows',
      description: '列当前线伏笔台账（埋设中/已计划/已回收）。',
      input_schema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['open', 'planned', 'resolved'] }
        }
      }
    },
    {
      name: 'get_write_context',
      description:
        '取写作简报（钉选设定+前情梗概+人物现状+未闭合伏笔+最近事件+最近8章细记+上一章结尾；还没有前情梗概时给旧的压缩摘要；作者提前为下一章登记了要求时多一节「下一章已登记的要求」，写新章前必看）。动笔前必读；涉及书里已发生的事先查它再回答。',
      input_schema: { type: 'object', properties: {} }
    },
    {
      name: 'list_samples',
      description: '列范文库（作者导入的完整参考书）。绑定本书的范文标 ★。',
      input_schema: { type: 'object', properties: {} }
    },
    {
      name: 'read_sample',
      description:
        '节选阅读范文（像翻参考书），四种读法：⓪toc 看目录（列出全部卷名/章节名+字数，不知道要读的位置时先看它）①chapter 章号直达（读第 5 章原文）②query 关键词检索（自动定位含该词的章/资料段，如「登船」「风俗店」）③offsetPct 百分比翻页。模仿句式节奏用，不要抄内容。',
      input_schema: {
        type: 'object',
        properties: {
          sampleId: {
            type: 'string',
            description: '范文 id（来自 list_samples，可省略=本书绑定的范文）'
          },
          name: { type: 'string', description: '范文全名兜底（没有 id 时按名匹配）' },
          toc: { type: 'boolean', description: 'true=只看目录（卷名/章节名清单），不读正文' },
          chapter: { type: 'number', description: '章号直达（如 5=读第 5 章）' },
          query: { type: 'string', description: '关键词检索，定位含该词的章或资料段' },
          offsetPct: { type: 'number', description: '起始位置百分比 0-100（默认 0=开头）' },
          maxChars: { type: 'number', description: '本次取多少字（默认 4000）' }
        }
      }
    },
    {
      name: 'search_project',
      description:
        '全书检索（中文分词全文索引）：章节正文 / 章节纪要 / 章节标题 / 设定卡 / 人物 / 伏笔 / 事件时间线一次全查，按相关度排。每条带本线「第 N 章」、出处类型和摘句；正文命中按章序列（答「最早哪章出现」直接看第一条）。人名器物名用原样搜最准；按人名搜时连同他的别称一起找（正文写「船娘」，搜本名「柳三娘」也查得到），靠别称才命中的行标明「该段以『船娘』称呼」。scope 可限定单板块（chapters/cards/characters/foreshadows/events）。只在纪要或标题里命中的会标明「正文里没有，以正文为准」。找前文原句 / 设定出处 / 某人某物在哪几章出现过用。',
      input_schema: {
        type: 'object',
        properties: {
          q: { type: 'string' },
          scope: {
            type: 'string',
            enum: ['chapters', 'cards', 'characters', 'foreshadows', 'events'],
            description: '可选：限定搜索板块（chapters=正文+标题+纪要），缺省全查'
          }
        },
        required: ['q']
      }
    },
    {
      name: 'save_card',
      description:
        '建/改设定卡（传 id=改，不传=建）。写作中沉淀新设定、维护旧设定都用它；改卡时传新 kind=把卡调整到别的类别（如把归错的地理卡挪成势力卡），改卡可不传 title（保留原名）。可选字段不传保留原值。',
      input_schema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '改卡时传' },
          kind: {
            type: 'string',
            description:
              '内置 slug（geography/faction/history/power/item/custom）或自定义类别名（2-6 字中文词，如「官制」「美食」）——用新类别名存卡即新建该类别'
          },
          title: { type: 'string' },
          readerText: { type: 'string', description: '读者已知层：读者此刻能看到的设定' },
          authorText: { type: 'string', description: '作者真相层：只有你知道的底细' },
          revealPlan: { type: 'string', description: '计划在哪一章/how 揭示真相层' },
          data: {
            type: 'object',
            description:
              '结构化数据（整体替换）：键名=表名，值为对象数组即渲染成表格。如 {"成员":[{"姓名":"老船工","立场":"摇摆"}]}。改之前先 get_card 读旧 data，改完整体传回'
          },
          tags: { type: 'array', items: { type: 'string' }, description: '标签（整体替换）' },
          pinned: { type: 'boolean', description: 'true=钉选（每章上下文必带）' },
          ...EVIDENCE_PROPS
        }
      }
    },
    {
      name: 'save_character',
      description:
        '建人物档案（不传 id=新建，name 必填）或改元信息（传 id：改名/改定位/改关系网/钉选）。人设正文用 update_character_data、标签用 update_character_tags、活状态用 patch_character_state。部分更新：只需传要改的字段，未传字段保持原值。',
      input_schema: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: '改人物时传：人物 id 或本名/别称（list_characters 可查）'
          },
          name: { type: 'string', description: '人物名（新建必填；改名时传新名）' },
          role: { type: 'string', description: '一句话定位（主角/对手/导师…）' },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description:
              '标签，2-6 字短词如「反派」「盐帮」（仅新建时全量传入；已有人物改标签用 update_character_tags）。身份/特质这类长句描述写进 data，不进 tags'
          },
          data: {
            type: 'object',
            description: '人设数据初值（仅新建时可带；已有人物改数据用 update_character_data）'
          },
          state: {
            type: 'object',
            description:
              '初始活状态，仅新建时可带（已有人物改活状态用 patch_character_state，传了也不生效）。七要素字段收字符串：{location?,body?,mood?,items?,knows?,goal?}；也可加任意自定义键（对象/数组皆可，设定页递归渲染）；relations 是关系网保留键，不进 state（改关系用本工具的 relations 参数）',
            properties: {
              location: { type: 'string' },
              body: { type: 'string', description: '身体状态（伤病等）' },
              mood: { type: 'string' },
              items: { type: 'string', description: '随身关键物品' },
              knows: { type: 'string', description: '已知关键信息' },
              goal: { type: 'string', description: '当下目标' }
            }
          },
          relations: {
            type: 'array',
            description:
              '关系网 [{to:"另一人物名",label:"关系"}]。传了就整体替换现有关系网（要保留的关系也得再写一遍）',
            items: {
              type: 'object',
              properties: { to: { type: 'string' }, label: { type: 'string' } },
              required: ['to', 'label']
            }
          },
          pinned: { type: 'boolean', description: 'true=钉选（每章上下文必带）' }
        },
        required: ['name']
      }
    },
    {
      name: 'update_character_tags',
      description:
        '增量改人物标签：add 加（去重）、delete 删。前端按标签筛选人物，标签宜短（2-6 字，如「盐帮」「反派」「复仇者」）。',
      input_schema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '人物 id 或本名/别称（list_characters 可查）' },
          add: { type: 'array', items: { type: 'string' }, description: '要加的标签' },
          delete: { type: 'array', items: { type: 'string' }, description: '要删的标签' }
        },
        required: ['id']
      }
    },
    {
      name: 'update_character_data',
      description:
        '改人物人设数据（你是谁：背景/外貌/性格/口癖等自由键值）。浅合并：只传要改的顶层键，未传键保留原值。整键替换语义——复杂键先 list_characters 读旧值改完再写。可传 delete 删掉废弃的顶层键。',
      input_schema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '人物 id 或本名/别称（list_characters 可查）' },
          merge: {
            type: 'object',
            description: '要合并进去的键值对（如 {"外貌":"高瘦","口癖":"啧"}）'
          },
          delete: {
            type: 'array',
            items: { type: 'string' },
            description: '要删的顶层人设键（如已废的「与某人关系」）'
          }
        },
        required: ['id']
      }
    },
    {
      name: 'patch_character_state',
      description:
        '更新人物活状态（章后必做）：只传要改的字段，其余保留。如位置变化/受伤/心态转变/获得物品/获知信息。',
      input_schema: {
        type: 'object',
        properties: {
          characterId: {
            type: 'string',
            description: '人物 id 或本名/别称（list_characters 可查）'
          },
          name: {
            type: 'string',
            description:
              '人物名兜底（没有 characterId 时按本名或别称匹配当前线；称呼被多人共用会被要求改用 id 或本名）'
          },
          patch: {
            type: 'object',
            description:
              '只传要改的键，其余保留。七要素（location/body/mood/items/knows/goal）收字符串；自定义键可放对象/数组（设定页递归渲染，整键替换语义——复杂键先 list_characters 读旧值改完再写）；relations 是关系网保留键，不进活状态（改关系用 save_character 的 relations 参数）',
            properties: {
              location: { type: 'string' },
              body: { type: 'string' },
              mood: { type: 'string' },
              items: { type: 'string' },
              knows: { type: 'string' },
              goal: { type: 'string' }
            }
          }
        },
        required: ['patch']
      }
    },
    {
      name: 'save_foreshadow',
      description:
        '建/改伏笔（传 id=改）。部分更新：只需传要改的字段，未传字段保持原值。埋设 planted→计划回收 planned→已回收 resolved 三态流转；priority 越大越优先。',
      input_schema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '改伏笔时传' },
          title: { type: 'string' },
          detail: { type: 'string', description: '伏笔内容与回收思路' },
          plantedChapterId: {
            type: 'string',
            description: '埋设章 id；写章任务里新建伏笔不传则默认为原句所在的章'
          },
          plannedChapterId: { type: 'string', description: '计划在哪章回收' },
          resolvedChapterId: { type: 'string', description: '实际在哪章回收' },
          status: { type: 'string', enum: ['open', 'planned', 'resolved'] },
          priority: { type: 'number' },
          ...EVIDENCE_PROPS
        },
        required: ['title']
      }
    },
    {
      name: 'update_book_config',
      description:
        '改书配置：标题/简介/文风/目标字数/剧情红线/正向词/负向词。正负词与红线是写作硬约束，作者提出增删时用。可选字段不传保留原值。',
      input_schema: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          intro: { type: 'string' },
          styleName: { type: 'string' },
          styleNotes: { type: 'string' },
          styleSample: { type: 'string', description: '文风参考样本' },
          targetWords: { type: 'number' },
          redlines: { type: 'array', items: { type: 'string' } },
          positiveWords: { type: 'array', items: { type: 'string' } },
          negativeWords: { type: 'array', items: { type: 'string' } }
        }
      }
    },
    {
      name: 'patch_recap',
      description:
        '直接修改前情梗概（长期记忆）里的条目：改稿推翻了旧说法（某伏笔已废、某关系已变、某事其实没发生）时用，把对应的那一截改掉或删掉（replace 传空串 = 删掉）。字面精确匹配：find 必须逐字照抄梗概原文，全部命中才写、任一没命中整批不写（会回当前梗概原文，照它再发）。这里只做点状修正，整份重建由系统巩固时做。要看梗概全文先 get_write_context。',
      input_schema: {
        type: 'object',
        properties: {
          lineId: { type: 'string', description: '可选：改哪条线的梗概，不传=当前激活线' },
          edits: {
            type: 'array',
            description: '修改列表 [{find, replace}]，1–20 条，按顺序套用',
            items: {
              type: 'object',
              properties: {
                find: {
                  type: 'string',
                  description: '梗概原文里要改的那一截（逐字照抄，足以唯一定位；全部出现都会被换）'
                },
                replace: { type: 'string', description: '改后的文本，空串=删掉' }
              },
              required: ['find', 'replace']
            }
          }
        },
        required: ['edits']
      }
    },
    {
      name: 'update_event',
      description:
        '改 / 删一条事件时间线（改稿推翻了旧设定、某条事件的描述不再对时用）：description=一句话描述，kind=event|relation|place|foreshadow，characters=涉及人物（数组或「甲、乙」这样的字符串），place=地点。部分更新，只传要改的字段。delete:true=删除这条（必须单独用，不能与其他修改同一次提交）。改的是系统抽取的参考材料；后台按最新正文重抽会覆盖这里的修改。',
      input_schema: {
        type: 'object',
        properties: {
          eventId: { type: 'string', description: '事件 id（list_events 返回里有）' },
          description: { type: 'string', description: '一句话描述（改写）' },
          kind: {
            type: 'string',
            description: 'event 发生的事 / relation 关系变化 / place 地点转移 / foreshadow 伏笔'
          },
          characters: {
            type: 'array',
            items: { type: 'string' },
            description: '涉及人物，整组替换；也可传「甲、乙」这样的字符串（顿号 / 逗号分隔）'
          },
          place: { type: 'string', description: '地点（传空串=清空地点）' },
          delete: { type: 'boolean', description: 'true=删除这条事件；必须单独用' }
        },
        required: ['eventId']
      }
    },
    {
      name: 'update_chapter_guide',
      description:
        '章节指引：每章一份「写给这一章的要求」——动笔前定下的设计与作者对这一章的要求。写这一章、改这一章时都带着它（随开写 / 重写的回执注入），read_chapter 也会带回它，免得写到后期忘了很久之前为某一章定的设计。两种目标：传 chapterId（章节 id /「第N章」/ 章题 /「last」）= 改那一章的指引；不传 = 本线「下一章」的要求槽（作者提前为还没写的章提的要求：写下一章时随 write_chapter_draft 注入，入书后并进那一章的指引）。三种改法三选一：append 在末尾加一段（作者追加要求）、set 整体替换（重写这份指引）、clear:true 清空。用法：作者对还没写的章提了要求而这次不动笔 → 当场 append 到槽里，别只留在聊天里；改稿前作者提的新要求先 append 进该章指引再动手；作者推翻了旧设计就顺手改 / 清那份指引。单次 1-8000 字，指引全文上限 8000 字。',
      input_schema: {
        type: 'object',
        properties: {
          chapterId: {
            type: 'string',
            description:
              '要改哪一章的指引：章节 id、「第N章」（本线有效章的位置）、章题或「last」=最新一章；不传 = 本线「下一章」的要求槽'
          },
          set: { type: 'string', description: '整体替换成这段（1-8000 字）' },
          append: {
            type: 'string',
            description: '在末尾加一段（1-8000 字）；与末段完全相同则不重复加'
          },
          clear: { type: 'boolean', description: 'true = 清空这份指引' }
        }
      }
    },
    {
      name: 'fork_line',
      description:
        '从某章之后开剧情新线并切入（分叉树）。设定整体拷贝到新线各自演化。大转折实验/换走法时用。开线前可 list_lines 看现有线。',
      input_schema: {
        type: 'object',
        properties: {
          forkChapterId: { type: 'string', description: '从哪章之后分叉' },
          name: { type: 'string', description: '线名（如「复仇线」），不传我自动起' }
        },
        required: ['forkChapterId']
      }
    },
    {
      name: 'list_lines',
      description:
        '列本书全部剧情线（分叉树全貌）：线名/各自章数/分叉点章/★激活线。开线/切线前先看它。',
      input_schema: { type: 'object', properties: {} }
    },
    {
      name: 'switch_line',
      description: '切换激活线（写作永远发生在激活线尾部）。',
      input_schema: {
        type: 'object',
        properties: { lineId: { type: 'string' } },
        required: ['lineId']
      }
    },
    {
      name: 'delete_card',
      description: '删除设定卡（删除前自动做数据库快照兜底）。',
      input_schema: {
        type: 'object',
        properties: { cardId: { type: 'string' } },
        required: ['cardId']
      }
    },
    {
      name: 'delete_character',
      description: '删除人物（删除前自动做数据库快照兜底）。',
      input_schema: {
        type: 'object',
        properties: { characterId: { type: 'string' } },
        required: ['characterId']
      }
    },
    {
      name: 'delete_foreshadow',
      description: '删除伏笔（删除前自动做数据库快照兜底）。',
      input_schema: {
        type: 'object',
        properties: { foreshadowId: { type: 'string' } },
        required: ['foreshadowId']
      }
    },
    {
      name: 'delete_last_chapter',
      description:
        '删除当前线最后一章（写作回退用：刚入书的章不满意可撤回重写；只允许删末章）。删除前自动做数据库快照兜底。',
      input_schema: { type: 'object', properties: {} }
    }
  ]
}

// ── 执行器 ───────────────────────────────────────────────────────────────────

function brief(s: string, n = 80): string {
  return s.length > n ? `${s.slice(0, n)}…` : s
}

/** patch_recap：一次最多改多少处；回给模型的梗概原文上限（改后梗概通常 1500 字上下，3000 够看全文） */
const PATCH_MAX = 20
const RECAP_CLIP = 3000
function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…（截断）` : text
}

/** 人物名后面的别称标注：正文里叫他「船娘」时，模型才知道这里列的柳三娘就是那个人 */
function aliasTag(c: Character): string {
  return c.aliases.length ? `（又称：${c.aliases.join('、')}）` : ''
}

/**
 * 按称呼定位要读 / 要改的那个人。本名精确命中优先；只靠别称命中时不下结论——
 * 「艄公」「船娘」这类称呼常被几个人共用，静默取第一个会让状态更新落到别人身上
 */
function byCallName(
  lineId: string,
  name: string
): { character: Character } | { shared: Character[] } | null {
  const all = store.listCharacters(lineId)
  const exact = all.find((c) => c.name === name)
  if (exact) return { character: exact }
  const byAlias = all.filter((c) => store.callNamesOf(c).includes(name))
  if (byAlias.length > 1) return { shared: byAlias }
  return byAlias[0] ? { character: byAlias[0] } : null
}

function sharedCallName(name: string, shared: Character[]): ToolResult {
  const who = shared.map((c) => `「${c.name}」(id=${c.id})`).join('、')
  return {
    ok: false,
    summary: `「${name}」指代不明`,
    data: `「${name}」是 ${who} 共用的称呼，不确定指谁。请改用人物 id 或本名`
  }
}

/**
 * 人物引用统一解析：id / 本名 / 别称都认（线上实锤：模型常把名字填进 id 字段——
 * 「人物 菲林 不存在」然后被迫 list 重试）。共用别称仍回指代不明，绝不静默选第一个。
 */
function resolveCharacter(
  lineId: string,
  ref: string
): { character: Character } | { result: ToolResult } | null {
  const byId = store.getCharacter(ref)
  if (byId) {
    return byId.lineId === lineId ? { character: byId } : null
  }
  const hit = byCallName(lineId, ref)
  if (!hit) return null
  if ('shared' in hit) return { result: sharedCallName(ref, hit.shared) }
  return hit.character.lineId === lineId ? { character: hit.character } : null
}

function chapterLine(c: Chapter, i: number): string {
  const sum = c.summary ? ` —— ${brief(c.summary, 60)}` : ''
  return `${i + 1}. 《${c.title}》(${c.wordCount}字, id=${c.id})${sum}`
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * 沉淀证据校验（M5）：写章任务里 save_card / save_foreshadow 必须附本章原句——
 * 原句得是该章正文里连续的一段（去空白、引号变体归一后核对）。对不上把失败结果回给 LLM 重提，不抛异常。
 * 通过时返回原句所在的章（没指定就用本线最新一章）；聊天模式不要求证据，直接放行。
 */
function checkEvidence(
  ctx: ToolCtx,
  input: Record<string, unknown>,
  lineId: string
): { chapter: Chapter | null; label: string; failure?: ToolResult } {
  const none = { chapter: null, label: '' }
  if (!ctx.requireEvidence) return none
  const chapters = store.effectiveChapters(lineId)
  const idGiven = typeof input.chapterId === 'string' ? input.chapterId : ''
  const noGiven = typeof input.chapterNo === 'number' ? input.chapterNo : null
  const byId = idGiven ? chapters.find((c) => c.id === idGiven) : undefined
  const byNo = noGiven !== null ? chapters[Math.trunc(noGiven) - 1] : undefined
  const chapter = byId ?? byNo ?? chapters.at(-1) ?? null
  // 点名了章却对不上就不能悄悄退回「最新一章」核对——那会拿错章的正文当依据
  if (idGiven && !byId)
    return {
      ...none,
      failure: refuse(
        '章节对不上',
        'chapterId 在本线的有效章里找不到。用 commit_chapter 返回的章节 id，或不传（默认最新一章）。'
      )
    }
  if (!idGiven && noGiven !== null && !byNo)
    return {
      ...none,
      failure: refuse(
        '章节对不上',
        `chapterNo 超出本线的章数（现有 ${chapters.length} 章）。改用 commit_chapter 返回的章节 id，或不传（默认最新一章）。`
      )
    }
  if (!chapter)
    return {
      ...none,
      failure: refuse(
        '找不到这一章',
        '这本书还没有章节，没有可作佐证的正文；设定等正文入书之后再沉淀。'
      )
    }
  const label = `第 ${chapters.indexOf(chapter) + 1} 章《${chapter.title}》`
  const evidence = typeof input.evidence === 'string' ? input.evidence : ''
  if (!evidence.trim())
    return {
      ...none,
      failure: refuse(
        '沉淀缺少原句',
        `写章任务里 save_card / save_foreshadow 必须附 evidence：${label} 正文里连续的一句原话（逐字照抄），证明这条内容确实写在正文里；正文没有写到的不许存。`
      )
    }
  const verdict = evidenceInText(evidence, chapter.content)
  if (verdict === 'too_short')
    return {
      ...none,
      failure: refuse(
        '原句太短',
        `evidence 去掉空白后不足 6 个字，证明不了出处。从${label}正文里抄一句完整的话。`
      )
    }
  if (verdict === 'not_found')
    return {
      ...none,
      failure: refuse(
        '原句对不上正文',
        `evidence 在${label}正文里找不到。要求：逐字照抄正文里连续的一段（不要改字，不要用省略号拼接两处，至少 6 个字）。先 read_chapter 核对，再重新提交。`
      )
    }
  return { chapter, label }
}

/** 退回给 LLM 的失败结果（不是异常）：说清哪里不合规，并点明这条内容没有保存 */
function refuse(summary: string, data: string): ToolResult {
  return { ok: false, summary, data: `${data}（这条内容没有保存，修正后重新调用）` }
}

// ── 事件时间线（list_events / update_event） ─────────────────────────────────

/** update_event 的 data 固定带的提醒：改的是系统抽取的参考材料，后台重抽会覆盖 */
const EVENT_REMIND =
  '注意：后台会按最新正文重抽事件时间线（正文指纹变了就会重抽），你这里的修改可能被重抽覆盖；改了设定后建议顺手 revise_chapter 或在聊天里说明，让正文与事件一致。'

/** 「第 N 章《title》」：N 按这一章所在线的有效章序列算（按 id 直达的章可以在别的线上） */
function chapterLabel(chapter: Chapter): string {
  const pos = store.effectiveChapters(chapter.lineId).findIndex((c) => c.id === chapter.id) + 1
  return `第 ${pos} 章《${chapter.title}》`
}

/** 一条事件的展示行（list_events 的清单与 update_event 的回执共用） */
function eventRow(e: StoryEvent): string {
  const meta = [
    e.characters.length ? `人物：${e.characters.join('、')}` : '',
    e.place ? `地点：${e.place}` : ''
  ]
    .filter(Boolean)
    .join('；')
  return `${e.seq}. [${e.kind}] ${e.description}${meta ? `（${meta}）` : ''}\n   原句：「${clip(e.evidence, 120)}」\n   (id=${e.id})`
}

const EVENT_KINDS: ReadonlySet<string> = new Set(['event', 'relation', 'place', 'foreshadow'])

/** kind 收窄到四类：认 slug，也认中文关键词（与抽取侧 archive 的宽容口径一致） */
function parseEventKind(v: unknown): { kind: EventKind } | { problem: string } {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : ''
  if (EVENT_KINDS.has(s)) return { kind: s as EventKind }
  if (s.includes('关系')) return { kind: 'relation' }
  if (s.includes('地点')) return { kind: 'place' }
  if (s.includes('伏笔')) return { kind: 'foreshadow' }
  if (s.includes('事件')) return { kind: 'event' }
  return {
    problem: `kind 要是 event / relation / place / foreshadow 之一（这次传了「${brief(String(v ?? ''), 30)}」）。`
  }
}

/** characters：数组或「甲、乙」字符串都收（整组替换）；解析不出人名就退回重发 */
function parseEventCharacters(v: unknown): { names: string[] } | { problem: string } {
  const raw = Array.isArray(v)
    ? v.map((x) => String(x))
    : typeof v === 'string'
      ? v.split(/[、，,]/)
      : null
  if (!raw)
    return { problem: 'characters 要是人名数组，或「甲、乙」这样的字符串（顿号 / 逗号分隔）。' }
  const names = raw.map((s) => s.trim()).filter(Boolean)
  if (!names.length) return { problem: 'characters 里没有解析出人名，至少要给一个。' }
  return { names }
}

export function execTool(name: string, input: Record<string, unknown>, ctx: ToolCtx): ToolResult {
  switch (name) {
    case 'get_book_config': {
      const b = ctxBook(ctx)
      return {
        ok: true,
        summary: `读取《${b.title}》配置`,
        data: `${JSON.stringify(
          {
            title: b.title,
            intro: b.intro,
            genre: b.genre,
            styleName: b.styleName,
            styleNotes: b.styleNotes,
            targetWords: b.targetWords,
            redlines: b.redlines,
            positiveWords: b.positiveWords,
            negativeWords: b.negativeWords,
            activeLineId: b.activeLineId
          },
          null,
          1
        )}`
      }
    }
    case 'list_chapters': {
      const { lineId } = ctxLine(ctx)
      const q = typeof input.q === 'string' ? input.q : ''
      const chapters = store.effectiveChapters(lineId)
      const rows = chapters
        .map((c, i) => ({ c, i }))
        .filter(({ c }) => !q || c.title.includes(q) || c.summary.includes(q))
        .map(({ c, i }) =>
          input.brief ? `${i + 1}. 《${c.title}》(${c.wordCount}字, id=${c.id})` : chapterLine(c, i)
        )
      return {
        ok: true,
        summary: `查章节序列（共 ${chapters.length} 章${input.brief ? '，仅标题' : ''}）`,
        data: rows.length ? rows.join(N) : '（当前线还没有章节）'
      }
    }
    case 'read_chapter': {
      const { lineId } = ctxLine(ctx)
      const resolved = resolveChapterRef(lineId, input.chapterId ?? 'last')
      if ('problem' in resolved) return { ok: false, summary: '章节不存在', data: resolved.problem }
      const c = resolved.chapter
      // 定位起点：q 关键词命中处 / from 字数 / 默认开头
      let start = 0
      let loc = ''
      const q = typeof input.q === 'string' ? input.q.trim() : ''
      if (q) {
        const idx = c.content.indexOf(q)
        if (idx < 0) {
          // 只在纪要里出现时要讲清出处：否则模型会以为 search_project 与 read_chapter 互相矛盾
          const onlyInSummary = c.summary.includes(q)
          return {
            ok: false,
            summary: `《${c.title}》里没有「${q}」`,
            data: onlyInSummary
              ? `本章正文没搜到「${q}」——它只出现在本章纪要里（纪要是事后概括，用词可能与正文不同，以正文为准）。可去掉 q 从头读，或换个说法搜。`
              : `本章没搜到「${q}」。可用 search_project 全书找，或去掉 q 从头读。`
          }
        }
        start = Math.max(0, idx - 600)
        loc = `（「${q}」命中处附近，第 ${idx + 1} 字起）`
      } else if (typeof input.from === 'number' && input.from > 0) {
        start = Math.min(Math.floor(input.from), Math.max(0, c.content.length - 1))
        loc = `（从第 ${start + 1} 字起）`
      }
      const full = input.full === true
      const body =
        full || c.content.length <= 6000
          ? c.content
          : start > 0
            ? `${c.content.slice(start, start + 6000)}${N}…（第 ${start + 1}-${start + 6000} 字；继续往后传 from:${start + 6000}）`
            : `${c.content.slice(0, 6000)}${N}…（截断，需要全文传 full:true 或 from:6000 续读）`
      // 这一章有章节指引就带在正文前面：改稿时以它为准（作者本次明确推翻的除外）
      const guideBlock = c.guide.trim() ? `【本章指引】\n${clipGuide(c.guide.trim())}${N}${N}` : ''
      return {
        ok: true,
        summary: `读《${c.title}》${loc ? '片段' : ''}`,
        data: `${guideBlock}《${c.title}》（${c.wordCount}字）${loc}${N}${body}`
      }
    }
    case 'list_events': {
      const { lineId } = ctxLine(ctx)
      const resolved = resolveChapterRef(lineId, input.chapterId ?? 'last')
      if ('problem' in resolved) return { ok: false, summary: '章节不存在', data: resolved.problem }
      const c = resolved.chapter
      const label = chapterLabel(c)
      const events = store.listEvents([c.id])
      if (!events.length)
        return {
          ok: true,
          summary: `查事件：${label} 0 条`,
          data: `${label}还没抽取过事件时间线（入书后后台自动抽）。事件是系统按正文整理的参考材料，以正文为准。`
        }
      return {
        ok: true,
        summary: `查事件：${label} ${events.length} 条`,
        data: `${label}的事件时间线（系统按正文抽取的参考材料，以正文为准）：${N}${events
          .map(eventRow)
          .join(N)}`
      }
    }
    case 'list_cards': {
      const { lineId } = ctxLine(ctx)
      const kind = typeof input.kind === 'string' ? input.kind : undefined
      const q = typeof input.q === 'string' ? input.q : undefined
      const cards = store.listCards(lineId, { kind, q })
      const rows = input.brief
        ? cards.map((c) => `【${c.kind}${c.pinned ? '·钉' : ''}】${c.title} (id=${c.id})`)
        : cards.map(
            (c) =>
              `【${c.kind}${c.pinned ? '·钉' : ''}】${c.title} (id=${c.id})：${brief(c.readerText, 100)}`
          )
      return {
        ok: true,
        summary: `查设定卡 ${cards.length} 张${input.brief ? '（仅标题）' : ''}`,
        data: rows.length ? rows.join(N) : '（没有匹配的设定卡）'
      }
    }
    case 'get_card': {
      const c = store.getCard(String(input.cardId ?? ''))
      if (!c) return { ok: false, summary: '设定卡不存在', data: '设定卡不存在' }
      return {
        ok: true,
        summary: `读设定卡「${c.title}」`,
        data: `【${c.kind}】${c.title}${c.pinned ? '（钉选）' : ''}${N}读者已知：${c.readerText}${N}作者真相：${c.authorText || '（无）'}${N}揭示计划：${c.revealPlan || '（无）'}`
      }
    }
    case 'list_card_kinds': {
      const { lineId } = ctxLine(ctx)
      const kinds = store.listCardKinds(lineId)
      return {
        ok: true,
        summary: `${kinds.length} 个类别`,
        data: kinds.length
          ? kinds.map((k) => `【${k.kind}】${k.count} 张`).join(N)
          : '（还没有设定卡，用 save_card 存第一张即建类别）'
      }
    }
    case 'rename_card_kind': {
      const { lineId } = ctxLine(ctx)
      const oldKind = String(input.oldKind ?? '')
      const newKind = String(input.newKind ?? '')
      if (!oldKind || !newKind)
        return { ok: false, summary: '要传 oldKind 和 newKind', data: '要传 oldKind 和 newKind' }
      const n = store.renameCardKind(lineId, oldKind, newKind)
      return {
        ok: n > 0,
        summary:
          n > 0 ? `「${oldKind}」已并入「${newKind}」（${n} 张）` : `类别「${oldKind}」不存在`,
        data:
          n > 0
            ? `已把 ${n} 张卡从「${oldKind}」迁移到「${newKind}」。旧类别无卡后自动消失。`
            : `没有找到类别「${oldKind}」的卡（list_card_kinds 先看现有类别）`
      }
    }
    case 'list_characters': {
      const { lineId } = ctxLine(ctx)
      const q = typeof input.q === 'string' ? input.q : undefined
      const tagFilter = Array.isArray(input.tags) ? input.tags.map(String).filter(Boolean) : []
      let chars = store.listCharacters(lineId, { q })
      if (tagFilter.length > 0) {
        const want = new Set(tagFilter)
        chars = chars.filter((c) => c.tags.some((t) => want.has(t)))
      }
      const rows = input.brief
        ? chars.map(
            (c) =>
              `【${c.role || '人物'}】${c.name}${aliasTag(c)} (id=${c.id})${c.tags.length ? ` #${c.tags.join(' #')}` : ''}`
          )
        : chars.map((c) => {
            const st = Object.entries(c.state)
              .filter(([, v]) => v)
              .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
              .join(' ')
            const rel = c.relations.map((r) => `${r.to}(${r.label})`).join(' ')
            return `【${c.role || '人物'}${c.pinned ? '·钉' : ''}】${c.name}${aliasTag(c)} (id=${c.id})${c.tags.length ? ` #${c.tags.join(' #')}` : ''}：${st}${rel ? ` 关系：${rel}` : ''}`
          })
      // 无标签过滤时附全部标签索引（先看索引→再按标签查，两步走）
      let tagIndex = ''
      if (tagFilter.length === 0) {
        const counts = new Map<string, number>()
        for (const c of store.listCharacters(lineId))
          for (const t of c.tags) counts.set(t, (counts.get(t) ?? 0) + 1)
        const idx = [...counts.entries()]
          .sort((a, b) => b[1] - a[1])
          .map(([t, n]) => `${t}(${n})`)
          .join(' ')
        if (idx) tagIndex = `${N}◆ 标签索引：${idx}`
      }
      return {
        ok: true,
        summary: `查人物 ${chars.length} 人${input.brief ? '（仅名单）' : ''}${tagFilter.length ? `（标签 ${tagFilter.join('/')}）` : ''}`,
        data: rows.length ? rows.join(N) + tagIndex : `（没有匹配的人物）${tagIndex}`
      }
    }
    case 'get_character': {
      const { lineId } = ctxLine(ctx)
      const id = typeof input.characterId === 'string' ? input.characterId : ''
      let target = null
      if (id) {
        const hit = resolveCharacter(lineId, id)
        if (hit && 'result' in hit) return hit.result
        target = hit?.character ?? null
      }
      const name = input.name
      if (!target && typeof name === 'string' && name) {
        // 本名或别称都认：正文里叫「船娘」，作者和导演也多半这么叫
        const hit = byCallName(lineId, name)
        if (hit && 'shared' in hit) return sharedCallName(name, hit.shared)
        target = hit?.character ?? null
      }
      if (!target || target.lineId !== lineId) {
        return {
          ok: false,
          summary: '人物不存在',
          data: `人物 ${id || String(input.name ?? '')} 不存在（或不在当前线），先 list_characters 看名单`
        }
      }
      const rel = target.relations.map((r) => `${r.to}（${r.label}）`).join('；')
      const card = Object.keys(target.data).length
        ? JSON.stringify(target.data, null, 1)
        : '（无人设内容）'
      // 人物「知道 / 不知道」：系统按正文自动整理的已知清单（带章号），写作时别让他未卜先知
      const known = knowledgeText(lineId, target.id, store.KNOWLEDGE_CAP)
      return {
        ok: true,
        summary: `读人物「${target.name}」详情`,
        data: `【${target.role || '人物'}${target.pinned ? '·钉选' : ''}】${target.name} (id=${target.id})${N}〔标签〕${target.tags.join('、') || '（无）'}${N}〔别称〕${target.aliases.join('、') || '（无）'}（正文里对他的其他称呼，系统按正文自动整理，以正文为准）${N}〔人设〕${N}${card}${N}〔当前状态〕${N}${JSON.stringify(target.state, null, 1)}${N}〔关系〕${rel || '（无）'}${N}〔已知清单〕（系统按正文自动整理，以正文为准；不在这里的事他此刻还不知道，言行不能未卜先知）${N}${known || '（暂无记录）'}`
      }
    }
    case 'list_foreshadows': {
      const { lineId } = ctxLine(ctx)
      const status =
        input.status === 'open' || input.status === 'planned' || input.status === 'resolved'
          ? (input.status as ForeshadowStatus)
          : undefined
      const list = store.listForeshadows(lineId, status)
      const rows = list.map(
        (f) => `[${f.status}] ${f.title} (id=${f.id}, 优先级${f.priority})：${brief(f.detail, 80)}`
      )
      return {
        ok: true,
        summary: `查伏笔 ${list.length} 条`,
        data: rows.length ? rows.join(N) : '（没有匹配的伏笔）'
      }
    }
    case 'get_write_context': {
      const { book, lineId } = ctxLine(ctx)
      const data = writeContextOf(book, lineId)
      // 本线还没有前情梗概 / 事件时间线（或落后于章、或改过稿）：后台补建/补跑一次，不动这次返回的内容
      scheduleStoryRecap(lineId)
      scheduleEventExtraction(lineId)
      return { ok: true, summary: '取写作上下文', data }
    }
    case 'search_project': {
      const { lineId } = ctxLine(ctx)
      const q = typeof input.q === 'string' ? input.q.trim() : ''
      if (!q) return { ok: false, summary: '搜索词为空', data: 'q 不能为空' }
      const scope =
        input.scope === 'chapters' ||
        input.scope === 'cards' ||
        input.scope === 'characters' ||
        input.scope === 'foreshadows' ||
        input.scope === 'events'
          ? input.scope
          : undefined
      const res = searchProject(lineId, q, { scope })
      return {
        ok: true,
        summary: `搜「${q}」命中 ${res.count} 条${scope ? `（${scope}）` : ''}`,
        data: res.data
      }
    }
    case 'list_samples': {
      const book = ctxBook(ctx)
      const all = store.listSamples()
      const rows = all.map((s) => {
        const bound = book.sampleSources.includes(s.id) ? ' ★本书绑定' : ''
        const chapters = s.chapterCount ? `，${s.chapterCount} 章` : ''
        return `${s.name}（${s.chars}字${chapters}, id=${s.id}）${bound}`
      })
      return {
        ok: true,
        summary: `查范文 ${all.length} 本`,
        data: rows.length ? rows.join(N) : '（范文库为空）'
      }
    }
    case 'read_sample': {
      const book = ctxBook(ctx)
      const all = store.listSamples()
      const target = all.find(
        (s) =>
          (typeof input.sampleId === 'string' && s.id === input.sampleId) ||
          (typeof input.name === 'string' && s.name.includes(input.name))
      )
      const chosen = target ?? all.find((s) => book.sampleSources.includes(s.id))
      if (!chosen)
        return {
          ok: false,
          summary: '范文不存在',
          data: '没有匹配的范文，先 list_samples 看看有哪些'
        }
      const full = store.getSample(chosen.id)
      if (!full) return { ok: false, summary: '范文读取失败', data: `范文 ${chosen.name} 读取失败` }
      const total = full.content.length
      // 目录读法：先看卷名/章节名再定位
      if (input.toc === true) {
        const secs = store.listSampleSections(chosen.id)
        if (!secs.length)
          return {
            ok: true,
            summary: `《${chosen.name}》无章节目录`,
            data: `《${chosen.name}》共 ${total} 字，未解析出章节结构。可用 query 关键词检索或 offsetPct 百分比翻页。`
          }
        const chN = secs.filter((s) => s.kind === 'chapter').length
        const lines = secs
          .slice(0, 200)
          .map((s) => `${s.kind === 'chapter' ? '' : '§ '}${s.label}（${s.chars} 字）`)
        return {
          ok: true,
          summary: `《${chosen.name}》目录 ${chN} 章`,
          data: `《${chosen.name}》目录（${chN} 章，全文 ${total} 字；看完后用 chapter 章号直达对应章）：${N}${lines.join(N)}${secs.length > 200 ? `${N}…（节选前 200 节）` : ''}`
        }
      }
      const maxChars =
        typeof input.maxChars === 'number' ? Math.max(500, Math.min(8000, input.maxChars)) : 4000
      // 三种定位：章号直达 / 关键词搜节 / 百分比翻页
      let start = 0
      let loc = ''
      if (typeof input.chapter === 'number') {
        const secs = store.listSampleSections(chosen.id).filter((s) => s.kind === 'chapter')
        const sec = secs.find((s) => chapterNoOfLabel(s.label) === input.chapter)
        if (!sec)
          return {
            ok: false,
            summary: `《${chosen.name}》没有第 ${input.chapter} 章`,
            data: `没找到第 ${input.chapter} 章。该书共 ${secs.length} 章：${secs
              .slice(0, 30)
              .map((s) => s.label)
              .join('；')}${secs.length > 30 ? '…' : ''}`
          }
        start = sec.start
        loc = `【范文《${chosen.name}》· ${sec.label}】`
      } else if (typeof input.query === 'string' && input.query.trim()) {
        const hit = store.searchSampleSections(chosen.id, full.content, input.query.trim())
        if (hit.offset < 0)
          return {
            ok: false,
            summary: `《${chosen.name}》里没有「${input.query}」`,
            data: `没搜到「${input.query}」。可用 list_samples 换一本，或用 offsetPct 翻页。`
          }
        start = hit.offset
        loc = hit.snippet
          ? `【范文《${chosen.name}》· 「${input.query}」命中片段：…${hit.snippet}…】`
          : `【范文《${chosen.name}》· ${hit.section?.label ?? ''}（含「${input.query}」）】`
      } else {
        const pct =
          typeof input.offsetPct === 'number' ? Math.max(0, Math.min(99, input.offsetPct)) : 0
        start = Math.floor((total * pct) / 100)
        loc = `【范文《${chosen.name}》第 ${start + 1} 字起 / 共 ${total} 字（${pct}% 处）】`
      }
      const end = Math.min(total, start + maxChars)
      const pos = loc || `【范文《${chosen.name}》第 ${start + 1}-${end} 字 / 共 ${total} 字】`
      return {
        ok: true,
        summary: `读《${chosen.name}》${start + 1}-${end} 字`,
        data: `${pos}${N}${full.content.slice(start, end)}`
      }
    }
    case 'save_card': {
      const { lineId } = ctxLine(ctx)
      const checked = checkEvidence(ctx, input, lineId)
      if (checked.failure) return checked.failure
      const card = store.saveCard({
        id: typeof input.id === 'string' && input.id ? input.id : undefined,
        lineId,
        kind: typeof input.kind === 'string' ? (input.kind as CardKind) : undefined,
        title: typeof input.title === 'string' ? input.title : undefined,
        readerText: typeof input.readerText === 'string' ? input.readerText : undefined,
        authorText: typeof input.authorText === 'string' ? input.authorText : undefined,
        revealPlan: typeof input.revealPlan === 'string' ? input.revealPlan : undefined,
        // 结构化数据与标签：传了就整体替换（store 层未传保留原值）
        data: isRecord(input.data) ? input.data : undefined,
        pinned: typeof input.pinned === 'boolean' ? input.pinned : undefined,
        tags: Array.isArray(input.tags) ? (input.tags as string[]) : undefined
      })
      if (!card)
        return { ok: false, summary: '保存设定卡失败', data: '保存失败：卡不存在或参数无效' }
      return {
        ok: true,
        summary: `${input.id ? '改' : '建'}设定卡「${card.title}」${card.pinned ? '（钉选）' : ''}`,
        data: `已保存【${card.kind}】${card.title} (id=${card.id})`
      }
    }
    case 'save_character': {
      const { lineId } = ctxLine(ctx)
      // id 字段传的是本名/别称也认（模型常这么填）；解析不了才当「不存在」报错
      let rawId = typeof input.id === 'string' && input.id ? input.id : ''
      if (rawId) {
        const hit = resolveCharacter(lineId, rawId)
        if (hit && 'result' in hit) return hit.result
        if (hit?.character) rawId = hit.character.id
      }
      const isNew = !rawId
      // relations 是关系网保留键，不进活状态（顶层的 relations 参数才是正道）
      const initialState = (input.state as CharacterState) ?? undefined
      const droppedStateRelations = Boolean(initialState && 'relations' in initialState)
      if (initialState && droppedStateRelations) delete initialState.relations
      const ch = store.saveCharacter({
        id: isNew ? undefined : rawId,
        lineId,
        name: typeof input.name === 'string' && input.name ? input.name : undefined,
        role: typeof input.role === 'string' ? input.role : undefined,
        // data/tags 仅新建时作初值；已有人物走 update_character_data/tags（防全量覆盖）
        data: isNew ? ((input.data as Record<string, unknown>) ?? undefined) : undefined,
        tags: isNew && Array.isArray(input.tags) ? (input.tags as string[]) : undefined,
        // 活状态同理：写作过程中由 patch_character_state 逐步演进，改元信息不能顺手抹掉
        state: isNew ? initialState : undefined,
        relations: (input.relations as Character['relations']) ?? undefined,
        pinned: typeof input.pinned === 'boolean' ? input.pinned : undefined
      })
      if (!ch) return { ok: false, summary: '保存人物失败', data: '保存失败：人物不存在或参数无效' }
      return {
        ok: true,
        summary: `${isNew ? '建' : '改'}人物「${ch.name}」`,
        data: `已保存 ${ch.name}（${ch.role || '人物'}）(id=${ch.id})${droppedStateRelations ? '；已忽略 state.relations（关系网走 relations 参数）' : ''}`
      }
    }
    case 'update_character_tags': {
      const { lineId } = ctxLine(ctx)
      const id = typeof input.id === 'string' ? input.id : ''
      const hit = id ? resolveCharacter(lineId, id) : null
      if (hit && 'result' in hit) return hit.result
      const target = hit?.character ?? null
      if (!target || target.lineId !== lineId) {
        return { ok: false, summary: '人物不存在', data: `人物 ${id} 不存在（或不在当前线）` }
      }
      const ch = store.updateCharacterTags(target.id, {
        add: Array.isArray(input.add) ? (input.add as string[]) : undefined,
        delete: Array.isArray(input.delete) ? (input.delete as string[]) : undefined
      })
      return {
        ok: true,
        summary: `改「${target.name}」标签`,
        data: `已更新 ${target.name} 标签：${JSON.stringify(ch?.tags ?? [])}`
      }
    }
    case 'update_character_data': {
      const { lineId } = ctxLine(ctx)
      const id = typeof input.id === 'string' ? input.id : ''
      const hit = id ? resolveCharacter(lineId, id) : null
      if (hit && 'result' in hit) return hit.result
      const target = hit?.character ?? null
      if (!target || target.lineId !== lineId) {
        return {
          ok: false,
          summary: '人物不存在',
          data: `人物 ${id} 不存在（或不在当前线），先 list_characters 看名单`
        }
      }
      const merge = (input.merge as Record<string, unknown>) ?? {}
      const deleteKeys = Array.isArray(input.delete)
        ? (input.delete as unknown[]).filter((k): k is string => typeof k === 'string' && !!k)
        : []
      if (!Object.keys(merge).length && !deleteKeys.length) {
        return {
          ok: false,
          summary: '没有改动',
          data: 'merge 和 delete 至少传一个：merge 是要合并的顶层键值，delete 是要删的顶层人设键。'
        }
      }
      const deleted = deleteKeys.filter((k) => k in target.data)
      const ch = store.updateCharacterData(target.id, merge, deleteKeys)
      // 回执回显改后的键值：模型不必再 get 一整份人设验证（线上实锤：改完再 get 回读）
      const echo = Object.entries(merge).map(
        ([k, v]) => `「${k}」= ${clip(JSON.stringify(v) ?? '', 200)}`
      )
      return {
        ok: true,
        summary: `改「${target.name}」人设`,
        data: `已合并人设键：${Object.keys(merge).join('、') || '(无)'}；已删人设键：${deleted.join('、') || '(无)'}；现有人设键：${Object.keys(ch?.data ?? {}).join('、')}${echo.length || deleted.length ? `${N}${[...echo, ...deleted.map((k) => `「${k}」已删除`)].join(N)}` : ''}`
      }
    }
    case 'patch_character_state': {
      const { lineId } = ctxLine(ctx)
      const patch = (input.patch as CharacterState) ?? {}
      // relations 是关系网保留键，不进活状态（顶层的 save_character relations 参数才是正道）
      if ('relations' in patch) {
        return {
          ok: false,
          summary: '活状态不放关系网',
          data: 'relations 是关系网保留键，不进活状态。改关系网用 save_character 的 relations 参数（[{to,label}] 整体替换）。'
        }
      }
      let target = null
      const id = typeof input.characterId === 'string' ? input.characterId : ''
      if (id) {
        const hit = resolveCharacter(lineId, id)
        if (hit && 'result' in hit) return hit.result
        target = hit?.character ?? null
      }
      const patchName = input.name
      if (!target && typeof patchName === 'string' && patchName) {
        const hit = byCallName(lineId, patchName)
        if (hit && 'shared' in hit) return sharedCallName(patchName, hit.shared)
        target = hit?.character ?? null
      }
      if (!target || target.lineId !== lineId) {
        return {
          ok: false,
          summary: '人物不存在',
          data: `人物 ${id || String(input.name ?? '')} 不存在（或不在当前线）`
        }
      }
      store.patchCharacterStates([{ id: target.id, patch }])
      const after = store.getCharacter(target.id)
      return {
        ok: true,
        summary: `更新「${target.name}」状态`,
        data: `已更新 ${target.name} 活状态：${JSON.stringify(after?.state ?? {})}`
      }
    }
    case 'save_foreshadow': {
      const { lineId } = ctxLine(ctx)
      const checked = checkEvidence(ctx, input, lineId)
      if (checked.failure) return checked.failure
      const isNew = !(typeof input.id === 'string' && input.id)
      const planted =
        typeof input.plantedChapterId === 'string' ? input.plantedChapterId : undefined
      const f = store.saveForeshadow({
        id: isNew ? undefined : (input.id as string),
        lineId,
        title: typeof input.title === 'string' && input.title ? input.title : undefined,
        detail: typeof input.detail === 'string' ? input.detail : undefined,
        // 写章任务里沉淀的新伏笔：没指定埋设章时，默认埋在原句所在的这一章
        plantedChapterId: planted ?? (isNew ? checked.chapter?.id : undefined),
        plannedChapterId:
          typeof input.plannedChapterId === 'string' ? input.plannedChapterId : undefined,
        resolvedChapterId:
          typeof input.resolvedChapterId === 'string' ? input.resolvedChapterId : undefined,
        status:
          input.status === 'open' || input.status === 'planned' || input.status === 'resolved'
            ? (input.status as ForeshadowStatus)
            : undefined,
        priority: typeof input.priority === 'number' ? input.priority : undefined
      })
      if (!f) return { ok: false, summary: '保存伏笔失败', data: '保存失败：伏笔不存在或参数无效' }
      return {
        ok: true,
        summary: `${input.id ? '改' : '埋'}伏笔「${f.title}」（${f.status}）`,
        data: `已保存伏笔 [${f.status}] ${f.title} (id=${f.id})${
          !planted && isNew && checked.chapter ? `，埋设章记为${checked.label}` : ''
        }`
      }
    }
    case 'update_book_config': {
      const b = store.updateBook(ctx.bookId, {
        title: typeof input.title === 'string' ? input.title : undefined,
        intro: typeof input.intro === 'string' ? input.intro : undefined,
        styleName: typeof input.styleName === 'string' ? input.styleName : undefined,
        styleNotes: typeof input.styleNotes === 'string' ? input.styleNotes : undefined,
        styleSample: typeof input.styleSample === 'string' ? input.styleSample : undefined,
        targetWords: typeof input.targetWords === 'number' ? input.targetWords : undefined,
        redlines: Array.isArray(input.redlines) ? (input.redlines as string[]) : undefined,
        positiveWords: Array.isArray(input.positiveWords)
          ? (input.positiveWords as string[])
          : undefined,
        negativeWords: Array.isArray(input.negativeWords)
          ? (input.negativeWords as string[])
          : undefined
      })
      if (!b) return { ok: false, summary: '改配置失败', data: '更新书配置失败' }
      return {
        ok: true,
        summary: `改书配置`,
        data: `配置已更新：红线 ${b.redlines.length} 条 / 正向词 ${b.positiveWords.length} / 负向词 ${b.negativeWords.length} / 目标 ${b.targetWords} 字`
      }
    }
    case 'patch_recap': {
      const b = ctxBook(ctx)
      const wanted =
        typeof input.lineId === 'string' && input.lineId ? input.lineId : b.activeLineId
      const line = wanted ? store.getLine(wanted) : null
      if (!line || line.bookId !== ctx.bookId)
        return {
          ok: false,
          summary: '剧情线不存在',
          data: `没有 id 为「${wanted ?? ''}」的剧情线（或是别的书的线），用 list_lines 查。`
        }
      const raw = input.edits
      if (!Array.isArray(raw) || !raw.length || raw.length > PATCH_MAX)
        return {
          ok: false,
          summary: '修改列表无效',
          data: `edits 要是 1–${PATCH_MAX} 条 {find, replace} 的数组（这次传了${
            Array.isArray(raw) ? ` ${raw.length} 条` : '非数组'
          }）。`
        }
      // 逐条校验后才写：缺 replace 的半截 edit 若按「删除」套用，等于悄悄删梗概
      const edits: RecapPatch[] = []
      for (const e of raw) {
        const find = (e as { find?: unknown } | null)?.find
        const replace = (e as { replace?: unknown } | null)?.replace
        if (!isRecord(e) || typeof find !== 'string' || !find.trim() || typeof replace !== 'string')
          return {
            ok: false,
            summary: '修改列表无效',
            data: '每条 edit 都要同时给 find（梗概原文的非空引文）与 replace（改后文本；要删除传空串 ""）。这次没有改动任何内容，修正后重发。'
          }
        edits.push({ find: find.trim(), replace: replace.trim() })
      }
      const running = store.getRunningMemory(line.id)
      if (!running)
        return {
          ok: false,
          summary: '还没有前情梗概',
          data: `「${line.name}」还没有前情梗概（还没有章节，或入书后还没在后台建好）。先调 get_write_context（取上下文时会在后台补建），稍后再改。`
        }
      // 全部命中才写、任一未命中整批不写：回没命中的与当前原文，模型照着再发
      const miss = (missing: string[]): ToolResult => ({
        ok: false,
        summary: '没命中原文',
        data: `${missing.length} 处 find 在当前前情梗概里找不到，整批没有写入：${missing
          .map((f) => `「${brief(f, 30)}」`)
          .join('、')}。find 必须逐字照抄梗概原文。当前梗概原文如下，照它再发：\n${clip(
          running.content,
          RECAP_CLIP
        )}`
      })
      const missing = edits.filter((e) => !running.content.includes(e.find)).map((e) => e.find)
      if (missing.length) return miss(missing)
      const r = applyRecapPatch(line.id, edits)
      if (!r.ok) return miss(r.missing)
      const list = edits
        .map((e) => `「${e.find}」→${e.replace ? `「${e.replace}」` : '（删除）'}`)
        .join('\n')
      if (r.queued)
        return {
          ok: true,
          summary: '改前情梗概：已排队',
          data: `这 ${edits.length} 处修改都已核对命中当前原文；这条线的前情梗概正在后台更新，这一步更新结束后立即套用（届时原文若已被改写则不套、只记日志）。当前梗概：\n${clip(
            r.content,
            RECAP_CLIP
          )}`,
          card: `前情梗概正在后台更新，这 ${edits.length} 处修改排在其后套用：\n${list}`
        }
      return {
        ok: true,
        summary: `改前情梗概：${r.hits} 处`,
        data: `已改 ${r.hits} 处。改后的前情梗概：\n${clip(r.content, RECAP_CLIP)}`,
        card: `改了 ${r.hits} 处：\n${list}`
      }
    }
    case 'update_event': {
      const id = typeof input.eventId === 'string' ? input.eventId.trim() : ''
      if (!id) return refuse('要传 eventId', '要传 eventId（list_events 返回里的 id）。')
      const del = input.delete === true
      const descRaw = typeof input.description === 'string' ? input.description : undefined
      const kindRaw = typeof input.kind === 'string' ? input.kind.trim() : undefined
      const placeRaw = typeof input.place === 'string' ? input.place : undefined
      const charsGiven = input.characters !== undefined && input.characters !== null
      if (
        del &&
        (descRaw !== undefined || kindRaw !== undefined || charsGiven || placeRaw !== undefined)
      )
        return refuse(
          '删除与其他修改不能同一次提交',
          'delete:true 这一条只删事件，description / kind / characters / place 的修改另发一次 update_event。'
        )
      if (
        !del &&
        descRaw === undefined &&
        kindRaw === undefined &&
        !charsGiven &&
        placeRaw === undefined
      )
        return refuse(
          '没有给出任何修改',
          'description / kind / characters / place 至少传一个要改的字段，或 delete:true 删除这条事件。'
        )
      const ev = store.getEvent(id)
      if (!ev)
        return {
          ok: false,
          summary: '事件不存在',
          data: `事件 id「${brief(id, 40)}」不存在，先用 list_events 查当前事件与 id。`
        }
      const chapter = store.getChapter(ev.chapterId)
      const label = chapter ? chapterLabel(chapter) : `章 id=${ev.chapterId}`
      if (del) {
        store.deleteEvent(id)
        console.log(
          `[archive] 导演删除事件（${label}）：「${brief(ev.description, 60)}」(id=${id})；已落库的人物所知保留`
        )
        return {
          ok: true,
          summary: `删事件「${brief(ev.description, 30)}」`,
          data: `已删除事件「${ev.description}」(id=${id})（${label}）。已落库的人物「得知」清单不受影响（那是人物记忆，不随事件删除）。${N}${EVENT_REMIND}`,
          card: `已删除：[${ev.kind}] ${brief(ev.description, 60)}`
        }
      }
      const patch: store.EventPatch = {}
      const changes: string[] = []
      if (descRaw !== undefined) {
        const d = descRaw.trim()
        if (!d) return refuse('描述不能是空白', 'description 要写一句话描述事件。')
        patch.description = d
        changes.push(`描述 →「${d}」`)
      }
      if (kindRaw !== undefined) {
        const k = parseEventKind(kindRaw)
        if ('problem' in k) return refuse('kind 不认识', k.problem)
        patch.kind = k.kind
        changes.push(`类型 → ${k.kind}`)
      }
      if (charsGiven) {
        const c = parseEventCharacters(input.characters)
        if ('problem' in c) return refuse('characters 不认识', c.problem)
        patch.characters = c.names
        changes.push(`人物 → ${c.names.join('、')}`)
      }
      if (placeRaw !== undefined) {
        patch.place = placeRaw.trim()
        changes.push(`地点 →「${patch.place || '（无）'}」`)
      }
      const updated = store.updateEvent(id, patch)
      if (!updated)
        return {
          ok: false,
          summary: '事件不存在',
          data: `事件 id「${brief(id, 40)}」不存在（可能刚被后台重抽换掉），先用 list_events 查当前事件与 id。`
        }
      console.log(`[archive] 导演修改事件（${label}）：${changes.join('；')}（id=${id}）`)
      return {
        ok: true,
        summary: `改事件（${label}）：${changes.length} 处`,
        data: `已改 ${changes.length} 处：${N}${changes.map((c) => `· ${c}`).join(N)}${N}改后这条事件：${N}${eventRow(updated)}${N}${EVENT_REMIND}`,
        card: changes.join('；')
      }
    }
    case 'update_chapter_guide': {
      const { lineId } = ctxLine(ctx)
      // 「第 N 章」按这一章所在线的有效章序列算（按 id 直达的章可以在别的线上）
      const positionOf = (chapter: Chapter): number =>
        store.effectiveChapters(chapter.lineId).findIndex((c) => c.id === chapter.id) + 1
      const ref = input.chapterId
      const resolved = typeof ref === 'string' && ref.trim() ? resolveChapterRef(lineId, ref) : null
      if (resolved && 'problem' in resolved)
        return { ok: false, summary: '章节不存在', data: resolved.problem }
      const chapter = resolved ? resolved.chapter : null
      const label = chapter ? `第 ${positionOf(chapter)} 章《${chapter.title}》` : '下一章'
      const current = chapter ? chapter.guide : (store.getLine(lineId)?.nextGuide ?? '')
      const write = (text: string): void => {
        if (chapter) store.setChapterGuide(chapter.id, text)
        else store.setNextGuide(lineId, text)
      }
      const setGiven = typeof input.set === 'string'
      const appendGiven = typeof input.append === 'string'
      const clear = input.clear === true
      const decline = (data: string): ToolResult => refuse('章节指引没有改', data)
      if (Number(setGiven) + Number(appendGiven) + Number(clear) !== 1)
        return decline(
          'set / append / clear 必须恰好传一个：append=在末尾加一段（作者追加要求），set=整体替换，clear=true=清空。'
        )
      const lengthProblem = (text: string): string | null =>
        !text
          ? '内容不能是空白：写清对这一章的要求。'
          : text.length > GUIDE_MAX
            ? `这段有 ${text.length} 字，超过上限 ${GUIDE_MAX} 字：只留必须照办的要求，长的话分几次 append。`
            : null
      /** 改完的回执：目标 + 操作 + 改后全文给模型；改动片段给作者 */
      const done = (next: string, action: string, card: string): ToolResult => ({
        ok: true,
        summary: `章节指引（${label}）：${action}`,
        data: `${label}的章节指引${action}（现在 ${next.length} 字）。当前全文：\n${
          next.trim() ? clipGuide(next.trim()) : '（空）'
        }`,
        card
      })
      if (clear) {
        write('')
        return done(
          '',
          '已清空',
          current.trim()
            ? `已清空。原来的指引：\n${current.trim()}`
            : '已清空（这份指引本来就是空的）。'
        )
      }
      const text = ((setGiven ? input.set : input.append) as string).replaceAll('\r\n', '\n').trim()
      const problem = lengthProblem(text)
      if (problem) return decline(problem)
      if (setGiven) {
        write(text)
        return done(text, '已整体替换', `改成：\n${text}`)
      }
      const appended = appendGuide(current, text)
      if (appended === 'duplicate')
        return {
          ok: true,
          summary: `章节指引（${label}）：已有`,
          data: `${label}的章节指引末段已经是这段，没有重复追加。当前全文：\n${clipGuide(current)}`,
          card: `末段已经是这段，没有重复追加：\n${text}`
        }
      if (appended === 'too_long')
        return decline(
          `追加后会有 ${current.trim().length + 2 + text.length} 字，超过上限 ${GUIDE_MAX} 字：先 set 精简现有指引，或把这段缩短。`
        )
      write(appended)
      return done(appended, '已追加一段', `追加：\n${text}`)
    }
    case 'list_lines': {
      const b = ctxBook(ctx)
      const lines = store.listLines(ctx.bookId)
      const rows = lines.map((l) => {
        const forkCh = l.forkChapterId ? store.getChapter(l.forkChapterId) : null
        const fork = forkCh ? `，分叉自《${forkCh.title}》之后` : l.parentLineId ? '' : '（主干）'
        const star = l.id === b.activeLineId ? '★当前 ' : ''
        return `${star}「${l.name}」 ${store.listChapters(l.id).length} 章${fork} (id=${l.id})${l.note ? ` 备注：${brief(l.note, 60)}` : ''}`
      })
      return {
        ok: true,
        summary: `查剧情线 ${lines.length} 条`,
        data: `《${b.title}》剧情线（★=正在写的线）：${N}${rows.join(N)}${N}写作发生在激活线尾部；切线用 switch_line，从某章后开新线用 fork_line。`
      }
    }
    case 'fork_line': {
      const b = ctxBook(ctx)
      const line = store.forkLine(
        ctx.bookId,
        String(input.forkChapterId ?? ''),
        typeof input.name === 'string' && input.name ? input.name : `新线${Date.now() % 1000}`,
        'agent 开线'
      )
      if (!line) return { ok: false, summary: '开线失败', data: '开新线失败：分叉章不存在' }
      return {
        ok: true,
        summary: `开新线「${line.name}」并切入`,
        data: `已从分叉点开出新线「${line.name}」(id=${line.id}) 并设为激活线，设定已整体拷贝，此后各线独立演化。当前书：${b.title}`
      }
    }
    case 'switch_line': {
      const ok = store.activateLine(ctx.bookId, String(input.lineId ?? ''))
      if (!ok) return { ok: false, summary: '切线失败', data: '切换激活线失败：线不存在' }
      const b = ctxBook(ctx)
      const line = store.activeLine(b)
      return {
        ok: true,
        summary: `切到「${line?.name ?? '?'}」`,
        data: `激活线已切换为「${line?.name}」(id=${line?.id})`
      }
    }
    case 'delete_card': {
      const id = String(input.cardId ?? '')
      const c = store.getCard(id)
      if (!c) return { ok: false, summary: '设定卡不存在', data: '设定卡不存在' }
      snapshotDb(`del-card`)
      store.deleteCard(id)
      return {
        ok: true,
        summary: `删设定卡「${c.title}」`,
        data: `已删除设定卡「${c.title}」（已自动快照）`
      }
    }
    case 'delete_character': {
      const id = String(input.characterId ?? '')
      const c = store.getCharacter(id)
      if (!c) return { ok: false, summary: '人物不存在', data: '人物不存在' }
      snapshotDb(`del-char`)
      store.deleteCharacter(id)
      return {
        ok: true,
        summary: `删人物「${c.name}」`,
        data: `已删除人物「${c.name}」（已自动快照）`
      }
    }
    case 'delete_foreshadow': {
      const id = String(input.foreshadowId ?? '')
      const f = store.getForeshadow(id)
      if (!f) return { ok: false, summary: '伏笔不存在', data: '伏笔不存在' }
      snapshotDb(`del-fore`)
      store.deleteForeshadow(id)
      return {
        ok: true,
        summary: `删伏笔「${f.title}」`,
        data: `已删除伏笔「${f.title}」（已自动快照）`
      }
    }
    case 'delete_last_chapter': {
      const { lineId } = ctxLine(ctx)
      const chapters = store.effectiveChapters(lineId)
      const last = store.listChapters(lineId).pop()
      if (!last) return { ok: false, summary: '没有可删的章', data: '当前线没有章节' }
      if (last.id !== chapters[chapters.length - 1]?.id) {
        return {
          ok: false,
          summary: '只能删本线末章',
          data: `末章《${last.title}》不是当前故事序列的最后一章（分叉线上有后续章节），不能删`
        }
      }
      const fork = store.forkPointOf(last.id)
      if (fork) {
        return {
          ok: false,
          summary: '这一章是分叉线的起点',
          data: `《${last.title}》是分叉线「${fork.name}」的起点，不能删；要删请先删那条分叉线`
        }
      }
      snapshotDb(`del-chapter`)
      const removed = store.deleteLastChapter(lineId)
      if (!removed) return { ok: false, summary: '删除失败', data: '删除失败' }
      // 前情梗概若盖到了被删的章已被一并删掉：立刻在后台按现有章重建，不等下一次取上下文
      scheduleStoryRecap(lineId)
      // 被删章的事件随章删除；本线若还有没抽过事件的章，顺手在后台补上
      scheduleEventExtraction(lineId)
      return {
        ok: true,
        summary: `撤回《${removed.title}》`,
        data: `已删除末章《${removed.title}》（已自动快照），可重新写这一章`
      }
    }
    default:
      return { ok: false, summary: `未知工具 ${name}`, data: `没有名为 ${name} 的工具` }
  }
}

function writeContextOf(book: Book, lineId: string): string {
  return `${book.title} 当前线写作上下文：${N}${buildWriteContext(book, lineId)}`
}
