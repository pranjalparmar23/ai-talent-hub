import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CLIP_WAIT_MS,
  MAX_CLIPS,
  MAX_CLIP_BYTES,
  MAX_SPOKEN_CHARS,
  MAX_UTTERANCE_CHARS,
  SPEECH_LANG,
  VOICES_WAIT_MS,
  cleanForSpeech,
  createClipStore,
  hasSpeakableText,
  isBrowserVoiceSupported,
  isClipPlaybackSupported,
  isPlayBlocked,
  loadVoices,
  pickVoice,
  speechErrorKind,
  speechPieces,
  splitForSpeech,
  type SpeechEnv,
  type VoiceLike,
  type VoiceSource,
} from './speechSupport'

const named = (name: string) => Object.assign(new Error('x'), { name })

describe('constants', () => {
  it('reads in US English', () => {
    expect(SPEECH_LANG).toBe('en-US')
  })

  it('keeps each piece well under the 15 seconds that Chrome allows', () => {
    // about 15 characters are spoken a second
    expect(MAX_UTTERANCE_CHARS).toBe(160)
    expect(MAX_UTTERANCE_CHARS / 15).toBeLessThan(15)
  })

  it('reads at most 1500 characters', () => {
    expect(MAX_SPOKEN_CHARS).toBe(1500)
  })

  it('waits 15 seconds for a clip and 1.5 seconds for the voice list', () => {
    expect(CLIP_WAIT_MS).toBe(15_000)
    expect(VOICES_WAIT_MS).toBe(1500)
  })

  it('keeps 8 clips of at most 8 MiB together', () => {
    expect(MAX_CLIPS).toBe(8)
    expect(MAX_CLIP_BYTES).toBe(8 * 1024 * 1024)
  })
})

// ── The text ──────────────────────────────────────────────────────────────────

describe('cleanForSpeech', () => {
  it('leaves a plain question as it is', () => {
    expect(cleanForSpeech('Tell me about a time you led a project.')).toBe(
      'Tell me about a time you led a project.',
    )
  })

  it('says "the link" instead of reading out an address', () => {
    expect(cleanForSpeech('See https://example.com/a?b=1 and http://x.org now.')).toBe(
      'See the link and the link now.',
    )
  })

  it('drops emphasis marks and backticks', () => {
    expect(cleanForSpeech('Explain **your** `cache` and *its* limits')).toBe(
      'Explain your cache and its limits',
    )
  })

  it('drops heading, bullet and quote marks at the start of a line', () => {
    expect(cleanForSpeech('## Part 2\n- first\n• second\n> third')).toBe(
      'Part 2 first second third',
    )
  })

  it('keeps a dash, a minus or a greater-than in the middle of a line', () => {
    expect(cleanForSpeech('What is 5 > 3 - and 2 - 1?')).toBe('What is 5 > 3 - and 2 - 1?')
    expect(cleanForSpeech('-5 degrees is cold')).toBe('-5 degrees is cold')
  })

  it('drops tags such as <thinking>', () => {
    expect(cleanForSpeech('Use <thinking> care')).toBe('Use care')
  })

  it('drops every tag, not just the first', () => {
    expect(cleanForSpeech('a <b> c <thinking> d <i>e')).toBe('a c d e')
  })

  it('keeps an inequality that is not a tag', () => {
    expect(cleanForSpeech('if a<b then stop')).toBe('if a<b then stop')
  })

  it('reads underscores and square brackets as spaces', () => {
    expect(cleanForSpeech('user_id in [brackets]')).toBe('user id in brackets')
  })

  it('makes one line of words out of anything', () => {
    expect(cleanForSpeech('a\n\nb\t c\r\n d \u0000 e\u0001f')).toBe('a b c d e f')
  })

  it('gives nothing for nothing', () => {
    expect(cleanForSpeech('')).toBe('')
    expect(cleanForSpeech('   \n ')).toBe('')
    expect(cleanForSpeech(null)).toBe('')
    expect(cleanForSpeech(undefined)).toBe('')
  })
})

