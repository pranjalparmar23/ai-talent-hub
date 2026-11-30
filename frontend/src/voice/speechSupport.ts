/**
 * Small helpers for reading an interviewer question aloud (Phase 8, task 7).
 *
 * `useSpeech` does the speaking; everything that can be decided without a speaker lives
 * here so it can be tested without one: which text is read and in which pieces, which
 * browser voice is used, what a speech error means, whether this browser can speak at
 * all, and the small in-memory store of clips that were already fetched. Nothing here
 * touches the page, so every function takes what it needs as an argument.
 *
 * See docs/architecture/voice.md ("Reading questions aloud").
 */

/** The language the questions are read in. The product is English only. */
export const SPEECH_LANG = 'en-US'

/**
 * The longest piece given to the browser voice at once, in characters. Chrome stops a
 * long utterance after about 15 seconds (as far as we know; to be confirmed in the
 * cross-browser check), and about 15 characters are spoken a second, so a piece stays
 * well under that. The server cuts for Orpheus at 200 characters.
 */
export const MAX_UTTERANCE_CHARS = 160

/**
 * The most that is read aloud. Interview questions are short; this stops a runaway
 * message from being read for minutes. The question stays on the screen in full.
 */
export const MAX_SPOKEN_CHARS = 1500

/** How long the app waits for a clip from the server before the browser voice takes over. */
export const CLIP_WAIT_MS = 15_000

/** How many clips are kept in memory, and the most bytes they may add up to. */
export const MAX_CLIPS = 8
export const MAX_CLIP_BYTES = 8 * 1024 * 1024

/** How long to wait for the browser to list its voices (Chrome lists them late). */
export const VOICES_WAIT_MS = 1500

// ── Preparing the text ────────────────────────────────────────────────────────
// The same rules as the server (tts_service.clean_text and split_text), so that the
// browser voice and Orpheus say the same words.

