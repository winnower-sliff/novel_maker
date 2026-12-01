import type { Chapter, Character, EventKind } from '../../shared/types.js'
import { type EvidenceVerdict, evidenceFallback, evidenceInText } from '../agent/evidence.js'
import { dbEpoch } from '../db.js'
import * as store from '../store.js'
import { callJson } from './callJson.js'

/**
 * 全书档案·事件时间线（长期记忆阶段二）：每章入书后用 utility 槽按正文抽 3-10 条事件
 * （类型 / 涉及人物 / 地点 / 一句话描述 / 本章原句），同一次产出「谁因此得知了什么」（追加进人物的已知清单）
 * 与「本章对人物用了什么称呼」（积累成人物别称，供检索与写作简报认人）。
 * - 全部后台执行（fire-and-forget）：失败只记日志并冷却，绝不让写章任务失败。
 * - 事件挂章节 id：分叉线共享祖先章的事件，不拷贝；「第 N 章」由读的一方按自己的有效章序列现算。
 * - 原句必须确在正文里（复用 evidence.ts 的归一化规则），对不上的先退一步取最长逐字片段（≥ 12 字就把正文里那一段当 evidence，
 *   真实抽查引句与正文只差标点或漏字、一条核心剧情就这么丢了），仍对不上的整条丢弃——档案是参考材料，
 *   不许混进正文没写的事；它不自动改设定卡、人物状态或正文，作者保留最终决定权。
 *   被丢弃的留痕进日志（描述 + 所引原句 + 原因），否则排障时只知道「丢了几条」。
 * - 「得知」指向自己的不记并留痕（真实抽查补问得到「周衡得知：对方是周探长」，周探长就是周衡自己）：只拦两种形态，判定保守。
 * - 已知清单是必答项：真实模型抽查里同一章重放有两次为空、漏掉「得知对方姓名」这类关键信息——
 *   整章一条都没抽到而本章出场的人物不少于两人，或有「得知」随被丢弃的事件一起丢了时，再补问一次只问「谁得知了什么」
 *   （最多一次，仍为空只记日志）；有出场的人物一个称呼都没报上时，同一次补问顺带问称呼，不为称呼单独多调一次。
 * - 姓名与身份不漏：真实模型重放同一章，一条低价值所知就让「全空」不成立，关键的「某得知某姓名」那条却恰好随事件被丢。
 *   正文有报名字 / 亮身份的字面迹象、而已记下的「得知」里没有一条像姓名 / 身份类事实时也补问（同样只一次），
 *   提示点名只补这一类；没有迹象、已有姓名类事实或没有人物表里的人出场时不多问。
 * - 称呼也是必答项：提示词列出本章出场的人、要求逐个报（只叫本名的写「无」）——抽查里模型只报了头一个人的称呼，
 *   同章另外两人的「老艄公」「后生」全漏。别称得是至少两个汉字，不带省略号 / 破折号（截下来的残词）；只增不删。
 * - 没抽过、或正文改过（指纹对不上）的章才抽；抽过且正文没变不重复调模型。
 */

/** 每章最多留几条事件（模型按要求给 3-10 条，校验后只会更少） */
const MAX_EVENTS = 10
/** 一轮后台最多抽多少章：千章的书回填时分几轮，下一次取上下文时接着抽 */
const MAX_STEPS = 60
/** 抽取失败后的冷却：期间不再触发（模型故障时不反复白烧） */
const FAIL_COOLDOWN_MS = 60_000
/** 带给模型的正文上限（超长章截断，尾部抽不到的事件由改稿重抽或人工补） */
const MAX_CHAPTER_CHARS = 12000
const DESC_MAX = 200
const FACT_MAX = 100
const PLACE_MAX = 40
const NAME_MAX = 20
const MAX_EVENT_CHARACTERS = 8
/** 别称的长度范围：单字（她 / 老）拿去匹配满篇都是，过长的多半是把半句话当成了称呼 */
const ALIAS_MIN = 2
const ALIAS_MAX = 12
/** 称呼里出现汉字以外的字符（省略号、破折号、空白），多半是把半句话截下来当成了称呼（「师——」） */
const NON_HAN = /[^\p{Script=Han}]/u
/** 模型按提示答「无」＝这个人本章只叫本名：不是称呼，也不必留痕 */
const NO_ALIAS = new Set(['无', '没有', '无别称', '本名'])
/**
 * 不像称呼的字样：指示代词、泛指描述、带「的」的短语。
 * 线上实锤（2026-12-01）：菲林→年轻外乡人 / 铜级 / 老手，梅露→淡青的 / 小东西 / 那团淡青 / 胶体，伊莉丝→这女人——
 * 模型把「怎么描述这个人」当成了「怎么称呼这个人」，别称拿去匹配满篇误中。
 */
const NOT_A_CALLING =
  /这|那|哪|每|各|别的|其他|其余|另外|什么|谁|的|了|着|过|之|般|些|们|^某|年轻|年幼|年迈|年老|年长|年少|团|球|东西|女人|男人|女子|男子|女生|男生|家伙/
