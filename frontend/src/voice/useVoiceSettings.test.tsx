// @vitest-environment jsdom
import { StrictMode, type ReactNode } from 'react'
import { act, renderHook } from '@testing-library/react'
import {
  AxiosError,
  AxiosHeaders,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { candidateAPI, type VoiceConfig, type VoiceConsent } from '../services/api'
import {
  HANDS_FREE_KEY,
  READ_ALOUD_KEY,
  normalizeConsent,
  normalizeVoiceConfig,
  useVoiceSettings,
} from './useVoiceSettings'

const VERSION = '2026-12-v1'
const AGREED: VoiceConsent = {
  given: true,
  version: VERSION,
  accepted_at: '2026-12-17T09:30:15Z',
  outdated: false,
}
const NOT_AGREED: VoiceConsent = { given: false, version: VERSION, accepted_at: null, outdated: false }

// A candidate who has agreed, so that the older tests below see the microphone as usable.
const CONFIG: VoiceConfig = {
  enabled: true,
  tts_provider: 'browser',
  max_recording_seconds: 120,
  consent: AGREED,
}
const NO_CONSENT: VoiceConfig = { ...CONFIG, consent: NOT_AGREED }

const ok = (data: unknown) => ({ data }) as AxiosResponse

/** What axios throws when the server answers with an error body shaped like the voice ones. */
function refused(status: number, code: string) {
  const config = { headers: new AxiosHeaders() } as InternalAxiosRequestConfig
  return new AxiosError('Request failed', 'ERR_BAD_REQUEST', config, null, {
    status,
    statusText: '',
    data: { detail: { code, message: 'No.' } },
    headers: {},
    config,
  })
}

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

  it('keeps the agreement the server reported', () => {
    expect(normalizeVoiceConfig(NO_CONSENT)?.consent).toEqual(NOT_AGREED)
    expect(normalizeVoiceConfig(CONFIG)?.consent).toEqual(AGREED)
  })

  it('ignores fields it does not know', () => {
    expect(normalizeVoiceConfig({ ...CONFIG, extra: 1 })).toEqual(CONFIG)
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
    ['a missing enabled', { ...CONFIG, enabled: undefined }],
    ['enabled as text', { ...CONFIG, enabled: 'true' }],
    ['enabled as a number', { ...CONFIG, enabled: 1 }],
    ['a missing length', { ...CONFIG, max_recording_seconds: undefined }],
    ['a length as text', { ...CONFIG, max_recording_seconds: '120' }],
    ['a negative length', { ...CONFIG, max_recording_seconds: -1 }],
    ['an infinite length', { ...CONFIG, max_recording_seconds: Infinity }],
    ['a length that is not a number', { ...CONFIG, max_recording_seconds: NaN }],
    ['a missing agreement', { ...CONFIG, consent: undefined }],
    ['an agreement of null', { ...CONFIG, consent: null }],
    ['an agreement as text', { ...CONFIG, consent: 'given' }],
    ['an agreement that is a list', { ...CONFIG, consent: [AGREED] }],
    ['an agreement with no yes or no', { ...CONFIG, consent: { ...AGREED, given: 'yes' } }],
    ['an agreement with no wording', { ...CONFIG, consent: { ...AGREED, version: undefined } }],
    ['an agreement with an empty wording', { ...CONFIG, consent: { ...AGREED, version: '' } }],
    ['an agreement with a blank wording', { ...CONFIG, consent: { ...AGREED, version: '  ' } }],
    ['an agreement with a number as the wording', { ...CONFIG, consent: { ...AGREED, version: 1 } }],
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
      ...CONFIG,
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
// ── The agreement ─────────────────────────────────────────────────────────────

describe('normalizeConsent', () => {
  it('accepts what the server sends', () => {
    expect(normalizeConsent(AGREED)).toEqual(AGREED)
    expect(normalizeConsent(NOT_AGREED)).toEqual(NOT_AGREED)
  })

  it('reads the time of the agreement, or null', () => {
    expect(normalizeConsent(AGREED)?.accepted_at).toBe('2026-12-17T09:30:15Z')
    expect(normalizeConsent({ ...AGREED, accepted_at: null })?.accepted_at).toBeNull()
    for (const accepted_at of [undefined, 5, true, {}]) {
      expect(normalizeConsent({ ...AGREED, accepted_at })?.accepted_at).toBeNull()
    }
  })

  it('counts an old wording only when the server says outdated is true', () => {
    expect(normalizeConsent({ ...NOT_AGREED, outdated: true })?.outdated).toBe(true)
    for (const outdated of [undefined, false, 'true', 1, null]) {
      expect(normalizeConsent({ ...NOT_AGREED, outdated })?.outdated).toBe(false)
    }
  })

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['text', 'given'],
    ['a list', [AGREED]],
    ['a yes or no as text', { ...AGREED, given: 'true' }],
    ['a yes or no as a number', { ...AGREED, given: 1 }],
    ['no wording', { given: true }],
    ['an empty wording', { ...AGREED, version: '' }],
    ['a wording of spaces', { ...AGREED, version: '   ' }],
    ['a wording that is a number', { ...AGREED, version: 20261217 }],
  ])('rejects %s', (_name, data) => {
    expect(normalizeConsent(data)).toBeNull()
  })
})

describe('useVoiceSettings: what the agreement allows', () => {
  it('is not given, and nothing may record, before the server has answered', () => {
    ask(() => new Promise(() => {}))

    const { result } = renderHook(() => useVoiceSettings())

    expect(result.current).toMatchObject({
      consentGiven: false,
      consentOutdated: false,
      consentVersion: '',
      consentBusy: false,
      canRecord: false,
    })
  })

  it('shows the microphone but does not let it record until the candidate agrees', async () => {
    const { result } = await open(NO_CONSENT)

    expect(result.current).toMatchObject({
      micAvailable: true,
      consentGiven: false,
      consentVersion: VERSION,
      canRecord: false,
    })
  })

  it('lets the microphone record once the candidate has agreed', async () => {
    const { result } = await open(CONFIG)

    expect(result.current).toMatchObject({ micAvailable: true, consentGiven: true, canRecord: true })
  })

  it('passes on that the agreement is for an older wording', async () => {
    const { result } = await open({
      ...CONFIG,
      consent: { ...NOT_AGREED, outdated: true, accepted_at: '2026-01-01T00:00:00Z' },
    })

    expect(result.current).toMatchObject({
      consentGiven: false,
      consentOutdated: true,
      canRecord: false,
    })
  })

  it('does not let the microphone record when the server has voice off, even if agreed', async () => {
    const { result } = await open({ ...CONFIG, enabled: false })

    expect(result.current).toMatchObject({ consentGiven: true, micAvailable: false, canRecord: false })
  })

  it('does not let the microphone record when speech to text is off (0 s), even if agreed', async () => {
    const { result } = await open({ ...CONFIG, max_recording_seconds: 0 })

    expect(result.current).toMatchObject({ consentGiven: true, micAvailable: false, canRecord: false })
  })

  it('is not given when the server could not be asked', async () => {
    ask(async () => {
      throw new Error('down')
    })
    const { result } = renderHook(() => useVoiceSettings())
    await settle()

    expect(result.current).toMatchObject({ consentGiven: false, consentVersion: '', canRecord: false })
  })

  it('does not need the agreement to read questions aloud', async () => {
    localStorage.setItem(READ_ALOUD_KEY, '1')

    const { result } = await open(NO_CONSENT)

    expect(result.current.enabled).toBe(true)
    expect(result.current.readAloud).toBe(true)
  })

  it('keeps hands-free off until the candidate agrees, and remembers the choice', async () => {
    localStorage.setItem(HANDS_FREE_KEY, '1')

    const { result } = await open(NO_CONSENT)

    expect(result.current.handsFree).toBe(false)
    expect(localStorage.getItem(HANDS_FREE_KEY)).toBe('1')
  })

  it('keeps hands-free off when it is switched on without the agreement', async () => {
    const { result } = await open(NO_CONSENT)

    act(() => result.current.setHandsFree(true))

    expect(result.current.handsFree).toBe(false)
    expect(localStorage.getItem(HANDS_FREE_KEY)).toBe('1')
  })

  it('turns hands-free on after the agreement, if it was chosen before', async () => {
    localStorage.setItem(HANDS_FREE_KEY, '1')
    const { result } = await open(NO_CONSENT)
    vi.spyOn(candidateAPI, 'giveVoiceConsent').mockResolvedValue(ok(AGREED))

    await act(async () => {
      await result.current.giveConsent()
    })

    expect(result.current.handsFree).toBe(true)
  })

  it('does not change what was stored when the agreement changes', async () => {
    const { result } = await open(NO_CONSENT)
    vi.spyOn(candidateAPI, 'giveVoiceConsent').mockResolvedValue(ok(AGREED))

    await act(async () => {
      await result.current.giveConsent()
    })

    expect(localStorage.length).toBe(0)
  })
})

describe('useVoiceSettings: agreeing', () => {
  function give(answer: () => Promise<AxiosResponse> = async () => ok(AGREED)) {
    return vi.spyOn(candidateAPI, 'giveVoiceConsent').mockImplementation(answer)
  }

  it('sends the wording the candidate was shown, and only that', async () => {
    const { result } = await open({ ...NO_CONSENT, consent: { ...NOT_AGREED, version: '2027-03-v2' } })
    const spy = give()

    await act(async () => {
      await result.current.giveConsent()
    })

    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy).toHaveBeenCalledWith('2027-03-v2')
  })

  it('says given, and lets the microphone record, when the server records it', async () => {
    const { result } = await open(NO_CONSENT)
    give()

    let outcome: unknown
    await act(async () => {
      outcome = await result.current.giveConsent()
    })

    expect(outcome).toBe('given')
    expect(result.current).toMatchObject({ consentGiven: true, canRecord: true, consentOutdated: false })
  })

  it('does not ask the server for the settings again', async () => {
    const { result, spy } = await open(NO_CONSENT)
    give()

    await act(async () => {
      await result.current.giveConsent()
    })

    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('leaves the other settings as they were', async () => {
    const { result } = await open({ ...NO_CONSENT, tts_provider: 'orpheus', max_recording_seconds: 45 })
    give()

    await act(async () => {
      await result.current.giveConsent()
    })

    expect(result.current).toMatchObject({
      status: 'ready',
      enabled: true,
      ttsProvider: 'orpheus',
      maxRecordingSeconds: 45,
    })
  })

  it('is busy while the server thinks, and not before or after', async () => {
    const { result } = await open(NO_CONSENT)
    let answer: (response: AxiosResponse) => void = () => {}
    give(() => new Promise((resolve) => (answer = resolve)))
    expect(result.current.consentBusy).toBe(false)

    let done: Promise<unknown> = Promise.resolve()
    act(() => {
      done = result.current.giveConsent()
    })
    expect(result.current.consentBusy).toBe(true)

    await act(async () => {
      answer(ok(AGREED))
      await done
    })
    expect(result.current.consentBusy).toBe(false)
  })

  it('sends one request when it is asked twice at once, and both get the same answer', async () => {
    const { result } = await open(NO_CONSENT)
    const spy = give()

    let outcomes: unknown[] = []
    await act(async () => {
      outcomes = await Promise.all([result.current.giveConsent(), result.current.giveConsent()])
    })

    expect(spy).toHaveBeenCalledTimes(1)
    expect(outcomes).toEqual(['given', 'given'])
  })

  it('can be asked again after it has finished', async () => {
    const { result } = await open(NO_CONSENT)
    const spy = give(async () => {
      throw new Error('down')
    })

    await act(async () => {
      await result.current.giveConsent()
    })
    await act(async () => {
      await result.current.giveConsent()
    })

    expect(spy).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['no answer', () => Promise.reject(new Error('Network Error'))],
    ['a server error', () => Promise.reject(refused(500, 'internal'))],
    ['a refusal of the user', () => Promise.reject(refused(404, 'not_found'))],
    ['an answer that is not in shape', () => Promise.resolve(ok('yes'))],
    ['an answer that says no', () => Promise.resolve(ok(NOT_AGREED))],
  ])('says failed and records nothing after %s', async (_name, answer) => {
    const { result, spy } = await open(NO_CONSENT)
    give(answer)

    let outcome: unknown
    await act(async () => {
      outcome = await result.current.giveConsent()
    })

    expect(outcome).toBe('failed')
    expect(result.current).toMatchObject({ consentGiven: false, canRecord: false, consentBusy: false })
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('says failed without asking while the settings are not loaded', async () => {
    ask(() => new Promise(() => {}))
    const { result } = renderHook(() => useVoiceSettings())
    const spy = give()

    let outcome: unknown
    await act(async () => {
      outcome = await result.current.giveConsent()
    })

    expect(outcome).toBe('failed')
    expect(spy).not.toHaveBeenCalled()
    expect(result.current.consentBusy).toBe(false)
  })

  it('says failed without asking when the settings could not be loaded', async () => {
    ask(async () => {
      throw new Error('down')
    })
    const { result } = renderHook(() => useVoiceSettings())
    await settle()
    const spy = give()

    let outcome: unknown
    await act(async () => {
      outcome = await result.current.giveConsent()
    })

    expect(outcome).toBe('failed')
    expect(spy).not.toHaveBeenCalled()
  })

  describe('when the wording changed while the candidate was reading', () => {
    const NEWER: VoiceConfig = {
      ...NO_CONSENT,
      consent: { ...NOT_AGREED, version: '2027-01-v2' },
    }

    it('loads the new wording and says changed, so the candidate reads it again', async () => {
      const { result, spy } = await open(NO_CONSENT)
      give(() => Promise.reject(refused(409, 'consent_version_changed')))
      spy.mockImplementation(async () => ok(NEWER))

      let outcome: unknown
      await act(async () => {
        outcome = await result.current.giveConsent()
      })

      expect(outcome).toBe('changed')
      expect(spy).toHaveBeenCalledTimes(2)
      expect(result.current).toMatchObject({
        status: 'ready',
        consentGiven: false,
        consentVersion: '2027-01-v2',
        canRecord: false,
        consentBusy: false,
      })
    })

    it('then sends the new wording when the candidate agrees to it', async () => {
      const { result, spy } = await open(NO_CONSENT)
      const agree = give(() => Promise.reject(refused(409, 'consent_version_changed')))
      spy.mockImplementation(async () => ok(NEWER))
      await act(async () => {
        await result.current.giveConsent()
      })
      agree.mockImplementation(async () => ok({ ...AGREED, version: '2027-01-v2' }))

      let outcome: unknown
      await act(async () => {
        outcome = await result.current.giveConsent()
      })

      expect(outcome).toBe('given')
      expect(agree).toHaveBeenLastCalledWith('2027-01-v2')
      expect(result.current.canRecord).toBe(true)
    })

    it('says given when the new settings show that the candidate has agreed meanwhile', async () => {
      const { result, spy } = await open(NO_CONSENT)
      give(() => Promise.reject(refused(409, 'consent_version_changed')))
      spy.mockImplementation(async () => ok(CONFIG))

      let outcome: unknown
      await act(async () => {
        outcome = await result.current.giveConsent()
      })

      expect(outcome).toBe('given')
      expect(result.current.canRecord).toBe(true)
    })

    it('says failed, and keeps what it had, when the new settings cannot be loaded', async () => {
      const { result, spy } = await open(NO_CONSENT)
      give(() => Promise.reject(refused(409, 'consent_version_changed')))
      spy.mockImplementation(async () => {
        throw new Error('down')
      })

      let outcome: unknown
      await act(async () => {
        outcome = await result.current.giveConsent()
      })

      expect(outcome).toBe('failed')
      expect(result.current).toMatchObject({ status: 'ready', consentVersion: VERSION })
    })

    it('says failed when the new settings are not in shape', async () => {
      const { result, spy } = await open(NO_CONSENT)
      give(() => Promise.reject(refused(409, 'consent_version_changed')))
      spy.mockImplementation(async () => ok({ enabled: true }))

      let outcome: unknown
      await act(async () => {
        outcome = await result.current.giveConsent()
      })

      expect(outcome).toBe('failed')
      expect(result.current).toMatchObject({ status: 'ready', consentVersion: VERSION })
    })

    it('does not load the settings again for a 409 that is about something else', async () => {
      const { result, spy } = await open(NO_CONSENT)
      give(() => Promise.reject(refused(409, 'interview_complete')))

      let outcome: unknown
      await act(async () => {
        outcome = await result.current.giveConsent()
      })

      expect(outcome).toBe('failed')
      expect(spy).toHaveBeenCalledTimes(1)
    })
  })

  it('gives the same function on every render and after the state changes', async () => {
    const { result, rerender } = await open(NO_CONSENT)
    const first = result.current.giveConsent
    give()

    rerender()
    expect(result.current.giveConsent).toBe(first)

    await act(async () => {
      await result.current.giveConsent()
    })
    expect(result.current.giveConsent).toBe(first)
  })

  it('does not touch the screen when the answer arrives after it has gone', async () => {
    const { result, unmount } = await open(NO_CONSENT)
    let answer: (response: AxiosResponse) => void = () => {}
    give(() => new Promise((resolve) => (answer = resolve)))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})

    let done: Promise<unknown> = Promise.resolve()
    act(() => {
      done = result.current.giveConsent()
    })
    unmount()
    await act(async () => {
      answer(ok(AGREED))
      await done
    })

    expect(errors).not.toHaveBeenCalled()
  })

  it('writes nothing to the console', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => {}),
    )
    const { result } = await open(NO_CONSENT)
    give()

    await act(async () => {
      await result.current.giveConsent()
    })

    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
  })
})

