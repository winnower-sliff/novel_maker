import type { Job } from '@shared/types'
import { useState } from 'react'
import { useReadOnlyStore } from '../../lib/readonlyStore'
import { toastError } from '../../lib/toastStore'
import { useUiStore } from '../../lib/uiStore'

/** 章节完成卡（正文折叠+纪要+模型给的建议钮）。任务触发的快捷入口已删（2026-12-02 用户决策：一切经聊天委托给导演） */
export function ChapterDoneCard({
  job,
  chaptersById,
  refresh
}: {
  job: Job
  chaptersById: Map<string, { id: string; orderNo: number; title: string; wordCount: number }>
  refresh: () => void
}) {
  const setBookSub = useUiStore((s) => s.setBookSub)
  const [expanded, setExpanded] = useState(false)
  const ch = chaptersById.get(job.chapterId ?? '')
  const draft = job.payload.draftText ?? ''
  const recap = job.payload.recap

  return (
    <div className="px-4 py-2">
      <div className="rounded-2xl border border-orange-200 bg-orange-50 p-4">
        <div className="flex items-center justify-between">
          <div className="text-sm font-semibold text-orange-700">✓ 已入书</div>
          {ch && (
            <div className="text-[11px] text-stone-500">
              第 {ch.orderNo} 章 · {ch.title} · {ch.wordCount} 字
            </div>
          )}
        </div>
        {draft && (
          <div className="mt-2.5">
            <div
              className={
                'text-xs leading-relaxed whitespace-pre-wrap text-stone-600 ' +
                (expanded ? '' : 'line-clamp-3')
              }
            >
              {draft}
            </div>
            <button
              type="button"
              className="mt-1 text-[11px] text-orange-700"
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? '收起' : '展开全文'}
            </button>
          </div>
        )}
      </div>
      {recap && (
        <div className="mt-2">
          <RecapCard recap={recap} />
        </div>
      )}
      {job.chapterId && recap?.quickActions?.length ? (
        <div className="mt-2">
          <SuggestionChips
            chapterId={job.chapterId}
            suggestions={recap.quickActions}
            refresh={refresh}
          />
        </div>
      ) : null}
      <button
        type="button"
        className="mt-2 w-full rounded-xl border border-orange-200 py-2.5 text-sm text-stone-700"
        onClick={() => setBookSub('read')}
      >
        去读读这章
      </button>
    </div>
  )
}

/**
 * 模型随章给的 2-3 个建议钮（recap.quickActions）：点一下把建议作为改稿指令交给导演（startRevise）。
 * 入书卡上固定的改章钮与自由输入框已随「一切委托给导演」删掉（2026-12-02 用户决策），只留它们
 */
function SuggestionChips({
  chapterId,
  suggestions,
  refresh
}: {
  chapterId: string
  suggestions: Array<{ label: string; instruction: string }>
  refresh: () => void
}) {
  // 这组钮点了会直接起改稿任务，不经过聊天的只读拦截——只读开着时整组不显示
  const readOnly = useReadOnlyStore((s) => s.readOnly)
  const [busy, setBusy] = useState(false)
  const revise = async (instruction: string) => {
    setBusy(true)
    try {
      await window.api.job.startRevise(chapterId, instruction)
      refresh()
    } catch (e) {
      toastError(e, '改稿失败')
    } finally {
      setBusy(false)
    }
  }
  if (readOnly) return null
  return (
    <div className="flex flex-wrap gap-x-2 gap-y-3">
      {suggestions.map((a) => (
        <button
          key={a.label}
          type="button"
          disabled={busy}
          className="min-h-10 -my-1.5 rounded-full border border-orange-300 bg-orange-100 px-3 py-1.5 text-xs text-orange-800 active:border-orange-600 disabled:opacity-40"
          onClick={() => void revise(a.instruction)}
        >
          {a.label}
        </button>
      ))}
    </div>
  )
}

/** 改章完成卡 */
export function RevisedCard({ job }: { job: Job }) {
  const setBookSub = useUiStore((s) => s.setBookSub)
  const issues = job.payload.lint?.issues ?? []
  return (
    <div className="px-4 py-2">
      <div className="rounded-2xl border border-orange-200 bg-orange-50 p-4">
        <div className="text-sm font-semibold text-orange-700">✓ 改好了（新版本已生效）</div>
        {job.payload.revise && (
          <div className="mt-1 text-[11px] text-stone-500">
            指令：{job.payload.revise.instruction}
          </div>
        )}
        <div className="mt-1 text-[11px] text-stone-500">
          {job.payload.draftWordCount ? `${job.payload.draftWordCount} 字 · ` : ''}
          自检 {issues.length === 0 ? '零问题' : `${issues.length} 条提示`}
        </div>
      </div>
      <button
        type="button"
        className="mt-2 w-full rounded-xl border border-orange-200 py-2.5 text-sm text-stone-700"
        onClick={() => setBookSub('read')}
      >
        去读读这章
      </button>
    </div>
  )
}

/** 本章纪要卡 */
export function RecapCard({ recap }: { recap: NonNullable<Job['payload']['recap']> }) {
  return (
    <div className="rounded-2xl border border-orange-100 bg-white p-4">
      <div className="mb-2 text-xs font-semibold text-stone-500">本章纪要</div>
      <div className="text-xs leading-relaxed text-stone-600">{recap.summary}</div>
      {recap.stateChanges.length > 0 && (
        <div className="mt-3 border-t border-orange-100/70 pt-2">
          <div className="mb-1 text-[11px] text-stone-500">人物动向</div>
          {recap.stateChanges.map((sc, i) => (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: 静态展示片段，无行内状态
              key={i}
              className="text-xs text-stone-500"
            >
              <span className="text-stone-600">{sc.name}</span>
              {typeof sc.patch.location === 'string' && <span> · {sc.patch.location}</span>}
              {typeof sc.patch.mood === 'string' && <span> · {sc.patch.mood}</span>}
            </div>
          ))}
        </div>
      )}
      {recap.foreshadowOps.length > 0 && (
        <div className="mt-3 border-t border-orange-100/70 pt-2">
          <div className="mb-1 text-[11px] text-stone-500">伏笔</div>
          {recap.foreshadowOps.map((f, i) => (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: 静态展示片段，无行内状态
              key={i}
              className="text-xs text-orange-700/80"
            >
              {f.op === 'plant' ? '埋下' : f.op === 'plan' ? '计划' : '回收'} · {f.title}
            </div>
          ))}
        </div>
      )}
      {recap.cardOps.length > 0 && (
        <div className="mt-3 border-t border-orange-100/70 pt-2">
          <div className="mb-1 text-[11px] text-stone-500">设定沉淀</div>
          {recap.cardOps.map((c, i) => (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: 静态展示片段，无行内状态
              key={i}
              className="text-xs text-stone-500"
            >
              {c.op === 'create' ? '新增' : c.op === 'update' ? '更新' : '删除'} · {c.title}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
