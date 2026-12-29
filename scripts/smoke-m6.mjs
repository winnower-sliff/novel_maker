/**
 * M6 冒烟（API 级·全面 agent 化）：startWrite 直通 agent 自主段（导演开写→分段直写+自检退回→入书+沉淀）
 * + 负向词硬闸（「忽然」触发退回给导演自己改）+ chat free agent（带工具调用）。写手已裁撤（DECISIONS §21）。
 * 前置：npm run build（dist 最新）。stub 由本脚本 spawn（AGENT_MODE=1，端口 3923）。
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { removeTempDir, stopChild } from './temp-dir.mjs'

const PORT = 3969
const BASE = `http://127.0.0.1:${PORT}`

let passed = 0
let failed = 0
function ok(cond, label) {
  if (cond) {
    passed += 1
    console.log(`  ✓ ${label}`)
  } else {
    failed += 1
    console.error(`  ✗ ${label}`)
  }
}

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitJob(jobId, pred, label, timeoutMs = 90_000, allowFailed = false) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    const job = await invoke('job:get', jobId)
    if (job && pred(job)) return job
    if (job && !allowFailed && (job.state === 'failed' || job.state === 'cancelled')) {
      throw new Error(`${label} 失败: ${job.state} ${job.error ?? ''}`)
    }
    await sleep(800)
  }
  throw new Error(`${label} 超时`)
}

const dataDir = mkdtempSync(join(tmpdir(), 'nm-m6-smoke-'))
writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ server: { port: PORT } }))
// 桩把每个请求体追加到这个文件：断言提示词内容用（导演系统提示、开写回执）
const dumpFile = join(dataDir, 'stub-dump.jsonl')
const dumped = () =>
  readFileSync(dumpFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))

const stub = spawn(process.execPath, ['scripts/smoke-m3-stub.mjs'], {
  env: { ...process.env, AGENT_MODE: '1', SUBAGENT: '1', STUB_DUMP: dumpFile },
  stdio: 'inherit'
})
const server = spawn(process.execPath, ['dist/main/index.js'], {
  env: { ...process.env, NM_DATA_DIR: dataDir },
  stdio: 'inherit'
})

/** 收尾：等 server 与桩真正退出，再删临时目录（它们没退出时 novel.db 删不掉） */
async function killAll() {
  await Promise.all([stopChild(server), stopChild(stub)])
  await removeTempDir(dataDir)
}