describe('useVoiceSettings: withdrawing', () => {
  function withdraw(answer: () => Promise<AxiosResponse> = async () => ok(NOT_AGREED)) {
    return vi.spyOn(candidateAPI, 'withdrawVoiceConsent').mockImplementation(answer)
  }

  it('asks the server once, with nothing to send', async () => {
    const { result } = await open(CONFIG)
    const spy = withdraw()

    await act(async () => {
      await result.current.withdrawConsent()
    })

    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy).toHaveBeenCalledWith()
  })

  it('says true, and stops the microphone from recording, when the server takes it back', async () => {
    const { result } = await open(CONFIG)
    withdraw()

    let outcome: unknown
    await act(async () => {
      outcome = await result.current.withdrawConsent()
    })

    expect(outcome).toBe(true)
    expect(result.current).toMatchObject({
      consentGiven: false,
      canRecord: false,
      micAvailable: true,
      consentBusy: false,
    })
  })

  it('turns hands-free off, but remembers the choice for when the candidate agrees again', async () => {
    localStorage.setItem(HANDS_FREE_KEY, '1')
    const { result } = await open(CONFIG)
    expect(result.current.handsFree).toBe(true)
    withdraw()

    await act(async () => {
      await result.current.withdrawConsent()
    })

    expect(result.current.handsFree).toBe(false)
    expect(localStorage.getItem(HANDS_FREE_KEY)).toBe('1')
  })

  it('keeps reading aloud on, because that never needed the agreement', async () => {
    localStorage.setItem(READ_ALOUD_KEY, '1')
    const { result } = await open(CONFIG)
    withdraw()

    await act(async () => {
      await result.current.withdrawConsent()
    })

    expect(result.current.readAloud).toBe(true)
  })

  it('does not ask the server for the settings again', async () => {
    const { result, spy } = await open(CONFIG)
    withdraw()

    await act(async () => {
      await result.current.withdrawConsent()
    })

    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('is busy while the server thinks, and not before or after', async () => {
    const { result } = await open(CONFIG)
    let answer: (response: AxiosResponse) => void = () => {}
    withdraw(() => new Promise((resolve) => (answer = resolve)))

    let done: Promise<unknown> = Promise.resolve()
    act(() => {
      done = result.current.withdrawConsent()
    })
    expect(result.current.consentBusy).toBe(true)

    await act(async () => {
      answer(ok(NOT_AGREED))
      await done
    })
    expect(result.current.consentBusy).toBe(false)
  })

  it('sends one request when it is asked twice at once', async () => {
    const { result } = await open(CONFIG)
    const spy = withdraw()

    let outcomes: unknown[] = []
    await act(async () => {
      outcomes = await Promise.all([result.current.withdrawConsent(), result.current.withdrawConsent()])
    })

    expect(spy).toHaveBeenCalledTimes(1)
    expect(outcomes).toEqual([true, true])
  })

  it.each([
    ['no answer', () => Promise.reject(new Error('Network Error'))],
    ['a server error', () => Promise.reject(refused(500, 'internal'))],
  ])('says false and keeps the agreement after %s', async (_name, answer) => {
    const { result } = await open(CONFIG)
    withdraw(answer)

    let outcome: unknown
    await act(async () => {
      outcome = await result.current.withdrawConsent()
    })

    expect(outcome).toBe(false)
    expect(result.current).toMatchObject({ consentGiven: true, canRecord: true, consentBusy: false })
  })

  it('says false and keeps the agreement when the server answers that it is still given', async () => {
    const { result } = await open(CONFIG)
    withdraw(async () => ok(AGREED))

    let outcome: unknown
    await act(async () => {
      outcome = await result.current.withdrawConsent()
    })

    expect(outcome).toBe(false)
    expect(result.current.consentGiven).toBe(true)
  })

  it('counts an answer it cannot read as taken back, because the call itself worked', async () => {
    const { result } = await open(CONFIG)
    withdraw(async () => ok(null))

    let outcome: unknown
    await act(async () => {
      outcome = await result.current.withdrawConsent()
    })

    expect(outcome).toBe(true)
    expect(result.current).toMatchObject({ consentGiven: false, canRecord: false, consentVersion: VERSION })
  })

  it('takes the new wording from the server’s answer', async () => {
    const { result } = await open(CONFIG)
    withdraw(async () => ok({ ...NOT_AGREED, version: '2027-01-v2' }))

    await act(async () => {
      await result.current.withdrawConsent()
    })

    expect(result.current.consentVersion).toBe('2027-01-v2')
  })

  it('can agree again afterwards', async () => {
    const { result } = await open(CONFIG)
    withdraw()
    const agree = vi.spyOn(candidateAPI, 'giveVoiceConsent').mockResolvedValue(ok(AGREED))

    await act(async () => {
      await result.current.withdrawConsent()
    })
    expect(result.current.canRecord).toBe(false)
    await act(async () => {
      await result.current.giveConsent()
    })

    expect(agree).toHaveBeenCalledWith(VERSION)
    expect(result.current.canRecord).toBe(true)
  })

  it('gives the same function on every render and after the state changes', async () => {
    const { result, rerender } = await open(CONFIG)
    const first = result.current.withdrawConsent
    withdraw()

    rerender()
    expect(result.current.withdrawConsent).toBe(first)

    await act(async () => {
      await result.current.withdrawConsent()
    })
    expect(result.current.withdrawConsent).toBe(first)
  })

  it('does not touch the screen when the answer arrives after it has gone', async () => {
    const { result, unmount } = await open(CONFIG)
    let answer: (response: AxiosResponse) => void = () => {}
    withdraw(() => new Promise((resolve) => (answer = resolve)))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})

    let done: Promise<unknown> = Promise.resolve()
    act(() => {
      done = result.current.withdrawConsent()
    })
    unmount()
    await act(async () => {
      answer(ok(NOT_AGREED))
      await done
    })

    expect(errors).not.toHaveBeenCalled()
  })

  it('stores nothing in the browser', async () => {
    const { result } = await open(CONFIG)
    withdraw()

    await act(async () => {
      await result.current.withdrawConsent()
    })

    expect(localStorage.length).toBe(0)
  })
})

