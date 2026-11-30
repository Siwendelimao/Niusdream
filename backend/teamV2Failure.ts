/* 团队 V2 · 失败分流（judge / env / delivery）—— **纯函数，零 IO 依赖，可单测**。
 *
 * 老板拍板的语义（原话：「派两个成员去做事有一个直接报错异常了就直接换一个人去做，
 * 换一个人再失败就直接停下告诉用户」）：
 *
 *   · judge    —— 判据自身非法（如 verify 路径越出工作区）。**不是成员的错**：
 *                 不许返工重派（它再怎么跑也不可能让非法判据变合法），一次记失败并转人工。
 *   · env      —— 供应商/环境侧暂时不可用（429 限流、insufficient_quota、5xx、上游超时、网络中断）。
 *                 不消耗成员的返工轮次；只有在团队里存在**另一个模型/供应商不同**的成员时才换人派一次。
 *   · delivery —— 交付不合格（判据没跑过）或根本没交报告。保持现有 3 次自动打回。
 *
 * 判定的两条纪律（老板铁律：禁兜底 / 禁拿文案当判据）：
 *   ① env 的判定**复用项目唯一的 LLM 失败判定源**（`llmFailure.classifyFailure`）——
 *      它按 HTTP 状态码与结构化 code 判类，本项目所有别的出口（重试策略、用户文案）也用它，
 *      这里不另写一套正则，否则迟早出现"文案说限流、行为按未知档"。
 *   ② judge 的判定只看**结构事实**：把判据里的路径 resolve 成绝对路径后，它是否还落在该单的
 *      工作区里；命令是否为空。绝不按"报错文本像不像越界"来猜。
 */

import path from 'node:path'
import { classifyFailure } from './llmFailure.ts'
import type { TeamV2Verify } from './teamV2Intake.ts'

export type TeamFailureClass = 'judge' | 'env' | 'delivery'

/** 供应商侧不可用 = 换个人/换个供应商**有可能**跑通的那几类。
 *  刻意不含 auth / plan / model-missing / ctx-overflow / bad-params / content-filter：
 *  那些是配置或输入问题，换人不解决、也不该白烧一次换人机会（口径要一致，不各判各的）。 */
export const ENV_FAIL_KINDS: ReadonlyArray<string> = [
  'rate-limit',      // 429 / tpm / rpm 限流
  'quota',           // insufficient_quota / 402 余额或额度不足
  'upstream-5xx',    // 供应商网关 5xx
  'upstream-timeout',// 上游超时
  'network',         // 连接被掐 / 网络层中断
]

/** 成员这一轮为什么没交出东西 —— 只认两个后端事实：收尾原因 + 原始错误正文。
 *  `errorMessage` 必须是**未经人话化**的原文（`assistant.errorMessage`），
 *  人话化的 `reply.error` 已经丢掉了状态码，不能用来分类。 */
export function classifyMemberFailure(input: { stopReason?: string | null; errorMessage?: string | null }): {
  class: TeamFailureClass
  kind: string
} {
  const raw = String(input.errorMessage || '').trim()
  /* 主动中止不是故障：调度器另有 abort/取消通道（`ledger.cancelRequested`），
     走到这里说明确实以 error 收尾，按 classifyFailure 的正常口径判。 */
  const { kind } = classifyFailure(raw)
  if (ENV_FAIL_KINDS.includes(kind)) return { class: 'env', kind }
  return { class: 'delivery', kind }
}

/** 判据自身是否非法（judge）。返回 `null` = 判据合法（或压根没有判据 —— 那是另一回事，
 *  由 `runTeamV2Verify` 判成 needs-human，不在这里冒充"非法"）。 */
export function judgeCriteriaIllegal(verify: TeamV2Verify | null | undefined, workspace: string): string | null {
  if (!verify) return null
  const root = path.resolve(workspace)
  for (const file of verify.files ?? []) {
    const abs = path.resolve(root, file.path)
    /* 合法判据的路径必须是工作区内部的相对位置：等于工作区本身或落在其子路径下。
       （`normalizeTeamV2Verify` 在收单时已挡掉 `..`/绝对路径；这里挡的是**账本里的历史数据**
        —— 老单的 verify 是原样 JSON 落库的，没有经过规范化，读到就得判，不能假定它合法。） */
    if (abs !== root && !abs.startsWith(root + path.sep)) {
      return `判据里的文件路径越出这一单的工作区：${file.path}（工作区 ${root}）`
    }
  }
  if (verify.command !== undefined && !String(verify.command).trim()) return '判据里的命令为空'
  return null
}
