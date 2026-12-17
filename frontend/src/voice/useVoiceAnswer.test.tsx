// @vitest-environment jsdom
import { StrictMode, type ReactNode } from 'react'
import { act, renderHook } from '@testing-library/react'
import { AxiosError, CanceledError, type AxiosResponse } from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { candidateAPI, type TranscribeResponse, type TranscribeUpload } from '../services/api'
import type { RecorderErrorCode } from './recorderSupport'
import type { AudioLevel, UseAudioLevelOptions } from './useAudioLevel'
import { useVoiceAnswer, type UseVoiceAnswerOptions } from './useVoiceAnswer'
import type { UseVoiceRecorderOptions, VoiceRecording } from './useVoiceRecorder'

// ── A stand-in for useVoiceRecorder, so each case controls what the recorder says ──
// (the real recorder is tried with this hook in useVoiceAnswer.recorder.test.tsx)

const rec = vi.hoisted(() => ({
  options: undefined as UseVoiceRecorderOptions | undefined,
  supported: true,
  status: 'idle' as 'idle' | 'requesting' | 'recording',
  elapsedSeconds: 0,
  error: null as RecorderErrorCode | null,
  stream: null as MediaStream | null,
  start: vi.fn(async () => {}),
  stop: vi.fn(),
  cancel: vi.fn(),
  clearError: vi.fn(),
}))

vi.mock('./useVoiceRecorder', () => ({
  useVoiceRecorder: (options: UseVoiceRecorderOptions) => {
    rec.options = options
    return {
      supported: rec.supported,
      status: rec.status,
      elapsedSeconds: rec.elapsedSeconds,
      stream: rec.stream,
      maxSeconds: options.maxSeconds ?? 120,
      error: rec.error,
      start: rec.start,
      stop: rec.stop,
      cancel: rec.cancel,
      clearError: rec.clearError,
    }
  },
}))

// ── A stand-in for useAudioLevel: each case says what the sound is doing ──────────
// (the real one is tried with this hook in useVoiceAnswer.recorder.test.tsx)

const QUIET: AudioLevel = {
  available: true,
  phase: 'idle',
  meter: 0,
  speaking: false,
  heardSpeech: false,
  outcome: null,
}

const al = vi.hoisted(() => ({
  stream: undefined as MediaStream | null | undefined,
  options: undefined as UseAudioLevelOptions | undefined,
  level: undefined as AudioLevel | undefined,
}))

vi.mock('./useAudioLevel', () => ({
  useAudioLevel: (stream: MediaStream | null, options: UseAudioLevelOptions) => {
    al.stream = stream
    al.options = options
    return al.level
  },
}))

// ── Helpers ───────────────────────────────────────────────────────────────────

const SESSION = '3f2b8c1e-9d4a-4c55-8f0e-1a2b3c4d5e6f'

const recording = (): VoiceRecording => ({
  blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/webm' }),
  contentType: 'audio/webm;codecs=opus',
  durationSeconds: 6.5,
})

const transcript = (extra: Partial<TranscribeResponse> = {}): AxiosResponse<TranscribeResponse> =>
  ({
    data: {
      text: 'I would start by checking the logs.',
      audio_seconds: 6.4,
      remaining: { requests: 9, seconds: 890 },
      ...extra,
    },
  }) as AxiosResponse<TranscribeResponse>

type Call = {
  upload: TranscribeUpload
  signal: AbortSignal | undefined
  ok: (response?: AxiosResponse<TranscribeResponse>) => Promise<void>
  fail: (error: unknown) => Promise<void>
}

let calls: Call[]
let transcribeAnswer: MockInstance<typeof candidateAPI.transcribeAnswer>

/** Every call to the server waits until the test answers it. */
function holdTheServer() {
  calls = []
  transcribeAnswer = vi
    .spyOn(candidateAPI, 'transcribeAnswer')
    .mockImplementation((_id: string, upload: TranscribeUpload, signal?: AbortSignal) => {
      return new Promise((resolve, reject) => {
        calls.push({
          upload,
          signal,
          ok: (response = transcript()) => act(async () => resolve(response)),
          fail: (error) => act(async () => reject(error)),
        })
      }) as ReturnType<typeof candidateAPI.transcribeAnswer>
    })
}

