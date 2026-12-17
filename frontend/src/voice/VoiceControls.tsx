/**
 * The voice controls of the interview screen (Phase 8, tasks 8 and 9). They only show state and
 * report clicks: the hooks (useVoiceAnswer, useSpeech, useVoiceSettings) hold the logic,
 * and InterviewChat decides where each control goes and what a click does.
 *
 * - AnswerVoice: the microphone for the answer box (record, stop, cancel, status, errors),
 *   with a volume meter while recording.
 * - ConsentPrompt: "Answer by voice", shown in place of the microphone until the candidate
 *   has agreed to being recorded (task 12). It opens the agreement; it records nothing.
 * - ConsentStatus: "Voice answers: on · Withdraw", shown once they have agreed.
 * - ReadAloudSwitch: "Read questions aloud" on or off.
 * - HandsFreeSwitch: "Hands-free answers" on or off.
 * - ListenButton: reads one question again, or stops it.
 * - SpeechNotice: the line about reading aloud, with a Play button when the browser needs a click.
 *
 * Typing is never blocked by any of them. See docs/architecture/voice.md ("Voice controls").
 */

import { Loader2, Mic, MicOff, Play, Square, Volume2, VolumeX, X } from 'lucide-react'
import { FOCUS_RING, SPIN, TAP_TARGET } from '../shared/a11y'
import type { AudioLevel } from './useAudioLevel'
import type { Speech, SpeechStatus } from './useSpeech'
import type { VoiceAnswer } from './useVoiceAnswer'
import { ENGLISH_ONLY, recordingAnnouncement, recordingHint, speechNotice } from './voiceMessages'

const MUTED = 'text-[#8996AD]'
const ROUND_BUTTON =
  `h-11 w-11 rounded flex items-center justify-center shrink-0 transition-colors ${FOCUS_RING} ` +
  'disabled:opacity-40 disabled:cursor-not-allowed'

/** Say "1 voice recording", "2 voice recordings". */
function recordings(n: number): string {
  return `${n} voice recording${n === 1 ? '' : 's'}`
}

/** From this many recordings left, the candidate is told that voice is running low. */
const LOW_REMAINING = 3

// ── The microphone ────────────────────────────────────────────────────────────

/**
 * How loud the candidate is, as a bar. Green while they are speaking, grey otherwise, so
 * that "the microphone hears me" can be seen. It does not animate for people who ask
 * their system for less motion.
 */
function VolumeMeter({ level }: { level: AudioLevel }) {
  const meter = Number.isFinite(level.meter) ? Math.min(1, Math.max(0, level.meter)) : 0
  const percent = Math.round(meter * 100)
  return (
    <div
      role="meter"
      aria-label="Microphone volume"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      data-speaking={level.speaking}
      className="h-2 w-16 shrink-0 overflow-hidden rounded bg-white/[0.08]"
    >
      <div
        className={`h-full transition-[width] duration-100 motion-reduce:transition-none ${
          level.speaking ? 'bg-[#7CFFC4]' : 'bg-[#8996AD]'
        }`}
        style={{ width: `${percent}%` }}
      />
    </div>
  )
}

export interface AnswerVoiceProps {
  voice: VoiceAnswer
  /** True while an answer is being sent: a new recording cannot start. */
  disabled?: boolean
}

