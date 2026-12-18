// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import {
  AxiosError,
  AxiosHeaders,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios'
import toast from 'react-hot-toast'
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  candidateAPI,
  type InterviewMessage,
  type InterviewRespondResponse,
  type InterviewSession,
  type VoiceConfig,
} from '../services/api'
import * as consentWords from '../voice/consentText'
import { CHANGED_NOTICE, FAILED_NOTICE, OUTDATED_NOTICE } from '../voice/consentText'
import { CHECK_SPOKEN, ENGLISH_ONLY } from '../voice/voiceMessages'
import type { UseSpeechOptions } from '../voice/useSpeech'
import type { UseVoiceAnswerOptions } from '../voice/useVoiceAnswer'
import { HANDS_FREE_KEY, READ_ALOUD_KEY } from '../voice/useVoiceSettings'
import InterviewChat from './InterviewChat'

// ── Stand-ins for the two voice hooks that need a browser's voice and microphone ──
// (each hook has its own tests; here only the screen's use of them is tried. The
// settings hook, the controls and the screen are real.)

const sp = vi.hoisted(() => ({
  options: undefined as UseSpeechOptions | undefined,
  supported: true,
  status: 'idle' as 'idle' | 'loading' | 'speaking',
  fellBackFrom: null as string | null,
  blocked: false,
  error: null as 'unsupported' | 'speech_failed' | null,
  speak: vi.fn<(request: unknown) => Promise<void>>(async () => {}),
  stop: vi.fn(),
}))

const av = vi.hoisted(() => ({
  options: undefined as UseVoiceAnswerOptions | undefined,
  status: 'idle' as 'idle' | 'requesting' | 'recording' | 'transcribing',
  error: null as string | null,
  start: vi.fn(async () => {}),
  stop: vi.fn(),
  cancel: vi.fn(),
  clearError: vi.fn(),
}))

vi.mock('../voice/useSpeech', () => ({
  useSpeech: (options: UseSpeechOptions) => {
    sp.options = options
    return {
      supported: sp.supported,
      status: sp.status,
      source: null,
      fellBackFrom: sp.fellBackFrom,
      blocked: sp.blocked,
      error: sp.error,
      speak: sp.speak,
      stop: sp.stop,
    }
  },
}))

vi.mock('../voice/useVoiceAnswer', () => ({
  useVoiceAnswer: (options: UseVoiceAnswerOptions) => {
    av.options = options
    return {
      supported: true,
      status: av.status,
      elapsedSeconds: 0,
      maxSeconds: options.maxSeconds ?? 120,
      level: {
        available: true,
        phase: 'idle',
        meter: 0,
        speaking: false,
        heardSpeech: false,
        outcome: null,
      },
      autoStop: false,
      error: av.error,
      remaining: null,
      start: av.start,
      stop: av.stop,
      cancel: av.cancel,
      clearError: av.clearError,
    }
  },
}))

vi.mock('react-hot-toast', () => ({ default: Object.assign(vi.fn(), { error: vi.fn() }) }))

// ── Helpers ───────────────────────────────────────────────────────────────────

// Opt in to the next router version's behaviour, which also keeps its warnings out of the test output.
const ROUTER_FUTURE = { v7_startTransition: true, v7_relativeSplatPath: true }

const SESSION = 's1'
const QUESTION_1 = 'Tell me about a time you fixed an outage.'
const QUESTION_2 = 'How did you find the cause?'

// A candidate who has agreed to be recorded (task 12), so the voice tests below see the
// microphone as usable. The screen's behaviour without the agreement is tested separately.
const ON: VoiceConfig = {
  enabled: true,
  tts_provider: 'browser',
  max_recording_seconds: 90,
  consent: { given: true, version: '2026-12-v1', accepted_at: '2026-12-17T09:30:15Z', outdated: false },
}

const interviewer = (content: string): InterviewMessage => ({ role: 'interviewer', content })
const candidate = (content: string): InterviewMessage => ({ role: 'candidate', content })

function session(change: Partial<InterviewSession> = {}): InterviewSession {
  return {
    session_id: SESSION,
    company: 'Amazon',
    role: 'Backend Engineer',
    messages: [interviewer(QUESTION_1)],
    question_number: 1,
    max_questions: 6,
    session_complete: false,
    feedback_ready: false,
    sources: [],
    notice: null,
    ...change,
  }
}

const ok = <T,>(data: T) => ({ data }) as AxiosResponse<T>
const reply = (change: Partial<InterviewRespondResponse> = {}) =>
  ok<InterviewRespondResponse>({
    question: QUESTION_2,
    session_complete: false,
    question_number: 2,
    max_questions: 6,
    ...change,
  })

type Setup = {
  config?: VoiceConfig | 'fails'
  session?: Partial<InterviewSession>
  remembered?: boolean
  /** Hands-free was switched on the last time. */
  handsFree?: boolean
  /** The settings answer only when the test calls `releaseConfig()`: slower than the interview. */
  holdConfig?: boolean
  /** A link to another interview is shown, to try leaving this one. */
  otherInterview?: boolean
}

let releaseConfig: () => void = () => {}

async function open({
  config = ON,
  session: change,
  remembered,
  handsFree,
  holdConfig = false,
  otherInterview = false,
}: Setup = {}) {
  if (remembered !== undefined) localStorage.setItem(READ_ALOUD_KEY, remembered ? '1' : '0')
  if (handsFree !== undefined) localStorage.setItem(HANDS_FREE_KEY, handsFree ? '1' : '0')
  const settingsAreSlow = holdConfig
    ? new Promise<void>((resolve) => (releaseConfig = resolve))
    : Promise.resolve()
  vi.spyOn(candidateAPI, 'getVoiceConfig').mockImplementation(async () => {
    await settingsAreSlow
    if (config === 'fails') throw new Error('down')
    return ok(config)
  })
  vi.spyOn(candidateAPI, 'getInterviewSession').mockResolvedValue(ok(session(change)))

  const view = render(
    <MemoryRouter initialEntries={[`/candidate/interview/${SESSION}`]} future={ROUTER_FUTURE}>
      {otherInterview && <Link to="/candidate/interview/s2">Other interview</Link>}
      <Routes>
        <Route path="/candidate/interview/:sessionId" element={<InterviewChat />} />
        <Route path="/candidate/interview" element={<p>Interview setup page</p>} />
        <Route path="/candidate/interview/:sessionId/feedback" element={<p>Feedback page</p>} />
        <Route path="/candidate" element={<p>Dashboard page</p>} />
      </Routes>
    </MemoryRouter>,
  )
  await screen.findByText('Backend Engineer · Amazon')
  // The settings arrive after the interview; wait until they have been asked and shown.
  await waitFor(() => expect(candidateAPI.getVoiceConfig).toHaveBeenCalled())
  await act(async () => {})
  return view
}

const box = () => screen.getByPlaceholderText(/Type your answer/) as HTMLTextAreaElement
const send = () => screen.getByRole('button', { name: 'Send answer' }) as HTMLButtonElement
const type = (text: string) => fireEvent.change(box(), { target: { value: text } })
const switchControl = () => screen.queryByRole('switch', { name: 'Read questions aloud' })
const mic = () => screen.queryByRole('button', { name: 'Record your answer' }) as HTMLButtonElement | null
const listenButtons = () => screen.queryAllByRole('button', { name: /Listen to this question|Stop reading/ })

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  sp.options = undefined
  sp.supported = true
  sp.status = 'idle'
  sp.fellBackFrom = null
  sp.blocked = false
  sp.error = null
  av.options = undefined
  av.status = 'idle'
  av.error = null
  for (const fn of [sp.speak, sp.stop, av.start, av.stop, av.cancel, av.clearError]) fn.mockClear()
  sp.speak.mockImplementation(async () => {})
  vi.mocked(toast).mockClear()
  vi.mocked(toast.error).mockClear()
  localStorage.clear()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  localStorage.clear()
})

// ── The screen without voice: what it did before, still does ──────────────────

describe('typing an answer', () => {
  it('shows the interview and the first question', async () => {
    await open({ config: 'fails' })

    expect(screen.getByText('Backend Engineer · Amazon')).toBeTruthy()
    expect(screen.getByText('Question 1 of 6')).toBeTruthy()
    expect(screen.getByText(QUESTION_1)).toBeTruthy()
  })

  it('sends the typed answer and shows the next question', async () => {
    const respond = vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    await open({ config: 'fails' })

    type('  I rolled back the deploy.  ')
    fireEvent.click(send())

    expect(await screen.findByText(QUESTION_2)).toBeTruthy()
    expect(respond).toHaveBeenCalledWith(SESSION, 'I rolled back the deploy.', [])
    expect(screen.getByText('I rolled back the deploy.')).toBeTruthy()
    expect(box().value).toBe('')
  })

  it('sends on Enter, but not on Shift+Enter', async () => {
    const respond = vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    await open({ config: 'fails' })
    type('My answer')

    fireEvent.keyDown(box(), { key: 'Enter', shiftKey: true })
    expect(respond).not.toHaveBeenCalled()

    fireEvent.keyDown(box(), { key: 'Enter' })
    await screen.findByText(QUESTION_2)
    expect(respond).toHaveBeenCalledTimes(1)
  })

  it('gives the answer back when sending fails', async () => {
    vi.spyOn(candidateAPI, 'respondToInterview').mockRejectedValue(new Error('down'))
    await open({ config: 'fails' })

    type('My answer')
    fireEvent.click(send())

    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(box().value).toBe('My answer')
    expect(screen.queryByText('My answer', { selector: 'p' })).toBeNull()
  })

  it('does not send an empty answer', async () => {
    const respond = vi.spyOn(candidateAPI, 'respondToInterview')
    await open({ config: 'fails' })

    type('   ')

    expect(send().disabled).toBe(true)
    expect(respond).not.toHaveBeenCalled()
  })

  it('offers the feedback when the interview is complete', async () => {
    await open({
      config: 'fails',
      session: { session_complete: true, messages: [interviewer(QUESTION_1), candidate('A'), interviewer('Thanks.')] },
    })

    expect(screen.getByText(/last question/)).toBeTruthy()
    expect(screen.queryByPlaceholderText(/Type your answer/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /See my feedback/ }))
    expect(await screen.findByText('Feedback page')).toBeTruthy()
  })

  it('goes back to the setup page when the interview cannot be loaded', async () => {
    vi.spyOn(candidateAPI, 'getVoiceConfig').mockRejectedValue(new Error('down'))
    vi.spyOn(candidateAPI, 'getInterviewSession').mockRejectedValue(new Error('gone'))

    render(
      <MemoryRouter initialEntries={[`/candidate/interview/${SESSION}`]} future={ROUTER_FUTURE}>
        <Routes>
          <Route path="/candidate/interview/:sessionId" element={<InterviewChat />} />
          <Route path="/candidate/interview" element={<p>Interview setup page</p>} />
        </Routes>
      </MemoryRouter>,
    )

    expect(await screen.findByText('Interview setup page')).toBeTruthy()
    expect(toast.error).toHaveBeenCalled()
  })
})

