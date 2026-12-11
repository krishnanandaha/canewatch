import { useEffect, useRef, useState } from 'react'
import type { VoiceLanguage } from '../../../packages/contracts/voice-assistant'

type Recognition = {
  lang: string
  continuous: boolean
  interimResults: boolean
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>>; resultIndex: number }) => void) | null
  onerror: ((event: { error: string }) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
  abort(): void
}
type SpeechWindow = Window & {
  SpeechRecognition?: new () => Recognition
  webkitSpeechRecognition?: new () => Recognition
}

const locales = { en: 'en-IN', kn: 'kn-IN' }
type LocalAudio = { controller: AbortController; audio?: HTMLAudioElement; url?: string }

function releaseAudio(playback: LocalAudio) {
  playback.controller.abort()
  playback.audio?.pause()
  if (playback.url) URL.revokeObjectURL(playback.url)
}

const recognitionErrors: Record<string, string> = {
  'not-allowed': 'Microphone access was denied. Allow it in your browser or type your question.',
  'service-not-allowed': 'Your browser blocked speech recognition. You can type your question.',
  'audio-capture': 'No microphone could be reached. Check your microphone or type your question.',
  'language-not-supported': 'Your browser cannot recognize this language. You can still type in it.',
  'no-speech': 'I did not hear a question. Try again or type it.',
  network: 'Speech recognition could not connect. You can still type your question.',
}

export function useVoiceSpeech() {
  const browser = window as SpeechWindow
  const Recognition = browser.SpeechRecognition ?? browser.webkitSpeechRecognition
  const mic = useRef<Recognition>(null)
  const voice = useRef<SpeechSynthesisUtterance>(null)
  const localAudio = useRef<LocalAudio>(null)
  const [listening, setListening] = useState(false)
  const [speaking, setSpeaking] = useState(false)
  const [preparing, setPreparing] = useState(false)
  const [notice, setNotice] = useState('')
  const synthesis = typeof window.speechSynthesis?.speak === 'function' && typeof SpeechSynthesisUtterance === 'function'
    ? window.speechSynthesis : undefined

  useEffect(() => () => {
    const current = mic.current
    mic.current = null
    current?.abort()
    if (localAudio.current) {
      const playback = localAudio.current
      localAudio.current = null
      releaseAudio(playback)
    }
    if (voice.current) {
      voice.current = null
      synthesis?.cancel()
    }
  }, [synthesis])

  function cancelListening() {
    const current = mic.current
    mic.current = null
    current?.abort()
    setListening(false)
  }

  function stopSpeaking() {
    if (localAudio.current) {
      const playback = localAudio.current
      localAudio.current = null
      releaseAudio(playback)
    }
    setPreparing(false)
    if (voice.current) {
      voice.current = null
      synthesis?.cancel()
    }
    setSpeaking(false)
  }

  function toggleMicrophone(language: VoiceLanguage, onText: (text: string) => void) {
    if (mic.current) { mic.current.stop(); return }
    if (!Recognition) return
    stopSpeaking()
    setNotice('')
    const current = new Recognition()
    mic.current = current
    current.lang = locales[language]
    current.continuous = false
    current.interimResults = false
    current.onresult = event => {
      if (mic.current !== current) return
      const text = event.results[event.resultIndex]?.[0]?.transcript.trim()
      cancelListening()
      if (text) onText(text)
      else setNotice(recognitionErrors['no-speech'])
    }
    current.onerror = event => {
      if (mic.current !== current) return
      mic.current = null
      setListening(false)
      setNotice(recognitionErrors[event.error] ?? 'Speech recognition stopped. Try again or type your question.')
    }
    current.onend = () => {
      if (mic.current !== current) return
      mic.current = null
      setListening(false)
    }
    try {
      current.start()
      setListening(mic.current === current)
    } catch {
      mic.current = null
      setNotice('Could not start the microphone. Check browser permissions or type your question.')
    }
  }

  async function playKannada(text: string) {
    const playback: LocalAudio = { controller: new AbortController() }
    localAudio.current = playback
    setPreparing(true)
    function finish() {
      if (localAudio.current !== playback) return false
      stopSpeaking()
      return true
    }
    try {
      const response = await fetch('/api/voice-assistant/kannada-audio', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }), signal: playback.controller.signal,
      })
      if (!response.ok) {
        const body = await response.json().catch(() => undefined)
        throw new Error(body?.error?.message ?? 'Local Kannada audio is unavailable.')
      }
      const wav = await response.blob()
      if (localAudio.current !== playback) return
      playback.url = URL.createObjectURL(wav)
      const audio = new Audio(playback.url)
      playback.audio = audio
      audio.onended = finish
      await audio.play()
      if (localAudio.current !== playback) return
      setPreparing(false)
      setSpeaking(true)
    } catch (error) {
      if (finish()) setNotice(error instanceof Error ? error.message : 'Kannada audio playback was unavailable.')
    }
  }

  function play(text: string, language: VoiceLanguage) {
    stopSpeaking()
    setNotice('')
    if (language === 'kn') {
      void playKannada(text)
      return
    }
    if (!synthesis) return
    const locale = locales[language]
    const voices = synthesis.getVoices()
    const preferred = voices.find(voice => voice.lang.toLowerCase() === locale.toLowerCase())
      ?? voices.find(voice => voice.lang.toLowerCase().split(/[-_]/)[0] === language)
    const utterance = new SpeechSynthesisUtterance(text)
    utterance.lang = preferred?.lang ?? locale
    if (preferred) utterance.voice = preferred
    utterance.rate = .94
    const finish = () => {
      if (voice.current !== utterance) return false
      voice.current = null
      setSpeaking(false)
      return true
    }
    utterance.onend = finish
    utterance.onerror = () => {
      if (finish()) setNotice('Audio playback was unavailable. Try Play reply, or read the written answer.')
    }
    voice.current = utterance
    setSpeaking(true)
    try { synthesis.speak(utterance) }
    catch { if (finish()) setNotice('Audio playback was unavailable. You can read the written answer.') }
  }

  return {
    listening, speaking, preparing, notice, clearNotice: () => setNotice(''), microphoneAvailable: Boolean(Recognition),
    synthesisAvailable: Boolean(synthesis), cancelListening, stopSpeaking, toggleMicrophone, play,
  }
}
