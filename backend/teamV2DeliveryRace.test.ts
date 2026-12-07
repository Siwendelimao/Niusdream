/**
 * 攻坚①：**多成员并发交付**的复现测试（真并发 = 两个子进程各自 deliverWorktree）。
 *
 * 为什么必须多进程：`deliverWorktree` 是同步函数，单进程里两个调用天然串行 ——
 * 那测出来的"没冲突"是假的。真实场景是两个成员会话在同一个后端进程里跑，
 * 各自交付时 `git -C <root> apply` 才是真并发（同一 .git，同一工作树）。
 *
 * 三件事分别测（对应交接单里的三个场景）：
 *   1. 不同文件并发交付 ⇒ 都成功，两个文件都在项目根，不留 index.lock；
 *   2. **同一文件、不同内容**并发交付 ⇒ **最多一个成功**，且项目根内容必须等于成功那一个
 *      —— 两个都成功 = 后交的静默覆盖前一个，这是要暴露的真 bug；
 *   3. 同一文件、相同内容 ⇒ 都对（去假冲突的 identical 分支），内容就是那唯一一份。
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createAttemptWorktree, deliverWorktree, removeAttemptWorktree, type WorktreeDelivery } from './teamV2Worktree.ts'

const SELF = fileURLToPath(import.meta.url)
const GIT = process.env.NIS_GIT || (process.platform === 'win32' ? 'C:/Program Files/Git/cmd/git.exe' : '/usr/bin/git')
const git = (cwd: string, ...args: string[]) => execFileSync(GIT, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

function repoFixture() {
  const root = mkdtempSync(join(tmpdir(), 'nis-deliver-race-'))
  git(root, 'init', '-q')
  git(root, 'config', 'user.email', 'fixture@nis.local')
  git(root, 'config', 'user.name', 'fixture')
  git(root, 'config', 'core.autocrlf', 'false')
  fs.writeFileSync(join(root, 'base.txt'), 'base\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'init')
  return root
}

/** 子进程入口：等到同一个绝对时刻再交付 —— 让两个 apply 真正撞在同一个时间窗里。 */
const childAt = process.argv.indexOf('--deliver-child')
if (childAt >= 0) {
  const dir = process.argv[childAt + 1]
  const root = process.argv[childAt + 2]
  const at = Number(process.argv[childAt + 3])
  setTimeout(async () => {
    const result: WorktreeDelivery = await deliverWorktree({ dir, root })
    process.stdout.write('RESULT:' + JSON.stringify(result) + '\n')
    process.exit(0)
  }, Math.max(0, at - Date.now()))
}

