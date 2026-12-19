"""Run the voice golden set: real recordings through the real speech to text code.

From backend/, with GROQ_API_KEY in backend/.env or in the environment:

    python -m evals.run_voice --dry-run                  # the plan; no call, no key needed
    python -m evals.run_voice                            # every case
    python -m evals.run_voice --split dev                # the cases to tune on
    python -m evals.run_voice --split test               # only to confirm a change
    python -m evals.run_voice --tag quiet-voice          # one slice (repeat --tag to add)
    python -m evals.run_voice --case vce-004             # one case (repeat --case to add)
    python -m evals.run_voice --verbose                  # one line per case
    python -m evals.run_voice --save                     # also write the run to a file
    python -m evals.run_voice --compare voice.v1.baseline.json
    python -m evals.run_voice --file my_draft.jsonl      # a file that is not a published set

Each recording is read from `data/eval/audio/` (git-ignored: it is a voice, and it is
large; `--audio-dir` names another folder) and sent through `SpeechService.transcribe`,
the call the app makes, so the checks for silence and the word times are the app's own.
The word times then go through `delivery_metrics.measure`, as the app does. Nothing is
stored, and `VoiceService`'s quota guard is not used: this talks to Groq directly, so a
run spends a little of the free plan (one request for each recording, which is far below
the daily limit).

Free-plan safety: calls are spaced `--gap` seconds apart (3.5 by default; the limit for
Whisper is 20 a minute) and there are **no retries**. The first 429 or rejected key
stops the run; the cases that were done are still scored and the rest are listed as not
run. Any other error leaves that one case out and the run goes on.

Cases that do not pass are listed with what came back, so each one can be judged: is the
label wrong, or is the system wrong? A failing case is a finding, not an error, so the
exit code stays 0. The exit code is 1 for a bad dataset or bad options, and 2 when the
run could not start or some case could not be run.

The script text and the transcripts are printed and saved (to `data/eval/results/`, also
git-ignored) because the scripts are invented. Never point this at real candidates.
"""

import argparse
import asyncio
import os
import re
import sys
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from evals.cases import (
    SPLITS,
    DatasetError,
    VoiceCase,
    dataset_path,
    load_dataset,
    read_cases,
    select,
    unreviewed,
)
from evals.metrics import (
    ERROR,
    NO_SPEECH,
    TEXT,
    VoiceObservation,
    VoiceScore,
    VoiceSummary,
    fmt,
    render_table,
    report_voice,
    score_voice,
)
from evals.reporting import (
    RESULTS_DIR,
    ReportError,
    compare_text,
    load_record,
    resolve_record_path,
    save_record,
)

AREA = "voice"
AUDIO_DIR = Path(__file__).resolve().parents[2] / "data" / "eval" / "audio"
DEFAULT_GAP_SECONDS = 3.5  # Whisper on the free plan: 20 requests a minute
MAX_GAP_SECONDS = 60.0
TEXT_WIDTH = 70  # longest piece of a script or transcript shown in a line

# The content type to send for each file extension. Each one must map back to the same
# extension in the speech service (a test checks it), so a file is sent as what it is.
CONTENT_TYPES = {
    "webm": "audio/webm",
    "ogg": "audio/ogg",
    "m4a": "audio/mp4",
    "mp3": "audio/mpeg",
    "wav": "audio/wav",
    "flac": "audio/flac",
}


class StopRun(Exception):
    """The run must not go on (rate limited, no key): do not ask Groq again."""


# What listens to one recording: the case, the audio bytes and their content type.
Listen = Callable[[VoiceCase, bytes, str], VoiceObservation]
# What a listener factory returns: the listener, the settings it uses, how to close it.
Built = tuple[Listen, dict[str, Any], Callable[[], None]]
ListenerFactory = Callable[[], Built]
Progress = Callable[[VoiceCase, VoiceObservation], None]


@dataclass
class RunResult:
    ran: list[tuple[VoiceCase, VoiceObservation, VoiceScore]] = field(
        default_factory=list
    )
    not_run: list[tuple[str, str]] = field(default_factory=list)  # (case id, why)
    stopped: str = ""  # why the run was ended early, if it was

    @property
    def scores(self) -> list[VoiceScore]:
        return [score for _, _, score in self.ran]


