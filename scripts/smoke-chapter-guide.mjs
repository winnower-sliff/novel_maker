/**
 * 章节指引冒烟（API 级，自带按身份行路由的桩，端口 3966；服务端口 3960）。
 * 覆盖（规格见 DECISIONS §20 章节指引）：
 *   ⓪ 静态：TOOL_LABEL 含 update_chapter_guide；入参都在 input_schema.properties 里；导演系统提示带章节指引纪律；纯函数（种子 / 追加）
 *   ① 工具：不传 chapterId 写槽（append / set / clear）；对已有章 set / append（重复段不重复追加）/ clear；set+append 同传被拒；超长被拒；只读模式被拦截
 *   ② 读：read_chapter 带【本章指引】（超长截 3000）；get_write_context 带「下一章已登记的要求」；chapter:get 带 guide
 *   ③ 入书：槽里有要求时写出的章 guide 含三段种子、槽被清空、meta 不再含 brief / direction；写手首条 user 含「## 本章指引」
 *   ④ 整章重写（revise_chapter {brief}）时写手请求含该章指引（排在修改要求之后、原章正文之前）
 *   ⑤ planMode：genChapterPlan 的输入含槽内容；批准后入书的章 guide 的「作者交代」= 计划 + 作者补充
 *   ⑥ v6 旧库升到 v7 一行不少，升级前留快照；store 的 setChapterGuide / setNextGuide 落库
 * 须先 npm run build（打的是 dist）。
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { removeTempDir, stopChild } from './temp-dir.mjs'

const PORT = 3960
const STUB_PORT = 3966
const BASE = `http://127.0.0.1:${PORT}`
const dataDir = mkdtempSync(join(tmpdir(), 'nm-chapter-guide-smoke-'))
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

// ── 素材（与 smoke-director-cache 同源：各段互不相同、不含负向词，一次交稿就能过自检）────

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
/** 整章重写交回的正文：与原章不同，好确认真的替换了 */
const DRAFT2 = `${DRAFT}\n\n船头劈开第一道涌浪的时候，林岸回头望了一眼：灯塔的光柱正缓缓扫过滩涂，像一把收不回去的刀。`
const RECEIPT_SUMMARY = '林岸借灯塔的暗门甩掉盐帮追踪者，随老周从海蚀洞登船出港。'

// ── 章节指引的素材：各带独特标记，好在种子 / 注入 / 读回里认出来 ──────────────

const DIRECTION = '老周在这一章要受伤，暗门是他故意留的'
const REQ_1 = '【提前登记一】这一章要出现盐帮的三角队形夜巡。'
const REQ_2 = '【提前登记二】结尾灯塔必须重新亮起，照见搁浅的追兵。'
const REQ_3 = '【整体替换】只留这一条：林岸不能杀死任何人。'
const REQ_4 = '【提前登记四】老周点破灯塔是盐帮出钱修的，但不点破自己的身份。'
const REQ_5 = '【改稿追加】灯室里的盐霜要写得更厚一些。'
const GUIDE_NEW = `【改定的指引】\n一、老周受伤，但不点破身份。\n二、暗门是修塔的人留的。\n三、结尾灯塔重新亮起。`
const REQ_NEXT = '【下一章要求】下一章写外海夜航，要埋「父亲临终摩挲刀柄」的伏笔。'
const REWRITE_BRIEF = '收尾更冷：删掉老周的最后一句话，让灯塔的光柱扫过空无一人的滩涂。'
const PLAN_TEXT = '# 下一章计划\n- **走向**：林岸与老周在外海夜航，船舱底下藏着一个人。'
const PLAN_FEEDBACK = '藏的人要是盐帮的卧底'
const REQ_PLAN = '【计划模式登记】这一章的主场在船上，不要上岸。'

