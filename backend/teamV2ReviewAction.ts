/**
 * 团队 V2 · 验收动作的参数校验（三通道共用）
 *
 * ★1128i（检查窗口 §一-1 / §三-3）：原来三处各写一套 ——
 *   · 桌面壳 IPC：`main.cjs` 校验 `evidence` 非空（recover 例外）、`file` 要 `relativePath` + 64 位 hex
 *   · web RPC：`server.ts:session.teamWorkReview` 不要求 evidence、且**不认 `kind:'file'`**（直接 throw）
 *   · `TeamWorkCard.vue` 的类型里却定义了 file 分支
 * 同一个动作三条规则 ⇒ 谁从 web 传空 evidence 就绕开了桌面壳那道校验；`kind:'file'` 在浏览器里必报
 * "Invalid review action"。这里把规则收敛成一份纯函数：**桌面壳、web RPC、测试**都只认它。
 */

export type TeamWorkReviewAction =
  | { kind: 'recover'; attemptIds: number[]; picks?: string[]; evidence?: string }
  | { kind: 'report'; requestId: number; attemptId: number; artifact: string; passed: boolean; evidence: string }
  | { kind: 'file'; requestId: number; attemptId: number; artifact: string; relativePath: string; expectedHash: string }

const isPosInt = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0
const isNonEmpty = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= max

/** 校验并归一化一次验收动作。**不合法就抛错**（不返回 null、不给默认值 —— 一次验收要么明确、要么拒绝）。 */
export function validateTeamWorkReview(raw: unknown): TeamWorkReviewAction {
  if (!raw || typeof raw !== 'object') throw new Error('Invalid review action')
  const p = raw as Record<string, unknown>
  const kind = p.kind

  if (kind === 'recover') {
    /* 一键重试：只把中断项判失败并放行队列，不重跑、不改业务结论 ⇒ 桌面壳本来就不要求 evidence（老板 1123 定）。 */
    if (!Array.isArray(p.attemptIds) || !p.attemptIds.length || !p.attemptIds.every(isPosInt)) {
      throw new Error('Invalid recovery attempt ids')
    }
    const picks = Array.isArray(p.picks) ? p.picks : undefined
    if (picks && !picks.every((x) => typeof x === 'string' && x.trim().length > 0 && x.length <= 400)) {
      throw new Error('Invalid sandbox picks')
    }
    return {
      kind: 'recover',
      attemptIds: p.attemptIds as number[],
      ...(picks ? { picks: picks as string[] } : {}),
      ...(typeof p.evidence === 'string' && p.evidence.trim() ? { evidence: p.evidence.slice(0, 4000) } : {}),
    }
  }

  /* 结构字段：两种动作共用（file 走文件哈希核对、report 走人工依据，但这三个字段都要） */
  if (!isPosInt(p.requestId) || !isPosInt(p.attemptId)) throw new Error('Invalid review action')
  if (typeof p.artifact !== 'string' || !p.artifact.trim() || p.artifact.length > 400) throw new Error('Invalid review action')

  if (kind === 'report') {
    /* ★1128j（复核 §二-1）：evidence 只在 **report** 分支要求 ——
       原来它写在两个分支之前，而 `file` 动作按类型定义**本来就不带 evidence**（依据是哈希本身），
       ⇒ 按类型构造的 file 动作必然被 'Evidence is required' 拦死（web 通道补了个不可用的分支）。
       桌面壳那条路由也是先判 kind === 'file'、再校验 evidence，这里对齐。 */
    if (!isNonEmpty(p.evidence, 4000)) throw new Error('Evidence is required')
    if (typeof p.passed !== 'boolean') throw new Error('Invalid review action')
    return { kind: 'report', requestId: p.requestId, attemptId: p.attemptId, artifact: p.artifact, passed: p.passed, evidence: p.evidence as string }
  }

  if (kind === 'file') {
    if (!isNonEmpty(p.relativePath, 400)) throw new Error('Workspace-relative path and SHA-256 required')
    if (typeof p.expectedHash !== 'string' || !/^[a-f0-9]{64}$/i.test(p.expectedHash)) {
      throw new Error('Workspace-relative path and SHA-256 required')
    }
    return {
      kind: 'file',
      requestId: p.requestId,
      attemptId: p.attemptId,
      artifact: p.artifact,
      relativePath: p.relativePath as string,
      expectedHash: p.expectedHash as string,
    }
  }

  throw new Error('Invalid review action')
}
