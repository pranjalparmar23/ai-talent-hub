// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { AxiosResponse } from 'axios'
import toast from 'react-hot-toast'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  candidateAPI,
  type DeliveryNumbers,
  type DeliveryReport,
  type InterviewFeedback as Feedback,
} from '../services/api'
import InterviewFeedback from './InterviewFeedback'

vi.mock('react-hot-toast', () => ({ default: Object.assign(vi.fn(), { error: vi.fn() }) }))

// ── Helpers ───────────────────────────────────────────────────────────────────

// Opt in to the next router version's behaviour, which also keeps its warnings out of the test output.
const ROUTER_FUTURE = { v7_startTransition: true, v7_relativeSplatPath: true }
const SESSION = 's1'

const numbers = (change: Partial<DeliveryNumbers> = {}): DeliveryNumbers => ({
  words: 120,
  speaking_seconds: 50,
  pace_wpm: 144,
  fillers: { um: 4 },
  filler_count: 4,
  filler_per_100: 3.3,
  long_pauses: 1,
  longest_pause_seconds: 2.4,
  ...change,
})

const delivery = (change: Partial<DeliveryReport> = {}): DeliveryReport => ({
  answers_spoken: 2,
  answers_total: 4,
  overall: numbers(),
  per_answer: [
    { answer: 1, ...numbers() },
    { answer: 2, ...numbers({ pace_wpm: 120 }) },
  ],
  ...change,
})

const feedback = (change: Partial<Feedback> = {}): Feedback => ({
  scores: { communication: 8, technical_knowledge: 7, problem_solving: 6, confidence: 9 },
  overall_score: 7.5,
  strengths: ['Clear structure'],
  improvements: ['Give a number'],
  summary: 'A solid interview.',
  parse_error: false,
  ...change,
})

const ok = <T,>(data: T) => ({ data }) as AxiosResponse<T>

async function open(data: Feedback | Error = feedback()) {
  const get = vi.spyOn(candidateAPI, 'getInterviewFeedback')
  if (data instanceof Error) get.mockRejectedValue(data)
  else get.mockResolvedValue(ok(data))
  const view = render(
    <MemoryRouter initialEntries={[`/candidate/interview/${SESSION}/feedback`]} future={ROUTER_FUTURE}>
      <Routes>
        <Route path="/candidate/interview/:sessionId/feedback" element={<InterviewFeedback />} />
        <Route path="/candidate/interview/:sessionId" element={<p>Interview page</p>} />
        <Route path="/candidate/interview" element={<p>Interview setup page</p>} />
        <Route path="/candidate" element={<p>Dashboard page</p>} />
      </Routes>
    </MemoryRouter>,
  )
  return { ...view, get }
}

const card = () => screen.queryByTestId('delivery-card')

