import { isInjectableJob } from '@shared/types'
import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { qk, useBook, useJobBriefs, useJobFlow, useMessages } from '../lib/queries'
import { useReadOnlyStore } from '../lib/readonlyStore'
import { useUiStore } from '../lib/uiStore'
import InputBar from './write/InputBar'
import { MessageRow } from './write/MessageRow'
import StatusHead from './write/StatusHead'
import StreamRow from './write/StreamRow'

/**
 * 写作页=聊天时间轴。组件按域拆在 ./write/：
 * StatusHead 现状胶囊（运行中变体=状态+取消）/ MessageRow 消息分派 / JobCard 节点卡（DoneCards 成品、
 * ToolCard 工具）/ InputBar 恒定聊天（开章也靠对话）。
 */
export default function Write() {
  const bookId = useUiStore((s) => s.openBookId) ?? ''
  const qc = useQueryClient()
  const { data: flow } = useJobFlow(bookId)
  const active = flow?.active ?? null
  const { data: messages } = useMessages(bookId, !!active)
  const { data: detail } = useBook(bookId)
  const jobs = flow?.jobs ?? []
  const { data: briefs } = useJobBriefs(bookId)
  // 导演在跑（chat 或写章的导演段）时再发的话会直接插给它，不另起任务——输入框占位据此改口
  const injectable = active ? isInjectableJob(active) : false

  // 乐观消息：点发送立刻上墙（半透明+转圈），服务器确认落库后撤掉由真实消息顶上
  const [pending, setPending] = useState<
    Array<{ id: string; text: string; at: number; failed?: boolean }>
  >([])
  const sendPending = async (text: string, replaceId?: string) => {
    if (replaceId) setPending((l) => l.filter((p) => p.id !== replaceId))
    const id = `pend-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    setPending((l) => [...l, { id, text, at: Date.now() }])
    try {
      // 模式随消息：按点发送那一刻的开关带上 readOnly，之后怎么切都不影响这条任务
      await window.api.job.startChat(bookId, text, useReadOnlyStore.getState().readOnly)
      // 等 messages 拉取完成再撤气泡，避免真实行还没上墙就闪空
      await qc.invalidateQueries({ queryKey: qk.messages(bookId) })
      await qc.invalidateQueries({ queryKey: qk.jobs(bookId) })
      setPending((l) => l.filter((p) => p.id !== id))
    } catch {
      setPending((l) => l.map((p) => (p.id === id ? { ...p, failed: true } : p)))
    }
  }
  // 对账：服务端 userMsg 比请求回执先到（SSE 触头的 invalidate）也撤掉气泡（容忍 30s 时钟偏移）
  useEffect(() => {
    setPending((list) => {
      const rows = (messages ?? []).filter((m) => m.role === 'user')
      const next = list.filter(
        (p) => p.failed || !rows.some((m) => m.content === p.text && m.createdAt >= p.at - 30000)
      )
      return next.length === list.length ? list : next
    })
  }, [messages])

  const refresh = useCallback(() => {
    void qc.invalidateQueries({ queryKey: qk.jobs(bookId) })
    void qc.invalidateQueries({ queryKey: qk.messages(bookId) })
  }, [qc, bookId])
  const refreshAll = useCallback(() => {
    refresh()
    void qc.invalidateQueries({ queryKey: qk.book(bookId) })
    void qc.invalidateQueries({ queryKey: qk.statusCard(bookId) })
  }, [qc, bookId, refresh])

  // 时间轴节点卡：最近的任务带完整数据；更早的用不带正文的摘要补全（否则会退化成白话气泡）
  const jobsById = useMemo(() => {
    const m = new Map(jobs.map((j) => [j.id, j] as const))
    for (const b of briefs ?? []) if (!m.has(b.id)) m.set(b.id, b)
    return m
  }, [jobs, briefs])
  const chaptersById = useMemo(
    () => new Map((detail?.chapters ?? []).map((c) => [c.id, c])),
    [detail?.chapters]
  )

  const listRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)
  const lastTopRef = useRef(0)
  // 内容高度（流式/聚合条）或列表可视高度（键盘弹出收起、输入栏增高）变化：只要用户仍贴底就跟随滚底；
  // 用户往上翻看历史时 onScroll 已把 stickRef 置 false，这里不拽回
  useEffect(() => {
    const content = contentRef.current
    const list = listRef.current
    if (!content || !list) return
    const stick = () => {
      if (!stickRef.current) return
      list.scrollTop = list.scrollHeight
      lastTopRef.current = list.scrollTop
    }
    stick()
    const ro = new ResizeObserver(stick)
    ro.observe(content)
    ro.observe(list)
    return () => ro.disconnect()
  }, [])

  return (
    <div className="flex h-full flex-col">
      <div
        ref={listRef}
        id="write-list"
        className="min-h-0 flex-1 overflow-y-auto no-scrollbar"
        onScroll={(e) => {
          const el = e.currentTarget
          const top = el.scrollTop
          // 只有往上翻才取消跟随：视口变矮时浏览器的滚动锚定也会挪动 scrollTop 并派发 scroll
          // （离底距离随之变大），那不是用户在翻历史，不能据此停跟
          stickRef.current =
            el.scrollHeight - top - el.clientHeight < 120 ||
            (stickRef.current && top >= lastTopRef.current - 1)
          lastTopRef.current = top
        }}
      >
        <StatusHead bookId={bookId} active={active} />
        <div ref={contentRef}>
          {(messages ?? []).map((m) => (
            <MessageRow
              key={m.id}
              msg={m}
              jobsById={jobsById}
              chaptersById={chaptersById}
              refresh={refresh}
            />
          ))}
          {pending.map((p) => (
            <div key={p.id} className="flex justify-end px-4 py-1.5">
              <div className="max-w-[85%] text-right">
                <div
                  className={`rounded-2xl rounded-tr-sm px-3.5 py-2 text-sm leading-relaxed whitespace-pre-wrap text-white ${
                    p.failed ? 'bg-stone-400' : 'bg-orange-600 opacity-65'
                  }`}
                >
                  {p.text}
                </div>
                <div className="mt-0.5 pr-1 text-[10px] text-stone-400">
                  {p.failed ? (
                    <button
                      type="button"
                      className="text-red-500"
                      onClick={() => void sendPending(p.text, p.id)}
                    >
                      发送失败 · 点按重发
                    </button>
                  ) : (
                    <span className="inline-flex items-center gap-1">
                      <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-orange-300" />
                      发送中…
                    </span>
                  )}
                </div>
              </div>
            </div>
          ))}
          {active && (active.state === 'running' || active.state === 'queued') && (
            <StreamRow job={active} />
          )}
        </div>
        <div className="h-3" />
      </div>

      <InputBar
        active={active}
        bookId={bookId}
        injectable={injectable}
        refresh={refreshAll}
        onSend={sendPending}
      />
    </div>
  )
}
