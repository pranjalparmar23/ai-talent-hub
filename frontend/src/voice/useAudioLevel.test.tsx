// @vitest-environment jsdom
import { StrictMode, type ReactNode } from 'react'
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  FFT_SIZE,
  METER_STEPS,
  SAMPLE_INTERVAL_MS,
  START_TIMEOUT_MS,
  useAudioLevel,
  type UseAudioLevelOptions,
} from './useAudioLevel'
import type { ActivityOutcome } from './voiceActivity'

// ── Fakes for what jsdom does not have: the microphone and Web Audio ─────────────

/** How loud the fake microphone is right now (the root mean square, 0 to 1). */
const sound = { amplitude: 0 }
const ROOM = 0.005 // a quiet room: the meter reads 0.4
const VOICE = 0.2 // clear speech: the meter reads 0.9

class FakeAnalyser {
  fftSize = 2048
  reads = 0
  lastBuffer: Uint8Array | null = null

  getByteTimeDomainData(buffer: Uint8Array) {
    this.reads += 1
    this.lastBuffer = buffer
    const swing = Math.round(sound.amplitude * 128)
    for (let i = 0; i < buffer.length; i += 1) buffer[i] = 128 + (i % 2 === 0 ? swing : -swing)
  }
}

class FakeSource {
  connect = vi.fn()
  disconnect = vi.fn()
}

/**
 * A promise-like that refuses when something asks for its result. A real rejected promise
 * would be marked as handled by vi.fn, which watches what its function returns, and that
 * would hide the very thing these tests look for: code that forgets to handle a refusal.
 */
function refusal(message: string): Promise<void> {
  return { then: (_ok: unknown, fail?: (reason: unknown) => void) => fail?.(new Error(message)) } as unknown as Promise<void>
}

type ResumeMode = 'works' | 'never' | 'rejects' | 'throws'

class FakeContext {
  static instances: FakeContext[] = []
  static startState: 'running' | 'suspended' = 'running'
  static resumeMode: ResumeMode = 'works'
  static failAt: 'construct' | 'source' | 'analyser' | null = null
  static closeMode: 'ok' | 'rejects' | 'throws' = 'ok'

  state: string = FakeContext.startState
  destination = { name: 'speakers' }
  analyser = new FakeAnalyser()
  source = new FakeSource()
  stream: unknown = null

  constructor() {
    if (FakeContext.failAt === 'construct') throw new Error('no audio')
    FakeContext.instances.push(this)
  }

  createMediaStreamSource = vi.fn((stream: unknown) => {
    if (FakeContext.failAt === 'source') throw new Error('bad stream')
    this.stream = stream
    return this.source
  })

  createAnalyser = vi.fn(() => {
    if (FakeContext.failAt === 'analyser') throw new Error('no analyser')
    return this.analyser
  })

  resume = vi.fn((): Promise<void> => {
    switch (FakeContext.resumeMode) {
      case 'works':
        this.state = 'running'
        return Promise.resolve()
      case 'never':
        return new Promise(() => {})
      case 'rejects':
        return refusal('blocked')
      default:
        throw new Error('blocked')
    }
  })

  /** Counts the calls to close(). close() itself is plain so that vi.fn cannot see its result. */
  closeSpy = vi.fn()

  close(): Promise<void> {
    this.closeSpy()
    this.state = 'closed'
    if (FakeContext.closeMode === 'throws') throw new Error('already closed')
    return FakeContext.closeMode === 'rejects'
      ? Promise.reject(new Error('already closed'))
      : Promise.resolve()
  }
}

const context = () => FakeContext.instances[FakeContext.instances.length - 1]!
const mic = () => ({ id: Math.random() }) as unknown as MediaStream

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'],
  })
  FakeContext.instances = []
  FakeContext.startState = 'running'
  FakeContext.resumeMode = 'works'
  FakeContext.failAt = null
  FakeContext.closeMode = 'ok'
  sound.amplitude = ROOM
  vi.stubGlobal('AudioContext', FakeContext)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

interface Props {
  stream: MediaStream | null
  options: UseAudioLevelOptions
}

