/**
 * 导演直写冒烟（API 级，自带桩，端口 3976；服务端口 3975）——写作子智能体已裁撤（DECISIONS §21），
 * 正文由导演在本循环里分段写。覆盖：
 *   ① 主链路：简报过短/过长被拒 → 开写卡（meta.brief）→ 分段累计与 job:progress → done 自检退回
 *      （负向词列全部出现位置）→ revise_draft 未命中 → 改对自动复检通过 → commit_chapter {summary} 入书
 *   ② 章题规则：占位章题按「第 N 章」称呼不露占位话、commit_chapter 补定 / 占位不覆盖 / 无章题「未命名」、
 *      commit 真章题覆盖开写章题；没交 summary 的提醒、summary 越界被拒
 *   ③ 纯文本兜底：开写后导演把 ≥200 字正文直接当回复输出 → 收进草稿（不进聊天流）、推它继续
 *   ④ 退回次数用完：空段复检两次退回后放行带报告 → commit 带 major 注意
 *   ⑤ 取消：直写中取消 → 任务 cancelled、在途请求被中止、进度清空、章不入书
 *   ⑥ revise_chapter {brief} 整章重写（free 模式）：进直写态、直写工具临时进清单、
 *      本章指引随回执注入、进度相位 revise、自检过自动替换
 *   ⑦ 整章重写退回 → revise_draft → 复检过 → 自动替换（负向词）
 *   ⑧ 纯函数（直打 dist）：占位章题 / 简报长度
 * 须先 npm run build（打的是 dist）。
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { removeTempDir, stopChild } from './temp-dir.mjs'

const PORT = 3975
const STUB_PORT = 3976
const BASE = `http://127.0.0.1:${PORT}`
const dataDir = mkdtempSync(join(tmpdir(), 'nm-direct-smoke-'))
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

const GOOD_BRIEF =
  '林岸天亮前回到雾津港，在潮汐灯塔下与守塔人老周碰头，想借他的船出港。盐帮的追踪者顺着退潮的滩涂摸过来，老周关灯引他们搁浅，林岸在灯室里发现一条通往海蚀洞的暗门。结尾两人从暗门登船，灯塔在身后重新亮起。基调冷硬克制，短句为主，情绪藏在动作里；要埋「暗门」伏笔，不要直接点破老周的真实身份。'
const PARAS = [
  '潮水退到最低的时候，雾津港露出一圈黑色的滩涂，像谁把海岸的骨头摆在了外面。林岸踩着礁石往灯塔走，靴子里灌满了海水，每走一步都咕咚作响。灯塔立在防波堤的尽头，灯早就熄了，塔身上爬满藤壶，远远看去像一根泡胀的断指。',
  '守塔人老周蹲在塔门口补渔网，手指粗糙得像船缆。他没抬头，只把下巴朝海面一扬：「船在后面的水湾，涨潮前能走。你要是怕，现在回头还来得及。」林岸把断刀从怀里抽出来，插在两人之间的石缝里：「我不怕盐帮，我怕的是等。」',
  '滩涂上有光闪了一下。不是渔火，是刀背反射的月光。林岸压低身子贴着堤坝的阴影，看见三条人影正踩着淤泥往灯塔方向摸，走的是盐帮夜巡才有的三角形队形。老周把渔网一收，骂了一句：「来得真快。」然后忽然吹灭了手里的油灯。',
  '塔门在身后合上，里面是一段螺旋向上的铁梯，锈得厉害，踩上去咯咯直响。林岸扶着墙壁往上爬，指尖摸到一道刻痕，和断刀刀柄上那道一模一样。老周在他身后说：「这塔是二十年前盐帮出钱修的，修塔的人后来都沉在了泊位底下。」',
  '灯室里积着厚厚的盐霜，巨大的黄铜灯座歪在一边。林岸绕着灯座走了一圈，发现底座下方有一道缝，风正从缝里往外吹，带着海腥味。他蹲下去，用断刀撬开一块松动的铁板，里面是一段向下的石阶，黑得看不见底。',
  '「暗门。」老周的声音从背后传来，听不出惊讶，「修塔的人留的，直通海蚀洞。你以为我这盏灯是为渔船点的？」林岸没有接话，他听见塔外的脚步声已经到了门口，铁梯在最下面响了一声。',
  '两个人顺着石阶往下走，海水在脚边拍打，越走越响。石阶尽头是一个不大的洞窟，一条平底小船泊在那里，船头挂着一盏风灯。林岸先跳上船，忽然想起父亲临终前反复摩挲刀柄的样子，喉咙里一阵发紧。',
  '小船穿出洞口的时候，身后的灯塔忽然重新亮了。光柱扫过海面，照见三条人影在滩涂里陷到腰部，正徒劳地往外爬。老周摇着橹，没有回头：「灯一亮，他们就得搁浅到天亮。坐稳了，前面是外海。」'
]
const SEGS = [
  PARAS.slice(0, 3).join('\n\n'),
  PARAS.slice(3, 6).join('\n\n'),
  PARAS.slice(6).join('\n\n')
]
const DRAFT = SEGS.join('\n\n')
const DRAFT_FIXED = DRAFT.replace(/忽然/g, '')
const nonspace = (s) => s.replace(/\s/g, '').length
const SUMMARY =
  '林岸借灯塔的暗门甩掉盐帮追踪者，随老周从海蚀洞登船出港，灯塔重新亮起照见搁浅的追兵。'

const REWRITE_PARAS = [
  '灯塔重新亮起来的时候，老周站在灯室里，手还搭在闸刀上。他透过盐霜看着滩涂里那三条人影，想起二十年前也是这样一个退潮的夜里，修塔的人被绑在塔基上，海水一寸一寸漫过他们的嘴。',
  '楼下的铁梯响了。不是林岸的脚步，林岸已经从暗门走了。老周把闸刀扳回去半格，灯光暗了一瞬，又稳稳地铺在海面上。他数着来人的脚步，一共五个，比预想的多两个。',
  '「周叔。」门口的人开口，声音年轻，「帮主让我来问，船走了没有。」老周没有转身，只是把渔网往肩上一搭：「走了。你要是想去追，先问问脚底下的淤泥答不答应。」'
]
const NEW_TEXT = REWRITE_PARAS.join('\n\n')

// ── 桩：单一主队列 + 后台记忆调用旁路应答（写手道已裁撤） ─────────────────────

/** 身份行定义在 src/main/agent/loop.ts、src/main/director/*.ts，改了要同步这里 */
const SIDE = [
  [
    '你是前情梗概维护员',
    JSON.stringify({
      plot: '林岸借灯塔暗门出港。',
      foreshadowsOpen: '灯塔暗门。',
      foreshadowsResolved: '',
      relations: '林岸与老周互相利用。',
      timePlace: '退潮夜，外海。'
    })
  ],
  ['你是章纪要维护员', JSON.stringify({ summary: '【改稿后】林岸借灯塔的暗门脱身。' })],
  // 章后抽事件时间线：原句出自 DRAFT_FIXED（系统核对原句确在正文里才落库）
  [
    '你是全书档案维护员',
    JSON.stringify({
      events: [
        {
          type: 'place',
          characters: ['林岸', '老周'],
          place: '灯塔暗门',
          desc: '林岸随老周从灯塔暗门下到海蚀洞。',
          evidence: '林岸没有接话，他听见塔外的脚步声已经到了门口'
        }
      ]
    })
  ],
  // 已知清单补问（整章没抽到「得知」时追加的一次后台调用）：回空即可
  ['你是人物所知记录员', JSON.stringify({ learned: [] })],
  // 巩固任务（阶段三，审计出完报告后）：这套不跑审计，回空即可
  ['你是设定巩固员', JSON.stringify({ inconsistencies: [], newCards: [] })],
  // 巩固时整份重建前情梗概（阶段三）：给一份合格的（主线脉络非空、至少三段有内容）
  [
    '你是前情梗概重建员',
    JSON.stringify({
      plot: '林岸借灯塔暗门出港。',
      relations: '林岸与老周互相利用。',
      timePlace: '退潮夜，外海。'
    })
  ],
  // 巩固时刷新文风画像（阶段三）：原句出自 PARAS（系统核对原句确在近几章节选里才留这条）
  [
    '你是文风画像师',
    JSON.stringify({
      points: [{ text: '冷硬克制，情绪藏在动作里。', evidence: '他没抬头，只把下巴朝海面一扬' }]
    })
  ],
  // 审读的「风格」一节（阶段三，审读主调用之后另调一次）：这套不跑审读，回空即可
  ['你是文风审读员', JSON.stringify({ level: 'good', overall: '', findings: [], suggestions: [] })],
  // 上下文压缩（长任务）：回一份纪要即可
  ['你是会话纪要助手', JSON.stringify({ digest: '无' })]
]
const queues = { main: [] }
const seen = []
const stub = { aborted: 0 }
const hold = { lane: null, parked: [], skip: 0 }
const call = (name, args) => ({ toolCalls: [{ name, arguments: args ?? {} }] })
const text = (t) => ({ text: t })
const push = (lane, ...items) => queues[lane].push(...items)
/** 扣住主道的请求（skip = 先放行前 N 个主道请求）：等它扣住再取消 / 插话，才落在「模型调用进行中」 */
const holdLane = (skip = 0) => {
  hold.lane = 'main'
  hold.skip = skip
}
const release = () => {
  for (const p of hold.parked.splice(0)) respond(p.res, p.item)
}
const deferred = () => {
  const d = { resolve: () => {}, promise: Promise.resolve() }
  d.promise = new Promise((r) => (d.resolve = r))
  return d
}
/** 带超时的等待：计时器用完即清，否则进程收尾时要空等到点才能自然退出 */
const withTimeout = async (promise, ms, message) => {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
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
      function: { name: t.name, arguments: JSON.stringify(t.arguments) }
    }))
    send({ role: 'assistant', tool_calls: fn })
    send({}, 'tool_calls')
  } else {
    const t = item.text ?? item
    for (let i = 0; i < t.length; i += 40) send({ content: t.slice(i, i + 40) })
    send({}, 'stop')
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
    seen.push({
      system,
      messages: parsed.messages,
      maxTokens: parsed.max_tokens,
      tools: parsed.tools
    })
    let replied = false
    res.on('close', () => {
      if (!replied) stub.aborted += 1
    })
    const side = SIDE.find(([mark]) => system.includes(mark))
    if (side) {
      replied = true
      respond(res, side[1])
      return
    }
    const item = queues.main.length ? queues.main.shift() : '{}'
    if (hold.lane === 'main') {
      if (hold.skip > 0) {
        hold.skip -= 1
      } else {
        hold.lane = null
        hold.parked.push({ res, item })
        return
      }
    }
    replied = true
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

async function waitJob(jobId, pred, label, timeoutMs = 60_000) {
  const t0 = Date.now()
  for (;;) {
    const job = await invoke('job:get', jobId)
    if (job && pred(job)) return job
    if (job && (job.state === 'failed' || job.state === 'cancelled'))
      throw new Error(`${label} 失败: ${job.state} ${job.error ?? ''}`)
    if (Date.now() - t0 > timeoutMs) throw new Error(`${label} 超时`)
    await sleep(250)
  }
}
const waitDone = (jobId, label) => waitJob(jobId, (j) => j.state === 'done', label)

const isSide = (s) => SIDE.some(([mark]) => s.system.includes(mark))
const mainReqs = (from = 0) => seen.slice(from).filter((s) => !isSide(s))
const resultsOf = (reqs) =>
  reqs.flatMap((r) =>
    (r.messages ?? []).filter((m) => m.role === 'tool').map((m) => String(m.content))
  )
/** 请求里所有 user 文本（系统提示 / 收稿提示都走 user 消息） */
const userTextsOf = (reqs) =>
  reqs.flatMap((r) =>
    (r.messages ?? [])
      .filter((m) => m.role === 'user' && typeof m.content === 'string')
      .map((m) => String(m.content))
  )
const cardsOf = (jobId, rows) =>
  rows.filter((m) => m.meta?.kind === 'tool' && m.meta.jobId === jobId)
/** 等桩把主道的应答扣住（= 模型调用进行中），再发插话 / 取消 */
async function waitParked(label) {
  for (let i = 0; ; i++) {
    if (hold.parked.length > 0) return
    if (i >= 100) throw new Error(`${label}：桩一直没扣住请求`)
    await sleep(100)
  }
}

const server = spawn(process.execPath, ['dist/main/index.js'], {
  env: { ...process.env, NM_DATA_DIR: dataDir },
  stdio: 'inherit'
})
llm.listen(STUB_PORT, '127.0.0.1')

// SSE：服务起来后再连，收 job:progress（分段累计的字数）
const events = []
const sseAbort = new AbortController()
let ssePump = Promise.resolve()
const listenEvents = async () => {
  // 服务端连上先写一帧「: connected」、随后才把这条连接记进广播名单：读到第一帧才算订阅挂上
  const connected = deferred()
  ssePump = (async () => {
    try {
      const res = await fetch(`${BASE}/api/events`, { signal: sseAbort.signal })
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buf = ''
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        for (;;) {
          const at = buf.indexOf('\n\n')
          if (at < 0) break
          connected.resolve()
          for (const line of buf.slice(0, at).split('\n')) {
            if (!line.startsWith('data:')) continue
            try {
              events.push(JSON.parse(line.slice(5)))
            } catch {
              /* 不是 JSON 的帧忽略 */
            }
          }
          buf = buf.slice(at + 2)
        }
      }
    } catch {
      /* 收尾时主动断开 */
    }
  })()
  await connected.promise
}

