import type { Card, Character, Foreshadow } from '@shared/types'
import { useMemo, useState } from 'react'
import { ErrorBox } from '../components/ErrorBox'
import { Markdown } from '../components/Markdown'
import { useBook, useCards, useCharacters, useForeshadows } from '../lib/queries'
import { toastError } from '../lib/toastStore'
import { useUiStore } from '../lib/uiStore'

/** 内置类别 slug（顺序=筛选栏顺序）；自定义类别原名直显 */
const KIND_LABEL: Record<string, string> = {
  all: '全部',
  geography: '地理',
  faction: '势力',
  history: '历史',
  power: '力量体系',
  item: '物品',
  custom: '其他'
}
const BUILTIN_KINDS = ['geography', 'faction', 'history', 'power', 'item', 'custom']
const kindLabel = (k: string) => KIND_LABEL[k] ?? k

export default function Cards() {
  const openBookId = useUiStore((s) => s.openBookId) ?? ''
  const { data, error, isError, refetch } = useBook(openBookId)
  const [seg, setSeg] = useState<'cards' | 'characters' | 'foreshadows'>('cards')
  const lineId = data?.book.activeLineId ?? ''

  if (isError && !data) {
    return <ErrorBox error={error} onRetry={() => refetch()} />
  }

  return (
    <div className="px-4 py-4">
      <div className="mb-4 flex rounded-xl bg-white p-1">
        {(
          [
            ['cards', '设定卡'],
            ['characters', '人物'],
            ['foreshadows', '伏笔']
          ] as const
        ).map(([k, label]) => (
          // 外层撑到 40px 命中区域（负 margin 抵消占位），内层保持 32px 的选中胶囊
          <button
            key={k}
            type="button"
            className="-my-1 flex min-h-10 flex-1 items-center justify-center"
            onClick={() => setSeg(k)}
          >
            <span
              className={
                'w-full rounded-lg py-2 text-xs ' +
                (seg === k ? 'bg-orange-600 text-white' : 'text-stone-500')
              }
            >
              {label}
            </span>
          </button>
        ))}
      </div>
      {!lineId ? (
        <div className="py-16 text-center text-sm text-stone-400">加载中…</div>
      ) : seg === 'cards' ? (
        <CardsList lineId={lineId} />
      ) : seg === 'characters' ? (
        <CharactersList lineId={lineId} />
      ) : (
        <ForeshadowsList lineId={lineId} chapters={data?.chapters ?? []} />
      )}
    </div>
  )
}

async function toggleCardPin(card: Card) {
  await window.api.card.save({
    id: card.id,
    lineId: card.lineId,
    title: card.title,
    pinned: !card.pinned
  })
}

/** 小写操作（钉选等）统一兜底：失败弹提示，不让一次点击静默无效 */
async function attempt(fn: () => Promise<void> | void, failText: string): Promise<void> {
  try {
    await fn()
  } catch (e) {
    toastError(e, failText)
  }
}

/** 详情区底部删除条：两步确认（服务端删前自动快照，误删可从备份库找回） */
function DeleteBar({ label, onConfirm }: { label: string; onConfirm: () => Promise<void> | void }) {
  const [arming, setArming] = useState(false)
  const [busy, setBusy] = useState(false)
  if (!arming)
    return (
      <div className="mt-3 flex justify-end">
        {/* 负 margin 抵消撑高的部分：文字位置与行高不变，点击区域 40px */}
        <button
          type="button"
          className="-my-3 flex min-h-10 min-w-10 items-center justify-end text-[11px] text-stone-400"
          onClick={() => setArming(true)}
        >
          删除
        </button>
      </div>
    )
  return (
    <div className="mt-3 flex items-center gap-2">
      <span className="flex-1 text-[11px] text-red-600">删除{label}？不可恢复</span>
      <button
        type="button"
        disabled={busy}
        className="-my-1.5 flex min-h-10 items-center disabled:opacity-50"
        onClick={async () => {
          setBusy(true)
          try {
            await onConfirm()
          } catch (e) {
            // 失败时停在确认态：作者可以直接再点一次，或点取消
            toastError(e, '删除失败')
          } finally {
            setBusy(false)
          }
        }}
      >
        <span className="rounded-lg bg-red-100 px-2.5 py-1.5 text-[11px] text-red-600">删除</span>
      </button>
      <button
        type="button"
        className="-my-1.5 flex min-h-10 items-center"
        onClick={() => setArming(false)}
      >
        <span className="rounded-lg border border-orange-200 px-2.5 py-1.5 text-[11px] text-stone-500">
          取消
        </span>
      </button>
    </div>
  )
}

