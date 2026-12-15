"""Unit tests for delivery_metrics: pace, filler words and long pauses from word
timestamps. Everything here is made-up words and times; nothing uses the network.

Times are chosen so that the arithmetic is exact in binary (halves and quarters), so a
gap of exactly 1.5 seconds really is 1.5 and the boundary tests mean what they say.
"""

import dataclasses
import json
import math

import pytest

from app.services.delivery_metrics import (
    FILLER_NAMES,
    LONG_PAUSE_SECONDS,
    MAX_PLAUSIBLE_WPM,
    MIN_SECONDS_FOR_PACE,
    MIN_WORDS_FOR_PACE,
    DeliveryMetrics,
    Word,
    combine,
    measure,
    measure_groq_words,
    words_from_groq,
)


def say(sentence: str, start: float = 0.0, each: float = 0.25, gap: float = 0.0):
    """The words of `sentence`, one after another, `each` seconds long with `gap`
    seconds between them."""
    words, at = [], start
    for text in sentence.split():
        words.append(Word(text.lower().strip(".,?!"), at, at + each))
        at += each + gap
    return words


def raw(word, start, end):
    return {"word": word, "start": start, "end": end}


def filler_counts(sentence: str) -> dict[str, int]:
    return measure(say(sentence)).fillers


# ── Reading Groq's words ──────────────────────────────────────────────────────


class TestWordsFromGroq:
    def test_makes_clean_words_in_seconds(self):
        words = words_from_groq([raw(" Hello,", 0.5, 0.75), raw("world.", 1, 1.5)])

        assert words == [Word("hello", 0.5, 0.75), Word("world", 1.0, 1.5)]

    @pytest.mark.parametrize(
        "written, kept",
        [
            ("don't", "don't"),
            ("DON'T", "don't"),
            ("don’t", "don't"),  # a curly apostrophe
            ("'quoted'", "quoted"),
            ("(maybe)", "maybe"),
            ("“well”,", "well"),
            ("café", "café"),
            ("C++", "c"),
            ("3.5", "3.5"),
            ("well-known", "well-known"),
            ("  spaced  ", "spaced"),
        ],
    )
    def test_cleans_the_ends_of_a_word_and_keeps_the_middle(self, written, kept):
        assert words_from_groq([raw(written, 0, 1)])[0].text == kept

    @pytest.mark.parametrize("written", ["-", "...", "?!", "", "   ", "—"])
    def test_a_word_with_no_letter_or_digit_is_skipped(self, written):
        assert words_from_groq([raw(written, 0, 1)]) == []

    @pytest.mark.parametrize("word", [None, 5, 1.5, ["um"], {"w": 1}, True])
    def test_a_word_that_is_not_text_is_skipped(self, word):
        assert words_from_groq([raw(word, 0, 1)]) == []

    def test_a_missing_word_is_skipped(self):
        assert words_from_groq([{"start": 0, "end": 1}]) == []

    @pytest.mark.parametrize(
        "start, end",
        [
            (None, 1),
            (0, None),
            (-0.5, 1),
            (0, -1),
            (math.nan, 1),
            (0, math.nan),
            (math.inf, math.inf),
            (0, math.inf),
            (-math.inf, 1),
            ("0", "1"),
            (True, 1),
            (0, True),
            (2, 1),  # ends before it starts
            (0, 3600.5),  # an hour and more is a fault
            (3600.5, 3601),
            ([0], [1]),
        ],
    )
    def test_a_word_with_a_bad_time_is_skipped(self, start, end):
        assert words_from_groq([raw("ok", start, end)]) == []

    def test_a_bad_entry_costs_one_word_not_the_answer(self):
        words = words_from_groq(
            [raw("one", 0, 1), None, "two", 3, raw("bad", 5, 4), raw("four", 4, 5)]
        )

        assert [w.text for w in words] == ["one", "four"]

    def test_the_limits_themselves_are_accepted(self):
        words = words_from_groq([raw("zero", 0, 0), raw("late", 3600, 3600)])

        assert [w.text for w in words] == ["zero", "late"]

    def test_whole_seconds_are_accepted_and_become_floats(self):
        word = words_from_groq([raw("hi", 1, 2)])[0]

        assert (word.start, word.end) == (1.0, 2.0)
        assert isinstance(word.start, float) and isinstance(word.end, float)

    @pytest.mark.parametrize("not_a_list", [None, {}, {"words": []}, "um", 5, ()])
    def test_anything_but_a_list_gives_no_words(self, not_a_list):
        assert words_from_groq(not_a_list) == []

    def test_puts_the_words_in_time_order(self):
        words = words_from_groq(
            [raw("c", 2, 3), raw("a", 0, 1), raw("b2", 1, 2), raw("b1", 1, 1.5)]
        )

        assert [w.text for w in words] == ["a", "b1", "b2", "c"]

    def test_does_not_change_what_it_was_given(self):
        given = [raw(" Hi,", 1, 2), raw("x", 0, 1)]
        before = json.dumps(given)

        words_from_groq(given)

        assert json.dumps(given) == before

    def test_a_word_is_frozen(self):
        with pytest.raises(dataclasses.FrozenInstanceError):
            Word("a", 0, 1).text = "b"  # type: ignore[misc]


