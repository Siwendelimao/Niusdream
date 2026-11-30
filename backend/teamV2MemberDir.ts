/**
 * 团队成员会话的**基准目录**（团队V2 · 交付复核的不变量）
 *
 * 唯一事实来源：**父会话的 `workDir`**。
 *   · 执行期只是**临时**把成员会话的 workDir 切到这一单的 attempt 工作树（`child.workDir = workspace`），
 *     跑完由 finally 还原；
 *   · 交付前的授权复核比的也是父会话 workDir（`server.ts` 里 `const dirNow = parent.workDir`）。
 *
 * 为什么单独抽出来：1129 真机事故的根因就是这一行写成了「归位到这一单的项目根 `dir`」——
 * 项目根（`D:/xxx`）与会话工作区（`C:/.../chat_xxx`）不是同一个值，交付复核必然不等，
 * 于是每一单跑完都被判 `授权已失效：成员工作区已变更，产物不提交`，产物全留在沙箱里。
 * 这类"拿错变量"的 bug 只有**可执行的不变量**才拦得住，所以这里只有这一个函数、只做一件事。
 *
 * 边界：父会话没有 workDir 时**保持原值**（此时 `ensureMemberSession` 已回退到进程目录并留痕，
 * 不是"猜一个"，也不是"清空"）。
 */
export function memberBaseWorkDir(parentWorkDir: string | null | undefined, current: string | null | undefined): string {
  const base = String(parentWorkDir ?? '').trim()
  return base || String(current ?? '')
}
