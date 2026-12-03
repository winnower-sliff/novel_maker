/**
 * 导演自改派生缓存冒烟（API 级，自带按身份行路由的桩，端口 3957；服务端口 3956）。
 * 覆盖（规格见 DECISIONS §19 派生缓存由导演自改）：
 *   ⓪ 静态：TOOL_LABEL 含 patch_recap；revise_chapter 的 input_schema.properties 含 summary；导演系统提示带新纪律
 *   ① revise_chapter 只传 summary：纪要立即更新、正文 / 章题 / 字数不变，后台梗概并入新纪要，事件没有重抽
 *   ② revise_chapter 带 edits + summary：纪要立即等于导演交的；后台梗概更新后纪要仍是导演的（没被 summarizeChapter
 *      覆盖，全程没调章纪要维护员），梗概里含新纪要的片段，合并请求带「纪要已更新的章」
 *   ③ 不传 summary 的改稿照旧：后台重写纪要（回显的「本章纪要：」前缀被剥掉），回执提醒交 summary / 用 patch_recap
 *   ④ patch_recap：替换 + 删除成功、未命中 → ok:false 且梗概不变（全部命中才写）
 *   ⑤ 合并循环在跑时 patch_recap：排队到那一步结束后套用，不被合并结果覆盖；排队期间原文被改写的只记日志、不抛
 * 须先 npm run build（打的是 dist）。
 * 后台落库靠 node:sqlite 只读打开临时数据目录的 novel.db 轮询；时序靠桩的 holdMark（扣住下一次后台合并的应答）。
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { removeTempDir, stopChild } from './temp-dir.mjs'

const PORT = 3956
const STUB_PORT = 3957
const BASE = `http://127.0.0.1:${PORT}`
const dataDir = mkdtempSync(join(tmpdir(), 'nm-director-cache-smoke-'))
writeFileSync(
  join(dataDir, 'settings.json'),
  JSON.stringify({
    server: { port: PORT },
    provider: 'custom',
    profiles: {
      custom: { baseUrl: `http://127.0.0.1:${STUB_PORT}/v1`, defaultModel: 'stub-model' }
    },
    apiKeys: { custom: 'stub-key' }
  })
)

// ── 素材（与 smoke-inject 同源：各段互不相同、不含负向词，一次交稿就能过自检）────────────

const GOOD_BRIEF =
  '林岸天亮前回到雾津港，在潮汐灯塔下与守塔人老周碰头，想借他的船出港。盐帮的追踪者顺着退潮的滩涂摸过来，老周关灯引他们搁浅，林岸在灯室里发现一条通往海蚀洞的暗门。结尾两人从暗门登船，灯塔在身后重新亮起。基调冷硬克制，短句为主，情绪藏在动作里；要埋「暗门」伏笔，不要直接点破老周的真实身份。'
const DRAFT = [
  '潮水退到最低的时候，雾津港露出一圈黑色的滩涂，像谁把海岸的骨头摆在了外面。林岸踩着礁石往灯塔走，靴子里灌满了海水，每走一步都咕咚作响。灯塔立在防波堤的尽头，灯早就熄了，塔身上爬满藤壶，远远看去像一根泡胀的断指。',
  '守塔人老周蹲在塔门口补渔网，手指粗糙得像船缆。他没抬头，只把下巴朝海面一扬：「船在后面的水湾，涨潮前能走。你要是怕，现在回头还来得及。」林岸把断刀从怀里抽出来，插在两人之间的石缝里：「我不怕盐帮，我怕的是等。」',
  '滩涂上有光闪了一下。不是渔火，是刀背反射的月光。林岸压低身子贴着堤坝的阴影，看见三条人影正踩着淤泥往灯塔方向摸，走的是盐帮夜巡才有的三角形队形。老周把渔网一收，骂了一句：「来得真快。」然后一口气吹灭了手里的油灯。',
  '塔门在身后合上，里面是一段螺旋向上的铁梯，锈得厉害，踩上去咯咯直响。林岸扶着墙壁往上爬，指尖摸到一道刻痕，和断刀刀柄上那道一模一样。老周在他身后说：「这塔是二十年前盐帮出钱修的，修塔的人后来都沉在了泊位底下。」',
  '灯室里积着厚厚的盐霜，巨大的黄铜灯座歪在一边。林岸绕着灯座走了一圈，发现底座下方有一道缝，风正从缝里往外吹，带着海腥味。他蹲下去，用断刀撬开一块松动的铁板，里面是一段向下的石阶，黑得看不见底。',
  '「暗门。」老周的声音从背后传来，听不出惊讶，「修塔的人留的，直通海蚀洞。你以为我这盏灯是为渔船点的？」林岸没有接话，他听见塔外的脚步声已经到了门口，铁梯在最下面响了一声。',
  '两个人顺着石阶往下走，海水在脚边拍打，越走越响。石阶尽头是一个不大的洞窟，一条平底小船泊在那里，船头挂着一盏风灯。林岸先跳上船，想起父亲临终前反复摩挲刀柄的样子，喉咙里一阵发紧。',
  '小船穿出洞口的时候，身后的灯塔重新亮了。光柱扫过海面，照见三条人影在滩涂里陷到腰部，正徒劳地往外爬。老周摇着橹，没有回头：「灯一亮，他们就得搁浅到天亮。坐稳了，前面是外海。」'
].join('\n\n')
const RECEIPT_SUMMARY = '林岸借灯塔的暗门甩掉盐帮追踪者，随老周从海蚀洞登船出港。'
/** 后台重写纪要时桩的回答：故意带线上实锤的「本章纪要：」回声，服务端要剥掉 */
const ECHO_SUMMARY = '本章纪要：林岸与老周从暗门脱身，盐帮追兵搁浅到天亮。'
const REWRITTEN_SUMMARY = '林岸与老周从暗门脱身，盐帮追兵搁浅到天亮。'
/** 导演交的两版纪要：带独特标记，好在前情梗概里认出来 */
const S_FRESH_1 = `【导演新纪要】林岸在灯室里发现暗门，老周点破灯塔是二十年前盐帮出钱修的；两人从暗门下到海蚀洞登船出港，盐帮三名追兵在滩涂里搁浅到天亮。灯塔最后重新亮起，照见的却是修塔人的白骨。这版纪要由导演按作者改稿后的正文重写，包含正文里新补的「修塔人」细节，是后面写作要沿用的说法。`
const S_FRESH_2 = `【导演新纪要二】这一版只改纪要不改正文：作者推翻了「老周被动帮忙」的旧说法，改成老周从一开始就等着林岸，暗门是他特意留的。林岸出港时已经明白老周的身份不简单，但两人谁都没有点破。前情梗概里涉及老周动机的条目都要按这版更正，被推翻的旧说法删掉。`
const S_FRESH_3 = `【导演新纪要三】作者又改了主意：老周的动机留作悬念，纪要里不写他是不是早就等着林岸。林岸出港，追兵搁浅到天亮，灯塔重新亮起——只留这三件事，其余的交给后面的章节去揭。`