# ── Measuring ─────────────────────────────────────────────────────────────────


class TestSpeakingTime:
    def test_no_words_give_an_empty_result(self):
        assert measure([]) == DeliveryMetrics()
        assert measure([]).words == 0
        assert measure([]).speaking_seconds == 0.0
        assert measure([]).longest_pause_seconds is None

    def test_one_word_has_a_length_and_no_pause(self):
        result = measure([Word("hello", 2.0, 2.5)])

        assert result.words == 1
        assert result.speaking_seconds == 0.5
        assert result.long_pauses == 0
        assert result.longest_pause_seconds is None

    def test_counts_from_the_first_word_to_the_last_not_from_zero(self):
        result = measure(say("one two three", start=7.0))

        assert result.speaking_seconds == 0.75  # 7.0 to 7.75, not 7.75

    def test_pauses_between_words_are_part_of_speaking(self):
        result = measure(say("one two three", gap=1.0))

        assert result.speaking_seconds == 2.75

    def test_the_end_is_the_latest_end_even_when_an_early_word_is_long(self):
        result = measure([Word("long", 0.0, 10.0), Word("short", 1.0, 2.0)])

        assert result.speaking_seconds == 10.0

    def test_seconds_are_rounded_to_hundredths(self):
        result = measure([Word("a", 0.0, 0.0), Word("b", 1.0, 1.0 + 1 / 3)])

        assert result.speaking_seconds == 1.33

    def test_counts_every_word(self):
        assert measure(say("a b c d e f g")).words == 7