// ── When voice is not available ───────────────────────────────────────────────

describe('voice hidden', () => {
  it('shows no voice control when the settings cannot be loaded', async () => {
    await open({ config: 'fails' })

    expect(mic()).toBeNull()
    expect(switchControl()).toBeNull()
    expect(listenButtons()).toHaveLength(0)
    expect(box().disabled).toBe(false)
  })

  it('shows no voice control when the server switched voice off', async () => {
    await open({ config: { ...ON, enabled: false } })

    expect(mic()).toBeNull()
    expect(switchControl()).toBeNull()
    expect(listenButtons()).toHaveLength(0)
  })

  it('shows reading aloud but no microphone when speech to text is off (0 s)', async () => {
    await open({ config: { ...ON, max_recording_seconds: 0 } })

    expect(mic()).toBeNull()
    expect(switchControl()).toBeTruthy()
    expect(listenButtons()).toHaveLength(1)
  })

  it('shows the microphone but not reading aloud when this browser cannot speak', async () => {
    sp.supported = false

    await open()

    expect(mic()).toBeTruthy()
    expect(switchControl()).toBeNull()
    expect(listenButtons()).toHaveLength(0)
  })

  it('shows no voice control once the interview is complete', async () => {
    await open({
      session: { session_complete: true, messages: [interviewer(QUESTION_1), candidate('A'), interviewer('Thanks.')] },
    })

    expect(mic()).toBeNull()
    expect(switchControl()).toBeNull()
  })
})

// ── What the settings decide ──────────────────────────────────────────────────

describe('voice shown', () => {
  it('shows the microphone, the switch (off) and a Listen button on each question', async () => {
    await open({
      session: { messages: [interviewer(QUESTION_1), candidate('A'), interviewer(QUESTION_2)] },
    })

    expect(mic()).toBeTruthy()
    expect(switchControl()!.getAttribute('aria-checked')).toBe('false')
    expect(listenButtons()).toHaveLength(2) // the candidate's own answer has none
  })

  it('gives the server voice setting to the speaker', async () => {
    await open({ config: { ...ON, tts_provider: 'orpheus' } })

    expect(sp.options?.provider).toBe('orpheus')
  })

  it('uses the browser voice until the server says otherwise', async () => {
    await open({ config: 'fails' })

    expect(sp.options?.provider).toBe('browser')
  })

  it('gives the longest answer to the microphone, and switches it on', async () => {
    await open({ config: { ...ON, max_recording_seconds: 90 } })

    expect(av.options).toMatchObject({ sessionId: SESSION, maxSeconds: 90, enabled: true })
  })

  it('keeps the microphone switched off while it is not offered', async () => {
    await open({ config: { ...ON, max_recording_seconds: 0 } })

    expect(av.options?.enabled).toBe(false)
  })
})

// ── Reading a question again ──────────────────────────────────────────────────

describe('Listen', () => {
  it('reads that question when clicked, from the question list, with a key for the cache', async () => {
    await open({
      session: { messages: [interviewer(QUESTION_1), candidate('A'), interviewer(QUESTION_2)] },
    })

    fireEvent.click(listenButtons()[0]!)

    expect(sp.speak).toHaveBeenCalledTimes(1)
    expect(sp.speak.mock.calls[0]![0]).toMatchObject({ text: QUESTION_1, key: `${SESSION}:0` })
  })

  it('reads the second question with its own position', async () => {
    await open({
      session: { messages: [interviewer(QUESTION_1), candidate('A'), interviewer(QUESTION_2)] },
    })

    fireEvent.click(listenButtons()[1]!)

    expect(sp.speak.mock.calls[0]![0]).toMatchObject({ text: QUESTION_2, key: `${SESSION}:2` })
  })

  it('asks the server for no clip when the browser voice is used', async () => {
    await open()

    fireEvent.click(listenButtons()[0]!)

    expect((sp.speak.mock.calls[0]![0] as { fetchClip?: unknown }).fetchClip).toBeUndefined()
  })

  it('gets the clip from the server by position when the server makes the voice', async () => {
    const clip = new Blob(['RIFF'])
    const speakQuestion = vi.spyOn(candidateAPI, 'speakQuestion').mockResolvedValue(ok(clip))
    await open({ config: { ...ON, tts_provider: 'orpheus' } })
    fireEvent.click(listenButtons()[0]!)
    const request = sp.speak.mock.calls[0]![0] as { fetchClip: (s: AbortSignal) => Promise<Blob> }
    const signal = new AbortController().signal

    const got = await request.fetchClip(signal)

    expect(got).toBe(clip)
    expect(speakQuestion).toHaveBeenCalledWith(SESSION, 0, signal)
  })

  it('asks the server for the clip of the question that was clicked, by its position', async () => {
    const speakQuestion = vi.spyOn(candidateAPI, 'speakQuestion').mockResolvedValue(ok(new Blob(['RIFF'])))
    await open({
      config: { ...ON, tts_provider: 'orpheus' },
      session: { messages: [interviewer(QUESTION_1), candidate('A'), interviewer(QUESTION_2)] },
    })
    fireEvent.click(listenButtons()[1]!)
    const request = sp.speak.mock.calls[0]![0] as { fetchClip: (s: AbortSignal) => Promise<Blob> }

    await request.fetchClip(new AbortController().signal)

    expect(speakQuestion.mock.calls[0]![1]).toBe(2)
  })

  it('shows "stop" on the question being read, and on no other', async () => {
    sp.status = 'speaking'
    await open({
      session: { messages: [interviewer(QUESTION_1), candidate('A'), interviewer(QUESTION_2)] },
    })
    fireEvent.click(listenButtons()[1]!)

    const labels = listenButtons().map((button) => button.getAttribute('aria-label'))

    expect(labels).toEqual(['Listen to this question', 'Stop reading'])
  })

  it('stops reading when the stop button is clicked', async () => {
    sp.status = 'speaking'
    await open()
    fireEvent.click(listenButtons()[0]!)

    fireEvent.click(screen.getByRole('button', { name: 'Stop reading' }))

    expect(sp.stop).toHaveBeenCalled()
  })
})

// ── The switch ────────────────────────────────────────────────────────────────

describe('Read questions aloud', () => {
  it('reads the waiting question at once when it is switched on, and remembers it', async () => {
    await open()

    fireEvent.click(switchControl()!)

    expect(sp.speak).toHaveBeenCalledTimes(1)
    expect(sp.speak.mock.calls[0]![0]).toMatchObject({ text: QUESTION_1, key: `${SESSION}:0` })
    expect(switchControl()!.getAttribute('aria-checked')).toBe('true')
    expect(localStorage.getItem(READ_ALOUD_KEY)).toBe('1')
  })

  it('reads nothing when it is switched on while an answer is waiting for its reply', async () => {
    await open({ session: { messages: [interviewer(QUESTION_1), candidate('A')] } })

    fireEvent.click(switchControl()!)

    expect(sp.speak).not.toHaveBeenCalled()
  })

  it('stops the voice when it is switched off, and remembers it', async () => {
    await open({ remembered: true })
    sp.speak.mockClear()

    fireEvent.click(switchControl()!)

    expect(sp.stop).toHaveBeenCalled()
    expect(switchControl()!.getAttribute('aria-checked')).toBe('false')
    expect(localStorage.getItem(READ_ALOUD_KEY)).toBe('0')
  })

  it('is on when the candidate chose that last time', async () => {
    await open({ remembered: true })

    expect(switchControl()!.getAttribute('aria-checked')).toBe('true')
  })
})

// ── Reading the question that arrives ─────────────────────────────────────────

describe('reading new questions', () => {
  it('reads the question that is waiting when the page opens, if the candidate chose that', async () => {
    await open({ remembered: true })

    expect(sp.speak).toHaveBeenCalledTimes(1)
    expect(sp.speak.mock.calls[0]![0]).toMatchObject({ text: QUESTION_1 })
  })

  it('waits for the settings when the interview arrives first, then reads the question', async () => {
    await open({ remembered: true, holdConfig: true })
    expect(sp.speak).not.toHaveBeenCalled() // the interview is shown, the settings are not here yet

    await act(async () => releaseConfig())

    await waitFor(() => expect(sp.speak).toHaveBeenCalledTimes(1))
    expect(sp.speak.mock.calls[0]![0]).toMatchObject({ text: QUESTION_1 })
  })

  it('reads nothing, after waiting, when the settings turn out to say no', async () => {
    await open({ remembered: true, holdConfig: true, config: { ...ON, enabled: false } })

    await act(async () => releaseConfig())

    expect(sp.speak).not.toHaveBeenCalled()
  })

  it('reads it only once, not again when the screen redraws', async () => {
    await open({ remembered: true })

    type('typing…')
    type('typing more…')

    expect(sp.speak).toHaveBeenCalledTimes(1)
  })

  it('reads nothing when reading aloud is off', async () => {
    await open({ remembered: false })

    expect(sp.speak).not.toHaveBeenCalled()
  })

  it('reads nothing when the server switched voice off, even if chosen before', async () => {
    await open({ config: { ...ON, enabled: false }, remembered: true })

    expect(sp.speak).not.toHaveBeenCalled()
  })

  it('reads nothing when the settings could not be loaded', async () => {
    await open({ config: 'fails', remembered: true })

    expect(sp.speak).not.toHaveBeenCalled()
  })

  it('reads nothing in a browser that cannot speak', async () => {
    sp.supported = false

    await open({ remembered: true })

    expect(sp.speak).not.toHaveBeenCalled()
  })

  it('reads nothing when the interview is already complete', async () => {
    await open({
      remembered: true,
      session: { session_complete: true, messages: [interviewer(QUESTION_1), candidate('A'), interviewer('Thanks.')] },
    })

    expect(sp.speak).not.toHaveBeenCalled()
  })

  it('reads nothing on opening when the last message is the candidate’s', async () => {
    await open({ remembered: true, session: { messages: [interviewer(QUESTION_1), candidate('A')] } })

    expect(sp.speak).not.toHaveBeenCalled()
  })

  it('reads the next question when it arrives, and stops the voice when an answer is sent', async () => {
    vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    await open({ remembered: true })
    sp.speak.mockClear()

    type('My answer')
    fireEvent.click(send())
    await screen.findByText(QUESTION_2)

    expect(sp.stop).toHaveBeenCalled()
    expect(sp.speak).toHaveBeenCalledTimes(1)
    expect(sp.speak.mock.calls[0]![0]).toMatchObject({ text: QUESTION_2, key: `${SESSION}:2` })
  })

  it('does not read the next question when reading aloud is off', async () => {
    vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    await open({ remembered: false })

    type('My answer')
    fireEvent.click(send())
    await screen.findByText(QUESTION_2)

    expect(sp.speak).not.toHaveBeenCalled()
  })

  it('reads the closing words of an interview that has just ended', async () => {
    vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(
      reply({ question: 'Thank you, that is all.', session_complete: true }),
    )
    await open({ remembered: true })
    sp.speak.mockClear()

    type('My last answer')
    fireEvent.click(send())
    await screen.findByText('Thank you, that is all.')

    expect(sp.speak.mock.calls[0]![0]).toMatchObject({ text: 'Thank you, that is all.' })
  })

  it('does not read a question when sending failed', async () => {
    vi.spyOn(candidateAPI, 'respondToInterview').mockRejectedValue(new Error('down'))
    await open({ remembered: true })
    sp.speak.mockClear()

    type('My answer')
    fireEvent.click(send())
    await waitFor(() => expect(toast.error).toHaveBeenCalled())

    expect(sp.speak).not.toHaveBeenCalled()
  })
})

