import express, { type NextFunction, type Request, type Response } from 'express'
import multer from 'multer'
import mongoose, { Types } from 'mongoose'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { loadEnvFile } from 'node:process'
import { z } from 'zod'
import { cropSchema, idSchema, kinds, kindSchema, statusSchema, type Health,
  type JobDetail, type JobSummary, type Kind, type Observation, type Result } from '../../packages/contracts/index.js'
import { Alerts, Assets, Jobs, Results, alertDto, connectDatabase, transaction, type AlertRecord, type JobRecord } from './db.js'
import { enabledDiseaseLabels, modelReadiness, probeModels, startRunner, stopRunner } from './runner.js'
import { assetPath, classifyFile, initStorage, promote, staging } from './storage.js'
import { ApiError } from './errors.js'
import { liveCamera, prewarmLiveCamera, stopLiveCamera } from './live-camera.js'
import { voiceAssistantRoutes } from './voice-assistant/routes.js'

if (existsSync('.env')) loadEnvFile()

const app = express()
const api = express.Router()
app.disable('x-powered-by')
let storageReady = false
let databaseReady = false

const missing = () => new ApiError(404, 'NOT_FOUND', 'This record could not be found.')
const conflict = (message: string) => new ApiError(409, 'CONFLICT', message)
const date = (value?: Date) => value?.toISOString() ?? null
const objectId = (value: unknown) => new Types.ObjectId(idSchema.parse(value))

