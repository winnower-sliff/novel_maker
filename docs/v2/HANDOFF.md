# 任务交接板

## 当前状态：空闲（2026-12-30）

- 「阅读位置与目录态持久化」**已收线**（合并 `d486c08`，开发线 `read-pos` / 本地分支已删——**远端 `origin/feat/read-pos` 残留，GitHub 网络不稳删不掉，网络恢复后手动 `git push origin --delete feat/read-pos`**；纯 mobile 改动，无 deploy 主进程未动，随 **APK v4.17.0** 上线，release `689f0ab` tag v4.17.0 已推）：Read.tsx 的 `read:<bookId>` persist 加 `listOpen`（退出在目录回来还在目录，chapterId 仍保留）与 `scrollMap`（按章各记一份 0~1 已滚比例），滚动停约 500ms 节流落盘，章上屏有记忆还原到上回位置 / 没记忆回章首（双 rAF + ResizeObserver 开 1.5s 重归位窗防内容高度晚到）；APK **v4.17.0-202612301357**（versionCode 29976837，4.1 MB）已部署为更新源；verify 31 套全绿。
- 本轮真机验收两条：①切页（写作↔阅读）再回来回到原滚动位置（不再是章首）；②上次退出时在目录页，再进还在目录页。
- 「候选清单」与「等作者决定」均未排期，做之前先逐项重新核实证据。生产数值见「主 checkout 关键事实」。

## 上一状态（空闲，2026-12-29 晚）

- 「取消写手，导演分段直写」**已收线**（合并 `4d52f55`，开发线 `no-writer` / 分支 `feat/no-writer` 均已删；只改主进程，电脑端已部署（PID 40820）、**无 APK**——手机端只改 labels 一行「派写手→开写」，随下次出包生效，StreamRow 文案刻意未动）：`agent/writer.ts` 整文件删除（909 行），写章 / 整章重写改为导演 `submit_draft` 分段直写（自检闸 / 退回 / 复检语义照旧，交稿主持迁 `agent/draft.ts`），`commit_chapter` 加 `summary`（30–2000 字）与 `title` 章题规则，章题纯函数迁 `agent/chapterTitle.ts`；free 模式整章重写时直写工具临时补进清单（DECISIONS §21 U4）；冒烟 `smoke-writer-subagent` 删除、`smoke-direct-write` 新增（59 断言），verify 31 套全绿。线上观察：真实模型是否自发分段交稿、退回后照 revise_draft 指引改、记得交 commit 的 summary；writer 模型槽保留（现无链路使用，清理待单开需求）。
- 「候选清单」与「等作者决定」均未排期，做之前先逐项重新核实证据。生产数值见「主 checkout 关键事实」。