beforeEach(() => {
  vi.mocked(toast.error).mockClear()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

// ── The page ──────────────────────────────────────────────────────────────────

describe('loading the feedback', () => {
  it('asks for the feedback of this interview and waits', async () => {
    const { get } = await open()

    expect(screen.getByText('Reviewing your interview…')).toBeTruthy()
    await screen.findByText('Overall score')
    expect(get).toHaveBeenCalledWith(SESSION)
  })

  it('shows the scores, the summary and the two lists', async () => {
    await open()

    expect(await screen.findByText('7.5')).toBeTruthy()
    expect(screen.getByText('A solid interview.')).toBeTruthy()
    expect(screen.getByText('Clear structure')).toBeTruthy()
    expect(screen.getByText('Give a number')).toBeTruthy()
    expect(screen.getByText('Communication')).toBeTruthy()
  })

  it('says it could not score the interview when the review was not usable, and tries again', async () => {
    const { get } = await open(feedback({ parse_error: true }))

    expect(await screen.findByText("We couldn't score this one.")).toBeTruthy()
    get.mockResolvedValue(ok(feedback()))
    fireEvent.click(screen.getByRole('button', { name: /Try again/ }))

    expect(await screen.findByText('Overall score')).toBeTruthy()
    expect(get).toHaveBeenCalledTimes(2)
  })

  it('says so, and shows the error, when the call fails', async () => {
    await open(new Error('down'))

    expect(await screen.findByText("We couldn't score this one.")).toBeTruthy()
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it('does not show the delivery card when the review could not be read', async () => {
    await open(feedback({ parse_error: true, delivery: delivery() }))

    await screen.findByText("We couldn't score this one.")
    expect(card()).toBeNull()
  })
})

// ── The delivery card on the page ─────────────────────────────────────────────

describe('the delivery card', () => {
  it('is on the page when answers were spoken', async () => {
    await open(feedback({ delivery: delivery() }))

    expect(await screen.findByText('How you sounded')).toBeTruthy()
    expect(screen.getByText('144 words a minute')).toBeTruthy()
  })

  it.each([
    ['null', null],
    ['missing', undefined],
  ])('is not on the page when delivery is %s (an interview that was typed)', async (_name, value) => {
    await open(feedback({ delivery: value }))

    await screen.findByText('Overall score')
    expect(card()).toBeNull()
    expect(screen.queryByText('How you sounded')).toBeNull()
  })

  it('is not on the page when the report is not usable, and the rest of the page still is', async () => {
    await open(feedback({ delivery: { answers_spoken: 'two' } as never }))

    await screen.findByText('Overall score')
    expect(card()).toBeNull()
    expect(screen.getByText('Clear structure')).toBeTruthy()
  })

  it('comes after the breakdown and before what worked', async () => {
    await open(feedback({ delivery: delivery() }))

    const breakdown = await screen.findByText('Breakdown')
    const sounded = screen.getByText('How you sounded')
    const worked = screen.getByText('What worked')
    const before = (a: Node, b: Node) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
    expect(before(breakdown, sounded)).toBe(true)
    expect(before(sounded, worked)).toBe(true)
  })

  it('does not change the scores or the lists', async () => {
    const view = await open(feedback({ delivery: null }))
    await screen.findByText('Overall score')
    const without = view.container.querySelectorAll('section').length
    cleanup()

    await open(feedback({ delivery: delivery() }))
    await screen.findByText('How you sounded')

    expect(screen.getByText('7.5')).toBeTruthy()
    expect(screen.getByText('Clear structure')).toBeTruthy()
    expect(document.querySelectorAll('section').length).toBe(without + 1)
  })

  it('says the numbers are not part of the score', async () => {
    await open(feedback({ delivery: delivery() }))

    expect(await screen.findByText(/Not part of your score\./)).toBeTruthy()
  })
})

// ── Keyboard, headings and titles (task 13) ───────────────────────────────────
//
// jsdom cannot run a screen reader or draw a focus ring, so these check what the page gives
// one: headings, landmarks, tab order, where focus lands, names and the page title. How it
// sounds and looks is part of the manual check in docs/architecture/voice.md.

const classesOf = (el: Element) => (el.getAttribute('class') ?? '').split(/\s+/)
const levels = () =>
  screen.getAllByRole('heading').map((h) => [Number(h.tagName.slice(1)), h.textContent] as const)
const stops = () =>
  [
    ...document.querySelectorAll(
      'button:not([disabled]), a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
    ),
  ].map((el) => el.textContent?.trim())

describe('the headings of the page', () => {
  it('has one level 1 heading, which names the page', async () => {
    await open()
    await screen.findByText('Overall score')

    const h1 = screen.getAllByRole('heading', { level: 1 })

    expect(h1).toHaveLength(1)
    expect(h1[0]!.textContent).toBe('Your interview feedback')
    expect(classesOf(h1[0]!)).toContain('sr-only')
  })

  it('has a level 2 heading for each part, in reading order', async () => {
    await open()
    await screen.findByText('Overall score')

    expect(levels()).toEqual([
      [1, 'Your interview feedback'],
      [2, 'Overall score'],
      [2, 'Breakdown'],
      [2, 'What worked'],
      [2, 'Work on next'],
    ])
  })

  it('puts the delivery card between the breakdown and what worked', async () => {
    await open(feedback({ delivery: delivery() }))
    await screen.findByText('How you sounded')

    expect(levels().map(([, text]) => text)).toEqual([
      'Your interview feedback',
      'Overall score',
      'Breakdown',
      'How you sounded',
      'What worked',
      'Work on next',
    ])
  })

  it('never skips a level', async () => {
    await open(feedback({ delivery: delivery() }))
    await screen.findByText('How you sounded')

    let before = 0
    for (const [level, text] of levels()) {
      expect(level, String(text)).toBeLessThanOrEqual(before + 1)
      before = level
    }
  })

  it('keeps the parts in a main landmark, and the buttons to leave in a navigation before it', async () => {
    await open(feedback({ delivery: delivery() }))
    await screen.findByText('How you sounded')

    const main = screen.getByRole('main')
    const nav = screen.getByRole('navigation')

    expect(main.contains(screen.getByRole('heading', { name: 'Overall score' }))).toBe(true)
    expect(main.contains(screen.getByTestId('delivery-card'))).toBe(true)
    expect(main.contains(screen.getByRole('heading', { name: 'Work on next' }))).toBe(true)
    expect(main.contains(nav)).toBe(false)
    expect(nav.compareDocumentPosition(main) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('has a level 1 heading when the review could not be read', async () => {
    await open(feedback({ parse_error: true }))

    expect(await screen.findByRole('heading', { level: 1, name: "We couldn't score this one." })).toBeTruthy()
  })
})

describe('moving through the page with the keyboard', () => {
  it('has the two buttons to leave, in that order, before a page with no delivery card', async () => {
    await open()
    await screen.findByText('Overall score')

    expect(stops()).toEqual(['Workspace', 'Practise again'])
  })

  it('goes on to the By answer button, and nowhere else, when the card has one', async () => {
    await open(feedback({ delivery: delivery() }))
    await screen.findByText('How you sounded')

    expect(stops()).toEqual(['Workspace', 'Practise again', 'By answer'])
  })

  it('shows a focus ring on every button and makes each 44 px', async () => {
    await open(feedback({ delivery: delivery() }))
    await screen.findByText('How you sounded')

    for (const name of ['Workspace', 'Practise again', 'By answer']) {
      const c = classesOf(screen.getByRole('button', { name }))
      expect(c, name).toContain('focus-visible:outline')
      expect(c, name).toContain('focus-visible:outline-[#7CFFC4]')
      expect(c, name).toContain('min-h-[44px]')
      expect(c, name).toContain('min-w-[44px]')
    }
  })

  it('shows a focus ring on the buttons of the page that could not score', async () => {
    await open(feedback({ parse_error: true }))
    await screen.findByText("We couldn't score this one.")

    expect(stops()).toEqual(['Try again', 'Back to interview'])
    for (const name of ['Try again', 'Back to interview']) {
      const c = classesOf(screen.getByRole('button', { name }))
      expect(c, name).toContain('focus-visible:outline-[#7CFFC4]')
      expect(c, name).toContain('min-h-[44px]')
    }
  })

  it.each([
    ['Workspace', 'Dashboard page'],
    ['Practise again', 'Interview setup page'],
  ])('%s leads to the right page', async (name, page) => {
    await open()
    await screen.findByText('Overall score')

    fireEvent.click(screen.getByRole('button', { name }))

    expect(await screen.findByText(page)).toBeTruthy()
  })

  it('Back to interview leads to the interview', async () => {
    await open(feedback({ parse_error: true }))
    await screen.findByText("We couldn't score this one.")

    fireEvent.click(screen.getByRole('button', { name: 'Back to interview' }))

    expect(await screen.findByText('Interview page')).toBeTruthy()
  })
})

describe('where the focus goes when the page appears', () => {
  it('stays off the page while it is loading', async () => {
    await open()

    expect(document.activeElement).toBe(document.body)
  })

  it('lands on the heading of the feedback', async () => {
    await open()
    await screen.findByText('Overall score')

    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 })),
    )
  })

  it('lands on the heading of the page that could not score', async () => {
    await open(feedback({ parse_error: true }))
    await screen.findByText("We couldn't score this one.")

    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 })),
    )
  })

  it('moves on to the heading of the feedback after Try again', async () => {
    const { get } = await open(feedback({ parse_error: true }))
    await screen.findByText("We couldn't score this one.")
    get.mockResolvedValue(ok(feedback()))

    fireEvent.click(screen.getByRole('button', { name: /Try again/ }))

    await screen.findByText('Overall score')
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { level: 1, name: 'Your interview feedback' }),
      ),
    )
  })

  it('is on a heading that the keyboard does not stop at, and that shows no ring of its own', async () => {
    await open(feedback({ parse_error: true }))
    const h1 = await screen.findByRole('heading', { level: 1 })

    expect(h1.getAttribute('tabindex')).toBe('-1')
    expect(classesOf(h1)).toContain('outline-none')
  })
})

