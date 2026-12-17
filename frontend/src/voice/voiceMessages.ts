/**
 * What the interview screen says about voice (Phase 8, task 8). Pure functions: a code
 * goes in, a sentence comes out, so every message can be tested without a browser.
 *
 * Three sources of trouble, three functions:
 * - `recorderMessage`: the microphone or the recorder (codes from useVoiceRecorder).
 * - `transcribeMessage`: the call that turns a recording into text (a VoiceError).
 * - `speechNotice`: reading a question aloud (the state of useSpeech).
 *
 * Two fixed lines (task 13): `ENGLISH_ONLY`, beside the microphone, and `CHECK_SPOKEN`, under
 * the answer box once words were spoken into it.
 *
 * And two lines for a recording in progress (task 9): `recordingHint`, under the stop
 * button, and `recordingAnnouncement`, for screen readers.
 *
 * Typing is always available, so each message that blocks listening says so.
 * See docs/architecture/voice.md ("Voice controls").
 */

import type { VoiceError } from '../shared/errors'
import { formatClock, type RecorderErrorCode } from './recorderSupport'
import type { AudioLevel } from './useAudioLevel'
import type { Speech } from './useSpeech'

export const TYPE_INSTEAD = 'You can type your answer instead.'

/**
 * Beside the microphone, so a candidate knows before speaking. The listening model, the
 * filler-word list and the reading voices are all English (docs/architecture/voice.md,
 * open item 37). It is not in the consent wording, so it needs no new consent version.
 */
export const ENGLISH_ONLY = 'Voice understands English only.'

/**
 * Under the answer box while it holds words that were spoken. Speech to text can mishear,
 * most of all on names and technical terms, and the answer is judged as written.
 */
export const CHECK_SPOKEN = 'Voice can mishear. Read your answer and fix any words before you send it.'

const RECORDER_MESSAGES: Record<RecorderErrorCode, string> = {
  unsupported: `Recording is not available in this browser or on this page (it needs https). ${TYPE_INSTEAD}`,
  permission_denied:
    "The microphone is blocked. Allow it in your browser's site settings and try again, or type your answer.",
  no_microphone: 'No microphone was found. Connect one and try again, or type your answer.',
  mic_in_use:
    'The microphone could not be started. Another app may be using it. Close that app and try again, or type your answer.',
  recorder_failed: 'The recording failed. Try again, or type your answer.',
  too_short: 'That recording was too short. Click the microphone, speak, then click stop.',
}

/** The sentence for a recorder error. */
export function recorderMessage(code: RecorderErrorCode): string {
  return RECORDER_MESSAGES[code]
}

/**
 * Our own sentences for trouble that never reached the server's code list. Any other
 * code was sent by the server together with a sentence that is short and safe to show,
 * so that sentence is used as it is (a Map, so a code like "constructor" finds nothing).
 */
const CLIENT_MESSAGES = new Map<string, string>([
  ['network', 'Could not reach the server. Check your connection, or type your answer.'],
  ['timeout', 'Turning your recording into text took too long. Try again, or type your answer.'],
  ['unknown', `Voice is not available right now. ${TYPE_INSTEAD}`],
])

/** "http_502": an error body the server did not shape, such as a page from a proxy. */
const UNSHAPED = /^http_\d+$/

/** "20 seconds", "1 minute", "3 hours": a wait in the largest unit that fits, rounded up. */
export function waitPhrase(seconds: number | undefined): string | null {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return null
  const unit = (n: number, name: string) => `${n} ${name}${n === 1 ? '' : 's'}`
  if (seconds < 60) return unit(Math.ceil(seconds), 'second')
  if (seconds < 3600) return unit(Math.ceil(seconds / 60), 'minute')
  return unit(Math.ceil(seconds / 3600), 'hour')
}

/**
 * The sentence for a failed transcription, or null when nothing should be shown
 * (the app cancelled the call itself). A wait that the server named is added unless
 * the server's own sentence already tells the candidate to try again.
 */
export function transcribeMessage(error: VoiceError): string | null {
  if (error.code === 'aborted') return null

  const own = CLIENT_MESSAGES.get(error.code)
  if (own !== undefined) return own
  if (UNSHAPED.test(error.code)) return CLIENT_MESSAGES.get('unknown') ?? error.message

  const wait = waitPhrase(error.retryAfter)
  if (wait === null || /try again/i.test(error.message)) return error.message
  return `${error.message} Try again in ${wait}.`
}

/**
 * A line about reading aloud, or null when all is well. The question is always on the
 * screen too, so none of these stops the interview. The most useful line wins:
 * a click is needed, then a failure, then a change to the browser's voice.
 */
export function speechNotice(speech: Pick<Speech, 'blocked' | 'error' | 'fellBackFrom'>): string | null {
  if (speech.blocked) return 'Your browser needs a click before it can read aloud. Press Play.'
  if (speech.error === 'unsupported') {
    return 'This browser cannot read aloud. The question is on the screen.'
  }
  if (speech.error === 'speech_failed') {
    return 'The voice could not read this question. It is on the screen.'
  }
  if (speech.fellBackFrom !== null) return "Using your browser's voice."
  return null
}

export interface RecordingView {
  elapsedSeconds: number
  maxSeconds: number
  /** A pause will end the recording by itself (hands-free, and the sound can be measured). */
  autoStop: boolean
  level: Pick<AudioLevel, 'speaking' | 'heardSpeech'>
}

/**
 * The line under the stop button while recording: the time, then what to do. By hand,
 * it says to click. Hands-free, it says what the microphone is waiting for or hearing.
 */
export function recordingHint(view: RecordingView): string {
  const clock = `Recording ${formatClock(view.elapsedSeconds)} / ${formatClock(view.maxSeconds)}.`
  if (!view.autoStop) return `${clock} Click to stop.`
  if (!view.level.heardSpeech) return `${clock} Waiting for you to speak.`
  if (view.level.speaking) return `${clock} Hearing you. It stops when you pause.`
  return `${clock} It stops when you pause.`
}

/** What a screen reader hears when recording starts. Not repeated as the time moves on. */
export function recordingAnnouncement(autoStop: boolean): string {
  return autoStop ? 'Recording started. It stops when you pause.' : 'Recording started.'
}