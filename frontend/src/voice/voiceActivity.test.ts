import { describe, expect, it } from 'vitest'
import {
  DEFAULT_ACTIVITY_OPTIONS,
  METER_CEILING_DB,
  METER_FLOOR_DB,
  meterFill,
  normalizeActivityOptions,
  rmsFromBytes,
  speechThreshold,
  startActivity,
  stepActivity,
  type ActivityOptions,
  type ActivityState,
} from './voiceActivity'

const OPTS = normalizeActivityOptions()

/** Background noise of a quiet room, and clear speech. */
const ROOM = 0.005
const VOICE = 0.2

type Frames = [atMs: number, level: number][]

/** A reading every `step` ms from `from` to `to`, both included. */
function span(from: number, to: number, level: number, step = 50): Frames {
  const frames: Frames = []
  for (let at = from; at <= to; at += step) frames.push([at, level])
  return frames
}

function feed(state: ActivityState, frames: Frames, options: ActivityOptions = OPTS): ActivityState {
  let current = state
  for (const [atMs, level] of frames) current = stepActivity(current, { atMs, level }, options)
  return current
}

function run(frames: Frames, options: ActivityOptions = OPTS, startAt = 0): ActivityState {
  return feed(startActivity(startAt), frames, options)
}

/** When the detector first finishes, or null if it never does. */
function finishedAt(frames: Frames, options: ActivityOptions = OPTS, startAt = 0): number | null {
  let state = startActivity(startAt)
  for (const [atMs, level] of frames) {
    state = stepActivity(state, { atMs, level }, options)
    if (state.phase === 'finished') return atMs
  }
  return null
}

/** A quiet room for the first 300 ms, ready to wait for speech. */
const CALM: Frames = span(0, 300, ROOM)

describe('defaults', () => {
  it('uses the numbers written in docs/architecture/voice.md', () => {
    expect(DEFAULT_ACTIVITY_OPTIONS).toEqual({
      calibrationMs: 300,
      minThreshold: 0.02,
      speechRatio: 3,
      releaseRatio: 0.7,
      maxNoiseFloor: 0.05,
      speechStartMs: 150,
      silenceMs: 1800,
      noSpeechMs: 8000,
    })
  })

  it('cannot be changed by accident', () => {
    expect(Object.isFrozen(DEFAULT_ACTIVITY_OPTIONS)).toBe(true)
  })
})

