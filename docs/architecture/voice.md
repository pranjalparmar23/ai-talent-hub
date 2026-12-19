# Voice interview architecture

**Status:** decided 2026-11-25 (Phase 8, Task 1), numbers measured the same day. Implementation follows in Tasks 2–17 (Tasks 2–13 are done).
**Owner:** Dev Lead. **Related:** Decision D6 (speech stack), risks R3, R4, R11.

This page records how the interview gets a voice, why, and which numbers the choice rests on. Everything runs on the **Groq free tier**; no paid service is used.

## Decisions at a glance

| # | Topic | Decision |
|---|---|---|
| 1 | Interaction | **Click to start, click to stop.** A timer and a maximum length (120 s, `VOICE_MAX_RECORDING_SECONDS`) are shown while recording. No hold-to-talk. Hands-free (the microphone opens after each question and stops on a pause) is an optional switch, off by default (Task 9). |
| 2 | Listening (speech to text) | **Groq Whisper, `whisper-large-v3-turbo`**, called by the backend. The model name is a setting, so a retirement is a one-line change. |
| 3 | Speaking (text to speech) | **Browser `speechSynthesis` by default.** Groq Orpheus is an optional switch, capped by a daily budget, cached, and checked for empty audio (see Measured numbers). |
| 4 | Fallbacks | Typing is always available while listening. If Whisper returns 429 or fails, the candidate sees a short message and keeps typing. If Orpheus returns 429, the browser voice speaks instead. |
| 5 | Flow | Audio goes to the backend, comes back as text, the candidate **can edit it**, then it is sent through the existing `/respond` endpoint. The interview logic does not change. |
| 6 | Storage | **Raw audio is never stored**: not on disk, not in the database, not in logs. It is read from the request, sent to Groq and dropped. |
| 7 | Limits | Per-user **and** organisation-wide daily counters in Redis (the Groq limits belong to the organisation, not to one user). |
| 8 | Language | **English only** for the first release. The screen says so beside the microphone (Task 13); it is not in the consent wording, so it needed no new version. |
| 9 | Streaming | Out of scope (Task 17, WebSocket). Each answer is one upload and one reply. |
| 10 | Consent | **Recording needs the candidate's agreement**, kept on the account and tied to a version of the wording (Task 12). The server refuses `/transcribe` without it; the screen shows "Answer by voice" instead of the microphone until it is given. Reading questions aloud, typing and feedback need none. |

### Why speaking is browser-first

The free plan allows far more listening than speaking. Orpheus is the bottleneck:

| Model | Requests/min | Requests/day | Other limit |
|---|---|---|---|
| `whisper-large-v3-turbo` | 20 | 2,000 | 7,200 audio s/hour, 28,800 audio s/day |
| `canopylabs/orpheus-v1-english` | 10 | 100 | 1,200 tokens/min, 3,600 tokens/day |
| `openai/gpt-oss-120b` (for comparison) | 30 | 1,000 | 8,000 tokens/min, 200,000 tokens/day |

Orpheus also accepts at most **200 characters per request**, so one interview question usually needs two or three requests. Measured on 2026-11-25, **one token is one character**, so the 3,600 tokens a day are about 3,600 characters: roughly 25 questions of the length we tested, for the whole organisation, shared with every test run.

Orpheus also returned **nearly silent audio on 2 of 4 clips in the last run** (see Measured numbers), and a failed clip still uses its tokens and one of the 100 daily requests. Browser speech has no such limit and no such failures, so it is the default. Orpheus is an optional upgrade for demos, and any use of it must check that the audio has sound and fall back to the browser voice when it does not.

Limits were read from the Groq documentation on 2026-11-25 and apply to the organisation. The page heading is ambiguous about "free" versus "developer", so the real values are confirmed from the Groq console, not from this table (see open items).

## Flow

```
Candidate                Frontend                     Backend                       Groq
   | click "answer"         |                            |                            |
   |----------------------->| MediaRecorder starts       |                            |
   | click "stop"           |                            |                            |
   |----------------------->| POST raw audio (body)  --->| check consent + quota      |
   |                        |    .../transcribe          | (Redis, per user + org)    |
   |                        |                            |--- POST audio/transcriptions -->|
   |                        |                            |<-- text -------------------|
   |                        |<-- { text } ---------------| audio dropped here         |
   | edits text (optional)  |                            |                            |
   |----------------------->| POST .../respond (as today)|                            |
   |                        |<-- next question ----------|                            |
   |                        | speak it: browser voice    |                            |
   |                        |   or POST .../speak (Orpheus, cached by text hash)     |
```

## Settings

Quota settings (added in Task 2, all optional, read from the environment; see `backend/.env.example`). Each default is at most 50% of the Groq free-tier limit it protects. A cap of 0 switches that kind of call off.

| Setting | Default | Groq free limit |
|---|---|---|
| `VOICE_ENABLED` | `true` (`false` switches all voice calls off) | — |
| `VOICE_STT_MIN_BILLED_SECONDS` | 10 | Groq bills at least 10 s per request |
| `VOICE_STT_USER_DAILY_REQUESTS` | 30 | — |
| `VOICE_STT_USER_DAILY_SECONDS` | 900 | — |
| `VOICE_STT_ORG_DAILY_REQUESTS` | 600 | 2,000 a day |
| `VOICE_STT_ORG_DAILY_SECONDS` | 10,000 | 28,800 a day |
| `VOICE_STT_ORG_HOURLY_SECONDS` | 3,000 | 7,200 an hour |
| `VOICE_STT_ORG_MINUTE_REQUESTS` | 10 | 20 a minute |
| `VOICE_TTS_USER_DAILY_CHARS` | 600 | — |
| `VOICE_TTS_ORG_DAILY_CHARS` | 1,800 | 3,600 tokens a day (1 token = 1 character) |
| `VOICE_TTS_ORG_DAILY_REQUESTS` | 50 | 100 a day |
| `VOICE_TTS_ORG_MINUTE_CHARS` | 600 | 1,200 tokens a minute |
| `VOICE_TTS_ORG_MINUTE_REQUESTS` | 5 | 10 a minute |

A bad value (not a whole number, or negative) is ignored with a warning and the default stays.

Speech-to-text settings (added in Tasks 3 and 4, optional):

