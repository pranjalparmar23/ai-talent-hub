"""Unit tests for InterviewService.

The agents, Redis and the four thin Postgres methods are all replaced with
in-memory fakes, so these tests exercise the orchestration logic only:
completion rules, ownership, cache-vs-DB history handling, feedback caching, and
the knowledge sources / notice that the opening question passes on to the app.
"""

import inspect
import logging
import uuid
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.agents.shared.memory_agent import MemoryAgent
from app.services import interview_service as interview_module
from app.services.delivery_metrics import combine
from app.services.delivery_report import answer_entry
from app.services.interview_service import (
    CLOSING_MESSAGE,
    MAX_QUESTIONS,
    InterviewService,
)
from tests.unit.agents.test_memory_agent import FakeRedis
from tests.unit.services.test_delivery_store import StoreRedis, spoken
from tests.unit.services.test_voice_quota_service import FakeClock

USER_ID = str(uuid.uuid4())
OTHER_USER_ID = str(uuid.uuid4())


SOURCE = {
    "title": "Behavioral interview guide",
    "url": "https://example.com/behavioral",
    "licence": "CC BY-NC-SA 4.0",
    "attribution": "Behavioral interview guide (example.com)",
}
NOTICE = "Not based on our reviewed sources."


class FakeInterviewer:
    """Returns the same shape as InterviewAgent.start_session().

    Set `sources` / `notice` to script a grounded or an ungrounded opening question.
    """

    def __init__(self, sources=None, notice=None):
        self.sources = sources or []
        self.notice = notice
        self.followup_calls: list[dict] = []

    async def start_session(self, company, role, max_questions=6):
        return {
            "question": f"Opening for {role} at {company}",
            "session_started": True,
            "grounded": bool(self.sources),
            "sources": list(self.sources),
            "notice": self.notice,
        }

    async def followup(self, history, response, **kwargs):
        self.followup_calls.append({"history": list(history), **kwargs})
        return f"Follow-up #{kwargs['question_number']}"


class FakeEvaluator:
    def __init__(self, parse_error=False):
        self.calls = 0
        self.parse_error = parse_error
        self.keywords: list[set[str]] = []  # the keyword arguments of each call
        self.spoken_answers: list[int] | None = None  # as of the latest call

    async def evaluate_interview(
        self, history, *, company="", role="", spoken_answers=()
    ):
        self.calls += 1
        self.keywords.append({"company", "role", "spoken_answers"})
        self.spoken_answers = list(spoken_answers)
        result = {
            "scores": {
                "communication": 8.0,
                "technical_knowledge": 6.0,
                "problem_solving": 7.0,
                "confidence": 7.0,
            },
            "overall_score": 7.0,
            "strengths": ["Clear"],
            "improvements": ["Be specific"],
            "summary": "Good.",
        }
        if self.parse_error:
            result["_parse_error"] = True
        return result


class BrokenRedis:
    """Every call fails, like an unreachable Redis."""

    def __getattr__(self, name):
        async def _fail(*args, **kwargs):
            raise ConnectionError("redis down")

        return _fail


@pytest.fixture
def redis():
    return FakeRedis()


@pytest.fixture
def svc(monkeypatch, redis):
    monkeypatch.setenv("GROQ_API_KEY", "test-key")
    service = InterviewService()
    service.interviewer = FakeInterviewer()
    service.evaluator = FakeEvaluator()
    service.memory_factory = lambda sid: MemoryAgent(sid, client=redis)

    rows: dict[uuid.UUID, dict] = {}
    service.rows = rows  # exposed for assertions
    # The delivery store has its own fake Redis, so a test can see its keys.
    service.delivery_redis = StoreRedis(FakeClock())
    service.delivery.client = service.delivery_redis

    async def create_row(
        session_id, user_id, company, role, history, sources=None, notice=None
    ):
        rows[session_id] = {
            "id": session_id,
            "user_id": str(user_id),
            "company": company,
            "role": role,
            "history": list(history),
            "feedback": None,
            "sources": list(sources or []),
            "notice": notice,
            "delivery": [],
        }

    async def get_row(session_id, user_id):
        try:
            sid = uuid.UUID(session_id)
        except ValueError:
            raise HTTPException(404, "Interview session not found.")
        row = rows.get(sid)
        if row is None or row["user_id"] != str(user_id):
            raise HTTPException(404, "Interview session not found.")
        return {k: v for k, v in row.items() if k != "user_id"}

    async def save_history(session_id, history):
        rows[session_id]["history"] = list(history)

    async def save_feedback(session_id, feedback):
        rows[session_id]["feedback"] = feedback

    async def save_delivery(session_id, entries):
        rows[session_id]["delivery"] = list(entries)

    service._create_row = create_row
    service._get_row = get_row
    service._save_history = save_history
    service._save_feedback = save_feedback
    service._save_delivery = save_delivery
    return service


