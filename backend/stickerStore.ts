/**
 * ★1209 表情库（每个机器人一个独立库，不共享）
 *
 * 为什么要有它：AI 在群里只能看见「它刚看过的那张图」，落盘文件本身没有"这是什么表情"的信息。
 * 想让它「偷」群友的表情、以后在合适的时候自己发，就必须有一份带描述的长期库。
 *
 * 存储（按机器人分目录，互不相干）：
 *   <DATA_ROOT>/stickers/<channel>-<botId>/
 *     index.json          { version, items: StickerItem[] }
 *     <sha256>.<ext>      图片本体（内容寻址：同一张图只存一份）
 *
 * 复用 `SessionAssetStore`（便签贴图/会话资产同一套），不另造轮子：
 *   · 内容寻址 ⇒ 删条目时若没有别的条目引用同一 ref，才真正删文件
 *   · ref 严格校验（防路径穿越），交给 SessionAssetStore.resolveRef
 *
 * 描述（desc）来源两条，都不额外调模型：
 *   ① `from='agent'`：AI 在回复里写 `[[存表情:描述]]`，后端把**本轮收到的图**存进来
 *   ② `from='user'`：接入页手动上传时自己填（可留空，留空则标为未描述）
 *   ⚠️ 不给孤立图片做视觉标注：IM 会话提示词明确禁止调工具，且脱离语境写出来的描述不如 AI 当场那句准。
 */
import fs from 'node:fs'
import path from 'node:path'
import { DATA_ROOT } from './paths.ts'
import { SessionAssetStore } from './sessionAssets.ts'

/** 只读路由前缀：/api/sticker-asset/<channel>/<botId>/<ref> */
export const STICKER_ASSET_URL_PREFIX = '/api/sticker-asset/'

/** 单个机器人最多存多少张（防无节制增长） */
const MAX_PER_BOT = 300
/** 单张上限 8MB（表情包通常 <2MB，给 gif 留余量） */
const MAX_BYTES = 8 * 1024 * 1024
/** 描述最长多少字 */
const MAX_DESC = 60

export interface StickerItem {
  /** 库内 id（短，给 AI 引用省 token） */
  id: string
  /** 内容寻址 ref（<sha256>.<ext>） */
  ref: string
  mime: string
  bytes: number
  /** 名称（接入页列表里显示的短名；上传取原文件名，AI 收的用描述首段） */
  name: string
  /** 一句话简介（AI 挑表情靠它；也用于悬停显示；空 = 未描述） */
  desc: string
  /** 来源：agent = AI 自己从群里收的 / user = 接入页上传的 */
  from: 'agent' | 'user'
  /** 来自哪个群/单聊（agent 来源才有） */
  peerId?: string
  at: number
  /** 最近一次被发出去的时间与次数（用于"别老发同一张"） */
  usedAt?: number
  usedCount?: number
}

interface StoreShape {
  version: number
  items: StickerItem[]
}

/** 每个机器人一个 store（懒建 + 缓存，避免每次请求都 new） */
const assetStores = new Map<string, SessionAssetStore>()
const indexCache = new Map<string, StoreShape>()

/** 机器人目录名：把 channel/botId 收敛成安全路径段（botId 形如 bot_xxx，仍做白名单） */
function botKey(channel: string, botId: string): string {
  const c = String(channel || '').replace(/[^a-z0-9_-]/gi, '')
  const b = String(botId || '').replace(/[^a-z0-9_-]/gi, '')
  if (!c || !b) throw new Error('表情库需要 channel 与 botId')
  return `${c}-${b}`
}

function dirOf(channel: string, botId: string): string {
  return path.join(DATA_ROOT, 'stickers', botKey(channel, botId))
}

function storeOf(channel: string, botId: string): SessionAssetStore {
  const k = botKey(channel, botId)
  let s = assetStores.get(k)
  if (!s) {
    const dir = path.join(DATA_ROOT, 'stickers', k)
    fs.mkdirSync(dir, { recursive: true })
    s = new SessionAssetStore(dir)
    assetStores.set(k, s)
  }
  return s
}

