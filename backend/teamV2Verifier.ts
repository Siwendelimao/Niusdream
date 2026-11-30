import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import type { TeamV2Verify } from './teamV2Intake.ts'

/** ★1124（老板拍板）：验收器的**硬判据部分** —— 纯代码、零 LLM。
 *
 *  它只回答一件事：这张单按派工时写下的判据，**实际产物**过没过。
 *  · `files`  ：在**这一单的独立工作区**（`.nis-attempts/<attemptId>`）里看文件在不在、内容里有没有指定片段
 *  · `command`：在同一个工作区里真跑，**退出码 0 = 通过**（超时/非 0 都算失败，并把输出尾部带回去当反馈）
 *
 *  不做什么（刻意的）：
 *  · 不读成员的自述报告 —— 自报"我做好了"不算证据；
 *  · 判不出来就说 `needs-human`，**绝不补一个通过**；
 *  · 不做 LLM 判断 —— 主观判断交给独立的 C（复验器），那是另一条通道。
 */

export type VerifyCheck = { kind: 'file' | 'command' | 'ui'; target: string; ok: boolean; detail: string }
export type VerifyOutcome =
  | { verdict: 'pass'; checks: VerifyCheck[] }
  | { verdict: 'fail'; checks: VerifyCheck[]; reason: string }
  | { verdict: 'needs-human'; checks: VerifyCheck[]; reason: string }

export type VerifyExec = (command: string, cwd: string, timeoutMs: number) => Promise<{ code: number | null; timedOut: boolean; output: string }>

/** ★1129：界面判据的执行器（由宿主提供 —— 浏览器实例是宿主的东西，这个模块不碰）。
 *  返回 ok=false 时必须说清"哪一项不过"（报错原文/溢出像素/元素缺哪个），那条原文直接进验收证据。
 *  ★1129d（真机：dev 后端没有桌面壳，内置浏览器起不来）：`envError=true` 表示**环境不可用**，
 *  不是产物不合格 —— 这种要判 `needs-human`（等人/等环境恢复），绝不能算成成员的失败去打回 3 次。 */
export type VerifyUiExec = (spec: import('./teamV2Intake.ts').TeamV2UiCheck, ctx: { workspace: string }) => Promise<{ ok: boolean; detail: string; envError?: boolean }>

/** 在指定目录真跑一条命令（Windows 走 cmd /d /s /c，与项目其它执行口径一致）。 */
export const runVerifyCommand: VerifyExec = (command, cwd, timeoutMs) => new Promise(resolve => {
  let settled = false
  const finish = (value: { code: number | null; timedOut: boolean; output: string }) => {
    if (settled) return
    settled = true
    resolve(value)
  }
  let child
  try {
    child = spawn('cmd.exe', ['/d', '/s', '/c', command], { cwd, windowsHide: true, env: { ...process.env } })
  } catch (error) {
    finish({ code: null, timedOut: false, output: 'spawn 失败：' + String((error as Error)?.message || error) })
    return
  }
  let output = ''
  const cap = (buf: Buffer) => { if (output.length < 8000) output += buf.toString('utf8') }
  child.stdout?.on('data', cap)
  child.stderr?.on('data', cap)
  const timer = setTimeout(() => {
    try { child.kill('SIGKILL') } catch { /* 已经退出 */ }
    finish({ code: null, timedOut: true, output })
  }, Math.max(1000, timeoutMs))
  child.on('error', error => { clearTimeout(timer); finish({ code: null, timedOut: false, output: output + '\n' + String((error as Error)?.message || error) }) })
  child.on('close', code => { clearTimeout(timer); finish({ code, timedOut: false, output }) })
})

