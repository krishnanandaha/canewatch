import { StrictMode, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, Link, NavLink, Route, Routes, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { ArrowDownToLine, ArrowLeft, ArrowRight, Bell, Camera, Check, ChevronRight, CircleAlert, Clock3,
  Files, GitCompareArrows, History, House, Leaf, ScanLine, Sprout, UploadCloud, Video } from 'lucide-react'
import { diseaseNames, kinds, type Alert, type Health, type JobDetail, type JobSummary, type Kind,
  type Observation, type Page, type PlantRegion, type Result } from '../../../packages/contracts/index'
import { LiveCamera } from './live-camera'
import { VoiceAssistant } from './voice-assistant'
import './style.css'

const paths = {
  disease: { name: 'Disease diagnosis', short: 'Diagnosis', action: 'Check a leaf', icon: ScanLine, style: 'mint',
    text: 'Check a sugarcane leaf for visible signs of supported diseases.' },
  intrusion: { name: 'Elephant detection', short: 'Live camera', action: 'Open live camera', icon: Video, style: 'sand',
    text: 'Monitor your camera feed and hear an alert when an elephant is detected.' },
  crop: { name: 'Crop monitoring', short: 'Crop photos', action: 'Add a crop photo', icon: Sprout, style: 'lime',
    text: 'Save dated plant photos and compare the same field or plant over time.' },
}
const workflowImages = {
  disease: '/sugarcane-leaf.webp',
  intrusion: '/elephant-field.webp',
  crop: '/sugarcane-field.jpg',
}
const statusText = { queued: 'Queued', running: 'Analyzing', succeeded: 'Complete', failed: 'Failed', deleting: 'Deleting' }
const reasons: Record<string, string> = {
  NO_PLANT_DETECTED: 'We couldn’t locate a usable sugarcane leaf. Move closer and photograph one leaf in good light.',
  UNSUITABLE_IMAGE: 'The photo is too small or lacks detail. Retake it in daylight and keep the leaf in focus.',
  LOW_CONFIDENCE: 'The model did not find a clear match. Try a sharper photo or ask your local extension office.',
  UNSUPPORTED_CLASS: 'The model’s strongest match was outside the validated results. If you see symptoms, ask your local extension office to review the photo.',
}
const endpoint = '/api/v1'
const media = (id: string) => endpoint + '/assets/' + id
const percent = (n: number) => Math.round(n * 100) + '%'
const timestamp = (iso: string) => new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso))
const calendarDate = (iso: string) => new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(iso + 'T00:00:00Z'))
const offset = (ms: number) => {
  const sec = ms / 1000
  return Math.floor(sec / 60) + ':' + (sec % 60).toFixed(1).padStart(4, '0')
}
const today = () => {
  const now = new Date()
  return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-')
}
async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(endpoint + path, options)
  const body = await response.json()
  if (!response.ok) throw new Error(body.error?.message ?? 'The request could not be completed.')
  return body
}
function message(cause: unknown) { return cause instanceof Error ? cause.message : 'Something went wrong.' }