async def _start(svc):
    return await svc.start_session("Amazon", "SDE II", USER_ID)


async def _answer(svc, sid, text="my answer", clips=()):
    return await svc.process_response(sid, text, USER_ID, clips)


async def _recording(svc, sid, metrics=None):
    """A recording as /transcribe leaves it: its numbers are kept, and it has a name."""
    return await svc.delivery.save(sid, metrics or spoken())


def _delivery(svc, sid):
    return svc.rows[uuid.UUID(sid)]["delivery"]


# ── start ─────────────────────────────────────────────────────────────


class TestStart:
    @pytest.mark.asyncio
    async def test_creates_session_and_returns_first_question(self, svc, redis):
        result = await _start(svc)

        assert result["question"] == "Opening for SDE II at Amazon"
        assert result["question_number"] == 1
        assert result["max_questions"] == MAX_QUESTIONS
        sid = uuid.UUID(result["session_id"])
        assert svc.rows[sid]["history"] == [
            {"role": "ai", "content": result["question"]}
        ]
        # Redis cache seeded too
        cached = await MemoryAgent(result["session_id"], client=redis).get_history()
        assert cached == svc.rows[sid]["history"]

    @pytest.mark.asyncio
    async def test_passes_sources_on_to_the_caller(self, svc):
        svc.interviewer = FakeInterviewer(sources=[SOURCE])

        result = await _start(svc)

        assert result["sources"] == [SOURCE]
        assert result["notice"] is None

    @pytest.mark.asyncio
    async def test_passes_the_notice_on_when_nothing_reviewed_matched(self, svc):
        svc.interviewer = FakeInterviewer(notice=NOTICE)

        result = await _start(svc)

        assert result["sources"] == []
        assert result["notice"] == NOTICE

    @pytest.mark.asyncio
    async def test_agent_result_without_sources_still_works(self, svc):
        """An agent result with only a question gives an empty list and no notice."""

        class BareInterviewer(FakeInterviewer):
            async def start_session(self, company, role, max_questions=6):
                return {"question": "Opening"}

        svc.interviewer = BareInterviewer()

        result = await _start(svc)

        assert result["question"] == "Opening"
        assert result["sources"] == []
        assert result["notice"] is None

    @pytest.mark.asyncio
    async def test_sources_and_notice_are_saved_on_the_session_row(self, svc):
        svc.interviewer = FakeInterviewer(sources=[SOURCE], notice=NOTICE)

        result = await _start(svc)

        row = svc.rows[uuid.UUID(result["session_id"])]
        assert row["sources"] == [SOURCE]
        assert row["notice"] == NOTICE

    @pytest.mark.asyncio
    async def test_nothing_to_save_gives_an_empty_list_and_no_notice(self, svc):
        result = await _start(svc)

        row = svc.rows[uuid.UUID(result["session_id"])]
        assert row["sources"] == []
        assert row["notice"] is None

    @pytest.mark.asyncio
    async def test_sources_stay_out_of_the_history_and_the_cache(self, svc, redis):
        svc.interviewer = FakeInterviewer(sources=[SOURCE], notice=NOTICE)

        result = await _start(svc)

        row = svc.rows[uuid.UUID(result["session_id"])]
        assert all(set(m) == {"role", "content"} for m in row["history"])
        cached = await MemoryAgent(result["session_id"], client=redis).get_history()
        assert all(set(m) == {"role", "content"} for m in cached)

    @pytest.mark.asyncio
    async def test_later_responses_carry_no_sources(self, svc):
        svc.interviewer = FakeInterviewer(sources=[SOURCE])
        started = await _start(svc)

        reply = await _answer(svc, started["session_id"])

        assert "sources" not in reply
        assert "notice" not in reply

    @pytest.mark.asyncio
    async def test_company_and_role_trimmed(self, svc):
        result = await svc.start_session("  Google ", " SWE  ", USER_ID)
        sid = uuid.UUID(result["session_id"])
        assert svc.rows[sid]["company"] == "Google"
        assert svc.rows[sid]["role"] == "SWE"

    @pytest.mark.asyncio
    async def test_bad_user_id_rejected(self, svc):
        with pytest.raises(HTTPException) as exc:
            await svc.start_session("A", "B", "not-a-uuid")
        assert exc.value.status_code == 401


# ── respond ───────────────────────────────────────────────────────────


