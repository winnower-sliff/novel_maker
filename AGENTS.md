# novel_maker 项目须知

> v2 现状版，只写现在仍然成立的事实。演进过程与「当时为什么这么做」见 `docs/v2/HISTORY.md`；v1（Electron 版，代码在 tag `archive/v1`）的架构与踩坑见 `docs/v1/LEGACY.md`。

## 任务交接纪律（新会话先读）

- **开工前先看 `docs/v2/HANDOFF.md`**：有未完成任务就先续做，不接新需求。
- 长任务（多文件/多轮改动）**动手前**先写计划到 `docs/v2/HANDOFF.md` 再开工；每完成一步立即更新勾选与「下一步」（精确到文件与操作），不等全做完才写。
- 长任务每达成一个绿里程碑（typecheck + lint + 冒烟通过）就 commit——git 历史本身就是进度账。
- 任务完成（commit + push + 部署）后把 `HANDOFF.md` 清回空闲模板。

## 一页速览

- **产品**：Tailscale 局域网内的私人小说工坊。电脑端 = 纯 Node 常驻服务 + 系统托盘（无 Electron、无桌面窗口、无浏览器版），手机 APK 是唯一入口。
  「写小说」= 和导演 agent 聊天、做选择；正文等一切内容由 agent 调工具落库。版本号从 v3.0.0 起，v1 旧数据不迁移。
- **目录**：
  - `src/main/` 电脑端：`index.ts`（启动序列）、`server.ts`（HTTP + SSE）、`tray.ts`、`jobs.ts`（任务队列）、`db.ts` + `store.ts`（分叉树数据层）、`agent/`（`loop.ts` 循环、拦截工具与子智能体运行器、`writer.ts` 写作子智能体（提示 / 交稿主持 / 回执）、`tools.ts` CRUD 工具、`chapterGuide.ts` 章节指引的上限与纯函数、`evidence.ts` 沉淀证据校验）、
    `director/`（`callJson.ts` LLM 调用与重试、`prompts.ts`、`context.ts` 写作简报、`storyRecap.ts` 前情梗概合并与整份重建、`archive.ts` 事件时间线与人物已知清单、`consolidation.ts` 巩固任务（挂在审计上）、`styleProfile.ts` 文风画像与审读风格节、`steps.ts`、`onboard.ts`）、`handlers/`（invoke handler 按域拆）、`backup.ts`、`lint.ts`、`searchIndex.ts`（分词 + FTS5 索引）、`search.ts`（全书检索 + 相关前情）、`config.ts`、`usage.ts`、`samples.ts`、`sampleParse.ts`（范文切节）、`llm.ts`、`llmOpenai.ts`、`broadcast.ts`、`eventSink.ts`（事件出口）、`connect.ts`（连接地址）、`paths.ts`（数据目录）、`serverState.ts`（服务状态）、`autostart.ts`（开机自启）、`buildInfo.ts`（构建指纹）
  - `src/shared/`：`contract.ts`（zod 契约，单一事实源）、`types.ts`、`providers.ts`（provider 预设与模型槽）
  - `mobile/`：手机端独立 vite 应用（React 19 + Tailwind v4 + TanStack Query + zustand），产物 `dist-mobile/`
  - `mobile-app/`：Capacitor 壳 + Android 工程（原生插件 `ApkUpdaterPlugin`、`ExportPlugin`、`AppRestartPlugin`）
  - `scripts/`：`deploy.mjs`、`build-apk.mjs`、`version.mjs`、`build-info.mjs`、`pack-mobile.mjs`、`prod-server.mjs`、`check-tailwind-classes.mjs`、`smoke-*.mjs`、`temp-dir.mjs`（冒烟的公共收尾：等子进程退出、删临时目录）
  - `docs/v2/`：`DECISIONS.md`（需求决策单一事实源）、`HANDOFF.md`、`HISTORY.md`；`docs/v1/LEGACY.md`