describe('when the browser needs a click', () => {
  it('shows a Play button that reads the waiting question', async () => {
    sp.blocked = true
    await open()

    fireEvent.click(screen.getByRole('button', { name: 'Play' }))

    expect(sp.speak).toHaveBeenCalledTimes(1)
    expect(sp.speak.mock.calls[0]![0]).toMatchObject({ text: QUESTION_1 })
  })

  it('says when the browser voice was used instead of the server’s', async () => {
    sp.fellBackFrom = 'org_minute'

    await open()

    expect(screen.getByText("Using your browser's voice.")).toBeTruthy()
  })

  it('says nothing about reading aloud when all is well', async () => {
    await open()

    expect(screen.queryByText(/browser's voice|needs a click|could not read/)).toBeNull()
  })
})

// ── The microphone ────────────────────────────────────────────────────────────

describe('speaking an answer', () => {
  it('stops the interviewer before the microphone opens', async () => {
    await open()
    const order: string[] = []
    sp.stop.mockImplementation(() => order.push('stop speaking'))
    av.start.mockImplementation(async () => {
      order.push('start recording')
    })

    fireEvent.click(mic()!)

    await waitFor(() => expect(order).toEqual(['stop speaking', 'start recording']))
  })

  it('puts the words in the empty answer box and moves the cursor there', async () => {
    await open()

    act(() => av.options!.onText('I rolled back the deploy.', null))

    expect(box().value).toBe('I rolled back the deploy.')
    expect(document.activeElement).toBe(box())
  })

  it('adds the words after what was typed, to be edited', async () => {
    await open()
    type('First I looked at the logs. ')

    act(() => av.options!.onText('Then I rolled back.', null))

    expect(box().value).toBe('First I looked at the logs. Then I rolled back.')
  })

  it('adds a second recording after the first', async () => {
    await open()

    act(() => av.options!.onText('One.', null))
    act(() => av.options!.onText('Two.', null))

    expect(box().value).toBe('One. Two.')
  })

  it('does not send the words by itself', async () => {
    const respond = vi.spyOn(candidateAPI, 'respondToInterview')
    await open()

    act(() => av.options!.onText('I rolled back the deploy.', null))

    expect(respond).not.toHaveBeenCalled()
  })

  it('cuts the words that do not fit in the box, and says so', async () => {
    await open()
    type('x'.repeat(3990))

    act(() => av.options!.onText('y'.repeat(50), null))

    expect(box().value).toHaveLength(4000)
    expect(toast).toHaveBeenCalledTimes(1)
    expect(vi.mocked(toast).mock.calls[0]![0]).toMatch(/box is full/)
  })

  it('says nothing when the words fit exactly', async () => {
    await open()
    type('x'.repeat(3990))

    act(() => av.options!.onText('y'.repeat(9), null))

    expect(box().value).toHaveLength(4000)
    expect(toast).not.toHaveBeenCalled()
  })

  it('lets the answer be sent after the words were edited', async () => {
    const respond = vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    await open()
    act(() => av.options!.onText('I rolled back the deploy.', null))

    type('I rolled back the bad deploy.')
    fireEvent.click(send())

    await screen.findByText(QUESTION_2)
    expect(respond).toHaveBeenCalledWith(SESSION, 'I rolled back the bad deploy.', [])
  })

  it('throws the recording away when the answer is sent while recording', async () => {
    vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    av.status = 'recording'
    await open()
    type('Typed answer')

    fireEvent.click(send())
    await screen.findByText(QUESTION_2)

    expect(av.cancel).toHaveBeenCalledTimes(1)
  })

  it('stops waiting for a transcript when the answer is sent', async () => {
    vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    av.status = 'transcribing'
    await open()
    type('Typed answer')

    fireEvent.click(send())
    await screen.findByText(QUESTION_2)

    expect(av.cancel).toHaveBeenCalledTimes(1)
  })

  it('leaves the microphone alone when the answer is sent while it is idle', async () => {
    vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    await open()
    type('Typed answer')

    fireEvent.click(send())
    await screen.findByText(QUESTION_2)

    expect(av.cancel).not.toHaveBeenCalled()
  })

  it('does not let a new recording start while the answer is being sent', async () => {
    let finish: (response: AxiosResponse<InterviewRespondResponse>) => void = () => {}
    vi.spyOn(candidateAPI, 'respondToInterview').mockImplementation(
      () => new Promise((resolve) => (finish = resolve)),
    )
    await open()
    type('Typed answer')

    fireEvent.click(send())
    await waitFor(() => expect(mic()!.disabled).toBe(true))
    await act(async () => finish(reply()))

    await waitFor(() => expect(mic()!.disabled).toBe(false))
  })

  it('shows what went wrong with the recording, and leaves typing open', async () => {
    av.error = 'The microphone is blocked.'

    await open()

    expect(screen.getByRole('alert').textContent).toContain('The microphone is blocked.')
    expect(box().disabled).toBe(false)
  })
})

// ── Hands-free: the microphone opens by itself after each question ──────────────

const handsFreeSwitch = () => screen.queryByRole('switch', { name: 'Hands-free answers' })

/** From now on a question is "being read" until the test calls `finishReading()`. */
let finishReading: () => void = () => {}
function holdReading() {
  sp.speak.mockImplementation(
    () => new Promise<void>((resolve) => (finishReading = resolve)),
  )
}

/**
 * Real time passes: the screen waits 0.3 s after a question before it opens the
 * microphone. Checks that something did not happen wait longer than that; checks that it
 * did happen use waitFor.
 */
async function pause(ms: number) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}
const NOT_YET = 120
const LONG_ENOUGH = 450
const started = (times = 1) => waitFor(() => expect(av.start).toHaveBeenCalledTimes(times))

async function endReading() {
  await act(async () => finishReading())
}

// ── Sending the recordings with the answer (Phase 8, task 10) ─────────────────

describe('sending the recordings with the answer', () => {
  const CLIP_A = '0123456789abcdef0123456789abcdef'
  const CLIP_B = 'fedcba9876543210fedcba9876543210'
  const CLIP_C = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'

  const say = (text: string, clip: string | null) => act(() => av.options!.onText(text, clip))
  const sendAnswer = async () => {
    fireEvent.click(send())
    await screen.findByText(QUESTION_2)
  }

  it('sends the clip id of a spoken answer', async () => {
    const respond = vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    await open()
    say('I rolled back the deploy.', CLIP_A)

    await sendAnswer()

    expect(respond).toHaveBeenCalledWith(SESSION, 'I rolled back the deploy.', [CLIP_A])
  })

  it('sends every recording that is in the answer, oldest first', async () => {
    const respond = vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    await open()
    say('One.', CLIP_A)
    say('Two.', CLIP_B)

    await sendAnswer()

    expect(respond).toHaveBeenCalledWith(SESSION, 'One. Two.', [CLIP_A, CLIP_B])
  })

  it('sends no clip for an answer that was typed', async () => {
    const respond = vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    await open()
    type('Typed only.')

    await sendAnswer()

    expect(respond).toHaveBeenCalledWith(SESSION, 'Typed only.', [])
  })

  it('does not send a clip the server did not name', async () => {
    const respond = vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    await open()
    say('One.', null)
    say('Two.', CLIP_B)

    await sendAnswer()

    expect(respond).toHaveBeenCalledWith(SESSION, 'One. Two.', [CLIP_B])
  })

  it('sends spoken and edited words with the clip of the part that was spoken', async () => {
    const respond = vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    await open()
    type('I typed this first. ')
    say('Then I said this.', CLIP_A)
    type('I typed this first. Then I said this, edited.')

    await sendAnswer()

    expect(respond).toHaveBeenCalledWith(
      SESSION,
      'I typed this first. Then I said this, edited.',
      [CLIP_A],
    )
  })

  it('does not send the clips of one answer with the next', async () => {
    const respond = vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    await open()
    say('First answer.', CLIP_A)
    await sendAnswer()

    type('Second answer, typed.')
    fireEvent.click(send())
    await waitFor(() => expect(respond).toHaveBeenCalledTimes(2))

    expect(respond.mock.calls[0]).toEqual([SESSION, 'First answer.', [CLIP_A]])
    expect(respond.mock.calls[1]).toEqual([SESSION, 'Second answer, typed.', []])
  })

  it('forgets the clips when the answer box is emptied', async () => {
    const respond = vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    await open()
    say('Words I will delete.', CLIP_A)

    type('')
    type('A fresh typed answer.')
    await sendAnswer()

    expect(respond).toHaveBeenCalledWith(SESSION, 'A fresh typed answer.', [])
  })

  it('forgets the clips when the box holds only spaces', async () => {
    const respond = vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    await open()
    say('Words I will delete.', CLIP_A)

    type('   ')
    type('A fresh typed answer.')
    await sendAnswer()

    expect(respond).toHaveBeenCalledWith(SESSION, 'A fresh typed answer.', [])
  })

  it('keeps the clips while the words are only edited', async () => {
    const respond = vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    await open()
    say('Words to trim.', CLIP_A)

    type('Words.')
    await sendAnswer()

    expect(respond).toHaveBeenCalledWith(SESSION, 'Words.', [CLIP_A])
  })

  it('keeps the newest ten clips when more were recorded', async () => {
    const respond = vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    await open()
    const ids = Array.from({ length: 12 }, (_, i) => String(i).padStart(32, '0'))
    ids.forEach((id, i) => say(`w${i}.`, id))

    await sendAnswer()

    expect(respond.mock.calls[0]![2]).toEqual(ids.slice(2))
  })

  it('sends exactly ten clips when there are ten', async () => {
    const respond = vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    await open()
    const ids = Array.from({ length: 10 }, (_, i) => String(i).padStart(32, '0'))
    ids.forEach((id, i) => say(`w${i}.`, id))

    await sendAnswer()

    expect(respond.mock.calls[0]![2]).toEqual(ids)
  })

  it('gives the clips back with the words when the answer is not sent', async () => {
    const respond = vi
      .spyOn(candidateAPI, 'respondToInterview')
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValue(reply())
    await open()
    say('I rolled back.', CLIP_A)

    fireEvent.click(send())
    await waitFor(() => expect(box().value).toBe('I rolled back.'))
    fireEvent.click(send())
    await screen.findByText(QUESTION_2)

    expect(respond.mock.calls[0]![2]).toEqual([CLIP_A])
    expect(respond.mock.calls[1]).toEqual([SESSION, 'I rolled back.', [CLIP_A]])
  })

  it('does not put old clips back over a newer one', async () => {
    let fail: (error: Error) => void = () => {}
    const respond = vi
      .spyOn(candidateAPI, 'respondToInterview')
      .mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)))
      .mockResolvedValue(reply())
    await open()
    say('Old words.', CLIP_A)
    fireEvent.click(send())
    await waitFor(() => expect(respond).toHaveBeenCalledTimes(1))

    // A recording that was on its way lands while the answer is being sent.
    say('Newer words.', CLIP_C)
    await act(async () => fail(new Error('down')))
    await waitFor(() => expect(send().disabled).toBe(false))
    fireEvent.click(send())
    await screen.findByText(QUESTION_2)

    expect(respond.mock.calls[1]![2]).toEqual([CLIP_C])
  })

  it('does not carry the clips into another interview', async () => {
    const respond = vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    await open({ otherInterview: true })
    say('Words from the first interview.', CLIP_A)

    fireEvent.click(screen.getByRole('link', { name: 'Other interview' }))
    await waitFor(() => expect(candidateAPI.getInterviewSession).toHaveBeenCalledWith('s2'))
    await act(async () => {})
    type('Typed in the second interview.')
    await sendAnswer()

    expect(respond).toHaveBeenCalledWith('s2', 'Typed in the second interview.', [])
  })
})

