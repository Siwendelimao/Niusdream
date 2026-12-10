/**
 * ★1209 机器人「心情」（每台机器人一份，只在 IM 通道生效）
 *
 * 为什么要它：同一个模型，"有此刻情绪"和"没有"的输出差一个档 —— 不是提示词技巧能补的，
 * 是模型有没有状态输入的区别。参考 dsh-feiyu-mood 的做法：每轮聊完让模型判一次
 * 「这一轮心情往哪走」，写回数值，下一轮以一句状态注入（不是一条规则）。
 *
 * 隔离：**每台机器人一个文件**（Nis 一份、牢大一份、微信一份），互不共享；PC 本体对话完全不碰。
 * 存储：<DATA_ROOT>/channels/moods/<channel>-<botId>.json → { version, config, state }
 *
 * 三档注入（对应 feiyu-mood 的三选一）：
 *   off     不告诉它（只看不管，数值照常记）
 *   value   只说心情（"此刻心情 68/100"）
 *   reason  说它刚才那件事（默认，"刚才心里那一下：被夸了有点高兴"）—— 最不像被安排
 *
 * ⚠️ 只有「单一心情值 + 一句理由」，**不做七根情绪**：feiyu-mood 的七情绪清单我没拿到，
 *    不猜、不编（编出来的维度没法验证对错，只会变成噪音）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { DATA_ROOT } from './paths.ts'

export type MoodInject = 'off' | 'value' | 'reason'

export interface MoodConfig {
  /** 总开关（关掉 = 不判断、不改数值、不花钱） */
  enabled: boolean
  /** 基线：没情绪时回落到多少（0-100） */
  baseline: number
  /** 下限：最低能掉到多少（0 = 不设底线） */
  floor: number
  /** 可信度门槛：判断模型自己标的分低于它 → 只记后台，不进它的嘴 */
  minConfidence: number
  /** 注入档 */
  inject: MoodInject
}

export interface MoodState {
  /** 当前心情 0-100 */
  mood: number
  /** 最近一次变化（可负） */
  delta: number
  /** 最近一次变化的理由（一句人话；reason 档会带给它） */
  reason: string
  /** 最近一次判断的可信度 0-100 */
  confidence: number
  /** 最近一次判断时间 */
  at: number
}

interface StoreShape {
  version: number
  config: MoodConfig
  state: MoodState
}

const DEFAULT_CONFIG: MoodConfig = {
  enabled: true,
  baseline: 70,
  floor: 30,
  minConfidence: 60,
  inject: 'reason',
}

const MAX_REASON = 60
const cache = new Map<string, StoreShape>()

function botKey(channel: string, botId: string): string {
  const c = String(channel || '').replace(/[^a-z0-9_-]/gi, '')
  const b = String(botId || '').replace(/[^a-z0-9_-]/gi, '')
  if (!c || !b) throw new Error('心情需要 channel 与 botId')
  return `${c}-${b}`
}

function fileOf(channel: string, botId: string): string {
  return path.join(DATA_ROOT, 'channels', 'moods', `${botKey(channel, botId)}.json`)
}

/** 心情值的五档标签（只用于展示与注入，不参与计算） */
export function moodLabel(mood: number): string {
  const m = clamp(mood, 0, 100)
  if (m <= 20) return '很糟'
  if (m <= 40) return '有点低落'
  if (m <= 60) return '一般'
  if (m <= 80) return '还不错'
  return '很好'
}

function clamp(n: number, lo: number, hi: number): number {
  const v = Number.isFinite(n) ? n : lo
  return Math.min(hi, Math.max(lo, Math.round(v)))
}

function normConfig(v: any): MoodConfig {
  const c = v && typeof v === 'object' ? v : {}
  const inject = c.inject === 'off' || c.inject === 'value' || c.inject === 'reason' ? c.inject : DEFAULT_CONFIG.inject
  return {
    enabled: typeof c.enabled === 'boolean' ? c.enabled : DEFAULT_CONFIG.enabled,
    baseline: clamp(typeof c.baseline === 'number' ? c.baseline : DEFAULT_CONFIG.baseline, 0, 100),
    floor: clamp(typeof c.floor === 'number' ? c.floor : DEFAULT_CONFIG.floor, 0, 100),
    minConfidence: clamp(typeof c.minConfidence === 'number' ? c.minConfidence : DEFAULT_CONFIG.minConfidence, 0, 100),
    inject,
  }
}

