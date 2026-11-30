import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openTeamV2Ledger } from './teamV2Ledger.ts'
import { buildStageBrief, STAGE_PHASE_LABEL, reviewCardEntry, stageReturnResult, stageBlockedReason, stageFailReason } from './teamV2Delivery.ts'
import { memberReportArtifact } from './teamV2Report.ts'

const task = (title: string, memberId: string) => ({ messageId: 'msg-' + title, partKey: 'task:' + title, title, quote: '需求：' + title, acceptance: '验收：' + title, memberId })

test('a brief states what each attempt did and never upgrades it to acceptance', () => {
  const brief = buildStageBrief({
    settlementId: 7,
    authorizingMessageId: 'msg-1',
    standing: 'awaiting_review',
    items: [
      { title: '左栏状态', memberId: 'm1', phase: 'submitted', recoveryChecked: false },
      { title: '用量口径', memberId: 'm2', phase: 'failed', recoveryChecked: false },
    ],
  })
  assert.match(brief.text, /阶段 7/)
  assert.match(brief.text, /左栏状态（m1）：已提交 · 待验收/)
  assert.match(brief.text, /用量口径（m2）：执行失败/)
  assert.match(brief.text, /提交不等于验收通过/)
  assert.match(brief.text, /未自动重派/)
  assert.equal(brief.needsRecovery, false)
  assert.deepEqual(brief.touched, ['submitted', 'failed'])
  // 报告已通过只能是报告层面
  const accepted = buildStageBrief({ settlementId: 8, authorizingMessageId: 'msg-2', standing: 'accepted', items: [{ title: 'A', memberId: 'm1', phase: 'accepted', recoveryChecked: false }] })
  assert.match(accepted.text, /报告层面的验收，不代表功能验收通过/)
  assert.match(accepted.text, /· A（m1）：报告已通过/)
  assert.doesNotMatch(accepted.text, /功能已通过|功能验收已通过/)
  // 中断未核对必须点出来，核对过的不算待办
  const interrupted = buildStageBrief({
    settlementId: 9, authorizingMessageId: 'msg-3', standing: 'interrupted',
    items: [
      { title: '被中断', memberId: 'm1', phase: 'interrupted', recoveryChecked: false },
      { title: '已核对', memberId: 'm2', phase: 'interrupted', recoveryChecked: true },
    ],
  })
  assert.match(interrupted.text, /待人工对账：1 项中断尚未核对（被中断）/)
  assert.equal(interrupted.needsRecovery, true)
  assert.match(interrupted.text, /被中断（m1）：中断 · 待人工核对/)
  assert.match(interrupted.text, /已核对（m2）：中断$|已核对（m2）：中断\n/)
  // 四种 phase 的标签都在，且没有把 submitted 说成通过
  for (const [phase, label] of Object.entries(STAGE_PHASE_LABEL)) {
    if (phase === 'submitted') assert.equal(label, '已提交 · 待验收')
    assert.ok(label.length > 0)
  }
  assert.throws(() => buildStageBrief({ settlementId: 0, authorizingMessageId: 'x', standing: 'failed', items: [{ title: 'a', memberId: 'm', phase: 'failed', recoveryChecked: false }] }), /identity/)
  assert.throws(() => buildStageBrief({ settlementId: 1, authorizingMessageId: 'x', standing: 'failed', items: [] }), /at least one item/)
})

