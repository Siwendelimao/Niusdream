import assert from 'node:assert/strict'
import { test } from 'node:test'
import { anthropicMessagesStream, googleGeminiStream, toTranscriptCtx } from './agentCompat.ts'

const ctx = toTranscriptCtx('Answer briefly.', [{ role: 'user', content: 'ping', timestamp: 1 }])
const model = <A extends 'anthropic-messages' | 'google-generative-ai'>(api: A, id: string, reasoning = true) => ({
  id, name: id, provider: 'fixture', api, reasoning,
  baseUrl: 'https://offline.invalid/v1beta', input: ['text'] as ['text'],
  contextWindow: 128000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
})

async function capture(run: (onPayload: (params: any) => never) => { result(): Promise<{ errorMessage?: string }> }) {
  let payload: any
  const result = await run(params => {
    payload = params
    throw new Error('OFFLINE_CAPTURE_STOP')
  }).result()
  assert.match(result.errorMessage ?? '', /OFFLINE_CAPTURE_STOP/)
  assert.ok(payload)
  return payload
}

const opts = { apiKey: 'fixture-only', maxTokens: 4096, maxRetries: 0 }

for (const id of ['claude-sonnet-5-5', 'claude-opus-5-5']) {
  test(`${id}: native adaptive thinking and requested effort`, async () => {
    const payload = await capture(onPayload => anthropicMessagesStream(model('anthropic-messages', id), ctx, { ...opts, onPayload }, 'medium'))
    assert.equal(payload.thinking.type, 'adaptive')
    assert.equal(payload.thinking.budget_tokens, undefined)
    assert.deepEqual(payload.output_config, { effort: 'medium' })
    assert.equal(payload.stream, true)
  })
}

test('Anthropic: older budget-based model and request with no explicit effort', async () => {
  const older = model('anthropic-messages', 'claude-3-7-sonnet-20250219')
  const payload = await capture(onPayload => anthropicMessagesStream(older, ctx, { ...opts, onPayload }, 'low'))
  assert.equal(payload.thinking.type, 'enabled')
  assert.ok(payload.thinking.budget_tokens > 0)
  const noEffort = await capture(onPayload => anthropicMessagesStream(older, ctx, { ...opts, onPayload }))
  assert.equal(noEffort.thinking, undefined)
})

test('Gemini 2.5 uses the SDK token budget; Gemini 3 and 4 use discrete levels', async () => {
  const send = (id: string) => capture(onPayload => googleGeminiStream(model('google-generative-ai', id), ctx, { ...opts, onPayload }, 'low'))
  assert.deepEqual((await send('gemini-2.5-flash')).config.thinkingConfig, { includeThoughts: true, thinkingBudget: 2048 })
  for (const id of ['gemini-3-flash-preview', 'gemini-4-neon']) {
    assert.deepEqual((await send(id)).config.thinkingConfig, { includeThoughts: true, thinkingLevel: 'LOW' })
  }
})

test('Gemini: text-only model does not acquire thinking options', async () => {
  const payload = await capture(onPayload => googleGeminiStream(model('google-generative-ai', 'gemini-2.0-flash', false), ctx, { ...opts, onPayload }, 'low'))
  assert.equal(payload.config.thinkingConfig, undefined)
})
