import { describe, expect, it } from 'vitest'
import type { DeliveryAnswer, DeliveryNumbers, DeliveryReport } from '../services/api'
import {
  PACE_HINT,
  PACE_TOO_SHORT,
  PACE_TOO_SHORT_WHY,
  answerLabel,
  describeAnswer,
  describeFillers,
  describePace,
  describePauses,
  describeScope,
  fillerList,
  formatSeconds,
  readReport,
} from './deliveryFormat'

// ── Made-up numbers ───────────────────────────────────────────────────────────

const numbers = (change: Partial<DeliveryNumbers> = {}): DeliveryNumbers => ({
  words: 120,
  speaking_seconds: 50,
  pace_wpm: 144,
  fillers: { um: 4, 'you know': 2 },
  filler_count: 6,
  filler_per_100: 5,
  long_pauses: 2,
  longest_pause_seconds: 3.2,
  ...change,
})

const answer = (n: number, change: Partial<DeliveryNumbers> = {}): DeliveryAnswer => ({
  answer: n,
  ...numbers(change),
})

const report = (change: Partial<DeliveryReport> = {}): DeliveryReport => ({
  answers_spoken: 2,
  answers_total: 4,
  overall: numbers(),
  per_answer: [answer(1), answer(3)],
  ...change,
})

/** A report as the network could give it: any part of it can be wrong. */
const wire = (change: Record<string, unknown> = {}): unknown => ({ ...report(), ...change })

// ── readReport ────────────────────────────────────────────────────────────────

describe('readReport: a good report', () => {
  it('is kept as it is', () => {
    expect(readReport(report())).toEqual(report())
  })

  it('keeps nulls where nothing could be worked out', () => {
    const empty = numbers({
      pace_wpm: null,
      filler_per_100: null,
      longest_pause_seconds: null,
      fillers: {},
      filler_count: 0,
      long_pauses: 0,
    })

    expect(readReport(report({ overall: empty }))?.overall).toEqual(empty)
  })

  it('puts the answers in order', () => {
    const read = readReport(report({ per_answer: [answer(3), answer(1), answer(2)] }))

    expect(read?.per_answer.map((a) => a.answer)).toEqual([1, 2, 3])
  })

  it('works with no per-answer list at all', () => {
    expect(readReport(wire({ per_answer: undefined }))?.per_answer).toEqual([])
    expect(readReport(wire({ per_answer: 'x' }))?.per_answer).toEqual([])
  })

  it('does not change what it was given', () => {
    const given = report({ per_answer: [answer(3), answer(1)] })
    const copy = structuredClone(given)

    readReport(given)

    expect(given).toEqual(copy)
  })
})

describe('readReport: nothing to show', () => {
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['a string', 'delivery'],
    ['a number', 3],
    ['a list', []],
    ['an empty object', {}],
  ])('gives null for %s', (_name, raw) => {
    expect(readReport(raw)).toBeNull()
  })

  it('gives null when no answer was spoken', () => {
    expect(readReport(wire({ answers_spoken: 0 }))).toBeNull()
  })

  it.each([
    ['text', '2'],
    ['a fraction', 1.5],
    ['negative', -1],
    ['null', null],
    ['missing', undefined],
  ])('gives null when answers_spoken is %s', (_name, value) => {
    expect(readReport(wire({ answers_spoken: value }))).toBeNull()
  })

  it.each([
    ['text', '4'],
    ['a fraction', 4.5],
    ['negative', -4],
    ['null', null],
    ['missing', undefined],
  ])('gives null when answers_total is %s', (_name, value) => {
    expect(readReport(wire({ answers_total: value }))).toBeNull()
  })

  it('gives null when there are no words in the spoken answers', () => {
    expect(readReport(report({ overall: numbers({ words: 0 }) }))).toBeNull()
  })

  it('shows one word', () => {
    expect(readReport(report({ overall: numbers({ words: 1 }) }))).not.toBeNull()
  })

  it('gives null when overall is missing or null', () => {
    expect(readReport(wire({ overall: undefined }))).toBeNull()
    expect(readReport(wire({ overall: null }))).toBeNull()
  })
})