function setup(options: Partial<UseVoiceAnswerOptions> = {}) {
  const onText = vi.fn<(text: string, clipId: string | null) => void>()
  const view = renderHook((props: UseVoiceAnswerOptions) => useVoiceAnswer(props), {
    initialProps: { sessionId: SESSION, maxSeconds: 120, onText, ...options } as UseVoiceAnswerOptions,
  })
  return { ...view, onText }
}

/** The recorder has a finished recording and hands it over. */
async function deliver(audio: VoiceRecording = recording()) {
  await act(async () => {
    rec.options!.onRecording!(audio)
  })
  return audio
}

function failure(status: number, detail: object, headers = {}) {
  return new AxiosError('Request failed', 'ERR_BAD_REQUEST', undefined, null, {
    status,
    statusText: '',
    data: { detail },
    headers,
    config: {} as never,
  })
}

beforeEach(() => {
  rec.options = undefined
  rec.supported = true
  rec.status = 'idle'
  rec.elapsedSeconds = 0
  rec.error = null
  rec.stream = null
  al.stream = undefined
  al.options = undefined
  al.level = { ...QUIET }
  for (const fn of [rec.start, rec.stop, rec.cancel, rec.clearError]) fn.mockClear()
  holdTheServer()
  localStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
})

// ── What the recorder shows ───────────────────────────────────────────────────

describe('what it shows', () => {
  it('starts idle with nothing to say', () => {
    const { result } = setup()

    expect(result.current).toMatchObject({
      supported: true,
      status: 'idle',
      elapsedSeconds: 0,
      maxSeconds: 120,
      error: null,
      remaining: null,
    })
  })

  it('gives the recorder the longest answer the server allows', () => {
    setup({ maxSeconds: 45 })

    expect(rec.options?.maxSeconds).toBe(45)
  })

  it.each(['idle', 'requesting', 'recording'] as const)('shows the recorder status %s', (status) => {
    rec.status = status
    rec.elapsedSeconds = 7

    const { result } = setup()

    expect(result.current.status).toBe(status)
    expect(result.current.elapsedSeconds).toBe(7)
  })

  it('says when this browser cannot record', () => {
    rec.supported = false

    expect(setup().result.current.supported).toBe(false)
  })

  it.each([
    ['permission_denied', /blocked/],
    ['no_microphone', /No microphone/],
    ['mic_in_use', /another app|Another app/],
    ['recorder_failed', /failed/],
    ['too_short', /too short/],
    ['unsupported', /not available/],
  ] as const)('writes the sentence for the recorder error %s', (code, pattern) => {
    rec.error = code

    expect(setup().result.current.error).toMatch(pattern)
  })
})

// ── Start, stop ───────────────────────────────────────────────────────────────

describe('start and stop', () => {
  it('start asks the recorder to start', async () => {
    const { result } = setup()

    await act(async () => result.current.start())

    expect(rec.start).toHaveBeenCalledTimes(1)
  })

  it('stop asks the recorder to stop', () => {
    const { result } = setup()

    act(() => result.current.stop())

    expect(rec.stop).toHaveBeenCalledTimes(1)
  })

  it('does nothing when it is not enabled', async () => {
    const { result } = setup({ enabled: false })

    await act(async () => result.current.start())

    expect(rec.start).not.toHaveBeenCalled()
  })

  it('does nothing when it is switched off after rendering', async () => {
    const hook = setup()
    hook.rerender({ sessionId: SESSION, onText: hook.onText, enabled: false })

    await act(async () => hook.result.current.start())

    expect(rec.start).not.toHaveBeenCalled()
  })

  it('does not start a new recording while the last one is being turned into text', async () => {
    const { result } = setup()
    await deliver()

    await act(async () => result.current.start())

    expect(rec.start).not.toHaveBeenCalled()
    expect(result.current.status).toBe('transcribing')
  })

  it('starts again once the text has arrived', async () => {
    const { result } = setup()
    await deliver()
    await calls[0]!.ok()

    await act(async () => result.current.start())

    expect(rec.start).toHaveBeenCalledTimes(1)
  })

  it('forgets the last failure when a new recording starts', async () => {
    const { result } = setup()
    await deliver()
    await calls[0]!.fail(failure(422, { code: 'no_speech', message: 'Nothing heard.' }))
    expect(result.current.error).toBe('Nothing heard.')

    await act(async () => result.current.start())

    expect(result.current.error).toBeNull()
  })
})

