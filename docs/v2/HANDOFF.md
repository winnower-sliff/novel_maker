# 任务交接板

## 进行中：长期记忆阶段三「巩固与风格」（2026-11-30 开线）

- 依据：用户 2026-11-30 说「继续」；按 docs/v2/DECISIONS.md §14 M7（巩固与风格）推进；候选清单里「纪要含正文没有的用词」的根治也落在这里
- 开发线：分支 feat/memory-stage3，worktree C:/Users/14270/.local/share/opencode/worktree/754ca1/memory4（general 子代理实施；主会话负责验收、合并、真实模型抽查、部署）
- 范围（只改主进程、桩、冒烟与文档，不出 APK）：
  - ① 纪要对照原文复核：新增 `src/main/director/consolidate.ts`；没校对过的章（`archive_marks` 加纪要指纹，SCHEMA_VERSION 4→5 增量迁移）用 utility 槽找出纪要里正文没有的名字 / 名词 / 数字 / 说法并给出改后纪要；服务端用 `evidence.ts` 规则核对（指认的词确不在正文、替换的词确在正文），只改写 `chapters.summary`、不动正文，旧纪要留痕；改过就安排该线梗概重并。入书后后台跑 + `get_write_context` 后补建（每轮至多 20 章）；fire-and-forget、失败冷却 60 秒、同线串行
  - ② 巩固任务：每 8 章的后台审计（audit）升级 = 原审计 + 巩固——对照近期原文与事件时间线复核设定卡 / 人物状态 / 伏笔，不一致只作为建议写进审计报告；正文里立住而设定里没有的事实提炼成新卡（非钉选、标「系统整理」、每张带原句并核对、与现有卡同题不重复、每次至多 5 张）
  - ③ 刷新梗概：巩固时用校对后的纪要 + 事件时间线整份重建该线 `running` 梗概（四段、字数目标沿用），新梗概生成失败或不合格就保留旧的
  - ④ 文风画像：每本书一份（`books` 加列，JSON）= 确定性统计（平均句长、短句占比、对白占比、段均字数、人称、高频词）+ 模型提炼的 3–6 条要点（各带原句）；巩固时刷新；写作子智能体系统提示附「本书既有文风（系统整理，供参照）」，不覆盖作者的文风设置
  - ⑤ 审读加风格一致性检查：审读报告新增「风格」一节——本章与文风画像 / 前几章 / 作者文风设置的偏离（带本章原句，核对不上就丢）+ 确定性指标（字数偏离目标、高频口癖）；只给建议，不改稿
  - ⑥ 冒烟：新增 `scripts/smoke-memory-consolidate.mjs`（自带按身份行路由的桩），覆盖迁移后旧数据一行不少、纪要校对的正反例、正文不变、提炼卡、不一致只建议、梗概重建成功 / 回退、文风画像与审读风格节；三个桩（`smoke-m3-stub` / `smoke-writer-subagent` / `smoke-memory`）给新增后台调用加旁路应答；预期 24 套
  - ⑦ 文档：AGENTS.md、DECISIONS §14 M7 标注已实现；工具有增改时同步 `mobile/src/pages/write/labels.ts`
- 硬约束：只增不减（迁移只加列 / 表，同步 `forkLine` 的 COPY_COLUMNS）；不自动改正文；设定 / 人物 / 伏笔的不一致只建议；系统整理的内容标「以正文为准」；不新增确认步骤；LLM 生成的改动一律原句核对后才落库
- 收尾补丁（2026-12-01，真实模型抽查后开）：分支 fix/memory-followups（worktree memory4，基于阶段三合并提交 c462aaa）——①章题占位话术：真实模型把「未定，由写手拟题」当 title 传进 write_chapter_draft，两章章题都落了这句占位话术（线上 7 章未中）→ 导演没定章题时由写手在回执里拟，commit_chapter 可改定；②事件原句对不上正文时退一步取最长逐字片段（≥12 字），关键剧情不再整条丢（真实抽查两轮：4 条丢 2、6 条丢 1）；③「得知」指向自己的条目不记并留痕（真实抽查：周衡得知「对方是周探长」）

- 下一步：子代理完成 → 验收 → 主 checkout 合并 → npm run verify → 真实模型抽查 → 查生产无任务 → npm run deploy（不出 APK）→ 清理开发线 → HANDOFF 清回空闲 → 汇报

## 当前状态：空闲（2026-11-30）