const URL_PATTERN = /https?:\/\/\S+/g
const EMPHASIS = /[*`]+/g
const HEADING_OR_BULLET = /^[^\S\n]*(?:#{1,6}|[-•>])\s+/gm
const TAG = /<[A-Za-z][A-Za-z ]{0,20}>/g
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/g
const SENTENCE_END = /([.!?]["')\]”’]*)\s+/g
const CLAUSE_END = /([,;:])\s+/g
const BREAK = '\u0001'

/** Text as it should be spoken: no markup, links or tags, one line of words. */
export function cleanForSpeech(text: string | null | undefined): string {
  const marked = (text ?? '')
    .replace(URL_PATTERN, 'the link')
    .replace(TAG, ' ')
    .replace(HEADING_OR_BULLET, '')
    .replace(EMPHASIS, '')
    .replace(/_/g, ' ')
    .replace(/[[\]]/g, ' ')
    .replace(CONTROL, ' ')
  return marked.split(/\s+/).filter(Boolean).join(' ')
}

/** Whether there is anything to say: a letter or a digit, not just punctuation. */
export function hasSpeakableText(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text)
}

/**
 * Cut a piece that has no break left, without cutting an emoji or other pair in two.
 * `limit` is at least 2, so a piece always has room for a whole pair.
 */
function hardCut(text: string, limit: number): string[] {
  const pieces: string[] = []
  let start = 0
  while (start < text.length) {
    let end = Math.min(start + limit, text.length)
    const last = text.charCodeAt(end - 1)
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1
    pieces.push(text.slice(start, end))
    start = end
  }
  return pieces
}

const SEPARATORS: Array<(text: string) => string[]> = [
  (text) => text.replace(SENTENCE_END, `$1${BREAK}`).split(BREAK),
  (text) => text.replace(CLAUSE_END, `$1${BREAK}`).split(BREAK),
  (text) => text.split(/\s+/),
]

function pack(pieces: string[], limit: number): string[] {
  const chunks: string[] = []
  let current = ''
  for (const piece of pieces) {
    if (!current) current = piece
    else if (current.length + 1 + piece.length <= limit) current = `${current} ${piece}`
    else {
      chunks.push(current)
      current = piece
    }
  }
  if (current) chunks.push(current)
  return chunks
}

function split(text: string, limit: number, level: number): string[] {
  if (text.length <= limit) return [text]
  if (level === SEPARATORS.length) return hardCut(text, limit)
  const pieces: string[] = []
  for (const part of SEPARATORS[level](text)) {
    if (part) pieces.push(...split(part, limit, level + 1))
  }
  return pack(pieces, limit)
}

/**
 * Split clean text into pieces of at most `limit` characters. Sentences are kept
 * together as far as the limit allows; a sentence that is too long is cut at clause
 * marks, then at spaces, and a word longer than the limit is cut where it stands.
 * Nothing is dropped: apart from spaces, the pieces add up to the text.
 */
export function splitForSpeech(text: string, limit: number = MAX_UTTERANCE_CHARS): string[] {
  const size = Number.isFinite(limit) ? Math.max(2, Math.floor(limit)) : MAX_UTTERANCE_CHARS
  const clean = text.replace(CONTROL, ' ').split(/\s+/).filter(Boolean).join(' ')
  return clean ? split(clean, size, 0) : []
}

/**
 * What the browser voice says, piece by piece: the text cleaned, split, and cut off
 * after MAX_SPOKEN_CHARS (at the end of a piece). Empty when there is nothing to say.
 */
export function speechPieces(
  text: string | null | undefined,
  limit: number = MAX_UTTERANCE_CHARS,
  maxChars: number = MAX_SPOKEN_CHARS,
): string[] {
  const clean = cleanForSpeech(text)
  if (!hasSpeakableText(clean)) return []
  const pieces: string[] = []
  let total = 0
  for (const piece of splitForSpeech(clean, limit)) {
    if (pieces.length > 0 && total + piece.length > maxChars) break
    pieces.push(piece)
    total += piece.length
  }
  return pieces
}

// ── Choosing a voice ──────────────────────────────────────────────────────────

/** What is needed of a browser voice (SpeechSynthesisVoice has all of it). */
export interface VoiceLike {
  name: string
  lang: string
  default?: boolean
  localService?: boolean
}

/**
 * The voices that macOS lists for fun (Zarvox, Bubbles, ...). They are English, and
 * they would be picked first from an alphabetical list.
 */
const NOVELTY_VOICES = new Set(
  [
    'Albert',
    'Bad News',
    'Bahh',
    'Bells',
    'Boing',
    'Bubbles',
    'Cellos',
    'Deranged',
    'Good News',
    'Hysterical',
    'Jester',
    'Organ',
    'Pipe Organ',
    'Superstar',
    'Trinoids',
    'Whisper',
    'Wobble',
    'Zarvox',
  ].map((name) => name.toLowerCase()),
)

function normalizeLang(lang: string): string {
  return lang.trim().toLowerCase().replace(/_/g, '-')
}

function isNovelty(name: string): boolean {
  // "Zarvox", "Zarvox (English (US))" and "Bad News" are the same voice
  const first = name.trim().toLowerCase()
  const short = first.split(/\s*[(-]/, 1)[0]?.trim() ?? first
  return NOVELTY_VOICES.has(first) || NOVELTY_VOICES.has(short)
}

/**
 * The English voice to use, or null to leave the choice to the browser (which then
 * picks one for `lang`). The system's own default voice wins if it is English, since
 * the person chose it. After that: the exact language (en-US) beats another English
 * (en-GB, en-IN), and a voice on this device beats a network voice, which needs the
 * internet and is the kind that Chrome cuts off after about 15 seconds. Ties go to
 * the earlier voice in the list. Novelty voices are never picked.
 */
export function pickVoice<V extends VoiceLike>(
  voices: readonly V[],
  lang: string = SPEECH_LANG,
): V | null {
  const wanted = normalizeLang(lang)
  const family = wanted.split('-')[0] ?? wanted
  let best: V | null = null
  let bestScore = -1
  for (const voice of voices) {
    const spoken = normalizeLang(voice.lang ?? '')
    if (spoken !== family && !spoken.startsWith(`${family}-`)) continue
    if (isNovelty(voice.name ?? '')) continue
    const score =
      (voice.default ? 8 : 0) + (spoken === wanted ? 4 : 0) + (voice.localService ? 2 : 0)
    if (score > bestScore) {
      best = voice
      bestScore = score
    }
  }
  return best
}

/** The part of `speechSynthesis` that loadVoices uses. */
export interface VoiceSource<V extends VoiceLike = VoiceLike> {
  getVoices(): V[]
  addEventListener(type: 'voiceschanged', listener: () => void): void
  removeEventListener(type: 'voiceschanged', listener: () => void): void
}

/**
 * The browser's voices. Safari and Firefox have them at once; Chrome returns an empty
 * list at first and fires `voiceschanged` when it has them, so this waits for that, up
 * to `timeoutMs`, and then gives whatever there is (possibly nothing: speech still
 * works, with the browser's own choice). An aborted wait gives an empty list.
 */
export function loadVoices<V extends VoiceLike>(
  source: VoiceSource<V>,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<V[]> {
  const { timeoutMs = VOICES_WAIT_MS, signal } = options
  const read = (): V[] => {
    try {
      return source.getVoices() ?? []
    } catch {
      return []
    }
  }
  const now = read()
  if (now.length > 0) return Promise.resolve(now)
  if (signal?.aborted) return Promise.resolve([])

  return new Promise((resolve) => {
    const finish = (voices: V[]) => {
      clearTimeout(timer)
      try {
        source.removeEventListener('voiceschanged', onChange)
      } catch {
        // nothing to remove
      }
      signal?.removeEventListener('abort', onAbort)
      resolve(voices)
    }
    const onChange = () => {
      const voices = read()
      if (voices.length > 0) finish(voices)
    }
    const onAbort = () => finish([])
    const timer = setTimeout(() => finish(read()), timeoutMs)
    source.addEventListener('voiceschanged', onChange)
    signal?.addEventListener('abort', onAbort)
  })
}

// ── What the browser can do ───────────────────────────────────────────────────

/** What the page offers, as far as speaking is concerned. Tests pass their own. */
export interface SpeechEnv {
  speechSynthesis?: { speak?: unknown; cancel?: unknown } | null
  SpeechSynthesisUtterance?: unknown
  Audio?: unknown
  URL?: { createObjectURL?: unknown; revokeObjectURL?: unknown } | null
}

/** Whether the browser's own voice is there. */
export function isBrowserVoiceSupported(env: SpeechEnv): boolean {
  return (
    typeof env.speechSynthesis?.speak === 'function' &&
    typeof env.speechSynthesis?.cancel === 'function' &&
    typeof env.SpeechSynthesisUtterance === 'function'
  )
}

/** Whether a clip from the server can be played. */
export function isClipPlaybackSupported(env: SpeechEnv): boolean {
  return (
    typeof env.Audio === 'function' &&
    typeof env.URL?.createObjectURL === 'function' &&
    typeof env.URL?.revokeObjectURL === 'function'
  )
}

function nameOf(error: unknown): string {
  return typeof error === 'object' && error !== null && 'name' in error
    ? String((error as { name: unknown }).name)
    : ''
}

/**
 * Whether `audio.play()` was refused because the page has not been clicked yet (the
 * autoplay rule), as opposed to the clip being bad.
 */
export function isPlayBlocked(error: unknown): boolean {
  return nameOf(error) === 'NotAllowedError'
}

export type SpeechErrorKind = 'cancelled' | 'blocked' | 'failed'

/**
 * What a speech error means, from `SpeechSynthesisErrorEvent.error`. "canceled" and
 * "interrupted" are what the browser reports when the app itself stops the speech
 * (a new question, Stop, leaving the page), so they are not failures. "not-allowed"
 * is the autoplay rule.
 */
export function speechErrorKind(code: string | null | undefined): SpeechErrorKind {
  switch (code) {
    case 'canceled':
    case 'interrupted':
      return 'cancelled'
    case 'not-allowed':
      return 'blocked'
    default:
      return 'failed'
  }
}

// ── Clips already fetched ─────────────────────────────────────────────────────

export interface ClipStore {
  /** The clip for this key, which then counts as the most recently used. */
  get(key: string): Blob | undefined
  /** Keep a clip. The oldest ones go when there are too many or too many bytes. */
  set(key: string, clip: Blob): void
  /** Forget one clip, e.g. one that could not be played. */
  delete(key: string): void
  clear(): void
  readonly size: number
  readonly bytes: number
}

/**
 * A small in-memory store of clips, so that replaying a question costs no request.
 * It lives only in memory: nothing is written to storage, and the screen empties it
 * when it closes. The key must tell interviews apart (the session id and the message
 * position), or a clip from one interview could be played for another.
 */
export function createClipStore(
  maxClips: number = MAX_CLIPS,
  maxBytes: number = MAX_CLIP_BYTES,
): ClipStore {
  const clips = new Map<string, Blob>() // oldest first
  let bytes = 0

  const drop = (key: string) => {
    const clip = clips.get(key)
    if (clip === undefined) return
    clips.delete(key)
    bytes -= clip.size
  }

  return {
    get(key) {
      const clip = clips.get(key)
      if (clip === undefined) return undefined
      clips.delete(key)
      clips.set(key, clip)
      return clip
    },
    set(key, clip) {
      drop(key)
      if (maxClips < 1 || clip.size > maxBytes) return
      clips.set(key, clip)
      bytes += clip.size
      for (const oldest of clips.keys()) {
        if (clips.size <= maxClips && bytes <= maxBytes) break
        drop(oldest)
      }
    },
    delete(key) {
      drop(key)
    },
    clear() {
      clips.clear()
      bytes = 0
    },
    get size() {
      return clips.size
    },
    get bytes() {
      return bytes
    },
  }
}