def content_type_of(case: VoiceCase) -> str:
    return CONTENT_TYPES[case.input.audio.rsplit(".", 1)[1]]


def run_cases(
    cases: Sequence[VoiceCase],
    listen: Listen,
    *,
    audio_dir: Path,
    gap: float = 0.0,
    sleep: Callable[[float], None] = time.sleep,
    progress: Progress | None = None,
) -> RunResult:
    """Listen to each recording once, in order, and score it.

    A recording that is missing or unreadable, or whose call failed, is not scored and is
    listed in `not_run`. A `StopRun` from the listener ends the run: the case that
    raised it and every later one are listed as not run.
    """
    result = RunResult()
    called = False
    for index, case in enumerate(cases):
        path = audio_dir / case.input.audio
        try:
            audio = path.read_bytes()
        except FileNotFoundError:
            result.not_run.append((case.id, f"audio file not found: {path}"))
            continue
        except OSError as exc:
            result.not_run.append(
                (case.id, f"cannot read {path.name}: {exc.strerror or exc}")
            )
            continue

        if called and gap > 0:
            sleep(gap)
        called = True
        try:
            heard = listen(case, audio, content_type_of(case))
        except StopRun as stop:
            result.stopped = str(stop)
            result.not_run.append((case.id, f"stopped: {stop}"))
            result.not_run.extend(
                (later.id, f"not run: the run stopped at {case.id}")
                for later in cases[index + 1 :]
            )
            break
        except Exception as exc:  # a bug in the listener must not lose the other cases
            heard = VoiceObservation(ERROR, error=f"{type(exc).__name__}: {exc}")
        if progress is not None:
            progress(case, heard)
        if heard.outcome == ERROR:
            result.not_run.append((case.id, heard.error or "unknown error"))
            continue
        result.ran.append((case, heard, score_voice(case, heard)))
    return result


# ── the real listener ────────────────────────────────────────


def build_listener() -> Built:
    """(listen function, settings in use, close function). Needs GROQ_API_KEY.

    The app is imported here, not at the top, so everything above stays light and can be
    tested without the speech service or a network.
    """
    from app.services import delivery_metrics as dm
    from app.services import speech_service as ss

    if not os.getenv("GROQ_API_KEY", "").strip():
        raise RuntimeError("GROQ_API_KEY is not set (put it in backend/.env)")

    service = ss.SpeechService()
    # One private event loop for every call, because the shared HTTP client is tied to
    # the loop it was first used on. It is never made the thread's current loop, and it
    # must not be: `asyncio.Runner` clears the current loop when it closes, which breaks
    # whatever runs next in the same process (pytest-asyncio's session loop, for one).
    loop = asyncio.new_event_loop()
    settings = {
        "model": service.model,
        "language": ss.LANGUAGE,
        "word_timestamps": service.word_timestamps,
        "prompt_set": bool(service.prompt),
        "silent_no_speech_prob": ss.SILENT_NO_SPEECH_PROB,
        "silent_avg_logprob": ss.SILENT_AVG_LOGPROB,
        "filler_no_speech_prob": ss.FILLER_NO_SPEECH_PROB,
        "filler_avg_logprob": ss.FILLER_AVG_LOGPROB,
        "min_words_for_pace": dm.MIN_WORDS_FOR_PACE,
        "min_seconds_for_pace": dm.MIN_SECONDS_FOR_PACE,
        "max_plausible_wpm": dm.MAX_PLAUSIBLE_WPM,
        "long_pause_seconds": dm.LONG_PAUSE_SECONDS,
    }

    def listen(case: VoiceCase, audio: bytes, content_type: str) -> VoiceObservation:
        started = time.perf_counter()
        try:
            transcript = loop.run_until_complete(
                service.transcribe(audio, content_type)
            )
        except ss.NoSpeechDetected as exc:
            return VoiceObservation(
                NO_SPEECH,
                audio_seconds=exc.audio_seconds,
                latency_s=round(time.perf_counter() - started, 3),
            )
        except ss.SpeechRateLimited as exc:
            wait = (
                f", Groq says wait {exc.retry_after:.0f} s" if exc.retry_after else ""
            )
            raise StopRun(f"rate limited by Groq{wait}") from exc
        except ss.SpeechNotConfigured as exc:
            raise StopRun(f"{exc} ({exc.detail or exc.code})") from exc
        except ss.SpeechError as exc:
            return VoiceObservation(ERROR, error=f"{exc.code}: {exc.detail or exc}")
        return VoiceObservation(
            TEXT,
            text=transcript.text,
            delivery=dm.measure(transcript.words),
            audio_seconds=transcript.audio_seconds,
            latency_s=transcript.latency_s,
        )

    def close() -> None:
        try:
            loop.run_until_complete(ss.close_speech_client())
        finally:
            loop.close()

    return listen, settings, close


