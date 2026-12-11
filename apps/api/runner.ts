import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { diseaseLabels, workerResult, type Guidance, type JobError, type Kind } from '../../packages/contracts/index.js'
import { Alerts, Assets, Jobs, Results, transaction, type JobRecord } from './db.js'
import { assetPath, classifyFile, dataRoot, modelManifest, promote, staging, assetRoot } from './storage.js'
import pins from '../../workers/ai/models.json'

const worker = resolve('workers/ai/worker.py')
const python = process.env.AI_PYTHON_BIN ?? resolve('.venv/bin/python')
const diseaseModel = z.enum(['pinned', 'tuned']).parse(process.env.DISEASE_MODEL ?? 'pinned')
export const versions = {
  crop: pins.plant.revision,
  disease: `${pins.plant.revision}+${pins.disease.revision}`,
  intrusion: pins.elephant.revision,
}
const labelRegistry = z.array(z.enum(diseaseLabels))
export const enabledDiseaseLabels = labelRegistry.parse((process.env.ENABLED_DISEASE_LABELS ?? '').split(',').filter(Boolean))
const yellowLeafGuidance: Guidance = {
  text: 'Use disease-free planting material when replanting.',
  sourceUrl: 'https://agritech.tnau.ac.in/crop_protection/sugarcane_diseases/sugarcane_d1.html',
  contentVersion: 1,
}
const guidance: Record<Exclude<typeof diseaseLabels[number], 'healthy'>, Guidance> = {
  red_rot: {
    text: 'Keep affected cane out of planting material.',
    sourceUrl: 'https://agritech.tnau.ac.in/crop_protection/sugarcane_diseases/sugarcane_d4.html',
    contentVersion: 1,
  },
  rust: {
    text: 'Choose a locally recommended rust-resistant sugarcane variety.',
    sourceUrl: 'https://agritech.tnau.ac.in/crop_protection/sugarcane_diseases/sugarcane_d3.html',
    contentVersion: 1,
  },
  mosaic: {
    text: 'Use virus-free planting material for the next crop.',
    sourceUrl: 'https://www.mdpi.com/2076-2607/9/9/1984',
    contentVersion: 1,
  },
  smut: {
    text: 'Ask your extension office about removing affected plants.',
    sourceUrl: 'https://agritech.tnau.ac.in/crop_protection/sugarcane_diseases/sugarcane_d2.html',
    contentVersion: 1,
  },
  yellow: yellowLeafGuidance,
  yellow_leaf_disease: yellowLeafGuidance,
}
const probeSchema = z.object({
  plant: z.object({ ready: z.boolean() }), disease: z.discriminatedUnion('ready', [
    z.object({ ready: z.literal(true), version: z.string().min(1).max(140), labels: labelRegistry }),
    z.object({ ready: z.literal(false) }),
  ]), elephant: z.object({ ready: z.boolean() }),
})
let probe = { plant: { ready: false }, disease: { ready: false }, elephant: { ready: false } }
let probing = true

export function modelReadiness(kind: Kind) {
  const ready = kind === 'intrusion' ? probe.elephant.ready : probe.plant.ready && (kind !== 'disease' || probe.disease.ready)
  return { ready, message: ready ? 'Ready for analysis.' : probing ? 'Checking model files…' : 'The required local model is unavailable.' }
}

const messages: Record<string, string> = {
  FAILED_VALIDATION: 'The file could not be decoded within the media limits.',
  MODEL_UNAVAILABLE: 'The required local model is unavailable.',
  INFERENCE_FAILED: 'Analysis could not be completed. Try again.',
  PROCESSING_TIMEOUT: 'This analysis exceeded the processing time limit.',
  STORAGE_EXHAUSTED: 'Local storage is full.',
  LEASE_EXPIRED: 'Processing was interrupted. This analysis can be retried.',
}
function jobError(code: string, attempt: number, message?: string): JobError {
  return { code, message: message || messages[code], retryable: attempt < 3 && !['FAILED_VALIDATION', 'MODEL_UNAVAILABLE'].includes(code) }
}

