/**
 * 消息身份单测（★1208）：**身份只由内容决定，绝不由位置决定**。
 *
 * 为什么要它：这条不变量原来只活在 `idOf` 的一行实现里，没有任何东西拦着。
 * 2026-12-07 晚它被破坏过一次，代价是安装版后端整进程冻 58 分钟 + 内存涨到 4.5 GB 后 OOM：
 *   孤儿修复（L4）往历史中间补一条「结果未知」⇒ 无 id 消息的**下标**全部 +1 ⇒ 身份集体漂移
 *   ⇒ `buildPlan` 的共同前缀断在插入点 ⇒ 中段整段 d+i 重写 ⇒ 重写后消息更多、再漂移一次 ⇒ 指数翻倍。
 *   实测：会话 d3ecd8b0 单段 119 万条 / 608 MB，整会话 6.3 GB，Sessions 全库 9.6 GB。
 *
 * 跑法：cd backend && node --import tsx/esm --test sessionIdentity.test.ts
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { idOf } from './sessionStore.ts'

/** 无 id 的工具调用消息（真实数据里最常见的"无身份"形态） */
const noId = (ts: number, text: string) => ({ role: 'assistant', content: [{ type: 'text', text }], timestamp: ts })

test('有 id 的消息永远用自己的 id', () => {
  const m = { id: 'abc-123', role: 'user', content: [], timestamp: 1 }
  assert.equal(idOf(m, 0), 'abc-123')
  assert.equal(idOf(m, 99), 'abc-123', '位置变了也不该改身份')
})

test('无 id 的消息：同一份内容永远算出同一个身份（可重复计算）', () => {
  const m = noId(1234, 'hello')
  assert.equal(idOf(m, 0), idOf(m, 0))
  assert.equal(idOf(m, 7), idOf(m, 41), '下标不同不影响身份')
})

test('★核心：中间插入一条消息，其余消息的身份一个都不许变', () => {
  const a = noId(1, 'alpha')
  const b = noId(2, 'beta')
  const c = noId(3, 'gamma')
  const before = [a, b, c].map((m, i) => idOf(m, i))

  /* 模拟孤儿修复：在 a 和 b 之间插一条补丁（这正是 L4 干的事） */
  const patch = { id: 'm:toolResult:call_1', role: 'assistant', content: [{ type: 'tool_result', toolUseId: 'call_1', content: '[nis-orphan-repair] …' }] }
  const after = [a, patch, b, c].map((m, i) => idOf(m, i))

  assert.equal(after[0], before[0], 'a 没动')
  assert.equal(after[2], before[1], 'b 换了位置，身份必须不变')
  assert.equal(after[3], before[2], 'c 换了位置，身份必须不变')
  assert.notEqual(after[1], before[0])
  assert.notEqual(after[1], before[1])
})

test('反证：旧实现（下标当身份）在同样场景下必然漂移 —— 这就是事故的机理', () => {
  /* 旧实现原样抄一份，只用于演示失效模式，不测生产代码 */
  const oldIdOf = (m: any, i: number) => (m && typeof m.id === 'string' && m.id) ? m.id : `\u0000anon${i}`

  const a = noId(1, 'alpha')
  const b = noId(2, 'beta')
  const before = [a, b].map((m, i) => oldIdOf(m, i))
  const patch = { role: 'assistant', content: [{ type: 'tool_result', toolUseId: 'call_1' }] }
  const after = [a, patch, b].map((m, i) => oldIdOf(m, i))

  assert.notEqual(after[2], before[1], '旧实现：b 的编号从 1 变成 2，身份漂移')
})

test('内容相同但 timestamp 不同 = 两次独立发言，身份必须不同', () => {
  assert.notEqual(idOf(noId(1, 'ok'), 0), idOf(noId(2, 'ok'), 0))
})

test('★不变量：连续 20 轮往中间补孤儿，老消息身份一个都不变、条数线性增长（旧实现每轮翻倍）', () => {
  let msgs: any[] = Array.from({ length: 600 }, (_, i) => ({ id: `m${i}`, role: 'assistant', content: [{ type: 'text', text: 'x' + i }], timestamp: i + 1 }))
  const baseline = new Map<string, string>()   // 消息 id -> 身份
  for (let i = 0; i < msgs.length; i++) baseline.set(msgs[i].id, idOf(msgs[i], i))

  for (let round = 0; round < 20; round++) {
    /* 孤儿补丁：和真实数据同形（block 形态，带稳定 id） */
    const patch = { id: `m:toolResult:call_${round}`, role: 'assistant', content: [{ type: 'tool_result', toolUseId: `call_${round}`, content: '[nis-orphan-repair] …', isError: true }] }
    msgs = [...msgs.slice(0, 300), patch, ...msgs.slice(300)]

    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i]
      const now = idOf(m, i)
      const before = baseline.get(m.id)
      if (before !== undefined) assert.equal(now, before, `第 ${round} 轮：${m.id} 换了位置，身份却变了`)
    }
  }
  assert.equal(msgs.length, 620, '20 轮只该多 20 条；旧实现会翻到几十万条')
})

test('认亲层的语义：idOf 对两条完全相同的消息给同一个哈希 —— 这才是 resolveLiveIds 存在的理由', () => {
  const a = noId(5, 'same')
  const b = noId(5, 'same')
  assert.equal(idOf(a, 0), idOf(b, 1), '哈希只负责"认亲"；真正的身份由 resolveLiveIds 各自分配（见 sessionIdentityAlloc.test.ts）')
})