# ── what gets printed and saved ──────────────────────────────


def _short(text: str, width: int = TEXT_WIDTH) -> str:
    text = " ".join(text.split())
    return text if len(text) <= width else text[: width - 1] + "…"


def _count(part: int, whole: int) -> str | None:
    return f"{part}/{whole}" if whole else None


def format_handling(report: dict[str, VoiceSummary]) -> str:
    """How each group was handled: refused, accepted, and given word times."""
    return render_table(
        ["group", "cases", "ok", "wrongly refused", "silence ok", "no word times"],
        [
            [
                label,
                s.cases,
                _count(s.ok, s.cases - s.errors),
                s.wrongly_refused,
                _count(s.refusal_correct, s.refusal_cases),
                s.no_word_times,
            ]
            for label, s in report.items()
        ],
    )


def format_quality(report: dict[str, VoiceSummary]) -> str:
    """How well the recordings were measured. Errors are the size of the miss."""
    return render_table(
        [
            "group",
            "WER mean",
            "WER max",
            "filler recall",
            "filler precision",
            "pause error",
            "pace error",
            "s per s of audio",
        ],
        [
            [
                label,
                fmt(s.wer_mean),
                fmt(s.wer_max),
                fmt(s.filler_recall),
                fmt(s.filler_precision),
                fmt(s.pause_error_mean),
                fmt(s.pace_error_mean),
                fmt(s.latency_ratio_median),
            ]
            for label, s in report.items()
        ],
    )


def case_line(case: VoiceCase, obs: VoiceObservation, score: VoiceScore) -> str:
    """One line for --verbose."""
    mark = "ok  " if score.ok else "FAIL"
    if obs.outcome == NO_SPEECH:
        return f"{mark} {case.id}  refused as no speech"
    parts = [f"WER {fmt(score.wer)}"]
    if score.fillers_said or score.fillers_found:
        parts.append(
            f"fillers {score.fillers_matched}/{score.fillers_said} found {score.fillers_found}"
        )
    if score.pauses_said is not None:
        parts.append(f"pauses said {score.pauses_said} found {score.pauses_found}")
    if score.pace_said is not None:
        shown = "none" if score.pace_found is None else f"{score.pace_found}"
        parts.append(f"pace said {score.pace_said:.0f} found {shown}")
    return f"{mark} {case.id}  " + ", ".join(parts)


def describe(case: VoiceCase, obs: VoiceObservation, score: VoiceScore) -> str:
    """One case that did not pass, with enough to judge it."""
    head = f"{case.id} [{' '.join(case.tags)}] {score.problem}"
    if obs.outcome == TEXT and score.expect_no_speech:
        return f'{head}\n    got: "{_short(obs.text)}"'
    if obs.outcome == NO_SPEECH:
        return f'{head}\n    script: "{_short(case.input.script)}"'
    return f'{head}\n    script: "{_short(case.input.script)}"\n    heard:  "{_short(obs.text)}"'


def case_record(
    case: VoiceCase, obs: VoiceObservation, score: VoiceScore
) -> dict[str, Any]:
    return {
        "id": case.id,
        "ok": score.ok,
        "tags": list(case.tags),
        "split": case.split,
        "outcome": obs.outcome,
        "problem": score.problem,
        "wer": score.wer,
        "has_word_times": score.has_word_times,
        "fillers_said": score.fillers_said,
        "fillers_found": score.fillers_found,
        "fillers_matched": score.fillers_matched,
        "pauses_said": score.pauses_said,
        "pauses_found": score.pauses_found,
        "pace_said": score.pace_said,
        "pace_found": score.pace_found,
        "audio_seconds": obs.audio_seconds,
        "latency_s": obs.latency_s,
        "latency_ratio": score.latency_ratio,
        "transcript": obs.text,
    }