/** 头衔称谓类称呼（含「姓 + 称谓」「老 X」里的 X 本身）：姐 / 哥 / 兄 / 爷 / 太太 / 先生 / 大人 / 探长 / 老板 / 圣女 等 */
const CALLING_TITLE =
  /(?:姐|哥|兄|弟|妹|爷|奶|婆|公|叔|婶|舅|姨|嫂|姑|娘|太太|夫人|先生|女士|小姐|少爷|公子|姑娘|兄台|贤弟|老弟|老哥|老兄|老丈|老者|老汉|老翁|老头|老人家|后生|小子|陛下|殿下|皇上|皇后|太子|公主|王妃|王爷|侯爷|大人|长官|阁下|前辈|晚辈|探长|船长|大副|老板|掌柜|伙计|小二|师傅|师父|师叔|师伯|师弟|师妹|师兄|师姐|徒弟|弟子|长老|教主|圣女|圣子|主教|神父|祭司|修女|骑士|剑士|战士|法师|弓手|盗贼|刺客|佣兵|猎人|渔夫|船夫|艄公|梢公|梢婆|农妇|农夫|铁匠|账房|大夫|郎中|道人|和尚|尼姑|道士|真人|仙人|将军|元帅|统领|队长|士兵|卫兵|门卫|侍女|丫鬟|丫头|管家|仆人|婢女|书童|随从|侍卫|护卫|镖师|镖头|乞丐|叫花子|少年|少女|高人|异人|老师|医生|护士|同学|搭档|助手|部下|侍从|仆从|领主|城主|堡主|帮主|堂主|舵主|门主|宗主|族长|村长|镇长|皇帝|国王|女王|大公|公爵|侯爵|伯爵|子爵|男爵|爵士|侠客)$/
/** 诨名：两三个字 + 常见的诨名尾字（断刀客 / 笑面虎 / 白衣郎） */
const CALLING_NICKNAME = /^(?:[\u{4e00}-\u{9fff}]{1,3})(?:客|侠|圣|神|魔|鬼|王|君|郎|士|仙|怪)$/u

/** 「老 X / 小 X / 大 X / 阿 X」里的前缀字：拿它当「含本名的字」会让「老手」对「老周」成立，比对前先剥掉 */
const CALLING_AFFIX = /^[老小大阿]/

/**
 * 一个字样像不像「对这个人的称呼」：含本名的字（三娘 ⊂ 柳三娘、顾某、老周），或是头衔称谓 / 诨名；
 * 泛指描述与指示代词一律不算。别称是检索线索，记错了满篇误中，宁可漏记。
 */
export function aliasLooksLikeCalling(alias: string, name: string): boolean {
  if (NOT_A_CALLING.test(alias)) return false
  if ([...name.replace(CALLING_AFFIX, '')].some((ch) => alias.includes(ch))) return true
  return CALLING_TITLE.test(alias) || CALLING_NICKNAME.test(alias)
}
/** 日志留痕时引用原句的上限 */
const LOG_QUOTE_MAX = 120

/** 身份行：冒烟桩按它把后台抽取调用路由到旁路应答，改这里要同步 scripts/smoke-m3-stub.mjs 等 */
const ARCHIVE_ROLE = '你是全书档案维护员，只输出 JSON。'
/** 已知清单补问的身份行：与抽取分开，桩才能分别应答 */
const KNOWLEDGE_ROLE = '你是人物所知记录员，只输出 JSON。'

const ARCHIVE_JSON_HINT =
  '{"events":[{"type":"event|relation|place|foreshadow","characters":["人名"],"place":"地点","desc":"一句话描述","evidence":"本章原句","learned":[{"character":"人物表里的名字","fact":"得知了什么"}]}],"aliases":[{"character":"人物表里的名字","alias":"本章正文里对他的称呼"}]}'

/** 人物表与已知清单的共通纪律（两次调用的提示词共用，免得两处写着写着不一样） */
const LEARNED_RULES = `- 必须记下来的：得知对方的姓名、身份或来历（如「沈青梧得知对方叫裴渡」）；得知秘密、真相、计划、交易；发现线索或物件的异样；看清某人的真面目；收到消息、命令或承诺。
- 得知的人是接收信息的一方，方向别记反：甲把自己的名字告诉乙，记「乙得知甲的名字」（{"character":"乙","fact":"对方名叫甲"}），不是「甲得知」；「告知」「嘱咐」「问」都是说话的人给出信息，不能记成说话的人「得知」。
- 不记的：人物早在前文就知道的事；只是「看见某人在场」「听到某人说了一句」却没有任何新信息的；读者知道但人物并不知道的事。
- character 必须是人物表里的名字（原样）；人物表里没有的人不写进 learned，但可以作为事件的涉及人物。
- fact 一句话写「得知了什么」，站在这个人物的视角（写「对方名叫裴渡」，不写「沈青梧得知对方名叫裴渡」）。`

/**
 * 正文里「报名字 / 亮身份」的字面迹象：只决定要不要为这一类多问一次，不决定记什么，所以放宽了认。
 * 「叫」排除掉只是在喊、使唤的搭配（前接喊 / 尖叫 / 吼叫……，后接叫道 / 叫他 / 叫了……），免得章章有人「叫道」就章章多问；
 * 「在下」排除在下面 / 在下风，「姓」排除百姓。
 */
const NAMING_CUE =
  /名字|名叫|姓名|真名|本名|化名|自称|原名|名号|身份|其实是|原来是|在下(?![面边里头风])|(?<!百)姓|(?<![喊尖惨吼鸣嚎啼惊嘶大狂怒呼哀])叫(?![道喊嚷唤卖好绝苦停嚣阵座花化声他她它你我这那了着得起来去个住醒回进出上下走开])/
/** 已知清单里像「姓名 / 身份」类事实的条目（按字面判断）：记下了一条就不再为这一类补问 */
const NAME_FACT =
  /名字|名叫|叫|姓名|真名|本名|化名|自称|原名|名号|字号|身份|其实是|原来是|来历|(?<!百)姓/

/** 称呼的类型示例（抽取与补问两处提示共用） */
const ALIAS_KINDS =
  '职业称谓（老艄公 / 艄公 / 船娘）、亲属称谓（舅舅 / 师妹）、泛称（老头子 / 后生 / 老板娘 / 茶娘）、「姓 + 称谓」（顾先生 / 沈师傅）、诨名'