class TestRespond:
    @pytest.mark.asyncio
    async def test_returns_followup_and_persists(self, svc):
        sid = (await _start(svc))["session_id"]

        result = await _answer(svc, sid, "I build APIs.")

        assert result["question"] == "Follow-up #2"
        assert result["session_complete"] is False
        assert result["question_number"] == 2
        history = svc.rows[uuid.UUID(sid)]["history"]
        assert [m["role"] for m in history] == ["ai", "human", "ai"]
        assert history[1]["content"] == "I build APIs."

    @pytest.mark.asyncio
    async def test_followup_gets_context(self, svc):
        sid = (await _start(svc))["session_id"]
        await _answer(svc, sid)

        call = svc.interviewer.followup_calls[0]
        assert call["company"] == "Amazon"
        assert call["role"] == "SDE II"
        assert call["question_number"] == 2
        assert call["max_questions"] == MAX_QUESTIONS
        # history handed to the agent already includes the latest answer
        assert call["history"][-1] == {"role": "human", "content": "my answer"}

    @pytest.mark.asyncio
    async def test_blank_response_rejected(self, svc):
        sid = (await _start(svc))["session_id"]
        with pytest.raises(HTTPException) as exc:
            await _answer(svc, sid, "   ")
        assert exc.value.status_code == 400

    @pytest.mark.asyncio
    async def test_final_answer_completes_interview_without_llm_call(self, svc):
        sid = (await _start(svc))["session_id"]

        results = [await _answer(svc, sid) for _ in range(MAX_QUESTIONS)]

        assert [r["session_complete"] for r in results] == [False] * (
            MAX_QUESTIONS - 1
        ) + [True]
        assert results[-1]["question"] == CLOSING_MESSAGE
        # the closing message is not LLM-generated
        assert len(svc.interviewer.followup_calls) == MAX_QUESTIONS - 1

    @pytest.mark.asyncio
    async def test_answer_after_completion_is_conflict(self, svc):
        sid = (await _start(svc))["session_id"]
        for _ in range(MAX_QUESTIONS):
            await _answer(svc, sid)

        with pytest.raises(HTTPException) as exc:
            await _answer(svc, sid)
        assert exc.value.status_code == 409

    @pytest.mark.asyncio
    async def test_answer_after_feedback_is_conflict(self, svc):
        sid = (await _start(svc))["session_id"]
        await _answer(svc, sid)
        await svc.generate_feedback(sid, USER_ID)

        with pytest.raises(HTTPException) as exc:
            await _answer(svc, sid)
        assert exc.value.status_code == 409


# ── ownership / ids ───────────────────────────────────────────────────


class TestAccessControl:
    @pytest.mark.asyncio
    async def test_other_users_session_is_404(self, svc):
        sid = (await _start(svc))["session_id"]

        for call in (
            svc.process_response(sid, "hi", OTHER_USER_ID),
            svc.generate_feedback(sid, OTHER_USER_ID),
            svc.get_session(sid, OTHER_USER_ID),
        ):
            with pytest.raises(HTTPException) as exc:
                await call
            assert exc.value.status_code == 404

    @pytest.mark.asyncio
    async def test_real_get_row_rejects_malformed_ids_before_touching_db(self):
        # Bound to the real class method (no fakes): bad UUIDs must 404 immediately.
        for sid, uid in (("not-a-uuid", USER_ID), (str(uuid.uuid4()), "nope")):
            with pytest.raises(HTTPException) as exc:
                await InterviewService._get_row(object(), sid, uid)
            assert exc.value.status_code == 404


# ── cache vs database ─────────────────────────────────────────────────


class TestHistoryRecovery:
    @pytest.mark.asyncio
    async def test_expired_redis_falls_back_to_db_and_reseeds(self, svc, redis):
        sid = (await _start(svc))["session_id"]
        await _answer(svc, sid, "first answer")
        redis.lists.clear()  # simulate TTL expiry

        result = await _answer(svc, sid, "second answer")

        # conversation continued from the DB copy, not from scratch
        assert result["question_number"] == 3
        call = svc.interviewer.followup_calls[-1]
        assert [m["content"] for m in call["history"] if m["role"] == "human"] == [
            "first answer",
            "second answer",
        ]
        cached = await MemoryAgent(sid, client=redis).get_history()
        assert cached == svc.rows[uuid.UUID(sid)]["history"]

    @pytest.mark.asyncio
    async def test_redis_outage_does_not_break_the_interview(self, svc):
        sid = (await _start(svc))["session_id"]
        svc.memory_factory = lambda s: MemoryAgent(s, client=BrokenRedis())

        result = await _answer(svc, sid, "still works")

        assert result["question"] == "Follow-up #2"
        history = svc.rows[uuid.UUID(sid)]["history"]
        assert history[-2]["content"] == "still works"

    @pytest.mark.asyncio
    async def test_stale_cache_loses_to_longer_db_history(self, svc, redis):
        sid = (await _start(svc))["session_id"]
        await _answer(svc, sid, "a1")
        # cache falls behind the database (e.g. a failed cache write earlier)
        redis.lists[f"interview:history:{sid}"] = redis.lists[
            f"interview:history:{sid}"
        ][:1]

        await _answer(svc, sid, "a2")

        humans = [
            m["content"]
            for m in svc.rows[uuid.UUID(sid)]["history"]
            if m["role"] == "human"
        ]
        assert humans == ["a1", "a2"]