- 自主优化长跑（需求包 A–E、全新克隆自检 Q、部署漏洞修复、首页重设计 + 底部导航 + 范文功能重做）与
  11-27 的四件事（移除 GLM、长期记忆阶段一、嵌套分叉修复、写作链路简化）**全部收线**：已合并、push、
  部署、出包。现等用户新需求；「候选清单」均未排期，做之前先逐项重新核实证据。
- 生产现状（2026-11-30 核对）：电脑端 `/api/health` 自报 version 4.10.0 / `build.commit=189708b`
  （长期记忆阶段二补强三轮修正合并提交；2026-11-30 起，此前 995d27c 是 v4.10.0 出包时的提交）/ `build.sourceHash=1015759c983887d5`（PID 会变，不要写死，需要时查 health）；
  APK 更新源 **v4.10.0-202611272003**（versionCode 29929683，4325511 字节）；tag v4.10.0 已推送；
  冒烟 23 套；`SCHEMA_VERSION` 4。用户若仍停在 4.7.0，需用浏览器打开
  `http://100.100.62.8:3910/api/mobile/apk?vc=29929683` 安装（见「待用户真机验收」）。
- 发布提交链（新→旧）：`189708b`（阶段二补强三轮修正合并）← `315bffc` ← `6d371c9` ← `5ed5102`（二轮修正合并）← `9fec366` ← `682296b` ← `89e6684` ← `f71480f` ← … ← `f6cdd02`（阶段二补强合并，
  分支上 `5e4ea93`…`f71480f`）← `ca09885` ← `5700572` ← `acd0996`（长期记忆阶段二合并）← `fe45121` ← `a985911`（检索与读章修复）← `60c01a7` ← `995d27c`（release v4.10.0）← `04ef40f`（写作链路合并，
  分支上 `99dc358`…`36ec103`）← `129cbe0` ← `0761189`（分叉修复合并）← `71c5787` ←
  `dec5f7a`（release v4.9.0）← `0d80373`（长期记忆阶段一合并）← `7510691` ← `1b1e9c1`（移除 GLM 合并）。

## 授权与规则

- **安全事项**（2026-11-30）：一次真实模型抽查的子代理脱敏脚本漏了嵌套的 `apiKeys`，DeepSeek 密钥在本会话的一段
  工具输出里明文出现过一次，已建议用户到 DeepSeek 控制台轮换密钥并在 APP「设置」里填新的。之后任何真实模型抽查：
  密钥只允许由 node 脚本从生产 settings.json 取出后直接写进临时数据目录的 settings.json，任何输出 / 日志 / 汇报
  不得出现密钥、`apiKeys` 对象或整个 settings 对象。
- 2026-11-29 用户原话「删。自己找活干」：已合并的开发分支（本地与远端）直接删、不必再问；没有新需求时自主找活干（按候选清单与 DECISIONS §14 推进），做完照常汇报。
- 2026-11-25 用户授权：「检查该项目并进行你觉得值得的优化，自己提需求自己改不要停」+
  「记得按你觉得值得的需求进行 git 管理」。该长跑已收线（见「已完成需求包」），现等用户新需求。
- 开发线纪律（lane-flow）：每个需求包 = 一个独立开发线：
  `worktree_create` → `session_move` → 从 `feat/v2-rebuild` 开 `feat/<名>`/`fix/<名>` → `npm ci`
  → 开发 → 门禁（typecheck+biome）+冒烟 → commit+push → 回**主 checkout**（本目录）
  `git merge --no-ff` → push → `worktree_remove` → **在主 checkout** 跑 `npm run deploy`（主进程有改动）
  / `npm run apk`（前端有改动）
- 单点小修（文档、一行改动）不开线，直接在主 checkout 提交。

## 主 checkout 关键事实

- 主目录：`C:\Users\14270\.local\share\opencode\worktree\754ca1\v2-rebuild`（分支 feat/v2-rebuild）
- **生产 server 跑的就是主 checkout 的 `dist/main/index.js`**（deploy.mjs `cwd: root`）——
  **开发线里绝不 deploy / 绝不 build-apk**（会让生产寄生在待删的 worktree 上、且会打 tag 推版本）；
  开发线只靠冒烟脚本验证主进程改动。合并回主 checkout 后再 deploy。