describe('hands-free: the switch', () => {
  it('is shown with the microphone, off', async () => {
    await open()

    expect(handsFreeSwitch()).toBeTruthy()
    expect(handsFreeSwitch()!.getAttribute('aria-checked')).toBe('false')
    expect(av.options?.handsFree).toBe(false)
  })

  it.each([
    ['the settings cannot be loaded', { config: 'fails' as const }],
    ['the server switched voice off', { config: { ...ON, enabled: false } }],
    ['speech to text is off (0 s)', { config: { ...ON, max_recording_seconds: 0 } }],
  ])('is hidden when %s', async (_name, setup) => {
    await open(setup)

    expect(handsFreeSwitch()).toBeNull()
  })

  it('is shown, without reading aloud, when this browser cannot speak', async () => {
    sp.supported = false

    await open()

    expect(handsFreeSwitch()).toBeTruthy()
    expect(switchControl()).toBeNull()
  })

  it('shows no reading-aloud notice when this browser cannot speak', async () => {
    sp.supported = false
    sp.error = 'unsupported'

    await open()

    expect(handsFreeSwitch()).toBeTruthy()
    expect(screen.queryByText(/cannot read aloud/)).toBeNull()
  })

  it('is not shown once the interview is complete', async () => {
    await open({
      session: { session_complete: true, messages: [interviewer(QUESTION_1), candidate('A'), interviewer('Thanks.')] },
    })

    expect(handsFreeSwitch()).toBeNull()
  })

  it('is on when it was left on, and tells the recorder', async () => {
    await open({ handsFree: true })

    expect(handsFreeSwitch()!.getAttribute('aria-checked')).toBe('true')
    expect(av.options?.handsFree).toBe(true)
  })

  it('is not on when it was left on but there is no microphone any more', async () => {
    await open({ handsFree: true, config: { ...ON, max_recording_seconds: 0 } })

    expect(av.options?.handsFree).toBe(false)
  })

  it('switches on and off, remembers it, and tells the recorder', async () => {
    await open()

    fireEvent.click(handsFreeSwitch()!)
    expect(handsFreeSwitch()!.getAttribute('aria-checked')).toBe('true')
    expect(localStorage.getItem(HANDS_FREE_KEY)).toBe('1')
    expect(av.options?.handsFree).toBe(true)

    fireEvent.click(handsFreeSwitch()!)
    expect(handsFreeSwitch()!.getAttribute('aria-checked')).toBe('false')
    expect(localStorage.getItem(HANDS_FREE_KEY)).toBe('0')
    expect(av.options?.handsFree).toBe(false)
  })
})

describe('hands-free: switching it on', () => {
  it('switches reading aloud on, reads the waiting question, and then opens the microphone', async () => {
    holdReading()
    await open()

    fireEvent.click(handsFreeSwitch()!)

    expect(switchControl()!.getAttribute('aria-checked')).toBe('true')
    expect(localStorage.getItem(READ_ALOUD_KEY)).toBe('1')
    expect(sp.speak).toHaveBeenCalledTimes(1)
    expect(sp.speak).toHaveBeenCalledWith(expect.objectContaining({ text: QUESTION_1, key: `${SESSION}:0` }))

    await pause(LONG_ENOUGH) // the question is still being read
    expect(av.start).not.toHaveBeenCalled()

    await endReading()
    await pause(NOT_YET)
    expect(av.start).not.toHaveBeenCalled()
    await started()
  })

  it('reads the question once more when reading aloud was already on, and then opens the microphone', async () => {
    await open({ remembered: true })
    expect(sp.speak).toHaveBeenCalledTimes(1) // read when the interview opened

    fireEvent.click(handsFreeSwitch()!)
    await started()

    expect(sp.speak).toHaveBeenCalledTimes(2)
  })

  it('does not open the microphone by itself when this browser cannot speak', async () => {
    sp.supported = false
    await open()

    fireEvent.click(handsFreeSwitch()!)
    await pause(LONG_ENOUGH)

    expect(sp.speak).not.toHaveBeenCalled()
    expect(av.start).not.toHaveBeenCalled()
    expect(av.options?.handsFree).toBe(true) // stopping on a pause still works by hand
  })

  it('does not open the microphone for the closing words of a finished interview', async () => {
    await open()
    fireEvent.click(handsFreeSwitch()!)
    await started()
    av.start.mockClear()

    // the interview is over after the next answer
    vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(
      reply({ question: 'Thanks, that is all.', session_complete: true, question_number: 6 }),
    )
    type('Answer')
    fireEvent.click(send())
    await screen.findByText('Thanks, that is all.')
    await pause(LONG_ENOUGH)

    expect(sp.speak).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'Thanks, that is all.' }))
    expect(av.start).not.toHaveBeenCalled()
  })
})

describe('hands-free: switching it off', () => {
  it('stops the voice', async () => {
    await open({ handsFree: true })

    fireEvent.click(handsFreeSwitch()!)

    expect(sp.stop).toHaveBeenCalledTimes(1)
  })

  it('cancels a microphone that was waiting for the voice to finish', async () => {
    holdReading()
    await open({ handsFree: true, remembered: true })

    fireEvent.click(handsFreeSwitch()!) // off
    await endReading()
    await pause(LONG_ENOUGH)

    expect(av.start).not.toHaveBeenCalled()
  })

  it('does not read or listen when switched off with reading aloud on', async () => {
    await open({ handsFree: true, remembered: true })
    sp.speak.mockClear()
    av.start.mockClear()

    fireEvent.click(handsFreeSwitch()!)
    await pause(LONG_ENOUGH)

    expect(sp.speak).not.toHaveBeenCalled()
    expect(av.start).not.toHaveBeenCalled()
  })
})

describe('hands-free: after each question', () => {
  it('opens the microphone once the next question has been read, and not before', async () => {
    vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    await open({ handsFree: true, remembered: true })
    await started() // for the first question
    av.start.mockClear()
    holdReading()

    type('My answer')
    fireEvent.click(send())
    expect(await screen.findByText(QUESTION_2)).toBeTruthy()

    await waitFor(() =>
      expect(sp.speak).toHaveBeenLastCalledWith(
        expect.objectContaining({ text: QUESTION_2, key: `${SESSION}:2` }),
      ),
    )
    await pause(LONG_ENOUGH * 2)
    expect(av.start).not.toHaveBeenCalled()

    await endReading()
    await started()
  })

  it('reads the question that was waiting when the screen opened, and then listens', async () => {
    await open({ handsFree: true, remembered: true })

    await started()

    expect(sp.speak).toHaveBeenCalledTimes(1)
  })

  it('does not listen when hands-free is off', async () => {
    await open({ handsFree: false, remembered: true })

    await pause(LONG_ENOUGH)

    expect(sp.speak).toHaveBeenCalledTimes(1)
    expect(av.start).not.toHaveBeenCalled()
  })

  it('does not listen when reading aloud is off: the candidate has to click', async () => {
    await open({ handsFree: true, remembered: false })

    await pause(LONG_ENOUGH)

    expect(sp.speak).not.toHaveBeenCalled()
    expect(av.start).not.toHaveBeenCalled()
  })

  it('does not listen when the browser refused to speak without a click', async () => {
    sp.blocked = true
    await open({ handsFree: true, remembered: true })

    await pause(LONG_ENOUGH)

    expect(av.start).not.toHaveBeenCalled()
  })

  it('does not listen when nothing could read the question', async () => {
    sp.error = 'speech_failed'
    await open({ handsFree: true, remembered: true })

    await pause(LONG_ENOUGH)

    expect(av.start).not.toHaveBeenCalled()
  })

  it.each(['recording', 'transcribing'] as const)(
    'does not listen when the candidate is already %s',
    async (status) => {
      av.status = status
      await open({ handsFree: true, remembered: true })

      await pause(LONG_ENOUGH)

      expect(sp.speak).toHaveBeenCalledTimes(1)
      expect(av.start).not.toHaveBeenCalled()
    },
  )

  it('does not listen when the candidate has started to type', async () => {
    holdReading()
    await open({ handsFree: true, remembered: true })

    type('I would start by')
    await endReading()
    await pause(LONG_ENOUGH)

    expect(av.start).not.toHaveBeenCalled()
  })

  it('does not listen when the candidate stopped the voice', async () => {
    holdReading()
    sp.status = 'speaking'
    await open({ handsFree: true, remembered: true })

    fireEvent.click(screen.getByRole('button', { name: 'Stop reading' }))
    await endReading()
    await pause(LONG_ENOUGH)

    expect(av.start).not.toHaveBeenCalled()
  })

  it('does not listen when the candidate switched reading aloud off', async () => {
    holdReading()
    await open({ handsFree: true, remembered: true })

    fireEvent.click(switchControl()!)
    await endReading()
    await pause(LONG_ENOUGH)

    expect(av.start).not.toHaveBeenCalled()
  })

  it('opens the microphone once, not twice, when the candidate clicks it while the question is read', async () => {
    holdReading()
    await open({ handsFree: true, remembered: true })

    fireEvent.click(mic()!)
    expect(av.start).toHaveBeenCalledTimes(1)
    await endReading()
    await pause(LONG_ENOUGH)

    expect(av.start).toHaveBeenCalledTimes(1)
  })

  it('does not listen while the same question is read again, only when the second reading ends', async () => {
    // A new reading ends the one before it, as the real voice does.
    const reading: { end: (() => void) | null } = { end: null }
    sp.speak.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          reading.end?.()
          reading.end = resolve
        }),
    )
    await open({ handsFree: true, remembered: true })

    fireEvent.click(listenButtons()[0]!)
    await pause(LONG_ENOUGH) // the first reading has ended; the second has not
    expect(sp.speak).toHaveBeenCalledTimes(2)
    expect(av.start).not.toHaveBeenCalled()

    await act(async () => reading.end?.())
    await started()
  })

  it('does not listen for the question that was being read when an answer was sent', async () => {
    vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    holdReading()
    await open({ handsFree: true, remembered: true })
    const firstQuestionEnds = finishReading

    type('A quick answer')
    fireEvent.click(send())
    expect(await screen.findByText(QUESTION_2)).toBeTruthy()
    await pause(0)
    await act(async () => firstQuestionEnds())
    await pause(LONG_ENOUGH)

    expect(av.start).not.toHaveBeenCalled()
  })

  it('does not listen when an older question is read again, only for the one waiting', async () => {
    await open({
      handsFree: true,
      remembered: true,
      session: {
        messages: [interviewer(QUESTION_1), candidate('Answer one'), interviewer(QUESTION_2)],
        question_number: 2,
      },
    })
    await started() // the waiting question
    av.start.mockClear()

    fireEvent.click(listenButtons()[0]!)
    await pause(LONG_ENOUGH)
    expect(av.start).not.toHaveBeenCalled()

    fireEvent.click(listenButtons()[1]!)
    await started()
  })

  it('does nothing when the screen is left while waiting to listen', async () => {
    holdReading()
    const view = await open({ handsFree: true, remembered: true })

    await endReading()
    view.unmount()
    await pause(LONG_ENOUGH)

    expect(av.start).not.toHaveBeenCalled()
  })

  it('does nothing when the screen is left while the question is still being read', async () => {
    holdReading()
    const view = await open({ handsFree: true, remembered: true })

    view.unmount()
    await endReading() // the voice ends after the screen has gone
    await pause(LONG_ENOUGH)

    expect(av.start).not.toHaveBeenCalled()
  })

  it('listens only after a pause, not at the very moment the reading ends', async () => {
    holdReading()
    await open({ handsFree: true, remembered: true })

    await endReading()
    expect(av.start).not.toHaveBeenCalled()
    await pause(NOT_YET)
    expect(av.start).not.toHaveBeenCalled()
    await started()
  })

  it('takes the microphone the same way a click does, with the voice stopped first', async () => {
    await open({ remembered: true })
    sp.stop.mockClear()

    fireEvent.click(handsFreeSwitch()!)
    await started()

    expect(sp.stop).toHaveBeenCalled()
  })
})

