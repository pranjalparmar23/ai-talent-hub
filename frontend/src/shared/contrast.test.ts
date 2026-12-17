import { describe, expect, it } from 'vitest'
import { FOCUS_RING } from './a11y'
import { SURFACES, TEXT_MIN, UI_MIN, blend, contrastRatio, luminance, parseHex } from './contrast'

// ── The arithmetic ────────────────────────────────────────────────────────────

describe('the smallest contrasts', () => {
  it('are the ones WCAG 2.2 AA asks for', () => {
    expect(TEXT_MIN).toBe(4.5)
    expect(UI_MIN).toBe(3)
  })
})

describe('parseHex', () => {
  it.each([
    ['#000000', [0, 0, 0]],
    ['#FFFFFF', [255, 255, 255]],
    ['#0b1220', [11, 18, 32]],
    ['7CFFC4', [124, 255, 196]],
    ['  #8996AD ', [137, 150, 173]],
  ])('reads %s', (hex, rgb) => {
    expect([...parseHex(hex)]).toEqual(rgb)
  })

  it.each(['', '#FFF', '#GGGGGG', '#12345', '#1234567', 'red'])('refuses "%s"', (bad) => {
    expect(() => parseHex(bad)).toThrow(/six-digit/)
  })
})

describe('luminance', () => {
  it('is 0 for black and 1 for white', () => {
    expect(luminance([0, 0, 0])).toBe(0)
    expect(luminance([255, 255, 255])).toBeCloseTo(1, 10)
  })

  it('weighs green more than red, and red more than blue', () => {
    expect(luminance([0, 255, 0])).toBeGreaterThan(luminance([255, 0, 0]))
    expect(luminance([255, 0, 0])).toBeGreaterThan(luminance([0, 0, 255]))
    expect(luminance([255, 0, 0])).toBeCloseTo(0.2126, 4)
    expect(luminance([0, 255, 0])).toBeCloseTo(0.7152, 4)
    expect(luminance([0, 0, 255])).toBeCloseTo(0.0722, 4)
  })

  it('uses the straight-line part of the curve for very dark channels', () => {
    expect(luminance([5, 0, 0])).toBeCloseTo((5 / 255 / 12.92) * 0.2126, 8)
  })
})