describe('readReport: numbers that cannot be used', () => {
  // Each change makes the numbers of the overall block unusable.
  const bad: [string, Record<string, unknown>][] = [
    ['words as text', { words: '120' }],
    ['words as a fraction', { words: 1.5 }],
    ['negative words', { words: -3 }],
    ['words as Infinity', { words: Infinity }],
    ['missing words', { words: undefined }],
    ['speaking_seconds as text', { speaking_seconds: '50' }],
    ['negative speaking_seconds', { speaking_seconds: -1 }],
    ['speaking_seconds NaN', { speaking_seconds: NaN }],
    ['speaking_seconds Infinity', { speaking_seconds: Infinity }],
    ['pace as text', { pace_wpm: '144' }],
    ['pace of zero', { pace_wpm: 0 }],
    ['negative pace', { pace_wpm: -5 }],
    ['pace NaN', { pace_wpm: NaN }],
    ['pace missing', { pace_wpm: undefined }],
    ['fillers as a list', { fillers: ['um'] }],
    ['fillers as null', { fillers: null }],
    ['a filler count as text', { fillers: { um: '4' } }],
    ['a negative filler count', { fillers: { um: -1 } }],
    ['a fractional filler count', { fillers: { um: 1.5 } }],
    ['filler_count as text', { filler_count: '6' }],
    ['negative filler_count', { filler_count: -6 }],
    ['filler_per_100 as text', { filler_per_100: '5' }],
    ['negative filler_per_100', { filler_per_100: -1 }],
    ['filler_per_100 missing', { filler_per_100: undefined }],
    ['long_pauses as text', { long_pauses: '2' }],
    ['negative long_pauses', { long_pauses: -2 }],
    ['fractional long_pauses', { long_pauses: 0.5 }],
    ['longest pause as text', { longest_pause_seconds: '3' }],
    ['negative longest pause', { longest_pause_seconds: -3 }],
    ['longest pause missing', { longest_pause_seconds: undefined }],
    ['longest pause Infinity', { longest_pause_seconds: Infinity }],
    ['filler_per_100 Infinity', { filler_per_100: Infinity }],
  ]

  it.each(bad)('gives null for the overall numbers with %s', (_name, change) => {
    expect(readReport(wire({ overall: { ...numbers(), ...change } }))).toBeNull()
  })

  it.each(bad)('leaves out an answer with %s and keeps the others', (_name, change) => {
    const read = readReport(wire({ per_answer: [answer(1), { ...answer(2), ...change }, answer(3)] }))

    expect(read?.per_answer.map((a) => a.answer)).toEqual([1, 3])
  })

  it('accepts zero for every count and for the seconds', () => {
    const zero = numbers({
      words: 5,
      speaking_seconds: 0,
      filler_count: 0,
      fillers: {},
      filler_per_100: 0,
      long_pauses: 0,
    })

    expect(readReport(report({ overall: zero }))?.overall).toEqual(zero)
  })
})

describe('readReport: the answers inside it', () => {
  it.each([
    ['zero', 0],
    ['negative', -1],
    ['text', '2'],
    ['a fraction', 2.5],
    ['null', null],
    ['missing', undefined],
  ])('leaves out an answer whose number is %s', (_name, value) => {
    const read = readReport(wire({ per_answer: [answer(1), { ...answer(2), answer: value }] }))

    expect(read?.per_answer.map((a) => a.answer)).toEqual([1])
  })

  it('keeps the first of two answers with the same number', () => {
    const read = readReport(
      report({ per_answer: [answer(1, { words: 50 }), answer(1, { words: 99 })] }),
    )

    expect(read?.per_answer).toHaveLength(1)
    expect(read?.per_answer[0]!.words).toBe(50)
  })

  it.each([null, 'x', 4, [], undefined])('leaves out an answer that is %p', (item) => {
    const read = readReport(wire({ per_answer: [answer(1), item] }))

    expect(read?.per_answer.map((a) => a.answer)).toEqual([1])
  })
})

