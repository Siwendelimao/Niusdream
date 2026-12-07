import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { resolveTeamV2Intake } from './teamV2Intake.ts'
import { openTeamV2Ledger } from './teamV2Ledger.ts'
import { memberReportArtifact } from './teamV2Report.ts'

const first = { messageId: 'user-msg-7', partKey: 'sidebar', title: 'Fix sidebar', quote: '左栏状态不对', acceptance: 'Reconnect restores the correct state' }
const second = { ...first, partKey: 'usage', title: 'Fix usage', quote: '用量也不对' }

/* ★1128（老板拍板「按实际操作的项目的目录来」）：派单时声明的**项目根**是这一批单的唯一事实 ——
   成员沙箱、交付合并、验收判据都读它。没声明 = NULL（老账本语义：调用方按会话工作目录），
   这里不替历史猜一个根，也不在读取时补默认值。 */
test('the project root declared at dispatch is stored once and read back as the only root', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nis-team-v2-root-'))
  const board = openTeamV2Ledger(join(dir, 'ledger.sqlite'))
  try {
    const projectRoot = mkdtempSync(join(tmpdir(), 'nis-project-'))
    const [declared] = board.receiveAndAssign(first.messageId, [{ ...first, memberId: 'jo' }], projectRoot)
    assert.equal(board.rootOf(declared.request.id), projectRoot)
    const [undeclared] = board.receiveAndAssign('user-msg-8', [{ ...second, messageId: 'user-msg-8', memberId: 'lin' }])
    assert.equal(board.rootOf(undeclared.request.id), null)
  } finally {
    board.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('intake, sidebar execution fact, versioned acceptance and restart on one ledger', () => {
  const root = mkdtempSync(join(tmpdir(), 'nis-team-v2-'))
  const file = join(root, 'ledger.sqlite')
  let board = openTeamV2Ledger(file)
  try {
    const a = board.receive(first), b = board.receive(second)
    assert.deepEqual(board.receive(first), a)
    assert.throws(() => board.receive({ ...first, quote: 'different' }), /intake identity/)
    assert.deepEqual(board.list().map(row => [row.request.id, row.request.quote, row.phase]), [
      [a.id, first.quote, 'received'], [b.id, second.quote, 'received'],
    ])
    const initial = board.assign(a.id, 1, 'jo')
    const queued = board.assign(b.id, 1, 'jo')
    assert.throws(() => board.assign(a.id, 1, 'other'), /already assigned/)
    assert.deepEqual(board.runningMembers(), [])
    assert.throws(() => board.submit(a.id, initial.id, 'sha:old'), /已经不是你看的那一版|invalid team attempt/)
    board.start(a.id, initial.id)
    assert.throws(() => board.start(b.id, queued.id), /already running/)
    /* ★1130：runningMembers 现在多带一个 title 供成员卡显示「#单号 任务名」—— 这里只核执行三要素 */
    assert.deepEqual(board.runningMembers().map(row => ({ memberId: row.memberId, requestId: row.requestId, attemptId: row.attemptId })), [{ memberId: 'jo', requestId: a.id, attemptId: initial.id }])
    assert.throws(() => board.reviseAcceptance(a.id, 1, 'new criteria'), /Settle/)
    board.submit(a.id, initial.id, 'sha:old')
    assert.deepEqual(board.runningMembers(), [])
    assert.equal(board.list()[0].phase, 'submitted')
    assert.throws(() => board.verify(a.id, initial.id, 'sha:wrong', true, 'check passed'), /Invalid team verification/)
    board.verify(a.id, initial.id, 'sha:old', false, 'reconnect regression')
    const retry = board.assign(a.id, 1, 'lin')
    board.start(a.id, retry.id)
    board.start(b.id, queued.id)
    assert.equal(board.runningMembers().length, 2)
    assert.throws(() => board.verify(a.id, initial.id, 'sha:old', true, 'late'), /已经不是你看的那一版|Stale or invalid team attempt|Stale team request revision/)
    assert.throws(() => board.submit(a.id, queued.id, 'sha:wrong-request'), /已经不是你看的那一版|Stale or invalid team attempt|Stale team request revision/)
    board.submit(a.id, retry.id, 'sha:new')
    board.verify(a.id, retry.id, 'sha:new', true, '3 checks passed')
    board.fail(b.id, queued.id, 'build process stopped with exit 1')
    const updated = board.reviseAcceptance(a.id, 1, 'Also verify narrow viewport', { messageId: 'msg-a2', quote: 'also check the narrow viewport' })
    assert.equal(updated.id, a.id)
    assert.equal(updated.revision, 2)
    assert.throws(() => board.assign(a.id, 1, 'lin'), /已经不是你看的那一版|Stale or invalid team attempt|Stale team request revision/)
    assert.equal(board.receive(first).revision, 2)
    assert.throws(() => board.verify(a.id, retry.id, 'sha:new', true, 'again'), /已经不是你看的那一版|Stale or invalid team attempt|Stale team request revision/)
    board.close()
    board = openTeamV2Ledger(file)
    assert.deepEqual(board.list().map(row => row.phase), ['received', 'failed'])
    assert.deepEqual(board.attempts(a.id).map(run => [run.phase, run.artifact, run.evidence]), [
      ['rejected', 'sha:old', 'reconnect regression'], ['accepted', 'sha:new', '3 checks passed'],
    ])
    assert.deepEqual(board.runningMembers(), [])
  } finally {
    board.close()
    rmSync(root, { recursive: true, force: true })
  }
  assert.throws(() => openTeamV2Ledger(join(root, 'missing.sqlite')))
})

test('durable member report and submitted state commit together and are verifiable after reopen', () => {
  const root = mkdtempSync(join(tmpdir(), 'nis-team-v2-report-'))
  const file = join(root, 'ledger.sqlite')
  let board = openTeamV2Ledger(file)
  try {
    const request = board.receive(first)
    const attempt = board.assign(request.id, request.revision, 'm1')
    board.start(request.id, attempt.id)
    const text = '成员提交原文\n包含换行与原样空格。 '
    const artifact = memberReportArtifact('member-session', 'member-turn', text)
    assert.throws(() => board.submit(request.id, attempt.id, artifact), /Invalid durable member report/)
    assert.throws(() => board.submit(request.id, attempt.id, artifact, text.trim()), /Invalid durable member report/)
    assert.equal(board.reviewCandidate(request.id).phase, 'running')
    assert.equal(board.readDurableReport(attempt.id, artifact), null)
    board.submit(request.id, attempt.id, artifact, text)
    board.close()
    board = openTeamV2Ledger(file)
    assert.equal(board.reviewCandidate(request.id).phase, 'submitted')
    assert.equal(board.readDurableReport(attempt.id, artifact), text)
    assert.equal(board.readDurableReport(attempt.id, memberReportArtifact('member-session', 'another-turn', text)), null)
    assert.equal(board.readDurableReport(attempt.id + 1, artifact), null)
  } finally {
    board.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('stage report counts all current phases and excludes reviews bound to superseded evidence', () => {
  const board = openTeamV2Ledger(':memory:')
  try {
    const requests = Array.from({ length: 8 }, (_, i) => board.receive({ ...first, partKey: 'stage-' + i }))
    const [submitted, accepted, running, queued, failed, interrupted] = requests.slice(0, 6).map(r => board.assign(r.id, r.revision, 'm' + r.id))
    const receipt = { requestId: submitted.requestId, attemptId: submitted.id, artifact: 'submitted' }
    board.start(submitted.requestId, submitted.id, 'C:/fixture')
    board.submit(submitted.requestId, submitted.id, receipt.artifact)
    board.recordReview(receipt, null, { status: 'opinion', providerId: 'fixture', model: 'review', opinion: { status: 'supported', summary: 'not part of stage report' }, usage: null })
    assert.equal(board.stageReport().items[0].independentReview, 'supported')
    board.start(accepted.requestId, accepted.id)
    board.submit(accepted.requestId, accepted.id, 'accepted')
    board.verify(accepted.requestId, accepted.id, 'accepted', true, 'Report checked')
    board.start(running.requestId, running.id)
    board.start(failed.requestId, failed.id)
    board.fail(failed.requestId, failed.id, 'Run failed')
    board.interrupt(interrupted.requestId, interrupted.id, 'queued', 'Stopped')
    board.checkFile(receipt.requestId, receipt.attemptId, receipt.artifact, () => ({ kind: 'file-sha256', relativePath: 'a.txt', expected: 'x', actual: 'y', bytes: 1, outcome: 'mismatch' }))
    const one = board.stageReport()
    assert.deepEqual(Object.fromEntries(one.counts.map(row => [row.phase, row.count])), { accepted: 1, failed: 1, interrupted: 1, queued: 1, received: 2, running: 1, submitted: 1 })
    assert.deepEqual(one.items.map(r => r.phase), ['submitted', 'accepted', 'running', 'queued', 'failed', 'interrupted'])
    assert.equal(one.items[0].independentReview, null)
    assert.equal(one.items[0].lastFileCheck?.outcome, 'mismatch')
    assert.ok(!JSON.stringify(one).includes('not part of stage report'))
    assert.equal(one.items[3].requestId, queued.requestId)
    assert.equal(one.nextAfterId, requests[5].id)
    /* ★1124（老板拍板）：status 要带「每个成员最近一单」——主 agent 判断"新任务跟这成员上次有没有关联"靠它，
       rounds=3 且没过 ⇒ 下次派单前该换段。 */
    assert.deepEqual(one.members.map(m => m.memberId), ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'])
    assert.deepEqual(one.members.map(m => m.rounds), [1, 1, 1, 1, 1, 1])
    assert.equal(one.members[0].title, 'Fix sidebar')
    assert.equal(one.members[0].phase, 'submitted')
    const two = board.stageReport(one.nextAfterId!)
    assert.deepEqual(two.counts, one.counts)
    assert.deepEqual(two.items.map(r => r.requestId), requests.slice(6).map(r => r.id))
    assert.equal(two.nextAfterId, null)
    assert.throws(() => board.stageReport(-1), /cursor/)
    board.reviseAcceptance(accepted.requestId, accepted.revision, 'New criteria', { messageId: 'msg-revise', quote: 'new criteria please' })
    assert.equal(board.stageReport().items[1].phase, 'received')
    assert.equal(board.stageReport().counts.find(row => row.phase === 'received')?.count, 3)
  } finally { board.close() }
})

test('fence_hold persists OS process facts (pid + start stamp) and clears them on release', () => {
  const root = mkdtempSync(join(tmpdir(), 'nis-team-v2-fence-pid-'))
  const file = join(root, 'ledger.sqlite')
  let board = openTeamV2Ledger(file)
  try {
    const req = board.receive(first)
    const attempt = board.assign(req.id, req.revision, 'jo')
    board.start(req.id, attempt.id)
    /* 围栏拒绝时把"后端拉起过的进程"（pid + 启动戳）一起落库 —— 这是重启后唯一的 OS 事实来源。 */
    board.holdFence(req.id, attempt.id, '工具进程(pid 4242) 仍未交还工作区', [
      { pid: 4242, startStamp: '20261123-101500' },
      { pid: 4243, startStamp: null },
    ])
    const held = board.fenceHolds()
    assert.equal(held.length, 1)
    assert.equal(held[0].attempt.phase, 'interrupted')
    assert.deepEqual(held[0].pids, [
      { pid: 4242, startStamp: '20261123-101500' },
      { pid: 4243, startStamp: null },
    ], 'pid 与启动戳必须随围栏持久化（重启后靠它探活）')
    board.releaseFence(attempt.id, '围栏探针：OS 里已无该 pid')
    assert.equal(board.fenceHolds().length, 0)
  } finally { board.close() }
  /* 重开账本文件：解除后不许残留旧 pid（否则下次围栏会拿过期 pid 误判"还活着"）。 */
  board = openTeamV2Ledger(file)
  try {
    assert.equal(board.fenceHolds().length, 0, '重开后不该有围栏')
  } finally {
    board.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('acknowledge recovery must not close a fenced attempt (fence settles first)', () => {
  const board = openTeamV2Ledger(':memory:')
  try {
    const req = board.receive(second)
    const attempt = board.assign(req.id, req.revision, 'lin')
    board.start(req.id, attempt.id)
    /* 围栏：副作用未确认 ⇒ interrupted + fence_hold */
    board.holdFence(req.id, attempt.id, '工具进程(pid 4242) 仍未交还工作区', [{ pid: 4242, startStamp: 'x' }])
    assert.equal(board.fenceHolds().length, 1)
    /* 人工确认恢复：这条**不进人工核对阶段** —— 仍待在待核列表里，状态也不许转 failed */
    board.acknowledgeRecovery(board.pendingRecoveryAttempts(), '老板', '人工看过，报告没交付')
    const row = board.list().find(r => r.request.id === req.id)
    assert.equal(row.phase, 'interrupted', '有围栏时不得转 failed：' + row.phase)
    assert.equal(board.fenceHolds().length, 1, '围栏不许被人工确认消掉')
    assert.deepEqual(board.pendingRecoveryAttempts(), [attempt.id], '围栏未解除 ⇒ 仍必须留在待核列表')
    /* 围栏按 OS 事实解除（fence_release 留证）→ **只**解除围栏；人工还没核对，所以仍待核 */
    board.releaseFence(attempt.id, '围栏探针：OS 里已无该 pid')
    assert.equal(board.fenceHolds().length, 0)
    assert.deepEqual(board.pendingRecoveryAttempts(), [attempt.id], '★OS 退出不等于人工已核对：围栏解除后仍必须待在核列表')
    assert.equal(board.list().find(r => r.request.id === req.id).phase, 'interrupted', '★围栏解除后不许自动转 failed（人工还没核）')
    assert.equal(board.fenceReleases().length, 1, '必须留下"副作用已按 OS 事实清理"的证据')
    /* 人工核对之后才允许落成"失败、可重派" */
    const reviewed = board.acknowledgeRecovery(board.pendingRecoveryAttempts(), '老板', '人工核对：报告未交付、副作用已清理')
    assert.equal(reviewed, 1, '人工核对应如实报出核了几条')
    assert.deepEqual(board.pendingRecoveryAttempts(), [], '人工核对后才不该再待核')
    assert.equal(board.list().find(r => r.request.id === req.id).phase, 'failed', '人工核对后应为可重派的 failed')
  } finally { board.close() }
})

test('submitWithNotes is atomic: report + settlement + note consumption all-or-nothing', () => {
  const board = openTeamV2Ledger(':memory:')
  try {
    const req = board.receive(first)
    const attempt = board.assign(req.id, req.revision, 'jo')
    board.start(req.id, attempt.id)
    const n1 = board.addNote({ requestId: req.id, messageId: 'n1', quote: '补充', text: '第一条补充' })
    const n2 = board.addNote({ requestId: req.id, messageId: 'n2', quote: '补充', text: '第二条补充' })
    assert.equal(board.pendingNotes(req.id, attempt.id).length, 2)

    /* 正常交付：报告 + 结算 + 两条收件，一个事务全成立 */
    const artifact = memberReportArtifact('child', attempt.id + '', '最终报告正文')
    board.submitWithNotes(req.id, attempt.id, artifact, '最终报告正文', [n1.id, n2.id])
    assert.equal(board.list().find(r => r.request.id === req.id).phase, 'submitted')
    assert.equal(board.pendingNotes(req.id, attempt.id).length, 0, '交付后收件必须已消费')
    assert.equal(board.readDurableReport(attempt.id, artifact), '最终报告正文', '报告必须已落库')

    /* 原子性：传一条**不属于本 attempt** 的收件 ⇒ 整个事务回滚（报告也不许落） */
    const req2 = board.receive(second)
    const a2 = board.assign(req2.id, req2.revision, 'lin')
    board.start(req2.id, a2.id)
    const own = board.addNote({ requestId: req2.id, messageId: 'x', quote: '补充', text: '第二单自己的补充' })
    const artifact2 = memberReportArtifact('child', a2.id + '', '第二单报告')
    assert.throws(() => board.submitWithNotes(req2.id, a2.id, artifact2, '第二单报告', [n1.id]), /does not belong/)
    assert.equal(board.list().find(r => r.request.id === req2.id).phase, 'running', '失败后第二单仍 running（没被结算）')
    assert.equal(board.pendingNotes(req2.id, a2.id).length, 1, '失败后收件仍 pending（没被吃掉）')
    assert.equal(board.readDurableReport(a2.id, artifact2), null, '失败后报告不许落库')
  } finally { board.close() }
})

test('holdFenceOnInterrupted puts a persistent fence on an already-interrupted attempt', () => {
  const board = openTeamV2Ledger(':memory:')
  try {
    const req = board.receive(first)
    const attempt = board.assign(req.id, req.revision, 'jo')
    board.start(req.id, attempt.id)
    /* 先模拟"工具启动即预登记"，再模拟后端退出把它变 interrupted */
    board.noteAttemptPid(attempt.id, 4242, 'ft-a')
    board.noteAttemptPid(attempt.id, 4243, 'ft-b')
    assert.equal(board.attemptPids(attempt.id).length, 2, '预登记必须落在 attempt 名下')
    board.recoverAfterOwnerExit()
    assert.equal(board.list().find(r => r.request.id === req.id).phase, 'interrupted')
    assert.equal(board.fenceHolds().length, 0, '普通重启不该自动挂围栏（默认语义不变）')

    /* 重启复核发现"还有活的" ⇒ 补登记围栏，且只留活的那些 */
    const ok = board.holdFenceOnInterrupted(attempt.id, '重启复核：仍有进程存活', [{ pid: 4242, startStamp: 'ft-a' }])
    assert.equal(ok, true)
    const held = board.fenceHolds()
    assert.equal(held.length, 1)
    assert.deepEqual(held[0].pids, [{ pid: 4242, startStamp: 'ft-a' }], '死掉的 pid 不该继续挂在围栏上')
    assert.equal(board.list().find(r => r.request.id === req.id).phase, 'interrupted', '补登记不改 phase')
    assert.equal(board.needsRestartReview(), true, '有围栏时仍在待对账')
  } finally { board.close() }
})

test('proc intent: spawn-before-pid fact survives a crash and is cleared by review', () => {
  const board = openTeamV2Ledger(':memory:')
  try {
    const req = board.receive(first)
    const attempt = board.assign(req.id, req.revision, 'jo')
    board.start(req.id, attempt.id)

    /* ★1124：spawn 之前先落意图 —— pid 还不存在，但账本已经有这件事 */
    const token = 'host#intent-1'
    assert.ok(board.beginProcIntent(attempt.id, token, 'run_command') !== null, '在跑的单必须能落意图')
    assert.deepEqual(board.unboundProcIntents(attempt.id).map(i => i.tool), ['run_command'], 'pid 未知的意图必须留痕')
    assert.equal(board.procIntents(attempt.id).length, 1)
    assert.equal(board.procIntents(attempt.id)[0].pid, null, '还没拿到 pid 就是 null（不伪造）')

    /* 后端在"进程已起、pid 还没落库"之间被 SIGKILL ⇒ 意图仍是 pid 未知 */
    board.recoverAfterOwnerExit()
    assert.equal(board.list().find(r => r.request.id === req.id).phase, 'interrupted')
    assert.equal(board.unboundProcIntents(attempt.id).length, 1, '崩溃后这条"未知副作用"必须还在（这是堵口的事实来源）')

    /* 人工核对放行 ⇒ 意图随之结清（否则这单永远算未确认） */
    assert.equal(board.clearProcIntents(attempt.id), 1)
    assert.equal(board.unboundProcIntents(attempt.id).length, 0)
  } finally { board.close() }
})

test('proc intent: pid binding, end, and no intent for a settled attempt', () => {
  const board = openTeamV2Ledger(':memory:')
  try {
    const req = board.receive(first)
    const attempt = board.assign(req.id, req.revision, 'jo')
    board.start(req.id, attempt.id)

    const token = 'host#intent-2'
    board.beginProcIntent(attempt.id, token, 'run_command')
    assert.equal(board.bindProcIntent(attempt.id, token, 5150), true, '拿到 pid 必须能补回同一行')
    assert.equal(board.unboundProcIntents(attempt.id).length, 0, '补过 pid 就不再是"未知"')
    assert.deepEqual(board.procIntents(attempt.id).map(i => i.pid), [5150])
    assert.equal(board.bindProcIntent(attempt.id, token, 5151), false, '同一行不许被改写（第二个 pid 不是它的）')
    assert.equal(board.endProcIntent(token), true, '进程结束要能删掉意图')
    assert.equal(board.procIntents(attempt.id).length, 0)

    /* 单已交付（终态）⇒ 不再落意图，也不伪造 */
    board.submit(req.id, attempt.id, 'sha:done')
    assert.equal(board.beginProcIntent(attempt.id, 'host#intent-3', 'run_command'), null, '终态单不许再落意图')
    assert.equal(board.procIntents(attempt.id).length, 0)
  } finally { board.close() }
})

test('the work panel page is newest-first and pages back towards older requests', () => {
  const board = openTeamV2Ledger(':memory:')
  try {
    const a = board.receive({ ...first, partKey: 'p1', title: 'one' })
    const b = board.receive({ ...first, partKey: 'p2', title: 'two' })
    const c = board.receive({ ...first, partKey: 'p3', title: 'three' })
    /* 第一页（没有游标）= 最新那批，顺序就是后端给的顺序，前端不再自己倒序。 */
    const page1 = board.page(null, 2)
    assert.deepEqual(page1.items.map(row => row.request.id), [c.id, b.id])
    assert.equal(page1.nextBeforeId, b.id, '游标是本页最小 id')
    /* 往回翻 = 更老的一批；到头了就没有游标（前端据此收起「加载更多」）。 */
    const page2 = board.page(page1.nextBeforeId, 2)
    assert.deepEqual(page2.items.map(row => row.request.id), [a.id])
    assert.equal(page2.nextBeforeId, null)
    /* 游标非法要当场拒，不能悄悄当成第一页。 */
    assert.throws(() => board.page(0, 2), /Invalid team work page cursor/)
    assert.throws(() => board.page(1.5, 2), /Invalid team work page cursor/)
  } finally { board.close() }
})

/* ★1128（结构不变量，施工单任务 07）：**前置没有可执行判据 ⇒ 不许建依赖**。
   理由不是洁癖：accepted 只有「人点通过」和「自动验收通过」两条路，后者要求前置有判据 ——
   所以「没判据的前置 + 依赖它的后置」= 后置永久阻塞，而且没人知道为什么。
   拒绝点只在 linkDependency（唯一写边口），receiveAndAssign 的 atomic 会让整批回滚。 */
test('a dependency on a request without executable criteria is refused, and the batch rolls back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nis-team-v2-deps-'))
  const board = openTeamV2Ledger(join(dir, 'ledger.sqlite'))
  try {
    const verify = JSON.stringify({ files: [{ path: 'a.md', contains: 'x' }] })
    const before = board.list().length
    assert.throws(() => board.receiveAndAssign(first.messageId, [
      { ...first, memberId: 'jo' },
      { ...second, memberId: 'lin', after: 1 },
    ]), /没有可执行判据/)
    assert.equal(board.list().length, before, '整批回滚：一条 request 都不许留')
    /* 前置补上判据之后，同样的依赖就成立。 */
    const rows = board.receiveAndAssign(first.messageId, [
      { ...first, memberId: 'jo', verify },
      { ...second, memberId: 'lin', after: 1, verify },
    ])
    assert.equal(rows.length, 2)
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }) }
})

/* ★1128（打回噪音的回归夹具）：打回 + 重派必须是**一个原子事实**。
   旧写法 verify(false) 与 assign 分为两个事务，中间账本处于"这一批全部 stopped"
   ⇒ settleBatch 认为批次终结 → 每次打回都结算并投递一张回归卡（实测 3 连打 = 3 张卡）。
   rework 在一个事务里完成，提交时已是"新 attempt queued"，批次没有终结，不该有结算。 */
test('rework is one atomic fact: a rejected attempt plus its replacement never settles the batch', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nis-team-v2-rework-'))
  const board = openTeamV2Ledger(join(dir, 'ledger.sqlite'))
  try {
    const [row] = board.receiveAndAssign(first.messageId, [{ ...first, memberId: 'jo' }])
    board.start(row.request.id, row.attempt.id)
    board.submit(row.request.id, row.attempt.id, 'sha:1')
    const next = board.rework(row.request.id, row.attempt.id, 'sha:1', 'first attempt did not pass', 'jo')
    assert.equal(next.phase, 'queued', '打回必须立刻排出新尝试')
    board.settleStages()   // 宿主在每次提交后跑的那一次（等同 onCommittedChange）
    assert.equal(board.latestSettlementId(), 0, '批里有排队中的新尝试 ⇒ 批次没终结 ⇒ 不许结算')
    /* 三次打回用完后判 rejected（不再重派）：这才是批次终结，必须有且只有一次结算。 */
    let current = next
    for (let i = 0; i < 2; i++) {
      board.start(row.request.id, current.id)
      board.submit(row.request.id, current.id, 'sha:' + (i + 2))
      current = board.rework(row.request.id, current.id, 'sha:' + (i + 2), 'again failed', 'jo')
    }
    board.start(row.request.id, current.id)
    board.submit(row.request.id, current.id, 'sha:4')
    board.verify(row.request.id, current.id, 'sha:4', false, 'three rounds exhausted', 'delivery')
    board.settleStages()
    assert.equal(board.latestSettlementId(), 1, '真正终结时只结算一次')
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }) }
})

/* ★1128（施工单 08）：**草稿不会自己跑**。只建 request，不建 attempt、不建 batch；
   开工（startDrafts）才是第二个显式动作，batch 在那一刻才诞生。 */
test('drafts never run by themselves; starting them is an explicit second action', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nis-team-v2-draft-'))
  const board = openTeamV2Ledger(join(dir, 'ledger.sqlite'))
  try {
    const verify = { files: [{ path: 'a.md', contains: 'x' }] }
    const drafts = board.planRequests([{ ...first, verify }, { ...second, verify }])
    assert.equal(drafts.length, 2)
    assert.equal(board.nextQueued(), undefined, '草稿不许被调度器领走')
    assert.deepEqual(board.list().map(r => r.phase), ['received', 'received'])
    /* 同一批重复登记：幂等，不重复建单。 */
    const again = board.planRequests([{ ...first, verify }])
    assert.equal(again[0].created, false)
    assert.equal(again[0].request.id, drafts[0].request.id)
    /* 开工：一次两条，带依赖。 */
    const started = board.startDrafts(first.messageId, [
      { requestId: drafts[0].request.id, memberId: 'jo' },
      { requestId: drafts[1].request.id, memberId: 'lin', after: 1 },
    ])
    assert.equal(started.items.length, 2)
    assert.equal(started.items[0].attempt.phase, 'queued')
    assert.equal(board.nextQueued()?.attempt.id, started.items[0].attempt.id)
    /* 已开工的不能重复开工。 */
    assert.throws(() => board.startDrafts(first.messageId, [{ requestId: drafts[0].request.id, memberId: 'jo' }]), /已开工|已有执行记录/)
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }) }
})

