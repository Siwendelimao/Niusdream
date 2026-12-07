/**
 * 团队 V2 · attempt 的 git worktree 隔离（★1128 老板拍板「按 git 那种做法」）
 *
 * 为什么要有这一层：
 *   .nis-attempts/<id> 原来是**空目录** —— 成员手里没有项目代码，只能按任务里的绝对路径
 *   直接改主工作区，于是「沙箱隔离」在事实上不存在，交付时的合并也无产物可合。
 *   git worktree 给的正是缺的那一块：**独立工作树 + 与项目根一致的相对路径 + 独立 git 索引**。
 *
 * 一次 attempt 的完整生命周期（每一步都有明确的事实依据，没有"试试看"）：
 *
 *   建树   worktree add --detach HEAD
 *          ↓ 基线差异：`git -C <root> diff --binary HEAD` → `git -C <wt> apply`
 *            （已跟踪文件的未提交改动；用 git 自己的补丁而不是 copy 文件 —— copy 会因行尾
 *             转换把每个文件都变成"已修改"，实测过一次，整个仓库 2400+ 文件全被标脏）
 *          ↓ 未跟踪文件逐个 copy（新模块/文档，成员必须看得到）
 *          ↓ node_modules 用 junction 借（pnpm 的链接结构整目录链接后仍有效；不借跑不了构建）
 *          ↓ **baseline commit**：把上面这堆种子提交成 worktree 的一个 commit
 *            ⇒ 之后 `git status` 干净；交付时 `diff baseline` 只含**成员自己的改动**
 *            （没有 baseline，未跟踪的锁文件/临时目录会跟着交付，实测直接 apply 失败）
 *
 *   交付   `git -C <wt> add -A` → `diff --cached <baseline>` → `git -C <root> apply --check --3way`
 *          ⇒ check 不写盘：冲突时主仓库一个字节都不动，worktree 留着给人看现场。
 *
 *   善后   交付成功 / 用户确认后 → `worktree remove --force` + 摘 junction + `prune`
 *          进程崩了 → 启动 `sweepAttemptWorktrees`（待核的单保留现场，其余全清）
 *
 * 非 git 仓库 / 空仓库（没有任何提交）：返回 `plain`，调用方沿用原来的空目录沙箱 ——
 * 这是**结构事实的分支**，不是"失败就凑合"。
 */
import { execFileSync, spawn } from 'node:child_process'
import { procStartStampAsync } from './procIdentity.ts'
import { isInternalRuntimePath } from './teamV2RootFence.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const GIT = process.env.NIS_GIT
  || (process.platform === 'win32' ? 'C:/Program Files/Git/cmd/git.exe' : '/usr/bin/git')

/** worktree 目录名约定：只有这个前缀下的 worktree 会被自动清孤儿。 */
export const ATTEMPT_DIR = '.nis-attempts'
/** baseline commit 的消息前缀（人看 git log 时能认出来这是种子，不是成员提交）。 */
const BASELINE_MSG = '[nis-team] worktree seed baseline'
const DEP_LINKS = ['node_modules', 'frontend/node_modules']

/** ★1128（老板点出的真问题）：**工作区级共享档案，成员改动不许随交付回写项目根**。
 *  病案（真机 #43）：成员在自己的 worktree 里用 project_note 写 NIS-notes.md，交付把它整份盖回
 *  项目根 —— 主 agent/用户写的那份项目档案被成员的模板覆盖（复测窗口也报过同一现象）。
 *  为什么不能只靠预设白名单：成员用 fs_write 一样能改（文件在它 worktree 里看得见），白名单拦不住。
 *  所以在**交付这个唯一出口**上按"文件归谁"拦：共享档案一律不回写，只如实记下谁改过、留给调用方报警。
 *  名单只放这一个：项目档案是「一份」，不是「一类」—— 再往这里加东西要先问清楚它是不是共享可变状态。 */
const SHARED_ARCHIVE_FILES = ['NIS-notes.md']

export type GitRun = { code: number; out: string; err: string }

