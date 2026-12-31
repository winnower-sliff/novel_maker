import {
  type ChatMessage,
  type ChatMessageRow,
  isInjectableJob,
  type Job,
  type JobPayload
} from '../shared/types.js'
import { clipGuide } from './agent/chapterGuide.js'
import { type Injection, interceptorDefs, type LoopOpts, runAgentLoop } from './agent/loop.js'
import { toolDefs } from './agent/tools.js'
import { emitJob, emitJobDelta, emitJobProgress, emitMessageAppend } from './broadcast.js'
import { noteRevisedForArchive, scheduleEventExtraction } from './director/archive.js'
import { isQuotaError } from './director/callJson.js'
import { consolidateAfterAudit } from './director/consolidation.js'
import {
  applyRevisePlan,
  genAudit,
  genChapterPlan,
  genDiagnose,
  genReview,
  genRevisePlan,
  selfCheck
} from './director/steps.js'
import { noteRevisedChapter, scheduleStoryRecap } from './director/storyRecap.js'
import { stripHtmlComments } from './lint.js'
import {
  activeLine,
  appendMessage,
  effectiveChapters,
  failInterruptedJobs,
  failStuckJobs,
  finishJob,
  getBook,
  getChapter,
  getJob,
  getLine,
  insertJob,
  listJobs,
  listMessages,
  nextQueuedJob,
  patchMessageMeta,
  previousChapter,
  replaceChapterContent,
  updateJob
} from './store.js'

/**
 * 任务流水线（W10/W12/W14）：
 * - 全局串行：同一时刻至多一个任务在跑，新任务排队（按入队先后）自动衔接
 * - 入队即返回：启动接口同步返回任务快照，不等任务跑完（手机端 HTTP 30s 就超时）
 * - 取消/看门狗真正中止：AbortSignal 贯穿到每次模型调用，收尾是条件写入——
 *   已被取消的任务不会被「跑完的执行器」覆盖成 done
 * - 每步落库（jobs.step+payload），waiting_user 等作者操作
 * - 插话：同书有导演在跑时作者再发的话不另起任务，排进它的插话队列由循环在模型调用前取走（见 injections）
 * - 看门狗：running 超 10 分钟无进展标 failed
 */

// ── 串行队列 ─────────────────────────────────────────────────────────────────

type Runner = (job: Job, signal: AbortSignal) => Promise<Job | null>

/** 在跑任务的取消控制器（全局串行：同一时刻至多一项） */
const running = new Map<string, AbortController>()

/**
 * 作者插话：同书有可插的在跑任务时，`startChat` 不新建任务而是把话排进它的插话队列，
 * agent 循环在每次模型调用之前取走（LoopOpts.takeInjection）；任务结束（不论成败）队列随之丢弃
 */
type Injectable = Injection & { msgId: string }
const injections = new Map<string, Injectable[]>()

/** 同书可插话的在跑任务（规则见 shared/types.ts 的 isInjectableJob） */
function injectableJob(bookId: string): Job | null {
  for (const id of running.keys()) {
    const job = getJob(id)
    if (job?.bookId === bookId && isInjectableJob(job)) return job
  }
  return null
}

/**
 * 插话钩子：送达后回写消息行的 deliveredAt 并推任务更新（手机端把气泡翻成「导演已看到」）；
 * 只读任务被写作模式的插话解锁时，把任务的 readOnly 清掉（之后的任务快照与真相一致）
 */
function injectionHooks(
  job: Job
): Pick<LoopOpts<Injectable>, 'takeInjection' | 'onInjected' | 'onUnlocked'> {
  return {
    takeInjection: () => injections.get(job.id)?.shift(),
    onInjected: (items) => {
      for (const it of items) patchMessageMeta(it.msgId, { deliveredAt: Date.now() })
      const current = getJob(job.id)
      if (current) emitJob(current)
    },
    onUnlocked: () => {
      const current = updateJob(job.id, { payload: { readOnly: undefined } })
      if (current) emitJob(current)
    }
  }
}

const runners: Partial<Record<Job['kind'], Runner>> = {
  write: runAgentWriteJob,
  revise: runReviseJob,
  review: runReviewJob,
  audit: runAuditJob,
  diagnose: runDiagnoseJob,
  chat: runChatJob
}

/** 空闲则按先来后到启动下一个排队任务 */
function pump(): void {
  if (running.size > 0) return
  const next = nextQueuedJob()
  if (!next) return
  const run = runners[next.kind]
  if (!run) {
    // 没有执行器的任务类型（如旧版本遗留）：判失败并留失败卡，不能让它堵死后面的队列
    const failed = updateJob(next.id, {
      state: 'failed',
      error: `未知任务类型：${next.kind}`,
      watchdogAt: 0
    })
    if (failed) {
      note(next.id, 'failed', `卡住了：不支持这种「${next.kind}」任务，已跳过`)
      emitJob(failed)
    }
    pump()
    return
  }
  launch(next, run)
}

