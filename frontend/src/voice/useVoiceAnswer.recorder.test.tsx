// @vitest-environment jsdom
// useVoiceAnswer with the real useVoiceRecorder and the real useAudioLevel (only the
// microphone, the recorder, Web Audio and the server are fake): the hooks are joined
// correctly, from click to text, including hands-free mode.
import { act, renderHook } from '@testing-library/react'
import { AxiosError, type AxiosResponse } from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { candidateAPI, type TranscribeResponse, type TranscribeUpload } from '../services/api'
import { useVoiceAnswer, type UseVoiceAnswerOptions } from './useVoiceAnswer'

class FakeTrack {
  stop = vi.fn()
  onended: (() => void) | null = null
}

class FakeStream {
  tracks = [new FakeTrack()]
  getTracks() {
    return this.tracks
  }
}

class FakeRecorder {
  static instances: FakeRecorder[] = []
  static isTypeSupported = (type: string) => type === 'audio/webm;codecs=opus'

  state: 'inactive' | 'recording' = 'inactive'
  mimeType: string
  ondataavailable: ((event: { data: Blob }) => void) | null = null
  onstop: (() => void) | null = null
  onerror: (() => void) | null = null

  constructor(
    public stream: FakeStream,
    options?: { mimeType?: string },
  ) {
    this.mimeType = options?.mimeType ?? 'audio/webm'
    FakeRecorder.instances.push(this)
  }

  start() {
    this.state = 'recording'
  }

  stop() {
    this.state = 'inactive'
    queueMicrotask(() => {
      this.ondataavailable?.({ data: new Blob([new Uint8Array(1000)]) })
      this.onstop?.()
    })
  }
}

const SESSION = '3f2b8c1e-9d4a-4c55-8f0e-1a2b3c4d5e6f'
let stream: FakeStream
let getUserMedia: ReturnType<typeof vi.fn>
let sent: Array<{ upload: TranscribeUpload; signal: AbortSignal | undefined }>
let answer: () => Promise<AxiosResponse<TranscribeResponse>>

const text = (words: string) =>
  ({ data: { text: words, audio_seconds: 3, remaining: null } }) as AxiosResponse<TranscribeResponse>

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'],
  })
  FakeRecorder.instances = []
  stream = new FakeStream()
  getUserMedia = vi.fn(async () => stream)
  Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true })
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true })
  vi.stubGlobal('MediaRecorder', FakeRecorder)

  sent = []
  answer = async () => text('I would check the logs.')
  vi.spyOn(candidateAPI, 'transcribeAnswer').mockImplementation(
    (_id: string, upload: TranscribeUpload, signal?: AbortSignal) => {
      sent.push({ upload, signal })
      return answer()
    },
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  vi.restoreAllMocks()
  Reflect.deleteProperty(navigator, 'mediaDevices')
})

function setup(maxSeconds?: number) {
  const onText = vi.fn<(words: string, clipId: string | null) => void>()
  const view = renderHook(() => useVoiceAnswer({ sessionId: SESSION, maxSeconds, onText }))
  return { ...view, onText }
}

