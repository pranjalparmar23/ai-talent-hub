"""Tests for evals.run_voice, with a fake listener. No network, no Groq, no real audio.

`build_listener` is tried with a stand-in for `SpeechService.transcribe`, so the way it
turns the service's answers and errors into observations is tested without a call.
"""

import asyncio
import json
from datetime import datetime, timezone

import pytest

from app.services import speech_service as ss
from app.services.delivery_metrics import DeliveryMetrics, Word
from evals import cases as cases_module
from evals import run_voice as rv
from evals.cases import AUDIO_EXTENSIONS, VoiceCase
from evals.metrics import ERROR, NO_SPEECH, TEXT, VoiceObservation, score_voice
from evals.run_voice import (
    CONTENT_TYPES,
    RunResult,
    StopRun,
    build_listener,
    case_line,
    content_type_of,
    describe,
    format_handling,
    format_quality,
    main,
    plan_text,
    run_cases,
    settings_text,
)

NOW = datetime(2026, 12, 18, 9, 0, 0, tzinfo=timezone.utc)
SCRIPT = "I rolled back the deploy and then checked the logs again for any errors."  # 14 words


def case_dict(
    case_id="vce-001",
    *,
    audio=None,
    script=SCRIPT,
    expected=None,
    tags=("technical",),
    split="dev",
    source="hand-written",
):
    return {
        "id": case_id,
        "area": "voice",
        "tags": list(tags),
        "split": split,
        "input": {"audio": audio or f"{case_id}.m4a", "script": script},
        "expected": expected if expected is not None else {},
        "notes": "A technical answer, to try the runner.",
        "source": source,
        "added": "2026-12-18",
    }


def silence_dict(case_id="vce-009"):
    return case_dict(
        case_id,
        audio=f"{case_id}.wav",
        script="",
        expected={"no_speech": True},
        tags=("non-technical", "silence"),
    )


def case(case_id="vce-001", **changes):
    return VoiceCase.model_validate(case_dict(case_id, **changes))


def delivery(**more):
    return DeliveryMetrics(words=14, speaking_seconds=7.0, **more)


def said(text=SCRIPT, **more):
    return VoiceObservation(
        TEXT, text=text, delivery=delivery(), audio_seconds=8.0, latency_s=0.4, **more
    )


REFUSED = VoiceObservation(NO_SPEECH, audio_seconds=10.0, latency_s=0.2)
SETTINGS = {
    "model": "whisper-large-v3-turbo",
    "language": "en",
    "word_timestamps": True,
    "prompt_set": False,
}


class FakeListener:
    """`answers` maps a case id to a VoiceObservation, an exception to raise, or a function."""

    def __init__(self, answers=None):
        self.answers = answers or {}
        self.calls: list[tuple[str, bytes, str]] = []
        self.closed = 0

    def __call__(self):
        return self.listen, dict(SETTINGS), self.close

    def listen(self, case, audio, content_type):
        self.calls.append((case.id, audio, content_type))
        answer = self.answers.get(case.id, said())
        if isinstance(answer, BaseException):
            raise answer
        return answer(case) if callable(answer) else answer

    def close(self):
        self.closed += 1


def make_audio(directory, *cases):
    directory.mkdir(parents=True, exist_ok=True)
    for c in cases:
        (directory / c.input.audio).write_bytes(f"audio of {c.id}".encode())
    return directory


@pytest.fixture
def audio_dir(tmp_path):
    return tmp_path / "audio"


@pytest.fixture
def dataset(tmp_path, audio_dir):
    rows = [
        case_dict(
            "vce-001",
            tags=("technical", "fillers"),
            expected={"fillers_said": {"um": 2}},
        ),
        case_dict(
            "vce-002",
            tags=("non-technical", "quiet-voice"),
            split="test",
            source="model-draft",
        ),
        silence_dict("vce-003"),
    ]
    path = tmp_path / "answers.v1.jsonl"
    path.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")
    make_audio(audio_dir, *[VoiceCase.model_validate(r) for r in rows])
    return path


def run(argv, listener, tmp_path, capsys, audio_dir=None):
    args = list(argv)
    if audio_dir is not None:
        args += ["--audio-dir", str(audio_dir)]
    code = main(
        args,
        listener_factory=listener,
        now=lambda: NOW,
        results_dir=tmp_path / "results",
        sleep=lambda seconds: None,
    )
    captured = capsys.readouterr()
    return code, captured.out, captured.err


# ── the content types ────────────────────────────────────────


@pytest.mark.parametrize("extension", sorted(AUDIO_EXTENSIONS))
def test_every_extension_has_a_content_type_the_service_reads_back_the_same(extension):
    assert ss.EXTENSIONS[CONTENT_TYPES[extension]] == extension


def test_the_content_types_cover_every_extension_a_case_may_use():
    assert set(CONTENT_TYPES) == AUDIO_EXTENSIONS


def test_a_case_is_sent_as_what_its_file_is():
    assert content_type_of(case(audio="a.m4a")) == "audio/mp4"
    assert content_type_of(case(audio="a.wav")) == "audio/wav"
    assert content_type_of(case(audio="a.webm")) == "audio/webm"