describe('normalizeActivityOptions', () => {
  it('gives the defaults when nothing is given', () => {
    expect(normalizeActivityOptions()).toEqual(DEFAULT_ACTIVITY_OPTIONS)
    expect(normalizeActivityOptions(null)).toEqual(DEFAULT_ACTIVITY_OPTIONS)
    expect(normalizeActivityOptions({})).toEqual(DEFAULT_ACTIVITY_OPTIONS)
  })

  it('returns a new object each time, so changing it cannot change the defaults', () => {
    const first = normalizeActivityOptions()
    first.silenceMs = 1
    expect(normalizeActivityOptions().silenceMs).toBe(1800)
    expect(DEFAULT_ACTIVITY_OPTIONS.silenceMs).toBe(1800)
  })

  it.each([
    ['calibrationMs', 500],
    ['minThreshold', 0.04],
    ['speechRatio', 2],
    ['releaseRatio', 0.5],
    ['maxNoiseFloor', 0.1],
    ['speechStartMs', 200],
    ['silenceMs', 1200],
    ['noSpeechMs', 12000],
  ] as const)('keeps a good %s of %s and leaves the others alone', (key, value) => {
    const result = normalizeActivityOptions({ [key]: value })
    expect(result[key]).toBe(value)
    expect(result).toEqual({ ...DEFAULT_ACTIVITY_OPTIONS, [key]: value })
  })

  it.each([
    ['calibrationMs', -1],
    ['calibrationMs', Number.NaN],
    ['calibrationMs', Number.POSITIVE_INFINITY],
    ['calibrationMs', '300'],
    ['minThreshold', 0],
    ['minThreshold', 1],
    ['minThreshold', -0.1],
    ['minThreshold', Number.NaN],
    ['speechRatio', 0.5],
    ['speechRatio', 0],
    ['speechRatio', Number.NaN],
    ['releaseRatio', 0],
    ['releaseRatio', 1.5],
    ['releaseRatio', Number.NaN],
    ['maxNoiseFloor', -0.1],
    ['maxNoiseFloor', 1],
    ['maxNoiseFloor', Number.NaN],
    ['speechStartMs', -1],
    ['speechStartMs', Number.NaN],
    ['silenceMs', 0],
    ['silenceMs', -5],
    ['silenceMs', Number.NaN],
    ['noSpeechMs', 0],
    ['noSpeechMs', -5],
    ['noSpeechMs', Number.NaN],
    ['noSpeechMs', Number.POSITIVE_INFINITY],
  ] as const)('replaces a bad %s of %s with the default', (key, value) => {
    const result = normalizeActivityOptions({ [key]: value } as unknown as Partial<ActivityOptions>)
    expect(result).toEqual(DEFAULT_ACTIVITY_OPTIONS)
  })

  it('accepts the edge values that are allowed', () => {
    const result = normalizeActivityOptions({
      calibrationMs: 0,
      speechRatio: 1,
      releaseRatio: 1,
      maxNoiseFloor: 0,
      speechStartMs: 0,
    })
    expect(result.calibrationMs).toBe(0)
    expect(result.speechRatio).toBe(1)
    expect(result.releaseRatio).toBe(1)
    expect(result.maxNoiseFloor).toBe(0)
    expect(result.speechStartMs).toBe(0)
  })

  it('keeps the no-speech limit longer than calibration plus speech start', () => {
    expect(normalizeActivityOptions({ noSpeechMs: 100 }).noSpeechMs).toBe(451)
    expect(
      normalizeActivityOptions({ noSpeechMs: 100, calibrationMs: 0, speechStartMs: 0 }).noSpeechMs,
    ).toBe(100)
    expect(normalizeActivityOptions({ noSpeechMs: 20000 }).noSpeechMs).toBe(20000)
  })

  it('also raises the default limit when calibration is very long', () => {
    // 5000 + 150 + 1 is shorter than the 8000 default, so the default stands; 9000 pushes it up
    expect(normalizeActivityOptions({ calibrationMs: 5000 }).noSpeechMs).toBe(8000)
    expect(normalizeActivityOptions({ calibrationMs: 9000 }).noSpeechMs).toBe(9151)
  })
})

describe('startActivity', () => {
  it('starts calibrating with nothing heard', () => {
    expect(startActivity(1234)).toEqual({
      phase: 'calibrating',
      outcome: null,
      heardSpeech: false,
      noiseFloor: 0,
      startedAtMs: 1234,
      lastAtMs: 1234,
      calibration: [],
      loudSinceMs: null,
      quietSinceMs: null,
    })
  })

  it('starts at 0 when the time is not a number', () => {
    expect(startActivity(Number.NaN).startedAtMs).toBe(0)
    expect(startActivity(Number.POSITIVE_INFINITY).startedAtMs).toBe(0)
    expect(startActivity(Number.NaN).lastAtMs).toBe(0)
  })
})

describe('speechThreshold', () => {
  it('is the quietest threshold in a quiet room', () => {
    expect(speechThreshold(0, OPTS)).toBe(0.02)
    expect(speechThreshold(0.005, OPTS)).toBe(0.02)
  })

  it('is the background noise times the ratio in a noisy room', () => {
    expect(speechThreshold(0.01, OPTS)).toBeCloseTo(0.03, 10)
    expect(speechThreshold(0.05, OPTS)).toBeCloseTo(0.15, 10)
  })

  it('follows the options it is given', () => {
    const options = normalizeActivityOptions({ minThreshold: 0.1, speechRatio: 5 })
    expect(speechThreshold(0.01, options)).toBe(0.1)
    expect(speechThreshold(0.04, options)).toBeCloseTo(0.2, 10)
  })
})

