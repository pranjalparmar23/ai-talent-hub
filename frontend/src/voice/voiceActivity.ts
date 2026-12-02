/**
 * Voice-activity detection for the spoken answer (Phase 8, task 9).
 *
 * Decides, from a stream of loudness readings, when the candidate has started talking
 * and when they have finished. It is used to stop a recording after a pause (hands-free
 * mode), to stop waiting when nobody speaks, and to draw the volume meter.
 *
 * Everything here is a pure function of its arguments: no microphone, no clock, no
 * page. The hook that reads the microphone (`useAudioLevel`, step 2) feeds it one
 * reading every few tens of milliseconds, so the rules can be tested with made-up
 * numbers.
 *
 * How it decides:
 *   1. Calibrating. For the first `calibrationMs` it only listens, and takes the
 *      middle (median) reading as the room's background noise.
 *   2. Waiting. Speech starts when the sound stays above the speech threshold for
 *      `speechStartMs`. A cough or a click shorter than that is ignored. The threshold
 *      is never below `minThreshold`, and is `speechRatio` times the background noise
 *      in a noisy room.
 *   3. Speaking. Speech ends when the sound stays below the (lower) release threshold
 *      for `silenceMs`. The release threshold is lower than the start threshold so that
 *      a word trailing off does not count as a pause.
 *   4. No speech. If nobody speaks within `noSpeechMs` of the start, it gives up.
 *
 * Limits: the background noise is measured once, at the start. A room that gets much
 * louder later is not re-measured.
 *
 * See docs/architecture/voice.md ("Hands-free and voice activity").
 */

/** Where the detector is in its life. `finished` is final. */
export type ActivityPhase = 'calibrating' | 'waiting' | 'speaking' | 'finished'

/** Why the detector finished: the candidate paused after speaking, or never spoke. */
export type ActivityOutcome = 'silence' | 'no_speech'

export interface ActivityOptions {
  /** Time spent measuring the background noise at the start, in milliseconds. */
  calibrationMs: number
  /** The quietest threshold ever used (loudness 0 to 1), however quiet the room. */
  minThreshold: number
  /** In a noisy room the threshold is the background noise times this. At least 1. */
  speechRatio: number
  /** While speaking, sound above threshold times this still counts as speech. */
  releaseRatio: number
  /** The background noise is never taken to be louder than this. */
  maxNoiseFloor: number
  /** Sound must stay above the threshold this long before it counts as speech. */
  speechStartMs: number
  /** Quiet this long after speech ends the answer. */
  silenceMs: number
  /** Give up when nobody has spoken this long after the start. */
  noSpeechMs: number
}

export const DEFAULT_ACTIVITY_OPTIONS: Readonly<ActivityOptions> = Object.freeze({
  calibrationMs: 300,
  minThreshold: 0.02,
  speechRatio: 3,
  releaseRatio: 0.7,
  maxNoiseFloor: 0.05,
  speechStartMs: 150,
  silenceMs: 1800,
  noSpeechMs: 8000,
})

/** What each number must satisfy; one that does not falls back to its default. */
const RULES: Record<keyof ActivityOptions, (n: number) => boolean> = {
  calibrationMs: (n) => n >= 0,
  minThreshold: (n) => n > 0 && n < 1,
  speechRatio: (n) => n >= 1,
  releaseRatio: (n) => n > 0 && n <= 1,
  maxNoiseFloor: (n) => n >= 0 && n < 1,
  speechStartMs: (n) => n >= 0,
  silenceMs: (n) => n > 0,
  noSpeechMs: (n) => n > 0,
}

/**
 * Fill in the defaults and replace any number that makes no sense (not a number,
 * infinite, out of range) with its default. The no-speech limit is also kept longer
 * than calibration plus speech start, so it cannot fire before speech could be heard.
 */
export function normalizeActivityOptions(
  options?: Partial<ActivityOptions> | null,
): ActivityOptions {
  const result: ActivityOptions = { ...DEFAULT_ACTIVITY_OPTIONS }
  if (options) {
    for (const key of Object.keys(RULES) as (keyof ActivityOptions)[]) {
      const value: unknown = options[key]
      if (typeof value === 'number' && Number.isFinite(value) && RULES[key](value)) {
        result[key] = value
      }
    }
  }
  result.noSpeechMs = Math.max(result.noSpeechMs, result.calibrationMs + result.speechStartMs + 1)
  return result
}

/** One loudness reading: `level` (0 to 1) measured `atMs` milliseconds on the page clock. */
export interface ActivityFrame {
  level: number
  atMs: number
}

