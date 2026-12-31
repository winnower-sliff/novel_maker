# 任务交接板

## 当前状态：进行中——APK 智能体时间轴展示改单一事实源（2026-12-31，开发线 `stream-stable`，分支 `feat/stream-stable`）

- 需求（用户原话：「apk的智能体关于前端的展示是不稳定不可靠的…刷新较慢、说的正式文字被覆盖…最后实际上只剩下一个正式文字说话框」，裁决选**方案 A**：保留实时感的单一事实源改造，不砍直播）：
  - [x] ① 过场白话落库：`loop.ts` 带 tool_use 轮次的 `res.text` 也 `say(kind:'chat', interim:true)`（纯文本轮不加 interim）；聊天历史回灌 `runChatJob` 排除 `meta.interim`；手机端 `MessageRow` interim 样式弱一档（淡色、无时间）
  - [x] ② 直播改快照：`jobs.ts` chatSaver/thinkSaver 落盘节流 3s→500ms、reset 发空 delta（`total=0`）通知前端清屏；`App.tsx` onStream 不再拼增量（删 appendDelta/appendThink 长度对账），delta 只当通知→节流 job.get 拉 payload 整段渲染；`tickerStore.ts` 删 appendDelta/appendThink
  - [x] ③ 写章任务 `runAgentChapterJob` 的 chatSaver 每轮 reset（payload.answer 与 chat 同语义：只存当前轮；此前跨轮累积，改为快照渲染后会重复显示）
  - [x] ④ 思考落库截断 4000→20000；`App.tsx` job:onUpdate 只在离开运行态时失效 messages（运行中不重拉整表）
  - [x] 门禁：typecheck / lint:fix / build 绿；`npm run verify` 全量冒烟后台跑中（日志 `%LOCALAPPDATA%/Temp/opencode/verify-stream-1.log`）
  - [ ] smoke 适配（如有断言 chat 消息数量/答案的行被 interim 影响）、AGENTS.md 时间轴段更新
  - [ ] commit+push → 主 checkout `git merge --no-ff` → push → `worktree_remove` → 主 checkout `npm run deploy`（绝不 force）→ `npm run apk`（手机端有改动必须出包）→ 清 HANDOFF 回空闲模板
- 下一步：看 verify-stream-1.log 结果 → 绿则提交 `fix(mobile): 智能体时间轴直播改单一事实源`（loop.ts / jobs.ts / mobile App.tsx / tickerStore.ts / MessageRow.tsx / AGENTS.md / HANDOFF）→ 收线。

## 上一状态（空闲，2026-12-30 深夜）

- 「人物活状态混入脏 relations 键」**已收线**（合并 `2716e84`，开发线 `state-relations` / 分支 `feat/state-relations` 均已删；电脑端已部署（PID 41392），随 **APK v4.18.1** 上线，release `c3d05dd` tag v4.18.1 已推）：`patch_character_state` 拒 relations 保留键（指路 save_character 的 relations 参数）、`save_character` 新建初始 state 剔 relations（回执说明）、两处 schema 提示、`sweepStateRelations` 存量清扫（dbEpoch 防重，启动时跑——**生产 22:59:16 已清掉菲林的脏键**）、`list_characters` 非字符串值 JSON.stringify（[object Object] 根修）、手机 CharacterDetail 过滤 state.relations（防旧数据重复显示「关系」节）；verify 31 套全绿（smoke-character-tool 新增 D 节用例）。
- 本轮真机验收两条：①升级 APK v4.18.1 后菲林详情不再出现重复的「关系」节；②导演再想把关系写进活状态会被拒并改走 save_character 的 relations 参数。
- 线上观察：导演是否稳定改走 relations 参数（回执说明只在新建时提示；patch 拒绝信息每次都在）。
- 「候选清单」与「等作者决定」均未排期，做之前先逐项重新核实证据。生产数值见「主 checkout 关键事实」。

## 上一状态（空闲，2026-12-30）

- 「阅读位置与目录态持久化」**已收线**（合并 `d486c08`，开发线 `read-pos` / 本地分支已删——**远端 `origin/feat/read-pos` 残留，GitHub 网络不稳删不掉，网络恢复后手动 `git push origin --delete feat/read-pos`**；纯 mobile 改动，无 deploy 主进程未动，随 **APK v4.17.0** 上线，release `689f0ab` tag v4.17.0 已推）：Read.tsx 的 `read:<bookId>` persist 加 `listOpen`（退出在目录回来还在目录，chapterId 仍保留）与 `scrollMap`（按章各记一份 0~1 已滚比例），滚动停约 500ms 节流落盘，章上屏有记忆还原到上回位置 / 没记忆回章首（双 rAF + ResizeObserver 开 1.5s 重归位窗防内容高度晚到）；APK **v4.17.0-202612301357**（versionCode 29976837，4.1 MB）已部署为更新源；verify 31 套全绿。
- 本轮真机验收两条：①切页（写作↔阅读）再回来回到原滚动位置（不再是章首）；②上次退出时在目录页，再进还在目录页。
- 「候选清单」与「等作者决定」均未排期，做之前先逐项重新核实证据。生产数值见「主 checkout 关键事实」。

## 上一状态（空闲，2026-12-29 晚）

- 「取消写手，导演分段直写」**已收线**（合并 `4d52f55`，开发线 `no-writer` / 分支 `feat/no-writer` 均已删；只改主进程，电脑端已部署（PID 40820）、**无 APK**——手机端只改 labels 一行「派写手→开写」，随下次出包生效，StreamRow 文案刻意未动）：`agent/writer.ts` 整文件删除（909 行），写章 / 整章重写改为导演 `submit_draft` 分段直写（自检闸 / 退回 / 复检语义照旧，交稿主持迁 `agent/draft.ts`），`commit_chapter` 加 `summary`（30–2000 字）与 `title` 章题规则，章题纯函数迁 `agent/chapterTitle.ts`；free 模式整章重写时直写工具临时补进清单（DECISIONS §21 U4）；冒烟 `smoke-writer-subagent` 删除、`smoke-direct-write` 新增（59 断言），verify 31 套全绿。线上观察：真实模型是否自发分段交稿、退回后照 revise_draft 指引改、记得交 commit 的 summary；writer 模型槽保留（现无链路使用，清理待单开需求）。
- 「候选清单」与「等作者决定」均未排期，做之前先逐项重新核实证据。生产数值见「主 checkout 关键事实」。
