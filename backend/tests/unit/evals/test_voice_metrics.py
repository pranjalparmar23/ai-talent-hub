"""Tests for the voice scoring in evals.metrics: pure functions, no network, no audio."""

from dataclasses import FrozenInstanceError

import pytest

from app.services.delivery_metrics import DeliveryMetrics
from evals.cases import VoiceCase
from evals.metrics import (
    ERROR,
    NO_SPEECH,
    TEXT,
    VoiceObservation,
    VoiceScore,
    deltas,
    report_voice,
    score_voice,
    summarise_voice,
    word_error_rate,
)

SCRIPT = "I rolled back the deploy and then checked the logs again for any errors."  # 14 words


def case(
    case_id="vce-001", *, script=SCRIPT, tags=("technical",), split="dev", **expected
):
    return VoiceCase.model_validate(
        {
            "id": case_id,
            "area": "voice",
            "tags": list(tags),
            "split": split,
            "input": {"audio": f"{case_id}.m4a", "script": script},
            "expected": expected,
            "notes": "A technical answer, to try the scoring.",
            "source": "hand-written",
            "added": "2026-12-18",
        }
    )


def silent(case_id="vce-009", **changes):
    return VoiceCase.model_validate(
        {
            "id": case_id,
            "area": "voice",
            "tags": ["non-technical", "silence"],
            "split": changes.get("split", "dev"),
            "input": {"audio": f"{case_id}.wav", "script": ""},
            "expected": {"no_speech": True},
            "notes": "Ten seconds of a quiet room, nobody speaking.",
            "source": "hand-written",
            "added": "2026-12-18",
        }
    )


def said(words=14, seconds=7.0, **extra):
    return DeliveryMetrics(words=words, speaking_seconds=seconds, **extra)


def heard(text=SCRIPT, delivery=None, **extra):
    return VoiceObservation(
        TEXT, text=text, delivery=delivery if delivery is not None else said(), **extra
    )


REFUSED = VoiceObservation(NO_SPEECH, audio_seconds=10.0, latency_s=0.2)


# ── word error rate ──────────────────────────────────────────


@pytest.mark.parametrize(
    ("reference", "hypothesis", "rate"),
    [
        ("a b c d", "a b c d", 0.0),
        ("a b c d", "a b x d", 0.25),  # one word replaced
        ("a b c d", "a b d", 0.25),  # one word dropped
        ("a b c d", "a b c x d", 0.25),  # one word added
        ("a b c d", "", 1.0),  # nothing heard
        ("a b", "a b c d e f", 2.0),  # much added: above one
        ("a b c", "c b a", 2 / 3),  # order matters
        ("a", "b", 1.0),
    ],
)
def test_word_error_rate(reference, hypothesis, rate):
    assert word_error_rate(reference.split(), hypothesis.split()) == pytest.approx(rate)


def test_a_reference_with_no_words_has_no_rate():
    assert word_error_rate([], ["a"]) is None
    assert word_error_rate([], []) is None


# ── one recording that has speech ────────────────────────────


def test_a_good_transcript_is_ok_with_no_errors():
    score = score_voice(case(), heard())

    assert score.ok is True
    assert score.problem == ""
    assert score.wer == 0.0
    assert score.has_word_times is True
    assert score.outcome == TEXT
    assert (score.case_id, score.split, score.tags) == (
        "vce-001",
        "dev",
        ("technical",),
    )


def test_the_wer_ignores_case_punctuation_and_hesitation_sounds():
    transcript = "i rolled back the deploy, and then... um, checked the logs again for any errors"

    assert score_voice(case(), heard(transcript)).wer == 0.0


def test_the_wer_counts_a_missing_word():
    transcript = SCRIPT.replace("rolled ", "")

    assert score_voice(case(), heard(transcript)).wer == pytest.approx(1 / 14)


def test_text_with_no_word_times_is_not_ok():
    score = score_voice(case(), heard(delivery=DeliveryMetrics()))

    assert score.ok is False
    assert score.has_word_times is False
    assert "no word times" in score.problem
    assert score.wer == 0.0  # the words themselves are still judged


def test_a_missing_delivery_counts_as_no_word_times():
    obs = VoiceObservation(TEXT, text=SCRIPT, delivery=None)

    assert score_voice(case(), obs).has_word_times is False


def test_a_recording_with_speech_that_was_refused_is_wrongly_refused():
    score = score_voice(case(), REFUSED)

    assert score.ok is False
    assert "wrongly refused" in score.problem
    assert score.wer is None
    assert score.has_word_times is None