function launch(job: Job, run: Runner): void {
  const controller = new AbortController()
  running.set(job.id, controller)
  void guarded(job.id, controller, run)
}

/** 入串行队列：空闲立即启动，忙则留 queued 等 pump 衔接。立即返回任务快照，不等执行 */
function enqueue(job: Job, run: Runner): Job {
  if (running.size === 0) launch(job, run)
  return getJob(job.id) ?? job
}

/** 执行包装：异常落库+广播；finally 释放队列并衔接下一个 */
async function guarded(jobId: string, controller: AbortController, run: Runner): Promise<void> {
  try {
    const job = getJob(jobId)
    if (!job) return // 任务已随书删除
    const result = (await run(job, controller.signal)) ?? getJob(jobId)
    if (result) emitJob(result)
  } catch (err) {
    const current = getJob(jobId)
    if (!current) return
    if (controller.signal.aborted || current.state === 'cancelled') {
      // 被取消或被看门狗终止：终态与时间轴卡片已由 cancelJob/watchdogTick 落好，这里不覆盖
      emitJob(current)
      return
    }
    const raw = String((err as Error)?.message ?? err)
    const quota = isQuotaError(err)
    const failed = finishJob(jobId, {
      state: 'failed',
      error: quota
        ? `额度不足：模型账户余额/额度已耗尽（${raw}）。请到对应平台充值后，回来点「重试」。`
        : raw,
      watchdogAt: 0
    })
    if (failed?.state === 'failed') {
      note(jobId, 'failed', quota ? failed.error : `卡住了：${failed.error}`)
      emitJob(failed)
    }
  } finally {
    injections.delete(jobId)
    running.delete(jobId)
    pump()
  }
}

function requireJob(jobId: string): Job {
  const job = getJob(jobId)
  if (!job) throw new Error(`任务 ${jobId} 不存在`)
  return job
}

// ── 对话流节点消息（M5 智能体页：写作循环各阶段以消息形式进入对话流） ────────

/** 落一条导演侧节点消息：meta 指向 job+step，正文数据前端从 job payload 取 */
function note(jobId: string, step: string, content = ''): void {
  const job = getJob(jobId)
  if (!job) return
  pushMessage({
    bookId: job.bookId,
    role: 'assistant',
    content,
    meta: { kind: 'job', jobId, step }
  })
}

/** 落一条作者消息（动作/聊天发言），content 即作者可见文本 */
function userMsg(
  bookId: string,
  content: string,
  jobId?: string,
  kind: 'action' | 'chat' = 'action'
): void {
  pushMessage({
    bookId,
    role: 'user',
    content,
    meta: jobId ? { kind, jobId } : { kind }
  })
}

/** 落库+广播：聊天流新行实时推给前端（message:append），运行中也能上墙；返回落库的行（插话要记它的 id） */
function pushMessage(input: Parameters<typeof appendMessage>[0]): ChatMessageRow {
  const row = appendMessage(input)
  emitMessageAppend(row)
  return row
}

/**
 * 节流落盘：流式内容中途落库供断网/杀 APP 后恢复显示，
 * 顺带续看门狗——模型在持续吐字就是有进展，哪怕这一轮还没结束。
 * ms = 节流间隔：任务快照（answer/thinkingText）是前端直播的唯一数据源，用短间隔；
 * 其余调用方（无 payload 只续狗）沿用 3s。
 */
function persist(
  jobId: string,
  payload: Partial<JobPayload> | undefined,
  lastSave: number,
  ms = 3000
): number {
  const now = Date.now()
  if (now - lastSave <= ms) return lastSave
  updateJob(jobId, payload ? { payload, watchdogAt: now } : { watchdogAt: now })
  return now
}

/** 导演白话流式（chat 气泡）：delta 只是「有新内容」的通知，前端收到即拉任务快照整段渲染（服务端唯一真相源）；
 * reset() 供 agent 每轮开始/断线重试清空（新一轮从 0 重计，旧流让位给已落库消息卡）——同时发一条空 delta 通知前端补拉清屏 */
type Saver = ((t: string) => void) & { reset: () => void }
function chatSaver(jobId: string): Saver {
  let acc = ''
  let lastSave = 0
  const fn = (t: string) => {
    acc += t
    emitJobDelta(jobId, 'text', t, acc.length)
    lastSave = persist(jobId, { answer: acc }, lastSave, 500)
  }
  fn.reset = () => {
    acc = ''
    updateJob(jobId, { payload: { answer: '' } })
    emitJobDelta(jobId, 'text', '', 0)
  }
  return fn
}