class TestPace:
    def test_words_a_minute(self):
        # 20 words, each 0.5 s long: 10 s of speech.
        result = measure(say("w " * 20, each=0.5))

        assert result.words == 20
        assert result.speaking_seconds == 10.0
        assert result.pace_wpm == 120

    def test_is_rounded_to_a_whole_number(self):
        result = DeliveryMetrics(words=25, speaking_seconds=9.0)  # 166.67

        assert result.pace_wpm == 167

    def test_needs_at_least_ten_words(self):
        assert (
            DeliveryMetrics(words=MIN_WORDS_FOR_PACE - 1, speaking_seconds=10).pace_wpm
            is None
        )
        assert (
            DeliveryMetrics(words=MIN_WORDS_FOR_PACE, speaking_seconds=10).pace_wpm
            == 60
        )

    def test_needs_at_least_five_seconds(self):
        just_under = DeliveryMetrics(
            words=12, speaking_seconds=MIN_SECONDS_FOR_PACE - 0.01
        )
        exactly = DeliveryMetrics(words=12, speaking_seconds=MIN_SECONDS_FOR_PACE)

        assert just_under.pace_wpm is None
        assert exactly.pace_wpm == 144

    def test_the_limits_are_the_documented_ones(self):
        assert (MIN_WORDS_FOR_PACE, MIN_SECONDS_FOR_PACE, MAX_PLAUSIBLE_WPM) == (
            10,
            5.0,
            400,
        )

    def test_400_words_a_minute_is_still_believed(self):
        assert DeliveryMetrics(words=100, speaking_seconds=15.0).pace_wpm == 400

    def test_more_than_400_is_taken_as_bad_timestamps(self):
        assert DeliveryMetrics(words=100, speaking_seconds=14.9).pace_wpm is None
        assert DeliveryMetrics(words=34, speaking_seconds=5.0).pace_wpm is None

    def test_no_time_never_divides_by_zero(self):
        assert DeliveryMetrics(words=50, speaking_seconds=0.0).pace_wpm is None

    def test_works_from_measured_words(self):
        result = measure(say("w " * 40, each=0.25, gap=0.25))  # 40 words in 19.75 s

        assert result.pace_wpm == round(40 * 60 / 19.75)


class TestLongPauses:
    def test_a_gap_of_one_and_a_half_seconds_counts(self):
        words = [Word("a", 0.0, 1.0), Word("b", 2.5, 3.0)]

        assert measure(words).long_pauses == 1

    def test_a_shorter_gap_does_not(self):
        words = [Word("a", 0.0, 1.0), Word("b", 2.25, 3.0)]  # 1.25 s

        result = measure(words)

        assert result.long_pauses == 0
        assert result.longest_pause_seconds == 1.25

    def test_the_threshold_is_the_documented_one(self):
        assert LONG_PAUSE_SECONDS == 1.5
        # Shorter than the 1.8 s of quiet that ends a hands-free recording.
        assert LONG_PAUSE_SECONDS < 1.8

    def test_counts_each_long_gap(self):
        words = [
            Word("a", 0.0, 1.0),
            Word("b", 3.0, 4.0),  # 2.0 s
            Word("c", 4.25, 5.0),  # 0.25 s
            Word("d", 8.0, 9.0),  # 3.0 s
            Word("e", 9.5, 10.0),  # 0.5 s
        ]

        result = measure(words)

        assert result.long_pauses == 2
        assert result.longest_pause_seconds == 3.0

    def test_the_longest_gap_is_kept_even_when_it_is_short(self):
        words = [Word("a", 0.0, 0.5), Word("b", 0.75, 1.0), Word("c", 1.5, 2.0)]

        result = measure(words)

        assert result.long_pauses == 0
        assert result.longest_pause_seconds == 0.5

    def test_quiet_before_the_first_word_and_after_the_last_is_not_a_pause(self):
        result = measure(say("one two three", start=30.0))

        assert result.long_pauses == 0
        assert result.longest_pause_seconds == 0.0

    def test_words_that_touch_or_overlap_have_no_gap_and_it_is_never_negative(self):
        words = [Word("a", 0.0, 1.0), Word("b", 0.5, 1.5), Word("c", 1.5, 2.0)]

        result = measure(words)

        assert result.longest_pause_seconds == 0.0
        assert result.long_pauses == 0

    def test_two_overlapping_words_have_a_pause_of_zero_not_less(self):
        result = measure([Word("a", 0.0, 1.0), Word("b", 0.5, 1.5)])

        assert result.longest_pause_seconds == 0.0
        assert result.long_pauses == 0

    def test_the_gap_is_measured_from_the_end_of_the_word_before(self):
        words = [Word("a", 0.0, 4.0), Word("b", 5.0, 6.0)]  # a long word, a 1 s gap

        assert measure(words).longest_pause_seconds == 1.0

    def test_the_longest_gap_is_rounded_to_hundredths(self):
        words = [Word("a", 0.0, 1.0), Word("b", 1.0 + 1 / 3, 3.0)]

        assert measure(words).longest_pause_seconds == 0.33

    def test_a_gap_just_under_the_line_is_not_rounded_up_into_it(self):
        words = [Word("a", 0.0, 1.0), Word("b", 2.499, 3.0)]

        result = measure(words)

        assert result.long_pauses == 0
        assert result.longest_pause_seconds == 1.5  # shown rounded, counted exact


