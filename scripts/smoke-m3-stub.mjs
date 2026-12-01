/**
 * M3 联调 LLM stub（独立进程，端口 3923）：队列 = 开书引导 4 轮 + 写作循环 5 步。
 * 用法：node scripts/smoke-m3-stub.mjs
 * 每收到一次 /v1/chat/completions 弹出下一个预设；队列空了回空 JSON。
 * 后台记忆调用（前情梗概合并 / 改稿后重写章纪要 / 章后抽事件时间线 / 纪要对照原文校对）与主链路并发到达，走旁路应答、不吃队列（见 SIDE_ROUTES）。
 * 子智能体（写作子智能体 / 只读调查员）按 system 身份行路由到各自的队列，不吃主队列（见 SUB_QUEUES）。
 */
import { appendFileSync } from 'node:fs'
import { createServer } from 'node:http'

const DRAFT_PARAS = [
  '雾津港的雾在半夜最重。林岸蹲在七号泊位的缆桩后面，把断刀往怀里又拢了拢。刀身断口用麻布缠了三层，还是硌得肋骨生疼。远处盐帮的灯笼一盏一盏漂过来，光晕被雾泡开，像化在水里的蛋黄。',
  '脚步声近了。两个人，踩着木板很沉，是练过桩功的底子。林岸把呼吸压到最缓，整个人贴进缆桩的影子里。「港务官担保今夜没有外船。」其中一个说。「担保？」另一个嗤了一声，「上个月担保过的人，现在就沉在泊位底下。」',
  '一条狗从雾里钻出来，湿鼻子几乎碰到林岸的手背。他一动不动。狗闻了闻，忽然掉头冲着码头另一头狂吠。两个人影立刻提灯奔了过去——那边传来铁器砸落的脆响，像是有人故意弄翻了什么。',
  '货船的跳板只放了一半。林岸贴着船舷摸上去，舱底堆着咸鱼和蔗糖，气味呛得人眼睛发酸。他把断刀塞进蔗糖筐的夹层，自己也蜷了进去。起锚的绞盘声轰隆隆碾过头顶时，他摸到刀柄内侧那道刻痕——一个被磨掉一半的「沈」字。',
  '船离岸很远之后，舱口忽然透进一线光。一个披蓑衣的老船工提着灯下来，在蔗糖筐前站定，慢悠悠地说：「小子，盐帮悬赏你的画像，今早已经送到了南屿。」林岸的手在暗处扣紧了刀柄。'
]
const DRAFT = DRAFT_PARAS.join('\n\n')

