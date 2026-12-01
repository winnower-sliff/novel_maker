# 任务交接板

## 进行中：只读模式 + 暂停（2026-12-01 立项，2026-12-02 口径定稿）

- 依据（用户原话）：「新增只读模式，开启时禁止cud。设计上要融入或者重新设计写作ai智能体页面」；范围「我自己没有修改接口，所以只管智能体就行」；口径「默认「写作」、只读手动打开。按钮？什么按钮？我最多允许你加一个“只读”按钮。不要进行中切换，参考其他agent设计，只跟着用户发送，另外还要加上agent常见的暂停能力」
- 背景：2026-12-01「复查…完善一下」事故（追问误伤 → 导演自行逐章改 6 章 268 处）之后加过「聊天改稿须点名」闸，当晚误拒正常改稿，已于 2026-12-02 撤销上线（`8e124fb`）。只读模式 = 作者显式控制导演能不能改东西
- 开发线：分支 `feat/readonly-mode`（主会话开线，子代理实施；主会话负责验收、合并、出包）

### 规格
1. **模式**：默认「写作」；「只读」由作者手动打开，手机本地记住开关（zustand persist）；不按书存、不改表结构、不迁移
2. **界面**：只加**一个「只读」按钮**（输入区，开关态高亮可见）；不做双段切换胶囊、不加顶栏图标、不改配色。只读时输入框占位「随便问，不会改动任何内容」。**写作页的任务触发快捷入口（写下一章 / 审读 / 全书审计 等）全部删除**——作者原话「不需要这些快捷入口，全都委托给ai了」「这些快捷键全都删掉不需要这些功能，让ai想干嘛干嘛就行了」：只删手机页面上的入口与随之成为死代码的 query / mutation / 文案，服务端 `job:startWrite` 等通道保留（聊天里的 `propose_chapter` 与冒烟在用）；入书卡上模型给的「建议钮」是对话快捷回复、不是任务入口，保留
3. **模式随消息**：`job:startChat [bookId, text, readOnly?]` 等由消息发起的入口带 `readOnly`；已入队 / 在跑的任务按它开始时的模式跑完，运行中不响应开关变化
4. **只读任务的拦截（服务端强制）**：导演的全部写工具（`save_*` / `patch_*` / `delete_*` / 线操作 / `write_chapter_draft` / `commit_chapter` / `revise_chapter`）与意图工具（`propose_chapter` / `request_review` / `request_audit`）一律 `ok:false`，落一张「已拦截（只读模式）」工具卡，data 写「只读模式：不能改动任何内容。用文字给建议或示例，请作者切回「写作」后再发」；调查员本就只读，写手不会被派出；子智能体清单外的写调用同样拒。写作模式行为不变
5. **暂停 / 继续**：运行中的任务（write / revise / review / audit / chat）卡上加「暂停」（与「取消」并排）→ `job:pause [jobId]` → 导演把手头这一步做完就停（不打断落库中的工具调用；在下一个安全点停——一次模型响应结束或一个工具调用结束）→ 任务 `state='paused'`（`job:update` 推送）→ 同一位置变「继续」→ `job:resume [jobId]` → 从停下处接着跑（对话历史 / 已查资料 / 当前章草稿沿用，不从头来）。看门狗对 paused 不计时；重启后 paused 保持 paused；「取消」对 paused 也可用；paused 不占队列（后面的任务可以跑），resume 重新入队排在队尾
6. **契约**三处同步（`contract.ts` 通道 + `Api`、`handlers/` 的 `Pick<HandlerTable, …>` 与 `index.ts` 汇总、实现）；`labels.ts` 如有新工具名要补；SSE 沿用 `job:update` / `job:activity`
7. **冒烟**：新增 `scripts/smoke-readonly.mjs`（预期 26 套）——只读聊天里写工具与意图工具被拦且正文 / 卡 / 人物不变、写作模式不受影响、切开关不影响在跑任务、暂停后任务停在安全点并能继续完成、paused 不占队列、重启后仍 paused、取消 paused 任务
8. **手机端行为验证**：Playwright 手机视口 390×844 / 360×780（临时服务端口 ≥3990 + 本机桩）+ ollama-vision 审视截图；hooks 在所有 early return 之前；可点元素 ≥40px
9. **文档**：`AGENTS.md`（任务状态机加 paused、只读拦截、冒烟说明）、`DECISIONS.md` 新增一节（编号接着 §16 往后排）