describe('the name of the page', () => {
  beforeEach(() => {
    document.title = 'The app'
  })
  afterEach(() => {
    document.title = ''
  })

  it('says it is reviewing, and announces that as a status, while loading', async () => {
    await open()

    expect(document.title).toBe('Reviewing your interview…')
    expect(screen.getByRole('status').textContent).toContain('Reviewing your interview…')
  })

  it('is "Your interview feedback" once it is shown', async () => {
    await open()
    await screen.findByText('Overall score')

    expect(document.title).toBe('Your interview feedback')
  })

  it('says it could not score when it could not', async () => {
    await open(feedback({ parse_error: true }))
    await screen.findByText("We couldn't score this one.")

    expect(document.title).toBe("Couldn't score this interview")
  })

  it('goes back to the title of the app when the page is left', async () => {
    const view = await open()
    await screen.findByText('Overall score')

    view.unmount()

    expect(document.title).toBe('The app')
  })
})

describe('the chart and the bars for a screen reader and for less motion', () => {
  it('describes the chart with the full names of the scores, out of 10', async () => {
    await open()
    await screen.findByText('Overall score')

    const label = screen.getByRole('img').getAttribute('aria-label')

    expect(label).toBe(
      'Radar chart of your scores out of 10: Communication 8, Technical knowledge 7, Problem solving 6, Confidence 9',
    )
  })

  it('stands the loading spinner still when motion is not welcome', async () => {
    const { container } = await open()

    const spinner = container.querySelector('svg')!

    expect(classesOf(spinner)).toContain('animate-spin')
    expect(classesOf(spinner)).toContain('motion-reduce:animate-none')
  })

  it('does not slide the score bars when motion is not welcome', async () => {
    const { container } = await open()
    await screen.findByText('Overall score')

    const bars = container.querySelectorAll('.transition-all')

    expect(bars).toHaveLength(4)
    for (const bar of bars) expect(classesOf(bar)).toContain('motion-reduce:transition-none')
  })
})

