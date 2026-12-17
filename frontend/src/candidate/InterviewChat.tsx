import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import toast from 'react-hot-toast'
import { ArrowLeft, ArrowRight, Loader2, Send } from 'lucide-react'
import { candidateAPI, MAX_VOICE_CLIPS, type InterviewMessage } from '../services/api'
import { FOCUS_RING, SPIN, TAP_TARGET, prefersReducedMotion } from '../shared/a11y'
import { errorMessage, errorStatus } from '../shared/errors'
import { useDocumentTitle } from '../shared/useDocumentTitle'
import { Notice, SourceList } from '../shared/Sources'
import { readOpening, type OpeningMaterial } from '../shared/sourceHelpers'
import { ConsentDialog } from '../voice/ConsentDialog'
import { useSpeech } from '../voice/useSpeech'
import { useVoiceAnswer, type VoiceAnswer } from '../voice/useVoiceAnswer'
import { useVoiceSettings } from '../voice/useVoiceSettings'
import { CHECK_SPOKEN } from '../voice/voiceMessages'
import {
  AnswerVoice,
  ConsentPrompt,
  ConsentStatus,
  HandsFreeSwitch,
  ListenButton,
  ReadAloudSwitch,
  SpeechNotice,
} from '../voice/VoiceControls'

/** The most the answer box takes (its maxLength). */
const DRAFT_LIMIT = 4000

/** Hands-free: how long after a question has been read the microphone opens. */
const HANDS_FREE_PAUSE_MS = 300

const SERIF = { fontFamily: '"Instrument Serif", "Iowan Old Style", Georgia, serif' }

type Meta = {
  company: string
  role: string
  questionNumber: number
  maxQuestions: number
  complete: boolean
}

