/**
 * useVoiceSettings — what the server allows, and what the candidate chose
 * (Phase 8, task 8).
 *
 *   const voice = useVoiceSettings()
 *   voice.micAvailable   // show the microphone
 *   voice.enabled        // show the read-aloud switch and Replay
 *   voice.ttsProvider    // for useSpeech
 *   voice.maxRecordingSeconds // for useVoiceRecorder
 *   voice.readAloud / voice.setReadAloud(true)
 *   voice.handsFree / voice.setHandsFree(true)
 *   voice.canRecord      // the mic may record (available, and the candidate agreed)
 *   voice.consentGiven / voice.giveConsent() / voice.withdrawConsent()
 *   voice.markConsentMissing()   // the server said consent_required
 *
 * The server's settings (GET /candidate/voice/config) are asked once when the screen
 * opens. If the answer does not come, or is not what we expect, voice stays hidden and
 * the screen works by typing, as before. The "read questions aloud" choice is remembered
 * in this browser (localStorage, one yes/no); it defaults to off, so nothing speaks until
 * the candidate has clicked the switch (which also satisfies the browser's autoplay rule).
 * Hands-free (task 9) is remembered the same way, and is off by default for the same
 * reason: the microphone never opens by itself until the candidate has asked for it.
 *
 * Recording needs the candidate's agreement (task 12). The server keeps it for the account
 * and sends it with the settings: `consentGiven`. Until it is given `canRecord` is false,
 * and so is hands-free, whatever was chosen before, so the microphone never opens without
 * it. `giveConsent` and `withdrawConsent` ask the server and change the state only when it
 * says yes. Reading questions aloud needs no agreement.
 *
 * See docs/architecture/voice.md ("Voice controls").
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { voiceError } from '../shared/errors'
import { candidateAPI, type VoiceConfig, type VoiceConsent } from '../services/api'
import type { SpeechProvider } from './useSpeech'

/** The key of the remembered choice. It holds "1" or "0", nothing else. */
export const READ_ALOUD_KEY = 'voice.readAloud'
/** The key of the hands-free choice. It holds "1" or "0", nothing else. */
export const HANDS_FREE_KEY = 'voice.handsFree'

export type VoiceSettingsStatus = 'loading' | 'ready' | 'unavailable'

/**
 * How asking to agree ended:
 *   given    the server recorded the agreement
 *   changed  the wording changed while the candidate was reading it: the new wording is
 *            loaded (`consentVersion`), and the candidate has to read it and agree again
 *   failed   nothing was recorded (no answer, a refusal, or the settings are not loaded)
 */
export type ConsentOutcome = 'given' | 'changed' | 'failed'

export interface VoiceSettings {
  status: VoiceSettingsStatus
  /** The server has voice on: the read-aloud switch and Replay may be shown. */
  enabled: boolean
  /** Speech to text works on the server: the microphone may be shown. */
  micAvailable: boolean
  /** Which voice reads the questions. 'browser' until the server has said otherwise. */
  ttsProvider: SpeechProvider
  /** The longest recording the server accepts. Meaningful only when `micAvailable`. */
  maxRecordingSeconds: number
  /** Questions are read aloud as they arrive: chosen by the candidate, and voice is on. */
  readAloud: boolean
  /** Remember the choice. */
  setReadAloud: (on: boolean) => void
  /**
   * Hands-free answers: the microphone opens after each question and stops on a pause.
   * Chosen by the candidate, the microphone is available, and the candidate has agreed
   * to being recorded.
   */
  handsFree: boolean
  /** Remember the choice. */
  setHandsFree: (on: boolean) => void
  /** The candidate has agreed to the wording in force now. False until the server says so. */
  consentGiven: boolean
  /** They agreed to an older wording and must agree again. */
  consentOutdated: boolean
  /** The wording in force now, to be sent back with the agreement. '' until it is known. */
  consentVersion: string
  /** A call to agree or to withdraw is waiting for the server. */
  consentBusy: boolean
  /**
   * The microphone may record: it is available and the candidate has agreed. When the
   * microphone is available but this is false, the button should ask for the agreement.
   */
  canRecord: boolean
  /** Agree to the wording in `consentVersion`. Never throws. */
  giveConsent: () => Promise<ConsentOutcome>
  /** Withdraw. True when the server took the agreement back. Never throws. */
  withdrawConsent: () => Promise<boolean>
  /**
   * The server just refused a recording because the agreement is missing (consent_required):
   * it is no longer given, whatever the settings said when the screen opened. Changes the
   * state only, with no call; the candidate can agree again.
   */
  markConsentMissing: () => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The server's word on the agreement as a VoiceConsent, or null when it is not in shape. */
export function normalizeConsent(data: unknown): VoiceConsent | null {
  if (!isRecord(data)) return null
  if (typeof data.given !== 'boolean') return null
  if (typeof data.version !== 'string' || data.version.trim() === '') return null
  return {
    given: data.given,
    version: data.version,
    accepted_at: typeof data.accepted_at === 'string' ? data.accepted_at : null,
    outdated: data.outdated === true,
  }
}

/** The server's answer as a VoiceConfig, or null when it is not in the shape we expect. */
export function normalizeVoiceConfig(data: unknown): VoiceConfig | null {
  if (!isRecord(data)) return null
  const raw = data
  const seconds = raw.max_recording_seconds
  if (typeof raw.enabled !== 'boolean') return null
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return null
  const consent = normalizeConsent(raw.consent)
  if (!consent) return null
  return {
    enabled: raw.enabled,
    tts_provider: raw.tts_provider === 'orpheus' ? 'orpheus' : 'browser',
    max_recording_seconds: Math.floor(seconds),
    consent,
  }
}

/** Ask for the settings again. Null when the call fails or the answer is not in shape. */
async function fetchConfig(): Promise<VoiceConfig | null> {
  try {
    return normalizeVoiceConfig((await candidateAPI.getVoiceConfig()).data)
  } catch {
    return null
  }
}

/** Browser storage can be missing or throw (private windows, blocked site data). */
function readChoice(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1'
  } catch {
    return false
  }
}