async function killAll() {
  sseAbort.abort()
  await ssePump
  await stopChild(server)
  llm.close()
  await removeTempDir(dataDir)
}

const chapterCount = async (bookId) => (await invoke('book:get', bookId)).chapters.length
const progressOf = (jobId) =>
  events.filter((e) => e.channel === 'job:progress' && e.args?.[0] === jobId).map((e) => e.args[1])

try {
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${BASE}/api/health`)).ok) break
    } catch {
      /* 还没起来 */
    }
    if (i >= 60) throw new Error('服务 30s 未就绪')
    await sleep(500)
  }
  ok(true, '服务就绪 /api/health')
  await listenEvents()

  const book = await invoke('book:create', { title: '直写冒烟之书', targetWords: 800 })
  const lineId = book.activeLineId
  await invoke('book:update', book.id, {
    negativeWords: ['忽然'],
    redlines: ['林岸不能死'],
    styleName: '冷硬短句',
    styleSample: '短句。短句。雾很重。'
  })
  await invoke('character:save', {
    lineId,
    name: '林岸',
    role: '主角',
    state: { location: '雾津港' }
  })
  ok(true, '建书 + 负向词 + 红线 + 文风范例 + 人物')

  // ── ① 写章主链路：简报被拒 → 开写 → 分段累计 → 退回 → 改对复检 → commit {summary} 入书 ──
  const n1 = nonspace(SEGS[0])
  const n2 = n1 + nonspace(SEGS[1])
  const n3 = n2 + nonspace(SEGS[2])
  // 作者带着倾向开章（聊天里 propose_chapter）：倾向会进任务文本与入书时的章节指引
  push(
    'main',
    call('propose_chapter', { directionHint: '多写雾' }),
    call('finish', { message: '这就开写。' })
  )
  push(
    'main',
    call('get_write_context'),
    call('write_chapter_draft', { brief: '太短的简报。' }),
    call('write_chapter_draft', { brief: '长'.repeat(4100) }),
    call('write_chapter_draft', { brief: GOOD_BRIEF, title: '潮汐灯塔' }),
    call('get_character', { name: '林岸' }),
    call('submit_draft', { text: SEGS[0] }),
    call('submit_draft', { text: SEGS[1] }),
    call('submit_draft', { text: SEGS[2], done: true }),
    call('revise_draft', { find: '草稿里没有的句子', replace: 'x' }),
    call('revise_draft', { find: '忽然', replace: '' }),
    call('read_last_draft', { from: 300, maxChars: 200 }),
    call('commit_chapter', { summary: SUMMARY }),
    call('finish', { message: '第 1 章已入书。' })
  )
  const trigger = await invoke('job:startChat', book.id, '写下一章，多写雾')
  await waitDone(trigger.id, '开章对话')
  const jobA = await waitDone(
    (await invoke('job:list', book.id)).find((j) => j.kind === 'write').id,
    '写章主链路'
  )

  let detail = await invoke('book:get', book.id)
  ok(detail.chapters.length === 1, `章节入库（${detail.chapters.length} 章）`)
  const ch1 = await invoke('chapter:get', detail.chapters[0].id)
  ok(ch1.title === '潮汐灯塔' && ch1.content === DRAFT_FIXED, '正文=三段累计后去掉三处「忽然」')
  ok(ch1.summary === SUMMARY, `纪要来自 commit_chapter 的 summary（${ch1.summary}）`)
  ok(
    ch1.guide.includes(`## 写作时的设计简报\n${GOOD_BRIEF}`) &&
      ch1.guide.includes('## 作者交代\n多写雾') &&
      JSON.stringify(ch1.meta) === '{}',
    '任务简报与作者倾向种进章的章节指引（meta 不再写 brief / direction）'
  )
  ok(jobA.payload.recap?.summary === SUMMARY, 'recap.summary 同样来自 commit 的纪要')

  const rows = await invoke('message:list', book.id)
  const cardsA = cardsOf(jobA.id, rows)
  ok(
    cardsA.map((m) => m.meta.tool).join(',') ===
      'get_write_context,write_chapter_draft,write_chapter_draft,write_chapter_draft,write_chapter_draft,get_character,submit_draft,submit_draft,submit_draft,revise_draft,revise_draft,read_last_draft,commit_chapter,finish',
    `工具卡序列（${cardsA.map((m) => m.meta.tool).join(',')}）`
  )
  const [shortCard, longCard, dispatchCard, openCard] = cardsA.filter(
    (m) => m.meta.tool === 'write_chapter_draft'
  )
  const commitCard = cardsA.find((m) => m.meta.tool === 'commit_chapter')
  ok(
    shortCard?.meta?.ok === false &&
      shortCard.meta.summary === '任务简报不合格' &&
      shortCard.content.includes('太短'),
    '简报过短被拒并说明原因'
  )
  ok(longCard?.meta?.ok === false && longCard.content.includes('超过上限'), '简报超长被拒')
  ok(
    dispatchCard?.meta?.ok === true &&
      dispatchCard.meta.summary === '写《潮汐灯塔》' &&
      dispatchCard.meta.brief === `${GOOD_BRIEF.slice(0, 120)}…` &&
      dispatchCard.content === GOOD_BRIEF,
    `开写卡在动笔前就上墙：卡面露简报前 120 字，详情是全文（${dispatchCard?.meta?.summary}）`
  )
  ok(
    openCard?.meta?.ok === true &&
      openCard.meta.summary === '开写《潮汐灯塔》' &&
      openCard.content.startsWith('已开写《潮汐灯塔》（目标 800 字）。正文用 submit_draft 分段交'),
    `开写回执交代分段交稿的用法（${openCard?.meta?.summary}）`
  )
  ok(
    commitCard?.meta?.ok === true && commitCard.meta.summary === '《潮汐灯塔》已入书',
    'commit_chapter 卡带章题'
  )

  // 直写的工具卡带累计字数（开写 / 分段 / 退回 / 复检）；正文一律不进时间轴
  {
    const texts = rows.map((m) => m.content).join('\n')
    const gated = cardsA.filter((m) =>
      ['submit_draft', 'revise_draft'].includes(String(m.meta.tool))
    )
    ok(
      gated.map((m) => m.meta.words).join(',') === `${n1},${n2},${n3},${n3},${n3 - 6}`,
      `交稿 / 回改的卡带累计字数（${gated.map((m) => m.meta.words).join(',')}）`
    )
    const [seg1, , back, miss, fixed] = gated
    ok(
      seg1?.meta?.summary === '交了一段' &&
        seg1?.content ===
          `这一段 ${n1} 字，累计 ${n1} 字。正文不入聊天，定稿入书后在成品卡里看全文。`,
      '分段交稿卡说明字数、不露正文'
    )
    ok(
      back?.meta?.ok === false &&
        back?.meta?.summary === '自检退回（第 1/2 次）' &&
        back?.content ===
          '自检发现问题，退回（最多 2 次）：\n· 负向词：「忽然」是本书禁用词，共 3 处',
      '自检退回卡：只报负向词与处数，不带原句'
    )
    ok(
      miss?.meta?.ok === false &&
        miss?.meta?.summary === '改稿未命中原句' &&
        fixed?.meta?.ok === true &&
        fixed?.meta?.summary === '本章写完，自检通过' &&
        fixed?.content === `已替换 3 处，现在 ${n3 - 6} 字，复检通过。`,
      '未命中 / 改对复检通过逐张落卡，复检卡带「改了 N 处」'
    )
    ok(
      !texts.includes(SEGS[0].slice(0, 40)) &&
        !texts.includes(DRAFT_FIXED.slice(-40)) &&
        !texts.includes('然后忽然吹灭了'),
      '时间轴上没有任何正文片段（交稿 / 回改 / 读草稿的详情都不带）'
    )
  }

  // 模型看到的工具结果：分段累计 → 退回列全部出现位置 → 未命中 → 复检通过
  {
    const res = resultsOf(mainReqs())
    ok(
      res.some((t) => t.includes(`已累计 ${n1} 字`)) &&
        res.some((t) => t.includes(`已累计 ${n2} 字`)),
      '分段交稿按累计字数回报'
    )
    const back = res.find((t) => t.includes('自检退回（第 1/2 次）'))
    ok(
      !!back &&
        back.includes('共 3 处') &&
        back.includes('然后忽然吹灭了') &&
        back.includes('灯塔忽然重新亮了'),
      '自检退回：附问题与含负向词的全部原句'
    )
    ok(
      res.some((t) => t.includes('草稿里找不到「草稿里没有的句子」')),
      'revise_draft 未命中原句 → 失败'
    )
    ok(
      res.some((t) => t.includes('已替换 3 处') && t.includes('现在 commit_chapter 入书')),
      '改完复检通过并提示 commit_chapter 入书'
    )
    ok(
      res.some(
        (t) =>
          t.startsWith('已开写《潮汐灯塔》') &&
          t.includes('被退回用 revise_draft 就地改（改完自动复检）')
      ),
      '开写回执交代分段 / 自检 / 退回的用法'
    )
  }

  // read_last_draft：按区间读全文，翻页带 from 提示
  {
    const res = resultsOf(mainReqs()).find((t) => t.startsWith(DRAFT_FIXED.slice(300, 500))) ?? ''
    ok(res.includes('继续往后传 from:500'), 'read_last_draft 按 from / maxChars 读草稿')
  }

  // 进度：开写即报 0 字，每次交稿 / 改稿报累计字数，入书清空；进度同时落在任务 payload 里
  {
    const prog = progressOf(jobA.id)
    ok(
      prog.length === 6 &&
        prog[0]?.phase === 'draft' &&
        prog[0].chars === 0 &&
        prog
          .slice(1, 5)
          .map((p) => p.chars)
          .join(',') === `${n1},${n2},${n3},${n3 - 6}` &&
        prog[5] === null,
      `job:progress 累计字数（${prog.map((p) => (p ? p.chars : '收工')).join(',')}）`
    )
    ok((await invoke('job:get', jobA.id)).payload.progress === undefined, '入书后任务里不再留进度')
  }

  // ── ② 章题规则：占位按「第 N 章」称呼；commit 补定 / 占位不覆盖 / 没有章题「未命名」；真章题覆盖 ──
  /** 跑一章：导演的 title → commit 的 title / summary 参数；返回这一章的卡与章 */
  const writeTitled = async (directorTitle, commitArgs, label) => {
    const pos = (await chapterCount(book.id)) + 1
    push(
      'main',
      call('write_chapter_draft', {
        brief: GOOD_BRIEF,
        ...(directorTitle === undefined ? {} : { title: directorTitle })
      }),
      call('submit_draft', { text: DRAFT_FIXED, done: true }),
      call('commit_chapter', commitArgs),
      call('finish', { message: '入书了。' })
    )
    const job = await waitDone((await invoke('job:startWrite', book.id)).id, label)
    const cards = cardsOf(job.id, await invoke('message:list', book.id))
    const chapter = (await invoke('book:get', book.id)).chapters.at(-1)
    return { pos, job, cards, chapter }
  }

  // A：占位章题 → 开写卡与交稿卡按「第 N 章」称呼；commit_chapter 给真章题 → 入书用它
  const A = await writeTitled('未定，由你自己拟题', { summary: SUMMARY, title: '暗门' }, '占位章题')
  const dispatchA = A.cards.filter((m) => m.meta.tool === 'write_chapter_draft')[0]
  ok(
    A.cards.map((m) => `${m.meta.tool}:${m.meta.summary}`).join(',') ===
      `write_chapter_draft:写第 ${A.pos} 章,write_chapter_draft:开写第 ${A.pos} 章,submit_draft:本章写完，自检通过,commit_chapter:《暗门》已入书,finish:收工`,
    `占位章题的工具卡序列（${A.cards.map((m) => m.meta.summary).join(' / ')}）`
  )
  ok(
    dispatchA?.meta?.summary === `写第 ${A.pos} 章` &&
      dispatchA?.content === GOOD_BRIEF &&
      !JSON.stringify(A.cards).includes('未定'),
    '开写卡显示「第 N 章」，卡面与详情都不露占位话'
  )
  ok(
    A.chapter.title === '暗门' &&
      resultsOf(mainReqs()).some(
        (t) =>
          t.startsWith(`已开写第 ${A.pos} 章`) && t.includes('章题没定：commit_chapter 时给 title')
      ),
    '开写回执提醒 commit_chapter 时定题；commit 用导演给的《暗门》'
  )

  // B：commit_chapter 传的还是占位话 → 沿用开写章题并在 data 里说明
  const B = await writeTitled('潮退', { summary: SUMMARY, title: '暂定' }, '占位章题改定')
  ok(
    B.chapter.title === '潮退' &&
      resultsOf(mainReqs()).some(
        (t) => t.includes(`第 ${B.pos} 章《潮退》`) && t.includes('「暂定」是占位说法，没采用')
      ),
    'commit_chapter 传占位章题：不覆盖，沿用开写章题并说明'
  )

  // C：开写与 commit 都没给章题 → 「未命名」；没交 summary → data 提醒补
  const C = await writeTitled(undefined, {}, '没拟题')
  const cFresh = await invoke('chapter:get', C.chapter.id)
  ok(
    cFresh.title === '未命名' &&
      cFresh.summary === '' &&
      resultsOf(mainReqs()).some((t) => t.includes('章题还没有，这一章按「未命名」入书了')) &&
      resultsOf(mainReqs()).some((t) =>
        t.includes(
          '本章没交纪要：前情梗概里不会有这一章的素材，要补可用 revise_chapter 只传 summary。'
        )
      ),
    '无章题按「未命名」入书；没交 summary 时 data 提醒补纪要'
  )

  // D：commit_chapter 传真章题 → 覆盖开写时的章题
  const D = await writeTitled('潮汐灯塔二', { summary: SUMMARY, title: '雾夜行船' }, '真章题覆盖')
  ok(D.chapter.title === '雾夜行船', 'commit_chapter 真章题覆盖开写章题')

  // E：summary 越界被拒（不入书）
  push(
    'main',
    call('write_chapter_draft', { brief: GOOD_BRIEF, title: '纪要越界' }),
    call('submit_draft', { text: DRAFT_FIXED, done: true }),
    call('commit_chapter', { summary: '太短' }),
    call('commit_chapter', { summary: '长'.repeat(2001) }),
    call('commit_chapter', { summary: SUMMARY }),
    call('finish', { message: '入书了。' })
  )
  await waitDone((await invoke('job:startWrite', book.id)).id, 'summary 越界')
  ok(
    resultsOf(mainReqs()).some(
      (t) =>
        t.includes('summary 要 30–2000 字（现在是 2 字）') && t.includes('这次没有入书，修正后重发')
    ) && resultsOf(mainReqs()).some((t) => t.includes('现在是 2001 字')),
    'commit_chapter 的 summary 越界被拒（30-2000），修正后才入书'
  )

  // ── ③ 纯文本兜底：开写后导演把 ≥200 字正文直接当回复输出 → 收进草稿（不进聊天流）、推它继续 ──
  push(
    'main',
    call('write_chapter_draft', { brief: GOOD_BRIEF, title: '纯文本兜底', targetWords: 300 }),
    text(NEW_TEXT),
    call('submit_draft', { done: true }),
    call('commit_chapter', {
      summary: '纯文本兜底章的纪要：导演直接输出了整章正文，系统照常收进草稿并入书。'
    }),
    call('finish', { message: '直接给了正文。' })
  )
  const jobD = await invoke('job:startWrite', book.id)
  await waitDone(jobD.id, '纯文本兜底')
  detail = await invoke('book:get', book.id)
  ok(
    (await invoke('chapter:get', detail.chapters.at(-1).id)).content === NEW_TEXT &&
      userTextsOf(mainReqs()).some(
        (t) => t.includes('已收进草稿') && t.includes('没有进聊天时间轴')
      ),
    '纯文本 ≥200 字直接输出：收进草稿并推它继续交'
  )
  {
    const mine = (await invoke('message:list', book.id)).filter((m) => m.meta?.jobId === jobD.id)
    ok(
      mine.length > 0 && !mine.some((m) => m.content.includes(NEW_TEXT.slice(20, 60))),
      '纯文本兜底的正文没有进聊天流'
    )
    const prog = progressOf(jobD.id)
    ok(
      prog[0]?.chars === 0 && prog[1]?.chars === nonspace(NEW_TEXT) && prog.at(-1) === null,
      `纯文本兜底同样报进度（${prog.map((p) => (p ? p.chars : '收工')).join(',')}）`
    )
  }

  // ── ④ 退回次数用完：两次退回后放行带报告 → commit 带 major 注意 ──
  push(
    'main',
    call('write_chapter_draft', { brief: GOOD_BRIEF, title: '带着瑕疵入书' }),
    call('submit_draft', { text: DRAFT, done: true }),
    call('submit_draft', { text: '  ' }),
    call('submit_draft', { done: true }),
    call('commit_chapter'),
    call('finish', { message: '退回次数用完了，先这样。' })
  )
  await waitDone((await invoke('job:startWrite', book.id)).id, '退回次数用完')
  {
    const res = resultsOf(mainReqs())
    ok(
      res.some((t) => t.includes('自检退回（第 1/2 次）')) &&
        res.some((t) => t.includes('复检仍未通过，自检退回（第 2/2 次）')) &&
        res.some((t) => t.includes('退回次数已用完——由你判断是否照此入书')),
      '空段复检两次退回后放行，放行话交代由导演决定'
    )
    ok(
      res.some((t) => t.includes('注意：本章自检有 1 处 major') && t.includes('按你的判断入书了')),
      '没改完就 commit：入书结果带 major 注意'
    )
    detail = await invoke('book:get', book.id)
    ok((await invoke('chapter:get', detail.chapters.at(-1).id)).content === DRAFT, '带着瑕疵入书')
  }

  // ── ⑤ 取消：直写中取消 → 任务 cancelled、在途请求被中止、进度清空、章不入书 ──
  {
    const chapters = await chapterCount(book.id)
    // 扣住第二个主道请求（第一个 = 开写那一轮放行）：扣住时直写已开始、进度 0 已落任务
    holdLane(1)
    push('main', call('write_chapter_draft', { brief: GOOD_BRIEF, title: '被取消的章' }))
    push('main', call('submit_draft', { text: DRAFT }))
    const jobE = await invoke('job:startWrite', book.id)
    await withTimeout(waitParked('直写的模型调用'), 30_000, '请求没有到达桩')
    // 直写中：进度落在任务 payload 里（手机断线重连后以它为准补回进度条）
    {
      const mid = await invoke('job:get', jobE.id)
      ok(
        mid.state === 'running' &&
          mid.payload.progress?.phase === 'draft' &&
          mid.payload.progress.chars === 0,
        `直写中，任务里记着进度 0 字（${JSON.stringify(mid.payload.progress)}）`
      )
    }
    ok((await invoke('job:cancel', jobE.id)).state === 'cancelled', '取消后任务立即是 cancelled')
    release()
    push('main', call('finish', { message: '在的。' }))
    await waitDone((await invoke('job:startChat', book.id, '还在吗？')).id, '取消后的下一个任务')
    ok(true, '取消后串行队列照常衔接下一个任务')
    ok(
      (await invoke('job:get', jobE.id)).payload.progress === undefined,
      '取消后进度清空，不留给下一次重试'
    )
    for (let i = 0; i < 20 && stub.aborted === 0; i++) await sleep(100)
    ok(stub.aborted >= 1, `在途的模型请求被真正中止（aborted=${stub.aborted}）`)
    ok((await chapterCount(book.id)) === chapters, '取消的章没有入书')
  }

  // ── ⑥ revise_chapter {brief} 整章重写（free 模式）：进直写态、工具临时进清单、自检过自动替换 ──
  const REWRITE_BRIEF = '改成老周的视角：他站在灯室里目送林岸从暗门离开，盐帮的人随后赶到塔门口。'
  const originalWords = (await invoke('chapter:get', ch1.id)).wordCount
  const fromRw = seen.length
  push(
    'main',
    call('revise_chapter', {
      chapterId: ch1.id,
      instruction: '换成老周的视角重写这一章',
      brief: REWRITE_BRIEF
    }),
    call('submit_draft', { text: REWRITE_PARAS[0] }),
    call('submit_draft', { text: `${REWRITE_PARAS[1]}\n\n${REWRITE_PARAS[2]}`, done: true }),
    call('finish', { message: '重写好了。' })
  )
  const rwJob = await invoke('job:startChat', book.id, '第 1 章换成老周的视角重写')
  await waitDone(rwJob.id, 'brief 整章重写')
  let now = await invoke('chapter:get', ch1.id)
  ok(now.content === NEW_TEXT, '整章重写后正文替换为新稿')
  ok(now.guide === ch1.guide, '整章重写不动章节指引')
  {
    const res = resultsOf(mainReqs())
    ok(
      res.some(
        (t) =>
          t.startsWith('进入整章重写：按修改要求把《潮汐灯塔》整章重写') &&
          t.includes('交的是全章，不是只交改动处') &&
          t.includes('通过后系统自动替换进原章')
      ),
      '重写回执交代「分段交全章、done 自检过自动替换」'
    )
    ok(
      res.some((t) => t.includes('整章重写并替换') && t.includes(`现在 ${nonspace(NEW_TEXT)} 字`)),
      '替换完成的结果带新旧字数'
    )
  }
  // free 模式的直写工具是临时的：重写前没有、进入后补上
  {
    const reqs = mainReqs(fromRw)
    const names = (r) => (r.tools ?? []).map((t) => t.function?.name ?? t.name)
    ok(
      names(reqs[0]).every((n) => n !== 'submit_draft') &&
        names(reqs[1]).includes('submit_draft') &&
        names(reqs[1]).includes('revise_draft'),
      'free 模式进入整章重写后，下一轮请求的工具清单补上 submit_draft / revise_draft'
    )
  }
  // 整章重写同样对作者可见：开写卡（修改要求全文）→ 分段卡 → 重写完成的卡；进度相位是 revise
  {
    const cards = cardsOf(rwJob.id, await invoke('message:list', book.id))
    const [dispatchCard, , , doneCard] = cards
    ok(
      cards.map((m) => `${m.meta.tool}:${m.meta.summary}`).join(',') ===
        `revise_chapter:重写《潮汐灯塔》,revise_chapter:开始重写《潮汐灯塔》,submit_draft:交了一段,submit_draft:重写《潮汐灯塔》完成,finish:收工`,
      `整章重写的工具卡序列（${cards.map((m) => m.meta.summary).join(' / ')}）`
    )
    ok(
      dispatchCard?.meta?.brief === REWRITE_BRIEF && dispatchCard?.content === REWRITE_BRIEF,
      '开写卡露整章重写的修改要求'
    )
    ok(
      doneCard?.meta?.summary === `重写《潮汐灯塔》完成` &&
        String(doneCard?.content).startsWith(
          `整章重写完成：现在 ${nonspace(NEW_TEXT)} 字（原章 ${originalWords} 字）。本章纪要`
        ),
      `重写完成的卡带新旧字数与纪要去向（${doneCard?.meta?.summary}）`
    )
    const prog = progressOf(rwJob.id)
    ok(
      prog.length === 4 &&
        prog.slice(0, 3).every((p) => p?.phase === 'revise') &&
        prog.map((p) => (p ? p.chars : '收工')).join(',') ===
          `0,${nonspace(REWRITE_PARAS[0])},${nonspace(NEW_TEXT)},收工`,
      `整章重写的进度相位是 revise（${prog.map((p) => (p ? p.chars : '收工')).join(',')}）`
    )
  }

  // ── ⑦ 整章重写退回 → revise_draft → 复检过 → 自动替换（负向词）──
  // 第 1 章现在的正文是 NEW_TEXT；重写稿含「忽然」，改对后替换
  const REWRITE2 = [
    '盐帮的人涌进灯室时，林岸忽然从暗门滑了下去，铁梯在他脚下哗啦作响。老周把灯罩一扣，整座灯塔黑了下来。',
    '滩涂上的人影乱了阵脚。老周听着塔外的叫骂，慢慢把渔网收拢，忽然低声说了一句：「二十年了，这盏灯总算又为盐帮亮过一次。」'
  ].join('\n\n')
  const REWRITE2_FIXED = REWRITE2.replace(/忽然/g, '')
  push(
    'main',
    call('revise_chapter', {
      chapterId: ch1.id,
      instruction: '再改回林岸的视角，写他脱身的过程',
      brief: '写林岸从暗门脱身、老周断后熄灯的过程。'
    }),
    call('submit_draft', { text: REWRITE2, done: true }),
    call('revise_draft', { find: '忽然', replace: '' }),
    call('finish', { message: '改好了。' })
  )
  await waitDone((await invoke('job:startChat', book.id, '再改一次第 1 章')).id, '重写退回复检')
  now = await invoke('chapter:get', ch1.id)
  ok(
    now.content === REWRITE2_FIXED,
    '重写被退回 → revise_draft 改对 → 复检过 → 自动替换（负向词已清）'
  )
  ok(
    resultsOf(mainReqs()).some((t) => t.includes('已替换 2 处') && t.includes('整章重写并替换')),
    '复检放行后直接替换进原章（替换结果带「改了 N 处」）'
  )

  // ── ⑧ 纯函数（直打 dist）：占位章题 / 简报长度 ──
  // 导入前把数据目录指到临时目录，免得模块里哪个惰性调用碰到生产库
  process.env.NM_DATA_DIR = dataDir
  const ct = await import(
    pathToFileURL(join(process.cwd(), 'dist/main/agent/chapterTitle.js')).href
  )
  ok(
    [
      '',
      '未定，由你自己拟题',
      '《待定》',
      '暂定。',
      '未命名',
      '无题',
      '无',
      '第三章',
      '第 12 回',
      '题目自拟',
      '章题待定',
      '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十'
    ].every(ct.isPlaceholderTitle) &&
      !['潮汐灯塔', '吉凶未定', '无间道', '未定之天', '第三章 潮汐灯塔', '定风波'].some(
        ct.isPlaceholderTitle
      ),
    '占位章题判定：空 / 占位词 / 第 N 章 / 指令措辞 / 超 24 字算占位，吉凶未定这类真章题不算'
  )
  ok(
    ct.explicitChapterTitle('《暗门》') === '暗门' &&
      ct.explicitChapterTitle('第三章：暗门') === '暗门' &&
      ct.explicitChapterTitle('门') === '门' &&
      ['', '第三章', '《第 3 章》', '未定，由你自己拟题'].every(
        (t) => ct.explicitChapterTitle(t) === null
      ),
    'explicitChapterTitle：去书名号与序号前缀；空 / 第 N 章 / 占位措辞当没给（重写的章题不限 2-12 字）'
  )
  ok(
    ct.BRIEF_MIN === 60 &&
      ct.BRIEF_MAX === 4000 &&
      ct.briefProblem('太短的简报。')?.includes('太短') &&
      ct.briefTooLong('长'.repeat(4101))?.includes('超过上限 4000') &&
      ct.briefTooLong('x'.repeat(4000)) === null,
    '简报长度范围与提示（60-4000）'
  )

  console.log(`\n[导演直写冒烟] ${passed} 通过 / ${failed} 失败`)
} catch (err) {
  console.error('\n[导演直写冒烟] 异常:', err?.stack ?? err.message)
  failed++
} finally {
  await killAll()
}
process.exitCode = failed ? 1 : 0
