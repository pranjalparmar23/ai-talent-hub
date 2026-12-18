"""Route-level tests for the voice consent (Phase 8, task 12).

Covers GET /api/candidate/voice/config (which now says where the candidate's agreement
stands), POST and DELETE /api/candidate/voice/consent, and the check that
POST /interview/{id}/transcribe makes before it reads or sends anything.

What is real: the app and its middleware, InterviewService (in-memory storage),
VoiceService and the quota counters (fake Redis and clock) and VoiceConsentService (its
database methods replaced by a dictionary). What is fake: Groq, so nothing here uses the
network or a key.
"""

import uuid
from pathlib import Path

import pytest
import pytest_asyncio
from fastapi import HTTPException
from httpx import ASGITransport, AsyncClient

from app.main import app
from app.middleware import rate_limit
from app.middleware.auth import get_current_user
from app.services import voice_consent as vc
from app.services.interview_service import InterviewService
from app.services.voice_cache import ClipCache
from app.services.voice_consent import DEFAULT_CONSENT_VERSION, VoiceConsentService
from app.services.voice_quota_service import VoiceLimits, VoiceQuotaService
from app.services.voice_service import VoiceService
from tests.unit.api.test_transcribe_routes import (
    AUDIO,
    CAP,
    OTHER_USER_ID,
    START,
    TYPE,
    USER_ID,
    _interview_service,
    candidate,
    finish_the_interview,
    nothing_was_counted,
)
from tests.unit.services.test_delivery_store import StoreRedis
from tests.unit.services.test_voice_consent import (
    NOW,
    Users,
    memory_consent,
    users_who_agreed,
)
from tests.unit.services.test_voice_quota_service import FakeClock
from tests.unit.services.test_voice_service import CLIP, FakeSpeech, FakeTts

pytestmark = pytest.mark.asyncio

CONFIG = "/api/candidate/voice/config"
CONSENT = "/api/candidate/voice/consent"
ME = uuid.UUID(USER_ID)
OLD = "2026-01-old"


def transcribe_url(session_id: str) -> str:
    return f"/api/candidate/interview/{session_id}/transcribe"


# ── Fixtures ──────────────────────────────────────────────────────────────────


@pytest.fixture(autouse=True)
def settings(monkeypatch):
    monkeypatch.delenv("VOICE_CONSENT_VERSION", raising=False)


@pytest.fixture(autouse=True)
def no_clips_in_flight():
    from app.services import voice_service

    voice_service._inflight.clear()
    yield
    voice_service._inflight.clear()


@pytest.fixture
def redis():
    return StoreRedis(FakeClock())


@pytest.fixture
def voice(redis):
    service = VoiceService()
    service.tts_provider = "orpheus"
    service.tts = FakeTts(redis)
    service.speech = FakeSpeech(redis)
    service.speech.max_audio_bytes = CAP
    service.cache = ClipCache()
    service.cache.client = redis
    service.quota = VoiceQuotaService()
    service.quota.client = redis
    service.quota.clock = redis.clock
    service.quota.limits = VoiceLimits()
    service.delivery.client = redis
    return service


@pytest.fixture
def interviews(monkeypatch, redis):
    return _interview_service(monkeypatch, redis)


@pytest.fixture
def users() -> Users:
    """This candidate exists and has not agreed; another candidate has."""
    table = users_who_agreed(OTHER_USER_ID)
    table.rows[ME] = [None, None]
    return table


@pytest.fixture
def consent(users):
    return memory_consent(users)


@pytest_asyncio.fixture
async def client(interviews, voice, consent):
    """The real app, signed in as USER_ID, who has not agreed yet."""
    rate_limit._request_counts.clear()
    app.dependency_overrides[InterviewService] = lambda: interviews
    app.dependency_overrides[VoiceService] = lambda: voice
    app.dependency_overrides[VoiceConsentService] = lambda: consent
    app.dependency_overrides[get_current_user] = lambda: candidate(USER_ID)
    try:
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://test"
        ) as ac:
            yield ac
    finally:
        for dependency in (
            InterviewService,
            VoiceService,
            VoiceConsentService,
            get_current_user,
        ):
            app.dependency_overrides.pop(dependency, None)


@pytest_asyncio.fixture
async def session_id(client) -> str:
    response = await client.post("/api/candidate/interview/start", json=START)
    assert response.status_code == 200, response.text
    return response.json()["session_id"]


async def send(client, session_id, body=AUDIO):
    return await client.post(
        transcribe_url(session_id), content=body, headers={"Content-Type": TYPE}
    )


