# 任务交接板

## 进行中：智能体健壮性修复（2026-12-01 开线，源自生产日志排查）

- 依据：用户原话「检查最近的智能体log，发现问题，解决问题」。读生产 `server.log` 与任务时间轴后发现下列问题，按优先级修；全部只改主进程 → 不出 APK。
- 开发线：分支 `fix/agent-robustness`（新 worktree；general 子代理实施，主会话验收、合并、部署）。手动临时服务一律用 **3990 及以后**的端口。

### 事故回放（线上实锤，修之前先读懂）
- chat 任务里作者问「复查一下前几章的写作风格，完善一下」。模型出了 769 字复查报告（等作者拍板）→ 被「光说不练」追问（`ACT_NOW_RE` 误伤报告）→ 模型自述「作者没有回复新的指令。系统提示我口头承诺要执行操作但没调用工具」→ **自行逐章 `revise_chapter`，按「清掉全部第三人称代词」改了 6 章共 268 处**；作者 21:14 发来的真实决定（少量代词允许、只清「这xxx / 那xxx」）因全局串行队列排在后面没被读到。`revise_chapter` 不留档，改前正文无法从应用数据恢复。
- 同一任务里 `finish`（约 5000 字符）连续 3 次「参数 JSON 解析失败」、`revise_chapter` 一次「参数 JSON 被截断」——思考开着时 reasoning + 长参数吃满 16384 的输出预算；循环只会回「请重发完整参数」，每次白耗 80–90 秒。调查员（`spawn_subagent`）回执也只有 81 / 1356 字符，疑似同理。
- 误触「bba」→ 模型回问句 → 被追问两次（模型抗议「上一条是问句」仍被追）→ 一个误触耗 10.7 分钟。
- 写第 7 章：写手 5 段交稿 + 2 次读 + 2 次自检退回 → `revise_draft` 后模型又发空段 `submit_draft`（「这一段是空的」白费一轮）→ 跑满 12 轮。
- 别称滥记：菲林→年轻外乡人 / 外乡人 / 铜级 / 老手，梅露→淡青的 / 小东西 / 那团淡青 / 胶体，伊莉丝→圣女 / 这女人。
- 同一章反复重抽（第 7 章 ≥5 次，每次连带校对 + 梗概合并）：改稿任务里每次 `revise_chapter` 成功都立即整章重抽，没有去抖。
- `server.log` 每行没有时间戳，诊断全靠任务表的时间。

### 修复清单（按序提交，每个提交可独立编译）
1. `fix(agent): 「光说不练」追问不再误伤问句与报告，聊天里改稿须作者本轮点名`
   - `loop.ts`：`ACT_NOW_RE` 命中后加排除——命中片段在引号 / 书名号内；所在句是问句（含「要不要 / 是否 / 需要…吗 / 还是」或以问号结尾）；所在句前有「比如 / 例如 / 譬如 / 像」；回复是等作者拍板的报告（含「请你…决定 / 拍板 / 选 / 确认」或以 结论 / 复查 / 建议 / 报告 开头）。模型被追问后回「没有承诺 / 上一条是问句」类抗议不再追第二次。free（聊天）模式的追问提示改为「若确实有待执行的承诺请直接调用工具，否则用一句话等作者确认」，不得暗示可以去改稿。
   - **聊天里的 `revise_chapter` 加「作者本轮点名」闸**：free 模式下，作者本轮消息（job 的 question + 本任务里最近一条 user 文本）不含 改 / 替换 / 删 / 清 / 调整 / 重写 / 修 / 换 / 去掉 / 去除 / 统一 这类祈使词时，`revise_chapter` 返回 `ok:false`「作者本轮没有要求改稿，先给出建议与示例，等作者点名再改」（写进 data）。这不是新增确认步骤，只是拒掉没被要求的改稿；chapter 模式不受影响。
   - 冒烟：误触「bba」的问句不被追问；报告类回复不触发追问；聊天里作者没点名时 `revise_chapter` 被拒、点名后照常。
