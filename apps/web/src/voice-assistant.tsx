import { useEffect, useId, useRef, useState } from 'react'
import { AudioLines, ChevronDown, ChevronUp, LoaderCircle, Mic, Send, Square, Trash2, Volume2 } from 'lucide-react'
import { voiceHistoryLimit, voiceQuestionLimit, type VoiceExchange, type VoiceLanguage,
  type VoiceChatResponse } from '../../../packages/contracts/voice-assistant'
import { useVoiceSpeech } from './voice-speech'
import './voice-assistant.css'

type Exchange = VoiceExchange & { language: VoiceLanguage }
type Props = {
  detectionId: string
  resultTitle: string
  request: <T>(path: string, options?: RequestInit) => Promise<T>
}

const questions = {
  en: ['What does this result mean?', 'What should I do first?'],
  kn: ['ಈ ಫಲಿತಾಂಶದ ಅರ್ಥವೇನು?', 'ನಾನು ಮೊದಲು ಏನು ಮಾಡಬೇಕು?'],
}

export function VoiceAssistant({ detectionId, resultTitle, request }: Props) {
  const id = useId()
  const speech = useVoiceSpeech()
  const pending = useRef<AbortController>(null)
  const conversation = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [language, setLanguage] = useState<VoiceLanguage>('en')
  const [history, setHistory] = useState<Exchange[]>([])
  const [draft, setDraft] = useState('')
  const [asking, setAsking] = useState('')
  const [error, setError] = useState('')

  useEffect(() => () => {
    const request = pending.current
    pending.current = null
    request?.abort()
  }, [])
  useEffect(() => {
    const log = conversation.current
    if (open && log) log.scrollTop = log.scrollHeight
  }, [open, history, asking])

  function interrupt() {
    const request = pending.current
    pending.current = null
    request?.abort()
    speech.cancelListening()
    speech.stopSpeaking()
    speech.clearNotice()
    setAsking('')
    setError('')
  }

  function clearConversation() {
    interrupt()
    setHistory([])
    setDraft('')
  }

  async function send(question: string) {
    const text = question.trim()
    if (!text || pending.current) return
    if (text.length > voiceQuestionLimit) {
      setDraft(text.slice(0, voiceQuestionLimit))
      setError('The question was too long. Shorten it before sending.')
      return
    }
    const controller = new AbortController()
    pending.current = controller
    speech.cancelListening()
    speech.stopSpeaking()
    speech.clearNotice()
    setError('')
    setAsking(text)
    setDraft('')
    try {
      const { data } = await request<VoiceChatResponse>('/voice-assistant/chat', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
        body: JSON.stringify({ detectionId, message: text, language,
          conversationHistory: history.map(({ question, reply }) => ({ question, reply })) }),
      })
      if (pending.current !== controller) return
      setHistory(previous => [...previous, { question: text, reply: data.reply, language: data.language }].slice(-voiceHistoryLimit))
      if (data.language === 'en') speech.play(data.reply, data.language)
    } catch (cause) {
      if (pending.current !== controller) return
      setDraft(text)
      setError(cause instanceof TypeError
        ? 'Could not connect to CaneWatch. Check your connection and try again.'
        : cause instanceof Error ? cause.message : 'The assistant could not answer. Try again.')
    } finally {
      if (pending.current === controller) {
        pending.current = null
        setAsking('')
      }
    }
  }

  const status = asking ? 'Processing your question…' : speech.listening ? 'Listening…' :
    speech.preparing ? 'Generating Kannada audio…' : speech.speaking ? 'Speaking…' : error || speech.notice ? 'Needs attention' : 'Ready'

  return <section className="voice-assistant" aria-labelledby={id + '-title'}>
    <div className="assistant-heading">
      <span className="icon-tile lime" aria-hidden="true"><AudioLines size={23} /></span>
      <div>
        <h2 id={id + '-title'}>Voice assistant</h2>
        <p>Ask about this leaf in English or Kannada.</p>
      </div>
      <button type="button" className="button secondary" aria-expanded={open} aria-controls={id + '-panel'}
        onClick={() => { if (open) interrupt(); setOpen(!open) }}>
        {open ? <>Close <ChevronUp size={16} /></> : <>Ask a question <ChevronDown size={16} /></>}
      </button>
    </div>
    <div id={id + '-panel'} className="assistant-panel" hidden={!open}>
      <div className="assistant-toolbar">
        <p className="assistant-context"><strong>Sugarcane</strong> · {resultTitle}</p>
        <label>Reply language <select value={language} disabled={Boolean(asking)}
          onChange={event => {
            speech.cancelListening()
            speech.stopSpeaking()
            speech.clearNotice()
            setLanguage(event.target.value as VoiceLanguage)
          }}>
          <option value="en">English</option>
          <option value="kn" lang="kn">ಕನ್ನಡ (Kannada)</option>
        </select></label>
      </div>
      <div ref={conversation} className="assistant-history" role="log" aria-label="Conversation">
        {history.map(({ question, reply, language }, index) => <div className="assistant-exchange" key={index}>
          <p className="assistant-question" dir="auto">{question}</p>
          <div className="assistant-reply" lang={language}>
            <p>{reply}</p>
            {(language === 'kn' || speech.synthesisAvailable) && <button type="button" className="button quiet" aria-label={`Play reply ${index + 1}`}
              disabled={speech.preparing}
              onClick={() => { speech.cancelListening(); speech.play(reply, language) }}><Volume2 size={16} /> Play reply</button>}
          </div>
        </div>)}
        {asking && <p className="assistant-question" dir="auto">{asking}</p>}
      </div>
      {!history.length && !asking && <div className="assistant-suggestions" lang={language}>
        {questions[language].map(question => <button key={question} className="button secondary" type="button"
          onClick={() => void send(question)}>{question}</button>)}
      </div>}
      <div className="assistant-status" role="status">
        {speech.listening && <span className="assistant-wave" aria-hidden="true"><i /><i /><i /></span>}
        {asking && <LoaderCircle size={17} className="assistant-spin" aria-hidden="true" />}
        {status}
      </div>
      {error && <p className="error-line" role="alert">{error}</p>}
      {speech.notice && <p className="notice" role="status">{speech.notice}</p>}
      {!speech.microphoneAvailable && <p className="assistant-help">Speech recognition is unavailable here. Type your question below.</p>}
      {language === 'en' && !speech.synthesisAvailable && <p className="assistant-help">English replies are available as text on this browser.</p>}
      <form className="assistant-compose" onSubmit={event => { event.preventDefault(); void send(draft) }}>
        <label className="assistant-label">
          Your question
          <input value={draft} maxLength={voiceQuestionLimit}
            placeholder={language === 'kn' ? 'ನಿಮ್ಮ ಪ್ರಶ್ನೆಯನ್ನು ಬರೆಯಿರಿ' : 'Type your question'}
            disabled={Boolean(asking)} onChange={event => setDraft(event.target.value)} />
        </label>
        <div className="assistant-compose-actions">
          {speech.microphoneAvailable && <button type="button" className={'button ' + (speech.listening ? 'primary' : 'secondary')}
            disabled={Boolean(asking)} aria-label={speech.listening ? 'Finish speaking your question' : 'Start microphone'} aria-pressed={speech.listening}
            onClick={() => speech.toggleMicrophone(language, question => void send(question))}>
            {speech.listening ? <Square size={17} /> : <Mic size={17} />}
          </button>}
          <button type="submit" className="button primary" disabled={Boolean(asking) || !draft.trim()}><Send size={16} /> Send</button>
        </div>
      </form>
      <div className="assistant-actions">
        <p className="assistant-help">Gemini receives your questions and the saved leaf result details.</p>
        <div>
          {(speech.speaking || speech.preparing) && <button type="button" className="button quiet" onClick={speech.stopSpeaking}><Square size={15} /> {speech.preparing ? 'Cancel audio' : 'Stop speaking'}</button>}
          <button type="button" className="button quiet" onClick={clearConversation}
            disabled={!history.length && !asking && !draft && !speech.listening}><Trash2 size={16} /> Clear conversation</button>
        </div>
      </div>
    </div>
  </section>
}
