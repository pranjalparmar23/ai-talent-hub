"""Route-level tests for GET /api/candidate/voice/config.

The app asks this once, before it shows any voice control: is voice on, which voice
reads the interviewer's questions, how long may a recording be, and has this candidate
agreed to voice recording (Task 12). It goes through the real app, so these tests see
sign-in, the response shape, CORS, the OpenAPI page and the promise that the answer holds
nothing secret and costs nothing (no Redis, no Groq).

What is real: the app and its middleware, VoiceService and its settings, and
VoiceConsentService (its database methods replaced by a dictionary). What is fake: the
Redis behind the quota counters and Groq, so nothing here uses the network, a database
or a key.
"""

import logging
import uuid

import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient

from app.main import app
from app.middleware import rate_limit
from app.middleware.auth import get_current_user
from app.services.voice_cache import ClipCache
from app.services.voice_consent import DEFAULT_CONSENT_VERSION, VoiceConsentService
from app.services.voice_quota_service import VoiceLimits, VoiceQuotaService
from app.services.voice_service import VoiceService
from tests.unit.api.test_transcribe_routes import OTHER_USER_ID, USER_ID, candidate
from tests.unit.services.test_voice_consent import (
    NOW,
    Users,
    memory_consent,
)
from tests.unit.services.test_voice_quota_service import FakeClock, FakeRedis
from tests.unit.services.test_voice_service import FakeSpeech, FakeTts

pytestmark = pytest.mark.asyncio

URL = "/api/candidate/voice/config"
ORIGIN = "http://localhost:5173"
VOICE_FIELDS = {"enabled", "tts_provider", "max_recording_seconds"}
FIELDS = VOICE_FIELDS | {"consent"}
# A candidate who has not agreed yet, as the app is told.
NOT_AGREED = {
    "given": False,
    "version": DEFAULT_CONSENT_VERSION,
    "accepted_at": None,
    "outdated": False,
}


# ── Fixtures ──────────────────────────────────────────────────────────────────


@pytest.fixture
def redis():
    return FakeRedis(FakeClock())


@pytest.fixture
def voice(redis):
    service = VoiceService()
    service.tts_provider = "browser"
    service.tts = FakeTts(redis)
    service.speech = FakeSpeech(redis)
    service.cache = ClipCache()
    service.cache.client = redis
    service.quota = VoiceQuotaService()
    service.quota.client = redis
    service.quota.clock = redis.clock
    service.quota.limits = VoiceLimits()
    return service


@pytest.fixture(autouse=True)
def settings(monkeypatch):
    monkeypatch.delenv("VOICE_CONSENT_VERSION", raising=False)


@pytest.fixture
def users() -> Users:
    """Two candidates who exist and have not agreed to voice recording."""
    table = Users()
    table.rows = {
        uuid.UUID(USER_ID): [None, None],
        uuid.UUID(OTHER_USER_ID): [None, None],
    }
    return table


@pytest.fixture
def consent(users):
    return memory_consent(users)


@pytest_asyncio.fixture
async def client(voice, consent):
    """The real app, signed in as USER_ID, who has not agreed to voice recording."""
    rate_limit._request_counts.clear()  # the per-IP limiter counts the whole run
    app.dependency_overrides[VoiceService] = lambda: voice
    app.dependency_overrides[VoiceConsentService] = lambda: consent
    app.dependency_overrides[get_current_user] = lambda: candidate(USER_ID)
    try:
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://test"
        ) as ac:
            yield ac
    finally:
        for dependency in (VoiceService, VoiceConsentService, get_current_user):
            app.dependency_overrides.pop(dependency, None)


async def config(client, **kwargs):
    response = await client.get(URL, **kwargs)
    assert response.status_code == 200, response.text
    return response.json()


# ── What the app is told ──────────────────────────────────────────────────────


