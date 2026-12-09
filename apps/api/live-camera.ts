import { randomUUID } from 'node:crypto'
import { Router, raw } from 'express'
import { liveDetection, type Alert, type LiveFrame } from '../../packages/contracts/index.js'
import { Alerts, alertDto } from './db.js'
import { ApiError } from './errors.js'
import { killWorker, modelReadiness, spawnWorker, versions } from './runner.js'

const idleTimeout = 45_000
const clearIntervalMs = 5000
const frameInterval = 300
type Boxes = LiveFrame['boxes']
type Session = {
  id: string; idle?: NodeJS.Timeout; busy: boolean; lastFrame: number; alert: Alert | null; clearSince: number | null;
}
type Detector = {
  child: ReturnType<typeof spawnWorker>;
  pending?: { settled: Promise<void>; finish: (error: Error | null, boxes?: Boxes) => void };
}
let active: Session | undefined
let detector: Detector | undefined

function disconnected() {
  return new ApiError(503, 'CAMERA_INTERRUPTED', 'Camera monitoring was interrupted. Start it again.')
}
function closeCamera(session: Session) {
  if (active !== session) return
  active = undefined
  clearTimeout(session.idle)
}
function closeDetector(current: Detector, error = disconnected()) {
  if (detector !== current) return
  detector = undefined
  if (active) closeCamera(active)
  current.pending?.finish(error)
  killWorker(current.child)
}
export function stopLiveCamera() {
  if (active) closeCamera(active)
  if (detector) closeDetector(detector)
}
function refreshIdle(session: Session) {
  clearTimeout(session.idle)
  session.idle = setTimeout(() => closeCamera(session), idleTimeout)
}

function getDetector() {
  if (detector) return detector
  const child = spawnWorker('--live', true)
  const current: Detector = { child }
  detector = current
  let output = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    if (detector !== current) return
    output += chunk
    const newline = output.indexOf('\n')
    if (output.length > 32 * 1024 || (newline !== -1 && newline !== output.length - 1)) {
      closeDetector(current)
    } else if (newline !== -1) {
      const line = output.slice(0, newline)
      output = ''
      try {
        const result: unknown = JSON.parse(line)
        if (!current.pending) return closeDetector(current)
        if (typeof result === 'object' && result !== null && 'error' in result && result.error === 'invalid_frame') {
          current.pending.finish(new ApiError(422, 'INVALID_CAMERA_FRAME', 'The camera frame could not be read.'))
        } else {
          current.pending.finish(null, liveDetection.parse(result).boxes)
        }
      } catch { closeDetector(current) }
    }
  })
  child.stderr.resume()
  child.stdin?.on('error', () => closeDetector(current))
  child.once('error', () => closeDetector(current))
  child.once('exit', () => closeDetector(current))
  return current
}

export function prewarmLiveCamera() {
  if (modelReadiness('intrusion').ready) getDetector()
}

export const liveCamera = Router()
liveCamera.post('/', (_req, res) => {
  if (!modelReadiness('intrusion').ready) throw new ApiError(503, 'MODEL_UNAVAILABLE', modelReadiness('intrusion').message)
  if (active) throw new ApiError(409, 'CAMERA_BUSY', 'A camera is already monitoring. Stop it or wait for the session to expire.')
  getDetector()
  const session: Session = { id: randomUUID(), busy: false, lastFrame: 0, alert: null, clearSince: null }
  active = session
  refreshIdle(session)
  res.status(201).json({ id: session.id })
})

function currentSession(id: string) {
  if (!active || active.id !== id) throw new ApiError(404, 'CAMERA_EXPIRED', 'The camera session ended. Start monitoring again.')
  return active
}

function detectFrame(current: Detector, jpeg: Buffer) {
  const deadline = setTimeout(() => closeDetector(current), 30_000)
  let finish!: (error: Error | null, boxes?: Boxes) => void
  const result = new Promise<Boxes>((resolve, reject) => {
    finish = (error, boxes) => {
      clearTimeout(deadline)
      current.pending = undefined
      if (error) reject(error)
      else resolve(boxes!)
    }
  })
  current.pending = { settled: result.then(() => {}, () => {}), finish }
  current.child.stdin!.write(jpeg.toString('base64') + '\n')
  return result
}

liveCamera.post('/:id/frames', raw({ type: 'image/jpeg', limit: 384 * 1024, inflate: false }), async (req, res) => {
  const session = currentSession(req.params.id)
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw new ApiError(415, 'INVALID_CAMERA_FRAME', 'Send one JPEG camera frame.')
  if (session.busy || Date.now() - session.lastFrame < frameInterval) {
    throw new ApiError(429, 'CAMERA_BUSY', 'Wait for the previous camera frame.')
  }
  session.busy = true
  session.lastFrame = Date.now()
  refreshIdle(session)
  try {
    const current = getDetector()
    // Let a frame from the last session finish so stopping the camera can keep the model warm.
    if (current.pending) await current.pending.settled
    if (active !== session || detector !== current) throw disconnected()
    const boxes = await detectFrame(current, req.body)
    if (active !== session) throw disconnected()
    const now = Date.now()
    if (boxes.length) {
      session.clearSince = null
      if (!session.alert) {
        const record = await Alerts.create({ kind: 'elephant_detected', source: 'live_camera',
          createdAt: new Date(now), modelVersion: versions.intrusion })
        session.alert = alertDto(record)
      }
    } else if (session.alert) {
      session.clearSince ??= now
      if (now - session.clearSince >= clearIntervalMs) {
        session.alert = null
        session.clearSince = null
      }
    }
    res.json({ boxes, alert: session.alert } satisfies LiveFrame)
  } finally { session.busy = false }
})
liveCamera.delete('/:id', (req, res) => {
  if (active?.id === req.params.id) closeCamera(active)
  res.sendStatus(204)
})