/* ★1128（施工单 09）：撤回是**账本事实**：草稿 → withdrawn；排队中 → cancelled；
   运行中/待验收 → 拒绝（那种必须走 cancel，真停执行器）。 */
test('withdraw is a ledger fact: draft becomes withdrawn, queued becomes cancelled, running is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nis-team-v2-withdraw-'))
  const board = openTeamV2Ledger(join(dir, 'ledger.sqlite'))
  try {
    /* ★1129c：判据必填 —— 草稿开工也要有判据，测试夹具跟着补一份最小判据。 */
    const [draft] = board.planRequests([{ ...first, verify: { files: [{ path: 'a.md' }] } }])
    const out = board.withdraw(draft.request.id, '不做了')
    assert.equal(out.phase, 'withdrawn')
    assert.equal(board.list()[0].phase, 'withdrawn')
    assert.throws(() => board.startDrafts(first.messageId, [{ requestId: draft.request.id, memberId: 'jo' }]), /已撤回/)
    /* 排队中的单：撤回 = cancelled（没有副作用），可以重新开工。 */
    const rows = board.receiveAndAssign(first.messageId, [{ ...second, memberId: 'jo' }])
    const queued = board.withdraw(rows[0].request.id, '改主意了')
    assert.equal(queued.phase, 'cancelled')
    assert.equal(board.list().find(r => r.request.id === rows[0].request.id)?.phase, 'cancelled')
    /* 运行中：拒绝，并指向 cancel。 */
    const again = board.receiveAndAssign('user-msg-11', [{ ...first, messageId: 'user-msg-11', memberId: 'lin' }])
    board.start(again[0].request.id, again[0].attempt.id)
    assert.throws(() => board.withdraw(again[0].request.id, '停'), /team_v2_cancel/)
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }) }
})

