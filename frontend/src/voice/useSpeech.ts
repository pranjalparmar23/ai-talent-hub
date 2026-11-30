/**
 * useSpeech — reads one interviewer question aloud (Phase 8, task 7).
 *
 *   const speech = useSpeech({ provider: config.tts_provider })
 *   speech.speak({
 *     text: question,
 *     key: `${sessionId}:${index}`,
 *     fetchClip: (signal) => candidateAPI.speakQuestion(sessionId, index, signal).then((r) => r.data),
 *   })
 *
 * The browser's own voice (speechSynthesis) is the default. When the server uses
 * Orpheus (`provider: 'orpheus'`) and the request has a `fetchClip`, the hook plays
 * that clip instead, and falls back to the browser voice if anything goes wrong with
 * it (decision 4 in docs/architecture/voice.md). The hook only speaks: it asks nobody
 * for consent, shows nothing, and decides nothing about when to read.
 *
 * - The latest `speak()` wins. It stops whatever was being said and abandons a clip
 *   that was still being fetched, so two questions never play over each other.
 *   `speak()` returns a promise that resolves when that speech ends for any reason
 *   (finished, stopped, replaced, blocked or failed). It never rejects.
 * - `status` is `loading` while a clip is fetched or started, and `speaking` while
 *   sound plays. `source` is the voice in use (`null` when idle).
 * - A clip that does not arrive within `clipWaitMs` (15 s), or any other problem with
 *   it, sets `fellBackFrom` (the server's error code, or `timeout`, `playback`,
 *   `unsupported`) and the browser voice reads the question instead. It stays set
 *   until the next `speak()`.
 * - `blocked` means the browser refused to play sound because the page had not been
 *   clicked (the autoplay rule). The hook does not fall back then: the screen shows a
 *   Play button, and calling `speak()` again from its click works (a clip that was
 *   already fetched is played from memory).
 * - `error` says that nothing could read the question: `unsupported` (this browser
 *   cannot speak) or `speech_failed`. The question is still on the screen.
 * - Clips are kept in memory, 8 at most, under the `key` of the request, so replaying a
 *   question costs no request. They are dropped when the screen closes. Nothing is
 *   stored on disk or logged. The key must tell interviews apart.
 * - Everything is stopped, and every object URL released, on stop and on unmount.
 *
 * See docs/architecture/voice.md ("Reading questions aloud").
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { voiceError } from '../shared/errors'
import {
  CLIP_WAIT_MS,
  SPEECH_LANG,
  createClipStore,
  isBrowserVoiceSupported,
  isClipPlaybackSupported,
  isPlayBlocked,
  loadVoices,
  pickVoice,
  speechErrorKind,
  speechPieces,
  type ClipStore,
  type SpeechEnv,
  type VoiceSource,
} from './speechSupport'

/** The browser must start speaking a piece within this time, or it is given up on. */
export const SPEECH_START_TIMEOUT_MS = 8000

/** The longest a piece may take once started: 0.4 s a character (about 2.5 a second) plus 5 s. */
export function speechDeadlineMs(characters: number): number {
  return Math.max(0, characters) * 400 + 5000
}

export type SpeechProvider = 'browser' | 'orpheus'
export type SpeechStatus = 'idle' | 'loading' | 'speaking'
export type SpeechSource = 'orpheus' | 'browser'
export type SpeechError = 'unsupported' | 'speech_failed'

export interface SpeechRequest {
  /** The question, as shown on the screen. Markup and links are cleaned before it is read. */
  text: string
  /**
   * Names this question in the clip store, e.g. `${sessionId}:${messageIndex}`. Without
   * a key the clip is not kept.
   */
  key?: string
  /**
   * Gets the Orpheus clip (a WAV Blob). Used only when `provider` is 'orpheus'. It is
   * given a signal to abort when the request is replaced, stopped or too slow.
   */
  fetchClip?: (signal: AbortSignal) => Promise<Blob>
}

export interface UseSpeechOptions {
  /** Which voice the server uses. Default 'browser'. */
  provider?: SpeechProvider
  /** How long to wait for a clip, in milliseconds. Default 15 000. */
  clipWaitMs?: number
  /** The language to read in. Default 'en-US'. */
  lang?: string
}

