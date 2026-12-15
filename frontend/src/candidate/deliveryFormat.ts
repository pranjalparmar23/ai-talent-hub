/**
 * What the feedback screen says about how spoken answers were delivered (Phase 8,
 * task 11). Pure functions: the report from `/feedback` goes in, sentences come out, so
 * every line can be tested without a browser.
 *
 * - `readReport` checks the report first. It comes from the network, so nothing about
 *   it is trusted: a report that cannot be used gives null (the card is not shown), and
 *   a single bad answer inside it is left out.
 * - `describePace`, `describeFillers` and `describePauses` give the headline of each
 *   number and, where there is one, a line under it.
 * - `describeScope` says which answers the numbers are from, `describeAnswer` gives the
 *   one-line summary of one answer.
 *
 * The words are neutral on purpose: no "good", "too fast" or colour. The limits for
 * those are calibrated on real recordings in Task 16, and until then a number is a
 * number. Filler counts are "at least" because speech recognition often leaves out
 * "um" and "uh". See docs/architecture/voice.md ("Delivery metrics").
 */

import type { DeliveryAnswer, DeliveryNumbers, DeliveryReport } from '../services/api'

// ── Fixed sentences ───────────────────────────────────────────────────────────

export const NOT_SCORED = 'Not part of your score.'

/** A rough guide, not a limit. Said once under the pace. */
export const PACE_HINT =
  'Interview answers are usually easiest to follow at roughly 120 to 160 words a minute.'

export const PACE_TOO_SHORT = 'Too short to tell'
export const PACE_TOO_SHORT_WHY = 'A pace needs at least 10 words and 5 seconds of speech.'

/** Must stay in step with LONG_PAUSE_SECONDS in backend delivery_metrics.py. */
export const PAUSE_RULE = 'A long pause is a gap of 1.5 seconds or more between two words.'

export const FILLERS_LOWER_BOUND =
  'Speech recognition often leaves out "um" and "uh", so there may be more.'

export const METHOD_NOTE =
  'Measured from speech recognition, so the times are approximate. Only English is measured.'

// ── Checking the report ───────────────────────────────────────────────────────

/** The most filler names kept for one answer, and the longest name shown. */
const MAX_FILLER_NAMES = 12
const MAX_FILLER_NAME_LENGTH = 30

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0

const isSeconds = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

function readFillers(value: unknown): Record<string, number> | null {
  if (!isRecord(value)) return null
  const fillers: Record<string, number> = {}
  for (const [name, count] of Object.entries(value)) {
    if (!isCount(count)) return null
    if (count === 0 || name.trim() === '' || name.length > MAX_FILLER_NAME_LENGTH) continue
    if (Object.keys(fillers).length >= MAX_FILLER_NAMES) break
    fillers[name] = count
  }
  return fillers
}

/** The numbers of one answer or of all of them, or null if they cannot be used. */
function readNumbers(value: unknown): DeliveryNumbers | null {
  if (!isRecord(value)) return null
  const { words, speaking_seconds, pace_wpm, filler_count, filler_per_100 } = value
  const { long_pauses, longest_pause_seconds } = value
  const fillers = readFillers(value.fillers)
  if (!isCount(words) || !isSeconds(speaking_seconds) || fillers === null) return null
  if (!isCount(filler_count) || !isCount(long_pauses)) return null
  if (pace_wpm !== null && !(isSeconds(pace_wpm) && pace_wpm > 0)) return null
  if (filler_per_100 !== null && !isSeconds(filler_per_100)) return null
  if (longest_pause_seconds !== null && !isSeconds(longest_pause_seconds)) return null
  return {
    words,
    speaking_seconds,
    pace_wpm,
    fillers,
    filler_count,
    filler_per_100,
    long_pauses,
    longest_pause_seconds,
  }
}

/**
 * The report from `/feedback`, checked, or null when there is nothing to show: no
 * report, a report that is not in the shape the screen knows, no spoken answer, or no
 * words in the spoken answers. An answer inside it that cannot be read is left out, and
 * the rest are kept in order, one for each answer number.
 */
