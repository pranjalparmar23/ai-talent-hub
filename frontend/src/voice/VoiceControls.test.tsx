// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { VoiceAnswer } from './useVoiceAnswer'
import { AnswerVoice, ListenButton, ReadAloudSwitch, SpeechNotice } from './VoiceControls'

afterEach(cleanup)

function answer(change: Partial<VoiceAnswer> = {}): VoiceAnswer {
  return {
    supported: true,
    status: 'idle',
    elapsedSeconds: 0,
    maxSeconds: 120,
    level: { available: true, phase: 'idle', meter: 0, speaking: false, heardSpeech: false, outcome: null },
    autoStop: false,
    error: null,
    remaining: null,
    start: vi.fn(async () => {}),
    stop: vi.fn(),
    cancel: vi.fn(),
    clearError: vi.fn(),
    ...change,
  }
}

const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement
const noButton = (name: string | RegExp) => screen.queryByRole('button', { name })

// ── AnswerVoice ───────────────────────────────────────────────────────────────

describe('AnswerVoice: idle', () => {
  it('shows a microphone that starts a recording', () => {
    const voice = answer()
    render(<AnswerVoice voice={voice} />)

    fireEvent.click(button('Record your answer'))

    expect(voice.start).toHaveBeenCalledTimes(1)
  })

  it('shows nothing else: no hint, no cancel, no message', () => {
    render(<AnswerVoice voice={answer()} />)

    expect(noButton('Cancel')).toBeNull()
    expect(noButton('Stop recording')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText(/Recording|Turning|Allow the microphone/)).toBeNull()
  })

  it('is not a submit button, so it cannot send the form it sits in', () => {
    render(<AnswerVoice voice={answer()} />)

    expect(button('Record your answer').type).toBe('button')
  })

  it('cannot start while an answer is being sent', () => {
    const voice = answer()
    render(<AnswerVoice voice={voice} disabled />)

    const mic = button('Record your answer')
    fireEvent.click(mic)

    expect(mic.disabled).toBe(true)
    expect(voice.start).not.toHaveBeenCalled()
  })

  it('still shows the microphone in a browser that cannot record, so that a click explains why', () => {
    render(<AnswerVoice voice={answer({ supported: false })} />)

    expect(button('Record your answer').disabled).toBe(false)
  })
})

describe('AnswerVoice: waiting for the microphone', () => {
  const voice = () => answer({ status: 'requesting' })

  it('says what to do and disables the microphone', () => {
    render(<AnswerVoice voice={voice()} />)

    expect(screen.getByText('Allow the microphone in your browser…')).toBeTruthy()
    expect(button('Waiting for the microphone').disabled).toBe(true)
  })

  it('can be cancelled', () => {
    const v = voice()
    render(<AnswerVoice voice={v} />)

    fireEvent.click(button('Cancel'))

    expect(v.cancel).toHaveBeenCalledTimes(1)
  })
})

describe('AnswerVoice: recording', () => {
  it('shows a stop button instead of the microphone, and stops on a click', () => {
    const voice = answer({ status: 'recording' })
    render(<AnswerVoice voice={voice} />)

    expect(noButton('Record your answer')).toBeNull()
    fireEvent.click(button('Stop recording'))

    expect(voice.stop).toHaveBeenCalledTimes(1)
    expect(voice.start).not.toHaveBeenCalled()
  })

  it('shows the time so far and the longest answer', () => {
    render(<AnswerVoice voice={answer({ status: 'recording', elapsedSeconds: 7 })} />)

    expect(screen.getByText('Recording 0:07 / 2:00. Click to stop.')).toBeTruthy()
  })

  it.each([
    [0, 120, '0:00 / 2:00'],
    [65, 120, '1:05 / 2:00'],
    [59, 60, '0:59 / 1:00'],
    [45, 45, '0:45 / 0:45'],
  ])('writes %i of %i seconds as %s', (elapsedSeconds, maxSeconds, clock) => {
    render(<AnswerVoice voice={answer({ status: 'recording', elapsedSeconds, maxSeconds })} />)

    expect(screen.getByText(`Recording ${clock}. Click to stop.`)).toBeTruthy()
  })

  it('can be cancelled', () => {
    const voice = answer({ status: 'recording' })
    render(<AnswerVoice voice={voice} />)

    fireEvent.click(button('Cancel'))

    expect(voice.cancel).toHaveBeenCalledTimes(1)
  })

  it('can still be stopped when the screen is busy elsewhere', () => {
    const voice = answer({ status: 'recording' })
    render(<AnswerVoice voice={voice} disabled />)

    fireEvent.click(button('Stop recording'))

    expect(voice.stop).toHaveBeenCalledTimes(1)
  })

  it('stops pulsing for people who ask their system for less motion', () => {
    render(<AnswerVoice voice={answer({ status: 'recording' })} />)

    const classes = button('Stop recording').className
    expect(classes).toContain('animate-pulse')
    expect(classes).toContain('motion-reduce:animate-none')
  })
})