/** 唯一的 git 调用封装（NIS_GIT 可覆盖；env 用于给快照换临时索引，绝不动真实暂存区）。 */
export function runGit(args: string[], cwd?: string, env?: NodeJS.ProcessEnv): GitRun {
  try {
    const out = execFileSync(GIT, args, {
      cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      /* 只在调用方显式给了 env 时才整体替换（GIT_INDEX_FILE 这类）——没给就沿用父进程环境。 */
      ...(env ? { env } : {}),
    })
    return { code: 0, out: String(out), err: '' }
  } catch (error: any) {
    return {
      code: typeof error?.status === 'number' ? error.status : 1,
      out: String(error?.stdout || ''),
      err: String(error?.stderr || error?.message || ''),
    }
  }
}

const norm = (p: string) => path.resolve(p).replace(/\\/g, '/').toLowerCase()

/** ★1130（实测：`session.list` 首次 15.8 秒，profile 里 62.5% 卡在 spawn ——
 *  调用链 `session.list → readMemberActivity → teamV2HostFor → openTeamV2SessionHost →
 *  sweepAttemptWorktrees → isGitRoot/runGit → execFileSync git`）：
 *  **异步**版 git 调用。语义与 runGit 逐字一致（同样的 argv、同样的 code/out/err 三态），
 *  只是不阻塞事件循环。凡是"清扫/善后/预热"这类**可以等**的场景都必须用它；
 *  提交/交付那种"必须拿到结果才能继续"的同步路径保持 runGit（它们不在高频请求路径上）。
 */
export function runGitAsync(args: string[], cwd?: string, env?: NodeJS.ProcessEnv): Promise<GitRun> {
  return new Promise(resolve => {
    let done = false
    const finish = (v: GitRun) => { if (!done) { done = true; resolve(v) } }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(GIT, args, {
        cwd, windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(env ? { env } : {}),
      })
    } catch (error: any) {
      return finish({ code: 1, out: '', err: String(error?.message || error) })
    }
    let out = '', err = ''
    child.stdout?.on('data', d => { out += String(d) })
    child.stderr?.on('data', d => { err += String(d) })
    child.on('error', (e: any) => finish({ code: 1, out, err: err + String(e?.message || e) }))
    child.on('close', (code: number | null) => finish({ code: typeof code === 'number' ? code : 1, out, err }))
  })
}

/** 这个目录是不是**一个 git 仓库的根**（不是随便一个子目录）。
 *  ★1130：异步版给清扫用（同步版每次起一个 git 进程 100~500ms，扫十几个根就是几秒冻结）。 */
export async function isGitRootAsync(root: string): Promise<boolean> {
  const top = await runGitAsync(['-C', root, 'rev-parse', '--show-toplevel'])
  if (top.code !== 0) return false
  return norm(top.out.trim()) === norm(root)
}

export function isGitRoot(root: string): boolean {
  const top = runGit(['-C', root, 'rev-parse', '--show-toplevel'])
  if (top.code !== 0) return false
  return norm(top.out.trim()) === norm(root)
}

/** worktree 的管理目录（`.git` 文件里 `gitdir:` 指向的那一层）—— baseline 记在这里，不进工作区。 */
function worktreeGitDir(dir: string): string | null {
  try {
    const text = fs.readFileSync(path.join(dir, '.git'), 'utf8')
    const m = /^gitdir:\s*(.+)$/m.exec(text)
    return m ? path.resolve(dir, m[1].trim()) : null
  } catch { return null }
}

function writeBaseline(dir: string, sha: string): void {
  const gitDir = worktreeGitDir(dir)
  if (!gitDir) return
  try { fs.writeFileSync(path.join(gitDir, 'nis-baseline'), sha, 'utf8') } catch { /* 读不到就按"没有 baseline"处理 */ }
}

function readBaseline(dir: string): string | null {
  const gitDir = worktreeGitDir(dir)
  if (!gitDir) return null
  try {
    const sha = fs.readFileSync(path.join(gitDir, 'nis-baseline'), 'utf8').trim()
    return /^[0-9a-f]{7,40}$/i.test(sha) ? sha : null
  } catch { return null }
}

