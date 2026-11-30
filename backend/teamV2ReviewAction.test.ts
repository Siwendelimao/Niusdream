import test from 'node:test'
import assert from 'node:assert/strict'
import { validateTeamWorkReview } from './teamV2ReviewAction.ts'

/* ★1128i：三通道（桌面壳 IPC / web RPC / 测试）共用一份校验 —— 这里钉住它的口径。
   原则：**一次验收要么明确、要么拒绝**，不返回 null、不给默认值。 */

const HEX64 = 'a'.repeat(64)
const base = { requestId: 7, attemptId: 12, artifact: 'member-turn-v2:x:y:z', evidence: '用户点通过（行内一键）' }

test('report：合法动作原样通过，字段不做二次解释', () => {
  const r = validateTeamWorkReview({ ...base, kind: 'report', passed: true })
  assert.equal(r.kind, 'report')
  if (r.kind !== 'report') throw new Error('unreachable')
  assert.equal(r.requestId, 7)
  assert.equal(r.attemptId, 12)
  assert.equal(r.passed, true)
  assert.equal(r.evidence, base.evidence)
})

test('report：evidence 空 / 纯空白 / 超长一律拒绝（与桌面壳同口径，不许 web 通道放宽）', () => {
  assert.throws(() => validateTeamWorkReview({ ...base, evidence: '', kind: 'report', passed: true }), /Evidence is required/)
  assert.throws(() => validateTeamWorkReview({ ...base, evidence: '   ', kind: 'report', passed: true }), /Evidence is required/)
  assert.throws(() => validateTeamWorkReview({ ...base, evidence: 'x'.repeat(4001), kind: 'report', passed: true }), /Evidence is required/)
})

test('report：passed 必须是 boolean，requestId/attemptId 必须是正整数', () => {
  assert.throws(() => validateTeamWorkReview({ ...base, kind: 'report', passed: 'true' }), /Invalid review action/)
  assert.throws(() => validateTeamWorkReview({ ...base, requestId: 0, kind: 'report', passed: true }), /Invalid review action/)
  assert.throws(() => validateTeamWorkReview({ ...base, requestId: '7', kind: 'report', passed: true }), /Invalid review action/)
  assert.throws(() => validateTeamWorkReview({ ...base, attemptId: 1.5, kind: 'report', passed: true }), /Invalid review action/)
})

test('report：artifact 必须是非空字符串', () => {
  assert.throws(() => validateTeamWorkReview({ ...base, artifact: '', kind: 'report', passed: true }), /Invalid review action/)
  assert.throws(() => validateTeamWorkReview({ ...base, artifact: 123, kind: 'report', passed: true }), /Invalid review action/)
})

test('recover：不要求 evidence（一键重试不改业务结论），但 attemptIds 必须是非空正整数数组', () => {
  const r = validateTeamWorkReview({ kind: 'recover', attemptIds: [3, 4] })
  assert.equal(r.kind, 'recover')
  if (r.kind !== 'recover') throw new Error('unreachable')
  assert.deepEqual(r.attemptIds, [3, 4])
  assert.equal('evidence' in r, false)
  assert.throws(() => validateTeamWorkReview({ kind: 'recover', attemptIds: [] }), /Invalid recovery attempt ids/)
  assert.throws(() => validateTeamWorkReview({ kind: 'recover', attemptIds: [0] }), /Invalid recovery attempt ids/)
  assert.throws(() => validateTeamWorkReview({ kind: 'recover' }), /Invalid recovery attempt ids/)
})

test('recover：picks 可省略；给了就必须是 400 字以内的非空字符串数组', () => {
  const ok = validateTeamWorkReview({ kind: 'recover', attemptIds: [3], picks: ['a.txt'] })
  if (ok.kind !== 'recover') throw new Error('unreachable')
  assert.deepEqual(ok.picks, ['a.txt'])
  assert.throws(() => validateTeamWorkReview({ kind: 'recover', attemptIds: [3], picks: [''] }), /Invalid sandbox picks/)
  assert.throws(() => validateTeamWorkReview({ kind: 'recover', attemptIds: [3], picks: ['x'.repeat(401)] }), /Invalid sandbox picks/)
})

test('file：web 通道也认（原来只有桌面壳认，浏览器里必报 Invalid review action）', () => {
  const r = validateTeamWorkReview({ ...base, kind: 'file', relativePath: 'docs/a.md', expectedHash: HEX64 })
  if (r.kind !== 'file') throw new Error('unreachable')
  assert.equal(r.relativePath, 'docs/a.md')
  assert.equal(r.expectedHash, HEX64)
})

test('file：**不带 evidence 必须通过**（依据是哈希本身；按前端类型构造就是这个形状）', () => {
  const r = validateTeamWorkReview({ kind: 'file', requestId: 7, attemptId: 12, artifact: 'member-turn-v2:x:y:z', relativePath: 'docs/a.md', expectedHash: HEX64 })
  assert.equal(r.kind, 'file')
  assert.equal('evidence' in r, false)
})

test('recover：空 attemptIds 必须拒绝（桌面壳旧实现放行过，收敛后一致拒绝）', () => {
  assert.throws(() => validateTeamWorkReview({ kind: 'recover', attemptIds: [] }), /Invalid recovery attempt ids/)
})

test('file：路径空 / 哈希不是 64 位 hex 一律拒绝', () => {
  assert.throws(() => validateTeamWorkReview({ ...base, kind: 'file', relativePath: '', expectedHash: HEX64 }), /required/)
  assert.throws(() => validateTeamWorkReview({ ...base, kind: 'file', relativePath: 'docs/a.md', expectedHash: 'abc' }), /required/)
  assert.throws(() => validateTeamWorkReview({ ...base, kind: 'file', relativePath: 'docs/a.md' }), /required/)
})

test('未知 kind / 非对象一律拒绝（不猜、不给默认分支）', () => {
  assert.throws(() => validateTeamWorkReview({ ...base, kind: 'whatever' }), /Invalid review action/)
  assert.throws(() => validateTeamWorkReview({ ...base }), /Invalid review action/)
  assert.throws(() => validateTeamWorkReview(null), /Invalid review action/)
  assert.throws(() => validateTeamWorkReview('x'), /Invalid review action/)
})
