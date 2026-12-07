import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { missingArtifactText, nearestExistingDir, producedCandidates, resolveProducedPath } from './producedPaths.ts'
import { openTeamV2Ledger } from './teamV2Ledger.ts'

/* ★1131（团队任务 #9）：产物预览 ENOENT 的根修 ——
   相对路径的含义由**谁写的**决定：成员在它自己的 attempt 工作树里写 `frontend/x.html`，
   指的就是 `<项目根>/.nis-attempts/<id>/frontend/x.html`，绝不是"会话数据目录 + frontend/x.html"。
   这里锁三件事：候选顺序只来自事实、选中判据是"真的存在"、找不到时把**试过的路径**如数交回。 */

const noFile = () => false
const norm = (p: string) => p.replace(/\\/g, '/')

test('absolute input is taken as is (no base guessing)', () => {
  const out = producedCandidates('D:/x/y.html', { workDir: 'C:/chat', attemptWorkspaces: ['D:/root/.nis-attempts/1'] })
  assert.deepEqual(out.map(norm), ['D:/x/y.html'])
})

test('relative candidates: write record → session workDir → attempt workspaces → project roots', () => {
  const out = producedCandidates('frontend/x.html', {
    record: 'D:/rec/frontend/x.html',
    workDir: 'C:/chat/chat_1',
    attemptWorkspaces: ['D:/nis0924/.nis-attempts/10'],
    projectRoots: ['D:/nis0924'],
  })
  assert.deepEqual(out.map(norm), [
    'D:/rec/frontend/x.html',
    'C:/chat/chat_1/frontend/x.html',
    'D:/nis0924/.nis-attempts/10/frontend/x.html',
    'D:/nis0924/frontend/x.html',
  ])
})

test('the one that really exists wins; the ones tried before it are reported', () => {
  const hit = 'D:/nis0924/.nis-attempts/10/frontend/x.html'
  const res = resolveProducedPath(
    'frontend/x.html',
    { workDir: 'C:/chat/chat_1', attemptWorkspaces: ['D:/nis0924/.nis-attempts/10'] },
    (p) => norm(p) === hit,
  )
  assert.equal(res.exists, true)
  assert.equal(norm(res.abs), hit)
  assert.deepEqual(res.tried.map(norm), ['C:/chat/chat_1/frontend/x.html'])
})

test('nothing exists ⇒ do not guess: first candidate + every path actually tried comes back', () => {
  const res = resolveProducedPath('frontend/x.html', { workDir: 'C:/chat/chat_1', projectRoots: ['D:/nis0924'] }, noFile)
  assert.equal(res.exists, false)
  assert.equal(norm(res.abs), 'C:/chat/chat_1/frontend/x.html')
  assert.deepEqual(res.tried.map(norm), ['C:/chat/chat_1/frontend/x.html', 'D:/nis0924/frontend/x.html'])
  const text = missingArtifactText('frontend/x.html', res, 'C:/chat/chat_1')
  assert.match(text, /产物不在预期位置：frontend\/x\.html/)
  assert.match(text, /找过（按顺序）/)
  assert.match(text, /可打开所在目录：C:\/chat\/chat_1/)
})

test('nearestExistingDir walks up to the deepest folder that is really there', () => {
  const dirs = new Set(['C:/', 'C:/chat', 'C:/chat/chat_1'])
  assert.equal(norm(nearestExistingDir('C:/chat/chat_1/frontend/x.html', (p) => dirs.has(norm(p).replace(/\/$/, '')))), 'C:/chat/chat_1')
  assert.equal(nearestExistingDir('', () => true), '')
})

/* 真机那条链路的等价复现：会话 workDir 是聊天数据目录（没有这个文件），
   文件实际在成员的 attempt 工作树里 —— 账本两条事实（项目根 / 单工作区根）决定它去哪找。 */
test('team ledger roots decide where a member-relative path points (the ENOENT case, end to end)', () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'nis-prodpath-'))
  const projectRoot = mkdtempSync(join(tmpdir(), 'nis-prodpath-proj-'))
  const board = openTeamV2Ledger(join(dataRoot, 'ledger.sqlite'))
  try {
    const chatWorkDir = join(dataRoot, 'chat_20260923_160351')   // 会话工作区：真机上就是"聊天数据目录"
    mkdirSync(join(chatWorkDir, 'frontend'), { recursive: true })  // 目录在、文件不在（真机正是这个形状）
    const workspace = join(projectRoot, '.nis-attempts', '10')
    mkdirSync(join(workspace, 'frontend'), { recursive: true })
    const artifact = join(workspace, 'frontend', '__produced-hover-harness.html')
    writeFileSync(artifact, '<html></html>', 'utf8')

    const item = { messageId: 'user-msg-9', partKey: 'preview', title: 'Produced hover harness', quote: '成员产出无点击预览报错', acceptance: '预览能打开' }
    const [row] = board.receiveAndAssign(item.messageId, [{ ...item, memberId: 'm1' }], projectRoot)
    board.start(row.request.id, row.attempt.id)
    board.noteWorkspace(row.attempt.id, workspace)

    assert.deepEqual(board.roots().map(norm), [norm(projectRoot)])
    assert.deepEqual(board.workspaceRoots().map(norm), [norm(workspace)])

    const rel = 'frontend/__produced-hover-harness.html'
    const bases = { workDir: chatWorkDir, attemptWorkspaces: board.workspaceRoots(), projectRoots: board.roots() }
    const res = resolveProducedPath(rel, bases, (p) => norm(p) === norm(artifact))
    assert.equal(res.exists, true)
    assert.equal(norm(res.abs), norm(artifact))
    assert.deepEqual(res.tried.map(norm), [norm(join(chatWorkDir, rel))], '只有"聊天数据目录 + rel"那一条是试过且不存在的')
  } finally {
    board.close()
    rmSync(dataRoot, { recursive: true, force: true })
    rmSync(projectRoot, { recursive: true, force: true })
  }
})
