/**
 * ★1209 陪伴记忆（IM 机器人专用，与项目记忆库**完全隔离**）
 *
 * 为什么另起一套（老板 1209 拍板）：
 *   项目记忆要的是「别犯同样的错、这个方案定过没」——按分类+教训；
 *   机器人要的是「跟这个人聊过什么、他喜欢什么」——按时间和人。
 *   混在一起，项目教训会污染群聊，群里的梗会污染项目判断。
 *   ⇒ 独立存储、独立注入器，**现有记忆库一行不改**。
 *
 * 分份粒度：**机器人 × 对话对象**（群 A 一份、私聊一份；两台机器人的群 A 各一份，互不相干）。
 * 存储：<DATA_ROOT>/channels/companion-memory/<channel>-<botId>.json
 *   { version, peers: { [peerId]: { facts: Fact[], day: 'YYYY-MM-DD', dayCount: n } } }
 *
 * 四道闸（防"群里有人逗她狂写"把上下文撑爆）：
 *   ① 写入门槛 —— 提示词层面约束（只记稳定事实/对方明确要求），模块不判断语义；
 *   ② 每日配额 —— 每个对话对象每天最多 3 条；
 *   ③ 去重 —— 归一化后互相包含的不重复记（只更新旧的）；
 *   ④ 上限与淡忘 —— 每人最多 50 条，满了淘汰「最久没被用到」的；注入一次最多 5 条 / 300 字。
 *
 * ⚠️ 注入不带"情绪色彩/亲密度"这些算不出来的东西 —— 只给事实原句，让模型自己判断怎么用。
 */
import fs from 'node:fs'
import path from 'node:path'
import { DATA_ROOT } from './paths.ts'

export interface CompanionFact {
  id: string
  /** 一句话（≤60 字），以「他/她/对方」或事实本身开头 */
  text: string
  at: number
  source: 'agent' | 'user'
  /** 最近一次被注入的时间（淘汰时优先扔最久没用的） */
  usedAt?: number
  usedCount?: number
}

interface PeerBox {
  facts: CompanionFact[]
  /** 最近一次写入的日期（YYYY-MM-DD），用于每日配额 */
  day: string
  dayCount: number
}

interface StoreShape {
  version: number
  peers: Record<string, PeerBox>
}

/** 每人上限 */
const MAX_PER_PEER = 50
/** 每人每天最多写几条 */
const DAY_QUOTA = 3
/** 单条最长 */
const MAX_TEXT = 60
/** 注入：最多几条、总共多少字 */
const INJECT_MAX_ITEMS = 5
const INJECT_MAX_CHARS = 300
/** 最多记多少个对端（防极端场景文件无限增长） */
const MAX_PEERS = 200

const cache = new Map<string, StoreShape>()

function botKey(channel: string, botId: string): string {
  const c = String(channel || '').replace(/[^a-z0-9_-]/gi, '')
  const b = String(botId || '').replace(/[^a-z0-9_-]/gi, '')
  if (!c || !b) throw new Error('陪伴记忆需要 channel 与 botId')
  return `${c}-${b}`
}

function fileOf(channel: string, botId: string): string {
  return path.join(DATA_ROOT, 'channels', 'companion-memory', `${botKey(channel, botId)}.json`)
}

function today(): string {
  return new Date().toISOString().slice(0, 10)
}

/** 归一化：去掉标点空白，用来判"是不是同一件事" */
function norm(s: string): string {
  return String(s || '').replace(/[\s，。！？、,.!?；;：:"'""''（）()【】[\]~～…—-]/g, '').toLowerCase()
}

function newId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 5)
}

function load(channel: string, botId: string): StoreShape {
  const k = botKey(channel, botId)
  const hit = cache.get(k)
  if (hit) return hit
  const file = fileOf(channel, botId)
  let shape: StoreShape = { version: 1, peers: {} }
  try {
    if (fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf-8'))
      const peers: Record<string, PeerBox> = {}
      const src = raw && typeof raw.peers === 'object' && raw.peers ? raw.peers : {}
      for (const [pid, box] of Object.entries<any>(src)) {
        const facts: CompanionFact[] = Array.isArray(box?.facts)
          ? box.facts
            .map((f: any) => ({
              id: String(f?.id || newId()),
              text: String(f?.text || '').slice(0, MAX_TEXT),
              at: Number(f?.at) || 0,
              source: f?.source === 'user' ? 'user' : 'agent',
              usedAt: Number(f?.usedAt) || undefined,
              usedCount: Number(f?.usedCount) || 0,
            }))
            .filter((f: CompanionFact) => f.text)
            .slice(-MAX_PER_PEER)
          : []
        peers[pid] = {
          facts,
          day: String(box?.day || ''),
          dayCount: Number(box?.dayCount) || 0,
        }
      }
      shape = { version: 1, peers }
    }
  } catch {
    // 读坏了不静默清空（等于把用户记的事弄丢），抛出去让界面显示
    throw new Error(`陪伴记忆文件读取失败：${file}`)
  }
  cache.set(k, shape)
  return shape
}

function persist(channel: string, botId: string, shape: StoreShape): void {
  const file = fileOf(channel, botId)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(shape, null, 1), 'utf-8')
  cache.set(botKey(channel, botId), shape)
}

function boxOf(shape: StoreShape, peerId: string): PeerBox {
  const k = String(peerId || '')
  if (!shape.peers[k]) shape.peers[k] = { facts: [], day: '', dayCount: 0 }
  return shape.peers[k]
}

/**
 * 记一条。
 * @returns ok=false 时 reason 说明为什么没记（配额满/重复/空），调用方可以如实告诉用户
 */