/** 思考链流式（思考卡内实时刷新）：与 chatSaver 同款（payload 快照为唯一数据源、reset 发空 delta） */
function thinkSaver(jobId: string): Saver {
  let acc = ''
  let lastSave = 0
  const fn = (t: string) => {
    acc += t
    emitJobDelta(jobId, 'thinking', t, acc.length)
    lastSave = persist(jobId, { thinkingText: acc }, lastSave, 500)
  }
  fn.reset = () => {
    acc = ''
    updateJob(jobId, { payload: { thinkingText: '' } })
    emitJobDelta(jobId, 'thinking', '', 0)
  }
  return fn
}

/**
 * 生成进度（直写已累计字数）：实时推给前端，并落进任务 payload——断线重连、重开应用后前端以服务端为准补回。
 * p=null 是直写收工：清掉 payload 里的进度。每次都喂狗（交稿 / 回改就是真实进展）。
 * 不走 persist 的 3 秒节流：进度是离散事件，隔得近的末次会被节流吞掉，落盘的就是旧值。
 */
function progressRelay(jobId: string): NonNullable<LoopOpts['onProgress']> {
  return (p) => {
    if (p) updateJob(jobId, { payload: { progress: p }, watchdogAt: Date.now() })
    else updateJob(jobId, { payload: { progress: undefined } })
    emitJobProgress(jobId, p)
  }
}

/**
 * 改稿后的后台刷新（纪要重写 / 梗概合并 / 事件重抽）去抖：一个任务里同一章改几次，只在任务结束时各跑一次。
 * 线上实锤（2026-12-01）：第 7 章在一个聊天任务里被改了 5 次，每改一次就整章重抽 + 合并一遍。
 * 任务结束（含取消、失败）也刷新：改过的章正文确实变了，档案不能停在旧版上。
 * 同一章的纪要以最后一次为准：最后一次导演交了 summary（summaryFresh）就不重写、只并入前情梗概。
 */
function revisionSink(): {
  onChapterRevised: NonNullable<LoopOpts['onChapterRevised']>
  flush: () => void
} {
  const fresh = new Map<string, boolean>()
  return {
    onChapterRevised: (chapterId, opts) => {
      fresh.set(chapterId, opts?.summaryFresh === true)
    },
    flush: () => {
      for (const [chapterId, summaryFresh] of fresh) {
        noteRevisedChapter(chapterId, { summaryFresh })
        noteRevisedForArchive(chapterId)
      }
      fresh.clear()
    }
  }
}

/** agent say 落库工厂：工具卡随 message:append 实时上墙 */
function agentSay(
  jobId: string,
  bookId: string
): (content: string, meta?: Record<string, unknown>) => void {
  return (content, meta) => {
    pushMessage({ bookId, role: 'assistant', content, meta: { jobId, ...meta } })
  }
}

// ── 各步执行 ─────────────────────────────────────────────────────────────────

/** 写章直通入口（走向卡已废除，用户决策：聊天驱动，agent 自主定走向）。 */
async function runAgentWriteJob(job: Job, signal: AbortSignal): Promise<Job | null> {
  const book = getBook(job.bookId)
  if (book?.planMode) return runPlanJob(job, signal)
  const direction = job.payload.direction ?? {
    source: 'free' as const,
    text: job.payload.directionHint ?? ''
  }
  return runAgentChapterJob(job, direction, signal)
}

// ── 计划模式（书级开关：先出计划书，作者过目后才动笔；等待期可聊） ────────────

async function runPlanJob(job: Job, signal: AbortSignal): Promise<Job | null> {
  const book = getBook(job.bookId)
  if (!book) throw new Error('书不存在')
  updateJob(job.id, { state: 'running', step: 'plan', watchdogAt: Date.now(), error: '' })
  // 作者提前登记的下一章要求（update_chapter_guide 不传 chapterId 登记的）：计划书要照它定
  const plan = await genChapterPlan(
    book,
    job.lineId,
    job.payload.directionHint ?? '',
    signal,
    getLine(job.lineId)?.nextGuide ?? ''
  )
  const waiting = finishJob(job.id, {
    state: 'waiting_user',
    step: 'plan',
    payload: { plan },
    watchdogAt: 0
  })
  if (waiting?.state === 'waiting_user') note(job.id, 'plan', '本章计划已出，等你过目')
  return waiting
}