- `npm run apk` = `build-apk.mjs`（v4.5 起两阶段）：先 `deploy.mjs --if-stale` 确保生产 server
  是当前源码的构建 → 出包 → **全部成功才**提交 `chore(release): vX` + 打 tag（失败回滚版本号）。
- 冒烟回归全集：`npm test`（=build+`scripts/smoke-all.mjs`，23 套串行）；`npm run verify`
  = typecheck+lint+test，即完整门禁。输出很长——后台跑+重定向到文件+只看尾部。
- 2026-11-30 基线：最近一次出包提交仍是 `995d27c`（`chore(release): v4.10.0`，tag v4.10.0 已推送；其后的 a985911、acd0996 与阶段二补强 f6cdd02…189708b 只改主进程、不出包），
  与 origin 同步；生产 health `build.commit=189708b`、`build.sourceHash=1015759c983887d5`，
  与 `node scripts/build-info.mjs --print` 一致（生产不落后）；
  手机端更新源 APK v4.10.0-202611272003（versionCode 29929683；含移除 GLM + 长期记忆阶段一 +
  写作链路简化；此前的 v4.8.0 含首页重设计 + 底部导航 + 范文功能重做）。`SCHEMA_VERSION` 现为 4（2026-11-30 阶段二补强迁移，升级前快照 `backup-pre-migrate-20261130-111336.db`）。
- **判断生产是否落后：比对 `/api/health` 的 `build.sourceHash` 与
  `node scripts/build-info.mjs --print`**（`npm run apk` 会自动 deploy，有任务在跑时拒绝重启）。
- **在主 checkout 跑过 `npm test` / `npm run verify` 之后要记得部署**：两者都会重新 build、改写
  `dist/`，而生产进程仍是旧的那一个（7824e33 起 health 如实上报本进程加载的构建，
  `deploy --if-stale` 不会再被骗过）。
- **只改主进程的提交不出 APK**（内容相同的包只会白白打断用户安装）；手机端有改动才 `npm run apk`。
- LLM 桩按 system 身份行把写作子智能体 / 调查员的调用路由到**独立队列**（`WRITER_QUEUE` /
  `RESEARCH_QUEUE`，不吃主队列）——改 prompt 步数或增减工具调用轮都要同步改队列；
  详见 AGENTS.md「冒烟」一节。
- 拆提交后逐个中间提交验门禁的手法：`git worktree add --detach <tmp> <sha>` + `npm ci` + tsc 两套
  + biome；按依赖顺序提交（库层 → 调用层），强耦合的重构（如 jobs.ts+store.ts+loop.ts）合成一个提交。
- 子代理会撞「5 小时 / 每周每月使用上限」与偶发网络错误：额度问题等重置后用**同一 sessionID** 发
  follow-up 续做，网络错误直接 follow-up 重试；两者都先核磁盘现状（`git status -sb` /
  `git log --oneline`），不重做。
- 分支现状（2026-11-30 核对）：开发线 worktree 已全部移除（`git worktree list` 只剩本目录与
  `E:\MyProject\novel_maker` 的 main）；本地只剩 `feat/v2-rebuild` 与 `main`，远端只剩 `origin/feat/v2-rebuild`
  与 `origin/main`（已合并的开发线分支，含 feat/memory-stage2-hardening，本地与远端都已删）。
- 上下文纪律：大文件分段读、读完即压缩；冒烟输出绝不直接进上下文。

## 开线坑（2026-11-25 实锤）

- `worktree_create` 默认从 **main（v1）** 拉新 worktree，不是 feat/v2-rebuild！开线后必须
  `git switch -c <branch> && git reset --hard feat/v2-rebuild`（或先 reset 再开分支）。
- 新 worktree 无 node_modules，`npm ci` 很快（2026-11-25 实测约 6s）；mobile-app/node_modules 仅 build-apk 需要。

## 已完成需求包（均已合并进 feat/v2-rebuild 并 push）

