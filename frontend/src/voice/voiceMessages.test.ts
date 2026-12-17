import { describe, expect, it } from 'vitest'
import type { VoiceError } from '../shared/errors'
import type { RecorderErrorCode } from './recorderSupport'
import {
  CHECK_SPOKEN,
  ENGLISH_ONLY,
  TYPE_INSTEAD,
  recorderMessage,
  recordingAnnouncement,
  recordingHint,
  speechNotice,
  transcribeMessage,
  waitPhrase,
} from './voiceMessages'

const RECORDER_CODES: RecorderErrorCode[] = [
  'unsupported',
  'permission_denied',
  'no_microphone',
  'mic_in_use',
  'recorder_failed',
  'too_short',
]

const fail = (code: string, extra: Partial<VoiceError> = {}): VoiceError => ({
  code,
  message: `Server says ${code}.`,
  ...extra,
})

// ── recorderMessage ───────────────────────────────────────────────────────────

describe('recorderMessage', () => {
  it.each(RECORDER_CODES)('has a sentence for %s', (code) => {
    const text = recorderMessage(code)

    expect(text.trim()).not.toBe('')
    expect(text).toMatch(/[.!?]$/)
    expect(text[0]).toBe(text[0]!.toUpperCase())
  })

  it('has a different sentence for every code', () => {
    const texts = RECORDER_CODES.map(recorderMessage)

    expect(new Set(texts).size).toBe(RECORDER_CODES.length)
  })

  it.each(RECORDER_CODES.filter((code) => code !== 'too_short'))(
    'points to typing for %s, because it blocks listening',
    (code) => {
      expect(recorderMessage(code)).toMatch(/type your answer/i)
    },
  )

  it('tells a candidate whose microphone is blocked where to unblock it', () => {
    expect(recorderMessage('permission_denied')).toMatch(/blocked/)
    expect(recorderMessage('permission_denied')).toMatch(/site settings/)
  })

  it('names https for a page that cannot record', () => {
    expect(recorderMessage('unsupported')).toMatch(/https/)
  })

  it('tells a candidate whose recording was too short what to do', () => {
    expect(recorderMessage('too_short')).toMatch(/speak/)
    expect(recorderMessage('too_short')).toMatch(/stop/)
  })

  it('never says anything that is not a sentence for a person', () => {
    for (const code of RECORDER_CODES) {
      expect(recorderMessage(code)).not.toMatch(/undefined|null|_|\[object/)
    }
  })
})

// ── waitPhrase ────────────────────────────────────────────────────────────────

describe('waitPhrase', () => {
  it.each([
    [1, '1 second'],
    [20, '20 seconds'],
    [20.2, '21 seconds'],
    [59, '59 seconds'],
    [59.5, '60 seconds'],
    [60, '1 minute'],
    [61, '2 minutes'],
    [120, '2 minutes'],
    [3599, '60 minutes'],
    [3600, '1 hour'],
    [3601, '2 hours'],
    [86400, '24 hours'],
  ])('%p seconds is "%s"', (seconds, text) => {
    expect(waitPhrase(seconds)).toBe(text)
  })

  it.each([undefined, 0, -5, NaN, Infinity, -Infinity])('gives nothing for %p', (seconds) => {
    expect(waitPhrase(seconds)).toBeNull()
  })
})

// ── transcribeMessage ─────────────────────────────────────────────────────────

describe('transcribeMessage: nothing to say', () => {
  it('says nothing when the app cancelled the call itself', () => {
    expect(transcribeMessage(fail('aborted'))).toBeNull()
  })
})

describe('transcribeMessage: trouble on our side of the wire', () => {
  it('says the server could not be reached, and points to typing', () => {
    const text = transcribeMessage(fail('network'))

    expect(text).toMatch(/reach the server/)
    expect(text).toMatch(/type your answer/)
  })

  it('says it took too long, and points to typing', () => {
    const text = transcribeMessage(fail('timeout'))

    expect(text).toMatch(/too long/)
    expect(text).toMatch(/type your answer/)
  })

  it('uses the general sentence for an error that is not an HTTP error', () => {
    expect(transcribeMessage(fail('unknown'))).toBe(
      `Voice is not available right now. ${TYPE_INSTEAD}`,
    )
  })

  it.each([400, 413, 500, 502, 503, 504])(
    'uses the general sentence, not the raw message, for http_%i',
    (status) => {
      const text = transcribeMessage(
        fail(`http_${status}`, { status, message: 'Traceback: secret detail' }),
      )

      expect(text).toBe(`Voice is not available right now. ${TYPE_INSTEAD}`)
    },
  )

  it.each(['http_proxy_error', 'http_', 'http_x502'])(
    'treats "%s" as a code the server sent, because it is not http_<number>',
    (code) => {
      expect(transcribeMessage(fail(code, { message: 'From the server.' }))).toBe(
        'From the server.',
      )
    },
  )

  it('ignores a wait that comes with our own sentences', () => {
    expect(transcribeMessage(fail('network', { retryAfter: 30 }))).not.toMatch(/30/)
    expect(transcribeMessage(fail('http_502', { retryAfter: 30 }))).not.toMatch(/30/)
  })
})

describe('transcribeMessage: the server explained', () => {
  it.each([
    ['no_speech', 'We could not hear anything. Please try again, or type your answer.'],
    ['audio_rejected', 'That recording could not be read. You can type your answer instead.'],
    ['interview_complete', 'This interview is already complete.'],
    ['not_configured', 'Voice is not set up. You can type your answer instead.'],
    ['some_future_code', 'A sentence from a newer server.'],
  ])('shows the server sentence for %s as it is', (code, message) => {
    expect(transcribeMessage(fail(code, { message, status: 422 }))).toBe(message)
  })

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
    'treats the server code "%s" as a server code',
    (code) => {
      expect(transcribeMessage(fail(code, { message: 'From the server.' }))).toBe(
        'From the server.',
      )
    },
  )

  it('adds the wait when the server named one', () => {
    const text = transcribeMessage(
      fail('rate_limited', { message: 'Voice is busy.', status: 429, retryAfter: 20 }),
    )

    expect(text).toBe('Voice is busy. Try again in 20 seconds.')
  })

  it('adds a wait in minutes and in hours', () => {
    const base = { message: 'Used up.', status: 429 }

    expect(transcribeMessage(fail('org_hourly', { ...base, retryAfter: 600 }))).toBe(
      'Used up. Try again in 10 minutes.',
    )
    expect(transcribeMessage(fail('user_daily', { ...base, retryAfter: 18000 }))).toBe(
      'Used up. Try again in 5 hours.',
    )
  })

  it.each(['Try again in a minute, or type your answer.', 'Please TRY AGAIN soon.'])(
    'does not add a wait to a sentence that already says to try again: %s',
    (message) => {
      expect(transcribeMessage(fail('cooldown', { message, retryAfter: 45 }))).toBe(message)
    },
  )

  it.each([0, -1, NaN])('does not add a wait of %p', (retryAfter) => {
    expect(transcribeMessage(fail('rate_limited', { message: 'Busy.', retryAfter }))).toBe(
      'Busy.',
    )
  })

  it('does not add a wait that nobody named', () => {
    expect(transcribeMessage(fail('rate_limited', { message: 'Busy.' }))).toBe('Busy.')
  })
})

