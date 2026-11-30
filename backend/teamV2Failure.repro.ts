/* ★1128 失败分流的真机复现（真账本 + 真验算器 + 真分类器，不是模拟）：
 *   ① judge：账本里存着一条**越出工作区**的判据（历史数据没经 normalize 的真实形态）
 *        —— 旧行为：照跑，读到工作区外的文件就算"通过"，读不到就打回成员 3 次；
 *           新行为：判据非法 → 一次记失败（failureClass='judge'）→ 不返工、不烧轮次、转人工。
 *   ② env：429 的成员失败 → failureClass='env'，attemptRounds 不计它（不消耗成员轮次）。
 *   ③ delivery：成员没交报告 → failureClass='delivery'，照旧计入 3 次预算。
 * 运行：node --experimental-strip-types teamV2Failure.repro.ts
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openTeamV2Ledger } from './teamV2Ledger.ts'
import { judgeCriteriaIllegal, classifyMemberFailure } from './teamV2Failure.ts'
import { runTeamV2Verify } from './teamV2Verifier.ts'
import { memberReportArtifact } from './teamV2Report.ts'

const out = (s: string) => console.log(s)
const task = (title: string, memberId: string, verify?: any) => ({
  messageId: 'user-1', partKey: 'task:' + title, title, quote: '需求：' + title,
  acceptance: '验收：' + title, memberId, ...(verify ? { verify } : {}),
})

const root = mkdtempSync(join(tmpdir(), 'nis-team-failrepro-'))
try {
  /* 工作区 = root/ws/attempt-1；判据里写 ../../outside.md ⇒ resolve 后落在 root/outside.md（工作区外） */
  const workspace = join(root, 'ws', 'attempt-1')
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(root, 'outside.md'), '工作区外的文件', 'utf8')

  const ledger = openTeamV2Ledger(':memory:')
  const report = '成员报告：这一单做完了，产物见 out/report.md'
  const artifact = memberReportArtifact('m1', 'turn-1', report)

  /* ── ① judge ─────────────────────────────────────────────────────────── */
  const badVerify = { files: [{ path: '../../outside.md' }] }
  const [judgeJob] = ledger.receiveAndAssign('user-1', [task('判据越界的那一单', 'm1', badVerify)])
  ledger.start(judgeJob.request.id, judgeJob.attempt.id, workspace)
  ledger.submit(judgeJob.request.id, judgeJob.attempt.id, artifact, report)

  const verdictOld = await runTeamV2Verify({ workspace, verify: badVerify })
  out(`[judge] 旧行为（不拦非法判据）：verdict=${verdictOld.verdict} —— 它读的是工作区外的文件：${
    verdictOld.checks.map(c => c.target).join(',')}`)

  const illegal = judgeCriteriaIllegal(badVerify, workspace)
  out(`[judge] 新判定：judgeCriteriaIllegal = ${illegal}`)
  ledger.verify(judgeJob.request.id, judgeJob.attempt.id, artifact, false,
    '判据自身非法（judge）：' + illegal, 'judge')
  const judgeRow = ledger.attemptById(judgeJob.attempt.id) as any
  out(`[judge] 落账：phase=${judgeRow.phase} failureClass=${judgeRow.failureClass}；` +
    `新尝试数=${ledger.attempts(judgeJob.request.id).length}（不 assign 返工 ⇒ 不会烧到 3 轮）；` +
    `成员轮次 attemptRounds=${ledger.attemptRounds(judgeJob.request.id)}`)

  /* ── ② env：供应商 429 ────────────────────────────────────────────────── */
  const envClass = classifyMemberFailure({ stopReason: 'error', errorMessage: '429: {"error":{"type":"rate_limit_error"}}' })
  const [envJob] = ledger.receiveAndAssign('user-1', [task('供应商限流的那一单', 'm2')])
  ledger.start(envJob.request.id, envJob.attempt.id, workspace)
  ledger.fail(envJob.request.id, envJob.attempt.id, '成员模型返回错误：429 rate limit', envClass.class)
  out(`[env] 分类=${envClass.class}(${envClass.kind}) 落账 failureClass=${(ledger.attemptById(envJob.attempt.id) as any).failureClass}；` +
    `attemptRounds=${ledger.attemptRounds(envJob.request.id)}（不计成员轮次）envFailures=${ledger.envFailures(envJob.request.id)}（已换过一次 = 1）`)

  /* ── ③ delivery：成员跑完但没交报告 ───────────────────────────────────── */
  const deliveryClass = classifyMemberFailure({ stopReason: 'stop', errorMessage: '' })
  const [delJob] = ledger.receiveAndAssign('user-1', [task('没交报告的那一单', 'm3')])
  ledger.start(delJob.request.id, delJob.attempt.id, workspace)
  ledger.fail(delJob.request.id, delJob.attempt.id, '成员没有交出完成的报告（这一轮收尾=length）', 'delivery')
  out(`[delivery] 分类=${deliveryClass.class}(${deliveryClass.kind}) 落账 failureClass=${(ledger.attemptById(delJob.attempt.id) as any).failureClass}；` +
    `attemptRounds=${ledger.attemptRounds(delJob.request.id)}（照旧计入 3 次预算）`)

  ledger.close()
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
}
