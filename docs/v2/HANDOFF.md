# 任务交接板

## 当前状态：进行中——阅读位置与目录态持久化（2026-12-30，开发线 `read-pos`，分支 `feat/read-pos`，基于 main 97f33ca）

- 需求（用户原话：切页再回来要回到之前阅读的位置；上次退出时在目录页，再回来希望还在目录页；欢迎更优建议；已确认「按推荐来」）：Read.tsx 的 `read:<bookId>` persist 只存 `{chapterId, fontSize, theme}`，且 `backToList()` 不 persist、章上屏自动回顶——两个痛点都源于此。
- 设计定稿（用户「按推荐来」）：
  1. persist 加 `listOpen: boolean`——`backToList()`/`open()` 都 persist；挂载恢复 `setListOpen(saved.listOpen ?? !saved.chapterId)`，目录态仍保留 chapterId（下次点开还是那一章）。
  2. persist 加 `scrollMap: Record<chapterId, number>`——按章各记一份 0~1 已滚比例（翻回任意读过的一章都还原）。
  3. 滚动停约 500ms 节流 persist（saveJson 无节流，组件里加 debounce timer，卸载时 flush）。
  4. 恢复：章内容渲染完成后 `scrollTo(ratio * max)`（双 rAF 等渲染），置 restoring flag 让「切章回顶 effect」跳过这一次（主动切章仍回章首）。
  5. 段级锚点、恢复反馈 toast 不做。
- 计划：
  - [ ] ① Read.tsx 改造（persist 结构 + 恢复逻辑 + 节流写入）
  - [ ] ② typecheck / lint / build 绿
  - [ ] ③ `npm run verify` 后台重定向 `%LOCALAPPDATA%\Temp\opencode\verify-readpos.log` 全绿
  - [ ] ④ commit `feat(mobile): 阅读位置与目录态持久化` → push -u origin feat/read-pos
  - [ ] ⑤ 主 checkout merge --no-ff → push → 删分支 → worktree_remove → `npm run apk`（纯 mobile 改动，feat → minor → v4.17.0）→ HANDOFF 清回空闲 → 汇报
- 下一步：① 起。纯 mobile 改动：主进程不动（apk 自带 deploy --if-stale 不会重启服务）。

## 上一状态（空闲，2026-12-29 晚）

- 「取消写手，导演分段直写」**已收线**（合并 `4d52f55`，开发线 `no-writer` / 分支 `feat/no-writer` 均已删；只改主进程，电脑端已部署（PID 40820）、**无 APK**——手机端只改 labels 一行「派写手→开写」，随下次出包生效，StreamRow 文案刻意未动）：`agent/writer.ts` 整文件删除（909 行），写章 / 整章重写改为导演 `submit_draft` 分段直写（自检闸 / 退回 / 复检语义照旧，交稿主持迁 `agent/draft.ts`），`commit_chapter` 加 `summary`（30–2000 字）与 `title` 章题规则，章题纯函数迁 `agent/chapterTitle.ts`；free 模式整章重写时直写工具临时补进清单（DECISIONS §21 U4）；冒烟 `smoke-writer-subagent` 删除、`smoke-direct-write` 新增（59 断言），verify 31 套全绿。线上观察：真实模型是否自发分段交稿、退回后照 revise_draft 指引改、记得交 commit 的 summary；writer 模型槽保留（现无链路使用，清理待单开需求）。
- 「候选清单」与「等作者决定」均未排期，做之前先逐项重新核实证据。生产数值见「主 checkout 关键事实」。