/** 身份行定义在 src/main/agent/writer.ts、src/main/agent/loop.ts、src/main/director/*.ts，改了要同步这里 */
const WRITER_MARK = '你是写作子智能体'
const RESEARCH_MARK = '你是只读调查员'
/** 计划书那一步用导演身份行（directorPersona），只能按 user 内容认（director/steps.ts） */
const PLAN_MARK = '制定写作计划书'
const RECAP_MARK = '你是前情梗概维护员'
/** 后台记忆调用的旁路应答（前情梗概维护员另算） */
const SIDE = [
  [RECAP_MARK, JSON.stringify({ plot: '林岸借灯塔暗门出港。', timePlace: '退潮夜，外海。' })],
  ['你是章纪要维护员', JSON.stringify({ summary: '林岸与老周从暗门脱身。' })],
  ['你是全书档案维护员', JSON.stringify({ events: [] })],
  ['你是人物所知记录员', JSON.stringify({ learned: [] })],
  ['你是章纪要校对员', JSON.stringify({ fixes: [] })],
  ['你是设定巩固员', JSON.stringify({ inconsistencies: [], newCards: [] })],
  ['你是前情梗概重建员', JSON.stringify({ plot: '林岸借灯塔暗门出港。', timePlace: '退潮夜。' })],
  ['你是文风画像师', JSON.stringify({ points: [] })],
  ['你是文风审读员', JSON.stringify({ level: 'good', overall: '', findings: [], suggestions: [] })],
  ['你是会话纪要助手', JSON.stringify({ digest: '无' })]
]

// ── 桩：按 system 身份行路由到三条道，旁路应答后台记忆调用 ──────────────────

const queues = { main: [], writer: [], research: [] }
const seen = []
const planRequests = []

const call = (name, args) => ({ toolCalls: [{ name, arguments: args ?? {} }] })
const text = (t) => ({ text: t })
const push = (lane, ...items) => queues[lane].push(...items)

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
    const user = (parsed.messages ?? [])
      .filter((m) => m.role === 'user' && typeof m.content === 'string')
      .map((m) => m.content)
      .join('\n')
    const lane = laneOf(system)
    const side = SIDE.find(([mark]) => system.includes(mark))?.[0] ?? null
    seen.push({ lane, side, system, user, messages: parsed.messages, tools: parsed.tools })
    // 计划书那一步：记下输入，直接回一份计划（不吃队列）
    if (user.includes(PLAN_MARK)) {
      planRequests.push(user)
      respond(res, text(JSON.stringify({ plan: PLAN_TEXT })))
      return
    }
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
const writerReqs = (from) => seen.slice(from).filter((s) => s.lane === 'writer')
/** 某条道自 from 起的第一条请求：新章的写手首条 user = 任务简报 + 指引 */
const firstOf = (reqs) => reqs[0] ?? { user: '', system: '', tools: [] }

