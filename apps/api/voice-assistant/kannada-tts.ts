import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { ApiError } from '../errors.js'

const run = promisify(execFile)
let busy = false

export async function synthesizeKannada(text: string, signal: AbortSignal) {
  const python = process.env.TTS_PYTHON_BIN?.trim()
  if (!python) throw new ApiError(503, 'TTS_UNAVAILABLE', 'Local Kannada audio is not configured.')
  if (busy) throw new ApiError(429, 'TTS_BUSY', 'Kannada audio is already being generated. Try again shortly.')
  busy = true
  try {
    const task = run(resolve(python), [resolve('workers/ai/kannada_tts.py')], {
      encoding: 'buffer', maxBuffer: 24 * 1024 * 1024, timeout: 240_000, windowsHide: true, signal,
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
        HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', OMP_NUM_THREADS: '4',
      },
    })
    task.child.stdin?.on('error', () => {})
    task.child.stdin?.end(text, 'utf8')
    const { stdout, stderr } = await task
    if (stdout.length <= 44 || stdout.toString('ascii', 0, 4) !== 'RIFF') throw new Error('Invalid WAV')
    const device = /tts_device=(cuda|cpu)/.exec(stderr.toString())?.[1]
    if (device) console.log(JSON.stringify({ event: 'kannada_tts', device }))
    return stdout
  } catch {
    throw new ApiError(503, 'TTS_UNAVAILABLE', 'Local Kannada audio could not be generated. The written reply is still available.')
  } finally {
    busy = false
  }
}
