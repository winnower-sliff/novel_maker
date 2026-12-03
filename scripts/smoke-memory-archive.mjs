// 全书档案冒烟（长期记忆阶段二）：旧库迁移后旧数据都在、入书后事件落库且原句校验、人物已知清单（追加 / 去重 / 上限）、
// 分词检索命中带章号与出处、短词 LIKE 兜底、只在纪要或标题里命中的标注、改稿后重抽与索引更新、删末章同步删、
// 分叉线的章序号与所知继承、相关前情注入、没有 FTS5 时的兜底打分、抽取失败不崩且冷却。
// 阶段二补强：人物别称（抽取记下并逐字核对、按本名查到用别称写的段落并带标注、相关前情认得出别称、分叉带走、只增不删）、
// 已知清单必答与补问（最多一次、仍为空只记日志、原句照旧核对）、丢弃原句进日志、摘句必须人物 × 关键词同段共现、
// v3 库带着档案数据升到 v4 一行不少。
// 三轮修正：正文有报名字 / 亮身份的字面迹象而已知的「得知」里没有姓名 / 身份类事实时补问一次并救回「X得知Y名叫Z」；
// 没有迹象、已有姓名类所知、人物表里没人出场时不补问；补问没补回只记日志。
// 不起 dist 服务——直接调 dist 里的模块，模型请求打到本进程内的桩（端口 3978）。
// 须先 npm run build（冒烟打的是 dist）。

import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { removeTempDir } from './temp-dir.mjs'

const root = process.cwd()
const STUB_PORT = 3978
const DATA = mkdtempSync(join(tmpdir(), 'nm-archive-smoke-'))
process.env.NM_DATA_DIR = DATA
writeFileSync(
  join(DATA, 'settings.json'),
  JSON.stringify({
    server: { port: STUB_PORT },
    provider: 'custom',
    profiles: {
      custom: { baseUrl: `http://127.0.0.1:${STUB_PORT}/v1`, defaultModel: 'stub-model' }
    },
    apiKeys: { custom: 'stub-key' }
  })
)

let failed = 0
let passed = 0
const ok = (name, cond) => {
  if (cond) passed++
  else failed++
  console.log(`  ${cond ? '✓' : '✗'} ${name}`)
}
/** 跑一段并收走期间的 warn / log（日志留痕的断言用）；跑完原样还回去，断言放在外面写 */
const captureLogs = async (fn) => {
  const warn = console.warn
  const log = console.log
  const warnings = []
  const logs = []
  console.warn = (...args) => warnings.push(args.join(' '))
  console.log = (...args) => logs.push(args.join(' '))
  try {
    await fn()
  } finally {
    console.warn = warn
    console.log = log
  }
  return { warnings, logs }
}
const url = (file) => pathToFileURL(join(root, 'dist/main', file)).href
const dbMod = await import(url('db.js'))
const store = await import(url('store.js'))

const now = Date.now()
const CONTENT_1 =
  '林晚蹲在渡口的石阶上，把那只黑陶罐从淤泥里刨出来。\n\n罐底刻着一个「沈」字，她用袖子擦了三遍。\n\n远处沈舟的船刚靠岸。'
const SUMMARY_1 = '林晚在渡口捡到黑陶罐。'
const CONTENT_2 =
  '蓑衣老船工提灯下舱，径直站在蔗糖筐前。\n\n「小子，盐帮悬赏你的画像。」\n\n林岸的手在暗处扣紧了刀柄。'
const SUMMARY_2 = '老船工点破悬赏。'
const CONTENT_3 = '来人穿着一身灰色的袍子，站在船头不肯坐下。'
const SUMMARY_3 = '灰袍人现身。'
// 阶段二补强的样本：船娘 / 三娘 = 柳三娘的别称，艄公 = 阿大、阿二的别称；第 A 章通篇不出现这几个本名——
// 这些别称都是这一章才报上来的，补问的「出场人物 ≥2」要把它们算进去才数得够
const CONTENT_A =
  '船娘把橹一横，拦在沈青梧跟前。\n\n「三娘的船，不渡空手的人。」她把乌篷船的缆绳系上了桩。\n\n两个艄公从跳板上退开，让出一条道，口里唤她梢婆。'
const CONTENT_B = '柳三娘把乌篷船撑到对岸，收了三文钱。\n\n沈青梧在船头看了一路。'
// 摘句规则用：第 1 段只有人物、第 3 段只有「码头」、第 4 段只有「乌篷船」，都凑不成「人物 × 关键词」或「两个关键词」
const CONTENT_C =
  '沈青梧回到渡口，把湿透的外袍拧了拧。\n\n沈青梧想起乌篷船夜里不走的事，转身去了码头。\n\n码头上的灯笼一盏一盏灭了。\n\n乌篷船的缆绳松了。'
// 二轮修正的样本：沈青梧报了名号、顾长风自报字号、裴小川喊了半声「师父——」（截断的残词）、船娘在船尾听见
const CONTENT_D =
  '沈青梧在船头报了名号：「在下沈青梧，渡口账房的先生。」\n\n顾长风接过名帖，唤他沈师傅，又说：「顾某字号长风。」\n\n「师父——」后生裴小川喊了一声，被浪声打断。\n\n船娘在船尾听见，知道账房姓沈。'
const CONTENT_E = '三娘问艄公：「阿大，几点了？」阿二在旁笑。'
// 三轮修正的样本：F 有人报名字（主抽取却只记下一条低价值所知——按「全空」规则不会补问），G 没有报名字的迹象，
// H 有迹象但主抽取已记下姓名类所知，I 有迹象但人物表里没有人出场
const CONTENT_F =
  '船娘在船尾问那人的名字。\n\n「在下顾某，字号长风。」顾长风把名帖递过来。\n\n船娘点点头，又低头去解缆绳。'
const CONTENT_G = '顾长风把名帖收进袖里，柳三娘撑船离了岸。'
const CONTENT_H = '「在下裴小川，是账房先生沈青梧的学徒。」后生报了名号，顾长风记下了。'
const CONTENT_I = '那人对着江水报了名字，声音被风吹散了。'

// ── ① 旧结构造库：先用现行代码建一个全新库，再把阶段二加的表全删掉、人物别称列删掉、版本号退回 2，灌入旧数据 ──
dbMod.getDb()
dbMod.closeDb()
const raw = new DatabaseSync(join(DATA, 'novel.db'))
for (const t of ['archive_marks', 'character_knowledge', 'events'])
  raw.exec(`DROP TABLE IF EXISTS ${t}`)
raw.exec('ALTER TABLE characters DROP COLUMN aliases')
raw.exec('PRAGMA user_version = 2')
raw
  .prepare(
    'INSERT INTO books (id, title, active_line_id, draft, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)'
  )
  .run('old-book', '老书', 'old-line', now, now)
raw
  .prepare('INSERT INTO lines (id, book_id, name, created_at) VALUES (?, ?, ?, ?)')
  .run('old-line', 'old-book', '主线', now)
const oldCh = raw.prepare(
  'INSERT INTO chapters (id, line_id, parent_chapter_id, order_no, title, content, word_count, summary, meta, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)'
)
const seed = [
  ['old-ch1', '', 1, '渡口', CONTENT_1, SUMMARY_1],
  ['old-ch2', 'old-ch1', 2, '夜航', CONTENT_2, SUMMARY_2],
  ['old-ch3', 'old-ch2', 3, '灰袍人', CONTENT_3, SUMMARY_3]
]
for (const [i, [id, parent, no, title, content, summary]] of seed.entries())
  oldCh.run(id, 'old-line', parent, no, title, content, summary, '{}', now + i, now + i)
raw
  .prepare(
    "INSERT INTO characters (id, book_id, line_id, name, role, data, state, relations, pinned, tags, created_at, updated_at) VALUES (?, ?, ?, ?, ?, '{}', '{}', '[]', 0, '[]', ?, ?)"
  )
  .run('old-p1', 'old-book', 'old-line', '林晚', '主角', now, now)
raw
  .prepare(
    "INSERT INTO cards (id, book_id, line_id, kind, title, reader_text, author_text, reveal_plan, data, pinned, tags, created_at, updated_at) VALUES (?, ?, ?, 'item', ?, ?, '', '', '{}', 0, '', ?, ?)"
  )
  .run('old-c1', 'old-book', 'old-line', '黑陶罐', '渡口淤泥里出土的黑陶罐', now, now)
raw
  .prepare(
    "INSERT INTO foreshadows (id, book_id, line_id, title, detail, created_at, updated_at) VALUES (?, ?, ?, ?, '', ?, ?)"
  )
  .run('old-f1', 'old-book', 'old-line', '断刀的来历', now, now)
raw
  .prepare(
    "INSERT INTO memories (id, line_id, from_order, to_order, content, created_at, kind, last_chapter_id) VALUES (?, ?, 13, 16, ?, ?, 'legacy', '')"
  )
  .run('old-mem-1', 'old-line', '旧压缩块甲：林岸离开雾津港。', now)
raw.close()