// SKIP_ONBOARD=1 时跳过前 4 个 onboard 响应（已开书续写场景）
// CHAT_FIRST=1 时把两个 chat 响应挪到写作循环之前（M5 冒烟：先对话后写作）
// AGENT_MODE=1 时改用 M6 agent 队列（directions + tool_calls 链 + chat agent）
const CHAT_REPLIES = [
  // M5：chat（智能体页自由对话，纯文本）
  '断刀的「沈」字我埋的时候就留了三层：字面是铸刀匠的落款，往上追是二十年前盐帮清洗雾津港的旧案，再往上和林岸父亲的死直接相关。现在才第 2 章，别急着揭——让老船工先察觉这把刀，下一章他会主动试探林岸。',
  // M5：chat 第二轮
  '可以。你说的「船上还有第三个人」可以和蔗糖舱的印记并成一条线：那批糖是七号泊位连夜装的，收货人写的却是个死人名字。下一章走向卡里我会给一个「查收货人」的纵深选项。'
]
const QUEUE_RAW = [
  // onboard 1：premise 选择题
  // onboard 1：premise 选择题
  JSON.stringify({
    reply: '好，从基调聊起。你想要的故事是哪种气质？',
    options: ['冷峻悬疑', '热血爽文', '慢热群像'],
    stage: 'premise',
    done: false
  }),
  // onboard 2：直接升 world 带草案
  JSON.stringify({
    reply:
      '冷峻悬疑，好品味。我搭了一套港口世界观：雾津港明面上是渔港，暗地里是盐帮走私枢纽。读者第一章只看到雾与灯笼，底层设定先压着。',
    options: ['就这么定', '重来一套', '我要改（选此项后在下方输入）'],
    stage: 'world',
    draft: {
      cards: [
        {
          kind: 'geography',
          title: '雾津港',
          readerText: '南方深水港，常年大雾，夜里潮水定时辰，灯笼在雾里像化开的蛋黄。',
          authorText: '雾津港是盐帮走私枢纽，港务官早被买通，七号泊位专走南屿的私货船。',
          revealPlan: '第 4-6 章逐步揭开港务官与盐帮的关系'
        },
        {
          kind: 'faction',
          title: '盐帮',
          readerText: '盘踞码头的帮派，悬赏画像是他们的招牌。',
          authorText: '盐帮背后是漕运总舵，断刀的「沈」字与其内乱有关。',
          revealPlan: '第 8 章前后'
        }
      ]
    },
    done: false
  }),
  // onboard 3：characters 草案
  JSON.stringify({
    reply: '人物上，我安排一个被追杀的前水手当主角，身世与断刀绑定；再加一个立场不明的老船工。',
    options: ['就这么定', '重来一套', '我要改（选此项后在下方输入）'],
    stage: 'characters',
    draft: {
      characters: [
        {
          name: '林岸',
          role: '主角',
          tags: ['逃亡者', '断刀'],
          data: {
            背景: '前水手，父亲留下断刀后病故',
            外貌: '精瘦，手上全是缆绳勒痕',
            性格: '能忍，出手狠'
          },
          state: { location: '雾津港七号泊位', mood: '紧绷', goal: '离开雾津港，查明断刀来历' },
          relations: [{ to: '蓑衣老船工', label: '警惕的同行者' }]
        },
        {
          name: '蓑衣老船工',
          role: '关键配角',
          tags: ['船工'],
          data: { 背景: '南屿货船上的老船工', 性格: '慢悠悠，话里有话' },
          state: { location: '货船', mood: '平静', knows: '盐帮悬赏已送南屿' },
          relations: []
        }
      ]
    },
    done: false
  }),
  // onboard 4：title 草案
  JSON.stringify({
    reply: '三个书名，第 1 个贴故事气质，第 2 个短而狠，第 3 个偏群像感。',
    options: ['第一个', '第二个', '第三个'],
    stage: 'title',
    draft: {
      titles: [
        { title: '雾港断刀', intro: '一把断刀，一个被追杀的水手，一场从浓雾里开始的逃亡。' },
        { title: '沉舟录', intro: '所有人都以为他沉在泊位底下，他偏要活着靠岸。' },
        { title: '雾津众人', intro: '港口众生相里，藏着一把刀的秘密。' }
      ],
      styleName: '冷硬短句',
      styleNotes: '短句为主，多感官细节，对话不加说话方式修饰，情绪藏在动作里。',
      targetWords: 2000,
      redlines: ['主角林岸不能死', '不写无意义酷刑'],
      skeleton: {
        ending:
          '断刀「沈」字的真相与盐帮内乱相连，林岸最终在漩涡中心做出自己的选择——方向感，不是结局。',
        firstThree: ['雾夜登船逃离雾津港', '海上与老船工的博弈', '抵达南屿，悬赏画像贴满码头']
      }
    },
    done: false
  }),
  // 写作循环 1：directions
  JSON.stringify({
    cards: [
      {
        kind: 'steady',
        title: '随船南下',
        preview: '林岸藏进货船蔗糖舱，随潮水离开雾津港，在摇晃中第一次细看断刀刻痕。',
        structure: '推进主线：离开盐帮势力圈；强化「沈」字伏笔的存在感。',
        arc: '开启 3 章海上航程弧'
      },
      {
        kind: 'twist',
        title: '码头引开的人',
        preview: '替林岸引开巡逻的神秘人被盐帮按住，林岸在跳板前面临救人或登船的抉择。',
        structure: '引入新元素：身份不明的盟友；制造道德代价。',
        arc: '单章'
      },
      {
        kind: 'depth',
        title: '父亲的刀',
        preview: '藏身蔗糖舱的林岸回忆父亲临终反复摩挲刀柄的样子，拼出「沈」字被磨去的记忆碎片。',
        structure: '深化人物线：林岸与父亲的裂痕；回收「沈」字伏笔的一角。',
        arc: '闭合父亲往事的小弧'
      },
      {
        kind: 'wild',
        title: '蓑衣老船工',
        preview: '船开之后一个老船工径直找到蔗糖筐，开口就报出盐帮悬赏——他不是普通船工。',
        structure: '引入新元素：立场不明的关键配角；把追杀延伸到海上。',
        arc: '开启 2 章船上博弈弧'
      }
    ]
  }),
  // 写作循环 2：outline
  JSON.stringify({
    title: '雾夜登船',
    synopsis:
      '开篇：林岸在七号泊位缆桩后蹲守半夜，盐帮提灯巡逻逼近，一条狗几乎嗅出他的藏身处，码头另一头突然传来铁器砸落声引开巡逻。中段：潮水转向，林岸摸上只放了一半跳板的货船，藏进蔗糖筐夹层，起锚的绞盘声里他摸到刀柄内侧被磨掉一半的「沈」字。结尾：船离岸后蓑衣老船工提灯下舱，径直站在蔗糖筐前，报出盐帮的悬赏——海上的追杀才刚开始。',
    beats: [
      '林岸缆桩后藏身，盐帮灯笼逼近，狗嗅到他的手背',
      '码头异响引开巡逻，潮水转向，跳板只放一半',
      '林岸摸进舱底蔗糖筐夹层，摸到刀柄「沈」字刻痕',
      '船离岸后蓑衣老船工下舱，径直点破悬赏画像'
    ]
  }),
  // 写作循环 3：scenes
  JSON.stringify({
    scenes: [
      {
        summary:
          '七号泊位深夜：林岸抱断刀藏身缆桩后，盐帮两人提灯巡查逼近，一条狗嗅到他手背，码头另一头铁器砸落声骤起，巡逻被引开。',
        viewpoint: '林岸',
        pace: '慢'
      },
      {
        summary:
          '潮水转向的泊位：林岸趁隙冲上只放一半的跳板，贴船舷摸进舱底，把断刀塞进蔗糖筐夹层，自己在黑暗里蜷成一团。',
        viewpoint: '林岸',
        pace: '快'
      },
      {
        summary:
          '起锚后的舱底：绞盘声碾过头顶，林岸摸到刀柄内侧磨掉一半的「沈」字；蓑衣老船工提灯下舱，站在蔗糖筐前报出盐帮悬赏。',
        viewpoint: '林岸',
        pace: '中'
      }
    ]
  }),
  // 写作循环 4：draft
  DRAFT,
  // 写作循环 5：recap
  JSON.stringify({
    summary:
      '林岸在雾津港七号泊位藏身半夜，靠码头异响引开盐帮巡逻，趁潮水转向藏进货船蔗糖筐夹层登船离港。他摸到断刀柄上被磨掉一半的「沈」字。船离岸后，蓑衣老船工下舱点破盐帮悬赏画像已送南屿。',
    stateChanges: [{ name: '林岸', patch: { location: '南屿货船·蔗糖舱', mood: '紧绷' } }],
    cardOps: [
      {
        op: 'create',
        kind: 'geography',
        title: '雾津港七号泊位',
        readerText: '常年大雾的深水泊位，夜里潮水定时辰。',
        authorText: '七号泊位专走南屿的私货船。'
      }
    ],
    foreshadowOps: [
      {
        op: 'plant',
        title: '断刀的来历',
        detail: '刀柄内侧刻着被磨掉一半的「沈」字，父亲至死不肯解释。'
      }
    ],
    quickActions: [
      {
        label: '补老船工视角',
        instruction: '在结尾加一小段老船工视角，暗示他早就知道蔗糖筐里有人。'
      },
      { label: '伏笔埋深', instruction: '把「沈」字刻痕的发现写得更隐蔽，不要直接点出刻痕含义。' }
    ]
  }),
  // M4：revise（改写后的整章正文）
  [
    '雾津港的雾在半夜最重，重得像浸透了盐水的棉絮压在码头上方。林岸蹲在七号泊位的缆桩后面，断刀贴着肋骨，每一波浪头打上木桩，断口的麻布就往肉里磨一分。他没有动。远处盐帮的灯笼一盏一盏漂过来，光晕被雾泡开，像化在水里的蛋黄。',
    '脚步声近了。两个人，踩着木板很沉，是练过桩功的底子。「港务官担保今夜没有外船。」其中一个说。「担保？」另一个嗤了一声，「上个月担保过的人，现在就沉在泊位底下。」话音落进雾里，林岸数着他们的步点，把呼吸压到最缓。',
    '一条湿鼻子的狗从雾里钻出来，几乎碰到他的手背。码头另一头骤然传来铁器砸落的脆响，狗掉头狂吠，两盏灯笼立刻奔了过去。林岸贴着船舷摸上只放了一半的跳板，蜷进舱底蔗糖筐的夹层。起锚的绞盘声碾过头顶时，他摸到刀柄内侧那道被磨掉一半的「沈」字。',
    '船离岸很远之后，舱口透进一线光。蓑衣老船工提着灯下来，在蔗糖筐前站定，慢悠悠地开口：「小子，盐帮悬赏你的画像，今早已经送到了南屿。」林岸的手在暗处扣紧了刀柄——老船工的脚步，从下舱那一刻起就没有迟疑过。'
  ].join('\n\n'),
  // M4：review（七维章审读）
  JSON.stringify({
    verdict:
      '悬念铺设扎实，逃亡段落的紧迫感立得住；结尾老船工的亮相是全章最好的钩子。对话可以再省，部分说明性台词削弱了冷硬质感。',
    findings: [
      {
        dimension: '张力',
        level: 'good',
        quote: '湿鼻子几乎碰到林岸的手背',
        comment: '用触觉替代视觉写危机，紧张感到位。'
      },
      {
        dimension: '对话',
        level: 'warn',
        quote: '「担保过的人，现在就沉在泊位底下。」',
        comment: '信息给得太直白，可以留一半让读者拼。'
      },
      {
        dimension: '钩子',
        level: 'good',
        quote: '从下舱那一刻起就没有迟疑过',
        comment: '收尾补的这一笔让老船工的威胁感翻倍。'
      }
    ],
    suggestions: ['下一章让老船工先开口试探，林岸装傻', '巡逻对话里的信息砍掉一半'],
    score: 82
  }),
  // M4：audit（全书审计）
  JSON.stringify({
    verdict:
      '整体节奏健康，「沈」字伏笔的埋设频率合适。需要留意：连续两章都是「藏身—被察觉」的同构场景，有剧情空转的风险。',
    findings: [
      {
        dimension: '文风漂移',
        level: 'good',
        quote: '光晕被雾泡开，像化在水里的蛋黄',
        comment: '冷硬短句风格保持一致。'
      },
      {
        dimension: '剧情空转',
        level: 'warn',
        quote: '藏身蔗糖筐夹层',
        comment: '与上一章缆桩藏身同构，下一章应换场景形态。'
      },
      {
        dimension: '连续性',
        level: 'good',
        quote: '盐帮悬赏你的画像',
        comment: '与第 1 章悬赏设定呼应，无矛盾。'
      }
    ],
    suggestions: ['下一章切到南屿码头的新场景', '老船工的身份至少再压两章'],
    score: 78
  }),
  // M4：diagnose（问导演）
  JSON.stringify({
    verdict:
      '林岸的行动动机链是完整的：断刀→父亲之死→逃离雾津港。但目前「查明断刀来历」这个目标还没有第一个可执行的线索动作，连续两章都在「被动逃」，读者会开始问「他到底要做什么」。建议下一章给他一个主动选择：比如冒险向老船工试探「沈」字。',
    findings: [
      {
        dimension: '动机链',
        level: 'good',
        quote: '父亲留下断刀后病故',
        comment: '身世与目标绑定清晰。'
      },
      {
        dimension: '主动性',
        level: 'warn',
        quote: '盐帮悬赏你的画像',
        comment: '主角连续被动应对，缺主动决策。'
      }
    ],
    suggestions: ['下一章走向卡优先考虑主角主动试探的方向'],
    score: 0
  })
]
const MAIN_QUEUE = QUEUE_RAW.slice(process.env.SKIP_ONBOARD ? 4 : 0)
const QUEUE = process.env.CHAT_FIRST
  ? [...CHAT_REPLIES, ...MAIN_QUEUE]
  : [...MAIN_QUEUE, ...CHAT_REPLIES]

