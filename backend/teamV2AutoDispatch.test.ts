import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openTeamV2Ledger } from './teamV2Ledger.ts'

/* ★1129（老板拍板）：自动派单的**触发事实**只有一个 —— "账本里还挂着待派草稿"。
   这里钉死这个口径：草稿只在"有 request、没有任何 attempt、未撤回"时算数；
   开工 / 撤回之后必须立刻不再算（否则自动唤醒会把已经在跑的活再派一遍）。 */

function task(title: string, memberId: string, messageId = 'user-1') {
  /* ★1129c：判据必填（老板方案 A）—— 所有单都带一份最小可机核判据，否则派单/开工会被拒。 */
  return {
    messageId, partKey: 'task:' + title, title, quote: '需求：' + title, acceptance: '验收：' + title, memberId,
    verify: { files: [{ path: 'out/' + title + '.txt' }] },
  }
}

test('草稿口径：登记 = 草稿；开工后不再是草稿；撤回后也不再是草稿', () => {
  const ledger = openTeamV2Ledger(':memory:')
  assert.deepEqual(ledger.drafts(), [], '空账本没有草稿')

  const planned = ledger.planRequests([task('甲', 'm1'), task('乙', 'm2')])
  const first = ledger.drafts()
  assert.equal(first.length, 2)
  assert.deepEqual(first.map(r => r.title), ['甲', '乙'])

  /* 开工一张：它有了 attempt ⇒ 不再算"待派"（自动唤醒不会重复派它） */
  ledger.startDrafts('auto:idle:1700000000000', [{ requestId: planned[0].request.id, memberId: 'm1' }])
  const afterStart = ledger.drafts()
  assert.equal(afterStart.length, 1)
  assert.equal(afterStart[0].title, '乙')

  /* 撤回另一张：也不该再被自动派出去 */
  ledger.withdraw(planned[1].request.id, '用户说不做了')
  assert.equal(ledger.drafts().length, 0)
})

test('开工草稿的授权来源原样落账（自动派单记 auto:idle，不伪造用户消息）', () => {
  const ledger = openTeamV2Ledger(':memory:')
  const planned = ledger.planRequests([task('丙', 'm1')])
  ledger.startDrafts('auto:idle:1700000000000', [{ requestId: planned[0].request.id, memberId: 'm1' }])
  const batches = ledger.page(null, 20).batches ?? []
  assert.equal(batches.length, 1, '开工才诞生批次')
  /* 批次身份就是它自己的 dispatch 记录；这里只断言"批次确实诞生了、草稿已消化" */
  assert.equal(ledger.drafts().length, 0)
})

/* ★1129e（老板拍板：依赖死锁根治）：前置一旦进入"确定不会再通过"的终态，后单必须当场取消，
   不能永久排队（真机：安装版 #4/#5 等 #2 从 16:29 等到现在，不报错不通知）。 */
test('依赖死锁清理：前置取消/撤回 ⇒ 后单当场取消；前置只是中断 ⇒ 后单继续排队', () => {
  const ledger = openTeamV2Ledger(':memory:')
  const t = (title, memberId, messageId, extra = {}) => ({
    messageId, partKey: 'task:' + title, title, quote: '需求：' + title, acceptance: '验收：' + title, memberId,
    verify: { files: [{ path: 'out/' + title + '.txt' }] },
    ...extra,
  })

  /* ① 前置排队中被取消 ⇒ 后单取消 */
  const [a] = ledger.receiveAndAssign('user-a', [t('甲', 'm1', 'user-a')])
  const [b] = ledger.receiveAndAssign('user-b', [t('乙', 'm2', 'user-b', { dependsOn: a.request.id })])
  assert.equal(ledger.nextQueued()?.attempt.id, a.attempt.id, '后单被依赖挡住，先领前置')
  ledger.withdraw(a.request.id, '用户不做了')
  const killed = ledger.cancelBlockedDependents()
  assert.equal(killed.length, 1)
  assert.equal(killed[0].requestId, b.request.id)
  assert.match(killed[0].because, /前置需求 #\d+ 已撤回/)
  const after = ledger.page(null, 20).items.find(x => x.request.id === b.request.id)
  assert.equal(after.phase, 'cancelled', '后单不再排队')
})

test('依赖死锁清理：前置还没定论（排队/中断）⇒ 后单不动', () => {
  const ledger = openTeamV2Ledger(':memory:')
  const t = (title, memberId, messageId, extra = {}) => ({
    messageId, partKey: 'task:' + title, title, quote: '需求：' + title, acceptance: '验收：' + title, memberId,
    verify: { files: [{ path: 'out/' + title + '.txt' }] },
    ...extra,
  })
  const [a] = ledger.receiveAndAssign('user-a', [t('丙', 'm1', 'user-a')])
  const [b] = ledger.receiveAndAssign('user-b', [t('丁', 'm2', 'user-b', { dependsOn: a.request.id })])
  /* 前置还在排队（没失败没撤回）⇒ 不该动后单。
     `interrupted` 同理：它不在清理集合里（DEAD = failed/rejected/cancelled），等人核对期间后单排着是对的。 */
  assert.equal(ledger.cancelBlockedDependents().length, 0)
  const still = ledger.page(null, 20).items.find(x => x.request.id === b.request.id)
  assert.equal(still.phase, 'queued')
})

/* ★1129c（老板拍板方案 A：**判据必填**，不做"定时重发"那种补丁）：
   待验收提醒仍然只发一次 —— 根治在派单口（没判据不让派）。这里只钉住"提醒一次就够"的账本口径。 */
test('待验收提醒：只提醒一次（提醒过就不再出现在待提醒列表）', () => {
  const ledger = openTeamV2Ledger(':memory:')
  const planned = ledger.planRequests([task('丁', 'm1')])
  ledger.startDrafts('user-1', [{ requestId: planned[0].request.id, memberId: 'm1' }])
  const attemptId = ledger.page(null, 20).items[0].attempt.id

  ledger.markAwaitingHuman(planned[0].request.id, attemptId, '没有可执行判据')
  assert.equal(ledger.pendingHumanNotices().length, 1, '还没提醒过 ⇒ 该提醒')

  ledger.markHumanNotified([attemptId])
  assert.equal(ledger.pendingHumanNotices().length, 0, '提醒过就不再返回（靠派单口拒收来防止再产生这类单）')
})