function sanitize(v: unknown): StickerItem[] {
  if (!Array.isArray(v)) return []
  const out: StickerItem[] = []
  for (const x of v) {
    const it = x as Partial<StickerItem>
    const ref = String(it?.ref || '')
    const id = String(it?.id || '')
    if (!ref || !id) continue
    out.push({
      id: id.slice(0, 24),
      ref,
      mime: String(it?.mime || 'image/png'),
      bytes: Number(it?.bytes) || 0,
      name: String(it?.name || '').slice(0, 40),
      desc: String(it?.desc || '').slice(0, MAX_DESC),
      from: it?.from === 'user' ? 'user' : 'agent',
      peerId: it?.peerId ? String(it.peerId) : undefined,
      at: Number(it?.at) || 0,
      usedAt: Number(it?.usedAt) || undefined,
      usedCount: Number(it?.usedCount) || 0,
    })
    if (out.length >= MAX_PER_BOT) break
  }
  return out
}

function load(channel: string, botId: string): StoreShape {
  const k = botKey(channel, botId)
  const hit = indexCache.get(k)
  if (hit) return hit
  const file = path.join(dirOf(channel, botId), 'index.json')
  let shape: StoreShape = { version: 1, items: [] }
  try {
    if (fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf-8'))
      shape = { version: Number(raw?.version) || 1, items: sanitize(raw?.items) }
    }
  } catch {
    // 索引损坏：**不静默清空**（那等于把用户的库弄丢），抛给调用方让它显示出来
    throw new Error(`表情库索引读取失败：${file}`)
  }
  indexCache.set(k, shape)
  return shape
}

function persist(channel: string, botId: string, shape: StoreShape): void {
  const dir = dirOf(channel, botId)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify(shape, null, 1), 'utf-8')
  indexCache.set(botKey(channel, botId), shape)
}

/** 短 id：时间戳 36 进制 + 随机，够用且不重复 */
function newId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 5)
}

/** 列表（新的在前） */
export function listStickers(channel: string, botId: string): StickerItem[] {
  return [...load(channel, botId).items].sort((a, b) => (b.at || 0) - (a.at || 0))
}

/**
 * 加一张。dataUrl 必须是 `data:image/...;base64,...`。
 * 去重：同一 ref 已在这个库里 → 不重复存文件，只补描述（并把来源记下来）。
 * @returns 落库后的条目 + 是否新增（false = 库里已有同一张）
 */
export function addSticker(
  channel: string,
  botId: string,
  dataUrl: string,
  opts: { desc?: string; name?: string; from?: 'agent' | 'user'; peerId?: string } = {},
): { item: StickerItem; created: boolean } {
  const raw = String(dataUrl || '').replace(/\s+/g, '')
  const m = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(raw)
  if (!m) throw new Error('图片数据无效（需要 data:image/…;base64,… 形式）')
  const mime = m[1].toLowerCase()
  if (!/^image\/(png|jpeg|jpg|gif|webp)$/.test(mime)) throw new Error(`不支持的图片类型：${mime}（只收 png/jpeg/gif/webp）`)
  const b64 = m[2]
  const bytes = Math.floor(b64.length * 3 / 4)
  if (bytes > MAX_BYTES) throw new Error(`图片太大（约 ${(bytes / 1048576).toFixed(1)}MB，上限 ${MAX_BYTES / 1048576}MB）`)

  const store = storeOf(channel, botId)
  const shape = load(channel, botId)
  const ref = store.save(b64, mime)
  if (!ref) throw new Error('图片写入失败（数据目录不可写？）')

  const exist = shape.items.find((x) => x.ref === ref)
  const desc = String(opts.desc || '').slice(0, MAX_DESC)
  /** 名称：优先用调用方给的（上传=原文件名）；没给就用描述开头，再没有就空着（前端显示「未命名」） */
  const name = (String(opts.name || '').slice(0, 40) || (desc ? desc.slice(0, 20) : '')).trim()
  if (exist) {
    // 同一张图再进来：补描述（空→有）、补名称，不新增条目
    if (desc && !exist.desc) exist.desc = desc
    if (name && !exist.name) exist.name = name
    persist(channel, botId, shape)
    return { item: { ...exist }, created: false }
  }
  if (shape.items.length >= MAX_PER_BOT) {
    throw new Error(`这个机器人的表情库已满（上限 ${MAX_PER_BOT} 张），先在接入页删几张`)
  }
  const item: StickerItem = {
    id: newId(),
    ref,
    mime,
    bytes,
    name,
    desc,
    from: opts.from === 'user' ? 'user' : 'agent',
    peerId: opts.peerId,
    at: Date.now(),
    usedCount: 0,
  }
  shape.items.push(item)
  persist(channel, botId, shape)
  return { item: { ...item }, created: true }
}