// ── The text arrives ──────────────────────────────────────────────────────────

describe('a recording becomes text', () => {
  it('sends the recording to the interview, with a way to stop waiting', async () => {
    setup()
    const audio = await deliver()

    expect(transcribeAnswer).toHaveBeenCalledTimes(1)
    expect(transcribeAnswer.mock.calls[0]![0]).toBe(SESSION)
    expect(calls[0]!.upload).toBe(audio)
    expect(calls[0]!.signal).toBeInstanceOf(AbortSignal)
    expect(calls[0]!.signal!.aborted).toBe(false)
  })

  it('says "transcribing" while the server works, then goes idle', async () => {
    const { result } = setup()

    await deliver()
    expect(result.current.status).toBe('transcribing')

    await calls[0]!.ok()
    expect(result.current.status).toBe('idle')
  })

  it('gives the words to onText, once, without the spaces around them', async () => {
    const { result, onText } = setup()
    await deliver()

    await calls[0]!.ok(transcript({ text: '  I would check the logs.  \n' }))

    expect(onText).toHaveBeenCalledTimes(1)
    expect(onText).toHaveBeenCalledWith('I would check the logs.', null)
    expect(result.current.error).toBeNull()
  })

  describe('the clip id', () => {
    const CLIP = '0123456789abcdef0123456789abcdef'

    it('gives the id the server named, with the words', async () => {
      const { onText } = setup()
      await deliver()

      await calls[0]!.ok(transcript({ clip_id: CLIP }))

      expect(onText).toHaveBeenCalledWith('I would start by checking the logs.', CLIP)
    })

    it.each([
      ['null', null],
      ['missing', undefined],
      ['empty', ''],
      ['a number', 12],
      ['an object', {}],
      ['too long for the server', 'a'.repeat(65)],
    ])('gives null when the id is %s', async (_name, clip) => {
      const { onText } = setup()
      await deliver()

      await calls[0]!.ok(transcript({ clip_id: clip as unknown as string }))

      expect(onText).toHaveBeenCalledTimes(1)
      expect(onText.mock.calls[0]![1]).toBeNull()
    })

    it('still takes an id of exactly the longest size', async () => {
      const { onText } = setup()
      await deliver()
      const longest = 'b'.repeat(64)

      await calls[0]!.ok(transcript({ clip_id: longest }))

      expect(onText.mock.calls[0]![1]).toBe(longest)
    })

    it('does not give an id when nothing was heard', async () => {
      const { onText } = setup()
      await deliver()

      await calls[0]!.ok(transcript({ text: '   ', clip_id: CLIP }))

      expect(onText).not.toHaveBeenCalled()
    })

    it('gives each recording its own id', async () => {
      const { onText } = setup()

      await deliver()
      await calls[0]!.ok(transcript({ text: 'First.', clip_id: CLIP }))
      await deliver()
      await calls[1]!.ok(transcript({ text: 'Second.', clip_id: null }))

      expect(onText.mock.calls).toEqual([
        ['First.', CLIP],
        ['Second.', null],
      ])
    })
  })

  it('uses the latest onText, not the one from the first render', async () => {
    const hook = setup()
    await deliver()
    const newer = vi.fn()
    hook.rerender({ sessionId: SESSION, onText: newer })

    await calls[0]!.ok()

    expect(newer).toHaveBeenCalledTimes(1)
    expect(hook.onText).not.toHaveBeenCalled()
  })

  it('sends to the interview that is open when the recording ends', async () => {
    const hook = setup()
    hook.rerender({ sessionId: 'another-interview', onText: hook.onText })

    await deliver()

    expect(transcribeAnswer.mock.calls[0]![0]).toBe('another-interview')
  })

  it('keeps what the server said is left', async () => {
    const { result } = setup()
    await deliver()

    await calls[0]!.ok(transcript({ remaining: { requests: 3, seconds: 90 } }))

    expect(result.current.remaining).toEqual({ requests: 3, seconds: 90 })
  })

  it('has no figure when the server could not count', async () => {
    const { result } = setup()
    await deliver()
    await calls[0]!.ok(transcript({ remaining: { requests: 3, seconds: 90 } }))
    await deliver()

    await calls[1]!.ok(transcript({ remaining: null }))

    expect(result.current.remaining).toBeNull()
  })

  it('has no figure when the server leaves it out altogether', async () => {
    const { result } = setup()
    await deliver()

    await calls[0]!.ok({
      data: { text: 'Words.', audio_seconds: null },
    } as AxiosResponse<TranscribeResponse>)

    expect(result.current.remaining).toBeNull()
  })

  it('uses only the newest recording when two arrive before the first has an answer', async () => {
    const { onText } = setup()
    await deliver()
    await deliver()

    expect(calls[0]!.signal!.aborted).toBe(true)
    expect(calls[1]!.signal!.aborted).toBe(false)
    await calls[0]!.ok(transcript({ text: 'Old.' }))
    await calls[1]!.ok(transcript({ text: 'New.' }))

    expect(onText.mock.calls).toEqual([['New.', null]])
  })

  it('handles one answer after another', async () => {
    const { onText } = setup()

    await deliver()
    await calls[0]!.ok(transcript({ text: 'First.' }))
    await deliver()
    await calls[1]!.ok(transcript({ text: 'Second.' }))

    expect(onText.mock.calls).toEqual([['First.', null], ['Second.', null]])
  })

  it.each(['', '   ', '\n\t'])('says nothing was heard for the text %p', async (text) => {
    const { result, onText } = setup()
    await deliver()

    await calls[0]!.ok(transcript({ text }))

    expect(onText).not.toHaveBeenCalled()
    expect(result.current.status).toBe('idle')
    expect(result.current.error).toMatch(/could not hear anything/i)
  })

  it('says nothing was heard when the text is missing altogether', async () => {
    const { result, onText } = setup()
    await deliver()

    await calls[0]!.ok(transcript({ text: undefined as unknown as string }))

    expect(onText).not.toHaveBeenCalled()
    expect(result.current.error).toMatch(/could not hear anything/i)
  })

  it('cannot send anything without an interview', async () => {
    const { result, onText } = setup({ sessionId: undefined })

    await deliver()

    expect(transcribeAnswer).not.toHaveBeenCalled()
    expect(onText).not.toHaveBeenCalled()
    expect(result.current.status).toBe('idle')
    expect(result.current.error).toMatch(/not available/)
  })

  it('works in React strict mode, which mounts twice in development', async () => {
    const onText = vi.fn()
    const wrapper = ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode>
    renderHook(() => useVoiceAnswer({ sessionId: SESSION, onText }), { wrapper })

    await deliver()
    await calls[0]!.ok()

    expect(onText).toHaveBeenCalledTimes(1)
  })
})