const ARCHIVE_SYSTEM = `${ARCHIVE_ROLE}
你维护一部小说的「事件时间线」：每写完一章，从中抽出本章发生的要紧事件，供主智能体和写作子智能体随时查阅，避免遗忘与前后矛盾。这是长期记忆，准确性第一。

## 铁律
- 只依据本章正文。正文里没有写的不抽、不推测、不补细节。
- evidence 必须是本章正文里连续的一句原话，逐字照抄（不要改字、不要改标点、不要省略中间）。系统会逐字核对，对不上的整条丢弃。
- 人名、地名、称呼照正文原样。
- 3-10 条，按正文先后排。
- type 四选一：event 发生的事 / relation 人物关系变化 / place 地点转移 / foreshadow 伏笔埋设或回收。

## 必记的类别（漏了，后续写作就会前后矛盾）
- 关键行动与后果：谁做了什么、导致了什么。
- 新出场的人物，哪怕还没有名字（「乌篷船上的人影」「戴斗笠的老者」）也要记一条，描述里写清他做了什么。
- 新出现的物件（信物、兵器、书信、器皿）及其来历或去向。
- 地点转移：人物到了哪里、离开了哪里。
- 人物关系的变化：结盟、反目、结怨、托付、认亲。
- 伏笔的埋设或回收、悬念的抛出或解答。
- 人物得知的重要信息（写进这条事件的 learned）。
日常铺垫、纯心理描写、重复交代的不抽。

## learned（谁因此得知了什么）—— 必答项
- 每一条事件都要问一遍：这件事让人物表里的谁「得知 / 发现 / 意识到 / 被告知 / 认出」了什么他此前不知道的信息？有就写进这条事件的 learned；确实没有才留空。
- 姓名与身份单独过一遍（必答小项）：本章谁报了名字、字号、姓氏或身份，被人物表里的谁听去了、认下了？有就记进报出名字那条事件的 learned，
  fact 写成「对方名叫裴渡」「账房姓沈」「对方是渡口账房的先生」这样的事实；没有就不记，不要硬凑。
${LEARNED_RULES}

## aliases（本章正文里对人物表里的人用了什么称呼）—— 必答项
- 任务里列了「本章出场」的人物（正文里出现了本名或已有又称），逐个报出本章正文里对他们的称呼：${ALIAS_KINDS}。同一个人可能有几个称呼，都要报，不要只报第一个。
- 每条 {"character":"人物表里的名字","alias":"正文里的称呼"}；这个人本章只叫本名的，写一条 {"character":"柳三娘","alias":"无"}。出场名单漏掉的、正文里确实出场的人物也一样要报。
- alias 必须是本章正文里逐字出现的字样、至少两个汉字，不带省略号或破折号，系统会核对，对不上的丢弃。
- 只报「称呼」——别人叫他 / 她什么：名字的一部分（三娘）、姓或名 + 称谓（顾先生 / 老周）、头衔（探长 / 圣女）、诨名。「怎么描述这个人」不是称呼：「年轻外乡人」「淡青的」「那团淡青」「这女人」「铜级」「老手」这类泛指描述、指示代词、等级 / 形容词一律不要报，系统也会丢掉。
- 一个称呼对应人物表里几个人时各记各的，不必判断归属。`

const KNOWLEDGE_JSON_HINT =
  '{"learned":[{"character":"人物表里的名字","fact":"得知了什么","evidence":"本章原句"}]}'
/** 顺带问称呼时的应答形状 */
const KNOWLEDGE_ALIAS_JSON_HINT =
  '{"learned":[{"character":"人物表里的名字","fact":"得知了什么","evidence":"本章原句"}],"aliases":[{"character":"人物表里的名字","alias":"本章正文里对他的称呼"}]}'

const KNOWLEDGE_SYSTEM = `${KNOWLEDGE_ROLE}
你补记一部小说里「人物得知了什么」的清单：写作时靠它核对「他此刻知道什么」，免得人物忘记或未卜先知。只依据正文，准确性第一。

## 规则
- 只列本章出场的人物表里的人，每人得知几件事就写几条。
- 最容易漏的是「得知对方的姓名、身份或来历」：逐个人物过一遍，本章谁报了名字、身份，被谁听去了、认下了，都要记。
- 只记正文明确写了某人「得知 / 发现 / 意识到 / 被告知 / 认出 / 看清」的、他此前不知道的信息。
${LEARNED_RULES}
- evidence 必须是正文里体现「他得知了这件事」的连续一句原话，逐字照抄；系统会逐字核对，对不上的丢弃。
- 本章确实没有人得知新信息时 learned 写 []。`

/** 顺带问称呼时接在补问提示后面：主抽取有出场的人一个称呼都没报上才加，平时不多问 */
const KNOWLEDGE_ALIAS_SECTION = `

## aliases（顺带补记称呼）—— 任务里点名了才答
- 任务会列出「本章出过场、却还没报上任何称呼」的人物，逐个报出本章正文里对他们的称呼：${ALIAS_KINDS}。同一个人可能有几个称呼，都要报。
- 每条 {"character":"人物表里的名字","alias":"正文里的称呼"}；本章只叫本名的写 {"character":"柳三娘","alias":"无"}。拿不准的写「无」，不要猜。
- alias 必须是正文里逐字出现的字样、至少两个汉字，不带省略号或破折号，系统会核对，对不上的丢弃。`

/**
 * 正文有报名字 / 亮身份的字样、而已记下的「得知」里没有一条姓名 / 身份类事实时，补问任务换成只补这一类：
 * 泛泛地问「谁得知了什么」，模型会把已记下的再报一遍；点名录这一类、给正反例才补得回来。
 * 尾句看其余类型的「得知」记全了没有：整章全空或随事件丢了时一并问，免得再调一次。
 */
