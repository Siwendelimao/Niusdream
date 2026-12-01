/**
 * ★1130 品牌层：产品名在后端的唯一来源。
 *
 * 由 Electron 主进程 spawn sidecar 时用环境变量 `NIS_BRAND_NAME` 传入
 * （值来自品牌包的 brand.json；没有品牌包 = 出厂品牌 NiusDream）。
 * dev 直接 `node --import tsx/esm server.ts` 跑时没有这个变量，同样落到出厂品牌。
 *
 * ⚠️ 所有「用户能看见产品名」的地方都必须用 BRAND_NAME 拼，禁止再写死字面量。
 *    内部标识（目录名、注册表键、协议标记、exe 名）不走这里。
 */
const raw = String(process.env.NIS_BRAND_NAME || '').trim()

export const BRAND_NAME = raw || 'NiusDream'