describe('contrastRatio', () => {
  it('is 21 for black on white, either way round', () => {
    expect(contrastRatio([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 5)
    expect(contrastRatio([255, 255, 255], [0, 0, 0])).toBeCloseTo(21, 5)
  })

  it('is 1 for the same colour', () => {
    expect(contrastRatio(parseHex('#8996AD'), parseHex('#8996AD'))).toBe(1)
  })

  it('matches published values', () => {
    // #767676 on white is the well-known smallest grey that passes 4.5 : 1.
    expect(contrastRatio(parseHex('#767676'), [255, 255, 255])).toBeCloseTo(4.54, 2)
    expect(contrastRatio(parseHex('#777777'), [255, 255, 255])).toBeCloseTo(4.48, 2)
  })
})

describe('blend', () => {
  it('is the foreground at full opacity and the background at none', () => {
    expect([...blend([200, 100, 0], [0, 50, 100], 1)]).toEqual([200, 100, 0])
    expect([...blend([200, 100, 0], [0, 50, 100], 0)]).toEqual([0, 50, 100])
  })

  it('mixes in between', () => {
    expect([...blend([200, 100, 0], [0, 50, 100], 0.5)]).toEqual([100, 75, 50])
  })

  it.each([-0.1, 1.1, NaN])('refuses an opacity of %s', (alpha) => {
    expect(() => blend([0, 0, 0], [0, 0, 0], alpha)).toThrow(/Opacity/)
  })
})

describe('the surfaces', () => {
  it('are the colours the screens draw', () => {
    expect([...SURFACES.page!]).toEqual([11, 18, 32])
    expect([...SURFACES.panel!]).toEqual([20, 27, 45])
    expect([...SURFACES.footer!]).toEqual([20, 27, 44]) // the panel at 95% over the page
    expect([...SURFACES.bubble!]).toEqual([21, 27, 41]) // white at 4% over the page
    expect([...SURFACES.notice!]).toEqual([25, 29, 37]) // amber at 6% over the page
  })
})

// ── The screens ───────────────────────────────────────────────────────────────

// The files of the three screens that task 13 covers, read as text by Vite.
const sources = import.meta.glob(
  [
    '../candidate/InterviewChat.tsx',
    '../candidate/InterviewFeedback.tsx',
    '../candidate/DeliveryCard.tsx',
    '../shared/Sources.tsx',
    '../voice/VoiceControls.tsx',
    '../voice/ConsentDialog.tsx',
  ],
  { query: '?raw', import: 'default', eager: true },
) as Record<string, string>

const FILES = Object.entries(sources).map(([path, text]) => ({ name: path.replace('../', ''), text }))

/** Every string and template in a file: where Tailwind classes are written. */
const LITERALS = /`(?:[^`\\]|\\.)*`|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g
const TEXT = /(?<![\w:-])((?:hover:|focus:|placeholder:)?)text-\[(#[0-9a-f]{6})\](?:\/(\d+))?/gi
const BG = /(?<![\w:-])(?:hover:)?bg-\[(#[0-9a-f]{6})\](?!\/)/gi

interface TextUse {
  file: string
  color: string
  alpha: number
  /** The solid backgrounds written in the same class string, if any. */
  backgrounds: string[]
  where: string
  /** The whole class string. */
  literal: string
}

function textUses(): TextUse[] {
  const found: TextUse[] = []
  for (const { name, text } of FILES) {
    for (const literal of text.match(LITERALS) ?? []) {
      const backgrounds = [...literal.matchAll(BG)].map((m) => m[1]!)
      for (const m of literal.matchAll(TEXT)) {
        found.push({
          file: name,
          color: m[2]!,
          alpha: m[3] === undefined ? 1 : Number(m[3]) / 100,
          backgrounds,
          where: literal.replace(/\s+/g, ' ').slice(0, 90),
          literal,
        })
      }
    }
  }
  return found
}

describe('the text colours of the screens', () => {
  const uses = textUses()

  it('are found (this fails if the scan stops seeing the classes)', () => {
    expect(uses.length).toBeGreaterThan(40)
    for (const file of FILES) {
      expect(uses.some((u) => u.file === file.name), file.name).toBe(true)
    }
  })

  it('include the hover, focus and placeholder colours, and the hover backgrounds', () => {
    expect(uses.some((u) => u.literal.includes('hover:text-['))).toBe(true)
    expect(uses.some((u) => u.literal.includes('placeholder:text-['))).toBe(true)
    // Dark text on a button is measured against the colour of the button when pointed at, too.
    expect(uses.some((u) => u.backgrounds.includes('#5DE9A8'))).toBe(true)
    expect(uses.some((u) => u.backgrounds.includes('#FF8A8A'))).toBe(true)
  })

  it('reach 4.5 : 1 against what they sit on', () => {
    const faint: string[] = []
    for (const u of uses) {
      // Text on a button of its own colour is measured against that colour; any other text
      // against every surface a screen has.
      const behind =
        u.backgrounds.length > 0
          ? u.backgrounds.map((b) => ['bg ' + b, parseHex(b)] as const)
          : Object.entries(SURFACES)
      for (const [surface, rgb] of behind) {
        const shown = blend(parseHex(u.color), rgb, u.alpha)
        const ratio = contrastRatio(shown, rgb)
        if (ratio < TEXT_MIN) {
          faint.push(`${ratio.toFixed(2)} : 1  ${u.color}/${u.alpha} on ${surface}  (${u.file}: ${u.where})`)
        }
      }
    }
    expect(faint).toEqual([])
  })

  it('give dark text only on a solid colour of its own', () => {
    const dark = uses.filter((u) => contrastRatio(parseHex(u.color), SURFACES.page!) < UI_MIN)
    expect(dark.length).toBeGreaterThan(0)
    for (const u of dark) expect(u.backgrounds.length, `${u.file}: ${u.where}`).toBeGreaterThan(0)
  })
})

describe('the colours that are not text', () => {
  const ring = /focus-visible:outline-\[(#[0-9a-f]{6})\]/i.exec(FOCUS_RING)![1]!

  it('show the focus ring against every surface', () => {
    for (const [name, rgb] of Object.entries(SURFACES)) {
      expect(contrastRatio(parseHex(ring), rgb), name).toBeGreaterThanOrEqual(UI_MIN)
    }
  })

  it('show the edge of the answer box against the strip it sits in', () => {
    const chat = FILES.find((f) => f.name === 'candidate/InterviewChat.tsx')!.text
    const box = (chat.match(LITERALS) ?? []).find((l) => l.includes('resize-none'))!
    const edge = /(?<![\w:-])border-\[(#[0-9a-f]{6})\]/i.exec(box)

    expect(edge, 'the answer box has a solid border colour').not.toBeNull()
    expect(contrastRatio(parseHex(edge![1]!), SURFACES.footer!)).toBeGreaterThanOrEqual(UI_MIN)
    expect(contrastRatio(parseHex(edge![1]!), SURFACES.page!)).toBeGreaterThanOrEqual(UI_MIN)
  })

  it('show the colours the feedback page draws in script, as text, on every surface', () => {
    const page = FILES.find((f) => f.name === 'candidate/InterviewFeedback.tsx')!.text
    const colours = [...new Set([...page.matchAll(/["'](#[0-9a-f]{6})["']/gi)].map((m) => m[1]!))]

    expect(colours.length).toBeGreaterThanOrEqual(4) // the three score colours and the chart label
    for (const colour of colours) {
      for (const [name, rgb] of Object.entries(SURFACES)) {
        expect(contrastRatio(parseHex(colour), rgb), `${colour} on ${name}`).toBeGreaterThanOrEqual(TEXT_MIN)
      }
    }
  })
})