# ── run_cases ────────────────────────────────────────────────


def test_each_recording_is_sent_once_in_order_with_its_bytes_and_type(audio_dir):
    cases = [case("vce-001"), case("vce-002", audio="vce-002.wav")]
    make_audio(audio_dir, *cases)
    fake = FakeListener()

    result = run_cases(cases, fake.listen, audio_dir=audio_dir)

    assert fake.calls == [
        ("vce-001", b"audio of vce-001", "audio/mp4"),
        ("vce-002", b"audio of vce-002", "audio/wav"),
    ]
    assert [c.id for c, _, _ in result.ran] == ["vce-001", "vce-002"]
    assert all(score.ok for score in result.scores)
    assert result.not_run == []
    assert result.stopped == ""


def test_what_is_scored_is_what_the_listener_heard(audio_dir):
    cases = [case("vce-001"), silence_case("vce-009")]
    make_audio(audio_dir, *cases)
    fake = FakeListener(
        {"vce-001": said(SCRIPT.replace("rolled ", "")), "vce-009": said("you")}
    )

    result = run_cases(cases, fake.listen, audio_dir=audio_dir)

    first, second = result.scores
    assert first.wer == pytest.approx(1 / 14)
    assert second.ok is False
    assert "wrongly accepted" in second.problem


def silence_case(case_id="vce-009"):
    return VoiceCase.model_validate(silence_dict(case_id))


def test_a_missing_recording_is_listed_and_the_others_still_run(audio_dir):
    cases = [case("vce-001"), case("vce-002"), case("vce-003")]
    make_audio(audio_dir, cases[0], cases[2])
    fake = FakeListener()

    result = run_cases(cases, fake.listen, audio_dir=audio_dir)

    assert [c.id for c, _, _ in result.ran] == ["vce-001", "vce-003"]
    assert len(result.not_run) == 1
    case_id, why = result.not_run[0]
    assert case_id == "vce-002"
    assert "audio file not found" in why
    assert "vce-002.m4a" in why
    assert [call[0] for call in fake.calls] == ["vce-001", "vce-003"]


def test_a_recording_that_cannot_be_read_is_listed(audio_dir):
    broken = case("vce-001")
    (audio_dir / broken.input.audio).mkdir(
        parents=True
    )  # a folder where a file should be
    fake = FakeListener()

    result = run_cases([broken], fake.listen, audio_dir=audio_dir)

    assert result.ran == []
    assert result.not_run[0][0] == "vce-001"
    assert "cannot read vce-001.m4a" in result.not_run[0][1]
    assert fake.calls == []


def test_a_failed_call_is_listed_not_scored_and_the_run_goes_on(audio_dir):
    cases = [case("vce-001"), case("vce-002")]
    make_audio(audio_dir, *cases)
    fake = FakeListener(
        {"vce-001": VoiceObservation(ERROR, error="unavailable: timed out")}
    )

    result = run_cases(cases, fake.listen, audio_dir=audio_dir)

    assert result.not_run == [("vce-001", "unavailable: timed out")]
    assert [c.id for c, _, _ in result.ran] == ["vce-002"]


def test_an_error_without_a_reason_is_still_listed(audio_dir):
    make_audio(audio_dir, case())
    fake = FakeListener({"vce-001": VoiceObservation(ERROR)})

    result = run_cases([case()], fake.listen, audio_dir=audio_dir)

    assert result.not_run == [("vce-001", "unknown error")]


def test_a_bug_in_the_listener_costs_one_case_not_the_run(audio_dir):
    cases = [case("vce-001"), case("vce-002")]
    make_audio(audio_dir, *cases)
    fake = FakeListener({"vce-001": ValueError("boom")})

    result = run_cases(cases, fake.listen, audio_dir=audio_dir)

    assert result.not_run == [("vce-001", "ValueError: boom")]
    assert len(result.ran) == 1


def test_a_stop_ends_the_run_and_lists_every_case_that_did_not_run(audio_dir):
    cases = [case(f"vce-00{n}") for n in range(1, 5)]
    make_audio(audio_dir, *cases)
    fake = FakeListener(
        {"vce-002": StopRun("rate limited by Groq, Groq says wait 30 s")}
    )

    result = run_cases(cases, fake.listen, audio_dir=audio_dir)

    assert [c.id for c, _, _ in result.ran] == ["vce-001"]
    assert [call[0] for call in fake.calls] == [
        "vce-001",
        "vce-002",
    ]  # nothing after the stop
    assert result.stopped == "rate limited by Groq, Groq says wait 30 s"
    assert [i for i, _ in result.not_run] == ["vce-002", "vce-003", "vce-004"]
    assert "stopped" in result.not_run[0][1]
    assert "stopped at vce-002" in result.not_run[1][1]


def test_calls_are_spaced_by_the_gap_but_not_before_the_first(audio_dir):
    cases = [case(f"vce-00{n}") for n in range(1, 4)]
    make_audio(audio_dir, *cases)
    waits: list[float] = []

    run_cases(
        cases, FakeListener().listen, audio_dir=audio_dir, gap=3.5, sleep=waits.append
    )

    assert waits == [3.5, 3.5]