/** 身份行定义在 src/main/agent/writer.ts、src/main/agent/loop.ts、src/main/director/*.ts，改了要同步这里 */
const WRITER_MARK = '你是写作子智能体'
const RESEARCH_MARK = '你是只读调查员'
const RECAP_MARK = '你是前情梗概维护员'
const SUMMARY_MARK = '你是章纪要维护员'
const ARCHIVE_MARK = '你是全书档案维护员'
/** 后台记忆调用的旁路应答（前情梗概维护员另算：它的应答要照请求里的现有梗概与章节纪要现算） */
const SIDE = [
  [SUMMARY_MARK, JSON.stringify({ summary: ECHO_SUMMARY })],
  [ARCHIVE_MARK, JSON.stringify({ events: [] })],
  ['你是人物所知记录员', JSON.stringify({ learned: [] })],
  ['你是章纪要校对员', JSON.stringify({ fixes: [] })],
  ['你是设定巩固员', JSON.stringify({ inconsistencies: [], newCards: [] })],
  ['你是文风画像师', JSON.stringify({ points: [] })],
  ['你是文风审读员', JSON.stringify({ level: 'good', overall: '', findings: [], suggestions: [] })],
  ['你是会话纪要助手', JSON.stringify({ digest: '无' })],
  [
    '你是前情梗概重建员',
    JSON.stringify({ plot: '林岸借灯塔暗门出港。', relations: '林岸与老周互相利用。' })
  ]
]

// ── 桩：按 system 身份行路由到三条道，旁路应答后台记忆调用 ──────────────────

const queues = { main: [], writer: [], research: [] }
const seen = []
const sideCalls = new Map()
const hold = { lane: null, mark: null, parked: [] }
const recapState = { n: 0 }

const call = (name, args) => ({ toolCalls: [{ name, arguments: args ?? {} }] })
const push = (lane, ...items) => queues[lane].push(...items)
const holdMark = (mark) => {
  hold.mark = mark
}
const release = () => {
  for (const p of hold.parked.splice(0)) respond(p.res, p.item)
}

const laneOf = (system) =>
  system.includes(WRITER_MARK) ? 'writer' : system.includes(RESEARCH_MARK) ? 'research' : 'main'