// ── M6 agent 队列（AGENT_MODE=1）：agent 工具链 → chat×3 → revise/review/diagnose ──
// 元素为 string=纯文本 delta；{tool_calls:[{name,arguments}]}=工具调用响应
// CHAT_IN_QUEUE=0 时去掉 chat 段（m4 场景：写章后直接 revise/review/diagnose）
// 走向卡已废除：startWrite 直通 agent 链（无 directions 响应）
// 写章正文由写作子智能体写：它的调用按 system 身份行进 WRITER_QUEUE，主队列里没有正文响应
const WRITER_MARK = '你是写作子智能体'
const RESEARCH_MARK = '你是只读调查员'
// 主智能体给写手的任务简报（≥60 字才收）
const GOOD_BRIEF =
  '林岸在七号泊位缆桩后藏身半夜，盐帮提灯巡逻逼近，一条狗几乎嗅出他的藏身处，码头另一头突然传来铁器砸落声引开巡逻。中段潮水转向，他摸上只放了一半跳板的货船，藏进蔗糖筐夹层，起锚的绞盘声里他摸到刀柄内侧被磨掉一半的「沈」字。结尾船离岸后蓑衣老船工提灯下舱，径直站在蔗糖筐前，报出盐帮的悬赏。基调冷硬，短句为主，情绪藏在动作里；要埋「沈」字伏笔，避免直接点破刻痕含义。'
