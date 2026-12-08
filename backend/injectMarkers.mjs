/**
 * 注入消息的**唯一登记处 + 唯一判据**。
 *
 * 为什么单独成文件：这份判据有两个消费者，而它们**必须完全同口径** ——
 *   ① `server.ts`：轮次投影（`buildTurns` 的 `userTurnNoAt`）/ 删除轮 / 派活 / 上下文清洗
 *      ——决定"哪些 user 消息不算真实轮"；
 *   ② `sessionIndexCore.mjs`：建搜索索引时给每条消息打 `turn_no`。
 * 一旦两边判据不同，搜索结果里的"第 N 轮"就和界面上的"第 N 轮"对不上 ⇒ 点搜索结果跳到**错误的轮**。
 * ★1130 实测踩到过：同一个会话 API turnIndex `20/21/22/23/24` vs 索引 turn_no `25/26/31/38/43`
 * （差值递增 = 注入消息被索引算进了轮号）。
 *
 * 约定：**所有系统注入消息都以【…】开头，新加注入只改这一张表**（INJECT_MARKERS）。
 * 前缀与判定、结构化 kind、界面标签，三者同一行对齐。
 */

/**
 * 拼进「用户消息正文」的所有注入块 —— **唯一清单**，`stripInjectedLines` 由它驱动。
 *
 * 为什么要有这张表：注入块是"只给模型看的上下文"，落盘必须只剩用户原话（否则气泡里露出
 * 系统提示词/记忆/档案卡）。但拼入点在 `server.ts` 里有十几处，剥离规则原来是**手写的一长串
 * replace**，两边各自维护 ⇒ 必然漂移（实测漏过：`[系统提示：场景 = QQ单聊…]` 整段画成用户气泡，
 * 会话 8daa099c；`【核心记忆速查】` 露过一次；前端还漏了 5 个前缀）。
 *
 * 约定：**新增任何注入块 ⇒ 必须在这里加一行**（rule 是"从行首开始要吃掉的部分"）。
 * `assertInjectedPrefixes`（server.ts 用）会在开发期把"拼了却没登记"的块喊出来。
 */
/** ★1133：`[验收结果]` 块末尾那句固定文案 —— **拼装（server.ts）和剥离（这里）共用同一常量**。
 *  脆弱点实测（_t_strip_fragile）：这里写死句子时，谁改了 server.ts 的文案，剥离规则就静默失效
 *  （实测「⚠️ 本轮验收不通过」→ 剩 80 字漏出）。两边同源才不会漂。
 *  ⚠️ 改这句文案时**必须**同时跑 `injectMarkers.test.ts`。 */
export const VERIFY_FAIL_MARK = '⚠️ 验收未通过'

/** 「下一个注入块从这一行开始」的判据 —— 多行块剥离的通用右边界。
 *
 *  ★1133 关键修正：左边**只认已知的注入前缀**，不能写成 `\n\[字母`。
 *  实测教训：`【后台任务通知】` 的正文里常有 `[err] xxx`（命令报错输出），
 *  用宽松边界会把它当成"下一个块"⇒ 只吃一半，剩下半截报错仍画成用户气泡（49 → 16 条就是卡在这）。
 *
 *  ⚠️ 故意不含 `$`（末尾）：`[验收结果]` 的兜底规则一旦把"末尾"当边界，
 *  在没有后续注入块时就会把**用户原话**也吃掉（测试 injectMarkers.test.ts 当场抓到）。
 *  需要"吃到末尾"的块（如尾部速查）用下面的 `NEXT_BLOCK_OR_END`。
 */
const KNOWN_PREFIXES = String.raw`\[(?:模式:|记忆召回|技能指令|项目档案卡|上下文|常驻记忆|强化记忆|强化知识|用户画像|项目记忆|项目知识|目标锚点|验收结果|定时任务|技能:|系统提示)|【(?:核心记忆速查|后台任务通知|自动续跑|交接|成员中断|/imagine|用户画像|项目记忆)`
const NEXT_BLOCK = String.raw`(?=\n(?:` + KNOWN_PREFIXES + '))'
/** 同上，但允许"到末尾"（只给**确定拼在消息尾部**的块用） */
const NEXT_BLOCK_OR_END = String.raw`(?=\n(?:` + KNOWN_PREFIXES + ')|$)'

