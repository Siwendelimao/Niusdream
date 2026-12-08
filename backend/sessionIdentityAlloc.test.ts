/**
 * 落盘分配身份单测（★1208b）—— 这是"正解"那一层：**身份由写入方分配，不从位置或内容推导**。
 *
 * 分工：
 *  · `idOf`        = 内容哈希，只负责"这条以前写过没有"（认亲），与位置无关；
 *  · `resolveLiveIds` = 认不出就**此刻分配一个永久 UUID**，记在会话的 assigned 表里，随 a 行写进文件。
 *
 * 为什么必须这样：只靠内容哈希的话，(1) 两条一模一样的消息会被并成一条；(2) 消息内容一改
 * （流式追加/编辑）身份就变，会被当成"删旧的 + 插新的"。分配过的 UUID 这两条都不怕。
 *
 * 跑法：cd backend && node --import tsx/esm --test sessionIdentity.test.ts
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { idOf, resolveLiveIds } from './sessionStore.ts'

const newState = () => ({ assigned: new Map<string, string>() })
const noId = (ts: number, text: string) => ({ role: 'assistant', content: [{ type: 'text', text }], timestamp: ts })

test('有 id 的消息原样返回，不会被重新分配', () => {
  const st = newState()
  const ids = resolveLiveIds([{ id: 'real-1', role: 'user', content: [], timestamp: 1 }], st)
  assert.deepEqual(ids, ['real-1'])
  assert.equal(st.assigned.size, 0, '不该为它建分配记录')
})

test('★无 id 的消息：同一批反复算，永远拿到同一个 UUID', () => {
  const st = newState()
  const msgs = [noId(1, 'a'), noId(2, 'b')]
  const first = resolveLiveIds(msgs, st)
  const second = resolveLiveIds(msgs, st)
  assert.deepEqual(first, second, '同一批消息两次比对必须一致，否则每拍都在整段重写')
  assert.ok(first.every((x) => x.startsWith('m:auto:')), '分配出来的是永久身份，不是内容哈希')
})

test('★新消息才分配：老消息 + 一条新的，老的 UUID 一个都不变', () => {
  const st = newState()
  const base = [noId(1, 'a'), noId(2, 'b')]
  const before = resolveLiveIds(base, st)
  const after = resolveLiveIds([...base, noId(3, 'c')], st)
  assert.deepEqual(after.slice(0, 2), before, '追加一条，不许动前面任何一条的身份')
  assert.notEqual(after[2], before[0])
})

test('★两条一模一样的消息各拿各的 UUID（内容哈希做不到这一点）', () => {
  const st = newState()
  const same = noId(9, 'duplicate')
  const ids = resolveLiveIds([same, { ...same }], st)
  assert.notEqual(ids[0], ids[1], '同内容两条必须能各自独立存在')
})

test('内容变了 = 换了一条，拿新 UUID（旧的那条由 d 行清理，语义正确）', () => {
  const st = newState()
  const before = resolveLiveIds([noId(5, '流式一半')], st)
  const after = resolveLiveIds([noId(5, '流式一半 + 后半句')], st)
  assert.notEqual(after[0], before[0])
})

test('不同会话各自分配，不互相串', () => {
  const a = resolveLiveIds([noId(1, 'x')], newState())
  const b = resolveLiveIds([noId(1, 'x')], newState())
  assert.notEqual(a[0], b[0])
})

test('认亲键与位置无关：同一个 st 里，同样的消息换了位置仍拿到原 UUID', () => {
  const st = newState()
  const x = noId(1, 'x')
  const y = noId(2, 'y')
  const before = resolveLiveIds([x, y], st)
  /* 在中间插一条新的，x/y 位置变了 */
  const after = resolveLiveIds([x, noId(3, 'z'), y], st)
  assert.equal(after[0], before[0], 'x 身份不变')
  assert.equal(after[2], before[1], 'y 身份不变')
})

test('idOf 仍是纯函数：同样输入永远同样输出（认亲层不许有状态）', () => {
  const m = noId(7, 'pure')
  assert.equal(idOf(m, 0), idOf(m, 999))
})
