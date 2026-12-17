/**
 * Colour contrast, as WCAG 2.2 measures it (Phase 8, task 13).
 *
 * Used by contrast.test.ts, which reads the colours out of the screens and fails when a
 * pair is too faint to read. Nothing in the app calls it while it runs.
 *
 * - Text needs 4.5 : 1 against what is behind it (3 : 1 for large text).
 * - The edge of a control and other things that must be seen need 3 : 1.
 * - Disabled controls are exempt, so the `opacity-40` of a disabled button is not measured.
 */

export type Rgb = readonly [number, number, number]

/** Smallest contrast for ordinary text. */
export const TEXT_MIN = 4.5
/** Smallest contrast for the edge of a control, a focus ring or an icon that carries meaning. */
export const UI_MIN = 3

/** "#0B1220" or "0B1220" as red, green and blue (0 to 255). */
export function parseHex(hex: string): Rgb {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim())
  if (!m) throw new Error(`Not a six-digit colour: "${hex}"`)
  return [parseInt(m[1]!, 16), parseInt(m[2]!, 16), parseInt(m[3]!, 16)]
}

/** The colour that shows when `fg` is laid over `bg` with this opacity (0 to 1). */
export function blend(fg: Rgb, bg: Rgb, alpha: number): Rgb {
  if (!(alpha >= 0 && alpha <= 1)) throw new Error(`Opacity must be 0 to 1, got ${alpha}`)
  return [0, 1, 2].map((i) => Math.round(alpha * fg[i]! + (1 - alpha) * bg[i]!)) as unknown as Rgb
}

/** How bright a colour is to the eye, 0 (black) to 1 (white). */
export function luminance([r, g, b]: Rgb): number {
  const channel = (v: number) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

/** 1 (the same colour) to 21 (black on white). The order of the two does not matter. */
export function contrastRatio(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
  return (hi + 0.05) / (lo + 0.05)
}

const PAGE = parseHex('#0B1220')
const PANEL = parseHex('#141B2D')
const WHITE: Rgb = [255, 255, 255]

/**
 * What text can sit on, as the screens draw it. Text that is not on a button of its own
 * colour is measured against every one of these, since a stylesheet cannot say which.
 */
export const SURFACES: Record<string, Rgb> = {
  /** The page and the answer box. */
  page: PAGE,
  /** The consent dialog. */
  panel: PANEL,
  /** The strip under the transcript: the panel at 95% over the page. */
  footer: blend(PANEL, PAGE, 0.95),
  /** An answer of the candidate in the transcript: white at 4%. */
  bubble: blend(WHITE, PAGE, 0.04),
  /** The note about sources: amber at 6%. */
  notice: blend(parseHex('#F5C26B'), PAGE, 0.06),
}