// ── The server says no ────────────────────────────────────────────────────────

describe('when the text cannot be had', () => {
  it('shows the server sentence for "no speech"', async () => {
    const { result, onText } = setup()
    await deliver()

    await calls[0]!.fail(failure(422, { code: 'no_speech', message: 'We could not hear anything.' }))

    expect(result.current.error).toBe('We could not hear anything.')
    expect(result.current.status).toBe('idle')
    expect(onText).not.toHaveBeenCalled()
  })

  it('adds the wait that a busy server named', async () => {
    const { result } = setup()
    await deliver()

    await calls[0]!.fail(
      failure(429, { code: 'rate_limited', message: 'Voice is busy.', retry_after: 20 }),
    )

    expect(result.current.error).toBe('Voice is busy. Try again in 20 seconds.')
  })

  it('says the server could not be reached', async () => {
    const { result } = setup()
    await deliver()

    await calls[0]!.fail(new AxiosError('Network Error', 'ERR_NETWORK'))

    expect(result.current.error).toMatch(/reach the server/)
  })

  it('says it took too long', async () => {
    const { result } = setup()
    await deliver()

    await calls[0]!.fail(new AxiosError('timeout', 'ECONNABORTED'))

    expect(result.current.error).toMatch(/too long/)
  })

  it('shows a general sentence, not the raw page, for an error the server did not shape', async () => {
    const { result } = setup()
    await deliver()

    await calls[0]!.fail(
      new AxiosError('x', 'ERR_BAD_RESPONSE', undefined, null, {
        status: 502,
        statusText: '',
        data: '<html>Bad gateway: secret</html>',
        headers: {},
        config: {} as never,
      }),
    )

    expect(result.current.error).toMatch(/not available/)
    expect(result.current.error).not.toMatch(/secret|html/i)
  })

  it('shows nothing for a call that was cancelled by someone else', async () => {
    const { result } = setup()
    await deliver()

    await calls[0]!.fail(new CanceledError('canceled'))

    expect(result.current.error).toBeNull()
    expect(result.current.status).toBe('idle')
  })

  it('shows a plain error that is not an HTTP error as "not available"', async () => {
    const { result } = setup()
    await deliver()

    await calls[0]!.fail(new Error('boom'))

    expect(result.current.error).toMatch(/not available/)
    expect(result.current.error).not.toMatch(/boom/)
  })

  it('lets the candidate try again after a failure', async () => {
    const { result, onText } = setup()
    await deliver()
    await calls[0]!.fail(new AxiosError('Network Error', 'ERR_NETWORK'))

    await deliver()
    await calls[1]!.ok()

    expect(onText).toHaveBeenCalledTimes(1)
    expect(result.current.error).toBeNull()
  })

  it('shows the failure of the server before an older recorder error', async () => {
    rec.error = 'too_short'
    const { result } = setup()
    await deliver()

    await calls[0]!.fail(failure(422, { code: 'no_speech', message: 'Nothing heard.' }))

    expect(result.current.error).toBe('Nothing heard.')
  })

  it('clearError forgets the failure and the recorder error', async () => {
    rec.error = 'too_short'
    const { result } = setup()
    await deliver()
    await calls[0]!.fail(failure(422, { code: 'no_speech', message: 'Nothing heard.' }))

    act(() => result.current.clearError())

    expect(result.current.error).not.toBe('Nothing heard.')
    expect(rec.clearError).toHaveBeenCalledTimes(1)
  })
})