function useResource<T>(path: string | null, poll = 0) {
  const [version, setVersion] = useState(0)
  const [state, setState] = useState<{ path: string | null; data?: T; error?: string }>({ path: null })
  useEffect(() => {
    if (!path) return
    const controller = new AbortController()
    let active = false
    const update = async () => {
      if (active || document.hidden) return
      active = true
      try {
        const data = await request<T>(path, { signal: controller.signal })
        if (!controller.signal.aborted) setState({ path, data })
      } catch (cause) {
        if (!controller.signal.aborted) setState(previous => ({ path, data: previous.path === path ? previous.data : undefined, error: message(cause) }))
      } finally { active = false }
    }
    void update()
    const timer = poll ? setInterval(update, poll) : undefined
    document.addEventListener('visibilitychange', update)
    return () => {
      controller.abort()
      clearInterval(timer)
      document.removeEventListener('visibilitychange', update)
    }
  }, [path, poll, version])
  return { ...(state.path === path ? state : {}), refresh: () => setVersion(value => value + 1) }
}
function routeUrl(base: string, values: Record<string, string | undefined>) {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(values)) if (value) query.set(key, value)
  return query.size ? base + '?' + query : base
}
function ErrorLine({ children }: { children: ReactNode }) {
  return children ? <p className="error-line" role="alert"><CircleAlert size={17} />{children}</p> : null
}
function Empty({ icon = Files, children }: { icon?: typeof Files; children: ReactNode }) {
  const Icon = icon
  return <div className="empty"><Icon size={23} aria-hidden="true" /><p>{children}</p></div>
}
function Heading({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return <div className="page-heading"><div><h1>{title}</h1><p>{children}</p></div>{action}</div>
}
function Pill({ job }: { job: JobSummary }) {
  return <span className={'pill status-' + job.status}>{statusText[job.status]}</span>
}
function JobRows({ jobs }: { jobs: JobSummary[] }) {
  return jobs.length ? <ul className="rows">{jobs.map(job => {
    const item = paths[job.kind]
    return <li key={job.id}><Link to={'/history/' + job.id} className="job-row">
      <span className={'icon-tile small ' + item.style}><item.icon size={17} /></span>
      <span className="row-name"><strong>{job.displayName}</strong><small>{item.name} · {timestamp(job.createdAt)}</small></span>
      <Pill job={job} /><ChevronRight size={17} className="row-arrow" />
    </Link></li>
  })}</ul> : <Empty>No analyses yet. Add a photo to get started.</Empty>
}
function AlertRows({ alerts, acknowledge }: { alerts: Alert[]; acknowledge?: (id: string) => void }) {
  return alerts.length ? <ul className="rows">{alerts.map(alert =>
    <li key={alert.id} className="alert-row">
      <span className="icon-tile small sand"><Bell size={17} /></span>
      {alert.jobId && alert.firstDetectionMs !== null
        ? <Link to={'/history/' + alert.jobId} className="row-name"><strong>Elephant detected</strong>
          <small>{offset(alert.firstDetectionMs)} into footage · {timestamp(alert.createdAt)}</small></Link>
        : <div className="row-name"><strong>Elephant detected</strong><small>Live camera · {timestamp(alert.createdAt)}</small></div>}
      {alert.acknowledgedAt ? <span className="pill status-succeeded">Acknowledged</span> : acknowledge ?
        <button className="button quiet" onClick={() => acknowledge(alert.id)}><Check size={16} /> Acknowledge</button> :
        alert.jobId ? <Link aria-label="View elephant analysis" to={'/history/' + alert.jobId}><ChevronRight size={18} /></Link> : null}
    </li>)}</ul> : <Empty icon={Bell}>No elephant alerts in this view.</Empty>
}
function Home() {
  const jobs = useResource<Page<JobSummary>>('/jobs?limit=5', 5000)
  const alerts = useResource<Page<Alert>>('/alerts?limit=4', 5000)
  return <>
    <section className="hero" aria-labelledby="hero-title">
      <div className="hero-content">
        <span className="hero-kicker"><Sprout size={17} aria-hidden="true" /> Sugarcane monitoring</span>
        <h1 id="hero-title">A closer look at<br /><span>your sugarcane.</span></h1>
        <p>Check a leaf for disease, watch for elephants live, and track changes in your fields.</p>
        <div className="hero-actions">
          <Link className="button primary" to="/disease">Check a leaf <ArrowRight size={17} /></Link>
          <Link className="button secondary" to="/intrusion"><Video size={17} aria-hidden="true" /> Open live camera</Link>
        </div>
      </div>
    </section>
    <section className="section" aria-labelledby="analysis-title">
      <div className="section-heading"><h2 id="analysis-title">Monitoring tools</h2><Link className="text-link" to="/crop/compare"><GitCompareArrows size={16} /> Compare photos</Link></div>
      <div className="workflow-grid">{kinds.map(kind => {
        const item = paths[kind]
        return <Link className="workflow-card" key={kind} to={'/' + kind}>
          <img className="workflow-image" src={workflowImages[kind]} alt="" />
          <div className="workflow-content">
            <span className={'icon-tile ' + item.style}><item.icon size={21} aria-hidden="true" /></span>
            <h3>{item.name}</h3><p>{item.text}</p>
            <span className="card-action">{item.action}<ArrowRight size={17} /></span>
          </div>
        </Link>
      })}</div>
    </section>
    <div className="dashboard-grid section">
      <section className="panel"><div className="panel-head"><h2>Recent analyses</h2><Link className="text-link" to="/history">View history <ArrowRight size={16} /></Link></div>
        <ErrorLine>{jobs.error}</ErrorLine>{jobs.data ? <JobRows jobs={jobs.data.items} /> : !jobs.error && <p className="loading">Loading analyses…</p>}</section>
      <section className="panel"><div className="panel-head"><h2>Elephant alerts</h2><Link className="text-link" to="/alerts">View alerts <ArrowRight size={16} /></Link></div>
        <ErrorLine>{alerts.error}</ErrorLine>{alerts.data ? <AlertRows alerts={alerts.data.items} /> : !alerts.error && <p className="loading">Loading alerts…</p>}</section>
    </div>
  </>
}

function sendUpload(kind: 'crop' | 'disease', data: FormData, key: string, progress: (value: number) => void) {
  return new Promise<JobSummary>((done, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', endpoint + '/' + kind + '/uploads')
    xhr.timeout = 10 * 60 * 1000
    xhr.setRequestHeader('Idempotency-Key', key)
    xhr.upload.onprogress = event => { if (event.lengthComputable) progress(Math.round(100 * event.loaded / event.total)) }
    xhr.responseType = 'json'
    xhr.onload = () => xhr.status === 202 ? done(xhr.response) : reject(new Error(xhr.response?.error?.message ?? 'Upload could not be completed.'))
    xhr.onerror = xhr.ontimeout = () => reject(new Error('The upload connection ended. Try again.'))
    xhr.send(data)
  })
}
function Upload({ kind }: { kind: 'crop' | 'disease' }) {
  const item = paths[kind]
  const health = useResource<Health>('/health', 5000)
  const ready = health.data?.models[kind]
  const reportedLabels = health.data?.enabledDiseaseLabels.map(label => label === 'healthy' ? 'Healthy' : diseaseNames[label])
  const nav = useNavigate()
  const compare = kind === 'crop'
  const [file, setFile] = useState<File>()
  const [preview, setPreview] = useState('')
  const [error, setError] = useState('')
  const [progress, setProgress] = useState<number | null>(null)
  const [date, setDate] = useState(today)
  const [drag, setDrag] = useState(false)
  const camera = useRef<HTMLInputElement>(null)
  const idempotency = useRef<{ body: string; key: string }>(null)
  const accept = 'image/jpeg,image/png,.jpg,.jpeg,.png'
  useEffect(() => {
    if (!file) { setPreview(''); return }
    const url = URL.createObjectURL(file)
    setPreview(url)
    return () => URL.revokeObjectURL(url)
  }, [file])

  function choose(selected: File | undefined) {
    if (!selected || progress !== null) return
    setError('')
    setFile(undefined)
    idempotency.current = null
    if (!/\.(png|jpe?g)$/i.test(selected.name) && !['image/jpeg', 'image/png'].includes(selected.type)) {
      setError('Choose a JPEG or PNG photo.')
    } else if (selected.size > 10 * 1024 ** 2) {
      setError('The photo must be 10 MiB or smaller.')
    } else setFile(selected)
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!file || !ready?.ready || progress !== null) return
    const data = new FormData(event.currentTarget)
    data.set('file', file)
    const body = JSON.stringify([data.get('subjectType'), data.get('subjectId'), data.get('captureDate')])
    if (idempotency.current?.body !== body) idempotency.current = { body, key: crypto.randomUUID() }
    setProgress(0)
    setError('')
    try {
      const job = await sendUpload(kind, data, idempotency.current.key, setProgress)
      nav('/history/' + job.id)
    } catch (cause) { setError(message(cause)); setProgress(null) }
  }

  return <>
    <Link className="text-link back" to="/"><ArrowLeft size={16} /> Dashboard</Link>
    <Heading title={item.name} action={compare && <Link className="button secondary" to="/crop/compare"><GitCompareArrows size={17} /> Compare photos</Link>}>{item.text}</Heading>
    <div className="upload-layout">
      <form className="panel form-panel" onSubmit={submit}>
        <h2>Sugarcane photo</h2>
        {compare && <div className="form-grid">
          <label>Subject type<select name="subjectType"><option value="field">Field</option><option value="plant">Plant</option></select></label>
          <label>Subject identifier<input name="subjectId" maxLength={64} placeholder="e.g. North field" required /></label>
          <label>Capture date<input type="date" name="captureDate" value={date} onChange={event => setDate(event.target.value)} required /></label>
        </div>}
        <div className={'dropzone' + (drag ? ' dragging' : '')} onDragOver={event => { event.preventDefault(); setDrag(true) }}
          onDragLeave={() => setDrag(false)} onDrop={event => { event.preventDefault(); setDrag(false); choose(event.dataTransfer.files[0]) }}>
          {preview ? <img className="upload-preview" src={preview} alt="Selected photo preview" /> : <UploadCloud size={30} />}
          <strong>{file ? file.name : 'Choose or drop a photo'}</strong>
          <small>JPEG or PNG · 10 MiB · 20 megapixels</small>
          <label className="button secondary picker">{file ? 'Replace file' : 'Browse files'}
            <input data-testid="file-picker" type="file" aria-label="Choose photo file" accept={accept}
              disabled={progress !== null} onChange={event => { choose(event.target.files?.[0]); event.target.value = '' }} />
          </label>
        </div>
        <input type="file" hidden accept={accept} capture="environment" ref={camera}
          onChange={event => { choose(event.target.files?.[0]); event.target.value = '' }} />
        <button type="button" className="button quiet camera" disabled={progress !== null} onClick={() => camera.current?.click()}><Camera size={17} /> Take a photo</button>
        <ErrorLine>{error || health.error}</ErrorLine>
        {ready && !ready.ready && <p className="notice" role="status">{ready.message}</p>}
        <div className="submit-row"><button className="button primary" type="submit" disabled={!file || !ready?.ready || progress !== null}>
          {progress === null ? 'Start analysis' : progress === 100 ? 'Saving upload…' : 'Uploading ' + progress + '%'}<ArrowRight size={17} />
        </button>{progress !== null && <progress aria-label="Upload progress" value={progress} max={100} />}</div>
      </form>
      <aside className="panel help-panel"><span className={'icon-tile ' + item.style}><item.icon size={22} /></span>
        <h2>For a clearer result</h2>
        <ul><li>Frame one sugarcane leaf in daylight.</li><li>Hold the camera steady and keep the leaf sharp.</li>
          <li>{compare ? 'Use a similar angle, distance and lighting for each comparison.' : 'Include the visible symptoms in the photo.'}</li></ul>
        {kind === 'disease' && reportedLabels && <p className="subtle">{reportedLabels.length ?
          'This preview can report ' + new Intl.ListFormat('en').format(reportedLabels) + '. Use a clear photo of the affected leaf.' :
          'Disease labels are still in validation. You can review the highlighted leaf, and diagnosis results will be inconclusive in this preview.'}</p>}
      </aside>
    </div>
  </>
}

