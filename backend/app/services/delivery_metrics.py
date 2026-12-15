"""delivery_metrics — how an answer was spoken: pace, filler words and long pauses.

Phase 8, task 10. This module is pure: words with timestamps go in, numbers come out.
It has no network, no clock, no Redis and no model, so every rule can be tested with
made-up words. Later steps feed it (SpeechService asks Groq for word timestamps,
VoiceService measures each recording) and store the numbers.

    words = words_from_groq(body.get("words"))
    metrics = measure(words)
    metrics.pace_wpm, metrics.filler_per_100, metrics.long_pauses
    whole = combine([metrics_of_answer_1, metrics_of_answer_2])
    stored = metrics.to_dict()           # numbers only
    DeliveryMetrics.from_dict(stored)    # None when the numbers make no sense

What is measured (see docs/architecture/voice.md, "Delivery metrics"):

- **Pace.** Words per minute from the start of the first word to the end of the last
  one, so pauses between words count as part of speaking and the quiet before and
  after the answer does not. It is reported only for at least 10 words over at least
  5 seconds, and not above 400 words a minute (a number that high means the
  timestamps are wrong, not that someone spoke that fast).
- **Filler words.** Hesitation sounds (um, uh, er, ah, hmm), the words "basically"
  and "literally", and the phrases "you know" and "I mean". "like", "so", "actually"
  and "kind of" are not counted because they are very often ordinary words. A phrase
  is skipped when its neighbours show it is a real sentence ("do you know what",
  "what I mean by"). Whisper often leaves hesitation sounds out of the transcript, so
  the count is a lower bound.
- **Long pauses.** A gap between two words of 1.5 seconds or more. The threshold is
  below the 1.8 s of quiet that ends a hands-free recording, so such a pause can still
  be seen inside one recording. The longest gap between any two words is kept too.

The numbers are information for the candidate. They are never used to score an answer
and are never shown to the evaluation model.

Privacy: only counts and seconds leave this module. The words themselves are not kept
in the result, apart from the names of the fillers that were counted.
"""

from __future__ import annotations

import math
import re
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from itertools import pairwise
from typing import Any

# ── Settings of the rules ─────────────────────────────────────────────────────

MIN_WORDS_FOR_PACE = 10
MIN_SECONDS_FOR_PACE = 5.0
MAX_PLAUSIBLE_WPM = 400
LONG_PAUSE_SECONDS = 1.5
# A timestamp beyond an hour is a fault, not a recording (the longest answer is 2 min).
MAX_TIMESTAMP_SECONDS = 3600.0

# The names a counted filler can have. A stored number with any other name is refused.
SOUND_FILLERS = ("um", "uh", "er", "ah", "hmm")
WORD_FILLERS = ("basically", "literally")
PHRASE_FILLERS = ("you know", "i mean")
FILLER_NAMES = frozenset(SOUND_FILLERS + WORD_FILLERS + PHRASE_FILLERS)

# Spellings Whisper uses for hesitation sounds, mapped to one name each.
_SOUND_PATTERNS = (
    (re.compile(r"u+h*m+"), "um"),  # um, umm, uhm
    (re.compile(r"u+h+"), "uh"),  # uh, uhh
    (re.compile(r"e+r+m*"), "er"),  # er, err, erm
    (re.compile(r"a+h+"), "ah"),  # ah, ahh
    (re.compile(r"h+m+"), "hmm"),  # hm, hmm, hmmm
)

# "you know" and "I mean" are fillers only when they interrupt a sentence. Next to
# these words they are part of it: "do you know what", "what I mean by".
_YOU_KNOW_AFTER_THESE = frozenset(
    {"do", "did", "don't", "didn't", "dont", "didnt", "as", "if", "what", "that", "how"}
)
_YOU_KNOW_BEFORE_THESE = frozenset(
    {"what", "how", "that", "where", "when", "why", "which", "who", "whether", "if"}
)
_I_MEAN_AFTER_THESE = frozenset({"what", "that", "if", "as"})
_I_MEAN_BEFORE_THESE = frozenset({"by", "to", "it"})


