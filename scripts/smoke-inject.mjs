/**
 * 运行中插话冒烟（API 级，自带按身份行路由的桩，端口 3965；服务端口 3964）。
 * 覆盖（规格见 DECISIONS §18 运行中插话）：
 *   ⓪ isInjectableJob 纯函数：只有 running 的 chat 与 write 的 agent 段可插
 *   ① 在跑 chat 收到插话：不另起任务、插话在下一轮模型调用之前送达、消息行回写 deliveredAt
 *   ② 收尾前送达：finish 之后才来的插话把任务救活——上一轮的收尾话先补给作者，接着办完
 *   ③ 写章任务的导演层可插：写手在跑时发的话，写手交稿后才送到导演；写手自己的请求看不到
 *   ④ 不可插照旧排队：别的书、计划待批（waiting_user）
 *   ⑤ 只读任务被写作模式的插话解锁：闸门松开、系统提示去掉只读一节、payload.readOnly 清掉
 *   ⑥ 写作任务收到只读插话不降级：原任务的改动照常，只多一句说明
 *   ⑦ 只读零追问：只读下白话「我这就改」直接收尾；写作模式同一句话照旧追问一次
 * 须先 npm run build（打的是 dist）。
 * 时序靠桩的 holdLane（扣住某条道的下一次应答）：waitParked 等它扣住再发插话，才落在「模型调用进行中」。
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { removeTempDir, stopChild } from './temp-dir.mjs'

const PORT = 3964
const STUB_PORT = 3965
const BASE = `http://127.0.0.1:${PORT}`
const dataDir = mkdtempSync(join(tmpdir(), 'nm-inject-smoke-'))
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

/** 身份行定义在 src/main/agent/writer.ts、src/main/agent/loop.ts、src/main/director/*.ts，改了要同步这里 */
const WRITER_MARK = '你是写作子智能体'
const RESEARCH_MARK = '你是只读调查员'
/** 计划书那一步用导演身份行（directorPersona），只能按 user 内容认（director/steps.ts） */
const PLAN_MARK = '制定写作计划书'
const SIDE = [
  [
    '你是前情梗概维护员',
    JSON.stringify({
      plot: '林岸借灯塔暗门出港。',
      relations: '林岸与老周互相利用。',
      timePlace: '退潮夜。'
    })
  ],
  ['你是章纪要维护员', JSON.stringify({ summary: '林岸与老周从暗门脱身。' })],
  ['你是全书档案维护员', JSON.stringify({ events: [] })],
  ['你是人物所知记录员', JSON.stringify({ learned: [] })],
  ['你是章纪要校对员', JSON.stringify({ fixes: [] })],
  ['你是设定巩固员', JSON.stringify({ inconsistencies: [], newCards: [] })],
  [
    '你是前情梗概重建员',
    JSON.stringify({
      plot: '林岸借灯塔暗门出港。',
      relations: '林岸与老周互相利用。',
      timePlace: '退潮夜。'
    })
  ],
  ['你是文风画像师', JSON.stringify({ points: [] })],
  ['你是文风审读员', JSON.stringify({ level: 'good', overall: '', findings: [], suggestions: [] })],
  ['你是会话纪要助手', JSON.stringify({ digest: '无' })]
]

// ── 素材（与 smoke-writer-subagent 同源：各段互不相同、不含负向词，一次交稿就能过自检）────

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

// ── 桩：按 system 身份行路由到三条道，旁路应答后台记忆调用与计划书 ───────────────

const queues = { main: [], writer: [], research: [] }
const seen = []
const hold = { lane: null, parked: [] }

const call = (name, args) => ({ toolCalls: [{ name, arguments: args ?? {} }] })
const text = (t) => ({ text: t })
const push = (lane, ...items) => queues[lane].push(...items)
const holdLane = (lane) => {
  hold.lane = lane
}
const release = () => {
  for (const p of hold.parked.splice(0)) respond(p.res, p.item)
}