/** 图钉按钮（钉选=每次写作必带）；内嵌可点击父级时靠 stopPropagation 隔离 */
function PinToggle({ on, onToggle }: { on: boolean; onToggle: () => Promise<void> | void }) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: 嵌套在可点击行内，button 不能嵌套 button
    <span
      role="button"
      tabIndex={0}
      aria-label={on ? '取消钉选' : '钉选'}
      className={`-m-1.75 flex h-10 w-10 shrink-0 items-center justify-center rounded-full ${on ? 'text-orange-600' : 'text-stone-300'}`}
      onClick={(e) => {
        e.stopPropagation()
        void attempt(onToggle, on ? '取消钉选失败' : '钉选失败')
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.stopPropagation()
          void attempt(onToggle, on ? '取消钉选失败' : '钉选失败')
        }
      }}
    >
      <svg
        aria-hidden="true"
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill={on ? 'currentColor' : 'none'}
        stroke="currentColor"
        strokeWidth="2"
      >
        <path d="M12 17v5M9 3h6l1 7 3 3H5l3-3 1-7z" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  )
}

function CardsList({ lineId }: { lineId: string }) {
  const { data: cards = [], isPending, error, isError, refetch } = useCards(lineId)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [kind, setKind] = useState<string>('all')

  // 加载态先判：点重试后没有数据的请求会回到 pending，否则会闪一下「还没有」
  if (isPending) {
    return <div className="py-16 text-center text-sm text-stone-400">加载中…</div>
  }
  if (isError && cards.length === 0) {
    return <ErrorBox error={error} onRetry={() => refetch()} />
  }

  // 筛选胶囊：全部 + 内置六类 + 数据里出现的自定义类别（保持出现序）
  const extraKinds = Array.from(
    new Set(cards.map((c) => c.kind ?? 'custom').filter((k) => !BUILTIN_KINDS.includes(k)))
  )
  const kindTabs = ['all', ...BUILTIN_KINDS, ...extraKinds]

  const filtered = kind === 'all' ? cards : cards.filter((c) => (c.kind ?? 'custom') === kind)
  const pinned = filtered.filter((c) => c.pinned)
  const rest = filtered.filter((c) => !c.pinned)

  const item = (c: Card) => (
    <div key={c.id} className="rounded-xl border border-orange-100 bg-white">
      <button
        type="button"
        className="flex w-full items-center gap-2 px-3 py-3 text-left"
        onClick={() => setExpanded(expanded === c.id ? null : c.id)}
      >
        <span className="rounded-full bg-orange-100 px-2 py-0.5 text-[11px] text-stone-500">
          {kindLabel(c.kind ?? 'custom')}
        </span>
        <span className="min-w-0 flex-1 truncate text-sm">{c.title}</span>
        <PinToggle
          on={c.pinned}
          onToggle={async () => {
            await toggleCardPin(c)
            refetch()
          }}
        />
      </button>
      {expanded === c.id && (
        <div className="border-t border-orange-100/70 px-4 py-3">
          {c.readerText && (
            <div className="mb-2">
              <div className="mb-1 text-[11px] text-stone-400">读者已知</div>
              <Markdown text={c.readerText} className="text-xs leading-relaxed text-stone-500" />
            </div>
          )}
          {c.authorText && (
            <div className="mb-2">
              <div className="mb-1 text-[11px] text-stone-400">作者真相</div>
              <Markdown text={c.authorText} className="text-xs leading-relaxed text-stone-500" />
            </div>
          )}
          {c.revealPlan && (
            <div>
              <div className="mb-1 text-[11px] text-stone-400">揭示计划</div>
              <Markdown text={c.revealPlan} className="text-xs leading-relaxed text-stone-500" />
            </div>
          )}
          {c.data && Object.keys(c.data).length > 0 && (
            <div className="mt-3">
              <div className="mb-1 text-[11px] text-stone-400">数据表</div>
              {Object.entries(c.data).map(([k, v]) => (
                <div key={k} className="mb-2">
                  <div className="mb-0.5 text-xs font-medium text-stone-600">{k}</div>
                  <JsonView value={v} />
                </div>
              ))}
            </div>
          )}
          <DeleteBar
            label="这张设定卡"
            onConfirm={async () => {
              await window.api.card.delete(c.id)
              setExpanded(null)
              refetch()
            }}
          />
        </div>
      )}
    </div>
  )

  return (
    <div>
      {/* 横向滚动的胶囊栏：容器上下各留 8px 内边距并用负 margin 抵消，
          胶囊的 40px 点击区域才不会被滚动容器裁掉 */}
      <div className="no-scrollbar -mt-2 mb-1 flex gap-1.5 overflow-x-auto py-2">
        {kindTabs.map((k) => (
          <button
            key={k}
            type="button"
            className={
              'min-h-10 -my-2 shrink-0 rounded-full px-3 py-1 text-xs ' +
              (kind === k ? 'bg-orange-600 text-white' : 'bg-white text-stone-500')
            }
            onClick={() => setKind(k)}
          >
            {kindLabel(k)}
          </button>
        ))}
      </div>
      {pinned.length > 0 && (
        <>
          <div className="mb-2 text-[11px] text-stone-400">钉选（每次写作必带）</div>
          <div className="mb-4 space-y-1.5">{pinned.map(item)}</div>
        </>
      )}
      {rest.length > 0 && (
        <>
          <div className="mb-2 text-[11px] text-stone-400">其余（按相关度自动带）</div>
          <div className="space-y-1.5">{rest.map(item)}</div>
        </>
      )}
      {filtered.length === 0 && (
        <div className="py-16 text-center text-sm text-stone-400">还没有设定卡</div>
      )}
    </div>
  )
}