describe('calibrating', () => {
  it('only listens for the first 300 ms, however loud it is', () => {
    const state = run(span(0, 250, VOICE))
    expect(state.phase).toBe('calibrating')
    expect(state.heardSpeech).toBe(false)
    expect(state.calibration).toHaveLength(6)
  })

  it('moves on to waiting at the first reading at or after 300 ms', () => {
    expect(run(span(0, 250, ROOM)).phase).toBe('calibrating')
    expect(run([...span(0, 250, ROOM), [299, ROOM]]).phase).toBe('calibrating')
    expect(run([...span(0, 250, ROOM), [300, ROOM]]).phase).toBe('waiting')
  })

  it('moves on when the first reading arrives late', () => {
    const state = run([[400, ROOM]])
    expect(state.phase).toBe('waiting')
    expect(state.noiseFloor).toBe(0)
  })

  it('takes the middle reading as the background noise, so one shout does not count', () => {
    const state = run([
      [0, 0.01],
      [50, 0.5],
      [100, 0.01],
      [300, 0],
    ])
    expect(state.noiseFloor).toBe(0.01)
  })

  it('averages the two middle readings when there is an even number', () => {
    const state = run([
      [0, 0.01],
      [50, 0.03],
      [300, 0],
    ])
    expect(state.noiseFloor).toBeCloseTo(0.02, 10)
  })

  it('does not trust a background noise louder than the maximum', () => {
    const state = run([...span(0, 250, 0.4), [300, 0.4]])
    expect(state.noiseFloor).toBe(0.05)
  })

  it('forgets the calibration readings once it has the noise floor', () => {
    expect(run(CALM).calibration).toEqual([])
  })

  it('counts a negative reading as silence', () => {
    expect(run([[0, -0.3]]).calibration).toEqual([0])
  })

  it('works from a clock that does not start at zero', () => {
    const frames: Frames = [
      [5000, ROOM],
      [5100, ROOM],
      [5299, ROOM],
    ]
    expect(run(frames, OPTS, 5000).phase).toBe('calibrating')
    expect(run([...frames, [5300, ROOM]], OPTS, 5000).phase).toBe('waiting')
  })
})