2. `feat(chapter): 改稿留底——旧版写进 chapter_versions，可列出与恢复`
   - `revise_chapter` 三条路径与 `job:startRevise` 在替换旧版前，把旧正文（含 title / summary）写进 `chapter_versions`（先看该表现有列；缺列就增量迁移，`SCHEMA_VERSION` 5→6，老库升级前自动快照；每章保留最近 30 版）；reason 记任务 kind 与 jobId。
   - 新增契约通道 `chapter:listVersions [chapterId]` 与 `chapter:restoreVersion [versionId]`（恢复 = 再做一次留底后的替换，同样触发纪要重写 / 档案重抽 / 索引刷新；三处同步：`contract.ts` 通道表 + `Api`、`handlers/` 的 `Pick<HandlerTable,…>`、handler 本体）。手机端界面留候选，本步不做。
   - 冒烟：改稿后能列出旧版、恢复后正文逐字等于旧版。
3. `fix(llm): 工具参数解析失败先修复并记明原因，截断不再无限重发`
   - `llmOpenai.ts`：`JSON.parse` 失败先尝试修复（字符串内裸控制字符转义；内层未转义双引号按「后面不是 , : } ] 的引号」降级为中文引号），修复成功按正常输入处理并记日志；仍失败时日志记 stopReason + `JSON.parse` 报错（带位置）+ 片段首尾 80 字。
   - `loop.ts`：工具调用 `inputError==='truncated'` → 计入 `truncNudges`（下一轮 maxTokens 翻倍），提示改为「输出被截断（思考过长）：精简思考、直接输出工具调用；参数太长就拆成多次调用」；同一工具连续 2 次截断后不再原样重发，要求拆分。
   - `finish` 被截断时宽松恢复：从片段里取出已完整的 `text` 前缀当最终回答、末尾注明「（回复被截断）」，结束任务不再追问；调查员的 `finish.message` 同理。
4. `fix(writer): 改稿后自动复检，写手不再耗尽轮数`
   - `writer.ts`：`revise_draft` 成功且当前有待复检的自检退回 → 自动复检，通过就在 data 里说「复检通过，可以 finish」，没通过照旧说明问题；`submit_draft` 空段而已有草稿 → 直接复检，不再回「这一段是空的」；写手 `maxTurns` 12 → 16。
5. `fix(memory): 别称只记像称呼的，泛指描述不记并留痕`
   - `archive.ts`：别称加过滤——排除泛指描述与指示代词（含 这 / 那 / 某 / 年轻 / 之类 / 的 / 团 / 球 / 团子 / 东西 / 女人 / 男人，或「老」「小」不是「老 X」「小 X」称呼的），要求含本名的字或是头衔称谓类（含 姐 / 哥 / 兄 / 爷 / 太太 / 先生 / 大人 / 探长 / 老板 / 圣女 等）；不满足的不记并留痕。已有脏别称做一次性清理：启动迁移时按同一规则过滤 `characters.aliases`，只删不像称呼的。
6. `perf(memory): 同一任务里的多次改稿只在结束时各重抽一次`
   - `jobs.ts`：改稿 / 聊天任务里 `revise_chapter` 成功后不再立即整章重抽，改为任务结束时对改过的章各重抽一次（去抖）；纪要重写与梗概合同理。
7. `feat(log): server.log 每行加时间戳`
8. `fix(memory): 纪要校对的替换说法取正文里最短够用的片段`（校对提示加一句，不要整句照搬）
9. `docs(agent): 项目须知对齐健壮性修复`

### 铁律
- 开发线里绝不 `deploy` / `apk` / `start` / `dev`；不碰 3910 与生产数据目录；不读生产密钥；不做真实模型调用；不 force push；不改 `docs/v2/HANDOFF.md`、`src/shared/providers.ts`、`src/main/config.ts`、`mobile/src/pages/Settings.tsx`。
- 口径不变：正文不进聊天流；不新增确认步骤；作者保留最终决定权；作者点名要改的稿照常改（只是没人要求时不动手）。
- 代码纪律：相对 import 带 `.js`；两套 tsconfig `strict` + `noUncheckedIndexedAccess` + `erasableSyntaxOnly`；工具入参必须在 `input_schema.properties`（踩坑 20）；模型只看工具的 `data`（踩坑 19）；改表列同步 `forkLine` 的 `COPY_COLUMNS`（踩坑 4）；带超时的等待要 `clearTimeout`（踩坑 23）；LLM 桩是队列式的，改提示步数 / 增减工具调用轮要同步三个桩。
- 验证：门禁 + `rm -rf dist && npm test`（24 套全过）+ 临时目录 3990+ 端口的行为抽查（至少：聊天里没点名时 `revise_chapter` 被拒；改稿后能列出旧版并恢复；`finish` 被截断能收尾）；按 PID 收进程、删临时目录。