function CameraPage() {
  const health = useResource<Health>('/health', 5000)
  return <>
    <Link className="text-link back" to="/"><ArrowLeft size={16} /> Dashboard</Link>
    <Heading title="Live elephant detection">Use your phone camera or choose a camera connected to this browser.</Heading>
    <LiveCamera ready={health.data?.models.intrusion} healthError={health.error} request={request} />
  </>
}

function Photo({ id, region, alt }: { id: string; region: PlantRegion | null; alt: string }) {
  const box = region?.box
  return <figure className="photo">
    <div className="photo-image"><img src={media(id)} alt={alt} />
      {box && <span className="leaf-box" aria-hidden="true" style={{ left: percentExact(box[0]), top: percentExact(box[1]),
        width: percentExact(box[2] - box[0]), height: percentExact(box[3] - box[1]) }} />}
    </div>
    <figcaption>{box ? 'Highlighted sugarcane region' : 'No usable region highlighted'}</figcaption>
  </figure>
}
function percentExact(value: number) { return value * 100 + '%' }
function VideoResult({ result }: { result: Extract<Result, { kind: 'intrusion' }> }) {
  const detail = result.summary
  const video = useRef<HTMLVideoElement>(null)
  return <>
    <div className={'result-description ' + (detail.detected ? 'warning' : '')}>
      <h2>{detail.detected ? 'Elephant detected' : 'No elephant detected'}</h2>
      <p>{detail.firstDetectionMs === null ? 'The model found no elephant boxes above the confidence threshold.' :
        'First detection at ' + offset(detail.firstDetectionMs) + ' · An alert was saved to the dashboard.'}</p>
    </div>
    <video ref={video} aria-label="Annotated video" controls playsInline preload="metadata" src={media(detail.annotatedAssetId)} />
    {detail.samples.length > 0 && <div className="seek-points" aria-label="Detection timestamps">
      {detail.samples.map(sample => <button className="button secondary" key={sample.timeMs} onClick={() => {
        if (video.current) { video.current.currentTime = sample.timeMs / 1000; video.current.focus() }
      }}><Clock3 size={15} /> {offset(sample.timeMs)} <span>{percent(sample.score)}</span></button>)}
    </div>}
    <p><a className="text-link" href={media(detail.annotatedAssetId)} download="annotated.mp4"><ArrowDownToLine size={16} /> Download annotated MP4</a></p>
  </>
}
function JobResult({ result, crop, jobId }: { result: Result; crop: JobDetail['cropInput']; jobId: string }) {
  if (result.kind === 'intrusion') return <VideoResult result={result} />
  const detail = result.summary
  const title = result.kind === 'crop' ? result.summary.outcome === 'detected' ? 'Sugarcane region found' : 'Inconclusive' :
    result.summary.outcome === 'healthy' ? 'No supported disease detected' :
      result.summary.outcome === 'disease_detected' && result.summary.label && result.summary.label !== 'healthy' ? 'Possible ' + diseaseNames[result.summary.label] : 'Inconclusive'
  return <>
    <div className="result-description">
      <h2>{title}</h2>
      {result.kind === 'disease' && result.summary.guidance && <p><strong>What to do</strong> · {result.summary.guidance.text}{' '}
        <a href={result.summary.guidance.sourceUrl} target="_blank" rel="noreferrer">Source</a></p>}
      {detail.reasonCode && <p>{reasons[detail.reasonCode]}</p>}
      {result.kind === 'disease' && result.summary.outcome !== 'inconclusive' && result.summary.score !== null &&
        <p>Classifier score {percent(result.summary.score)}</p>}
      {crop && <p>{calendarDate(crop.captureDate)} · {crop.subjectType === 'field' ? 'Field' : 'Plant'} {crop.subjectId}{' '}
        <Link className="text-link" to={routeUrl('/crop/compare', { subjectType: crop.subjectType, subjectId: crop.subjectId })}>Compare this subject <ArrowRight size={15} /></Link></p>}
    </div>
    {result.kind === 'disease' && <VoiceAssistant key={jobId + result.createdAt} detectionId={jobId} resultTitle={title} request={request} />}
    <Photo id={detail.previewAssetId} region={detail.plantRegion} alt="Analyzed sugarcane photo" />
  </>
}
function Detail() {
  const { id } = useParams()
  const [terminal, setTerminal] = useState(false)
  const job = useResource<JobDetail>(id ? '/jobs/' + id : null, terminal ? 0 : 2000)
  const data = job.data
  const result = data?.result
  const inconclusiveScore = result?.kind === 'disease' && result.summary.outcome === 'inconclusive' ? result.summary.score : null
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const nav = useNavigate()
  useEffect(() => { setTerminal(data?.status === 'succeeded' || data?.status === 'failed') }, [data?.status])
  async function mutate(remove: boolean) {
    if (remove && !confirm('Permanently delete this analysis and its uploaded media?')) return
    setBusy(true)
    setError('')
    try {
      await request('/jobs/' + id + (remove ? '' : '/retry'), { method: remove ? 'DELETE' : 'POST' })
      if (remove) nav('/history')
      else { setTerminal(false); job.refresh() }
    } catch (cause) { setError(message(cause)) }
    finally { setBusy(false) }
  }
  return <>
    <Link className="text-link back" to="/history"><ArrowLeft size={16} /> History</Link>
    <ErrorLine>{job.error || error}</ErrorLine>
    {!data ? !job.error && <p role="status">Loading analysis…</p> : <>
      <Heading title={paths[data.kind].name} action={<Pill job={data} />}>{data.displayName} · {timestamp(data.createdAt)}</Heading>
      <section className="panel result-panel" aria-label="Analysis result">
        {(data.status === 'queued' || data.status === 'running') && <div className="processing" role="status">
          <progress aria-label="Analysis in progress" /><h2>{data.status === 'queued' ? 'Waiting to start' : 'Analyzing your upload'}</h2>
          <p>Results appear here when processing finishes. You can return from History.</p>
        </div>}
        {data.status === 'failed' && <div className="result-description"><h2>Analysis failed</h2><p>{data.error?.message}</p>
          {data.error?.retryable && <button className="button primary" disabled={busy} onClick={() => void mutate(false)}>Retry analysis <ArrowRight size={16} /></button>}</div>}
        {data.result && <JobResult result={data.result} crop={data.cropInput} jobId={data.id} />}
      </section>
      <div className="detail-actions">
        {(data.modelVersion || inconclusiveScore !== null) && <details>
          <summary>{inconclusiveScore !== null ? 'Model details' : 'Model version'}</summary>
          {inconclusiveScore !== null && <p>Top classifier score {(inconclusiveScore * 100).toFixed(1)}%. A diagnosis requires a validated match.</p>}
          {data.modelVersion && <code>{data.modelVersion}</code>}
        </details>}
        {data.status !== 'running' && <button className="button danger" disabled={busy} onClick={() => void mutate(true)}>Delete analysis</button>}
      </div>
    </>}
  </>
}

