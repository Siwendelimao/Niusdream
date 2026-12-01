import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
/** Verify generated assets before touching the current live directory. */
export function validateDist(dir) {
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8')
  const refs = [...html.matchAll(/(?:src|href)=["']([^"']+)["']/g)].map(m => m[1]).filter(x => x.startsWith('/assets/') || x.startsWith('./assets/'))
  if (!refs.length) throw Error('Build has no asset references')
  for (const ref of refs) if (!fs.statSync(path.join(dir, ref.replace(/^\.?\//, ''))).size) throw Error('Empty asset: ' + ref)
}
function inventory(dir, prefix = '', result = {}) {
  for (const e of fs.readdirSync(dir, { withFileTypes:true })) {
    const rel = prefix + e.name, full = path.join(dir,e.name)
    if (e.isSymbolicLink()) throw Error('Linked build artifact: '+rel)
    if (e.isDirectory()) inventory(full,rel+'/',result)
    else result[rel] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')
  }
  return result
}
/** ★1130：备份轮转 —— 只保留最近 keep 份（含刚生成的那份）。
 *  原来 promoteDist 每次成功都留一份 `dist.bak-<时间戳>` 当回滚点，但从不清理：
 *  实测 10/18 起 43 天堆了 166 份完整备份 / 6.74 GB（每次约 38MB）。
 *  回滚点留最近 2 份足够（出问题退回上一版），再老的没有任何用处。 */
function pruneBackups(live, keep) {
  const dir = path.dirname(live)
  const base = path.basename(live)
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  const olds = []
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.startsWith(base + '.bak-')) continue
    const full = path.join(dir, e.name)
    try { olds.push({ full, mtime: fs.statSync(full).mtimeMs }) } catch { /* 并发删掉了，忽略 */ }
  }
  olds.sort((a, b) => b.mtime - a.mtime)          // 新 → 旧
  for (const old of olds.slice(Math.max(1, keep))) {
    try { fs.rmSync(old.full, { recursive: true, force: true }) } catch { /* 被占用就下次再清 */ }
  }
}

export function promoteDist(staged, live, keepBackups = 2) {
  validateDist(staged)
  const backup = live + '.bak-' + Date.now()
  let moved = false
  try {
    if (fs.existsSync(live)) { fs.renameSync(live,backup); moved = true }
    fs.renameSync(staged,live)
    validateDist(live)
    // Keep the previous working build as a recovery point, never delete it before success.
    pruneBackups(live, keepBackups)
    return backup
  } catch(e) {
    if (moved) {
      if (fs.existsSync(live)) fs.renameSync(live,live+'.failed-'+Date.now())
      fs.renameSync(backup,live)
    }
    throw e
  }
}
export function copyDist(source, staged) {
  fs.cpSync(source,staged,{recursive:true})
  if (JSON.stringify(inventory(source)) !== JSON.stringify(inventory(staged))) throw Error('Build copy hash mismatch')
  validateDist(staged)
}