/**
 * 前情梗概合并的应答：像真模型一样「沿用现有内容」——主线脉络 / 时间地点照请求里的现有梗概带过来
 * （只换版本号），人物关系换成这次要并入 / 更正的那章纪要。合并结果只认请求里的快照：
 * 合并进行中写进库的修改它看不见，会被整份覆盖——这正是 patch_recap 要排队的原因。
 */
function recapAnswer(user) {
  recapState.n += 1
  const existing = user.match(/〔现有前情梗概〕[^\n]*\n([\s\S]*?)(?:\n\n〔|$)/)?.[1] ?? ''
  const section = (name) => existing.match(new RegExp(`【${name}】\\n([^\\n]*)`))?.[1] ?? ''
  const carried = (name, fallback) => section(name).replace(/^合并第\d+版：/, '') || fallback
  const chapterLine = user.match(/第\d+章《[^》\n]*》：([^\n]*)/)?.[1] ?? ''
  return JSON.stringify({
    plot: `合并第${recapState.n}版：${carried('主线脉络', '林岸借灯塔暗门出港。')}`,
    relations: chapterLine || section('人物关系') || '林岸与老周互相利用。',
    timePlace: carried('时间地点', '退潮夜，外海。')
  })
}

function respond(res, item) {
  // 客户端（取消任务后的 fetch）可能早断了：对断掉的连接写数据没有意义，也不该抛
  if (res.destroyed || res.writableEnded) return
  const toolCalls = item.toolCalls ?? item.calls
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
  const send = (delta, finish) =>
    res.write(
      `data: ${JSON.stringify({
        model: 'stub-model',
        choices: [{ delta, ...(finish ? { finish_reason: finish } : {}) }],
        ...(finish ? { usage: { prompt_tokens: 100, completion_tokens: 300 } } : {})
      })}\n\n`
    )
  if (toolCalls) {
    const fn = toolCalls.map((t, i) => ({
      index: i,
      id: `call_${seen.length}_${i}`,
      type: 'function',
      function: {
        name: t.name,
        arguments: typeof t.arguments === 'string' ? t.arguments : JSON.stringify(t.arguments ?? {})
      }
    }))
    send({ role: 'assistant', tool_calls: fn })
    send({}, item.finish ?? 'tool_calls')
  } else {
    const t = item.text ?? item
    for (let i = 0; i < t.length; i += 40) send({ content: t.slice(i, i + 40) })
    send({}, item.finish ?? 'stop')
  }
  res.write('data: [DONE]\n\n')
  res.end()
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
    const lane = laneOf(system)
    const side = [RECAP_MARK, ...SIDE.map(([mark]) => mark)].find((mark) => system.includes(mark))
    seen.push({
      lane,
      side: side ?? null,
      system,
      user,
      messages: parsed.messages,
      tools: parsed.tools
    })
    let item = '{}'
    if (side) {
      sideCalls.set(side, (sideCalls.get(side) ?? 0) + 1)
      item = side === RECAP_MARK ? recapAnswer(user) : SIDE.find(([mark]) => mark === side)[1]
    } else item = queues[lane].length ? queues[lane].shift() : '{}'
    // 扣住这次应答（= 那次模型调用进行中），等脚本 release
    if ((side && hold.mark === side) || (!side && hold.lane === lane)) {
      if (side) hold.mark = null
      else hold.lane = null
      hold.parked.push({ res, item })
      return
    }
    respond(res, item)
  })
})

// ── 断言与工具 ────────────────────────────────────────────────────────────────

let failed = 0
let passed = 0
const ok = (cond, label) => {
  if (cond) passed++
  else failed++
  console.log(`  ${cond ? '✓' : '✗'} ${label}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function invoke(channel, ...args) {
  const res = await fetch(`${BASE}/api/invoke/${channel}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ args })
  })
  const body = await res.json()
  if (!res.ok) throw new Error(`${channel} -> ${res.status}: ${body.error ?? JSON.stringify(body)}`)
  return body.result
}

const TERMINAL = ['done', 'failed', 'cancelled']
async function waitJob(jobId, pred, label, timeoutMs = 60_000) {
  const t0 = Date.now()
  for (;;) {
    const job = await invoke('job:get', jobId)
    if (job && pred(job)) return job
    if (TERMINAL.includes(job?.state))
      throw new Error(`${label} 终态 ${job.state}: ${job.error ?? ''}`)
    if (Date.now() - t0 > timeoutMs) throw new Error(`${label} 超时（state=${job?.state}）`)
    await sleep(150)
  }
}
const waitDone = (jobId, label) => waitJob(jobId, (j) => j.state === 'done', label)