const KNOWLEDGE_NAME_TASK_HEAD = `本章正文里有人报名字、亮明身份，可已记下的「得知」里没有一条是关于名字或身份的——这次只补这一类：逐个人物过一遍，谁得知了谁的名字、字号、姓氏、身份或来历，fact 写成「对方名叫裴渡」「账房姓沈」「对方是渡口账房的先生」这样的事实。`
const KNOWLEDGE_NAME_TASK_EXAMPLES = `正例：顾某自报「字号长风」，柳三娘在旁听见，记 {"character":"柳三娘","fact":"对方字号长风"}。
反例：报字号的是顾长风，不记「顾长风得知」；只听见有人开口、没听清名字的也不记。`

// ── 进程内调度（同线串行） ────────────────────────────────────────────────────

const active = new Set<string>()
const inflight = new Map<string, Promise<void>>()
const failedAt = new Map<string, number>()
let sweptEpoch = -1

/**
 * 存量别称一次性清理（每个库清一次：启动时与每次换库后）：按 aliasLooksLikeCalling 把不像称呼的删掉，逐条留痕。
 * 修复前记下的「年轻外乡人 / 这女人 / 铜级」拿去匹配满篇误中，只删不像称呼的，像称呼的一个不动。
 */
export function sweepLegacyAliases(): void {
  const epoch = dbEpoch()
  if (sweptEpoch === epoch) return
  sweptEpoch = epoch
  let removed = 0
  for (const c of store.listAllCharacters()) {
    if (!c.aliases.length) continue
    const keep = c.aliases.filter((a) => aliasLooksLikeCalling(a, c.name))
    if (keep.length === c.aliases.length) continue
    for (const a of c.aliases)
      if (!keep.includes(a)) {
        removed++
        console.log(`[archive] 清理存量别称：${c.name}→${a}（不像称呼：泛指描述 / 指示代词）`)
      }
    store.replaceCharacterAliases(c.id, keep)
  }
  if (removed) console.log(`[archive] 存量别称清理完毕：共删 ${removed} 个不像称呼的`)
}

/**
 * 新章入书后 / 取写作上下文后调用：把本线还没抽过（或改过稿）的章补上事件。
 * 后台执行，失败只记日志；同一条线同一时刻只跑一个循环。
 * 恢复过备份（换了库）之后这里也是第一道入口：顺手把那个库里的存量别称清一次。
 */
export function scheduleEventExtraction(lineId: string): void {
  sweepLegacyAliases()
  if (active.has(lineId)) return
  if (Date.now() - (failedAt.get(lineId) ?? 0) < FAIL_COOLDOWN_MS) return
  active.add(lineId)
  const p = run(lineId)
    .catch(() => {})
    .finally(() => {
      active.delete(lineId)
      inflight.delete(lineId)
    })
  inflight.set(lineId, p)
}

/** 改稿成功后调用：这一章的事件与人物所知要按新正文重抽（正文指纹已对不上，调度后自然带上） */
export function noteRevisedForArchive(chapterId: string): void {
  const chapter = store.getChapter(chapterId)
  if (chapter) scheduleEventExtraction(chapter.lineId)
}

/** 等在跑的抽取全部结束（冒烟与收尾用） */
export function eventExtractionSettled(): Promise<void> {
  return Promise.all([...inflight.values()]).then(() => undefined)
}

/** 本线有效章序列里每章的「第 N 章」（各线章序号从 1 重排，只能现算） */
function positionsOf(lineId: string): Map<string, number> {
  return new Map(store.effectiveChapters(lineId).map((c, i) => [c.id, i + 1]))
}

/**
 * 人物已知清单的文本（给模型看的参考材料）：「第N章 得知…」，按故事顺序，只带最近 limit 条。
 * 不在本线有效章里的章带来的所知不列（分叉后的线各自演化）。
 */
export function knowledgeText(lineId: string, characterId: string, limit: number): string {
  const pos = positionsOf(lineId)
  const items = (store.listKnowledge([characterId]).get(characterId) ?? []).filter((k) =>
    pos.has(k.chapterId)
  )
  return items
    .slice(-limit)
    .map((k) => `第${pos.get(k.chapterId)}章 ${k.fact}`)
    .join('；')
}

async function run(lineId: string): Promise<void> {
  try {
    for (let step = 0; step < MAX_STEPS; step++) {
      if (!store.getLine(lineId)) return
      const chapters = store.effectiveChapters(lineId)
      const todo = store.unarchivedChapters(chapters)
      if (!todo.length) return
      // 新的先抽：最新几章的事件对写作最有用，长书回填时不必等全书抽完
      const chapter = todo[todo.length - 1]
      if (!chapter) return
      const pos = chapters.findIndex((c) => c.id === chapter.id) + 1
      const epoch = dbEpoch()
      const { events, aliases } = await extract(chapter, pos)
      // 调模型期间恢复过备份（库被换掉）：后面的步骤都基于旧库，整轮作罢
      if (epoch !== dbEpoch()) return
      // 抽取期间这一章又被改了或被删了：这次结果对应旧正文，不写回，下一轮按最新正文重抽
      const latest = store.getChapter(chapter.id)
      if (!latest || latest.content !== chapter.content) continue
      store.replaceChapterArchive(chapter.id, store.contentHash(chapter.content), events)
      const added = store.appendCharacterAliases(aliases)
      console.log(
        `[archive] 事件时间线：第 ${pos} 章记下 ${events.length} 条事件（line=${lineId.slice(0, 8)}）`
      )
      if (added.length)
        console.log(
          `[archive] 第 ${pos} 章记下别称：${added
            .map((a) => `${store.getCharacter(a.characterId)?.name ?? '?'}→${a.alias}`)
            .join('、')}`
        )
    }
    console.warn(
      `[archive] 本轮抽了 ${MAX_STEPS} 章仍未追平，下一次取写作上下文时继续（line=${lineId.slice(0, 8)}）`
    )
  } catch (err) {
    failedAt.set(lineId, Date.now())
    console.warn(
      `[archive] 事件抽取失败，${FAIL_COOLDOWN_MS / 1000} 秒后再试（line=${lineId.slice(0, 8)}）：${
        err instanceof Error ? err.message : String(err)
      }`
    )
  }
}