export type WorktreeInit =
  | { kind: 'worktree'; dir: string; baseline: string; patched: number; copied: number; links: string[]; warnings: string[] }
  | { kind: 'plain'; dir: string; reason: string }
  | { kind: 'failed'; reason: string }

/** 已跟踪文件的未提交改动：用 git 自己的补丁搬过去（不用 copy —— 行尾转换会把整棵树标脏）。 */
async function applyTrackedDelta(root: string, dir: string): Promise<{ patched: number; warnings: string[] }> {
  const diff = await runGitAsync(['-C', root, 'diff', '--binary', 'HEAD'])
  if (diff.code !== 0) return { patched: 0, warnings: ['git diff HEAD 失败：' + diff.err.trim().slice(0, 200)] }
  if (!diff.out.trim()) return { patched: 0, warnings: [] }
  const patchFile = path.join(os.tmpdir(), `nis-team-base-${process.pid}-${Date.now()}.patch`)
  try {
    fs.writeFileSync(patchFile, diff.out, 'utf8')
    const applied = await runGitAsync(['-C', dir, 'apply', '--binary', patchFile])
    if (applied.code !== 0) {
      /* 补丁打不上 = 种子不完整 ⇒ 明确失败，不让成员在一份缺件的代码上干活。 */
      return { patched: 0, warnings: ['未提交改动打不进工作树：' + (applied.err.trim() || applied.out.trim()).slice(0, 300)] }
    }
    return { patched: diff.out.split('\n').filter(l => l.startsWith('diff --git')).length, warnings: [] }
  } finally {
    try { fs.rmSync(patchFile, { force: true }) } catch { /* 临时文件删不掉不影响结果 */ }
  }
}

/** 未跟踪但没被忽略的文件（新模块/文档/一次性脚本）：逐个 copy，成员必须看得到。 */
async function copyUntracked(root: string, dir: string): Promise<{ copied: number; warnings: string[] }> {
  const listed = await runGitAsync(['-C', root, 'ls-files', '-z', '--others', '--exclude-standard'])
  const warnings: string[] = []
  if (listed.code !== 0) return { copied: 0, warnings: ['git ls-files --others 失败：' + listed.err.trim().slice(0, 200)] }
  /* ★1133（老板："成员交完之后完全不会遇到堵塞"）：这一步要搬**上千个**未跟踪文件
     （实测本项目 2237 个），原来用 `statSync + copyFileSync` 同步复制 —— 建一次工作树就把
     事件循环按住好几秒（日志实测"工作树就绪"距派单 8~17 秒）。改成异步 IO：
     并发上限 8（够快，又不会把磁盘/句柄打爆）。语义不变：逐个文件、失败只记不中断。 */
  const rels = listed.out.split('\0').filter(Boolean).filter(rel => rel.split(/[\\/]/)[0] !== ATTEMPT_DIR)
  let copied = 0
  const CONCURRENCY = 8
  let cursor = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const idx = cursor++
      if (idx >= rels.length) return
      const rel = rels[idx]
      const src = path.join(root, rel)
      const dst = path.join(dir, rel)
      try {
        const stat = await fs.promises.stat(src)
        if (!stat.isFile()) continue
        await fs.promises.mkdir(path.dirname(dst), { recursive: true })
        await fs.promises.copyFile(src, dst)
        copied++
      } catch (error) {
        if (warnings.length < 10) warnings.push(`${rel}：${String((error as Error)?.message || error).slice(0, 120)}`)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, rels.length || 1) }, () => worker()))
  return { copied, warnings }
}

/** 依赖不复制，用 junction 借：pnpm 的 node_modules 整目录链接后 `.bin` 相对链接仍然有效。 */
function linkDependencies(root: string, dir: string): { links: string[]; warnings: string[] } {
  const links: string[] = []
  const warnings: string[] = []
  for (const rel of DEP_LINKS) {
    const src = path.join(root, rel)
    const dst = path.join(dir, rel)
    if (!fs.existsSync(src)) continue                    // 这个项目没装这层依赖 —— 不是错
    if (fs.existsSync(dst)) continue                     // worktree 自己已经有 —— 不覆盖
    try {
      fs.symlinkSync(src, dst, 'junction')
      links.push(rel)
    } catch (error) {
      /* 没链上 = 成员跑不了构建/测试，但读改代码与交付不受影响 ⇒ 如实带回，不假装成功。 */
      warnings.push(`${rel} 未能链接：${String((error as Error)?.message || error).slice(0, 120)}`)
    }
  }
  return { links, warnings }
}