/* ★1128（施工单 10）：**未开工前补充需求** = 现有三件事的组合（改版 + 撤回 + 开工），
   不需要新机制：草稿没有 attempt，`reviseAcceptance` 本来就允许改；改完用新版本开工。 */
test('a draft can be revised before it starts, then started with the new revision', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nis-team-v2-revise-draft-'))
  const board = openTeamV2Ledger(join(dir, 'ledger.sqlite'))
  try {
    const [draft] = board.planRequests([{ ...first, verify: { files: [{ path: 'a.md' }] } }])
    assert.equal(draft.request.revision, 1)
    const revised = board.reviseAcceptance(draft.request.id, 1, '新的验收：至少 40 行', { messageId: first.messageId, quote: first.quote })
    assert.equal(revised.revision, 2, '草稿改版 = revision + 1')
    const history = board.revisionHistory(draft.request.id)
    assert.ok(history.some(row => row.kind === 'revise'), '改版要留下 revise 行')
    /* 用新版本开工：attempt 绑的是 revision 2。 */
    const started = board.startDrafts(first.messageId, [{ requestId: draft.request.id, memberId: 'jo' }])
    assert.equal(started.items[0].attempt.revision, 2)
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }) }
})

/* ★1133（老板实测：自动唤醒轮手上 7 条草稿没有判据 —— start 全被拒、又没有任何工具能补，两轮空转）：
   补判据 = 改这一版的要求，与 acceptance 同一个事务、同一个版本号。 */