// 写作子智能体队列：读一次人设 → 分两段交稿（第二段 done 触发自检：DRAFT 含负向词「忽然」→ major 退回）
// → revise_draft 把「忽然」全部去掉 → 复检通过 → finish 交回执（回执原句都出自去掉「忽然」后的正文）
const WRITER_QUEUE = [
  { tool_calls: [{ name: 'get_character', arguments: { name: '林岸' } }] },
  {
    tool_calls: [
      { name: 'submit_draft', arguments: { text: DRAFT_PARAS.slice(0, 2).join('\n\n') } }
    ]
  },
  {
    tool_calls: [
      { name: 'submit_draft', arguments: { text: DRAFT_PARAS.slice(2).join('\n\n'), done: true } }
    ]
  },
  { tool_calls: [{ name: 'revise_draft', arguments: { find: '忽然', replace: '' } }] },
  { tool_calls: [{ name: 'submit_draft', arguments: { done: true } }] },
  {
    tool_calls: [
      {
        name: 'finish',
        arguments: {
          summary:
            '林岸雾夜藏身七号泊位，借码头异响引开盐帮巡逻，藏进蔗糖筐随船离港；老船工下舱点破悬赏画像已送南屿。',
          characters: [
            {
              name: '林岸',
              patch: { location: '南屿货船·蔗糖舱', mood: '紧绷' },
              evidence: '他把断刀塞进蔗糖筐的夹层，自己也蜷了进去'
            }
          ],
          foreshadows: [
            {
              title: '断刀的来历',
              detail: '刀柄内侧刻着被磨掉一半的「沈」字，父亲至死不肯解释。',
              status: 'open',
              evidence: '刀柄内侧那道刻痕——一个被磨掉一半的「沈」字'
            }
          ],
          settings: [
            {
              kind: 'geography',
              title: '雾津港七号泊位',
              readerText: '常年大雾的深水泊位，夜里潮水定时辰。',
              authorText: '七号泊位专走南屿的私货船。',
              evidence: '盐帮悬赏你的画像，今早已经送到了南屿'
            }
          ]
        }
      }
    ]
  }
]
const CHAT_TAIL = [
  { tool_calls: [{ name: 'list_chapters', arguments: {} }] },
  '目前只有第 1 章。断刀「沈」字的伏笔刚埋下，建议下一章让老船工主动试探林岸，把悬赏的紧迫感顶上来。',
  '可以。蔗糖舱的印记可以并成一条线：那批糖是七号泊位连夜装的，收货人写的却是个死人名字。'
]
// PLAN_MODE=1：startWrite 前置一次 genChapterPlan（callJson utility 槽，吃 JSON plan 文本）
const PLAN_JSON = JSON.stringify({
  plan: '- **走向**：老船工试探林岸，悬赏画像的收货人浮出水面。\n- **设定改动**：无。\n- **伏笔**：无新增，断刀「沈」字保持未解。\n- **风险**：船上密闭场景注意与前章舱底气味的连续性。'
})
// SUBAGENT=1：追加一次「父→spawn_subagent→子读→子 finish→父 finish」交换（排 chat 后、revise 前）
// 子代理的两轮在 RESEARCH_QUEUE 里（按身份行路由），这里只剩父循环的两条
const SUB_QUEUE = [
  {
    tool_calls: [
      { name: 'spawn_subagent', arguments: { task: '查一下当前写到第几章，最新章的标题是什么。' } }
    ]
  },
  // 父代理拿到结论直接收尾
  {
    tool_calls: [
      {
        name: 'finish',
        arguments: {
          message: '调查员回报：写到第 1 章《雾夜登船》，断刀伏笔已埋。建议下一章写船上试探。'
        }
      }
    ]
  }
]
// 只读调查员队列（静默，不落工具卡）：list_chapters → finish 结论
const RESEARCH_QUEUE = [
  { tool_calls: [{ name: 'list_chapters', arguments: {} }] },
  {
    tool_calls: [
      { name: 'finish', arguments: { message: '调查结论：目前共 1 章，最新章《雾夜登船》。' } }
    ]
  }
]
// revise（独立 job kind=revise，genRevisePlan 吃 JSON plan：局部替换，一命中一未命中）
const REVISE_PLAN = JSON.stringify({
  edits: [
    { find: '光晕被雾泡开，像化在水里的蛋黄', replace: '光晕被雾泡开，像化开的盐雾' },
    { find: '这段原文根本不存在', replace: '不应出现' }
  ]
})
const REVIEW_JSON = JSON.stringify({
  verdict: '悬念铺设扎实，逃亡段落的紧迫感立得住；结尾老船工的亮相是全章最好的钩子。',
  findings: [
    {
      dimension: '张力',
      level: 'good',
      quote: '湿鼻子几乎碰到林岸的手背',
      comment: '用触觉替代视觉写危机。'
    },
    {
      dimension: '对话',
      level: 'warn',
      quote: '「担保过的人，现在就沉在泊位底下。」',
      comment: '信息给得太直白。'
    }
  ],
  suggestions: ['下一章让老船工先开口试探'],
  score: 82
})
const DIAGNOSE_JSON = JSON.stringify({
  verdict: '林岸的行动动机链完整：断刀→父亲之死→逃离雾津港。建议下一章给他一个主动选择。',
  findings: [
    { dimension: '主动性', level: 'warn', quote: '盐帮悬赏你的画像', comment: '主角连续被动应对。' }
  ],
  suggestions: ['下一章走向卡优先考虑主角主动试探的方向'],
  score: 0
})
const AGENT_QUEUE = [
  // 走向卡已废除：startWrite 直通 agent 链（无 directions 响应）
  // PLAN_MODE=1：链头多一条计划响应（genChapterPlan 的 callJson）
  ...(process.env.PLAN_MODE === '1' ? [PLAN_JSON] : []),
  { tool_calls: [{ name: 'get_write_context', arguments: {} }] },
  {
    tool_calls: [
      {
        name: 'write_chapter_draft',
        arguments: { brief: GOOD_BRIEF, title: '雾夜登船' }
      }
    ]
  },
  // 正文在 WRITER_QUEUE 里由写作子智能体交稿；纪要不传，缺省用写手回执里的
  {
    tool_calls: [
      {
        name: 'commit_chapter',
        arguments: {
          quickActions: [{ label: '补老船工视角', instruction: '结尾加一小段老船工视角。' }]
        }
      }
    ]
  },
  {
    tool_calls: [
      {
        name: 'patch_character_state',
        arguments: { name: '林岸', patch: { location: '南屿货船·蔗糖舱', mood: '紧绷' } }
      }
    ]
  },
  // 沉淀带证据（M5）：evidence 必须是本章正文（DRAFT 去掉「忽然」后）里连续的一句，服务端会核对
  {
    tool_calls: [
      {
        name: 'save_foreshadow',
        arguments: {
          title: '断刀的来历',
          detail: '刀柄内侧刻着被磨掉一半的「沈」字，父亲至死不肯解释。',
          evidence: '刀柄内侧那道刻痕——一个被磨掉一半的「沈」字'
        }
      }
    ]
  },
  {
    tool_calls: [
      {
        name: 'save_card',
        arguments: {
          kind: 'geography',
          title: '雾津港七号泊位',
          readerText: '常年大雾的深水泊位，夜里潮水定时辰。',
          authorText: '七号泊位专走南屿的私货船。',
          tags: ['港口'],
          evidence: '盐帮悬赏你的画像，今早已经送到了南屿'
        }
      }
    ]
  },
  {
    tool_calls: [
      {
        name: 'finish',
        arguments: { message: '第 1 章已入书，人物状态已更新。建议下一章写船上试探。' }
      }
    ]
  },
  // chat（free agent）：一轮工具 + 两轮纯文本（CHAT_IN_QUEUE=0 时跳过，供 m4 直接 revise）
  // SUBAGENT=1 时截掉尾条纯文本（首条 chat 固定吃 2 项，防止子代理交换错位），后接父→查员交换
  ...(process.env.CHAT_IN_QUEUE === '0'
    ? []
    : process.env.SUBAGENT === '1'
      ? [CHAT_TAIL[0], CHAT_TAIL[1]]
      : CHAT_TAIL),
  // SUBAGENT=1：父派只读调查员 + 子静默执行 + 结论回父
  ...(process.env.SUBAGENT === '1' ? SUB_QUEUE : []),
  // revise（独立 job kind=revise，genRevisePlan 吃 JSON plan：一命中一未命中）
  REVISE_PLAN,
  // review（七维章审读）
  REVIEW_JSON,
  // diagnose（问导演）
  DIAGNOSE_JSON
]
let callSeq = 0
const FINAL_QUEUE = process.env.AGENT_MODE ? AGENT_QUEUE : QUEUE