/** 作者点「按计划写」：计划+补充作为走向，排进串行队列进 agent 全流程（立即返回，不等写完） */
export function approvePlan(jobId: string, feedback?: string): Job {
  const job = requireJob(jobId)
  if (job.kind !== 'write' || job.state !== 'waiting_user' || job.step !== 'plan') {
    throw new Error('当前不在计划确认环节')
  }
  const plan = job.payload.plan ?? ''
  userMsg(job.bookId, '按计划写')
  // 方向落进 payload：排队、重试都沿用它
  const text = `${plan}${feedback ? `；作者补充：${feedback}` : ''}`
  const queued =
    updateJob(jobId, {
      state: 'queued',
      step: '',
      watchdogAt: 0,
      payload: { direction: { source: 'free', text } }
    }) ?? job
  return enqueue(queued, (j, signal) => runAgentChapterJob(j, { source: 'free', text }, signal))
}

// ── 公开 API（handlers 调用；全部入队即返回） ────────────────────────────────

/** 写章任务文本里带多少字的下一章要求（全文另作为「本章指引」随 write_chapter_draft 注入） */
const GUIDE_TASK_CLIP = 2000

export function startWrite(bookId: string, hint?: string): Job {
  const book = getBook(bookId)
  if (!book) throw new Error('书不存在')
  const line = activeLine(book)
  if (!line) throw new Error('书没有激活线')
  const job = insertJob({
    bookId,
    lineId: line.id,
    kind: 'write',
    payload: hint ? { directionHint: hint.slice(0, 300) } : undefined
  })
  const n = effectiveChapters(line.id).length + 1
  userMsg(bookId, hint ? `写第 ${n} 章（倾向：${hint.slice(0, 80)}）` : `写第 ${n} 章`)
  return enqueue(job, runAgentWriteJob)
}

/**
 * M6+ agent 自主段：写章全流程（查资料→拟大纲→写正文→自检→入书→沉淀）。
 * 走向卡已废除（用户决策：聊天驱动）——direction 来自聊天意图/作者倾向，agent 自主定具体走向。
 */
async function runAgentChapterJob(
  job: Job,
  direction: NonNullable<JobPayload['direction']>,
  signal: AbortSignal
): Promise<Job | null> {
  const book = getBook(job.bookId)
  if (!book) throw new Error('书不存在')
  // 重试沿用同一个任务：开跑先清掉上一轮直写的进度，免得进度条一上来就报旧字数
  updateJob(job.id, {
    state: 'running',
    step: 'agent',
    watchdogAt: Date.now(),
    error: '',
    payload: { progress: undefined }
  })
  const chapterNo = effectiveChapters(job.lineId).length + 1
  // 作者提前登记的下一章要求：进任务文本，也作为「本章指引」随 write_chapter_draft 注入；入书时种进这一章的章节指引
  const guide = (getLine(job.lineId)?.nextGuide ?? '').trim()
  const guideNote = guide
    ? `作者提前登记的要求：${clipGuide(guide, GUIDE_TASK_CLIP)}写这一章必须照办。`
    : ''
  const task =
    (direction.text
      ? `写第 ${chapterNo} 章。作者给出的倾向：${direction.text}。据此定具体走向，按写章任务纪律自主完成全流程。`
      : `写第 ${chapterNo} 章。作者没有给倾向：综合现状卡、伏笔与前文自主定走向，按写章任务纪律自主完成全流程。`) +
    guideNote
  // 过场白话现在也落库（interim）：payload.answer 与 chat 任务同语义（只存当前轮），每轮开始清一次
  const chapterChat = chatSaver(job.id)
  // 计划模式下 direction.text = 已批准的计划 + 作者补充：作为「本章计划」交给写作子智能体；否则是作者对本章的倾向
  const planMode = Boolean(book.planMode)
  const revisions = revisionSink()
  try {
    const result = await runAgentLoop({
      jobId: job.id,
      bookId: job.bookId,
      task,
      history: [],
      mode: 'chapter',
      chapterDirection: planMode ? '' : direction.text,
      chapterPlan: planMode ? direction.text : undefined,
      chapterGuide: guide || undefined,
      tools: [...toolDefs(), ...interceptorDefs('chapter')],
      signal,
      onDelta: chapterChat,
      say: agentSay(job.id, job.bookId),
      onTurn: () => {
        updateJob(job.id, { watchdogAt: Date.now() })
        chapterChat.reset()
      },
      onProgress: progressRelay(job.id),
      onChapterRevised: revisions.onChapterRevised,
      ...injectionHooks(job),
      onChapterCommitted: (chapter, extra) => {
        note(job.id, 'chapter', `《${chapter.title}》已入书`)
        updateJob(job.id, {
          chapterId: chapter.id,
          payload: {
            draftText: chapter.content,
            draftWordCount: chapter.wordCount,
            recap: {
              summary: extra.summary,
              stateChanges: [],
              cardOps: [],
              foreshadowOps: []
            }
          }
        })
        const b2 = getBook(job.bookId)
        if (b2) {
          // 前情梗概后台合并 + 事件时间线后台抽取（都 fire-and-forget：失败只记日志，绝不让写章任务受影响）
          scheduleStoryRecap(job.lineId)
          scheduleEventExtraction(job.lineId)
          const n = effectiveChapters(job.lineId).length
          if (n > 0 && n % 8 === 0) maybeQueueAudit(job.bookId, job.lineId)
        }
      }
    })
    return finishJob(job.id, {
      state: 'done',
      step: '',
      payload: { answer: result.text },
      watchdogAt: 0
    })
  } finally {
    revisions.flush()
    // 直写中断（取消 / 失败 / 到轮数没入书）：进度条别挂在旧字数上
    updateJob(job.id, { payload: { progress: undefined } })
  }
}

