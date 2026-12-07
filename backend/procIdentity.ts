/**
 * 进程身份工具（0922e）—— 从 backgroundTasks.ts 抽出来共用，避免循环依赖。
 *
 * 为什么需要"身份指纹"：Windows 的 pid 会被系统复用，只凭 pid 去杀进程可能误伤别人的程序。
 * 所以登记时记下**进程创建时间**（ToFileTimeUtc，100ns 精度）当指纹，动手前再查一次比对。
 *
 * ★ 口径统一（0922e 实测踩过）：指纹一律走 **CIM** `Get-CimInstance Win32_Process …CreationDate`；
 *   早先 procStartStamp 用的是 `Get-Process …StartTime`，两个 API 精度不同 ⇒ 同一进程比对不上，
 *   会把活着的残留误判成"pid 已被复用"而跳过。比较另加 **2 秒容差**兜底。
 */
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'

export const PS_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

/** 显式声明"探活能力不可用"（`NIS_PROC_STAMP_PROBE=off`）。
 *  有真实用途：某些环境 PowerShell 被策略禁用 / 被裁掉，这时**必须**让调用方知道
 *  "查不了"而不是"查了、查无此进程"。两者天差地别：后者会让围栏误判解除、放下一单开工。 */
const PROBE_DISABLED = String(process.env.NIS_PROC_STAMP_PROBE || '').trim().toLowerCase() === 'off'

/** 读某进程的创建时间（ToFileTimeUtc 字符串）。
 *  返回：非空串=指纹；''=确实查无此进程；null=**查询失败/参数非法/探活被显式关闭**（证明不了身份，调用方必须按"不确定"处理）。
 *  ★1003 安全批 4.26/4.27：① pid 是运行时值（TS 类型擦除后无人拦），原来直接拼进 PowerShell
 *  -Filter 字符串 = 命令注入面（`1'; Remove-Item …` 可逃逸）——先验正整数再用；
 *  ② 查询失败（PowerShell 超时/异常/非零退出）原来被吞成 '' ⇒ 调用方把"查失败"当"进程不存在"
 *  （活进程被注销+报成功）——现在分开回 null。 */
export function procStartStamp(pid: number): string | null {
  if (PROBE_DISABLED) return null
  if (!Number.isInteger(pid) || pid <= 0) return null
  try {
    const r = spawnSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command',
      `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if ($p -and $p.CreationDate) { try { [string]$p.CreationDate.ToFileTimeUtc() } catch { '' } }`],
      { encoding: 'utf8', windowsHide: true, timeout: 10000 })
    if (r.error || r.status !== 0) return null
    const v = String(r.stdout || '').trim()
    return /^\d{10,}$/.test(v) ? v : ''
  } catch { return null }
}

/** ★1130（实测：主线程被堵 20526ms，`slow-rpc bg.list 21001ms`）：
 *  **异步**版进程身份查询。同步版 `spawnSync(...powershell -Command Get-CimInstance)` 每次要
 *  0.3~10 秒，而调用它的地方（启动时清理残留 / 起后台任务记指纹 / 采进程树）全在事件循环上
 *  ⇒ 一次启动能把主线程堵 20 秒，前端所有 RPC 一起 30s 超时（老板实测：需求单"读取中→读取失败"、
 *  上下文胶囊空白、成员面板数值为空）。
 *  语义与同步版**逐字一致**（同一句 CIM 查询、同样三态：指纹 / '' 查无此进程 / null 查不了），
 *  只是不阻塞事件循环。凡是"可以等一下"的调用点都必须用它。
 */
export function procStartStampAsync(pid: number): Promise<string | null> {
  if (PROBE_DISABLED) return Promise.resolve(null)
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(null)
  return new Promise(resolve => {
    let done = false
    const finish = (v: string | null) => { if (!done) { done = true; resolve(v) } }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command',
        `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if ($p -and $p.CreationDate) { try { [string]$p.CreationDate.ToFileTimeUtc() } catch { '' } }`],
        { windowsHide: true })
    } catch { return finish(null) }
    let out = ''
    const timer = setTimeout(() => { try { child.kill() } catch { /* 已退出 */ } ; finish(null) }, 10000)
    child.stdout?.on('data', d => { out += String(d) })
    child.on('error', () => { clearTimeout(timer); finish(null) })
    child.on('close', (code: number | null) => {
      clearTimeout(timer)
      if (code !== 0) return finish(null)
      const v = out.trim()
      finish(/^\d{10,}$/.test(v) ? v : '')
    })
  })
}

/** 两个 FileTime 指纹是否指向同一个进程（2 秒容差 —— 不同 API 精度可能差毫秒级）
 *  FileTime 单位 = 100ns ⇒ 2 秒 = 2e7。pid 复用通常发生在原进程结束很久之后，误判风险极低。 */
export function sameStamp(a: string, b: string): boolean {
  const x = Number(a)
  const y = Number(b)
  if (!Number.isFinite(x) || !Number.isFinite(y) || x <= 0 || y <= 0) return false
  return Math.abs(x - y) < 2e7
}

/** ★1129i：读某进程的**命令行**（没有启动指纹时的次级身份）。
 *  · `absent`  = 查无此 pid（进程已退出）
 *  · `unknown` = 查询失败/被禁用（证不出身份，调用方不许动手）
 *  · `found`   = 读到了原文（可能为空串，那也是事实：进程存在但命令行不可读） */
