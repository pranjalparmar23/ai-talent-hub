import { useId, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { FOCUS_RING, TAP_TARGET } from '../shared/a11y'
import {
  FILLERS_LOWER_BOUND,
  METHOD_NOTE,
  NOT_SCORED,
  PAUSE_RULE,
  answerLabel,
  describeAnswer,
  describeFillers,
  describePace,
  describePauses,
  describeScope,
  readReport,
  type Described,
} from './deliveryFormat'

const SERIF = { fontFamily: '"Instrument Serif", "Iowan Old Style", Georgia, serif' }

/**
 * How the spoken answers of an interview were delivered (Phase 8, task 11): pace, filler
 * words and long pauses, for the whole interview and, when more than one answer was
 * spoken, for each answer.
 *
 * It takes whatever `/feedback` gave as `delivery` and shows nothing at all when that is
 * missing or not usable (a typed interview, an interview from before voice, a bad
 * report), so the page needs no check of its own. The numbers are never part of a score
 * and carry no colour or verdict: see deliveryFormat.ts.
 */
export default function DeliveryCard({ delivery }: { delivery: unknown }) {
  const report = readReport(delivery)
  const [open, setOpen] = useState(false)
  const headingId = useId()
  const listId = useId()

  if (report === null) return null

  const overall = report.overall
  // One spoken answer would only repeat the three tiles above it.
  const showAnswers = report.per_answer.length > 1

  return (
    <section
      aria-labelledby={headingId}
      className="px-8 py-8 border-b border-white/[0.06]"
      data-testid="delivery-card"
    >
      <h2
        id={headingId}
        className="text-[10px] font-normal tracking-[0.2em] uppercase text-[#8996AD] mb-2"
      >
        How you sounded
      </h2>
      <p className="text-sm text-[#8996AD] mb-6">
        {describeScope(report)} {NOT_SCORED}
      </p>

      <dl className="grid grid-cols-1 md:grid-cols-3 gap-6">
        <Tile label="Pace" described={describePace(overall)} />
        <Tile label="Filler words" described={describeFillers(overall)} note={FILLERS_LOWER_BOUND} />
        <Tile label="Pauses" described={describePauses(overall)} note={PAUSE_RULE} />
      </dl>

      {showAnswers && (
        <div className="mt-8">
          <button
            type="button"
            onClick={() => setOpen((o) => !o)}
            aria-expanded={open}
            aria-controls={listId}
            className={`${TAP_TARGET} -ml-2 rounded px-2 text-xs text-[#8996AD] hover:text-[#E7ECF3] flex items-center gap-1.5 transition-colors ${FOCUS_RING}`}
          >
            <ChevronDown
              size={14}
              aria-hidden="true"
              className={`transition-transform motion-reduce:transition-none ${open ? 'rotate-180' : ''}`}
            />
            By answer
          </button>
          <ul id={listId} hidden={!open} className="mt-4 space-y-3">
            {report.per_answer.map((a) => (
              <li key={a.answer} className="text-sm leading-relaxed">
                <span className="text-[#E7ECF3]">{answerLabel(a)}</span>
                <span className="text-[#8996AD]">: {describeAnswer(a)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <p className="mt-8 text-xs text-[#8996AD]/70">{METHOD_NOTE}</p>
    </section>
  )
}

function Tile({
  label,
  described,
  note,
}: {
  label: string
  described: Described
  note?: string
}) {
  return (
    <div>
      <dt className="text-[10px] tracking-[0.2em] uppercase text-[#8996AD] mb-2">{label}</dt>
      <dd>
        <p className="text-2xl text-[#E7ECF3]" style={SERIF}>
          {described.headline}
        </p>
        {described.detail && (
          <p className="mt-1 text-sm text-[#E7ECF3]/80 leading-relaxed">{described.detail}</p>
        )}
        {note && <p className="mt-2 text-xs text-[#8996AD]">{note}</p>}
      </dd>
    </div>
  )
}