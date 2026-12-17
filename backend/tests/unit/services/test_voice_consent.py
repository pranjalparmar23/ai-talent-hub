"""Unit tests for VoiceConsentService (Phase 8, task 12).

The service keeps the agreement to record the voice on the user. Here the two thin
database methods are replaced by a dictionary, and the real ones are checked against a
fake session.
"""

import uuid
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.services import voice_consent as vc
from app.services.voice_consent import (
    DEFAULT_CONSENT_VERSION,
    ConsentStatus,
    VoiceConsentService,
    build_status,
    current_version,
)

USER = uuid.UUID("6f1c0a52-3b7e-4c9a-8d21-5e0b9a7c4d13")
OTHER = uuid.UUID("0a9d3b1e-77c4-4e51-9f0a-2c6d8e4b1a35")
# The columns hold UTC times without a zone, so the test times have none either.
NOW = datetime(2026, 12, 17, 9, 30, 15, tzinfo=timezone.utc).replace(tzinfo=None)
LATER = datetime(2026, 12, 18, 8, 0, 0, tzinfo=timezone.utc).replace(tzinfo=None)


@pytest.fixture(autouse=True)
def settings(monkeypatch):
    monkeypatch.delenv("VOICE_CONSENT_VERSION", raising=False)


# ── The version in force ──────────────────────────────────────────────────────


class TestCurrentVersion:
    def test_it_has_a_default(self):
        assert current_version() == DEFAULT_CONSENT_VERSION

    def test_the_setting_replaces_it(self, monkeypatch):
        monkeypatch.setenv("VOICE_CONSENT_VERSION", "2027-02-v2")

        assert current_version() == "2027-02-v2"

    def test_spaces_around_it_are_ignored(self, monkeypatch):
        monkeypatch.setenv("VOICE_CONSENT_VERSION", "  v3  ")

        assert current_version() == "v3"

    @pytest.mark.parametrize("value", ["", "   ", "\n"])
    def test_an_empty_setting_means_the_default(self, monkeypatch, value):
        monkeypatch.setenv("VOICE_CONSENT_VERSION", value)

        assert current_version() == DEFAULT_CONSENT_VERSION

    @pytest.mark.parametrize(
        "value", ["two words", "v1/2", "v1;", "<b>", "é", "a" * 65, "v1\nv2"]
    )
    def test_a_version_that_cannot_be_used_is_ignored_with_a_warning(
        self, monkeypatch, caplog, value
    ):
        monkeypatch.setenv("VOICE_CONSENT_VERSION", value)

        assert current_version() == DEFAULT_CONSENT_VERSION
        assert "VOICE_CONSENT_VERSION" in caplog.text

    def test_the_longest_version_is_accepted(self, monkeypatch):
        monkeypatch.setenv("VOICE_CONSENT_VERSION", "a" * 64)

        assert current_version() == "a" * 64

    def test_all_the_allowed_characters_are_accepted(self, monkeypatch):
        monkeypatch.setenv("VOICE_CONSENT_VERSION", "Az09._-")

        assert current_version() == "Az09._-"


# ── What is stored, as a status ───────────────────────────────────────────────


class TestBuildStatus:
    def test_nothing_stored_is_not_given(self):
        status = build_status(None, None)

        assert status == ConsentStatus(given=False, version=DEFAULT_CONSENT_VERSION)
        assert status.outdated is False

    def test_the_current_version_is_given(self):
        status = build_status(NOW, DEFAULT_CONSENT_VERSION)

        assert status.given is True
        assert status.accepted_at == NOW
        assert status.outdated is False

    def test_an_older_version_is_not_given_and_is_outdated(self):
        status = build_status(NOW, "2026-01-old")

        assert status.given is False
        assert status.outdated is True
        assert status.accepted_at is None
        assert status.version == DEFAULT_CONSENT_VERSION

    def test_a_time_with_no_version_is_outdated_not_given(self):
        status = build_status(NOW, None)

        assert (status.given, status.outdated) == (False, True)

    def test_a_version_with_no_time_is_not_an_agreement(self):
        status = build_status(None, DEFAULT_CONSENT_VERSION)

        assert (status.given, status.outdated) == (False, False)

    def test_raising_the_version_makes_everyone_outdated(self, monkeypatch):
        monkeypatch.setenv("VOICE_CONSENT_VERSION", "v2")

        status = build_status(NOW, DEFAULT_CONSENT_VERSION)

        assert (status.given, status.outdated, status.version) == (False, True, "v2")

    def test_versions_are_compared_exactly(self):
        assert build_status(NOW, DEFAULT_CONSENT_VERSION.upper()).given is False
        assert build_status(NOW, DEFAULT_CONSENT_VERSION + " ").given is False