# ── feedback ──────────────────────────────────────────────────────────


class TestFeedback:
    @pytest.mark.asyncio
    async def test_requires_at_least_one_answer(self, svc):
        sid = (await _start(svc))["session_id"]
        with pytest.raises(HTTPException) as exc:
            await svc.generate_feedback(sid, USER_ID)
        assert exc.value.status_code == 400
        assert svc.evaluator.calls == 0

    @pytest.mark.asyncio
    async def test_generated_saved_and_cached(self, svc):
        sid = (await _start(svc))["session_id"]
        await _answer(svc, sid)

        first = await svc.generate_feedback(sid, USER_ID)
        second = await svc.generate_feedback(sid, USER_ID)

        assert first["overall_score"] == 7.0
        assert first["parse_error"] is False
        assert second["scores"] == first["scores"]
        assert svc.evaluator.calls == 1  # second call served from the DB copy
        assert svc.rows[uuid.UUID(sid)]["feedback"] is not None

    @pytest.mark.asyncio
    async def test_early_finish_allowed_before_all_questions(self, svc):
        sid = (await _start(svc))["session_id"]
        await _answer(svc, sid)
        await _answer(svc, sid)
        result = await svc.generate_feedback(sid, USER_ID)
        assert result["overall_score"] == 7.0

    @pytest.mark.asyncio
    async def test_parse_error_is_flagged_and_not_cached(self, svc):
        svc.evaluator = FakeEvaluator(parse_error=True)
        sid = (await _start(svc))["session_id"]
        await _answer(svc, sid)

        first = await svc.generate_feedback(sid, USER_ID)
        assert first["parse_error"] is True
        assert svc.rows[uuid.UUID(sid)]["feedback"] is None

        await svc.generate_feedback(sid, USER_ID)
        assert svc.evaluator.calls == 2  # retried, since nothing was cached


# ── get_session ───────────────────────────────────────────────────────


class TestGetSession:
    @pytest.mark.asyncio
    async def test_fresh_session(self, svc):
        sid = (await _start(svc))["session_id"]
        state = await svc.get_session(sid, USER_ID)

        assert state["company"] == "Amazon"
        assert state["role"] == "SDE II"
        assert state["messages"] == [
            {"role": "interviewer", "content": "Opening for SDE II at Amazon"}
        ]
        assert state["question_number"] == 1
        assert state["session_complete"] is False
        assert state["feedback_ready"] is False

    @pytest.mark.asyncio
    async def test_returns_the_saved_sources_and_notice(self, svc):
        svc.interviewer = FakeInterviewer(sources=[SOURCE], notice=NOTICE)
        sid = (await _start(svc))["session_id"]

        state = await svc.get_session(sid, USER_ID)

        assert state["sources"] == [SOURCE]
        assert state["notice"] == NOTICE

    @pytest.mark.asyncio
    async def test_sources_survive_the_conversation_and_the_cache(self, svc, redis):
        svc.interviewer = FakeInterviewer(sources=[SOURCE])
        sid = (await _start(svc))["session_id"]
        await _answer(svc, sid)
        await MemoryAgent(
            sid, client=redis
        ).clear()  # cache expired: the row is the only copy

        state = await svc.get_session(sid, USER_ID)

        assert state["sources"] == [SOURCE]
        assert len(state["messages"]) == 3

    @pytest.mark.asyncio
    async def test_session_without_sources_has_an_empty_list_and_no_notice(self, svc):
        sid = (await _start(svc))["session_id"]
        state = await svc.get_session(sid, USER_ID)
        assert state["sources"] == []
        assert state["notice"] is None

    @pytest.mark.asyncio
    async def test_session_saved_before_sources_were_stored_still_loads(self, svc):
        """An old row has no sources or notice; the screen must still get an answer."""
        sid = (await _start(svc))["session_id"]
        original = svc._get_row

        async def old_row(session_id, user_id):
            row = await original(session_id, user_id)
            return {**row, "sources": [], "notice": None}

        svc._get_row = old_row
        state = await svc.get_session(sid, USER_ID)
        assert state["sources"] == []
        assert state["notice"] is None

    @pytest.mark.asyncio
    async def test_complete_and_feedback_flags(self, svc):
        sid = (await _start(svc))["session_id"]
        for _ in range(MAX_QUESTIONS):
            await _answer(svc, sid)
        state = await svc.get_session(sid, USER_ID)
        assert state["session_complete"] is True
        assert state["question_number"] == MAX_QUESTIONS
        assert state["feedback_ready"] is False

        await svc.generate_feedback(sid, USER_ID)
        assert (await svc.get_session(sid, USER_ID))["feedback_ready"] is True

    @pytest.mark.asyncio
    async def test_feedback_before_finishing_marks_session_complete(self, svc):
        sid = (await _start(svc))["session_id"]
        await _answer(svc, sid)
        await svc.generate_feedback(sid, USER_ID)
        assert (await svc.get_session(sid, USER_ID))["session_complete"] is True


