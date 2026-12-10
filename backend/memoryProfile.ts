/**
 * memoryProfile.ts —— 用户画像（USER.md，只有这一份）
 *
 * 【★1208 老板拍板：项目记忆（MEMORY.md）整块删除，不再有第二份】
 *   项目级的长期知识早就有承载：工作区根的 NIS-notes.md（project_note 维护，实测 21 天 874 次调用，
 *   比 memory 工具还活跃）。原来又多一份 MEMORY.md（≤2200 字）装「环境 + 铁律」，后果是
 *   **不同项目的事实挤同一份文件** —— 实测：DominoVow 的卡号格式/印厂包路径混进 NIS 对话的注入块，
 *   占掉 47% 上限，跟当前话题毫无关系。
 *   ⇒ 一个"项目记忆"只能有一个载体：项目纪律进 <工作区>/AGENT.md，项目知识进 NIS-notes.md。
 *     这台机器的事实（Node 路径、git 路径）本来就写在各项目 AGENT.md 里，不需要全局再存一遍。
 *
 * 【画像的三条硬规矩（抄自 Hermes，别改）】
 *   ① 硬上限，超了就报错，绝不自动压缩 —— 逼 AI 自己合并取舍，这是"不变成垃圾堆"的唯一保障；
 *   ② 内容少而稳 ⇒ 完美的缓存前缀（写完一直命中，几乎不花钱），所以敢每轮注入；
 *   ③ 写入即时落盘（下一轮生效）。
 *
 * 【★1208 老板拍板：画像条目必须「能自己看、能自己执行」】
 *   旧条目写的是叙述（「偏好白话、简洁」），AI 读完**无法自检** —— 多长算简洁？什么叫白话？
 *   实测代价：21 天里 profile/user 只写了 3 次，而且写完照样堆术语（老板当场点出）。
 *   ⇒ 分组固定为「说话方式 / 该做的 / 不许做 / 背景」，每条都要写成**能判定的短句**
 *     （例：不许写「偏好简洁」，要写「默认不超过 15 行」）。
 *   「背景」只作理解资料，不参与判定。
 */
import fs from 'node:fs'
import path from 'node:path'
import { DATA_ROOT } from './paths.ts'

/** 硬上限（字符）。★1208：1400 → 600 —— 只留能执行的，叙述性的全清掉。 */
export const PROFILE_LIMIT = 600
export const PROFILE_FILE = 'USER.md'
export const PROFILE_TITLE = '用户画像'
/** 固定分组：前三组是**可判定**的约束，背景只作理解。AI 不许自建分组（否则又会写成小作文）。 */
export const DEFAULT_SECTIONS: string[] = ['说话方式', '该做的', '不许做', '背景']

export function profileDir(): string { return path.join(DATA_ROOT, 'memories') }
export function profilePath(): string { return path.join(profileDir(), PROFILE_FILE) }
export function profileLimit(): number { return PROFILE_LIMIT }
export function profileTitle(): string { return PROFILE_TITLE }

export interface ProfileDoc {
  file: string
  content: string
  chars: number
  limit: number
  /** 是否已到上限（≥95%）——供注入侧提示"该合并了" */
  nearFull: boolean
}

function ensureDir(): void {
  try { fs.mkdirSync(profileDir(), { recursive: true }) } catch { /* ignore */ }
}

function seed(): string {
  return `# ${PROFILE_TITLE}\n\n` + DEFAULT_SECTIONS.map(s => `## ${s}\n`).join('\n')
}

export function readProfile(): ProfileDoc {
  let content = ''
  try { content = fs.readFileSync(profilePath(), 'utf8') } catch { content = '' }
  if (!content.trim()) content = seed()   // 首次读取给骨架（不落盘，等真有内容再写）
  const chars = content.length
  return { file: PROFILE_FILE, content, chars, limit: PROFILE_LIMIT, nearFull: chars >= PROFILE_LIMIT * 0.95 }
}

export interface WriteResult { ok: boolean; error?: string; chars?: number; limit?: number }

/** 整体覆盖写。**超限直接报错**（学 Hermes：不自动压缩，逼调用方自己合并）。 */
export function writeProfile(content: string): WriteResult {
  const body = String(content ?? '')
  const chars = body.length
  if (chars > PROFILE_LIMIT) {
    return {
      ok: false,
      chars, limit: PROFILE_LIMIT,
      error: `超过上限（${chars}/${PROFILE_LIMIT} 字符）。画像**不会自动压缩**：请先合并或删掉旧条目腾地方，再写这一条。`
        + `\n（当前内容用 memory(action="profile", mode="read") 查看；删/合并用 mode="patch" / mode="remove"。）`,
    }
  }
  ensureDir()
  try { fs.writeFileSync(profilePath(), body, 'utf8') } catch (e: any) {
    return { ok: false, error: '写盘失败：' + String(e?.message || e) }
  }
  return { ok: true, chars, limit: PROFILE_LIMIT }
}