- 下一步：子代理完成 → 主会话裁决与验收 → 合并 → `npm run verify` → 查生产 active → `npm run deploy` → 核对 → 清回空闲。


## 当前状态：空闲（2026-12-01）

- 长期记忆阶段三「巩固与风格」+ 收尾补丁（章题占位 / 原句兜底 / 自指所知）+ 部署冒烟端口窗口防护**全部收线**：
  已合并、push、部署到电脑端（只改主进程，不出 APK）。现等用户新需求；「候选清单」均未排期，做之前先逐项重新核实证据。
- 生产现状（2026-12-01 核对）：电脑端 `/api/health` 自报 version 4.10.0 / `build.commit=d2e7f9c` / `build.sourceHash=d5b8c6114c85b683`
  （PID 会变，不要写死，需要时查 health）；APK 更新源 **v4.10.0-202611272003**（versionCode 29929683，4325511 字节）——v4.10.0 之后的改动
  全部只改电脑端、没出新包；tag 最新仍是 v4.10.0；冒烟 24 套（新增 `scripts/smoke-memory-consolidate.mjs`，桩端口 3972）；`SCHEMA_VERSION` 5。
  用户若仍停在 4.7.0，需用浏览器打开 `http://100.100.62.8:3910/api/mobile/apk?vc=29929683` 安装（见「待用户真机验收」）。
- 发布提交链（新→旧，first-parent）：`d2e7f9c`（部署冒烟端口窗口防护）← `4e1ccd9`（阶段三收尾补丁合并）← `009caad` ← `c462aaa`（阶段三合并）←
  `c979d6a` ← `cf94885` ← `189708b`（阶段二补强三轮修正合并）← `5ed5102`（二轮修正合并）← `f6cdd02`（阶段二补强合并）← `ca09885` ← `5700572` ←
  `acd0996`（阶段二合并）← `9b20f10` ← `fe45121` ← `a985911`（检索与读章修复）← `60c01a7` ← `995d27c`（release v4.10.0）← `04ef40f`（写作链路合并）←
  `129cbe0` ← `0761189`（分叉修复合并）← `6c793d3` ← `81208ad` ← `71c5787` ← `dec5f7a`（release v4.9.0）← `0d80373`（长期记忆阶段一合并）← `7510691` ←
  `1b1e9c1`（移除 GLM 合并）← `b284032` ← `d6e9014` ← `db61e86` ← `154f026` ← `09b276a`（release v4.8.1）。

## 授权与规则