- **数据目录**：`%APPDATA%\novel-maker-v2`（其他平台 `~/.novel-maker-v2`；环境变量 `NM_DATA_DIR` 覆盖）。`novel.db` 是全部数据，`settings.json` 是配置与模型密钥，
  `imports\` 放待导入范文，备份与 APK 更新包也在这里。**与 v1 的 Electron userData 目录隔离**（v1 settings 含 safeStorage 密文与旧 schema，混读必炸）。
- **命令**（以 `package.json` 为准；Windows，Node ≥ 24）：

  | 命令 | 作用 |
  |---|---|
  | `npm run dev` | tsx watch 起 `src/main/index.ts` |
  | `npm run start` | 跑构建产物 `node dist/main/index.js`，前台常驻，Ctrl+C 退出。**先 `npm run build`**；只配临时数据目录用（`NM_DATA_DIR` 指到别处）——在跑着生产服务的 checkout 里直接运行，等于对生产数据目录再起一个实例：端口漂到 3911 看着没事，启动序列却照样清空草稿书、把运行中的任务标失败，还多出一个托盘图标 |
  | `npm run typecheck` | 两套 tsconfig：根（主进程，NodeNext）+ `mobile/tsconfig.json` |
  | `npm run lint` / `npm run lint:fix` | Biome 检查 / 修复（lint + format 一体），范围 = `src`、`mobile/src`、`mobile/vite.config.ts`、`scripts` |
  | `npm run build` | tsc → `dist/`，并写构建指纹 `dist/build-info.json` |
  | `npm test` | build + `scripts/smoke-all.mjs`（串行跑全部冒烟；`node scripts/smoke-all.mjs m6 sample` 只跑文件名含这些词的） |
  | `npm run verify` | typecheck + lint + test，即完整门禁 |
  | `npm run deploy` | 构建 → 停旧服务 → detached 拉起新服务 → 健康探测并校验指纹与 PID |
  | `npm run apk` | 出 APK：算版本 → 写 package.json → 确保生产 server 是最新构建 → 构建包 → 部署为更新源 → 全部成功才提交版本号并打 tag |

## 架构与约定

### 电脑端（`src/main/`）

- **启动序列**（`index.ts`）：装日志时间戳（`stampLogLines`，最先装）→ `initConfig` → `startServer` → 清理空草稿书 → 存量别称一次性清理（`sweepLegacyAliases`）→ `recoverJobsOnBoot`（上个进程遗留的 running 标失败、可重试，queued 续跑）→ 看门狗每分钟巡检 → 每日备份（启动 15s 后 + 每 24h）→ 托盘（失败不致命）。未捕获异常只记录不退出。
- **HTTP**（`server.ts`）：监听 `0.0.0.0`，起始端口 3910（`settings.json` 的 `server.port`，被占则向后试）。端点：`POST /api/invoke/:channel`、`GET /api/events`（SSE）、`GET /api/health`（含构建指纹与 pid）、
  `GET /api/mobile/version` + `/api/mobile/apk`（APK 更新源）、`GET /api/export/:bookId`（整书 zip）。
- **无鉴权**（用户决策）：Tailscale 网络即信任边界，无密码 / token / 二维码。不要重新引入登录层。
- **invoke 形态**：body = `{"args":[元组]}`，zod 校验后 `handler(ctx, args)`——**元组整体传，绝不 spread**（`ArgsOf<C>` 是 zod 派生的元组，handler 统一收单元组再解构）。成功响应 `{result}`，失败 `{error}`（400）。`HandlerTable` 全部从契约派生。
- **LLM**：统一 OpenAI 协议（`llmOpenai.ts`，`/v1/chat/completions` 流式）。provider 预设 deepseek / custom（GLM 已按用户决策移除，要接 GLM 或别的端点走 custom），模型槽 director / writer / reviewer / utility（`src/shared/providers.ts`）。
  结构化调用走 `director/callJson.ts`（`callRaw` / `callJson`）：网络与 5xx 指数退避重试 2 次，429 读 retry-after（≤60s）重试 1 次，流 120s 无新数据视为中断、可重试；**每次请求都经它 `appendUsage` 记账**。
  工具参数 JSON（`llmOpenai.ts` 的 `repairToolArgs`）：`JSON.parse` 失败先修——字符串里的裸控制字符转义、内层没转义的双引号按「后面不是 , : } ] 的引号」降级为中文引号——修好照常执行并记日志；修不好记 `stopReason` + 报错位置 + 片段首尾 80 字（只记「解析失败」看不出是截断还是引号没转义）。`inputError: 'truncated'`（`finish_reason=length`）在 loop 里计入截断补救（下一轮 `maxTokens` 翻倍）、同一工具连续 2 次就要求拆分不再原样重发；`finish` 被截断用 `salvageTruncatedString` 取出已完整的 `message` 前缀当最终回答（末尾注明「（回复被截断）」）直接收尾，调查员的 `finish` 同理。
  思考模式默认关闭（思考 token 计入 max_tokens），仅 chat 链路开启。API Key 存 `settings.json`，`settings:save` 只写不读、回读掩码。
  `settings.json` 不经 zod：旧配置里已移除 provider 的残段（`profiles` / `apiKeys` 的键、`routing` 槽）由 `config.ts` 的 `sanitize()` 在加载时于内存中清洗并写一条 `[config]` 日志——不改名、不落盘，下次保存设置才写回。
- **模块纪律**：tsc 直出 ESM、无 bundler，`module=NodeNext`——相对 import 必须带 `.js`，目录导入要写到文件（`./handlers/index.js`）。两套 tsconfig 都是 `strict` + `noUncheckedIndexedAccess` + `erasableSyntaxOnly`（不写 enum、参数属性这类不可擦除语法）。
- **数据层**（`db.ts` + `store.ts`）：内置 `node:sqlite`，**一律不用原生模块**。表：books / lines / chapters / chapter_versions / cards / characters / foreshadows / memories / messages / jobs / samples / sample_sections /
  events / character_knowledge / archive_marks（阶段二的全书档案）。
  `SCHEMA_VERSION`（`PRAGMA user_version`，现为 7）——改表结构或 migrate 时 +1，老库升级前自动留快照。
  `characters.aliases`（人物别称，JSON 数组，v4 加的列）由 `appendCharacterAliases` 只增不删地追加，别称是正文怎么叫这个人的检索线索、不是人物的所知。
  v5（阶段三）加的列：`archive_marks.summary_hash` / `summary_prev`（曾是纪要校对的指纹与旧纪要留痕；校对 2026-12-03 裁撤后是**死列**，不再读写）、`books.style_profile`（文风画像 JSON，'' = 还没有）。
  v6 加的列：`chapter_versions.title` / `summary`（v6 的迁移仍在、老库照旧升级；但 2026-12-02 作者决定去掉整套改稿留底——不再写 `chapter_versions`、不再提供列出 / 恢复通道，表成死表，清不清等作者对 12-01 几章的决定）。
  v7 加的列：`chapters.guide`（章节指引，'' = 还没有；随章行走，各线共享祖先章的指引）与 `lines.next_guide`（下一章要求槽，各线各自一个；入书时并进那一章的指引后清空）。
  全文索引 `search_fts`（FTS5 虚表，只有章节正文段落）**不在 SCHEMA 里**：由 `searchIndex.ts` 第一次用到时探测着建，本机 SQLite 不带 FTS5 也不影响开库。
- **分叉树**：每本书一条激活线，可从任意章之后开新线；不分卷、不合并、无状态机、无真删除（一切重来 = 分叉）。
  - `effectiveChapters(lineId)` = 分叉点章所在线的有效章里到它为止（含）的前缀 + 本线章节按序拼接，是分叉树的核心读操作——**按位置截取**，分叉点章可以是直接父线的章，也可以是更早祖先线继承下来的章。
    分叉点章不在时（历史遗留）才用 `lines.fork_order` 兜底：只拿它比较直接父线自己的章，继承来的祖先章全部保留；起点章不可删。
  - **「第 N 章」= 本线有效章序列里的位置**：本线自己的章序号（`order_no`）从 1 重排，跨线不可比——要定位一章用章节 id。
  - `forkLine` 在事务里深拷贝 cards / characters / foreshadows，设定各线独立演化；人物的别称随副本整份带走（不按分叉点截断）；前情梗概在覆盖范围没越过分叉点时一并带过去，各线此后独立演化。
    人物的已知清单跟着人物副本走，只带分叉点之前那些章带来的所知；事件挂章节、各线共享祖先章的事件，不拷贝。
  - 删除（删书 / 线 / 卡 / 人物 / 伏笔）前自动 `snapshotDb` 留快照；归档 = `book:update {archived:true}`（内容全保留），彻底删除走 `book:delete`（带确认参数）。
- **数据安全**（`backup.ts`）：每日一份 gzip 备份（近 7 天全留，更早每周 1 份共 8 桶）；删除前快照只留最新 30 份，manual / pre-migrate / pre-restore 永不自动清。
  `backup:list / create / restore`——恢复是进程内换库，先留 pre-restore 快照，失败自动换回；手机入口在设置页「备份与恢复」。`settings.json` 原子写（tmp → rename），损坏时改名 `settings.json.corrupt-<时间>` 保全后用默认值。

### 任务与 agent 写章链路

- **任务**（`jobs.ts`）：kind = write / onboard / rewrite / revise / review / audit / diagnose / chat。全局串行队列（按入队先后：`nextQueuedJob` 按 `updated_at` 排，它只在进入 queued 时变），**启动接口一律入队即返回**——等整轮会让手机 30s 超时报「发送失败」。
  取消与看门狗经 `AbortSignal` 真正中止在跑的请求，终态写入带 `WHERE state='running'`（取消不被 done 覆盖）；running 超 10 分钟无进展标 failed。
  「暂停 / 继续」已于 2026-12-02 移除（作者裁决：有取消就够，续跑状态整套 `AgentLoopState` / `payload.resume` / `restoreWriter` 一并拆除，取消后重发只从聊天历史重建上下文）。
  **运行中插话**（2026-12-02，见 DECISIONS §18）：`job:startChat` 先找同书可插的在跑任务（`shared/types.ts` 的 `isInjectableJob`：running 的 chat，或 write 的 `step==='agent'`），有就把这句话**插给它**、不另起任务、返回的就是那个在跑任务；作者消息照常落 user 行（`meta.injected` / `jobId` / `readOnly`），送达后回写 `meta.deliveredAt` 并 `job:update`（手机端据此把气泡下的状态翻成「导演已看到」）。不可插（计划待批 / 审读 / 改稿 / 诊断 / 别的书）照旧新建任务排队。
  送达点（`agent/loop.ts` 的 `deliver()`，`LoopOpts.takeInjection / onInjected / onUnlocked`）：上一轮工具**全部**执行完之后、下一次模型调用之前（每轮顶部）+ 三处收尾返回前（finish 收工 / 纯文本终轮 / 抗议收尾）再查一次，有就接着跑、绝不丢（finish 后被插话救活的，先把上一轮收尾话补给作者再接着干）；多工具同轮的 tool_result 必须连续，插话不插在工具中间；到达时轮次预算放宽到 `turn + 8`；插话原文并入 task 消息（压缩不丢）。写手在跑时插话等写手交稿后才到导演（不深入写手层，由导演决定重派还是改稿）。
  只读任务收到写作模式的插话即**解锁**（循环内 `readOnly=false`、系统提示每轮重建自然去掉只读一节、`payload.readOnly` 清空、`onUnlocked`），导演拿着自己刚给的建议直接动手；写作任务收到只读插话**不降级**（只回一句「这句只回答、不因这句发起新改动」的说明，闸门只松不紧）。
- **聊天时间轴**：`messages` 表是单一事实源，`meta.kind` = action（用户动作）/ chat（导演白话）/ thinking（思考）/ tool（工具卡）/ job（节点卡）。事件四个：
  `job:update`、`job:progress`（写手已写字数，同一份落 `job.payload.progress`；`null` = 写手收工、收起进度）、`job:delta`（白话与思考的流式增量，带累计长度 total）、`message:append`（工具卡也走它——原来的 `job:activity` 事件手机端只写不读，2026-12-02 连 `tickerStore.acts` 一起删了）。
  **正文、改章等一切生成内容不进聊天流**——agent 一律调工具产出，聊天里只有对话、思考、工具卡和成品卡（入书卡）；没入书的草稿连工具卡详情里也不出现（工具用 `ToolResult.card` 把详情换成给作者看的说明）。
  流式内容周期落进 job 的 `payload.answer` / `payload.draftText`，服务端是唯一真相源。
- **写章**（走向卡已废除，用户决策：聊天驱动、agent 自主定走向；正文由主智能体派写作子智能体写，见 DECISIONS §15）：`job:startWrite [bookId, hint?]` → 若书开了 `planMode`，先出本章计划书并停在 `waiting_user`（step = `plan`），
  `job:approvePlan [jobId, feedback?]` 后入队 → `runAgentLoop(mode:'chapter')`：`get_write_context` → 主智能体写任务简报、`write_chapter_draft` 派写作子智能体（分段交稿 → 自检有 major 就退回写手自己改，最多 2 次 → 交回执）→ `commit_chapter`（纪要缺省用回执里的）→ 沉淀（evidence 照抄回执原句）→ `finish`。
  回给主智能体的只有章题 / 字数 / 自检报告 / 纪要与沉淀线索，不回灌全文（要核对用 `read_last_draft`）。
  沉淀必须带证据：写章任务里 `save_card` / `save_foreshadow` 要附本章原句（`evidence`），服务端核对原句确在正文里才落库（见 `agent/evidence.ts`）；聊天模式由作者点名，不强制。
  有效章数每满 8 章自动排一次后台审计（章数 < 2 不审计）；审计 = 原审计 + 巩固（见下文「巩固任务与文风」）。**写完停手**，agent 不自动续写。
- **章节指引**（2026-12-03，DECISIONS §20；`agent/chapterGuide.ts` 只有上限与纯函数）：每章一份「写给这一章的要求」——**只装写作前的设计与改稿前追加的要求**，不放改稿流水账、不放纪要、不是作者原话堆。起因：作者原话「写章后期更新修改时会忘掉很多很久之前设计的本章设计」。
  - **存储**：`chapters.guide`（随章行走）+ `lines.next_guide`（下一章要求槽：作者提前为还没写的那一章登记的要求）。`store.setChapterGuide` / `setNextGuide`；`insertChapter` 带 `guide`、入书后清空本线的槽。
  - **工具 `update_chapter_guide`**（`tools.ts`，写类——只读模式白名单自然拦）：传 `chapterId`（id /「第N章」/ 章题 /「last」）改那一章的指引，不传 = 本线下一章要求槽；`set`（整体替换）/ `append`（末尾加一段，与末段完全相同则不重复、回「已有」）/ `clear:true`（清空）**三者恰好传一个**；trim 后单次 1–8000 字、结果上限 8000（超了拒并说明）。回执 data = 目标（`第N章《title》` / `下一章`）+ 操作 + 改后全文（截 3000），summary 如「章节指引（第 1 章《暗门》）：已追加一段」，卡片详情是改动片段。手机端中文名「章节指引」。
  - **读**：`read_chapter` 在该章 guide 非空时于正文前加 `【本章指引】\n…`（截 3000）再接原 data；`get_write_context`（`buildWriteContext`）在槽非空时末尾多一节 `## 下一章已登记的要求`（截 3000）；`chapter:get` 随 `Chapter.guide` 带回，不另开通道。
  - **种子**（`loop.ts` `commit_chapter`）：`guide` = 非空段以空行拼接——`## 作者交代`（`opts.chapterPlan || opts.chapterDirection`，截 2000）+ `## 提前登记的要求`（**取入书那一刻槽里的最新值**，截 3000：写章途中导演还可能往槽里追加，用开跑时的快照会把后登记的丢掉）+ `## 写作时的设计简报`（`lastDraft.brief`，截 3000）。章行的 `meta` 从此写 `'{}'`——原先写的 `brief` / `direction` 全仓零读者，已停（老行不动；**messages 表工具卡的 `meta.brief` 是派写手卡的摘要，另一回事，保留**）。
  - **注入**（`WriterInput.guide`）：新章在任务简报之后加 `## 本章指引（写作前定下的设计与要求，必须照办）`（`opts.chapterGuide` = `runAgentChapterJob` 开跑时读的槽，截 3000）；整章重写（`revise_chapter {brief}`）在修改要求之后加 `## 本章指引（本章当初的设计；与上面的修改要求冲突时以修改要求为准）`（`chapter.guide`）。写章任务的 task 文本追加 `作者提前登记的要求：…`（截 2000）；计划模式下 `genChapterPlan` 的输入同样带「作者提前登记的要求（计划必须照它定）」。
  - **导演纪律**（`agentSystem` 工具纪律，三种模式共用）：①作者对还没写的章提要求、这次不动笔 → 当场 `update_chapter_guide`（不传 chapterId）登记为下一章要求，别只留在聊天里；②改稿前作者提的新要求先 `append` 进该章指引再动手，作者推翻旧设计则顺手改 / 清指引；③`read_chapter` 会带回本章指引，改稿以它为准（作者本次明确推翻的除外）；写新章先看 `get_write_context` 的「下一章已登记的要求」。真实模型遵不遵从要线上观察。
