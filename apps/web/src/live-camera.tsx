import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { Link } from 'react-router-dom'
import { Bell, Camera, Monitor, Square, Volume2 } from 'lucide-react'
import type { Health, LiveFrame } from '../../../packages/contracts/index'

const cameraPath = '/intrusion/live'
const endpoint = '/api/v1' + cameraPath
const sampleInterval = 375
const soundRetryInterval = 1000
const pendingSoundHelp = 'Elephant detected. Tap Test sound to play the pending alarm.'
type Source = 'camera' | 'window'
type Run = {
  controller: AbortController; stream?: MediaStream; id?: string; timer?: number; animation?: number;
  wakeLock?: WakeLockSentinel; lastAlert?: string; pendingAlarms: number;
  alarm?: OscillatorNode; nextSoundRetry: number;
}
type Props = {
  ready?: Health['models']['intrusion']; healthError?: string;
  request: <T>(path: string, options?: RequestInit) => Promise<T>;
}

function ring(audio: AudioContext) {
  const now = audio.currentTime
  const tone = audio.createOscillator()
  const gain = audio.createGain()
  tone.type = 'triangle'
  tone.connect(gain).connect(audio.destination)
  for (const [index, pause] of [0, .45, .9].entries()) {
    tone.frequency.setValueAtTime(index === 1 ? 1200 : 880, now + pause)
    gain.gain.setValueAtTime(0, now + pause)
    gain.gain.linearRampToValueAtTime(.65, now + pause + .025)
    gain.gain.setValueAtTime(.65, now + pause + .25)
    gain.gain.linearRampToValueAtTime(0, now + pause + .33)
  }
  tone.start(now)
  tone.stop(now + 1.3)
  return tone
}

function endSession(id: string) {
  void fetch(endpoint + '/' + id, { method: 'DELETE', keepalive: true }).catch(() => {})
}

function cameraError(error: unknown, source: Source) {
  const name = error instanceof Error ? error.name : ''
  if (source === 'window') {
    if (name === 'NotAllowedError' || name === 'AbortError') return 'DroidCam window sharing was canceled or blocked. Try Share DroidCam window again.'
    if (name === 'NotReadableError') return 'The shared window could not be read. Open the DroidCam preview and try sharing again.'
  }
  if (name === 'NotAllowedError') return 'Allow camera access in your browser, then start monitoring again.'
  if (name === 'NotFoundError') return 'Connect a camera or open this page on your phone.'
  if (name === 'OverconstrainedError') return 'This camera is unavailable. Choose another camera and try again.'
  if (name === 'NotReadableError') return 'Check that the camera is connected and close other browser tabs using it.'
  return error instanceof Error ? error.message : 'Camera monitoring stopped. Try again.'
}

function isSolidGreen(pixels: Uint8ClampedArray) {
  let green = 0
  let min = 255
  let max = 0
  for (let i = 0; i < pixels.length; i += 4) {
    const value = pixels[i + 1]
    if (value >= 100 && value - pixels[i] >= 70 && value - pixels[i + 2] >= 70) green++
    min = Math.min(min, value)
    max = Math.max(max, value)
  }
  return green / (pixels.length / 4) >= .98 && max - min <= 20
}