describe('waiting for speech', () => {
  it('starts speaking once the sound has lasted 150 ms above the threshold', () => {
    const before = run([...CALM, ...span(350, 450, VOICE)])
    expect(before.phase).toBe('waiting')
    const after = run([...CALM, ...span(350, 500, VOICE)])
    expect(after.phase).toBe('speaking')
    expect(after.heardSpeech).toBe(true)
    expect(after.loudSinceMs).toBeNull()
    expect(after.quietSinceMs).toBeNull()
  })

  it('starts at the exact limit and not a millisecond before', () => {
    expect(run([...CALM, [350, VOICE], [499, VOICE]]).phase).toBe('waiting')
    expect(run([...CALM, [350, VOICE], [500, VOICE]]).phase).toBe('speaking')
  })

  it('ignores a click or a cough that is shorter than that', () => {
    const state = run([
      ...CALM,
      ...span(350, 400, VOICE), // 100 ms of noise
      [450, ROOM],
      ...span(500, 550, VOICE), // another 100 ms
      [600, ROOM],
    ])
    expect(state.phase).toBe('waiting')
    expect(state.heardSpeech).toBe(false)
    expect(state.loudSinceMs).toBeNull()
  })

  it('counts a long run only from the last quiet reading', () => {
    const state = run([...CALM, ...span(350, 400, VOICE), [450, ROOM], ...span(500, 600, VOICE)])
    expect(state.phase).toBe('waiting')
    expect(state.loudSinceMs).toBe(500)
    expect(run([...CALM, ...span(350, 400, VOICE), [450, ROOM], ...span(500, 650, VOICE)]).phase).toBe(
      'speaking',
    )
  })

  it('treats sound exactly at the threshold as speech, and just under it as quiet', () => {
    const atThreshold = run([...CALM, ...span(350, 500, 0.02)])
    expect(atThreshold.phase).toBe('speaking')
    const justUnder = run([...CALM, ...span(350, 2000, 0.0199)])
    expect(justUnder.phase).toBe('waiting')
  })

  it('needs louder sound in a noisy room', () => {
    const noisy = span(0, 300, 0.02) // the room itself is at 0.02, so the threshold is 0.06
    expect(run([...noisy, ...span(350, 1000, 0.05)]).phase).toBe('waiting')
    expect(run([...noisy, ...span(350, 1000, 0.07)]).phase).toBe('speaking')
    expect(run([...span(0, 300, ROOM), ...span(350, 1000, 0.05)]).phase).toBe('speaking')
  })

  it('starts at the first loud reading when the speech start is 0', () => {
    const options = normalizeActivityOptions({ speechStartMs: 0 })
    expect(run([...CALM, [350, VOICE]], options).phase).toBe('speaking')
  })

  it('works from a clock that does not start at zero', () => {
    const frames: Frames = [...span(1000, 1300, ROOM), ...span(1350, 1500, VOICE)]
    expect(run(frames, OPTS, 1000).phase).toBe('speaking')
    expect(run(frames.slice(0, -1), OPTS, 1000).phase).toBe('waiting')
  })
})

describe('speaking and pausing', () => {
  const talking: Frames = [...CALM, ...span(350, 1000, VOICE)]

  it('finishes after 1.8 s of quiet', () => {
    expect(finishedAt([...talking, ...span(1050, 4000, ROOM)])).toBe(2850)
    const state = run([...talking, ...span(1050, 2850, ROOM)])
    expect(state.phase).toBe('finished')
    expect(state.outcome).toBe('silence')
    expect(state.heardSpeech).toBe(true)
  })

  it('does not finish a millisecond early', () => {
    expect(run([...talking, [1050, ROOM], [2849, ROOM]]).phase).toBe('speaking')
    expect(run([...talking, [1050, ROOM], [2850, ROOM]]).phase).toBe('finished')
  })

  it('lets the candidate pause and carry on', () => {
    const frames: Frames = [
      ...talking,
      ...span(1050, 2750, ROOM), // 1.7 s of quiet
      ...span(2800, 2900, VOICE),
      ...span(2950, 4500, ROOM), // quiet again, counted from the start
    ]
    // the last loud reading is at 2900, so the answer ends at 2950 + 1800 = 4750
    expect(finishedAt(frames)).toBeNull()
    expect(run(frames).phase).toBe('speaking')
    expect(finishedAt([...frames, ...span(4550, 5000, ROOM)])).toBe(4750)
  })

  it('counts the quiet from the first quiet reading after the last word', () => {
    const state = run([...talking, ...span(1050, 1200, ROOM)])
    expect(state.quietSinceMs).toBe(1050)
    expect(run([...talking, ...span(1050, 1200, ROOM), [1250, VOICE]]).quietSinceMs).toBeNull()
  })

  it('does not take a word trailing off for a pause (release threshold)', () => {
    // threshold 0.02; the release threshold is 0.014
    const trailing = run([...talking, ...span(1050, 9000, 0.016)])
    expect(trailing.phase).toBe('speaking')
    expect(trailing.quietSinceMs).toBeNull()
    const quiet = run([...talking, ...span(1050, 3000, 0.013)])
    expect(quiet.phase).toBe('finished')
  })

  it('counts sound exactly at the release threshold as speech', () => {
    // threshold 0.02 times a release ratio of 0.5 is exactly 0.01
    const options = normalizeActivityOptions({ releaseRatio: 0.5 })
    expect(run([...talking, ...span(1050, 9000, 0.01)], options).phase).toBe('speaking')
    expect(run([...talking, ...span(1050, 9000, 0.0099)], options).phase).toBe('finished')
  })

  it('keeps the same release threshold in a noisy room', () => {
    const noisy = span(0, 300, 0.02) // threshold 0.06, release 0.042
    const speech = [...noisy, ...span(350, 1000, 0.2)]
    expect(run([...speech, ...span(1050, 5000, 0.05)]).phase).toBe('speaking')
    expect(run([...speech, ...span(1050, 5000, 0.04)]).phase).toBe('finished')
  })

  it('lets the limit be changed', () => {
    const options = normalizeActivityOptions({ silenceMs: 500 })
    expect(finishedAt([...talking, ...span(1050, 4000, ROOM)], options)).toBe(1550)
  })

  it('treats a negative reading as quiet', () => {
    expect(finishedAt([...talking, ...span(1050, 4000, -1)])).toBe(2850)
  })

  it('never gives up on someone who keeps talking', () => {
    const state = run([...CALM, ...span(350, 60000, VOICE)])
    expect(state.phase).toBe('speaking')
    expect(state.outcome).toBeNull()
  })
})

