// 长期记忆阶段三「巩固与风格」冒烟：不起 dist 服务——直接调 dist 里的模块，模型请求打到本进程内的桩（端口 3972，按 system 身份行路由）。
// 覆盖：
//   ① v4 库升到 v5：补 archive_marks.summary_hash / summary_prev 与 books.style_profile，旧数据一行不少，升级前留快照
//   ② 纪要对照原文校对：改对（只改 summary、正文不动、旧纪要留痕）/ 指认没过核对不采纳 / 核对无误只记指纹 /
//      改过之后前情梗概按新纪要更正 / 取写作上下文后后台补校（每轮至多 20 章、新的先校）/ 失败冷却不崩 / 换库不写回 /
//      只换词或短语、不删内容（整句 → 删除、整句 → 正文碎片、超长短语都拒；词 → 词通过）
//   ③ 巩固任务：不一致只建议不改设定卡 / 人物状态 / 伏笔；提炼新卡带原句、同题不重复、超限截断；
//      挂在审计上：原审计报告照常出、巩固结果并进去；巩固失败审计照样 done
//   ④ 前情梗概整份重建：成功换新、失败 / 不合格 / 过于简略保留旧的
//   ⑤ 文风画像：确定性统计口径手算对照、要点原句核对、写手提示附「本书既有文风」且排在作者设置之后、没正文不附
//   ⑥ 审读「风格」一节：引句逐条核对、确定性指标（字数偏离 / 高频口癖）、模型失败只剩指标、只建议不改稿
// 须先 npm run build（冒烟打的是 dist）。

import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { removeTempDir } from './temp-dir.mjs'

const root = process.cwd()
const STUB_PORT = 3972
const DATA = mkdtempSync(join(tmpdir(), 'nm-consolidate-smoke-'))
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