export interface ActivityState {
  phase: ActivityPhase
  /** Set when `phase` is `finished`. */
  outcome: ActivityOutcome | null
  /** True once speech has been detected, even after it has ended. */
  heardSpeech: boolean
  /** The background noise measured during calibration; 0 until then. */
  noiseFloor: number
  startedAtMs: number
  lastAtMs: number
  /** Readings collected while calibrating. */
  calibration: readonly number[]
  /** When the current run of loud readings began (waiting only). */
  loudSinceMs: number | null
  /** When the current run of quiet readings began (speaking only). */
  quietSinceMs: number | null
}

/** A detector that starts listening at `startedAtMs`. */
export function startActivity(startedAtMs: number): ActivityState {
  const start = Number.isFinite(startedAtMs) ? startedAtMs : 0
  return {
    phase: 'calibrating',
    outcome: null,
    heardSpeech: false,
    noiseFloor: 0,
    startedAtMs: start,
    lastAtMs: start,
    calibration: [],
    loudSinceMs: null,
    quietSinceMs: null,
  }
}

/** The loudness a reading must reach to count as speech, given the room's noise. */
export function speechThreshold(noiseFloor: number, options: ActivityOptions): number {
  return Math.max(options.minThreshold, noiseFloor * options.speechRatio)
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

function finish(state: ActivityState, outcome: ActivityOutcome): ActivityState {
  return { ...state, phase: 'finished', outcome }
}

/**
 * Take one reading. Returns the new state; the old one is not changed. Readings that
 * cannot be used (not numbers, or older than the last one) are ignored and the same
 * state object is returned. Once finished, every reading is ignored.
 *
 * `options` must come from `normalizeActivityOptions`.
 */
export function stepActivity(
  state: ActivityState,
  frame: ActivityFrame,
  options: ActivityOptions,
): ActivityState {
  if (state.phase === 'finished') return state
  const { atMs } = frame
  if (!Number.isFinite(atMs) || !Number.isFinite(frame.level)) return state
  if (atMs < state.lastAtMs) return state

  const level = Math.max(0, frame.level)
  const elapsed = atMs - state.startedAtMs
  let next: ActivityState = { ...state, lastAtMs: atMs }

  if (next.phase === 'calibrating') {
    if (elapsed < options.calibrationMs) {
      return { ...next, calibration: [...next.calibration, level] }
    }
    next = {
      ...next,
      phase: 'waiting',
      noiseFloor: Math.min(median(next.calibration), options.maxNoiseFloor),
      calibration: [],
    }
  }

  const threshold = speechThreshold(next.noiseFloor, options)

  if (next.phase === 'waiting') {
    if (level >= threshold) {
      const since = next.loudSinceMs ?? atMs
      if (atMs - since >= options.speechStartMs) {
        return { ...next, phase: 'speaking', heardSpeech: true, loudSinceMs: null }
      }
      next = { ...next, loudSinceMs: since }
    } else {
      next = { ...next, loudSinceMs: null }
    }
    return elapsed >= options.noSpeechMs ? finish(next, 'no_speech') : next
  }

  // speaking
  if (level >= threshold * options.releaseRatio) {
    return { ...next, quietSinceMs: null }
  }
  const quietSince = next.quietSinceMs ?? atMs
  next = { ...next, quietSinceMs: quietSince }
  return atMs - quietSince >= options.silenceMs ? finish(next, 'silence') : next
}

/**
 * The loudness (0 to 1) of one block of microphone samples, as the root mean square.
 * Takes the bytes that `AnalyserNode.getByteTimeDomainData` fills in: 0 to 255 with
 * silence at 128. Anything that is not a number counts as silence. No samples give 0.
 */
export function rmsFromBytes(bytes: ArrayLike<number>): number {
  if (bytes.length === 0) return 0
  let sum = 0
  for (let i = 0; i < bytes.length; i += 1) {
    const raw = bytes[i]
    const centred = Number.isFinite(raw) ? (raw - 128) / 128 : 0
    sum += centred * centred
  }
  return Math.min(1, Math.sqrt(sum / bytes.length))
}

/** The meter shows this range of loudness, in decibels below full scale. */
export const METER_FLOOR_DB = -60
export const METER_CEILING_DB = -10

/**
 * How full the volume meter is (0 to 1) for a loudness reading. Loudness is on a
 * decibel scale so that quiet speech still moves the meter. Not a number, zero or
 * negative gives 0.
 */
export function meterFill(level: number): number {
  if (!Number.isFinite(level) || level <= 0) return 0
  const db = 20 * Math.log10(level)
  const fill = (db - METER_FLOOR_DB) / (METER_CEILING_DB - METER_FLOOR_DB)
  return Math.min(1, Math.max(0, fill))
}