import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { test } from 'node:test'
import { procKillByPid } from './processRegistry.ts'
import { procStartStamp } from './procIdentity.ts'

/* ★1129（老板拍板"残留进程不要人来点"）：围栏宽限期过后，后端会**自动终止**这一单名下的残留进程。
   这里锁死那条安全边界 —— 只有「pid + 创建时间指纹」都对上才动手，绝不误杀。 */

function spawnSleeper() {
  return spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true })
}

async function waitStamp(pid: number): Promise<string> {
  for (let i = 0; i < 40; i++) {
    const s = procStartStamp(pid)
    if (s) return s
    await new Promise(r => setTimeout(r, 100))
  }
  throw new Error('拿不到进程创建时间指纹（procStartStamp 一直为空）')
}

test('pid + 指纹都对上才终止；指纹不符时绝不误杀', { timeout: 30_000 }, async () => {
  const child = spawnSleeper()
  const pid = Number(child.pid)
  try {
    const stamp = await waitStamp(pid)

    /* ① 指纹不符（模拟 pid 被系统复用给别的进程）⇒ 视为"原进程已退出"，绝不动手。 */
    assert.deepEqual(procKillByPid(pid, '19700101-000000'), { ok: true })
    assert.equal(child.exitCode, null, '指纹不符时不能杀掉当前占用该 pid 的进程')

    /* ② 指纹相符 ⇒ 真终止，并且进程确实退出。 */
    assert.deepEqual(procKillByPid(pid, stamp), { ok: true })
    await new Promise<void>(resolve => child.on('exit', () => resolve()))
    assert.notEqual(child.exitCode, null, '核验通过的进程必须真的被停掉')
  } finally {
    try { child.kill('SIGKILL') } catch { /* 已经退了 */ }
  }
})

test('查无此进程 ⇒ 直接返回 ok（它已经退出，没什么可杀）', { timeout: 20_000 }, async () => {
  /* 取一个几乎不可能存在的 pid：先确认它确实"查无此进程"，再断言不报错、不假装杀过。 */
  for (const pid of [999_991, 999_993]) {
    if (procStartStamp(pid) === null) continue      // 查询失败（PowerShell 异常）⇒ 跳过这个样本
    if (procStartStamp(pid)) continue              // 竟然有人占用 ⇒ 换下一个
    assert.deepEqual(procKillByPid(pid, null), { ok: true })
    return
  }
  throw new Error('找不到可用的"查无此进程"样本 pid（环境异常）')
})

test('缺少指纹时拒绝动手（证不出身份就不杀）', { timeout: 30_000 }, async () => {
  const child = spawnSleeper()
  const pid = Number(child.pid)
  try {
    await waitStamp(pid)                            // 确认它确实在跑、能查到指纹
    const r = procKillByPid(pid, null)
    assert.equal(r.ok, false)
    assert.match(String(r.error), /缺少身份指纹/)
    assert.equal(child.exitCode, null, '没有指纹就不能杀')
  } finally {
    try { child.kill('SIGKILL') } catch { /* ignore */ }
  }
})