/** 跑一次判据。`workspace` = 这一单的独立工作区（`.nis-attempts/<attemptId>`）。 */
export async function runTeamV2Verify(opts: {
  workspace: string | null | undefined
  verify: TeamV2Verify | null | undefined
  exec?: VerifyExec
  /** 界面判据执行器（宿主提供）；没提供而判据里又写了 ui ⇒ 如实记"没接上"，不冒充通过。 */
  uiExec?: VerifyUiExec
}): Promise<VerifyOutcome> {
  const checks: VerifyCheck[] = []
  const { verify } = opts
  if (!verify) return { verdict: 'needs-human', checks, reason: '这张单没有可执行判据，验收要人定' }
  const workspace = opts.workspace
  if (!workspace || !fs.existsSync(workspace)) {
    return { verdict: 'needs-human', checks, reason: '找不到这一单的独立工作区，判据无法核对' }
  }
  const exec = opts.exec ?? runVerifyCommand
  const failures: string[] = []
  /* ★1129d：环境类失败（浏览器起不来/页面打不开）单独收 —— 它们不是"产物不合格"，不该打回成员。 */
  const envFailures: string[] = []

  for (const file of verify.files ?? []) {
    const abs = path.resolve(workspace, file.path)
    const inside = abs === workspace || abs.startsWith(workspace + path.sep)
    if (!inside) {
      checks.push({ kind: 'file', target: file.path, ok: false, detail: '路径越出工作区' })
      failures.push(file.path + '：路径越出工作区')
      continue
    }
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      checks.push({ kind: 'file', target: file.path, ok: false, detail: '文件不存在' })
      failures.push(file.path + '：文件不存在')
      continue
    }
    if (file.contains) {
      let text = ''
      try { text = fs.readFileSync(abs, 'utf8') } catch (error) {
        checks.push({ kind: 'file', target: file.path, ok: false, detail: '读不出来：' + String((error as Error)?.message || error).slice(0, 80) })
        failures.push(file.path + '：读不出来')
        continue
      }
      if (!text.includes(file.contains)) {
        checks.push({ kind: 'file', target: file.path, ok: false, detail: '内容里没有指定片段' })
        failures.push(file.path + '：内容里没有「' + file.contains + '」')
        continue
      }
      checks.push({ kind: 'file', target: file.path, ok: true, detail: '存在且含指定片段' })
      continue
    }
    checks.push({ kind: 'file', target: file.path, ok: true, detail: '存在' })
  }

  if (verify.command) {
    const result = await exec(verify.command, workspace, verify.timeoutMs ?? 120000)
    const tail = result.output.slice(-1200).trim()
    if (result.timedOut) {
      checks.push({ kind: 'command', target: verify.command, ok: false, detail: '超时' })
      failures.push('命令超时：' + verify.command)
    } else if (result.code !== 0) {
      checks.push({ kind: 'command', target: verify.command, ok: false, detail: '退出码 ' + String(result.code) })
      failures.push('命令失败（退出码 ' + String(result.code) + '）：' + (tail || '（无输出）'))
    } else {
      checks.push({ kind: 'command', target: verify.command, ok: true, detail: '退出码 0' })
    }
  }

  if (failures.length) return { verdict: 'fail', checks, reason: failures.slice(0, 5).join('；') }
  /* ★1129（老板拍板）：界面判据 —— 后端自己开页面核「有没有报错、排版有没有乱、关键元素在不在」。
     与其它判据同一口径：过就是过，不过就把具体原因原样写进证据。没有执行器 ⇒ 如实说"没接上"。 */
  if (verify.ui) {
    if (!opts.uiExec) {
      checks.push({ kind: 'ui', target: verify.ui.url, ok: false, detail: '界面检查器未接入' })
      failures.push('界面判据写了，但后端没有接入界面检查器')
    } else {
      try {
        const r = await opts.uiExec(verify.ui, { workspace })
        checks.push({ kind: 'ui', target: verify.ui.url, ok: r.ok, detail: r.detail })
        if (!r.ok) {
          /* ★1129d：环境不可用（浏览器起不来 / 页面打不开）≠ 产物不合格 ⇒ 走 needs-human，不打回成员。 */
          if (r.envError) envFailures.push('界面检查环境不可用：' + r.detail)
          else failures.push('界面判据未过：' + r.detail)
        }
      } catch (error) {
        const why = String((error as Error)?.message || error).slice(0, 300)
        checks.push({ kind: 'ui', target: verify.ui.url, ok: false, detail: '检查执行失败：' + why })
        envFailures.push('界面判据执行失败（环境）：' + why)
      }
    }
  }
  /* 环境不可用优先于"判据不过"：它说明这次根本没法判，如实交人，不消耗成员的重做预算。 */
  if (envFailures.length) {
    return { verdict: 'needs-human', checks, reason: envFailures.slice(0, 3).join('；') + '（不是产物不合格；环境恢复后重新验收即可）' }
  }
  if (failures.length) return { verdict: 'fail', checks, reason: failures.slice(0, 5).join('；') }
  return { verdict: 'pass', checks }
}

/** 给证据/汇报用的一行人话（不含长输出）。 */
export function describeVerifyOutcome(outcome: VerifyOutcome): string {
  const label = (c: VerifyCheck) => c.kind === 'file' ? c.target : c.kind === 'ui' ? '界面检查 ' + c.target : '命令退出 0'
  if (outcome.verdict === 'pass') return '硬判据全过（' + outcome.checks.map(label).join('、') + '）'
  if (outcome.verdict === 'fail') return '硬判据未过：' + outcome.reason
  return outcome.reason
}
