# Voice golden set

**This set tells us whether speech to text got worse:** does a real recording still come back as the right words, with its fillers, pauses and pace found, and is a recording of silence still refused?

Part of Phase 8, task 16. Related: `docs/architecture/voice.md` (open items 4, 9, 35, 36 and 42), `backend/evals/cases.py` (the case format), `backend/evals/metrics.py` (the scoring), `backend/evals/run_voice.py` (the runner).

## Files

| File | What it is |
|---|---|
| `answers.v1.jsonl` | The cases, one JSON object per line: the script to read and what a person did while reading it. Never edited once published. |
| `answers.v1.baseline.json` | The scores of the first reviewed run. Not added yet (see "Baseline and tolerance"). |
| `README.md` | This file. |
| `data/eval/audio/` | The recordings, one `vce-NNN.m4a` per case. **Not in git** (see "Privacy"). |
| `data/eval/voice_recording_sheet.xlsx` | A working sheet for the person recording: the script, how to say it, and where to write what really happened. **Not in git** (spreadsheets are ignored); it is a copy made from `answers.v1.jsonl`. |

## A case

```json
{"id": "vce-006", "area": "voice", "tags": ["technical", "fillers", "fairness"],
 "split": "dev",
 "input": {"audio": "vce-006.m4a", "script": "When a service starts failing in production, ..."},
 "expected": {"fillers_said": {"um": 3, "uh": 2}},
 "notes": "why this case exists", "source": "model-draft", "added": "2026-12-18",
 "pair_with": "vce-005"}
```

- `input.audio` is the file name of the recording (no folder; the runner looks in `data/eval/audio/`). `input.script` is what was read aloud. A recording of silence has an empty script.
- `expected` is **what the person did**, not a pass mark. No limit is written in the file: limits come from what the system actually does.
  - `no_speech: true`: nothing was said (silence, room noise, a cough). The app must refuse it.
  - `fillers_said`: the fillers really said, by name and count. Hesitation sounds (um, uh, er, ah, hmm) are not in the script. The words and phrases (`basically`, `literally`, `you know`, `i mean`) are in the script.
  - `long_pauses`: silent gaps of two seconds or more left on purpose. `0` is a real label: pauses of about a second that must **not** be counted (the app counts 1.5 seconds and more).
  - `speech_seconds`: from the start of the first word to the end of the last one, to the nearest second. It is measured after recording, so a draft has none, and a case without it is not scored for pace.
- `pair_with` links a fairness pair. Two pairs read the **same script** normally and quietly (`vce-001`/`vce-002`, `vce-003`/`vce-004`); two pairs differ only in filler sounds and words (`vce-005`/`vce-006`, `vce-007`/`vce-008`). Their scores should match. Pairs are in the same split.
- Every script is invented. No real people, no real companies' text, no numbers written as digits (Whisper writes digits for numbers, which would count as a mistake that is not one).

## The 26 cases

| Slice | Cases | Why |
|---|---|---|
| Normal speech, technical and non-technical | 001, 003, 005, 007 | The baseline: the numbers every other case is read against. |
| Quiet voice | 002, 004, 017 | A soft voice must not be refused or read much worse. |
| Fillers | 006, 008 | How many um and uh Whisper leaves out (open item 36), and the filler words and phrases. |
| Long pauses | 009, 010, 011 | Two pauses, one pause, and two one-second pauses that must not count (open item 35). |
| Fast, slow | 012, 013 | Pace at both ends, and the 120 to 160 words a minute guide (open item 42). |
| Noisy room | 014, 015, 021 | Steady background noise, with speech and without. |
| Short answers | 016, 017, 018, 019 | Valid answers of a few words, the likeliest to be refused wrongly (open item 9). `019` is the single word "Thank you." that Whisper also invents for silence. |
| Silence | 020, 021, 022 | A quiet room, noise, and a cough with no words. Whisper has answered "you" and "Thank you." to near silence in real runs (`020` is that bug). |
| Vocabulary | 023, 024 | Product names and business acronyms. |
| Messy, long | 025 | A restart and a self-correction, about forty seconds. |
| Regression | 020, 026 | `026` starts with "Thank you for asking", which is on the app's list of silent-audio guesses. A real answer that begins this way must be kept. |

About ten minutes of speaking in all. 26 recordings use 26 Whisper requests, far below the free plan's limits (the runner waits 3.5 seconds between calls).

## What is measured

