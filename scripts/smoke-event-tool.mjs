/**
 * 事件清单与改事件冒烟（API 级，自带按身份行路由的桩，端口 3954；服务端口 3953）。
 * 覆盖：
 *   ⓪ 静态：TOOL_LABEL 含 list_events / update_event；入参都在 input_schema.properties 里；READ_TOOLS 含 list_events、不含 update_event
 *   ① list_events：不传 = 最新一章；「第N章」/ 章题 / id 都认；没抽过事件的章回说明文案；解析失败回「章节不存在」
 *   ② update_event：改 description / kind（slug 与中文）/ place（空串清空）；characters 数组与「甲、乙」字符串两种；
 *      部分更新（没传的字段不变）；delete 单独用、delete 与修改同传被拒；eventId 不存在；全空参被拒；
 *      data 带「重抽覆盖」提醒；[archive] 日志行出现
 *   ③ 删除事件后 character_knowledge 关联行仍在（event_id 置空；数据直接写进临时库）
 *   ④ 只读模式：update_event 被拦、list_events 放行
 * 须先 npm run build（打的是 dist）。
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { removeTempDir, stopChild } from './temp-dir.mjs'

const PORT = 3953
const STUB_PORT = 3954
const BASE = `http://127.0.0.1:${PORT}`
const dataDir = mkdtempSync(join(tmpdir(), 'nm-event-tool-smoke-'))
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

// ── 素材（与 smoke-chapter-guide 同源：各段互不相同、不含负向词，一次交稿就能过自检）────

const GOOD_BRIEF =
  '林岸天亮前回到雾津港，在潮汐灯塔下与守塔人老周碰头，想借他的船出港。盐帮的追踪者顺着退潮的滩涂摸过来，老周关灯引他们搁浅，林岸在灯室里发现一条通往海蚀洞的暗门。结尾两人从暗门登船，灯塔在身后重新亮起。基调冷硬克制，短句为主，情绪藏在动作里；要埋「暗门」伏笔，不要直接点破老周的真实身份。'
const DRAFT1 = [
  '潮水退到最低的时候，雾津港露出一圈黑色的滩涂。林岸踩着礁石往灯塔走，靴子里灌满了海水，每走一步都咕咚作响。灯塔立在防波堤的尽头，灯早就熄了，塔身上爬满藤壶。',
  '守塔人老周蹲在塔门口补渔网，手指粗糙得像船缆。他没抬头，只把下巴朝海面一扬：「船在后面的水湾，涨潮前能走。你要是怕，现在回头还来得及。」林岸把断刀插在两人之间的石缝里。',
  '滩涂上有光闪了一下，是刀背反射的月光。三条人影正踩着淤泥往灯塔方向摸，走的是盐帮夜巡才有的三角形队形。老周把渔网一收，一口气吹灭了手里的油灯。',
  '灯室里积着厚厚的盐霜。林岸蹲下去撬开一块松动的铁板，里面是一段向下的石阶。「暗门。」老周的声音从背后传来，听不出惊讶，「修塔的人留的，直通海蚀洞。」',
  '两人顺着石阶往下走，石阶尽头是一条平底小船。小船穿出洞口的时候，身后的灯塔重新亮了，光柱扫过海面，照见三条人影在滩涂里陷到腰部。'
].join('\n\n')
const DRAFT2 = [
  '外海的浪比港湾里高出一截，平底小船像一片叶子似的起落。林岸把橹交给老周，自己蹲在船头看水位，断刀横在膝盖上。盐帮的快帆还在后面的雾里，帆影一闪一闪。',
  '老周摇橹的节奏没有乱：「他们吃风，我们吃流，天亮前能进乱礁区。进了那儿，他们的帆就是累赘。」林岸点点头，从怀里摸出半块干饼掰成两半，一半递过去。',
  '乱礁区的入口藏在两块黑石之间，涨潮时才够船身过。老周眯眼估了估潮头，把船头对准那道缝。船底擦过礁冠，发出一声闷响，随后水面忽然开阔，雾也淡了。',
  '天边泛起灰白的时候，追帆在雾里掉头了。老周把橹固定住，从舱底摸出一盏冷掉的灯：「这灯是给你父亲守夜的，他当年也走过这条道。」林岸接过来，没有点。'
].join('\n\n')
const RECEIPT1 = '林岸与老周从暗门登船出港。'
const RECEIPT2 = '两人夜航穿过乱礁区甩开盐帮追帆。'
const DESC_NEW = '林岸与老周改道从暗门登船，甩开盐帮的追踪者。'

/** 身份行定义在 src/main/agent/writer.ts、src/main/agent/loop.ts、src/main/director/*.ts，改了要同步这里 */
const WRITER_MARK = '你是写作子智能体'
const RECAP_MARK = '你是前情梗概维护员'
/** 后台记忆调用的旁路应答（本章事件全部由测试直接写库造，抽取一律回空） */
const SIDE = [
  [
    RECAP_MARK,
    JSON.stringify({ plot: '林岸借灯塔暗门出港，夜航穿过乱礁区。', timePlace: '天亮前，外海。' })
  ],
  ['你是章纪要维护员', JSON.stringify({ summary: '林岸与老周脱身。' })],
  ['你是全书档案维护员', JSON.stringify({ events: [] })],
  ['你是人物所知记录员', JSON.stringify({ learned: [] })],
  ['你是设定巩固员', JSON.stringify({ inconsistencies: [], newCards: [] })],
  ['你是前情梗概重建员', JSON.stringify({ plot: '林岸出港。', timePlace: '外海。' })],
  ['你是文风画像师', JSON.stringify({ points: [] })],
  ['你是文风审读员', JSON.stringify({ level: 'good', overall: '', findings: [], suggestions: [] })],
  ['你是会话纪要助手', JSON.stringify({ digest: '无' })]
]

