/**
 * 落盘闭环集成测试（★1208b）—— 用临时目录走**真实**的 append-only 写盘与回放，不碰生产数据。
 *
 * 要证的一件事：**身份在落盘那一刻定下来，之后读回来还是它，再写一次不该有任何新行。**
 * 这是整条改造的验收点 —— 只要这条成立，就不可能出现"每次落盘重写一遍 → 指数膨胀"。
 *
 * 跑法：cd backend && node --import tsx/esm --test sessionStoreIdentity.flow.test.ts
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { commitSync, configureSessionStore, readSessionPayload, resetSessionStoreStats, sessionStoreStats } from './sessionStore.ts'

let seq = 0

function setup(messages: any[]) {
  /* 每个用例独立会话 id：sessionStore 的 states 是模块级缓存，共用 id 会让上一个用例的
     段状态/分配表漏到下一个用例里（第一次跑就是这么失败的，别改成共用）。 */
  const sid = `sess-flow-${++seq}`
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nis-ss-flow-'))
  const session = { id: sid, title: 'flow', messages }
  configureSessionStore({
    dir,
    getSession: (id: string) => (id === sid ? session : null),
    buildPayload: (s: any) => ({ id: s.id, title: s.title, messages: s.messages }),
    onWritten: () => {},
    fullVerifyMs: 0,          // 关掉全量校验，避免它在测试里制造额外写入
  })
  return { dir, session, sid }
}

test('★闭环：无 id 消息落盘后带上永久 id，读回来还是同一个，再落盘零新增', () => {
  const { dir, sid } = setup([
    { role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1 },
    { role: 'assistant', content: [{ type: 'text', text: 'yo' }], timestamp: 2 },
  ])
  commitSync(sid)

  /* ① 文件里的 a 行必须带 id（否则重启后无从得知身份） */
  const lines = fs.readFileSync(path.join(dir, sid, '0001.jsonl'), 'utf8').trim().split('\n')
  assert.equal(lines.length, 3, '1 行 header + 2 条消息')
  const op0 = JSON.parse(lines[1])
  const op1 = JSON.parse(lines[2])
  assert.ok(String(op0.id || '').startsWith('m:auto:'), 'a 行要带落盘时分配的 id，实际：' + JSON.stringify(op0.id))
  assert.notEqual(op0.id, op1.id, '两条消息各自的身份')

  /* ② 回放出来，消息对象上要带同一个 id */
  const msgs = readSessionPayload(sid)!.messages as any[]
  assert.equal(msgs.length, 2)
  assert.equal(msgs[0].id, op0.id, '回放必须把 id 落回消息对象')
  assert.equal(msgs[1].id, op1.id)

  /* ③ 再落盘一次：身份已经稳定，应该一行都不写（这就是"不再重写"的硬证据） */
  resetSessionStoreStats()
  commitSync(sid)
  const st = sessionStoreStats()
  assert.equal(st.appendedLines, 0, '第二次落盘零新增，实际写了 ' + st.appendedLines + ' 行')
})

test('★新消息只追加自己：老消息一条都不重写', () => {
  const { session, sid } = setup([
    { role: 'user', content: [{ type: 'text', text: 'first' }], timestamp: 1 },
  ])
  commitSync(sid)
  const before = readSessionPayload(sid)!.messages as any[]

  session.messages.push({ role: 'assistant', content: [{ type: 'text', text: 'answer' }], timestamp: 2 })
  resetSessionStoreStats()
  commitSync(sid)
  const st = sessionStoreStats()
  assert.equal(st.appendedLines, 1, '只该追加 1 行；实际 ' + st.appendedLines)

  const after = readSessionPayload(sid)!.messages as any[]
  assert.equal(after.length, 2)
  assert.equal(after[0].id, before[0].id, '老消息身份不变')
})

test('★同内容两条消息：落盘后是两条独立记录，都读得回来', () => {
  const { dir, sid } = setup([
    { role: 'assistant', content: [{ type: 'text', text: 'same' }], timestamp: 9 },
    { role: 'assistant', content: [{ type: 'text', text: 'same' }], timestamp: 9 },
  ])
  commitSync(sid)
  const lines = fs.readFileSync(path.join(dir, sid, '0001.jsonl'), 'utf8').trim().split('\n')
  const ids = lines.slice(1).map((l) => JSON.parse(l).id)
  assert.equal(ids.length, 2)
  assert.notEqual(ids[0], ids[1], '一模一样的两条必须各有各的身份')

  const msgs = readSessionPayload(sid)!.messages as any[]
  assert.equal(msgs.length, 2, '不许被并成一条')
})

test('★角色连发同内容三条：依然各是各的，且再落盘零新增', () => {
  const { sid } = setup([
    { role: 'user', content: [{ type: 'text', text: 'go' }], timestamp: 1 },
    { role: 'assistant', content: [{ type: 'text', text: 'ok' }], timestamp: 2 },
    { role: 'assistant', content: [{ type: 'text', text: 'ok' }], timestamp: 2 },
    { role: 'assistant', content: [{ type: 'text', text: 'ok' }], timestamp: 2 },
  ])
  commitSync(sid)
  const msgs = readSessionPayload(sid)!.messages as any[]
  assert.equal(msgs.length, 4)
  assert.equal(new Set(msgs.map((m) => m.id)).size, 4, '四条身份各不相同')

  resetSessionStoreStats()
  commitSync(sid)
  assert.equal(sessionStoreStats().appendedLines, 0, '身份稳定后不该再写')
})