// ── 本进程内的模型桩：按系统提示的身份行路由，各吃各的队列 ──────────────────
const seen = []
const queues = {
  proofread: [], // 你是章纪要校对员
  consolidate: [], // 你是设定巩固员
  rebuild: [], // 你是前情梗概重建员
  profile: [], // 你是文风画像师
  styleReview: [], // 你是文风审读员
  reviewer: [] // 你是独立的审稿编辑（原审计 / 审读主调用）
}
const calls = { proofread: 0, recap: 0, other: 0 }
const badJson = '这不是 JSON，只是一段话。'
const defaults = {
  proofread: () => JSON.stringify({ fixes: [] }),
  consolidate: () => JSON.stringify({ inconsistencies: [], newCards: [] }),
  rebuild: () =>
    JSON.stringify({
      plot: `重建的梗概：林岸藏进蔗糖筐随船离港，老船工点破悬赏。${'细节。'.repeat(20)}`,
      foreshadowsOpen: '断刀的「沈」字',
      relations: '林岸与老船工互相警惕',
      timePlace: '夜，货船蔗糖舱'
    }),
  profile: () => JSON.stringify({ points: [] }),
  styleReview: () =>
    JSON.stringify({ level: 'good', overall: '贴合。', findings: [], suggestions: [] }),
  reviewer: () =>
    JSON.stringify({
      verdict: '整体节奏健康。',
      findings: [
        { dimension: '剧情空转', level: 'warn', quote: '光晕被雾泡开', comment: '同构场景。' }
      ],
      suggestions: ['下一章换场景'],
      score: 78
    })
}
let holdProofread = null // 扣住下一次校对应答：{ arrived, gate }
const llm = createServer((req, res) => {
  if (req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'stub-model' }] }))
    return
  }
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', async () => {
    const parsed = JSON.parse(body)
    const system = parsed.messages?.find((m) => m.role === 'system')?.content ?? ''
    const user = (parsed.messages ?? [])
      .filter((m) => m.role === 'user' && typeof m.content === 'string')
      .map((m) => m.content)
      .join('\n')
    seen.push({ system, user })
    let text = '{}'
    let lane = null
    if (system.includes('你是章纪要校对员')) lane = 'proofread'
    else if (system.includes('你是设定巩固员')) lane = 'consolidate'
    else if (system.includes('你是前情梗概重建员')) lane = 'rebuild'
    else if (system.includes('你是文风画像师')) lane = 'profile'
    else if (system.includes('你是文风审读员')) lane = 'styleReview'
    else if (system.includes('你是前情梗概维护员')) {
      calls.recap += 1
      text = JSON.stringify({
        plot: `合并第${calls.recap}版：林岸藏进蔗糖筐。`,
        relations: '林岸与老船工'
      })
    } else if (system.includes('你是独立的审稿编辑')) lane = 'reviewer'
    else if (system.includes('你是全书档案维护员')) text = JSON.stringify({ events: [] })
    else if (system.includes('你是人物所知记录员')) text = JSON.stringify({ learned: [] })
    else {
      calls.other += 1
      text = '{}'
    }
    if (lane) {
      calls[lane] = (calls[lane] ?? 0) + 1
      text = queues[lane].length ? queues[lane].shift() : defaults[lane]()
    }
    if (holdProofread && system.includes('你是章纪要校对员')) {
      const h = holdProofread
      holdProofread = null
      h.arrived()
      await h.gate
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

const count = (db, table) => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n
const addChapter = (lineId, title, content, summary) => {
  const prev = store.listChapters(lineId).at(-1)
  return store.insertChapter({
    lineId,
    parentChapterId: prev?.id ?? '',
    title,
    content,
    summary,
    meta: {}
  })
}
const recapRoleCalls = () => seen.filter((s) => s.system.includes('你是前情梗概维护员'))
const waitJob = async (jobId, pred, timeoutMs = 30_000) => {
  const t0 = Date.now()
  for (;;) {
    const job = store.getJob(jobId)
    if (job && pred(job)) return job
    if (Date.now() - t0 > timeoutMs)
      throw new Error(`任务 ${jobId} 等待超时（state=${job?.state}）`)
    await new Promise((r) => setTimeout(r, 50))
  }
}

try {
  llm.listen(STUB_PORT)

  // ── ① v4 库升到 v5 ────────────────────────────────────────────────────────
  dbMod.getDb()
  dbMod.closeDb()
  const raw = new DatabaseSync(join(DATA, 'novel.db'))
  raw.exec('ALTER TABLE books DROP COLUMN style_profile')
  raw.exec('ALTER TABLE archive_marks DROP COLUMN summary_hash')
  raw.exec('ALTER TABLE archive_marks DROP COLUMN summary_prev')
  raw.exec('PRAGMA user_version = 4')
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
  const OLD = [
    [
      'old-ch1',
      '',
      1,
      '渡口',
      '林晚蹲在渡口的石阶上，把黑陶罐从淤泥里刨出来。',
      '林晚在渡口捡到黑陶罐。'
    ],
    ['old-ch2', 'old-ch1', 2, '夜航', '蓑衣老船工提灯下舱，径直站在蔗糖筐前。', '老船工点破悬赏。'],
    [
      'old-ch3',
      'old-ch2',
      3,
      '灰袍人',
      '来人穿着一身灰色的袍子，站在船头不肯坐下。',
      '灰袍人现身，站着不肯。'
    ]
  ]
  for (const [i, [id, parent, no, title, content, summary]] of OLD.entries())
    oldCh.run(id, 'old-line', parent, no, title, content, summary, '{}', now + i, now + i)
  // v4 时已经有抽取记录（只有正文指纹）：升级后这些章应当被认成「没校对过」
  raw
    .prepare('INSERT INTO archive_marks (chapter_id, content_hash, at) VALUES (?, ?, ?)')
    .run('old-ch1', 'h1', now)
  raw
    .prepare(
      "INSERT INTO cards (id, book_id, line_id, kind, title, reader_text, author_text, reveal_plan, data, pinned, tags, created_at, updated_at) VALUES (?, ?, ?, 'item', ?, ?, '', '', '{}', 0, '', ?, ?)"
    )
    .run('old-c1', 'old-book', 'old-line', '黑陶罐', '渡口淤泥里出土的黑陶罐', now, now)
  raw.close()
  const snapshots = () =>
    readdirSync(DATA).filter((f) => f.startsWith('backup-pre-migrate-')).length
  const snapBefore = snapshots()
  let db = dbMod.getDb()
  const cols = (t) =>
    db
      .prepare(`PRAGMA table_info(${t})`)
      .all()
      .map((c) => c.name)
  ok(
    'v4 → v7：版本号 7；archive_marks 补 summary_hash / summary_prev、books 补 style_profile、chapter_versions 补 title / summary、chapters 补 guide、lines 补 next_guide',
    db.prepare('PRAGMA user_version').get().user_version === 7 &&
      ['summary_hash', 'summary_prev'].every((c) => cols('archive_marks').includes(c)) &&
      cols('books').includes('style_profile') &&
      ['title', 'summary'].every((c) => cols('chapter_versions').includes(c)) &&
      cols('chapters').includes('guide') &&
      cols('lines').includes('next_guide')
  )
  ok(
    '旧数据一行不少：书 / 线 / 章 / 设定卡 / 抽取记录',
    ['books', 'lines', 'chapters', 'cards', 'archive_marks'].every(
      (t) => count(db, t) === (t === 'archive_marks' ? 1 : t === 'chapters' ? 3 : 1)
    )
  )
  ok(
    '已有的抽取记录只补了空指纹（没校对过）、正文指纹原样；书起初没有画像',
    db
      .prepare('SELECT content_hash, summary_hash, summary_prev FROM archive_marks')
      .all()
      .every((r) => r.content_hash === 'h1' && r.summary_hash === '' && r.summary_prev === '') &&
      db.prepare('SELECT style_profile FROM books').get().style_profile === '' &&
      db.prepare('SELECT summary FROM chapters WHERE id = ?').get('old-ch3').summary ===
        '灰袍人现身，站着不肯。'
  )
  ok('升级前又留了快照', snapshots() === snapBefore + 1)
  ok(
    '存量章被认成没校对过（三章都要补校）',
    store.unproofreadChapters(store.listChapters('old-line')).length === 3
  )

  // ── ② 纪要对照原文校对 ─────────────────────────────────────────────────────
  const consolidate = await import(url('director/consolidate.js'))
  const recap = await import(url('director/storyRecap.js'))
  const archive = await import(url('director/archive.js'))
  const main = 'old-line'
  const ch1 = store.getChapter('old-ch1')
  const ch2 = store.getChapter('old-ch2')
  const ch3 = store.getChapter('old-ch3')
  // 先并一次梗概：之后校对改了第 3 章纪要，梗概要按新纪要更正（不是重写纪要）
  recap.scheduleStoryRecap(main)
  await recap.storyRecapSettled()
  await archive.eventExtractionSettled()
  const runningBefore = store.getRunningMemory(main)
  ok('先有一份合并出来的前情梗概', !!runningBefore && runningBefore.content.includes('合并第1版'))
  // 新的先校：第 3 章（灰袍人）先被捞到
  queues.proofread.push(
    JSON.stringify({
      fixes: [
        { wrong: '灰袍人', right: '来人', evidence: '来人穿着一身灰色的袍子，站在船头不肯坐下。' },
        { wrong: '现身', right: '出现', evidence: '站着' },
        { wrong: '站着', right: '立着', evidence: '来人穿着一身灰色的袍子，站在船头不肯坐下。' },
        {
          wrong: '纪要里没有的词',
          right: 'x',
          evidence: '来人穿着一身灰色的袍子，站在船头不肯坐下。'
        },
        { wrong: '不肯', right: '绝不', evidence: '这句话正文里没有' },
        { wrong: '，站着不肯', right: '', evidence: '这句话正文里没有' }
      ]
    })
  )
  const proofCalls0 = calls.proofread
  const proofLogs = await captureLogs(async () => {
    consolidate.scheduleSummaryProofread(main)
    await consolidate.summaryProofreadSettled()
    await recap.storyRecapSettled()
  })
  const c3 = store.getChapter('old-ch3')
  const mark3 = db.prepare('SELECT * FROM archive_marks WHERE chapter_id = ?').get('old-ch3')
  ok(
    '改对：纪要里正文没有的「灰袍人」换成正文里的「来人」；正文一个字不动',
    c3.summary === '来人现身，站着不肯。' &&
      c3.content === ch3.content &&
      c3.wordCount === ch3.wordCount
  )
  ok(
    '没过核对的指认逐条不采纳并留痕：替换词不在正文 / 指认的词正文里其实有 / 纪要里找不到 / 依据原句对不上 / 删除项',
    proofLogs.warnings.some(
      (w) =>
        w.includes('5 处指认没过核对') &&
        w.includes('「现身→出现」（替换的说法正文里没有）') &&
        w.includes('「站着→立着」（替换的说法正文里没有）') &&
        w.includes('「纪要里没有的词」（纪要里找不到这个说法）') &&
        w.includes('「不肯」（正文里其实有这个说法）') &&
        w.includes('「，站着不肯」（不允许删除）')
    )
  )
  ok(
    '旧纪要留痕：日志里有旧 / 新纪要与每处改动；archive_marks.summary_prev 存着改写前的纪要',
    proofLogs.logs.some((l) => l.includes('旧纪要：灰袍人现身，站着不肯。')) &&
      proofLogs.logs.some((l) => l.includes('新纪要：来人现身，站着不肯。')) &&
      proofLogs.logs.some((l) => l.includes('「灰袍人」→「来人」｜依据「来人穿着一身灰色的袍子')) &&
      mark3.summary_prev === '灰袍人现身，站着不肯。' &&
      mark3.summary_hash === store.contentHash('来人现身，站着不肯。')
  )
  ok(
    '这一轮校对了 3 章（新的先校：第 3 章第一个）',
    calls.proofread === proofCalls0 + 3 &&
      seen
        .filter((s) => s.system.includes('你是章纪要校对员'))
        [proofCalls0].user.includes('《灰袍人》')
  )
  ok(
    '核对无误的章只记指纹、不动纪要（第 1 / 2 章）',
    store.getChapter('old-ch1').summary === ch1.summary &&
      store.getChapter('old-ch2').summary === ch2.summary &&
      store.unproofreadChapters(store.listChapters(main)).length === 0
  )
  ok(
    '已有的抽取记录没被校对覆盖：第 1 章正文指纹仍是 h1',
    db.prepare('SELECT content_hash FROM archive_marks WHERE chapter_id = ?').get('old-ch1')
      .content_hash === 'h1'
  )
  const merges = recapRoleCalls()
  ok(
    '纪要改过 → 前情梗概按新纪要更正：合并请求带「纪要已更新的章」与新纪要，不带「已改稿的章」',
    merges.length >= 2 &&
      merges.at(-1).user.includes('〔纪要已更新的章〕') &&
      merges.at(-1).user.includes('可能含已被改稿推翻的旧说法，涉及下面这些章的条目以新纪要为准') &&
      merges.at(-1).user.includes('第3章《灰袍人》：来人现身，站着不肯。') &&
      !merges.at(-1).user.includes('已改稿的章') &&
      !merges.at(-1).user.includes('灰袍人现身') &&
      store.getRunningMemory(main).content.includes(`合并第${calls.recap}版`)
  )
  {
    const n = seen.length
    consolidate.scheduleSummaryProofread(main)
    await consolidate.summaryProofreadSettled()
    ok('都校对过之后再触发不调模型', seen.length === n)
  }
  // 换库不写回：校对应答扣在半路，期间 closeDb（恢复备份的实质）
  {
    addChapter(main, '第四章', '港口的灯笼一盏一盏灭了。', '灯笼灭了。')
    queues.proofread.push(
      JSON.stringify({
        fixes: [{ wrong: '灯笼', right: '灯火', evidence: '港口的灯笼一盏一盏灭了。' }]
      })
    )
    let release = () => {}
    let arrived = () => {}
    const arrivedP = new Promise((r) => (arrived = r))
    const gateP = new Promise((r) => (release = r))
    holdProofread = { arrived, gate: gateP }
    consolidate.scheduleSummaryProofread(main)
    await arrivedP
    dbMod.closeDb()
    release()
    await consolidate.summaryProofreadSettled()
    db = dbMod.getDb()
    const c4 = store.listChapters(main).at(-1)
    ok(
      '校对进行中换库：换库前算出的改写不落库（纪要原样、仍算没校对）',
      c4.summary === '灯笼灭了。' && store.unproofreadChapters([c4]).length === 1
    )
  }
  // 失败：模型两次都不是 JSON → 只记日志、进入冷却；纪要不动
  {
    const c4 = store.listChapters(main).at(-1)
    queues.proofread.push(badJson, badJson)
    const warns = await captureLogs(async () => {
      consolidate.scheduleSummaryProofread(main)
      await consolidate.summaryProofreadSettled()
    })
    const proofCalls1 = calls.proofread
    consolidate.scheduleSummaryProofread(main)
    await consolidate.summaryProofreadSettled()
    ok(
      '校对失败：记一条带冷却的告警，纪要不动；冷却期内再触发不调模型',
      warns.warnings.some(
        (w) => w.includes('[consolidate] 纪要校对失败') && w.includes('60 秒后再试')
      ) &&
        store.getChapter(c4.id).summary === '灯笼灭了。' &&
        calls.proofread === proofCalls1
    )
  }
  // 取写作上下文后后台补校，每轮至多 20 章、新的先校（另一本书，避开冷却）
  {
    const book = store.createBook({ title: '长书' })
    const line = book.activeLineId
    for (let n = 1; n <= 25; n++)
      addChapter(line, `第${n}章`, `第${n}章的正文。`, `第${n}章的纪要。`)
    const { execTool } = await import(url('agent/tools.js'))
    const calls0 = calls.proofread
    const res = execTool('get_write_context', {}, { bookId: book.id })
    await consolidate.summaryProofreadSettled()
    await recap.storyRecapSettled()
    await archive.eventExtractionSettled()
    const left = store.unproofreadChapters(store.effectiveChapters(line))
    const firstUser = seen.filter((s) => s.system.includes('你是章纪要校对员'))[calls0].user
    ok(
      '取写作上下文后后台补校：一轮至多 20 章、最新的先校；取上下文当次照常返回',
      res.ok &&
        calls.proofread === calls0 + 20 &&
        left.length === 5 &&
        firstUser.includes('《第25章》')
    )
    const proofreadReq = seen.filter((s) => s.system.includes('你是章纪要校对员'))[calls0]
    ok(
      '校对提示：替换说法取正文里最短够用的片段，不整句照搬（系统提示与应答形状都写明）',
      proofreadReq.system.includes('最短够用') &&
        proofreadReq.system.includes('不要整句照搬') &&
        firstUser.includes('正文里最短够用的说法')
    )
    consolidate.scheduleSummaryProofread(line)
    await consolidate.summaryProofreadSettled()
    ok(
      '下一轮把剩下的校完',
      store.unproofreadChapters(store.effectiveChapters(line)).length === 0 &&
        calls.proofread === calls0 + 25
    )
  }
  // 只换词 / 短语、不删内容（2026-12-03 线上实锤：整句被换成正文碎片「…安葬。推车。途中…」、整句被删，纪要改残）
  {
    const edge = store.createBook({ title: '校对边界之书' }).activeLineId
    const TEXT =
      '林晚蹲在渡口的石阶上，把黑陶罐从淤泥里刨出来。蓑衣老船工提灯下舱，径直站在蔗糖筐前。'
    const SUMMARY = '林晚在渡口捡到黑陶罐。老船工提灯一路照到蔗糖筐前才停下。她走的是青石阶。'
    const c = addChapter(edge, '边界', TEXT, SUMMARY)
    queues.proofread.push(
      JSON.stringify({
        fixes: [
          // 整句 → 删除
          { wrong: '林晚在渡口捡到黑陶罐。', right: '', evidence: TEXT },
          // 词 → 删除
          { wrong: '捡到', right: '', evidence: TEXT },
          // 整句 → 正文碎片
          {
            wrong: '老船工提灯一路照到蔗糖筐前才停下。',
            right: '蔗糖筐。',
            evidence: '蓑衣老船工提灯下舱，径直站在蔗糖筐前。'
          },
          // 超过 12 字的短语 → 正文里的词
          { wrong: '提灯一路照到蔗糖筐前才停下', right: '老船工', evidence: TEXT },
          // 词 → 超过 12 字的说法
          { wrong: '青石阶', right: '蹲在渡口的石阶上，把黑陶罐从淤泥里刨出来', evidence: TEXT },
          // 词 → 词：通过
          { wrong: '青石阶', right: '石阶', evidence: '林晚蹲在渡口的石阶上' }
        ]
      })
    )
    const proofCalls2 = calls.proofread
    const edgeLogs = await captureLogs(async () => {
      consolidate.scheduleSummaryProofread(edge)
      await consolidate.summaryProofreadSettled()
      await recap.storyRecapSettled()
    })
    const after = store.getChapter(c.id)
    ok(
      '整句 → 删除 / 整句 → 正文碎片 / 超长短语都拒：纪要只多了「青石阶 → 石阶」这一处词对词的替换，正文不动',
      after.summary === SUMMARY.replace('青石阶', '石阶') && after.content === TEXT
    )
    ok(
      '拒绝的逐条留痕：整句 / 整段不接受、不允许删除、替换的说法超过 12 字',
      edgeLogs.warnings.some(
        (w) =>
          w.includes('5 处指认没过核对') &&
          w.includes('「林晚在渡口捡到黑陶罐。」（整句 / 整段不接受，只换词或短语）') &&
          w.includes('「捡到」（不允许删除）') &&
          w.includes('「老船工提灯一路照到蔗糖筐前才停下。」（整句 / 整段不接受，只换词或短语）') &&
          w.includes('「提灯一路照到蔗糖筐前才停下」（整句 / 整段不接受，只换词或短语）') &&
          w.includes('（替换的说法超过 12 字，只换词或短语）')
      ) &&
        edgeLogs.logs.some((l) => l.includes('「青石阶」→「石阶」｜依据「林晚蹲在渡口的石阶上」'))
    )
    const edgeReq = seen.filter((s) => s.system.includes('你是章纪要校对员'))[proofCalls2]
    ok(
      '校对提示写明：只指认词或短语（不超过 12 字）、不给删除项、替换说法取最短够用的词',
      edgeReq.system.includes('只指认词或短语（2–12 字）') &&
        edgeReq.system.includes('不给删除项') &&
        edgeReq.system.includes('通常是一个词或短语（2–8 字') &&
        edgeReq.user.includes('不超过 12 字') &&
        !edgeReq.user.includes('整条删掉时写空串')
    )
  }

  // ── ③ 巩固任务 ────────────────────────────────────────────────────────────
  const { consolidateAfterAudit } = await import(url('director/consolidation.js'))
  const book = store.getBook('old-book')
  store.saveCard({
    lineId: main,
    kind: 'geography',
    title: '雾津港',
    readerText: '南方深水港',
    authorText: '港务官早被买通',
    pinned: true
  })
  store.saveCharacter({ lineId: main, name: '林岸', role: '主角', state: { location: '七号泊位' } })
  store.saveForeshadow({
    lineId: main,
    title: '断刀的来历',
    detail: '刀柄上的「沈」字',
    status: 'open'
  })
  const ch5 = addChapter(
    main,
    '第五章',
    '港务官把银子推了回去。\n\n林岸蜷进舱底蔗糖筐的夹层。',
    '港务官拒贿，林岸登船。'
  )
  const EV_OK = '港务官把银子推了回去。'
  queues.rebuild.push(defaults.rebuild())
  const PROFILE_POINTS = JSON.stringify({
    points: [
      { text: '短句为主。', evidence: EV_OK },
      { text: '编的要点。', evidence: '这句节选里没有' }
    ]
  })
  queues.profile.push(PROFILE_POINTS)
  const CONSOLIDATE_JSON = JSON.stringify({
    inconsistencies: [
      {
        target: 'card',
        name: '雾津港',
        setting: '港务官早被买通',
        text: '港务官拒贿',
        evidence: EV_OK
      },
      {
        target: '人物',
        name: '林岸',
        setting: 'location=七号泊位',
        text: '已在货船上',
        evidence: '林岸蜷进舱底蔗糖筐的夹层。'
      },
      {
        target: 'foreshadow',
        name: '断刀的来历',
        setting: 'open',
        text: '老船工已点破悬赏',
        evidence: '蓑衣老船工提灯下舱，径直站在蔗糖筐前。'
      },
      { target: 'card', name: '查无此卡', setting: 'x', text: 'y', evidence: EV_OK },
      { target: 'card', name: '雾津港', setting: 'x', text: 'y', evidence: '正文里没有这句原话' },
      { target: 'card', name: '雾津港', setting: 'x', text: 'y', evidence: '推' }
    ],
    newCards: [
      {
        kind: 'geography',
        title: '蔗糖舱',
        readerText: '货船舱底堆着咸鱼和蔗糖',
        authorText: '',
        evidence: '林岸蜷进舱底蔗糖筐的夹层。'
      },
      { kind: 'place', title: '咸鱼', readerText: '舱底有咸鱼', evidence: EV_OK },
      { kind: 'item', title: ' 雾 津港。', readerText: '与现有卡同题', evidence: EV_OK },
      { kind: 'item', title: '编的卡', readerText: 'r', evidence: '正文里没有这句原话' },
      { kind: 'item', title: '甲', readerText: 'r', evidence: EV_OK },
      { kind: 'item', title: '乙', readerText: 'r', evidence: EV_OK },
      { kind: 'item', title: '丙', readerText: 'r', evidence: EV_OK },
      { kind: 'item', title: '丁', readerText: 'r', evidence: EV_OK }
    ]
  })
  queues.consolidate.push(CONSOLIDATE_JSON)
  const charBefore = JSON.stringify(store.listCharacters(main))
  const foreBefore = JSON.stringify(store.listForeshadows(main))
  const portCardBefore = JSON.stringify(store.listCards(main).find((c) => c.title === '雾津港'))
  const chaptersNow = store.effectiveChapters(main)
  const consLogs = await captureLogs(async () => {
    const out = await consolidateAfterAudit(book, main, chaptersNow, {})
    globalThis.__outcome = out
  })
  const outcome = globalThis.__outcome
  const cards = store.listCards(main)
  const newCard = cards.find((c) => c.title === '蔗糖舱')
  ok(
    '不一致只建议：设定卡 / 人物状态 / 伏笔一行没动，报告里是「复核」发现',
    JSON.stringify(store.listCharacters(main)) === charBefore &&
      JSON.stringify(store.listForeshadows(main)) === foreBefore &&
      JSON.stringify(cards.find((c) => c.title === '雾津港')) === portCardBefore &&
      outcome.inconsistencies.length === 3 &&
      outcome.findings.filter((f) => f.dimension.endsWith('复核')).length === 3 &&
      outcome.findings.every((f) => !f.comment.includes('已自动')) &&
      outcome.findings.some(
        (f) => f.dimension === '设定卡复核' && f.quote === EV_OK && f.comment.includes('只是建议')
      )
  )
  ok(
    '没过核对的不一致不进报告并留痕（台账里没有 / 原句对不上 / 原句太短）',
    consLogs.warnings.some(
      (w) =>
        w.includes('3 条「不一致」没过核对') &&
        w.includes('查无此卡（台账里没有这一条）') &&
        w.includes('原句对不上近期正文') &&
        w.includes('原句太短')
    )
  )
  ok(
    '提炼新卡：带原句、每次至多 5 张、超出的截断、同题不重复、原句对不上不落库',
    outcome.newCards.length === 5 &&
      cards.filter((c) => c.tags.includes('系统整理')).length === 5 &&
      !cards.some((c) => c.title === '编的卡') &&
      consLogs.warnings.some((w) => w.includes('只留前 5 张')) &&
      consLogs.warnings.some((w) => w.includes('《雾 津港。》（与现有卡同题）')) &&
      consLogs.warnings.some((w) => w.includes('《编的卡》（原句对不上近期正文）'))
  )
  ok(
    '新卡非钉选、标「系统整理，以正文为准」、附依据原句与出处；不认识的类别归 custom',
    !!newCard &&
      newCard.pinned === false &&
      newCard.data.整理说明 === '系统整理，以正文为准' &&
      newCard.data.依据原句 === '林岸蜷进舱底蔗糖筐的夹层。' &&
      newCard.data.出处.startsWith('第5章') &&
      cards.find((c) => c.title === '咸鱼').kind === 'custom' &&
      newCard.kind === 'geography'
  )
  ok(
    '巩固结果：提炼新卡 / 前情梗概 / 文风画像各一条发现，总评追加【巩固】一段',
    outcome.findings.some((f) => f.dimension === '提炼新卡' && f.comment.includes('5 张')) &&
      outcome.findings.some((f) => f.dimension === '前情梗概') &&
      outcome.findings.some((f) => f.dimension === '文风画像') &&
      outcome.summary.startsWith('【巩固】台账有 3 处与近期正文对不上') &&
      outcome.summary.includes('提炼了 5 张新设定卡') &&
      outcome.summary.includes('前情梗概已按校对后的纪要与事件时间线整份重建') &&
      outcome.summary.includes('文风画像已刷新') &&
      outcome.failures.length === 0
  )
  ok(
    '正文与纪要校对无关的一章纪要没被巩固动过',
    store.getChapter('old-ch1').summary === ch1.summary
  )

  // 挂在审计上：原审计报告照常出、巩固结果并进去
  const jobs = await import(url('jobs.js'))
  queues.rebuild.push(defaults.rebuild())
  queues.profile.push(PROFILE_POINTS)
  // 同一份巩固应答再给审计任务用一次：新卡都已存在（同题不重复），不一致照旧只建议
  queues.consolidate.push(CONSOLIDATE_JSON)
  const auditJob = jobs.startAudit('old-book')
  const done = await waitJob(auditJob.id, (j) => j.state === 'done' || j.state === 'failed')
  const report = done.payload.report
  ok(
    '审计任务 done：原审计的发现与评分都在，后面跟着巩固的发现，总评带【巩固】',
    done.state === 'done' &&
      report.score === 78 &&
      report.findings.some((f) => f.dimension === '剧情空转') &&
      report.findings.some((f) => f.dimension === '设定卡复核') &&
      report.findings.some((f) => f.dimension === '前情梗概') &&
      report.findings.some((f) => f.dimension === '文风画像') &&
      report.verdict.startsWith('整体节奏健康。') &&
      report.verdict.includes('【巩固】台账有 3 处与近期正文对不上')
  )
  ok(
    '审计里再巩固一次：已提炼过的卡同题不重复，只补上上次超出上限没落库的那一张',
    report.findings.some(
      (f) =>
        f.dimension === '提炼新卡' && f.comment.includes('1 张') && f.comment.includes('《丁》')
    ) && store.listCards(main).filter((c) => c.tags.includes('系统整理')).length === 6
  )
  ok(
    '审计出的报告里写了巩固做了什么（提炼卡 / 重建梗概 / 刷新画像）',
    store.listMessages('old-book', { limit: 20 }).some((m) => m.content === '全书审计报告已出')
  )
  // 巩固失败：审计照样 done，报告里写明哪一步没做成
  queues.consolidate.push(badJson, badJson)
  queues.rebuild.push(badJson, badJson)
  queues.profile.push(badJson, badJson)
  const audit2 = jobs.startAudit('old-book')
  const done2 = await waitJob(audit2.id, (j) => j.state === 'done' || j.state === 'failed')
  const r2 = done2.payload.report
  ok(
    '巩固的模型调用全都失败：审计照样 done、原审计的发现在、报告写明哪几步没做成',
    done2.state === 'done' &&
      r2.score === 78 &&
      r2.findings.some((f) => f.dimension === '剧情空转') &&
      r2.findings.some(
        (f) =>
          f.dimension === '巩固' &&
          f.level === 'warn' &&
          f.comment.includes('复核设定与提炼新卡没做成') &&
          f.comment.includes('重建前情梗概没做成') &&
          f.comment.includes('刷新文风画像没做成')
      ) &&
      r2.verdict.includes('没做成的')
  )

  // ── ④ 前情梗概整份重建 ─────────────────────────────────────────────────────
  {
    const before = store.getRunningMemory(main)
    queues.rebuild.push(badJson, badJson)
    const bad = await recap.rebuildRunningRecap(main)
    queues.rebuild.push(JSON.stringify({ plot: '', relations: '' }))
    const empty = await recap.rebuildRunningRecap(main)
    queues.rebuild.push(JSON.stringify({ plot: '短。', relations: 'x', timePlace: 'y' }))
    const short = await recap.rebuildRunningRecap(main)
    ok(
      '重建失败 / 结构残缺 / 比旧的短太多：都保留旧梗概',
      !bad.ok && !empty.ok && !short.ok && store.getRunningMemory(main).content === before.content
    )
    const second = JSON.stringify({
      plot: `重建第二稿：${'林岸借异响脱身，藏进蔗糖筐随船离港。'.repeat(8)}`,
      foreshadowsOpen: '断刀的「沈」字',
      relations: '林岸与老船工互相警惕',
      timePlace: '夜，货船蔗糖舱'
    })
    queues.rebuild.push(second)
    const good = await recap.rebuildRunningRecap(main)
    const after = store.getRunningMemory(main)
    const call = seen.filter((s) => s.system.includes('你是前情梗概重建员')).at(-1)
    ok(
      '重建成功：同一行原地换新、盖到最新一章；材料是全部纪要 + 事件时间线 + 旧梗概作参考',
      good.ok &&
        good.changed &&
        after.id === before.id &&
        after.content !== before.content &&
        after.content.includes('重建第二稿') &&
        after.toOrder === store.effectiveChapters(main).length &&
        after.lastChapterId === store.effectiveChapters(main).at(-1).id &&
        call.user.includes('〔全部章节纪要〕') &&
        call.user.includes('〔事件时间线〕') &&
        call.user.includes('〔旧的前情梗概〕') &&
        call.user.includes('第5章《第五章》：港务官拒贿，林岸登船。') &&
        !call.user.includes('灰袍人现身')
    )
    queues.rebuild.push(second)
    const again = await recap.rebuildRunningRecap(main)
    ok('重建结果与现有的一致时不写库', again.ok && !again.changed)
  }

  // ── ⑤ 文风画像 ────────────────────────────────────────────────────────────
  const sp = await import(url('director/styleProfile.js'))
  const { buildWriterPrompt } = await import(url('agent/writer.js'))
  {
    const t1 =
      '灯塔立在防波堤的尽头，灯早就熄了。\n\n「船在后面的水湾，涨潮前能走。」他没抬头，只把下巴朝海面一扬。'
    const chars = (t1.match(/[\p{L}\p{N}]/gu) ?? []).length
    const s = sp.computeStyleStats([t1], ['林岸'])
    ok(
      '统计口径：字数不含标点与空白；句以 。！？… 分；短句 = 10 字以内；对白 = 引号内的字；段均',
      s.chars === chars &&
        s.chapters === 1 &&
        s.avgSentence === Number((chars / 3).toFixed(1)) &&
        s.shortRatio === 0 &&
        s.dialogueRatio === Number((12 / chars).toFixed(2)) &&
        s.avgParagraph === Number((chars / 2).toFixed(1))
    )
    const third = sp.computeStyleStats(['他走了。她没留他。它跟着他。'.repeat(10)])
    const first = sp.computeStyleStats(['我没有回头。我知道他不会留我。'.repeat(10)])
    const mixed = sp.computeStyleStats(['我看着他。'.repeat(10)])
    ok(
      '叙述人称按旁白里的代词统计：「其他」的他不算；代词太少不下结论；两者相当算混杂',
      third.person === 'third' &&
        third.personCounts.third === 50 &&
        first.person === 'first' &&
        first.personCounts.first === 30 &&
        mixed.person === 'mixed' &&
        sp.computeStyleStats(['其他的事他不管。'.repeat(10)]).personCounts.third === 10 &&
        s.person === 'unknown'
    )
    const freq = sp.computeStyleStats(['灯塔。灯塔。灯塔。灯塔。林岸林岸林岸。忽然忽然忽然。'])
    ok(
      '高频词：分词计频、去掉人物名、按次数排、带每万字密度',
      freq.chars === 20 &&
        freq.topWords[0].word === '灯塔' &&
        freq.topWords[0].count === 4 &&
        freq.topWords[0].density === 2000 &&
        !freq.topWords.some((w) => w.word === '林岸')
    )
    const empty = store.createBook({ title: '还没正文' })
    store.insertChapter({
      lineId: empty.activeLineId,
      parentChapterId: '',
      title: '一',
      content: t1,
      summary: 's',
      meta: {}
    })
    ok(
      '书还没正文（不足 2 章有字）：没有画像、不附这一节',
      (await sp.refreshStyleProfile(empty, empty.activeLineId)) === null &&
        sp.styleProfileBlock(empty.id) === '' &&
        store.getStyleProfile(empty.id) === null
    )
    ok(
      '写手提示里没有「本书既有文风」',
      !buildWriterPrompt({
        book: store.getBook(empty.id),
        lineId: empty.activeLineId,
        brief: 'x'.repeat(80)
      }).system.includes('本书既有文风')
    )
  }
  {
    const brief = '林岸夜探南屿码头，看悬赏画像。'
    const prompt = buildWriterPrompt({ book: store.getBook('old-book'), lineId: main, brief })
    const sys = prompt.system
    const profile = store.getStyleProfile('old-book')
    ok(
      '巩固刷出的画像落了库（统计 + 过了核对的要点）',
      !!profile &&
        profile.stats.chapters === 5 &&
        profile.points.length === 1 &&
        profile.points[0].text === '短句为主。'
    )
    ok(
      '写手系统提示附「本书既有文风（系统整理，供参照）」：排在作者文风设置之后、目标字数与记忆简报之前',
      sys.includes('## 本书既有文风（系统整理，供参照；与上面的文风设置冲突时以作者设置为准）') &&
        sys.indexOf('## 本书既有文风') > sys.indexOf('## 文风') &&
        sys.indexOf('## 本书既有文风') < sys.indexOf('## 本章目标字数') &&
        sys.indexOf('## 本书既有文风') < sys.indexOf('## 记忆简报') &&
        sys.includes(`平均句长 ${profile.stats.avgSentence} 字`) &&
        sys.includes(`- 短句为主。「${profile.points[0].evidence}」`)
    )
    store.updateBook('old-book', { styleSample: '短句。短句。雾很重。', styleNotes: '冷硬' })
    const sys2 = buildWriterPrompt({ book: store.getBook('old-book'), lineId: main, brief }).system
    ok(
      '作者的文风范例与要点在前、画像在后（不覆盖作者设置）',
      sys2.indexOf('## 文风范例') < sys2.indexOf('## 本书既有文风') &&
        sys2.indexOf('风格要点：冷硬') < sys2.indexOf('## 本书既有文风')
    )
  }

  // ── ⑥ 审读「风格」一节 ─────────────────────────────────────────────────────
  const { genReview } = await import(url('director/steps.js'))
  {
    const ch = ch5
    ok('审读用的这一章存在', !!ch)
    queues.styleReview.push(
      JSON.stringify({
        level: 'warn',
        overall: '句式偏长。',
        findings: [
          { quote: '港务官把银子推了回去。', comment: '这一句偏长。' },
          { quote: '正文里没有的句子', comment: '编的偏离。' }
        ],
        suggestions: ['拆短。', '少用形容词。', '第三条不要']
      })
    )
    const logs = await captureLogs(async () => {
      globalThis.__review = await genReview(store.getBook('old-book'), main, ch)
    })
    const review = globalThis.__review
    const dims = review.findings.map((f) => f.dimension)
    ok(
      '审读报告多出「风格」「风格偏离」「风格·指标」：引句核对过的才留，对不上的丢并留痕；建议至多 2 条',
      dims.includes('风格') &&
        dims.includes('风格偏离') &&
        dims.includes('风格·指标') &&
        review.findings.filter((f) => f.dimension === '风格偏离').length === 1 &&
        review.findings.find((f) => f.dimension === '风格偏离').quote ===
          '港务官把银子推了回去。' &&
        review.findings.find((f) => f.dimension === '风格').level === 'warn' &&
        logs.warnings.some(
          (w) => w.includes('1 条偏离没附上能核对的原句') && w.includes('正文里没有的句子')
        ) &&
        review.suggestions.filter((s) => s.startsWith('风格：')).length === 2
    )
    const metrics = review.findings.find((f) => f.dimension === '风格·指标')
    ok(
      '确定性指标：字数偏离目标（超出 ±20%）与高频口癖都提，且只是建议（没有改稿）',
      metrics.level === 'warn' &&
        metrics.comment.includes('字，目标 2000 字，少了') &&
        store.getChapter(ch.id).content === ch.content
    )
    // 高频口癖：本章忽然用得远比其余章节密
    const ticBook = store.createBook({ title: '口癖书', targetWords: 0 })
    const tl = ticBook.activeLineId
    for (let n = 1; n <= 3; n++)
      addChapter(
        tl,
        `前${n}`,
        '灯塔立在防波堤的尽头，灯早就熄了。\n\n「船在后面的水湾，涨潮前能走。」',
        's'
      )
    const tic = addChapter(
      tl,
      '本章',
      `${'忽然起风了。'.repeat(8)}\n\n灯塔立在防波堤的尽头，灯早就熄了。`,
      's'
    )
    const r = await sp.reviewStyle(store.getBook(ticBook.id), tl, tic)
    const m = r.findings.find((f) => f.dimension === '风格·指标')
    ok(
      '高频口癖：「忽然」本章 8 次、其余章节 0 次 → 提；目标字数为 0（不查字数）时不提字数',
      m.comment.includes('高频口癖：「忽然」8 次（每万字') &&
        m.comment.includes('其余章节平均 0 次') &&
        !m.comment.includes('目标')
    )
    store.updateBook(ticBook.id, { positiveWords: ['忽然'] })
    const r2 = await sp.reviewStyle(store.getBook(ticBook.id), tl, tic)
    ok(
      '作者的正向词不算口癖',
      !r2.findings.find((f) => f.dimension === '风格·指标').comment.includes('忽然')
    )
    queues.styleReview.push(badJson, badJson)
    const warns3 = await captureLogs(async () => {
      globalThis.__r3 = await sp.reviewStyle(store.getBook(ticBook.id), tl, tic)
    })
    const r3 = globalThis.__r3
    ok(
      '风格的模型检查失败：只记日志、审读不失败，确定性指标照出',
      r3.findings.some((f) => f.dimension === '风格' && f.comment.includes('没做成')) &&
        r3.findings.some((f) => f.dimension === '风格·指标') &&
        warns3.warnings.some((w) => w.includes('审读「风格」的模型检查没做成'))
    )
    ok(
      '审读（genReview）在风格模型检查失败时也照常出报告',
      await (async () => {
        queues.reviewer.push(defaults.reviewer())
        queues.styleReview.push(badJson, badJson)
        const rep = await genReview(store.getBook(ticBook.id), tl, tic)
        return rep.score === 78 && rep.findings.some((f) => f.dimension === '风格·指标')
      })()
    )
  }

  ok('没有走错队列的模型调用（每个请求都按身份行路由）', calls.other === 0)
  console.log(`\n[巩固与风格冒烟] ${passed} 通过 / ${failed} 失败`)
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