def test_a_gap_of_zero_does_not_sleep(audio_dir):
    cases = [case("vce-001"), case("vce-002")]
    make_audio(audio_dir, *cases)
    waits: list[float] = []

    run_cases(
        cases, FakeListener().listen, audio_dir=audio_dir, gap=0, sleep=waits.append
    )

    assert waits == []


def test_a_missing_recording_does_not_cost_a_wait(audio_dir):
    cases = [case("vce-001"), case("vce-002"), case("vce-003")]
    make_audio(audio_dir, cases[0], cases[2])
    waits: list[float] = []

    run_cases(
        cases, FakeListener().listen, audio_dir=audio_dir, gap=2.0, sleep=waits.append
    )

    assert waits == [2.0]


def test_progress_is_reported_for_each_call_and_not_for_a_missing_file(audio_dir):
    cases = [case("vce-001"), case("vce-002"), case("vce-003")]
    make_audio(audio_dir, cases[0], cases[2])
    fake = FakeListener({"vce-003": VoiceObservation(ERROR, error="unavailable")})
    seen: list[tuple[str, str]] = []

    run_cases(
        cases,
        fake.listen,
        audio_dir=audio_dir,
        progress=lambda c, o: seen.append((c.id, o.outcome)),
    )

    assert seen == [("vce-001", TEXT), ("vce-003", ERROR)]


def test_the_result_lists_only_the_scores_of_the_cases_that_ran():
    assert RunResult().scores == []


# ── what is printed ──────────────────────────────────────────


def scored(*pairs):
    return [(c, o, score_voice(c, o)) for c, o in pairs]


def test_the_handling_table_counts_refusals_and_word_times():
    from evals.metrics import report_voice

    triples = scored(
        (case("vce-001"), said()),
        (case("vce-002"), REFUSED),
        (silence_case("vce-003"), REFUSED),
    )

    text = format_handling(report_voice([s for _, _, s in triples]))

    header, _rule, first = text.splitlines()[:3]
    assert "wrongly refused" in header
    assert "silence ok" in header
    assert first.split()[:2] == ["all", "3"]
    assert "2/3" in first  # ok over the cases judged
    assert "1/1" in first  # the silence was refused


def test_the_quality_table_has_a_dash_where_there_is_nothing_to_measure():
    from evals.metrics import report_voice

    triples = scored((case("vce-001"), said()))

    row = format_quality(report_voice([s for _, _, s in triples])).splitlines()[2]

    assert row.startswith("all")
    assert "0.00" in row  # the word error rate
    assert "-" in row  # no fillers, pauses or pace were labelled


def test_a_verbose_line_for_a_refusal():
    c = silence_case()
    line = case_line(c, REFUSED, score_voice(c, REFUSED))

    assert line == "ok   vce-009  refused as no speech"


def test_a_verbose_line_shows_the_figures_that_were_labelled():
    c = case(
        expected={"fillers_said": {"um": 2}, "long_pauses": 1, "speech_seconds": 7}
    )
    obs = said(SCRIPT)
    obs = VoiceObservation(
        TEXT, text=SCRIPT, delivery=delivery(fillers={"um": 1}, long_pauses=2)
    )

    line = case_line(c, obs, score_voice(c, obs))

    assert line.startswith("ok   vce-001  WER 0.00")
    assert "fillers 1/2 found 1" in line
    assert "pauses said 1 found 2" in line
    assert "pace said 137 found 120" in line  # 14 words and two ums over 7 s


def test_a_verbose_line_says_when_the_app_showed_no_pace():
    c = case(expected={"speech_seconds": 7})
    obs = VoiceObservation(
        TEXT, text=SCRIPT, delivery=DeliveryMetrics(words=14, speaking_seconds=3.0)
    )

    assert "found none" in case_line(c, obs, score_voice(c, obs))


def test_a_failing_line_is_marked():
    c = case()
    obs = VoiceObservation(TEXT, text=SCRIPT, delivery=DeliveryMetrics())

    assert case_line(c, obs, score_voice(c, obs)).startswith("FAIL vce-001")


def test_a_wrongly_refused_case_shows_its_script():
    c = case()
    text = describe(c, REFUSED, score_voice(c, REFUSED))

    assert "wrongly refused" in text
    assert "I rolled back the deploy" in text
    assert "heard" not in text


def test_a_wrongly_accepted_case_shows_what_came_back():
    c = silence_case()
    obs = said("Thank you.")

    text = describe(c, obs, score_voice(c, obs))

    assert "wrongly accepted" in text
    assert 'got: "Thank you."' in text


def test_a_case_with_no_word_times_shows_script_and_transcript():
    c = case()
    obs = VoiceObservation(TEXT, text="I rolled back", delivery=DeliveryMetrics())

    text = describe(c, obs, score_voice(c, obs))

    assert "no word times" in text
    assert 'script: "I rolled back the deploy' in text
    assert 'heard:  "I rolled back"' in text