export function LiveCamera({ ready, healthError, request }: Props) {
  const video = useRef<HTMLVideoElement>(null)
  const preview = useRef<HTMLCanvasElement>(null)
  const run = useRef<Run | null>(null)
  const audio = useRef<AudioContext | null>(null)
  const resumingAudio = useRef<AudioContext | null>(null)
  const [state, setState] = useState<'off' | 'connecting' | 'monitoring' | 'reconnecting'>('off')
  const [aspect, setAspect] = useState(16 / 9)
  const [frame, setFrame] = useState<LiveFrame>()
  const [error, setError] = useState('')
  const [soundHelp, setSoundHelp] = useState('')
  const [showFeed, setShowFeed] = useState(false)
  const [cameras, setCameras] = useState<MediaDeviceInfo[]>([])
  const [deviceId, setDeviceId] = useState('')
  const [cameraName, setCameraName] = useState('')
  const canShareWindow = typeof navigator.mediaDevices?.getDisplayMedia === 'function'

  const refreshCameras = useCallback(async () => {
    try {
      const devices = await navigator.mediaDevices?.enumerateDevices()
      if (!devices) return
      const available = devices.filter(device => device.kind === 'videoinput' && device.deviceId)
      setCameras(available)
      setDeviceId(id => available.some(device => device.deviceId === id) ? id : '')
    } catch { /* Camera permission may be required to list devices. */ }
  }, [])

  const release = useCallback(() => {
    const current = run.current
    if (!current) return
    run.current = null
    current.controller.abort()
    clearTimeout(current.timer)
    if (current.animation !== undefined) cancelAnimationFrame(current.animation)
    current.stream?.getTracks().forEach(track => track.stop())
    void current.wakeLock?.release().catch(() => {})
    current.alarm?.disconnect()
    if (video.current) video.current.srcObject = null
    if (current.id) endSession(current.id)
  }, [])

  const stop = useCallback(() => {
    release()
    setFrame(undefined)
    setShowFeed(false)
    setCameraName('')
    setSoundHelp('')
    setState('off')
  }, [release])

  useEffect(() => {
    void refreshCameras()
    const media = navigator.mediaDevices
    media?.addEventListener('devicechange', refreshCameras)
    window.addEventListener('pagehide', stop)
    return () => {
      media?.removeEventListener('devicechange', refreshCameras)
      window.removeEventListener('pagehide', stop)
      release()
      void audio.current?.close().catch(() => {})
      audio.current = null
    }
  }, [stop, release, refreshCameras])

  function playPendingAlarm() {
    const current = run.current
    const context = audio.current
    if (!current?.pendingAlarms || context?.state !== 'running') return false
    if (current.alarm?.context === context) {
      setSoundHelp('')
      return true
    }
    try {
      const tone = ring(context)
      current.alarm = tone
      // Keep the sighting queued until the tone finishes, including across a lost audio context.
      tone.onended = () => {
        if (run.current !== current || current.alarm !== tone || audio.current !== context || context.state === 'closed') return
        current.alarm = undefined
        current.pendingAlarms--
        playPendingAlarm()
      }
      setSoundHelp('')
      return true
    } catch {
      setSoundHelp(pendingSoundHelp)
      return false
    }
  }

  async function enableSound(action?: 'start' | 'test') {
    const hadPendingAlarm = Boolean(run.current?.pendingAlarms)
    const soundMessage = () => run.current?.pendingAlarms ? pendingSoundHelp : 'Tap Test sound to enable the audible alert.'
    try {
      let context = audio.current
      if (!context || context.state === 'closed') {
        if (context) context.onstatechange = null
        const created = new AudioContext()
        created.onstatechange = () => {
          if (audio.current === created && created.state === 'running') playPendingAlarm()
        }
        context = audio.current = created
      }
      if (context.state !== 'running') {
        setSoundHelp(soundMessage())
        if (!action && resumingAudio.current === context) return
        resumingAudio.current = context
        try { await context.resume() }
        finally { if (resumingAudio.current === context) resumingAudio.current = null }
      }
      if (audio.current !== context || context.state !== 'running') return
      if (run.current?.pendingAlarms) playPendingAlarm()
      else {
        if (action === 'test' && !hadPendingAlarm) ring(context)
        setSoundHelp('')
      }
    } catch {
      setSoundHelp(soundMessage())
    }
  }

  async function start(source: Source) {
    if (run.current || !ready?.ready) return
    const media = navigator.mediaDevices
    if (source === 'window' ? !media?.getDisplayMedia : !media?.getUserMedia) {
      setError(source === 'window' ? 'Open this page in a desktop browser that supports window sharing.' :
        'Open this page over HTTPS in a browser with camera access.')
      return
    }
    const current: Run = { controller: new AbortController(), pendingAlarms: 0, nextSoundRetry: 0 }
    run.current = current
    setError('')
    setState('connecting')
    void enableSound('start')
    try {
      const windowOptions: DisplayMediaStreamOptions & { monitorTypeSurfaces: 'exclude'; selfBrowserSurface: 'exclude' } = {
        video: { displaySurface: 'window' }, audio: false, monitorTypeSurfaces: 'exclude', selfBrowserSurface: 'exclude',
      }
      const stream = source === 'window'
        ? await media.getDisplayMedia(windowOptions)
        : await media.getUserMedia({
          video: deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: 'environment' } },
          audio: false,
        })
      if (run.current !== current) {
        stream.getTracks().forEach(track => track.stop())
        return
      }
      current.stream = stream
      const track = stream.getVideoTracks()[0]
      if (source === 'window' && track?.getSettings().displaySurface !== 'window') {
        throw new Error('Choose the DroidCam application in the browser’s Window tab, then share it.')
      }
      const label = source === 'window' ? 'The shared window' : track?.label || 'The camera'
      setCameraName(source === 'window' ? 'shared window' : track?.label ?? '')
      if (source === 'camera') void refreshCameras()
      track?.addEventListener('ended', () => {
        if (run.current !== current) return
        stop()
        setError(source === 'window' ? 'Window sharing stopped. Share the DroidCam window again to resume monitoring.' :
          'The camera stopped. Reconnect it to resume monitoring.')
      }, { once: true })
      const camera = video.current!
      const canvas = preview.current!
      const context = canvas.getContext('2d', { alpha: false, willReadFrequently: true })
      const probe = document.createElement('canvas')
      probe.width = probe.height = 16
      const colors = probe.getContext('2d', { willReadFrequently: true })
      if (!context || !colors) throw new Error('The browser could not display camera frames.')
      setShowFeed(true)
      camera.srcObject = stream
      await camera.play()
      if (run.current !== current) return
      // The window-sharing picker can interrupt browser audio while it is open.
      void enableSound()
      let lastTime = -1
      const draw = () => {
        if (run.current !== current) return
        if (!document.hidden && camera.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
          camera.videoWidth && camera.videoHeight && camera.currentTime !== lastTime) {
          const scale = Math.min(1, 640 / Math.max(camera.videoWidth, camera.videoHeight))
          const width = Math.max(1, Math.round(camera.videoWidth * scale))
          const height = Math.max(1, Math.round(camera.videoHeight * scale))
          if (canvas.width !== width || canvas.height !== height) {
            canvas.width = width
            canvas.height = height
            setAspect(width / height)
          }
          context.drawImage(camera, 0, 0, width, height)
          lastTime = camera.currentTime
        }
        current.animation = requestAnimationFrame(draw)
      }
      draw()
      const { id } = await request<{ id: string }>(cameraPath, { method: 'POST' })
      if (run.current !== current) { endSession(id); return }
      current.id = id
      void navigator.wakeLock?.request('screen').then(lock => {
        if (run.current === current) current.wakeLock = lock
        else void lock.release()
      }).catch(() => {})
      let failures = 0
      let greenFrames = 0
      const sample = async () => {
        if (run.current !== current) return
        const started = performance.now()
        try {
          if (document.hidden || lastTime < 0 || camera.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return
          colors.drawImage(canvas, 0, 0, probe.width, probe.height)
          if (isSolidGreen(colors.getImageData(0, 0, probe.width, probe.height).data)) {
            if (++greenFrames >= 3) {
              stop()
              const retry = source === 'camera' && canShareWindow
                ? 'If DroidCam shows the picture, select Share DroidCam window.'
                : 'Check the live picture at the source, then start again.'
              setError(label + ' is sending solid-green frames to the browser. ' + retry)
            }
            return
          }
          greenFrames = 0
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
            current.pendingAlarms++
            current.nextSoundRetry = 0
          }
          if (current.pendingAlarms && started >= current.nextSoundRetry && !playPendingAlarm()) {
            current.nextSoundRetry = started + soundRetryInterval
            void enableSound()
          }
        } catch (cause) {
          if (run.current !== current) return
          if (++failures >= 3) { stop(); setError(cameraError(cause, source)) }
          else { setState('reconnecting'); setFrame(undefined) }
        } finally {
          if (run.current === current) {
            const delay = Math.max(60, sampleInterval - (performance.now() - started))
            current.timer = window.setTimeout(() => { void sample() }, delay)
          }
        }
      }
      void sample()
    } catch (cause) {
      if (run.current !== current) return
      stop()
      setError(cameraError(cause, source))
    }
  }

  return <section className="panel live-panel" aria-label="Elephant camera">
    <div className="live-controls">
      <label className="camera-picker">Camera source
        <select value={deviceId} onChange={event => setDeviceId(event.target.value)} disabled={state !== 'off'}>
          <option value="">Automatic</option>
          {cameras.map((device, index) => <option key={device.deviceId} value={device.deviceId}>{device.label || 'Camera ' + (index + 1)}</option>)}
        </select>
      </label>
      {state === 'off'
        ? <button className="button primary" type="button" onClick={() => void start('camera')} disabled={!ready?.ready}><Camera size={17} /> Start monitoring</button>
        : <button className="button secondary" type="button" onClick={stop}><Square size={16} /> Stop monitoring</button>}
      {canShareWindow && <button className="button secondary" type="button" onClick={() => void start('window')}
        disabled={!ready?.ready || state !== 'off'}><Monitor size={17} /> Share DroidCam window</button>}
      <button className="button secondary" type="button" onClick={() => void enableSound('test')}><Volume2 size={17} /> Test sound</button>
      <p className="live-status" role="status">{state === 'connecting' ? 'Connecting source…' :
        state === 'monitoring' ? 'Monitoring live' : state === 'reconnecting' ? 'Reconnecting…' : ready?.ready ? 'Camera off' : ready?.message ?? 'Checking camera service…'}</p>
    </div>
    {cameraName && <p className="live-source">Using {cameraName}</p>}
    {(error || healthError) && <p className="error-line" role="alert">{error || healthError}</p>}
    {soundHelp && <p className="notice" role="status">{soundHelp}</p>}
    {frame?.alert && <div className="live-warning" role="alert">
      <Bell size={22} /><div><strong>Elephant detected</strong><p>{new Date(frame.alert.createdAt).toLocaleTimeString()}</p></div>
      <Link className="text-link" to="/alerts">View alerts</Link>
    </div>}
    <div className="camera-stage">
      {(!showFeed) && <div className="camera-idle"><Camera size={36} /><p>Start monitoring to see your camera feed.</p></div>}
      <div className="camera-feed" hidden={!showFeed} style={{ '--camera-ratio': aspect } as CSSProperties}>
        <video className="camera-source" aria-hidden="true" ref={video} muted autoPlay playsInline />
        <canvas className="camera-preview" role="img" aria-label="Live camera feed" ref={preview} />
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
