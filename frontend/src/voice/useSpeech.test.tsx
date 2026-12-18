// @vitest-environment jsdom
import { StrictMode, type ReactNode } from 'react'
import { act, renderHook } from '@testing-library/react'
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CLIP_WAIT_MS, MAX_CLIPS, VOICES_WAIT_MS, type VoiceLike } from './speechSupport'
import {
  SPEECH_START_TIMEOUT_MS,
  speechDeadlineMs,
  useSpeech,
  type SpeechRequest,
  type UseSpeechOptions,
} from './useSpeech'

// ── Fakes for what jsdom does not have: voices, an audio player and object URLs ───

class FakeUtterance {
  static created: FakeUtterance[] = []
  lang = ''
  voice: VoiceLike | null = null
  onstart: (() => void) | null = null
  onend: (() => void) | null = null
  onerror: ((event: { error: string }) => void) | null = null
  finished = false
  constructor(public text: string) {
    FakeUtterance.created.push(this)
  }
}

class FakeSynth {
  voices: VoiceLike[] = []
  listeners = new Set<() => void>()
  spoken: FakeUtterance[] = []
  cancelCalls = 0
  throwOnSpeak = false
  throwOnCancel = false

  speak(utterance: FakeUtterance) {
    if (this.throwOnSpeak) throw new Error('cannot speak')
    this.spoken.push(utterance)
  }
  // Like Chrome: what was being said reports "canceled", a moment later.
  cancel() {
    this.cancelCalls += 1
    if (this.throwOnCancel) throw new Error('cannot cancel')
    for (const utterance of this.spoken) {
      if (!utterance.finished) {
        utterance.finished = true
        queueMicrotask(() => utterance.onerror?.({ error: 'canceled' }))
      }
    }
  }
  getVoices() {
    return this.voices
  }
  addEventListener(_type: string, listener: () => void) {
    this.listeners.add(listener)
  }
  removeEventListener(_type: string, listener: () => void) {
    this.listeners.delete(listener)
  }
  announce(voices: VoiceLike[]) {
    this.voices = voices
    for (const listener of [...this.listeners]) listener()
  }
}

type PlayMode = 'ok' | 'blocked' | 'fail' | 'hang' | 'sync' | 'throw' | 'pausable'

class FakeAudio {
  static all: FakeAudio[] = []
  static mode: PlayMode = 'ok'
  src = ''
  playCalls = 0
  pauseCalls = 0
  rejectPlay: ((error: unknown) => void) | null = null
  onended: (() => void) | null = null
  onerror: (() => void) | null = null
  constructor() {
    FakeAudio.all.push(this)
  }
  play(): Promise<void> | undefined {
    this.playCalls += 1
    switch (FakeAudio.mode) {
      case 'ok':
        return Promise.resolve()
      case 'blocked':
        return Promise.reject(new DOMException('not allowed', 'NotAllowedError'))
      case 'fail':
        return Promise.reject(new DOMException('no', 'NotSupportedError'))
      case 'hang':
        return new Promise(() => {})
      case 'throw':
        throw new Error('cannot play')
      case 'pausable':
        // like a browser: pausing a clip that has not started rejects play() with AbortError
        return new Promise((_resolve, reject) => {
          this.rejectPlay = reject
        })
      default:
        return undefined
    }
  }
  pause() {
    this.pauseCalls += 1
    this.rejectPlay?.(new DOMException('interrupted', 'AbortError'))
    this.rejectPlay = null
  }
}

let synth: FakeSynth
let liveUrls: Set<string>
let urlCounter: number
const urlStatics = URL as unknown as Record<string, unknown>
const originalCreate = urlStatics.createObjectURL
const originalRevoke = urlStatics.revokeObjectURL

const alex: VoiceLike = { name: 'Alex', lang: 'en-US', default: false, localService: true }
const amelie: VoiceLike = { name: 'Amélie', lang: 'fr-FR', default: false, localService: true }

function installBrowserVoice() {
  Object.defineProperty(window, 'speechSynthesis', { value: synth, configurable: true })
  vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance)
}

function installAudio() {
  vi.stubGlobal('Audio', FakeAudio)
  urlStatics.createObjectURL = vi.fn(() => {
    urlCounter += 1
    const url = `blob:fake/${urlCounter}`
    liveUrls.add(url)
    return url
  })
  urlStatics.revokeObjectURL = vi.fn((url: string) => {
    liveUrls.delete(url)
  })
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  synth = new FakeSynth()
  synth.voices = [amelie, alex]
  FakeUtterance.created = []
  FakeAudio.all = []
  FakeAudio.mode = 'ok'
  liveUrls = new Set()
  urlCounter = 0
  installBrowserVoice()
  installAudio()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  vi.restoreAllMocks()
  Reflect.deleteProperty(window, 'speechSynthesis')
  urlStatics.createObjectURL = originalCreate
  urlStatics.revokeObjectURL = originalRevoke
})

// ── Helpers ───────────────────────────────────────────────────────────────────

function setup(options: UseSpeechOptions = {}, wrapper?: (props: { children: ReactNode }) => ReactNode) {
  return renderHook((props: UseSpeechOptions) => useSpeech(props), {
    initialProps: options,
    wrapper: wrapper as never,
  })
}

type Hook = ReturnType<typeof setup>['result']