// ── 本进程内的模型桩：按系统提示的身份应答 ──────────────────────────────────
const seen = []
let archiveCalls = 0
let knowledgeCalls = 0
/** 下一次（或接下来几次）抽取调用的应答；空则按章题给默认应答 */
const archiveQueue = []
/** 已知清单补问（身份行「你是人物所知记录员」）的应答；空则回空清单 */
const knowledgeQueue = []
const defaultArchive = (user) => {
  // 第 1 章：一条合规（带林晚的「得知」）、一条原句对不上（丢弃）、一条得知者不在人物表（不记）
  if (user.includes('《渡口》'))
    return {
      events: [
        {
          type: 'foreshadow',
          characters: ['林晚'],
          place: '渡口',
          desc: '林晚捡到黑陶罐，罐底有沈字',
          evidence: '罐底刻着一个「沈」字，她用袖子擦了三遍。',
          learned: [{ character: '林晚', fact: '黑陶罐罐底刻着沈字' }]
        },
        {
          // 原句对不上被丢弃的那条不挂 learned：挂了就按二轮修正触发补问（见下面「通名」那一章），这里只验「有内容就不补问」
          type: 'event',
          characters: ['林晚'],
          place: '渡口',
          desc: '这条的原句是编的',
          evidence: '林晚在码头上买了一把新伞。'
        },
        {
          type: 'relation',
          characters: ['林晚', '沈舟'],
          place: '渡口',
          desc: '沈舟的船靠岸，林晚看见了他',
          evidence: '远处沈舟的船刚靠岸',
          learned: [
            { character: '查无此人', fact: '不在人物表的人不记' },
            { character: '林晚', fact: '沈舟的船刚靠岸' }
          ]
        }
      ]
    }
  if (user.includes('《灰袍人》')) return { events: [] }
  return {
    events: [
      {
        type: 'event',
        characters: ['蓑衣老船工', '林岸'],
        place: '货船蔗糖舱',
        desc: '老船工点破盐帮的悬赏',
        evidence: '「小子，盐帮悬赏你的画像。」'
      }
    ]
  }
}
const llm = createServer((req, res) => {
  if (req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'stub-model' }] }))
    return
  }
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    const parsed = JSON.parse(body)
    const system = parsed.messages?.find((m) => m.role === 'system')?.content ?? ''
    const user = (parsed.messages ?? [])
      .filter((m) => m.role === 'user' && typeof m.content === 'string')
      .map((m) => m.content)
      .join('\n')
    seen.push({ system, user })
    let text = '{}'
    if (system.includes('你是全书档案维护员')) {
      archiveCalls += 1
      const next = archiveQueue.shift()
      text = JSON.stringify(next ?? defaultArchive(user))
    } else if (system.includes('你是人物所知记录员')) {
      knowledgeCalls += 1
      text = JSON.stringify(knowledgeQueue.shift() ?? { learned: [] })
    } else if (system.includes('你是前情梗概维护员')) {
      text = JSON.stringify({ plot: '林晚捡到黑陶罐，随船离港。', timePlace: '夜，货船。' })
    } else if (system.includes('你是章纪要维护员')) {
      text = JSON.stringify({ summary: '【改稿后】林晚把黑陶罐沉进了渡口。' })
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
    for (let i = 0; i < text.length; i += 40)
      res.write(
        `data: ${JSON.stringify({
          model: 'stub-model',
          choices: [{ delta: { content: text.slice(i, i + 40) } }]
        })}\n\n`
      )
    res.write(
      `data: ${JSON.stringify({
        model: 'stub-model',
        choices: [{ delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 300 }
      })}\n\n`
    )
    res.write('data: [DONE]\n\n')
    res.end()
  })
})

