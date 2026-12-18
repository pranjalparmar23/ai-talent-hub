"""Unit tests for DeliveryStore, on the fake Redis and fake clock of the quota tests.

The fake Redis answers with text, like the app's shared client (it is created with
decode_responses=True). It only needs GETDEL added, which the quota tests never use.
"""

import asyncio
import inspect
import json
import logging
import re

import pytest

from app.services import delivery_store as ds
from app.services.delivery_metrics import FILLER_NAMES, DeliveryMetrics
from app.services.delivery_store import DeliveryStore
from tests.unit.services.test_voice_quota_service import FakeClock, FakeRedis

SESSION = "6f1c0a52-3b7e-4c9a-8d21-5e0b9a7c4d13"
OTHER_SESSION = "0a9d3b1e-77c4-4e51-9f0a-2c6d8e4b1a35"
CLIP_ID = re.compile(r"[0-9a-f]{32}")


class StoreRedis(FakeRedis):
    """The quota tests' fake Redis, plus GETDEL (read and remove in one step)."""

    async def getdel(self, key):
        self._enter()
        self._purge(key)
        value = self.values.pop(key, None)
        self.expiry.pop(key, None)
        return None if value is None else str(value)


def spoken(
    words=120, seconds=48.0, fillers=None, pauses=2, longest=2.4
) -> DeliveryMetrics:
    return DeliveryMetrics(
        words=words,
        speaking_seconds=seconds,
        fillers={"um": 3, "uh": 1} if fillers is None else fillers,
        long_pauses=pauses,
        longest_pause_seconds=longest,
    )


@pytest.fixture(autouse=True)
def settings(monkeypatch):
    monkeypatch.delenv("VOICE_DELIVERY_TTL_SECONDS", raising=False)


@pytest.fixture
def redis():
    return StoreRedis(FakeClock())


@pytest.fixture
def store(redis):
    service = DeliveryStore()
    service.client = redis
    return service


def stored_keys(redis) -> list[str]:
    return [k for k in redis.values if k.startswith(ds.KEY_PREFIX)]


# ── Construction and settings ─────────────────────────────────────────────────


class TestConstruction:
    def test_constructor_takes_no_arguments(self):
        assert list(inspect.signature(DeliveryStore.__init__).parameters) == ["self"]

    def test_the_default_lifetime_is_two_hours(self):
        assert DeliveryStore().ttl_seconds == 2 * 3600
        assert ds.DEFAULT_TTL_SECONDS == 2 * 3600

    def test_the_lifetime_can_be_changed(self, monkeypatch):
        monkeypatch.setenv("VOICE_DELIVERY_TTL_SECONDS", "600")

        assert DeliveryStore().ttl_seconds == 600

    @pytest.mark.parametrize("value", ["abc", "0", "-5", "1.5"])
    def test_a_bad_lifetime_is_ignored(self, monkeypatch, caplog, value):
        monkeypatch.setenv("VOICE_DELIVERY_TTL_SECONDS", value)

        with caplog.at_level(logging.WARNING):
            store = DeliveryStore()

        assert store.ttl_seconds == ds.DEFAULT_TTL_SECONDS
        assert "VOICE_DELIVERY_TTL_SECONDS" in caplog.text

    def test_at_most_ten_recordings_are_looked_up_for_one_answer(self):
        assert ds.MAX_CLIPS_PER_ANSWER == 10

    def test_the_client_can_be_replaced(self, redis):
        store = DeliveryStore()

        store.client = redis

        assert store.client is redis


# ── Keys ──────────────────────────────────────────────────────────────────────


class TestKey:
    def test_it_holds_the_prefix_the_interview_and_the_recording(self):
        clip = "a" * 32

        assert DeliveryStore.key(SESSION, clip) == f"voice:delivery:{SESSION}:{clip}"

    def test_another_interview_or_recording_has_another_key(self):
        clip = "a" * 32

        assert DeliveryStore.key(SESSION, clip) != DeliveryStore.key(
            OTHER_SESSION, clip
        )
        assert DeliveryStore.key(SESSION, clip) != DeliveryStore.key(SESSION, "b" * 32)

    @pytest.mark.parametrize(
        "spelling",
        [
            SESSION.upper(),
            "{" + SESSION + "}",
            SESSION.replace("-", ""),
            "urn:uuid:" + SESSION,
        ],
    )
    def test_every_spelling_of_an_interview_id_gives_the_same_key(self, spelling):
        clip = "a" * 32

        assert DeliveryStore.key(spelling, clip) == DeliveryStore.key(SESSION, clip)

    def test_an_id_that_is_not_a_uuid_is_kept_as_it_is(self):
        assert DeliveryStore.key("session-1", "c") == "voice:delivery:session-1:c"


