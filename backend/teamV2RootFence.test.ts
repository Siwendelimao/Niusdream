import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { diffRootTrees, snapshotRoot } from './teamV2RootFence.ts'

const GIT = process.env.NIS_GIT || (process.platform === 'win32' ? 'C:/Program Files/Git/cmd/git.exe' : '/usr/bin/git')
const git = (cwd: string, ...args: string[]) => execFileSync(GIT, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

/** 真实临时 git 仓库：有提交、有 .gitignore、有人手上还没提交的改动。 */
function repoFixture() {
  const root = mkdtempSync(join(tmpdir(), 'nis-root-fence-'))
  git(root, 'init', '-q')
  git(root, 'config', 'user.email', 'fixture@nis.local')
  git(root, 'config', 'user.name', 'fixture')
  git(root, 'config', 'core.autocrlf', 'false')
  fs.writeFileSync(join(root, '.gitignore'), 'backend/data/\n*.log\n')
  fs.writeFileSync(join(root, 'a.txt'), 'committed-a\n')
  fs.writeFileSync(join(root, 'b.txt'), 'committed-b\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'init')
  return root
}

function treeOf(root: string) {
  const snap = snapshotRoot(root)
  assert.equal(snap.kind, 'tree', JSON.stringify(snap))
  return (snap as { tree: string }).tree
}

function changesBetween(root: string, before: string, after: string) {
  const diff = diffRootTrees(root, before, after)
  assert.equal(diff.kind, 'diff', JSON.stringify(diff))
  return (diff as { changes: Array<{ path: string; status: string }> }).changes
}

test('同一份内容两次快照得到同一个 tree（内容级指纹，不受时间影响）', () => {
  const root = repoFixture()
  try {
    fs.writeFileSync(join(root, 'untracked.ts'), 'export const x = 1\n')
    fs.writeFileSync(join(root, 'a.txt'), 'working-copy\n')
    assert.equal(treeOf(root), treeOf(root))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('开工后成员写项目根——新增/修改/删除都出现在差集里', () => {
  const root = repoFixture()
  try {
    const base = treeOf(root)
    fs.writeFileSync(join(root, 'sneaked.md'), 'shell wrote me\n')
    fs.writeFileSync(join(root, 'a.txt'), 'shell edited me\n')
    fs.rmSync(join(root, 'b.txt'))
    const changes = changesBetween(root, base, treeOf(root))
    assert.deepEqual(changes.sort((x, y) => x.path.localeCompare(y.path)), [
      { path: 'a.txt', status: 'modified' },
      { path: 'b.txt', status: 'deleted' },
      { path: 'sneaked.md', status: 'added' },
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('开工前就已经是「已修改」的文件，开工后再改一次也必须被发现（git status 比对做不到这点）', () => {
  const root = repoFixture()
  try {
    /* 用户手上本来就有未提交改动 —— 此时 git status 一直是 M，靠它比对看不出开工后又改了。 */
    fs.writeFileSync(join(root, 'a.txt'), 'user-wip\n')
    const base = treeOf(root)
    assert.deepEqual(changesBetween(root, base, treeOf(root)), [], '没人动过 ⇒ 差集必须为空')
    fs.writeFileSync(join(root, 'a.txt'), 'user-wip + member edit\n')
    assert.deepEqual(changesBetween(root, base, treeOf(root)), [{ path: 'a.txt', status: 'modified' }])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('.gitignore 里的路径（运行时产物）不进快照 —— 日志天天变，不能把真信号淹没', () => {
  const root = repoFixture()
  try {
    const base = treeOf(root)
    fs.mkdirSync(join(root, 'backend', 'data'), { recursive: true })
    fs.writeFileSync(join(root, 'backend', 'data', 'sessions.jsonl'), 'noise\n')
    fs.writeFileSync(join(root, 'run.log'), 'noise\n')
    assert.deepEqual(changesBetween(root, base, treeOf(root)), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('项目根不是 git 仓库根 ⇒ plain（结构事实，不假装拍过）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nis-root-fence-plain-'))
  try {
    fs.writeFileSync(join(dir, 'a.txt'), 'x\n')
    const snap = snapshotRoot(dir)
    assert.equal(snap.kind, 'plain')
    assert.match((snap as { reason: string }).reason, /不是 git 仓库根/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
