import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { downloadEnvAsset } from './envAsset.ts'

const payload = 'the same archive on both sources'
const asset = { name: 'test.bin', size: payload.length, sha256: createHash('sha256').update(payload).digest('hex') }

test('retains a partial download across retries and resumes by digest on another source', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'nis-asset-'))
  try {
    const prefix = payload.slice(0, 9)
    await assert.rejects(downloadEnvAsset('https://source-a.test', dir, asset, () => {}, async () => new Response(prefix)), /未完成/)
    assert.equal((await stat(path.join(dir, `${asset.sha256}.part`))).size, 9)
    const file = await downloadEnvAsset('https://source-b.test', dir, asset, () => {}, async (url, init) => {
      assert.equal(url, 'https://source-b.test')
      assert.equal(new Headers(init?.headers).get('range'), 'bytes=9-')
      return new Response(payload.slice(9), { status: 206, headers: { 'content-range': `bytes 9-${asset.size - 1}/${asset.size}` } })
    })
    assert.equal(await readFile(file, 'utf8'), payload)
  } finally { await rm(dir, { force: true, recursive: true }) }
})

test('rejects a wrong range and rejects a same-size archive with the wrong digest', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'nis-asset-'))
  const part = path.join(dir, `${asset.sha256}.part`)
  try {
    await writeFile(part, payload.slice(0, 9))
    await assert.rejects(downloadEnvAsset('https://source.test', dir, asset, () => {}, async () => new Response(payload.slice(8), { status: 206, headers: { 'content-range': `bytes 8-${asset.size - 1}/${asset.size}` } })), /响应不合法/)
    assert.equal((await stat(part)).size, 9)
    await assert.rejects(downloadEnvAsset('https://source.test', dir, asset, () => {}, async () => new Response('!'.repeat(asset.size))), /SHA-256/)
    await assert.rejects(stat(part), { code: 'ENOENT' })
  } finally { await rm(dir, { force: true, recursive: true }) }
})