try {
  let up = false
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${BASE}/api/health`)
      if (r.ok) {
        up = true
        break
      }
    } catch {}
    await sleep(500)
  }
  ok(up, '服务就绪 /api/health')

  await invoke('settings:save', {
    provider: 'custom',
    profiles: { custom: { baseUrl: 'http://127.0.0.1:3923/v1', defaultModel: 'stub-model' } },
    apiKeys: { custom: 'stub-key' }
  })
  ok(true, '模型配置 → stub')

  const book = await invoke('book:create', { title: '冒烟之书', targetWords: 600 })
  // 负向词硬闸：直写的稿里有「忽然」，done 自检应 major → 退回 → 导演 revise_draft 改掉；文风进导演系统提示
  await invoke('book:update', book.id, { negativeWords: ['忽然'], styleName: '冷硬短句' })
  await invoke('character:save', {
    lineId: book.activeLineId,
    name: '林岸',
    role: '主角',
    state: { location: '雾津港', mood: '紧绷', goal: '查明断刀来历' }
  })
  ok(true, '建书+负向词+人物')

  // ── 写章 agent 全链路（走向卡已废除：startWrite 直通 agent）──
  let job = await invoke('job:startWrite', book.id)
  job = await waitJob(job.id, (j) => j.state === 'done', 'agent 自主写章全链路', 90_000)
  ok(job.kind === 'write' && job.payload.recap != null, '写章 job done + recap')

  // 章节入库 + 负向词已修
  const detail = await invoke('book:get', book.id)
  ok(detail.chapters.length === 1, `章节入库（${detail.chapters.length} 章）`)
  const ch = await invoke('chapter:get', detail.chapters[0].id)
  ok((ch?.title ?? '') === '雾夜登船', `章标题（${ch?.title}）`)
  ok(
    !(ch?.content ?? '').includes('忽然'),
    '负向词「忽然」被导演自己改掉（自检退回 → revise_draft）'
  )
  ok((ch?.content ?? '').length > 300, `正文字数（${ch?.content ?? ''.length}）`)

  // 前情梗概：入书后后台合并出本线唯一一行 running 梗概（合并是 fire-and-forget，直读临时库等它落库）
  {
    const db = new DatabaseSync(join(dataDir, 'novel.db'))
    const runningSql = "SELECT * FROM memories WHERE line_id = ? AND kind = 'running'"
    let row = null
    for (let i = 0; i < 40 && !row; i++) {
      row = db.prepare(runningSql).get(book.activeLineId) ?? null
      if (!row) await sleep(250)
    }
    const count = db
      .prepare(`SELECT COUNT(*) AS n FROM memories WHERE line_id = ? AND kind = 'running'`)
      .get(book.activeLineId).n
    db.close()
    ok(
      !!row &&
        row.to_order === 1 &&
        row.last_chapter_id === detail.chapters[0].id &&
        String(row.content).includes('林岸雾夜藏身'),
      '入书后生成一行前情梗概（覆盖到第 1 章）'
    )
    ok(count === 1, `running 梗概只有一行（${count}）`)

    // 导演直写：硬约束（负向词 / 文风）进导演系统提示，开写回执交代分段用法
    {
      const writeReq = dumped().find((b) =>
        (b.messages ?? []).some(
          (m) => m.role === 'tool' && String(m.content).startsWith('已开写《雾夜登船》')
        )
      )
      const system = String(writeReq?.messages?.[0]?.content ?? '')
      const openData = String(
        (writeReq?.messages ?? [])
          .filter((m) => m.role === 'tool')
          .map((m) => String(m.content))
          .find((t) => t.startsWith('已开写《雾夜登船》')) ?? ''
      )
      ok(
        system.includes('## 负向词') &&
          system.includes('## 文风') &&
          system.includes('## 记忆简报') &&
          system.indexOf('## 文风') < system.indexOf('## 记忆简报'),
        '导演系统提示：硬约束在前（负向词/文风）、记忆简报在后'
      )
      ok(
        openData.includes('正文用 submit_draft 分段交') &&
          openData.includes('被退回用 revise_draft 就地改（改完自动复检）'),
        '开写回执交代分段交稿与自检退回的用法'
      )
    }

    // 自检退回 → 导演自己改 → 复检通过：看导演请求里的工具结果
    {
      const toolResults = dumped().flatMap((b) =>
        (b.messages ?? []).filter((m) => m.role === 'tool').map((m) => String(m.content))
      )
      ok(
        toolResults.some((t) => t.includes('自检退回（第 1/2 次）')),
        '负向词触发自检退回'
      )
      ok(
        toolResults.some((t) => t.includes('已替换 2 处')),
        '导演用 revise_draft 改掉两处「忽然」'
      )
      ok(
        toolResults.some((t) => t.includes('复检通过')),
        '改完复检通过'
      )
      ok(
        toolResults.some((t) => t.includes('已累计 ') && t.includes('末尾：')),
        '分段交稿：每段回累计字数与末尾'
      )
      const commitData = toolResults.find((t) => t.startsWith('已入书：')) ?? ''
      ok(commitData.includes('纪要已记录'), 'commit_chapter 交了 summary，结果交代纪要已记录')
    }
  }

  // 工具卡消息序列：开写卡先上墙（带任务简报），直写的每一步（查人设 / 分段 / 回改）跟在后面，
  // 自检过、入书各落一张卡
  let msgs = await invoke('message:list', book.id)
  const tools = msgs.filter((m) => m.meta?.kind === 'tool').map((m) => m.meta.tool)
  ok(
    tools.join(',') ===
      'get_write_context,get_character,write_chapter_draft,write_chapter_draft,submit_draft,submit_draft,revise_draft,commit_chapter,patch_character_state,save_foreshadow,save_card,finish',
    `工具卡序列（${tools.join(',')}）`
  )
  const draftCards = msgs.filter(
    (m) => m.meta?.kind === 'tool' && m.meta.tool === 'write_chapter_draft'
  )
  const [dispatchCard, openCard] = draftCards
  const excerpt = dispatchCard?.meta?.brief
  ok(
    draftCards.length === 2 &&
      typeof excerpt === 'string' &&
      excerpt.length === 121 &&
      excerpt.endsWith('…') &&
      dispatchCard.content.length > 120 &&
      dispatchCard.content.startsWith(excerpt.slice(0, 120)),
    `开写卡：卡面露任务简报前 120 字，详情是全文（${dispatchCard?.meta?.summary}）`
  )
  ok(
    (openCard?.meta?.summary ?? '').startsWith('开写《雾夜登船》') &&
      openCard?.meta?.brief === undefined &&
      String(openCard?.content ?? '').includes('submit_draft 分段交'),
    `开写回执卡交代分段用法、不带简报摘录（${openCard?.meta?.summary}）`
  )
  // 直写的卡（夹在开写回执卡与入书卡之间）带累计字数；所有工具卡的详情都不带没入书的正文
  {
    const commitCard = msgs.find((m) => m.meta?.tool === 'commit_chapter')
    const directCards = msgs
      .slice(msgs.indexOf(openCard) + 1, msgs.indexOf(commitCard))
      .filter((m) => m.meta?.kind === 'tool')
    const text = msgs
      .filter((m) => m.meta?.kind === 'tool')
      .map((m) => m.content)
      .join('\n')
    ok(
      directCards.length === 3 &&
        directCards.every((m) => typeof m.meta.words === 'number') &&
        directCards.at(-1)?.meta?.words === ch.content.replace(/\s/g, '').length,
      `交稿 / 回改的卡带累计字数，收工那张等于入书字数（${directCards.at(-1)?.meta.words}）`
    )
    ok(
      !text.includes(ch.content.slice(0, 40)) && !text.includes(ch.content.slice(-40)),
      '工具卡详情不带没入书的正文'
    )
  }

  // 节点消息：chapter（走向卡已废除，无 cards 节点）
  const steps = msgs.filter((m) => m.meta?.kind === 'job').map((m) => m.meta.step)
  ok(steps.join(',') === 'chapter', `节点消息序列（${steps.join(',')}）`)
  const chapterMsg = msgs.find((m) => m.meta?.kind === 'job' && m.meta.step === 'chapter')
  ok((chapterMsg?.content ?? '').includes('已入书'), `入书节点（${chapterMsg?.content}）`)

  // 沉淀：人物状态被 agent patch（name 兜底路径）
  const chars = await invoke('character:list', book.activeLineId)
  const lin = chars.find((c) => c.name === '林岸')
  ok(
    (lin?.state?.location ?? '') === '南屿货船·蔗糖舱',
    `人物状态被 patch（location=${lin?.state?.location}）`
  )

  // 沉淀带证据（M5）：桩给的 evidence 是本章原句才通过校验；伏笔默认埋在这一章，save_card 不再丢标签
  const wharf = (await invoke('card:list', book.activeLineId)).find(
    (c) => c.title === '雾津港七号泊位'
  )
  ok(!!wharf && (wharf.tags ?? []).includes('港口'), 'save_card 带原句证据落库，标签不丢')
  const knife = (await invoke('foreshadow:list', book.activeLineId)).find(
    (f) => f.title === '断刀的来历'
  )
  ok(
    !!knife && knife.plantedChapterId === detail.chapters[0].id,
    'save_foreshadow 带原句证据落库，埋设章默认记为原句所在章'
  )

  // ── chat free agent（带工具调用）──
  let cj = await invoke('job:startChat', book.id, '现在写到哪了？伏笔怎么安排？')
  cj = await waitJob(cj.id, (j) => j.state === 'done', 'chat free agent')
  ok(
    (cj.payload.answer ?? '').includes('沈') || (cj.payload.answer ?? '').length > 20,
    'chat agent 回答非空'
  )

  msgs = await invoke('message:list', book.id)
  const chatTools = msgs.filter((m) => m.meta?.kind === 'tool' && m.meta.jobId === cj.id)
  ok(
    chatTools.length >= 1 && chatTools[0].meta.tool === 'list_chapters',
    'chat agent 用了 list_chapters 工具'
  )

  // 导演系统提示（每轮重建）：带文风与记忆简报（梗概 + 主要人物名单）
  {
    const chatReq = dumped().find((b) =>
      b.messages?.some((m) => m.role === 'user' && String(m.content).includes('现在写到哪了'))
    )
    const system = String(chatReq?.messages?.[0]?.content ?? '')
    ok(
      system.includes('## 文风') && system.includes('记忆简报') && system.includes('林岸雾夜藏身'),
      '导演系统提示带文风与前情梗概'
    )
    ok(system.includes('主要人物：林岸（主角）'), '导演系统提示带主要人物名单')
    ok(
      system.includes('## 记忆简报') &&
        system.indexOf('## 文风') < system.indexOf('## 记忆简报') &&
        system.indexOf('## 工具纪律') < system.indexOf('## 记忆简报'),
      '稳定内容在前、记忆简报在后'
    )
    ok(
      system.includes('先查再答') &&
        system.includes('get_write_context / get_character / get_card') &&
        system.includes('长期偏好') &&
        system.includes('save_card 存成钉选卡'),
      '聊天纪律：先查再答、查不到明说、作者长期偏好存钉选卡'
    )
  }

  // 用户动作消息（role=user）触发草稿转正：写章+chat 后书必须是正书
  const bookNow = await invoke('book:get', book.id)
  ok(bookNow?.book?.draft === false, '用户发言后草稿书转正（draft=false）')

  // ── spawn_subagent：父派只读调查员，子静默执行，结论回父 ──
  {
    let sj = await invoke('job:startChat', book.id, '派个调查员查一下写到第几章了，回头告诉我。')
    sj = await waitJob(sj.id, (j) => j.state === 'done', 'subagent chat')
    ok(String(sj.payload.answer ?? '').includes('调查员回报'), '父代理收尾带调查结论')
    const sMsgs = await invoke('message:list', book.id)
    const sCards = sMsgs.filter((m) => m.meta?.kind === 'tool' && m.meta.jobId === sj.id)
    ok(
      !sCards.some((m) => m.meta.tool === 'list_chapters'),
      `子代理工具调用没落卡（实际 ${sCards.map((m) => m.meta.tool).join(',')}）`
    )
    ok(
      (sCards[0].meta.summary ?? '').includes('调查员回报'),
      `spawn_subagent 卡带回合数（${sCards[0].meta.summary}）`
    )
  }

  console.log(`\n[M6 冒烟] ${passed} 通过 / ${failed} 失败`)
} catch (err) {
  console.error('\n[M6 冒烟] 异常:', err.message)
  failed++
} finally {
  await killAll()
}
process.exitCode = failed ? 1 : 0