function writeChoice(key: string, on: boolean): void {
  try {
    localStorage.setItem(key, on ? '1' : '0')
  } catch {
    // The choice still holds until the page is closed.
  }
}

interface Loaded {
  status: VoiceSettingsStatus
  config: VoiceConfig | null
}

export function useVoiceSettings(): VoiceSettings {
  const [loaded, setLoaded] = useState<Loaded>({ status: 'loading', config: null })
  const [chosen, setChosen] = useState(() => readChoice(READ_ALOUD_KEY))
  const [chosenHandsFree, setChosenHandsFree] = useState(() => readChoice(HANDS_FREE_KEY))
  const [consentBusy, setConsentBusy] = useState(false)
  // What the callbacks below read, so that they can keep the same identity on every render.
  const configRef = useRef<VoiceConfig | null>(null)
  const mounted = useRef(true)
  const giving = useRef<Promise<ConsentOutcome> | null>(null)
  const withdrawing = useRef<Promise<boolean> | null>(null)

  useEffect(() => {
    configRef.current = loaded.config
  }, [loaded.config])

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    const settle = (config: VoiceConfig | null) => {
      if (!cancelled) setLoaded({ status: config ? 'ready' : 'unavailable', config })
    }
    candidateAPI
      .getVoiceConfig()
      .then((response) => settle(normalizeVoiceConfig(response.data)))
      .catch(() => settle(null))
    return () => {
      cancelled = true
    }
  }, [])

  const setReadAloud = useCallback((on: boolean) => {
    setChosen(on)
    writeChoice(READ_ALOUD_KEY, on)
  }, [])

  const setHandsFree = useCallback((on: boolean) => {
    setChosenHandsFree(on)
    writeChoice(HANDS_FREE_KEY, on)
  }, [])

  const setConsent = useCallback((consent: VoiceConsent) => {
    if (!mounted.current) return
    setLoaded((now) => (now.config ? { ...now, config: { ...now.config, consent } } : now))
  }, [])

  const giveConsent = useCallback((): Promise<ConsentOutcome> => {
    if (giving.current) return giving.current
    const version = configRef.current?.consent.version ?? ''
    if (version === '') return Promise.resolve('failed')

    const run = async (): Promise<ConsentOutcome> => {
      try {
        const response = await candidateAPI.giveVoiceConsent(version)
        const consent = normalizeConsent(response.data)
        if (!consent || !consent.given) return 'failed'
        setConsent(consent)
        return 'given'
      } catch (error) {
        if ((await voiceError(error)).code !== 'consent_version_changed') return 'failed'
        // The wording changed while the candidate was reading: load the new one.
        const fresh = await fetchConfig()
        if (!fresh) return 'failed'
        if (mounted.current) setLoaded({ status: 'ready', config: fresh })
        return fresh.consent.given ? 'given' : 'changed'
      }
    }

    setConsentBusy(true)
    const promise = run().finally(() => {
      giving.current = null
      if (mounted.current) setConsentBusy(false)
    })
    giving.current = promise
    return promise
  }, [setConsent])

  const withdrawConsent = useCallback((): Promise<boolean> => {
    if (withdrawing.current) return withdrawing.current

    const run = async (): Promise<boolean> => {
      try {
        const response = await candidateAPI.withdrawVoiceConsent()
        const consent = normalizeConsent(response.data)
        if (consent) {
          setConsent(consent)
          return !consent.given
        }
        // The server said yes but not in a shape we can read: it did withdraw.
        const now = configRef.current?.consent
        if (now) setConsent({ ...now, given: false, accepted_at: null, outdated: false })
        return true
      } catch {
        return false
      }
    }

    setConsentBusy(true)
    const promise = run().finally(() => {
      withdrawing.current = null
      if (mounted.current) setConsentBusy(false)
    })
    withdrawing.current = promise
    return promise
  }, [setConsent])

  const markConsentMissing = useCallback(() => {
    setLoaded((now) =>
      now.config && now.config.consent.given
        ? {
            ...now,
            config: {
              ...now.config,
              consent: { ...now.config.consent, given: false, accepted_at: null },
            },
          }
        : now,
    )
  }, [])

  const config = loaded.config
  const enabled = config?.enabled === true
  const maxRecordingSeconds = config?.max_recording_seconds ?? 0
  const micAvailable = enabled && maxRecordingSeconds > 0
  const consentGiven = config?.consent.given === true
  const canRecord = micAvailable && consentGiven

  return {
    status: loaded.status,
    enabled,
    micAvailable,
    ttsProvider: config?.tts_provider ?? 'browser',
    maxRecordingSeconds,
    readAloud: enabled && chosen,
    setReadAloud,
    handsFree: canRecord && chosenHandsFree,
    setHandsFree,
    consentGiven,
    consentOutdated: config?.consent.outdated === true,
    consentVersion: config?.consent.version ?? '',
    consentBusy,
    canRecord,
    giveConsent,
    withdrawConsent,
    markConsentMissing,
  }
}