class TestToDict:
    def test_a_given_agreement(self):
        data = build_status(NOW, DEFAULT_CONSENT_VERSION).to_dict()

        assert data == {
            "given": True,
            "version": DEFAULT_CONSENT_VERSION,
            "accepted_at": "2026-12-17T09:30:15Z",
            "outdated": False,
        }

    def test_no_agreement_has_no_time(self):
        data = build_status(None, None).to_dict()

        assert data["accepted_at"] is None
        assert data["given"] is False

    def test_an_outdated_agreement_shows_no_time(self):
        data = build_status(NOW, "old").to_dict()

        assert data["accepted_at"] is None
        assert data["outdated"] is True


# ── The service, on a dictionary ──────────────────────────────────────────────


class Users:
    """Stands in for the users table: id -> [time, version]."""

    def __init__(self, **rows):
        self.rows: dict[uuid.UUID, list] = {USER: [None, None]}
        self.rows.update(rows)
        self.writes: list[tuple] = []


def memory_consent(users: Users) -> VoiceConsentService:
    """A real VoiceConsentService whose database methods use `users` instead of
    Postgres. The route tests use it too."""
    service = VoiceConsentService()

    async def read(user_id):
        row = users.rows.get(user_id)
        return None if row is None else (row[0], row[1])

    async def write(user_id, at, version):
        users.writes.append((user_id, at, version))
        if user_id not in users.rows:
            return False
        users.rows[user_id] = [at, version]
        return True

    service._read = read
    service._write = write
    return service


def users_who_agreed(*user_ids) -> Users:
    """A table in which these users have agreed to the text in force now."""
    table = Users()
    table.rows = {
        uuid.UUID(str(user_id)): [NOW, DEFAULT_CONSENT_VERSION] for user_id in user_ids
    }
    return table


@pytest.fixture
def users():
    return Users()


@pytest.fixture
def service(users, monkeypatch):
    monkeypatch.setattr(vc, "_utcnow", lambda: NOW)
    return memory_consent(users)


class TestStatus:
    async def test_a_new_user_has_not_agreed(self, service):
        status = await service.status(USER)

        assert status.given is False
        assert status.outdated is False

    async def test_it_reads_an_agreement(self, service, users):
        users.rows[USER] = [NOW, DEFAULT_CONSENT_VERSION]

        status = await service.status(USER)

        assert status.given is True
        assert status.accepted_at == NOW

    async def test_the_id_may_be_text(self, service, users):
        users.rows[USER] = [NOW, DEFAULT_CONSENT_VERSION]

        assert (await service.status(str(USER))).given is True

    async def test_the_id_may_be_in_capitals_or_without_dashes(self, service, users):
        users.rows[USER] = [NOW, DEFAULT_CONSENT_VERSION]

        assert (await service.status(str(USER).upper())).given is True
        assert (await service.status(USER.hex)).given is True

    async def test_an_unknown_user_has_not_agreed(self, service):
        assert (await service.status(OTHER)).given is False

    @pytest.mark.parametrize("bad", ["", "nobody", "123", "None"])
    async def test_an_id_that_is_not_an_id_has_not_agreed(self, service, bad):
        assert (await service.status(bad)).given is False

    async def test_one_users_agreement_is_not_anothers(self, service, users):
        users.rows[OTHER] = [NOW, DEFAULT_CONSENT_VERSION]

        assert (await service.status(USER)).given is False
        assert (await service.status(OTHER)).given is True

    async def test_has_consent_follows_the_status(self, service, users):
        assert await service.has_consent(USER) is False
        users.rows[USER] = [NOW, DEFAULT_CONSENT_VERSION]
        assert await service.has_consent(USER) is True

    async def test_an_agreement_to_older_words_does_not_count(self, service, users):
        users.rows[USER] = [NOW, "2026-01-old"]

        status = await service.status(USER)

        assert (status.given, status.outdated) == (False, True)
        assert await service.has_consent(USER) is False

    async def test_a_database_error_is_not_hidden(self, service, monkeypatch):
        async def broken(user_id):
            raise ConnectionError("db down")

        monkeypatch.setattr(service, "_read", broken)

        with pytest.raises(ConnectionError):
            await service.status(USER)
        with pytest.raises(ConnectionError):
            await service.has_consent(USER)


