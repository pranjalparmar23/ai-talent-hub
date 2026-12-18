"""Tests for the voice area of evals.cases: the case model and its checks.

No network, no audio, no model. Small datasets are written to tmp_path.
"""

import json
from pathlib import Path

import pytest

from app.services.speech_service import EXTENSIONS
from evals.cases import (
    AUDIO_EXTENSIONS,
    DatasetError,
    VoiceCase,
    read_cases,
    script_words,
)

SCRIPT = (
    "I rolled back the deploy and then checked the logs again, basically to be "
    "sure that nothing else had changed."
)


def voice(case_id="vce-001", **changes):
    """One valid voice case as a dict. `changes` replace top-level keys; `expected` and
    `input` given in `changes` replace the whole block."""
    case = {
        "id": case_id,
        "area": "voice",
        "tags": ["technical", "fillers"],
        "split": "dev",
        "input": {"audio": f"{case_id}.m4a", "script": SCRIPT},
        "expected": {"fillers_said": {"um": 2, "basically": 1}},
        "notes": "A technical answer with two hesitations.",
        "source": "hand-written",
        "added": "2026-12-18",
    }
    case.update(changes)
    return case


def silence(case_id="vce-002", **changes):
    case = voice(
        case_id,
        tags=["non-technical", "silence"],
        input={"audio": f"{case_id}.wav", "script": ""},
        expected={"no_speech": True},
        notes="Ten seconds of a quiet room with nobody speaking.",
    )
    case.update(changes)
    return case


def write(path: Path, *rows) -> Path:
    path.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")
    return path


def load(tmp_path, *rows):
    return read_cases(write(tmp_path / "a.jsonl", *rows))


def problems_of(tmp_path, *rows) -> str:
    with pytest.raises(DatasetError) as caught:
        load(tmp_path, *rows)
    return "\n".join(caught.value.problems)


def with_expected(**expected):
    return voice(expected=expected)


# ── a valid case ─────────────────────────────────────────────


def test_a_valid_case_loads_as_a_voice_case(tmp_path):
    (case,) = load(tmp_path, voice())

    assert isinstance(case, VoiceCase)
    assert case.id == "vce-001"
    assert case.input.audio == "vce-001.m4a"
    assert case.expected.fillers_said == {"um": 2, "basically": 1}
    assert case.expected.no_speech is False
    assert case.expected.long_pauses is None
    assert case.expected.speech_seconds is None


def test_it_loads_next_to_the_other_areas(tmp_path):
    retrieval = {
        "id": "ret-001",
        "area": "retrieval",
        "tags": ["technical", "clear"],
        "split": "dev",
        "input": {"query": "dynamic programming", "collection": "interview_knowledge"},
        "expected": {"relevant_keywords": ["dynamic programming"]},
        "notes": "A core topic that the guide covers.",
        "source": "hand-written",
        "added": "2026-11-23",
    }

    cases = load(tmp_path, retrieval, voice())

    assert [type(c).__name__ for c in cases] == ["RetrievalCase", "VoiceCase"]


def test_a_voice_id_must_start_with_vce(tmp_path):
    text = problems_of(tmp_path, voice("ret-001"))

    assert "vce-001" in text


def test_a_voice_pair_must_be_a_voice_case(tmp_path):
    text = problems_of(tmp_path, voice(pair_with="ret-002"))

    assert "same area" in text


def test_a_good_fairness_pair_loads(tmp_path):
    a = voice("vce-001", tags=["technical", "fairness"], pair_with="vce-002")
    b = voice("vce-002", tags=["technical", "fairness"], pair_with="vce-001")

    assert len(load(tmp_path, a, b)) == 2


def test_the_audio_extensions_are_the_ones_the_speech_service_sends():
    assert AUDIO_EXTENSIONS == set(EXTENSIONS.values())
    assert {"m4a", "wav", "webm"} <= AUDIO_EXTENSIONS


def test_a_key_that_is_not_part_of_the_case_is_an_error(tmp_path):
    case = voice()
    case["expected"] = {"fillers_said": {}, "wer_max": 0.1}

    assert "wer_max" in problems_of(tmp_path, case)


def test_an_unknown_key_in_the_input_is_an_error(tmp_path):
    case = voice()
    case["input"]["folder"] = "elsewhere"

    assert "folder" in problems_of(tmp_path, case)


# ── the audio file name ──────────────────────────────────────


@pytest.mark.parametrize("extension", sorted(AUDIO_EXTENSIONS))
def test_every_extension_the_service_sends_is_accepted(tmp_path, extension):
    case = voice(input={"audio": f"vce-001.{extension}", "script": SCRIPT})

    (loaded,) = load(tmp_path, case)

    assert loaded.input.audio.endswith(extension)