/** 解析成 [{heading, items}]：只认 `## xxx` 与紧跟的 `- item` */
export function parseSections(content: string): Array<{ heading: string; items: string[] }> {
  const out: Array<{ heading: string; items: string[] }> = []
  for (const line of String(content || '').split(/\r?\n/)) {
    const h = line.match(/^##\s+(.+?)\s*$/)
    if (h) { out.push({ heading: h[1].trim(), items: [] }); continue }
    const it = line.match(/^[-*]\s+(.+?)\s*$/)
    if (it && out.length) out[out.length - 1].items.push(it[1].trim())
  }
  return out
}

/** 序列化回 Markdown（保持分组顺序） */
export function serializeSections(sections: Array<{ heading: string; items: string[] }>): string {
  const parts: string[] = [`# ${PROFILE_TITLE}`, '']
  for (const s of sections) {
    parts.push(`## ${s.heading}`)
    for (const it of s.items) parts.push(`- ${it}`)
    parts.push('')
  }
  return parts.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n'
}

export interface EntryResult extends WriteResult { section?: string; action?: string }

/** 往某个分组追加一条（分组不存在则新建）。超限返回 ok:false + 提示合并。 */
export function addEntry(section: string, text: string): EntryResult {
  const sec = String(section || '').trim() || DEFAULT_SECTIONS[0]
  const item = String(text || '').trim()
  if (!item) return { ok: false, error: '内容不能为空' }
  const doc = readProfile()
  const sections = parseSections(doc.content)
  if (!sections.some(s => s.heading === sec)) sections.push({ heading: sec, items: [] })
  const target = sections.find(s => s.heading === sec)!
  /* 同一分组里已有等价的一条 ⇒ 不重复写。
     ★1126 实测踩到：模型会自己补个句号（"先结论后证据" vs "先结论后证据。"），
     精确比较判不出重复 ⇒ 画像里堆同义条目。这里比较时抹掉末尾标点与空白。 */
  const norm = (x: string) => String(x).replace(/[\s。．.；;，,、！!？?]+$/g, '')
  if (target.items.some(it => norm(it) === norm(item))) {
    return { ok: true, action: 'noop-duplicate', section: sec, chars: doc.chars, limit: doc.limit }
  }
  target.items.push(item)
  const r = writeProfile(serializeSections(sections))
  return { ...r, section: sec, action: 'added' }
}

/** 按"包含匹配"替换条目文字（old 命中就整条换成 text）。 */
export function patchEntry(oldText: string, newText: string): EntryResult {
  const oldS = String(oldText || '').trim()
  const newS = String(newText || '').trim()
  if (!oldS || !newS) return { ok: false, error: 'oldText 与 newText 都不能为空' }
  const doc = readProfile()
  const sections = parseSections(doc.content)
  let hit = 0
  for (const s of sections) {
    s.items = s.items.map(it => {
      if (it.includes(oldS)) { hit++; return newS }
      return it
    })
  }
  if (!hit) return { ok: false, error: `没有找到包含「${oldS}」的条目` }
  const r = writeProfile(serializeSections(sections))
  return { ...r, action: `patched:${hit}` }
}

/** 删掉包含 matchText 的条目（包含匹配）。 */
export function removeEntry(matchText: string): EntryResult {
  const m = String(matchText || '').trim()
  if (!m) return { ok: false, error: 'matchText 不能为空' }
  const doc = readProfile()
  const sections = parseSections(doc.content)
  let hit = 0
  for (const s of sections) {
    const kept = s.items.filter(it => { const keep = !it.includes(m); if (!keep) hit++; return keep })
    s.items = kept
  }
  if (!hit) return { ok: false, error: `没有找到包含「${m}」的条目` }
  const r = writeProfile(serializeSections(sections))
  return { ...r, action: `removed:${hit}` }
}

/** 从画像文本里抽出 `→ mem_xxx` 形式的引用（画像条目可以挂一条铁律的 id，注入时 Server 侧展开成摘要）。 */
export function parseProfileLinks(text: string): Array<{ memId: string; raw: string }> {
  const out: Array<{ memId: string; raw: string }> = []
  const re = /(?:→|->|=>)\s*(mem_[0-9a-fA-F]{6,64})/g
  let m: RegExpExecArray | null
  while ((m = re.exec(String(text || '')))) out.push({ memId: m[1], raw: m[0] })
  return out
}

/** 按条展开（对话流「记忆命中」要把画像条目也列出来，老板要能看到） */
export function profileEntries(): Array<{ id: string; section: string; summary: string }> {
  const doc = readProfile()
  const out: Array<{ id: string; section: string; summary: string }> = []
  for (const s of parseSections(doc.content)) {
    s.items.forEach((it, i) => out.push({ id: `user-${i}-${s.heading}`, section: s.heading, summary: `[${s.heading}] ${it}` }))
  }
  return out
}

/** 注入块：分组渲染（空文件返回空串 ⇒ 调用方不注入空块）。
 *  ★1208：块头写清**这是硬约束、发现就写** —— 原来只写"用户明确改口时更新"，实测 21 天只写 3 次。 */
export function buildProfileBlock(): { block: string; chars: number; sections: number; entries: number } {
  const doc = readProfile()
  const sections = parseSections(doc.content).filter(s => s.items.length)
  if (!sections.length) return { block: '', chars: 0, sections: 0, entries: 0 }
  const lines: string[] = ['[用户画像] 每轮注入的硬约束（照做，不是参考）——违反任何一条都算答错；'
    + '本轮若发现新的说话偏好/禁令，当轮就用 memory(action="profile") 写进来，不许只口头答应']
  let entries = 0
  for (const s of sections) {
    lines.push(`· ${s.heading}：` + s.items.join('；'))
    entries += s.items.length
  }
  const block = lines.join('\n')
  return { block, chars: block.length, sections: sections.length, entries }
}