- **前情梗概（长期记忆）**（`director/storyRecap.ts`）：每条线一行 `running` 梗概（`memories.kind`），新章入书后把新章纪要并进去、**原地更新**，
  固定四段（主线脉络 / 伏笔状态·已埋已回收 / 人物关系 / 时间地点），目标 1500 字、超 2200 字先让模型压一次、仍超硬截。
  全部 fire-and-forget：失败只记日志并冷却 60 秒，绝不让写章任务失败；同一条线同时只跑一个合并循环。
  没有梗概（或落后于章）时，`get_write_context` / `delete_last_chapter` 之后在后台补建；删末章盖到梗概时删行待重建，不做「反合并」。
  旧的逐章压缩块（`kind=legacy`）只读保留、不再新增，仅在首次合并时当参考材料、没有 `running` 时回退注入。
  纪要被导演改稿更新（`revise_chapter` 的 `summary`）后，已并进梗概的章按新纪要更正（合并请求里的「纪要已更新的章」段，不重写纪要）；
  巩固任务时整份重建（`rebuildRunningRecap`：全部纪要 + 最近 30 章事件时间线 + 旧梗概作参考 → 新梗概，主线脉络为空 / 不足三段有内容 /
  新梗概不足旧的一半都算不合格），失败或不合格保留旧的；重建与合并同线串行，结束后把被挡下的合并接着做。
  改稿（`revise_chapter` / `job:startRevise`）成功后同样走后台：按新正文重写该章纪要，再对梗概做增量合并——**除非导演在 `revise_chapter` 里交了 `summary`**（2026-12-03，DECISIONS §19）：
  `onChapterRevised(id, { summaryFresh: true })` → jobs 层去抖时按章记、同一章以最后一次为准 → `noteRevisedChapter(id, { summaryFresh })` 不进 `pendingRevisions`、改走 `pendingCorrections`
  （登记 + schedule + 子线继承的章 `invalidateInherited`），后台**只并入、不重写**（重写不知道导演改了什么设定）；
  合并请求的「〔纪要已更新的章〕」段（导演改稿后交的新纪要）指令写明「被新纪要推翻的旧说法删掉；已废的伏笔从已埋里去掉、不要挪到已回收」，有章待更正时现有梗概标题注明「可能含已被改稿推翻的旧说法」。
  **导演还能直接改梗概**：`patch_recap` 工具（`agent/tools.ts`）→ `storyRecap.applyRecapPatch(lineId, edits)`——对 running 梗概做字面替换（`find` 全部出现都换、`replace: ''` = 删），不改覆盖范围；
  全部命中才写、任一 `find` 不在原文里整批不写（`ok:false`「没命中原文」+ 未命中列表 + 当前梗概原文）；这条线正有合并 / 重建在跑时先排进 `pendingPatches`，那一步落库后、下一步开算前套用（`flushPatches`，
  `run()` 每步之后与 finally、`rebuildRunningRecap` 的 finally 各查一次），套用时未命中只记日志 `[recap] 导演修改前情梗概未命中（后台已改写）：…`、不抛，排队期间换过库的批次不套；成功记 `[recap] 导演修改前情梗概：n 处（line=…）`。
  改到子线也继承的章（在分叉点之前）时，那些线的梗概行删掉，下次进入时整份重建；它们的合并恰好在跑，那步作废、下一步重算。
- **事件时间线与人物已知清单（全书档案）**（`director/archive.ts`，阶段二）：每章入书后用 utility 槽按正文抽 3-10 条事件（类型 事件 / 关系变化 / 地点转移 / 伏笔、涉及人物、地点、一句话描述、本章原句；提示词点名必记类别——关键行动、**没名字的新出场人物**、新物件、地点转移、关系变化、伏笔、人物得知的信息），
  落 `events`（挂章节 id）；同一次产出「谁因此得知了什么」追加进人物的已知清单 `character_knowledge`（挂人物，每人上限 30 条、超出丢最旧、同一件事只记一次），以及「本章对人物表里的人用了什么称呼」积累成人物别称 `characters.aliases`。
  原句复用 `evidence.ts` 的归一化规则逐字核对，对不上的先退一步取最长公共子串（`evidenceFallback`：同一套归一化 + O(n·m) 滚动数组 DP，≥ 12 字就把正文里对应的那一段原文当 evidence——两头标点 / 换行修掉，逐字来自正文、再核对必过；不足 12 字照旧丢弃），日志留痕「原句对不上正文，退一步取最长逐字片段（N 字）」并附模型引的原句；仍对不上的整条丢弃并**逐条留痕**进 `[archive]` 日志（描述 + 所引原句截 120 字 + 原因：对不上 / 太短 / 没描述）；人物表里查无此人的「得知」同样不记、同样留痕。
  **「得知」指向自己的不记并留痕**（`pointsToSelf`，只拦两种形态、判定保守）：fact 形如「对方 / 来人 / 那人 / 他 / 她…是 / 叫 / 名为…X」而 X 含这个人自己的本名或别称，或 fact 以本名 / 别称 +「是」开头——真实抽查补问得到「周衡得知：对方是周探长」，周探长就是周衡的别称；本章主抽取刚报上来的别称也算（别称是抽取之后才追加的，头一回用别称呼人物的章才拦得住）；主抽取与补问两条路径落库前都过这一关，日志「[archive] 第 N 章有 n 条「得知」指向自己（自指所知不记）」。
  事件被丢弃时，挂在它上面的「得知」也逐条留痕（谁 + 得知内容 + 所引原句，原因「随所属事件被丢弃」）。
  **已知清单是必答项**：整章一条都没抽到、而本章出场（本名或别称在正文里出现，含这一章才报上来的别称）的人物不少于两人，
  **或**有「得知」随被丢弃的事件一起丢了时，再补问一次只问「谁得知了什么」（独立身份行「你是人物所知记录员」，最多一次，仍为空只记日志）；
  **或**正文有「报名字 / 亮身份」的字面迹象（`NAMING_CUE`：名字 / 名叫 / 姓名 / 真名 / 本名 / 化名 / 自称 / 原名 / 名号 / 身份 / 其实是 / 原来是 / 在下 / 姓，以及「叫」——排除叫道 / 大叫 / 叫了这类只是喊、使唤的搭配），
  而已落库的已知里没有一条像「姓名 / 身份」类事实（`NAME_FACT`：fact 含名字 / 名叫 / 叫 / 姓名 / 真名 / 身份 / 姓 / 字号 / 来历等）时也补问——真实模型重放同一章，一条低价值所知就让「全空」不成立、关键的「某得知某姓名」却随事件被丢；
  没有迹象、已有姓名类事实、或没有人物表里的人出场（记不到谁头上）时不问。这一类补问的任务点名只补姓名 / 身份类并带正反例；主抽取提示把「谁得知了谁的名字 / 身份」列为必答小项（输出结构不变）。
  补问提示点名别漏「得知对方姓名 / 身份」，主抽取与补问都带方向正反例（甲把名字告诉乙记「乙得知」，「告知 / 嘱咐 / 问」不记成得知）；
  补问的每条带原句核对，落成一条「X得知：…」事件挂进清单，与主抽取已记下的同一件事不重复落事件。
  **称呼也是必答项**：提示词列出「本章出场」的人（服务端按本名与已有别称现算），要求逐个报称呼并给类型示例，只叫本名的写 `"alias":"无"`（服务端当没有、不留痕）；
  有出场人物一个称呼都没报上时，随补问顺带问（不单独调模型，没人都报上时补问提示不带称呼段）。
  **别称**必须是本章正文里逐字出现的字样（服务端核对），不在人物表 / 等于本名 / 是别人的本名 / 不足 2 字 / 含非汉字（带省略号 / 破折号的残词，如「师——」）的一律不记并留痕；**还得像称呼**（`aliasLooksLikeCalling`，2026-12-01 实锤：菲林→年轻外乡人 / 铜级 / 老手、梅露→淡青的 / 小东西 / 那团淡青 / 胶体、伊莉丝→这女人）：含本名的字（三娘 ⊂ 柳三娘、顾某、老周；比对前先剥掉「老 / 小 / 大 / 阿」前缀，免得「老手」对「老周」成立），或是头衔称谓类（姐 / 哥 / 兄 / 爷 / 太太 / 先生 / 大人 / 探长 / 老板 / 圣女 / 艄公 / 后生…）、或是「X 客 / 侠 / 王…」这类诨名；带 这 / 那 / 某 / 年轻 / 之类 / 的 / 团 / 球 / 东西 / 女人 / 男人 的泛指描述一律不算，不记并留痕「（不像称呼：泛指描述 / 指示代词）」。提示词同步写明「只报称呼、不报怎么描述这个人」。
  **存量别称一次性清理**（`sweepLegacyAliases`）：每个库清一次——启动时（`index.ts`）与每次换库后的第一次档案抽取各跑一次，按同一规则只删不像称呼的、逐条记 `[archive] 清理存量别称：…`，不动人物的 updated_at。
  只增不删（唯一的例外是上面的一次性清理），同一别称给几个人物时各记各的、不强行判归属；分叉随人物副本走。模型把别称当人名写时服务端按已知别称换回本名。
  **它只是参考材料**：不自动改设定卡、人物状态或正文，作者保留最终决定权。
  「第 N 章」不落库，由读的一方按自己那条线的有效章序列现算。调度与梗概合并同款：fire-and-forget、失败只记日志并冷却 60 秒、同线串行、恢复过备份或章被改删则不写回；
  `archive_marks` 记每章抽取时的正文指纹——没抽过或正文改过（`noteRevisedForArchive`）的章才抽，抽过且没变不重复调模型，长书回填新的先抽（每轮至多 60 章）。
  导演能读改事件时间线：`list_events`（读工具，进了 `READ_TOOLS`——只读白名单与调查员清单自动放行；`resolveChapterRef` 同款解析、不传 = 最新一章、没抽过的章回说明文案）与
  `update_event`（部分更新 description / kind / characters / place 或 `delete:true` 单独删单条；characters 数组或「甲、乙」字符串都收；删除先置空 `character_knowledge.event_id` 再删行（FK 开着，置空要在本连接上临时关掉 FK 检查）——已落库的「得知」是人物记忆，保留；data 固定提醒「后台按最新正文重抽会覆盖」；不做新增，新增归后台抽取；成功记 `[archive]` 日志）。
  钩子：入书（`jobs.onChapterCommitted`）、`get_write_context` / `delete_last_chapter` 后补建、改稿后重抽——agent 改稿（`revise_chapter`）的刷新经 `LoopOpts.onChapterRevised(id, { summaryFresh })` 交给 jobs 层**去抖**：一个任务里同一章改几次，只在任务结束（含取消、失败，`finally` 里 flush）时 `noteRevisedForArchive` + `noteRevisedChapter(id, { summaryFresh })` 各一次（纪要是否由导演交了按最后一次算），纪要重写 / 梗概合并 / 校对随之一遍（2026-12-01 实锤：第 7 章在一个聊天任务里被改 5 次、重抽 5 遍）；`job:startRevise` 一任务一改，照旧立即刷新（不传 summaryFresh）；直接调 `runAgentLoop` 不传回调也是立即刷新。删末章时它的事件 / 所知 / 抽取记录随章级联删除。
  同一章被多条线共享时，同名人物在各线的副本各记一份所知。