api.use((req, res, next) => {
  const requestId = randomUUID()
  res.locals.requestId = requestId
  res.set({ 'X-Request-Id': requestId, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' })
  res.on('finish', () => {
    if (req.method !== 'GET' && req.method !== 'HEAD' || res.statusCode >= 400) {
      console.log(JSON.stringify({ event: 'request', requestId, method: req.method, route: req.route?.path ?? req.path, status: res.statusCode }))
    }
  })
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.get('Sec-Fetch-Site') === 'cross-site') {
    return next(new ApiError(403, 'CROSS_SITE_REQUEST', 'Open CaneWatch to make this change.'))
  }
  next()
})
api.use(express.json({ limit: '16kb' }))
api.get('/health', (_req, res) => {
  const models = Object.fromEntries(kinds.map(kind => [kind, modelReadiness(kind)])) as Health['models']
  const body: Health = { app: 'ready', database: databaseReady ? 'ready' : 'unavailable',
    storage: storageReady ? 'ready' : 'unavailable', models,
    enabledDiseaseLabels: models.disease.ready ? enabledDiseaseLabels : [] }
  res.status(databaseReady && storageReady ? 200 : 503).json(body)
})
api.use((_req, _res, next) => {
  next(databaseReady && storageReady ? undefined : new ApiError(503, 'DEPENDENCY_UNAVAILABLE', 'Local storage or database is unavailable.'))
})
api.use('/intrusion/live', liveCamera)
api.use('/voice-assistant', voiceAssistantRoutes())

function jobSummary(job: JobRecord, displayName: string): JobSummary {
  return { id: job._id.toHexString(), kind: job.kind, status: job.status, displayName,
    createdAt: date(job.createdAt)!, updatedAt: date(job.updatedAt)!, startedAt: date(job.startedAt),
    finishedAt: date(job.finishedAt), attempt: job.attempt, progressPct: job.progressPct ?? null,
    error: job.error ?? null }
}

async function summaryWithAsset(job: JobRecord) {
  return jobSummary(job, (await Assets.findById(job.inputAssetId).select('displayName').lean())?.displayName ?? 'Upload')
}

let uploading = 0
function acceptUpload(kind: Exclude<Kind, 'intrusion'>) {
  const receive = multer({ dest: staging, limits: {
    fileSize: 10 * 1024 ** 2, files: 1,
    fields: kind === 'crop' ? 3 : 0, fieldSize: 256, parts: kind === 'crop' ? 5 : 2,
  } }).single('file')
  return (req: Request, res: Response, next: NextFunction) => {
    if (!modelReadiness(kind).ready) return next(new ApiError(503, 'MODEL_UNAVAILABLE', modelReadiness(kind).message))
    if (uploading >= 3) return next(new ApiError(429, 'UPLOAD_BUSY', 'Too many uploads are in progress. Try again.'))
    uploading++
    receive(req, res, err => { uploading--; next(err) })
  }
}

for (const kind of ['crop', 'disease'] as const) {
  api.post(`/${kind}/uploads`, acceptUpload(kind), async (req, res) => {
    if (!req.file) throw new ApiError(400, 'MISSING_FILE', 'Choose one file to upload.')
    const file = req.file
    let promoted: string | undefined
    let committed = false
    try {
      const cropInput = kind === 'crop' ? cropSchema.strict().parse(req.body) : undefined
      const idempotencyKey = z.string().min(1).max(128).optional().parse(req.get('Idempotency-Key'))
      const mediaType = await classifyFile(file.path)
      if (!mediaType || mediaType === 'video/mp4') {
        throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Choose a JPEG or PNG photo.')
      }
      const jobId = new Types.ObjectId()
      const name = Array.from(basename(file.originalname.replaceAll('\\', '/')).replace(/[\x00-\x1f\x7f]/g, '')).slice(0, 180).join('') || 'Upload'
      const input = await promote(file.path, mediaType, jobId, name, 'input')
      promoted = input.storageKey
      const requestHash = createHash('sha256').update(JSON.stringify([kind, input.sha256, cropInput])).digest('hex')
      const reply = (summary: JobSummary) => res.location('/api/v1/jobs/' + summary.id).status(202).json(summary)
      const replay = async () => {
        if (!idempotencyKey) return null
        const existing = await Jobs.findOne({ idempotencyKey }).lean()
        if (!existing) return null
        if (existing.requestHash !== requestHash || existing.status === 'deleting') throw conflict('This upload key belongs to a different or deleted submission.')
        return summaryWithAsset(existing)
      }
      const existing = await replay()
      if (existing) return reply(existing)
      const now = new Date()
      const record: JobRecord = { _id: jobId, kind, inputAssetId: input._id, status: 'queued', attempt: 0,
        createdAt: now, updatedAt: now, nextRunAt: now, cropInput, idempotencyKey, requestHash }
      try {
        await transaction(async session => {
          await Assets.create([input], { session })
          await Jobs.create([record], { session })
        })
        committed = true
      } catch (cause) {
        if ((cause as { code?: number }).code === 11000) {
          const duplicate = await replay()
          if (duplicate) return reply(duplicate)
        }
        throw cause
      }
      reply(jobSummary(record, name))
    } finally {
      await rm(file.path, { force: true }).catch(() => {})
      if (promoted && !committed) {
        // An uncertain transaction outcome leaves the file for orphan reconciliation.
        const referenced = await Assets.exists({ storageKey: promoted }).catch(() => true)
        if (!referenced) await rm(assetPath(promoted), { force: true }).catch(() => {})
      }
    }
  })
}

const pageSchema = {
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().min(1).max(700).regex(/^[a-zA-Z0-9_-]+$/).optional(),
}
function pagination(namespace: string, key: string, filters: object, cursor?: string) {
  const fingerprint = createHash('sha256').update(JSON.stringify([namespace, filters])).digest('hex')
  const make = (entry: string, id: Types.ObjectId) => Buffer.from(JSON.stringify([fingerprint, entry, id.toHexString()])).toString('base64url')
  if (!cursor) return { match: {}, make }
  try {
    const [binding, entry, tail] = z.tuple([z.literal(fingerprint), z.string(), idSchema])
      .parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')))
    void binding
    const value = key === 'createdAt' ? new Date(z.iso.datetime().parse(entry)) : z.iso.date().parse(entry)
    return { match: { $or: [{ [key]: { $lt: value } }, { [key]: value, _id: { $lt: objectId(tail) } }] }, make }
  } catch { throw new ApiError(400, 'INVALID_CURSOR', 'This page link is invalid for the selected filters.') }
}

api.get('/jobs', async (req, res) => {
  const { kind, status, limit, cursor } = z.object({ ...pageSchema, kind: kindSchema.optional(),
    status: statusSchema.exclude(['deleting']).optional() }).strict().parse(req.query)
  const page = pagination('jobs', 'createdAt', { kind, status }, cursor)
  const all = await Jobs.find({ ...page.match, status: status ?? { $ne: 'deleting' }, ...(kind ? { kind } : {}) })
    .sort({ createdAt: -1, _id: -1 }).limit(limit + 1).lean()
  const jobs = all.slice(0, limit)
  const assets = await Assets.find({ _id: { $in: jobs.map(job => job.inputAssetId) } }).select('displayName').lean()
  const names = new Map(assets.map(asset => [asset._id.toHexString(), asset.displayName]))
  const last = jobs.at(-1)
  res.json({ items: jobs.map(job => jobSummary(job, names.get(job.inputAssetId.toHexString()) ?? 'Upload')),
    nextCursor: all.length > limit && last ? page.make(last.createdAt.toISOString(), last._id) : null })
})
api.get('/jobs/:id', async (req, res) => {
  const job = await Jobs.findOne({ _id: objectId(req.params.id), status: { $ne: 'deleting' } }).lean()
  if (!job) throw missing()
  const result = job.status === 'succeeded' ? await Results.findOne({ jobId: job._id }).lean() : null
  const detail: JobDetail = { ...await summaryWithAsset(job), inputAssetId: job.inputAssetId.toHexString(),
    modelVersion: job.modelVersion ?? null, cropInput: job.cropInput ?? null,
    result: result ? { kind: result.kind, schemaVersion: result.schemaVersion, summary: result.summary, createdAt: result.createdAt.toISOString() } as Result : null }
  res.json(detail)
})
api.post('/jobs/:id/retry', async (req, res) => {
  const id = objectId(req.params.id)
  const now = new Date()
  const job = await Jobs.findOneAndUpdate({ _id: id, status: 'failed', attempt: { $lt: 3 }, 'error.retryable': true }, {
    $set: { status: 'queued', updatedAt: now, nextRunAt: now },
    $unset: { error: 1, finishedAt: 1, startedAt: 1, progressPct: 1 },
  }, { returnDocument: 'after' }).lean()
  if (!job) {
    if (!await Jobs.exists({ _id: id, status: { $ne: 'deleting' } })) throw missing()
    throw conflict('This analysis cannot be retried.')
  }
  res.status(202).json(await summaryWithAsset(job))
})
api.delete('/jobs/:id', async (req, res) => {
  const id = objectId(req.params.id)
  const updated = await Jobs.updateOne({ _id: id, status: { $ne: 'running' } }, { $set: { status: 'deleting', updatedAt: new Date() } })
  if (!updated.matchedCount) {
    if (!await Jobs.exists({ _id: id })) throw missing()
    throw conflict('Wait for analysis to finish before deleting it.')
  }
  res.status(202).json({ id: id.toHexString(), status: 'deleting' })
})

const subject = cropSchema.pick({ subjectId: true, subjectType: true })
api.get('/crop/observations', async (req, res) => {
  const { limit, cursor, subjectId, subjectType, from, to } = subject.extend({
    ...pageSchema, from: z.iso.date().optional(), to: z.iso.date().optional(),
  }).strict().parse(req.query)
  if (from && to && from > to) throw new ApiError(400, 'INVALID_DATE_RANGE', 'The start date must be on or before the end date.')
  const key = 'cropInput.captureDate'
  const page = pagination('crop', key, { subjectId, subjectType, from, to }, cursor)
  const filter = from || to ? { [key]: { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) } } : {}
  const all = await Jobs.find({ ...page.match, kind: 'crop', status: 'succeeded',
    'cropInput.subjectId': subjectId, 'cropInput.subjectType': subjectType, ...filter }).sort({ [key]: -1, _id: -1 }).limit(limit + 1).lean()
  const jobs = all.slice(0, limit)
  const results = await Results.find({ jobId: { $in: jobs.map(job => job._id) }, kind: 'crop' }).lean()
  const byJob = new Map(results.map(result => [result.jobId.toHexString(), result.summary as Observation]))
  const last = jobs.at(-1)
  res.json({
    items: jobs.flatMap(job => {
      const jobId = job._id.toHexString()
      const result = byJob.get(jobId)
      return result ? [{ ...result, ...job.cropInput!, jobId }] : []
    }),
    nextCursor: all.length > limit && last ? page.make(last.cropInput!.captureDate, last._id) : null,
  })
})