- **长期记忆阶段二补强（别称、已知清单、抽取留痕、摘句贴切度）**（2026-11-30 上线；只改主进程，电脑端已部署、不出 APK）：
  合并提交 `f6cdd02`（第一次补强合并；分支 feat/memory-stage2-hardening，开发线 memory3 已删）→ `5ed5102`（二轮修正合并）→ `189708b`（三轮修正合并）。
  分支提交：`5e4ea93` feat(db) 人物别称——增量迁移 / `9bcb9c9` feat(memory) 抽取记称呼、已知清单必答与补问、丢弃留痕、召回类别 /
  `71363a3` feat(search) 检索与简报按别称认人、命中标注 / `f384f07` fix(context) 相关前情摘句要求关键词共现 /
  `6761806` fix(search) 嵌在本名里的别称出现不算用了别称 / `be6ae94` test(memory) 冒烟 +29 条、桩加补问旁路 /
  `36f8017` fix(memory) 补问的出场人数算上本章才报的别称 / `d87add4` test(memory) 备份冒烟版本号改 4 / `f71480f` docs(memory) /
  `89e6684` fix(agent) 别称撞名时不下结论 / `682296b` fix(memory) 事件被丢时连带丢的所知留痕并触发补问；别称列为必答项 /
  `9fec366` docs(memory) / `6d371c9` fix(memory) 正文有报名字迹象而已知里没有姓名类事实时补问一次 / `315bffc` docs(memory)。
  - 落地内容：`characters.aliases`（JSON 数组，SCHEMA_VERSION 3→4，`appendCharacterAliases` 只增不删，分叉随人物副本整份带走，
    `forkLine` 的 COPY_COLUMNS 已同步）；别称三处接入——写作简报（出场人物与相关前情按全部称呼认人）、`search.pickRelated`、
    `searchProject`（按人名查连同别称一起找，靠称呼才命中的行标「该段以『船娘』称呼」；`aliasExpansion`、`termAt` 先遮掉同一人物
    更长的称呼）；按称呼找人的工具 `get_character` / `patch_character_state` 遇到多人共用的别称拒绝并列出候选人（`byCallName`）；
    `list_characters` 的 q 认别称；事件 3–10 条、提示词点名必记类别，丢弃的逐条进 `[archive]` 日志，事件被丢时挂在其上的「得知」
    也逐条留痕；已知清单必答 + 补问最多一次（身份行「你是人物所知记录员」）的三种触发 = 整章 0 条且出场 ≥2 人 / 有「得知」
    随被丢事件丢失 / 正文有报名字迹象（`NAMING_CUE`）而已知里没有姓名类事实（`NAME_FACT`）；主抽取与补问都带「告知 ≠ 得知」
    正反例，主抽取把「谁得知了谁的名字 / 身份」列为必答小项；称呼必答（提示词列「本章出场」的人逐个报，只叫本名写「无」；
    别称须 ≥2 个汉字且不含非汉字）；相关前情摘句只取「简报人物 × 简报关键词同段共现」的段落、不够不硬凑；全书档案冒烟
    `smoke-memory-archive.mjs` 98 条断言，全量 23 套。
    上线后核对（2026-11-30）：范文基线与两本书章数未变，升级前快照 `backup-pre-migrate-20261130-111336.db` 存在，`user_version=4`，
    三张档案表 0 行、别称非空的人物 0 个（回填在作者下次写章时才触发）。
  - 口径裁决：七项（①别称是本名子串时嵌在本名里的出现不算用别称、查询写本名时子串别称也展开 ②别称整份随分叉走 ③补问的「得知」
    落成时间线事件 ④`get_character` name / `list_characters` q / `patch_character_state` name 认别称，另加撞名修正 89e6684
    ⑤已抽过的旧章不重抽（上线时生产档案三表 0 行，无需返工）⑥「沈青梧没往码头去」若「码头」正是关键词，字面共现拦不住——已知局限
    ⑦事件上限 10、别称 ≤12 字）+ 二轮四项（没报上称呼不单独触发调用、只在补问时顺带问；写了「无」且没别的称呼的人物补问会再问一次；
    补问补回的「得知」与主抽取同一件事不重复落事件；新增成功日志「补问补到 N 条」）+ 三轮五项（迹象词多加 本名 / 化名 / 名号 / 在下 / 姓；
    「叫」排除喊、使唤的搭配；没有人物表里的人出场时不问；迹象只扫模型看得到的正文；「身份」类事实无字面词不算姓名类——已知局限）。
  - 真实 DeepSeek 抽查三轮：首轮（89e6684，1 章 1867 字）——撞名拒绝正确、已知重放 6 次无空次、按本名查到用别称写的段并标注，
    但别称漏记（老艄公 / 后生等）、事件被丢时「得知」跟着丢且无留痕、「沈砚舟得知对方叫顾长风」7 次全漏 → 二轮修正；
    第二轮（9fec366，4 人物 1296 字）——「告知 / 得知」方向 12 条 0 错向、人人至少报上一个称呼、逐称呼召回 27/56，但已知 3/4/1/4 条、
    补问 0/4 次未触发 → 三轮修正；第三轮（315bffc）——无有害行为，主抽取 6/6 已有姓名类已知、新触发分支 7 次都没轮到、
    2 次走旧规则补问均救回、负例（无迹象章 / 已有姓名类）都不多问，补问每章耗时 5.8–21 秒。
