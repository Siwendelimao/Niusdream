/**
 * 团队 V2 · 用户补充（note）的投递：**用真的 pi Agent 跑**，不模拟循环。
 *
 * 验的是三件事实（每件都有时间戳/消息凭据，不靠读代码相信）：
 *   ① 消息形状：插话消息带 `clientMessageId = v2note-<id>` 与 `_inject.kind='steer'`
 *      （⇒ 投影并进当前轮，不切新段），`teamNoteIdsIn()` 能从转录里认出它。
 *   ② 轮内送达：成员**正在跑**（工具批次里）时压进队列的补充，会在**同一个 run** 里被 pi 注入，
 *      出现在这次 agent_end 的 newMessages 里 —— 不新开一轮、不用等这段回复写完。
 *   ③ 收尾闸门：模型"说完"那一刻如果还有没进上下文的补充，`finishTurn` 不给 end ⇒ pi 再取一次队列，
 *      补充仍然落在**同一个 run** 内（这是 server.ts `makeShouldStopAfterTurn` 成员分支的同一判据）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Agent } from '@earendil-works/pi-agent-core'
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai'
import { Type } from 'typebox'
import { openTeamV2Ledger } from './teamV2Ledger.ts'
import { memberReportArtifact } from './teamV2Report.ts'
import { enqueueTeamNotes, teamNoteIdsIn, teamNoteMessage, undeliveredNotes } from './teamV2Notes.ts'

const slowTool = {
  name: 'slow_noop',
  description: '夹具用：慢工具，制造"工具批次进行中"的窗口',
  parameters: Type.Object({}),
  execute: async () => {
    await new Promise(r => setTimeout(r, 60))
    return { content: [{ type: 'text' as const, text: 'done' }] }
  },
}

function newAgent(options: { finishTurn?: any; onToolStart?: () => void }) {
  const faux = createFauxCore({ models: [{ id: 'faux-note' }] })
  const agent = new Agent({
    streamFn: faux.stream as any,
    initialState: { systemPrompt: 'test', tools: [slowTool as any] },
    finishTurn: options.finishTurn,
  } as any)
  return { faux, agent }
}

test('插话消息的形状与凭据标记：投影并进当前轮，且能被 teamNoteIdsIn 认出', () => {
  const msg: any = teamNoteMessage({ id: 7, text: '把日志也加上时间戳' })
  assert.equal(msg.role, 'user')
  assert.equal(msg.clientMessageId, 'v2note-7')
  assert.equal(msg.id, 'v2note-7')
  assert.equal(msg._inject.kind, 'steer')
  assert.match(msg.content[0].text, /用户补充（不改验收，请据此继续）：\n- 把日志也加上时间戳/)
  assert.deepEqual(teamNoteIdsIn([{ role: 'assistant' }, msg, { clientMessageId: 'v2note-3' }]), [7, 3])
  assert.deepEqual(teamNoteIdsIn([{ role: 'user', content: '普通消息' }]), [])
})

test('成员正在跑时压进队列的补充，在**同一个 run** 里被注入（不新开一轮、不等回复写完）', async () => {
  const events: Array<{ type: string; at: number; extra?: string }> = []
  let steerAt = 0
  let injectedAt = 0
  const { faux, agent } = newAgent({
    /* 复刻 server.ts `makeShouldStopAfterTurn` 的成员分支：模型说完就 end，除非还有没送达的补充。 */
    finishTurn: (st: any) => {
      const wantMore = st?.message?.stopReason === 'toolUse'
      if (!wantMore) {
        const undelivered = pending.filter(id => !teamNoteIdsIn(st?.newMessages).includes(id))
        if (undelivered.length) return undefined   // 先不收尾：pi 紧接着会再轮询一次插话队列
        return { action: 'end' as const }
      }
      return undefined
    },
  })
  let pending = [1]
  agent.subscribe((event: any) => {
    if (event.type === 'agent_start') events.push({ type: 'agent_start', at: Date.now() })
    if (event.type === 'message_start') {
      const ids = teamNoteIdsIn([event.message])
      if (ids.length) { injectedAt = Date.now(); pending = pending.filter(id => !ids.includes(id)) }
      events.push({ type: 'message_start', at: Date.now(), extra: ids.length ? 'note:' + ids.join(',') : undefined })
    }
    if (event.type === 'agent_end') events.push({ type: 'agent_end', at: Date.now(), extra: 'msgs=' + event.messages.length })
  })
  /* 第一跳：调一个慢工具（制造"工具批次进行中"）；第二跳：模型说完（这里正是收尾闸门的位置）。 */
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('slow_noop', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage('已按补充调整完毕'),
  ])
  const toolStartedAt = Date.now()
  /* 工具一开始执行就投补充 = "成员正在跑的时候用户补了一句话"。 */
  const original = slowTool.execute
  ;(slowTool as any).execute = async () => {
    const t = Date.now()
    enqueueTeamNotes(agent as any, [{ id: 1, text: '把日志也加上时间戳' }])
    steerAt = t
    return original()
  }
  let end: any
  try {
    const off = agent.subscribe((e: any) => { if (e.type === 'agent_end') end = e })
    await agent.prompt('任务：先跑一下慢工具')
    off()
  } finally {
    ;(slowTool as any).execute = original
  }

  const startAt = events.find(e => e.type === 'agent_start')!.at
  const injected = events.find(e => e.extra?.startsWith('note:'))!
  assert.ok(injected, '补充必须在本轮里被注入（agent 事件里要有带 v2note 标记的 message_start）')
  assert.deepEqual(teamNoteIdsIn(end.messages), [1], 'agent_end 的转录里必须有这条补充')
  assert.ok(injectedAt > toolStartedAt, '注入发生在工具批次之后（插话点=工具批次跑完、下次 LLM 调用前）')
  assert.ok(injectedAt - steerAt < 5_000, '压进队列到被注入只隔一个工具批次，不是"等回复写完"')
  const endAt = events.find(e => e.type === 'agent_end')!.at
  assert.ok(startAt <= steerAt && steerAt <= injectedAt && injectedAt <= endAt, '补充的入队/注入都落在同一个 run 内')
  /* 报告里要贴的时间证据（ASCII，避免控制台编码把中文糊掉） */
  console.log('[fixture-2] run_start=%d note_queued=%d note_injected=%d run_end=%d => queued->injected %dms, same_run=%s (run %dms)',
    startAt, steerAt, injectedAt, endAt, injectedAt - steerAt,
    String(startAt <= steerAt && injectedAt <= endAt), endAt - startAt)
  assert.equal(end.messages.filter((m: any) => m.role === 'user').length, 2, '上下文里是"任务单 + 补充"两条用户消息')
})