// ── Giving up ─────────────────────────────────────────────────────────────────

describe('when the server wants the agreement to be recorded', () => {
  const REFUSED = {
    code: 'consent_required',
    message: 'Please agree to voice recording before you record an answer.',
  }

  it('tells the screen, and shows no message of its own', async () => {
    const onConsentRequired = vi.fn()
    const { result, onText } = setup({ onConsentRequired })
    await deliver()

    await calls[0]!.fail(failure(403, REFUSED))

    expect(onConsentRequired).toHaveBeenCalledTimes(1)
    expect(result.current.error).toBeNull()
    expect(result.current.status).toBe('idle')
    expect(onText).not.toHaveBeenCalled()
  })

  it('is not still waiting for the request when it tells the screen, so a new recording can start', async () => {
    const { result } = setup({ onConsentRequired: () => void result.current.start() })
    await deliver()

    await calls[0]!.fail(failure(403, REFUSED))

    expect(rec.start).toHaveBeenCalledTimes(1)
  })

  it('shows the server sentence when the screen has no one to tell', async () => {
    const { result } = setup()
    await deliver()

    await calls[0]!.fail(failure(403, REFUSED))

    expect(result.current.error).toBe(REFUSED.message)
  })

  it.each([
    ['no speech', 422, { code: 'no_speech', message: 'We could not hear anything.' }],
    ['a busy service', 429, { code: 'rate_limited', message: 'Voice is busy.' }],
    ['a finished interview', 409, { code: 'interview_complete', message: 'Already finished.' }],
    ['another refusal', 403, { code: 'forbidden', message: 'Not yours.' }],
  ])('does not tell the screen about %s', async (_name, status, detail) => {
    const onConsentRequired = vi.fn()
    const { result } = setup({ onConsentRequired })
    await deliver()

    await calls[0]!.fail(failure(status, detail))

    expect(onConsentRequired).not.toHaveBeenCalled()
    expect(result.current.error).toBe(detail.message)
  })

  it('does not tell the screen when the candidate cancelled first', async () => {
    const onConsentRequired = vi.fn()
    const { result } = setup({ onConsentRequired })
    await deliver()

    act(() => result.current.cancel())
    await calls[0]!.fail(failure(403, REFUSED))

    expect(onConsentRequired).not.toHaveBeenCalled()
    expect(result.current.error).toBeNull()
  })

  it('does not tell the screen when a transcript comes back', async () => {
    const onConsentRequired = vi.fn()
    const { onText } = setup({ onConsentRequired })
    await deliver()

    await calls[0]!.ok()

    expect(onText).toHaveBeenCalledTimes(1)
    expect(onConsentRequired).not.toHaveBeenCalled()
  })

  it('uses the latest function the screen gave', async () => {
    const first = vi.fn()
    const second = vi.fn()
    const { rerender } = setup({ onConsentRequired: first })
    await deliver()

    rerender({ sessionId: SESSION, maxSeconds: 120, onText: vi.fn(), onConsentRequired: second })
    await calls[0]!.fail(failure(403, REFUSED))

    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
  })

  it('lets the candidate record again afterwards', async () => {
    const { result } = setup({ onConsentRequired: vi.fn() })
    await deliver()
    await calls[0]!.fail(failure(403, REFUSED))

    await act(async () => {
      await result.current.start()
    })

    expect(rec.start).toHaveBeenCalledTimes(1)
  })
})