const TEXT_INJECT_RULES = [
  /* 单行块：整行都是注入（含说明文字），连同换行一起吃掉 */
  /^\[模式:[^\]]+\][^\n]*\n?/,
  /^\[记忆召回\][^\n]*\n?/,
  /^\[技能指令\][^\n]*\n?/,
  /^\[项目档案卡\][^\n]*\n?/,
  /^\[上下文\][^\n]*\n?/,
  /* 多行列表块：标题行 + 紧随其后的「- xxx」条目 */
  /^\[常驻记忆\][^\n]*\n?(?:- [^\n]*\n?)*/,
  /^\[强化记忆\][^\n]*\n?(?:- [^\n]*\n?)*/,
  /^\[强化知识\][^\n]*\n?(?:- [^\n]*\n?)*/,
  /* ★1126：画像 / 项目记忆 / 项目知识 —— 本轮新加的三块（漏登记 ⇒ 实测整段露在用户气泡里）。
     · 画像与项目记忆的条目用「· 」开头；项目知识用「- 」，另有「引用规则：/可搜范围：」两行 */
  /^\[用户画像\][^\n]*\n?(?:· [^\n]*\n?)*/,
  /^\[项目记忆\][^\n]*\n?(?:· [^\n]*\n?)*/,
  /^\[项目知识\][^\n]*\n?(?:(?:- |引用规则：|可搜范围：|要原文用)[^\n]*\n?)*/,
  /* ★1133（端到端扫真实落盘数据抓到的）：**全角 `【】` 系列注入**原来只登记了「核心记忆速查」一个，
     其余全部漏 —— 实测 473 条 user 消息里 49 条剥不干净，全是：
       【后台任务通知】(25) / 【自动续跑 · 后台任务完成】(28) / 【交接】(1) / 【成员中断】(1) / 【/imagine 直出】(1)
     这些是后端自动注入的"给模型看的通知"，落盘成 user 消息后在界面上会画成用户气泡。
     统一按「到下一个注入块或末尾」整体吃掉。
     ⚠️ 不加 `/^【[^】]+】/` 的过宽规则：`[[图片:0]` 这类占位符不该剥，且用户真可能手打【注意】开头。 */
  new RegExp('^【后台任务通知】[\\s\\S]*?' + NEXT_BLOCK_OR_END),
  new RegExp('^【自动续跑 · [^】]*】[\\s\\S]*?' + NEXT_BLOCK_OR_END),
  new RegExp('^【交接】[\\s\\S]*?' + NEXT_BLOCK_OR_END),
  new RegExp('^【成员中断】[\\s\\S]*?' + NEXT_BLOCK_OR_END),
  new RegExp('^【\\/imagine 直出】[\\s\\S]*?' + NEXT_BLOCK_OR_END),
  /* ★1133（扫安装版真实数据补的）：这几类同为"给模型看的通知"，落盘成 user 消息：
     【群聊插嘴】(68) / 【群聊插嘴·有人点名】(5) / 【团队回归】(28) / 【补充（主 agent）】(1) / 【值守任务 · …】 */
  new RegExp('^【群聊插嘴[^】]*】[\\s\\S]*?' + NEXT_BLOCK_OR_END),
  new RegExp('^【团队回归】[\\s\\S]*?' + NEXT_BLOCK_OR_END),
  new RegExp('^【补充（主 agent）】[\\s\\S]*?' + NEXT_BLOCK_OR_END),
  new RegExp('^【值守任务[^】]*】[\\s\\S]*?' + NEXT_BLOCK_OR_END),
  new RegExp('^【执行层任务[^】]*】[\\s\\S]*?' + NEXT_BLOCK_OR_END),
  /* ★g4：逐行剥（不做贪婪多行：回声里下一行可能正是用户正文） */
  /^\[目标锚点\][^\n]*\n?(?:(?:进度：|验收：|⚠️ 这是硬约束)[^\n]*\n?)*/,
  /* ★1133（老板实测"提示词还是泄露"，用他给的真实文本自测抓到的）：
     `[验收结果]` 是**多行块**：head → `末尾输出：` → **命令输出若干行** → `⚠️ 验收未通过：…`。
     原规则要求这两行**相邻**，中间一插命令输出就整段匹配失败 ⇒ 后面所有注入块全部漏进用户气泡。

     脆弱点自测（_t_strip_fragile）暴露的坑：**只按 ⚠️ 文案定位，文案一改就静默失效**
     （实测改成「本轮验收不通过」→ 剩 80 字漏出；整行删掉 → 剩 62 字）。
     所以做成**两级**：
       ① 精确：吃到 `⚠️ 验收未通过` 那行（常量与 server.ts 同源）；
       ② 兜底：吃不到就用「下一个注入块」当右边界 —— 不依赖任何文案。 */
  new RegExp('^\\[验收结果\\][\\s\\S]*?' + VERIFY_FAIL_MARK + '[^\\n]*\\n?'),
  new RegExp('^\\[验收结果\\][\\s\\S]*?' + NEXT_BLOCK),
  /^\[验收结果\][^\n]*\n?/,
  /* ★1124y【实测：IM 通道消息整段画成用户气泡】：`buildImContext` 会拼一段以 `[系统提示：`
     开头、以 `]` 结束的**多行块**（场景/成员/工作区/回复要求），随正文一起落盘。
     到 `]` 为止整体吃掉（块内不会出现用户正文；正文在 `]\n\n` 之后）。 */
  /^\[系统提示：[\s\S]*?\]\n*/,
  /* ★1124y：定时任务把「[定时任务「名字」· 每天 09:00] 」拼在 prompt 前面（server.ts 的 setTaskRunner） */
  /^\[定时任务「[^」]*」[^\]]*\]\s*/,
]