/** 把种子提交成 worktree 的一个 commit —— 交付时以它为界，只拿成员的改动。 */
async function commitBaseline(dir: string): Promise<{ sha: string | null; warning?: string }> {
  const added = await runGitAsync(['-C', dir, 'add', '-A'])
  if (added.code !== 0) return { sha: null, warning: 'git add -A（种子）失败：' + added.err.trim().slice(0, 200) }
  const committed = await runGitAsync([
    '-C', dir, '-c', 'user.name=nis-team', '-c', 'user.email=nis-team@local',
    'commit', '-q', '--allow-empty', '--no-verify', '-m', BASELINE_MSG,
  ])
  if (committed.code !== 0) return { sha: null, warning: 'baseline commit 失败：' + (committed.err.trim() || committed.out.trim()).slice(0, 300) }
  const head = await runGitAsync(['-C', dir, 'rev-parse', 'HEAD'])
  if (head.code !== 0) return { sha: null, warning: '读 baseline sha 失败：' + head.err.trim().slice(0, 200) }
  return { sha: head.out.trim() }
}

/**
 * 为一个 attempt 建独立工作树，并把主工作区的当前内容种进去（提交成 baseline）。
 * 返回 kind='plain' 时调用方应沿用普通目录（非 git 仓库/无提交）。
 */
export async function createAttemptWorktree(input: { root: string; dir: string }): Promise<WorktreeInit> {
  const root = path.resolve(input.root)
  const dir = path.resolve(input.dir)
  if (!(await isGitRootAsync(root))) return { kind: 'plain', dir, reason: '项目根不是 git 仓库根' }
  if ((await runGitAsync(['-C', root, 'rev-parse', '--verify', 'HEAD'])).code !== 0) return { kind: 'plain', dir, reason: 'git 仓库还没有任何提交' }
  /* 目标必须是空的/不存在的：worktree add 不接受一个已存在的目录。 */
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* 删不掉时 add 会自己报错，不在这里吞 */ }
  const add = await runGitAsync(['-C', root, 'worktree', 'add', '--detach', dir, 'HEAD'])
  if (add.code !== 0) return { kind: 'failed', reason: 'git worktree add 失败：' + add.err.trim().slice(0, 400) }

  const delta = await applyTrackedDelta(root, dir)
  const untracked = await copyUntracked(root, dir)
  const linked = await linkDependencies(root, dir)
  const warnings = [...delta.warnings, ...untracked.warnings, ...linked.warnings]
  const baseline = await commitBaseline(dir)
  if (!baseline.sha) {
    /* 没有 baseline = 交付时无法把"成员的改动"和"种子"分开 ⇒ 这一单不能开工（宁可失败也不瞎交付）。 */
    await removeAttemptWorktree({ root, dir })
    return { kind: 'failed', reason: baseline.warning || 'worktree 基线提交失败' }
  }
  writeBaseline(dir, baseline.sha)
  return { kind: 'worktree', dir, baseline: baseline.sha, patched: delta.patched, copied: untracked.copied, links: linked.links, warnings }
}

/** worktree 里相对 baseline 有变化的文件（交付前给日志/卡片用）。 */
export async function worktreeChangedFiles(dir: string): Promise<string[]> {
  const baseline = readBaseline(dir)
  if (!baseline) return []
  await runGitAsync(['-C', dir, 'add', '-A'])
  const r = await runGitAsync(['-C', dir, 'diff', '--cached', '--name-only', baseline])
  if (r.code !== 0) return []
  return r.out.split('\n').map(s => s.trim()).filter(Boolean)
}

export type WorktreeDelivery =
  | { ok: true; files: string[]; sharedSkipped?: string[] }
  | { ok: false; reason: string; files: string[]; sharedSkipped?: string[] }