describe('the same words as the server', () => {
  // [input, cleaned, pieces of at most 160 characters], from the server's own
  // tts_service.clean_text and split_text (2026-11-30)
  const cases: Array<[string, string, string[]]> = [
    [
      "Tell me about a time you led a project.",
      "Tell me about a time you led a project.",
      ["Tell me about a time you led a project."],
    ],
    [
      "Walk me through **your approach** to `caching`. Why did you choose it? What would you change?",
      "Walk me through your approach to caching. Why did you choose it? What would you change?",
      ["Walk me through your approach to caching. Why did you choose it? What would you change?"],
    ],
    [
      "## Question 2\n- Describe a failure.\n- What did you learn?",
      "Question 2 Describe a failure. What did you learn?",
      ["Question 2 Describe a failure. What did you learn?"],
    ],
    [
      "See https://example.com/docs?x=1 for context, then explain the trade-offs between Redis and Memcached in your own words.",
      "See the link for context, then explain the trade-offs between Redis and Memcached in your own words.",
      ["See the link for context, then explain the trade-offs between Redis and Memcached in your own words."],
    ],
    [
      "Use snake_case names like user_id in [brackets] and <thinking> tags.",
      "Use snake case names like user id in brackets and tags.",
      ["Use snake case names like user id in brackets and tags."],
    ],
    [
      "> quoted line\n\nNext line   with   spaces\tand tabs.",
      "quoted line Next line with spaces and tabs.",
      ["quoted line Next line with spaces and tabs."],
    ],
    [
      "First sentence is here. First sentence is here. First sentence is here. First sentence is here. First sentence is here. First sentence is here. First sentence is here. First sentence is here. First sentence is here. First sentence is here. First sentence is here. First sentence is here. ",
      "First sentence is here. First sentence is here. First sentence is here. First sentence is here. First sentence is here. First sentence is here. First sentence is here. First sentence is here. First sentence is here. First sentence is here. First sentence is here. First sentence is here.",
      ["First sentence is here. First sentence is here. First sentence is here. First sentence is here. First sentence is here. First sentence is here.", "First sentence is here. First sentence is here. First sentence is here. First sentence is here. First sentence is here. First sentence is here."],
    ],
    [
      "A very long sentence without any full stop but with many clauses, separated by commas, and semicolons; and colons: it keeps going on and on, so that it has to be cut at the clause marks, and then, if still too long, at the spaces between words, until it fits.",
      "A very long sentence without any full stop but with many clauses, separated by commas, and semicolons; and colons: it keeps going on and on, so that it has to be cut at the clause marks, and then, if still too long, at the spaces between words, until it fits.",
      ["A very long sentence without any full stop but with many clauses, separated by commas, and semicolons; and colons: it keeps going on and on,", "so that it has to be cut at the clause marks, and then, if still too long, at the spaces between words, until it fits."],
    ],
    [
      "SupercalifragilisticexpialidociousSupercalifragilisticexpialidociousSupercalifragilisticexpialidociousSupercalifragilisticexpialidociousSupercalifragilisticexpialidociousSupercalifragilisticexpialidociousSupercalifragilisticexpialidocious",
      "SupercalifragilisticexpialidociousSupercalifragilisticexpialidociousSupercalifragilisticexpialidociousSupercalifragilisticexpialidociousSupercalifragilisticexpialidociousSupercalifragilisticexpialidociousSupercalifragilisticexpialidocious",
      ["SupercalifragilisticexpialidociousSupercalifragilisticexpialidociousSupercalifragilisticexpialidociousSupercalifragilisticexpialidociousSupercalifragilisticexpi", "alidociousSupercalifragilisticexpialidociousSupercalifragilisticexpialidocious"],
    ],
    [
      "Why? Because! Really... okay. Fine.",
      "Why? Because! Really... okay. Fine.",
      ["Why? Because! Really... okay. Fine."],
    ],
    [
      "What is 5 > 3 - and 2 - 1?",
      "What is 5 > 3 - and 2 - 1?",
      ["What is 5 > 3 - and 2 - 1?"],
    ],
    [
      "-5 degrees is cold.",
      "-5 degrees is cold.",
      ["-5 degrees is cold."],
    ],
    [
      "",
      "",
      [],
    ],
    [
      "   ",
      "",
      [],
    ],
    [
      "Explain the CAP theorem. Consistency, availability, and partition tolerance each matter; pick two and explain the trade-off clearly. Consistency, availability, and partition tolerance each matter; pick two and explain the trade-off clearly. Consistency, availability, and partition tolerance each matter; pick two and explain the trade-off clearly. ",
      "Explain the CAP theorem. Consistency, availability, and partition tolerance each matter; pick two and explain the trade-off clearly. Consistency, availability, and partition tolerance each matter; pick two and explain the trade-off clearly. Consistency, availability, and partition tolerance each matter; pick two and explain the trade-off clearly.",
      ["Explain the CAP theorem. Consistency, availability, and partition tolerance each matter; pick two and explain the trade-off clearly.", "Consistency, availability, and partition tolerance each matter; pick two and explain the trade-off clearly.", "Consistency, availability, and partition tolerance each matter; pick two and explain the trade-off clearly."],
    ],
  ]

  it.each(cases.map((c, i) => [i, ...c] as const))(
    'case %i is cleaned and cut like the server does',
    (_number, input, cleaned, pieces) => {
      expect(cleanForSpeech(input)).toBe(cleaned)
      expect(splitForSpeech(cleaned, 160)).toEqual(pieces)
    },
  )
})

