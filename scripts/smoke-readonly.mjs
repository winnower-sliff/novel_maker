/**
 * 只读模式冒烟（API 级，自带按身份行路由的桩，端口 3963；服务端口 3962）。
 * 覆盖（规格见 DECISIONS §17 只读模式）：
 *   ① 只读聊天：写工具与意图工具被拦（卡 / 书配置不变、不排新任务），读工具与调查员照常；
 *      模型只看到拦截说明（踩坑 19：断言只查 tool_result），系统提示每轮带只读一节
 *   ② 写作模式不受影响；模式随消息走——在跑任务不因后发消息的开关改变
 * 须先 npm run build（打的是 dist）。
 * 桩的队列按剧本排（main / writer / research 三条道，后台记忆调用走旁路）；holdLane 把某条道的
 * 下一次应答扣住不放，用来把「第二条消息落在模型调用进行中」做成确定性的时序（waitParked 等它扣住）。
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
/** 等桩把某条道的应答扣住（= 模型调用进行中），再发第二条消息 */
async function waitParked(label) {
  for (let i = 0; ; i++) {
    if (hold.parked.length > 0) return
    if (i >= 100) throw new Error(`${label}：桩一直没扣住请求`)
    await sleep(100)
  }
}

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

  const book = await invoke('book:create', { title: '只读模式冒烟之书', targetWords: 120 })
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
} catch (err) {
  failed++
  console.error(`  ✗ 冒烟中断：${err?.stack ?? err}`)
} finally {
  if (server) await stopChild(server)
  llm.close()
  await removeTempDir(dataDir)
}

console.log(`\n[只读模式冒烟] ${passed} 通过 / ${failed} 失败`)
process.exitCode = failed ? 1 : 0