export interface Speech {
  /** False when this browser has no voice that this configuration could use. */
  supported: boolean
  status: SpeechStatus
  /** The voice in use, or null when idle. */
  source: SpeechSource | null
  /** Why the Orpheus clip was not used for the latest speak(), if it was not. */
  fellBackFrom: string | null
  /** The browser refused sound without a click. Call speak() again from a click. */
  blocked: boolean
  /** Why nothing could be read aloud, if so. */
  error: SpeechError | null
  /** Read this question. Stops any speech in progress. Resolves when it has ended. */
  speak: (request: SpeechRequest) => Promise<void>
  /** Stop speaking, and any clip still being fetched. */
  stop: () => void
}

interface SpeechState {
  status: SpeechStatus
  source: SpeechSource | null
  fellBackFrom: string | null
  blocked: boolean
  error: SpeechError | null
}

const IDLE: SpeechState = {
  status: 'idle',
  source: null,
  fellBackFrom: null,
  blocked: false,
  error: null,
}

/** One call of speak(). `ended` means: ignore anything it still reports. */
interface Run {
  ended: boolean
  /** Aborted when the run ends. */
  controller: AbortController
  /** Undo what the run did, last first. */
  cleanups: Array<() => void>
  done: Promise<void>
  resolve: () => void
}

type ClipOutcome = { kind: 'done' } | { kind: 'blocked' } | { kind: 'failed'; reason: string }

function newRun(): Run {
  let resolve: () => void = () => {}
  const done = new Promise<void>((r) => {
    resolve = r
  })
  return { ended: false, controller: new AbortController(), cleanups: [], done, resolve }
}

/** Stop everything the run owns and make it ignore anything it still reports. */
function endRun(run: Run): void {
  if (run.ended) return
  run.ended = true
  run.controller.abort()
  for (const cleanup of run.cleanups.reverse()) {
    try {
      cleanup()
    } catch {
      // the browser object is already gone: nothing to undo
    }
  }
  run.cleanups = []
  run.resolve()
}

function pageEnv(): SpeechEnv {
  if (typeof window === 'undefined') return {}
  const scope = globalThis as unknown as SpeechEnv
  let synth: SpeechEnv['speechSynthesis']
  try {
    synth = window.speechSynthesis as unknown as SpeechEnv['speechSynthesis']
  } catch {
    synth = undefined // some privacy settings make the property throw
  }
  return {
    speechSynthesis: synth,
    SpeechSynthesisUtterance: scope.SpeechSynthesisUtterance,
    Audio: scope.Audio,
    URL: scope.URL,
  }
}

function waitFrom(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : CLIP_WAIT_MS
}