def detail(response) -> dict:
    body = response.json()["detail"]
    assert isinstance(body, dict), body
    assert set(body) <= {"code", "message", "retry_after"}
    assert body["code"] and body["message"]
    return body


async def agree(client):
    response = await client.post(CONSENT, json={"version": DEFAULT_CONSENT_VERSION})
    assert response.status_code == 200, response.text
    return response


# ── GET /voice/config ─────────────────────────────────────────────────────────


class TestConfig:
    async def test_it_says_the_candidate_has_not_agreed(self, client):
        response = await client.get(CONFIG)

        assert response.status_code == 200, response.text
        assert response.json()["consent"] == {
            "given": False,
            "version": DEFAULT_CONSENT_VERSION,
            "accepted_at": None,
            "outdated": False,
        }

    async def test_it_still_gives_the_voice_settings(self, client):
        body = (await client.get(CONFIG)).json()

        assert body["enabled"] is True
        assert body["tts_provider"] == "orpheus"
        assert body["max_recording_seconds"] > 0

    async def test_it_says_when_the_candidate_has_agreed(self, client, users):
        users.rows[ME] = [NOW, DEFAULT_CONSENT_VERSION]

        consent = (await client.get(CONFIG)).json()["consent"]

        assert consent["given"] is True
        assert consent["accepted_at"] == "2026-12-17T09:30:15Z"
        assert consent["outdated"] is False

    async def test_it_says_when_the_agreement_is_for_older_words(self, client, users):
        users.rows[ME] = [NOW, OLD]

        consent = (await client.get(CONFIG)).json()["consent"]

        assert consent["given"] is False
        assert consent["outdated"] is True
        assert consent["accepted_at"] is None

    async def test_a_new_version_in_force_is_reported(self, client, users, monkeypatch):
        users.rows[ME] = [NOW, DEFAULT_CONSENT_VERSION]
        monkeypatch.setenv("VOICE_CONSENT_VERSION", "2027-03-v2")

        consent = (await client.get(CONFIG)).json()["consent"]

        assert (consent["given"], consent["outdated"]) == (False, True)
        assert consent["version"] == "2027-03-v2"

    async def test_it_shows_only_this_candidates_agreement(self, client, users):
        # OTHER_USER_ID has agreed (see the users fixture); this candidate has not.
        assert users.rows[uuid.UUID(OTHER_USER_ID)][0] is not None

        assert (await client.get(CONFIG)).json()["consent"]["given"] is False

    async def test_it_needs_a_signed_in_user(self, client):
        app.dependency_overrides.pop(get_current_user)

        assert (await client.get(CONFIG)).status_code == 401


# ── POST /voice/consent ───────────────────────────────────────────────────────