- **巩固任务与文风（长期记忆阶段三）**——作者保留最终决定权：任何情况下不自动改正文，设定卡 / 人物状态 / 伏笔的不一致只作为建议，系统整理的内容一律标「以正文为准」，不新增确认步骤。
  （纪要对照原文校对曾是这一阶段的一环，**2026-12-03 整套裁撤**（`director/consolidate.ts` 已删）：线上产出一直是破坏性的——整句指认被换成正文碎片「…安葬。推车。途中…」或整句删成「（删除）」，纪要改残；
  导演已能自己交纪要（`revise_chapter` 的 `summary`，§19），校对只剩挑错字的小价值，却多一条后台循环 + 每章一次模型调用。`archive_marks.summary_hash` / `summary_prev` 两列留在表里不再读写，`store` 的 `unproofreadChapters` / `markSummaryProofread` / `applySummaryProofread` 与 `evidence.phraseInText` 一并拆除；
  纪要里正文没有的用词交给导演：改稿顺手交 `summary`，或 `patch_recap` 直接改梗概。）
  - **巩固任务**（`director/consolidation.ts`）：每个审计任务（含手动「跑一次全书审计」）出完原报告后另调 utility 槽（身份行「你是设定巩固员」）——
    对照最近 4 章原文与事件时间线复核设定卡 / 人物状态 / 伏笔，不一致进报告的「设定卡复核 / 人物状态复核 / 伏笔复核」发现（只是建议）；
    把正文里立住、设定里没有的事实提炼成新卡（非钉选、`tags` 标「系统整理」、`data` 附整理说明 / 依据原句 / 出处；依据原句核对、与现有卡同题（去空白标点比）不重复、每次至多 5 张）。
    再整份重建前情梗概与刷新文风画像，结果都进报告；总评后追加「【巩固】…」一段。与原审计分开调用、分别兜底：
    任一步失败只记日志、在报告里写明「没做成」，审计任务照常 done。聊天里的审计（`actions.audit`）只出文本报告，不做巩固。
  - **文风画像**（`director/styleProfile.ts`，`books.style_profile` 每本书一份）：确定性统计纯代码算——「字」= 字母 / 数字 / 汉字（不含标点空白），句以 `。！？…` 分，
    短句 = 10 字以内，对白 = 引号内的字，人称按旁白（去引号内）里「我」与「他 / 她 / 它」的次数比（少于 20 次不下结论、超 1.5 倍才算），高频词用 `Intl.Segmenter` 分词、去人物名与停用词；
    模型（身份行「你是文风画像师」）看近 5 章开头提炼 3–6 条要点、各带原句核对，对不上就丢。巩固时刷新；不足 2 章有正文不画像。
    写作子智能体系统提示在作者的文风设置与范文**之后**附「本书既有文风（系统整理，供参照）」，不覆盖作者设置；审读 / 审计的提示也带它。
  - **审读的「风格」一节**：审读主调用之后另调一次（身份行「你是文风审读员」），对照作者文风设置 / 画像 / 前几章开头指出偏离，引句逐条核对本章正文；
    确定性指标不调模型——字数偏离目标（超出 ±20% 才提）、高频口癖（某词本章密度 ≥ 其余章节 3 倍且够密；常见叙事口癖词门槛低些，场景词要密得多，作者的正向词不算）。
    报告里多出「风格」「风格偏离」「风格·指标」几条发现与至多 2 条风格建议，只建议不改稿；模型那步失败只是少它，审读照常出。
- **写作简报**（`director/context.ts` 的 `buildStoryBrief`）：主智能体与写作子智能体共用同一份上下文——钉选设定 → 前情梗概 → 人物现状 → 未闭合伏笔 → 本章出场人物人设（含「已知」清单）→ 相关设定卡 → 相关前情 → 近 8 章纪要 → 已批准的本章计划。
  写作子智能体的记忆简报以任务简报作 focus，会多带出场人物的人设（`characters.data`，最多 6 人，各带最近 6 条「已知」）与相关设定卡（非钉选里本章提到的，带完整 `data`，最多 5 张）；本章出场人物按**全部称呼**认（`store.mentionsCharacter`：本名或别称在简报里出现，简报写「船娘」也算点到柳三娘），人物现状 / 出场人物一行带「又称」；
  **相关前情**（`search.pickRelated`）按简报里的人物（本名或别称匹配）与关键词（分词，书里已有名目的优先、写作指令用词排除）挑最相关 6 条事件（人物 ×3 + 关键词 ×2/1，同分取较新的章）+ 至多 3 段原文摘句，都带章号，整段 ≤1500 字、标题注明「系统自动整理，以正文为准」；没有简报文本的通用简报只带最近 5 条事件。
  **摘句只取「简报里的人物（任一称呼）× 简报关键词」同一段里都出现的段落，没有人物时至少 2 个关键词同段**——逐段按字面核对、不走 FTS（有没有 FTS5 结果一致），只按人物兜底的段落不要（真实模型抽查出过「沈青梧没往码头去」），一条都不够就少给甚至不给，不硬凑。
  `books.styleSample` 作「文风范例」，连同红线 / 正负词 / 文风 / 目标字数由服务端自动附进写手的系统提示（硬约束在前、记忆简报在后），`genStyleRefs` 按简报检索一段范文作起点。
- **全书检索**（`searchIndex.ts` 分词与索引、`search.ts` 的 `searchProject`，`search_project` 工具用它）：写入与查询都用 `Intl.Segmenter('zh', word)` 分词——分词器不认识人名，所以原文里相邻的单字两两成词（「林晚蹲」→ 林晚、晚蹲），虚词与提问套话是停用词。
  章节正文段落进 FTS5 表 `search_fts`（BM25），入书 / 改稿同步重建该章、删章即删，每次换库后自检一次补上缺的章、清掉孤儿；标题 / 纪要 / 设定卡 / 人物 / 伏笔 / 事件体量小，查询时在内存里用同一套分词与 BM25 打分。
  任何查询先做原样子串命中（排在最前、按章序——「最早哪章出现」看第一条），再补分词命中（按相关度；多个词先要求全中，全中没有放宽到任一）；短词（不足 3 字或分词后为空）只走原样命中。
  没有 FTS5 时正文退回 LIKE 筛候选 + 内存打分（`searchProject` 的 `scan` 选项可强制走这条路）。每条命中带本线「第 N 章」、出处类型、摘句；只在纪要或标题里命中的逐条写明「正文里没有，以正文为准」，全部正文都没命中再加一行总提示。
  **按人名查时连同别称一起找**（`aliasExpansion`）：查询里点了名的人物（本名或别称，`store.callNamesOf`），其余称呼也按原样找一遍——正文写「船娘」，搜「柳三娘」也查得到那场戏，反过来搜「船娘」也查得到写本名的段；靠称呼才命中的行标明「该段以『船娘』称呼」（查询用的是别称时标「以本名『柳三娘』称呼」），开头一行写明展开成了哪些称呼，全部正文都没有原样出现时加一行提示。
  「柳三娘」里含有「三娘」：判断某段用了哪个称呼要先遮掉同一人物更长的称呼（`termAt`），写本名的段不能标成以『三娘』称呼。人物行带「又称」；`get_character` 的 name、`list_characters` 的 q 同样认别称；五个人物工具（`get_character` / `patch_character_state` / `update_character_data` / `update_character_tags` / `save_character` 改路径）的 id/characterId 字段经 `resolveCharacter` 也认本名 / 别称（共用别称回「指代不明」，绝不静默选第一个——线上实锤：模型把名字填进 id 字段报「人物不存在」被迫 list 重试）。