export default function InterviewChat() {
  const { sessionId } = useParams<{ sessionId: string }>()
  const navigate = useNavigate()

  const [messages, setMessages] = useState<InterviewMessage[]>([])
  const [meta, setMeta] = useState<Meta | null>(null)
  // What the opening question was based on. The backend saves it with the session, so it
  // is there after a refresh, in a new tab and from a pasted link. Old sessions have none.
  const [opening, setOpening] = useState<OpeningMaterial | null>(null)
  const [draft, setDraft] = useState('')
  const [loading, setLoading] = useState(true)
  const [sending, setSending] = useState(false)
  // What a screen reader is told when something changes that it cannot see: a new question,
  // the words of a recording. `n` makes the same sentence said twice be heard twice.
  const [announcement, setAnnouncement] = useState({ text: '', n: 0 })
  const announce = useCallback(
    (text: string) => setAnnouncement((a) => ({ text, n: a.n + 1 })),
    [],
  )
  const hintId = useId()
  const spokenId = useId()
  // The answer box holds words that were spoken. Speech to text can mishear, so a note asks
  // the candidate to read them. It goes when the box is emptied or the answer is sent.
  const [hasSpoken, setHasSpoken] = useState(false)
  const bottomRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  // Voice (Phase 8, tasks 8 and 9). Typing works the same with or without it: every
  // control below is hidden until the server says voice is on. Recording also needs the
  // candidate's agreement (task 12): until it is given, the microphone is replaced by an
  // "Answer by voice" button that opens the agreement.
  const voice = useVoiceSettings()
  const speech = useSpeech({ provider: voice.ttsProvider })
  const { speak, stop: stopSpeakingNow } = speech
  // Which question the voice is on, so only its button shows "stop".
  const [spokenIndex, setSpokenIndex] = useState<number | null>(null)
  // A new question has arrived and may be read aloud once the settings are known.
  const readNext = useRef(false)
  const draftRef = useRef(draft)
  useEffect(() => {
    draftRef.current = draft
  })
  const canListen = voice.enabled && speech.supported
  const { markConsentMissing } = voice
  // The agreement is on the screen.
  const [asking, setAsking] = useState(false)
  // After the candidate agrees, focus goes to the microphone that has just appeared.
  const micArea = useRef<HTMLDivElement>(null)
  const focusMic = useRef(false)
  // The server's names for the recordings in the answer box (clip_id from /transcribe),
  // oldest first. They go back with the answer, so the server can attach the delivery
  // numbers (Phase 8, task 10). A ref, because only the send button reads them.
  const clips = useRef<string[]>([])
  // Another interview is another answer: its clips are never sent for this one.
  useEffect(() => {
    clips.current = []
  }, [sessionId])

  // Hands-free: once a question has been read, the microphone opens by itself. Only the
  // latest reading may do it, so every read, every stop and every click that takes the
  // microphone or sends an answer moves the ticket on and cancels the one before.
  const ticket = useRef(0)
  const pauseTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // What is true when reading ends, which can be much later than when it began.
  const live = useRef<{
    handsFree: boolean
    blocked: boolean
    failed: boolean
    sending: boolean
    complete: boolean
    voiceIdle: boolean
    hasDraft: boolean
    lastIndex: number
    start: () => Promise<void>
  } | null>(null)

  /** Stop the voice, and with it any microphone that was waiting for the voice to finish. */
  const stopSpeaking = useCallback(() => {
    ticket.current += 1
    if (pauseTimer.current !== null) clearTimeout(pauseTimer.current)
    pauseTimer.current = null
    stopSpeakingNow()
  }, [stopSpeakingNow])

  // Restore the conversation (also makes a page refresh safe).
  const load = useCallback(async () => {
    if (!sessionId) return
    try {
      const { data } = await candidateAPI.getInterviewSession(sessionId)
      setMessages(data.messages)
      readNext.current = !data.session_complete
      setOpening(readOpening({ sources: data.sources, notice: data.notice }))
      setMeta({
        company: data.company,
        role: data.role,
        questionNumber: data.question_number,
        maxQuestions: data.max_questions,
        complete: data.session_complete,
      })
    } catch (err: unknown) {
      toast.error(errorMessage(err, "Couldn't load this interview"))
      navigate('/candidate/interview')
    } finally {
      setLoading(false)
    }
  }, [sessionId, navigate])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    // Smooth scrolling is motion: people who asked for less of it get a jump.
    bottomRef.current?.scrollIntoView({
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      block: 'end',
    })
  }, [messages.length, sending])

  /** Read one interviewer message aloud. Call it from a click, or the browser may refuse. */
  const read = useCallback(
    (index: number, text: string) => {
      if (!sessionId) return
      setSpokenIndex(index)
      const mine = ++ticket.current
      void speak({
        text,
        key: `${sessionId}:${index}`,
        // Only when the server makes the voice: the question is read from the interview
        // there, so no text is sent.
        fetchClip:
          voice.ttsProvider === 'orpheus'
            ? async (signal) => (await candidateAPI.speakQuestion(sessionId, index, signal)).data
            : undefined,
      }).then(() => {
        // Reading is over, however it ended. After a short pause, hands-free opens the
        // microphone, if nothing has changed: this is still the question being waited
        // on, the voice was not stopped or replaced, and nobody has started to answer.
        if (pauseTimer.current !== null) clearTimeout(pauseTimer.current)
        pauseTimer.current = setTimeout(() => {
          pauseTimer.current = null
          const now = live.current
          if (!now || mine !== ticket.current || index !== now.lastIndex) return
          if (!now.handsFree || now.blocked || now.failed) return
          if (now.sending || now.complete || !now.voiceIdle || now.hasDraft) return
          void now.start()
        }, HANDS_FREE_PAUSE_MS)
      })
    },
    [sessionId, speak, voice.ttsProvider],
  )

  // Leaving the screen cancels a microphone that was waiting to open.
  useEffect(() => {
    return () => {
      ticket.current += 1
      if (pauseTimer.current !== null) clearTimeout(pauseTimer.current)
      pauseTimer.current = null
    }
  }, [])

  // Read the question that has just arrived (or the one waiting after a reload), if the
  // candidate has switched reading aloud on. It waits for the settings; a browser that
  // refuses sound without a click shows a Play button instead (SpeechNotice).
  useEffect(() => {
    if (!readNext.current || voice.status === 'loading') return
    const index = messages.length - 1
    const last = messages[index]
    if (last?.role !== 'interviewer') return
    readNext.current = false
    if (voice.readAloud && speech.supported) read(index, last.content)
  }, [messages, voice.status, voice.readAloud, speech.supported, read])

  /** The question that is waiting for an answer, if the last message is one. */
  function readLatest() {
    const index = messages.length - 1
    const last = messages[index]
    if (last?.role === 'interviewer') read(index, last.content)
  }

  function changeReadAloud(on: boolean) {
    voice.setReadAloud(on)
    if (on) readLatest()
    else stopSpeaking()
  }

  /**
   * Hands-free needs to know when the question has been heard, so switching it on also
   * switches reading aloud on, reads the waiting question and then listens. Without a
   * voice in this browser the microphone is not opened by itself; stopping on a pause
   * still works when the candidate clicks it.
   */
  function changeHandsFree(on: boolean) {
    voice.setHandsFree(on)
    if (!on) {
      stopSpeaking() // also cancels a microphone that was about to open
      return
    }
    if (!canListen || meta?.complete) return
    if (!voice.readAloud) voice.setReadAloud(true)
    readLatest()
  }

  /** The words from a recording join what is already in the answer box, to be edited. */
  const addSpokenText = useCallback((text: string, clipId: string | null) => {
    if (clipId !== null) {
      // The server takes at most MAX_VOICE_CLIPS for one answer; the oldest go first.
      clips.current = [...clips.current, clipId].slice(-MAX_VOICE_CLIPS)
    }
    const current = draftRef.current
    const joined = current.trim() === '' ? text : `${current.trimEnd()} ${text}`
    const full = joined.length > DRAFT_LIMIT
    if (full) toast('The answer box is full, so the end of the spoken words was left out.')
    announce(
      full
        ? 'Your spoken answer was added to the answer box, but the box is full, so the end was left out.'
        : 'Your spoken answer was added to the answer box.',
    )
    setDraft(joined.slice(0, DRAFT_LIMIT))
    setHasSpoken(true)
    textareaRef.current?.focus()
  }, [announce])

  // The server refused a recording because the agreement is missing (it was withdrawn in
  // another window, say): ask for it again instead of showing an error.
  const askForConsent = useCallback(() => {
    markConsentMissing()
    setAsking(true)
  }, [markConsentMissing])

  const closeConsent = useCallback((agreed: boolean) => {
    if (agreed) focusMic.current = true
    setAsking(false)
  }, [])

  // The dialog gives focus back to the button that opened it. That button is gone once the
  // candidate has agreed, so the microphone that took its place gets it instead.
  useEffect(() => {
    if (asking || !voice.canRecord || !focusMic.current) return
    focusMic.current = false
    micArea.current?.querySelector('button')?.focus()
  }, [asking, voice.canRecord])

  const answerVoice = useVoiceAnswer({
    sessionId,
    maxSeconds: voice.maxRecordingSeconds,
    enabled: voice.canRecord,
    handsFree: voice.handsFree,
    onText: addSpokenText,
    onConsentRequired: askForConsent,
  })
  const { cancel: cancelAnswerVoice, status: answerVoiceStatus } = answerVoice
  // The interviewer must not be talking while the microphone is open.
  const microphone: VoiceAnswer = {
    ...answerVoice,
    start: async () => {
      stopSpeaking()
      await answerVoice.start()
    },
  }
  useEffect(() => {
    const lastIndex = messages.length - 1
    live.current = {
      handsFree: voice.handsFree,
      blocked: speech.blocked,
      failed: speech.error !== null,
      sending,
      complete: meta?.complete ?? false,
      voiceIdle: answerVoiceStatus === 'idle',
      hasDraft: draft.trim() !== '',
      lastIndex: messages[lastIndex]?.role === 'interviewer' ? lastIndex : -1,
      start: microphone.start,
    }
  })

  /** Take the agreement back: a recording under way is thrown away, then the server is told. */
  async function handleWithdraw() {
    if (answerVoiceStatus !== 'idle') cancelAnswerVoice()
    if (await voice.withdrawConsent()) {
      toast('Voice answers are off. You can still type your answers.')
    } else {
      toast.error("Couldn't turn voice answers off. Please try again.")
    }
  }

  async function handleSend() {
    const text = draft.trim()
    if (!text || sending || !sessionId || !meta || meta.complete) return

    // Sending ends what voice was doing: a recording or a transcript still on its way
    // would otherwise land in the next answer.
    stopSpeaking()
    if (answerVoiceStatus !== 'idle') cancelAnswerVoice()
    // A message about the last recording ("we could not hear anything") is about that
    // answer, not the next one.
    answerVoice.clearError()

    // The recordings belong to this answer only. They are taken now, like the draft, and
    // given back below if the answer does not go through.
    const clipIds = clips.current
    clips.current = []

    const wasSpoken = hasSpoken
    setSending(true)
    setDraft('')
    setHasSpoken(false)
    setMessages((m) => [...m, { role: 'candidate', content: text }])

    try {
      const { data } = await candidateAPI.respondToInterview(sessionId, text, clipIds)
      readNext.current = true
      setMessages((m) => [...m, { role: 'interviewer', content: data.question }])
      // Said once, after the answer was sent. A voice that is about to read the question
      // would say it twice, so a screen reader is only told that it is coming.
      const lead = data.session_complete
        ? 'Interview complete.'
        : `Question ${data.question_number} of ${data.max_questions}.`
      announce(
        voice.readAloud && speech.supported
          ? `${lead} The interviewer is reading it aloud.`
          : `${lead} ${data.question}`,
      )
      setMeta((prev) =>
        prev
          ? {
              ...prev,
              questionNumber: data.question_number,
              maxQuestions: data.max_questions,
              complete: data.session_complete,
            }
          : prev,
      )
    } catch (err: unknown) {
      // Roll back the optimistic message and give the answer back to the user.
      setMessages((m) => m.slice(0, -1))
      setDraft(text)
      setHasSpoken(wasSpoken)
      // Only if nothing has been recorded since: those clips are newer and are already kept.
      if (clips.current.length === 0) clips.current = clipIds
      if (errorStatus(err) === 409) {
        toast.error('This interview is already finished')
        void load()
      } else {
        toast.error(errorMessage(err, "Couldn't send your answer. Please try again."))
      }
    } finally {
      setSending(false)
    }
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void handleSend()
    }
  }

  useDocumentTitle(
    loading || !meta
      ? 'Loading interview…'
      : `${meta.complete ? 'Interview complete' : 'Interview'}: ${meta.role} at ${meta.company}`,
  )

  const answered = messages.filter((m) => m.role === 'candidate').length
  const canFinishEarly = answered > 0 && meta !== null && !meta.complete

  if (loading || !meta) {
    return (
      <div
        role="status"
        className="min-h-screen bg-[#0B1220] text-[#8996AD] flex items-center justify-center gap-3"
      >
        <Loader2 size={20} className={SPIN} />
        Loading interview…
      </div>
    )
  }

  const progress = meta.complete
    ? 100
    : Math.round(((meta.questionNumber - 1) / meta.maxQuestions) * 100)

  return (
    <div className="h-screen flex flex-col bg-[#0B1220] text-[#E7ECF3] font-sans">
      {asking && (
        <ConsentDialog
          version={voice.consentVersion}
          outdated={voice.consentOutdated}
          busy={voice.consentBusy}
          onAgree={voice.giveConsent}
          onClose={closeConsent}
        />
      )}
      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only" data-testid="announcements">
        {announcement.n > 0 && <p key={announcement.n}>{announcement.text}</p>}
      </div>
      {/* ── Header ────────────────────────────────────────── */}
      <header className="border-b border-white/[0.06] px-8 py-4 flex items-center justify-between gap-4 shrink-0">
        <button
          onClick={() => navigate('/candidate')}
          className={`${TAP_TARGET} rounded text-xs text-[#8996AD] hover:text-[#E7ECF3] flex items-center gap-1.5 transition-colors ${FOCUS_RING}`}
        >
          <ArrowLeft size={14} />
          Leave
        </button>
        <div className="text-center min-w-0">
          <h1 className="text-sm font-normal truncate" style={SERIF}>
            {meta.role} · {meta.company}
          </h1>
          <div className="text-[10px] tracking-[0.2em] uppercase text-[#8996AD] mt-0.5">
            {meta.complete
              ? 'Interview complete'
              : `Question ${meta.questionNumber} of ${meta.maxQuestions}`}
          </div>
        </div>
        {canFinishEarly ? (
          <button
            onClick={() => navigate(`/candidate/interview/${sessionId}/feedback`)}
            className={`${TAP_TARGET} rounded px-2 text-xs text-[#8996AD] hover:text-[#7CFFC4] transition-colors ${FOCUS_RING}`}
          >
            End &amp; get feedback
          </button>
        ) : (
          <span className="w-24" />
        )}
      </header>
      <div
        role="progressbar"
        aria-label="Interview progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={progress}
        aria-valuetext={
          meta.complete
            ? 'Interview complete'
            : `Question ${meta.questionNumber} of ${meta.maxQuestions}`
        }
        className="h-px bg-white/[0.06] shrink-0"
      >
        <div
          className="h-px bg-[#7CFFC4] transition-all duration-500 motion-reduce:transition-none"
          style={{ width: `${progress}%` }}
        />
      </div>

      {/* ── Transcript ────────────────────────────────────── */}
      <main className="flex-1 overflow-y-auto px-6 py-8">
        <div className="max-w-2xl mx-auto space-y-8">
          {messages.map((m, i) => (
            <div key={i}>
              <Bubble
                message={m}
                listen={
                  canListen && m.role === 'interviewer' ? (
                    <ListenButton
                      status={spokenIndex === i ? speech.status : 'idle'}
                      onPlay={() => read(i, m.content)}
                      onStop={stopSpeaking}
                    />
                  ) : null
                }
              />
              {i === 0 && m.role === 'interviewer' && opening && (
                <div className="mt-4 max-w-[85%] space-y-3">
                  <Notice text={opening.notice} />
                  <SourceList sources={opening.sources} heading="Based on" />
                </div>
              )}
            </div>
          ))}
          {sending && (
            <div className="flex items-center gap-2 text-xs text-[#8996AD]">
              <Loader2 size={14} className={SPIN} />
              Interviewer is thinking…
            </div>
          )}
          <div ref={bottomRef} />
        </div>
      </main>

      {/* ── Composer / finish ─────────────────────────────── */}
      <footer className="border-t border-white/[0.06] bg-[#141B2D]/95 px-6 py-4 shrink-0">
        <div className="max-w-2xl mx-auto">
          {meta.complete ? (
            <div className="flex items-center justify-between">
              <span className="text-sm text-[#8996AD]">
                That's the last question. Nicely done.
              </span>
              <button
                onClick={() => navigate(`/candidate/interview/${sessionId}/feedback`)}
                className={`${TAP_TARGET} bg-[#7CFFC4] text-[#0B1220] px-5 py-2 rounded font-medium text-sm flex items-center gap-2 hover:bg-[#5DE9A8] transition-colors ${FOCUS_RING}`}
              >
                See my feedback
                <ArrowRight size={16} />
              </button>
            </div>
          ) : (
            <div>
              {(canListen || voice.canRecord) && (
                // At least one switch tall, so the row does not change height when a notice
                // or the Play button comes and goes.
                <div className="flex items-center gap-4 mb-3 min-h-[44px]">
                  {canListen && <SpeechNotice speech={speech} onPlay={readLatest} />}
                  <div className="ml-auto flex items-center gap-4">
                    {canListen && <ReadAloudSwitch on={voice.readAloud} onChange={changeReadAloud} />}
                    {voice.canRecord && (
                      <HandsFreeSwitch on={voice.handsFree} onChange={changeHandsFree} />
                    )}
                  </div>
                </div>
              )}
              <div className="flex items-end gap-3">
                <textarea
                  ref={textareaRef}
                  value={draft}
                  onChange={(e) => {
                    // An emptied box starts a new answer: the recordings that were in it
                    // are not part of what is typed next.
                    if (e.target.value.trim() === '') {
                      clips.current = []
                      setHasSpoken(false)
                    }
                    setDraft(e.target.value)
                  }}
                  onKeyDown={handleKeyDown}
                  disabled={sending}
                  rows={3}
                  maxLength={DRAFT_LIMIT}
                  aria-label="Your answer"
                  aria-describedby={hasSpoken ? `${hintId} ${spokenId}` : hintId}
                  placeholder="Type your answer…  (Enter to send, Shift+Enter for a new line)"
                  className="flex-1 resize-none bg-[#0B1220] border border-[#66728A] focus:border-[#7CFFC4] focus:ring-1 focus:ring-[#7CFFC4] outline-none rounded p-3 text-sm placeholder:text-[#8996AD] transition-colors disabled:opacity-50"
                />
                <p id={hintId} className="sr-only">
                  Press Enter to send. Press Shift and Enter for a new line.
                </p>
                <button
                  onClick={() => void handleSend()}
                  disabled={!draft.trim() || sending}
                  aria-label="Send answer"
                  className={`bg-[#7CFFC4] text-[#0B1220] h-11 w-11 rounded flex items-center justify-center hover:bg-[#5DE9A8] transition-colors ${FOCUS_RING} disabled:opacity-40 disabled:cursor-not-allowed shrink-0`}
                >
                  <Send size={16} />
                </button>
              </div>
              {hasSpoken && (
                <p id={spokenId} className="mt-2 text-xs text-[#8996AD]">
                  {CHECK_SPOKEN}
                </p>
              )}
              {voice.micAvailable && (
                <div className="mt-3">
                  {voice.canRecord ? (
                    <>
                      <div ref={micArea}>
                        <AnswerVoice voice={microphone} disabled={sending} />
                      </div>
                      <div className="mt-2">
                        <ConsentStatus
                          onWithdraw={() => void handleWithdraw()}
                          busy={voice.consentBusy}
                        />
                      </div>
                    </>
                  ) : (
                    <ConsentPrompt onOpen={() => setAsking(true)} disabled={sending} />
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </footer>
    </div>
  )
}

function Bubble({
  message,
  listen = null,
}: {
  message: InterviewMessage
  /** The button that reads this question aloud, when voice is on. */
  listen?: React.ReactNode
}) {
  const isInterviewer = message.role === 'interviewer'
  return (
    <div className={isInterviewer ? '' : 'flex justify-end'}>
      <div className={isInterviewer ? 'max-w-[85%]' : 'max-w-[85%] text-right'}>
        <div
          className={`flex items-center gap-2 mb-2 text-[10px] tracking-[0.2em] uppercase text-[#8996AD] ${
            isInterviewer ? '' : 'justify-end'
          }`}
        >
          {isInterviewer ? 'Interviewer' : 'You'}
          {listen}
        </div>
        <p
          className={
            isInterviewer
              ? 'text-xl leading-snug text-[#E7ECF3]'
              : 'inline-block text-left text-sm leading-relaxed bg-white/[0.04] border border-white/[0.06] rounded px-4 py-3 whitespace-pre-wrap'
          }
          style={isInterviewer ? SERIF : undefined}
        >
          {message.content}
        </p>
      </div>
    </div>
  )
}