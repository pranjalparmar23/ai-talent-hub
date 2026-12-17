import { describe, expect, it } from 'vitest'
import {
  AGREE_LABEL,
  CHANGED_NOTICE,
  CONSENT_CLOSING,
  CONSENT_INTRO,
  CONSENT_POINTS,
  CONSENT_TITLE,
  DECLINE_LABEL,
  FAILED_NOTICE,
  OUTDATED_NOTICE,
} from './consentText'

// These do not judge the wording. They stop a disclosure from being lost by accident
// when the text is edited: every point below is something the candidate is promised.
const everything = [CONSENT_INTRO, ...CONSENT_POINTS, CONSENT_CLOSING].join('\n')

describe('the consent wording', () => {
  it('says where the recording goes: our server, and Groq', () => {
    expect(everything).toMatch(/our server/i)
    expect(everything).toMatch(/Groq/)
  })

  it('says the recording is not kept', () => {
    expect(everything).toMatch(/do not keep the recording/i)
  })

  it('says the text becomes the answer and can be changed first', () => {
    expect(everything).toMatch(/answer box/i)
    expect(everything).toMatch(/change it before you send/i)
  })

  it('says which numbers are kept, that they are only numbers, and that recruiters do not see them', () => {
    expect(everything).toMatch(/pace/i)
    expect(everything).toMatch(/filler words/i)
    expect(everything).toMatch(/only the numbers/i)
    expect(everything).toMatch(/Recruiters do not see them/)
  })

  it('says typing is always possible', () => {
    expect(everything).toMatch(/type your answers instead/i)
  })

  it('says it can be withdrawn, what that stops, and what stays', () => {
    expect(everything).toMatch(/take this permission back/i)
    expect(everything).toMatch(/stops new recordings/i)
    expect(everything).toMatch(/already gave/i)
  })

  it('has no empty or repeated point', () => {
    expect(CONSENT_POINTS.length).toBeGreaterThan(0)
    for (const point of CONSENT_POINTS) expect(point.trim()).not.toBe('')
    expect(new Set(CONSENT_POINTS).size).toBe(CONSENT_POINTS.length)
  })

  it('has a title, two different button labels and three notices', () => {
    for (const text of [CONSENT_TITLE, AGREE_LABEL, DECLINE_LABEL, OUTDATED_NOTICE, CHANGED_NOTICE, FAILED_NOTICE]) {
      expect(text.trim()).not.toBe('')
    }
    expect(AGREE_LABEL).not.toBe(DECLINE_LABEL)
    expect(new Set([OUTDATED_NOTICE, CHANGED_NOTICE, FAILED_NOTICE]).size).toBe(3)
  })

  it('tells the candidate to choose the button that exists', () => {
    expect(CHANGED_NOTICE).toContain(AGREE_LABEL)
  })
})