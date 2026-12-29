# 任务交接板

## 当前状态：开发完成待收线——取消写手，导演分段直写（2026-12-29，开发线 `no-writer`，分支 `feat/no-writer`，基于 main 4ae6d2f）

- 需求（用户原话「我觉得可以彻底取消写手…本来我一直和智能体对话&让他改文章也会导致上下文膨胀，现在是他自己维护的吧」；已确认按此实施）：**删除写作子智能体（`agent/writer.ts` 整文件），写章/整章重写由导演在主循环里分段直写**。上下文膨胀由 `compactIfNeeded` 自兜底。设计落账 **DECISIONS §21**（U1–U7）。
- 计划：
  - [x] ① 章题纯函数搬家（`agent/chapterTitle.ts`：cleanChapterTitle / isPlaceholderTitle / explicitChapterTitle / briefProblem / briefTooLong / BRIEF_MIN/MAX / TITLE_MIN/MAX；**`writerTitle` 随写手回执一起删，没有替代者**）+ 删 writer.ts（全仓 import 只有 loop.ts 一处）+ `agent/draft.ts` 新建（自检闸：submit/revise/absorb/passResult/finalReport；纯文本兜底下限 `PLAIN_TEXT_MIN=200` 也在这）
  - [x] ② loop.ts chapter 模式改造：`write_chapter_draft` 改「开写」（校验 brief、直写态、开写卡照旧、范文起点 `genStyleRefs` 与本章指引随回执注入、进度 0 起）；`submit_draft` / `revise_draft` 成为 chapter 模式常驻拦截工具（defs 在 draft.ts）；**`commit_chapter` 加可选 `summary`（30–2000，越界整次拒绝）与 `title`（真章题 > 开写章题 > 未命名，占位话不覆盖）**；拟题纪律并入 chapter 系统提示；导演系统提示附文风画像（`agentSystem` 已导出供冒烟）；纯文本 ≥200 字兜底保留（不进聊天流、推它继续）
  - [x] ③ revise_chapter {brief} 直写：进 rewrite 态（记录 chapterId / instructionBrief / summaryGiven / renameSuffix），自检放行 → `finishRewrite` 自动 `replaceChapterContent` + 同一套后台刷新；**free（chat）模式的取舍：`revise_chapter` 执行时把 `submit_draft` / `revise_draft` 两个 ToolDef 临时补进 `activeTools`（callRaw 每轮用它）并加进 `allowedTools`，任务结束不收走——此后再调会被「没有进行中的直写」拒，最小侵入、不为重写单开通道**
  - [x] ④ 冒烟：`smoke-writer-subagent.mjs` 删除 → 新 `smoke-direct-write.mjs`（服务 3975 / 桩 3976，59 断言）；`smoke-robustness` 直写复检两用例 + **别称预设应答按第 3 章正文识别**（直写更快，改稿去抖的重抽会与写章交错，预设应答差点被吃）；`smoke-chapter-guide` 指引注入断言改为开写 / 重写回执；`smoke-inject` ③ 改直写轮间送达（holdLane 支持按主道请求序号 skip）；`smoke-m3-stub` 写手队列并入主链（WRITE_CHAIN）；m6 / director-cache / event-tool / readonly / memory / memory-consolidate 对齐（buildWriterPrompt 断言 → buildStoryBrief / agentSystem）
  - [x] ⑤ AGENTS.md（目录行、写章链路、子智能体只剩调查员、导演直写节、写作简报、冒烟清单与桩道、踩坑 16/24/26/28）+ DECISIONS §21
  - [x] ⑥ `npm run verify` **31 套全绿**（日志 `C:\Users\14270\AppData\Local\Temp\opencode\verify-no-writer.log`，末行 exit=0；套数不变：删 1 增 1）
- 提交链：`ab7e6b9` feat(agent) 主进程改造 → `efc636d` test(smoke) 冒烟对齐 → 本次 docs。
- 主会话收线步骤：merge --no-ff 回 main → push → 删分支 / worktree → `npm run deploy`（只改主进程 + labels.ts 一行，**不出 APK**）。
- 遗留与观察：
  - **手机端**：`labels.ts` 只把 `write_chapter_draft` 改名「开写」（键名不动）；线上 APK 在下次出包前仍显示「派写手」，StreamRow「写手已写 N 字」文案本轮**刻意不动**（改了就要出 APK）。
  - **writer 模型槽保留**（providers.ts 四槽不动）：设置页仍可配 writer 槽，现在没有任何链路使用它——不动是零风险，收线后如要清理再单开需求。
  - 线上观察（真实模型第一次直写）：导演是否会自发分段交稿而不是纯文本倾倒；退回后是否照 `revise_draft` 指引就地改；是否记得交 `commit_chapter` 的 summary（没交会拿「没交纪要」提醒，但纪要要靠它才进前情梗概）。
- 下一步：主会话收线（merge / push / deploy / HANDOFF 清回空闲）。

## 上一状态（空闲，2026-12-29）

- **分支重整完成**（用户明确授权 force push main）：`main` 已升为 v2 主线（`f6bb1e1`，原 feat/v2-rebuild 整线）；v1 终态归档为分支 `archive/v1-electron` + tag `v1-final`（checkout 在 `E:\MyProject\novel_maker`，顺带提交了那边遗留的 gitignore 补丁）；分支 `feat/v2-rebuild` 本地与远端已删；生产 worktree（本目录）改持 `main`；`docs/v2/REQUIREMENTS.md` 从 v1 checkout 的未跟踪区收编进 `docs/v2/`。生产服务全程未动（切换前后内容零差异）。注意：仓库里另有一个历史 tag `archive/v1` 指向分叉点 `0a83ded`，与分支 `archive/v1-electron` 不是一回事。

## 上一状态（空闲，2026-12-28 晚）

- 「人设卡工具改进」**已收线**（合并 `d960546`，开发线 `character-tool` / 分支 `feat/character-tool` 均已删；只改主进程，电脑端已部署、**无 APK**）：五个人物工具（`get_character` / `patch_character_state` / `update_character_data` / `update_character_tags` / `save_character` 改路径）的 id/characterId 字段经 `resolveCharacter` 认本名 / 别称（共用别称回「指代不明」），`update_character_data` 加 `delete` 删顶层键、回执回显改后键值；生产 `/api/health` 自报 4.16.0 / `d960546` / 指纹 `ba5dede8a5f17285`（PID 32052）。线上观察：人物工具「人物不存在」失败是否归零、改人设是否不再「两连发 update + 再 get 回读」。
- 「候选清单」与「等作者决定」均未排期，做之前先逐项重新核实证据。生产数值见「主 checkout 关键事实」。现等用户新需求。

## 上一状态（空闲，2026-12-28）

- 「事件清单 + 改事件工具」**已收线**（合并 `69100e0`，开发线 `event-tool` / 分支 `feat/event-tool`，均已删；电脑端已部署、随 APK v4.16.0 上线，release `ef4caf4` tag v4.16.0）：导演新增 `list_events`（读）与 `update_event`（改 / 删单条事件）两个 agent 工具，改稿推翻旧设定后导演能自己修正事件时间线；生产 `/api/health` 自报 4.16.0 / `ef4caf4` / 指纹 `e86a35b11ff4e7f0`（PID 36056），与 `node scripts/build-info.mjs --print` 一致（生产不落后）。
- 本轮真机验收两条见「待用户真机验收」首行（工具卡中文名「事件清单」「改事件」；导演列出某章事件并改 / 删一条，改后卡片提醒会被后台重抽覆盖）。
- 「候选清单」与「等作者决定」均未排期，做之前先逐项重新核实证据。生产数值见「主 checkout 关键事实」。

## 上一状态（空闲，2026-12-03）

- 「章节指引 + 裁纪要校对」**已收线**（合并 `72c6a69`，电脑端已部署、随 APK v4.15.0 上线，release `1e728a2` tag v4.15.0，DECISIONS §20）；连同之前的派生缓存由导演自改（合并 `9a0ed9e`、随 APK v4.14.0 上线，release `b2a0286`）、运行中插话 + 移除暂停 + 只读零追问 + 四项顺带修复（`8901d58`，v4.13.0）、阅读页滚动条 + 上/下一章（`cb122ab`，v4.12.0）、删入书卡建议钮 + 阅读页章末改章条（`414b42f`）、改章题并入 `revise_chapter` + 去掉改稿留底（`a715650`）、只读模式 + 撤销点名闸（v4.11.0），现等用户新需求；
  「候选清单」与「等作者决定」均未排期，做之前先逐项重新核实证据。生产数值见「主 checkout 关键事实」；本轮真机验收两条见「待用户真机验收」。