class TestGive:
    async def test_it_records_the_time_and_the_version(self, service, users):
        status = await service.give(USER, DEFAULT_CONSENT_VERSION)

        assert status.given is True
        assert status.accepted_at == NOW
        assert users.rows[USER] == [NOW, DEFAULT_CONSENT_VERSION]

    async def test_it_is_seen_by_the_next_status(self, service):
        await service.give(USER, DEFAULT_CONSENT_VERSION)

        assert (await service.status(USER)).given is True

    async def test_the_id_may_be_text(self, service, users):
        await service.give(str(USER), DEFAULT_CONSENT_VERSION)

        assert users.rows[USER][0] == NOW

    async def test_giving_it_again_keeps_the_first_time(
        self, service, users, monkeypatch
    ):
        await service.give(USER, DEFAULT_CONSENT_VERSION)
        monkeypatch.setattr(vc, "_utcnow", lambda: LATER)

        status = await service.give(USER, DEFAULT_CONSENT_VERSION)

        assert status.accepted_at == NOW
        assert users.rows[USER][0] == NOW
        assert len(users.writes) == 1

    async def test_a_version_that_is_not_in_force_is_refused(self, service, users):
        with pytest.raises(HTTPException) as error:
            await service.give(USER, "2026-01-old")

        assert error.value.status_code == 409
        assert users.writes == []
        assert users.rows[USER] == [None, None]

    @pytest.mark.parametrize("version", ["", None, DEFAULT_CONSENT_VERSION.upper()])
    async def test_a_missing_or_altered_version_is_refused(self, service, version):
        with pytest.raises(HTTPException) as error:
            await service.give(USER, version)

        assert error.value.status_code == 409

    async def test_the_version_is_checked_against_the_setting_not_the_default(
        self, service, monkeypatch
    ):
        monkeypatch.setenv("VOICE_CONSENT_VERSION", "v2")

        with pytest.raises(HTTPException) as error:
            await service.give(USER, DEFAULT_CONSENT_VERSION)
        assert error.value.status_code == 409

        status = await service.give(USER, "v2")
        assert status.given is True

    async def test_an_outdated_agreement_is_renewed(self, service, users, monkeypatch):
        users.rows[USER] = [NOW, "2026-01-old"]
        monkeypatch.setattr(vc, "_utcnow", lambda: LATER)

        status = await service.give(USER, DEFAULT_CONSENT_VERSION)

        assert status.given is True
        assert users.rows[USER] == [LATER, DEFAULT_CONSENT_VERSION]

    async def test_an_unknown_user_is_not_found(self, service, users):
        with pytest.raises(HTTPException) as error:
            await service.give(OTHER, DEFAULT_CONSENT_VERSION)

        assert error.value.status_code == 404
        assert users.writes == []

    async def test_an_id_that_is_not_an_id_is_not_found(self, service, users):
        with pytest.raises(HTTPException) as error:
            await service.give("nobody", DEFAULT_CONSENT_VERSION)

        assert error.value.status_code == 404
        assert users.writes == []

    async def test_a_user_that_vanishes_before_the_write_is_not_found(
        self, service, monkeypatch
    ):
        async def gone(user_id, at, version):
            return False

        monkeypatch.setattr(service, "_write", gone)

        with pytest.raises(HTTPException) as error:
            await service.give(USER, DEFAULT_CONSENT_VERSION)

        assert error.value.status_code == 404

    async def test_it_only_changes_this_user(self, service, users):
        users.rows[OTHER] = [None, None]

        await service.give(USER, DEFAULT_CONSENT_VERSION)

        assert users.rows[OTHER] == [None, None]

    async def test_a_database_error_is_not_hidden(self, service, monkeypatch):
        async def broken(user_id, at, version):
            raise ConnectionError("db down")

        monkeypatch.setattr(service, "_write", broken)

        with pytest.raises(ConnectionError):
            await service.give(USER, DEFAULT_CONSENT_VERSION)