def test_a_failed_call_is_not_judged():
    obs = VoiceObservation(ERROR, error="unavailable")

    score = score_voice(case(fillers_said={"um": 2}), obs)

    assert score.ok is None
    assert "unavailable" in score.problem
    assert score.fillers_said == 0
    assert score.wer is None


def test_a_failed_call_without_a_code_says_so():
    assert "unknown error" in score_voice(case(), VoiceObservation(ERROR)).problem


# ── recordings with nothing in them ──────────────────────────


def test_a_refused_silence_is_ok():
    score = score_voice(silent(), REFUSED)

    assert score.ok is True
    assert score.problem == ""
    assert score.expect_no_speech is True


def test_an_answer_for_silence_is_wrongly_accepted():
    score = score_voice(silent(), heard("you"))

    assert score.ok is False
    assert "wrongly accepted" in score.problem
    assert score.wer is None


def test_a_failed_call_on_silence_is_not_judged_either():
    assert (
        score_voice(silent(), VoiceObservation(ERROR, error="rate_limited")).ok is None
    )


# ── fillers ──────────────────────────────────────────────────


def test_fillers_found_are_matched_by_name_and_count():
    spoken = case(fillers_said={"um": 2, "uh": 1})
    delivery = said(fillers={"um": 1, "uh": 1, "you know": 1})

    score = score_voice(spoken, heard(delivery=delivery))

    assert score.fillers_said == 3
    assert score.fillers_found == 3
    assert score.fillers_matched == 2  # one um was missed, one you know was not said


def test_a_filler_found_more_often_than_said_matches_only_what_was_said():
    score = score_voice(
        case(fillers_said={"um": 1}), heard(delivery=said(fillers={"um": 4}))
    )

    assert (score.fillers_said, score.fillers_found, score.fillers_matched) == (1, 4, 1)


def test_no_fillers_said_and_none_found():
    score = score_voice(case(), heard())

    assert (score.fillers_said, score.fillers_found, score.fillers_matched) == (0, 0, 0)


def test_fillers_found_when_none_were_said_are_all_extra():
    score = score_voice(case(), heard(delivery=said(fillers={"uh": 2})))

    assert (score.fillers_said, score.fillers_found, score.fillers_matched) == (0, 2, 0)


# ── pauses ───────────────────────────────────────────────────


def test_pauses_are_scored_only_when_the_person_counted_them():
    counted = score_voice(case(long_pauses=2), heard(delivery=said(long_pauses=3)))
    not_counted = score_voice(case(), heard(delivery=said(long_pauses=3)))

    assert (counted.pauses_said, counted.pauses_found, counted.pause_error) == (2, 3, 1)
    assert (not_counted.pauses_said, not_counted.pauses_found) == (None, None)
    assert not_counted.pause_error is None


def test_no_pauses_said_is_a_count_of_zero():
    score = score_voice(case(long_pauses=0), heard(delivery=said(long_pauses=1)))

    assert score.pauses_said == 0
    assert score.pause_error == 1


def test_a_missed_pause_is_a_negative_error():
    assert score_voice(case(long_pauses=2), heard()).pause_error == -2


# ── pace ─────────────────────────────────────────────────────


def test_pace_error_is_relative_and_signed():
    spoken = case(speech_seconds=7)  # 14 words in 7 s: 120 a minute
    fast = score_voice(spoken, heard(delivery=said(words=14, seconds=6.0)))  # 140
    slow = score_voice(spoken, heard(delivery=said(words=14, seconds=8.4)))  # 100

    assert fast.pace_said == pytest.approx(120)
    assert fast.pace_found == 140
    assert fast.pace_error == pytest.approx(20 / 120)
    assert slow.pace_error == pytest.approx(-20 / 120)


def test_hesitation_sounds_count_as_spoken_words_for_the_pace():
    spoken = case(speech_seconds=7, fillers_said={"um": 2})  # 16 words in 7 s

    assert score_voice(spoken, heard()).pace_said == pytest.approx(16 * 60 / 7)


def test_pace_is_not_scored_without_a_speech_time():
    score = score_voice(case(), heard())

    assert (score.pace_said, score.pace_found, score.pace_error) == (None, None, None)


def test_a_pace_the_app_did_not_show_has_no_error():
    spoken = case(speech_seconds=7)
    too_little = heard(delivery=said(words=14, seconds=3.0))  # under five seconds

    score = score_voice(spoken, too_little)

    assert score.pace_said == pytest.approx(120)
    assert score.pace_found is None
    assert score.pace_error is None


