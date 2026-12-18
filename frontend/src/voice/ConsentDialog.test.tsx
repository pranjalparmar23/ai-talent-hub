// @vitest-environment jsdom
import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConsentDialog, type ConsentDialogProps } from './ConsentDialog'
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

afterEach(() => {
  cleanup()
  document.body.style.overflow = ''
  vi.restoreAllMocks()
})

function props(change: Partial<ConsentDialogProps> = {}): ConsentDialogProps {
  return {
    version: '2026-12-v1',
    outdated: false,
    busy: false,
    onAgree: vi.fn(async () => 'given' as ConsentOutcome),
    onClose: vi.fn(),
    ...change,
  }
}

function open(change: Partial<ConsentDialogProps> = {}) {
  const p = props(change)
  const view = render(<ConsentDialog {...p} />)
  return { ...view, p }
}

const dialog = () => screen.getByRole('dialog')
const agreeButton = () => screen.getByRole('button', { name: AGREE_LABEL })
const declineButton = () => screen.getByRole('button', { name: DECLINE_LABEL })

/** An answer from onAgree that the test lets through when it is ready. */
function deferred() {
  let resolve: (outcome: ConsentOutcome) => void = () => {}
  const promise = new Promise<ConsentOutcome>((r) => (resolve = r))
  return { promise, resolve }
}

// ── What is on the screen ─────────────────────────────────────────────────────