/**
 * ★1128（回归实测第 4 轮抓到）：**同一项目根的交付必须跨进程互斥**。
 *
 * 病案：两个进程同时交付"同一文件、内容不同"，两个 `git apply --check` 都在对方 apply 之前通过，
 * 于是都 apply —— 后写的**静默覆盖**前面的，而**两单都报成功**（测试第 4 轮复现，不是理论问题）。
 * 为什么不靠"apply 后再核内容"：A 先 apply 再核验通过、B 随后覆盖，A 已经报成功了，核验挡不住。
 *
 * 做法：`<git-dir>/nis-deliver.lock` 独占创建（`wx`，操作系统级原子）。
 *   · 抢到 ⇒ 交付，finally 释放；
 *   · 抢不到 ⇒ **排队等**（每 50ms 一次，最多 15 秒）—— 这是 mutex 的串行化语义；
 *   · 等待中每 2 秒探一次持有者：进程已退出 / 查不到 ⇒ 陈旧锁，清掉重抢（**只在确认死亡后清理，绝不抢活锁**）；
 *   · 15 秒仍未释放 ⇒ 明确失败（锁冲突是真问题，暴露给人，不无限重试）。
 */
const DELIVER_LOCK_WAIT_MS = 15000
const DELIVER_LOCK_POLL_MS = 50

const sleep = (ms: number): Promise<void> => new Promise<void>(resolve => setTimeout(resolve, ms))

async function deliverLockPath(root: string): Promise<string> {
  const r = await runGitAsync(['-C', root, 'rev-parse', '--git-path', 'nis-deliver.lock'])
  if (r.code !== 0) throw new Error('git rev-parse --git-path 失败：' + r.err.trim().slice(0, 200))
  return path.resolve(root, r.out.trim())
}

async function acquireDeliverLock(root: string): Promise<{ release: () => void }> {
  const lockPath = await deliverLockPath(root)
  const release = () => { try { fs.rmSync(lockPath, { force: true }) } catch { /* 释放失败不影响交付结果 */ } }
  const grab = (): boolean => {
    try {
      const fd = fs.openSync(lockPath, 'wx')
      try { fs.writeSync(fd, String(process.pid)) } finally { fs.closeSync(fd) }
      return true
    } catch (error: any) {
      if (error?.code === 'EEXIST') return false
      throw new Error('交付锁无法创建：' + String(error?.message || error).slice(0, 200))
    }
  }
  if (grab()) return { release }
  const started = Date.now()
  let lastProbe = started
  for (;;) {
    if (Date.now() - started > DELIVER_LOCK_WAIT_MS) {
      throw new Error(`另一个进程正在向这个项目根交付（锁 ${lockPath} 超过 ${DELIVER_LOCK_WAIT_MS / 1000} 秒未释放），本次交付未执行`)
    }
    await sleep(DELIVER_LOCK_POLL_MS)
    if (grab()) return { release }
    /* 每 2 秒确认一次持有者是否还活着：只有**确认已死/查不到**才清锁。 */
    if (Date.now() - lastProbe >= 2000) {
      lastProbe = Date.now()
      let holder: number | null = null
      try { holder = Number(String(fs.readFileSync(lockPath, 'utf8')).trim()) || null } catch { holder = null }
      const stamp = holder && Number.isSafeInteger(holder) && holder > 0 ? await procStartStampAsync(holder) : ''
      if (stamp === '') {   /* '' = 确实查无此进程；null/非空都不算死 */
        try { fs.rmSync(lockPath, { force: true }) } catch { /* 清不掉就继续等 */ }
      }
    }
  }
}

/**
 * 把 worktree 的改动（相对 baseline）交付回主工作区。
 * **先 check 再 apply**：check 不写盘 —— 冲突时主仓库一个字节都不动，worktree 留着给人看。
 */