test('收尾闸门：模型说完时若补充还没进上下文 ⇒ 不收尾，pi 再取一次队列，仍落在同一 run', async () => {
  let injectedAt = 0
  let endAt = 0
  let steerAt = 0
  let blocked = 0
  let firstFinish = true
  let pending = [2]
  let agentRef: any
  const { faux, agent } = newAgent({
    /* 与 server.ts `makeShouldStopAfterTurn` 成员分支同一判据；这里额外在**第一次收尾判定时**压进补充，
       复刻"用户正好在成员收尾那一刻补了一句"的窗口（补充先入队，闸门随后才判）。 */
    finishTurn: (st: any) => {
      const wantMore = st?.message?.stopReason === 'toolUse'
      if (!wantMore) {
        if (firstFinish) {
          firstFinish = false
          enqueueTeamNotes(agentRef, [{ id: 2, text: '再加一段说明' }])
          steerAt = Date.now()
        }
        const undelivered = pending.filter(id => !teamNoteIdsIn(st?.newMessages).includes(id))
        if (undelivered.length) { blocked++; return undefined }
        return { action: 'end' as const }
      }
      return undefined
    },
  })
  agentRef = agent
  agent.subscribe((event: any) => {
    if (event.type === 'message_start') {
      const ids = teamNoteIdsIn([event.message])
      if (ids.length) { injectedAt = Date.now(); pending = pending.filter(id => !ids.includes(id)) }
    }
    if (event.type === 'agent_end') endAt = Date.now()
  })
  /* 第一跳模型直接"说完"（不调工具）；补充在收尾判定那一刻才入队。 */
  faux.setResponses([
    fauxAssistantMessage('这一轮先这样'),
    fauxAssistantMessage('收到补充，继续处理'),
  ])
  const runStart = Date.now()
  await agent.prompt('任务：写一句话')
  assert.ok(injectedAt > 0, '闸门放行后补充必须在同一 run 内被注入')
  assert.ok(blocked >= 1, '模型说完但补充未送达时，闸门必须拦一次收尾')
  assert.ok(injectedAt <= endAt, '注入发生在 run 结束之前（同一个 run）')
  console.log('[fixture-3] run_start=%d note_queued=%d note_injected=%d run_end=%d gate_blocks=%d same_run=%s',
    runStart, steerAt, injectedAt, endAt, blocked, String(injectedAt <= endAt))
})