def build_record(
    result: RunResult,
    *,
    dataset: str,
    version: int,
    filters: dict[str, Any],
    settings: dict[str, Any],
    gap: float,
    now: datetime,
) -> dict[str, Any]:
    report = report_voice(result.scores)
    return {
        "area": AREA,
        "dataset": dataset,
        "version": version,
        "run_at": now.astimezone(timezone.utc).isoformat(timespec="seconds"),
        "filters": filters,
        "settings": settings,
        "gap_seconds": gap,
        "report": {label: summary.as_dict() for label, summary in report.items()},
        "cases": [case_record(c, o, s) for c, o, s in result.ran],
        "not_run": [{"id": i, "reason": why} for i, why in result.not_run],
    }


def plan_text(
    cases: Sequence[VoiceCase], audio_dir: Path, gap: float, *, listing: bool
) -> str:
    """What a run would do: which recordings exist, how many calls, how long it takes."""
    found = [c for c in cases if (audio_dir / c.input.audio).is_file()]
    missing = [c for c in cases if c not in found]
    size = sum((audio_dir / c.input.audio).stat().st_size for c in found)
    seconds = max(0, len(found) - 1) * gap + len(found)
    lines = [
        f"Audio folder: {audio_dir}",
        f"{len(found)} of {len(cases)} recording(s) found ({size / 1_000_000:.1f} MB)",
        f"{len(found)} Whisper request(s), {gap:g} s apart: about {seconds:.0f} s",
    ]
    if listing:
        lines.extend(f"  {c.id}  {c.input.audio}" for c in found)
    if missing:
        lines.append(f"Missing ({len(missing)}):")
        lines.extend(f"  {c.id}  {c.input.audio}" for c in missing)
    return "\n".join(lines)


def settings_text(settings: dict[str, Any]) -> str:
    return (
        f"Model {settings.get('model')}, language {settings.get('language')}, "
        f"word times {'on' if settings.get('word_timestamps') else 'OFF'}, "
        f"prompt {'set' if settings.get('prompt_set') else 'not set'}"
    )


# ── command line ─────────────────────────────────────────────


def _prepare_environment() -> None:
    """Read backend/.env, before the app is imported."""
    try:
        from dotenv import load_dotenv

        load_dotenv()
    except ImportError:
        pass


def _make_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m evals.run_voice",
        description="Run the voice golden set through the real speech to text code.",
    )
    parser.add_argument("--split", choices=SPLITS, help="only this split")
    parser.add_argument(
        "--tag",
        action="append",
        default=[],
        help="only cases with this tag (repeatable)",
    )
    parser.add_argument(
        "--case", action="append", default=[], help="only this case id (repeatable)"
    )
    parser.add_argument("--version", type=int, help="dataset version (default: latest)")
    parser.add_argument(
        "--file", metavar="JSONL", help="a file of voice cases instead of the dataset"
    )
    parser.add_argument(
        "--audio-dir", metavar="DIR", help=f"the recordings (default: {AUDIO_DIR})"
    )
    parser.add_argument(
        "--gap",
        type=float,
        default=DEFAULT_GAP_SECONDS,
        help=f"seconds between calls (default {DEFAULT_GAP_SECONDS:g})",
    )
    parser.add_argument(
        "--dry-run", action="store_true", help="show the plan, call nothing"
    )
    parser.add_argument("--verbose", action="store_true", help="one line per case")
    parser.add_argument("--save", action="store_true", help="write the run to a file")
    parser.add_argument("--compare", metavar="FILE", help="compare with a saved run")
    return parser


def _load(args: argparse.Namespace) -> tuple[Path, list[VoiceCase]]:
    """The cases to choose from, and where they came from. Raises DatasetError."""
    if args.file:
        path = Path(args.file)
        cases = read_cases(path)
        other = [c.id for c in cases if c.area != AREA]
        if other:
            raise DatasetError(
                [f"{path.name}: cases of another area: {', '.join(other)}"]
            )
        return path, [c for c in cases if isinstance(c, VoiceCase)]
    return dataset_path(AREA, args.version), [
        c for c in load_dataset(AREA, args.version) if isinstance(c, VoiceCase)
    ]