describe('hasSpeakableText', () => {
  it.each(['Hello', 'x', '7', 'é', '日本語', '... and 3 ...'])('%p has words', (text) => {
    expect(hasSpeakableText(text)).toBe(true)
  })

  it.each(['', ' ', '...', '?!', '-- ** --', '😀', '[]'])('%p has none', (text) => {
    expect(hasSpeakableText(text)).toBe(false)
  })
})

describe('splitForSpeech', () => {
  const sentence = 'This is a sentence of about forty chars.' // 40

  it('gives one piece for a short text', () => {
    expect(splitForSpeech('Short one.')).toEqual(['Short one.'])
  })

  it('gives nothing for nothing', () => {
    expect(splitForSpeech('')).toEqual([])
    expect(splitForSpeech('  \n ')).toEqual([])
  })

  it('packs whole sentences up to the limit', () => {
    const text = Array(8).fill(sentence).join(' ')

    const pieces = splitForSpeech(text, 100)

    expect(pieces).toEqual([
      `${sentence} ${sentence}`,
      `${sentence} ${sentence}`,
      `${sentence} ${sentence}`,
      `${sentence} ${sentence}`,
    ])
  })

  it('uses 160 characters when no limit is given', () => {
    const text = Array(12).fill(sentence).join(' ')

    const pieces = splitForSpeech(text)

    expect(pieces.every((piece) => piece.length <= MAX_UTTERANCE_CHARS)).toBe(true)
    expect(pieces).toHaveLength(4) // three sentences (122 characters) to a piece
    expect(pieces[0]).toBe(Array(3).fill(sentence).join(' '))
  })

  it('splits after . ! ? and closing quotes', () => {
    expect(splitForSpeech('One. Two! Three? "Four." Five', 8)).toEqual([
      'One.',
      'Two!',
      'Three?',
      '"Four."',
      'Five',
    ])
  })

  it('keeps a closing quote with its sentence', () => {
    expect(splitForSpeech('"Go now." Then wait here please.', 24)).toEqual([
      '"Go now."',
      'Then wait here please.',
    ])
  })

  it('cuts at a colon before it cuts at spaces', () => {
    expect(splitForSpeech('aa bb: cc dd ee ff', 12)).toEqual(['aa bb:', 'cc dd ee ff'])
  })

  it('cuts a long sentence at commas, semicolons and colons first', () => {
    const text = 'aaaa bbbb, cccc dddd; eeee ffff: gggg hhhh'

    expect(splitForSpeech(text, 20)).toEqual([
      'aaaa bbbb,',
      'cccc dddd;',
      'eeee ffff: gggg hhhh',
    ])
  })

  it('cuts at spaces when there are no marks', () => {
    expect(splitForSpeech('one two three four five six', 10)).toEqual([
      'one two',
      'three four',
      'five six',
    ])
  })

  it('cuts a word that is longer than the limit where it stands', () => {
    expect(splitForSpeech('abcdefghij', 4)).toEqual(['abcd', 'efgh', 'ij'])
  })

  it('does not cut an emoji in half', () => {
    const text = '😀'.repeat(6) // 12 code units, 6 characters

    const pieces = splitForSpeech(text, 5)

    expect(pieces.join('')).toBe(text)
    for (const piece of pieces) {
      expect(piece.length).toBeLessThanOrEqual(5)
      expect(piece).toMatch(/^(?:😀)+$/u)
    }
  })

  it('never gives a piece over the limit, an empty one, or loses a word', () => {
    const words = Array.from({ length: 300 }, (_, i) => `w${'x'.repeat(i % 11)}${i}`)
    for (const limit of [2, 5, 17, 40, 160]) {
      for (const text of [
        words.join(' '),
        words.join(', '),
        words.map((w, i) => (i % 7 === 6 ? `${w}.` : w)).join(' '),
      ]) {
        const pieces = splitForSpeech(text, limit)

        for (const piece of pieces) {
          expect(piece.length).toBeLessThanOrEqual(limit)
          expect(piece.trim()).not.toBe('')
        }
        // apart from spaces, the pieces add up to the text
        expect(pieces.join('').replace(/\s/g, '')).toBe(text.replace(/\s/g, ''))
      }
    }
  })

  it('treats a limit that makes no sense as the default', () => {
    const text = Array(12).fill(sentence).join(' ')
    const expected = splitForSpeech(text, MAX_UTTERANCE_CHARS)

    expect(splitForSpeech(text, Number.NaN)).toEqual(expected)
    expect(splitForSpeech(text, Number.POSITIVE_INFINITY)).toEqual(expected)
  })

  it('does not loop for a tiny or negative limit, and uses at least 2', () => {
    expect(splitForSpeech('abcdef', 0)).toEqual(['ab', 'cd', 'ef'])
    expect(splitForSpeech('abcdef', -3)).toEqual(['ab', 'cd', 'ef'])
    expect(splitForSpeech('abcdef', 1)).toEqual(['ab', 'cd', 'ef'])
    expect(splitForSpeech('abcdef', 2.9)).toEqual(['ab', 'cd', 'ef'])
  })

  it('finishes for a half emoji at the very end', () => {
    const text = 'abcdefgh\ud83d'

    expect(splitForSpeech(text, 4).join('')).toBe(text)
  })

  it('does not choke on control characters in the text', () => {
    expect(splitForSpeech('one\u0001two\u0000three', 100)).toEqual(['one two three'])
  })
})

