import { Router } from 'express'
import { z } from 'zod'
import { voiceChatRequest, voiceReplyLimit, type VoiceChatResponse } from '../../../packages/contracts/voice-assistant.js'
import { ApiError } from '../errors.js'
import { loadDetectionContext } from './context.js'
import { createGeminiService } from './gemini.js'
import { synthesizeKannada } from './kannada-tts.js'

const windowMs = 60_000
const requestsPerWindow = 8
const ttsRequest = z.strictObject({ text: z.string().trim().min(1).max(voiceReplyLimit) })

export function voiceAssistantRoutes({
  findContext = loadDetectionContext,
  ask = createGeminiService(),
} = {}) {
  const router = Router()
  let recent: number[] = []
  let active = false

  router.post('/kannada-audio', async (req, res) => {
    const parsed = ttsRequest.safeParse(req.body)
    if (!parsed.success) throw new ApiError(400, 'TTS_INVALID_REQUEST', 'Pass a reply within the character limit.')
    const controller = new AbortController()
    const abort = () => controller.abort()
    res.once('close', abort)
    try {
      const wav = await synthesizeKannada(parsed.data.text, controller.signal)
      if (!controller.signal.aborted) res.type('audio/wav').send(wav)
    } catch (error) {
      if (!controller.signal.aborted) throw error
    } finally {
      res.off('close', abort)
    }
  })

  router.post('/chat', async (req, res) => {
    const parsed = voiceChatRequest.safeParse(req.body)
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path[0]
      if (field === 'detectionId') {
        throw new ApiError(400, 'ASSISTANT_NO_RESULT', 'Open a completed leaf analysis before asking about its result.')
      }
      throw new ApiError(400, 'ASSISTANT_INVALID_REQUEST',
        field === 'message' ? 'Enter a question within the character limit.' : 'Check the language and conversation fields.')
    }
    if (active) throw new ApiError(429, 'ASSISTANT_BUSY', 'The assistant is answering another question. Try again shortly.')
    const now = Date.now()
    recent = recent.filter(time => now - time < windowMs)
    if (recent.length >= requestsPerWindow) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((recent[0] + windowMs - now) / 1000))))
      throw new ApiError(429, 'ASSISTANT_RATE_LIMIT', 'Too many questions in a short time. Wait a moment and try again.')
    }

    active = true
    const controller = new AbortController()
    const abort = () => controller.abort()
    res.once('close', abort)
    try {
      const chat = parsed.data
      const context = await findContext(chat.detectionId)
      if (controller.signal.aborted) return
      recent.push(Date.now())
      const reply = await ask(chat, context, controller.signal)
      if (!controller.signal.aborted) res.json({ success: true, data: { reply, language: chat.language } } satisfies VoiceChatResponse)
    } finally {
      active = false
      res.off('close', abort)
    }
  })

  return router
}