- 线上观察重点（章节指引第一次上真实模型，自动化测不出导演遵不遵从）：作者提前提要求时导演是否当场 `update_chapter_guide` 登记、改稿前是否先 `append`、
  作者推翻旧设计时是否顺手改 / 清指引、改稿后是否顺手交 `summary`；裁掉校对后纪要里「正文没有的用词」是否变多——见「线上观察项」；
  本轮真机验收两条（提前登记的要求隔天写章是否照办、隔几天改稿是否不忘当初设计）见「待用户真机验收」。

## 上一状态（空闲，2026-12-03 午）

- 「派生缓存由导演自改」**已收线**（合并 `9a0ed9e`，电脑端已部署、随 APK v4.14.0 上线，release `b2a0286`，DECISIONS §19）；连同之前的运行中插话 + 移除暂停 + 只读零追问 + 四项顺带修复（`8901d58`，v4.13.0）、阅读页滚动条 + 上/下一章（`cb122ab`，v4.12.0）、删入书卡建议钮 + 阅读页章末改章条（`414b42f`）、改章题并入 `revise_chapter` + 去掉改稿留底（`a715650`）、只读模式 + 撤销点名闸（v4.11.0），现等用户新需求；
  「候选清单」与「等作者决定」均未排期，做之前先逐项重新核实证据。生产数值见「主 checkout 关键事实」；本轮真机验收两条见「待用户真机验收」。
- 线上观察重点（导演自改派生缓存第一次上真实模型，自动化测不出导演遵不遵从）：改稿后是否主动交 `summary`、涉及设定变化时是否主动用 `patch_recap` 清掉前情梗概里的旧说法、导演交的纪要下次校对会不会仍被改坏（现在只换词、不删）——见「线上观察项」；插话那一轮的观察重点（见上一状态）仍然有效。

## 上一状态（空闲，2026-12-02 晚）

- 「运行中插话 + 移除暂停 + 只读零追问 + 四项顺带修复」**已收线**（合并 `8901d58`，电脑端已部署、随 APK v4.13.0 上线，release `f02f416`，DECISIONS §18）；连同之前的阅读页滚动条 + 上/下一章（`cb122ab`，v4.12.0）、删入书卡建议钮 + 阅读页章末改章条（`414b42f`）、改章题并入 `revise_chapter` + 去掉改稿留底（`a715650`）、只读模式 + 撤销点名闸（v4.11.0），现等用户新需求；
  「候选清单」与「等作者决定」均未排期，做之前先逐项重新核实证据。生产数值见「主 checkout 关键事实」；本轮真机验收四条见「待用户真机验收」。
- 线上观察重点（插话第一次上真实模型，自动化测不出导演遵不遵从）：纠偏 / 追加要求是否照办、收尾前送达的「救活」是否顺畅、只读任务被写作插话解锁后是否直接动手、写手在跑时插话要等整章交稿——见「线上观察项」。

## 上一状态（空闲，2026-12-02 午）

- 主分支提交链（first-parent，新→旧）：`d960546`（人设卡工具改进 合并）← `ef4caf4`（release v4.16.0）← `69100e0`（事件清单与改事件工具 合并）← `7a05b2c`（清回空闲）← `1e728a2`（release v4.15.0）← `72c6a69`（章节指引 + 裁纪要校对 合并）← `d24a623`（清回空闲）← `b2a0286`（release v4.14.0）← `9a0ed9e`（派生缓存由导演自改 合并）← `6065a48`（清回空闲）← `f02f416`（release v4.13.0）← `8901d58`（运行中插话 + 移除暂停 + 只读零追问 + 四项顺带修复 合并）← `99621c4`（清回空闲）← `f1d64f0`（release v4.12.0）← `cb122ab`（阅读页滚动条+上/下一章 合并）← `414b42f`（删建议钮+章末改章条 合并）← `a715650`（改章题并入 revise_chapter、去掉改稿留底 合并）← `fbb45eb`（release v4.11.0）← `61f2752` ← `4fc8ba6`（只读模式 + 暂停合并）← `80fa177` ← `c95f5e6` ←
  `8e124fb`（撤销点名闸）← `31b2f83` ← `26a4ba6`（健壮性修复上线后清回空闲）← `6a2e3f3`（健壮性修复合并）← `72df7ac`（开线文档）← `1fa7576`（阶段三上线后清回空闲）←
  `d2e7f9c`（部署冒烟端口窗口防护）← `4e1ccd9`（阶段三收尾补丁合并）← `009caad` ← `c462aaa`（阶段三合并）← `c979d6a` ← `cf94885` ←
  `189708b`（阶段二补强三轮修正合并）← `5ed5102`（二轮修正合并）← `f6cdd02`（阶段二补强合并）← `ca09885` ← `5700572` ←
  `acd0996`（阶段二合并）← `9b20f10` ← `fe45121` ← `a985911`（检索与读章修复）← `60c01a7` ← `995d27c`（release v4.10.0）← `04ef40f`（写作链路合并）←
  `129cbe0` ← `0761189`（分叉修复合并）← `6c793d3` ← `81208ad` ← `71c5787` ← `dec5f7a`（release v4.9.0）← `0d80373`（长期记忆阶段一合并）← `7510691` ←
  `1b1e9c1`（移除 GLM 合并）← `b284032` ← `d6e9014` ← `db61e86` ← `154f026` ← `09b276a`（release v4.8.1）。

## 授权与规则