describe('readReport: the total', () => {
  it('is never smaller than the spoken answers', () => {
    expect(readReport(wire({ answers_spoken: 3, answers_total: 2 }))?.answers_total).toBe(3)
  })

  it('is kept when it is larger', () => {
    expect(readReport(wire({ answers_spoken: 2, answers_total: 6 }))?.answers_total).toBe(6)
  })

  it('may be equal', () => {
    expect(readReport(wire({ answers_spoken: 2, answers_total: 2 }))?.answers_total).toBe(2)
  })
})

describe('readReport: the filler list', () => {
  it('drops names with a count of zero', () => {
    const read = readReport(report({ overall: numbers({ fillers: { um: 2, uh: 0 } }) }))

    expect(read?.overall.fillers).toEqual({ um: 2 })
  })

  it('drops a name that is empty or too long, and keeps the rest', () => {
    const fillers = { '': 1, '   ': 1, ['x'.repeat(31)]: 1, [`${'y'.repeat(30)}`]: 1, um: 2 }
    const read = readReport(report({ overall: numbers({ fillers }) }))

    expect(Object.keys(read!.overall.fillers).sort()).toEqual(['y'.repeat(30), 'um'].sort())
  })

  it('keeps at most twelve names', () => {
    const fillers = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`f${i}`, 1]))
    const read = readReport(report({ overall: numbers({ fillers }) }))

    expect(Object.keys(read!.overall.fillers)).toHaveLength(12)
  })

  it('does not trust the object to be a plain one: a list is refused', () => {
    expect(readReport(report({ overall: numbers({ fillers: [] as never }) }))).toBeNull()
  })
})

// ── Words for the numbers ─────────────────────────────────────────────────────

describe('formatSeconds', () => {
  it.each([
    [0, '0 seconds'],
    [1, '1 second'],
    [1.04, '1 second'],
    [1.5, '1.5 seconds'],
    [2, '2 seconds'],
    [3.24, '3.2 seconds'],
    [3.25, '3.3 seconds'],
    [9.96, '10 seconds'],
    [10.4, '10 seconds'],
    [14.6, '15 seconds'],
    [125, '125 seconds'],
  ])('writes %p as %p', (value, text) => {
    expect(formatSeconds(value)).toBe(text)
  })
})

describe('describePace', () => {
  it('gives the pace in words a minute, with the guide under it', () => {
    expect(describePace(numbers({ pace_wpm: 144 }))).toEqual({
      headline: '144 words a minute',
      detail: PACE_HINT,
    })
  })

  it('says it is too short to tell, and why, when there is no pace', () => {
    expect(describePace(numbers({ pace_wpm: null }))).toEqual({
      headline: PACE_TOO_SHORT,
      detail: PACE_TOO_SHORT_WHY,
    })
  })

  it('does not give the guide when there is no pace', () => {
    expect(describePace(numbers({ pace_wpm: null })).detail).not.toBe(PACE_HINT)
  })

  it('does not call any pace good or bad', () => {
    for (const pace of [40, 144, 290]) {
      expect(describePace(numbers({ pace_wpm: pace })).headline).toBe(`${pace} words a minute`)
    }
  })
})

describe('fillerList', () => {
  it('puts the most said first, with the count', () => {
    expect(fillerList({ uh: 1, um: 4, 'you know': 2 })).toBe('um ×4, you know ×2, uh ×1')
  })

  it('puts names with the same count in alphabetical order', () => {
    expect(fillerList({ uh: 2, er: 2, um: 2 })).toBe('er ×2, uh ×2, um ×2')
  })

  it('shows the first three and counts the rest', () => {
    expect(fillerList({ um: 5, uh: 4, er: 3, ah: 2, hmm: 1 })).toBe('um ×5, uh ×4, er ×3 and 2 more')
  })

  it('shows exactly three with no "more"', () => {
    expect(fillerList({ um: 5, uh: 4, er: 3 })).toBe('um ×5, uh ×4, er ×3')
  })

  it('respects another limit', () => {
    expect(fillerList({ um: 5, uh: 4 }, 1)).toBe('um ×5 and 1 more')
  })

  it('gives null when there is nothing to list', () => {
    expect(fillerList({})).toBeNull()
    expect(fillerList({ um: 0 })).toBeNull()
  })
})