### 铁律
不 deploy / apk / start / dev；不碰 3910 与生产数据目录；不读密钥；不做真实模型调用（验证只用本机桩）；不 force push；不改 `providers.ts` / `config.ts` / `Settings.tsx`；作者保留最终决定权；手机端只加两个控件（只读按钮、暂停 / 继续），其余不做大改

### 验证
门禁 + `rm -rf dist && npm test`（26 套）+ 前端构建与 Tailwind 哨兵 + Playwright 行为验证与截图

### 下一步
子代理完成 → 验收 → 主 checkout `git merge --no-ff feat/readonly-mode` → `npm run verify` → 真实模型确认 → `cd mobile-app && npm ci` → `npm run apk`（feat → minor，预期 v4.11.0）→ 推送分支与 tag → 核对 → HANDOFF 清回空闲 → 汇报

## 当前状态：空闲（2026-12-01）

- 智能体健壮性修复 + 长期记忆阶段三「巩固与风格」+ 收尾补丁 + 部署冒烟端口窗口防护**全部收线**：
  已合并、push、部署到电脑端（只改主进程，不出 APK）。现等用户新需求；「候选清单」均未排期，做之前先逐项重新核实证据。
- 生产现状（2026-12-01 核对）：电脑端 `/api/health` 自报 version 4.10.0 / `build.commit=6a2e3f3` / `build.sourceHash=1c3302d33a111de0`
  （PID 会变，不要写死，需要时查 health）；APK 更新源仍 **v4.10.0-202611272003**（versionCode 29929683）——v4.10.0 之后的改动
  全部只改电脑端、没出新包；tag 最新仍是 v4.10.0；冒烟 **25 套**（新增 `scripts/smoke-robustness.mjs`，服务 3958 / 桩 3959）；`SCHEMA_VERSION` 6。
  用户若仍停在 4.7.0，需用浏览器打开 `http://100.100.62.8:3910/api/mobile/apk?vc=29929683` 安装（见「待用户真机验收」）。
- 主分支提交链（first-parent，新→旧）：`6a2e3f3`（健壮性修复合并）← `72df7ac`（开线文档）← `1fa7576`（阶段三上线后清回空闲）←
  `d2e7f9c`（部署冒烟端口窗口防护）← `4e1ccd9`（阶段三收尾补丁合并）← `009caad` ← `c462aaa`（阶段三合并）← `c979d6a` ← `cf94885` ←
  `189708b`（阶段二补强三轮修正合并）← `5ed5102`（二轮修正合并）← `f6cdd02`（阶段二补强合并）← `ca09885` ← `5700572` ←
  `acd0996`（阶段二合并）← `9b20f10` ← `fe45121` ← `a985911`（检索与读章修复）← `60c01a7` ← `995d27c`（release v4.10.0）← `04ef40f`（写作链路合并）←
  `129cbe0` ← `0761189`（分叉修复合并）← `6c793d3` ← `81208ad` ← `71c5787` ← `dec5f7a`（release v4.9.0）← `0d80373`（长期记忆阶段一合并）← `7510691` ←
  `1b1e9c1`（移除 GLM 合并）← `b284032` ← `d6e9014` ← `db61e86` ← `154f026` ← `09b276a`（release v4.8.1）。

## 授权与规则