test('a draft without verify can be given one before it starts (same revision, then startable)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nis-team-v2-verify-fill-'))
  const board = openTeamV2Ledger(join(dir, 'ledger.sqlite'))
  try {
    /* 历史草稿：登记时还没有判据（老数据就是这样进来的） */
    const [draft] = board.planRequests([{ ...first }])
    assert.equal(draft.request.verify ?? null, null)
    const filled = board.reviseBeforeStart(draft.request.id, first.acceptance, { messageId: 'auto:idle:1', quote: first.quote }, { files: [{ path: 'a.md' }] })
    assert.equal(filled.request.revision, 2, '补判据同样是一次改版')
    assert.ok(String(filled.request.verify || '').includes('a.md'), '补上的判据要真的落账')
    const started = board.startDrafts(first.messageId, [{ requestId: draft.request.id, memberId: 'jo' }])
    assert.equal(started.items[0].attempt.revision, 2, '补完判据就能开工')
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }) }
})

/* ★1128d（找茬 2.1）：**真实派单入口的回归夹具**。
   上一次事故：`resolveTeamV2Intake` 重构后把 `after/dependsOn` 丢掉，而 94 条测试全绿 ——
   因为唯一相关的用例是直接调 ledger，没走真实入口。这条用例只测入口的**契约**：
   用户在同一次派工里声明的先后顺序，必须原样出现在交给账本的 items 上；没声明就不许凭空造。 */
