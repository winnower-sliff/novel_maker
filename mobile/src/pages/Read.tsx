import type { Chapter } from '@shared/types'
import { useQuery } from '@tanstack/react-query'
import { type PointerEvent as ReactPointerEvent, useEffect, useRef, useState } from 'react'
import { BottomSheet } from '../components/BottomSheet'
import { ErrorBox } from '../components/ErrorBox'
import { loadJson, saveJson } from '../lib/persist'
import { useBook } from '../lib/queries'
import { type Appearance, applySystemBars } from '../lib/systemBars'
import { errorText, toastError } from '../lib/toastStore'
import { useUiStore } from '../lib/uiStore'

const THEME_BG: Record<Appearance, string> = {
  sepia: 'bg-[#f4ecd8] text-[#433422]',
  light: 'bg-white text-stone-800',
  dark: 'bg-[#1c1917] text-[#d6cfc4]'
}

/** 段落切分：空行分段；段内换行保留 */
function splitParagraphs(content: string): string[] {
  return content
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
}

export default function Read() {
  const openBookId = useUiStore((s) => s.openBookId) ?? ''
  const setBookSub = useUiStore((s) => s.setBookSub)
  const setReaderDark = useUiStore((s) => s.setReaderDark)
  const { data, error, isError, refetch } = useBook(openBookId)
  const [chapterId, setChapterId] = useState<string | null>(null)
  /** 最近一次成功打开的章：切章拉取中 / 失败时屏幕上留在这一章 */
  const [lastGood, setLastGood] = useState<Chapter | null>(null)
  const [fontSize, setFontSize] = useState(17)
  const [theme, setTheme] = useState<Appearance>('sepia')
  const [showSettings, setShowSettings] = useState(false)
  const [listOpen, setListOpen] = useState(true)
  const [segmentMode, setSegmentMode] = useState(false)
  const [segTarget, setSegTarget] = useState<string | null>(null)
  const [segText, setSegText] = useState('')
  const boxRef = useRef<HTMLDivElement>(null)
  // 阅读进度条：top = 已滚比例，thumb = 可视区占内容比例（内容不足一屏时为 null）
  const [scrollState, setScrollState] = useState<{ top: number; thumb: number } | null>(null)
  // 按章记忆的已滚比例（0~1）：切页回来 / 翻回读过的一章都还原到上回的位置
  const scrollMapRef = useRef<Record<string, number>>({})
  // 滚动位置节流落盘的计时器（滚动停约 500ms 写一次）
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 夜间主题：同一个开关（阅读主题）也管目录、字号面板、按钮与弹层的深浅两套类名
  const dark = theme === 'dark'
  const tone = (light: string, night: string) => (dark ? night : light)

  const book = data?.book
  const activeLineId = book?.activeLineId ?? ''

  // 阅读偏好与进度恢复（listOpen 一起记：退出时在目录，回来还在目录；章 id 仍保留，
  // 下次点开还是那一章）。旧存档没有 listOpen 时维持老行为——有 chapterId 直接进阅读页
  useEffect(() => {
    loadJson<{
      chapterId?: string
      fontSize?: number
      theme?: Appearance
      listOpen?: boolean
      scrollMap?: Record<string, number>
    }>(`read:${openBookId}`).then((saved) => {
      if (!saved) return
      if (saved.fontSize) setFontSize(saved.fontSize)
      if (saved.theme && saved.theme in THEME_BG) setTheme(saved.theme)
      if (saved.scrollMap) scrollMapRef.current = saved.scrollMap
      if (saved.chapterId) setChapterId(saved.chapterId)
      setListOpen(saved.listOpen ?? !saved.chapterId)
    })
  }, [openBookId])

  // 正文：以当前章为键的单一查询——续读、目录点开、上一章 / 下一章、失败重试都走它，
  // 同一章在途的请求由查询缓存合并，不会重复发。
  // staleTime 归零：每次回到某一章都后台刷新一次（缓存先上屏不闪空白），改章后不会盯着旧内容
  const chapterQuery = useQuery({
    queryKey: ['chapter', chapterId ?? ''],
    queryFn: async (): Promise<Chapter | null> => window.api.chapter.get(chapterId as string),
    enabled: !!chapterId,
    staleTime: 0
  })
  const fetched = chapterQuery.data
  // 想看的章还没拿到（拉取中 / 失败）时，屏幕上留在最近一次成功打开的那一章
  const chapter = fetched === undefined ? lastGood : fetched
  // 正文拉取失败：手里没有可显示的章 → 整页错误框；还停在上一章 → 顶栏下挂一条可重试的提示
  const loadFailed = !!chapterId && chapterQuery.isError
  const retry = () => void chapterQuery.refetch()

  // 记住最近一次成功打开的章（目录里不记：没在看的章不算「当前章」）
  useEffect(() => {
    if (fetched && !listOpen) setLastGood(fetched)
  }, [fetched, listOpen])

  // 章已被删（查不到）：回目录
  useEffect(() => {
    if (fetched === null) setListOpen(true)
  }, [fetched])

  const persist = (patch: {
    chapterId?: string
    fontSize?: number
    theme?: Appearance
    listOpen?: boolean
  }) => {
    saveJson(`read:${openBookId}`, {
      chapterId: patch.chapterId ?? chapterId ?? undefined,
      fontSize: patch.fontSize ?? fontSize,
      theme: patch.theme ?? theme,
      listOpen: patch.listOpen ?? listOpen,
      scrollMap: scrollMapRef.current
    })
  }

  /** 切到某一章。键没变时查询不会自己重拉（比如失败后再点同一章），这里补一次 */
  const go = (id: string) => {
    persist({ chapterId: id, listOpen: false })
    if (id !== chapterId) setChapterId(id)
    else if (!chapterQuery.isFetching) void chapterQuery.refetch()
  }
  /** 回目录：屏幕上不再有「当前章」；已保存的章与各章位置不动，回来还接得上 */
  const backToList = () => {
    persist({ listOpen: true })
    setListOpen(true)
    setLastGood(null)
  }

  useEffect(() => {
    applySystemBars(theme)
    setReaderDark(theme === 'dark')
    // 离开阅读页（切子页 / 退回书架）把系统栏还给应用主界面，
    // 否则纸色 / 夜间的状态栏会一直带到别的页面
    return () => applySystemBars('light')
  }, [theme, setReaderDark])

  // 章上屏定位：这章有位置记忆就还原到上回读到的地方，没读过回章首——
  // 滚动容器是 BookWorkspace 的 <main>（正文 div 自身不滚），不归位会把上一章的
  // 滚动位置带进下一章。内容高度可能晚到（缓存先上屏、后台刷新后重排）：
  // 开一小段窗，尺寸一变就重新归位，窗关了就不再打断用户滚动
  const shownId = listOpen ? null : chapter?.id
  useEffect(() => {
    if (!shownId) return
    const el = boxRef.current?.closest('main')
    if (!el) return
    const ratio = scrollMapRef.current[shownId]
    let settling = true
    const apply = () => {
      const max = el.scrollHeight - el.clientHeight
      el.scrollTop = max > 0 && ratio ? ratio * max : 0
    }
    requestAnimationFrame(() => requestAnimationFrame(apply))
    const ro = new ResizeObserver(() => {
      if (settling) apply()
    })
    ro.observe(el)
    if (boxRef.current) ro.observe(boxRef.current)
    const timer = setTimeout(() => {
      settling = false
      ro.disconnect()
    }, 1500)
    return () => {
      clearTimeout(timer)
      ro.disconnect()
    }
  }, [shownId])

  // 阅读进度条：跟随 BookWorkspace 的 <main> 滚动，更新拇指位置与高度；
  // 顺带把当前章的已滚比例记进 scrollMap（节流 500ms 落一次盘，切页回来就接得上）
  useEffect(() => {
    if (listOpen || !shownId) {
      setScrollState(null)
      return
    }
    const el = boxRef.current?.closest('main')
    if (!el) return
    const update = () => {
      const max = el.scrollHeight - el.clientHeight
      if (max > 0) {
        const ratio = el.scrollTop / max
        setScrollState({ top: ratio, thumb: Math.max(0.05, el.clientHeight / el.scrollHeight) })
        scrollMapRef.current[shownId] = ratio
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
        saveTimerRef.current = setTimeout(() => {
          saveTimerRef.current = null
          saveJson(`read:${openBookId}`, {
            chapterId: shownId,
            fontSize,
            theme,
            listOpen,
            scrollMap: scrollMapRef.current
          })
        }, 500)
      } else {
        setScrollState(null)
      }
    }
    update()
    el.addEventListener('scroll', update, { passive: true })
    // 字号 / 窗口变化只改内容高度、不触发滚动事件，用 ResizeObserver 补一次重算
    const ro = new ResizeObserver(update)
    ro.observe(el)
    if (boxRef.current) ro.observe(boxRef.current)
    return () => {
      el.removeEventListener('scroll', update)
      ro.disconnect()
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
      }
    }
  }, [fontSize, listOpen, openBookId, shownId, theme])

  if (isError && !book) {
    return <ErrorBox error={error} onRetry={() => refetch()} dark={dark} />
  }

  if (!book) return <div className="py-20 text-center text-sm text-stone-400">加载中…</div>

  // 想看的章还没上屏：拉取中不闪目录；拉取失败给错误框（已保存的阅读进度不动，下次进来还会续上）
  if (!listOpen && chapterId && !chapter) {
    if (loadFailed) {
      return (
        <div className="py-6">
          <ErrorBox error={chapterQuery.error} onRetry={retry} dark={dark} />
          <div className="text-center">
            <button
              type="button"
              className={`min-h-10 px-6 py-2.5 text-sm ${tone('text-stone-500 active:text-stone-800', 'text-stone-400 active:text-stone-200')}`}
              onClick={backToList}
            >
              回目录
            </button>
          </div>
        </div>
      )
    }
    return <div className="py-20 text-center text-sm opacity-40">正在打开上一回读到的章节…</div>
  }

  // 目录视图：本线章节 + 分叉标记
  if (listOpen || !chapter) {
    const lineNames = new Map((data?.lines ?? []).map((l) => [l.id, l.name]))
    const chapters = (data?.chapters ?? []).filter((c) => c.lineId === activeLineId)
    const open = (id: string) => {
      setLastGood(null)
      setListOpen(false)
      go(id)
    }
    return (
      <div className="px-4 py-4">
        <div className={`mb-3 text-sm font-semibold ${tone('text-stone-600', 'text-stone-300')}`}>
          目录{' '}
          <span className="ml-1 text-xs font-normal text-stone-400">
            {lineNames.get(activeLineId)}
          </span>
        </div>
        <div className="space-y-1.5">
          {chapters.map((c) => (
            <button
              key={c.id}
              type="button"
              className={`flex w-full items-baseline gap-3 rounded-xl px-4 py-3 text-left ${tone('bg-white active:bg-orange-100', 'bg-white/5 active:bg-white/10')}`}
              onClick={() => open(c.id)}
            >
              <span className="w-8 shrink-0 text-xs text-stone-400">{c.orderNo}</span>
              <span className="min-w-0 flex-1 truncate text-sm">{c.title}</span>
              <span className="shrink-0 text-[11px] text-stone-400">{c.wordCount} 字</span>
            </button>
          ))}
          {chapters.length === 0 && (
            <div className="py-16 text-center text-sm text-stone-400">还没写章节</div>
          )}
        </div>
      </div>
    )
  }

  // 正文视图
  const lineChapters = (data?.chapters ?? []).filter((c) => c.lineId === activeLineId)
  const chIdx = lineChapters.findIndex((c) => c.id === chapter.id)
  const isLast = chIdx === lineChapters.length - 1
  const prev = () => {
    const p = lineChapters[chIdx - 1]
    if (p) go(p.id)
  }
  const next = () => {
    const n = lineChapters[chIdx + 1]
    if (n) go(n.id)
    else backToList()
  }
  /** 在进度条上按下 / 拖动：跳到对应位置 */
  const jumpScroll = (e: ReactPointerEvent<HTMLDivElement>) => {
    const el = boxRef.current?.closest('main')
    if (!el) return
    const max = el.scrollHeight - el.clientHeight
    if (max <= 0) return
    const rect = e.currentTarget.getBoundingClientRect()
    const ratio = Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height))
    el.scrollTop = ratio * max
  }

  return (
    <div className={`min-h-full ${THEME_BG[theme]}`}>
      <div className="sticky top-0 z-10 bg-inherit">
        {/* 小按钮视觉不变、命中区域撑到 40px：多出来的高度用负 margin 抵消占位 */}
        <div className="flex items-center justify-between px-4 py-2.5">
          <button
            type="button"
            className="-my-2 min-h-10 rounded-lg px-2 py-1 text-xs opacity-60"
            onClick={backToList}
          >
            ← 目录
          </button>
          <span className="min-w-0 flex-1 truncate px-2 text-center text-xs opacity-50">
            {chIdx + 1}/{lineChapters.length} · 第 {chapter.orderNo} 章 · {chapter.title}
          </span>
          <button
            type="button"
            className="-mx-[5px] -my-2 min-h-10 min-w-10 rounded-lg px-2 py-1 text-xs opacity-60"
            onClick={() => setShowSettings((v) => !v)}
          >
            Aa
          </button>
        </div>
        {/* 切章 / 刷新失败的提示挂在吸顶栏里：读到章末按「下一章」失败也看得见，随手能重试 */}
        {loadFailed && (
          <div
            role="alert"
            className={`mx-4 mb-2 flex items-center gap-3 rounded-xl border px-3 py-2 text-xs ${tone('border-red-200 bg-red-50 text-red-700', 'border-red-900 bg-red-950/40 text-red-300')}`}
          >
            <span className="min-w-0 flex-1 leading-relaxed">
              {fetched
                ? '正文没能刷新，先显示之前打开的内容：'
                : '没能切换章节，还停在当前这一章：'}
              {errorText(chapterQuery.error)}
            </span>
            <button
              type="button"
              className={`min-h-10 shrink-0 rounded-lg border px-3 ${tone('border-red-200 active:bg-red-100', 'border-red-800 active:bg-red-900/40')}`}
              onClick={retry}
            >
              重试
            </button>
          </div>
        )}
      </div>

      {showSettings && (
        <div
          className={`mx-4 mb-2 rounded-xl border p-3 ${tone('border-orange-200 bg-orange-50', 'border-stone-700 bg-white/5')}`}
        >
          <div className="mb-2 flex items-center gap-3">
            <span className="text-xs opacity-60">字号</span>
            {[15, 17, 19, 21, 23].map((s) => (
              <button
                key={s}
                type="button"
                className="-mx-[3.5px] -my-2 flex min-h-10 min-w-10 items-center justify-center"
                onClick={() => {
                  setFontSize(s)
                  persist({ fontSize: s })
                }}
              >
                <span
                  className={
                    'rounded-lg px-2.5 py-1 text-xs ' +
                    (fontSize === s
                      ? 'bg-orange-600 text-white'
                      : tone('bg-orange-100', 'bg-white/10'))
                  }
                >
                  {s}
                </span>
              </button>
            ))}
          </div>
          <div className="flex items-center gap-3">
            <span className="text-xs opacity-60">主题</span>
            {(['sepia', 'light', 'dark'] as Appearance[]).map((t) => (
              <button
                key={t}
                type="button"
                className="-my-2 flex min-h-10 items-center justify-center"
                onClick={() => {
                  setTheme(t)
                  persist({ theme: t })
                }}
              >
                <span
                  className={
                    'rounded-lg px-2.5 py-1 text-xs ' +
                    (theme === t
                      ? 'bg-orange-600 text-white'
                      : tone('bg-orange-100', 'bg-white/10'))
                  }
                >
                  {t === 'sepia' ? '护眼' : t === 'light' ? '日间' : '夜间'}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      <div ref={boxRef} className="px-6 pb-16">
        <h1 className="mb-6 pt-4 text-center text-lg font-semibold">{chapter.title}</h1>
        <div className="leading-8" style={{ fontSize }}>
          {splitParagraphs(chapter.content).map((p, i) =>
            segmentMode ? (
              <button
                // biome-ignore lint/suspicious/noArrayIndexKey: 静态展示片段，无行内状态
                key={i}
                type="button"
                className="mb-4 w-full rounded-lg px-2 py-1 text-left indent-8 ring-1 ring-transparent active:ring-orange-500/60"
                onClick={() => {
                  setSegTarget(p)
                  setSegText('')
                }}
              >
                {p}
              </button>
            ) : (
              <p
                // biome-ignore lint/suspicious/noArrayIndexKey: 静态展示片段，无行内状态
                key={i}
                className="mb-4 whitespace-pre-wrap indent-8"
              >
                {p}
              </p>
            )
          )}
        </div>

        {/* 选段修改模式下的底部提示条 */}
        {segmentMode && (
          <div className="sticky bottom-0 -mx-6 mb-4 flex items-center justify-between bg-inherit px-6 py-3">
            <span className="text-xs opacity-60">点选要改的段落</span>
            <button
              type="button"
              className="-my-[5px] flex min-h-10 shrink-0 items-center"
              onClick={() => setSegmentMode(false)}
            >
              <span
                className={`rounded-lg border px-3 py-1.5 text-xs ${tone('border-orange-200', 'border-stone-600')}`}
              >
                退出选段
              </span>
            </button>
          </div>
        )}

        <div className="mt-3 flex gap-3">
          <button
            type="button"
            className="-my-px flex min-h-10 flex-1 items-center"
            onClick={() => setSegmentMode((v) => !v)}
          >
            <span
              className={
                'w-full rounded-xl border py-2.5 text-center text-xs ' +
                (segmentMode
                  ? tone(
                      'border-orange-600 font-medium text-orange-600',
                      'border-orange-500 font-medium text-orange-400'
                    )
                  : tone('border-orange-200 opacity-70', 'border-stone-600'))
              }
            >
              选段修改
            </span>
          </button>
        </div>

        <div className="mt-10 mb-4 flex gap-3">
          <button
            type="button"
            className={`flex-1 rounded-xl border py-2.5 text-sm ${tone('border-orange-200 opacity-70', 'border-stone-600')}`}
            onClick={prev}
          >
            上一章
          </button>
          {isLast ? (
            <button
              type="button"
              className={`flex-1 rounded-xl border py-2.5 text-sm font-medium ${tone('border-orange-600 text-orange-600', 'border-orange-500 text-orange-400')}`}
              onClick={next}
            >
              已是最新 · 回目录
            </button>
          ) : (
            <button
              type="button"
              className="flex-1 rounded-xl bg-orange-600 py-2.5 text-sm font-medium text-white"
              onClick={next}
            >
              下一章
            </button>
          )}
        </div>
      </div>

      {/* 选段修改弹层 */}
      {segTarget && (
        <BottomSheet
          onClose={() => setSegTarget(null)}
          bodyClass="max-h-[70vh] overflow-y-auto"
          dark={dark}
        >
          <div className={`mb-2 text-xs ${tone('text-stone-500', 'text-stone-400')}`}>
            选中段落：
          </div>
          <div
            className={`mb-3 line-clamp-3 rounded-lg p-2.5 text-xs leading-relaxed ${tone('bg-orange-100 text-stone-500', 'bg-white/10 text-stone-300')}`}
          >
            {segTarget}
          </div>
          <textarea
            className={`mb-3 min-h-20 w-full resize-none rounded-xl border px-3 py-2.5 text-sm outline-none ${tone('border-orange-100 bg-white focus:border-orange-700', 'border-stone-700 bg-white/5 placeholder:text-stone-500 focus:border-orange-500')}`}
            placeholder="这一段要怎么改？"
            value={segText}
            onChange={(e) => setSegText(e.target.value)}
          />
          <div className="flex gap-3">
            <button
              type="button"
              className={`flex-1 rounded-xl border py-2.5 text-sm ${tone('border-orange-200 text-stone-500', 'border-stone-600 text-stone-400')}`}
              onClick={() => setSegTarget(null)}
            >
              取消
            </button>
            {/* 夜间下面板字色是浅的，落在橙色按钮上看不清：跟「下一章」一样用白字 */}
            <button
              type="button"
              disabled={!segText.trim()}
              className={`flex-1 rounded-xl bg-orange-600 py-2.5 text-sm font-medium disabled:opacity-40 ${dark ? 'text-white' : ''}`}
              onClick={async () => {
                const target = segTarget
                const instruction = segText.trim()
                setSegTarget(null)
                setSegmentMode(false)
                try {
                  await window.api.job.startRevise(chapter.id, instruction, target)
                  setBookSub('write')
                } catch (e) {
                  toastError(e, '修改失败')
                }
              }}
            >
              改这段
            </button>
          </div>
        </BottomSheet>
      )}

      {/* 阅读进度条 + 上/下一章快捷键：只在正文视图、非选段模式下显示 */}
      {!listOpen && chapter && !segmentMode && (
        <>
          {scrollState && (
            <div
              className="fixed inset-y-0 right-0 z-30 w-4 touch-none"
              onPointerDown={jumpScroll}
              onPointerMove={(e) => e.buttons === 1 && jumpScroll(e)}
            >
              <div
                className="absolute left-1/2 w-[3px] -translate-x-1/2 rounded-full bg-orange-500/50"
                style={{
                  top: `${scrollState.top * (1 - scrollState.thumb) * 100}%`,
                  height: `${scrollState.thumb * 100}%`
                }}
              />
            </div>
          )}
          <div className="fixed bottom-24 right-3 z-30 flex flex-col gap-1.5">
            <button
              type="button"
              disabled={chIdx <= 0}
              onClick={prev}
              className={`rounded-full px-3 py-2 text-xs shadow ${tone(
                'bg-stone-900/45 text-white',
                'bg-white/15 text-white'
              )} ${chIdx <= 0 ? 'opacity-30' : ''}`}
            >
              上一章
            </button>
            <button
              type="button"
              onClick={next}
              className={`rounded-full px-3 py-2 text-xs shadow ${tone(
                'bg-stone-900/45 text-white',
                'bg-white/15 text-white'
              )}`}
            >
              {isLast ? '回目录' : '下一章'}
            </button>
          </div>
        </>
      )}

      {/* 版本回看已随「改章不留档」拆除 */}
    </div>
  )
}