describe('nobody speaks', () => {
  it('finishes with no speech after 8 s', () => {
    expect(finishedAt(span(0, 20000, ROOM))).toBe(8000)
    const state = run(span(0, 8000, ROOM))
    expect(state.phase).toBe('finished')
    expect(state.outcome).toBe('no_speech')
    expect(state.heardSpeech).toBe(false)
  })

  it('does not finish a millisecond early', () => {
    expect(run([...CALM, [7999, ROOM]]).phase).toBe('waiting')
    expect(run([...CALM, [8000, ROOM]]).phase).toBe('finished')
  })

  it('counts from the start, whichever number the clock started at', () => {
    expect(finishedAt(span(5000, 20000, ROOM), OPTS, 5000)).toBe(13000)
  })

  it('does not count short noises as speech', () => {
    // 100 ms of noise every half second, never long enough to be speech
    const frames: Frames = [...CALM]
    for (let at = 350; at < 7900; at += 500) frames.push([at, VOICE], [at + 50, VOICE], [at + 100, ROOM])
    const waiting = run(frames)
    expect(waiting.phase).toBe('waiting')
    expect(waiting.heardSpeech).toBe(false)
    const ended = stepActivity(waiting, { atMs: 8000, level: ROOM }, OPTS)
    expect(ended.outcome).toBe('no_speech')
  })

  it('does not stop someone who started speaking before the limit', () => {
    const state = run([...CALM, ...span(350, 7400, ROOM), ...span(7450, 9000, VOICE)])
    expect(state.phase).toBe('speaking')
    expect(state.outcome).toBeNull()
  })

  it('stops with no speech when the first reading is very late', () => {
    expect(run([[20000, ROOM]]).outcome).toBe('no_speech')
  })

  it('lets the limit be changed', () => {
    const options = normalizeActivityOptions({ noSpeechMs: 3000 })
    expect(finishedAt(span(0, 20000, ROOM), options)).toBe(3000)
  })
})

describe('a whole answer', () => {
  it('finds the start and the end of a spoken answer with pauses', () => {
    // clock starts at 1000; speech 2000-5000 with a 600 ms pause in the middle
    const frames: Frames = []
    for (let at = 1000; at <= 9000; at += 50) {
      const t = at - 1000
      const talking = (t >= 1000 && t <= 2000) || (t >= 2600 && t <= 4000)
      frames.push([at, talking ? VOICE : ROOM])
    }
    let state = startActivity(1000)
    let startedSpeakingAt: number | null = null
    let endedAt: number | null = null
    for (const [atMs, level] of frames) {
      state = stepActivity(state, { atMs, level }, OPTS)
      if (state.phase === 'speaking' && startedSpeakingAt === null) startedSpeakingAt = atMs
      if (state.phase === 'finished' && endedAt === null) endedAt = atMs
    }
    expect(startedSpeakingAt).toBe(2150) // 150 ms after the first loud reading at 2000
    expect(endedAt).toBe(5050 + 1800) // the last loud reading is at 5000
    expect(state.outcome).toBe('silence')
  })
})