def test_a_long_script_is_cut_in_the_listing():
    c = case(script="word " * 100)
    text = describe(c, REFUSED, score_voice(c, REFUSED))

    assert "…" in text
    assert max(len(line) for line in text.splitlines()) < 140


def test_the_plan_counts_what_is_there_and_what_is_missing(audio_dir):
    cases = [case("vce-001"), case("vce-002"), case("vce-003")]
    make_audio(audio_dir, cases[0], cases[1])

    text = plan_text(cases, audio_dir, 3.5, listing=True)

    assert "2 of 3 recording(s) found" in text
    assert "2 Whisper request(s), 3.5 s apart" in text
    assert "about 6 s" in text  # one wait of 3.5 s and about a second a call
    assert "  vce-001  vce-001.m4a" in text
    assert "Missing (1):" in text
    assert "  vce-003  vce-003.m4a" in text


def test_the_plan_does_not_list_the_files_unless_asked(audio_dir):
    make_audio(audio_dir, case())

    text = plan_text([case()], audio_dir, 0, listing=False)

    assert "vce-001.m4a" not in text
    assert "Missing" not in text


def test_the_settings_line_says_when_word_times_are_off():
    assert "word times OFF" in settings_text({**SETTINGS, "word_timestamps": False})
    assert "word times on" in settings_text(SETTINGS)
    assert "prompt set" in settings_text({**SETTINGS, "prompt_set": True})


# ── main ─────────────────────────────────────────────────────


def test_a_run_prints_the_tables_and_exits_0(dataset, audio_dir, tmp_path, capsys):
    fake = FakeListener({"vce-003": REFUSED})

    code, out, err = run(
        ["--file", str(dataset), "--gap", "0"], fake, tmp_path, capsys, audio_dir
    )

    assert code == 0
    assert err == ""
    assert "Voice golden set: answers.v1.jsonl, 3 of 3 cases" in out
    assert "wrongly refused" in out
    assert "WER mean" in out
    assert "Every case passed." in out
    assert "  vce-001: text" in out
    assert "  vce-003: no_speech" in out
    assert fake.closed == 1


def test_a_case_that_does_not_pass_is_a_finding_not_an_error(
    dataset, audio_dir, tmp_path, capsys
):
    fake = FakeListener({"vce-002": REFUSED, "vce-003": REFUSED})

    code, out, _ = run(
        ["--file", str(dataset), "--gap", "0"], fake, tmp_path, capsys, audio_dir
    )

    assert code == 0
    assert "1 case(s) did not pass" in out
    assert "vce-002 [non-technical quiet-voice] wrongly refused" in out


def test_model_drafts_are_pointed_out(dataset, audio_dir, tmp_path, capsys):
    _, out, _ = run(
        ["--file", str(dataset), "--gap", "0"],
        FakeListener(),
        tmp_path,
        capsys,
        audio_dir,
    )

    assert "1 case(s) are model-drafts" in out


def test_verbose_prints_a_line_for_each_case(dataset, audio_dir, tmp_path, capsys):
    _, out, _ = run(
        ["--file", str(dataset), "--verbose", "--gap", "0"],
        FakeListener(),
        tmp_path,
        capsys,
        audio_dir,
    )

    assert "ok   vce-001  WER 0.00" in out
    assert "FAIL vce-003" in out  # a silence that came back as an answer


def test_split_tag_and_case_choose_what_runs(dataset, audio_dir, tmp_path, capsys):
    fake = FakeListener()
    run(
        ["--file", str(dataset), "--split", "test", "--gap", "0"],
        fake,
        tmp_path,
        capsys,
        audio_dir,
    )
    assert [c[0] for c in fake.calls] == ["vce-002"]

    fake = FakeListener()
    run(
        ["--file", str(dataset), "--tag", "fillers", "--gap", "0"],
        fake,
        tmp_path,
        capsys,
        audio_dir,
    )
    assert [c[0] for c in fake.calls] == ["vce-001"]

    fake = FakeListener()
    run(
        [
            "--file",
            str(dataset),
            "--case",
            "vce-003",
            "--case",
            "vce-001",
            "--gap",
            "0",
        ],
        fake,
        tmp_path,
        capsys,
        audio_dir,
    )
    assert [c[0] for c in fake.calls] == ["vce-001", "vce-003"]


def test_an_unknown_case_is_refused(dataset, audio_dir, tmp_path, capsys):
    fake = FakeListener()

    code, _, err = run(
        ["--file", str(dataset), "--case", "vce-077"], fake, tmp_path, capsys, audio_dir
    )

    assert code == 1
    assert "No such case: vce-077" in err
    assert fake.calls == []


def test_options_that_match_nothing_are_refused(dataset, audio_dir, tmp_path, capsys):
    code, _, err = run(
        ["--file", str(dataset), "--tag", "noisy-room"],
        FakeListener(),
        tmp_path,
        capsys,
        audio_dir,
    )

    assert code == 1
    assert "No case matches" in err