# ── delivery numbers (Phase 8, task 10) ───────────────────────────────


class TestSpokenAnswers:
    @pytest.mark.asyncio
    async def test_the_numbers_of_a_spoken_answer_are_saved_with_its_number(self, svc):
        sid = (await _start(svc))["session_id"]
        metrics = spoken(words=87)
        clip = await _recording(svc, sid, metrics)

        await _answer(svc, sid, clips=[clip])

        assert _delivery(svc, sid) == [answer_entry(1, metrics)]

    @pytest.mark.asyncio
    async def test_each_answer_gets_its_own_number(self, svc):
        sid = (await _start(svc))["session_id"]
        first, second = spoken(words=10), spoken(words=20)

        await _answer(svc, sid, clips=[await _recording(svc, sid, first)])
        await _answer(svc, sid)  # typed
        await _answer(svc, sid, clips=[await _recording(svc, sid, second)])

        assert _delivery(svc, sid) == [answer_entry(1, first), answer_entry(3, second)]

    @pytest.mark.asyncio
    async def test_a_typed_answer_has_no_entry(self, svc):
        sid = (await _start(svc))["session_id"]

        await _answer(svc, sid)

        assert _delivery(svc, sid) == []

    @pytest.mark.asyncio
    async def test_the_recordings_of_one_answer_are_added_together(self, svc):
        sid = (await _start(svc))["session_id"]
        first, second = spoken(words=40, seconds=15.0), spoken(words=25, seconds=9.0)
        clips = [
            await _recording(svc, sid, first),
            await _recording(svc, sid, second),
        ]

        await _answer(svc, sid, clips=clips)

        assert _delivery(svc, sid) == [answer_entry(1, combine([first, second]))]

    @pytest.mark.asyncio
    async def test_a_recording_counts_once(self, svc):
        sid = (await _start(svc))["session_id"]
        clip = await _recording(svc, sid)

        await _answer(svc, sid, clips=[clip])
        await _answer(svc, sid, clips=[clip])

        assert [e["answer"] for e in _delivery(svc, sid)] == [1]

    @pytest.mark.asyncio
    async def test_an_unknown_recording_is_ignored_and_the_answer_goes_through(
        self, svc
    ):
        sid = (await _start(svc))["session_id"]

        result = await _answer(svc, sid, clips=["f" * 32, "not an id"])

        assert result["question"] == "Follow-up #2"
        assert _delivery(svc, sid) == []

    @pytest.mark.asyncio
    async def test_a_recording_of_another_interview_is_ignored(self, svc):
        sid = (await _start(svc))["session_id"]
        other = (await _start(svc))["session_id"]
        clip = await _recording(svc, other)

        await _answer(svc, sid, clips=[clip])

        assert _delivery(svc, sid) == []
        assert len(await svc.delivery.take(other, [clip])) == 1  # still there

    @pytest.mark.asyncio
    async def test_earlier_entries_are_kept(self, svc):
        sid = (await _start(svc))["session_id"]
        first, second = spoken(words=11), spoken(words=22)

        await _answer(svc, sid, clips=[await _recording(svc, sid, first)])
        await _answer(svc, sid, clips=[await _recording(svc, sid, second)])

        assert [e["words"] for e in _delivery(svc, sid)] == [11, 22]

    @pytest.mark.asyncio
    async def test_the_last_answer_can_be_spoken_too(self, svc):
        sid = (await _start(svc))["session_id"]
        for _ in range(MAX_QUESTIONS - 1):
            await _answer(svc, sid)
        clip = await _recording(svc, sid)

        result = await _answer(svc, sid, clips=[clip])

        assert result["session_complete"] is True
        assert [e["answer"] for e in _delivery(svc, sid)] == [MAX_QUESTIONS]

    @pytest.mark.asyncio
    async def test_a_spelling_of_the_interview_id_does_not_matter(self, svc):
        sid = (await _start(svc))["session_id"]
        clip = await _recording(svc, sid)

        # The route passes the id as it is in the URL.
        await svc.process_response(sid.upper(), "my answer", USER_ID, [clip])

        assert [e["answer"] for e in _delivery(svc, sid)] == [1]

    @pytest.mark.asyncio
    async def test_the_numbers_stay_out_of_the_history_and_the_cache(self, svc, redis):
        sid = (await _start(svc))["session_id"]
        clip = await _recording(svc, sid)

        await _answer(svc, sid, clips=[clip])

        history = svc.rows[uuid.UUID(sid)]["history"]
        assert all(set(m) == {"role", "content"} for m in history)
        assert "speaking_seconds" not in str(redis.lists)

    @pytest.mark.asyncio
    async def test_the_interviewer_is_not_told_about_delivery(self, svc):
        sid = (await _start(svc))["session_id"]
        clip = await _recording(svc, sid)

        await _answer(svc, sid, clips=[clip])

        call = svc.interviewer.followup_calls[0]
        assert "speaking_seconds" not in str(call)
        assert "delivery" not in call

    @pytest.mark.asyncio
    async def test_the_numbers_are_saved_after_the_answer(self, svc):
        sid = (await _start(svc))["session_id"]
        clip = await _recording(svc, sid)
        order = []
        save_history, save_delivery = svc._save_history, svc._save_delivery

        async def history(*args):
            order.append("history")
            await save_history(*args)

        async def delivery(*args):
            order.append("delivery")
            await save_delivery(*args)

        svc._save_history, svc._save_delivery = history, delivery

        await _answer(svc, sid, clips=[clip])

        assert order == ["history", "delivery"]