describe('cancel', () => {
  it('throws the recording away', () => {
    const { result } = setup()

    act(() => result.current.cancel())

    expect(rec.cancel).toHaveBeenCalled()
  })

  it('stops waiting for the text, and the request is cancelled', async () => {
    const { result } = setup()
    await deliver()

    act(() => result.current.cancel())

    expect(calls[0]!.signal!.aborted).toBe(true)
    expect(result.current.status).toBe('idle')
  })

  it('ignores text that arrives afterwards', async () => {
    const { result, onText } = setup()
    await deliver()
    act(() => result.current.cancel())

    await calls[0]!.ok()

    expect(onText).not.toHaveBeenCalled()
    expect(result.current.status).toBe('idle')
    expect(result.current.remaining).toBeNull()
  })

  it('ignores a failure that arrives afterwards', async () => {
    const { result } = setup()
    await deliver()
    act(() => result.current.cancel())

    await calls[0]!.fail(new AxiosError('Network Error', 'ERR_NETWORK'))

    expect(result.current.error).toBeNull()
  })

  it('forgets the last failure', async () => {
    const { result } = setup()
    await deliver()
    await calls[0]!.fail(new AxiosError('Network Error', 'ERR_NETWORK'))

    act(() => result.current.cancel())

    expect(result.current.error).toBeNull()
  })

  it('allows a new recording straight away', async () => {
    const { result } = setup()
    await deliver()
    act(() => result.current.cancel())

    await act(async () => result.current.start())

    expect(rec.start).toHaveBeenCalledTimes(1)
  })

  it('is harmless when nothing is going on', () => {
    const { result } = setup()

    expect(() => act(() => result.current.cancel())).not.toThrow()
    expect(result.current.status).toBe('idle')
  })

  it('does not let the text of a cancelled recording land in the answer box of the next', async () => {
    const { result, onText } = setup()
    await deliver()
    act(() => result.current.cancel())
    await deliver()

    await calls[0]!.ok(transcript({ text: 'Old answer.' }))
    expect(result.current.status).toBe('transcribing') // the new one is still being worked on
    await act(async () => result.current.start())
    expect(rec.start).not.toHaveBeenCalled()
    await calls[1]!.ok(transcript({ text: 'New answer.' }))

    expect(onText.mock.calls).toEqual([['New answer.', null]])
    expect(result.current.status).toBe('idle')
  })

  it('does not let a late failure of the old recording disturb the new one', async () => {
    const { result } = setup()
    await deliver()
    act(() => result.current.cancel())
    await deliver()

    await calls[0]!.fail(new AxiosError('Network Error', 'ERR_NETWORK'))

    expect(result.current.status).toBe('transcribing')
    expect(result.current.error).toBeNull()
  })
})