test('intake keeps the declared after/dependsOn and never invents one', () => {
  const sources = [{ id: 'msg-1', text: '先写甲，再写乙，乙要等甲做完' }]
  const members = new Set(['jo', 'lin'])
  const tasks = [
    { quote: '先写甲', title: '甲', acceptance: '甲完成', memberId: 'jo' },
    { quote: '再写乙', title: '乙', acceptance: '乙完成', memberId: 'lin', after: 1 },
    { quote: '乙要等甲做完', title: '丙', acceptance: '丙完成', memberId: 'jo', dependsOn: 9 },
  ]
  const out = resolveTeamV2Intake(sources, tasks as any, members)
  assert.equal(out.length, 3)
  assert.equal((out[0] as any).after, undefined, '没声明就不许有 after')
  assert.equal((out[0] as any).dependsOn, undefined, '没声明就不许有 dependsOn')
  assert.equal((out[1] as any).after, 1, 'after 必须原样透传到账本入口')
  assert.equal((out[2] as any).dependsOn, 9, 'dependsOn 必须原样透传')
})

/* ★1128d（找茬 2.2）：`rework()` 到底还有没有独立价值 —— 用反事实夹具说清楚。
   第二棒把 `submitted` 从结算触发里摘掉之后，本单自身仍然必须原子化：
   打回就是 `verify(false)` → attempt 变 `rejected`，而 **`rejected` 是终态**（会驱动结算）。
   如果打回和重派分成两个事务，账本就会在"已 rejected、新 attempt 还没排"的瞬间结算一次，
   重派完成后再结算一次 —— 一次打回发两张卡。rework 把两步放进同一个事务，提交时已是 queued。 */
