// 全书档案冒烟（长期记忆阶段二 A）：旧库迁移后旧数据都在、入书后事件落库且原句校验、人物已知清单（追加 / 去重 / 上限）、
// 分词检索命中带章号与出处、短词 LIKE 兜底、只在纪要或标题里命中的标注、改稿后重抽与索引更新、删末章同步删、
// 分叉线的章序号与所知继承、相关前情注入、没有 FTS5 时的兜底打分、抽取失败不崩且冷却。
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
/** 下一次（或接下来几次）抽取调用的应答；空则按章题给默认应答 */
const archiveQueue = []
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
          type: 'event',
          characters: ['林晚'],
          place: '渡口',
          desc: '这条的原句是编的',
          evidence: '林晚在码头上买了一把新伞。',
          learned: [{ character: '林晚', fact: '不该被记下' }]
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
      text = JSON.stringify({ learned: [] })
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
  ok('结构版本号升到 4', db.prepare('PRAGMA user_version').get().user_version === 4)
  ok(
    '人物表补了别称列 aliases，存量人物起初没有别称',
    db
      .prepare('PRAGMA table_info(characters)')
      .all()
      .some((c) => c.name === 'aliases') && store.getCharacter('old-p1')?.aliases.length === 0
  )
  const count = (t) => db.prepare(`SELECT count(*) AS n FROM ${t}`).get().n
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
  archive.scheduleEventExtraction(main)
  await archive.eventExtractionSettled()
  const events = store.listEvents(['old-ch1', 'old-ch2', 'old-ch3'])
  const ch1Events = events.filter((e) => e.chapterId === 'old-ch1')
  ok(
    '三章各抽一次（共 3 次模型调用），最新的先抽',
    archiveCalls === 3 &&
      seen.find((s) => s.system.includes('全书档案维护员'))?.user.includes('《灰袍人》')
  )
  ok('第 1 章落库 2 条事件（原句对不上正文的那条被丢弃）', ch1Events.length === 2)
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

  // ── ⑩ 抽取失败：只记日志、不崩、进入冷却；已有的档案不动 ──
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
