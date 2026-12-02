import type { AgentLoopState, ChatMessage, Job, JobPayload } from '../shared/types.js'
import { interceptorDefs, type LoopOpts, runAgentLoop } from './agent/loop.js'
import { toolDefs } from './agent/tools.js'
import {
  emitJob,
  emitJobActivity,
  emitJobDelta,
  emitJobProgress,
  emitMessageAppend
} from './broadcast.js'
import { noteRevisedForArchive, scheduleEventExtraction } from './director/archive.js'
import { isQuotaError } from './director/callJson.js'
import { scheduleSummaryProofread } from './director/consolidate.js'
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
 * - 暂停：pauseJob 只登记请求，agent 循环在安全点停下（不打断落库中的操作），任务转 paused、
 *   续跑状态进 payload；paused 不占队列、不看门狗、重启后保留；resumeJob 重新排队从停下处接着跑
 * - 每步落库（jobs.step+payload），waiting_user 等作者操作
 * - 看门狗：running 超 10 分钟无进展标 failed
 */

// ── 串行队列 ─────────────────────────────────────────────────────────────────

type Runner = (job: Job, signal: AbortSignal) => Promise<Job | null>

/** 在跑任务的取消控制器（全局串行：同一时刻至多一项） */
const running = new Map<string, AbortController>()

/**
 * 暂停请求登记（内存态）：作者点暂停后记下任务 id，agent 循环在下一个安全点看到它就停下并落 paused。
 * 只是「请求」而不落库：请求到停下之间服务重启的话，在跑的任务本来就会被标失败（可重试）
 */