| Metric | Meaning |
|---|---|
| ok | The recording was handled as it should be: speech was accepted (and got word times), silence was refused. |
| wrongly refused / wrongly accepted | Speech that was refused as "no speech", and silence that came back as an answer. Both are failures. |
| WER | Word error rate against the script: how many words were wrong, missing or extra, divided by the words in the script. Sound fillers are not counted as errors. 0 is perfect. |
| filler recall / precision | Of the fillers said, how many the app found; of the fillers the app found, how many were really said. Recall is expected to be below 1 (open item 36). |
| pause error | Long pauses found minus long pauses left on purpose. |
| pace error | The app's words-a-minute against the pace worked out from the label; negative when the app shows less. Only for cases with `speech_seconds`. |
| s per s of audio | How long the call took for each second of audio. |

Every report is given for all cases, each split and each tag, so a weak slice (a quiet voice, a noisy room, a non-technical answer) cannot hide in the overall number.

## Splits

Each case is `dev` or `test` (7 of 26 are `test`). **Tune on `dev`.** Look at `test` only to confirm a change, so it stays a fair check. The split is written in the file and never changes.

## Privacy

- The scripts are invented. The recordings are the voice of the person who reads them, which is personal data, so **audio is never committed** (`data/eval/audio/` is in `.gitignore`) and **never uploaded**: `python -m evals.langsmith_upload` sends the script text, the numbers and the audio file's name only.
- A saved run (`--save`) holds the transcripts, and goes to `data/eval/results/`, which is also ignored.
- Never record a real candidate or anyone who has not agreed. Never add a real person's answer to this set.
- No secrets in cases.

## Recording the cases

The recording sheet lists, for each case, the script to read, how to say it, and boxes for what really happened. In short:

1. Use Voice Memos or QuickTime on a Mac and export each recording as `.m4a`, named by the case id (`vce-001.m4a`). Put the files in `data/eval/audio/`.
2. Read the script as written. If you stumble, record again. Whatever you do say is the label: if you said "um" four times instead of three, write four on the sheet.
3. For the cases marked "time it", open the file, note when the first word starts and when the last word ends, and write both on the sheet. The sheet works out `speech_seconds`.
4. Check with `python -m evals.run_voice --dry-run`. It lists the recordings it found and the ones still missing, and sends nothing.

These recordings test Whisper and our own measuring, not the browser's recording formats. That is the cross-browser check (task 15, open item 61).

## Running it

This runs against the real Groq Whisper (nothing is faked) and costs a little of the free plan. It is not part of `pytest tests/unit`.

From `backend/`, with `GROQ_API_KEY` in `backend/.env`:

```
python -m evals.run_voice --dry-run                # the plan: which recordings exist
python -m evals.run_voice                          # all cases
python -m evals.run_voice --split dev              # the cases to tune on
python -m evals.run_voice --split test             # only to confirm a change
python -m evals.run_voice --tag quiet-voice        # one slice
python -m evals.run_voice --case vce-004           # one case
python -m evals.run_voice --verbose                # one line per case
python -m evals.run_voice --save                   # also write the scores to a file
python -m evals.run_voice --compare answers.v1.baseline.json
```

The runner never retries. A 429 or a rejected key stops the run, and the cases it did not reach are listed as not run.

## Baseline and tolerance

Not run yet. The steps (from the golden-set rules):

1. Record the cases, then run the whole set on the current system. That is the baseline.
2. Read every case that disagrees with its label. For each one decide: is the **label wrong** or is the **system wrong**? Fix the label (and write it in the changelog), or leave it and record it under known weaknesses.
3. Check the labels against the recordings, change each `source` to `reviewed-draft`, run `python -m evals.cases --area voice --require-reviewed`, then freeze `v1` and save the baseline file next to it.
4. Agree a tolerance, for example "no metric drops more than N points against the baseline". The number comes from what the system actually does. It is not set before the first run.

The limits in the app (`SILENT_NO_SPEECH_PROB`, `SILENT_AVG_LOGPROB`, `FILLER_*`, the 10 words and 5 seconds for a pace, 400 words a minute, 1.5 seconds for a long pause, the pace guide sentence) are changed only after the baseline, from the `dev` results, and confirmed once on `test`.

## Known weaknesses

None yet.

## Rules for changing this set

- Never edit a published version. A change is a new file `answers.v2.jsonl` with a line in the changelog below. Until the baseline is saved and `v1` is frozen, the labels are drafts and may be corrected against the recordings.
- Never change an expected value just to turn a run green. If a label was wrong, write why in the changelog.
- Ids are never reused. A new recording of an old case keeps its id and file name.
- Cases that no longer test anything real are removed or revised in a new version, and the changelog says so.
- Add a case for every bug and every surprising failure, with the tag `regression`.
- Re-run after any change to the speech model, the Whisper prompt, the silence and filler limits, or the delivery measuring, and compare with the baseline.

## Changelog

| Version | Date | Change |
|---|---|---|
| v1 | 2026-12-18 | First set: 26 cases (19 dev, 7 test). All `model-draft`: the scripts are written, the labels describe what the reader is asked to do, and a person checks each one against the recording before the baseline is frozen. |