/* ★1128k（交接单 ④「未开工前改需求」）：撤回 + 改版 + 重派**必须是同一个事务** ——
   分两步写，崩在中间就留下"已撤回、没重派"的空单；而且撤回本身是 cancelled 终态，
   裸撤回会让批次结算一次（同 rework 那条反事实）。这里一并钉住"改需求不发卡"。 */
test('before start: revising withdraws the queued attempt, bumps revision and requeues the same member (no settlement)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nis-team-v2-revise-before-'))
  const board = openTeamV2Ledger(join(dir, 'ledger.sqlite'))
  try {
    const [row] = board.receiveAndAssign(first.messageId, [{ ...first, memberId: 'jo' }])
    const source = { messageId: 'user-msg-9', quote: '改成必须支持分页' }
    const out = board.reviseBeforeStart(row.request.id, '左栏重连后恢复状态，并支持分页', source)
    assert.equal(out.replayed, false)
    assert.equal(out.request.revision, 2)
    assert.equal(out.request.acceptance, '左栏重连后恢复状态，并支持分页')
    assert.ok(out.attempt, '重派后的 attempt 必须一起返回')
    assert.equal(out.attempt!.revision, 2)
    assert.equal(out.attempt!.memberId, 'jo', '按原成员重派')
    assert.equal(out.attempt!.phase, 'queued')
    /* 旧的那次排队已被撤回（不是"还挂着等开工"），历史里两次尝试都在。 */
    assert.deepEqual(board.attempts(row.request.id).map(a => [a.revision, a.phase]), [[1, 'cancelled'], [2, 'queued']])
    /* 版本历史留账本：initial + revise 两行，来源逐字保存。 */
    assert.deepEqual(board.revisionHistory(row.request.id).map(r => [r.revision, r.kind, r.quote]), [[1, 'initial', first.quote], [2, 'revise', '改成必须支持分页']])
    /* 改需求不是"这一批结束了"：不结算、不发回归卡。 */
    board.settleStages()
    assert.equal(board.latestSettlementId(), 0, '改需求不许结算')
    /* 幂等：同一条用户消息同内容 ⇒ 重放，不再升版、不再重派。 */
    const again = board.reviseBeforeStart(row.request.id, '左栏重连后恢复状态，并支持分页', source)
    assert.equal(again.replayed, true)
    assert.equal(again.request.revision, 2)
    /* 开工之后不许用这条路（有副作用事实，必须走结算/追加要求）。 */
    board.start(row.request.id, out.attempt!.id)
    assert.throws(() => board.reviseBeforeStart(row.request.id, '再改一次', { messageId: 'user-msg-10', quote: '再改一次' }), /已经开工/)
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('draft: revising a never-assigned request only bumps the revision (nobody to requeue)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nis-team-v2-revise-draft-'))
  const board = openTeamV2Ledger(join(dir, 'ledger.sqlite'))
  try {
    const draft = board.receive(first)
    const out = board.reviseBeforeStart(draft.id, '草稿也能直接改', { messageId: 'user-msg-11', quote: '草稿也能直接改' })
    assert.equal(out.request.revision, 2)
    assert.equal(out.attempt, null, '草稿没有执行人，不虚构重派')
    assert.deepEqual(board.attempts(draft.id), [])
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }) }
})