try {
  llm.listen(STUB_PORT)
  // ── ② 升级：旧数据一行不少，新表就位，升级前留了快照 ──
  const db = dbMod.getDb()
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((r) => r.name)
  ok(
    '新表 events / character_knowledge / archive_marks 就位',
    ['events', 'character_knowledge', 'archive_marks'].every((t) => tables.includes(t))
  )
  ok('结构版本号升到 7', db.prepare('PRAGMA user_version').get().user_version === 7)
  ok(
    '人物表补了别称列 aliases，存量人物起初没有别称',
    db
      .prepare('PRAGMA table_info(characters)')
      .all()
      .some((c) => c.name === 'aliases') && store.getCharacter('old-p1')?.aliases.length === 0
  )
  // 换库（closeDb 再开）后旧句柄失效：每次现取
  const count = (t) => dbMod.getDb().prepare(`SELECT count(*) AS n FROM ${t}`).get().n
  ok(
    '旧数据一行不少（书 1 / 线 1 / 章 3 / 人物 1 / 卡 1 / 伏笔 1 / 记忆 1）',
    count('books') === 1 &&
      count('lines') === 1 &&
      count('chapters') === 3 &&
      count('characters') === 1 &&
      count('cards') === 1 &&
      count('foreshadows') === 1 &&
      count('memories') === 1
  )
  const ch1 = db.prepare('SELECT * FROM chapters WHERE id = ?').get('old-ch1')
  ok(
    '旧章节内容原样（正文 / 纪要 / 标题都没动）',
    ch1.content === CONTENT_1 && ch1.summary === SUMMARY_1 && ch1.title === '渡口'
  )
  ok(
    '升级前自动留了快照',
    readdirSync(DATA).some((f) => f.startsWith('backup-pre-migrate-'))
  )
  ok('新表起初都是空的', count('events') === 0 && count('character_knowledge') === 0)

  const { searchProject, pickRelated } = await import(url('search.js'))
  const searchIndex = await import(url('searchIndex.js'))
  const archive = await import(url('director/archive.js'))
  const { buildStoryBrief, buildWriteContext } = await import(url('director/context.js'))
  const { execTool } = await import(url('agent/tools.js'))
  const book = store.getBook('old-book')
  const main = 'old-line'

  // ── ③ 事件抽取：入书后的后台链路（这里直接调度）——原句校验、人物所知、不重复调模型 ──
  ok(
    '迁移后的旧章「没抽过」，补建会带上它',
    store.unarchivedChapters(store.listChapters(main)).length === 3
  )
  const first = await captureLogs(async () => {
    archive.scheduleEventExtraction(main)
    await archive.eventExtractionSettled()
  })
  const events = store.listEvents(['old-ch1', 'old-ch2', 'old-ch3'])
  const ch1Events = events.filter((e) => e.chapterId === 'old-ch1')
  ok(
    '三章各抽一次（共 3 次模型调用），最新的先抽',
    archiveCalls === 3 &&
      seen.find((s) => s.system.includes('全书档案维护员'))?.user.includes('《灰袍人》')
  )
  ok('已知清单有内容、也没有「得知」随事件被丢弃时不补问（补问 0 次）', knowledgeCalls === 0)
  ok(
    '抽取提示词：必记类别、别称、已知清单必答、3-10 条都写明了',
    seen
      .filter((s) => s.system.includes('全书档案维护员'))
      .every(
        (s) =>
          s.system.includes('必记的类别') &&
          s.system.includes('新出场的人物') &&
          s.system.includes('## aliases') &&
          s.system.includes('必答项') &&
          s.system.includes('得知对方的姓名') &&
          s.system.includes('3-10 条')
      )
  )
  const archiveSeen = () => seen.filter((s) => s.system.includes('全书档案维护员'))
  ok(
    '抽取提示词（二轮修正）：称呼是必答项（逐个报、只叫本名写「无」、类型示例、不要只报第一个）、「得知」方向正反例',
    archiveSeen().every(
      (s) =>
        s.system.includes('## aliases（本章正文里对人物表里的人用了什么称呼）—— 必答项') &&
        s.system.includes('老艄公 / 艄公 / 船娘') &&
        s.system.includes('老头子 / 后生 / 老板娘 / 茶娘') &&
        s.system.includes('顾先生 / 沈师傅') &&
        s.system.includes('不要只报第一个') &&
        s.system.includes('"alias":"无"') &&
        s.system.includes('至少两个汉字') &&
        s.system.includes('甲把自己的名字告诉乙，记「乙得知甲的名字」') &&
        s.system.includes('「告知」「嘱咐」「问」')
    )
  )
  ok(
    '抽取任务里带「本章出场」名单（按本名与已有别称现算，没人出场也写明），并要求逐个报称呼',
    archiveSeen().some(
      (s) => s.user.includes('〔本章出场〕林晚') && s.user.includes('逐个报出本章出场人物的称呼')
    ) && archiveSeen().some((s) => s.user.includes('〔本章出场〕（人物表里的人都没出场）'))
  )
  ok(
    '抽取提示词（三轮修正）：「谁得知了谁的名字 / 身份」单列为必答小项，给了 fact 写法示例，没有就不记',
    archiveSeen().every(
      (s) =>
        s.system.includes('姓名与身份单独过一遍（必答小项）') &&
        s.system.includes('「对方名叫裴渡」「账房姓沈」「对方是渡口账房的先生」') &&
        s.system.includes('没有就不记，不要硬凑')
    )
  )
  ok('第 1 章落库 2 条事件（原句对不上正文的那条被丢弃）', ch1Events.length === 2)
  ok(
    '丢弃的事件留痕：描述 + 所引原句 + 原因都在日志里',
    first.warnings.some(
      (w) =>
        w.includes('[archive] 第 1 章丢弃一条事件') &&
        w.includes('原句对不上正文') &&
        w.includes('这条的原句是编的') &&
        w.includes('林晚在码头上买了一把新伞。')
    )
  )
  ok(
    '「得知」的人物不在人物表里：不记，也留痕',
    first.warnings.some(
      (w) => w.includes('不在人物表里，不记') && w.includes('查无此人｜不在人物表的人不记')
    )
  )
  ok(
    '事件字段齐全：类型 / 涉及人物 / 地点 / 描述 / 原句逐字在正文里',
    ch1Events[0]?.kind === 'foreshadow' &&
      ch1Events[0]?.characters.join() === '林晚' &&
      ch1Events[0]?.place === '渡口' &&
      ch1Events[0]?.description === '林晚捡到黑陶罐，罐底有沈字' &&
      CONTENT_1.includes(ch1Events[0]?.evidence ?? '') &&
      ch1Events[1]?.kind === 'relation' &&
      ch1Events[1]?.seq === 2
  )
  ok('原句是编的那条没入库', !events.some((e) => e.description.includes('编的')))
  const known = store.listKnowledge(['old-p1']).get('old-p1') ?? []
  ok(
    '人物的已知清单只记人物表里的人：林晚 2 条，查无此人的不记',
    known.length === 2 &&
      known.every((k) => k.chapterId === 'old-ch1') &&
      known.map((k) => k.fact).join('|') === '黑陶罐罐底刻着沈字|沈舟的船刚靠岸' &&
      known.every((k) => events.some((e) => e.id === k.eventId))
  )
  ok(
    '正文里什么都没有的章（0 条事件）也记为「抽过」',
    store.unarchivedChapters(store.listChapters(main)).length === 0
  )
  const callsBefore = archiveCalls
  archive.scheduleEventExtraction(main)
  await archive.eventExtractionSettled()
  ok('都抽过之后再触发不调模型', archiveCalls === callsBefore)
  ok(
    '抽取提示带了人物表与整章正文',
    seen
      .filter((s) => s.system.includes('全书档案维护员'))
      .some((s) => s.user.includes('〔人物表〕林晚') && s.user.includes(CONTENT_1))
  )

  // ── ④ 已知清单：同一个人同一件事不重复记，每人上限 30 条、超出丢最旧 ──
  const lao = store.saveCharacter({ lineId: main, name: '老周', role: '配角' })
  const bulk = store.insertChapter({
    lineId: main,
    parentChapterId: 'old-ch3',
    title: '旧账',
    content: '老周提起二十年前的旧账，一共三十二件。那只黑陶的罐子就摆在他脚边。',
    summary: '老周翻旧账。',
    meta: {}
  })
  const learned = Array.from({ length: 32 }, (_, i) => ({
    characterId: lao.id,
    fact: `旧账第${i + 1}件`
  }))
  store.replaceChapterArchive(bulk.id, store.contentHash(store.getChapter(bulk.id).content), [
    {
      kind: 'event',
      characters: ['老周'],
      place: '',
      description: '老周翻旧账',
      evidence: '老周提起二十年前的旧账',
      learned
    }
  ])
  const later = store.insertChapter({
    lineId: main,
    parentChapterId: bulk.id,
    title: '再翻',
    content: '老周又翻了一遍旧账。',
    summary: '',
    meta: {}
  })
  store.replaceChapterArchive(later.id, store.contentHash(store.getChapter(later.id).content), [
    {
      kind: 'event',
      characters: ['老周'],
      place: '',
      description: '再翻旧账',
      evidence: '老周又翻了一遍旧账',
      learned: [
        { characterId: lao.id, fact: '旧账第32件' },
        { characterId: lao.id, fact: '旧账第33件' },
        { characterId: lao.id, fact: '旧账第34件' }
      ]
    }
  ])
  const laoKnown = store.listKnowledge([lao.id]).get(lao.id) ?? []
  ok(
    '已知清单上限 30 条，超出丢最旧；同一件事不重复记',
    laoKnown.length === 30 &&
      laoKnown[0]?.fact === '旧账第5件' &&
      laoKnown.at(-1)?.fact === '旧账第34件' &&
      !laoKnown.some((k, i) => i > 0 && laoKnown[i - 1].fact === k.fact)
  )
  ok(
    'get_character 多一段〔已知清单〕，带本线章号',
    execTool('get_character', { characterId: lao.id }, { bookId: book.id }).data.includes(
      `〔已知清单〕`
    ) &&
      execTool('get_character', { characterId: lao.id }, { bookId: book.id }).data.includes(
        '第4章 旧账第5件'
      )
  )

  // ── ⑤ 检索：分词命中带章号与出处；原样命中排最前；短词走 LIKE；只在纪要 / 标题里命中的标注 ──
  ok(
    '分词：人名并成一个词，虚词丢弃',
    JSON.stringify(searchIndex.tokenize('林晚什么时候知道沈舟是内应')) ===
      JSON.stringify(['林晚', '知道', '沈舟', '内应'])
  )
  const indexed = () => db.prepare('SELECT count(DISTINCT ref) AS n FROM search_fts').get().n
  const indexedBefore = indexed()
  const pot = searchProject(main, '黑陶罐')
  ok(
    '全文索引随入书同步（入库的两章已在），首次检索把旧库迁移来的存量章也补进去',
    indexedBefore === 2 && indexed() === store.effectiveChapters(main).length
  )
  ok('「黑陶罐」分词为 黑陶', JSON.stringify(pot.tokens) === JSON.stringify(['黑陶']))
  ok(
    '正文命中带「第 N 章」与摘句，出处标为正文',
    pot.data.includes('[正文] 第1章《渡口》(id=old-ch1)') &&
      pot.data.includes('黑陶罐从淤泥里刨出来')
  )
  ok(
    '设定卡 / 事件各有命中',
    pot.data.includes('[设定卡] 黑陶罐') && pot.data.includes('[事件] 第1章')
  )
  ok('伏笔按标题命中', searchProject(main, '断刀').data.includes('[伏笔] 断刀的来历 (id=old-f1)'))
  ok('人物按定位命中', searchProject(main, '主角').data.includes('[人物] 林晚 (id=old-p1)'))
  ok(
    '事件命中带类型、人物、原句',
    pot.data.includes(
      '[事件] 第1章〔伏笔〕林晚捡到黑陶罐，罐底有沈字（人物：林晚；地点：渡口） 原句：「罐底刻着一个「沈」字'
    )
  )
  const short = searchProject(main, '沈舟')
  ok(
    '短词（2 字）不分词，按原样匹配',
    short.data.includes('（短词，按原样匹配）') && short.data.includes('[正文] 第1章')
  )
  const summaryOnly = searchProject(main, '灰袍')
  ok(
    '只在纪要 / 标题里命中：逐条写明正文里没有、以正文为准',
    !summaryOnly.data.includes('[正文]') &&
      summaryOnly.data.includes(
        '[标题] 第3章《灰袍人》(id=old-ch3)：只在标题里，本章正文里没有「灰袍」，以正文为准'
      ) &&
      summaryOnly.data.includes(
        '（只在纪要里，本章正文里没有「灰袍」；纪要是事后概括，用词可能与正文不同，以正文为准）'
      )
  )
  ok(
    '全部正文都没命中时再加一行总提示',
    summaryOnly.data.includes('注意：「灰袍」在全部章节的正文里都没有出现')
  )
  const scoped = searchProject(main, '悬赏', { scope: 'events' })
  ok(
    'scope=events 只列事件，带第 2 章',
    scoped.data.startsWith('检索「悬赏」') &&
      scoped.data.includes('[事件] 第2章') &&
      !scoped.data.includes('[正文]')
  )
  ok('查不到时明说', searchProject(main, '不存在的词').data.startsWith('没有找到'))
  /** 只取正文行（到 id 之前）：用来比对命中了哪几章、什么顺序 */
  const contentRows = (data) =>
    data
      .split('\n')
      .filter((l) => l.startsWith('[正文]'))
      .map((l) => l.slice(0, l.indexOf('(')))
  const fuzzy = searchProject(main, '黑陶罐')
  const scanned = searchProject(main, '黑陶罐', { scan: true })
  ok(
    '原样命中排最前，分词命中（「黑陶的罐子」）紧随其后，都带章号',
    JSON.stringify(contentRows(fuzzy.data)) ===
      JSON.stringify(['[正文] 第1章《渡口》', '[正文] 第4章《旧账》'])
  )
  ok(
    '没有 FTS5 时（LIKE + 内存打分）给出同样的章与顺序',
    JSON.stringify(contentRows(scanned.data)) === JSON.stringify(contentRows(fuzzy.data)) &&
      scanned.data.includes('（分词：黑陶）')
  )
  const rowsOf = (data) => contentRows(data).sort().join('|')
  ok(
    '多个词分词后先要求全中，全中没有时放宽到任一命中',
    rowsOf(searchProject(main, '悬赏画像').data) === '[正文] 第2章《夜航》' &&
      rowsOf(searchProject(main, '林晚 蔗糖').data) === '[正文] 第1章《渡口》|[正文] 第2章《夜航》'
  )
  ok('没有 FTS5 时短词照常可用', searchProject(main, '沈舟', { scan: true }).count === short.count)
  ok(
    'search_project 工具走的是同一套（scope 新增 events）',
    execTool('search_project', { q: '黑陶罐' }, { bookId: book.id }).data === pot.data &&
      execTool(
        'search_project',
        { q: '黑陶罐', scope: 'events' },
        { bookId: book.id }
      ).data.includes('[事件] 第1章')
  )

  // ── ⑥ 改稿：索引同步更新，事件与所知按新正文重抽 ──
  store.replaceChapterContent(
    'old-ch1',
    '林晚把黑陶罐沉进了渡口，转身上了沈舟的船。\n\n罐底的沈字再没人见过。'
  )
  ok(
    '改稿后正文里的旧词搜不到、新词搜得到（索引已同步）',
    !searchProject(main, '淤泥').data.includes('[正文]') &&
      searchProject(main, '沉进了渡口').data.includes('[正文] 第1章《渡口》(id=old-ch1)') &&
      contentRows(searchProject(main, '黑陶罐').data).length === 2
  )
  archiveQueue.push({
    events: [
      {
        type: 'place',
        characters: ['林晚'],
        place: '渡口',
        desc: '林晚沉掉黑陶罐后上船',
        evidence: '林晚把黑陶罐沉进了渡口',
        learned: [{ character: '林晚', fact: '黑陶罐已沉入渡口' }]
      }
    ]
  })
  archive.noteRevisedForArchive('old-ch1')
  await archive.eventExtractionSettled()
  const revised = store.listEvents(['old-ch1'])
  ok(
    '改稿后事件整章重抽：旧事件与它们带来的所知一并换掉',
    revised.length === 1 &&
      revised[0]?.description === '林晚沉掉黑陶罐后上船' &&
      store
        .listKnowledge(['old-p1'])
        .get('old-p1')
        ?.map((k) => k.fact)
        .join('|') === '黑陶罐已沉入渡口'
  )
  ok('别的章的事件不动', store.listEvents(['old-ch2'])[0]?.description === '老船工点破盐帮的悬赏')

  // ── ⑦ 删末章：章没了，它的事件 / 所知 / 抽取记录一并删 ──
  const before = { events: count('events'), marks: count('archive_marks') }
  store.deleteLastChapter(main)
  ok(
    '删末章同步删掉该章的事件与抽取记录',
    count('events') === before.events - 1 &&
      count('archive_marks') === before.marks - 1 &&
      store.listEvents([later.id]).length === 0
  )
  ok('删掉的章不再出现在检索里', searchProject(main, '又翻了一遍').data.startsWith('没有找到'))

  // ── ⑧ 分叉线：事件共享不拷贝，章号按新线的有效章序列现算，所知只继承分叉点之前的 ──
  const sub = store.forkLine(book.id, 'old-ch2', '分叉线')
  const subChars = store.listCharacters(sub.id)
  const subLin = subChars.find((c) => c.name === '林晚')
  const subEvents = store.listEvents(store.effectiveChapters(sub.id).map((c) => c.id))
  ok(
    '分叉线共享祖先章的事件（同一批事件 id），分叉点之后的章的事件不在',
    subEvents.length === 2 &&
      subEvents.every((e) => ['old-ch1', 'old-ch2'].includes(e.chapterId)) &&
      subEvents.some((e) => revised[0] && e.id === revised[0].id)
  )
  ok(
    '新线的章号从 1 重排：渡口是第 1 章、夜航是第 2 章',
    searchProject(sub.id, '沉进了渡口').data.includes('[正文] 第1章《渡口》') &&
      searchProject(sub.id, '悬赏', { scope: 'events' }).data.includes('[事件] 第2章')
  )
  ok(
    '人物的已知清单跟着人物副本走：只带分叉点之前那些章带来的所知',
    !!subLin &&
      store
        .listKnowledge([subLin.id])
        .get(subLin.id)
        ?.map((k) => k.fact)
        .join('|') === '黑陶罐已沉入渡口' &&
      !store
        .listCharacters(sub.id)
        .some(
          (c) => c.name === '老周' && (store.listKnowledge([c.id]).get(c.id)?.length ?? 0) === 30
        )
  )

  // ── ⑨ 相关前情：带简报时按人物与关键词挑事件和原文摘句；没有简报只带最近几条事件 ──
  const focusBrief = buildStoryBrief(book, main, {
    text: '林晚在货船上试探沈舟，想弄清黑陶罐到底是谁沉进渡口的。基调冷硬，短句为主。'
  })
  const section = focusBrief.slice(focusBrief.indexOf('## 相关前情'))
  ok(
    '带简报：出「相关前情」一节，标明系统自动整理、以正文为准',
    focusBrief.includes('## 相关前情') && section.includes('以正文为准')
  )
  ok(
    '相关事件带章号 / 类型 / 原句，原文摘句带章号与书名号',
    section.includes('相关事件：') &&
      /- 第\d+章〔(事件|关系变化|地点转移|伏笔)〕.+\n- 第\d+章〔(事件|关系变化|地点转移|伏笔)〕/.test(
        section
      ) &&
      section.includes('原文摘句：') &&
      /- 第\d+章《.+》：.+渡口/s.test(section)
  )
  ok(
    '出场人物带「已知」清单（带章号）',
    focusBrief.includes(
      '已知（系统自动整理，以正文为准；清单外的事他此刻还不知道）：第1章 黑陶罐已沉入渡口'
    )
  )
  ok('相关前情一段不超过 1500 字', section.length <= 1500)
  const plain = buildWriteContext(book, main)
  ok(
    '没有简报（导演的通用简报）：只带最近几条事件的尾部，不出相关前情',
    plain.includes('## 最近事件') && !plain.includes('## 相关前情') && !plain.includes('原文摘句')
  )
  ok(
    'pickRelated：没有事件也没有摘句时返回空（简报里没有书里的人与物）',
    pickRelated(main, '写一段完全无关的天气描写，注意节奏。', store.effectiveChapters(main)).events
      .length === 0
  )

  // ── ⑩ 阶段二补强：别称（抽取记下并逐字核对、检索与相关前情认人、分叉带走、只增不删）、已知清单补问、摘句必须关键词共现 ──
  store.activateLine(book.id, main)
  const liu = store.saveCharacter({ lineId: main, name: '柳三娘', role: '渡口船家' })
  const aDa = store.saveCharacter({ lineId: main, name: '阿大', role: '船工' })
  const aEr = store.saveCharacter({ lineId: main, name: '阿二', role: '船工' })
  const shen = store.saveCharacter({ lineId: main, name: '沈青梧', role: '主角' })
  const lastOfMain = store.listChapters(main).at(-1)?.id ?? ''
  const chA = store.insertChapter({
    lineId: main,
    parentChapterId: lastOfMain,
    title: '渡口',
    content: CONTENT_A,
    summary: '',
    meta: {}
  })
  const chB = store.insertChapter({
    lineId: main,
    parentChapterId: chA.id,
    title: '夜船',
    content: CONTENT_B,
    summary: '',
    meta: {}
  })
  const chC = store.insertChapter({
    lineId: main,
    parentChapterId: chB.id,
    title: '码头',
    content: CONTENT_C,
    summary: '',
    meta: {}
  })
  const posOf = (id) => store.effectiveChapters(main).findIndex((c) => c.id === id) + 1
  /** 第 A 章的抽取应答：一条事件、没有任何「得知」（触发补问）、一组称呼（对的错的都有） */
  const answerA = {
    events: [
      {
        type: 'event',
        characters: ['船娘', '沈青梧'],
        place: '渡口',
        desc: '船娘拦住沈青梧',
        evidence: '船娘把橹一横，拦在沈青梧跟前',
        learned: []
      }
    ],
    aliases: [
      { character: '柳三娘', alias: '船娘' },
      { character: '柳三娘', alias: '船娘' },
      { character: '柳三娘', alias: '三娘' },
      { character: '柳三娘', alias: '柳三娘' },
      { character: '柳三娘', alias: '三嫂' },
      { character: '柳三娘', alias: '船' },
      { character: '查无此人', alias: '船娘' },
      { character: '林晚', alias: '沈青梧' },
      { character: '船娘', alias: '梢婆' },
      { character: '阿大', alias: '艄公' },
      { character: '阿二', alias: '艄公' }
    ]
  }
  // 新的先抽：C → B → A
  archiveQueue.push(
    {
      events: [
        {
          type: 'place',
          characters: ['沈青梧'],
          place: '码头',
          desc: '沈青梧去了码头',
          evidence: '沈青梧想起乌篷船夜里不走的事，转身去了码头',
          learned: [{ character: '沈青梧', fact: '乌篷船夜里不走' }]
        }
      ]
    },
    {
      events: [
        {
          type: 'place',
          characters: ['柳三娘'],
          place: '对岸',
          desc: '柳三娘撑船到对岸',
          evidence: '柳三娘把乌篷船撑到对岸',
          learned: [{ character: '沈青梧', fact: '撑船的是柳三娘' }]
        }
      ]
    },
    answerA
  )
  knowledgeQueue.push({
    learned: [
      {
        character: '沈青梧',
        fact: '船娘的船不渡空手的人',
        evidence: '「三娘的船，不渡空手的人。」'
      },
      {
        character: '查无此人',
        fact: '不在人物表的人不记',
        evidence: '船娘把橹一横，拦在沈青梧跟前'
      },
      { character: '沈青梧', fact: '原句对不上的不记', evidence: '这句话正文里没有。' }
    ]
  })
  const aliasRun = await captureLogs(async () => {
    archive.scheduleEventExtraction(main)
    await archive.eventExtractionSettled()
  })
  const aliasesOf = (id) => JSON.stringify(store.getCharacter(id)?.aliases)
  ok(
    '别称落库：逐字在正文里的记下、去重；林晚没被安上别人的本名',
    aliasesOf(liu.id) === JSON.stringify(['船娘', '三娘']) &&
      aliasesOf(store.getCharacter('old-p1').id) === '[]'
  )
  ok(
    '同一个别称给了两个人物：各记各的，不强行判归属',
    aliasesOf(aDa.id) === JSON.stringify(['艄公']) && aliasesOf(aEr.id) === JSON.stringify(['艄公'])
  )
  ok(
    '没过核对的称呼不记并留痕：正文里没有的、太短的、不在人物表的、是别人本名的、把别称当人名的',
    aliasRun.warnings.some(
      (w) =>
        w.includes('[archive] 第 5 章有 5 个称呼没过核对') &&
        w.includes('柳三娘→三嫂（本章正文里没有这个字样）') &&
        w.includes('柳三娘→船（不足 2 字）') &&
        w.includes('查无此人→船娘（不在人物表里）') &&
        w.includes('林晚→沈青梧（是人物表里的本名）') &&
        w.includes('船娘→梢婆（不在人物表里）')
    )
  )
  ok(
    '记下别称时写一行日志',
    aliasRun.logs.some(
      (l) => l.includes('[archive]') && l.includes('记下别称：') && l.includes('柳三娘→船娘')
    )
  )
  ok(
    '整章没抽到「得知」、出场人物不少于两人（按本名和这一章才报上来的别称数）：补问一次（身份行与抽取分开），带整章正文与人物表',
    knowledgeCalls === 1 &&
      seen
        .filter((s) => s.system.startsWith('你是人物所知记录员'))
        .every((s) => s.user.includes(CONTENT_A) && s.user.includes('〔人物表〕'))
  )
  ok(
    '补问的「得知」原句照旧核对：对得上的落成一条「X得知：…」事件并进已知清单，对不上的留痕',
    store
      .listEvents([chA.id])
      .some(
        (e) =>
          e.description === '沈青梧得知：船娘的船不渡空手的人' &&
          e.evidence === '「三娘的船，不渡空手的人。」' &&
          e.characters.join() === '沈青梧'
      ) &&
      store
        .listKnowledge([shen.id])
        .get(shen.id)
        ?.some((k) => k.chapterId === chA.id && k.fact === '船娘的船不渡空手的人') &&
      aliasRun.warnings.some(
        (w) =>
          w.includes('补问的「得知」有 2 条没过核对') &&
          w.includes('查无此人｜') &&
          w.includes('原句对不上正文')
      )
  )

  // 检索：按本名查到用别称写的段落并带标注，按别称查到本名也一样
  const tagged = (data, tag) => data.split('\n').filter((l) => l.startsWith(tag))
  const posA = posOf(chA.id)
  const posB = posOf(chB.id)
  const posC = posOf(chC.id)
  const byName = searchProject(main, '柳三娘')
  ok(
    '按本名查：用别称写的那章也命中，排在本名原样命中之后，标明「该段以『船娘』称呼」',
    JSON.stringify(contentRows(byName.data)) ===
      JSON.stringify([`[正文] 第${posB}章《夜船》`, `[正文] 第${posA}章《渡口》`]) &&
      tagged(byName.data, '[正文]')[1]?.includes('（该段以『船娘』称呼）')
  )
  ok(
    '开头写明展开成了哪些称呼；按别称写的事件行也标注',
    byName.data.includes('连同称呼一起找：船娘（=柳三娘）、三娘（=柳三娘）') &&
      tagged(byName.data, '[事件]').some(
        (l) => l.includes('船娘拦住沈青梧') && l.includes('（该条以『船娘』称呼）')
      ) &&
      !tagged(byName.data, '[事件]')
        .find((l) => l.includes('柳三娘撑船到对岸'))
        ?.includes('称呼）')
  )
  ok('人物行带「又称」', byName.data.includes('[人物] 柳三娘（又称：船娘、三娘） (id='))
  ok(
    '没有 FTS5 时（LIKE + 内存打分）给出同样的章与顺序',
    JSON.stringify(contentRows(searchProject(main, '柳三娘', { scan: true }).data)) ===
      JSON.stringify(contentRows(byName.data))
  )
  const byAlias = searchProject(main, '船娘')
  ok(
    '按别称查：本名写的那章也命中，标明「以本名『柳三娘』称呼」',
    JSON.stringify(contentRows(byAlias.data)) ===
      JSON.stringify([`[正文] 第${posA}章《渡口》`, `[正文] 第${posB}章《夜船》`]) &&
      tagged(byAlias.data, '[正文]')[1]?.includes('（该段以本名『柳三娘』称呼）') &&
      byAlias.data.includes('连同称呼一起找：本名柳三娘')
  )
  const phrase = searchProject(main, '柳三娘的船')
  ok(
    '查询在正文里没有原样出现时：靠别称找到的段落照样列出并提示「没有原样出现」；本名写的那章按分词命中，不硬贴别称标注',
    phrase.data.includes('在全部章节的正文里都没有原样出现') &&
      !phrase.data.includes('上面只在标题或纪要里命中') &&
      tagged(phrase.data, '[正文]').length === 2 &&
      tagged(phrase.data, '[正文]')[0]?.includes('（该段以『船娘』称呼）') &&
      !tagged(phrase.data, '[正文]')[1]?.includes('称呼）')
  )
  const eventsByName = searchProject(main, '柳三娘', { scope: 'events' })
  ok(
    'scope=events：按别称写的事件（人物：船娘）也查得到',
    tagged(eventsByName.data, '[事件]').length === 3 &&
      tagged(eventsByName.data, '[事件]').some((l) => l.includes('船娘拦住沈青梧'))
  )
  ok(
    '工具同款：search_project 带标注；get_character 按别称也认并多一段〔别称〕；list_characters 的 q 认别称',
    execTool('search_project', { q: '柳三娘' }, { bookId: book.id }).data.includes(
      '（该段以『船娘』称呼）'
    ) &&
      execTool('get_character', { name: '船娘' }, { bookId: book.id }).data.includes(
        `〔别称〕船娘、三娘（正文里对他的其他称呼`
      ) &&
      execTool('list_characters', { q: '艄公', brief: true }, { bookId: book.id }).data.includes(
        '阿大'
      ) &&
      execTool('list_characters', { q: '艄公', brief: true }, { bookId: book.id }).data.includes(
        '阿二'
      ) &&
      !execTool('get_character', { name: '查无此人' }, { bookId: book.id }).ok
  )
  // 「艄公」是阿大、阿二共用的别称：读人设、改状态都不能替作者猜是哪一个
  const stateBefore = JSON.stringify([
    store.getCharacter(aDa.id)?.state,
    store.getCharacter(aEr.id)?.state
  ])
  const sharedRead = execTool('get_character', { name: '艄公' }, { bookId: book.id })
  const sharedPatch = execTool(
    'patch_character_state',
    { name: '艄公', patch: { note: '不该落库' } },
    { bookId: book.id }
  )
  const sharedRefusal = (r) =>
    !r.ok && ['阿大', '阿二', aDa.id, aEr.id, '共用的称呼'].every((s) => r.data.includes(s))
  ok(
    '别称撞名不下结论：get_character 与 patch_character_state 遇到多人共用的「艄公」都拒绝并列出人选，状态不动',
    sharedRefusal(sharedRead) &&
      sharedRefusal(sharedPatch) &&
      JSON.stringify([store.getCharacter(aDa.id)?.state, store.getCharacter(aEr.id)?.state]) ===
        stateBefore
  )

  // 相关前情：认得出简报里的别称；摘句必须人物 × 关键词同段共现
  const mainChapters = store.effectiveChapters(main)
  const named = ['船娘', '柳三娘', '三娘', '沈青梧']
  const related = pickRelated(
    main,
    '船娘在渡口拦住沈青梧，想弄清乌篷船夜里为什么不走。',
    mainChapters
  )
  ok(
    '简报里写「船娘」：认出是柳三娘，按别称写的事件被挑出来',
    related.events.some((x) => x.event.description === '船娘拦住沈青梧')
  )
  // 简报里的关键词（去掉人名）与出场人物：每条摘句都得同段同时有
  const focusWords = searchIndex
    .tokenize('船娘在渡口拦住沈青梧，想弄清乌篷船夜里为什么不走。')
    .filter((w) => w.length >= 2 && !named.some((n) => n.includes(w) || w.includes(n)))
  ok(
    '摘句都是「人物 × 关键词」同段的（不是只按人物兜底）',
    related.excerpts.length > 0 &&
      related.excerpts.every(
        (x) => named.some((n) => x.text.includes(n)) && focusWords.some((w) => x.text.includes(w))
      ) &&
      !related.excerpts.some((x) => x.text.includes('梢婆') || x.text.includes('看了一路'))
  )
  const aliasBrief = buildStoryBrief(book, main, {
    text: '船娘在渡口拦住沈青梧，想弄清乌篷船夜里为什么不走。'
  })
  ok(
    '写作简报：出场人物里带出了柳三娘的人设（按别称认的），人物现状标明「又称」',
    aliasBrief.includes('【柳三娘】（渡口船家）（又称：船娘、三娘）') &&
      aliasBrief.slice(aliasBrief.indexOf('## 本章出场人物')).includes('【柳三娘】')
  )
  const strict = pickRelated(main, '沈青梧去了码头吗', mainChapters)
  ok(
    '只有人物、没有简报关键词的段落不当摘句；人物 × 关键词同段的才要',
    strict.excerpts.length === 1 &&
      strict.excerpts[0]?.pos === posC &&
      strict.excerpts[0]?.text.includes('码头') &&
      !strict.excerpts.some((x) => x.text.includes('湿透的外袍'))
  )
  const twoKeys = pickRelated(main, '乌篷船和码头', mainChapters)
  ok(
    '没有人物时至少 2 个关键词同段：只含一个关键词的段落不当摘句',
    twoKeys.excerpts.length === 1 &&
      twoKeys.excerpts[0]?.text.includes('乌篷船') &&
      twoKeys.excerpts[0]?.text.includes('码头') &&
      !twoKeys.excerpts.some((x) => x.text.includes('缆绳松了') || x.text.includes('灯笼'))
  )
  ok(
    '凑不出一条就不给：只有一个关键词又没有人物、或只有人物没有关键词',
    pickRelated(main, '乌篷船', mainChapters).excerpts.length === 0 &&
      pickRelated(main, '沈青梧回来了', mainChapters).excerpts.length === 0 &&
      pickRelated(main, '沈青梧回来了', mainChapters).events.length > 0
  )

  // 补问仍为空：只记日志、不再追问；别称只增不删、把别称当人名写也能换回本名
  dbMod.getDb().prepare('DELETE FROM archive_marks WHERE chapter_id = ?').run(chA.id)
  archiveQueue.push({
    events: answerA.events,
    aliases: [
      { character: '柳三娘', alias: '船娘' },
      { character: '船娘', alias: '梢婆' }
    ]
  })
  knowledgeQueue.push({ learned: [] })
  const callsBeforeAgain = archiveCalls
  const again = await captureLogs(async () => {
    archive.scheduleEventExtraction(main)
    await archive.eventExtractionSettled()
  })
  ok(
    '补问最多一次：仍为空就只记一条日志，不再追问',
    knowledgeCalls === 2 &&
      archiveCalls === callsBeforeAgain + 1 &&
      again.logs.some(
        (l) => l.includes('[archive]') && l.includes('补问后已知清单仍为 0 条（出场人物：')
      ) &&
      !store
        .listKnowledge([shen.id])
        .get(shen.id)
        ?.some((k) => k.chapterId === chA.id)
  )
  ok(
    '别称只增不删、不重复；模型把别称当人名写时换回本名',
    aliasesOf(liu.id) === JSON.stringify(['船娘', '三娘', '梢婆'])
  )
  ok(
    '人物表一行带「又称」给模型看',
    seen
      .filter((s) => s.system.includes('全书档案维护员'))
      .at(-1)
      ?.user.includes('柳三娘（又称：船娘、三娘）')
  )

  // 分叉：别称跟着人物副本走
  const aliasLine = store.forkLine(book.id, chA.id, '别称线')
  ok(
    '分叉时别称跟着人物副本走，新线上按本名也查得到用别称写的章',
    aliasesOf(store.listCharacters(aliasLine.id).find((c) => c.name === '柳三娘')?.id ?? '') ===
      JSON.stringify(['船娘', '三娘', '梢婆']) &&
      searchProject(aliasLine.id, '柳三娘').data.includes('（该段以『船娘』称呼）')
  )
  store.activateLine(book.id, main)

  // ── ⑩-2 二轮修正：事件被丢弃时连带丢的「得知」留痕并触发补问；别称必答、残词被拒、补问顺带问称呼 ──
  const gu = store.saveCharacter({ lineId: main, name: '顾长风', role: '船行东家' })
  const pei = store.saveCharacter({ lineId: main, name: '裴小川', role: '学徒' })
  const chD = store.insertChapter({
    lineId: main,
    parentChapterId: store.listChapters(main).at(-1)?.id ?? '',
    title: '通名',
    content: CONTENT_D,
    summary: '',
    meta: {}
  })
  const posD = posOf(chD.id)
  // 主抽取：一条原句对得上、带顾长风的「得知」（已知清单不为空——按旧规则不会补问）；另一条原句是编的，
  // 上面挂着沈青梧的一条「得知」（随事件丢弃 → 留痕并触发补问）和一条人物表里查无此人的。
  // 称呼：沈青梧报了「沈师傅」，另带两个截断的残词和一个「无」；柳三娘 / 顾长风 / 裴小川一个称呼都没报
  archiveQueue.push({
    events: [
      {
        type: 'event',
        characters: ['沈青梧', '顾长风'],
        place: '船头',
        desc: '沈青梧报了名号',
        evidence: '在下沈青梧，渡口账房的先生。',
        learned: [{ character: '顾长风', fact: '对方名叫沈青梧，是渡口账房的先生' }]
      },
      {
        type: 'relation',
        characters: ['沈青梧', '顾长风'],
        place: '船头',
        desc: '这条的原句是编的',
        evidence: '顾长风把名帖撕了。',
        learned: [
          { character: '沈青梧', fact: '对方字号长风' },
          { character: '查无此人', fact: '随事件一起丢了也不记' }
        ]
      }
    ],
    aliases: [
      { character: '沈青梧', alias: '沈师傅' },
      { character: '沈青梧', alias: '师父——' },
      { character: '沈青梧', alias: '师父……' },
      { character: '沈青梧', alias: '无' },
      { character: '船尾', alias: '船娘' }
    ]
  })
  // 补问：补回一条新的「得知」、重复顾长风那条（不重复落事件）、顺带报出裴小川的「后生」；
  // 顾长风写「无」和写成本名的都不记，「小——」是残词
  knowledgeQueue.push({
    learned: [
      { character: '柳三娘', fact: '账房姓沈', evidence: '船娘在船尾听见，知道账房姓沈。' },
      {
        character: '顾长风',
        fact: '对方名叫沈青梧，是渡口账房的先生',
        evidence: '在下沈青梧，渡口账房的先生。'
      }
    ],
    aliases: [
      { character: '裴小川', alias: '后生' },
      { character: '顾长风', alias: '无' },
      { character: '顾长风', alias: '顾长风' },
      { character: '裴小川', alias: '小——' }
    ]
  })
  const knowledgeBefore = knowledgeCalls
  const round2 = await captureLogs(async () => {
    archive.scheduleEventExtraction(main)
    await archive.eventExtractionSettled()
  })
  const dEvents = store.listEvents([chD.id])
  const askD = seen.filter((s) => s.system.startsWith('你是人物所知记录员')).at(-1)
  const factsOf = (id, chapterId) =>
    (store.listKnowledge([id]).get(id) ?? [])
      .filter((k) => k.chapterId === chapterId)
      .map((k) => k.fact)
  ok(
    '事件被丢弃时，挂在它上面的「得知」逐条留痕（谁 + 得知内容 + 所引原句 + 原因「随所属事件被丢弃」），本身不进已知清单；查无此人的照旧归到「不在人物表」留痕',
    round2.warnings.some(
      (w) =>
        w.includes(`[archive] 第 ${posD} 章有 1 条「得知」随所属事件被丢弃，不记：`) &&
        w.includes('沈青梧｜对方字号长风｜所引原句「顾长风把名帖撕了。」')
    ) &&
      round2.warnings.some((w) => w.includes('查无此人｜随事件一起丢了也不记')) &&
      !factsOf(shen.id, chD.id).includes('对方字号长风')
  )
  ok(
    '已知清单有内容、但有「得知」随事件被丢弃：照样补问一次（身份行不变、仍只一次）；补回的落成「X得知：…」事件，与主抽取已记下的同一件事不重复落事件',
    knowledgeCalls === knowledgeBefore + 1 &&
      dEvents.length === 2 &&
      dEvents.some(
        (e) =>
          e.description === '柳三娘得知：账房姓沈' &&
          e.evidence === '船娘在船尾听见，知道账房姓沈。' &&
          e.characters.join() === '柳三娘'
      ) &&
      JSON.stringify(factsOf(liu.id, chD.id)) === JSON.stringify(['账房姓沈']) &&
      JSON.stringify(factsOf(gu.id, chD.id)) ===
        JSON.stringify(['对方名叫沈青梧，是渡口账房的先生']) &&
      round2.logs.some((l) => l.includes(`[archive] 第 ${posD} 章补问补到 1 条「得知」、1 个称呼`))
  )
  ok(
    '补问提示（二轮修正）：身份行不变，点名别漏「得知对方的姓名、身份或来历」，带方向正反例',
    askD?.system.startsWith('你是人物所知记录员，只输出 JSON。') &&
      askD.system.includes('最容易漏的是「得知对方的姓名、身份或来历」') &&
      askD.system.includes('甲把自己的名字告诉乙，记「乙得知甲的名字」') &&
      askD.system.includes('「告知」「嘱咐」「问」')
  )
  ok(
    '别称残词被拒并留痕：带破折号 / 省略号的不是纯汉字；答「无」不算称呼、不留痕',
    round2.warnings.some(
      (w) =>
        w.includes(`[archive] 第 ${posD} 章有 3 个称呼没过核对，不记：`) &&
        w.includes('沈青梧→师父——（不是纯汉字') &&
        w.includes('沈青梧→师父……（不是纯汉字') &&
        w.includes('船尾→船娘（不在人物表里）') &&
        !w.includes('沈青梧→无')
    ) &&
      round2.warnings.some(
        (w) =>
          w.includes(`[archive] 第 ${posD} 章补问有 1 个称呼没过核对`) &&
          w.includes('裴小川→小——（不是纯汉字')
      ) &&
      aliasesOf(shen.id) === JSON.stringify(['沈师傅'])
  )
  ok(
    '出场人物一个称呼都没报上：补问顺带问称呼（任务里点名这些人、应答形状多一个 aliases），问来的落库到该人物；写「无」、写成本名的都不记',
    aliasesOf(pei.id) === JSON.stringify(['后生']) &&
      aliasesOf(gu.id) === '[]' &&
      askD?.system.includes('## aliases（顺带补记称呼）') &&
      askD.user.includes('"aliases":[{"character"') &&
      /还没报上任何称呼：([^—]+)——/.exec(askD.user)?.[1]?.split('、').sort().join() ===
        '柳三娘、顾长风、裴小川'.split('、').sort().join()
  )
  // 出场的人都报过称呼：补问只问「得知」，提示词、任务与应答形状都不带称呼
  const chE = store.insertChapter({
    lineId: main,
    parentChapterId: chD.id,
    title: '对答',
    content: CONTENT_E,
    summary: '',
    meta: {}
  })
  archiveQueue.push({
    events: [
      {
        type: 'event',
        characters: ['柳三娘', '阿大'],
        place: '船上',
        desc: '三娘问阿大时辰',
        evidence: '三娘问艄公：「阿大，几点了？」'
      }
    ],
    aliases: [
      { character: '柳三娘', alias: '三娘' },
      { character: '阿大', alias: '艄公' },
      { character: '阿二', alias: '艄公' }
    ]
  })
  knowledgeQueue.push({ learned: [] })
  await captureLogs(async () => {
    archive.scheduleEventExtraction(main)
    await archive.eventExtractionSettled()
  })
  const askE = seen.filter((s) => s.system.startsWith('你是人物所知记录员')).at(-1)
  ok(
    '出场的人都报过称呼时，补问只问「得知」：提示词、任务与应答形状都不带称呼',
    knowledgeCalls === knowledgeBefore + 2 &&
      store.unarchivedChapters([chE]).length === 0 &&
      !askE?.system.includes('## aliases（顺带补记称呼）') &&
      !askE?.user.includes('还没报上任何称呼') &&
      !askE.user.includes('"aliases"')
  )

  // ── ⑩-3 三轮修正：正文有报名字 / 亮身份的字面迹象、而已记下的「得知」里没有一条像姓名 / 身份类事实 → 补问一次 ──
  // 主抽取只记下一条低价值所知：「全空」条件不成立，按二轮规则不会补问——真实模型重放时「柳三娘得知顾长风姓名」就是这么漏的。
  // 出场的人都报了称呼：这次补问只问「得知」，不带称呼段
  const chF = store.insertChapter({
    lineId: main,
    parentChapterId: chE.id,
    title: '通名二',
    content: CONTENT_F,
    summary: '',
    meta: {}
  })
  const posF = posOf(chF.id)
  const answerF = {
    events: [
      {
        type: 'event',
        characters: ['柳三娘', '顾长风'],
        place: '船尾',
        desc: '船娘低头去解缆绳',
        evidence: '船娘点点头，又低头去解缆绳',
        learned: [{ character: '柳三娘', fact: '缆绳又松了，得重新系过' }]
      }
    ],
    aliases: [
      { character: '柳三娘', alias: '船娘' },
      { character: '顾长风', alias: '顾某' }
    ]
  }
  archiveQueue.push(answerF)
  // 补问：救回「X得知Y名叫Z」，再重复一遍那条低价值所知（不重复落事件）
  knowledgeQueue.push({
    learned: [
      {
        character: '柳三娘',
        fact: '对方名叫顾长风，字号长风',
        evidence: '「在下顾某，字号长风。」'
      },
      {
        character: '柳三娘',
        fact: '缆绳又松了，得重新系过',
        evidence: '船娘点点头，又低头去解缆绳'
      }
    ]
  })
  const knowledgeBeforeF = knowledgeCalls
  const archiveBeforeF = archiveCalls
  const round3 = await captureLogs(async () => {
    archive.scheduleEventExtraction(main)
    await archive.eventExtractionSettled()
  })
  const askF = seen.filter((s) => s.system.startsWith('你是人物所知记录员')).at(-1)
  const fEvents = store.listEvents([chF.id])
  ok(
    '正文有报名字的迹象、已知的「得知」里只有别的类型：补问一次（身份行不变、仍只一次；出场的人都报过称呼所以不带称呼段），并留一行日志说明原因',
    knowledgeCalls === knowledgeBeforeF + 1 &&
      archiveCalls === archiveBeforeF + 1 &&
      askF?.system.startsWith('你是人物所知记录员，只输出 JSON。') &&
      !askF.system.includes('## aliases（顺带补记称呼）') &&
      askF.user.includes(CONTENT_F) &&
      askF.user.includes('〔人物表〕') &&
      round3.logs.some(
        (l) =>
          l.includes('[archive]') &&
          l.includes(
            `第 ${posF} 章正文有报名字 / 亮身份的字样，而已记下的「得知」里没有姓名 / 身份类的事实，补问一次`
          )
      )
  )
  ok(
    '补问任务点名只补姓名 / 身份类（fact 写法示例、其余类型不必重复）并带正反例；系统提示照旧带方向正反例',
    askF.user.includes('这次只补这一类') &&
      askF.user.includes('谁得知了谁的名字、字号、姓氏、身份或来历') &&
      askF.user.includes('「对方名叫裴渡」「账房姓沈」「对方是渡口账房的先生」') &&
      askF.user.includes('其余类型的「得知」已经记下，不必重复。') &&
      !askF.user.includes('其余类型的也一并列出') &&
      askF.user.includes('正例：') &&
      askF.user.includes('反例：') &&
      askF.system.includes('最容易漏的是「得知对方的姓名、身份或来历」') &&
      askF.system.includes('甲把自己的名字告诉乙，记「乙得知甲的名字」') &&
      askF.system.includes('「告知」「嘱咐」「问」')
  )
  ok(
    '补问救回「X得知Y名叫Z」：逐条带原句核对，落成「X得知：…」事件进已知清单；重复的低价值所知不重复落事件',
    JSON.stringify(factsOf(liu.id, chF.id)) ===
      JSON.stringify(['缆绳又松了，得重新系过', '对方名叫顾长风，字号长风']) &&
      fEvents.length === 2 &&
      fEvents.some(
        (e) =>
          e.description === '柳三娘得知：对方名叫顾长风，字号长风' &&
          e.evidence === '「在下顾某，字号长风。」' &&
          e.characters.join() === '柳三娘'
      ) &&
      round3.logs.some((l) => l.includes(`[archive] 第 ${posF} 章补问补到 1 条「得知」`)) &&
      !round3.logs.some((l) => l.includes('仍没有姓名 / 身份类'))
  )

  // 正文没有报名字的迹象、已有别的类型的已知：不补问
  const chG = store.insertChapter({
    lineId: main,
    parentChapterId: chF.id,
    title: '过江',
    content: CONTENT_G,
    summary: '',
    meta: {}
  })
  archiveQueue.push({
    events: [
      {
        type: 'place',
        characters: ['柳三娘', '顾长风'],
        place: '对岸',
        desc: '柳三娘送顾长风过江',
        evidence: '柳三娘撑船离了岸',
        learned: [{ character: '柳三娘', fact: '顾长风要过江去' }]
      }
    ]
  })
  const archiveBeforeG = archiveCalls
  await captureLogs(async () => {
    archive.scheduleEventExtraction(main)
    await archive.eventExtractionSettled()
  })
  ok(
    '正文没有报名字的迹象、已有别的类型的已知：不补问（不增加无谓调用）',
    knowledgeCalls === knowledgeBeforeF + 1 &&
      archiveCalls === archiveBeforeG + 1 &&
      store.unarchivedChapters([chG]).length === 0 &&
      factsOf(liu.id, chG.id).length === 1
  )

  // 正文有报名字的迹象、但主抽取已记下姓名类的所知：不补问
  const chH = store.insertChapter({
    lineId: main,
    parentChapterId: chG.id,
    title: '报门',
    content: CONTENT_H,
    summary: '',
    meta: {}
  })
  archiveQueue.push({
    events: [
      {
        type: 'event',
        characters: ['裴小川', '顾长风'],
        place: '',
        desc: '裴小川报了名号',
        evidence: '「在下裴小川，是账房先生沈青梧的学徒。」',
        learned: [{ character: '顾长风', fact: '对方名叫裴小川，是沈青梧的学徒' }]
      }
    ]
  })
  const archiveBeforeH = archiveCalls
  await captureLogs(async () => {
    archive.scheduleEventExtraction(main)
    await archive.eventExtractionSettled()
  })
  ok(
    '正文有报名字的迹象、但已知里已有姓名类的所知：不补问',
    knowledgeCalls === knowledgeBeforeF + 1 &&
      archiveCalls === archiveBeforeH + 1 &&
      JSON.stringify(factsOf(gu.id, chH.id)) === JSON.stringify(['对方名叫裴小川，是沈青梧的学徒'])
  )

  // 正文有报名字的迹象、但人物表里没有人出场：补问也记不到谁头上，不问
  const chI = store.insertChapter({
    lineId: main,
    parentChapterId: chH.id,
    title: '江风',
    content: CONTENT_I,
    summary: '',
    meta: {}
  })
  archiveQueue.push({ events: [] })
  const archiveBeforeI = archiveCalls
  await captureLogs(async () => {
    archive.scheduleEventExtraction(main)
    await archive.eventExtractionSettled()
  })
  ok(
    '正文有报名字的迹象、但人物表里没有人出场：不补问',
    knowledgeCalls === knowledgeBeforeF + 1 &&
      archiveCalls === archiveBeforeI + 1 &&
      store.unarchivedChapters([chI]).length === 0
  )

  // 补问没补回姓名类：只记一条日志，不再追问（最多一次）
  dbMod.getDb().prepare('DELETE FROM archive_marks WHERE chapter_id = ?').run(chF.id)
  archiveQueue.push(answerF)
  knowledgeQueue.push({ learned: [] })
  const archiveBeforeRerun = archiveCalls
  const round3Again = await captureLogs(async () => {
    archive.scheduleEventExtraction(main)
    await archive.eventExtractionSettled()
  })
  ok(
    '补问后仍没有姓名 / 身份类的「得知」：只记一条日志，不再追问',
    knowledgeCalls === knowledgeBeforeF + 2 &&
      archiveCalls === archiveBeforeRerun + 1 &&
      round3Again.logs.some(
        (l) =>
          l.includes('[archive]') &&
          l.includes(`第 ${posF} 章补问后仍没有姓名 / 身份类的「得知」（出场人物：`)
      ) &&
      !round3Again.logs.some((l) => l.includes('补问后已知清单仍为 0 条')) &&
      JSON.stringify(factsOf(liu.id, chF.id)) === JSON.stringify(['缆绳又松了，得重新系过'])
  )

  // ── ⑩-4 收尾补丁：原句对不上正文时退一步取最长逐字片段（≥ 12 字救回、不足照旧丢弃）；「得知」指向自己的不记并留痕 ──
  // 真实抽查：引句与正文只差标点或漏字就整条丢，一章 4 条丢 2、其中一条是核心剧情；补问得到「周衡得知：对方是周探长」（周探长就是周衡）
  const zhou = store.saveCharacter({ lineId: main, name: '周衡', role: '探长' })
  const shenWu = store.saveCharacter({ lineId: main, name: '沈雾', role: '渡口船家' })
  // 周衡起初没有别称：「周探长」是本章主抽取才报上来的，自指判定要把它算上才拦得住同一条回答里的自指「得知」
  const CONTENT_J =
    '周衡把名帖递过去：「在下周探长，江州来的。」\n\n沈雾接过名帖，看了一眼，没有伸手。\n\n「探长深夜到渡口，是为了那只黑陶罐？」'
  // 模型引句在「。」处和正文重新对上：公共片段是「。」＋换行＋这句（归一化后 19 字），两头修掉后是这 16 字
  const EV_J_RESCUED = '沈雾接过名帖，看了一眼，没有伸手'
  const chJ = store.insertChapter({
    lineId: main,
    parentChapterId: chI.id,
    title: '名帖',
    content: CONTENT_J,
    summary: '',
    meta: {}
  })
  const posJ = posOf(chJ.id)
  archiveQueue.push({
    events: [
      {
        // 引句把中间的「在下周探长，江州来的。」整段漏了、还换了引号：逐字核对不过，但共享 19 字的片段
        type: 'event',
        characters: ['周衡', '沈雾'],
        place: '渡口',
        desc: '沈雾接过名帖没有伸手',
        evidence: '周衡把名帖递过去：“在下周探长。”沈雾接过名帖，看了一眼，没有伸手。',
        learned: [
          { character: '周衡', fact: '对方是周探长' },
          { character: '沈雾', fact: '沈雾是渡口船家' },
          { character: '沈雾', fact: '对方名叫周探长' }
        ]
      },
      {
        // 编的原句：与正文只有「名帖」「沈雾」这类零碎字样对得上，不足 12 字 → 照旧丢弃
        type: 'event',
        characters: ['沈雾'],
        place: '船头',
        desc: '沈雾把名帖烧了',
        evidence: '沈雾在船头数了三遍名帖上的字，然后把它烧了。'
      }
    ],
    aliases: [{ character: '周衡', alias: '周探长' }]
  })
  const archiveBeforeJ = archiveCalls
  const knowledgeBeforeJ = knowledgeCalls
  const round4 = await captureLogs(async () => {
    archive.scheduleEventExtraction(main)
    await archive.eventExtractionSettled()
  })
  const jEvents = store.listEvents([chJ.id])
  ok(
    `原句对不上正文但与正文共享 ≥ 12 字：救回，evidence 换成正文里那一段原文（${jEvents[0]?.evidence}）`,
    jEvents.length === 1 &&
      jEvents[0].description === '沈雾接过名帖没有伸手' &&
      jEvents[0].evidence === EV_J_RESCUED &&
      CONTENT_J.includes(jEvents[0].evidence)
  )
  ok(
    '救回的留痕：原句对不上正文，退一步取最长逐字片段（16 字，两头标点修掉），带模型引的原句',
    archiveCalls === archiveBeforeJ + 1 &&
      round4.logs.some(
        (l) =>
          l.includes(
            `[archive] 第 ${posJ} 章「沈雾接过名帖没有伸手」原句对不上正文，退一步取最长逐字片段（16 字）`
          ) &&
          l.includes(`：「${EV_J_RESCUED}」`) &&
          l.includes('模型引的「周衡把名帖递过去')
      )
  )
  ok(
    '共享不足 12 字：仍丢弃并照旧留痕，不为它退一步',
    round4.warnings.some((w) =>
      w.includes(`[archive] 第 ${posJ} 章丢弃一条事件：（原句对不上正文）「沈雾把名帖烧了」`)
    ) &&
      round4.warnings.some((w) => w.includes(`第 ${posJ} 章有 1 条事件没过核对，已丢弃`)) &&
      !round4.logs.some((l) => l.includes('退一步') && l.includes('沈雾把名帖烧了'))
  )
  ok(
    '「得知」指向自己不记：对方是周探长（周探长是本章才报上来的别称）记在周衡头上、fact 以本名 +「是」开头的都拦下并留痕；沈雾得知对方名叫周探长照旧记',
    JSON.stringify(factsOf(zhou.id, chJ.id)) === '[]' &&
      JSON.stringify(factsOf(shenWu.id, chJ.id)) === JSON.stringify(['对方名叫周探长']) &&
      round4.warnings.some(
        (w) =>
          w.includes(`[archive] 第 ${posJ} 章有 2 条「得知」指向自己（自指所知不记）：`) &&
          w.includes('周衡｜对方是周探长') &&
          w.includes('沈雾｜沈雾是渡口船家')
      ) &&
      knowledgeCalls === knowledgeBeforeJ
  )

  // 补问路径同样走这套核对：自指的不记、原句有出入的退一步救回
  const CONTENT_K = '沈雾问来人姓名，周衡把名帖递过去，说是在下周探长。\n\n船尾的灯灭了。'
  const EV_K_RESCUED = '沈雾问来人姓名，周衡把名帖递过去'
  const chK = store.insertChapter({
    lineId: main,
    parentChapterId: chJ.id,
    title: '来客',
    content: CONTENT_K,
    summary: '',
    meta: {}
  })
  const posK = posOf(chK.id)
  archiveQueue.push({ events: [] })
  knowledgeQueue.push({
    learned: [
      { character: '周衡', fact: '对方是周探长', evidence: '周衡把名帖递过去' },
      {
        character: '沈雾',
        fact: '对方是周探长',
        evidence: '沈雾问来人姓名，周衡把名帖递过去：“在下周探长。”'
      },
      {
        character: '沈雾',
        fact: '船尾的灯灭了',
        evidence: '船头的灯灭了，沈雾数了三遍名帖上的字。'
      }
    ]
  })
  const archiveBeforeK = archiveCalls
  const knowledgeBeforeK = knowledgeCalls
  const round5 = await captureLogs(async () => {
    archive.scheduleEventExtraction(main)
    await archive.eventExtractionSettled()
  })
  const kEvents = store.listEvents([chK.id])
  ok(
    '补问的「得知」：指向自己的不记并留痕；原句有出入但共享 16 字的救回（evidence 是正文原样）；共享不足的照旧不记',
    knowledgeCalls === knowledgeBeforeK + 1 &&
      archiveCalls === archiveBeforeK + 1 &&
      kEvents.length === 1 &&
      kEvents[0].description === '沈雾得知：对方是周探长' &&
      kEvents[0].evidence === EV_K_RESCUED &&
      CONTENT_K.includes(kEvents[0].evidence) &&
      JSON.stringify(factsOf(zhou.id, chK.id)) === '[]' &&
      JSON.stringify(factsOf(shenWu.id, chK.id)) === JSON.stringify(['对方是周探长']) &&
      round5.logs.some(
        (l) =>
          l.includes(
            `[archive] 第 ${posK} 章补问的「得知」「沈雾｜对方是周探长」原句对不上正文，退一步取最长逐字片段（16 字）`
          ) && l.includes(`「${EV_K_RESCUED}」`)
      ) &&
      round5.warnings.some((w) =>
        w.includes(
          `[archive] 第 ${posK} 章有 1 条「得知」指向自己（自指所知不记）：周衡｜对方是周探长`
        )
      ) &&
      round5.warnings.some((w) =>
        w.includes(
          `[archive] 第 ${posK} 章补问的「得知」有 1 条没过核对，不记：沈雾｜船尾的灯灭了（原句对不上正文`
        )
      )
  )

  // v3 库带着已有的档案数据升到当前版本：补别称列（v4）、summary_hash / summary_prev（v5 死列）与 guide / next_guide（v7），一行不少，升级前再留一份快照
  const beforeUpgrade = {
    books: count('books'),
    lines: count('lines'),
    chapters: count('chapters'),
    characters: count('characters'),
    events: count('events'),
    character_knowledge: count('character_knowledge'),
    archive_marks: count('archive_marks')
  }
  const snapshots = () =>
    readdirSync(DATA).filter((f) => f.startsWith('backup-pre-migrate-')).length
  const snapshotsBefore = snapshots()
  dbMod.closeDb()
  const raw3 = new DatabaseSync(join(DATA, 'novel.db'))
  raw3.exec('ALTER TABLE characters DROP COLUMN aliases')
  raw3.exec('PRAGMA user_version = 3')
  raw3.close()
  const db4 = dbMod.getDb()
  ok(
    'v3 → v7：版本号 7、别称列就位、书 / 线 / 章 / 人物 / 事件 / 所知 / 抽取记录一行不少、升级前又留了快照',
    db4.prepare('PRAGMA user_version').get().user_version === 7 &&
      db4
        .prepare('PRAGMA table_info(characters)')
        .all()
        .some((c) => c.name === 'aliases') &&
      Object.entries(beforeUpgrade).every(([t, n]) => count(t) === n) &&
      snapshots() === snapshotsBefore + 1 &&
      db4.prepare("SELECT count(*) AS n FROM characters WHERE aliases != '[]'").get().n === 0
  )

  // ── ⑪ 抽取失败：只记日志、不崩、进入冷却；已有的档案不动 ──
  const ghost = store.insertChapter({
    lineId: main,
    parentChapterId: store.listChapters(main).at(-1)?.id ?? '',
    title: '新章',
    content: '新章的正文。',
    summary: '',
    meta: {}
  })
  archiveQueue.push('这不是 JSON，只是一段话。', '这也不是 JSON。')
  const eventsBefore = count('events')
  const warn = console.warn
  const warnings = []
  console.warn = (...args) => warnings.push(args.join(' '))
  try {
    archive.noteRevisedForArchive(ghost.id)
    await archive.eventExtractionSettled()
  } finally {
    console.warn = warn
  }
  ok(
    '模型两次都不是 JSON：记一条带冷却的告警，已有的档案不动',
    warnings.some((w) => w.includes('[archive] 事件抽取失败') && w.includes('60 秒后再试')) &&
      count('events') === eventsBefore &&
      store.unarchivedChapters([store.getChapter(ghost.id)]).length === 1
  )
  const callsInCooldown = archiveCalls
  archive.scheduleEventExtraction(main)
  await archive.eventExtractionSettled()
  ok('冷却期内再触发不调模型', archiveCalls === callsInCooldown)

  console.log(`\n[全书档案冒烟] ${passed} 通过 / ${failed} 失败`)
} catch (e) {
  ok(`异常：${e instanceof Error ? (e.stack ?? e.message) : String(e)}`, false)
} finally {
  llm.close()
  try {
    dbMod.closeDb()
  } catch {}
  await removeTempDir(DATA)
}
process.exitCode = failed ? 1 : 0
