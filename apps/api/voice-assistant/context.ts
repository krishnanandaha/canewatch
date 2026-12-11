import { Types } from 'mongoose'
import { z } from 'zod'
import { diseaseNames } from '../../../packages/contracts/index.js'
import { Jobs, Results } from '../db.js'
import { ApiError } from '../errors.js'

const score = z.number().min(0).max(1)
const report = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('healthy'), label: z.literal('healthy'), score }),
  z.object({
    outcome: z.literal('disease_detected'), label: z.enum(Object.keys(diseaseNames) as (keyof typeof diseaseNames)[]),
    score, guidance: z.object({ text: z.string().trim().min(1).max(500) }).nullish(),
  }),
  z.object({
    outcome: z.literal('inconclusive'), label: z.null(),
    reasonCode: z.enum(['NO_PLANT_DETECTED', 'UNSUITABLE_IMAGE', 'LOW_CONFIDENCE', 'UNSUPPORTED_CLASS']),
  }),
])

export type DetectionContext = {
  plant: 'Sugarcane'
  outcome: 'healthy' | 'disease_detected' | 'inconclusive'
  detectedAt: string
  disease?: string
  classifierScore?: number
  reason?: string
  recommendation?: string
}

const inconclusiveReasons = {
  NO_PLANT_DETECTED: 'No usable sugarcane leaf region was found.',
  UNSUITABLE_IMAGE: 'The photo was unsuitable for analysis.',
  LOW_CONFIDENCE: 'The classification did not meet its reporting threshold.',
  UNSUPPORTED_CLASS: 'The model’s strongest match was outside the validated results.',
}

export function makeDetectionContext(summary: unknown, createdAt: Date): DetectionContext {
  const parsed = report.safeParse(summary)
  if (!parsed.success || !Number.isFinite(createdAt?.getTime())) {
    throw new ApiError(409, 'ASSISTANT_INCOMPLETE_RESULT', 'This result is incomplete. Run a new leaf analysis and try again.')
  }
  const data = parsed.data
  const base = { plant: 'Sugarcane' as const, outcome: data.outcome, detectedAt: createdAt.toISOString() }
  if (data.outcome === 'inconclusive') return { ...base, reason: inconclusiveReasons[data.reasonCode] }
  if (data.outcome === 'healthy') return { ...base, classifierScore: data.score }
  return { ...base, disease: diseaseNames[data.label], classifierScore: data.score, recommendation: data.guidance?.text }
}

export async function loadDetectionContext(id: string): Promise<DetectionContext> {
  const jobId = new Types.ObjectId(id)
  if (!await Jobs.exists({ _id: jobId, kind: 'disease', status: 'succeeded' })) {
    throw new ApiError(404, 'ASSISTANT_NO_RESULT', 'Open a completed leaf analysis before asking about its result.')
  }
  const record = await Results.findOne({ jobId, kind: 'disease' }).select('summary createdAt').lean()
  if (!record) throw new ApiError(409, 'ASSISTANT_INCOMPLETE_RESULT', 'This result is incomplete. Run a new leaf analysis and try again.')
  return makeDetectionContext(record.summary, record.createdAt)
}
