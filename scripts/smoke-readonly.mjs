/**
 * 只读模式 + 暂停 / 继续冒烟（API 级，自带按身份行路由的桩，端口 3963；服务端口 3962）。
 * 覆盖（规格见 HANDOFF「只读模式 + 暂停」）：
 *   ① 只读聊天：写工具与意图工具被拦（卡 / 书配置不变、不排新任务），读工具与调查员照常；
 *      模型只看到拦截说明（踩坑 19：断言只查 tool_result），系统提示每轮带只读一节
 *   ② 写作模式不受影响；切开关不影响在跑任务（模式随消息）
 *   ③ 暂停在安全点停下：一轮结束 / 两个工具调用之间 / 写手的工具调用之间；续跑状态进 payload，
 *      job:update 推送 paused，列表接口不带续跑状态
 *   ④ paused 不占队列、继续排到队尾、从停下处接着跑（已查资料沿用、写手已收正文沿用、不重复派卡）；
 *      取消 paused 任务；不支持暂停的任务明确拒绝
 *   ⑤ 重启后仍 paused，继续后跑完
 * 须先 npm run build（打的是 dist）。
 * 桩的队列按剧本排（main / writer / research 三条道，后台记忆调用走旁路）；holdLane 把某条道的
 * 下一次应答扣住不放，用来把「暂停请求落在模型调用进行中」做成确定性的时序（waitParked 等它扣住再暂停）。
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { removeTempDir, stopChild } from './temp-dir.mjs'

const PORT = 3962
const STUB_PORT = 3963
const BASE = `http://127.0.0.1:${PORT}`
const dataDir = mkdtempSync(join(tmpdir(), 'nm-readonly-smoke-'))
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

// ── 素材 ─────────────────────────────────────────────────────────────────────

const SEG1 =
  '退潮后的雾津港露出一圈黑滩涂，林岸踩着礁石往灯塔走，靴子里灌满海水。守塔人老周蹲在塔门口补渔网，头也不抬：「船在后头的水湾，涨潮前能走。」滩涂上有光闪了一下，是刀背反射的月光。老周收起渔网，吹灭了手里的油灯：「盐帮的人来得真快，跟我进塔。」'
const SEG2 =
  '两人顺着铁梯爬进灯室，林岸用断刀撬开灯座下松动的铁板，露出一道向下的石阶。老周说：「暗门，直通海蚀洞。走。」林岸最后看了一眼塔外的雾，雾里已经有人影在滩涂上散开。他跟着老周钻进暗门，身后把铁板放回原处。'
const BRIEF =
  '林岸天亮前回到雾津港，在潮汐灯塔下与守塔人老周碰头，想借他的船出港。盐帮的追踪者顺着退潮的滩涂摸过来，两人躲进灯塔，林岸在灯室里发现一条通往海蚀洞的暗门。基调冷硬克制，短句为主；埋「暗门」伏笔。'
const RECEIPT_SUMMARY = '林岸在灯塔与老周碰头，躲过盐帮追踪，从灯室暗门下到海蚀洞。'
const wordsOf = (s) => s.replace(/\s/g, '').length

/** 身份行定义在 src/main/agent/writer.ts、src/main/agent/loop.ts、src/main/director/*.ts，改了要同步这里 */
const WRITER_MARK = '你是写作子智能体'
const RESEARCH_MARK = '你是只读调查员'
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

// ── 桩：按 system 身份行路由到三条道，旁路应答后台记忆调用 ──────────────────