/** 含有这一章的全部线上的全部人物副本：事件挂章节共享，但「人物」挂线——各线的副本都要记下自己得知的事、各自的别称 */
function charactersSharing(chapter: Chapter): Character[] {
  const own = store.getLine(chapter.lineId)
  if (!own) return []
  const out: Character[] = []
  for (const line of store.listLines(own.bookId)) {
    if (!store.effectiveChapters(line.id).some((c) => c.id === chapter.id)) continue
    out.push(...store.listCharacters(line.id))
  }
  return out
}

/** 给模型看的人物表：本名（又称：别称…）；同名人物在各线的副本并成一行 */
function rosterText(sharing: Character[]): string {
  const aliasesOf = new Map<string, Set<string>>()
  for (const c of sharing) {
    let set = aliasesOf.get(c.name)
    if (!set) {
      set = new Set()
      aliasesOf.set(c.name, set)
    }
    for (const a of c.aliases) set.add(a)
  }
  const names = [...new Set(sharing.map((c) => c.name))]
  return names.length
    ? names
        .map((n) => {
          const a = [...(aliasesOf.get(n) ?? [])]
          return a.length ? `${n}（又称：${a.join('、')}）` : n
        })
        .join('、')
    : '（暂无）'
}

/** 模型把别称当人物名写时换回本名（人物表里查无此人的照旧不认） */
function nameResolver(sharing: Character[]): (name: string) => string {
  const byAlias = new Map<string, string>()
  for (const c of sharing) for (const a of c.aliases) if (!byAlias.has(a)) byAlias.set(a, c.name)
  return (name) => byAlias.get(name) ?? name
}

/** 本章出场的人物表里的人：本名或别称在正文里逐字出现（同名副本算一个；单字本名太容易误中，不算） */
function presentRoster(sharing: Character[], content: string): string[] {
  const names = new Set<string>()
  for (const c of sharing)
    if (
      c.name.length >= 2 &&
      (content.includes(c.name) || c.aliases.some((a) => content.includes(a)))
    )
      names.add(c.name)
  return [...names]
}

function chapterText(chapter: Chapter): string {
  return chapter.content.length > MAX_CHAPTER_CHARS
    ? `${chapter.content.slice(0, MAX_CHAPTER_CHARS)}…（正文过长，已截断）`
    : chapter.content
}

interface Extracted {
  events: store.EventInput[]
  /** 校验通过的别称（已按名字解析到各线的人物副本） */
  aliases: Array<{ characterId: string; alias: string }>
}

/** 给模型看的材料：人物表、本章出场的人、整章正文（抽取与补问共用；出场名单按本名与别称现算） */
function materialOf(
  sharing: Character[],
  present: string[],
  chapter: Chapter,
  pos: number
): string {
  return `〔人物表〕${rosterText(sharing)}\n〔本章出场〕${
    present.length ? present.join('、') : '（人物表里的人都没出场）'
  }\n\n第${pos}章《${chapter.title}》正文：\n${chapterText(chapter)}`
}

/** 校验通过的称呼 → 各线的人物副本（同名人物在几条线里就有几个副本，各记各的） */
function toAliases(
  reported: Array<{ name: string; alias: string }>,
  sharing: Character[]
): Array<{ characterId: string; alias: string }> {
  return reported.flatMap((a) =>
    sharing.filter((c) => c.name === a.name).map((c) => ({ characterId: c.id, alias: a.alias }))
  )
}

