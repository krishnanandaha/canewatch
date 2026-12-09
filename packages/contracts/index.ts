import { z } from 'zod'

export const kinds = ['disease', 'intrusion', 'crop'] as const
export const statuses = ['queued', 'running', 'succeeded', 'failed', 'deleting'] as const
export const kindSchema = z.enum(kinds)
export const statusSchema = z.enum(statuses)
export const idSchema = z.string().regex(/^[a-f0-9]{24}$/)
export const cropSchema = z.object({
  subjectType: z.enum(['field', 'plant']),
  subjectId: z.string().trim().min(1).max(64),
  captureDate: z.iso.date(),
})
export const diseaseNames = {
  red_rot: 'Red Rot', rust: 'Rust', yellow: 'Yellow Leaf', mosaic: 'Mosaic',
  smut: 'Smut', yellow_leaf_disease: 'Yellow Leaf Disease',
}
const namedDisease = z.enum(Object.keys(diseaseNames) as Array<keyof typeof diseaseNames>)
export const diseaseLabels = ['healthy', ...namedDisease.options] as const
const unit = z.number().min(0).max(1)
const millis = z.int().min(0).max(300_000)
const box = z.tuple([unit, unit, unit, unit]).refine(([x1, y1, x2, y2]) => x1 < x2 && y1 < y2)
export const plantRegion = z.object({ box, score: unit.nullable() })
const plantReason = z.enum(['NO_PLANT_DETECTED', 'UNSUITABLE_IMAGE'])
const plantFields = { plantRegion: plantRegion.nullable(), previewFile: z.literal('preview.jpg') }
const cropWorker = z.discriminatedUnion('outcome', [
  z.object({ ...plantFields, outcome: z.literal('detected'), reasonCode: z.null(), plantRegion }),
  z.object({ ...plantFields, outcome: z.literal('inconclusive'), reasonCode: plantReason, plantRegion: z.null() }),
])
const diseaseWorker = z.discriminatedUnion('outcome', [
  z.object({ ...plantFields, outcome: z.literal('healthy'), reasonCode: z.null(), label: z.literal('healthy'), score: unit, plantRegion }),
  z.object({
    ...plantFields, outcome: z.literal('disease_detected'), reasonCode: z.null(), label: namedDisease, score: unit, plantRegion,
  }),
  z.object({
    ...plantFields, outcome: z.literal('inconclusive'), reasonCode: z.enum(['NO_PLANT_DETECTED', 'UNSUITABLE_IMAGE', 'LOW_CONFIDENCE', 'UNSUPPORTED_CLASS']),
    score: unit.nullable(), label: z.null(),
  }),
])
const intrusionWorker = z.object({
  detected: z.boolean(), firstDetectionMs: millis.nullable(), durationMs: millis.positive(),
  confidenceThreshold: unit, annotatedFile: z.literal('annotated.mp4'),
  samples: z.array(z.object({ timeMs: millis, score: unit, box })).max(60),
}).refine(({ detected, firstDetectionMs, durationMs, confidenceThreshold, samples }) =>
  detected === (firstDetectionMs !== null) && detected === (samples.length > 0) &&
  (!detected || firstDetectionMs! <= durationMs) &&
  samples.every((sample, index) => sample.timeMs >= firstDetectionMs! && sample.timeMs <= durationMs &&
    sample.score >= confidenceThreshold && (!index || Math.floor(sample.timeMs / 5000) > Math.floor(samples[index - 1].timeMs / 5000))),
)
const workerFields = { schemaVersion: z.literal(1), jobId: idSchema, modelVersion: z.string().max(140) }
export const workerResult = z.discriminatedUnion('kind', [
  z.object({ ...workerFields, kind: z.literal('crop'), summary: cropWorker }),
  z.object({ ...workerFields, kind: z.literal('disease'), summary: diseaseWorker }),
  z.object({ ...workerFields, kind: z.literal('intrusion'), summary: intrusionWorker }),
])

export type Kind = z.infer<typeof kindSchema>
export type Status = z.infer<typeof statusSchema>
export type CropInput = z.infer<typeof cropSchema>
export type PlantRegion = z.infer<typeof plantRegion>
export type Guidance = { text: string; sourceUrl: string; contentVersion: number }
export type CropSummary = Omit<z.infer<typeof cropWorker>, 'previewFile'> & { previewAssetId: string }
export type DiseaseSummary = Omit<z.infer<typeof diseaseWorker>, 'previewFile'> & { previewAssetId: string; guidance: Guidance | null }
export type IntrusionSummary = Omit<z.infer<typeof intrusionWorker>, 'annotatedFile'> & { annotatedAssetId: string }
type ResultDetails = { schemaVersion: 1; createdAt: string }
export type Result = ResultDetails & (
  { kind: 'crop'; summary: CropSummary } |
  { kind: 'disease'; summary: DiseaseSummary } |
  { kind: 'intrusion'; summary: IntrusionSummary }
)
export type JobError = { code: string; message: string; retryable: boolean }
export type JobSummary = {
  id: string; kind: Kind; status: Status; displayName: string; attempt: number;
  createdAt: string; updatedAt: string; startedAt: string | null; finishedAt: string | null;
  progressPct: number | null; error: JobError | null;
}
export type JobDetail = JobSummary & { inputAssetId: string; modelVersion: string | null; cropInput: CropInput | null; result: Result | null }
export type Observation = CropInput & CropSummary & { jobId: string }
export type Alert = {
  id: string; jobId: string | null; kind: 'elephant_detected'; source: 'live_camera' | 'recorded_video';
  firstDetectionMs: number | null; createdAt: string; acknowledgedAt: string | null;
}
export const liveDetection = z.object({ boxes: z.array(z.object({ box, score: unit })).max(20) })
export type LiveFrame = z.infer<typeof liveDetection> & { alert: Alert | null }
export type Page<T> = { items: T[]; nextCursor: string | null }
export type Health = {
  app: 'ready'; database: 'ready' | 'unavailable'; storage: 'ready' | 'unavailable';
  models: Record<Kind, { ready: boolean; message: string }>;
  enabledDiseaseLabels: Array<typeof diseaseLabels[number]>;
}
