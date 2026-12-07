import type { StagePhase, StageStanding } from './teamV2Stage.ts'
import type { ReviewExecution } from './teamV2Reviewer.ts'

/** One settled attempt as the brief renders it. Facts only — the brief never invents a verdict. */
export type StageBriefItem = { title: string; memberId: string; phase: StagePhase; recoveryChecked: boolean; autoVerified?: boolean; review?: { status: 'supported' | 'concerns' | 'insufficient'; summary: string } | null; /** ★1142：失败原因原文（账本 evidence），简报照抄给主 agent 看 */ failureReason?: string | null }
export type StageBriefInput = {
  settlementId: number
  authorizingMessageId: string
  standing: StageStanding
  items: ReadonlyArray<StageBriefItem>
}

export const STAGE_PHASE_LABEL: Record<StagePhase, string> = {
  queued: '排队中', running: '执行中', submitted: '已提交 · 待验收',
  accepted: '报告已通过', rejected: '报告被驳回', failed: '执行失败', interrupted: '中断',
  /* ★1128：cancelled 一直漏在这张表里（类型上就报缺键）—— 阶段简报里被取消的项会显示成 undefined。
     顺手补上：它就是"用户叫停"这一个事实。 */
  cancelled: '已取消',
}

/* ── ★1128：团队回归卡的契约（老板定稿）─────────────────────────────────
   前端**只渲染不推断**：成功/失败/待定的结论由后端按阶段映射给出（唯一映射 = 下面这个函数），
   计数也由后端算好（okCount/failCount），前端不许再 aggregation 一遍。
   映射规则（与 STAGE_PHASE_LABEL 同一批阶段，别另写一套）：
     accepted            → success（报告已通过）
     rejected / failed   → fail（失败第 N 次重做）
     submitted / interrupted / cancelled → blocked（**没结论**：待验收 / 中断待核对 / 已停止，
                                           具体是哪一种写在 reason 里，cancelled 另置 stopped=true）
   为什么 submitted 不算 success：简报里那句话说得很清楚 —— 提交不等于验收通过（铁律：不编结论）。 */
export type TeamReturnResult = 'success' | 'fail' | 'blocked'
/** 复验意见在卡上的形态（★1129：批次结算时自动跑的那一次 C）。
 *  · `status` 是复验者自己给的结论词（supported / concerns / insufficient），原样透传，不改写成"通过/驳回"；
 *  · `hit` = 复验认为证据**命中**验收条件（= status 为 supported）；concerns / insufficient 都是没命中；
 *  · `summary` 是复验者的一句话。
 *  铁律：C 只出意见。硬判据（teamV2Verifier）仍是唯一的放行口，卡上有 hit=false 也照样不改相位。 */
export type TeamReturnReview = { status: 'supported' | 'concerns' | 'insufficient'; summary: string; hit: boolean }
export type TeamReturnMember = {
  id: string
  name: string
  preset: string
  requestId: number
  title: string
  result: TeamReturnResult
  /** 这是该需求单的第几次执行（账本 attempt 计数；"失败第 N 次"就靠它） */
  attempts: number
  /** 已停止（用户取消）：true 时界面写「已停止并汇报」，不再算"还在跑" */
  stopped: boolean
  /** 只有"没结论/已停止"才给一句人话原因；不塞 evidence 原文（那是"自动打回…"气泡的来源） */
  reason?: string
  /** 自动复验意见。**没有记录就不出现这个字段**（不补默认值、不编"未复验"这类假结论）。 */
  review?: TeamReturnReview
  /** 复验自己失败时的**真实状态**（model-error / invalid-output / stale）——如实暴露，
   *  既不冒充"复验通过"，也不阻断结算（★1129 验收第 ⑤ 条）。成功出意见时这个字段不出现。 */
  reviewError?: string
  /** ★1150（老板："这一块加上本轮结算"）：这一单的真实执行用量（账本 attempt_usage 按 request 归属）。
   *  后端记过什么就给什么：`calls` 是这一单的记账条数，`total` = 输入+输出（缺回执的条目不并进来）。
   *  没有记录 ⇒ 字段不出现（不补 0、不估算）。 */
  spend?: { calls: number; withReceipt: number; total: number; input: number; output: number; cacheRead: number; cacheWrite: number }
  /** ★1130（老板要求"加一个需用户审核"）：这一单正停在「等你验收」。
   *  判据是账本原值 `phase === 'submitted'`（提交了还没人判），不是从 result/reason 反推。
   *  计数用 report.pendingCount，前端照旧只渲染。 */
  pendingReview?: boolean
}
export type TeamReturnReport = { okCount: number; failCount: number; members: TeamReturnMember[]; pendingCount?: number }

