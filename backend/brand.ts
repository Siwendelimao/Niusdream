/**
 * ★1130 品牌层：品牌包的**唯一接入点**（主线里就这一个文件带"品牌"概念）。
 *
 * 两件事：
 *   ① BRAND_NAME —— 产品名，给用户可见文案用（由 Electron 主进程经 NIS_BRAND_NAME 传入）
 *   ② 品牌扩展插件 —— 设了 NIS_BRAND_DIR 且品牌包提供 `backend/index.ts` 时加载它，
 *      它注册的方法全部落在 `brand.*` 命名空间（见 server.ts 的 dispatchMethod）。
 *
 * 规矩：
 *   · 不设 NIS_BRAND_DIR → 什么都不加载，主线行为与改造前逐字一致。
 *   · 设了但加载失败 → **直接抛，启动失败**。绝不静默退化成"没有账号功能"。
 *   · 品牌包的业务代码（登录/额度/供应商注入）**不在本仓库**，本文件不含任何品牌细节。
 */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
/* 品牌包需要存凭据（如账号 token）时，用主线现成的 DPAPI 能力 —— 不让品牌包自己碰加密细节 */
import { decryptDpapi, encryptDpapi } from './secretbox.ts'
/* ★1130：品牌包往「供应商」里注入模型时走主线现成的接口（不自己写 providers.json） */
import { addProvider, removeProvider, setModels, setProviderBase, setProviderGroupKeys, setProviderKey, setProviderLogo, toggleProviderEnabled } from './providers.ts'

const raw = String(process.env.NIS_BRAND_NAME || '').trim()

export const BRAND_NAME = raw || 'NiusDream'

/** 品牌扩展注册的方法（method → handler）。没加载品牌包时永远为空。 */
const brandHandlers = new Map<string, (payload: unknown) => Promise<unknown>>()