# ── Saving ────────────────────────────────────────────────────────────────────


class TestSave:
    async def test_it_returns_a_clip_id_of_32_hex_characters(self, store):
        clip_id = await store.save(SESSION, spoken())

        assert CLIP_ID.fullmatch(clip_id)

    async def test_the_numbers_are_stored_under_the_interview_and_clip(
        self, store, redis
    ):
        metrics = spoken()

        clip_id = await store.save(SESSION, metrics)

        assert stored_keys(redis) == [DeliveryStore.key(SESSION, clip_id)]
        assert json.loads(redis.values[stored_keys(redis)[0]]) == metrics.to_dict()

    async def test_what_is_stored_reads_back_as_the_same_numbers(self, store, redis):
        metrics = spoken(words=87, seconds=31.4, fillers={"you know": 2}, longest=None)

        clip_id = await store.save(SESSION, metrics)
        stored = redis.values[DeliveryStore.key(SESSION, clip_id)]

        assert DeliveryMetrics.from_dict(json.loads(stored)) == metrics

    async def test_the_numbers_are_stored_as_text(self, store, redis):
        await store.save(SESSION, spoken())

        assert isinstance(redis.values[stored_keys(redis)[0]], str)

    async def test_only_numbers_and_filler_names_are_stored(self, store, redis):
        await store.save(SESSION, spoken())

        stored = json.loads(redis.values[stored_keys(redis)[0]])
        assert set(stored) == {
            "words",
            "speaking_seconds",
            "pace_wpm",
            "fillers",
            "filler_count",
            "filler_per_100",
            "long_pauses",
            "longest_pause_seconds",
        }
        assert set(stored["fillers"]) <= set(FILLER_NAMES)
        for name, value in stored.items():
            if name != "fillers":
                assert value is None or isinstance(value, (int, float))

    async def test_two_recordings_get_two_ids(self, store, redis):
        first = await store.save(SESSION, spoken())
        second = await store.save(SESSION, spoken())

        assert first != second
        assert len(stored_keys(redis)) == 2

    async def test_an_entry_lives_for_two_hours(self, store, redis):
        await store.save(SESSION, spoken())
        key = stored_keys(redis)[0]

        assert await redis.ttl(key) == 2 * 3600

        redis.clock.advance(2 * 3600 + 1)

        assert await redis.get(key) is None

    async def test_the_lifetime_follows_the_setting(self, redis, monkeypatch):
        monkeypatch.setenv("VOICE_DELIVERY_TTL_SECONDS", "900")
        store = DeliveryStore()
        store.client = redis

        await store.save(SESSION, spoken())

        assert await redis.ttl(stored_keys(redis)[0]) == 900

    async def test_a_recording_with_no_words_is_not_kept(self, store, redis):
        assert await store.save(SESSION, DeliveryMetrics()) is None
        assert redis.values == {}

    @pytest.mark.parametrize("session_id", ["", None])
    async def test_without_an_interview_nothing_is_kept(self, store, redis, session_id):
        assert await store.save(session_id, spoken()) is None
        assert redis.values == {}

    async def test_a_redis_failure_is_not_an_error(self, store, redis):
        redis.down = True

        assert await store.save(SESSION, spoken()) is None

    async def test_a_redis_failure_logs_only_the_kind_of_error(
        self, store, redis, caplog
    ):
        redis.down = True

        with caplog.at_level(logging.DEBUG):
            await store.save(SESSION, spoken(words=4321, seconds=98.7))

        assert "ConnectionError" in caplog.text
        assert "4321" not in caplog.text
        assert "98.7" not in caplog.text
        assert SESSION not in caplog.text


# ── Taking ────────────────────────────────────────────────────────────────────