describe('leaving', () => {
  it('stops the request, the recorder and the late text when the screen goes', async () => {
    const { unmount, onText } = setup()
    await deliver()
    rec.cancel.mockClear()

    unmount()
    await calls[0]!.ok()

    expect(calls[0]!.signal!.aborted).toBe(true)
    expect(rec.cancel).toHaveBeenCalled()
    expect(onText).not.toHaveBeenCalled()
  })

  it('does the same when the interview changes', async () => {
    const hook = setup()
    await deliver()
    await calls[0]!.ok()
    expect(hook.result.current.remaining).not.toBeNull()
    await deliver()
    hook.onText.mockClear()
    rec.cancel.mockClear()

    hook.rerender({ sessionId: 'another-interview', onText: hook.onText })
    await calls[1]!.ok()

    expect(calls[1]!.signal!.aborted).toBe(true)
    expect(rec.cancel).toHaveBeenCalled()
    expect(hook.onText).not.toHaveBeenCalled()
    expect(hook.result.current.status).toBe('idle')
    expect(hook.result.current.remaining).toBeNull()
  })

  it('does not report a failure that arrives after the screen has gone', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { unmount } = setup()
    await deliver()

    unmount()
    await calls[0]!.fail(new AxiosError('Network Error', 'ERR_NETWORK'))

    expect(errors).not.toHaveBeenCalled()
  })
})

// ── Privacy ───────────────────────────────────────────────────────────────────

describe('privacy', () => {
  it('keeps no copy of the audio or the words after the call', async () => {
    const { result } = setup()
    await deliver()
    await calls[0]!.ok()

    const values = Object.values(result.current)
    expect(values.some((value) => value instanceof Blob)).toBe(false)
    expect(JSON.stringify(result.current)).not.toContain('checking the logs')
  })

  it('writes nothing to the console or to storage', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => {}),
    )
    setup()

    await deliver()
    await calls[0]!.ok()
    await deliver()
    await calls[1]!.fail(new AxiosError('Network Error', 'ERR_NETWORK'))

    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
    expect(localStorage.length).toBe(0)
  })
})

// ── The sound, and hands-free mode ────────────────────────────────────────────

describe('the sound of the recording', () => {
  const mic = {} as MediaStream

  it('measures the microphone the recorder is using', () => {
    rec.stream = mic
    setup()
    expect(al.stream).toBe(mic)
  })

  it('measures nothing when the recorder has no microphone', () => {
    setup()
    expect(al.stream).toBeNull()
  })

  it('passes the detector settings on, and none when there are none', () => {
    setup({ detector: { silenceMs: 500 } })
    expect(al.options!.detector).toEqual({ silenceMs: 500 })
    setup()
    expect(al.options!.detector).toBeUndefined()
  })

  it('shows what was measured', () => {
    al.level = { ...QUIET, phase: 'speaking', speaking: true, heardSpeech: true, meter: 0.7 }
    const { result } = setup()
    expect(result.current.level).toBe(al.level)
  })
})

describe('autoStop: will a pause end the recording?', () => {
  it.each([
    [true, 'recording', true, true],
    [false, 'recording', true, false],
    [true, 'idle', true, false],
    [true, 'requesting', true, false],
    [true, 'recording', false, false],
    [false, 'recording', false, false],
  ] as const)(
    'with hands-free %s, the recorder %s and measuring possible %s it is %s',
    (handsFree, status, available, expected) => {
      rec.status = status
      al.level = { ...QUIET, available }
      const { result } = setup({ handsFree })
      expect(result.current.autoStop).toBe(expected)
    },
  )

  it('is false while the words are being fetched', async () => {
    const { result } = setup({ handsFree: true })
    await deliver()
    expect(result.current.status).toBe('transcribing')
    expect(result.current.autoStop).toBe(false)
  })

  it('is off unless hands-free is asked for', () => {
    rec.status = 'recording'
    const { result } = setup()
    expect(result.current.autoStop).toBe(false)
  })
})