describe('describeFillers', () => {
  it('says none were heard, with no "at least"', () => {
    expect(describeFillers(numbers({ filler_count: 0, fillers: {}, filler_per_100: 0 }))).toEqual({
      headline: 'None heard',
      detail: null,
    })
  })

  it('says "at least" and gives the rate and the names', () => {
    expect(describeFillers(numbers())).toEqual({
      headline: 'At least 6',
      detail: 'about 5 for every 100 words. um ×4, you know ×2',
    })
  })

  it('writes the rate with one decimal when it is small', () => {
    const text = describeFillers(numbers({ filler_per_100: 2.56 })).detail
    expect(text).toContain('about 2.6 for every 100 words')
  })

  it('writes a large rate as a whole number', () => {
    const text = describeFillers(numbers({ filler_per_100: 12.4 })).detail
    expect(text).toContain('about 12 for every 100 words')
  })

  it('leaves out the rate when it is not known', () => {
    expect(describeFillers(numbers({ filler_per_100: null })).detail).toBe('um ×4, you know ×2')
  })

  it('leaves out the names when there are none', () => {
    expect(describeFillers(numbers({ fillers: {} })).detail).toBe('about 5 for every 100 words')
  })

  it('has no detail when it knows neither', () => {
    expect(describeFillers(numbers({ filler_per_100: null, fillers: {} })).detail).toBeNull()
  })

  it('uses the count it was given for the headline', () => {
    expect(describeFillers(numbers({ filler_count: 9 })).headline).toBe('At least 9')
  })
})

describe('describePauses', () => {
  it('says there were none', () => {
    expect(describePauses(numbers({ long_pauses: 0, longest_pause_seconds: null }))).toEqual({
      headline: 'No long pauses',
      detail: null,
    })
  })

  it('says "pause" for one, and that it lasted', () => {
    expect(describePauses(numbers({ long_pauses: 1, longest_pause_seconds: 2 }))).toEqual({
      headline: '1 long pause',
      detail: 'It lasted 2 seconds',
    })
  })

  it('says "pauses" for more, and gives the longest', () => {
    expect(describePauses(numbers({ long_pauses: 2, longest_pause_seconds: 3.2 }))).toEqual({
      headline: '2 long pauses',
      detail: 'The longest lasted 3.2 seconds',
    })
  })

  it('has no detail when the longest is not known', () => {
    expect(describePauses(numbers({ long_pauses: 3, longest_pause_seconds: null })).detail).toBeNull()
  })
})

describe('describeScope', () => {
  it('says which answers of the interview were spoken', () => {
    expect(describeScope(report({ answers_spoken: 2, answers_total: 6 }))).toBe(
      'From the 2 of 6 answers you spoke.',
    )
  })

  it('says "all" when every answer was spoken', () => {
    expect(describeScope(report({ answers_spoken: 4, answers_total: 4 }))).toBe(
      'From all 4 answers you spoke.',
    )
  })

  it('says "the answer" for an interview of one', () => {
    expect(describeScope(report({ answers_spoken: 1, answers_total: 1 }))).toBe(
      'From the answer you spoke.',
    )
  })

  it('says "1 of 6" for one spoken answer in a longer interview', () => {
    expect(describeScope(report({ answers_spoken: 1, answers_total: 6 }))).toBe(
      'From the 1 of 6 answers you spoke.',
    )
  })
})

describe('answerLabel and describeAnswer', () => {
  it('numbers the answer', () => {
    expect(answerLabel(answer(3))).toBe('Answer 3')
  })

  it('gives the three numbers in one line', () => {
    expect(describeAnswer(numbers({ pace_wpm: 142, filler_count: 3, long_pauses: 1 }))).toBe(
      '142 words a minute · at least 3 fillers · 1 long pause',
    )
  })

  it('uses the singular for one filler', () => {
    expect(describeAnswer(numbers({ filler_count: 1 }))).toContain('at least 1 filler ·')
  })

  it('says when there is nothing to report', () => {
    expect(
      describeAnswer(numbers({ pace_wpm: null, filler_count: 0, long_pauses: 0 })),
    ).toBe('pace too short to tell · no fillers heard · no long pauses')
  })
})