api.get('/alerts', async (req, res) => {
  const { cursor, limit, acknowledged } = z.object({ ...pageSchema, acknowledged: z.enum(['true', 'false']).optional() }).strict().parse(req.query)
  const page = pagination('alerts', 'createdAt', { acknowledged }, cursor)
  const entries = await Alerts.aggregate<AlertRecord>([
    { $match: { ...page.match, ...(acknowledged ? { acknowledgedAt: { $exists: acknowledged === 'true' } } : {}) } },
    { $sort: { createdAt: -1, _id: -1 } },
    { $lookup: { from: 'jobs', localField: 'jobId', foreignField: '_id', as: 'job' } },
    { $match: { $or: [{ source: 'live_camera' }, { 'job.status': 'succeeded' }] } },
    { $limit: limit + 1 },
  ])
  const alerts = entries.slice(0, limit)
  const last = alerts.at(-1)
  res.json({ items: alerts.map(alertDto),
    nextCursor: entries.length > limit && last ? page.make(last.createdAt.toISOString(), last._id) : null })
})
api.patch('/alerts/:id', async (req, res) => {
  z.object({ acknowledged: z.literal(true) }).strict().parse(req.body)
  const id = objectId(req.params.id)
  const alert = await transaction(async session => {
    const entry = await Alerts.findById(id).session(session).lean()
    if (!entry || (entry.source !== 'live_camera' &&
      (!entry.jobId || !await Jobs.exists({ _id: entry.jobId, status: 'succeeded' }).session(session)))) throw missing()
    if (entry.acknowledgedAt) return entry
    return Alerts.findByIdAndUpdate(id, { $set: { acknowledgedAt: new Date() } }, { session, returnDocument: 'after' }).orFail().lean()
  })
  res.json(alertDto(alert))
})