- **安全事项**（2026-11-30 一次脱敏脚本漏了嵌套的 `apiKeys`、DeepSeek 密钥在工具输出里明文出现过一次；2026-12-01 又一次抽查读过密钥）：
  已两次提醒用户到 DeepSeek 控制台轮换密钥并在 APP「设置」里填新的。之后任何真实模型抽查：密钥只允许由 node 脚本从生产 settings.json 取出后
  直接写进临时数据目录的 settings.json，任何输出 / 日志 / 汇报不得出现密钥、`apiKeys` 对象或整个 settings 对象；抽查脚本放
  `%LOCALAPPDATA%\Temp\opencode\`，输出一律把密钥替换成 `<KEY>`。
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
- 冒烟回归全集：`npm test`（=build+`scripts/smoke-all.mjs`，24 套串行）；`npm run verify`
  = typecheck+lint+test，即完整门禁。输出很长——后台跑+重定向到文件+只看尾部。
- 2026-12-01 基线：最近一次出包提交仍是 `995d27c`（`chore(release): v4.10.0`，tag v4.10.0 已推送；其后的 a985911、acd0996、阶段二补强 f6cdd02…189708b、
  阶段三 fc0053b…c462aaa、收尾补丁 89b5ba6…4e1ccd9、d2e7f9c 只改主进程、不出包），与 origin 同步；生产 health `build.commit=d2e7f9c`、
  `build.sourceHash=d5b8c6114c85b683`，与 `node scripts/build-info.mjs --print` 一致（生产不落后）；
  手机端更新源 APK v4.10.0-202611272003（versionCode 29929683；含移除 GLM + 长期记忆阶段一 +
  写作链路简化；此前的 v4.8.0 含首页重设计 + 底部导航 + 范文功能重做）。
  `SCHEMA_VERSION` 现为 5（2026-12-01 阶段三迁移，升级前快照 `backup-pre-migrate-20261201-120808.db` 已确认存在）。
- **判断生产是否落后：比对 `/api/health` 的 `build.sourceHash` 与
  `node scripts/build-info.mjs --print`**（`npm run apk` 会自动 deploy，有任务在跑时拒绝重启）。
- **在主 checkout 跑过 `npm test` / `npm run verify` 之后要记得部署**：两者都会重新 build、改写
  `dist/`，而生产进程仍是旧的那一个（7824e33 起 health 如实上报本进程加载的构建，
  `deploy --if-stale` 不会再被骗过）。
- **只改主进程的提交不出 APK**（内容相同的包只会白白打断用户安装）；手机端有改动才 `npm run apk`。
- **手动起临时服务（行为抽查、真实模型抽查）用 3990 及以后的端口**：部署冒烟经 deploy 按 3979–3989 找「现有服务」，窗口里有别的服务就会被当成本 checkout 的
  生产服务（2026-12-01 实锤：抽查开在 3988，`npm run verify` 因此失败一次）；`smoke-deploy` 现在开跑前会点名被占的端口与 PID（`d2e7f9c`）。
- LLM 桩按 system 身份行把写作子智能体 / 调查员的调用路由到**独立队列**（`WRITER_QUEUE` /
  `RESEARCH_QUEUE`，不吃主队列）——改 prompt 步数或增减工具调用轮都要同步改队列；
  详见 AGENTS.md「冒烟」一节。
- 拆提交后逐个中间提交验门禁的手法：`git worktree add --detach <tmp> <sha>` + `npm ci` + tsc 两套
  + biome；按依赖顺序提交（库层 → 调用层），强耦合的重构（如 jobs.ts+store.ts+loop.ts）合成一个提交。
- 子代理会撞「5 小时 / 每周每月使用上限」与偶发网络错误：额度问题等重置后用**同一 sessionID** 发
  follow-up 续做，网络错误直接 follow-up 重试；两者都先核磁盘现状（`git status -sb` /
  `git log --oneline`），不重做。
- 分支现状（2026-12-01 核对）：开发线 worktree 已全部移除（`git worktree list` 只剩本目录与
  `E:\MyProject\novel_maker` 的 main）；本地只剩 `feat/v2-rebuild` 与 `main`，远端只剩 `origin/feat/v2-rebuild`
  与 `origin/main`（feat/memory-stage2-hardening、feat/memory-stage3、fix/memory-followups 本地与远端都已删）。
- 上下文纪律：大文件分段读、读完即压缩；冒烟输出绝不直接进上下文。

## 开线坑（2026-11-25 实锤）

- `worktree_create` 默认从 **main（v1）** 拉新 worktree，不是 feat/v2-rebuild！开线后必须
  `git switch -c <branch> && git reset --hard feat/v2-rebuild`（或先 reset 再开分支）。
- 新 worktree 无 node_modules，`npm ci` 很快（2026-11-25 实测约 6s）；mobile-app/node_modules 仅 build-apk 需要。

## 已完成需求包（均已合并进 feat/v2-rebuild 并 push；每条只留结论与关键提交，细节看 git 历史与 AGENTS.md）

### 2026-12-01 这一轮（只改主进程，电脑端已部署、不出 APK）

- **长期记忆阶段三「巩固与风格」**（合并 `c462aaa`，分支 feat/memory-stage3，开发线 memory4 已删；DECISIONS §14 M7）。分支提交：`fc0053b` 增量迁移
  （SCHEMA 4→5：`archive_marks.summary_hash` / `summary_prev`、`books.style_profile`）/ `5479134` 纪要校对 / `921f2c8` 巩固任务 / `f222d0d` 梗概整份重建 /
  `c58ebff` 文风画像 / `bad266b` 审读风格一节 / `54913cd` 校对中换库整轮作罢、计时器用完即清 / `239a419` 新增 `smoke-memory-consolidate` + 三个桩加旁路 / `0ae7f33` docs。
  落地：`director/consolidate.ts` 纪要校对（对照本章正文，模型只指认「纪要里哪一截 → 正文里的哪种说法 + 依据原句」，服务端用 `evidence.ts` 规则逐条核对后才机械替换，
  不整段重写、正文不动、旧纪要留痕）与巩固任务（挂在审计上：复核设定 / 人物 / 伏笔只建议，提炼新卡带原句至多 5 张，整份重建前情梗概，刷新文风画像；任一步失败只记日志、
  报告写明「没做成」）；`director/styleProfile.ts` 文风画像（确定性统计 + 模型要点带原句，附在写手提示的作者设置之后）；审读报告加「风格」一节（只建议不改稿）。
  口径裁决八项：纪要改法 = 机械替换不整段重写；旧纪要留痕只在数据库与日志、手机看不到；手动审计也做巩固，聊天里触发的审计（`actions.audit`）只出文本报告
  不做巩固（**用户尚未就此表态，可随时改**）；梗概重建比旧的短一半以上算不合格、保留旧的；重建前最多等后台校对 45 秒；短句 = 10 字以内、人称按旁白代词比且
  少于 20 次不下结论；口癖门槛分常见叙事口癖词 / 场景词、作者正向词不算；聊天模式审读返回的文字也带风格几条。
- **阶段三收尾补丁**（合并 `4e1ccd9`，分支 fix/memory-followups，开发线 memory4 已删）：`89b5ba6` 章题占位话术（`isPlaceholderTitle`：真实模型把「未定，由写手拟题」
  当 title 传进 `write_chapter_draft`、两章章题都落了这句占位话；现在导演没定章题时卡面按「第 N 章」称呼、写手在回执 `finish.title` 里拟 2–12 字章题、
  `commit_chapter {title}` 可改定）/ `b819449` 事件原句兜底（`evidenceFallback`：原句对不上正文时取 ≥12 字的最长逐字片段救回）/
  `2493f64` 自指「得知」不记并留痕（`pointsToSelf`，如「周衡得知：对方是周探长」）/ `08b758e` docs /
  `a15bf17` `parseAliases` 提前到 `parseEvents` 之前（本章首报的别称也拦同章自指）。
  口径裁决七项：占位词前允许「章题 / 标题 / 本章的」前缀；导演真章题也去书名号；写手 title 的「第三章 暗门」自动去序号取「暗门」；救回片段两头标点 / 换行修掉；
  导演没传 title 而入书为「未命名」时 data 多一句提醒；`parseAliases` 提前；冒烟新段插在冷却段之前。
- **部署冒烟端口窗口防护**（`d2e7f9c`）：见「主 checkout 关键事实」。
- **真实 DeepSeek 抽查结论**（三轮，临时数据目录 + 独立端口，密钥只写进临时 settings.json、输出脱敏、用完即删）：阶段三各环节在真实模型上成立——纪要校对能改正
  纪要里正文没有的说法（如「已故恋人许原」→「许原」、章末场景描述换成正文原句）；巩固报告含【巩固】段、梗概整份重建（约 1000 字）、画像合理（句长 / 对白占比 /
  人称 + 带原句的要点）；审读「风格」节能正确指出超目标字数 29%；收尾补丁后两章章题为写手拟的《雾中来信》《拆信》，14 条事件 0 丢（1 条靠 13 字兜底救回）。
  没成立 / 待观察的见「线上观察项」。

### 2026-11-29 ～ 11-30（长期记忆阶段二）

- **长期记忆阶段二「全书档案」**（合并 `acd0996`，2026-11-29；DECISIONS §14 M6）：新表 `events`（挂章节 id）/ `character_knowledge`（挂人物，每人 ≤30 条）/
  `archive_marks`（正文指纹，防重复调模型），SCHEMA 2→3；每章入书后 utility 槽抽 3–10 条事件（原句逐字核对、丢弃逐条留痕）、「谁因此得知了什么」进已知清单；
  `search_project` 改 `Intl.Segmenter` 分词 + FTS5（没有 FTS5 退回 LIKE + 内存打分），命中带本线「第 N 章」/ 出处 / 摘句；写作简报加「相关前情」（≤1500 字，带章号）。
  新增 `scripts/smoke-memory-archive.mjs`。
- **长期记忆阶段二补强**（合并 `f6cdd02` → `5ed5102` → `189708b`，2026-11-30；分支 feat/memory-stage2-hardening 已删）：人物别称 `characters.aliases`
  （SCHEMA 3→4，只增不删、分叉随副本走、`forkLine` 的 COPY_COLUMNS 已同步）；别称三处接入（写作简报与相关前情按全部称呼认人、`search.pickRelated`、
  `searchProject` 按人名查连同别称展开并标注称呼——`aliasExpansion` / `termAt` 先遮掉更长的称呼）；`get_character` / `list_characters` /
  `patch_character_state` 认别称，撞名时拒绝列候选人（`byCallName`）；已知清单必答 + 补问最多一次（身份行「你是人物所知记录员」，三种触发：整章 0 条且出场 ≥2 人 /
  有「得知」随被丢事件丢失 / 正文有报名字迹象而已知无姓名类事实）；称呼必答。口径裁决与三轮真实模型抽查的结论已全部写进 AGENTS.md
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
  fix/job-lifecycle、fix/mobile-input、fix/remove-glm、fix/smoke-cleanup、fix/tidy-docs）+ 之后收线的 feat/memory-stage2-hardening、feat/memory-stage3、fix/memory-followups。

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

## 待用户真机验收（自动化测不了；2026-12-01 这轮无新界面，只看行为）

- **新**：下次写章时若导演没定章题，时间轴卡面显示「第 N 章」、入书卡章题是写手拟的
- **新**：写到第 8 章自动审计（或手机「跑一次全书审计」）报告末尾有【巩固】段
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

- **阶段三 / 收尾补丁（2026-12-01 上线）**：纪要校对的指认通过率低（模型给的替换说法常不是逐字抄的，m3c 一章 11 处 + 另一章 7 处没过核对）；巩固提炼新卡的依据原句
  通过率低（m3b 1 成 1 败，m3c 4 张全没过）；文风要点偶有因原句核对被丢；已知清单里有低价值条目（「周衡得知：对方是沈老板」）；第一轮抽查出现过一次「写章任务 done
  但没入书」，后两轮没复现、原因不明；取消中途的巩固、分叉线上的巩固没测；自指过滤器没被真实模型触发过（靠冒烟保证）。
- **生产库现状**：`archive_marks` 还没有行——现有 7 章的事件回填与纪要校对会在下次进入书的写作页后自动在后台补做（事件每轮至多 60 章、校对每轮至多 20 章）；
  文风画像在首次巩固时生成（《菲林的异世界后宫录》只有 1 章，不足 2 章不画像）；升级前快照 `backup-pre-migrate-20261201-120808.db` 已确认存在。
- **阶段二上线后（2026-11-29 / 11-30）**：作者真实书稿（现有 7 章）回填的事件质量与耗时（抽查里每章 6–7 秒）；真实书稿的别称召回与已知清单质量、补问触发频率；
  真实任务简报下相关前情摘句是否贴切；聊天里导演是否愿意调 `search_project`（抽查里一种问法下它直接读章、没检索）。
- **v4.9.0 起**（板上无复核记录）：合并梗概的实际质量与长度（目标 1500 字）；证据校验的真实退回率；聊天先查再答是否变慢；线上 chat 任务有无 failed（`reasoning_content` 回传）。

## 候选清单（未做，动手前先逐项重新核实证据）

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