describe('ConsentDialog: what it says', () => {
  it('is a modal dialog named by its title', () => {
    open()

    expect(screen.getByRole('dialog', { name: CONSENT_TITLE })).toHaveProperty('tagName', 'DIV')
    expect(dialog().getAttribute('aria-modal')).toBe('true')
    expect(screen.getByRole('heading', { name: CONSENT_TITLE })).toBeTruthy()
  })

  it('is described by the words that follow, so a screen reader reads them', () => {
    open()

    const description = document.getElementById(dialog().getAttribute('aria-describedby') ?? '')

    expect(description).not.toBeNull()
    expect(description?.textContent).toContain(CONSENT_INTRO)
    expect(description?.textContent).toContain(CONSENT_CLOSING)
    for (const point of CONSENT_POINTS) expect(description?.textContent).toContain(point)
  })

  it('shows every point as a list item', () => {
    open()

    const items = screen.getAllByRole('listitem').map((li) => li.textContent)

    expect(items).toEqual([...CONSENT_POINTS])
  })

  it('shows the wording version', () => {
    open({ version: '2027-03-v2' })

    expect(screen.getByText('Wording version 2027-03-v2')).toBeTruthy()
  })

  it('has the two buttons and nothing else to press', () => {
    open()

    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual([
      DECLINE_LABEL,
      AGREE_LABEL,
    ])
  })

  it('is drawn on the page itself, not inside the part of the screen that opened it', () => {
    const { container } = open()

    expect(container.contains(dialog())).toBe(false)
    expect(document.body.contains(dialog())).toBe(true)
  })

  it('shows the notice for older wording only when it is older', () => {
    const { unmount } = open({ outdated: true })
    expect(screen.getByText(OUTDATED_NOTICE)).toBeTruthy()
    unmount()

    open({ outdated: false })
    expect(screen.queryByText(OUTDATED_NOTICE)).toBeNull()
  })

  it('shows no alert before anything has happened', () => {
    open()

    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('does not call the server or close by itself', () => {
    const { p } = open()

    expect(p.onAgree).not.toHaveBeenCalled()
    expect(p.onClose).not.toHaveBeenCalled()
  })
})

// ── Choosing ──────────────────────────────────────────────────────────────────

describe('ConsentDialog: choosing', () => {
  it('"Not now" closes it without agreeing and without asking the server', () => {
    const { p } = open()

    fireEvent.click(declineButton())

    expect(p.onClose).toHaveBeenCalledTimes(1)
    expect(p.onClose).toHaveBeenCalledWith(false)
    expect(p.onAgree).not.toHaveBeenCalled()
  })

  it('"Agree and continue" asks the server once and then closes, saying it was agreed', async () => {
    const { p } = open()

    await act(async () => {
      fireEvent.click(agreeButton())
    })

    expect(p.onAgree).toHaveBeenCalledTimes(1)
    expect(p.onClose).toHaveBeenCalledTimes(1)
    expect(p.onClose).toHaveBeenCalledWith(true)
  })

  it('does not close before the server has answered', async () => {
    const answer = deferred()
    const { p } = open({ onAgree: vi.fn(() => answer.promise) })

    await act(async () => {
      fireEvent.click(agreeButton())
    })
    expect(p.onClose).not.toHaveBeenCalled()

    await act(async () => answer.resolve('given'))
    expect(p.onClose).toHaveBeenCalledWith(true)
  })

  it('shows that it is waiting, and ignores more clicks, until the server has answered', async () => {
    const answer = deferred()
    const { p } = open({ onAgree: vi.fn(() => answer.promise) })

    await act(async () => {
      fireEvent.click(agreeButton())
    })

    expect(agreeButton().getAttribute('aria-busy')).toBe('true')
    expect(agreeButton().getAttribute('aria-disabled')).toBe('true')
    expect(declineButton().getAttribute('aria-disabled')).toBe('true')

    fireEvent.click(agreeButton())
    fireEvent.click(agreeButton())
    fireEvent.click(declineButton())
    expect(p.onAgree).toHaveBeenCalledTimes(1)
    expect(p.onClose).not.toHaveBeenCalled()

    await act(async () => answer.resolve('failed'))
    expect(agreeButton().getAttribute('aria-busy')).toBe('false')
    expect(agreeButton().getAttribute('aria-disabled')).toBe('false')
  })

  it('treats a call that is already waiting elsewhere (busy) the same way', () => {
    const { p } = open({ busy: true })

    expect(agreeButton().getAttribute('aria-disabled')).toBe('true')
    expect(declineButton().getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(agreeButton())
    fireEvent.click(declineButton())

    expect(p.onAgree).not.toHaveBeenCalled()
    expect(p.onClose).not.toHaveBeenCalled()
  })

  it('keeps both buttons enabled for the keyboard while waiting, so focus is never lost', async () => {
    const answer = deferred()
    open({ onAgree: vi.fn(() => answer.promise) })
    agreeButton().focus()

    await act(async () => {
      fireEvent.click(agreeButton())
    })

    expect((agreeButton() as HTMLButtonElement).disabled).toBe(false)
    expect(document.activeElement).toBe(agreeButton())
  })

  it('says the wording changed, stays open, and lets the candidate agree to the new one', async () => {
    const onAgree = vi.fn<() => Promise<ConsentOutcome>>()
    onAgree.mockResolvedValueOnce('changed').mockResolvedValueOnce('given')
    const { p } = open({ onAgree })

    await act(async () => {
      fireEvent.click(agreeButton())
    })

    expect(screen.getByRole('alert').textContent).toBe(CHANGED_NOTICE)
    expect(p.onClose).not.toHaveBeenCalled()

    await act(async () => {
      fireEvent.click(agreeButton())
    })
    expect(onAgree).toHaveBeenCalledTimes(2)
    expect(p.onClose).toHaveBeenCalledWith(true)
  })

  it('says it could not save, stays open, and lets the candidate try again', async () => {
    const onAgree = vi.fn<() => Promise<ConsentOutcome>>()
    onAgree.mockResolvedValueOnce('failed').mockResolvedValueOnce('given')
    const { p } = open({ onAgree })

    await act(async () => {
      fireEvent.click(agreeButton())
    })

    expect(screen.getByRole('alert').textContent).toBe(FAILED_NOTICE)
    expect(p.onClose).not.toHaveBeenCalled()

    await act(async () => {
      fireEvent.click(agreeButton())
    })
    expect(p.onClose).toHaveBeenCalledWith(true)
  })

  it('treats a call that throws as not saved', async () => {
    const { p } = open({
      onAgree: vi.fn(async () => {
        throw new Error('down')
      }),
    })

    await act(async () => {
      fireEvent.click(agreeButton())
    })

    expect(screen.getByRole('alert').textContent).toBe(FAILED_NOTICE)
    expect(p.onClose).not.toHaveBeenCalled()
  })

  it('takes the notice away while the next try is waiting', async () => {
    const onAgree = vi.fn<() => Promise<ConsentOutcome>>()
    const second = deferred()
    onAgree.mockResolvedValueOnce('failed').mockImplementationOnce(() => second.promise)
    open({ onAgree })

    await act(async () => {
      fireEvent.click(agreeButton())
    })
    expect(screen.queryByRole('alert')).not.toBeNull()

    await act(async () => {
      fireEvent.click(agreeButton())
    })
    expect(screen.queryByRole('alert')).toBeNull()

    await act(async () => second.resolve('failed'))
    expect(screen.queryByRole('alert')).not.toBeNull()
  })

  it('shows the notice for the change instead of the older-wording one', async () => {
    open({ outdated: true, onAgree: vi.fn(async () => 'changed' as ConsentOutcome) })
    expect(screen.queryByText(OUTDATED_NOTICE)).not.toBeNull()

    await act(async () => {
      fireEvent.click(agreeButton())
    })

    expect(screen.queryByText(OUTDATED_NOTICE)).toBeNull()
    expect(screen.getByRole('alert').textContent).toBe(CHANGED_NOTICE)
  })

  it('does nothing more when the answer arrives after the dialog has gone', async () => {
    const answer = deferred()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { p, unmount } = open({ onAgree: vi.fn(() => answer.promise) })

    await act(async () => {
      fireEvent.click(agreeButton())
    })
    unmount()
    await act(async () => answer.resolve('given'))

    expect(p.onClose).not.toHaveBeenCalled()
    expect(errors).not.toHaveBeenCalled()
  })
})

// ── Escape and clicks outside ─────────────────────────────────────────────────

describe('ConsentDialog: closing without agreeing', () => {
  it('closes on Escape, from wherever the focus is', () => {
    const { p } = open()

    fireEvent.keyDown(agreeButton(), { key: 'Escape' })

    expect(p.onClose).toHaveBeenCalledTimes(1)
    expect(p.onClose).toHaveBeenCalledWith(false)
  })

  it('closes on Escape pressed on the page itself', () => {
    const { p } = open()

    fireEvent.keyDown(document, { key: 'Escape' })

    expect(p.onClose).toHaveBeenCalledWith(false)
  })

  it('ignores every other key', () => {
    const { p } = open()

    for (const key of ['Enter', ' ', 'Esc', 'a', 'Tab']) fireEvent.keyDown(dialog(), { key })

    expect(p.onClose).not.toHaveBeenCalled()
  })

  it('ignores Escape that something else already used', () => {
    const { p } = open()
    const handled = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true, bubbles: true })
    handled.preventDefault()

    document.dispatchEvent(handled)

    expect(p.onClose).not.toHaveBeenCalled()
  })

  it('ignores Escape while the server is being asked', async () => {
    const answer = deferred()
    const { p } = open({ onAgree: vi.fn(() => answer.promise) })
    await act(async () => {
      fireEvent.click(agreeButton())
    })

    fireEvent.keyDown(document, { key: 'Escape' })

    expect(p.onClose).not.toHaveBeenCalled()
  })

  it('ignores Escape while a call is busy elsewhere', () => {
    const { p } = open({ busy: true })

    fireEvent.keyDown(document, { key: 'Escape' })

    expect(p.onClose).not.toHaveBeenCalled()
  })

  it('stops listening for Escape once it has gone', () => {
    const { p, unmount } = open()

    unmount()
    fireEvent.keyDown(document, { key: 'Escape' })

    expect(p.onClose).not.toHaveBeenCalled()
  })

  it('closes when the page behind it is pressed', () => {
    const { p } = open()

    fireEvent.mouseDown(dialog().parentElement as HTMLElement)

    expect(p.onClose).toHaveBeenCalledWith(false)
  })

  it('does not close when the dialog itself is pressed', () => {
    const { p } = open()

    fireEvent.mouseDown(dialog())
    fireEvent.mouseDown(screen.getByText(CONSENT_INTRO))
    fireEvent.click(dialog())

    expect(p.onClose).not.toHaveBeenCalled()
  })

  it('does not close on a click of the page behind, only on a press', () => {
    const { p } = open()

    fireEvent.click(dialog().parentElement as HTMLElement)

    expect(p.onClose).not.toHaveBeenCalled()
  })

  it('ignores a press on the page behind while the server is being asked', async () => {
    const answer = deferred()
    const { p } = open({ onAgree: vi.fn(() => answer.promise) })
    await act(async () => {
      fireEvent.click(agreeButton())
    })

    fireEvent.mouseDown(dialog().parentElement as HTMLElement)

    expect(p.onClose).not.toHaveBeenCalled()
  })
})

// ── Focus ─────────────────────────────────────────────────────────────────────

describe('ConsentDialog: focus', () => {
  function opener() {
    const button = document.createElement('button')
    button.textContent = 'Answer by voice'
    document.body.appendChild(button)
    button.focus()
    return button
  }

  it('moves into the dialog when it opens', () => {
    const outside = opener()

    open()

    expect(document.activeElement).toBe(dialog())
    outside.remove()
  })

  it('goes back to where it was when the dialog closes', () => {
    const outside = opener()
    const { unmount } = open()
    expect(document.activeElement).not.toBe(outside)

    unmount()

    expect(document.activeElement).toBe(outside)
    outside.remove()
  })

  it('does not fail when the place it came from is gone', () => {
    const outside = opener()
    const { unmount } = open()
    outside.remove()

    expect(() => unmount()).not.toThrow()
  })

  it('does not fail when nothing had the focus', () => {
    ;(document.activeElement as HTMLElement | null)?.blur()

    const { unmount } = open()

    expect(() => unmount()).not.toThrow()
    expect(document.activeElement).toBe(document.body)
  })

  it('goes round: Tab on the last button goes to the first', () => {
    open()
    agreeButton().focus()

    const proceeded = fireEvent.keyDown(agreeButton(), { key: 'Tab' })

    expect(proceeded).toBe(false)
    expect(document.activeElement).toBe(declineButton())
  })

  it('goes round: Shift+Tab on the first button goes to the last', () => {
    open()
    declineButton().focus()

    const proceeded = fireEvent.keyDown(declineButton(), { key: 'Tab', shiftKey: true })

    expect(proceeded).toBe(false)
    expect(document.activeElement).toBe(agreeButton())
  })

  it('goes round: Shift+Tab from the dialog itself goes to the last button', () => {
    open()
    expect(document.activeElement).toBe(dialog())

    const proceeded = fireEvent.keyDown(dialog(), { key: 'Tab', shiftKey: true })

    expect(proceeded).toBe(false)
    expect(document.activeElement).toBe(agreeButton())
  })

  it('lets Tab move on by itself when it stays inside', () => {
    open()

    expect(fireEvent.keyDown(dialog(), { key: 'Tab' })).toBe(true)
    declineButton().focus()
    expect(fireEvent.keyDown(declineButton(), { key: 'Tab' })).toBe(true)
    agreeButton().focus()
    expect(fireEvent.keyDown(agreeButton(), { key: 'Tab', shiftKey: true })).toBe(true)
  })

  it('keeps Tab inside the dialog when nothing in it can take the focus', () => {
    open()
    for (const button of dialog().querySelectorAll('button')) button.disabled = true

    expect(fireEvent.keyDown(dialog(), { key: 'Tab' })).toBe(false)
    expect(fireEvent.keyDown(dialog(), { key: 'Tab', shiftKey: true })).toBe(false)
  })

  it('leaves the focus alone on closing when what had it before was not an HTML element', () => {
    const picture = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    picture.setAttribute('tabindex', '0')
    document.body.appendChild(picture)
    picture.focus()
    expect(document.activeElement).toBe(picture)
    const { unmount } = open()
    expect(document.activeElement).toBe(dialog())

    expect(() => unmount()).not.toThrow()

    expect(document.activeElement).not.toBe(picture)
    picture.remove()
  })

  it('pulls focus back when it moves to the page behind', () => {
    const outside = opener()
    open()
    declineButton().focus()

    outside.focus()

    expect(document.activeElement).toBe(dialog())
    outside.remove()
  })

  it('leaves focus alone when it moves between its own buttons', () => {
    open()

    declineButton().focus()
    agreeButton().focus()

    expect(document.activeElement).toBe(agreeButton())
  })

  it('stops pulling focus once it has gone', () => {
    const outside = opener()
    const { unmount } = open()
    unmount()
    const other = document.createElement('button')
    document.body.appendChild(other)

    other.focus()

    expect(document.activeElement).toBe(other)
    outside.remove()
    other.remove()
  })

  it('keeps focus on the button when a try fails, so the candidate can press it again', async () => {
    open({ onAgree: vi.fn(async () => 'failed' as ConsentOutcome) })
    agreeButton().focus()

    await act(async () => {
      fireEvent.click(agreeButton())
    })

    expect(document.activeElement).toBe(agreeButton())
  })

  it('works in React strict mode: focus ends up inside, and goes back only at the end', () => {
    const outside = opener()
    const p = props()

    const { unmount } = render(
      <StrictMode>
        <ConsentDialog {...p} />
      </StrictMode>,
    )
    expect(document.activeElement).toBe(dialog())

    unmount()
    expect(document.activeElement).toBe(outside)
    outside.remove()
  })
})

// ── The page behind ───────────────────────────────────────────────────────────

describe('ConsentDialog: the page behind', () => {
  it('cannot scroll while it is open, and can again after', () => {
    const { unmount } = open()
    expect(document.body.style.overflow).toBe('hidden')

    unmount()

    expect(document.body.style.overflow).toBe('')
  })

  it('gives back the setting the page had', () => {
    document.body.style.overflow = 'scroll'
    const { unmount } = open()
    expect(document.body.style.overflow).toBe('hidden')

    unmount()

    expect(document.body.style.overflow).toBe('scroll')
  })

  it('leaves the page as it was after strict mode mounts it twice', () => {
    document.body.style.overflow = 'scroll'
    const { unmount } = render(
      <StrictMode>
        <ConsentDialog {...props()} />
      </StrictMode>,
    )

    unmount()

    expect(document.body.style.overflow).toBe('scroll')
  })

  it('takes itself off the page when it closes', () => {
    const { unmount } = open()

    unmount()

    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('writes nothing to the console', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => {}),
    )

    open()
    await act(async () => {
      fireEvent.click(agreeButton())
    })

    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
  })
})