export function killWorker(child: ChildProcess) {
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    try {
      if (process.platform === 'win32') child.kill('SIGKILL')
      else process.kill(-child.pid, 'SIGKILL')
    }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') console.error('Worker termination failed') }
  }
}

export function spawnWorker(argument: string, readInput = false) {
  const options = {
    detached: process.platform !== 'win32',
    windowsHide: true,
    env: {
      PATH: process.env.PATH, LANG: 'C.UTF-8', SUGARCANE_DATA_ROOT: dataRoot,
      SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
      DISEASE_MODEL: diseaseModel,
      YOLO_CONFIG_DIR: join(dataRoot, 'yolo'), MPLCONFIGDIR: join(dataRoot, 'matplotlib'),
      OMP_NUM_THREADS: '3', OPENBLAS_NUM_THREADS: '1', PYTHONUNBUFFERED: '1',
    },
  }
  return readInput
    ? spawn(python, [worker, argument], { ...options, stdio: ['pipe', 'pipe', 'pipe'] })
    : spawn(python, [worker, argument], { ...options, stdio: ['ignore', 'pipe', 'pipe'] })
}

function runWorker(argument: string, maxMs: number) {
  const child = spawnWorker(argument)
  const timerStop = () => killWorker(child)
  let timedOut = false
  let stdout = ''
  const done = new Promise<{ code: number | null; timedOut: boolean; stdout: string }>((done, reject) => {
    const timeout = setTimeout(() => { timedOut = true; timerStop() }, maxMs)
    child.stdout.on('data', buffer => { if (stdout.length < 8192) stdout += buffer.toString().slice(0, 8192 - stdout.length) })
    child.stderr.resume()
    child.once('error', error => { clearTimeout(timeout); reject(error) })
    child.once('close', code => { clearTimeout(timeout); done({ code, stdout, timedOut }) })
  })
  return { done, stop: timerStop }
}

export async function probeModels() {
  await mkdir(join(dataRoot, 'yolo'), { recursive: true })
  try {
    const result = await runWorker('--probe', 90_000).done
    if (result.code === 0) {
      const line = result.stdout.trim().split('\n').at(-1)!
      const metadata = JSON.parse(line)
      const checks = probeSchema.parse(metadata)
      const disease = checks.disease
      if (disease.ready) {
        if (enabledDiseaseLabels.some(label => !disease.labels.includes(label))) {
          checks.disease = { ready: false }
          console.error('The loaded classifier does not support every enabled disease label')
        } else versions.disease = disease.version
      }
      probe = checks
      console.log(JSON.stringify({ event: 'model_probe', checks: metadata, versions }))
    } else console.error('Model probe exited without a usable result')
  } catch { console.error('Model probe could not start or returned an invalid result') }
  finally { probing = false }
}

async function boundedJson(path: string, maxSize: number) {
  const info = await lstat(path)
  if (!info.isFile() || info.size > maxSize) throw new Error('Invalid worker output')
  return JSON.parse(await readFile(path, 'utf8'))
}

const workerFailure = z.object({
  code: z.enum(['FAILED_VALIDATION', 'MODEL_UNAVAILABLE', 'INFERENCE_FAILED', 'STORAGE_EXHAUSTED']),
  message: z.string().max(170),
})