class TestFillerSounds:
    @pytest.mark.parametrize(
        "spoken, name",
        [
            ("um", "um"),
            ("Um,", "um"),
            ("umm", "um"),
            ("ummm", "um"),
            ("uhm", "um"),
            ("uh", "uh"),
            ("Uh,", "uh"),
            ("uhh", "uh"),
            ("er", "er"),
            ("err", "er"),
            ("erm", "er"),
            ("ah", "ah"),
            ("ahh", "ah"),
            ("hm", "hmm"),
            ("hmm", "hmm"),
            ("Hmmm...", "hmm"),
        ],
    )
    def test_each_spelling_counts_under_one_name(self, spoken, name):
        assert filler_counts(f"I think {spoken} so") == {name: 1}

    @pytest.mark.parametrize(
        "word",
        [
            "umbrella",
            "hum",
            "humble",
            "error",
            "her",
            "hear",
            "ahead",
            "aha",
            "uhura",
            "summer",
            "herm",
            "mmm",
            "oh",
            "hmmmx",
        ],
    )
    def test_real_words_that_look_like_a_sound_are_not_counted(self, word):
        assert filler_counts(f"I said {word} today") == {}

    def test_counts_every_one(self):
        assert filler_counts("um I think uh we um should er go") == {
            "um": 2,
            "uh": 1,
            "er": 1,
        }


class TestFillerWords:
    @pytest.mark.parametrize("word", ["basically", "literally"])
    def test_these_words_are_counted(self, word):
        assert filler_counts(f"it is {word} a cache") == {word: 1}

    def test_is_case_blind(self):
        assert filler_counts("Basically it is LITERALLY fast") == {
            "basically": 1,
            "literally": 1,
        }

    @pytest.mark.parametrize(
        "sentence",
        [
            "I like python",
            "it is like a queue",
            "so then we start",
            "actually that is wrong",
            "this kind of problem",
            "a sort of cache",
            "right okay well yeah",
        ],
    )
    def test_ordinary_words_are_not_counted(self, sentence):
        assert filler_counts(sentence) == {}


