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
  id: string; child: ReturnType<typeof spawnWorker>; pending?: (error: Error | null, boxes?: Boxes) => void;
  idle?: NodeJS.Timeout; busy: boolean; lastFrame: number; alert: Alert | null; clearSince: number | null;
}
let active: Session | undefined

function disconnected() {
  return new ApiError(503, 'CAMERA_INTERRUPTED', 'Camera monitoring was interrupted. Start it again.')
}
function closeCamera(session: Session, error = disconnected()) {
  if (active !== session) return
  active = undefined
  clearTimeout(session.idle)
  session.pending?.(error)
  killWorker(session.child)
}
export function stopLiveCamera() {
  if (active) closeCamera(active)
}
function refreshIdle(session: Session) {
  clearTimeout(session.idle)
  session.idle = setTimeout(() => closeCamera(session), idleTimeout)
}

export const liveCamera = Router()
liveCamera.post('/', (_req, res) => {
  if (!modelReadiness('intrusion').ready) throw new ApiError(503, 'MODEL_UNAVAILABLE', modelReadiness('intrusion').message)
  if (active) throw new ApiError(409, 'CAMERA_BUSY', 'A camera is already monitoring. Stop it or wait for the session to expire.')
  const child = spawnWorker('--live', true)
  const session: Session = { id: randomUUID(), child, busy: false, lastFrame: 0, alert: null, clearSince: null }
  active = session
  refreshIdle(session)
  let output = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    if (active !== session) return
    output += chunk
    const newline = output.indexOf('\n')
    if (output.length > 32 * 1024 || (newline !== -1 && newline !== output.length - 1)) {
      closeCamera(session)
    } else if (newline !== -1) {
      const line = output.slice(0, newline)
      output = ''
      try {
        const result: unknown = JSON.parse(line)
        if (!session.pending) return closeCamera(session)
        if (typeof result === 'object' && result !== null && 'error' in result && result.error === 'invalid_frame') {
          session.pending(new ApiError(422, 'INVALID_CAMERA_FRAME', 'The camera frame could not be read.'))
        } else {
          session.pending(null, liveDetection.parse(result).boxes)
        }
      } catch { closeCamera(session) }
    }
  })
  child.stderr.resume()
  child.stdin?.on('error', () => closeCamera(session))
  child.once('error', () => closeCamera(session))
  child.once('exit', () => closeCamera(session))
  res.status(201).json({ id: session.id })
})

function currentSession(id: string) {
  if (!active || active.id !== id) throw new ApiError(404, 'CAMERA_EXPIRED', 'The camera session ended. Start monitoring again.')
  return active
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
    const boxes = await new Promise<Boxes>((resolve, reject) => {
      const deadline = setTimeout(() => closeCamera(session), 30_000)
      session.pending = (error, result) => {
        clearTimeout(deadline)
        session.pending = undefined
        if (error) reject(error)
        else resolve(result!)
      }
      session.child.stdin!.write(req.body.toString('base64') + '\n')
    })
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