test('pending reports are ordered, exclude delivered ones, and respect the settlement watermark', () => {
  const ledger = openTeamV2Ledger(':memory:')
  try {
    const [a] = ledger.receiveAndAssign('msg-a', [task('A', 'm1')])
    ledger.start(a.request.id, a.attempt.id); ledger.submit(a.request.id, a.attempt.id, 'artifact:a')
    assert.equal(ledger.settleStages(), 1)
    const first = ledger.stageSettlements(0, 10).items[0]
    const [b] = ledger.receiveAndAssign('msg-b', [task('B', 'm1')])
    ledger.start(b.request.id, b.attempt.id); ledger.fail(b.request.id, b.attempt.id, '模型报错')
    assert.equal(ledger.settleStages(), 1)
    assert.equal(ledger.latestSettlementId(), first.settlementId + 1)

    assert.deepEqual(ledger.pendingStageReports(0, 10).map(view => [view.settlementId, view.authorizingMessageId, view.standing]), [
      [first.settlementId, 'msg-a', 'awaiting_review'],
      [first.settlementId + 1, 'msg-b', 'failed'],
    ])
    // 开关开启时记下的水位 = 当时最新结算：已结算的都在水位内 ⇒ 一条都不合格（同毫秒也一样）
    const watermarkAtSwitchOn = ledger.latestSettlementId()
    assert.deepEqual(ledger.pendingStageReports(watermarkAtSwitchOn, 10), [])
    // 之后新结算的才合格，且按 id 升序
    const [c] = ledger.receiveAndAssign('msg-c', [task('C', 'm1')])
    ledger.start(c.request.id, c.attempt.id); ledger.submit(c.request.id, c.attempt.id, 'artifact:c')
    assert.equal(ledger.settleStages(), 1)
    assert.deepEqual(ledger.pendingStageReports(watermarkAtSwitchOn, 10).map(view => view.authorizingMessageId), ['msg-c'])
    // 投过的不再入选
    ledger.markStageReportDelivered(first.settlementId, 'msg-target')
    assert.deepEqual(ledger.pendingStageReports(0, 10).map(view => view.authorizingMessageId), ['msg-b', 'msg-c'])
    assert.throws(() => ledger.pendingStageReports(-1), /watermark/)
    assert.throws(() => ledger.pendingStageReports(0, 0), /limit/)
  } finally { ledger.close() }
})

test('C opinion rides along in the brief but never changes the phase', () => {
  /* ★1124（老板选 A）：C 只出意见 —— 简报里多一行「AI 复验：…」，条目相位仍是「待验收」。 */
  const brief = buildStageBrief({
    settlementId: 9, authorizingMessageId: 'msg-x', standing: 'awaiting_review',
    items: [
      { title: '改圆角', memberId: 'm1', phase: 'submitted', recoveryChecked: false, review: { status: 'supported', summary: '代码里有 border-radius' } },
      { title: '写文档', memberId: 'm2', phase: 'submitted', recoveryChecked: false, review: { status: 'concerns', summary: '只改了注释' } },
    ],
  })
  assert.match(brief.text, /AI 复验：证据支持 · 代码里有 border-radius/)
  assert.match(brief.text, /AI 复验：有疑虑 · 只改了注释/)
  assert.match(brief.text, /改圆角（m1）：已提交 · 待验收/, '相位不能说成通过')
  assert.match(brief.text, /小结：2 项待验收/)
  assert.doesNotMatch(brief.text, /已通过/)
})

/* ★1129：回归卡上的复验意见 —— 映射只有 `reviewCardEntry` 一处，这里把它的边界钉死：
   意见原样透传（不改写成通过/驳回）、"命中"只认 supported、复验自己失败就走 reviewError、
   没有记录就什么都不给（不编"未复验"）。 */
test('review entries on the return card carry the opinion as-is and never invent one', () => {
  const opinion = (status: 'supported' | 'concerns' | 'insufficient', summary: string) =>
    ({ providerId: 'p', model: 'm', usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }, status: 'opinion' as const, opinion: { status, summary } })

  const supported = reviewCardEntry(opinion('supported', '代码里有 border-radius'))
  assert.deepEqual(supported, { review: { status: 'supported', summary: '代码里有 border-radius', hit: true } })

  /* 有疑虑 / 证据不足 ⇒ 没命中，但**仍然是有效意见**（不能降级成 error）。 */
  for (const status of ['concerns', 'insufficient'] as const) {
    const entry = reviewCardEntry(opinion(status, '只改了注释'))
    assert.equal(entry.review?.status, status)
    assert.equal(entry.review?.hit, false, `${status} 不该算命中`)
    assert.equal(entry.reviewError, undefined, `${status} 是意见，不是失败`)
  }

  /* 复验自己没成事 ⇒ reviewError 是那个真实状态；绝不冒充"通过"，也不给空意见。 */
  for (const status of ['model-error', 'invalid-output', 'stale'] as const) {
    const entry = reviewCardEntry({ providerId: 'p', model: 'm', usage: null, status })
    assert.deepEqual(entry, { reviewError: status })
  }

  /* 压根没有复验记录 ⇒ 两个字段都不出现（前端就不显示这一块，不编"未复验"）。 */
  assert.deepEqual(reviewCardEntry(null), {})
  assert.deepEqual(reviewCardEntry(undefined), {})
})