| Setting | Purpose | Default |
|---|---|---|
| `VOICE_STT_MODEL` | Whisper model name (a retirement is a one-line change) | `whisper-large-v3-turbo` |
| `VOICE_MAX_AUDIO_BYTES` | Largest recording accepted before any call is made | 10,485,760 (Groq's free-plan limit is 25 MB) |
| `VOICE_MAX_RECORDING_SECONDS` | Longest answer accepted (Task 4); 0 switches speech to text off | 120 |

`GROQ_API_KEY` is the existing key; the client reads it when a call is made.

Text-to-speech settings (added in Task 5, optional):

| Setting | Purpose | Default |
|---|---|---|
| `VOICE_TTS_PROVIDER` | Who reads questions aloud: `browser` (the browser's own voice) or `orpheus` (the `/speak` endpoint). Anything else is ignored with a warning and means `browser` | `browser` |
| `VOICE_TTS_MODEL` | Orpheus model name | `canopylabs/orpheus-v1-english` |
| `VOICE_TTS_VOICE` | Orpheus voice | `daniel` |
| `VOICE_TTS_CACHE_SECONDS` | How long a made clip is kept for the next request | 259,200 (3 days) |

With `browser`, `/speak` answers `503 tts_off` and the app never calls it. Switching to
`orpheus` also needs the Orpheus terms accepted once in the Groq console (done for this
organisation, 2026-11-25).

## Quota and cost guard (Task 2)

`app/services/voice_quota_service.py` (`VoiceQuotaService`) gives the voice endpoints one place to ask "may I call Groq?". Groq's limits belong to the whole organisation, so one user, or one afternoon of testing, could otherwise use up the day for everybody. Orpheus is the tight one: about 3,600 characters a day.

**How an endpoint uses it** (Task 4 does exactly this in `voice_service.py`; Task 5 does the same for speaking, with the difference described under "Several Groq requests in one reservation" below):

```python
decision = await quota.reserve(STT, user_id, audio_seconds)   # or TTS with the text length
if not decision.allowed:
    raise HTTPException(decision.http_status, decision.message)   # "type instead"
try:
    transcript = await speech.transcribe(audio, content_type, declared_seconds=declared)
except SpeechRateLimited as exc:
    await quota.release(decision.reservation)
    await quota.record_rate_limited(STT, exc.retry_after)
    raise
except NoSpeechDetected as exc:
    # Groq processed the audio, so quota was used: adjust, do not release.
    await quota.adjust(decision.reservation, exc.audio_seconds or declared)
    raise
except SpeechError:
    await quota.release(decision.reservation)     # the call did not use Groq's quota
    raise
await quota.adjust(decision.reservation, transcript.audio_seconds)  # the real length
```

**What is counted.** A reservation adds to every counter at once; if any counter would go over its cap, all of them are rolled back, so a denied call never uses anything.

| Kind | Counters |
|---|---|
| Speech to text | per user per day: requests, audio seconds. Organisation per day: requests, audio seconds. Organisation per hour: audio seconds. Organisation per minute: requests |
| Text to speech | per user per day: characters. Organisation per day: characters, requests. Organisation per minute: characters, requests |

Audio is counted at a 10 s minimum per request. The endpoint reserves the longest recording first and then calls `adjust` with the real length, so a short answer does not use the whole reservation.

**Why a call can be denied.**

| Reason | Meaning | HTTP |
|---|---|---|
| `user_daily` | This user has used today's allowance | 429 |
| `org_daily`, `org_hourly`, `org_minute` | The organisation's allowance is used for that window | 429 |
| `cooldown` | Groq answered 429 and said when to come back | 429 |
| `disabled` | `VOICE_ENABLED=false` | 503 |
| `unavailable` | Redis could not be reached | 503 |

Every denial carries a friendly message that points the candidate to typing, and (except `disabled` and `unavailable`) the seconds until the call could be allowed again.

**Design choices.**

- **Fixed UTC windows, plus a cool-down.** Groq's own windows are rolling (the response headers showed the daily request limit refilling one request every 14.4 minutes), so a fixed window can let through up to twice a cap across a boundary. The caps are at most 50% of Groq's limits for that reason. When Groq still returns 429, `record_rate_limited` blocks that kind of call for the whole organisation for Groq's `retry-after` time (60 s if missing, 1 hour at most).
- **Fail closed.** If Redis is down the call is denied as `unavailable`. Voice is optional and typing always works, so a failure must not spend quota unchecked. The guard never raises for Redis problems.
- **Keys hold no content.** A key is `voice:<kind>:<user or org>:<window>:<time bucket>:<requests or units>`, for example `voice:tts:org:day:20261126:units`. Keys expire a minute after their window ends. Text and audio are never stored.
- **Several Groq requests in one reservation.** Orpheus takes at most 200 characters per request, so one question can be two or three requests. `reserve(kind, user_id, units, requests=n)` counts all `n` against the request counters at once, and `adjust(reservation, units, actual_requests=m)` corrects both numbers when the call ends (for example when the second of three requests failed, `m` is 2). Speech to text always uses the default of one.
- **`remaining(kind, user_id)`** returns how much this user can still use, the lowest of their own and the organisation's room, for the interview screen to show later.
- **Browser speech needs no quota** because it runs on the device.

## Speech-to-text client (Task 3)

`app/services/speech_service.py` (`SpeechService`) turns one recording into text with Groq Whisper. It has no endpoint of its own: `VoiceService` (Task 4) asks the quota guard first and then calls this.

```python
transcript = await SpeechService().transcribe(audio_bytes, "audio/webm;codecs=opus", declared_seconds=31.2)
transcript.text, transcript.audio_seconds, transcript.latency_s
```

**One request, no retries.** The client uses plain `httpx` and not the Groq SDK, which (as far as we know) retries 429s by itself. A retry would spend quota behind the guard's back. A 429 is raised as `SpeechRateLimited` with Groq's `retry-after`, which the endpoint passes to `VoiceQuotaService.record_rate_limited`.

**Checks before any call.** Empty audio, audio over `VOICE_MAX_AUDIO_BYTES` and unsupported content types are refused without calling Groq. The file is sent with an extension that matches the browser's content type, because Groq's documentation does not say whether it detects the format from the name or the content.

| Browser recording | Sent as |
|---|---|
| `audio/webm` (Chrome, Edge, Firefox) | `answer.webm` |
| `audio/ogg` (Firefox) | `answer.ogg` |
| `audio/mp4` (Safari) | `answer.m4a` |
| `audio/wav`, `audio/mpeg`, `audio/flac` | `.wav`, `.mp3`, `.flac` |

A codec suffix such as `;codecs=opus` is removed from the content type. Settings sent to Groq: the model, `language=en`, `temperature=0` and `response_format=verbose_json`.

**Silence and made-up answers.** The first real runs showed Whisper answering "you", "Thank you." or "." for nearly silent audio. `verbose_json` returns per-segment `no_speech_prob` and `avg_logprob`, and the client raises `NoSpeechDetected` (never an answer) when:

- the text has no letters or digits, or
- every segment is clearly silent: `no_speech_prob` above 0.6 **and** `avg_logprob` below -1.0 (Whisper's own rule), or
- the whole answer is a known filler ("you", "thank you", "thanks for watching", "thank you for watching", "bye") and the segment is not confident: `no_speech_prob` of 0.3 or more, or `avg_logprob` of -0.8 or less, or there is no segment information.

A confident "thank you" and filler words inside a real answer are kept.

**Measured on Groq (2026-11-26, `whisper-large-v3-turbo`, the four clips saved in Task 1):**

| Clip | Whisper heard | `no_speech_prob` | `avg_logprob` | Result |
|---|---|---|---|---|
| 1, speech | the full question | 0 | -0.084 | kept |
| 2, speech | the full question | 0 | -0.044 | kept |
| 3, nearly silent | "." | 0 | -1.037 | refused: no words |
| 4, nearly silent | "you" | 0 | -1.478 | refused: filler answer |

- **`no_speech_prob` was 0 for every clip, silent ones included**, so on this model it carries no information, and the "every segment is silent" rule above will not fire. It stays in case another model (for example `whisper-large-v3`) reports it. The usable signal is `avg_logprob`: good speech sits near 0, and the two silent clips at -1.0 and -1.5. The -0.8 threshold of the filler rule falls between them with room on both sides.
- **Four clips are a small sample.** Real microphone answers (Task 6 onwards) may include quiet but valid speech. Watch for good answers being refused (a very short answer such as "yes" or "thank you" at low confidence is the likeliest case), and adjust the constants in `speech_service.py` if so.

**Errors.** Each cause has its own type, a short message that is safe to show (`str(error)`), a `detail` for logs, and the HTTP status the endpoint should use:

| Error | When | Status |
|---|---|---|
| `SpeechAudioRejected` | empty, too large, unsupported or unreadable audio | 400, 413 or 415 |
| `SpeechRateLimited` | Groq 429 (carries `retry_after`) | 429 |
| `NoSpeechDetected` | silence, noise or a made-up filler answer (carries `audio_seconds`) | 422 |
| `SpeechNotConfigured` | no `GROQ_API_KEY`, or Groq rejected it (401, 403) | 503 |
| `SpeechUnavailable` | timeout, network failure, a server error or an unreadable reply | 503 |

Messages and details never contain the API key or the audio, and Groq's own error text appears only in `detail`, with the key removed.

**Audio length for the quota guard.** `Transcript.audio_seconds` is the longer of the end of Groq's last segment and the length the browser declared (ignored when it is not a sensible number; the endpoint caps it at the longest allowed recording). Both are needed: the segments end where the speech ends, so clip 4, a 7.6 s recording, had one segment ending at 0.5 s, while Groq bills the whole recording. On clip 1 and clip 2 the last segment's end matched the real length exactly (7.2 s and 8.08 s). Task 4 reserves the longest recording first and then calls `VoiceQuotaService.adjust` with this value.

**A refused recording still used quota.** When Groq returns text that is then refused as `NoSpeechDetected`, Groq did process the audio. The error carries `audio_seconds`, and the endpoint must **adjust** the reservation with it, not release it (see the example in the quota section).

**Privacy.** Audio stays in memory and is dropped after the call. Only sizes, status codes and timing are logged, never audio, transcripts or the key. The call is not an LLM call and is not traced in LangSmith. One shared connection pool serves all requests and is closed on shutdown with `close_speech_client()`.

## Transcribe endpoint (Task 4)

`POST /api/candidate/interview/{session_id}/transcribe` turns one spoken answer into text. It is the only voice endpoint so far; the full request and response are in `docs/api/api-reference.md`. The route is in `app/api/candidate_routes.py`, the voice logic in `app/services/voice_service.py` (`VoiceService`), which sits between the route, the quota guard and the speech client.

**The request is the audio itself.** The browser sends the recording as the raw request body, with its type (for example `audio/webm;codecs=opus`) as `Content-Type`, and optionally its length in seconds as `X-Audio-Duration`. It is not a multipart upload: as far as we know FastAPI's `UploadFile` writes files over 1 MB to a temporary file on disk, and the decision above is that audio is never written anywhere. The body is read in chunks and refused as soon as it passes `VOICE_MAX_AUDIO_BYTES`; a `Content-Length` over the limit is refused before any of the body is read.

**Order of checks.** Each step happens only if the one before it passed, so a refused call costs nothing:

1. Signed in (401).
2. The interview is the caller's (404, which also covers an unknown or invalid id) and still open (409).
3. The candidate has agreed to being recorded (403 `consent_required`, added in Task 12). This comes before the body is read, so nothing is counted and nothing goes to Groq.
4. The body is not empty (400) and not over the size limit (413).
5. The declared length is not over the longest answer plus 2 s of grace (413 `too_long`).
6. Quota is reserved for the declared length, or for the longest answer when none was declared (429 or 503).
7. Groq Whisper is called, and the reservation is settled:

| Outcome | Quota | Answer |
|---|---|---|
| Text returned | adjusted to the real audio length | 200 |
| No speech detected | adjusted (Groq processed the audio) | 422 `no_speech` |
| Groq 429 | released, and the organisation cool-down starts | 429 `rate_limited` with Groq's wait |
| Any other speech error | released | the error's status |
| Anything unexpected | released | 500 |

**One error shape.** Every failure of this endpoint, including 404 and 409, has `detail = {"code", "message", "retry_after"?}` and, when the wait is known, a `Retry-After` header. The interview screen needs one handler and can show `message` as it is. The messages are short, safe to show, and point to typing. The only exceptions are the standard 401 (a plain-string `detail`) and a server error (500).

**The text is only returned.** It is not saved and not sent to the interviewer. The candidate edits it and sends it through the existing `/respond`, so the interview logic and its history did not change.

**Privacy.** The audio lives in memory for the length of the request. Nothing is written to disk, the database or Redis (the counters hold only numbers), and the logs hold only outcome codes. A test checks that neither the transcript nor the user id appears in the logs.

**Tests.** `tests/unit/services/test_voice_service.py` covers the service on a fake Redis and a fake speech client. `tests/unit/api/test_transcribe_routes.py` goes through the real app (sign-in, ownership, body limits, every error code, the API page, shutdown). Neither uses the network. The first run against real Groq is the manual check below.

**Manual check** (after logging in, with an interview started; replace `$TOKEN` and `$SID`):

```
curl -s -X POST "http://localhost:8000/api/candidate/interview/$SID/transcribe" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: audio/wav" -H "X-Audio-Duration: 8" \
  --data-binary @voice_audio_20261125T123407Z_2.wav
```

A clip with speech returns the text and `remaining`; a nearly silent clip returns 422 `no_speech`. Counters can be read in Redis with `docker exec air-mipp-redis redis-cli --scan --pattern 'voice:stt:*'`.

## Speak endpoint (Task 5)

`POST /api/candidate/interview/{session_id}/speak` reads one interviewer question aloud with Groq Orpheus. It exists for the optional Orpheus mode: the default is the browser's own voice, which needs no endpoint and no quota. The request and response are in `docs/api/api-reference.md`. The pieces:

| File | Job |
|---|---|
| `app/services/wav_audio.py` | Reads Groq's WAV (placeholder length, extra `LIST` chunk), checks the clip for sound, joins clips, writes a correct WAV |
| `app/services/tts_service.py` | Cleans and splits the text, calls Groq once per chunk, checks every clip |
| `app/services/voice_cache.py` | Keeps made clips in Redis |
| `app/services/voice_service.py` (`speak`) | Cache, quota guard, settlement, sharing of one call between identical requests |
| `app/api/candidate_routes.py` | Sign-in, ownership, picks the question from the interview, returns the audio |

**The text never comes from the request.** The body holds only an optional `message_index`. The route reads the interview the caller owns and takes the text of an interviewer message from it, so the endpoint cannot be used to make Orpheus say anything else, and a user cannot fetch or probe another user's questions.

**Order of checks.** A refused call costs nothing:

1. Signed in (401). The interview is the caller's (404) and still open (409).
2. The message is an interviewer question (400 `not_a_question`, 404 `question_not_found`).
3. `VOICE_TTS_PROVIDER` is `orpheus` (503 `tts_off`) and voice is on (503 `disabled`).
4. The text is cleaned and split (400 or 413 `text_rejected`).
5. **Cache.** A hit returns at once: no Groq call, no quota. It is served even when the user's allowance is used up or during a cool-down.
6. **Quota** is reserved for the characters and for one request per chunk (429 or 503, with messages that point to reading the question on the screen).
7. Orpheus is called, one request per chunk, and the reservation is settled:

| Outcome | Quota | Cache | Answer |
|---|---|---|---|
| Clip made | adjusted to what Groq charged | stored | 200 |
| Groq 429 before any chunk was answered | released, and the cool-down starts | — | 429 `rate_limited` |
| Groq 429 after some chunks were answered | kept for those chunks and the failed request, and the cool-down starts | — | 429 `rate_limited` |
| A chunk came back silent | kept: Groq charged it | not stored | 502 `silent_audio` |
| Any other error before a chunk was answered | released | — | the error's status |
| Any other error after some chunks were answered | kept for those chunks and the failed request | — | the error's status |
| Anything unexpected | released | — | 500 |

**Text preparation.** Links become "the link", markup (`*`, backticks, `_`, headings, bullets, tags) is removed, and square brackets are removed because Orpheus may read `[cheerful]` as a direction. A text with no letter or digit is refused. A cleaned question over 600 characters (the organisation's per-minute cap) is refused with 413. The text is split at sentence ends, then clause marks, then spaces, into chunks of at most 200 characters; nothing is dropped. The clips are joined with 0.15 s of silence between them.

**Every clip is checked for sound.** Half of the measured Orpheus clips were nearly silent although their length, header and cost looked normal. A clip passes when at least 20% of its samples are above 1% of full scale. The four clips measured on 2026-11-25 sit at 0.65–0.67 (good) and 0.013–0.014 (silent), so the line has room on both sides, but four clips are a small sample (open items). A silent clip is never returned or cached.

**No retries.** Plain `httpx`, one request per chunk, no retry: a retry would spend the 3,600 daily tokens behind the quota guard's back. A silent clip is also not retried automatically; the candidate sees the question on screen and the browser voice can read it.

**Cache.** Key: `voice:tts:clip:` plus the SHA-256 of the model, the voice and the cleaned text, so no text and no user id is ever in a key, a log line or a counter. A different model or voice is a different clip, and question text that differs only in markup is the same clip. The value is the WAV as base64 text (the app's Redis client decodes every reply as text; about 470 KB for 7 s of speech), kept for `VOICE_TTS_CACHE_SECONDS`. Clips over 3 MiB are not stored. The cache **fails open**: if Redis is unavailable `get` is a miss and `set` does nothing, so speaking still works. The quota guard is the opposite and fails closed. The clip is the same for every user, so one candidate's clip serves everyone who gets the same question.

**One call for identical requests.** If the same question is requested twice at once (a page that asks twice, or two candidates with the same question), the second request waits for the first. The Groq call runs as its own task: a candidate who leaves does not cancel it, so the quota is always settled and a clip that was paid for is cached. The request that waited reports `X-Voice-Cache: hit`.

**One error shape**, as for `/transcribe`: `detail = {"code", "message", "retry_after"?}` and a `Retry-After` header when the wait is known. The browser can read `X-Voice-Cache` and `Retry-After` because `main.py` exposes them through CORS. The shared Groq client for speaking is closed on shutdown with `close_tts_client()`.

**Privacy.** The question text goes to Groq (named in the consent text, Task 12). The audio is not about the candidate: it is the interviewer's question. It is kept in Redis for 3 days without any user id and nothing is written to disk or the database. The logs hold only outcome codes, counts and timing, never the question, the audio or the user id; tests check this.

**Tests.** `test_wav_audio.py`, `test_tts_service.py`, `test_voice_cache.py`, `test_voice_quota_service.py` and `test_voice_service.py` cover each piece with fakes; `tests/unit/api/test_speak_routes.py` goes through the real app (sign-in, ownership, the optional body, headers, every error, CORS, the API page, shutdown). None uses the network or a key.

**Manual check with real Groq** (set `VOICE_TTS_PROVIDER=orpheus` and restart the backend; an interview must be started; replace `$TOKEN` and `$SID`). One question of about 140 characters costs about 140 of the 3,600 daily Orpheus tokens, so run it only once or twice a day:

```
curl -s -D - -X POST "http://localhost:8000/api/candidate/interview/$SID/speak" \
  -H "Authorization: Bearer $TOKEN" -o question.wav     # X-Voice-Cache: miss
curl -s -D - -X POST "http://localhost:8000/api/candidate/interview/$SID/speak" \
  -H "Authorization: Bearer $TOKEN" -o again.wav        # X-Voice-Cache: hit, no tokens used
```

Play `question.wav`; it should be audible and about 7 s long. Counters: `docker exec air-mipp-redis redis-cli --scan --pattern 'voice:tts:*'`.

## Voice recorder (Task 6)

`frontend/src/voice/useVoiceRecorder.ts` records one spoken answer in the browser. It only records: it hands the audio to the caller, who sends it to `/transcribe` (the controls are Task 8). `frontend/src/voice/recorderSupport.ts` holds the parts that need no microphone, so they can be tested without one.

```ts
const rec = useVoiceRecorder({ maxSeconds: 120, minSeconds: 0.5, onRecording })
rec.start()   // asks for the microphone, then records (status: requesting → recording)
rec.stop()    // ends the recording; onRecording is called when the recorder has flushed
rec.cancel()  // throws the recording away; nothing is delivered
// onRecording({ blob, contentType, durationSeconds })
// also: rec.supported, rec.status, rec.elapsedSeconds, rec.maxSeconds, rec.error, rec.clearError()
```

**What the caller gets.** `onRecording` is called once for every kept recording, whether the candidate stopped it or it reached the maximum. `contentType` is the type the recorder really used (for example `audio/webm;codecs=opus`) and goes in the `Content-Type` header of the upload. `durationSeconds` is measured with the clock **at the click**, not when the recorder finishes, is rounded to two decimals, and is never more than the maximum. It goes in the `X-Audio-Duration` header, which the server uses to reserve the right amount of quota.

**Format.** The hook asks for the first of `audio/webm;codecs=opus`, `audio/webm`, `audio/ogg;codecs=opus`, `audio/mp4` that `MediaRecorder.isTypeSupported` accepts: webm in Chrome, Edge and Firefox, mp4 in Safari (as far as we know; to be confirmed in Task 15). If the browser supports none of them it chooses its own format, and the hook refuses it (`unsupported`) unless the server accepts that type (`webm`, `ogg`, `mp4`, `mpeg`, `wav`, `flac`). Some browsers only report the type once the recorder is running, so it is read again after start.

**Length.**

| Rule | Value | Why |
|---|---|---|
| Maximum | 120 s (`maxSeconds`) | The server's default `VOICE_MAX_RECORDING_SECONDS`. The client does not read the server's value yet (open items) |
| Automatic stop | 0.5 s before the maximum | The length is measured by the clock, so a recording stopped exactly at the maximum could be a few milliseconds over what the server allows (the maximum plus 2 s of grace) |
| Minimum | 0.5 s (`minSeconds`) | A shorter recording is a stray click, and a recording uses at least 10 s of the voice allowance. It is not delivered; `error` is `too_short` |
| No audio | `error` is `recorder_failed` | The recorder gave no data |

**Errors.** The hook returns a code and the screen (Task 8) writes the message. Typing always stays available, so none of these blocks the interview.

| `error` | Cause |
|---|---|
| `unsupported` | No `MediaRecorder` or microphone API, a page that is not https or localhost (browsers hide the microphone from other pages), or a recording format the server cannot read |
| `permission_denied` | The candidate or the browser's policy blocked the microphone |
| `no_microphone` | No input device |
| `mic_in_use` | Another app has the microphone, or it could not be started |
| `recorder_failed` | The recorder failed or gave no audio, the device was unplugged while recording, or the recorder did not finish within 3 s of stop |
| `too_short` | The recording was shorter than `minSeconds` |

`error` is cleared by the next `start()`, by `clearError()` and by `cancel()`.

**Microphone safety.** The microphone is released (every track stopped, so the browser's recording light goes off) when the recording ends, is cancelled, fails, and when the screen is left. A permission answer that arrives after `cancel()` or after the screen has gone is released at once and starts nothing. A late report from an old recording cannot disturb a new one. React strict mode, which mounts effects twice in development, is covered by a test.

**Privacy.** The audio is a `Blob` in memory, handed to `onRecording`; the hook keeps no copy. Nothing is written to `localStorage`, `sessionStorage`, IndexedDB or the console (a test checks the console and storage). The hook asks for audio only. It does not ask for consent: the screen does (Task 12, see Privacy and consent), and shows the microphone only after it is given.

**Not in this task.** Voice-activity detection and a volume meter (Task 9), browser speech recognition (not used, see Privacy), sending the recording and showing the controls (Task 8).

**Tests.** `recorderSupport.test.ts` (111 tests, plain Node) and `useVoiceRecorder.test.tsx` (88 tests) use a fake `MediaRecorder`, a fake microphone and fake timers, so no real microphone is involved. Hook tests run in jsdom, chosen per file with a `// @vitest-environment jsdom` comment, so the other tests stay in Node. A file with JSX must be `.tsx`. Run `npm test` in `frontend/`. CI runs it too (Task 14).

**Manual check** (after Task 8 adds the button): allow the microphone, record 5 s, stop, and confirm that the recording light goes off at once. Block the microphone in the browser's site settings and confirm the `permission_denied` message. To see which formats a browser records, run this in its console:

```js
['audio/webm;codecs=opus','audio/webm','audio/ogg;codecs=opus','audio/mp4'].map(t => [t, MediaRecorder.isTypeSupported(t)])
```

## Reading questions aloud (Task 7)

`frontend/src/voice/useSpeech.ts` reads one interviewer question aloud, and `frontend/src/voice/speechSupport.ts` holds the parts that need no speaker, so they can be tested without one. The hook only speaks: when to read, the on/off choice and the Replay button are Task 8. The backend got one small endpoint so that the app knows what the server is set to.

**Voice settings endpoint.** `GET /api/candidate/voice/config` (sign-in needed, in `docs/api/api-reference.md`) returns `{enabled, tts_provider, max_recording_seconds, consent}`: the first three are the same values as `VOICE_ENABLED`, `VOICE_TTS_PROVIDER` and `VOICE_MAX_RECORDING_SECONDS`; `consent` (added in Task 12) is where this candidate stands on being recorded. Before this the browser could not tell whether the server used Orpheus, since the setting lives only on the server. It holds no key and no limit number, and nothing about the user except `consent`. It uses no Redis and no Groq, so it works even when the quota is used up or Redis is down; it does read the candidate's row in the database for `consent`. The screen asks once when it opens (Task 8) and passes `tts_provider` to the hook and `max_recording_seconds` to the recorder (this closes open item 13). **A `max_recording_seconds` of 0 means speech to text is switched off on the server**, so the screen must not show the microphone then.

```ts
const speech = useSpeech({ provider: config.tts_provider })   // 'browser' (default) or 'orpheus'
speech.speak({
  text: question.content,
  key: `${sessionId}:${index}`,                               // names the clip in memory
  fetchClip: (signal) => candidateAPI.speakQuestion(sessionId, index, signal).then((r) => r.data),
})
speech.stop()
// speech.status: 'idle' | 'loading' | 'speaking'      speech.source: 'orpheus' | 'browser' | null
// speech.fellBackFrom, speech.blocked, speech.error, speech.supported
```

**`speak()`** returns a promise that resolves when that speech ends for any reason (finished, stopped, replaced, blocked or failed) and never rejects. Hands-free mode (Task 9) can wait on it before it opens the microphone. The latest `speak()` wins: it stops what was being said and abandons a clip that was still being fetched, so two questions never play over each other. `stop()` and leaving the screen do the same.

**What is read.** The same words as the server says, because the text rules are the same as `tts_service.clean_text` and `split_text`: links become "the link", markup and tags are removed, and underscores and square brackets become spaces. A test table made from the server's own Python output checks that the two stay equal. For the browser voice the text is cut into pieces of at most 160 characters (sentences kept together as far as the limit allows) and spoken one after the other. Chrome stops a long utterance after about 15 seconds (as far as we know; to be confirmed in Task 15), and about 15 characters are spoken a second, so a piece stays well under that. At most 1,500 characters are read; the question stays on the screen in full. A question with nothing to say (only symbols) is not read and costs no request.

**Which browser voice.** The system's default voice if it is English (the person chose it). After that an `en-US` voice beats another English one, and a voice on the device beats a network voice (a network voice needs the internet and is the kind that Chrome cuts off). The macOS novelty voices (Zarvox, Bubbles and the like) are never picked. If no voice is English, the browser chooses for `en-US`. Chrome lists its voices late and tells the page with `voiceschanged`, so the hook asks for them when the screen opens, and a question that comes before they are ready waits for them (1.5 s at most, and only once).

**The Orpheus clip.** Used only when `provider` is `orpheus` and the request has a `fetchClip`. The clip is a WAV `Blob` played through an `Audio` element from an object URL, which is always released (when the clip ends, fails, is stopped or replaced, and when the screen closes). `status` is `loading` until the sound starts. Anything that goes wrong with the clip falls back to the browser voice (decision 4) and `fellBackFrom` says why, until the next `speak()`:

| `fellBackFrom` | Cause |
|---|---|
| The server's code (`user_daily`, `org_minute`, `rate_limited`, `cooldown`, `silent_audio`, `tts_off`, `unavailable`, `not_found`, ...) | `/speak` answered with an error |
| `network`, `unknown` | No answer from the server, or an error that is not an HTTP error |
| `timeout` | The clip did not arrive within 15 s (`clipWaitMs`). Orpheus can take two or three requests for one question. The request is aborted |
| `playback` | An empty clip, an object URL that cannot be made, or a player that cannot play it |
| `unsupported` | This browser cannot play a clip |

If the browser voice fails too, `error` is `speech_failed` (or `unsupported` when this browser cannot speak at all). The question is still on the screen.

**Autoplay.** Browsers refuse sound that does not follow a click. Safari and Chrome can refuse a clip whose `play()` comes after a network wait, and refuse speech on a page that has not been clicked. The hook then sets `blocked` and does **not** fall back, because the browser voice would be refused too. The screen shows a Play button, and calling `speak()` again from its click works: a clip that was already fetched is played from memory, with no new request. `blocked` is cleared by the next `speak()` and by `stop()`.

**Clips in memory.** The last 8 clips (at most 8 MiB together), under the `key` of the request, so replaying a question costs no request. The key must tell interviews apart (the session id and the message position). A clip that fails to play is dropped. A clip whose request was abandoned (replaced or stopped) is not kept; the server's own cache makes the next request cheap. Everything is dropped when the screen closes. Nothing is written to `localStorage`, `sessionStorage` or IndexedDB.

**Watching the browser voice.** Some browsers drop an utterance without any event, which would leave the screen on `speaking` for ever. A piece that does not start within 8 s, or that runs past 0.4 s per character plus 5 s once started, is given up on: the speech is cancelled and `error` is `speech_failed`. The hook keeps a reference to the utterance that is being spoken, because Chrome can drop one that nothing refers to and never report its end. The "canceled" and "interrupted" errors that the browser reports when the app itself stops the speech are not failures.

**Client calls.** `candidateAPI.getVoiceConfig()` and `candidateAPI.speakQuestion(sessionId, messageIndex?, signal?)` in `frontend/src/services/api.ts`. `speakQuestion` asks for a `Blob` and sends only `{message_index}` (or no body for the latest question), never text. Because the response type is a Blob, an error body arrives as a Blob too, so `voiceError(err)` in `frontend/src/shared/errors.ts` reads it and returns `{code, message, status?, retryAfter?}` (the server's code, or `network`, `timeout`, `aborted`, `http_<status>`, `unknown`). It reads `retry_after` from the body, else from the `Retry-After` header, never shows the raw text of a body it could not read, and never throws.

**Privacy.** The question is not secret from the candidate, but nothing is logged or stored: clips are in memory only, and the hook writes nothing to the console or to storage (tests check both).

**Not in this task.** The "Read questions aloud" switch, the Replay button, reading each new question automatically and remembering the choice (Task 8), consent (Task 12), speed and voice choice (not planned).

**Tests.** `speechSupport.test.ts` (165 tests, plain Node), `useSpeech.test.tsx` (128 tests, jsdom with a fake `speechSynthesis`, a fake `Audio` and object URLs, and fake timers), `errors.test.ts` (62) and `api.voice.test.ts` (16), and on the backend `tests/unit/api/test_voice_config_routes.py` (40). None uses a real voice, the network or a key.

**Manual check** (after Task 8 adds the controls). In the browser console, `speechSynthesis.getVoices().map(v => [v.name, v.lang, v.default, v.localService])` shows which voices a browser has. With `VOICE_TTS_PROVIDER=orpheus` and one real run of `/speak` done, a question should play from the clip, and reading it again should make no request (look at the Network tab). Switch the backend off (stop it) and confirm that the browser voice reads the question and the screen can say why. To see the settings the server gives:

```
curl -s http://localhost:8000/api/candidate/voice/config -H "Authorization: Bearer $TOKEN"
```

## Voice controls (Task 8)

`InterviewChat.tsx` now uses everything built in Tasks 6 and 7. A candidate can speak an answer, see the words in the answer box, edit them and send them as any typed answer, and can have the questions read aloud. Typing works exactly as before, with or without voice.

| File (`frontend/src/…`) | Job |
|---|---|
| `voice/useVoiceSettings.ts` | Asks `GET /candidate/voice/config` once when the screen opens; keeps the "read questions aloud" choice |
| `voice/voiceMessages.ts` | The sentences: `recorderMessage`, `transcribeMessage`, `speechNotice` (pure, so each one is tested) |
| `voice/useVoiceAnswer.ts` | `useVoiceRecorder` joined to `POST …/transcribe`: click, speak, click, words |
| `voice/VoiceControls.tsx` | `AnswerVoice` (microphone), `ReadAloudSwitch`, `ListenButton`, `SpeechNotice`: they show state and report clicks |
| `candidate/InterviewChat.tsx` | Puts them together |
| `services/api.ts` | `candidateAPI.transcribeAnswer(sessionId, {blob, contentType, durationSeconds}, signal?)` |

**When the controls appear.** Nothing voice-related is shown until the settings have arrived:

| Situation | Microphone | Switch and Listen buttons |
|---|---|---|
| The settings call fails, or its answer has the wrong shape | hidden | hidden |
| `enabled` is false (`VOICE_ENABLED=false`) | hidden | hidden |
| `max_recording_seconds` is 0 (speech to text off) | hidden | shown |
| This browser cannot speak (`useSpeech.supported` is false) | shown | hidden |
| The interview is complete | hidden | hidden |

The settings are asked once per screen and not retried: after a failure voice stays hidden until the page is reloaded (open item 22).

**Speaking an answer.** The microphone sits under the answer box. Click it and the interviewer is stopped first, so the microphone does not hear it. It then asks for the microphone (the first time the browser asks the candidate), shows a red stop button with the time (`0:07 / 2:00`), and stops by itself at the longest answer. After stop it shows "Turning your answer into text…", and the words are **added to the answer box** after anything already typed, with the cursor in the box. Nothing is sent to the interviewer until the candidate presses Send, so the words can be edited. A recording can be cancelled while it is recorded or while its text is awaited. If the answer is sent while a recording or a transcript is still under way, that voice work is cancelled first (so its words cannot land in the next answer). If the words do not fit the 4,000 characters of the box, the end is cut and a short message says so. When the server says that three recordings or fewer are left (`remaining`), a line says so.

**Reading questions aloud.** The switch "Read questions aloud" is **off until the candidate turns it on**. The choice is remembered in this browser (`localStorage`, key `voice.readAloud`, "1" or "0"). When it is on:

- switching it on reads the waiting question at once (that click is also what lets the browser play sound);
- each new question is read when it arrives, and the voice is stopped when an answer is sent;
- when a screen opens with a question waiting (a reload, for instance), that question is read once; an interview that is already complete is not read.

Every question from the interviewer also has a **Listen** button, so any question can be read again with the switch off. Clicking it while that question is loading or being read stops it. Which voice speaks comes from the server (`tts_provider`): with `orpheus` the screen asks `/speak` for the clip by the question's position in the interview and keeps it in memory for next time; any problem with it falls back to the browser voice (Task 7). A line under the answer box says when something happened that the candidate should know: the browser needs a click (with a **Play** button), the browser voice was used instead of the server's, this browser cannot read aloud, or the voice failed. The question is always on the screen as text.

**Messages.** `transcribeMessage` shows the server's own sentence for the server's own codes (they are short, safe and point to typing), adds the wait ("Try again in 20 seconds.") when the server named one, and uses its own sentence for network, timeout and anything the server did not shape (a raw page from a proxy is never shown). A call cancelled by the screen shows nothing. `recorderMessage` has one sentence for each microphone problem (`permission_denied`, `no_microphone`, `mic_in_use`, `recorder_failed`, `too_short`, `unsupported`).

**Accessibility, as far as this task goes.** The stop button, the microphone, Listen and Cancel have names; the switch is a real switch (`role="switch"`, `aria-checked`); a polite live region says "Recording started." and "Turning your answer into text." once each; errors are alerts; the pulse of the recording button stops for people who ask for less motion. Focus order, keyboard use, screen-reader testing and language are Task 13.

**Privacy.** The audio exists only for the one upload. The transcript goes only into the answer box, nothing is logged, and the only thing stored in the browser is the yes/no of the switch. The microphone is released when the recording ends, is cancelled, fails or the screen is left (Task 6).

**Not in this task.** Hands-free mode and voice-activity detection (added in Task 9, next section), delivery metrics (Tasks 10–11), the consent step before the first recording (Task 12; the microphone appears without it for now), accessibility and language checks (Task 13), the cross-browser check (Task 15).

**Tests.** `useVoiceSettings.test.tsx` (46), `voiceMessages.test.ts` (78), `useVoiceAnswer.test.tsx` (59, with a stand-in recorder) and `useVoiceAnswer.recorder.test.tsx` (10, with the real recorder and a fake microphone and server), `VoiceControls.test.tsx` (54), `candidate/InterviewChat.test.tsx` (58: the typed flow as before, what is hidden when, reading, the microphone), `api.voice.test.ts` (43), and on the backend the four `TestCors` tests in `test_transcribe_routes.py` (the browser's preflight for a recording). The screen tests replace `useSpeech` and `useVoiceAnswer` with stand-ins, because those need a real voice and microphone; the real wiring is covered by the manual check below.

**Manual check** (the first run with a real microphone and a real voice; backend and `npm run dev` running, an interview started, and the app opened on `http://localhost:5173`):

1. With `VOICE_ENABLED` true, the microphone, the switch and a Listen button appear. With `VOICE_ENABLED=false` (restart the backend) and a reload, none do.
2. Click the microphone, allow it, speak for about 5 s, click stop. The words appear in the answer box. Edit and send.
3. Block the microphone in the browser's site settings and click again: the "microphone is blocked" message appears and typing still works.
4. Switch "Read questions aloud" on: the question is spoken. Send an answer: the next question is spoken. Switch off: it stops.
5. Click Listen on the first question while a later one is the waiting one.
6. In Chrome, the device toolbar (phone sizes) shows the layout, and still uses the computer's microphone and voice. A phone opened on the computer's network address shows no recording (the page is not https, open item 14).

## Hands-free and voice activity (Task 9)

An optional switch, **Hands-free answers**, under the answer box (next to "Read questions aloud"). It is **off until the candidate turns it on** and is remembered in this browser (`localStorage`, key `voice.handsFree`, "1" or "0"). With it on, the interview goes: the question is read, a short pause, the microphone opens, the candidate speaks, the recording stops by itself when they pause, the words land in the answer box. **Nothing is ever sent by itself**: the candidate reads and edits the words and presses Send, as before. The backend is unchanged.

| File (`frontend/src/…`) | Job |
|---|---|
| `voice/voiceActivity.ts` | The rules, as pure functions of made-up or real loudness readings: when speech starts, when it ends, when to give up. No microphone, no clock |
| `voice/useAudioLevel.ts` | Reads the live microphone stream through the Web Audio API every 50 ms and feeds the rules. Gives a volume meter and says when the candidate has finished |
| `voice/useVoiceRecorder.ts` | Now also exposes the live `stream` while recording (and `null` otherwise); asks for echo cancellation and noise suppression |
| `voice/useVoiceAnswer.ts` | New option `handsFree`: a pause stops the recording and sends it for transcription; nobody speaking cancels it |
| `voice/useVoiceSettings.ts` | Remembers `voice.handsFree` (and ignores it when the microphone is not available) |
| `voice/VoiceControls.tsx`, `voice/voiceMessages.ts` | The volume meter, the switch, the hint under the recording button and its screen-reader announcement |
| `candidate/InterviewChat.tsx` | Opens the microphone after a question has been read |

**The rules (`voiceActivity.ts`).** There is no library; the loudness is the root mean square of the samples (0 to 1).

1. *Calibrating.* For the first 300 ms it only listens. The middle (median) reading is the room's background noise, never taken as more than 0.05.
2. *Waiting.* Speech starts when the sound stays above the threshold for 150 ms. The threshold is the larger of 0.02 and three times the background noise, so a quiet room uses 0.02 and a noisy one a higher line. A cough or a click shorter than 150 ms is ignored.
3. *Speaking.* Speech ends when the sound stays below the **release threshold** (0.7 times the start threshold) for **1.8 s**. The release line is lower so that a word trailing off is not taken as a pause.
4. *No speech.* If nobody has spoken **8 s** after the start, it gives up.

All eight numbers are in `DEFAULT_ACTIVITY_OPTIONS` (`calibrationMs`, `minThreshold`, `speechRatio`, `releaseRatio`, `maxNoiseFloor`, `speechStartMs`, `silenceMs`, `noSpeechMs`). A number that makes no sense (not a number, infinite, out of range) falls back to its default, and the no-speech limit is kept longer than calibration plus speech start. Readings that are not numbers or are older than the last one are ignored, and once finished the detector never changes again.

**Measuring (`useAudioLevel.ts`).** The microphone stream goes into an analyser only, never to the speakers, so the candidate is not played back to themselves. The meter is on a decibel scale (−60 to −10 dB) and is published in steps of 0.1 and only when it changes, so the screen is not redrawn 20 times a second. A suspended audio context (Safari, some Chrome set-ups) is resumed; the detector's clock starts at the first reading from a running context, so the time spent waiting for it does not count against the candidate. If the context is not running 2 s after the start, or there is no Web Audio at all, `available` becomes false and nothing is ever reported as finished: the recording works exactly as before and the candidate stops it by hand. Every audio resource is released when the recording ends or the screen is left.

**What the hook does with it (`useVoiceAnswer`).** With `handsFree` on and the level available while recording: a pause after speech calls `stop()` (the recording is transcribed as usual); "nobody spoke" calls `cancelRecording()` and shows "We did not hear anything, so nothing was sent. Click the microphone to try again, or type your answer." The microphone is **not** opened again by itself after that. With `handsFree` off the detector does nothing, but the meter still shows while recording.

**What the screen does (`InterviewChat`).** The microphone opens only after a question has been read aloud, and only for the question that is waiting:

- A pause of 300 ms follows the end of the reading, so the candidate is not cut off by the microphone.
- It opens only if nothing has changed since the reading began: it is still the last message, the voice was not stopped or replaced, reading did not fail or get blocked by the browser, no answer is being sent, the interview is not complete, no recording or transcript is under way, and the answer box is empty.
- Stopping the voice, replacing it, clicking Listen on another question, clicking the microphone, sending an answer, switching hands-free off or leaving the screen all cancel a microphone that was waiting.
- Switching hands-free **on** also switches "Read questions aloud" on (it needs to know when the question has been heard; that click is also what lets the browser play sound), reads the waiting question and then listens. Switching it **off** stops the voice and any waiting microphone.
- With no voice in this browser, or reading aloud unavailable, nothing opens by itself, but a recording the candidate starts with a click still stops on a pause.
- Sending an answer also clears the last voice message ("we did not hear anything"), because it was about the previous answer.

**Quota.** A hands-free recording includes about 1.8 s of quiet at the end, so each answer uses roughly 2 s more of the daily Whisper audio quota than the same words recorded by hand. The server's silence filter still drops a recording that is only quiet.

**Accessibility, as far as this task goes.** The meter is `role="meter"` with a value; the switch is a real switch; the hint under the button says what will happen ("stops when you pause"), and a polite live region announces once that the recording stops by itself. The meter's colour change is not the only sign (it is also a value and a state), and its animation stops for people who ask for less motion. Keyboard use, focus order, screen-reader checks and the size of the Listen tap target are Task 13.

**Privacy.** The audio is analysed in the browser as numbers; it is not copied, recorded or sent anywhere by this hook. The recording itself is handled as in Task 6. The only new thing stored is the yes/no `voice.handsFree`. Because the microphone opens without a click on it, Task 12 put the consent step in front of hands-free: it cannot be on without the agreement.

**Tests.** `voiceActivity.test.ts` (105), `useAudioLevel.test.tsx` (57), `useVoiceRecorder.test.tsx` (86), `useVoiceAnswer.test.tsx` (82, with a stand-in recorder and level) and `useVoiceAnswer.recorder.test.tsx` (21, with the real recorder and level over a fake microphone), `VoiceControls.test.tsx` (82), `useVoiceSettings.test.tsx` (66), `voiceMessages.test.ts` (87) and `candidate/InterviewChat.test.tsx` (97, with real timers for the pause after reading). Each was checked by changing the code on purpose (mutation check) and adding a test for every change that nothing caught.

**Manual check** (backend and `npm run dev` running, an interview started, Chrome on `http://localhost:5173`, a real microphone):

1. Switch "Hands-free answers" on. The waiting question is read, and about a third of a second after it ends the microphone opens (the volume meter moves when you speak).
2. Say two sentences and stop talking. About two seconds later the recording stops by itself, and the words appear in the answer box. Nothing is sent.
3. Send the answer. The next question is read and the microphone opens again.
4. Open the microphone and stay silent: after about 8 s it stops and says nothing was heard. It does not open again until you click it.
5. Click Listen on an older question while hands-free is on: it is read, and the microphone does **not** open.
6. Switch it off while a question is being read: the voice stops and the microphone does not open.
7. In a noisy room (a fan, music), check that speech still starts and that a pause still ends the answer. If not, see open item 28.

## Delivery metrics (Task 10)

How an answer was *delivered*, as numbers the candidate can read on the feedback screen (Task 11): **pace** (words a minute), **filler words** and **long pauses**. They come from the word times that Whisper returns with the text. They are information for the candidate and **never part of a score**.

**The path of one spoken answer.**

1. `/transcribe` asks Whisper for word times, measures them (`delivery_metrics.measure`) and keeps **only the numbers** in Redis (`DeliveryStore`, key `voice:delivery:{interview id}:{clip_id}`). It returns the usual `text` and `remaining` plus `clip_id`: a name for that recording (32 lower-case hex characters), or `null` when nothing was kept.
2. The browser keeps the `clip_id`s of the recordings that are in the answer box (`useVoiceAnswer` hands each to `InterviewChat`, which holds them next to the draft) and sends them back with the answer: `POST …/respond` with `{ "response": "…", "voice_clips": ["…"] }`. A typed answer sends the body it always did, `{ "response": "…" }`.
3. `/respond` saves the answer first. Only then does `InterviewService` take the clips out of Redis (`GETDEL`, so a clip is used once), combine the recordings of that answer and add `{"answer": n, …numbers}` to the new `InterviewSession.delivery` column (JSON). This step never raises: if anything fails, the answer is still saved and simply has no numbers.
4. `/feedback` returns `delivery`: `null` when no answer was spoken, otherwise `{answers_spoken, answers_total, overall, per_answer}`. It is built from the saved entries on every call (`delivery_report.build_report`) and is **not** saved with the feedback, so a new rule shows on old interviews too.

| Field (in `overall` and in each `per_answer` item) | Meaning |
|---|---|
| `words` | Words said |
| `speaking_seconds` | From the first word to the last |
| `pace_wpm` | Words a minute, or `null` when there is too little speech |
| `fillers`, `filler_count`, `filler_per_100` | Filler words by name, their total, and the total for every 100 words (`null` with no words) |
| `long_pauses`, `longest_pause_seconds` | Gaps between two words of at least 1.5 s, and the longest gap (`null` with none) |
| `answer` (`per_answer` only) | Which answer of the interview, 1 being the first |

**The rules (`delivery_metrics.py`).** No library; the settings are constants at the top of the file.

- *Pace* needs at least **10 words** and **5 s** of speech, and is left out (`null`) above **400 wpm**, which is a timing fault, not a speaker.
- *Fillers:* um, uh, er, ah, hmm (any of the usual spellings, such as umm or erm), basically, literally, "you know" and "I mean". The last two count only when they interrupt a sentence, not in "do you know what" or "what I mean by".
- *Long pause:* a gap of at least **1.5 s** between two words. A word with no text, a missing or negative time, a time past an hour or an end before its start is skipped, so one bad entry costs one word and not the whole answer; the rest are put in time order. Without any usable word nothing is measured, and the answer is treated as typed.
- The thresholds are first guesses. They are calibrated on real recordings in Task 16.

**What the evaluator sees.** Only that the answer was spoken: the transcript marks it "Candidate (spoken)" and one note (`SPOKEN_ANSWERS_NOTE`) tells the evaluator that speech recognition can misspell technical terms and names or drop and add fillers, so it must **judge content, not recognition errors**, and must not comment on how the candidate sounded. It never gets a timing number, so delivery cannot change a score.

**Settings** (all in `backend/.env.example`). `VOICE_DELIVERY_TTL_SECONDS` (default 7200): how long the numbers wait in Redis for the answer to be sent. `VOICE_STT_WORD_TIMESTAMPS` (default true): ask Whisper for word times; set it to false only if Groq starts refusing them, and no answer is then measured. `VOICE_STT_PROMPT` (off by default): an optional text of at most 500 characters that can make Whisper keep um and uh; try it on real clips first, because it can change the words around it (open item 36). An interview with spoken answers needs `alembic upgrade head` (revision `7a3d9f2b6c18`, which adds the `delivery` column).

**Limits.**

- An answer counts as spoken only if it comes with a valid clip id. If the word times or Redis fail, the answer is treated as typed: no numbers, and no "spoken" note for the evaluator.
- A mixed answer (typed and spoken) measures the spoken part only.
- English only: the filler list is English, and Whisper is asked for English.
- **The filler counts are a lower bound.** Whisper often leaves out um and uh when it writes the text, so a candidate can have more fillers than shown.
- The numbers are approximate; they come from word times that Whisper estimates.
- Up to 10 clips can be sent for one answer. The browser keeps the newest 10; the server refuses a longer list (422) and a clip id over 64 characters.
- A clip that was not sent within 2 hours is gone, and so is its measurement.

**Privacy.** What is kept is **numbers only**: no audio, no text and no word-by-word times, and the Redis entry is deleted when it is used or after 2 hours. The key has the interview id and a random name, and the logs hold no numbers. The saved entries in the database are the same numbers, attached to the answer, and go with the interview.

**Frontend (`frontend/src/…`).**

| File | Change |
|---|---|
| `services/api.ts` | `TranscribeResponse.clip_id`; `respondToInterview(sessionId, response, voiceClips?)` (the body is `{ response }` when there are no clips); the types `DeliveryNumbers`, `DeliveryAnswer`, `DeliveryReport` and `InterviewFeedback.delivery`; `MAX_CLIP_ID_LENGTH` (64) and `MAX_VOICE_CLIPS` (10) |
| `voice/useVoiceAnswer.ts` | `onText(text, clipId)`: the id from the server, or `null` when it is missing, empty, not text or longer than 64 characters (the server would refuse the whole answer for it) |
| `candidate/InterviewChat.tsx` | Keeps the clip ids of the answer box, sends them with the answer and gives them back with the words if sending fails |

On the screen: a recording adds its id to the list (the oldest is dropped past 10); **emptying the answer box** (or leaving only spaces) forgets the list, because what is typed next is a new answer; **sending** takes the list at once, like the draft; if sending **fails**, the list comes back with the words, unless a newer recording has already arrived; **another interview** starts with an empty list. Editing the words keeps the list: the measurement is about the recording, and the candidate may have fixed a misheard word.

**Tests.** Backend: `test_delivery_metrics.py`, `test_delivery_store.py`, `test_delivery_report.py`, and the added cases in `test_speech_service.py`, `test_voice_service.py`, `test_transcribe_routes.py`, `test_interview_service.py` and `test_evaluation_agent.py`. Frontend: `api.voice.test.ts` (the request body with and without clips), `useVoiceAnswer.test.tsx` and its `.recorder` file (the id passed on, every shape of a bad id, the 64-character edge), and `InterviewChat.test.tsx` (spoken, mixed and typed answers, the cap of 10, emptied box, failed send, a newer clip not overwritten, another interview). Each was checked by changing the code on purpose, and a test was added for every change that nothing caught. None of them uses the network, so **real speech has not been measured yet** (open items 35 and 36).

**Manual check** (backend with `alembic upgrade head` done, `npm run dev`, an interview started, Chrome, a real microphone):

1. Record an answer of two or three sentences with a clear "um" in it, and click stop. The words appear in the answer box. In the browser's network tab the `/transcribe` reply has a `clip_id`.
2. Send the answer. The `/respond` request body has `voice_clips` with that id. Do the same with a typed answer: the body is only `response`.
3. Finish the interview and open `GET …/feedback` (or the page): `delivery` has `answers_spoken: 1`, and `per_answer[0]` has words, pace, fillers and pauses. A typed-only interview has `delivery: null`.
4. In Redis, `docker exec air-mipp-redis redis-cli --scan --pattern 'voice:delivery:*'` shows no key once the answer is sent (the clip was taken out), and a recording that was never sent disappears after two hours.
5. Record, empty the answer box, type a new answer and send it: no `voice_clips`.

## Delivery card (Task 11)

The feedback screen shows the delivery report from `/feedback` in a section called **How you sounded**, between the score breakdown and "What worked". Nothing changed on the backend.

| File (`frontend/src/candidate/`) | Job |
|---|---|
| `deliveryFormat.ts` | Pure functions. `readReport` checks the report from the network and gives `null` when there is nothing to show; the other functions write the sentences |
| `DeliveryCard.tsx` | The card. It takes the raw `delivery` value and shows nothing when it is missing or not usable, so the page needs no check of its own |
| `InterviewFeedback.tsx` | Puts `<DeliveryCard delivery={feedback.delivery} />` on the page |

**When it shows.** Only when `delivery` is a usable report with at least one spoken answer and at least one word. A typed interview, an interview from before voice, a report in the wrong shape or an error all leave the page as it was. A single answer inside the report that cannot be read is left out and the rest are kept, in order, one for each answer number; the total is never taken as smaller than the spoken answers.

**What it says.**

- A line that says which answers the numbers are from ("From the 2 of 6 answers you spoke.", "From all 4 answers you spoke.") and **"Not part of your score."**
- Three tiles for the whole interview, in a definition list: *Pace* ("144 words a minute", or "Too short to tell" with the reason: it needs 10 words and 5 seconds), *Filler words* ("At least 6", the rate for every 100 words and the three most said, or "None heard"), *Pauses* ("2 long pauses", the longest, or "No long pauses").
- Under the tiles, the cautions that go with the numbers: a rough guide of 120 to 160 words a minute, that speech recognition often leaves out "um" and "uh" so there may be more, that a long pause is 1.5 seconds or more, and that the times are approximate and only English is measured.
- **By answer**, a button that opens a one-line summary of each spoken answer. It is offered only when more than one answer was spoken, since one answer would repeat the tiles.

**What it does not do.** No colour, no "good", "too fast" or grade: the limits are calibrated on real recordings in Task 16, and until then a number is a number (a test checks the wording and that no score colour is used). No word count (see open item 39). Nothing is shown to a recruiter: the recruiter pages are unchanged (open item 41).

**Safety.** Everything from the server is shown as text, so a filler name such as `<b>x</b>` is displayed as typed. The numbers are checked first (whole numbers, finite seconds, no negatives, at most 12 filler names of at most 30 characters each).

**Accessibility, as far as this task goes.** The section is a labelled region, the labels and numbers are a real definition list, the meaning is in the words and not in colour, and "By answer" is a button with `aria-expanded` and `aria-controls` whose list is hidden when closed. The full keyboard and screen-reader pass is Task 13.

**Tests.** `deliveryFormat.test.ts` (150), `DeliveryCard.test.tsx` (42) and `InterviewFeedback.test.tsx` (12, the first tests of the page). Each was checked by changing the code on purpose, and a test was added for every change that nothing caught.

**Manual check** (an interview finished with some spoken answers, then the feedback page):

1. The section "How you sounded" is between the breakdown and "What worked", with the three numbers and the line "From the 2 of 6 answers you spoke. Not part of your score."
2. "By answer" opens and closes with the keyboard (Tab to it, Enter or Space) and lists each spoken answer by its number in the interview.
3. Open the feedback of an interview that was typed only: no such section.
4. Compare an answer you know had "um" in it: the count is at least that many but may be lower, which is what the caution says.

## Privacy and consent (Task 12)

A candidate has to agree before the first recording. The agreement belongs to the account, is tied to a version of the wording, and is checked by the server, so a changed screen, a stale tab or a hand-made request cannot get round it.

**Wording.** The text is in `frontend/src/voice/consentText.ts`: where the recording goes (our server, then Groq, which turns it into text), that we do not keep the recording, that the text becomes the answer and can be edited like a typed one, that only a few numbers about how they spoke are kept (not the words or the sound) and that recruiters do not see them, that typing is always possible, and that the permission can be taken back. It is a draft written for this project, not legal advice: see open item 45.

**What is stored (backend).**

| What | Where |
|---|---|
| When the candidate agreed (UTC) and to which version | `users.voice_consent_at` and `users.voice_consent_version`, both empty when never agreed or withdrawn (migration `c9e4a7d12f05`) |
| The version in force | `VOICE_CONSENT_VERSION` in the environment, default `2026-12-v1`; letters, digits, `.`, `_` and `-`, at most 64, or the default is used with a warning |

An agreement counts only when the stored version is the one in force now. After a version change the old agreements stop counting and the candidate is asked again (`outdated: true`). A time with no version is not an agreement. A database error is never taken as agreement.

**Endpoints** (`docs/api/api-reference.md`, 32 in all):

| Call | What it does |
|---|---|
| `GET /api/candidate/voice/config` | Now also returns `consent`: `{given, version, accepted_at, outdated}` |
| `POST /api/candidate/voice/consent` | Body `{version}`: the wording the candidate was shown. Records the agreement. `409 consent_version_changed` if that is no longer the wording in force; repeating it keeps the first time |
| `DELETE /api/candidate/voice/consent` | Withdraws. Safe to repeat |
| `POST …/transcribe` | `403 consent_required` without an agreement, before the body is read: nothing is counted and nothing is sent to Groq |

**Withdrawing** stops future recordings. Answers already given, and their delivery numbers, stay (open item 47). Reading questions aloud, `/speak`, typing and the feedback page never needed the agreement and are not affected.

**Recruiters never see delivery numbers.** The recruiter service reads only the saved feedback, and the delivery report is a separate column that is never saved into it. Tests walk every response schema under `/api/recruiter` for any field with "delivery" in its name and scan the recruiter routes and service for the word, so adding one fails the build.

**The screen** (`frontend/src/voice/` and `InterviewChat.tsx`):

| File | Job |
|---|---|
| `consentText.ts` | All the words: the dialog, both buttons and three notices (older wording, wording changed while reading, not saved) |
| `ConsentDialog.tsx` | The dialog. Opens only when asked. Agreeing reports `onClose(true)` and starts nothing |
| `useVoiceSettings.ts` | Reads `consent` from the settings. `consentGiven`, `consentVersion`, `consentOutdated`, `consentBusy`, `canRecord` (microphone available **and** agreed), `giveConsent()`, `withdrawConsent()`, `markConsentMissing()`. Settings with no usable `consent` make voice unavailable |
| `useVoiceAnswer.ts` | `onConsentRequired`: called when the server answers 403 `consent_required` |
| `VoiceControls.tsx` | `ConsentPrompt` ("Answer by voice") and `ConsentStatus` ("Voice answers: on · Withdraw") |
| `InterviewChat.tsx` | Puts them together |

| State | Microphone area | Hands-free switch |
|---|---|---|
| Voice off, or speech to text off (0 s), or settings not loaded | nothing | hidden |
| Voice on, not agreed (or the wording changed) | **Answer by voice** button, which opens the dialog | hidden |
| Voice on, agreed | the microphone, and "Voice answers: on · Withdraw" | shown |

**What happens**

- **Agree.** The dialog sends the version it showed. If the server says the wording changed, the new wording is loaded, the dialog says so, and the candidate must read it and agree again. When it is saved the dialog closes and focus moves to the microphone that has just appeared. Nothing is recorded until they click it. A hands-free choice made before comes back on, since the candidate made it (open item 51).
- **Not now, Escape, a click outside.** The dialog closes, nothing is recorded, focus goes back to "Answer by voice".
- **Withdraw.** A recording under way is thrown away, then the server is asked. The microphone becomes "Answer by voice" again, hands-free is off (its remembered choice is kept) and a short message says typing still works. If the server cannot be reached the agreement stays and a message says so.
- **The server refuses a recording (`consent_required`).** For example the candidate withdrew in another window. The screen treats the agreement as gone, opens the dialog and shows no error text of its own. What was typed is kept.
- **Hands-free.** It cannot be on without the agreement: the switch is hidden, the hook reports it off whatever was chosen, and the microphone never opens by itself.

**Accessibility of the dialog.** A modal dialog with a name and a description; focus moves in, goes round on Tab and Shift+Tab, is pulled back if it strays, and returns to the opener when it closes; Escape closes it; while the server is asked the buttons ignore clicks but stay focusable; the page behind cannot scroll. The pass with screen readers and the keyboard is the manual check in "Accessibility and language (Task 13)" below.

**Tests.** Backend: `test_voice_consent.py` (the service), `test_consent_routes.py` (the endpoints, the gate, and the recruiter checks), and the config and transcribe route tests. Frontend: `ConsentDialog.test.tsx` (50), `consentText.test.ts` (9, which fail if a disclosure is edited out), and new tests in `useVoiceSettings.test.tsx`, `useVoiceAnswer.test.tsx`, `VoiceControls.test.tsx`, `api.voice.test.ts` and `InterviewChat.test.tsx`. Each part was checked by changing the code on purpose, and a test was added for every change that nothing caught.

**Changing the wording.** Change `consentText.ts` **and** `VOICE_CONSENT_VERSION` in the same release. If only the text changes, candidates stay recorded as having agreed to words they never saw (open item 48).

**Manual check** (backend and frontend running, a candidate who has never agreed):

1. `alembic upgrade head`, then `alembic heads` shows only `c9e4a7d12f05`.
2. Open an interview. Under the answer box there is **Answer by voice**, not the microphone. There is no hands-free switch. Typing, sending, the read-aloud switch and Listen all work.
3. Send a recording to `/transcribe` with curl (as in the Transcribe section): `403` with `"code": "consent_required"`.
4. Click **Answer by voice**. The dialog reads out its title and text. Tab and Shift+Tab stay inside it. Escape closes it and focus goes back to the button. Open it again.
5. Click **Agree and continue**. The dialog closes, the microphone appears with focus on it, and "Voice answers: on · Withdraw" shows. Nothing records until you click the microphone. In the database `users.voice_consent_at` and `voice_consent_version` are now filled in for this account.
6. Record an answer: the words appear in the answer box.
7. Click **Withdraw**: the microphone is replaced by "Answer by voice", a message says typing still works, and the two database columns are empty. The same curl as in step 3 gives `403` again.
8. Agree again, then set a new `VOICE_CONSENT_VERSION` in `backend/.env` and restart the backend. Reload the page: the microphone is gone, and the dialog (opened by "Answer by voice") says the wording was updated.
9. Agree in one window, open the same interview in a second, and withdraw in the first. Record in the second: the dialog opens and no error line appears.

## Accessibility and language (Task 13)

**Aim and reach.** WCAG 2.2 level AA on three places: the interview screen (with its voice controls), the consent dialog, and the feedback page with its delivery card. Login, registration and the dashboards are not in scope. AA is a target we measured against, not a certificate; the automated tests below read markup, classes and colours, and cannot hear a screen reader or see a focus ring, so the last part is a manual check.

**Shared pieces** (`frontend/src/shared/`)

| File | What it gives |
|---|---|
| `a11y.ts` | `FOCUS_RING` (a mint outline for keyboard focus only), `TAP_TARGET` (at least 44 by 44 px), `SPIN` (a spinner that stands still for reduced motion), `prefersReducedMotion()` |
| `useDocumentTitle.ts` | Sets the page title for a screen and puts the old one back when the screen goes |
| `contrast.ts` | The WCAG contrast arithmetic and the surfaces text can sit on |

**What each screen does**

| Need | Interview screen | Feedback page and card |
|---|---|---|
| Focus visible | A ring on every control: microphone, stop, cancel, dismiss, Answer by voice, Withdraw, both switches, Listen, Play, Leave, End & get feedback, Send answer, See my feedback. The answer box gets a ring as well as its border change | Ring on Workspace, Practise again, Try again, Back to interview, By answer |
| 44 px target | Every button above. The small Listen icon and the dismiss cross keep their layout size through a negative margin | The same buttons |
| Names | The answer box is named "Your answer" and described by how to send and start a new line. The role and company line is the level 1 heading. The progress bar is a progress bar ("Question 3 of 6") | A hidden level 1 heading, level 2 headings for each part, a main landmark, the chart described by the full score names |
| Announcements | One polite live region: "Question 2 of 6." and the question, or "Interview complete." and the closing words; "Your spoken answer was added to the answer box." If the question is being read aloud, only "The interviewer is reading it aloud" is said, so the two voices do not talk over each other | The loading screen is a status; focus moves to the page heading when the result appears, also after Try again |
| Page title | "Loading interview…", "Interview: role at company", "Interview complete: …" | "Reviewing your interview…", "Your interview feedback", "Couldn't score this interview" |
| Less motion | Spinners and the progress bar stand still, scrolling to a new message jumps instead of gliding | Spinner, score bars and the arrow of By answer stand still |
| Steady layout | The row of switches is at least one switch tall, so it does not jump when the notice or Play button comes and goes (open item 32) | — |

**Colours.** `contrast.test.ts` reads the class strings of the six files that draw these screens and fails if any text colour is under 4.5 : 1 against what it sits on (dark text on a button is measured against that button, its hover colour included), if the focus ring or the edge of the answer box is under 3 : 1, or if a colour the feedback page draws in script is too faint. Four things failed when it first ran and were changed:

| Where | Before | After |
|---|---|---|
| Answer box placeholder | `#8996AD` at 60%: 3.0 : 1 | solid `#8996AD`: 6.3 : 1 |
| Delivery card, how the numbers were worked out | `#8996AD` at 70%: 3.7 : 1 | solid `#8996AD`: 6.3 : 1 |
| Feedback loading screen, "usually takes 5–10 seconds" | `#8996AD` at 60%: 3.0 : 1 | solid `#8996AD`: 6.3 : 1 |
| Edge of the answer box | white at 8%: 1.1 : 1 | `#66728A`: 3.6 : 1 (turns mint on focus) |

Disabled controls are exempt from the rule and are not measured.

**Language.** Voice is English only: the Whisper hint (`LANGUAGE` in `speech_service.py`), the browser voice (`SPEECH_LANG` in `speechSupport.ts`), Orpheus and the filler-word list are English (open item 37). The screen now says so: "Voice understands English only." sits beside the microphone while it is idle (`ENGLISH_ONLY` in `voiceMessages.ts`). It is not in the consent wording, so `VOICE_CONSENT_VERSION` did not change. The page itself has `lang="en"`. Nothing detects another language: Whisper told to expect English will write something, and it may be wrong.

**Spoken words that may be wrong.** While the answer box holds words that were spoken, a line under it says: "Voice can mishear. Read your answer and fix any words before you send it." (`CHECK_SPOKEN`). It is also part of the answer box's description, so a screen reader reads it when focus lands there after a recording. It goes when the box is emptied or the answer is sent, and comes back with the words if sending fails. A candidate who types most of an answer and speaks one sentence still sees it, since the words are mixed.

**What the tests prove, and what they cannot.** Frontend, in `a11y.test.ts`, `useDocumentTitle.test.ts`, `contrast.test.ts` and new tests in `VoiceControls`, `InterviewChat`, `InterviewFeedback`, `DeliveryCard` and `voiceMessages`: the classes on each control in each state, the names, descriptions, headings and landmarks, the text of each announcement, the tab order, where focus lands, the page titles, the contrast of every colour. Not covered: what a screen reader says, whether a ring really shows and is not cut off, whether a 44 px target feels right, how the page looks at 200% or 400% zoom, and what Safari and Firefox do with focus. Enter and Space on a button are not tested either (jsdom turns neither into a click); they work because each control is a real `button`.

**Manual check** (backend and frontend running, a candidate who has agreed to be recorded, an interview with at least two questions answered, and one with a spoken answer for the feedback card). Note anything that fails as a new open item.

*Keyboard only (no mouse), in Chrome and then Safari.*

1. Tab through the interview screen. The order is: Leave, End & get feedback (after the first answer), the Listen button of each question, Play (only when the browser needs a click), Read questions aloud, Hands-free answers, the answer box, Send answer (skipped while the box is empty), the microphone (or Answer by voice), Cancel (while waiting or recording), Withdraw.
2. Every stop shows a mint ring that is not cut off by the edge of the screen or a neighbour.
3. Enter or Space works on each of the switches, Listen, the microphone, Withdraw and By answer.
4. In the consent dialog Tab and Shift+Tab stay inside, Escape closes it, and focus goes back to the button that opened it (open item 50: check this in Safari and Firefox on macOS).
5. Shift+Tab backwards from the answer box reaches the switches, and Tab never lands on a hidden control (the By answer list while closed).

*VoiceOver (turn on with Command+F5), in Safari and in Chrome.*

6. Open an interview. The tab title is "Interview: role at company". VoiceOver reads the level 1 heading, and the progress bar as "Interview progress, Question 1 of 6".
7. Move to the answer box. It reads "Your answer" and then "Press Enter to send. Press Shift and Enter for a new line."
8. Send an answer with "Read questions aloud" off. Without moving, VoiceOver says "Question 2 of 6." and the question.
9. Switch "Read questions aloud" on and send another. VoiceOver says "The interviewer is reading it aloud" and the browser voice speaks the question. Note whether VoiceOver talks over the voice (open item 52).
10. Record an answer. VoiceOver says "Recording started" and, after you stop, "Turning your answer into text", then "Your spoken answer was added to the answer box." Focus is in the box and VoiceOver reads the "Voice can mishear" line as its description. The line is also shown on screen.
11. Block the microphone in the browser and try again. The error is read as an alert. "Voice understands English only." is shown beside the microphone while idle.
12. Open the feedback page. Focus lands on the page heading and VoiceOver reads "Your interview feedback". The headings list (open the rotor with Control+Option+U and pick Headings) shows Overall score, Breakdown, How you sounded, What worked and Work on next. The chart is read as an image with the full score names. By answer says expanded and collapsed.

*Zoom, motion and touch.*

13. Browser zoom to 200% and then 400% (a window about 320 px wide): nothing is cut off or overlaps, the switches and the notice stay readable, and nothing needs sideways scrolling except the transcript text itself. If something fails, it is a new open item.
14. Turn on Reduce motion in macOS System Settings (Accessibility, Display). Spinners stand still, the progress bar and the score bars jump, new messages scroll with a jump.
15. In the browser's device mode, or on a phone, every control is easy to hit and the Listen icon does not sit under a neighbour.

## Tests (Task 14)

Task 14 added no feature. It checked that every scenario of the tracker row (success, timeout, 413, bad format, not signed in, someone else's interview) has a test on both sides, filled the gaps, and put the frontend tests into CI.

### Where the scenarios are tested

| Scenario | `/transcribe` (`test_transcribe_routes.py`) | `/speak` (`test_speak_routes.py`) | Speech to text (`test_speech_service.py`) | Text to speech (`test_tts_service.py`) |
|---|---|---|---|---|
| Success | `TestSuccess`, `TestDeliveryEndToEnd` | `TestSuccess`, `TestTextSource` | `TestTranscribe`, `TestWords` | `TestSynthesize` |
| Groq timeout or network failure | `TestErrors::test_groq_problems_are_503_and_not_charged` (a timeout is `unavailable` in the service) | `TestErrors::test_other_errors_keep_their_status_and_code`: each service error keeps its status and code, nothing charged | `TestGroqErrors::test_timeout`, `test_network_error` | `TestErrors::test_a_timeout_is_unavailable`, `test_a_network_failure_is_unavailable` |
| 413, too big | `TestBody`: at the limit, one byte over, announced too big and never read, no length and stopped while streaming | `TestErrors::test_a_question_that_is_too_long_to_read_aloud`: 413 `text_rejected`, Groq not called | `TestRefusedLocally`: too large, exactly at the limit | `TestPrepare`: over the limit is 413, exactly at the limit is accepted, measured after cleaning |
| Bad format | `TestBody::test_a_format_the_speech_service_rejects_is_reported_and_not_charged`, missing content type | Not applicable: the body is text | `TestRefusedLocally::test_unsupported_types`, `test_a_missing_content_type` | `TestErrors::test_chunks_in_different_formats_cannot_be_joined` |
| Not signed in | `TestAccess::test_it_needs_a_signed_in_user` | `TestAccess::test_it_needs_a_signed_in_user` | Not applicable | Not applicable |
| Someone else's or an unknown interview | `TestAccess`: not found, invalid id, finished | `TestAccess`: not found, invalid id, finished, and a clip cannot be fetched by guessing | Not applicable | Not applicable |
| A failed lookup that is not "not found" | 403, 500 and 503 reach the browser unchanged (added in Task 14) | The same (added in Task 14) | Not applicable | Not applicable |
| Groq 429 | 429 with its wait, nothing charged, later calls wait without reaching Groq | A cool-down starts | `TestGroqErrors::test_429_*` | `TestErrors::test_a_rate_limit_*` |
| Voice switched off, Redis down | 503, and fails closed | 503 | Not applicable | Not applicable |
| No agreement to be recorded | 403 `consent_required` (`test_consent_routes.py`, Task 12) | Not applicable | Not applicable | Not applicable |

### What was added in Task 14

- **Backend** (tests only): a refusal of the interview lookup that is not "not found" reaches the browser unchanged on `/transcribe` and `/speak`; the same for the consent service on `POST` and `DELETE /voice/consent`; the default Redis client of `DeliveryStore`, `ClipCache` and `VoiceQuotaService`; the byte order of `wav_audio`.
- **Frontend** (tests only): an answer sent to a finished interview (409) reloads it; the pages and notice behind the first question; the words and colours of the overall score at every edge; `Sources.tsx` (new test file); a browser that throws when the voice or the player is touched; voices with no name or language; a recorder that never reports its type; Tab in the consent dialog with nothing to focus.

### Size and coverage

| Part | Tests | Measured |
|---|---|---|
| Backend voice tests (14 files: `/transcribe`, `/speak`, `/voice/config`, consent, speech, speak, voice, consent, quota, cache, delivery store, metrics and report, `wav_audio`) | 1,389 | All 10 voice services at 100% of lines (`speech_service`, `tts_service`, `voice_service`, `voice_consent`, `voice_quota_service`, `voice_cache`, `delivery_store`, `delivery_metrics`, `delivery_report`, `wav_audio`). In `candidate_routes.py` every voice route is covered; the uncovered lines are the resume, job description and ATS routes |
| Frontend `src/voice` (13 files) | 1,195 | 100% of statements and 98.8% of branches (838 of 848) |
| Frontend, whole suite (24 files) | 1,902 | `InterviewChat.tsx` 99.8% of lines, `InterviewFeedback.tsx`, `DeliveryCard.tsx`, `deliveryFormat.ts` and `Sources.tsx` 100% |

Counts and coverage are from 2026-12-18. The frontend coverage was measured with `@vitest/coverage-v8` installed with `--no-save`, because the package is not in `package.json` (open item 59). To repeat it:

```
cd frontend
npm i --no-save @vitest/coverage-v8@2.1.9
npx vitest run --coverage --coverage.provider=v8 --coverage.include='src/voice/**' --coverage.reporter=text
```

The backend runs with `--cov=app` already (`pytest.ini`).

### How the new tests were checked

Each new test was run against a broken copy of the source (for example: always answering "not found", removing the byte swap, always replacing the Redis client, moving a score edge, removing a `try` and `catch`, always drawing a link). A test that still passed against the broken copy was not testing anything; one such test was made stricter. The broken copies are not kept.

### What is not tested, on purpose

- **12 branches** that cannot be reached from the screen or in a browser: a fallback after `split()` that always has a first item (`recorderSupport.ts`, twice in `speechSupport.ts`), a "released" check in a timer that is stopped on release (`useAudioLevel.ts`), a page with no `window` (`useSpeech.ts`, `useVoiceRecorder.ts`), the missing outcome after a clip (`useSpeech.ts`), a consent answer with no settings loaded (`useVoiceSettings.ts`), the fallback after the "unknown" message (`voiceMessages.ts`), a dialog with no element (`ConsentDialog.tsx`), and a Listen click or an answer with no interview loaded (`InterviewChat.tsx`). Forcing them would test the test, not the code.
- **The screens outside voice**: `AnalysisView`, `Dashboard`, `InterviewSetup`, `ResumeUpload` and `PrivateRoute` have no tests (open item 58).
- **Real browsers, microphones, voices and screen readers**: Task 15 (deferred, open item 61) and the manual checks.
- **Real Groq**: open items 1, 4 and 18.

### In CI

The frontend job now runs `npm test` after the type check and ESLint. The backend job is unchanged (`pytest tests/unit/` with `--cov-fail-under=60`). The frontend has no coverage limit in CI.

## Privacy

- Consent is asked before the first recording (Task 12, see the section above). The server refuses `/transcribe` without it, and the screen shows "Answer by voice" instead of the microphone until it is given. The agreement (a time and a wording version) is the only new thing kept on the account; it is cleared when the candidate withdraws.
- Audio leaves the candidate's browser for our backend, and from there for Groq. Both steps are named in the consent text.
- A spoken question made with Orpheus is the interviewer's question, not the candidate's voice. The question text is sent to Groq; the clip is cached in Redis for 3 days with no user id in the key (see the Speak endpoint section).
- The recorder keeps the audio only in memory until it is handed to the upload, and releases the microphone when the recording ends, is cancelled or the screen is left (see the Voice recorder section).
- The only things the interview screen stores in the browser are the yes/no of "Read questions aloud" (`localStorage`, key `voice.readAloud`) and of "Hands-free answers" (key `voice.handsFree`). Transcripts and audio are never stored there.
- Delivery numbers (Task 10, see its section) are kept as numbers only: no audio, no text, no word-by-word times. A recording's numbers wait in Redis for at most 2 hours (`VOICE_DELIVERY_TTL_SECONDS`) and are deleted when the answer is sent; the saved numbers belong to the interview.
- Hands-free opens the microphone without a click on the microphone button, so it cannot be on without the agreement (Task 12): the switch is hidden and the microphone never opens by itself until it is given.
- Recruiters do not see delivery numbers; the recruiter API has no such field and tests check that (Task 12, open item 41).
- Browser speech synthesis runs on the device. Browser speech **recognition** is not used by default: support is uneven and some browsers send audio to the vendor's servers. Treat that as unverified until checked (open items).
- The measurement script uses synthetic sentences only, saves no audio, and never writes the API key.
- Monitoring (risk R11) must not log transcripts or audio; only sizes, durations, status codes and latency.

## Map of the remaining tasks

| Task | What | Depends on this page for |
|---|---|---|
| 2 | Quota and cost guard (Redis) — **done** | Per-user and organisation-wide caps |
| 3 | `speech_service.py`, Whisper client — **done** | Model, formats, 25 MB free-plan file limit, `language` hint |
| 4 | `POST /api/candidate/interview/{id}/transcribe` — **done** | Flow above, audio never stored |
| 5 | `POST …/speak` with cache — **done** | Orpheus limits, 200-character chunks, WAV only |
| 6 | `useVoiceRecorder` hook — **done** | Click to start/stop, timer, maximum length |
| 7 | `useSpeech` hook and `GET …/voice/config` — **done** | Browser-first speaking; calls `/speak` only when the server uses Orpheus, and falls back to the browser voice on any error |
| 8 | Voice controls in `InterviewChat` — **done** | Microphone, editable transcript before sending, "Read questions aloud", Listen and Play buttons |
| 9 | Hands-free / voice activity detection — **done** | Browser-side detection, no library; the candidate still presses Send |
| 10 | Delivery metrics — **done** | Numbers from word times (pace, filler words, long pauses); only numbers are kept, never audio or text |
| 11 | Feedback card — **done** | Shows the `delivery` report that `/feedback` returns, on the feedback screen |
| 12 | Privacy and consent — **done** | Agreement kept on the account and tied to a wording version; `/transcribe` refuses without it; the screen asks first and hands-free waits for it |
| 13 | Accessibility and language — **done** | WCAG 2.2 AA on the interview screen, consent dialog and feedback page; English only said on the screen; a note when spoken words may be wrong; a manual screen reader and keyboard check |
| 14 | Unit tests — **done** | The scenarios in "Tests (Task 14)" below; `npm test` now runs in CI |
| 15 | Cross-browser QA — **deferred** (open item 61) | Real browsers, phones, microphones and screen readers; to be done by hand after the rest of Phase 8 |
| 16 | Voice evaluation set (word error rate, latency, LangSmith) — **in progress** (steps 1 to 3 of 5 done; recording and calibration deferred, open item 62) | Uses the same measuring approach as the script |
| 17 | Streaming over WebSocket | Out of scope |

## Measured numbers

Measured on 2026-11-25 with `backend/scripts/measure_voice.py`: four synthetic interview-style sentences of 130–143 characters, voice `daniel`, Whisper `whisper-large-v3-turbo`, two complete runs (8 clips). The last run also recorded loudness for each clip, so the figures below come from it unless stated. Raw results stay in `data/eval/results/` (git-ignored).

| Measure | Value |
|---|---|
| Orpheus latency per request (median / max) | 1.21 s / 1.35 s for 7–8 s of audio |
| Orpheus tokens per request | **1 token per character** (136, 143, 130 and 139 for sentences of the same lengths) |
| Whisper latency per request (median / max) | 0.24 s / 0.24 s |
| Whisper time divided by audio length (median) | 0.03, so about 30 times faster than real time |
| Audio length per sentence (median) | 7.4 s |
| Orpheus clips that were nearly silent | **2 of 4** (last run); the earlier complete run also had 2 of 4 transcripts wrong |
| Word error rate on clips that had speech | 0.0 on every one (2 of 2 in the last run, 2 of 2 in the earlier run) |
| Word error rate overall (last run, mean / max) | 0.49 / 1.0, all of it from the two nearly silent clips |
| Word timestamps | The field comes back, but the only call that asked for it was on a nearly silent clip (1 word), so this is **not yet tested on real speech** |

What the numbers mean:

- **Whisper is fast and accurate on speech.** Both clips with sound in the last run, and both in the earlier run, came back word for word. Real microphone audio is harder (noise, accents, webm/opus), and the voice evaluation set (Task 16) measures that. Whisper's job in the product is the microphone path, not Orpheus audio.
- **The failures are Orpheus's, not Whisper's.** The two wrong transcripts ("." and "you") came from clips with sound in only about 1% of their samples, against about 65% for the good clips. Whisper answered correctly for what it heard. The loudness figures are in the result file for each clip.
- **Orpheus is too unreliable to be the default.** A failed clip looks normal (right length, correct header, normal latency, full tokens charged), so only a loudness check catches it. Sentence 4 failed in both complete runs, so it may depend on the text, but two runs cannot show that.
- **Orpheus adds a WAV header that claims the file is about 25 hours long.** The length field is a placeholder (`0xFFFFFFFF`) and there is an extra `LIST` chunk before the audio. Our code must measure the bytes it receives and not trust the header; some players and decoders may also need it repaired.
- **Latency is fine for both.** About 1.2 s to start speaking and 0.24 s to transcribe an answer are not a problem for a turn-based interview.

How the tokens were counted: the response headers show a per-minute token figure that refills 20 tokens a second, which the script corrects for. The daily total is not in any header, so the daily cap is read on the usage page of the Groq console.

To repeat the measurement after a model change:

```
cd backend
python scripts/measure_voice.py --dry-run               # shows the plan, makes no calls
python scripts/measure_voice.py                         # 8 real calls on the free plan
python scripts/measure_voice.py --save-audio            # also keeps the clips, to listen to them
```

Each full run spends about 550 of the 3,600 daily Orpheus tokens, so do not run it many times in one day.

## Open items

1. **Orpheus reliability.** Two of four clips were nearly silent in each of the two complete runs, and sentence 4 failed both times. Not enough runs to say whether it depends on the text, the voice or the time of day. Task 5 checks every clip for sound, but the first real run of `/speak` is still to be done: see how often `silent_audio` comes back, and whether the 20% line is right for real questions (it was set from four clips). With only ~25 questions a day, a silent clip wastes a lot, so the browser voice stays the default.
2. **Daily token total.** Confirm on the Groq console usage page that tokens match characters (about 550 per run).
3. **Free plan versus developer values.** The limits page heading is ambiguous; the 100 requests a day and 1,200 tokens a minute seen in the response headers match the free-plan numbers above.
4. **Word timestamps.** Test on real speech in Task 10 or Task 16. The Groq documentation contradicts itself on whether `timestamp_granularities` needs `verbose_json`; the script asks for both.
5. **Browser speech recognition.** Which browsers support it, and where the audio is processed. Verify before offering it as a fallback.
6. **Browser voices.** Quality and availability differ by operating system; check in Task 15.
7. **Rolling windows.** Groq's limits refill continuously, but the guard counts in fixed UTC windows with caps at 50% of the limits. Check the Groq console after a heavy day that the margin was enough, and lower the caps if Groq ever answers 429 before the guard does.
8. **Model retirement (R3).** Groq retires models every few months; model names are settings, and the measuring script is the quick check after a change.
9. **Silence thresholds on real answers.** The filler rule's -0.8 threshold sits between good speech (-0.04, -0.08) and the two silent clips (-1.04, -1.48), but only four clips back it, all synthetic. `no_speech_prob` is always 0 on `whisper-large-v3-turbo`. Check with real microphone recordings (Task 6 onwards and the Task 16 voice evaluation set), and look especially for short, quiet but valid answers being refused.
10. **Redis memory for cached clips.** A clip is about 470 KB as base64, so a day of Orpheus (about 25 questions) is roughly 12 MB, and 3 days of expiry keeps up to about 35 MB. Check the Redis `maxmemory` and eviction policy of the real deployment; the cache fails open, but the interview history in Redis must not be evicted for it.
11. **Header exposure.** `X-Voice-Cache` and `Retry-After` are exposed through CORS for the app on :5173. If the frontend is later served through a proxy on the same origin this is harmless, and if a proxy strips unknown headers check it.
12. **Real microphones.** The hook is tested with fakes only. Check it with a real microphone as soon as Task 8 adds the button, then in Chrome, Firefox, Safari and Edge in Task 15: the format that each browser really records, the size of a 120 s recording (expected to be well under the 10 MiB limit, not measured), that the recording light goes off, and what each browser does when the microphone is blocked.
13. **Maximum length on the client — done in Task 8.** `useVoiceRecorder` uses 120 s unless told otherwise. `GET …/voice/config` (Task 7) now gives the server's `VOICE_MAX_RECORDING_SECONDS`; **Task 8 must pass it to `useVoiceRecorder`** (and hide the microphone when it is 0), or the server answers `too_long` after a change. *Resolved:* the screen passes `max_recording_seconds` to the recorder and hides the microphone when it is 0 or voice is off.
14. **Secure context.** The microphone works only on https or localhost. Opening the dev server by its network address (for example from a phone on the same Wi-Fi) shows `unsupported`. Use localhost, or serve https.
15. **Frontend tests in CI.** The frontend job ran `tsc --noEmit` and ESLint but not `npm test`. *Resolved in Task 14:* the job now runs `npm test` after them (1,902 tests in 24 files, about 40 s). The job is still named "Frontend — Type Check & Lint", kept so that a branch rule that waits for it by name does not break.
16. **Real browser voices.** `useSpeech` is tested with fakes only. Check in Chrome, Firefox, Safari and Edge (Task 8 for a first look, Task 15 for all): which voice `pickVoice` chooses on each system (macOS, Windows, Android, iOS), whether Chrome really stops a long utterance after about 15 s (the 160-character pieces are meant to keep clear of it), whether the 8 s start and the 0.4 s per character watch times are right for slow network voices, and what a browser does when two pages speak at once.
17. **Autoplay.** Which browsers refuse the browser voice, or a clip whose `play()` comes after the network wait, before any click. The hook only reports `blocked`; whether the Play button appears at the right moment is checked in Task 8. *Task 8:* the screen shows the notice with a Play button when `blocked` is set, and reads a waiting question once on opening; check in each browser (Task 15) that the Play button appears when the browser refuses.
18. **Orpheus in the app.** The Orpheus path of `useSpeech` needs one real `/speak` run (open item 1, with `VOICE_TTS_PROVIDER=orpheus`). Check that a clip plays, that a second reading makes no request, and how often the 15 s wait is hit: a question of three chunks may take about 4 s, but the real latency under load is not measured.
19. **A busy server keeps being asked.** After a 429 the hook falls back, but the next question asks the server again, and gets 429 again (cheap: no Groq call and no quota). If this shows up in practice, the hook could skip Orpheus until `retry_after` has passed.
20. **A max recording length of 0.** `VOICE_MAX_RECORDING_SECONDS=0` switches speech to text off. The settings endpoint reports it as it is (0), and the screen in Task 8 must read that as "no microphone". *Resolved in Task 8:* the microphone is hidden, reading aloud stays.
21. **Phones and emulators.** Chrome's device toolbar only changes the size; it still uses the computer's microphone and voices. Real phones (iOS Safari, Android Chrome) have their own rules for the microphone, for sound without a click and for `speechSynthesis`, and a page opened by network address is not a secure context (open item 14). Check in Task 15 on real devices, or over https.
22. **Settings asked once.** `useVoiceSettings` asks the server once per screen and does not retry. If that call fails (a restart of the backend, a slow network) voice stays hidden until the page is reloaded. A retry on window focus would be a small change if this shows up.
23. **Sending cancels voice work.** An answer sent while a recording or a transcript is under way discards it. This is deliberate (its words would otherwise land in the next answer), but a candidate who presses Enter by habit while speaking loses the recording. Watch for it in use.
24. **A waiting question is read after every reload.** With "Read questions aloud" on, opening or reloading a screen reads the question that is waiting. A browser that refuses sound without a click shows the Play button instead.
25. **The choice is per browser.** The switch is remembered in `localStorage`, not per user, so two people who share a browser share it.
26. **The screen is tested with stand-ins.** `InterviewChat.test.tsx` replaces `useSpeech` and `useVoiceAnswer`; each has its own tests, and `useVoiceAnswer.recorder.test.tsx` joins the recorder to it. The full screen with a real microphone and voice is only covered by the manual check.
27. **Hands-free must wait for consent (Task 12).** The microphone opens without a click on the microphone button, so Task 12 has to gate the auto-open: no hands-free until the candidate has agreed to the recording. *Resolved in Task 12:* `useVoiceSettings` reports hands-free as off without the agreement, the switch is hidden, and the server refuses the recording anyway.
28. **Detector numbers are guesses until tried on real rooms.** 1.8 s of quiet, 150 ms to start, a threshold of 0.02 and a ratio of three come from reasoning and fake audio, not from real answers. Check with real microphones in quiet and noisy rooms (Task 15), and with slow or hesitant speakers: a pause for thought of more than 1.8 s ends the answer (the candidate can click the microphone again and the words are added). The numbers are options, so a change is small.
29. **The room is measured once.** The background noise is taken in the first 300 ms. A room that gets much louder later is not measured again, so a noisy start can end an answer late and a quiet start in a room that becomes noisy can fail to end it (the candidate stops it by hand).
30. **iOS Safari and automatic microphone use.** Safari may refuse `getUserMedia` or an audio context that did not start from a click, and Web Audio may stay suspended. When the audio context does not run the volume meter and pause detection are off (the 2 s check) and the microphone button works as before; whether the automatic opening itself works on iOS is checked in Task 15.
31. **The Listen tap target is 28 px.** Too small for a phone (guideline: 44 px). *Resolved in Task 13:* the button is pressed over 44 px and takes the room of 28 through a negative margin. Check on a phone that it does not sit under a neighbour (manual check, step 15).
32. **The row of switches changes height a little** when the notice line or the Play button appears (cosmetic). *Resolved in Task 13:* the row is at least one switch tall. A long notice on a very narrow screen can still wrap to a second line.
33. **The microphone is not reopened after "nobody spoke".** Deliberate, so the page does not keep listening to an empty room; the candidate clicks it again.
34. **Real timing of the 300 ms pause** (and echo of the end of the question into the microphone on speakers) is not measured; the recorder asks for echo cancellation, but a loud speaker and a close microphone could still catch the last word of the question. Check with speakers in Task 15.

35. **Delivery thresholds are first guesses.** 10 words and 5 s for a pace, 400 wpm as a fault, 1.5 s for a long pause and the filler list were set from reasoning and made-up word times, not from real answers. Calibrate on real recordings in Task 16 (the golden set), and check how Whisper's word times behave on pauses, on fast speech and on a noisy room.
36. **The filler counts are a lower bound.** Whisper often leaves out um and uh when it writes the text. Check on real speech how many are missing; the feedback card says "at least" and says that there may be more (done in Task 11).
37. **English only.** The filler list, the "you know" and "I mean" rules and the Whisper language hint are English. Another language would need its own list. *Task 13:* the screen now says "Voice understands English only." beside the microphone and the reading voices are English too. Nothing detects another language, so a candidate who speaks one gets whatever Whisper writes, with the "Voice can mishear" line under it. Supporting another language is a product decision, not an accessibility one.
38. **A spoken answer needs a valid clip id.** If the word times or Redis fail, the answer is treated as typed and the evaluator gets no "spoken" note, so a misheard technical term could cost a point. Rare, and fail-open on purpose; watch for it in the logs after real use.
39. **A mixed answer measures only the spoken part.** A candidate who types most of an answer and speaks one sentence gets numbers for that sentence. The card does not show a word count (it would not help the candidate or a recruiter), so a very short spoken part is simply not given a pace (under 10 words or 5 s) and the scope line says how many answers were spoken.
40. **Redis eviction.** A measurement waits in Redis for up to 2 hours. With `maxmemory` eviction (open item 10) it can be lost before the answer is sent; the answer is then simply not measured.
41. **Delivery is not shown to a recruiter.** `/feedback` returns it to the candidate. Whether a recruiter may see it (it could be read as a judgement of the person) was a product decision for Task 12. *Decided:* no. The recruiter API has no such field, tests check the recruiter response schemas and sources, and the consent wording tells the candidate so. Reverse it only together with the wording and a new `VOICE_CONSENT_VERSION`.
42. **The pace guide is general, not ours.** "Roughly 120 to 160 words a minute" is a common rule of thumb for clear speech and is not measured on our candidates. Check it in Task 16 and change the sentence (`PACE_HINT` in `deliveryFormat.ts`) if real interview answers sit elsewhere.
43. **No verdict on the card, on purpose.** A candidate may want to be told whether a number is high. Add that only after Task 16 has set limits from real recordings, and keep it out of the score.
44. **The card is checked with a test browser only.** *Task 13:* the heading levels, landmark, tab order, focus ring classes and names are tested; the screen reader, ring and zoom parts are the manual check above. The real page in Chrome, Firefox, Safari and Edge is Task 15.
45. **The consent wording is a draft.** It was written for this project and has not been checked by anyone who gives legal advice. Have it checked against the data protection rules that apply to your candidates (and the Groq terms) before real candidates use it.
46. **What Groq does with the audio is not stated.** The wording says Groq "handles it under its own terms". Read the organisation's Groq data and retention terms and settings, and say something more exact in the wording if they allow it (and change the version).
47. **Withdrawing does not delete.** It stops new recordings. Answers already sent, and the delivery numbers saved with them, stay, and the wording says so. There is no call that deletes a candidate's delivery numbers. Whether there should be is a product and legal question.
48. **The wording and its version are changed by hand, in two places.** The text is in the frontend (`consentText.ts`) and the version is on the server (`VOICE_CONSENT_VERSION`); nothing joins them. A forgotten bump leaves candidates held to words they did not see. Moving the text to the server, so that the version is its hash, would close this.
49. **Consent is read from the database every time.** One row, on every settings call and every `/transcribe`, with no cache, so a withdrawal takes effect at once. If the database is down, settings fail (voice stays hidden) and `/transcribe` refuses: deliberate, since a database error is never taken as agreement. Measure the cost only if it ever shows.
50. **Focus in the dialog is tested in a test browser only.** Safari, and Firefox on macOS, do not focus a button when it is clicked, so "focus goes back to the button that opened it" may land on the page instead. Screen readers are the manual check of Task 13 (step 4); real browsers are Task 15.
51. **The agreement follows the account, the choices follow the browser.** Agreement is per account; "Hands-free answers" and "Read questions aloud" are per browser (open item 25). A candidate who withdraws and agrees again gets a hands-free choice they made earlier back on, since the switch is shown on when they come back.
52. **A screen reader and the reading voice can speak at once.** When "Read questions aloud" is on, the live region says only "The interviewer is reading it aloud", to avoid saying the question twice. A screen reader user who has also switched the browser voice on still hears two voices on their own announcements and the question. Check how it sounds (manual check, step 9). If it is bad, the choice could be to switch reading aloud off by default for people who use a screen reader, which the page cannot detect.
53. **The announcements are untested with a real screen reader.** The live region replaces its text so the same sentence twice is heard twice, and is polite. Whether VoiceOver, NVDA and TalkBack all say it, and in what order against the focus moving to the answer box after a recording, is only known from the manual check, and NVDA and TalkBack are not in it.
54. **Contrast is measured on the classes, not the finished page.** The test reads colours out of the source and blends the opacity it can see. A colour that comes from a parent, a gradient, an image or the browser's own styles (the focus colour of a native control, a dark mode) is not seen. New colours written as `text-[#...]` or `bg-[#...]` are; named Tailwind colours are not (none is used in these files now).
55. **Zoom and small screens are not tested.** The 200% and 400% checks (WCAG reflow) are manual. It is not known whether the interview header (Leave, the title, End & get feedback, with 32 px of padding each side) fits a 320 px window.
56. **The pages outside the three are not covered.** Login, registration, the dashboards and the recruiter screens have not had this pass. They use the same colours, so the contrast is likely close, but the focus rings, headings and titles have not been added there.
57. **Twelve branches are untested on purpose.** They cannot be reached from the screen or in a browser (list in "Tests (Task 14)"). If one of them ever can be, that is a bug in the code around it, and a test belongs there then.
58. **The screens outside voice have no tests.** `AnalysisView`, `Dashboard`, `InterviewSetup`, `ResumeUpload` and `PrivateRoute` are at 0% in the frontend, and the resume, job description and ATS routes of `candidate_routes.py` have gaps. They are older than Phase 8 and were not part of this task.
59. **The coverage tool is not in the project.** The frontend numbers were measured with `@vitest/coverage-v8` installed with `--no-save`, so the figures in this page are not repeated by a plain `npm test`. Adding the package to `devDependencies`, and a coverage limit to CI, is a small change that waits for a decision (a limit that is too high makes every later change fail for the wrong reason).
60. **The backend counts were measured outside the project's own machine.** Four route tests (the OpenAPI "registered once" checks and one bad-token check) cannot run in the stand-in app used for the measurement, so run `cd backend && pytest tests/unit --no-cov -q` for the numbers that count.
61. **Cross-browser QA (Task 15) is deferred.** Decided on 2026-12-18 to do it by hand after the rest of the project, because it needs real browsers, phones, microphones and screen readers. Until it is done, voice is tested with fakes and in one desktop browser only, so **keep `VOICE_ENABLED=false` for real candidates**, and before anyone but the developer uses voice do a short smoke test in Chrome and Safari on a Mac (consent, Listen, record and transcribe, hands-free, blocked microphone, send, feedback page; about 20 minutes). The full pass is: Chrome, Safari, Firefox and Edge on a computer, Safari on an iPhone and Chrome on an Android phone, with VoiceOver, NVDA and TalkBack for the screen reader steps, run at `http://localhost:5173` (a phone needs a USB port forward or an `https` tunnel, since the microphone needs a secure context). For each browser write down the format it really recorded (the `Content-Type` of the `/transcribe` request) and the voice `pickVoice` chose. Chrome's device mode does not count for phones (open item 21). It decides these open items: 6, 12, 16, 17, 21, 28, 30, 34, 44, 50, and 52 to 55; the zoom and 320 px checks of item 55 are in the manual check above.
62. **Task 16 (voice evaluation set) is half done; recording and calibration are deferred.** Done on 2026-12-18, in three steps: the case format and scoring (`evals/cases.py`, `evals/metrics.py`), the runner (`python -m evals.run_voice`, with `--dry-run`, `--save` and `--compare`), and the dataset `backend/evals/datasets/voice/answers.v1.jsonl` (26 invented scripts, 19 dev and 7 test, all `model-draft`) with its README and a recording sheet kept out of git. Still to do, after Phase 13: record the 26 cases in the developer's own voice (about 10 minutes of speaking; the audio stays in `data/eval/audio/`, which git ignores), run the set against the real Groq Whisper, decide for each case that fails whether the label or the system is wrong, then set the limits from the dev results, confirm once on the test split, change the constants and tests, and update this page. Until then the thresholds in items 9, 35, 36 and 42 and the pace guide stay first guesses, the delivery card keeps showing numbers without a verdict (item 43), and **`VOICE_ENABLED` stays off for real candidates** (item 61). It decides items 4, 9, 35, 36 and 42 and is the condition for item 43.

## Sources (read 2026-11-25)

- Groq speech to text: <https://console.groq.com/docs/speech-to-text>
- Groq text to speech: <https://console.groq.com/docs/text-to-speech>
- Groq rate limits: <https://console.groq.com/docs/rate-limits>
- Groq pricing: <https://groq.com/pricing>

## Changelog

- 2026-12-19: The project was renamed to AI Recruitment and Multi-Agent Interview Preparation Platform (short name AIR-MIPP). In this page only the container names changed: `ath_redis` is now `air-mipp-redis`.
- 2026-12-18: Task 16 steps 1 to 3 of 5 done (voice case format and scoring, the `run_voice` runner, and the 26-case dataset with its README and recording sheet); steps 4 and 5 (recording, baseline, calibration) deferred until after Phase 13 and recorded as open item 62, with the task map row set to "in progress".
- 2026-12-18: Task 15 (cross-browser QA) deferred until after the rest of Phase 8: marked in the task map and as open item 61, with the plan, a short smoke test for before real candidates use voice, and the open items it decides.
- 2026-12-18: Task 14 checked and filled the unit tests, in three steps, with no change to the code of the app. Backend: 25 tests for the refusals of the interview lookup and the consent service that must reach the browser unchanged, the default Redis client of three services, and the byte order of `wav_audio`. Frontend: about 60 tests for a finished interview (409), the pages behind the first question, the verdict and colours of the score, `Sources.tsx` (new test file), a browser that throws, and a few small branches of the voice hooks; the suite goes from 1,842 to 1,902 tests. The frontend job of CI now runs `npm test` (open item 15 resolved). A "Tests (Task 14)" section lists where each scenario of the tracker is tested and what is left untested (open items 57 to 60).
- 2026-12-17: Task 13 added accessibility and language (WCAG 2.2 AA for the interview screen, the consent dialog and the feedback page with its delivery card), in five steps. Shared pieces `a11y.ts`, `useDocumentTitle.ts` and `contrast.ts`. Focus rings and 44 px targets on every control, reduced motion (spinners, progress and score bars, smooth scrolling), a steady row of switches, a name and description for the answer box, one live region for each new question and for spoken words, a progress bar role, headings, a main landmark, page titles and focus on the heading when the feedback appears, a description of the radar chart, and four colours changed to reach 4.5 : 1 (three faint greys and the edge of the answer box). The screen says "Voice understands English only." beside the microphone, and "Voice can mishear…" under the answer box while it holds spoken words. A manual check with the keyboard, VoiceOver, zoom and reduced motion was added. No backend or API change, and no new consent version. Open items 31 and 32 are resolved and 37, 44 and 50 updated; 52 to 56 are new.
- 2026-11-25: First version. Free-tier voice stack chosen.
- 2026-11-25: Measured numbers added. Orpheus costs one token per character, and half its clips were nearly silent; the Orpheus terms must be accepted in the Groq console before first use (done for this organisation).
- 2026-11-26: Task 2 added the quota and cost guard (`voice_quota_service.py`) and the `VOICE_*` quota settings.
- 2026-11-26: Task 3 added the speech-to-text client (`speech_service.py`) with the silence and filler filter. Checked against real Groq output for the four saved clips: audio length is the longer of the last segment's end and the declared length; a refused recording carries its length so quota is adjusted, not released.
- 2026-12-17: Task 12 added consent to being recorded. Backend: `users.voice_consent_at` and `voice_consent_version` (migration `c9e4a7d12f05`), `VoiceConsentService` (`voice_consent.py`) and `VOICE_CONSENT_VERSION`, `consent` in `GET /voice/config`, `POST` and `DELETE /voice/consent`, and `403 consent_required` from `/transcribe` before the body is read; tests that no recruiter response carries delivery data. Frontend: `consentText.ts`, `ConsentDialog.tsx`, the consent state and calls in `useVoiceSettings` and `api.ts`, `onConsentRequired` in `useVoiceAnswer`, `ConsentPrompt` and `ConsentStatus` in `VoiceControls`, and the wiring in `InterviewChat.tsx`: "Answer by voice" in place of the microphone until the candidate agrees, a withdraw control, hands-free off without the agreement, and the dialog reopened when the server says the agreement is missing. Withdrawing stops future recordings only. The wording is a draft (open item 45).
- 2026-12-15: Task 11 added the delivery card to the feedback screen: `deliveryFormat.ts` (checks the report and writes the sentences), `DeliveryCard.tsx` (pace, filler words, long pauses, and a by-answer list) and its place in `InterviewFeedback.tsx`, with the first tests of that page. Neutral wording, "at least" for fillers, not part of the score, and nothing for recruiters.
- 2026-12-15: Task 10 added delivery metrics: `delivery_metrics.py` (pace, filler words and long pauses from Whisper word times), `DeliveryStore` (numbers only, in Redis for 2 hours), `delivery_report.py`, `clip_id` from `/transcribe`, `voice_clips` on `/respond`, the `InterviewSession.delivery` column (migration `7a3d9f2b6c18`), `delivery` in `/feedback`, the "spoken" note for the evaluator (content only, no timing), and on the frontend `clip_id` through `useVoiceAnswer` and `InterviewChat` and the new types in `api.ts`. The feedback card is Task 11.
- 2026-12-02: Task 9 added hands-free answers and voice-activity detection: `voiceActivity.ts` (the rules), `useAudioLevel.ts` (Web Audio measuring and the volume meter), the `stream` and new constraints in `useVoiceRecorder`, the `handsFree` option in `useVoiceAnswer`, the "Hands-free answers" switch and meter in `VoiceControls`, `voice.handsFree` in `useVoiceSettings`, and the wiring in `InterviewChat.tsx` (the microphone opens 300 ms after a question has been read, only for the waiting question, and never sends by itself). No backend change. A hands-free recording uses about 2 s more Whisper quota per answer. Task 12 must gate the auto-open.
- 2026-12-01: Task 8 put voice on the interview screen: `useVoiceSettings`, `voiceMessages`, `useVoiceAnswer` and `VoiceControls` in `frontend/src/voice/`, `candidateAPI.transcribeAnswer`, and the changes to `InterviewChat.tsx`. A microphone under the answer box records, sends the recording to `/transcribe` and adds the words to the answer box to be edited and sent as usual; "Read questions aloud" (off by default, remembered in the browser) reads each new question, a Listen button reads any question again, and a line says when the browser needs a click (with a Play button) or the browser voice was used instead. The microphone is hidden when the server has voice off or speech to text off (`max_recording_seconds` 0), and every voice control is hidden when the settings cannot be loaded. Sending an answer cancels a recording or transcript still under way. The backend got four CORS tests for the browser's preflight of a recording.
- 2026-11-30: Task 7 added `useSpeech` and `speechSupport` in `frontend/src/voice/`, the voice calls of the API client (`getVoiceConfig`, `speakQuestion`), `voiceError` in `shared/errors.ts`, and `GET /api/candidate/voice/config` on the backend (`{enabled, tts_provider, max_recording_seconds}`), so the app can tell whether the server uses Orpheus and how long a recording may be. The browser voice is the default, in pieces of at most 160 characters; the Orpheus clip falls back to the browser voice on any error or after 15 s; a browser that wants a click first sets `blocked` instead of falling back; clips are kept in memory (8 at most) and released when the screen closes. The browser and Orpheus voices clean and split text by the same rules as the server.
- 2026-11-28: Task 6 added the voice recorder: `useVoiceRecorder` and `recorderSupport` in `frontend/src/voice/`. Click to start and stop, a timer, an automatic stop at the maximum (120 s, stopping 0.5 s early), recordings under 0.5 s dropped, the length measured at the click for `X-Audio-Duration`, the microphone always released, and error codes for the screen to turn into messages. Added `jsdom` as a frontend dev dependency for hook tests.
- 2026-11-27: Task 5 added `POST /api/candidate/interview/{id}/speak` (Orpheus text to speech): `wav_audio.py` (Groq's placeholder WAV length, sound check, joining), `tts_service.py` (clean, split at 200 characters, one request per chunk, no retries), `voice_cache.py` (Redis, fail-open), `VoiceService.speak`, the route, the `VOICE_TTS_*` settings, quota reservations of several requests, and `close_tts_client()` on shutdown. The question text comes from the caller's own interview, never from the request. `X-Voice-Cache` and `Retry-After` are exposed through CORS.
- 2026-11-27: Task 4 added `POST /api/candidate/interview/{id}/transcribe` (`voice_service.py`, the route, the `VOICE_MAX_RECORDING_SECONDS` setting and the voice response schemas). The audio is the raw request body, not a multipart upload, so nothing is spooled to disk; every error of the endpoint has one `{code, message, retry_after?}` body; the shared speech client is closed on shutdown.