- **agent 循环**（`agent/loop.ts`）：`maxTurns` 30；每轮重建系统提示，注入书的基础信息、红线、正负词、文风与记忆简报（前情梗概 + 主要人物名单），稳定内容在前、动态在后（DeepSeek 前缀缓存按前缀命中），防长程遗忘。主智能体的拦截工具 `finish` / `write_chapter_draft` / `read_last_draft` / `commit_chapter` / `revise_chapter` / `spawn_subagent` 内联在 loop.ts；
  普通 CRUD 工具在 `agent/tools.ts`（读 / 写 / 删 / 线操作四类），返回 `{ok, summary, data, card?, cardMeta?}`——summary / card / cardMeta 给作者的工具卡（card = 展开后的详情，缺省用 data；cardMeta 并进卡片 meta，如累计字数、任务简报摘要），data 给 LLM（上限 30000 字）；**模型只看 data**。
  `execToolUse` 把一次工具调用的执行与落卡收在一处；`runToolBatch` 把同一轮的工具调用整批执行完（`finish` 之后的同批工具照常执行，不悄悄丢掉模型交代的工具），返回 finish 是否已收工。
  - free 模式（`job:startChat`，历史取最近 12 条 chat 消息）没有写章权限：意图工具 `propose_chapter` / `request_review` / `request_audit` 转成排队任务或文本回报。
    纪律：涉及书里已发生的事先查再答，查不到就明说不确定；作者表达的长期偏好当轮存成钉选卡；开书引导定下的终局方向也落库为钉选卡「终局方向」。
  - **只读模式**（2026-12-02，作者显式控制导演能不能改东西）：`job:startChat [bookId, text, readOnly?]`，模式随消息走、记进 `payload.readOnly`，任务按开始时的模式跑；运行中收到**写作模式**的插话即解锁（见上文「运行中插话」），不响应开关本身。free 模式下只读任务的 `runOne` 用**白名单** `READONLY_ALLOWED`（读工具 + `list_lines` / `get_character` / `list_card_kinds` / `spawn_subagent` / `finish`）把关，其余（save_* / patch_* / delete_* / 线操作 / `revise_chapter` / `propose_chapter` / `request_*`，以后新增的工具默认也拦）一律 `{ok:false, summary:'已拦截（只读模式）', data:'只读模式：不能改动任何内容。用文字给建议或示例，请作者切回「写作」后再发'}`——卡照落（作者看得见导演试过）、模型只看 data；系统提示附「## 只读模式」一节。只读下**完全不追问**「光说不练」（`promiseToAct` 分支带 `!readOnly`；线上实锤：导演一句「我这就动」被追两次、连发两条几乎相同的更正），系统提示明令不说「这就改」「我这就动」、要落实的改法一律写成「切回「写作」后发一句……」。写章任务（chapter 模式）不受影响；调查员的 readOnly 透传只是双保险。
  - **子智能体**共用 `runSubagent`（同一套循环嵌套跑，`maxTurns` 调查员 12 / 写手 16——12 轮实锤不够：5 段交稿 + 2 次读 + 2 次退回就跑满、回执都没交）：透传父任务的取消信号与看门狗喂狗、只能调自己清单里的工具（模型幻觉出清单外的工具直接拒）。
    作者可见性看规格有没有 `cardMeta`：调查员对作者不可见；写作子智能体每调一个清单内的工具落一张工具卡（白话与思考照旧不进时间轴，清单外的幻觉工具不落卡）。
    `spawn_subagent` 派只读调查员（只带读工具、只回报结论，要翻大量资料但只要结论时派它去）；`write_chapter_draft` 与 `revise_chapter` 的 `brief` 派写作子智能体（`agent/writer.ts`）。
  - **写作子智能体**：`write_chapter_draft {brief（60–4000 字，过短 / 过长都退回重提）, title?, targetWords?}` 派它。writer 槽、思考关、每轮 8000 token；工具 = 13 个读工具（`READ_TOOLS` + `get_character`，`get_character` 带〔已知清单〕）+ `submit_draft`（分段累计，按累计字数发 `job:progress`；`done` 时 lint，有 major 且退回不足 2 次就退回，附问题与负向词的全部出现位置；已有草稿时的空段 = 复检请求，直接复检而不是退回「这一段是空的」）/ `revise_draft`（字面量精确替换，未命中报错；被退回后改完**自动复检**——过了 data 说「复检通过，可以 finish」，没过按复检口吻再退回、同样计入退回次数）/ `finish`（回执：纪要 + 章题 `title`（可选）+ 人物状态 / 伏笔 / 设定线索，各带 evidence；服务端用 `evidence.ts` 同一规则核对原句确在草稿里，对不上的丢弃并标出）。
    **章题规则**（真实模型把「未定，由写手拟题」原样传进 `title`、两章章题都落了这句占位话）：`isPlaceholderTitle` 判占位——空、整串（去书名号 / 标点 / 空白）是 未定 / 待定 / 暂定 / 未命名 / 无题 / 无 / 略 之一或形如「第 N 章」、带「由写手 / 子智能体 / 作者…拟 / 定 / 起 / 取」「写手…拟题 / 定题」「拟题 / 自拟 / 另拟」这类指令措辞、去空白超 24 字；**判定保守**，「吉凶未定」这类真章题不算。导演给的是占位章题时：派写手卡与交稿卡按「第 N 章」称呼（N = 本线有效章数 + 1）不露占位话，写手首条 user 消息加「章题由你来拟：交回执时用 finish 的 title 给出 2–12 字的章题」，`finish` 的 `title` 服务端清洗（去书名号与「第 N 章」序号前缀；不足 2 字、超过 12 字、形如「第 N 章」、占位措辞的视为没给）；入书章题 = 导演真章题 > 写手拟的 > 「未命名」，`commit_chapter {title}` 可改定（传占位话不覆盖、沿用草稿章题并在 data 里说明；没传而章题是「未命名」也在 data 里提醒）。超轮 / 纯文本兜底等没走 `finish` 的路径按「写手没给」处理。
    时间轴上作者看得到全过程：动笔前先上墙一张「派写手」卡（详情 = 任务简报全文，`meta.brief` = 前 120 字直接露在卡面），写手每调一个工具落一张卡（`meta.words` = 那一刻的累计字数，详情只有说明与自检结论、不带正文），交回再落一张「写手交稿」卡（字数 + 自检结论 + 纪要）。进度从动笔的 0 字报起，写手收工（含取消）清空；整章重写（`revise_chapter` 的 `brief`）同样落卡、报进度（相位 `revise`）。
    跑满轮数没交回执：用已收稿内容 + 空纪要继续；没走交稿工具、直接输出够长（≥200 字）的正文：整章收下并在回执里注明；取消沿 AbortSignal 上抛，草稿只在内存里、不入书。全文只存在主循环的 `lastDraft` 供 `commit_chapter`；任务简报入书时种进章的章节指引（`chapters.guide`，见上文「章节指引」），章行 `meta` 不再写 brief / direction。
  - `revise_chapter` 三条路径：`edits`（主智能体先 `read_chapter`，直接给「原文 → 改后」，未点名处一字不动；逐条校验，缺 replace 的整条拒，免得半截 edit 被当成删除）→ `brief`（作者明确要求推倒重写时派写作子智能体，看着原章改、不查字数）→ 只给 `instruction` 时兜底走 `genRevisePlan`。另有可选 `title`（只给 `title`、没有 edits / brief 就是纯改章题：清洗后直接改 `chapters.title`，正文 / 纪要 / 字数不动；空 / 占位话 / 超 24 字拒，同名 ok「章题没变」；可与 edits / brief 同用，先正文后章题）。
    另有可选 `summary`（2026-12-03，DECISIONS §19；声明在 `input_schema.properties` 里）：导演交的本章新纪要（trim 后 30–2000 字，否则「纪要无效」、什么都没动）——与 edits / brief / title 同用时正文改完直接 `updateChapterSummary` 落库、`onChapterRevised(id, { summaryFresh: true })`，后台只并入前情梗概、不再重写；
    **只传 `summary`**（没有 edits / brief / title，instruction 视为说明）= 只更新本章纪要，正文 / 章题 / 字数不动、事件不重抽；没传则照旧 `summaryFresh: false`（后台按新正文重写）。
    回执 data：传了说「纪要已按你交的落库（后台不再重写）」并提醒用 `patch_recap` 清旧说法；没传说「本章纪要会在后台按新正文刷新（后台不知道你改了什么设定，改完顺手交 summary 更准）；前情梗概里涉及本章的旧说法需要你用 patch_recap 清理」。
    导演系统提示的「工具纪律」带一条「revise_chapter 改完正文要顺手交 summary；涉及设定变化的，再用 `patch_recap` 把前情梗概里被这次改稿推翻的说法改掉或删掉」——真实模型遵不遵从要线上观察。
    都经 `store.replaceChapterContent` 替换旧版（不再留底），成功后的后台刷新经 `onChapterRevised` 去抖（见全书档案一节）；`job:startRevise` 无人值守链路照旧走 `genRevisePlan`（一任务一改、立即刷新）。
- **自检与落库语义**（`lint.ts`）：书级负向词（`books.negative_words`）命中即 major，正向词只提示。save_* 工具按**部分更新**语义工作：未传的字段保持原值（详见踩坑 3）。
- **LLM 生成只走 agent**：新写作能力一律做成 agent 工具或拦截工具；手机页面只做手动操作与只读展示（正文无编辑器）。范文库（`samples.ts`：txt 导入、书级绑定、`read_sample`）供 agent 翻阅。

### 手机端（`mobile/`）