/** 长文值（agent 写的设定卡 data 常是 markdown 正文）：走 Markdown 渲染；短值（表格单元、单词）保持纯文本 */
function isLongForm(s: string) {
  return s.includes('\n') || s.length > 60
}

/** 设定页递归 JSON 渲染：对象→键值树、对象数组→表格、标量数组→列表、标量→文本；值类型不合法不崩 */
function JsonView({ value }: { value: unknown }) {
  if (value == null || value === '') return <span className="text-xs text-stone-300">—</span>
  if (typeof value !== 'object') {
    const s = String(value)
    if (typeof value === 'string' && isLongForm(s)) {
      return <Markdown text={s} className="text-xs leading-relaxed text-stone-600" />
    }
    return <span className="whitespace-pre-wrap text-xs leading-relaxed text-stone-600">{s}</span>
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return <span className="text-xs text-stone-300">—</span>
    if (value.every((x) => x && typeof x === 'object' && !Array.isArray(x))) {
      const rows = value as Array<Record<string, unknown>>
      const cols = [...new Set(rows.flatMap((o) => Object.keys(o)))].slice(0, 6)
      return (
        <div className="no-scrollbar overflow-x-auto">
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr>
                {cols.map((k) => (
                  <th
                    key={k}
                    className="border border-orange-200 bg-orange-50 px-1.5 py-1 text-left font-semibold text-stone-500"
                  >
                    {k}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, i) => (
                <tr
                  // biome-ignore lint/suspicious/noArrayIndexKey: 表格行纯展示，无行内状态
                  key={i}
                >
                  {cols.map((k) => (
                    <td
                      key={k}
                      className="border border-orange-200 px-1.5 py-1 align-top text-stone-600"
                    >
                      <JsonView value={row[k]} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
    }
    return (
      <ul className="list-disc space-y-0.5 pl-4">
        {value.map((x, i) => (
          <li
            // biome-ignore lint/suspicious/noArrayIndexKey: 静态展示片段，无行内状态
            key={i}
            className="text-xs text-stone-600"
          >
            <JsonView value={x} />
          </li>
        ))}
      </ul>
    )
  }
  const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v != null)
  if (entries.length === 0) return <span className="text-xs text-stone-300">—</span>
  return (
    <div className="space-y-1.5">
      {entries.map(([k, v]) => (
        <div key={k}>
          <div className="text-[11px] text-stone-400">{k}</div>
          <div className="ml-1.5 border-l border-orange-100 pl-2">
            <JsonView value={v} />
          </div>
        </div>
      ))}
    </div>
  )
}

/** 人设标签：只读 tags 列（用户决策；data 里的身份/特质是长句人设，不配做胶囊） */
function charTags(ch: Character): string[] {
  return ch.tags ?? []
}

function CharactersList({ lineId }: { lineId: string }) {
  const { data: characters = [], isPending, error, isError, refetch } = useCharacters(lineId)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [tagFilter, setTagFilter] = useState<string | null>(null)

  // 全部标签按出现频次排序（筛选胶囊栏复用设定卡模式）
  const allTags = useMemo(() => {
    const freq = new Map<string, number>()
    for (const c of characters) for (const t of charTags(c)) freq.set(t, (freq.get(t) ?? 0) + 1)
    return [...freq.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t)
  }, [characters])

  if (isPending) {
    return <div className="py-16 text-center text-sm text-stone-400">加载中…</div>
  }
  if (isError && characters.length === 0) {
    return <ErrorBox error={error} onRetry={() => refetch()} />
  }

  const shown = tagFilter ? characters.filter((c) => charTags(c).includes(tagFilter)) : characters
  const pinned = shown.filter((c) => c.pinned)
  const rest = shown.filter((c) => !c.pinned)

  const item = (ch: Character) => {
    const tags = charTags(ch)
    return (
      <div key={ch.id} className="rounded-xl border border-orange-100 bg-white">
        <div className="flex w-full items-center gap-1 px-3 py-3">
          <button
            type="button"
            className="min-w-0 flex-1 text-left"
            onClick={() => setExpanded(expanded === ch.id ? null : ch.id)}
          >
            <span className="flex items-baseline gap-2">
              <span className="max-w-[60%] shrink-0 truncate text-sm font-medium">{ch.name}</span>
              {ch.role && (
                <span className="min-w-0 truncate text-xs text-stone-400">{ch.role}</span>
              )}
            </span>
            {tags.length > 0 && (
              <span className="mt-1.5 flex flex-wrap gap-1">
                {tags.slice(0, 4).map((t) => (
                  <span
                    key={t}
                    className="rounded-full border border-orange-100 bg-orange-50 px-1.5 py-0.5 text-[10px] text-orange-700/90"
                  >
                    {t}
                  </span>
                ))}
                {tags.length > 4 && (
                  <span className="text-[10px] leading-5 text-stone-400">+{tags.length - 4}</span>
                )}
              </span>
            )}
          </button>
          <PinToggle
            on={ch.pinned}
            onToggle={async () => {
              await window.api.character.save({ id: ch.id, lineId: ch.lineId, pinned: !ch.pinned })
              refetch()
            }}
          />
        </div>
        {expanded === ch.id && (
          <>
            <CharacterDetail ch={ch} />
            <div className="border-t border-orange-100/70 px-4 pt-1 pb-3">
              <DeleteBar
                label="这个人设卡"
                onConfirm={async () => {
                  await window.api.character.delete(ch.id)
                  setExpanded(null)
                  refetch()
                }}
              />
            </div>
          </>
        )}
      </div>
    )
  }

  if (characters.length === 0)
    return <div className="py-16 text-center text-sm text-stone-400">还没有人物</div>
  return (
    <div>
      {allTags.length > 0 && (
        <div className="no-scrollbar -mx-1 -mt-2 mb-1.5 flex gap-1.5 overflow-x-auto px-1 py-2">
          {[null, ...allTags].map((t) => (
            <button
              key={t ?? '__all'}
              type="button"
              className={
                'min-h-10 -my-2 shrink-0 rounded-full px-2.5 py-1 text-[11px] ' +
                (tagFilter === t
                  ? 'bg-orange-600 text-white'
                  : 'border border-orange-100 bg-orange-50 text-orange-800/80')
              }
              onClick={() => setTagFilter(t)}
            >
              {t ?? '全部'}
            </button>
          ))}
        </div>
      )}
      {pinned.length > 0 && (
        <>
          <div className="mb-2 text-[11px] text-stone-400">钉选（每次写作必带）</div>
          <div className="mb-4 space-y-1.5">{pinned.map(item)}</div>
        </>
      )}
      {rest.length > 0 && (
        <>
          <div className="mb-2 text-[11px] text-stone-400">其余（按相关度自动带）</div>
          <div className="space-y-1.5">{rest.map(item)}</div>
        </>
      )}
      {shown.length === 0 && (
        <div className="py-10 text-center text-sm text-stone-400">
          没有「{tagFilter}」标签的人物
        </div>
      )}
    </div>
  )
}

const STATE_BASE_KEYS = ['location', 'body', 'mood', 'items', 'knows', 'goal']

function CharacterDetail({ ch }: { ch: Character }) {
  const state = (ch.state ?? {}) as Record<string, unknown>
  const stateBase = STATE_BASE_KEYS.filter((k) => typeof state[k] === 'string' && state[k])
  const stateExtra = Object.keys(state).filter(
    (k) =>
      !STATE_BASE_KEYS.includes(k) &&
      k !== 'relations' &&
      state[k] != null &&
      typeof state[k] === 'object'
  )
  const dataKeys = Object.keys(ch.data ?? {}).filter((k) => ch.data[k] != null)
  return (
    <div className="border-t border-orange-100/70 px-4 py-3">
      {stateBase.length > 0 && (
        <div className="mb-3 grid grid-cols-2 gap-2">
          {stateBase.map((k) => (
            <div key={k} className="rounded-lg bg-orange-50 p-2">
              <div className="text-[11px] text-stone-400">{k}</div>
              <div className="text-xs text-stone-600">{state[k] as string}</div>
            </div>
          ))}
        </div>
      )}
      {stateExtra.map((k) => (
        <div key={k} className="mb-3">
          <div className="mb-1 text-[11px] text-stone-400">{k}</div>
          <JsonView value={state[k]} />
        </div>
      ))}
      {ch.relations && ch.relations.length > 0 && (
        <div className="mb-3">
          <div className="mb-1 text-[11px] text-stone-400">关系</div>
          {ch.relations.map((r, i) => (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: 静态展示片段，无行内状态
              key={i}
              className="text-xs text-stone-500"
            >
              {ch.name} —{r.label}— {r.to}
            </div>
          ))}
        </div>
      )}
      {dataKeys.length > 0 && (
        <div className="mb-3">
          <div className="mb-1 text-[11px] text-stone-400">人设</div>
          {dataKeys.map((k) => (
            <div key={k} className="mb-1.5">
              <div className="text-[11px] text-stone-400">{k}</div>
              <div className="ml-1.5 border-l border-orange-100 pl-2">
                <JsonView value={ch.data[k]} />
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function ForeshadowsList({
  lineId,
  chapters
}: {
  lineId: string
  chapters: Array<{ id: string; orderNo: number; title: string }>
}) {
  const [status, setStatus] = useState<'open' | 'planned' | 'resolved' | undefined>(undefined)
  const [expanded, setExpanded] = useState<string | null>(null)
  const { data: all = [], isPending, error, isError, refetch } = useForeshadows(lineId)

  if (isPending) {
    return <div className="py-16 text-center text-sm text-stone-400">加载中…</div>
  }
  if (isError && all.length === 0) {
    return <ErrorBox error={error} onRetry={() => refetch()} />
  }

  const foreshadows = status ? all.filter((f) => f.status === status) : all
  const open = foreshadows.filter((f) => f.status !== 'resolved')
  const resolved = foreshadows.filter((f) => f.status === 'resolved')

  const chLabel = (id: string) => {
    if (!id) return ''
    const c = chapters.find((x) => x.id === id)
    return c ? `第 ${c.orderNo} 章 · ${c.title}` : ''
  }

  const row = (f: Foreshadow, dim: boolean) => (
    <div
      key={f.id}
      className={
        'rounded-xl border border-orange-100 bg-white px-3 py-3 ' +
        (dim && expanded !== f.id ? 'opacity-50' : '')
      }
    >
      <button
        type="button"
        className="w-full text-left"
        onClick={() => setExpanded(expanded === f.id ? null : f.id)}
      >
        <div className="flex items-center gap-2">
          <span
            className={
              'rounded-full px-2 py-0.5 text-[11px] ' +
              (f.status === 'resolved'
                ? 'bg-orange-100 text-stone-500'
                : f.status === 'planned'
                  ? 'bg-amber-200/90 text-orange-800'
                  : 'bg-orange-100 text-orange-700')
            }
          >
            {f.status === 'resolved' ? '已回收' : f.status === 'planned' ? '已计划' : '埋设中'}
          </span>
          <span className="min-w-0 flex-1 truncate text-sm">{f.title}</span>
          <span className="shrink-0 text-[10px] text-stone-300">
            {expanded === f.id ? '收起' : '详情'}
          </span>
        </div>
        {f.detail && <div className="mt-1.5 line-clamp-2 text-xs text-stone-500">{f.detail}</div>}
      </button>
      {expanded === f.id && <ForeshadowDetail f={f} chLabel={chLabel} />}
    </div>
  )

  return (
    <div>
      <div className="mb-3 flex gap-1.5">
        {(
          [
            [undefined, '全部'],
            ['open', '埋设中'],
            ['planned', '已计划'],
            ['resolved', '已回收']
          ] as Array<[typeof status, string]>
        ).map(([k, label]) => (
          <button
            key={label}
            type="button"
            className={
              'min-h-10 -my-2 rounded-full px-3 py-1 text-xs ' +
              (status === k ? 'bg-orange-600 text-white' : 'bg-white text-stone-500')
            }
            onClick={() => setStatus(k)}
          >
            {label}
          </button>
        ))}
      </div>
      {open.length > 0 && <div className="space-y-1.5">{open.map((f) => row(f, false))}</div>}
      {resolved.length > 0 && (
        <>
          <div className="mb-2 mt-4 text-[11px] text-stone-400">已回收</div>
          <div className="space-y-1.5">{resolved.map((f) => row(f, true))}</div>
        </>
      )}
      {foreshadows.length === 0 && (
        <div className="py-16 text-center text-sm text-stone-400">没有伏笔</div>
      )}
    </div>
  )
}

function ForeshadowDetail({ f, chLabel }: { f: Foreshadow; chLabel: (id: string) => string }) {
  const rows: Array<[string, string]> = []
  if (f.plantedChapterId) {
    const l = chLabel(f.plantedChapterId)
    if (l) rows.push(['埋设于', l])
  }
  if (f.plannedChapterId) {
    const l = chLabel(f.plannedChapterId)
    if (l) rows.push(['计划回收', l])
  }
  if (f.resolvedChapterId) {
    const l = chLabel(f.resolvedChapterId)
    if (l) rows.push(['已回收', l])
  }
  return (
    <div className="mt-2 border-t border-orange-100/70 pt-2">
      {rows.length > 0 && (
        <div className="mb-2 space-y-1">
          {rows.map(([k, v]) => (
            <div key={k} className="flex gap-2 text-xs">
              <span className="shrink-0 text-stone-400">{k}</span>
              <span className="min-w-0 flex-1 text-stone-600">{v}</span>
            </div>
          ))}
        </div>
      )}
      {f.detail ? (
        <Markdown text={f.detail} className="text-xs leading-relaxed text-stone-600" />
      ) : (
        <div className="text-xs text-stone-400">（无详情）</div>
      )}
    </div>
  )
}