class TestWithdraw:
    async def test_it_clears_the_time_and_the_version(self, service, users):
        users.rows[USER] = [NOW, DEFAULT_CONSENT_VERSION]

        status = await service.withdraw(USER)

        assert status.given is False
        assert users.rows[USER] == [None, None]

    async def test_it_is_seen_by_the_next_status(self, service, users):
        users.rows[USER] = [NOW, DEFAULT_CONSENT_VERSION]

        await service.withdraw(USER)

        assert (await service.status(USER)).given is False

    async def test_it_is_not_an_error_when_there_is_nothing_to_withdraw(self, service):
        status = await service.withdraw(USER)

        assert status.given is False
        assert status.outdated is False

    async def test_it_clears_an_outdated_agreement_too(self, service, users):
        users.rows[USER] = [NOW, "2026-01-old"]

        await service.withdraw(USER)

        assert users.rows[USER] == [None, None]

    async def test_after_it_a_new_agreement_gets_a_new_time(self, service, monkeypatch):
        await service.give(USER, DEFAULT_CONSENT_VERSION)
        await service.withdraw(USER)
        monkeypatch.setattr(vc, "_utcnow", lambda: LATER)

        status = await service.give(USER, DEFAULT_CONSENT_VERSION)

        assert status.accepted_at == LATER

    async def test_it_gives_the_version_in_force(self, service, monkeypatch):
        monkeypatch.setenv("VOICE_CONSENT_VERSION", "v2")

        assert (await service.withdraw(USER)).version == "v2"

    async def test_an_unknown_user_is_not_found(self, service):
        with pytest.raises(HTTPException) as error:
            await service.withdraw(OTHER)

        assert error.value.status_code == 404

    async def test_an_id_that_is_not_an_id_is_not_found(self, service, users):
        with pytest.raises(HTTPException) as error:
            await service.withdraw("nobody")

        assert error.value.status_code == 404
        assert users.writes == []

    async def test_it_only_changes_this_user(self, service, users):
        users.rows[USER] = [NOW, DEFAULT_CONSENT_VERSION]
        users.rows[OTHER] = [NOW, DEFAULT_CONSENT_VERSION]

        await service.withdraw(USER)

        assert users.rows[OTHER] == [NOW, DEFAULT_CONSENT_VERSION]


class TestTheService:
    def test_it_is_built_with_no_arguments(self):
        VoiceConsentService()

    def test_the_time_is_in_utc_and_has_no_zone(self):
        now = vc._utcnow()

        assert now.tzinfo is None
        utc = datetime.now(timezone.utc).replace(tzinfo=None)
        assert abs((utc - now).total_seconds()) < 5


# ── The real database methods, on a fake session ──────────────────────────────


class FakeDb:
    """Stands in for an AsyncSessionLocal() session that holds one user."""

    def __init__(self, row):
        self.row = row
        self.commits = 0
        self.asked: list[tuple] = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def get(self, model, key):
        self.asked.append((model.__name__, key))
        return self.row

    async def commit(self):
        self.commits += 1


def stored_user(at=None, version=None):
    return SimpleNamespace(voice_consent_at=at, voice_consent_version=version)


@pytest.fixture
def real(monkeypatch):
    service = VoiceConsentService()

    def use(row):
        db = FakeDb(row)
        monkeypatch.setattr(vc, "AsyncSessionLocal", lambda: db)
        return db

    service.use = use
    return service


