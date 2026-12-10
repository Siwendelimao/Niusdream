/**
 * extTools.ts —— 扩展工具：**命令行（CLI）类的存储与执行**
 *
 * 【★1208 老板拍板：扩展工具分 6 类】
 *   内置能力 / MCP 服务 / **命令行工具** / HTTP 接口 / 数据连接 / 平台操作。
 *   这里先落**命令行**这一类的完整链路（存储 → 执行 → 注册成 AI 可调用的工具）；
 *   HTTP / 数据 / 平台后续复用同一份存储结构，只是"执行动作"不同。
 *
 * 【三条口径（改之前先读）】
 *   ① **存储只有一处**：`<DATA_ROOT>/ext-tools.json`（数组）。没有内存缓存 ——
 *      前端 rpc 写完立刻生效，不需要重启（和 MCP 的 server.json 同一套思路）。
 *   ② **执行复用 runCommand**（与 run_command 完全同一个执行器）：同一套 shell 解析、
 *      超时树杀、进程登记。**不另造一套** —— 否则中文引号、超时孙进程这些坑要重踩一遍。
 *   ③ **一切外部执行都要过审批**：工具注册后由 assessRisk 统一判（这类算高危），
 *      这里不自己做"白名单猜"。
 *
 * ⚠️ 边界：这里只做「AI 主动调用的能力」（AI 办事）。
 *    消息收发 / 群管理属于「渠道接入」（人找 AI），不要往这里塞。
 */
import fs from 'node:fs'
import path from 'node:path'
import { DATA_ROOT } from './paths.ts'

export type ExtKind = 'cli' | 'http' | 'data' | 'platform'

export interface ExtTool {
  /** `ext_` + 8 位短 id，同时是 AI 看到的工具名后缀 */
  id: string
  kind: ExtKind
  /** 展示名（人看的） */
  label: string
  /** AI 看到的工具名（英文，可选）。**中文 label 生成不出可用 slug** ——
   *  实测会退化成 `ext_fc0qn5pp`，AI 看到这种名字不知道是干什么的，所以允许显式指定。 */
  name?: string
  /** 给 AI 的能力说明（决定它什么时候用） */
  description: string
  /** CLI：可执行命令（如 `git`、`ffmpeg`，或带固定前缀的完整命令） */
  command?: string
  /** CLI：参数提示（给 AI 看，如 `<仓库路径> --oneline -n 20`） */
  argsHint?: string
  /** HTTP / 平台：请求地址（可含 {args} 占位，AI 传的参数会替换进去） */
  url?: string
  /** HTTP / 平台：请求方法（默认 GET） */
  method?: 'GET' | 'POST'
  /** 数据连接：SQLite 库文件绝对路径 */
  dbPath?: string
  /** 数据连接：只读查询语句（可含 {args} 占位） */
  sql?: string
  /** 超时毫秒（默认 60s；下载/构建类可调大） */
  timeoutMs?: number
  enabled: boolean
  createdAt: number
}

const STORE = () => path.join(DATA_ROOT, 'ext-tools.json')

/** 读全部（坏文件按空处理并留痕，不让一个坏 JSON 把整页拉黑） */
export function listExtTools(): ExtTool[] {
  try {
    const raw = fs.readFileSync(STORE(), 'utf8')
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) return []
    return arr.filter((x: any) => x && typeof x.id === 'string' && typeof x.label === 'string')
  } catch {
    return []
  }
}

function writeAll(list: ExtTool[]): { ok: boolean; error?: string } {
  try {
    fs.mkdirSync(DATA_ROOT, { recursive: true })
    const tmp = STORE() + '.tmp-' + process.pid
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf8')
    fs.renameSync(tmp, STORE())
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: '写盘失败：' + String(e?.message || e) }
  }
}

export interface ExtAddInput {
  kind?: ExtKind
  label?: string
  /** 英文工具名（可选；不给就从 label 推，中文推不出来就用 id） */
  name?: string
  description?: string
  command?: string
  argsHint?: string
  url?: string
  method?: 'GET' | 'POST'
  dbPath?: string
  sql?: string
  timeoutMs?: number
}

