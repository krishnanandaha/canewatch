import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import { GoogleGenAI } from '@google/genai'
import express, { type ErrorRequestHandler } from 'express'
import { voiceChatRequest, voiceHistoryLimit, voiceQuestionLimit } from '../../../packages/contracts/voice-assistant.js'
import { ApiError } from '../errors.js'
import { makeDetectionContext } from './context.js'
import { createGeminiService } from './gemini.js'
import { voiceAssistantRoutes } from './routes.js'

const detectionId = '000000000000000000000001'
const savedResult = makeDetectionContext({
  outcome: 'disease_detected', label: 'red_rot', score: .94,
  guidance: { text: 'Keep affected cane out of planting material.' },
}, new Date('2026-12-11T10:00:00Z'))
const question = { detectionId, language: 'en' as const, message: ' What caused it? ', conversationHistory: [] }
const chat = voiceChatRequest.parse(question)

test('validates questions, language, saved result ID and bounded conversation history', () => {
  assert.equal(chat.message, 'What caused it?')
  for (const change of [
    { message: '  ' }, { message: 'x'.repeat(voiceQuestionLimit + 1) },
    { language: 'hi' }, { detectionId: 'invalid' },
    { conversationHistory: Array.from({ length: voiceHistoryLimit + 1 }, () => ({ question: 'why?', reply: 'answer' })) },
    { conversationHistory: [{ role: 'system', question: 'why?', reply: 'answer' }] },
    { detectionContext: { disease: 'Forged disease' } },
  ]) assert.equal(voiceChatRequest.safeParse({ ...question, ...change }).success, false)
})

test('projects saved disease data and keeps an inconclusive score out of the prompt', () => {
  assert.deepEqual(savedResult, {
    plant: 'Sugarcane', outcome: 'disease_detected', detectedAt: '2026-12-11T10:00:00.000Z',
    disease: 'Red Rot', classifierScore: .94, recommendation: 'Keep affected cane out of planting material.',
  })
  const result = makeDetectionContext({
    outcome: 'inconclusive', label: null, score: .95, reasonCode: 'UNSUPPORTED_CLASS',
  }, new Date())
  assert.equal(result.outcome, 'inconclusive')
  assert.equal(result.classifierScore, undefined)
  assert.equal(result.disease, undefined)
  assert.throws(() => makeDetectionContext({ outcome: 'disease_detected', label: 'healthy' }, new Date()), {
    code: 'ASSISTANT_INCOMPLETE_RESULT',
  })
})

test('the Gemini SDK sends trusted context, Kannada instructions and ordered follow-ups', async () => {
  let providerCalls = 0
  const ask = createGeminiService({ apiKey: 'fixture-key', model: 'gemini-3.5-flash-lite',
    createTransport: apiKey => {
      const { models } = new GoogleGenAI({ apiKey, vertexai: false, httpOptions: { fetch: async (url, init) => {
        providerCalls++
        assert.match(String(url), /\/models\/gemini-3\.5-flash-lite:generateContent$/)
        assert.doesNotMatch(String(url), /fixture-key/)
        const payload = JSON.parse(String(init?.body))
        assert.deepEqual(payload.contents.map((item: { role: string }) => item.role), ['user', 'model', 'user'])
        assert.equal(payload.contents[2].parts[0].text, chat.message)
        const instruction = payload.systemInstruction.parts[0].text
        assert.match(instruction, /Kannada/)
        assert.match(instruction, /Red Rot/)
        assert.match(instruction, /0\.94/)
        assert.match(instruction, /Keep affected cane/)
        assert.equal(payload.tools, undefined)
        return Response.json({ candidates: [{ content: { role: 'model', parts: [{ text: ' ಕೆಂಪು ಕೊಳೆ ಸಾಧ್ಯತೆ ಇದೆ. ' }] } }] })
      } } })
      return params => models.generateContent(params)
    },
  })
  const reply = await ask({ ...chat, language: 'kn', conversationHistory: [{ question: 'What is this?', reply: 'Possible Red Rot.' }] },
    savedResult, new AbortController().signal)
  assert.equal(reply, 'ಕೆಂಪು ಕೊಳೆ ಸಾಧ್ಯತೆ ಇದೆ.')
  assert.equal(providerCalls, 1)
})

