import { GoogleGenAI, ThinkingLevel, type GenerateContentParameters } from '@google/genai'
import { voiceReplyLimit, type VoiceChatRequest } from '../../../packages/contracts/voice-assistant.js'
import { ApiError } from '../errors.js'
import type { DetectionContext } from './context.js'
import { assistantInstructions } from './instructions.js'

const defaultModel = 'gemini-3.1-flash-lite'
const freeModels = new Set([defaultModel, 'gemini-3.5-flash-lite'])
type GenerateText = (parameters: GenerateContentParameters) => Promise<{ text?: string }>

function googleText(apiKey: string): GenerateText {
  const { models } = new GoogleGenAI({ apiKey, vertexai: false, httpOptions: { retryOptions: { attempts: 1 } } })
  return parameters => models.generateContent(parameters)
}

export function createGeminiService({
  apiKey = process.env.GEMINI_API_KEY,
  model = process.env.GEMINI_MODEL?.trim() || defaultModel,
  createTransport = googleText,
  timeoutMs = 15_000,
}: {
  apiKey?: string; model?: string; createTransport?: (apiKey: string) => GenerateText; timeoutMs?: number;
} = {}) {
  let generate: GenerateText | undefined
  return async (chat: VoiceChatRequest, detection: DetectionContext, clientSignal: AbortSignal): Promise<string> => {
    if (!apiKey?.trim()) {
      throw new ApiError(503, 'ASSISTANT_NOT_CONFIGURED', 'Voice assistant needs a Gemini API key on the CaneWatch server.')
    }
    if (!freeModels.has(model)) {
      throw new ApiError(503, 'ASSISTANT_MODEL_UNAVAILABLE', 'The server must select a supported Gemini Free-tier model.')
    }
    const timeout = AbortSignal.timeout(timeoutMs)
    const abortSignal = AbortSignal.any([clientSignal, timeout])
    const contents = chat.conversationHistory.flatMap(({ question, reply }) => [
      { role: 'user', parts: [{ text: question }] },
      { role: 'model', parts: [{ text: reply }] },
    ])
    contents.push({ role: 'user', parts: [{ text: chat.message }] })
    let text: string | undefined
    try {
      abortSignal.throwIfAborted()
      generate ??= createTransport(apiKey.trim())
      text = (await generate({ model, contents, config: {
        systemInstruction: assistantInstructions(chat.language, detection),
        maxOutputTokens: 650,
        thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
        abortSignal,
      } })).text?.trim()
    } catch (error) {
      const status = typeof error === 'object' && error && 'status' in error ? error.status : undefined
      if (timeout.aborted || status === 408 || status === 504) {
        throw new ApiError(504, 'ASSISTANT_TIMEOUT', 'Gemini is taking too long. Try again.')
      }
      if (status === 429) {
        throw new ApiError(429, 'ASSISTANT_QUOTA', 'Gemini’s free quota has been reached. Try again after the quota resets.')
      }
      if (status === 400 || status === 401 || status === 403 || status === 404) {
        throw new ApiError(503, 'ASSISTANT_MODEL_UNAVAILABLE', 'Gemini could not accept this key or model. Check the server’s Free-tier configuration.')
      }
      throw new ApiError(503, 'ASSISTANT_UNAVAILABLE', 'Could not reach Gemini. Check your connection and try again.')
    }
    if (!text) throw new ApiError(502, 'ASSISTANT_NO_REPLY', 'Gemini did not return an answer. Try rephrasing your question.')
    return text.length <= voiceReplyLimit ? text : text.slice(0, voiceReplyLimit - 1).trimEnd() + '…'
  }
}
