/**
 * injectMarkers 剥离测试 —— **防"提示词漏进用户气泡"复发**。
 *
 * 为什么要有这份测试：注入块的拼装点散在 server.ts 十几处，剥离规则集中在 injectMarkers.mjs。
 * 两边一漂移，用户就会在气泡里看到系统提示词（已实测踩过三次：IM 场景块、【核心记忆速查】、
 * [验收结果] 带命令输出的多行块）。人眼复查靠不住，只能靠"每个块的真实形态 + 全部叠加"自动验。
 *
 * 新增任何注入块时：在 BLOCKS 里补一条它的**真实拼装形态**，跑这个测试。
 */
import assert from 'node:assert'
import { stripInjectedLines, unregisteredInjectPrefix } from './injectMarkers.mjs'

const USER = '用户原话：帮我看看这个问题'

/** 每个注入块的真实形态（照 server.ts 拼装代码写，别凭印象） */
const BLOCKS: Record<string, string> = {
  '系统提示(IM场景)': '[系统提示：场景 = QQ单聊，成员 = 张三，工作区 = D:\\x，回复要求 = 简短]\n',
  '技能标记': '[技能:browser,fs_read] ',
  '模式提示': '[模式:计划] 本轮请先给方案再动手\n',
  '技能指令': '[技能指令] 用户为本消息启用了技能：本轮动手前必须先调用 use_skill 加载，拿到返回的执行指令后严格照做\n',
  '项目档案卡': '[项目档案卡] 【项目档案】NIS-notes.md：8479 行 / 1573786 字符——别整份读｜· 各节行范围：项目约定 5-25 行｜· 关键约定：Node 不在 PATH\n',
  '上下文': '[上下文] 工作目录：C:\\Users\\x（产出与下载默认放这里）。当前占用约 33%。\n',
  '强化记忆': '[强化记忆] 用户手动钉住的记忆（每轮必读）\n- [偏好] 铁律：后端是唯一源（41563a）\n- [决策] 禁止兜底（8bda0c）\n',
  '用户画像': '[用户画像] 长期有效（每轮自动注入）\n· 说话风格：白话优先\n· 喜欢：实测数字\n',
  '项目记忆': '[项目记忆] 长期有效的环境与铁律\n· 环境：Node 在 D:\\nis0924\\toolchain\n· 铁律：改完必须重启\n',
  '常驻记忆': '[常驻记忆] 近3天的踩坑（按重要度）\n- [教训] 起 dev 壳必须隔离 NIS_*（7f59b0）\n',
  '强化知识': '[强化知识] 用户钉住的知识\n- [KB] 某条知识（kb_1）\n',
  '项目知识': '[项目知识] 项目「X」绑定的知识（共 2 条）\n- 条目一（kb_a）\n- 条目二（kb_b）\n引用规则：答完在正文里用 [[kb_id]] 标出处。\n可搜范围：本项目的知识分组。\n',
  '记忆召回': '[记忆召回]（自动检索的一行线索）相关记忆：「压缩：触发上限」(mem_67774015ff3b)\n',
  '目标锚点': '[目标锚点] 本任务目标：做某件事\n进度：3/6 步完成（当前：xxx）\n验收：xxx\n⚠️ 这是硬约束：每完成一步就 plan_write 更新\n',
  '验收结果(有输出)': '[验收结果] 命令：node tsc ⇒ 退出码 1（**未通过**）\n末尾输出：\nerror TS1234: xxx\nerror TS5678: yyy\n⚠️ 验收未通过：不许声称完成，要说明哪一步没过、下一步怎么改。\n',
  '验收结果(无输出)': '[验收结果] 命令：node tsc ⇒ 退出码 0（通过）\n',
  '验收结果(跳过)': '[验收结果] 命令：node tsc ⇒ 验收被跳过（并发收尾中）\n',
  '定时任务': '[定时任务「每日巡检」· 每天 09:00] ',
}

/* ① 每个块单独出现都能剥干净 */
for (const [name, blk] of Object.entries(BLOCKS)) {
  assert.strictEqual(stripInjectedLines(blk + USER), USER, `「${name}」单独出现时没剥干净`)
}