/** Let promises and timers that are due run, inside act. */
async function flush(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

/** Start a speech. `done` is the promise of speak(); it is wrapped so that await does not wait for it. */
async function speak(result: Hook, request: SpeechRequest): Promise<{ done: Promise<void> }> {
  let done!: Promise<void>
  act(() => {
    done = result.current.speak(request)
  })
  await flush()
  return { done }
}

/** Run an event handler of a fake the way the browser would. */
async function fire(event: () => void) {
  act(event)
  await flush()
}

const startOf = (u: FakeUtterance) => fire(() => u.onstart?.())
const endOf = (u: FakeUtterance) =>
  fire(() => {
    u.finished = true
    u.onend?.()
  })
const errorOf = (u: FakeUtterance, error: string) =>
  fire(() => {
    u.finished = true
    u.onerror?.({ error })
  })

const clip = (size = 100) => new Blob([new Uint8Array(size)], { type: 'audio/wav' })

/** A fetchClip that the test settles by hand. */
function controlledFetch() {
  let resolve!: (blob: Blob) => void
  let reject!: (error: unknown) => void
  const signals: AbortSignal[] = []
  const fetchClip = vi.fn((signal: AbortSignal) => {
    signals.push(signal)
    return new Promise<Blob>((res, rej) => {
      resolve = res
      reject = rej
    })
  })
  return {
    fetchClip,
    signals,
    resolve: async (blob: Blob = clip()) => {
      resolve(blob)
      await flush()
    },
    reject: async (error: unknown) => {
      reject(error)
      await flush()
    },
  }
}

const quickClip = () => vi.fn<(signal: AbortSignal) => Promise<Blob>>(async () => clip())

const config = { headers: new AxiosHeaders() } as InternalAxiosRequestConfig
function serverError(status: number, code: string) {
  return new AxiosError('failed', 'ERR_BAD_REQUEST', config, null, {
    status,
    statusText: '',
    data: { detail: { code, message: 'Not now.' } },
    headers: {},
    config,
  })
}

const orpheus = { provider: 'orpheus' } as const
const QUESTION = 'Tell me about a time you led a project.'

// ── What is supported ─────────────────────────────────────────────────────────

describe('constants', () => {
  it('gives a voice 8 seconds to start', () => {
    expect(SPEECH_START_TIMEOUT_MS).toBe(8000)
  })
})

describe('supported', () => {
  it('is true when the browser can speak', () => {
    expect(setup().result.current.supported).toBe(true)
  })

  it('is false when it cannot speak and there is no server voice', () => {
    Reflect.deleteProperty(window, 'speechSynthesis')

    expect(setup().result.current.supported).toBe(false)
    expect(setup({ provider: 'browser' }).result.current.supported).toBe(false)
  })

  it('is true with only audio playback when the server voice is on', () => {
    Reflect.deleteProperty(window, 'speechSynthesis')

    expect(setup(orpheus).result.current.supported).toBe(true)
  })

  it('is false with only audio playback when the server voice is off', () => {
    Reflect.deleteProperty(window, 'speechSynthesis')

    expect(setup({ provider: 'browser' }).result.current.supported).toBe(false)
  })

  it('is false with no audio playback and no speech', () => {
    Reflect.deleteProperty(window, 'speechSynthesis')
    vi.stubGlobal('Audio', undefined)

    expect(setup(orpheus).result.current.supported).toBe(false)
  })

  it('follows the provider as it changes between renders', () => {
    Reflect.deleteProperty(window, 'speechSynthesis')
    const { result, rerender } = setup({ provider: 'browser' })
    expect(result.current.supported).toBe(false)

    rerender({ provider: 'orpheus' })

    expect(result.current.supported).toBe(true)
  })

  it('starts idle with nothing to report', () => {
    expect(setup().result.current).toMatchObject({
      status: 'idle',
      source: null,
      fellBackFrom: null,
      blocked: false,
      error: null,
    })
  })

  it('reports unsupported, and ends, when asked to speak without any voice', async () => {
    Reflect.deleteProperty(window, 'speechSynthesis')
    const { result } = setup()

    const { done } = await speak(result, { text: QUESTION })

    await expect(done).resolves.toBeUndefined()
    expect(result.current.error).toBe('unsupported')
    expect(result.current.status).toBe('idle')
  })
})

// ── The browser voice ─────────────────────────────────────────────────────────

describe('the browser voice', () => {
  it('speaks the question in US English', async () => {
    const { result } = setup()

    await speak(result, { text: QUESTION })

    expect(synth.spoken).toHaveLength(1)
    expect(synth.spoken[0].text).toBe(QUESTION)
    expect(synth.spoken[0].lang).toBe('en-US')
  })

  it('is speaking from the moment it starts, until the end', async () => {
    const { result } = setup()
    const { done } = await speak(result, { text: QUESTION })

    expect(result.current.status).toBe('speaking')
    expect(result.current.source).toBe('browser')

    await startOf(synth.spoken[0])
    expect(result.current.status).toBe('speaking')
    await endOf(synth.spoken[0])

    expect(result.current.status).toBe('idle')
    expect(result.current.source).toBeNull()
    await expect(done).resolves.toBeUndefined()
  })

  it('does not cancel the speech when it has finished by itself', async () => {
    const { result } = setup()
    await speak(result, { text: QUESTION })
    await endOf(synth.spoken[0])

    expect(synth.cancelCalls).toBe(0)
  })

  it('reads the clean words, without markup', async () => {
    const { result } = setup()

    await speak(result, { text: '**Explain** `caching`. See https://x.org/a' })

    expect(synth.spoken[0].text).toBe('Explain caching. See the link')
  })

  it('reads a long question piece by piece, the next one after the last has ended', async () => {
    const sentence = 'This is one sentence of about forty chars.' // 42
    const text = Array(8).fill(sentence).join(' ')
    const { result } = setup()
    const { done } = await speak(result, { text })

    expect(synth.spoken).toHaveLength(1)
    expect(synth.spoken[0].text.length).toBeLessThanOrEqual(160)
    await endOf(synth.spoken[0])
    expect(synth.spoken).toHaveLength(2)
    expect(result.current.status).toBe('speaking')

    for (let i = 1; i < 3; i += 1) await endOf(synth.spoken[i])

    expect(synth.spoken.map((u) => u.text).join(' ')).toBe(text)
    expect(result.current.status).toBe('idle')
    await expect(done).resolves.toBeUndefined()
  })

  it('reads in the language it is given', async () => {
    const { result } = setup({ lang: 'en-GB' })

    await speak(result, { text: QUESTION })

    expect(synth.spoken[0].lang).toBe('en-GB')
  })

  it('uses US English when the language is empty', async () => {
    const { result } = setup({ lang: '' })

    await speak(result, { text: QUESTION })

    expect(synth.spoken[0].lang).toBe('en-US')
  })

  it('uses an English voice', async () => {
    const { result } = setup()

    await speak(result, { text: QUESTION })

    expect(synth.spoken[0].voice).toBe(alex)
  })

  it('leaves the voice to the browser when none is English', async () => {
    synth.voices = [amelie]
    const { result } = setup()

    await speak(result, { text: QUESTION })

    expect(synth.spoken[0].voice).toBeNull()
  })

  it('uses the voices that the browser listed after the screen opened', async () => {
    synth.voices = []
    const { result } = setup()
    act(() => synth.announce([alex]))
    await flush()

    await speak(result, { text: QUESTION })

    expect(synth.spoken[0].voice).toBe(alex)
    expect(result.current.status).toBe('speaking') // nothing waited for
  })

  it('waits for a browser that lists its voices late', async () => {
    synth.voices = []
    const { result } = setup()
    await flush()
    // the early look at the voices has ended; this is a new question
    synth.listeners.clear()
    const { done } = await speak(result, { text: QUESTION })
    expect(done).toBeDefined()
    expect(synth.spoken).toHaveLength(0)

    act(() => synth.announce([alex]))
    await flush()

    expect(synth.spoken[0].voice).toBe(alex)
  })

  it('starts without a voice when the browser lists none in time, and does not wait again', async () => {
    synth.voices = []
    const { result } = setup()
    await flush(VOICES_WAIT_MS) // the early look gives up
    await speak(result, { text: QUESTION })
    expect(synth.spoken).toHaveLength(1)
    expect(synth.spoken[0].voice).toBeNull()

    await speak(result, { text: 'Another question.' })

    expect(synth.spoken).toHaveLength(2) // started at once
  })

  it('speaks the second question with the language it has by then', async () => {
    const { result, rerender } = setup({ lang: 'en-US' })
    await speak(result, { text: 'One.' })

    rerender({ lang: 'en-GB' })
    await speak(result, { text: 'Two.' })

    expect(synth.spoken.map((u) => u.lang)).toEqual(['en-US', 'en-GB'])
  })

  it('does not speak a question that was replaced while the voices were loading', async () => {
    synth.voices = []
    const { result } = setup()
    const { done: first } = await speak(result, { text: 'The first question.' })
    expect(synth.spoken).toHaveLength(0)

    await speak(result, { text: 'The second question.' })
    act(() => synth.announce([alex]))
    await flush()

    expect(synth.spoken.map((u) => u.text)).toEqual(['The second question.'])
    await expect(first).resolves.toBeUndefined()
  })

  it('stops waiting for the voices when the speech is stopped', async () => {
    synth.voices = []
    const { result } = setup()
    // the early look at the voices, made when the screen opened, is still waiting
    expect(synth.listeners.size).toBe(1)
    expect(vi.getTimerCount()).toBe(1)
    await speak(result, { text: QUESTION })
    expect(synth.listeners.size).toBe(2)
    expect(vi.getTimerCount()).toBe(2)

    act(() => result.current.stop())

    expect(synth.listeners.size).toBe(1)
    expect(vi.getTimerCount()).toBe(1)
  })

  it('stops looking for the voices when the screen closes', async () => {
    synth.voices = []
    const { unmount } = setup()
    expect(synth.listeners.size).toBe(1)

    unmount()

    expect(synth.listeners.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('still waits for late voices under StrictMode', async () => {
    synth.voices = []
    const wrapper = ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode>
    const { result } = setup({}, wrapper)
    await flush() // the look at the voices that StrictMode started first is over
    await speak(result, { text: QUESTION })
    expect(synth.spoken).toHaveLength(0)

    act(() => synth.announce([alex]))
    await flush()

    expect(synth.spoken[0].voice).toBe(alex)
  })

  it('has nothing to read for an empty or silent question', async () => {
    const { result } = setup()

    for (const text of ['', '   ', '...', '**', '😀']) {
      const { done } = await speak(result, { text })
      await expect(done).resolves.toBeUndefined()
    }

    expect(synth.spoken).toHaveLength(0)
    expect(result.current.status).toBe('idle')
    expect(result.current.error).toBeNull()
  })

  it('stops what it was saying when asked to read nothing', async () => {
    const { result } = setup()
    await speak(result, { text: QUESTION })

    await speak(result, { text: '' })

    expect(synth.cancelCalls).toBe(1)
    expect(result.current.status).toBe('idle')
  })

  it('does not read more than 1500 characters of a very long message', async () => {
    const text = Array.from({ length: 400 }, (_, i) => `Sentence number ${i}.`).join(' ')
    const { result } = setup()
    await speak(result, { text })

    for (let i = 0; i < 40 && result.current.status === 'speaking'; i += 1) {
      await endOf(synth.spoken[synth.spoken.length - 1])
    }

    const total = synth.spoken.reduce((sum, u) => sum + u.text.length, 0)
    expect(total).toBeLessThanOrEqual(1500)
    expect(total).toBeGreaterThan(1300)
  })

  it('reports speech_failed when the browser cannot say it, and drops the rest', async () => {
    const text = Array(8).fill('This is one sentence of about forty chars.').join(' ')
    const { result } = setup()
    const { done } = await speak(result, { text })

    await errorOf(synth.spoken[0], 'synthesis-failed')

    expect(result.current.error).toBe('speech_failed')
    expect(result.current.status).toBe('idle')
    expect(synth.spoken).toHaveLength(1)
    await expect(done).resolves.toBeUndefined()
  })

  it('reports speech_failed when speak() throws', async () => {
    synth.throwOnSpeak = true
    const { result } = setup()

    await speak(result, { text: QUESTION })

    expect(result.current.error).toBe('speech_failed')
    expect(result.current.status).toBe('idle')
  })

  it('gives up on a voice that never starts, and stops it', async () => {
    const { result } = setup()
    await speak(result, { text: QUESTION })

    await flush(SPEECH_START_TIMEOUT_MS - 1)
    expect(result.current.status).toBe('speaking')
    await flush(1)

    expect(result.current.error).toBe('speech_failed')
    expect(result.current.status).toBe('idle')
    expect(synth.cancelCalls).toBe(1)
  })

  it('allows a started voice the time that the piece needs, and no more', async () => {
    const { result } = setup()
    await speak(result, { text: QUESTION })
    await startOf(synth.spoken[0])
    const deadline = speechDeadlineMs(QUESTION.length)

    await flush(deadline - 1)
    expect(result.current.status).toBe('speaking')
    expect(result.current.error).toBeNull()
    await flush(1)

    expect(result.current.error).toBe('speech_failed')
    expect(synth.cancelCalls).toBe(1)
  })

  it('gives each piece its own start time', async () => {
    const text = Array(4).fill('This is one sentence of about forty chars.').join(' ')
    const { result } = setup()
    await speak(result, { text })
    await startOf(synth.spoken[0])
    await flush(speechDeadlineMs(synth.spoken[0].text.length) - 100)
    await endOf(synth.spoken[0])

    await flush(SPEECH_START_TIMEOUT_MS - 1)

    expect(result.current.error).toBeNull()
    expect(result.current.status).toBe('speaking')
  })

  it('stops the watch when a piece has ended', async () => {
    const { result } = setup()
    await speak(result, { text: QUESTION })
    await startOf(synth.spoken[0])
    await endOf(synth.spoken[0])

    expect(vi.getTimerCount()).toBe(0)
    await flush(120_000)

    expect(result.current.error).toBeNull()
    expect(synth.cancelCalls).toBe(0)
  })

  it('allows a short deadline for an empty piece', () => {
    expect(speechDeadlineMs(0)).toBe(5000)
    expect(speechDeadlineMs(100)).toBe(45_000)
    expect(speechDeadlineMs(-5)).toBe(5000)
  })

  it('does not go on to the next piece when something else stops the speech', async () => {
    const text = Array(8).fill('This is one sentence of about forty chars.').join(' ')
    const { result } = setup()
    const { done } = await speak(result, { text })

    await errorOf(synth.spoken[0], 'interrupted')

    expect(synth.spoken).toHaveLength(1)
    expect(result.current.status).toBe('idle')
    await expect(done).resolves.toBeUndefined()
  })

  it('does not break when the browser throws as the speech is stopped', async () => {
    const { result } = setup()
    const { done } = await speak(result, { text: QUESTION })
    synth.throwOnCancel = true

    act(() => result.current.stop())

    expect(result.current.status).toBe('idle')
    await expect(done).resolves.toBeUndefined()
  })

  it('is quiet when something else stops the speech', async () => {
    const { result } = setup()
    const { done } = await speak(result, { text: QUESTION })

    await errorOf(synth.spoken[0], 'interrupted')

    expect(result.current.error).toBeNull()
    expect(result.current.blocked).toBe(false)
    expect(result.current.status).toBe('idle')
    await expect(done).resolves.toBeUndefined()
  })
})

// ── The autoplay rule ─────────────────────────────────────────────────────────

describe('a browser that wants a click first', () => {
  it('says blocked, without an error', async () => {
    const { result } = setup()
    const { done } = await speak(result, { text: QUESTION })

    await errorOf(synth.spoken[0], 'not-allowed')

    expect(result.current.blocked).toBe(true)
    expect(result.current.error).toBeNull()
    expect(result.current.status).toBe('idle')
    await expect(done).resolves.toBeUndefined()
  })

  it('forgets it on the next speak()', async () => {
    const { result } = setup()
    await speak(result, { text: QUESTION })
    await errorOf(synth.spoken[0], 'not-allowed')

    await speak(result, { text: QUESTION })

    expect(result.current.blocked).toBe(false)
    expect(synth.spoken).toHaveLength(2)
  })

  it('forgets it on stop()', async () => {
    const { result } = setup()
    await speak(result, { text: QUESTION })
    await errorOf(synth.spoken[0], 'not-allowed')

    act(() => result.current.stop())

    expect(result.current.blocked).toBe(false)
  })
})

// ── The latest speak wins ─────────────────────────────────────────────────────

describe('latest wins', () => {
  it('stops the first speech when a second begins', async () => {
    const { result } = setup()
    await speak(result, { text: 'The first question.' })

    await speak(result, { text: 'The second question.' })

    expect(synth.cancelCalls).toBe(1)
    expect(synth.spoken.map((u) => u.text)).toEqual(['The first question.', 'The second question.'])
    expect(result.current.status).toBe('speaking')
  })

  it('ends the promise of the speech that was replaced', async () => {
    const { result } = setup()
    const { done: first } = await speak(result, { text: 'The first question.' })

    await speak(result, { text: 'The second question.' })

    await expect(first).resolves.toBeUndefined()
  })

  it('ignores what the first speech still reports', async () => {
    const text = Array(8).fill('This is one sentence of about forty chars.').join(' ')
    const { result } = setup()
    await speak(result, { text })
    const first = synth.spoken[0]
    await speak(result, { text: 'The second question.' })
    const heard = synth.spoken.length

    await endOf(first) // late
    await errorOf(first, 'synthesis-failed') // late

    expect(synth.spoken).toHaveLength(heard) // the first question went on to no next piece
    expect(result.current.error).toBeNull()
    expect(result.current.status).toBe('speaking')
  })

  it('ignores the "canceled" that the browser reports after a replacement', async () => {
    const { result } = setup()
    await speak(result, { text: 'The first question.' })
    await speak(result, { text: 'The second question.' })
    await flush()

    expect(result.current.error).toBeNull()
    expect(result.current.blocked).toBe(false)
  })

  it('does not stop the second speech when the first one ends', async () => {
    const { result } = setup()
    await speak(result, { text: 'The first question.' })
    const first = synth.spoken[0]
    await speak(result, { text: 'The second question.' })

    await endOf(first)

    expect(result.current.status).toBe('speaking')
  })

  it('stop() ends the speech, and cancels it', async () => {
    const { result } = setup()
    const { done } = await speak(result, { text: QUESTION })

    act(() => result.current.stop())
    await flush()

    expect(synth.cancelCalls).toBe(1)
    expect(result.current.status).toBe('idle')
    expect(result.current.source).toBeNull()
    expect(result.current.error).toBeNull()
    await expect(done).resolves.toBeUndefined()
  })

  it('stop() leaves nothing to carry on with', async () => {
    const text = Array(8).fill('This is one sentence of about forty chars.').join(' ')
    const { result } = setup()
    await speak(result, { text })
    const first = synth.spoken[0]
    act(() => result.current.stop())

    await endOf(first)

    expect(synth.spoken).toHaveLength(1)
    expect(result.current.status).toBe('idle')
  })

  it('stop() when nothing is said does no harm, and cancels nothing', async () => {
    const { result } = setup()

    act(() => result.current.stop())
    act(() => result.current.stop())

    expect(synth.cancelCalls).toBe(0)
    expect(result.current.status).toBe('idle')
  })

  it('can speak again after stop()', async () => {
    const { result } = setup()
    await speak(result, { text: 'One.' })
    act(() => result.current.stop())

    await speak(result, { text: 'Two.' })

    expect(synth.spoken.map((u) => u.text)).toEqual(['One.', 'Two.'])
    expect(result.current.status).toBe('speaking')
  })

  it('stops the speech when the screen closes', async () => {
    const { result, unmount } = setup()
    const { done } = await speak(result, { text: QUESTION })

    unmount()
    await flush()

    expect(synth.cancelCalls).toBe(1)
    await expect(done).resolves.toBeUndefined()
  })

  it('does not stop the browser when it was not speaking, as the screen closes', async () => {
    const { result, unmount } = setup()
    await speak(result, { text: QUESTION })
    await endOf(synth.spoken[0])

    unmount()

    expect(synth.cancelCalls).toBe(0)
  })

  it('does not warn about state changes after the screen closed', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { result, unmount } = setup()
    await speak(result, { text: QUESTION })
    const utterance = synth.spoken[0]
    unmount()

    await endOf(utterance)
    await flush(60_000)

    expect(error).not.toHaveBeenCalled()
  })

  it('works under StrictMode', async () => {
    const wrapper = ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode>
    const { result } = setup({}, wrapper)

    await speak(result, { text: QUESTION })

    expect(synth.spoken.map((u) => u.text)).toEqual([QUESTION])
    expect(result.current.status).toBe('speaking')
  })
})

// ── The Orpheus clip ──────────────────────────────────────────────────────────

describe('the Orpheus clip', () => {
  it('asks for the clip and plays it', async () => {
    const fetchClip = quickClip()
    const { result } = setup(orpheus)

    const { done } = await speak(result, { text: QUESTION, fetchClip })

    expect(fetchClip).toHaveBeenCalledOnce()
    expect(fetchClip.mock.calls[0][0]).toBeInstanceOf(AbortSignal)
    expect(FakeAudio.all).toHaveLength(1)
    expect(FakeAudio.all[0].src).toMatch(/^blob:fake\//)
    expect(FakeAudio.all[0].playCalls).toBe(1)
    expect(result.current.status).toBe('speaking')
    expect(result.current.source).toBe('orpheus')
    expect(synth.spoken).toHaveLength(0)

    await fire(() => FakeAudio.all[0].onended?.())

    expect(result.current.status).toBe('idle')
    expect(result.current.source).toBeNull()
    expect(result.current.fellBackFrom).toBeNull()
    await expect(done).resolves.toBeUndefined()
  })

  it('is loading while the clip is on its way', async () => {
    const control = controlledFetch()
    const { result } = setup(orpheus)

    await speak(result, { text: QUESTION, fetchClip: control.fetchClip })

    expect(result.current.status).toBe('loading')
    expect(result.current.source).toBe('orpheus')

    await control.resolve()

    expect(result.current.status).toBe('speaking')
  })

  it('is still loading while the player has not started', async () => {
    FakeAudio.mode = 'hang'
    const { result } = setup(orpheus)

    await speak(result, { text: QUESTION, fetchClip: quickClip() })

    expect(result.current.status).toBe('loading')
  })

  it('is speaking at once for a browser whose play() gives no promise', async () => {
    FakeAudio.mode = 'sync'
    const { result } = setup(orpheus)

    await speak(result, { text: QUESTION, fetchClip: quickClip() })

    expect(result.current.status).toBe('speaking')
  })

  it('releases the clip when it has played', async () => {
    const { result } = setup(orpheus)
    await speak(result, { text: QUESTION, fetchClip: quickClip() })
    expect(liveUrls.size).toBe(1)

    await fire(() => FakeAudio.all[0].onended?.())

    expect(liveUrls.size).toBe(0)
    expect(FakeAudio.all[0].onended).toBeNull()
    expect(FakeAudio.all[0].onerror).toBeNull()
  })

  it('does not ask for a clip when the server uses the browser voice', async () => {
    const fetchClip = quickClip()
    const { result } = setup({ provider: 'browser' })

    await speak(result, { text: QUESTION, fetchClip })

    expect(fetchClip).not.toHaveBeenCalled()
    expect(synth.spoken).toHaveLength(1)
    expect(result.current.fellBackFrom).toBeNull()
  })

  it('uses the browser voice for a request that has no clip to fetch', async () => {
    const { result } = setup(orpheus)

    await speak(result, { text: QUESTION })

    expect(synth.spoken).toHaveLength(1)
    expect(FakeAudio.all).toHaveLength(0)
    expect(result.current.fellBackFrom).toBeNull()
  })

  it('does not ask for a clip for a question with nothing to read', async () => {
    const fetchClip = quickClip()
    const { result } = setup(orpheus)

    const { done } = await speak(result, { text: '...', fetchClip })

    expect(fetchClip).not.toHaveBeenCalled()
    expect(FakeAudio.all).toHaveLength(0)
    expect(result.current.status).toBe('idle')
    await expect(done).resolves.toBeUndefined()
  })

  it('treats an unknown provider as the browser', async () => {
    const fetchClip = quickClip()
    const { result } = setup({ provider: 'elevenlabs' as never })

    await speak(result, { text: QUESTION, fetchClip })

    expect(fetchClip).not.toHaveBeenCalled()
  })

  it('follows the provider as it changes between renders', async () => {
    const fetchClip = quickClip()
    const { result, rerender } = setup({ provider: 'browser' })
    await speak(result, { text: QUESTION, fetchClip })
    expect(fetchClip).not.toHaveBeenCalled()

    rerender({ provider: 'orpheus' })
    await speak(result, { text: QUESTION, fetchClip })

    expect(fetchClip).toHaveBeenCalledOnce()
  })

  it('falls back when this browser cannot play a clip', async () => {
    vi.stubGlobal('Audio', undefined)
    const fetchClip = quickClip()
    const { result } = setup(orpheus)

    await speak(result, { text: QUESTION, fetchClip })

    expect(fetchClip).not.toHaveBeenCalled()
    expect(result.current.fellBackFrom).toBe('unsupported')
    expect(synth.spoken).toHaveLength(1)
    expect(result.current.source).toBe('browser')
  })

  it('does not read the question twice', async () => {
    const { result } = setup(orpheus)
    await speak(result, { text: QUESTION, fetchClip: quickClip() })
    await fire(() => FakeAudio.all[0].onended?.())
    await flush()

    expect(synth.spoken).toHaveLength(0)
  })
})

describe('when the clip cannot be had', () => {
  it('uses the code of the server error, and the browser voice', async () => {
    const fetchClip = vi.fn(async () => {
      throw serverError(429, 'user_daily')
    })
    const { result } = setup(orpheus)

    const { done } = await speak(result, { text: QUESTION, fetchClip })

    expect(result.current.fellBackFrom).toBe('user_daily')
    expect(result.current.source).toBe('browser')
    expect(result.current.status).toBe('speaking')
    expect(synth.spoken.map((u) => u.text)).toEqual([QUESTION])
    expect(FakeAudio.all).toHaveLength(0)
    await endOf(synth.spoken[0])
    await expect(done).resolves.toBeUndefined()
  })

  it.each([
    [429, 'org_minute'],
    [502, 'silent_audio'],
    [503, 'tts_off'],
    [503, 'unavailable'],
    [404, 'not_found'],
  ])('falls back for %i %s', async (status, code) => {
    const fetchClip = vi.fn(async () => {
      throw serverError(status, code)
    })
    const { result } = setup(orpheus)

    await speak(result, { text: QUESTION, fetchClip })

    expect(result.current.fellBackFrom).toBe(code)
    expect(synth.spoken).toHaveLength(1)
  })

  it('says network when the server does not answer', async () => {
    const fetchClip = vi.fn(async () => {
      throw new AxiosError('Network Error', 'ERR_NETWORK')
    })
    const { result } = setup(orpheus)

    await speak(result, { text: QUESTION, fetchClip })

    expect(result.current.fellBackFrom).toBe('network')
    expect(synth.spoken).toHaveLength(1)
  })

  it('says unknown for an error that is not an HTTP error', async () => {
    const fetchClip = vi.fn(async () => {
      throw new Error('boom')
    })
    const { result } = setup(orpheus)

    await speak(result, { text: QUESTION, fetchClip })

    expect(result.current.fellBackFrom).toBe('unknown')
    expect(synth.spoken).toHaveLength(1)
  })

  it('says unknown when fetchClip itself throws', async () => {
    const fetchClip = vi.fn((): Promise<Blob> => {
      throw new Error('boom')
    })
    const { result } = setup(orpheus)

    const { done } = await speak(result, { text: QUESTION, fetchClip })

    expect(result.current.fellBackFrom).toBe('unknown')
    await endOf(synth.spoken[0])
    await expect(done).resolves.toBeUndefined()
  })

  it('gives up after 15 seconds, and aborts the request', async () => {
    const control = controlledFetch()
    const { result } = setup(orpheus)
    await speak(result, { text: QUESTION, fetchClip: control.fetchClip })

    await flush(CLIP_WAIT_MS - 1)
    expect(result.current.status).toBe('loading')
    expect(control.signals[0].aborted).toBe(false)
    await flush(1)

    expect(control.signals[0].aborted).toBe(true)
    expect(result.current.fellBackFrom).toBe('timeout')
    expect(result.current.source).toBe('browser')
    expect(synth.spoken).toHaveLength(1)
  })

  it('gives up on time even if fetchClip never looks at its signal', async () => {
    const fetchClip = vi.fn(() => new Promise<Blob>(() => {}))
    const { result } = setup(orpheus)
    const { done } = await speak(result, { text: QUESTION, fetchClip })

    await flush(CLIP_WAIT_MS)
    await endOf(synth.spoken[0])

    expect(result.current.fellBackFrom).toBe('timeout')
    await expect(done).resolves.toBeUndefined()
  })

  it('waits as long as clipWaitMs says', async () => {
    const control = controlledFetch()
    const { result } = setup({ ...orpheus, clipWaitMs: 2000 })
    await speak(result, { text: QUESTION, fetchClip: control.fetchClip })

    await flush(1999)
    expect(result.current.fellBackFrom).toBeNull()
    await flush(1)

    expect(result.current.fellBackFrom).toBe('timeout')
  })

  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY, undefined])(
    'waits 15 seconds when clipWaitMs is %p',
    async (clipWaitMs) => {
      const control = controlledFetch()
      const { result } = setup({ ...orpheus, clipWaitMs })
      await speak(result, { text: QUESTION, fetchClip: control.fetchClip })

      await flush(CLIP_WAIT_MS - 1)
      expect(result.current.fellBackFrom).toBeNull()
      await flush(1)

      expect(result.current.fellBackFrom).toBe('timeout')
    },
  )

  it('does not play a clip that arrives after the wait is over', async () => {
    const control = controlledFetch()
    const { result } = setup(orpheus)
    await speak(result, { text: QUESTION, fetchClip: control.fetchClip })
    await flush(CLIP_WAIT_MS)

    await control.resolve()

    expect(FakeAudio.all).toHaveLength(0)
    expect(liveUrls.size).toBe(0)
  })

  it('does not run the timer on after the clip has come', async () => {
    const { result } = setup(orpheus)
    await speak(result, { text: QUESTION, fetchClip: quickClip() })

    await flush(CLIP_WAIT_MS * 2)

    expect(result.current.fellBackFrom).toBeNull()
    expect(result.current.source).toBe('orpheus')
  })

  it('treats an empty clip as a clip that cannot be played', async () => {
    const fetchClip = vi.fn(async () => new Blob([]))
    const { result } = setup(orpheus)

    await speak(result, { text: QUESTION, fetchClip })

    expect(result.current.fellBackFrom).toBe('playback')
    expect(FakeAudio.all).toHaveLength(0)
    expect(synth.spoken).toHaveLength(1)
  })

  it('treats an answer that is not a clip as a clip that cannot be played', async () => {
    const fetchClip = vi.fn(async () => undefined as unknown as Blob)
    const { result } = setup(orpheus)

    await speak(result, { text: QUESTION, fetchClip })

    expect(result.current.fellBackFrom).toBe('playback')
    expect(synth.spoken).toHaveLength(1)
  })

  it('falls back when the player cannot play it, and releases the clip', async () => {
    FakeAudio.mode = 'fail'
    const { result } = setup(orpheus)

    await speak(result, { text: QUESTION, fetchClip: quickClip() })

    expect(result.current.fellBackFrom).toBe('playback')
    expect(synth.spoken).toHaveLength(1)
    expect(liveUrls.size).toBe(0)
  })

  it('falls back when play() throws at once', async () => {
    FakeAudio.mode = 'throw'
    const { result } = setup(orpheus)

    await speak(result, { text: QUESTION, fetchClip: quickClip() })

    expect(result.current.fellBackFrom).toBe('playback')
    expect(synth.spoken).toHaveLength(1)
    expect(liveUrls.size).toBe(0)
  })

  it('falls back when the player reports an error in the middle', async () => {
    const { result } = setup(orpheus)
    await speak(result, { text: QUESTION, fetchClip: quickClip() })

    await fire(() => FakeAudio.all[0].onerror?.())

    expect(result.current.fellBackFrom).toBe('playback')
    expect(result.current.source).toBe('browser')
    expect(synth.spoken).toHaveLength(1)
    expect(liveUrls.size).toBe(0)
  })

  it('falls back when no object URL can be made', async () => {
    urlStatics.createObjectURL = vi.fn(() => {
      throw new Error('no urls')
    })
    const { result } = setup(orpheus)

    await speak(result, { text: QUESTION, fetchClip: quickClip() })

    expect(result.current.fellBackFrom).toBe('playback')
    expect(synth.spoken).toHaveLength(1)
  })

  it('releases the URL when no player can be made', async () => {
    vi.stubGlobal(
      'Audio',
      class {
        constructor() {
          throw new Error('no player')
        }
      },
    )
    const { result } = setup(orpheus)

    await speak(result, { text: QUESTION, fetchClip: quickClip() })

    expect(result.current.fellBackFrom).toBe('playback')
    expect(liveUrls.size).toBe(0)
  })

  it('forgets why on the next speak, and keeps it until then', async () => {
    const fetchClip = vi
      .fn()
      .mockRejectedValueOnce(serverError(429, 'busy'))
      .mockResolvedValueOnce(clip())
    const { result } = setup(orpheus)
    await speak(result, { text: QUESTION, key: 'a', fetchClip })
    await endOf(synth.spoken[0])
    expect(result.current.fellBackFrom).toBe('busy') // still there when idle

    await speak(result, { text: QUESTION, key: 'a', fetchClip })

    expect(result.current.fellBackFrom).toBeNull()
    expect(result.current.source).toBe('orpheus')
  })

  it('keeps why when the speech is stopped', async () => {
    const fetchClip = vi.fn(async () => {
      throw serverError(429, 'busy')
    })
    const { result } = setup(orpheus)
    await speak(result, { text: QUESTION, fetchClip })

    act(() => result.current.stop())

    expect(result.current.fellBackFrom).toBe('busy')
  })

  it('reports speech_failed, with the reason, when the browser voice fails too', async () => {
    synth.throwOnSpeak = true
    const fetchClip = vi.fn(async () => {
      throw serverError(429, 'busy')
    })
    const { result } = setup(orpheus)

    await speak(result, { text: QUESTION, fetchClip })

    expect(result.current.fellBackFrom).toBe('busy')
    expect(result.current.error).toBe('speech_failed')
  })

  it('reports unsupported, with the reason, when there is no browser voice either', async () => {
    Reflect.deleteProperty(window, 'speechSynthesis')
    const fetchClip = vi.fn(async () => {
      throw serverError(429, 'busy')
    })
    const { result } = setup(orpheus)

    await speak(result, { text: QUESTION, fetchClip })

    expect(result.current.fellBackFrom).toBe('busy')
    expect(result.current.error).toBe('unsupported')
    expect(result.current.status).toBe('idle')
  })
})

describe('a clip on a page that wants a click first', () => {
  beforeEach(() => {
    FakeAudio.mode = 'blocked'
  })

  it('says blocked, and does not fall back', async () => {
    const { result } = setup(orpheus)

    const { done } = await speak(result, { text: QUESTION, fetchClip: quickClip() })

    expect(result.current.blocked).toBe(true)
    expect(result.current.fellBackFrom).toBeNull()
    expect(result.current.error).toBeNull()
    expect(result.current.status).toBe('idle')
    expect(synth.spoken).toHaveLength(0)
    expect(liveUrls.size).toBe(0)
    await expect(done).resolves.toBeUndefined()
  })

  it('plays the clip it already has when speak() is called again from a click', async () => {
    const fetchClip = quickClip()
    const { result } = setup(orpheus)
    await speak(result, { text: QUESTION, key: 'a', fetchClip })
    FakeAudio.mode = 'ok'

    await speak(result, { text: QUESTION, key: 'a', fetchClip })

    expect(fetchClip).toHaveBeenCalledOnce()
    expect(FakeAudio.all).toHaveLength(2)
    expect(result.current.blocked).toBe(false)
    expect(result.current.status).toBe('speaking')
    expect(result.current.source).toBe('orpheus')
  })
})

describe('a clip that is stopped or replaced', () => {
  it('aborts the request when it is replaced, and never plays the clip', async () => {
    const control = controlledFetch()
    const { result } = setup(orpheus)
    const { done: first } = await speak(result, { text: 'The first question.', fetchClip: control.fetchClip })

    await speak(result, { text: 'The second question.' })
    await control.resolve()

    expect(control.signals[0].aborted).toBe(true)
    expect(FakeAudio.all).toHaveLength(0)
    expect(synth.spoken.map((u) => u.text)).toEqual(['The second question.'])
    await expect(first).resolves.toBeUndefined()
  })

  it('aborts the request on stop(), and never plays the clip', async () => {
    const control = controlledFetch()
    const { result } = setup(orpheus)
    const { done } = await speak(result, { text: QUESTION, fetchClip: control.fetchClip })

    act(() => result.current.stop())
    await control.resolve()

    expect(control.signals[0].aborted).toBe(true)
    expect(FakeAudio.all).toHaveLength(0)
    expect(result.current.status).toBe('idle')
    expect(synth.spoken).toHaveLength(0)
    await expect(done).resolves.toBeUndefined()
  })

  it('aborts the request when the screen closes', async () => {
    const control = controlledFetch()
    const { result, unmount } = setup(orpheus)
    await speak(result, { text: QUESTION, fetchClip: control.fetchClip })

    unmount()
    await control.resolve()

    expect(control.signals[0].aborted).toBe(true)
    expect(FakeAudio.all).toHaveLength(0)
  })

  it('does not fall back to the browser voice after an error that came after a stop', async () => {
    const control = controlledFetch()
    const { result } = setup(orpheus)
    await speak(result, { text: QUESTION, fetchClip: control.fetchClip })
    act(() => result.current.stop())

    await control.reject(serverError(429, 'busy'))

    expect(synth.spoken).toHaveLength(0)
    expect(result.current.fellBackFrom).toBeNull()
  })

  it('pauses and releases a clip that is playing when it is replaced', async () => {
    const { result } = setup(orpheus)
    await speak(result, { text: 'The first question.', fetchClip: quickClip() })
    const audio = FakeAudio.all[0]

    await speak(result, { text: 'The second question.' })

    expect(audio.pauseCalls).toBe(1)
    expect(audio.onended).toBeNull()
    expect(audio.onerror).toBeNull()
    expect(liveUrls.size).toBe(0)
    expect(result.current.source).toBe('browser')
  })

  it('pauses and releases a clip on stop()', async () => {
    const { result } = setup(orpheus)
    const { done } = await speak(result, { text: QUESTION, fetchClip: quickClip() })

    act(() => result.current.stop())

    expect(FakeAudio.all[0].pauseCalls).toBe(1)
    expect(liveUrls.size).toBe(0)
    expect(result.current.status).toBe('idle')
    expect(synth.spoken).toHaveLength(0)
    await expect(done).resolves.toBeUndefined()
  })

  it('pauses and releases a clip when the screen closes', async () => {
    const { result, unmount } = setup(orpheus)
    await speak(result, { text: QUESTION, fetchClip: quickClip() })

    unmount()

    expect(FakeAudio.all[0].pauseCalls).toBe(1)
    expect(liveUrls.size).toBe(0)
  })

  it('does not take the "interrupted" of a stopped clip for a broken clip', async () => {
    FakeAudio.mode = 'pausable'
    const fetchClip = quickClip()
    const { result } = setup(orpheus)
    await speak(result, { text: QUESTION, key: 'k', fetchClip })
    expect(result.current.status).toBe('loading')

    act(() => result.current.stop())
    await flush()
    FakeAudio.mode = 'ok'
    await speak(result, { text: QUESTION, key: 'k', fetchClip })

    expect(fetchClip).toHaveBeenCalledOnce() // the clip was kept
    expect(result.current.fellBackFrom).toBeNull()
    expect(synth.spoken).toHaveLength(0)
  })

  it('does not cancel the browser voice for a clip', async () => {
    const { result } = setup(orpheus)
    await speak(result, { text: QUESTION, fetchClip: quickClip() })

    act(() => result.current.stop())

    expect(synth.cancelCalls).toBe(0)
  })

  it('ignores a player that reports an end after a replacement', async () => {
    const { result } = setup(orpheus)
    await speak(result, { text: 'The first question.', fetchClip: quickClip() })
    const audio = FakeAudio.all[0]
    await speak(result, { text: 'The second question.' })

    await fire(() => audio.onended?.())
    await fire(() => audio.onerror?.())

    expect(result.current.fellBackFrom).toBeNull()
    expect(result.current.status).toBe('speaking')
    expect(synth.spoken).toHaveLength(1)
  })
})

// ── Clips kept in memory ──────────────────────────────────────────────────────

describe('clips kept in memory', () => {
  async function replay(result: Hook, fetchClip: SpeechRequest['fetchClip'], key?: string) {
    await speak(result, { text: QUESTION, key, fetchClip })
    await fire(() => FakeAudio.all[FakeAudio.all.length - 1].onended?.())
  }

  it('asks the server once for a question that is read twice', async () => {
    const fetchClip = quickClip()
    const { result } = setup(orpheus)

    await replay(result, fetchClip, 's1:0')
    await replay(result, fetchClip, 's1:0')

    expect(fetchClip).toHaveBeenCalledOnce()
    expect(FakeAudio.all).toHaveLength(2)
    expect(result.current.fellBackFrom).toBeNull()
  })

  it('plays the stored clip, not a new one', async () => {
    const stored = clip(77)
    const fetchClip = vi.fn(async () => stored)
    const { result } = setup(orpheus)
    const created = urlStatics.createObjectURL as ReturnType<typeof vi.fn>

    await replay(result, fetchClip, 'k')
    await replay(result, fetchClip, 'k')

    expect(created.mock.calls.map((call) => call[0])).toEqual([stored, stored])
  })

  it('asks again for another question', async () => {
    const fetchClip = quickClip()
    const { result } = setup(orpheus)

    await replay(result, fetchClip, 's1:0')
    await replay(result, fetchClip, 's1:1')
    await replay(result, fetchClip, 's2:0')

    expect(fetchClip).toHaveBeenCalledTimes(3)
  })

  it('asks every time when the request has no key', async () => {
    const fetchClip = quickClip()
    const { result } = setup(orpheus)

    await replay(result, fetchClip)
    await replay(result, fetchClip)

    expect(fetchClip).toHaveBeenCalledTimes(2)
  })

  it('keeps the last 8 clips', async () => {
    const fetchClip = quickClip()
    const { result } = setup(orpheus)
    for (let i = 0; i < MAX_CLIPS; i += 1) await replay(result, fetchClip, `k${i}`)
    expect(fetchClip).toHaveBeenCalledTimes(MAX_CLIPS)

    await replay(result, fetchClip, 'k0') // the oldest is still there
    expect(fetchClip).toHaveBeenCalledTimes(MAX_CLIPS)

    await replay(result, fetchClip, 'new') // pushes the least recently used out
    await replay(result, fetchClip, 'k1') // that was k1, as k0 was just used
    expect(fetchClip).toHaveBeenCalledTimes(MAX_CLIPS + 2)
  })

  it('does not keep a clip that could not be fetched', async () => {
    const fetchClip = vi
      .fn()
      .mockRejectedValueOnce(serverError(429, 'busy'))
      .mockResolvedValueOnce(clip())
    const { result } = setup(orpheus)
    await speak(result, { text: QUESTION, key: 'k', fetchClip })
    await endOf(synth.spoken[0])

    await replay(result, fetchClip, 'k')

    expect(fetchClip).toHaveBeenCalledTimes(2)
  })

  it('does not keep an empty clip', async () => {
    const fetchClip = vi.fn().mockResolvedValueOnce(new Blob([])).mockResolvedValueOnce(clip())
    const { result } = setup(orpheus)
    await speak(result, { text: QUESTION, key: 'k', fetchClip })
    await endOf(synth.spoken[0])

    await replay(result, fetchClip, 'k')

    expect(fetchClip).toHaveBeenCalledTimes(2)
  })

  it('forgets a clip that the player could not play', async () => {
    const fetchClip = quickClip()
    const { result } = setup(orpheus)
    FakeAudio.mode = 'fail'
    await speak(result, { text: QUESTION, key: 'k', fetchClip })
    await endOf(synth.spoken[0])
    FakeAudio.mode = 'ok'

    await replay(result, fetchClip, 'k')

    expect(fetchClip).toHaveBeenCalledTimes(2)
    expect(result.current.fellBackFrom).toBeNull()
  })

  it('forgets a clip that failed in the middle', async () => {
    const fetchClip = quickClip()
    const { result } = setup(orpheus)
    await speak(result, { text: QUESTION, key: 'k', fetchClip })
    await fire(() => FakeAudio.all[0].onerror?.())
    await endOf(synth.spoken[0])

    await replay(result, fetchClip, 'k')

    expect(fetchClip).toHaveBeenCalledTimes(2)
  })

  it('does not keep a clip whose request was abandoned; the server keeps its own copy', async () => {
    const control = controlledFetch()
    const fetchClip = quickClip()
    const { result } = setup(orpheus)
    await speak(result, { text: QUESTION, key: 'k', fetchClip: control.fetchClip })
    await speak(result, { text: 'Something else.' })
    await control.resolve()

    await replay(result, fetchClip, 'k')

    expect(fetchClip).toHaveBeenCalledOnce()
  })

  it('does not share clips between two screens', async () => {
    const fetchClip = quickClip()
    const first = setup(orpheus)
    const second = setup(orpheus)

    await replay(first.result, fetchClip, 'k')
    await replay(second.result, fetchClip, 'k')

    expect(fetchClip).toHaveBeenCalledTimes(2)
  })
})

// ── What it never does ────────────────────────────────────────────────────────

describe('privacy and housekeeping', () => {
  it('writes nothing to the console', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => {}),
    )
    const { result, unmount } = setup(orpheus)
    await speak(result, { text: QUESTION, key: 'k', fetchClip: quickClip() })
    await speak(result, {
      text: QUESTION,
      fetchClip: vi.fn(async () => {
        throw serverError(429, 'busy')
      }),
    })
    await errorOf(synth.spoken[0], 'synthesis-failed')
    unmount()

    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
  })

  it('writes nothing to storage', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    const { result } = setup(orpheus)

    await speak(result, { text: QUESTION, key: 'k', fetchClip: quickClip() })
    await speak(result, { text: QUESTION })

    expect(setItem).not.toHaveBeenCalled()
  })

  it('leaves no timer behind once everything has ended', async () => {
    const { result, unmount } = setup(orpheus)
    await speak(result, { text: QUESTION, key: 'k', fetchClip: quickClip() })
    await fire(() => FakeAudio.all[0].onended?.())

    unmount()

    expect(vi.getTimerCount()).toBe(0)
  })

  it('never rejects, whatever goes wrong', async () => {
    synth.throwOnSpeak = true
    const { result } = setup(orpheus)

    const { done } = await speak(result, {
      text: QUESTION,
      fetchClip: vi.fn(() => Promise.reject(new Error('boom'))),
    })

    await expect(done).resolves.toBeUndefined()
  })

  it('reports speech_failed for a request that cannot be read at all', async () => {
    const { result } = setup()
    const request = {
      get text(): string {
        throw new Error('boom')
      },
    }

    const { done } = await speak(result, request)

    await expect(done).resolves.toBeUndefined()
    expect(result.current.error).toBe('speech_failed')
    expect(result.current.status).toBe('idle')
  })

  it('does not break when the browser throws as the screen closes', async () => {
    const { result, unmount } = setup()
    const { done } = await speak(result, { text: QUESTION })
    synth.throwOnCancel = true

    expect(() => unmount()).not.toThrow()
    await expect(done).resolves.toBeUndefined()
  })

  it('does not break when the clip cannot be released', async () => {
    const { result } = setup(orpheus)
    await speak(result, { text: QUESTION, fetchClip: quickClip() })
    urlStatics.revokeObjectURL = vi.fn(() => {
      throw new Error('cannot revoke')
    })

    expect(() => act(() => result.current.stop())).not.toThrow()
    expect(result.current.status).toBe('idle')
  })

  it('keeps the same functions between renders', async () => {
    const { result, rerender } = setup()
    const { speak: first, stop } = result.current

    rerender({ provider: 'orpheus' })

    expect(result.current.speak).toBe(first)
    expect(result.current.stop).toBe(stop)
  })
})
// ── Browsers that refuse (task 14) ─────────────────────────────────────────────