export function addCompanionFact(
  channel: string, botId: string, peerId: string,
  text: string, source: 'agent' | 'user' = 'agent',
): { ok: boolean; reason?: string; fact?: CompanionFact } {
  const t = String(text || '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT)
  if (!t) return { ok: false, reason: '内容为空' }
  const shape = load(channel, botId)
  // 对端数量上限（只拦"新开一份"，已有对端照常写）
  if (!shape.peers[String(peerId)] && Object.keys(shape.peers).length >= MAX_PEERS) {
    return { ok: false, reason: `最多记 ${MAX_PEERS} 个对话对象，先删一些` }
  }
  const box = boxOf(shape, peerId)

  // ③ 去重：归一化后互相包含 → 视为同一件事（更新老的，不新增）
  const n = norm(t)
  const dup = box.facts.find((f) => {
    const fn = norm(f.text)
    return fn === n || (n.length >= 4 && fn.includes(n)) || (fn.length >= 4 && n.includes(fn))
  })
  if (dup) {
    dup.usedAt = Date.now()
    persist(channel, botId, shape)
    return { ok: true, reason: '已有相似记录，未重复添加', fact: { ...dup } }
  }

  // ② 每日配额（source='user' 是用户手动加的，不占 AI 配额）
  const d = today()
  if (box.day !== d) { box.day = d; box.dayCount = 0 }
  if (source === 'agent' && box.dayCount >= DAY_QUOTA) {
    return { ok: false, reason: `今天已经记了 ${DAY_QUOTA} 条（每天上限 ${DAY_QUOTA} 条）` }
  }

  // ④ 容量上限：满了淘汰"最久没被用过"的那条
  if (box.facts.length >= MAX_PER_PEER) {
    let oldestIdx = 0
    let oldest = Infinity
    box.facts.forEach((f, i) => {
      const score = f.usedAt || f.at || 0
      if (score < oldest) { oldest = score; oldestIdx = i }
    })
    box.facts.splice(oldestIdx, 1)
  }

  const fact: CompanionFact = { id: newId(), text: t, at: Date.now(), source, usedCount: 0 }
  box.facts.push(fact)
  if (source === 'agent') box.dayCount += 1
  persist(channel, botId, shape)
  return { ok: true, fact: { ...fact } }
}

/** 列一个人/一个群的全部记忆（新的在前） */
export function listCompanionFacts(channel: string, botId: string, peerId: string): CompanionFact[] {
  const box = load(channel, botId).peers[String(peerId || '')]
  if (!box) return []
  return [...box.facts].sort((a, b) => (b.at || 0) - (a.at || 0))
}

/** 删除一条 */
export function removeCompanionFact(channel: string, botId: string, peerId: string, id: string): boolean {
  const shape = load(channel, botId)
  const box = shape.peers[String(peerId || '')]
  if (!box) return false
  const idx = box.facts.findIndex((f) => f.id === String(id))
  if (idx < 0) return false
  box.facts.splice(idx, 1)
  persist(channel, botId, shape)
  return true
}

/** 列这台机器人记了哪些对话对象（给界面做列表用） */
export function listCompanionPeers(channel: string, botId: string): Array<{ peerId: string; count: number }> {
  const shape = load(channel, botId)
  return Object.entries(shape.peers)
    .map(([peerId, box]) => ({ peerId, count: box.facts.length }))
    .filter((x) => x.count > 0)
    .sort((a, b) => b.count - a.count)
}

/**
 * 注入用的那一段（IM 会话专用）。
 * 取法：新的优先，但"最近被用到过的"往后排（避免每次都是同几条），最多 5 条 / 300 字。
 * 侧记一笔 usedAt（淘汰时这就是"有没有用"的依据）。
 */
export function companionPromptBlock(channel: string, botId: string, peerId: string): string {
  const shape = load(channel, botId)
  const box = shape.peers[String(peerId || '')]
  if (!box || !box.facts.length) return ''
  const sorted = [...box.facts].sort((a, b) => {
    const au = a.usedAt || 0
    const bu = b.usedAt || 0
    if (au !== bu) return au - bu            // 久没用的优先（让它想起来）
    return (b.at || 0) - (a.at || 0)         // 同等情况新的优先
  })
  const picked: CompanionFact[] = []
  let chars = 0
  for (const f of sorted) {
    if (picked.length >= INJECT_MAX_ITEMS) break
    if (chars + f.text.length > INJECT_MAX_CHARS) break
    picked.push(f)
    chars += f.text.length
  }
  if (!picked.length) return ''
  // 记一次"被想起"（不阻塞；写失败只影响淘汰顺序）
  try {
    const now = Date.now()
    for (const f of picked) {
      const live = box.facts.find((x) => x.id === f.id)
      if (live) { live.usedAt = now; live.usedCount = (live.usedCount || 0) + 1 }
    }
    persist(channel, botId, shape)
  } catch { /* 记账失败不影响本轮注入 */ }
  return picked.map((f) => `- ${f.text}`).join('\n')
}

/** 解析 AI 回复里的 `[[记住:一句]]`（可多条）；返回剥掉标记的正文 + 要记的条目 */
export function takeRememberMarkers(text: string): { text: string; items: string[] } {
  if (!text || !text.includes('[[')) return { text, items: [] }
  const items: string[] = []
  const clean = text.replace(/\[\[\s*记住\s*[:：]\s*([^\]\n]{1,80})\]\]/g, (_m, body: string) => {
    const t = String(body || '').trim()
    if (t) items.push(t)
    return ''
  })
  return { text: clean.replace(/[ \t]{2,}/g, ' ').trim(), items }
}
