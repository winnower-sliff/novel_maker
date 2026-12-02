import type { Job } from '@shared/types'
import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { BottomSheet } from '../../components/BottomSheet'
import { qk, useBook, useStatusCard } from '../../lib/queries'
import { toastError } from '../../lib/toastStore'

/** 顶部现状摘要（一行胶囊，点开展开；随流滚走）。任务在途变体：状态 + 暂停 / 继续 / 取消。 */
export default function StatusHead({ bookId, active }: { bookId: string; active?: Job | null }) {
  const { data: card } = useStatusCard(bookId)
  const { data: detail } = useBook(bookId)
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const [planBusy, setPlanBusy] = useState(false)
  const [cancelConfirm, setCancelConfirm] = useState(false)
  /** 已请求暂停、还在等它把手头这步做完的任务 */
  const [pausing, setPausing] = useState<string | null>(null)
  const [pauseBusy, setPauseBusy] = useState(false)

  const planMode = detail?.book.planMode ?? false
  const togglePlan = async () => {
    setPlanBusy(true)
    try {
      await window.api.book.update(bookId, { planMode: !planMode })
      await qc.invalidateQueries({ queryKey: ['book'] })
    } finally {
      setPlanBusy(false)
    }
  }

  const live =
    active && (active.state === 'running' || active.state === 'queued' || active.state === 'paused')
      ? active
      : null
  if (live) {
    const cancel = async () => {
      setCancelConfirm(false)
      await window.api.job.cancel(live.id)
      await qc.invalidateQueries({ queryKey: qk.jobs(bookId) })
    }
    // 只有跑在 agent 循环里的任务能停：聊天，写章任务的 agent 段；出计划书 / 改章 / 审读一气呵成，没有「下一步」可停
    const pausable = live.kind === 'chat' || (live.kind === 'write' && live.step === 'agent')
    const waitingToPause = live.state === 'running' && pausing === live.id
    const pause = async () => {
      setPauseBusy(true)
      try {
        await window.api.job.pause(live.id)
        setPausing(live.id)
      } catch (e) {
        toastError(e, '暂停失败')
      } finally {
        setPauseBusy(false)
      }
    }
    const resume = async () => {
      setPauseBusy(true)
      try {
        await window.api.job.resume(live.id)
      } catch (e) {
        toastError(e, '继续失败')
      } finally {
        setPauseBusy(false)
        await qc.invalidateQueries({ queryKey: qk.jobs(bookId) })
      }
    }
    const status =
      live.state === 'queued'
        ? '排队中，前一个任务完成后自动开始'
        : live.state === 'paused'
          ? '已暂停，随时可以继续'
          : waitingToPause
            ? '做完手头这一步就暂停…'
            : runText(live)
    // 命中区撑到 40px（负 margin 抵消占位、横向补内边距）：胶囊看着还是一行小字，手指好点
    const action =
      '-my-2.5 flex min-h-10 min-w-10 shrink-0 items-center justify-center px-2.5 text-[11px] disabled:opacity-50'
    return (
      <div className="px-4 pt-3">
        <div className="flex items-center gap-2 rounded-full border border-orange-200 bg-orange-50 px-3.5 py-1.5">
          <span
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${
              live.state === 'paused' ? 'bg-stone-400' : 'animate-pulse bg-orange-500'
            }`}
          />
          <span className="min-w-0 flex-1 truncate text-[11px] text-orange-700">{status}</span>
          {live.state === 'paused' ? (
            <button
              type="button"
              disabled={pauseBusy}
              className={`${action} font-medium text-orange-700`}
              onClick={() => void resume()}
            >
              继续
            </button>
          ) : live.state === 'running' && pausable && !waitingToPause ? (
            <button
              type="button"
              disabled={pauseBusy}
              className={`${action} font-medium text-orange-700`}
              onClick={() => void pause()}
            >
              暂停
            </button>
          ) : null}
          <button
            type="button"
            className={`${action} text-stone-400 underline underline-offset-2`}
            onClick={() => (live.kind === 'chat' ? void cancel() : setCancelConfirm(true))}
          >
            取消
          </button>
        </div>
        {cancelConfirm && (
          <BottomSheet onClose={() => setCancelConfirm(false)}>
            <div className="mb-1 text-sm font-medium text-red-600">
              {live.kind === 'write' ? '取消将中断本次写作' : '取消将作废本次改章（原章不受影响）'}
            </div>
            {live.kind === 'write' && (
              <div className="mb-4 text-xs text-stone-500">
                未定稿的内容不会入书；已入书的章节不受影响。
              </div>
            )}
            <div className="flex gap-3">
              <button
                type="button"
                className="flex-1 rounded-xl border border-orange-200 py-2.5 text-sm text-stone-500"
                onClick={() => setCancelConfirm(false)}
              >
                继续写
              </button>
              <button
                type="button"
                className="flex-1 rounded-xl bg-red-600 py-2.5 text-sm font-medium"
                onClick={() => void cancel()}
              >
                作废
              </button>
            </div>
          </BottomSheet>
        )}
      </div>
    )
  }

  if (!card) return null
  return (
    <div className="px-4 pt-3">
      <button
        type="button"
        className="flex w-full items-center gap-2 rounded-full border border-orange-100 bg-white/70 px-3.5 py-1.5 text-left"
        onClick={() => setOpen(!open)}
      >
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-orange-400" />
        <span className="min-w-0 flex-1 truncate text-[11px] text-stone-500">
          {card.lineName} · 第 {card.chapterCount + 1} 章
          {card.characters.length > 0 &&
            ` · ${card.characters
              .slice(0, 3)
              .map((c) => c.name)
              .join('/')}`}
          {card.openForeshadows.length > 0 && ` · 未闭合伏笔 ${card.openForeshadows.length}`}
        </span>
        <span className="shrink-0 text-[10px] text-stone-300">{open ? '▲' : '▼'}</span>
      </button>
      {open && (
        <div className="mt-2 rounded-2xl border border-orange-100 bg-white/60 p-3.5">
          <button
            type="button"
            disabled={planBusy}
            onClick={() => void togglePlan()}
            className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-[11px] disabled:opacity-50 ${
              planMode ? 'bg-orange-600 text-white' : 'border border-orange-200 text-stone-500'
            }`}
          >
            <span>先计划（写章前先出计划书，过目后再动笔）</span>
            <span>{planMode ? '已开' : '关'}</span>
          </button>
          {card.characters.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {card.characters.slice(0, 6).map((c) => (
                <span
                  key={c.name}
                  className="rounded-full bg-orange-100 px-2 py-0.5 text-[11px] text-stone-600"
                >
                  {c.name}
                </span>
              ))}
            </div>
          )}
          {card.openForeshadows.length > 0 && (
            <div className="mt-2 text-[11px] text-stone-500">
              未闭合伏笔 {card.openForeshadows.length} 条
              {card.openForeshadows.slice(0, 2).map((f) => (
                <span key={f.title} className="text-orange-700/80">
                  {' '}
                  · {f.title}
                </span>
              ))}
            </div>
          )}
        </div>
      )}
      {card.staleDays != null && card.staleDays > 7 && (
        <div className="mt-2 rounded-xl border border-orange-200 bg-orange-50 p-3 text-xs leading-relaxed text-orange-700">
          已 {card.staleDays} 天没写。翻翻「阅读」接上前情，或直接开写——导演会在走向里帮你接上。
        </div>
      )}
    </div>
  )
}

function runText(job: Job): string {
  if (job.kind === 'chat') return '导演正在回话'
  if (job.kind === 'revise') return '正在改章'
  if (job.kind === 'review') return '正在审读上一章'
  if (job.kind === 'audit') return '正在全书审计'
  if (job.kind === 'diagnose') return '正在诊断'
  return '导演正在写'
}
