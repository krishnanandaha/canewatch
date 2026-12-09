import mongoose, { Schema, Types } from 'mongoose'
import { kinds, statuses, type Alert, type CropInput, type JobError, type Kind, type Result, type Status } from '../../packages/contracts/index.js'

const objectId = Schema.Types.ObjectId
const bare = { _id: false, versionKey: false } as const
const crop = new Schema<CropInput>({
  subjectType: { type: String, enum: ['field', 'plant'], required: true },
  subjectId: { type: String, required: true, maxlength: 64 },
  captureDate: { type: String, required: true },
}, bare)
const error = new Schema<JobError>({ code: String, message: String, retryable: Boolean }, bare)
const region = new Schema({ box: [Number], score: Number }, bare)
const sample = new Schema({ timeMs: Number, score: Number, box: [Number] }, bare)
const guidance = new Schema({ text: String, sourceUrl: String, contentVersion: Number }, bare)
const summary = new Schema({
  outcome: String, reasonCode: String, plantRegion: region, previewAssetId: String,
  label: String, score: Number, guidance,
  detected: Boolean, firstDetectionMs: Number, durationMs: Number, confidenceThreshold: Number,
  annotatedAssetId: String, samples: { type: [sample], default: undefined },
}, bare)

export interface JobRecord {
  _id: Types.ObjectId; kind: Kind; inputAssetId: Types.ObjectId; status: Status; attempt: number;
  nextRunAt: Date; createdAt: Date; updatedAt: Date; startedAt?: Date; finishedAt?: Date;
  leaseUntil?: Date; leaseToken?: string; modelVersion?: string; progressPct?: number; error?: JobError;
  cropInput?: CropInput; requestHash?: string; idempotencyKey?: string;
}
export interface AssetRecord {
  _id: Types.ObjectId; jobId: Types.ObjectId; storageKey: string; displayName: string;
  mediaType: string; byteSize: number; sha256: string; createdAt: Date;
  purpose: 'input' | 'photo_preview' | 'annotated_video'; state: 'staging' | 'ready';
}
interface ResultRecord {
  _id: Types.ObjectId; jobId: Types.ObjectId; kind: Kind; schemaVersion: 1;
  summary: Result['summary']; createdAt: Date;
}
export interface AlertRecord {
  _id: Types.ObjectId; jobId?: Types.ObjectId; kind: 'elephant_detected'; source?: Alert['source'];
  firstDetectionMs?: number; createdAt: Date; acknowledgedAt?: Date; modelVersion?: string;
}
const jobSchema = new Schema<JobRecord>({
  kind: { type: String, enum: kinds, required: true }, inputAssetId: { type: objectId, required: true },
  status: { type: String, enum: statuses, required: true }, attempt: { type: Number, required: true },
  nextRunAt: Date, createdAt: Date, updatedAt: Date, startedAt: Date, finishedAt: Date,
  leaseToken: String, leaseUntil: Date, progressPct: Number, modelVersion: String, error,
  cropInput: crop, idempotencyKey: String, requestHash: String,
}, { versionKey: false })
jobSchema.index({ status: 1, nextRunAt: 1, createdAt: 1 })
jobSchema.index({ status: 1, leaseUntil: 1 })
jobSchema.index({ createdAt: -1, _id: -1 })
jobSchema.index({ kind: 1, createdAt: -1, _id: -1 })
jobSchema.index({ idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } })
jobSchema.index({ kind: 1, status: 1, 'cropInput.subjectType': 1, 'cropInput.subjectId': 1, 'cropInput.captureDate': -1, _id: -1 })
const assetSchema = new Schema<AssetRecord>({
  jobId: { type: objectId, index: true, required: true }, storageKey: { type: String, unique: true, required: true },
  displayName: String, mediaType: String, byteSize: Number, sha256: String, createdAt: Date,
  purpose: { type: String, enum: ['input', 'photo_preview', 'annotated_video'] },
  state: { type: String, enum: ['staging', 'ready'] },
}, { versionKey: false })
const resultSchema = new Schema<ResultRecord>({
  jobId: { type: objectId, unique: true, required: true }, kind: { type: String, enum: kinds },
  schemaVersion: Number, summary, createdAt: Date,
}, { versionKey: false })
const alertSchema = new Schema<AlertRecord>({
  jobId: objectId, kind: { type: String, enum: ['elephant_detected'], required: true },
  source: { type: String, enum: ['live_camera', 'recorded_video'] },
  firstDetectionMs: Number, createdAt: Date, acknowledgedAt: Date, modelVersion: String,
}, { versionKey: false })
alertSchema.index({ jobId: 1 }, { name: 'jobId_recorded', unique: true, partialFilterExpression: { jobId: { $type: 'objectId' } } })
alertSchema.index({ createdAt: -1, _id: -1 })

export const Jobs = mongoose.model('Job', jobSchema)
export const Assets = mongoose.model('Asset', assetSchema)
export const Results = mongoose.model('Result', resultSchema)
export const Alerts = mongoose.model('Alert', alertSchema)

export function alertDto(alert: AlertRecord): Alert {
  return {
    id: alert._id.toHexString(), jobId: alert.jobId?.toHexString() ?? null, kind: alert.kind,
    source: alert.source ?? 'recorded_video', firstDetectionMs: alert.firstDetectionMs ?? null,
    createdAt: alert.createdAt.toISOString(), acknowledgedAt: alert.acknowledgedAt?.toISOString() ?? null,
  }
}

export async function connectDatabase() {
  await mongoose.connect(process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/sugarcane?replicaSet=rs0', {
    serverSelectionTimeoutMS: 3500,
  })
  await Promise.all([Jobs.init(), Assets.init(), Results.init(), Alerts.init()])
  const indexes = await Alerts.collection.indexes()
  if (indexes.some(index => index.name === 'jobId_1' && index.unique && index.key.jobId === 1)) {
    // The replacement index keeps recorded alerts unique and permits live alerts without jobs.
    await Alerts.collection.dropIndex('jobId_1').catch((error: { code?: number }) => {
      if (error.code !== 27) throw error
    })
  }
  await mongoose.connection.transaction(async session => { await Jobs.findOne().session(session) })
}

export const transaction = mongoose.connection.transaction.bind(mongoose.connection)
