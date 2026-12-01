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
 *
 * The server's settings (GET /candidate/voice/config) are asked once when the screen
 * opens. If the answer does not come, or is not what we expect, voice stays hidden and
 * the screen works by typing, as before. The "read questions aloud" choice is remembered
 * in this browser (localStorage, one yes/no); it defaults to off, so nothing speaks until
 * the candidate has clicked the switch (which also satisfies the browser's autoplay rule).
 *
 * See docs/architecture/voice.md ("Voice controls").
 */

import { useCallback, useEffect, useState } from 'react'
import { candidateAPI, type VoiceConfig } from '../services/api'
import type { SpeechProvider } from './useSpeech'

/** The key of the remembered choice. It holds "1" or "0", nothing else. */
export const READ_ALOUD_KEY = 'voice.readAloud'

export type VoiceSettingsStatus = 'loading' | 'ready' | 'unavailable'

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
}

/** The server's answer as a VoiceConfig, or null when it is not in the shape we expect. */
export function normalizeVoiceConfig(data: unknown): VoiceConfig | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null
  const raw = data as Record<string, unknown>
  const seconds = raw.max_recording_seconds
  if (typeof raw.enabled !== 'boolean') return null
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return null
  return {
    enabled: raw.enabled,
    tts_provider: raw.tts_provider === 'orpheus' ? 'orpheus' : 'browser',
    max_recording_seconds: Math.floor(seconds),
  }
}

/** Browser storage can be missing or throw (private windows, blocked site data). */
function readChoice(): boolean {
  try {
    return localStorage.getItem(READ_ALOUD_KEY) === '1'
  } catch {
    return false
  }
}

function writeChoice(on: boolean): void {
  try {
    localStorage.setItem(READ_ALOUD_KEY, on ? '1' : '0')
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
  const [chosen, setChosen] = useState(readChoice)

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
    writeChoice(on)
  }, [])

  const config = loaded.config
  const enabled = config?.enabled === true
  const maxRecordingSeconds = config?.max_recording_seconds ?? 0

  return {
    status: loaded.status,
    enabled,
    micAvailable: enabled && maxRecordingSeconds > 0,
    ttsProvider: config?.tts_provider ?? 'browser',
    maxRecordingSeconds,
    readAloud: enabled && chosen,
    setReadAloud,
  }
}