- **长期记忆阶段二「全书档案」**（2026-11-29；只改主进程，电脑端已部署、不出 APK；DECISIONS §14 M6）：合并提交 `acd0996`。分支提交：`a9078ca` 增量迁移（SCHEMA_VERSION 2→3，只增表）/ `645e67c` 入书后 utility 槽抽 3–8 条事件 + 人物「已知」，原句经 `evidence.ts` 核对 / `f2284a8` `search_project` 改 `Intl.Segmenter` 分词 + FTS5（没有 FTS5 时退回 LIKE + 内存打分），命中带本线「第 N 章」/ 出处 / 摘句 / `934cc1e` `buildStoryBrief` 加「相关前情」（≤1500 字，带章号，标「系统自动整理，以正文为准」），出场人物带「已知」清单 / `b7ee68a` 新增 `scripts/smoke-memory-archive.mjs`，三个桩加旁路应答 / `d7b968c` AGENTS.md 与 DECISIONS 对齐。
  新表 `events`（挂章节 id）/ `character_knowledge`（挂人物，每人 ≤30 条）/ `archive_marks`（正文指纹，防重复调模型）；FTS5 虚表 `search_fts` 只放正文段落、不进 SCHEMA、探测着建。七项口径全部接受（所知用新表而非 characters JSON 列、索引只放正文段落、先原样子串命中再补分词、`archive_marks` 防重复、删末章级联删 / 改稿整章重抽、相邻单字两两成词、回填每轮 ≤60 章）。
  真实 DeepSeek 抽查（临时数据目录、端口 3988，两章 + 一次聊天，模型 deepseek-v4-pro）：两章共 6 条事件全部带原句、逐字核对通过；每章入书到落库 6–7 秒；第 2 章模型给 5 条、原句对不上丢 2 条（校验生效）；`search_project` 命中带章号 / 出处 / 摘句；相关前情的事件贴切；共 7 分钟 35 次调用无超时。上线后核对：范文基线与两本书章数未变，升级前快照存在，`user_version=3`，三张新表 0 行（回填在作者下次 `get_write_context` 或入书时才触发）。发现的小问题由 2026-11-30 上线的「长期记忆阶段二补强」处理（见本节上一条）；仍存在的见候选清单「长期记忆阶段二的已知局限与可后续补」。
- **检索与读章不再互相矛盾**（2026-11-29；只改主进程，已部署）：`a985911`——`search_project` 的章节命中包含标题与纪要但不标出处，`read_chapter` 的 `q` 只查正文，关键词只在纪要里时两个工具看起来矛盾（线上实锤「灰袍」）；两处都点明出处并提示「纪要是事后概括，以正文为准」。
### 2026-11-27 这一轮（此前「进行中」里的四件事，全部收线）

- **移除 GLM**（合并 `1b1e9c1`，随 APK v4.9.0 上线；决策记录 DECISIONS A7-R）。四个提交：
  `37db83b` fix(config) 加载时清洗旧配置（`config.ts` 的 `sanitize()`：仅内存、不改名、不落盘）/
  `07b109a` refactor(provider) 删 GLM 预设、默认 DeepSeek、设置页只剩「DeepSeek / 自定义」/
  `5a12eba` test(config) 新增 `scripts/smoke-config.mjs` / `644abd0` docs。
- **长期记忆阶段一「堵漏」**（合并 `0d80373`，随 APK v4.9.0 上线；DECISIONS §14）。11 个提交：
  `c373653` callJson 重试保留原消息 / `a451ace` assistant 历史回传 reasoning_content /
  `3940fc2` 合并式前情梗概（`director/storyRecap.ts`）+ 新增 `scripts/smoke-memory.mjs`（端口 3980）/
  `e6cc2eb` `buildStoryBrief` 共用写作简报、文风范例进写手提示 / `0fb5d40` 改稿后重写纪要并重并梗概 /
  `1df1bf6` 聊天先查再答、作者长期偏好存钉选卡、终局方向落库 / `b427667` 沉淀须附原句
  （`agent/evidence.ts` 服务端校验）/ `d176911` docs / `7175aa4`、`4d303d5`、`b5b683b` fix。
  迁移 SCHEMA_VERSION 1→2（`memories` 加 `kind`、`last_chapter_id`）。
  阶段二已于 2026-11-29 上线（见本节「长期记忆阶段二」条目）；**阶段三（巩固任务、风格检查）未开工**，
  方案在 DECISIONS §14。
