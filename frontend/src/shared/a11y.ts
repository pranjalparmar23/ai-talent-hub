/**
 * Small pieces of accessibility that more than one screen needs (Phase 8, task 13).
 *
 * The class strings are written out in full on purpose: Tailwind finds a class by
 * reading the source text, so a class made up from pieces would never be generated.
 */

/** A ring that shows where the keyboard focus is. Put it on everything that can be pressed. */
export const FOCUS_RING =
  'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 ' +
  'focus-visible:outline-[#7CFFC4]'

/**
 * At least 44 by 44 CSS pixels to press, the size a thumb needs. It adds room around
 * small things; for an icon that should not push its neighbours apart, give it a
 * negative margin as well (see ListenButton).
 */
export const TAP_TARGET = 'min-h-[44px] min-w-[44px]'

/** A spinner that stands still for people who asked their system for less motion. */
export const SPIN = 'animate-spin motion-reduce:animate-none'

/** True when the person asked their system for less motion. False when the browser cannot say. */
export function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true
  } catch {
    return false
  }
}