import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { normalizeTeamV2Verify } from './teamV2Intake.ts'
import { runTeamV2Verify } from './teamV2Verifier.ts'

/* ★1129（老板拍板）：界面判据 —— 「AI 自己判断界面并交付」的机器那一半。
   这里只验判定口径：没接检查器要说没接、报错/溢出/元素缺要如实不过、过了就是过。 */

function ws() {
  const dir = mkdtempSync(join(tmpdir(), 'nis-verify-ui-'))
  writeFileSync(join(dir, 'x.txt'), 'hello')
  return dir
}

test('ui 判据归一：只收 http(s)，其余字段按范围校验', () => {
  const ok = normalizeTeamV2Verify({ ui: { url: 'http://127.0.0.1:5174/', expect: [{ selector: '#a', text: '确定' }] } })
  assert.equal(ok?.ui?.url, 'http://127.0.0.1:5174/')
  assert.equal(ok?.ui?.expect?.[0].selector, '#a')
  assert.throws(() => normalizeTeamV2Verify({ ui: { url: 'file:///d:/a.html' } }), /http\(s\) URL/)
  assert.throws(() => normalizeTeamV2Verify({ ui: { url: 'http://a/', shot: '../x.png' } }), /relative path/)
  assert.throws(() => normalizeTeamV2Verify({ ui: { url: 'http://a/', expect: [] } }), /1–10 entries/)
  /* 只有 ui 也算有判据；完全空则拒绝（判据不能是空的） */
  assert.ok(normalizeTeamV2Verify({ ui: { url: 'http://a/' } }))
  assert.throws(() => normalizeTeamV2Verify({}), /at least one of/)
})

test('ui 判据执行：检查器说不过 ⇒ 判据不过，原因原样进证据', async () => {
  const dir = ws()
  try {
    const outcome = await runTeamV2Verify({
      workspace: dir,
      verify: { ui: { url: 'http://127.0.0.1:5174/' } },
      uiExec: async () => ({ ok: false, detail: '页面报错：[error] boom；页面横向溢出 37px（视口 390px）' }),
    })
    assert.equal(outcome.verdict, 'fail')
    assert.match(String((outcome as any).reason), /界面判据未过/)
    assert.match(String((outcome as any).reason), /溢出 37px/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('ui 判据执行：检查器说通过 ⇒ 判据通过（不额外要求文件/命令）', async () => {
  const dir = ws()
  try {
    const outcome = await runTeamV2Verify({
      workspace: dir,
      verify: { ui: { url: 'http://127.0.0.1:5174/' } },
      uiExec: async () => ({ ok: true, detail: '界面检查通过' }),
    })
    assert.equal(outcome.verdict, 'pass')
    assert.equal(outcome.verdict === 'pass' && outcome.checks[0].kind, 'ui')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('界面检查器环境不可用 ⇒ needs-human（不算成员失败，不打回）', async () => {
  const dir = ws()
  try {
    const outcome = await runTeamV2Verify({
      workspace: dir,
      verify: { ui: { url: 'http://127.0.0.1:5174/' } },
      uiExec: async () => ({ ok: false, envError: true, detail: '内置浏览器没起来（dev 后端没有桌面壳）' }),
    })
    assert.equal(outcome.verdict, 'needs-human', '环境问题不能判成产物不合格')
    assert.match(String((outcome as any).reason), /环境不可用/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('写了 ui 判据但后端没接检查器 ⇒ 如实不过（绝不冒充通过）', async () => {
  const dir = ws()
  try {
    const outcome = await runTeamV2Verify({ workspace: dir, verify: { ui: { url: 'http://127.0.0.1:5174/' } } })
    assert.equal(outcome.verdict, 'fail')
    assert.match(String((outcome as any).reason), /没有接入界面检查器/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