class TestFillerPhrases:
    def test_you_know_counts_once_for_the_two_words(self):
        assert filler_counts("it is you know a cache") == {"you know": 1}

    def test_i_mean_counts_once_for_the_two_words(self):
        assert filler_counts("it is I mean a cache") == {"i mean": 1}

    def test_a_phrase_at_the_start_or_the_end_counts(self):
        assert filler_counts("you know it works") == {"you know": 1}
        assert filler_counts("it works you know") == {"you know": 1}
        assert filler_counts("I mean the cache works well") == {"i mean": 1}
        assert filler_counts("it works I mean") == {"i mean": 1}

    @pytest.mark.parametrize(
        "sentence",
        [
            "do you know what a mutex is",
            "did you know that it works",
            "don't you know how it works",
            "as you know it works",
            "if you know the answer say it",
            "what you know about caches",
            "I think you know that it fails",
            "how you know when it fails",
            "you know what I mean",  # "you know what": a sentence
            "ask them if you know where it is",
            "tell me you know why",
            "i wonder you know whether it works",
            "you know who did it",
            "you know which one",
        ],
    )
    def test_you_know_inside_a_real_sentence_is_not_counted(self, sentence):
        assert "you know" not in filler_counts(sentence)

    @pytest.mark.parametrize(
        "sentence",
        [
            "what I mean by that is simple",
            "that I mean is wrong",
            "I mean to say it works",
            "I mean it works",
            "as I mean by",
            "if I mean it",
            "he said I mean it",
        ],
    )
    def test_i_mean_inside_a_real_sentence_is_not_counted(self, sentence):
        assert "i mean" not in filler_counts(sentence)

    def test_the_first_words_are_not_judged_by_the_last_word_of_the_answer(self):
        # Nothing comes before the first word, so nothing there can rule a phrase out.
        assert filler_counts("you know it works if") == {"you know": 1}
        assert filler_counts("I mean the cache works as") == {"i mean": 1}

    def test_you_or_i_on_their_own_are_not_counted(self):
        assert filler_counts("you can see what I know") == {}
        assert filler_counts("I think you should know") == {}
        assert filler_counts("I can mean it") == {}

    def test_the_two_words_must_follow_each_other(self):
        assert filler_counts("you really know it") == {}
        assert filler_counts("I really mean it") == {}

    def test_two_in_a_row_both_count(self):
        assert filler_counts("it is you know you know fine") == {"you know": 2}

    def test_the_phrase_hides_its_own_words_from_the_other_rules(self):
        # "know" and "mean" are not fillers, and nothing is counted twice.
        result = measure(say("it is you know I mean fine"))

        assert result.fillers == {"you know": 1, "i mean": 1}
        assert result.filler_count == 2

    def test_a_phrase_is_not_split_by_its_neighbours_being_sounds(self):
        assert filler_counts("um you know uh") == {"um": 1, "you know": 1, "uh": 1}


class TestFillerRates:
    def test_the_count_and_the_rate_per_hundred_words(self):
        sentence = "um " + "w " * 38 + "uh"  # 40 words, 2 fillers

        result = measure(say(sentence))

        assert result.words == 40
        assert result.filler_count == 2
        assert result.filler_per_100 == 5.0

    def test_the_rate_is_rounded_to_one_decimal(self):
        assert DeliveryMetrics(words=3, fillers={"um": 1}).filler_per_100 == 33.3
        assert DeliveryMetrics(words=8, fillers={"um": 1}).filler_per_100 == 12.5

    def test_no_words_have_no_rate(self):
        assert DeliveryMetrics().filler_per_100 is None
        assert DeliveryMetrics().filler_count == 0

    def test_no_fillers_make_a_rate_of_zero_not_none(self):
        assert measure(say("a b c")).filler_per_100 == 0.0

    def test_fillers_count_as_words_too(self):
        # The word count is of everything said, "um" included.
        assert measure(say("um um um")).words == 3

    def test_every_counted_name_is_a_known_name(self):
        text = "um uh er ah hmm basically literally you know I mean"

        assert set(filler_counts(text)) == FILLER_NAMES


class TestMeasureFromGroq:
    def test_a_whole_reply(self):
        reply = [
            raw(" So", 0.0, 0.25),
            raw(" um,", 0.5, 0.75),
            raw(" I", 0.75, 1.0),
            raw(" built", 1.0, 1.25),
            raw(" a", 1.25, 1.5),
            raw(" cache", 1.5, 2.0),
            raw(" and", 4.0, 4.25),  # a 2 s pause
            raw(" it", 4.25, 4.5),
            raw(" was", 4.5, 4.75),
            raw(" basically", 4.75, 5.5),
            raw(" fast.", 5.5, 6.0),
        ]

        result = measure_groq_words(reply)

        assert result.words == 11
        assert result.speaking_seconds == 6.0
        assert result.pace_wpm == 110
        assert result.fillers == {"um": 1, "basically": 1}
        assert result.filler_per_100 == 18.2
        assert result.long_pauses == 1
        assert result.longest_pause_seconds == 2.0

    def test_is_the_same_as_reading_then_measuring(self):
        reply = [raw("b", 1, 2), raw("um", 0, 0.5), raw("c", 5, 6)]

        assert measure_groq_words(reply) == measure(words_from_groq(reply))

    @pytest.mark.parametrize("nothing", [None, [], {}, "text", [None]])
    def test_nothing_usable_gives_an_empty_result(self, nothing):
        assert measure_groq_words(nothing) == DeliveryMetrics()