function Pagination({ cursor, onNext, onBack }: { cursor: string | null; onNext: (value: string) => void; onBack?: () => void }) {
  if (!cursor && !onBack) return null
  return <div className="pagination">
    {onBack && <button className="button secondary" onClick={onBack}><ArrowLeft size={16} /> Previous</button>}
    {cursor && <button className="button secondary" onClick={() => onNext(cursor)}>Next <ArrowRight size={16} /></button>}
  </div>
}
function usePages<T>(url: string, search: string, interval = 0) {
  const [stack, setStack] = useState<{ key: string; list: string[] }>({ key: search, list: [] })
  const pages = stack.key === search ? stack.list : []
  const cursor = pages.at(-1)
  const data = useResource<Page<T>>(url + (search || cursor ? '?' + [search, cursor ? 'cursor=' + encodeURIComponent(cursor) : ''].filter(Boolean).join('&') : ''), interval)
  return {
    ...data,
    next: (value: string) => setStack({ key: search, list: [...pages, value] }),
    back: pages.length ? () => setStack({ key: search, list: pages.slice(0, -1) }) : undefined,
  }
}
function HistoryPage() {
  const [filters, setFilters] = useSearchParams()
  const kind = filters.get('kind') ?? ''
  const status = filters.get('status') ?? ''
  const jobs = usePages<JobSummary>('/jobs', new URLSearchParams({ ...(kind && { kind }), ...(status && { status }) }).toString(), 5000)
  function filter(key: string, value: string) {
    const next = new URLSearchParams(filters)
    if (value) next.set(key, value)
    else next.delete(key)
    setFilters(next)
  }
  return <>
    <Heading title="Analysis history">Reopen diagnoses, recorded video results, and crop photos.</Heading>
    <div className="filters">
      <label>Workflow<select value={kind} onChange={event => filter('kind', event.target.value)}>
        <option value="">All workflows</option>{kinds.map(item => <option value={item} key={item}>{paths[item].name}</option>)}
      </select></label>
      <label>Status<select value={status} onChange={event => filter('status', event.target.value)}>
        <option value="">All statuses</option>{(['queued', 'running', 'succeeded', 'failed'] as const).map(item => <option value={item} key={item}>{statusText[item]}</option>)}
      </select></label>
    </div>
    <section className="panel" aria-label="Recent analyses">
      <ErrorLine>{jobs.error}</ErrorLine>
      {jobs.data ? <JobRows jobs={jobs.data.items} /> : !jobs.error && <p className="loading" role="status">Loading analyses…</p>}
      <Pagination cursor={jobs.data?.nextCursor ?? null} onNext={jobs.next} onBack={jobs.back} />
    </section>
  </>
}
function AlertsPage() {
  const [filters, setFilters] = useSearchParams()
  const acknowledged = filters.get('acknowledged') ?? ''
  const alerts = usePages<Alert>('/alerts', acknowledged ? 'acknowledged=' + encodeURIComponent(acknowledged) : '', 5000)
  const [error, setError] = useState('')
  const acknowledge = async (id: string) => {
    setError('')
    try {
      await request('/alerts/' + id, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ acknowledged: true }) })
      alerts.refresh()
    } catch (cause) { setError(message(cause)) }
  }
  return <>
    <Heading title="Elephant alerts">Review elephant detections and acknowledge alerts you’ve seen.</Heading>
    <div className="filters"><label>Alert status<select value={acknowledged} onChange={event =>
      setFilters(event.target.value ? { acknowledged: event.target.value } : {})}>
      <option value="">All alerts</option><option value="false">Unacknowledged</option><option value="true">Acknowledged</option>
    </select></label></div>
    <section className="panel" aria-label="Elephant alerts">
      <ErrorLine>{error || alerts.error}</ErrorLine>
      {alerts.data ? <AlertRows alerts={alerts.data.items} acknowledge={id => void acknowledge(id)} /> : !alerts.error && <p className="loading" role="status">Loading alerts…</p>}
      <Pagination cursor={alerts.data?.nextCursor ?? null} onNext={alerts.next} onBack={alerts.back} />
    </section>
  </>
}
function Comparisons({ query }: { query: string }) {
  const [selected, setSelected] = useState<Observation[]>([])
  const page = usePages<Observation>('/crop/observations', query)
  function toggle(observation: Observation) {
    setSelected(previous => previous.some(item => item.jobId === observation.jobId)
      ? previous.filter(item => item.jobId !== observation.jobId) : [...previous.slice(-1), observation])
  }
  return <>
    <ErrorLine>{page.error}</ErrorLine>
    {!page.error && !page.data && <p role="status">Loading crop observations…</p>}
    {page.data && !page.data.items.length && <div className="panel"><Empty icon={Sprout}>No completed crop photos for this subject and date range.</Empty></div>}
    {Boolean(page.data?.items.length) && <section className="panel observe-panel">
      <h2>Choose two observations</h2>
      <div className="observation-list">{page.data!.items.map(item => {
        const checked = selected.some(value => value.jobId === item.jobId)
        return <button type="button" className={'observation' + (checked ? ' chosen' : '')} onClick={() => toggle(item)} key={item.jobId}
          aria-pressed={checked} aria-label={'Select photo from ' + calendarDate(item.captureDate) + ', ending ' + item.jobId.slice(-4)}>
          <img src={media(item.previewAssetId)} alt="" loading="lazy" />
          <span><strong>{calendarDate(item.captureDate)}</strong><small>{item.outcome === 'detected' ? 'Plant highlighted' : 'Inconclusive'}</small></span>
          {checked && <Check size={17} />}
        </button>
      })}</div>
      <Pagination cursor={page.data?.nextCursor ?? null} onNext={page.next} onBack={page.back} />
    </section>}
    {selected.length > 0 && <section className="compare-results section" aria-label="Crop photo comparison">
      <h2>Side-by-side comparison</h2>
      {selected.length === 1 && <p role="status">Choose a second observation for this subject.</p>}
      <div className="comparison-grid">{selected.slice().sort((a, b) => a.captureDate.localeCompare(b.captureDate) || a.jobId.localeCompare(b.jobId)).map(item =>
        <article className="panel" key={item.jobId}>
          <div className="comparison-caption"><h3>{calendarDate(item.captureDate)}</h3><Link className="text-link" to={'/history/' + item.jobId}>Open analysis <ArrowRight size={15} /></Link></div>
          <Photo id={item.previewAssetId} region={item.plantRegion} alt={'Crop observation from ' + calendarDate(item.captureDate)} />
          {item.reasonCode && <p className="comparison-caption">{reasons[item.reasonCode]}</p>}
        </article>)}</div>
    </section>}
  </>
}
function Compare() {
  const [filters, setFilters] = useSearchParams()
  const subjectType = filters.get('subjectType') ?? 'field'
  const subjectId = filters.get('subjectId') ?? ''
  const from = filters.get('from') ?? ''
  const to = filters.get('to') ?? ''
  const query = new URLSearchParams({ subjectType, subjectId, ...(from && { from }), ...(to && { to }) }).toString()
  return <>
    <Link className="text-link back" to="/crop"><ArrowLeft size={16} /> Crop photos</Link>
    <Heading title="Compare crop photos" action={<Link to="/crop" className="button secondary"><Camera size={17} /> Add a photo</Link>}>
      See how the same field or plant changes across dated photos.
    </Heading>
    <form key={query} className="panel filters compare-filters" onSubmit={event => {
      event.preventDefault()
      const next = new URLSearchParams()
      for (const [key, value] of new FormData(event.currentTarget)) if (String(value).trim()) next.set(key, String(value).trim())
      setFilters(next)
    }}>
      <label>Subject type<select name="subjectType" defaultValue={subjectType}><option value="field">Field</option><option value="plant">Plant</option></select></label>
      <label>Subject identifier<input name="subjectId" defaultValue={subjectId} required maxLength={64} placeholder="e.g. North field" /></label>
      <label>From date<input type="date" name="from" defaultValue={from} /></label>
      <label>To date<input type="date" name="to" defaultValue={to} /></label>
      <button className="button primary">Find photos <ArrowRight size={17} /></button>
    </form>
    {subjectId ? <Comparisons key={query} query={query} /> : <div className="panel"><Empty icon={GitCompareArrows}>Enter a subject identifier to find dated photos.</Empty></div>}
  </>
}