api.get('/assets/:id', async (req, res, next) => {
  const entry = await Assets.findOne({ _id: objectId(req.params.id), state: 'ready' }).lean()
  if (!entry || !await Jobs.exists({ _id: entry.jobId, status: entry.purpose === 'input' ? { $ne: 'deleting' } : 'succeeded' })) throw missing()
  const range = req.get('Range')
  let start = 0
  let end = entry.byteSize - 1
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range)
    if (match?.[1]) {
      start = Number(match[1])
      if (match[2]) end = Math.min(end, Number(match[2]))
    } else if (match?.[2]) start = Math.max(0, entry.byteSize - Number(match[2]))
    if (!match || (!match[1] && !match[2]) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) {
      res.set('Content-Range', `bytes */${entry.byteSize}`)
      throw new ApiError(416, 'INVALID_RANGE', 'This media range is unavailable.')
    }
    res.status(206).set('Content-Range', `bytes ${start}-${end}/${entry.byteSize}`)
  }
  res.set({ 'Content-Type': entry.mediaType, 'Content-Length': String(end - start + 1), 'Accept-Ranges': 'bytes' })
  if (req.method === 'HEAD') return res.end()
  const stream = createReadStream(assetPath(entry.storageKey), { start, end })
  stream.on('error', next)
  res.on('close', () => stream.destroy())
  stream.pipe(res)
})
api.use((_req, _res, next) => next(missing()))
api.use((cause: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) return next(cause)
  res.removeHeader('Content-Length')
  let error = new ApiError(500, 'INTERNAL_ERROR', 'Something went wrong. Try again.')
  if (cause instanceof ApiError) error = cause
  else if (cause instanceof z.ZodError) {
    const issue = cause.issues[0]
    error = new ApiError(400, 'INVALID_REQUEST', issue?.path.length ? `Check ${issue.path.join('.')}.` : 'Check the submitted fields.')
  } else if (cause instanceof multer.MulterError) error = cause.code === 'LIMIT_FILE_SIZE'
    ? new ApiError(413, 'UPLOAD_TOO_LARGE', 'The file exceeds the upload limit.')
    : new ApiError(400, 'INVALID_MULTIPART', 'Send one file and the requested form fields.')
  else if ((cause as { type?: string }).type === 'entity.too.large') error = new ApiError(413, 'UPLOAD_TOO_LARGE', 'The request exceeds the size limit.')
  else if (cause instanceof SyntaxError) error = new ApiError(400, 'INVALID_REQUEST', 'The request body could not be read.')
  else if ((cause as NodeJS.ErrnoException).code === 'ENOSPC') error = new ApiError(503, 'STORAGE_EXHAUSTED', 'Local storage is full.')
  if (error.status === 500) console.error(JSON.stringify({ event: 'request_error', requestId: res.locals.requestId, detail: (cause as Error).name }))
  res.status(error.status).json({ error: { code: error.code, message: error.message, details: null, requestId: res.locals.requestId } })
})
// Let the voice endpoint use the same body limits, origin checks, and error handling as v1.
app.use(['/api/v1', /^\/api(?=\/voice-assistant(?:\/|$))/], api)
app.use('/api', (_req, res) => res.sendStatus(404))
const web = resolve('dist')
app.use(express.static(web))
app.get(/.*/, (_req, res) => res.sendFile(resolve(web, 'index.html')))

let closed = false
mongoose.connection.on('disconnected', () => { databaseReady = false })
mongoose.connection.on('reconnected', () => { databaseReady = true })
async function initialize() {
  try {
    await initStorage()
    storageReady = true
    void probeModels().then(() => { if (!closed) prewarmLiveCamera() })
  } catch { console.error('Local storage could not be initialized') }
  while (!closed) {
    try {
      await connectDatabase()
      databaseReady = true
      if (storageReady) startRunner()
      return
    } catch {
      console.error('Waiting for the local MongoDB replica set')
      await new Promise(resolve => setTimeout(resolve, 3000))
    }
  }
}
const server = app.listen(Number(process.env.API_PORT ?? 3000), process.env.API_HOST ?? '127.0.0.1', () => {
  console.log('CaneWatch HTTP listener ready')
  void initialize()
})
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, async () => {
  closed = true
  server.close()
  stopLiveCamera()
  await stopRunner()
  await mongoose.disconnect()
})
