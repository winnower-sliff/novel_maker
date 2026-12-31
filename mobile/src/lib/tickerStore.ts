import { create, type StoreApi, type UseBoundStore } from 'zustand'

/**
 * agent 实时状态（全局唯一）：从组件 useState 上提——
 * 切子页/回桌面再回来不丢进度；SSE 事件全局接线写入（App.tsx）。
 * progress 是写手的字数进度（时间轴底部的进度条）：
 * 清进度只认 job:progress 的 null 与任务离开运行态（App.tsx onUpdate）。
 */

interface TickerState {
  progress: { phase: string; chars: number } | null
  /** chat 白话流式（正文，直播预览；内容一律来自任务快照，见 App.tsx onStream） */
  chatText: string
  chatTotal: number
  /** 思考链流式（折叠区，直播预览；内容一律来自任务快照） */
  thinking: string
  thinkTotal: number
  setProgress: (p: { phase: string; chars: number } | null) => void
  setChatText: (t: string, total?: number) => void
  setThinking: (t: string, total?: number) => void
  reset: () => void
}

const byJob: Record<string, UseBoundStore<StoreApi<TickerState>>> = {}

/** 每个 job 一份独立 ticker 状态（hook 工厂，避免整表订阅引起全列表重渲染） */
export function tickerStore(jobId: string): UseBoundStore<StoreApi<TickerState>> {
  let s = byJob[jobId]
  if (!s) {
    s = create<TickerState>((set) => ({
      progress: null,
      chatText: '',
      chatTotal: 0,
      thinking: '',
      thinkTotal: 0,
      setProgress: (progress) => set({ progress }),
      setChatText: (t, total) => set({ chatText: t, chatTotal: total ?? t.length }),
      setThinking: (t, total) => set({ thinking: t, thinkTotal: total ?? t.length }),
      reset: () => set({ progress: null, chatText: '', chatTotal: 0, thinking: '', thinkTotal: 0 })
    }))
    byJob[jobId] = s
  }
  return s
}