class TestSpokenAnswersThatFail:
    @pytest.mark.asyncio
    async def test_a_request_that_fails_leaves_the_recordings_for_a_retry(self, svc):
        sid = (await _start(svc))["session_id"]
        metrics = spoken(words=33)
        clip = await _recording(svc, sid, metrics)

        async def broken(*args, **kwargs):
            raise RuntimeError("the interviewer is down")

        svc.interviewer.followup = broken
        with pytest.raises(RuntimeError):
            await _answer(svc, sid, clips=[clip])
        del svc.interviewer.followup  # the fake's own method is back
        await _answer(svc, sid, clips=[clip])

        assert _delivery(svc, sid) == [answer_entry(1, metrics)]

    @pytest.mark.asyncio
    async def test_a_refused_answer_leaves_the_recordings(self, svc):
        sid = (await _start(svc))["session_id"]
        clip = await _recording(svc, sid)

        with pytest.raises(HTTPException):
            await _answer(svc, sid, text="   ", clips=[clip])

        assert len(await svc.delivery.take(sid, [clip])) == 1

    @pytest.mark.asyncio
    async def test_an_answer_to_a_finished_interview_leaves_the_recordings(self, svc):
        sid = (await _start(svc))["session_id"]
        for _ in range(MAX_QUESTIONS):
            await _answer(svc, sid)
        clip = await _recording(svc, sid)

        with pytest.raises(HTTPException) as exc:
            await _answer(svc, sid, clips=[clip])

        assert exc.value.status_code == 409
        assert len(await svc.delivery.take(sid, [clip])) == 1

    @pytest.mark.asyncio
    async def test_someone_elses_interview_does_not_use_up_the_recordings(self, svc):
        sid = (await _start(svc))["session_id"]
        clip = await _recording(svc, sid)

        with pytest.raises(HTTPException) as exc:
            await svc.process_response(sid, "hi", OTHER_USER_ID, [clip])

        assert exc.value.status_code == 404
        assert len(await svc.delivery.take(sid, [clip])) == 1

    @pytest.mark.asyncio
    async def test_redis_being_down_does_not_stop_the_answer(self, svc):
        sid = (await _start(svc))["session_id"]
        clip = await _recording(svc, sid)
        svc.delivery_redis.down = True

        result = await _answer(svc, sid, clips=[clip])

        assert result["question"] == "Follow-up #2"
        assert _delivery(svc, sid) == []
        assert svc._count_answers(svc.rows[uuid.UUID(sid)]["history"]) == 1

    @pytest.mark.asyncio
    async def test_a_failure_to_save_the_numbers_does_not_stop_the_answer(
        self, svc, caplog
    ):
        sid = (await _start(svc))["session_id"]
        clip = await _recording(svc, sid, spoken(words=4321))

        async def broken(session_id, entries):
            raise ConnectionError("postgres is down")

        svc._save_delivery = broken

        with caplog.at_level(logging.WARNING):
            result = await _answer(svc, sid, clips=[clip])

        assert result["question"] == "Follow-up #2"
        assert svc._count_answers(svc.rows[uuid.UUID(sid)]["history"]) == 1
        assert "Delivery numbers not saved (ConnectionError)" in caplog.text
        assert "postgres is down" not in caplog.text
        assert "4321" not in caplog.text

    @pytest.mark.asyncio
    async def test_a_session_row_without_the_column_still_works(self, svc):
        sid = (await _start(svc))["session_id"]
        clip = await _recording(svc, sid)
        original = svc._get_row

        async def old_row(session_id, user_id):
            row = await original(session_id, user_id)
            del row["delivery"]
            return row

        svc._get_row = old_row

        await _answer(svc, sid, clips=[clip])

        assert [e["answer"] for e in _delivery(svc, sid)] == [1]