describe('useVoiceSettings: the server says the agreement is missing', () => {
  it('takes the agreement away, and with it the microphone and hands-free', async () => {
    localStorage.setItem(HANDS_FREE_KEY, '1')
    const { result } = await open(CONFIG)
    expect(result.current).toMatchObject({ consentGiven: true, canRecord: true, handsFree: true })

    act(() => result.current.markConsentMissing())

    expect(result.current).toMatchObject({
      consentGiven: false,
      canRecord: false,
      handsFree: false,
      micAvailable: true,
    })
  })

  it('keeps the wording, so the candidate can agree again', async () => {
    const { result } = await open(CONFIG)
    act(() => result.current.markConsentMissing())
    const agree = vi.spyOn(candidateAPI, 'giveVoiceConsent').mockResolvedValue(ok(AGREED))

    await act(async () => {
      await result.current.giveConsent()
    })

    expect(agree).toHaveBeenCalledWith(VERSION)
    expect(result.current.canRecord).toBe(true)
  })

  it('makes no call and stores nothing', async () => {
    const { result, spy } = await open(CONFIG)
    const give = vi.spyOn(candidateAPI, 'giveVoiceConsent')
    const withdraw = vi.spyOn(candidateAPI, 'withdrawVoiceConsent')

    act(() => result.current.markConsentMissing())

    expect(spy).toHaveBeenCalledTimes(1)
    expect(give).not.toHaveBeenCalled()
    expect(withdraw).not.toHaveBeenCalled()
    expect(localStorage.length).toBe(0)
  })

  it('leaves the other settings alone, and reading aloud on', async () => {
    localStorage.setItem(READ_ALOUD_KEY, '1')
    const { result } = await open({ ...CONFIG, tts_provider: 'orpheus', max_recording_seconds: 45 })

    act(() => result.current.markConsentMissing())

    expect(result.current).toMatchObject({
      status: 'ready',
      enabled: true,
      readAloud: true,
      ttsProvider: 'orpheus',
      maxRecordingSeconds: 45,
    })
  })

  it('changes nothing, and does not redraw the screen, when the agreement was not given anyway', async () => {
    const { result } = await open(NO_CONSENT)
    const before = result.current

    act(() => result.current.markConsentMissing())

    expect(result.current).toBe(before)
  })

  it('does nothing before the settings have arrived', () => {
    ask(() => new Promise(() => {}))
    const { result } = renderHook(() => useVoiceSettings())

    expect(() => act(() => result.current.markConsentMissing())).not.toThrow()
    expect(result.current.status).toBe('loading')
  })

  it('gives the same function on every render and after the state changes', async () => {
    const { result, rerender } = await open(CONFIG)
    const first = result.current.markConsentMissing

    rerender()
    expect(result.current.markConsentMissing).toBe(first)

    act(() => result.current.markConsentMissing())
    expect(result.current.markConsentMissing).toBe(first)
  })
})