const navigation = [
  ['/', 'Overview', House], ['/disease', 'Diagnosis', ScanLine], ['/intrusion', 'Live camera', Video],
  ['/crop', 'Crop photos', Sprout], ['/history', 'History', History], ['/alerts', 'Alerts', Bell],
] as const
function App() {
  const location = useLocation()
  useEffect(() => { window.scrollTo(0, 0) }, [location.pathname])
  return <>
    <a className="skip-link" href="#main">Skip to content</a>
    <header className="site-header">
      <div className="topbar">
        <Link className="brand" to="/" aria-label="CaneWatch home"><span className="brand-icon"><Leaf size={22} /></span>CaneWatch</Link>
        <nav aria-label="Main navigation">{navigation.map(([path, label, Icon]) => <NavLink key={path} to={path} end={path === '/'}>
          <Icon size={17} /><span>{label}</span>
        </NavLink>)}</nav>
      </div>
    </header>
    <main id="main" className="main-content" key={location.pathname} tabIndex={-1}>
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/disease" element={<Upload kind="disease" />} />
        <Route path="/crop" element={<Upload kind="crop" />} />
        <Route path="/intrusion" element={<CameraPage />} />
        <Route path="/crop/compare" element={<Compare />} />
        <Route path="/history" element={<HistoryPage />} />
        <Route path="/history/:id" element={<Detail />} />
        <Route path="/alerts" element={<AlertsPage />} />
        <Route path="*" element={<Heading title="Page unavailable"><Link to="/" className="text-link">Return to the dashboard</Link></Heading>} />
      </Routes>
    </main>
    <footer className="footer-band">
      <div className="site-footer"><span><Leaf size={18} aria-hidden="true" /> CaneWatch</span><span>Smart sugarcane monitoring</span></div>
    </footer>
  </>
}

createRoot(document.getElementById('root')!).render(<StrictMode><BrowserRouter><App /></BrowserRouter></StrictMode>)
