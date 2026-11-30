/**
 * 复现夹具：运行时中断造出的"待人工核对"，账本里是事实 —— 旧代码的 `recoveryPending` 内存布尔
 * 只在「重启接管」与「confirmRecovery 之后」重算，这条路径不更新它。
 *
 * 跑：node --import tsx/esm backend/teamV2Recovery.repro.ts
 * 期望输出（修复后的真相）：PENDING=[1] BLOCKED=true
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openTeamV2Ledger } from './teamV2Ledger.ts'

const root = mkdtempSync(join(tmpdir(), 'nis-recovery-repro-'))
const ledger = openTeamV2Ledger(join(root, 'team.db'))
try {
  const source = '成员干完不出声，需求单卡住。'
  const request = ledger.receive({ messageId: 'user-1', partKey: 'p1', title: 't', quote: '需求单卡住', acceptance: 'a', messageText: source } as any)
  const attempt = ledger.assign(request.id, request.revision, 'm1')
  ledger.start(request.id, attempt.id)
  /* 运行时围栏失败 / 执行器没交回结果 —— 实际发生的就是这一句（调度器 runOne 里）。 */
  ledger.interrupt(request.id, attempt.id, 'running', '执行器未交回可确认结果')
  const pending = ledger.pendingRecoveryAttempts()
  console.log('PENDING=' + JSON.stringify(pending))
  console.log('BLOCKED=' + (pending.length > 0))
  if (pending.length !== 1) {
    console.error('FAIL: 中断后账本里必须有一条待核')
    process.exit(1)
  }
} finally {
  ledger.close()
  rmSync(root, { recursive: true, force: true })
}