let served = 0
// 可选钩子（默认关闭，不影响其它冒烟）：STUB_DUMP=把每个请求体追加到文件；STUB_FAIL_TIMES=让第 N 次请求返回 500
const failTimes = (process.env.STUB_FAIL_TIMES ?? '').split(',').filter(Boolean).map(Number)
// 旁路：后台记忆调用（章后合并前情梗概 / 改稿后重写章纪要 / 章后抽事件时间线）与 agent 主链路并发到达，
// 不能吃队列——按系统提示首行的身份直接应答，不占队列、不计调用序号。
// 身份行定义在 src/main/director/storyRecap.ts、src/main/director/archive.ts、src/main/director/consolidate.ts、src/main/director/consolidation.ts 与 src/main/director/styleProfile.ts，改了要同步这里。
const SIDE_ROUTES = [
  {
    mark: '你是前情梗概维护员',
    text: JSON.stringify({
      plot: '林岸雾夜藏身雾津港七号泊位，借码头异响引开盐帮巡逻，藏进蔗糖筐随货船离港。',
      foreshadowsOpen: '断刀的来历——刀柄上被磨掉一半的「沈」字，父亲至死不解释。',
      foreshadowsResolved: '',
      relations: '林岸与蓑衣老船工：同行但互相警惕。',
      timePlace: '夜，离港的货船蔗糖舱。'
    })
  },
  {
    mark: '你是章纪要维护员',
    // 与队列里 commit_chapter 的纪要故意不同：冒烟靠「纪要变了」判断改稿后确实刷新了
    text: JSON.stringify({
      summary: '【改稿后】林岸借码头异响脱身，藏进蔗糖筐随船离港；老船工下舱点破悬赏。'
    })
  },
  {
    // 原句出自 DRAFT（去掉负向词后仍逐字在正文里）：系统核对原句确在正文里才落库
    mark: '你是全书档案维护员',
    text: JSON.stringify({
      events: [
        {
          type: 'place',
          characters: ['林岸'],
          place: '雾津港七号泊位',
          desc: '林岸半夜藏身七号泊位的缆桩后。',
          evidence: '林岸蹲在七号泊位的缆桩后面，把断刀往怀里又拢了拢。'
        }
      ]
    })
  },
  {
    // 已知清单补问（整章没抽到「得知」时追加的一次后台调用）：这套只验主链路，回空即可
    mark: '你是人物所知记录员',
    text: JSON.stringify({ learned: [] })
  },
  {
    // 纪要对照原文校对（阶段三，入书后与取写作上下文后的后台调用）：这套只验主链路，纪要不动
    mark: '你是章纪要校对员',
    text: JSON.stringify({ fixes: [] })
  },
  {
    // 巩固任务（阶段三，审计出完报告后）：这套不走审计的巩固，回空即可
    mark: '你是设定巩固员',
    text: JSON.stringify({ inconsistencies: [], newCards: [] })
  },
  {
    // 巩固时整份重建前情梗概（阶段三）：给一份合格的（主线脉络非空、至少三段有内容），免得被当成不合格丢掉
    mark: '你是前情梗概重建员',
    text: JSON.stringify({
      plot: '林岸雾夜藏身雾津港七号泊位，藏进蔗糖筐随货船离港。',
      relations: '林岸与蓑衣老船工：同行但互相警惕。',
      timePlace: '夜，离港的货船蔗糖舱。'
    })
  },
  {
    // 巩固时刷新文风画像（阶段三）：原句出自 DRAFT（系统核对原句确在近几章节选里才留这条）
    mark: '你是文风画像师',
    text: JSON.stringify({
      points: [
        {
          text: '短句为主，情绪藏在动作里。',
          evidence: '林岸把呼吸压到最缓，整个人贴进缆桩的影子里。'
        }
      ]
    })
  },
  {
    // 审读的「风格」一节（阶段三，审读主调用之后另调一次）：第一条原句出自改稿后的正文（核对通过），
    // 第二条是编的（系统核对对不上就丢）——m4 靠它验证风格节的引句核对
    mark: '你是文风审读员',
    text: JSON.stringify({
      level: 'warn',
      overall: '整体贴合冷硬短句，个别比喻偏软。',
      findings: [
        { quote: '光晕被雾泡开，像化开的盐雾', comment: '比喻偏软，与冷硬短句略有出入。' },
        { quote: '这句原话本章正文里没有', comment: '编出来的偏离。' }
      ],
      suggestions: ['结尾一句改成动作收束。']
    })
  }
]
/** 请求的 system 提示（没有或解析失败回空串） */
const systemOf = (body) => {
  try {
    const system = JSON.parse(body).messages?.find((m) => m.role === 'system')?.content
    return typeof system === 'string' ? system : ''
  } catch {
    return ''
  }
}
/** 命中旁路返回应答文本，否则 null（照常吃队列） */
const sideRoute = (body) => {
  const system = systemOf(body)
  return system ? (SIDE_ROUTES.find((r) => system.includes(r.mark))?.text ?? null) : null
}
// 子智能体的调用：写作子智能体 / 只读调查员与主智能体并发嵌套到达，按 system 身份行进各自的队列，
// 不吃主队列（队列空了回空 JSON，与主队列同款）。
// 身份行分别定义在 src/main/agent/writer.ts 与 src/main/agent/loop.ts，改了要同步这里。
const SUB_QUEUES = [
  { mark: WRITER_MARK, name: '写手', queue: WRITER_QUEUE },
  { mark: RESEARCH_MARK, name: '调查员', queue: RESEARCH_QUEUE }
]
const describe = (item) =>
  typeof item === 'object' ? `tool_calls→${item.tool_calls.map((t) => t.name).join(',')}` : 'text'
