// @vitest-environment jsdom
import {
  AxiosError,
  type AxiosAdapter,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { voiceError } from '../shared/errors'
import { api, candidateAPI, type VoiceConfig } from './api'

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