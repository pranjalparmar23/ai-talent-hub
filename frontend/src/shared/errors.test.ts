// @vitest-environment jsdom
import {
  AxiosError,
  AxiosHeaders,
  CanceledError,
  type InternalAxiosRequestConfig,
} from 'axios'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  VOICE_FALLBACK_MESSAGE,
  errorMessage,
  errorStatus,
  voiceError,
} from './errors'

// jsdom's Blob has no text(); real browsers do. Both paths are tested below.
const config = { headers: new AxiosHeaders() } as InternalAxiosRequestConfig

function failure(
  status: number,
  data: unknown,
  headers: Record<string, string> = {},
): AxiosError {
  return new AxiosError('Request failed', 'ERR_BAD_REQUEST', config, null, {
    status,
    statusText: '',
    data,
    headers,
    config,
  })
}

const body = (detail: unknown) => ({ detail })
const asBlob = (value: unknown) =>
  new Blob([typeof value === 'string' ? value : JSON.stringify(value)])

afterEach(() => {
  vi.restoreAllMocks()
  // @ts-expect-error: remove the text() that a test added to jsdom's Blob
  delete Blob.prototype.text
})

// ── The two helpers that were already here ────────────────────────────────────

describe('errorMessage', () => {
  it('uses a string detail', () => {
    expect(errorMessage(failure(400, body('Bad input')), 'fallback')).toBe('Bad input')
  })

  it('uses the fallback when the detail is not a string', () => {
    expect(errorMessage(failure(422, body([{ msg: 'x' }])), 'fallback')).toBe('fallback')
    expect(errorMessage(failure(429, body({ code: 'a', message: 'b' })), 'fallback')).toBe(
      'fallback',
    )
  })

  it('uses the fallback for anything that is not an Axios error', () => {
    expect(errorMessage(new Error('boom'), 'fallback')).toBe('fallback')
    expect(errorMessage(undefined, 'fallback')).toBe('fallback')
  })
})

describe('errorStatus', () => {
  it('reads the status of an Axios error', () => {
    expect(errorStatus(failure(409, body('x')))).toBe(409)
  })

  it('is undefined without an answer or without an Axios error', () => {
    expect(errorStatus(new AxiosError('x', 'ERR_NETWORK'))).toBeUndefined()
    expect(errorStatus(new Error('x'))).toBeUndefined()
  })
})

// ── voiceError ────────────────────────────────────────────────────────────────

describe('voiceError: the server explains', () => {
  it('reads the code and message of a JSON error', async () => {
    const err = failure(
      429,
      body({ code: 'user_daily', message: 'Daily limit reached.', retry_after: 3600 }),
    )

    expect(await voiceError(err)).toStrictEqual({
      code: 'user_daily',
      message: 'Daily limit reached.',
      status: 429,
      retryAfter: 3600,
    })
  })

  it('reads a body that arrived as a Blob (a call made with responseType blob)', async () => {
    const err = failure(503, asBlob(body({ code: 'tts_off', message: 'Not available.' })))

    expect(await voiceError(err)).toStrictEqual({
      code: 'tts_off',
      message: 'Not available.',
      status: 503,
    })
  })

  it('reads a Blob with the browser text() when there is one', async () => {
    const text = vi.fn(async function (this: Blob) {
      return '{"detail":{"code":"busy","message":"Try later."}}'
    })
    Blob.prototype.text = text

    const result = await voiceError(failure(429, new Blob(['ignored'])))

    expect(text).toHaveBeenCalledOnce()
    expect(result.code).toBe('busy')
  })

  it('reads a body that arrived as a JSON string', async () => {
    const err = failure(404, JSON.stringify(body({ code: 'not_found', message: 'Gone.' })))

    expect((await voiceError(err)).code).toBe('not_found')
  })

  it('keeps the status', async () => {
    const err = failure(502, body({ code: 'silent_audio', message: 'No sound.' }))

    expect((await voiceError(err)).status).toBe(502)
  })

  it('does not add a wait that nobody gave', async () => {
    const result = await voiceError(failure(404, body({ code: 'a', message: 'b' })))

    expect('retryAfter' in result).toBe(false)
  })
})

describe('voiceError: the wait', () => {
  const detail = (extra: object) => body({ code: 'busy', message: 'Wait.', ...extra })

  it('rounds a fraction of a second up', async () => {
    expect((await voiceError(failure(429, detail({ retry_after: 1.2 })))).retryAfter).toBe(2)
  })

  it('accepts 0', async () => {
    expect((await voiceError(failure(429, detail({ retry_after: 0 })))).retryAfter).toBe(0)
  })

  it.each([-1, 'soon', null, NaN, Infinity, {}, true])(
    'ignores %p as a wait',
    async (value) => {
      const result = await voiceError(failure(429, detail({ retry_after: value })))

      expect('retryAfter' in result).toBe(false)
    },
  )

  it('falls back to the Retry-After header', async () => {
    const err = failure(429, detail({}), { 'retry-after': '12' })

    expect((await voiceError(err)).retryAfter).toBe(12)
  })

  it('prefers the number in the body over the header', async () => {
    const err = failure(429, detail({ retry_after: 5 }), { 'retry-after': '12' })

    expect((await voiceError(err)).retryAfter).toBe(5)
  })

  it('ignores a header that is a date or empty', async () => {
    for (const value of ['Wed, 21 Oct 2026 07:28:00 GMT', '', '  ']) {
      const err = failure(429, detail({}), { 'retry-after': value })

      expect('retryAfter' in (await voiceError(err))).toBe(false)
    }
  })

  it('ignores a negative header', async () => {
    const err = failure(429, detail({}), { 'retry-after': '-4' })

    expect('retryAfter' in (await voiceError(err))).toBe(false)
  })
})