# ── latency ──────────────────────────────────────────────────


def test_the_latency_ratio_is_seconds_per_second_of_audio():
    score = score_voice(case(), heard(audio_seconds=20.0, latency_s=0.5))

    assert score.latency_ratio == pytest.approx(0.025)


@pytest.mark.parametrize(
    ("audio", "latency"), [(None, 0.5), (0.0, 0.5), (-1.0, 0.5), (10.0, None)]
)
def test_no_latency_ratio_without_both_numbers(audio, latency):
    assert (
        score_voice(case(), heard(audio_seconds=audio, latency_s=latency)).latency_ratio
        is None
    )


def test_refused_audio_has_a_latency_ratio_too():
    assert score_voice(silent(), REFUSED).latency_ratio == pytest.approx(0.02)


def test_an_observation_cannot_be_changed():
    with pytest.raises(FrozenInstanceError):
        REFUSED.text = "x"  # type: ignore[misc]


# ── summaries ────────────────────────────────────────────────


def test_an_empty_summary_has_no_rates():
    summary = summarise_voice([])

    assert summary.cases == 0
    assert summary.ok_rate is None
    assert summary.wer_mean is None
    assert summary.filler_recall is None
    assert summary.latency_ratio_median is None


def test_the_summary_counts_each_kind_of_result():
    scores = [
        score_voice(case("vce-001"), heard()),  # ok
        score_voice(case("vce-002"), REFUSED),  # wrongly refused
        score_voice(
            case("vce-003"), heard(delivery=DeliveryMetrics())
        ),  # no word times
        score_voice(silent("vce-004"), REFUSED),  # refused, as it must be
        score_voice(silent("vce-005"), heard("you")),  # wrongly accepted
        score_voice(case("vce-006"), VoiceObservation(ERROR, error="unavailable")),
    ]

    summary = summarise_voice(scores)

    assert summary.cases == 6
    assert summary.errors == 1
    assert summary.ok == 2  # vce-001 and the refused silence
    assert summary.ok_rate == pytest.approx(2 / 5)  # the failed call is not in it
    assert summary.speech_cases == 3
    assert summary.wrongly_refused == 1
    assert summary.refusal_cases == 2
    assert summary.refusal_correct == 1
    assert summary.wrongly_accepted == 1
    assert summary.no_word_times == 1


def test_the_word_error_rate_is_the_mean_and_the_worst():
    scores = [
        score_voice(case("vce-001"), heard()),
        score_voice(case("vce-002"), heard(SCRIPT.replace("rolled ", ""))),  # 1/14
        score_voice(case("vce-003"), heard("")),  # 1.0
    ]

    summary = summarise_voice(scores)

    assert summary.wer_mean == pytest.approx((0 + 1 / 14 + 1.0) / 3)
    assert summary.wer_max == 1.0


def test_filler_recall_and_precision_are_pooled_not_averaged():
    big = case("vce-001", fillers_said={"um": 8})
    small = case("vce-002", fillers_said={"um": 2})
    scores = [
        score_voice(big, heard(delivery=said(fillers={"um": 4}))),  # 4 of 8
        score_voice(
            small, heard(delivery=said(fillers={"um": 2, "uh": 2}))
        ),  # 2 of 2, 2 extra
    ]

    summary = summarise_voice(scores)

    assert summary.filler_recall == pytest.approx(6 / 10)  # not (0.5 + 1.0) / 2
    assert summary.filler_precision == pytest.approx(6 / 8)  # not (1.0 + 0.5) / 2


def test_filler_figures_are_none_when_there_is_nothing_to_divide_by():
    summary = summarise_voice([score_voice(case(), heard())])

    assert summary.filler_recall is None
    assert summary.filler_precision is None


def test_precision_has_no_value_when_nothing_was_found():
    summary = summarise_voice([score_voice(case(fillers_said={"um": 2}), heard())])

    assert summary.filler_recall == 0.0
    assert summary.filler_precision is None


def test_pause_and_pace_errors_are_the_mean_of_their_size():
    scores = [
        score_voice(
            case("vce-001", long_pauses=1), heard(delivery=said(long_pauses=3))
        ),  # +2
        score_voice(
            case("vce-002", long_pauses=2), heard(delivery=said(long_pauses=1))
        ),  # -1
        score_voice(case("vce-003"), heard()),  # not counted
        score_voice(
            case("vce-004", speech_seconds=7), heard(delivery=said(seconds=6.0))
        ),
        score_voice(
            case("vce-005", speech_seconds=7), heard(delivery=said(seconds=8.4))
        ),
    ]

    summary = summarise_voice(scores)

    assert summary.pause_cases == 2
    assert summary.pause_error_mean == pytest.approx(1.5)  # not 0.5
    assert summary.pace_cases == 2
    assert summary.pace_error_mean == pytest.approx(20 / 120)  # not 0


