/**
 * 团队 V2 · 「验收模型（C）的意见算不算通过」的判定（纯函数，唯一实现）
 *
 * ★1128k（老板拍板："由验收模型判断，或者主 agent 判断…只有特殊情况留一个需要人工验收的状态"；
 *  其中「主 agent 判自己派的单」已被否掉 —— 出单人不能自批）。所以判过只有两条路：
 *   · 硬判据（`teamV2Verifier`，零 LLM 成本）
 *   · 验收模型（C）在**证据具体**时判过 —— 就是这里
 *
 * 规则（写死）：
 *  1. 只有 `opinion.status === 'supported'` 才可能通过；concerns / insufficient 一律交人工。
 *  2. summary 里必须**点名它核过的产物文件**（basename 或相对路径命中其一即可）。
 *     拿不出依据 = 说不清 = 找人 —— LLM 说"看起来没问题"不是验收结论。
 *  3. 模型报错 / 陈旧 / 输出不合格 / 被挡 / 没有产物 ⇒ 一律不通过，原因如实带回。
 *
 * 本函数只回答"能不能判过"，**不写账本、不改相位** —— 落地由宿主决定（它是唯一的写入口）。
 */

export type ReviewVerdictInput = {
  status: 'opinion' | 'stale' | 'invalid-output' | 'model-error' | 'model-misread' | 'blocked' | 'unknown'
  opinion?: { status: 'supported' | 'concerns' | 'insufficient'; summary: string }
  /** 这一单的产物文件名（相对项目根，来自交付清单或成员报告） */
  artifacts: string[]
  /** 失败细节（model-error 的 reason / blocked 的 reason），只用于拼可读原因 */
  detail?: string
}

export type ReviewVerdict = { accept: boolean; reason: string }

const basename = (p: string) => String(p).replace(/\\/g, '/').split('/').filter(Boolean).pop() || ''

export function judgeReviewVerdict(input: ReviewVerdictInput): ReviewVerdict {
  const artifacts = Array.isArray(input.artifacts) ? input.artifacts.filter(a => typeof a === 'string' && a.trim()) : []
  if (!artifacts.length) return { accept: false, reason: '这一单没有可核的产物文件，C 的意见无处落地（交人工）' }
  if (input.status !== 'opinion' || !input.opinion) {
    const detail = String(input.detail || '').trim()
    /* ★1128k（复测 P1）：模型没读懂材料 ≠ 材料不足 —— 排障方向不同，原因要分开写。 */
    if (input.status === 'model-misread') {
      return { accept: false, reason: `C 拿到了产物却说没看到（模型没读懂材料，不是证据不足），交人工${input.opinion ? '：' + input.opinion.summary.slice(0, 200) : ''}` }
    }
    return { accept: false, reason: `C 未给出合格意见（${input.status}${detail ? '：' + detail.slice(0, 160) : ''}），交人工` }
  }
  const summary = String(input.opinion.summary || '')
  if (input.opinion.status !== 'supported') {
    return { accept: false, reason: `C 的意见是 ${input.opinion.status}（不是 supported），交人工：${summary.slice(0, 200)}` }
  }
  const hit = artifacts.find(a => summary.includes(a) || (basename(a) && summary.includes(basename(a))))
  if (!hit) return { accept: false, reason: `C 说 supported 但没有点名任何产物文件（缴不出依据 = 说不清），交人工：${summary.slice(0, 160)}` }
  return { accept: true, reason: `C 判定支持，依据点名了 ${hit}：${summary.slice(0, 300)}` }
}