const SKILL_DISPLAY_MARK = /^\[技能:[^\]]*\]\s?/

/** 剥掉行首的注入行；用户气泡可保留技能标签，不保留技能指令。 */
export function stripInjectedLines(text, { keepSkillTag = false } = {}) {
  if (!text) return text
  let t = String(text)
  for (let i = 0; i < 12; i++) {   // 块变多了（记忆三块 + 锚点 + 验收 + 系统提示…）→ 上限给够
    let n = t
    for (const re of TEXT_INJECT_RULES) n = n.replace(re, '')
    if (!keepSkillTag) n = n.replace(SKILL_DISPLAY_MARK, '')
    /* ★1133：**每轮都要清前导空行**。原来只在循环结束后清一次 —— 那么"吃完一个多行块留下 \n"之后，
       下一轮的 `^\[上下文\]` 因行首是 \n 而匹配不上，循环直接 break，后面的块就漏了
       （实测：验收块吃掉、[上下文] 剩 29 字漏出）。 */
    n = n.replace(/^\n+/, '')
    if (n === t) break
    t = n
  }
  /* 剥完块之后，行首若只剩空行 —— 那是被剥掉的块留下的间隔，不是用户正文 */
  t = t.replace(/^\n+/, '')
  /* ★1015【#6 实测：发消息气泡里露出整段「【核心记忆速查】」—— 它由 `coreDigestLine()` 拼在**尾部**，
     多行块、全角括号，上面的行首剥离对它无效 ⇒ 按"标记 → 到末尾"整体裁掉（后面不会再有用户正文）。
     ★1133 脆弱点自测（_t_strip_fragile A1）：原来写死"到文本末尾"，一旦这决块后面还有内容，
     用户原话会被一起吃掉（实测确认）。改成「吃到下一个注入块或末尾」，多一层边界保护。 */
  t = t.replace(new RegExp('\\n*【核心记忆速查[^】]*】[\\s\\S]*?' + NEXT_BLOCK_OR_END), '')
  return t.trimEnd()
}

/** 开发期自检：这段文本开头是不是"没登记过的注入块"（【…】/[…] 开头但不是用户会打的字）。
 *  只喊不改数据 —— 新增注入忘了登记时，日志里能立刻看到是哪个前缀漏了。
 *  用途见 server.ts 落盘处（只在 NIS_INJECT_ASSERT=1 时调）。 */
export function unregisteredInjectPrefix(text) {
  const t = String(text || '').trimStart()
  const m = /^(【[^】]{1,24}】|\[[^\]]{1,24}\])/.exec(t)
  if (!m) return null
  const head = m[1]
  /* 登记过的（= stripInjectedLines 能吃掉）⇒ 返回 null */
  if (stripInjectedLines(t) !== t.trimEnd()) return null
  /* 消息类注入有自己的一套 INJECT_MARKERS（走 _inject 身份，不是正文剥离） */
  if (INJECT_MARKERS.some((x) => t.startsWith(x.prefix))) return null
  return head
}

