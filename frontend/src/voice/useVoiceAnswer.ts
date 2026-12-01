/**
 * useVoiceAnswer — speak an answer, get its text (Phase 8, task 8).
 *
 *   const voice = useVoiceAnswer({ sessionId, maxSeconds, onText: (text) => setDraft(text) })
 *   <button onClick={voice.status === 'recording' ? voice.stop : voice.start} />
 *
 * It joins useVoiceRecorder to POST /interview/{id}/transcribe: click to start, click
 * to stop, and the words come back through `onText`. Nothing is sent to the interviewer:
 * the screen puts the text in the answer box, the candidate edits it, and sends it as any
 * typed answer.
 *
 * - `status`: idle → requesting (waiting for the microphone) → recording → transcribing → idle.
 * - `error` is a sentence ready to show (or null), from the recorder or from the server.
 *   Typing stays available for every one of them. It is cleared by the next start().
 * - `start()` is ignored while a recording or a transcription is under way, and when
 *   `enabled` is false.
 * - `cancel()` throws the recording away, or gives up waiting for the text: whatever
 *   arrives later is ignored. Leaving the screen, or changing `sessionId`, does the same.
 * - The audio exists only for the one request. It is not kept, stored or logged.
 *
 * See docs/architecture/voice.md ("Voice controls").
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { candidateAPI, type TranscribeResponse } from '../services/api'
import { voiceError } from '../shared/errors'
import { recorderMessage, transcribeMessage } from './voiceMessages'
import { useVoiceRecorder, type VoiceRecording } from './useVoiceRecorder'

export type VoiceAnswerStatus = 'idle' | 'requesting' | 'recording' | 'transcribing'

export interface UseVoiceAnswerOptions {
  /** The interview. Without one nothing can be sent. */
  sessionId: string | undefined
  /** Longest answer in seconds: the server's `max_recording_seconds`. */
  maxSeconds?: number
  /** False hides nothing by itself, but makes start() do nothing. Default true. */
  enabled?: boolean
  /** Called with the words that were said (never empty). The latest function is used. */
  onText: (text: string) => void
}

export interface VoiceAnswer {
  /** False when this browser or page cannot record. */
  supported: boolean
  status: VoiceAnswerStatus
  /** Whole seconds recorded so far; 0 when not recording. */
  elapsedSeconds: number
  /** The longest answer, in seconds. */
  maxSeconds: number
  /** What to tell the candidate about the last attempt, or null. */
  error: string | null
  /** What this user can still use today, as of the last transcript; null if unknown. */
  remaining: TranscribeResponse['remaining']
  start: () => Promise<void>
  /** Finish the recording; the text follows. */
  stop: () => void
  /** Throw the recording away, or stop waiting for its text. */
  cancel: () => void
  clearError: () => void
}

/** Same words as the server's `no_speech`, for a transcript that came back blank. */
const NOTHING_HEARD = 'We could not hear anything. Please try again, or type your answer.'

/** One request for a transcript. `cancelled` means: ignore whatever it still reports. */
interface Run {
  controller: AbortController
  cancelled: boolean
}

export function useVoiceAnswer(options: UseVoiceAnswerOptions): VoiceAnswer {
  const { sessionId, enabled = true } = options

  const [transcribing, setTranscribing] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [remaining, setRemaining] = useState<TranscribeResponse['remaining']>(null)

  // The latest values, read by callbacks that outlive a render.
  const latest = useRef({ sessionId, enabled, onText: options.onText })
  useEffect(() => {
    latest.current = { sessionId, enabled, onText: options.onText }
  })

  const runRef = useRef<Run | null>(null)

  /** Give up on the request in flight, if any. Nothing it reports is used. */
  const abandon = useCallback(() => {
    const run = runRef.current
    runRef.current = null
    if (run) {
      run.cancelled = true
      run.controller.abort()
    }
  }, [])

  const transcribe = useCallback(
    async (recording: VoiceRecording) => {
      const id = latest.current.sessionId
      if (!id) {
        setFailure(transcribeMessage({ code: 'unknown', message: '' }))
        return
      }
      abandon()
      const run: Run = { controller: new AbortController(), cancelled: false }
      runRef.current = run
      setFailure(null)
      setTranscribing(true)

      let heard = ''
      try {
        const { data } = await candidateAPI.transcribeAnswer(id, recording, run.controller.signal)
        if (run.cancelled) return
        setRemaining(data.remaining ?? null)
        heard = typeof data.text === 'string' ? data.text.trim() : ''
        if (heard === '') {
          setFailure(transcribeMessage({ code: 'no_speech', message: NOTHING_HEARD }))
        }
      } catch (err) {
        const error = await voiceError(err)
        if (run.cancelled) return
        setFailure(transcribeMessage(error))
      } finally {
        if (!run.cancelled) {
          runRef.current = null
          setTranscribing(false)
        }
      }
      // Outside the try, so a fault in the screen's own handler is not reported as a
      // voice error. `heard` is only set by a run that was not cancelled.
      if (heard !== '') latest.current.onText(heard)
    },
    [abandon],
  )

  const recorder = useVoiceRecorder({
    maxSeconds: options.maxSeconds,
    onRecording: (recording) => void transcribe(recording),
  })
  const { start: startRecording, stop, cancel: cancelRecording, clearError: clearRecorderError } =
    recorder

  const start = useCallback(async () => {
    if (!latest.current.enabled || runRef.current) return
    setFailure(null)
    await startRecording()
  }, [startRecording])

  const cancel = useCallback(() => {
    abandon()
    setTranscribing(false)
    setFailure(null)
    cancelRecording()
  }, [abandon, cancelRecording])

  const clearError = useCallback(() => {
    setFailure(null)
    clearRecorderError()
  }, [clearRecorderError])

  // Leaving the screen, or moving to another interview, ends everything in progress.
  useEffect(() => {
    return () => {
      abandon()
      cancelRecording()
      setTranscribing(false)
      setFailure(null)
      setRemaining(null)
    }
  }, [sessionId, abandon, cancelRecording])

  const status: VoiceAnswerStatus = transcribing ? 'transcribing' : recorder.status
  const error = failure ?? (recorder.error ? recorderMessage(recorder.error) : null)

  return {
    supported: recorder.supported,
    status,
    elapsedSeconds: recorder.elapsedSeconds,
    maxSeconds: recorder.maxSeconds,
    error,
    remaining,
    start,
    stop,
    cancel,
    clearError,
  }
}