class TestTheRealDatabaseMethods:
    async def test_read_gives_the_time_and_the_version(self, real):
        db = real.use(stored_user(NOW, "v1"))

        assert await real._read(USER) == (NOW, "v1")
        assert db.asked == [("User", USER)]

    async def test_read_gives_nones_for_a_user_who_has_not_agreed(self, real):
        real.use(stored_user())

        assert await real._read(USER) == (None, None)

    async def test_read_gives_none_for_no_user(self, real):
        real.use(None)

        assert await real._read(USER) is None

    async def test_write_sets_both_columns_and_commits(self, real):
        row = stored_user()
        db = real.use(row)

        assert await real._write(USER, NOW, "v1") is True

        assert (row.voice_consent_at, row.voice_consent_version) == (NOW, "v1")
        assert db.commits == 1

    async def test_write_can_clear_both_columns(self, real):
        row = stored_user(NOW, "v1")
        real.use(row)

        assert await real._write(USER, None, None) is True

        assert (row.voice_consent_at, row.voice_consent_version) == (None, None)

    async def test_write_gives_false_and_commits_nothing_for_no_user(self, real):
        db = real.use(None)

        assert await real._write(USER, NOW, "v1") is False
        assert db.commits == 0

    async def test_the_whole_service_works_on_the_real_methods(self, real, monkeypatch):
        row = stored_user()
        real.use(row)
        monkeypatch.setattr(vc, "_utcnow", lambda: NOW)

        assert (await real.status(USER)).given is False
        assert (await real.give(USER, DEFAULT_CONSENT_VERSION)).given is True
        assert (await real.status(USER)).given is True
        assert (await real.withdraw(USER)).given is False
        assert (row.voice_consent_at, row.voice_consent_version) == (None, None)


class TestTheModelAndTheMigration:
    def test_the_user_has_two_nullable_columns(self):
        from app.database.models import User

        columns = User.__table__.columns
        for name in ("voice_consent_at", "voice_consent_version"):
            assert columns[name].nullable is True
            assert columns[name].default is None
            assert columns[name].server_default is None

    def test_the_migration_follows_the_delivery_one_and_nothing_follows_it(self):
        import re
        from pathlib import Path

        versions = Path(__file__).resolve().parents[3] / "alembic" / "versions"
        found = {}
        for path in versions.glob("*.py"):
            text = path.read_text()
            revision = re.search(r'^revision: str = "(\w+)"', text, re.MULTILINE)
            down = re.search(r'^down_revision: .* = "?(\w+)"?$', text, re.MULTILINE)
            found[revision.group(1)] = down.group(1)

        assert found["c9e4a7d12f05"] == "7a3d9f2b6c18"
        heads = set(found) - set(found.values())
        assert heads == {"c9e4a7d12f05"}

    def test_the_migration_adds_and_drops_the_same_two_columns(self):
        import importlib.util
        import sys
        from pathlib import Path
        from unittest.mock import MagicMock

        path = (
            Path(__file__).resolve().parents[3]
            / "alembic"
            / "versions"
            / "c9e4a7d12f05_voice_consent.py"
        )
        # The migration only needs `op`, so a stand-in for alembic is enough here, and
        # the test does not depend on how alembic is installed.
        op = MagicMock()
        fake_alembic = MagicMock(op=op)
        spec = importlib.util.spec_from_file_location("consent_migration", path)
        module = importlib.util.module_from_spec(spec)
        previous = sys.modules.get("alembic")
        sys.modules["alembic"] = fake_alembic
        try:
            spec.loader.exec_module(module)
        finally:
            if previous is None:
                del sys.modules["alembic"]
            else:
                sys.modules["alembic"] = previous
        module.upgrade()
        module.downgrade()

        added = [c.args[0:2] for c in op.add_column.call_args_list]
        assert [(t, col.name) for t, col in added] == [
            ("users", "voice_consent_at"),
            ("users", "voice_consent_version"),
        ]
        assert all(col.nullable for _, col in added)
        dropped = [c.args for c in op.drop_column.call_args_list]
        assert sorted(dropped) == [
            ("users", "voice_consent_at"),
            ("users", "voice_consent_version"),
        ]
