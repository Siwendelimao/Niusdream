/* ★1129i：命令行当"次级身份"（没有启动指纹时用它安全核对，见 procKillByPid）。
   纯函数口径必须钉住：只有逐字一致（空白归一后）才算同一进程 —— 否则宁可拒绝，绝不误杀。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { sameCmdline } from './procIdentity.ts'

test('命令行比对：空白归一后逐字一致才算同一进程', () => {
  assert.equal(sameCmdline('node  a.js   --x', 'node a.js --x'), true, '多余空白不影响')
  assert.equal(sameCmdline('  node a.js --x  ', 'node a.js --x'), true, '首尾空白不影响')
  assert.equal(sameCmdline('node a.js --x', 'node a.js --y'), false, '参数不同 ⇒ 不是同一进程')
  assert.equal(sameCmdline('node a.js', 'node b.js'), false, '不同脚本 ⇒ 不是同一进程')
  assert.equal(sameCmdline('', 'node a.js'), false, '空串不可当身份（宁拒不误杀）')
  assert.equal(sameCmdline('node a.js', ''), false, '空串不可当身份（宁拒不误杀）')
})

test('命令行比对：大小写敏感（路径/参数本身就是敏感的）', () => {
  assert.equal(sameCmdline('node C:\\App\\a.js', 'node c:\\app\\a.js'), false)
})
