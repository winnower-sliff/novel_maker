import { create } from 'zustand'
import { loadJson, saveJson } from './persist'

/**
 * 输入框草稿，按书各留一份（键 = bookId）。
 * 切页面会卸载 InputBar、后台清空会杀掉 WebView，组件内 useState 都保不住——
 * 草稿存在这里并落盘（APK 走原生 Preferences，浏览器走 localStorage），
 * 重进页面 / 重开 APP 时自动恢复；发送成功才清。
 */
const KEY = 'nm-drafts'

interface DraftState {
  drafts: Record<string, string>
  setDraft: (bookId: string, text: string) => void
  clearDraft: (bookId: string) => void
}

export const useDraftStore = create<DraftState>((set, get) => ({
  drafts: {},
  setDraft: (bookId, text) => {
    set({ drafts: { ...get().drafts, [bookId]: text } })
    scheduleSave()
  },
  clearDraft: (bookId) => {
    const drafts = { ...get().drafts }
    if (!(bookId in drafts)) return
    delete drafts[bookId]
    set({ drafts })
    saveNow()
  }
}))

let saveTimer: ReturnType<typeof setTimeout> | undefined

// 每次击键都落盘太频：内存即时生效，落盘防抖 300ms（足够躲过后台秒杀）
function scheduleSave() {
  if (saveTimer !== undefined) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveTimer = undefined
    void saveJson(KEY, { drafts: useDraftStore.getState().drafts })
  }, 300)
}

function saveNow() {
  if (saveTimer !== undefined) {
    clearTimeout(saveTimer)
    saveTimer = undefined
  }
  void saveJson(KEY, { drafts: useDraftStore.getState().drafts })
}

// 异步水合：落盘值回灌；加载期间用户已输入（dirty）则不覆盖
let dirty = false
const unsubDirty = useDraftStore.subscribe(() => {
  dirty = true
})
void (async () => {
  const saved = await loadJson<{ drafts?: Record<string, string> }>(KEY)
  if (!dirty && saved?.drafts) useDraftStore.setState({ drafts: saved.drafts })
  unsubDirty()
})()