- **嵌套分叉丢祖先章修复**（合并 `0761189`；只部署到生产电脑端，未改手机端、不出 APK）：
  `06f2081` `effectiveChapters` 按分叉点在祖先线里的位置截取，嵌套分叉不再丢祖先章 /
  `60f8015` 改到子线也继承的章时安排子线前情梗概重建。
- **写作链路简化（单主智能体 + 写作子智能体）**（合并 `04ef40f`，随 APK v4.10.0 上线；DECISIONS §15）。
  - A 步（电脑端）：`36ec103` `runSubagent` 子智能体运行器（调查员与写手共用嵌套循环）/
    `7fd3326` 写手子智能体（`src/main/agent/writer.ts`：`write_chapter_draft` 收任务简报 60–4000 字、
    `submit_draft` 分段交稿、自检有 major 退回同一写手最多 2 次、`revise_draft`、`finish` 结构化回执带
    evidence 校验；回给主智能体不含全文；新增 `read_last_draft`）/ `d0fdd42` `revise_chapter` 三条路径
    （`edits` 直改 → `brief` 整章重写派写手 → 只给 `instruction` 兜底 `genRevisePlan`）/
    `69823d3` 桩按身份行路由（`WRITER_QUEUE` / `RESEARCH_QUEUE` 独立队列）+ 新增
    `scripts/smoke-writer-subagent.mjs`（自带桩端口 3976，66 项断言）/ `e1e2a6e` docs + TOOL_LABEL /
    `6f32d8b` 冒烟计时器清理。
  - B 步（手机端）：`57fb30b` `commit_chapter` 的 quickActions 放回 `properties`（自 b1b3a48 起写在
    properties 外、真实模型看不到、建议钮一直出不来）/ `aba319a` 写手每个工具调用落工具卡（带累计字数），
    派写手动笔前上墙、交回落「写手交稿」卡，进度落 `job.payload.progress` / `73a7202` 派写手卡露简报
    前 120 字、时间轴底部「写手已写 N 字」进度条（断线与重开以服务端为准）/ `08b92b2` 工具卡命中区域
    ≥40px / `7bf4a24`、`99dc358` 冒烟断言 + AGENTS.md（踩坑 19：模型只看工具的 data；踩坑 20：工具入参
    必须在 input_schema.properties）。
  - 口径不变项：正文不进聊天流；不新增确认步骤；计划模式闸门、聊天无写章权限、审读 / 审计 / 诊断 /
    记忆整理照旧。
- **真实 DeepSeek 试写结论**（上线前在临时数据目录、端口 3988 验证）：主智能体写任务简报 → 派写手 →
  写手自查上下文 / 配置 / 范文 → 一次交稿 1980 字 → 自检通过 → 回执 → 入书 → 沉淀；未被退回，链路成立。
- **远端旧分支清理**：已合并的旧分支删了 11 条（chore/hygiene、docs/agents-v2、feat/agent-harness、
  feat/home-nav、feat/memory-stage1、feat/mobile-polish、fix/job-lifecycle、fix/mobile-input、
  fix/remove-glm、fix/smoke-cleanup、fix/tidy-docs）；还没删的见「主 checkout 关键事实 · 分支现状」。

### 更早（2026-11-25 ～ 11-27，每条只留结论，细节看 git 历史与 AGENTS.md）

- **APK 自更新故障修复**（v4.8.1，release `09b276a`）：现象是「新版已下载」却装到旧包、报
  `安装失败(-25) 无法降级安装`；根因 Capacitor `PluginCall.getLong` 只认 `Long`，JS 传来的 versionCode
  永远读成 0 → 落到固定文件名里的旧包。修复 `0b1da5b`（原生 `getData().opt` 自己转数值、下载写 `.part`
  并核对字节数与包内真实 versionCode）+ `9615fdd`（`versionCodeOf` 改用 int 形式）。详见 AGENTS.md 踩坑 17。