# Curly apostrophes (U+2018, U+2019) made straight, so "don't" is one word however it is typed.
_STRAIGHT_QUOTES = {0x2018: "'", 0x2019: "'"}


# ── Words ─────────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Word:
    """One spoken word: lower case, without punctuation at its ends, in seconds."""

    text: str
    start: float
    end: float


def _seconds(value: Any) -> float | None:
    """A timestamp: a finite number from 0 to an hour. Anything else is None."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = float(value)
    if not math.isfinite(number) or number < 0 or number > MAX_TIMESTAMP_SECONDS:
        return None
    return number


def _normalise(raw: Any) -> str:
    """Lower case, curly apostrophes made straight, punctuation cut from both ends.
    Whatever has no letter or digit left (a dash, "...") becomes the empty string."""
    if not isinstance(raw, str):
        return ""
    text = raw.lower().translate(_STRAIGHT_QUOTES).strip()
    while text and not text[0].isalnum():
        text = text[1:]
    while text and not text[-1].isalnum():
        text = text[:-1]
    return text


def words_from_groq(raw: Any) -> list[Word]:
    """The `words` list of a Groq verbose_json reply, as clean `Word`s in time order.

    Entries that cannot be used (not an object, no word, a missing or negative or
    non-finite time, an end before the start) are skipped, so a bad entry costs one
    word and never the whole answer. Anything that is not a list gives no words."""
    if not isinstance(raw, list):
        return []
    words: list[Word] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        start = _seconds(item.get("start"))
        end = _seconds(item.get("end"))
        text = _normalise(item.get("word"))
        if start is None or end is None or end < start or not text:
            continue
        words.append(Word(text, start, end))
    words.sort(key=lambda word: (word.start, word.end))
    return words


# ── Result ────────────────────────────────────────────────────────────────────


def _is_count(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def _is_seconds(value: Any) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(value)
        and value >= 0
    )


@dataclass(frozen=True)
class DeliveryMetrics:
    """What was measured in one recording, one answer, or a whole interview.

    Only these five numbers are stored. Pace and the rates are worked out from them,
    which is what lets several recordings be added together without keeping words."""

    words: int = 0
    speaking_seconds: float = 0.0
    fillers: dict[str, int] = field(default_factory=dict)
    long_pauses: int = 0
    # The longest gap between two words; None when there were fewer than two words.
    longest_pause_seconds: float | None = None

    @property
    def filler_count(self) -> int:
        return sum(self.fillers.values())

    @property
    def filler_per_100(self) -> float | None:
        """Fillers for every 100 words, to one decimal; None when there are no words."""
        if self.words <= 0:
            return None
        return round(self.filler_count * 100 / self.words, 1)

    @property
    def pace_wpm(self) -> int | None:
        """Words a minute, or None when there is too little speech to say, or the
        timestamps are not believable."""
        if self.words < MIN_WORDS_FOR_PACE:
            return None
        if self.speaking_seconds < MIN_SECONDS_FOR_PACE:
            return None
        pace = self.words * 60 / self.speaking_seconds
        return round(pace) if pace <= MAX_PLAUSIBLE_WPM else None

    def to_dict(self) -> dict[str, Any]:
        """Plain numbers, ready for JSON. The worked-out values are included for the
        screen; `from_dict` ignores them and works them out again."""
        ordered = sorted(self.fillers.items(), key=lambda item: (-item[1], item[0]))
        return {
            "words": self.words,
            "speaking_seconds": self.speaking_seconds,
            "pace_wpm": self.pace_wpm,
            "fillers": dict(ordered),
            "filler_count": self.filler_count,
            "filler_per_100": self.filler_per_100,
            "long_pauses": self.long_pauses,
            "longest_pause_seconds": self.longest_pause_seconds,
        }

    @classmethod
    def from_dict(cls, data: Any) -> DeliveryMetrics | None:
        """Read numbers stored by `to_dict`. Anything that does not look like them
        gives None (a stored value is never trusted blindly)."""
        if not isinstance(data, dict):
            return None
        words = data.get("words")
        seconds = data.get("speaking_seconds")
        fillers = data.get("fillers")
        pauses = data.get("long_pauses")
        longest = data.get("longest_pause_seconds")
        if not (_is_count(words) and _is_seconds(seconds) and _is_count(pauses)):
            return None
        if longest is not None and not _is_seconds(longest):
            return None
        if not isinstance(fillers, dict):
            return None
        for name, count in fillers.items():
            if name not in FILLER_NAMES or not _is_count(count):
                return None
        return cls(
            words=words,
            speaking_seconds=float(seconds),
            fillers={name: count for name, count in fillers.items() if count > 0},
            long_pauses=pauses,
            longest_pause_seconds=None if longest is None else float(longest),
        )


# ── Measuring ─────────────────────────────────────────────────────────────────


def _sound_filler(text: str) -> str | None:
    for pattern, name in _SOUND_PATTERNS:
        if pattern.fullmatch(text):
            return name
    return None


def _count_fillers(texts: Sequence[str]) -> dict[str, int]:
    counts: dict[str, int] = {}

    def add(name: str) -> None:
        counts[name] = counts.get(name, 0) + 1

    i = 0
    while i < len(texts):
        text = texts[i]
        before = texts[i - 1] if i > 0 else ""
        after = texts[i + 2] if i + 2 < len(texts) else ""
        pair = texts[i + 1] if i + 1 < len(texts) else ""

        if text == "you" and pair == "know":
            if (
                before not in _YOU_KNOW_AFTER_THESE
                and after not in _YOU_KNOW_BEFORE_THESE
            ):
                add("you know")
            i += 2
            continue
        if text == "i" and pair == "mean":
            if before not in _I_MEAN_AFTER_THESE and after not in _I_MEAN_BEFORE_THESE:
                add("i mean")
            i += 2
            continue
        if text in WORD_FILLERS:
            add(text)
        else:
            sound = _sound_filler(text)
            if sound is not None:
                add(sound)
        i += 1
    return counts


def measure(words: Sequence[Word]) -> DeliveryMetrics:
    """Pace, fillers and pauses of words that are in time order (`words_from_groq`
    puts them there). No words give an empty result."""
    if not words:
        return DeliveryMetrics()

    first = words[0].start
    last = max(word.end for word in words)

    gaps = [max(0.0, later.start - earlier.end) for earlier, later in pairwise(words)]
    return DeliveryMetrics(
        words=len(words),
        speaking_seconds=round(last - first, 2),
        fillers=_count_fillers([word.text for word in words]),
        long_pauses=sum(1 for gap in gaps if gap >= LONG_PAUSE_SECONDS),
        longest_pause_seconds=round(max(gaps), 2) if gaps else None,
    )


def measure_groq_words(raw: Any) -> DeliveryMetrics:
    """`measure(words_from_groq(raw))`: the numbers for a reply's `words` list."""
    return measure(words_from_groq(raw))


def combine(parts: Iterable[DeliveryMetrics]) -> DeliveryMetrics:
    """Add recordings together (the parts of one answer, or the answers of one
    interview). Pace is worked out again from the totals, so a long answer counts for
    more than a short one. The time between two recordings is not counted."""
    words = 0
    seconds = 0.0
    pauses = 0
    longest: float | None = None
    fillers: dict[str, int] = {}
    for part in parts:
        words += part.words
        seconds += part.speaking_seconds
        pauses += part.long_pauses
        if part.longest_pause_seconds is not None:
            longest = max(longest or 0.0, part.longest_pause_seconds)
        for name, count in part.fillers.items():
            fillers[name] = fillers.get(name, 0) + count
    return DeliveryMetrics(
        words=words,
        speaking_seconds=round(seconds, 2),
        fillers=fillers,
        long_pauses=pauses,
        longest_pause_seconds=longest,
    )
