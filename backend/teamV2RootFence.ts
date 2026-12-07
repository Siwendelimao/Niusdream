/**
 * 团队 V2 · 项目根围栏（★1128 攻坚②：成员用 shell 绕过写守卫时，按"项目根自己的事实"取证）
 *
 * 为什么需要它：`teamWriteGuard` 只管得到 `fs_write` / `fs_edit` —— 成员在 `run_command` 里写项目根
 * 绝对路径时，守卫看不到命令内容（命令千变万化，黑名单永远漏），于是"越界写入"在账本里一点痕迹都没有，
 * 交付还照样"空转成功"（真机 #24）。所以这里换依据：**不看成员用了什么工具，只看项目根变了没有**。
 *
 * 依据用 git 的对象库，不用 mtime、也不用自研哈希：
 *   · `GIT_INDEX_FILE=<临时索引>` + `git add -A` + `git write-tree` ⇒ 得到"项目根此刻完整内容"的 tree 哈希
 *     （含未提交改动与未跟踪文件；遵守 .gitignore，所以 node_modules / .nis-attempts 不会进快照）。
 *   · 临时索引从真实索引**复制**一份再 add ⇒ 命中 git 的 stat 缓存，实测整仓 0.6~1.4s，且绝不改真实暂存区。
 *   · 交付前再拍一次，`git diff-tree -r --name-status` 就是**开工以来项目根真实发生的变化** ——
 *     内容级，不受"开工前就是 M、开工后又改了一遍"这种 mtime 假象影响（这正是 `git status` 比对做不到的）。
 *
 * 边界（写清，不许含糊）：
 *   · 本模块只产出**事实**（变化了哪些文件），不判定"是谁干的"、不做恢复、不判失败。
 *     归属与处置在调用方（server.ts 交付段）按账本事实写清 —— 处置策略等老板拍板。
 *   · 项目根不是 git 仓库根 ⇒ 返回 `plain`（结构事实分支）：这一单无法做内容级取证，调用方如实留痕。
 *   · 被 `.gitignore` 忽略的路径（backend/data/、*.log、reports/ 等）不在快照里 ⇒ 成员写进忽略区检测不到。
 *     这是边界不是兜底：这些路径本来就是运行时产物，收进来会让快照随日志天天变（噪声吞掉真信号）。
 *   · 快照会向 .git 写松散对象（同内容 blob 不会重复写），交给 git 自己 gc，无需这里清理。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isGitRoot, runGit } from './teamV2Worktree.ts'

export type RootSnapshot =
  | { kind: 'tree'; tree: string }
  /** 结构事实：这个项目根没有 git 能力（非仓库根 / 还没有提交）⇒ 做不了内容级取证。 */
  | { kind: 'plain'; reason: string }
  /** 取证动作本身失败 —— 不许当成"没发生变化"。 */
  | { kind: 'failed'; reason: string }

export type RootChange = { path: string; status: 'added' | 'modified' | 'deleted' }

export type RootDiff =
  | { kind: 'diff'; changes: RootChange[] }
  | { kind: 'failed'; reason: string }

let seq = 0

/** 真实索引在哪：worktree 根的 `.git` 是文件、普通仓库根是目录，交给 git 自己说。 */
function indexPath(root: string): string | null {
  const r = runGit(['-C', root, 'rev-parse', '--git-path', 'index'])
  if (r.code !== 0) return null
  const p = r.out.trim()
  return p ? path.resolve(root, p) : null
}

/** 给项目根拍一份内容级指纹。相同内容必得相同 tree 哈希，与时间/顺序无关。 */
export function snapshotRoot(root: string): RootSnapshot {
  const abs = path.resolve(root)
  if (!isGitRoot(abs)) return { kind: 'plain', reason: '项目根不是 git 仓库根' }
  if (runGit(['-C', abs, 'rev-parse', '--verify', 'HEAD']).code !== 0) return { kind: 'plain', reason: 'git 仓库还没有任何提交' }
  const real = indexPath(abs)
  if (!real) return { kind: 'failed', reason: 'git 给不出索引路径（rev-parse --git-path index 失败）' }
  const temp = path.join(os.tmpdir(), `nis-root-snapshot-${process.pid}-${Date.now()}-${seq++}.idx`)
  try {
    /* 真实索引不存在时（极少见）不复制：add -A 会从零建一份，结果仍是完整工作树。 */
    try { fs.copyFileSync(real, temp) } catch { /* 索引不存在 ⇒ 从零建 */ }
    const env = { ...process.env, GIT_INDEX_FILE: temp }
    const add = runGit(['-C', abs, 'add', '-A'], undefined, env)
    if (add.code !== 0) return { kind: 'failed', reason: 'git add -A（临时索引）失败：' + add.err.trim().slice(0, 300) }
    const tree = runGit(['-C', abs, 'write-tree'], undefined, env)
    if (tree.code !== 0) return { kind: 'failed', reason: 'git write-tree 失败：' + tree.err.trim().slice(0, 300) }
    const sha = tree.out.trim()
    if (!/^[0-9a-f]{40,64}$/i.test(sha)) return { kind: 'failed', reason: 'git write-tree 返回的不是 tree 哈希：' + sha.slice(0, 80) }
    return { kind: 'tree', tree: sha }
  } finally {
    try { fs.rmSync(temp, { force: true }) } catch { /* 临时索引删不掉不影响结论 */ }
  }
}

/** 两份指纹之间的真实变化（内容级）。重命名表现为 删除 + 新增 —— 正是围栏要的语义。 */
export function diffRootTrees(root: string, before: string, after: string): RootDiff {
  const abs = path.resolve(root)
  const r = runGit(['-C', abs, 'diff-tree', '-r', '-z', '--name-status', before, after])
  if (r.code !== 0) return { kind: 'failed', reason: 'git diff-tree 失败：' + r.err.trim().slice(0, 300) }
  const parts = r.out.split('\0')
  const changes: RootChange[] = []
  for (let i = 0; i < parts.length; i++) {
    const st = parts[i]
    if (!st) continue
    const file = parts[i + 1]
    i++
    if (!file) continue
    /* ★1146（真机实测抓到的假告警，脚本 _live_team2 复现）：
       NIS **自己的运行目录**不能算"项目根的变化" ——
       `.nis-attempts/` 是各单的工作树（交付成功后被清理 ⇒ 差集里变成 deleted），
       `.nis-history/` 是内部变更留痕。它们本来该由项目 .gitignore 忽略，但
       **新建的仓库/没写 .gitignore 的项目没有这一条** ⇒ 一单交付清理工作树，其它所有在跑的单
       都会收到一条 error「项目根有文件变化，可能是越界写入」——纯噪音，还会让人误判成员绕过隔离。
       这里是硬排除：内部目录是 NIS 的实现细节，不是项目内容，不该依赖用户配 .gitignore。 */
    if (isInternalRuntimePath(file)) continue
    changes.push({ path: file, status: st.startsWith('A') ? 'added' : st.startsWith('D') ? 'deleted' : 'modified' })
  }
  return { kind: 'diff', changes }
}

/** NIS 自己的运行目录/临时产物 —— 既不算项目内容，也不该进围栏差集与交付清单。 */
export function isInternalRuntimePath(p: string): boolean {
  const s = String(p || '').replace(/\\/g, '/').replace(/^\.\//, '')
  return s === '.nis-attempts' || s.startsWith('.nis-attempts/')
    || s === '.nis-history' || s.startsWith('.nis-history/')
    || s === '.nis' || s.startsWith('.nis/')
}
