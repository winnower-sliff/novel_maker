/**
 * 智能体健壮性冒烟（API 级，自带按身份行路由的桩，端口 3959；服务端口 3958）。
 * 覆盖（2026-12-01 生产日志排查后的修复，规格见 HANDOFF「智能体健壮性修复」）：
 *   ① 「光说不练」追问不再误伤：误触「bba」后的问句、等作者拍板的报告都不追问
 *   ② 聊天里改稿不设点名闸（2026-12-01 上线当晚即误拒正常改稿，当晚撤销）：作者本轮没有祈使词、
 *      模型调 revise_chapter 照常改成功
 *   ③ 章节引用（2026-12-02 生产日志：模型传「第N章」被回「章节不存在」、白跑一轮 list_chapters）：
 *      read_chapter / revise_chapter 的 chapterId 认「第N章」「last」「章题」，超范围明确拒绝
 * 须先 npm run build（打的是 dist）。
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { removeTempDir, stopChild } from './temp-dir.mjs'

const PORT = 3958
const STUB_PORT = 3959
const BASE = `http://127.0.0.1:${PORT}`
const dataDir = mkdtempSync(join(tmpdir(), 'nm-robust-smoke-'))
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

const BRIEF =
  '林岸天亮前回到雾津港，在潮汐灯塔下与守塔人老周碰头，想借他的船出港。盐帮的追踪者顺着退潮的滩涂摸过来，两人躲进灯塔，林岸在灯室里发现一条通往海蚀洞的暗门。基调冷硬克制，短句为主；埋「暗门」伏笔。'
const PARAS = [
  '退潮后的雾津港露出一圈黑滩涂，林岸踩着礁石往灯塔走，靴子里灌满海水。守塔人老周蹲在塔门口补渔网，头也不抬：「船在后头的水湾，涨潮前能走。」',
  '滩涂上有光闪了一下，是刀背反射的月光。老周收起渔网，吹灭了手里的油灯：「盐帮的人来得真快，跟我进塔。」',
  '两人顺着铁梯爬进灯室，林岸用断刀撬开灯座下松动的铁板，露出一道向下的石阶。老周说：「暗门，直通海蚀洞。走。」'
]
const DRAFT = PARAS.join('\n\n')
const NL2 = String.fromCharCode(10, 10)
const RECEIPT_SUMMARY = '林岸在灯塔与老周碰头，躲过盐帮追踪，从灯室暗门下到海蚀洞。'

/** 身份行定义在 src/main/agent/writer.ts、src/main/director/*.ts，改了要同步这里 */
const WRITER_MARK = '你是写作子智能体'
const ARCHIVE_MARK = '你是全书档案维护员'
const SIDE = [
  [
    '你是前情梗概维护员',
    JSON.stringify({
      plot: '林岸借灯塔暗门出港。',
      relations: '林岸与老周互相利用。',
      timePlace: '退潮夜。'
    })
  ],
  ['你是章纪要维护员', JSON.stringify({ summary: '【改稿后】林岸与老周从暗门脱身。' })],
  [ARCHIVE_MARK, JSON.stringify({ events: [] })],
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

// ── 桩：按 system 身份行路由 ──────────────────────────────────────────────────

const queues = { main: [], writer: [], archive: [] }
const seen = []
const stub = { archiveCalls: 0, summaryCalls: 0 }
const call = (name, args) => ({ toolCalls: [{ name, arguments: args ?? {} }] })
const push = (lane, ...items) => queues[lane].push(...items)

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
    seen.push({ system, messages: parsed.messages, maxTokens: parsed.max_tokens })
    let item = '{}'
    const side = SIDE.find(([mark]) => system.includes(mark))
    if (side) {
      item = side[1]
      // 档案抽取可以单独排预设应答（测别称过滤用），没排就用旁路默认
      if (system.includes(ARCHIVE_MARK)) {
        stub.archiveCalls += 1
        if (queues.archive.length) item = queues.archive.shift()
      }
      if (system.includes('你是章纪要维护员')) stub.summaryCalls += 1
    } else if (system.includes(WRITER_MARK)) {
      item = queues.writer.length ? queues.writer.shift() : '{}'
    } else {
      item = queues.main.length ? queues.main.shift() : '{}'
    }
    if (item.status) {
      res.writeHead(item.status, { 'content-type': 'application/json' })
      res.end(item.body)
      return
    }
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
          arguments:
            typeof t.arguments === 'string' ? t.arguments : JSON.stringify(t.arguments ?? {})
        }
      }))
      send({ role: 'assistant', tool_calls: fn })
      send({}, item.finish ?? 'tool_calls')
    } else {
      const text = item.text ?? item
      for (let i = 0; i < text.length; i += 40) send({ content: text.slice(i, i + 40) })
      send({}, item.finish ?? 'stop')
    }
    res.write('data: [DONE]\n\n')
    res.end()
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