- 页面：Connect / Shelf / Onboard / BookWorkspace（写作·阅读·设定·线）/ Read / Cards / Lines / Settings，写作页拆在 `pages/write/`。连接地址在 `lib/conn.ts`（`DEFAULT_BASE_URL` = Tailscale IP:3910，连接页可改）。
- **写作页只有对话**（2026-12-02 用户决策「这些快捷键全都删掉不需要这些功能，让ai想干嘛干嘛就行了」）：没有任何任务触发快捷入口——「写下一章 / 审读 / 全书审计」早已全对话化，入书卡上固定的改章钮（更狠 / 更柔 / 加长 / 缩短 / 重写）与自由输入框这次删掉；开章、审读、审计都经聊天委托给导演（`propose_chapter` 等意图工具）。入书卡上模型给的建议钮（`recap.quickActions`）与阅读页章末改章条（`QuickActionsBar`）已删（2026-12-02 用户决策）——它们点了会直接发起改章任务、不经聊天、只读开关管不到；删掉后改章只剩聊天委托导演一条路。服务端 `job:startWrite` 等通道不动。
- **只读开关**（`lib/readonlyStore.ts` + `InputBar` 左侧的「只读」钮）：开着实心高亮（`aria-pressed`），发送时带 `readOnly:true`，输入框占位「随便问，不会改动任何内容」；手机本地记住（走 `lib/persist.ts`：APK 原生 Preferences / 浏览器 localStorage——不用 zustand 的 persist 中间件，它只写 localStorage，WebView 重启会丢），不按书存；只跟下一条消息走，不动在跑的任务。有可插的在跑任务时输入框占位改「（会插进当前任务）」（`Write.tsx` 用 `isInjectableJob(active)` 算、传给 `InputBar`），插话的作者气泡下方多一行状态（`MessageRow` 看 `meta.injected` 与 `meta.deliveredAt`）：「等导演手头这轮做完」→ 送达后「导演已看到」；任务结束都没送到则「没赶上，这句没被处理」。
- `lib/bridge.ts`：`buildApi(transport)` 跑在 fetch + 单例 `EventSource('/api/events')` 上；invoke 带 30s 超时；SSE 断成 CLOSED 后手动退避重建并派发 `nm-sse-reconnect`。
- 数据层 = TanStack Query（`lib/queries.ts`，写后按 key 失效）；UI 态 = zustand（`uiStore`、`tickerStore`、`conn`）。query 结果按可空处理（`.data?.x`）。
- 流式恢复：前端收到的 delta 长度与 total 失配时用 `job.get` 补拉，不要在前端自行拼接猜测。
- 写手进度条：写作页时间轴底部（`StreamRow`）显示「写手已写 N 字」。实时值来自 `job:progress`（`tickerStore.progress`）；本地没有实时值时取任务快照 `payload.progress`（重开应用），SSE 重连后拉 `job.get` 覆盖——服务端是唯一真相源；任务离开运行态清掉。`ToolCard` 认 `meta.words`（累计字数角标）与 `meta.brief`（任务简报摘要，全文在详情）。
- 样式：Tailwind v4 的唯一扫描源 = `mobile/src`（vite root，无 `@source`）；`styles.css` 用了 `@apply`。
- 原生插件（`mobile-app/android/app/src/main/java/com/novelmaker/mobile/MainActivity.java`）：**`registerPlugin` 必须写在 `super.onCreate` 之前**，否则报 plugin is not implemented。
- **新增契约通道**：① `src/shared/contract.ts` 加 zod 通道 + `Api` 接口方法（有覆盖率断言，漏一个编译报错）；② `src/main/handlers/` 对应域文件用 `Pick<HandlerTable, …>` 标注，并在 `index.ts` 汇总；③ 写 handler 本体。客户端方法由 `buildApi` 自动派生。

### 部署、发布、门禁

- **生产 server 跑的是主 checkout 的 `dist/main/index.js`**（`C:\Users\14270\.local\share\opencode\worktree\754ca1\v2-rebuild`，分支 main——2026-12-29 分支重整后主 checkout 即持 main）。**开发线（worktree）里绝不 `deploy` / `apk`**——会让生产寄生在待删的目录上，还会打 tag 推版本。开发线只靠冒烟验证，合并回主 checkout 后再部署。
- **判断生产是否落后**：比对 `GET /api/health` 的 `build.sourceHash` 与 `node scripts/build-info.mjs --print`（指纹 = `src/main` + `src/shared` 全部 .ts 的内容哈希）。
  不要拿 health 的 version 跟 `package.json` 比——出包后才 bump 版本号，那个判据恒成立。
- `npm run deploy`：有任务在跑时拒绝重启（`--force` 强行，任务会被标 failed）；`--if-stale` 指纹一致则不动；仅支持 Windows。
- **停止服务没有命令**，三条路：① 托盘菜单「退出」——关 HTTP、关托盘、exit 0，最干净；② 前台起的（`npm run start` / `npm run dev`）按 Ctrl+C，走同一条 SIGINT 收尾；③ `npm run deploy` 拉起的实例没有控制台，只能按 PID 强杀——PID 在数据目录的 `server.pid`（deploy 写的）或 `GET /api/health` 的 `pid`，`taskkill /F /T /PID <pid>`（Git Bash 里加 `MSYS_NO_PATHCONV=1`）。
  强杀没有收尾，下次启动时 `recoverJobsOnBoot` 把被打断的任务标 failed（可重试）。升级不用手动停：`npm run deploy` 自带停旧服务。
- **server.log 每行带时间戳**（`logStamp.ts`，`YYYY-MM-DD HH:mm:ss ` 行首）：deploy 把服务的 stdout / stderr 重定向到数据目录的 `server.log`，入口最先给两个标准流的 `write` 包一层——console.* 与直接 `process.stdout.write` 都盖戳，多行消息逐行盖；Node 自己的 ExperimentalWarning 不经 `write`、不带戳。排障时拿任务表的 `createdAt` 对日志时间，不用再倒推。
- `npm run apk`（`build-apk.mjs`）：先 `deploy --if-stale` 再出包（`--skip-deploy` 跳过），只能在跑生产 server 的 checkout 里执行。链路 = vite build → Tailwind 哨兵 → `sync-bundle` → `cap sync` → `gradlew assembleDebug` → 根目录 `NovelMaker.apk` → `pack-mobile` 部署为更新源。
  **出包前先装 `mobile-app` 的依赖**：`cd mobile-app && npm ci`。Android 壳是独立的 npm 包（有自己的 `package.json` / `package-lock.json`），根目录 `npm ci` 装不到，`build-apk.mjs` 也不代劳——`npx cap sync android` 与 gradle 都在 `mobile-app` 下跑，读的是那里的 `node_modules`，没装就在 `cap sync` 这步失败。
  **只改主进程的提交不出 APK**（内容相同的包只会白白打断用户安装）；手机端有改动才出包。
- **版本号**：根 `package.json` 的 `version` 是 semver 单一事实源。`scripts/version.mjs` 按 Conventional Commits 自最新 `v*` tag 推进（breaking → major、feat → minor、fix / perf → patch，其余不升），出包全部成功才提交 `chore(release): vX` 并打 tag。
  APK 的 `versionCode` = 分钟级 epoch 的 int（单调递增，手机端判新只看它），`versionName` = `<semver>-<yyyymmddHHMM>`。