async function raceDeliver(dir: string, root: string, at: number): Promise<WorktreeDelivery> {
  const child = spawn(process.execPath, ['--import', 'tsx/esm', SELF, '--deliver-child', dir, root, String(at)], {
    cwd: dirname(SELF), stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout.on('data', d => { out += String(d) })
  child.stderr.on('data', d => { out += String(d) })
  await new Promise<void>((resolve, reject) => {
    child.on('close', code => code === 0 ? resolve() : reject(new Error('交付子进程退出码 ' + code + '：' + out.slice(0, 800))))
    child.on('error', reject)
  })
  const line = out.split(/\r?\n/).find(l => l.startsWith('RESULT:'))
  if (!line) throw new Error('交付子进程没有报结果：' + out.slice(0, 800))
  return JSON.parse(line.slice('RESULT:'.length)) as WorktreeDelivery
}

async function twoWorktrees(root: string) {
  const dir1 = join(root, '.nis-attempts', '1')
  const dir2 = join(root, '.nis-attempts', '2')
  assert.equal((await createAttemptWorktree({ root, dir: dir1 })).kind, 'worktree')
  assert.equal((await createAttemptWorktree({ root, dir: dir2 })).kind, 'worktree')
  return { dir1, dir2 }
}

async function cleanup(root: string, ...dirs: string[]) {
  for (const dir of dirs) { try { await removeAttemptWorktree({ root, dir }) } catch { /* 已删/没建 */ } }
  rmSync(root, { recursive: true, force: true })
}

/** 只有父进程（测试运行器）注册用例；子进程只负责"到点交付"这一件事。 */
if (childAt < 0) {
test('不同文件并发交付：两个都成功，产物都在，不留 index.lock', async () => {
  const root = repoFixture()
  const { dir1, dir2 } = await twoWorktrees(root)
  try {
    fs.writeFileSync(join(dir1, 'one.txt'), 'one\n')
    fs.writeFileSync(join(dir2, 'two.txt'), 'two\n')
    const at = Date.now() + 400
    const [r1, r2] = await Promise.all([raceDeliver(dir1, root, at), raceDeliver(dir2, root, at)])
    assert.ok(r1.ok, JSON.stringify(r1))
    assert.ok(r2.ok, JSON.stringify(r2))
    assert.equal(fs.readFileSync(join(root, 'one.txt'), 'utf8'), 'one\n')
    assert.equal(fs.readFileSync(join(root, 'two.txt'), 'utf8'), 'two\n')
    assert.equal(fs.existsSync(join(root, '.git', 'index.lock')), false, '交付不许在项目根留下 index.lock')
  } finally { await cleanup(root, dir1, dir2) }
})

test('同一文件、不同内容并发交付：每一轮都恰好一个成功，项目根必须是成功那一份（不许静默覆盖）', async () => {
  /* 并发结果不确定 ⇒ 单跑一次不算证据。跑 6 轮，每轮都是全新仓库。 */
  for (let round = 0; round < 6; round++) {
    const root = repoFixture()
    const { dir1, dir2 } = await twoWorktrees(root)
    try {
      /* 两单都"新建"同一个文件，内容不同 —— 谁先落地谁就是项目根的事实，另一个必须被判冲突。 */
      fs.writeFileSync(join(dir1, 'shared.txt'), 'from-attempt-1\n')
      fs.writeFileSync(join(dir2, 'shared.txt'), 'from-attempt-2\n')
      const at = Date.now() + 400
      const [r1, r2] = await Promise.all([raceDeliver(dir1, root, at), raceDeliver(dir2, root, at)])
      const winners = [r1.ok && 'att1', r2.ok && 'att2'].filter(Boolean) as string[]
      assert.equal(winners.length, 1, `第 ${round + 1} 轮：必须恰好一个成功（两个都成功 = 静默覆盖）：` + JSON.stringify({ r1, r2 }))
      const content = fs.readFileSync(join(root, 'shared.txt'), 'utf8')
      assert.equal(content, winners[0] === 'att1' ? 'from-attempt-1\n' : 'from-attempt-2\n',
        `第 ${round + 1} 轮：项目根内容必须等于报告成功的那一份：` + JSON.stringify({ winners, content }))
      assert.equal(fs.existsSync(join(root, '.git', 'index.lock')), false, '交付不许在项目根留下 index.lock')
    } finally { await cleanup(root, dir1, dir2) }
  }
})

/* ── 已知边界（不修，等老板拍板）───────────────────────────────────────────────
   **同一文件、相同内容**的两份交付，如果两个交付动作**跨进程**撞在同一时间窗里，
   会有一个报 "already exists in working directory" 而失败。
   根因：`deliverWorktree` 的"目标已存在且内容一致就剔除"是**读**，`git apply` 是**写**，
   这两步之间没有跨进程互斥 ⇒ 两边读的时候目标都还不存在，于是一个先创建、另一个被判冲突。
   影响：**不损坏数据**（项目根内容就是双方一致的那一份），代价是失败那一单被判 failed、白跑一次。
   为什么不在这里修：同进程内 `deliverWorktree` 是同步函数（JS 单线程），两次交付天然串行、撞不上；
   真会撞的只有"两个后端实例同时往同一个项目根交付"（例如 dev 后端 + 安装版同时跑团队单）。
   而修它要么加跨进程文件锁（要自己处理陈旧锁，弄不好会把交付全卡死），要么去解析 git 报错文本
   做二次判定（脆弱的补丁）—— 两条都不该自己拍。这里如实钉住现状，让失败理由可见。 */
test('同一文件、相同内容并发交付（跨进程）：两个都成功 —— 内容相同，任何一方落地都等于交付目的达成', async () => {
  const root = repoFixture()
  const { dir1, dir2 } = await twoWorktrees(root)
  try {
    fs.writeFileSync(join(dir1, 'same.txt'), 'identical\n')
    fs.writeFileSync(join(dir2, 'same.txt'), 'identical\n')
    const at = Date.now() + 400
    const [r1, r2] = await Promise.all([raceDeliver(dir1, root, at), raceDeliver(dir2, root, at)])
    const okCount = [r1.ok, r2.ok].filter(Boolean).length
    assert.equal(okCount, 2, '内容相同 ⇒ 两边交付目的都已达成，都该算成功（自动交付锁让它们串行，第二单走去假冲突分支）：' + JSON.stringify({ r1, r2 }))
    assert.equal(fs.readFileSync(join(root, 'same.txt'), 'utf8'), 'identical\n', '项目根内容必须就是那唯一一份')
    const failed = [r1, r2].filter(r => !r.ok) as Array<{ ok: false; reason: string }>
    if (failed.length) assert.match(failed[0].reason, /already exists in working directory/, '失败理由必须是"目标已存在"，不许是别的问题')
  } finally { await cleanup(root, dir1, dir2) }
})
}
