import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { Link } from 'react-router-dom'
import { Bell, Camera, Square, Volume2 } from 'lucide-react'
import type { Health, LiveFrame } from '../../../packages/contracts/index'

const cameraPath = '/intrusion/live'
const endpoint = '/api/v1' + cameraPath
type Run = {
  controller: AbortController; stream?: MediaStream; id?: string; timer?: number;
  wakeLock?: WakeLockSentinel; lastAlert?: string;
}
type Props = {
  ready?: Health['models']['intrusion']; healthError?: string;
  request: <T>(path: string, options?: RequestInit) => Promise<T>;
}

function ring(audio: AudioContext) {
  const now = audio.currentTime
  const tone = audio.createOscillator()
  const gain = audio.createGain()
  tone.frequency.value = 880
  tone.connect(gain).connect(audio.destination)
  for (const pause of [0, .26, .52]) {
    gain.gain.setValueAtTime(0, now + pause)
    gain.gain.linearRampToValueAtTime(.2, now + pause + .02)
    gain.gain.linearRampToValueAtTime(0, now + pause + .16)
  }
  tone.start(now)
  tone.stop(now + .7)
}

function endSession(id: string) {
  void fetch(endpoint + '/' + id, { method: 'DELETE', keepalive: true }).catch(() => {})
}

function cameraError(error: unknown) {
  const name = error instanceof Error ? error.name : ''
  if (name === 'NotAllowedError') return 'Allow camera access in your browser, then start monitoring again.'
  if (name === 'NotFoundError') return 'Connect a camera or open this page on your phone.'
  if (name === 'NotReadableError') return 'The camera is in use or unavailable. Close other camera apps and try again.'
  return error instanceof Error ? error.message : 'Camera monitoring stopped. Try again.'
}