export function useSpeech(options: UseSpeechOptions = {}): Speech {
  const provider: SpeechProvider = options.provider === 'orpheus' ? 'orpheus' : 'browser'
  const clipWaitMs = waitFrom(options.clipWaitMs)
  const lang = options.lang || SPEECH_LANG

  const [state, setState] = useState<SpeechState>(IDLE)
  const supported = useMemo(() => {
    const env = pageEnv()
    return isBrowserVoiceSupported(env) || (provider === 'orpheus' && isClipPlaybackSupported(env))
  }, [provider])

  // The latest options, read by calls that outlive a render.
  const latest = useRef({ provider, clipWaitMs, lang })
  useEffect(() => {
    latest.current = { provider, clipWaitMs, lang }
  })

  const runRef = useRef<Run | null>(null)
  const storeRef = useRef<ClipStore | null>(null)
  const voicesRef = useRef<SpeechSynthesisVoice[]>([])
  const voicesChecked = useRef(false)
  // Chrome drops an utterance that nothing refers to, and never reports its end.
  const utteranceRef = useRef<unknown>(null)

  const clips = useCallback((): ClipStore => {
    storeRef.current ??= createClipStore()
    return storeRef.current
  }, [])

  /** Change the state, unless the run that wants to has ended. */
  const update = useCallback((run: Run, patch: Partial<SpeechState>) => {
    if (!run.ended) setState((current) => ({ ...current, ...patch }))
  }, [])

  // ── The Orpheus clip ──────────────────────────────────────────────────────

  /** The clip from the server, within `waitMs`; never throws. */
  const fetchClip = useCallback(
    (run: Run, request: SpeechRequest, waitMs: number) =>
      new Promise<{ kind: 'ok'; clip: Blob } | { kind: 'failed'; reason: string }>((resolve) => {
        const controller = new AbortController()
        let settled = false
        const settle = (outcome: { kind: 'ok'; clip: Blob } | { kind: 'failed'; reason: string }) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(outcome)
        }
        // Waiting stops at the deadline even if fetchClip ignores its signal.
        const timer = setTimeout(() => {
          controller.abort()
          settle({ kind: 'failed', reason: 'timeout' })
        }, waitMs)
        run.cleanups.push(() => {
          controller.abort()
          settle({ kind: 'failed', reason: 'aborted' })
        })
        Promise.resolve()
          .then(() => request.fetchClip!(controller.signal))
          .then(
            (clip) =>
              settle(
                clip instanceof Blob && clip.size > 0
                  ? { kind: 'ok', clip }
                  : { kind: 'failed', reason: 'playback' },
              ),
            async (err: unknown) => settle({ kind: 'failed', reason: (await voiceError(err)).code }),
          )
      }),
    [],
  )

  /** Play a clip to its end. Never throws. */
  const playClip = useCallback(
    (run: Run, clip: Blob, key: string | undefined, env: SpeechEnv): Promise<ClipOutcome> =>
      new Promise<ClipOutcome>((resolve) => {
        const urls = env.URL as { createObjectURL: (b: Blob) => string; revokeObjectURL: (u: string) => void }
        const AudioClass = env.Audio as new () => HTMLAudioElement
        let url = ''
        let audio: HTMLAudioElement
        try {
          url = urls.createObjectURL(clip)
          audio = new AudioClass()
        } catch {
          if (url) urls.revokeObjectURL(url)
          resolve({ kind: 'failed', reason: 'playback' })
          return
        }

        let settled = false
        const settle = (outcome: ClipOutcome) => {
          if (settled) return
          settled = true
          audio.onended = null
          audio.onerror = null
          try {
            audio.pause()
          } catch {
            // nothing is playing
          }
          try {
            urls.revokeObjectURL(url)
          } catch {
            // already released
          }
          resolve(outcome)
        }
        const broken = () => {
          if (key) clips().delete(key) // do not play this clip again
          settle({ kind: 'failed', reason: 'playback' })
        }
        run.cleanups.push(() => settle({ kind: 'done' }))

        audio.onended = () => settle({ kind: 'done' })
        audio.onerror = broken
        audio.src = url
        const started = (): void => update(run, { status: 'speaking' })
        try {
          const playing = audio.play() as Promise<void> | undefined
          if (playing && typeof playing.then === 'function') {
            playing.then(started, (err: unknown) => {
              if (run.ended) return
              if (isPlayBlocked(err)) settle({ kind: 'blocked' })
              else broken()
            })
          } else {
            started()
          }
        } catch {
          broken()
        }
      }),
    [clips, update],
  )

  // ── The browser voice ─────────────────────────────────────────────────────

  /** Say one piece. Resolves with how it ended; never throws. */
  const sayPiece = useCallback(
    (
      run: Run,
      synth: SpeechSynthesis,
      Utterance: typeof SpeechSynthesisUtterance,
      piece: string,
      voice: SpeechSynthesisVoice | null,
      language: string,
    ) =>
      new Promise<'done' | 'blocked' | 'failed' | 'cancelled'>((resolve) => {
        const utterance = new Utterance(piece)
        utterance.lang = language
        if (voice) utterance.voice = voice
        utteranceRef.current = utterance

        let timer: ReturnType<typeof setTimeout> | undefined
        const finish = (outcome: 'done' | 'blocked' | 'failed' | 'cancelled') => {
          clearTimeout(timer)
          utterance.onstart = null
          utterance.onend = null
          utterance.onerror = null
          resolve(outcome)
        }
        const watch = (ms: number) => {
          clearTimeout(timer)
          timer = setTimeout(() => finish('failed'), ms)
        }
        run.cleanups.push(() => finish('cancelled'))

        utterance.onstart = () => watch(speechDeadlineMs(piece.length))
        utterance.onend = () => finish('done')
        utterance.onerror = (event) => {
          const kind = speechErrorKind(event.error)
          finish(kind === 'cancelled' ? 'cancelled' : kind === 'blocked' ? 'blocked' : 'failed')
        }
        watch(SPEECH_START_TIMEOUT_MS)
        try {
          synth.speak(utterance)
        } catch {
          finish('failed')
        }
      }),
    [],
  )

  const playBrowser = useCallback(
    async (run: Run, pieces: string[], env: SpeechEnv, language: string) => {
      if (!isBrowserVoiceSupported(env)) {
        update(run, { error: 'unsupported' })
        return
      }
      const synth = env.speechSynthesis as unknown as SpeechSynthesis
      const Utterance = env.SpeechSynthesisUtterance as typeof SpeechSynthesisUtterance
      update(run, { status: 'speaking', source: 'browser' })

      if (voicesRef.current.length === 0 && !voicesChecked.current) {
        const found = await loadVoices(synth as unknown as VoiceSource<SpeechSynthesisVoice>, {
          signal: run.controller.signal,
        })
        if (run.ended) return
        voicesChecked.current = true
        voicesRef.current = found
      }
      const voice = pickVoice(voicesRef.current, language)

      let active = true
      run.cleanups.push(() => {
        if (active) synth.cancel() // stop the speech, and only our own
      })
      for (const piece of pieces) {
        const outcome = await sayPiece(run, synth, Utterance, piece, voice, language)
        if (run.ended) return
        if (outcome === 'blocked') {
          update(run, { blocked: true })
          return
        }
        if (outcome === 'failed') {
          update(run, { error: 'speech_failed' })
          return
        }
        if (outcome === 'cancelled') return
      }
      active = false
    },
    [sayPiece, update],
  )

  // ── One speak() ───────────────────────────────────────────────────────────

  const perform = useCallback(
    async (run: Run, request: SpeechRequest) => {
      const pieces = speechPieces(request.text)
      if (pieces.length === 0) return
      const env = pageEnv()
      const { provider: voiceKind, clipWaitMs: waitMs, lang: language } = latest.current

      if (voiceKind === 'orpheus' && request.fetchClip) {
        if (!isClipPlaybackSupported(env)) {
          update(run, { fellBackFrom: 'unsupported' })
        } else {
          update(run, { status: 'loading', source: 'orpheus' })
          const store = clips()
          let clip = request.key ? store.get(request.key) : undefined
          let outcome: ClipOutcome | null = null
          if (clip === undefined || clip.size === 0) {
            const fetched = await fetchClip(run, request, waitMs)
            if (run.ended) return
            if (fetched.kind === 'ok') {
              clip = fetched.clip
              if (request.key) store.set(request.key, clip)
            } else {
              outcome = { kind: 'failed', reason: fetched.reason }
            }
          }
          if (outcome === null && clip !== undefined) {
            outcome = await playClip(run, clip, request.key, env)
            if (run.ended) return
          }
          if (outcome?.kind === 'done') return
          if (outcome?.kind === 'blocked') {
            update(run, { blocked: true })
            return
          }
          update(run, { fellBackFrom: outcome?.kind === 'failed' ? outcome.reason : 'playback' })
        }
      }
      await playBrowser(run, pieces, env, language)
    },
    [clips, fetchClip, playBrowser, playClip, update],
  )

  const speak = useCallback(
    (request: SpeechRequest): Promise<void> => {
      if (runRef.current) endRun(runRef.current)
      const run = newRun()
      runRef.current = run
      setState(IDLE)

      void (async () => {
        try {
          await perform(run, request)
        } catch {
          update(run, { error: 'speech_failed' }) // a bug must not leave the screen waiting
        } finally {
          update(run, { status: 'idle', source: null })
          if (runRef.current === run) runRef.current = null
          endRun(run)
        }
      })()
      return run.done
    },
    [perform, update],
  )

  const stop = useCallback(() => {
    const run = runRef.current
    runRef.current = null
    if (run) endRun(run)
    setState((current) => ({ ...current, status: 'idle', source: null, blocked: false }))
  }, [])

  // The voices are listed late in Chrome: ask for them now, so that the first question
  // does not wait for them.
  useEffect(() => {
    const env = pageEnv()
    if (!isBrowserVoiceSupported(env)) return
    const controller = new AbortController()
    void loadVoices(env.speechSynthesis as unknown as VoiceSource<SpeechSynthesisVoice>, {
      signal: controller.signal,
    }).then((found) => {
      if (controller.signal.aborted) return
      voicesChecked.current = true
      if (found.length > 0) voicesRef.current = found
    })
    return () => controller.abort()
  }, [])

  // Leaving the screen stops the speech and forgets the clips.
  useEffect(() => {
    return () => {
      const run = runRef.current
      runRef.current = null
      if (run) endRun(run)
      storeRef.current?.clear()
      utteranceRef.current = null
    }
  }, [])

  return { supported, ...state, speak, stop }
}