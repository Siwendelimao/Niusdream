import test from 'node:test'
import assert from 'node:assert/strict'
import { validateTeam } from './teamsStore.ts'

/* ★1128k（老板："C 也可以跟随会话，也可以使用独立模型，和成员一样"）：
   验收模型配置的校验口径 —— 与成员**同一条规则**（independent 必须给 modelId），
   不默认、不静默改成 shared。缺省（没有 verifier 字段）= shared，老团队零影响。

   这里只测纯校验函数（不碰磁盘）：真实团队文件不允许在测试里被改写。 */

const member = (over: Record<string, unknown> = {}) => ({ id: 'm1', type: 'preset', preset: 'x', modelMode: 'shared', ...over })
const base = (over: Record<string, unknown> = {}) => ({
  id: 't1', name: '团队', description: '', mainPreset: 'team-lead', mode: 'auto', blackboard: true, members: [member()], ...over,
})

/* ★1128k（成员 effort 认 off 的那条规则）没有单测：`validateTeam` 在检查 effort 之前会先校验
   "成员引用的预设必须存在"，而单测环境没有预设目录 ⇒ 永远在读盘那一步就返回，
   断言会假通过（我实测写出来就是这条假绿）。这里**不放假绿**：
   规则本身与验收模型那条共用同一个写法（`memberEffort !== 'off' && !EFFORTS.includes(...)`），
   上面 verifier 的 off 用例已经覆盖同一行逻辑；成员侧靠真实团队保存验证。 */

test('verifier 缺省 = shared（老团队零影响）', () => {
  /* 老团队没有 verifier 字段；预设校验要先过（这里用真实存在的内置名会走另一个分支，
     所以只断言"错误里与 verifier 无关"） */
  const err = validateTeam(base())
  assert.ok(!String(err || '').includes('verifier'), `不该因缺 verifier 报错：${err}`)
})

test('verifier.modelMode 只能是 shared / independent（不静默改成 shared）', () => {
  assert.match(String(validateTeam(base({ verifier: { modelMode: 'auto' } }))), /verifier\.modelMode/)
  assert.match(String(validateTeam(base({ verifier: { modelMode: '' } }))), /verifier\.modelMode/)
  assert.match(String(validateTeam(base({ verifier: 'yes' }))), /verifier 必须是对象/)
})

test('independent 必须指定 modelId（与成员同一条规则）', () => {
  assert.match(String(validateTeam(base({ verifier: { modelMode: 'independent' } }))), /验收模型选择了独立模型，必须指定 modelId/)
  assert.match(String(validateTeam(base({ verifier: { modelMode: 'independent', modelId: '   ' } }))), /必须指定 modelId/)
})

test('effort 非空值必须是合法挡位；off / 空值 = 关闭思考（不报错、不落 effort）', () => {
  assert.match(String(validateTeam(base({ verifier: { modelMode: 'shared', effort: 'ultra-turbo' } }))), /推理挡位不合法/)
  const empty = validateTeam(base({ verifier: { modelMode: 'shared', effort: '  ' } }))
  assert.ok(!String(empty || '').includes('挡位'), `空 effort 不该报错：${empty}`)
  /* ★1128k（老板："给推理档位做个关闭功能"）：off 是显式关闭，不允许被当成非法挡位拒掉 */
  const off = validateTeam(base({ verifier: { modelMode: 'shared', effort: 'off' } }))
  assert.ok(!String(off || '').includes('挡位'), `off 不该报错：${off}`)
})