describe('readings that cannot be used', () => {
  const waiting = run(CALM)

  it('ignores a level that is not a number', () => {
    for (const level of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(stepActivity(waiting, { atMs: 400, level }, OPTS)).toBe(waiting)
    }
  })

  it('ignores a time that is not a number', () => {
    for (const atMs of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(stepActivity(waiting, { atMs, level: VOICE }, OPTS)).toBe(waiting)
    }
  })

  it('ignores a reading older than the last one', () => {
    expect(stepActivity(waiting, { atMs: 299, level: VOICE }, OPTS)).toBe(waiting)
    expect(stepActivity(startActivity(1000), { atMs: 999, level: VOICE }, OPTS).calibration).toEqual([])
  })

  it('takes a second reading with the same time', () => {
    const next = stepActivity(waiting, { atMs: 300, level: VOICE }, OPTS)
    expect(next).not.toBe(waiting)
    expect(next.loudSinceMs).toBe(300)
  })

  it('ignores an old reading while speaking, so it cannot end the answer', () => {
    const talking = run([...CALM, ...span(350, 1000, VOICE), [1050, ROOM]])
    expect(stepActivity(talking, { atMs: 400, level: ROOM }, OPTS)).toBe(talking)
  })
})

describe('after it has finished', () => {
  const done = run(span(0, 8000, ROOM))

  it('is final: more readings change nothing', () => {
    expect(done.phase).toBe('finished')
    expect(stepActivity(done, { atMs: 9000, level: VOICE }, OPTS)).toBe(done)
    expect(stepActivity(done, { atMs: 20000, level: ROOM }, OPTS)).toBe(done)
  })

  it('keeps the outcome of an answer that ended in silence', () => {
    const answered = run([...CALM, ...span(350, 1000, VOICE), ...span(1050, 3000, ROOM)])
    expect(answered.outcome).toBe('silence')
    expect(stepActivity(answered, { atMs: 5000, level: VOICE }, OPTS)).toBe(answered)
  })
})

describe('does not change what it is given', () => {
  it('leaves the old state alone and works on frozen states', () => {
    let state = startActivity(0)
    const snapshots: string[] = []
    const frames: Frames = [...CALM, ...span(350, 1000, VOICE), ...span(1050, 3000, ROOM)]
    for (const [atMs, level] of frames) {
      const frozen: ActivityState = Object.freeze({
        ...state,
        calibration: Object.freeze([...state.calibration]),
      })
      const before = JSON.stringify(frozen)
      state = stepActivity(frozen, { atMs, level }, OPTS)
      snapshots.push(before)
      expect(JSON.stringify(frozen)).toBe(before)
    }
    expect(state.phase).toBe('finished')
    expect(snapshots).toHaveLength(frames.length)
  })

  it('does not change the options', () => {
    const options = Object.freeze(normalizeActivityOptions())
    expect(() => run([...CALM, ...span(350, 1000, VOICE)], options)).not.toThrow()
  })
})