export function procCmdlineOf(pid: number): { state: 'absent' } | { state: 'unknown' } | { state: 'found'; cmdline: string } {
  if (PROBE_DISABLED) return { state: 'unknown' }
  if (!Number.isInteger(pid) || pid <= 0) return { state: 'unknown' }
  try {
    const r = spawnSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command',
      `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if ($p) { [string]$p.CommandLine } else { '__NIS_ABSENT__' }`],
      { encoding: 'utf8', windowsHide: true, timeout: 10000 })
    if (r.error || r.status !== 0) return { state: 'unknown' }
    const v = String(r.stdout || '').trim()
    if (v === '__NIS_ABSENT__') return { state: 'absent' }
    return { state: 'found', cmdline: v }
  } catch { return { state: 'unknown' } }
}

/** ★1133：`procCmdlineOf` 的**异步**版（同一句查询、同样三态）——
 *  团队结算前核验（`drained`）/ 人工确认放行（`confirmRecovery`）都用它：
 *  同步版每次 spawnSync 起一次 PowerShell（0.3~10 秒），几个 pid 就把事件循环按住十几秒
 *  —— 正是"成员交完之后整块界面卡住、点重试才好"的那类现场。 */
export function procCmdlineOfAsync(pid: number): Promise<{ state: 'absent' } | { state: 'unknown' } | { state: 'found'; cmdline: string }> {
  if (PROBE_DISABLED) return Promise.resolve({ state: 'unknown' })
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve({ state: 'unknown' })
  return new Promise(resolve => {
    let done = false
    const finish = (v: { state: 'absent' } | { state: 'unknown' } | { state: 'found'; cmdline: string }) => { if (!done) { done = true; resolve(v) } }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command',
        `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if ($p) { [string]$p.CommandLine } else { '__NIS_ABSENT__' }`],
        { windowsHide: true })
    } catch { return finish({ state: 'unknown' }) }
    let out = ''
    const timer = setTimeout(() => { try { child.kill() } catch { /* 已退出 */ } ; finish({ state: 'unknown' }) }, 10000)
    child.stdout?.on('data', d => { out += String(d) })
    child.on('error', () => { clearTimeout(timer); finish({ state: 'unknown' }) })
    child.on('close', (code: number | null) => {
      clearTimeout(timer)
      if (code !== 0) return finish({ state: 'unknown' })
      const v = out.trim()
      finish(v === '__NIS_ABSENT__' ? { state: 'absent' } : { state: 'found', cmdline: v })
    })
  })
}

/** 命令行比对口径：只压空白、去掉首尾（路径/参数本身大小写敏感，不做小写化）。 */
export function sameCmdline(a: string, b: string): boolean {
  const norm = (s: string) => String(s || '').trim().replace(/\s+/g, ' ')
  const x = norm(a)
  const y = norm(b)
  if (!x || !y) return false
  return x === y
}

/** ★1130：**异步**版全系统进程快照（同一条 CIM 命令、同样的行格式）。
 *  同步版一次 1~5 秒（大机器更久），而起后台任务后要采 3 轮树 ⇒ 主线程被堵十几秒。
 *  返回空数组＝查询失败（与同步版口径一致）。 */
export function snapshotProcessesAsync(): Promise<{ pid: number; ppid: number; name: string; start: string }[]> {
  return new Promise(resolve => {
    let done = false
    const finish = (v: { pid: number; ppid: number; name: string; start: string }[]) => { if (!done) { done = true; resolve(v) } }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command',
        `Get-CimInstance Win32_Process | ForEach-Object { $t=''; if ($_.CreationDate) { try { $t=[string]$_.CreationDate.ToFileTimeUtc() } catch {} }; '{0}|{1}|{2}|{3}' -f $_.ProcessId, $_.ParentProcessId, $_.Name, $t }`],
        { windowsHide: true })
    } catch { return finish([]) }
    let out = ''
    const timer = setTimeout(() => { try { child.kill() } catch { /* 已退出 */ }; finish([]) }, 20000)
    child.stdout?.on('data', d => { out += String(d) })
    child.on('error', () => { clearTimeout(timer); finish([]) })
    child.on('close', () => {
      clearTimeout(timer)
      const rows: { pid: number; ppid: number; name: string; start: string }[] = []
      for (const line of out.split(/\r?\n/)) {
        const parts = line.trim().split('|')
        if (parts.length < 4) continue
        const pid = Number(parts[0])
        const ppid = Number(parts[1])
        if (!Number.isFinite(pid) || pid <= 0) continue
        rows.push({ pid, ppid: Number.isFinite(ppid) ? ppid : 0, name: parts[2] || '', start: parts[3] || '' })
      }
      finish(rows)
    })
  })
}

/** 一次拿全机器进程表（pid|ppid|name|创建时间 FileTime），在调用方建树 —— 比逐层查询快得多。
 *  ⚠️ 同步版（阻塞主线程 1~5 秒）：只允许在**没有并发请求**的地方用；请求/启动路径请用 snapshotProcessesAsync。 */
export function snapshotProcesses(): { pid: number; ppid: number; name: string; start: string }[] {
  try {
    const r = spawnSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command',
      `Get-CimInstance Win32_Process | ForEach-Object { $t=''; if ($_.CreationDate) { try { $t=[string]$_.CreationDate.ToFileTimeUtc() } catch {} }; '{0}|{1}|{2}|{3}' -f $_.ProcessId, $_.ParentProcessId, $_.Name, $t }`],
      { encoding: 'utf8', windowsHide: true, timeout: 20000, maxBuffer: 16 * 1024 * 1024 })
    const out: { pid: number; ppid: number; name: string; start: string }[] = []
    for (const line of String(r.stdout || '').split(/\r?\n/)) {
      const p = line.trim().split('|')
      if (p.length < 4) continue
      const pid = Number(p[0])
      const ppid = Number(p[1])
      if (!Number.isFinite(pid) || pid <= 0) continue
      out.push({ pid, ppid: Number.isFinite(ppid) ? ppid : 0, name: p[2] || '', start: p[3] || '' })
    }
    return out
  } catch { return [] }
}