// ── 桩：按 system 身份行路由，旁路应答后台记忆调用 ──────────────────────────

const queues = { main: [], writer: [], research: [] }
const seen = []

const call = (name, args) => ({ toolCalls: [{ name, arguments: args ?? {} }] })
const push = (lane, ...items) => queues[lane].push(...items)

const laneOf = (system) => (system.includes(WRITER_MARK) ? 'writer' : 'main')

function respond(res, item) {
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
    const lane = laneOf(system)
    const side = SIDE.find(([mark]) => system.includes(mark))?.[0] ?? null
    seen.push({ lane, side, system, user: '', messages: parsed.messages, tools: parsed.tools })
    const item = side
      ? SIDE.find(([mark]) => mark === side)[1]
      : queues[lane].length
        ? queues[lane].shift()
        : '{}'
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

const toolCards = async (bookId, jobId) =>
  (await invoke('message:list', bookId)).filter(
    (m) => m.meta?.kind === 'tool' && m.meta?.jobId === jobId
  )
const cardOf = (cards, name, nth = 0) => cards.filter((c) => c.meta.tool === name)[nth]
/** 某次请求喂给模型的 tool_result（= 工具的 data：模型只看得到它） */
const toolResults = (req) =>
  (req.messages ?? []).filter((m) => m.role === 'tool').map((m) => String(m.content))
/** 桩看到的是 OpenAI 协议的 tools（name / parameters 都在 function 下） */
const toolOf = (req, name) =>
  (req.tools ?? []).find((t) => (t.function?.name ?? t.name) === name)?.function?.parameters
const directorReqs = (from) => seen.slice(from).filter((s) => s.lane === 'main' && !s.side)

/** 跑一个聊天任务：main 队列排好工具调用，返回任务、它的工具卡与收尾那轮喂回模型的全部 tool_result */
const chat = async (bookId, taskText, ...items) => {
  const from = seen.length
  push('main', ...items, call('finish', { message: '办好了。' }))
  const job = await invoke('job:startChat', bookId, taskText)
  const done = await waitDone(job.id, taskText)
  const cards = await toolCards(bookId, job.id)
  const last = seen
    .slice(from)
    .filter((s) => s.lane === 'main' && !s.side && s.messages.some((m) => m.role === 'tool'))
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
      serverLog += String(chunk)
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

/** 写一章（导演写简报 → 写手一次交稿 → commit）：先排队列再触发；targetWords 对准桩正文长度，免得字数闸退回 */
const WRITE_TOOLS = (title) => [
  call('write_chapter_draft', { brief: GOOD_BRIEF, title, targetWords: 400 }),
  call('commit_chapter', {}),
  call('finish', { message: '写完了。' })
]
const WRITE_WRITER = (draft, receipt) => [
  call('submit_draft', { text: draft, done: true }),
  call('finish', { summary: receipt })
]
/** 等某章的后台抽取落库（archive_marks 有行了）——桩对抽取一律回空，落库即停 */
async function waitArchived(chapterId, label) {
  const t0 = Date.now()
  for (;;) {
    const row = raw
      .prepare('SELECT content_hash FROM archive_marks WHERE chapter_id = ?')
      .get(chapterId)
    if (row) return
    if (Date.now() - t0 > 30_000) throw new Error(`${label} 的后台抽取 30s 未落库`)
    await sleep(200)
  }
}

let raw = null
llm.listen(STUB_PORT, '127.0.0.1')

try {
  await startServer()
  ok(true, '服务就绪 /api/health')

  // ── ⓪ 静态：标签表、READ_TOOLS、入参声明 ────────────────────────────────
  const labelsSrc = readFileSync(
    new URL('../mobile/src/pages/write/labels.ts', import.meta.url),
    'utf8'
  )
  ok(
    /^\s*list_events:\s*'事件清单',?\s*$/m.test(labelsSrc) &&
      /^\s*update_event:\s*'改事件',?\s*$/m.test(labelsSrc),
    '⓪ 手机端 TOOL_LABEL 含 list_events（事件清单）与 update_event（改事件）'
  )
  const toolsMod = await import(new URL('../dist/main/agent/tools.js', import.meta.url))
  ok(
    toolsMod.READ_TOOLS.has('list_events') && !toolsMod.READ_TOOLS.has('update_event'),
    '⓪ list_events 在 READ_TOOLS（只读白名单 / 调查员清单自动放行），update_event 不在（只读下默认拦）'
  )

  const book = await invoke('book:create', { title: '事件工具冒烟之书', targetWords: 800 })
  const lineId = book.activeLineId

  // ── 写第 1 章，等后台抽取落库（桩回空），然后直接往临时库造事件与所知 ──────
  push('main', ...WRITE_TOOLS('暗门'))
  push('writer', ...WRITE_WRITER(DRAFT1, RECEIPT1))
  const w1 = await invoke('job:startWrite', book.id)
  await waitDone(w1.id, '写第 1 章')
  const detail1 = await invoke('book:get', book.id)
  const ch1 = detail1.chapters[0]?.id
  raw = new DatabaseSync(join(dataDir, 'novel.db'), {
    // 造数据用的连接：know-3 挂的是空 event_id（schema 默认值），本连接不校验 FK；
    // 「删事件后所知保留」的断言打的是服务进程里的 deleteEvent，与本连接无关
    enableForeignKeyConstraints: false
  })
  await waitArchived(ch1, '第 1 章')
  const now = Date.now()
  raw
    .prepare(
      "INSERT INTO characters (id, book_id, line_id, name, created_at, updated_at) VALUES ('know-char', ?, ?, '老周', ?, ?)"
    )
    .run(book.id, lineId, now, now)
  const insEvent = raw.prepare(
    'INSERT INTO events (id, chapter_id, seq, kind, characters, place, description, evidence, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  )
  insEvent.run(
    'ev-1',
    ch1,
    1,
    'event',
    JSON.stringify(['林岸', '老周']),
    '海蚀洞',
    '林岸与老周发现暗门并从海蚀洞登船出港。',
    '「暗门。」老周的声音从背后传来。',
    now
  )
  insEvent.run(
    'ev-2',
    ch1,
    2,
    'foreshadow',
    JSON.stringify(['林岸']),
    '灯室',
    '父亲临终摩挲刀柄的旧事再次浮现。',
    '他想起父亲临终前反复摩挲刀柄的样子。',
    now
  )
  const insKnow = raw.prepare(
    'INSERT INTO character_knowledge (id, character_id, chapter_id, event_id, fact, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  )
  insKnow.run('know-1', 'know-char', ch1, 'ev-1', '老周得知林岸要借船出港。', now)
  insKnow.run('know-2', 'know-char', ch1, 'ev-2', '老周得知林岸的父亲临终摩挲过刀柄。', now)
  insKnow.run('know-3', 'know-char', ch1, '', '老周早就知道塔是盐帮出钱修的。', now)

  // ── ① 导演链路：[list_events ×4, finish]，tool_result 带事件数据 ─────────
  const s1 = await chat(
    book.id,
    '把这一章的事件时间线给我看看',
    call('list_events', {}),
    call('list_events', { chapterId: '第1章' }),
    call('list_events', { chapterId: '《暗门》' }),
    call('list_events', { chapterId: ch1 })
  )
  const listHead = '第 1 章《暗门》的事件时间线（系统按正文抽取的参考材料，以正文为准）：'
  ok(
    s1.results.length === 4 &&
      s1.results.every((t) => t.startsWith(listHead)) &&
      s1.results[0].includes(
        '1. [event] 林岸与老周发现暗门并从海蚀洞登船出港。（人物：林岸、老周；地点：海蚀洞）'
      ) &&
      s1.results[0].includes(
        '2. [foreshadow] 父亲临终摩挲刀柄的旧事再次浮现。（人物：林岸；地点：灯室）'
      ) &&
      s1.results[0].includes('原句：「「暗门。」老周的声音从背后传来。」') &&
      s1.results[0].includes('(id=ev-1)') &&
      s1.results[0].includes('(id=ev-2)') &&
      s1.results[0].includes(`(id=${ch1})`) === false,
    `① list_events：不传 = 最新一章、「第1章」/ 章题 / id 都认，四条结果一致且带 seq / 类型 / 人物 / 地点 / 原句 / id`
  )
  ok(
    cardOf(s1.cards, 'list_events', 0)?.meta.summary === '查事件：第 1 章《暗门》 2 条',
    `① list_events：卡片标题（${cardOf(s1.cards, 'list_events', 0)?.meta.summary}）`
  )
  const d0 = directorReqs(s1.from)[0] ?? {}
  ok(
    ['chapterId'].every((k) => typeof toolOf(d0, 'list_events')?.properties?.[k] === 'object') &&
      ['eventId', 'description', 'kind', 'characters', 'place', 'delete'].every(
        (k) => typeof toolOf(d0, 'update_event')?.properties?.[k] === 'object'
      ) &&
      JSON.stringify(toolOf(d0, 'update_event')?.required) === '["eventId"]',
    '⓪ 两个新工具的入参都声明在 input_schema.properties 里（update_event 只有 eventId 必填）'
  )

  // ── ② update_event：改 / 部分更新 / 拒形态 ──────────────────────────────
  const s2 = await chat(
    book.id,
    '这条事件的说法已经不对了，改一下',
    call('update_event', { eventId: 'ev-1', description: DESC_NEW }),
    call('update_event', { eventId: 'ev-2', kind: '关系变化' }),
    call('update_event', { eventId: 'ev-1', characters: ['林岸', '老周', '追兵'] }),
    call('update_event', { eventId: 'ev-1', characters: '林岸、老周' }),
    call('update_event', { eventId: 'ev-1', characters: '、，' }),
    call('update_event', { eventId: 'ev-1', kind: '随便写' }),
    call('update_event', { eventId: 'ev-1', place: '' }),
    call('update_event', { eventId: 'ev-nope', description: 'x' }),
    call('update_event', { eventId: 'ev-1' }),
    call('update_event', { eventId: 'ev-1', delete: true, description: 'x' })
  )
  ok(
    s2.results[0].startsWith(
      '已改 1 处：\n· 描述 →「' + DESC_NEW + '」\n改后这条事件：\n1. [event] ' + DESC_NEW
    ) &&
      s2.results[0].includes('（人物：林岸、老周；地点：海蚀洞）') &&
      s2.results[0].endsWith(
        '注意：后台会按最新正文重抽事件时间线（正文指纹变了就会重抽），你这里的修改可能被重抽覆盖；改了设定后建议顺手 revise_chapter 或在聊天里说明，让正文与事件一致。'
      ),
    '② 改 description：回执带改动列表 + 改后事件 + 固定的「重抽覆盖」提醒'
  )
  ok(
    s2.results[1].includes('· 类型 → relation') &&
      s2.results[1].includes(
        '2. [relation] 父亲临终摩挲刀柄的旧事再次浮现。（人物：林岸；地点：灯室）'
      ),
    '② 改 kind（中文「关系变化」→ relation）：部分更新，place / characters / description 保持原值'
  )
  ok(
    s2.results[2].includes('· 人物 → 林岸、老周、追兵') &&
      s2.results[3].includes('· 人物 → 林岸、老周') &&
      s2.results[3].includes('（人物：林岸、老周；地点：海蚀洞）'),
    '② characters：数组整组替换、「甲、乙」字符串也能解析'
  )
  ok(
    s2.results[4].startsWith('失败：characters 里没有解析出人名') &&
      s2.results[4].endsWith('（这条内容没有保存，修正后重新调用）'),
    '② characters 解析不出人名被拒'
  )
  ok(
    s2.results[5].startsWith('失败：kind 要是 event / relation / place / foreshadow 之一'),
    '② kind 不认识被拒'
  )
  ok(
    s2.results[6].includes('· 地点 →「（无）」') &&
      s2.results[6].includes('1. [event] ' + DESC_NEW + '（人物：林岸、老周）'),
    '② place 传空串 = 清空地点（回执里不再带地点）'
  )
  ok(
    s2.results[7] === '失败：事件 id「ev-nope」不存在，先用 list_events 查当前事件与 id。',
    '② eventId 不存在：引导先 list_events 查 id'
  )
  ok(
    s2.results[8].startsWith(
      '失败：description / kind / characters / place 至少传一个要改的字段'
    ) &&
      s2.results[9].startsWith('失败：delete:true 这一条只删事件') &&
      cardOf(s2.cards, 'update_event', 8)?.meta.summary === '没有给出任何修改' &&
      cardOf(s2.cards, 'update_event', 9)?.meta.summary === '删除与其他修改不能同一次提交',
    '② 全空参拒「没有给出任何修改」；delete 与其他修改同传拒（卡片标题带原因，模型看到 data）'
  )
  ok(
    serverLog.includes('[archive] 导演修改事件（第 1 章《暗门》）：描述 →') &&
      serverLog.includes('[archive] 导演修改事件（第 1 章《暗门》）：类型 → relation'),
    '② [archive] 日志留痕（导演修改事件）'
  )
  const dbEv1 = raw.prepare('SELECT * FROM events WHERE id = ?').get('ev-1')
  const dbEv2 = raw.prepare('SELECT * FROM events WHERE id = ?').get('ev-2')
  ok(
    dbEv1.description === DESC_NEW &&
      dbEv1.kind === 'event' &&
      dbEv1.place === '' &&
      JSON.parse(dbEv1.characters).join('、') === '林岸、老周' &&
      dbEv1.evidence === '「暗门。」老周的声音从背后传来。',
    '② 落库：ev-1 描述 / 人物（字符串形式）/ 地点清空生效，evidence 与 kind 未动'
  )
  ok(
    dbEv2.kind === 'relation' &&
      dbEv2.place === '灯室' &&
      JSON.parse(dbEv2.characters).join('、') === '林岸' &&
      dbEv2.description === '父亲临终摩挲刀柄的旧事再次浮现。',
    '② 落库：ev-2 只改了 kind，其余字段部分更新保持原值'
  )

  // ── ③ 删除事件：character_knowledge 保留、event_id 置空 ─────────────────
  const s3 = await chat(
    book.id,
    '父亲那条伏笔已经废了，把事件删掉',
    call('update_event', { eventId: 'ev-2', delete: true })
  )
  ok(
    s3.results[0].startsWith(
      '已删除事件「父亲临终摩挲刀柄的旧事再次浮现。」(id=ev-2)（第 1 章《暗门》）'
    ) &&
      s3.results[0].includes('已落库的人物「得知」清单不受影响（那是人物记忆，不随事件删除）') &&
      s3.results[0].endsWith('让正文与事件一致。'),
    '③ 删除事件：回执说明所知保留 + 重抽覆盖提醒'
  )
  ok(
    cardOf(s3.cards, 'update_event', 0)?.meta.summary ===
      '删事件「父亲临终摩挲刀柄的旧事再次浮现。」' &&
      cardOf(s3.cards, 'update_event', 0)?.content ===
        '已删除：[relation] 父亲临终摩挲刀柄的旧事再次浮现。',
    `③ 删除事件：卡片标题与详情（${cardOf(s3.cards, 'update_event', 0)?.meta.summary}）`
  )
  ok(
    serverLog.includes(
      '[archive] 导演删除事件（第 1 章《暗门》）：「父亲临终摩挲刀柄的旧事再次浮现。」(id=ev-2)；已落库的人物所知保留'
    ),
    '③ [archive] 日志留痕（导演删除事件）'
  )
  const gone = raw.prepare('SELECT COUNT(*) AS n FROM events WHERE id = ?').get('ev-2').n
  const kept = raw
    .prepare('SELECT event_id, fact FROM character_knowledge WHERE id = ?')
    .get('know-2')
  ok(
    gone === 0 && kept.fact === '老周得知林岸的父亲临终摩挲过刀柄。' && kept.event_id === '',
    '③ 事件行已删；character_knowledge 关联行保留、event_id 置空'
  )
  const others = raw
    .prepare('SELECT COUNT(*) AS n FROM character_knowledge WHERE character_id = ?')
    .get('know-char').n
  ok(others === 3, '③ 同人物其余所知（含无事件的 know-3）原样保留')

  // ── ① 写第 2 章（抽取回空 = 没抽过事件），list_events 回说明文案 ──────────
  push('main', ...WRITE_TOOLS('外海'))
  push('writer', ...WRITE_WRITER(DRAFT2, RECEIPT2))
  const w2 = await invoke('job:startWrite', book.id)
  await waitDone(w2.id, '写第 2 章')
  const detail2 = await invoke('book:get', book.id)
  const ch2 = detail2.chapters[1]?.id
  await waitArchived(ch2, '第 2 章')
  const s4 = await chat(
    book.id,
    '第 2 章的事件时间线呢',
    call('list_events', { chapterId: '第2章' }),
    call('list_events', { chapterId: '第9章' })
  )
  ok(
    s4.results[0] ===
      `第 2 章《外海》还没抽取过事件时间线（入书后后台自动抽）。事件是系统按正文整理的参考材料，以正文为准。`,
    '① 没抽过事件的章：回说明文案'
  )
  ok(
    s4.results[1].startsWith('失败：「第9章」超出本线的章数（本线现有 2 章）'),
    '① 章序号超范围：回「章节不存在」+ 说明'
  )
  ok(
    cardOf(s4.cards, 'list_events', 1)?.meta.summary === '章节不存在' &&
      cardOf(s4.cards, 'list_events', 1)?.meta.ok === false,
    '① 解析失败：卡片标题「章节不存在」'
  )

  // ── ④ 只读模式：update_event 被拦、list_events 放行 ─────────────────────
  const roFrom = seen.length
  push(
    'main',
    call('list_events', { chapterId: '第1章' }),
    call('update_event', { eventId: 'ev-1', delete: true }),
    call('finish', { message: '只读模式下我改不了，切回写作后再说。' })
  )
  const roJob = await invoke('job:startChat', book.id, '看看事件，顺便把第一条删了', true)
  const roDone = await waitDone(roJob.id, '只读聊天')
  const roCards = await toolCards(book.id, roJob.id)
  const lastRo = directorReqs(roFrom)
    .filter((r) => toolResults(r).length)
    .at(-1)
  const roResults = lastRo ? toolResults(lastRo) : []
  const intercepted = roCards.filter((c) => c.meta.tool === 'update_event')
  ok(
    roDone.state === 'done' &&
      roDone.payload.readOnly === true &&
      roResults.some((t) => t.startsWith('第 1 章《暗门》的事件时间线')) &&
      intercepted.length === 1 &&
      intercepted[0].meta.ok === false &&
      intercepted[0].meta.summary === '已拦截（只读模式）' &&
      roResults.some((t) => t.startsWith('失败：只读模式：不能改动任何内容')),
    '④ 只读模式：list_events 放行（事件数据照常给模型），update_event 落「已拦截」卡'
  )
  ok(
    raw.prepare('SELECT COUNT(*) AS n FROM events WHERE id = ?').get('ev-1').n === 1,
    '④ 只读模式：事件没有被删'
  )
} catch (err) {
  failed++
  console.error(`  ✗ 冒烟中断：${err?.stack ?? err}`)
} finally {
  if (server) await stopChild(server)
  llm.close()
  raw?.close()
  await removeTempDir(dataDir)
}

console.log(`\n[事件工具冒烟] ${passed} 通过 / ${failed} 失败`)
process.exitCode = failed ? 1 : 0