export async function deliverWorktree(input: { dir: string; root: string }): Promise<WorktreeDelivery> {
  const dir = path.resolve(input.dir)
  const root = path.resolve(input.root)
  const baseline = readBaseline(dir)
  if (!baseline) return { ok: false, reason: '工作树没有基线记录（不是本进程创建的，或基线提交丢失）；不交付', files: [] }
  const added = await runGitAsync(['-C', dir, 'add', '-A'])
  if (added.code !== 0) return { ok: false, reason: 'git add -A 失败：' + added.err.trim().slice(0, 300), files: [] }
  const names = await runGitAsync(['-C', dir, 'diff', '--cached', '--name-only', baseline])
  if (names.code !== 0) return { ok: false, reason: 'git diff 失败：' + names.err.trim().slice(0, 300), files: [] }
  let files = names.out.split('\n').map(s => s.trim()).filter(Boolean)
  /* ★1146（真机实测：交付清单里混进了 `.nis-history/changes.json`）：
     NIS 自己的运行目录不是"成员交付的产物"，不进清单、也不该被 apply 回项目根。
     与 `teamV2RootFence.isInternalRuntimePath` 同一口径（唯一实现）。
     ⚠️ ★1149b（复测抓到的第二个坑）：**光从清单里剔不够** —— 后面的补丁是
     `git diff --cached` 从**索引**生成的，索引里还躺着这些内部文件 ⇒ apply 时它们在 #1 落地，
     后面几单就报 `交付冲突：.nis-history/changes.json: already exists`（真机 31f7d0b2 的 #2/#3 就这么挂的）。
     所以与"共享档案"同一套处理：从索引摘回 HEAD（mixed reset，只动索引、工作树内容不动）。 */
  const internalDropped = files.filter(rel => isInternalRuntimePath(rel))
  if (internalDropped.length) {
    for (const rel of internalDropped) {
      const reset = await runGitAsync(['-C', dir, 'reset', '-q', 'HEAD', '--', rel])
      if (reset.code !== 0) throw new Error('摘除内部文件 ' + rel + ' 失败：' + reset.err.trim().slice(0, 200))
    }
    files = files.filter(rel => !internalDropped.includes(rel))
  }
  if (!files.length) return { ok: true, files: [] }
  /* ★1128（老板点出的真问题）：共享档案（NIS-notes.md）有改动 ⇒ 从本次交付里剔除，
     项目根那份一个字都不动，并把"谁改过"如实带回给调用方报警。文件仍留在成员的工作树里，现场可查。 */
  const sharedSkipped = files.filter(rel => SHARED_ARCHIVE_FILES.includes(rel))
  if (sharedSkipped.length) {
    /* 关键：光从清单里剔不够 —— 后面的补丁是 `git diff --cached` 从**索引**生成的，
       索引里还躺着这份改动，apply 照样会把它写进项目根（实测踩到）。
       所以把它们从索引快照摘回 HEAD（mixed reset：只动索引，工作树内容不动 ⇒ 成员那份仍在现场可查）。 */
    for (const rel of sharedSkipped) {
      const reset = await runGitAsync(['-C', dir, 'reset', '-q', 'HEAD', '--', rel])
      if (reset.code !== 0) throw new Error('摘除共享档案 ' + rel + ' 失败：' + reset.err.trim().slice(0, 200))
    }
    files = files.filter(rel => !sharedSkipped.includes(rel))
    if (!files.length) return { ok: true, files: [], sharedSkipped }
  }
  /* ★1128k（隔离第二层·去假冲突）：成员可能**绕过工作树**把文件直接写进了项目根
     （绝对路径写入，工具层守卫只能拦 fs_write/fs_edit，拦不住 shell 命令），
     这时工作树里也有同样内容 ⇒ `git apply` 报 "already exists in working directory"，
     整单被判失败（实测 #21/#22）。产物其实**已经在项目根**，交付目的已达成。
     处理：目标已存在且**内容逐字节一致**的，从本次交付里剔除（并照实记进交付清单）；
     内容不一致 = 真的冲突（两个人改了同一文件），仍然失败、worktree 保留给人看。 */
  /* ★1128（回归实测第 4 轮：两个都报成功 = 后写静默覆盖）：交付**整段互斥** ——
     判定（identical）、生成补丁、check、apply 全在同一把锁里。
     为什么判定也必须在锁内：锁外两个进程会同时看到"目标还不存在"，于是依次 apply，
     后写的覆盖前面的；而内容相同的两份本来应该都算成功，锁外判定却会让第二个白跑一次 already exists。
     锁的语义见 acquireDeliverLock（排队等、只在确认持有者已死时清陈旧锁、超时明确失败）。 */
  let lock: { release: () => void }
  try { lock = await acquireDeliverLock(root) } catch (error) {
    return { ok: false, reason: '交付未执行：' + String((error as Error)?.message || error).slice(0, 300), files, sharedSkipped }
  }
  let patchFile = ''
  try {
    /* ★1128k（隔离第二层·去假冲突）：成员可能**绕过工作树**把文件直接写进了项目根
       （绝对路径写入，工具层守卫只能拦 fs_write/fs_edit，拦不住 shell 命令），
       这时工作树里也有同样内容 ⇒ `git apply` 报 "already exists in working directory"，
       整单被判失败（实测 #21/#22）。产物其实**已经在项目根**，交付目的已达成。
       处理：目标已存在且**内容逐字节一致**的，从本次交付里剔除（并照实记进交付清单）；
       内容不一致 = 真的冲突（两个人改了同一文件），仍然失败、worktree 保留给人看。 */
    const identical: string[] = []
    for (const rel of files) {
      try {
        const dst = path.join(root, rel)
        if (!fs.existsSync(dst)) continue
        /* 用 git 自己算内容指纹：core.autocrlf=true 时项目根那份是 CRLF、工作树是 LF，
           直接比字节会把"内容相同"误判成不同（实测：相同内容的两份交付因此有一个白跑 already exists）。
           hash-object --path 让两边走**同一套**行尾/过滤器规则，比的是 git 眼里的内容。 */
        const hashIn = async (base: string) => (await runGitAsync(['-C', base, 'hash-object', '--path', rel, path.join(base, rel)])).out.trim()
        const hDir = await hashIn(dir), hRoot = await hashIn(root)
        if (!hDir || hDir !== hRoot) continue
        /* 摘出本次交付：基线里已有的文件用 reset 还原索引条目；**新增文件**在基线里不存在，
           reset 必然报 pathspec 不匹配（实测：内容相同的两份新文件因此仍会有一个白跑 already exists），
           这种情况用 git rm --cached 把索引条目摘掉（工作树内容不动）。 */
        const inBaseline = (await runGitAsync(['-C', dir, 'cat-file', '-e', 'HEAD:' + rel])).code === 0
        const drop = inBaseline
          ? await runGitAsync(['-C', dir, 'reset', '-q', 'HEAD', '--', rel])
          : await runGitAsync(['-C', dir, 'rm', '-q', '--cached', '--force', '--', rel])
        if (drop.code === 0) identical.push(rel)
      } catch { /* 读不出来就当"不确定"，交给 git apply 去判（不在这里擅自剔掉） */ }
    }
    if (identical.length) {
      const rest = await runGitAsync(['-C', dir, 'diff', '--cached', '--name-only', baseline])
      files = rest.code === 0 ? rest.out.split('\n').map(s => s.trim()).filter(Boolean) : files
      /* 全部都已经在项目根且内容一致 ⇒ 没有任何东西需要 apply，直接算交付成功。 */
      if (!files.length) return { ok: true, files: identical, sharedSkipped }
    }
    const diff = await runGitAsync(['-C', dir, 'diff', '--cached', '--binary', baseline])
    if (diff.code !== 0) return { ok: false, reason: 'git diff 失败：' + diff.err.trim().slice(0, 300), files, sharedSkipped }
    patchFile = path.join(os.tmpdir(), `nis-team-deliver-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.patch`)
    fs.writeFileSync(patchFile, diff.out, 'utf8')
    /* 用**普通 apply**（不带 --3way）：--3way 要求补丁里的文件在**主仓库 index** 里存在，
       而种子会把主工作区的未跟踪文件（用户正在写的新文档/新模块）一起带进工作树 ——
       成员改这类文件时，主仓库 index 里没有它，--3way 必然报 "does not exist in index"（真实仓库实测）。
       普通 apply 直接按上下文补到工作区：上下文匹配就成、不匹配就失败（就是冲突），语义更准。 */
    const check = await runGitAsync(['-C', root, 'apply', '--check', '--binary', patchFile])
    if (check.code !== 0) {
      return { ok: false, reason: '交付冲突（主工作区已被同时改动）：' + (check.err.trim() || check.out.trim()).slice(0, 500), files, sharedSkipped }
    }
    const applied = await runGitAsync(['-C', root, 'apply', '--binary', patchFile])
    if (applied.code !== 0) {
      return { ok: false, reason: 'git apply 失败：' + (applied.err.trim() || applied.out.trim()).slice(0, 500), files, sharedSkipped }
    }
    return { ok: true, files: [...new Set([...identical, ...files])], sharedSkipped }
  } finally {
    lock.release()
    if (patchFile) { try { fs.rmSync(patchFile, { force: true }) } catch { /* 临时文件删不掉不影响结果 */ } }
  }
}

