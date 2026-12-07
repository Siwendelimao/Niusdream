import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createAttemptWorktree, deliverWorktree, removeAttemptWorktree, sweepAttemptWorktrees, worktreeChangedFiles } from './teamV2Worktree.ts'

const GIT = process.env.NIS_GIT || (process.platform === 'win32' ? 'C:/Program Files/Git/cmd/git.exe' : '/usr/bin/git')
const git = (cwd: string, ...args: string[]) => execFileSync(GIT, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

/** 一个真实的临时 git 仓库（有提交、有配置），不碰任何真实项目。 */
function repoFixture() {
  const root = mkdtempSync(join(tmpdir(), 'nis-wt-root-'))
  git(root, 'init', '-q')
  git(root, 'config', 'user.email', 'fixture@nis.local')
  git(root, 'config', 'user.name', 'fixture')
  git(root, 'config', 'core.autocrlf', 'false')
  fs.writeFileSync(join(root, 'a.txt'), 'committed-a\n')
  fs.writeFileSync(join(root, 'app.ts'), 'export const v = 1\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'init')
  return root
}

test('worktree seeds from the CURRENT working tree (uncommitted + untracked), not HEAD', async (t) => {
  const root = repoFixture()
  const dir = join(root, '.nis-attempts', '1')
  try {
    /* 用户手上还没提交的改动 + 还没 git add 的新文件 —— 成员必须都看得到。 */
    fs.writeFileSync(join(root, 'a.txt'), 'working-copy-a\n')
    fs.writeFileSync(join(root, 'new-untracked.ts'), 'export const fresh = true\n')

    const init = await createAttemptWorktree({ root, dir })
    assert.equal(init.kind, 'worktree', JSON.stringify(init))
    assert.equal(fs.readFileSync(join(dir, 'a.txt'), 'utf8'), 'working-copy-a\n', '种子必须是工作区当前内容，不是 HEAD')
    assert.equal(fs.readFileSync(join(dir, 'new-untracked.ts'), 'utf8'), 'export const fresh = true\n', '未跟踪文件也要在')
    assert.equal(fs.readFileSync(join(dir, 'app.ts'), 'utf8'), 'export const v = 1\n')
  } finally {
    await removeAttemptWorktree({ root, dir })
    rmSync(root, { recursive: true, force: true })
  }
})

test('delivery applies only the member change back to the project root', async (t) => {
  const root = repoFixture()
  const dir = join(root, '.nis-attempts', '2')
  try {
    /* 工作区里的未跟踪杂项（锁文件/临时产物）：种子会带进 worktree，但交付时**不能**跟着交付。 */
    fs.writeFileSync(join(root, 'scratch.lock'), 'lock\n')
    const init = await createAttemptWorktree({ root, dir })
    assert.equal(init.kind, 'worktree')
    assert.deepEqual(await worktreeChangedFiles(dir), [], '种子提交成 baseline 之后，工作树必须是干净的')
    /* 成员在 worktree 里干活：改一个、建一个。 */
    fs.writeFileSync(join(dir, 'a.txt'), 'member-edited-a\n')
    fs.writeFileSync(join(dir, 'member-added.ts'), 'export const added = 1\n')
    assert.deepEqual((await worktreeChangedFiles(dir)).sort(), ['a.txt', 'member-added.ts'].sort())

    const out = await deliverWorktree({ dir, root })
    assert.equal(out.ok, true, JSON.stringify(out))
    assert.equal(fs.readFileSync(join(root, 'a.txt'), 'utf8'), 'member-edited-a\n')
    assert.equal(fs.readFileSync(join(root, 'member-added.ts'), 'utf8'), 'export const added = 1\n')
    assert.equal(fs.readFileSync(join(root, 'scratch.lock'), 'utf8'), 'lock\n', '未跟踪的种子文件不许被交付覆盖/删除')
  } finally {
    await removeAttemptWorktree({ root, dir })
    rmSync(root, { recursive: true, force: true })
  }
})

test('a conflicting delivery is refused and never leaves conflict markers in the project root', async (t) => {
  const root = repoFixture()
  const dir = join(root, '.nis-attempts', '3')
  try {
    assert.equal((await createAttemptWorktree({ root, dir })).kind, 'worktree')
    fs.writeFileSync(join(dir, 'a.txt'), 'member-line\n')
    /* 成员跑的同时，用户也改了同一个文件 —— 这就是必须 check 而不是直接 apply 的场景。 */
    fs.writeFileSync(join(root, 'a.txt'), 'user-line\n')

    const out = await deliverWorktree({ dir, root })
    assert.equal(out.ok, false, '冲突必须判失败')
    assert.match(out.ok === false ? out.reason : '', /冲突|apply/)
    assert.equal(fs.readFileSync(join(root, 'a.txt'), 'utf8'), 'user-line\n', '失败时主工作区一个字节都不许动')
    assert.ok(!fs.readFileSync(join(root, 'a.txt'), 'utf8').includes('<<<<<<<'))
  } finally {
    await removeAttemptWorktree({ root, dir })
    rmSync(root, { recursive: true, force: true })
  }
})

test('sweep removes orphan attempt worktrees but keeps the ones still under review', async (t) => {
  const root = repoFixture()
  const keepDir = join(root, '.nis-attempts', 'keep')
  const dropDir = join(root, '.nis-attempts', 'drop')
  try {
    assert.equal((await createAttemptWorktree({ root, dir: keepDir })).kind, 'worktree')
    assert.equal((await createAttemptWorktree({ root, dir: dropDir })).kind, 'worktree')
    const removed = await sweepAttemptWorktrees(root, new Set([keepDir]))
    assert.deepEqual(removed.map(p => p.replace(/\\/g, '/').split('/').pop()), ['drop'])
    assert.ok(fs.existsSync(keepDir), '待核的单必须留着现场')
    assert.ok(!fs.existsSync(dropDir))
    assert.ok(!git(root, 'worktree', 'list', '--porcelain').includes('.nis-attempts/drop'))
  } finally {
    await removeAttemptWorktree({ root, dir: keepDir })
    rmSync(root, { recursive: true, force: true })
  }
})

test('a plain directory is reported as such when the root is not a git repository', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nis-wt-plain-'))
  try {
    const init = await createAttemptWorktree({ root, dir: join(root, '.nis-attempts', '4') })
    assert.equal(init.kind, 'plain')
    assert.ok(init.kind === 'plain' && /git/.test(init.reason))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('成员改了共享项目档案（NIS-notes.md）⇒ 拦下不回写，其余产物照常交付', async () => {
  const root = repoFixture()
  const dir = join(root, '.nis-attempts', '5')
  try {
    /* 项目档案是主 agent/用户写的共享事实（未跟踪文件，会随种子进工作树）。 */
    fs.writeFileSync(join(root, 'NIS-notes.md'), '# 项目档案\n主 agent 写的内容\n')
    assert.equal((await createAttemptWorktree({ root, dir })).kind, 'worktree')
    /* 成员既改了共享档案，又写了正常产物。 */
    fs.writeFileSync(join(dir, 'NIS-notes.md'), '# 项目档案\n成员自己的模板\n')
    fs.writeFileSync(join(dir, 'out.md'), 'ok\n')
    const out = await deliverWorktree({ dir, root })
    assert.equal(out.ok, true, JSON.stringify(out))
    assert.deepEqual(out.ok && out.files, ['out.md'], '正常产物照常交付')
    assert.deepEqual(out.ok && out.sharedSkipped, ['NIS-notes.md'], '共享档案必须被单独报出来')
    assert.equal(fs.readFileSync(join(root, 'NIS-notes.md'), 'utf8'), '# 项目档案\n主 agent 写的内容\n',
      '项目根那份一个字都不许动')
    assert.equal(fs.readFileSync(join(root, 'out.md'), 'utf8'), 'ok\n')
  } finally {
    await removeAttemptWorktree({ root, dir })
    rmSync(root, { recursive: true, force: true })
  }
})

test('只改了共享档案 ⇒ 交付结果为"没有可交付文件"，但仍如实报出改过档案', async () => {
  const root = repoFixture()
  const dir = join(root, '.nis-attempts', '6')
  try {
    fs.writeFileSync(join(root, 'NIS-notes.md'), '# 项目档案\n原内容\n')
    assert.equal((await createAttemptWorktree({ root, dir })).kind, 'worktree')
    fs.writeFileSync(join(dir, 'NIS-notes.md'), '# 项目档案\n成员改写\n')
    const out = await deliverWorktree({ dir, root })
    assert.equal(out.ok, true, JSON.stringify(out))
    assert.deepEqual(out.ok && out.files, [])
    assert.deepEqual(out.ok && out.sharedSkipped, ['NIS-notes.md'])
    assert.equal(fs.readFileSync(join(root, 'NIS-notes.md'), 'utf8'), '# 项目档案\n原内容\n')
  } finally {
    await removeAttemptWorktree({ root, dir })
    rmSync(root, { recursive: true, force: true })
  }
})
