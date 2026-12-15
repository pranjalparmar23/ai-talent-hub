"""DeliveryStore — keeps the delivery numbers of a recording until its answer is sent.

Phase 8, task 10. A spoken answer is turned into text at /transcribe, and the
candidate may edit that text before it is sent through /respond. The numbers about how
the answer was spoken (pace, filler words, long pauses; see delivery_metrics) are
worked out at /transcribe, kept here, and picked up again at /respond:

    store = DeliveryStore()
    clip_id = await store.save(session_id, metrics)       # at /transcribe
    parts = await store.take(session_id, [clip_id, ...])  # at /respond

Design:

- The browser never sends numbers back, only the `clip_id`s that /transcribe gave it.
  The server looks the numbers up, so nobody can make up a delivery result, and a
  typed answer has none.
- A clip is bound to its interview: the key holds the session id, and /respond has
  already checked that the session belongs to the caller. A clip id from another
  interview finds nothing.
- `take` removes what it reads (Redis GETDEL, one atomic step), so a clip counts once.
  Two requests that send the same clip id cannot both use it.
- Only numbers are kept: counts, seconds and filler names from a fixed list. No audio,
  no text and no word-by-word times.
- Entries expire after `VOICE_DELIVERY_TTL_SECONDS` (2 hours by default), so a
  recording that is never sent leaves nothing behind.
- The store is **fail-open**: a Redis problem makes `save` return None (the answer
  just has no delivery numbers) and `take` return nothing. The interview keeps working.
- Nothing here logs numbers, only the kind of error.

NOTE: __init__ must stay argument-free, like the other services. Tests set the
`client` and `ttl_seconds` attributes instead.
"""

import json
import logging
import re
import secrets
import uuid
from collections.abc import Iterable

from app.services.delivery_metrics import DeliveryMetrics
from app.services.speech_service import _int_setting

logger = logging.getLogger(__name__)

KEY_PREFIX = "voice:delivery:"
DEFAULT_TTL_SECONDS = 2 * 3600
# More recordings than this for one answer are not looked up. A candidate who records
# an answer in a few goes still fits; a long list of made-up ids does not.
MAX_CLIPS_PER_ANSWER = 10

_CLIP_ID = re.compile(r"[0-9a-f]{32}")


class DeliveryStore:
    def __init__(self):
        self.ttl_seconds = _int_setting(
            "VOICE_DELIVERY_TTL_SECONDS", DEFAULT_TTL_SECONDS
        )
        self._client = None

    @property
    def client(self):
        if self._client is None:
            from app.database.redis import redis_client

            self._client = redis_client
        return self._client

    @client.setter
    def client(self, value):
        self._client = value

    @staticmethod
    def key(session_id: str, clip_id: str) -> str:
        """The Redis key of one recording of one interview.

        The interview routes accept an id in any spelling that `uuid.UUID` reads
        (capitals, braces, no dashes), so the id is written in one form here:
        the same interview always has the same keys."""
        try:
            session_id = str(uuid.UUID(str(session_id)))
        except ValueError:
            pass
        return f"{KEY_PREFIX}{session_id}:{clip_id}"

    async def save(self, session_id: str, metrics: DeliveryMetrics) -> str | None:
        """Keep the numbers of one recording. Returns its `clip_id`, or None when
        nothing was kept (no words were measured, or Redis is not available).
        Never raises."""
        if not session_id or metrics.words <= 0:
            return None
        clip_id = secrets.token_hex(16)
        try:
            await self.client.set(
                self.key(session_id, clip_id),
                json.dumps(metrics.to_dict()),
                ex=self.ttl_seconds,
            )
        except Exception as exc:
            logger.warning("Delivery store write failed (%s)", type(exc).__name__)
            return None
        return clip_id

    async def take(
        self, session_id: str, clip_ids: Iterable[str]
    ) -> list[DeliveryMetrics]:
        """The numbers of these recordings, in the order given, and removed from the
        store. An id that is badly formed, unknown, expired, already used, from another
        interview or damaged is skipped. Never raises."""
        wanted: list[str] = []
        for clip_id in clip_ids:
            if (
                isinstance(clip_id, str)
                and _CLIP_ID.fullmatch(clip_id)
                and clip_id not in wanted
            ):
                wanted.append(clip_id)
            if len(wanted) == MAX_CLIPS_PER_ANSWER:
                break

        taken: list[DeliveryMetrics] = []
        for clip_id in wanted:
            try:
                stored = await self.client.getdel(self.key(session_id, clip_id))
            except Exception as exc:
                # Redis is not available: the next id would fail the same way.
                logger.warning("Delivery store read failed (%s)", type(exc).__name__)
                break
            if stored is None:
                continue
            try:
                metrics = DeliveryMetrics.from_dict(json.loads(stored))
            except (ValueError, TypeError):
                metrics = None
            if metrics is None:
                logger.warning("Delivery store entry is damaged")
                continue
            taken.append(metrics)
        return taken