test('闸门只"拦一次轮询"：补充没进队列时不会把这一轮挂死（pi 轮询不到就正常收尾）', async () => {
  let blocks = 0
  const { faux, agent } = newAgent({
    /* 复刻 server.ts 的判据，但故意**不**投递（模拟"补充到达时成员已无活体轮次、队列里什么都没有"）。 */
    finishTurn: (st: any) => {
      const wantMore = st?.message?.stopReason === 'toolUse'
      if (!wantMore) { blocks++; return undefined }
      return undefined
    },
  })
  faux.setResponses([fauxAssistantMessage('说完了')])
  const done = await Promise.race([
    agent.prompt('任务：说一句话').then(() => 'resolved'),
    new Promise(r => setTimeout(() => r('timeout'), 3_000)),
  ])
  assert.equal(done, 'resolved', '闸门返回"不收尾"不能让这一轮无限转下去')
  assert.equal(blocks, 1, 'pi 在"不收尾"之后只多轮询一次队列，然后正常收尾')
})

test('账本 → 队列 → 转录凭据 → 原子消费：整条链只用真代码（真账本 + 真 pi 循环）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nis-note-chain-'))
  const board = openTeamV2Ledger(join(dir, 'ledger.sqlite'))
  try {
    const projectRoot = mkdtempSync(join(tmpdir(), 'nis-note-root-'))
    const seed = { messageId: 'user-note-1', partKey: 'sidebar', title: '补一句', quote: '顺便加个日志', acceptance: '有日志' }
    const [job] = board.receiveAndAssign(seed.messageId, [{ ...seed, memberId: 'jo' }], projectRoot)
    board.start(job.request.id, job.attempt.id)

    let gateBlocked = 0
    let noteId = 0
    let agentRef: any
    const { faux, agent } = newAgent({
      finishTurn: (st: any) => {
        const wantMore = st?.message?.stopReason === 'toolUse'
        if (wantMore) return undefined
        /* 与 server.ts `hasUndeliveredTeamNotes` 同一判据、同一份账本读数（`board.pendingNotes`）。 */
        const pending = board.pendingNotes(job.request.id, job.attempt.id)
        if (undeliveredNotes(pending, st?.newMessages).length) { gateBlocked++; return undefined }
        return { action: 'end' as const }
      },
    })
    agentRef = agent
    faux.setResponses([fauxAssistantMessage('这一轮先这样'), fauxAssistantMessage('收到补充，继续处理')])
    /* 第一次收尾判定那一刻，用户补了一句：入账本 + 压队列（= server.ts `noteRequest` 的两步）。 */
    const firstGate = { done: false }
    const finishTurnOriginal = (agent as any).finishTurn
    ;(agent as any).finishTurn = (st: any, signal: any) => {
      if (!firstGate.done && st?.message?.stopReason !== 'toolUse') {
        firstGate.done = true
        const added = board.addNote({ requestId: job.request.id, messageId: 'note-msg-1', quote: '顺便加个日志', text: '顺便加个日志时间戳' })
        noteId = added.id
        enqueueTeamNotes(agentRef, [{ id: added.id, text: '顺便加个日志时间戳' }])
      }
      return finishTurnOriginal(st, signal)
    }
    let end: any
    agent.subscribe((e: any) => { if (e.type === 'agent_end') end = e })
    await agent.prompt('任务：写一句话')

    const evidence = teamNoteIdsIn(end.messages)
    assert.deepEqual(evidence, [noteId], '转录凭据必须正好是这一条补充')
    assert.ok(gateBlocked >= 1, '补充没进上下文之前闸门必须拦住收尾')
    assert.equal(board.pendingNotes(job.request.id, job.attempt.id).length, 1, '提交前补充仍未被消费')

    /* 交付：报告 + 结算 + 凭据里的补充，一个事务。 */
    const artifact = memberReportArtifact('child', job.attempt.id + '', '收到补充，继续处理')
    board.submitWithNotes(job.request.id, job.attempt.id, artifact, '收到补充，继续处理', evidence)
    assert.equal(board.pendingNotes(job.request.id, job.attempt.id).length, 0, '交付成功后补充必须已消费')
    console.log('[fixture-5] note_id=%d gate_blocks=%d evidence=%j consumed_after_submit=%s',
      noteId, gateBlocked, evidence, String(board.pendingNotes(job.request.id, job.attempt.id).length === 0))
  } finally {
    board.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
