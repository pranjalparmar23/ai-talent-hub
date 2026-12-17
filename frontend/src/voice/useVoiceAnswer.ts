/**
 * useVoiceAnswer — speak an answer, get its text (Phase 8, tasks 8 and 9).
 *
 *   const voice = useVoiceAnswer({ sessionId, maxSeconds, onText: (text) => setDraft(text) })
 *   <button onClick={voice.status === 'recording' ? voice.stop : voice.start} />
 *
 * It joins useVoiceRecorder to POST /interview/{id}/transcribe: click to start, click
 * to stop, and the words come back through `onText`. Nothing is sent to the interviewer:
 * the screen puts the text in the answer box, the candidate edits it, and sends it as any
 * typed answer.
 *
 * `onText(text, clipId)` also gets the `clip_id` the server gave for the recording (Phase 8,
 * task 10), or null when it gave none. The screen keeps it with the answer and sends it
 * back, so the server can attach the delivery numbers (pace, filler words, pauses) to that
 * answer. The id is only a name: the numbers themselves never come to the browser here.
 *
 * - `status`: idle → requesting (waiting for the microphone) → recording → transcribing → idle.
 * - `level`: how loud it is while recording (volume meter, "speaking"), from useAudioLevel.
 *   It is shown in every mode, but only `handsFree` acts on it.
 * - `handsFree`: the candidate does not click stop. A pause of about 2 seconds after
 *   they have spoken ends the recording and sends it for transcription. If nobody speaks
 *   for 8 seconds the recording is thrown away, nothing is sent, and `error` says so; the
 *   microphone is not opened again by itself. Without `handsFree`, the sound is only
 *   shown: a candidate who is thinking is never cut off. `autoStop` tells the screen
 *   which of the two is true right now (it is false when this browser cannot measure
 *   the sound, so the candidate stops by hand).
 * - `error` is a sentence ready to show (or null), from the recorder or from the server.
 *   Typing stays available for every one of them. It is cleared by the next start().
 * - `start()` is ignored while a recording or a transcription is under way, and when
 *   `enabled` is false.
 * - `cancel()` throws the recording away, or gives up waiting for the text: whatever
 *   arrives later is ignored. Leaving the screen, or changing `sessionId`, does the same.
 * - The server refuses a recording from a candidate who has not agreed to being recorded
 *   (403 consent_required). When `onConsentRequired` is given it is called, and `error` is
 *   left empty: the screen asks for the agreement instead of showing a message.
 * - The audio exists only for the one request. It is not kept, stored or logged.
 *
 * See docs/architecture/voice.md ("Voice controls").
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { candidateAPI, MAX_CLIP_ID_LENGTH, type TranscribeResponse } from '../services/api'
import { voiceError } from '../shared/errors'
import { recorderMessage, transcribeMessage } from './voiceMessages'
import { useAudioLevel, type AudioLevel } from './useAudioLevel'
import { useVoiceRecorder, type VoiceRecording } from './useVoiceRecorder'
import type { ActivityOptions, ActivityOutcome } from './voiceActivity'

export type VoiceAnswerStatus = 'idle' | 'requesting' | 'recording' | 'transcribing'

export interface UseVoiceAnswerOptions {
  /** The interview. Without one nothing can be sent. */
  sessionId: string | undefined
  /** Longest answer in seconds: the server's `max_recording_seconds`. */
  maxSeconds?: number
  /** False hides nothing by itself, but makes start() do nothing. Default true. */
  enabled?: boolean
  /** Stop on a pause and give up when nobody speaks (see above). Default false. */
  handsFree?: boolean
  /** Settings for the pause detector, for tuning and tests. */
  detector?: Partial<ActivityOptions>
  /**
   * Called with the words that were said (never empty), and the clip id of the recording
   * (null when there is none). The latest function is used.
   */
  onText: (text: string, clipId: string | null) => void
  /**
   * Called when the server refuses the recording because the candidate has not agreed to
   * being recorded (consent_required), for example after withdrawing in another window.
   * The latest function is used. Without it the server's sentence is shown as `error`.
   */
  onConsentRequired?: () => void
}

