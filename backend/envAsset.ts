import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export const EMBED_ARCHIVE = {
  name: 'bge-small-zh-v1.5-7999e1d.tar.gz',
  size: 55733046,
  sha256: '115f2859a3cd2234a51ffc97c6b8ad2861e4cd96a03705479bbed59c772bd691',
}
export const EMBED_DIRECTORY = 'bge-small-zh-v1.5-7999e1d'
export function memoryVenvExecutable(venv: string) {
  return process.platform === 'win32' ? path.join(venv, 'Scripts', 'python.exe') : path.join(venv, 'bin', 'python')
}
export function embedDownloadSources() {
  const official = process.env.NIS_ENV_OFFICIAL_BASE?.trim()
  const officialUrl = official ? new URL(EMBED_ARCHIVE.name, official.replace(/\/?$/, '/')) : null
  if (officialUrl && officialUrl.protocol !== 'https:') throw new Error('官方资源源必须使用 HTTPS')
  return [
    { id: 'github', url: `https://github.com/Siwendelimao/Niusdream/releases/download/env-bge-small-zh-v1.5-7999e1d/${EMBED_ARCHIVE.name}` },
    ...(officialUrl ? [{ id: 'official', url: officialUrl.href }] : []),
  ]
}

/** A partial file belongs to an immutable digest, not to a mirror. Only append a verified range. */
export async function downloadEnvAsset(url: string, dir: string, asset: { name: string; size: number; sha256: string }, onProgress: (bytes: number) => void, request = fetch) {
  await fs.promises.mkdir(dir, { recursive: true })
  const part = path.join(dir, `${asset.sha256}.part`)
  const offset = fs.existsSync(part) ? (await fs.promises.stat(part)).size : 0
  if (offset < asset.size) {
    const response = await request(url, { headers: { 'accept-encoding': 'identity', ...(offset ? { range: `bytes=${offset}-` } : {}) }, signal: AbortSignal.timeout(45 * 60 * 1000) })
    const start = response.status === 200 ? 0 : offset
    if (!response.body || (response.status !== 200 && (response.status !== 206 || response.headers.get('content-range') !== `bytes ${offset}-${asset.size - 1}/${asset.size}`))) {
      await response.body?.cancel()
      throw new Error(`下载响应不合法（HTTP ${response.status}），已保留下载进度`)
    }
    let bytes = start
    onProgress(bytes)
    await pipeline(Readable.fromWeb(response.body as any), new Transform({ transform(chunk, _, done) {
      bytes += chunk.length
      if (bytes > asset.size) return done(new Error('下载文件超过声明大小'))
      onProgress(bytes)
      done(null, chunk)
    } }), fs.createWriteStream(part, { flags: start ? 'a' : 'w' }))
  }
  if ((await fs.promises.stat(part)).size !== asset.size) throw new Error('下载未完成，再次安装可续传')
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(part)) hash.update(chunk)
  if (hash.digest('hex') !== asset.sha256) {
    await fs.promises.unlink(part)
    throw new Error('资源 SHA-256 校验失败，未安装')
  }
  return part
}