/** 跑一个聊天任务：main 队列排好工具调用，返回任务、它的工具卡与收尾那轮喂回模型的全部 tool_result */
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
async function startServer() {
  server = spawn(process.execPath, ['dist/main/index.js'], {
    env: { ...process.env, NM_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  for (const child of [server.stdout, server.stderr]) {
    child.on('data', (chunk) => process.stdout.write(chunk))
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

/** 写一章（导演只写简报，写手一次交稿）：经聊天委托（带倾向 → 作者交代）或 job:startWrite（计划模式） */
const WRITE_TOOLS = () => [
  call('write_chapter_draft', { brief: GOOD_BRIEF, title: '暗门' }),
  call('commit_chapter', {}),
  call('finish', { message: '写完了。' })
]
const WRITE_WRITER = () => [
  call('submit_draft', { text: DRAFT, done: true }),
  call('finish', { summary: RECEIPT_SUMMARY })
]
const chapterOf = async (bookId, nth = 0) => {
  const detail = await invoke('book:get', bookId)
  return { detail, chapter: await invoke('chapter:get', detail.chapters[nth]?.id) }
}

llm.listen(STUB_PORT, '127.0.0.1')
let dbDir = null
let dbMod = null

try {
  await startServer()
  ok(true, '服务就绪 /api/health')

  // ── ⓪ 静态：纯函数与标签 ────────────────────────────────────────────────
  const guideMod = await import(new URL('../dist/main/agent/chapterGuide.js', import.meta.url))
  ok(
    guideMod.chapterGuideSeed({ author: 'A', registered: 'R', brief: 'B' }) ===
      '## 作者交代\nA\n\n## 提前登记的要求\nR\n\n## 写作时的设计简报\nB' &&
      guideMod.chapterGuideSeed({ brief: 'B' }) === '## 写作时的设计简报\nB' &&
      guideMod.chapterGuideSeed({ registered: 'R' }) === '## 提前登记的要求\nR' &&
      guideMod.chapterGuideSeed({ author: '  ', brief: '' }) === '' &&
      guideMod
        .chapterGuideSeed({ brief: 'b'.repeat(3100) })
        .includes(`## 写作时的设计简报\n${'b'.repeat(3000)}…（截断）`) &&
      !guideMod.chapterGuideSeed({ brief: 'b'.repeat(3100) }).includes('b'.repeat(3001)),
    '⓪ 种子：三段非空才出、空段跳过、各段按上限截断（作者交代 2000 / 登记的要求 3000 / 简报 3000）'
  )
  ok(
    guideMod.appendGuide('', 'x') === 'x' &&
      guideMod.appendGuide('a', 'b') === 'a\n\nb' &&
      guideMod.appendGuide('a\n\nb', 'b') === 'duplicate' &&
      guideMod.appendGuide('a\n\nb', 'a') === 'a\n\nb\n\na' &&
      guideMod.appendGuide('y'.repeat(7999), 'bb') === 'too_long' &&
      guideMod.appendGuide('y'.repeat(7996), 'bb') === `${'y'.repeat(7996)}\n\nbb`,
    '⓪ 追加：空指引直接成段、空行分隔、只比末段、加完超 8000 拒'
  )
  /** 与 tools.ts 的 clipGuide 同一套截断 */
  const clip = (s, n = 3000) => (s.length > n ? `${s.slice(0, n)}…（截断）` : s)
  // 手机端不进 dist：直接看源码里的标签表
  const labelsSrc = readFileSync(
    new URL('../mobile/src/pages/write/labels.ts', import.meta.url),
    'utf8'
  )
  ok(
    /^\s*update_chapter_guide:\s*'章节指引',?\s*$/m.test(labelsSrc),
    '⓪ 手机端 TOOL_LABEL 含 update_chapter_guide（章节指引）'
  )

  const book = await invoke('book:create', { title: '章节指引冒烟之书', targetWords: 800 })
  const lineId = book.activeLineId
  const slotOf = async () =>
    (await invoke('book:get', book.id)).lines.find((l) => l.id === lineId)?.nextGuide

  // ── ① 工具：不传 chapterId = 下一章要求槽 ────────────────────────────────
  const fromSlot = seen.length
  const s1 = await chat(
    book.id,
    '下一章我有几个要求，先记下来',
    call('update_chapter_guide', { append: REQ_1 }),
    call('update_chapter_guide', { append: REQ_2 }),
    call('update_chapter_guide', { append: REQ_2 }),
    call('update_chapter_guide', { set: REQ_3 }),
    call('update_chapter_guide', { set: REQ_1, append: REQ_2 }),
    call('update_chapter_guide', {}),
    call('update_chapter_guide', { append: 'x'.repeat(8001) }),
    call('update_chapter_guide', { append: '   ' }),
    call('update_chapter_guide', { clear: true }),
    call('update_chapter_guide', { set: 'y'.repeat(7999) }),
    call('update_chapter_guide', { append: 'zz' }),
    call('update_chapter_guide', { set: REQ_4 })
  )
  const guideCards = s1.cards.filter((c) => c.meta.tool === 'update_chapter_guide')
  const len = (s) => `${s.length}`
  const want = [
    `下一章的章节指引已追加一段（现在 ${len(REQ_1)} 字）。当前全文：\n${REQ_1}`,
    `下一章的章节指引已追加一段（现在 ${len(`${REQ_1}\n\n${REQ_2}`)} 字）。当前全文：\n${REQ_1}\n\n${REQ_2}`,
    `下一章的章节指引末段已经是这段，没有重复追加。当前全文：\n${REQ_1}\n\n${REQ_2}`,
    `下一章的章节指引已整体替换（现在 ${len(REQ_3)} 字）。当前全文：\n${REQ_3}`,
    '失败：set / append / clear 必须恰好传一个：append=在末尾加一段（作者追加要求），set=整体替换，clear=true=清空。（这条内容没有保存，修正后重新调用）',
    '失败：set / append / clear 必须恰好传一个：append=在末尾加一段（作者追加要求），set=整体替换，clear=true=清空。（这条内容没有保存，修正后重新调用）',
    '失败：这段有 8001 字，超过上限 8000 字：只留必须照办的要求，长的话分几次 append。（这条内容没有保存，修正后重新调用）',
    '失败：内容不能是空白：写清对这一章的要求。（这条内容没有保存，修正后重新调用）',
    '下一章的章节指引已清空（现在 0 字）。当前全文：\n（空）',
    `下一章的章节指引已整体替换（现在 7999 字）。当前全文：\n${'y'.repeat(3000)}…（截断）`,
    '失败：追加后会有 8003 字，超过上限 8000 字：先 set 精简现有指引，或把这段缩短。（这条内容没有保存，修正后重新调用）',
    `下一章的章节指引已整体替换（现在 ${len(REQ_4)} 字）。当前全文：\n${REQ_4}`
  ]
  ok(
    s1.job.state === 'done' &&
      s1.results.length === want.length &&
      want.every((w, i) => s1.results[i] === w),
    `① 槽：append / 重复段不重复 / set / set+append 同传拒 / 都没传拒 / 超长拒 / 空白拒 / clear / 加完超上限拒——回给模型的 12 条结果逐条相符（实际 ${s1.results.length} 条）`
  )
  ok(
    guideCards.map((c) => `${c.meta.ok}|${c.meta.summary}`).join(' ; ') ===
      [
        'true|章节指引（下一章）：已追加一段',
        'true|章节指引（下一章）：已追加一段',
        'true|章节指引（下一章）：已有',
        'true|章节指引（下一章）：已整体替换',
        'false|章节指引没有改',
        'false|章节指引没有改',
        'false|章节指引没有改',
        'false|章节指引没有改',
        'true|章节指引（下一章）：已清空',
        'true|章节指引（下一章）：已整体替换',
        'false|章节指引没有改',
        'true|章节指引（下一章）：已整体替换'
      ].join(' ; '),
    `① 槽：工具卡标题（${guideCards.map((c) => c.meta.summary).join('；')}）`
  )
  ok(
    guideCards[0]?.content === `追加：\n${REQ_1}` &&
      guideCards[2]?.content === `末段已经是这段，没有重复追加：\n${REQ_2}` &&
      guideCards[3]?.content === `改成：\n${REQ_3}` &&
      guideCards[8]?.content === `已清空。原来的指引：\n${REQ_3}` &&
      guideCards[9]?.content === `改成：\n${'y'.repeat(1996)}`,
    '① 槽：卡片详情是改动片段（追加的那段 / 没重复的那段 / 改成的全文 / 清空前的原文），超长按 2000 截'
  )
  ok(
    (await slotOf()) === REQ_4,
    `① 槽：最后落库的是最后一次 set（${(await slotOf()).slice(0, 24)}…）`
  )

  const d0 = directorReqs(fromSlot)[0] ?? {}
  const props = toolOf(d0, 'update_chapter_guide')?.properties ?? {}
  ok(
    ['chapterId', 'set', 'append', 'clear'].every((k) => typeof props[k] === 'object') &&
      !toolOf(d0, 'update_chapter_guide')?.required?.length,
    '⓪ update_chapter_guide 的入参都在 input_schema.properties 里、没有 required（chapterId 可不传 = 写槽）'
  )
  ok(
    directorReqs(fromSlot).every(
      (r) =>
        r.system.includes('当场 update_chapter_guide（不传 chapterId）登记为下一章要求') &&
        r.system.includes('写新章先看 get_write_context 的「下一章已登记的要求」') &&
        r.system.includes('先 update_chapter_guide 的 append 进该章指引再动手') &&
        r.system.includes('read_chapter 带回的本章指引是改稿的依据')
    ),
    '⓪ 导演系统提示的工具纪律带章节指引三条（登记下一章要求 / 改稿前先 append / read_chapter 带回指引）'
  )

  // ── ③ 入书：槽里有要求 → 写出的章带三段种子，槽清空 ──────────────────────
  const fromWrite = seen.length
  push(
    'main',
    call('propose_chapter', { directionHint: DIRECTION }),
    call('finish', { message: '这就开写。' })
  )
  push('main', ...WRITE_TOOLS())
  push('writer', ...WRITE_WRITER())
  const trigger = await invoke('job:startChat', book.id, '写下一章')
  await waitDone(trigger.id, '开章对话')
  const writeJob = await waitJob(
    (await invoke('job:list', book.id)).find((j) => j.kind === 'write').id,
    (j) => j.state === 'done',
    '写第 1 章'
  )
  const { detail, chapter } = await chapterOf(book.id)
  const seed = `## 作者交代\n${DIRECTION}\n\n## 提前登记的要求\n${REQ_4}\n\n## 写作时的设计简报\n${GOOD_BRIEF}`
  ok(
    detail.chapters.length === 1 &&
      chapter.content === DRAFT &&
      chapter.title === '暗门' &&
      chapter.guide === seed,
    `③ 入书的章 guide = 作者交代 + 提前登记的要求 + 写作时的设计简报（${chapter.guide.length} 字）`
  )
  ok((await slotOf()) === '', '③ 入书后下一章要求槽被清空')
  ok(
    JSON.stringify(chapter.meta) === '{}' &&
      !('brief' in chapter.meta) &&
      !('direction' in chapter.meta),
    `③ 章行的 meta 不再写 brief / direction（${JSON.stringify(chapter.meta)}）`
  )
  const writeDirector = directorReqs(fromWrite)
  const firstWriter = firstOf(writerReqs(fromWrite))
  ok(
    firstWriter.user.includes(
      `## 任务简报（主智能体写的，按它写）\n${GOOD_BRIEF}\n\n## 本章指引（写作前定下的设计与要求，必须照办）\n${REQ_4}\n\n## 作者对本章的交代\n${DIRECTION}`
    ),
    '③ 写手的首条 user：任务简报 → 本章指引（必须照办）→ 作者交代'
  )
  ok(
    writeDirector.some(
      (r) =>
        r.user.includes(`作者给出的倾向：${DIRECTION}。`) &&
        r.user.includes(`作者提前登记的要求：${REQ_4}写这一章必须照办。`)
    ),
    '③ 导演的任务文本带「作者提前登记的要求」'
  )
  ok(writeJob.state === 'done', '③ 写章任务正常结束')

  const chapterId = chapter.id

  // ── ① 工具：对已有的章 ──────────────────────────────────────────────────
  const s2 = await chat(
    book.id,
    '这一章的指引再补一条',
    call('update_chapter_guide', { chapterId: 'last', append: REQ_5 }),
    call('update_chapter_guide', { chapterId: '第1章', append: REQ_5 }),
    call('update_chapter_guide', { chapterId: '《暗门》', set: GUIDE_NEW }),
    call('update_chapter_guide', { chapterId: '第9章', set: 'x' })
  )
  const grown = `${seed}\n\n${REQ_5}`
  ok(
    s2.results[0] ===
      `第 1 章《暗门》的章节指引已追加一段（现在 ${grown.length} 字）。当前全文：\n${clip(grown)}` &&
      s2.results[1] ===
        `第 1 章《暗门》的章节指引末段已经是这段，没有重复追加。当前全文：\n${clip(grown)}` &&
      s2.results[2] ===
        `第 1 章《暗门》的章节指引已整体替换（现在 ${GUIDE_NEW.length} 字）。当前全文：\n${GUIDE_NEW}` &&
      s2.results[3].startsWith('失败：「第9章」超出本线的章数（本线现有 1 章）'),
    '① 已有章：append / 重复段回「已有」/ set / 章序号超范围拒（回给模型的全文截 3000）'
  )
  ok(
    cardOf(s2.cards, 'update_chapter_guide', 0)?.meta.summary ===
      '章节指引（第 1 章《暗门》）：已追加一段' &&
      cardOf(s2.cards, 'update_chapter_guide', 1)?.meta.summary ===
        '章节指引（第 1 章《暗门》）：已有' &&
      cardOf(s2.cards, 'update_chapter_guide', 2)?.meta.summary ===
        '章节指引（第 1 章《暗门》）：已整体替换' &&
      cardOf(s2.cards, 'update_chapter_guide', 3)?.meta.ok === false &&
      cardOf(s2.cards, 'update_chapter_guide', 3)?.meta.summary === '章节不存在',
    '① 已有章：卡片标题带「第 1 章《暗门》」，last / 第1章 / 章题 都认得'
  )
  let after = await invoke('chapter:get', chapterId)
  ok(
    after.guide === GUIDE_NEW && after.content === DRAFT && after.summary === RECEIPT_SUMMARY,
    '① 已有章：只改指引，正文 / 纪要不动'
  )

  // ── ② 读 ────────────────────────────────────────────────────────────────
  const s3 = await chat(
    book.id,
    '我看看这一章和上下文',
    call('read_chapter', { chapterId, full: true }),
    call('update_chapter_guide', { chapterId, set: 'g'.repeat(3100) }),
    call('read_chapter', { chapterId }),
    call('update_chapter_guide', { chapterId, set: GUIDE_NEW }),
    call('get_write_context'),
    call('update_chapter_guide', { set: REQ_NEXT }),
    call('get_write_context'),
    call('update_chapter_guide', { clear: true })
  )
  const wordCount = DRAFT.replace(/\s/g, '').length
  ok(
    s3.results[0] === `【本章指引】\n${GUIDE_NEW}\n\n《暗门》（${wordCount}字）\n${DRAFT}`,
    '② read_chapter：正文前面带【本章指引】，后面照旧是《章题》（N字）+ 正文'
  )
  ok(
    s3.results[2]?.startsWith(
      `【本章指引】\n${'g'.repeat(3000)}…（截断）\n\n《暗门》（${wordCount}字）\n`
    ),
    '② read_chapter：指引超长截 3000'
  )
  ok(
    !s3.results[4].includes('## 下一章已登记的要求') &&
      s3.results[6].includes(
        `## 下一章已登记的要求（作者提前登记的，写下一章必须照办）\n${REQ_NEXT}`
      ) &&
      s3.results[6].indexOf('## 下一章已登记的要求') > s3.results[6].indexOf('## 最近章节'),
    '② get_write_context：槽空时没有这一节；登记后末尾多「下一章已登记的要求」'
  )
  after = await invoke('chapter:get', chapterId)
  ok(
    after.guide === GUIDE_NEW && (await slotOf()) === '',
    '② chapter:get 带 guide（恢复成改定的那份）；槽已清空'
  )

  // ── ④ 整章重写：写手请求带这一章的指引 ──────────────────────────────────
  const fromRewrite = seen.length
  push(
    'main',
    call('revise_chapter', { chapterId, instruction: '收尾更冷', brief: REWRITE_BRIEF }),
    call('finish', { message: '改好了。' })
  )
  push(
    'writer',
    call('submit_draft', { text: DRAFT2, done: true }),
    call('finish', { summary: '重写完成。' })
  )
  const rwJob = await invoke('job:startChat', book.id, '把这一章的收尾改冷一点')
  const rwDone = await waitDone(rwJob.id, '整章重写')
  const rewriteWriter = firstOf(writerReqs(fromRewrite))
  ok(
    rwDone.state === 'done' &&
      rewriteWriter.user.includes(
        `## 修改要求（主智能体写的）\n${REWRITE_BRIEF}\n\n## 本章指引（本章当初的设计；与上面的修改要求冲突时以修改要求为准）\n${GUIDE_NEW}\n\n## 原章正文`
      ),
    '④ 整章重写：写手请求 = 修改要求 → 本章指引（冲突时以修改要求为准）→ 原章正文'
  )
  after = await invoke('chapter:get', chapterId)
  ok(
    after.content === DRAFT2 && after.guide === GUIDE_NEW,
    '④ 整章重写后正文换了，章节指引原样保留'
  )

  // ── ① 只读模式下被拦截 ──────────────────────────────────────────────────
  const slotBefore = await slotOf()
  const roFrom = seen.length
  push(
    'main',
    call('update_chapter_guide', { append: '只读下试图登记的要求' }),
    call('update_chapter_guide', { chapterId, clear: true }),
    call('finish', { message: '只读模式下我改不了，切回写作后再说。' })
  )
  const roJob = await invoke('job:startChat', book.id, '记一下下一章的要求', true)
  const roDone = await waitDone(roJob.id, '只读聊天')
  const roCards = await toolCards(book.id, roJob.id)
  const roReqs = directorReqs(roFrom)
  const lastRo = roReqs.filter((r) => toolResults(r).length).at(-1)
  const intercepted = roCards.filter((c) => c.meta.tool === 'update_chapter_guide')
  ok(
    roDone.state === 'done' &&
      roDone.payload.readOnly === true &&
      intercepted.length === 2 &&
      intercepted.every((c) => c.meta.ok === false && c.meta.summary === '已拦截（只读模式）') &&
      (lastRo ? toolResults(lastRo) : []).filter((t) =>
        t.startsWith('失败：只读模式：不能改动任何内容')
      ).length === 2,
    '① 只读模式：update_chapter_guide（写槽 / 清章）各落一张「已拦截（只读模式）」卡，模型看到拦截说明'
  )
  ok(
    (await slotOf()) === slotBefore && (await invoke('chapter:get', chapterId)).guide === GUIDE_NEW,
    '① 只读模式：槽与章的指引都没变'
  )
  ok(
    roReqs.length > 0 &&
      roReqs.every((r) =>
        r.system.includes('当场 update_chapter_guide（不传 chapterId）登记为下一章要求')
      ),
    '⓪ 只读任务的系统提示同样带章节指引纪律（三种模式共用）'
  )

  // ── ⑤ 计划模式：计划书的输入带槽内容；批准后入书的章带「作者交代 = 计划 + 补充」──
  const bookB = await invoke('book:create', { title: '计划模式之书', targetWords: 800 })
  const lineB = bookB.activeLineId
  await invoke('book:update', bookB.id, { planMode: true })
  const sB = await chat(
    bookB.id,
    '下一章先记一条要求',
    call('update_chapter_guide', { append: REQ_PLAN })
  )
  ok(
    sB.results[0] ===
      `下一章的章节指引已追加一段（现在 ${REQ_PLAN.length} 字）。当前全文：\n${REQ_PLAN}`,
    '⑤ 另一本书的槽各自独立（下一章要求登记成功）'
  )
  const fromPlan = seen.length
  const planJob = await invoke('job:startWrite', bookB.id)
  const waiting = await waitJob(planJob.id, (j) => j.state === 'waiting_user', '计划书')
  const planReq = directorReqs(fromPlan).find((r) => r.user.includes(PLAN_MARK)) ?? { user: '' }
  ok(
    waiting.state === 'waiting_user' &&
      waiting.step === 'plan' &&
      waiting.payload.plan === PLAN_TEXT &&
      planReq.user.includes(`作者提前登记的要求（计划必须照它定）：\n${REQ_PLAN}\n`) &&
      planReq.user.indexOf('作者提前登记的要求') < planReq.user.indexOf('计划书 ≤600 字'),
    '⑤ genChapterPlan 的输入含槽内容（「作者提前登记的要求」），计划书照常出、停在待批'
  )
  push('main', ...WRITE_TOOLS())
  push('writer', ...WRITE_WRITER())
  const approved = await invoke('job:approvePlan', waiting.id, PLAN_FEEDBACK)
  await waitDone(approved.id, '按计划写')
  const { chapter: chapterB } = await chapterOf(bookB.id)
  const detailB = await invoke('book:get', bookB.id)
  ok(
    chapterB.guide.startsWith(
      `## 作者交代\n${PLAN_TEXT}；作者补充：${PLAN_FEEDBACK}\n\n## 提前登记的要求\n${REQ_PLAN}\n\n## 写作时的设计简报\n${GOOD_BRIEF}`
    ) &&
      chapterB.guide.length ===
        `## 作者交代\n${PLAN_TEXT}；作者补充：${PLAN_FEEDBACK}\n\n## 提前登记的要求\n${REQ_PLAN}\n\n## 写作时的设计简报\n${GOOD_BRIEF}`
          .length,
    '⑤ 按计划写出的章：guide 的「作者交代」= 已批准的计划 + 作者补充，其余两段照种'
  )
  ok(detailB.lines.find((l) => l.id === lineB)?.nextGuide === '', '⑤ 计划模式入书后槽同样清空')
  const planWriter = firstOf(writerReqs(fromPlan))
  ok(
    planWriter.system.includes('## 本章计划（作者已批准，按它写）') &&
      planWriter.user.includes(
        `## 本章指引（写作前定下的设计与要求，必须照办）\n${REQ_PLAN}\n\n## 交稿规则`
      ),
    '⑤ 计划模式：计划进写手的记忆简报，槽内容作为本章指引进 user'
  )

  // ── ⑥ v6 旧库升到 v7（直调 dist 模块，另一个临时库）──────────────────────
  dbDir = mkdtempSync(join(tmpdir(), 'nm-chapter-guide-smoke-db-'))
  writeFileSync(join(dbDir, 'settings.json'), JSON.stringify({ server: { port: PORT } }))
  process.env.NM_DATA_DIR = dbDir
  dbMod = await import(new URL('../dist/main/db.js', import.meta.url))
  dbMod.getDb()
  dbMod.closeDb()
  const raw = new DatabaseSync(join(dbDir, 'novel.db'))
  // 退回 v6：没有 chapters.guide 与 lines.next_guide，章行 meta 里还有旧版写的 brief / direction
  raw.exec('ALTER TABLE chapters DROP COLUMN guide')
  raw.exec('ALTER TABLE lines DROP COLUMN next_guide')
  raw.exec('PRAGMA user_version = 6')
  const now = Date.now()
  const oldMeta = JSON.stringify({
    direction: { source: 'free', text: '旧版写的走向' },
    brief: '旧版写的任务简报'
  })
  raw
    .prepare(
      'INSERT INTO books (id, title, active_line_id, draft, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)'
    )
    .run('book-v6', 'v6 老书', 'line-v6', now, now)
  raw
    .prepare('INSERT INTO lines (id, book_id, name, created_at) VALUES (?, ?, ?, ?)')
    .run('line-v6', 'book-v6', '主线', now)
  raw
    .prepare(
      'INSERT INTO chapters (id, line_id, parent_chapter_id, order_no, title, content, word_count, summary, meta, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, 4, ?, ?, ?, ?)'
    )
    .run('ch-v6', 'line-v6', '', '旧章', '旧正文。', '旧纪要。', oldMeta, now, now)
  raw.close()
  const snapshots = () =>
    readdirSync(dbDir).filter((f) => f.startsWith('backup-pre-migrate-')).length
  const snapBefore = snapshots()
  const db = dbMod.getDb()
  const chapterCols = db
    .prepare('PRAGMA table_info(chapters)')
    .all()
    .map((c) => c.name)
  const lineCols = db
    .prepare('PRAGMA table_info(lines)')
    .all()
    .map((c) => c.name)
  ok(
    db.prepare('PRAGMA user_version').get().user_version === 7 &&
      chapterCols.includes('guide') &&
      lineCols.includes('next_guide'),
    'v6 → v7：版本号 7，chapters 补 guide、lines 补 next_guide'
  )
  const oldRow = db.prepare('SELECT * FROM chapters WHERE id = ?').get('ch-v6')
  ok(
    oldRow?.content === '旧正文。' &&
      oldRow?.summary === '旧纪要。' &&
      oldRow?.title === '旧章' &&
      oldRow?.meta === oldMeta &&
      oldRow?.guide === '' &&
      db.prepare('SELECT next_guide FROM lines WHERE id = ?').get('line-v6').next_guide === '',
    'v6 时的章一行不少（meta 原样，老行不动），新列补空'
  )
  ok(snapshots() === snapBefore + 1, '升级前留了快照')
  const storeMod = await import(new URL('../dist/main/store.js', import.meta.url))
  storeMod.setChapterGuide('ch-v6', '改过的指引')
  storeMod.setNextGuide('line-v6', '下一章的要求')
  ok(
    storeMod.getChapter('ch-v6')?.guide === '改过的指引' &&
      storeMod.getChapter('ch-v6')?.meta.direction?.text === '旧版写的走向' &&
      storeMod.getLine('line-v6')?.nextGuide === '下一章的要求',
    'store：setChapterGuide / setNextGuide 落库，rowToChapter / rowToLine 读得出来（老 meta 照旧读）'
  )
  storeMod.insertChapter({
    lineId: 'line-v6',
    parentChapterId: 'ch-v6',
    title: '新章',
    content: '新正文。',
    summary: '',
    guide: '种子',
    meta: {}
  })
  ok(
    storeMod.getLine('line-v6')?.nextGuide === '' &&
      db.prepare("SELECT guide FROM chapters WHERE title = '新章'").get().guide === '种子',
    'store：insertChapter 写 guide，入书后清空本线的槽'
  )
  dbMod.closeDb()
  dbMod = null
  await removeTempDir(dbDir)
  dbDir = null
} catch (err) {
  failed++
  console.error(`  ✗ 冒烟中断：${err?.stack ?? err}`)
} finally {
  if (server) await stopChild(server)
  llm.close()
  // 本进程直调 dist 模块开着的 sqlite 句柄先关掉，目录才删得掉
  dbMod?.closeDb()
  await removeTempDir(dataDir)
  if (dbDir) await removeTempDir(dbDir)
}

console.log(`\n[章节指引冒烟] ${passed} 通过 / ${failed} 失败`)
process.exitCode = failed ? 1 : 0