describe('sending an answer clears the last voice message', () => {
  it('clears it when an answer is sent', async () => {
    vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    av.error = 'We could not hear anything. Please try again, or type your answer.'
    await open()

    type('I typed it instead.')
    fireEvent.click(send())
    await screen.findByText(QUESTION_2)

    expect(av.clearError).toHaveBeenCalledTimes(1)
  })

  it('does not clear it when nothing is sent', async () => {
    await open()

    type('   ')
    fireEvent.keyDown(box(), { key: 'Enter' })

    expect(av.clearError).not.toHaveBeenCalled()
  })

  it('clears it before the answer has been accepted', async () => {
    let accept: (response: AxiosResponse<InterviewRespondResponse>) => void = () => {}
    vi.spyOn(candidateAPI, 'respondToInterview').mockImplementation(
      () => new Promise((resolve) => (accept = resolve)),
    )
    await open()

    type('My answer')
    fireEvent.click(send())

    expect(av.clearError).toHaveBeenCalledTimes(1)
    await act(async () => accept(reply()))
  })
})

// ── Voice needs the candidate's agreement to be recorded (Phase 8, task 12) ───

const VERSION = '2026-12-v1'
const AGREED = ON.consent
const NOT_AGREED = { given: false, version: VERSION, accepted_at: null, outdated: false }
const NO_CONSENT: VoiceConfig = { ...ON, consent: NOT_AGREED }

const promptButton = () => screen.queryByRole('button', { name: 'Answer by voice' }) as HTMLButtonElement | null
const dialog = () => screen.queryByRole('dialog')
const agreeButton = () => screen.getByRole('button', { name: 'Agree and continue' })
const notNowButton = () => screen.getByRole('button', { name: 'Not now' })
const withdrawButton = () => screen.queryByRole('button', { name: /Withdraw permission/ }) as HTMLButtonElement | null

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

const give = () => vi.spyOn(candidateAPI, 'giveVoiceConsent').mockResolvedValue(ok(AGREED))
const withdraw = () =>
  vi.spyOn(candidateAPI, 'withdrawVoiceConsent').mockResolvedValue(ok(NOT_AGREED))

async function agree() {
  fireEvent.click(promptButton()!)
  await act(async () => {
    fireEvent.click(agreeButton())
  })
}

describe('voice before the candidate has agreed to be recorded', () => {
  it('shows "Answer by voice" where the microphone would be', async () => {
    await open({ config: NO_CONSENT })

    expect(promptButton()).not.toBeNull()
    expect(mic()).toBeNull()
    expect(screen.queryByText('Voice answers: on')).toBeNull()
    expect(withdrawButton()).toBeNull()
  })

  it('does not show the agreement until the candidate asks for it', async () => {
    await open({ config: NO_CONSENT })

    expect(dialog()).toBeNull()
  })

  it('does not let the microphone record, and switches hands-free off, even if it was chosen', async () => {
    await open({ config: NO_CONSENT, handsFree: true })

    expect(av.options?.enabled).toBe(false)
    expect(av.options?.handsFree).toBe(false)
  })

  it('hides the hands-free switch, because it could do nothing', async () => {
    await open({ config: NO_CONSENT, handsFree: true })

    expect(handsFreeSwitch()).toBeNull()
  })

  it('never opens the microphone after a question, even if hands-free was chosen before', async () => {
    await open({ config: NO_CONSENT, handsFree: true, remembered: true })

    await pause(LONG_ENOUGH)

    expect(sp.speak).toHaveBeenCalledTimes(1)
    expect(av.start).not.toHaveBeenCalled()
  })

  it('leaves no empty row of switches above the answer box when there is nothing to switch', async () => {
    sp.supported = false
    await open({ config: NO_CONSENT, handsFree: true })

    expect(promptButton()).not.toBeNull()
    expect(box().parentElement?.previousElementSibling).toBeNull()
  })

  it('still reads questions aloud and shows Listen, which need no agreement', async () => {
    await open({ config: NO_CONSENT })

    expect(switchControl()).not.toBeNull()
    expect(listenButtons().length).toBeGreaterThan(0)
  })

  it('still lets the candidate type and send an answer', async () => {
    const respond = vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    await open({ config: NO_CONSENT })

    type('I rolled back the deploy.')
    fireEvent.click(send())

    expect(await screen.findByText(QUESTION_2)).toBeTruthy()
    expect(respond).toHaveBeenCalledWith(SESSION, 'I rolled back the deploy.', [])
    expect(dialog()).toBeNull()
  })

  it('shows no prompt when the server switched voice off', async () => {
    await open({ config: { ...NO_CONSENT, enabled: false } })

    expect(promptButton()).toBeNull()
  })

  it('shows no prompt when speech to text is off (0 s)', async () => {
    await open({ config: { ...NO_CONSENT, max_recording_seconds: 0 } })

    expect(promptButton()).toBeNull()
  })

  it('shows no prompt when the settings cannot be loaded', async () => {
    await open({ config: 'fails' })

    expect(promptButton()).toBeNull()
  })

  it('does not let the candidate open the agreement while an answer is being sent', async () => {
    let finish: (value: AxiosResponse<InterviewRespondResponse>) => void = () => {}
    vi.spyOn(candidateAPI, 'respondToInterview').mockImplementation(
      () => new Promise((resolve) => (finish = resolve)),
    )
    await open({ config: NO_CONSENT })

    type('An answer')
    fireEvent.click(send())

    await waitFor(() => expect(promptButton()?.disabled).toBe(true))
    await act(async () => finish(reply()))
  })

  describe('the agreement', () => {
    it('opens when the candidate clicks "Answer by voice"', async () => {
      await open({ config: NO_CONSENT })

      fireEvent.click(promptButton()!)

      expect(screen.getByRole('dialog', { name: 'Answer by voice' })).toBeTruthy()
      expect(screen.getByText(`Wording version ${VERSION}`)).toBeTruthy()
    })

    it('says so when it is for older wording', async () => {
      await open({ config: { ...NO_CONSENT, consent: { ...NOT_AGREED, outdated: true } } })

      fireEvent.click(promptButton()!)

      expect(screen.getByText(OUTDATED_NOTICE)).toBeTruthy()
    })

    it('"Not now" closes it, records nothing, and gives focus back to the button', async () => {
      const agreeCall = give()
      await open({ config: NO_CONSENT })
      promptButton()!.focus()
      fireEvent.click(promptButton()!)
      expect(document.activeElement).toBe(dialog())

      fireEvent.click(notNowButton())

      expect(dialog()).toBeNull()
      expect(agreeCall).not.toHaveBeenCalled()
      expect(promptButton()).not.toBeNull()
      expect(mic()).toBeNull()
      expect(document.activeElement).toBe(promptButton())
    })

    it('closes on Escape', async () => {
      await open({ config: NO_CONSENT })
      fireEvent.click(promptButton()!)

      fireEvent.keyDown(document, { key: 'Escape' })

      expect(dialog()).toBeNull()
      expect(promptButton()).not.toBeNull()
    })

    it('sends the wording that was shown, then shows the microphone and who may record', async () => {
      const agreeCall = give()
      await open({ config: NO_CONSENT })

      await agree()

      expect(agreeCall).toHaveBeenCalledTimes(1)
      expect(agreeCall).toHaveBeenCalledWith(VERSION)
      expect(dialog()).toBeNull()
      expect(promptButton()).toBeNull()
      expect(mic()).not.toBeNull()
      expect(screen.getByText('Voice answers: on')).toBeTruthy()
      expect(av.options?.enabled).toBe(true)
    })

    it('does not start a recording by itself', async () => {
      give()
      await open({ config: NO_CONSENT })

      await agree()
      await pause(LONG_ENOUGH)

      expect(av.start).not.toHaveBeenCalled()
    })

    it('puts focus on the microphone that has just appeared', async () => {
      give()
      await open({ config: NO_CONSENT })

      await agree()

      expect(document.activeElement).toBe(mic())
    })

    it('does not ask the server for the settings again', async () => {
      give()
      await open({ config: NO_CONSENT })

      await agree()

      expect(candidateAPI.getVoiceConfig).toHaveBeenCalledTimes(1)
    })

    it('brings back the hands-free switch, on if the candidate had chosen it', async () => {
      give()
      await open({ config: NO_CONSENT, handsFree: true })
      expect(handsFreeSwitch()).toBeNull()

      await agree()

      expect(handsFreeSwitch()?.getAttribute('aria-checked')).toBe('true')
      expect(av.options?.handsFree).toBe(true)
    })

    it('stays open and says so when it could not be saved, and lets the candidate try again', async () => {
      const agreeCall = vi
        .spyOn(candidateAPI, 'giveVoiceConsent')
        .mockRejectedValueOnce(new Error('down'))
        .mockResolvedValueOnce(ok(AGREED))
      await open({ config: NO_CONSENT })
      fireEvent.click(promptButton()!)

      await act(async () => {
        fireEvent.click(agreeButton())
      })

      expect(screen.getByRole('alert').textContent).toBe(FAILED_NOTICE)
      expect(dialog()).not.toBeNull()
      expect(mic()).toBeNull()

      await act(async () => {
        fireEvent.click(agreeButton())
      })
      expect(agreeCall).toHaveBeenCalledTimes(2)
      expect(dialog()).toBeNull()
      expect(mic()).not.toBeNull()
    })

    it('shows the new wording when it changed while the candidate was reading, and sends that one', async () => {
      const agreeCall = vi
        .spyOn(candidateAPI, 'giveVoiceConsent')
        .mockRejectedValueOnce(refused(409, 'consent_version_changed'))
        .mockResolvedValueOnce(ok({ ...AGREED, version: '2027-01-v2' }))
      await open({ config: NO_CONSENT })
      // The server now has newer wording.
      vi.mocked(candidateAPI.getVoiceConfig).mockImplementation(async () =>
        ok({ ...NO_CONSENT, consent: { ...NOT_AGREED, version: '2027-01-v2' } }),
      )
      fireEvent.click(promptButton()!)

      await act(async () => {
        fireEvent.click(agreeButton())
      })

      expect(screen.getByRole('alert').textContent).toBe(CHANGED_NOTICE)
      expect(screen.getByText('Wording version 2027-01-v2')).toBeTruthy()
      expect(dialog()).not.toBeNull()

      await act(async () => {
        fireEvent.click(agreeButton())
      })
      expect(agreeCall).toHaveBeenLastCalledWith('2027-01-v2')
      expect(mic()).not.toBeNull()
    })
  })
})