@pytest.mark.parametrize("gap", ["-1", "61"])
def test_a_gap_out_of_range_is_refused(dataset, audio_dir, tmp_path, capsys, gap):
    code, _, err = run(
        ["--file", str(dataset), "--gap", gap],
        FakeListener(),
        tmp_path,
        capsys,
        audio_dir,
    )

    assert code == 1
    assert "--gap must be between" in err


def test_a_bad_dataset_names_its_problems(tmp_path, audio_dir, capsys):
    bad = tmp_path / "bad.jsonl"
    bad.write_text(json.dumps({**case_dict(), "surprise": 1}) + "\n", encoding="utf-8")
    fake = FakeListener()

    code, _, err = run(["--file", str(bad)], fake, tmp_path, capsys, audio_dir)

    assert code == 1
    assert "The dataset has problems" in err
    assert "surprise" in err
    assert fake.calls == []


def test_a_file_of_another_area_is_refused(tmp_path, audio_dir, capsys):
    other = tmp_path / "other.jsonl"
    other.write_text(
        json.dumps(
            {
                "id": "ret-001",
                "area": "retrieval",
                "tags": ["technical", "clear"],
                "split": "dev",
                "input": {
                    "query": "dynamic programming",
                    "collection": "interview_knowledge",
                },
                "expected": {"relevant_keywords": ["dynamic programming"]},
                "notes": "A core topic that the guide covers.",
                "source": "hand-written",
                "added": "2026-11-23",
            }
        )
        + "\n",
        encoding="utf-8",
    )

    code, _, err = run(
        ["--file", str(other)], FakeListener(), tmp_path, capsys, audio_dir
    )

    assert code == 1
    assert "another area" in err


def test_voice_is_a_registered_dataset(tmp_path, monkeypatch, audio_dir, capsys):
    """With no --file the runner reads the shipped answers file, so the area must exist."""
    assert cases_module.DATASETS["voice"] == ("voice", "answers")
    folder = tmp_path / "datasets" / "voice"
    folder.mkdir(parents=True)
    (folder / "answers.v1.jsonl").write_text(
        json.dumps(case_dict("vce-001")) + "\n", encoding="utf-8"
    )
    monkeypatch.setattr(cases_module, "DATASETS_DIR", tmp_path / "datasets")
    make_audio(audio_dir, case("vce-001"))

    code, out, _ = run(["--gap", "0"], FakeListener(), tmp_path, capsys, audio_dir)

    assert code == 0
    assert "answers.v1.jsonl, 1 of 1 cases" in out


def test_the_latest_version_of_the_dataset_is_the_one_run(
    tmp_path, monkeypatch, audio_dir, capsys
):
    folder = tmp_path / "datasets" / "voice"
    folder.mkdir(parents=True)
    rows = [case_dict("vce-001"), case_dict("vce-002")]
    (folder / "answers.v2.jsonl").write_text(
        "\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8"
    )
    monkeypatch.setattr(cases_module, "DATASETS_DIR", tmp_path / "datasets")
    make_audio(audio_dir, case("vce-001"), case("vce-002"))
    fake = FakeListener()

    code, out, _ = run(["--gap", "0"], fake, tmp_path, capsys, audio_dir)

    assert code == 0
    assert "answers.v2.jsonl, 2 of 2 cases" in out
    assert len(fake.calls) == 2


def test_a_dry_run_calls_nothing_and_needs_no_key(dataset, audio_dir, tmp_path, capsys):
    def never():
        raise AssertionError("a dry run must not start a listener")

    code, out, err = run(
        ["--file", str(dataset), "--dry-run"], never, tmp_path, capsys, audio_dir
    )

    assert code == 0
    assert err == ""
    assert "3 of 3 recording(s) found" in out
    assert "Dry run: nothing was sent to Groq." in out


def test_a_dry_run_names_the_recordings_that_are_missing(
    dataset, audio_dir, tmp_path, capsys
):
    (audio_dir / "vce-002.m4a").unlink()

    code, out, _ = run(
        ["--file", str(dataset), "--dry-run", "--verbose"],
        lambda: None,
        tmp_path,
        capsys,
        audio_dir,
    )

    assert code == 0
    assert "2 of 3 recording(s) found" in out
    assert "Missing (1):" in out
    assert "  vce-002  vce-002.m4a" in out


def test_a_listener_that_cannot_start_ends_the_run_with_2(
    dataset, audio_dir, tmp_path, capsys
):
    def broken():
        raise RuntimeError("GROQ_API_KEY is not set (put it in backend/.env)")

    code, out, err = run(["--file", str(dataset)], broken, tmp_path, capsys, audio_dir)

    assert code == 2
    assert "Cannot start the run: GROQ_API_KEY is not set" in err
    assert "Voice golden set" in out


def test_recordings_that_are_missing_end_the_run_with_2_and_are_listed(
    dataset, audio_dir, tmp_path, capsys
):
    (audio_dir / "vce-002.m4a").unlink()

    code, out, _ = run(
        ["--file", str(dataset), "--gap", "0"],
        FakeListener(),
        tmp_path,
        capsys,
        audio_dir,
    )

    assert code == 2
    assert "1 case(s) could not run" in out
    assert "vce-002: audio file not found" in out
    assert "Every case that ran passed" in out or "did not pass" in out