/** 重试（W6「再试」/中断恢复 W13）：重新排队，按先来后到衔接 */
export function retryJob(jobId: string): Job {
  const job = requireJob(jobId)
  const run = runners[job.kind]
  if (!run) throw new Error('该任务不支持重试')
  if (job.state !== 'failed' && job.state !== 'cancelled') {
    throw new Error('只有失败/取消的任务可重试')
  }
  if (!getBook(job.bookId)) throw new Error('书不存在')
  // 上次已经入书才失败（多半败在收尾的整理）：重跑等于再写一章，直接按完成处理
  if (job.kind === 'write' && job.chapterId) {
    const done = updateJob(jobId, { state: 'done', step: '', error: '', watchdogAt: 0 }) ?? job
    note(jobId, 'chapter', '这一章已经入书，不再重写；没收尾的整理可以直接再跟我说')
    emitJob(done)
    return done
  }
  const queued = updateJob(jobId, { state: 'queued', watchdogAt: 0, error: '' }) ?? job
  return enqueue(queued, run)
}

// ── 改章 revise（M4 章末快捷钮/自由指令；W9 版本可回看） ─────────────────────

export function startRevise(chapterId: string, instruction: string, segment?: string): Job {
  const chapter = getChapter(chapterId)
  if (!chapter) throw new Error('章节不存在')
  if (!instruction.trim()) throw new Error('修改指令不能为空')
  const line = getLine(chapter.lineId)
  if (!line) throw new Error('章节所属线不存在')
  const job = insertJob({
    bookId: line.bookId,
    lineId: chapter.lineId,
    kind: 'revise',
    payload: {
      revise: { chapterId, instruction: instruction.trim(), segment: segment?.trim() || undefined }
    }
  })
  userMsg(
    line.bookId,
    segment
      ? `选段改《${chapter.title}》：${instruction.trim()}`
      : `改《${chapter.title}》：${instruction.trim()}`,
    job.id
  )
  return enqueue(job, runReviseJob)
}

async function runReviseJob(job: Job, signal: AbortSignal): Promise<Job | null> {
  const revise = job.payload.revise
  if (!revise) throw new Error('改章任务缺少参数')
  const chapter = getChapter(revise.chapterId)
  const book = getBook(job.bookId)
  if (!chapter || !book) throw new Error('章节或书不存在')
  updateJob(job.id, {
    state: 'running',
    step: 'draft',
    watchdogAt: Date.now(),
    error: '',
    chapterId: revise.chapterId
  })
  const plan = await genRevisePlan(
    {
      book,
      lineId: job.lineId,
      chapter,
      instruction: revise.instruction,
      segment: revise.segment
    },
    signal
  )
  // 改稿方案出来之前被取消：正文一个字都不动
  if (signal.aborted) return getJob(job.id)
  const applied = applyRevisePlan(chapter.content, plan)
  if ('noHit' in applied) {
    throw new Error('改稿未命中原文：find 引文在原文中找不到，请重新圈定原文逐字片段')
  }
  // 改章自检只报告不入闸：字数类指令（加长/缩短）天然会偏 targetWords，不参与字数检查；
  // 结果附在 payload.lint 供 UI 展示，问题大由作者再发指令
  const prev = previousChapter(job.lineId)
  const report = selfCheck(
    { ...book, targetWords: 0 },
    job.lineId,
    applied.next,
    prev?.content?.slice(-400)
  )
  const clean = stripHtmlComments(applied.next)
  replaceChapterContent(revise.chapterId, clean)
  // 后台按新正文重写该章纪要，并把前情梗概里涉及本章的说法更正（fire-and-forget，失败只记日志）
  noteRevisedChapter(revise.chapterId)
  // 事件时间线与人物所知同样按新正文重抽（fire-and-forget）
  noteRevisedForArchive(revise.chapterId)
  note(job.id, 'revised', `《${chapter.title}》已按指令改好`)
  return finishJob(job.id, {
    state: 'done',
    step: 'finalize',
    payload: {
      draftText: clean,
      draftWordCount: clean.replace(/\s/g, '').length,
      lint: report,
      reviseMode:
        applied.mode === 'rewrite' ? '整章重写' : `局部修改 ${applied.applied}/${applied.total} 处`
    },
    watchdogAt: 0
  })
}