describe('voice after the candidate has agreed to be recorded', () => {
  it('shows the microphone, that voice answers are on, and how to withdraw', async () => {
    await open({ config: ON })

    expect(mic()).not.toBeNull()
    expect(screen.getByText('Voice answers: on')).toBeTruthy()
    expect(withdrawButton()).not.toBeNull()
    expect(promptButton()).toBeNull()
    expect(handsFreeSwitch()).not.toBeNull()
    expect(dialog()).toBeNull()
  })

  it('lets the microphone record', async () => {
    await open({ config: ON, handsFree: true })

    expect(av.options?.enabled).toBe(true)
    expect(av.options?.handsFree).toBe(true)
  })

  describe('withdrawing', () => {
    it('asks the server once, and shows "Answer by voice" again', async () => {
      const call = withdraw()
      await open({ config: ON })

      await act(async () => {
        fireEvent.click(withdrawButton()!)
      })

      expect(call).toHaveBeenCalledTimes(1)
      expect(mic()).toBeNull()
      expect(promptButton()).not.toBeNull()
      expect(screen.queryByText('Voice answers: on')).toBeNull()
      expect(av.options?.enabled).toBe(false)
    })

    it('tells the candidate that voice answers are off and typing still works', async () => {
      withdraw()
      await open({ config: ON })

      await act(async () => {
        fireEvent.click(withdrawButton()!)
      })

      expect(toast).toHaveBeenCalledTimes(1)
      expect(vi.mocked(toast).mock.calls[0]![0]).toMatch(/off.*type/i)
      expect(toast.error).not.toHaveBeenCalled()
    })

    it('turns hands-free off and hides its switch, but keeps the choice', async () => {
      withdraw()
      await open({ config: ON, handsFree: true })
      expect(av.options?.handsFree).toBe(true)

      await act(async () => {
        fireEvent.click(withdrawButton()!)
      })

      expect(av.options?.handsFree).toBe(false)
      expect(handsFreeSwitch()).toBeNull()
      expect(localStorage.getItem(HANDS_FREE_KEY)).toBe('1')
    })

    it('does not stop reading aloud, which never needed the agreement', async () => {
      withdraw()
      await open({ config: ON, remembered: true })
      sp.stop.mockClear()

      await act(async () => {
        fireEvent.click(withdrawButton()!)
      })

      expect(sp.stop).not.toHaveBeenCalled()
      expect(switchControl()).not.toBeNull()
    })

    it('keeps what the candidate has typed', async () => {
      withdraw()
      await open({ config: ON })
      type('Half an answer')

      await act(async () => {
        fireEvent.click(withdrawButton()!)
      })

      expect(box().value).toBe('Half an answer')
    })

    it('throws a recording that is under way away first', async () => {
      withdraw()
      av.status = 'recording'
      await open({ config: ON })

      await act(async () => {
        fireEvent.click(withdrawButton()!)
      })

      expect(av.cancel).toHaveBeenCalledTimes(1)
    })

    it('leaves the microphone alone when nothing is being recorded', async () => {
      withdraw()
      await open({ config: ON })

      await act(async () => {
        fireEvent.click(withdrawButton()!)
      })

      expect(av.cancel).not.toHaveBeenCalled()
    })

    it('says so, and keeps voice on, when the server could not be reached', async () => {
      vi.spyOn(candidateAPI, 'withdrawVoiceConsent').mockRejectedValue(new Error('down'))
      await open({ config: ON })

      await act(async () => {
        fireEvent.click(withdrawButton()!)
      })

      expect(toast.error).toHaveBeenCalledTimes(1)
      expect(toast).not.toHaveBeenCalled()
      expect(mic()).not.toBeNull()
      expect(screen.getByText('Voice answers: on')).toBeTruthy()
    })

    it('sends one request when clicked twice, and shows that it is working', async () => {
      let answer: (value: AxiosResponse<typeof NOT_AGREED>) => void = () => {}
      const call = vi
        .spyOn(candidateAPI, 'withdrawVoiceConsent')
        .mockImplementation(() => new Promise((resolve) => (answer = resolve)))
      await open({ config: ON })

      fireEvent.click(withdrawButton()!)
      fireEvent.click(withdrawButton()!)

      expect(withdrawButton()?.textContent).toBe('Withdrawing…')
      expect(call).toHaveBeenCalledTimes(1)
      await act(async () => answer(ok(NOT_AGREED)))
      expect(promptButton()).not.toBeNull()
    })

    it('lets the candidate agree again afterwards', async () => {
      withdraw()
      const agreeCall = give()
      await open({ config: ON })

      await act(async () => {
        fireEvent.click(withdrawButton()!)
      })
      await agree()

      expect(agreeCall).toHaveBeenCalledWith(VERSION)
      expect(mic()).not.toBeNull()
    })

    it('stores nothing in the browser', async () => {
      withdraw()
      await open({ config: ON })

      await act(async () => {
        fireEvent.click(withdrawButton()!)
      })

      expect(localStorage.length).toBe(0)
    })
  })
})

describe('when the server refuses a recording for want of the agreement', () => {
  /** What useVoiceAnswer does when the server answers 403 consent_required. */
  async function serverRefuses() {
    expect(av.options?.onConsentRequired).toBeTypeOf('function')
    await act(async () => av.options!.onConsentRequired!())
  }

  it('tells the hook what to do about it', async () => {
    await open({ config: ON })

    expect(av.options?.onConsentRequired).toBeTypeOf('function')
  })

  it('asks for the agreement again, in place of the microphone', async () => {
    await open({ config: ON })

    await serverRefuses()

    expect(screen.getByRole('dialog', { name: 'Answer by voice' })).toBeTruthy()
    expect(mic()).toBeNull()
    expect(promptButton()).not.toBeNull()
    expect(av.options?.enabled).toBe(false)
  })

  it('turns hands-free off', async () => {
    await open({ config: ON, handsFree: true })

    await serverRefuses()

    expect(av.options?.handsFree).toBe(false)
    expect(handsFreeSwitch()).toBeNull()
  })

  it('keeps what the candidate typed', async () => {
    await open({ config: ON })
    type('Half an answer')

    await serverRefuses()

    expect(box().value).toBe('Half an answer')
  })

  it('leaves "Answer by voice" there after "Not now"', async () => {
    await open({ config: ON })
    await serverRefuses()

    fireEvent.click(notNowButton())

    expect(dialog()).toBeNull()
    expect(promptButton()).not.toBeNull()
    expect(mic()).toBeNull()
  })

  it('brings the microphone back when the candidate agrees again', async () => {
    const agreeCall = give()
    await open({ config: ON })
    await serverRefuses()

    await act(async () => {
      fireEvent.click(agreeButton())
    })

    expect(agreeCall).toHaveBeenCalledWith(VERSION)
    expect(dialog()).toBeNull()
    expect(mic()).not.toBeNull()
  })

  it('makes no call to the server by itself', async () => {
    const agreeCall = give()
    const withdrawCall = withdraw()
    await open({ config: ON })

    await serverRefuses()

    expect(agreeCall).not.toHaveBeenCalled()
    expect(withdrawCall).not.toHaveBeenCalled()
    expect(candidateAPI.getVoiceConfig).toHaveBeenCalledTimes(1)
  })
})

// ── Keyboard focus, tap targets and motion (task 13) ──────────────────────────
//
// jsdom does no layout and draws nothing, so these read classes. That the ring shows and the
// targets are big enough is checked by hand (see "Accessibility" in docs/architecture/voice.md).

const classesOf = (el: Element) => (el.getAttribute('class') ?? '').split(/\s+/)
const ringed = (el: Element) => {
  const c = classesOf(el)
  return (
    c.includes('focus-visible:outline') &&
    c.includes('focus-visible:outline-2') &&
    c.includes('focus-visible:outline-[#7CFFC4]')
  )
}
const tall = (el: Element) => {
  const c = classesOf(el)
  return (c.includes('h-11') && c.includes('w-11')) || (c.includes('min-h-[44px]') && c.includes('min-w-[44px]'))
}

describe('the interview screen with the keyboard and a thumb', () => {
  it('Leave, End & get feedback and Send answer show a focus ring and are 44 px', async () => {
    await open({
      config: 'fails',
      session: { messages: [interviewer(QUESTION_1), candidate('A'), interviewer(QUESTION_2)] },
    })

    for (const name of ['Leave', 'End & get feedback', 'Send answer']) {
      const b = screen.getByRole('button', { name })
      expect(ringed(b), `${name} has a focus ring`).toBe(true)
      expect(tall(b), `${name} is 44 px`).toBe(true)
    }
  })

  it('See my feedback shows a focus ring and is 44 px', async () => {
    await open({
      config: 'fails',
      session: { session_complete: true, messages: [interviewer(QUESTION_1), candidate('A'), interviewer('Thanks.')] },
    })

    const b = screen.getByRole('button', { name: /See my feedback/ })

    expect(ringed(b)).toBe(true)
    expect(tall(b)).toBe(true)
  })

  it('the answer box shows a ring of its own when it has focus, and still has a border change', async () => {
    await open({ config: 'fails' })

    const c = classesOf(box())

    expect(c).toContain('focus:ring-1')
    expect(c).toContain('focus:ring-[#7CFFC4]')
    expect(c).toContain('focus:border-[#7CFFC4]')
  })

  it('every control of the voice row shows a focus ring and is 44 px', async () => {
    await open({
      session: { messages: [interviewer(QUESTION_1), candidate('A'), interviewer(QUESTION_2)] },
    })
    const controls = [
      ...screen.getAllByRole('switch'),
      ...listenButtons(),
      mic()!,
      screen.getByRole('button', { name: /Withdraw permission/ }),
    ]

    expect(controls.length).toBe(6) // two switches, two Listen buttons, the microphone, Withdraw
    for (const el of controls) {
      expect(ringed(el), el.getAttribute('aria-label') ?? el.textContent ?? '').toBe(true)
      expect(tall(el), el.getAttribute('aria-label') ?? el.textContent ?? '').toBe(true)
    }
  })

  it('the Answer by voice button shows a ring and is 44 px', async () => {
    await open({ config: NO_CONSENT })

    expect(ringed(promptButton()!)).toBe(true)
    expect(tall(promptButton()!)).toBe(true)
  })
})