describe('speechPieces', () => {
  it('cleans, then cuts', () => {
    expect(speechPieces('**Hello** there. See https://x.org')).toEqual([
      'Hello there. See the link',
    ])
  })

  it('has nothing to say for nothing', () => {
    expect(speechPieces('')).toEqual([])
    expect(speechPieces(null)).toEqual([])
    expect(speechPieces(undefined)).toEqual([])
  })

  it('has nothing to say for punctuation and markup alone', () => {
    expect(speechPieces('...')).toEqual([])
    expect(speechPieces('**  ** `` ## -')).toEqual([])
  })

  it('stops at the end of the piece where the total passes the cap', () => {
    const text = Array(10).fill('Twelve chars.').join(' ') // 13 chars each

    const pieces = speechPieces(text, 30, 60)

    expect(pieces).toEqual(['Twelve chars. Twelve chars.', 'Twelve chars. Twelve chars.'])
  })

  it('reads a text that is exactly at the cap in full', () => {
    expect(speechPieces('abcd efgh', 5, 8)).toEqual(['abcd', 'efgh'])
    expect(speechPieces('abcd efgh', 5, 7)).toEqual(['abcd'])
  })

  it('always keeps the first piece', () => {
    expect(speechPieces('abcdefghij klmnop', 10, 3)).toEqual(['abcdefghij'])
  })

  it('reads a normal question in full', () => {
    const question = 'Describe a time you disagreed with a teammate. How did you resolve it?'

    expect(speechPieces(question).join(' ')).toBe(question)
  })

  it('never reads more than the cap from a very long message', () => {
    const text = Array.from({ length: 400 }, (_, i) => `Sentence number ${i}.`).join(' ')

    const pieces = speechPieces(text)

    const total = pieces.reduce((sum, piece) => sum + piece.length, 0)
    expect(total).toBeLessThanOrEqual(MAX_SPOKEN_CHARS)
    expect(total).toBeGreaterThan(MAX_SPOKEN_CHARS - MAX_UTTERANCE_CHARS)
  })
})

// ── Voices ────────────────────────────────────────────────────────────────────

const voice = (
  name: string,
  lang: string,
  extra: Partial<VoiceLike> = {},
): VoiceLike => ({ name, lang, default: false, localService: true, ...extra })

