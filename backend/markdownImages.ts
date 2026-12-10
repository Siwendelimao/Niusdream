/**
 * markdownImages.ts —— 正文里 `![alt](路径)` 的**本地路径 → 会话资产地址**
 *
 * 【★1208 老板拍板：发图改走正文，不再依赖 mcp 的发送工具】
 *   病根（实测）：前端 `remoteImageUrl` 只认 http(s)，AI 在正文里写 `![](D:\x\a.png)`
 *   会被渲染成一行 alt 文字 —— 图等于没发出去。而"发图"以前只有一条路：mcp 的
 *   `wb_send_screenshot` 把图作为**独立图片块**塞进对话流，那种块天生没法参与正文排版。
 *
 *   现在：正文里引用本地图 → 后端在**投影出口**把它换成会话资产地址
 *   （`/api/session-asset/<sha>.<ext>`，内容寻址、与谁在看无关）⇒ 图能进正文、能排版、能存档。
 *
 * 【为什么必须是纯函数（不 import 任何运行时）】
 *   它要能被单测直接 import。server.ts 一 import 就会去抢数据保护锁（dataRuntimeRequire），
 *   测试根本跑不起来。所以依赖一律从参数进来：workDir / ensureAsset / assetPrefix。
 *
 * 【三条口径（改之前先读）】
 *   ① 只动**本地路径**：http/https/data/blob 一个字节都不改（远程图原样保留）；
 *   ② 已经是 `/api/` 资产地址的直接跳过 ⇒ **幂等**，重复投影不会二次转换；
 *   ③ 找不到/读失败 **必须明确报出来**（`（图片未找到：路径）`），绝不裂图、绝不静默消失。
 */
import path from 'node:path'
import fs from 'node:fs'

export interface ResolveImageDeps {
  /** 会话工作区（相对路径的解析基准）；空串时只认绝对路径 */
  workDir: string
  /** 落会话资产（内容寻址、天然去重）：返回 ref，失败返回 null */
  ensureAsset: (mime: string, base64: string) => string | null
  /** 资产地址前缀（如 `/api/session-asset/`） */
  assetPrefix: string
  /** ★1208（发图收口）：**正文引用成功时回调**，带上被引用的绝对路径。
   *  用途：IM（QQ/微信）自动补发要记账 —— 以前这笔账记在 `wb_send_screenshot` 那条路上，
   *  工具拆掉后必须挪到这里，否则通道会话里 AI 发的图到不了手机（静默丢图，比重复显示严重）。 */
  onImageUsed?: (absPath: string) => void
  /** ★1208（缺图回执）：**解析失败时回调**，带上正文里原本写的那个路径。
   *  为什么要有：缺图只在前端画个灰块，**模型拿不到任何回执** —— 它以为发出去了，
   *  只能等用户说"缺图"。收集起来在下一轮回灌一行，模型自己就能修（不占系统提示、没缺图时 0 成本）。 */
  onMissing?: (rawPath: string) => void
}

/** MIME 只按扩展名判（不嗅探内容：正文图就是给人看的，猜错只会更糟） */
function mimeOf(ext: string): string {
  switch (ext) {
    case '.png': return 'image/png'
    case '.gif': return 'image/gif'
    case '.webp': return 'image/webp'
    case '.svg': return 'image/svg+xml'
    case '.bmp': return 'image/bmp'
    default: return 'image/jpeg'
  }
}

export function resolveMarkdownImages(text: string, deps: ResolveImageDeps): string {
  const s = String(text || '')
  if (!s.includes('![')) return s          // 快速出口：绝大多数消息没有图片
  const wd = String(deps?.workDir || '').trim()

  /* ★1208（缺口修复）：**只替换正文里的图片语法**，代码块与行内代码一律原样。
     为什么必须排除：AI 写文档/教程时经常把 `![](...)` 当示例贴进代码块，
     不排除就会把示例替换成资产地址 —— 用户看到的"示例"变了样。
     做法与 MarkdownText 的 stripLayoutCloses 同一套路：先按 ``` 切段，再保护 `...`。 */
  const replaceOne = (whole: string, alt: string, rawUrl: string): string => {
    const url = String(rawUrl || '').trim()
    if (!url) return whole
    if (/^(https?:|data:|blob:)/i.test(url)) return whole
    if (url.startsWith(deps.assetPrefix) || /^\/api\//.test(url)) return whole   // 幂等
    if (url.startsWith('nis-missing:')) return whole                            // 已经是占位
    /* 缺图：**保留图片语法、只换地址**（前端按占位协议画灰块，不会塌成一行字），
       并把"哪个路径没解析出来"回调出去 —— 模型下一轮据此自查。 */
    const miss = (reason: string): string => {
      try { deps.onMissing?.(reason) } catch { /* 回执失败不影响渲染 */ }
      return `![缺图：${url}](nis-missing:)`
    }
    let abs = ''
    if (/^[a-zA-Z]:[\\/]/.test(url) || /^\\\\/.test(url)) abs = url
    else if (wd) abs = path.join(wd, url.replace(/^\.\//, ''))
    if (!abs) return whole
    try {
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return miss(url)
      const ref = deps.ensureAsset(mimeOf(path.extname(abs).toLowerCase()), fs.readFileSync(abs).toString('base64'))
      if (!ref) return miss(url)
      /* ★1208（发图收口）：记账（IM 自动补发用）—— 只记真被正文引用的图，不记缺图。 */
      try { deps.onImageUsed?.(abs) } catch { /* 记账失败不影响渲染 */ }
      return `![${alt}](${deps.assetPrefix}${encodeURIComponent(ref)})`
    } catch {
      return miss(url)
    }
  }
  const IMG_RE = /!\[([^\]]*)\]\(([^)\s]+)\)/g

  return s.split(/(```[\s\S]*?```)/).map((seg, i) => {
    if (i % 2 === 1) return seg                      // 围栏代码块：原样
    const inlines: string[] = []
    const masked = seg.replace(/`[^`\n]*`/g, (m) => { inlines.push(m); return `@@NIS_IC_${inlines.length - 1}@@` })
    const done = masked.replace(IMG_RE, replaceOne)
    return done.replace(/@@NIS_IC_(\d+)@@/g, (_m, idx: string) => inlines[Number(idx)] ?? '')
  }).join('')
}