describe('a row of switches that keeps its height', () => {
  // The switches sit in a group on the right; the row is the group's parent.
  const rowOf = (el: HTMLElement) => el.parentElement!.parentElement as HTMLElement

  it('is at least one switch tall, with voice answers on', async () => {
    await open({ config: ON })

    const row = rowOf(switchControl()!)

    expect(classesOf(row)).toContain('min-h-[44px]')
    expect(row.contains(handsFreeSwitch()!)).toBe(true)
  })

  it('is at least one switch tall, before voice answers were agreed to', async () => {
    await open({ config: NO_CONSENT })

    expect(classesOf(rowOf(switchControl()!))).toContain('min-h-[44px]')
  })

  it('keeps the minimum while the notice for a blocked voice is shown', async () => {
    sp.blocked = true
    await open({ config: ON, remembered: true })

    const row = rowOf(switchControl()!)

    expect(row.textContent).toContain('needs a click')
    expect(classesOf(row)).toContain('min-h-[44px]')
  })

  it('keeps the minimum while no notice is shown', async () => {
    await open({ config: ON, remembered: true })

    const row = rowOf(switchControl()!)

    expect(row.textContent).not.toContain('needs a click')
    expect(classesOf(row)).toContain('min-h-[44px]')
  })
})

describe('spinners and smooth movement stand aside for less motion', () => {
  const spinning = (el: Element) => Array.from(el.querySelectorAll('svg')).filter((s) => classesOf(s).includes('animate-spin'))

  it('the loading spinner', async () => {
    vi.spyOn(candidateAPI, 'getVoiceConfig').mockReturnValue(new Promise(() => {}))
    vi.spyOn(candidateAPI, 'getInterviewSession').mockReturnValue(new Promise(() => {}))

    const { container } = render(
      <MemoryRouter initialEntries={[`/candidate/interview/${SESSION}`]} future={ROUTER_FUTURE}>
        <Routes>
          <Route path="/candidate/interview/:sessionId" element={<InterviewChat />} />
        </Routes>
      </MemoryRouter>,
    )

    const found = spinning(container)

    expect(screen.getByText('Loading interview…')).toBeTruthy()
    expect(found.length).toBe(1)
    expect(classesOf(found[0]!)).toContain('motion-reduce:animate-none')
  })

  it('the spinner beside "Interviewer is thinking…"', async () => {
    vi.spyOn(candidateAPI, 'respondToInterview').mockReturnValue(new Promise(() => {}))
    const { container } = await open({ config: 'fails' })
    type('My answer')

    fireEvent.click(send())

    const line = (await screen.findByText('Interviewer is thinking…')).parentElement!
    const found = spinning(line)
    expect(spinning(container).length).toBe(1)
    expect(found.length).toBe(1)
    expect(classesOf(found[0]!)).toContain('motion-reduce:animate-none')
  })

  it('the progress bar does not slide', async () => {
    const { container } = await open({ config: 'fails' })

    const bar = container.querySelector('.transition-all')!

    expect(bar).toBeTruthy()
    expect(classesOf(bar)).toContain('motion-reduce:transition-none')
  })

  describe('scrolling to the newest message', () => {
    const original = window.matchMedia
    afterEach(() => {
      window.matchMedia = original
    })
    const asks = (reduce: boolean) => {
      window.matchMedia = vi.fn(() => ({ matches: reduce }) as MediaQueryList)
    }

    it('glides when motion is welcome', async () => {
      asks(false)
      await open({ config: 'fails' })

      expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'end' })
    })

    it('jumps when the person asked for less motion', async () => {
      asks(true)
      await open({ config: 'fails' })

      expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith({ behavior: 'auto', block: 'end' })
      expect(Element.prototype.scrollIntoView).not.toHaveBeenCalledWith(
        expect.objectContaining({ behavior: 'smooth' }),
      )
    })
  })
})

// ── Names, announcements and page titles (task 13) ────────────────────────────
//
// A screen reader cannot be run in jsdom. These tests check what it would be given: the
// name and description of the answer box, the text of the live region, the progress bar's
// values and the page title. Whether it all sounds right is part of the manual VoiceOver check.

const announced = () => screen.getByTestId('announcements')
const said = () => announced().textContent

describe('the answer box has a name and a description', () => {
  it('is named "Your answer", not only by its placeholder', async () => {
    await open({ config: 'fails' })

    expect(screen.getByRole('textbox', { name: 'Your answer' })).toBe(box())
  })

  it('is described by how to send and how to start a new line', async () => {
    await open({ config: 'fails' })

    const id = box().getAttribute('aria-describedby')!
    const hint = document.getElementById(id)!

    expect(hint.textContent).toBe('Press Enter to send. Press Shift and Enter for a new line.')
    expect(classesOf(hint)).toContain('sr-only')
  })
})

describe('what a screen reader is told when the interview moves on', () => {
  it('has one polite live region, which starts empty', async () => {
    await open({ config: 'fails' })

    expect(announced().getAttribute('role')).toBe('status')
    expect(announced().getAttribute('aria-live')).toBe('polite')
    expect(announced().getAttribute('aria-atomic')).toBe('true')
    expect(classesOf(announced())).toContain('sr-only')
    expect(said()).toBe('')
  })

  it('says nothing when the page opens, even when a question is read aloud', async () => {
    await open({ remembered: true })

    expect(sp.speak).toHaveBeenCalledTimes(1)
    expect(said()).toBe('')
  })

  it('tells which question has come and what it says', async () => {
    vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    await open({ config: 'fails' })
    type('My answer')

    fireEvent.click(send())

    await screen.findByText(QUESTION_2)
    expect(said()).toBe(`Question 2 of 6. ${QUESTION_2}`)
  })

  it('does not say the question again when it is read aloud', async () => {
    vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    await open({ remembered: true })
    type('My answer')

    fireEvent.click(send())

    await screen.findByText(QUESTION_2)
    expect(said()).toBe('Question 2 of 6. The interviewer is reading it aloud.')
  })

  it('says the question when reading aloud is on but this browser has no voice', async () => {
    sp.supported = false
    vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    await open({ remembered: true })
    type('My answer')

    fireEvent.click(send())

    await screen.findByText(QUESTION_2)
    expect(said()).toBe(`Question 2 of 6. ${QUESTION_2}`)
  })

  it('says the interview is complete, with the closing words', async () => {
    vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(
      reply({ question: 'Thank you, that is all.', session_complete: true, question_number: 6 }),
    )
    await open({ config: 'fails' })
    type('My last answer')

    fireEvent.click(send())

    await screen.findByText('Thank you, that is all.')
    expect(said()).toBe('Interview complete. Thank you, that is all.')
  })

  it('says only that the closing words are read aloud, when they are', async () => {
    vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(
      reply({ question: 'Thank you, that is all.', session_complete: true, question_number: 6 }),
    )
    await open({ remembered: true })
    type('My last answer')

    fireEvent.click(send())

    await screen.findByText('Thank you, that is all.')
    expect(said()).toBe('Interview complete. The interviewer is reading it aloud.')
  })

  it('says nothing when the answer could not be sent', async () => {
    vi.spyOn(candidateAPI, 'respondToInterview').mockRejectedValue(new Error('down'))
    await open({ config: 'fails' })
    type('My answer')

    fireEvent.click(send())

    await waitFor(() => expect(box().value).toBe('My answer'))
    expect(said()).toBe('')
  })
})

describe('what a screen reader is told about spoken words', () => {
  it('says the words were added to the answer box', async () => {
    await open()

    act(() => av.options!.onText('I rolled back the deploy.', null))

    expect(said()).toBe('Your spoken answer was added to the answer box.')
  })

  it('says it again for the next recording, as a new message', async () => {
    await open()
    act(() => av.options!.onText('One.', null))
    const first = announced().querySelector('p')

    act(() => av.options!.onText('Two.', null))
    const second = announced().querySelector('p')

    expect(second?.textContent).toBe('Your spoken answer was added to the answer box.')
    expect(second).not.toBe(first)
    expect(announced().querySelectorAll('p')).toHaveLength(1)
  })

  it('says the end was left out when the box is full', async () => {
    await open()
    type('x'.repeat(3990))

    act(() => av.options!.onText('y'.repeat(50), null))

    expect(said()).toBe(
      'Your spoken answer was added to the answer box, but the box is full, so the end was left out.',
    )
  })

  it('does not say the box is full when the words fit exactly', async () => {
    await open()
    type('x'.repeat(3990))

    act(() => av.options!.onText('y'.repeat(9), null))

    expect(said()).toBe('Your spoken answer was added to the answer box.')
  })
})

describe('the progress bar', () => {
  const bar = () => screen.getByRole('progressbar', { name: 'Interview progress' })

  it('has a name, a range and the question it is at', async () => {
    await open({ config: 'fails' })

    expect(bar().getAttribute('aria-valuemin')).toBe('0')
    expect(bar().getAttribute('aria-valuemax')).toBe('100')
    expect(bar().getAttribute('aria-valuenow')).toBe('0')
    expect(bar().getAttribute('aria-valuetext')).toBe('Question 1 of 6')
  })

  it('moves on with the questions', async () => {
    vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    await open({ config: 'fails', session: { question_number: 3 } })
    expect(bar().getAttribute('aria-valuenow')).toBe('33')
    expect(bar().getAttribute('aria-valuetext')).toBe('Question 3 of 6')
    type('My answer')

    fireEvent.click(send())

    await screen.findByText(QUESTION_2)
    expect(bar().getAttribute('aria-valuenow')).toBe('17')
    expect(bar().getAttribute('aria-valuetext')).toBe('Question 2 of 6')
  })

  it('is full, and says so, when the interview is complete', async () => {
    await open({
      config: 'fails',
      session: { session_complete: true, messages: [interviewer(QUESTION_1), candidate('A'), interviewer('Thanks.')] },
    })

    expect(bar().getAttribute('aria-valuenow')).toBe('100')
    expect(bar().getAttribute('aria-valuetext')).toBe('Interview complete')
  })
})