const queues = { main: [], writer: [], research: [] }
const seen = []
const hold = { lane: null, parked: [] }
const stub = { background: 0 }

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
    const side = SIDE.find(([mark]) => system.includes(mark))
    if (side) {
      stub.background += 1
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

/** 期望被拒：返回错误文案（通道 400）；没被拒返回空串 */
async function refusal(channel, ...args) {
  const res = await fetch(`${BASE}/api/invoke/${channel}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ args })
  })
  const body = await res.json().catch(() => ({}))
  return res.ok ? '' : String(body.error ?? '')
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
const waitPaused = (jobId, label) => waitJob(jobId, (j) => j.state === 'paused', label)
/** 等桩把某条道的应答扣住（= 模型调用进行中），再做暂停 / 继续等操作 */
async function waitParked(label) {
  for (let i = 0; ; i++) {
    if (hold.parked.length > 0) return
    if (i >= 100) throw new Error(`${label}：桩一直没扣住请求`)
    await sleep(100)
  }
}
const jobState = async (jobId) => (await invoke('job:get', jobId))?.state

const toolCards = async (bookId, jobId) =>
  (await invoke('message:list', bookId)).filter(
    (m) => m.meta?.kind === 'tool' && m.meta?.jobId === jobId
  )
const cardTitles = async (lineId) => (await invoke('card:list', lineId)).map((c) => c.title)
/** 某次请求喂给模型的 tool_result（= 工具的 data：模型只看得到它） */
const toolResults = (req) =>
  (req.messages ?? []).filter((m) => m.role === 'tool').map((m) => String(m.content))
/** 后台记忆调用的身份行不在 main / writer / research 三条道的剧本里，断言导演的请求时要排除 */
const isSide = (req) => SIDE.some(([mark]) => req.system.includes(mark))
/** 请求对应的任务原文：对话里最后一条字符串 user 消息（之前的历史消息也是字符串，不能取第一条） */
const taskOf = (req) => {
  const m = [...(req.messages ?? [])]
    .reverse()
    .find((x) => x.role === 'user' && typeof x.content === 'string')
  return m?.content ?? ''
}
const reqsOf = (lane, taskText, from = 0) =>
  seen.slice(from).filter((s) => s.lane === lane && !isSide(s) && taskOf(s).includes(taskText))

// ── SSE：只收不断，记录 job:update / job:progress 推送 ───────────────────────

const events = []
async function listenSse() {
  const ac = new AbortController()
  const res = await fetch(`${BASE}/api/events`, { signal: ac.signal })
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) return
        buf += dec.decode(value, { stream: true })
        let at = buf.indexOf('\n\n')
        while (at >= 0) {
          const chunk = buf.slice(0, at)
          buf = buf.slice(at + 2)
          for (const line of chunk.split('\n')) {
            if (!line.startsWith('data: ')) continue
            try {
              events.push(JSON.parse(line.slice(6)))
            } catch {
              /* 不是事件行 */
            }
          }
          at = buf.indexOf('\n\n')
        }
      }
    } catch {
      /* 服务停了 */
    }
  })()
  return ac
}
const pushedStates = (jobId) =>
  events
    .filter((e) => e.channel === 'job:update' && e.args?.[0] === jobId)
    .map((e) => e.args[1].state)
const pushedProgress = (jobId) =>
  events.filter((e) => e.channel === 'job:progress' && e.args?.[0] === jobId).map((e) => e.args[1])

// ── 服务进程 ─────────────────────────────────────────────────────────────────

const serverOut = []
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
    child.on('data', (chunk) => {
      serverOut.push(...String(chunk).split('\n'))
      to.write(chunk)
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
/** 等后台的记忆整理停下来（连续 1.2 秒没有新调用） */
async function settleBackground() {
  let last = -1
  for (let i = 0; i < 60; i++) {
    const now = stub.background
    if (now === last) {
      await sleep(1200)
      if (stub.background === now) return
    }
    last = now
    await sleep(300)
  }
}

llm.listen(STUB_PORT, '127.0.0.1')
let sse = null

try {
  await startServer()
  ok(true, '服务就绪 /api/health')
  sse = await listenSse()

  const book = await invoke('book:create', { title: '只读与暂停冒烟之书', targetWords: 120 })
  const bookId = book.id
  const lineId = book.activeLineId
  await invoke('card:save', {
    lineId,
    kind: 'custom',
    title: '码头规矩',
    readerText: '七号泊位夜不靠船。'
  })
  const baseline = await cardTitles(lineId)

  // ── ① 只读聊天 ───────────────────────────────────────────────────────────
  push(
    'main',
    call('save_card', { title: '只读试图存的卡', readerText: '不该出现' }),
    call('propose_chapter', { directionHint: '试探' }),
    call('update_book_config', { negativeWords: ['试探'] }),
    call('request_audit'),
    call('get_write_context'),
    call('spawn_subagent', { task: '查码头的势力' }),
    call('finish', { message: '只读模式下的建议：先让老周试探林岸。' })
  )
  push('research', call('list_cards'), text('调查结论：码头由盐帮把持，老周立场摇摆。'))
  const seenRo = seen.length
  const ro = await invoke('job:startChat', bookId, '帮我把码头规矩改一下', true)
  const roDone = await waitDone(ro.id, '只读聊天')
  ok(
    roDone.state === 'done' && roDone.payload.readOnly === true,
    '① 只读任务跑完，payload.readOnly=true'
  )
  ok((await cardTitles(lineId)).join() === baseline.join(), '① 设定卡一张没多（save_card 被拦）')
  ok(
    ((await invoke('book:get', bookId)).book.negativeWords ?? []).length === 0,
    '① 书配置没被改（update_book_config 被拦）'
  )
  ok(
    !(await invoke('job:list', bookId)).some((j) => j.kind === 'write' || j.kind === 'audit'),
    '① 没有排出写章 / 审计任务（propose_chapter / request_audit 被拦）'
  )
  const roCards = await toolCards(bookId, ro.id)
  const cardOf = (name) => roCards.find((c) => c.meta.tool === name)
  const INTERCEPTED = ['save_card', 'propose_chapter', 'update_book_config', 'request_audit']
  ok(
    INTERCEPTED.every(
      (n) => cardOf(n)?.meta.ok === false && cardOf(n)?.meta.summary === '已拦截（只读模式）'
    ),
    '① 写工具与意图工具各落一张「已拦截（只读模式）」卡（ok:false）'
  )
  ok(
    INTERCEPTED.every((n) => (cardOf(n)?.content ?? '').includes('只读模式：不能改动任何内容')),
    '① 拦截卡的详情就是那句说明'
  )
  ok(
    cardOf('get_write_context')?.meta.ok === true && cardOf('spawn_subagent')?.meta.ok === true,
    '① 读工具与调查员照常'
  )
  const roReqs = reqsOf('main', '帮我把码头规矩改一下', seenRo)
  const fedBack = roReqs.flatMap(toolResults)
  ok(
    fedBack.filter((t) => t.startsWith('失败：只读模式：不能改动任何内容')).length >=
      INTERCEPTED.length && fedBack.some((t) => t.includes('请作者切回「写作」后再发')),
    '① 模型看到的是 data 里的拦截说明（tool_result「失败：只读模式…」）'
  )
  ok(
    roReqs.length === 7 && roReqs.every((r) => r.system.includes('## 只读模式')),
    `① 只读任务的系统提示每轮都带「只读模式」一节（共 ${roReqs.length} 轮）`
  )
  const researchReq = seen.slice(seenRo).find((s) => s.lane === 'research')
  ok(
    Array.isArray(researchReq?.tools) &&
      !researchReq.tools.some((t) => ['save_card', 'delete_card', 'revise_chapter'].includes(t)),
    '① 调查员拿到的工具清单没有写工具'
  )

  // ── ② 写作模式不受影响 ───────────────────────────────────────────────────
  push(
    'main',
    call('save_card', { title: '写作模式存的卡' }),
    call('finish', { message: '存好了。' })
  )
  const w = await invoke('job:startChat', bookId, '帮我存一张设定卡')
  const wDone = await waitDone(w.id, '写作模式聊天')
  ok(
    wDone.state === 'done' && !wDone.payload.readOnly,
    '② 不带 readOnly 的任务 payload.readOnly 为空'
  )
  ok((await cardTitles(lineId)).includes('写作模式存的卡'), '② 写作模式里 save_card 照常落库')
  ok(
    !reqsOf('main', '帮我存一张设定卡').some((r) => r.system.includes('## 只读模式')),
    '② 写作模式的系统提示没有只读一节'
  )

  // ── ② 切开关不影响在跑任务 ───────────────────────────────────────────────
  holdLane('main')
  push(
    'main',
    call('save_card', { title: '在跑任务存的卡' }),
    call('finish', { message: '第一个任务完成了。' }),
    call('save_card', { title: '只读二试图存的卡' }),
    call('finish', { message: '第二个任务只能给建议。' })
  )
  const first = await invoke('job:startChat', bookId, '第一个任务：存一张卡')
  const second = await invoke('job:startChat', bookId, '第二个任务：也存一张卡', true)
  ok(first.state === 'running' && second.state === 'queued', '② 第二条消息在跑时排队')
  await waitParked('② 第一个任务的模型调用')
  release()
  await waitDone(first.id, '在跑任务')
  await waitDone(second.id, '后发的只读消息')
  const titlesAfterToggle = await cardTitles(lineId)
  ok(
    titlesAfterToggle.includes('在跑任务存的卡') && !titlesAfterToggle.includes('只读二试图存的卡'),
    '② 在跑的任务按它开始时的模式跑完；后发的只读消息被拦（模式随消息）'
  )

  // ── ③④ 暂停：一轮结束停下 → 不占队列 → 继续排到队尾、从停下处接着跑 ──────
  const T1 = '暂停冒烟：先查设定再说'
  holdLane('main')
  push(
    'main',
    call('list_cards'),
    call('finish', { message: '第二个任务先跑完。' }),
    call('save_card', { title: '暂停后存的卡' }),
    text('这是停下之前查过资料之后的回答。')
  )
  const p1 = await invoke('job:startChat', bookId, T1)
  await waitParked('③ 待暂停任务的模型调用')
  const pause1 = await invoke('job:pause', p1.id)
  ok(pause1.state === 'running', '③ job:pause 立即返回，任务仍是 running（手头这步没做完）')
  release()
  const paused1 = await waitPaused(p1.id, '一轮结束后停下')
  const resume1 = paused1.payload.resume
  // 聊天任务带最近 12 条对话历史：历史 + 任务 + 工具调用 + 工具结果
  ok(
    resume1?.historyLen >= 2 &&
      resume1.messages?.length === resume1.historyLen + 3 &&
      resume1.turn === 1 &&
      !resume1.pending,
    '③ 续跑状态：历史 + 任务 + 这一轮的两条、已跑 1 轮、没有执行到一半的工具'
  )
  ok(
    JSON.stringify(resume1.messages.at(-1)).includes('码头规矩') &&
      JSON.stringify(resume1.messages.at(-1)).includes('写作模式存的卡'),
    '③ 已查资料留在对话里（list_cards 的结果随续跑状态保存）'
  )
  ok(!(await cardTitles(lineId)).includes('暂停后存的卡'), '③ 停下之后没再往下做')
  ok(pushedStates(p1.id).includes('paused'), '③ paused 经 job:update 推送')
  const pausedMsgs = (await invoke('message:list', bookId)).filter(
    (m) => m.meta?.step === 'paused' && m.meta?.jobId === p1.id
  )
  ok(
    pausedMsgs.length === 1 && pausedMsgs[0].content.includes('暂停'),
    '③ 时间轴落了一张「已暂停」卡'
  )
  ok(
    (await invoke('job:list', bookId)).find((j) => j.id === p1.id)?.payload.resume === undefined &&
      (await invoke('job:listBriefs', bookId)).find((j) => j.id === p1.id)?.payload.resume ===
        undefined,
    '③ job:list / job:listBriefs 不带续跑状态（job:get 才带）'
  )
  ok((await refusal('job:pause', p1.id)).includes('已经暂停'), '③ 已暂停的任务再暂停：明确拒绝')

  // paused 不占队列：插进来的任务照常跑；继续时排到队尾
  holdLane('main')
  const p2 = await invoke('job:startChat', bookId, '暂停期间插进来的任务')
  const resumeBack = await invoke('job:resume', p1.id)
  ok(resumeBack.state === 'queued', '④ job:resume 重新排队（队列被占着时不立刻跑）')
  ok(
    (await jobState(p2.id)) === 'running' && (await jobState(p1.id)) === 'queued',
    '④ paused 不占队列：别的任务照常在跑'
  )
  await waitParked('④ 插进来的任务的模型调用')
  release()
  await waitDone(p2.id, '插进来的任务')
  const p1Done = await waitDone(p1.id, '继续后的任务')
  ok(pushedStates(p1.id).includes('queued'), '④ 继续时「排队中」经 job:update 推送')
  ok(
    (await cardTitles(lineId)).includes('暂停后存的卡'),
    '④ 继续后把停下时没做的那步做了（save_card 落库）'
  )
  ok(p1Done.payload.answer === '这是停下之前查过资料之后的回答。', '④ 继续后跑完，回复完整')
  ok(p1Done.payload.resume === undefined, '④ 跑完后续跑状态清掉')
  const reqsT1 = reqsOf('main', T1)
  const iTurn1 = reqsT1.findIndex((r) => toolResults(r).length === 0)
  const iP2 = seen.findIndex(
    (s) => s.lane === 'main' && !isSide(s) && taskOf(s).includes('暂停期间插进来的任务')
  )
  const iTurn2 = reqsT1.findIndex((r) => toolResults(r).some((t) => t.includes('码头规矩')))
  ok(
    iTurn1 >= 0 && seen.indexOf(reqsT1[iTurn1]) < iP2 && iP2 < seen.indexOf(reqsT1[iTurn2]),
    '④ 到模型的顺序：查资料 → 插进来的任务 → 继续（排到队尾）'
  )

  // ── ③ 暂停在两个工具调用之间 ─────────────────────────────────────────────
  holdLane('main')
  push(
    'main',
    {
      toolCalls: [
        call('list_cards').toolCalls[0],
        call('save_card', { title: '第二批工具存的卡' }).toolCalls[0]
      ]
    },
    text('两步都做完了。')
  )
  const p3 = await invoke('job:startChat', bookId, '暂停冒烟：一次回两个工具')
  await waitParked('③ 双工具任务的模型调用')
  await invoke('job:pause', p3.id)
  release()
  const paused3 = await waitPaused(p3.id, '工具之间停下')
  const pending3 = paused3.payload.resume?.pending
  ok(
    pending3?.remaining?.length === 1 &&
      pending3.remaining[0].name === 'save_card' &&
      pending3.results?.length === 1 &&
      !pending3.current,
    '③ 停在两个工具调用之间：第一个已执行、第二个留在 remaining'
  )
  ok(!(await cardTitles(lineId)).includes('第二批工具存的卡'), '③ 没开始的工具没执行')
  await invoke('job:resume', p3.id)
  const p3Done = await waitDone(p3.id, '双工具继续')
  ok(
    (await cardTitles(lineId)).includes('第二批工具存的卡') &&
      p3Done.payload.answer === '两步都做完了。',
    '③ 继续后补做第二个工具并跑完'
  )

  // ── ④ 取消 paused 任务 ───────────────────────────────────────────────────
  holdLane('main')
  push('main', call('list_cards'))
  const p4 = await invoke('job:startChat', bookId, '暂停冒烟：暂停后取消')
  await waitParked('④ 待取消任务的模型调用')
  await invoke('job:pause', p4.id)
  release()
  await waitPaused(p4.id, '取消前先暂停')
  const cancelled = await invoke('job:cancel', p4.id)
  ok(cancelled.state === 'cancelled', '④ paused 的任务可以取消')
  ok((await refusal('job:resume', p4.id)).includes('不在暂停状态'), '④ 取消后不能继续')
  ok((await toolCards(bookId, p4.id)).length === 1, '④ 取消后没有再执行任何工具')

  // ── ④ 不支持暂停的情况 ───────────────────────────────────────────────────
  holdLane('main')
  push(
    'main',
    call('finish', { message: '占着队列的任务' }),
    call('finish', { message: '排队中的任务' })
  )
  const blocked = await invoke('job:startChat', bookId, '占着队列的任务')
  const queued = await invoke('job:startChat', bookId, '排队中的任务')
  ok((await refusal('job:pause', queued.id)).includes('还没开始跑'), '④ 排队中的任务不能暂停')
  await waitParked('④ 占队任务的模型调用')
  release()
  await waitDone(blocked.id, '占队任务')
  await waitDone(queued.id, '排队任务')
  ok((await refusal('job:pause', queued.id)).includes('已结束'), '④ 已结束的任务不能暂停')
  ok((await refusal('job:pause', 'job-ghost')).includes('不存在'), '④ 不存在的任务')
  ok((await refusal('job:resume', 'job-ghost')).includes('不存在'), '④ 不存在的任务不能继续')

  // ── ③ 写章任务：停在写手的工具调用之间，继续后写手接着写、导演入书 ──────────
  const seenJ = seen.length
  holdLane('writer')
  push(
    'main',
    call('get_write_context'),
    call('write_chapter_draft', { brief: BRIEF, title: '灯塔夜' })
  )
  push(
    'writer',
    call('submit_draft', { text: SEG1 }),
    call('submit_draft', { text: SEG2, done: true }),
    call('finish', { summary: RECEIPT_SUMMARY })
  )
  const wj = await invoke('job:startWrite', bookId)
  await waitParked('③ 写手的模型调用')
  ok(
    wj.kind === 'write' && wj.step === 'agent' && (await invoke('job:pause', wj.id)).id === wj.id,
    '③ 写章任务的 agent 段可以暂停'
  )
  release()
  const wjPaused = await waitPaused(wj.id, '写手交了一段后停下')
  const cur = wjPaused.payload.resume?.pending?.current
  ok(
    cur?.name === 'write_chapter_draft' && cur.sub?.kind === 'write',
    '③ 停在写手的工具调用之间：write_chapter_draft 执行到一半'
  )
  ok(
    cur?.sub?.writer?.session.content === SEG1 &&
      cur.sub.loop.messages?.length === 3 &&
      cur.sub.loop.turn === 1,
    '③ 写手已收的第一段与它自己的对话都保存了'
  )
  ok((await invoke('book:get', bookId)).chapters.length === 0, '③ 还没入书')
  const wjCards = await toolCards(bookId, wj.id)
  const dispatchCards = (cards) =>
    cards.filter((c) => c.meta.tool === 'write_chapter_draft' && typeof c.meta.brief === 'string')
  ok(
    dispatchCards(wjCards).length === 1 &&
      wjCards.find((c) => c.meta.tool === 'submit_draft')?.meta.words === wordsOf(SEG1),
    '③ 派写手卡只有一张（带简报），写手交稿卡带累计字数'
  )
  ok(wjPaused.payload.progress == null, '③ 暂停时进度条收起')
  push('main', call('commit_chapter'), call('finish', { message: '写完了。' }))
  const wjSeen = seen.length
  await invoke('job:resume', wj.id)
  const wjDone = await waitDone(wj.id, '写章继续')
  const wjBook = await invoke('book:get', bookId)
  ok(wjDone.state === 'done' && wjDone.chapterId, '③ 继续后写章任务跑完并入书')
  ok(
    wjBook.chapters.length === 1 && wjBook.chapters[0].title === '灯塔夜',
    '③ 入书的是继续后写手交完的那一章（章题用导演给的）'
  )
  const wjChapter = await invoke('chapter:get', wjDone.chapterId)
  ok(
    wjChapter?.content === `${SEG1}\n\n${SEG2}` && wjChapter.summary === RECEIPT_SUMMARY,
    '③ 正文 = 暂停前已收的第一段 + 继续后交的第二段；纪要用回执里的'
  )
  const wjAllCards = await toolCards(bookId, wj.id)
  const handover = wjAllCards.filter(
    (c) => c.meta.tool === 'write_chapter_draft' && c.meta.brief === undefined
  )
  ok(
    dispatchCards(wjAllCards).length === 1 && handover.length === 1 && handover[0].meta.ok === true,
    '③ 继续时没有重新派写手（派写手卡仍只有一张，交稿卡一张）'
  )
  const writerReqs = seen.slice(seenJ).filter((s) => s.lane === 'writer')
  ok(
    writerReqs.length === 3 &&
      writerReqs[1].system === writerReqs[0].system &&
      toolResults(writerReqs[1]).some((t) => t.includes('已累计')),
    '③ 继续时写手沿用自己的提示与对话（第二段那轮的请求带着第一段的交稿结果）'
  )
  ok(
    pushedProgress(wj.id).some((p) => p && p.chars === wordsOf(SEG1)),
    '③ 继续后进度从已收的字数接着报'
  )
  ok(wjDone.payload.resume === undefined, '③ 跑完后续跑状态清掉')
  const mainAfterResume = seen.slice(wjSeen).filter((s) => s.lane === 'main' && !isSide(s))
  ok(
    mainAfterResume.length === 2 &&
      mainAfterResume[0] &&
      toolResults(mainAfterResume[0]).some((t) => t.includes('灯塔夜')),
    '③ 继续后导演只多了入书与收尾两轮（派写手那一轮没有重来）'
  )
  await settleBackground()

  // ── ④ 不是 agent 循环的任务：明确拒绝 ─────────────────────────────────────
  for (const [label, start, args] of [
    ['审读', 'job:startReview', [wjDone.chapterId]],
    ['改章', 'job:startRevise', [wjDone.chapterId, '把结尾改冷一点']]
  ]) {
    holdLane('main')
    push('main', text('{}'))
    const j = await invoke(start, ...args)
    const why = await refusal('job:pause', j.id)
    ok(why.includes(`${label}任务`) && why.includes('停不下来'), `④ ${label}任务不能暂停：${why}`)
    await waitParked(`④ ${label}任务的模型调用`)
    await invoke('job:cancel', j.id)
    release()
  }
  await invoke('book:update', bookId, { planMode: true })
  holdLane('main')
  push('main', text('{}'))
  const plan = await invoke('job:startWrite', bookId)
  const planWhy = await refusal('job:pause', plan.id)
  ok(planWhy.includes('计划书'), `④ 出计划书这一步不能暂停：${planWhy}`)
  await waitParked('④ 计划书的模型调用')
  await invoke('job:cancel', plan.id)
  release()
  await invoke('book:update', bookId, { planMode: false })

  // ── ⑤ 重启后仍 paused，继续后跑完 ──────────────────────────────────────────
  holdLane('main')
  push(
    'main',
    call('list_cards'),
    call('save_card', { title: '重启后存的卡' }),
    text('重启后继续完成。')
  )
  const p5 = await invoke('job:startChat', bookId, '暂停冒烟：重启后继续')
  await waitParked('⑤ 待重启任务的模型调用')
  await invoke('job:pause', p5.id)
  release()
  await waitPaused(p5.id, '重启前先暂停')
  await settleBackground()
  await stopChild(server)
  server = null
  await startServer()
  const p5AfterBoot = await invoke('job:get', p5.id)
  ok(p5AfterBoot.state === 'paused' && !p5AfterBoot.error, '⑤ 重启后任务仍是 paused（没被标失败）')
  await invoke('job:resume', p5.id)
  const p5Done = await waitDone(p5.id, '重启后继续')
  ok(
    p5Done.payload.answer === '重启后继续完成。' &&
      (await cardTitles(lineId)).includes('重启后存的卡'),
    '⑤ 重启后继续：从停下处接着跑完'
  )
} catch (err) {
  failed++
  console.error(`  ✗ 冒烟中断：${err?.stack ?? err}`)
} finally {
  if (sse) sse.abort()
  if (server) await stopChild(server)
  llm.close()
  await removeTempDir(dataDir)
}

console.log(`\n[只读模式与暂停冒烟] ${passed} 通过 / ${failed} 失败`)
process.exitCode = failed ? 1 : 0
