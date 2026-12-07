/**
 * producedPaths.ts —— 产物/文件预览的**相对路径归一**（后端唯一处）
 *
 * 病（团队任务 #9，真机）：成员产出胶囊点「预览」弹
 *   `ENOENT: no such file or directory, open 'C:\Users\Administrator\Documents\NisData\chat_20260923_160351\frontend\__produced-hover-harness.html'`
 *
 * 真因不是"文件没了"，而是**基准拿错**：那一行产物是成员在它自己的 attempt 工作树里
 * 用相对路径 `frontend/__produced-hover-harness.html` 写的（成员 cwd = `<项目根>/.nis-attempts/<attemptId>`，
 * 实证见 docs/产物预览-ENOENT-路径.md），而预览链路把相对路径一律当成"**会话工作区**相对"
 * 去拼（`resolveWorkdirPath` 的 `path.resolve(workDir, raw)`）—— 这条会话的 workDir 是
 * 聊天数据目录 `…/NisData/chat_xxx`，于是拼出一个既不存在、又不是产物所在地的路径。
 *
 * 口径（本文件落地）：
 *   · 相对路径的含义由**谁写的**决定，不由"我挑哪个目录"决定 ⇒ 候选基准只从**账本/会话事实**里取，按
 *     「后端写入记录 → 会话工作目录 → 各单工作区 → 各单项目根」排列；
 *   · 选中的判据是**真的存在**（存在性由调用方注入，本模块不碰 fs，便于单测）；
 *   · 一个都不存在时**不猜**：把按顺序试过的绝对路径原样交回（`tried`），由上层如实报给人看；
 *   · 「打开所在目录」的入口靠 `nearestExistingDir`（最近的**真实存在**的上级），不会因为目标没了就断掉。
 *
 * 与 readRoots.ts 的分工：那边管"**允许读哪里**"（安全边界），这边管"**相对路径指的是哪个绝对路径**"
 * （事实归属）。两者都不放宽写权限。
 */
import path from 'node:path'

export type ProducedBases = {
  /** 会话工作目录（主 agent 的 cwd）—— 主 agent 自己写的相对路径基准 */
  workDir?: string
  /** 后端自己的写入记录：**唯一命中**时它是"这个相对路径实际落到哪"的确凿答案（见 tools.ts writtenPathForRelative） */
  record?: string
  /** ★1204：**历史变更记录**反查到的绝对路径（落盘的，重启仍在；跨盘写过的文件也在这里）。
   *  与 record 的区别：record 是内存态（本进程写过的），historyPath 是磁盘上的既往事实。 */
  historyPath?: string
  /** 团队账本里各单的工作区根（成员干活时的 cwd，交付后会随工作树删除） */
  attemptWorkspaces?: readonly string[]
  /** 团队账本声明过的项目根（交付后产物的长期落地位置） */
  projectRoots?: readonly string[]
}

export type ProducedResolution = {
  /** 真正拿来用的绝对路径；一个都不存在时 = 按基准顺序的第一个候选（用于把"我找过哪"说清楚） */
  abs: string
  /** 依次试过并确认不存在的路径（命中时**不含**它自己） */
  tried: string[]
  /** 该路径此刻是否真实存在 */
  exists: boolean
}

/** 相对路径的候选绝对位置：从"最贴近写它的人"到"长期落地处"，去重保序。绝对路径原样唯一返回。 */
export function producedCandidates(raw: string, bases: ProducedBases): string[] {
  const input = String(raw ?? '').trim()
  if (!input) return []
  if (path.isAbsolute(input)) return [path.normalize(input)]
  const out: string[] = []
  const add = (abs: string) => { if (!out.includes(abs)) out.push(abs) }
  const push = (base: string | undefined) => {
    const b = String(base ?? '').trim()
    if (!b) return
    add(path.normalize(path.resolve(b, input)))
  }
  /* 写入记录是"这个相对路径实际落到哪"的**绝对路径本身**（不是又一个基准目录） */
  const record = String(bases.record ?? '').trim()
  if (record && path.isAbsolute(record)) add(path.normalize(record))
  /* ★1204：历史变更记录里反查到的落点（落盘事实；内存记录丢了也还能命中） */
  const hist = String(bases.historyPath ?? '').trim()
  if (hist && path.isAbsolute(hist)) add(path.normalize(hist))
  push(bases.workDir)
  for (const ws of bases.attemptWorkspaces ?? []) push(ws)
  for (const root of bases.projectRoots ?? []) push(root)
  return out
}

/**
 * 把入参归一成一个**真实存在**的绝对路径（找不到也照样交回候选 + 试过清单，不抛、不猜）。
 * @param exists 存在性判据（调用方注入 fs.existsSync，本模块保持纯净可单测）
 */
export function resolveProducedPath(
  raw: string,
  bases: ProducedBases,
  exists: (abs: string) => boolean,
): ProducedResolution {
  const candidates = producedCandidates(raw, bases)
  const tried: string[] = []
  for (const abs of candidates) {
    if (exists(abs)) return { abs, tried, exists: true }
    tried.push(abs)
  }
  return { abs: candidates[0] ?? '', tried, exists: false }
}

/** 最近的**真实存在**的上级目录（`abs` 自己若是存在的目录就用它）。一条都没有 ⇒ 空串。 */
export function nearestExistingDir(abs: string, isExistingDir: (p: string) => boolean): string {
  let cur = String(abs ?? '').trim()
  if (!cur) return ''
  if (isExistingDir(cur)) return cur
  cur = path.dirname(cur)
  while (cur && path.dirname(cur) !== cur) {
    if (isExistingDir(cur)) return cur
    cur = path.dirname(cur)
  }
  return isExistingDir(cur) ? cur : ''
}

/** 面向人的失败说明（后端算，前端只显示）：说清"不在预期位置" + **实际找过的路径**。 */
export function missingArtifactText(raw: string, resolution: ProducedResolution, dir?: string): string {
  const input = String(raw ?? '').trim()
  const tried = resolution.tried.length ? resolution.tried : [resolution.abs].filter(Boolean)
  const lines = [`产物不在预期位置：${input || '(空)'}`]
  lines.push(`找过（按顺序）：${tried.join('；') || '(无可用的位置基准)'}`)
  if (dir) lines.push(`可打开所在目录：${dir}`)
  return lines.join('\n')
}
