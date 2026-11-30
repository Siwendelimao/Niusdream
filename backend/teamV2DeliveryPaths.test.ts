import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deliveryEntries } from './teamV2DeliveryPaths.ts'

/* ★1129 回归（真机：产物点开 ENOENT）：产物清单必须由后端把**绝对路径**一起算好下发。
   前端原来只拿相对路径 + 当前会话 id，后端按会话 workDir 解析 ——
   项目根（D:/nis0924）与会话工作区（C:/.../chat_xxx）不是一个目录时必然拼错。 */
test('delivery entries carry the absolute path resolved against THIS request root', () => {
  const out = deliveryEntries('D:/nis0924', ['frontend/src/components/AgentModal.vue', 'frontend/src/utils/i18n.ts'])
  assert.equal(out.length, 2)
  assert.equal(out[0].path, 'frontend/src/components/AgentModal.vue')
  assert.equal(out[0].abs!.replace(/\\/g, '/'), 'D:/nis0924/frontend/src/components/AgentModal.vue',
    '绝对路径必须是 项目根 + 相对路径（不是会话工作区）')
})

test('an already-absolute file stays as it is (no double joins)', () => {
  const out = deliveryEntries('D:/nis0924', ['D:\\other\\place\\a.md'])
  assert.equal(out[0].abs!.replace(/\\/g, '/'), 'D:/other/place/a.md')
})

test('no root ⇒ no abs field (caller must then treat the entry as session-relative, never guess)', () => {
  const out = deliveryEntries('', ['docs/a.md'])
  assert.equal(out[0].path, 'docs/a.md')
  assert.equal('abs' in out[0], false)
})

test('duplicates are collapsed and blank entries dropped', () => {
  const out = deliveryEntries('D:/r', ['a.md', 'a.md', '  ', 'b.md'])
  assert.deepEqual(out.map(e => e.path), ['a.md', 'b.md'])
})