/** 阶段 → 卡上的一句话结论（唯一映射；见上面的规则说明） */
export function stageReturnResult(phase: StagePhase): TeamReturnResult {
  if (phase === 'accepted') return 'success'
  if (phase === 'rejected' || phase === 'failed') return 'fail'
  return 'blocked'
}

/** 没结论的阶段在卡上怎么写（blocked：说清是"等谁"还是"停在哪"，不编"成功/失败"） */
export function stageBlockedReason(phase: StagePhase): string {
  if (phase === 'submitted') return '待验收（提交不等于通过）'
  if (phase === 'interrupted') return '中断，副作用待人工核对'
  if (phase === 'cancelled') return '已停止并汇报'
  return STAGE_PHASE_LABEL[phase]
}

/** ★1129（失败分流要被人看见）：**失败**单上的一句原因。
 *
 *  为什么必须有：judge 与 env 两类失败都**不再自动重试**，可卡上只写"失败"时，
 *  人的第一反应是"等一下它还会再来一次"——那是错的，而且会让人白等（老板 ② 的
 *  "转 needs-human 上报"就落在这句话上）。
 *  delivery 返回 null：它照旧走 3 次自动打回，"失败第 N 次"这个计数本身已经说清了现状，
 *  不需要再叠一句解释（也不许在这里编"还差几次"这种账本里没有的话）。
 *  `failureClass` 是账本列（judge / env / delivery / null），不是从 evidence 文案里猜的。 */
export function stageFailReason(failureClass: string | null | undefined): string | null {
  if (failureClass === 'judge') return '判据自身非法，不返工——需人工修正判据后重派'
  if (failureClass === 'env') return '供应商侧不可用，不返工也不计成员轮次——需人工决定（换供应商或稍后重派）'
  return null
}

/** 复验执行记录 → 卡上那两个字段（**唯一映射**，别处不许再写一遍）。
 *  · opinion        ⇒ review（status 原样 + hit = 是否 supported）
 *  · stale / invalid-output / model-error ⇒ reviewError（复验自己没成事，如实说，不冒充意见）
 *  · 没有记录（null）⇒ 空对象（卡上就不出现这两块，不编"未复验"）
 *  ⚠️ 认不出的形状（status 不在那 4 个合法值里，典型是把整行 `{...row, result}` 误传进来）
 *     也返回空对象：**脏输入不产出字段**，绝不让 `reviewError: undefined` 这种半成品流到界面上。 */
export function reviewCardEntry(execution: ReviewExecution | null | undefined): { review?: TeamReturnReview; reviewError?: string } {
  if (!execution) return {}
  if (execution.status === 'opinion' && execution.opinion) {
    return {
      review: {
        status: execution.opinion.status,
        summary: execution.opinion.summary,
        hit: execution.opinion.status === 'supported',
      },
    }
  }
  const status = String(execution.status || '')
  if (status === 'model-error' || status === 'invalid-output' || status === 'stale') return { reviewError: status }
  return {}
}


/** Items that still need a human decision, so the brief can say so instead of implying closure. */
function pendingRecovery(items: ReadonlyArray<StageBriefItem>): StageBriefItem[] {
  return items.filter(item => item.phase === 'interrupted' && !item.recoveryChecked)
}

/** A stage brief is one message about one settled batch: execution facts, never acceptance.
 * Same batch → same brief → one message; failures and interrupts ride along, never a second round. */
