// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DeliveryAnswer, DeliveryNumbers, DeliveryReport } from '../services/api'
import {
  FILLERS_LOWER_BOUND,
  METHOD_NOTE,
  NOT_SCORED,
  PACE_HINT,
  PACE_TOO_SHORT,
  PAUSE_RULE,
} from './deliveryFormat'
import DeliveryCard from './DeliveryCard'

afterEach(cleanup)

// ── Made-up reports ───────────────────────────────────────────────────────────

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
  per_answer: [answer(1, { pace_wpm: 150 }), answer(3, { pace_wpm: 130 })],
  ...change,
})

const show = (delivery: unknown) => render(<DeliveryCard delivery={delivery} />)

const byAnswer = () => screen.queryByRole('button', { name: 'By answer' })

// ── Nothing to show ───────────────────────────────────────────────────────────

describe('when there is nothing to show', () => {
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['a string', 'delivery'],
    ['an empty object', {}],
    ['a list', []],
    ['no spoken answer', report({ answers_spoken: 0 })],
    ['no words', report({ overall: numbers({ words: 0 }) })],
    ['numbers that are not numbers', report({ overall: numbers({ words: '9' as never }) })],
  ])('shows nothing for %s', (_name, delivery) => {
    const { container } = show(delivery)

    expect(container.firstChild).toBeNull()
    expect(screen.queryByText('How you sounded')).toBeNull()
  })
})

// ── The card ──────────────────────────────────────────────────────────────────

describe('the card', () => {
  it('has a heading, says where the numbers are from and that they are not scored', () => {
    show(report())

    expect(screen.getByText('How you sounded')).toBeTruthy()
    expect(
      screen.getByText(`From the 2 of 4 answers you spoke. ${NOT_SCORED}`),
    ).toBeTruthy()
  })

  it('is a labelled region', () => {
    show(report())

    const region = screen.getByRole('region', { name: 'How you sounded' })
    expect(region).toBeTruthy()
  })

  it('shows the three numbers of the whole interview', () => {
    show(report())

    expect(screen.getByText('144 words a minute')).toBeTruthy()
    expect(screen.getByText('At least 6')).toBeTruthy()
    expect(screen.getByText('2 long pauses')).toBeTruthy()
  })

  it('labels each number', () => {
    show(report())

    expect(screen.getByText('Pace')).toBeTruthy()
    expect(screen.getByText('Filler words')).toBeTruthy()
    expect(screen.getByText('Pauses')).toBeTruthy()
  })

  it('pairs each label with its number as a list of terms', () => {
    show(report())

    expect(screen.getAllByRole('term').map((t) => t.textContent)).toEqual([
      'Pace',
      'Filler words',
      'Pauses',
    ])
    expect(screen.getAllByRole('definition')).toHaveLength(3)
  })

  it('gives the pace guide, the filler caution, the pause rule and the method note', () => {
    show(report())

    expect(screen.getByText(PACE_HINT)).toBeTruthy()
    expect(screen.getByText(FILLERS_LOWER_BOUND)).toBeTruthy()
    expect(screen.getByText(PAUSE_RULE)).toBeTruthy()
    expect(screen.getByText(METHOD_NOTE)).toBeTruthy()
  })

  it('gives the rate and the names of the fillers', () => {
    show(report())

    expect(screen.getByText('about 5 for every 100 words. um ×4, you know ×2')).toBeTruthy()
  })

  it('gives the longest pause', () => {
    show(report())

    expect(screen.getByText('The longest lasted 3.2 seconds')).toBeTruthy()
  })

  it('says the whole interview was spoken when it was', () => {
    show(report({ answers_spoken: 4, answers_total: 4 }))

    expect(screen.getByText(`From all 4 answers you spoke. ${NOT_SCORED}`)).toBeTruthy()
  })
})

describe('numbers that are missing or zero', () => {
  it('says the pace is too short to tell, and why', () => {
    show(report({ overall: numbers({ pace_wpm: null }) }))

    expect(screen.getByText(PACE_TOO_SHORT)).toBeTruthy()
    expect(screen.getByText('A pace needs at least 10 words and 5 seconds of speech.')).toBeTruthy()
    expect(screen.queryByText(PACE_HINT)).toBeNull()
  })

  it('says no filler was heard, and still warns there may be more', () => {
    show(report({ overall: numbers({ filler_count: 0, fillers: {}, filler_per_100: 0 }) }))

    expect(screen.getByText('None heard')).toBeTruthy()
    expect(screen.queryByText(/At least/)).toBeNull()
    expect(screen.getByText(FILLERS_LOWER_BOUND)).toBeTruthy()
  })

  it('says there were no long pauses, and still gives the rule', () => {
    show(report({ overall: numbers({ long_pauses: 0, longest_pause_seconds: null }) }))

    expect(screen.getByText('No long pauses')).toBeTruthy()
    expect(screen.queryByText(/longest lasted/i)).toBeNull()
    expect(screen.getByText(PAUSE_RULE)).toBeTruthy()
  })

  it('says "pause" for one pause', () => {
    show(report({ overall: numbers({ long_pauses: 1, longest_pause_seconds: 2 }) }))

    expect(screen.getByText('1 long pause')).toBeTruthy()
    expect(screen.getByText('It lasted 2 seconds')).toBeTruthy()
  })
})