describe('hands-free: a pause ends the answer', () => {
  it('stops the recording when the candidate has paused', () => {
    setup({ handsFree: true })
    act(() => al.options!.onFinished!('silence'))
    expect(rec.stop).toHaveBeenCalledTimes(1)
    expect(rec.cancel).not.toHaveBeenCalled()
  })

  it('shows no error for a pause, and sends nothing itself (the recorder delivers the recording)', () => {
    const { result } = setup({ handsFree: true })
    act(() => al.options!.onFinished!('silence'))
    expect(result.current.error).toBeNull()
    expect(transcribeAnswer).not.toHaveBeenCalled()
  })

  it('does nothing about a pause when it is not hands-free', () => {
    const { result } = setup()
    act(() => al.options!.onFinished!('silence'))
    expect(rec.stop).not.toHaveBeenCalled()
    expect(rec.cancel).not.toHaveBeenCalled()
    expect(result.current.error).toBeNull()
  })
})

describe('hands-free: nobody speaks', () => {
  it('throws the recording away, says so, and sends nothing', () => {
    const { result, onText } = setup({ handsFree: true })
    act(() => al.options!.onFinished!('no_speech'))

    expect(rec.cancel).toHaveBeenCalledTimes(1)
    expect(rec.stop).not.toHaveBeenCalled()
    expect(result.current.error).toMatch(/did not hear anything/)
    expect(result.current.error).toMatch(/nothing was sent/)
    expect(result.current.error).toMatch(/Click the microphone to try again, or type your answer/)
    expect(transcribeAnswer).not.toHaveBeenCalled()
    expect(onText).not.toHaveBeenCalled()
  })

  it('does not open the microphone again by itself', () => {
    setup({ handsFree: true })
    act(() => al.options!.onFinished!('no_speech'))
    expect(rec.start).not.toHaveBeenCalled()
  })

  it('does nothing about it when it is not hands-free: the candidate may be thinking', () => {
    const { result } = setup()
    act(() => al.options!.onFinished!('no_speech'))
    expect(rec.cancel).not.toHaveBeenCalled()
    expect(rec.stop).not.toHaveBeenCalled()
    expect(result.current.error).toBeNull()
  })

  it('goes away when the candidate starts again', async () => {
    const { result } = setup({ handsFree: true })
    act(() => al.options!.onFinished!('no_speech'))
    expect(result.current.error).not.toBeNull()
    await act(async () => result.current.start())
    expect(result.current.error).toBeNull()
  })

  it('goes away when it is dismissed', () => {
    const { result } = setup({ handsFree: true })
    act(() => al.options!.onFinished!('no_speech'))
    act(() => result.current.clearError())
    expect(result.current.error).toBeNull()
  })

  it('goes away on cancel()', () => {
    const { result } = setup({ handsFree: true })
    act(() => al.options!.onFinished!('no_speech'))
    act(() => result.current.cancel())
    expect(result.current.error).toBeNull()
  })
})

describe('hands-free can be switched on or off during a recording', () => {
  it('uses the setting at the moment the pause is found, not at the start', () => {
    const hook = setup()
    const onFinished = al.options!.onFinished!
    hook.rerender({ sessionId: SESSION, maxSeconds: 120, onText: hook.onText, handsFree: true })
    act(() => onFinished('silence'))
    expect(rec.stop).toHaveBeenCalledTimes(1)
  })

  it('and stops acting once it is switched off', () => {
    const hook = setup({ handsFree: true })
    const onFinished = al.options!.onFinished!
    hook.rerender({ sessionId: SESSION, maxSeconds: 120, onText: hook.onText, handsFree: false })
    act(() => onFinished('silence'))
    act(() => onFinished('no_speech'))
    expect(rec.stop).not.toHaveBeenCalled()
    expect(rec.cancel).not.toHaveBeenCalled()
  })
})