/* ★1128k（老板："验收单这里要写清交付的是什么"）：**这一单到底交付了哪些文件**，
   原来只写了一条 sessionLog（`[团队V2] #17 交付已应用到项目根：2 个文件（…）`）——
   用户点开验收卡看不到产物清单，也无法复核"我拿到的是什么"。
   交付是一次原子事实，必须落账本（单一来源），前端只渲染。 */
test('delivery files are a ledger fact (single source), not just a log line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nis-team-v2-delivery-'))
  const board = openTeamV2Ledger(join(dir, 'ledger.sqlite'))
  try {
    const [row] = board.receiveAndAssign(first.messageId, [{ ...first, memberId: 'jo' }])
    board.start(row.request.id, row.attempt.id)
    board.submit(row.request.id, row.attempt.id, 'sha:a')
    assert.deepEqual(board.deliveryOf(row.attempt.id), [], '还没交付 ⇒ 空数组（不是 null）')
    board.noteDelivery(row.attempt.id, ['docs/a.md', 'backend/x.ts'])
    assert.deepEqual(board.deliveryOf(row.attempt.id), ['docs/a.md', 'backend/x.ts'])
    /* 同一单再次登记 = 覆盖（交付是"最终事实"，不累积重复项） */
    board.noteDelivery(row.attempt.id, ['docs/a.md'])
    assert.deepEqual(board.deliveryOf(row.attempt.id), ['docs/a.md'])
    /* 非法入参一律拒绝：不许把非数组/空串写进账本 */
    assert.throws(() => board.noteDelivery(row.attempt.id, [''] as any), /delivery/i)
    assert.throws(() => board.noteDelivery(row.attempt.id, 'docs/a.md' as any), /delivery/i)
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('项目根围栏：基线只写一次，交付前的第二份指纹与越界清单可原样读回', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nis-team-v2-fence-'))
  const board = openTeamV2Ledger(join(dir, 'ledger.sqlite'))
  try {
    const [row] = board.receiveAndAssign(first.messageId, [{ ...first, memberId: 'jo' }])
    const attemptId = row.attempt.id
    const base = 'a'.repeat(40), closed = 'b'.repeat(40)
    assert.equal(board.rootFenceOf(attemptId), undefined, '没拍过就是 undefined，不假装"没变化"')
    assert.equal(board.noteRootBase(attemptId, base), true)
    assert.equal(board.noteRootBase(attemptId, closed), false, '基线是开工那一刻的样子，不许被后来的值覆盖')
    assert.equal(board.rootFenceOf(attemptId)?.baseTree, base)
    assert.equal(board.noteRootClose(attemptId, closed, [{ path: 'a.txt', status: 'modified' }]), true)
    assert.equal(board.noteRootClose(attemptId, base, []), false, '第二次交付前的比对不覆盖第一次的事实')
    const fence = board.rootFenceOf(attemptId)
    assert.equal(fence?.closeTree, closed)
    assert.deepEqual(fence?.breach, [{ path: 'a.txt', status: 'modified' }], '越界清单按事实读回')
    assert.throws(() => board.noteRootBase(attemptId, 'not-a-tree'), /Invalid team root base tree/)
    assert.throws(() => board.noteRootClose(attemptId, closed, [{ path: '', status: 'added' }]), /Invalid team root breach list/)
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('a bare verify(false) settles the batch; rework keeps it unsettled', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nis-team-v2-rework-proof-'))
  const board = openTeamV2Ledger(join(dir, 'ledger.sqlite'))
  try {
    /* 反事实：裸 verify(false) 之后立刻结算 —— 批次确实被结算了一次。 */
    const [row] = board.receiveAndAssign(first.messageId, [{ ...first, memberId: 'jo' }])
    board.start(row.request.id, row.attempt.id)
    board.submit(row.request.id, row.attempt.id, 'sha:a')
    board.verify(row.request.id, row.attempt.id, 'sha:a', false, 'did not pass', 'delivery')
    board.settleStages()
    assert.equal(board.latestSettlementId(), 1, '裸打回会结算（这就是它必须原子的原因）')
    /* 对照：同一件事走 rework，批次不结算。 */
    const dir2 = mkdtempSync(join(tmpdir(), 'nis-team-v2-rework-proof2-'))
    const board2 = openTeamV2Ledger(join(dir2, 'ledger.sqlite'))
    try {
      const [r2] = board2.receiveAndAssign(first.messageId, [{ ...first, memberId: 'jo' }])
      board2.start(r2.request.id, r2.attempt.id)
      board2.submit(r2.request.id, r2.attempt.id, 'sha:b')
      board2.rework(r2.request.id, r2.attempt.id, 'sha:b', 'did not pass', 'jo')
      board2.settleStages()
      assert.equal(board2.latestSettlementId(), 0, '走 rework 时批次没终结 ⇒ 不结算')
    } finally { board2.close(); rmSync(dir2, { recursive: true, force: true }) }
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('围栏差集扣减：deliveriesBetween 只返回窗口内别的单交付过的文件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nis-team-v2-fence-dedupe-'))
  const board = openTeamV2Ledger(join(dir, 'ledger.sqlite'))
  try {
    const [a] = board.receiveAndAssign(first.messageId, [{ ...first, memberId: 'jo' }])
    const [b] = board.receiveAndAssign('user-msg-9', [{ ...second, messageId: 'user-msg-9', memberId: 'lin' }])
    board.start(a.request.id, a.attempt.id)
    board.submit(a.request.id, a.attempt.id, 'sha:dedupe')
    const windowStart = Date.now() - 1000
    board.noteDelivery(a.attempt.id, ['docs/a.md', 'docs/b.md'])
    const windowEnd = Date.now() + 1000

    /* 别的单（b）在窗口内 ⇒ 能看到 a 交付的两个文件 */
    assert.deepEqual(board.deliveriesBetween(windowStart, windowEnd, b.attempt.id).sort(), ['docs/a.md', 'docs/b.md'])
    /* 排除自己 ⇒ 空（本单自己的产物不算"别人交付的"） */
    assert.deepEqual(board.deliveriesBetween(windowStart, windowEnd, a.attempt.id), [])
    /* 窗口完全在交付之后 ⇒ 空（不能拿很久以前别的单交付当减项） */
    assert.deepEqual(board.deliveriesBetween(windowEnd + 5000, windowEnd + 9000, b.attempt.id), [])
    assert.throws(() => board.deliveriesBetween(windowEnd, windowStart, b.attempt.id), /Invalid team delivery window/)
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }) }
})