describe('AnswerVoice: turning the recording into text', () => {
  const voice = () => answer({ status: 'transcribing' })

  it('says so and disables the microphone', () => {
    render(<AnswerVoice voice={voice()} />)

    expect(screen.getByText('Turning your answer into text…')).toBeTruthy()
    expect(button('Turning your answer into text').disabled).toBe(true)
  })

  it('can be cancelled', () => {
    const v = voice()
    render(<AnswerVoice voice={v} />)

    fireEvent.click(button('Cancel'))

    expect(v.cancel).toHaveBeenCalledTimes(1)
  })
})

describe('AnswerVoice: what a screen reader is told', () => {
  const announced = () => screen.getByRole('status').textContent

  it('says nothing while idle', () => {
    render(<AnswerVoice voice={answer()} />)

    expect(announced()).toBe('')
  })

  it('says when recording has started, once, not every second', () => {
    const { rerender } = render(<AnswerVoice voice={answer({ status: 'recording' })} />)
    expect(announced()).toBe('Recording started.')

    rerender(<AnswerVoice voice={answer({ status: 'recording', elapsedSeconds: 9 })} />)
    expect(announced()).toBe('Recording started.')
  })

  it('says when the text is being made', () => {
    render(<AnswerVoice voice={answer({ status: 'transcribing' })} />)

    expect(announced()).toBe('Turning your answer into text.')
  })

  it('is a polite live region that is not shown on screen', () => {
    render(<AnswerVoice voice={answer()} />)

    const region = screen.getByRole('status')
    expect(region.getAttribute('aria-live')).toBe('polite')
    expect(region.className).toContain('sr-only')
  })
})

describe('AnswerVoice: messages', () => {
  it('shows the error as an alert', () => {
    render(<AnswerVoice voice={answer({ error: 'The microphone is blocked.' })} />)

    expect(screen.getByRole('alert').textContent).toContain('The microphone is blocked.')
  })

  it('lets the candidate dismiss it', () => {
    const voice = answer({ error: 'The microphone is blocked.' })
    render(<AnswerVoice voice={voice} />)

    fireEvent.click(button('Dismiss message'))

    expect(voice.clearError).toHaveBeenCalledTimes(1)
  })

  it('keeps the microphone usable after an error', () => {
    const voice = answer({ error: 'Nothing heard.' })
    render(<AnswerVoice voice={voice} />)

    fireEvent.click(button('Record your answer'))

    expect(voice.start).toHaveBeenCalledTimes(1)
  })

  it.each([
    [3, 'Voice is running low: 3 voice recordings left for now.'],
    [2, 'Voice is running low: 2 voice recordings left for now.'],
    [1, 'Voice is running low: 1 voice recording left for now.'],
    [0, 'Voice is running low: 0 voice recordings left for now.'],
  ])('warns when %i recordings are left', (requests, text) => {
    render(<AnswerVoice voice={answer({ remaining: { requests, seconds: 100 } })} />)

    expect(screen.getByText(text)).toBeTruthy()
  })

  it.each([4, 30])('does not warn when %i are left', (requests) => {
    render(<AnswerVoice voice={answer({ remaining: { requests, seconds: 100 } })} />)

    expect(screen.queryByText(/running low/)).toBeNull()
  })

  it('does not warn when the server could not count', () => {
    render(<AnswerVoice voice={answer({ remaining: null })} />)

    expect(screen.queryByText(/running low/)).toBeNull()
  })

  it('shows the error rather than the warning', () => {
    render(
      <AnswerVoice
        voice={answer({ error: 'Nothing heard.', remaining: { requests: 1, seconds: 10 } })}
      />,
    )

    expect(screen.queryByText(/running low/)).toBeNull()
    expect(screen.getByRole('alert')).toBeTruthy()
  })
})

// ── ReadAloudSwitch ───────────────────────────────────────────────────────────