async function extract(chapter: Chapter, pos: number): Promise<Extracted> {
  const sharing = charactersSharing(chapter)
  const roster = [...new Set(sharing.map((c) => c.name))]
  const resolveName = nameResolver(sharing)
  const res = await callJson<ArchiveJson>({
    slot: 'utility',
    system: ARCHIVE_SYSTEM,
    user: `${materialOf(sharing, presentRoster(sharing, chapter.content), chapter, pos)}\n\n抽出本章的事件，并逐个报出本章出场人物的称呼。`,
    jsonHint: ARCHIVE_JSON_HINT,
    maxTokens: 3500
  })
  // 这一章才报上来的别称也算已知：头一回用别称呼人物的章，出场人数才数得够；
  // 「对方是周探长」里的周探长若正是本章才报上来的别称，自指判定也得认得出它
  const reported = parseAliases(res, chapter.content, roster, pos, resolveName)
  const known = sharing.map((c) => ({
    ...c,
    aliases: [...c.aliases, ...reported.filter((a) => a.name === c.name).map((a) => a.alias)]
  }))
  // 「得知」指向自己的条目不记：本名与别称都算这个人的称呼（同名人物在各线的副本并起来看）
  const isSelf = (name: string, fact: string): boolean =>
    known.some((c) => c.name === name && pointsToSelf(fact, store.callNamesOf(c)))
  const { events: parsed, lostLearned } = parseEvents(
    res,
    chapter.content,
    roster,
    pos,
    resolveName,
    isSelf
  )
  const events = parsed.map((e) => toEventInput(e, sharing))
  const aliases = toAliases(reported, sharing)

  // 已知清单必答：整章一条都没有、而本章出场的人物不少于两人，多半是漏了；有「得知」随被丢弃的事件一起丢了也一样——
  // 都补问一次，只问「谁得知了什么」
  const present = presentRoster(known, chapter.content)
  const noLearned = events.every((e) => !e.learned?.length)
  const emptyAll = noLearned && present.length >= 2
  // 正文有报名字 / 亮身份的字样，而已记下的「得知」里没有一条像姓名 / 身份类事实：真实模型重放同一章，一条低价值所知
  // 让「全空」不成立、「某得知某姓名」那条却恰好随事件被丢——按字面线索兜住。人物表里没有人出场时记不到谁头上，不问
  const needNames =
    present.length > 0 &&
    NAMING_CUE.test(chapterText(chapter)) &&
    !events.some((e) => e.learned?.some((l) => NAME_FACT.test(l.fact)))
  if (!lostLearned.length && !needNames && !emptyAll) return { events, aliases }
  if (needNames && !lostLearned.length && !emptyAll)
    console.log(
      `[archive] 第 ${pos} 章正文有报名字 / 亮身份的字样，而已记下的「得知」里没有姓名 / 身份类的事实，补问一次`
    )

  // 出场的人里有谁一个称呼都没报上：同一次补问顺带问，不为称呼单独多调一次
  const unreported = present.filter((name) => !reported.some((a) => a.name === name))
  const askAliases = unreported.length > 0
  const extra = await callJson<ArchiveJson>({
    slot: 'utility',
    system: askAliases ? `${KNOWLEDGE_SYSTEM}${KNOWLEDGE_ALIAS_SECTION}` : KNOWLEDGE_SYSTEM,
    user: `${materialOf(sharing, present, chapter, pos)}\n\n${
      needNames
        ? `${KNOWLEDGE_NAME_TASK_HEAD}${
            lostLearned.length || noLearned
              ? '整章的「得知」本来就没记全，其余类型的也一并列出。'
              : '其余类型的「得知」已经记下，不必重复。'
          }${KNOWLEDGE_NAME_TASK_EXAMPLES}`
        : '列出本章人物表里的人各自得知了什么。'
    }${
      askAliases
        ? `这些人物本章出过场、却还没报上任何称呼：${unreported.join('、')}——逐个报出本章正文里对他们的称呼，只叫本名的写「无」。`
        : ''
    }`,
    jsonHint: askAliases ? KNOWLEDGE_ALIAS_JSON_HINT : KNOWLEDGE_JSON_HINT,
    maxTokens: askAliases ? 2000 : 1500
  })
  // 补回的「得知」与主抽取已记下的同一件事不重复落事件（已知清单本身按「人 + 事」去重，事件不去）
  const learned = parseLearned(extra, chapter.content, roster, pos, resolveName, isSelf).filter(
    (l) => !parsed.some((e) => e.learnedNames.some((n) => n.name === l.name && n.fact === l.fact))
  )
  for (const l of learned)
    events.push(
      toEventInput(
        {
          kind: 'event',
          characters: [l.name],
          place: '',
          description: l.fact.includes(l.name) ? l.fact : `${l.name}得知：${l.fact}`,
          evidence: l.evidence,
          learnedNames: [{ name: l.name, fact: l.fact }]
        },
        sharing
      )
    )
  const extraAliases = askAliases
    ? parseAliases(extra, chapter.content, roster, pos, resolveName, '补问')
    : []
  aliases.push(...toAliases(extraAliases, sharing))
  // 补问了姓名 / 身份类却仍没补回：补到别的也算数，但要让人看出这一类还是缺的
  const stillNoName = needNames && !learned.some((l) => NAME_FACT.test(l.fact))
  if (learned.length || extraAliases.length)
    console.log(
      `[archive] 第 ${pos} 章补问补到 ${learned.length} 条「得知」${extraAliases.length ? `、${extraAliases.length} 个称呼` : ''}${stillNoName ? '，仍没有姓名 / 身份类的' : ''}`
    )
  else if (noLearned)
    console.log(`[archive] 第 ${pos} 章补问后已知清单仍为 0 条（出场人物：${present.join('、')}）`)
  else if (needNames)
    console.log(
      `[archive] 第 ${pos} 章补问后仍没有姓名 / 身份类的「得知」（出场人物：${present.join('、')}）`
    )
  else
    console.log(
      `[archive] 第 ${pos} 章补问后没补回随事件丢失的「得知」（出场人物：${present.join('、')}）`
    )
  return { events, aliases }
}

// ── 解析与校验 ────────────────────────────────────────────────────────────────

interface ArchiveJson {
  events?: unknown
  aliases?: unknown
  learned?: unknown
}

/** 校验通过的一条事件；「得知」此时还只认名字，落库前再按线解析成人物 id */
interface ParsedEvent extends Omit<store.EventInput, 'learned'> {
  learnedNames: Array<{ name: string; fact: string }>
}

function str(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : ''
}

function kindOf(v: unknown): EventKind {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : ''
  if (s === 'relation' || s.includes('关系')) return 'relation'
  if (s === 'place' || s.includes('地点')) return 'place'
  if (s === 'foreshadow' || s.includes('伏笔')) return 'foreshadow'
  return 'event'
}

/** 核对没过的原因（写进日志，排障时一眼看出是模型抄错了还是没抄） */
function reasonOf(verdict: EvidenceVerdict | 'no_desc'): string {
  if (verdict === 'no_desc') return '没有描述'
  if (verdict === 'too_short') return '原句太短，不足 6 字'
  return '原句对不上正文'
}

function quote(text: string): string {
  return text.length > LOG_QUOTE_MAX ? `${text.slice(0, LOG_QUOTE_MAX)}…` : text
}

/** 一条原句的核对结果：fallback > 0 表示逐字核对没过、退一步取了正文里那么长的逐字片段 */
interface SettledEvidence {
  verdict: EvidenceVerdict | 'no_desc'
  evidence: string
  fallback: number
}

/**
 * 事件与「得知」（含补问）共用的原句核对：先按 evidence.ts 逐字核对，对不上再退一步取最长逐字片段。
 * 落库的 evidence 一律是正文里的原文——退一步取到的片段逐字来自正文，再核对必过。
 */
