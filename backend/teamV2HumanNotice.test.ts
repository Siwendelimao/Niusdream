import test from 'node:test'
import assert from 'node:assert/strict'
import { buildAwaitingHumanNotice } from './teamV2HumanNotice.ts'

/* ★1128k（老板拍板 A）：成员交付后**停在待验收等人**这一类事实，原来一条通知都没有 ——
   结算只在"整批终结"发生，而 submitted 等人的单永远不会终结 ⇒ 主 agent 一声不吭
   （实测 #12/#13：交付后全日志只有一条 sessionLog，用户看到的就是"卡住"）。
   这里钉住那条提醒的文本口径：**每批一条，一条里列全部单**，且必须说清"没有任何自动动作"。 */

const row = (over: Partial<Parameters<typeof buildAwaitingHumanNotice>[0][number]> = {}) => ({
  requestId: 12, attemptId: 21, memberId: 'm1', memberName: '前端工程师#1',
  title: '写 docs/v2-check/repro-a.md（3 行以内）',
  reason: '需求单没有可执行判据（acceptance 是自然语言，不是 verify）',
  since: 1795855419065,
  ...over,
})

test('空列表直接拒绝：没有事实就没有通知（不许造一条空的唤醒）', () => {
  assert.throws(() => buildAwaitingHumanNotice([]), /没有待验收项/)
})

test('单条：带单号、标题、原因，并明确要求"用正文告诉用户"', () => {
  const text = buildAwaitingHumanNotice([row()])
  assert.match(text, /#12/)
  assert.match(text, /repro-a\.md/)
  assert.match(text, /没有可执行判据/)
  assert.match(text, /用正文告诉用户/)
  /* 不许替用户下结论，也不许重复派单 —— 这两句是给模型的硬约束，缺了就等于没约束。 */
  assert.match(text, /不要自行判过/)
  assert.match(text, /不要重复派单/)
})

test('多条合并成一条：条数写对，宁可一条说清也不要刷 N 条唤醒', () => {
  const text = buildAwaitingHumanNotice([row(), row({ requestId: 13, attemptId: 22, title: '写 docs/v2-check/repro-b.md' })])
  assert.match(text, /2 单/)
  assert.match(text, /#12/)
  assert.match(text, /#13/)
})

test('超长标题截断：通知不能因为一条标题把整段挤爆', () => {
  const text = buildAwaitingHumanNotice([row({ title: '写'.repeat(300) })])
  const line = text.split('\n').find(l => l.includes('#12'))!
  assert.ok(line.length < 220, `单行过长：${line.length}`)
  assert.match(line, /…/)
})

test('同一成员多单不重复列名，但两单都要在', () => {
  const text = buildAwaitingHumanNotice([row(), row({ requestId: 13, attemptId: 22 })])
  assert.equal((text.match(/前端工程师#1/g) || []).length, 2, '每单都要标出负责人')
})
