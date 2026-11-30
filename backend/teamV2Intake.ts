import { createHash } from 'node:crypto'

/** ★1124（老板拍板）：需求单的**可执行判据**。
 *  设计原则：用户不写命令、不填表 —— 判据由主 agent 从用户原话里推，写进需求单；
 *  交付后由后端（`teamV2Verifier`）自动跑，硬结果说话。没有判据 ⇒ 不自动过（如实记 needs-human）。
 *
 *  三种判据（可同时给）：
 *   · `files`   ：交付后这些文件必须存在于 attempt 工作区；可带 `contains` 做内容片段校验
 *   · `command` ：在 attempt 工作区执行的检查命令，**退出码 0 = 通过**
 *   · `ui`      ：**界面判据** —— 后端自己打开页面核对：console 无报错、页面无横向溢出、关键元素/文案在位，
 *                 并可落一张截图当证据。老板 1129 拍板："界面好不好看由 AI 判断并交付，
 *                 至少要看代码、通过截图审核排版是否乱/报错；正常就直接通过，用户嫌不好看会再开工单。"
 * 刻意不支持"正则/脚本"这类自由发挥的东西：判据必须人能读懂、机器能复现。 */
export type TeamV2UiCheck = {
  /** 要打开的页面（http/https，如 dev 前端 http://127.0.0.1:5174/）。本地文件不走这条（那是预览面板的事）。 */
  url: string
  /** 等这个选择器出现再开始检查（不给就等页面 load 完）。 */
  ready?: string
  /** console 里出现报错就不算过（默认开）。 */
  noConsoleError?: boolean
  /** 页面横向溢出（内容比视口宽）就不算过（默认开）。 */
  noOverflow?: boolean
  /** 关键元素检查：存在 / 可见 / 文案包含。 */
  expect?: Array<{ selector: string; text?: string; visible?: boolean }>
  /** 截图落盘路径（相对 attempt 工作区）—— 纯证据，随交付回到项目根给人看，不参与判定。 */
  shot?: string
}

export type TeamV2Verify = {
  files?: Array<{ path: string; contains?: string }>
  command?: string
  ui?: TeamV2UiCheck
  timeoutMs?: number
}

const VERIFY_REL = /^(?!\/)(?!.*\.\.)[^\u0000]{1,300}$/