describe('no verdict', () => {
  it.each([40, 144, 300])('does not judge a pace of %i words a minute', (pace) => {
    const { container } = show(report({ overall: numbers({ pace_wpm: pace }) }))

    expect(container.textContent).not.toMatch(/too (fast|slow)|good|bad|great|poor|excellent/i)
  })

  it('uses no colour that stands for a score', () => {
    const { container } = show(report())

    const styled = [...container.querySelectorAll<HTMLElement>('[style]')].map((e) => e.style.color)
    expect(styled.filter((c) => c !== '')).toEqual([])
  })
})

// ── By answer ─────────────────────────────────────────────────────────────────

describe('by answer', () => {
  it('is offered when more than one answer was spoken', () => {
    show(report())

    expect(byAnswer()).toBeTruthy()
  })

  it('is not offered for one spoken answer, which would only repeat the numbers', () => {
    show(report({ answers_spoken: 1, per_answer: [answer(2)] }))

    expect(byAnswer()).toBeNull()
    expect(screen.queryByText('Answer 2')).toBeNull()
  })

  it('is not offered when the answers could not be read', () => {
    show({ ...report(), per_answer: [{ answer: 1 }, 'x', null] })

    expect(byAnswer()).toBeNull()
  })

  it('is not offered with no per-answer list', () => {
    show({ ...report(), per_answer: undefined })

    expect(byAnswer()).toBeNull()
  })

  it('starts closed', () => {
    show(report())

    expect(byAnswer()!.getAttribute('aria-expanded')).toBe('false')
    expect(document.getElementById(byAnswer()!.getAttribute('aria-controls')!)!.hidden).toBe(true)
  })

  it('opens to show each answer in one line', () => {
    show(report())

    fireEvent.click(byAnswer()!)

    expect(byAnswer()!.getAttribute('aria-expanded')).toBe('true')
    const list = document.getElementById(byAnswer()!.getAttribute('aria-controls')!)!
    expect(list.hidden).toBe(false)
    expect([...list.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      'Answer 1: 150 words a minute · at least 6 fillers · 2 long pauses',
      'Answer 3: 130 words a minute · at least 6 fillers · 2 long pauses',
    ])
  })

  it('closes again', () => {
    show(report())

    fireEvent.click(byAnswer()!)
    fireEvent.click(byAnswer()!)

    expect(byAnswer()!.getAttribute('aria-expanded')).toBe('false')
    expect(document.getElementById(byAnswer()!.getAttribute('aria-controls')!)!.hidden).toBe(true)
  })

  it('names each answer by its number in the interview, not its place in the list', () => {
    show(report({ per_answer: [answer(2), answer(5)] }))

    fireEvent.click(byAnswer()!)

    expect(screen.getByText('Answer 2')).toBeTruthy()
    expect(screen.getByText('Answer 5')).toBeTruthy()
    expect(screen.queryByText('Answer 1')).toBeNull()
  })

  it('shows the answers in order', () => {
    show(report({ per_answer: [answer(4), answer(1), answer(2)] }))

    fireEvent.click(byAnswer()!)

    const list = document.getElementById(byAnswer()!.getAttribute('aria-controls')!)!
    expect([...list.querySelectorAll('li > span:first-child')].map((e) => e.textContent)).toEqual([
      'Answer 1',
      'Answer 2',
      'Answer 4',
    ])
  })

  it('leaves out an answer that cannot be read and keeps the others', () => {
    show({ ...report(), per_answer: [answer(1), { ...answer(2), pace_wpm: 'fast' }, answer(3)] })

    fireEvent.click(byAnswer()!)

    expect(screen.getByText('Answer 1')).toBeTruthy()
    expect(screen.getByText('Answer 3')).toBeTruthy()
    expect(screen.queryByText('Answer 2')).toBeNull()
  })

  it('says when an answer was too short for a pace or had nothing to report', () => {
    show(
      report({
        per_answer: [
          answer(1, { pace_wpm: null, filler_count: 0, fillers: {}, long_pauses: 0 }),
          answer(2),
        ],
      }),
    )

    fireEvent.click(byAnswer()!)

    expect(
      screen.getByText(': pace too short to tell · no fillers heard · no long pauses'),
    ).toBeTruthy()
  })

  it('turns the arrow over while the list is open', () => {
    show(report())
    const arrow = () => byAnswer()!.querySelector('svg')!

    expect(arrow().getAttribute('class')).not.toContain('rotate-180')
    fireEvent.click(byAnswer()!)
    expect(arrow().getAttribute('class')).toContain('rotate-180')
  })

  it('gives each answer its own key, so React has nothing to warn about', () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {})
    show(report({ per_answer: [answer(1), answer(2), answer(3)] }))
    fireEvent.click(byAnswer()!)

    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('gives two cards on one page their own controls', () => {
    render(
      <>
        <DeliveryCard delivery={report()} />
        <DeliveryCard delivery={report()} />
      </>,
    )

    const [first, second] = screen.getAllByRole('button', { name: 'By answer' })
    expect(first!.getAttribute('aria-controls')).not.toBe(second!.getAttribute('aria-controls'))
    fireEvent.click(first!)
    expect(first!.getAttribute('aria-expanded')).toBe('true')
    expect(second!.getAttribute('aria-expanded')).toBe('false')
  })
})