describe('ReadAloudSwitch', () => {
  it('is a switch with a name, off', () => {
    render(<ReadAloudSwitch on={false} onChange={() => {}} />)

    const control = screen.getByRole('switch', { name: 'Read questions aloud' })
    expect(control.getAttribute('aria-checked')).toBe('false')
  })

  it('is on when on', () => {
    render(<ReadAloudSwitch on onChange={() => {}} />)

    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true')
  })

  it('asks to switch on when it is off', () => {
    const onChange = vi.fn()
    render(<ReadAloudSwitch on={false} onChange={onChange} />)

    fireEvent.click(screen.getByRole('switch'))

    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith(true)
  })

  it('asks to switch off when it is on', () => {
    const onChange = vi.fn()
    render(<ReadAloudSwitch on onChange={onChange} />)

    fireEvent.click(screen.getByRole('switch'))

    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith(false)
  })

  it('is not a submit button', () => {
    render(<ReadAloudSwitch on={false} onChange={() => {}} />)

    expect((screen.getByRole('switch') as HTMLButtonElement).type).toBe('button')
  })
})

// ── ListenButton ──────────────────────────────────────────────────────────────

describe('ListenButton', () => {
  function listen(status: Parameters<typeof ListenButton>[0]['status']) {
    const onPlay = vi.fn()
    const onStop = vi.fn()
    render(<ListenButton status={status} onPlay={onPlay} onStop={onStop} />)
    return { onPlay, onStop }
  }

  it('plays the question when idle', () => {
    const { onPlay, onStop } = listen('idle')

    fireEvent.click(button('Listen to this question'))

    expect(onPlay).toHaveBeenCalledTimes(1)
    expect(onStop).not.toHaveBeenCalled()
  })

  it('stops while the voice is loading', () => {
    const { onPlay, onStop } = listen('loading')

    fireEvent.click(button('Loading the voice. Click to cancel'))

    expect(onStop).toHaveBeenCalledTimes(1)
    expect(onPlay).not.toHaveBeenCalled()
  })

  it('stops while speaking', () => {
    const { onPlay, onStop } = listen('speaking')

    fireEvent.click(button('Stop reading'))

    expect(onStop).toHaveBeenCalledTimes(1)
    expect(onPlay).not.toHaveBeenCalled()
  })

  it.each([
    ['idle', 'false'],
    ['loading', 'true'],
    ['speaking', 'false'],
  ] as const)('is busy only while loading (%s)', (status, busy) => {
    listen(status)

    expect(screen.getByRole('button').getAttribute('aria-busy')).toBe(busy)
  })

  it.each(['idle', 'loading', 'speaking'] as const)('has a name and a tooltip when %s', (status) => {
    listen(status)

    const control = screen.getByRole('button')
    expect(control.getAttribute('aria-label')).toBeTruthy()
    expect(control.getAttribute('title')).toBe(control.getAttribute('aria-label'))
  })

  it('is not a submit button', () => {
    listen('idle')

    expect((screen.getByRole('button') as HTMLButtonElement).type).toBe('button')
  })
})

// ── SpeechNotice ──────────────────────────────────────────────────────────────

describe('SpeechNotice', () => {
  const calm = { blocked: false, error: null, fellBackFrom: null } as const

  it('shows nothing when all is well', () => {
    const { container } = render(<SpeechNotice speech={calm} onPlay={() => {}} />)

    expect(container.textContent).toBe('')
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('asks for a click, with a Play button that reads the question', () => {
    const onPlay = vi.fn()
    render(<SpeechNotice speech={{ ...calm, blocked: true }} onPlay={onPlay} />)

    expect(screen.getByRole('status').textContent).toContain('needs a click')
    fireEvent.click(button('Play'))

    expect(onPlay).toHaveBeenCalledTimes(1)
  })

  it.each([
    [{ ...calm, error: 'unsupported' as const }, 'This browser cannot read aloud'],
    [{ ...calm, error: 'speech_failed' as const }, 'The voice could not read this question'],
    [{ ...calm, fellBackFrom: 'org_minute' }, "Using your browser's voice."],
  ])('says what happened, with no Play button (%#)', (speech, text) => {
    render(<SpeechNotice speech={speech} onPlay={() => {}} />)

    expect(screen.getByRole('status').textContent).toContain(text)
    expect(noButton('Play')).toBeNull()
  })

  it('does not show the code of the failure that led to the browser voice', () => {
    render(<SpeechNotice speech={{ ...calm, fellBackFrom: 'user_daily' }} onPlay={() => {}} />)

    expect(screen.getByRole('status').textContent).not.toContain('user_daily')
  })
})