describe('a browser that throws when the voice or the player is touched', () => {
  it('counts as having no browser voice when reading speechSynthesis throws', () => {
    Object.defineProperty(window, 'speechSynthesis', {
      get() {
        throw new Error('blocked by a privacy setting')
      },
      configurable: true,
    })

    expect(setup({ provider: 'browser' }).result.current.supported).toBe(false)
  })

  it('still plays the server voice when reading speechSynthesis throws', async () => {
    Object.defineProperty(window, 'speechSynthesis', {
      get() {
        throw new Error('blocked by a privacy setting')
      },
      configurable: true,
    })
    const { result } = setup(orpheus)

    expect(result.current.supported).toBe(true)
    await speak(result, { text: QUESTION, fetchClip: quickClip() })

    expect(FakeAudio.all).toHaveLength(1)
    expect(FakeAudio.all[0].playCalls).toBe(1)
    expect(result.current.error).toBeNull()
  })

  it('says it cannot speak, and ends, when reading speechSynthesis throws', async () => {
    Object.defineProperty(window, 'speechSynthesis', {
      get() {
        throw new Error('blocked by a privacy setting')
      },
      configurable: true,
    })
    const { result } = setup({ provider: 'browser' })

    const { done } = await speak(result, { text: QUESTION })

    await expect(done).resolves.toBeUndefined()
    expect(result.current.error).toBe('unsupported')
    expect(result.current.status).toBe('idle')
  })

  it('still stops and releases a clip when the player throws on pause()', async () => {
    vi.spyOn(FakeAudio.prototype, 'pause').mockImplementation(() => {
      throw new Error('nothing is playing')
    })
    const { result } = setup(orpheus)
    const { done } = await speak(result, { text: QUESTION, fetchClip: quickClip() })

    act(() => result.current.stop())

    await expect(done).resolves.toBeUndefined()
    expect(result.current.status).toBe('idle')
    expect(liveUrls.size).toBe(0)
    expect(FakeAudio.all[0].onended).toBeNull()
    expect(FakeAudio.all[0].onerror).toBeNull()
  })
})