/** 轮询直到条件成立（后台落库没有事件可订阅，只能看库） */
async function waitFor(probe, pred, label, timeoutMs = 30_000) {
  const t0 = Date.now()
  for (;;) {
    const last = await probe()
    if (pred(last)) return last
    if (Date.now() - t0 > timeoutMs)
      throw new Error(`${label} 超时（最后一次：${String(last).slice(0, 300)}）`)
    await sleep(150)
  }
}
/** 等桩把下一次应答扣住（= 那次模型调用进行中），再发下一步 */
async function waitParked(label) {
  for (let i = 0; ; i++) {
    if (hold.parked.length > 0) return
    if (i >= 100) throw new Error(`${label}：桩一直没扣住请求`)
    await sleep(100)
  }
}

// 只读打开服务端的库看后台落库：每次开完就关，不占着文件（收尾要删临时目录）
const queryDb = (sql, ...params) => {
  const db = new DatabaseSync(join(dataDir, 'novel.db'), { readOnly: true })
  try {
    return db.prepare(sql).get(...params)
  } finally {
    db.close()
  }
}
const runningRow = (lineId) =>
  queryDb(
    'SELECT content, to_order, last_chapter_id FROM memories WHERE line_id = ? AND kind = ?',
    lineId,
    'running'
  ) ?? { content: '', to_order: 0, last_chapter_id: '' }
const runningRecap = (lineId) => runningRow(lineId).content
const archiveMark = (chapterId) =>
  queryDb('SELECT content_hash, summary_hash FROM archive_marks WHERE chapter_id = ?', chapterId)
/** 与 store.contentHash 同一套算法：判断后台有没有追平当前正文 / 纪要 */
const contentHash = (text) => {
  let h1 = 0x811c9dc5
  let h2 = 0xcbf29ce4
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ code, 0x01000193)
    h2 = Math.imul(h2 ^ code, 0x01000193)
  }
  return `${(h1 >>> 0).toString(36)}${(h2 >>> 0).toString(36)}.${text.length}`
}
const sideCount = (mark) => sideCalls.get(mark) ?? 0
const toolCards = async (bookId, jobId) =>
  (await invoke('message:list', bookId)).filter(
    (m) => m.meta?.kind === 'tool' && m.meta?.jobId === jobId
  )
const cardOf = (cards, name) => cards.find((c) => c.meta.tool === name)
/** 某次请求喂给模型的 tool_result（= 工具的 data：模型只看得到它） */
const toolResults = (req) =>
  (req.messages ?? []).filter((m) => m.role === 'tool').map((m) => String(m.content))
/** 桩看到的是 OpenAI 协议的 tools（name / parameters 都在 function 下） */
const toolOf = (req, name) =>
  (req.tools ?? []).find((t) => (t.function?.name ?? t.name) === name)?.function?.parameters
const recapReqs = (from) => seen.slice(from).filter((s) => s.side === RECAP_MARK)

/** 跑一个聊天任务：main 队列排好工具调用，返回任务、它的工具卡与喂回模型的 tool_result */
const chat = async (bookId, taskText, ...items) => {
  const from = seen.length
  push('main', ...items, call('finish', { message: '办好了。' }))
  const job = await invoke('job:startChat', bookId, taskText)
  const done = await waitDone(job.id, taskText)
  const cards = await toolCards(bookId, job.id)
  // 这个任务里最后一个带 tool_result 的导演请求 = 收尾那一轮，带着全部工具结果
  const last = seen
    .slice(from)
    .filter(
      (s) => s.lane === 'main' && !s.side && s.user.includes(taskText) && toolResults(s).length
    )
    .at(-1)
  return { job: done, cards, from, results: last ? toolResults(last) : [] }
}

// ── 服务进程 ─────────────────────────────────────────────────────────────────