- **安全事项**（2026-11-30 一次脱敏脚本漏了嵌套的 `apiKeys`、DeepSeek 密钥在工具输出里明文出现过一次；2026-12-01 又一次抽查读过密钥；
  2026-12-02 第三次：子代理的脱敏脚本按键名找 `key`、而 `apiKeys` 的值才是密钥，又漏了一次——见「事件记录（2026-12-02）」与 AGENTS.md 踩坑 29）：
  已三次提醒用户到 DeepSeek 开放平台新建密钥并在 APP「设置」里替换。之后任何真实模型抽查：密钥只允许由 node 脚本从生产 settings.json 取出后
  直接写进临时数据目录的 settings.json，任何输出 / 日志 / 汇报不得出现密钥、`apiKeys` 对象或整个 settings 对象；**抽查 / 冒烟脚本不打印 settings.json**，
  非要打印时对整个对象递归处理「长度 ≥ 20 的字符串值一律换成 `***`」；抽查脚本放
  `%LOCALAPPDATA%\Temp\opencode\`，所有输出先经 `s.split(key).join('<KEY>')` 脱敏，用完删整个临时目录
  （2026-12-01 健壮性验证照此办理：日志里密钥 0 次、目录已删）。派子代理做真实模型抽查时把这条写进指令，并要求它汇报「任何输出都不含密钥 / apiKeys」。
- 2026-11-29 用户原话「删。自己找活干」：已合并的开发分支（本地与远端）直接删、不必再问；没有新需求时自主找活干（按候选清单与 DECISIONS §14 推进），做完照常汇报。
- 2026-11-25 用户授权：「检查该项目并进行你觉得值得的优化，自己提需求自己改不要停」+
  「记得按你觉得值得的需求进行 git 管理」。该长跑已收线（见「已完成需求包」），现等用户新需求。
- 开发线纪律（lane-flow）：每个需求包 = 一个独立开发线：
  `worktree_create` → `session_move` → 从 `main` 开 `feat/<名>`/`fix/<名>` → `npm ci`
  → 开发 → 门禁（typecheck+biome）+冒烟 → commit+push → 回**主 checkout**（本目录）
  `git merge --no-ff` → push → `worktree_remove` → **在主 checkout** 跑 `npm run deploy`（主进程有改动）
  / `npm run apk`（前端有改动）
- 单点小修（文档、一行改动）不开线，直接在主 checkout 提交。
- **手动起临时服务（行为抽查、真实模型抽查）一律用 3990 及以后的端口**：部署冒烟经 deploy 按 3979–3989 找「现有服务」，窗口里有别的服务就会被当成本 checkout 的
  生产服务（2026-12-01 实锤：抽查开在 3988，`npm run verify` 因此失败一次）；`smoke-deploy` 现在开跑前会点名被占的端口与 PID（`d2e7f9c`）。
- **子代理会撞「5 小时 / 每周每月使用上限」与偶发网络错误**：额度问题等重置后用**同一 sessionID** 发 follow-up 续做，网络错误直接 follow-up 重试；
  两者都先核磁盘现状（`git status -sb` / `git log --oneline`），不重做。

## 主 checkout 关键事实

- 主目录：`C:\Users\14270\.local\share\opencode\worktree\754ca1\v2-rebuild`（分支 main，2026-12-29 重整后）
- **生产 server 跑的就是主 checkout 的 `dist/main/index.js`**（deploy.mjs `cwd: root`）——
  **开发线里绝不 deploy / 绝不 build-apk**（会让生产寄生在待删的 worktree 上、且会打 tag 推版本）；
  开发线只靠冒烟脚本验证主进程改动。合并回主 checkout 后再 deploy。
- `npm run apk` = `build-apk.mjs`（v4.5 起两阶段）：先 `deploy.mjs --if-stale` 确保生产 server
  是当前源码的构建 → 出包 → **全部成功才**提交 `chore(release): vX` + 打 tag（失败回滚版本号）。
- 冒烟回归全集：`npm test`（=build+`scripts/smoke-all.mjs`，31 套串行）；`npm run verify`
  = typecheck+lint+test，即完整门禁。输出很长——后台跑+重定向到文件+只看尾部。
- 2026-12-28 晚（人设卡工具改进后）基线：最近提交 `d960546`（人设卡工具改进合并，其前 `ef4caf4` release v4.16.0、`69100e0` 事件清单与改事件工具合并、`7a05b2c` 清回空闲、`1e728a2` release v4.15.0、`72c6a69` 章节指引 + 裁纪要校对合并、`d24a623` 派生缓存清回空闲、`b2a0286` release v4.14.0、`9a0ed9e` 派生缓存由导演自改、`8901d58` 运行中插话 + 移除暂停 + 只读零追问 + 四项顺带修复、`cb122ab` 阅读页滚动条+上/下一章、`414b42f` 删建议钮+章末改章条、`a715650` 改章题并入 revise_chapter + 去掉改稿留底、`8e124fb` 撤销点名闸），
  与 origin 同步；生产 `/api/health` 自报 version 4.16.0 / `build.commit=d960546` / `build.sourceHash=ba5dede8a5f17285`（PID 32052，会变不写死）——指纹与 `node scripts/build-info.mjs --print` 一致（生产不落后）；
  手机端更新源 APK **v4.16.0-202612281711**（versionCode 29974151，4325120 字节，约 4.1 MB；手机端这轮只多两个中文标签——时间轴上 `list_events` / `update_event` 卡显示「事件清单」「改事件」，事件工具的主进程改动随电脑端部署生效；v4.15.0 含 `update_chapter_guide` 中文名「章节指引」；v4.14.0 含 `patch_recap` 中文名「改前情梗概」；v4.13.0 含运行中插话提示（「（会插进当前任务）」占位 + 插话气泡下状态行）与暂停入口移除；v4.12.0 含阅读页滚动条 + 上/下一章快捷键、只读钮 + 暂停 / 继续、写作页入书卡去快捷入口、删入书卡建议钮、删阅读页章末改章条；
  v4.10.0 含移除 GLM + 长期记忆阶段一 + 写作链路简化；v4.8.0 含首页重设计 + 底部导航 + 范文功能重做）。冒烟回归全集现为 **31 套**（本轮新增 `smoke-character-tool`；上一轮新增 `smoke-event-tool`）。
  `SCHEMA_VERSION` 现为 **7**（迁移 6→7 加了 `chapters.guide` / `lines.next_guide`；v6 加的 `chapter_versions.title` / `summary` 仍是死列——2026-12-02 已去掉整套改稿留底、不再写入，表成死表、已有 17 行保留，清不清等作者对 12-01 被改 6 章的决定；阶段三 4→5 的升级前快照 `backup-pre-migrate-20261201-120808.db` 已确认存在）。
  两本书现为 **7 章 / 1 章**（第 7 章是作者 12-01 夜里自己写的）、各绑 2 本范文。
  用户若仍停在 4.7.0，需用浏览器打开 `http://100.100.62.8:3910/api/mobile/apk?vc=29974151` 安装（见「待用户真机验收」）。
- **判断生产是否落后：比对 `/api/health` 的 `build.sourceHash` 与
  `node scripts/build-info.mjs --print`**（`npm run apk` 会自动 deploy，有任务在跑时拒绝重启）。
- **在主 checkout 跑过 `npm test` / `npm run verify` 之后要记得部署**：两者都会重新 build、改写
  `dist/`，而生产进程仍是旧的那一个（7824e33 起 health 如实上报本进程加载的构建，
  `deploy --if-stale` 不会再被骗过）。只改文档的收尾提交不用跑它们，省得白改写 `dist/`。
- **只改主进程的提交不出 APK**（内容相同的包只会白白打断用户安装）；手机端有改动才 `npm run apk`。
- LLM 桩按 system 身份行把写作子智能体 / 调查员的调用路由到**独立队列**（`WRITER_QUEUE` /
  `RESEARCH_QUEUE`，不吃主队列）——改 prompt 步数或增减工具调用轮都要同步改队列；
  详见 AGENTS.md「冒烟」一节。
- 拆提交后逐个中间提交验门禁的手法：`git worktree add --detach <tmp> <sha>` + `npm ci` + tsc 两套
  + biome；按依赖顺序提交（库层 → 调用层），强耦合的重构（如 jobs.ts+store.ts+loop.ts）合成一个提交。
- 分支现状（2026-12-29 重整后核对）：`git worktree list` = 本目录（持 `main`）+ `E:\MyProject\novel_maker`（持 `archive/v1-electron`，v1 归档 checkout）；
  本地与远端均只剩 `main` 与 `archive/v1-electron`（+ tag `v1-final`），`feat/v2-rebuild` 已删
  （历史开发线 `robust` / `readonly-mode` / `recap-fix` / `event-tool` 等此前均已合并删除；空壳目录 2026-12-29 清掉一半，`chapter-guide` / `event-tool` / `recap-fix` 三个被进程占用暂残留，均为真空壳，无害）。
- 上下文纪律：大文件分段读、读完即压缩；冒烟输出绝不直接进上下文。

## 开线坑（2026-11-25 实锤；2026-12-29 分支重整后已消解）

- 原「`worktree_create` 默认从 main（v1）拉、开线要先 reset 到 feat/v2-rebuild」的坑**随 main 升为 v2 主线而消解**：现在 `worktree_create` 从 main 拉即是正确基线，开线无需再 reset。
- 新 worktree 无 node_modules，`npm ci` 很快（2026-11-25 实测约 6s）；mobile-app/node_modules 仅 build-apk 需要。

## 已完成需求包（均已合并进 main 并 push；feat/v2-rebuild 时代=2026-12-29 前，该分支已升格为 main。每条只留结论与关键提交，细节看 git 历史与 AGENTS.md）

### 2026-12-03 这一轮（章节指引 + 裁纪要校对：电脑端已部署、随 APK v4.15.0 上线）