class TestTake:
    async def test_a_saved_recording_comes_back_unchanged(self, store):
        metrics = spoken()
        clip_id = await store.save(SESSION, metrics)

        assert await store.take(SESSION, [clip_id]) == [metrics]

    async def test_the_recordings_come_back_in_the_order_given(self, store):
        first = spoken(words=10)
        second = spoken(words=20)
        third = spoken(words=30)
        ids = [await store.save(SESSION, m) for m in (first, second, third)]

        assert await store.take(SESSION, [ids[2], ids[0], ids[1]]) == [
            third,
            first,
            second,
        ]

    async def test_a_recording_can_be_used_only_once(self, store, redis):
        clip_id = await store.save(SESSION, spoken())

        assert len(await store.take(SESSION, [clip_id])) == 1
        assert await store.take(SESSION, [clip_id]) == []
        assert stored_keys(redis) == []

    async def test_two_requests_for_the_same_recording_cannot_both_have_it(self, store):
        clip_id = await store.save(SESSION, spoken())

        results = await asyncio.gather(
            store.take(SESSION, [clip_id]), store.take(SESSION, [clip_id])
        )

        assert sorted(len(r) for r in results) == [0, 1]

    async def test_an_id_sent_twice_counts_once(self, store):
        clip_id = await store.save(SESSION, spoken())

        assert len(await store.take(SESSION, [clip_id, clip_id])) == 1

    async def test_an_id_sent_again_is_not_looked_up_again(self, store, redis):
        clip_id = await store.save(SESSION, spoken())
        before = redis.calls

        await store.take(SESSION, [clip_id] * 5)

        assert redis.calls == before + 1

    async def test_a_recording_of_another_interview_is_not_found_and_stays(
        self, store, redis
    ):
        clip_id = await store.save(SESSION, spoken())

        assert await store.take(OTHER_SESSION, [clip_id]) == []
        assert len(stored_keys(redis)) == 1
        assert len(await store.take(SESSION, [clip_id])) == 1

    async def test_the_interview_id_may_be_spelled_differently(self, store):
        clip_id = await store.save(SESSION, spoken())

        assert len(await store.take(SESSION.upper(), [clip_id])) == 1

    async def test_an_unknown_id_is_skipped_and_the_others_are_kept(self, store):
        metrics = spoken()
        clip_id = await store.save(SESSION, metrics)

        assert await store.take(SESSION, ["f" * 32, clip_id]) == [metrics]

    async def test_an_expired_recording_is_skipped(self, store, redis):
        clip_id = await store.save(SESSION, spoken())
        redis.clock.advance(2 * 3600 + 1)

        assert await store.take(SESSION, [clip_id]) == []

    @pytest.mark.parametrize(
        "bad",
        [
            "",
            "abc",
            "A" * 32,  # capitals are never issued
            "g" * 32,
            "a" * 31,
            "a" * 33,
            "a" * 32 + "\n",
            "../" + "a" * 29,
            "*" * 32,
            "a" * 16 + ":" + "a" * 15,
            None,
            7,
            b"a" * 32,
        ],
    )
    async def test_an_id_that_was_never_issued_by_us_is_not_looked_up(
        self, store, redis, bad
    ):
        before = redis.calls

        assert await store.take(SESSION, [bad]) == []
        assert redis.calls == before

    async def test_no_ids_make_no_call(self, store, redis):
        assert await store.take(SESSION, []) == []
        assert redis.calls == 0

    async def test_ids_can_come_from_any_iterable(self, store):
        metrics = spoken()
        clip_id = await store.save(SESSION, metrics)

        assert await store.take(SESSION, (i for i in [clip_id])) == [metrics]

    async def test_only_the_first_ten_recordings_are_used(self, store, redis):
        ids = [await store.save(SESSION, spoken(words=n)) for n in range(1, 13)]

        taken = await store.take(SESSION, ids)

        assert [m.words for m in taken] == list(range(1, 11))
        assert len(stored_keys(redis)) == 2  # the last two are left alone

    async def test_ten_recordings_are_all_used(self, store):
        ids = [await store.save(SESSION, spoken(words=n)) for n in range(1, 11)]

        assert len(await store.take(SESSION, ids)) == 10

    async def test_badly_formed_ids_do_not_use_up_the_limit(self, store):
        ids = [await store.save(SESSION, spoken(words=n)) for n in range(1, 11)]
        junk = ["nope", "A" * 32, None] * 20

        assert len(await store.take(SESSION, junk + ids)) == 10

    async def test_the_limit_caps_the_calls_to_redis(self, store, redis):
        made_up = [f"{n:032x}" for n in range(50)]

        assert await store.take(SESSION, made_up) == []
        assert redis.calls == 10

    async def test_a_redis_failure_gives_nothing_and_stops_at_once(self, store, redis):
        ids = [await store.save(SESSION, spoken()) for _ in range(3)]
        redis.down = True
        before = redis.calls

        assert await store.take(SESSION, ids) == []
        assert redis.calls == before + 1  # the next ids would fail the same way

    async def test_recordings_read_before_a_failure_are_kept(self, store, redis):
        first = spoken(words=11)
        ids = [await store.save(SESSION, first), "f" * 32]
        real_getdel = redis.getdel
        calls = 0

        async def flaky(key):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise TimeoutError("one slow call")
            return await real_getdel(key)

        redis.getdel = flaky

        assert await store.take(SESSION, ids + ["e" * 32]) == [first]
        assert calls == 2

    async def test_a_redis_failure_logs_only_the_kind_of_error(
        self, store, redis, caplog
    ):
        clip_id = await store.save(SESSION, spoken())
        redis.down = True

        with caplog.at_level(logging.DEBUG):
            await store.take(SESSION, [clip_id])

        assert "ConnectionError" in caplog.text
        assert clip_id not in caplog.text
        assert SESSION not in caplog.text

    async def test_a_client_that_returns_bytes_works_too(self, store, redis):
        metrics = spoken()
        clip_id = await store.save(SESSION, metrics)
        stored = redis.values[DeliveryStore.key(SESSION, clip_id)]

        async def getdel_bytes(key):
            return stored.encode("utf-8")

        redis.getdel = getdel_bytes

        assert await store.take(SESSION, [clip_id]) == [metrics]


