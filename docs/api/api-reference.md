# API Reference

Reference for the AIR-MIPP backend (FastAPI). It lists every HTTP endpoint,
who may call it, what it accepts and what it returns.

> **Keep this file current.** Any change that adds, removes or alters an endpoint
> (path, method, role, request body, response shape, status code or error message)
> must update this file **in the same commit**. See [Updating this file](#updating-this-file).

Last reviewed: 2026-11-27 (Phase 8, task 5)

---

## Contents

1. [Basics](#1-basics)
2. [Authentication](#2-authentication)
3. [Errors and limits](#3-errors-and-limits)
4. [System endpoints](#4-system-endpoints)
5. [Auth endpoints](#5-auth-endpoints)
6. [Candidate endpoints](#6-candidate-endpoints)
7. [Recruiter endpoints](#7-recruiter-endpoints)
8. [Admin endpoints (stubs)](#8-admin-endpoints-stubs)
9. [Health endpoints](#9-health-endpoints)
10. [Endpoint index](#10-endpoint-index)
11. [Changelog](#11-changelog)
12. [Updating this file](#updating-this-file)

---

## 1. Basics

| Item | Value |
|---|---|
| App | AI Recruitment and Multi-Agent Interview Preparation Platform, version `1.0.0` |
| Local base URL | `http://localhost:8000` |
| Interactive docs (Swagger) | `/api/docs` |
| ReDoc | `/api/redoc` |
| OpenAPI JSON | `/openapi.json` |
| Content type | JSON, except the login form, file uploads and voice recordings (the raw audio is the request body) |
| IDs | UUID strings |

The interactive docs are generated from the code and are always the source of truth for
exact schemas. This file explains behaviour the schema cannot show: roles, ownership,
error messages and limits.

**Route prefixes**

| Prefix | Area | Who can call it |
|---|---|---|
| `/api/auth` | Registration, login, tokens | Anyone (public) |
| `/api/candidate` | Resumes, JDs, scoring, learning plan, mock interviews | Any logged-in user |
| `/api/recruiter` | JD upload, candidate ranking, questions, recommendation | Role `recruiter` |
| `/api/admin` | User management, analytics (stubs) | Role `admin` |
| `/api/health` | Service health | Public |

**Middleware (applies to every request)**

- **CORS:** allowed origins come from `ALLOWED_ORIGINS` (default
  `http://localhost:5173,http://localhost:3000`). Credentials are allowed. The browser
  may read the `X-Voice-Cache` and `Retry-After` response headers.
- **Rate limit:** 100 requests per 60 seconds per client IP, counted in memory per
  process. Over the limit returns `429 {"detail": "Rate limit exceeded"}`.
- **Request logging:** method, path, status and duration are written to the
  `air_mipp` logger. Request bodies are not logged.

---

## 2. Authentication

Protected endpoints need a JWT in the header:

```
Authorization: Bearer <access_token>
```

**Flow**

1. `POST /api/auth/register` creates a user with a role.
2. `POST /api/auth/login` returns an `access_token` and a `refresh_token`.
3. Send the access token on every protected call.
4. When it expires, call `POST /api/auth/refresh` with the refresh token.

**Tokens**

| Item | Value |
|---|---|
| Algorithm | HS256 (`ALGORITHM` env) |
| Claims | `sub` (user id), `exp` |
| Access token lifetime | `ACCESS_TOKEN_EXPIRE_MINUTES`, default 30 |
| Refresh token lifetime | `REFRESH_TOKEN_EXPIRE_DAYS`, default 7 |
| Password hashing | bcrypt |

**Roles:** `candidate`, `recruiter`, `admin`.

- A missing, invalid or expired token returns `401 {"detail": "Invalid or expired token"}`
  with a `WWW-Authenticate: Bearer` header.
- A valid token with the wrong role returns `403 {"detail": "Requires role: <role>"}`.
- Candidate endpoints only check that you are logged in. They scope every query to your
  own user id.

**Known limitation:** logout is stateless. Tokens are not revoked and stay valid until
they expire. Token revocation and secret handling are planned for the security phase
(Phase 11).

---

## 3. Errors and limits

**Error format.** Errors use FastAPI's standard shape:

```json
{ "detail": "Resume not found" }
```

The voice endpoints (`…/transcribe`, `…/speak` and `…/voice/consent`) are the exception: their
errors have an object as `detail` (`{"code", "message", "retry_after"?}`), described with each
endpoint. A missing token on them is still the standard `401` with a plain-string `detail`.

Request validation failures return `422` with `detail` as a list of field errors:

```json
{ "detail": [{ "loc": ["body", "email"], "msg": "value is not a valid email address", "type": "value_error" }] }
```

**Status codes used**

| Code | Meaning here |
|---|---|
| 200 / 201 | Success / created |
| 400 | Bad input (empty file, wrong file type on candidate upload, empty text, nothing to score yet, a message that is not a question to read aloud) |
| 401 | Missing or invalid token, or bad login |
| 403 | Wrong role, or the candidate has not agreed to voice recording (`…/transcribe`, `consent_required`) |
| 404 | Not found, **or not yours** (see below) |
| 409 | Conflict (email already registered, interview already complete, or the voice consent text changed after the app showed it) |
| 413 | Upload too large, a voice recording too large or too long, or a question too long to read aloud |
| 415 | Unsupported file type (recruiter JD upload), or an unsupported voice recording format |
| 422 | Validation error, a file with too little readable text, or a recording with no speech in it |
| 429 | Rate limit exceeded, or a voice limit reached (see `…/transcribe` and `…/speak`) |
| 502 | A spoken question came back silent (`…/speak`) |
| 503 | Voice is switched off, not set up or unavailable (`…/transcribe`, `…/speak`) |

**Ownership returns 404, not 403.** If a resource exists but belongs to someone else, the
API answers `404`, so one user cannot tell whether another user's id exists. An invalid
(non-UUID) id also returns `404`.

**Limits**

| Limit | Value | Where |
|---|---|---|
| Resume upload size | 5 MB (PDF only) | `POST /api/candidate/resume/upload` |
| JD upload size | 5 MB (PDF, `.txt`, `.md`) | `POST /api/recruiter/jd/upload` |
| Minimum text in an uploaded JD | 50 characters | `POST /api/recruiter/jd/upload` |
| Interview length | 6 questions | Mock interview |
| Voice recording length | 120 seconds (`VOICE_MAX_RECORDING_SECONDS`) | `POST /api/candidate/interview/{session_id}/transcribe` |
| Voice recording size | 10 MiB (`VOICE_MAX_AUDIO_BYTES`) | `…/transcribe` |
| Voice use per user | 30 recordings and 900 audio seconds a day (defaults; set in `backend/.env.example`) | `…/transcribe` |
| Spoken questions | 600 characters per user a day, 1,800 for the whole organisation (defaults); one question of at most 600 characters | `…/speak` |
| Candidate pool scanned when ranking | newest 500 candidates | `rank-candidates` |
| Rate limit | 100 requests / 60 s / IP | All routes |

---

## 4. System endpoints

### `GET /`

Public. Returns a pointer to the docs.

```json
{ "message": "AI Recruitment and Multi-Agent Interview Preparation Platform", "docs": "/api/docs" }
```

### `GET /health`

Public. Liveness check for the app itself. Does not touch the database or any
external service. For MCP status see [`GET /api/health/mcp`](#get-apihealthmcp).

```json
{ "status": "healthy", "version": "1.0.0" }
```

---

## 5. Auth endpoints

Prefix `/api/auth`. All public.

### `POST /api/auth/register`

Create a user. Status `201`.

Body (JSON):

| Field | Type | Rules |
|---|---|---|
| `email` | string | Valid email |
| `password` | string | At least 8 characters |
| `role` | string | `candidate`, `recruiter` or `admin`. Default `candidate` |

Response:

```json
{ "message": "User created", "id": "6f1c0c8e-..." }
```

Errors: `409 Email already registered`, `422` validation.

> Note: the endpoint accepts `admin` as a role from a public request. Restricting this is
> a Phase 11 item.

### `POST /api/auth/login`

Log in. The body is **form-encoded** (`application/x-www-form-urlencoded`), not JSON, to
match the OAuth2 password flow. Put the **email in the `username` field**.

| Field | Value |
|---|---|
| `username` | The user's email |
| `password` | The password |

Response:

```json
{
  "access_token": "<jwt>",
  "refresh_token": "<jwt>",
  "token_type": "bearer",
  "role": "candidate"
}
```

Errors: `401 Invalid credentials`.

### `POST /api/auth/refresh`

Exchange a refresh token for a new token pair.

Body (JSON): `{ "refresh_token": "<jwt>" }`

Response: the same shape as login, but `role` is not included.

Errors: `401 Invalid refresh token` or `401 Invalid or expired refresh token`.

### `POST /api/auth/logout`

Body (JSON): `{ "token": "<jwt>" }`

Response: `{ "message": "Logged out" }`

Stateless: the server does not revoke the token. The client must discard it.

---

## 6. Candidate endpoints

Prefix `/api/candidate`. Requires a valid token (any role). Everything is scoped to the
caller. Other users' resources return `404`.

### Resumes

#### `POST /api/candidate/resume/upload`

Upload and parse a resume. Status `201`. Body: `multipart/form-data`, a PDF file.

Response (`ResumeUploadResponse`):

| Field | Type | Notes |
|---|---|---|
| `resume_id` | string | |
| `parsed_data` | object | Structured resume (name, skills, experience, education, ...) |
| `file_path` | string | Stored file location on the server |
| `parse_error` | string or null | Set when the AI parse failed and a fallback was stored |

Errors:

| Code | Message |
|---|---|
| 400 | `Only PDF files are accepted` |
| 400 | `Uploaded file is empty` |
| 400 | `Could not extract text from PDF. Is it a scanned image? ...` |
| 400 | `Could not read PDF: ...` |
| 413 | `File exceeds N MB limit` (5 MB) |

#### `GET /api/candidate/resumes`

List your resumes. Returns `ResumeSummary[]`:

```json
[{ "resume_id": "...", "name": "Jane Doe", "ats_score": 78, "created_at": "2026-11-09T10:00:00Z" }]
```

#### `GET /api/candidate/resume/{resume_id}`

One resume. Returns `ResumeDetail`: `resume_id`, `parsed_data`, `file_path`,
`ats_score`, `created_at`. Error: `404 Resume not found`.

### Job descriptions (candidate side)

#### `POST /api/candidate/jd`

Save a job description you want to apply for. Status `201`.

Body (JSON):

| Field | Rules |
|---|---|
| `title` | 1 to 200 characters |
| `raw_text` | At least 20 characters |

Response (`JDUploadResponse`): `jd_id`, `parsed_data`, `parse_error`.

Errors: `400 JD text cannot be empty`, `422` validation.

#### `GET /api/candidate/jds`

List your saved JDs. Returns `JDSummary[]`: `jd_id`, `title`, `created_at`.

### Analysis (resume vs JD)

All three take the same query parameters and need a resume and a JD that both belong to
you.

| Parameter | Type |
|---|---|
| `resume_id` | string (UUID) |
| `jd_id` | string (UUID) |

#### `GET /api/candidate/ats-score`

Response (`ATSScoreResponse`):

| Field | Type |
|---|---|
| `resume_id`, `jd_id` | string |
| `ats_score` | number, 0 to 100 |
| `missing_keywords` | string[] |
| `matching_keywords` | string[] |
| `formatting_issues` | string[] |
| `recommendations` | string[] |
| `summary` | string |

#### `GET /api/candidate/skill-gap`

Response (`SkillGapResponse`): `resume_id`, `jd_id`, `missing_skills`,
`matching_skills`, `gap_percentage` (0 to 100).

#### `GET /api/candidate/learning-plan`

Response (`LearningPlanResponse`):

```json
{
  "resume_id": "...",
  "jd_id": "...",
  "target_role": "Data Analyst",
  "weeks": [
    {
      "week": 1,
      "topic": "SQL joins",
      "tasks": ["..."],
      "resources": [{ "title": "...", "url": "https://...", "type": "article" }],
      "estimated_hours": 6
    }
  ],
  "summary": "...",
  "sources": [
    {
      "title": "SQL joins",
      "url": "https://example.com/sql-joins",
      "licence": "link-only",
      "attribution": "SQL joins (example.com)"
    }
  ],
  "notice": null
}
```

`sources` lists the reviewed pages the plan links to, each with its credit line. `notice` is set (and `sources` is empty) when the plan links to no reviewed page, and says that the plan comes from general knowledge. A resource with no `url` is a general suggestion.

### Mock interview

A session has at most 6 questions. The flow is: start, then respond repeatedly, then
fetch feedback. A candidate who prefers to speak can send a recording to `…/transcribe`
first, edit the text it returns, and send that text through `…/respond`, together with the
`clip_id` of the recording (`voice_clips`). The feedback then also shows how the spoken answers
were delivered.

#### `POST /api/candidate/interview/start`

Body (JSON): `company` and `role`, each 1 to 100 characters and not blank.

Response (`InterviewStartResponse`):

```json
{
  "session_id": "...",
  "question": "Tell me about ...",
  "question_number": 1,
  "max_questions": 6,
  "sources": [
    {
      "title": "Behavioral interview guide",
      "url": "https://example.com/behavioral",
      "licence": "CC BY-NC-SA 4.0",
      "attribution": "Behavioral interview guide (example.com)"
    }
  ],
  "notice": null
}
```

`sources` lists the reviewed pages the opening question could have drawn on. `notice` is set (and `sources` is empty) when no reviewed material was used, and says that the question comes from general knowledge. Both are saved with the session.

#### `GET /api/candidate/interview/{session_id}`

Full session state (`InterviewSessionResponse`): `session_id`, `company`, `role`,
`messages` (each `{role: "interviewer" | "candidate", content}`), `question_number`,
`max_questions`, `session_complete`, `feedback_ready`, and the `sources` and `notice`
saved when the interview started (same shape as in the start response). A session
started before they were saved returns `"sources": []` and `"notice": null`.

Error: `404 Interview session not found.` (also for another user's session or an
invalid id).

#### `POST /api/candidate/interview/{session_id}/respond`

Body (JSON): `{ "response": "<answer>", "voice_clips": ["<clip_id>"] }`.

| Field | Required | Notes |
|---|---|---|
| `response` | yes | The answer, 1 to 4000 characters |
| `voice_clips` | no | The `clip_id`s that `…/transcribe` returned for the recordings this answer was spoken in: at most 10, each at most 64 characters. Leave it out for a typed answer. The server looks up the delivery numbers (pace, filler words, long pauses) that these ids name, adds them together and saves them for this answer. An id that is unknown, expired, already used or from another interview is ignored: it never stops the answer from being sent |

Response (`InterviewRespondResponse`): `question` (the next question), `session_complete`,
`question_number`, `max_questions`. It carries no delivery numbers.

Errors:

| Code | Message |
|---|---|
| 400 | `Response must not be empty.` |
| 404 | `Interview session not found.` |
| 409 | `This interview is already complete — view your feedback.` |
| 422 | The body is not valid, for example more than 10 `voice_clips`, or an id of more than 64 characters |

The delivery numbers are kept only after the answer is saved, so a request that fails can be
sent again with the same `voice_clips`. Keeping them is an extra: if it fails, the answer is
still saved and the interview goes on.

#### `POST /api/candidate/interview/{session_id}/transcribe`

Turns one spoken answer into text (Phase 8). The text is only returned: it is **not** saved
and not sent to the interviewer. The candidate edits it and sends it through `…/respond`.
The audio is never stored.

Request: the recording itself as the **raw request body** (not multipart).

| Header | Required | Notes |
|---|---|---|
| `Authorization` | yes | `Bearer <access token>` |
| `Content-Type` | yes | The recording's type: `audio/webm` (a codec suffix such as `;codecs=opus` is fine), `audio/ogg`, `audio/mp4`, `audio/mpeg`, `audio/wav` or `audio/flac` |
| `X-Audio-Duration` | no | Length in seconds as the browser measured it. Used to reserve the right amount of the voice limit. A value that is not a positive number is ignored |

Response `200` (`TranscribeResponse`):

```json
{
  "text": "I would start by checking the logs and the recent deploys.",
  "audio_seconds": 8.08,
  "remaining": { "requests": 9, "seconds": 890 },
  "clip_id": "9f2c4a7e1b6d4e0a8c35d2f1b7a60e94"
}
```

| Field | Type | Notes |
|---|---|---|
| `text` | string | What was said. Never empty |
| `audio_seconds` | number or null | Length of the recording as measured by the speech service |
| `remaining` | object or null | What this user can still use now: the lowest of their own and the organisation's room (`requests`, `seconds`). `null` when the counters cannot be read; the text is still valid |
| `clip_id` | string or null | A name for the delivery numbers the server kept for this recording (pace, filler words, long pauses): 32 lower-case hex characters. It holds no numbers. The app sends it back with the answer through `…/respond`, in `voice_clips`. `null` when nothing was kept: Groq sent no word times, or the numbers could not be stored. The text is still valid. Older clients can ignore the field |

Errors. Every one has `detail = {"code", "message"}`, plus `retry_after` (whole seconds) and a
`Retry-After` header when the wait is known. `message` is short, safe to show, and points the
candidate to typing.

| Code | `detail.code` | When |
|---|---|---|
| 400 | `audio_rejected` | Empty body, or audio that could not be read |
| 403 | `consent_required` | The candidate has not agreed to record their voice for the text in force now (see `…/voice/consent`). Nothing is read, sent or counted |
| 404 | `not_found` | Unknown or invalid id, **or not your interview** |
| 409 | `interview_complete` | The interview is already complete |
| 413 | `audio_rejected` | Body larger than `VOICE_MAX_AUDIO_BYTES` (checked from `Content-Length` before reading, or while it streams in) |
| 413 | `too_long` | `X-Audio-Duration` is more than 2 seconds over the longest allowed answer (120 s) |
| 415 | `audio_rejected` | Recording format not supported |
| 422 | `no_speech` | Silence, noise or a made-up filler answer. The recording still counts against the limit, because Groq processed it |
| 429 | `user_daily` | This user has used today's allowance |
| 429 | `org_daily`, `org_hourly`, `org_minute` | The organisation's allowance is used for that window |
| 429 | `rate_limited` | Groq is busy; `retry_after` is Groq's wait (60 s when it gave none) |
| 429 | `cooldown` | Groq was busy a moment ago; calls wait without reaching it |
| 503 | `disabled` | `VOICE_ENABLED=false`, or `VOICE_MAX_RECORDING_SECONDS=0` |
| 503 | `unavailable` | Speech service down or timed out, or the limit counters could not be reached (the call is refused, not allowed unchecked) |
| 503 | `not_configured` | No Groq key, or Groq rejected it |

Notes:

- Ownership, "still open" and the candidate's consent are checked before the audio is read, in
  that order, so another user's interview, a finished one and a candidate who has not agreed use
  no quota and send nothing to Groq. If the consent cannot be read (a database error), the call
  fails with a server error and is not allowed through unchecked.
- Refused calls (400, 404, 409, 413 and the limit errors) never reach Groq. A call that fails
  at Groq for any reason other than "no speech" does not use the user's allowance.
- Delivery numbers (Phase 8, task 10): the server measures pace, filler words and long pauses
  from the word times Groq returns, and keeps **only those numbers** for 2 hours
  (`VOICE_DELIVERY_TTL_SECONDS`), under the interview and the `clip_id`. No audio, text or
  word-by-word times are kept. A `clip_id` works once, and only for the interview it came
  from. The numbers never change a score. If they cannot be worked out or stored, the call
  still succeeds with `clip_id: null`.
- Example (replace `$TOKEN` and `$SESSION_ID`):

```
curl -X POST "http://localhost:8000/api/candidate/interview/$SESSION_ID/transcribe" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: audio/wav" -H "X-Audio-Duration: 8" \
  --data-binary @answer.wav
```

#### `POST /api/candidate/interview/{session_id}/speak`

Reads one of the interviewer's questions aloud with Groq Orpheus (Phase 8). It works only
when the server has `VOICE_TTS_PROVIDER=orpheus`; otherwise the app reads questions with the
browser's own voice and does not call it (the endpoint then answers `503 tts_off`). The audio
is not stored in the database: a made clip is kept in a short-lived cache (3 days by default)
and handed to anyone who asks for the same question, which costs no quota. The text always
comes from the caller's own interview, never from the request.

Request: JSON, and the body is optional.

| Field | Type | Notes |
|---|---|---|
| `message_index` | integer 0 to 99, or `null` | Position of the question in the `messages` list that `GET …/{session_id}` returns. It must be an interviewer message. Left out (or no body at all), the latest interviewer question is read. A string, a boolean or a decimal is a `422` |

Response `200`: the question as a WAV file (`Content-Type: audio/wav`, 24 kHz, mono, 16-bit).

| Header | Value |
|---|---|
| `X-Voice-Cache` | `hit`: no new Groq call was made for this request (the clip was in the cache, or another request had just started making it). `miss`: the clip was just made |
| `Cache-Control` | `private, no-store`. The app keeps its own copy of a clip in memory |

Errors. Every one has `detail = {"code", "message"}`, plus `retry_after` (whole seconds) and a
`Retry-After` header when the wait is known. `message` is short, safe to show, and points the
candidate to reading the question on the screen. (A body that fails validation is the
standard FastAPI `422` with a list in `detail`.)

| Code | `detail.code` | When |
|---|---|---|
| 400 | `not_a_question` | `message_index` is the candidate's own message |
| 400 | `text_rejected` | The question has nothing to read aloud (for example only symbols), or Groq refused the text |
| 404 | `not_found` | Unknown or invalid id, **or not your interview** |
| 404 | `question_not_found` | No such message, or the interview has no interviewer question yet |
| 409 | `interview_complete` | The interview is already complete |
| 413 | `text_rejected` | The question is longer than 600 characters once cleaned |
| 429 | `user_daily` | This user has used today's allowance of spoken characters |
| 429 | `org_daily`, `org_minute` | The organisation's allowance is used for that window |
| 429 | `rate_limited` | Groq is busy; `retry_after` is Groq's wait (60 s when it gave none) |
| 429 | `cooldown` | Groq was busy a moment ago; calls wait without reaching it |
| 502 | `silent_audio` | Orpheus answered, but the clip had almost no sound. It is not returned or cached, and Groq still counted its characters |
| 503 | `tts_off` | `VOICE_TTS_PROVIDER` is not `orpheus` |
| 503 | `disabled` | `VOICE_ENABLED=false` |
| 503 | `unavailable` | Orpheus down or timed out, an unreadable reply, or the limit counters could not be reached |
| 503 | `not_configured` | No Groq key, Groq rejected it, or the Orpheus terms are not accepted in the Groq console |

Notes:

- A cache hit is served even when the user's allowance is used up, or during a cool-down,
  because it makes no Groq call.
- A question of more than 200 characters is sent to Groq in several requests (Orpheus accepts
  200 characters at most per request) and joined into one clip. Each request counts against
  the organisation's request limits.
- Ownership and "still open" are checked before anything else, so another user's interview
  and a finished one use no quota.
- Example (replace `$TOKEN` and `$SESSION_ID`):

```
curl -X POST "http://localhost:8000/api/candidate/interview/$SESSION_ID/speak" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"message_index": 0}' -o question.wav -D -
```

#### `GET /api/candidate/interview/{session_id}/feedback`

Response (`InterviewFeedbackResponse`): `scores` (object), `overall_score`,
`strengths`, `improvements`, `summary`, `parse_error`, `delivery`.

Feedback is generated once and cached on the session. Later calls return the same
result.

`delivery` is `null` when no answer was spoken (or the numbers could not be kept). Otherwise:

```json
{
  "answers_spoken": 2,
  "answers_total": 6,
  "overall": {
    "words": 150, "speaking_seconds": 62.4, "pace_wpm": 144,
    "fillers": { "um": 3, "you know": 1 }, "filler_count": 4, "filler_per_100": 2.7,
    "long_pauses": 2, "longest_pause_seconds": 2.8
  },
  "per_answer": [
    { "answer": 1, "words": 100, "speaking_seconds": 40.1, "pace_wpm": 150,
      "fillers": { "um": 3 }, "filler_count": 3, "filler_per_100": 3.0,
      "long_pauses": 1, "longest_pause_seconds": 2.8 }
  ]
}
```

| Field | Notes |
|---|---|
| `answers_spoken`, `answers_total` | How many of the candidate's answers were spoken, and how many were given |
| `overall` | The spoken answers added together. Pace is worked out again from the totals, so a long answer counts for more than a short one |
| `per_answer` | One item for each spoken answer, in order. `answer` is its number in the interview (1 is the first) |
| `words`, `speaking_seconds` | Words said, and the time from the first word to the last |
| `pace_wpm` | Words a minute. `null` for fewer than 10 words or under 5 seconds, or when the times are not believable (above 400) |
| `fillers`, `filler_count`, `filler_per_100` | Filler words by name (um, uh, er, ah, hmm, basically, literally, you know, I mean), their total, and the total for every 100 words. English only. Whisper often leaves "um" and "uh" out, so these are a lower bound |
| `long_pauses`, `longest_pause_seconds` | Gaps of at least 1.5 seconds between two words, and the longest gap (`null` with fewer than two words) |

The delivery numbers are for the candidate to read. They **never change a score**, and the
evaluator never sees them: it is only told which answers were spoken, so that words the speech
recognition got wrong are not scored as the candidate's mistakes. The numbers are approximate:
they come from word times that Whisper estimates.

Errors: `400 Answer at least one question before requesting feedback.`,
`404 Interview session not found.`

### Voice settings

#### `GET /api/candidate/voice/config`

The voice settings that the app must follow, read once when the interview screen opens
(Phase 8). Needs sign-in. It holds no key and no limit number. Everything in it is the same for
every signed-in user except `consent`, which is the caller's own agreement to voice recording.
It uses no Redis and no Groq, so it works even when the voice allowance is used up.

Response `200` (`VoiceConfigResponse`):

| Field | Type | Notes |
|---|---|---|
| `enabled` | boolean | `false` when the server has `VOICE_ENABLED=false`: the app hides the voice controls, and typing still works |
| `tts_provider` | `"browser"` or `"orpheus"` | Who reads the interviewer's questions: `browser` is the browser's own voice (the app does not call `…/speak`), `orpheus` is the clip from `…/speak`. An unknown `VOICE_TTS_PROVIDER` is reported as `browser` |
| `max_recording_seconds` | integer | The longest recording `…/transcribe` accepts (`VOICE_MAX_RECORDING_SECONDS`, 120 by default). `0` means that speech to text is switched off, so the app should not offer the microphone |
| `consent` | object | Where this candidate's agreement to record their voice stands (below). Without it `…/transcribe` answers `403 consent_required`, so the app asks before it shows the microphone. Older clients can ignore the field |

`consent` (`VoiceConsentStatus`, also the body of the two consent calls below):

| Field | Type | Notes |
|---|---|---|
| `given` | boolean | `true` only for an agreement to the text in force now |
| `version` | string | The version of the consent text in force now (`VOICE_CONSENT_VERSION`). `POST …/voice/consent` must send the version the candidate was shown |
| `accepted_at` | string or null | When it was given (UTC, ISO 8601, ending in `Z`). `null` when not given |
| `outdated` | boolean | `true` when the candidate agreed to an older text, so the app asks again and can say that the text has changed |

Errors: `401` without a valid token. Other methods answer `405`.

Example (replace `$TOKEN`):

```
curl -s http://localhost:8000/api/candidate/voice/config -H "Authorization: Bearer $TOKEN"
# {"enabled":true,"tts_provider":"browser","max_recording_seconds":120,
#  "consent":{"given":false,"version":"2026-12-v1","accepted_at":null,"outdated":false}}
```

#### `POST /api/candidate/voice/consent`

Agree to record your voice for spoken answers (Phase 8, task 12). What the candidate agrees to:
the recording goes to our server and from there to Groq, which turns it into text; the
recording is not stored; the text becomes the answer like a typed one; the delivery numbers
(pace, filler words, pauses) are kept with the interview as numbers only.

Body (JSON): `{ "version": "<the version the app showed>" }`: 1 to 64 characters; take it from
`consent.version` of `GET …/voice/config`.

Response `200` (`VoiceConsentStatus`, above). Agreeing again for the same version keeps the first
`accepted_at`.

Errors (the voice error body `{"code", "message"}`):

| Code | `detail.code` | When |
|---|---|---|
| 404 | `not_found` | The signed-in user no longer exists |
| 409 | `consent_version_changed` | The version is not the one in force: the text changed after the app showed it. Nothing is saved; the app reads the config again and shows the new text |
| 422 | (standard) | `version` is missing, empty, longer than 64 characters or not text |

#### `DELETE /api/candidate/voice/consent`

Withdraw the agreement. New recordings are refused at once (`403 consent_required`). Answers and
delivery numbers that were already saved stay with their interview, as typed answers do. Safe
to repeat: withdrawing when nothing was agreed is also `200`.

Response `200` (`VoiceConsentStatus`, with `given: false`). Errors: `404 not_found`.

Reading questions aloud (`…/speak`) and typing answers need no consent: nothing of the
candidate's voice is involved.

---

## 7. Recruiter endpoints

Prefix `/api/recruiter`. Requires role `recruiter`. A recruiter only sees their own JDs.
Another recruiter's JD returns `404 JD not found`.

#### `POST /api/recruiter/jd/upload`

Upload a JD file. Status `201`. Body: `multipart/form-data`. Accepts PDF, `.txt` or `.md`
(the 415 message mentions only PDF and `.txt`).

Response (`JDUploadResponse`): `jd_id`, `parsed_data`, `parse_error`. The title is taken
from the analysed text.

Errors:

| Code | Message |
|---|---|
| 400 | `The uploaded file is empty` |
| 413 | `File is too large (limit N MB)` (5 MB) |
| 415 | `Unsupported file type. Upload a PDF or a .txt file.` |
| 422 | `Could not find enough text in this file. If it is a scanned PDF, upload a text-based copy instead.` (fewer than 50 characters) |
| 422 | `Could not read this PDF. It may be corrupted or password protected.` |

#### `GET /api/recruiter/jds`

List your JDs. Returns `JDSummary[]`: `jd_id`, `title`, `created_at`.

#### `POST /api/recruiter/jd/{jd_id}/rank-candidates`

Score and rank the candidate pool against a JD. The pool is the latest parsed resume of
each candidate user (newest 500). Users with no parsed resume are skipped.

Body (JSON, optional): `{ "top_n": 10 }`, where `top_n` is 1 to 100.

Response (`CandidateRankingResponse`):

```json
{
  "jd_id": "...",
  "jd_title": "Backend Engineer",
  "total_candidates": 42,
  "ranked_candidates": [
    {
      "rank": 1,
      "candidate_id": "...",
      "resume_id": "...",
      "name": "Jane Doe",
      "match_score": 84.5,
      "skill_match": 0.9,
      "experience_match": 0.8,
      "semantic_match": 0.85,
      "semantic_available": true,
      "matching_skills": ["python"],
      "missing_skills": ["kubernetes"],
      "matching_preferred": ["docker"],
      "summary": "...",
      "interview_score": 7.5
    }
  ]
}
```

`interview_score` (0 to 10) is the candidate's latest usable mock-interview score and is
`null` when they have none. `semantic_available` is `false` when the vector search was
unavailable and the score fell back to skills and experience only.

Errors: `404 JD not found`, `422 This JD could not be analysed. Please upload it again.`

#### `GET /api/recruiter/jd/{jd_id}/questions/{candidate_id}`

Interview questions tailored to one candidate and this JD.

Response (`RecruiterQuestionsResponse`): `jd_id`, `candidate_id`, `questions`
(each `{question, category, difficulty, rationale}`), `parse_error`.

Errors: `404 JD not found`, `404 Candidate not found`,
`422 This JD could not be analysed. Please upload it again.`

#### `GET /api/recruiter/jd/{jd_id}/recommendation/{candidate_id}`

A hiring recommendation for one candidate against this JD.

Response (`HiringRecommendationResponse`):

| Field | Type |
|---|---|
| `jd_id`, `candidate_id` | string |
| `recommendation` | `HIRE`, `CONSIDER` or `REJECT` |
| `confidence` | number, 0 to 100 |
| `combined_score` | number |
| `match_score` | number |
| `interview_score` | number or null |
| `flags` | string[] |
| `reasoning` | string |
| `strengths` | string[] |
| `risks` | string[] |
| `reasoning_source` | `llm` or `template` |

`reasoning_source` is `template` when the model was unavailable and a rule-based
explanation was used. The recommendation is decision support for a human, not an
automated decision.

Errors: `404 JD not found`, `404 Candidate not found`,
`422 This JD could not be analysed. Please upload it again.`

---

## 8. Admin endpoints (stubs)

Prefix `/api/admin`. Requires role `admin`.

> **These three endpoints are placeholders.** They return fixed values and do not read or
> change any data. Do not build features on them until they are implemented.

| Method and path | Current behaviour |
|---|---|
| `GET /api/admin/users` | Returns `{"users": []}` |
| `GET /api/admin/analytics` | Returns `{"analytics": {}}` |
| `DELETE /api/admin/users/{user_id}` | Returns `{"message": "User <id> deleted"}`. **Nothing is deleted.** |

---

## 9. Health endpoints

### `GET /api/health/mcp`

Public. Status of the MCP gateway and its configured servers. Always returns HTTP `200`;
read the `status` field instead. The result is cached for 10 seconds. It never includes
URLs, keys or tool results.

Response:

```json
{
  "status": "ok",
  "servers": {
    "fetch": { "status": "ok", "latency_ms": 120, "...": "per-server counts" }
  }
}
```

`status` values:

| Value | Meaning |
|---|---|
| `ok` | All enabled servers are healthy |
| `degraded` | At least one enabled server is failing |
| `no_servers_enabled` | The registry has no enabled servers |
| `misconfigured` | The registry file could not be loaded or is invalid |

See `docs/architecture/mcp.md` for the gateway design.

---

## 10. Endpoint index

| Method | Path | Auth | Section |
|---|---|---|---|
| GET | `/` | Public | [4](#4-system-endpoints) |
| GET | `/health` | Public | [4](#4-system-endpoints) |
| POST | `/api/auth/register` | Public | [5](#5-auth-endpoints) |
| POST | `/api/auth/login` | Public | [5](#5-auth-endpoints) |
| POST | `/api/auth/refresh` | Public | [5](#5-auth-endpoints) |
| POST | `/api/auth/logout` | Public | [5](#5-auth-endpoints) |
| POST | `/api/candidate/resume/upload` | Logged in | [6](#6-candidate-endpoints) |
| GET | `/api/candidate/resumes` | Logged in | [6](#6-candidate-endpoints) |
| GET | `/api/candidate/resume/{resume_id}` | Logged in | [6](#6-candidate-endpoints) |
| POST | `/api/candidate/jd` | Logged in | [6](#6-candidate-endpoints) |
| GET | `/api/candidate/jds` | Logged in | [6](#6-candidate-endpoints) |
| GET | `/api/candidate/ats-score` | Logged in | [6](#6-candidate-endpoints) |
| GET | `/api/candidate/skill-gap` | Logged in | [6](#6-candidate-endpoints) |
| GET | `/api/candidate/learning-plan` | Logged in | [6](#6-candidate-endpoints) |
| POST | `/api/candidate/interview/start` | Logged in | [6](#6-candidate-endpoints) |
| GET | `/api/candidate/interview/{session_id}` | Logged in | [6](#6-candidate-endpoints) |
| POST | `/api/candidate/interview/{session_id}/respond` | Logged in | [6](#6-candidate-endpoints) |
| POST | `/api/candidate/interview/{session_id}/transcribe` | Logged in | [6](#6-candidate-endpoints) |
| POST | `/api/candidate/interview/{session_id}/speak` | Logged in | [6](#6-candidate-endpoints) |
| GET | `/api/candidate/voice/config` | Logged in | [6](#6-candidate-endpoints) |
| POST | `/api/candidate/voice/consent` | Logged in | [6](#6-candidate-endpoints) |
| DELETE | `/api/candidate/voice/consent` | Logged in | [6](#6-candidate-endpoints) |
| GET | `/api/candidate/interview/{session_id}/feedback` | Logged in | [6](#6-candidate-endpoints) |
| POST | `/api/recruiter/jd/upload` | `recruiter` | [7](#7-recruiter-endpoints) |
| GET | `/api/recruiter/jds` | `recruiter` | [7](#7-recruiter-endpoints) |
| POST | `/api/recruiter/jd/{jd_id}/rank-candidates` | `recruiter` | [7](#7-recruiter-endpoints) |
| GET | `/api/recruiter/jd/{jd_id}/questions/{candidate_id}` | `recruiter` | [7](#7-recruiter-endpoints) |
| GET | `/api/recruiter/jd/{jd_id}/recommendation/{candidate_id}` | `recruiter` | [7](#7-recruiter-endpoints) |
| GET | `/api/admin/users` | `admin` (stub) | [8](#8-admin-endpoints-stubs) |
| GET | `/api/admin/analytics` | `admin` (stub) | [8](#8-admin-endpoints-stubs) |
| DELETE | `/api/admin/users/{user_id}` | `admin` (stub) | [8](#8-admin-endpoints-stubs) |
| GET | `/api/health/mcp` | Public | [9](#9-health-endpoints) |

Total: 32 endpoints (3 of them admin stubs).

---

## 11. Changelog

Newest first. Add one line per API change.

| Date | Phase | Change |
|---|---|---|
| 2026-12-17 | 8 | Voice consent (task 12). New `POST` and `DELETE /api/candidate/voice/consent` (agree to, or withdraw, voice recording; total now 32). `GET …/voice/config` returns a new `consent` object. `POST …/transcribe` answers a new `403 consent_required` until the candidate has agreed, before reading or sending anything. The 403 and 409 rows of the status table and the voice error format now cover the consent calls. Older clients keep working, except that `…/transcribe` is refused until the candidate has agreed. |
| 2026-12-15 | 8 | `POST /api/candidate/interview/{session_id}/respond` accepts an optional `voice_clips` list (up to 10 `clip_id`s from `…/transcribe`), and `GET /api/candidate/interview/{session_id}/feedback` returns a new `delivery` object (pace, filler words, long pauses of the spoken answers; `null` when nothing was spoken). Both are backwards compatible: a body without `voice_clips` works as before, and older clients can ignore `delivery`. New 422 case on `…/respond` for a bad `voice_clips`. |
| 2026-12-15 | 8 | `POST /api/candidate/interview/{session_id}/transcribe` now also returns `clip_id` (string or null), a name for the delivery numbers (pace, filler words, long pauses) the server kept for the recording. Backwards compatible: the other fields are unchanged and older clients can ignore it. |
| 2026-11-30 | 8 | Added `GET /api/candidate/voice/config` (whether voice is on, which voice reads questions, the longest recording; total now 30). Needs sign-in, holds nothing secret, uses no Redis or Groq. |
| 2026-11-27 | 8 | Added `POST /api/candidate/interview/{session_id}/speak` (an interviewer question as a WAV file, Orpheus, cached; total now 29). Returns audio, not JSON; errors use the same `{code, message, retry_after?}` object. New 502 status; the browser may read `X-Voice-Cache` and `Retry-After`. |
| 2026-11-27 | 8 | Added `POST /api/candidate/interview/{session_id}/transcribe` (voice answer to text; the index total is corrected to 28). Its errors use an object `detail` with a `code`. New 503 status and voice limits documented. |
| 2026-11-09 | 6 | Added this reference. Documents all existing endpoints. |
| Phase 6 | 6 | Added `GET /api/health/mcp` (MCP gateway health). |
| Phase 5 | 5 | Added recruiter endpoints: JD upload, JD list, rank candidates, interview questions, hiring recommendation. |
| Phase 4 | 4 | Added mock interview endpoints (start, session, respond, feedback). |
| Phase 3 | 3 | Added candidate analysis endpoints (ATS score, skill gap, learning plan) and candidate JD endpoints. |
| Phase 2 | 2 | Added resume upload, list and detail. |
| Phase 1 | 1 | Added auth endpoints, admin stubs, `/` and `/health`. |

The phase for older rows is approximate. Check `git log` if you need exact dates.

---

## Updating this file

Do this whenever an endpoint changes:

1. **New endpoint:** add a section under the right prefix with method, path, role, request
   fields and limits, response fields, and every error message the code can raise. Add a
   row to the [Endpoint index](#10-endpoint-index) and update the total.
2. **Changed endpoint:** edit its section and add a changelog row describing what changed
   (especially anything that breaks existing clients).
3. **Removed endpoint:** delete its section and index row, and add a changelog row.
4. **Always:** update "Last reviewed" at the top and the changelog.
5. **Check against the code:** compare with the route file, the schema in
   `backend/app/database/schemas.py` and the service that raises the errors. Copy error
   messages exactly. If you are not sure of a value, check the code or `/api/docs`
   instead of guessing.
6. **Same commit:** the doc change goes in the same commit as the code change, so a
   reviewer sees both together.

Do not put real tokens, passwords, API keys or real user data in the examples.