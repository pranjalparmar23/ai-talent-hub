// @vitest-environment jsdom
import { StrictMode, type ReactNode } from 'react'
import { act, renderHook } from '@testing-library/react'
import type { AxiosResponse } from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { candidateAPI, type VoiceConfig } from '../services/api'
import {
  HANDS_FREE_KEY,
  READ_ALOUD_KEY,
  normalizeVoiceConfig,
  useVoiceSettings,
} from './useVoiceSettings'

const CONFIG: VoiceConfig = { enabled: true, tts_provider: 'browser', max_recording_seconds: 120 }

const ok = (data: unknown) => ({ data }) as AxiosResponse

/** Lets a promise that the hook is waiting on finish, and React show the result. */
async function settle() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

function ask(answer: () => Promise<AxiosResponse>) {
  return vi.spyOn(candidateAPI, 'getVoiceConfig').mockImplementation(answer)
}

async function open(answer: unknown = CONFIG) {
  const spy = ask(async () => ok(answer))
  const view = renderHook(() => useVoiceSettings())
  await settle()
  return { ...view, spy }
}

beforeEach(() => localStorage.clear())
afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
})

// ── The shape check ───────────────────────────────────────────────────────────

describe('normalizeVoiceConfig', () => {
  it('accepts what the server sends', () => {
    expect(normalizeVoiceConfig(CONFIG)).toEqual(CONFIG)
  })

  it('keeps orpheus and turns anything else into the browser voice', () => {
    expect(normalizeVoiceConfig({ ...CONFIG, tts_provider: 'orpheus' })?.tts_provider).toBe(
      'orpheus',
    )
    for (const tts_provider of ['polly', '', null, 7, undefined]) {
      expect(normalizeVoiceConfig({ ...CONFIG, tts_provider })?.tts_provider).toBe('browser')
    }
  })

  it('rounds a fractional length down', () => {
    expect(normalizeVoiceConfig({ ...CONFIG, max_recording_seconds: 90.9 })).toMatchObject({
      max_recording_seconds: 90,
    })
  })

  it('accepts 0 (speech to text is off)', () => {
    expect(normalizeVoiceConfig({ ...CONFIG, max_recording_seconds: 0 })).toMatchObject({
      max_recording_seconds: 0,
    })
  })

  it.each([
    ['a missing enabled', { tts_provider: 'browser', max_recording_seconds: 120 }],
    ['enabled as text', { ...CONFIG, enabled: 'true' }],
    ['enabled as a number', { ...CONFIG, enabled: 1 }],
    ['a missing length', { enabled: true, tts_provider: 'browser' }],
    ['a length as text', { ...CONFIG, max_recording_seconds: '120' }],
    ['a negative length', { ...CONFIG, max_recording_seconds: -1 }],
    ['an infinite length', { ...CONFIG, max_recording_seconds: Infinity }],
    ['a length that is not a number', { ...CONFIG, max_recording_seconds: NaN }],
    ['null', null],
    ['text', 'enabled'],
    ['a list', [CONFIG]],
    ['nothing', undefined],
  ])('rejects %s', (_name, data) => {
    expect(normalizeVoiceConfig(data)).toBeNull()
  })
})

// ── Asking the server ─────────────────────────────────────────────────────────