async function waitJob(jobId, label, timeoutMs = 60_000, expect = 'done') {
  const t0 = Date.now()
  for (;;) {
    const job = await invoke('job:get', jobId)
    if (job && ['done', 'failed', 'cancelled'].includes(job.state)) {
      if (job.state !== expect)
        throw new Error(`${label} 终态 ${job.state}（应为 ${expect}）: ${job.error ?? ''}`)
      return job
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(`${label} 超时`)
    await sleep(200)
  }
}

const isWriter = (s) => s.system.startsWith(WRITER_MARK)
const isSide = (s) => SIDE.some(([mark]) => s.system.includes(mark))
const mainReqs = (from = 0) => seen.slice(from).filter((s) => !isWriter(s) && !isSide(s))
const toolResults = (reqs) =>
  reqs.flatMap((r) =>
    (r.messages ?? []).filter((m) => m.role === 'tool').map((m) => String(m.content))
  )
const NUDGE_MARK = '（系统提示：你刚才口头承诺'

// 服务输出接过来：一边照原样透传（排障时看得见），一边留一份断言「每行日志带时间戳」
const serverOut = []
const server = spawn(process.execPath, ['dist/main/index.js'], {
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
llm.listen(STUB_PORT, '127.0.0.1')
let serverStopped = false
let dbDir = ''
let dbMod = null

/** 等后台的档案抽取 / 纪要重写停下来（连续 1 秒没有新调用） */
async function settleBackground(getCount) {
  let last = -1
  for (let i = 0; i < 60; i++) {
    const now = getCount()
    if (now === last) {
      await sleep(1000)
      if (getCount() === now) return
    }
    last = now
    await sleep(300)
  }
}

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

  const book = await invoke('book:create', { title: '健壮性冒烟之书', targetWords: 150 })
  await invoke('book:update', book.id, { redlines: ['林岸不能死'], styleName: '冷硬短句' })
  await invoke('character:save', { lineId: book.activeLineId, name: '老周', role: '守塔人' })
  await invoke('character:save', { lineId: book.activeLineId, name: '林岸', role: '主角' })

  // 先写一章（走写手队列：两段交稿 → 回执），后面的聊天改稿都拿它练
  push(
    'main',
    call('write_chapter_draft', { brief: BRIEF, title: '潮汐灯塔' }),
    call('commit_chapter'),
    call('finish', { message: '第 1 章已入书。' })
  )
  push(
    'writer',
    call('submit_draft', { text: PARAS.slice(0, 2).join('\n\n') }),
    call('submit_draft', { text: PARAS[2], done: true }),
    call('finish', { summary: RECEIPT_SUMMARY })
  )
  await waitJob((await invoke('job:startWrite', book.id)).id, '写第 1 章')
  const ch1 = (await invoke('book:get', book.id)).chapters[0]
  const fresh = await invoke('chapter:get', ch1.id)
  ok(
    fresh.content === DRAFT && fresh.summary === RECEIPT_SUMMARY,
    '第 1 章入书，正文=两段交稿、纪要来自写手回执'
  )

  // ── ① 误触「bba」→ 模型回问句 → 不追问 ──
  let from = seen.length
  push('main', { text: '你发来的「bba」我没看懂。你是想让我现在就改第 1 章吗？' })
  let job = await waitJob((await invoke('job:startChat', book.id, 'bba')).id, '误触 bba')
  let reqs = mainReqs(from)
  ok(
    reqs.length === 1 && !JSON.stringify(reqs).includes(NUDGE_MARK),
    `误触后的问句不被追问（主循环 ${reqs.length} 次调用，应为 1）`
  )
  ok(
    job.payload.answer === '你发来的「bba」我没看懂。你是想让我现在就改第 1 章吗？',
    '问句回复原样收尾'
  )

  // ── ② 等作者拍板的报告 → 不追问 ──
  const REPORT =
    '复查报告：\nA. 清掉第 1 章全部第三人称代词\nB. 只清「这xxx / 那xxx」，少量代词保留\n请你决定选哪种，我再动手。'
  from = seen.length
  push('main', { text: REPORT })
  job = await waitJob(
    (await invoke('job:startChat', book.id, '复查一下第 1 章的代词')).id,
    '复查报告'
  )
  reqs = mainReqs(from)
  ok(
    reqs.length === 1 && !JSON.stringify(reqs).includes(NUDGE_MARK),
    `报告类回复不触发追问（主循环 ${reqs.length} 次调用，应为 1）`
  )
  ok((await invoke('chapter:get', ch1.id)).content === DRAFT, '出报告后正文一字不动')

  // ── ② 条件承诺 → 不追问（2026-12-02 线上：「要的话我这就改配置」被追问后只能改口重说） ──
  const CONDITIONAL = '现在开着只读，我动不了。要的话我这就改配置，切回写作后再发一句就行。'
  from = seen.length
  push('main', { text: CONDITIONAL })
  job = await waitJob(
    (await invoke('job:startChat', book.id, '帮我把目标字数改成 2000')).id,
    '条件承诺'
  )
  reqs = mainReqs(from)
  ok(
    reqs.length === 1 && !JSON.stringify(reqs).includes(NUDGE_MARK),
    `条件承诺不触发追问（主循环 ${reqs.length} 次调用，应为 1）`
  )

  // ── ③ 没点名的改稿：作者本轮没有祈使词，模型调 revise_chapter 照常改成功 ──
  //    （点名闸 2026-12-01 上线当晚即误拒正常改稿，已撤销：关键词判不了自然语言意图）
  from = seen.length
  push(
    'main',
    call('read_chapter', { chapterId: ch1.id }),
    call('revise_chapter', {
      chapterId: ch1.id,
      instruction: '顺手把开头改顺一点',
      edits: [{ find: '靴子里灌满海水', replace: '靴子里灌满了海水' }]
    }),
    call('finish', { message: '看过了，顺手把开头一句改顺了。' })
  )
  await waitJob((await invoke('job:startChat', book.id, '第 1 章写得怎么样？')).id, '没点名的改稿')
  const EDITED_1 = DRAFT.replace('靴子里灌满海水', '靴子里灌满了海水')
  let results = toolResults(mainReqs(from))
  ok(
    results.some((t) => t.includes('局部修改 1/1 处')) &&
      !results.some((t) => t.includes('作者本轮没有要求改稿')) &&
      (await invoke('chapter:get', ch1.id)).content === EDITED_1,
    `作者本轮没有祈使词、模型调 revise_chapter：照常改成功，正文已变（${results.join(' | ').slice(0, 200)}）`
  )
  // ── ④ 再改一处 ──
  from = seen.length
  push(
    'main',
    call('revise_chapter', {
      chapterId: ch1.id,
      instruction: '开头改口语一点',
      edits: [{ find: '头也不抬', replace: '连头都没抬' }]
    }),
    call('finish', { message: '改好了。' })
  )
  await waitJob(
    (await invoke('job:startChat', book.id, '把第 1 章开头改得口语一点')).id,
    '再改一处'
  )
  const EDITED_2 = EDITED_1.replace('头也不抬', '连头都没抬')
  ok((await invoke('chapter:get', ch1.id)).content === EDITED_2, '再改一处：正文已替换')

  // ── ⑦ 改章题：revise_chapter 只带 title 纯改名，正文 / 纪要 / 字数不动；无效章题被拒；同名没变化 ──
  const summaryBeforeRename = (await invoke('chapter:get', ch1.id)).summary
  const wordsBeforeRename = (await invoke('chapter:get', ch1.id)).wordCount
  from = seen.length
  push(
    'main',
    call('revise_chapter', {
      chapterId: ch1.id,
      instruction: '把第 1 章改名',
      title: '潮汐灯塔·上'
    }),
    call('finish', { message: '已把第 1 章改名为《潮汐灯塔·上》。' })
  )
  await waitJob((await invoke('job:startChat', book.id, '把第 1 章改名成潮汐灯塔·上')).id, '改章题')
  const renamed = await invoke('chapter:get', ch1.id)
  ok(renamed.title === '潮汐灯塔·上', `纯改章题：title 已变（${renamed.title}）`)
  ok(renamed.content === EDITED_2, '纯改章题：正文逐字不变')
  ok(renamed.summary === summaryBeforeRename, '纯改章题：纪要不变')
  ok(renamed.wordCount === wordsBeforeRename, '纯改章题：字数不变')
  results = toolResults(mainReqs(from))
  ok(
    results.some((t) => t.includes('已改名')),
    `改章题工具卡带「已改名」（${results.join(' | ').slice(0, 200)}）`
  )

  // 无效章题（占位话）被拒、章题不变
  from = seen.length
  push(
    'main',
    call('revise_chapter', { chapterId: ch1.id, instruction: '把章题改成未定', title: '未定' }),
    call('finish', { message: '这个章题不算数。' })
  )
  await waitJob((await invoke('job:startChat', book.id, '把第 1 章章题改成未定')).id, '无效章题')
  results = toolResults(mainReqs(from))
  ok(
    results.some((t) => t.includes('章题不能用')) &&
      (await invoke('chapter:get', ch1.id)).title === '潮汐灯塔·上',
    `无效章题被拒、章题不变（${results.join(' | ').slice(0, 200)}）`
  )

  // 同名章题：ok「章题没变」，不留痕
  from = seen.length
  push(
    'main',
    call('revise_chapter', { chapterId: ch1.id, instruction: '章题不用改', title: '潮汐灯塔·上' }),
    call('finish', { message: '章题本来就是这个。' })
  )
  await waitJob(
    (await invoke('job:startChat', book.id, '把第 1 章章题改成潮汐灯塔·上')).id,
    '同名章题'
  )
  results = toolResults(mainReqs(from))
  ok(
    results.some((t) => t.includes('本来就叫这个名')) &&
      (await invoke('chapter:get', ch1.id)).title === '潮汐灯塔·上',
    `同名章题：ok 且「章题没变」（${results.join(' | ').slice(0, 200)}）`
  )

  // ── ⑦ 章节引用：chapterId 认「第N章」「last」「章题」，不再逼模型先 list_chapters 拿 id ──
  // 书只有 1 章：「第 1 章」「last」、章题都指它；超范围的序号明确拒绝，不落到别的章
  from = seen.length
  push(
    'main',
    call('revise_chapter', {
      chapterId: '第 1 章',
      instruction: '把第 1 章改名',
      title: '潮汐灯塔·下'
    }),
    call('revise_chapter', {
      chapterId: 'last',
      instruction: '把最新一章改名',
      title: '潮汐灯塔·上'
    }),
    call('read_chapter', { chapterId: '潮汐灯塔·上' }),
    call('read_chapter', {}),
    call('revise_chapter', { chapterId: '第 9 章', instruction: '改第 9 章', title: '无题镇' }),
    call('finish', { message: '改好了。' })
  )
  await waitJob(
    (
      await invoke(
        'job:startChat',
        book.id,
        '把第 1 章改成潮汐灯塔·下，再把最新一章改回潮汐灯塔·上'
      )
    ).id,
    '章节引用'
  )
  const refs = [...new Set(toolResults(mainReqs(from)))]
  ok(
    refs.some((t) => t.includes('已改名：第 1 章《潮汐灯塔·上》→《潮汐灯塔·下》')),
    `revise_chapter 认「第N章」序号（${refs.find((t) => t.includes('已改名'))?.slice(0, 80)}）`
  )
  ok(
    refs.some((t) => t.includes('→《潮汐灯塔·上》')),
    `revise_chapter 认「last」（${refs.find((t) => t.includes('→《潮汐灯塔·上》'))?.slice(0, 80)}）`
  )
  // read_chapter 的结果：这一章有章节指引（入书时种下的简报）时正文前多一段【本章指引】，其后才是《章题》（N字）
  const reads = refs.filter((t) => t.startsWith('【本章指引】') || t.startsWith('《'))
  ok(
    reads.length === 1 &&
      reads[0].startsWith('【本章指引】\n## 写作时的设计简报\n') &&
      reads[0].includes('\n\n《潮汐灯塔·上》（'),
    `read_chapter 认章题、不传 = 最新一章（${reads.map((t) => t.slice(0, 24)).join(' | ')}）`
  )
  const outOfRange = refs.find((t) => t.includes('超出本线的章数'))
  ok(
    Boolean(outOfRange) &&
      !outOfRange.includes('无题镇') &&
      !refs.some((t) => t.includes('章节 第 9 章 不存在')),
    `超范围的序号明确拒绝、不落到别的章（${(outOfRange ?? '没有拒绝').slice(0, 80)}）`
  )
  ok(
    (await invoke('chapter:get', ch1.id)).title === '潮汐灯塔·上',
    '章节引用：改去改回，最终章题正确'
  )

  // ── ⑦ 工具参数：裸换行 / 内层引号被修复；截断不再无限重发 ──
  const NL = String.fromCharCode(10)
  // 裸换行：字符串里的真实换行字符（不是 \n 转义）→ 转义后照常执行
  from = seen.length
  push(
    'main',
    {
      toolCalls: [
        {
          name: 'save_card',
          arguments: `{"kind":"custom","title":"灯塔暗门","readerText":"修塔的人留下的通道，直通海蚀洞。${NL}林岸用断刀撬开的。","authorText":"留底测试卡"}`
        }
      ]
    },
    call('finish', { message: '记下了。' })
  )
  await waitJob((await invoke('job:startChat', book.id, '记一条设定：灯塔的暗门')).id, '裸换行参数')
  const savedCard = (await invoke('card:list', book.activeLineId)).find(
    (c) => c.title === '灯塔暗门'
  )
  ok(
    savedCard?.readerText === `修塔的人留下的通道，直通海蚀洞。${NL}林岸用断刀撬开的。`,
    '工具参数字符串里有裸换行：转义修复后照常执行'
  )
  // 内层引号：正文里的 ASCII 双引号没转义 → 降级为中文引号
  from = seen.length
  push('main', {
    toolCalls: [
      { name: 'finish', arguments: '{"message":"是老周。他当时说"我这就走"，然后真的走了。"}' }
    ]
  })
  job = await waitJob(
    (await invoke('job:startChat', book.id, '第 1 章开头那个人是谁？')).id,
    '内层引号参数'
  )
  ok(
    job.payload.answer === '是老周。他当时说“我这就走”，然后真的走了。' &&
      mainReqs(from).length === 1,
    '工具参数字符串里有内层双引号：降级修复后照常收尾'
  )
  // finish 被截断：取已完整的 message 前缀当最终回答，结束任务不再追问
  from = seen.length
  push('main', {
    toolCalls: [
      {
        name: 'finish',
        arguments: '{"message":"这一章我看过了：开头节奏偏慢，中段对话偏多，结尾收得急。建议'
      }
    ],
    finish: 'length'
  })
  job = await waitJob(
    (await invoke('job:startChat', book.id, '第 1 章你觉得怎么样')).id,
    'finish 被截断'
  )
  ok(
    job.payload.answer ===
      '这一章我看过了：开头节奏偏慢，中段对话偏多，结尾收得急。建议（回复被截断）' &&
      mainReqs(from).length === 1,
    `finish 被截断：取已完整的白话前缀当最终回答并结束（${job.payload.answer}）`
  )
  const saidTruncated = (await invoke('message:list', book.id)).some(
    (m) => m.meta?.jobId === job.id && m.content === job.payload.answer
  )
  ok(saidTruncated, '截断的收尾白话落进聊天时间轴')
  // 同一工具连续两次被截断：第一次提示精简 / 拆分并翻倍输出预算，第二次要求拆分、不再原样重发；两次都没执行
  from = seen.length
  push(
    'main',
    {
      toolCalls: [
        { name: 'revise_chapter', arguments: `{"chapterId":"${ch1.id}","instruction":"把开头` }
      ],
      finish: 'length'
    },
    {
      toolCalls: [
        { name: 'revise_chapter', arguments: `{"chapterId":"${ch1.id}","instruction":"把开头` }
      ],
      finish: 'length'
    },
    call('finish', { message: '参数太长发不出去，我拆开再改。' })
  )
  job = await waitJob(
    (await invoke('job:startChat', book.id, '把第 1 章开头改得口语一点')).id,
    '工具参数连续截断'
  )
  results = toolResults(mainReqs(from).slice(-1))
  reqs = mainReqs(from)
  ok(
    results[0]?.includes('输出被截断（思考过长）') && results[1]?.includes('不要再原样重发'),
    `工具参数被截断：先提示精简思考 / 拆分，连续两次后要求拆分、不再原样重发（${results.join(' | ').slice(0, 300)}）`
  )
  ok(
    reqs[1]?.maxTokens === 32768 && reqs[0]?.maxTokens === 16384,
    `截断后下一轮输出预算翻倍（${reqs[0]?.maxTokens} → ${reqs[1]?.maxTokens}）`
  )
  ok((await invoke('chapter:get', ch1.id)).content === EDITED_2, '被截断的改稿参数不执行，正文不动')
  // 调查员的 finish 同理：回执被截断时取已完整的结论前缀带回，不让调查员重发
  from = seen.length
  push(
    'main',
    call('spawn_subagent', { task: '查第 1 章开头写了什么' }),
    {
      toolCalls: [
        { name: 'finish', arguments: '{"message":"第 1 章开头：林岸踩着礁石往灯塔走，守塔人老周' }
      ],
      finish: 'length'
    },
    call('finish', { message: '查完了。' })
  )
  await waitJob(
    (await invoke('job:startChat', book.id, '第 1 章开头写了什么')).id,
    '调查员回执被截断'
  )
  const researchReqs = seen.slice(from).filter((s) => s.system.startsWith('你是只读调查员'))
  const spawnResult = toolResults(mainReqs(from).slice(-1)).find((t) => t.includes('第 1 章开头'))
  ok(
    researchReqs.length === 1 &&
      (spawnResult ?? '').includes('林岸踩着礁石往灯塔走，守塔人老周（回复被截断）'),
    `调查员的 finish 被截断：带回已完整的结论前缀并注明（${spawnResult}）`
  )

  // ── ⑧ 写手：被退回后 revise_draft 自动复检；空段提交直接复检 ──
  const PARAS2 = [
    '盐帮的人摸进灯塔时，林岸忽然吹灭了手里的灯。老周把渔网往铁梯上一搭，低声说：「别出声。」',
    '脚步声在铁梯上停了停，又往下去了。两人等了半炷香，忽然听见塔门外有船桨划水的声音。老周先钻出暗门，林岸断后。',
    '海蚀洞里的平底船还泊在原处。老周解缆，林岸撑篙，小船悄悄出了洞口。身后的灯塔黑着，像什么都没发生过。'
  ]
  const DRAFT2 = PARAS2.join('\n\n')
  await invoke('book:update', book.id, { negativeWords: ['忽然'] })
  const BRIEF2 =
    '盐帮的人摸进灯塔，林岸与老周躲在暗门里脱身，从海蚀洞乘船离开。灯塔重新亮起，把追踪者照在滩涂上。基调冷硬克制，短句为主，情绪藏在动作里；不要写出盐帮人的名字。'
  const writerReqsSince = (at) => seen.slice(at).filter(isWriter)
  const writerResults = (at) => toolResults(writerReqsSince(at).slice(-1))
  // ① 退回 → revise_draft 改对 → 自动复检通过 → 直接 finish（不再需要 submit_draft done:true）
  from = seen.length
  push(
    'main',
    call('write_chapter_draft', { brief: BRIEF2, title: '盐帮夜巡' }),
    call('commit_chapter'),
    call('finish', { message: '第 2 章已入书。' })
  )
  push(
    'writer',
    call('submit_draft', { text: PARAS2[0] }),
    call('submit_draft', { text: PARAS2[1] }),
    call('submit_draft', { text: PARAS2[2], done: true }),
    call('revise_draft', { find: '忽然', replace: '' }),
    call('finish', { summary: '盐帮夜巡扑空，林岸与老周从海蚀洞乘船离开。' })
  )
  const wJob = await waitJob((await invoke('job:startWrite', book.id)).id, '写手自动复检')
  let wr = writerResults(from)
  ok(
    wr.some((t) => t.includes('自检退回（第 1/2 次）')) &&
      wr.some((t) => t.includes('已替换 2 处') && t.includes('复检通过，可以 finish')),
    `revise_draft 改对后自动复检通过，写手直接 finish（写手调用 ${writerReqsSince(from).length} 次）`
  )
  ok(
    writerReqsSince(from).length === 5,
    '写手 5 轮收工：交稿 3 + 改 1 + 回执 1，省掉一轮「传 done:true 复检」'
  )
  const ch2 = (await invoke('book:get', book.id)).chapters[1]
  const ch2Fresh = await invoke('chapter:get', ch2.id)
  ok(
    ch2Fresh.content === DRAFT2.replaceAll('忽然', '') &&
      ch2Fresh.summary === '盐帮夜巡扑空，林岸与老周从海蚀洞乘船离开。',
    '第 2 章正文=去掉两处「忽然」后的定稿，纪要来自写手回执（复检通过后确实交了回执）'
  )
  const wCards = (await invoke('message:list', book.id)).filter(
    (m) => m.meta?.kind === 'tool' && m.meta.jobId === wJob.id && m.meta.tool === 'revise_draft'
  )
  ok(
    wCards.length === 1 && String(wCards[0]?.content).includes('复检通过'),
    '作者看到「改了…复检通过」的写手卡'
  )
  // ② 退回 → 空段 submit_draft → 直接复检（仍不过：再次退回）→ revise_draft 改对 → 复检通过 → finish
  // 第 3 章换一段不同的正文：与第 2 章同文会被「接缝重复」拦下，就不是这条用例要测的东西了
  const DRAFT3 = [
    '天快亮时，盐帮的人忽然退出了灯塔。老周从暗门探出头看了看，招手让林岸跟上。两人沿着退潮的滩涂往西走。',
    '走过防波堤，老周忽然停住，指了指前面的水湾：「船在那儿。上了船就别回头。」林岸点头，把断刀收进怀里。',
    '平底船推开雾气出了港。老周摇橹，断刀客林岸坐在船头望着渐渐远去的灯塔。潮水开始上涨，把滩涂上的脚印一个个淹没。滩涂上有人喊了周叔一声，又低声骂他是个老手带出来的年轻外乡人。'
  ].join(NL2)
  // 第 3 章入书后的档案抽取：模型把「怎么描述」也当称呼报了，系统只记像称呼的（先等前两章的抽取跑完，别被它们吃掉）
  await settleBackground(() => stub.archiveCalls)
  push(
    'archive',
    JSON.stringify({
      events: [
        {
          type: 'event',
          characters: ['林岸', '老周'],
          place: '外海',
          desc: '林岸与老周乘船出港。',
          evidence: '平底船推开雾气出了港。'
        }
      ],
      aliases: [
        { character: '老周', alias: '周叔' },
        { character: '老周', alias: '年轻外乡人' },
        { character: '老周', alias: '老手' },
        { character: '老周', alias: '外乡人' },
        { character: '老周', alias: '这女人' },
        { character: '林岸', alias: '断刀客' }
      ]
    })
  )
  from = seen.length
  push(
    'main',
    call('write_chapter_draft', { brief: BRIEF2, title: '夜巡再探' }),
    call('commit_chapter'),
    call('finish', { message: '第 3 章已入书。' })
  )
  push(
    'writer',
    call('submit_draft', { text: DRAFT3, done: true }),
    call('submit_draft', { text: '  ' }),
    call('revise_draft', { find: '忽然', replace: '' }),
    call('finish', { summary: '盐帮再次扑空。' })
  )
  await waitJob((await invoke('job:startWrite', book.id)).id, '空段复检')
  wr = writerResults(from)
  ok(
    wr.some((t) => t.includes('复检仍未通过，自检退回（第 2/2 次）')) &&
      !wr.some((t) => t.includes('这一段是空的')) &&
      wr.some((t) => t.includes('复检通过，可以 finish')),
    `空段提交直接复检：不再回「这一段是空的」，仍不过就再次退回、改对后复检通过（${wr.map((t) => t.slice(0, 18)).join(' | ')}）`
  )
  ok(writerReqsSince(from).length === 4, '写手 4 轮收工：交稿 1 + 空段复检 1 + 改 1 + 回执 1')
  // 别称只记像称呼的（第 3 章入书后的后台抽取）
  await settleBackground(() => stub.archiveCalls)
  const roster = await invoke('character:list', book.activeLineId)
  const zhou = roster.find((c) => c.name === '老周')
  const an = roster.find((c) => c.name === '林岸')
  ok(
    JSON.stringify(zhou?.aliases) === JSON.stringify(['周叔']),
    `别称只记像称呼的：周叔记下，年轻外乡人 / 老手 / 外乡人 / 这女人 不记（实得 ${JSON.stringify(zhou?.aliases)}）`
  )
  ok(
    JSON.stringify(an?.aliases) === JSON.stringify(['断刀客']),
    `诨名照记（林岸→${JSON.stringify(an?.aliases)}）`
  )
  await invoke('book:update', book.id, { negativeWords: [] })

  // ── ⑨ 同一任务里多次改稿：只在任务结束时各重抽一次（去抖） ──
  await settleBackground(() => stub.archiveCalls + stub.summaryCalls)
  const archiveBefore = stub.archiveCalls
  const summaryBefore = stub.summaryCalls
  const EDITS = [
    { find: '黑滩涂', replace: '黑色滩涂' },
    { find: '踩着礁石', replace: '踩上礁石' },
    { find: '涨潮前能走', replace: '涨潮之前能走' }
  ]
  from = seen.length
  push(
    'main',
    call('read_chapter', { chapterId: ch1.id }),
    ...EDITS.map((e) =>
      call('revise_chapter', { chapterId: ch1.id, instruction: '再顺一顺', edits: [e] })
    ),
    call('finish', { message: '三处都改好了。' })
  )
  job = await waitJob(
    (await invoke('job:startChat', book.id, '把第 1 章再改三处：滩涂、礁石、涨潮')).id,
    '同任务多次改稿'
  )
  let after3 = await invoke('chapter:get', ch1.id)
  ok(
    after3.content ===
      EDITED_2.replace('黑滩涂', '黑色滩涂')
        .replace('踩着礁石', '踩上礁石')
        .replace('涨潮前能走', '涨潮之前能走'),
    '同一任务里三次改稿都生效'
  )
  await settleBackground(() => stub.archiveCalls + stub.summaryCalls)
  ok(
    stub.archiveCalls - archiveBefore === 1,
    `三次改稿只整章重抽一次（档案抽取 ${stub.archiveCalls - archiveBefore} 次）`
  )
  ok(
    stub.summaryCalls - summaryBefore === 1,
    `三次改稿只重写一次纪要（纪要重写 ${stub.summaryCalls - summaryBefore} 次）`
  )
  // 任务失败也要刷新：改过一次之后模型调用 400 → 任务 failed → 这一章照样重抽 / 重写一次
  await settleBackground(() => stub.archiveCalls + stub.summaryCalls)
  const archiveBefore2 = stub.archiveCalls
  const summaryBefore2 = stub.summaryCalls
  from = seen.length
  push(
    'main',
    call('revise_chapter', {
      chapterId: ch1.id,
      instruction: '改一处',
      edits: [{ find: '踩上礁石', replace: '踩着礁石' }]
    }),
    // 400 要回两次：llmOpenai 遇到 400 会去掉 stream_options 再试一次
    { status: 400, body: JSON.stringify({ error: { message: 'bad request' } }) },
    { status: 400, body: JSON.stringify({ error: { message: 'bad request' } }) }
  )
  const failing = await invoke('job:startChat', book.id, '把第 1 章的礁石那句改回去')
  await waitJob(failing.id, '改稿后模型调用失败', 60_000, 'failed')
  ok(
    (await invoke('job:get', failing.id)).state === 'failed',
    '模型调用 400：任务 failed（不重试）'
  )
  after3 = await invoke('chapter:get', ch1.id)
  ok(after3.content.includes('踩着礁石'), '失败前已生效的改稿留在章里')
  await settleBackground(() => stub.archiveCalls + stub.summaryCalls)
  ok(
    stub.archiveCalls - archiveBefore2 === 1 && stub.summaryCalls - summaryBefore2 === 1,
    `任务失败也刷新一次改过的章（档案 ${stub.archiveCalls - archiveBefore2} 次、纪要 ${stub.summaryCalls - summaryBefore2} 次）`
  )

  const EDITED_3 = EDITED_2.replace('黑滩涂', '黑色滩涂').replace('涨潮前能走', '涨潮之前能走')

  // ── ⑩ 真承诺被追问一次后，模型回「没有承诺 / 上一条是问句」→ 不追第二次 ──
  from = seen.length
  push(
    'main',
    { text: '明白了，我这就改第 1 章的开头。' },
    { text: '我没有承诺要执行任何操作，上一条其实是问句：你想让我改开头吗？' }
  )
  job = await waitJob((await invoke('job:startChat', book.id, '帮我看看第 1 章')).id, '抗议不再追')
  reqs = mainReqs(from)
  const nudges = reqs.filter((r) => JSON.stringify(r.messages).includes(NUDGE_MARK))
  ok(
    reqs.length === 2 && nudges.length === 1,
    `真承诺追问一次、抗议后不再追第二次（主循环 ${reqs.length} 次，追问 ${nudges.length} 次）`
  )
  const nudgeText = String(
    nudges[0]?.messages.filter((m) => m.role === 'user').at(-1)?.content ?? ''
  )
  ok(
    nudges.length === 1 &&
      nudgeText.includes(NUDGE_MARK) &&
      nudgeText.includes('等作者确认') &&
      !/改稿|revise_chapter/.test(nudgeText),
    `聊天里的追问提示：让模型等作者确认，不暗示可以去改稿（${nudgeText.slice(0, 60)}…）`
  )
  ok(
    job.payload.answer === '我没有承诺要执行任何操作，上一条其实是问句：你想让我改开头吗？',
    '抗议回复原样收尾'
  )
  ok((await invoke('chapter:get', ch1.id)).content === EDITED_3, '抗议后正文不动')

  // ── ⑧ 纯函数：线上实锤的几种回复 ──
  const { promiseToAct, isPromiseProtest } = await import(
    new URL('../dist/main/agent/loop.js', import.meta.url)
  )
  const noNudge = [
    '你是想让我现在就改第 3 章吗？',
    '要不要我现在就把「这xxx」清掉？',
    '需要我现在就动手吗',
    `复查报告：
A. 清掉全部代词
B. 只清「这xxx」
请你拍板。`,
    '比如现在就改结尾，会更有余味。',
    '作者说「这就改」，我理解是想让我动手。',
    '我没有说过现在就改。'
  ]
  ok(
    noNudge.every((t) => promiseToAct(t) === null),
    `问句 / 报告 / 举例 / 引号 / 否定都不算承诺（误判：${noNudge.filter((t) => promiseToAct(t) !== null).join('；')}）`
  )
  ok(
    promiseToAct('好的，我这就改第 3 章的开头。') === '这就改' &&
      promiseToAct('马上删掉第 4 章最后一段。') === '马上删',
    '真承诺照旧识别'
  )
  ok(
    isPromiseProtest('上一条是问句，我没有承诺要执行操作。') &&
      !isPromiseProtest('我这就改第 3 章。'),
    '抗议识别'
  )

  await settleBackground(() => stub.archiveCalls + stub.summaryCalls)
  await stopChild(server)
  llm.close()
  serverStopped = true

  // ── ⑪ server.log 每行带时间戳（服务输出已停，整份拿出来数） ──
  const STAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} /
  const stamped = serverOut.filter((l) => STAMP.test(l))
  const untaggedLine = serverOut.filter(
    (l) =>
      /\[(?:novel-maker|db|agent|llm|archive|recap|consolidate|search|config|backup)\]/.test(l) &&
      !STAMP.test(l)
  )
  ok(
    stamped.length > 20 &&
      untaggedLine.length === 0 &&
      serverOut.some((l) => STAMP.test(l) && l.includes('[novel-maker] 服务已启动')),
    `每行日志以 YYYY-MM-DD HH:mm:ss 开头（带戳 ${stamped.length} 行；漏戳 ${untaggedLine.length} 行${untaggedLine[0] ? `：${untaggedLine[0].slice(0, 60)}` : ''}）`
  )
  ok(
    stamped.some((l) => / \[llm\] tool .*参数 JSON/.test(l)) &&
      stamped.some((l) => / \[agent\] jobId=/.test(l)),
    '截断 / 修复 / 追问的日志也都带时间戳，排障时能对上任务表的时间'
  )

  // ── ⑨ 直调 dist 模块（另一个临时库）：v5 库升到 v6 迁移 ──
  dbDir = mkdtempSync(join(tmpdir(), 'nm-robust-smoke-db-'))
  writeFileSync(join(dbDir, 'settings.json'), JSON.stringify({ server: { port: PORT } }))
  process.env.NM_DATA_DIR = dbDir
  dbMod = await import(new URL('../dist/main/db.js', import.meta.url))
  dbMod.getDb()
  dbMod.closeDb()
  const raw = new DatabaseSync(join(dbDir, 'novel.db'))
  // 退回 v5 的 chapter_versions（只有正文、没有章题与纪要），灌入一行旧留底
  raw.exec('ALTER TABLE chapter_versions DROP COLUMN title')
  raw.exec('ALTER TABLE chapter_versions DROP COLUMN summary')
  raw.exec('PRAGMA user_version = 5')
  const now = Date.now()
  raw
    .prepare(
      'INSERT INTO books (id, title, active_line_id, draft, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)'
    )
    .run('book-v5', 'v5 老书', 'line-v5', now, now)
  raw
    .prepare('INSERT INTO lines (id, book_id, name, created_at) VALUES (?, ?, ?, ?)')
    .run('line-v5', 'book-v5', '主线', now)
  raw
    .prepare(
      'INSERT INTO chapters (id, line_id, parent_chapter_id, order_no, title, content, word_count, summary, meta, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, 4, ?, ?, ?, ?)'
    )
    .run('ch-v5', 'line-v5', '', '旧章', '旧正文。', '旧纪要。', '{}', now, now)
  raw
    .prepare(
      "INSERT INTO chapter_versions (id, chapter_id, content, reason, word_count, created_at) VALUES ('v-old', 'ch-v5', '旧正文。', '旧版原因', 4, 1)"
    )
    .run()
  raw.close()
  const snapshots = () =>
    readdirSync(dbDir).filter((f) => f.startsWith('backup-pre-migrate-')).length
  const snapBefore = snapshots()
  const db = dbMod.getDb()
  const cols = db
    .prepare('PRAGMA table_info(chapter_versions)')
    .all()
    .map((c) => c.name)
  ok(
    db.prepare('PRAGMA user_version').get().user_version === 7 &&
      ['title', 'summary'].every((c) => cols.includes(c)),
    'v5 → v7：版本号 7，chapter_versions 补 title / summary'
  )
  const oldRow = db.prepare('SELECT * FROM chapter_versions WHERE id = ?').get('v-old')
  ok(
    oldRow?.content === '旧正文。' &&
      oldRow?.reason === '旧版原因' &&
      oldRow?.word_count === 4 &&
      oldRow?.title === '' &&
      oldRow?.summary === '',
    'v5 时的留底一行不少，新列补空'
  )
  ok(snapshots() === snapBefore + 1, '升级前留了快照')
  ok(db.prepare('SELECT count(*) AS n FROM chapter_versions').get().n === 1, '升级不凭空多出留底')

  // ── ⑩ 存量别称一次性清理：只删不像称呼的，逐条留痕；纯函数口径 ──
  const archiveMod = await import(new URL('../dist/main/director/archive.js', import.meta.url))
  const dirty = [
    ['菲林', ['年轻外乡人', '外乡人', '铜级', '老手', '小菲']],
    ['梅露', ['淡青的', '小东西', '那团淡青', '胶体']],
    ['伊莉丝', ['圣女', '这女人']],
    ['柳三娘', ['船娘', '三娘', '梢婆']],
    ['周衡', ['周探长', '这女人', '那家伙']]
  ]
  const insChar = db.prepare(
    "INSERT INTO characters (id, book_id, line_id, name, aliases, created_at, updated_at) VALUES (?, 'book-v5', 'line-v5', ?, ?, 1, 1)"
  )
  for (const [name, aliases] of dirty) insChar.run(`c-${name}`, name, JSON.stringify(aliases))
  const logs = []
  const origLog = console.log
  console.log = (...args) => logs.push(args.join(' '))
  try {
    archiveMod.sweepLegacyAliases()
  } finally {
    console.log = origLog
  }
  const aliasesNow = (name) =>
    JSON.parse(
      db.prepare('SELECT aliases FROM characters WHERE id = ?').get(`c-${name}`)?.aliases ?? 'null'
    )
  ok(
    JSON.stringify(aliasesNow('菲林')) === JSON.stringify(['小菲']) &&
      JSON.stringify(aliasesNow('梅露')) === '[]' &&
      JSON.stringify(aliasesNow('伊莉丝')) === JSON.stringify(['圣女']),
    `存量别称清理：菲林→${JSON.stringify(aliasesNow('菲林'))} 梅露→${JSON.stringify(aliasesNow('梅露'))} 伊莉丝→${JSON.stringify(aliasesNow('伊莉丝'))}`
  )
  ok(
    JSON.stringify(aliasesNow('柳三娘')) === JSON.stringify(['船娘', '三娘', '梢婆']) &&
      JSON.stringify(aliasesNow('周衡')) === JSON.stringify(['周探长']),
    `像称呼的一个不动：柳三娘→${JSON.stringify(aliasesNow('柳三娘'))} 周衡→${JSON.stringify(aliasesNow('周衡'))}`
  )
  ok(
    logs.filter((l) => l.includes('清理存量别称：')).length === 11 &&
      logs.some((l) => l.includes('菲林→年轻外乡人（不像称呼')) &&
      logs.some((l) => l.includes('共删 11 个')),
    `逐条留痕（${logs.filter((l) => l.includes('清理存量别称：')).length} 条，应 11 条）`
  )
  ok(
    db.prepare("SELECT updated_at FROM characters WHERE id = 'c-菲林'").get().updated_at === 1,
    '清理别称不动人物的 updated_at'
  )
  const like = archiveMod.aliasLooksLikeCalling
  ok(
    [
      like('周叔', '周衡'),
      like('老周', '周衡'),
      like('顾先生', '顾长风'),
      like('沈师傅', '沈青梧'),
      like('后生', '裴小川'),
      like('老板娘', '柳三娘'),
      like('断刀客', '林岸'),
      like('顾某', '顾长风'),
      like('艄公', '阿大'),
      like('周探长', '周衡')
    ].every(Boolean),
    '像称呼：周叔 / 老周 / 顾先生 / 沈师傅 / 后生 / 老板娘 / 断刀客 / 顾某 / 艄公 / 周探长'
  )
  ok(
    [
      '年轻外乡人',
      '外乡人',
      '铜级',
      '老手',
      '淡青的',
      '小东西',
      '那团淡青',
      '胶体',
      '这女人',
      '某人',
      '来了',
      '团子'
    ].every((a) => !like(a, '菲林')),
    '不像称呼：泛指描述 / 指示代词 / 等级 / 带「的」/ 团子'
  )
  ok(
    like('三娘', '柳三娘') &&
      like('小菲', '菲林') &&
      !like('老手', '菲林') &&
      like('圣女', '伊莉丝'),
    '含本名的字才算「老 X / 小 X」称呼；头衔（圣女）算'
  )
} catch (err) {
  failed++
  console.error(`  ✗ 冒烟中断：${err?.stack ?? err}`)
} finally {
  if (!serverStopped) {
    await stopChild(server)
    llm.close()
  }
  // 本进程直调 dist 模块开着的 sqlite 句柄先关掉，目录才删得掉
  dbMod?.closeDb()
  await removeTempDir(dataDir)
  if (dbDir) await removeTempDir(dbDir)
}

console.log(`\n[智能体健壮性冒烟] ${passed} 通过 / ${failed} 失败`)
process.exitCode = failed ? 1 : 0