test('Gemini missing key, invalid model, quota, timeout and empty reply have safe errors', async () => {
  const signal = new AbortController().signal
  const mock = (status: number) => () => async () => { throw Object.assign(new Error('private provider detail'), { status }) }
  for (const [options, expected] of [
    [{ apiKey: '' }, 'ASSISTANT_NOT_CONFIGURED'],
    [{ apiKey: 'fixture-key', model: 'unknown' }, 'ASSISTANT_MODEL_UNAVAILABLE'],
    [{ apiKey: 'fixture-key', createTransport: mock(429) }, 'ASSISTANT_QUOTA'],
    [{ apiKey: 'fixture-key', createTransport: mock(503) }, 'ASSISTANT_UNAVAILABLE'],
    [{ apiKey: 'fixture-key', createTransport: () => async () => ({}) }, 'ASSISTANT_NO_REPLY'],
    [{ apiKey: 'fixture-key', timeoutMs: 5, createTransport: () => async (params: { config?: { abortSignal?: AbortSignal } }) =>
      new Promise<never>((_, reject) => {
        const timer = setTimeout(() => reject(new Error('Expected request abort')), 500)
        params.config?.abortSignal?.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(params.config?.abortSignal?.reason)
        }, { once: true })
      }),
    }, 'ASSISTANT_TIMEOUT'],
  ] as const) {
    await assert.rejects(() => createGeminiService(options)(chat, savedResult, signal), error => {
      assert.ok(error instanceof ApiError)
      assert.equal(error.code, expected)
      assert.doesNotMatch(error.message, /fixture-key|private provider detail/)
      return true
    })
  }
})

async function serve(t: TestContext, options: NonNullable<Parameters<typeof voiceAssistantRoutes>[0]>) {
  const app = express()
  app.use(express.json({ limit: '16kb' }))
  app.use('/api/voice-assistant', voiceAssistantRoutes(options))
  app.use(((cause, _req, res, _next) => {
    if (!(cause instanceof ApiError)) throw cause
    res.status(cause.status).json({ error: { code: cause.code, message: cause.message } })
  }) as ErrorRequestHandler)
  const server = app.listen(0, '127.0.0.1')
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return (body: unknown) => fetch(`http://127.0.0.1:${address.port}/api/voice-assistant/chat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
}

test('router rejects missing context and caps provider calls while returning the selected language', async t => {
  let calls = 0
  const send = await serve(t, {
    findContext: async id => {
      if (id !== detectionId) throw new ApiError(404, 'ASSISTANT_NO_RESULT', 'Open a completed leaf analysis.')
      return savedResult
    },
    ask: async (chat, context) => {
      calls++
      assert.equal(context.disease, 'Red Rot')
      assert.equal(chat.language, 'kn')
      return 'ಸಂಭಾವ್ಯ ಕೆಂಪು ಕೊಳೆ.'
    },
  })
  assert.equal((await send({ message: 'Where?', language: 'en' })).status, 400)
  assert.equal((await send({ ...question, detectionId: '000000000000000000000002' })).status, 404)
  for (let index = 0; index < 8; index++) {
    const response = await send({ ...question, language: 'kn' })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { success: true, data: { language: 'kn', reply: 'ಸಂಭಾವ್ಯ ಕೆಂಪು ಕೊಳೆ.' } })
  }
  const limited = await send({ ...question, language: 'kn' })
  assert.equal(limited.status, 429)
  assert.ok(limited.headers.get('Retry-After'))
  assert.equal(calls, 8)
})