describe('useVoiceSettings: what the server allows', () => {
  it('starts as loading, with every control hidden', () => {
    ask(() => new Promise(() => {}))

    const { result } = renderHook(() => useVoiceSettings())

    expect(result.current).toMatchObject({
      status: 'loading',
      enabled: false,
      micAvailable: false,
      ttsProvider: 'browser',
      maxRecordingSeconds: 0,
      readAloud: false,
    })
  })

  it('asks the server once', async () => {
    const { spy } = await open()

    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('shows the microphone and the read-aloud controls when voice is on', async () => {
    const { result } = await open()

    expect(result.current).toMatchObject({
      status: 'ready',
      enabled: true,
      micAvailable: true,
      ttsProvider: 'browser',
      maxRecordingSeconds: 120,
    })
  })

  it('passes on the length and the voice that the server chose', async () => {
    const { result } = await open({
      enabled: true,
      tts_provider: 'orpheus',
      max_recording_seconds: 45,
    })

    expect(result.current.ttsProvider).toBe('orpheus')
    expect(result.current.maxRecordingSeconds).toBe(45)
  })

  it('hides everything when the server switched voice off', async () => {
    const { result } = await open({ ...CONFIG, enabled: false })

    expect(result.current).toMatchObject({
      status: 'ready',
      enabled: false,
      micAvailable: false,
    })
  })

  it('hides the microphone, but not reading aloud, when speech to text is off (0 s)', async () => {
    const { result } = await open({ ...CONFIG, max_recording_seconds: 0 })

    expect(result.current.enabled).toBe(true)
    expect(result.current.micAvailable).toBe(false)
    expect(result.current.maxRecordingSeconds).toBe(0)
  })

  it('is unavailable, with everything hidden, when the call fails', async () => {
    ask(async () => {
      throw new Error('Network Error')
    })
    const { result } = renderHook(() => useVoiceSettings())
    await settle()

    expect(result.current).toMatchObject({
      status: 'unavailable',
      enabled: false,
      micAvailable: false,
    })
  })

  it.each([null, 'ok', { enabled: 'yes' }, []])(
    'is unavailable for an answer of %p',
    async (answer) => {
      const { result } = await open(answer)

      expect(result.current.status).toBe('unavailable')
      expect(result.current.micAvailable).toBe(false)
    },
  )

  it('ignores an answer that arrives after the screen has gone', async () => {
    let arrive: (response: AxiosResponse) => void = () => {}
    ask(() => new Promise((resolve) => (arrive = resolve)))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { result, unmount } = renderHook(() => useVoiceSettings())

    unmount()
    await act(async () => arrive(ok(CONFIG)))

    expect(result.current.status).toBe('loading')
    expect(errors).not.toHaveBeenCalled()
  })

  it('ignores a failure that arrives after the screen has gone', async () => {
    let fail: (error: Error) => void = () => {}
    ask(() => new Promise((_resolve, reject) => (fail = reject)))
    const { result, unmount } = renderHook(() => useVoiceSettings())

    unmount()
    await act(async () => fail(new Error('late')))

    expect(result.current.status).toBe('loading')
  })

  it('uses the answer of the screen that is open, not an older, slower one', async () => {
    const answers: Array<(response: AxiosResponse) => void> = []
    ask(() => new Promise((resolve) => answers.push(resolve)))
    const wrapper = ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode>

    const { result } = renderHook(() => useVoiceSettings(), { wrapper })
    expect(answers).toHaveLength(2) // strict mode: the first effect was thrown away

    const newer = { ...CONFIG, max_recording_seconds: 30 }
    await act(async () => answers[1]!(ok(newer)))
    await act(async () => answers[0]!(ok({ ...CONFIG, max_recording_seconds: 99 })))

    expect(result.current.maxRecordingSeconds).toBe(30)
  })

  it('works in React strict mode, which mounts twice in development', async () => {
    const spy = ask(async () => ok(CONFIG))
    const wrapper = ({ children }: { children: ReactNode }) => <StrictMode>{children}</StrictMode>

    const { result } = renderHook(() => useVoiceSettings(), { wrapper })
    await settle()

    expect(result.current.status).toBe('ready')
    expect(spy.mock.calls.length).toBeLessThanOrEqual(2)
  })
})

// ── The choice ────────────────────────────────────────────────────────────────

describe('useVoiceSettings: read questions aloud', () => {
  it('is off until the candidate switches it on', async () => {
    const { result } = await open()

    expect(result.current.readAloud).toBe(false)
  })

  it('switches on and off, and remembers it', async () => {
    const { result } = await open()

    act(() => result.current.setReadAloud(true))
    expect(result.current.readAloud).toBe(true)
    expect(localStorage.getItem(READ_ALOUD_KEY)).toBe('1')

    act(() => result.current.setReadAloud(false))
    expect(result.current.readAloud).toBe(false)
    expect(localStorage.getItem(READ_ALOUD_KEY)).toBe('0')
  })

  it('starts on when the candidate chose it last time', async () => {
    localStorage.setItem(READ_ALOUD_KEY, '1')

    const { result } = await open()

    expect(result.current.readAloud).toBe(true)
  })

  it.each(['0', '', 'true', 'yes', '2'])('starts off for a stored "%s"', async (stored) => {
    localStorage.setItem(READ_ALOUD_KEY, stored)

    const { result } = await open()

    expect(result.current.readAloud).toBe(false)
  })

  it('is not on before the server has answered, even if chosen', () => {
    localStorage.setItem(READ_ALOUD_KEY, '1')
    ask(() => new Promise(() => {}))

    const { result } = renderHook(() => useVoiceSettings())

    expect(result.current.readAloud).toBe(false)
  })

  it('is not on when the server switched voice off, but the choice is kept', async () => {
    localStorage.setItem(READ_ALOUD_KEY, '1')

    const { result } = await open({ ...CONFIG, enabled: false })

    expect(result.current.readAloud).toBe(false)
    expect(localStorage.getItem(READ_ALOUD_KEY)).toBe('1')
  })

  it('is not on when the server could not be asked', async () => {
    localStorage.setItem(READ_ALOUD_KEY, '1')
    ask(async () => {
      throw new Error('down')
    })

    const { result } = renderHook(() => useVoiceSettings())
    await settle()

    expect(result.current.readAloud).toBe(false)
  })

  it('keeps working when the browser has no usable storage', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked')
    })

    const { result } = await open()
    expect(result.current.readAloud).toBe(false)

    act(() => result.current.setReadAloud(true))
    expect(result.current.readAloud).toBe(true)
  })

  it('gives the same function on every render', async () => {
    const { result, rerender } = await open()
    const first = result.current.setReadAloud

    rerender()

    expect(result.current.setReadAloud).toBe(first)
  })

  it('stores nothing but the one yes/no', async () => {
    const { result } = await open()

    act(() => result.current.setReadAloud(true))

    expect(localStorage.length).toBe(1)
  })

  it('writes nothing to the console', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => {}),
    )

    const { result } = await open()
    act(() => result.current.setReadAloud(true))

    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
  })
})