- **章节指引 + 裁纪要校对**（合并 `72c6a69`，开发线 `chapter-guide` / 分支 `feat/chapter-guide`，均已删；DECISIONS §20）。
  起因：作者原话「写章后期更新修改时会忘掉很多很久之前设计的本章设计……为每一章单开一个指引……对应 CRUD 工具……先持久化再写章或修改章节」+ 盘点裁决（用户授权「按你想法来，技术债最少最优」）。
  四个提交：`beabc97` feat(agent) 章节指引（迁移 v7：`chapters.guide` 随章行走 + `lines.next_guide` 下一章要求槽，入书时并进那一章的指引后清空；
  入书三段种子——`## 作者交代` / `## 提前登记的要求`（取**入书那一刻**槽里的最新值，写章途中追加的也不丢）/ `## 写作时的设计简报`，章行 `meta` 从此写 `'{}'`；
  工具 `update_chapter_guide`（不传 chapterId = 下一章要求槽，认「第N章」/ 章题 / last；set / append / clear **恰好传一个**，单次 1–8000 字、结果上限 8000）；
  读注入：`read_chapter` 正文前带【本章指引】、`get_write_context` 末尾带「下一章已登记的要求」、新章写手提示带「本章指引（必须照办）」、整章重写带该章指引（冲突以修改要求为准）、`job:startWrite` task 文本与 `genChapterPlan` 带槽内容、导演纪律三条——作者对没写的章提要求当场登记、改稿前先 `append` 进指引、改稿以 `read_chapter` 带回的指引为准）/
  `7a0ec1a` feat(mobile) 章节指引工具中文名（`TOOL_LABEL.update_chapter_guide = '章节指引'`）/
  `db55c14` refactor(director) **移除纪要校对**（整套删 `director/consolidate.ts`：线上产出一直是破坏性的——整句指认被换成正文碎片或整句删成「（删除）」；
  导演已能自己交纪要（`revise_chapter` 的 `summary`），校对只剩挑错字的小价值，却多一条后台循环 + 每章一次模型调用；`archive_marks.summary_hash` / `summary_prev` 成死列；
  **要回滚须连同 smoke-memory-consolidate 的校对用例一起**）/
  `9862855` docs(handoff)。
  新冒烟 `scripts/smoke-chapter-guide.mjs`（服务 3960 / 桩 3966）；`npm run verify` 29 套全绿（日志 `C:\Users\14270\AppData\Local\Temp\opencode\verify-guide.log`）。
  部署：`npm run deploy` 成功（旧 PID 30940 → 新 PID 14732）；出包 v4.15.0-202612031533（约 4.1 MB）已部署为更新源并拷为项目根 `NovelMaker.apk`。

### 2026-12-03 这一轮（派生缓存由导演自改：电脑端已部署、随 APK v4.14.0 上线）

- **派生缓存由导演自改**（合并 `9a0ed9e`，开发线 `recap-fix` / 分支 `fix/director-cache`，均已删；DECISIONS §19）。
  起因：作者发现 `revise_chapter` 改稿后，前情梗概 / 章节纪要里仍是旧字样。根因三条：①纪要校对（`director/consolidate.ts`）纯字面子串核对、允许「整句 → 正文碎片 /（删除）」，
  把改稿后重写的纪要改残（线上实锤「…安葬。推车。途中…」「…白光更盛。联未明。局面：…」）；②前情梗概增量合并从不清理被改稿推翻的旧伏笔 / 旧关系（黑气 / 补礼 / 暗藏利用之心）；
  ③事件时间线其实刷新正常、读路径无缓存。作者裁决原话「让ai能自己改就行」，对四点设计回「ok」。
  四个提交：`ea145c3` fix(director) 纪要校对只替换词/短语、不再允许删除（`wrong` 2–12 字且不含句末标点与换行、`right` 非空 1–12 字且在正文里；`summarizeChapter` 剥「本章纪要：」回声）/
  `367515c` feat(mobile) patch_recap 中文名（`TOOL_LABEL.patch_recap = '改前情梗概'`）/
  `57f8cdb` feat(agent) revise_chapter 可带 summary、新增 patch_recap（可选 `summary` 30–2000 字：只传 = 只更新纪要、正文不动、事件不重抽，与 edits / brief / title 同用 = 改完直接落库；
  `onChapterRevised(id, { summaryFresh })` + jobs 去抖 + `noteRevisedChapter` 走 `pendingCorrections`、后台只并入不重写；`patch_recap` → `storyRecap.applyRecapPatch`：字面替换 / `replace:''` 删 / 全部命中才写，
  合并或重建在跑时排队到 `flushPatches`；合并请求「〔纪要已更新的章〕」指令加强）/ `9fb20ab` docs(handoff) 开发线进度。
  新冒烟 `scripts/smoke-director-cache.mjs`（服务 3956 / 桩 3957——3967 被 smoke-m4 占着；39 断言），`smoke-memory-consolidate` 补只换词负例；`npm run verify` 28 套全绿。
  部署：`npm run deploy` 成功（旧 PID 16916 → 新 PID 30940，指纹 `becb3a403d60a9ec`）；出包 v4.14.0-202612031115（versionCode 29937795，只改了一个中文标签）。
  实现中偏离规格的一处：`revise_chapter` 的 `required` 仍是 `['chapterId', 'instruction']`（服务端不校验 required，只传 summary 照样走通；没动它）。

### 2026-12-02 这两轮

- **运行中插话 + 移除暂停 + 只读零追问 + 四项顺带修复**（合并 `8901d58`，开发线 `inject`；电脑端已部署、随 APK v4.13.0 上线；DECISIONS §18）。
  起因：日志与生产库调查——17% 的任务是「在跑时再发一句」，纠偏 / 追加各自新建任务排队（重发同一句、导演按错误理解先做完、重复查章），暂停上线后零使用。
  八个提交：`d136cf3` fix(agent) commit_chapter 传真章题时回执不再说它是占位话 / `aff90c3` feat(agent) 章节引用解析器 `resolveChapterRef`（`read_chapter` 不传 = 最新一章，认「第N章」「last」「唯一章题」）/
  `29bafc6` fix(agent) 追问豁免条件承诺 / `a6257d8` refactor(mobile) 删 `tickerStore.acts` + `job:activity` / `2792c3f` refactor(jobs) 移除暂停（契约 / handler / `AgentLoopState` / `payload.resume` / `restoreWriter` / 手机端胶囊与 PausedCard 整套拆除）/
  `4bb4846` feat(agent) 运行中插话（`isInjectableJob` 分流、`LoopOpts.takeInjection / onInjected / onUnlocked`、`deliver()` 送达点 = 每轮顶部 + 三处收尾返回前、只读任务被写作插话解锁、写作任务不降级、只读下零追问）+ `scripts/smoke-inject.mjs`（42 断言）/
  `d182966` feat(mobile) 插话状态提示 / `e8eacbf` docs。
  七题裁决全部接受（插入默认无开关、只到导演层、交接走插话不加「照做」钮、只读完全不追问、暂停整个移除「实际上就是要取消吧」、顺带四项全纳入、smoke-inject + verify + deploy + apk）。
  `npm run verify` 27 套全绿（smoke-jobs 排队用例改跨书发消息、smoke-readonly 删「切开关」用例）。
- **撤销聊天改稿的点名闸**（`8e124fb fix(agent)`）：12-01 事故（复查报告被追问误伤 → 导演自行逐章改 6 章 268 处）后加的「作者本轮点名才许改稿」闸，
  当晚误拒正常改稿，12-02 撤销并部署（只改主进程，不出包）。
- **只读模式 + 暂停 / 继续**（合并 `4fc8ba6`，随 APK v4.11.0 上线；DECISIONS §17；**暂停已于当晚移除**（`2792c3f`，§17 O3/O4 标「已移除」））。提交链：`869b062` 只读（`job:startChat [bookId, text, readOnly?]`，
  free 模式白名单 `READONLY_ALLOWED`，其余工具一律 `ok:false` + 「已拦截（只读模式）」卡）→ `188eaec` `job:pause` / `job:resume`、`state='paused'`
  （安全点停、续跑状态 `payload.resume`、不占队列、重启后保持）→ `435bfe5` `scripts/smoke-readonly.mjs` → `bfae107` 输入区「只读」钮 + 胶囊暂停 / 继续 →
  `68e628b` 入书卡删固定改章五钮与自由输入框 → `ea8fa69` 命中区 40×40、暂停卡自带「继续」→ `ee338ff` 文档（AGENTS.md、DECISIONS §17）→
  `931e59d` 只读开着时入书卡不显示建议钮 → `61f2752` AGENTS.md 对齐 → `fbb45eb` release v4.11.0。
- **主会话的五项裁决（都接受）**：①写作页本就没有「写下一章 / 审读 / 全书审计」钮，实际删的是入书卡「想改改这章？」条；②入书卡建议钮（`recap.quickActions` →
  `DoneCards.SuggestionChips`）点了会直接 `job.startRevise`、不经聊天，规格说它是「对话快捷回复」是错的——现行做法 = 只读开着时整组不显示，最终去留等作者定
  （推荐改成把建议发成一条聊天消息）；③暂停卡自带「继续」；④开关持久化走 `lib/persist.ts`（原生 Preferences）；⑤队列按入队先后、续跑排队尾，deploy 不把 paused
  当进行中，恢复备份把 paused 算「未结束」。
