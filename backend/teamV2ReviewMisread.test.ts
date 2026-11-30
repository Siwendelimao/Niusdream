import test from 'node:test'
import assert from 'node:assert/strict'
import { detectMisread } from './teamV2Reviewer.ts'

/* ★1128k（复测 P1 的回归锁）：**给了它产物、它却说"没提供"** 必须和"材料真的不够"分开记。
   实测 attempt 28：包里明明有 deliverables（path/lines/head），C 的 summary 却说
   「未提供 docs/v2-check/c-nothink.md 的内容、行数或路径证据」⇒ 好单被判 insufficient。 */

const deliverable = (path: string, lines: number | null = 4) => ({ path, bytes: 134, lines, head: '# 内容', ...(lines === null ? { note: '读取失败' } : {}) })
const opinion = (summary: string) => ({ status: 'insufficient' as const, summary })

test('有产物却声称“未提供” ⇒ misread', () => {
  assert.equal(detectMisread(opinion('仅核了回执 JSON；未提供 docs/v2-check/c-nothink.md 的内容、行数或路径证据'), [deliverable('docs/v2-check/c-nothink.md')]), true)
  assert.equal(detectMisread(opinion('无法核到产物，fileCheck 为 null'), [deliverable('a/b.md')]), true)
})

test('点名了产物路径 ⇒ 不算 misread（它其实看到了，可能在说某个点缺失）', () => {
  assert.equal(detectMisread(opinion('docs/a.md · 4 行，但未提供第 3 项要求的内容'), [deliverable('docs/a.md')]), false)
  assert.equal(detectMisread(opinion('b.md 只有 3 行，未见验收要求的第二点'), [deliverable('docs/b.md')]), false)
})

test('包里没有可读产物（空 / 读取失败）⇒ 不是 misread（那是真的不够）', () => {
  assert.equal(detectMisread(opinion('未提供任何内容'), []), false)
  assert.equal(detectMisread(opinion('未提供任何内容'), [deliverable('docs/x.md', null)]), false)
})

test('summary 正常给了依据 ⇒ 不是 misread', () => {
  assert.equal(detectMisread(opinion('docs/a.md · 4 行，符合“不超过 3 行”…实为 4 行'), [deliverable('docs/a.md')]), false)
})