class TestDamagedEntries:
    """A stored value is never trusted: it is read like input from outside."""

    @pytest.fixture
    def key(self):
        return DeliveryStore.key(SESSION, "a" * 32)

    @pytest.mark.parametrize(
        "stored",
        [
            "not json at all",
            "",
            "[]",
            "null",
            "42",
            '"text"',
            "{}",
            '{"words": -3, "speaking_seconds": 5, "fillers": {}, "long_pauses": 0}',
            '{"words": 30, "speaking_seconds": "5", "fillers": {}, "long_pauses": 0}',
            (
                '{"words": 30, "speaking_seconds": 5, "fillers": {"hello": 2},'
                ' "long_pauses": 0}'
            ),
            '{"words": 30, "speaking_seconds": 5, "fillers": [], "long_pauses": 0}',
        ],
    )
    async def test_a_damaged_entry_is_skipped(self, store, redis, key, stored, caplog):
        redis.values[key] = stored

        with caplog.at_level(logging.WARNING):
            assert await store.take(SESSION, ["a" * 32]) == []

        assert "damaged" in caplog.text
        assert stored not in caplog.text or stored == ""

    @pytest.mark.parametrize("stored", [12, 1.5, ["a"], object()])
    async def test_a_value_that_is_not_text_is_skipped(
        self, store, redis, stored, caplog
    ):
        async def getdel_other(key):
            return stored

        redis.getdel = getdel_other

        with caplog.at_level(logging.WARNING):
            assert await store.take(SESSION, ["a" * 32]) == []

        assert "damaged" in caplog.text

    async def test_a_damaged_entry_does_not_hide_a_good_one(self, store, redis, key):
        metrics = spoken()
        good = await store.save(SESSION, metrics)
        redis.values[key] = "not json at all"

        assert await store.take(SESSION, ["a" * 32, good]) == [metrics]

    async def test_a_damaged_entry_is_removed(self, store, redis, key):
        redis.values[key] = "not json at all"

        await store.take(SESSION, ["a" * 32])

        assert key not in redis.values

    async def test_a_good_entry_raises_no_warning(self, store, caplog):
        clip_id = await store.save(SESSION, spoken())

        with caplog.at_level(logging.DEBUG):
            await store.take(SESSION, [clip_id])

        assert caplog.text == ""


class TestTheDefaultClient:
    """With no client given, the one shared client of the app is used. It is looked up on
    first use, so importing this module never opens a connection."""

    def test_the_apps_shared_client_is_used_when_none_was_given(self, monkeypatch):
        shared = object()
        monkeypatch.setattr("app.database.redis.redis_client", shared)

        assert DeliveryStore().client is shared

    def test_it_is_looked_up_once_and_kept(self, monkeypatch):
        first, second = object(), object()
        monkeypatch.setattr("app.database.redis.redis_client", first)
        service = DeliveryStore()
        assert service.client is first

        monkeypatch.setattr("app.database.redis.redis_client", second)

        assert service.client is first

    def test_a_client_that_was_given_is_not_replaced(self, monkeypatch):
        shared, given = object(), object()
        monkeypatch.setattr("app.database.redis.redis_client", shared)
        service = DeliveryStore()

        service.client = given

        assert service.client is given