- **真实 DeepSeek 确认**（临时数据目录、端口 3991，121 次调用）：只读聊天里写工具与意图工具被拦、内容逐字不变；写作聊天不受影响；写章任务在写手读工具后（2 秒）与
  第 2 段交稿后（28 秒）停下、无半截章，续跑后已收正文原样入书、只入书一章、梗概照常更新；聊天任务能停能续；已结束任务暂停返回 400「任务已结束，无法暂停」；日志无异常。

- **改章题并入 `revise_chapter` + 去掉改稿留底**（合并 `a715650`，只改主进程、电脑端已部署、不出 APK）：`revise_chapter` 加可选 `title`（只给 title = 纯改章题，正文 / 纪要 / 字数不动、无效章题拒、同名 ok「章题没变」、可与 edits / brief / instruction 同用）；去掉整套改稿留底（`store` 不再写 `chapter_versions`，删 `chapter:listVersions` / `chapter:restoreVersion` 契约通道，表成死表）。提交链 `2386e18 refactor(agent)` / `a2e25a6 test(smoke)` / `aee5786 docs`。真实 DeepSeek 确认：把第一章「半块铜」改成「潮汐灯塔·上」，章题变、正文 / 纪要 / 字数逐字不变。
- **删入书卡建议钮 + 阅读页章末改章条**（合并 `414b42f`，手机端 + 主进程、随 APK 重新出包上线）：入书卡建议钮（`recap.quickActions` → `DoneCards.SuggestionChips`）与阅读页章末改章条（`QuickActionsBar`）删除，服务端 quickActions 参数与 `QUICK_ACTIONS` 常量删除，改章只剩聊天委托导演一条路。提交链 `7e298b9 refactor(agent)` / `a391ab8 refactor(mobile)` / `2958a90 test(smoke)` / `56bdf07 docs`。本轮全是 refactor/test/docs 提交 → semver 停在 4.11.0、无新 tag，但 APK 是新 build（versionCode 29936476、versionName 4.11.0-202612021316）。
- **阅读页滚动条 + 上/下一章快捷键**（合并 `cb122ab`，手机端只改 `mobile/src/pages/Read.tsx`、随 APK v4.12.0 上线；提交 `caa7925 feat(mobile)`）：右侧固定细滚动条（拇指随滚动移动、可按住拖动跳转，用 ResizeObserver 补字号/窗口变化重算）+ 正文底部右侧常驻「上一章/下一章」小圆钮（首章上一章置灰、末章下一章变「回目录」，与章末大按钮并存；选段模式与目录视图下不显示）。

### 2026-12-01 这一轮（只改主进程，电脑端已部署、不出 APK）

- **智能体健壮性修复**（合并 `6a2e3f3`，分支 fix/agent-robustness，开发线 `robust`；DECISIONS §16 R1–R8，C3 标注由 R1 修订）。
  起因：2026-12-01 21:04 的聊天任务「复查一下前几章的写作风格，完善一下」出完报告后被「光说不练」追问规则误伤，模型自行逐章 `revise_chapter` 改了 6 章 268 处
  （清掉全部第三人称代词），作者 21:14 的真实决定（少量代词允许、只清「这xxx / 那xxx」）排在队列里没被读到，改前正文没有留底。
  9 个提交：`9233326` fix(agent) `promiseToAct` 追问排除（引号内 / 问句 / 比如 / 否定 / 等作者拍板的报告；抗议后不再追第二次）+ `authorAskedRevision` 点名闸（12-02 已撤销，`8e124fb`）/
  `e85c5d9` feat(chapter) `replaceChapterContent` 改稿留底（`chapter_versions`，每章 30 版）+ `chapter:listVersions` / `chapter:restoreVersion` /
  `8b59881` fix(llm) `repairToolArgs`（裸控制字符 / 内层引号先修再执行）/ `salvageTruncatedString`（`finish` 截断取前缀收尾）、截断计入补救并翻倍预算、同工具连续 2 次要求拆分 /
  `0a25645` fix(writer) `revise_draft` 后自动复检、空段 = 复检、写手 maxTurns 16 / `20dd2e7` fix(memory) `aliasLooksLikeCalling` + `sweepLegacyAliases` /
  `a117dcf` perf(memory) `LoopOpts.onChapterRevised` → jobs 层去抖，一个任务里同一章只在结束时重抽一次 / `b9a3246` feat(log) `logStamp.ts` server.log 每行时间戳 /
  `3d45af5` fix(memory) 校对替换说法取最短片段 / `6df56f8` docs(agent)。
  上线后只读核对：user_version=6、`chapter_versions` 已有留底行、`characters.aliases` 脏别称已被启动时一次性清理、server.log 新行带时间戳、范文与书的数据不变。
  **裁决七项（全部接受）**：DECISIONS 加 §16；别称白名单 `CALLING_TITLE`（头衔称谓词表 + 「X 客 / 侠 / 王…」诨名 + 含本名字且先剥 老 / 小 / 大 / 阿前缀）；
  自动复检没过计入退回次数；点名闸在 jobs 层用 `authorText`（question + 本任务内作者再说的话）；「好的 / 执行」类同意短回复也算点名（上一条须有编号选项或「建议」且含改稿措辞）；
  `replaceChapterContent` 同文替换不留底；冒烟 25 套。
  **真实 DeepSeek 确认**（2026-12-01 深夜，临时目录 + 3991，日志里密钥 0 次、用完已删）：写第 1 章 110s done（1520 字；事件 5 条，2 条靠最长逐字片段兜底）；
  chat ①「复查一下第1章的写作风格」20s done——只有 3 张只读工具卡、0 张 `revise_chapter`、正文不变；chat ②「把第1章里的「X」改成「Y」」24s——`revise_chapter` ok、
  局部改 1/1 处、留底 1 行（reason「聊天改稿（任务 id）」）、`restoreVersion` 后正文 / 章题 / 纪要与改前逐字相等，恢复前现状也留底；
  chat ③ 无祈使词的「…这句话往后的内容都不需要」211s——`revise_chapter` 被点名闸拒 2 次、正文不变，模型改成列出删除范围与两个待定项、要作者回「删」。
  日志：解析失败 / 截断 0 次；口头承诺追问 1 次（chat ① 报告末句「要的话我这就改配置」是条件承诺、不在排除规则里；模型被追问后回问句、没动手）。
- **长期记忆阶段三「巩固与风格」**（合并 `c462aaa`；DECISIONS §14 M7）：`director/consolidate.ts` 纪要校对（模型只指认「哪一截 → 哪种说法 + 依据原句」、服务端核对后机械替换，
  旧纪要留痕）与巩固任务（挂在审计上：复核设定 / 人物 / 伏笔只建议、提炼新卡至多 5 张、整份重建梗概、刷新画像）；`director/styleProfile.ts` 文风画像；审读报告加「风格」一节。
  口径裁决八项已写进 AGENTS.md；新增 `scripts/smoke-memory-consolidate.mjs`（桩 3972）。
- **阶段三收尾补丁**（合并 `4e1ccd9`）：`89b5ba6` 章题占位话术（`isPlaceholderTitle`，写手在回执 `finish.title` 里拟题、`commit_chapter {title}` 可改定）/
  `b819449` 事件原句兜底（`evidenceFallback`，≥12 字最长逐字片段）/ `2493f64` 自指「得知」不记（`pointsToSelf`）/ `a15bf17` `parseAliases` 提前。口径裁决七项已写进 AGENTS.md。
- **部署冒烟端口窗口防护**（`d2e7f9c`）：`smoke-deploy` 开跑前点名占用 3980–3989 的别的服务；规则见「授权与规则」。
- **真实 DeepSeek 抽查结论**（阶段三轮 + 健壮性一轮，都是临时目录 + 独立端口、脱敏、用完即删）：阶段三各环节在真实模型上成立——纪要校对能改正纪要里正文没有的说法
  （如「已故恋人许原」→「许原」）；巩固报告含【巩固】段、梗概整份重建（约 1000 字）、画像合理；审读「风格」节能指出超目标字数 29%；收尾补丁后两章章题为写手拟的
  《雾中来信》《拆信》，14 条事件 0 丢（1 条靠 13 字兜底救回）。没成立 / 待观察的见「线上观察项」。