class TestDeliveryFeedback:
    @pytest.mark.asyncio
    async def test_nothing_spoken_gives_no_report_and_no_spoken_answers(self, svc):
        sid = (await _start(svc))["session_id"]
        await _answer(svc, sid)

        result = await svc.generate_feedback(sid, USER_ID)

        assert result["delivery"] is None
        assert svc.evaluator.spoken_answers == []

    @pytest.mark.asyncio
    async def test_spoken_answers_are_reported(self, svc):
        sid = (await _start(svc))["session_id"]
        first, third = spoken(words=100), spoken(words=50)
        await _answer(svc, sid, clips=[await _recording(svc, sid, first)])
        await _answer(svc, sid)
        await _answer(svc, sid, clips=[await _recording(svc, sid, third)])

        result = await svc.generate_feedback(sid, USER_ID)

        report = result["delivery"]
        assert report["answers_spoken"] == 2
        assert report["answers_total"] == 3
        assert [a["answer"] for a in report["per_answer"]] == [1, 3]
        assert report["overall"]["words"] == 150

    @pytest.mark.asyncio
    async def test_the_evaluator_is_told_which_answers_were_spoken(self, svc):
        sid = (await _start(svc))["session_id"]
        await _answer(svc, sid, clips=[await _recording(svc, sid)])
        await _answer(svc, sid)
        await _answer(svc, sid, clips=[await _recording(svc, sid)])

        await svc.generate_feedback(sid, USER_ID)

        assert svc.evaluator.spoken_answers == [1, 3]

    @pytest.mark.asyncio
    async def test_the_evaluator_gets_no_numbers_about_delivery(self, svc):
        sid = (await _start(svc))["session_id"]
        await _answer(svc, sid, clips=[await _recording(svc, sid)])

        await svc.generate_feedback(sid, USER_ID)

        assert svc.evaluator.keywords == [{"company", "role", "spoken_answers"}]

    @pytest.mark.asyncio
    async def test_delivery_does_not_change_the_scores(self, svc):
        typed = (await _start(svc))["session_id"]
        said = (await _start(svc))["session_id"]
        await _answer(svc, typed)
        await _answer(
            svc,
            said,
            clips=[await _recording(svc, said, spoken(fillers={"um": 40}))],
        )

        plain = await svc.generate_feedback(typed, USER_ID)
        spoken_result = await svc.generate_feedback(said, USER_ID)

        for field in (
            "scores",
            "overall_score",
            "strengths",
            "improvements",
            "summary",
        ):
            assert spoken_result[field] == plain[field]

    @pytest.mark.asyncio
    async def test_the_report_is_not_saved_with_the_feedback(self, svc):
        sid = (await _start(svc))["session_id"]
        await _answer(svc, sid, clips=[await _recording(svc, sid)])

        await svc.generate_feedback(sid, USER_ID)

        assert "delivery" not in svc.rows[uuid.UUID(sid)]["feedback"]

    @pytest.mark.asyncio
    async def test_the_cached_feedback_still_has_the_report(self, svc):
        sid = (await _start(svc))["session_id"]
        await _answer(svc, sid, clips=[await _recording(svc, sid, spoken(words=70))])
        first = await svc.generate_feedback(sid, USER_ID)

        second = await svc.generate_feedback(sid, USER_ID)

        assert svc.evaluator.calls == 1
        assert second["delivery"] == first["delivery"]
        assert second["delivery"]["overall"]["words"] == 70

    @pytest.mark.asyncio
    async def test_a_feedback_that_failed_to_parse_still_has_the_report(self, svc):
        svc.evaluator = FakeEvaluator(parse_error=True)
        sid = (await _start(svc))["session_id"]
        await _answer(svc, sid, clips=[await _recording(svc, sid)])

        result = await svc.generate_feedback(sid, USER_ID)

        assert result["parse_error"] is True
        assert result["delivery"]["answers_spoken"] == 1

    @pytest.mark.asyncio
    async def test_the_total_is_the_answers_given_so_far(self, svc):
        sid = (await _start(svc))["session_id"]
        await _answer(svc, sid, clips=[await _recording(svc, sid)])
        await _answer(svc, sid)

        result = await svc.generate_feedback(sid, USER_ID)

        assert result["delivery"]["answers_total"] == 2

    @pytest.mark.asyncio
    async def test_damaged_entries_are_ignored(self, svc):
        sid = (await _start(svc))["session_id"]
        await _answer(svc, sid)
        await _answer(svc, sid)
        svc.rows[uuid.UUID(sid)]["delivery"] = [
            "junk",
            {"answer": 1, "words": "many"},
            {"answer": 99, **spoken().to_dict()},  # there is no 99th answer
            answer_entry(2, spoken(words=64)),
        ]

        result = await svc.generate_feedback(sid, USER_ID)

        assert [a["answer"] for a in result["delivery"]["per_answer"]] == [2]
        assert svc.evaluator.spoken_answers == [2]

    @pytest.mark.asyncio
    async def test_a_session_saved_before_the_column_existed_has_no_report(self, svc):
        sid = (await _start(svc))["session_id"]
        await _answer(svc, sid)
        original = svc._get_row

        async def old_row(session_id, user_id):
            row = await original(session_id, user_id)
            del row["delivery"]
            return row

        svc._get_row = old_row

        result = await svc.generate_feedback(sid, USER_ID)

        assert result["delivery"] is None

    @pytest.mark.asyncio
    async def test_a_null_column_has_no_report(self, svc):
        sid = (await _start(svc))["session_id"]
        await _answer(svc, sid)
        svc.rows[uuid.UUID(sid)]["delivery"] = None

        assert (await svc.generate_feedback(sid, USER_ID))["delivery"] is None


