/**
 * 孤儿修复幂等单测（★1208）。
 *
 * 为什么要它：孤儿修复（L4）补的 result 消息必须**自带稳定的 id**。
 * 没有 id 时 sessionStore 只能按内容哈希认它，而它的 timestamp 取 Date.now() —— 每次读盘都不同
 * ⇒ 身份每次都变 ⇒ 「这条补过了」永远判不出来 ⇒ 反复补、反复整段重写。
 * 实测代价：会话 d3ecd8b0 被灌到 119 万条 / 608 MB，后端整进程冻 58 分钟后堆到 4.5 GB OOM。
 *
 * 跑法：cd backend && node --import tsx/esm --test orphanRepair.test.mjs
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { repairOrphans, ORPHAN_MARK, ORPHAN_TEXT } from './orphanRepair.mjs'

/** 有 tool_use 无 result —— 走 block 形态（messages/DSH 格式），就是事故里那条 */
const withOrphan = () => [
  { id: 'u1', role: 'user', content: [{ type: 'text', text: 'go' }], timestamp: 1 },
  { id: 'a1', role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'fs_read' }], timestamp: 2 },
]

test('孤儿会被补一条「结果未知」', () => {
  const r = repairOrphans(withOrphan())
  assert.equal(r.repaired.length, 1)
  const patch = r.messages[r.messages.length - 1]
  assert.equal(patch.role, 'assistant')
  assert.equal(patch.content[0].type, 'tool_result')
  assert.equal(patch.content[0].toolUseId, 'call_1')
  assert.equal(patch.content[0].isError, true, '必须标成失败，否则卡片会被画成成功')
  assert.ok(String(patch.content[0].content).includes(ORPHAN_MARK))
})

test('★补出来的消息必须带 id，且只由 toolCallId 决定（与位置、时间无关）', () => {
  const patch = repairOrphans(withOrphan()).messages.slice(-1)[0]
  assert.equal(patch.id, 'm:toolResult:call_1', '没有 id 就是这次事故的起点')

  /* 前面塞几条消息改变位置，补出来的 id 不许变 */
  const longer = [{ id: 'x', role: 'user', content: [{ type: 'text', text: 'pad' }], timestamp: 0 }, ...withOrphan()]
  const patch2 = repairOrphans(longer).messages.slice(-1)[0]
  assert.equal(patch2.id, patch.id, '位置变了，id 不许变')
})

test('★幂等：修过一次再修一次，一条都不该再补（否则就是无限重写）', () => {
  const once = repairOrphans(withOrphan()).messages
  const twice = repairOrphans(once)
  assert.equal(twice.repaired.length, 0, '第二次读盘必须认得出"已经补过了"')
  assert.equal(twice.alreadyMarked, 1, '并且要能数出来这条是上次补的')
  assert.equal(twice.messages.length, once.length)
})

test('★反复读盘 20 轮，消息条数不许变（旧实现这里是翻倍）', () => {
  let msgs = withOrphan()
  for (let i = 0; i < 20; i++) msgs = repairOrphans(msgs).messages
  assert.equal(msgs.length, 3, '2 条原始 + 1 条补丁，永远不该再变')
})