async function execute(job: JobRecord) {
  const jobId = job._id.toHexString()
  const holder = { _id: job._id, status: 'running' as const, leaseToken: job.leaseToken }
  const attemptPath = join(staging, 'job-' + jobId + '-' + job.leaseToken)
  const modelVersion = versions[job.kind]
  const started = Date.now()
  let child: ReturnType<typeof runWorker> | undefined
  let lostLease = false
  let error = jobError('INFERENCE_FAILED', job.attempt)
  let published = false
  const renew = setInterval(async () => {
    try {
      const result = await Jobs.updateOne({ ...holder, leaseUntil: { $gt: new Date() } }, { $set: { leaseUntil: new Date(Date.now() + 60_000) } })
      if (result.matchedCount) return
    } catch { /* A disconnected runner cannot guarantee its lease. */ }
    lostLease = true
    child?.stop()
  }, 15_000)
  try {
    if (!modelReadiness(job.kind).ready) {
      error = jobError('MODEL_UNAVAILABLE', job.attempt)
      return
    }
    const asset = await Assets.findById(job.inputAssetId).orFail().lean()
    await mkdir(attemptPath)
    const request = join(attemptPath, 'request.json')
    await writeFile(request, JSON.stringify({
      schemaVersion: 1, jobId, kind: job.kind, inputPath: assetPath(asset.storageKey),
      outputDir: attemptPath, modelPath: modelManifest, modelVersion, enabledLabels: enabledDiseaseLabels,
    }))
    const timeout = job.kind === 'intrusion' ? Number(process.env.VIDEO_TIMEOUT_MS ?? 1_200_000) : Number(process.env.PHOTO_TIMEOUT_MS ?? 60_000)
    if (lostLease || stopping) return
    child = runWorker(request, timeout)
    stopActive = child.stop
    const execution = await child.done
    if (lostLease || stopping) return
    if (execution.timedOut) {
      error = jobError('PROCESSING_TIMEOUT', job.attempt)
      return
    }
    if (execution.code !== 0) {
      const failure = workerFailure.parse(await boundedJson(join(attemptPath, 'error.json'), 2048))
      error = jobError(failure.code, job.attempt, failure.message)
      return
    }
    const result = workerResult.parse(await boundedJson(join(attemptPath, 'result.json'), 256 * 1024))
    if (result.jobId !== jobId || result.kind !== job.kind || result.modelVersion !== modelVersion) throw new Error('Mismatched worker result')
    const isVideo = result.kind === 'intrusion'
    const file = join(attemptPath, isVideo ? result.summary.annotatedFile : result.summary.previewFile)
    const type = isVideo ? 'video/mp4' : 'image/jpeg'
    if (await classifyFile(file) !== type) throw new Error('Unexpected worker media signature')
    const output = await promote(file, type, job._id, isVideo ? 'annotated.mp4' : 'preview.jpg', isVideo ? 'annotated_video' : 'photo_preview')
    const outputId = output._id.toHexString()
    const summary = (() => {
      if (result.kind === 'intrusion') {
        const { annotatedFile, ...details } = result.summary
        return { ...details, annotatedAssetId: outputId }
      }
      if (result.kind === 'crop') {
        const { previewFile, ...details } = result.summary
        return { ...details, previewAssetId: outputId }
      }
      const { previewFile, ...details } = result.summary
      if (details.label && !enabledDiseaseLabels.includes(details.label)) throw new Error('Worker used an unapproved class')
      return { ...details, previewAssetId: outputId, guidance: details.outcome === 'disease_detected' ? guidance[details.label] : null }
    })()
    const now = new Date()
    await transaction(async session => {
      const updated = await Jobs.updateOne({ ...holder, leaseUntil: { $gt: now } }, {
        $set: { status: 'succeeded', finishedAt: now, updatedAt: now, modelVersion, progressPct: 100 },
        $unset: { leaseUntil: 1, leaseToken: 1 },
      }, { session })
      if (!updated.matchedCount) throw new Error('Lease expired before publication')
      await Assets.create([output], { session })
      await Results.create([{ jobId, kind: result.kind, schemaVersion: 1, summary, createdAt: now }], { session })
      if (result.kind === 'intrusion' && result.summary.detected) await Alerts.create([{
        jobId, kind: 'elephant_detected', firstDetectionMs: result.summary.firstDetectionMs!, createdAt: now,
      }], { session })
    })
    published = true
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOSPC') error = jobError('STORAGE_EXHAUSTED', job.attempt)
    console.error(JSON.stringify({ event: 'job_interrupted', jobId, kind: job.kind, detail: (cause as Error).name }))
  } finally {
    clearInterval(renew)
    stopActive = undefined
    await rm(attemptPath, { recursive: true, force: true }).catch(() => {})
    if (!published && !lostLease) {
      const failure = stopping ? jobError('LEASE_EXPIRED', job.attempt) : error
      await Jobs.updateOne({ ...holder, leaseUntil: { $gt: new Date() } }, {
        $set: { status: 'failed', error: failure, finishedAt: new Date(), updatedAt: new Date(), modelVersion },
        $unset: { leaseToken: 1, leaseUntil: 1 },
      })
    }
    console.log(JSON.stringify({ event: 'job_finished', jobId, kind: job.kind, attempt: job.attempt,
      durationMs: Date.now() - started, errorCode: published ? null : error.code, modelVersion }))
  }
}