# ── Adding recordings together ────────────────────────────────────────────────


class TestCombine:
    def test_nothing_gives_an_empty_result(self):
        assert combine([]) == DeliveryMetrics()

    def test_one_part_comes_back_the_same(self):
        part = measure(say("um a b c d e f g h i j", gap=0.25))

        assert combine([part]) == part

    def test_adds_words_time_pauses_and_fillers(self):
        first = DeliveryMetrics(
            words=20,
            speaking_seconds=10.0,
            fillers={"um": 2, "uh": 1},
            long_pauses=1,
            longest_pause_seconds=2.0,
        )
        second = DeliveryMetrics(
            words=30,
            speaking_seconds=14.5,
            fillers={"um": 1, "you know": 4},
            long_pauses=2,
            longest_pause_seconds=3.5,
        )

        result = combine([first, second])

        assert result == DeliveryMetrics(
            words=50,
            speaking_seconds=24.5,
            fillers={"um": 3, "uh": 1, "you know": 4},
            long_pauses=3,
            longest_pause_seconds=3.5,
        )

    def test_the_longest_pause_is_the_longest_of_all(self):
        parts = [
            DeliveryMetrics(longest_pause_seconds=4.0),
            DeliveryMetrics(longest_pause_seconds=9.0),
            DeliveryMetrics(longest_pause_seconds=2.0),
        ]

        assert combine(parts).longest_pause_seconds == 9.0

    def test_a_part_without_a_pause_does_not_hide_the_others(self):
        parts = [DeliveryMetrics(), DeliveryMetrics(longest_pause_seconds=1.0)]

        assert combine(parts).longest_pause_seconds == 1.0
        assert combine(parts[::-1]).longest_pause_seconds == 1.0

    def test_no_pause_in_any_part_stays_none(self):
        assert (
            combine([DeliveryMetrics(), DeliveryMetrics(words=3)]).longest_pause_seconds
            is None
        )

    def test_a_pause_of_zero_is_a_pause_of_zero_not_none(self):
        parts = [DeliveryMetrics(), DeliveryMetrics(longest_pause_seconds=0.0)]

        assert combine(parts).longest_pause_seconds == 0.0

    def test_pace_is_worked_out_again_from_the_totals(self):
        first = DeliveryMetrics(words=10, speaking_seconds=4.0)  # too short alone
        second = DeliveryMetrics(words=10, speaking_seconds=4.0)

        assert first.pace_wpm is None
        assert combine([first, second]).pace_wpm == 150  # 20 words, 8 s

    def test_a_long_answer_counts_for_more_than_a_short_one(self):
        long_slow = DeliveryMetrics(words=60, speaking_seconds=60.0)  # 60 wpm
        short_fast = DeliveryMetrics(words=20, speaking_seconds=5.0)  # 240 wpm

        # Not the mean of 60 and 240.
        assert combine([long_slow, short_fast]).pace_wpm == round(80 * 60 / 65)

    def test_the_time_between_recordings_is_not_counted(self):
        first = measure(say("a b c d e f", start=0.0))
        second = measure(say("a b c d e f", start=100.0))

        assert combine([first, second]).speaking_seconds == 3.0

    def test_seconds_are_rounded_after_adding(self):
        parts = [
            DeliveryMetrics(speaking_seconds=0.1),
            DeliveryMetrics(speaking_seconds=0.2),
        ]

        assert combine(parts).speaking_seconds == 0.3

    def test_accepts_any_iterable(self):
        parts = (DeliveryMetrics(words=n) for n in (1, 2, 3))

        assert combine(parts).words == 6

    def test_does_not_change_its_parts(self):
        part = DeliveryMetrics(words=5, fillers={"um": 1})

        merged = combine([part, DeliveryMetrics(words=5, fillers={"um": 1})])
        merged.fillers["um"] = 99

        assert part.fillers == {"um": 1}