const laneOf = (system) =>
  system.includes(WRITER_MARK) ? 'writer' : system.includes(RESEARCH_MARK) ? 'research' : 'main'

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
    const lane = laneOf(system)
    seen.push({
      lane,
      system,
      messages: parsed.messages,
      tools: (parsed.tools ?? []).map((t) => t.name)
    })
    if (parsed.messages?.some((m) => m.role === 'user' && String(m.content).includes(PLAN_MARK))) {
      respond(res, text(JSON.stringify({ plan: '# 下一章计划\n- **走向**：林岸借船出港。' })))
      return
    }
    const side = SIDE.find(([mark]) => system.includes(mark))
    if (side) {
      respond(res, side[1])
      return
    }
    const item = queues[lane].length ? queues[lane].shift() : '{}'
    if (hold.lane === lane) {
      hold.lane = null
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
/** 等桩把某条道的应答扣住（= 模型调用进行中），再发插话 */
async function waitParked(label) {
  for (let i = 0; ; i++) {
    if (hold.parked.length > 0) return
    if (i >= 100) throw new Error(`${label}：桩一直没扣住请求`)
    await sleep(100)
  }
}

const messagesOf = (bookId) => invoke('message:list', bookId)
const toolCards = async (bookId, jobId) =>
  (await messagesOf(bookId)).filter((m) => m.meta?.kind === 'tool' && m.meta?.jobId === jobId)
const cardTitles = async (lineId) => (await invoke('card:list', lineId)).map((c) => c.title)

/** 后台记忆调用的身份行不在三条道的剧本里，断言导演的请求时要排除 */
const isSide = (req) => SIDE.some(([mark]) => req.system.includes(mark))
const isPlan = (req) =>
  (req.messages ?? []).some(
    (m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes(PLAN_MARK)
  )
/** 导演的请求（排除后台记忆调用与计划书）；插话之后最后一条 user 不再是任务原文，不能按任务原文过滤 */
const directorReqs = (from = 0) =>
  seen.slice(from).filter((s) => s.lane === 'main' && !isSide(s) && !isPlan(s))
const laneReqs = (lane, from = 0) => seen.slice(from).filter((s) => s.lane === lane)
/** 一条请求里所有 user 文本（OpenAI 形态下 tool_result 之后的插话是一条独立的字符串 user 消息） */
const userText = (req) =>
  (req.messages ?? [])
    .filter((m) => m.role === 'user')
    .map((m) => (typeof m.content === 'string' ? m.content : ''))
    .join('\n')
const INJ_MARK = '〔作者插话〕'
const hasInjection = (req, needle) =>
  userText(req).includes(INJ_MARK) && userText(req).includes(needle)
const NUDGE_MARK = '（系统提示：你刚才口头承诺'
const userRow = async (bookId, content) =>
  (await messagesOf(bookId)).find((m) => m.role === 'user' && m.content === content)

// ── 服务进程 ─────────────────────────────────────────────────────────────────

let server = null
async function startServer() {
  server = spawn(process.execPath, ['dist/main/index.js'], {
    env: { ...process.env, NM_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  for (const [child, to] of [
    [server.stdout, process.stdout],
    [server.stderr, process.stderr]
  ]) {
    child.on('data', (chunk) => to.write(chunk))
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

  // ── ⓪ 可插判定（纯函数，直接打 dist）──────────────────────────────────────
  const { isInjectableJob } = await import('../dist/shared/types.js')
  ok(
    isInjectableJob({ kind: 'chat', state: 'running', step: 'agent' }) &&
      isInjectableJob({ kind: 'write', state: 'running', step: 'agent' }) &&
      !isInjectableJob({ kind: 'write', state: 'running', step: 'plan' }) &&
      !isInjectableJob({ kind: 'write', state: 'waiting_user', step: 'plan' }) &&
      !isInjectableJob({ kind: 'review', state: 'running', step: '' }) &&
      !isInjectableJob({ kind: 'chat', state: 'queued', step: '' }),
    '⓪ 只有 running 的 chat 与 write 的 agent 段可插'
  )

  const book = await invoke('book:create', { title: '插话冒烟之书', targetWords: 800 })
  const bookId = book.id
  const lineId = book.activeLineId
  await invoke('card:save', {
    lineId,
    kind: 'custom',
    title: '码头规矩',
    readerText: '七号泊位夜不靠船。'
  })

  // ── ① 在跑 chat 收到插话 ─────────────────────────────────────────────────
  holdLane('main')
  push(
    'main',
    call('list_cards'),
    call('save_card', { title: '插话后存的卡', readerText: '插话送到了。' }),
    call('finish', { message: '插话已处理。' })
  )
  const seen1 = seen.length
  const a = await invoke('job:startChat', bookId, '第一个任务：先查设定卡')
  await waitParked('① 第一个任务的模型调用')
  const inj = await invoke('job:startChat', bookId, '插话：再存一张「插话后存的卡」')
  ok(
    inj.id === a.id && inj.state === 'running',
    '① 在跑任务收到插话：返回的就是那个在跑的任务，不另起任务'
  )
  ok(
    !(await invoke('job:list', bookId)).some(
      (j) => j.kind === 'chat' && String(j.payload.question ?? '').startsWith('插话')
    ),
    '① 没有新建任务'
  )
  const injRowBefore = await userRow(bookId, '插话：再存一张「插话后存的卡」')
  ok(
    injRowBefore?.meta?.injected === true &&
      injRowBefore?.meta?.jobId === a.id &&
      injRowBefore?.meta?.deliveredAt === undefined,
    '① 插话落成 user 消息行（meta.injected、指向在跑任务），送达前没有 deliveredAt'
  )
  release()
  const aDone = await waitDone(a.id, '① 插话后的任务')
  const reqs1 = directorReqs(seen1)
  ok(aDone.state === 'done' && reqs1.length === 3, `① 任务接着跑完（导演共 ${reqs1.length} 轮）`)
  ok(
    !hasInjection(reqs1[0]) && hasInjection(reqs1[1], '插话：再存一张'),
    '① 插话在下一轮模型调用之前送达'
  )
  ok(userText(reqs1[1]).includes('以它为准'), '① 导演看到的是「以它为准」的插话')
  const injRowAfter = await userRow(bookId, '插话：再存一张「插话后存的卡」')
  ok(typeof injRowAfter?.meta?.deliveredAt === 'number', '① 送达后消息行回写 deliveredAt')
  ok((await cardTitles(lineId)).includes('插话后存的卡'), '① 导演照插话办的活落库了')

  // ── ② 收尾前送达：finish 之后被插话救活 ─────────────────────────────────
  holdLane('main')
  push(
    'main',
    call('finish', { message: '第一轮收尾。' }),
    call('save_card', { title: '收尾前插话存的卡', readerText: '收尾前送到的。' }),
    call('finish', { message: '插话也办完了。' })
  )
  const seen2 = seen.length
  const b = await invoke('job:startChat', bookId, '第二个任务：直接收尾')
  await waitParked('② 第二个任务的模型调用')
  const inj2 = await invoke('job:startChat', bookId, '插话：收尾前再存一张卡')
  ok(inj2.id === b.id, '② 插话交给在跑的任务')
  release()
  const bDone = await waitDone(b.id, '② 被插话救活的任务')
  const reqs2 = directorReqs(seen2)
  const chatRows2 = (await messagesOf(bookId)).filter(
    (m) => m.role === 'assistant' && m.meta?.kind === 'chat' && m.meta?.jobId === b.id
  )
  ok(
    bDone.state === 'done' && reqs2.length === 3,
    `② finish 之后被插话救活，接着跑完（共 ${reqs2.length} 轮）`
  )
  ok(hasInjection(reqs2[1], '插话：收尾前再存一张卡'), '② 收尾前送达的插话进了下一轮，没有被丢掉')
  ok(
    chatRows2.some((m) => m.content === '第一轮收尾。') &&
      chatRows2.some((m) => m.content === '插话也办完了。'),
    '② 上一轮的收尾话先补给作者，最后的收尾也在'
  )
  ok((await cardTitles(lineId)).includes('收尾前插话存的卡'), '② 插话交代的活办了')

  // ── ③ 写章任务的导演层可插 ───────────────────────────────────────────────
  holdLane('writer')
  push(
    'main',
    call('get_write_context'),
    call('write_chapter_draft', { brief: GOOD_BRIEF, title: '潮汐灯塔' }),
    call('commit_chapter'),
    call('finish', { message: '第 1 章已入书。' })
  )
  push(
    'writer',
    call('submit_draft', { text: DRAFT, done: true }),
    call('finish', { summary: RECEIPT_SUMMARY })
  )
  const seen3 = seen.length
  const w = await invoke('job:startWrite', bookId)
  await waitParked('③ 写手的模型调用')
  ok((await invoke('job:get', w.id))?.step === 'agent', '③ 写手在跑时写章任务处于 agent 段')
  const inj3 = await invoke('job:startChat', bookId, '插话：章题用《暗门》')
  ok(inj3.id === w.id, '③ 插话交给写章任务的导演')
  release()
  const wDone = await waitDone(w.id, '③ 插话后的写章任务')
  const reqs3 = directorReqs(seen3)
  const writerReqs3 = laneReqs('writer', seen3)
  ok(
    wDone.state === 'done' && reqs3.length === 4,
    `③ 写章任务接着跑完（导演共 ${reqs3.length} 轮）`
  )
  ok(
    !hasInjection(reqs3[1]) && hasInjection(reqs3[2], '插话：章题用《暗门》'),
    '③ 插话在写手交稿之后才送到导演'
  )
  ok(
    writerReqs3.length > 0 && writerReqs3.every((r) => !userText(r).includes(INJ_MARK)),
    '③ 写手的所有请求都看不到插话'
  )
  ok((await invoke('book:get', bookId)).chapters.length === 1, '③ 章已入书')

  // ── ④ 不可插照旧排队：别的书 ─────────────────────────────────────────────
  holdLane('main')
  push('main', call('finish', { message: '书A收尾。' }), call('finish', { message: '书B收尾。' }))
  const a4 = await invoke('job:startChat', bookId, '书A的任务')
  await waitParked('④ 书A任务的模型调用')
  const bookB = await invoke('book:create', { title: '插话冒烟之书B', targetWords: 800 })
  const b4 = await invoke('job:startChat', bookB.id, '书B的消息')
  ok(
    b4.id !== a4.id &&
      b4.kind === 'chat' &&
      b4.state === 'queued' &&
      b4.payload.question === '书B的消息',
    '④ 别的书的消息照旧新建任务排队'
  )
  ok(!(await messagesOf(bookB.id)).some((m) => m.meta?.injected), '④ 它不是插话')
  release()
  await waitDone(a4.id, '④ 书A任务')
  ok((await waitDone(b4.id, '④ 书B任务')).state === 'done', '④ 排队的任务接着跑完')

  // ── ④ 不可插照旧排队：计划待批 ───────────────────────────────────────────
  await invoke('book:update', bookId, { planMode: true })
  const p = await invoke('job:startWrite', bookId)
  const plan = await waitJob(p.id, (j) => j.state === 'waiting_user', '④ 计划书')
  ok(
    plan.step === 'plan' && typeof plan.payload.plan === 'string' && plan.payload.plan.length > 0,
    '④ 计划模式：先出计划书停在 waiting_user'
  )
  push('main', call('finish', { message: '计划待批时的回答。' }))
  const c4 = await invoke('job:startChat', bookId, '计划待批时的话')
  ok(
    c4.id !== p.id && c4.kind === 'chat' && c4.payload.question === '计划待批时的话',
    '④ 计划待批的写章任务不可插：消息照旧新建任务'
  )
  ok(
    (await waitDone(c4.id, '④ 计划待批时的聊天')).state === 'done',
    '④ 新任务直接跑完（没被占着队列）'
  )
  await invoke('job:cancel', p.id)
  ok((await invoke('job:get', p.id))?.state === 'cancelled', '④ 收尾：取消计划任务')
  await invoke('book:update', bookId, { planMode: false })

  // ── ⑤ 只读任务被写作模式的插话解锁 ───────────────────────────────────────
  holdLane('main')
  push(
    'main',
    call('get_write_context'),
    call('save_card', { title: '解锁后存的卡', readerText: '解锁后存下的。' }),
    call('finish', { message: '改好了。' })
  )
  const seen5 = seen.length
  const r5 = await invoke('job:startChat', bookId, '只读任务：帮我改码头规矩', true)
  await waitParked('⑤ 只读任务的模型调用')
  ok((await invoke('job:get', r5.id))?.payload?.readOnly === true, '⑤ 任务按只读起跑')
  const inj5 = await invoke('job:startChat', bookId, '切回写作了：改吧', false)
  ok(inj5.id === r5.id, '⑤ 写作模式的消息插给只读任务')
  release()
  const r5Done = await waitDone(r5.id, '⑤ 解锁后的只读任务')
  const reqs5 = directorReqs(seen5)
  ok(
    reqs5.length === 3 &&
      reqs5[0].system.includes('## 只读模式') &&
      !reqs5[1].system.includes('## 只读模式'),
    '⑤ 插话到达后的那一轮起，系统提示不再带只读一节'
  )
  ok(
    hasInjection(reqs5[1], '切回写作了：改吧') && userText(reqs5[1]).includes('作者已切回写作模式'),
    '⑤ 导演拿到的说明是「已切回写作模式」'
  )
  const save5 = (await toolCards(bookId, r5.id)).find((c) => c.meta.tool === 'save_card')
  ok(
    save5?.meta.ok === true && (await cardTitles(lineId)).includes('解锁后存的卡'),
    '⑤ 闸门松开：save_card 落库（不是「已拦截」）'
  )
  ok(!r5Done.payload?.readOnly, '⑤ payload.readOnly 清掉')

  // ── ⑥ 写作任务收到只读插话不降级 ─────────────────────────────────────────
  holdLane('main')
  push(
    'main',
    call('save_card', { title: '原任务存的卡', readerText: '原任务的活。' }),
    call('save_card', { title: '插话后照旧存的卡', readerText: '照旧存下的。' }),
    call('finish', { message: '都存好了。' })
  )
  const seen6 = seen.length
  const r6 = await invoke('job:startChat', bookId, '写作任务：存一张卡', false)
  await waitParked('⑥ 写作任务的模型调用')
  const inj6 = await invoke('job:startChat', bookId, '只读插话：顺便再存一张', true)
  ok(inj6.id === r6.id, '⑥ 只读插话交给写作任务')
  const row6 = await userRow(bookId, '只读插话：顺便再存一张')
  ok(row6?.meta?.injected === true && row6?.meta?.readOnly === true, '⑥ 插话行记下它是只读时发的')
  release()
  const r6Done = await waitDone(r6.id, '⑥ 收到只读插话的写作任务')
  const reqs6 = directorReqs(seen6)
  ok(
    hasInjection(reqs6[1], '只读插话') && userText(reqs6[1]).includes('只回答、不因这句发起新改动'),
    '⑥ 导演拿到的说明是「只回答、不因这句发起新改动」'
  )
  ok(
    !reqs6[1].system.includes('## 只读模式') && !r6Done.payload?.readOnly,
    '⑥ 写作任务不降级：系统提示没有只读一节'
  )
  const saves6 = (await toolCards(bookId, r6.id)).filter((c) => c.meta.tool === 'save_card')
  ok(
    saves6.length === 2 && saves6.every((c) => c.meta.ok === true),
    '⑥ 原任务的改动照常（两张卡都落库、没被拦）'
  )

  // ── ⑦ 只读零追问 ─────────────────────────────────────────────────────────
  push('main', text('我这就改码头规矩。'))
  const seen7 = seen.length
  const r7 = await invoke('job:startChat', bookId, '只读任务：说说怎么改', true)
  const r7Done = await waitDone(r7.id, '⑦ 只读零追问')
  const reqs7 = directorReqs(seen7)
  ok(
    r7Done.state === 'done' &&
      reqs7.length === 1 &&
      !reqs7.some((r) => userText(r).includes(NUDGE_MARK)),
    '⑦ 只读下白话「我这就改」不追问，直接收尾'
  )
  ok(r7Done.payload?.answer === '我这就改码头规矩。', '⑦ 导演的话原样成为回答')

  push('main', text('我这就改码头规矩。'), call('finish', { message: '改好了。' }))
  const seen7b = seen.length
  const r7b = await invoke('job:startChat', bookId, '写作任务：说说怎么改', false)
  await waitDone(r7b.id, '⑦ 写作模式对照')
  const reqs7b = directorReqs(seen7b)
  ok(
    reqs7b.length === 2 && userText(reqs7b[1]).includes(NUDGE_MARK),
    '⑦ 对照：写作模式下同一句话照旧被追问一次'
  )
} catch (err) {
  failed++
  console.error(`  ✗ 冒烟中断：${err?.stack ?? err}`)
} finally {
  if (server) await stopChild(server)
  llm.close()
  await removeTempDir(dataDir)
}

console.log(`\n[插话冒烟] ${passed} 通过 / ${failed} 失败`)
process.exitCode = failed ? 1 : 0