async function reconcile() {
  const now = new Date()
  for (const retryable of [true, false]) {
    await Jobs.updateMany({ status: 'running', leaseUntil: { $lte: now }, attempt: retryable ? { $lt: 3 } : { $gte: 3 } }, {
      $set: { status: 'failed', error: jobError('LEASE_EXPIRED', retryable ? 1 : 3), finishedAt: now, updatedAt: now },
      $unset: { leaseToken: 1, leaseUntil: 1 },
    })
  }
  for (const job of await Jobs.find({ status: 'deleting' }).limit(25).lean()) {
    const keys = await Assets.find({ jobId: job._id }).select('storageKey').lean()
    await Promise.all(keys.map(asset => rm(assetPath(asset.storageKey), { force: true })))
    await transaction(async session => {
      await Assets.deleteMany({ jobId: job._id }).session(session)
      await Results.deleteOne({ jobId: job._id }).session(session)
      await Alerts.deleteOne({ jobId: job._id }).session(session)
      await Jobs.deleteOne({ _id: job._id, status: 'deleting' }).session(session)
    })
  }
}

async function removeOrphans() {
  const cutoff = Date.now() - 3_600_000
  for (const file of await readdir(staging)) {
    const path = join(staging, file)
    const info = await lstat(path).catch(() => null)
    if (!info || info.mtimeMs >= cutoff) continue
    const match = /^job-([a-f0-9]{24})-(.+)$/.exec(file)
    if (!match || !await Jobs.exists({ _id: match[1], status: 'running', leaseToken: match[2] })) {
      await rm(path, { recursive: true, force: true })
    }
  }
  for (const file of await readdir(assetRoot)) {
    const path = assetPath(file)
    const info = await lstat(path).catch(() => null)
    if (info && info.mtimeMs < cutoff && !await Assets.exists({ storageKey: file })) await rm(path, { force: true })
  }
}

let stopping = false
let stopActive: (() => void) | undefined
let cycle: Promise<void> | undefined
let timer: NodeJS.Timeout | undefined
let lastReconcile = 0
let lastCleanup = 0
export function startRunner() {
  const tick = async () => {
    const now = Date.now()
    if (now - lastReconcile >= 10_000) {
      await reconcile()
      lastReconcile = now
    }
    if (now - lastCleanup >= 300_000) {
      await removeOrphans()
      lastCleanup = now
    }
    if (probing || stopping) return
    const job = await Jobs.findOneAndUpdate({ status: 'queued', nextRunAt: { $lte: new Date() } }, {
      $set: { status: 'running', startedAt: new Date(), updatedAt: new Date(),
        leaseUntil: new Date(Date.now() + 60_000), leaseToken: randomUUID() },
      $inc: { attempt: 1 },
    }, { sort: { nextRunAt: 1, createdAt: 1 }, returnDocument: 'after' }).lean()
    if (job) await execute(job)
  }
  const schedule = () => {
    if (!cycle && !stopping) {
      cycle = tick().catch(() => console.error('Job runner cycle failed')).finally(() => { cycle = undefined })
    }
  }
  timer = setInterval(schedule, 700)
  schedule()
}

export async function stopRunner() {
  stopping = true
  clearInterval(timer)
  const grace = setTimeout(() => stopActive?.(), 3000)
  try { await cycle }
  finally { clearTimeout(grace) }
}