/* ★1130（老板拍板"驳回 ≠ 结束"）：驳回后这单是**挂着**的 —— 只有用户点「结束」才算放弃，
   主 agent 重新派人做之后原单标"已重派 → #新单"。两条事实分别落账，各自幂等。 */
test('a rejected request stays pending until ended', () => {
  const board = openTeamV2Ledger(':memory:')
  try {
    const [row] = board.receiveAndAssign('msg-reject', [{ messageId: 'msg-reject', partKey: 'p1', title: '驳回后处理', quote: 'q', acceptance: 'a', memberId: 'jo' }])
    board.start(row.request.id, row.attempt.id)
    board.submit(row.request.id, row.attempt.id, 'sha:reject')
    board.verify(row.request.id, row.attempt.id, 'sha:reject', false, '用户驳回')
    const pending = () => (board.page(null, 10).items.find(i => i.request.id === row.request.id)!.request) as any
    assert.equal(board.list()[0].phase, 'rejected')
    assert.equal(pending().abandonedAt ?? null, null, '刚驳回 = 挂着（还没结束）')
    assert.equal(pending().reworkedTo ?? null, null)
    /* 点「结束」→ 落放弃时刻；重复点不刷新（历史不重写） */
    const first = board.abandon(row.request.id)
    assert.ok(first.abandonedAt > 0)
    assert.equal(board.abandon(row.request.id).abandonedAt, first.abandonedAt, '重复点结束幂等')
    assert.equal(pending().abandonedAt, first.abandonedAt)
  } finally { board.close() }
})

test('re-dispatch marks the rejected original as reworked, and only rejected ones qualify', () => {
  const board = openTeamV2Ledger(':memory:')
  try {
    const [old] = board.receiveAndAssign('msg-old', [{ messageId: 'msg-old', partKey: 'p1', title: '旧单', quote: 'q', acceptance: 'a', memberId: 'jo' }])
    board.start(old.request.id, old.attempt.id)
    board.submit(old.request.id, old.attempt.id, 'sha:old')
    board.verify(old.request.id, old.attempt.id, 'sha:old', false, '用户驳回')
    const [fresh] = board.receiveAndAssign('msg-new', [{ messageId: 'msg-new', partKey: 'p1', title: '新单', quote: 'q', acceptance: 'a', memberId: 'lin' }])
    board.markReworked(old.request.id, fresh.request.id)
    const marked = (board.page(null, 10).items.find(i => i.request.id === old.request.id)!.request) as any
    assert.equal(marked.reworkedTo, fresh.request.id, '原单指向新单（从"挂着"里收掉）')
    assert.equal(board.markReworked(old.request.id, fresh.request.id).already, true, '重复标记幂等')
    /* 不是"已驳回"的单不许打这两个标记（排队/执行中各有自己的动作） */
    assert.throws(() => board.abandon(fresh.request.id), /已驳回/)
    assert.throws(() => board.markReworked(fresh.request.id, old.request.id), /已驳回/)
    assert.throws(() => board.markReworked(old.request.id, old.request.id), /自己|已驳回/)
  } finally { board.close() }
})
