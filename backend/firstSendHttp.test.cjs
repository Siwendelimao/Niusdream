const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { once } = require('node:events')
const { spawn } = require('node:child_process')
const { createServer } = require('node:http')
const { randomUUID } = require('node:crypto')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nis-first-send-'))
const data = path.join(root, 'data')
fs.mkdirSync(data)
const backend = __dirname
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^NIS_/i.test(k)))
Object.assign(env, {
  NIS_DATA_DIR: data, NIS_MEMORY_DIR: path.join(root, 'memory'), NIS_SKILLS_DIR: path.join(root, 'skills'),
  NIS_BROWSER_SHELL_FILE: path.join(root, 'browser-shell.json'), NIS_SHELL_DESCRIPTOR: path.join(root, 'browser-shell.json'),
  NIS_ENV_DIR: path.join(root, 'env'), NIS_DIST_DIR: path.join(root, 'dist'), NIS_PORT: '0', NIS_WS: '1',
})
let child, url, socket, logs = '', calls = 0, release
const frames = []
const model = createServer(async (req, res) => {
  if (!req.url.endsWith('/chat/completions')) { res.writeHead(404).end(); return }
  for await (const _ of req) {}
  calls++
  await new Promise(resolve => { release = resolve })
  const chunk = { id: 'test', object: 'chat.completion.chunk', created: 1, model: 'test-model' }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const [delta, finish_reason] of [[{ role: 'assistant', content: 'ok' }, null], [{}, 'stop']]) {
    res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
  }
  res.end('data: [DONE]\n\n')
})
async function until(get, name) {
  for (let i = 0; i < 250; i++) { const v = get(); if (v) return v; await delay(80) }
  throw Error(`Timed out: ${name}`)
}
async function start() {
  logs = ''
  child = spawn(process.execPath, ['--import', 'tsx/esm', 'dataMergeBootstrap.mjs'], { cwd: backend, env, windowsHide: true })
  child.stdout.on('data', b => { logs += b })
  child.stderr.on('data', b => { logs += b })
  url = await until(() => {
    if (child.exitCode != null) throw Error(`backend exited ${child.exitCode}`)
    return logs.match(/\[pi-bridge\] listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1]
  }, 'backend listening')
}
async function stop() {
  socket?.close()
  if (!child || child.exitCode != null || child.signalCode != null) return
  const exit = once(child, 'exit')
  child.kill()
  await exit
}
async function rpc(method, payload, signal = AbortSignal.timeout(25000)) {
  const res = await fetch(`${url}/api/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', method, rpcId: randomUUID(), payload }), signal })
  const { result } = await res.json()
  if (!result?.ok || result.value?.ok === false) throw Error(`${method}: ${JSON.stringify(result)}`)
  return result.value
}
async function main() {
  model.listen(0, '127.0.0.1')
  await once(model, 'listening')
  fs.writeFileSync(path.join(data, 'providers.json'), JSON.stringify({ providerActive: 'first-send-fixture', activeModelId: 'test-model', providers: [{ id: 'first-send-fixture', name: 'Local test', base: `http://127.0.0.1:${model.address().port}/v1`, protocol: 'openai-completions', apiKey: 'fixture-key', enabled: true, models: [{ id: 'test-model', name: 'Test Model', enabled: true }] }] }))
  await start()
  const firstMessageId = randomUUID()
  const draft = { firstMessageId, title: 'First send fixture', workDir: path.join(root, 'work') }
  const [a, b] = await Promise.all([rpc('session.create', draft), rpc('session.create', draft)])
  assert.equal(a.sessionId, b.sessionId)
  assert.equal(a.createdAt, b.createdAt)
  assert.ok(fs.existsSync(path.join(data, 'sessions', a.sessionId, 'meta.json')))
  await stop()
  await start()
  assert.equal((await rpc('session.create', draft)).sessionId, a.sessionId)
  assert.equal(fs.readdirSync(path.join(data, 'sessions')).filter(n => n === a.sessionId).length, 1)
  console.log('PASS concurrent create and create after process restart return the same durable session')
  await rpc('session.rename', { sessionId: a.sessionId, title: 'Pinned test title' })
  socket = new WebSocket(url.replace('http:', 'ws:') + '/api/ws')
  socket.addEventListener('message', e => frames.push(JSON.parse(e.data)))
  await once(socket, 'open')
  const ws = obj => socket.send(JSON.stringify({ v: 1, ...obj }))
  ws({ kind: 'hello', caps: { streams: ['session', 'host'], frameDetail: 'full' } })
  await until(() => frames.some(x => x.kind === 'hello-ack'), 'WS hello')
  ws({ kind: 'op', op: 'subscribe', opId: 'sub', sid: a.sessionId })
  await until(() => frames.some(x => x.kind === 'ack' && x.opId === 'sub'), 'WS subscription')
  const input = id => ({ sessionId: a.sessionId, message: 'same question', clientMessageId: id })
  const submit = id => rpc('session.prompt', input(id))
  const expected = (id, state) => ({ accepted: true, clientMessageId: id, state })
  const [first, duplicate] = await Promise.all([submit(firstMessageId), submit(firstMessageId)])
  assert.deepEqual(first, expected(firstMessageId, 'started'))
  assert.deepEqual(duplicate, first)
  await until(() => calls === 1, 'first model call')
  assert.ok(!frames.some(({ payload }) => payload?.type === 'session/status' && payload.agentEnd === true))
  console.log('PASS HTTP admission returns while the first model response is deliberately blocked')
  const secondId = randomUUID()
  await assert.rejects(rpc('session.prompt', { ...input(secondId), editTurnIndex: 99 }))
  const lost = await fetch(`${url}/api/session.prompt`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', method: 'session.prompt', rpcId: randomUUID(), payload: input(secondId) }), signal: AbortSignal.timeout(25000) })
  assert.equal(lost.status, 200)
  await lost.body.cancel() // Server responded; the caller did not consume the receipt.
  assert.deepEqual(await submit(secondId), expected(secondId, 'queued'))
  const queue = await rpc('session.queue', { sessionId: a.sessionId })
  assert.deepEqual(queue.queue.map(item => item.id), [secondId])
  assert.equal(calls, 1)
  release()
  await until(() => calls === 2, 'distinct turn with the same text')
  assert.deepEqual(await submit(secondId), expected(secondId, 'started'))
  release()
  await until(() => frames.filter(({ payload }) => payload?.type === 'session/status' && payload.agentEnd === true).length >= 2, 'both turns completed')
  const history = await rpc('session.history', { sessionId: a.sessionId })
  assert.deepEqual(history.messages.filter(m => m.role === 'user').map(m => m.id), [firstMessageId, secondId])
  console.log('PASS failed edit does not admit; unread receipt + retry queues once; new ID with identical text starts a second turn')
}
main().catch(e => { console.error(e, '\n' + logs.slice(-9000), '\nframes:', JSON.stringify(frames.slice(-2)).slice(0, 1000)); process.exitCode = 1 }).finally(async () => {
  release?.()
  await stop()
  model.closeAllConnections()
  model.close()
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})