export interface VoiceAnswer {
  /** False when this browser or page cannot record. */
  supported: boolean
  status: VoiceAnswerStatus
  /** Whole seconds recorded so far; 0 when not recording. */
  elapsedSeconds: number
  /** The longest answer, in seconds. */
  maxSeconds: number
  /** The sound while recording; idle otherwise. See useAudioLevel. */
  level: AudioLevel
  /** True while a pause will end the recording by itself: hands-free, and the sound can be measured. */
  autoStop: boolean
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

/** Hands-free gave up because nobody spoke. Nothing was recorded or sent. */
const NOBODY_SPOKE =
  'We did not hear anything, so nothing was sent. Click the microphone to try again, or type your answer.'

/** One request for a transcript. `cancelled` means: ignore whatever it still reports. */
interface Run {
  controller: AbortController
  cancelled: boolean
}

export function useVoiceAnswer(options: UseVoiceAnswerOptions): VoiceAnswer {
  const { sessionId, enabled = true, handsFree = false } = options

  const [transcribing, setTranscribing] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [remaining, setRemaining] = useState<TranscribeResponse['remaining']>(null)

  // The latest values, read by callbacks that outlive a render.
  const latest = useRef({
    sessionId,
    enabled,
    handsFree,
    onText: options.onText,
    onConsentRequired: options.onConsentRequired,
  })
  useEffect(() => {
    latest.current = {
      sessionId,
      enabled,
      handsFree,
      onText: options.onText,
      onConsentRequired: options.onConsentRequired,
    }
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
      let clipId: string | null = null
      let consentMissing = false
      try {
        const { data } = await candidateAPI.transcribeAnswer(id, recording, run.controller.signal)
        if (run.cancelled) return
        setRemaining(data.remaining ?? null)
        heard = typeof data.text === 'string' ? data.text.trim() : ''
        // A name that the server would refuse (too long) is not worth sending back: it
        // would stop the whole answer from being sent.
        clipId =
          typeof data.clip_id === 'string' && data.clip_id !== '' && data.clip_id.length <= MAX_CLIP_ID_LENGTH
            ? data.clip_id
            : null
        if (heard === '') {
          setFailure(transcribeMessage({ code: 'no_speech', message: NOTHING_HEARD }))
        }
      } catch (err) {
        const error = await voiceError(err)
        if (run.cancelled) return
        // The screen asks for the agreement itself: no message of ours on top of that.
        if (error.code === 'consent_required' && latest.current.onConsentRequired) {
          consentMissing = true
        } else {
          setFailure(transcribeMessage(error))
        }
      } finally {
        if (!run.cancelled) {
          runRef.current = null
          setTranscribing(false)
        }
      }
      // Outside the try, so a fault in the screen's own handler is not reported as a
      // voice error. `heard` is only set by a run that was not cancelled.
      if (heard !== '') latest.current.onText(heard, clipId)
      if (consentMissing) latest.current.onConsentRequired?.()
    },
    [abandon],
  )

  const recorder = useVoiceRecorder({
    maxSeconds: options.maxSeconds,
    onRecording: (recording) => void transcribe(recording),
  })
  const { start: startRecording, stop, cancel: cancelRecording, clearError: clearRecorderError } =
    recorder

  // The sound of the recording. Only hands-free mode acts on a pause or on silence.
  const onPause = useCallback(
    (outcome: ActivityOutcome) => {
      if (!latest.current.handsFree) return
      if (outcome === 'silence') {
        stop()
        return
      }
      cancelRecording()
      setFailure(NOBODY_SPOKE)
    },
    [stop, cancelRecording],
  )
  const level = useAudioLevel(recorder.stream, { detector: options.detector, onFinished: onPause })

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
    level,
    autoStop: handsFree && level.available && recorder.status === 'recording',
    error,
    remaining,
    start,
    stop,
    cancel,
    clearError,
  }
}