def test_a_stop_is_reported_and_the_listener_is_still_closed(
    dataset, audio_dir, tmp_path, capsys
):
    fake = FakeListener({"vce-002": StopRun("rate limited by Groq")})

    code, out, _ = run(
        ["--file", str(dataset), "--gap", "0"], fake, tmp_path, capsys, audio_dir
    )

    assert code == 2
    assert "The run was stopped: rate limited by Groq" in out
    assert "vce-003: not run" in out
    assert fake.closed == 1


def test_nothing_that_ran_means_no_tables(dataset, audio_dir, tmp_path, capsys):
    fake = FakeListener(
        {
            c: VoiceObservation(ERROR, error="unavailable")
            for c in ("vce-001", "vce-002", "vce-003")
        }
    )

    code, out, _ = run(
        ["--file", str(dataset), "--gap", "0"], fake, tmp_path, capsys, audio_dir
    )

    assert code == 2
    assert "WER mean" not in out
    assert "3 case(s) could not run" in out


def test_save_writes_the_run_with_everything_a_comparison_needs(
    dataset, audio_dir, tmp_path, capsys
):
    fake = FakeListener({"vce-003": REFUSED})

    code, out, _ = run(
        ["--file", str(dataset), "--save", "--gap", "0", "--split", "dev"],
        fake,
        tmp_path,
        capsys,
        audio_dir,
    )

    saved = tmp_path / "results" / "voice_v1_20261218T090000Z.json"
    record = json.loads(saved.read_text(encoding="utf-8"))
    assert code == 0
    assert f"Saved: {saved}" in out
    assert record["area"] == "voice"
    assert record["dataset"] == "answers.v1.jsonl"
    assert record["version"] == 1
    assert record["run_at"] == "2026-12-18T09:00:00+00:00"
    assert record["filters"] == {"split": "dev", "tags": [], "cases": []}
    assert record["settings"]["model"] == "whisper-large-v3-turbo"
    assert record["gap_seconds"] == 0
    assert set(record["report"]) >= {"all", "split=dev", "tag=silence", "tag=technical"}
    assert record["report"]["all"]["cases"] == 2
    by_id = {c["id"]: c for c in record["cases"]}
    assert by_id["vce-001"]["transcript"] == SCRIPT
    assert by_id["vce-001"]["wer"] == 0.0
    assert by_id["vce-003"]["outcome"] == "no_speech"
    assert record["not_run"] == []


def test_the_saved_record_lists_the_cases_that_did_not_run(
    dataset, audio_dir, tmp_path, capsys
):
    (audio_dir / "vce-002.m4a").unlink()

    run(
        ["--file", str(dataset), "--save", "--gap", "0"],
        FakeListener(),
        tmp_path,
        capsys,
        audio_dir,
    )

    record = json.loads(
        next((tmp_path / "results").glob("voice_*.json")).read_text(encoding="utf-8")
    )
    assert [n["id"] for n in record["not_run"]] == ["vce-002"]
    assert "vce-002" not in {c["id"] for c in record["cases"]}


def test_a_file_without_a_version_in_its_name_is_saved_as_version_0(
    tmp_path, audio_dir, capsys
):
    draft = tmp_path / "draft.jsonl"
    draft.write_text(json.dumps(case_dict()) + "\n", encoding="utf-8")
    make_audio(audio_dir, case())

    run(
        ["--file", str(draft), "--save", "--gap", "0"],
        FakeListener(),
        tmp_path,
        capsys,
        audio_dir,
    )

    assert (tmp_path / "results" / "voice_v0_20261218T090000Z.json").is_file()


def test_a_run_is_compared_with_a_saved_one(dataset, audio_dir, tmp_path, capsys):
    run(
        ["--file", str(dataset), "--save", "--gap", "0"],
        FakeListener(),
        tmp_path,
        capsys,
        audio_dir,
    )
    baseline = next((tmp_path / "results").glob("voice_*.json"))
    worse = FakeListener({"vce-001": said(SCRIPT.replace("rolled ", ""))})

    code, out, _ = run(
        ["--file", str(dataset), "--gap", "0", "--compare", str(baseline)],
        worse,
        tmp_path,
        capsys,
        audio_dir,
    )

    assert code == 0
    assert "Compared with the run of 2026-12-18T09:00:00+00:00" in out
    assert "wer_mean" in out


def test_a_baseline_that_is_not_there_is_refused(dataset, audio_dir, tmp_path, capsys):
    fake = FakeListener()

    code, _, err = run(
        ["--file", str(dataset), "--compare", "nothing.json"],
        fake,
        tmp_path,
        capsys,
        audio_dir,
    )

    assert code == 1
    assert "no such file" in err
    assert fake.calls == []


def test_a_baseline_of_another_area_is_refused(dataset, audio_dir, tmp_path, capsys):
    other = tmp_path / "ret.json"
    other.write_text(
        json.dumps({"area": "retrieval", "report": {}, "cases": []}), encoding="utf-8"
    )

    code, _, err = run(
        ["--file", str(dataset), "--compare", str(other)],
        FakeListener(),
        tmp_path,
        capsys,
        audio_dir,
    )

    assert code == 1
    assert "is a retrieval run, not voice" in err