/** ★1032-TM（P87，**第 1 步地基**）：注入消息的**唯一登记处** —— 前缀（=判定用）、结构化 kind、
 *  界面标签三者同一行对齐。原来只有一串前缀，界面标签由前端拿正则去聊正文里猜
 *  （`StreamTurn.noticeTitle`：`turnIndex===0` + `^【([^】]{1,12})】`）⇒ 同一件事两处判，
 *  正文格式一变就静默失配（"该弱的没弱、该有的没有"）。现在标签由后端给，前端不再解析正文。 */
export const INJECT_MARKERS = [
  /* ★1109（实测：对话流里还挂着一条「自动续跑」分隔）：
     label 给空串 ⇒ 前端按既有规则「没标签且没头像 ⇒ 不画段首」整条消失。
     ⚠️ 只清「自动续跑」这一类；后台任务通知/回访的标签有信息量，照旧。 */
  { prefix: '【自动续跑', kind: 'bg_resume', label: '' },
  /* ★1126：label 置空 —— 前缀是**身份判据**（`isInjectedUserMsg` 靠它认出"这不是用户说的"），
     不能为了去掉段首横线就把前缀删了（1124v 那么干过，结果通知被画成用户气泡）。
     横线由 label 控制：空标签 + 无头像 ⇒ 前端不画段首，与 1124v 想要的效果一致。 */
  { prefix: '【后台任务通知', kind: 'bg_notice', label: '' },
  { prefix: '【后台任务回访', kind: 'bg_revisit', label: '后台任务回访' },
  { prefix: '【分身回归', kind: 'clone_return', label: '分身回归' },
  { prefix: '【分身进度', kind: 'clone_progress', label: '分身进度' },
  { prefix: '【团队回归', kind: 'team_return', label: '团队回归' },
  { prefix: '【成员中断', kind: 'member_abort', label: '成员中断' },
  /* ★1124y：群聊插嘴（AI 主动在群里搭话）—— 它驱动一轮，但**不是用户发的**：
     落盘正文只留"群里 X 说了什么"，完整指令走 modelContext；这里登记成注入段，
     前端按通知显示（实测 357 条插嘴指令被画成用户气泡）。 */
  { prefix: '【群聊插嘴', kind: 'group_interject', label: '群聊插嘴' },
  { prefix: '【目标模式', kind: 'goal', label: '目标模式' },
  { prefix: '【团队结算异常', kind: 'team_settle_error', label: '团队结算异常' },
  /* ★1130（老板截图：这条内部指令直接露在正文里，还被画成蓝色用户气泡）：
     【待验收】只是叫醒主 agent 去汇报"有几单在等你验收"，用户不需要念这段指令 ——
     登记成注入段（label 空 = 不画段首），正文在投影里清空（见 server.ts 的 teamReturnPublicMessage）。 */
  { prefix: '【待验收', kind: 'team_awaiting', label: '' },
  /* ★1133（老板截图：自动派单那条长指令被画成蓝色用户气泡）：它同样是**给主 agent 的内部指令**，
     不是用户说的话。登记成注入段 ⇒ 投影里清正文（见 server.ts 的 teamReturnPublicMessage），
     界面只剩段首一条「自动派单」内联通知 —— 老板要的正是这个形态，不是用户通知。 */
  { prefix: '【自动派单', kind: 'auto_dispatch', label: '自动派单' },
]

export const INJECTED_USER_PREFIXES = INJECT_MARKERS.map((x) => x.prefix)

/** 这条消息是不是"系统注入的 user 消息"（= 不是用户说的话，不算真实轮）。 */
export function isInjectedUserMsg(m) {
  if (m?.role !== 'user') return false
  /* ★1025：**结构化优先** —— 消息带 `_inject` 就一定是注入，不再看正文写了什么
     （正文承载身份是 1025 之前的老毛病）。前缀匹配只服务"1025 之前落盘的老数据"。 */
  if (m?._inject) return true
  const raw = typeof m.content === 'string' ? m.content
    : Array.isArray(m.content) ? m.content.filter((c) => c?.type === 'text').map((c) => c.text || '').join('') : ''
  /* ★1004：判定前先剥行首注入行（[记忆召回] 等拼在最前面会挡住前缀匹配） */
  return INJECTED_USER_PREFIXES.some((pfx) => stripInjectedLines(raw).startsWith(pfx))
}