function load(channel: string, botId: string): StoreShape {
  const k = botKey(channel, botId)
  const hit = cache.get(k)
  if (hit) return hit
  const file = fileOf(channel, botId)
  let shape: StoreShape = {
    version: 1,
    config: { ...DEFAULT_CONFIG },
    state: { mood: DEFAULT_CONFIG.baseline, delta: 0, reason: '', confidence: 0, at: 0 },
  }
  try {
    if (fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf-8'))
      shape = {
        version: Number(raw?.version) || 1,
        config: normConfig(raw?.config),
        state: {
          mood: clamp(Number(raw?.state?.mood ?? DEFAULT_CONFIG.baseline), 0, 100),
          delta: Number(raw?.state?.delta) || 0,
          reason: String(raw?.state?.reason || '').slice(0, MAX_REASON),
          confidence: clamp(Number(raw?.state?.confidence) || 0, 0, 100),
          at: Number(raw?.state?.at) || 0,
        },
      }
    }
  } catch {
    // 读坏了**不静默清空**（那等于把用户调好的心情弄丢），抛给调用方显示出来
    throw new Error(`心情文件读取失败：${file}`)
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

/* ── 对外：读 ─────────────────────────────────────────────── */

export function getMoodConfig(channel: string, botId: string): MoodConfig {
  return { ...load(channel, botId).config }
}

export function getMoodState(channel: string, botId: string): MoodState {
  return { ...load(channel, botId).state }
}

/** 改配置（只传要改的字段；数值越界自动夹取） */
export function setMoodConfig(channel: string, botId: string, patch: Partial<MoodConfig>): MoodConfig {
  const shape = load(channel, botId)
  const next = normConfig({ ...shape.config, ...patch })
  shape.config = next
  // 基线调了但当前值还是老的基线（从没判断过）→ 跟着基线走，避免"设了 80 却一直显示 70"
  if (!shape.state.at) shape.state.mood = next.baseline
  persist(channel, botId, shape)
  return { ...next }
}

/** 重置：回到基线、清掉理由与时间线 */
export function resetMood(channel: string, botId: string): MoodState {
  const shape = load(channel, botId)
  shape.state = { mood: shape.config.baseline, delta: 0, reason: '', confidence: 0, at: 0 }
  persist(channel, botId, shape)
  return { ...shape.state }
}

/**
 * 应用一次判断结果。
 * @param v.delta 心情涨跌（-100~100，按 5 的倍数更自然，但不强制）
 * @param v.reason 一句理由（人话，≤60 字）
 * @param v.confidence 判断模型自评的把握（0-100）
 * @returns 更新后的状态 + 这次是否真的"进它的嘴"（可信度不足就不进）
 */
export function applyMoodJudge(
  channel: string, botId: string,
  v: { delta: number; reason: string; confidence: number },
): { state: MoodState; spoken: boolean } {
  const shape = load(channel, botId)
  const cfg = shape.config
  if (!cfg.enabled) return { state: { ...shape.state }, spoken: false }
  const delta = clamp(v.delta, -60, 60)
  const prev = shape.state.mood
  let next = clamp(prev + delta, cfg.floor > 0 ? cfg.floor : 0, 100)
  // 没有变化（已在下限）时，慢慢朝基线回稳（像人：气会自己消）
  if (Math.abs(next - prev) < 1) {
    const drift = Math.sign(cfg.baseline - next) * Math.min(3, Math.abs(cfg.baseline - next))
    next = clamp(next + drift, cfg.floor > 0 ? cfg.floor : 0, 100)
  }
  const confidence = clamp(v.confidence, 0, 100)
  const spoken = confidence >= cfg.minConfidence
  shape.state = {
    mood: next,
    delta: next - prev,
    reason: spoken ? String(v.reason || '').slice(0, MAX_REASON) : String(v.reason || '').slice(0, MAX_REASON),
    confidence,
    at: Date.now(),
  }
  persist(channel, botId, shape)
  return { state: { ...shape.state }, spoken }
}

/**
 * 给提示词的那一行（IM 会话专用；PC 会话永远不调它）。
 * @param spokenOnly true = 上一次判断可信度不足，就不说"刚才那一下"
 */
export function moodPromptLine(channel: string, botId: string): string {
  const shape = load(channel, botId)
  const cfg = shape.config
  if (!cfg.enabled || cfg.inject === 'off') return ''
  const st = shape.state
  const base = `你此刻心情：${st.mood}/100（${moodLabel(st.mood)}）`
  /**
   * ★1209 心情要**影响行为**，不能只报个数字 —— 否则模型只会"说心情"，不会"显心情"。
   * 这里给一句倾向（话多话少、发不发表情），实测比单纯数值更容易带出语气差别。
   */
  const behavior = st.mood >= 80
    ? '（心情好：话可以多一点，愿意接梗、愿意发个表情）'
    : st.mood <= 35
      ? '（心情低：话少一点、语气淡一点，不想说话就别硬找话，也别发表情）'
      : ''
  if (cfg.inject === 'value') return base + (behavior ? `。${behavior}` : '。')
  const spoken = st.confidence >= cfg.minConfidence && st.reason
  if (!spoken) return base + (behavior ? `。${behavior}` : '。')
  return `${base}。刚才心里那一下：${st.reason}。${behavior}`
}

/** 心情判定的系统提示词（把规则写在一处，server 只负责调模型与解析） */
export const MOOD_JUDGE_SYS = [
  '你是「心情判定器」。看下面这一轮对话，判断它此刻的心情往哪走。',
  '只输出一行 JSON，不要解释、不要代码块：',
  '{"delta":<整数>, "reason":"<不超过25字的一句人话>", "confidence":<0-100>}',
  '规则：',
  '- delta 范围 -30..30。被夸/聊得开心/开玩笑 +3~+15；被骂/被无视/被敷衍 -3~-15；平常闲聊 -2~+2。',
  '- reason 用**它自己心里话**的口吻写（"被夸了有点高兴"、"这句有点敷衍"），不要写成旁白。',
  '- confidence 是你对这次判断有多大把握（对话信息太少就给低分，比如 30）。',
  '- 只根据这一轮对话判断，不要脑补前情。',
].join('\n')

/** 解析判定器的输出（宽松取 JSON；失败返回 null 由调用方跳过这一轮） */
export function parseMoodJudge(text: string): { delta: number; reason: string; confidence: number } | null {
  const raw = String(text || '')
  const m = /\{[\s\S]*\}/.exec(raw)
  if (!m) return null
  try {
    const j = JSON.parse(m[0])
    const delta = Number(j?.delta)
    if (!Number.isFinite(delta)) return null
    return {
      delta: clamp(delta, -60, 60),
      reason: String(j?.reason || '').slice(0, MAX_REASON),
      confidence: clamp(Number(j?.confidence) || 0, 0, 100),
    }
  } catch {
    return null
  }
}