describe('the name of the screen', () => {
  beforeEach(() => {
    document.title = 'The app'
  })
  afterEach(() => {
    document.title = ''
  })

  it('is a level 1 heading with the role and the company', async () => {
    await open({ config: 'fails' })

    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Backend Engineer · Amazon')
  })

  it('is the page title, with the role and the company', async () => {
    await open({ config: 'fails' })

    expect(document.title).toBe('Interview: Backend Engineer at Amazon')
  })

  it('says when the interview is complete', async () => {
    await open({
      config: 'fails',
      session: { session_complete: true, messages: [interviewer(QUESTION_1), candidate('A'), interviewer('Thanks.')] },
    })

    expect(document.title).toBe('Interview complete: Backend Engineer at Amazon')
  })

  it('changes when the last answer completes the interview', async () => {
    vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(
      reply({ question: 'Thank you, that is all.', session_complete: true, question_number: 6 }),
    )
    await open({ config: 'fails' })
    type('My last answer')

    fireEvent.click(send())

    await screen.findByText('Thank you, that is all.')
    expect(document.title).toBe('Interview complete: Backend Engineer at Amazon')
  })

  it('goes back to the title of the app when the screen is left', async () => {
    const view = await open({ config: 'fails' })

    view.unmount()

    expect(document.title).toBe('The app')
  })

  it('names the loading screen, which a screen reader hears as a status', async () => {
    vi.spyOn(candidateAPI, 'getVoiceConfig').mockReturnValue(new Promise(() => {}))
    vi.spyOn(candidateAPI, 'getInterviewSession').mockReturnValue(new Promise(() => {}))

    render(
      <MemoryRouter initialEntries={[`/candidate/interview/${SESSION}`]} future={ROUTER_FUTURE}>
        <Routes>
          <Route path="/candidate/interview/:sessionId" element={<InterviewChat />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(screen.getByRole('status').textContent).toBe('Loading interview…')
    expect(document.title).toBe('Loading interview…')
  })
})

// ── Language and spoken words that may be wrong (task 13) ─────────────────────

const checkNote = () => screen.queryByText(CHECK_SPOKEN)

describe('the language, on the screen', () => {
  it('says beside the microphone that voice is English only', async () => {
    await open()

    expect(screen.getByText(ENGLISH_ONLY).parentElement).toBe(mic()!.parentElement)
  })

  it('does not say it while the candidate has not agreed to be recorded: there is no microphone', async () => {
    await open({ config: NO_CONSENT })

    expect(screen.queryByText(ENGLISH_ONLY)).toBeNull()
  })

  it('does not say it when voice is off', async () => {
    await open({ config: 'fails' })

    expect(screen.queryByText(ENGLISH_ONLY)).toBeNull()
  })

  it('does not say it while a recording is under way', async () => {
    av.status = 'recording'
    await open()

    expect(screen.queryByText(ENGLISH_ONLY)).toBeNull()
  })

  it('is not in the words of the agreement, which keep their version', () => {
    expect(JSON.stringify(consentWords)).not.toContain(ENGLISH_ONLY)
  })
})

describe('the note about spoken words that may be wrong', () => {
  it('is not shown before anything was spoken', async () => {
    await open()

    expect(checkNote()).toBeNull()
  })

  it('is not shown for a typed answer', async () => {
    await open()

    type('I rolled back the deploy.')

    expect(checkNote()).toBeNull()
  })

  it('is shown under the answer box once words were spoken into it', async () => {
    await open()

    act(() => av.options!.onText('I rolled back the deploy.', null))

    const note = checkNote()!
    expect(note.tagName).toBe('P')
    expect(box().parentElement!.nextElementSibling).toBe(note)
  })

  it('is read with the answer box, after how to send', async () => {
    await open()
    const before = box().getAttribute('aria-describedby')!
    expect(before.split(' ')).toHaveLength(1)

    act(() => av.options!.onText('I rolled back the deploy.', null))

    const ids = box().getAttribute('aria-describedby')!.split(' ')
    expect(ids).toHaveLength(2)
    expect(ids[0]).toBe(before)
    expect(document.getElementById(ids[1]!)!.textContent).toBe(CHECK_SPOKEN)
  })

  it('goes from the description when it goes from the screen', async () => {
    await open()
    const before = box().getAttribute('aria-describedby')
    act(() => av.options!.onText('Some words.', null))

    type('')

    expect(box().getAttribute('aria-describedby')).toBe(before)
  })

  it('stays while the candidate edits the words', async () => {
    await open()
    act(() => av.options!.onText('I rolled back the deploy.', null))

    type('I rolled back the deploy and told the team.')

    expect(checkNote()).not.toBeNull()
  })

  it('stays when a second recording is added', async () => {
    await open()
    act(() => av.options!.onText('One.', null))
    act(() => av.options!.onText('Two.', null))

    expect(screen.getAllByText(CHECK_SPOKEN)).toHaveLength(1)
  })

  it('goes when the box is emptied', async () => {
    await open()
    act(() => av.options!.onText('Some words.', null))

    type('')

    expect(checkNote()).toBeNull()
  })

  it('does not come back for the next typed answer after the box was emptied', async () => {
    await open()
    act(() => av.options!.onText('Some words.', null))
    type('')

    type('Something typed.')

    expect(checkNote()).toBeNull()
  })

  it('goes when the answer is sent', async () => {
    vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    await open()
    act(() => av.options!.onText('I rolled back the deploy.', 'clip-1'))

    fireEvent.click(send())

    await screen.findByText(QUESTION_2)
    expect(checkNote()).toBeNull()
  })

  it('comes back with the words when the answer could not be sent', async () => {
    vi.spyOn(candidateAPI, 'respondToInterview').mockRejectedValue(new Error('down'))
    await open()
    act(() => av.options!.onText('I rolled back the deploy.', 'clip-1'))

    fireEvent.click(send())

    await waitFor(() => expect(box().value).toBe('I rolled back the deploy.'))
    expect(checkNote()).not.toBeNull()
  })

  it('does not appear when a typed answer could not be sent', async () => {
    vi.spyOn(candidateAPI, 'respondToInterview').mockRejectedValue(new Error('down'))
    await open()
    type('I rolled back the deploy.')

    fireEvent.click(send())

    await waitFor(() => expect(box().value).toBe('I rolled back the deploy.'))
    expect(checkNote()).toBeNull()
  })

  it('is shown for words that came without a clip name too', async () => {
    await open()

    act(() => av.options!.onText('Words from a recording.', null))

    expect(checkNote()).not.toBeNull()
  })

  it('is contrasted like the rest of the text', async () => {
    await open()
    act(() => av.options!.onText('Some words.', null))

    expect(checkNote()!.className).toContain('text-[#8996AD]')
  })
})

// ── An interview that was finished somewhere else (task 14) ────────────────────

describe('sending an answer to an interview that is already finished', () => {
  const FINISHED = [interviewer(QUESTION_1), candidate('A'), interviewer('Thanks.')]

  it('says so, loads the interview again and shows the way to the feedback', async () => {
    vi.spyOn(candidateAPI, 'respondToInterview').mockImplementation(async () => {
      // the interview ended in another tab while this one was open
      vi.mocked(candidateAPI.getInterviewSession).mockResolvedValue(
        ok(session({ session_complete: true, messages: FINISHED })),
      )
      throw refused(409, 'interview_complete')
    })
    await open({ config: 'fails' })
    type('A late answer.')

    fireEvent.click(send())

    expect(await screen.findByRole('button', { name: /See my feedback/ })).toBeTruthy()
    expect(screen.queryByPlaceholderText(/Type your answer/)).toBeNull()
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.error).toHaveBeenCalledWith('This interview is already finished')
    expect(candidateAPI.getInterviewSession).toHaveBeenCalledTimes(2)
  })

  it('does not load the interview again for another kind of refusal', async () => {
    vi.spyOn(candidateAPI, 'respondToInterview').mockRejectedValue(refused(400, 'bad_request'))
    await open({ config: 'fails' })
    type('My answer')

    fireEvent.click(send())

    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(toast.error).not.toHaveBeenCalledWith('This interview is already finished')
    expect(candidateAPI.getInterviewSession).toHaveBeenCalledTimes(1)
    expect(box().value).toBe('My answer')
  })
})

// ── What the first question was based on (task 14) ─────────────────────────────

describe('the pages behind the first question', () => {
  const PAGE = {
    title: 'How containers work',
    url: 'https://docs.example.com/containers',
    licence: 'CC BY 4.0',
    attribution: '',
  }

  it('lists them under the first question, each with its link and credit line', async () => {
    await open({ config: 'fails', session: { sources: [PAGE] } })

    const list = screen.getByRole('region', { name: 'Based on' })
    const link = within(list).getByRole('link', { name: 'How containers work' })
    expect(link.getAttribute('href')).toBe('https://docs.example.com/containers')
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toContain('noopener')
    expect(within(list).getByText('docs.example.com')).toBeTruthy()
    expect(within(list).getByText('Licence: CC BY 4.0')).toBeTruthy()
  })

  it('shows the notice that the question is not based on a reviewed page', async () => {
    await open({ config: 'fails', session: { notice: 'This question is not based on a reviewed source.' } })

    const note = screen.getByRole('note')
    expect(note.textContent).toContain('This question is not based on a reviewed source.')
    expect(screen.queryByRole('region', { name: 'Based on' })).toBeNull()
  })

  it('shows them under the first question only', async () => {
    const respond = vi.spyOn(candidateAPI, 'respondToInterview').mockResolvedValue(reply())
    await open({ config: 'fails', session: { sources: [PAGE], notice: 'A note.' } })
    type('My answer')

    fireEvent.click(send())
    await screen.findByText(QUESTION_2)

    expect(respond).toHaveBeenCalled()
    expect(screen.getAllByRole('region', { name: 'Based on' })).toHaveLength(1)
    expect(screen.getAllByRole('note')).toHaveLength(1)
  })

  it('shows nothing when the interview has neither pages nor a notice', async () => {
    await open({ config: 'fails' })

    expect(screen.queryByRole('region', { name: 'Based on' })).toBeNull()
    expect(screen.queryByRole('note')).toBeNull()
  })

  it('shows a page whose address is not safe as plain text', async () => {
    await open({
      config: 'fails',
      session: { sources: [{ ...PAGE, url: 'javascript:alert(1)' }] },
    })

    const list = screen.getByRole('region', { name: 'Based on' })
    expect(within(list).getByText('How containers work')).toBeTruthy()
    expect(within(list).queryByRole('link')).toBeNull()
  })
})

// ── An address with no interview in it (task 14) ───────────────────────────────

describe('an address with no interview number', () => {
  it('asks for nothing and keeps showing the loading page', async () => {
    const getSession = vi.spyOn(candidateAPI, 'getInterviewSession')
    vi.spyOn(candidateAPI, 'getVoiceConfig').mockResolvedValue(ok(ON))

    render(
      <MemoryRouter initialEntries={['/candidate/interview-without-number']} future={ROUTER_FUTURE}>
        <Routes>
          <Route path="/candidate/interview-without-number" element={<InterviewChat />} />
        </Routes>
      </MemoryRouter>,
    )
    await act(async () => {})

    expect(getSession).not.toHaveBeenCalled()
    expect(screen.queryByPlaceholderText(/Type your answer/)).toBeNull()
  })
})