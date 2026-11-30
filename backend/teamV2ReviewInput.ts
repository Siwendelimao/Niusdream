import fs from 'node:fs'
import path from 'node:path'
import type { openTeamV2Ledger } from './teamV2Ledger.ts'

type Ledger = ReturnType<typeof openTeamV2Ledger>
export type ReviewReceipt = { requestId: number; attemptId: number; artifact: string }
const MAX_EVIDENCE_BYTES = 48 * 1024
/** ★1128k（实测 #26/#28，C 的原文）："未提供 docs/… 的内容、行数或路径证据" ——
 *  复验包原来只有"成员自述的报告"，**没有产物文件本身**，C 只能判 insufficient。
 *  这里按交付清单读每个文件的**前 60 行 / 每文件 4KB**，作为可核证据放进包里。
 *  只读、不改任何文件；读不到就如实标 unreadable（不假装有内容）。 */
const PER_FILE_CHARS = 4000
const PER_FILE_LINES = 60
/* ★1128 攻坚③（老板拍板方案 A）：产物里的**截图**走单独通道。
   为什么不能塞进 deliverables.head：图是二进制，读前 60 行文本对 C 毫无意义（而且 base64 会把
   48KB 的证据预算全吃掉）。成员用 wb_screenshot 的 save= 截完落盘 ⇒ 随交付进清单 ⇒ 这里读成 base64
   交给 C 当**图片内容块**看，这才是"机器看界面"。 */
const IMAGE_REL_RE = /\.(png|jpe?g|webp)$/i
const IMAGE_MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' }
const MAX_REVIEW_IMAGES = 3
const MAX_REVIEW_IMAGE_BYTES = 2 * 1024 * 1024
export type ReviewImage = { path: string; mime: string; bytes: number; data: string }
function readDeliveredFiles(ledger: Ledger, attemptId: number, root: string | null): {
  files: Array<{ path: string; bytes: number | null; lines: number | null; head: string; kind?: 'image'; note?: string }>
  images: ReviewImage[]
} {
  const out: Array<{ path: string; bytes: number | null; lines: number | null; head: string; kind?: 'image'; note?: string }> = []
  const images: ReviewImage[] = []
  const files = ledger.deliveryOf(attemptId)
  for (const rel of files.slice(0, 8)) {
    if (!root) { out.push({ path: rel, bytes: null, lines: null, head: '', note: '项目根未知，读不到内容' }); continue }
    try {
      const abs = path.join(root, rel)
      const st = fs.statSync(abs)
      if (!st.isFile()) { out.push({ path: rel, bytes: null, lines: null, head: '', note: '不是文件' }); continue }
      /* 截图：不进文本通道，按 base64 单独给 C（超限/超张数要如实写 note，不许静默丢）。 */
      if (IMAGE_REL_RE.test(rel)) {
        const ext = String(rel.split('.').pop() || '').toLowerCase()
        const bytes = st.size
        if (bytes > MAX_REVIEW_IMAGE_BYTES) {
          out.push({ path: rel, bytes, lines: null, head: '', kind: 'image', note: `图片 ${bytes} 字节，超过单张上限 ${MAX_REVIEW_IMAGE_BYTES}，未随包发送` })
          continue
        }
        if (images.length >= MAX_REVIEW_IMAGES) {
          out.push({ path: rel, bytes, lines: null, head: '', kind: 'image', note: `本次最多随包 ${MAX_REVIEW_IMAGES} 张图，这张未发送` })
          continue
        }
        images.push({ path: rel, mime: IMAGE_MIME[ext], bytes, data: fs.readFileSync(abs).toString('base64') })
        out.push({ path: rel, bytes, lines: null, head: '', kind: 'image', note: '截图已作为图片随包发送，请直接看图判断' })
        continue
      }
      const raw = fs.readFileSync(abs, 'utf8')
      const all = raw.split(/\r?\n/)
      const head = all.slice(0, PER_FILE_LINES).join('\n').slice(0, PER_FILE_CHARS)
      out.push({ path: rel, bytes: Buffer.byteLength(raw, 'utf8'), lines: all.length, head, ...(all.length > PER_FILE_LINES ? { note: `只给了前 ${PER_FILE_LINES} 行` } : {}) })
    } catch (error) {
      out.push({ path: rel, bytes: null, lines: null, head: '', note: '读取失败：' + String((error as Error)?.message || error).slice(0, 80) })
    }
  }
  return { files: out, images }
}

/** Shared preparation for manual and scheduled review. Read-only; no verdict or model invocation. */
export function prepareTeamV2Review(
  ledger: Ledger,
  receipt: ReviewReceipt,
  readVerifiedReport: (receipt: ReviewReceipt, memberId: string) => string | null,
  projectRoot?: string | null,
) {
  const { request, attempt, fileCheck } = ledger.reviewCandidate(receipt.requestId)
  if (!attempt || attempt.phase !== 'submitted' || attempt.id !== receipt.attemptId || attempt.artifact !== receipt.artifact) {
    return { status: 'blocked', reason: 'stale-receipt' } as const
  }
  const report = readVerifiedReport(receipt, attempt.memberId)
  if (report === null) return { status: 'blocked', reason: 'report-unverified' } as const
  const { files, images } = readDeliveredFiles(ledger, receipt.attemptId, String(projectRoot || '').trim() || null)
  const packet = {
    receipt, revision: request.revision, quote: request.quote, title: request.title,
    acceptance: request.acceptance, report, fileCheck,
    /* ★1128k：产物本身（路径 + 字节数 + 行数 + 头 60 行）—— C 据此核对"文件在不在、内容对不对"。 */
    deliverables: files,
  }
  // This is a size limit on evidence, not a tokenizer or a claim that a model window fits.
  const bytes = Buffer.byteLength(JSON.stringify(packet), 'utf8')
  if (bytes > MAX_EVIDENCE_BYTES) return { status: 'blocked', reason: 'evidence-too-large', bytes, limit: MAX_EVIDENCE_BYTES } as const
  return { status: 'prepared', packet, images, bytes } as const
}
