import { z } from 'zod'
import { idSchema } from './index.js'

export const voiceLanguages = ['en', 'kn'] as const
export const voiceHistoryLimit = 3
export const voiceQuestionLimit = 500
export const voiceReplyLimit = 1000

const question = z.string().trim().min(1).max(voiceQuestionLimit)
const exchange = z.strictObject({
  question,
  reply: z.string().trim().min(1).max(voiceReplyLimit),
})

export const voiceChatRequest = z.strictObject({
  detectionId: idSchema,
  language: z.enum(voiceLanguages),
  message: question,
  conversationHistory: z.array(exchange).max(voiceHistoryLimit).default([]),
})

export type VoiceLanguage = typeof voiceLanguages[number]
export type VoiceExchange = z.infer<typeof exchange>
export type VoiceChatRequest = z.infer<typeof voiceChatRequest>
export type VoiceChatResponse = { success: true; data: { reply: string; language: VoiceLanguage } }