describe('voiceError: the server does not explain', () => {
  it('uses http_<status> and the fallback for an HTML page from a proxy', async () => {
    const err = failure(502, asBlob('<html><body>Bad gateway</body></html>'))

    expect(await voiceError(err)).toStrictEqual({
      code: 'http_502',
      message: VOICE_FALLBACK_MESSAGE,
      status: 502,
    })
  })

  it('never shows the raw text of a body it could not read', async () => {
    const err = failure(500, asBlob('Traceback: secret internal detail'))

    expect((await voiceError(err)).message).not.toContain('secret')
  })

  it('uses a plain string detail as the message', async () => {
    const err = failure(401, body('Not authenticated'))

    expect(await voiceError(err)).toStrictEqual({
      code: 'http_401',
      message: 'Not authenticated',
      status: 401,
    })
  })

  it('ignores a validation list', async () => {
    const err = failure(422, body([{ loc: ['body'], msg: 'bad', type: 'x' }]))

    const result = await voiceError(err)

    expect(result.code).toBe('http_422')
    expect(result.message).toBe(VOICE_FALLBACK_MESSAGE)
  })

  it.each([undefined, null, '', 42, 'text that is not json'])(
    'copes with a body of %p',
    async (data) => {
      const result = await voiceError(failure(500, data))

      expect(result.code).toBe('http_500')
      expect(result.message).toBe(VOICE_FALLBACK_MESSAGE)
    },
  )

  it('copes with a body that is a JSON list or a bare number', async () => {
    expect((await voiceError(failure(500, '[1,2]'))).code).toBe('http_500')
    expect((await voiceError(failure(500, '7'))).code).toBe('http_500')
  })

  it('keeps the message when only the code is missing', async () => {
    const result = await voiceError(failure(429, body({ message: 'Slow down.' })))

    expect(result.code).toBe('http_429')
    expect(result.message).toBe('Slow down.')
  })

  it.each(['', '   ', 5, null, ['x']])(
    'does not accept %p as a code',
    async (code) => {
      const result = await voiceError(failure(429, body({ code, message: 'Hi.' })))

      expect(result.code).toBe('http_429')
    },
  )

  it.each(['', '   ', 5, null])(
    'does not accept %p as a message',
    async (message) => {
      const result = await voiceError(failure(429, body({ code: 'busy', message })))

      expect(result.code).toBe('busy')
      expect(result.message).toBe(VOICE_FALLBACK_MESSAGE)
    },
  )

  it('uses the fallback the caller gives', async () => {
    const result = await voiceError(failure(500, undefined), 'Could not read it aloud.')

    expect(result.message).toBe('Could not read it aloud.')
  })

  it('copes with a Blob that the FileReader cannot read', async () => {
    class BrokenReader {
      error = new Error('read failed')
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      result = null
      readAsText() {
        this.onerror?.()
      }
    }
    vi.stubGlobal('FileReader', BrokenReader)

    const result = await voiceError(
      failure(429, new Blob(['{"detail":{"code":"busy","message":"x"}}'])),
    )
    vi.unstubAllGlobals()

    expect(result.code).toBe('http_429')
  })

  it('copes with a Blob that cannot be read', async () => {
    Blob.prototype.text = () => Promise.reject(new Error('read failed'))

    const result = await voiceError(failure(500, new Blob(['{}'])))

    expect(result.code).toBe('http_500')
  })
})

describe('voiceError: no answer from the server', () => {
  it('says network when the server cannot be reached', async () => {
    expect(await voiceError(new AxiosError('Network Error', 'ERR_NETWORK'))).toStrictEqual({
      code: 'network',
      message: 'Could not reach the server.',
    })
  })

  it('says network when there is no code at all', async () => {
    expect((await voiceError(new AxiosError('x'))).code).toBe('network')
  })

  it.each(['ECONNABORTED', 'ETIMEDOUT'])('says timeout for %s', async (code) => {
    const result = await voiceError(new AxiosError('timeout', code))

    expect(result.code).toBe('timeout')
    expect(result.status).toBeUndefined()
  })

  it('says aborted when the app cancelled the call', async () => {
    expect((await voiceError(new CanceledError('canceled'))).code).toBe('aborted')
  })

  it('says aborted for the canceled code of an Axios error', async () => {
    expect((await voiceError(new AxiosError('x', 'ERR_CANCELED'))).code).toBe('aborted')
  })
})

describe('voiceError: not an HTTP error', () => {
  it.each([new Error('boom'), 'text', null, undefined, 7, { response: { status: 429 } }])(
    'says unknown for %p',
    async (thrown) => {
      expect(await voiceError(thrown)).toStrictEqual({
        code: 'unknown',
        message: VOICE_FALLBACK_MESSAGE,
      })
    },
  )

  it('uses the fallback the caller gives', async () => {
    expect((await voiceError(new Error('x'), 'Nope.')).message).toBe('Nope.')
  })
})

describe('voiceError: always a usable result', () => {
  it('never throws and never returns an empty code or message', async () => {
    const things: unknown[] = [
      undefined,
      null,
      new Error('x'),
      new AxiosError('x'),
      failure(500, undefined),
      failure(429, body({ code: '', message: '' })),
      failure(400, asBlob('not json')),
      new CanceledError(),
    ]

    for (const thing of things) {
      const result = await voiceError(thing)

      expect(result.code.trim()).not.toBe('')
      expect(result.message.trim()).not.toBe('')
    }
  })

  it('writes nothing to the console', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => {}),
    )

    await voiceError(failure(429, body({ code: 'busy', message: 'Wait.' })))
    await voiceError(new Error('x'))

    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
  })
})