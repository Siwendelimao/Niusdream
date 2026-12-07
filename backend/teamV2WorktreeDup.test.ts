import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs, { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAttemptWorktree, deliverWorktree, removeAttemptWorktree } from './teamV2Worktree.ts'

/* ★1128k（隔离第二层·去假冲突）：成员绕过工作树、把文件直接写进项目根时，
   工作树里也有同样内容 ⇒ git apply 报 "already exists in working directory"，整单被判失败
   （实测 #21/#22）。这里钉住口径：
   · 目标已存在且**内容逐字节一致** ⇒ 算交付成功，文件照实记进交付清单（产物确实在项目根）
   · 内容**不一致** ⇒ 仍然失败（真冲突，两个人改了同一文件，worktree 留给人看） */

const GIT = process.env.NIS_GIT || (process.platform === 'win32' ? 'C:/Program Files/Git/cmd/git.exe' : '/usr/bin/git')
const git = (cwd, ...args) => execFileSync(GIT, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

function repoFixture() {
  const root = mkdtempSync(join(tmpdir(), 'nis-wt-dup-'))
  git(root, 'init', '-q')
  git(root, 'config', 'user.email', 'fixture@nis.local')
  git(root, 'config', 'user.name', 'fixture')
  git(root, 'config', 'core.autocrlf', 'false')
  fs.writeFileSync(join(root, 'a.txt'), 'committed-a\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'init')
  return root
}

test('交付时"目标已存在且内容一致"不算冲突（成员绕过工作树写了项目根）', async () => {
  const root = repoFixture()
  const dir = join(root, '.nis-attempts', '1')
  const body = '# 演示\n成员把同样内容写了两处\n'
  try {
    const init = await createAttemptWorktree({ root, dir })
    assert.equal(init.kind, 'worktree', JSON.stringify(init))
    /* 成员在工作树里写一份 */
    fs.mkdirSync(join(dir, 'docs'), { recursive: true })
    fs.writeFileSync(join(dir, 'docs', 'dup.md'), body)
    /* 同时（或另一个进程）把同样内容直接写进了项目根 —— 模拟绕过隔离 */
    fs.mkdirSync(join(root, 'docs'), { recursive: true })
    fs.writeFileSync(join(root, 'docs', 'dup.md'), body)

    const out = await deliverWorktree({ dir, root })
    assert.equal(out.ok, true, JSON.stringify(out))
    assert.deepEqual(out.files, ['docs/dup.md'], '交付清单要包含这个文件（产物确实在项目根）')
    assert.equal(fs.readFileSync(join(root, 'docs', 'dup.md'), 'utf8'), body, '主工作区内容不变')
  } finally {
    try { await removeAttemptWorktree({ root, dir }) } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true })
  }
})

test('内容不一致仍然是真冲突：交付失败、主工作区一个字节都不动', async () => {
  const root = repoFixture()
  const dir = join(root, '.nis-attempts', '2')
  try {
    const init = await createAttemptWorktree({ root, dir })
    assert.equal(init.kind, 'worktree', JSON.stringify(init))
    fs.mkdirSync(join(dir, 'docs'), { recursive: true })
    fs.writeFileSync(join(dir, 'docs', 'clash.md'), '工作树版本\n')
    fs.mkdirSync(join(root, 'docs'), { recursive: true })
    fs.writeFileSync(join(root, 'docs', 'clash.md'), '项目根版本\n')

    const out = await deliverWorktree({ dir, root })
    assert.equal(out.ok, false, JSON.stringify(out))
    assert.equal(fs.readFileSync(join(root, 'docs', 'clash.md'), 'utf8'), '项目根版本\n', '冲突时主工作区不许被改')
  } finally {
    try { await removeAttemptWorktree({ root, dir }) } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true })
  }
})
