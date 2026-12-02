import { create } from 'zustand'
import { loadJson, saveJson } from './persist'

/**
 * 只读开关（作者手动打开，默认关）：开着时发出去的消息带 readOnly，导演只能查与说。
 * 手机本地记住（走 persist 层：APK 里是原生 Preferences，浏览器降级 localStorage），
 * 不按书存、不上服务端——模式随每条消息走，任务按它开始时的模式跑完
 */

const KEY = 'nm-readonly'

interface ReadOnlyState {
  readOnly: boolean
  setReadOnly: (readOnly: boolean) => void
}

export const useReadOnlyStore = create<ReadOnlyState>((set) => ({
  readOnly: false,
  setReadOnly: (readOnly) => {
    set({ readOnly })
    void saveJson(KEY, { readOnly })
  }
}))

// 异步水合：读回之前作者已经动过的以作者为准，不被旧值盖掉
let dirty = false
const unsubDirty = useReadOnlyStore.subscribe(() => {
  dirty = true
})

void (async () => {
  const saved = await loadJson<{ readOnly?: boolean }>(KEY)
  if (!dirty && saved?.readOnly === true) useReadOnlyStore.setState({ readOnly: true })
  unsubDirty()
})()