/** 规范化 + 校验判据；返回 null = 这张单没有可执行判据（不是错误）。 */
export function normalizeTeamV2Verify(input: unknown): TeamV2Verify | null {
  if (input === undefined || input === null) return null
  if (typeof input !== 'object') throw new Error('V2 verify must be an object')
  const raw = input as { files?: unknown; command?: unknown; timeoutMs?: unknown }
  const out: TeamV2Verify = {}
  if (raw.files !== undefined) {
    if (!Array.isArray(raw.files) || raw.files.length > 20) throw new Error('V2 verify.files must be an array of 1–20 entries')
    out.files = raw.files.map((entry: any) => {
      const p = typeof entry?.path === 'string' ? entry.path.trim().replace(/\\/g, '/') : ''
      if (!p || !VERIFY_REL.test(p)) throw new Error('V2 verify.files[].path must be a relative path inside the attempt workspace')
      const contains = entry?.contains === undefined ? undefined : String(entry.contains)
      if (contains !== undefined && (!contains.trim() || contains.length > 500)) throw new Error('V2 verify.files[].contains must be 1–500 chars')
      return contains === undefined ? { path: p } : { path: p, contains }
    })
  }
  if (raw.command !== undefined) {
    const cmd = String(raw.command).trim()
    if (!cmd || cmd.length > 2000) throw new Error('V2 verify.command must be 1–2000 chars')
    out.command = cmd
  }
  /* ★1129：界面判据（老板拍板"界面由 AI 判断并交付"）。只收 **http(s) 地址** ——
     本地 HTML 走预览通道（wb_preview_file），不是浏览器；这条边界写死，别让判据变成"什么都能打开"。 */
  if (raw.ui !== undefined) {
    const u = raw.ui as any
    const url = typeof u?.url === 'string' ? u.url.trim() : ''
    if (!/^https?:\/\//i.test(url) || url.length > 500) throw new Error('V2 verify.ui.url must be an http(s) URL')
    const ui: TeamV2UiCheck = { url }
    if (u.ready !== undefined) {
      const ready = String(u.ready).trim()
      if (!ready || ready.length > 300) throw new Error('V2 verify.ui.ready must be 1–300 chars')
      ui.ready = ready
    }
    if (u.noConsoleError !== undefined) ui.noConsoleError = !!u.noConsoleError
    if (u.noOverflow !== undefined) ui.noOverflow = !!u.noOverflow
    if (u.shot !== undefined) {
      const shot = String(u.shot).trim().replace(/\\/g, '/')
      if (!shot || !VERIFY_REL.test(shot)) throw new Error('V2 verify.ui.shot must be a relative path inside the attempt workspace')
      ui.shot = shot
    }
    if (u.expect !== undefined) {
      if (!Array.isArray(u.expect) || u.expect.length === 0 || u.expect.length > 10) throw new Error('V2 verify.ui.expect must be an array of 1–10 entries')
      ui.expect = u.expect.map((entry: any) => {
        const selector = typeof entry?.selector === 'string' ? entry.selector.trim() : ''
        if (!selector || selector.length > 300) throw new Error('V2 verify.ui.expect[].selector must be 1–300 chars')
        const one: { selector: string; text?: string; visible?: boolean } = { selector }
        if (entry?.text !== undefined) {
          const text = String(entry.text)
          if (!text.trim() || text.length > 200) throw new Error('V2 verify.ui.expect[].text must be 1–200 chars')
          one.text = text
        }
        if (entry?.visible !== undefined) one.visible = !!entry.visible
        return one
      })
    }
    out.ui = ui
  }
  if (raw.timeoutMs !== undefined) {
    const ms = Number(raw.timeoutMs)
    if (!Number.isInteger(ms) || ms < 1000 || ms > 600000) throw new Error('V2 verify.timeoutMs must be 1000–600000')
    out.timeoutMs = ms
  }
  if (!out.files?.length && !out.command && !out.ui) throw new Error('V2 verify needs at least one of files / command / ui')
  return out
}

/** 一张需求单的**内容校验**（引文/标题/判据/来源定位）—— 派工与草稿共用这一份，不许复制。 */
function normalizeTask(
  task: { quote: string; title: string; acceptance: string; verify?: unknown; needsVisualCheck?: boolean },
  sources: ReadonlyArray<{ id: string; text: string }>,
) {
  if (!task || typeof task.quote !== 'string' || !task.quote.trim() || task.quote.length > 2000) throw new Error('V2 requires a verbatim quote')
  /* ★1124b（老板：「该引用问题而不是去做吧这种废话」）：这里只拦**确定性的坏值** ——
     剥掉 [[图片:N]] / [[文件:…]] 占位与空白后什么都不剩，说明这段引文里没有任何可读的原文内容
     （典型：整条消息只有一张图，AI 把占位符当原话抄了）。
     不按字数门槛判"像不像废话"：「复制按钮失效」6 个字是合格原话，「让你的成员」5 个字是废话 ——
     字数分不开这两者。那属于语义判断，只由出单方按字段说明负责，后端不猜。 */
  if (!task.quote.replace(/\[\[(?:图片|文件):[^\]]*\]\]/g, '').replace(/\s+/g, '')) {
    throw new Error('V2 quote has no readable text once image/file markers are stripped; quote the user sentence that describes the requirement itself')
  }
  if (typeof task.title !== 'string' || !task.title.trim() || task.title.length > 240) throw new Error('V2 requires a task title')
  const matches = sources.filter(source => source.text.includes(task.quote))
  if (matches.length !== 1) throw new Error('V2 quote must identify exactly one user message; choose a longer verbatim quote if ambiguous')
  const title = task.title.trim()
  const partKey = 'task:' + createHash('sha256').update(title).digest('hex')
  const verify = normalizeTeamV2Verify(task.verify)
  /* ★1128d（找茬 2.1）：`after` / `dependsOn` 是**派单协议的一部分**，必须在 intake 这一跳就保住。
     上一次事故就是这里把它们丢了（返回固定字段 + 不 spread task），然后在 server 调用点又补了一遍 ——
     那不是修，是补丁：接口仍然会丢，别的调用方（草稿开工）照样踩。
     这里按"声明了才带、没声明就不带"透传，不做任何默认值。 */
  return {
    messageId: matches[0].id, partKey, title, quote: task.quote, acceptance: task.acceptance,
    ...(typeof (task as any).after === 'number' ? { after: (task as any).after } : {}),
    ...(typeof (task as any).dependsOn === 'number' ? { dependsOn: (task as any).dependsOn } : {}),
    ...(task.needsVisualCheck === true ? { needsVisualCheck: true } : {}),
    ...(verify ? { verify } : {}),
  }
}

/** A source is evidence, not the identity of a work item. Different work items may cite the same text. */
export function resolveTeamV2Intake(
  sources: ReadonlyArray<{ id: string; text: string }>,
  tasks: ReadonlyArray<{ quote: string; title: string; acceptance: string; memberId: string; verify?: unknown; needsVisualCheck?: boolean }>,
  memberIds: ReadonlySet<string>,
) {
  /* ★1124（老板拍板）：一次派工的上限跟着**该对话团队的成员数**走（工具 schema 里已按成员数限死）；
     这里只留一个结构性防滥用上限 —— 未来团队扩到 100+ 人也不用改这行。 */
  if (!Array.isArray(tasks) || tasks.length < 1 || tasks.length > 100) throw new Error('V2 requires 1–100 tasks')
  return tasks.map(task => {
    if (!memberIds.has(task.memberId)) throw new Error('V2 assignee is not in the team')
    return { ...normalizeTask(task, sources), memberId: task.memberId }
  })
}

/** ★1128（施工单 08）：**草稿** = 与派工同一套内容校验，只是不要求 assignee —— 谁做在开工时才定。
 *  刻意不返回 memberId（`request` 表也没有这一列：谁做是 start 那一刻的事实，不是需求的属性）。 */
export function resolveTeamV2Drafts(
  sources: ReadonlyArray<{ id: string; text: string }>,
  tasks: ReadonlyArray<{ quote: string; title: string; acceptance: string; verify?: unknown; needsVisualCheck?: boolean }>,
) {
  if (!Array.isArray(tasks) || tasks.length < 1 || tasks.length > 100) throw new Error('V2 requires 1–100 tasks')
  return tasks.map(task => normalizeTask(task, sources))
}