class TestAnswer:
    async def test_the_defaults(self, client):
        assert await config(client) == {
            "enabled": True,
            "tts_provider": "browser",
            "max_recording_seconds": 120,
            "consent": NOT_AGREED,
        }

    async def test_it_has_exactly_these_four_fields(self, client):
        assert set(await config(client)) == FIELDS

    async def test_the_types_are_a_flag_a_name_a_whole_number_and_the_consent(
        self, client
    ):
        body = await config(client)

        assert type(body["enabled"]) is bool
        assert type(body["tts_provider"]) is str
        assert type(body["max_recording_seconds"]) is int
        assert type(body["consent"]) is dict

    @pytest.mark.parametrize("provider", ["browser", "orpheus"])
    async def test_the_voice_that_reads_questions_follows_the_server(
        self, client, voice, provider
    ):
        voice.tts_provider = provider

        assert (await config(client))["tts_provider"] == provider

    @pytest.mark.parametrize("enabled", [True, False])
    async def test_voice_on_or_off_follows_the_server(self, client, voice, enabled):
        voice.quota.limits = VoiceLimits(enabled=enabled)

        assert (await config(client))["enabled"] is enabled

    async def test_the_longest_recording_follows_the_server(self, client, voice):
        voice.quota.limits = VoiceLimits(max_recording_seconds=45)

        assert (await config(client))["max_recording_seconds"] == 45

    async def test_the_settings_are_read_on_every_call(self, client, voice):
        first = await config(client)
        voice.tts_provider = "orpheus"
        voice.quota.limits = VoiceLimits(enabled=False, max_recording_seconds=30)
        second = await config(client)

        assert first["tts_provider"] == "browser"
        assert second == {
            "enabled": False,
            "tts_provider": "orpheus",
            "max_recording_seconds": 30,
            "consent": NOT_AGREED,
        }

    async def test_the_same_answer_for_every_user_with_the_same_agreement(
        self, client, voice
    ):
        mine = await config(client)
        app.dependency_overrides[get_current_user] = lambda: candidate(OTHER_USER_ID)

        assert await config(client) == mine

    async def test_only_the_consent_depends_on_the_user(self, client, users):
        mine = await config(client)
        users.rows[uuid.UUID(OTHER_USER_ID)] = [NOW, DEFAULT_CONSENT_VERSION]
        app.dependency_overrides[get_current_user] = lambda: candidate(OTHER_USER_ID)

        theirs = await config(client)

        assert theirs["consent"]["given"] is True
        assert mine["consent"]["given"] is False
        assert {k: v for k, v in theirs.items() if k != "consent"} == {
            k: v for k, v in mine.items() if k != "consent"
        }

    async def test_the_consent_follows_the_candidate_s_agreement(self, client, users):
        users.rows[uuid.UUID(USER_ID)] = [NOW, DEFAULT_CONSENT_VERSION]

        consent = (await config(client))["consent"]

        assert consent == {
            "given": True,
            "version": DEFAULT_CONSENT_VERSION,
            "accepted_at": "2026-12-17T09:30:15Z",
            "outdated": False,
        }


class TestFromTheEnvironment:
    """The real settings, as the server reads them at start-up."""

    @pytest_asyncio.fixture
    async def env_client(self, voice):
        # a VoiceService built from the environment, with nothing faked
        app.dependency_overrides[VoiceService] = lambda: VoiceService()
        yield
        app.dependency_overrides[VoiceService] = lambda: voice

    async def test_nothing_set_means_the_browser_voice_and_voice_on(
        self, client, env_client, monkeypatch
    ):
        for name in (
            "VOICE_TTS_PROVIDER",
            "VOICE_ENABLED",
            "VOICE_MAX_RECORDING_SECONDS",
        ):
            monkeypatch.delenv(name, raising=False)

        assert await config(client) == {
            "enabled": True,
            "tts_provider": "browser",
            "max_recording_seconds": 120,
            "consent": NOT_AGREED,
        }

    async def test_orpheus_when_the_server_is_set_to_orpheus(
        self, client, env_client, monkeypatch
    ):
        monkeypatch.setenv("VOICE_TTS_PROVIDER", " Orpheus ")

        assert (await config(client))["tts_provider"] == "orpheus"

    async def test_a_provider_it_does_not_know_means_the_browser_voice(
        self, client, env_client, monkeypatch
    ):
        monkeypatch.setenv("VOICE_TTS_PROVIDER", "elevenlabs")

        assert (await config(client))["tts_provider"] == "browser"

    @pytest.mark.parametrize("value", ["0", "false", "no", "off", "OFF"])
    async def test_voice_off_from_the_environment(
        self, client, env_client, monkeypatch, value
    ):
        monkeypatch.setenv("VOICE_ENABLED", value)

        assert (await config(client))["enabled"] is False

    async def test_the_recording_length_from_the_environment(
        self, client, env_client, monkeypatch
    ):
        monkeypatch.setenv("VOICE_MAX_RECORDING_SECONDS", "60")

        assert (await config(client))["max_recording_seconds"] == 60

    async def test_a_bad_recording_length_keeps_the_default(
        self, client, env_client, monkeypatch
    ):
        monkeypatch.setenv("VOICE_MAX_RECORDING_SECONDS", "soon")

        assert (await config(client))["max_recording_seconds"] == 120


# ── Access ────────────────────────────────────────────────────────────────────