# ── Storing ───────────────────────────────────────────────────────────────────


FULL = DeliveryMetrics(
    words=40,
    speaking_seconds=18.5,
    fillers={"um": 3, "you know": 1},
    long_pauses=2,
    longest_pause_seconds=2.75,
)


class TestToDict:
    def test_has_exactly_these_keys(self):
        assert set(FULL.to_dict()) == {
            "words",
            "speaking_seconds",
            "pace_wpm",
            "fillers",
            "filler_count",
            "filler_per_100",
            "long_pauses",
            "longest_pause_seconds",
        }

    def test_values(self):
        assert FULL.to_dict() == {
            "words": 40,
            "speaking_seconds": 18.5,
            "pace_wpm": 130,
            "fillers": {"um": 3, "you know": 1},
            "filler_count": 4,
            "filler_per_100": 10.0,
            "long_pauses": 2,
            "longest_pause_seconds": 2.75,
        }

    def test_an_empty_result(self):
        assert DeliveryMetrics().to_dict() == {
            "words": 0,
            "speaking_seconds": 0.0,
            "pace_wpm": None,
            "fillers": {},
            "filler_count": 0,
            "filler_per_100": None,
            "long_pauses": 0,
            "longest_pause_seconds": None,
        }

    def test_fillers_come_most_common_first_then_by_name(self):
        metrics = DeliveryMetrics(fillers={"uh": 2, "um": 5, "er": 2, "ah": 1})

        assert list(metrics.to_dict()["fillers"]) == ["um", "er", "uh", "ah"]

    def test_is_plain_json(self):
        text = json.dumps(FULL.to_dict())

        assert json.loads(text) == FULL.to_dict()

    def test_holds_numbers_and_filler_names_only(self):
        words = [
            Word("password123", 0.0, 1.0),
            Word("um", 1.0, 1.5),
            Word("secret", 1.5, 2.0),
        ]

        text = json.dumps(measure(words).to_dict())

        assert "password123" not in text
        assert "secret" not in text

    def test_changing_the_dict_does_not_change_the_result(self):
        exported = FULL.to_dict()
        exported["fillers"]["um"] = 99

        assert FULL.fillers == {"um": 3, "you know": 1}


