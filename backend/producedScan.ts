/**
 * producedScan.ts —— 「这条命令到底产出了哪些文件」的**事实来源**（唯一处）
 *
 * 病（老板实测）：AI 写一个 `.mjs` 脚本 → `run_command` 跑它 → 生成 `.xlsx`。
 * 对话流里只有那个脚本（因为它是 `fs_write` 写的），**产物 xlsx 不在产出物里**：
 * 产出物的判据一直是"工具名 == fs_write/write_file"，而脚本/命令写出来的文件不是工具写的。
 *
 * 口径（不猜）：
 *   · 只认**磁盘事实** —— 命令结束时刻起算，工作区里 mtime ≥ 命令开始时刻的文件；
 *   · 有预算（时间 + 文件数），超了就是"没扫完"，**不编、不补**（上层要如实说"可能不全"）；
 *   · 跳过 .git / node_modules / .nis-history / .nis-attempts / dist 这类目录（不是"用户想的产物"，
 *     扫它们既慢又淹没有用信息）。
 *
 * 与 fileHistory（时光机）的分工：那边管"改动前快照 + 可回滚"，代价大（整树打包）；
 * 这边只管"这一下多了什么"，只读 stat，代价小、可在每条命令后跑。
 */
import fsp from 'node:fs/promises'
import path from 'node:path'

const SKIP_DIRS = new Set(['.git', 'node_modules', '.nis-history', '.nis-attempts', 'dist', 'dist.bak', '.vite', '__pycache__', '.cache', 'venv', '.venv'])

export interface ScanOptions {
  /** 时间预算（ms），超了就停，返回已扫到的部分 */
  budgetMs?: number
  /** 文件数上限，超了就停 */
  maxEntries?: number
  /** 单文件大小上限（超过不算"产物"，避免把缓存/视频中间件塞进来）；0 = 不限 */
  maxBytes?: number
}

export interface ScanResult {
  /** 命中文件的绝对路径 */
  files: string[]
  /** 是否因为预算/上限提前停了（true = 结果可能不全，调用方必须如实表达） */
  truncated: boolean
  /** 扫过的条目数（诊断用） */
  scanned: number
}

/**
 * ★1204 二期：从命令文本里提取**它真正干活的目录**。
 *
 * 病（老板实测）：`cd /d D:\某项目 && node 生成.js` —— 产物落在 D:\某项目，而命令的 cwd 仍是会话工作区，
 * 于是"这轮做了什么"看不见、产物也点不到。
 *
 * 口径（只认显式的目录切换，不猜）：
 *   · 认 `cd /d X`、`cd X`、`pushd X`、`Set-Location X`、`--cwd X`、`--cwd=X`、`-C X`；
 *   · **只收绝对路径**（相对路径的 `cd ..` 会指向父目录甚至盘根，扫它没意义还危险）；
 *   · 去重，最多 3 个（再多就是滥用，也不该为它拖慢命令）；
 *   · 目录不存在就不收（命令自己会报错，那不是我们的产物位置）。
 */
export function extractCommandRoots(command: string, mustExist: (dir: string) => boolean): string[] {
  const cmd = String(command || '')
  if (!cmd) return []
  const out: string[] = []
  const push = (raw: string) => {
    const v = String(raw || '').trim().replace(/^["']|["']$/g, '')
    if (!v || out.length >= 3) return
    if (!path.isAbsolute(v)) return
    const abs = path.normalize(v)
    if (out.includes(abs)) return
    if (!mustExist(abs)) return
    out.push(abs)
  }
  const quoted = `("([^"]+)"|'([^']+)'|([^\\s&|;)]+))`
  const patterns = [
    new RegExp(`\\bcd\\s+\\/d\\s+${quoted}`, 'gi'),
    new RegExp(`\\bcd\\s+${quoted}`, 'gi'),
    new RegExp(`\\bpushd\\s+${quoted}`, 'gi'),
    new RegExp(`\\bset-location\\s+(?:-path\\s+)?${quoted}`, 'gi'),
    new RegExp(`--cwd(?:=|\\s+)${quoted}`, 'gi'),
    new RegExp(`(?:^|\\s)-C\\s+${quoted}`, 'gi'),
  ]
  for (const re of patterns) {
    let m: RegExpExecArray | null
    while ((m = re.exec(cmd)) !== null) {
      push(m[2] || m[3] || m[4] || '')
      if (out.length >= 3) return out
    }
  }
  return out
}

/** 扫出 `mtimeMs >= sinceMs` 的文件。cwd 不存在/不可读 ⇒ 空结果（不是异常场景）。 */
export async function scanFilesNewerThan(workDir: string, sinceMs: number, opts: ScanOptions = {}): Promise<ScanResult> {
  const budgetMs = Math.max(10, Number(opts.budgetMs) || 250)
  const maxEntries = Math.max(1, Number(opts.maxEntries) || 20000)
  const maxBytes = opts.maxBytes === undefined ? 0 : Math.max(0, Number(opts.maxBytes) || 0)
  const files: string[] = []
  const t0 = Date.now()
  let scanned = 0
  let truncated = false
  const stack: string[] = [String(workDir || '')]
  while (stack.length) {
    if (Date.now() - t0 > budgetMs) { truncated = true; break }
    const dir = stack.pop() as string
    if (!dir) continue
    let ents: Awaited<ReturnType<typeof fsp.readdir>>
    try { ents = await fsp.readdir(dir, { withFileTypes: true }) } catch { continue }
    for (const e of ents) {
      if (++scanned > maxEntries) { truncated = true; break }
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) stack.push(path.join(dir, e.name))
        continue
      }
      if (!e.isFile()) continue
      const full = path.join(dir, e.name)
      try {
        const st = await fsp.stat(full)
        if (st.mtimeMs < sinceMs) continue
        if (maxBytes > 0 && st.size > maxBytes) continue
        files.push(full)
      } catch { /* 扫描期间被删/无权限：跳过，这是事实的一部分 */ }
    }
    if (truncated) break
  }
  return { files, truncated: truncated || scanned > maxEntries, scanned }
}