export function buildStageBrief(input: StageBriefInput): { text: string; needsRecovery: boolean; touched: StagePhase[] } {
  if (!input.items.length) throw new Error('A stage brief needs at least one item')
  if (!Number.isSafeInteger(input.settlementId) || input.settlementId < 1) throw new Error('Invalid stage brief identity')
  const lines: string[] = []
  lines.push(`【团队阶段汇报】阶段 ${input.settlementId}：本批 ${input.items.length} 项已全部结束执行（授权消息 ${input.authorizingMessageId}）`)
  for (const item of input.items) {
    /* ★1124：自动验收（硬判据）通过 ≠ 报告层面通过 —— 前者是真读过工作区产物，措辞不能混。 */
    const state = item.phase === 'accepted' && item.autoVerified ? '已通过（自动验收 · 硬判据）' : STAGE_PHASE_LABEL[item.phase]
    if (state === undefined) throw new Error('Unknown team attempt phase in brief')
    lines.push(`· ${item.title}（${item.memberId}）：${state}${item.phase === 'interrupted' && !item.recoveryChecked ? ' · 待人工核对' : ''}`)
    /* ★1142（老板："触发直接判失败，并且汇报时主 agent 也知道原因"）：
       失败原因**原文**跟着这一行走 —— 主 agent 拿到简报就能直接向用户复述，
       不用再去翻账本/成员会话（实测 #5 那次，主 agent 只能说"文件不存在"，说不出成员其实做不了）。
       只在失败/驳回/中断时附，通过的单不塞证据（避免简报变噪音）。 */
    if ((item.phase === 'failed' || item.phase === 'rejected' || item.phase === 'interrupted') && item.failureReason) {
      lines.push(`   ↳ 原因：${item.failureReason}`)
    }
    /* ★1124（老板选 A）：C 的意见只**附带**给人看，绝不改相位 —— 也别把它写成"结论"。 */
    if (item.review) {
      const label = { supported: 'AI 复验：证据支持', concerns: 'AI 复验：有疑虑', insufficient: 'AI 复验：证据不足' }[item.review.status]
      lines.push(`   ↳ ${label}${item.review.summary ? ' · ' + item.review.summary : ''}`)
    }
  }
  const recovery = pendingRecovery(input.items)
  /* ★1124（老板要"最后汇报 5 个都验收过了的结论"）：一句总账 —— 几项通过、几项待定、几项没过。
     只报**账本里的相位**，绝不把"待验收"说成"通过"。 */
  const tally = {
    accepted: input.items.filter(item => item.phase === 'accepted').length,
    submitted: input.items.filter(item => item.phase === 'submitted').length,
    rejected: input.items.filter(item => item.phase === 'rejected').length,
    failed: input.items.filter(item => item.phase === 'failed').length,
    interrupted: recovery.length,
    queued: input.items.filter(item => item.phase === 'queued' || item.phase === 'running').length,
  }
  const tallyParts = [
    tally.accepted ? `${tally.accepted} 项已通过` : '',
    tally.submitted ? `${tally.submitted} 项待验收` : '',
    tally.rejected ? `${tally.rejected} 项被驳回` : '',
    tally.failed ? `${tally.failed} 项执行失败` : '',
    tally.interrupted ? `${tally.interrupted} 项中断待核对` : '',
    tally.queued ? `${tally.queued} 项未结束` : '',
  ].filter(Boolean)
  lines.push(`小结：${tallyParts.join(' · ') || '（无）'}`)
  lines.push(recovery.length
    ? `待人工对账：${recovery.length} 项中断尚未核对（${recovery.map(item => item.title).join('、')}）——外部副作用未确认，需人工核对后再处理。`
    : '待人工对账：无中断待核对。')
  if (input.items.some(item => item.phase === 'accepted' && !item.autoVerified)) {
    lines.push('说明：报告已通过只代表报告层面的验收，不代表功能验收通过。')
  } else if (input.items.some(item => item.phase === 'submitted')) {
    lines.push('说明：提交不等于验收通过，仍需人工验收。')
  }
  if (input.items.some(item => item.phase === 'failed' || item.phase === 'rejected')) {
    lines.push('失败的尝试保留在历史里，未自动重派。')
  }
  return { text: lines.join('\n'), needsRecovery: recovery.length > 0, touched: input.items.map(item => item.phase) }
}