def main(
    argv: Sequence[str] | None = None,
    *,
    listener_factory: ListenerFactory | None = None,
    now: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
    results_dir: Path = RESULTS_DIR,
    sleep: Callable[[float], None] = time.sleep,
) -> int:
    args = _make_parser().parse_args(argv)
    if not 0 <= args.gap <= MAX_GAP_SECONDS:
        print(
            f"--gap must be between 0 and {MAX_GAP_SECONDS:g} seconds.", file=sys.stderr
        )
        return 1
    audio_dir = Path(args.audio_dir) if args.audio_dir else AUDIO_DIR

    try:
        path, cases = _load(args)
    except DatasetError as exc:
        print("The dataset has problems:", file=sys.stderr)
        for problem in exc.problems:
            print(f"  {problem}", file=sys.stderr)
        return 1
    unknown = sorted(set(args.case) - {c.id for c in cases})
    if unknown:
        print(f"No such case: {', '.join(unknown)}", file=sys.stderr)
        return 1
    chosen = select(cases, split=args.split, tags=args.tag)
    if args.case:
        chosen = [c for c in chosen if c.id in args.case]
    if not chosen:
        print("No case matches these options.", file=sys.stderr)
        return 1

    baseline = None
    if args.compare:
        try:
            baseline = load_record(
                resolve_record_path(args.compare, path.parent, results_dir)
            )
        except ReportError as exc:
            print(exc, file=sys.stderr)
            return 1
        if baseline["area"] != AREA:
            print(
                f"{args.compare} is a {baseline['area']} run, not {AREA}.",
                file=sys.stderr,
            )
            return 1

    found = re.search(r"\.v(\d+)\.jsonl$", path.name)
    version = int(found.group(1)) if found else 0
    print(f"Voice golden set: {path.name}, {len(chosen)} of {len(cases)} cases")
    drafts = unreviewed(chosen)
    if drafts:
        print(
            f"{len(drafts)} case(s) are model-drafts that a person has not checked yet."
        )

    if args.dry_run:
        print(plan_text(chosen, audio_dir, args.gap, listing=args.verbose))
        print("\nDry run: nothing was sent to Groq.")
        return 0

    if listener_factory is None:
        _prepare_environment()
        listener_factory = build_listener
    try:
        listen, settings, close = listener_factory()
    except Exception as exc:
        print(f"Cannot start the run: {exc}", file=sys.stderr)
        return 2

    print(settings_text(settings))
    print(plan_text(chosen, audio_dir, args.gap, listing=False))
    print()

    def progress(case: VoiceCase, heard: VoiceObservation) -> None:
        what = heard.error if heard.outcome == ERROR else heard.outcome
        print(f"  {case.id}: {what}", flush=True)

    started = now()
    try:
        result = run_cases(
            chosen,
            listen,
            audio_dir=audio_dir,
            gap=args.gap,
            sleep=sleep,
            progress=progress,
        )
    finally:
        close()
    print()

    if result.ran:
        record = build_record(
            result,
            dataset=path.name,
            version=version,
            filters={
                "split": args.split,
                "tags": sorted(args.tag),
                "cases": sorted(args.case),
            },
            settings=settings,
            gap=args.gap,
            now=started,
        )
        report = report_voice(result.scores)
        print(format_handling(report))
        print()
        print(format_quality(report))
        print()

        if args.verbose:
            for case, heard, score in result.ran:
                print(case_line(case, heard, score))
            print()

        failed = [(c, o, s) for c, o, s in result.ran if not s.ok]
        if failed:
            print(
                f"{len(failed)} case(s) did not pass. "
                "Decide for each: label wrong, or system wrong?"
            )
            for case, heard, score in failed:
                print(f"  {describe(case, heard, score)}")
        else:
            print(
                "Every case that ran passed."
                if result.not_run
                else "Every case passed."
            )

        if baseline is not None:
            print()
            print(compare_text(baseline, record))
        if args.save:
            saved = save_record(record, now=started, results_dir=results_dir)
            print(f"\nSaved: {saved}")

    return _report_not_run(result)


def _report_not_run(result: RunResult) -> int:
    if not result.not_run:
        return 0
    if result.stopped:
        print(f"\nThe run was stopped: {result.stopped}")
    print(f"\n{len(result.not_run)} case(s) could not run and are not in the scores:")
    for case_id, why in result.not_run:
        print(f"  {case_id}: {why}")
    return 2


if __name__ == "__main__":
    sys.exit(main())