class TestGiveConsent:
    async def test_it_records_the_agreement(self, client, users):
        response = await client.post(CONSENT, json={"version": DEFAULT_CONSENT_VERSION})

        assert response.status_code == 200, response.text
        body = response.json()
        assert body["given"] is True
        assert body["version"] == DEFAULT_CONSENT_VERSION
        assert body["accepted_at"].endswith("Z")
        assert body["outdated"] is False
        assert users.rows[ME][1] == DEFAULT_CONSENT_VERSION
        assert users.rows[ME][0] is not None

    async def test_the_config_then_says_so(self, client):
        await agree(client)

        assert (await client.get(CONFIG)).json()["consent"]["given"] is True

    async def test_agreeing_again_keeps_the_first_time(self, client, monkeypatch):
        first = (await agree(client)).json()
        monkeypatch.setattr(vc, "_utcnow", lambda: NOW)

        second = (await agree(client)).json()

        assert second["accepted_at"] == first["accepted_at"]

    async def test_a_new_text_can_be_agreed_to_after_the_old_one(
        self, client, users, monkeypatch
    ):
        users.rows[ME] = [NOW, OLD]

        response = await client.post(CONSENT, json={"version": DEFAULT_CONSENT_VERSION})

        assert response.json()["given"] is True
        assert users.rows[ME][1] == DEFAULT_CONSENT_VERSION

    async def test_a_version_that_is_not_in_force_is_refused_and_nothing_is_saved(
        self, client, users
    ):
        response = await client.post(CONSENT, json={"version": OLD})

        assert response.status_code == 409
        assert detail(response)["code"] == "consent_version_changed"
        assert users.rows[ME] == [None, None]

    async def test_the_version_is_the_one_in_force_not_the_default(
        self, client, users, monkeypatch
    ):
        monkeypatch.setenv("VOICE_CONSENT_VERSION", "2027-03-v2")

        refused = await client.post(CONSENT, json={"version": DEFAULT_CONSENT_VERSION})
        accepted = await client.post(CONSENT, json={"version": "2027-03-v2"})

        assert refused.status_code == 409
        assert accepted.status_code == 200
        assert users.rows[ME][1] == "2027-03-v2"

    @pytest.mark.parametrize(
        "body",
        [
            {},
            {"version": ""},
            {"version": "a" * 65},
            {"version": None},
            {"version": 3},
            {"version": ["x"]},
            {"edition": DEFAULT_CONSENT_VERSION},
        ],
    )
    async def test_a_bad_body_is_refused_and_nothing_is_saved(
        self, client, users, body
    ):
        response = await client.post(CONSENT, json=body)

        assert response.status_code == 422
        assert users.rows[ME] == [None, None]

    async def test_a_body_that_is_not_json_is_refused(self, client, users):
        response = await client.post(CONSENT, content=b"agree")

        assert response.status_code == 422
        assert users.rows[ME] == [None, None]

    async def test_the_longest_version_is_not_refused_as_a_bad_body(self, client):
        response = await client.post(CONSENT, json={"version": "a" * 64})

        assert response.status_code == 409  # a valid body, but not the version in force

    async def test_an_unknown_user_is_not_found(self, client, users):
        del users.rows[ME]

        response = await client.post(CONSENT, json={"version": DEFAULT_CONSENT_VERSION})

        assert response.status_code == 404
        assert detail(response)["code"] == "not_found"

    async def test_it_changes_only_the_caller(self, client, users):
        before = list(users.rows[uuid.UUID(OTHER_USER_ID)])

        await agree(client)

        assert users.rows[uuid.UUID(OTHER_USER_ID)] == before

    async def test_it_needs_a_signed_in_user(self, client, users):
        app.dependency_overrides.pop(get_current_user)

        response = await client.post(CONSENT, json={"version": DEFAULT_CONSENT_VERSION})

        assert response.status_code == 401
        assert users.writes == []


# ── DELETE /voice/consent ─────────────────────────────────────────────────────


class TestWithdrawConsent:
    async def test_it_clears_the_agreement(self, client, users):
        await agree(client)

        response = await client.delete(CONSENT)

        assert response.status_code == 200, response.text
        assert response.json()["given"] is False
        assert response.json()["accepted_at"] is None
        assert users.rows[ME] == [None, None]

    async def test_the_config_then_says_so(self, client):
        await agree(client)
        await client.delete(CONSENT)

        assert (await client.get(CONFIG)).json()["consent"]["given"] is False

    async def test_withdrawing_twice_is_fine(self, client):
        await agree(client)

        assert (await client.delete(CONSENT)).status_code == 200
        assert (await client.delete(CONSENT)).status_code == 200

    async def test_withdrawing_with_no_agreement_is_fine(self, client):
        assert (await client.delete(CONSENT)).status_code == 200

    async def test_an_unknown_user_is_not_found(self, client, users):
        del users.rows[ME]

        response = await client.delete(CONSENT)

        assert response.status_code == 404
        assert detail(response)["code"] == "not_found"

    async def test_it_changes_only_the_caller(self, client, users):
        before = list(users.rows[uuid.UUID(OTHER_USER_ID)])
        await agree(client)

        await client.delete(CONSENT)

        assert users.rows[uuid.UUID(OTHER_USER_ID)] == before

    async def test_it_needs_a_signed_in_user(self, client, users):
        await agree(client)
        app.dependency_overrides.pop(get_current_user)

        assert (await client.delete(CONSENT)).status_code == 401
        assert users.rows[ME][0] is not None


class TestOtherRefusalsOfTheConsentService:
    """The route turns "wording changed" and "no such user" into voice errors and passes
    on anything else the service refuses with."""

    @pytest.mark.parametrize("code", [400, 403, 500])
    async def test_agreeing_passes_on_another_refusal_as_it_is(
        self, client, consent, users, code
    ):
        async def broken(*_args, **_kwargs):
            raise HTTPException(code, "The agreement cannot be saved.")

        consent.give = broken

        response = await client.post(CONSENT, json={"version": DEFAULT_CONSENT_VERSION})

        assert response.status_code == code
        assert response.json()["detail"] == "The agreement cannot be saved."
        assert users.rows[ME] == [None, None]

    @pytest.mark.parametrize("code", [400, 403, 500])
    async def test_withdrawing_passes_on_another_refusal_as_it_is(
        self, client, consent, users, code
    ):
        await agree(client)

        async def broken(*_args, **_kwargs):
            raise HTTPException(code, "The agreement cannot be removed.")

        consent.withdraw = broken

        response = await client.delete(CONSENT)

        assert response.status_code == code
        assert response.json()["detail"] == "The agreement cannot be removed."
        assert users.rows[ME][0] is not None  # still agreed: nothing was changed


