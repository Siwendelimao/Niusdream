/**
 * 团队V2 · 交付产物的**路径事实**（后端算，前端只渲染）
 *
 * 为什么要有这一层：账本 `attempt_delivery.files` 记的是**相对这一单项目根**的路径
 * （那是"交付了哪些文件"的事实，与项目根无关地稳定，换机器也不烂）。
 * 但"点开/预览一个产物"需要的是**绝对路径** —— 而前端只知道"当前会话的 workDir"，
 * 项目根与会话工作区不是一个目录时（真机 1129：项目根 `D:/nis0924`、会话 `C:/.../chat_xxx`），
 * 它拼出来的路径必然不存在（ENOENT）。
 *
 * 所以：**绝对路径在这里算，随清单一起下发**。前端拿到 `abs` 就直接用，
 * 没有 `abs` 就说明这条只能按"会话相对路径"处理（不是兜底，是两种明确的引用形态）。
 */

export type DeliveryEntry = {
  /** 展示用：相对这一单项目根的路径（也是账本里那份事实的原样） */
  path: string
  /** 打开/预览用：绝对路径。只有后端知道项目根时才出现。 */
  abs?: string
}

/**
 * 把账本里的相对路径清单转成"展示路径 + 绝对路径"。
 * @param root 这一单的项目根（`ledger.rootOf(requestId)`；老账本没有时为空）
 * @param files 账本 `attempt_delivery.files`
 */
export function deliveryEntries(root: string | null | undefined, files: readonly string[]): DeliveryEntry[] {
  const base = String(root ?? '').trim()
  const out: DeliveryEntry[] = []
  for (const raw of files || []) {
    const rel = String(raw ?? '').trim()
    if (!rel || out.some(e => e.path === rel)) continue
    if (base) out.push({ path: rel, abs: isAbs(rel) ? rel : joinPath(base, rel) })
    else out.push({ path: rel })
  }
  return out
}

/* 只做"是不是绝对路径"与"拼一个路径"，不引 node:path —— 这个模块要能在纯环境（夹具/前端类型检查）里跑。 */
function isAbs(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || /^\\\\/.test(p) || p.startsWith('/')
}

function joinPath(base: string, rel: string): string {
  const clean = base.replace(/[\\/]+$/, '')
  const sep = clean.includes('\\') && !clean.includes('/') ? '\\' : '/'
  const relClean = rel.replace(/^[\\/]+/, '')
  return clean + sep + relClean
}