// ── 子代理审读（M4 四角色中的三个 LLM 隔离视角 + diagnose 吸收分支推演） ─────

export function startReview(chapterId: string): Job {
  const chapter = getChapter(chapterId)
  if (!chapter) throw new Error('章节不存在')
  const line = getLine(chapter.lineId)
  if (!line) throw new Error('章节所属线不存在')
  const job = insertJob({
    bookId: line.bookId,
    lineId: chapter.lineId,
    kind: 'review',
    payload: { reviewChapterId: chapterId }
  })
  userMsg(line.bookId, `审读《${chapter.title}》`, job.id)
  return enqueue(job, runReviewJob)
}

async function runReviewJob(job: Job, signal: AbortSignal): Promise<Job | null> {
  const chapterId = job.payload.reviewChapterId
  const chapter = chapterId ? getChapter(chapterId) : null
  const book = getBook(job.bookId)
  if (!chapter || !book) throw new Error('章节或书不存在')
  updateJob(job.id, {
    state: 'running',
    step: 'report',
    watchdogAt: Date.now(),
    error: '',
    chapterId: chapter.id
  })
  const report = await genReview(book, job.lineId, chapter, signal)
  note(job.id, 'report', `《${chapter.title}》审读报告已出`)
  return finishJob(job.id, { state: 'done', step: 'report', payload: { report }, watchdogAt: 0 })
}

export function startAudit(bookId: string): Job {
  const book = getBook(bookId)
  if (!book) throw new Error('书不存在')
  const line = activeLine(book)
  if (!line) throw new Error('书没有激活线')
  const job = insertJob({ bookId, lineId: line.id, kind: 'audit' })
  userMsg(bookId, '跑一次全书审计')
  return enqueue(job, runAuditJob)
}

async function runAuditJob(job: Job, signal: AbortSignal): Promise<Job | null> {
  const book = getBook(job.bookId)
  if (!book) throw new Error('书不存在')
  updateJob(job.id, { state: 'running', step: 'report', watchdogAt: Date.now(), error: '' })
  const chapters = effectiveChapters(job.lineId)
  if (chapters.length < 2) throw new Error('章节太少，无从审计')
  const recent = chapters.slice(-10).map((c) => ({
    orderNo: c.orderNo,
    title: c.title,
    summary: c.summary
  }))
  const latestTwo = chapters.slice(-2)
  const report = await genAudit(book, job.lineId, recent, latestTwo, signal)
  // 审计升级为巩固任务（阶段三）：原审计出了报告才算数，巩固是加分项——分开调用、分别兜底，
  // 失败只记日志、在报告里写明，不让审计任务失败；每一步喂狗（巩固要多调几次模型）
  const outcome = await consolidateAfterAudit(book, job.lineId, chapters, {
    signal,
    tick: () => updateJob(job.id, { watchdogAt: Date.now() })
  })
  report.findings.push(...outcome.findings)
  if (outcome.summary) report.verdict = `${report.verdict}\n\n${outcome.summary}`
  note(job.id, 'report', '全书审计报告已出')
  return finishJob(job.id, { state: 'done', step: 'report', payload: { report }, watchdogAt: 0 })
}

export function startDiagnose(bookId: string, question: string): Job {
  const book = getBook(bookId)
  if (!book) throw new Error('书不存在')
  if (!question.trim()) throw new Error('问题不能为空')
  const line = activeLine(book)
  if (!line) throw new Error('书没有激活线')
  const job = insertJob({ bookId, lineId: line.id, kind: 'diagnose', payload: { question } })
  userMsg(bookId, question.trim(), job.id)
  return enqueue(job, runDiagnoseJob)
}

async function runDiagnoseJob(job: Job, signal: AbortSignal): Promise<Job | null> {
  const book = getBook(job.bookId)
  const question = job.payload.question
  if (!book || !question) throw new Error('诊断任务缺少参数')
  updateJob(job.id, { state: 'running', step: 'report', watchdogAt: Date.now(), error: '' })
  const report = await genDiagnose(book, job.lineId, question, signal)
  note(job.id, 'report', '导演诊断已出')
  return finishJob(job.id, { state: 'done', step: 'report', payload: { report }, watchdogAt: 0 })
}