// ── The words and colour for a score (task 14) ─────────────────────────────────

const MINT = 'rgb(124, 255, 196)'
const AMBER = 'rgb(255, 200, 87)'
const RED = 'rgb(255, 122, 122)'

describe('what the overall score is called, and its colour', () => {
  it.each([
    [10, 'Offer-ready performance', MINT],
    [8.5, 'Offer-ready performance', MINT],
    [8.4, 'Strong — a few things to sharpen', MINT],
    [7.5, 'Strong — a few things to sharpen', MINT],
    [7, 'Strong — a few things to sharpen', AMBER],
    [6.9, 'Promising, with clear room to grow', AMBER],
    [5, 'Promising, with clear room to grow', AMBER],
    [4.9, 'Needs focused practice', RED],
    [0, 'Needs focused practice', RED],
  ])('a score of %s is called "%s" and shown in %s', async (score, words, colour) => {
    await open(feedback({ overall_score: score }))

    const line = await screen.findByText(words)

    expect((line as HTMLElement).style.color).toBe(colour)
  })

  it('colours each score bar by its own number', async () => {
    const { container } = await open(
      feedback({
        scores: { communication: 9, technical_knowledge: 6, problem_solving: 3, confidence: 7.5 },
      }),
    )
    await screen.findByText('Overall score')

    const bars = [...container.querySelectorAll<HTMLElement>('.transition-all')]

    expect(bars.map((bar) => bar.style.background)).toEqual([MINT, AMBER, RED, MINT])
    expect(bars.map((bar) => bar.style.width)).toEqual(['90%', '60%', '30%', '75%'])
  })
})

describe('a review with parts missing', () => {
  it('shows a score that was not given as zero', async () => {
    const { container } = await open(
      feedback({ scores: { communication: 8 } }),
    )
    await screen.findByText('Overall score')

    const bars = [...container.querySelectorAll<HTMLElement>('.transition-all')]

    expect(bars).toHaveLength(4)
    expect(bars.map((bar) => bar.style.width)).toEqual(['80%', '0%', '0%', '0%'])
    expect(bars[1]!.style.background).toBe(RED)
  })

  it('says so when there are no strengths and no improvements', async () => {
    await open(feedback({ strengths: [], improvements: [] }))

    expect(await screen.findByText('No standout strengths were identified.')).toBeTruthy()
    expect(screen.getByText('No specific improvements were identified.')).toBeTruthy()
  })

  it('does not ask for a review when the address has no interview number', async () => {
    const get = vi.spyOn(candidateAPI, 'getInterviewFeedback')

    render(
      <MemoryRouter initialEntries={['/candidate/feedback-without-number']} future={ROUTER_FUTURE}>
        <Routes>
          <Route path="/candidate/feedback-without-number" element={<InterviewFeedback />} />
        </Routes>
      </MemoryRouter>,
    )
    await act(async () => {})

    expect(screen.queryByText('Overall score')).toBeNull()
    expect(get).not.toHaveBeenCalled()
  })
})