- **A 工程卫生 + 部署门禁** `chore/hygiene`（11-25，合并 65df5f2，APK v4.5.0）：清死代码与死依赖；
  biome 纳管 mobile+scripts；`npm test` 冒烟总入口；构建指纹进 health + deploy 加固。
- **B 后端 P1** `fix/job-lifecycle`（11-25，合并 09db98f；未出 APK）：LLM 重试读结构化状态码；
  启动接口入队即返回、可真正取消、队列先来后到、重启续跑、终态不被覆盖；`scripts/smoke-jobs.mjs`。
- **C 数据安全** `feat/data-safety`（11-25，合并 b8806c7，APK v4.6.0）：范文摘要不读全文；
  `save_character` 不覆盖活状态；分叉点保护（起点章不可删、`lines.fork_order`）；settings.json 原子写；
  每日备份 + 保留策略 + 手机端备份与恢复。
- **D 手机端打磨** `feat/mobile-polish` + `fix/mobile-input`（11-26，合并 6ffb2da + 7135079，APK v4.7.0）：
  时间轴（轻提示、失败卡可重试、较早的节点卡不退化成白话）；弹层返回键、连不上电脑端的提示、各处失败
  弹提示；阅读页与夜间模式对比度；输入框随内容增高贴底；工具卡中文名；错误翻译成作者看得懂的提示。
- **E 项目须知重写** `docs/agents-v2`（11-25，合并 c6aaa80）：AGENTS.md 只写 v2 现在仍成立的事实；
  新增 `docs/v2/HISTORY.md`（演进史）与 `docs/v1/LEGACY.md`（v1 归档）。
- **Q 全新克隆自检**（11-26，合并 5b6091a + 93b40cb）：从零 `npm ci` → `npm run verify` 全过 →
  按文档起服务一次成功。修掉冒烟临时目录泄漏（统一收尾 `scripts/temp-dir.mjs`，总入口前后比对
  Temp 下 `nm-*`）并补齐文档缺口。
- **部署漏洞修复**（11-26，7824e33，仅电脑端）：服务进程改为以启动时加载的 `dist/build-info.json`
  为准并如实上报，不再被同目录跑测试后的新构建骗过（此前 `deploy --if-stale` 被跳过 → 手机端新、
  电脑端旧）；新增 `smoke-build-info.mjs`。
- **F 首页重设计 + 底部导航 + 范文功能重做** `feat/home-nav`（11-26，合并 73304db，APK v4.8.0）：
  底部导航三项「写书 / 范文 / 设置」；写书页重设计；范文独立页 + 手机端选 txt 分片上传
  （UTF-8 / GB18030 解码）+ 阅读层（目录 / 搜索 / 进度 / 字号 / 绑定）；新增 `scripts/smoke-sample-upload.mjs`。

## 待用户真机验收（自动化测不了）

- 时间轴里的「派写手」卡与任务简报
- 「写手已写 N 字」进度条（含写到一半重开应用）
- 写手的工具卡（详情不带正文）
- 入书卡的建议钮（quickActions 修复后应出现）
- 范文页点「导入 txt」选一个手机里的 txt：文件选择器能打开、导入成功并显示字数章数
- 阅读层的实体返回键：面板打开时先关面板，再退回范文页
- 大文件（几 MB 的 txt）导入耗时与成功与否
- 应用内更新（装上 4.8.1 及以后才可靠）
- v4.7.0 打磨的旧项（板上没有验收记录，需要时再问用户）：返回键关闭弹层；输入框随内容增高、
  软键盘弹出后贴底；夜间模式（顶栏 / 目录 / 字号面板）；断网时写书页顶部的提示横幅

## 候选清单（未做，动手前先逐项重新核实证据）

- 长期记忆阶段二的已知局限与可后续补（都不阻塞使用；档案只是参考材料、全部带原句校验与「以正文为准」）：补问结果与主抽取
  只按原句逐字去重，措辞略异即近重复落库（一次 6 条里 4 条近重复）；别称会收「那人」这类泛称；别称逐称呼召回约一半、偶有记到
  别人头上；偷听者（没被直接告知的人）的姓名类已知召回不稳；人物表里的人正文只以描述性称呼出现（本名没出现）时不算出场、
  别称记不上；「身份」类事实无字面词（如「对方是账房先生」）不算姓名类；「……」拼接两句的原句核对不上；太碎的词被当成关键词；
  相关前情摘句每章只留一段。