export function AnswerVoice({ voice, disabled = false }: AnswerVoiceProps) {
  const { status, error, remaining, level, autoStop } = voice
  const busy = status !== 'idle'
  const low = remaining !== null && remaining.requests <= LOW_REMAINING

  let hint: string | null = null
  if (status === 'requesting') hint = 'Allow the microphone in your browser…'
  else if (status === 'recording') hint = recordingHint(voice)
  else if (status === 'transcribing') hint = 'Turning your answer into text…'

  const announcement =
    status === 'recording'
      ? recordingAnnouncement(autoStop)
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
            {busy ? <Loader2 size={16} className={SPIN} /> : <Mic size={16} />}
          </button>
        )}

        {status === 'recording' && level.available && <VolumeMeter level={level} />}

        {hint && <span className={`text-xs ${MUTED}`}>{hint}</span>}

        {status === 'idle' && <span className={`text-xs ${MUTED}`}>{ENGLISH_ONLY}</span>}

        {busy && (
          <button
            type="button"
            onClick={voice.cancel}
            className={`${TAP_TARGET} px-2 text-xs ${MUTED} hover:text-[#E7ECF3] underline underline-offset-2 ${FOCUS_RING}`}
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
            className={`h-11 w-11 -m-3.5 flex items-center justify-center shrink-0 rounded ${MUTED} hover:text-[#E7ECF3] ${FOCUS_RING}`}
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

// ── The agreement to be recorded ──────────────────────────────────────────────

export interface ConsentPromptProps {
  /** Open the agreement. */
  onOpen: () => void
  /** True while an answer is being sent. */
  disabled?: boolean
}

/** Stands where the microphone would be, for a candidate who has not agreed to be recorded. */
export function ConsentPrompt({ onOpen, disabled = false }: ConsentPromptProps) {
  return (
    <button
      type="button"
      onClick={onOpen}
      disabled={disabled}
      className={`h-11 ${TAP_TARGET} rounded px-3 flex items-center gap-2 text-sm border border-white/[0.08] ${MUTED} hover:text-[#7CFFC4] hover:border-[#7CFFC4] transition-colors ${FOCUS_RING} disabled:opacity-40 disabled:cursor-not-allowed`}
    >
      <Mic size={16} aria-hidden="true" />
      Answer by voice
    </button>
  )
}

export interface ConsentStatusProps {
  /** Take the agreement back. */
  onWithdraw: () => void
  /** The server is being asked. */
  busy?: boolean
}

/** Tells the candidate that voice answers are on, and lets them switch them off. */
export function ConsentStatus({ onWithdraw, busy = false }: ConsentStatusProps) {
  return (
    <p className={`flex items-center gap-2 text-xs ${MUTED}`}>
      <span>Voice answers: on</span>
      <span aria-hidden="true">·</span>
      <button
        type="button"
        onClick={() => {
          if (!busy) onWithdraw()
        }}
        aria-disabled={busy}
        aria-label="Withdraw permission to record my voice"
        className={`${TAP_TARGET} px-2 underline underline-offset-2 hover:text-[#E7ECF3] ${FOCUS_RING}`}
      >
        {busy ? 'Withdrawing…' : 'Withdraw'}
      </button>
    </p>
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
      className={`${TAP_TARGET} rounded flex items-center gap-1.5 text-xs transition-colors ${FOCUS_RING} ${
        on ? 'text-[#7CFFC4]' : `${MUTED} hover:text-[#E7ECF3]`
      }`}
    >
      {on ? <Volume2 size={14} aria-hidden="true" /> : <VolumeX size={14} aria-hidden="true" />}
      Read questions aloud
    </button>
  )
}

export interface HandsFreeSwitchProps {
  on: boolean
  onChange: (on: boolean) => void
}

export function HandsFreeSwitch({ on, onChange }: HandsFreeSwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      onClick={() => onChange(!on)}
      title="The microphone opens after each question and stops when you pause"
      className={`${TAP_TARGET} rounded flex items-center gap-1.5 text-xs transition-colors ${FOCUS_RING} ${
        on ? 'text-[#7CFFC4]' : `${MUTED} hover:text-[#E7ECF3]`
      }`}
    >
      {on ? <Mic size={14} aria-hidden="true" /> : <MicOff size={14} aria-hidden="true" />}
      Hands-free answers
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
      // 44 px to press, laid out as 28 px: the negative margin takes back the extra room.
      className={`h-11 w-11 -m-2 rounded flex items-center justify-center transition-colors ${MUTED} hover:text-[#7CFFC4] ${FOCUS_RING}`}
    >
      {status === 'loading' ? (
        <Loader2 size={14} className={SPIN} />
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
          className={`${TAP_TARGET} px-2 rounded flex items-center gap-1 text-[#7CFFC4] hover:underline ${FOCUS_RING}`}
        >
          <Play size={12} fill="currentColor" aria-hidden="true" />
          Play
        </button>
      )}
    </p>
  )
}