class TestAccess:
    async def test_it_needs_a_signed_in_user(self, client):
        app.dependency_overrides.pop(get_current_user)

        response = await client.get(URL)

        assert response.status_code == 401

    async def test_a_bad_token_is_refused(self, client):
        app.dependency_overrides.pop(get_current_user)

        response = await client.get(URL, headers={"Authorization": "Bearer nonsense"})

        assert response.status_code in (401, 403)

    @pytest.mark.parametrize("method", ["post", "put", "patch", "delete"])
    async def test_it_can_only_be_read(self, client, method):
        response = await getattr(client, method)(URL)

        assert response.status_code == 405


# ── It costs nothing ──────────────────────────────────────────────────────────


class TestNoCost:
    async def test_it_does_not_touch_redis(self, client, redis):
        await config(client)

        assert redis.calls == 0

    async def test_it_works_while_redis_is_down(self, client, redis):
        redis.down = True

        assert set(await config(client)) == FIELDS
        assert (await config(client))["consent"] == NOT_AGREED

    async def test_it_calls_neither_speech_service(self, client, voice):
        await config(client)

        assert voice.tts.calls == []
        assert voice.speech.calls == []

    async def test_it_uses_no_voice_limit(self, client, voice, redis):
        voice.quota.limits = VoiceLimits(
            tts_user_daily_chars=0, stt_user_daily_requests=0
        )

        assert set(await config(client)) == FIELDS
        assert redis.values == {}

    async def test_it_keeps_answering_when_the_quota_is_used_up(
        self, client, voice, redis
    ):
        voice.quota.limits = VoiceLimits(
            tts_user_daily_chars=0,
            stt_user_daily_requests=0,
            tts_org_daily_chars=0,
            stt_org_daily_requests=0,
        )

        for _ in range(3):
            assert set(await config(client)) == FIELDS


# ── Nothing secret ────────────────────────────────────────────────────────────


class TestPrivacy:
    async def test_no_key_or_limit_number_is_in_the_answer(
        self, client, voice, monkeypatch
    ):
        monkeypatch.setenv("GROQ_API_KEY", "gsk_secret_marker_123")
        voice.quota.limits = VoiceLimits(
            tts_user_daily_chars=4321, stt_org_daily_seconds=98765
        )

        text = (await client.get(URL)).text

        assert "gsk_secret_marker_123" not in text
        assert "4321" not in text
        assert "98765" not in text
        assert USER_ID not in text
        assert "candidate@example.com" not in text

    async def test_the_signed_in_user_is_not_logged(self, client, caplog):
        with caplog.at_level(logging.DEBUG):
            await config(client)

        assert USER_ID not in caplog.text
        assert "candidate@example.com" not in caplog.text


# ── CORS ──────────────────────────────────────────────────────────────────────


class TestCors:
    async def test_the_app_may_read_it(self, client):
        response = await client.get(URL, headers={"Origin": ORIGIN})

        assert response.headers["access-control-allow-origin"] == ORIGIN

    async def test_the_preflight_is_allowed(self, client):
        response = await client.options(
            URL,
            headers={
                "Origin": ORIGIN,
                "Access-Control-Request-Method": "GET",
                "Access-Control-Request-Headers": "authorization",
            },
        )

        assert response.status_code == 200
        assert "GET" in response.headers["access-control-allow-methods"]

    async def test_another_site_is_not_allowed(self, client):
        response = await client.get(URL, headers={"Origin": "https://evil.example"})

        assert "access-control-allow-origin" not in response.headers


# ── The API page ──────────────────────────────────────────────────────────────


class TestOpenApi:
    @pytest_asyncio.fixture
    async def schema(self, client) -> dict:
        return (await client.get("/openapi.json")).json()

    async def test_the_route_is_registered_once(self):
        paths = [
            r.path
            for r in app.routes
            if getattr(r, "path", "").endswith("/voice/config")
        ]

        assert paths == ["/api/candidate/voice/config"]

    async def test_it_is_a_get_with_no_body(self, schema):
        item = schema["paths"][URL]

        assert list(item) == ["get"]
        assert "requestBody" not in item["get"]

    async def test_the_page_describes_the_four_fields(self, schema):
        model = schema["components"]["schemas"]["VoiceConfigResponse"]

        assert set(model["properties"]) == FIELDS
        assert set(model["required"]) == FIELDS
        assert model["properties"]["enabled"]["type"] == "boolean"
        assert model["properties"]["max_recording_seconds"]["type"] == "integer"
        assert model["properties"]["tts_provider"]["enum"] == ["browser", "orpheus"]
        assert model["properties"]["consent"]["$ref"].endswith("/VoiceConsentStatus")

    async def test_the_success_uses_that_model(self, schema):
        ok = schema["paths"][URL]["get"]["responses"]["200"]

        ref = ok["content"]["application/json"]["schema"]["$ref"]
        assert ref.endswith("/VoiceConfigResponse")