describe('useVoiceSettings: hands-free answers', () => {
  it('uses its own key, which holds a yes or a no', () => {
    expect(HANDS_FREE_KEY).toBe('voice.handsFree')
    expect(HANDS_FREE_KEY).not.toBe(READ_ALOUD_KEY)
  })

  it('is off until the candidate switches it on', async () => {
    const { result } = await open()

    expect(result.current.handsFree).toBe(false)
  })

  it('switches on and off, and remembers it', async () => {
    const { result } = await open()

    act(() => result.current.setHandsFree(true))
    expect(result.current.handsFree).toBe(true)
    expect(localStorage.getItem(HANDS_FREE_KEY)).toBe('1')

    act(() => result.current.setHandsFree(false))
    expect(result.current.handsFree).toBe(false)
    expect(localStorage.getItem(HANDS_FREE_KEY)).toBe('0')
  })

  it('starts on when the candidate chose it last time', async () => {
    localStorage.setItem(HANDS_FREE_KEY, '1')

    const { result } = await open()

    expect(result.current.handsFree).toBe(true)
  })

  it.each(['0', '', 'true', 'yes', '2'])('starts off for a stored "%s"', async (stored) => {
    localStorage.setItem(HANDS_FREE_KEY, stored)

    const { result } = await open()

    expect(result.current.handsFree).toBe(false)
  })

  it('is independent of reading questions aloud', async () => {
    const { result } = await open()

    act(() => result.current.setHandsFree(true))
    expect(result.current.readAloud).toBe(false)
    expect(localStorage.getItem(READ_ALOUD_KEY)).toBeNull()

    act(() => result.current.setReadAloud(true))
    act(() => result.current.setHandsFree(false))
    expect(result.current.readAloud).toBe(true)
    expect(localStorage.getItem(READ_ALOUD_KEY)).toBe('1')
  })

  it('does not read the reading-aloud choice as its own', async () => {
    localStorage.setItem(READ_ALOUD_KEY, '1')

    const { result } = await open()

    expect(result.current.readAloud).toBe(true)
    expect(result.current.handsFree).toBe(false)
  })

  it('is not on before the server has answered, even if chosen', () => {
    localStorage.setItem(HANDS_FREE_KEY, '1')
    ask(() => new Promise(() => {}))

    const { result } = renderHook(() => useVoiceSettings())

    expect(result.current.handsFree).toBe(false)
  })

  it('is not on when the server switched voice off, but the choice is kept', async () => {
    localStorage.setItem(HANDS_FREE_KEY, '1')

    const { result } = await open({ ...CONFIG, enabled: false })

    expect(result.current.handsFree).toBe(false)
    expect(localStorage.getItem(HANDS_FREE_KEY)).toBe('1')
  })

  it('is not on when speech to text is off (0 s), because there is no microphone, but the choice is kept', async () => {
    localStorage.setItem(HANDS_FREE_KEY, '1')

    const { result } = await open({ ...CONFIG, max_recording_seconds: 0 })

    expect(result.current.micAvailable).toBe(false)
    expect(result.current.handsFree).toBe(false)
    expect(localStorage.getItem(HANDS_FREE_KEY)).toBe('1')
  })

  it('is not on when the server could not be asked', async () => {
    localStorage.setItem(HANDS_FREE_KEY, '1')
    ask(async () => {
      throw new Error('down')
    })

    const { result } = renderHook(() => useVoiceSettings())
    await settle()

    expect(result.current.handsFree).toBe(false)
  })

  it('keeps working when the browser has no usable storage', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked')
    })

    const { result } = await open()
    expect(result.current.handsFree).toBe(false)

    act(() => result.current.setHandsFree(true))
    expect(result.current.handsFree).toBe(true)
  })

  it('gives the same function on every render', async () => {
    const { result, rerender } = await open()
    const first = result.current.setHandsFree

    rerender()

    expect(result.current.setHandsFree).toBe(first)
    expect(result.current.setHandsFree).not.toBe(result.current.setReadAloud)
  })

  it('keeps the same function after the choice changes', async () => {
    const { result } = await open()
    const first = result.current.setHandsFree

    act(() => result.current.setHandsFree(true))

    expect(result.current.setHandsFree).toBe(first)
  })

  it('stores only the yes or no for each choice, and nothing before one is made', async () => {
    const { result } = await open()
    expect(localStorage.length).toBe(0)

    act(() => result.current.setHandsFree(true))
    expect(localStorage.length).toBe(1)

    act(() => result.current.setReadAloud(true))
    expect(localStorage.length).toBe(2)
  })

  it('writes nothing to the console', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => {}),
    )

    const { result } = await open()
    act(() => result.current.setHandsFree(true))

    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
  })
})