let server = null
let serverLog = ''
async function startServer() {
  server = spawn(process.execPath, ['dist/main/index.js'], {
    env: { ...process.env, NM_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  for (const child of [server.stdout, server.stderr]) {
    child.on('data', (chunk) => {
      serverLog += chunk
      process.stdout.write(chunk)
    })
  }
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${BASE}/api/health`)).ok) return
    } catch {
      /* 还没起来 */
    }
    if (i >= 60) throw new Error('服务 30s 未就绪')
    await sleep(500)
  }
}

llm.listen(STUB_PORT, '127.0.0.1')

try {
  await startServer()
  ok(true, '服务就绪 /api/health')

  // ── ⓪ 静态 ───────────────────────────────────────────────────────────────
  // 手机端不进 dist：直接看源码里的标签表
  const labelsSrc = readFileSync(
    new URL('../mobile/src/pages/write/labels.ts', import.meta.url),
    'utf8'
  )
  ok(
    /^\s*patch_recap:\s*'改前情梗概',?\s*$/m.test(labelsSrc),
    '⓪ 手机端 TOOL_LABEL 含 patch_recap（改前情梗概）'
  )

  const book = await invoke('book:create', { title: '导演自改冒烟之书', targetWords: 800 })
  const lineId = book.activeLineId

  // ── 准备：写一章（导演只写简报，写手一次交稿）────────────────────────────
  const writeFrom = seen.length
  push(
    'main',
    call('write_chapter_draft', { brief: GOOD_BRIEF, title: '暗门' }),
    call('commit_chapter', {}),
    call('finish', { message: '写完了。' })
  )
  push(
    'writer',
    call('submit_draft', { text: DRAFT, done: true }),
    call('finish', { summary: RECEIPT_SUMMARY })
  )
  const writeJob = await invoke('job:startWrite', book.id)
  await waitDone(writeJob.id, '写第 1 章')
  const detail = await invoke('book:get', book.id)
  const chapterId = detail.chapters[0]?.id
  const ch0 = await invoke('chapter:get', chapterId)
  ok(
    detail.chapters.length === 1 &&
      ch0.content === DRAFT &&
      ch0.title === '暗门' &&
      ch0.summary === RECEIPT_SUMMARY,
    '准备：第 1 章《暗门》入书，纪要用写手回执里的'
  )
  const directorReqs = seen.slice(writeFrom).filter((s) => s.lane === 'main' && !s.side)
  ok(
    typeof toolOf(directorReqs[0] ?? {}, 'revise_chapter')?.properties?.summary === 'object',
    '⓪ revise_chapter 的 summary 声明在 input_schema.properties 里（模型看得见）'
  )
  ok(
    typeof toolOf(directorReqs[0] ?? {}, 'patch_recap')?.properties?.edits === 'object' &&
      directorReqs.every((r) => r.system.includes('revise_chapter 改完正文要顺手交 summary')) &&
      directorReqs.every((r) =>
        r.system.includes('再用 patch_recap 把前情梗概里被这次改稿推翻的说法改掉或删掉')
      ),
    '⓪ 导演的工具清单里有 patch_recap；系统提示的工具纪律带「改完顺手交 summary、涉及设定变化用 patch_recap」'
  )

  // 等后台追平：前情梗概建好、事件抽完、纪要校对完
  await waitFor(
    () => runningRecap(lineId),
    (t) => t.includes('合并第1版'),
    '首次建前情梗概'
  )
  await waitFor(
    () => archiveMark(chapterId),
    (m) =>
      m?.content_hash === contentHash(ch0.content) && m?.summary_hash === contentHash(ch0.summary),
    '入书后的事件抽取与纪要校对'
  )
  ok(true, `准备：入书后前情梗概建好、事件抽完、纪要校对完（后台合并 ${recapState.n} 次）`)

  // ── ① revise_chapter 只传 summary ────────────────────────────────────────
  const archiveCalls0 = sideCount(ARCHIVE_MARK)
  const r1 = await chat(
    book.id,
    '第1章的纪要改成老周一开始就等着林岸，正文不动',
    call('revise_chapter', {
      chapterId,
      instruction: '按作者的意思更正本章纪要，正文不动',
      summary: S_FRESH_2
    })
  )
  const c1 = cardOf(r1.cards, 'revise_chapter')
  let after = await invoke('chapter:get', chapterId)
  ok(
    after.summary === S_FRESH_2 &&
      after.content === ch0.content &&
      after.title === ch0.title &&
      after.wordCount === ch0.wordCount,
    '① 只传 summary：纪要立即等于导演交的，正文 / 章题 / 字数不变'
  )
  ok(
    c1?.meta?.ok === true &&
      c1?.meta?.summary === '更新《暗门》纪要' &&
      String(c1?.content).includes(S_FRESH_2),
    '① 工具卡「更新《暗门》纪要」，详情带新纪要（正文不进卡）'
  )
  ok(
    r1.results.some((t) => t.startsWith('《暗门》纪要已按你交的落库，正文与章题没动')),
    '① 回执 data：纪要已按你交的落库、正文与章题没动'
  )
  await waitFor(
    () => runningRecap(lineId),
    (t) => t.includes('合并第2版') && t.includes(S_FRESH_2),
    '① 前情梗概并入新纪要'
  )
  const req1 = recapReqs(r1.from).at(-1)
  ok(
    req1?.user.includes('〔纪要已更新的章〕') &&
      req1.user.includes(`第1章《暗门》：${S_FRESH_2}`) &&
      req1.user.includes('以新纪要为准') &&
      req1.user.includes('被新纪要推翻的旧说法删掉') &&
      req1.user.includes('已废的伏笔从已埋里去掉、不要挪到已回收') &&
      req1.user.includes('可能含已被改稿推翻的旧说法，涉及下面这些章的条目以新纪要为准') &&
      !req1.user.includes('〔纪要已更正的章〕') &&
      !req1.user.includes('〔已改稿的章〕'),
    '① 合并请求带「纪要已更新的章」+ 新纪要 + 清理旧说法 / 已废伏笔的指令，现有梗概标题注明可能含旧说法'
  )
  after = await invoke('chapter:get', chapterId)
  ok(
    after.summary === S_FRESH_2 && sideCount(SUMMARY_MARK) === 0,
    '① 后台没调章纪要维护员，纪要原样'
  )
  ok(sideCount(ARCHIVE_MARK) === archiveCalls0, '① 事件没有重抽（正文没动）')

  // ── ② revise_chapter 带 edits + summary ──────────────────────────────────
  const FIND = '塔身上爬满藤壶，远远看去像一根泡胀的断指。'
  const REPLACE = '塔身上爬满藤壶，远远看去像一根被海水泡胀的断指，灯室里却扫得干干净净。'
  const r2 = await chat(
    book.id,
    '把灯塔的样子改一下，纪要也按新正文重写',
    call('revise_chapter', {
      chapterId,
      instruction: '把灯塔的样子改一下',
      edits: [{ find: FIND, replace: REPLACE }],
      summary: S_FRESH_1
    })
  )
  after = await invoke('chapter:get', chapterId)
  ok(
    after.summary === S_FRESH_1 && after.content === DRAFT.replace(FIND, REPLACE),
    '② edits + summary：正文替换、纪要立即等于导演交的'
  )
  ok(
    r2.results.some(
      (t) =>
        t.includes('局部修改 1/1 处') &&
        t.includes('纪要已按你交的落库（后台不再重写）') &&
        t.includes('patch_recap 把前情梗概里的对应条目改掉或删掉')
    ),
    '② 回执 data：改了 1/1 处、纪要已按你交的落库、提醒用 patch_recap 清旧说法'
  )
  const recap2 = await waitFor(
    () => runningRecap(lineId),
    (t) => t.includes('合并第3版') && t.includes(S_FRESH_1),
    '② 前情梗概并入新纪要'
  )
  ok(recap2.includes(S_FRESH_1), '② 梗概里含新纪要的片段')
  after = await invoke('chapter:get', chapterId)
  ok(
    after.summary === S_FRESH_1 && sideCount(SUMMARY_MARK) === 0,
    '② 后台梗概更新后纪要仍是导演的（没被 summarizeChapter 覆盖，全程没调章纪要维护员）'
  )
  const ch2 = after
  // 改了正文：事件按新正文重抽（这条链路不变）
  await waitFor(
    () => archiveMark(chapterId),
    (m) => m?.content_hash === contentHash(ch2.content),
    '② 改稿后的事件重抽'
  )
  ok(sideCount(ARCHIVE_MARK) === archiveCalls0 + 1, '② 正文变了：事件重抽一次')

  // ── ③ 不传 summary 的改稿照旧 ────────────────────────────────────────────
  const FIND3 = '靴子里灌满了海水，每走一步都咕咚作响。'
  const REPLACE3 = '靴子里灌满了海水，走一步响一声。'
  const summaryCalls0 = sideCount(SUMMARY_MARK)
  const r3 = await chat(
    book.id,
    '把开头的脚步声改简洁一点',
    call('revise_chapter', {
      chapterId,
      instruction: '把开头的脚步声改简洁一点',
      edits: [{ find: FIND3, replace: REPLACE3 }]
    })
  )
  ok(
    r3.results.some(
      (t) =>
        t.includes('局部修改 1/1 处') &&
        t.includes('本章纪要会在后台按新正文刷新') &&
        t.includes('后台不知道你改了什么设定') &&
        t.includes('需要你用 patch_recap 清理')
    ) && String(cardOf(r3.cards, 'revise_chapter')?.content).includes('后台按新正文刷新'),
    '③ 不传 summary：回执 data 说纪要会在后台重写（后台不知道你改了什么设定）、旧说法要用 patch_recap 清理；工具卡照旧'
  )
  await waitFor(
    async () => (await invoke('chapter:get', chapterId)).summary,
    (s) => s === REWRITTEN_SUMMARY,
    '③ 后台重写纪要'
  )
  ok(true, '③ 后台按新正文重写纪要，桩回显的「本章纪要：」前缀被剥掉')
  const summaryReq = seen.filter((s) => s.side === SUMMARY_MARK).at(-1)
  ok(
    summaryReq?.user.includes('形状：{"summary":"（本章纪要正文，150-250 字）"}') &&
      !summaryReq.user.includes('{"summary":"本章纪要"}'),
    '③ 重写纪要的提示：占位不再是会被回显的「本章纪要」'
  )
  const recap4 = await waitFor(
    () => runningRecap(lineId),
    (t) => t.includes('合并第4版') && t.includes(REWRITTEN_SUMMARY),
    '③ 梗概按新纪要更正'
  )
  const req3 = recapReqs(r3.from).at(-1)
  ok(
    req3?.user.includes('〔已改稿的章〕') &&
      req3.user.includes(`第1章《暗门》：${REWRITTEN_SUMMARY}`),
    '③ 合并请求带「已改稿的章」与重写后的纪要（这条路不变）'
  )
  const ch3 = await invoke('chapter:get', chapterId)
  await waitFor(
    () => archiveMark(chapterId),
    (m) =>
      m?.content_hash === contentHash(ch3.content) &&
      m?.summary_hash === contentHash(REWRITTEN_SUMMARY),
    '③ 改稿后的事件重抽与重写纪要的校对'
  )
  ok(sideCount(SUMMARY_MARK) === summaryCalls0 + 1, '③ 章纪要维护员只调了一次')

  // ── ④ patch_recap ────────────────────────────────────────────────────────
  ok(
    recap4.includes('合并第4版：林岸借灯塔暗门出港。') && recap4.includes('退潮夜，外海。'),
    '④ 改之前梗概里有要改的两处原文'
  )
  const logBefore = serverLog.length
  const r4 = await chat(
    book.id,
    '前情梗概里的出港方式和时间地点改一下',
    call('patch_recap', { edits: [{ find: '林岸借灯塔暗门出港', replace: '林岸改走水路出港' }] }),
    call('patch_recap', {
      edits: [
        { find: '林岸改走水路出港', replace: '林岸改走旱路出港' },
        { find: '退潮夜，外海。', replace: '' }
      ]
    }),
    // 一处命中、一处没命中：整批不写
    call('patch_recap', {
      edits: [
        { find: '林岸改走旱路出港', replace: '林岸飞出港' },
        { find: '这句话梗概里没有', replace: '随便' }
      ]
    })
  )
  const patchCards = r4.cards.filter((c) => c.meta.tool === 'patch_recap')
  ok(
    patchCards.map((c) => `${c.meta.ok}:${c.meta.summary}`).join(',') ===
      'true:改前情梗概：1 处,true:改前情梗概：2 处,false:没命中原文',
    `④ 三张工具卡：替换 1 处 / 替换 + 删除 2 处 / 没命中（${patchCards
      .map((c) => c.meta.summary)
      .join(' / ')}）`
  )
  ok(
    r4.results[0]?.startsWith('已改 1 处。改后的前情梗概：') &&
      r4.results[0].includes('林岸改走水路出港') &&
      !r4.results[0].includes('林岸借灯塔暗门出港') &&
      patchCards[0]?.content === '改了 1 处：\n「林岸借灯塔暗门出港」→「林岸改走水路出港」',
    '④ 替换成功：data「已改 1 处」+ 改后梗概，卡片给作者看改动列表'
  )
  ok(
    r4.results[1]?.startsWith('已改 2 处。改后的前情梗概：') &&
      r4.results[1].includes('林岸改走旱路出港') &&
      !r4.results[1].includes('退潮夜，外海。') &&
      patchCards[1]?.content.includes('「退潮夜，外海。」→（删除）'),
    '④ replace:"" 删除成功（与替换同一批、按顺序套用）'
  )
  ok(
    r4.results[2]?.startsWith(
      '失败：1 处 find 在当前前情梗概里找不到，整批没有写入：「这句话梗概里没有」'
    ) &&
      r4.results[2].includes('照它再发') &&
      r4.results[2].includes('林岸改走旱路出港') &&
      !r4.results[2].includes('林岸飞出港'),
    '④ 未命中：ok:false「没命中原文」，data 列出没命中的 find + 当前梗概原文'
  )
  const row4 = runningRow(lineId)
  ok(
    row4.content.includes('合并第4版：林岸改走旱路出港。') &&
      !row4.content.includes('退潮夜，外海。') &&
      !row4.content.includes('林岸飞出港') &&
      row4.to_order === 1 &&
      row4.last_chapter_id === chapterId,
    '④ 库里的梗概：前两次生效、第三次整批没写；覆盖范围没变'
  )
  ok(
    serverLog.slice(logBefore).includes('[recap] 导演修改前情梗概：1 处') &&
      serverLog.slice(logBefore).includes('[recap] 导演修改前情梗概：2 处'),
    '④ 日志：[recap] 导演修改前情梗概：1 处 / 2 处'
  )

  // ── ⑤ 合并循环在跑时 patch_recap：排队，那一步结束后套用 ─────────────────
  holdMark(RECAP_MARK)
  const r5a = await chat(
    book.id,
    '第1章纪要再改一版：老周的动机留作悬念',
    call('revise_chapter', { chapterId, instruction: '只更新纪要', summary: S_FRESH_3 })
  )
  await waitParked('⑤ 等后台合并的请求被扣住')
  ok(
    r5a.job.state === 'done' && recapState.n === 5,
    '⑤ 只传 summary 的任务已结束，后台合并的请求被扣在半路'
  )
  const r5 = await chat(
    book.id,
    '前情梗概里的出港方式再改一下',
    call('patch_recap', { edits: [{ find: '林岸改走旱路出港', replace: '林岸改走山路出港' }] })
  )
  const c5 = cardOf(r5.cards, 'patch_recap')
  ok(
    c5?.meta?.ok === true && c5?.meta?.summary === '改前情梗概：已排队',
    '⑤ 合并在跑时 patch_recap：ok:true「已排队」'
  )
  ok(
    r5.results.some(
      (t) =>
        t.startsWith('这 1 处修改都已核对命中当前原文') && t.includes('这一步更新结束后立即套用')
    ) && String(c5?.content).startsWith('前情梗概正在后台更新，这 1 处修改排在其后套用：'),
    '⑤ 回执 data / 卡片：说明已核对命中、排在这一步更新之后套用'
  )
  ok(
    runningRecap(lineId).includes('林岸改走旱路出港') &&
      !runningRecap(lineId).includes('林岸改走山路出港'),
    '⑤ 合并还扣着：修改尚未写入'
  )
  release()
  // 等到改后的字样出现为止（合并落库与套用排在修改之间只隔一个微任务，只等合并落库会读到中间态）：
  // 修改若是被合并结果覆盖了，这里就等不到、按超时判失败
  await waitFor(
    () => runningRecap(lineId),
    (t) => t.includes('林岸改走山路出港'),
    '⑤ 合并落库后排队的修改套用'
  )
  const recap5 = runningRecap(lineId)
  ok(
    recap5.includes('合并第5版：林岸改走山路出港。') &&
      !recap5.includes('林岸改走旱路出港') &&
      recap5.includes(S_FRESH_3),
    '⑤ 排队的修改套在合并结果之后（合并结果与新纪要都在、没被覆盖）'
  )
  ok(
    (await invoke('chapter:get', chapterId)).summary === S_FRESH_3 && sideCount(SUMMARY_MARK) === 1,
    '⑤ 第二次只传 summary：纪要仍是导演的，没再调章纪要维护员'
  )

  // 排队期间原文被后台改写（合并把版本号换成了第 6 版）：套用时未命中只记日志、不抛，合并照常落库
  holdMark(RECAP_MARK)
  const r6a = await chat(
    book.id,
    '第1章纪要换回第一版',
    call('revise_chapter', { chapterId, instruction: '只更新纪要', summary: S_FRESH_1 })
  )
  await waitParked('⑥ 等后台合并的请求被扣住')
  const r6 = await chat(
    book.id,
    '前情梗概的版本说明改一下',
    call('patch_recap', {
      edits: [{ find: '合并第5版：林岸改走山路出港', replace: '合并第五版：林岸改走山路出港' }]
    })
  )
  ok(
    cardOf(r6.cards, 'patch_recap')?.meta?.summary === '改前情梗概：已排队',
    '⑥ 又一次排队的 patch_recap（命中的是合并前才有的「合并第5版」字样）'
  )
  release()
  // 未命中只记日志：等那条日志到了（= 套用那一步已经跑完）再看库，不靠固定延时
  const missLog = '[recap] 导演修改前情梗概未命中（后台已改写）：「合并第5版：林岸改走山路出港」'
  await waitFor(() => serverLog.includes(missLog), Boolean, '⑥ 合并落库、排队的修改未命中', 10_000)
  ok(
    runningRecap(lineId).includes('合并第6版：林岸改走山路出港。') &&
      !runningRecap(lineId).includes('合并第五版'),
    '⑥ 排队期间原文被合并改写：这批不套用，梗概是合并结果'
  )
  ok(true, '⑥ 日志：[recap] 导演修改前情梗概未命中（后台已改写）：…')
  ok(r6a.job.state === 'done' && r6.job.state === 'done', '⑥ 两个任务都正常结束（未命中不抛）')
} catch (err) {
  failed++
  console.error(`  ✗ 冒烟中断：${err?.stack ?? err}`)
} finally {
  if (server) await stopChild(server)
  llm.close()
  await removeTempDir(dataDir)
}

console.log(`\n[导演自改派生缓存冒烟] ${passed} 通过 / ${failed} 失败`)
process.exitCode = failed ? 1 : 0
