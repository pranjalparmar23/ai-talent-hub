// @vitest-environment jsdom
import {
  AxiosError,
  type AxiosAdapter,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { voiceError } from '../shared/errors'
import {
  TRANSCRIBE_TIMEOUT_MS,
  api,
  candidateAPI,
  type TranscribeResponse,
  type TranscribeUpload,
  type VoiceConfig,
  type VoiceConsent,
} from './api'

// The real axios instance, with only the network replaced: what the browser would
// send is captured and a canned answer is returned.
let sent: InternalAxiosRequestConfig[] = []
let reply: (config: InternalAxiosRequestConfig) => Promise<AxiosResponse>
const original = api.defaults.adapter

function answer(
  config: InternalAxiosRequestConfig,
  data: unknown,
  status = 200,
): AxiosResponse {
  return { data, status, statusText: '', headers: {}, config }
}

beforeEach(() => {
  sent = []
  reply = async (config) => answer(config, null)
  const adapter: AxiosAdapter = (config) => {
    sent.push(config)
    return reply(config)
  }
  api.defaults.adapter = adapter
  localStorage.clear()
})

afterEach(() => {
  api.defaults.adapter = original
  localStorage.clear()
})

const SESSION = '3f2b8c1e-9d4a-4c55-8f0e-1a2b3c4d5e6f'

describe('getVoiceConfig', () => {
  const config: VoiceConfig = {
    enabled: true,
    tts_provider: 'orpheus',
    max_recording_seconds: 90,
    consent: { given: false, version: '2026-12-v1', accepted_at: null, outdated: false },
  }

  it('asks GET /candidate/voice/config, with no body', async () => {
    reply = async (c) => answer(c, config)

    await candidateAPI.getVoiceConfig()

    expect(sent).toHaveLength(1)
    expect(sent[0].method).toBe('get')
    expect(sent[0].url).toBe('/candidate/voice/config')
    expect(sent[0].data).toBeUndefined()
  })

  it('returns what the server said', async () => {
    reply = async (c) => answer(c, config)

    const response = await candidateAPI.getVoiceConfig()

    expect(response.data).toEqual(config)
  })

  it('sends the signed-in user token', async () => {
    localStorage.setItem('access_token', 'tok-123')

    await candidateAPI.getVoiceConfig()

    expect(sent[0].headers.Authorization).toBe('Bearer tok-123')
  })
})

// ── The agreement to be recorded (task 12) ───────────────────────────────────

const AGREED: VoiceConsent = {
  given: true,
  version: '2026-12-v1',
  accepted_at: '2026-12-17T09:30:15Z',
  outdated: false,
}

/** Make the next call fail the way the server's voice errors do. */
function refuses(status: number, code: string, message = 'Sentence for the screen.') {
  reply = async (config) => {
    throw new AxiosError('Request failed', 'ERR_BAD_REQUEST', config, null, {
      status,
      statusText: '',
      data: { detail: { code, message } },
      headers: {},
      config,
    })
  }
}

describe('giveVoiceConsent', () => {
  it('posts the wording the candidate was shown to /candidate/voice/consent, as JSON', async () => {
    reply = async (c) => answer(c, AGREED)

    await candidateAPI.giveVoiceConsent('2026-12-v1')

    expect(sent).toHaveLength(1)
    expect(sent[0].method).toBe('post')
    expect(sent[0].url).toBe('/candidate/voice/consent')
    expect(JSON.parse(String(sent[0].data))).toEqual({ version: '2026-12-v1' })
    expect(sent[0].headers['Content-Type']).toMatch(/application\/json/)
  })

  it('sends nothing else: no user, no time, no interview', async () => {
    await candidateAPI.giveVoiceConsent('2026-12-v1')

    expect(Object.keys(JSON.parse(String(sent[0].data)))).toEqual(['version'])
    expect(sent[0].params).toBeUndefined()
  })

  it('returns what the server said', async () => {
    reply = async (c) => answer(c, AGREED)

    const response = await candidateAPI.giveVoiceConsent('2026-12-v1')

    expect(response.data).toEqual(AGREED)
  })

  it('sends the signed-in user token', async () => {
    localStorage.setItem('access_token', 'tok-123')

    await candidateAPI.giveVoiceConsent('2026-12-v1')

    expect(sent[0].headers.Authorization).toBe('Bearer tok-123')
  })

  it('stores nothing in the browser', async () => {
    await candidateAPI.giveVoiceConsent('2026-12-v1')

    expect(localStorage.length).toBe(0)
  })

  it('gives consent_version_changed, with the sentence to show, when the wording moved on', async () => {
    refuses(409, 'consent_version_changed', 'The wording changed. Please read it again.')

    const error = await candidateAPI.giveVoiceConsent('2026-01-v0').catch(voiceError)

    expect(error).toStrictEqual({
      code: 'consent_version_changed',
      message: 'The wording changed. Please read it again.',
      status: 409,
    })
  })

  it('gives network when the server does not answer', async () => {
    reply = async () => {
      throw new AxiosError('Network Error', 'ERR_NETWORK')
    }

    const error = await candidateAPI.giveVoiceConsent('2026-12-v1').catch(voiceError)

    expect(error).toMatchObject({ code: 'network' })
  })
})

describe('withdrawVoiceConsent', () => {
  it('sends DELETE /candidate/voice/consent with no body', async () => {
    reply = async (c) => answer(c, { ...AGREED, given: false, accepted_at: null })

    await candidateAPI.withdrawVoiceConsent()

    expect(sent).toHaveLength(1)
    expect(sent[0].method).toBe('delete')
    expect(sent[0].url).toBe('/candidate/voice/consent')
    expect(sent[0].data).toBeUndefined()
    expect(sent[0].params).toBeUndefined()
  })

  it('returns what the server said', async () => {
    const body = { ...AGREED, given: false, accepted_at: null }
    reply = async (c) => answer(c, body)

    const response = await candidateAPI.withdrawVoiceConsent()

    expect(response.data).toEqual(body)
  })

  it('sends the signed-in user token', async () => {
    localStorage.setItem('access_token', 'tok-123')

    await candidateAPI.withdrawVoiceConsent()

    expect(sent[0].headers.Authorization).toBe('Bearer tok-123')
  })

  it('gives network when the server does not answer', async () => {
    reply = async () => {
      throw new AxiosError('Network Error', 'ERR_NETWORK')
    }

    const error = await candidateAPI.withdrawVoiceConsent().catch(voiceError)

    expect(error).toMatchObject({ code: 'network' })
  })
})

describe('speakQuestion', () => {
  it('posts to the interview speak route', async () => {
    await candidateAPI.speakQuestion(SESSION, 2)

    expect(sent[0].method).toBe('post')
    expect(sent[0].url).toBe(`/candidate/interview/${SESSION}/speak`)
  })

  it('asks for the clip as a Blob, not as text', async () => {
    await candidateAPI.speakQuestion(SESSION, 2)

    expect(sent[0].responseType).toBe('blob')
  })

  it('sends only the position of the question, as JSON', async () => {
    await candidateAPI.speakQuestion(SESSION, 2)

    expect(JSON.parse(String(sent[0].data))).toEqual({ message_index: 2 })
    expect(sent[0].headers['Content-Type']).toMatch(/application\/json/)
  })

  it('treats the first message (0) as a position, not as missing', async () => {
    await candidateAPI.speakQuestion(SESSION, 0)

    expect(JSON.parse(String(sent[0].data))).toEqual({ message_index: 0 })
  })

  it('sends no body at all for the latest question', async () => {
    await candidateAPI.speakQuestion(SESSION)

    expect(sent[0].data).toBeUndefined()
  })

  it('gives the caller’s abort signal to the request', async () => {
    const controller = new AbortController()

    await candidateAPI.speakQuestion(SESSION, 2, controller.signal)

    expect(sent[0].signal).toBe(controller.signal)
  })

  it('works without a signal', async () => {
    await candidateAPI.speakQuestion(SESSION, 2)

    expect(sent[0].signal).toBeUndefined()
  })

  it('sends the signed-in user token', async () => {
    localStorage.setItem('access_token', 'tok-123')

    await candidateAPI.speakQuestion(SESSION, 2)

    expect(sent[0].headers.Authorization).toBe('Bearer tok-123')
  })

  it('returns the clip untouched', async () => {
    const clip = new Blob([new Uint8Array([82, 73, 70, 70])], { type: 'audio/wav' })
    reply = async (c) => answer(c, clip)

    const response = await candidateAPI.speakQuestion(SESSION, 2)

    expect(response.data).toBe(clip)
  })

  it('sends the question text nowhere', async () => {
    await candidateAPI.speakQuestion(SESSION, 2)

    expect(Object.keys(JSON.parse(String(sent[0].data)))).toEqual(['message_index'])
    expect(sent[0].params).toBeUndefined()
  })
})

describe('a failed speakQuestion, read with voiceError', () => {
  function fails(status: number, data: Blob | object, headers = {}) {
    reply = async (config) => {
      throw new AxiosError('Request failed', 'ERR_BAD_REQUEST', config, null, {
        status,
        statusText: '',
        data,
        headers,
        config,
      })
    }
  }

  it('gives the code the server sent, even though the body is a Blob', async () => {
    const detail = { code: 'org_minute', message: 'Busy.', retry_after: 30 }
    fails(429, new Blob([JSON.stringify({ detail })]), { 'retry-after': '30' })

    const error = await candidateAPI.speakQuestion(SESSION, 2).catch(voiceError)

    expect(error).toStrictEqual({
      code: 'org_minute',
      message: 'Busy.',
      status: 429,
      retryAfter: 30,
    })
  })

  it('gives tts_off for a server that uses the browser voice', async () => {
    const detail = { code: 'tts_off', message: 'Not on.' }
    fails(503, new Blob([JSON.stringify({ detail })]))

    const error = await candidateAPI.speakQuestion(SESSION, 2).catch(voiceError)

    expect(error).toMatchObject({ code: 'tts_off', status: 503 })
  })

  it('gives network when the server does not answer', async () => {
    reply = async () => {
      throw new AxiosError('Network Error', 'ERR_NETWORK')
    }

    const error = await candidateAPI.speakQuestion(SESSION, 2).catch(voiceError)

    expect(error).toMatchObject({ code: 'network' })
  })
})

// ── transcribeAnswer ──────────────────────────────────────────────────────────

describe('transcribeAnswer', () => {
  const upload = (extra: Partial<TranscribeUpload> = {}): TranscribeUpload => ({
    blob: new Blob([new Uint8Array([26, 69, 223, 163])], { type: 'audio/webm' }),
    contentType: 'audio/webm;codecs=opus',
    durationSeconds: 8.25,
    ...extra,
  })

  const transcript: TranscribeResponse = {
    text: 'I would start by checking the logs.',
    audio_seconds: 8.08,
    remaining: { requests: 9, seconds: 890 },
    clip_id: '0123456789abcdef0123456789abcdef',
  }

  it('posts to the interview transcribe route', async () => {
    await candidateAPI.transcribeAnswer(SESSION, upload())

    expect(sent).toHaveLength(1)
    expect(sent[0].method).toBe('post')
    expect(sent[0].url).toBe(`/candidate/interview/${SESSION}/transcribe`)
  })

  it('sends the recording itself as the body, not JSON and not a form', async () => {
    const recording = upload()

    await candidateAPI.transcribeAnswer(SESSION, recording)

    expect(sent[0].data).toBe(recording.blob)
    expect(sent[0].data).not.toBeInstanceOf(FormData)
  })

  it('uses the type the browser recorded as Content-Type', async () => {
    await candidateAPI.transcribeAnswer(SESSION, upload())

    expect(sent[0].headers['Content-Type']).toBe('audio/webm;codecs=opus')
  })

  it.each(['audio/ogg;codecs=opus', 'audio/mp4', 'audio/wav'])(
    'passes %s through unchanged',
    async (contentType) => {
      await candidateAPI.transcribeAnswer(SESSION, upload({ contentType }))

      expect(sent[0].headers['Content-Type']).toBe(contentType)
    },
  )

  it('falls back to the type of the Blob when the recorder gave none', async () => {
    await candidateAPI.transcribeAnswer(SESSION, upload({ contentType: '' }))

    expect(sent[0].headers['Content-Type']).toBe('audio/webm')
  })

  it('sends the length in seconds in X-Audio-Duration', async () => {
    await candidateAPI.transcribeAnswer(SESSION, upload({ durationSeconds: 8.25 }))

    expect(sent[0].headers['X-Audio-Duration']).toBe('8.25')
  })

  it('sends a whole number of seconds without a fraction', async () => {
    await candidateAPI.transcribeAnswer(SESSION, upload({ durationSeconds: 120 }))

    expect(sent[0].headers['X-Audio-Duration']).toBe('120')
  })

  it.each([0, -3, NaN, Infinity, -Infinity])(
    'leaves X-Audio-Duration out for %p',
    async (durationSeconds) => {
      await candidateAPI.transcribeAnswer(SESSION, upload({ durationSeconds }))

      expect(sent[0].headers.has('X-Audio-Duration')).toBe(false)
    },
  )

  it('sends the signed-in user token', async () => {
    localStorage.setItem('access_token', 'tok-123')

    await candidateAPI.transcribeAnswer(SESSION, upload())

    expect(sent[0].headers.Authorization).toBe('Bearer tok-123')
  })

  it('gives up after a minute', async () => {
    await candidateAPI.transcribeAnswer(SESSION, upload())

    expect(TRANSCRIBE_TIMEOUT_MS).toBe(60_000)
    expect(sent[0].timeout).toBe(TRANSCRIBE_TIMEOUT_MS)
  })

  it('gives the caller’s abort signal to the request', async () => {
    const controller = new AbortController()

    await candidateAPI.transcribeAnswer(SESSION, upload(), controller.signal)

    expect(sent[0].signal).toBe(controller.signal)
  })

  it('works without a signal', async () => {
    await candidateAPI.transcribeAnswer(SESSION, upload())

    expect(sent[0].signal).toBeUndefined()
  })

  it('sends nothing in the address but the interview id', async () => {
    await candidateAPI.transcribeAnswer(SESSION, upload())

    expect(sent[0].params).toBeUndefined()
    expect(String(sent[0].url)).not.toContain('?')
  })

  it('returns what the server said', async () => {
    reply = async (c) => answer(c, transcript)

    const response = await candidateAPI.transcribeAnswer(SESSION, upload())

    expect(response.data).toEqual(transcript)
  })

  it('does not keep or touch the recording after the call', async () => {
    const recording = upload()
    const size = recording.blob.size

    await candidateAPI.transcribeAnswer(SESSION, recording)

    expect(recording.blob.size).toBe(size)
    expect(localStorage.length).toBe(0)
  })
})

describe('a failed transcribeAnswer, read with voiceError', () => {
  const recording: TranscribeUpload = {
    blob: new Blob(['x'], { type: 'audio/webm' }),
    contentType: 'audio/webm',
    durationSeconds: 3,
  }

  function fails(status: number, detail: object, headers = {}) {
    reply = async (config) => {
      throw new AxiosError('Request failed', 'ERR_BAD_REQUEST', config, null, {
        status,
        statusText: '',
        data: { detail },
        headers,
        config,
      })
    }
  }

  it('gives no_speech, with the sentence to show', async () => {
    fails(422, { code: 'no_speech', message: 'We could not hear anything.' })

    const error = await candidateAPI.transcribeAnswer(SESSION, recording).catch(voiceError)

    expect(error).toStrictEqual({
      code: 'no_speech',
      message: 'We could not hear anything.',
      status: 422,
    })
  })

  it('gives the wait of a busy speech service', async () => {
    fails(429, { code: 'rate_limited', message: 'Busy.', retry_after: 20 }, { 'retry-after': '20' })

    const error = await candidateAPI.transcribeAnswer(SESSION, recording).catch(voiceError)

    expect(error).toStrictEqual({
      code: 'rate_limited',
      message: 'Busy.',
      status: 429,
      retryAfter: 20,
    })
  })

  it('gives consent_required, with the sentence to show, before the candidate has agreed', async () => {
    fails(403, {
      code: 'consent_required',
      message: 'Please agree to voice recording before you record an answer.',
    })

    const error = await candidateAPI.transcribeAnswer(SESSION, recording).catch(voiceError)

    expect(error).toStrictEqual({
      code: 'consent_required',
      message: 'Please agree to voice recording before you record an answer.',
      status: 403,
    })
  })

  it('gives interview_complete for a finished interview', async () => {
    fails(409, { code: 'interview_complete', message: 'Already finished.' })

    const error = await candidateAPI.transcribeAnswer(SESSION, recording).catch(voiceError)

    expect(error).toMatchObject({ code: 'interview_complete', status: 409 })
  })

  it('gives network when the server does not answer', async () => {
    reply = async () => {
      throw new AxiosError('Network Error', 'ERR_NETWORK')
    }

    const error = await candidateAPI.transcribeAnswer(SESSION, recording).catch(voiceError)

    expect(error).toMatchObject({ code: 'network' })
  })

  it('gives timeout when the minute is up', async () => {
    reply = async () => {
      throw new AxiosError('timeout of 60000ms exceeded', 'ECONNABORTED')
    }

    const error = await candidateAPI.transcribeAnswer(SESSION, recording).catch(voiceError)

    expect(error).toMatchObject({ code: 'timeout' })
  })

  it('gives aborted when the caller cancelled', async () => {
    const controller = new AbortController()
    reply = async () => {
      controller.abort()
      throw new AxiosError('canceled', 'ERR_CANCELED')
    }

    const error = await candidateAPI
      .transcribeAnswer(SESSION, recording, controller.signal)
      .catch(voiceError)

    expect(error).toMatchObject({ code: 'aborted' })
  })
})
// ── respondToInterview ────────────────────────────────────────────────────────

describe('respondToInterview', () => {
  const CLIP_A = '0123456789abcdef0123456789abcdef'
  const CLIP_B = 'fedcba9876543210fedcba9876543210'

  it('posts a typed answer as just { response }, as before voice', async () => {
    await candidateAPI.respondToInterview(SESSION, 'I rolled back.')

    expect(sent).toHaveLength(1)
    expect(sent[0].method).toBe('post')
    expect(sent[0].url).toBe(`/candidate/interview/${SESSION}/respond`)
    expect(JSON.parse(String(sent[0].data))).toEqual({ response: 'I rolled back.' })
  })

  it('leaves voice_clips out when the list is empty', async () => {
    await candidateAPI.respondToInterview(SESSION, 'I rolled back.', [])

    expect(JSON.parse(String(sent[0].data))).toEqual({ response: 'I rolled back.' })
    expect(String(sent[0].data)).not.toContain('voice_clips')
  })

  it('sends the clip ids of a spoken answer, in order', async () => {
    await candidateAPI.respondToInterview(SESSION, 'I rolled back.', [CLIP_A, CLIP_B])

    expect(JSON.parse(String(sent[0].data))).toEqual({
      response: 'I rolled back.',
      voice_clips: [CLIP_A, CLIP_B],
    })
  })

  it('returns what the server said', async () => {
    const body = { question: 'Why?', session_complete: false, question_number: 2, max_questions: 6 }
    reply = async (c) => answer(c, body)

    const response = await candidateAPI.respondToInterview(SESSION, 'Because.', [CLIP_A])

    expect(response.data).toEqual(body)
  })
})