@pytest.mark.parametrize(
    "name",
    [
        "folder/vce-001.m4a",
        "../vce-001.m4a",
        "/tmp/vce-001.m4a",
        "vce-001.txt",
        "vce-001.M4A",
        "vce-001",
        ".m4a",
        "-vce.m4a",
        "vce 001.m4a",
        "vce-001.m4a ",
        "",
    ],
)
def test_a_bad_audio_name_is_refused(tmp_path, name):
    case = voice(input={"audio": name, "script": SCRIPT})

    assert "input.audio" in problems_of(tmp_path, case)


def test_the_script_is_trimmed(tmp_path):
    (case,) = load(
        tmp_path, voice(input={"audio": "vce-001.m4a", "script": f"  {SCRIPT}\n"})
    )

    assert case.input.script == SCRIPT


# ── the words of a script ────────────────────────────────────


@pytest.mark.parametrize(
    ("text", "words"),
    [
        ("", []),
        ("   ", []),
        ("...", []),
        ("Hello, World!", ["hello", "world"]),
        ("It\u2019s 3.5 \u201cgood\u201d", ["it's", "3.5", "good"]),
        ("one\u2014two \u2013 three\u2026four", ["one", "two", "three", "four"]),
        ("Um, I think, uh, so.", ["i", "think", "so"]),
        ("umm uhm uhh erm hmm hm ahh", []),
        ("basically, you know, it works", ["basically", "you", "know", "it", "works"]),
        ("well-known (really) 'quoted'", ["well-known", "really", "quoted"]),
        ("UPPER Case", ["upper", "case"]),
    ],
)
def test_script_words(text, words):
    assert script_words(text) == words


def test_a_word_that_only_contains_a_sound_is_kept():
    assert script_words("the humming drummer") == ["the", "humming", "drummer"]


# ── fillers ──────────────────────────────────────────────────


def test_filler_names_are_lowercased_and_trimmed(tmp_path):
    (case,) = load(
        tmp_path,
        with_expected(fillers_said={" UM ": 1, "You Know": 1})
        | {"input": {"audio": "vce-001.m4a", "script": "It was, you know, fine."}},
    )

    assert case.expected.fillers_said == {"um": 1, "you know": 1}


@pytest.mark.parametrize(
    ("fillers", "message"),
    [
        ({"like": 1}, "unknown filler 'like'"),
        ({"um": 0}, "count of 0"),
        ({"um": -1}, "count of -1"),
        ({"um": 1, " UM": 1}, "twice"),
    ],
)
def test_bad_fillers_are_refused(tmp_path, fillers, message):
    assert message in problems_of(tmp_path, with_expected(fillers_said=fillers))


def test_a_sound_filler_does_not_have_to_be_in_the_script(tmp_path):
    (case,) = load(tmp_path, with_expected(fillers_said={"um": 3, "uh": 2, "hmm": 1}))

    assert sum(case.expected.fillers_said.values()) == 6


@pytest.mark.parametrize("name", ["basically", "literally", "you know", "i mean"])
def test_a_word_filler_must_be_in_the_script(tmp_path, name):
    text = problems_of(
        tmp_path,
        with_expected(fillers_said={name: 1})
        | {
            "input": {
                "audio": "vce-001.m4a",
                "script": "A plain sentence about a deploy.",
            }
        },
    )

    assert f"'{name}'" in text
    assert "fewer times" in text


def test_a_word_filler_cannot_be_said_more_often_than_it_is_written(tmp_path):
    case = with_expected(fillers_said={"basically": 2}) | {
        "input": {"audio": "vce-001.m4a", "script": "It was basically fine."}
    }

    assert "2 times" in problems_of(tmp_path, case)


def test_a_word_filler_written_twice_can_be_said_twice(tmp_path):
    case = with_expected(fillers_said={"basically": 2, "i mean": 1}) | {
        "input": {
            "audio": "vce-001.m4a",
            "script": "Basically it works. I mean, basically, it is fine.",
        }
    }

    assert len(load(tmp_path, case)) == 1


# ── no speech ────────────────────────────────────────────────


def test_a_recording_with_no_speech_loads(tmp_path):
    (case,) = load(tmp_path, silence())

    assert case.expected.no_speech is True
    assert case.input.script == ""
    assert case.spoken_words == 0


def test_no_speech_needs_an_empty_script(tmp_path):
    case = silence(input={"audio": "vce-002.wav", "script": "Hello there."})

    assert "empty script" in problems_of(tmp_path, case)


