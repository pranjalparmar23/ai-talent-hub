"""VoiceConsentService — has this candidate agreed to record their voice?

Phase 8, task 12. Spoken answers send the candidate's voice to our server and from there
to Groq, which turns it into text (see docs/architecture/voice.md, "Privacy"). The
candidate has to agree to that first, and the agreement is kept on the user, on the
server, not only in the browser:

- it follows the candidate to every device, and
- it is checked by the API itself (/transcribe, Task 12 step 2), so a call that skips the
  screen is refused too.

    service = VoiceConsentService()
    status = await service.status(user_id)                 # what the screen asks
    status = await service.give(user_id, accepted_version) # "Agree and continue"
    status = await service.withdraw(user_id)               # "Withdraw"

Rules:

- The text has a version (`VOICE_CONSENT_VERSION`, default below). An agreement counts
  only for the version it was given for: when the text changes and the setting is
  raised, everyone is asked again. `status.outdated` tells the screen that this is a
  renewal and not a first time.
- `give` takes the version the candidate was shown. If the text changed between showing
  it and the click, it is refused (409), because the candidate agreed to other words.
- Giving it twice for the same version keeps the first time. Withdrawing clears both the
  time and the version: nothing is kept about an agreement that no longer stands.
- Withdrawing stops future recordings only. Answers and numbers that are already saved
  stay with the interview, as typed answers do.
- A database error is not swallowed. A gate that cannot read the agreement must not
  open, so the error reaches the caller.

NOTE: __init__ must stay argument-free, like the other services. Tests replace the thin
`_read` and `_write` methods, or `AsyncSessionLocal`.
"""

import logging
import os
import re
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone

from fastapi import HTTPException

from app.database.models import User
from app.database.postgres import AsyncSessionLocal

logger = logging.getLogger(__name__)

# Raise this (VOICE_CONSENT_VERSION) whenever the words of the consent dialog change in
# a way that matters, so that everybody is asked again.
DEFAULT_CONSENT_VERSION = "2026-12-v1"

_VERSION = re.compile(r"[A-Za-z0-9._-]{1,64}")


def current_version() -> str:
    """The version of the consent text that is in force now."""
    raw = os.getenv("VOICE_CONSENT_VERSION")
    if raw is None or not raw.strip():
        return DEFAULT_CONSENT_VERSION
    value = raw.strip()
    if not _VERSION.fullmatch(value):
        logger.warning(
            "Ignoring VOICE_CONSENT_VERSION: use 1 to 64 letters, digits, dots, "
            "dashes or underscores"
        )
        return DEFAULT_CONSENT_VERSION
    return value


def _utcnow() -> datetime:
    """Now in UTC, without a time zone: the columns are plain DateTime."""
    return datetime.now(timezone.utc).replace(tzinfo=None)


@dataclass(frozen=True)
class ConsentStatus:
    """Where the agreement stands. Nothing here is private to anyone but the caller."""

    given: bool
    # The version in force now: the version a new agreement has to be for.
    version: str
    accepted_at: datetime | None = None
    # True when there is an agreement, but for an older text. The screen asks again.
    outdated: bool = False

    def to_dict(self) -> dict:
        return {
            "given": self.given,
            "version": self.version,
            "accepted_at": (
                None if self.accepted_at is None else self.accepted_at.isoformat() + "Z"
            ),
            "outdated": self.outdated,
        }


def build_status(at: datetime | None, version: str | None) -> ConsentStatus:
    """The status for what is stored on a user. Pure."""
    now_in_force = current_version()
    if at is None:
        # A version with no time is not an agreement (a half-written row).
        return ConsentStatus(given=False, version=now_in_force)
    if version == now_in_force:
        return ConsentStatus(given=True, version=now_in_force, accepted_at=at)
    return ConsentStatus(given=False, version=now_in_force, outdated=True)


def _parse_user_id(user_id: str | uuid.UUID) -> uuid.UUID | None:
    if isinstance(user_id, uuid.UUID):
        return user_id
    try:
        return uuid.UUID(str(user_id))
    except ValueError:
        return None


class VoiceConsentService:
    def __init__(self):
        pass

    async def status(self, user_id: str | uuid.UUID) -> ConsentStatus:
        """Where the agreement of this user stands. An unknown user has not agreed."""
        uid = _parse_user_id(user_id)
        stored = None if uid is None else await self._read(uid)
        if stored is None:
            return ConsentStatus(given=False, version=current_version())
        return build_status(*stored)

    async def has_consent(self, user_id: str | uuid.UUID) -> bool:
        return (await self.status(user_id)).given

    async def give(
        self, user_id: str | uuid.UUID, accepted_version: str
    ) -> ConsentStatus:
        """Record the agreement to the text of `accepted_version`.

        409 when that is not the version in force (the text changed after the screen
        showed it), 404 when the user does not exist."""
        if accepted_version != current_version():
            raise HTTPException(
                status_code=409,
                detail="The consent text has changed. Please read it again.",
            )
        uid = _parse_user_id(user_id)
        stored = None if uid is None else await self._read(uid)
        if uid is None or stored is None:
            raise HTTPException(status_code=404, detail="User not found")
        already = build_status(*stored)
        if already.given:
            return already
        at = _utcnow()
        if not await self._write(uid, at, accepted_version):
            raise HTTPException(status_code=404, detail="User not found")
        return build_status(at, accepted_version)

    async def withdraw(self, user_id: str | uuid.UUID) -> ConsentStatus:
        """Clear the agreement. Doing it when there is none is fine."""
        uid = _parse_user_id(user_id)
        if uid is None or not await self._write(uid, None, None):
            raise HTTPException(status_code=404, detail="User not found")
        return ConsentStatus(given=False, version=current_version())

    # ── Postgres access (thin, so unit tests can override them) ────────────

    async def _read(
        self, user_id: uuid.UUID
    ) -> tuple[datetime | None, str | None] | None:
        """(time, version) as stored, or None when there is no such user."""
        async with AsyncSessionLocal() as db:
            row = await db.get(User, user_id)
            if row is None:
                return None
            return row.voice_consent_at, row.voice_consent_version

    async def _write(
        self, user_id: uuid.UUID, at: datetime | None, version: str | None
    ) -> bool:
        """Store the agreement. False when there is no such user."""
        async with AsyncSessionLocal() as db:
            row = await db.get(User, user_id)
            if row is None:
                return False
            row.voice_consent_at = at
            row.voice_consent_version = version
            await db.commit()
            return True