function settleEvidence(raw: string, content: string): SettledEvidence {
  const verdict = evidenceInText(raw, content)
  if (verdict === 'ok') return { verdict, evidence: raw, fallback: 0 }
  const run = verdict === 'not_found' ? evidenceFallback(raw, content) : null
  return run
    ? { verdict: 'ok', evidence: run.text, fallback: run.length }
    : { verdict, evidence: raw, fallback: 0 }
}

/**
 * 「得知」指向自己的两种形态（判定保守，只拦这两种）：
 * ① 「对方 / 来人 / 那人 / 他 / 她…是 / 叫 / 名为…X」，而 X 含这个人自己的本名或别称；
 * ② fact 以本名 / 别称 +「是」开头。其余照旧记——方向记反的别的形态交给提示词的正反例。
 */
const SELF_HEAD =
  /^(?:对方|来人|那人|此人|来者|这位|那位|他|她|它|其人)[^，。,；;、]{0,8}?(?:是|叫|名为|名叫|叫做|就是|自称|乃|姓|名)(.+)$/s

function pointsToSelf(fact: string, own: string[]): boolean {
  const x = SELF_HEAD.exec(fact)?.[1] ?? ''
  if (x && own.some((n) => x.includes(n))) return true
  return own.some((n) => fact.startsWith(n) && /^(?:是|就是|乃是)/.test(fact.slice(n.length)))
}

/** 同名人物在各线各有一个副本：每条线里的他都得知了这件事 */
function toEventInput(e: ParsedEvent, sharing: Character[]): store.EventInput {
  const { learnedNames, ...rest } = e
  return {
    ...rest,
    learned: learnedNames.flatMap((l) =>
      sharing.filter((c) => c.name === l.name).map((c) => ({ characterId: c.id, fact: l.fact }))
    )
  }
}

/** parseEvents 的产出：过了核对的事件，以及随被丢弃的事件一起没能记下的「得知」（触发补问的条件之一） */
interface ParsedEvents {
  events: ParsedEvent[]
  lostLearned: Array<{ name: string; fact: string; evidence: string }>
}

/**
 * 一条事件上的 learned → 人物表里的名字；人物表里查无此人的归到 unknown 留痕、不记；
 * 指向自己的（「对方」就是他自己）归到 self 留痕、不记
 */
function learnedOf(
  raw: unknown,
  rosterSet: Set<string>,
  resolveName: (name: string) => string,
  unknown: string[],
  isSelf: (name: string, fact: string) => boolean,
  self: string[]
): ParsedEvent['learnedNames'] {
  const out: ParsedEvent['learnedNames'] = []
  if (!Array.isArray(raw)) return out
  for (const l of raw) {
    if (typeof l !== 'object' || l === null) continue
    const name = resolveName(str((l as { character?: unknown }).character, NAME_MAX))
    const fact = str((l as { fact?: unknown }).fact, FACT_MAX)
    if (!name || !fact) continue
    if (!rosterSet.has(name)) unknown.push(`${name}｜${fact}`)
    else if (isSelf(name, fact)) self.push(`${name}｜${fact}`)
    else out.push({ name, fact })
  }
  return out
}

/**
 * 模型产出 → 可落库的事件：原句对不上正文的先退一步取最长逐字片段（settleEvidence），仍对不上的整条丢弃并留痕；
 * 人物表里查无此人、或指向自己的「得知」不记。
 * 只做字符串核对，不读设定含义——目的是挡住「正文里没写的事」混进长期记忆。
 */
function parseEvents(
  raw: unknown,
  content: string,
  roster: string[],
  pos: number,
  resolveName: (name: string) => string,
  isSelf: (name: string, fact: string) => boolean
): ParsedEvents {
  const list = (raw as ArchiveJson | null)?.events
  const rosterSet = new Set(roster)
  const events: ParsedEvent[] = []
  const lostLearned: ParsedEvents['lostLearned'] = []
  const dropped: string[] = []
  const rescued: string[] = []
  const unknown: string[] = []
  const self: string[] = []
  if (Array.isArray(list))
    for (const item of list) {
      if (events.length >= MAX_EVENTS) {
        console.warn(`[archive] 第 ${pos} 章模型给了 ${list.length} 条，只留前 ${MAX_EVENTS} 条`)
        break
      }
      if (typeof item !== 'object' || item === null) continue
      const e = item as Record<string, unknown>
      const description = str(e.desc ?? e.description, DESC_MAX)
      const evidence = typeof e.evidence === 'string' ? e.evidence.trim() : ''
      const learnedNames = learnedOf(e.learned, rosterSet, resolveName, unknown, isSelf, self)
      const settled: SettledEvidence = description
        ? settleEvidence(evidence, content)
        : { verdict: 'no_desc', evidence, fallback: 0 }
      if (settled.fallback)
        rescued.push(
          `「${description}」原句对不上正文，退一步取最长逐字片段（${settled.fallback} 字）：「${quote(settled.evidence)}」｜模型引的「${quote(evidence)}」`
        )
      if (settled.verdict !== 'ok') {
        dropped.push(
          `（${reasonOf(settled.verdict)}）${description ? `「${description}」` : '（没有描述）'}｜所引原句「${quote(evidence)}」`
        )
        // 事件整条丢了，挂在它上面的「得知」也一并丢：逐条留痕（否则只知道丢了几条事件，不知道漏了谁知道什么）
        for (const l of learnedNames) lostLearned.push({ ...l, evidence })
        continue
      }
      events.push({
        kind: kindOf(e.type ?? e.kind),
        characters: [
          ...new Set(
            (Array.isArray(e.characters) ? e.characters : [])
              .map((c) => str(c, NAME_MAX))
              .filter(Boolean)
          )
        ].slice(0, MAX_EVENT_CHARACTERS),
        place: str(e.place, PLACE_MAX),
        description,
        evidence: settled.evidence,
        learnedNames
      })
    }
  for (const r of rescued) console.log(`[archive] 第 ${pos} 章${r}`)
  for (const d of dropped) console.warn(`[archive] 第 ${pos} 章丢弃一条事件：${d}`)
  if (dropped.length)
    console.warn(`[archive] 第 ${pos} 章有 ${dropped.length} 条事件没过核对，已丢弃`)
  if (lostLearned.length)
    console.warn(
      `[archive] 第 ${pos} 章有 ${lostLearned.length} 条「得知」随所属事件被丢弃，不记：${lostLearned
        .map((l) => `${l.name}｜${l.fact}｜所引原句「${quote(l.evidence)}」`)
        .join('；')}`
    )
  if (unknown.length)
    console.warn(
      `[archive] 第 ${pos} 章 ${unknown.length} 条「得知」的人物不在人物表里，不记：${unknown.join('；')}`
    )
  if (self.length) logSelf(pos, self)
  return { events, lostLearned }
}