/* ★1129 回填：把「账本 review_execution 行 → 卡上字段」这条接线也钉住。
   真机首跑就栽在这：calls=1（复验真跑了）但卡上没意见 —— 因为 `reviewExecutions()` 返回的是
   `{...row, result: <解析后的 ReviewExecution>}`，意见在 `.result` 里，整行传进映射读不到 status。 */
test('a recorded review row reaches the card through its parsed result, not the raw row', () => {
  const ledger = openTeamV2Ledger(':memory:')
  try {
    const [job] = ledger.receiveAndAssign('msg-r', [task('复验接线', 'm1')])
    ledger.start(job.request.id, job.attempt.id)
    const report = '成员报告：已完成'
    const artifact = memberReportArtifact('m1', 'turn-9', report)
    ledger.submit(job.request.id, job.attempt.id, artifact, report)
    const receipt = { requestId: job.request.id, attemptId: job.attempt.id, artifact }
    ledger.recordReview(receipt, null, {
      providerId: 'p', model: 'm', usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
      status: 'opinion', opinion: { status: 'supported', summary: '证据与验收条件一致' },
    })
    const rows = ledger.reviewExecutions(job.attempt.id) as any[]
    assert.equal(rows.length, 1)
    /* 整行直接传 ⇒ 读不到（就是真机那一跑的形态） */
    assert.deepEqual(reviewCardEntry(rows[0]), {}, '整行传进映射不该得出结论（回归护栏）')
    /* 取 .result ⇒ 拿到意见 */
    assert.deepEqual(reviewCardEntry(rows[0].result), {
      review: { status: 'supported', summary: '证据与验收条件一致', hit: true },
    })
  } finally { ledger.close() }
})

/* ★1129（②③ 要被人看见）：judge / env 两类失败都**不再自动重试** ——
   卡上必须随 reason 说清为什么，否则用户会以为还会再来一次而白等。
   delivery 不给 reason（"失败第 N 次"这个计数本身就说清了），success 也不给。 */
test('judge and env failures carry a reason; delivery and success do not', () => {
  assert.match(String(stageFailReason('judge')), /判据自身非法/)
  assert.match(String(stageFailReason('judge')), /需人工修正判据/)
  assert.match(String(stageFailReason('env')), /供应商侧不可用/)
  assert.match(String(stageFailReason('env')), /不计成员轮次/)
  assert.equal(stageFailReason('delivery'), null, 'delivery 照旧 3 次打回，不需要额外解释')
  assert.equal(stageFailReason(null), null, '历史行（没有分类）不许编原因')
  assert.equal(stageFailReason(undefined), null)
  assert.equal(stageFailReason('weird'), null, '认不出的分类不猜')
})

/* 卡上的结论映射与"没结论的理由"是同一批阶段，别写两套：三者必须互相一致。 */
test('card result and blocked reason agree with the stage labels', () => {
  assert.equal(stageReturnResult('accepted'), 'success')
  assert.equal(stageBlockedReason('submitted'), '待验收（提交不等于通过）')
  assert.equal(stageReturnResult('cancelled'), 'blocked')
  assert.equal(stageBlockedReason('cancelled'), '已停止并汇报')
  for (const phase of Object.keys(STAGE_PHASE_LABEL) as Array<keyof typeof STAGE_PHASE_LABEL>) {
    assert.ok(stageBlockedReason(phase).length > 0, `${phase} 必须有一句人话`)
  }
})