def test_the_audio_folder_is_the_one_given(dataset, tmp_path, capsys):
    elsewhere = tmp_path / "elsewhere"
    make_audio(elsewhere, case("vce-001"), case("vce-002"), silence_case("vce-003"))
    fake = FakeListener()

    code, _, _ = run(
        ["--file", str(dataset), "--gap", "0"], fake, tmp_path, capsys, elsewhere
    )

    assert code == 0
    assert len(fake.calls) == 3


def test_the_default_audio_folder_is_kept_out_of_the_repository_listing():
    assert rv.AUDIO_DIR.parts[-3:] == ("data", "eval", "audio")


# ── the real listener, with a stand-in for the speech service ──


def transcript(text=SCRIPT, **more):
    words = tuple(
        Word(w, i * 0.5, i * 0.5 + 0.4) for i, w in enumerate(text.lower().split())
    )
    return ss.Transcript(
        text=text, audio_seconds=9.0, latency_s=0.31, segments=1, words=words, **more
    )


@pytest.fixture
def service(monkeypatch):
    """`SpeechService.transcribe` replaced; `answer` is what it gives or raises."""
    monkeypatch.setenv("GROQ_API_KEY", "test-key-not-real")
    monkeypatch.delenv("VOICE_STT_MODEL", raising=False)
    monkeypatch.delenv("VOICE_STT_PROMPT", raising=False)
    monkeypatch.delenv("VOICE_STT_WORD_TIMESTAMPS", raising=False)
    state = {"answer": transcript(), "calls": []}

    async def transcribe(self, audio, content_type, *, declared_seconds=None):
        state["calls"].append((audio, content_type, declared_seconds))
        if isinstance(state["answer"], BaseException):
            raise state["answer"]
        return state["answer"]

    monkeypatch.setattr(ss.SpeechService, "transcribe", transcribe)
    return state


def test_without_a_key_there_is_no_listener(monkeypatch):
    monkeypatch.setenv("GROQ_API_KEY", " ")

    with pytest.raises(RuntimeError, match="GROQ_API_KEY is not set"):
        build_listener()


def test_the_listener_reports_the_settings_it_uses(service):
    _, settings, close = build_listener()
    try:
        assert settings["model"] == ss.DEFAULT_MODEL
        assert settings["language"] == "en"
        assert settings["word_timestamps"] is True
        assert settings["prompt_set"] is False
        assert settings["long_pause_seconds"] == 1.5
        assert settings["min_words_for_pace"] == 10
        assert settings["filler_avg_logprob"] == ss.FILLER_AVG_LOGPROB
        assert "test-key" not in json.dumps(settings)
    finally:
        close()


def test_a_transcript_becomes_text_with_delivery_numbers(service):
    listen, _, close = build_listener()
    try:
        heard = listen(case(), b"bytes", "audio/mp4")
    finally:
        close()

    assert heard.outcome == TEXT
    assert heard.text == SCRIPT
    assert heard.audio_seconds == 9.0
    assert heard.latency_s == 0.31
    assert heard.delivery.words == 14
    assert heard.delivery.speaking_seconds == pytest.approx(6.9)
    assert service["calls"] == [(b"bytes", "audio/mp4", None)]


def test_no_speech_becomes_a_refusal_with_the_audio_length(service):
    service["answer"] = ss.NoSpeechDetected(
        "No speech.", detail="silent segments", audio_seconds=11.0
    )
    listen, _, close = build_listener()
    try:
        heard = listen(case(), b"bytes", "audio/wav")
    finally:
        close()

    assert heard.outcome == NO_SPEECH
    assert heard.audio_seconds == 11.0
    assert heard.latency_s is not None and heard.latency_s >= 0


def test_a_rate_limit_stops_the_run_and_says_how_long_to_wait(service):
    service["answer"] = ss.SpeechRateLimited("Busy.", retry_after=42.0)
    listen, _, close = build_listener()
    try:
        with pytest.raises(StopRun, match="rate limited by Groq, Groq says wait 42 s"):
            listen(case(), b"bytes", "audio/mp4")
    finally:
        close()


def test_a_rate_limit_without_a_wait_stops_the_run_too(service):
    service["answer"] = ss.SpeechRateLimited("Busy.")
    listen, _, close = build_listener()
    try:
        with pytest.raises(StopRun) as caught:
            listen(case(), b"bytes", "audio/mp4")
    finally:
        close()

    assert str(caught.value) == "rate limited by Groq"


def test_a_rejected_key_stops_the_run(service):
    service["answer"] = ss.SpeechNotConfigured(
        "Voice is not set up.", detail="HTTP 401"
    )
    listen, _, close = build_listener()
    try:
        with pytest.raises(StopRun, match="HTTP 401"):
            listen(case(), b"bytes", "audio/mp4")
    finally:
        close()


