/**
 * 团队 V2 · 用户补充（note）的投递原语
 *
 * 语义（老板 1130 拍板）：用户补充 = **给正在干活的成员插话**，与主 agent 的 `session.steer`
 * 是同一个动作、同一条通道 —— pi 原生插话队列 `agent.steer()`，注入点 = 当前轮
 * 「工具批次跑完、下次 LLM 调用前」（pi-agent-core `agent-loop.js:186`，准备阶段另一次 `:110-112`）。
 * 不打断当前轮、不开新轮、不需要等成员把一段回复写完。
 *
 * 为什么单独成模块：这段逻辑要能被夹具直接验证（真 pi Agent + 真消息形状 + 真凭据判定），
 * 不能只活在 server.ts 的闭包里靠"读代码相信它对"。server.ts 只负责"什么时候调"（时机与准入），
 * 这里负责"投什么、怎么认送达"。
 *
 * 送达凭据（唯一，不许猜）：这一轮**自己的** agent_end 转录里出现带 `v2note-<id>` 标记的 user 消息。
 * 那条消息只有在 pi 真把插话塞进模型上下文时才会被 push 进 `newMessages`（`agent-loop.js:116-121`）
 * —— 所以"steer() 没抛错"不算送达，"转录里有它"才算。
 */

export const V2_NOTE_ID_PREFIX = 'v2note-'

export type TeamNote = { id: number; text: string }

/** 插话消息里给模型看的那句（与旧「补充轮」的文案一致，只改送达时机，不改语义）。 */
export function teamNoteText(note: TeamNote): string {
  return '用户补充（不改验收，请据此继续）：\n- ' + String(note?.text || '')
}

/** note → pi 插话消息。
 *  `clientMessageId` 就是送达凭据；`_inject.kind='steer'` 让投影把它并进当前轮（不切新段）。 */
export function teamNoteMessage(note: TeamNote) {
  const at = Date.now()
  const id = V2_NOTE_ID_PREFIX + note.id
  return {
    role: 'user' as const,
    content: [{ type: 'text' as const, text: teamNoteText(note) }],
    timestamp: at,
    id,
    clientMessageId: id,
    _inject: { kind: 'steer' as const, at },
  }
}

/** 这批消息里哪些 note **已经进了模型上下文**（按出现顺序去重）。
 *  只看凭据标记，不看文案、不看时间。 */
export function teamNoteIdsIn(messages: unknown): number[] {
  const out: number[] = []
  for (const m of (Array.isArray(messages) ? messages : [])) {
    const cid = String((m as any)?.clientMessageId || '')
    if (!cid.startsWith(V2_NOTE_ID_PREFIX)) continue
    const id = Number(cid.slice(V2_NOTE_ID_PREFIX.length))
    if (Number.isSafeInteger(id) && id > 0 && !out.includes(id)) out.push(id)
  }
  return out
}

/** 收尾闸门的判据（纯函数）：账本里未消费的补充中，哪些**还没进过本轮上下文**。
 *  非空 ⇒ 这一轮先别收尾（pi 紧接着会再轮询一次插话队列）。
 *  非空但队列里其实没有东西也不会挂死：pi 轮询不到就正常收尾（agent-loop.js:187-205）。 */
export function undeliveredNotes(pending: TeamNote[], newMessages: unknown): TeamNote[] {
  if (!pending.length) return []
  const seen = new Set(teamNoteIdsIn(newMessages))
  return pending.filter(note => !seen.has(note.id))
}

/** 把补充按到达顺序压进这个 agent 的插话队列。**只管投**，不判断"现在该不该投"（那是调用方的事）。
 *  返回真的压进去的 id（顺序不变）。 */
export function enqueueTeamNotes(agent: { steer(message: any): void } | undefined | null, notes: TeamNote[]): number[] {
  if (!agent || typeof agent.steer !== 'function') return []
  const ids: number[] = []
  for (const note of notes) {
    agent.steer(teamNoteMessage(note))
    ids.push(note.id)
  }
  return ids
}