# ── The check in /transcribe ──────────────────────────────────────────────────


class TestTheGateOnTranscribe:
    async def test_without_agreement_it_is_refused(
        self, client, session_id, voice, redis
    ):
        response = await send(client, session_id)

        assert response.status_code == 403
        assert detail(response)["code"] == "consent_required"
        assert "agree" in detail(response)["message"].lower()

    async def test_a_refused_call_reaches_nobody_and_counts_nothing(
        self, client, session_id, voice, redis
    ):
        await send(client, session_id)

        assert voice.speech.calls == []
        assert nothing_was_counted(redis)

    async def test_the_body_is_not_even_read_when_it_is_refused(
        self, client, session_id, voice
    ):
        # A body over the limit would be 413 if it were read; the refusal comes first.
        response = await send(client, session_id, body=b"x" * (CAP + 1))

        assert response.status_code == 403
        assert voice.speech.calls == []

    async def test_with_agreement_it_works(self, client, session_id, voice):
        await agree(client)

        response = await send(client, session_id)

        assert response.status_code == 200, response.text
        assert len(voice.speech.calls) == 1

    async def test_an_agreement_to_older_words_is_not_enough(
        self, client, session_id, users, voice
    ):
        users.rows[ME] = [NOW, OLD]

        response = await send(client, session_id)

        assert response.status_code == 403
        assert voice.speech.calls == []

    async def test_a_new_version_in_force_asks_again(
        self, client, session_id, voice, monkeypatch
    ):
        await agree(client)
        monkeypatch.setenv("VOICE_CONSENT_VERSION", "2027-03-v2")

        response = await send(client, session_id)

        assert response.status_code == 403
        assert voice.speech.calls == []

    async def test_after_withdrawing_it_is_refused_again(
        self, client, session_id, voice
    ):
        await agree(client)
        assert (await send(client, session_id)).status_code == 200
        await client.delete(CONSENT)

        response = await send(client, session_id)

        assert response.status_code == 403
        assert len(voice.speech.calls) == 1

    async def test_another_candidates_agreement_does_not_open_it(
        self, client, session_id, users, voice
    ):
        assert users.rows[uuid.UUID(OTHER_USER_ID)][0] is not None

        assert (await send(client, session_id)).status_code == 403
        assert voice.speech.calls == []

    async def test_someone_elses_interview_is_still_not_found(
        self, client, session_id, voice
    ):
        app.dependency_overrides[get_current_user] = lambda: candidate(OTHER_USER_ID)

        response = await send(client, session_id)

        assert response.status_code == 404  # the owner check comes first
        assert detail(response)["code"] == "not_found"

    async def test_a_finished_interview_is_still_reported_as_finished(
        self, client, session_id
    ):
        await finish_the_interview(client, session_id)

        response = await send(client, session_id)

        assert response.status_code == 409
        assert detail(response)["code"] == "interview_complete"

    async def test_a_gate_that_cannot_read_the_agreement_stays_shut(
        self, client, session_id, voice, consent, redis
    ):
        async def broken(user_id):
            raise ConnectionError("db down")

        consent._read = broken

        with pytest.raises(ConnectionError):
            await send(client, session_id)

        assert voice.speech.calls == []
        assert nothing_was_counted(redis)


class TestWhatDoesNotNeedConsent:
    async def test_a_typed_answer_does_not(self, client, session_id):
        response = await client.post(
            f"/api/candidate/interview/{session_id}/respond",
            json={"response": "I would check the logs."},
        )

        assert response.status_code == 200, response.text

    async def test_a_question_read_aloud_does_not(self, client, session_id, voice):
        # Only the interviewer's question goes to Groq: nothing of the candidate's.
        response = await client.post(f"/api/candidate/interview/{session_id}/speak")

        assert response.status_code == 200, response.text
        assert response.content == CLIP.to_bytes()

    async def test_the_feedback_does_not(self, client, session_id):
        await finish_the_interview(client, session_id)

        response = await client.get(f"/api/candidate/interview/{session_id}/feedback")

        assert response.status_code == 200, response.text


# ── The page ──────────────────────────────────────────────────────────────────