@pytest.mark.parametrize(
    ("error", "shown"),
    [
        (ss.SpeechUnavailable("Down.", detail="timed out"), "unavailable: timed out"),
        (
            ss.SpeechAudioRejected("Bad audio.", detail="too large"),
            "audio_rejected: too large",
        ),
        (ss.SpeechAudioRejected("Bad audio."), "audio_rejected: Bad audio."),
    ],
)
def test_other_speech_errors_cost_one_case_and_the_run_goes_on(service, error, shown):
    service["answer"] = error
    listen, _, close = build_listener()
    try:
        heard = listen(case(), b"bytes", "audio/mp4")
    finally:
        close()

    assert heard.outcome == ERROR
    assert heard.error == shown


def test_the_listener_can_hear_several_recordings_in_a_row(service):
    listen, _, close = build_listener()
    try:
        first = listen(case(), b"one", "audio/mp4")
        second = listen(case(), b"two", "audio/mp4")
    finally:
        close()

    assert first.outcome == second.outcome == TEXT
    assert [call[0] for call in service["calls"]] == [b"one", b"two"]


# ── starting for real ────────────────────────────────────────


def test_without_a_given_listener_the_environment_is_read_and_the_real_one_is_built(
    dataset, audio_dir, tmp_path, capsys, monkeypatch
):
    steps: list[str] = []
    fake = FakeListener()
    monkeypatch.setattr(rv, "_prepare_environment", lambda: steps.append("env"))
    monkeypatch.setattr(rv, "build_listener", lambda: steps.append("build") or fake())

    code, _, _ = run(
        ["--file", str(dataset), "--gap", "0", "--case", "vce-001"],
        None,
        tmp_path,
        capsys,
        audio_dir,
    )

    assert code == 0
    assert steps == ["env", "build"]
    assert [c[0] for c in fake.calls] == ["vce-001"]


def test_the_environment_file_is_read_with_dotenv(monkeypatch):
    import dotenv

    called: list[bool] = []
    monkeypatch.setattr(dotenv, "load_dotenv", lambda: called.append(True) or True)

    rv._prepare_environment()

    assert called == [True]


def test_a_missing_dotenv_package_is_not_an_error(monkeypatch):
    import builtins

    real_import = builtins.__import__

    def refuse(name, *args, **kwargs):
        if name == "dotenv":
            raise ImportError("no dotenv")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", refuse)

    rv._prepare_environment()  # must not raise


def test_the_settings_follow_the_environment_the_app_would_use(service, monkeypatch):
    monkeypatch.setenv("VOICE_STT_MODEL", "whisper-large-v3")
    monkeypatch.setenv("VOICE_STT_PROMPT", "Interview about software.")
    monkeypatch.setenv("VOICE_STT_WORD_TIMESTAMPS", "false")

    _, settings, close = build_listener()
    close()

    assert settings["model"] == "whisper-large-v3"
    assert settings["prompt_set"] is True
    assert settings["word_timestamps"] is False


def test_the_longest_gap_allowed_is_accepted(dataset, audio_dir, tmp_path, capsys):
    waits: list[float] = []
    code = main(
        ["--file", str(dataset), "--gap", "60", "--audio-dir", str(audio_dir)],
        listener_factory=FakeListener(),
        now=lambda: NOW,
        results_dir=tmp_path / "results",
        sleep=waits.append,
    )

    assert code == 0
    assert waits == [60.0, 60.0]


def test_the_gap_that_was_used_is_saved_with_the_run(
    dataset, audio_dir, tmp_path, capsys
):
    run(
        ["--file", str(dataset), "--save", "--gap", "1.5"],
        FakeListener(),
        tmp_path,
        capsys,
        audio_dir,
    )

    record = json.loads(
        next((tmp_path / "results").glob("voice_*.json")).read_text(encoding="utf-8")
    )
    assert record["gap_seconds"] == 1.5


def test_the_plan_gives_the_size_of_the_recordings(audio_dir):
    c = case()
    audio_dir.mkdir(parents=True)
    (audio_dir / c.input.audio).write_bytes(b"x" * 2_500_000)

    assert "(2.5 MB)" in plan_text([c], audio_dir, 0, listing=False)


def _current_loop():
    try:
        return asyncio.get_event_loop_policy().get_event_loop()
    except RuntimeError:
        return None


def test_the_listener_leaves_the_threads_current_event_loop_alone(service):
    """A closed `asyncio.Runner` clears the current loop, and every async test that
    runs later in the same process then fails with "no current event loop"."""
    before = _current_loop()
    mine = asyncio.new_event_loop()
    asyncio.set_event_loop(mine)
    try:
        listen, _, close = build_listener()
        listen(case(), b"bytes", "audio/mp4")
        close()

        assert _current_loop() is mine
        assert not mine.is_closed()
    finally:
        asyncio.set_event_loop(before)
        mine.close()


def test_the_listener_does_not_create_a_current_loop_either(service):
    before = _current_loop()
    asyncio.set_event_loop(None)
    try:
        listen, _, close = build_listener()
        listen(case(), b"bytes", "audio/mp4")
        close()

        assert _current_loop() is None
    finally:
        asyncio.set_event_loop(before)