describe('pickVoice', () => {
  it('gives null when there are no voices', () => {
    expect(pickVoice([])).toBeNull()
  })

  it('gives null when none is English', () => {
    expect(pickVoice([voice('Amélie', 'fr-FR'), voice('Anna', 'de-DE')])).toBeNull()
  })

  it('uses an English voice that has no name', () => {
    // a browser may leave out what the type calls required
    const unnamed = { lang: 'en-US', default: false, localService: true } as unknown as VoiceLike

    expect(pickVoice([unnamed])).toBe(unnamed)
  })

  it('skips a voice that has no language', () => {
    const unspoken = { name: 'Alex', default: true, localService: true } as unknown as VoiceLike
    const gb = voice('Daniel', 'en-GB')

    expect(pickVoice([unspoken])).toBeNull()
    expect(pickVoice([unspoken, gb])).toBe(gb)
  })

  it('prefers en-US to another English', () => {
    const gb = voice('Daniel', 'en-GB')
    const us = voice('Alex', 'en-US')

    expect(pickVoice([gb, us])).toBe(us)
  })

  it('uses another English when there is no en-US', () => {
    const gb = voice('Daniel', 'en-GB')

    expect(pickVoice([voice('Amélie', 'fr-FR'), gb])).toBe(gb)
  })

  it('takes the system default if it is English, even over en-US', () => {
    const chosen = voice('Moira', 'en-IE', { default: true })

    expect(pickVoice([voice('Alex', 'en-US'), chosen])).toBe(chosen)
  })

  it('ignores a system default that is not English', () => {
    const us = voice('Alex', 'en-US')

    expect(pickVoice([voice('Anna', 'de-DE', { default: true }), us])).toBe(us)
  })

  it('prefers a voice on this device to a network voice', () => {
    const network = voice('Google US English', 'en-US', { localService: false })
    const local = voice('Samantha', 'en-US')

    expect(pickVoice([network, local])).toBe(local)
  })

  it('weighs the default above the language, and the language above being local', () => {
    const defaultGb = voice('A', 'en-GB', { default: true, localService: false })
    const localUs = voice('B', 'en-US')
    const networkUs = voice('C', 'en-US', { localService: false })

    expect(pickVoice([localUs, defaultGb])).toBe(defaultGb)
    expect(pickVoice([voice('D', 'en-GB'), networkUs])).toBe(networkUs)
  })

  it('gives the earlier voice when two are equal', () => {
    const first = voice('Alex', 'en-US')
    const second = voice('Samantha', 'en-US')

    expect(pickVoice([first, second])).toBe(first)
    expect(pickVoice([second, first])).toBe(second)
  })

  it('understands underscores, capitals and a bare "en"', () => {
    const android = voice('English', 'en_US')
    const bare = voice('Basic', 'en')

    expect(pickVoice([bare, android])).toBe(android)
    expect(pickVoice([voice('Basic', 'EN')])).not.toBeNull()
    expect(pickVoice([voice('Basic', ' en-us ')])).not.toBeNull()
  })

  it('does not take a language that only starts with the letters en', () => {
    expect(pickVoice([voice('Enzo', 'eng-US'), voice('Fr', 'fr-en')])).toBeNull()
  })

  it('never picks a novelty voice', () => {
    const real = voice('Samantha', 'en-US')

    for (const name of ['Zarvox', 'Bad News', 'Bubbles', 'Whisper', 'Albert', 'Pipe Organ']) {
      expect(pickVoice([voice(name, 'en-US', { default: true }), real])).toBe(real)
    }
  })

  it('knows a novelty voice by its short or long name, in any case', () => {
    const real = voice('Samantha', 'en-US')

    expect(pickVoice([voice('Zarvox (English (US))', 'en-US'), real])).toBe(real)
    expect(pickVoice([voice('ZARVOX', 'en-US'), real])).toBe(real)
    expect(pickVoice([voice('Good News - English', 'en-US'), real])).toBe(real)
  })

  it('gives null when only novelty voices are English', () => {
    expect(pickVoice([voice('Zarvox', 'en-US'), voice('Bells', 'en-US')])).toBeNull()
  })

  it('keeps a voice whose name only contains a novelty word', () => {
    const v = voice('Microsoft Organ Donor Voice', 'en-US')

    expect(pickVoice([v])).toBe(v)
  })

  it('can be asked for another language family', () => {
    const french = voice('Amélie', 'fr-FR')

    expect(pickVoice([voice('Alex', 'en-US'), french], 'fr-FR')).toBe(french)
  })

  it('prefers the exact variant of the language it is asked for', () => {
    const gb = voice('Daniel', 'en-GB')

    expect(pickVoice([voice('Alex', 'en-US'), gb], 'en-GB')).toBe(gb)
  })

  it('does not change the list it is given', () => {
    const list = [voice('B', 'en-GB'), voice('A', 'en-US')]
    const copy = list.map((v) => ({ ...v }))

    pickVoice(list)

    expect(list).toEqual(copy)
  })

  it('copes with voices that lack a name or a language', () => {
    const odd = [{ name: undefined, lang: undefined }, voice('Alex', 'en-US')] as unknown as VoiceLike[]

    expect(pickVoice(odd)?.name).toBe('Alex')
  })
})