class TestSignature:
    def test_voice_clips_come_last_and_are_optional(self):
        parameters = inspect.signature(InterviewService.process_response).parameters

        assert list(parameters) == [
            "self",
            "session_id",
            "response",
            "user_id",
            "voice_clips",
        ]
        assert parameters["voice_clips"].default == ()


class FakeDb:
    """Stands in for an AsyncSessionLocal() session that holds one row."""

    def __init__(self, row):
        self.row = row
        self.commits = 0

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def execute(self, query):
        return SimpleNamespace(scalar_one_or_none=lambda: self.row)

    async def get(self, model, key):
        return self.row

    async def commit(self):
        self.commits += 1


def stored_row(**changes):
    values = {
        "company": "Amazon",
        "role": "SDE II",
        "history": [{"role": "ai", "content": "Q?"}],
        "feedback": None,
        "opening_sources": None,
        "opening_notice": None,
        "delivery": None,
    }
    values.update(changes)
    return SimpleNamespace(**values)


@pytest.fixture
def real(monkeypatch):
    """A service whose Postgres methods are the real ones, on a fake session."""
    monkeypatch.setenv("GROQ_API_KEY", "test-key")
    service = InterviewService()

    def use(row):
        db = FakeDb(row)
        monkeypatch.setattr(interview_module, "AsyncSessionLocal", lambda: db)
        return db

    service.use = use
    return service


class TestDeliveryColumn:
    @pytest.mark.asyncio
    async def test_the_saved_entries_are_read_with_the_row(self, real):
        entries = [answer_entry(1, spoken())]
        real.use(stored_row(delivery=entries))

        row = await real._get_row(str(uuid.uuid4()), str(uuid.uuid4()))

        assert row["delivery"] == entries

    @pytest.mark.asyncio
    async def test_a_null_column_is_read_as_an_empty_list(self, real):
        real.use(stored_row(delivery=None))

        row = await real._get_row(str(uuid.uuid4()), str(uuid.uuid4()))

        assert row["delivery"] == []

    @pytest.mark.asyncio
    async def test_the_entries_are_written_to_the_delivery_column(self, real):
        row = stored_row()
        db = real.use(row)
        entries = [answer_entry(2, spoken())]

        await real._save_delivery(uuid.uuid4(), entries)

        assert row.delivery == entries
        assert row.feedback is None
        assert db.commits == 1

    @pytest.mark.asyncio
    async def test_the_column_gets_a_new_list_so_the_change_is_noticed(self, real):
        row = stored_row()
        real.use(row)
        entries = [answer_entry(2, spoken())]

        await real._save_delivery(uuid.uuid4(), entries)

        assert row.delivery is entries  # a new object, not the old list edited

    @pytest.mark.asyncio
    async def test_a_session_that_is_gone_is_not_an_error(self, real):
        db = real.use(None)

        await real._save_delivery(uuid.uuid4(), [answer_entry(1, spoken())])

        assert db.commits == 0