/** 改描述（空串 = 清空描述，仍保留条目） */
export function updateStickerDesc(channel: string, botId: string, id: string, desc: string): StickerItem {
  const shape = load(channel, botId)
  const it = shape.items.find((x) => x.id === String(id))
  if (!it) throw new Error(`表情库里没有 id=${id} 的条目`)
  it.desc = String(desc || '').slice(0, MAX_DESC)
  persist(channel, botId, shape)
  return { ...it }
}

/**
 * 删一张。文件只在「没有别的条目引用同一 ref」时才真删（内容寻址可能被多个条目共享；
 * 但同一库内我们已经按 ref 去重 ⇒ 实际就是删它自己）。
 */
export function removeSticker(channel: string, botId: string, id: string): boolean {
  const shape = load(channel, botId)
  const idx = shape.items.findIndex((x) => x.id === String(id))
  if (idx < 0) return false
  const [gone] = shape.items.splice(idx, 1)
  persist(channel, botId, shape)
  if (!shape.items.some((x) => x.ref === gone.ref)) {
    const hit = storeOf(channel, botId).resolveRef(gone.ref)
    if (hit) {
      try { fs.unlinkSync(hit.full) } catch { /* 文件已不在：索引已删，无需再处理 */ }
    }
  }
  return true
}

/** ref → 磁盘文件（HTTP 只读路由用；非法/不存在返回 null） */
export function resolveStickerAsset(channel: string, botId: string, ref: string): { full: string; mime: string } | null {
  try {
    return storeOf(channel, botId).resolveRef(String(ref || ''))
  } catch {
    return null
  }
}

/** 按 ref / id 找条目（发出去时记账用） */
export function findSticker(channel: string, botId: string, key: string): StickerItem | null {
  const shape = load(channel, botId)
  const k = String(key || '')
  return shape.items.find((x) => x.id === k || x.ref === k) || null
}

/** 记一次"发出去"（用于提示词里让 AI 优先换新的） */
export function markStickerUsed(channel: string, botId: string, key: string): void {
  const shape = load(channel, botId)
  const it = shape.items.find((x) => x.id === String(key) || x.ref === String(key))
  if (!it) return
  it.usedAt = Date.now()
  it.usedCount = (it.usedCount || 0) + 1
  persist(channel, botId, shape)
}

/**
 * 给提示词用的清单（只给"能用"的：有描述或刚收进来的都算）。
 * 为什么要限条数：群聊每轮都带一份，全量 300 条会把上下文吃掉。
 * @param limit 最多几条（默认 20）
 */
export function stickerPromptList(channel: string, botId: string, limit = 20): Array<{ id: string; desc: string; ref: string }> {
  const items = listStickers(channel, botId)
  if (!items.length) return []
  // 优先：有描述的、最近用过的往后排（让 AI 换着发）
  const scored = [...items].sort((a, b) => {
    const ad = a.desc ? 1 : 0
    const bd = b.desc ? 1 : 0
    if (ad !== bd) return bd - ad
    return (a.usedAt || 0) - (b.usedAt || 0)
  })
  return scored.slice(0, Math.max(1, Math.min(60, limit))).map((x) => ({ id: x.id, desc: x.desc, ref: x.ref }))
}