/** 指向自己的「得知」留痕（自指所知不记）：主抽取与补问两条路径共用一句话 */
function logSelf(pos: number, self: string[]): void {
  console.warn(
    `[archive] 第 ${pos} 章有 ${self.length} 条「得知」指向自己（自指所知不记）：${self.join('；')}`
  )
}

/** 去掉首尾的标点与空白（「（无）」「无。」都算「无」） */
function bare(text: string): string {
  return text.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
}

/**
 * 模型产出 → 可落库的别称：人物得在人物表里、字样得在本章正文里逐字出现、不能是本名或别人的本名。
 * 同一个别称给了几个人物时各记各的（正文里一个称呼可能确实指两个人，归属留给读的人判断）。
 * from：留痕时标明是哪一步的产出（补问顺带问来的写「补问」），排障时才分得清。
 */
function parseAliases(
  raw: unknown,
  content: string,
  roster: string[],
  pos: number,
  resolveName: (name: string) => string,
  from = ''
): Array<{ name: string; alias: string }> {
  const list = (raw as ArchiveJson | null)?.aliases
  if (!Array.isArray(list)) return []
  const rosterSet = new Set(roster)
  const out: Array<{ name: string; alias: string }> = []
  const seen = new Set<string>()
  const dropped: string[] = []
  for (const item of list) {
    if (typeof item !== 'object' || item === null) continue
    const a = item as Record<string, unknown>
    const name = resolveName(str(a.character, NAME_MAX))
    const alias = str(a.alias, ALIAS_MAX)
    if (!name || !alias || alias === name || NO_ALIAS.has(bare(alias))) continue
    if (!rosterSet.has(name)) dropped.push(`${name}→${alias}（不在人物表里）`)
    else if (alias.length < ALIAS_MIN) dropped.push(`${name}→${alias}（不足 ${ALIAS_MIN} 字）`)
    else if (NON_HAN.test(alias))
      dropped.push(`${name}→${alias}（不是纯汉字，像是带省略号 / 破折号的残词）`)
    else if (rosterSet.has(alias)) dropped.push(`${name}→${alias}（是人物表里的本名）`)
    else if (!content.includes(alias)) dropped.push(`${name}→${alias}（本章正文里没有这个字样）`)
    else if (!aliasLooksLikeCalling(alias, name))
      dropped.push(`${name}→${alias}（不像称呼：泛指描述 / 指示代词）`)
    else if (!seen.has(`${name}\u0000${alias}`)) {
      seen.add(`${name}\u0000${alias}`)
      out.push({ name, alias })
    }
  }
  if (dropped.length)
    console.warn(
      `[archive] 第 ${pos} 章${from}有 ${dropped.length} 个称呼没过核对，不记：${dropped.join('；')}`
    )
  return out
}

/** 补问的产出 → 可落库的「得知」：人物得在人物表里、不能指向自己，原句得在本章正文里（对不上同样退一步）；没过的留痕 */
function parseLearned(
  raw: unknown,
  content: string,
  roster: string[],
  pos: number,
  resolveName: (name: string) => string,
  isSelf: (name: string, fact: string) => boolean
): Array<{ name: string; fact: string; evidence: string }> {
  const list = (raw as ArchiveJson | null)?.learned
  if (!Array.isArray(list)) return []
  const rosterSet = new Set(roster)
  const out: Array<{ name: string; fact: string; evidence: string }> = []
  const dropped: string[] = []
  const rescued: string[] = []
  const self: string[] = []
  for (const l of list) {
    if (typeof l !== 'object' || l === null) continue
    const name = resolveName(str((l as { character?: unknown }).character, NAME_MAX))
    const fact = str((l as { fact?: unknown }).fact, FACT_MAX)
    const evidence =
      typeof (l as { evidence?: unknown }).evidence === 'string'
        ? (l as { evidence: string }).evidence.trim()
        : ''
    if (!name || !fact) continue
    const settled = settleEvidence(evidence, content)
    if (settled.fallback)
      rescued.push(
        `「${name}｜${fact}」原句对不上正文，退一步取最长逐字片段（${settled.fallback} 字）：「${quote(settled.evidence)}」｜模型引的「${quote(evidence)}」`
      )
    if (!rosterSet.has(name)) dropped.push(`${name}｜${fact}（不在人物表里）`)
    else if (isSelf(name, fact)) self.push(`${name}｜${fact}`)
    else if (settled.verdict !== 'ok')
      dropped.push(
        `${name}｜${fact}（${reasonOf(settled.verdict)}，所引原句「${quote(evidence)}」）`
      )
    else out.push({ name, fact, evidence: settled.evidence })
  }
  for (const r of rescued) console.log(`[archive] 第 ${pos} 章补问的「得知」${r}`)
  if (dropped.length)
    console.warn(
      `[archive] 第 ${pos} 章补问的「得知」有 ${dropped.length} 条没过核对，不记：${dropped.join('；')}`
    )
  if (self.length) logSelf(pos, self)
  return out
}
