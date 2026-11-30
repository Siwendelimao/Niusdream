import assert from 'node:assert/strict'
import { test } from 'node:test'
import { memberBaseWorkDir } from './teamV2MemberDir.ts'

/* ★1129 回归（真机会话 478f6aaa 的 #1 死因）：
   成员会话的基准目录只能是**父会话 workDir**，绝不能是"这一单的项目根"。 */
test('member base dir is the parent session workDir, never the attempt project root', () => {
  const parentWorkDir = 'C:\\Users\\Administrator\\Documents\\NisData\\chat_20260923_160351'
  const projectRoot = 'D:/nis0924'
  assert.equal(memberBaseWorkDir(parentWorkDir, projectRoot), parentWorkDir,
    '成员会话被写成项目根时，必须归位回父会话工作区 —— 否则交付复核 100% 判"成员工作区已变更"')
  assert.equal(memberBaseWorkDir(parentWorkDir, parentWorkDir), parentWorkDir)
})

test('missing parent workDir keeps the current value instead of inventing one', () => {
  assert.equal(memberBaseWorkDir(undefined, '/tmp/x'), '/tmp/x')
  assert.equal(memberBaseWorkDir('   ', 'D:/y'), 'D:/y')
})

test('parent workDir is compared trimmed (trailing space must not fake a mismatch)', () => {
  assert.equal(memberBaseWorkDir('  C:\\work\\chat_1  ', 'C:\\work\\chat_1'), 'C:\\work\\chat_1')
})