describe('loadVoices', () => {
  class FakeSource implements VoiceSource {
    voices: VoiceLike[] = []
    listeners = new Set<() => void>()
    throwOnRead = false
    throwOnRemove = false
    getVoices = () => {
      if (this.throwOnRead) throw new Error('no voices')
      return this.voices
    }
    addEventListener = (_type: 'voiceschanged', listener: () => void) => {
      this.listeners.add(listener)
    }
    removeEventListener = (_type: 'voiceschanged', listener: () => void) => {
      if (this.throwOnRemove) throw new Error('cannot remove')
      this.listeners.delete(listener)
    }
    announce(voices: VoiceLike[]) {
      this.voices = voices
      for (const listener of [...this.listeners]) listener()
    }
  }

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  const alex = voice('Alex', 'en-US')

  it('answers at once when the voices are there', async () => {
    const source = new FakeSource()
    source.voices = [alex]

    await expect(loadVoices(source)).resolves.toEqual([alex])
    expect(source.listeners.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('waits for voiceschanged when the list is empty', async () => {
    const source = new FakeSource()
    const result = loadVoices(source)

    source.announce([alex])

    await expect(result).resolves.toEqual([alex])
  })

  it('ignores a voiceschanged that still has no voices', async () => {
    const source = new FakeSource()
    let done = false
    const result = loadVoices(source).then((voices) => {
      done = true
      return voices
    })

    source.announce([])
    await Promise.resolve()
    expect(done).toBe(false)

    source.announce([alex])
    await expect(result).resolves.toEqual([alex])
  })

  it('gives up after the wait and returns an empty list', async () => {
    const source = new FakeSource()
    const result = loadVoices(source)

    await vi.advanceTimersByTimeAsync(VOICES_WAIT_MS - 1)
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(1)

    await expect(result).resolves.toEqual([])
  })

  it('uses the wait it is given', async () => {
    const source = new FakeSource()
    const result = loadVoices(source, { timeoutMs: 50 })

    await vi.advanceTimersByTimeAsync(50)

    await expect(result).resolves.toEqual([])
  })

  it('returns what has arrived by the end of the wait, even without an event', async () => {
    const source = new FakeSource()
    const result = loadVoices(source, { timeoutMs: 50 })
    source.voices = [alex] // no event

    await vi.advanceTimersByTimeAsync(50)

    await expect(result).resolves.toEqual([alex])
  })

  it('cleans up after a voiceschanged', async () => {
    const source = new FakeSource()
    const result = loadVoices(source)

    source.announce([alex])
    await result

    expect(source.listeners.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cleans up after the wait ends', async () => {
    const source = new FakeSource()
    const result = loadVoices(source)

    await vi.advanceTimersByTimeAsync(VOICES_WAIT_MS)
    await result

    expect(source.listeners.size).toBe(0)
  })

  it('gives an empty list when aborted, even if voices arrived without an event', async () => {
    const source = new FakeSource()
    const controller = new AbortController()
    const result = loadVoices(source, { signal: controller.signal })
    source.voices = [alex] // no event

    controller.abort()

    await expect(result).resolves.toEqual([])
  })

  it('gives an empty list when aborted, and cleans up', async () => {
    const source = new FakeSource()
    const controller = new AbortController()
    const result = loadVoices(source, { signal: controller.signal })

    controller.abort()

    await expect(result).resolves.toEqual([])
    expect(source.listeners.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('gives an empty list at once for a signal that is already aborted', async () => {
    const source = new FakeSource()
    const controller = new AbortController()
    controller.abort()

    await expect(loadVoices(source, { signal: controller.signal })).resolves.toEqual([])
    expect(source.listeners.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('still gives voices that are there for an aborted signal', async () => {
    const source = new FakeSource()
    source.voices = [alex]
    const controller = new AbortController()
    controller.abort()

    await expect(loadVoices(source, { signal: controller.signal })).resolves.toEqual([alex])
  })

  it('stops listening to the signal when it is done', async () => {
    const source = new FakeSource()
    const controller = new AbortController()
    const remove = vi.spyOn(controller.signal, 'removeEventListener')
    const result = loadVoices(source, { signal: controller.signal })

    source.announce([alex])
    await result

    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
  })

  it('copes with a browser that throws when asked for voices', async () => {
    const source = new FakeSource()
    source.throwOnRead = true
    const result = loadVoices(source, { timeoutMs: 50 })

    await vi.advanceTimersByTimeAsync(50)

    await expect(result).resolves.toEqual([])
  })

  it('copes with a browser that throws when a listener is removed', async () => {
    const source = new FakeSource()
    source.throwOnRemove = true
    const result = loadVoices(source)

    source.announce([alex])

    await expect(result).resolves.toEqual([alex])
  })

  it('copes with a browser that answers null', async () => {
    const source = new FakeSource()
    source.getVoices = () => null as unknown as VoiceLike[]
    const result = loadVoices(source, { timeoutMs: 10 })

    await vi.advanceTimersByTimeAsync(10)

    await expect(result).resolves.toEqual([])
  })
})

// ── What the browser can do ───────────────────────────────────────────────────

describe('isBrowserVoiceSupported', () => {
  const full: SpeechEnv = {
    speechSynthesis: { speak: () => {}, cancel: () => {} },
    SpeechSynthesisUtterance: function Utterance() {},
  }

  it('needs speak, cancel and an utterance', () => {
    expect(isBrowserVoiceSupported(full)).toBe(true)
  })

  it.each([
    ['no speechSynthesis', { ...full, speechSynthesis: undefined }],
    ['a null speechSynthesis', { ...full, speechSynthesis: null }],
    ['no speak', { ...full, speechSynthesis: { cancel: () => {} } }],
    ['no cancel', { ...full, speechSynthesis: { speak: () => {} } }],
    ['no utterance', { ...full, SpeechSynthesisUtterance: undefined }],
    ['an utterance that is not a function', { ...full, SpeechSynthesisUtterance: {} }],
    ['nothing', {}],
  ])('is false with %s', (_label, env) => {
    expect(isBrowserVoiceSupported(env as SpeechEnv)).toBe(false)
  })
})

describe('isClipPlaybackSupported', () => {
  const full: SpeechEnv = {
    Audio: function Audio() {},
    URL: { createObjectURL: () => '', revokeObjectURL: () => {} },
  }

  it('needs Audio and object URLs', () => {
    expect(isClipPlaybackSupported(full)).toBe(true)
  })

  it.each([
    ['no Audio', { ...full, Audio: undefined }],
    ['no URL', { ...full, URL: undefined }],
    ['a null URL', { ...full, URL: null }],
    ['no createObjectURL', { ...full, URL: { revokeObjectURL: () => {} } }],
    ['no revokeObjectURL', { ...full, URL: { createObjectURL: () => '' } }],
    ['nothing', {}],
  ])('is false with %s', (_label, env) => {
    expect(isClipPlaybackSupported(env as SpeechEnv)).toBe(false)
  })
})

describe('isPlayBlocked', () => {
  it('is true for NotAllowedError, which is the autoplay rule', () => {
    expect(isPlayBlocked(named('NotAllowedError'))).toBe(true)
  })

  it.each(['NotSupportedError', 'AbortError', 'EncodingError', 'Error', ''])(
    'is false for %p',
    (name) => {
      expect(isPlayBlocked(named(name))).toBe(false)
    },
  )

  it.each([null, undefined, 'NotAllowedError', 5, {}])('is false for %p', (value) => {
    expect(isPlayBlocked(value)).toBe(false)
  })
})

describe('speechErrorKind', () => {
  it.each(['canceled', 'interrupted'])('treats %s as the app stopping the speech', (code) => {
    expect(speechErrorKind(code)).toBe('cancelled')
  })

  it('treats not-allowed as the autoplay rule', () => {
    expect(speechErrorKind('not-allowed')).toBe('blocked')
  })

  it.each([
    'audio-busy',
    'audio-hardware',
    'network',
    'synthesis-unavailable',
    'synthesis-failed',
    'language-unavailable',
    'voice-unavailable',
    'text-too-long',
    'invalid-argument',
    'something-new',
    '',
  ])('treats %p as a failure', (code) => {
    expect(speechErrorKind(code)).toBe('failed')
  })

  it('treats a missing code as a failure', () => {
    expect(speechErrorKind(undefined)).toBe('failed')
    expect(speechErrorKind(null)).toBe('failed')
  })
})

// ── Clips already fetched ─────────────────────────────────────────────────────

const clip = (bytes: number) => new Blob([new Uint8Array(bytes)])

describe('createClipStore', () => {
  it('starts empty', () => {
    const store = createClipStore()

    expect(store.size).toBe(0)
    expect(store.bytes).toBe(0)
    expect(store.get('a')).toBeUndefined()
  })

  it('gives back the clip it was given', () => {
    const store = createClipStore()
    const a = clip(10)

    store.set('a', a)

    expect(store.get('a')).toBe(a)
    expect(store.size).toBe(1)
    expect(store.bytes).toBe(10)
  })

  it('keeps clips apart by key', () => {
    const store = createClipStore()
    const a = clip(1)
    const b = clip(2)

    store.set('s1:0', a)
    store.set('s2:0', b)

    expect(store.get('s1:0')).toBe(a)
    expect(store.get('s2:0')).toBe(b)
    expect(store.get('s1:1')).toBeUndefined()
  })

  it('replaces the clip for a key it already has', () => {
    const store = createClipStore()
    const newer = clip(5)

    store.set('a', clip(10))
    store.set('a', newer)

    expect(store.get('a')).toBe(newer)
    expect(store.size).toBe(1)
    expect(store.bytes).toBe(5)
  })

  it('drops the oldest clip when there are too many', () => {
    const store = createClipStore(3)

    for (const key of ['a', 'b', 'c', 'd']) store.set(key, clip(1))

    expect(store.size).toBe(3)
    expect(store.get('a')).toBeUndefined()
    expect(store.get('d')).toBeDefined()
  })

  it('counts a clip that is read as the newest', () => {
    const store = createClipStore(3)
    for (const key of ['a', 'b', 'c']) store.set(key, clip(1))

    store.get('a')
    store.set('d', clip(1))

    expect(store.get('a')).toBeDefined()
    expect(store.get('b')).toBeUndefined()
  })

  it('counts a clip that is set again as the newest', () => {
    const store = createClipStore(3)
    for (const key of ['a', 'b', 'c']) store.set(key, clip(1))

    store.set('a', clip(1))
    store.set('d', clip(1))

    expect(store.get('a')).toBeDefined()
    expect(store.get('b')).toBeUndefined()
  })

  it('does not count a missing key as a use', () => {
    const store = createClipStore(2)
    store.set('a', clip(1))
    store.set('b', clip(1))

    store.get('zzz')
    store.set('c', clip(1))

    expect(store.get('a')).toBeUndefined()
  })

  it('drops the oldest clips when they add up to too many bytes', () => {
    const store = createClipStore(10, 100)

    store.set('a', clip(40))
    store.set('b', clip(40))
    store.set('c', clip(40))

    expect(store.get('a')).toBeUndefined()
    expect(store.get('b')).toBeDefined()
    expect(store.get('c')).toBeDefined()
    expect(store.bytes).toBe(80)
  })

  it('drops several old clips for one big one', () => {
    const store = createClipStore(10, 100)
    for (const key of ['a', 'b', 'c']) store.set(key, clip(30))

    store.set('big', clip(90))

    expect(store.size).toBe(1)
    expect(store.get('big')).toBeDefined()
    expect(store.bytes).toBe(90)
  })

  it('keeps a clip that is exactly at the byte limit', () => {
    const store = createClipStore(10, 100)

    store.set('a', clip(100))

    expect(store.get('a')).toBeDefined()
  })

  it('does not keep a clip bigger than the byte limit, and keeps the others', () => {
    const store = createClipStore(10, 100)
    store.set('a', clip(10))

    store.set('huge', clip(101))

    expect(store.get('huge')).toBeUndefined()
    expect(store.get('a')).toBeDefined()
    expect(store.bytes).toBe(10)
  })

  it('does not keep an old clip for a key whose new clip is too big', () => {
    const store = createClipStore(10, 100)
    store.set('a', clip(10))

    store.set('a', clip(500))

    expect(store.get('a')).toBeUndefined()
    expect(store.bytes).toBe(0)
  })

  it('keeps nothing when it is allowed no clips', () => {
    const store = createClipStore(0)

    store.set('a', clip(1))

    expect(store.size).toBe(0)
    expect(store.get('a')).toBeUndefined()
  })

  it('keeps track of the bytes through every change', () => {
    const store = createClipStore(2, 1000)

    store.set('a', clip(10))
    store.set('b', clip(20))
    store.set('c', clip(30)) // pushes a out
    store.set('b', clip(5))

    expect(store.bytes).toBe(35)
    store.clear()
    expect(store.bytes).toBe(0)
  })

  it('forgets one clip on delete, and keeps the others', () => {
    const store = createClipStore()
    const b = clip(2)
    store.set('a', clip(1))
    store.set('b', b)

    store.delete('a')

    expect(store.get('a')).toBeUndefined()
    expect(store.get('b')).toBe(b)
    expect(store.size).toBe(1)
    expect(store.bytes).toBe(2)
  })

  it('does nothing when it deletes a clip it does not have', () => {
    const store = createClipStore()
    store.set('a', clip(3))

    store.delete('zzz')

    expect(store.size).toBe(1)
    expect(store.bytes).toBe(3)
  })

  it('empties on clear', () => {
    const store = createClipStore()
    store.set('a', clip(1))
    store.set('b', clip(1))

    store.clear()

    expect(store.size).toBe(0)
    expect(store.bytes).toBe(0)
    expect(store.get('a')).toBeUndefined()
  })

  it('can be used again after clear', () => {
    const store = createClipStore()
    store.set('a', clip(1))
    store.clear()

    const b = clip(2)
    store.set('b', b)

    expect(store.get('b')).toBe(b)
  })

  it('has the defaults of 8 clips and 8 MiB', () => {
    const store = createClipStore()

    for (let i = 0; i < 12; i += 1) store.set(`k${i}`, clip(1))
    expect(store.size).toBe(8)

    const other = createClipStore()
    other.set('a', clip(5 * 1024 * 1024))
    other.set('b', clip(5 * 1024 * 1024))
    expect(other.size).toBe(1)
  })

  it('is separate from every other store', () => {
    const one = createClipStore()
    const two = createClipStore()

    one.set('a', clip(1))

    expect(two.get('a')).toBeUndefined()
  })
})