class TestFromDict:
    def test_comes_back_the_same(self):
        assert DeliveryMetrics.from_dict(FULL.to_dict()) == FULL

    def test_comes_back_the_same_after_json(self):
        assert DeliveryMetrics.from_dict(json.loads(json.dumps(FULL.to_dict()))) == FULL

    def test_an_empty_result_comes_back(self):
        assert (
            DeliveryMetrics.from_dict(DeliveryMetrics().to_dict()) == DeliveryMetrics()
        )

    def test_the_worked_out_values_are_worked_out_again_not_believed(self):
        stored = FULL.to_dict() | {
            "pace_wpm": 999,
            "filler_count": 50,
            "filler_per_100": 77.0,
        }

        loaded = DeliveryMetrics.from_dict(stored)

        assert loaded is not None
        assert loaded.pace_wpm == 130
        assert loaded.filler_count == 4
        assert loaded.filler_per_100 == 10.0

    def test_whole_seconds_become_floats(self):
        stored = FULL.to_dict() | {"speaking_seconds": 18, "longest_pause_seconds": 3}

        loaded = DeliveryMetrics.from_dict(stored)

        assert loaded is not None
        assert isinstance(loaded.speaking_seconds, float)
        assert isinstance(loaded.longest_pause_seconds, float)

    def test_a_missing_longest_pause_is_allowed_when_it_is_none(self):
        loaded = DeliveryMetrics.from_dict(
            FULL.to_dict() | {"longest_pause_seconds": None}
        )

        assert loaded is not None and loaded.longest_pause_seconds is None

    def test_a_filler_with_a_count_of_zero_is_dropped(self):
        loaded = DeliveryMetrics.from_dict(
            FULL.to_dict() | {"fillers": {"um": 0, "uh": 2}}
        )

        assert loaded is not None and loaded.fillers == {"uh": 2}

    def test_does_not_change_the_stored_dict(self):
        stored = FULL.to_dict()
        before = json.dumps(stored)

        DeliveryMetrics.from_dict(stored)

        assert json.dumps(stored) == before

    @pytest.mark.parametrize("not_a_dict", [None, [], "text", 5, 1.5, True, ()])
    def test_anything_but_a_dict_is_refused(self, not_a_dict):
        assert DeliveryMetrics.from_dict(not_a_dict) is None

    @pytest.mark.parametrize(
        "key", ["words", "speaking_seconds", "fillers", "long_pauses"]
    )
    def test_a_missing_required_key_is_refused(self, key):
        stored = FULL.to_dict()
        del stored[key]

        assert DeliveryMetrics.from_dict(stored) is None

    def test_a_missing_longest_pause_key_is_the_same_as_none(self):
        stored = FULL.to_dict()
        del stored["longest_pause_seconds"]

        loaded = DeliveryMetrics.from_dict(stored)

        assert loaded is not None and loaded.longest_pause_seconds is None

    @pytest.mark.parametrize("bad", [-1, 1.5, True, "3", None, [3], math.nan])
    def test_bad_counts_are_refused(self, bad):
        assert DeliveryMetrics.from_dict(FULL.to_dict() | {"words": bad}) is None
        assert DeliveryMetrics.from_dict(FULL.to_dict() | {"long_pauses": bad}) is None

    @pytest.mark.parametrize("bad", [-0.5, math.nan, math.inf, True, "3", None, [1.0]])
    def test_bad_seconds_are_refused(self, bad):
        assert (
            DeliveryMetrics.from_dict(FULL.to_dict() | {"speaking_seconds": bad})
            is None
        )

    @pytest.mark.parametrize("bad", [-0.5, math.nan, math.inf, True, "3", [1.0]])
    def test_a_bad_longest_pause_is_refused(self, bad):
        assert (
            DeliveryMetrics.from_dict(FULL.to_dict() | {"longest_pause_seconds": bad})
            is None
        )

    @pytest.mark.parametrize("bad", [None, [], "um", 3, [("um", 1)]])
    def test_fillers_that_are_not_a_dict_are_refused(self, bad):
        assert DeliveryMetrics.from_dict(FULL.to_dict() | {"fillers": bad}) is None

    @pytest.mark.parametrize("name", ["like", "so", "", "UM", "kind of", "password"])
    def test_an_unknown_filler_name_is_refused(self, name):
        assert (
            DeliveryMetrics.from_dict(FULL.to_dict() | {"fillers": {name: 1}}) is None
        )

    @pytest.mark.parametrize("bad", [-1, 1.5, True, "2", None, math.nan])
    def test_a_bad_filler_count_is_refused(self, bad):
        assert (
            DeliveryMetrics.from_dict(FULL.to_dict() | {"fillers": {"um": bad}}) is None
        )

    def test_every_known_filler_name_is_accepted(self):
        stored = FULL.to_dict() | {"fillers": {name: 1 for name in FILLER_NAMES}}

        loaded = DeliveryMetrics.from_dict(stored)

        assert loaded is not None and set(loaded.fillers) == set(FILLER_NAMES)


def test_a_result_is_frozen():
    with pytest.raises(dataclasses.FrozenInstanceError):
        FULL.words = 1  # type: ignore[misc]


def test_two_empty_results_do_not_share_their_fillers():
    first, second = DeliveryMetrics(), DeliveryMetrics()
    first.fillers["um"] = 1

    assert second.fillers == {}