export function readReport(raw: unknown): DeliveryReport | null {
  if (!isRecord(raw)) return null
  const { answers_spoken, answers_total, per_answer } = raw
  if (!isCount(answers_spoken) || answers_spoken < 1) return null
  if (!isCount(answers_total)) return null
  const overall = readNumbers(raw.overall)
  if (overall === null || overall.words < 1) return null

  const seen = new Set<number>()
  const answers: DeliveryAnswer[] = []
  for (const item of Array.isArray(per_answer) ? per_answer : []) {
    const numbers = readNumbers(item)
    const answer = isRecord(item) ? item.answer : undefined
    if (numbers === null || !isCount(answer) || answer < 1 || seen.has(answer)) continue
    seen.add(answer)
    answers.push({ ...numbers, answer })
  }
  answers.sort((a, b) => a.answer - b.answer)

  return {
    answers_spoken,
    // The total can never be smaller than the answers that were spoken.
    answers_total: Math.max(answers_total, answers_spoken),
    overall,
    per_answer: answers,
  }
}

// ── Words for the numbers ─────────────────────────────────────────────────────

export type Described = {
  /** The main line of a tile. */
  headline: string
  /** A line under it, when there is something to add. */
  detail: string | null
}

const plural = (count: number, one: string, many: string) => (count === 1 ? one : many)

/** 3.2 -> "3.2", 2 -> "2", 14.6 -> "15": a number of seconds or a rate, short to read. */
function shortNumber(value: number): string {
  if (value >= 10) return String(Math.round(value))
  return String(Math.round(value * 10) / 10)
}

export function formatSeconds(seconds: number): string {
  const text = shortNumber(seconds)
  return `${text} ${text === '1' ? 'second' : 'seconds'}`
}

export function describePace(numbers: DeliveryNumbers): Described {
  if (numbers.pace_wpm === null) {
    return { headline: PACE_TOO_SHORT, detail: PACE_TOO_SHORT_WHY }
  }
  return { headline: `${numbers.pace_wpm} words a minute`, detail: PACE_HINT }
}

/** The filler names with their counts, most often said first: "um ×4, you know ×2". */
export function fillerList(fillers: Record<string, number>, limit = 3): string | null {
  const ordered = Object.entries(fillers)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  if (ordered.length === 0) return null
  const shown = ordered.slice(0, limit).map(([name, count]) => `${name} ×${count}`)
  const more = ordered.length - shown.length
  return more > 0 ? `${shown.join(', ')} and ${more} more` : shown.join(', ')
}

export function describeFillers(numbers: DeliveryNumbers): Described {
  if (numbers.filler_count === 0) return { headline: 'None heard', detail: null }
  const parts: string[] = []
  if (numbers.filler_per_100 !== null) {
    parts.push(`about ${shortNumber(numbers.filler_per_100)} for every 100 words`)
  }
  const list = fillerList(numbers.fillers)
  if (list !== null) parts.push(list)
  return {
    headline: `At least ${numbers.filler_count}`,
    detail: parts.length > 0 ? parts.join('. ') : null,
  }
}

export function describePauses(numbers: DeliveryNumbers): Described {
  const count = numbers.long_pauses
  if (count === 0) return { headline: 'No long pauses', detail: null }
  const longest = numbers.longest_pause_seconds
  return {
    headline: `${count} long ${plural(count, 'pause', 'pauses')}`,
    detail:
      longest === null
        ? null
        : `${count === 1 ? 'It' : 'The longest'} lasted ${formatSeconds(longest)}`,
  }
}

/** Which answers the numbers are from. */
export function describeScope(report: DeliveryReport): string {
  const { answers_spoken: spoken, answers_total: total } = report
  if (total === 1) return 'From the answer you spoke.'
  if (spoken === total) return `From all ${total} answers you spoke.`
  return `From the ${spoken} of ${total} answers you spoke.`
}

export function answerLabel(answer: DeliveryAnswer): string {
  return `Answer ${answer.answer}`
}

/** One answer in one line: "142 words a minute · at least 3 fillers · 1 long pause". */
export function describeAnswer(numbers: DeliveryNumbers): string {
  const pace =
    numbers.pace_wpm === null ? 'pace too short to tell' : `${numbers.pace_wpm} words a minute`
  const fillers =
    numbers.filler_count === 0
      ? 'no fillers heard'
      : `at least ${numbers.filler_count} ${plural(numbers.filler_count, 'filler', 'fillers')}`
  const pauses =
    numbers.long_pauses === 0
      ? 'no long pauses'
      : `${numbers.long_pauses} long ${plural(numbers.long_pauses, 'pause', 'pauses')}`
  return `${pace} · ${fillers} · ${pauses}`
}