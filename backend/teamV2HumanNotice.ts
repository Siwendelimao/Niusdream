/**
 * 团队 V2 · 「交付后停在待验收等人」的提醒文本（纯函数，唯一实现）
 *
 * ★1128k（老板拍板 A：每批一条）：`submitted` 但没有任何自动动作能推进的单，**永远不会有结算**
 * （结算只在整批终结时发生）⇒ 阶段简报与回归唤醒都不会出现。实测 #12/#13：成员交付后后端只写了
 * 一条 sessionLog，用户看到的就是"卡住不动、发消息才动"。这里把"这一批有几单等人"变成一条通知。
 *
 * 口径：
 *  · 一条列全部单（宁可一条说清，也不要 N 条唤醒把主 agent 叫 N 遍）；
 *  · 文案里必须写明"没有任何自动动作会再推进它们"——这是事实，也是不许主 agent 代为下结论的依据；
 *  · 原因照账本原话，不美化、不省略成"需人工"；
 *  · 没有待验收项就不该有通知：空列表直接抛错（调用方拿它当"要不要发"的唯一判据）。
 */

export type AwaitingHumanRow = {
  requestId: number
  attemptId: number
  memberId: string
  memberName?: string
  title: string
  /** 账本里记下的真实原因（例如"需求单没有可执行判据（acceptance 是自然语言，不是 verify）"） */
  reason: string
  since: number
}

const TITLE_MAX = 80
const REASON_MAX = 90

function clamp(value: unknown, max: number): string {
  const flat = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  return flat.slice(0, max - 1) + '…'
}

export function buildAwaitingHumanNotice(rows: AwaitingHumanRow[]): string {
  if (!Array.isArray(rows) || !rows.length) throw new Error('没有待验收项，不该生成通知')
  const lines = rows.map((row) => {
    const who = clamp(row.memberName || row.memberId || '', 24)
    const title = clamp(row.title, TITLE_MAX)
    const reason = clamp(row.reason, REASON_MAX)
    return `· #${row.requestId}${who ? `（${who}）` : ''} ${title} —— ${reason}`
  })
  return [
    `【待验收】${rows.length} 单停在等人验收，**没有任何自动动作会再推进它们**（不会自动判过、也不会自动结算）：`,
    ...lines,
    '请**用正文告诉用户**：有几单在等他看、每单要点是什么；不要自行判过、不要重复派单。',
  ].join('\n')
}