### 2026-11-29 ～ 11-30（长期记忆阶段二）

- **长期记忆阶段二「全书档案」**（合并 `acd0996`，2026-11-29；DECISIONS §14 M6）：新表 `events`（挂章节 id）/ `character_knowledge`（挂人物，每人 ≤30 条）/
  `archive_marks`（正文指纹，防重复调模型），SCHEMA 2→3；每章入书后 utility 槽抽 3–10 条事件（原句逐字核对、丢弃逐条留痕）、「谁因此得知了什么」进已知清单；
  `search_project` 改 `Intl.Segmenter` 分词 + FTS5（没有 FTS5 退回 LIKE + 内存打分），命中带本线「第 N 章」/ 出处 / 摘句；写作简报加「相关前情」（≤1500 字，带章号）。
  新增 `scripts/smoke-memory-archive.mjs`。
- **长期记忆阶段二补强**（合并 `f6cdd02` → `5ed5102` → `189708b`，2026-11-30）：人物别称 `characters.aliases`（SCHEMA 3→4，只增不删、分叉随副本走、`forkLine` 的 COPY_COLUMNS 已同步）；
  别称三处接入（写作简报与相关前情按全部称呼认人、`search.pickRelated`、`searchProject` 按人名查连同别称展开并标注——`aliasExpansion` / `termAt` 先遮掉更长的称呼）；
  已知清单必答 + 补问最多一次（身份行「你是人物所知记录员」，三种触发）；称呼必答。口径裁决与三轮真实模型抽查的结论已全部写进 AGENTS.md
  「事件时间线与人物已知清单」一节与 DECISIONS §14 M6；遗留的见候选清单「长期记忆阶段二的已知局限」。
- **检索与读章不再互相矛盾**（`a985911`，2026-11-29）：`search_project` 的章节命中包含标题与纪要但不标出处、`read_chapter` 的 `q` 只查正文，关键词只在纪要里时
  两个工具看起来矛盾（线上实锤「灰袍」）——两处都点明出处并提示「纪要是事后概括，以正文为准」。

### 2026-11-27 这一轮（四件事，全部收线）

- **移除 GLM**（合并 `1b1e9c1`，随 APK v4.9.0 上线；DECISIONS A7-R）：删 GLM 预设、默认 DeepSeek、设置页只剩「DeepSeek / 自定义」；`config.ts` 的 `sanitize()`
  在加载时于内存清洗旧配置残段；新增 `scripts/smoke-config.mjs`。
- **长期记忆阶段一「堵漏」**（合并 `0d80373`，随 APK v4.9.0 上线；DECISIONS §14）：合并式前情梗概 `director/storyRecap.ts` + `scripts/smoke-memory.mjs`（端口 3980）；
  `buildStoryBrief` 共用写作简报、文风范例进写手提示；改稿后重写纪要并重并梗概；聊天先查再答、作者长期偏好存钉选卡、终局方向落库；沉淀须附原句
  （`agent/evidence.ts`）；callJson 重试保留原消息、assistant 历史回传 `reasoning_content`。迁移 SCHEMA 1→2。
- **嵌套分叉丢祖先章修复**（合并 `0761189`；只部署电脑端、不出 APK）：`effectiveChapters` 按分叉点在祖先线里的位置截取，嵌套分叉不再丢祖先章；
  改到子线也继承的章时安排子线前情梗概重建。
- **写作链路简化（单主智能体 + 写作子智能体）**（合并 `04ef40f`，随 APK v4.10.0 上线；DECISIONS §15）：`runSubagent` 子智能体运行器（调查员与写手共用嵌套循环）；
  `agent/writer.ts` 写手（`write_chapter_draft` 收任务简报 60–4000 字、`submit_draft` 分段交稿、自检有 major 退回最多 2 次、`revise_draft`、`finish` 回执带 evidence 校验）；
  `revise_chapter` 三条路径（`edits` 直改 / `brief` 整章重写派写手 / 只给 `instruction` 兜底 `genRevisePlan`）；桩按身份行路由到独立队列 + `scripts/smoke-writer-subagent.mjs`
  （端口 3976）；手机端：派写手卡露简报前 120 字、写手工具卡带累计字数、时间轴底部「写手已写 N 字」进度条、`commit_chapter` 的 quickActions 放回 `properties`。
  真实 DeepSeek 试写：简报 → 派写手 → 一次交稿 1980 字 → 自检通过 → 回执 → 入书 → 沉淀，链路成立。
- **远端旧分支清理**：已合并的旧分支删了 11 条（chore/hygiene、docs/agents-v2、feat/agent-harness、feat/home-nav、feat/memory-stage1、feat/mobile-polish、
  fix/job-lifecycle、fix/mobile-input、fix/remove-glm、fix/smoke-cleanup、fix/tidy-docs）+ 之后收线的 feat/memory-stage2-hardening、feat/memory-stage3、fix/memory-followups；
  fix/agent-robustness 也已删（2026-12-02 核对，见「主 checkout 关键事实」分支现状）。

### 更早（2026-11-25 ～ 11-27，每条只留结论，细节看 git 历史与 AGENTS.md）

- **APK 自更新故障修复**（v4.8.1，release `09b276a`）：「新版已下载」却装到旧包、报 `安装失败(-25) 无法降级安装`；根因 Capacitor `PluginCall.getLong` 只认 `Long`，
  versionCode 永远读成 0 → 落到固定文件名里的旧包。修复 `0b1da5b`（原生 `getData().opt` 自己转数值、下载写 `.part` 并核对字节数与包内真实 versionCode）+
  `9615fdd`（`versionCodeOf` 改用 int 形式）。详见 AGENTS.md 踩坑 17。
- **A 工程卫生 + 部署门禁** `chore/hygiene`（合并 65df5f2，APK v4.5.0）：清死代码与死依赖；biome 纳管 mobile+scripts；`npm test` 冒烟总入口；构建指纹进 health + deploy 加固。
- **B 后端 P1** `fix/job-lifecycle`（合并 09db98f；未出 APK）：启动接口入队即返回、可真正取消、队列先来后到、重启续跑、终态不被覆盖；`scripts/smoke-jobs.mjs`。
- **C 数据安全** `feat/data-safety`（合并 b8806c7，APK v4.6.0）：范文摘要不读全文；`save_character` 不覆盖活状态；分叉点保护；settings.json 原子写；
  每日备份 + 保留策略 + 手机端备份与恢复。
- **D 手机端打磨** `feat/mobile-polish` + `fix/mobile-input`（合并 6ffb2da + 7135079，APK v4.7.0）：时间轴、弹层返回键、连不上的提示、输入框贴底、工具卡中文名、错误翻译。
- **E 项目须知重写** `docs/agents-v2`（合并 c6aaa80）：AGENTS.md 只写 v2 现在仍成立的事实；新增 `docs/v2/HISTORY.md` 与 `docs/v1/LEGACY.md`。
- **Q 全新克隆自检**（合并 5b6091a + 93b40cb）：从零 `npm ci` → `npm run verify` 全过；修掉冒烟临时目录泄漏（`scripts/temp-dir.mjs`，总入口前后比对 Temp 下 `nm-*`）。
- **部署漏洞修复**（7824e33，仅电脑端）：服务进程以启动时加载的 `dist/build-info.json` 为准并如实上报，不再被同目录跑测试后的新构建骗过；新增 `smoke-build-info.mjs`。
- **F 首页重设计 + 底部导航 + 范文功能重做** `feat/home-nav`（合并 73304db，APK v4.8.0）：底部导航「写书 / 范文 / 设置」；写书页重设计；范文独立页 + 手机端 txt 分片上传
  （UTF-8 / GB18030 解码）+ 阅读层；新增 `scripts/smoke-sample-upload.mjs`。

## 待用户真机验收（自动化测不了；2026-12-28 事件工具这轮加工具卡中文名 + 行为 = APK v4.16.0，此前几轮只看行为）