describe('rmsFromBytes', () => {
  it('is 0 for no samples', () => {
    expect(rmsFromBytes([])).toBe(0)
    expect(rmsFromBytes(new Uint8Array(0))).toBe(0)
  })

  it('is 0 for silence, which the microphone reports as 128', () => {
    expect(rmsFromBytes(new Uint8Array(256).fill(128))).toBe(0)
  })

  it('is 0.5 for a steady offset of 64', () => {
    expect(rmsFromBytes(new Uint8Array(100).fill(192))).toBe(0.5)
    expect(rmsFromBytes(new Uint8Array(100).fill(64))).toBe(0.5)
  })

  it('is 0.354 for a sine wave of half the full height', () => {
    const wave = new Uint8Array(256)
    for (let i = 0; i < wave.length; i += 1) {
      wave[i] = 128 + Math.round(64 * Math.sin((2 * Math.PI * 8 * i) / wave.length))
    }
    expect(rmsFromBytes(wave)).toBeCloseTo(0.3536, 2)
  })

  it('is close to 1 for the loudest possible square wave', () => {
    const wave = Uint8Array.from({ length: 256 }, (_, i) => (i % 2 === 0 ? 0 : 255))
    const rms = rmsFromBytes(wave)
    expect(rms).toBeCloseTo(0.996, 2)
    expect(rms).toBeLessThanOrEqual(1)
  })

  it('never goes above 1, even for values that are out of range', () => {
    expect(rmsFromBytes([1000, 1000])).toBe(1)
    expect(rmsFromBytes([-1000])).toBe(1)
  })

  it('counts anything that is not a number as silence, and still counts it in the average', () => {
    expect(rmsFromBytes([128, Number.NaN, 128])).toBe(0)
    expect(rmsFromBytes([192, Number.NaN])).toBeCloseTo(Math.sqrt(0.25 / 2), 10)
    expect(rmsFromBytes([192, Number.POSITIVE_INFINITY])).toBeCloseTo(Math.sqrt(0.25 / 2), 10)
  })

  it('takes a plain array or a view on part of a buffer', () => {
    expect(rmsFromBytes([192, 192])).toBe(0.5)
    const buffer = new Uint8Array([0, 0, 192, 192, 0])
    expect(rmsFromBytes(buffer.subarray(2, 4))).toBe(0.5)
  })
})

describe('meterFill', () => {
  it('shows the meter empty for no sound', () => {
    expect(meterFill(0)).toBe(0)
    expect(meterFill(-0.5)).toBe(0)
  })

  it('shows the meter empty for a reading that is not a number', () => {
    expect(meterFill(Number.NaN)).toBe(0)
    expect(meterFill(Number.POSITIVE_INFINITY)).toBe(0)
    expect(meterFill(Number.NEGATIVE_INFINITY)).toBe(0)
  })

  it('maps -60 dB to empty and -10 dB to full', () => {
    expect(METER_FLOOR_DB).toBe(-60)
    expect(METER_CEILING_DB).toBe(-10)
    expect(meterFill(0.001)).toBeCloseTo(0, 10)
    expect(meterFill(10 ** (-10 / 20))).toBeCloseTo(1, 10)
  })

  it('is on a decibel scale', () => {
    expect(meterFill(0.01)).toBeCloseTo(0.4, 10) // -40 dB
    expect(meterFill(0.1)).toBeCloseTo(0.8, 10) // -20 dB
    expect(meterFill(10 ** (-35 / 20))).toBeCloseTo(0.5, 10)
  })

  it('stays between 0 and 1', () => {
    expect(meterFill(0.0001)).toBe(0)
    expect(meterFill(0.5)).toBe(1)
    expect(meterFill(1)).toBe(1)
    expect(meterFill(50)).toBe(1)
  })

  it('never goes down as the sound gets louder', () => {
    const levels = [0.0005, 0.001, 0.003, 0.01, 0.03, 0.1, 0.2, 0.3, 0.5]
    const fills = levels.map(meterFill)
    for (let i = 1; i < fills.length; i += 1) {
      expect(fills[i]).toBeGreaterThanOrEqual(fills[i - 1])
    }
    expect(fills[0]).toBe(0)
    expect(fills[fills.length - 1]).toBe(1)
  })

  it('moves the meter for quiet speech', () => {
    expect(meterFill(0.02)).toBeGreaterThan(0.45)
  })
})