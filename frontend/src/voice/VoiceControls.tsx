/**
 * The voice controls of the interview screen (Phase 8, task 8). They only show state and
 * report clicks: the hooks (useVoiceAnswer, useSpeech, useVoiceSettings) hold the logic,
 * and InterviewChat decides where each control goes and what a click does.
 *
 * - AnswerVoice: the microphone for the answer box (record, stop, cancel, status, errors).
 * - ReadAloudSwitch: "Read questions aloud" on or off.
 * - ListenButton: reads one question again, or stops it.
 * - SpeechNotice: the line about reading aloud, with a Play button when the browser needs a click.
 *
 * Typing is never blocked by any of them. See docs/architecture/voice.md ("Voice controls").
 */

import { Loader2, Mic, Play, Square, Volume2, VolumeX, X } from 'lucide-react'
import { formatClock } from './recorderSupport'
import type { Speech, SpeechStatus } from './useSpeech'
import type { VoiceAnswer } from './useVoiceAnswer'
import { speechNotice } from './voiceMessages'

const MUTED = 'text-[#8996AD]'
const ROUND_BUTTON =
  'h-10 w-10 rounded flex items-center justify-center shrink-0 transition-colors ' +
  'disabled:opacity-40 disabled:cursor-not-allowed'

/** Say "1 voice recording", "2 voice recordings". */
function recordings(n: number): string {
  return `${n} voice recording${n === 1 ? '' : 's'}`
}

/** From this many recordings left, the candidate is told that voice is running low. */
const LOW_REMAINING = 3

// ── The microphone ────────────────────────────────────────────────────────────

export interface AnswerVoiceProps {
  voice: VoiceAnswer
  /** True while an answer is being sent: a new recording cannot start. */
  disabled?: boolean
}

export function AnswerVoice({ voice, disabled = false }: AnswerVoiceProps) {
  const { status, error, remaining } = voice
  const busy = status !== 'idle'
  const low = remaining !== null && remaining.requests <= LOW_REMAINING

  let hint: string | null = null
  if (status === 'requesting') hint = 'Allow the microphone in your browser…'
  else if (status === 'recording') {
    hint = `Recording ${formatClock(voice.elapsedSeconds)} / ${formatClock(voice.maxSeconds)}. Click to stop.`
  } else if (status === 'transcribing') hint = 'Turning your answer into text…'

  const announcement =
    status === 'recording'
      ? 'Recording started.'
      : status === 'transcribing'
        ? 'Turning your answer into text.'
        : ''

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-3">
        {status === 'recording' ? (
          <button
            type="button"
            onClick={voice.stop}
            aria-label="Stop recording"
            title="Stop recording"
            className={`${ROUND_BUTTON} bg-[#FF6B6B] text-[#0B1220] hover:bg-[#FF8A8A] animate-pulse motion-reduce:animate-none`}
          >
            <Square size={16} fill="currentColor" />
          </button>
        ) : (
          <button
            type="button"
            onClick={() => void voice.start()}
            disabled={disabled || busy}
            aria-label={
              status === 'idle'
                ? 'Record your answer'
                : status === 'requesting'
                  ? 'Waiting for the microphone'
                  : 'Turning your answer into text'
            }
            title="Record your answer"
            className={`${ROUND_BUTTON} border border-white/[0.08] ${MUTED} hover:text-[#7CFFC4] hover:border-[#7CFFC4]`}
          >
            {busy ? <Loader2 size={16} className="animate-spin" /> : <Mic size={16} />}
          </button>
        )}

        {hint && <span className={`text-xs ${MUTED}`}>{hint}</span>}

        {busy && (
          <button
            type="button"
            onClick={voice.cancel}
            className={`text-xs ${MUTED} hover:text-[#E7ECF3] underline underline-offset-2`}
          >
            Cancel
          </button>
        )}
      </div>

      {error && (
        <p role="alert" className="flex items-start gap-2 text-xs text-[#FF9A9A]">
          <span className="flex-1">{error}</span>
          <button
            type="button"
            onClick={voice.clearError}
            aria-label="Dismiss message"
            className={`${MUTED} hover:text-[#E7ECF3] shrink-0`}
          >
            <X size={14} />
          </button>
        </p>
      )}

      {low && !error && (
        <p className={`text-xs ${MUTED}`}>Voice is running low: {recordings(remaining.requests)} left for now.</p>
      )}

      <div role="status" aria-live="polite" className="sr-only">
        {announcement}
      </div>
    </div>
  )
}

// ── Reading aloud ─────────────────────────────────────────────────────────────

export interface ReadAloudSwitchProps {
  on: boolean
  onChange: (on: boolean) => void
}

export function ReadAloudSwitch({ on, onChange }: ReadAloudSwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      onClick={() => onChange(!on)}
      className={`flex items-center gap-1.5 text-xs transition-colors ${
        on ? 'text-[#7CFFC4]' : `${MUTED} hover:text-[#E7ECF3]`
      }`}
    >
      {on ? <Volume2 size={14} aria-hidden="true" /> : <VolumeX size={14} aria-hidden="true" />}
      Read questions aloud
    </button>
  )
}

export interface ListenButtonProps {
  /** What is happening to this question: nothing, its clip is loading, or it is spoken. */
  status: SpeechStatus
  onPlay: () => void
  onStop: () => void
}

export function ListenButton({ status, onPlay, onStop }: ListenButtonProps) {
  const idle = status === 'idle'
  const label = idle
    ? 'Listen to this question'
    : status === 'loading'
      ? 'Loading the voice. Click to cancel'
      : 'Stop reading'

  return (
    <button
      type="button"
      onClick={idle ? onPlay : onStop}
      aria-label={label}
      title={label}
      aria-busy={status === 'loading'}
      className={`h-7 w-7 rounded flex items-center justify-center transition-colors ${MUTED} hover:text-[#7CFFC4]`}
    >
      {status === 'loading' ? (
        <Loader2 size={14} className="animate-spin" />
      ) : idle ? (
        <Volume2 size={14} />
      ) : (
        <Square size={12} fill="currentColor" />
      )}
    </button>
  )
}

export interface SpeechNoticeProps {
  speech: Pick<Speech, 'blocked' | 'error' | 'fellBackFrom'>
  /** Read the current question again, from a click: this is what lets the browser speak. */
  onPlay: () => void
}

export function SpeechNotice({ speech, onPlay }: SpeechNoticeProps) {
  const text = speechNotice(speech)
  if (text === null) return null

  return (
    <p role="status" className={`flex items-center gap-2 text-xs ${MUTED}`}>
      <span>{text}</span>
      {speech.blocked && (
        <button
          type="button"
          onClick={onPlay}
          className="flex items-center gap-1 text-[#7CFFC4] hover:underline"
        >
          <Play size={12} fill="currentColor" aria-hidden="true" />
          Play
        </button>
      )}
    </p>
  )
}