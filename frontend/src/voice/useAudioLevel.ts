/**
 * Measures the microphone while the candidate answers (Phase 8, task 9).
 *
 * Give it the live stream from `useVoiceRecorder`. It listens through the Web Audio
 * API, feeds the loudness to the voice-activity detector in `voiceActivity.ts`, and
 * reports three things: a volume meter, whether the candidate is speaking, and, once
 * they have finished (or never started), why. It never records and never plays: the
 * stream goes into an analyser that is not connected to the speakers, so there is no
 * feedback, and no sound leaves this hook.
 *
 * If the browser cannot measure (no Web Audio, or the audio context will not start),
 * `available` becomes false and nothing is ever reported as finished. The recording
 * then works as before and the candidate stops it by hand.
 *
 * To keep the screen from redrawing twenty times a second, the meter is published in
 * steps of 0.1 and only when it changes.
 *
 * See docs/architecture/voice.md ("Hands-free and voice activity").
 */
import { useEffect, useRef, useState } from 'react'
import {
  meterFill,
  normalizeActivityOptions,
  rmsFromBytes,
  startActivity,
  stepActivity,
  type ActivityOptions,
  type ActivityOutcome,
  type ActivityPhase,
  type ActivityState,
} from './voiceActivity'

/** How often the sound is measured. Speech start is judged in 150 ms, so this is fine enough. */
export const SAMPLE_INTERVAL_MS = 50
/** Size of the analysis window: 1024 samples is about 23 ms at 44.1 kHz. */
export const FFT_SIZE = 1024
/** The meter is published in steps of 1 / METER_STEPS. */
export const METER_STEPS = 10
/** If the audio context is not running this long after the start, give up measuring. */
export const START_TIMEOUT_MS = 2000

export interface UseAudioLevelOptions {
  /** Measure only while true. Default true. */
  enabled?: boolean
  /** Detector settings. Read when a stream arrives; changing them later has no effect. */
  detector?: Partial<ActivityOptions>
  /** Milliseconds between measurements. Default 50. */
  intervalMs?: number
  /** Called once when the candidate has paused after speaking, or nobody spoke. */
  onFinished?: (outcome: ActivityOutcome) => void
}

export interface AudioLevel {
  /** False when this browser could not measure the sound; the answer is stopped by hand. */
  available: boolean
  /** `idle` until a stream is being measured. */
  phase: ActivityPhase | 'idle'
  /** How loud it is now, 0 to 1, in steps of 0.1. 0 when nothing is measured. */
  meter: number
  /** True while the candidate is talking. */
  speaking: boolean
  /** True once speech has been heard, even if it has paused. */
  heardSpeech: boolean
  /** Set when `phase` is `finished`. */
  outcome: ActivityOutcome | null
}

const IDLE: AudioLevel = {
  available: true,
  phase: 'idle',
  meter: 0,
  speaking: false,
  heardSpeech: false,
  outcome: null,
}

const UNAVAILABLE: AudioLevel = { ...IDLE, available: false }

type AudioContextClass = new () => AudioContext

function audioContextClass(): AudioContextClass | null {
  const scope = globalThis as {
    AudioContext?: AudioContextClass
    webkitAudioContext?: AudioContextClass
  }
  return scope.AudioContext ?? scope.webkitAudioContext ?? null
}

function level(state: ActivityState, meter: number): AudioLevel {
  return {
    available: true,
    phase: state.phase,
    meter: state.phase === 'finished' ? 0 : meter,
    speaking: state.phase === 'speaking',
    heardSpeech: state.heardSpeech,
    outcome: state.outcome,
  }
}

function same(a: AudioLevel, b: AudioLevel): boolean {
  return (
    a.available === b.available &&
    a.phase === b.phase &&
    a.meter === b.meter &&
    a.speaking === b.speaking &&
    a.heardSpeech === b.heardSpeech &&
    a.outcome === b.outcome
  )
}

export function useAudioLevel(
  stream: MediaStream | null,
  options: UseAudioLevelOptions = {},
): AudioLevel {
  const { enabled = true } = options
  const [measured, setMeasured] = useState<AudioLevel>(IDLE)

  // The latest options, read by the timer, which outlives a render.
  const latest = useRef(options)
  useEffect(() => {
    latest.current = options
  })

  useEffect(() => {
    if (!stream || !enabled) {
      setMeasured(IDLE)
      return undefined
    }
    const Context = audioContextClass()
    if (!Context) {
      setMeasured(UNAVAILABLE)
      return undefined
    }

    let context: AudioContext | null = null
    let source: MediaStreamAudioSourceNode | null = null
    let timer: ReturnType<typeof setInterval> | null = null
    let released = false

    /** Stop measuring and let go of every audio resource. Safe to call twice. */
    const release = () => {
      if (released) return
      released = true
      if (timer !== null) clearInterval(timer)
      timer = null
      try {
        source?.disconnect()
      } catch {
        // already disconnected
      }
      try {
        void context?.close().catch(() => {})
      } catch {
        // already closed
      }
    }

    let analyser: AnalyserNode
    try {
      context = new Context()
      source = context.createMediaStreamSource(stream)
      analyser = context.createAnalyser()
      analyser.fftSize = FFT_SIZE
      // Into the analyser only. Never to the speakers: that would play the candidate back.
      source.connect(analyser)
    } catch {
      release()
      setMeasured(UNAVAILABLE)
      return undefined
    }
    const running = context

    // Safari and some Chrome set-ups start the context suspended.
    try {
      void Promise.resolve(running.resume()).catch(() => {})
    } catch {
      // the tick below notices a context that never starts
    }

    const detector = normalizeActivityOptions(latest.current.detector)
    const intervalMs =
      Number.isFinite(latest.current.intervalMs) && (latest.current.intervalMs as number) > 0
        ? (latest.current.intervalMs as number)
        : SAMPLE_INTERVAL_MS
    const samples = new Uint8Array(analyser.fftSize)
    const openedAtMs = performance.now()
    let activity: ActivityState | null = null
    let shown: AudioLevel = IDLE
    setMeasured(IDLE)

    const publish = (next: AudioLevel) => {
      if (same(shown, next)) return
      shown = next
      setMeasured(next)
    }

    timer = setInterval(() => {
      if (released) return
      const now = performance.now()

      if (running.state !== 'running') {
        if (now - openedAtMs >= START_TIMEOUT_MS) {
          release()
          publish(UNAVAILABLE)
        } else {
          try {
            void Promise.resolve(running.resume()).catch(() => {})
          } catch {
            // try again on the next tick
          }
        }
        return
      }

      analyser.getByteTimeDomainData(samples)
      const loudness = rmsFromBytes(samples)
      // The detector's clock starts when sound first arrives, so the time spent waiting for
      // the audio context does not count against the candidate.
      activity = stepActivity(activity ?? startActivity(now), { atMs: now, level: loudness }, detector)
      const meter = Math.round(meterFill(loudness) * METER_STEPS) / METER_STEPS
      publish(level(activity, meter))

      if (activity.phase === 'finished') {
        const outcome = activity.outcome
        release()
        if (outcome) latest.current.onFinished?.(outcome)
      }
    }, intervalMs)

    return () => {
      release()
    }
  }, [stream, enabled])

  return measured
}