/* ② 真实场景：全部叠加（顺序同 server.ts 拼装），必须只剩用户原话 */
const stacked = [
  BLOCKS['系统提示(IM场景)'],
  BLOCKS['模式提示'],
  BLOCKS['技能指令'],
  BLOCKS['项目档案卡'],
  BLOCKS['上下文'],
  BLOCKS['强化记忆'],
  BLOCKS['用户画像'],
  BLOCKS['项目记忆'],
  BLOCKS['常驻记忆'],
  BLOCKS['强化知识'],
  BLOCKS['项目知识'],
  BLOCKS['记忆召回'],
  BLOCKS['目标锚点'],
  BLOCKS['验收结果(有输出)'],
  USER,
].join('')
assert.strictEqual(stripInjectedLines(stacked), USER, '全部叠加时没剥干净')

/* ③ 尾部【核心记忆速查】：拼在消息**末尾**（server.ts: finalMessage + '\n' + _dig），剥完必须只剩用户话 */
const withTail = USER + '\n【核心记忆速查（高频常用，可直接引用）】\n- [project_lesson] xxx\n'
assert.strictEqual(stripInjectedLines(withTail), USER, '尾部【核心记忆速查】没剥干净')

/* ④ 用户原话本身不能被误伤（含方括号的正文要保留） */
const keep = '用户说：[这不是注入] 只是普通方括号\n另外 [1] 这是列表序号'
assert.strictEqual(stripInjectedLines(keep), keep, '用户正文被误剥')

/* ⑤ 未登记前缀自检：新加的注入块如果忘了登记，这里要能喊出来 */
assert.ok(unregisteredInjectPrefix('[某个没登记的新块] 内容'), '未登记前缀没被识别')
assert.strictEqual(unregisteredInjectPrefix(USER), null, '用户正文被误判成注入')

/* ⑥ ★1133 脆弱点 A：`[验收结果]` 的 ⚠️ 文案改了也必须能剥干净（不能靠文案硬编码）
   —— 实测过：文案改成「本轮验收不通过」时，只按文案定位的版本会漏 80 字。 */
for (const marker of [
  '⚠️ 验收未通过：不许声称完成，要说明哪一步没过、下一步怎么改。',
  '⚠️ 本轮验收不通过：请复查。',
  '❌ 这次没有通过，请复查。',
  '',                                        // 整行删掉
]) {
  const txt = '[验收结果] 命令：node tsc ⇒ 退出码 1（**未通过**）\n末尾输出：\nerror TS1234\n' +
    (marker ? marker + '\n' : '') + '[上下文] 工作目录：C:\\x\n' + USER
  assert.strictEqual(stripInjectedLines(txt), USER, `⚠️ 文案为「${marker || '(空)'}」时没剥干净`)
}

/* ⑦ 脆弱点 B：验收输出里带方括号（编译错误常见 `[Error]`）不能被当块边界 */
assert.strictEqual(
  stripInjectedLines('[验收结果] 命令：x ⇒ 退出码 1（**未通过**）\n末尾输出：\n[Error] TS1\n[Error] TS2\n⚠️ 验收未通过：x\n[上下文] w\n' + USER),
  USER, '输出含 [Error] 行时没剥干净')

/* ⑧ 脆弱点 C：块之间没有空行（连续块）也必须剥干净 */
assert.strictEqual(
  stripInjectedLines('[强化记忆] x\n- [a] y\n[用户画像] z\n· 风格：简洁\n[上下文] w\n' + USER),
  USER, '连续块无空行时没剥干净')

/* ⑨ 脆弱点 D：`[验收结果]` 在**没有后续注入块**时，不能把用户原话当尾巴吃掉 */
assert.strictEqual(
  stripInjectedLines('[验收结果] 命令：node tsc ⇒ 退出码 0（通过）\n' + USER),
  USER, '验收块后面直接是用户话时被吃掉了')

console.log('✅ injectMarkers 剥离测试全部通过（' + (Object.keys(BLOCKS).length + 9) + ' 项）')