const pausing = new Set<string>()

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
    // 续跑状态只对 paused 有意义：失败后重试是从头跑，留着只是一大块没用的数据
    const failed = finishJob(jobId, {
      state: 'failed',
      error: quota
        ? `额度不足：模型账户余额/额度已耗尽（${raw}）。请到对应平台充值后，回来点「重试」。`
        : raw,
      payload: current.payload.resume ? { resume: undefined } : undefined,
      watchdogAt: 0
    })
    if (failed?.state === 'failed') {
      note(jobId, 'failed', quota ? failed.error : `卡住了：${failed.error}`)
      emitJob(failed)
    }
  } finally {
    running.delete(jobId)
    pausing.delete(jobId)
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

/** 落库+广播：聊天流新行实时推给前端（message:append），运行中也能上墙 */
function pushMessage(input: Parameters<typeof appendMessage>[0]): void {
  const row = appendMessage(input)
  if (row) emitMessageAppend(row)
}

/**
 * 节流落盘（3s）：流式内容中途落库供断网/杀 APP 后恢复显示，
 * 顺带续看门狗——模型在持续吐字就是有进展，哪怕这一轮还没结束。
 */
function persist(
  jobId: string,
  payload: Partial<JobPayload> | undefined,
  lastSave: number
): number {
  const now = Date.now()
  if (now - lastSave <= 3000) return lastSave
  updateJob(jobId, payload ? { payload, watchdogAt: now } : { watchdogAt: now })
  return now
}

/** 导演白话流式（chat 气泡）：delta 带累计长度 total，前端失配即全量补拉（服务端唯一真相源）；
 * reset() 供 agent 每轮开始清空（新一轮 total 从 0 重计，旧流让位给已落库消息卡） */
type Saver = ((t: string) => void) & { reset: () => void }
function chatSaver(jobId: string): Saver {
  let acc = ''
  let lastSave = 0
  const fn = (t: string) => {
    acc += t
    emitJobDelta(jobId, 'text', t, acc.length)
    lastSave = persist(jobId, { answer: acc }, lastSave)
  }
  fn.reset = () => {
    acc = ''
    updateJob(jobId, { payload: { answer: '' } })
  }
  return fn
}

/** 思考链流式（思考卡内实时刷新）：与 chatSaver 同款节流落盘 payload.thinkingText */
function thinkSaver(jobId: string): Saver {
  let acc = ''
  let lastSave = 0
  const fn = (t: string) => {
    acc += t
    emitJobDelta(jobId, 'thinking', t, acc.length)
    lastSave = persist(jobId, { thinkingText: acc }, lastSave)
  }
  fn.reset = () => {
    acc = ''
    updateJob(jobId, { payload: { thinkingText: '' } })
  }
  return fn
}

/**
 * 生成进度（写手已写字数）：实时推给前端，并落进任务 payload——断线重连、重开应用后前端以服务端为准补回。
 * p=null 是写手收工：清掉 payload 里的进度。每次都喂狗（交稿 / 回改就是真实进展）。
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
 * 改稿后的后台刷新（纪要重写 / 梗概合并 / 事件重抽 / 校对）去抖：一个任务里同一章改几次，只在任务结束时各跑一次。
 * 线上实锤（2026-12-01）：第 7 章在一个聊天任务里被改了 5 次，每改一次就整章重抽 + 校对 + 合并一遍。
 * 任务结束（含取消、失败）也刷新：改过的章正文确实变了，档案不能停在旧版上。
 */
function revisionSink(): { onChapterRevised: (chapterId: string) => void; flush: () => void } {
  const revised = new Set<string>()
  return {
    onChapterRevised: (chapterId) => void revised.add(chapterId),
    flush: () => {
      for (const chapterId of revised) {
        noteRevisedChapter(chapterId)
        noteRevisedForArchive(chapterId)
      }
      revised.clear()
    }
  }
}

/** agent say 落库工厂：工具卡同时实时广播（job:activity） */
function agentSay(
  jobId: string,
  bookId: string
): (content: string, meta?: Record<string, unknown>) => void {
  return (content, meta) => {
    pushMessage({ bookId, role: 'assistant', content, meta: { jobId, ...meta } })
    if (meta?.kind === 'tool') {
      emitJobActivity(jobId, {
        tool: String(meta.tool ?? ''),
        summary: String(meta.summary ?? ''),
        ok: meta.ok !== false
      })
    }
  }
}

/**
 * 暂停落地：任务转 paused（条件写入——停下前已被取消的不覆盖）、续跑状态进 payload、时间轴落一张「已暂停」卡。
 * 看门狗与重启恢复都只认 running：paused 天然不计时、重启后原样保留
 */
function settlePaused(job: Job, state: AgentLoopState): Job | null {
  const paused = finishJob(job.id, {
    state: 'paused',
    payload: { resume: state },
    watchdogAt: 0
  })
  if (paused?.state === 'paused') {
    note(job.id, 'paused', '导演已暂停：手头这一步做完就停了，随时可以继续')
  }
  return paused
}

// ── 各步执行 ─────────────────────────────────────────────────────────────────

/** 写章直通入口（走向卡已废除，用户决策：聊天驱动，agent 自主定走向）。 */
async function runAgentWriteJob(job: Job, signal: AbortSignal): Promise<Job | null> {
  const book = getBook(job.bookId)
  // 续跑的任务直接回到写章流程：书后来开了计划模式也不该让它重新出计划书
  if (book?.planMode && !job.payload.resume) return runPlanJob(job, signal)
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
  const plan = await genChapterPlan(book, job.lineId, job.payload.directionHint ?? '', signal)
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
  // 重试沿用同一个任务：开跑先清掉上一轮写手的进度，免得进度条一上来就报旧字数
  updateJob(job.id, {
    state: 'running',
    step: 'agent',
    watchdogAt: Date.now(),
    error: '',
    payload: { progress: undefined }
  })
  const chapterNo = effectiveChapters(job.lineId).length + 1
  const task = direction.text
    ? `写第 ${chapterNo} 章。作者给出的倾向：${direction.text}。据此定具体走向，按写章任务纪律自主完成全流程。`
    : `写第 ${chapterNo} 章。作者没有给倾向：综合现状卡、伏笔与前文自主定走向，按写章任务纪律自主完成全流程。`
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
      resume: job.payload.resume,
      pauseRequested: () => pausing.has(job.id),
      tools: [...toolDefs(), ...interceptorDefs('chapter')],
      signal,
      onDelta: chatSaver(job.id),
      say: agentSay(job.id, job.bookId),
      onTurn: () => updateJob(job.id, { watchdogAt: Date.now() }),
      onProgress: progressRelay(job.id),
      onChapterRevised: revisions.onChapterRevised,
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
              foreshadowOps: [],
              quickActions: extra.quickActions
            }
          }
        })
        const b2 = getBook(job.bookId)
        if (b2) {
          // 前情梗概后台合并 + 事件时间线后台抽取 + 纪要后台校对（都 fire-and-forget：失败只记日志，绝不让写章任务受影响）
          scheduleStoryRecap(job.lineId)
          scheduleEventExtraction(job.lineId)
          scheduleSummaryProofread(job.lineId)
          const n = effectiveChapters(job.lineId).length
          if (n > 0 && n % 8 === 0) maybeQueueAudit(job.bookId, job.lineId)
        }
      }
    })
    if (result.paused) return settlePaused(job, result.paused)
    return finishJob(job.id, {
      state: 'done',
      step: '',
      payload: { answer: result.text, resume: undefined },
      watchdogAt: 0
    })
  } finally {
    revisions.flush()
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
  replaceChapterContent(revise.chapterId, clean, `改章任务（任务 ${job.id}）`)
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

async function runChatJob(job: Job, signal: AbortSignal): Promise<Job | null> {
  const book = getBook(job.bookId)
  const question = job.payload.question
  if (!book || !question) throw new Error('对话任务缺少参数')
  updateJob(job.id, { state: 'running', step: 'agent', watchdogAt: Date.now(), error: '' })
  // 对话历史投影：只带文本 chat 消息（user+assistant），工具卡/动作不回灌；
  // 本次发言已在入队时落库（带本任务 id），按 id 排除——作者说过一模一样的话也要保留
  const history: ChatMessage[] = listMessages(job.bookId, { limit: 40 })
    .filter((m) => m.meta?.kind === 'chat' && m.meta?.jobId !== job.id)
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
      resume: job.payload.resume,
      pauseRequested: () => pausing.has(job.id),
      onChapterRevised: revisions.onChapterRevised,
      tools: [...toolDefs(), ...interceptorDefs('free')],
      signal,
      onDelta: cs,
      onThinking: ts,
      // chat 白话链路开思考（思考折叠区 UI）；写章/改章链路保持默认 disabled
      thinking: 'enabled',
      say: agentSay(job.id, job.bookId),
      // 聊天里也能派写手整章重写（revise_chapter 的 brief）：同样报字数进度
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
    if (result.paused) return settlePaused(job, result.paused)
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
      payload: { answer: result.text, resume: undefined },
      watchdogAt: 0
    })
  } finally {
    revisions.flush()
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

/**
 * 能暂停的任务：只有跑在 agent 循环里的（聊天；写章任务的 agent 段）。
 * 出计划书、改章、审读、审计、诊断都是一气呵成的几步模型调用，没有「下一步」可停
 */
function pauseRefusal(job: Job): string | null {
  if (job.kind === 'chat') return null
  if (job.kind === 'write') {
    return job.step === 'plan'
      ? '这一步是在出本章计划书，一次模型调用就完成，没法在中途暂停；计划出来后等你过目'
      : null
  }
  const label =
    job.kind === 'revise'
      ? '改章'
      : job.kind === 'review'
        ? '审读'
        : job.kind === 'audit'
          ? '全书审计'
          : job.kind === 'diagnose'
            ? '诊断'
            : `「${job.kind}」`
  return `${label}任务是一气呵成的几步模型调用，中途停不下来；不想等可以取消`
}

/** 暂停：登记请求，agent 循环在下一个安全点（一轮结束 / 一个工具调用结束）停下并转 paused；立即返回，不等停下 */
export function pauseJob(jobId: string): Job {
  const job = requireJob(jobId)
  if (job.state === 'paused') throw new Error('任务已经暂停了')
  if (job.state === 'done' || job.state === 'failed' || job.state === 'cancelled') {
    throw new Error('任务已结束，无法暂停')
  }
  if (job.state !== 'running') throw new Error('任务还没开始跑，开始后再暂停')
  if (!running.has(jobId)) throw new Error('任务不在运行，无法暂停')
  const refusal = pauseRefusal(job)
  if (refusal) throw new Error(refusal)
  pausing.add(jobId)
  return job
}

/** 继续：paused 的任务带着续跑状态重新排队（排在队尾），轮到它时从停下处接着跑 */
export function resumeJob(jobId: string): Job {
  const job = requireJob(jobId)
  if (job.state !== 'paused') throw new Error('任务不在暂停状态，不能继续')
  if (!job.payload.resume)
    throw new Error('这个任务没有留下可续跑的进度，不能继续；可以重试或重新发起')
  if (!getBook(job.bookId)) throw new Error('书不存在')
  const run = runners[job.kind]
  if (!run) throw new Error('该任务不支持继续')
  const queued = updateJob(jobId, { state: 'queued', watchdogAt: 0, error: '' })
  if (queued) emitJob(queued) // 「已暂停」变「排队中」立刻推给手机，不等轮询
  return enqueue(queued ?? job, run)
}

/** 取消（W11：主动取消=作废整章；二次确认由 UI 承担）。已入书的章不动；暂停中的任务同样可取消 */
export function cancelJob(jobId: string): Job {
  const job = requireJob(jobId)
  if (
    job.state !== 'queued' &&
    job.state !== 'running' &&
    job.state !== 'waiting_user' &&
    job.state !== 'paused'
  ) {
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

/** 任务列表不带续跑状态（几十到几百 KB 的对话与草稿，手机端用不着）；要用看 job:get */
function stripResume(job: Job): Job {
  if (job.payload.resume === undefined) return job
  const { resume: _resume, ...payload } = job.payload
  return { ...job, payload }
}

export function listJobsFor(bookId?: string): Job[] {
  return listJobs(bookId).map(stripResume)
}

/** 时间轴补全用：覆盖最近 200 条消息窗口的任务摘要，不带正文等大字段（job:list 只带最近 20 个） */
export function listJobBriefs(bookId?: string): Job[] {
  return listJobs(bookId, 300)
    .map(stripResume)
    .map((job) => {
      const {
        draftText: _draft,
        thinkingText: _thinking,
        answer: _answer,
        ...payload
      } = job.payload
      return { ...job, payload }
    })
}

/** 启动时恢复：上个进程遗留的 running 任务标失败（可重试），排队中的继续跑；暂停中的原样保留（续跑状态在 payload 里） */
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