- **事件清单 + 改事件（2026-12-28 上线，APK v4.16.0）**：①时间轴上两个工具卡显示中文名「事件清单」「改事件」，不是裸英文名；②在聊天里让导演列出某一章的事件清单、修改 / 删除其中一条——导演能办到，改 / 删后的卡片详情带「后台按最新正文重抽会覆盖」的提醒；被删事件上挂过的「得知」仍留在人物已知清单里（是人物记忆，不随删）。

- **章节指引（2026-12-03 上线，APK v4.15.0）**：①对还没写的章提前在聊天里提要求（本次不动笔），隔天写那一章时看导演是否照办——看 `get_write_context` 的「下一章已登记的要求」被用上、新章确实按要求写；②隔几天再改稿，看导演是否照本章指引改、不再忘当初设计。
- **派生缓存由导演自改（2026-12-03 上线，APK v4.14.0）**：①在聊天里让导演「按正文重写第 3/4/5/7 章纪要，并用 patch_recap 把前情梗概里的旧伏笔（黑气 / 补礼 / 暗藏利用之心）清掉」——
  生产库现有的残缺纪要 / 旧梗概条目不强制全量重建，由导演用新能力自己修；②应用内更新到 v4.14.0 后，时间轴上 `patch_recap` 的工具卡显示「改前情梗概」而不是裸英文名。
- **运行中插话 + 移除暂停（2026-12-02 晚上线，APK v4.13.0）**：①任务运行中发纠偏 / 追加，输入框占位变「（会插进当前任务）」、不新建任务、气泡下先「等导演手头这轮做完」再变「导演已看到」、
  导演下一轮照着改；②只读任务运行中切回「写作」再发「改」，导演直接动手（不用重发原要求）；③在途胶囊只剩「取消」、没有暂停；④只读下导演不再连发两条「切回写作后再发」的更正；应用内更新到 v4.13.0。
- **只读模式（2026-12-02 上线，APK v4.11.0）**：只读钮开关与记忆（杀进程重开仍在）；只读聊天的「已拦截」卡；入书卡不再有固定改章条。
- **健壮性修复（2026-12-01 晚上线）**：点名闸已于 12-02 撤销（`8e124fb`），「没点名就不改」一条**不再验收**；
  仍要看的是复查类报告后不再被追问到自己动手改章。
- **阶段三 / 收尾补丁（2026-12-01 中午上线）**：下次写章时若导演没定章题，时间轴卡面显示「第 N 章」、入书卡章题是写手拟的；
  写到第 8 章自动审计（或手机「跑一次全书审计」）报告末尾有【巩固】段。
- 时间轴里的「派写手」卡与任务简报
- 「写手已写 N 字」进度条（含写到一半重开应用）
- 写手的工具卡（详情不带正文）
- 范文页点「导入 txt」选一个手机里的 txt：文件选择器能打开、导入成功并显示字数章数
- 阅读层的实体返回键：面板打开时先关面板，再退回范文页
- 大文件（几 MB 的 txt）导入耗时与成功与否
- v4.7.0 打磨的旧项（板上没有验收记录，需要时再问用户）：返回键关闭弹层；输入框随内容增高、
  软键盘弹出后贴底；夜间模式（顶栏 / 目录 / 字号面板）；断网时写书页顶部的提示横幅

## 线上观察项（上线后留意，尚未证实是问题）

- **章节指引 + 裁纪要校对（2026-12-03 上线）**：①导演是否真的当场用 `update_chapter_guide` 登记下一章要求（而不是只留在聊天里）、改稿前是否先 `append` 进该章指引、作者推翻旧设计时是否顺手改 / 清（系统提示纪律是否被真实模型遵从）；②改稿后是否顺手交 `summary`、并用 `patch_recap` 清前情梗概里的旧说法（上一轮的观察继续）；③裁掉校对后，纪要里「正文没有的用词」是否变多（没有校对兜底了）。
- **派生缓存由导演自改（2026-12-03 上线）**：①导演改稿后是否主动交 `summary`（不交则照旧后台重写，行为同以前）；②涉及设定变化时是否主动用 `patch_recap` 清掉前情梗概里的旧说法；
  ③导演交的纪要下次校对触发时仍会被校对（现在只换词、不删）——若仍有损害，再考虑免校对（见「候选清单」）。
- **运行中插话（2026-12-02 晚上线）**：①真实模型对插话的遵从——纠偏后是否真的改道、追加要求是否照办、插入不相关新话题时是否一并处理（已接受的代价）；
  ②收尾前送达的「救活」是否顺畅（finish 后被插话救活时先把上一轮收尾话补给作者再接着干）；③只读任务被写作插话解锁后是否直接动手、写作任务收只读插话是否真的不另起改动；
  ④写手在跑时插话要等整章交稿后才到导演（可能已按旧要求写完整章）——如果常见，再考虑深入写手层；⑤取消后重发只从最近 12 条聊天文本重建上下文（暂停移除后没有续跑）。
- **只读模式（2026-12-02 上线）**：①写章任务 0 入书也算 done（抽查里一次 `job:startWrite` 8 秒结束、3 次调用、没入书，回答没抓到，之后 4 次正常；12-01 阶段三轮抽查也出现过一次、原因同样不明）
  ——候选做法：结束时没入书就在时间轴明说一句；②只读提示下模型默认不试写工具，拦截只在作者坚持时触发（符合预期）。
- **健壮性修复（2026-12-01 上线；点名闸已于 12-02 撤销 `8e124fb`，点名判定的误拒 / 漏放不再是观察项）**：
  别称白名单的召回（会不会把真称呼也滤掉）；「复查…完善一下」这类含祈使词的要求仍允许改稿（靠留底可恢复）；取消路径的去抖刷新只在冒烟覆盖了失败路径；
  「要的话我这就改配置」这类条件承诺已于 12-02 豁免（`29bafc6`），不再是被追问的观察项。
- **阶段三 / 收尾补丁（2026-12-01 上线）**：纪要校对的指认通过率低（模型给的替换说法常不是逐字抄的，m3c 一章 11 处 + 另一章 7 处没过核对；12-03 先改成只换词 / 短语、提示改成「照抄正文、取最短够用的一截」，当天整套裁撤——`db55c14`，此项不再适用）；巩固提炼新卡的依据原句
  通过率低（m3b 1 成 1 败，m3c 4 张全没过）；文风要点偶有因原句核对被丢；已知清单里有低价值条目（「周衡得知：对方是沈老板」）；第一轮抽查出现过一次「写章任务 done
  但没入书」，后两轮没复现、原因不明；取消中途的巩固、分叉线上的巩固没测；自指过滤器没被真实模型触发过（靠冒烟保证）。
- **生产库现状**：`archive_marks` 还没有行（12-01 记）——现有 7 章的事件回填会在下次进入书的写作页后自动在后台补做（事件每轮至多 60 章；纪要校对已于 12-03 裁撤、不再跑）；
  12-03 线上已见被校对改残的纪要（校对此后已在生产库跑过；残缺纪要与旧梗概条目不强制全量重建，由导演用新能力自己修，见「待用户真机验收」）；
  文风画像在首次巩固时生成（《菲林的异世界后宫录》只有 1 章，不足 2 章不画像）；升级前快照 `backup-pre-migrate-20261201-120808.db` 已确认存在。
- **阶段二上线后（2026-11-29 / 11-30）**：作者真实书稿（现有 7 章）回填的事件质量与耗时（抽查里每章 6–7 秒）；真实书稿的别称召回与已知清单质量、补问触发频率；
  真实任务简报下相关前情摘句是否贴切；聊天里导演是否愿意调 `search_project`（抽查里一种问法下它直接读章、没检索）。
- **v4.9.0 起**（板上无复核记录）：合并梗概的实际质量与长度（目标 1500 字）；证据校验的真实退回率；聊天先查再答是否变慢；线上 chat 任务有无 failed（`reasoning_content` 回传）。

## 事件记录（2026-12-28）

1. **人设卡工具这轮部署**：`npm run deploy` 成功（旧 PID 36056 → 新 PID 32052，指纹 `ba5dede8a5f17285`；主进程-only，无 APK）——merge `d960546`（`744adfd fix(agent): 人物工具认名字 + 人设删键与回执回显`）；`npm run verify` 31 套全绿（新增 `smoke-character-tool` 25 断言）；
   开发线 worktree `…/worktree/754ca1/character-tool` 删除时被占用只剩空壳（git 记录已清，无害）。