- **门禁** = `npm run verify` 全绿。改主进程代码后必须部署才生效。
- **冒烟**（`scripts/smoke-*.mjs`，打的是 `dist`，须先 build）：每套自带临时数据目录（`NM_DATA_DIR`）与测试端口（3955–3986），**不碰 3910 上的生产服务**；总入口串行、单套 6 分钟超时；输出很长，后台跑并重定向后只看尾部。
  手动起临时服务（行为抽查、真实模型抽查）用 **3990 及以后**的端口：部署冒烟经 deploy 按 3979–3989 找「现有服务」，窗口里有别的服务就会被当成本 checkout 的生产服务（2026-12-01 实锤：抽查开在 3988，`smoke-deploy` 报「首次部署 exit 0」失败）；现在它开跑前会点名被占的端口与 PID。
  临时目录建在 `%LOCALAPPDATA%\Temp`（`nm-` 前缀），每套用完自己删——公共收尾在 `scripts/temp-dir.mjs`（先等子进程退出、关本进程的 sqlite 句柄，再删；被占用就重试）。
  总入口每套跑前 / 跑后比对 Temp 下的 `nm-*` 目录，留下没删的点名并判该套失败。
  - LLM 桩（`smoke-m3-stub.mjs` 端口 3923、`smoke-llm-stub.mjs` 端口 3922）是**队列式**的：每来一次 `/v1/chat/completions` 弹出下一个预设响应，调用顺序一变就全盘错位。改 prompt 步数或增减工具调用轮，都要同步改队列。
    后台记忆调用（前情梗概合并 / 改稿后重写章纪要 / 整份重建，身份行在 `director/storyRecap.ts`；章后抽事件时间线「你是全书档案维护员」、已知清单补问「你是人物所知记录员」，身份行都在 `director/archive.ts`；巩固「你是设定巩固员」在 `director/consolidation.ts`；文风画像「你是文风画像师」与审读风格节「你是文风审读员」在 `director/styleProfile.ts`）与主链路并发到达、顺序不定，走桩的**旁路应答**（按系统提示的身份行识别，不吃队列）；新增后台模型调用照此办理，不要去关功能迁就队列——三个桩（`smoke-m3-stub` / `smoke-writer-subagent` / `smoke-memory`）要一起加，漏一个就会吃掉别的队列。
    子智能体的调用与主循环嵌套到达，同样按 system 身份行路由到**独立队列**（`WRITER_QUEUE` / `RESEARCH_QUEUE`，不吃主队列；身份行「你是写作子智能体」在 `agent/writer.ts`、「你是只读调查员」在 `agent/loop.ts`）。写章队列里没有正文响应：交稿、退回、回改、回执都在写手队列里。
  - `smoke-memory.mjs` 不起 dist 服务：直接调 dist 模块，模型请求打到脚本内的桩（端口 3980），合并是否落库靠 `storyRecapSettled()` 等待。
  - `smoke-memory-archive.mjs`（全书档案，桩端口 3978）同样直调 dist 模块：v2 旧库迁到最新后旧数据一行不少、v3 库带着档案数据升到最新一行不少、事件抽取与原句校验（丢弃的逐条进日志）、已知清单上限与补问（最多一次、仍为空只记日志）、别称落库与核对 / 按本名查到用别称写的段并标注 / 相关前情认得出别称 / 摘句必须关键词共现 / 分叉带走、检索命中带章号与出处 / 短词兜底 / 只在纪要命中的标注、改稿重抽与索引同步、删末章、分叉线章号与所知继承、抽取失败冷却；
    二轮修正：事件被丢时连带丢的「得知」留痕并触发补问（已知清单有内容也补问、与已记的同一件事不重复落事件）、别称残词被拒并留痕、「无」不留痕、出场人物没报称呼时补问顺带问出并落库（人人都报上时补问不带称呼段）、两处提示词的必答措辞与方向正反例；
    三轮修正：正文有报名字迹象而已知里只有别的类型时补问一次并救回「X得知Y名叫Z」（任务点名只补姓名 / 身份类、带正反例）、没有迹象 / 已有姓名类所知 / 没人出场时不补问、补问没补回只记日志；
    收尾补丁：原句与正文有细微出入但共享 ≥ 12 字被救回且 evidence 是正文原样（两头标点修掉）、共享不足照旧丢弃留痕、自指「得知」（两种形态）在主抽取与补问路径都不记并留痕；抽取是否落库靠 `eventExtractionSettled()` 等待。
  - `smoke-memory-consolidate.mjs`（阶段三「巩固与风格」，桩端口 3972）同样直调 dist 模块（审计走 `jobs.startAudit`，在本进程内跑完）：v4 库升到 v7 一行不少（summary_hash / summary_prev 补成死列、guide / next_guide 就位）；
    巩固任务（不一致只建议、提炼卡带原句 / 同题不重复 / 超限截断、挂在审计上原报告照出、巩固全失败审计照样 done）、梗概重建成功与回退、文风画像统计口径手算对照与写手提示附文风、审读风格节。
    （原「纪要对照原文校对」一节随校对裁撤删除——校对曾由 `summaryProofreadSettled()` 等待落库。）
  - `smoke-writer-subagent.mjs` 自带按身份行路由的桩（端口 3976）并订阅 SSE，覆盖交稿 / 退回 / 回执 / 超轮 / 取消 / 三条改稿路径，以及时间轴可见性（派写手卡带简报、写手的卡带累计字数、进度事件与 payload 落库、卡片详情不带正文）；
    占位章题（纯函数直接打 dist 断言判定规则；链路：导演传占位章题 → 派写手卡与交稿卡按「第 N 章」称呼、写手首条消息带拟题要求、`finish` 的 `title` 在 `input_schema.properties` 里、写手拟题入书；`commit_chapter` 传真章题覆盖 / 传占位不覆盖并说明；写手没拟按「未命名」；导演给了真章题用导演的）。
  - `smoke-robustness.mjs`（智能体健壮性，服务端口 3958、自带按身份行路由的桩 3959；服务输出接管后断言日志时间戳）：追问排除（误触「bba」的问句、等作者拍板的报告不被追问；真承诺追问一次、抗议后不再追）、没点名的改稿照常执行、改章题（`revise_chapter` 只带 `title` 纯改名、正文 / 纪要 / 字数不动、无效章题被拒、同名不重复）、章节引用（`read_chapter` / `revise_chapter` 的 chapterId 认「第N章」「last」「章题」，超范围明确拒绝）、工具参数（裸换行 / 内层引号被修复照常执行、`finish` 与调查员回执被截断取前缀收尾、同一工具连续截断要求拆分且输出预算翻倍）、写手自动复检（退回 → `revise_draft` → 复检通过直接 finish；空段提交直接复检）、同任务三次改稿只重抽 / 重写一次、任务失败也刷新一次、别称过滤与存量清理、v5 库升到 v7 迁移一行不少且升级前留快照。
  - `smoke-readonly.mjs`（只读模式，服务 3962、自带桩 3963）：只读聊天里写工具与意图工具被拦且卡 / 书配置 / 队列不变、读工具与调查员照常、模型只看到 data 的拦截说明、系统提示每轮带只读一节；写作模式不受影响（模式随消息走；在跑任务收到另一模式插话的情形由 smoke-inject 覆盖）。
  - `smoke-inject.mjs`（运行中插话，服务 3964、自带桩 3965）：`isInjectableJob` 纯函数；在跑 chat 收到插话（不另起任务、user 行 `meta.injected`、送达后回写 `deliveredAt`、模型看到「〔作者插话〕」原文与「以它为准」）；finish 后被插话救活（上一轮收尾话落成 chat 行、任务接着跑完）；写章导演层可插（`step==='agent'` 时插入、写手交稿后才送到导演、写手的所有请求都不含插话）；别的书 / 计划待批照旧新建排队；只读任务被写作插话解锁（系统提示去掉只读一节、save 落库、`payload.readOnly` 清空）；写作任务收只读插话不降级；只读零追问（写作模式对照仍追问一次）。时序同样靠桩的 `holdLane` / `waitParked` / `release`。
  - `smoke-director-cache.mjs`（导演自改派生缓存，服务 3956、自带桩 3957；后台落库靠 `node:sqlite` 只读轮询临时库，时序靠桩的 `holdMark` 扣住后台合并的应答）：`TOOL_LABEL` 含 `patch_recap`、`revise_chapter` 的 `summary` 声明在 `input_schema.properties` 里、导演系统提示带新纪律；只传 summary（纪要立即更新、正文 / 章题 / 字数不变、事件不重抽、梗概并入新纪要、合并请求带「纪要已更新的章」）、edits + summary（纪要立即等于导演的、后台梗概更新后仍是导演的、全程没调章纪要维护员）、不传 summary 照旧重写且「本章纪要：」回声被剥掉、`patch_recap` 替换 / 删除 / 未命中整批不写、合并在跑时排队到那一步结束后套用（不被合并结果覆盖）、排队期间原文被改写只记日志不抛。
  - `smoke-chapter-guide.mjs`（章节指引，服务 3960、自带按身份行路由的桩 3966）：纯函数（种子三段 / 空段跳过 / 截断、追加只比末段 / 加完超上限拒）与 `TOOL_LABEL`；槽的 append / 重复段「已有」/ set / set+append 同传拒 / 都没传拒 / 超长拒 / 空白拒 / clear / 加完超上限拒（回给模型的 12 条结果逐条断言）；对已有章 set / append / clear（last / 第N章 / 章题都认、章序号超范围拒）；只读模式被拦；`read_chapter` 带【本章指引】（超长截 3000）、`get_write_context` 带「下一章已登记的要求」、`chapter:get` 带 guide；入书三段种子 / 槽清空 / meta 为 `{}`、写手首条 user 含「## 本章指引」；整章重写的写手请求带该章指引；planMode 下计划书输入含槽内容、批准后入书的「作者交代」= 计划 + 作者补充；v6 库升到 v7 一行不少、`setChapterGuide` / `setNextGuide` / `insertChapter` 清槽。
  - `smoke-event-tool.mjs`（事件清单与改事件，服务 3953、自带按身份行路由的桩 3954；事件与所知数据直接写进临时库造）：TOOL_LABEL 含两个新工具、入参都在 `input_schema.properties`、`list_events` 在 `READ_TOOLS`；list_events 不传 = 最新一章 /「第N章」/ 章题 / id 都认、没抽过的章回说明文案、解析失败回「章节不存在」；update_event 改 description / kind（slug 与中文）/ place（空串清空）、characters 数组与「甲、乙」字符串两种、部分更新（没传的字段不变）、delete 单独用、delete 与修改同传拒、eventId 不存在引导先 list_events、全空参拒、data 带「重抽覆盖」提醒、`[archive]` 日志行；删除事件后 `character_knowledge` 关联行仍在（event_id 置空）；只读模式 update_event 被拦、list_events 放行；导演链路 [list_events, update_event, finish] 的 tool_result 带事件数据与修改结果。
  - `smoke-character-tool.mjs`（人物工具统一解析 + 人设删键，直调 dist / execTool，无服务无桩）：id/characterId 字段传本名/独有别称/UUID 都认（线上实锤：模型把名字填进 id 字段报「人物不存在」被迫 list 重试）、共用别称回「指代不明」点名两人、不存在引用明确拒绝、`update_character_data` 的 merge/delete 至少传一个否则拒、delete 删顶层键且不存在的键静默过、merge+delete 同传都生效、回执回显合并后的键值与已删键（省掉改完再 get 回读）、patch_character_state / update_character_tags / save_character 改路径 / get_character 同口径、get_character 的 name 兜底参数保留、input_schema 声明三参与 required 只必传 id。
  - 桩开关：`SKIP_ONBOARD=1`（已开书续写）、`CHAT_FIRST=1`、`CHAT_IN_QUEUE=0`、`AGENT_MODE=1`、`PLAN_MODE=1`、`SUBAGENT=1`。带 LLM 的冒烟脚本都设 `negativeWords`（如 `['忽然']`），对齐桩的写手队列（交两段 → 被退回 → 改 → 复检 → 回执）。

## 踩坑记录（v2 仍会踩）