export interface BrandPluginContext {
  /** 注册一个 `brand.*` 方法；name 传完整方法名（如 'brand.login'） */
  rpc(name: string, fn: (payload: any) => Promise<unknown>): void
  /** 数据根（与主线同一份 DATA_ROOT，随数据备份/迁移一起走） */
  dataRoot: string
  /** 产品名（品牌包内部要用时取这个，别自己再写一份） */
  brandName: string
  /** 凭据加密（Windows DPAPI，绑本机账户）—— 品牌包存 token 一律走这里，不落明文 */
  secret: {
    encrypt(plain: string): string
    decrypt(blob: string): string
  }
  /**
   * 供应商注入能力：品牌包把账号额度接到 NIS 的模型体系里（生图/视频工具也因此能自动识别）。
   * 主线只做转发，不关心是哪家品牌。
   */
  providers: {
    add(p: { id: string; name: string; base: string; protocol?: string; logo?: string }): void
    setKey(id: string, apiKey: string): void
    /** ★1203：写「分组 → key」表（一个账号多个分组、每组一把 key；落盘加密） */
    setGroupKeys(id: string, keys: Record<string, string>): void
    setBase(id: string, base: string): void
    setLogo(id: string, logo: string): void
    setModels(id: string, models: Array<{ id: string; name?: string; outputModalities?: string[]; efforts?: string[]; /** ★1203：模型级协议（空 = 跟随供应商） */ protocol?: 'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'google-generative-ai'; /** ★1203：模型所属分组（跨组媒体模型用，决定挑哪把 key） */ group?: string }>): void
    setEnabled(id: string, enabled: boolean): void
    remove(id: string): void
  }
}

export interface BrandPluginModule {
  register(ctx: BrandPluginContext): void | Promise<void>
}

let loaded = false

/**
 * 品牌包根目录（绝对路径）；没有品牌包 = null。
 * 两条**显式**路径，都不做"找不到就退到默认品牌"的兜底：
 *  · dev / 自己编译：NIS_BRAND_DIR 指向品牌包；
 *  · 安装版：品牌包按原结构随包分发在 `<后端工作目录>/brand`
 *    （由 backend/_pack_sidecar.mjs 第 4b 步拷到 pack/backend/brand：
 *      backend/index.ts + models.json + assets/；后端 cwd 就是 pack/backend）。
 */
function resolveBrandRoot(): string | null {
  const dir = String(process.env.NIS_BRAND_DIR || '').trim()
  if (dir) return dir
  const bundled = path.resolve(process.cwd(), 'brand')
  return fs.existsSync(path.join(bundled, 'backend', 'index.ts')) ? bundled : null
}

/**
 * 加载品牌扩展（server.ts 启动时调用一次）。
 * @param dataRoot 主线解析出的数据根
 */
export async function loadBrandPlugin(dataRoot: string): Promise<void> {
  /* ★1207：品牌包位置统一由 resolveBrandRoot() 决定（dev 走 NIS_BRAND_DIR，安装走随包目录）。
     这里不再自己拼路径 —— 上一版把插件放在 pack/backend/brand-plugin.ts，
     插件按 `..` 找 models.json 就落到了 pack/ 根（缺文件 → 同步不出模型，用户实测）。 */
  const root = resolveBrandRoot()
  if (!root) return
  const entry = path.join(root, 'backend', 'index.ts')
  if (!fs.existsSync(entry)) {
    /* 显式配了 NIS_BRAND_DIR 却没有插件 = 配置错了，必须炸出来；
       随包形态没有插件 = 只换皮的品牌包，正常。 */
    if (String(process.env.NIS_BRAND_DIR || '').trim()) throw new Error(`品牌包缺 backend/index.ts：${entry}`)
    return
  }

  const mod = (await import(pathToFileURL(entry).href)) as BrandPluginModule
  if (typeof mod.register !== 'function') {
    throw new Error(`品牌扩展必须导出 register(ctx)：${entry}`)
  }
  await mod.register({
    rpc(name, fn) {
      if (!name.startsWith('brand.')) throw new Error(`品牌扩展只能注册 brand.* 方法：${name}`)
      if (brandHandlers.has(name)) throw new Error(`品牌扩展重复注册：${name}`)
      brandHandlers.set(name, fn)
    },
    dataRoot,
    brandName: BRAND_NAME,
    secret: {
      encrypt: (plain: string) => encryptDpapi(plain),
      decrypt: (blob: string) => decryptDpapi(blob),
    },
    providers: {
      add: (p) => addProvider({ id: p.id, name: p.name, base: p.base, protocol: p.protocol as any, logo: p.logo }),
      setKey: (id, key) => setProviderKey(id, key),
      /* ★1203：分组 → key（品牌包专用；落盘由 setProviderGroupKeys 内部 DPAPI 加密） */
      setGroupKeys: (id, keys) => setProviderGroupKeys(id, keys),
      setBase: (id, base) => setProviderBase(id, base),
      setLogo: (id, logo) => setProviderLogo(id, logo),
      setModels: (id, models) => setModels(id, models as any),
      setEnabled: (id, on) => toggleProviderEnabled(id, on),
      remove: (id) => removeProvider(id),
    },
  })
  loaded = true
}

/** dispatchMethod 的 `brand.*` 分发入口（主线只调这一个函数） */
export async function brandRpc(method: string, payload: unknown): Promise<unknown> {
  if (!loaded) throw new Error(`品牌扩展未加载，无法处理 ${method}（未设置 NIS_BRAND_DIR？）`)
  const fn = brandHandlers.get(method)
  if (!fn) throw new Error(`未知的品牌方法：${method}`)
  return await fn(payload)
}

/**
 * 品牌包提供的 logo 文件（绝对路径）；没设品牌包或没这张图 = null。
 *
 * 为什么主线要关心它：品牌包注入的供应商 logo 是 `/brand-logo.png`，
 * 而**不带品牌包的 dev 前端**没有这个文件（vite 还会对未知路径回 index.html，状态 200 骗人），
 * 结果就是图标加载失败、退化成首字母。由后端统一提供，任何前端形态都能拿到同一张图。
 */
export function brandLogoFile(): string | null {
  const root = resolveBrandRoot()
  if (!root) return null
  const p = path.join(root, 'assets', 'logo.png')
  return fs.existsSync(p) ? p : null
}
