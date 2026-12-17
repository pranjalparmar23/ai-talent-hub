// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FOCUS_RING, SPIN, TAP_TARGET, prefersReducedMotion } from './a11y'

const original = window.matchMedia

afterEach(() => {
  window.matchMedia = original
  vi.restoreAllMocks()
})

function media(matches: boolean) {
  const matchMedia = vi.fn((query: string) => ({ matches, media: query }) as MediaQueryList)
  window.matchMedia = matchMedia
  return matchMedia
}

describe('FOCUS_RING', () => {
  it('draws a visible outline, offset from the edge, only for keyboard focus', () => {
    const classes = FOCUS_RING.split(/\s+/)

    expect(classes).toContain('focus-visible:outline')
    expect(classes).toContain('focus-visible:outline-2')
    expect(classes).toContain('focus-visible:outline-offset-2')
    expect(classes).toContain('focus-visible:outline-[#7CFFC4]')
    expect(classes.every((c) => c.startsWith('focus-visible:'))).toBe(true)
  })
})

describe('TAP_TARGET', () => {
  it('asks for 44 pixels in both directions', () => {
    expect(TAP_TARGET.split(/\s+/).sort()).toEqual(['min-h-[44px]', 'min-w-[44px]'])
  })
})

describe('SPIN', () => {
  it('spins, and stands still when less motion was asked for', () => {
    expect(SPIN.split(/\s+/).sort()).toEqual(['animate-spin', 'motion-reduce:animate-none'])
  })
})

describe('prefersReducedMotion', () => {
  it('asks the browser the right question', () => {
    const matchMedia = media(true)

    prefersReducedMotion()

    expect(matchMedia).toHaveBeenCalledWith('(prefers-reduced-motion: reduce)')
  })

  it('is true when the person asked for less motion', () => {
    media(true)

    expect(prefersReducedMotion()).toBe(true)
  })

  it('is false when they did not', () => {
    media(false)

    expect(prefersReducedMotion()).toBe(false)
  })

  it('is false when the browser has no matchMedia', () => {
    ;(window as { matchMedia?: unknown }).matchMedia = undefined

    expect(prefersReducedMotion()).toBe(false)
  })

  it.each([undefined, null, {}, { matches: 'yes' }, { matches: 1 }])(
    'is false for an answer of %p',
    (answer) => {
      window.matchMedia = vi.fn(() => answer as unknown as MediaQueryList)

      expect(prefersReducedMotion()).toBe(false)
    },
  )

  it('is false when asking throws', () => {
    window.matchMedia = vi.fn(() => {
      throw new Error('no')
    })

    expect(prefersReducedMotion()).toBe(false)
  })
})