- **安全事项**（2026-11-30 一次脱敏脚本漏了嵌套的 `apiKeys`、DeepSeek 密钥在工具输出里明文出现过一次；2026-12-01 又一次抽查读过密钥）：
  已两次提醒用户到 DeepSeek 控制台轮换密钥并在 APP「设置」里填新的。之后任何真实模型抽查：密钥只允许由 node 脚本从生产 settings.json 取出后
  直接写进临时数据目录的 settings.json，任何输出 / 日志 / 汇报不得出现密钥、`apiKeys` 对象或整个 settings 对象；抽查脚本放
  `%LOCALAPPDATA%\Temp\opencode\`，**所有输出先经 `s.split(key).join('<KEY>')` 脱敏**，用完删整个临时目录
  （2026-12-01 健壮性验证照此办理：日志里密钥 0 次、目录已删）。
- 2026-11-29 用户原话「删。自己找活干」：已合并的开发分支（本地与远端）直接删、不必再问；没有新需求时自主找活干（按候选清单与 DECISIONS §14 推进），做完照常汇报。
- 2026-11-25 用户授权：「检查该项目并进行你觉得值得的优化，自己提需求自己改不要停」+
  「记得按你觉得值得的需求进行 git 管理」。该长跑已收线（见「已完成需求包」），现等用户新需求。
- 开发线纪律（lane-flow）：每个需求包 = 一个独立开发线：
  `worktree_create` → `session_move` → 从 `feat/v2-rebuild` 开 `feat/<名>`/`fix/<名>` → `npm ci`
  → 开发 → 门禁（typecheck+biome）+冒烟 → commit+push → 回**主 checkout**（本目录）
  `git merge --no-ff` → push → `worktree_remove` → **在主 checkout** 跑 `npm run deploy`（主进程有改动）
  / `npm run apk`（前端有改动）
- 单点小修（文档、一行改动）不开线，直接在主 checkout 提交。
- **手动起临时服务（行为抽查、真实模型抽查）一律用 3990 及以后的端口**：部署冒烟经 deploy 按 3979–3989 找「现有服务」，窗口里有别的服务就会被当成本 checkout 的
  生产服务（2026-12-01 实锤：抽查开在 3988，`npm run verify` 因此失败一次）；`smoke-deploy` 现在开跑前会点名被占的端口与 PID（`d2e7f9c`）。
- **子代理会撞「5 小时 / 每周每月使用上限」与偶发网络错误**：额度问题等重置后用**同一 sessionID** 发 follow-up 续做，网络错误直接 follow-up 重试；
  两者都先核磁盘现状（`git status -sb` / `git log --oneline`），不重做。

## 主 checkout 关键事实

- 主目录：`C:\Users\14270\.local\share\opencode\worktree\754ca1\v2-rebuild`（分支 feat/v2-rebuild）
- **生产 server 跑的就是主 checkout 的 `dist/main/index.js`**（deploy.mjs `cwd: root`）——
  **开发线里绝不 deploy / 绝不 build-apk**（会让生产寄生在待删的 worktree 上、且会打 tag 推版本）；
  开发线只靠冒烟脚本验证主进程改动。合并回主 checkout 后再 deploy。
- `npm run apk` = `build-apk.mjs`（v4.5 起两阶段）：先 `deploy.mjs --if-stale` 确保生产 server
  是当前源码的构建 → 出包 → **全部成功才**提交 `chore(release): vX` + 打 tag（失败回滚版本号）。
- 冒烟回归全集：`npm test`（=build+`scripts/smoke-all.mjs`，25 套串行）；`npm run verify`
  = typecheck+lint+test，即完整门禁。输出很长——后台跑+重定向到文件+只看尾部。
- 2026-12-01 基线：最近一次出包提交仍是 `995d27c`（`chore(release): v4.10.0`，tag v4.10.0 已推送；其后的 a985911、acd0996、阶段二补强 f6cdd02…189708b、
  阶段三 fc0053b…c462aaa、收尾补丁 89b5ba6…4e1ccd9、d2e7f9c、健壮性修复 9233326…6df56f8 只改主进程、不出包），与 origin 同步；
  生产 health `build.commit=6a2e3f3`、`build.sourceHash=1c3302d33a111de0`，与 `node scripts/build-info.mjs --print` 一致（生产不落后）；
  手机端更新源 APK v4.10.0-202611272003（versionCode 29929683；含移除 GLM + 长期记忆阶段一 +
  写作链路简化；此前的 v4.8.0 含首页重设计 + 底部导航 + 范文功能重做）。
  `SCHEMA_VERSION` 现为 6（2026-12-01 健壮性修复迁移 5→6：`chapter_versions.title` / `summary`；阶段三 4→5 的升级前快照 `backup-pre-migrate-20261201-120808.db` 已确认存在）。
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
- 分支现状（2026-12-01 核对）：`git worktree list` = 本目录 + `robust`（fix/agent-robustness @ 6df56f8，已合并进 6a2e3f3，
  本地分支与 `origin/fix/agent-robustness` 都还在，按授权可直接 `worktree_remove` + 删分支）+ `E:\MyProject\novel_maker` 的 main；
  本地只剩 `feat/v2-rebuild` / `fix/agent-robustness` 与 `main`，远端只剩 `origin/feat/v2-rebuild` / `origin/fix/agent-robustness` 与 `origin/main`。
- 上下文纪律：大文件分段读、读完即压缩；冒烟输出绝不直接进上下文。

## 开线坑（2026-11-25 实锤）

- `worktree_create` 默认从 **main（v1）** 拉新 worktree，不是 feat/v2-rebuild！开线后必须
  `git switch -c <branch> && git reset --hard feat/v2-rebuild`（或先 reset 再开分支）。
- 新 worktree 无 node_modules，`npm ci` 很快（2026-11-25 实测约 6s）；mobile-app/node_modules 仅 build-apk 需要。

## 已完成需求包（均已合并进 feat/v2-rebuild 并 push；每条只留结论与关键提交，细节看 git 历史与 AGENTS.md）

### 2026-12-01 这一轮（只改主进程，电脑端已部署、不出 APK）

- **智能体健壮性修复**（合并 `6a2e3f3`，分支 fix/agent-robustness，开发线 `robust`；DECISIONS §16 R1–R8，C3 标注由 R1 修订）。
  起因：2026-12-01 21:04 的聊天任务「复查一下前几章的写作风格，完善一下」出完报告后被「光说不练」追问规则误伤，模型自行逐章 `revise_chapter` 改了 6 章 268 处
  （清掉全部第三人称代词），作者 21:14 的真实决定（少量代词允许、只清「这xxx / 那xxx」）排在队列里没被读到，改前正文没有留底。
  9 个提交：`9233326` fix(agent) `promiseToAct` 追问排除（引号内 / 问句 / 比如 / 否定 / 等作者拍板的报告；抗议后不再追第二次）+ `authorAskedRevision` 点名闸 /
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
  fix/agent-robustness 还在（见「主 checkout 关键事实」分支现状）。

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

## 待用户真机验收（自动化测不了；2026-12-01 两轮都无新界面，只看行为）

- **健壮性修复（2026-12-01 晚上线）**：聊天里没点名要改稿时，时间轴出现一张「没改」的 `revise_chapter` 工具卡（详情「作者本轮没有要求改稿…」），模型回建议并等点名；
  点名（「把…改成…」「删掉…」）后照常改；复查类报告后不再被追问到自己动手改章。
- **待用户表态**：「聊天里随口让它审计不做巩固」（手动「跑一次全书审计」才做巩固）的口径是否合适。
- **阶段三 / 收尾补丁（2026-12-01 中午上线）**：下次写章时若导演没定章题，时间轴卡面显示「第 N 章」、入书卡章题是写手拟的；
  写到第 8 章自动审计（或手机「跑一次全书审计」）报告末尾有【巩固】段。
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

## 线上观察项（上线后留意，尚未证实是问题）

- **健壮性修复（2026-12-01 上线）**：点名判定的误拒（无祈使词的间接要求会被拒，作者需换说法，如「删掉」；真实模型下被拒 2 次后模型改成给建议、要作者说「删」）与漏放；
  别称白名单的召回（会不会把真称呼也滤掉）；「复查…完善一下」这类含祈使词的要求仍允许改稿（靠留底可恢复）；取消路径的去抖刷新只在冒烟覆盖了失败路径；
  真实模型下的点名判定表现（2026-12-01 深夜抽查：不点名 → 0 张改稿卡；祈使词点名 → 放行且留底可逐字恢复；无祈使词 → 拒）；
  「要的话我这就改配置」这类**条件承诺**不在追问排除规则里，报告末尾带这句仍会被追问一次（模型回问句后收尾、没动手，多花约 10 秒）。
- **阶段三 / 收尾补丁（2026-12-01 上线）**：纪要校对的指认通过率低（模型给的替换说法常不是逐字抄的，m3c 一章 11 处 + 另一章 7 处没过核对）；巩固提炼新卡的依据原句
  通过率低（m3b 1 成 1 败，m3c 4 张全没过）；文风要点偶有因原句核对被丢；已知清单里有低价值条目（「周衡得知：对方是沈老板」）；第一轮抽查出现过一次「写章任务 done
  但没入书」，后两轮没复现、原因不明；取消中途的巩固、分叉线上的巩固没测；自指过滤器没被真实模型触发过（靠冒烟保证）。
- **生产库现状**：`archive_marks` 还没有行——现有 7 章的事件回填与纪要校对会在下次进入书的写作页后自动在后台补做（事件每轮至多 60 章、校对每轮至多 20 章）；
  文风画像在首次巩固时生成（《菲林的异世界后宫录》只有 1 章，不足 2 章不画像）；升级前快照 `backup-pre-migrate-20261201-120808.db` 已确认存在。
- **阶段二上线后（2026-11-29 / 11-30）**：作者真实书稿（现有 7 章）回填的事件质量与耗时（抽查里每章 6–7 秒）；真实书稿的别称召回与已知清单质量、补问触发频率；
  真实任务简报下相关前情摘句是否贴切；聊天里导演是否愿意调 `search_project`（抽查里一种问法下它直接读章、没检索）。
- **v4.9.0 起**（板上无复核记录）：合并梗概的实际质量与长度（目标 1500 字）；证据校验的真实退回率；聊天先查再答是否变慢；线上 chat 任务有无 failed（`reasoning_content` 回传）。

## 候选清单（未做，动手前先逐项重新核实证据）

- **健壮性修复相关新候选**：手机端展示章节旧版与恢复入口（目前只有契约通道 `chapter:listVersions` / `chapter:restoreVersion`，没有界面）；
  追问排除规则补「条件承诺」形态（「要的话 / 如果你要，我这就改」，真实模型实锤仍被追问一次）。
- **2026-12-01 晚被改的 6 章（第 2–7 章，268 处）是否从中午备份单独取回**（`backup-daily-20261201-111335.db.gz` / `backup-pre-migrate-20261201-120808.db`）——
  **动正式数据，等用户点头**。
- **阶段三相关新候选**：巩固提炼新卡的依据原句也用 `evidenceFallback` 兜底；纪要校对提示更强调「替换说法必须逐字摘自正文」；文风要点原句核对也加兜底；
  手机端展示事件时间线 / 人物已知清单 / 旧纪要留痕（阶段二、三只做了数据层与注入，没有界面）。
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
- `lib/tickerStore.ts` 的 `acts` 是只写状态（App.tsx 的 SSE 接线仍写入，全仓无读取方；
  `progress` 自 `73a7202` 起已由时间轴进度条读取）
- 手机端 WebView 对 POST 复用死连接的行为未验证（服务重启后首个请求可能落空）
- `docs/v2/DECISIONS.md` 两处与现行不一致：§7 导出 vs `4494bc2`、D4 vs `f011c1a`；
  计划模式、M7 全对话化、G3–G5 的决策未补记（§15 N1 已提到修订 G2 / G3）
- 托盘（systray）每次启动在 Temp 留约 14 个 `systray_temp_icon*` 文件（本机已 570 个）
- 旧板遗留、未排期：生产产物迁出 worktree（现寄生在 opencode worktree 路径）；supervisor 守护
- 旧板线索、未核实：server.log 出现过 2 次 `[llm] tool save_character 参数 JSON 解析失败…已丢弃片段`
  （`8b59881` 起改为先修再执行并记明原因），修复后是否复现未查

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