- 冒烟卫生：`smoke-fork` / `smoke-http-patch` 没有 LLM 桩，后台抽取会向真实 DeepSeek 端点发一次无 key 的请求（认证失败后冷却）——
  应屏蔽后台抽取或指向桩。
- 长期记忆阶段三（巩固任务：定期对照原文复核纪要与设定、文风检查进审读）未开工，方案在 DECISIONS §14。
- 手机端展示事件时间线与人物已知清单（阶段二只做了数据层与注入，没有界面）。
- 线上观察项（阶段二上线后）：作者真实书稿（现有 7 章）回填的事件质量与耗时（抽查里每章 6–7 秒）；真实书稿的别称召回与
  已知清单质量、补问触发频率；真实任务简报下相关前情摘句是否贴切；聊天里导演是否愿意调 `search_project`（抽查里一种问法下它直接读章、没检索）。
- 聊天模式历史仍只取末 12 条
- 聊天模式（free）对模型幻觉出的写章类工具名没有清单拦截（只靠不下发；子智能体已有清单拦截）——
  待核实未知工具名时的行为
- 既有小命中区未加大：顶部现状胶囊 30.5px、「展开全文」16.5px
- `genStyleRefs` 只留一段范文（约 1200 字）、无冒烟覆盖
- 任务简报质量待观察（真实试写里简报重复了书名信息、写手一次交满 1980 字未分段）
- 线上观察项（v4.9.0 起，板上无复核记录）：合并梗概的实际质量与长度（目标 1500 字）；证据校验的
  真实退回率；聊天先查再答是否变慢；线上 chat 任务有无 failed（`reasoning_content` 回传）
- `9615fdd`：当前安卓编译环境解析不到 `longVersionCode`，原因未查明（已改用 int 形式绕过）
- `chapter_versions` 是死表（只有建表与删除、从不写入）
- `JobKind` 含 `'rewrite'` 但没有对应 runner
- 语义检索（`docs/v2/DECISIONS.md` G10）未做，代码里是 SQL 关键词检索
- 两个旧命名的快照文件（如 `backup-del-char-20261106.db`）不匹配清理正则，永不被清理（无害）
- `lib/tickerStore.ts` 的 `acts` 是只写状态（App.tsx 的 SSE 接线仍写入，全仓无读取方；
  `progress` 自 `73a7202` 起已由时间轴进度条读取）
- 手机端 WebView 对 POST 复用死连接的行为未验证（服务重启后首个请求可能落空）
- `docs/v2/DECISIONS.md` 两处与现行不一致：§7 导出 vs `4494bc2`、D4 vs `f011c1a`；
  计划模式、M7 全对话化、G3–G5 的决策未补记（§15 N1 已提到修订 G2 / G3）
- 托盘（systray）每次启动在 Temp 留约 14 个 `systray_temp_icon*` 文件（本机已 570 个）
- 旧板遗留、未排期：生产产物迁出 worktree（现寄生在 opencode worktree 路径）；supervisor 守护
- 旧板线索、未核实：server.log 出现过 2 次 `[llm] tool save_character 参数 JSON 解析失败…已丢弃片段`，
  该日志行仍在 `llmOpenai.ts`，是否复现未查
- 章节纪要里会出现正文没有的用词（2026-11-29 线上实锤：「灰袍」只在纪要里）——检索 search_project 与读章 read_chapter 因此看起来互相矛盾，已在 a985911 改为标明出处（以正文为准）；根治靠长期记忆阶段三的巩固任务对照原文复核纪要

## 明确不做

- 聊天时间轴「加载更早」（消息上限 200 条，约对应 60–100 章）
- 调研后决定不改：`purgeDraftBooks` 不加快照（草稿书按定义无用户发言）；子线删不到父线章（已有校验，非问题）

---

> **用途**：长任务的执行状态外置。会话被中断/达到限制后，任何新会话读此文件即可无损续做。
> **纪律**（写入 AGENTS.md 的约定）：
> 1. 长任务（多文件/多轮）**动手前**先把计划写到这里，再开工；
> 2. 每完成一步就更新勾选与「下一步」，不等任务全做完才写；
> 3. 新会话开始时若本文件有未完成任务，**先续做它**，不接新需求；
> 4. 任务完成（commit+push+部署）后清空回本模板。
