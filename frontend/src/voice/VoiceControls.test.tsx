// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { VoiceAnswer } from './useVoiceAnswer'
import { ENGLISH_ONLY } from './voiceMessages'
import {
  AnswerVoice,
  ConsentPrompt,
  ConsentStatus,
  HandsFreeSwitch,
  ListenButton,
  ReadAloudSwitch,
  SpeechNotice,
} from './VoiceControls'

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

const LEVEL: VoiceAnswer['level'] = {
  available: true,
  phase: 'waiting',
  meter: 0,
  speaking: false,
  heardSpeech: false,
  outcome: null,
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

// ── The volume meter and the hands-free line ─────────────────────────────────────

describe('AnswerVoice: the volume meter', () => {
  const meter = () => screen.getByRole('meter')
  const bar = () => meter().firstElementChild as HTMLElement

  it('is shown while recording, with a name and a range', () => {
    render(<AnswerVoice voice={answer({ status: 'recording', level: { ...LEVEL, meter: 0.4 } })} />)

    expect(meter().getAttribute('aria-label')).toBe('Microphone volume')
    expect(meter().getAttribute('aria-valuemin')).toBe('0')
    expect(meter().getAttribute('aria-valuemax')).toBe('100')
    expect(meter().getAttribute('aria-valuenow')).toBe('40')
  })

  it('fills as much as the sound', () => {
    const { rerender } = render(
      <AnswerVoice voice={answer({ status: 'recording', level: { ...LEVEL, meter: 0 } })} />,
    )
    expect(bar().style.width).toBe('0%')

    rerender(<AnswerVoice voice={answer({ status: 'recording', level: { ...LEVEL, meter: 0.7 } })} />)
    expect(bar().style.width).toBe('70%')
    expect(meter().getAttribute('aria-valuenow')).toBe('70')

    rerender(<AnswerVoice voice={answer({ status: 'recording', level: { ...LEVEL, meter: 1 } })} />)
    expect(bar().style.width).toBe('100%')
  })

  it.each([
    [1.5, '100%'],
    [-0.3, '0%'],
    [Number.NaN, '0%'],
    [Number.POSITIVE_INFINITY, '0%'],
  ])('keeps a reading of %s inside the bar (%s)', (value, width) => {
    render(<AnswerVoice voice={answer({ status: 'recording', level: { ...LEVEL, meter: value } })} />)

    expect(bar().style.width).toBe(width)
  })

  it('is green while the candidate speaks and grey otherwise', () => {
    const { rerender } = render(<AnswerVoice voice={answer({ status: 'recording', level: LEVEL })} />)
    expect(meter().getAttribute('data-speaking')).toBe('false')
    expect(bar().className).toContain('bg-[#8996AD]')
    expect(bar().className).not.toContain('bg-[#7CFFC4]')

    rerender(
      <AnswerVoice
        voice={answer({ status: 'recording', level: { ...LEVEL, speaking: true, heardSpeech: true } })}
      />,
    )
    expect(meter().getAttribute('data-speaking')).toBe('true')
    expect(bar().className).toContain('bg-[#7CFFC4]')
    expect(bar().className).not.toContain('bg-[#8996AD]')
  })

  it('goes by whether the candidate is speaking now, not by whether they spoke before', () => {
    render(
      <AnswerVoice
        voice={answer({ status: 'recording', level: { ...LEVEL, speaking: false, heardSpeech: true } })}
      />,
    )

    expect(meter().getAttribute('data-speaking')).toBe('false')
    expect(bar().className).toContain('bg-[#8996AD]')
  })

  it('rounds the percentage to the nearest whole number', () => {
    render(<AnswerVoice voice={answer({ status: 'recording', level: { ...LEVEL, meter: 0.456 } })} />)

    expect(meter().getAttribute('aria-valuenow')).toBe('46')
    expect(bar().style.width).toBe('46%')
  })

  it('does not animate for people who ask their system for less motion', () => {
    render(<AnswerVoice voice={answer({ status: 'recording', level: LEVEL })} />)

    expect(bar().className).toContain('motion-reduce:transition-none')
  })

  it.each(['idle', 'requesting', 'transcribing'] as const)('is not shown while %s', (status) => {
    render(<AnswerVoice voice={answer({ status, level: { ...LEVEL, meter: 0.5 } })} />)

    expect(screen.queryByRole('meter')).toBeNull()
  })

  it('is not shown when this browser cannot measure the sound', () => {
    render(<AnswerVoice voice={answer({ status: 'recording', level: { ...LEVEL, available: false } })} />)

    expect(screen.queryByRole('meter')).toBeNull()
    expect(screen.getByText('Recording 0:00 / 2:00. Click to stop.')).toBeTruthy()
  })
})

describe('AnswerVoice: hands-free', () => {
  it('says it is waiting for the candidate to speak', () => {
    render(<AnswerVoice voice={answer({ status: 'recording', autoStop: true, level: LEVEL })} />)

    expect(screen.getByText('Recording 0:00 / 2:00. Waiting for you to speak.')).toBeTruthy()
  })

  it('says it hears the candidate, and then that it stops on a pause', () => {
    const { rerender } = render(
      <AnswerVoice
        voice={answer({
          status: 'recording',
          autoStop: true,
          elapsedSeconds: 4,
          level: { ...LEVEL, speaking: true, heardSpeech: true },
        })}
      />,
    )
    expect(screen.getByText('Recording 0:04 / 2:00. Hearing you. It stops when you pause.')).toBeTruthy()

    rerender(
      <AnswerVoice
        voice={answer({
          status: 'recording',
          autoStop: true,
          elapsedSeconds: 5,
          level: { ...LEVEL, speaking: false, heardSpeech: true },
        })}
      />,
    )
    expect(screen.getByText('Recording 0:05 / 2:00. It stops when you pause.')).toBeTruthy()
  })

  it('keeps the old line when stopping is by hand, whatever the sound does', () => {
    render(
      <AnswerVoice
        voice={answer({
          status: 'recording',
          autoStop: false,
          level: { ...LEVEL, speaking: true, heardSpeech: true },
        })}
      />,
    )

    expect(screen.getByText('Recording 0:00 / 2:00. Click to stop.')).toBeTruthy()
  })

  it('can still be stopped by a click', () => {
    const voice = answer({ status: 'recording', autoStop: true, level: LEVEL })
    render(<AnswerVoice voice={voice} />)

    fireEvent.click(button('Stop recording'))

    expect(voice.stop).toHaveBeenCalledTimes(1)
  })

  it('can be cancelled', () => {
    const voice = answer({ status: 'recording', autoStop: true, level: LEVEL })
    render(<AnswerVoice voice={voice} />)

    fireEvent.click(button('Cancel'))

    expect(voice.cancel).toHaveBeenCalledTimes(1)
  })

  it('tells a screen reader that it stops on a pause, once', () => {
    const { rerender } = render(
      <AnswerVoice voice={answer({ status: 'recording', autoStop: true, level: LEVEL })} />,
    )
    const announced = () => screen.getByRole('status').textContent
    expect(announced()).toBe('Recording started. It stops when you pause.')

    rerender(
      <AnswerVoice
        voice={answer({
          status: 'recording',
          autoStop: true,
          elapsedSeconds: 9,
          level: { ...LEVEL, meter: 0.8, speaking: true, heardSpeech: true },
        })}
      />,
    )
    expect(announced()).toBe('Recording started. It stops when you pause.')
  })

  it('shows the message when nobody spoke, and the microphone ready again', () => {
    const voice = answer({
      status: 'idle',
      error: 'We did not hear anything, so nothing was sent. Click the microphone to try again, or type your answer.',
    })
    render(<AnswerVoice voice={voice} />)

    expect(screen.getByRole('alert').textContent).toContain('We did not hear anything')
    fireEvent.click(button('Record your answer'))
    expect(voice.start).toHaveBeenCalledTimes(1)
  })
})

// ── HandsFreeSwitch ───────────────────────────────────────────────────────────

describe('HandsFreeSwitch', () => {
  it('is a switch with a name, off', () => {
    render(<HandsFreeSwitch on={false} onChange={() => {}} />)

    const control = screen.getByRole('switch', { name: 'Hands-free answers' })
    expect(control.getAttribute('aria-checked')).toBe('false')
  })

  it('is on when on', () => {
    render(<HandsFreeSwitch on onChange={() => {}} />)

    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true')
  })

  it('asks to switch on when it is off', () => {
    const onChange = vi.fn()
    render(<HandsFreeSwitch on={false} onChange={onChange} />)

    fireEvent.click(screen.getByRole('switch'))

    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith(true)
  })

  it('asks to switch off when it is on', () => {
    const onChange = vi.fn()
    render(<HandsFreeSwitch on onChange={onChange} />)

    fireEvent.click(screen.getByRole('switch'))

    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith(false)
  })

  it('explains itself in a tooltip', () => {
    render(<HandsFreeSwitch on={false} onChange={() => {}} />)

    expect(screen.getByRole('switch').getAttribute('title')).toBe(
      'The microphone opens after each question and stops when you pause',
    )
  })

  it('looks different when on, so it can be seen at a glance', () => {
    const { rerender } = render(<HandsFreeSwitch on={false} onChange={() => {}} />)
    const off = screen.getByRole('switch').className
    rerender(<HandsFreeSwitch on onChange={() => {}} />)
    expect(screen.getByRole('switch').className).not.toBe(off)
    expect(screen.getByRole('switch').className).toContain('text-[#7CFFC4]')
  })

  it('is not a submit button, so it cannot send the form it sits in', () => {
    render(<HandsFreeSwitch on={false} onChange={() => {}} />)

    expect(screen.getByRole('switch').getAttribute('type')).toBe('button')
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

// ── ConsentPrompt and ConsentStatus ───────────────────────────────────────────

describe('ConsentPrompt', () => {
  it('is a button that says "Answer by voice"', () => {
    render(<ConsentPrompt onOpen={() => {}} />)

    expect(button('Answer by voice')).toBeTruthy()
  })

  it('opens the agreement when clicked, once', () => {
    const onOpen = vi.fn()
    render(<ConsentPrompt onOpen={onOpen} />)

    fireEvent.click(button('Answer by voice'))

    expect(onOpen).toHaveBeenCalledTimes(1)
  })

  it('does nothing while an answer is being sent', () => {
    const onOpen = vi.fn()
    render(<ConsentPrompt onOpen={onOpen} disabled />)

    expect(button('Answer by voice').disabled).toBe(true)
    fireEvent.click(button('Answer by voice'))

    expect(onOpen).not.toHaveBeenCalled()
  })

  it('is enabled by default', () => {
    render(<ConsentPrompt onOpen={() => {}} />)

    expect(button('Answer by voice').disabled).toBe(false)
  })

  it('is not a submit button, so it cannot send the form it sits in', () => {
    render(<ConsentPrompt onOpen={() => {}} />)

    expect(button('Answer by voice').getAttribute('type')).toBe('button')
  })

  it('does not look like the record button, which is not there yet', () => {
    render(<ConsentPrompt onOpen={() => {}} />)

    expect(screen.queryByRole('button', { name: 'Record your answer' })).toBeNull()
  })
})

describe('ConsentStatus', () => {
  it('says voice answers are on', () => {
    render(<ConsentStatus onWithdraw={() => {}} />)

    expect(screen.getByText('Voice answers: on')).toBeTruthy()
  })

  it('has a button named for what it does, which starts with what is shown', () => {
    render(<ConsentStatus onWithdraw={() => {}} />)

    const withdraw = button(/Withdraw/)
    expect(withdraw.textContent).toBe('Withdraw')
    expect(withdraw.getAttribute('aria-label')).toBe('Withdraw permission to record my voice')
  })

  it('withdraws when clicked, once', () => {
    const onWithdraw = vi.fn()
    render(<ConsentStatus onWithdraw={onWithdraw} />)

    fireEvent.click(button(/Withdraw/))

    expect(onWithdraw).toHaveBeenCalledTimes(1)
  })

  it('shows that it is working, and ignores clicks, while the server is asked', () => {
    const onWithdraw = vi.fn()
    render(<ConsentStatus onWithdraw={onWithdraw} busy />)

    expect(button(/Withdraw/).textContent).toBe('Withdrawing…')
    expect(button(/Withdraw/).getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(button(/Withdraw/))

    expect(onWithdraw).not.toHaveBeenCalled()
  })

  it('keeps the button focusable while it is working, so focus is not lost', () => {
    render(<ConsentStatus onWithdraw={() => {}} busy />)

    expect(button(/Withdraw/).disabled).toBe(false)
  })

  it('is not busy by default', () => {
    render(<ConsentStatus onWithdraw={() => {}} />)

    expect(button(/Withdraw/).getAttribute('aria-disabled')).toBe('false')
  })

  it('is not a submit button, so it cannot send the form it sits in', () => {
    render(<ConsentStatus onWithdraw={() => {}} />)

    expect(button(/Withdraw/).getAttribute('type')).toBe('button')
  })
})

// ── Keyboard focus, tap targets and motion (task 13) ──────────────────────────
//
// jsdom does no layout and draws nothing, so these tests read the classes. They prove the
// right classes are on every control; that the ring shows and the target is big enough is
// checked by hand (see "Accessibility" in docs/architecture/voice.md).

const RING = 'focus-visible:outline-[#7CFFC4]'

const classesOf = (el: Element) => (el.getAttribute('class') ?? '').split(/\s+/)
const hasRing = (el: Element) => {
  const c = classesOf(el)
  return c.includes('focus-visible:outline') && c.includes('focus-visible:outline-2') && c.includes(RING)
}
/** 44 px each way, either by its own size or by a minimum. */
const bigEnough = (el: Element) => {
  const c = classesOf(el)
  return (c.includes('h-11') && c.includes('w-11')) || (c.includes('min-h-[44px]') && c.includes('min-w-[44px]'))
}

describe('every control can be seen with the keyboard and pressed with a thumb', () => {
  function everyButtonOf(label: string, ui: React.ReactElement, role = 'button') {
    render(ui)
    const buttons = screen.getAllByRole(role)
    expect(buttons.length, label).toBeGreaterThan(0)
    for (const b of buttons) {
      const name = `${label}: ${b.getAttribute('aria-label') ?? b.textContent}`
      expect(hasRing(b), `${name} has a focus ring`).toBe(true)
      expect(bigEnough(b), `${name} is 44 px`).toBe(true)
    }
    cleanup()
  }

  it('AnswerVoice, in each state', () => {
    everyButtonOf('idle', <AnswerVoice voice={answer()} />)
    everyButtonOf('requesting', <AnswerVoice voice={answer({ status: 'requesting' })} />)
    everyButtonOf('recording', <AnswerVoice voice={answer({ status: 'recording' })} />)
    everyButtonOf('transcribing', <AnswerVoice voice={answer({ status: 'transcribing' })} />)
    everyButtonOf('with a message', <AnswerVoice voice={answer({ error: 'Something went wrong.' })} />)
    everyButtonOf(
      'recording, with a message',
      <AnswerVoice voice={answer({ status: 'recording', error: 'Something went wrong.' })} />,
    )
  })

  it('the agreement prompt and its status', () => {
    everyButtonOf('prompt', <ConsentPrompt onOpen={() => {}} />)
    everyButtonOf('status', <ConsentStatus onWithdraw={() => {}} />)
    everyButtonOf('status, busy', <ConsentStatus onWithdraw={() => {}} busy />)
  })

  it('both switches, on and off', () => {
    everyButtonOf('read aloud on', <ReadAloudSwitch on onChange={() => {}} />, 'switch')
    everyButtonOf('read aloud off', <ReadAloudSwitch on={false} onChange={() => {}} />, 'switch')
    everyButtonOf('hands-free on', <HandsFreeSwitch on onChange={() => {}} />, 'switch')
    everyButtonOf('hands-free off', <HandsFreeSwitch on={false} onChange={() => {}} />, 'switch')
  })

  it('the listen button, in each state', () => {
    for (const status of ['idle', 'loading', 'speaking'] as const) {
      everyButtonOf(status, <ListenButton status={status} onPlay={() => {}} onStop={() => {}} />)
    }
  })

  it('the Play button of the speech notice', () => {
    everyButtonOf(
      'play',
      <SpeechNotice speech={{ blocked: true, error: null, fellBackFrom: null }} onPlay={() => {}} />,
    )
  })
})

describe('small icons get a 44 px target without pushing things apart', () => {
  it('the listen button is pressed over 44 px but takes the room of 28', () => {
    render(<ListenButton status="idle" onPlay={() => {}} onStop={() => {}} />)

    const c = classesOf(button('Listen to this question'))

    expect(c).toContain('h-11')
    expect(c).toContain('w-11')
    expect(c).toContain('-m-2')
  })

  it('the dismiss cross is pressed over 44 px but takes the room of 16', () => {
    render(<AnswerVoice voice={answer({ error: 'Something went wrong.' })} />)

    const c = classesOf(button('Dismiss message'))

    expect(c).toContain('h-11')
    expect(c).toContain('w-11')
    expect(c).toContain('-m-3.5')
  })
})

describe('spinners stand still for people who asked for less motion', () => {
  const spinners = (container: HTMLElement) =>
    Array.from(container.querySelectorAll('svg')).filter((s) => classesOf(s).includes('animate-spin'))

  it('while the microphone is waited for or the answer is turned into text', () => {
    for (const status of ['requesting', 'transcribing'] as const) {
      const { container } = render(<AnswerVoice voice={answer({ status })} />)

      const found = spinners(container)

      expect(found.length, status).toBe(1)
      expect(classesOf(found[0])).toContain('motion-reduce:animate-none')
      cleanup()
    }
  })

  it('while the voice for a question is loading', () => {
    const { container } = render(<ListenButton status="loading" onPlay={() => {}} onStop={() => {}} />)

    const found = spinners(container)

    expect(found.length).toBe(1)
    expect(classesOf(found[0])).toContain('motion-reduce:animate-none')
  })

  it('the recording button pulses only when motion is welcome', () => {
    render(<AnswerVoice voice={answer({ status: 'recording' })} />)

    const c = classesOf(button('Stop recording'))

    expect(c).toContain('animate-pulse')
    expect(c).toContain('motion-reduce:animate-none')
  })
})

// ── The language (task 13) ────────────────────────────────────────────────────

describe('AnswerVoice: the language', () => {
  it('says beside the microphone that voice is English only', () => {
    render(<AnswerVoice voice={answer()} />)

    const note = screen.getByText(ENGLISH_ONLY)

    expect(note.parentElement).toBe(button('Record your answer').parentElement)
  })

  it.each(['requesting', 'recording', 'transcribing'] as const)('does not say it while %s', (status) => {
    render(<AnswerVoice voice={answer({ status })} />)

    expect(screen.queryByText(ENGLISH_ONLY)).toBeNull()
  })

  it('still says it beside a message, which does not change the language', () => {
    render(<AnswerVoice voice={answer({ error: 'The microphone is blocked.' })} />)

    expect(screen.getByText(ENGLISH_ONLY)).toBeTruthy()
  })

  it('is plain text, not an alert or a status, so a screen reader reads it with the page', () => {
    render(<AnswerVoice voice={answer()} />)

    const note = screen.getByText(ENGLISH_ONLY)

    expect(note.closest('[role="alert"], [role="status"]')).toBeNull()
  })

  it('does not appear on the button that asks for the agreement, which is not the microphone', () => {
    render(<ConsentPrompt onOpen={() => {}} />)

    expect(screen.queryByText(ENGLISH_ONLY)).toBeNull()
  })
})