1. **systray 1.0.5**：CJS 老包，ESM default import 拿到的是 `module.exports`，构造函数在 `.default` 上——`tray.ts` 手写窄接口 + 运行时解包，勿改回 `import SysTray from 'systray'` 直接 `new`。
2. **zod4**：`z.record(enumKey, V)` 表示枚举的每个键都必需；要 partial 语义必须用 `z.partialRecord`（`SettingsPatchSchema` 的 profiles / apiKeys / routing 中过招）。
3. **save_* 部分更新要三层同步**：store 层 `input.x ?? old.x` 兜底还不够——`contract.ts` 的 InputSchema 若仍 `min(1)` 必填，HTTP invoke 链路照样拒；tools.ts 入参用 `typeof x === 'string' && x ? x : undefined` 防空串穿透。新 save 工具 / 通道必须遵守这套语义。起因：AI `save_character` 只传 id 没传 name，把人物名清空。
4. **`forkLine` 的 `COPY_COLUMNS` 写死列名**：给 cards / characters / foreshadows 改表列，必须同步这份白名单，否则新线丢字段（m2 冒烟实锤；v4 加 `characters.aliases` 时同步过）。
5. **思考吃满输出预算 = 静默空响应**：`finish_reason=length` 且无正文无工具时不要静默退出——loop.ts 推 nudge，补救轮 maxTokens 翻倍，2 次仍空才返回可见错误。判据：usage 的 out 恰好等于上限值。
6. **「光说不练」追问会误伤**：白话承诺「这就改」但本轮没有工具调用，会直接结束任务——loop.ts 用 `ACT_NOW_RE` 识别并强制追问（最多 2 次）。2026-12-01 实锤：复查报告与误触「bba」后的问句都被追问，模型被逼得「兑现承诺」自行改了 6 章。`promiseToAct` 的排除：片段在引号 / 书名号里、所在句是问句（要不要 / 是否 / 还是 / 需要…吗 / 以问号收尾）、句前有比如 / 例如 / 譬如 / 像、紧挨着否定、句前挂着条件（…的话 / 若 / 如果 / 要是 / 你点头 / 需不需要——2026-12-02 线上「要的话我这就改配置」被追问过）、整条是等作者拍板的报告（请你…决定 / 拍板 / 选 / 确认，或以 结论 / 复查 / 建议 / 报告 开头）；被追问后回「没有承诺 / 上一条是问句」类抗议不再追第二次；free 模式的追问提示只说「有承诺就调工具，否则一句话等作者确认」，不得暗示可以去改稿。
7. **APK 自更新按 versionCode 隔离**：下载文件名曾固定，旧包残留字节数 ≥ 新包时被 size 判据误判「已完整」，反复装旧版。现下载 / 状态 / 安装都带 versionCode，文件存 `nm-<vc>.apk`。完整性判据不能只比 size，必须绑定版本身份。
8. **TS7 native 与 typescript-eslint 不兼容**：`typescript@7` 没有 JS API，lint 只能用 Biome，不要再试 eslint 路线。Biome 解析 CSS 要开 `css.parser.tailwindDirectives`（`biome.json` 已开，`styles.css` 用了 `@apply`）。
9. **Tailwind 扫描源漂移是静默的**：整批工具类缺失时构建照样成功、页面裸奔。`build-apk.mjs` 以仓库根为 cwd 并显式传 `--config mobile/vite.config.ts`，再跑 `check-tailwind-classes.mjs` 哨兵；新增扫描源时在脚本里补哨兵类。
10. **hooks 必须在所有 early return 之前**：条件渲染后少声明 hook，React 报 “Rendered fewer hooks than expected”，Android WebView 表现为整页黑屏卡死且无任何报错。
11. **SSE 断连与 invoke 超时**：WebView 里 `EventSource` 到 CLOSED 不会自动重连——invoke 照常成功但事件永远收不到，表象是「一直生成中」；无超时的 fetch 在响应丢失时永久悬挂。`bridge.ts` 已有退避重连 + 30s 超时，不要绕开 bridge 直接 fetch。
12. **新增顶层目录要同步 tsconfig include**：根 tsconfig 只含 `src`，`mobile/tsconfig.json` 只含 `src`、`vite.config.ts`、`../src/shared`。不在 include 里的文件完全脱离 typecheck，坏 import 假绿。
13. **Windows / Git Bash**：`taskkill /F /T` 从 Git Bash 调用要加 `MSYS_NO_PATHCONV=1`（参数会被误转成路径）。
    **`process.exit()` 不要紧跟在几次 `fetch` 之后**：会以 libuv 断言崩溃收场（`Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file src\win\async.c, line 76`，退出码 3221226505）。实测连续 6 次请求后 10ms 内 exit 必崩、20ms 约三成、50ms 以上不崩；只发一两次不崩。`stdio: 'inherit'` 挡不住，与有没有子进程无关，`setImmediate` 让一轮也不够。
    冒烟脚本原先靠 kill 后 sleep 300–800ms 再 exit 躲过，是个竞态——现在收尾后一律设 `process.exitCode` 自然退出。冒烟与部署脚本的子进程仍用 `stdio: 'inherit'`（输出直接透传）。
14. **新增或改名 agent 工具**：同步 `mobile/src/pages/write/labels.ts` 的 `TOOL_LABEL` 中文名（缺失只显示裸英文名，不报错）。
15. **版本号 tag 边界**：`version.mjs` 用 `git log <tag>..HEAD` 算增量，最新 tag 不在当前分支祖先链（从 main = v1 拉的 worktree、浅克隆）时会纳入无关提交而过度升版；tag 已存在时严格抛错，不会静默写坏 package.json。
16. **开线坑**（2026-11-25 实锤，2026-12-29 消解）：`worktree_create` 曾默认从 main（v1）拉新 worktree，须先 `git reset --hard` 到 v2 线；分支重整后 main 即 v2 主线，`worktree_create` 从 main 拉即是正确基线，开线无需再 reset，直接 `npm ci`。
17. **Capacitor `PluginCall.getLong` / `getInt` 只认精确类型**：JS 传来的整数经 JSON 到原生是 `Integer`，`getLong` 只认 `Long`，类型不符一律返回默认值——APK 自更新的 versionCode 曾因此永远读成 0，所有版本都落到固定文件名、反复安装旧包（`-25 无法降级安装`）。原生取数值参数一律 `call.getData().opt(name)` 后按 `Number` 自己转；APK 交给系统安装器前先用 `getPackageArchiveInfo` 核对包内真实 versionCode。
18. **DeepSeek 思考模式带工具的续轮必须回传 `reasoning_content`**：官方文档写明带 `tools` 的请求要把之前各轮 assistant 的思考链原样传回，否则 400。但线上实测：只要工具调用 id 是模型真实签发的，不回传也是 200，伪造 id 才 400——所以冒烟桩（自己编 `call_x` id、不校验消息体）测不出这个回归。`ChatMessage.reasoning` → `llmOpenai.ts` 转 `reasoning_content` → `loop.ts` 回灌 assistant 历史时挂上 `res.thinking`，改这条链只能靠真实 DeepSeek 验证；思考关闭时不带。

19. **冒烟断言「模型看到了什么」只能查 tool_result（= 工具的 `data`）**：`summary` 与 `card` 只进作者的工具卡，不回给模型。拦截工具的失败提示（如「改稿未命中原文」「自检退回」）只写在 summary 里模型根本看不到——要模型照着改的话必须写进 data。

20. **工具入参必须声明在 `input_schema.properties` 里**：写在 properties 外面（曾是 `commit_chapter` 的 `quickActions`，自 `b1b3a48` 起）是 JSON Schema 认不出的孤儿键，真实模型看不见这个参数、建议钮一直出不来；冒烟桩照样传参所以全绿。`smoke-memory.mjs` 有一条「工具入参不得越界」的断言兜底，新增拦截工具别再手滑。

21. **FTS5 虚表不能写进 `db.ts` 的 SCHEMA**：本机 SQLite 若不带 FTS5，`db.exec(SCHEMA)` 会直接抛、整库打不开。`search_fts` 由 `searchIndex.ts` 探测着建（带不了就退回 LIKE + 内存打分），每次换库后重新探测。
    另外 `tsc` 报类型 / 语法错误时照样会吐 `dist`（没开 `noEmitOnError`）——build 报错后别拿 dist 跑冒烟，那可能是半新半旧的产物；冒烟前先看 build 的退出码。
22. **别称常是本名的一部分（「三娘」⊂「柳三娘」）**：拿 `includes` 判断「查询 / 这段用了哪个称呼」会两头出错——查询写本名时别称被子串匹配吞掉、不展开；正文写本名的段被标成「以『三娘』称呼」。判断前先把同一人物更长的称呼遮掉（`search.ts` 的 `termAt`），只认露在外面的出现；只是判断「有没有提到这个人」则子串匹配就够。
23. **带超时的等待要把计时器清掉**：`Promise.race([等的事, new Promise(r => setTimeout(r, ms))])` 里的事先办完了，计时器照样吊着事件循环到超时——冒烟脚本会白等到超时才退出（`summaryProofreadSettled` 的 45 秒上限曾让 `smoke-memory-consolidate` 多跑 45 秒）。等完后 `clearTimeout`。
24. **队列式桩里纯文本回复就是终轮**：主循环只在「没有 tool_use」时才把文本当最终回答结束任务——给桩排了一条 `{text}` 之后又排 `finish`，那条 `finish` 会被下一个任务吃掉、队列整体错位（表象是后面某个任务「模型没调工具」）。文本回复后面不要再排 finish；写手 `finish` 的结果也不会出现在任何后续请求里（循环到它就结束），断言「回执已交」去看章的纪要，别去 tool_result 里找。
25. **桩要回 HTTP 400 得回两次**：`llmOpenai.fetchSse` 遇到 400 会去掉 `stream_options` 再试一次（兼容老网关），只回一次的话第二次请求吃掉队列里的下一条、任务照样 done。冒烟里要让任务因模型调用失败而 failed，排两条 `{status: 400}`。
26. **写手正文与目标字数差太多，`finish` 会被自检闸退回**：stub 的写手队列若到此为空，写手「说一句 `{}`」就结束——回执为空、纪要为空，后面「纪要非空」之类的断言全错。写章冒烟的 `targetWords` 要对准桩正文长度（lint：低于 60% 是 major）；两章用同一段正文还会被「接缝重复」拦下。
27. **入书卡的建议钮是一键改章，不走聊天**（2026-12-02 已解决）：`recap.quickActions` 渲染成 `SuggestionChips`，点一下直接 `job.startRevise`（阅读页章末的 `QuickActionsBar` 同理）——只读开关只管聊天任务，管不到它们。曾试过「只读开着时不显示」（`931e59d`），最终 2026-12-02 作者决定两处都删掉（`quickActions` 参数与 `QUICK_ACTIONS` 常量一并去除），改章只剩聊天委托导演一条路。
28. **测「消息落在模型调用进行中」要扣住模型应答**：用固定延时碰运气会飘。桩加 `holdLane`（扣住某条道的下一次应答）/ `release`，脚本 `waitParked` 后再发第二条消息。另外三处容易断言错：插话送达后最后一条 user 不再是任务原文（插话文本追加在 tool_result 之后），按任务原文过滤导演请求会失效——用 `seen.slice(from)` 按道取；派写手卡与交稿卡的 `tool` 都是 `write_chapter_draft`，数「派了几次」要认 `meta.brief`；后台记忆调用也落在桩的 main 道（按身份行旁路应答），断言导演的请求时要先排除它们。
29. **打印配置前先按值脱敏**：`settings.json` 的 `apiKeys` 是对象（键 = provider 名、值才是密钥），按键名找 `key` 一个都匹配不上——2026-12-02 真实模型抽查的子代理因此把生产 DeepSeek 密钥明文打进了一次工具输出（留在子会话记录里，只能请作者轮换密钥）。抽查 / 冒烟脚本不打印 settings.json；非要打印时对整个对象递归处理「长度 ≥ 20 的字符串值一律换成 `***`」，派子代理做真实模型抽查时把这条写进指令，并要求它汇报「任何输出都不含密钥 / apiKeys」。

## 入口

- `docs/v2/DECISIONS.md`：需求决策单一事实源（新需求先查这里，冲突以它为准）
- `docs/v2/HANDOFF.md`：任务交接板
- `docs/v2/HISTORY.md`：v2 演进史 + 旧 AGENTS.md 迁移对照表
- `docs/v1/LEGACY.md`：v1 归档