// ── 自由对话（M5 智能体页：跟导演聊剧情/问问题/出主意；进串行队列不抢写作） ──

export function startChat(bookId: string, text: string, readOnly = false): Job {
  const book = getBook(bookId)
  if (!book) throw new Error('书不存在')
  const line = activeLine(book)
  if (!line) throw new Error('书没有激活线')
  const t = text.trim()
  if (!t) throw new Error('消息不能为空')
  // 同书有导演在跑：这句话插给它，不另起任务（在跑的看不到排队里的话——纠偏、追加只有插话才赶得上）
  const target = injectableJob(bookId)
  if (target) return inject(target, t, readOnly)
  // 模式随消息：记进任务 payload，之后开关怎么切都不影响这个任务
  const job = insertJob({
    bookId,
    lineId: line.id,
    kind: 'chat',
    payload: { question: t, readOnly: readOnly || undefined }
  })
  userMsg(bookId, t, job.id, 'chat')
  return enqueue(job, runChatJob)
}

/** 插话：作者的话照常落时间轴（meta 记 injected 与目标任务），排进目标任务的插话队列；返回目标任务快照 */
function inject(target: Job, text: string, readOnly: boolean): Job {
  const row = pushMessage({
    bookId: target.bookId,
    role: 'user',
    content: text,
    meta: { kind: 'chat', jobId: target.id, injected: true, readOnly: readOnly || undefined }
  })
  const queue = injections.get(target.id) ?? []
  queue.push({ text, readOnly: readOnly || undefined, msgId: row.id })
  injections.set(target.id, queue)
  return getJob(target.id) ?? target
}

async function runChatJob(job: Job, signal: AbortSignal): Promise<Job | null> {
  const book = getBook(job.bookId)
  const question = job.payload.question
  if (!book || !question) throw new Error('对话任务缺少参数')
  updateJob(job.id, { state: 'running', step: 'agent', watchdogAt: Date.now(), error: '' })
  // 对话历史投影：只带文本 chat 消息（user+assistant），工具卡/动作不回灌；
  // 本次发言已在入队时落库（带本任务 id），按 id 排除——作者说过一模一样的话也要保留
  const history: ChatMessage[] = listMessages(job.bookId, { limit: 40 })
    .filter((m) => m.meta?.kind === 'chat' && m.meta?.jobId !== job.id && m.meta?.interim !== true)
    .slice(-12)
    .map((m) => ({ role: m.role, content: m.content }))
  // 计划模式：同书有等待确认的计划时，让导演看得到计划（等待期可聊）
  const waitingPlan = listJobs(job.bookId, 50).find(
    (j) => j.id !== job.id && j.kind === 'write' && j.state === 'waiting_user' && j.step === 'plan'
  )
  const planBlock = waitingPlan?.payload.plan
    ? `\n\n〔本章计划（等作者过目中，作者聊的内容可能与此相关）〕\n${waitingPlan.payload.plan}`
    : ''
  // 轮开始清空流式缓冲（新一轮从 0 计流，落库消息卡接管旧内容）
  const cs = chatSaver(job.id)
  const ts = thinkSaver(job.id)
  const revisions = revisionSink()
  try {
    const result = await runAgentLoop({
      jobId: job.id,
      bookId: job.bookId,
      task: question + planBlock,
      history,
      mode: 'free',
      readOnly: job.payload.readOnly === true,
      onChapterRevised: revisions.onChapterRevised,
      tools: [...toolDefs(), ...interceptorDefs('free')],
      signal,
      onDelta: cs,
      onThinking: ts,
      // chat 白话链路开思考（思考折叠区 UI）；写章/改章链路保持默认 disabled
      thinking: 'enabled',
      say: agentSay(job.id, job.bookId),
      // 聊天里也能整章重写（revise_chapter 的 brief，导演直写）：同样报字数进度
      onProgress: progressRelay(job.id),
      onTurn: () => {
        updateJob(job.id, { watchdogAt: Date.now() })
        cs.reset()
        ts.reset()
      },
      // 同一轮输出中途断线会从头重试：已推给前端的半截内容必须清掉，否则与新稿拼在一起
      onRestart: () => {
        cs.reset()
        ts.reset()
      },
      ...injectionHooks(job),
      // 意图动作（对话驱动开章/审读/审计）：避免 loop→jobs 循环依赖，经 actions 注入
      actions: {
        startChapter: (hint) => {
          startWrite(job.bookId, hint)
          return hint ? `写章任务已排队（方向倾向已带上：${hint.slice(0, 60)}）` : '写章任务已排队'
        },
        review: async (chapterId) => {
          const line = activeLine(getBook(job.bookId) ?? book)
          const ch =
            (chapterId ? getChapter(chapterId) : undefined) ??
            previousChapter(line?.id ?? job.lineId)
          if (!ch) return '没有可审读的章节'
          const b = getBook(job.bookId) ?? book
          const report = await genReview(b, ch.lineId, ch, signal)
          return `《${ch.title}》审读报告（${report.score} 分）：${report.verdict}\n维度发现：${report.findings
            .map((f) => `[${f.dimension}/${f.level}] ${f.comment}`)
            .join('；')}\n建议：${report.suggestions.join('；')}`
        },
        audit: async () => {
          const b = getBook(job.bookId) ?? book
          const chapters = effectiveChapters(job.lineId)
          if (chapters.length < 2) return '章节太少（不足 2 章），无从审计'
          const recent = chapters.slice(-10).map((c) => ({
            orderNo: c.orderNo,
            title: c.title,
            summary: c.summary
          }))
          const report = await genAudit(b, job.lineId, recent, chapters.slice(-2), signal)
          return `全书审计报告（${report.score} 分）：${report.verdict}\n${report.findings
            .map((f) => `[${f.dimension}/${f.level}] ${f.comment}`)
            .join('；')}\n建议：${report.suggestions.join('；')}`
        }
      }
    })
    // loop 未落白话时（直接 finish）补一条，保证对话流有回音
    if (
      result.text &&
      !listMessages(job.bookId, { limit: 3 }).some((m) => m.content === result.text)
    ) {
      pushMessage({
        bookId: job.bookId,
        role: 'assistant',
        content: result.text,
        meta: { kind: 'chat', jobId: job.id }
      })
    }
    return finishJob(job.id, {
      state: 'done',
      step: '',
      payload: { answer: result.text },
      watchdogAt: 0
    })
  } finally {
    revisions.flush()
    // 聊天里的整章重写被打断（取消 / 失败）：进度条别挂在旧字数上
    updateJob(job.id, { payload: { progress: undefined } })
  }
}

