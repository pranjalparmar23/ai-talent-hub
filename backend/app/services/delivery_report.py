"""delivery_report — the delivery numbers of an interview, answer by answer and in total.

Phase 8, task 10. When a spoken answer is sent, InterviewService saves one entry for it
on the session (`InterviewSession.delivery`, a JSON list):

    {"answer": 2, "words": 87, "speaking_seconds": 31.4, "pace_wpm": 166, ...}

`answer` is the number of the candidate's answer in the interview (1 is the first).
Only spoken answers have an entry. The rest of the entry is `DeliveryMetrics.to_dict()`.

This module reads those entries back and builds what the feedback shows:

    report = build_report(row.get("delivery"), answers_total)
    # None when nothing was spoken, otherwise:
    # {"answers_spoken": 2, "answers_total": 6,
    #  "overall": {...numbers of all spoken answers added together...},
    #  "per_answer": [{"answer": 1, ...}, {"answer": 3, ...}]}

Everything here is pure, so it is easy to test. A stored value is never trusted: an
entry that does not look right is skipped, and the rest are still used.

Delivery numbers are for the candidate to read. Nothing here, and nothing built from
it, reaches a score or the evaluator's prompt.
"""

from typing import Any

from app.services.delivery_metrics import DeliveryMetrics, combine


def answer_entry(answer: int, metrics: DeliveryMetrics) -> dict[str, Any]:
    """The entry to save for one answer of the interview."""
    return {"answer": answer, **metrics.to_dict()}


def read_entries(
    stored: Any, answers_total: int | None = None
) -> list[tuple[int, DeliveryMetrics]]:
    """The usable entries as (answer number, numbers), in answer order.

    Skipped: anything that is not an entry, an answer number that is not a whole
    number from 1 up (or is above `answers_total`, when it is given), numbers that do
    not make sense, an entry with no words, and a second entry for the same answer.
    """
    if not isinstance(stored, list):
        return []
    found: dict[int, DeliveryMetrics] = {}
    for entry in stored:
        if not isinstance(entry, dict):
            continue
        number = entry.get("answer")
        if isinstance(number, bool) or not isinstance(number, int) or number < 1:
            continue
        if answers_total is not None and number > answers_total:
            continue
        metrics = DeliveryMetrics.from_dict(entry)
        if metrics is None or metrics.words <= 0:
            continue
        found.setdefault(number, metrics)
    return sorted(found.items(), key=lambda item: item[0])


def build_report(stored: Any, answers_total: int) -> dict[str, Any] | None:
    """What the feedback shows, or None when no answer was spoken."""
    entries = read_entries(stored, answers_total)
    if not entries:
        return None
    return {
        "answers_spoken": len(entries),
        "answers_total": answers_total,
        "overall": combine(metrics for _, metrics in entries).to_dict(),
        "per_answer": [answer_entry(number, m) for number, m in entries],
    }
