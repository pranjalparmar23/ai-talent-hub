/**
 * ConsentDialog — asks the candidate to agree to being recorded (Phase 8, task 12).
 *
 *   {asking && (
 *     <ConsentDialog
 *       version={voice.consentVersion}
 *       outdated={voice.consentOutdated}
 *       busy={voice.consentBusy}
 *       onAgree={voice.giveConsent}
 *       onClose={(agreed) => setAsking(false)}
 *     />
 *   )}
 *
 * It shows the words (consentText.ts) and two buttons. It does not start a recording: when
 * the candidate agrees it only reports `onClose(true)`, and they press the microphone
 * themselves. Closing without agreeing (Not now, Escape, a click outside) reports
 * `onClose(false)` and records nothing.
 *
 * Keyboard and screen readers: it is a modal dialog with a name and a description; focus
 * moves into it when it opens, stays inside while it is open (Tab and Shift+Tab go round,
 * and focus that strays is pulled back), and goes back to where it was when it closes.
 * Escape closes it. While the server is being asked, nothing closes it and the buttons
 * ignore clicks (they stay focusable, so focus is never lost).
 *
 * It is mounted only while it is open: its focus and scroll handling start when it
 * appears and end when it goes. See docs/architecture/voice.md ("Privacy and consent").
 */

import { Loader2, ShieldCheck } from 'lucide-react'
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from 'react'
import { createPortal } from 'react-dom'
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
import type { ConsentOutcome } from './useVoiceSettings'

const SERIF = { fontFamily: '"Instrument Serif", "Iowan Old Style", Georgia, serif' }
const MUTED = 'text-[#8996AD]'
const FOCUS_RING =
  'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 ' +
  'focus-visible:outline-[#7CFFC4]'

const FOCUSABLE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'

export interface ConsentDialogProps {
  /** The wording version shown (useVoiceSettings.consentVersion). */
  version: string
  /** They agreed to older wording before, so they are asked again. */
  outdated: boolean
  /** A call to the server is waiting (useVoiceSettings.consentBusy). */
  busy: boolean
  /** Ask the server to record the agreement (useVoiceSettings.giveConsent). */
  onAgree: () => Promise<ConsentOutcome>
  /** Close the dialog. `agreed` is true only after the server recorded the agreement. */
  onClose: (agreed: boolean) => void
}

type Notice = 'changed' | 'failed' | null

function focusableIn(root: HTMLElement | null): HTMLElement[] {
  if (!root) return []
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => !(el as HTMLButtonElement).disabled,
  )
}

export function ConsentDialog({ version, outdated, busy, onAgree, onClose }: ConsentDialogProps) {
  const titleId = useId()
  const bodyId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)
  const mounted = useRef(true)
  const asking = useRef(false)
  const [waiting, setWaiting] = useState(false)
  const [notice, setNotice] = useState<Notice>(null)
  const locked = busy || waiting

  // Come in: remember where focus was, move it into the dialog, keep it there, and stop the
  // page behind from scrolling. Go out: undo all four, in this order: stop pulling focus
  // back first, or it would take the focus that is being given back to the page.
  useEffect(() => {
    mounted.current = true
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    // Focus that strays outside (a click on the page behind, a screen reader's cursor)
    // is pulled back in.
    const pullBack = (event: FocusEvent) => {
      const dialog = dialogRef.current
      if (dialog && event.target instanceof Node && !dialog.contains(event.target)) dialog.focus()
    }
    document.addEventListener('focusin', pullBack)
    dialogRef.current?.focus()

    return () => {
      document.removeEventListener('focusin', pullBack)
      mounted.current = false
      document.body.style.overflow = overflow
      if (opener && opener !== document.body && document.contains(opener)) opener.focus()
    }
  }, [])

  // Escape means "Not now", unless the server is being asked.
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || locked) return
      onClose(false)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [locked, onClose])

  const agree = useCallback(async () => {
    if (asking.current || busy) return
    asking.current = true
    setNotice(null)
    setWaiting(true)
    let outcome: ConsentOutcome
    try {
      outcome = await onAgree()
    } catch {
      outcome = 'failed'
    }
    asking.current = false
    if (!mounted.current) return
    setWaiting(false)
    if (outcome === 'given') onClose(true)
    else setNotice(outcome === 'changed' ? 'changed' : 'failed')
  }, [busy, onAgree, onClose])

  const decline = useCallback(() => {
    if (!locked) onClose(false)
  }, [locked, onClose])

  // Tab goes round inside the dialog instead of out to the page.
  const keepFocusInside = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return
    const items = focusableIn(dialogRef.current)
    if (items.length === 0) {
      event.preventDefault()
      return
    }
    const first = items[0]!
    const last = items[items.length - 1]!
    const active = document.activeElement
    if (event.shiftKey && (active === first || active === dialogRef.current)) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && active === last) {
      event.preventDefault()
      first.focus()
    }
  }

  // mousedown, not click: selecting text and letting go outside must not close it.
  const clickOutside = (event: MouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) decline()
  }

  const buttonBase = `rounded px-5 py-2 text-sm font-medium transition-colors ${FOCUS_RING}`
  const disabledLook = locked ? ' opacity-60 cursor-not-allowed' : ''

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm"
      onMouseDown={clickOutside}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        tabIndex={-1}
        onKeyDown={keepFocusInside}
        className="w-full max-w-lg max-h-[90vh] overflow-y-auto bg-[#141B2D] border border-white/[0.08] rounded-lg shadow-2xl outline-none"
      >
        <div className="p-6 space-y-4">
          <div className="flex items-center gap-3">
            <ShieldCheck size={20} className="text-[#7CFFC4] shrink-0" aria-hidden="true" />
            <h2 id={titleId} className="text-2xl text-[#E7ECF3] leading-tight" style={SERIF}>
              {CONSENT_TITLE}
            </h2>
          </div>

          {outdated && notice === null && (
            <p className="text-sm text-[#FFD27A]">{OUTDATED_NOTICE}</p>
          )}
          {notice !== null && (
            <p role="alert" className="text-sm text-[#FFD27A]">
              {notice === 'changed' ? CHANGED_NOTICE : FAILED_NOTICE}
            </p>
          )}

          <div id={bodyId} className="space-y-3 text-sm text-[#E7ECF3]">
            <p>{CONSENT_INTRO}</p>
            <ul className="list-disc pl-5 space-y-2">
              {CONSENT_POINTS.map((point) => (
                <li key={point}>{point}</li>
              ))}
            </ul>
            <p>{CONSENT_CLOSING}</p>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-3 pt-2">
            <button
              type="button"
              onClick={decline}
              aria-disabled={locked}
              className={`${buttonBase} border border-white/[0.08] ${MUTED} hover:text-[#E7ECF3]${disabledLook}`}
            >
              {DECLINE_LABEL}
            </button>
            <button
              type="button"
              onClick={() => void agree()}
              aria-disabled={locked}
              aria-busy={locked}
              className={`${buttonBase} flex items-center gap-2 bg-[#7CFFC4] text-[#0B1220] hover:bg-[#5DE9A8]${disabledLook}`}
            >
              {locked && <Loader2 size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />}
              {AGREE_LABEL}
            </button>
          </div>

          <p className={`text-xs ${MUTED}`}>Wording version {version}</p>
        </div>
      </div>
    </div>,
    document.body,
  )
}