/** 每 8 章自动排一次跨章审计（M4；去重：同书已有在途/待跑 audit 不重复排） */
function maybeQueueAudit(bookId: string, lineId: string): void {
  const existing = listJobs(bookId, 50).some(
    (j) =>
      j.kind === 'audit' &&
      j.lineId === lineId &&
      j.state !== 'done' &&
      j.state !== 'failed' &&
      j.state !== 'cancelled'
  )
  if (existing) return
  insertJob({ bookId, lineId, kind: 'audit' })
  pump()
}

/** 取消（W11：主动取消=作废整章；二次确认由 UI 承担）。已入书的章不动 */
export function cancelJob(jobId: string): Job {
  const job = requireJob(jobId)
  if (job.state !== 'queued' && job.state !== 'running' && job.state !== 'waiting_user') {
    throw new Error('任务已结束，无法取消')
  }
  const cancelled = updateJob(jobId, { state: 'cancelled', watchdogAt: 0 })
  if (!cancelled) throw new Error(`任务 ${jobId} 不存在`)
  emitJob(cancelled)
  note(
    jobId,
    'cancelled',
    job.chapterId ? '已取消后续整理；这一章已经入书，会保留' : '已按你的要求取消'
  )
  if (running.has(jobId)) {
    // 正在跑：执行器会在下一个检查点（下一轮/下一个工具/下一次模型调用）停下，队列到时再释放
    running.get(jobId)?.abort()
  } else {
    // 还在排队或等作者确认：直接衔接下一个
    pump()
  }
  return cancelled
}

export function getJobById(jobId: string): Job | null {
  return getJob(jobId)
}

export function listJobsFor(bookId?: string): Job[] {
  return listJobs(bookId)
}

/** 时间轴补全用：覆盖最近 200 条消息窗口的任务摘要，不带正文等大字段（job:list 只带最近 20 个） */
export function listJobBriefs(bookId?: string): Job[] {
  return listJobs(bookId, 300).map((job) => {
    const { draftText: _draft, thinkingText: _thinking, answer: _answer, ...payload } = job.payload
    return { ...job, payload }
  })
}

/** 启动时恢复：上个进程遗留的 running 任务标失败（可重试），排队中的继续跑 */
export function recoverJobsOnBoot(): void {
  for (const id of failInterruptedJobs()) {
    const job = getJob(id)
    if (job) note(id, 'failed', `卡住了：${job.error}`)
  }
  pump()
}

/** 看门狗 tick（index.ts 每分钟调用）：无进展超时的任务标失败、上时间轴失败卡、并真正中止 */
export function watchdogTick(): void {
  for (const id of failStuckJobs()) {
    const job = getJob(id)
    if (!job) continue
    emitJob(job)
    note(id, 'failed', `卡住了：${job.error}`)
    running.get(id)?.abort()
  }
}