describe('transcribeMessage: always something to show, or nothing on purpose', () => {
  it('gives a non-empty sentence for every code but "aborted"', () => {
    const codes = [
      'network',
      'timeout',
      'unknown',
      'http_500',
      'no_speech',
      'rate_limited',
      'user_daily',
      'disabled',
      'unavailable',
    ]

    for (const code of codes) {
      const text = transcribeMessage(fail(code, { retryAfter: 90 }))
      expect(text).not.toBeNull()
      expect(text!.trim()).not.toBe('')
    }
  })
})

// ── speechNotice ──────────────────────────────────────────────────────────────

type State = Parameters<typeof speechNotice>[0]

const calm: State = { blocked: false, error: null, fellBackFrom: null }

describe('speechNotice', () => {
  it('says nothing when all is well', () => {
    expect(speechNotice(calm)).toBeNull()
  })

  it('asks for a click when the browser refused sound', () => {
    const text = speechNotice({ ...calm, blocked: true })

    expect(text).toMatch(/click/)
    expect(text).toMatch(/Play/)
  })

  it('says this browser cannot read aloud', () => {
    const text = speechNotice({ ...calm, error: 'unsupported' })

    expect(text).toMatch(/cannot read aloud/)
    expect(text).toMatch(/on the screen/)
  })

  it('says the voice failed, and that the question is on the screen', () => {
    const text = speechNotice({ ...calm, error: 'speech_failed' })

    expect(text).toMatch(/could not read/)
    expect(text).toMatch(/on the screen/)
  })

  it.each(['user_daily', 'org_minute', 'timeout', 'playback', 'unsupported', 'tts_off'])(
    'says the browser voice is used after "%s", without showing the code',
    (fellBackFrom) => {
      const text = speechNotice({ ...calm, fellBackFrom })

      expect(text).toBe("Using your browser's voice.")
      expect(text).not.toContain(fellBackFrom)
    },
  )

  it('puts the click first, then the failure, then the change of voice', () => {
    const all: State = { blocked: true, error: 'speech_failed', fellBackFrom: 'timeout' }

    expect(speechNotice(all)).toMatch(/click/)
    expect(speechNotice({ ...all, blocked: false })).toMatch(/could not read/)
    expect(speechNotice({ ...all, blocked: false, error: null })).toMatch(/browser's voice/)
  })

  it('gives a different line for each of the four cases', () => {
    const lines = [
      speechNotice({ ...calm, blocked: true }),
      speechNotice({ ...calm, error: 'unsupported' }),
      speechNotice({ ...calm, error: 'speech_failed' }),
      speechNotice({ ...calm, fellBackFrom: 'timeout' }),
    ]

    expect(new Set(lines).size).toBe(4)
  })
})

// ── recordingHint and recordingAnnouncement ───────────────────────────────────

describe('recordingHint', () => {
  const view = (change: Partial<Parameters<typeof recordingHint>[0]> = {}) => ({
    elapsedSeconds: 7,
    maxSeconds: 120,
    autoStop: false,
    level: { speaking: false, heardSpeech: false },
    ...change,
  })

  it('tells the candidate to click when stopping is by hand', () => {
    expect(recordingHint(view())).toBe('Recording 0:07 / 2:00. Click to stop.')
  })

  it('does not change with the sound when stopping is by hand', () => {
    const line = recordingHint(view())
    expect(recordingHint(view({ level: { speaking: true, heardSpeech: true } }))).toBe(line)
    expect(recordingHint(view({ level: { speaking: false, heardSpeech: true } }))).toBe(line)
  })

  it('writes the time and the longest answer as minutes and seconds', () => {
    expect(recordingHint(view({ elapsedSeconds: 65 }))).toContain('1:05 / 2:00')
    expect(recordingHint(view({ elapsedSeconds: 0, maxSeconds: 45 }))).toContain('0:00 / 0:45')
    expect(recordingHint(view({ autoStop: true, elapsedSeconds: 65 }))).toContain('1:05 / 2:00')
  })

  it('says it is waiting for the candidate to speak, hands-free, until they have', () => {
    expect(recordingHint(view({ autoStop: true }))).toBe('Recording 0:07 / 2:00. Waiting for you to speak.')
  })

  it('says it hears the candidate, and when it will stop, while they speak', () => {
    const line = recordingHint(view({ autoStop: true, level: { speaking: true, heardSpeech: true } }))
    expect(line).toBe('Recording 0:07 / 2:00. Hearing you. It stops when you pause.')
  })

  it('says when it will stop during a pause', () => {
    const line = recordingHint(view({ autoStop: true, level: { speaking: false, heardSpeech: true } }))
    expect(line).toBe('Recording 0:07 / 2:00. It stops when you pause.')
  })

  it('gives a different line for each of the four cases', () => {
    const lines = [
      recordingHint(view()),
      recordingHint(view({ autoStop: true })),
      recordingHint(view({ autoStop: true, level: { speaking: true, heardSpeech: true } })),
      recordingHint(view({ autoStop: true, level: { speaking: false, heardSpeech: true } })),
    ]
    expect(new Set(lines).size).toBe(4)
  })
})

describe('recordingAnnouncement', () => {
  it('says recording has started', () => {
    expect(recordingAnnouncement(false)).toBe('Recording started.')
  })

  it('also says it will stop on a pause, hands-free', () => {
    expect(recordingAnnouncement(true)).toBe('Recording started. It stops when you pause.')
  })
})
describe('the two fixed lines of task 13', () => {
  it('say that voice is English only', () => {
    expect(ENGLISH_ONLY).toBe('Voice understands English only.')
  })

  it('ask for the spoken words to be read and fixed before sending', () => {
    expect(CHECK_SPOKEN).toBe('Voice can mishear. Read your answer and fix any words before you send it.')
  })

  it('are one short sentence or two, with no markup and no line break', () => {
    for (const line of [ENGLISH_ONLY, CHECK_SPOKEN]) {
      expect(line).not.toMatch(/[<>\n]/)
      expect(line.length).toBeLessThan(100)
      expect(line.endsWith('.')).toBe(true)
    }
  })
})