// ── Safety ────────────────────────────────────────────────────────────────────

describe('what comes from the server is shown as text', () => {
  it('does not turn a filler name into markup', () => {
    const { container } = show(
      report({ overall: numbers({ fillers: { '<b>x</b>': 2 }, filler_count: 2 }) }),
    )

    expect(container.querySelector('b')).toBeNull()
    expect(container.textContent).toContain('<b>x</b> ×2')
  })

  it('does not change the report it was given', () => {
    const given = report({ per_answer: [answer(3), answer(1)] })
    const copy = structuredClone(given)

    show(given)

    expect(given).toEqual(copy)
  })

  it('keeps its open state when the same report comes again', () => {
    const view = show(report())
    fireEvent.click(byAnswer()!)

    view.rerender(<DeliveryCard delivery={report()} />)

    expect(byAnswer()!.getAttribute('aria-expanded')).toBe('true')
  })
})

// ── Keyboard and screen reader (task 13) ──────────────────────────────────────
//
// jsdom turns no Enter or Space into a click, so "works with Enter and Space" is shown by
// the control being a real button. That the ring shows is checked by hand.

describe('the card with a keyboard and a screen reader', () => {
  const classesOf = (el: Element) => (el.getAttribute('class') ?? '').split(/\s+/)
  const tabbable = (root: ParentNode) =>
    root.querySelectorAll('button:not([disabled]), a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])')

  it('has a level 2 heading that names the region', () => {
    show(report())

    const heading = screen.getByRole('heading', { level: 2, name: 'How you sounded' })

    expect(screen.getByRole('region', { name: 'How you sounded' }).getAttribute('aria-labelledby')).toBe(
      heading.id,
    )
  })

  it('has a single stop for the keyboard: the By answer button', () => {
    show(report())

    expect([...tabbable(screen.getByTestId('delivery-card'))]).toEqual([byAnswer()])
  })

  it('has no stop at all when there is no By answer button', () => {
    show(report({ answers_spoken: 1, per_answer: [answer(2)] }))

    expect(tabbable(screen.getByTestId('delivery-card')).length).toBe(0)
  })

  it('keeps the answers out of the keyboard\'s way while they are hidden, and open to reading when shown', () => {
    show(report())
    const list = document.getElementById(byAnswer()!.getAttribute('aria-controls')!)!
    expect(list.hidden).toBe(true)

    fireEvent.click(byAnswer()!)

    expect(list.hidden).toBe(false)
    expect(tabbable(list).length).toBe(0)
  })

  it('is a real button, so Enter and Space work, and it cannot submit a form', () => {
    show(report())

    expect(byAnswer()!.tagName).toBe('BUTTON')
    expect(byAnswer()!.getAttribute('type')).toBe('button')
    expect(byAnswer()!.getAttribute('role')).toBeNull()
  })

  it('shows a focus ring and is 44 px', () => {
    show(report())

    const c = classesOf(byAnswer()!)

    expect(c).toContain('focus-visible:outline')
    expect(c).toContain('focus-visible:outline-2')
    expect(c).toContain('focus-visible:outline-[#7CFFC4]')
    expect(c).toContain('min-h-[44px]')
    expect(c).toContain('min-w-[44px]')
  })

  it('hides the arrow from a screen reader and does not turn it when motion is not welcome', () => {
    show(report())

    const arrow = byAnswer()!.querySelector('svg')!

    expect(arrow.getAttribute('aria-hidden')).toBe('true')
    expect(classesOf(arrow)).toContain('motion-reduce:transition-none')
  })

  it('is named by what it does, not by the arrow', () => {
    show(report())

    expect(byAnswer()!.textContent).toBe('By answer')
  })
})