export function LiveCamera({ ready, healthError, request }: Props) {
  const video = useRef<HTMLVideoElement>(null)
  const run = useRef<Run | null>(null)
  const audio = useRef<AudioContext | null>(null)
  const [state, setState] = useState<'off' | 'connecting' | 'monitoring' | 'reconnecting'>('off')
  const [aspect, setAspect] = useState(16 / 9)
  const [frame, setFrame] = useState<LiveFrame>()
  const [error, setError] = useState('')
  const [soundHelp, setSoundHelp] = useState('')
  const [showFeed, setShowFeed] = useState(false)

  const release = useCallback(() => {
    const current = run.current
    if (!current) return
    run.current = null
    current.controller.abort()
    clearTimeout(current.timer)
    current.stream?.getTracks().forEach(track => track.stop())
    void current.wakeLock?.release().catch(() => {})
    if (video.current) video.current.srcObject = null
    if (current.id) endSession(current.id)
  }, [])

  const stop = useCallback(() => {
    release()
    setFrame(undefined)
    setShowFeed(false)
    setState('off')
  }, [release])

  useEffect(() => {
    window.addEventListener('pagehide', stop)
    return () => {
      window.removeEventListener('pagehide', stop)
      release()
      void audio.current?.close().catch(() => {})
      audio.current = null
    }
  }, [stop, release])

  async function enableSound(test = false) {
    try {
      audio.current ??= new AudioContext()
      await audio.current.resume()
      if (test) ring(audio.current)
      setSoundHelp('')
    } catch {
      setSoundHelp('Sound is unavailable. Check your browser audio settings and try Test sound.')
    }
  }

  async function start() {
    if (run.current || !ready?.ready) return
    if (!navigator.mediaDevices?.getUserMedia) {
      setError('Open this page over HTTPS in a browser with camera access.')
      return
    }
    const current: Run = { controller: new AbortController() }
    run.current = current
    setError('')
    setState('connecting')
    void enableSound()
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 720 }, height: { ideal: 480 } },
        audio: false,
      })
      if (run.current !== current) {
        stream.getTracks().forEach(track => track.stop())
        return
      }
      current.stream = stream
      const camera = video.current!
      setShowFeed(true)
      camera.srcObject = stream
      await camera.play()
      if (run.current !== current) return
      const { id } = await request<{ id: string }>(cameraPath, { method: 'POST' })
      if (run.current !== current) { endSession(id); return }
      current.id = id
      stream.getVideoTracks()[0]?.addEventListener('ended', () => {
        if (run.current === current) { stop(); setError('The camera stopped. Reconnect it to resume monitoring.') }
      }, { once: true })
      void navigator.wakeLock?.request('screen').then(lock => {
        if (run.current === current) current.wakeLock = lock
        else void lock.release()
      }).catch(() => {})
      const canvas = document.createElement('canvas')
      const context = canvas.getContext('2d')
      if (!context) throw new Error('The browser could not prepare camera frames.')
      let failures = 0
      const sample = async () => {
        if (run.current !== current) return
        try {
          if (document.hidden || camera.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return
          const scale = Math.min(1, 640 / Math.max(camera.videoWidth, camera.videoHeight))
          canvas.width = Math.max(1, Math.round(camera.videoWidth * scale))
          canvas.height = Math.max(1, Math.round(camera.videoHeight * scale))
          context.drawImage(camera, 0, 0, canvas.width, canvas.height)
          const jpeg = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', .78))
          if (run.current !== current) return
          if (!jpeg) throw new Error('The browser could not read a frame from the camera.')
          const detected = await request<LiveFrame>(cameraPath + '/' + id + '/frames', {
            method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: jpeg, signal: current.controller.signal,
          })
          if (run.current !== current) return
          failures = 0
          setFrame(detected)
          setState('monitoring')
          if (detected.alert && detected.alert.id !== current.lastAlert) {
            current.lastAlert = detected.alert.id
            if (audio.current?.state === 'running') ring(audio.current)
            else setSoundHelp('Tap Test sound to enable the audible alert.')
          }
        } catch (cause) {
          if (run.current !== current) return
          if (++failures >= 3) { stop(); setError(cameraError(cause)) }
          else { setState('reconnecting'); setFrame(undefined) }
        } finally {
          if (run.current === current) current.timer = window.setTimeout(() => { void sample() }, 650)
        }
      }
      void sample()
    } catch (cause) {
      if (run.current !== current) return
      stop()
      setError(cameraError(cause))
    }
  }

  return <section className="panel live-panel" aria-label="Elephant camera">
    <div className="live-controls">
      {state === 'off'
        ? <button className="button primary" type="button" onClick={() => void start()} disabled={!ready?.ready}><Camera size={17} /> Start monitoring</button>
        : <button className="button secondary" type="button" onClick={stop}><Square size={16} /> Stop monitoring</button>}
      <button className="button secondary" type="button" onClick={() => void enableSound(true)}><Volume2 size={17} /> Test sound</button>
      <p className="live-status" role="status">{state === 'connecting' ? 'Connecting camera…' :
        state === 'monitoring' ? 'Monitoring live' : state === 'reconnecting' ? 'Reconnecting…' : ready?.ready ? 'Camera off' : ready?.message ?? 'Checking camera service…'}</p>
    </div>
    {(error || healthError) && <p className="error-line" role="alert">{error || healthError}</p>}
    {soundHelp && <p className="notice" role="status">{soundHelp}</p>}
    {frame?.alert && <div className="live-warning" role="alert">
      <Bell size={22} /><div><strong>Elephant detected</strong><p>{new Date(frame.alert.createdAt).toLocaleTimeString()}</p></div>
      <Link className="text-link" to="/alerts">View alerts</Link>
    </div>}
    <div className="camera-stage">
      {(!showFeed) && <div className="camera-idle"><Camera size={36} /><p>Start monitoring to see your camera feed.</p></div>}
      <div className="camera-feed" hidden={!showFeed} style={{ '--camera-ratio': aspect } as CSSProperties}>
        <video aria-label="Live camera feed" ref={video} muted autoPlay playsInline onResize={event => {
          const { videoWidth, videoHeight } = event.currentTarget
          if (videoWidth && videoHeight) setAspect(videoWidth / videoHeight)
        }} />
        {frame?.boxes.map(({ box: [x1, y1, x2, y2], score }, index) =>
          <div className="camera-box" aria-hidden="true" key={index}
            style={{ left: x1 * 100 + '%', top: y1 * 100 + '%', width: (x2 - x1) * 100 + '%', height: (y2 - y1) * 100 + '%' }}>
            <span>Elephant {Math.round(score * 100)}%</span>
          </div>)}
      </div>
    </div>
    <p className="live-help">Keep this page open and check your media volume so you can hear alerts.</p>
  </section>
}