def test_only_recordings_that_came_back_as_text_count_for_the_figures():
    scores = [
        score_voice(case("vce-001", long_pauses=1, fillers_said={"um": 3}), REFUSED),
        score_voice(case("vce-002"), VoiceObservation(ERROR, error="timeout")),
    ]

    summary = summarise_voice(scores)

    assert summary.wer_mean is None
    assert summary.pause_cases == 0
    assert summary.filler_recall is None


def test_the_latency_ratio_is_the_median():
    scores = [
        score_voice(case("vce-001"), heard(audio_seconds=10, latency_s=0.1)),
        score_voice(case("vce-002"), heard(audio_seconds=10, latency_s=0.2)),
        score_voice(
            case("vce-003"), heard(audio_seconds=10, latency_s=5.0)
        ),  # one slow call
    ]

    assert summarise_voice(scores).latency_ratio_median == pytest.approx(0.02)


def test_the_summary_as_a_dict_is_plain_numbers():
    data = summarise_voice([score_voice(case(), heard())]).as_dict()

    assert data["cases"] == 1
    assert data["wer_mean"] == 0.0
    assert all(isinstance(v, (int, float, type(None))) for v in data.values())


# ── reports ──────────────────────────────────────────────────


def test_the_report_has_all_each_split_and_each_tag():
    scores = [
        score_voice(case("vce-001", tags=("technical", "fast")), heard()),
        score_voice(
            case("vce-002", tags=("non-technical", "quiet-voice"), split="test"),
            REFUSED,
        ),
        score_voice(silent("vce-003"), REFUSED),
    ]

    report = report_voice(scores)

    assert list(report) == [
        "all",
        "split=dev",
        "split=test",
        "tag=fast",
        "tag=non-technical",
        "tag=quiet-voice",
        "tag=silence",
        "tag=technical",
    ]
    assert report["all"].cases == 3
    assert report["split=dev"].cases == 2


def test_a_weak_slice_shows_in_its_own_group_and_not_in_the_average_alone():
    scores = [score_voice(case(f"vce-00{n}"), heard()) for n in range(1, 5)]
    scores.append(
        score_voice(case("vce-005", tags=("technical", "quiet-voice")), REFUSED)
    )

    report = report_voice(scores)

    assert report["all"].ok_rate == pytest.approx(4 / 5)
    assert report["tag=quiet-voice"].ok_rate == 0.0
    assert report["tag=quiet-voice"].wrongly_refused == 1


# ── comparing two runs ───────────────────────────────────────


def _saved(**changes):
    summary = summarise_voice([score_voice(case(), heard())]).as_dict()
    summary.update(changes)
    return {"all": summary}


def test_deltas_compare_the_rates_and_the_refusal_counts():
    before = _saved(wer_mean=0.10, wrongly_refused=0)
    after = _saved(wer_mean=0.25, wrongly_refused=2)

    moved = {(d.metric): d for d in deltas(before, after)}

    assert moved["wer_mean"].change == pytest.approx(0.15)
    assert moved["wrongly_refused"].change == 2


@pytest.mark.parametrize(
    "count",
    [
        "cases",
        "errors",
        "ok",
        "speech_cases",
        "refusal_cases",
        "refusal_correct",
        "pause_cases",
        "pace_cases",
    ],
)
def test_deltas_skip_the_counts_that_only_say_how_many_cases_a_figure_covers(count):
    metrics = {d.metric for d in deltas(_saved(**{count: 1}), _saved(**{count: 9}))}

    assert count not in metrics


def test_a_figure_that_is_none_on_one_side_is_skipped():
    metrics = {
        d.metric for d in deltas(_saved(filler_recall=None), _saved(filler_recall=0.5))
    }

    assert "filler_recall" not in metrics


# ── the score keeps what the report needs ────────────────────


def test_a_score_names_its_case_split_and_tags():
    score = score_voice(
        case("vce-007", tags=("technical", "fast"), split="test"), heard()
    )

    assert isinstance(score, VoiceScore)
    assert (score.case_id, score.split, score.tags) == (
        "vce-007",
        "test",
        ("technical", "fast"),
    )