class TestOpenApi:
    @pytest_asyncio.fixture
    async def schema(self, client) -> dict:
        return (await client.get("/openapi.json")).json()

    async def test_the_consent_route_has_exactly_a_post_and_a_delete(self, schema):
        path = schema["paths"]["/api/candidate/voice/consent"]

        assert set(path) == {"post", "delete"}

    async def test_the_page_lists_both_methods_with_their_errors(self, schema):
        path = schema["paths"]["/api/candidate/voice/consent"]

        assert {"200", "404", "409", "422"} <= set(path["post"]["responses"])
        assert {"200", "404"} <= set(path["delete"]["responses"])
        for code in ("404", "409"):
            body = path["post"]["responses"][code]["content"]["application/json"]
            assert body["schema"]["$ref"].endswith("/VoiceErrorResponse")

    async def test_the_request_body_has_a_version_of_one_to_sixty_four_characters(
        self, schema
    ):
        body = schema["components"]["schemas"]["VoiceConsentRequest"]

        assert body["required"] == ["version"]
        assert body["properties"]["version"]["minLength"] == 1
        assert body["properties"]["version"]["maxLength"] == 64

    async def test_the_config_lists_the_consent(self, schema):
        config = schema["components"]["schemas"]["VoiceConfigResponse"]

        assert "consent" in config["required"]
        status = schema["components"]["schemas"]["VoiceConsentStatus"]
        assert set(status["properties"]) == {
            "given",
            "version",
            "accepted_at",
            "outdated",
        }
        assert set(status["required"]) == {"given", "version"}

    async def test_transcribe_lists_the_refusal(self, schema):
        path = "/api/candidate/interview/{session_id}/transcribe"
        refusal = schema["paths"][path]["post"]["responses"]["403"]

        assert refusal["content"]["application/json"]["schema"]["$ref"].endswith(
            "/VoiceErrorResponse"
        )


# ── Recruiters never see how a candidate sounded ──────────────────────────────

BACKEND = Path(__file__).resolve().parents[3]


def property_names(node, schemas: dict, seen: set | None = None) -> set[str]:
    """Every property name reachable from a JSON schema, following $ref links."""
    seen = set() if seen is None else seen
    names: set[str] = set()
    if isinstance(node, list):
        for item in node:
            names |= property_names(item, schemas, seen)
    elif isinstance(node, dict):
        ref = node.get("$ref")
        if isinstance(ref, str):
            name = ref.rsplit("/", 1)[-1]
            if name not in seen:
                seen.add(name)
                names |= property_names(schemas.get(name, {}), schemas, seen)
        for key, value in node.items():
            if key == "properties" and isinstance(value, dict):
                names |= set(value)
            names |= property_names(value, schemas, seen)
    return names


class TestPropertyNames:
    """The checker itself, so a pass below means something."""

    async def test_it_finds_names_through_refs_and_lists(self):
        schemas = {
            "Outer": {"properties": {"inner": {"$ref": "#/components/schemas/Inner"}}},
            "Inner": {"properties": {"delivery": {"type": "object"}}},
        }
        root = {"items": [{"$ref": "#/components/schemas/Outer"}]}

        assert property_names(root, schemas) == {"inner", "delivery"}

    async def test_it_stops_on_a_schema_that_refers_to_itself(self):
        schemas = {
            "Loop": {"properties": {"again": {"$ref": "#/components/schemas/Loop"}}}
        }

        assert property_names({"$ref": "#/components/schemas/Loop"}, schemas) == {
            "again"
        }

    async def test_it_finds_nothing_in_a_plain_schema(self):
        assert property_names({"type": "string"}, {}) == set()


class TestRecruitersDoNotSeeDelivery:
    async def test_no_recruiter_response_has_delivery_numbers(self, client):
        document = (await client.get("/openapi.json")).json()
        recruiter = {
            path: item
            for path, item in document["paths"].items()
            if path.startswith("/api/recruiter")
        }
        if not recruiter:
            pytest.skip("this app has no recruiter routes loaded")

        names = property_names(recruiter, document["components"]["schemas"])

        assert names, "the check found no fields at all, so it proves nothing"
        assert not [name for name in names if "delivery" in name.lower()]

    @pytest.mark.parametrize(
        "relative",
        ["app/services/recruiter_service.py", "app/api/recruiter_routes.py"],
    )
    async def test_the_recruiter_code_never_reads_delivery(self, relative):
        path = BACKEND / relative
        if not path.exists():
            pytest.skip(f"{relative} is not part of this checkout")

        assert "delivery" not in path.read_text().lower()
