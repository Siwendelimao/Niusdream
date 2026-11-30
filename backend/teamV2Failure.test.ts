import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { classifyMemberFailure, judgeCriteriaIllegal, ENV_FAIL_KINDS } from './teamV2Failure.ts'

/* 团队 V2 失败分流：判据是**结构化事实**，这里固定住"什么错归哪一类"的边界。 */

test('env：429 / insufficient_quota / 5xx / 上游超时 / 网络中断 —— 都算供应商侧不可用', () => {
  const env = [
    '429: {"error":{"message":"rate limit reached","type":"rate_limit_error"}}',
    '{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}',
    '503: {"error":{"message":"upstream overloaded"}}',
    'upstream attempt timed out',
    'socket hang up',
  ]
  for (const errorMessage of env) {
    const r = classifyMemberFailure({ stopReason: 'error', errorMessage })
    assert.equal(r.class, 'env', `${errorMessage} ⇒ ${r.class}(${r.kind})`)
    assert.ok(ENV_FAIL_KINDS.includes(r.kind), `${r.kind} 应在 ENV_FAIL_KINDS 里`)
  }
})

test('delivery：参数非法 / 上下文超限 / 内容安全 / 模型不存在 / 无错误详情 —— 不算环境', () => {
  const delivery = [
    '400: {"error":{"message":"invalid_request_error: bad parameter"}}',
    'maximum context length is 128000 tokens',
    '{"error":{"message":"content policy violation"}}',
    '404: {"error":{"message":"model_not_found"}}',
    '',
  ]
  for (const errorMessage of delivery) {
    const r = classifyMemberFailure({ stopReason: 'error', errorMessage })
    assert.equal(r.class, 'delivery', `${errorMessage || '(空)'} ⇒ ${r.class}(${r.kind})`)
  }
})

test('judge：判据路径 resolve 后越出工作区 ⇒ 非法（历史账本里没经规范化的数据也能挡住）', () => {
  const ws = path.resolve('D:/nis0924/backend/.nis-attempts/12')
  assert.equal(judgeCriteriaIllegal({ files: [{ path: 'out/report.md' }] }, ws), null)
  assert.match(String(judgeCriteriaIllegal({ files: [{ path: '../13/out.md' }] }, ws)), /越出这一单的工作区/)
  assert.match(String(judgeCriteriaIllegal({ files: [{ path: 'D:/windows/win.ini' }] }, ws)), /越出这一单的工作区/)
  assert.match(String(judgeCriteriaIllegal({ command: '   ' }, ws)), /命令为空/)
  /* 没有判据 ≠ 判据非法：那是 needs-human 的另一条路，不能在这里冒充。 */
  assert.equal(judgeCriteriaIllegal(null, ws), null)
  assert.equal(judgeCriteriaIllegal({}, ws), null)
})