/** 摘掉 junction（只删链接本身，绝不跟随进 node_modules），再删目录。 */
function dropDependencyLinks(dir: string): void {
  for (const rel of DEP_LINKS) {
    const link = path.join(dir, rel)
    try {
      if (!fs.existsSync(link)) continue
      const st = fs.lstatSync(link)
      if (st.isSymbolicLink()) fs.unlinkSync(link)
    } catch { /* 单个链接删不掉不拖垮整体清理 */ }
  }
}

/** 删掉一个 attempt 的 worktree（交付成功 / 用户确认之后调用）。
 *  ★1133：**只有这一个实现**（异步）—— 原来还有一份 `removeAttemptWorktreeAsync` 供清扫用，
 *  同一个动作两套函数必然漂移；现在三步 git + 删目录都是异步，交付路径和清扫路径共用它。 */
export async function removeAttemptWorktree(input: { root: string; dir: string }): Promise<void> {
  const root = path.resolve(input.root)
  const dir = path.resolve(input.dir)
  await runGitAsync(['-C', root, 'worktree', 'remove', '--force', dir])
  if (fs.existsSync(dir)) {
    /* `worktree remove` 在 Windows 上遇到 junction 子目录会留下残余（实测：调完目录还在）。
       先摘链接再删 —— 顺序不能反，反了 rm 可能顺着链接清空主仓库的 node_modules。 */
    dropDependencyLinks(dir)
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* 仍有占用时留给启动清孤儿 */ }
  }
  await runGitAsync(['-C', root, 'worktree', 'prune'])
}