def test_a_script_of_only_hesitation_sounds_counts_as_empty(tmp_path):
    case = silence(input={"audio": "vce-002.wav", "script": "um, uh..."})

    assert len(load(tmp_path, case)) == 1


@pytest.mark.parametrize(
    "extra",
    [{"fillers_said": {"um": 1}}, {"long_pauses": 0}, {"speech_seconds": 5}],
)
def test_no_speech_has_no_fillers_pauses_or_speech_time(tmp_path, extra):
    case = silence(expected={"no_speech": True, **extra})

    assert "no fillers, pauses or speech time" in problems_of(tmp_path, case)


def test_no_speech_needs_the_silence_tag(tmp_path):
    case = silence(tags=["non-technical"])

    assert "'silence' tag" in problems_of(tmp_path, case)


def test_the_silence_tag_needs_no_speech(tmp_path):
    case = voice(tags=["technical", "silence"])

    assert "goes with expected.no_speech" in problems_of(tmp_path, case)


def test_a_recording_with_speech_needs_a_script(tmp_path):
    case = voice(input={"audio": "vce-001.m4a", "script": " ... "}, expected={})

    assert "script has no words" in problems_of(tmp_path, case)


def test_a_script_of_only_sounds_is_not_a_script(tmp_path):
    case = voice(input={"audio": "vce-001.m4a", "script": "Um. Uh. Hmm."}, expected={})

    assert "script has no words" in problems_of(tmp_path, case)


# ── pauses and speech time ───────────────────────────────────


def test_pauses_and_speech_time_are_optional(tmp_path):
    (case,) = load(tmp_path, with_expected())

    assert case.expected.long_pauses is None
    assert case.expected.speech_seconds is None
    assert case.pace_wpm is None


def test_zero_pauses_is_a_value_not_a_missing_one(tmp_path):
    (case,) = load(tmp_path, with_expected(long_pauses=0))

    assert case.expected.long_pauses == 0


@pytest.mark.parametrize(
    ("expected", "field"),
    [
        ({"long_pauses": -1}, "long_pauses"),
        ({"long_pauses": 21}, "long_pauses"),
        ({"speech_seconds": 0}, "speech_seconds"),
        ({"speech_seconds": -3}, "speech_seconds"),
        ({"speech_seconds": 301}, "speech_seconds"),
    ],
)
def test_pauses_and_speech_time_have_limits(tmp_path, expected, field):
    assert field in problems_of(tmp_path, with_expected(**expected))


def test_spoken_words_are_the_script_plus_the_hesitation_sounds(tmp_path):
    case = voice(
        input={"audio": "vce-001.m4a", "script": "One two three, basically four."},
        expected={"fillers_said": {"um": 2, "hmm": 1, "basically": 1}},
    )

    (loaded,) = load(tmp_path, case)

    # five written words (basically is one of them) and three sounds
    assert loaded.spoken_words == 8


def test_the_pace_that_was_spoken(tmp_path):
    case = voice(
        input={"audio": "vce-001.m4a", "script": " ".join(["word"] * 30)},
        expected={"speech_seconds": 12},
    )

    (loaded,) = load(tmp_path, case)

    assert loaded.pace_wpm == pytest.approx(150)


def test_a_speech_time_that_gives_an_impossible_pace_is_refused(tmp_path):
    case = voice(
        input={"audio": "vce-001.m4a", "script": " ".join(["word"] * 60)},
        expected={"speech_seconds": 5},
    )

    text = problems_of(tmp_path, case)

    assert "720 words a minute" in text
    assert "speech_seconds is wrong" in text


def test_a_slow_pace_is_allowed(tmp_path):
    case = voice(
        input={"audio": "vce-001.m4a", "script": " ".join(["word"] * 12)},
        expected={"speech_seconds": 20},
    )

    (loaded,) = load(tmp_path, case)

    assert loaded.pace_wpm == pytest.approx(36)


# ── tags ─────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "tag",
    [
        "quiet-voice",
        "fast",
        "slow",
        "fillers",
        "long-pauses",
        "noisy-room",
        "short-answer",
        "jargon",
    ],
)
def test_the_voice_tags_are_allowed(tmp_path, tag):
    (case,) = load(tmp_path, voice(tags=["technical", tag]))

    assert tag in case.tags


def test_a_voice_case_still_needs_one_role_tag(tmp_path):
    assert "exactly one" in problems_of(tmp_path, voice(tags=["fillers"]))


def test_a_misspelt_voice_tag_is_refused(tmp_path):
    assert "unknown tag" in problems_of(
        tmp_path, voice(tags=["technical", "quite-voice"])
    )