/** 按预设应答一次（SSE）：对象=工具调用，字符串=纯文本 */
const sendItem = (res, item) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
  const send = (delta, finish) =>
    res.write(
      `data: ${JSON.stringify({
        model: 'stub-model',
        choices: [{ delta, ...(finish ? { finish_reason: finish } : {}) }],
        ...(finish ? { usage: { prompt_tokens: 100, completion_tokens: 300 } } : {})
      })}\n\n`
    )
  if (typeof item === 'object' && item.tool_calls) {
    // 工具调用响应：一次性给完整 tool_calls（llmOpenai 按 index 累积）
    callSeq += 1
    const fn = item.tool_calls.map((t, i) => ({
      index: i,
      id: `call_${callSeq}_${i}`,
      type: 'function',
      function: { name: t.name, arguments: JSON.stringify(t.arguments ?? {}) }
    }))
    send({ role: 'assistant', tool_calls: fn })
    send({}, 'tool_calls')
  } else {
    const text = typeof item === 'string' ? item : ''
    for (let i = 0; i < text.length; i += 40) send({ content: text.slice(i, i + 40) })
    send({}, 'stop')
  }
  res.write('data: [DONE]\n\n')
  res.end()
}
const server = createServer((req, res) => {
  if (req.method === 'GET' && req.url?.endsWith('/models')) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'stub-model' }] }))
    return
  }
  if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
    res.writeHead(404)
    res.end('not found')
    return
  }
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    served += 1
    if (process.env.STUB_DUMP) appendFileSync(process.env.STUB_DUMP, `${body}\n`)
    if (failTimes.includes(served)) {
      console.log(`[stub] call #${served} 注入失败`)
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'stub injected failure' } }))
      return
    }
    const side = sideRoute(body)
    if (side !== null) {
      console.log(`[stub] 旁路应答（剩余 ${FINAL_QUEUE.length} 不变）`)
      sendItem(res, side)
      return
    }
    const sub = SUB_QUEUES.find((q) => systemOf(body).includes(q.mark))
    if (sub) {
      const item = sub.queue.length ? sub.queue.shift() : '{}'
      console.log(
        `[stub] call #${served} ${sub.name}队列 (剩余 ${sub.queue.length}) ${describe(item)}`
      )
      sendItem(res, item)
      return
    }
    const item = FINAL_QUEUE.length ? FINAL_QUEUE.shift() : '{}'
    console.log(`[stub] call #${served} (剩余 ${FINAL_QUEUE.length}) ${describe(item)}`)
    sendItem(res, item)
  })
})
const PORT = Number(process.env.STUB_PORT ?? 3923)
server.listen(PORT, '127.0.0.1', () => console.log(`[stub] M3 联调 stub 就绪 :${PORT}`))