/* ★1133：`removeAttemptWorktreeAsync` 已删 —— 与 `removeAttemptWorktree` 逐字相同，同一个动作不留两套。 */

/**
 * 启动清扫：把 `.nis-attempts/*` 下**账本里已经不该留着**的 worktree 清掉。
 * `keep` 传当前仍需保留的目录（待核/运行中的单）—— 它们要留给人看现场。
 * ★1133：**只有这一个实现**（异步）—— 原来同步/异步各一份，逻辑逐字相同；
 *  `session.list` 首次打开团队会话会触发清扫，同步版实测把主线程堵 15.8 秒。
 */
export async function sweepAttemptWorktrees(root: string, keep: Set<string>): Promise<string[]> {
  if (!(await isGitRootAsync(root))) return []
  const listed = await runGitAsync(['-C', path.resolve(root), 'worktree', 'list', '--porcelain'])
  if (listed.code !== 0) return []
  const kept = new Set([...keep].map(norm))
  const removed: string[] = []
  for (const block of listed.out.split(/\r?\n\r?\n/)) {
    const line = block.split(/\r?\n/).find(l => l.startsWith('worktree '))
    if (!line) continue
    const dir = line.slice('worktree '.length).trim()
    if (!dir.split(/[\\/]/).includes(ATTEMPT_DIR)) continue
    if (kept.has(norm(dir))) continue
    await removeAttemptWorktree({ root, dir })
    removed.push(dir)
  }
  return removed
}

/* ★1133：同步/异步两份清扫与删除函数已合并成上面那一个实现（同一个动作只留一套口径）。 */