function setup(
  options: UseAudioLevelOptions = {},
  stream: MediaStream | null = mic(),
  wrapper?: (props: { children: ReactNode }) => ReactNode,
) {
  let renders = 0
  const onFinished = vi.fn<(outcome: ActivityOutcome) => void>()
  const initialProps: Props = { stream, options: { onFinished, ...options } }
  const view = renderHook(
    (props: Props) => {
      renders += 1
      return useAudioLevel(props.stream, props.options)
    },
    { initialProps, wrapper },
  )
  return { ...view, onFinished, renders: () => renders }
}

/** Let time pass, and every timer and promise that comes due run. */
async function wait(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

// The real timer and the Node process, captured before the fake timers are installed.
// (The project has no Node type definitions, so the little that is needed is described here.)
const realSetTimeout = globalThis.setTimeout
const nodeProcess = (
  globalThis as unknown as {
    process: {
      on: (event: 'unhandledRejection', listener: (reason: unknown) => void) => void
      off: (event: 'unhandledRejection', listener: (reason: unknown) => void) => void
    }
  }
).process

/** Rejections that nobody handled while `body` ran, found by the next turn of the real event loop. */
async function unhandledRejections(body: () => Promise<void>): Promise<unknown[]> {
  const found: unknown[] = []
  const listener = (reason: unknown) => found.push(reason)
  nodeProcess.on('unhandledRejection', listener)
  try {
    await body()
    await new Promise((resolve) => realSetTimeout(resolve, 0))
  } finally {
    nodeProcess.off('unhandledRejection', listener)
  }
  return found
}

/** Quiet room for 500 ms, then 1 s of speech: the candidate is speaking. */
async function startTalking(hook: ReturnType<typeof setup>) {
  sound.amplitude = ROOM
  await wait(500)
  sound.amplitude = VOICE
  await wait(1000)
  expect(hook.result.current.phase).toBe('speaking')
}

describe('constants', () => {
  it('measures every 50 ms through a 1024-sample window, in 10 meter steps', () => {
    expect(SAMPLE_INTERVAL_MS).toBe(50)
    expect(FFT_SIZE).toBe(1024)
    expect(METER_STEPS).toBe(10)
    expect(START_TIMEOUT_MS).toBe(2000)
  })
})

describe('when there is nothing to measure', () => {
  it('is idle and creates no audio context without a stream', async () => {
    const hook = setup({}, null)
    await wait(1000)
    expect(hook.result.current).toEqual({
      available: true,
      phase: 'idle',
      meter: 0,
      speaking: false,
      heardSpeech: false,
      outcome: null,
    })
    expect(FakeContext.instances).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('is idle and creates no audio context while disabled', async () => {
    const hook = setup({ enabled: false })
    await wait(1000)
    expect(hook.result.current.phase).toBe('idle')
    expect(FakeContext.instances).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('starts measuring when it is enabled later, and stops when it is disabled', async () => {
    const stream = mic()
    const hook = setup({ enabled: false }, stream)
    hook.rerender({ stream, options: { enabled: true } })
    await wait(500)
    expect(FakeContext.instances).toHaveLength(1)
    expect(hook.result.current.phase).not.toBe('idle')
    const first = context()
    hook.rerender({ stream, options: { enabled: false } })
    expect(first.closeSpy).toHaveBeenCalledTimes(1)
    expect(hook.result.current.phase).toBe('idle')
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('how it listens', () => {
  it('feeds the stream into an analyser and nothing else', () => {
    const stream = mic()
    setup({}, stream)
    expect(FakeContext.instances).toHaveLength(1)
    expect(context().createMediaStreamSource).toHaveBeenCalledTimes(1)
    expect(context().createMediaStreamSource).toHaveBeenCalledWith(stream)
    expect(context().source.connect.mock.calls).toEqual([[context().analyser]])
  })

  it('never connects the microphone to the speakers, so the candidate is not played back', async () => {
    setup()
    await wait(1000)
    for (const call of context().source.connect.mock.calls) {
      expect(call[0]).not.toBe(context().destination)
    }
  })

  it('sets the analysis window and reads into a buffer of that size', async () => {
    setup()
    await wait(100)
    expect(context().analyser.fftSize).toBe(1024)
    expect(context().analyser.lastBuffer).toBeInstanceOf(Uint8Array)
    expect(context().analyser.lastBuffer!.length).toBe(1024)
  })

  it('measures every 50 ms', async () => {
    setup()
    await wait(1000)
    expect(context().analyser.reads).toBe(20)
  })

  it('lets the interval be changed', async () => {
    setup({ intervalMs: 100 })
    await wait(1000)
    expect(context().analyser.reads).toBe(10)
  })

  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])('ignores an interval of %s', async (intervalMs) => {
    setup({ intervalMs })
    await wait(1000)
    expect(context().analyser.reads).toBe(20)
  })

  it('uses the webkit name where that is all the browser has', async () => {
    vi.stubGlobal('AudioContext', undefined)
    vi.stubGlobal('webkitAudioContext', FakeContext)
    const hook = setup()
    await wait(500)
    expect(FakeContext.instances).toHaveLength(1)
    expect(hook.result.current.available).toBe(true)
    expect(hook.result.current.phase).not.toBe('idle')
  })

  it('prefers the standard name when both exist', () => {
    class Other extends FakeContext {}
    vi.stubGlobal('webkitAudioContext', Other)
    setup()
    expect(FakeContext.instances).toHaveLength(1)
    expect(FakeContext.instances[0]).not.toBeInstanceOf(Other)
  })
})

describe('the meter and the phases', () => {
  it('shows the room, then calibrates, then waits', async () => {
    const hook = setup()
    await wait(100)
    expect(hook.result.current.phase).toBe('calibrating')
    expect(hook.result.current.meter).toBe(0.4)
    await wait(400)
    expect(hook.result.current.phase).toBe('waiting')
    expect(hook.result.current.speaking).toBe(false)
    expect(hook.result.current.heardSpeech).toBe(false)
  })

  it('shows 0 when there is no sound', async () => {
    sound.amplitude = 0
    const hook = setup()
    await wait(500)
    expect(hook.result.current.meter).toBe(0)
  })

  it('shows speaking, and a full meter, when the candidate talks', async () => {
    const hook = setup()
    await startTalking(hook)
    expect(hook.result.current.speaking).toBe(true)
    expect(hook.result.current.heardSpeech).toBe(true)
    expect(hook.result.current.meter).toBe(0.9)
    expect(hook.result.current.outcome).toBeNull()
  })

  it('moves the meter in steps of 0.1', async () => {
    const hook = setup()
    for (const amplitude of [0, 0.003, 0.01, 0.03, 0.07, 0.15, 0.3, 0.6, 1]) {
      sound.amplitude = amplitude
      await wait(100)
      const meter = hook.result.current.meter
      expect(Math.abs(meter * METER_STEPS - Math.round(meter * METER_STEPS))).toBeLessThan(1e-9)
      expect(meter).toBeGreaterThanOrEqual(0)
      expect(meter).toBeLessThanOrEqual(1)
    }
  })

  it('does not redraw the screen on every measurement', async () => {
    const hook = setup()
    // one measurement at a time, each in its own batch, so every redraw would be counted
    for (let i = 0; i < 60; i += 1) await wait(50)
    expect(context().analyser.reads).toBe(60)
    expect(hook.renders()).toBeLessThanOrEqual(4)
  })

  it('redraws when the sound moves the meter, and not otherwise', async () => {
    const hook = setup()
    for (let i = 0; i < 10; i += 1) await wait(50)
    const steady = hook.renders()
    for (let i = 0; i < 10; i += 1) await wait(50)
    expect(hook.renders()).toBe(steady)
    sound.amplitude = 0.03
    await wait(50)
    expect(hook.renders()).toBe(steady + 1)
  })

  it('keeps showing that speech was heard after a pause begins', async () => {
    const hook = setup()
    await startTalking(hook)
    sound.amplitude = ROOM
    await wait(500)
    expect(hook.result.current.phase).toBe('speaking')
    expect(hook.result.current.heardSpeech).toBe(true)
    expect(hook.result.current.meter).toBe(0.4)
  })
})

describe('finishing', () => {
  it('reports silence once, 1.8 s after the candidate stops', async () => {
    const hook = setup()
    await startTalking(hook)
    sound.amplitude = ROOM
    await wait(1700)
    expect(hook.onFinished).not.toHaveBeenCalled()
    expect(hook.result.current.phase).toBe('speaking')
    await wait(200)
    expect(hook.onFinished).toHaveBeenCalledTimes(1)
    expect(hook.onFinished).toHaveBeenCalledWith('silence')
    expect(hook.result.current).toEqual({
      available: true,
      phase: 'finished',
      meter: 0,
      speaking: false,
      heardSpeech: true,
      outcome: 'silence',
    })
  })

  it('lets the candidate pause and carry on without finishing', async () => {
    const hook = setup()
    await startTalking(hook)
    sound.amplitude = ROOM
    await wait(1500)
    sound.amplitude = VOICE
    await wait(500)
    sound.amplitude = ROOM
    await wait(1500)
    expect(hook.onFinished).not.toHaveBeenCalled()
    expect(hook.result.current.phase).toBe('speaking')
  })

  it('reports no speech once, 8 s after the start, when nobody talks', async () => {
    const hook = setup()
    await wait(8000)
    expect(hook.onFinished).not.toHaveBeenCalled()
    await wait(100)
    expect(hook.onFinished).toHaveBeenCalledTimes(1)
    expect(hook.onFinished).toHaveBeenCalledWith('no_speech')
    expect(hook.result.current.outcome).toBe('no_speech')
    expect(hook.result.current.heardSpeech).toBe(false)
    expect(hook.result.current.phase).toBe('finished')
  })

  it('does not report no speech to someone who is talking at 8 s', async () => {
    const hook = setup()
    await wait(7000)
    sound.amplitude = VOICE
    await wait(5000)
    expect(hook.onFinished).not.toHaveBeenCalled()
    expect(hook.result.current.phase).toBe('speaking')
  })

  it('lets go of everything when it has finished, and does not measure again', async () => {
    const hook = setup()
    await startTalking(hook)
    sound.amplitude = ROOM
    await wait(2000)
    expect(hook.result.current.phase).toBe('finished')
    expect(vi.getTimerCount()).toBe(0)
    expect(context().closeSpy).toHaveBeenCalledTimes(1)
    expect(context().source.disconnect).toHaveBeenCalledTimes(1)
    const reads = context().analyser.reads
    sound.amplitude = VOICE
    await wait(2000)
    expect(context().analyser.reads).toBe(reads)
    expect(hook.onFinished).toHaveBeenCalledTimes(1)
  })

  it('closes the audio context only once, even when it unmounts after finishing', async () => {
    const hook = setup()
    await wait(8100)
    hook.unmount()
    expect(context().closeSpy).toHaveBeenCalledTimes(1)
  })

  it('calls the latest onFinished, not the one it started with', async () => {
    const stream = mic()
    const hook = setup({}, stream)
    const later = vi.fn<(outcome: ActivityOutcome) => void>()
    hook.rerender({ stream, options: { onFinished: later } })
    await wait(8100)
    expect(hook.onFinished).not.toHaveBeenCalled()
    expect(later).toHaveBeenCalledWith('no_speech')
  })

  it('works without an onFinished', async () => {
    const stream = mic()
    const hook = setup({}, stream)
    hook.rerender({ stream, options: {} })
    await wait(8100)
    expect(hook.result.current.outcome).toBe('no_speech')
  })

  it('passes the detector settings on', async () => {
    const hook = setup({ detector: { silenceMs: 500 } })
    await startTalking(hook)
    sound.amplitude = ROOM
    await wait(600)
    expect(hook.onFinished).toHaveBeenCalledWith('silence')
  })

  it('ignores a change of detector settings once it has started', async () => {
    const stream = mic()
    const hook = setup({}, stream)
    await startTalking(hook)
    hook.rerender({ stream, options: { onFinished: hook.onFinished, detector: { silenceMs: 100 } } })
    sound.amplitude = ROOM
    await wait(600)
    expect(hook.onFinished).not.toHaveBeenCalled()
  })

  it('uses sensible numbers when the detector settings are bad', async () => {
    const hook = setup({ detector: { silenceMs: -1, noSpeechMs: Number.NaN } })
    await wait(8100)
    expect(hook.onFinished).toHaveBeenCalledWith('no_speech')
  })
})

describe('a new stream, or none', () => {
  it('starts afresh with a new stream and lets go of the old one', async () => {
    const first = mic()
    const hook = setup({}, first)
    await startTalking(hook)
    const old = context()
    const second = mic()
    hook.rerender({ stream: second, options: { onFinished: hook.onFinished } })
    expect(old.closeSpy).toHaveBeenCalledTimes(1)
    expect(FakeContext.instances).toHaveLength(2)
    expect(context().stream).toBe(second)
    expect(hook.result.current.phase).toBe('idle')
    expect(hook.result.current.heardSpeech).toBe(false)
    sound.amplitude = ROOM
    await wait(500)
    expect(hook.result.current.phase).toBe('waiting')
    expect(hook.result.current.heardSpeech).toBe(false)
  })

  it('starts afresh after a finished answer when the next stream arrives', async () => {
    const hook = setup()
    await wait(8100)
    expect(hook.result.current.phase).toBe('finished')
    hook.rerender({ stream: mic(), options: { onFinished: hook.onFinished } })
    expect(hook.result.current.phase).toBe('idle')
    expect(hook.result.current.outcome).toBeNull()
    await wait(500)
    expect(hook.result.current.phase).toBe('waiting')
    await wait(8000)
    expect(hook.onFinished).toHaveBeenCalledTimes(2)
  })

  it('goes idle and lets go when the stream goes away', async () => {
    const hook = setup()
    await startTalking(hook)
    hook.rerender({ stream: null, options: { onFinished: hook.onFinished } })
    expect(context().closeSpy).toHaveBeenCalledTimes(1)
    expect(hook.result.current.phase).toBe('idle')
    expect(hook.result.current.meter).toBe(0)
    expect(hook.result.current.speaking).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
    await wait(10000)
    expect(hook.onFinished).not.toHaveBeenCalled()
  })

  it('does not restart for a re-render with the same stream', async () => {
    const stream = mic()
    const hook = setup({}, stream)
    await wait(500)
    hook.rerender({ stream, options: { onFinished: hook.onFinished } })
    hook.rerender({ stream, options: { onFinished: hook.onFinished } })
    expect(FakeContext.instances).toHaveLength(1)
    expect(context().closeSpy).not.toHaveBeenCalled()
  })

  it('lets go when the screen is left, and nothing runs afterwards', async () => {
    const hook = setup()
    await startTalking(hook)
    hook.unmount()
    expect(context().closeSpy).toHaveBeenCalledTimes(1)
    expect(context().source.disconnect).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    const reads = context().analyser.reads
    await wait(10000)
    expect(context().analyser.reads).toBe(reads)
    expect(hook.onFinished).not.toHaveBeenCalled()
  })

  it('works under StrictMode, which runs every effect twice', async () => {
    const hook = setup({}, mic(), ({ children }) => <StrictMode>{children}</StrictMode>)
    expect(FakeContext.instances).toHaveLength(2)
    expect(FakeContext.instances[0]!.closeSpy).toHaveBeenCalledTimes(1)
    expect(FakeContext.instances[1]!.closeSpy).not.toHaveBeenCalled()
    await wait(8100)
    expect(hook.onFinished).toHaveBeenCalledTimes(1)
    expect(hook.onFinished).toHaveBeenCalledWith('no_speech')
  })
})

describe('when the browser cannot measure', () => {
  it('is unavailable, and never finishes, without Web Audio', async () => {
    vi.stubGlobal('AudioContext', undefined)
    const hook = setup()
    await wait(10000)
    expect(hook.result.current).toEqual({
      available: false,
      phase: 'idle',
      meter: 0,
      speaking: false,
      heardSpeech: false,
      outcome: null,
    })
    expect(hook.onFinished).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['construct', 'source', 'analyser'] as const)(
    'is unavailable when the audio context fails at "%s"',
    async (failAt) => {
      FakeContext.failAt = failAt
      const hook = setup()
      await wait(10000)
      expect(hook.result.current.available).toBe(false)
      expect(hook.result.current.phase).toBe('idle')
      expect(hook.onFinished).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
      for (const created of FakeContext.instances) expect(created.closeSpy).toHaveBeenCalledTimes(1)
    },
  )

  it('is available again with the next stream', async () => {
    vi.stubGlobal('AudioContext', undefined)
    const hook = setup()
    expect(hook.result.current.available).toBe(false)
    vi.stubGlobal('AudioContext', FakeContext)
    hook.rerender({ stream: mic(), options: { onFinished: hook.onFinished } })
    expect(hook.result.current.available).toBe(true)
    await wait(500)
    expect(hook.result.current.phase).toBe('waiting')
  })

  it('is available again when it is disabled', async () => {
    vi.stubGlobal('AudioContext', undefined)
    const stream = mic()
    const hook = setup({}, stream)
    expect(hook.result.current.available).toBe(false)
    hook.rerender({ stream, options: { enabled: false } })
    expect(hook.result.current.available).toBe(true)
  })

  it('leaves no unhandled rejection when closing fails', async () => {
    FakeContext.closeMode = 'rejects'
    const found = await unhandledRejections(async () => {
      const hook = setup()
      await wait(100)
      hook.unmount()
    })
    expect(found).toEqual([])
  })

  it('swallows errors from closing and disconnecting', async () => {
    FakeContext.closeMode = 'rejects'
    const first = setup()
    context().source.disconnect.mockImplementation(() => {
      throw new Error('gone')
    })
    first.unmount()
    FakeContext.closeMode = 'throws'
    const second = setup()
    second.unmount()
    await wait(100)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('an audio context that starts suspended', () => {
  beforeEach(() => {
    FakeContext.startState = 'suspended'
    FakeContext.resumeMode = 'never'
  })

  it('asks it to resume straight away, and again while it waits', async () => {
    setup()
    expect(context().resume).toHaveBeenCalledTimes(1)
    await wait(500)
    expect(context().resume.mock.calls.length).toBeGreaterThan(5)
  })

  it('measures nothing while it is suspended', async () => {
    const hook = setup()
    await wait(1500)
    expect(context().analyser.reads).toBe(0)
    expect(hook.result.current.phase).toBe('idle')
    expect(hook.result.current.available).toBe(true)
  })

  it('counts the time from when sound first arrives, not from the start', async () => {
    const hook = setup()
    await wait(1500)
    context().state = 'running'
    await wait(7950) // 9450 ms in, 7950 ms after the audio began
    expect(hook.onFinished).not.toHaveBeenCalled()
    await wait(200)
    expect(hook.onFinished).toHaveBeenCalledWith('no_speech')
  })

  it('gives up at exactly 2 s and not before', async () => {
    const hook = setup()
    await wait(1950)
    expect(hook.result.current.available).toBe(true)
    await wait(50)
    expect(hook.result.current.available).toBe(false)
  })

  it('gives up after 2 s, lets go, and never reports finished', async () => {
    const hook = setup()
    await wait(1900)
    expect(hook.result.current.available).toBe(true)
    await wait(200)
    expect(hook.result.current.available).toBe(false)
    expect(hook.result.current.phase).toBe('idle')
    expect(context().closeSpy).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    await wait(20000)
    expect(hook.onFinished).not.toHaveBeenCalled()
  })

  it('treats a context that was closed from outside the same way', async () => {
    FakeContext.startState = 'running'
    const hook = setup()
    await wait(200)
    context().state = 'closed'
    await wait(2100)
    expect(hook.result.current.available).toBe(false)
  })

  it('starts when resume() works', async () => {
    FakeContext.resumeMode = 'works'
    const hook = setup()
    await wait(500)
    expect(hook.result.current.phase).toBe('waiting')
  })

  it('leaves no unhandled rejection when resume() is refused, at the start or later', async () => {
    FakeContext.resumeMode = 'rejects'
    const found = await unhandledRejections(async () => {
      setup()
      await wait(1000)
    })
    expect(found).toEqual([])
  })

  it.each(['rejects', 'throws'] as const)('copes with resume() that %s', async (mode) => {
    FakeContext.resumeMode = mode
    const hook = setup()
    await wait(1000)
    expect(hook.result.current.available).toBe(true)
    context().state = 'running'
    await wait(500)
    expect(hook.result.current.phase).not.toBe('idle')
  })
})