async function pass(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

async function click(action: () => void | Promise<void>) {
  await act(async () => {
    await action()
    await vi.advanceTimersByTimeAsync(0)
  })
}

describe('from click to text, with the real recorder', () => {
  it('records, stops, sends the recording and gives back the words', async () => {
    const { result, onText } = setup()

    await click(() => result.current.start())
    expect(result.current.status).toBe('recording')
    await pass(3000)
    expect(result.current.elapsedSeconds).toBe(3)
    await click(() => result.current.stop())

    expect(sent).toHaveLength(1)
    expect(sent[0]!.upload.blob.size).toBe(1000)
    expect(sent[0]!.upload.contentType).toBe('audio/webm;codecs=opus')
    expect(sent[0]!.upload.durationSeconds).toBe(3)
    expect(onText).toHaveBeenCalledWith('I would check the logs.', null)
    expect(result.current.status).toBe('idle')
    expect(result.current.error).toBeNull()
  })

  it('shows "transcribing" while the server works', async () => {
    let finish: (response: AxiosResponse<TranscribeResponse>) => void = () => {}
    answer = () => new Promise((resolve) => (finish = resolve))
    const { result } = setup()

    await click(() => result.current.start())
    await pass(2000)
    await click(() => result.current.stop())
    expect(result.current.status).toBe('transcribing')

    await act(async () => finish(text('Done.')))
    expect(result.current.status).toBe('idle')
  })

  it('stops by itself at the longest answer and sends what it has', async () => {
    const { result, onText } = setup(5)

    await click(() => result.current.start())
    await pass(5000)

    expect(sent).toHaveLength(1)
    expect(sent[0]!.upload.durationSeconds).toBeLessThanOrEqual(5)
    expect(onText).toHaveBeenCalledTimes(1)
    expect(stream.tracks[0]!.stop).toHaveBeenCalled()
  })

  it('sends nothing for a recording that was too short, and says why', async () => {
    const { result, onText } = setup()

    await click(() => result.current.start())
    await click(() => result.current.stop())

    expect(sent).toHaveLength(0)
    expect(onText).not.toHaveBeenCalled()
    expect(result.current.error).toMatch(/too short/)
  })

  it('says the microphone is blocked, and sends nothing', async () => {
    getUserMedia.mockRejectedValue(new DOMException('no', 'NotAllowedError'))
    const { result } = setup()

    await click(() => result.current.start())

    expect(result.current.error).toMatch(/blocked/)
    expect(result.current.status).toBe('idle')
    expect(sent).toHaveLength(0)
  })

  it('sends nothing when the recording is cancelled, and lets go of the microphone', async () => {
    const { result } = setup()
    await click(() => result.current.start())
    await pass(2000)

    await click(() => result.current.cancel())

    expect(sent).toHaveLength(0)
    expect(stream.tracks[0]!.stop).toHaveBeenCalled()
    expect(result.current.status).toBe('idle')
  })

  it('shows the server sentence when the text cannot be had', async () => {
    answer = async () => {
      throw new AxiosError('Request failed', 'ERR_BAD_REQUEST', undefined, null, {
        status: 422,
        statusText: '',
        data: { detail: { code: 'no_speech', message: 'We could not hear anything.' } },
        headers: {},
        config: {} as never,
      })
    }
    const { result, onText } = setup()

    await click(() => result.current.start())
    await pass(2000)
    await click(() => result.current.stop())

    expect(result.current.error).toBe('We could not hear anything.')
    expect(onText).not.toHaveBeenCalled()
  })

  it('stops waiting, and lets go of the microphone, when the screen is left', async () => {
    answer = () => new Promise(() => {})
    const { result, unmount } = setup()
    await click(() => result.current.start())
    await pass(2000)
    await click(() => result.current.stop())

    unmount()

    expect(sent[0]!.signal!.aborted).toBe(true)
    expect(stream.tracks[0]!.stop).toHaveBeenCalled()
  })

  it('lets go of the microphone when the screen is left while recording', async () => {
    const { result, unmount } = setup()
    await click(() => result.current.start())

    unmount()

    expect(stream.tracks[0]!.stop).toHaveBeenCalled()
    expect(sent).toHaveLength(0)
  })

  it('can record a second answer after the first', async () => {
    const { result, onText } = setup()
    for (const words of ['First.', 'Second.']) {
      answer = async () => text(words)
      await click(() => result.current.start())
      await pass(2000)
      await click(() => result.current.stop())
    }

    expect(onText.mock.calls).toEqual([['First.', null], ['Second.', null]])
  })
})

// ── Hands-free: the real sound measuring, with a fake Web Audio ───────────────────

/** How loud the fake microphone is right now (the root mean square, 0 to 1). */
const sound = { amplitude: 0 }
const ROOM = 0.005
const VOICE = 0.2

class FakeAudioContext {
  state = 'running'
  createMediaStreamSource() {
    return { connect: vi.fn(), disconnect: vi.fn() }
  }
  createAnalyser() {
    return {
      fftSize: 0,
      getByteTimeDomainData(buffer: Uint8Array) {
        const swing = Math.round(sound.amplitude * 128)
        for (let i = 0; i < buffer.length; i += 1) buffer[i] = 128 + (i % 2 === 0 ? swing : -swing)
      },
    }
  }
  resume() {
    return Promise.resolve()
  }
  close() {
    return Promise.resolve()
  }
}

function handsFree(options: Partial<UseVoiceAnswerOptions> = {}) {
  const onText = vi.fn<(words: string, clipId: string | null) => void>()
  const view = renderHook(() =>
    useVoiceAnswer({ sessionId: SESSION, onText, handsFree: true, ...options }),
  )
  return { ...view, onText }
}

/** Quiet, then speech: the candidate answers. */
async function speak(quietMs: number, speechMs: number) {
  sound.amplitude = ROOM
  await pass(quietMs)
  sound.amplitude = VOICE
  await pass(speechMs)
}

describe('hands-free, with the real recorder and the real sound measuring', () => {
  beforeEach(() => {
    sound.amplitude = ROOM
    vi.stubGlobal('AudioContext', FakeAudioContext)
  })

  it('stops by itself after a pause, sends the recording and gives back the words', async () => {
    const { result, onText } = handsFree()

    await click(() => result.current.start())
    await speak(500, 1000)
    expect(result.current.status).toBe('recording')
    expect(result.current.autoStop).toBe(true)
    expect(result.current.level.speaking).toBe(true)
    expect(sent).toHaveLength(0)

    sound.amplitude = ROOM
    await pass(1700)
    expect(result.current.status).toBe('recording') // 1.7 s of quiet is not yet a pause
    await pass(300)

    expect(sent).toHaveLength(1)
    expect(sent[0]!.upload.durationSeconds).toBeGreaterThan(3)
    expect(sent[0]!.upload.durationSeconds).toBeLessThan(4)
    expect(onText).toHaveBeenCalledWith('I would check the logs.', null)
    expect(result.current.status).toBe('idle')
    expect(result.current.error).toBeNull()
    expect(stream.tracks[0]!.stop).toHaveBeenCalled()
  })

  it('lets the candidate pause to think and carry on', async () => {
    const { result } = handsFree()
    await click(() => result.current.start())
    await speak(500, 1000)
    sound.amplitude = ROOM
    await pass(1500)
    sound.amplitude = VOICE
    await pass(500)
    sound.amplitude = ROOM
    await pass(1500)

    expect(result.current.status).toBe('recording')
    expect(sent).toHaveLength(0)
  })

  it('throws the recording away when nobody speaks, and does not open the microphone again', async () => {
    const { result, onText } = handsFree()

    await click(() => result.current.start())
    await pass(8200)

    expect(sent).toHaveLength(0)
    expect(onText).not.toHaveBeenCalled()
    expect(result.current.status).toBe('idle')
    expect(result.current.error).toMatch(/did not hear anything/)
    expect(stream.tracks[0]!.stop).toHaveBeenCalled()
    expect(FakeRecorder.instances[0]!.state).toBe('inactive')

    await pass(10000)
    expect(getUserMedia).toHaveBeenCalledTimes(1)
    expect(result.current.status).toBe('idle')
  })

  it('does not stop by itself when it is not hands-free, whatever the sound does', async () => {
    const { result } = handsFree({ handsFree: false })

    await click(() => result.current.start())
    await speak(500, 1000)
    sound.amplitude = ROOM
    await pass(6000)

    expect(result.current.status).toBe('recording')
    expect(result.current.autoStop).toBe(false)
    expect(result.current.level.heardSpeech).toBe(true) // the meter still works
    expect(sent).toHaveLength(0)

    await click(() => result.current.stop())
    expect(sent).toHaveLength(1)
  })

  it('does not give up on a candidate who has not spoken yet when it is not hands-free', async () => {
    const { result } = handsFree({ handsFree: false })
    await click(() => result.current.start())
    await pass(20000)
    expect(result.current.status).toBe('recording')
    expect(result.current.error).toBeNull()
    expect(sent).toHaveLength(0)
  })

  it('sends one recording, not two, when the candidate clicks stop before the pause', async () => {
    const { result, onText } = handsFree()
    await click(() => result.current.start())
    await speak(500, 1000)
    await click(() => result.current.stop())
    expect(sent).toHaveLength(1)

    sound.amplitude = ROOM
    await pass(5000)
    expect(sent).toHaveLength(1)
    expect(onText).toHaveBeenCalledTimes(1)
  })

  it('stops by hand when this browser cannot measure the sound', async () => {
    vi.stubGlobal('AudioContext', undefined)
    const { result } = handsFree()

    await click(() => result.current.start())
    expect(result.current.level.available).toBe(false)
    expect(result.current.autoStop).toBe(false)
    await speak(500, 1000)
    sound.amplitude = ROOM
    await pass(15000)
    expect(result.current.status).toBe('recording')
    expect(result.current.error).toBeNull()

    await click(() => result.current.stop())
    expect(sent).toHaveLength(1)
  })

  it('is still ended by the longest answer', async () => {
    const { result, onText } = handsFree({ maxSeconds: 5 })
    await click(() => result.current.start())
    sound.amplitude = VOICE
    await pass(5200)

    expect(sent).toHaveLength(1)
    expect(sent[0]!.upload.durationSeconds).toBeLessThanOrEqual(5)
    expect(onText).toHaveBeenCalledTimes(1)
  })

  it('shows the sound while recording, and nothing afterwards', async () => {
    const { result } = handsFree()
    await click(() => result.current.start())
    await speak(500, 1000)
    expect(result.current.level).toMatchObject({ phase: 'speaking', speaking: true, meter: 0.9 })

    await click(() => result.current.stop())
    expect(result.current.level).toMatchObject({ phase: 'idle', speaking: false, meter: 0 })
  })

  it('answers a second time just as well', async () => {
    const { result, onText } = handsFree()

    await click(() => result.current.start())
    await speak(500, 1000)
    sound.amplitude = ROOM
    await pass(2200)
    expect(sent).toHaveLength(1)

    await click(() => result.current.start())
    expect(result.current.status).toBe('recording')
    expect(result.current.level.heardSpeech).toBe(false)
    await speak(500, 1000)
    sound.amplitude = ROOM
    await pass(2200)

    expect(sent).toHaveLength(2)
    expect(onText).toHaveBeenCalledTimes(2)
  })

  it('lets go of the microphone and the audio when the screen is left', async () => {
    const { result, unmount } = handsFree()
    await click(() => result.current.start())
    await speak(500, 1000)
    unmount()

    expect(stream.tracks[0]!.stop).toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
    sound.amplitude = ROOM
    await pass(10000)
    expect(sent).toHaveLength(0)
  })
})