2. **事件工具这轮部署**：`npm run deploy` 成功（旧 PID 12496 → 新 PID 36056，指纹 `e86a35b11ff4e7f0`）→ `npm run apk` 出 v4.16.0-202612281711（versionCode 29974151，4325120 字节约 4.1 MB）并自动提交 release `ef4caf4` 与 tag v4.16.0，APK 已部署为更新源并拷为项目根 `NovelMaker.apk`；
   开发线 worktree `…/worktree/754ca1/event-tool` 删除时被占用只剩空壳（git 记录已清，无害）。

## 事件记录（2026-12-03）

1. **本轮部署**：`npm run deploy` 成功（旧 PID 16916 → 新 PID 30940）→ `npm run apk` 出 v4.14.0-202612031115（versionCode 29937795）并自动提交 release `b2a0286` 与 tag v4.14.0；
   开发线 worktree 目录 `…/worktree/754ca1/recap-fix` 删除时被占用只剩空壳（git 记录已清，无害）。
2. **章节指引这轮部署**：`npm run deploy` 成功（旧 PID 30940 → 新 PID 14732）→ `npm run apk` 出 v4.15.0-202612031533（versionCode 29938053，约 4.1 MB）并自动提交 release `1e728a2` 与 tag v4.15.0，APK 已部署为更新源并拷为项目根 `NovelMaker.apk`。

## 事件记录（2026-12-02）

1. **生产服务停机**：电脑 2026-12-02 02:30 重启，服务随之中断；开机自启从未开过，停到 09:47 才由主会话 `npm run deploy` 手动拉起（无任务被打断）。
   开机自启只能在电脑托盘菜单里开（`src/main/autostart.ts` 的 `setAutostart` 写 HKCU Run 键 `NovelMaker` = `"node.exe" "…\dist\main\index.js"`）；
   现行做法开机后桌面会留一个命令行窗口、关掉它服务即停——主会话已建议先改成后台静默启动再打开，等作者说「开」。Run 键里另有 v1 遗留的 `electron.app.Electron`，没动。
2. **密钥暴露**：做真实模型抽查的子代理脱敏脚本有 bug（`apiKeys` 是对象、内层键不含 key），生产 DeepSeek 密钥在一次工具输出里明文出现
   （留在子会话记录里，未写进任何文件）。已请作者轮换密钥（DeepSeek 开放平台新建 → APP「设置」里替换）。教训 = AGENTS.md 踩坑 29。
3. **本轮部署**：12-02 晚 `npm run deploy` 终止旧 PID 22708 → 16916（部署前确认无在途任务）；`npm run apk` 出 v4.13.0-202612022250 并自动推送 release 提交与 tag；
   开发线 worktree 目录 `…/worktree/754ca1/inject` 删除时被占用只剩空壳（git 记录已清，无害，旁边还有早先残留的 `robust`）。

## 候选清单（未做，动手前先逐项重新核实证据）

- **派生缓存这一轮的新候选**：`patch_recap` 的 `find` 是否加最短长度（现在单字也会全量替换，卡片对作者可见）。（原候选「导演交的纪要是否完全免校对」已随 12-03 裁撤校对落定）
- **运行中插话这一轮的新候选**：排队中任务合并（同书多条排队消息合成一个任务）；深入写手层的插话（写手在跑时插话现在要等整章交稿）；「没赶上，这句没被处理」的插话一键重发。
- **只读模式这一轮的新候选**：开机自启改静默启动（现行做法会留一个命令行窗口，关掉即停）；写章任务 0 入书的提示（结束时没入书就在时间轴明说一句，见「线上观察项」）。
- **阶段三相关新候选**：巩固提炼新卡的依据原句也用 `evidenceFallback` 兜底；文风要点原句核对也加兜底；
  手机端展示事件时间线 / 人物已知清单（阶段二、三只做了数据层与注入，没有界面；旧纪要留痕随 12-03 裁撤校对一并取消）。
- 长期记忆阶段二的已知局限与可后续补（都不阻塞使用；档案只是参考材料、全部带原句校验与「以正文为准」）：补问结果与主抽取
  只按原句逐字去重，措辞略异即近重复落库（一次 6 条里 4 条近重复）；别称会收「那人」这类泛称；别称逐称呼召回约一半、偶有记到
  别人头上；偷听者（没被直接告知的人）的姓名类已知召回不稳；人物表里的人正文只以描述性称呼出现（本名没出现）时不算出场、
  别称记不上；「身份」类事实无字面词（如「对方是账房先生」）不算姓名类；「……」拼接两句的原句核对不上；太碎的词被当成关键词；
  相关前情摘句每章只留一段。
- 冒烟卫生：`smoke-fork` / `smoke-http-patch` 没有 LLM 桩，后台抽取会向真实 DeepSeek 端点发一次无 key 的请求（认证失败后冷却）——
  应屏蔽后台抽取或指向桩。
- 聊天模式历史仍只取末 12 条
- 聊天模式（free）对模型幻觉出的写章类工具名没有清单拦截（只靠不下发；子智能体已有清单拦截）——
  待核实未知工具名时的行为
- 既有小命中区未加大：顶部现状胶囊 30.5px、「展开全文」16.5px
- `genStyleRefs` 只留一段范文（约 1200 字）、无冒烟覆盖
- 任务简报质量待观察（真实试写里简报重复了书名信息、写手一次交满 1980 字未分段）
- `9615fdd`：当前安卓编译环境解析不到 `longVersionCode`，原因未查明（已改用 int 形式绕过）
- `JobKind` 含 `'rewrite'` 但没有对应 runner
- 语义检索（`docs/v2/DECISIONS.md` G10）未做，代码里是 SQL 关键词检索
- 两个旧命名的快照文件（如 `backup-del-char-20261106.db`）不匹配清理正则，永不被清理（无害）
- 手机端 WebView 对 POST 复用死连接的行为未验证（服务重启后首个请求可能落空）
- `docs/v2/DECISIONS.md` 两处与现行不一致：§7 导出 vs `4494bc2`、D4 vs `f011c1a`；
  计划模式、M7 全对话化、G3–G5 的决策未补记（§15 N1 已提到修订 G2 / G3）
- 托盘（systray）每次启动在 Temp 留约 14 个 `systray_temp_icon*` 文件（本机已 570 个）
- 旧板遗留、未排期：生产产物迁出 worktree（现寄生在 opencode worktree 路径）；supervisor 守护
- 旧板线索、未核实：server.log 出现过 2 次 `[llm] tool save_character 参数 JSON 解析失败…已丢弃片段`
  （`8b59881` 起改为先修再执行并记明原因），修复后是否复现未查

## 等作者决定

- 开机自启要不要开（建议先改成后台静默启动再开，见「事件记录（2026-12-02）」）。
- 12-01 夜里被改的 6 章（第 2–7 章，268 处）是否从中午备份单独取回（`backup-daily-20261201-111335.db.gz` / `backup-pre-migrate-20261201-120808.db`）——
  **动正式数据，等用户点头**；若决定不恢复，`chapter_versions` 死表（17 行，含《圣女》《圣女·口承污》两章原文）可一并清空。
- 「聊天里随口让它审计不做巩固」（手动「跑一次全书审计」才做巩固）的口径是否合适。
- 轮换 DeepSeek 密钥（12-02 再次提醒，见「事件记录（2026-12-02）」）。

## 明确不做

- 聊天时间轴「加载更早」（消息上限 200 条，约对应 60–100 章）
- 调研后决定不改：`purgeDraftBooks` 不加快照（草稿书按定义无用户发言）；子线删不到父线章（已有校验，非问题）

---

> **用途**：长任务的状态外置。会话被中断/达到限制后，任何新会话读此文件即可无损续做。
> **纪律**（写入 AGENTS.md 的约定）：
> 1. 长任务（多文件/多轮）**动手前**先把计划写到这里，再开工；
> 2. 每完成一步就更新勾选与「下一步」，不等任务全做完才写；
> 3. 新会话开始时若本文件有未完成任务，**先续做它**，不接新需求；
> 4. 任务完成（commit+push+部署）后清空回本模板。
