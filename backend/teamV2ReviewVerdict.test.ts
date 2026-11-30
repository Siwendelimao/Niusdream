import test from 'node:test'
import assert from 'node:assert/strict'
import { judgeReviewVerdict } from './teamV2ReviewVerdict.ts'

/* ★1128k（老板拍板："由验收模型判断，只有特殊情况留人工"）：
   C 的意见**从这一刻起参与决策** —— 但它只能在"证据具体"时判过。
   规则（写死，不许含糊）：
     · 只有 opinion.status === 'supported' 才可能通过（concerns / insufficient 一律停下来找人）
     · 且 summary 里必须**点名它核过的产物文件**（拿不出依据 = 说不清 = 找人）
     · 模型报错 / 陈旧 / 输出不合格 / 被挡（review-in-progress）→ 一律不通过
   为什么要求点名文件：C 是 LLM，说"看起来没问题"这种话不能当验收结论（老板铁律：禁兜底）。 */

const artifacts = ['docs/v2-check/plan-b.md', 'backend/teamV2Scheduler.ts']
const opinion = (status: string, summary: string) => ({ status: 'opinion' as const, opinion: { status: status as any, summary }, artifacts })

test('supported 且点名了产物文件 ⇒ 判过（依据原文进 evidence）', () => {
  const r = judgeReviewVerdict(opinion('supported', 'docs/v2-check/plan-b.md 存在且正文 9 行，符合“不超过 10 行”'))
  assert.equal(r.accept, true)
  assert.match(r.reason, /plan-b\.md/)
})

test('supported 但只说“看起来没问题”、没点名任何产物文件 ⇒ 不通过（说不清就找人）', () => {
  const r = judgeReviewVerdict(opinion('supported', '整体看起来没问题，符合要求'))
  assert.equal(r.accept, false)
  assert.match(r.reason, /没有点名/)
})

test('concerns / insufficient ⇒ 一律不通过（交给人工）', () => {
  for (const s of ['concerns', 'insufficient']) {
    const r = judgeReviewVerdict(opinion(s, 'docs/v2-check/plan-b.md 少了第二点'))
    assert.equal(r.accept, false, s)
    assert.match(r.reason, /人工|concern|insufficient|说不清|不足/i)
  }
})

test('模型报错 / 陈旧 / 输出不合格 / 被挡 ⇒ 不通过，且原因如实', () => {
  for (const st of ['model-error', 'stale', 'invalid-output', 'blocked'] as const) {
    const r = judgeReviewVerdict({ status: st, artifacts })
    assert.equal(r.accept, false, st)
    assert.ok(r.reason.length > 0, '每种都要给原因')
  }
})

test('产物文件名为空时不给通过：没有产物就没有可核的依据', () => {
  const r = judgeReviewVerdict({ status: 'opinion', opinion: { status: 'supported', summary: '一切正常' }, artifacts: [] })
  assert.equal(r.accept, false)
})