/** 加一个工具。CLI 类必须给 command；名字/说明必须非空（说明是 AI 判断"什么时候用"的唯一依据）。 */
export function addExtTool(input: ExtAddInput): { ok: boolean; tool?: ExtTool; error?: string } {
  const kind = (input.kind || 'cli') as ExtKind
  const label = String(input.label || '').trim()
  const description = String(input.description || '').trim()
  const command = String(input.command || '').trim()
  if (!label) return { ok: false, error: '名称不能为空' }
  if (label.length > 40) return { ok: false, error: '名称太长（≤40 字）' }
  if (!description) return { ok: false, error: '能力说明不能为空 —— AI 靠它判断什么时候该用这个工具' }
  if (kind === 'cli' && !command) return { ok: false, error: '命令行工具必须填要执行的命令' }
  if ((kind === 'http' || kind === 'platform') && !String(input.url || '').trim()) {
    return { ok: false, error: kind === 'http' ? 'HTTP 接口必须填请求地址' : '平台操作必须填接口地址' }
  }
  if (kind === 'data') {
    if (!String(input.dbPath || '').trim()) return { ok: false, error: '数据连接必须填 SQLite 库文件路径' }
    if (!String(input.sql || '').trim()) return { ok: false, error: '数据连接必须填一条查询语句' }
  }
  if (kind === 'cli' && /[\\/](?:node|npx|python|pip)[\s\S]*\s--?\w/.test(command) && command.length > 300) {
    return { ok: false, error: '命令太长（>300 字）：请把它写进一个脚本文件，这里只填调用脚本的那一行' }
  }
  const list = listExtTools()
  if (list.some(t => t.label === label)) return { ok: false, error: `已经有同名的工具「${label}」` }
  const rawName = String(input.name || '').trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '')
  if (rawName && list.some(t => (t.name || toolNameOf(t)).replace(/^ext_/, '') === rawName.replace(/^ext_/, ''))) {
    return { ok: false, error: `工具名「${rawName}」已被占用` }
  }
  const tool: ExtTool = {
    id: 'ext_' + Math.random().toString(36).slice(2, 10),
    kind,
    label,
    ...(rawName ? { name: rawName } : {}),
    description,
    ...(kind === 'cli' ? { command, argsHint: String(input.argsHint || '').trim() || undefined } : {}),
    ...((kind === 'http' || kind === 'platform')
      ? { url: String(input.url || '').trim(), method: (input.method === 'POST' ? 'POST' : 'GET') as 'GET' | 'POST' }
      : {}),
    ...(kind === 'data' ? { dbPath: String(input.dbPath || '').trim(), sql: String(input.sql || '').trim() } : {}),
    timeoutMs: Math.max(1000, Math.min(600000, Number(input.timeoutMs) || 60000)),
    enabled: true,
    createdAt: Date.now(),
  }
  const r = writeAll([...list, tool])
  if (!r.ok) return { ok: false, error: r.error }
  return { ok: true, tool }
}

export function removeExtTool(id: string): { ok: boolean; error?: string } {
  const list = listExtTools()
  const next = list.filter(t => t.id !== id)
  if (next.length === list.length) return { ok: false, error: '没有这个工具' }
  return writeAll(next)
}

export function toggleExtTool(id: string, enabled: boolean): { ok: boolean; error?: string } {
  const list = listExtTools()
  let hit = false
  const next = list.map(t => (t.id === id ? (hit = true, { ...t, enabled: !!enabled }) : t))
  if (!hit) return { ok: false, error: '没有这个工具' }
  return writeAll(next)
}

/** AI 能看到的工具名：优先用显式英文名（`name`），否则从 label 推 slug，推不出来才用 id 尾。
 *  中文 label 推不出 slug（实测退化成 `ext_fc0qn5pp`）⇒ 表单里那格"工具名"是给这种情况用的。 */
export function toolNameOf(t: ExtTool): string {
  const explicit = String(t.name || '').trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '')
  if (explicit) return 'ext_' + explicit.replace(/^ext_/, '').slice(0, 24)
  const slug = t.label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 24)
  return 'ext_' + (slug || t.id.slice(-8))
}
